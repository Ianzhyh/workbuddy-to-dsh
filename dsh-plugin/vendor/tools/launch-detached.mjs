/**
 * WorkBuddy Bridge - detached hidden launcher (zero dependencies).
 *
 * Spawns dashboard/server.mjs as a detached, windowless child, redirects
 * stdout/stderr to dashboard/server*.log, then exits. The child outlives
 * this launcher and keeps running in the background.
 *
 * Why not PowerShell Start-Process / VBScript / cmd start:
 *  - PS 5.1 Start-Process throws on duplicate-case proxy env vars
 *    (HTTPS_PROXY vs https_proxy) -> ArgumentException.
 *  - wscript.exe / cscript.exe are treated as LOLBins and blocked by
 *    hardened sandboxes.
 * Node's spawn with windowsHide:true maps to CREATE_NO_WINDOW on Windows,
 * which is exactly a hidden console window, and detached:true detaches it.
 */
import { spawn } from 'node:child_process';
import { existsSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const outLog = join(ROOT, 'dashboard', 'server.log');
const errLog = join(ROOT, 'dashboard', 'server.err.log');

/**
 * 后台服务固定用系统 Node，而不是会话注入的版本化 Node。
 *
 * 从 WorkBuddy 工具会话拉起时 process.execPath 会指向
 * `~/.workbuddy/binaries/node/versions/<ver>/node.exe`，该进程挂在客户端会话
 * 环境上；会话清理时会把控制台与它 spawn 的全部桥实例一并带走，且不留下
 * 崩溃堆栈（现象：8790/8791/8792 同时连接拒绝，只剩托盘宿主存活）。
 * 托盘宿主本身用的就是系统 Node，这里对齐同一口径。
 *
 * @returns {string} 稳定的 node.exe 路径
 */
function stableNodeExecutable() {
  const exe = process.execPath;
  const sessionScoped = /[\\/]\.workbuddy(-ai)?[\\/]binaries[\\/]node[\\/]/i.test(exe)
    || /[\\/]WorkBuddy[A-Za-z-]*[\\/]versions[\\/]/i.test(exe);
  if (!sessionScoped) return exe;
  const candidates = [
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'nodejs', 'node.exe') : '',
    process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'], 'nodejs', 'node.exe') : '',
    'C:\\Program Files\\nodejs\\node.exe',
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return exe;
}

const outFd = openSync(outLog, 'a');
const errFd = openSync(errLog, 'a');

/*
 * 剥掉会话注入的 NODE_OPTIONS：从 WorkBuddy 终端/插件会话里拉起的后台进程
 * 会继承指向客户端版本化 shim 的 --require 路径，客户端升级后该路径失效，
 * 之后任何用 node 拉起的子进程都会启动即失败。代理变量保留（上游 curl 需要）。
 */
const cleanEnv = { ...process.env, ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
delete cleanEnv.NODE_OPTIONS;

const nodeExe = stableNodeExecutable();
const child = spawn(nodeExe, [join(ROOT, 'dashboard', 'server.mjs')], {
  cwd: ROOT,
  detached: true,
  windowsHide: true,
  stdio: ['ignore', outFd, errFd],
  // Do not force DASHBOARD_OPEN_BROWSER here: this launcher is used by silent
  // background start (tray / logon autostart). The tray explicitly opens the
  // console via tray-actions.mjs, so forcing it here would open the browser twice.
  env: cleanEnv,
});
child.on('error', (err) => {
  process.stderr.write(`[launch] failed to spawn console: ${err.message}\n`);
  process.exitCode = 1;
});
child.unref();
process.stdout.write(`[launch] console started, pid=${child.pid}, node=${nodeExe}\n`);
