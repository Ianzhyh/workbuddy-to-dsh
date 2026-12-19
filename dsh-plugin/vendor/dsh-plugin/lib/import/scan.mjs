/**
 * 会话盘点：sqlite 索引只读、扫描摘要缓存（mtime + size 失效、LRU 淘汰）、
 * 全量会话列表（含历史遗留目录键的 exists 判定）与按「客户端 × 账号」分组。
 *
 * 同步 listWorkBuddySessions 供 CLI/测试/兼容调用；宿主路由/控制台/工具使用
 * listWorkBuddySessionsAsync（off-thread worker 解析，结果与同步逐项一致，缓存仍归主进程）。
 */
import { createRequire } from 'node:module';
import { existsSync, promises as fsp, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import {
  WB_DB, canonicalSessionId, dshSessionsDir, encodeSegment, mangleCwd, normalizeCwdForDsh,
} from './paths.mjs';
import { parseByKind, parseRawByKind } from './readers.mjs';
import { CLIENT_SOURCES } from './sources.mjs';
import { parseSummaryInWorker } from './worker-client.mjs';
import { loadScanCacheFromDisk, schedulePersistScanCache } from './scan-cache.mjs';

/* ────────────────────────── 索引 / 盘点 ────────────────────────── */

/**
 * 读某个客户端的 sessions 表（只读）→ `Map<sessionId, {cwd, title, userId}>`。
 *
 * 为什么要读 DB：`cwd` 在 jsonl 里**基本没有**（7.5 万行里只出现 1 次），
 * 而 DB 里 75 个有值且大多目录真实存在。`user_id` 也只有 DB 里有 —— 那是
 * 区分「同一个客户端的哪个账号」的唯一依据。
 *
 * Node < 22 没有 `node:sqlite`，此时静默退化为只用 jsonl 里的信息。
 *
 * @param {string} [dbPath]
 * @returns {Map<string, {cwd: string, title: string, userId: string}>}
 */
/**
 * sqlite 索引解析缓存：键为 dbPath，按「主库 + WAL」指纹（字节数 + mtimeMs）失效。
 *
 * 每次盘点都要开库查整张 sessions 表（本机两库合计 ~25ms，且同步阻塞主线程）；
 * 而库只在客户端自身写会话时变化 —— 指纹不变就直接复用已解析的 Map。
 */
const SESSION_INDEX_CACHE = new Map();

function dbFingerprint(dbPath) {
  const part = (p) => {
    try {
      const st = statSync(p);
      return `${st.size}:${st.mtimeMs}`;
    } catch {
      return '-';
    }
  };
  return `${part(dbPath)}|${part(`${dbPath}-wal`)}`;
}

export function readSessionIndex(dbPath = WB_DB) {
  if (!dbPath || !existsSync(dbPath)) {
    if (dbPath) SESSION_INDEX_CACHE.delete(dbPath);
    return new Map();
  }
  const fp = dbFingerprint(dbPath);
  const hit = SESSION_INDEX_CACHE.get(dbPath);
  if (hit && hit.fp === fp) return new Map(hit.index);
  const idx = new Map();
  let sqlite;
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite');
  } catch {
    return idx;
  }
  try {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    for (const r of db.prepare('SELECT id, cwd, title, custom_title, user_id FROM sessions').all()) {
      idx.set(String(r.id), {
        cwd: r.cwd || '',
        title: r.custom_title || r.title || '',
        userId: r.user_id || '',
      });
    }
    db.close();
  } catch {
    /* DB 锁 / 损坏 / 没有该表：退化为 jsonl 提取 */
  }
  SESSION_INDEX_CACHE.set(dbPath, { fp, index: idx });
  return new Map(idx);
}

/* ────────────────────────── 扫描缓存 ────────────────────────── */

/* 缓存摘要（title / cwd / 条数），按 mtime + size 失效；真正导入时仍重读目标文件。
 * 冷扫描 4 个客户端 480 文件约 1GB 要 8~16 秒；摘要还会跨进程落盘（见 scan-cache.mjs），
 * 控制台按需拉起 + 闲置退出后不必每次重扫。 */
