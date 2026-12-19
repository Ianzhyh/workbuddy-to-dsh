/**
 * 插件自更新引擎测试（只碰临时目录，不发网络请求、不碰真实安装）。
 *
 *   node --test dsh-plugin/tests/plugin-update.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  applyEntries,
  createPluginUpdater,
  detectInstallLayout,
  extractPackageEntries,
  prepareApply,
  readTar,
  releaseDownloadTarget,
  rollbackManifest,
  validatePackageEntries,
} from '../lib/plugin-update.mjs';

function tarHeader(name, size, { type = '0', mode = 0o644 } = {}) {
  const buf = Buffer.alloc(512);
  buf.write(name.slice(0, 100), 0, 'utf8');
  buf.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'ascii');
  buf.write('0000000\0', 108, 'ascii');
  buf.write('0000000\0', 116, 'ascii');
  buf.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
  buf.write('00000000000\0', 136, 'ascii');
  buf.fill(0x20, 148, 156);
  buf.write(type, 156, 'ascii');
  buf.write('ustar\0', 257, 'ascii');
  buf.write('00', 263, 'ascii');
  let sum = 0;
  for (const b of buf) sum += b;
  buf.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return buf;
}

/** 按对象/数组造一个 tar.gz（只含普通文件）。 */
function makeTgz(files, { prefix = 'package/' } = {}) {
  const list = Array.isArray(files) ? files : Object.entries(files);
  const chunks = [];
  for (const [name, content] of list) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(String(content), 'utf8');
    chunks.push(tarHeader(prefix + name, data.length));
    chunks.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) chunks.push(Buffer.alloc(pad));
  }
  chunks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(chunks));
}

function tarEntry(type, name, data) {
  const buf = Buffer.from(data, 'utf8');
  return [tarHeader(name, buf.length, { type }), buf, Buffer.alloc((512 - (buf.length % 512)) % 512)];
}

function tempDir(t, tag) {
  const dir = mkdtempSync(join(tmpdir(), `wb-upd-${tag}-`));
  t.after(() => { try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return dir;
}

function writePkg(dir, pkg, files = {}) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(pkg, null, 2));
  for (const [rel, content] of Object.entries(files)) {
    const dest = join(dir, rel);
    mkdirSync(join(dest, '..'), { recursive: true });
    writeFileSync(dest, content);
  }
}

function pluginRelease(version = '2.0.0') {
  return {
    ok: true,
    currentVersion: '1.0.0',
    hasUpdate: true,
    latest: {
      tag: `v${version}`,
      version,
      assetName: `dsh-plugin-workbuddy-${version}.tgz`,
      assetUrl: `https://example.invalid/v${version}/dsh-plugin-workbuddy-${version}.tgz`,
      notes: 'release notes',
      url: `https://example.invalid/tag/v${version}`,
    },
  };
}

const PLUGIN_FILES = (version) => ({
  'package.json': JSON.stringify({ name: 'dsh-plugin-workbuddy', version }),
  'lib/index.js': `// index ${version}\n`,
  'lib/client.js': `// client ${version}\n`,
  'cordis.patch.yml': 'plugins: []\n',
  'lib/new-only.js': `// added in ${version}\n`,
});

test('detectInstallLayout：区分 single-plugin / bundle / source 三种安装形态', (t) => {
  const root = tempDir(t, 'layout');

  const pluginDir = join(root, 'plugin-style', 'node_modules', 'dsh-plugin-workbuddy');
  writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.2.3' });
  const a = detectInstallLayout({ pluginDir });
  assert.equal(a.mode, 'package');
  assert.equal(a.packageKind, 'plugin');
  assert.equal(a.packageName, 'dsh-plugin-workbuddy');
  assert.equal(a.currentVersion, '1.2.3');
  assert.equal(a.installRoot, pluginDir);

  const bundleRoot = join(root, 'bundle-style', 'node_modules', 'workbuddy-to-dsh');
  writePkg(join(bundleRoot, 'dsh-plugin'), { name: 'dsh-plugin-workbuddy', version: '1.2.3' });
  writePkg(bundleRoot, { name: 'workbuddy-to-dsh', version: '1.2.3' }, { 'bridge/workbuddy-bridge.mjs': '// bridge\n' });
  const b = detectInstallLayout({ pluginDir: join(bundleRoot, 'dsh-plugin') });
  assert.equal(b.mode, 'package');
  assert.equal(b.packageKind, 'bundle');
  assert.equal(b.packageName, 'workbuddy-to-dsh');
  assert.equal(b.installRoot, bundleRoot);

  const repo = join(root, 'repo');
  writePkg(join(repo, 'dsh-plugin'), { name: 'dsh-plugin-workbuddy', version: '1.2.3' });
  writePkg(repo, { name: 'workbuddy-to-dsh', version: '1.2.3' }, { 'bridge/workbuddy-bridge.mjs': '// bridge\n' });
  mkdirSync(join(repo, '.git'));
  const c = detectInstallLayout({ pluginDir: join(repo, 'dsh-plugin') });
  assert.equal(c.mode, 'source');
  assert.equal(c.installRoot, repo);
});

