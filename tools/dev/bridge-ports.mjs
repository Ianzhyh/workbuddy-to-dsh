import { createServer } from 'node:http';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * 测试里起桥时用的端口范围 —— **唯一的端口来源**。
 *
 *   import { pickBridgePort } from '../tools/dev/bridge-ports.mjs';
 *   const port = pickBridgePort();
 *
 * ## 为什么不能随手写 `20000 + Math.random() * 20000`
 *
 * 那个区间**和操作系统的临时端口段重叠**：打桩上游都走 `listen(0)`，内核把它们
 * 分到临时端口段里（Linux 默认 32768–60999，macOS / Windows 默认 49152–65535）。
 * 于是"随机挑一个固定端口"迟早会挑到**另一个测试文件刚被内核分配走的那个端口**。
 *
 * 实测（2026-10-27，v1.17.0 的发版门禁，ubuntu-latest）：
 *
 *   Error: listen EADDRINUSE: address already in use 127.0.0.1:39846
 *     startBridge (bridge/bridge.test.mjs:131)
 *
 * 39846 正在临时端口段内。那条用例当场失败，macOS 上同一个端口号刚好空闲，
 * 于是"同一份代码、一个平台红一个平台绿"。
 *
 * 后果还不止一次失败：`startBridge()` 抛错时**打桩上游已经 listen 了**，
 * 用例的 `finally` 根本没轮到执行，那个 listen socket 就一直挂在测试进程上 ——
 * `node --test` 等不到事件循环清空，**跑完全部用例后进程不退**，
 * GitHub Actions 只能按 `timeout-minutes` 取消整个 job（那次是 20 分钟后被 cancel）。
 * 也就是说：一个 1 秒就能暴露的端口撞车，被放大成了 20 分钟 + 一条 cancelled。
 *
 * ## 规则
 *
 * 只用 **20000–29999**：高于 Windows 的动态端口段（本机 1024–15000），低于 Linux 的
 * 临时端口下界（32768），也避开桥 / 控制台的默认端口（8790 / 8792）。
 *
 * 端口仍然是随机的（不是自增），这样同一台机器上并行跑两份测试不会从同一个
 * 起点开始互相踩。
 */

/**
 * 起始端口（含）。
 *
 * **必须避开 Windows 的动态端口段**：本机实测 `netsh int ipv4 show dynamicport tcp`
 * 显示 1024–15000，而原先的 12000–19999 有一半落在里面 —— 测试自己的桩服务
 * （`listen(0)`）与出站连接会把它们占掉，绑定随机撞上就是 `EACCES`（Windows
 * 对保留/动态端口报的是权限错误，不是"已占用"）。20000 以上同时低于 Linux 的
 * 临时端口下界（32768），三大平台都安全。
 */
export const BRIDGE_PORT_MIN = 20000;

/** 结束端口（含）。 */
export const BRIDGE_PORT_MAX = 29999;

/**
 * 挑一个测试用端口。
 *
 * 注意这只是"挑"，不保证空闲 —— 所以起桥的那一侧仍然要能处理 EADDRINUSE
 * （见 `bridge.test.mjs` 的 `startBridge`：撞上就换端口重试，而不是直接判失败）。
 *
 * @param {object} [opts]
 * @param {Iterable<number>} [opts.exclude] 已经撞过的端口，重试时不要重复挑到。
 * @returns {number} 20000–29999 之间的整数
 */
export function pickBridgePort({ exclude } = {}) {
  const span = BRIDGE_PORT_MAX - BRIDGE_PORT_MIN + 1;
  const skip = exclude ? new Set(exclude) : null;
  /* 排除集最多也就几个，随机重试几步一定能绕开；给个上限避免病态情况死循环。 */
  for (let i = 0; i < 50; i += 1) {
    const port = BRIDGE_PORT_MIN + Math.floor(Math.random() * span);
    if (!skip || !skip.has(port)) return port;
  }
  /* 极端退化：顺序找一个没被排除的 */
  for (let port = BRIDGE_PORT_MIN; port <= BRIDGE_PORT_MAX; port += 1) {
    if (!skip || !skip.has(port)) return port;
  }
  return BRIDGE_PORT_MIN;
}