const IMPORT_SCAN_CACHE = new Map();
const SCAN_CACHE_LIMIT = 4000; // LRU 上限，避免长期运行无限增长

let scanCacheLoaded = false;
function ensureImportScanCacheLoaded() {
  if (!scanCacheLoaded) { scanCacheLoaded = true; loadScanCacheFromDisk(IMPORT_SCAN_CACHE, SCAN_CACHE_LIMIT); }
}
function schedulePersistImportScanCache() { schedulePersistScanCache(IMPORT_SCAN_CACHE); }
/** 清空扫描缓存（测试用；生产进程里按文件 mtime/size 自动失效）。 */
export function clearImportScanCache() {
  IMPORT_SCAN_CACHE.clear();
}
/** 清理源文件已不存在的缓存项（返回清理个数）。 */
export function pruneImportScanCache() {
  let removed = 0;
  for (const file of [...IMPORT_SCAN_CACHE.keys()]) {
    if (!existsSync(file)) {
      IMPORT_SCAN_CACHE.delete(file);
      removed += 1;
    }
  }
  if (removed) schedulePersistImportScanCache();
  return removed;
}

/** 测试/诊断：当前扫描缓存条数。 */
export function importScanCacheSize() {
  return IMPORT_SCAN_CACHE.size;
}

/** @returns {{title:string,cwd:string,count:number}} */
function summaryOfSession(sess) {
  return { title: sess.title, cwd: sess.cwd, count: sess.msgs.length };
}

/** 命中缓存时刷新 LRU 顺序。 */
function readCachedSummary(file, st) {
  const hit = IMPORT_SCAN_CACHE.get(file);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
    IMPORT_SCAN_CACHE.delete(file);
    IMPORT_SCAN_CACHE.set(file, hit);
    return { hit: true, summary: hit.summary };
  }
  return { hit: false, summary: null };
}

/** 写入摘要并按容量上限淘汰最旧项（同步/异步路径共用同一缓存规则）。 */
function storeScanSummary(file, st, summary) {
  const hit = IMPORT_SCAN_CACHE.get(file);
  if (hit) IMPORT_SCAN_CACHE.delete(file);
  IMPORT_SCAN_CACHE.set(file, { mtimeMs: st.mtimeMs, size: st.size, summary });
  while (IMPORT_SCAN_CACHE.size > SCAN_CACHE_LIMIT) {
    const oldest = IMPORT_SCAN_CACHE.keys().next().value;
    if (oldest === undefined) break;
    IMPORT_SCAN_CACHE.delete(oldest);
  }
  schedulePersistImportScanCache();
  return summary;
}

/** 同步取摘要（按 mtime+size 命中缓存；未命中时同步读文件解析）。 */
function scanSummaryEntrySync(kind, file) {
  let st;
  try {
    st = statSync(file);
  } catch {
    IMPORT_SCAN_CACHE.delete(file);
    return null;
  }
  const cached = readCachedSummary(file, st);
  if (cached.hit) return { summary: cached.summary, size: st.size };
  let summary = null;
  try {
    summary = summaryOfSession(parseByKind(kind, file));
  } catch {
    summary = null;
  }
  storeScanSummary(file, st, summary);
  return { summary, size: st.size };
}

function abortReason(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('扫描已取消');
  error.name = 'AbortError';
  return error;
}

/**
 * 异步取摘要：缓存命中不碰 worker；未命中先交给 worker 解析，worker 不可用/失败时
 * 退回进程内异步读 + 同一解析器（结果一致，但回退期间解析仍占用主线程）。
 */
