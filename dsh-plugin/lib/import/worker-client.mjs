/**
 * 扫描解析 worker 的主线程客户端（单例、按需启动、可取消、可降级）。
 *
 * 设计要点：
 *   - 与 DSH 自带包相同的方式加载 worker：`new Worker(fileURLToPath(new URL('./parse-worker.mjs', import.meta.url)))`，
 *     `execArgv: []` 避免继承宿主启动参数；插件装在真实目录（或 vendor 副本）均可用。
 *   - 单例复用：无在途请求时 `unref()`，不阻止 CLI/测试进程退出；有请求时 `ref()`。
 *   - 每个请求可带 `AbortSignal`：中止时立即拒绝并丢弃迟到响应。
 *   - worker 启动失败 / 运行期 error / 非预期退出：拒绝在途请求并记录 `disabledReason`，
 *     本次及后续扫描走进程内异步回退（`scan.mjs` 负责），不会每个文件反复拉起失败 worker；
 *     `resetScanWorker()` 可清空禁用状态（测试或恢复时）。
 *   - `setScanWorkerFactory()` 仅用于测试注入（模拟启动失败）。
 */
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';

const WORKER_FILE = fileURLToPath(new URL('./parse-worker.mjs', import.meta.url));

let worker = null;
let nextId = 1;
const pending = new Map();
let spawnCount = 0;
let jobsDone = 0;
let disabledReason = '';
let factoryOverride = null;

function abortError(signal) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  const error = new Error('扫描已取消');
  error.name = 'AbortError';
  return error;
}

function defaultWorkerFactory() {
  return new Worker(WORKER_FILE, { execArgv: [] });
}

function rejectAllPending(error) {
  for (const [id, entry] of [...pending]) {
    pending.delete(id);
    entry.cleanup();
    entry.reject(error);
  }
}

function markWorkerUnavailable(reason, cause) {
  const error = new Error(reason, cause ? { cause } : undefined);
  disabledReason = reason;
  rejectAllPending(error);
  return error;
}

function ensureWorker() {
  if (disabledReason) throw new Error(disabledReason);
  if (worker) return worker;
  let created;
  try {
    created = (factoryOverride || defaultWorkerFactory)();
  } catch (error) {
    const message = `扫描 worker 不可用：${String(error?.message || error)}`;
    disabledReason = message;
    throw new Error(message, { cause: error });
  }
  spawnCount += 1;
  worker = created;
  created.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const entry = pending.get(msg.id);
    if (!entry) return;
    pending.delete(msg.id);
    entry.cleanup();
    if (pending.size === 0) {
      try { created.unref(); } catch { /* 已退出 */ }
    }
    if (msg.ok) {
      jobsDone += 1;
      entry.resolve(msg.result ?? null);
    } else {
      entry.reject(new Error(String(msg.error || '扫描 worker 返回错误')));
    }
  });
  created.on('error', (error) => {
    if (worker === created) worker = null;
    markWorkerUnavailable(`扫描 worker 运行失败：${String(error?.message || error)}`, error);
    try { created.unref(); } catch { /* 已退出 */ }
  });
  created.on('exit', (code) => {
    if (created.__terminated) return;
    if (worker === created) worker = null;
    const reason = code === 0
      ? '扫描 worker 已退出'
      : `扫描 worker 异常退出（code ${code}）`;
    markWorkerUnavailable(reason);
  });
  /* 空闲不阻止进程退出；有在途请求时在 callWorker 里 ref()。 */
  created.unref();
  return created;
}

function callWorker(job, payload, signal) {
  if (signal?.aborted) return Promise.reject(abortError(signal));
  let target;
  try {
    target = ensureWorker();
  } catch (error) {
    return Promise.reject(error);
  }
  const id = nextId;
  nextId += 1;
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      if (!pending.has(id)) return;
      pending.delete(id);
      entry.cleanup();
      if (pending.size === 0) {
        try { target.unref(); } catch { /* 已退出 */ }
      }
      reject(abortError(signal));
    };
    const entry = {
      resolve,
      reject,
      cleanup: () => {
        if (signal) signal.removeEventListener('abort', onAbort);
      },
    };
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    pending.set(id, entry);
    try {
      target.ref();
      target.postMessage({ id, job, payload });
    } catch (error) {
      pending.delete(id);
      entry.cleanup();
      if (pending.size === 0) {
        try { target.unref(); } catch { /* 已退出 */ }
      }
      reject(error);
    }
  });
}

/**
 * 让 worker 解析单个会话文件并返回摘要。
 *
 * @param {string} kind workbuddy | qoder | codex
 * @param {string} file 会话源文件路径
 * @param {AbortSignal} [signal]
 * @returns {Promise<{title: string, cwd: string, count: number}|null>}
 */
export async function parseSummaryInWorker(kind, file, signal) {
  const result = await callWorker('parse-summary', { kind, file }, signal);
  return result && typeof result === 'object' ? (result.summary ?? null) : null;
}

/** 测试/诊断：worker 状态快照。 */
export function getScanWorkerStatus() {
  return {
    alive: Boolean(worker),
    spawned: spawnCount,
    jobsDone,
    pending: pending.size,
    disabledReason,
  };
}

/**
 * 测试注入：替换 worker 工厂（传 null 恢复默认）。
 * 仅用于模拟「worker 无法启动」；调用方需在之后 `resetScanWorker()`。
 */
export function setScanWorkerFactory(factory) {
  factoryOverride = typeof factory === 'function' ? factory : null;
}

/** 终止当前 worker、拒绝在途请求并清空禁用状态/计数/测试注入（测试与恢复用）。 */
export async function resetScanWorker() {
  const old = worker;
  worker = null;
  disabledReason = '';
  spawnCount = 0;
  jobsDone = 0;
  factoryOverride = null;
  const error = new Error('扫描 worker 已重置');
  error.name = 'AbortError';
  rejectAllPending(error);
  if (old) {
    old.__terminated = true;
    try { await old.terminate(); } catch { /* 已退出 */ }
  }
}
