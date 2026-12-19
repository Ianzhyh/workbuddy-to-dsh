/**
 * 插件端更新检查：按 GitHub Releases 判断有没有新版本。
 *
 * 为什么插件端看 Release 而不是 main 提交：插件本体通过 dsh 的插件机制安装
 * （市场 / `dsh plugin add` / Release 附带的 tgz），用户视角的「版本」是
 * Release 标签 vX.Y.Z；控制台/托盘看的是源码仓库 main 的最新提交（一键 git
 * 更新）。两者口径不同，各管各的：插件页只比较 Release 版本与当前 package.json
 * 版本，不把 main 上的开发提交当成「插件新版本」。
 *
 * 数据源用 releases.atom（不受 GitHub API 匿名限流、无需 token），与
 * dashboard/upstream-watch.mjs 取 commits.atom 的做法一致；Windows 用
 * curl --ssl-no-revoke 绕开 schannel 吊销检查。
 */
import { spawn } from 'node:child_process';

const RELEASES_FEED = 'https://github.com/Ianzhyh/workbuddy-to-dsh/releases.atom';
const REPO = 'Ianzhyh/workbuddy-to-dsh';
const CACHE_TTL_MS = 10 * 60 * 1000;

const trim = (s) => String(s || '').trim();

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

function stripHtml(html) {
  // Atom 的 content 是 XML 转义后的 HTML；HTML 文本里还可能有自己的实体（&amp;），
  // 所以解码 → 去标签 → 再解码一次。
  const decoded = decodeXml(html);
  const stripped = decoded
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|li|h\d|div)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n');
  return decodeXml(stripped).trim();
}

