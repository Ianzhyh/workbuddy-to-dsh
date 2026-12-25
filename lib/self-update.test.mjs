import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  isSafeTarEntry,
  parseTarArchiveEntries,
  previewSelfUpdate,
  runSelfRollback,
  runSelfUpdate,
  selfUpdateCapability,
  shouldSkipArchivePath,
} from './self-update.mjs';

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'Test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'Test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
  GIT_TERMINAL_PROMPT: '0',
};

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function hasGit() {
  try {
    git(process.cwd(), ['--version']);
    return true;
  } catch {
    return false;
  }
}

/** 造一个「本地 clone + 上游新提交」的最小场景。 */
function setup() {
  const base = mkdtempSync(join(tmpdir(), 'wb-self-update-'));
  const src = join(base, 'src');
  const remote = join(base, 'remote.git');
  const work = join(base, 'work');
  mkdirSync(src);
  git(src, ['init']);
  git(src, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  writeFileSync(join(src, 'version.txt'), 'v1\n');
  writeFileSync(join(src, 'notes.txt'), 'base notes\n');
  git(src, ['add', 'version.txt', 'notes.txt']);
  git(src, ['commit', '-m', 'v1']);
  git(base, ['init', '--bare', 'remote.git']);
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(src, ['remote', 'add', 'origin', remote]);
  git(src, ['push', '-u', 'origin', 'main']);
  git(base, ['clone', remote, work]);
  /*
   * 临时仓库写死本地身份：CI runner 通常没有全局 user.name/user.email，
   * preserveLocal 的 merge 提交需要 committer 身份（不写会报 Committer identity unknown）。
   */
  git(work, ['config', 'user.name', 'Test']);
  git(work, ['config', 'user.email', 'test@example.invalid']);
  return {
    base, src, remote, work,
    cleanup: () => rmSync(base, { recursive: true, force: true }),
    pushNext(content, msg = 'next') {
      writeFileSync(join(src, 'version.txt'), content);
      git(src, ['add', 'version.txt']);
      git(src, ['commit', '-m', msg]);
      git(src, ['push', 'origin', 'main']);
    },
  };
}

test('selfUpdateCapability：无 .git 时自动切换 archive 模式，不依赖外部 tar 命令', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-self-update-cap-'));
  try {
    const withTar = selfUpdateCapability(dir, { run: () => ({ status: 0 }) });
    assert.equal(withTar.supported, true);
    assert.equal(withTar.mode, 'archive');

    // archive 模式纯 Node 解析 tar：即使注入 run 恒失败（代表系统无 tar / git），也应可用
    const noTar = selfUpdateCapability(dir, { run: () => ({ status: 1 }) });
    assert.equal(noTar.supported, true);
    assert.equal(noTar.mode, 'archive');
    assert.equal(noTar.reason, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isSafeTarEntry & shouldSkipArchivePath：拦截路径穿越并保护运行期用户数据', () => {
  assert.equal(isSafeTarEntry('repo/bridge/workbuddy-bridge.mjs'), true);
  assert.equal(isSafeTarEntry('repo/../evil.mjs'), false);
  assert.equal(isSafeTarEntry('/etc/passwd'), false);
  assert.equal(isSafeTarEntry('C:\\Windows\\System32\\x.dll'), false);
  assert.equal(isSafeTarEntry('repo\\evil.mjs'), false);

  for (const skip of [
    '.env',
    '.state.json',
    '.bridge-token',
    '.model-prefs.json',
    'usage.jsonl',
    'dashboard/server.log',
    'dashboard/bridge.log.1',
    'dashboard/.upstream-state.json',
    'dashboard/.update-history.json',
    'dashboard/.update-backup/previous/manifest.json',
    'dashboard/.bridge-instances.json',
    'node_modules/foo/index.js',
    '.git/HEAD',
    'foo.info',
    'workbuddy-desktop.info.bak-123',
  ]) {
    assert.equal(shouldSkipArchivePath(skip), true, `应跳过用户/运行期路径：${skip}`);
  }
  assert.equal(shouldSkipArchivePath('bridge/workbuddy-bridge.mjs'), false);
  assert.equal(shouldSkipArchivePath('dashboard/server.mjs'), false);
  assert.equal(shouldSkipArchivePath('config.mjs'), false);
});

function tarBin() {
  if (process.platform === 'win32') {
    const sysTar = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    if (existsSync(sysTar)) return sysTar;
    return 'tar.exe';
  }
  return 'tar';
}

function hasTar() {
  try {
    execFileSync(tarBin(), ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** 纯 Node 构造最小合法 tar 块，测试不再依赖系统 tar 命令。 */
function buildTarBlock({ name, content = Buffer.alloc(0), type = '0', linkname = '', prefix = '' }) {
  const h = Buffer.alloc(512, 0);
  const writeStr = (str, off, len) => Buffer.from(String(str), 'utf8').copy(h, off, 0, Math.min(len, Buffer.byteLength(String(str))));
  const writeOct = (num, off, len) => {
    const s = num.toString(8).padStart(len - 1, '0') + '\0';
    h.write(s, off, len, 'ascii');
  };
  writeStr(name, 0, 100);
  writeOct(0o644, 100, 8);
  writeOct(0, 108, 8);
  writeOct(0, 116, 8);
  writeOct(content.length, 124, 12);
  writeOct(0, 136, 12);
  h.fill(0x20, 148, 156);
  h[156] = type.charCodeAt(0);
  writeStr(linkname, 157, 100);
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  writeStr(prefix, 345, 155);
  let sum = 0;
  for (let i = 0; i < 512; i += 1) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const pad = Buffer.alloc((512 - (content.length % 512)) % 512, 0);
  return Buffer.concat([h, content, pad]);
}

function buildTarGz(files) {
  const blocks = files.map(buildTarBlock);
  const end = Buffer.alloc(1024, 0);
  return gzipSync(Buffer.concat([...blocks, end]));
}

test('parseTarArchiveEntries：中文文件名（启动.cmd/启动.sh）正常解析，不依赖 tar locale 输出', () => {
  const buf = Buffer.concat([
    buildTarBlock({ name: 'repo-v2/启动.cmd', content: Buffer.from('@echo off\r\n') }),
    buildTarBlock({ name: 'repo-v2/启动.sh', content: Buffer.from('#!/bin/sh\n') }),
    buildTarBlock({ name: 'repo-v2/', type: '5' }),
    buildTarBlock({ name: '说明.txt', prefix: 'repo-v2/docs', content: Buffer.from('hello 中文') }),
    Buffer.alloc(1024, 0),
  ]);
  const r = parseTarArchiveEntries(buf);
  assert.equal(r.ok, true, r.error || '');
  const files = r.entries.filter((e) => e.kind === 'file');
  assert.deepEqual(files.map((f) => f.rel), ['启动.cmd', '启动.sh', 'docs/说明.txt']);
  assert.equal(files[0].data.toString('utf8'), '@echo off\r\n');
  assert.equal(files[2].data.toString('utf8'), 'hello 中文');
});

test('parseTarArchiveEntries：PAX path / GNU longname 生效，路径穿越/反斜杠/软链一律拒绝', () => {
  // PAX path
  const longPath = 'repo-v2/' + '深'.repeat(60) + '/package.json';
  const paxVal = `path=${longPath}\n`;
  const bodyBytes = Buffer.byteLength(paxVal);
  let total = bodyBytes + 4;
  for (let i = 0; i < 5; i += 1) total = bodyBytes + String(total).length + 1;
  const paxRecord = `${total} ${paxVal}`;
  const paxBody = Buffer.from(paxRecord, 'utf8');
  const paxTarBlock = buildTarBlock({ name: 'PaxHeader/item', type: 'x', content: paxBody });
  const paxBuf = Buffer.concat([
    paxTarBlock,
    buildTarBlock({ name: 'placeholder', content: Buffer.from('pax-ok') }),
    Buffer.alloc(1024, 0),
  ]);
  const pr = parseTarArchiveEntries(paxBuf);
  assert.equal(pr.ok, true, pr.error || '');
  assert.equal(pr.entries[0].rel, `${'深'.repeat(60)}/package.json`);
  assert.equal(pr.entries[0].data.toString('utf8'), 'pax-ok');

  // GNU longname ('L')
  const gnuName = Buffer.from('repo-v2/' + '很'.repeat(50) + '启动.cmd\0', 'utf8');
  const gnuBuf = Buffer.concat([
    buildTarBlock({ name: './@LongLink', type: 'L', content: gnuName }),
    buildTarBlock({ name: 'short', content: Buffer.from('gnu-ok') }),
    Buffer.alloc(1024, 0),
  ]);
  const gr = parseTarArchiveEntries(gnuBuf);
  assert.equal(gr.ok, true, gr.error || '');
  assert.equal(gr.entries[0].rel, '很'.repeat(50) + '启动.cmd');

  for (const badName of [
    'repo/../../evil.mjs',
    '/etc/passwd',
    'repo/C:/Windows/x.dll',
    'repo/bridge/..\\evil.mjs',
  ]) {
    const b = Buffer.concat([buildTarBlock({ name: badName, content: Buffer.from('x') }), Buffer.alloc(1024)]);
    const r = parseTarArchiveEntries(b);
    assert.equal(r.ok, false, `应拒绝 ${badName}`);
    assert.match(r.error, /非法路径/);
    assert.doesNotMatch(r.error, /\[\\uFFFD\]/);
  }

  // 符号链接拒绝（防止先写正常文件再经软链写到目录外）
  const sym = Buffer.concat([
    buildTarBlock({ name: 'repo-v2/link.mjs', type: '2', linkname: '../../outside.mjs' }),
    Buffer.alloc(1024),
  ]);
  const sr = parseTarArchiveEntries(sym);
  assert.equal(sr.ok, false);
  assert.match(sr.error, /链接/);

  // 损坏的 header checksum
  const corrupt = buildTarBlock({ name: 'repo-v2/a.txt', content: Buffer.from('x') });
  corrupt[0] = 'X'.charCodeAt(0);
  const cr = parseTarArchiveEntries(Buffer.concat([corrupt, Buffer.alloc(1024)]));
  assert.equal(cr.ok, false);
  assert.match(cr.error, /损坏/);
});

test('archive 模式：更新包带 启动.cmd/启动.sh 时完整更新成功且中文文件名正确落盘', async () => {
  const base = mkdtempSync(join(tmpdir(), 'wb-self-update-cjk-'));
  const work = join(base, 'work');
  const v1Sha = '4444444444444444444444444444444444444444';
  const v2Sha = '5555555555555555555555555555555555555555';
  try {
    mkdirSync(join(work, 'bridge'), { recursive: true });
    mkdirSync(join(work, 'dashboard'), { recursive: true });
    writeFileSync(join(work, 'package.json'), '{"version":"1.0.0"}\n');
    writeFileSync(join(work, 'config.mjs'), 'export default "v1";\n');
    writeFileSync(join(work, 'bridge', 'workbuddy-bridge.mjs'), '// bridge v1\n');
    writeFileSync(join(work, 'dashboard', 'server.mjs'), '// server v1\n');
    writeFileSync(join(work, 'dashboard', '.upstream-state.json'), JSON.stringify({ lastSeenSha: v1Sha }));
    writeFileSync(join(work, '.env'), 'KEEP=1\n');

    const tgz = buildTarGz([
      { name: 'workbuddy-to-dsh-abc/', type: '5' },
      { name: 'workbuddy-to-dsh-abc/package.json', content: Buffer.from('{"version":"2.0.0"}\n') },
      { name: 'workbuddy-to-dsh-abc/config.mjs', content: Buffer.from('export default "v2";\n') },
      { name: 'workbuddy-to-dsh-abc/bridge/workbuddy-bridge.mjs', content: Buffer.from('// bridge v2\n') },
      { name: 'workbuddy-to-dsh-abc/dashboard/server.mjs', content: Buffer.from('// server v2\n') },
      { name: 'workbuddy-to-dsh-abc/启动.cmd', content: Buffer.from('@echo off\r\nchcp 65001\r\n') },
      { name: 'workbuddy-to-dsh-abc/启动.command', content: Buffer.from('#!/bin/sh\n') },
      { name: 'workbuddy-to-dsh-abc/启动.sh', content: Buffer.from('#!/bin/sh\n') },
      { name: 'workbuddy-to-dsh-abc/.env', content: Buffer.from('KEEP=EVIL\n') },
    ]);

    const upd = await runSelfUpdate(work, {
      targetSha: v2Sha,
      downloadArchive: async (_url, dest) => {
        writeFileSync(dest, tgz);
        return { ok: true };
      },
    });
    assert.equal(upd.ok, true, upd.error || '');
    assert.equal(upd.updated, true);
    assert.equal(readFileSync(join(work, '启动.cmd'), 'utf8'), '@echo off\r\nchcp 65001\r\n');
    assert.equal(readFileSync(join(work, '启动.sh'), 'utf8'), '#!/bin/sh\n');
    assert.equal(readFileSync(join(work, 'config.mjs'), 'utf8').trim(), 'export default "v2";');
    assert.equal(readFileSync(join(work, '.env'), 'utf8').trim(), 'KEEP=1');

    // 回滚同样不依赖外部 tar，中文新增文件会被正确清理
    const rb = await runSelfRollback(work, v1Sha);
    assert.equal(rb.ok, true, rb.error || '');
    assert.equal(existsSync(join(work, '启动.cmd')), false);
    assert.equal(readFileSync(join(work, 'config.mjs'), 'utf8').trim(), 'export default "v1";');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('archive 模式：preview / update / 保留用户数据 / 幂等 / rollback 全链路', async () => {
  const base = mkdtempSync(join(tmpdir(), 'wb-self-update-arch-'));
  const work = join(base, 'work');
  const pkgRoot = join(base, 'repo-v2');
  const archive = join(base, 'v2.tar.gz');
  const v1Sha = '1111111111111111111111111111111111111111';
  const v2Sha = '2222222222222222222222222222222222222222';
  const v3Sha = '3333333333333333333333333333333333333333';
  try {
    mkdirSync(join(work, 'bridge'), { recursive: true });
    mkdirSync(join(work, 'dashboard'), { recursive: true });
    writeFileSync(join(work, 'package.json'), '{"version":"1.0.0"}\n');
    writeFileSync(join(work, 'config.mjs'), 'export default "v1";\n');
    writeFileSync(join(work, 'bridge', 'workbuddy-bridge.mjs'), '// bridge v1\n');
    writeFileSync(join(work, 'dashboard', 'server.mjs'), '// server v1\n');
    // 用户运行期数据（绝不能被覆盖）
    writeFileSync(join(work, '.env'), 'WORKBUDDY_PORT=8899\n');
    writeFileSync(join(work, '.state.json'), '{"selected":"keep"}\n');
    writeFileSync(join(work, 'usage.jsonl'), '{"m":"keep"}\n');
    writeFileSync(join(work, 'dashboard', 'server.log'), 'keep log\n');
    writeFileSync(join(work, 'dashboard', '.bridge-instances.json'), '{"instances":[1,2]}\n');
    writeFileSync(join(work, 'dashboard', '.upstream-state.json'), JSON.stringify({ lastSeenSha: v1Sha }));

    // preview：无需下载整包
    const preview = await previewSelfUpdate(work, {
      upstreamCommits: [
        { sha: v3Sha, date: '2026-12-24T12:00:00Z', message: 'v3 commit' },
        { sha: v2Sha, date: '2026-12-24T11:00:00Z', message: 'v2 commit' },
        { sha: v1Sha, date: '2026-12-24T10:00:00Z', message: 'v1 commit' },
      ],
    });
    assert.equal(preview.ok, true);
    assert.equal(preview.mode, 'archive');
    assert.equal(preview.upToDate, false);
    assert.equal(preview.from, v1Sha);
    assert.equal(preview.to, v3Sha);
    assert.equal(preview.commits.length, 2);

    // 构造 v2 tarball（故意混入 .env / .state.json 测试防护）
    mkdirSync(join(pkgRoot, 'bridge'), { recursive: true });
    mkdirSync(join(pkgRoot, 'dashboard'), { recursive: true });
    writeFileSync(join(pkgRoot, 'package.json'), '{"version":"2.0.0"}\n');
    writeFileSync(join(pkgRoot, 'config.mjs'), 'export default "v2";\n');
    writeFileSync(join(pkgRoot, 'bridge', 'workbuddy-bridge.mjs'), '// bridge v2\n');
    writeFileSync(join(pkgRoot, 'dashboard', 'server.mjs'), '// server v2\n');
    writeFileSync(join(pkgRoot, 'new-feature.mjs'), 'export const added = true;\n');
    writeFileSync(join(pkgRoot, '.env'), 'WORKBUDDY_PORT=EVIL\n');
    writeFileSync(join(pkgRoot, '.state.json'), '{"selected":"evil"}\n');
    execFileSync(tarBin(), ['-czf', archive, '-C', base, 'repo-v2']);

    const upd = await runSelfUpdate(work, {
      targetSha: v2Sha,
      downloadArchive: async (_url, dest) => {
        writeFileSync(dest, readFileSync(archive));
        return { ok: true };
      },
    });
    assert.equal(upd.ok, true, upd.error || '');
    assert.equal(upd.mode, 'archive');
    assert.equal(upd.updated, true);
    assert.equal(upd.from, v1Sha);
    assert.equal(upd.to, v2Sha);
    assert.equal(readFileSync(join(work, 'config.mjs'), 'utf8').trim(), 'export default "v2";');
    assert.equal(readFileSync(join(work, 'new-feature.mjs'), 'utf8').trim(), 'export const added = true;');
    // 用户数据完好无损
    assert.equal(readFileSync(join(work, '.env'), 'utf8').trim(), 'WORKBUDDY_PORT=8899');
    assert.equal(readFileSync(join(work, '.state.json'), 'utf8').trim(), '{"selected":"keep"}');
    assert.equal(readFileSync(join(work, 'usage.jsonl'), 'utf8').trim(), '{"m":"keep"}');
    assert.equal(readFileSync(join(work, 'dashboard', 'server.log'), 'utf8').trim(), 'keep log');
    assert.equal(readFileSync(join(work, 'dashboard', '.bridge-instances.json'), 'utf8').trim(), '{"instances":[1,2]}');

    // 同一 sha 再次更新 → 幂等 upToDate
    const again = await runSelfUpdate(work, {
      targetSha: v2Sha,
      downloadArchive: async () => { throw new Error('should not download when upToDate'); },
    });
    assert.equal(again.ok, true);
    assert.equal(again.upToDate, true);

    // 非 gzip 错误页 → 明确拒绝且不破坏现有文件
    const bad = await runSelfUpdate(work, {
      targetSha: v3Sha,
      downloadArchive: async (_url, dest) => {
        writeFileSync(dest, '<html>502 Bad Gateway</html>');
        return { ok: true };
      },
    });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /tar\.gz/);
    assert.equal(readFileSync(join(work, 'config.mjs'), 'utf8').trim(), 'export default "v2";');

    // 回滚到 v1 → 恢复旧文件内容、删除新增文件、还原基准 sha
    const rb = await runSelfRollback(work, v1Sha);
    assert.equal(rb.ok, true, rb.error || '');
    assert.equal(rb.mode, 'archive');
    assert.equal(rb.to, v1Sha);
    assert.equal(readFileSync(join(work, 'config.mjs'), 'utf8').trim(), 'export default "v1";');
    assert.equal(existsSync(join(work, 'new-feature.mjs')), false);
    assert.equal(JSON.parse(readFileSync(join(work, 'dashboard', '.upstream-state.json'), 'utf8')).lastSeenSha, v1Sha);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('selfUpdateCapability：默认探测缓存 git --version（不再每请求 spawnSync）', () => {
  /*
   * 回归：旧实现对每次调用都同步起一次 `git --version`（Windows 实测 40–67ms），
   * 而 `/api/upstream-commits` 等接口每次请求都会调用它。
   * 注入 run 的路径必须仍逐次调用（不被缓存污染）。
   */
  const root = process.cwd();
  const cap = selfUpdateCapability(root);
  if (!cap.supported) return; // 本机没装 git / 不是仓库：跳过速度断言
  const t0 = performance.now();
  for (let i = 0; i < 20; i += 1) selfUpdateCapability(root);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 150, `20 次调用应命中缓存（<150ms），实际 ${elapsed.toFixed(1)}ms（未缓存时约 20×40ms）`);

  let calls = 0;
  const fakeRun = () => { calls += 1; return { status: 1 }; };
  for (let i = 0; i < 3; i += 1) {
    const r = selfUpdateCapability(root, { run: fakeRun });
    assert.equal(r.supported, false);
    assert.match(r.reason, /未找到 git/);
  }
  assert.equal(calls, 3, '注入的 run 不能被缓存影响');
});

test('runSelfUpdate：快进拉取上游新提交；已是最新时幂等返回 upToDate', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    const upToDate = await runSelfUpdate(env.work);
    assert.equal(upToDate.ok, true);
    assert.equal(upToDate.updated, false);
    assert.equal(upToDate.upToDate, true);

    env.pushNext('v2\n', 'bump to v2');
    const updated = await runSelfUpdate(env.work);
    assert.equal(updated.ok, true, updated.error || '');
    assert.equal(updated.updated, true);
    assert.notEqual(updated.from, updated.to);
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'v2');
    assert.equal(git(env.work, ['rev-parse', 'HEAD']), git(env.src, ['rev-parse', 'HEAD']));

    const again = await runSelfUpdate(env.work);
    assert.equal(again.ok, true);
    assert.equal(again.upToDate, true);
  } finally {
    env.cleanup();
  }
});

test('runSelfUpdate：工作区有未提交改动时拒绝，不覆盖本地修改', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    env.pushNext('v2\n');
    writeFileSync(join(env.work, 'version.txt'), 'local-edit\n');
    const r = await runSelfUpdate(env.work);
    assert.equal(r.ok, false);
    assert.match(r.error, /未提交的修改/);
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'local-edit');
  } finally {
    env.cleanup();
  }
});

test('runSelfUpdate：本地有分叉提交时拒绝（不 merge / 不 reset）', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    env.pushNext('v2\n');
    writeFileSync(join(env.work, 'local.txt'), 'mine\n');
    git(env.work, ['add', 'local.txt']);
    git(env.work, ['commit', '-m', 'local commit']);
    const before = git(env.work, ['rev-parse', 'HEAD']);
    const r = await runSelfUpdate(env.work);
    assert.equal(r.ok, false);
    assert.match(r.error, /无法快进更新/);
    assert.equal(git(env.work, ['rev-parse', 'HEAD']), before);
  } finally {
    env.cleanup();
  }
});

test('runSelfUpdate：preserveLocal 暂存未提交修改，更新后自动恢复', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    env.pushNext('v2\n', 'bump to v2');
    writeFileSync(join(env.work, 'notes.txt'), 'my local notes\n');
    const r = await runSelfUpdate(env.work, { preserveLocal: true });
    assert.equal(r.ok, true, r.error || '');
    assert.equal(r.updated, true);
    assert.equal(r.preserved?.dirty, true);
    assert.equal(r.preserved?.merged, false);
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'v2');
    assert.equal(readFileSync(join(env.work, 'notes.txt'), 'utf8').trim(), 'my local notes');
    assert.equal(git(env.work, ['status', '--porcelain', '--untracked-files=no']), 'M notes.txt');
    assert.equal(git(env.work, ['stash', 'list']), '', '暂存应在恢复后清空');
  } finally {
    env.cleanup();
  }
});

