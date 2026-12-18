/**
 * 导入执行：会话筛选与限额、单会话材料准备（解析 / 归一化 / 事件映射 / 修复与截断统计）、
 * 手写落盘（importSessions / importSessionsAsync）与调用方异步 writer（importSessionsWithWriter）。
 *
 * 两条路径共享同一套筛选、材料准备与结果聚合，只在「怎么落盘」上分叉；
 * 异步路径的扫描在 worker 中执行、材料读取走 fs/promises、每个会话之间让出事件循环。
 */
import { mkdirSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { MAX_IMPORT_SESSIONS, MAX_TEXT_CHARS } from './limits.mjs';
import { canonicalSessionId, dshSessionsDir, normalizeCwdForDsh } from './paths.mjs';
import { parseByKind, parseRawByKind } from './readers.mjs';
import { toDshEventsWithReport } from './events.mjs';
import { writeZstdFrames } from './zstd.mjs';
import { backupSessionFile, collectSessionDirs, sessionFilesInDir } from './backup.mjs';
import { attachSessionToWorkspaceFileSync } from './workspace.mjs';
import { listWorkBuddySessions, listWorkBuddySessionsAsync } from './scan.mjs';

/** 让出一次事件循环（setImmediate），让宿主定时器/其它请求在会话之间得到调度。 */
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/** 路径归一化：比较 cwd 时统一斜杠与大小写（Windows 不区分大小写）。 */
function normPath(p) {
  return String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/g, '').toLowerCase();
}

/**
 * 导入会话。
 *
 * @param {object} opts
 * @param {string[]} [opts.keys] 复合键 `clientId:sessionId`（存在时**唯一生效**；空数组 = 0 条）
 * @param {string[]} [opts.sessionIds] 只导这些（旧语义，仅按 id；空 = 全部可导的）
 * @param {string} [opts.cwd] 只导这个 cwd 下的。**按归一化路径比较** ——
 *   DB 里混用正反斜杠（45 个正斜杠 / 30 个反斜杠），直接 `===` 会比不上。
 * @param {string} [opts.clientId] 只导这个客户端的
 * @param {string} [opts.userId] 只导这个账号的
 * @param {boolean} [opts.force] 覆盖已存在的（覆盖前备份一份 `.bak`）
 * @param {number} [opts.minMsgs]
 * @param {boolean} [opts.dryRun]
 * @param {Array<object>} [opts.sources] 可注入的客户端源（测试用）
 * @param {string} [opts.sessionsDir] 可注入的 dsh 会话目录（测试用）
 * @param {string} [opts.backupDir] 可注入的备份根目录（测试用）
 * @returns {{scanned:number, imported:number, skipped:number, failed:number, backups:number, msgs:number, items:Array<object>}}
 */
/** 筛选谓词（keys / sessionIds / cwd），同步与异步选择共用，避免过滤语义漂移。 */
function buildImportListFilter({ sessionIds, keys, cwd }) {
  const hasKeys = Array.isArray(keys);
  const wantedKeys = hasKeys
    ? new Set(keys.map(String).filter((k) => {
      const i = k.indexOf(':');
      return i > 0 && i < k.length - 1;
    }))
    : null;
  const wanted = !hasKeys && sessionIds && sessionIds.length ? new Set(sessionIds.map(String)) : null;
  const wantCwd = cwd ? normPath(cwd) : '';
  return (s) => {
    if (wantedKeys) {
      if (!wantedKeys.has(`${s.clientId}:${s.sessionId}`)) return false;
    } else if (wanted && !wanted.has(s.sessionId)) return false;
    if (wantCwd && normPath(s.cwd) !== wantCwd) return false;
    return true;
  };
}

function scanListOptsOf({ minMsgs = 1, clientId, userId, sources, sessionsDir }) {
  const listOpts = { minMsgs, clientId, userId };
  if (sources) listOpts.sources = sources;
  if (sessionsDir) listOpts.sessionsDir = sessionsDir;
  return listOpts;
}

