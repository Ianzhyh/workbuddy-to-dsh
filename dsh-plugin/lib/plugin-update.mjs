/**
 * 插件自更新引擎：把「下载 Release → 校验 → 备份 → 写入 → 可回滚」做成面板内的
 * 一键任务，替换原来"复制命令 → 打开终端 → 手动执行 → 重启"的流程。
 *
 * 三种安装形态，三种更新来源（口径各不相同，不能互相替代）：
 *
 *   - package/plugin（Release 的 dsh-plugin-workbuddy-*.tgz 安装）：
 *     从 Release 资产下载 tgz，覆盖插件目录；
 *   - package/bundle（`github:Ianzhyh/workbuddy-to-dsh` 装的根包）：
 *     从该 tag 的 GitHub 源码归档下载，只把新 package.json `files` 白名单里的
 *     文件覆盖到安装根（bridge/dashboard/dsh-plugin 一起更新）；
 *   - source（源码检出 / link: 安装）：用仓库里的 `lib/self-update.mjs`
 *     做 git fetch main + 快进合并（与控制台/托盘的「一键更新」同一套实现）。
 *
 * 为什么是"覆盖文件"而不是删除旧目录再换新：
 *   - 运行期数据（`.env` / `.state.json` / `usage.jsonl` / 日志 / `.workbuddy`）
 *     就落在安装目录里（vendor 或包根），整目录替换会把它们一起抹掉；
 *   - pnpm 的包文件可能是 store 的硬链接，原地写入会污染共享 blob；
 *     这里一律写临时文件再 rename 覆盖，只替换目录项。
 *
 * 每次覆盖前把将被改动的旧文件备份到状态目录（默认 `<WORKBUDDY_DATA_DIR>/plugin-updates`，
 * 不在安装目录里，pnpm 重装也带不走），并写 manifest；写盘中途失败立即按 manifest
 * 回滚，成功后也能在历史记录里手动回滚。
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync,
  rmSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { checkReleaseUpdate, fetchReleaseChecksum, parseChecksumFile } from './release-update.mjs';

export { parseChecksumFile };

const REPO = 'Ianzhyh/workbuddy-to-dsh';
const MAX_ARCHIVE_BYTES = 256 * 1024 * 1024;
const MAX_FILES = 6000;
const HISTORY_LIMIT = 20;
const BACKUP_KEEP = 3;
export const DOWNLOAD_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DOWNLOAD_CACHE_MAX_ENTRIES = 5;
const DOWNLOAD_CACHE_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
/** 锁心跳超过 60 秒未更新即视为失效（包括 pid 被无关进程复用的情况）。 */
const DOWNLOAD_LOCK_STALE_MS = 60 * 1000;
const DOWNLOAD_LOCK_HEARTBEAT_MS = 15 * 1000;
/** 本进程启动标识（墙钟毫秒，模块加载时固定）：用于区分同一 pid 的新旧进程。 */
const PROCESS_START_MARK = Math.round(Date.now() - process.uptime() * 1000);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * 判断锁文件是否已失效：
 *   ① 心跳（heartbeatAt，兼容旧字段 at）超过 60 秒未更新 → 失效；
 *   ② pid 不存在 → 失效；
 *   ③ 同一 pid 但启动标识不同 → 这是 pid 被新进程复用的旧锁，失效。
 */
function lockRecord(raw, nowMs) {
  const hb = Number(raw?.heartbeatAt ?? raw?.at);
  const pid = Number(raw?.pid);
  return {
    stale: !Number.isFinite(hb) || nowMs - hb > DOWNLOAD_LOCK_STALE_MS
      || !pidAlive(pid)
      || (pid === process.pid && raw?.startedAt != null && Number(raw.startedAt) !== PROCESS_START_MARK),
    heartbeatAt: Number.isFinite(hb) ? hb : 0,
  };
}

/** 某个下载缓存目录当前是否被有效跨进程锁保护（供清理逻辑跳过）。 */
function isDownloadCacheLocked(dir, now = Date.now()) {
  const lockFile = `${resolve(String(dir || ''))}.lock`;
  let st;
  try { st = statSync(lockFile); } catch { return false; }
  if (!st.isFile()) return false;
  try {
    const raw = JSON.parse(readFileSync(lockFile, 'utf8'));
    const rec = lockRecord(raw, now);
    return !rec.stale && now >= rec.heartbeatAt - 60_000;
  } catch {
    // 刚创建/心跳更新瞬间读到半截：mtime 在失效率窗口内仍按持锁处理
    return now - st.mtimeMs <= DOWNLOAD_LOCK_STALE_MS;
  }
}

const lockPayload = (token, nowMs) => JSON.stringify({
  pid: process.pid,
  startedAt: PROCESS_START_MARK,
  heartbeatAt: nowMs,
  at: nowMs,
  token,
});

/**
 * 同一缓存目录（URL + 版本 + 资产名）的跨进程下载锁。
 * 锁文件写入 pid、进程启动标识、心跳时间与随机 token；持有期间定时刷新心跳；
 * 等待方轮询直到释放；心跳超过 60 秒（含 pid 被无关进程复用）或 pid 已不存在
 * 即回收，超时则失败而不是并发写同一个 archive.bin。
 * @returns {Promise<{lockFile: string, release: () => void, touch: () => void}>}
 */
