/**
 * 验证**已发布**的插件包。
 *
 *   node tools/dev/verify-release.mjs             # 验 package.json 版本对应的 tag
 *   node tools/dev/verify-release.mjs v1.4.0      # 指定 tag
 *   node tools/dev/verify-release.mjs --refresh   # 忽略本地缓存，重新下载
 *
 * ## 为什么需要它
 *
 * `npm run release:check` 里的 `verify:standalone` 验的是**本地**的
 * `dsh-plugin/` + `vendor/`；用户真正下载到的是 GitHub Release 上的那个 tgz。
 * 两者之间还隔着「`npm pack` 到底打进去了什么」这一层 ——
 * 少打包一个文件、或者 `vendor/` 快照不对，**本地门禁一个都不会红**。
 *
 * 所以这里做三件事：
 *   1. 把发布产物下下来，与本地打包产物**逐字节比对**（能对上的话，
 *      「门禁验过的」与「用户下载到的」就是同一份东西）；
 *   2. 读 tar 头列出包内文件，核对关键文件在不在（不落盘，也不依赖 tar 命令）；
 *   3. 把包内几个关键文件**取出内容**与仓库当前版本逐字节比对
 *      （只比大小会漏掉「同样大小但内容是旧快照」这种情况）。
 *
 * 任何一项不对就非零退出，可以接进门禁。
 *
 * ## 本机环境注意事项（都踩过）
 *
 * - **GitHub 直连不稳定**（常 `UND_ERR_CONNECT_TIMEOUT`），所以下载结果缓存在
 *   `.tmp-research/release/` 下，重跑不必再下。要强制重下加 `--refresh`。
 * - **TLS**：这台机器上有中间证书，Node 的 fetch 会报
 *   `UNABLE_TO_VERIFY_LEAF_SIGNATURE`。用合并 CA 跑：
 *   `NODE_EXTRA_CA_CERTS=E:/tmp/combined-ca.pem node tools/dev/verify-release.mjs`
 *   （与 `git push` 用的是同一个 `combined-ca.pem`，见项目记忆）。
 *   不用 `curl`：它的 schannel 后端会报 `CRYPT_E_NO_REVOCATION_CHECK`。
 * - 不用 `tar` 命令：Windows 的 bsdtar 解这个包会 `Error is not recoverable`。
 */
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { parseChecksumFile } from '../../dsh-plugin/lib/release-update.mjs';
import { decideMissingSidecar } from './release-policy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const CACHE = join(ROOT, '.tmp-research', 'release');

/*
 * 读 JSON 时**去掉 BOM**。
 *
 * Windows 上 PowerShell 5 的 `Set-Content -Encoding UTF8` 会写入 UTF-8 BOM，
 * 而 `JSON.parse` 遇到 BOM 直接抛 Unexpected token（实测踩过：
 * 一次版本号改写就把这个脚本弄崩了）。这里统一兜住，不依赖写文件的工具行为。
 */
function readJson(path) {
  const text = readFileSync(path, 'utf8').replace(/^\uFEFF/, '');
  return JSON.parse(text);
}

const pkg = readJson(join(ROOT, 'package.json'));
const repoUrl = (pkg.repository && pkg.repository.url) || '';
const m = /github\.com[/:]([^/]+)\/([^/.]+)/.exec(repoUrl);
if (!m) throw new Error(`package.json 里没有可解析的 repository.url：${repoUrl}`);
const [, OWNER, REPO] = m;

const args = process.argv.slice(2);
const refresh = args.includes('--refresh');
const tag = args.find((a) => !a.startsWith('--')) || `v${pkg.version}`;
const version = tag.replace(/^v/, '');
const asset = `dsh-plugin-workbuddy-${version}.tgz`;
const url = `https://github.com/${OWNER}/${REPO}/releases/download/${tag}/${asset}`;

let failures = 0;
const ok = (s) => console.log('✓ ' + s);
const bad = (s) => { console.error('✗ ' + s); failures += 1; };

