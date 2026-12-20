/**
 * 上游提交 feed 解析与「新提交」筛选的自测（不联网、不改真实状态文件）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  parseCommitFeed, selectNewCommits,
  formatUpstreamFetchError, isRetryableFetchError, localContainsCommit, parseLsRemoteMain,
} from '../dashboard/upstream-watch.mjs';

const shaA = 'a'.repeat(40);
const shaB = 'b'.repeat(40);
const shaC = 'c'.repeat(40);

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Grit::Commit/${shaA}</id>
    <updated>2026-12-19T22:28:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/example/repo/commit/${shaA}"/>
    <title>合并 PR #41 &amp; 修复中文乱码</title>
  </entry>
  <entry>
    <id>tag:github.com,2008:Grit::Commit/${shaB}</id>
    <updated>2026-12-19T21:15:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/example/repo/commit/${shaB}"/>
    <title>偏好指纹缓存</title>
  </entry>
  <entry>
    <id>tag:github.com,2008:Grit::Commit/${shaC}</id>
    <updated>2026-12-19T20:40:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/example/repo/commit/${shaC}"/>
    <title>共享上下文预算</title>
  </entry>
</feed>`;

test('parseCommitFeed：解析全部 entry，保持最新在前的顺序并解码实体', () => {
  const list = parseCommitFeed(FEED);
  assert.equal(list.length, 3);
  assert.equal(list[0].sha, shaA);
  assert.equal(list[0].message, '合并 PR #41 & 修复中文乱码');
  assert.equal(list[0].url, `https://github.com/example/repo/commit/${shaA}`);
  assert.equal(list[1].sha, shaB);
  assert.equal(list[2].sha, shaC);
  assert.throws(() => parseCommitFeed('<feed></feed>'), /没有 <entry>/);
});

test('selectNewCommits：基准在 feed 中时只返回它之前的精确新提交', () => {
  const list = parseCommitFeed(FEED);
  const picked = selectNewCommits(list, shaC);
  assert.equal(picked.truncated, false);
  assert.deepEqual(picked.commits.map((c) => c.sha), [shaA, shaB]);
  assert.deepEqual(selectNewCommits(list, shaA), { commits: [], truncated: false });
});

test('selectNewCommits：基准不在 feed 窗口内时全部算新提交并标记可能还有更多', () => {
  const list = parseCommitFeed(FEED);
  const picked = selectNewCommits(list, 'd'.repeat(40));
  assert.equal(picked.truncated, true);
  assert.deepEqual(picked.commits.map((c) => c.sha), [shaA, shaB, shaC]);
  assert.deepEqual(selectNewCommits(list, ''), { commits: [], truncated: false });
});

test('formatUpstreamFetchError：curl 超时给可读提示，不把原始 curl exit 28 甩给用户', () => {
  const timeout = new Error('curl exit 28: curl: (28) Operation timed out after 20008 milliseconds with 0 bytes received');
  timeout.exitCode = 28;
  const msg = formatUpstreamFetchError(timeout);
  assert.match(msg, /超时/);
  assert.match(msg, /稍后重试/);
  assert.match(msg, /本地功能不受影响/);
  assert.equal(msg.includes('curl exit 28'), false, '面向用户的报错不应裸露 curl 原始 stderr');
  assert.equal(msg.includes('20008 milliseconds'), false);

  const tls = Object.assign(new Error('curl exit 35: schannel failed'), { exitCode: 35 });
  assert.match(formatUpstreamFetchError(tls), /证书|HTTPS/);
  const dns = Object.assign(new Error('curl exit 6: Could not resolve host'), { exitCode: 6 });
  assert.match(formatUpstreamFetchError(dns), /解析|网络/);
  const generic = new Error('curl exit 22: HTTP 502');
  assert.match(formatUpstreamFetchError(generic), /网络|GitHub/);
  assert.equal(formatUpstreamFetchError(generic).includes('curl exit 22'), false);
});

test('isRetryableFetchError：超时/连接类可重试，证书错误不盲目重试', () => {
  assert.equal(isRetryableFetchError(Object.assign(new Error('curl exit 28: timed out'), { exitCode: 28 })), true);
  assert.equal(isRetryableFetchError(new Error('curl exit 7: Failed to connect')), true);
  assert.equal(isRetryableFetchError(Object.assign(new Error('curl exit 35: schannel'), { exitCode: 35 })), false);
  assert.equal(isRetryableFetchError(new Error('提交 feed 响应中没有 <entry>')), false);
});

test('localContainsCommit：本地 HEAD 已包含上游提交时返回 true（用于自动推进过期基准）', () => {
  let got = null;
  const yes = localContainsCommit('/repo', shaA, {
    run: (cmd, args, opts) => { got = { cmd, args, opts }; return { status: 0 }; },
  });
  assert.equal(yes, true);
  assert.equal(got.cmd, 'git');
  assert.deepEqual(got.args, ['merge-base', '--is-ancestor', shaA, 'HEAD']);
  assert.equal(got.opts.cwd, '/repo');
  assert.equal(localContainsCommit('/repo', shaA, { run: () => ({ status: 1 }) }), false);
  assert.equal(localContainsCommit('/repo', 'not-a-sha', { run: () => ({ status: 0 }) }), false);
  assert.equal(localContainsCommit('/repo', shaA, { run: () => { throw new Error('no git'); } }), false);
});

test('parseLsRemoteMain：从 git ls-remote 输出取 main 的 40 位 sha', () => {
  assert.equal(parseLsRemoteMain(`${shaA}\trefs/heads/main\n${shaB}\trefs/heads/dev\n`), shaA);
  assert.equal(parseLsRemoteMain(`${shaA}\trefs/heads/main\n`), shaA);
  assert.equal(parseLsRemoteMain('garbage\n'), '');
  assert.equal(parseLsRemoteMain(''), '');
});
