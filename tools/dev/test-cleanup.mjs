/**
 * 测试进程/临时目录收尾工具（Windows 并行跑测试时句柄释放慢、端口易撞的公共收敛点）。
 *
 * - `stopChild`：先挂 exit 监听再杀；Windows 用 `taskkill /PID /T /F` 连带进程树并等退出；
 * - `removeDir`：对 EPERM/EBUSY/ENOTEMPTY 做有上限重试，避免把清理竞态伪装成用例失败；
 * - `readFileStable`：Windows 上文件刚创建时可能短暂 EBUSY，重试到可读；
 * - `cleanInheritedBridgeEnv`：起桥测试默认清掉宿主 WORKBUDDY_/CODEBUDDY_/DSH_ 与代理/TLS 注入。
 */
import { spawn } from 'node:child_process';
import { readFileSync, rmSync } from 'node:fs';

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const isDead = (child) => !child || child.exitCode !== null || child.signalCode !== null;

/**
 * 停掉子进程并等它真正退出（尽力杀死进程树）。
 * @param {import('node:child_process').ChildProcess} child
 * @param {{timeoutMs?: number}} [opts]
 */
export async function stopChild(child, { timeoutMs = 5000 } = {}) {
  if (isDead(child)) return;
  const exited = new Promise((resolve) => { child.once('exit', resolve); });
  try {
    if (process.platform === 'win32' && child.pid) {
      await new Promise((resolve) => {
        let settled = false;
        const done = () => { if (!settled) { settled = true; resolve(); } };
        try {
          const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            stdio: 'ignore', windowsHide: true,
          });
          killer.once('error', done);
          killer.once('exit', done);
          setTimeout(done, 3000).unref?.();
        } catch { done(); }
      });
    } else {
      child.kill('SIGTERM');
    }
  } catch { /* 已退出 */ }
  await Promise.race([exited, sleep(timeoutMs)]);
  if (!isDead(child)) {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    await Promise.race([exited, sleep(1500)]);
  }
}

/**
 * 删除目录：Windows 上刚退出的子进程/安全软件可能短暂占着目录句柄，重试到成功。
 * @param {string} dir
 * @param {{attempts?: number, delayMs?: number, quiet?: boolean}} [opts]
 */
export async function removeDir(dir, { attempts = 50, delayMs = 100, quiet = false } = {}) {
  if (!dir) return;
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; } catch (err) {
      lastError = err;
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(err?.code)) break;
      await sleep(delayMs);
    }
  }
  if (quiet) return;
  throw lastError;
}

/** 读刚写入的文件：短暂 EBUSY 时重试。 */
export async function readFileStable(file, { attempts = 50, delayMs = 50 } = {}) {
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
    try { return readFileSync(file, 'utf8'); } catch (err) {
      lastError = err;
      if (!['EBUSY', 'EACCES', 'EPERM', 'ENOENT'].includes(err?.code)) break;
      await sleep(delayMs);
    }
  }
  throw lastError;
}

/** 清掉宿主可能注入的 WORKBUDDY_/CODEBUDDY_/DSH_ 与代理/TLS/NODE_OPTIONS，测试自行显式设置。 */
export function cleanInheritedBridgeEnv(env = process.env) {
  const out = { ...env };
  for (const key of Object.keys(out)) {
    if (/^(WORKBUDDY_|CODEBUDDY_|DSH_)/u.test(key)) delete out[key];
    if (['NODE_OPTIONS', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS',
      'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'SSL_CERT_FILE', 'SSL_CERT_DIR'].includes(key)) {
      delete out[key];
    }
  }
  return out;
}