/** 筛选要导入的会话（同步版本）。 */
export function selectImportList(params) {
  return listWorkBuddySessions(scanListOptsOf(params)).filter(buildImportListFilter(params));
}

/** 筛选要导入的会话（异步版本：扫描走 worker，其余过滤谓词与同步完全一致）。 */
export async function selectImportListAsync(params, asyncOpts = {}) {
  const list = await listWorkBuddySessionsAsync(scanListOptsOf(params), asyncOpts);
  return list.filter(buildImportListFilter(params));
}

/** 限制单次导入会话数（超出部分不处理，在结果里返回 truncatedSessions）。 */
function applySessionLimit(all, maxSessions = MAX_IMPORT_SESSIONS) {
  const rawLimit = Number(maxSessions);
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : MAX_IMPORT_SESSIONS;
  if (all.length <= limit) return { list: all, scanned: all.length, truncatedSessions: 0 };
  return { list: all.slice(0, limit), scanned: all.length, truncatedSessions: all.length - limit };
}

function selectLimitedImportList(opts, maxSessions = MAX_IMPORT_SESSIONS) {
  return applySessionLimit(selectImportList(opts), maxSessions);
}

async function selectLimitedImportListAsync(opts, maxSessions = MAX_IMPORT_SESSIONS) {
  return applySessionLimit(await selectImportListAsync(opts), maxSessions);
}

/** 单会话材料构建（解析结果 → 事件与修复/截断统计），同步/异步准备共用。 */
function buildImportMaterial(s, sess, maxTextChars = MAX_TEXT_CHARS) {
  const mergedCwd = normalizeCwdForDsh(sess.cwd || s.cwd);
  const mergedTitle = sess.title || s.title || '';
  const dshId = canonicalSessionId(s.sessionId);
  const createdAt = sess.msgs[0]?.time || Date.now();
  const { events, repair, limits } = toDshEventsWithReport(
    { title: mergedTitle, cwd: mergedCwd, msgs: sess.msgs },
    dshId,
    createdAt,
    { maxTextChars },
  );
  const repairedCount = repair.orphanResults + repair.syntheticResults + repair.duplicateCalls;
  return {
    sess,
    mergedCwd,
    mergedTitle,
    dshId,
    createdAt,
    events,
    repair,
    repairedCount,
    truncated: limits?.truncated || 0,
  };
}

/** 两个同步入口共用的单会话材料准备（解析 / 归一化 / 事件映射 / 修复与截断统计）。 */
function prepareImportMaterial(s, maxTextChars = MAX_TEXT_CHARS) {
  return buildImportMaterial(s, parseByKind(s.kind || 'workbuddy', s.src), maxTextChars);
}

/** 异步材料准备：文件读取走 fs/promises（不阻塞事件循环 I/O 等待），解析与映射复用同一实现。 */
async function prepareImportMaterialAsync(s, maxTextChars = MAX_TEXT_CHARS) {
  const kind = s.kind || 'workbuddy';
  const raw = await readFile(s.src, 'utf8');
  return buildImportMaterial(s, parseRawByKind(kind, raw, s.src), maxTextChars);
}

function emptyImportResult(scanned, truncatedSessions = 0) {
  return {
    scanned,
    imported: 0,
    skipped: 0,
    failed: 0,
    backups: 0,
    repaired: 0,
    truncated: 0,
    msgs: 0,
    items: [],
    ...(truncatedSessions ? { truncatedSessions } : {}),
  };
}

/** 覆盖前备份某会话所有同 id 目录里的日志，返回备份路径数组。 */
function backupAllSameIdDirs(sessionsRoot, dshId, candidates, backupDir) {
  const backupList = [];
  try {
    for (const dir of collectSessionDirs(sessionsRoot, dshId, candidates)) {
      for (const file of sessionFilesInDir(dir)) {
        backupList.push(backupSessionFile(file, {
          sessionsDir: sessionsRoot,
          ...(backupDir ? { backupDir } : {}),
        }));
      }
    }
  } catch (error) {
    const wrapped = new Error(`覆盖前备份失败：${String(error?.message || error)}`, { cause: error });
    wrapped.backups = backupList.slice();
    if (backupList.length) wrapped.backup = backupList[0];
    throw wrapped;
  }
  return backupList;
}