/**
 * 挑一个**当前确实空闲**的端口。
 *
 * ## 为什么另开一个函数而不是改 pickBridgePort
 *
 * `pickBridgePort` 是同步的，被 19 个测试文件引用；改成异步会全线改签名。
 * 而"确认空闲"必须真的 bind 一次，只能异步。所以：
 *
 *   · `pickBridgePort()`    —— 同步，只挑（老调用方不受影响）
 *   · `reserveBridgePort()` —— 异步，挑 + 试探 bind 验证空闲
 *
 * ## 为什么要真 bind
 *
 * `pickBridgePort()` 从 20000–29999 里随机取，**完全不知道那个端口有没有人用**。
 * 并行跑多个测试文件时，别的用例的打桩上游（`listen(0)`）随时可能占掉它，
 * 于是 `EADDRINUSE`。实测（v1.24.9 的发版门禁，ubuntu-latest）：
 *
 *   Error: listen EADDRINUSE: address already in use 127.0.0.1:24052
 *
 * 这里先 `listen(port)` 探一次：能绑上就说明空闲，立刻关掉再返回。
 * 之后真正起桥有一个极短的 TOCTOU 窗口，但比"完全不知道"好得多 ——
 * 而且真正起桥那一侧仍需保留撞车重试（见 withBridgePortRetry）。
 *
 * @param {object} [opts]
 * @param {Iterable<number>} [opts.exclude] 已试过的端口
 * @param {number} [opts.tries] 最多探几个（默认 20）
 * @returns {Promise<number>} 确认能 bind 的端口
 */
export async function reserveBridgePort({ exclude, tries = 20 } = {}) {
  const tried = new Set(exclude || []);
  for (let i = 0; i < tries; i += 1) {
    const port = pickBridgePort({ exclude: tried });
    tried.add(port);
    if (!acquirePortLease(port)) continue;
    if (await isPortFree(port)) return port;
    releasePortLease(port);
  }
  /* 全被占（极端情况）：退回纯随机，让调用方的重试逻辑兜底 */
  return pickBridgePort({ exclude });
}

const LEASE_DIR = join(tmpdir(), 'workbuddy-test-port-leases');
const leasedPorts = new Set();

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

function releasePortLease(port) {
  leasedPorts.delete(port);
  try { unlinkSync(join(LEASE_DIR, `${port}.lock`)); } catch { /* 已被清理 */ }
}

/**
 * 跨进程端口租约：`reserveBridgePort` 不再只靠“bind 一下马上关”，而是先用
 * 原子创建锁文件（O_EXCL）占住端口，10 个并行测试进程不会同时挑中同一个端口。
 * 持有进程已退出的锁视为过期，可回收。
 */
function acquirePortLease(port, depth = 0) {
  try {
    mkdirSync(LEASE_DIR, { recursive: true });
    const file = join(LEASE_DIR, `${port}.lock`);
    try {
      const fd = openSync(file, 'wx');
      try { writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } finally { closeSync(fd); }
      leasedPorts.add(port);
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') return false;
      let holder = null;
      try { holder = JSON.parse(readFileSync(file, 'utf8')); } catch { /* 空/损坏锁 */ }
      const stale = !holder || !isPidAlive(holder.pid)
        || (existsSync(file) && Date.now() - statSync(file).mtimeMs > 10 * 60 * 1000);
      if (!stale || depth >= 2) return false;
      try { unlinkSync(file); } catch { /* 竞争清理 */ }
      return acquirePortLease(port, depth + 1);
    }
  } catch { return false; }
}

// 进程退出时释放本进程持有的锁；被强杀留下的死锁由下次 acquirePortLease 回收。
process.once('exit', () => {
  for (const port of [...leasedPorts]) {
    try { unlinkSync(join(LEASE_DIR, `${port}.lock`)); } catch { /* ignore */ }
  }
});

// 模块加载时做一次轻量清理，避免多次并行跑测试后死进程锁越积越多。
try {
  for (const name of readdirSync(LEASE_DIR)) {
    if (!name.endsWith('.lock')) continue;
    const file = join(LEASE_DIR, name);
    try {
      const holder = JSON.parse(readFileSync(file, 'utf8'));
      if (!isPidAlive(holder?.pid)) unlinkSync(file);
    } catch { /* 忽略无法解析的锁 */ }
  }
} catch { /* 锁目录尚不存在 */ }