/**
 * 下载发布产物：先直连，失败再退回 `gh release download`。
 *
 * 为什么要兜底：这台机器上 GitHub 直连**时好时坏**（`UND_ERR_CONNECT_TIMEOUT`，
 * 对 185.199.x.x 那组地址），而 `gh` 走的是另一条路、稳定可用
 * （`gh release create` 每次都成）。只留直连的话，这个工具会因为网络而随机失败。
 */
async function download(directUrl, dest, { owner, repo, tag: tg, asset: name }) {
  let directStatus = 0;
  try {
    const res = await fetch(directUrl, { redirect: 'follow', signal: AbortSignal.timeout(60_000) });
    directStatus = res.status;
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    console.log(`· 直连失败（${err.message}），改用 gh release download…`);
  }
  const r = spawnSync('gh', ['release', 'download', tg, '--repo', `${owner}/${repo}`, '--pattern', name, '--dir', CACHE, '--clobber'], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) {
    const stderr = String(r.stderr || '');
    const err = new Error(`直连与 gh 都失败：gh exit=${r.status} ${stderr.slice(0, 200)}`);
    // 明确“该资产不存在”才能走老版本兼容；网络故障/gh 不可用必须失败。
    if (directStatus === 404 || /not found|could not find|no assets match|no asset|不存在/i.test(stderr)) {
      err.notFound = true;
    }
    throw err;
  }
  const viaGh = join(CACHE, name);
  if (!existsSync(viaGh)) throw new Error(`gh 报告成功但没找到文件：${viaGh}`);
  return readFileSync(viaGh);
}

console.log(`目标：${OWNER}/${REPO}  ${tag}  ${asset}\n`);

// ── 0. 发布状态：必须是已发布（不是 draft）、非 prerelease、tag 指向 HEAD ──
/*
 * 这一段是**事后补的，因为踩了两次**：
 *
 *   · v1.24.8 —— `gh release create` 之后只验了 CI 绿、产物哈希对，
 *     没验 `isDraft`。结果 release 躺在 draft 里，**别人根本升级不到**，
 *     而我这边一切"验证通过"。
 *   · v1.24.9 —— 同样的事又发生一次。根因是 **re-tag**：`git push :refs/tags/X`
 *     再重建同名 tag 时，GitHub 会把关联的 release 标记回 draft。
 *
 * 教训：对用户来说「release 存在」和「用户能看到」是两件事。
 * 只验产物哈希完全不够，状态也得验，而且要能接进门禁自动拦住。
 */