export async function acquireDownloadLock(cacheDir, {
  timeoutMs = 10 * 60 * 1000,
  pollMs = 75,
  heartbeatMs = DOWNLOAD_LOCK_HEARTBEAT_MS,
  now = () => Date.now(),
} = {}) {
  const lockFile = `${resolve(String(cacheDir || ''))}.lock`;
  mkdirSync(dirname(lockFile), { recursive: true });
  const token = randomBytes(8).toString('hex');
  const deadline = now() + Math.max(0, Number(timeoutMs) || 0);
  for (;;) {
    try {
      const fd = openSync(lockFile, 'wx');
      try {
        writeFileSync(fd, lockPayload(token, now()), 'utf8');
      } finally {
        closeSync(fd);
      }
      let timer = null;
      let released = false;
      const touch = () => {
        if (released) return;
        try {
          const cur = JSON.parse(readFileSync(lockFile, 'utf8'));
          // 锁已被回收并换了主人：停止心跳，绝不覆盖别人的锁
          if (cur?.token !== token) { if (timer) { clearInterval(timer); timer = null; } return; }
          writeFileSync(lockFile, lockPayload(token, now()), 'utf8');
        } catch { /* 锁文件暂时读不到：下一轮再试，release 时按 token 清理 */ }
      };
      const every = Number(heartbeatMs);
      if (Number.isFinite(every) && every > 0) {
        timer = setInterval(touch, Math.max(10, every));
        timer.unref?.();
      }
      return {
        lockFile,
        touch,
        release() {
          released = true;
          if (timer) { clearInterval(timer); timer = null; }
          try {
            const raw = JSON.parse(readFileSync(lockFile, 'utf8'));
            if (raw?.token === token) unlinkSync(lockFile);
          } catch { /* 锁已被回收/删除 */ }
        },
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      let stale = false;
      try {
        const raw = JSON.parse(readFileSync(lockFile, 'utf8'));
        stale = lockRecord(raw, now()).stale;
      } catch {
        try {
          const st = statSync(lockFile);
          if (now() - st.mtimeMs > DOWNLOAD_LOCK_STALE_MS) stale = true;
        } catch { continue; }
      }
      if (stale) {
        try { unlinkSync(lockFile); } catch { /* 另一个等待者先回收了 */ }
        continue;
      }
      if (now() >= deadline) {
        throw new Error('另一个更新进程正在下载同一版本，等待超时（请稍后重试）', { cause: error });
      }
      await sleep(Math.max(10, Number(pollMs) || 75));
    }
  }
}

const nowIso = () => new Date().toISOString();
const trimErr = (s) => String(s || '').trim().slice(0, 800);

/** 状态目录：默认放运行期数据目录下，与安装目录解耦（pnpm 重装不会带走）。 */
export function defaultUpdateStateDir(env = process.env) {
  const explicit = typeof env.WORKBUDDY_DATA_DIR === 'string' && env.WORKBUDDY_DATA_DIR.trim()
    ? env.WORKBUDDY_DATA_DIR.trim()
    : '';
  const base = explicit || join(homedir(), '.workbuddy-bridge');
  return join(base, 'plugin-updates');
}

// ── 下载缓存（跨进程断点续传） ───────────────────────────────────────────

/**
 * 跨进程复用的下载临时目录：由 URL + 版本 + 资产名决定，同一目标无论哪个进程、
 * 哪次更新都落到同一个目录，进程中断后下次可接着下；不同 URL/版本互不干扰。
 */
export function downloadCacheDir(tmpRoot, { url, version = '', assetName = '' } = {}) {
  const key = createHash('sha256')
    .update(`${String(url || '')}\n${String(version || '')}\n${String(assetName || '')}`)
    .digest('hex')
    .slice(0, 24);
  return join(resolve(String(tmpRoot || '')), 'downloads', key);
}

/**
 * 清理下载缓存：删除超过 TTL 的目录、旧版 mkdtemp 遗留的 `dl-*` 目录，
 * 以及超出数量上限的最旧目录；`keepDir`（本次正在写的目录）永不清理。
 */
export function pruneDownloadCache(tmpRoot, {
  keepDir = '',
  maxAgeMs = DOWNLOAD_CACHE_TTL_MS,
  maxEntries = DOWNLOAD_CACHE_MAX_ENTRIES,
  now = Date.now(),
} = {}) {
  const root = resolve(String(tmpRoot || ''));
  const keep = keepDir ? resolve(String(keepDir)) : '';
  const cacheRoot = join(root, 'downloads');
  let removed = 0;
  const drop = (dir) => {
    try { rmSync(dir, { recursive: true, force: true }); removed += 1; } catch { /* ignore */ }
  };
  const mtimeOf = (dir) => {
    try { return statSync(dir).mtimeMs; } catch { return null; }
  };
  try {
    for (const ent of readdirSync(root, { withFileTypes: true })) {
      if (!ent.isDirectory() || !ent.name.startsWith('dl-')) continue;
      const abs = join(root, ent.name);
      if (isDownloadCacheLocked(abs, now)) continue;
      const mtime = mtimeOf(abs);
      if (mtime != null && now - mtime > maxAgeMs) drop(abs);
    }
  } catch { /* tmpRoot 还不存在 */ }
  try {
    const fresh = [];
    for (const ent of readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const abs = join(cacheRoot, ent.name);
      if (abs === keep) continue;
      if (isDownloadCacheLocked(abs, now)) continue;
      const mtime = mtimeOf(abs);
      if (mtime == null) continue;
      if (now - mtime > maxAgeMs) drop(abs);
      else fresh.push({ abs, mtime });
    }
    fresh.sort((a, b) => a.mtime - b.mtime);
    while (fresh.length > Math.max(0, maxEntries)) drop(fresh.shift().abs);
  } catch { /* cacheRoot 还不存在 */ }
  return removed;
}

function prepareDownloadCache(tmpRoot, target, targetVersion, nowMs = Date.now()) {
  const dir = downloadCacheDir(tmpRoot, { url: target.url, version: targetVersion, assetName: target.assetName });
  mkdirSync(dir, { recursive: true });
  const metaFile = join(dir, 'meta.json');
  const meta = {
    url: target.url,
    version: String(targetVersion || ''),
    assetName: target.assetName,
    updatedAt: new Date(nowMs).toISOString(),
  };
  writeFileSync(metaFile, `${JSON.stringify(meta, null, 2)}\n`, 'utf8');
  pruneDownloadCache(tmpRoot, { keepDir: dir, now: nowMs });
  return { dir, archivePath: join(dir, 'archive.bin') };
}

// ── 布局识别 ─────────────────────────────────────────────────────────────

/**
 * 判断当前插件是以哪种形态装的，决定更新来源与目标目录。
 * @param {{pluginDir: string}} opts
 */
export function detectInstallLayout({ pluginDir } = {}) {
  const absPlugin = resolve(String(pluginDir || ''));
  const readPkg = (dir) => {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      return pkg && typeof pkg === 'object' ? pkg : null;
    } catch {
      return null;
    }
  };
  const pluginPkg = readPkg(absPlugin);
  const parent = dirname(absPlugin);
  const parentPkg = readPkg(parent);
  const pluginVersion = String((pluginPkg && pluginPkg.version) || '');
  const hasBridge = (dir) => existsSync(join(dir, 'bridge', 'workbuddy-bridge.mjs'));
  if (parent !== absPlugin && existsSync(join(parent, '.git')) && hasBridge(parent)) {
    return {
      mode: 'source',
      packageKind: 'source',
      installRoot: parent,
      packageName: String((parentPkg && parentPkg.name) || 'workbuddy-to-dsh'),
      currentVersion: pluginVersion || String((parentPkg && parentPkg.version) || ''),
      pluginDir: absPlugin,
    };
  }
  if (parent !== absPlugin && hasBridge(parent) && !(parentPkg && parentPkg.name === 'dsh-plugin-workbuddy')) {
    return {
      mode: 'package',
      packageKind: 'bundle',
      installRoot: parent,
      packageName: String((parentPkg && parentPkg.name) || 'workbuddy-to-dsh'),
      currentVersion: pluginVersion || String((parentPkg && parentPkg.version) || ''),
      pluginDir: absPlugin,
    };
  }
  return {
    mode: 'package',
    packageKind: 'plugin',
    installRoot: absPlugin,
    packageName: String((pluginPkg && pluginPkg.name) || 'dsh-plugin-workbuddy'),
    currentVersion: pluginVersion,
    pluginDir: absPlugin,
  };
}

