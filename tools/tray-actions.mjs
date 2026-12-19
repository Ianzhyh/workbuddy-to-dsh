/**
 * WorkBuddy Bridge - tray helper actions (zero dependencies).
 *
 * Subcommands:
 *   open         - launch the dashboard in a normal Chrome tab
 *   log          - open a visible console window tailing dashboard/server.log
 *   check-update - call the backend manual-check endpoint, print single-line JSON
 *   update       - call the backend one-click update endpoint (git fast-forward +
 *                  auto restart console/bridge), print single-line JSON
 *   open-url     - open an arbitrary URL in a normal Chrome tab
 *
 * Launches are detached so the PowerShell tray loop never blocks. check-update
 * is the only synchronous one (it awaits the HTTP reply and prints JSON for the
 * tray to parse, which is why it does not call detached()).
 * Called by tools/tray-manager.ps1 via the same Node.exe that runs the bridge.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
/**
 * 控制台地址：优先进程环境变量，其次 `.env` 的 DASHBOARD_PORT，最后默认 8792。
 * 旧实现到处写死 8792 —— 用户改了 DASHBOARD_PORT 后托盘「打开控制台」和
 * 「检查更新」全部打到空端口上。
 */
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

/**
 * 输出给托盘脚本解析的 JSON 必须**纯 ASCII**：Windows PowerShell 5.1 用系统
 * ANSI 代码页（中文系统是 GBK）解码子进程 stdout，Node 直接输出的 UTF-8 中文
 * 会变成乱码甚至破坏 JSON 引号。把非 ASCII 转成 \uXXXX 后，任何代码页下都是
 * 合法 JSON，ConvertFrom-Json 会还原成正确中文。
 */
const asciiJson = (obj) => JSON.stringify(obj).replace(
  /[\u007f-\uffff]/g,
  (ch) => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'),
);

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
      const res = await fetch(`http://127.0.0.1:${DASHBOARD_PORT}/api/upstream-commits/check`, {
        method: 'POST',
        headers: { 'x-workbuddy-panel': '1' },
        signal: AbortSignal.timeout(45000),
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
  // 与控制台弹窗/设置页同一接口：后台 git fetch + fast-forward，成功自动重启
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
  // 托盘「服务状态」里的启动/重启/停止：放在 Node 子进程里跑，不阻塞托盘消息循环。
  (async () => {
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const cleanEnv = () => {
      const env = { ...process.env };
      delete env.NODE_OPTIONS;
      return env;
    };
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
    /*
     * 端口归属进程：用独立 PowerShell 查询（Node 侧不在托盘 UI 线程，慢一点没
     * 关系），不依赖 netstat 的本地化列名。
     */
    const portOwners = (ports) => {
      if (process.platform !== 'win32') return [];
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
    };
    const stopAll = async () => {
      const pids = portOwners([DASHBOARD_PORT, BRIDGE_PORT]).filter((pid) => pid !== process.pid);
      for (const pid of pids) {
        try { process.kill(pid); } catch { /* 已退出 */ }
      }
      const down = await waitUntil(async () => !(await portUp(DASHBOARD_PORT)) && !(await portUp(BRIDGE_PORT)), 6000);
      return { down, stopped: pids };
    };
    const startAll = async () => {
      let cUp = await consoleUp();
      if (!cUp) {
        detached(process.execPath, [join(ROOT, 'tools', 'launch-detached.mjs')], false);
        cUp = await waitUntil(consoleUp, 14000);
      }
      if (!cUp) {
        return { ok: false, console: false, bridge: false, error: '控制台启动超时，请查看 dashboard\\server.err.log' };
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
          const sleepMs = 350;
          await sleep(sleepMs);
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
  process.stderr.write('usage: tray-actions.mjs <open|log|check-update|update|start-services|stop-services|restart-services|open-url>\n');
  process.exit(1);
}
