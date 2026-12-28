/**
 * 插件自更新引擎测试（只碰临时目录，不发网络请求、不碰真实安装）。
 *
 *   node --test dsh-plugin/tests/plugin-update.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  DOWNLOAD_CACHE_TTL_MS,
  acquireDownloadLock,
  applyEntries,
  createPluginUpdater,
  detectInstallLayout,
  downloadCacheDir,
  downloadWithCurl,
  extractPackageEntries,
  parseChecksumFile,
  prepareApply,
  pruneDownloadCache,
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
    fetchChecksum: async () => ({ found: false }),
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
    fetchChecksum: async () => ({ found: false }),
    download: async (url, dest) => { const buf = makeTgz(files); writeFileSync(dest, buf); return { bytes: buf.length, total: buf.length }; },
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
    fetchChecksum: async () => ({ found: false }),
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
    fetchChecksum: async () => ({ found: false }),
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
  const applied = [];
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir: join(root, 'state'),
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: false }),
    download: async (url, dest) => { seenUrl = url; writeFileSync(dest, archive); return { bytes: archive.length, total: archive.length }; },
    onApplied: async (info) => {
      applied.push(info);
      return { ok: true, bridge: { ok: true, restarted: true, pid: 1234 } };
    },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'done', `bundle 更新应成功：${job.error}`);
  assert.deepEqual(applied, [{ kind: 'update', mode: 'package', fromVersion: '1.0.0', toVersion: '2.0.0' }]);
  assert.equal(job.detail.autoRestart.ok, true);
  assert.equal(job.detail.autoRestart.bridge.restarted, true);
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
  assert.deepEqual(applied[1], { kind: 'rollback', mode: 'package', fromVersion: '2.0.0', toVersion: '1.0.0' });
  assert.equal(rb.detail.autoRestart.ok, true);
});

test('自动重启回调失败不推翻已落盘的更新', async (t) => {
  const root = tempDir(t, 'bundle-hook-fail');
  const installRoot = join(root, 'node_modules', 'workbuddy-to-dsh');
  const pluginDir = join(installRoot, 'dsh-plugin');
  writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.0.0' }, {
    'lib/index.js': '// old plugin host\n',
    'lib/client.js': '// old client\n',
    'cordis.patch.yml': 'plugins: []\n',
  });
  writePkg(installRoot, { name: 'workbuddy-to-dsh', version: '1.0.0', files: ['bridge/workbuddy-bridge.mjs', 'dsh-plugin/lib', 'dsh-plugin/cordis.patch.yml', 'dsh-plugin/package.json'] }, {
    'bridge/workbuddy-bridge.mjs': '// old bridge\n',
  });
  const newFiles = {
    'package.json': JSON.stringify({ name: 'workbuddy-to-dsh', version: '2.0.0', files: ['bridge/workbuddy-bridge.mjs', 'dsh-plugin/lib', 'dsh-plugin/cordis.patch.yml', 'dsh-plugin/package.json'] }),
    'dsh-plugin/package.json': JSON.stringify({ name: 'dsh-plugin-workbuddy', version: '2.0.0' }),
    'bridge/workbuddy-bridge.mjs': '// new bridge\n',
    'dsh-plugin/lib/index.js': '// new plugin host\n',
    'dsh-plugin/lib/client.js': '// new client\n',
    'dsh-plugin/cordis.patch.yml': 'plugins: []\n',
  };
  const archive = makeTgz(newFiles, { prefix: 'workbuddy-to-dsh-2.0.0/' });
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir: join(root, 'state'),
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: false }),
    download: async (url, dest) => { writeFileSync(dest, archive); return { bytes: archive.length, total: archive.length }; },
    onApplied: async () => { throw new Error('bridge boom'); },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'done', `回调失败不应让更新失败：${job.error}`);
  assert.equal(readFileSync(join(installRoot, 'bridge/workbuddy-bridge.mjs'), 'utf8'), '// new bridge\n');
  assert.equal(job.detail.autoRestart.ok, false);
  assert.match(job.detail.autoRestart.error, /bridge boom/);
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

// ── 更新包完整性（SHA256）与半包拒绝 ────────────────────────────────────

const sha256Hex = (buf) => createHash('sha256').update(buf).digest('hex');

function v1PluginInstall(t, tag) {
  const root = tempDir(t, tag);
  const pluginDir = join(root, 'install');
  const stateDir = join(root, 'state');
  writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.0.0' }, {
    'lib/index.js': '// index 1.0.0\n',
    'lib/client.js': '// client 1.0.0\n',
    'cordis.patch.yml': 'plugins: []\n',
  });
  return { root, pluginDir, stateDir };
}

function assertUntouchedV1(pluginDir) {
  assert.equal(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version, '1.0.0');
  assert.equal(readFileSync(join(pluginDir, 'lib/index.js'), 'utf8'), '// index 1.0.0\n');
  assert.equal(existsSync(join(pluginDir, 'lib/new-only.js')), false, '失败后不得残留新版本文件');
}

test('SHA256 更新完整性：校验值匹配时验过并记录 expected/actual', async (t) => {
  const { pluginDir, stateDir } = v1PluginInstall(t, 'sha-ok');
  const tgz = makeTgz(PLUGIN_FILES('2.0.0'));
  const expected = sha256Hex(tgz);
  let checksumUrl = '';
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async (url) => { checksumUrl = url; return { found: true, sha256: expected }; },
    download: async (url, dest) => { writeFileSync(dest, tgz); return { bytes: tgz.length, total: tgz.length }; },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'done', `校验值匹配应成功：${job.error}`);
  assert.equal(job.detail.checksumVerified, true);
  assert.equal(job.detail.sha256, expected);
  assert.equal(job.detail.checksumExpected, expected);
  assert.match(checksumUrl, /dsh-plugin-workbuddy-2\.0\.0\.tgz\.sha256$/);
  assert.equal(readFileSync(join(pluginDir, 'lib/index.js'), 'utf8'), '// index 2.0.0\n');
  assert.equal(updater.status().history[0].checksumVerified, true);
});

test('SHA256 更新完整性：篡改包（内容被换）必须拒绝安装且旧版本文件不动', async (t) => {
  const { pluginDir, stateDir } = v1PluginInstall(t, 'sha-tamper');
  const original = makeTgz(PLUGIN_FILES('2.0.0'));
  const tampered = makeTgz({ ...PLUGIN_FILES('2.0.0'), 'lib/index.js': '// tampered payload\n' });
  assert.notEqual(sha256Hex(original), sha256Hex(tampered));
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: true, sha256: sha256Hex(original) }),
    download: async (url, dest) => { writeFileSync(dest, tampered); return { bytes: tampered.length, total: tampered.length }; },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'failed', '篡改包必须拒绝安装');
  assert.match(String(job.error), /SHA256|校验/i, `错误必须明确说明校验失败：${job.error}`);
  assertUntouchedV1(pluginDir);
  assert.equal(updater.status().history[0].status, 'failed');
  assert.equal(updater.status().history[0].rollbackable, false);
});

test('SHA256 更新完整性：下载到半包/截断包必须拒绝安装且明确报错', async (t) => {
  const { pluginDir, stateDir } = v1PluginInstall(t, 'sha-trunc');
  const full = makeTgz(PLUGIN_FILES('2.0.0'));
  const half = full.subarray(0, Math.floor(full.length / 2));
  assert.ok(half.length > 0 && half.length < full.length);
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: true, sha256: sha256Hex(full) }),
    download: async (url, dest) => { writeFileSync(dest, half); return { bytes: half.length, total: full.length }; },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'failed', '半包绝不能进入安装');
  assert.match(String(job.error), /SHA256|校验|不完整|截断/i, `错误必须明确：${job.error}`);
  assertUntouchedV1(pluginDir);
});

test('SHA256 更新完整性：校验值不匹配（期望值本身不对）必须拒绝并带 expected/actual', async (t) => {
  const { pluginDir, stateDir } = v1PluginInstall(t, 'sha-mismatch');
  const tgz = makeTgz(PLUGIN_FILES('2.0.0'));
  const wrong = '0'.repeat(64);
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: true, sha256: wrong }),
    download: async (url, dest) => { writeFileSync(dest, tgz); return { bytes: tgz.length, total: tgz.length }; },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'failed');
  assert.match(String(job.error), new RegExp(`SHA256.*${wrong}.*${sha256Hex(tgz)}`, 'i'), `错误应同时给出期望与实际值：${job.error}`);
  assertUntouchedV1(pluginDir);
});

test('SHA256 更新完整性：旧版本 Release 无校验值时允许更新但如实提示未校验', async (t) => {
  const { pluginDir, stateDir } = v1PluginInstall(t, 'sha-legacy');
  const tgz = makeTgz(PLUGIN_FILES('2.0.0'));
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: false }),
    download: async (url, dest) => { writeFileSync(dest, tgz); return { bytes: tgz.length, total: tgz.length }; },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'done', `旧版本无校验值应允许继续：${job.error}`);
  assert.equal(job.detail.checksumVerified, false);
  assert.match(String(job.detail.checksumNote), /SHA256|校验/);
  assert.equal(job.detail.sha256, sha256Hex(tgz));
  assert.equal(readFileSync(join(pluginDir, 'lib/index.js'), 'utf8'), '// index 2.0.0\n');
  const h = updater.status().history[0];
  assert.equal(h.checksumVerified, false);
  assert.match(String(h.checksumNote), /SHA256|校验/);
});

test('SHA256 更新完整性：无法获取校验值（非 404）时必须拒绝安装', async (t) => {
  const { pluginDir, stateDir } = v1PluginInstall(t, 'sha-fetch-fail');
  const tgz = makeTgz(PLUGIN_FILES('2.0.0'));
  const updater = createPluginUpdater({
    pluginDir,
    currentVersion: '1.0.0',
    stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => { throw new Error('HTTP 500'); },
    download: async (url, dest) => { writeFileSync(dest, tgz); return { bytes: tgz.length, total: tgz.length }; },
  });
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'failed');
  assert.match(String(job.error), /校验.*(获取|拒绝)|无法获取.*校验/);
  assertUntouchedV1(pluginDir);
});

test('SHA256 更新完整性：parseChecksumFile 支持裸哈希与 sha256sum 双列格式，拒绝非法内容', async () => {
  const hex = 'a'.repeat(64);
  assert.equal(parseChecksumFile(hex), hex);
  assert.equal(parseChecksumFile(`  ${hex.toUpperCase()}  dsh-plugin-workbuddy-2.0.0.tgz\n`), hex);
  assert.equal(parseChecksumFile(`sha256:${hex}\n`), hex);
  assert.throws(() => parseChecksumFile(''), /校验值/);
  assert.throws(() => parseChecksumFile('a'.repeat(63)), /校验值/);
  assert.throws(() => parseChecksumFile('z'.repeat(64)), /校验值/);
});

test('downloadWithCurl：resumeExisting=true 复用已有半包，首次 GET 就带 Range；完整文件不再重复下载', async (t) => {
  const { createServer } = await import('node:http');
  const payload = Buffer.alloc(8192);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 37) % 251;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, range: String(req.headers.range || '') });
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(payload.length), 'accept-ranges': 'bytes' });
      res.end();
      return;
    }
    const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''));
    if (m) {
      const start = Number(m[1]);
      res.writeHead(206, {
        'content-length': String(payload.length - start),
        'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        'accept-ranges': 'bytes',
      });
      res.end(payload.subarray(start));
      return;
    }
    res.writeHead(200, { 'content-length': String(payload.length), 'accept-ranges': 'bytes' });
    res.end(payload);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { try { server.closeAllConnections?.(); } catch { /* ignore */ } server.close(resolve); }));
  const { port } = server.address();

  const dest = join(tempDir(t, 'curl-resume-existing'), 'partial.bin');
  writeFileSync(dest, payload.subarray(0, 1024));
  const dl = await downloadWithCurl(`http://127.0.0.1:${port}/pkg.tgz`, dest, {
    timeoutMs: 10_000, retries: 1, retryDelayMs: 50, resumeExisting: true,
  });
  assert.equal(dl.bytes, payload.length);
  assert.deepEqual(readFileSync(dest), payload);
  assert.ok(requests.some((r) => r.method === 'GET' && /^bytes=1024-$/.test(r.range)),
    `跨进程复用半包时第一次 GET 就必须带 Range，实际请求：${JSON.stringify(requests)}`);

  const fullDest = join(tempDir(t, 'curl-resume-complete'), 'complete.bin');
  writeFileSync(fullDest, payload);
  const before = requests.length;
  const dl2 = await downloadWithCurl(`http://127.0.0.1:${port}/pkg.tgz`, fullDest, {
    timeoutMs: 10_000, resumeExisting: true,
  });
  assert.equal(dl2.bytes, payload.length);
  assert.deepEqual(readFileSync(fullDest), payload);
  assert.equal(requests.slice(before).some((r) => r.method === 'GET'), false, '已有完整缓存不应再发 GET 重下');
});