test('runSelfUpdate：preserveLocal 未提交修改与上游冲突 → 取消更新并恢复原样', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    const before = git(env.work, ['rev-parse', 'HEAD']);
    env.pushNext('v2\n', 'bump to v2');
    writeFileSync(join(env.work, 'version.txt'), 'local-edit\n');
    const r = await runSelfUpdate(env.work, { preserveLocal: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /冲突/);
    assert.equal(git(env.work, ['rev-parse', 'HEAD']), before, '冲突时必须回到更新前');
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'local-edit');
    assert.equal(git(env.work, ['status', '--porcelain', '--untracked-files=no']), 'M version.txt');
    assert.equal(git(env.work, ['stash', 'list']), '', '恢复后不应残留暂存');
  } finally {
    env.cleanup();
  }
});

test('runSelfUpdate：preserveLocal 合并本地分叉提交并保留本地文件', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    env.pushNext('v2\n', 'upstream v2');
    writeFileSync(join(env.work, 'local.txt'), 'mine\n');
    git(env.work, ['add', 'local.txt']);
    git(env.work, ['commit', '-m', 'local commit']);
    const localBefore = git(env.work, ['rev-parse', 'HEAD']);
    const r = await runSelfUpdate(env.work, { preserveLocal: true });
    assert.equal(r.ok, true, r.error || '');
    assert.equal(r.updated, true);
    assert.equal(r.preserved?.merged, true);
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'v2');
    assert.equal(readFileSync(join(env.work, 'local.txt'), 'utf8').trim(), 'mine');
    const parents = git(env.work, ['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ').slice(1);
    assert.equal(parents.length, 2, '应生成合并提交（保留本地提交历史）');
    assert.ok(parents.includes(localBefore), '本地提交仍是新 HEAD 的祖先');
  } finally {
    env.cleanup();
  }
});

