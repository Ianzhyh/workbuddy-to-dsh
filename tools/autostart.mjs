/**
 * WorkBuddy Bridge - cross-platform auto-start entry (zero dependencies).
 *
 * Registered at login by Windows HKCU\...\Run, macOS LaunchAgent, or Linux
 * systemd --user / XDG autostart. Launches the dashboard server (and on Windows
 * the optional tray icon host) as detached background processes, then exits.
 *
 * Idempotent on all OSes (server.mjs handles EADDRINUSE gracefully).
 */
import { spawn } from 'node:child_process';
import { mkdirSync, openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const logFile = join(ROOT, 'dashboard', 'autostart.log');
mkdirSync(dirname(logFile), { recursive: true });
const log = openSync(logFile, 'a');

const cleanEnv = { ...process.env, ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
delete cleanEnv.NODE_OPTIONS; // 登录自启不应继承会话级 shim 路径

const scripts = process.platform === 'win32'
  ? ['launch-detached.mjs', 'launch-tray.mjs']
  : ['launch-detached.mjs'];

for (const script of scripts) {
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
