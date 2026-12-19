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

const cleanEnv = { ...process.env };
for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY',
                 'http_proxy', 'https_proxy', 'all_proxy',
                 'CODEBUDDY_SERVICE_PROXY_URL']) {
  delete cleanEnv[k];
}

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
