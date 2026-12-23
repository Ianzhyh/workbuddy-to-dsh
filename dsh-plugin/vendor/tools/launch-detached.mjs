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
import { openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const outLog = join(ROOT, 'dashboard', 'server.log');
const errLog = join(ROOT, 'dashboard', 'server.err.log');

const outFd = openSync(outLog, 'a');
const errFd = openSync(errLog, 'a');

/*
 * 剥掉会话注入的 NODE_OPTIONS：从 WorkBuddy 终端/插件会话里拉起的后台进程
 * 会继承指向客户端版本化 shim 的 --require 路径，客户端升级后该路径失效，
 * 之后任何用 node 拉起的子进程都会启动即失败。代理变量保留（上游 curl 需要）。
 */
const cleanEnv = { ...process.env, ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
delete cleanEnv.NODE_OPTIONS;

const child = spawn(process.execPath, [join(ROOT, 'dashboard', 'server.mjs')], {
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
process.stdout.write(`[launch] console started, pid=${child.pid}\n`);