test('跨进程断点续传：同一 URL/版本复用半包，成功后清理；不同 URL/版本目录隔离', async (t) => {
  const { pluginDir, stateDir } = v1PluginInstall(t, 'resume-cross');
  const full = makeTgz(PLUGIN_FILES('2.0.0'));
  const half = full.subarray(0, Math.floor(full.length / 2));
  const expected = sha256Hex(full);
  const tmpRoot = join(stateDir, 'tmp');
  const latest = pluginRelease('2.0.0').latest;
  const target = releaseDownloadTarget(detectInstallLayout({ pluginDir }), latest);
  const cacheDir = downloadCacheDir(tmpRoot, { url: target.url, version: '2.0.0', assetName: target.assetName });
  assert.equal(cacheDir, downloadCacheDir(tmpRoot, { url: target.url, version: '2.0.0', assetName: target.assetName }));
  assert.notEqual(cacheDir, downloadCacheDir(tmpRoot, { url: target.url, version: '2.0.1', assetName: target.assetName }), '不同版本必须隔离');
  assert.notEqual(cacheDir, downloadCacheDir(tmpRoot, { url: `${target.url}?mirror=2`, version: '2.0.0', assetName: target.assetName }), '不同 URL 必须隔离');

  let firstDest = '';
  const updater1 = createPluginUpdater({
    pluginDir, currentVersion: '1.0.0', stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: true, sha256: expected }),
    download: async (url, dest, opts) => {
      firstDest = dest;
      assert.equal(opts.resumeExisting, true);
      writeFileSync(dest, half);
      throw new Error('网络中断（模拟进程退出）');
    },
  });
  updater1.startUpdate();
  const job1 = await updater1.whenIdle();
  assert.equal(job1.status, 'failed');
  assert.equal(firstDest, join(cacheDir, 'archive.bin'));
  assert.equal(readFileSync(firstDest).length, half.length, '下载失败必须保留半包供下次续传');

  let secondDest = '';
  let sawExisting = 0;
  const updater2 = createPluginUpdater({
    pluginDir, currentVersion: '1.0.0', stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: true, sha256: expected }),
    download: async (url, dest, opts) => {
      secondDest = dest;
      assert.equal(opts.resumeExisting, true);
      const existing = existsSync(dest) ? readFileSync(dest) : Buffer.alloc(0);
      sawExisting = existing.length;
      const merged = Buffer.concat([existing, full.subarray(existing.length)]);
      writeFileSync(dest, merged);
      return { bytes: merged.length, total: full.length };
    },
  });
  updater2.startUpdate();
  const job2 = await updater2.whenIdle();
  assert.equal(job2.status, 'done', `第二次应续传成功：${job2.error}`);
  assert.equal(secondDest, firstDest, '重启后必须定位到同一个按 URL/版本隔离的目录');
  assert.equal(sawExisting, half.length, '第二次必须复用第一次留下的半包，只补后半段');
  assert.equal(existsSync(cacheDir), false, '安装成功后必须清理下载缓存');
  assert.equal(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version, '2.0.0');
});

