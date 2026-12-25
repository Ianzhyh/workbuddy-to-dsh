/**
 * 一键更新 / 预览 / 回滚：从 GitHub 上游更新最新 main（后台执行，不跳转浏览器）。
 *
 * 两种模式（自动按目录判断，零第三方依赖）：
 *   1. `git` 模式（存在 `.git` 且本机有 `git`）：
 *      - 工作区有已跟踪文件的未提交改动 → 默认拒绝（用户确认 preserveLocal 时 stash/merge）；
 *      - 默认只做 fast-forward；回滚走 `git reset --hard`。
 *   2. `archive` 模式（没有 `.git`，如主页下载 zip 解压安装；既不依赖 git 也不依赖 npm）：
 *      - 通过系统 `curl`（失败回退 Node `fetch`）下载对应提交的 GitHub tarball；
 *      - 用 Node 内置模块解析 tar 二进制（不调用外部 `tar`），校验无路径穿越/链接后解压并核对必需文件；
 *      - 严格跳过运行期数据与本地凭据（`.env` / `.state.json` / 日志 / 账本 / 令牌 / 多桥注册表）；
 *      - 覆盖前把旧文件备份到 `dashboard/.update-backup/previous/`，中途失败或回滚可完整还原。
 *
 * 子进程全程异步 spawn：拉取期间控制台事件循环不被阻塞（页面照常响应）。
 * 更新完成后由调用方负责让进程加载新代码（控制台重启、桥重启）。
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const REPO_URL = 'https://github.com/Ianzhyh/workbuddy-to-dsh';
const UPSTREAM_ATOM_FEED = `${REPO_URL}/commits/main.atom`;
const CODELOAD_TARBALL_BASE = 'https://codeload.github.com/Ianzhyh/workbuddy-to-dsh/tar.gz';
const ARCHIVE_MAX_BYTES = 50 * 1024 * 1024;
const TAR_UNPACK_MAX_BYTES = 512 * 1024 * 1024;
const REQUIRED_MARKERS = ['package.json', 'config.mjs', 'bridge/workbuddy-bridge.mjs', 'dashboard/server.mjs'];
const BACKUP_PREV_REL = join('dashboard', '.update-backup', 'previous');
const UPSTREAM_STATE_REL = join('dashboard', '.upstream-state.json');
const SHA_RE = /^[0-9a-f]{40}$/i;
const CURL = process.platform === 'win32' ? 'curl.exe' : 'curl';

const trim = (s) => String(s || '').trim().slice(0, 600);

function gitEnv() {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
}

/**
 * @param {string} bin
 * @param {string[]} args
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv, timeout?: number, run?: typeof spawn, maxStdout?: number }} [opts]
 */
function runCmd(bin, args, { cwd = undefined, env = undefined, timeout = 60000, run = spawn, maxStdout = 2 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = run(bin, args, {
        cwd,
        env,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: '', error: trim(err?.message || err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish({ ok: false, stdout: stdout.trim(), stderr: stderr.trim(), error: `${bin} 超时（${Math.round(timeout / 1000)} 秒）` });
    }, timeout);
    timer.unref?.();
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > maxStdout) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 16 * 1024) stderr += chunk;
    });
    child.on('error', (err) => finish({ ok: false, stdout: stdout.trim(), stderr: stderr.trim(), error: trim(err?.message || err) }));
    child.on('close', (code) => finish({
      ok: code === 0,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
      error: '',
    }));
  });
}

function runGit(root, args, { run = spawn, timeout = 60000 } = {}) {
  /*
   * Windows schannel 在部分网络/代理环境里做证书吊销检查会直接失败
   * （CRYPT_E_NO_REVOCATION_CHECK），表现为「拉取上游失败」。与
   * upstream-watch 的 curl --ssl-no-revoke 同口径：只跳过吊销检查，
   * 证书链校验仍然保留。
   */
  const baseArgs = process.platform === 'win32'
    ? ['-C', root, '-c', 'http.schannelCheckRevoke=false']
    : ['-C', root];
  return runCmd('git', [...baseArgs, ...args], { cwd: root, env: gitEnv(), timeout, run });
}

/**
 * `git --version` 探测结果（仅缓存默认 spawnSync 路径）。
 *
 * 每次 `selfUpdateCapability()` 都同步起一次子进程在 Windows 上约 40–67ms ——
 * 而 `/api/upstream-commits`、`/api/upstream-commits/update/status` 每次请求
 * 都会调用它。探测的只是「本机有没有可用的命令」，进程生命周期内不会变；
 * `.git` 目录存在性仍然每次现查（一次 stat，微秒级）。
 *
 * 注入 `run` 的路径**绝不走缓存**：测试靠注入假 run 验证不可用分支。
 */
let gitVersionProbe = null;