/** 把失败 item 附上已生成的备份路径。 */
function failedItem(s, error, backupList = []) {
  return {
    ...s,
    status: 'failed',
    error: String(error?.message || error),
    ...(backupList.length
      ? { backup: backupList[0], ...(backupList.length > 1 ? { backups: backupList } : {}) }
      : {}),
  };
}

/**
 * 导入会话（同步手写落盘；控制台 / CLI / 无 DSH 服务宿主）。
 *
 * 与原生路径共用 `prepareImportMaterial`（含工具配对修复与写入前自检、截断统计），
 * 写入成功后通过 `workspace.json` 文件回退把会话挂入对应工作区；投影缓存无法在
 * 无宿主服务时预热，因此调用方仍需重启 DSH（`needRestart:true`）。
 *
 * @param {object} opts
 * @param {string[]} [opts.keys] 复合键 `clientId:sessionId`（存在时**唯一生效**；空数组 = 0 条）
 * @param {string[]} [opts.sessionIds] 只导这些（旧语义，仅按 id；空 = 全部可导的）
 * @param {string} [opts.cwd] 只导这个 cwd 下的（归一化路径比较）
 * @param {string} [opts.clientId] 只导这个客户端的
 * @param {string} [opts.userId] 只导这个账号的
 * @param {boolean} [opts.force] 覆盖已存在的（覆盖前备份全部同 id 目录）
 * @param {number} [opts.minMsgs]
 * @param {boolean} [opts.dryRun]
 * @param {Array<object>} [opts.sources] 可注入的客户端源（测试用）
 * @param {string} [opts.sessionsDir] 可注入的 dsh 会话目录（测试用）
 * @param {string} [opts.backupDir] 可注入的备份根目录（测试用）
 * @param {string} [opts.dshHome] 可注入的 DSH 主目录（测试用；默认取 sessionsDir 的父目录）
 * @param {number} [opts.maxSessions]
 * @param {number} [opts.maxTextChars]
 * @param {AbortSignal} [opts.signal]
 * @returns {{scanned:number, imported:number, skipped:number, failed:number, backups:number, repaired:number, truncated:number, msgs:number, items:Array<object>}}
 */