function ghJson(argv) {
  const r = spawnSync('gh', argv, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (r.status !== 0) {
    return { error: `gh ${argv.join(' ')} 失败（exit=${r.status}）：${String(r.stderr || '').slice(0, 300)}` };
  }
  try {
    return { data: JSON.parse(r.stdout) };
  } catch (err) {
    return { error: `gh 输出不是 JSON：${String(err.message)}` };
  }
}

{
  const view = ghJson(['release', 'view', tag, '--repo', `${OWNER}/${REPO}`, '--json', 'isDraft,isPrerelease,publishedAt,tagName']);
  if (view.error) {
    bad(`读不到 release ${tag} 的状态 —— ${view.error}`);
  } else {
    const r = view.data;
    if (r.isDraft) {
      bad(
        `release ${tag} 还是 **draft** —— 别人在 Releases 页面看不到、也下载不到。`
        + '修：gh release edit ' + tag + ' --draft=false --latest'
        + '（re-tag 会把 release 打回 draft，删 tag 重建后必须重跑这一步）',
      );
    } else {
      ok(`release ${tag} 已发布（publishedAt ${r.publishedAt}）`);
    }
    if (r.isPrerelease) {
      bad(`release ${tag} 被标成 prerelease —— 不会出现在 Latest，也不会被 `+ '`/releases/latest` 命中');
    }
  }
}

// ── 1. 取发布产物（带本地缓存）──────────────────────────────────────────
mkdirSync(CACHE, { recursive: true });
const cached = join(CACHE, `${tag}-${asset}`);
let pub;
if (!refresh && existsSync(cached)) {
  pub = readFileSync(cached);
  console.log(`（复用缓存 ${cached}）`);
} else {
  pub = await download(url, cached, { owner: OWNER, repo: REPO, tag, asset });
  writeFileSync(cached, pub);
}
const sha = (b) => createHash('sha256').update(b).digest('hex');
console.log(`发布产物：${pub.length} 字节  sha256 ${sha(pub)}\n`);

// ── 2. 与本地打包产物逐字节比对 ─────────────────────────────────────────
const localPath = join(ROOT, 'dsh-plugin', asset);
if (!existsSync(localPath)) {
  // 「没打包所以跳过」是假绿：这样发布物到底是不是门禁验过的那份，没人知道。
  bad(`本地没有 ${asset} —— 先跑 npm run pack:plugin，再验证；不能跳过`);
} else if (pub.equals(readFileSync(localPath))) {
  ok('与本地打包产物逐字节一致 —— 门禁验的就是用户下载到的那份');
} else {
  bad('与本地打包产物**不一致** —— 重新打包并确认已上传');
}

// ── 2b. Release 必须附带 <asset>.sha256，且校验值与产物一致 ──────────────
/*
 * 客户端会优先校验这个 sidecar；新版本发版必须带上，否则用户拿到的包等于没有
 * 完整性校验。但已发布的老资产（<= v1.26.1，校验文件机制上线前）确实没有 sidecar：
 * 明确 404 按老版本兼容仅警告放行；新版本缺少 sidecar 或读取失败都必须报错。
 */
{
  const sidecarName = `${asset}.sha256`;
  const sidecarCache = join(CACHE, `${tag}-${sidecarName}`);
  try {
    let sidecarBuf;
    if (!refresh && existsSync(sidecarCache)) {
      sidecarBuf = readFileSync(sidecarCache);
    } else {
      sidecarBuf = await download(`${url}.sha256`, sidecarCache, {
        owner: OWNER, repo: REPO, tag, asset: sidecarName,
      });
      writeFileSync(sidecarCache, sidecarBuf);
    }
    const expected = parseChecksumFile(sidecarBuf.toString('utf8'));
    if (expected !== sha(pub)) {
      bad(`Release 的 ${sidecarName} 与产物不一致：期望 ${sha(pub)}，sidecar 写的是 ${expected}`);
    } else {
      ok(`Release 附带 ${sidecarName} 且 SHA256 与产物一致`);
    }
  } catch (err) {
    const notFound = err?.notFound === true || err?.status === 404 || /HTTP 404\b/.test(String(err?.message || ''));
    if (notFound) {
      const decision = decideMissingSidecar(version, sidecarName);
      if (decision.allowed) console.warn(`⚠ ${decision.message}`);
      else bad(decision.message);
    } else {
      bad(`无法读取 Release 的 ${sidecarName}（不是明确的“资产不存在”，不能按老版本放行）：${err.message}`);
    }
  }
}

// ── 3. 解 gzip + 读 tar（不落盘，也不依赖 tar 命令）─────────────────────
/** @returns {{name:string,size:number,body:Buffer}[]} */
function readTar(gz) {
  const raw = gunzipSync(gz);
  const out = [];
  let off = 0;
  while (off + 512 <= raw.length) {
    const head = raw.subarray(off, off + 512);
    if (head.every((b) => b === 0)) break;
    const name = head.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const size = parseInt(head.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0;
    const start = off + 512;
    if (name) out.push({ name, size, body: raw.subarray(start, start + size) });
    off = start + Math.ceil(size / 512) * 512;
  }
  return out;
}

let files;
try {
  files = readTar(pub);
} catch (err) {
  bad(`不是合法的 gzip/tar：${err.message}`);
  console.log(`\n✗ 失败 ${failures} 项`);
  process.exit(1);
}
console.log(`包内 ${files.length} 项文件`);

/*
 * 关键文件清单：缺任何一个，用户装上去都是坏的 ——
 * lib/ 是插件本体，vendor/ 是它自带的那份桥与控制台快照（分发给别人时靠它跑）。
 */
const need = [
  'package/package.json',
  'package/README.md',
  'package/lib/index.js',
  'package/lib/client.js',
  'package/lib/routes.mjs',
  'package/vendor/config.mjs',
  'package/vendor/bridge/workbuddy-bridge.mjs',
  'package/vendor/bridge/miora-video.mjs',
  'package/vendor/bridge/miora-image.mjs',
  'package/vendor/bridge/miora-media-core.mjs',
  'package/vendor/bridge/promotions.mjs',
  'package/vendor/dashboard/server.mjs',
  'package/vendor/dashboard/public/index.html',
  'package/vendor/dashboard/public/style.css',
  'package/vendor/lib/dsh.mjs',
  'package/vendor/lib/failover.mjs',
  'package/vendor/lib/log-rotate.mjs',
];
const byName = new Map(files.map((f) => [f.name, f]));
const missing = need.filter((n) => !byName.has(n));
if (missing.length) bad(`关键文件缺失：${missing.join(', ')}`);
else ok(`关键文件齐全（${need.length} 项）`);

/*
 * 包内关键文件必须与仓库当前版本**逐字节一致** —— 防止「改了代码但打的是旧快照」。
 * 只比大小会漏掉同样大小却内容不同的情况。
 */
const mirrors = [
  ['package/package.json', 'dsh-plugin/package.json'],
  ['package/README.md', 'dsh-plugin/README.md'],
  ['package/cordis.patch.yml', 'dsh-plugin/cordis.patch.yml'],
  ['package/lib/client.js', 'dsh-plugin/lib/client.js'],
  ['package/vendor/dashboard/public/index.html', 'dashboard/public/index.html'],
  ['package/vendor/dashboard/public/style.css', 'dashboard/public/style.css'],
  ['package/vendor/config.mjs', 'config.mjs'],
  ['package/vendor/bridge/workbuddy-bridge.mjs', 'bridge/workbuddy-bridge.mjs'],
  ['package/vendor/bridge/miora-video.mjs', 'bridge/miora-video.mjs'],
  ['package/vendor/bridge/miora-image.mjs', 'bridge/miora-image.mjs'],
  ['package/vendor/bridge/miora-media-core.mjs', 'bridge/miora-media-core.mjs'],
  ['package/vendor/bridge/promotions.mjs', 'bridge/promotions.mjs'],
  ['package/vendor/lib/failover.mjs', 'lib/failover.mjs'],
];
/*
 * 逐字节比对，但**容忍行尾符差异**。
 *
 * 为什么必须容忍：npm 打包会把文本文件的 CRLF 归一成 LF，而 Windows 上
 * `core.autocrlf=true` 的检出是 CRLF。两边内容完全相同，只差 `\r`。
 * 不做归一的话，这个检查在 Windows 上**永远红**（实测踩过），而它本来要防的是
 * "打进了旧快照"这种实质差异 —— 行尾符不是那个问题。
 */
function sameContent(a, b) {
  if (a.equals(b)) return true;
  const norm = (buf) => Buffer.from(buf.toString('utf8').replace(/\r\n/g, '\n'), 'utf8');
  return norm(a).equals(norm(b));
}

for (const [inPkg, inRepo] of mirrors) {
  const f = byName.get(inPkg);
  const local = join(ROOT, inRepo);
  if (!f) { bad(`包内缺少 ${inPkg}，无法与仓库比对`); continue; }
  if (!existsSync(local)) { bad(`仓库文件不存在：${inRepo}`); continue; }
  if (sameContent(f.body, readFileSync(local))) ok(`${inPkg} 与仓库一致`);
  else bad(`${inPkg} 与仓库**不一致** —— 可能打进了旧快照，重跑 npm run pack:plugin`);
}

console.log(`\n${failures ? '✗ 失败 ' + failures + ' 项' : '✓ 发布产物验证通过'}`);
process.exit(failures ? 1 : 0);
