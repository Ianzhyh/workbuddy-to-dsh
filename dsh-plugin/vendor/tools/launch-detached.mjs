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
import { buildSpawnNodeEnv, resolveStableNode } from '../lib/node-runtime.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const outLog = join(ROOT, 'dashboard', 'server.log');
const errLog = join(ROOT, 'dashboard', 'server.err.log');

const outFd = openSync(outLog, 'a');
const errFd = openSync(errLog, 'a');

/*
 * 剥掉会话注入的 NODE_OPTIONS，并解析稳定系统 Node（避免客户端会话清理时
 * 把控制台与全部桥实例一并带走）；若仍在 Electron 宿主上直接运行则保留
 * ELECTRON_RUN_AS_NODE=1（issue #45）。代理变量保留（上游 curl 需要）。
 */
const nodeExe = resolveStableNode();
const cleanEnv = buildSpawnNodeEnv(nodeExe);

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