/** 该布局在 Release 里的下载目标。 */
export function releaseDownloadTarget(layout, latest) {
  if (!latest || !latest.tag) throw new Error('Release 信息不完整（缺少 tag）');
  const tag = String(latest.tag);
  const version = String(latest.version || tag.replace(/^v/i, ''));
  if (layout.mode === 'package' && layout.packageKind === 'plugin') {
    if (!latest.assetUrl) throw new Error('该 Release 没有上传插件 tgz 资产');
    const url = latest.assetUrl;
    return {
      url,
      assetName: latest.assetName || `dsh-plugin-workbuddy-${version}.tgz`,
      checksumUrl: latest.checksumUrl || `${url}.sha256`,
    };
  }
  if (layout.mode === 'package' && layout.packageKind === 'bundle') {
    const url = `https://github.com/${REPO}/archive/refs/tags/${encodeURIComponent(tag)}.tar.gz`;
    return {
      url,
      assetName: `${layout.packageName}-${version}.tar.gz`,
      checksumUrl: latest.checksumUrl || `${url}.sha256`,
    };
  }
  throw new Error('源码检出目录请走 git 更新');
}

// ── tar.gz 解析（零依赖；只处理普通文件 + pax 长路径） ────────────────────

function parseTarNumber(buf) {
  if (buf[0] & 0x80) {
    let n = 0;
    for (let i = 1; i < buf.length; i += 1) n = n * 256 + buf[i];
    return n;
  }
  const s = buf.toString('latin1').replace(/\0.*$/, '').trim();
  return s ? Number.parseInt(s, 8) || 0 : 0;
}

/** 解析未压缩的 tar 字节，返回普通文件条目（目录/链接/设备一律跳过）。 */
export function readTar(buffer) {
  const entries = [];
  let off = 0;
  let paxPath = '';
  let longName = '';
  while (off + 512 <= buffer.length) {
    const hdr = buffer.subarray(off, off + 512);
    if (hdr.every((b) => b === 0)) break;
    const name = hdr.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = hdr.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const size = parseTarNumber(hdr.subarray(124, 136));
    const fieldMode = parseTarNumber(hdr.subarray(100, 108)) || 0o644;
    const type = String.fromCharCode(hdr[156] || 0x30);
    const dataStart = off + 512;
    if (!Number.isFinite(size) || size < 0 || dataStart + size > buffer.length) throw new Error('压缩包内容损坏（tar 越界）');
    const data = buffer.subarray(dataStart, dataStart + size);
    off = dataStart + Math.ceil(size / 512) * 512;
    if (type === 'x' || type === 'g') {
      const text = data.toString('utf8');
      let i = 0;
      while (i < text.length) {
        const sp = text.indexOf(' ', i);
        if (sp < 0) break;
        const len = Number.parseInt(text.slice(i, sp), 10);
        if (!Number.isFinite(len) || len <= 0) break;
        const rec = text.slice(sp + 1, i + len - 1);
        const eq = rec.indexOf('=');
        if (eq > 0 && rec.slice(0, eq) === 'path') paxPath = rec.slice(eq + 1);
        i += len;
      }
      continue;
    }
    if (type === 'L') { longName = data.toString('utf8').replace(/\0+$/, ''); continue; }
    if (type === 'K') continue;
    let full = prefix ? `${prefix}/${name}` : name;
    if (paxPath) full = paxPath;
    else if (longName) full = longName;
    paxPath = '';
    longName = '';
    if (type !== '0' && type !== '\0') continue;
    entries.push({ path: full, data: Buffer.from(data), mode: fieldMode });
  }
  return entries;
}

function safeRelPath(rel) {
  const p = String(rel || '').replace(/\\/g, '/');
  if (!p || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('\0')) throw new Error(`安装包包含非法路径：${rel}`);
  for (const seg of p.split('/')) {
    if (!seg || seg === '.' || seg === '..') throw new Error(`安装包包含非法路径：${rel}`);
  }
  return p;
}