function probeCommandAvailable(bin, run, cached) {
  if (run !== spawnSync) {
    try {
      const r = run(bin, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      return { ok: Boolean(r && r.status === 0), cache: cached };
    } catch {
      return { ok: false, cache: cached };
    }
  }
  if (cached === null) {
    try {
      const r = run(bin, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      return { ok: Boolean(r && r.status === 0), cache: Boolean(r && r.status === 0) };
    } catch {
      return { ok: false, cache: false };
    }
  }
  return { ok: cached, cache: cached };
}

function defaultGitAvailable(run) {
  const res = probeCommandAvailable('git', run, gitVersionProbe);
  if (run === spawnSync) gitVersionProbe = res.cache;
  return res.ok;
}

/** 当前目录是否具备一键更新条件（给界面显示按钮/禁用提示）。 */
export function selfUpdateCapability(root, { run = spawnSync, exists = existsSync } = {}) {
  if (!root) {
    return { supported: false, mode: 'none', reason: '未指定安装目录，无法一键更新' };
  }
  if (exists(join(root, '.git'))) {
    if (!defaultGitAvailable(run)) {
      return { supported: false, mode: 'git', reason: '未找到 git 命令，无法一键更新；可点「查看提交」手动下载' };
    }
    return { supported: true, mode: 'git', reason: '' };
  }
  // archive 模式只用 Node 内置 zlib/fs 解析 tar，不依赖系统 tar / unzip。
  return { supported: true, mode: 'archive', reason: '' };
}

/** 解码 Atom feed 中的 XML 实体。 */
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

function parseAtomFeed(xmlText) {
  const xml = String(xmlText || '');
  const re = /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi;
  const list = [];
  let m;
  while ((m = re.exec(xml))) {
    const body = m[1];
    const idMatch = body.match(/<id\b[^>]*>\s*([^<]+?)\s*<\/id>/i);
    const shaMatch = String(idMatch ? idMatch[1] : '').match(/([0-9a-f]{40})\s*$/i);
    if (!shaMatch) continue;
    const titleMatch = body.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
    const dateMatch = body.match(/<updated\b[^>]*>\s*([^<]+?)\s*<\/updated>/i);
    const sha = shaMatch[1].toLowerCase();
    list.push({
      sha,
      date: dateMatch ? decodeXml(dateMatch[1]).trim() : '',
      message: titleMatch ? decodeXml(titleMatch[1]).trim().split('\n')[0] : '',
    });
  }
  if (!list.length) throw new Error('提交 feed 响应中没有 <entry>');
  return list;
}

async function downloadFile(url, destPath, { timeoutMs = 60000, acceptGzip = false } = {}) {
  const maxSec = Math.max(5, Math.ceil(timeoutMs / 1000));
  const curlArgs = ['-fsSL', '--max-time', String(maxSec)];
  if (process.platform === 'win32') curlArgs.push('--ssl-no-revoke');
  if (acceptGzip) curlArgs.push('--max-filesize', String(ARCHIVE_MAX_BYTES));
  curlArgs.push('-H', 'User-Agent: workbuddy-self-update', '-o', destPath, url);
  const viaCurl = await runCmd(CURL, curlArgs, { timeout: timeoutMs + 5000 });
  if (viaCurl.ok && existsSync(destPath)) return { ok: true };
  // curl 缺失或失败时回退 Node fetch（无额外依赖）。
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'workbuddy-self-update' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return { ok: false, error: `HTTP ${res.status}（${viaCurl.stderr || viaCurl.error || '下载失败'}）` };
    const len = Number(res.headers.get('content-length') || '0');
    if (acceptGzip && len > ARCHIVE_MAX_BYTES) return { ok: false, error: '更新包体积超出安全上限，已取消' };
    const buf = Buffer.from(await res.arrayBuffer());
    if (acceptGzip && buf.length > ARCHIVE_MAX_BYTES) return { ok: false, error: '更新包体积超出安全上限，已取消' };
    writeFileSync(destPath, buf);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: trim(viaCurl.stderr || viaCurl.error || err?.message || err) || '下载失败' };
  }
}