/**
 * 探一个端口能否 bind（在 127.0.0.1 上）。
 *
 * @param {number} port
 * @returns {Promise<boolean>}
 */
export function isPortFree(port) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => {
      srv.close(() => resolve(true));
    });
    srv.listen(port, '127.0.0.1');
  });
}

/**
 * 子进程输出里是否报了端口不可用。
 *
 * 用来区分"换个端口就能好"（EADDRINUSE / Windows 的保留端口段 EACCES）与
 * "换端口也没用"（配置写错、依赖缺失）—— 只有前者值得重试。
 *
 * `EACCES` 也算：Windows 的 Hyper-V / WinNAT 会**保留**一段段端口，绑定时报
 * 权限错误而不是"已被占用"（实测发版门禁里撞过 13181）。我们的范围不在
 * 1024 以下，所以这里遇到 EACCES 只可能是保留段或安全软件拦截，换一个就好。
 *
 * @param {string} output 子进程的 stdout + stderr
 */
export function isPortInUseError(output) {
  return /EADDRINUSE|EACCES|address already in use|permission denied/i.test(String(output || ''));
}

/**
 * 起桥的统一重试包装：撞端口就换一个再来。
 *
 * ## 为什么需要它
 *
 * `pickBridgePort()` 只是"挑一个大概率空闲的端口"，**不保证真的空闲** ——
 * 并行跑多个测试文件时，别的用例的打桩上游（`listen(0)`）随时可能占掉它。
 *
 * 每个测试文件各写一份重试循环的问题是：**总会漏**。实测（v1.24.9 的发版门禁，
 * ubuntu-latest）`persist-all.test.mjs` 就漏了，一次撞车直接把 job 判红：
 *
 *   Error: listen EADDRINUSE: address already in use 127.0.0.1:24052
 *     not ok 374 - 桥退出再启动：用量、模型勾选、账号别名、触顶记录都不丢
 *
 * 所以收进这里，调用方只关心"给我一个 port，我怎么起桥"。
 *
 * ## 用法
 *
 * ```js
 * const { port, child } = await withBridgePortRetry(async (port) => {
 *   const child = spawn(process.execPath, [BRIDGE], {
 *     env: { ...process.env, WORKBUDDY_PORT: String(port) },
 *     stdio: ['ignore', 'pipe', 'pipe'],
 *   });
 *   let out = '';
 *   child.stdout.on('data', (c) => { out += c; });
 *   child.stderr.on('data', (c) => { out += c; });
 *   const ready = await waitForHealth(port, { signal: AbortSignal.timeout(20000) });
 *   if (!ready) {
 *     child.kill('SIGKILL');
 *     // 抛出时带上输出，重试判据靠它
 *     throw new Error(`桥没起来（端口 ${port}）：\n${out.slice(-1500)}`);
 *   }
 *   return child;
 * });
 * ```
 *
 * @template T
 * @param {(port: number) => Promise<T>} attempt 用给定端口起桥；失败要 throw，
 *   且错误信息里带上子进程输出（重试判据依赖输出里的 EADDRINUSE）。
 * @param {object} [opts]
 * @param {number} [opts.retries] 最多试几次（默认 5）。
 * @param {(err: Error, port: number, index: number) => void} [opts.onRetry]
 *   每次准备重试时回调（便于打日志）。
 * @returns {Promise<T & { port: number }>} attempt 的返回值，额外带上最终用的 port
 */
export async function withBridgePortRetry(attempt, { retries = 5, onRetry } = {}) {
  const tried = new Set();
  let lastError = null;
  for (let i = 0; i < retries; i += 1) {
    const port = await reserveBridgePort({ exclude: tried, tries: 8 });
    tried.add(port);
    try {
      const result = await attempt(port);
      /* 调用方可能返回对象也可能返回子进程本身，统一挂上 port 方便断言 */
      if (result && typeof result === 'object' && !Array.isArray(result)) {
        return Object.assign(result, { port });
      }
      return { value: result, port };
    } catch (err) {
      lastError = err;
      /* 只有"端口问题"才值得重试；配置写错之类换端口也没用，直接抛 */
      if (!isPortInUseError(String((err && err.message) || err))) throw err;
      if (onRetry) onRetry(err, port, i + 1);
    }
  }
  throw lastError || new Error('起桥失败（端口重试用尽）');
}
