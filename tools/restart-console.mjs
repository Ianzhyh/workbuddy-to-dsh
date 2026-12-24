/**
 * 自更新 / 回滚后重启控制台：等旧进程退出释放端口，拉起新控制台，并做健康探测；
 * 新版本起不来时自动 git 回退到 --rollback-sha 再拉起旧版本（避免更新后打不开）。
 *
 * 用法：
 *   node tools/restart-console.mjs --parent <旧 pid> --port <端口>
 *     [--action update|rollback] [--from <旧 sha>] [--to <新 sha>]
 *     [--rollback-sha <失败时回退到的 sha>]
 *
 * 为什么要独立进程：旧控制台进程没法在自己退出后拉起自己；先 spawn 本脚本
 * （detached），再让旧进程关服务退出，本脚本等 pid 消失后启动新进程。
 */
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, appendFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HISTORY_FILE = join(ROOT, 'dashboard', '.update-history.json');
const LOG_FILE = join(ROOT, 'dashboard', 'update.log');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

function argValue(name, fallback = '') {
  const i = process.argv.indexOf(name);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : fallback;
}
function log(msg) {
  try { appendFileSync(LOG_FILE, `${new Date().toISOString()} ${msg}\n`, 'utf8'); } catch { /* 忽略 */ }
}
const parentPid = Number(argValue('--parent', '0')) || 0;
const port = Number(argValue('--port', process.env.DASHBOARD_PORT || '8792')) || 8792;
const action = argValue('--action', 'update');
const fromSha = argValue('--from', '');
const toSha = argValue('--to', '');
const rollbackSha = argValue('--rollback-sha', '');
const updateMode = argValue('--mode', '') || (existsSync(join(ROOT, '.git')) ? 'git' : 'archive');
const healthTimeoutMs = Math.max(200, Number(argValue('--health-timeout-ms', '22000')) || 22000);
const rollbackTimeoutMs = Math.max(200, Number(argValue('--rollback-timeout-ms', '18000')) || 18000);
const shortSha = (s) => String(s || '').slice(0, 7);

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 更新 .update-history.json 里最后一条 restarting 记录的状态（不覆盖其它记录）。 */
function updateHistory(status, extra = {}) {
  try {
    const arr = JSON.parse(readFileSync(HISTORY_FILE, 'utf8'));
    if (!Array.isArray(arr) || arr.length === 0) return;
    const hit = arr.find((e) => e && e.status === 'restarting'
      && (!toSha || e.to === toSha) && (!fromSha || e.from === fromSha)) || arr[0];
    if (!hit) return;
    hit.status = status;
    hit.finishedAt = new Date().toISOString();
    Object.assign(hit, extra);
    writeFileSync(HISTORY_FILE, `${JSON.stringify(arr, null, 2)}\n`, 'utf8');
  } catch (err) {
    log(`updateHistory failed: ${err?.message || err}`);
  }
}

let outFd = 'ignore';
let errFd = 'ignore';
try {
  outFd = openSync(join(ROOT, 'dashboard', 'server.log'), 'a');
  errFd = openSync(join(ROOT, 'dashboard', 'server.err.log'), 'a');
} catch { /* 日志打不开就丢弃输出，不能挡住重启 */ }

/**
 * 自包含稳定 Node 解析（restart-console 必须在回滚到任意旧 commit 后仍零外部依赖可运行）。
 */