export function importSessions({
  sessionIds, keys, cwd, clientId, userId, force = false, minMsgs = 1, dryRun = false, sources, sessionsDir, backupDir,
  dshHome, maxSessions = MAX_IMPORT_SESSIONS, maxTextChars = MAX_TEXT_CHARS, signal,
} = {}) {
  const { list, scanned, truncatedSessions } = selectLimitedImportList(
    { sessionIds, keys, cwd, clientId, userId, minMsgs, sources, sessionsDir },
    maxSessions,
  );
  const result = emptyImportResult(scanned, truncatedSessions);
  const sessionsRoot = sessionsDir || dshSessionsDir();

  for (const s of list) {
    if (signal?.aborted) {
      result.failed += 1;
      result.items.push(failedItem(s, new Error('导入已取消')));
      continue;
    }
    if (s.exists && !force) {
      result.skipped += 1;
      result.items.push({ ...s, status: 'skipped' });
      continue;
    }
    const backupList = [];
    try {
      const material = prepareImportMaterial(s, maxTextChars);
      const { sess, mergedCwd, dshId, events, repair, repairedCount, truncated } = material;
      if (!dryRun) {
        if (s.exists && force) {
          backupList.push(...backupAllSameIdDirs(sessionsRoot, dshId, [s.targetFile, s.existingFile], backupDir));
        }
        try {
          mkdirSync(dirname(s.targetFile), { recursive: true });
          writeZstdFrames(s.targetFile, events);
        } catch (error) {
          const backupNote = backupList.length ? `；备份：${backupList.join('；')}` : '';
          const wrapped = new Error(`写入会话失败：${String(error?.message || error)}${backupNote}`, { cause: error });
          if (backupList.length) { wrapped.backups = backupList.slice(); wrapped.backup = backupList[0]; }
          throw wrapped;
        }
        /*
         * 新文件写成功后才清理同 id 的遗留目录：写失败时旧目标由 writeZstdFrames
         * 原子保留，遗留目录也还没动（旧实现先删遗留目录再写，失败会丢副本）。
         */
        if (s.exists && force) {
          const targetDir = normPath(dirname(s.targetFile));
          for (const dir of collectSessionDirs(sessionsRoot, dshId, [s.existingFile])) {
            if (normPath(dir) === targetDir) continue;
            try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响新会话；重复副本仍可再整理 */ }
          }
        }
      }
      let attach = { attached: false, reason: '会话没有 cwd' };
      if (!dryRun && mergedCwd) {
        try {
          attach = attachSessionToWorkspaceFileSync(dshHome || dirname(sessionsRoot), dshId, mergedCwd);
        } catch (error) {
          attach = { attached: false, reason: `文件回退失败：${String(error?.message || error)}` };
        }
      }
      result.imported += 1;
      result.msgs += sess.msgs.length;
      if (backupList.length) result.backups += backupList.length;
      if (repairedCount) result.repaired += repairedCount;
      if (truncated) result.truncated += truncated;
      result.items.push({
        ...s,
        events: events.length,
        status: dryRun ? 'convertible' : 'imported',
        ...(repairedCount ? { repair } : {}),
        ...(truncated ? { truncated } : {}),
        ...(backupList.length ? { backup: backupList[0] } : {}),
        ...(backupList.length > 1 ? { backups: backupList } : {}),
        ...(dryRun ? {} : {
          native: false,
          attached: attach.attached,
          ...(attach.workspacePath ? { workspacePath: attach.workspacePath } : {}),
          ...(attach.attached ? {} : { attachReason: attach.reason || '未知原因' }),
        }),
      });
    } catch (error) {
      result.failed += 1;
      /*
       * 备份阶段中途失败时，已生成的备份挂在 error.backups 上（局部 backupList 还是空的）——
       * 丢掉它会让磁盘上真实存在的 .bak 在结果/面板里完全看不到。
       */
      const failedBackups = backupList.length
        ? backupList
        : (Array.isArray(error?.backups) ? error.backups.filter(Boolean) : (error?.backup ? [error.backup] : []));
      if (failedBackups.length) result.backups += failedBackups.length;
      result.items.push(failedItem(s, error, failedBackups));
    }
  }

  return result;
}

/**
 * 手写落盘 writer：把同步 importSessions 的写入/备份/清理/回退挂载逻辑交给异步循环复用，
 * 使 importSessionsAsync 与 importSessions 结果语义一致（同一套聚合与错误包装）。
 *
 * 与同步实现的两点刻意对齐：
 *   · 备份阶段失败时不把部分备份挂在错误上（同步循环的 failedItem 只带当时已成功返回的列表）；
 *   · 新文件写入成功后才清理同 id 的遗留目录（写入失败时旧目标由原子写保留）。
 */
