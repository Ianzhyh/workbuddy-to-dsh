/**
 * 在 dsh 宿主内导入会话的「原生服务写入」路径。
 *
 * ## 为什么不再手写 session.v4.jsonl.zstd
 *
 * 手写磁盘文件有三处结构性缺陷（对照 DSH 0.3.0 与两个成熟实现：
 * 官方 `@deepseek-ai/dsh-deepseek-chat-import`、社区 `double-coding-lab/dsh-session-import`）：
 *
 *   1. **侧边栏按工作区注册表分组**，不是按 header.cwd。只写日志文件、不把
 *      sessionId 挂进 `workspaceRegistry`（`storages/workspace.json` 的
 *      `tables.workspaces[*].sessionIds`），会话不会出现在任何项目下。
 *   2. **冷列表的标题来自投影缓存**（`sessionProjectionCache`）。不预热缓存，
 *      导入的会话在侧边栏里是「未命名」，直到被打开过一次。
 *   3. **日志格式随 DSH 版本演进**。手写事件要逐字段对齐内部校验
 *      （validateSessionLog / 工具生命周期 / 结算形状），版本一升级就静默失效。
 *      走 `sessionPersistence` 由 DSH 自己生成/校验日志，免疫格式漂移。
 *
 * 所以插件在宿主内优先走本模块：
 *   `persistence.create(header)` → `append(events)` → `flush()` → `close()`
 *   → `open(id, 'read')` 回读校验 → 预热投影缓存 → `workspaceRegistry` 挂载。
 * 服务不可用（CLI / 独立控制台 / 旧宿主 / 单元测试）时回退到原有的手写文件路径。
 *
 * 本模块只依赖 node 内置模块与 workbuddy-import.mjs，不 import @deepseek-ai/*。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, promises as fsp } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  attachSessionToWorkspaceFileSync, backupSessionFile, collectSessionDirs, resolveDshHome, runImportRequest, sessionFilesInDir,
} from './workbuddy-import.mjs';

/** DSH 主目录（与持久层一致，允许 DSH_HOME 覆盖；统一由 workbuddy-import 解析）。 */
export function dshHome() {
  return resolveDshHome();
}

/** cordis 上下文里按名字取服务：ctx.get(name) / ctx[name] 均可。 */
function serviceOf(ctx, name) {
  if (!ctx) return undefined;
  try {
    const viaGet = typeof ctx.get === 'function' ? ctx.get(name) : undefined;
    if (viaGet !== undefined) return viaGet;
  } catch { /* 服务未提供时可能抛错，按不可用处理 */ }
  try {
    return ctx[name];
  } catch {
    return undefined;
  }
}

