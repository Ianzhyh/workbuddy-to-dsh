/**
 * WorkBuddy Bridge - cross-platform helper actions (zero dependencies).
 *
 * Subcommands:
 *   open           - launch the dashboard in a browser tab
 *   open-url       - open an arbitrary URL in a browser tab
 *   log            - open/tail dashboard/server.log
 *   notify         - send a native OS desktop notification (<title> <body>)
 *   check-update   - call /api/upstream-commits/check and print ASCII-escaped JSON
 *   update         - call /api/upstream-commits/update and print ASCII-escaped JSON
 *   start-services / stop-services / restart-services
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function resolveDashboardPort() {
  const fromEnv = Number(process.env.DASHBOARD_PORT);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.trunc(fromEnv);
  try {
    const text = readFileSync(join(ROOT, '.env'), 'utf8');
    const m = /^\s*(?:export\s+)?DASHBOARD_PORT\s*=\s*['"]?(\d+)/m.exec(text);
    if (m) return Number(m[1]);
  } catch { /* 没有 .env：用默认 */ }
  return 8792;
}

function resolveBridgePort() {
  const fromEnv = Number(process.env.WORKBUDDY_PORT);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return Math.trunc(fromEnv);
  try {
    const text = readFileSync(join(ROOT, '.env'), 'utf8');
    const m = /^\s*(?:export\s+)?WORKBUDDY_PORT\s*=\s*['"]?(\d+)/m.exec(text);
    if (m) return Number(m[1]);
  } catch { /* 没有 .env：用默认 */ }
  return 8790;
}

const DASHBOARD_PORT = resolveDashboardPort();
const BRIDGE_PORT = resolveBridgePort();
const URL = `http://127.0.0.1:${DASHBOARD_PORT}/`;
const action = process.argv[2];

const asciiJson = (obj) => JSON.stringify(obj).replace(
  /[\u007f-\uffff]/g,
  (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
);

function chromeCandidates() {
  if (process.platform !== 'win32') return [];
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA;
  const rel = join('Google', 'Chrome', 'Application', 'chrome.exe');
  const list = [join(pf, rel), join(pf86, rel)];
  if (local) list.push(join(local, rel));
  return list;
}

/**
 * 后台服务固定用系统 Node，而不是会话注入的版本化 Node（与 launch-detached.mjs 同口径）。
 * 从 WorkBuddy 工具会话拉起时 process.execPath 指向客户端内置 Node，服务进程会
 * 依附客户端会话生命周期，会话清理时控制台与两座桥被一起带走且无崩溃堆栈。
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

function detached(file, args, visible = false, env = process.env) {
  const child = spawn(file, args, {
    cwd: ROOT,
    detached: true,
    windowsHide: !visible,
    stdio: 'ignore',
    env,
  });
  child.on('error', () => { /* 打不开不影响宿主自身 */ });
  child.unref();
  return child.pid;
}

function openUrlCrossPlatform(targetUrl) {
  if (process.platform === 'win32') {
    for (const exe of chromeCandidates()) {
      if (existsSync(exe)) return `chrome:${detached(exe, [targetUrl])}`;
    }
    detached('cmd', ['/c', 'start', '', targetUrl]);
    return 'default-browser';
  }
  if (process.platform === 'darwin') {
    if (existsSync('/Applications/Google Chrome.app')) {
      return `chrome:${detached('open', ['-a', 'Google Chrome', targetUrl])}`;
    }
    return `open:${detached('open', [targetUrl])}`;
  }
  return `xdg-open:${detached('xdg-open', [targetUrl])}`;
}

