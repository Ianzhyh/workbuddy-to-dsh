/**
 * WorkBuddy Bridge - tray helper actions (zero dependencies).
 *
 * Subcommands:
 *   open         - launch the dashboard in a normal Chrome tab
 *   log          - open a visible console window tailing dashboard/server.log
 *   check-update - call the backend manual-check endpoint, print single-line JSON
 *   open-url     - open an arbitrary URL in a normal Chrome tab
 *
 * Launches are detached so the PowerShell tray loop never blocks. check-update
 * is the only synchronous one (it awaits the HTTP reply and prints JSON for the
 * tray to parse, which is why it does not call detached()).
 * Called by tools/tray-manager.ps1 via the same Node.exe that runs the bridge.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const URL = 'http://127.0.0.1:8792/';
const action = process.argv[2];

function chromeCandidates() {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA;
  const rel = join('Google', 'Chrome', 'Application', 'chrome.exe');
  const list = [join(pf, rel), join(pf86, rel)];
  if (local) list.push(join(local, rel));
  return list;
}

function detached(file, args, visible = false) {
  const child = spawn(file, args, {
    cwd: ROOT,
    detached: true,
    windowsHide: !visible,
    stdio: 'ignore',
  });
  child.on('error', () => { /* 打不开不影响托盘自身 */ });
  child.unref();
  return child.pid;
}

if (action === 'open') {
  if (process.platform === 'win32') {
    for (const exe of chromeCandidates()) {
      if (existsSync(exe)) {
        process.stdout.write(`open pid=${detached(exe, [URL])}\n`);
        process.exit(0);
      }
    }
  }
  detached('cmd', ['/c', 'start', '', URL]);
  process.stdout.write('open pid=default-browser\n');
} else if (action === 'log') {
  const logPath = join(ROOT, 'dashboard', 'server.log').replace(/'/g, "''");
  const ps = [
    '-NoProfile', '-ExecutionPolicy', 'Bypass',
    '-Command',
    `$Host.UI.RawUI.WindowTitle='WorkBuddy Bridge - Live Log'; if (Test-Path -LiteralPath '${logPath}') { Get-Content -LiteralPath '${logPath}' -Wait -Encoding UTF8 -Tail 40 } else { Write-Host 'log file not found yet' }`,
  ];
  process.stdout.write(`log pid=${detached('powershell.exe', ps, true)}\n`);
} else if (action === 'check-update') {
  // Synchronous ON PURPOSE: the tray needs the reply to decide what to show.
  // Uses the panel header so the server's needsPanel gate lets POST through.
  (async () => {
    try {
      const res = await fetch('http://127.0.0.1:8792/api/upstream-commits/check', {
        method: 'POST',
        headers: { 'x-workbuddy-panel': '1' },
        signal: AbortSignal.timeout(30000),
      });
      const body = await res.json().catch(() => ({}));
      process.stdout.write(JSON.stringify({
        ok: res.ok && body.ok !== false,
        hasUpdate: !!body.hasUpdate,
        commit: body.commit || null,
        checkedAt: body.checkedAt || null,
        error: body.error || null,
        disclaimer: body.disclaimer || '',
      }) + '\n');
    } catch (err) {
      process.stdout.write(JSON.stringify({
        ok: false, hasUpdate: false, commit: null,
        checkedAt: null, error: String(err.message || err), disclaimer: '',
      }) + '\n');
    }
  })();
} else if (action === 'open-url') {
  const target = process.argv[3];
  if (!target) {
    process.stderr.write('usage: tray-actions.mjs open-url <url>\n');
    process.exit(1);
  }
  if (process.platform === 'win32') {
    for (const exe of chromeCandidates()) {
      if (existsSync(exe)) {
        process.stdout.write(`open-url pid=${detached(exe, [target])}\n`);
        process.exit(0);
      }
    }
  }
  detached('cmd', ['/c', 'start', '', target]);
  process.stdout.write('open-url pid=default-browser\n');
} else {
  process.stderr.write('usage: tray-actions.mjs <open|log|check-update|open-url>\n');
  process.exit(1);
}
