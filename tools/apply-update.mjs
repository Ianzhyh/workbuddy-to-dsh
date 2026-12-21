/**
 * WorkBuddy Bridge - one-click self-update orchestrator (zero dependencies).
 *
 * LOCAL-ONLY FILE: not present in upstream, so an upstream overlay never
 * removes it. Launched detached by tray-actions.mjs `apply-update` action,
 * and by the dashboard POST /api/upstream-commits/apply endpoint.
 *
 * Flow:
 *   1. Open a visible progress window (tools/update-progress.ps1) and drive
 *      it through a progress-state file (non-blocking, survives service restart).
 *   2. Run apply-update-helper.mjs (download + overlay + re-inject patches).
 *   3. Restart services (console + bridge) via launch-detached.mjs cold start.
 *   4. Restart tray so the new menu prompt loads (launch-tray.mjs).
 *   5. Wait for HTTP health, then mark the progress window done (or failed).
 *
 * All output goes to dashboard/apply-update.log. Never blocks the tray UI.
 */
import { spawn, spawnSync } from 'node:child_process';
import { openSync, writeFileSync, appendFileSync } from 'node:fs';
import { get as httpGet, request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const LOG = join(ROOT, 'dashboard', 'apply-update.log');
const PROGRESS = join(ROOT, 'dashboard', '.update-progress.json');
const HELPER = join(ROOT, 'tools', 'apply-update-helper.mjs');
const PROGRESS_PS1 = join(ROOT, 'tools', 'update-progress.ps1');
const LAUNCH_SERVER = join(ROOT, 'tools', 'launch-detached.mjs');
const LAUNCH_TRAY = join(ROOT, 'tools', 'launch-tray.mjs');

function log(msg) {
  const line = '[' + new Date().toISOString() + '] ' + msg + '\n';
  try { appendFileSync(LOG, line, 'utf8'); } catch { }
}

// ASCII-safe JSON so the PowerShell progress window's ConvertFrom-Json is
// immune to GBK/UTF-8 mojibake (same lesson as the tray helper).
function asciiJson(obj) {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g,
    (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
}

function progress(pct, stage, detail, state) {
  const obj = {
    pct: pct,
    stage: stage,
    detail: detail || '',
    state: state || 'running',
    title: 'WorkBuddy Bridge · 更新',
    btnText: state === 'done' || state === 'error' ? '完成' : '稍候…',
    ts: Date.now(),
  };
  try { writeFileSync(PROGRESS, asciiJson(obj), 'utf8'); } catch { }
}

function cleanEnv() {
  const e = { ...process.env };
  for (const k of Object.keys(e)) {
    if (/proxy/i.test(k) || k === 'NODE_OPTIONS') delete e[k];
  }
  return e;
}

function startProgressWindow() {
  progress(2, '准备更新…', '正在打开更新进度窗口', 'running');
  // Visible window: do NOT set windowsHide. Detached so it survives the
  // service restart that kills the console this process was spawned from.
  const child = spawn('powershell.exe',
    ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PROGRESS_PS1, '-StateFile', PROGRESS],
    { cwd: ROOT, detached: true, windowsHide: false, stdio: 'ignore', env: cleanEnv() });
  child.on('error', (e) => log('progress window spawn error: ' + e.message));
  child.unref();
  log('progress window spawned pid=' + child.pid);
}

function killPortOwner(port) {
  const ps = "$p = Get-NetTCPConnection -State Listen -LocalPort " + port +
    " -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess; " +
    "if ($p -and $p -ne $PID) { Stop-Process -Id $p -Force -ErrorAction SilentlyContinue }";
  spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    windowsHide: true, timeout: 20000,
  });
}

function killTray() {
  const ps = "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'tray-host.mjs|tray-manager.ps1' } " +
    "| ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }";
  spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], {
    windowsHide: true, timeout: 20000,
  });
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  Atomics.wait(new Int32Array(buf), 0, 0, ms);
}