/** 比较两个路径：Windows 语义（大小写不敏感、统一反斜杠、去尾斜杠）。 */
function samePath(left, right) {
  const norm = (value) => String(value || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  return Boolean(left) && Boolean(right) && norm(left) === norm(right);
}

/**
 * 会话是否正在 DSH 中打开/运行。
 * `sessions`（session-store）与 `agents` 服务都提供 `get(id)`；返回非空即视为活跃。
 * 查询服务缺失或形状不符时按「无法判断」处理（不拦截），避免误伤旧宿主。
 */
function liveSessionReason(ctx, sessionId) {
  for (const [name, label] of [['sessions', '会话正在 DSH 中打开'], ['agents', '会话正在 DSH 中运行']]) {
    const svc = serviceOf(ctx, name);
    if (!svc) continue;
    try {
      if (typeof svc.get === 'function' && svc.get(sessionId)) return label;
      if (typeof svc.has === 'function' && svc.has(sessionId)) return label;
    } catch { /* 服务形状不同：跳过该判据 */ }
  }
  return '';
}

/* ────────────────────────── 工作区挂载（文件回退） ────────────────────────── */

/**
 * 兼容导出：文件回退实现统一在 workbuddy-import（手写路径也复用同一份）。
 * @returns {Promise<{attached:boolean, workspacePath?:string, created?:boolean, reason?:string}>}
 */
export async function attachSessionToWorkspaceFile(dshHomeDir, sessionId, cwd) {
  return attachSessionToWorkspaceFileSync(dshHomeDir, sessionId, cwd);
}

/* ────────────────────────── 在线挂载 / 投影缓存预热 ────────────────────────── */

/**
 * 挂载到工作区：优先 `workspaceRegistry` 实体 API，失败回退文件。
 * @returns {Promise<{attached:boolean, workspacePath?:string, created?:boolean, reason?:string}>}
 */
async function attachToWorkspace(ctx, dshHomeDir, sessionId, cwd) {
  if (!cwd) return { attached: false, reason: '会话没有 cwd' };
  const registry = serviceOf(ctx, 'workspaceRegistry');
  let onlineError = '';
  if (registry) {
    try {
      let entity;
      if (typeof registry.resolveByPath === 'function') {
        entity = await registry.resolveByPath(cwd);
      }
      if (!entity && typeof registry.list === 'function') {
        for (const candidate of registry.list() || []) {
          const p = candidate?.path || candidate?.record?.path;
          if (samePath(p, cwd)) { entity = candidate; break; }
        }
      }
      if (!entity && typeof registry.create === 'function') {
        entity = await registry.create(cwd, basename(cwd) || cwd);
      }
      if (entity && typeof entity.attachSession === 'function') {
        await entity.attachSession(sessionId);
        return { attached: true, workspacePath: entity.path || cwd };
      }
      onlineError = 'workspaceRegistry 没有可用的 attachSession/create';
    } catch (error) {
      onlineError = String(error?.message || error);
    }
  } else {
    onlineError = '没有 workspaceRegistry 服务';
  }
  /* 文件回退：包装成结果而不是抛出 —— 会话已经写好了，挂载失败只该是警告，不能让整条导入记失败。 */
  let fallback;
  try {
    fallback = attachSessionToWorkspaceFileSync(dshHomeDir, sessionId, cwd);
  } catch (error) {
    fallback = { attached: false, reason: `文件回退失败：${String(error?.message || error)}` };
  }
  if (fallback.attached) return fallback;
  return { ...fallback, reason: `在线挂载失败（${onlineError}）；文件回退：${fallback.reason || '未知原因'}` };
}

/**
 * 预热投影缓存：冷侧边栏列表的标题只从这里读（不预热则导入后显示「未命名」）。
 * 依次尝试：
 *   1. `sessionProjectionCache.warm(id)`（若服务自带）
 *   2. `sessionProjectionCache.write(sessions.prepare(await sessionData.open(id, 'write')))`
 *      —— 社区实现 double-coding-lab/dsh-session-import 在 0.3.0-rc.2 上用这条
 *   3. `sessionProjectionCache.coldSnapshot(header, 0, events)`
 * 全部失败不算导入失败（只影响标题显示），由调用方记日志。
 * @returns {Promise<{warmed:boolean, reason?:string}>}
 */
export async function warmProjectionCache(ctx, sessionId, header, events) {
  const cache = serviceOf(ctx, 'sessionProjectionCache');
  if (!cache) return { warmed: false, reason: '没有 sessionProjectionCache 服务' };
  /*
   * 三种预热方法逐个尝试、**各自 try/catch**：旧实现整段只有一个 try，
   * `warm` 或 `sessionData.open/prepare` 任一步抛错就直接返回，后面的
   * `coldSnapshot` 等回退根本不试。
   */
  let lastError = '';
  if (typeof cache.warm === 'function') {
    try {
      const ok = await cache.warm(sessionId);
      if (ok !== false) return { warmed: true };
    } catch (error) { lastError = String(error?.message || error); }
  }
  try {
    const sessionData = serviceOf(ctx, 'sessionData');
    const sessions = serviceOf(ctx, 'sessions');
    if (typeof cache.write === 'function'
      && typeof sessionData?.open === 'function'
      && typeof sessions?.prepare === 'function') {
      const data = await sessionData.open(sessionId, { mode: 'write' });
      try {
        const session = sessions.prepare(data, { mode: 'restore' });
        await data.flush();
        await cache.write(session);
        return { warmed: true };
      } finally {
        try { await data.close?.(); } catch { /* 已关闭 */ }
      }
    }
  } catch (error) { lastError = String(error?.message || error); }
  if (typeof cache.coldSnapshot === 'function') {
    try {
      cache.coldSnapshot(header, 0, events);
      return { warmed: true };
    } catch (error) { lastError = String(error?.message || error); }
  }
  return { warmed: false, reason: lastError || '投影缓存服务没有可用的预热方法' };
}

/* ────────────────────────── 原生 writer ────────────────────────── */

/**
 * 构造写入单个会话的原生 writer；`sessionPersistence` 不可用时返回 null
 * （调用方据此回退手写文件）。
 *
 * @param {object} ctx dsh 插件上下文
 * @param {{ log?: Function, dshHome?: string }} [opts]
 * @returns {null | ((input: object) => Promise<object>)}
 */
export function createNativeWriter(ctx, { log = () => {}, dshHome: home } = {}) {
  const persistence = serviceOf(ctx, 'sessionPersistence');
  if (!persistence || typeof persistence.create !== 'function') return null;
  const homeDir = home || dshHome();

  return async function writeSession({
    header, events, dshId, cwd, targetFile, existingFile, exists, force, sessionsDir, backupDir,
  }) {
    const cliId = String(dshId || header?.id || '').trim();
    if (!cliId) throw new Error('导入会话缺少 id');
    if (!Array.isArray(events)) throw new Error('导入会话缺少事件数组');
    if (!events.length) throw new Error('导入会话没有可写入的事件');

    const backupPaths = [];
    /** @type {Array<{original:string, staged:string}>} */
    let stagedDirs = [];
    let stagingRoot = '';

    const restoreStagedDirs = async () => {
      const failures = [];
      for (const item of [...stagedDirs].reverse()) {
        try {
          if (existsSync(item.original)) await fsp.rm(item.original, { recursive: true, force: true });
          await fsp.mkdir(dirname(item.original), { recursive: true });
          await fsp.rename(item.staged, item.original);
        } catch (error) {
          failures.push(`${item.original}（暂存于 ${item.staged}）：${String(error?.message || error)}`);
        }
      }
      if (!failures.length) {
        if (stagingRoot) {
          try { await fsp.rm(stagingRoot, { recursive: true, force: true }); } catch { /* 已空或已移除 */ }
        }
        stagedDirs = [];
        stagingRoot = '';
      }
      return failures;
    };

    const discardStagedDirs = async () => {
      if (!stagingRoot) { stagedDirs = []; return; }
      try {
        await fsp.rm(stagingRoot, { recursive: true, force: true });
        stagedDirs = [];
        stagingRoot = '';
      } catch (error) {
        /* 新会话已写入并校验通过：旧副本清不掉只是残留，不算导入失败。 */
        log(`导入会话 ${cliId}：清理暂存旧目录失败（${stagingRoot}）：${String(error?.message || error)}`);
      }
    };

    if (exists && force) {
      /* 活跃会话不能被覆盖：旧实现先删目录再 create，正在使用的会话会被打断。 */
      const live = liveSessionReason(ctx, cliId);
      if (live) {
        throw new Error(`拒绝覆盖：${live}（${cliId}）；请先关闭该会话或重启 DSH 后再试，旧会话文件未改动`);
      }
      /*
       * 同 id 会话可能存在于多个项目目录（历史遗留目录键 / 重复副本）。
       * 必须对**每一个**目录备份并暂存，不能只处理规范路径或第一份。
       */
      const affectedDirs = collectSessionDirs(sessionsDir, cliId, [targetFile, existingFile]);
      try {
        for (const dir of affectedDirs) {
          for (const file of sessionFilesInDir(dir)) {
            backupPaths.push(backupSessionFile(file, {
              sessionsDir,
              ...(backupDir ? { backupDir } : {}),
            }));
          }
        }
      } catch (error) {
        const wrapped = new Error(`覆盖前备份失败：${String(error?.message || error)}`, { cause: error });
        if (backupPaths.length) { wrapped.backups = backupPaths.slice(); wrapped.backup = backupPaths[0]; }
        throw wrapped;
      }
      /*
       * 先把旧目录移到 sessionsDir 之外的暂存区（同盘 rename 原子；DSH 的 findLog 扫不到
       * 暂存目录），写入+回读全部成功后再删除；任一步失败则移回原位。不再先 rm 再 create。
       */
      if (affectedDirs.length) {
        stagingRoot = join(dirname(sessionsDir), `.import-staging-${process.pid}-${randomUUID().slice(0, 8)}`);
        try {
          await fsp.mkdir(stagingRoot, { recursive: true });
          for (let i = 0; i < affectedDirs.length; i += 1) {
            const dir = affectedDirs[i];
            const dest = join(stagingRoot, `${i}-${basename(dirname(dir))}-${basename(dir)}`);
            await fsp.rename(dir, dest);
            stagedDirs.push({ original: dir, staged: dest });
          }
        } catch (error) {
          const failures = await restoreStagedDirs();
          const note = failures.length ? `；旧目录恢复失败：${failures.join('；')}` : '；旧会话已恢复原状';
          const wrapped = new Error(`暂存旧会话目录失败：${String(error?.message || error)}${note}`, { cause: error });
          if (backupPaths.length) { wrapped.backups = backupPaths.slice(); wrapped.backup = backupPaths[0]; }
          throw wrapped;
        }
      }
    }

    /* 与官方 / 社区实现对 0.3.0-rc.2 验证过的 header 形状：
       type 由持久层补；不带 agentPreset（导入的历史会话不预设 Agent 配置）。 */
    const cleanHeader = {
      version: 4,
      id: cliId,
      createdAt: Number(header?.createdAt) || Date.now(),
      ...(cwd ? { cwd } : {}),
      isSeeded: false,
      delegationDepth: 0,
    };

    /*
     * 写入或回读失败时清掉本次新建的会话目录：DSH 持久层没有 delete API，
     * 不清理就会在侧边栏留下一条打不开的坏会话（实测 2026-12-18 多轮 step 编号
     * 错误时，导入虽记失败，3 条坏日志仍出现在「未分组」里）。
     */
    const cleanupNewSession = async () => {
      try {
        const dir = dirname(targetFile);
        if (existsSync(dir)) await fsp.rm(dir, { recursive: true, force: true });
      } catch { /* 清理失败不覆盖原始错误 */ }
    };
    /*
     * 写入/回读失败时：清掉本次新建的会话目录，并把暂存的旧目录移回原位；
     * 错误信息带上备份路径与恢复结果，避免用户找不到旧会话。
     */
    const failAfterWrite = async (prefix, error) => {
      if (created) await cleanupNewSession();
      const hadStaged = stagedDirs.length > 0;
      const failures = await restoreStagedDirs();
      const message = String(error?.message || error);
      const restoreNote = failures.length
        ? `；旧目录恢复失败（暂存内容仍在）：${failures.join('；')}`
        : (hadStaged ? '；旧会话已恢复' : '');
      const backupNote = backupPaths.length ? `；备份：${backupPaths.join('；')}` : '';
      const wrapped = new Error(`${prefix ? `${prefix}：` : ''}${message}${restoreNote}${backupNote}`, { cause: error });
      if (backupPaths.length) { wrapped.backups = backupPaths.slice(); wrapped.backup = backupPaths[0]; }
      return wrapped;
    };
    let created = false;
    let handle;
    try {
      handle = await persistence.create(cleanHeader);
      created = true;
      try {
        await handle.append(events);
        await handle.flush();
      } finally {
        try { await handle.close?.(); } catch { /* 已关闭 */ }
      }
    } catch (error) {
      throw await failAfterWrite('写入会话失败', error);
    }

    /* 回读校验：用和用户相同的 loader 再读一遍，读不回就判定失败。 */
    let stored = 0;
    try {
      const readHandle = await persistence.open(cliId, 'read');
      try {
        const page = await readHandle.read();
        stored = Array.isArray(page?.events) ? page.events.length : 0;
      } finally {
        try { await readHandle.close?.(); } catch { /* 已关闭 */ }
      }
    } catch (error) {
      throw await failAfterWrite('回读校验失败', error);
    }
    if (stored < events.length) {
      throw await failAfterWrite('', new Error(`回读校验失败：写入 ${events.length} 条事件，读回 ${stored} 条`));
    }

    /* 新会话写入并回读通过：现在才能删掉暂存的旧目录。 */
    await discardStagedDirs();

    const cache = await warmProjectionCache(ctx, cliId, cleanHeader, events);
    if (!cache.warmed) log(`导入会话 ${cliId}：投影缓存未预热（${cache.reason || '未知原因'}）`);

    let attach = { attached: false, reason: '会话没有 cwd' };
    if (cwd) {
      attach = await attachToWorkspace(ctx, homeDir, cliId, cwd);
      if (!attach.attached) log(`导入会话 ${cliId}：未挂载到工作区（${attach.reason || '未知原因'}）`);
    }

    return {
      native: true,
      ...(backupPaths.length ? { backup: backupPaths[0], backups: backupPaths } : {}),
      warmed: cache.warmed,
      ...(cache.warmed ? {} : { warmReason: cache.reason || '未知原因' }),
      attached: attach.attached,
      ...(attach.workspacePath ? { workspacePath: attach.workspacePath } : {}),
      ...(attach.attached ? {} : { attachReason: attach.reason || '未知原因' }),
    };
  };
}

/**
 * 插件路由的导入入口：服务可用时走原生写入，否则回退 `runImportRequest` 的手写路径。
 *
 * @param {object} ctx dsh 插件上下文
 * @param {object} body HTTP body（同 runImportRequest）
 * @param {{ log?: Function, dshHome?: string, sources?: Array<object>, sessionsDir?: string, backupDir?: string,
 *   onProgress?: Function, signal?: AbortSignal, maxSessions?: number, maxTextChars?: number }} [opts]
 * @returns {Promise<object>}
 */
export async function runNativeImportRequest(ctx, body = {}, opts = {}) {
  const { log = () => {}, dshHome: home, ...rest } = opts || {};
  const forwarded = { ...rest, ...(home ? { dshHome: home } : {}) };
  const b = body && typeof body === 'object' ? body : {};
  if (b.action === 'merge' || b.action === 'restore-backup') return runImportRequest(b, forwarded);

  const writer = createNativeWriter(ctx, { log, dshHome: home });
  if (!writer) {
    const fallback = await runImportRequest(b, forwarded);
    return { ...fallback, native: false };
  }
  const result = await runImportRequest(b, { ...forwarded, writer });
  return result?.native ? result : { ...result, native: true };
}