test('releaseDownloadTarget：plugin 用 Release tgz，bundle 用 tag 源码归档', () => {
  const latest = pluginRelease('2.0.0').latest;
  const a = releaseDownloadTarget({ mode: 'package', packageKind: 'plugin', packageName: 'dsh-plugin-workbuddy' }, latest);
  assert.equal(a.url, latest.assetUrl);
  const b = releaseDownloadTarget({ mode: 'package', packageKind: 'bundle', packageName: 'workbuddy-to-dsh' }, latest);
  assert.match(b.url, /github\.com\/Ianzhyh\/workbuddy-to-dsh\/archive\/refs\/tags\/v2\.0\.0\.tar\.gz$/);
  assert.throws(() => releaseDownloadTarget({ mode: 'package', packageKind: 'plugin', packageName: 'x' }, { tag: 'v2.0.0', version: '2.0.0' }), /tgz/);
});

test('extractPackageEntries / validatePackageEntries：包前缀、白名单、pax 长路径与非法路径', () => {
  const tgz = makeTgz(PLUGIN_FILES('2.0.0'));
  const entries = extractPackageEntries(tgz, { kind: 'plugin' });
  assert.deepEqual(entries.map((e) => e.path).sort(), Object.keys(PLUGIN_FILES('2.0.0')).sort());
  validatePackageEntries(entries, { expectedName: 'dsh-plugin-workbuddy', expectedVersion: '2.0.0', required: ['lib/index.js'] });
  assert.throws(() => validatePackageEntries(entries, { expectedName: 'workbuddy-to-dsh' }), /名称不匹配/);
  assert.throws(() => validatePackageEntries(entries, { expectedName: 'dsh-plugin-workbuddy', expectedVersion: '9.9.9' }), /版本不匹配/);
  assert.throws(() => validatePackageEntries(entries, { required: ['lib/missing.js'] }), /缺少 lib\/missing\.js/);

  // 路径穿越必须拒绝
  const evil = makeTgz({ [ '../evil.txt']: 'x', 'package.json': '{}' });
  assert.throws(() => extractPackageEntries(evil), /非法路径/);

  // bundle：按新 package.json 的 files 白名单过滤，丢掉文档/测试等
  const bundleFiles = {
    'package.json': JSON.stringify({ name: 'workbuddy-to-dsh', version: '2.0.0', files: ['lib', 'bridge/workbuddy-bridge.mjs', 'dsh-plugin/lib'] }),
    'lib/a.mjs': 'a',
    'bridge/workbuddy-bridge.mjs': 'b',
    'bridge/other.mjs': 'skip',
    'dsh-plugin/lib/index.js': 'i',
    'docs/readme.md': 'skip',
    'README.md': 'auto-include',
  };
  const archive = makeTgz(bundleFiles, { prefix: 'workbuddy-to-dsh-2.0.0/' });
  const filtered = extractPackageEntries(archive, { kind: 'bundle' });
  assert.deepEqual(filtered.map((e) => e.path).sort(), ['README.md', 'bridge/workbuddy-bridge.mjs', 'dsh-plugin/lib/index.js', 'lib/a.mjs', 'package.json']);

  // pax 长路径
  const longName = `package/${'deep/'.repeat(30)}long-name.js`;
  const paxBody = ` path=${longName}\n`;
  let paxLen = Buffer.byteLength(paxBody) + 1;
  while (String(paxLen).length + Buffer.byteLength(paxBody) !== paxLen) paxLen = String(paxLen).length + Buffer.byteLength(paxBody);
  const pax = Buffer.from(`${paxLen}${paxBody}`, 'utf8');
  const paxBlock = tarHeader('PaxHeader/x', pax.length, { type: 'x' });
  const chunks = [
    paxBlock, pax, Buffer.alloc((512 - (pax.length % 512)) % 512),
    tarHeader('truncated', 2), Buffer.from('ok'), Buffer.alloc(510),
    Buffer.alloc(1024),
  ];
  const parsed = readTar(Buffer.concat(chunks));
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].path, longName);
  assert.equal(parsed[0].data.toString(), 'ok');
});