function createManualSessionWriter({ dshHome } = {}) {
  return async function writeManualSession({
    header, events, dshId, cwd, targetFile, existingFile, exists, force, sessionsDir, backupDir, item,
  }) {
    const sessionsRoot = sessionsDir || dshSessionsDir();
    let backupList = [];
    if (exists && force) {
      try {
        backupList = backupAllSameIdDirs(
          sessionsRoot, dshId, [targetFile, item?.existingFile || existingFile], backupDir,
        );
      } catch (error) {
        // 保留已生成的备份（error.backups），别 new Error 时丢掉
        const wrapped = new Error(String(error?.message || error), { cause: error });
        if (Array.isArray(error?.backups) && error.backups.length) {
          wrapped.backups = error.backups.slice();
          wrapped.backup = error.backups[0];
        } else if (error?.backup) {
          wrapped.backups = [error.backup];
          wrapped.backup = error.backup;
        }
        throw wrapped;
      }
    }
    try {
      mkdirSync(dirname(targetFile), { recursive: true });
      writeZstdFrames(targetFile, [header, ...events]);
    } catch (error) {
      const backupNote = backupList.length ? `；备份：${backupList.join('；')}` : '';
      const wrapped = new Error(`写入会话失败：${String(error?.message || error)}${backupNote}`, { cause: error });
      if (backupList.length) { wrapped.backups = backupList.slice(); wrapped.backup = backupList[0]; }
      throw wrapped;
    }
    if (exists && force) {
      const targetDir = normPath(dirname(targetFile));
      for (const dir of collectSessionDirs(sessionsRoot, dshId, [existingFile || item?.existingFile])) {
        if (normPath(dir) === targetDir) continue;
        try { rmSync(dir, { recursive: true, force: true }); } catch { /* 清理失败不影响新会话；重复副本仍可再整理 */ }
      }
    }
    let attach = { attached: false, reason: '会话没有 cwd' };
    if (cwd) {
      try {
        attach = attachSessionToWorkspaceFileSync(dshHome || dirname(sessionsRoot), dshId, cwd);
      } catch (error) {
        attach = { attached: false, reason: `文件回退失败：${String(error?.message || error)}` };
      }
    }
    return {
      native: false,
      attached: attach.attached,
      ...(attach.workspacePath ? { workspacePath: attach.workspacePath } : {}),
      ...(attach.attached ? {} : { attachReason: attach.reason || '未知原因' }),
      ...(backupList.length ? { backup: backupList[0] } : {}),
      ...(backupList.length > 1 ? { backups: backupList } : {}),
    };
  };
}

/**
 * 导入会话（异步手写落盘；控制台与插件手写回退路径使用）。
 *
 * 与同步 `importSessions` 使用同一套筛选/材料构建/结果聚合，但选择阶段走 off-thread 扫描、
 * 每个会话异步读文件并在会话之间让出事件循环，不长时间独占宿主主线程。
 *
 * @param {object} opts 同 importSessions（含 dshHome / maxSessions / maxTextChars / signal）
 * @returns {Promise<{scanned:number, imported:number, skipped:number, failed:number, backups:number, repaired:number, truncated:number, msgs:number, items:Array<object>}>}
 */
export async function importSessionsAsync(opts = {}) {
  const { dshHome, ...rest } = opts || {};
  return importSessionsWithWriter({ ...rest, writer: createManualSessionWriter({ dshHome }) });
}

/**
 * 与 importSessions 相同的筛选 / 转换流程，但把**落盘**交给调用方的异步 writer。
 *
 * 用途：dsh 插件在宿主内运行时走 DSH 原生服务（sessionPersistence 写日志、
 * workspaceRegistry 挂工作区、投影缓存预热），不再手写文件 —— 手写文件只在
 * CLI / 独立控制台 / 没有这些服务的旧宿主里作为回退。
 *
 * writer 收到每个待导入会话的最终材料：
 *   `{ item, session, header, events, dshId, cwd, title, createdAt, targetFile,
 *      existingFile?, force, exists, sessionsDir, backupDir?, signal? }`
 * 其中 `header` 是首帧头、`events` 是 seq 从 0 连续递增的事件数组（不含头）。
 * 返回值里的 `backup` / `backups` / `attached` / `workspacePath` / `warmed` / `native`
 * 会并入对应 item 与结果计数；抛错则该项记为 failed（`error.backups` 也会保留）。
 *
 * @param {object} opts 同 importSessions，外加 `writer`（必填）、`onProgress`、`signal`
 * @returns {Promise<{scanned:number, imported:number, skipped:number, failed:number, backups:number, repaired:number, truncated:number, msgs:number, items:Array<object>}>}
 */