function resolveStableNodeSelf() {
  const exe = process.execPath;
  const sessionScoped = /[\\/]\.(?:workbuddy|codebuddy)(?:-ai)?[\\/]binaries[\\/]node[\\/]/i.test(exe)
    || /[\\/](?:WorkBuddy|CodeBuddy)[A-Za-z-]*[\\/]versions[\\/]/i.test(exe);
  if (!sessionScoped) return exe;
  const explicit = String(process.env.WORKBUDDY_NODE_PATH || '').trim();
  if (explicit && existsSync(explicit)) return explicit;
  try {
    const cmd = process.platform === 'win32' ? 'where.exe' : 'which';
    const r = spawnSync(cmd, process.platform === 'win32' ? ['node'] : ['-a', 'node'], {
      encoding: 'utf8', windowsHide: true, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
    });
    if (r?.status === 0) {
      for (const p of String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        if (process.platform === 'win32' && !/node\.exe$/i.test(p)) continue;
        if (/[\\/]\.(?:workbuddy|codebuddy)(?:-ai)?[\\/]binaries[\\/]node[\\/]/i.test(p)) continue;
        if (existsSync(p)) return p;
      }
    }
  } catch { /* ignore */ }
  const fallbacks = process.platform === 'win32'
    ? [
      process.env.ProgramFiles ? join(process.env.ProgramFiles, 'nodejs', 'node.exe') : '',
      process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'], 'nodejs', 'node.exe') : '',
      'C:\\Program Files\\nodejs\\node.exe',
    ]
    : ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node'];
  for (const c of fallbacks) if (c && existsSync(c)) return c;
  return exe;
}

function startServer() {
  const nodeExe = resolveStableNodeSelf();
  const env = { ...process.env, DASHBOARD_OPEN_BROWSER: '0' };
  delete env.NODE_OPTIONS;
  if (process.versions?.electron && nodeExe === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
  const child = spawn(nodeExe, [join(ROOT, 'dashboard', 'server.mjs')], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', outFd, errFd],
    // 重启是后台行为：不要再弹一个浏览器标签（页面自己会轮询到新进程后刷新）
    env,
  });
  child.on('error', (err) => { log(`spawn server failed: ${err?.message || err}`); });
  child.unref();
  return Number(child.pid) || 0;
}

async function waitHealthy(oldPid, timeoutMs = 22000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(900) });
      if (res.ok) {
        const body = await res.json().catch(() => null);
        const pid = Number(body?.pid) || 0;
        if (pid > 0 && pid !== oldPid) return pid;
      }
    } catch { /* 还没起来 */ }
    await sleep(350);
  }
  return 0;
}

/**
 * 停掉未通过健康检查的新进程。必须做：如果新版本已经监听端口但 /api/version
 * 不健康（例如 503），不杀掉它的话回滚后的旧版本会 EADDRINUSE 起不来，
 * 变成「回滚也失败」。杀完再等端口释放。
 */
async function stopPid(pid) {
  if (!(pid > 0) || pid === process.pid) return;
  try { process.kill(pid, 'SIGTERM'); } catch { /* 可能已退出 */ }
  for (let i = 0; i < 40 && alive(pid); i += 1) await sleep(50);
  if (alive(pid)) {
    if (process.platform === 'win32') {
      try { spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }); } catch { /* ignore */ }
    } else {
      try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    }
    for (let i = 0; i < 20 && alive(pid); i += 1) await sleep(50);
  }
  await sleep(150);
}

if (Number.isInteger(parentPid) && parentPid > 0) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && alive(parentPid)) await sleep(120);
  // 给端口释放留一点余量（Windows TIME_WAIT / 句柄回收）
  await sleep(220);
}

log(`restart start action=${action} from=${fromSha.slice(0, 8)} to=${toSha.slice(0, 8)} port=${port}`);
const newPid = startServer();
const healthyPid = await waitHealthy(parentPid, healthTimeoutMs);
if (healthyPid) {
  log(`restart ok pid=${healthyPid}`);
  updateHistory('ok', { pid: healthyPid });
  process.exit(0);
}

function isSafeBackupRel(rel) {
  const s = String(rel || '');
  if (!s || s.includes('\0') || s.includes('\\')) return false;
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return false;
  return !s.split('/').some((p) => p === '..');
}

