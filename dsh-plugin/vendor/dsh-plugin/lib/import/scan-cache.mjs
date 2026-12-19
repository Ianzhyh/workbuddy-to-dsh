/**
 * 导入盘点摘要缓存的落盘存储（跨进程复用）。
 *
 * 为什么需要：插件侧的控制台是「按需拉起 + 闲置退出」的，每次重新进控制台都是
 * 新进程 —— 纯内存摘要缓存意味着每次首屏 `/api/import` 都要重扫 4 个客户端约
 * 1GB 的 jsonl（实测 8~10 秒），「对话导入」区块一直挂骨架屏。摘要只含
 * title/cwd/条数，读取方仍按 mtime+size 校验失效：文件变了就重解析，没变直接
 * 命中；不替代真正导入时的目标文件重读。
 *
 * 单测进程（NODE_TEST_CONTEXT）默认不读写用户的真实缓存文件；可用
 * `WORKBUDDY_IMPORT_SCAN_CACHE=<path>` 指定路径，或 `=0` / `off` 关闭。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const CACHE_FILE = (() => {
  const raw = String(process.env.WORKBUDDY_IMPORT_SCAN_CACHE || '').trim();
  if (raw === '0' || raw === 'off') return '';
  if (raw) return raw;
  if (process.env.NODE_TEST_CONTEXT) return '';
  return join(homedir(), '.workbuddy-bridge', 'import-scan-cache.json');
})();

let persistTimer = null;
let pendingMap = null;

/** 当前进程使用的缓存文件路径（'' = 不落盘）。 */
export function scanCacheFile() {
  return CACHE_FILE;
}

/**
 * 首次盘点前把上次进程的摘要缓存读回内存（损坏/缺文件一律当空）。
 * 只保留仍然存在的文件，按上限截断。
 */
export function loadScanCacheFromDisk(map, limit = 4000) {
  if (!CACHE_FILE) return;
  try {
    const parsed = JSON.parse(readFileSync(CACHE_FILE, 'utf8'));
    const rows = Array.isArray(parsed?.entries) ? parsed.entries : [];
    for (const row of rows) {
      if (!Array.isArray(row) || row.length < 6) continue;
      const [file, mtimeMs, size, title, cwd, count] = row;
      if (typeof file !== 'string' || typeof mtimeMs !== 'number' || typeof size !== 'number'
        || typeof count !== 'number' || !existsSync(file)) continue;
      map.set(file, {
        mtimeMs,
        size,
        summary: { title: typeof title === 'string' ? title : '', cwd: typeof cwd === 'string' ? cwd : '', count },
      });
      if (map.size >= limit) break;
    }
  } catch { /* 没缓存 / 损坏：按冷扫描 */ }
}

/** 序列化当前摘要缓存并原子替换落盘（失败静默，下次扫描再试）。 */
export function persistScanCache(map) {
  if (!CACHE_FILE) return;
  try {
    const entries = [];
    for (const [file, hit] of map) {
      if (!hit || !hit.summary) continue;
      entries.push([file, hit.mtimeMs, hit.size, hit.summary.title || '', hit.summary.cwd || '', hit.summary.count || 0]);
    }
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    const tmp = `${CACHE_FILE}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ v: 1, entries }), 'utf8');
    renameSync(tmp, CACHE_FILE);
  } catch { /* 写不进去不影响功能 */ }
}

/** 合并短时间内的多次缓存变更，只落盘一次（不阻塞事件循环）。 */
export function schedulePersistScanCache(map) {
  if (!CACHE_FILE || persistTimer) return;
  pendingMap = map;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    const target = pendingMap;
    pendingMap = null;
    if (target) persistScanCache(target);
  }, 500);
  persistTimer.unref?.();
}
