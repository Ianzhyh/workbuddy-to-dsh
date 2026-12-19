/**
 * 托盘模式一键启动（给根目录 `启动.cmd` 双击用，零依赖）。
 *
 * 普通用户不该记「先 node tools/launch-detached.mjs，再 node tools/launch-tray.mjs」：
 * 这里一次做完三件事，并把结果说人话打出来 ——
 *   1. 控制台没在跑就静默拉起（launch-detached.mjs，无黑窗），并等端口真的就绪；
 *   2. 拉起托盘（launch-tray.mjs；ps1 里有命名互斥量，重复启动不会叠图标）；
 *   3. 在浏览器打开控制台（Chrome 普通标签页，没有 Chrome 退回默认浏览器）。
 *
 * 所有子进程都 detached + windowsHide，本脚本退出后它们继续常驻。
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 控制台地址：进程环境变量 > .env 的 DASHBOARD_PORT > 默认 8792（与 tray-actions 同口径）。 */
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
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_OPTIONS; // 不把会话注入的版本化 shim 带进常驻进程
  const child = spawn(process.execPath, [join(ROOT, 'tools', script)], {
    cwd: ROOT,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env: cleanEnv,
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
    console.error('    请查看日志：dashboard\\server.err.log（或 dashboard\\server.log）');
    process.exit(1);
  }
}

// 托盘：已有实例时重复启动会被 tray-manager.ps1 的命名互斥量挡掉（不会叠图标）
launch('launch-tray.mjs');

// 打开控制台（与托盘「打开控制台」走同一个脚本）
const openEnv = { ...process.env };
delete openEnv.NODE_OPTIONS;
spawnSync(process.execPath, [join(ROOT, 'tools', 'tray-actions.mjs'), 'open'], {
  cwd: ROOT,
  windowsHide: true,
  stdio: 'ignore',
  timeout: 8000,
  env: openEnv,
});

console.log('');
console.log(alreadyRunning ? `[OK] 控制台已在运行：${BASE}/` : `[OK] 控制台已启动：${BASE}/`);
console.log('[OK] 托盘图标已就绪：在任务栏右下角「^」隐藏区里找 WorkBuddy 图标');
console.log('     双击图标 = 打开控制台');
console.log('     右键图标 = 检测更新 / 开机自动启动 / 重启或停止服务 / 退出托盘');
console.log('');