test('跨进程断点续传：SHA256 校验失败的包立即作废，下一次不得复用', async (t) => {
  const { pluginDir, stateDir } = v1PluginInstall(t, 'resume-bad-hash');
  const full = makeTgz(PLUGIN_FILES('2.0.0'));
  const tampered = Buffer.from(full);
  tampered[tampered.length - 1] ^= 0xff;
  const expected = sha256Hex(full);
  const target = releaseDownloadTarget(detectInstallLayout({ pluginDir }), pluginRelease('2.0.0').latest);
  const cacheDir = downloadCacheDir(join(stateDir, 'tmp'), { url: target.url, version: '2.0.0', assetName: target.assetName });

  const updater1 = createPluginUpdater({
    pluginDir, currentVersion: '1.0.0', stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: true, sha256: expected }),
    download: async (url, dest) => { writeFileSync(dest, tampered); return { bytes: tampered.length, total: tampered.length }; },
  });
  updater1.startUpdate();
  const job1 = await updater1.whenIdle();
  assert.equal(job1.status, 'failed');
  assert.match(String(job1.error), /SHA256/i);
  assert.equal(existsSync(cacheDir), false, '校验失败的坏包必须立即删除，不能留在缓存里');

  let reusedBad = false;
  const updater2 = createPluginUpdater({
    pluginDir, currentVersion: '1.0.0', stateDir,
    releaseUpdate: async () => pluginRelease('2.0.0'),
    fetchChecksum: async () => ({ found: true, sha256: expected }),
    download: async (url, dest) => {
      if (existsSync(dest)) reusedBad = true;
      writeFileSync(dest, full);
      return { bytes: full.length, total: full.length };
    },
  });
  updater2.startUpdate();
  const job2 = await updater2.whenIdle();
  assert.equal(job2.status, 'done', `重新下载好包应成功：${job2.error}`);
  assert.equal(reusedBad, false, '下一次必须从头下载，绝不复用校验失败的包');
});

