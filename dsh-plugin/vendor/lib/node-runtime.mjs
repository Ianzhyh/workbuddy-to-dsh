/**
 * 后台常驻服务（控制台 / 桥 / 托盘宿主）的稳定 Node 可执行文件解析（跨平台，零依赖）。
 *
 * 从 WorkBuddy / CodeBuddy 等客户端工具会话拉起后台脚本时，`process.execPath` 可能指向
 * 客户端自带的版本化 Node（如 `~/.workbuddy/binaries/node/versions/<ver>/node.exe`），
 * 且环境里常带 `NODE_OPTIONS=--require=.../shim.cjs`。客户端会话清理时会连带回收该进程树，
 * 导致控制台与全部桥实例同时被杀且无崩溃堆栈。
 *
 * 规则：
 *   1. 当前 `process.execPath` 不属于客户端会话内置 Node → 原样返回（保留普通系统 Node 或 Electron 宿主）；
 *   2. 属于会话内置 Node → 按「显式覆盖 `WORKBUDDY_NODE_PATH` → PATH 里的非会话 Node（where/which）
 *      → 系统标准安装目录」顺序解析独立 Node；全部落空才回退原 `process.execPath`。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** 判断可执行文件路径是否属于客户端工具会话内置/临时版本化 Node。 */
export function isSessionScopedNode(exePath) {
  const exe = String(exePath || '').trim();
  if (!exe) return false;
  return /[\\/]\.workbuddy(-ai)?[\\/]binaries[\\/]node[\\/]/i.test(exe)
    || /[\\/]WorkBuddy[A-Za-z-]*[\\/]versions[\\/]/i.test(exe)
    || /[\\/]\.codebuddy(-ai)?[\\/]binaries[\\/]node[\\/]/i.test(exe)
    || /[\\/]CodeBuddy[A-Za-z-]*[\\/]versions[\\/]/i.test(exe);
}

/**
 * @param {{ platform?: string, run?: any, exists?: (p: string) => boolean }} [opts]
 */
function probeNodeFromPath({ platform = /** @type {string} */ (process.platform), run = spawnSync, exists = existsSync } = {}) {
  try {
    const cmd = platform === 'win32' ? 'where.exe' : 'which';
    const args = platform === 'win32' ? ['node'] : ['-a', 'node'];
    const r = run(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
    if (!r || r.status !== 0) return '';
    const lines = String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    for (const candidate of lines) {
      if (platform === 'win32' && !/node\.exe$/i.test(candidate)) continue;
      if (isSessionScopedNode(candidate)) continue;
      try {
        if (exists(candidate)) return candidate;
      } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return '';
}

function osStandardNodeCandidates(platform, env) {
  if (platform === 'win32') {
    return [
      env?.ProgramFiles ? join(env.ProgramFiles, 'nodejs', 'node.exe') : '',
      env?.['ProgramFiles(x86)'] ? join(env['ProgramFiles(x86)'], 'nodejs', 'node.exe') : '',
      env?.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe') : '',
      'C:\\Program Files\\nodejs\\node.exe',
    ].filter(Boolean);
  }
  if (platform === 'darwin') {
    return ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  }
  return ['/usr/local/bin/node', '/usr/bin/node'];
}

/**
 * 解析稳定的 Node 可执行文件路径。
 *
 * @param {string} [exePath]
 * @param {{ platform?: string, env?: Record<string, string | undefined>, exists?: (p: string) => boolean, run?: any }} [opts]
 * @returns {string}
 */
export function resolveStableNode(exePath = process.execPath, {
  platform = /** @type {string} */ (process.platform),
  env = process.env,
  exists = existsSync,
  run = spawnSync,
} = {}) {
  const exe = String(exePath || '');
  if (!isSessionScopedNode(exe)) return exe;

  const explicit = String(env?.WORKBUDDY_NODE_PATH || '').trim();
  if (explicit && !isSessionScopedNode(explicit)) {
    try {
      if (exists(explicit)) return explicit;
    } catch { /* ignore */ }
  }

  const fromPath = probeNodeFromPath({ platform, run, exists });
  if (fromPath) return fromPath;

  for (const candidate of osStandardNodeCandidates(platform, env)) {
    if (isSessionScopedNode(candidate)) continue;
    try {
      if (exists(candidate)) return candidate;
    } catch { /* ignore */ }
  }
  return exe;
}

/**
 * 构造拉起后台 Node 子进程的干净环境变量：
 *   - 剥离客户端会话注入的 `NODE_OPTIONS`；
 *   - 当目标可执行文件本身是 Electron 宿主时，强制保留 `ELECTRON_RUN_AS_NODE=1`（issue #45）。
 *
 * @param {string} nodeExe
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @param {Record<string, string>} [extra]
 */
export function buildSpawnNodeEnv(nodeExe, baseEnv = process.env, extra = {}) {
  const env = { ...baseEnv, ...extra };
  delete env.NODE_OPTIONS;
  if (process.versions?.electron && nodeExe === process.execPath) {
    env.ELECTRON_RUN_AS_NODE = '1';
  }
  return env;
}