test('安装包（plugin）一键更新：写入新文件、保留运行期数据、历史可回滚', async (t) => {
  const root = tempDir(t, 'plugin-update');
  const pluginDir = join(root, 'install');
  const stateDir = join(root, 'state');
  writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.0.0' }, {
    'lib/index.js': '// index 1.0.0\n',
    'lib/client.js': '// client 1.0.0\n',
    'cordis.patch.yml': 'plugins: []\n',
    'vendor/.env': 'KEEP=1\n',
    'vendor/.state.json': '{"account":"a"}',
    'vendor/usage.jsonl': '{"ok":true}\n',
    'vendor/bridge.log': 'log line\n',
  });
  const tgz = makeTgz(PLUGIN_FILES('2.0.0'));
  const progressSeen = [];
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    download: async (url, dest, { onProgress }) => {
      writeFileSync(dest, tgz);
      onProgress({ bytes: tgz.length, total: tgz.length, speedBps: 1024 });
      return { bytes: tgz.length, total: tgz.length };
    },
  });
  const started = updater.startUpdate();
  assert.equal(started.ok, true);
  assert.equal(started.started, true);
  progressSeen.push(started.job.stage);
  const job = await updater.whenIdle();
  assert.equal(job.status, 'done', `更新应成功：${job.error}`);
  assert.equal(job.progress, 100);
  assert.equal(job.detail.fromVersion, '1.0.0');
  assert.equal(job.detail.toVersion, '2.0.0');
  assert.equal(job.detail.restartRequired, true);
  assert.equal(readFileSync(join(pluginDir, 'lib/index.js'), 'utf8'), '// index 2.0.0\n');
  assert.equal(readFileSync(join(pluginDir, 'lib/client.js'), 'utf8'), '// client 2.0.0\n');
  assert.equal(readFileSync(join(pluginDir, 'lib/new-only.js'), 'utf8'), '// added in 2.0.0\n');
  assert.equal(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version, '2.0.0');
  // 运行期数据必须原样保留
  assert.equal(readFileSync(join(pluginDir, 'vendor/.env'), 'utf8'), 'KEEP=1\n');
  assert.equal(readFileSync(join(pluginDir, 'vendor/.state.json'), 'utf8'), '{"account":"a"}');
  assert.equal(readFileSync(join(pluginDir, 'vendor/usage.jsonl'), 'utf8'), '{"ok":true}\n');
  assert.equal(readFileSync(join(pluginDir, 'vendor/bridge.log'), 'utf8'), 'log line\n');

  const st = updater.status();
  assert.equal(st.diskVersion, '2.0.0');
  assert.equal(st.currentVersion, '1.0.0');
  assert.equal(st.restartRequired, true);
  assert.equal(st.busy, false);
  assert.equal(st.history[0].status, 'done');
  assert.equal(st.history[0].toVersion, '2.0.0');
  assert.equal(st.history[0].rollbackable, true);

  // 手动回滚：恢复旧文件、删掉新增文件，运行期数据仍保留
  const rb = updater.startRollback(st.history[0].id);
  assert.equal(rb.ok, true);
  const rbJob = await updater.whenIdle();
  assert.equal(rbJob.status, 'done', `回滚应成功：${rbJob.error}`);
  assert.equal(readFileSync(join(pluginDir, 'lib/index.js'), 'utf8'), '// index 1.0.0\n');
  assert.equal(readFileSync(join(pluginDir, 'lib/client.js'), 'utf8'), '// client 1.0.0\n');
  assert.equal(existsSync(join(pluginDir, 'lib/new-only.js')), false);
  assert.equal(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version, '1.0.0');
  assert.equal(readFileSync(join(pluginDir, 'vendor/.env'), 'utf8'), 'KEEP=1\n');
  const st2 = updater.status();
  assert.equal(st2.history[0].kind, 'rollback');
  assert.equal(st2.history[0].status, 'done');
  assert.equal(st2.restartRequired, false);

  // 历史落盘：新实例读回同一条记录
  const updater2 = createPluginUpdater({ pluginDir, currentVersion: '1.0.0', stateDir });
  assert.equal(updater2.status().history[0].kind, 'rollback');
});

