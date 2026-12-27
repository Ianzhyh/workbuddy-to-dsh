/**
 * 工作区挂载的文件回退：直接改 `storages/workspace.json`（同步版）。
 *
 * 用于手写导入路径（控制台 / CLI / 无 workspaceRegistry 服务的宿主）以及
 * 原生路径在线挂载失败时的兜底。插件宿主内优先走 workspaceRegistry 服务。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { resolveDshHome } from './paths.mjs';

/** 比较两个工作区路径（Windows 语义：不区分大小写、统一反斜杠、去尾斜杠）。 */
function sameWorkspacePath(a, b) {
  const norm = (value) => String(value || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  return Boolean(a) && Boolean(b) && norm(a) === norm(b);
}

/** 与 DSH 工作区注册表一致：路径按真实目录规范化（解析符号链接/大小写）。 */
function canonicalDir(p) {
  try {
    return realpathSync.native ? realpathSync.native(p) : realpathSync(p);
  } catch {
    return p;
  }
}

/** 工作区记录的主目录：v3 从默认环境的 resources[0] 读，v2 直接是 record.path。 */
function workspaceMainDir(record, environments) {
  if (record && typeof record === 'object' && !('path' in record)) {
    const env = environments && record.defaultEnvironmentId ? environments[record.defaultEnvironmentId] : undefined;
    const resources = Array.isArray(env?.resources) ? env.resources : [];
    return resources[0]?.path || '';
  }
  return record?.path || '';
}

/** 把会话 id 挂进工作区记录；已存在返回 false。 */
function addSession(entry, sessionId, now) {
  if (!Array.isArray(entry.sessionIds)) entry.sessionIds = [];
  if (entry.sessionIds.includes(sessionId)) return false;
  entry.sessionIds.push(sessionId);
  entry.updatedAt = now;
  return true;
}

/**
 * 直接改 `storages/workspace.json` 把会话挂进对应 cwd 的工作区（同步版）。
 *
 * 用于手写回退路径（控制台 / CLI / 无 workspaceRegistry 服务的宿主）以及
 * 原生路径在线挂载失败时的兜底。运行中的宿主持有注册表实体缓存，文件回退
 * 可能被它下一次写入覆盖，所以插件内优先走 workspaceRegistry 服务。
 *
 * **兼容两种存储域版本**（DSH 0.4 起 workspace 升到 v3）：
 *   - v2（0.3 及更早）：`unit.version <= 2`，记录直接带 `path`；
 *   - v3（0.4+）：工作区记录只带 `defaultEnvironmentId`，目录放在 `environments` 表
 *     的 `resources: [{ kind:'dir', path }]` 里。往 v3 文件里继续写 v2 形状会让
 *     0.4 注册表找不到/拒绝这条记录，所以按文件版本分别写。
 *
 * @returns {{attached:boolean, workspacePath?:string, created?:boolean, reason?:string}}
 */
export function attachSessionToWorkspaceFileSync(dshHomeDir, sessionId, cwd) {
  if (!cwd) return { attached: false, reason: '会话没有 cwd' };
  const file = join(dshHomeDir || resolveDshHome(), 'storages', 'workspace.json');
  if (!existsSync(file)) return { attached: false, reason: '没有工作区注册表' };
  let store;
  try {
    store = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { attached: false, reason: '工作区注册表无法解析' };
  }
  const workspaces = store?.tables?.workspaces;
  if (!workspaces || typeof workspaces !== 'object') return { attached: false, reason: '注册表结构不符' };

  const unitVersion = Number(store?.unit?.version) || 2;
  const now = new Date().toISOString();
  const canonicalCwd = canonicalDir(cwd);
  let entry;
  let created = false;
  let workspacePath = cwd;

  if (unitVersion >= 3) {
    const environments = store.tables.environments && typeof store.tables.environments === 'object'
      && !Array.isArray(store.tables.environments)
      ? store.tables.environments
      : (store.tables.environments = {});
    /*
     * 0.4 起一个会话只能属于一个工作区（registry.attachSession 对重复归属抛
     * WorkspaceSessionOwnedError）。在线挂载失败落到文件回退时，如果会话已经
     * 记在某个工作区名下，绝不能再写进第二个工作区 —— 否则下次启动注册表会因
     * 双归属判成 domain 不一致。
     */
    const owner = Object.values(workspaces).find((record) => (
      Array.isArray(record?.sessionIds) && record.sessionIds.includes(sessionId)
    ));
    if (owner) {
      return { attached: true, workspacePath: workspaceMainDir(owner, environments) || cwd };
    }
    entry = Object.values(workspaces).find((record) => {
      const main = workspaceMainDir(record, environments);
      return sameWorkspacePath(main, cwd) || sameWorkspacePath(main, canonicalCwd);
    });
    if (!entry) {
      const id = randomUUID();
      const environmentId = randomUUID();
      environments[environmentId] = {
        resources: [{ kind: 'dir', path: canonicalCwd }],
        createdAt: now,
        updatedAt: now,
      };
      entry = {
        title: basename(cwd) || cwd,
        defaultEnvironmentId: environmentId,
        sessionIds: [sessionId],
        createdAt: now,
        updatedAt: now,
      };
      workspaces[id] = entry;
      const global = store.global && typeof store.global === 'object' ? store.global : {};
      const ids = Array.isArray(global.workspaceIds) ? global.workspaceIds : [];
      if (!ids.includes(id)) ids.push(id);
      global.workspaceIds = ids;
      store.global = global;
      created = true;
      workspacePath = canonicalCwd;
    } else {
      workspacePath = workspaceMainDir(entry, environments) || cwd;
      if (!addSession(entry, sessionId, now)) return { attached: true, workspacePath };
    }
  } else {
    const owner = Object.values(workspaces).find((record) => (
      Array.isArray(record?.sessionIds) && record.sessionIds.includes(sessionId)
    ));
    if (owner) {
      return { attached: true, workspacePath: owner.path || cwd };
    }
    entry = Object.values(workspaces).find((record) => (
      sameWorkspacePath(record?.path, cwd) || sameWorkspacePath(record?.path, canonicalCwd)
    ));
    if (!entry) {
      const id = randomUUID();
      entry = {
        path: cwd,
        title: basename(cwd) || cwd,
        sessionIds: [sessionId],
        createdAt: now,
        updatedAt: now,
      };
      workspaces[id] = entry;
      const global = store.global && typeof store.global === 'object' ? store.global : {};
      const ids = Array.isArray(global.workspaceIds) ? global.workspaceIds : [];
      if (!ids.includes(id)) ids.push(id);
      global.workspaceIds = ids;
      store.global = global;
      created = true;
      workspacePath = cwd;
    } else {
      workspacePath = entry.path;
      if (!addSession(entry, sessionId, now)) return { attached: true, workspacePath };
    }
  }

  mkdirSync(dirname(file), { recursive: true });
  const temp = join(dirname(file), `.workspace.json.tmp-${process.pid}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    renameSync(temp, file);
  } catch (error) {
    try { rmSync(temp, { force: true }); } catch { /* 无残留 */ }
    throw error;
  }
  return { attached: true, workspacePath, created };
}
