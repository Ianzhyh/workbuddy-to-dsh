/**
 * zstd 多帧读写：惰性加载、每事件一帧写盘、按帧结构切分与逐帧解压。
 *
 * 顶层**不**静态导入 zstd 导出（需要 Node >= 22.15）；旧 Node 仅在真正读写日志时报错。
 */
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeSync } from 'node:fs';

/*
 * zstd 惰性加载：`zlib.zstdCompressSync` 需要 Node >= 22.15。
 * 旧 Node 上其它功能（桥、控制台、非导入路由）仍可正常使用，只有真正
 * 读写会话日志时才报可读错误，而不是在 import 阶段直接崩掉整个进程。
 */
const requireCjs = createRequire(import.meta.url);
let zstdImpl;
function loadZstd() {
  if (zstdImpl !== undefined) return zstdImpl;
  try {
    const zlib = requireCjs('node:zlib');
    zstdImpl = typeof zlib.zstdCompressSync === 'function' && typeof zlib.zstdDecompressSync === 'function'
      ? { compress: zlib.zstdCompressSync, decompress: zlib.zstdDecompressSync }
      : null;
  } catch {
    zstdImpl = null;
  }
  return zstdImpl;
}
function requireZstd() {
  const impl = loadZstd();
  if (!impl) throw new Error(`当前 Node（${process.version}）不支持 zstd；对话导入的日志读写需要 Node.js >= 22.15`);
  return impl;
}

/* ────────────────────────── 写 / 读 zstd ────────────────────────── */

/**
 * 写**多帧** zstd（每事件一帧）。
 *
 * 这是整个流程里最容易写错的一步：一次性压整个 jsonl，dsh 只能读到第一帧。
 *
 * @param {string} file
 * @param {Array<object>} events
 */
export function writeZstdFrames(file, events) {
  const { compress } = requireZstd();
  // 先在内存里完成序列化与压缩：序列化错误发生在碰盘之前，旧文件不受影响
  const frames = events.map((e) => compress(Buffer.from(`${JSON.stringify(e)}\n`, 'utf8')));
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let fd = null;
  try {
    fd = openSync(tmp, 'wx');
    for (const frame of frames) writeSync(fd, frame);
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
  } catch (error) {
    if (fd !== null) { try { closeSync(fd); } catch { /* 已关闭 */ } }
    try { rmSync(tmp, { force: true }); } catch { /* 无残留 */ }
    throw error;
  }
}

const ZSTD_MAGIC = 0xfd2fb528;
const ZSTD_SKIPPABLE_MIN = 0x184d2a50;
const ZSTD_SKIPPABLE_MAX = 0x184d2a5f;

/**
 * 按 zstd 规范切分帧（标准帧 + skippable frame），不扫描 magic 字节。
 * 标准帧：4B magic + FHD + [Window_Descriptor] + [Dictionary_ID] + [Frame_Content_Size]
 *         + blocks（每块 3B 小端头：last / type / size）+ [4B checksum]。
 * 这样压缩载荷内部偶现 magic 字节不会被误切帧。
 *
 * @param {Buffer|Uint8Array} input
 * @returns {{frames: Array<{kind:'zstd'|'skippable', start:number, end:number}>, error?:string}}
 */
export function splitZstdFrames(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  const frames = [];
  let offset = 0;
  while (offset + 4 <= buf.length) {
    const magic = buf.readUInt32LE(offset);
    if (magic >= ZSTD_SKIPPABLE_MIN && magic <= ZSTD_SKIPPABLE_MAX) {
      if (offset + 8 > buf.length) return { frames, error: 'skippable frame header truncated' };
      const size = buf.readUInt32LE(offset + 4);
      const end = offset + 8 + size;
      if (end > buf.length) return { frames, error: 'skippable frame truncated' };
      frames.push({ kind: 'skippable', start: offset, end });
      offset = end;
      continue;
    }
    if (magic !== ZSTD_MAGIC) return { frames, error: `unexpected magic 0x${magic.toString(16)} at offset ${offset}` };
    const frameStart = offset;
    offset += 4;
    if (offset >= buf.length) return { frames, error: 'frame header truncated' };
    const fhd = buf[offset];
    offset += 1;
    const fcsFlag = fhd >> 6;
    const singleSegment = (fhd >> 5) & 1;
    const checksumFlag = (fhd >> 2) & 1;
    const dictFlag = fhd & 3;
    if (fhd & 0x08) return { frames, error: 'reserved frame header bit set' };
    if (!singleSegment) {
      if (offset >= buf.length) return { frames, error: 'window descriptor truncated' };
      offset += 1;
    }
    const dictSize = [0, 1, 2, 4][dictFlag];
    const fcsSize = [singleSegment ? 1 : 0, 2, 4, 8][fcsFlag];
    if (offset + dictSize + fcsSize > buf.length) return { frames, error: 'frame header fields truncated' };
    offset += dictSize + fcsSize;
    for (;;) {
      if (offset + 3 > buf.length) return { frames, error: 'block header truncated' };
      const header = buf[offset] | (buf[offset + 1] << 8) | (buf[offset + 2] << 16);
      offset += 3;
      const last = header & 1;
      const type = (header >> 1) & 3;
      const size = header >>> 3;
      if (type === 3) return { frames, error: 'reserved block type' };
      const payload = type === 1 ? 1 : size;
      if (offset + payload > buf.length) return { frames, error: 'block payload truncated' };
      offset += payload;
      if (last) break;
    }
    if (checksumFlag) {
      if (offset + 4 > buf.length) return { frames, error: 'checksum truncated' };
      offset += 4;
    }
    frames.push({ kind: 'zstd', start: frameStart, end: offset });
  }
  if (offset < buf.length) return { frames, error: 'trailing bytes after last frame' };
  return { frames };
}

/**
 * 读多帧 zstd → 每行一个对象的数组。
 *
 * `zstdDecompressSync` 只解第一帧，所以按 `splitZstdFrames` 的帧边界逐帧解压再拼接；
 * skippable frame 跳过，损坏帧跳过（诊断用途，不因单帧损坏丢掉其它行）。
 *
 * @param {string} file
 * @returns {Array<object>}
 */
export function readZstdFrames(file) {
  const buf = readFileSync(file);
  const { frames } = splitZstdFrames(buf);
  const zstd = frames.some((f) => f.kind === 'zstd') ? requireZstd() : null;
  const chunks = [];
  for (const frame of frames) {
    if (frame.kind !== 'zstd') continue;
    try {
      chunks.push(zstd.decompress(buf.subarray(frame.start, frame.end)));
    } catch {
      /* 单帧损坏：跳过，不丢掉其它可解帧 */
    }
  }
  const out = [];
  for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}