/** 比较 a.b.c 形式版本（忽略 v 前缀与预发布后缀）；返回 -1 / 0 / 1。 */
export function compareVersions(a, b) {
  const parse = (v) => String(v || '').replace(/^v/i, '').split(/[.\-+]/).slice(0, 3).map((n) => Number.parseInt(n, 10) || 0);
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

/** 解析 releases.atom 的第一条（最新 Release）。 */
export function parseReleaseFeed(xml, { currentVersion = '', maxNotes = 1200 } = {}) {
  const entry = String(xml || '').match(/<entry\b[^>]*>([\s\S]*?)<\/entry>/i);
  if (!entry) throw new Error('Release feed 中没有 <entry>');
  const body = entry[1];
  const titleMatch = body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const tag = decodeXml(titleMatch ? titleMatch[1] : '').trim();
  const version = tag.replace(/^v/i, '').trim();
  const updatedMatch = body.match(/<updated\b[^>]*>\s*([^<]+?)\s*<\/updated>/i);
  const linkMatch = body.match(/<link\b[^>]*rel=["']alternate["'][^>]*href=["']([^"']+)["']/i)
    || body.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*rel=["']alternate["']/i);
  const contentMatch = body.match(/<content\b[^>]*>([\s\S]*?)<\/content>/i);
  const notes = contentMatch ? stripHtml(contentMatch[1]).slice(0, maxNotes) : '';
  const url = linkMatch ? decodeXml(linkMatch[1]) : `${REPO_URL()}/releases/tag/${tag}`;
  const assetName = version ? `dsh-plugin-workbuddy-${version}.tgz` : '';
  const assetUrl = version ? `https://github.com/${REPO}/releases/download/${tag}/${assetName}` : '';
  const checksumUrl = assetUrl ? `${assetUrl}.sha256` : '';
  const hasUpdate = Boolean(version && currentVersion && compareVersions(version, currentVersion) > 0);
  return {
    tag,
    version,
    publishedAt: updatedMatch ? decodeXml(updatedMatch[1]).trim() : '',
    url,
    notes,
    assetName,
    assetUrl,
    checksumUrl,
    hasUpdate,
  };
}

function REPO_URL() {
  return `https://github.com/${REPO}`;
}

/**
 * 解析 Release 校验值文件（sidecar 资产 `<asset>.sha256`）。
 *
 * 兼容三种常见写法：裸 64 位十六进制、`sha256sum` 双列（`<hex>  <file>`）、
 * `sha256:<hex>`；忽略 BOM/空行/大小写。格式不对直接抛错 —— 宁可拒绝更新，
 * 也不能把坏校验值当"没有校验值"放过去。
 */
export function parseChecksumFile(text) {
  const line = String(text || '').replace(/^\uFEFF/, '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
  const body = line.replace(/^sha256:/i, '').trim();
  const m = /^([0-9a-fA-F]{64})(?:\s+\*?\S+)?$/.exec(body);
  if (!m) throw new Error('SHA256 校验值格式无效（应为 64 位十六进制，可带文件名）');
  return m[1].toLowerCase();
}

/**
 * 取 Release 校验值 sidecar。
 *
 * - HTTP 200 → `{ found: true, sha256 }`；
 * - HTTP 404 → `{ found: false }`（旧版本 Release 没发校验值，允许继续但调用方必须提示）；
 * - 其它状态 / 网络失败 / 内容非法 → 抛错（不能确认完整性就不装）。
 */
export function fetchReleaseChecksum(url, { spawnImpl = spawn, timeoutMs = 15000 } = {}) {
  return new Promise((resolvePromise, reject) => {
    const target = String(url || '').trim();
    if (!/^https?:\/\//i.test(target)) {
      reject(new Error('校验值地址无效'));
      return;
    }
    const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
    const args = ['-sS', '-L', '--connect-timeout', '10', '--max-time', String(Math.max(5, Math.ceil(timeoutMs / 1000))), '-w', '\n%{http_code}'];
    if (process.platform === 'win32') args.push('--ssl-no-revoke');
    args.push(target);
    let child;
    try {
      child = spawnImpl(curl, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(new Error(`无法启动 ${curl} 获取校验值：${err?.message || err}`));
      return;
    }
    let out = '';
    let errOut = '';
    let done = false;
    const finish = (fn, value) => { if (done) return; done = true; fn(value); };
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => {
      out += chunk;
      if (out.length > (1 << 17)) { try { child.kill(); } catch { /* ignore */ } }
    });
    child.stderr?.on('data', (chunk) => { if (errOut.length < 4096) errOut += chunk; });
    child.on('error', (err) => finish(reject, new Error(`无法启动 ${curl} 获取校验值：${err?.message || err}`)));
    child.on('close', (code) => {
      if (code !== 0) {
        finish(reject, new Error(`获取校验值失败（${curl} exit ${code}）：${trim(errOut) || '无响应'}`));
        return;
      }
      const cut = out.lastIndexOf('\n');
      const status = Number(cut >= 0 ? out.slice(cut + 1).trim() : out.trim()) || 0;
      const body = cut >= 0 ? out.slice(0, cut) : '';
      if (status === 404) { finish(resolvePromise, { found: false }); return; }
      if (status !== 200) { finish(reject, new Error(`获取校验值失败（HTTP ${status || '未知'}）`)); return; }
      try {
        finish(resolvePromise, { found: true, sha256: parseChecksumFile(body) });
      } catch (err) {
        finish(reject, err);
      }
    });
  });
}

/** 用系统 curl 取 releases.atom（与 upstream-watch 同口径）。 */
export function fetchReleaseFeed({ spawnImpl = spawn, timeoutMs = 20000, attempts = 2 } = {}) {
  const curl = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const runOnce = () => new Promise((resolve, reject) => {
    const args = ['-fsSL', '--max-time', String(Math.max(5, Math.ceil(timeoutMs / 1000)))];
    if (process.platform === 'win32') args.push('--ssl-no-revoke');
    args.push('-H', 'User-Agent: workbuddy-plugin-release-check', RELEASES_FEED);
    let child;
    try {
      child = spawnImpl(curl, args, { windowsHide: true });
    } catch (err) {
      reject(new Error(`无法启动 ${curl}: ${err?.message || err}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > (1 << 20)) { try { child.kill(); } catch { /* ignore */ } }
    });
    child.stderr?.on('data', (chunk) => { if (stderr.length < 4096) stderr += chunk; });
    child.on('error', (err) => reject(new Error(`无法启动 ${curl}: ${err?.message || err}`)));
    child.on('close', (code) => {
      if (code !== 0 || !stdout) {
        reject(new Error(`${curl} exit ${code}: ${trim(stderr) || '无响应'}`));
        return;
      }
      resolve(stdout);
    });
  });
  return (async () => {
    let lastErr;
    for (let i = 0; i < Math.max(1, attempts); i += 1) {
      try { return await runOnce(); } catch (err) {
        lastErr = err;
        if (i < attempts - 1) await new Promise((r) => { setTimeout(r, 500); });
      }
    }
    throw lastErr;
  })();
}

let cache = null;

/** 清空缓存（测试用）。 */
export function resetReleaseCache() {
  cache = null;
}

/**
 * 检查最新 Release 与当前插件版本。
 * @returns {Promise<{ok:boolean, currentVersion:string, latest:object|null, hasUpdate:boolean, checkedAt:string, error:string, cached?:boolean, stale?:boolean}>}
 */
export async function checkReleaseUpdate({
  currentVersion = '',
  force = false,
  fetchFeed = fetchReleaseFeed,
  now = Date.now(),
  cacheTtlMs = CACHE_TTL_MS,
  timeoutMs = 20000,
} = {}) {
  if (!force && cache && cache.currentVersion === currentVersion && now - cache.at < cacheTtlMs) {
    return { ...cache.value, cached: true };
  }
  try {
    const xml = await fetchFeed({ timeoutMs });
    const info = parseReleaseFeed(xml, { currentVersion });
    const value = {
      ok: true,
      currentVersion,
      latest: info,
      hasUpdate: info.hasUpdate,
      checkedAt: new Date(now).toISOString(),
      error: '',
    };
    cache = { at: now, currentVersion, value };
    return value;
  } catch (err) {
    if (cache && cache.currentVersion === currentVersion) {
      return { ...cache.value, stale: true, error: String(err?.message || err) };
    }
    return {
      ok: false,
      currentVersion,
      latest: null,
      hasUpdate: false,
      checkedAt: new Date(now).toISOString(),
      error: String(err?.message || err),
    };
  }
}
