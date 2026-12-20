/**
 * 发版全链路本地演练（不真发、不碰仓库外运行状态，全程隔离临时目录）：
 *   真实打包 → 生成 sidecar → 起本地 HTTP 模拟 Release 下载 → 校验 → 安装 → 健康检查 → 模拟升级失败自动回滚。
 *
 *   npm run release:drill
 *
 * 任何一步不符合预期都会让退出码非零；所有产物/服务/子进程在结束时清理。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { get as httpGet } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { runPackRelease, assertPackSidecar } from './pack-release.mjs';
import { generateChecksum } from './release-checksum.mjs';
import {
  createPluginUpdater,
  extractPackageEntries,
} from '../../dsh-plugin/lib/plugin-update.mjs';
import { fetchReleaseChecksum } from '../../dsh-plugin/lib/release-update.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PLUGIN_DIR = join(ROOT, 'dsh-plugin');
const pkg = JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8'));
const VERSION = String(pkg.version);
const ASSET_NAME = `${pkg.name}-${VERSION}.tgz`;
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

let failed = 0;
const check = (ok, label, detail = '') => {
  console.log(`${ok ? '✅' : '❌'} ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failed += 1;
};

function tarHeader(name, size, mode = 0o644) {
  const buf = Buffer.alloc(512);
  buf.write(name.slice(0, 100), 0, 'utf8');
  buf.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  buf.write('0000000\0', 108, 'ascii');
  buf.write('0000000\0', 116, 'ascii');
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  buf.write('00000000000\0', 136, 'ascii');
  buf.fill(0x20, 148, 156);
  buf.write('0', 156, 'ascii');
  buf.write('ustar\0', 257, 'ascii');
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (const b of buf) sum += b;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return buf;
}

function makeTgz(entries) {
  const chunks = [];
  for (const e of entries) {
    chunks.push(tarHeader(`package/${e.path}`, e.data.length, (e.mode & 0o777) || 0o644));
    chunks.push(e.data);
    const pad = (512 - (e.data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function writeTree(root, entries) {
  for (const e of entries) {
    const dest = join(root, e.path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, e.data);
  }
}

async function freePort() {
  return new Promise((resolvePort, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolvePort(port));
    });
  });
}

async function fetchHealth(url, headers, timeoutMs = 1500) {
  return new Promise((resolveHealth) => {
    const req = httpGet(url, { headers, timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (d) => { body += d; });
      res.on('end', () => resolveHealth({ status: res.statusCode, body }));
    });
    req.on('timeout', () => { req.destroy(); resolveHealth(null); });
    req.on('error', () => resolveHealth(null));
  });
}

const sandbox = mkdtempSync(join(tmpdir(), 'wb-release-drill-'));
const keep = process.argv.includes('--keep');
const children = [];
let server = null;
let serverUrl = '';
const requests = [];

try {
  console.log('== 发版全链路本地演练（隔离目录）==\n');

  // ── 1/7 真实打包 + 生成 sidecar + 缺 sidecar 门禁
  console.log('[1/7] 真实打包 → 生成 sidecar → 打包门禁');
  const packDir = join(sandbox, 'pack');
  const packed = runPackRelease({
    root: ROOT,
    outDir: packDir,
    syncVendor: false,
    log: (line) => console.log('  ' + line),
  });
  check(packed.filename === ASSET_NAME, '真实 npm pack 产出预期资产', packed.filename);
  check(existsSync(packed.sidecar), '已生成 <asset>.sha256', packed.sidecar);
  check(statSync(packed.asset).size > 1000, '打包产物非空', `${statSync(packed.asset).size} bytes`);
  const tgzBuf = readFileSync(packed.asset);
  const expectedSha = sha256(tgzBuf);
  check(packed.sha256 === expectedSha, 'sidecar 哈希与产物一致', expectedSha);

  const noSidecarDir = join(sandbox, 'negative-missing-sidecar');
  mkdirSync(noSidecarDir, { recursive: true });
  const noSidecarAsset = join(noSidecarDir, ASSET_NAME);
  writeFileSync(noSidecarAsset, tgzBuf);
  let gateError = '';
  try { assertPackSidecar(noSidecarAsset); } catch (err) { gateError = err.message; }
  check(/缺少校验值文件/.test(gateError), '负向门禁：缺 sidecar 时打包校验直接失败', gateError || '（竟然通过）');

  // ── 2/7 本地 HTTP 服务模拟 Release 下载
  console.log('\n[2/7] 启动本地 HTTP 服务模拟 Release 下载');
  const assets = new Map();
  const registerAsset = (tag, name, data) => {
    assets.set(`/releases/download/${tag}/${name}`, data);
  };
  registerAsset(`v${VERSION}`, ASSET_NAME, tgzBuf);
  registerAsset(`v${VERSION}`, `${ASSET_NAME}.sha256`, readFileSync(packed.sidecar));
  server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const data = assets.get(url.pathname);
    requests.push(`${req.method} ${url.pathname}${req.headers.range ? ` (${req.headers.range})` : ''}`);
    if (!data) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'content-length': String(data.length),
        'accept-ranges': 'bytes',
        'content-type': 'application/octet-stream',
      });
      res.end();
      return;
    }
    const m = /^bytes=(\d+)-(\d*)$/.exec(String(req.headers.range || ''));
    if (m) {
      const start = Number(m[1]);
      const end = m[2] ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
      if (start >= data.length) {
        res.writeHead(416, { 'content-range': `bytes */${data.length}` });
        res.end();
        return;
      }
      const part = data.subarray(start, end + 1);
      res.writeHead(206, {
        'content-length': String(part.length),
        'content-range': `bytes ${start}-${end}/${data.length}`,
        'accept-ranges': 'bytes',
      });
      res.end(part);
      return;
    }
    res.writeHead(200, { 'content-length': String(data.length), 'accept-ranges': 'bytes' });
    res.end(data);
  });
  await new Promise((resolveListen, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolveListen);
  });
  serverUrl = `http://127.0.0.1:${server.address().port}`;
  check(/^http:\/\/127\.0\.0\.1:\d+$/.test(serverUrl), '本地 Release 服务已监听', serverUrl);
  const assetUrl = `${serverUrl}/releases/download/v${VERSION}/${ASSET_NAME}`;
  const checksumUrl = `${assetUrl}.sha256`;

  // ── 3/7 校验（客户端同款 fetchReleaseChecksum）
  console.log('\n[3/7] 从本地 Release 取 sidecar 并校验');
  const cs = await fetchReleaseChecksum(checksumUrl, { timeoutMs: 10000 });
  check(cs.found === true && cs.sha256 === expectedSha, '客户端同款 fetchReleaseChecksum 校验一致', `${cs.sha256}`);

  // ── 4/7 安装（旧版 1.25.0 真包内容 → 真实更新器 → 1.26.1）
  console.log('\n[4/7] 隔离安装：真实更新器下载 → 校验 → 安装');
  const realEntries = extractPackageEntries(tgzBuf);
  const realReadme = realEntries.find((e) => e.path === 'README.md');
  const oldEntries = realEntries.map((e) => {
    if (e.path === 'package.json') {
      const p = JSON.parse(e.data.toString('utf8'));
      return { ...e, data: Buffer.from(`${JSON.stringify({ ...p, version: '1.25.0' }, null, 2)}\n`) };
    }
    if (e.path === 'README.md') return { ...e, data: Buffer.from('# OLD README 1.25.0\n') };
    return e;
  });
  const installDir = join(sandbox, 'install', 'dsh-plugin-workbuddy');
  writeTree(installDir, oldEntries);
  writeFileSync(join(installDir, '.env'), 'DRILL_KEEP=1\n');
  const stateDir = join(sandbox, 'update-state');
  const releaseInfo = (version, tag) => ({
    ok: true,
    currentVersion: version,
    hasUpdate: true,
    latest: {
      tag,
      version,
      assetName: `dsh-plugin-workbuddy-${version}.tgz`,
      assetUrl: `${serverUrl}/releases/download/${tag}/dsh-plugin-workbuddy-${version}.tgz`,
      checksumUrl: `${serverUrl}/releases/download/${tag}/dsh-plugin-workbuddy-${version}.tgz.sha256`,
      notes: 'local drill',
    },
  });
  const updater = createPluginUpdater({
    pluginDir: installDir,
    currentVersion: '1.25.0',
    stateDir,
    releaseUpdate: async () => releaseInfo(VERSION, `v${VERSION}`),
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  check(job.status === 'done', '更新任务完成', `status=${job.status} error=${job.error || '-'}`);
  check(job.detail?.checksumVerified === true, '更新器完成了 SHA256 校验', `checksumVerified=${job.detail?.checksumVerified}`);
  check(job.detail?.fromVersion === '1.25.0' && job.detail?.toVersion === VERSION,
    '版本从 1.25.0 升到目标版本', `${job.detail?.fromVersion} → ${job.detail?.toVersion}`);
  const afterPkg = JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8'));
  check(afterPkg.version === VERSION, '安装目录 package.json 已升级', afterPkg.version);
  check(realReadme && readFileSync(join(installDir, 'README.md')).equals(realReadme.data),
    '安装包文件已真实覆盖（README 与打包产物一致）');
  check(readFileSync(join(installDir, '.env'), 'utf8') === 'DRILL_KEEP=1\n', '运行期 .env 被保留');
  const cacheDir = join(stateDir, 'tmp', 'downloads');
  const cacheLeft = existsSync(cacheDir) ? (await import('node:fs')).readdirSync(cacheDir).length : 0;
  check(cacheLeft === 0, '安装成功后下载缓存已清理', `剩余 ${cacheLeft} 项`);

  // ── 5/7 健康检查（启动已安装包自带的桥 + preflight）
  console.log('\n[5/7] 已安装包健康检查');
  const bridgePort = await freePort();
  const consolePort = await freePort();
  const fakeAuth = join(sandbox, 'fake-auth.info');
  writeFileSync(fakeAuth, JSON.stringify({ userId: 'drill', accessToken: 'x', expiresAt: Date.now() + 86400000 }));
  const healthDir = join(sandbox, 'health');
  mkdirSync(healthDir, { recursive: true });
  const vendorDir = join(installDir, 'vendor');
  writeFileSync(join(vendorDir, '.env'), [
    `WORKBUDDY_PORT=${bridgePort}`,
    `DASHBOARD_PORT=${consolePort}`,
    'WORKBUDDY_LOCAL_TOKEN=drill-token',
    `WORKBUDDY_AUTH_FILE=${fakeAuth}`,
    '',
  ].join('\n'));
  const bridgeEnv = {
    ...process.env,
    WORKBUDDY_HOST: '127.0.0.1',
    WORKBUDDY_PORT: String(bridgePort),
    WORKBUDDY_LOCAL_TOKEN: 'drill-token',
    WORKBUDDY_LOG: '1',
    WORKBUDDY_AUTH_FILE: fakeAuth,
    WORKBUDDY_CREDENTIAL_DIR: join(sandbox, 'credentials-drill'),
    WORKBUDDY_DATA_DIR: join(sandbox, 'data'),
  };
  delete bridgeEnv.WORKBUDDY_ROOT;
  const bridge = spawn(process.execPath, [join(vendorDir, 'bridge', 'workbuddy-bridge.mjs')], {
    cwd: vendorDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: bridgeEnv,
  });
  children.push(bridge);
  let bridgeLog = '';
  bridge.stdout.on('data', (d) => { bridgeLog += d; });
  bridge.stderr.on('data', (d) => { bridgeLog += d; });
  let up = false;
  for (let i = 0; i < 50 && !up; i += 1) {
    try {
      await fetch(`http://127.0.0.1:${bridgePort}/`, { signal: AbortSignal.timeout(1500) });
      up = true;
    } catch { await sleep(400); }
  }
  check(up, '已安装包自带的桥能启动监听', `端口 ${bridgePort}`);
  const health = await fetchHealth(`http://127.0.0.1:${bridgePort}/health`, { authorization: 'Bearer drill-token' });
  const healthBody = (() => { try { return JSON.parse(health?.body || '{}'); } catch { return {}; } })();
  check(health?.status === 503 && /login file/i.test(String(healthBody.error || '')),
    '假登录文件下 /health 如实返回 503 + 原因',
    health ? `HTTP ${health.status}: ${String(healthBody.error || '').slice(0, 70)}` : '无响应');
  const preflight = await new Promise((resolvePref) => {
    const child = spawn(process.execPath, [join(installDir, 'scripts', 'preflight.mjs'), '--json'], {
      cwd: sandbox,
      env: { ...bridgeEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', (code) => resolvePref({ code, out, err }));
  });
  let preflightParsed = null;
  try { preflightParsed = JSON.parse(preflight.out); } catch { /* below reports */ }
  check(preflightParsed !== null, '已安装包的 preflight 脚本可运行并输出 JSON',
    `exit=${preflight.code}${preflightParsed ? '' : ` err=${preflight.err.slice(0, 100)}`}`);
  if (preflightParsed) {
    const scriptChecks = (preflightParsed.results || []).filter((r) => /^桥脚本$|^控制台脚本$/.test(r.title || ''));
    check(preflightParsed.projectRoot === vendorDir, 'preflight 定位到安装目录自带 vendor/', String(preflightParsed.projectRoot));
    check(scriptChecks.length >= 2 && scriptChecks.every((r) => r.level === 'ok'),
      'preflight 认可桥/控制台脚本可用', scriptChecks.map((r) => `${r.title}:${r.level}`).join(' '));
  }
  if (!up || !health) console.log('   bridge 输出尾部：\n' + bridgeLog.split('\n').slice(-6).map((l) => '     ' + l).join('\n'));

  // ── 6/7 模拟升级失败自动回滚（合成 1.26.2 包：改变 README + 最后一个新路径撞文件阻塞）
  console.log('\n[6/7] 模拟升级到 1.26.2 中途失败 → 自动回滚');
  const failVersion = '1.26.2';
  const failTag = `v${failVersion}`;
  const failName = `dsh-plugin-workbuddy-${failVersion}.tgz`;
  const failEntries = realEntries.map((e) => {
    if (e.path === 'package.json') {
      const p = JSON.parse(e.data.toString('utf8'));
      return { ...e, data: Buffer.from(`${JSON.stringify({ ...p, version: failVersion }, null, 2)}\n`) };
    }
    if (e.path === 'README.md') return { ...e, data: Buffer.from('# FAIL-DRILL README 1.26.2\n') };
    return e;
  });
  failEntries.push({ path: 'zz-blocker/child.js', data: Buffer.from('// simulated mid-apply failure\n'), mode: 0o644 });
  const failTgz = makeTgz(failEntries);
  const failDir = join(sandbox, 'fail-release');
  mkdirSync(failDir, { recursive: true });
  const failAsset = join(failDir, failName);
  writeFileSync(failAsset, failTgz);
  const failSidecar = generateChecksum(failAsset);
  registerAsset(failTag, failName, failTgz);
  registerAsset(failTag, `${failName}.sha256`, readFileSync(failSidecar.sidecar));
  writeFileSync(join(installDir, 'zz-blocker'), 'i am a file keeping the new dir from being created\n');
  const failUpdater = createPluginUpdater({
    pluginDir: installDir,
    currentVersion: VERSION,
    stateDir,
    releaseUpdate: async () => releaseInfo(failVersion, failTag),
  });
  failUpdater.startUpdate();
  const failJob = await failUpdater.whenIdle();
  check(failJob.status === 'failed', '升级任务按预期失败', `status=${failJob.status} error=${String(failJob.error || '').slice(0, 100)}`);
  check(failJob.detail?.rolledBack === true, '失败后执行了自动回滚', `rolledBack=${failJob.detail?.rolledBack}`);
  const restoredPkg = JSON.parse(readFileSync(join(installDir, 'package.json'), 'utf8'));
  check(restoredPkg.version === VERSION, '回滚恢复 package.json 到原版本', restoredPkg.version);
  check(realReadme && readFileSync(join(installDir, 'README.md')).equals(realReadme.data),
    '回滚恢复被覆盖的 README 内容');
  check(!existsSync(join(installDir, 'zz-blocker', 'child.js')), '回滚清理掉新增文件');
  check(readFileSync(join(installDir, '.env'), 'utf8') === 'DRILL_KEEP=1\n', '回滚后运行期 .env 仍保留');

  // ── 7/7 请求记录 & 清理
  console.log('\n[7/7] 模拟 Release 请求记录');
  for (const line of requests) console.log(`  ${line}`);
  check(requests.some((r) => r.startsWith(`HEAD /releases/download/v${VERSION}/${ASSET_NAME}`)), '下载走真实 HEAD + Range 兼容探测');
  check(requests.some((r) => r.startsWith(`GET /releases/download/v${VERSION}/${ASSET_NAME}`)), '下载走真实 GET');
  check(requests.some((r) => r.includes(`${ASSET_NAME}.sha256`)), 'sidecar 有真实 HTTP 请求');
  check(requests.some((r) => r.includes(`/releases/download/${failTag}/${failName}`)), '失败升级包也走真实下载');
} finally {
  if (server) await new Promise((r) => server.close(r));
  for (const child of children) {
    if (child && child.pid) { try { process.kill(child.pid); } catch { /* 已退出 */ } }
  }
  await sleep(300);
  if (keep || failed) {
    console.log(`\n沙箱保留：${sandbox}`);
  } else {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

console.log(failed ? `\n❌ 发版本地演练 ${failed} 项未通过` : '\n✅ 发版全链路本地演练全部通过');
process.exit(failed ? 1 : 0);
