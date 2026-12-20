import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { previewSelfUpdate, runSelfRollback, runSelfUpdate, selfUpdateCapability } from './self-update.mjs';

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

test('selfUpdateCapability：不是 git 仓库 / 没有 .git 时明确不支持', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-self-update-cap-'));
  try {
    const cap = selfUpdateCapability(dir);
    assert.equal(cap.supported, false);
    assert.match(cap.reason, /git 仓库/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