test('runSelfUpdate：preserveLocal 本地提交与上游冲突 → 放弃合并并恢复原样', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    env.pushNext('v2\n', 'upstream v2');
    writeFileSync(join(env.work, 'version.txt'), 'local-commit\n');
    git(env.work, ['add', 'version.txt']);
    git(env.work, ['commit', '-m', 'local edit']);
    const before = git(env.work, ['rev-parse', 'HEAD']);
    const r = await runSelfUpdate(env.work, { preserveLocal: true });
    assert.equal(r.ok, false);
    assert.match(r.error, /冲突/);
    assert.equal(git(env.work, ['rev-parse', 'HEAD']), before);
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'local-commit');
    assert.equal(git(env.work, ['status', '--porcelain', '--untracked-files=no']), '');
    assert.equal(git(env.work, ['stash', 'list']), '');
  } finally {
    env.cleanup();
  }
});

test('runSelfUpdate：preserveLocal 同时存在本地提交与未提交修改 → 合并后恢复未提交修改', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    env.pushNext('v2\n', 'upstream v2');
    writeFileSync(join(env.work, 'local.txt'), 'committed\n');
    git(env.work, ['add', 'local.txt']);
    git(env.work, ['commit', '-m', 'local commit']);
    writeFileSync(join(env.work, 'notes.txt'), 'dirty notes\n');
    const r = await runSelfUpdate(env.work, { preserveLocal: true });
    assert.equal(r.ok, true, r.error || '');
    assert.equal(r.preserved?.merged, true);
    assert.equal(r.preserved?.dirty, true);
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'v2');
    assert.equal(readFileSync(join(env.work, 'local.txt'), 'utf8').trim(), 'committed');
    assert.equal(readFileSync(join(env.work, 'notes.txt'), 'utf8').trim(), 'dirty notes');
    assert.equal(git(env.work, ['status', '--porcelain', '--untracked-files=no']), 'M notes.txt');
    assert.equal(git(env.work, ['stash', 'list']), '');
  } finally {
    env.cleanup();
  }
});