function sendDesktopNotification(title, message) {
  const cleanTitle = String(title || 'WorkBuddy Bridge').slice(0, 120);
  const cleanMsg = String(message || '').slice(0, 300);
  if (process.platform === 'darwin') {
    const esc = (s) => s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const r = spawnSync('osascript', ['-e', `display notification "${esc(cleanMsg)}" with title "${esc(cleanTitle)}"`], {
      stdio: 'ignore', timeout: 4000,
    });
    return r.status === 0;
  }
  if (process.platform === 'linux') {
    const r = spawnSync('notify-send', ['--app-name=WorkBuddy Bridge', cleanTitle, cleanMsg], {
      stdio: 'ignore', timeout: 4000,
    });
    return r.status === 0;
  }
  if (process.platform === 'win32') {
    const esc = (s) => s.replace(/'/g, "''");
    const ps = [
      'Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing;',
      '$n=New-Object System.Windows.Forms.NotifyIcon; $n.Icon=[System.Drawing.SystemIcons]::Information;',
      `$n.Visible=$true; $n.ShowBalloonTip(4000,'${esc(cleanTitle)}','${esc(cleanMsg)}',[System.Windows.Forms.ToolTipIcon]::Info);`,
      'Start-Sleep -Milliseconds 1200; $n.Dispose()',
    ].join(' ');
    detached('powershell.exe', ['-NoProfile', '-WindowStyle', 'Hidden', '-Command', ps], false);
    return true;
  }
  return false;
}

if (action === 'open') {
  process.stdout.write(`open pid=${openUrlCrossPlatform(URL)}\n`);
} else if (action === 'log') {
  const rawLog = join(ROOT, 'dashboard', 'server.log');
  if (process.platform === 'win32') {
    const logPath = rawLog.replace(/'/g, "''");
    const ps = [
      '-NoProfile', '-ExecutionPolicy', 'Bypass',
      '-Command',
      `$Host.UI.RawUI.WindowTitle='WorkBuddy Bridge - Live Log'; if (Test-Path -LiteralPath '${logPath}') { Get-Content -LiteralPath '${logPath}' -Wait -Encoding UTF8 -Tail 40 } else { Write-Host 'log file not found yet' }`,
    ];
    process.stdout.write(`log pid=${detached('powershell.exe', ps, true)}\n`);
  } else if (process.platform === 'darwin') {
    const escaped = rawLog.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const cmd = `tell application "Terminal" to do script "tail -n 40 -f \\"${escaped}\\""`;
    detached('osascript', ['-e', cmd], true);
    process.stdout.write('log pid=terminal\n');
  } else {
    const terms = [
      ['x-terminal-emulator', ['-e', 'tail', '-n', '40', '-f', rawLog]],
      ['gnome-terminal', ['--', 'tail', '-n', '40', '-f', rawLog]],
      ['konsole', ['-e', 'tail', '-n', '40', '-f', rawLog]],
    ];
    let launched = false;
    for (const [bin, args] of terms) {
      const has = spawnSync('which', [bin], { stdio: 'ignore' }).status === 0;
      if (has) {
        process.stdout.write(`log pid=${detached(bin, args, true)}\n`);
        launched = true;
        break;
      }
    }
    if (!launched) {
      spawn('tail', ['-n', '40', rawLog], { stdio: 'inherit' });
    }
  }
} else if (action === 'notify') {
  const ok = sendDesktopNotification(process.argv[3] || 'WorkBuddy Bridge', process.argv[4] || '');
  process.stdout.write(asciiJson({ ok }) + '\n');
} else if (action === 'bridges-status') {
  (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/bridges`, {
        headers: { 'x-workbuddy-panel': '1' },
        signal: AbortSignal.timeout(12000),
      });
      const body = await res.json().catch(() => ({}));
      const bridges = Array.isArray(body.instances) ? body.instances.map((x) => ({
        id: x.id, port: x.port, running: !!x.running, ok: !!x.ok,
      })) : [];
      process.stdout.write(asciiJson({
        ok: res.ok && body.ok !== false,
        console: res.ok && body.ok !== false,
        bridges,
        failed: bridges.filter((x) => !x.ok).map((x) => x.id),
      }) + '\n');
    } catch (err) {
      process.stdout.write(asciiJson({
        ok: false, console: false, bridges: [], failed: [], error: String(err.message || err),
      }) + '\n');
    }
  })();
} else if (action === 'check-update') {
  (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/upstream-commits/check`, {
        method: 'POST',
        headers: { 'x-workbuddy-panel': '1' },
        signal: AbortSignal.timeout(55000),
      });
      const body = await res.json().catch(() => ({}));
      process.stdout.write(asciiJson({
        ok: res.ok && body.ok !== false,
        hasUpdate: !!body.hasUpdate,
        commit: body.commit || null,
        commits: Array.isArray(body.commits) ? body.commits : [],
        commitsTruncated: !!body.commitsTruncated,
        checkedAt: body.checkedAt || null,
        error: body.error || null,
        disclaimer: body.disclaimer || '',
      }) + '\n');
    } catch (err) {
      process.stdout.write(asciiJson({
        ok: false, hasUpdate: false, commit: null,
        commits: [], commitsTruncated: false,
        checkedAt: null, error: String(err.message || err), disclaimer: '',
      }) + '\n');
    }
  })();
} else if (action === 'update') {
  (async () => {
    try {
      const res = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/upstream-commits/update`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workbuddy-panel': '1' },
        body: '{}',
        signal: AbortSignal.timeout(30000),
      });
      const body = await res.json().catch(() => ({}));
      process.stdout.write(asciiJson({
        ok: res.ok && body.ok !== false,
        started: !!body.started,
        alreadyRunning: !!body.alreadyRunning,
        updated: !!body.updated,
        upToDate: !!body.upToDate,
        to: body.to || body.sha || null,
        error: body.error || null,
      }) + '\n');
    } catch (err) {
      process.stdout.write(asciiJson({
        ok: false, started: false, updated: false, upToDate: false, to: null, error: String(err.message || err),
      }) + '\n');
    }
  })();
} else if (action === 'stop-services' || action === 'start-services' || action === 'restart-services') {
  (async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const panelHeaders = { 'x-workbuddy-panel': '1' };
    const consoleUp = async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/version`, {
          headers: panelHeaders, signal: AbortSignal.timeout(900),
        });
        return res.ok;
      } catch { return false; }
    };
    const portUp = (port) => new Promise((resolve) => {
      let done = false;
      const finish = (v) => { if (!done) { done = true; resolve(v); } };
      const sock = connect({ host: '127.0.0.1', port });
      const timer = setTimeout(() => { try { sock.destroy(); } catch {} finish(false); }, 500);
      sock.once('connect', () => { clearTimeout(timer); sock.destroy(); finish(true); });
      sock.once('error', () => { clearTimeout(timer); try { sock.destroy(); } catch {} finish(false); });
    });
    const waitUntil = async (fn, timeoutMs, step = 150) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await fn()) return true;
        await sleep(step);
      }
      return !!(await fn());
    };
    const portOwners = (ports) => {
      if (process.platform === 'win32') {
        const full = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
        const ps = existsSync(full) ? full : 'powershell.exe';
        try {
          const r = spawnSync(ps, [
            '-NoProfile', '-NonInteractive', '-Command',
            `$ErrorActionPreference='SilentlyContinue'; Get-NetTCPConnection -State Listen -LocalPort ${ports.join(',')} | Select-Object -ExpandProperty OwningProcess -Unique`,
          ], { encoding: 'utf8', timeout: 12000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
          if (r.error || !r.stdout) return [];
          return [...new Set(String(r.stdout).split(/\r?\n/).map((s) => Number(s.trim())).filter((n) => Number.isInteger(n) && n > 0))];
        } catch { return []; }
      }
      const pids = new Set();
      for (const port of ports) {
        const lsof = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });
        if (!lsof.error && lsof.stdout) {
          for (const line of lsof.stdout.split(/\r?\n/)) {
            const n = Number(line.trim());
            if (Number.isInteger(n) && n > 0) pids.add(n);
          }
          continue;
        }
        if (process.platform === 'linux') {
          const ss = spawnSync('ss', ['-tlnp', `sport = :${port}`], { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'] });
          for (const m of String(ss.stdout || '').matchAll(/pid=(\d+)/g)) {
            const n = Number(m[1]);
            if (Number.isInteger(n) && n > 0) pids.add(n);
          }
        }
      }
      return [...pids];
    };
    const registeredPorts = async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/bridges`, {
          headers: panelHeaders, signal: AbortSignal.timeout(1500),
        });
        const body = await res.json().catch(() => ({}));
        if (Array.isArray(body.instances)) {
          return body.instances.map((x) => Number(x.port)).filter((n) => n > 0);
        }
      } catch { /* 控制台未运行：回退直接读注册表文件 */ }
      try {
        const raw = JSON.parse(readFileSync(join(ROOT, 'dashboard', '.bridge-instances.json'), 'utf8'));
        return Array.isArray(raw?.instances) ? raw.instances.map((x) => Number(x.port)).filter((n) => n > 0) : [];
      } catch { return []; }
    };
    const stopAll = async () => {
      const ports = [...new Set([DASHBOARD_PORT, BRIDGE_PORT, ...(await registeredPorts())])];
      const pids = portOwners(ports).filter((pid) => pid !== process.pid);
      for (const pid of pids) {
        try { process.kill(pid); } catch { /* 已退出 */ }
      }
      const down = await waitUntil(async () => {
        for (const port of ports) { if (await portUp(port)) return false; }
        return true;
      }, 6000);
      return { down, stopped: pids };
    };
    const startAll = async () => {
      let cUp = await consoleUp();
      if (!cUp) {
        const cleanNodeEnv = { ...process.env };
        delete cleanNodeEnv.NODE_OPTIONS;
        detached(stableNodeExecutable(), [join(ROOT, 'tools', 'launch-detached.mjs')], false, cleanNodeEnv);
        cUp = await waitUntil(consoleUp, 14000);
      }
      if (!cUp) {
        return { ok: false, console: false, bridge: false, error: '控制台启动超时，请查看 dashboard/server.err.log' };
      }
      let bUp = await portUp(BRIDGE_PORT);
      if (!bUp) {
        try {
          const res = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/bridge/start`, {
            method: 'POST', headers: panelHeaders, signal: AbortSignal.timeout(35000),
          });
          const body = await res.json().catch(() => ({}));
          bUp = await waitUntil(() => portUp(BRIDGE_PORT), 6000);
          if (!bUp) {
            return { ok: false, console: true, bridge: false, error: String(body.error || `桥启动失败（HTTP ${res.status}）`) };
          }
        } catch (err) {
          return { ok: false, console: true, bridge: false, error: String((err && err.message) || err) };
        }
      }
      /* 多桥：补拉注册表中未运行的桥实例 */
      try {
        const res = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/bridges`, {
          headers: panelHeaders, signal: AbortSignal.timeout(2500),
        });
        const body = await res.json().catch(() => ({}));
        if (Array.isArray(body.instances)) {
          for (const inst of body.instances) {
            if (inst.ok || inst.health?.loginRequired || /no local login credential/i.test(String(inst.health?.error || ''))) continue;
            if (inst.id === 1 && bUp) continue;
            await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/bridges`, {
              method: 'POST',
              headers: { ...panelHeaders, 'content-type': 'application/json' },
              body: JSON.stringify({ action: 'start', id: inst.id }),
              signal: AbortSignal.timeout(15000),
            }).catch(() => {});
          }
        }
      } catch { /* 单桥环境忽略 */ }
      return { ok: true, console: true, bridge: true };
    };
    try {
      let out;
      if (action === 'stop-services') {
        const r = await stopAll();
        out = { ok: r.down, console: false, bridge: false, stopped: r.stopped.length, error: r.down ? null : '停止超时（可能有进程未退出）' };
      } else if (action === 'restart-services') {
        const r = await stopAll();
        if (!r.down) {
          out = { ok: false, console: await consoleUp(), bridge: await portUp(BRIDGE_PORT), error: '旧服务停止超时，无法重启' };
        } else {
          await sleep(350);
          out = await startAll();
        }
      } else {
        out = await startAll();
      }
      process.stdout.write(asciiJson(out) + '\n');
    } catch (err) {
      process.stdout.write(asciiJson({ ok: false, console: false, bridge: false, error: String((err && err.message) || err) }) + '\n');
    }
  })();
} else if (action === 'open-url') {
  const target = process.argv[3];
  if (!target) {
    process.stderr.write('usage: tray-actions.mjs open-url <url>\n');
    process.exit(1);
  }
  process.stdout.write(`open-url pid=${openUrlCrossPlatform(target)}\n`);
} else {
  process.stderr.write('usage: tray-actions.mjs <open|log|notify|check-update|update|start-services|stop-services|restart-services|open-url>\n');
  process.exit(1);
}