test('安装包更新失败：中途出错自动回滚已写文件并标记 failed', async (t) => {
  const root = tempDir(t, 'plugin-fail');
  const pluginDir = join(root, 'install');
  const stateDir = join(root, 'state');
  writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.0.0' }, {
    'lib/index.js': '// index 1.0.0\n',
    'lib/client.js': '// client 1.0.0\n',
    'cordis.patch.yml': 'plugins: []\n',
    'lib/blocker': 'i am a file, not a dir',
  });
  const files = { ...PLUGIN_FILES('2.0.0'), 'lib/blocker/child.js': 'cannot create dir over a file' };
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    download: async (url, dest) => { writeFileSync(dest, makeTgz(files)); return { bytes: 1, total: 1 }; },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'failed');
  assert.equal(job.detail.rolledBack, true);
  assert.equal(readFileSync(join(pluginDir, 'lib/index.js'), 'utf8'), '// index 1.0.0\n');
  assert.equal(existsSync(join(pluginDir, 'lib/new-only.js')), false);
  assert.equal(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version, '1.0.0');
  assert.equal(updater.status().history[0].status, 'failed');
  assert.equal(updater.status().history[0].rollbackable, false);
});

test('已是最新版本：不发下载请求，任务直接完成并标记 upToDate', async (t) => {
  const root = tempDir(t, 'plugin-latest');
  const pluginDir = join(root, 'install');
  writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.0.0' }, {
    'lib/index.js': '1', 'lib/client.js': '1', 'cordis.patch.yml': '',
  });
  let downloads = 0;
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir: join(root, 'state'),
    releaseUpdate: async () => ({ ok: true, currentVersion: '1.0.0', hasUpdate: false, latest: { tag: 'v1.0.0', version: '1.0.0' } }),
    download: async () => { downloads += 1; throw new Error('不该下载'); },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'done');
  assert.equal(job.detail.upToDate, true);
  assert.equal(downloads, 0);
});

test('单飞：更新进行中再次 startUpdate 返回 busy', async (t) => {
  const root = tempDir(t, 'plugin-busy');
  const pluginDir = join(root, 'install');
  writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.0.0' }, {
    'lib/index.js': '1', 'lib/client.js': '1', 'cordis.patch.yml': '',
  });
  let release;
  const gate = new Promise((r) => { release = r; });
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir: join(root, 'state'),
    releaseUpdate: async () => { await gate; return { ok: true, hasUpdate: false, currentVersion: '1.0.0', latest: null }; },
    download: async () => { throw new Error('x'); },
  });
  assert.equal(updater.startUpdate().ok, true);
  const second = updater.startUpdate();
  assert.equal(second.ok, false);
  assert.equal(second.busy, true);
  release();
  await updater.whenIdle();
  assert.equal(updater.status().busy, false);
});

