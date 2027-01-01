/**
 * 一键启动控制台与后台服务（Windows 托盘模式 / macOS & Linux 守护模式，零依赖）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSpawnNodeEnv, resolveStableNode } from '../lib/node-runtime.mjs';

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

const PORT = resolveDashboardPort();
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function serverUp() {
  try {
    const res = await fetch(`${BASE}/api/version`, { signal: AbortSignal.timeout(800) });
    return res.ok;
  } catch {
    return false;
  }
}

function launch(script) {
  const nodeExe = resolveStableNode();
  const child = spawn(nodeExe, [join(ROOT, 'tools', script)], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: buildSpawnNodeEnv(nodeExe),
  });
  child.on('error', () => { /* 启动失败由后续端口检查 / 日志暴露 */ });
  child.unref();
}

const alreadyRunning = await serverUp();
if (!alreadyRunning) {
  launch('launch-detached.mjs');
  const deadline = Date.now() + 12000;
  let up = false;
  while (Date.now() < deadline) {
    await sleep(150);
    if (await serverUp()) { up = true; break; }
  }
  if (!up) {
    console.error('[X] 控制台没能在 12 秒内启动。');
    console.error(`    请查看日志：${join('dashboard', 'server.err.log')}（或 ${join('dashboard', 'server.log')}）`);
    process.exit(1);
  }
}

if (process.platform === 'win32' || process.platform === 'darwin') {
  launch('launch-tray.mjs');
}

const openNodeExe = resolveStableNode();
spawnSync(openNodeExe, [join(ROOT, 'tools', 'tray-actions.mjs'), 'open'], {
  cwd: ROOT,
  windowsHide: true,
  stdio: 'ignore',
  timeout: 8000,
  env: buildSpawnNodeEnv(openNodeExe),
});

console.log('');
console.log(alreadyRunning ? `[OK] 控制台已在运行：${BASE}/` : `[OK] 控制台已启动：${BASE}/`);
if (process.platform === 'win32') {
  console.log('[OK] 托盘图标已就绪：在任务栏右下角「^」隐藏区里找 WorkBuddy 图标');
  console.log('     双击图标 = 打开控制台');
  console.log('     右键图标 = 检测更新 / 开机自动启动 / 重启或停止服务 / 退出托盘');
} else if (process.platform === 'darwin') {
  console.log('[OK] 菜单栏托盘已就绪：屏幕右上角状态栏找 WorkBuddy 图标，点开即用');
  console.log('     （服务状态 / 打开控制台 / 日志 / 检测更新 / 开机自启动 / 重启或停止服务）');
  console.log('     若未装 Xcode Command Line Tools 导致托盘未出现：`xcode-select --install` 后重跑，');
  console.log('     或改用 SwiftBar —— 把 tools/swiftbar/workbuddy-bridge.5s.sh 放进 SwiftBar 插件目录。');
} else {
  console.log('[OK] 后台服务已常驻运行。可在「设置 → 开机自启动」开启 systemd/XDG 自启。');
  console.log('     管理命令：./启动.sh status | stop | restart | logs');
}
console.log('');