function restoreArchiveBackupSelf() {
  const backupDir = join(ROOT, 'dashboard', '.update-backup', 'previous');
  const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'));
  const filesDir = join(backupDir, 'files');
  for (const rel of (Array.isArray(manifest.overwritten) ? manifest.overwritten : [])) {
    if (!isSafeBackupRel(rel)) continue;
    const src = join(filesDir, ...rel.split('/'));
    if (!existsSync(src)) continue;
    const dest = join(ROOT, ...rel.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = `${dest}.wb-upd-tmp`;
    copyFileSync(src, tmp);
    renameSync(tmp, dest);
  }
  for (const rel of (Array.isArray(manifest.added) ? manifest.added : [])) {
    if (!isSafeBackupRel(rel)) continue;
    try { unlinkSync(join(ROOT, ...rel.split('/'))); } catch { /* ignore */ }
  }
  const mFrom = String(manifest?.from || '').toLowerCase();
  if (/^[0-9a-f]{40}$/.test(mFrom)) {
    try {
      const stFile = join(ROOT, 'dashboard', '.upstream-state.json');
      let prev = {};
      try { prev = JSON.parse(readFileSync(stFile, 'utf8')) || {}; } catch { /* ignore */ }
      writeFileSync(stFile, `${JSON.stringify({ ...prev, lastSeenSha: mFrom, lastSeenAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
    } catch { /* ignore */ }
  }
  return mFrom;
}

// 新版本未通过健康检查：先停掉它（否则它占着端口，旧版本回滚后也起不来），
// 再自动回退（git 模式走 reset --hard；archive 模式从备份快照还原）。
log(`new console unhealthy after ${action}; mode=${updateMode} newPid=${newPid} rollbackSha=${shortSha(rollbackSha) || '(none)'}`);
await stopPid(newPid);
if (updateMode === 'archive' || (rollbackSha && existsSync(join(ROOT, '.git')))) {
  let rollbackOk = false;
  let rollbackErr = '';
  let rolledLabel = shortSha(rollbackSha);
  if (updateMode === 'archive') {
    try {
      const restoredSha = restoreArchiveBackupSelf();
      if (restoredSha) rolledLabel = shortSha(restoredSha);
      rollbackOk = true;
      log(`rollback archive backup ok from=${rolledLabel || '(unknown)'}`);
    } catch (err) {
      rollbackErr = String(err?.message || err);
      log(`rollback archive backup failed: ${rollbackErr}`);
    }
  } else {
    let reset = null;
    let resetThrew = '';
    try {
      const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
      reset = spawnSync('git', ['-C', ROOT, 'reset', '--hard', rollbackSha], {
        cwd: ROOT, encoding: 'utf8', windowsHide: true, timeout: 30000, env,
      });
      log(`rollback git reset status=${reset.status} stderr=${String(reset.stderr || '').trim().slice(0, 200)}`);
    } catch (err) {
      resetThrew = String(err?.message || err);
      log(`rollback git reset threw: ${resetThrew}`);
    }
    if (reset && reset.status === 0) rollbackOk = true;
    else rollbackErr = `git reset ${resetThrew || `exit ${reset ? reset.status : 'unknown'}`}`;
  }
  if (!rollbackOk) {
    updateHistory('failed', {
      error: `新版本（${shortSha(toSha)}）未能通过健康检查，且自动回滚到 ${rolledLabel || '上一版本'} 失败（${rollbackErr}）；请手动恢复`,
    });
    process.exit(1);
  }
  const rolledBackPid = startServer();
  const okPid = await waitHealthy(healthyPid || newPid || parentPid, rollbackTimeoutMs);
  if (okPid) {
    log(`rollback server ok pid=${okPid}`);
    updateHistory('rolled-back', {
      error: `新版本（${shortSha(toSha)}）未能通过健康检查，已自动回滚到 ${rolledLabel || '上一版本'}，旧版本已恢复运行`,
      pid: okPid,
    });
    process.exit(0);
  }
  log('rollback server also failed');
  updateHistory('failed', {
    error: `新版本（${shortSha(toSha)}）未能通过健康检查，已自动回滚到 ${rolledLabel || '上一版本'} 但旧版本也未能启动；请查看 dashboard/server.err.log`,
  });
  process.exit(1);
}
updateHistory('failed', { error: '新版本控制台未能通过健康检查，且没有可回退的版本；请查看 dashboard/server.err.log' });
process.exit(1);
