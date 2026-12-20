/**
 * 上游提交监听 —— 控制台启动后异步查一次 GitHub，不阻塞启动。
 *
 * 设计要点：
 * - 只查官方仓库 main 分支的 commit Atom feed（`/commits/main.atom`），
 *   解析一页内的全部提交（sha / 日期 / 说明），按基准 sha 截出新提交列表 ——
 *   该 feed 不受 GitHub API 匿名限流影响，也无需 token；
 * - 基准 sha 存在 `.upstream-state.json`（已在 .gitignore 中忽略），首次运行只记
 *   基准、不弹窗；sha 变化才标记为「有更新」；
 * - 用户点「我已经更新了」后由前端调 POST 把当前 sha 确认为新基准；
 * - 全程 fire-and-forget，失败只写错误到状态里，不影响控制台本身；
 * - 全程异步（child_process.spawn），不阻塞 Node 事件循环；并发调用复用同一个 Promise。
 * - 用系统 curl 取回：Windows 下加 --ssl-no-revoke 绕开 schannel 证书吊销检查
 *   （Node fetch 在部分本机报 UNABLE_TO_VERIFY_LEAF_SIGNATURE）；Linux/macOS 直接用 curl。
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = dirname(HERE);
const STATE_FILE = join(HERE, '.upstream-state.json');
const ATOM_FEED = 'https://github.com/Ianzhyh/workbuddy-to-dsh/commits/main.atom';
const REPO_URL = 'https://github.com/Ianzhyh/workbuddy-to-dsh';
const CURL = process.platform === 'win32' ? 'curl.exe' : 'curl';
const CURL_TIMEOUT_SEC = 12;
const CURL_ATTEMPTS = 2;
const GIT_TIMEOUT_MS = 10_000;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

const DISCLAIMER_ZH = '仅反映仓库变化，不代表本地功能落后——本地版本含自定义修改，且在线网站与仓库独立迭代。';

/** 内存中的检查结果。前端轮询 /api/upstream-commits 读取。 */
const cache = {
  checkedAt: null,
  error: null,
  commit: null,           // 最新提交 { sha, date, message, url }
  commits: [],            // 相对基准的全部新提交（最新在前），供托盘弹窗展示多个提交
  commitsTruncated: false, // feed 只含最近一页；基准不在其中时可能还有更早的新提交
  hasUpdate: false,       // 是否发现新提交且未被用户确认
};

/** 正在进行的检查；`runCheck` 用它把并发的启动检查 / 手动检查合并成一次网络请求。 */
let inflight = null;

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
    return true;
  } catch (err) {
    console.warn(`[upstream-watch] 状态写入失败（不影响运行）：${err.message}`);
    return false;
  }
}