test('断点续传缓存清理：删过期与旧式遗留目录，按数量淘汰最旧，保留当前目录', (t) => {
  const root = tempDir(t, 'resume-prune');
  const tmpRoot = join(root, 'tmp');
  const downloads = join(tmpRoot, 'downloads');
  const mk = (dir, ageMs) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'archive.bin'), 'x');
    const when = new Date(Date.now() - ageMs);
    utimesSync(dir, when, when);
  };
  const expired = join(downloads, 'expired');
  const keep = join(downloads, 'keep');
  const older = join(downloads, 'older');
  const newer = join(downloads, 'newer');
  const legacy = join(tmpRoot, 'dl-legacy');
  mk(expired, DOWNLOAD_CACHE_TTL_MS + 60_000);
  mk(keep, DOWNLOAD_CACHE_TTL_MS + 60_000);
  mk(older, 5_000);
  mk(newer, 1_000);
  mk(legacy, DOWNLOAD_CACHE_TTL_MS + 60_000);

  const removed = pruneDownloadCache(tmpRoot, { keepDir: keep, maxEntries: 1 });
  assert.equal(removed, 3);
  assert.equal(existsSync(expired), false, '过期目录应清理');
  assert.equal(existsSync(legacy), false, '旧版 mkdtemp 遗留目录过期后应清理');
  assert.equal(existsSync(keep), true, '当前正在使用的目录不能被清理');
  assert.equal(existsSync(older), false, '超过保留数量时淘汰最旧的');
  assert.equal(existsSync(newer), true, '保留较新的缓存');
  assert.ok(statSync(downloads).isDirectory());
});

