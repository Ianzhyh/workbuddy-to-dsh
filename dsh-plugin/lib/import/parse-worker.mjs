/**
 * 扫描解析 worker 入口（Node worker_threads，ESM）。
 *
 * 只做一件事：收到 `parse-summary` 任务后同步读取会话文件、调用同一份
 * `parseByKind` 解析器并返回摘要 `{title, cwd, count}`。
 *
 * 约束：
 *   - 无状态：扫描缓存只留在主进程（主进程按 mtime+size 管理 LRU），worker 不缓存；
 *   - 单文件解析异常（损坏/非文本等）返回 `{ summary: null }`，与同步路径 catch 后
 *     不列该会话的语义一致，**不**让 worker 退出；
 *   - 只通过 parentPort 通信；被主进程 `unref` 时空闲不阻止进程退出。
 */
import { parentPort } from 'node:worker_threads';
import { parseByKind } from './readers.mjs';

function summarize(kind, file) {
  try {
    const sess = parseByKind(kind, file);
    return { title: sess.title, cwd: sess.cwd, count: sess.msgs.length };
  } catch {
    return null;
  }
}

if (parentPort) {
  parentPort.on('message', (msg) => {
    if (!msg || typeof msg !== 'object') return;
    const { id, job, payload } = msg;
    try {
      if (job === 'parse-summary') {
        const summary = summarize(payload?.kind, payload?.file);
        parentPort.postMessage({ id, ok: true, result: { summary } });
        return;
      }
      parentPort.postMessage({ id, ok: false, error: `unknown job: ${String(job)}` });
    } catch (error) {
      parentPort.postMessage({ id, ok: false, error: String(error?.message || error) });
    }
  });
}
