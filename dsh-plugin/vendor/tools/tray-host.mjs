/**
 * WorkBuddy Bridge - persistent parent for the PowerShell tray process.
 *
 * Launched detached by launch-tray.mjs. Its only job is to stay alive and
 * own the tray-manager.ps1 child (non-detached), which keeps Windows from
 * reaping the tray process when the originating terminal closes.
 *
 * If the child exits, the host exits too (no orphaned empty process).
 */
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const ps1 = join(ROOT, 'tools', 'tray-manager.ps1');
const log = join(ROOT, 'dashboard', 'tray.log');
const fd = openSync(log, 'a');

const child = spawn('powershell.exe', [
  '-NoProfile',
  '-STA',
  '-ExecutionPolicy', 'Bypass',
  '-WindowStyle', 'Hidden',
  '-File', ps1,
], {
  cwd: ROOT,
  windowsHide: true,
  stdio: ['ignore', fd, fd],
});

child.on('error', (err) => {
  process.stderr.write(`[tray-host] failed to spawn powershell: ${err.message}\n`);
});
child.on('exit', (code, signal) => {
  process.stdout.write(`[tray-host] tray process exited (code=${code}, signal=${signal}), host stopping\n`);
  process.exit(0);
});

// Keep the host alive; the child's exit handler ends it.
process.stdout.write(`[tray-host] running, powershell pid=${child.pid}\n`);