test('downloadWithCurl：首次连接中断后自动用 Range 断点续传补齐文件', async (t) => {
  const { createServer } = await import('node:http');
  const payload = Buffer.alloc(8192);
  for (let i = 0; i < payload.length; i += 1) payload[i] = (i * 31) % 251;
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, range: String(req.headers.range || '') });
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(payload.length), 'accept-ranges': 'bytes' });
      res.end();
      return;
    }
    const m = /^bytes=(\d+)-$/.exec(String(req.headers.range || ''));
    if (m) {
      const start = Number(m[1]);
      res.writeHead(206, {
        'content-length': String(payload.length - start),
        'content-range': `bytes ${start}-${payload.length - 1}/${payload.length}`,
        'accept-ranges': 'bytes',
      });
      res.end(payload.subarray(start));
      return;
    }
    res.writeHead(200, { 'content-length': String(payload.length), 'accept-ranges': 'bytes' });
    res.write(payload.subarray(0, 1024));
    setTimeout(() => { try { res.socket.destroy(); } catch { /* ignore */ } }, 20);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => { try { server.closeAllConnections?.(); } catch { /* ignore */ } server.close(resolve); }));
  const { port } = server.address();
  const dest = join(tempDir(t, 'curl-resume'), 'full.bin');
  const dl = await downloadWithCurl(`http://127.0.0.1:${port}/pkg.tgz`, dest, { timeoutMs: 10_000, retries: 2, retryDelayMs: 100 });
  assert.equal(dl.bytes, payload.length);
  assert.deepEqual(readFileSync(dest), payload, '续传后的文件必须与原始内容逐字节一致');
  assert.ok(requests.some((r) => r.method === 'GET' && /^bytes=1024-$/.test(r.range)),
    `第二次 GET 必须带 Range 从断点续传，实际请求：${JSON.stringify(requests)}`);
});

