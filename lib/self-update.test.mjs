import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runSelfUpdate, selfUpdateCapability } from './self-update.mjs';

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
  git(src, ['add', 'version.txt']);
  git(src, ['commit', '-m', 'v1']);
  git(base, ['init', '--bare', 'remote.git']);
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  git(src, ['remote', 'add', 'origin', remote]);
  git(src, ['push', '-u', 'origin', 'main']);
  git(base, ['clone', remote, work]);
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
