/**
 * 两条 HTTP 路由（插件 /workbuddy/import 与控制台 /api/import）共用的请求映射入口：
 * 将请求体分派到 merge / restore-backup / import，并集中做参数映射与结果包装。
 */
import { findLatestSessionBackup, listSessionBackups, restoreBackupFile, restoreLatestBackup } from './backup.mjs';
import { importSessionsAsync, importSessionsWithWriter, selectImportListAsync } from './import-run.mjs';
import { mergeDuplicateSessionDirs } from './merge.mjs';

/**
 * 两条 HTTP 路由共用的请求入口（插件 `/workbuddy/import` 与控制台 `/api/import`）。
 *
 * 集中做参数映射，避免两边各写一份再次漂移（插件路由曾漏传 clientId/userId，
 * 导致「导入此账号 / 此客户端」变成全量导入）。
 *
 * @param {object} [body]
 * @param {{sources?: Array<object>, sessionsDir?: string, backupDir?: string,
 *   writer?: Function, onProgress?: Function, signal?: AbortSignal}} [opts]
 *   `writer` 存在时走 DSH 原生服务写入，否则走异步手写落盘（importSessionsAsync）；
 *   两条分支的选择阶段都使用 off-thread 异步扫描并在会话之间让出事件循环。
 * @returns {Promise<object>}
 */
export async function runImportRequest(body = {}, opts = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const dryRun = b.dryRun === true;
  if (b.action === 'merge') {
    const merged = mergeDuplicateSessionDirs({
      dryRun,
      ...(opts.sessionsDir ? { sessionsDir: opts.sessionsDir } : {}),
      ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    });
    return {
      ok: true,
      action: 'merge',
      ...merged,
      needRestart: !dryRun && (merged.moved > 0 || merged.quarantined > 0),
    };
  }
  if (b.action === 'restore-backup') {
    try {
      if (b.backupPath) {
        const restored = restoreBackupFile({
          backupFile: String(b.backupPath),
          ...(opts.sessionsDir ? { sessionsDir: opts.sessionsDir } : {}),
          ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
        });
        return { ok: true, action: 'restore-backup', restored: 1, ...restored, needRestart: true };
      }
      const key = String(b.key || '');
      if (!key) return { ok: false, action: 'restore-backup', error: '需要 key 或 backupPath' };
      const list = await selectImportListAsync({
        keys: [key],
        minMsgs: 0,
        ...(opts.sources ? { sources: opts.sources } : {}),
        ...(opts.sessionsDir ? { sessionsDir: opts.sessionsDir } : {}),
      });
      const s = list[0];
      if (!s) return { ok: false, action: 'restore-backup', error: '找不到对应会话' };
      const candidates = [s.existingFile, s.targetFile].filter(Boolean);
      const target = candidates.find((t) => listSessionBackups(t, {
        ...(opts.sessionsDir ? { sessionsDir: opts.sessionsDir } : {}),
        ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
      }).length);
      if (target) {
        const restored = restoreLatestBackup(target, {
          ...(opts.sessionsDir ? { sessionsDir: opts.sessionsDir } : {}),
          ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
        });
        return { ok: true, action: 'restore-backup', restored: 1, ...restored, key, needRestart: true };
      }
      /*
       * 按当前路径找不到备份：可能原会话在遗留项目目录里、force 覆盖后旧目录已清理
       * （备份按旧目录结构镜像保存）。按会话 id 在备份根里再找一次。
       */
      const recovered = findLatestSessionBackup(s.dshId || s.sessionId, {
        ...(opts.sessionsDir ? { sessionsDir: opts.sessionsDir } : {}),
        ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
      });
      if (!recovered) return { ok: false, action: 'restore-backup', error: '没有找到该会话的备份' };
      const restored = restoreBackupFile({
        backupFile: recovered.backupFile,
        ...(opts.sessionsDir ? { sessionsDir: opts.sessionsDir } : {}),
        ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
      });
      return { ok: true, action: 'restore-backup', restored: 1, ...restored, key, needRestart: true };
    } catch (error) {
      return { ok: false, action: 'restore-backup', error: String(error?.message || error) };
    }
  }
  const request = {
    keys: Array.isArray(b.keys) ? b.keys.map(String) : undefined,
    sessionIds: Array.isArray(b.sessionIds) ? b.sessionIds.map(String) : undefined,
    clientId: b.clientId ? String(b.clientId) : undefined,
    userId: b.userId ? String(b.userId) : undefined,
    cwd: b.cwd ? String(b.cwd) : undefined,
    force: b.force === true,
    minMsgs: Number.isFinite(Number(b.minMsgs)) ? Number(b.minMsgs) : 1,
    dryRun,
  };
  if (opts.sources) request.sources = opts.sources;
  if (opts.sessionsDir) request.sessionsDir = opts.sessionsDir;
  if (opts.backupDir) request.backupDir = opts.backupDir;
  if (opts.dshHome) request.dshHome = opts.dshHome;
  if (opts.maxSessions !== undefined) request.maxSessions = opts.maxSessions;
  if (opts.maxTextChars !== undefined) request.maxTextChars = opts.maxTextChars;
  if (opts.signal) request.signal = opts.signal;
  if (typeof opts.writer === 'function') {
    const result = await importSessionsWithWriter({
      ...request,
      writer: opts.writer,
      ...(typeof opts.onProgress === 'function' ? { onProgress: opts.onProgress } : {}),
    });
    return {
      ok: true,
      action: 'import',
      ...result,
      native: true,
      needRestart: false,
    };
  }
  const result = await importSessionsAsync(request);
  return {
    ok: true,
    action: 'import',
    ...result,
    native: false,
    needRestart: !dryRun && result.imported > 0,
  };
}