export async function importSessionsWithWriter({
  sessionIds, keys, cwd, clientId, userId, force = false, minMsgs = 1, dryRun = false, sources, sessionsDir, backupDir,
  writer, onProgress, signal, maxSessions = MAX_IMPORT_SESSIONS, maxTextChars = MAX_TEXT_CHARS,
} = {}) {
  if (typeof writer !== 'function') throw new TypeError('importSessionsWithWriter 需要 writer 函数');
  const { list, scanned, truncatedSessions } = await selectLimitedImportListAsync(
    { sessionIds, keys, cwd, clientId, userId, minMsgs, sources, sessionsDir },
    maxSessions,
  );
  const result = emptyImportResult(scanned, truncatedSessions);
  const sessionsRoot = sessionsDir || dshSessionsDir();
  let done = 0;

  for (const s of list) {
    done += 1;
    /* 会话之间让出事件循环：批量导入不再连续占用宿主主线程。 */
    await yieldToEventLoop();
    if (signal?.aborted) {
      result.failed += 1;
      result.items.push(failedItem(s, new Error('导入已取消')));
      continue;
    }
    if (s.exists && !force) {
      result.skipped += 1;
      result.items.push({ ...s, status: 'skipped' });
      continue;
    }
    try {
      const material = await prepareImportMaterialAsync(s, maxTextChars);
      const { sess, mergedCwd, mergedTitle, dshId, createdAt, events: all, repairedCount, truncated } = material;
      /* toDshEvents 第一项是磁盘首帧头；事件本身 seq 已从 0 连续递增。 */
      const header = all[0];
      const events = all.slice(1);
      let wrote = null;
      if (!dryRun) {
        wrote = await writer({
          item: s,
          session: sess,
          header,
          events,
          dshId,
          cwd: mergedCwd,
          title: mergedTitle,
          createdAt,
          targetFile: s.targetFile,
          ...(s.existingFile ? { existingFile: s.existingFile } : {}),
          force: Boolean(force),
          exists: Boolean(s.exists),
          sessionsDir: sessionsRoot,
          ...(backupDir ? { backupDir } : {}),
          ...(signal ? { signal } : {}),
        });
      }
      const backupList = wrote && typeof wrote === 'object'
        ? (Array.isArray(wrote.backups) ? wrote.backups.filter(Boolean) : (wrote.backup ? [wrote.backup] : []))
        : [];
      const extra = wrote && typeof wrote === 'object'
        ? {
          ...(wrote.native !== undefined ? { native: wrote.native } : {}),
          ...(wrote.attached !== undefined ? { attached: wrote.attached } : {}),
          ...(wrote.workspacePath ? { workspacePath: wrote.workspacePath } : {}),
          ...(wrote.warmed !== undefined ? { warmed: wrote.warmed } : {}),
          ...(wrote.attachReason ? { attachReason: wrote.attachReason } : {}),
          ...(wrote.warmReason ? { warmReason: wrote.warmReason } : {}),
          ...(backupList.length ? { backup: wrote.backup || backupList[0] } : {}),
          ...(backupList.length > 1 ? { backups: backupList } : {}),
        }
        : {};
      if (backupList.length) result.backups += backupList.length;
      result.imported += 1;
      result.msgs += sess.msgs.length;
      if (repairedCount) result.repaired += repairedCount;
      if (truncated) result.truncated += truncated;
      result.items.push({
        ...s,
        events: all.length,
        status: dryRun ? 'convertible' : 'imported',
        ...(repairedCount ? { repair: material.repair } : {}),
        ...(truncated ? { truncated } : {}),
        ...extra,
      });
    } catch (error) {
      result.failed += 1;
      const failedBackups = Array.isArray(error?.backups) ? error.backups.filter(Boolean) : (error?.backup ? [error.backup] : []);
      if (failedBackups.length) result.backups += failedBackups.length;
      result.items.push(failedItem(s, error, failedBackups));
    }
    if (typeof onProgress === 'function') {
      try { onProgress({ done, total: list.length, item: result.items[result.items.length - 1] }); } catch { /* 进度回调失败不影响导入 */ }
    }
  }

  return result;
}
