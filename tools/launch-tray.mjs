/**
 * WorkBuddy Bridge - hidden tray-manager launcher (zero dependencies).
 *
 * Starts a detached Node host that keeps a live parent for the PowerShell
 * tray process. The host stays alive (its only job is to own the child),
 * so the tray icon outlives this launcher and any terminal window.
 *
 * Layout:
 *   launch-tray.mjs (this file, exits)
 *     -> tray-host.mjs (detached, persistent)
 *          -> powershell.exe -File tray-manager.ps1 (child, non-detached)
 *
 * Why a Node host instead of spawning PowerShell detached directly:
 * Windows sandboxes commonly reap detached PowerShell children; a live
 * Node parent keeps the tray stable. A mutex inside the ps1 prevents a
 * duplicate tray icon when launched twice.
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const host = join(ROOT, 'tools', 'tray-host.mjs');

// The .cmd caller already redirects this process's stdout/stderr to
// dashboard/tray.launch.log. Opening the same file here would create a
// second write handle and fail with EBUSY on Windows (double-click bug).
// Detached children inherit no file handle, so the launcher window can
// close normally; the tray host and ps1 own their own logs (tray.log /
// tray.trace.log) for diagnostics.
const cleanEnv = { ...process.env, ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
delete cleanEnv.NODE_OPTIONS; // 同 launch-detached：不继承会话的版本化 shim
const child = spawn(process.execPath, [host], {
  cwd: ROOT,
  detached: true,
  windowsHide: true,
  stdio: 'ignore',
  env: cleanEnv,
});

child.on('error', (err) => {
  process.stderr.write(`[tray] failed to spawn host: ${err.message}\n`);
  process.exitCode = 1;
});
child.unref();
process.stdout.write(`[tray] tray host started, pid=${child.pid}\n`);
