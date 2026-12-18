/**
 * 工作区挂载的文件回退：直接改 `storages/workspace.json`（同步版）。
 *
 * 用于手写导入路径（控制台 / CLI / 无 workspaceRegistry 服务的宿主）以及
 * 原生路径在线挂载失败时的兜底。插件宿主内优先走 workspaceRegistry 服务。
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { resolveDshHome } from './paths.mjs';

/** 比较两个工作区路径（Windows 语义：不区分大小写、统一反斜杠、去尾斜杠）。 */
function sameWorkspacePath(a, b) {
  const norm = (value) => String(value || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  return Boolean(a) && Boolean(b) && norm(a) === norm(b);
}

/**
 * 直接改 `storages/workspace.json` 把会话挂进对应 cwd 的工作区（同步版）。
 *
 * 用于手写回退路径（控制台 / CLI / 无 workspaceRegistry 服务的宿主）以及
 * 原生路径在线挂载失败时的兜底。运行中的宿主持有注册表实体缓存，文件回退
 * 可能被它下一次写入覆盖，所以插件内优先走 workspaceRegistry 服务。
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

  const now = new Date().toISOString();
  let entry = Object.values(workspaces).find((record) => sameWorkspacePath(record?.path, cwd));
  let created = false;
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
  } else {
    if (!Array.isArray(entry.sessionIds)) entry.sessionIds = [];
    if (!entry.sessionIds.includes(sessionId)) {
      entry.sessionIds.push(sessionId);
      entry.updatedAt = now;
    } else {
      return { attached: true, workspacePath: entry.path };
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
  return { attached: true, workspacePath: entry.path, created };
}
