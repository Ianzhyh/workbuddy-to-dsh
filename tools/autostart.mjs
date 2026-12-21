/**
 * WorkBuddy Bridge - auto-start entry (zero dependencies).
 *
 * Registered in HKCU\Software\Microsoft\Windows\CurrentVersion\Run by the
 * tray menu item "开机自动启动". Launches the dashboard server and the tray
 * host as detached, windowless processes, then exits.
 *
 * Both underlying launchers are idempotent (server.mjs handles EADDRINUSE,
 * the ps1 tray has a named mutex), so a login auto-start plus a manual
 * double-click on 启动.cmd never stacks duplicate services or tray icons.
 */
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const log = openSync(join(ROOT, 'dashboard', 'autostart.log'), 'a');

const cleanEnv = { ...process.env, ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
delete cleanEnv.NODE_OPTIONS; // 登录自启不应继承会话级 shim 路径
for (const script of ['launch-detached.mjs', 'launch-tray.mjs']) {
  const child = spawn(process.execPath, [join(ROOT, 'tools', script)], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: cleanEnv,
  });
  child.on('error', () => { /* one failing launch must not block the other */ });
  child.unref();
}
