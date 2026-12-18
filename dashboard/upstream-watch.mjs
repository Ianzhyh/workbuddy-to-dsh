/**
 * 上游提交监听 —— 控制台启动后异步查一次 GitHub，不阻塞启动。
 *
 * 设计要点：
 * - 只查 `/commits/main` 一条，拿 sha / 日期 / 提交说明；
 * - 基准 sha 存在 `.upstream-state.json`，首次运行只记基准、不弹窗；
 * - sha 变化才标记为「有更新」，供前端弹窗；用户点「我已经更新了」后
 *   由前端调 POST 把当前 sha 确认为新基准；
 * - 全程 fire-and-forget，失败静默（不影响控制台本身）；
 * - 用 curl.exe --ssl-no-revoke 绕开 Windows schannel 证书吊销检查
 *   （Node fetch 在本机报 UNABLE_TO_VERIFY_LEAF_SIGNATURE）。
 */
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const STATE_FILE = join(HERE, '.upstream-state.json');
const API = 'https://api.github.com/repos/Ianzhyh/workbuddy-to-dsh/commits/main';
const REPO_URL = 'https://github.com/Ianzhyh/workbuddy-to-dsh';

const DISCLAIMER_ZH = '仅反映仓库变化，不代表本地功能落后——本地版本含自定义修改，且在线网站与仓库独立迭代。';

/** 内存中的检查结果。前端轮询 /api/upstream-commits 读取。 */
const cache = {
  checkedAt: null,
  error: null,
  commit: null,      // { sha, date, message, url }
  hasUpdate: false,  // 是否发现新提交且未被用户确认
};

function readState() {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(state) {
  try {
    writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  } catch (err) {
    console.warn(`[upstream-watch] 状态写入失败（不影响运行）：${err.message}`);
  }
}

function parseCommit(stdout) {
  const d = JSON.parse(stdout);
  if (!d.sha || !d.commit) throw new Error('响应缺少 sha/commit 字段');
  return {
    sha: String(d.sha),
    date: d.commit.committer?.date || d.commit.author?.date || '',
    message: String(d.commit.message || '').split('\n')[0],
    url: d.html_url || `${REPO_URL}/commit/${d.sha}`,
  };
}

/**
 * curl 这台机器在本机 Node fetch 下报 UNABLE_TO_VERIFY_LEAF_SIGNATURE，故用 curl.exe。
 * 后台服务由启动器拉起，会继承启动那一刻的代理环境变量；代理进程一旦退出，curl 就
 * 报 exit 5（Could not resolve proxy），检查永久失效。GitHub API 在本机直连实测 200，
 * 所以这里对 curl 子进程显式剥掉代理变量，让检查不再依赖某个会话的临时代理。
 * （只作用于这一个子进程，不改服务进程本身的 env。）
 */
function fetchLatestCommit() {
  const env = { ...process.env };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete env[k];
  }
  const r = spawnSync('curl.exe', [
    '-sSL', '--ssl-no-revoke', '--max-time', '20',
    '-H', 'Accept: application/vnd.github+json',
    '-H', 'User-Agent: workbuddy-dashboard-upstream-watch',
    API,
  ], { encoding: 'utf8', windowsHide: true, maxBuffer: 1 << 20, env });
  if (r.status !== 0 || !r.stdout) throw new Error(`curl exit ${r.status}: ${(r.stderr || '').trim()}`);
  return parseCommit(r.stdout);
}

/**
 * 执行一次真实检查：联网取最新提交，与基准比对，更新内存缓存。
 * 启动检查与托盘「检测更新」共用这一套逻辑，避免两处判定漂移。
 */
function runCheck() {
  try {
    const commit = fetchLatestCommit();
    const state = readState();
    cache.checkedAt = new Date().toISOString();
    cache.commit = commit;
    cache.error = null; // 上次失败、本次成功时清掉旧错误
    // 首次运行：只记基准，不弹窗。之后 sha 变化才算新提交。
    if (!state.lastSeenSha) {
      writeState({ lastSeenSha: commit.sha, lastSeenAt: cache.checkedAt });
      cache.hasUpdate = false;
      console.log(`[upstream-watch] 已记录上游基准提交 ${commit.sha.slice(0, 8)}（首次运行不提示）`);
    } else if (state.lastSeenSha !== commit.sha) {
      cache.hasUpdate = true;
      console.log(`[upstream-watch] 发现上游新提交 ${commit.sha.slice(0, 8)}`);
    } else {
      cache.hasUpdate = false;
      console.log(`[upstream-watch] 无新提交（${commit.sha.slice(0, 8)}）`);
    }
  } catch (err) {
    cache.error = err.message;
    cache.checkedAt = new Date().toISOString();
    // 检查失败静默，绝不影响控制台
    console.warn(`[upstream-watch] 检查失败（静默）：${err.message}`);
  }
}

/** 启动后调用一次：异步检查，立即返回，不阻塞 server.listen。 */
export function startUpstreamWatch() {
  setImmediate(runCheck);
}

/**
 * 主动检查（托盘「检测更新」）：立即联网查一次并返回最新状态。
 * 与 startUpstreamWatch 共用 runCheck，结果写入同一份 cache —— 托盘与
 * 网页弹窗看到的是同一份状态，不会出现「托盘说有更新、网页说没有」。
 */
export function checkUpstreamNow() {
  runCheck();
  return upstreamStatus();
}

/** 供 GET /api/upstream-commits 返回。 */
export function upstreamStatus() {
  return {
    ok: !cache.error,
    hasUpdate: cache.hasUpdate,
    checkedAt: cache.checkedAt,
    error: cache.error,
    commit: cache.commit,
    disclaimer: DISCLAIMER_ZH,
  };
}

/** 用户点「我已经更新了」：把当前 sha 确认为新基准，此后不再提示。 */
export function acknowledgeUpstream() {
  if (!cache.commit) return { ok: false, error: '尚无上游提交信息' };
  writeState({ lastSeenSha: cache.commit.sha, lastSeenAt: new Date().toISOString() });
  cache.hasUpdate = false;
  return { ok: true, sha: cache.commit.sha };
}