function decodeXml(s) {
  return String(s || '')
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 解析 commits/main.atom 的全部 <entry>，按 feed 顺序（最新在前）取出提交列表。 */
export function parseCommitFeed(stdout) {
  const xml = String(stdout || '');
  const re = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  const list = [];
  let m;
  while ((m = re.exec(xml))) {
    const body = m[1];
    const idMatch = body.match(/<id\b[^>]*>\s*([^<]+?)\s*<\/id>/i);
    const shaMatch = String(idMatch ? idMatch[1] : '').match(/([0-9a-f]{40})\s*$/i);
    if (!shaMatch) continue;
    const titleMatch = body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch = body.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)
      || body.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["']/i);
    const dateMatch = body.match(/<updated\b[^>]*>\s*([^<]+?)\s*<\/updated>/i);
    const sha = shaMatch[1].toLowerCase();
    list.push({
      sha,
      date: dateMatch ? decodeXml(dateMatch[1]).trim() : '',
      message: titleMatch ? decodeXml(titleMatch[1]).trim().split('\n')[0] : '',
      url: linkMatch ? decodeXml(linkMatch[1]) : `${REPO_URL}/commit/${sha}`,
    });
  }
  if (list.length === 0) throw new Error('提交 feed 响应中没有 <entry>');
  return list;
}

/**
 * 从 feed 列表中截出相对基准 sha 的新提交（最新在前）。
 * - 基准在列表中：它之前的条目就是精确的新提交；
 * - 基准不在列表中（领先超过一页/20 条）：所有条目都算新提交并标记 truncated。
 */
export function selectNewCommits(commits, baselineSha) {
  const list = Array.isArray(commits) ? commits : [];
  const base = String(baselineSha || '').toLowerCase();
  if (!base || list.length === 0) return { commits: [], truncated: false };
  const idx = list.findIndex((c) => String(c && c.sha || '').toLowerCase() === base);
  if (idx === 0) return { commits: [], truncated: false };
  if (idx > 0) return { commits: list.slice(0, idx), truncated: false };
  return { commits: list.slice(), truncated: true };
}

function curlExitCode(error) {
  if (Number.isInteger(error?.exitCode)) return error.exitCode;
  const m = String(error?.message || '').match(/curl exit (\d+)/);
  return m ? Number(m[1]) : 0;
}

/** 网络类瞬时错误才重试；证书校验失败/响应内容错不盲目重试。 */
export function isRetryableFetchError(error) {
  const code = curlExitCode(error);
  if ([28, 6, 7, 52, 56].includes(code)) return true;
  return /timed out|timeout|Failed to connect|Could not resolve|Empty reply/i.test(String(error?.message || ''));
}

/**
 * 把底层 curl/git 错误转成面向用户的说明；不把原始 `curl exit 28 ...` 直接甩到弹窗里。
 * 原始错误仍会写到控制台日志，便于排查。
 */
export function formatUpstreamFetchError(error) {
  const raw = String(error?.message || error || '');
  const code = curlExitCode(error);
  if (code === 28 || /timed out|timeout/i.test(raw)) {
    return '检查更新超时：多次尝试仍连不上 GitHub（可能是网络或 GitHub 加速器/代理不稳定），请稍后重试；本地功能不受影响。';
  }
  if (code === 35 || /schannel|ssl|certificate|证书/i.test(raw)) {
    return '检查更新失败：连接 GitHub 的 HTTPS 证书校验未通过（请检查系统时间或代理证书设置）；本地功能不受影响。';
  }
  if (code === 6 || /Could not resolve|resolve host/i.test(raw)) {
    return '检查更新失败：无法解析 github.com（请检查网络、DNS 或代理设置）；本地功能不受影响。';
  }
  if (/无法启动|ENOENT/i.test(raw)) {
    return '检查更新失败：系统缺少 curl，无法联网检查更新；本地功能不受影响。';
  }
  return '检查更新失败：网络或 GitHub 暂时不可用，请稍后重试；本地功能不受影响。';
}

/** 解析 `git ls-remote origin refs/heads/main` 的输出，取 main 的 40 位 sha。 */
export function parseLsRemoteMain(stdout) {
  const m = String(stdout || '').match(/^([0-9a-f]{40})\s+refs\/heads\/main\s*$/im);
  return m ? m[1].toLowerCase() : '';
}

/**
 * 本地 HEAD 是否已经包含某个上游提交（用于修正过期基准：
 * 本地手动拉过/做过提交，但 `.upstream-state.json` 还停在旧 sha 时会误报有新提交）。
 */
export function localContainsCommit(root, sha, { run = spawnSync } = {}) {
  const target = String(sha || '').toLowerCase();
  if (!root || !/^[0-9a-f]{40}$/.test(target)) return false;
  try {
    const r = run('git', ['merge-base', '--is-ancestor', target, 'HEAD'], {
      cwd: root, windowsHide: true, timeout: 5000, stdio: 'ignore',
    });
    return r?.status === 0;
  } catch {
    return false;
  }
}

/** 取官方仓库 main 的 commit Atom feed（无 API 限流、无需凭据），返回提交列表。 */
function fetchFeedViaCurl() {
  return new Promise((resolve, reject) => {
    // 不改动代理环境：用了代理的用户需要它，curl 会读取自己的 http_proxy / https_proxy。
    // 若旧代理环境指向已退出的本地代理，curl 会失败并把 stderr 带出来（不再吞错误）。
    const args = ['-fsSL', '--max-time', String(CURL_TIMEOUT_SEC)];
    if (process.platform === 'win32') args.push('--ssl-no-revoke');
    args.push('-H', 'User-Agent: workbuddy-dashboard-upstream-watch', ATOM_FEED);
    const child = spawn(CURL, args, { windowsHide: true });
    let stdout = '';
    let stderr = '';
    // 显式 utf8 流解码：提交说明可能是中文，按块 Buffer.toString() 会切坏跨块的多字节字符
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > (1 << 20)) child.kill();
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < 8192) stderr += chunk;
    });
    child.on('error', (err) => reject(new Error(`无法启动 ${CURL}: ${err.message}`)));
    child.on('close', (code) => {
      if (code !== 0 || !stdout) {
        const err = new Error(`curl exit ${code}: ${(stderr || '').trim() || '无响应'}`);
        err.exitCode = code;
        reject(err);
        return;
      }
      try {
        resolve(parseCommitFeed(stdout));
      } catch (err) {
        reject(err);
      }
    });
  });
}

