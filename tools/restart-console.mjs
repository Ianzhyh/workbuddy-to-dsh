/**
 * 自更新后重启控制台：等旧进程退出释放端口，再以 detached 方式拉起
 * `dashboard/server.mjs`（输出仍写 dashboard/server.log / server.err.log）。
 *
 * 用法：node tools/restart-console.mjs --parent <旧进程 pid>
 *
 * 为什么要独立进程：旧控制台进程没法在自己退出后拉起自己；先 spawn 本脚本
 * （detached），再让旧进程关服务退出，本脚本等 pid 消失后启动新进程。
 */
import { spawn } from 'node:child_process';
import { openSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const argIndex = process.argv.indexOf('--parent');
const parentPid = argIndex >= 0 ? Number(process.argv[argIndex + 1]) : 0;

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

if (Number.isInteger(parentPid) && parentPid > 0) {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline && alive(parentPid)) await sleep(120);
  // 给端口释放留一点余量（Windows TIME_WAIT / 句柄回收）
  await sleep(200);
}

let outFd = 'ignore';
let errFd = 'ignore';
try {
  outFd = openSync(join(ROOT, 'dashboard', 'server.log'), 'a');
  errFd = openSync(join(ROOT, 'dashboard', 'server.err.log'), 'a');
} catch { /* 日志打不开就丢弃输出，不能挡住重启 */ }

const child = spawn(process.execPath, [join(ROOT, 'dashboard', 'server.mjs')], {
  cwd: ROOT,
  detached: true,
  windowsHide: true,
  stdio: ['ignore', outFd, errFd],
  // 重启是后台行为：不要再弹一个浏览器标签（页面自己会轮询到新进程后刷新）
  env: (() => { const e = { ...process.env, DASHBOARD_OPEN_BROWSER: '0' }; delete e.NODE_OPTIONS; return e; })(),
});
child.on('error', () => { process.exitCode = 1; });
child.unref();
process.exit(0);