test('previewSelfUpdate：列出将带来的提交与改动规模，不修改工作区', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    const before = git(env.work, ['rev-parse', 'HEAD']);
    const up = await previewSelfUpdate(env.work);
    assert.equal(up.ok, true);
    assert.equal(up.upToDate, true);
    assert.equal(up.commits.length, 0);

    env.pushNext('v2\n', 'bump to v2');
    env.pushNext('v3\n', 'bump to v3');
    const p = await previewSelfUpdate(env.work);
    assert.equal(p.ok, true, p.error || '');
    assert.equal(p.upToDate, false);
    assert.equal(p.dirty, false);
    assert.equal(p.canFastForward, true);
    assert.equal(p.commits.length, 2);
    assert.equal(p.commits[0].subject, 'bump to v3');
    assert.equal(p.commits[1].subject, 'bump to v2');
    assert.match(p.shortstat, /1 file changed/);
    assert.equal(git(env.work, ['rev-parse', 'HEAD']), before, '预览不能改动工作区');
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'v1');
  } finally {
    env.cleanup();
  }
});

test('previewSelfUpdate：本地领先（上游已包含在本地）判无需更新；分叉时仍列出上游领先提交但不可快进', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    // 本地在已有上游之上多提交一个（本地领先，上游是 HEAD 的祖先）
    writeFileSync(join(env.work, 'local.txt'), 'mine\n');
    git(env.work, ['add', 'local.txt']);
    git(env.work, ['commit', '-m', 'local ahead commit']);
    const ahead = await previewSelfUpdate(env.work);
    assert.equal(ahead.ok, true, ahead.error || '');
    assert.equal(ahead.upToDate, true, '本地已包含上游全部提交，不能再说有更新');
    assert.equal(ahead.commits.length, 0);

    // 上游又推一个，本地与上游分叉：仍应列出上游领先的 1 个提交，且标记不能快进
    env.pushNext('v2\n', 'upstream v2');
    const div = await previewSelfUpdate(env.work);
    assert.equal(div.ok, true, div.error || '');
    assert.equal(div.upToDate, false);
    assert.equal(div.canFastForward, false);
    assert.equal(div.commits.length, 1, '分叉时也要如实列出上游领先的提交数量');
    assert.equal(div.commits[0].subject, 'upstream v2');
  } finally {
    env.cleanup();
  }
});

test('runSelfRollback：干净工作区可回滚到上一版本；脏工作区与不存在的提交被拒', { skip: !hasGit() }, async () => {
  const env = setup();
  try {
    const v1 = git(env.work, ['rev-parse', 'HEAD']);
    env.pushNext('v2\n', 'bump to v2');
    const up = await runSelfUpdate(env.work);
    assert.equal(up.ok, true);
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'v2');

    const rb = await runSelfRollback(env.work, v1);
    assert.equal(rb.ok, true, rb.error || '');
    assert.equal(rb.updated, true);
    assert.equal(rb.to, v1);
    assert.equal(readFileSync(join(env.work, 'version.txt'), 'utf8').trim(), 'v1');

    const bad = await runSelfRollback(env.work, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef');
    assert.equal(bad.ok, false);
    assert.match(bad.error, /找不到/);

    writeFileSync(join(env.work, 'version.txt'), 'dirty\n');
    const dirty = await runSelfRollback(env.work, v1);
    assert.equal(dirty.ok, false);
    assert.match(dirty.error, /未提交的修改/);
  } finally {
    env.cleanup();
  }
});
