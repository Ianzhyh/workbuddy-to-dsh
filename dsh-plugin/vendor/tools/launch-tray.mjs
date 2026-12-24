/**
 * WorkBuddy Bridge - hidden tray-manager launcher (Windows only, zero dependencies).
 *
 * On macOS / Linux there is no WinForms PowerShell tray, so this exits cleanly as a no-op
 * instead of failing with `powershell.exe ENOENT`.
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSpawnNodeEnv, resolveStableNode } from '../lib/node-runtime.mjs';

if (process.platform !== 'win32') {
  process.stdout.write('[tray] skipping Windows PowerShell tray on non-Windows platform\n');
  process.exit(0);
}

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const host = join(ROOT, 'tools', 'tray-host.mjs');

const nodeExe = resolveStableNode();
const cleanEnv = buildSpawnNodeEnv(nodeExe);
const child = spawn(nodeExe, [host], {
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