test('bundle 安装：用 tag 源码归档按 files 白名单更新安装根，保留运行期数据', async (t) => {
  const root = tempDir(t, 'bundle-update');
  const installRoot = join(root, 'node_modules', 'workbuddy-to-dsh');
  const pluginDir = join(installRoot, 'dsh-plugin');
  writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.0.0' }, {
    'lib/index.js': '// old plugin host\n',
    'lib/client.js': '// old client\n',
    'cordis.patch.yml': 'plugins: []\n',
  });
  writePkg(installRoot, { name: 'workbuddy-to-dsh', version: '1.0.0', files: ['bridge/workbuddy-bridge.mjs', 'dsh-plugin/lib', 'dsh-plugin/cordis.patch.yml', 'dsh-plugin/package.json'] }, {
    'bridge/workbuddy-bridge.mjs': '// old bridge\n',
    '.env': 'WORKBUDDY_PORT=9999\n',
    '.state.json': '{"keep":true}',
  });
  const newFiles = {
    'package.json': JSON.stringify({ name: 'workbuddy-to-dsh', version: '2.0.0', files: ['bridge/workbuddy-bridge.mjs', 'dsh-plugin/lib', 'dsh-plugin/cordis.patch.yml', 'dsh-plugin/package.json'] }),
    'dsh-plugin/package.json': JSON.stringify({ name: 'dsh-plugin-workbuddy', version: '2.0.0' }),
    'bridge/workbuddy-bridge.mjs': '// new bridge\n',
    'dsh-plugin/lib/index.js': '// new plugin host\n',
    'dsh-plugin/lib/client.js': '// new client\n',
    'dsh-plugin/cordis.patch.yml': 'plugins: []\n',
    'docs/notes.md': 'should not be extracted',
  };
  const archive = makeTgz(newFiles, { prefix: 'workbuddy-to-dsh-2.0.0/' });
  let seenUrl = '';
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir: join(root, 'state'),
    releaseUpdate: async () => pluginRelease('2.0.0'),
    download: async (url, dest) => { seenUrl = url; writeFileSync(dest, archive); return { bytes: archive.length, total: archive.length }; },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'done', `bundle 更新应成功：${job.error}`);
  assert.match(seenUrl, /archive\/refs\/tags\/v2\.0\.0\.tar\.gz$/);
  assert.equal(readFileSync(join(installRoot, 'bridge/workbuddy-bridge.mjs'), 'utf8'), '// new bridge\n');
  assert.equal(readFileSync(join(pluginDir, 'lib/client.js'), 'utf8'), '// new client\n');
  assert.equal(JSON.parse(readFileSync(join(installRoot, 'package.json'), 'utf8')).version, '2.0.0');
  assert.equal(existsSync(join(installRoot, 'docs/notes.md')), false, '白名单外的文件不应写进安装目录');
  assert.equal(readFileSync(join(installRoot, '.env'), 'utf8'), 'WORKBUDDY_PORT=9999\n');
  assert.equal(readFileSync(join(installRoot, '.state.json'), 'utf8'), '{"keep":true}');

  // 回滚
  assert.equal(updater.status().history[0].rollbackable, true);
  const rbStart = updater.startRollback();
  assert.equal(rbStart.ok, true, rbStart.error);
  const rb = await updater.whenIdle();
  assert.equal(rb.status, 'done', rb.error);
  assert.equal(readFileSync(join(installRoot, 'bridge/workbuddy-bridge.mjs'), 'utf8'), '// old bridge\n');
  assert.equal(readFileSync(join(pluginDir, 'lib/index.js'), 'utf8'), '// old plugin host\n');
  assert.equal(readFileSync(join(installRoot, '.env'), 'utf8'), 'WORKBUDDY_PORT=9999\n');
});

test('source 安装：走 git 快进模块并可回滚到更新前提交', async (t) => {
  const root = tempDir(t, 'source-update');
  const repo = join(root, 'repo');
  writePkg(join(repo, 'dsh-plugin'), { name: 'dsh-plugin-workbuddy', version: '1.0.0' });
  writePkg(repo, { name: 'workbuddy-to-dsh', version: '1.0.0' }, { 'bridge/workbuddy-bridge.mjs': '// b\n' });
  mkdirSync(join(repo, '.git'));
  const calls = [];
  const fakeSelf = {
    async runSelfUpdate(dir, { onStage }) {
      calls.push(['update', dir]);
      onStage('preflight', 8);
      onStage('fetching', 38);
      onStage('merging', 55);
      onStage('done', 75);
      return { ok: true, updated: true, upToDate: false, from: 'aaaa1111', to: 'bbbb2222', sha: 'bbbb2222' };
    },
    async runSelfRollback(dir, sha) {
      calls.push(['rollback', dir, sha]);
      return { ok: true, updated: true, sha };
    },
  };
  const updater = createPluginUpdater({
    pluginDir: join(repo, 'dsh-plugin'),
    currentVersion: '1.0.0',
    stateDir: join(root, 'state'),
    selfUpdateLoader: async () => fakeSelf,
  });
  assert.equal(updater.status().mode, 'source');
  assert.equal(updater.startUpdate().ok, true);
  const job = await updater.whenIdle();
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.detail.fromSha, 'aaaa1111');
  assert.equal(job.detail.toSha, 'bbbb2222');
  assert.equal(job.detail.restartRequired, true);
  assert.deepEqual(calls[0], ['update', repo]);
  const st = updater.status();
  assert.equal(st.history[0].mode, 'source');
  assert.equal(st.history[0].rollbackable, true);

  assert.equal(updater.startRollback().ok, true);
  const rb = await updater.whenIdle();
  assert.equal(rb.status, 'done', rb.error);
  assert.deepEqual(calls[1], ['rollback', repo, 'aaaa1111']);
  assert.equal(updater.status().history[0].kind, 'rollback');
});