test('downloadWithCurl：服务端声明的 Content-Length 大于实际发送（半包）时必须失败而不是当成功', async (t) => {
  const { createServer } = await import('node:http');
  const server = createServer((req, res) => {
    const full = Buffer.from('x'.repeat(4096));
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(full.length), 'content-type': 'application/octet-stream' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-length': String(full.length), 'content-type': 'application/octet-stream' });
    res.write(full.subarray(0, 512));
    res.socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const dest = join(tempDir(t, 'curl-half'), 'half.bin');
  await assert.rejects(
    downloadWithCurl(`http://127.0.0.1:${port}/pkg.tgz`, dest, { timeoutMs: 10_000 }),
    /下载失败|不完整|重新传输|transfer closed|partial file/i,
  );
});

test('跨进程续传文件锁：两个进程同时下同一 URL/版本不会并发写坏缓存', { timeout: 60_000 }, async (t) => {
  const { createServer } = await import('node:http');
  // 确定性伪随机种子：内容不可压缩，保证两个进程真的会在下载窗口内重叠
  const big = Buffer.alloc(128 * 1024);
  let seed = 0x12345678;
  for (let i = 0; i < big.length; i += 1) {
    seed ^= (seed << 13) >>> 0;
    seed ^= seed >>> 17;
    seed ^= (seed << 5) >>> 0;
    seed >>>= 0;
    big[i] = seed & 0xff;
  }
  const full = makeTgz({ ...PLUGIN_FILES('2.0.0'), 'lib/pad.bin': big });
  const expected = sha256Hex(full);
  let activeGets = 0;
  let maxActiveGets = 0;
  let totalGets = 0;
  const timers = new Set();
  const server = createServer((req, res) => {
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'content-length': String(full.length), 'accept-ranges': 'bytes' });
      res.end();
      return;
    }
    totalGets += 1;
    activeGets += 1;
    maxActiveGets = Math.max(maxActiveGets, activeGets);
    res.writeHead(200, { 'content-length': String(full.length), 'accept-ranges': 'bytes' });
    let offset = 0;
    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      activeGets -= 1;
    };
    res.on('close', finish);
    res.on('finish', finish);
    const timer = setInterval(() => {
      if (res.destroyed) { clearInterval(timer); timers.delete(timer); finish(); return; }
      const next = full.subarray(offset, offset + 4096);
      if (!next.length) { clearInterval(timer); timers.delete(timer); res.end(); return; }
      offset += next.length;
      res.write(next);
    }, 8);
    timers.add(timer);
    res.on('close', () => { clearInterval(timer); timers.delete(timer); });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    for (const timer of timers) clearInterval(timer);
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}/dsh-plugin-workbuddy-2.0.0.tgz`;
  const root = tempDir(t, 'concurrent-lock');
  const stateDir = join(root, 'state');
  const pluginDirs = [join(root, 'p1'), join(root, 'p2')];
  for (const pluginDir of pluginDirs) {
    writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.0.0' }, {
      'lib/index.js': '// index 1.0.0\n',
      'lib/client.js': '// client 1.0.0\n',
      'cordis.patch.yml': 'plugins: []\n',
    });
  }
  const moduleUrl = pathToFileURL(join(process.cwd(), 'dsh-plugin', 'lib', 'plugin-update.mjs')).href;
  const childScript = join(root, 'update-child.mjs');
  writeFileSync(childScript, `
    import { createPluginUpdater } from ${JSON.stringify(moduleUrl)};
    const cfg = JSON.parse(process.argv[2]);
    const latest = {
      tag: 'v2.0.0', version: '2.0.0',
      assetName: 'dsh-plugin-workbuddy-2.0.0.tgz',
      assetUrl: cfg.url,
      checksumUrl: cfg.url + '.sha256',
      notes: '', url: '',
    };
    const updater = createPluginUpdater({
      pluginDir: cfg.pluginDir, currentVersion: '1.0.0', stateDir: cfg.stateDir,
      releaseUpdate: async () => ({ ok: true, currentVersion: '1.0.0', hasUpdate: true, latest }),
      fetchChecksum: async () => ({ found: true, sha256: cfg.sha }),
      log: () => {},
    });
    updater.startUpdate();
    const job = await updater.whenIdle();
    process.stdout.write(JSON.stringify({ status: job.status, error: job.error || '', detail: job.detail }) + '\\n');
    process.exit(0);
  `, 'utf8');
  const runChild = (pluginDir) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childScript, JSON.stringify({ pluginDir, stateDir, url, sha: expected })], {
      cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) { reject(new Error(`child exit ${code}: ${err || out}`)); return; }
      try { resolve(JSON.parse(out.trim().split(/\r?\n/).pop())); } catch (e) { reject(new Error(`child 输出无法解析：${out} / ${err}`, { cause: e })); }
    });
  });
  const [a, b] = await Promise.all(pluginDirs.map((dir) => runChild(dir)));
  assert.equal(a.status, 'done', `进程 1 应更新成功：${a.error}`);
  assert.equal(b.status, 'done', `进程 2 应更新成功：${b.error}`);
  assert.equal(maxActiveGets, 1, `同一 URL/版本同一时刻只允许一个下载（实际 maxActiveGets=${maxActiveGets}，totalGets=${totalGets}）`);
  assert.equal(totalGets, 2, '两个进程应各下载一次，不能互相踩坏后反复重试');
  for (const pluginDir of pluginDirs) {
    assert.equal(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version, '2.0.0');
    assert.equal(readFileSync(join(pluginDir, 'lib/index.js'), 'utf8'), '// index 2.0.0\n');
    assert.equal(readFileSync(join(pluginDir, 'lib/pad.bin')).equals(big), true);
  }
  const downloads = join(stateDir, 'tmp', 'downloads');
  if (existsSync(downloads)) {
    const leftovers = [];
    for (const name of readdirSync(downloads)) {
      if (name.endsWith('.lock')) leftovers.push(name);
    }
    assert.deepEqual(leftovers, [], `成功后不应残留锁文件：${leftovers.join(', ')}`);
  }
});

test('跨进程下载锁：死进程遗留锁可回收，活锁未释放时超时报错而不是并发写', async (t) => {
  const root = tempDir(t, 'lock-primitive');
  const dir = join(root, 'cache-dir');
  mkdirSync(root, { recursive: true });
  const lockFile = `${dir}.lock`;
  // 模拟崩溃进程留下的锁：pid 不存在（立即回收）
  writeFileSync(lockFile, JSON.stringify({ pid: 2147483646, at: Date.now(), token: 'dead' }), 'utf8');
  const taken = await acquireDownloadLock(dir, { timeoutMs: 500, pollMs: 10 });
  assert.equal(readFileSync(lockFile, 'utf8').includes('"pid"'), true);
  // 另一个等待者持锁超时：必须报错，不能抢锁并发写
  await assert.rejects(
    acquireDownloadLock(dir, { timeoutMs: 80, pollMs: 10 }),
    /另一个更新进程正在下载同一版本|等待超时/,
  );
  taken.release();
  assert.equal(existsSync(lockFile), false, '释放后锁文件必须被删除');
});

test('跨进程下载锁：pid 存活但心跳过期（pid 被复用）可回收且更新不写坏缓存；持有中心跳持续刷新', async (t) => {
  // ── ① 锁原语：活 pid + 心跳过期 61s + 旧启动标识 → 必须立即回收
  const root = tempDir(t, 'lock-pid-reuse');
  const dir = join(root, 'cache-dir');
  const lockFile = `${dir}.lock`;
  mkdirSync(root, { recursive: true });
  writeFileSync(lockFile, JSON.stringify({
    pid: process.pid,
    startedAt: Date.now() - 24 * 3600_000,
    heartbeatAt: Date.now() - 61_000,
    at: Date.now() - 61_000,
    token: 'reused-pid-old-owner',
  }), 'utf8');
  const t0 = Date.now();
  const taken = await acquireDownloadLock(dir, { timeoutMs: 500, pollMs: 10, heartbeatMs: 30 });
  assert.ok(Date.now() - t0 < 250, `心跳过期锁应立刻回收（实际等 ${Date.now() - t0}ms）`);
  const first = JSON.parse(readFileSync(lockFile, 'utf8'));
  assert.equal(first.pid, process.pid, '锁文件必须写入持有者 pid');
  assert.ok(Number.isFinite(first.startedAt), '锁文件必须写入进程启动标识 startedAt');
  assert.ok(Number.isFinite(first.heartbeatAt), '锁文件必须写入心跳时间 heartbeatAt');
  assert.notEqual(first.token, 'reused-pid-old-owner', '回收后必须由新持有者写新 token');
  await new Promise((r) => setTimeout(r, 90));
  const second = JSON.parse(readFileSync(lockFile, 'utf8'));
  assert.ok(second.heartbeatAt > first.heartbeatAt, '持有期间必须持续刷新心跳');
  // 正常持有期间，第二个等待者仍被串行挡住直到超时
  await assert.rejects(
    acquireDownloadLock(dir, { timeoutMs: 80, pollMs: 10 }),
    /另一个更新进程正在下载同一版本|等待超时/,
  );
  taken.release();
  assert.equal(existsSync(lockFile), false, '释放后锁文件必须删除');

  // ── ② 真实更新器：目标缓存目录上有“活 pid + 过期心跳”的锁时能回收并完成更新，不写坏产物
  const stateDir = join(root, 'state');
  const pluginDir = join(root, 'plugin');
  writePkg(pluginDir, { name: 'dsh-plugin-workbuddy', version: '1.0.0' }, {
    'lib/index.js': '// index 1.0.0\n',
    'lib/client.js': '// client 1.0.0\n',
    'cordis.patch.yml': 'plugins: []\n',
  });
  const url = 'https://example.invalid/dsh-plugin-workbuddy-2.0.0.tgz';
  const tgz = makeTgz(PLUGIN_FILES('2.0.0'));
  const asset = 'dsh-plugin-workbuddy-2.0.0.tgz';
  const cacheDir = downloadCacheDir(join(stateDir, 'tmp'), { url, version: '2.0.0', assetName: asset });
  mkdirSync(join(stateDir, 'tmp', 'downloads'), { recursive: true });
  writeFileSync(`${cacheDir}.lock`, JSON.stringify({
    pid: process.pid,
    startedAt: Date.now() - 24 * 3600_000,
    heartbeatAt: Date.now() - 61_000,
    at: Date.now() - 61_000,
    token: 'reused-before-update',
  }), 'utf8');
  const updater = createPluginUpdater({
    pluginDir, currentVersion: '1.0.0', stateDir, cleanupIntervalMs: 0,
    releaseUpdate: async () => ({
      ok: true, currentVersion: '1.0.0', hasUpdate: true,
      latest: { tag: 'v2.0.0', version: '2.0.0', assetName: asset, assetUrl: url, checksumUrl: `${url}.sha256`, notes: '', url: '' },
    }),
    fetchChecksum: async () => ({ found: true, sha256: sha256Hex(tgz) }),
    download: async (_u, dest) => { writeFileSync(dest, tgz); return { bytes: tgz.length, total: tgz.length }; },
    log: () => {},
  });
  t.after(() => updater.stopCleanup?.());
  updater.startUpdate();
  const job = await updater.whenIdle();
  assert.equal(job.status, 'done', `回收过期心跳锁后更新应完成：${job.error}`);
  assert.equal(JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8')).version, '2.0.0');
  assert.equal(readFileSync(join(pluginDir, 'lib/index.js'), 'utf8'), '// index 2.0.0\n');
  assert.equal(existsSync(`${cacheDir}.lock`), false, '更新成功后不应残留锁文件');
});

test('断点续传缓存清理：周期性自动触发，不依赖开始更新；不删其它进程正在锁定的目录', async (t) => {
  const root = tempDir(t, 'resume-periodic');
  const stateDir = join(root, 'state');
  const tmpRoot = join(stateDir, 'tmp');
  const downloads = join(tmpRoot, 'downloads');
  const mk = (dir, ageMs) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'archive.bin'), 'x');
    const when = new Date(Date.now() - ageMs);
    utimesSync(dir, when, when);
  };
  const expired = join(downloads, 'periodic-expired');
  const locked = join(downloads, 'periodic-locked');
  const legacy = join(tmpRoot, 'dl-periodic-legacy');
  mk(expired, DOWNLOAD_CACHE_TTL_MS + 60_000);
  mk(locked, DOWNLOAD_CACHE_TTL_MS + 60_000);
  mk(legacy, DOWNLOAD_CACHE_TTL_MS + 60_000);
  writeFileSync(`${locked}.lock`, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'other-process' }), 'utf8');

  const updater = createPluginUpdater({
    pluginDir: join(root, 'plugin'),
    currentVersion: '1.0.0',
    stateDir,
    cleanupIntervalMs: 30,
    releaseUpdate: async () => ({ ok: false }),
    fetchChecksum: async () => ({ found: false }),
    download: async () => ({}),
    log: () => {},
  });
  t.after(() => updater.stopCleanup?.());
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && (existsSync(expired) || existsSync(legacy))) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(existsSync(expired), false, '周期清理应删除过期缓存目录（未开始任何更新）');
  assert.equal(existsSync(legacy), false, '周期清理应删除过期旧式遗留目录');
  assert.equal(existsSync(locked), true, '其它进程持有有效锁的缓存目录不能被清理');
  rmSync(`${locked}.lock`, { force: true });
  updater.stopCleanup?.();
});

test('周期清理定时器可由 stopCleanup 停掉：插件卸载后不再触发清理', async (t) => {
  const root = tempDir(t, 'resume-stop-cleanup');
  const stateDir = join(root, 'state');
  const tmpRoot = join(stateDir, 'tmp');
  const downloads = join(tmpRoot, 'downloads');
  const expiredDir = (name) => {
    const dir = join(downloads, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'archive.bin'), 'x');
    const when = new Date(Date.now() - DOWNLOAD_CACHE_TTL_MS - 60_000);
    utimesSync(dir, when, when);
    return dir;
  };
  const updater = createPluginUpdater({
    pluginDir: join(root, 'plugin'),
    currentVersion: '1.0.0',
    stateDir,
    cleanupIntervalMs: 25,
    releaseUpdate: async () => ({ ok: false }),
    fetchChecksum: async () => ({ found: false }),
    download: async () => ({}),
    log: () => {},
  });
  t.after(() => updater.stopCleanup?.());
  // 先证明定时器本身确实在跑
  const first = expiredDir('before-stop');
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline && existsSync(first)) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(existsSync(first), false, '定时器应先正常触发一次清理');
  updater.stopCleanup();
  // 停止后再造一个过期目录：超过多个周期也不能被清掉
  const second = expiredDir('after-stop');
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(existsSync(second), true, 'stopCleanup 之后定时器必须已被清除，不再触发清理');
  assert.doesNotThrow(() => updater.stopCleanup(), 'stopCleanup 重复调用必须幂等');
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