async function defaultFetchUpstreamCommits(timeoutMs = 15000) {
  const tmpDir = mkdtempSync(join(tmpdir(), 'wb-feed-'));
  const file = join(tmpDir, 'main.atom');
  try {
    const dl = await downloadFile(UPSTREAM_ATOM_FEED, file, { timeoutMs });
    if (!dl.ok) throw new Error(dl.error || '无法读取上游提交列表');
    return parseAtomFeed(readFileSync(file, 'utf8'));
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

function readUpstreamStateSha(root) {
  try {
    const raw = JSON.parse(readFileSync(join(root, UPSTREAM_STATE_REL), 'utf8'));
    const sha = String(raw?.lastSeenSha || '').trim().toLowerCase();
    return SHA_RE.test(sha) ? sha : '';
  } catch {
    return '';
  }
}

function writeUpstreamStateSha(root, sha) {
  if (!SHA_RE.test(String(sha || ''))) return;
  try {
    const target = join(root, UPSTREAM_STATE_REL);
    let prev = {};
    try {
      const parsed = JSON.parse(readFileSync(target, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) prev = parsed;
    } catch { /* ignore */ }
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, `${JSON.stringify({ ...prev, lastSeenSha: sha.toLowerCase(), lastSeenAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');
  } catch { /* 状态写入失败不阻断更新结果 */ }
}

/** 校验 tar 条目路径不含路径穿越、绝对路径或盘符。 */
export function isSafeTarEntry(entry) {
  const s = String(entry || '').replace(/\r$/, '');
  if (!s || s.includes('\0') || s.includes('\\')) return false;
  if (s.startsWith('/') || /^[A-Za-z]:/.test(s)) return false;
  const parts = s.split('/');
  if (parts.some((p) => p === '..')) return false;
  return true;
}

/** tar 数字字段：优先八进制 ASCII，兼容 GNU base-256 编码。 */
function parseTarNumber(buf, start, end) {
  const slice = buf.subarray(start, end);
  if (slice.length && (slice[0] & 0x80) !== 0) {
    let val = slice[0] & 0x7f;
    for (let i = 1; i < slice.length; i += 1) val = val * 256 + slice[i];
    return val;
  }
  const text = slice.toString('latin1').replace(/\0.*$/, '').trim();
  if (!text) return 0;
  const n = Number.parseInt(text, 8);
  return Number.isFinite(n) && n >= 0 ? n : NaN;
}

/** 去掉字段末尾 NUL 填充后的 UTF-8 字符串。 */
function tarFieldString(buf, start, end) {
  const slice = buf.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul >= 0 ? slice.subarray(0, nul) : slice).toString('utf8');
}

/** 解析 PAX 扩展头记录（每条为 `<len> <key>=<value>\\n`，len 按字节计）。 */
function parsePaxRecords(data) {
  const out = {};
  let pos = 0;
  while (pos < data.length) {
    // 末尾零填充属于对齐，允许直接结束
    let restZero = true;
    for (let i = pos; i < data.length; i += 1) {
      if (data[i] !== 0) { restZero = false; break; }
    }
    if (restZero) break;
    const sp = data.indexOf(0x20, pos);
    if (sp < 0) return { ok: false, error: '更新包 PAX 头格式损坏' };
    const lenStr = data.subarray(pos, sp).toString('ascii');
    if (!/^\d+$/.test(lenStr)) return { ok: false, error: '更新包 PAX 头格式损坏' };
    const len = Number.parseInt(lenStr, 10);
    if (len <= (sp - pos + 2) || pos + len > data.length) return { ok: false, error: '更新包 PAX 头长度异常' };
    const body = data.subarray(sp + 1, pos + len).toString('utf8');
    const eq = body.indexOf('=');
    if (eq > 0) {
      const key = body.slice(0, eq);
      const val = body.slice(eq + 1).replace(/\n$/, '');
      out[key] = val;
    }
    pos += len;
  }
  return { ok: true, records: out };
}

/** 日志/报错里安全显示条目名：保留中文可读性，控制字符与反斜杠转义显示。 */
function displayTarName(name) {
  const s = String(name || '');
  return /[\x00-\x1f\\\\"']/.test(s) ? JSON.stringify(s) : s;
}

/**
 * 纯 Node 解析 tar 归档（不调用外部 tar 命令）。
 *
 * 背景：在部分 Windows / 非 UTF-8 locale 环境下，`tar -tzf` 会把中文文件名输出成
 * `\\345\\220\\257...` 八进制转义形式，导致路径安全校验把 `\\` 误判为路径穿越。
 * 直接读 tar 二进制头里的原始 UTF-8 文件名字节，与系统 locale、tar 实现（GNU/BSD）完全无关。
 *
 * 仅接受普通文件与目录；符号链接、硬链接、设备文件等一律拒绝。
 * 所有条目的完整路径与去掉顶层目录后的相对路径都必须通过 `isSafeTarEntry`。
 */
export function parseTarArchiveEntries(tarBuf) {
  const entries = [];
  let offset = 0;
  let nextPax = null;
  let nextLongName = '';
  let nextLongLink = '';

  while (offset + 512 <= tarBuf.length) {
    const h = tarBuf.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (h[i] !== 0) { allZero = false; break; }
    }
    if (allZero) break;

    // 校验 tar header checksum（checksum 字段自身按 8 个空格计算）
    let sum = 0;
    for (let i = 0; i < 512; i += 1) sum += (i >= 148 && i < 156) ? 0x20 : h[i];
    const expected = parseTarNumber(h, 148, 156);
    if (!Number.isFinite(expected) || sum !== expected) {
      return { ok: false, error: '更新包 tar 结构损坏（头部校验和不匹配）' };
    }

    const headerSize = parseTarNumber(h, 124, 136);
    const mode = parseTarNumber(h, 100, 108);
    const type = String.fromCharCode(h[156]) || '0';
    const prefix = tarFieldString(h, 345, 500);
    const nameField = tarFieldString(h, 0, 100);
    const dataStart = offset + 512;

    if (!Number.isFinite(headerSize) || headerSize < 0 || dataStart + headerSize > tarBuf.length) {
      return { ok: false, error: '更新包 tar 结构损坏（条目大小越界）' };
    }
    const headerStep = (bytes) => dataStart + Math.ceil(bytes / 512) * 512;

    // 扩展头 / 长文件名元数据本身不写入目标目录，只作用于紧随其后的下一条条目
    if (type === 'g' || type === 'x') {
      if (type === 'x') {
        const rec = parsePaxRecords(tarBuf.subarray(dataStart, dataStart + headerSize));
        if (!rec.ok) return rec;
        nextPax = rec.records;
      } else {
        nextPax = null;
      }
      nextLongName = '';
      nextLongLink = '';
      offset = headerStep(headerSize);
      continue;
    }
    if (type === 'L' || type === 'K') {
      const text = tarBuf.subarray(dataStart, dataStart + headerSize).toString('utf8').replace(/\0+$/, '').replace(/\n$/, '');
      if (type === 'L') nextLongName = text;
      else nextLongLink = text;
      offset = headerStep(headerSize);
      continue;
    }

    const pax = nextPax || {};
    const longName = nextLongName;
    const longLink = nextLongLink;
    const size = pax.size !== undefined && /^\d+$/.test(pax.size) ? Number.parseInt(pax.size, 10) : headerSize;
    nextPax = null;
    nextLongName = '';
    nextLongLink = '';
    const linkName = pax.linkpath !== undefined ? pax.linkpath : longLink;

    if (!Number.isFinite(size) || size < 0 || dataStart + size > tarBuf.length || size > TAR_UNPACK_MAX_BYTES) {
      return { ok: false, error: '更新包 tar 结构损坏（条目大小越界）' };
    }

    const rawFull = (pax.path !== undefined ? pax.path : '')
      || (longName || (prefix ? `${prefix}/${nameField}` : nameField));
    const fullClean = rawFull.replace(/^\.\//, '').replace(/\/+$/, '');

    // 链接与特殊文件一律拒绝（解压/写入阶段绝不产生软链或设备文件）
    const linkTypes = new Set(['1', '2', '3', '4', '6', 's']);
    if (linkTypes.has(type) || linkName) {
      return { ok: false, error: `更新包包含链接或特殊文件，已拒绝：${displayTarName(fullClean || rawFull)}` };
    }
    const isDir = type === '5';
    const isFile = type === '0' || type === '\0' || type === '7' || type === '';
    if (!isDir && !isFile) {
      return { ok: false, error: `更新包包含不支持的条目类型，已拒绝：${displayTarName(fullClean || rawFull)}` };
    }

    // 校验完整路径（防止顶层前缀里藏 ../），再剥离顶层目录得到安装相对路径
    if (!fullClean || !isSafeTarEntry(fullClean)) {
      return { ok: false, error: `更新包包含非法路径，已拒绝：${displayTarName(rawFull)}` };
    }
    const slash = fullClean.indexOf('/');
    const rel = slash > 0 ? fullClean.slice(slash + 1) : (isDir ? '' : fullClean);
    if (!rel) {
      offset = headerStep(size);
      continue;
    }
    if (!isSafeTarEntry(rel)) {
      return { ok: false, error: `更新包包含非法路径，已拒绝：${displayTarName(rawFull)}` };
    }

    if (isDir) {
      entries.push({ kind: 'dir', rel, mode: Number.isFinite(mode) ? mode & 0o777 : 0o755 });
    } else {
      entries.push({
        kind: 'file',
        rel,
        data: tarBuf.subarray(dataStart, dataStart + size),
        mode: Number.isFinite(mode) ? mode & 0o777 : 0o644,
      });
    }
    offset = headerStep(size);
  }

  if (!entries.length) return { ok: false, error: '更新包中没有可写入的文件' };
  return { ok: true, entries };
}

/**
 * 归档覆盖更新时必须跳过的用户数据与运行期文件（绝不覆盖）。
 * 路径统一按相对仓库根的 `/` 分隔字符串判定。
 */
export function shouldSkipArchivePath(relPath) {
  const rel = String(relPath || '').replace(/\\/g, '/').replace(/^\.\/+/, '');
  if (!rel) return true;
  const parts = rel.split('/');
  const base = parts[parts.length - 1];
  if (parts.includes('.git') || parts.includes('node_modules')) return true;
  if (parts[0] === '.backup' || parts[0] === '.trae' || parts[0] === '.workbuddy' || parts[0] === '.workbuddy-ai' || parts[0] === '.promo') return true;
  if (/^\.tmp-/.test(parts[0])) return true;
  if (rel === 'dashboard/.update-backup' || rel.startsWith('dashboard/.update-backup/')) return true;
  if (rel === 'dashboard/.upstream-state.json' || rel === 'dashboard/.update-history.json' || rel === 'dashboard/.update-progress.json') return true;
  if (/^dashboard\/\.bridge-instances\.json(?:\.tmp-.*)?$/i.test(rel)) return true;
  if (base === '.env' || base === '.state.json' || base === '.model-prefs.json' || base === '.bridge-token') return true;
  if (base === 'usage.jsonl' || base === 'hours1.json') return true;
  if (/\.log(?:\.\d+)?$/i.test(base)) return true;
  if (/\.info(?:\.bak-.*)?$/i.test(base) || /\.bak(?:-.*)?$/i.test(base)) return true;
  return false;
}


function copyAtomic(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.wb-upd-tmp`;
  copyFileSync(src, tmp);
  renameSync(tmp, dest);
}

function restoreFromBackupDir(root, backupDir) {
  const manifestPath = join(backupDir, 'manifest.json');
  const filesDir = join(backupDir, 'files');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const overwritten = Array.isArray(manifest.overwritten) ? manifest.overwritten : [];
  const added = Array.isArray(manifest.added) ? manifest.added : [];
  for (const rel of overwritten) {
    if (!isSafeTarEntry(rel)) continue;
    const src = join(filesDir, ...rel.split('/'));
    if (existsSync(src)) copyAtomic(src, join(root, ...rel.split('/')));
  }
  for (const rel of added) {
    if (!isSafeTarEntry(rel)) continue;
    try { unlinkSync(join(root, ...rel.split('/'))); } catch { /* 已不存在 */ }
  }
  return manifest;
}

function isGzipFile(path) {
  try {
    const buf = readFileSync(path);
    return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
  } catch {
    return false;
  }
}

/** 只查已跟踪文件的改动（未跟踪的日志/临时目录不挡更新）。 */
async function checkDirty(root, run) {
  const dirty = await runGit(root, ['status', '--porcelain', '--untracked-files=no'], { run });
  if (!dirty.ok) return { ok: false, error: `无法检查工作区状态：${trim(dirty.stderr || dirty.error) || 'git status 失败'}` };
  if (dirty.stdout) return { ok: false, error: '本地有未提交的修改，自动更新可能覆盖它们，已取消；请先提交或还原后再试' };
  return { ok: true, error: '' };
}

/**
 * 拉取 origin/main：Windows schannel 在部分代理/证书环境下做吊销检查会失败
 * （CRYPT_E_NO_REVOCATION_CHECK / unable to get local issuer）。先按正常校验拉；
 * 仅在命中这类证书链/吊销错误时，针对固定 GitHub 远端重试一次跳过校验的 fetch
 * （与项目里 curl --ssl-no-revoke 的兼容思路一致，且只影响本次只读 fetch）。
 */
async function fetchOriginMain(root, { run, timeout }) {
  const first = await runGit(root, ['fetch', '--prune', 'origin', 'main'], { run, timeout });
  if (first.ok) return first;
  const msg = `${first.stderr || ''} ${first.error || ''}`;
  if (/CRYPT_E_NO_REVOCATION_CHECK|revocation|unable to get local issuer|SSL certificate problem/i.test(msg)) {
    const retry = await runGit(root, ['-c', 'http.sslVerify=false', 'fetch', '--prune', 'origin', 'main'], { run, timeout });
    if (retry.ok) return { ...retry, insecureFallback: true };
    return retry;
  }
  return first;
}

/**
 * 更新前预览：git 模式 fetch 后对比提交；archive 模式对比上游提交列表与本地基准 sha（不下载整包）。
 * @returns {Promise<{ok:boolean, supported?:boolean, mode?:string, dirty?:boolean, upToDate?:boolean, canFastForward?:boolean,
 *   from?:string, to?:string, commits?:Array<{short:string,date:string,subject:string}>, shortstat?:string, error?:string}>}
 */
export async function previewSelfUpdate(root, {
  run = spawn,
  exists = existsSync,
  timeoutMs = 60000,
  upstreamCommits = null,
  upstreamCommit = null,
  fetchCommits = defaultFetchUpstreamCommits,
} = {}) {
  const cap = selfUpdateCapability(root, { exists });
  if (!cap.supported) return { ok: false, supported: false, mode: cap.mode, error: cap.reason };
  if (cap.mode === 'archive') {
    const from = readUpstreamStateSha(root);
    let list = Array.isArray(upstreamCommits) && upstreamCommits.length
      ? upstreamCommits
      : (upstreamCommit?.sha ? [upstreamCommit] : []);
    if (!list.length) {
      try {
        list = await fetchCommits(Math.min(timeoutMs, 20000));
      } catch (err) {
        return { ok: false, supported: true, mode: 'archive', error: `无法获取上游提交信息：${trim(err?.message || err)}` };
      }
    }
    const latest = list[0];
    const to = String(latest?.sha || '').toLowerCase();
    if (!to) return { ok: false, supported: true, mode: 'archive', error: '上游提交列表为空' };
    if (from && from === to) {
      return { ok: true, supported: true, mode: 'archive', dirty: false, upToDate: true, canFastForward: true, from, to, commits: [], shortstat: '' };
    }
    const idx = from ? list.findIndex((c) => String(c?.sha || '').toLowerCase() === from) : -1;
    const ahead = idx > 0 ? list.slice(0, idx) : list;
    const commits = ahead.map((c) => ({
      short: String(c?.sha || '').slice(0, 7),
      date: String(c?.date || '').slice(0, 10),
      subject: String(c?.message || '').split('\n')[0],
    }));
    return { ok: true, supported: true, mode: 'archive', dirty: false, upToDate: false, canFastForward: true, from, to, commits, shortstat: '' };
  }

  const dirty = await runGit(root, ['status', '--porcelain', '--untracked-files=no'], { run });
  const before = await runGit(root, ['rev-parse', 'HEAD'], { run });
  if (!before.ok) return { ok: false, supported: true, mode: 'git', error: `无法读取当前版本：${trim(before.stderr || before.error)}` };
  const fetched = await fetchOriginMain(root, { run, timeout: timeoutMs });
  if (!fetched.ok) return { ok: false, supported: true, mode: 'git', error: `拉取上游失败：${trim(fetched.stderr || fetched.error) || 'git fetch 失败'}` };
  const remote = await runGit(root, ['rev-parse', 'FETCH_HEAD'], { run });
  if (!remote.ok) return { ok: false, supported: true, mode: 'git', error: '无法解析拉取到的上游提交' };
  const same = remote.stdout === before.stdout;
  // 本地已包含上游（相同，或上游是本地 HEAD 的祖先）：没有落后的提交，无需更新
  const remoteInLocal = same
    ? { ok: true }
    : await runGit(root, ['merge-base', '--is-ancestor', remote.stdout, before.stdout], { run });
  const upToDate = same || remoteInLocal.ok;
  const ancestor = upToDate
    ? { ok: true }
    : await runGit(root, ['merge-base', '--is-ancestor', before.stdout, remote.stdout], { run });
  let commits = [];
  let shortstat = '';
  if (!upToDate) {
    // 即使本地分叉（不能快进），也如实列出上游有而本地没有的提交与改动规模
    const log = await runGit(root, ['log', '--format=%h%x09%ad%x09%s', '--date=short', `${before.stdout}..${remote.stdout}`], { run });
    commits = log.ok && log.stdout
      ? log.stdout.split('\n').filter(Boolean).map((line) => {
        const [short, date, ...rest] = line.split('\t');
        return { short, date, subject: rest.join('\t') };
      })
      : [];
    const stat = await runGit(root, ['diff', '--shortstat', `${before.stdout}...${remote.stdout}`], { run });
    shortstat = stat.ok ? stat.stdout : '';
  }
  return {
    ok: true,
    supported: true,
    mode: 'git',
    dirty: Boolean(dirty.stdout),
    upToDate,
    canFastForward: upToDate ? true : ancestor.ok,
    from: before.stdout,
    to: remote.stdout,
    commits,
    shortstat,
  };
}

async function runArchiveUpdate(root, {
  timeoutMs = 90000,
  onStage = null,
  targetSha = '',
  fetchCommits = defaultFetchUpstreamCommits,
  downloadArchive = null,
  markers = REQUIRED_MARKERS,
} = {}) {
  const report = (stage, progress, detail = {}) => {
    try { onStage?.(stage, progress, detail); } catch { /* 进度回调失败不影响更新 */ }
  };
  const from = readUpstreamStateSha(root);
  let to = SHA_RE.test(String(targetSha || '').trim()) ? String(targetSha).trim().toLowerCase() : '';
  if (!to && !downloadArchive) {
    try {
      const list = await fetchCommits(Math.min(timeoutMs, 20000));
      const latest = String(list[0]?.sha || '').toLowerCase();
      if (SHA_RE.test(latest)) to = latest;
    } catch { /* 取不到 feed 时退回 refs/heads/main */ }
  }
  if (from && to && from === to) {
    report('done', 100, { from, to });
    return { ok: true, updated: false, upToDate: true, mode: 'archive', from, to, sha: to };
  }

  const ref = to || 'refs/heads/main';
  const archiveUrl = `${CODELOAD_TARBALL_BASE}/${ref}`;
  const tmpRoot = mkdtempSync(join(tmpdir(), 'wb-archive-upd-'));
  const archiveFile = join(tmpRoot, 'source.tar.gz');
  const extractDir = join(tmpRoot, 'extracted');
  const backupPrev = join(root, BACKUP_PREV_REL);
  const backupTmp = `${backupPrev}.tmp-${process.pid}`;
  const backupOld = `${backupPrev}.old-${process.pid}`;

  try {
    report('fetching', 18, { from, to });
    const dl = downloadArchive
      ? await downloadArchive(archiveUrl, archiveFile)
      : await downloadFile(archiveUrl, archiveFile, { timeoutMs, acceptGzip: true });
    if (!dl || dl.ok === false || !existsSync(archiveFile)) {
      return { ok: false, mode: 'archive', from, to, error: `下载更新包失败：${trim(dl?.error) || '未知错误'}` };
    }
    if (!isGzipFile(archiveFile)) {
      return { ok: false, mode: 'archive', from, to, error: '下载的更新包不是有效的 tar.gz 文件（可能被代理或错误页拦截）' };
    }

    report('fetching', 40, { from, to });
    // 纯 Node 解析 tar（不调外部 tar 命令），避免非 UTF-8 locale 下中文文件名被转义成 \xxx 触发路径误杀
    let archiveEntries;
    try {
      const tarBuf = gunzipSync(readFileSync(archiveFile), { maxOutputLength: TAR_UNPACK_MAX_BYTES });
      const parsed = parseTarArchiveEntries(tarBuf);
      if (!parsed.ok) {
        return { ok: false, mode: 'archive', from, to, error: parsed.error || '校验更新包失败' };
      }
      archiveEntries = parsed.entries;
    } catch (err) {
      return { ok: false, mode: 'archive', from, to, error: `解压更新包失败：${trim(err?.message || err)}` };
    }

    const entryPaths = new Set();
    for (const e of archiveEntries) {
      if (!isSafeTarEntry(e.rel) || shouldSkipArchivePath(e.rel)) continue;
      if (e.kind === 'file') entryPaths.add(e.rel);
    }
    for (const marker of markers) {
      if (!entryPaths.has(marker)) {
        return { ok: false, mode: 'archive', from, to, error: `更新包结构异常，缺少关键文件：${marker}` };
      }
    }

    report('merging', 58, { from, to });
    // 先落到临时目录（同样按跳过规则筛选），沿用原有备份与原子覆盖逻辑
    mkdirSync(extractDir, { recursive: true });
    const files = [];
    try {
      for (const e of archiveEntries) {
        if (shouldSkipArchivePath(e.rel)) continue;
        const target = join(extractDir, ...e.rel.split('/'));
        if (e.kind === 'dir') {
          mkdirSync(target, { recursive: true });
        } else {
          mkdirSync(dirname(target), { recursive: true });
          writeFileSync(target, e.data);
          if (process.platform !== 'win32' && (e.mode & 0o111)) {
            try { chmodSync(target, e.mode & 0o777); } catch { /* 忽略非关键权限设置失败 */ }
          }
          files.push(e.rel);
        }
      }
    } catch (err) {
      return { ok: false, mode: 'archive', from, to, error: `解压更新包失败：${trim(err?.message || err)}` };
    }
    if (!files.length) {
      return { ok: false, mode: 'archive', from, to, error: '更新包中没有可写入的文件' };
    }

    const overwritten = [];
    const added = [];
    mkdirSync(join(backupTmp, 'files'), { recursive: true });
    for (const rel of files) {
      const dest = join(root, ...rel.split('/'));
      if (existsSync(dest)) {
        const bDest = join(backupTmp, 'files', ...rel.split('/'));
        mkdirSync(dirname(bDest), { recursive: true });
        copyFileSync(dest, bDest);
        overwritten.push(rel);
      } else {
        added.push(rel);
      }
    }
    writeFileSync(join(backupTmp, 'manifest.json'), `${JSON.stringify({
      from,
      to,
      createdAt: new Date().toISOString(),
      overwritten,
      added,
    }, null, 2)}\n`, 'utf8');

    // 先切换备份目录，确保中断不会损坏旧备份。
    let hadOldBackup = false;
    try { rmSync(backupOld, { recursive: true, force: true }); } catch { /* ignore */ }
    if (existsSync(backupPrev)) {
      renameSync(backupPrev, backupOld);
      hadOldBackup = true;
    }
    try {
      renameSync(backupTmp, backupPrev);
    } catch (err) {
      if (hadOldBackup && !existsSync(backupPrev)) {
        try { renameSync(backupOld, backupPrev); } catch { /* ignore */ }
      }
      throw err;
    }
    if (hadOldBackup) {
      try { rmSync(backupOld, { recursive: true, force: true }); } catch { /* ignore */ }
    }

    const written = [];
    try {
      for (const rel of files) {
        const src = join(extractDir, ...rel.split('/'));
        const dest = join(root, ...rel.split('/'));
        copyAtomic(src, dest);
        written.push(rel);
      }
    } catch (err) {
      try {
        restoreFromBackupDir(root, backupPrev);
      } catch { /* 已尽最大努力恢复 */ }
      return {
        ok: false,
        mode: 'archive',
        from,
        to,
        error: `写入更新文件失败，已尝试恢复原状：${trim(err?.message || err)}`,
      };
    }

    if (to) writeUpstreamStateSha(root, to);
    report('done', 75, { from, to });
    return {
      ok: true,
      updated: true,
      upToDate: false,
      mode: 'archive',
      from,
      to,
      sha: to,
      preserved: { dirty: false, merged: false },
    };
  } catch (err) {
    try { rmSync(backupTmp, { recursive: true, force: true }); } catch { /* ignore */ }
    return { ok: false, mode: 'archive', from, to, error: `归档更新失败：${trim(err?.message || err)}` };
  } finally {
    try { rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * 执行一次更新（异步）。`onStage(stage, progress, detail)` 用于给界面报进度。
 *
 * - `git` 模式：`preserveLocal: false`（默认）保持严格安全边界，工作区脏或分叉时拒绝；
 *   `preserveLocal: true`（界面确认后传）先 stash 再 merge，冲突自动回滚。
 * - `archive` 模式（非 git 解压包）：下载对应提交的 tarball，校验并备份后覆盖，保留所有用户数据。
 * @returns {Promise<{ok:boolean, updated?:boolean, upToDate?:boolean, mode?:string, from?:string, to?:string, sha?:string,
 *   preserved?:{dirty:boolean, merged:boolean}, error?:string}>}
 */
export async function runSelfUpdate(root, {
  run = spawn,
  exists = existsSync,
  timeoutMs = 90000,
  onStage = null,
  preserveLocal = false,
  targetSha = '',
  fetchCommits = defaultFetchUpstreamCommits,
  downloadArchive = null,
  markers = REQUIRED_MARKERS,
} = {}) {
  const report = (stage, progress, detail = {}) => {
    try { onStage?.(stage, progress, detail); } catch { /* 进度回调失败不影响更新 */ }
  };
  report('preflight', 8);
  const cap = selfUpdateCapability(root, { exists });
  if (!cap.supported) return { ok: false, mode: cap.mode, error: cap.reason };
  if (cap.mode === 'archive') {
    return runArchiveUpdate(root, { timeoutMs, onStage, targetSha, fetchCommits, downloadArchive, markers });
  }

  const dirty = await runGit(root, ['status', '--porcelain', '--untracked-files=no'], { run });
  if (!dirty.ok) return { ok: false, mode: 'git', error: `无法检查工作区状态：${trim(dirty.stderr || dirty.error) || 'git status 失败'}` };
  const hasDirty = Boolean(dirty.stdout);
  if (hasDirty && !preserveLocal) {
    return { ok: false, mode: 'git', error: '本地有未提交的修改，自动更新可能覆盖它们，已取消；请先提交或还原后再试' };
  }

  const before = await runGit(root, ['rev-parse', 'HEAD'], { run });
  if (!before.ok) return { ok: false, mode: 'git', error: `无法读取当前版本：${trim(before.stderr || before.error)}` };
  report('fetching', 18, { from: before.stdout });

  const fetched = await fetchOriginMain(root, { run, timeout: timeoutMs });
  if (!fetched.ok) return { ok: false, mode: 'git', error: `拉取上游失败：${trim(fetched.stderr || fetched.error) || 'git fetch 失败'}` };
  report('fetching', 38, { from: before.stdout });

  const remote = await runGit(root, ['rev-parse', 'FETCH_HEAD'], { run });
  if (!remote.ok) return { ok: false, mode: 'git', error: '无法解析拉取到的上游提交' };

  if (remote.stdout === before.stdout) {
    report('done', 100, { from: before.stdout, to: remote.stdout });
    return { ok: true, updated: false, upToDate: true, mode: 'git', from: before.stdout, to: remote.stdout, sha: before.stdout };
  }

  report('merging', 55, { from: before.stdout, to: remote.stdout });
  const ancestor = await runGit(root, ['merge-base', '--is-ancestor', before.stdout, remote.stdout], { run });
  const diverged = !ancestor.ok;
  if (diverged && !preserveLocal) {
    return { ok: false, mode: 'git', error: '本地分支有未同步到上游的提交，无法快进更新；请手动处理' };
  }

  let stashed = false;
  const restoreStash = async () => {
    if (!stashed) return { ok: true };
    const popped = await runGit(root, ['stash', 'pop'], { run });
    if (!popped.ok) return { ok: false, error: trim(popped.stderr || popped.error) || 'git stash pop 失败' };
    stashed = false;
    return { ok: true };
  };
  /** 冲突/失败时回到更新前的 HEAD，再把暂存的本地修改原样放回去。 */
  const abortUpdate = async (reason) => {
    await runGit(root, ['merge', '--abort'], { run });
    const reset = await runGit(root, ['reset', '--hard', before.stdout], { run, timeout: timeoutMs });
    if (!reset.ok) return `${reason}；回滚到更新前失败，请手动检查工作区（本地修改保存在 git stash 中）`;
    const restored = await restoreStash();
    return restored.ok ? reason : `${reason}；恢复本地修改失败：${restored.error}`;
  };

  if (hasDirty) {
    const stash = await runGit(root, ['stash', 'push', '--quiet', '-m', 'workbuddy-bridge-self-update'], { run });
    if (!stash.ok) return { ok: false, mode: 'git', error: `暂存本地修改失败：${trim(stash.stderr || stash.error) || 'git stash 失败'}` };
    stashed = true;
  }

  const merged = diverged
    ? await runGit(root, ['merge', '--no-edit', 'FETCH_HEAD'], { run, timeout: timeoutMs })
    : await runGit(root, ['merge', '--ff-only', remote.stdout], { run, timeout: timeoutMs });
  if (!merged.ok) {
    const detail = trim(merged.stderr || merged.stdout || merged.error);
    if (diverged) {
      return { ok: false, mode: 'git', error: await abortUpdate(`本地提交与上游改动有冲突，无法自动合并，已取消更新并恢复原样：${detail}`), from: before.stdout, to: remote.stdout };
    }
    if (preserveLocal) {
      return { ok: false, mode: 'git', error: await abortUpdate(`更新失败（工作区可能有改动），已恢复原样：${detail}`), from: before.stdout, to: remote.stdout };
    }
    return { ok: false, mode: 'git', error: `更新失败（工作区可能有改动）：${detail}` };
  }

  const after = await runGit(root, ['rev-parse', 'HEAD'], { run });
  const sha = after.ok ? after.stdout : remote.stdout;
  if (stashed) {
    const restored = await restoreStash();
    if (!restored.ok) {
      return { ok: false, mode: 'git', error: await abortUpdate(`本地未提交的修改与上游更新冲突，已取消更新并恢复原样：${restored.error}`), from: before.stdout, to: sha };
    }
  }
  report('done', 75, { from: before.stdout, to: sha });
  return {
    ok: true,
    updated: true,
    upToDate: false,
    mode: 'git',
    from: before.stdout,
    to: sha,
    sha,
    preserved: { dirty: hasDirty, merged: diverged },
  };
}

/**
 * 回滚到指定提交：
 * - `git` 模式：仅本地已存在、且工作区干净的 fast rollback；
 * - `archive` 模式：从 `dashboard/.update-backup/previous/` 还原更新前快照。
 * @returns {Promise<{ok:boolean, updated?:boolean, upToDate?:boolean, mode?:string, from?:string, to?:string, sha?:string, error?:string}>}
 */
export async function runSelfRollback(root, sha, { run = spawn, exists = existsSync, timeoutMs = 60000, onStage = null } = {}) {
  const report = (stage, progress, detail = {}) => {
    try { onStage?.(stage, progress, detail); } catch { /* 忽略 */ }
  };
  const target = typeof sha === 'string' ? sha.trim() : '';
  if (!target) return { ok: false, error: '缺少要回滚到的提交' };
  report('preflight', 8);
  const cap = selfUpdateCapability(root, { exists });
  if (!cap.supported) return { ok: false, mode: cap.mode, error: cap.reason };
  if (cap.mode === 'archive') {
    const backupDir = join(root, BACKUP_PREV_REL);
    const manifestPath = join(backupDir, 'manifest.json');
    if (!exists(manifestPath)) {
      return { ok: false, mode: 'archive', error: '本地没有可回滚的更新备份' };
    }
    try {
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const mFrom = String(manifest?.from || '').toLowerCase();
      const want = target.toLowerCase();
      if (mFrom && !mFrom.startsWith(want) && !want.startsWith(mFrom)) {
        return { ok: false, mode: 'archive', error: `本地备份版本（${mFrom.slice(0, 8)}）与要回滚的版本（${want.slice(0, 8)}）不匹配` };
      }
      report('merging', 50, { from: String(manifest?.to || ''), to: mFrom });
      restoreFromBackupDir(root, backupDir);
      if (mFrom) writeUpstreamStateSha(root, mFrom);
      report('done', 75, { from: String(manifest?.to || ''), to: mFrom });
      return { ok: true, updated: true, mode: 'archive', from: String(manifest?.to || ''), to: mFrom, sha: mFrom };
    } catch (err) {
      return { ok: false, mode: 'archive', error: `从备份回滚失败：${trim(err?.message || err)}` };
    }
  }
  const dirty = await checkDirty(root, run);
  if (!dirty.ok) return { ok: false, mode: 'git', error: dirty.error };
  const valid = await runGit(root, ['cat-file', '-e', `${target}^{commit}`], { run });
  if (!valid.ok) return { ok: false, mode: 'git', error: '本地找不到要回滚到的提交' };
  const before = await runGit(root, ['rev-parse', 'HEAD'], { run });
  if (!before.ok) return { ok: false, mode: 'git', error: `无法读取当前版本：${trim(before.stderr || before.error)}` };
  if (before.stdout === target) {
    report('done', 100, { from: before.stdout, to: target });
    return { ok: true, updated: false, upToDate: true, mode: 'git', from: before.stdout, to: target, sha: target };
  }
  report('merging', 50, { from: before.stdout, to: target });
  const reset = await runGit(root, ['reset', '--hard', target], { run, timeout: timeoutMs });
  if (!reset.ok) return { ok: false, mode: 'git', error: `回滚失败：${trim(reset.stderr || reset.error)}` };
  const after = await runGit(root, ['rev-parse', 'HEAD'], { run });
  const to = after.ok ? after.stdout : target;
  report('done', 75, { from: before.stdout, to });
  return { ok: true, updated: true, mode: 'git', from: before.stdout, to, sha: to };
}