test('更新路由：status / apply / rollback 的鉴权与参数转发', async () => {
  const { createRouteTable } = await import('../lib/routes.mjs');
  const calls = [];
  const pluginUpdate = {
    status: () => ({ ok: true, mode: 'package', history: [] }),
    startUpdate: () => { calls.push('apply'); return { ok: true, started: true, job: { id: 'x' } }; },
    startRollback: (id) => { calls.push(['rollback', id]); return { ok: true, started: true }; },
  };
  const routes = createRouteTable({
    snapshot: async () => ({}),
    supervisor: { readLog: () => ({ lines: [] }) },
    client: {},
    adapter: { catalogCache: { at: 0, models: [] }, catalogError: '' },
    paths: { settingsPath: 'x', patchPath: 'y' },
    provider: 'workbuddy',
    log: () => {},
    pluginUpdate,
  });
  const run = async (path, req) => {
    let statusCode = 0;
    let payload;
    const res = { writeHead(code) { statusCode = code; }, end(body) { payload = JSON.parse(body); } };
    await routes.find((r) => r.path === path).handler({ headers: {}, method: 'GET', url: path, ...req }, res);
    return { statusCode, payload };
  };
  const header = { 'x-workbuddy-panel': '1' };

  let r = await run('/workbuddy/update/status', { method: 'GET' });
  assert.equal(r.statusCode, 403, 'status 含本机安装路径，必须要求面板头');
  r = await run('/workbuddy/update/status', { method: 'GET', headers: header });
  assert.equal(r.payload.ok, true);

  r = await run('/workbuddy/update/apply', { method: 'GET', headers: header });
  assert.equal(r.statusCode, 405, 'apply 只接受 POST');
  r = await run('/workbuddy/update/apply', { method: 'POST' });
  assert.equal(r.statusCode, 403, 'apply 缺面板头必须 403');
  r = await run('/workbuddy/update/apply', { method: 'POST', headers: header });
  assert.equal(r.payload.ok, true);

  r = await run('/workbuddy/update/rollback', {
    method: 'POST',
    headers: header,
    async *[Symbol.asyncIterator]() { yield Buffer.from(JSON.stringify({ id: 'upd-1' })); },
  });
  assert.equal(r.payload.ok, true);
  assert.deepEqual(calls, ['apply', ['rollback', 'upd-1']]);
});

test('applyEntries / rollbackManifest：unchanged 文件不重写，added 文件回滚时删除', async (t) => {
  const root = tempDir(t, 'apply-primitive');
  const installRoot = join(root, 'install');
  const backupDir = join(root, 'backup');
  writeFileSync(join(root, 'marker'), '');
  mkdirSync(installRoot, { recursive: true });
  writeFileSync(join(installRoot, 'same.txt'), 'unchanged');
  writeFileSync(join(installRoot, 'old.txt'), 'old');
  const entries = [
    { path: 'same.txt', data: Buffer.from('unchanged'), mode: 0o644 },
    { path: 'old.txt', data: Buffer.from('new value'), mode: 0o644 },
    { path: 'sub/added.txt', data: Buffer.from('added'), mode: 0o644 },
  ];
  const manifest = await prepareApply(entries, installRoot, backupDir, { id: 'x', fromVersion: '1', toVersion: '2' });
  assert.deepEqual(manifest.files.map((f) => f.action), ['unchanged', 'overwritten', 'added']);
  await applyEntries(entries, installRoot, manifest, {});
  assert.equal(readFileSync(join(installRoot, 'old.txt'), 'utf8'), 'new value');
  assert.equal(readFileSync(join(installRoot, 'sub/added.txt'), 'utf8'), 'added');
  await rollbackManifest(manifest, backupDir, {});
  assert.equal(readFileSync(join(installRoot, 'old.txt'), 'utf8'), 'old');
  assert.equal(existsSync(join(installRoot, 'sub/added.txt')), false);
  assert.equal(readFileSync(join(installRoot, 'same.txt'), 'utf8'), 'unchanged');
});