/** 兜底：网络/加速器让 curl 取不到 feed 时，用 git 直接问远端 main 的 sha（只需 git 可用）。 */
function fetchMainShaViaGit() {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const child = spawn('git', ['ls-remote', 'origin', 'refs/heads/main'], {
      cwd: ROOT, windowsHide: true,
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* ignore */ }
      const err = new Error('git ls-remote 超时');
      err.exitCode = 28;
      reject(err);
    }, GIT_TIMEOUT_MS);
    timer.unref?.();
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { if (stderr.length < 4096) stderr += chunk; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`无法启动 git: ${err.message}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        const err = new Error(`git ls-remote exit ${code}: ${stderr.trim() || '无响应'}`);
        err.exitCode = code === 128 && /502|timed out|timeout/i.test(stderr) ? 28 : code;
        reject(err);
        return;
      }
      const sha = parseLsRemoteMain(stdout);
      if (!sha) { reject(new Error('git ls-remote 输出里没有 main')); return; }
      resolve(sha);
    });
  });
}

/**
 * 取上游提交：curl 取 Atom feed（失败按瞬时错误重试一次）；仍失败则用 git ls-remote
 * 兜底判断 main 是否有新 sha（此时拿不到提交列表，只保证"有没有更新"可用）。
 */
async function fetchCommits() {
  let curlError = null;
  for (let attempt = 1; attempt <= CURL_ATTEMPTS; attempt += 1) {
    try {
      return await fetchFeedViaCurl();
    } catch (err) {
      curlError = err;
      if (attempt < CURL_ATTEMPTS && isRetryableFetchError(err)) {
        await sleep(250);
        continue;
      }
      break;
    }
  }
  try {
    const sha = await fetchMainShaViaGit();
    return [{
      sha,
      date: '',
      message: '上游 main 有新提交（网络受限，通过 git 检测到最新提交）',
      url: `${REPO_URL}/commit/${sha}`,
    }];
  } catch (gitError) {
    // 优先保留 curl 的原始病因（日志用）；格式化后再给界面
    if (curlError) throw curlError;
    throw gitError;
  }
}

/**
 * 执行一次真实检查：联网取最新提交，与基准比对，更新内存缓存。
 * 启动检查与托盘「检测更新」共用这一套逻辑，避免两处判定漂移。
 */
async function runCheck() {
  if (inflight) return inflight;
  inflight = (async () => {
    try {
      const commits = await fetchCommits();
      const commit = commits[0];
      const state = readState();
      cache.checkedAt = new Date().toISOString();
      cache.commit = commit;
      cache.error = null; // 上次失败、本次成功时清掉旧错误
      // 首次运行：只记基准，不弹窗。之后 sha 变化才算新提交。
      if (!state.lastSeenSha) {
        writeState({ lastSeenSha: commit.sha, lastSeenAt: cache.checkedAt });
        cache.hasUpdate = false;
        cache.commits = [];
        cache.commitsTruncated = false;
        console.log(`[upstream-watch] 已记录上游基准提交 ${commit.sha.slice(0, 8)}（首次运行不提示）`);
      } else if (state.lastSeenSha !== commit.sha) {
        const picked = selectNewCommits(commits, state.lastSeenSha);
        if (picked.commits.length > 0 && localContainsCommit(ROOT, commit.sha)) {
          // 本地 HEAD 已经包含上游最新提交（手动拉过/本地领先但基准过期）：
          // 直接把基准推进到最新，避免托盘/弹窗反复误报“有新提交”。
          writeState({ lastSeenSha: commit.sha, lastSeenAt: cache.checkedAt });
          cache.hasUpdate = false;
          cache.commits = [];
          cache.commitsTruncated = false;
          console.log(`[upstream-watch] 本地已包含上游最新提交 ${commit.sha.slice(0, 8)}，自动推进检测基准`);
        } else {
          cache.hasUpdate = picked.commits.length > 0;
          cache.commits = picked.commits;
          cache.commitsTruncated = picked.truncated;
          console.log(`[upstream-watch] 发现上游新提交 ${picked.commits.length}${picked.truncated ? '+' : ''} 个（最新 ${commit.sha.slice(0, 8)}）`);
        }
      } else {
        cache.hasUpdate = false;
        cache.commits = [];
        cache.commitsTruncated = false;
        console.log(`[upstream-watch] 无新提交（${commit.sha.slice(0, 8)}）`);
      }
    } catch (err) {
      cache.error = formatUpstreamFetchError(err);
      cache.checkedAt = new Date().toISOString();
      // 检查失败静默，绝不影响控制台；日志保留原始错误便于排查
      console.warn(`[upstream-watch] 检查失败（静默）：${err.message}`);
    }
  })();
  try {
    await inflight;
  } finally {
    inflight = null;
  }
}

/** 周期复查间隔：控制台常驻（插件拉起时可能挂一整天），只在启动查一次永远看不到新提交。 */
const WATCH_INTERVAL_MS = 6 * 3_600_000;

/** 启动后调用一次：异步检查，立即返回，不阻塞 server.listen；之后每 6 小时复查一次。 */
export function startUpstreamWatch() {
  setImmediate(() => { void runCheck(); });
  const timer = setInterval(() => { void runCheck(); }, WATCH_INTERVAL_MS);
  timer.unref?.();
}

/**
 * 主动检查（托盘「检测更新」）：立即联网查一次并返回最新状态。
 * 与 startUpstreamWatch 共用 runCheck，结果写入同一份 cache —— 托盘与
 * 网页弹窗看到的是同一份状态，不会出现「托盘说有更新、网页说没有」。
 */
export async function checkUpstreamNow() {
  await runCheck();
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
    commits: cache.hasUpdate ? cache.commits : [],
    commitsTruncated: cache.hasUpdate ? cache.commitsTruncated : false,
    disclaimer: DISCLAIMER_ZH,
  };
}

/**
 * 用户点「我已经更新了」/ 一键更新成功：把指定 sha（缺省用最近检查到的提交）
 * 确认为新基准，此后不再提示。
 */
export function acknowledgeUpstream(shaOverride = '') {
  const sha = typeof shaOverride === 'string' && shaOverride.trim()
    ? shaOverride.trim()
    : (cache.commit?.sha || '');
  if (!sha) return { ok: false, error: '尚无上游提交信息' };
  // 写状态失败不能回 ok：下次启动仍会按旧基准把它当新提交再弹一次，得如实告诉用户
  if (!writeState({ lastSeenSha: sha, lastSeenAt: new Date().toISOString() })) {
    return { ok: false, error: '状态文件写入失败，确认未保存' };
  }
  cache.hasUpdate = false;
  cache.commits = [];
  cache.commitsTruncated = false;
  return { ok: true, sha };
}