function httpHealth(port, path, timeoutMs) {
  return new Promise((resolve) => {
    const req = httpGet({ host: '127.0.0.1', port, path, timeout: timeoutMs }, (res) => {
      res.resume();
      resolve(res.statusCode >= 200 && res.statusCode < 500);
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function waitHealthy(maxMs) {
  const deadline = Date.now() + maxMs;
  let consoleOk = false, bridgeOk = false;
  while (Date.now() < deadline) {
    if (!consoleOk) consoleOk = await httpHealth(8792, '/api/version', 1500);
    if (!bridgeOk) bridgeOk = await httpHealth(8790, '/v1/models', 1500);
    if (consoleOk && bridgeOk) return { ok: true, consoleOk, bridgeOk };
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { ok: consoleOk && bridgeOk, consoleOk, bridgeOk };
}

/**
 * 更新成功后把「当前上游 sha」确认为新基准，消除假阳性。
 * 流程：先强制 check 一次拿到最新 commit，再 POST ack 写基准。
 * 关键：不这么做的话，基准会永远停在旧 sha，用户每次打开都看到「发现新提交」，
 * 即使本地已经是最新版——这正是「点更新没反应/一直提示有更新」的根因。
 * 复用 server 的 /check 与 /ack 端点（都带面板门禁），避免在引擎里重复实现写状态逻辑。
 */
function postJson(port, path, timeoutMs) {
  return new Promise((resolve) => {
    const req = httpRequest({
      host: '127.0.0.1', port, path, method: 'POST', timeout: timeoutMs,
      headers: { 'Content-Type': 'application/json', 'x-workbuddy-panel': '1', 'Content-Length': 2 },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: JSON.parse(buf) }); }
        catch { resolve({ status: res.statusCode, body: null }); }
      });
    });
    req.on('error', () => resolve({ status: 0, body: null }));
    req.on('timeout', () => { req.destroy(); resolve({ status: 0, body: null }); });
    req.end('{}');
  });
}

async function acknowledgeBaseline() {
  try {
    // 1) 强制刷新一次，确保 cache.commit 是刚拉取的最新提交（重启后 watch 是异步的）
    await postJson(8792, '/api/upstream-commits/check', 60000);
    // 2) 确认基准：把 cache.commit.sha 写进 .upstream-state.json
    const ack = await postJson(8792, '/api/upstream-commits/ack', 10000);
    log('baseline acknowledge: ' + JSON.stringify(ack.body));
    return ack.body && ack.body.ok ? ack.body.sha : null;
  } catch (e) {
    log('baseline acknowledge error: ' + String(e && e.message || e));
    return null;
  }
}

function restart() {
  progress(84, '正在关闭服务…', '停止控制台、桥与托盘', 'running');
  killPortOwner(8792);
  killPortOwner(8790);
  killTray();
  sleepSync(2500); // let 8790/8792 release + tray mutex drop
  progress(90, '正在重启服务与托盘…', '冷启动控制台、桥与托盘', 'running');
  const logFd = openSync(LOG, 'a');
  for (const script of [LAUNCH_SERVER, LAUNCH_TRAY]) {
    const child = spawn(process.execPath, [script], {
      cwd: ROOT, detached: true, windowsHide: true,
      stdio: ['ignore', logFd, logFd],
      env: cleanEnv(),
    });
    child.on('error', (e) => log('restart spawn error: ' + e.message));
    child.unref();
  }
}

async function main() {
  log('=== apply-update START ===');
  startProgressWindow();

  progress(8, '正在下载上游代码…', '连接 GitHub 获取最新版本', 'running');
  const r = spawnSync(process.execPath, [HELPER], {
    cwd: ROOT, encoding: 'utf8', timeout: 240000, env: cleanEnv(),
  });
  const raw = (r.stdout || '').trim();
  log('helper stdout: ' + raw);
  if (r.stderr) log('helper stderr: ' + String(r.stderr).slice(0, 500));

  let info = null;
  try { info = JSON.parse(raw); } catch { /* leave null */ }
  if (!info || info.ok !== true) {
    const err = info && info.error ? info.error : ('exit=' + r.status + ' raw=' + raw.slice(0, 200));
    log('UPDATE FAILED: ' + err);
    progress(0, '更新失败', '更新失败：' + err + '\n\n本地文件未被改动（或已保留备份）。', 'error');
    return;
  }

  log('overlay ok: overwritten=' + info.overwritten + ' created=' + info.created +
      ' skipped=' + info.skipped +
      ' patchActions=' + JSON.stringify(info.patchActions) +
      ' patchManager=' + JSON.stringify(info.patchManager) +
      ' patchServer=' + JSON.stringify(info.patchServer) +
      ' patchIndexHtml=' + JSON.stringify(info.patchIndexHtml) +
      ' patchWebModal=' + JSON.stringify(info.patchWebModal));

  progress(80, '正在应用本地增强…', '覆盖完成，重新安装托盘/网页补丁', 'running');
  restart();
  log('restart triggered (console + bridge + tray)');

  progress(96, '正在检测服务状态…', '等待控制台与桥恢复响应', 'running');
  const health = await waitHealthy(30000);
  log('health check: ' + JSON.stringify(health));

  const summary = '已更新到上游最新版。\n\n' +
    '覆盖 ' + info.overwritten + ' 个文件，新增 ' + info.created +
    ' 个文件，保留本地配置 ' + info.skipped + ' 项。\n' +
    '已重新应用本地增强（托盘增强 + 网页立即更新 + 进度窗口）。\n' +
    '控制台 ' + (health.consoleOk ? '正常' : '未就绪') +
    '，桥 ' + (health.bridgeOk ? '正常' : '未就绪') + '。';

  if (health.ok) {
    progress(98, '正在确认更新基准…', '把最新提交标记为已更新基准', 'running');
    const ackedSha = await acknowledgeBaseline();
    const completeSummary = summary + '\n\n' +
      (ackedSha ? '更新基准已确认（' + ackedSha.slice(0, 8) + '），不会再重复提示。'
                : '基准确认未完成，下次可能仍提示有更新（不影响本地功能）。');
    progress(100, '更新完成', completeSummary, 'done');
    log('=== apply-update DONE === (acked=' + (ackedSha || 'no') + ')');
  } else {
    progress(96, '已更新，但服务检测未完全通过',
      summary + '\n\n若控制台未恢复，请点托盘「重启服务」。', 'error');
    log('=== apply-update DONE (health partial) ===');
  }
}

try { main().catch((err) => {
  log('FATAL: ' + (err && err.stack ? err.stack : String(err)));
  progress(0, '更新过程异常', '更新过程异常：' + String(err && err.message || err), 'error');
}); } catch (err) {
  log('FATAL: ' + (err && err.stack ? err.stack : String(err)));
  progress(0, '更新过程异常', '更新过程异常：' + String(err && err.message || err), 'error');
}