async function scanSummaryEntryAsync(kind, file, state, preStat) {
  if (state.signal?.aborted) throw abortReason(state.signal);
  let st = preStat;
  if (st === undefined) {
    try {
      st = await fsp.stat(file);
    } catch {
      st = null;
    }
  }
  if (!st) {
    IMPORT_SCAN_CACHE.delete(file);
    return null;
  }
  if (state.signal?.aborted) throw abortReason(state.signal);
  const cached = readCachedSummary(file, st);
  if (cached.hit) return { summary: cached.summary, size: st.size };

  let summary = null;
  let parsed = false;
  if (state.useWorker && !state.workerFailed) {
    try {
      summary = await parseSummaryInWorker(kind, file, state.signal);
      parsed = true;
    } catch (error) {
      if (state.signal?.aborted || error?.name === 'AbortError') {
        throw state.signal?.aborted ? abortReason(state.signal) : error;
      }
      state.workerFailed = true;
      state.fallbackReason = String(error?.message || error);
    }
  }
  if (!parsed) {
    if (state.signal?.aborted) throw abortReason(state.signal);
    try {
      const raw = await fsp.readFile(file, 'utf8');
      if (state.signal?.aborted) throw abortReason(state.signal);
      summary = summaryOfSession(parseRawByKind(kind, raw, file));
    } catch (error) {
      if (error?.name === 'AbortError' || state.signal?.aborted) {
        throw error?.name === 'AbortError' ? error : abortReason(state.signal);
      }
      summary = null;
    }
  }
  storeScanSummary(file, st, summary);
  return { summary, size: st.size };
}

/**
 * 扫 sessionsDir 下所有「项目目录/<会话目录>/session*.jsonl*」，按会话目录名归组。
 *
 * 为什么必须扫全目录而不是只查按 cwd 算出的规范路径：
 * DSH 的 `findLog(id)` 是遍历**所有项目目录**找 `encodeSegment(id)` 目录；
 * 历史遗留目录键（如 `--E-饥饿鲨--` 与规范 `--E-~9965~997F~9CA8--`）下已有同 id 会话时，
 * `persistence.create` 会报 `session "…" already exists`（实测 2026-12-18）。
 * 盘点的 `exists` 必须用同一判据，否则界面显示「未导入」、点导入却失败。
 *
 * @returns {Map<string, string[]>} 会话目录名 → 该目录下的会话文件绝对路径列表
 */
