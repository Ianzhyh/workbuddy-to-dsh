/**
 * 后台常驻服务（控制台 / 桥 / 托盘宿主）的稳定 Node 可执行文件解析（跨平台，零依赖）。
 *
 * 从 WorkBuddy / CodeBuddy 等客户端工具会话拉起后台脚本时，`process.execPath` 可能指向
 * 客户端自带的版本化 Node（如 `~/.workbuddy/binaries/node/versions/<ver>/node.exe`），
 * 且环境里常带 `NODE_OPTIONS=--require=.../shim.cjs`。客户端会话清理时会连带回收该进程树，
 * 导致控制台与全部桥实例同时被杀且无崩溃堆栈。
 *
 * 规则：
 *   1. 普通 Node → 原样返回；
 *   2. 客户端会话内置 Node，或 Electron 宿主（DSH Desktop 的 `DeepSeek Harness.exe`）→
 *      按「显式覆盖 `WORKBUDDY_NODE_PATH` → DSH 自带 Node → PATH 里的非会话 Node（where/which）
 *      → 系统标准安装目录」顺序解析独立 Node；全部落空才回退原 `process.execPath`。
 *
 * Electron 宿主必须换掉：桥/控制台是 detached 常驻进程，会活过 dsh 重启；如果它们
 * 继续用宿主 exe，`DeepSeek Harness.exe` 就一直被占用，DSH 桌面自更新安装器无法
 * 覆盖它（实测 0.4.0-rc.1 更新因此失败、重启后仍是旧版本）。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join, posix, win32 } from 'node:path';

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
 * DSH Desktop 自带的 Node 可执行文件候选。
 *
 * 后台桥/控制台必须活过 dsh 重启，所以用 detached 拉起；但**不能复用 Electron 宿主 exe**
 * （`DeepSeek Harness.exe`）：它一直占着宿主 exe 的文件锁，DSH 桌面自更新安装器替换
 * `DeepSeek Harness.exe` 时会因「文件被占用」失败，更新后仍是旧版本（实测 0.4.0-rc.1
 * 升级被 0.3 的桥进程卡住）。0.4+ 把 Node 打进 `resources/runtime/primary-runtime/dependencies/node`，
 * 更早版本在 `~/.dsh/dsh-runtimes/dsh-primary-runtime/dependencies/node`。
 */
/**
 * @param {string} [platform]
 * @param {Record<string, string | undefined>} [env]
 * @param {string} [exePath]
 * @returns {string[]}
 */
export function dshBundledNodeCandidates(platform = process.platform, env = process.env, exePath = '') {
  const nodeName = platform === 'win32' ? 'node.exe' : 'node';
  const path = platform === 'win32' ? win32 : posix;
  const out = [];
  const push = (p) => { if (p) out.push(p); };
  const exe = String(exePath || '');
  if (exe) {
    const dir = path.dirname(exe);
    const resources = platform === 'darwin' ? path.join(dir, '..', 'Resources') : path.join(dir, 'resources');
    push(path.join(resources, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', nodeName));
    push(path.join(dir, 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', nodeName));
  }
  const runtimeEnv = String(env?.DSH_RUNTIME || '').trim();
  if (runtimeEnv) {
    push(path.join(runtimeEnv, 'primary-runtime', 'dependencies', 'node', 'bin', nodeName));
    push(path.join(runtimeEnv, 'dependencies', 'node', 'bin', nodeName));
  }
  const home = env?.DSH_HOME || env?.HOME || env?.USERPROFILE || '';
  if (home) {
    const dshHome = env?.DSH_HOME ? String(env.DSH_HOME) : path.join(String(home), '.dsh');
    push(path.join(dshHome, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', nodeName));
  }
  return [...new Set(out)];
}

/**
 * 解析稳定的 Node 可执行文件路径。
 *
 * Electron 宿主（DSH Desktop）同样要换成真正的 Node：detached 的后台进程若继续用
 * 宿主 exe，会锁死 `DeepSeek Harness.exe`，导致桌面自更新安装失败。顺序：
 * 显式覆盖 → DSH 自带 Node → PATH 里的非会话 Node → 系统标准目录 → 最后才回退宿主 exe。
 *
 * @param {string} [exePath]
 * @param {{ platform?: string, env?: Record<string, string | undefined>, exists?: (p: string) => boolean, run?: any, electron?: boolean }} [opts]
 * @returns {string}
 */
export function resolveStableNode(exePath = process.execPath, {
  platform = /** @type {string} */ (process.platform),
  env = process.env,
  exists = existsSync,
  run = spawnSync,
  electron = Boolean(process.versions?.electron),
} = {}) {
  const exe = String(exePath || '');
  const sessionScoped = isSessionScopedNode(exe);
  const electronHost = electron && !sessionScoped;
  if (!sessionScoped && !electronHost) return exe;

  const explicit = String(env?.WORKBUDDY_NODE_PATH || '').trim();
  if (explicit && !isSessionScopedNode(explicit) && !(electronHost && explicit === exe)) {
    try {
      if (exists(explicit)) return explicit;
    } catch { /* ignore */ }
  }

  if (electronHost) {
    for (const candidate of dshBundledNodeCandidates(platform, env, exe)) {
      if (candidate === exe) continue;
      try {
        if (exists(candidate)) return candidate;
      } catch { /* ignore */ }
    }
  }

  const fromPath = probeNodeFromPath({ platform, run, exists });
  if (fromPath && !(electronHost && fromPath === exe)) return fromPath;

  for (const candidate of osStandardNodeCandidates(platform, env)) {
    if (isSessionScopedNode(candidate)) continue;
    if (electronHost && candidate === exe) continue;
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