function inPackageWhitelist(rel, files) {
  if (rel === 'package.json') return true;
  if (!rel.includes('/') && /^(readme|license|licence|notice)(\..*)?$/i.test(rel)) return true;
  for (const raw of Array.isArray(files) ? files : []) {
    const entry = String(raw || '').replace(/^\.\//, '').replace(/\/+$/, '');
    if (!entry) continue;
    if (rel === entry || rel.startsWith(`${entry}/`)) return true;
  }
  return false;
}

/**
 * 把 tar.gz 解成包内相对路径的条目列表。
 * @param {Buffer} archiveBuffer
 * @param {{kind?: 'plugin'|'bundle'}} [opts]
 * @returns {{path: string, data: Buffer, mode: number}[]}
 */
export function extractPackageEntries(archiveBuffer, { kind = 'plugin' } = {}) {
  let tarBuf;
  try {
    tarBuf = gunzipSync(archiveBuffer, { maxOutputLength: MAX_ARCHIVE_BYTES });
  } catch (error) {
    throw new Error(`解压失败（不是有效的 tar.gz）：${error?.message || error}`, { cause: error });
  }
  const raw = readTar(tarBuf);
  if (!raw.length) throw new Error('安装包是空的');
  if (raw.length > MAX_FILES) throw new Error(`安装包文件数异常（${raw.length}）`);
  const norm = [];
  for (const e of raw) {
    const p = String(e.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
    if (!p || p.endsWith('/')) continue;
    norm.push({ path: p, data: e.data, mode: e.mode });
  }
  // 找包根：最浅的 package.json 所在目录（npm pack 是 package/，GitHub 归档是 <repo>-<ver>/）
  const pkgCandidates = norm
    .filter((e) => e.path === 'package.json' || e.path.endsWith('/package.json'))
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length);
  const prefix = pkgCandidates.length
    ? (pkgCandidates[0].path === 'package.json' ? '' : pkgCandidates[0].path.slice(0, -'package.json'.length))
    : '';
  const entries = [];
  for (const e of norm) {
    if (prefix && !e.path.startsWith(prefix)) continue;
    const rel = safeRelPath(prefix ? e.path.slice(prefix.length) : e.path);
    entries.push({ path: rel, data: e.data, mode: e.mode });
  }
  if (kind === 'bundle') {
    const pkgEntry = entries.find((e) => e.path === 'package.json');
    if (!pkgEntry) throw new Error('源码包缺少 package.json');
    let pkg;
    try { pkg = JSON.parse(pkgEntry.data.toString('utf8')); } catch { throw new Error('源码包的 package.json 无法解析'); }
    return entries.filter((e) => inPackageWhitelist(e.path, pkg.files));
  }
  return entries;
}

/** 校验解出的包确实是期望的插件/根包，且是期望版本。 */
export function validatePackageEntries(entries, { expectedName = '', expectedVersion = '', required = [] } = {}) {
  const pkgEntry = entries.find((e) => e.path === 'package.json');
  if (!pkgEntry) throw new Error('安装包缺少 package.json');
  let pkg;
  try { pkg = JSON.parse(pkgEntry.data.toString('utf8')); } catch { throw new Error('安装包里的 package.json 无法解析'); }
  if (expectedName && pkg.name !== expectedName) {
    throw new Error(`安装包名称不匹配：期望 ${expectedName}，实际 ${pkg.name || '未知'}`);
  }
  if (expectedVersion && String(pkg.version || '') !== String(expectedVersion)) {
    throw new Error(`安装包版本不匹配：期望 ${expectedVersion}，实际 ${pkg.version || '未知'}`);
  }
  for (const need of required) {
    if (!entries.some((e) => e.path === need)) throw new Error(`安装包不完整：缺少 ${need}`);
  }
  return pkg;
}

// ── 下载 ─────────────────────────────────────────────────────────────────

/**
 * 用系统 curl 下载（与本仓库其它 GitHub 请求同一套 TLS 兼容：Windows schannel
 * 跳过吊销检查），边下边轮询临时文件大小汇报进度。
 */
export function downloadWithCurl(url, destFile, {
  onProgress = () => {},
  timeoutMs = 300000,
  spawnImpl = spawn,
  retries = 2,
  retryDelayMs = 300,
  resumeExisting = false,
} = {}) {
  return new Promise((resolvePromise, reject) => {
    const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const base = ['-fsSL', '--connect-timeout', '15', '--max-time', String(Math.max(10, Math.ceil(timeoutMs / 1000)))];
    if (process.platform === 'win32') base.push('--ssl-no-revoke');
    let settled = false;
    const done = (fn, value) => { if (settled) return; settled = true; fn(value); };

    const startDownload = (total) => {
      if (resumeExisting) {
        let cached = 0;
        try { cached = statSync(destFile).size; } catch { /* 没有缓存 */ }
        if (total > 0 && cached === total) {
          // 上次已完整下载但仍未安装（例如校验值接口临时失败）：直接复用，不再发 GET。
          try { onProgress({ bytes: cached, total, speedBps: 0 }); } catch { /* ignore */ }
          done(resolvePromise, { bytes: cached, total });
          return;
        }
        if (total > 0 && cached > total) {
          // 比服务端声明还大，只可能是脏缓存，丢掉重下。
          try { rmSync(destFile, { force: true }); } catch { /* ignore */ }
        }
      }
      const runAttempt = (attempt) => {
        let existing = 0;
        try { existing = statSync(destFile).size; } catch { /* 首次还没文件 */ }
        // 默认仅对本次中断后的半包续传；resumeExisting 表示复用上次进程留下的半包。
        const resume = existing > 0 && (attempt > 1 || resumeExisting);
        const args = [...base, ...(resume ? ['-C', '-'] : []), '-o', destFile, url];
        let child;
        try {
          child = spawnImpl(curl, args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
        } catch (error) {
          done(reject, new Error(`无法启动 ${curl}: ${error?.message || error}`, { cause: error }));
          return;
        }
        let stderr = '';
        let attemptSettled = false;
        const finishAttempt = (fn) => { if (attemptSettled) return; attemptSettled = true; fn(); };
        child.stderr?.setEncoding?.('utf8');
        child.stderr?.on('data', (c) => { if (stderr.length < 4096) stderr += c; });
        let lastBytes = existing;
        let lastAt = Date.now();
        const timer = setInterval(() => {
          let bytes = 0;
          try { bytes = statSync(destFile).size; } catch { /* 还没开始写 */ }
          const t = Date.now();
          const dt = Math.max(1, t - lastAt);
          const speedBps = Math.max(0, Math.round(((bytes - lastBytes) * 1000) / dt));
          lastBytes = bytes;
          lastAt = t;
          try { onProgress({ bytes, total, speedBps }); } catch { /* 进度回调异常不影响下载 */ }
        }, 150);
        timer.unref?.();
        child.on('error', (error) => {
          clearInterval(timer);
          finishAttempt(() => done(reject, new Error(`无法启动 ${curl}: ${error?.message || error}`, { cause: error })));
        });
        child.on('close', (code) => {
          finishAttempt(() => {
            clearInterval(timer);
            let bytes = 0;
            try { bytes = statSync(destFile).size; } catch { /* ignore */ }
            if (code === 0 && bytes && (total <= 0 || bytes === total)) {
              try { onProgress({ bytes, total: total || bytes, speedBps: 0 }); } catch { /* ignore */ }
              done(resolvePromise, { bytes, total: total || bytes });
              return;
            }
            // 服务器对已有 Range 返回 416（比如缓存的半包恰好已过期/服务端变了）：删缓存从头下。
            const rangeUnsatisfiable = code === 22 && resume && /\b416\b/.test(stderr);
            // HTTP 4xx/5xx（curl -f exit 22）不是网络抖动，重试也不会变好（416 例外，按无效缓存重试）。
            const canRetry = attempt <= retries && (code !== 22 || rangeUnsatisfiable) && !(code === 0 && !bytes);
            if (canRetry) {
              // 服务器不支持 Range（exit 33）或 Range 不可满足：删掉半包，下一次从头下。
              if (code === 33 || rangeUnsatisfiable) { try { rmSync(destFile, { force: true }); } catch { /* ignore */ } }
              setTimeout(() => runAttempt(attempt + 1), retryDelayMs);
              return;
            }
            const reason = code !== 0
              ? `${curl} 下载失败（exit ${code}）：${trimErr(stderr) || '无响应'}`
              : `下载不完整：收到 ${bytes} / 期望 ${total} 字节`;
            done(reject, new Error(`${reason}${attempt > 1 ? `（已重试 ${attempt - 1} 次）` : ''}，已拒绝（请重试）`));
          });
        });
      };
      runAttempt(1);
    };

    // 先 HEAD 取 Content-Length（拿不到就退化成"只显示已下载字节"）
    let probe;
    try {
      probe = spawnImpl(curl, [...base, '-I', url], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      startDownload(0);
      return;
    }
    let headOut = '';
    probe.stdout?.setEncoding?.('utf8');
    probe.stdout?.on('data', (c) => { if (headOut.length < 65536) headOut += c; });
    const finishProbe = () => {
      let total = 0;
      const matches = [...headOut.matchAll(/^content-length:\s*(\d+)/gim)];
      if (matches.length) total = Number(matches[matches.length - 1][1]) || 0;
      startDownload(total);
    };
    probe.on('error', finishProbe);
    probe.on('close', finishProbe);
  });
}

// ── 文件写入 / 回滚 ──────────────────────────────────────────────────────

/** Windows 上 rename 覆盖目标偶尔会被短暂占用（杀软/索引/宿主），有界重试。 */
async function renameRetry(from, to) {
  let delay = 20;
  for (let attempt = 0; ; attempt += 1) {
    try { await rename(from, to); return; } catch (error) {
      const transient = process.platform === 'win32' && ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
      if (!transient || attempt >= 8) throw error;
      await sleep(delay);
      delay = Math.min(200, delay * 2);
    }
  }
}

async function atomicWrite(dest, data, mode) {
  await mkdir(dirname(dest), { recursive: true });
  const tmp = `${dest}.wb-update-${randomBytes(4).toString('hex')}.tmp`;
  await writeFile(tmp, data);
  try {
    await renameRetry(tmp, dest);
  } catch (error) {
    try { await unlink(tmp); } catch { /* ignore */ }
    throw error;
  }
  if (process.platform !== 'win32' && mode && typeof mode === 'number') {
    try { await chmod(dest, mode & 0o777); } catch { /* 权限位失败不影响内容 */ }
  }
}

/**
 * 备份将被改动的旧文件并写 manifest（不改目标文件）。
 * @returns {object} manifest
 */
export async function prepareApply(entries, installRoot, backupDir, meta) {
  const files = [];
  const backupFilesDir = join(backupDir, 'files');
  for (const e of entries) {
    const rel = safeRelPath(e.path);
    const dest = join(installRoot, rel);
    let action = 'added';
    if (existsSync(dest)) {
      let existing;
      try { existing = readFileSync(dest); } catch (error) { throw new Error(`无法读取旧文件 ${rel}：${error?.message || error}`, { cause: error }); }
      if (existing.equals(e.data)) {
        action = 'unchanged';
      } else {
        action = 'overwritten';
        const bak = join(backupFilesDir, rel);
        await mkdir(dirname(bak), { recursive: true });
        await writeFile(bak, existing);
      }
    }
    files.push({ path: rel, action });
  }
  const manifest = {
    id: meta.id || '',
    fromVersion: meta.fromVersion || '',
    toVersion: meta.toVersion || '',
    at: nowIso(),
    installRoot,
    files,
  };
  await mkdir(backupDir, { recursive: true });
  await writeFile(join(backupDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return manifest;
}

/** 按 manifest 把文件写进目标目录（原子替换；逐文件汇报进度）。 */
export async function applyEntries(entries, installRoot, manifest, { onProgress = () => {} } = {}) {
  const byPath = new Map(entries.map((e) => [safeRelPath(e.path), e]));
  const total = manifest.files.length;
  let done = 0;
  for (const f of manifest.files) {
    const rel = safeRelPath(f.path);
    const entry = byPath.get(rel);
    if (entry && f.action !== 'unchanged') {
      await atomicWrite(join(installRoot, rel), entry.data, entry.mode);
    }
    done += 1;
    try { onProgress(done, total); } catch { /* ignore */ }
  }
}

/** 按 manifest 把文件恢复到更新前（overwritten 写回备份，added 删掉新文件）。 */
export async function rollbackManifest(manifest, backupDir, { onProgress = () => {} } = {}) {
  const root = manifest.installRoot;
  const total = manifest.files.length;
  let done = 0;
  for (let i = manifest.files.length - 1; i >= 0; i -= 1) {
    const f = manifest.files[i];
    const rel = safeRelPath(f.path);
    const dest = join(root, rel);
    if (f.action === 'overwritten') {
      let data;
      try { data = await readFile(join(backupDir, 'files', rel)); } catch (error) {
        throw new Error(`回滚缺少备份文件 ${rel}：${error?.message || error}`, { cause: error });
      }
      await atomicWrite(dest, data);
    } else if (f.action === 'added') {
      // 父路径可能是文件（安装包里多出新目录而旧目录同名文件）：POSIX 返回 ENOTDIR，
      // Windows 返回 ENOENT —— 两者都表示"本来就不存在，无需删除"。
      try { await unlink(dest); } catch (error) { if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error; }
    }
    done += 1;
    try { onProgress(done, total); } catch { /* ignore */ }
  }
}

// ── 更新器实例 ───────────────────────────────────────────────────────────

/**
 * @param {object} options
 * @param {string} options.pluginDir 当前插件目录（`dsh-plugin` 的绝对路径）
 * @param {string} [options.currentVersion] 当前**运行中**的插件版本
 * @param {string} [options.stateDir] 状态目录（历史与备份）
 * @param {Function} [options.releaseUpdate] 注入：checkReleaseUpdate
 * @param {Function} [options.download] 注入：downloadWithCurl 同签名
 * @param {Function} [options.selfUpdateLoader] 注入：加载源码更新模块
 * @param {Function} [options.now]
 * @param {Function} [options.log]
 */
export function createPluginUpdater(options = {}) {
  const pluginDir = resolve(String(options.pluginDir || ''));
  const stateDir = resolve(String(options.stateDir || defaultUpdateStateDir()));
  const backupRoot = join(stateDir, 'backups');
  const historyFile = join(stateDir, 'history.json');
  const tmpRoot = join(stateDir, 'tmp');
  const releaseUpdate = options.releaseUpdate || checkReleaseUpdate;
  const download = options.download || downloadWithCurl;
  const fetchChecksum = options.fetchChecksum || fetchReleaseChecksum;
  const now = options.now || (() => Date.now());
  const log = options.log || (() => {});
  const onApplied = typeof options.onApplied === 'function' ? options.onApplied : null;
  const selfUpdateLoader = options.selfUpdateLoader || ((root) => {
    const file = join(root, 'lib', 'self-update.mjs');
    if (!existsSync(file)) throw new Error('源码更新模块不可用（缺少 lib/self-update.mjs）');
    return import(pathToFileURL(file).href);
  });

  let layout = detectInstallLayout({ pluginDir });
  const runningVersion = String(options.currentVersion || layout.currentVersion || '');
  let job = null;
  let jobPromise = null;
  let history = readHistory();

  /*
   * 下载缓存清理不能只靠“下次开始更新时顺手扫”：用户可能很久不更新，过期/遗留
   * 目录（甚至旧版 dl-*）会一直占空间。这里按固定周期扫一遍；unref 不让定时器
   * 拖住进程退出，锁定中的其它进程缓存目录由 pruneDownloadCache 自动跳过。
   */
  let cleanupTimer = null;
  const cleanupIntervalMs = Number(options.cleanupIntervalMs ?? DOWNLOAD_CACHE_CLEANUP_INTERVAL_MS);
  if (Number.isFinite(cleanupIntervalMs) && cleanupIntervalMs > 0) {
    cleanupTimer = setInterval(() => {
      try {
        const removed = pruneDownloadCache(tmpRoot, { now: now() });
        if (removed > 0) log(`download cache cleanup removed ${removed} director${removed === 1 ? 'y' : 'ies'}`);
      } catch { /* 周期清理失败不影响更新 */ }
    }, cleanupIntervalMs);
    cleanupTimer.unref?.();
  }
  function stopCleanup() {
    if (cleanupTimer) {
      clearInterval(cleanupTimer);
      cleanupTimer = null;
    }
  }

  function readHistory() {
    try {
      const arr = JSON.parse(readFileSync(historyFile, 'utf8'));
      return Array.isArray(arr) ? arr.filter((e) => e && typeof e === 'object') : [];
    } catch {
      return [];
    }
  }
  function saveHistory() {
    try {
      mkdirSync(dirname(historyFile), { recursive: true });
      writeFileSync(historyFile, `${JSON.stringify(history.slice(0, HISTORY_LIMIT), null, 2)}\n`, 'utf8');
    } catch (error) {
      log('plugin-update history save failed', error);
    }
  }
  function diskVersion() {
    try {
      const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
      return String(pkg.version || '');
    } catch {
      return '';
    }
  }
  const newId = (prefix) => `${prefix}-${now()}-${randomBytes(3).toString('hex')}`;
  const snap = (j) => (j ? { ...j, detail: { ...(j.detail || {}) } } : null);

  function canRollbackEntry(e) {
    if (!e || e.kind !== 'update' || e.status !== 'done') return false;
    if (e.mode === 'source') return Boolean(e.fromSha) && e.fromSha !== e.toSha;
    if (e.mode === 'package') {
      if (!e.backupId) return false;
      if (diskVersion() !== e.toVersion) return false;
      return existsSync(join(backupRoot, e.backupId, 'manifest.json'));
    }
    return false;
  }

  function status() {
    const dv = diskVersion();
    return {
      ok: true,
      mode: layout.mode,
      packageKind: layout.packageKind || '',
      currentVersion: runningVersion,
      diskVersion: dv,
      restartRequired: Boolean(dv && runningVersion && dv !== runningVersion),
      installRoot: layout.installRoot,
      busy: Boolean(job && job.status === 'running'),
      job: snap(job),
      history: history.slice(0, 10).map((e) => ({ ...e, rollbackable: canRollbackEntry(e) })),
      capabilities: {
        oneClick: layout.mode === 'source' || layout.mode === 'package',
        reason: layout.mode === 'source' || layout.mode === 'package' ? '' : '当前安装形态不支持一键更新',
      },
    };
  }

  function pushHistory(entry) {
    history.unshift(entry);
    history = history.slice(0, HISTORY_LIMIT);
    saveHistory();
    return entry;
  }

  function pruneBackups() {
    try {
      if (!existsSync(backupRoot)) return;
      const keep = new Set(
        history
          .filter((e) => e.kind === 'update' && e.mode === 'package' && e.status === 'done' && e.backupId)
          .slice(0, BACKUP_KEEP)
          .map((e) => e.backupId),
      );
      for (const name of readdirSync(backupRoot)) {
        if (!keep.has(name)) {
          try { rmSync(join(backupRoot, name), { recursive: true, force: true }); } catch { /* ignore */ }
        }
      }
    } catch { /* 清理失败不影响更新结果 */ }
  }

  function finishJob(j, patch) {
    Object.assign(j, patch);
    j.finishedAt = nowIso();
  }

  /**
   * 更新/回滚成功后通知宿主（重启桥等）。
   *
   * 文件已经落盘，回调失败不能反过来让更新任务失败或触发自动回滚；
   * 把结果记进 detail.autoRestart，交给下次 ensure 兜底并留痕。
   */
  async function notifyApplied(info) {
    if (!onApplied) return null;
    try {
      const result = await onApplied(info);
      return result === undefined ? { ok: true } : result;
    } catch (error) {
      log('plugin-update post-apply hook failed', error);
      return { ok: false, error: trimErr(error?.message || error) || '自动重启失败' };
    }
  }

  // ── 已安装包（Release tgz / GitHub 源码归档） ─────────────────────────

  async function runPackageUpdate(j) {
    let downloadCache = '';
    let downloadLock = null;
    const clearDownloadCache = () => {
      if (!downloadCache) return;
      try { rmSync(downloadCache, { recursive: true, force: true }); } catch { /* ignore */ }
      downloadCache = '';
    };
    let backupDir = '';
    let manifest = null;
    try {
      j.stage = 'checking';
      j.progress = 3;
      const rel = await releaseUpdate({ currentVersion: runningVersion, force: true });
      if (!rel || !rel.ok) throw new Error(`检查最新 Release 失败：${(rel && rel.error) || '未知错误'}`);
      const latest = rel.latest;
      if (!latest || !latest.tag) throw new Error('Release 信息不完整（缺少 tag）');
      if (!rel.hasUpdate) {
        pushHistory({
          id: j.id, kind: 'update', mode: 'package', packageKind: layout.packageKind,
          status: 'done', upToDate: true, fromVersion: runningVersion, toVersion: runningVersion,
          at: nowIso(), finishedAt: nowIso(),
        });
        finishJob(j, { status: 'done', stage: 'done', progress: 100, detail: { upToDate: true, fromVersion: runningVersion, toVersion: runningVersion } });
        return;
      }
      const targetVersion = String(latest.version || latest.tag.replace(/^v/i, ''));
      const target = releaseDownloadTarget(layout, latest);
      j.detail = { ...j.detail, fromVersion: runningVersion, toVersion: targetVersion, tag: latest.tag, assetName: target.assetName };
      mkdirSync(tmpRoot, { recursive: true });
      // 按 URL/版本隔离的持久缓存目录：进程中断后下次更新可复用半包续传；
      // 成功或校验失败时删除，未完成的半包靠 TTL/数量清理。
      // 同一 URL/版本可能被两个插件进程同时更新：必须在整个缓存生命周期内持有
      // 跨进程文件锁，否则两边同时写/清理同一个 archive.bin 会互相踩坏。
      const cacheDir = downloadCacheDir(tmpRoot, { url: target.url, version: targetVersion, assetName: target.assetName });
      downloadLock = await acquireDownloadLock(cacheDir, {
        timeoutMs: options.downloadLockTimeoutMs || 10 * 60 * 1000,
      });
      const cache = prepareDownloadCache(tmpRoot, target, targetVersion);
      downloadCache = cache.dir;
      const archivePath = cache.archivePath;
      j.stage = 'downloading';
      j.progress = 8;
      let lastReport = 0;
      const dl = await download(target.url, archivePath, {
        timeoutMs: options.downloadTimeoutMs || 300000,
        resumeExisting: true,
        onProgress: (p) => {
          const bytes = Number(p && p.bytes) || 0;
          const total = Number(p && p.total) || 0;
          const t = Date.now();
          if (t - lastReport < 100 && bytes !== total) return;
          lastReport = t;
          j.detail.bytes = bytes;
          if (total) j.detail.totalBytes = total;
          if (p && p.speedBps) j.detail.speedBps = Number(p.speedBps) || 0;
          const ratio = total > 0 ? Math.min(1, bytes / total) : 0;
          j.progress = Math.max(j.progress, total > 0 ? Math.round(8 + ratio * 50) : 12);
        },
      });
      const archiveBuf = readFileSync(archivePath);
      j.detail.bytes = Number(dl && dl.bytes) || archiveBuf.length;
      const declaredTotal = Number(dl && dl.total) || Number(j.detail.totalBytes) || 0;
      j.detail.totalBytes = Math.max(j.detail.totalBytes || 0, j.detail.bytes, declaredTotal);
      if (declaredTotal > 0 && archiveBuf.length !== declaredTotal) {
        clearDownloadCache();
        throw new Error(`下载不完整：收到 ${archiveBuf.length} / 期望 ${declaredTotal} 字节，拒绝安装（请重试）`);
      }
      j.stage = 'verifying';
      j.progress = 62;
      const actualSha256 = createHash('sha256').update(archiveBuf).digest('hex');
      j.detail.sha256 = actualSha256;
      let checksumResult = { found: false };
      if (target.checksumUrl) {
        try {
          checksumResult = await fetchChecksum(target.checksumUrl, {
            timeoutMs: Math.min(Number(options.downloadTimeoutMs) || 30000, 30000),
          });
        } catch (error) {
          clearDownloadCache();
          throw new Error(`无法获取 SHA256 校验值，拒绝安装：${trimErr(error?.message || error)}`, { cause: error });
        }
      }
      if (checksumResult && checksumResult.found) {
        let expected = '';
        try { expected = parseChecksumFile(checksumResult.sha256 || ''); } catch (error) {
          clearDownloadCache();
          throw new Error(`SHA256 校验值格式无效，拒绝安装：${trimErr(error?.message || error)}`, { cause: error });
        }
        j.detail.checksumExpected = expected;
        if (actualSha256 !== expected) {
          clearDownloadCache();
          throw new Error(`SHA256 校验失败：期望 ${expected}，实际 ${actualSha256}`);
        }
        j.detail.checksumVerified = true;
      } else {
        j.detail.checksumVerified = false;
        j.detail.checksumNote = '该更新资产未提供 SHA256 校验值（旧版本包），本次跳过完整性校验';
      }
      let entries;
      try {
        entries = extractPackageEntries(archiveBuf, { kind: layout.packageKind });
        validatePackageEntries(entries, {
          expectedName: layout.packageName,
          expectedVersion: targetVersion,
          required: layout.packageKind === 'bundle'
            ? ['dsh-plugin/lib/index.js', 'dsh-plugin/lib/client.js', 'dsh-plugin/cordis.patch.yml']
            : ['lib/index.js', 'lib/client.js', 'cordis.patch.yml'],
        });
      } catch (error) {
        // 压缩包损坏/内容不符：缓存已不可信，立即作废，绝不让下一次复用。
        clearDownloadCache();
        throw error;
      }
      j.detail.fileCount = entries.length;
      j.stage = 'backing-up';
      j.progress = 74;
      backupDir = join(backupRoot, j.id);
      manifest = await prepareApply(entries, layout.installRoot, backupDir, {
        id: j.id, fromVersion: runningVersion, toVersion: targetVersion,
      });
      j.stage = 'applying';
      j.progress = 82;
      await applyEntries(entries, layout.installRoot, manifest, {
        onProgress: (done, total) => {
          j.detail.filesDone = done;
          j.detail.filesTotal = total;
          j.progress = Math.max(j.progress, Math.round(82 + (done / Math.max(1, total)) * 16));
        },
      });
      clearDownloadCache();
      pushHistory({
        id: j.id, kind: 'update', mode: 'package', packageKind: layout.packageKind,
        status: 'done', fromVersion: runningVersion, toVersion: targetVersion,
        backupId: j.id, at: j.startedAt, finishedAt: nowIso(),
        sha256: j.detail.sha256 || '', assetName: target.assetName,
        checksumVerified: j.detail.checksumVerified === true,
        ...(j.detail.checksumNote ? { checksumNote: j.detail.checksumNote } : {}),
      });
      pruneBackups();
      layout = detectInstallLayout({ pluginDir });
      const autoRestart = await notifyApplied({
        kind: 'update', mode: 'package', fromVersion: runningVersion, toVersion: targetVersion,
      });
      finishJob(j, {
        status: 'done', stage: 'done', progress: 100,
        detail: {
          ...j.detail, backupId: j.id, restartRequired: true,
          ...(autoRestart ? { autoRestart } : {}),
        },
      });
    } catch (error) {
      let rolledBack = false;
      let rollbackError = '';
      if (manifest && backupDir) {
        try {
          await rollbackManifest(manifest, backupDir, {});
          rolledBack = true;
          try { rmSync(backupDir, { recursive: true, force: true }); } catch { /* ignore */ }
        } catch (e) {
          rollbackError = trimErr(e?.message || e);
          log('plugin-update auto rollback failed', e);
        }
      }
      pushHistory({
        id: j.id, kind: 'update', mode: 'package', packageKind: layout.packageKind,
        status: 'failed', fromVersion: runningVersion, toVersion: j.detail.toVersion || '',
        backupId: manifest && !rolledBack ? j.id : '', at: j.startedAt, finishedAt: nowIso(),
        error: trimErr(error?.message || error),
      });
      finishJob(j, {
        status: 'failed', stage: 'failed',
        error: trimErr(error?.message || error) || '更新失败',
        detail: { ...j.detail, rolledBack, ...(rollbackError ? { rollbackError } : {}) },
      });
    } finally {
      if (downloadLock) {
        try { downloadLock.release(); } catch { /* ignore */ }
        downloadLock = null;
      }
    }
  }

  // ── 源码检出（git main 快进） ─────────────────────────────────────────

  async function runSourceUpdate(j) {
    try {
      j.stage = 'preflight';
      j.progress = 5;
      const mod = await selfUpdateLoader(layout.installRoot);
      if (!mod || typeof mod.runSelfUpdate !== 'function') throw new Error('源码更新模块不可用');
      const res = await mod.runSelfUpdate(layout.installRoot, {
        onStage: (stage, progress) => {
          if (stage === 'preflight') { j.stage = 'checking'; j.progress = Math.max(j.progress, 8); }
          else if (stage === 'fetching') { j.stage = 'fetching'; j.progress = Math.max(j.progress, Math.min(50, Math.round(10 + Number(progress || 0) * 0.5))); }
          else if (stage === 'merging') { j.stage = 'merging'; j.progress = Math.max(j.progress, 62); }
          else if (stage === 'done') { j.progress = Math.max(j.progress, 96); }
        },
      });
      if (!res || !res.ok) throw new Error((res && res.error) || '更新源码失败');
      const fromSha = String(res.from || '');
      const toSha = String(res.sha || res.to || '');
      if (res.updated === false || res.upToDate) {
        pushHistory({
          id: j.id, kind: 'update', mode: 'source', packageKind: 'source', status: 'done', upToDate: true,
          fromVersion: runningVersion, toVersion: runningVersion, fromSha, toSha,
          at: j.startedAt, finishedAt: nowIso(),
        });
        finishJob(j, { status: 'done', stage: 'done', progress: 100, detail: { ...j.detail, upToDate: true, fromSha, toSha } });
        return;
      }
      pushHistory({
        id: j.id, kind: 'update', mode: 'source', packageKind: 'source', status: 'done',
        fromVersion: runningVersion, toVersion: runningVersion, fromSha, toSha,
        at: j.startedAt, finishedAt: nowIso(),
      });
      const autoRestart = await notifyApplied({
        kind: 'update', mode: 'source', fromVersion: runningVersion, toVersion: runningVersion, fromSha, toSha,
      });
      finishJob(j, {
        status: 'done', stage: 'done', progress: 100,
        detail: {
          ...j.detail, fromSha, toSha, restartRequired: true,
          ...(autoRestart ? { autoRestart } : {}),
        },
      });
    } catch (error) {
      pushHistory({
        id: j.id, kind: 'update', mode: 'source', packageKind: 'source', status: 'failed',
        fromVersion: runningVersion, toVersion: runningVersion,
        at: j.startedAt, finishedAt: nowIso(), error: trimErr(error?.message || error),
      });
      finishJob(j, { status: 'failed', stage: 'failed', error: trimErr(error?.message || error) || '更新失败' });
    }
  }

  function startUpdate() {
    if (job && job.status === 'running') return { ok: false, busy: true, error: '更新正在进行中，请稍候' };
    const j = {
      id: newId('upd'), kind: 'update', mode: layout.mode, packageKind: layout.packageKind || '',
      status: 'running', stage: 'preparing', progress: 1, error: '', detail: {},
      startedAt: nowIso(), finishedAt: '',
    };
    job = j;
    jobPromise = (layout.mode === 'source' ? runSourceUpdate(j) : runPackageUpdate(j)).catch((error) => {
      finishJob(j, { status: 'failed', stage: 'failed', error: trimErr(error?.message || error) || '更新失败' });
    });
    return { ok: true, started: true, job: snap(job) };
  }

  // ── 回滚 ─────────────────────────────────────────────────────────────

  async function runPackageRollback(j, entry) {
    try {
      const backupDir = join(backupRoot, entry.backupId);
      j.stage = 'verifying';
      j.progress = 10;
      let manifest;
      try {
        manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'));
      } catch (error) {
        throw new Error(`读取回滚清单失败：${error?.message || error}`, { cause: error });
      }
      if (!manifest || !Array.isArray(manifest.files)) throw new Error('回滚清单损坏');
      const current = diskVersion();
      if (current && entry.toVersion && current !== entry.toVersion) {
        throw new Error(`当前插件版本是 ${current}，不是这次更新后的 ${entry.toVersion}，不能直接回滚`);
      }
      j.stage = 'applying';
      j.progress = 25;
      await rollbackManifest(manifest, backupDir, {
        onProgress: (done, total) => {
          j.detail.filesDone = done;
          j.detail.filesTotal = total;
          j.progress = Math.max(j.progress, Math.round(25 + (done / Math.max(1, total)) * 70));
        },
      });
      pushHistory({
        id: j.id, kind: 'rollback', mode: 'package', packageKind: entry.packageKind,
        status: 'done', fromVersion: entry.toVersion, toVersion: entry.fromVersion || manifest.fromVersion,
        at: j.startedAt, finishedAt: nowIso(),
      });
      layout = detectInstallLayout({ pluginDir });
      const toVersion = entry.fromVersion || manifest.fromVersion;
      const autoRestart = await notifyApplied({
        kind: 'rollback', mode: 'package', fromVersion: entry.toVersion, toVersion,
      });
      finishJob(j, {
        status: 'done', stage: 'done', progress: 100,
        detail: {
          ...j.detail, toVersion, restartRequired: true,
          ...(autoRestart ? { autoRestart } : {}),
        },
      });
    } catch (error) {
      pushHistory({
        id: j.id, kind: 'rollback', mode: 'package', packageKind: entry.packageKind,
        status: 'failed', fromVersion: entry.toVersion, toVersion: entry.fromVersion || '',
        at: j.startedAt, finishedAt: nowIso(), error: trimErr(error?.message || error),
      });
      finishJob(j, { status: 'failed', stage: 'failed', error: trimErr(error?.message || error) || '回滚失败' });
    }
  }

  async function runSourceRollback(j, entry) {
    try {
      j.stage = 'preflight';
      j.progress = 5;
      const mod = await selfUpdateLoader(layout.installRoot);
      if (!mod || typeof mod.runSelfRollback !== 'function') throw new Error('源码回滚模块不可用');
      const res = await mod.runSelfRollback(layout.installRoot, entry.fromSha, {
        onStage: (stage) => {
          if (stage === 'merging') { j.stage = 'merging'; j.progress = Math.max(j.progress, 50); }
          else if (stage === 'done') { j.progress = Math.max(j.progress, 95); }
          else { j.stage = 'checking'; j.progress = Math.max(j.progress, 10); }
        },
      });
      if (!res || !res.ok) throw new Error((res && res.error) || '源码回滚失败');
      pushHistory({
        id: j.id, kind: 'rollback', mode: 'source', packageKind: 'source', status: 'done',
        fromVersion: runningVersion, toVersion: runningVersion,
        fromSha: entry.toSha || '', toSha: entry.fromSha,
        at: j.startedAt, finishedAt: nowIso(),
      });
      const autoRestart = await notifyApplied({
        kind: 'rollback', mode: 'source', fromVersion: runningVersion, toVersion: runningVersion, toSha: entry.fromSha,
      });
      finishJob(j, {
        status: 'done', stage: 'done', progress: 100,
        detail: {
          ...j.detail, toSha: entry.fromSha, restartRequired: true,
          ...(autoRestart ? { autoRestart } : {}),
        },
      });
    } catch (error) {
      pushHistory({
        id: j.id, kind: 'rollback', mode: 'source', packageKind: 'source', status: 'failed',
        fromVersion: runningVersion, toVersion: runningVersion,
        at: j.startedAt, finishedAt: nowIso(), error: trimErr(error?.message || error),
      });
      finishJob(j, { status: 'failed', stage: 'failed', error: trimErr(error?.message || error) || '回滚失败' });
    }
  }

  function startRollback(entryId = '') {
    if (job && job.status === 'running') return { ok: false, busy: true, error: '有任务正在进行中，请稍候' };
    const entry = entryId
      ? history.find((e) => e.id === entryId)
      : history.find((e) => canRollbackEntry(e));
    if (!entry || !canRollbackEntry(entry)) return { ok: false, error: '没有可回滚的更新记录' };
    const j = {
      id: newId('rb'), kind: 'rollback', mode: entry.mode, packageKind: entry.packageKind || '',
      status: 'running', stage: 'preparing', progress: 1, error: '',
      detail: { targetId: entry.id, fromVersion: entry.toVersion, toVersion: entry.fromVersion || '' },
      startedAt: nowIso(), finishedAt: '',
    };
    job = j;
    jobPromise = (entry.mode === 'source' ? runSourceRollback(j, entry) : runPackageRollback(j, entry)).catch((error) => {
      finishJob(j, { status: 'failed', stage: 'failed', error: trimErr(error?.message || error) || '回滚失败' });
    });
    return { ok: true, started: true, job: snap(job) };
  }

  return {
    status,
    startUpdate,
    startRollback,
    stopCleanup,
    whenIdle: () => Promise.resolve(jobPromise).then(() => snap(job)),
    _layout: () => ({ ...layout }),
  };
}