function scanExistingSessionFiles(sessionsDir) {
  const map = new Map();
  let projects;
  try {
    projects = readdirSync(sessionsDir, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const proj of projects) {
    if (!proj.isDirectory()) continue;
    const pdir = join(sessionsDir, proj.name);
    let subs;
    try {
      subs = readdirSync(pdir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const sub of subs) {
      if (!sub.isDirectory()) continue;
      const sdir = join(pdir, sub.name);
      let files;
      try {
        files = readdirSync(sdir).filter((f) => /^session(\.v\d+)?\.jsonl(\.zstd)?$/.test(f));
      } catch {
        continue;
      }
      if (!files.length) continue;
      if (!map.has(sub.name)) map.set(sub.name, []);
      for (const f of files) map.get(sub.name).push(join(sdir, f));
    }
  }
  return map;
}

/**
 * 扫描计划（同步版）：目录枚举 + 各客户端 sqlite 索引。
 * 异步版见 planScanAsync（同规则、顺序与产出，仅把目录遍历/stat 改并发异步）。
 */
function planScan({ minMsgs = 1, clientId, userId, sources = CLIENT_SOURCES, sessionsDir = dshSessionsDir() } = {}) {
  const clients = sources.filter(
    (c) => existsSync(c.projects) && (!clientId || c.id === clientId),
  );
  /* 所有项目目录里已有的同 id 会话（含历史遗留目录键） */
  const existingSessionFiles = scanExistingSessionFiles(sessionsDir);
  const tasks = [];

  for (const client of clients) {
    const index = client.kind === 'workbuddy' ? readSessionIndex(client.db) : new Map();

    /*
     * 目录结构因客户端而异：
     *   workbuddy / qoder   <projects>/<项目目录>/<sessionId>.jsonl
     *   codex               <sessions>/<年>/<月>/<日>/rollout-….jsonl   （扁平，无项目层）
     * 所以先把所有 jsonl 找出来，连同「项目名」一起交给下面统一处理。
     */
    const entries = [];
    if (client.kind === 'codex') {
      const walk = (d, depth = 0) => {
        if (depth > 4) return;
        let es;
        try {
          es = readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of es) {
          const p = join(d, e.name);
          if (e.isDirectory()) walk(p, depth + 1);
          else if (e.name.endsWith('.jsonl')) entries.push({ file: p, project: 'codex' });
        }
      };
      walk(client.projects);
    } else {
      let projects;
      try {
        projects = readdirSync(client.projects, { withFileTypes: true }).filter((d) => d.isDirectory());
      } catch {
        projects = [];
      }
      for (const p of projects) {
        const dir = join(client.projects, p.name);
        let files;
        try {
          files = readdirSync(dir).filter((f) => f.endsWith('.jsonl') && !f.includes('file-rollback'));
        } catch {
          continue;
        }
        for (const f of files) entries.push({ file: join(dir, f), project: p.name });
      }
    }

    for (const { file, project } of entries) {
      /* codex 的 sessionId 在文件名里：rollout-<时间>-<uuid>.jsonl */
      const base = basename(file, '.jsonl');
      const sessionId = client.kind === 'codex'
        ? (/^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base)?.[1] || base)
        : base;
      tasks.push({ client, index, file, project, sessionId });
    }
  }

  return { tasks, existingSessionFiles, sessionsDir, minMsgs, userId };
}

/** 异步版目录枚举（与同步版同序遍历）：readdir 交线程池并发，主线程不再被串行阻塞。 */
async function scanExistingSessionFilesAsync(sessionsDir) {
  const map = new Map();
  let projects;
  try { projects = await fsp.readdir(sessionsDir, { withFileTypes: true }); } catch { return map; }
  const pdirs = projects.filter((p) => p.isDirectory()).map((p) => join(sessionsDir, p.name));
  const subsByProj = await Promise.all(pdirs.map((pdir) => fsp.readdir(pdir, { withFileTypes: true }).catch(() => [])));
  const dirs = [];
  subsByProj.forEach((subs, i) => {
    for (const sub of subs) if (sub.isDirectory()) dirs.push({ sdir: join(pdirs[i], sub.name), id: sub.name });
  });
  const filesByDir = await Promise.all(dirs.map((x) => fsp.readdir(x.sdir).catch(() => [])));
  filesByDir.forEach((all, i) => {
    const files = all.filter((f) => /^session(\.v\d+)?\.jsonl(\.zstd)?$/.test(f));
    if (!files.length) return;
    const { sdir, id } = dirs[i];
    if (!map.has(id)) map.set(id, []);
    for (const f of files) map.get(id).push(join(sdir, f));
  });
  return map;
}

async function collectEntriesAsync(client) {
  const entries = [];
  if (client.kind === 'codex') {
    const walk = async (d, depth = 0) => {
      if (depth > 4) return;
      let es;
      try { es = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
      for (const e of es) {
        const p = join(d, e.name);
        if (e.isDirectory()) await walk(p, depth + 1);
        else if (e.name.endsWith('.jsonl')) entries.push({ file: p, project: 'codex' });
      }
    };
    await walk(client.projects);
    return entries;
  }
  let projects = [];
  try { projects = (await fsp.readdir(client.projects, { withFileTypes: true })).filter((d) => d.isDirectory()); } catch { /* 不存在/无权限 */ }
  const groups = await Promise.all(projects.map(async (p) => {
    const dir = join(client.projects, p.name);
    try {
      return (await fsp.readdir(dir)).filter((f) => f.endsWith('.jsonl') && !f.includes('file-rollback'))
        .map((f) => ({ file: join(dir, f), project: p.name }));
    } catch { return []; }
  }));
  for (const group of groups) for (const e of group) entries.push(e);
  return entries;
}

/** 异步盘点计划：与 planScan 产出完全一致（同一 buildScanRow / 过滤规则 / 顺序）。 */
async function planScanAsync(opts = {}) {
  const { minMsgs = 1, clientId, userId, sources = CLIENT_SOURCES, sessionsDir = dshSessionsDir() } = opts;
  const clients = sources.filter((c) => existsSync(c.projects) && (!clientId || c.id === clientId));
  const existingSessionFiles = await scanExistingSessionFilesAsync(sessionsDir);
  const tasks = [];
  for (const client of clients) {
    const index = client.kind === 'workbuddy' ? readSessionIndex(client.db) : new Map();
    const entries = await collectEntriesAsync(client);
    for (const { file, project } of entries) {
      const base = basename(file, '.jsonl');
      const sessionId = client.kind === 'codex'
        ? (/^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base)?.[1] || base)
        : base;
      tasks.push({ client, index, file, project, sessionId });
    }
  }
  return { tasks, existingSessionFiles, sessionsDir, minMsgs, userId };
}

/** 组装盘点行（同步/异步共用，字段与 exists/existingFile 判定完全一致）。 */
function buildScanRow({ client, index, file, project, sessionId }, summary, size, existingSessionFiles, sessionsDir) {
  const meta = index.get(sessionId);
  const sessCwd = summary.cwd || meta?.cwd || '';
  const sessTitle = summary.title || meta?.title || '';
  const uid = meta?.userId || '';

  const normCwd = normalizeCwdForDsh(sessCwd);
  const dshId = canonicalSessionId(sessionId);
  const idSegment = encodeSegment(dshId);
  const targetFile = join(
    sessionsDir,
    mangleCwd(normCwd),
    idSegment,
    'session.v4.jsonl.zstd',
  );
  /* 不再逐行 existsSync(targetFile)：scanExistingSessionFiles 已按 idSegment 目录收齐全部会话文件，命中即非空 */
  const storedFiles = existingSessionFiles.get(idSegment) || [];
  const existingFile = storedFiles[0] || '';
  return {
    key: `${client.id}:${sessionId}`,
    sessionId,
    project,
    title: sessTitle,
    cwd: sessCwd,
    userId: uid,
    clientId: client.id,
    clientName: client.name,
    kind: client.kind,
    msgs: summary.count,
    exists: Boolean(existingFile),
    ...(existingFile ? { existingFile } : {}),
    size,
    targetFile,
    src: file,
  };
}

/**
 * 盘点会话（同步版本；CLI / 测试 / 兼容调用方）。
 *
 * @param {object} [opts]
 * @param {number} [opts.minMsgs] 少于此消息数的会话不列
 * @param {string} [opts.clientId] 只列这个客户端（默认全部）
 * @param {string} [opts.userId] 只列这个账号
 * @returns {Array<object>}
 */
export function listWorkBuddySessions(opts = {}) {
  ensureImportScanCacheLoaded();
  if (IMPORT_SCAN_CACHE.size > SCAN_CACHE_LIMIT / 2) pruneImportScanCache();
  const plan = planScan(opts || {});
  const out = [];
  for (const task of plan.tasks) {
    const entry = scanSummaryEntrySync(task.client.kind, task.file);
    if (!entry || !entry.summary || !entry.summary.count || entry.summary.count < plan.minMsgs) continue;
    const meta = task.index.get(task.sessionId);
    if (plan.userId && (meta?.userId || '') !== plan.userId) continue;
    out.push(buildScanRow(task, entry.summary, entry.size, plan.existingSessionFiles, plan.sessionsDir));
  }
  return out.sort((a, b) => b.msgs - a.msgs);
}

/**
 * 盘点会话（异步版本，宿主路由 / 控制台 / 工具 / CLI 使用）。
 *
 * 未命中的会话文件由 worker 线程读取并解析，主线程在扫描期间保持可响应；
 * 结果、排序、过滤与缓存语义与 `listWorkBuddySessions` 完全一致。缓存命中时不启动/不占用 worker。
 * worker 不可用（启动失败/异常退出）时本次扫描剩余文件退回进程内异步读 + 同一解析器，
 * 仍能返回一致结果（回退期间解析会占用主线程）。
 *
 * @param {object} [scanOpts] 同 listWorkBuddySessions
 * @param {{signal?: AbortSignal, onProgress?: (p: {done:number,total:number,current:string}) => void, useWorker?: boolean}} [asyncOpts]
 * @returns {Promise<Array<object>>}
 */
export async function listWorkBuddySessionsAsync(scanOpts = {}, { signal, onProgress, useWorker = true } = {}) {
  if (signal?.aborted) throw abortReason(signal);
  ensureImportScanCacheLoaded();
  if (IMPORT_SCAN_CACHE.size > SCAN_CACHE_LIMIT / 2) pruneImportScanCache();
  const plan = await planScanAsync(scanOpts || {});
  const state = { signal, useWorker: useWorker !== false, workerFailed: false, fallbackReason: '' };
  const out = [];
  const total = plan.tasks.length;
  let done = 0;

  /* 每批 16 个文件并发 stat（线程池），再按原顺序串行处理 —— 顺序/缓存/进度语义与逐个 stat 一致 */
  const STAT_BATCH = 16;
  for (let base = 0; base < total; base += STAT_BATCH) {
    const batch = plan.tasks.slice(base, base + STAT_BATCH);
    const stats = await Promise.all(batch.map((t) => fsp.stat(t.file).catch(() => null)));
    for (let j = 0; j < batch.length; j += 1) {
      const task = batch[j];
      if (signal?.aborted) throw abortReason(signal);
      const entry = await scanSummaryEntryAsync(task.client.kind, task.file, state, stats[j]);
      done += 1;
      if (typeof onProgress === 'function') {
        try {
          onProgress({ done, total, current: task.file });
        } catch { /* 进度回调失败不影响扫描 */ }
      }
      if (!entry || !entry.summary || !entry.summary.count || entry.summary.count < plan.minMsgs) continue;
      const meta = task.index.get(task.sessionId);
      if (plan.userId && (meta?.userId || '') !== plan.userId) continue;
      out.push(buildScanRow(task, entry.summary, entry.size, plan.existingSessionFiles, plan.sessionsDir));
    }
  }

  return out.sort((a, b) => b.msgs - a.msgs);
}

/**
 * 把会话按「客户端 × 账号」聚合成面板要的结构。
 *
 * 面板要回答的问题：**这批对话是哪个客户端的哪个账号的？**
 *
 * @param {Array<object>} list listWorkBuddySessions 的结果
 * @param {Map<string,string>} [nicknames] uid → 昵称（来自桥，已解密）
 * @returns {Array<{clientId, clientName, users: Array<{userId, shortId, nickname, displayName, cwdGroups}>}>}
 */
export function groupByClientAndUser(list, nicknames = new Map()) {
  const byClient = new Map();

  for (const s of list) {
    if (!byClient.has(s.clientId)) {
      byClient.set(s.clientId, { clientId: s.clientId, clientName: s.clientName, users: new Map() });
    }
    const client = byClient.get(s.clientId);
    const uid = s.userId || '';
    if (!client.users.has(uid)) {
      const nick = (nicknames.get(uid) || '').trim();
      /*
       * Qoder / Codex 没有「账号」概念（数据里没有 user_id），
       * 此时 displayName 留空会让面板显示 "(未知账号)" —— 那看起来像出错了。
       * 给个如实的占位：「本机数据」。
       */
      const name = nick || (uid ? uid.slice(0, 8) : '');
      client.users.set(uid, {
        userId: uid,
        shortId: uid ? uid.slice(0, 8) : '',
        nickname: nick,
        displayName: name,
        /* 没有账号体系时，面板显示这个本地化占位 */
        isLocalOnly: !uid,
        groups: new Map(),
      });
    }
    const user = client.users.get(uid);
    const cwd = s.cwd || '';
    if (!user.groups.has(cwd)) {
      user.groups.set(cwd, { cwd, count: 0, msgs: 0, imported: 0, sessions: [] });
    }
    const g = user.groups.get(cwd);
    g.count += 1;
    g.msgs += s.msgs;
    if (s.exists) g.imported += 1;
    g.sessions.push({
      key: `${s.clientId}:${s.sessionId}`,
      sessionId: s.sessionId,
      title: s.title,
      msgs: s.msgs,
      exists: s.exists,
      clientId: s.clientId,
    });
  }

  return [...byClient.values()].map((c) => ({
    clientId: c.clientId,
    clientName: c.clientName,
    users: [...c.users.values()]
      .map((u) => ({
        userId: u.userId,
        shortId: u.shortId,
        nickname: u.nickname,
        displayName: u.displayName,
        isLocalOnly: u.isLocalOnly === true,
        groups: [...u.groups.values()].sort((a, b) => b.count - a.count),
      }))
      .sort((a, b) => {
        const ca = a.groups.reduce((n, g) => n + g.count, 0);
        const cb = b.groups.reduce((n, g) => n + g.count, 0);
        return cb - ca;
      }),
  }));
}
