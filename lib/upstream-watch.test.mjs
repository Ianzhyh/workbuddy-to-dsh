/**
 * 上游提交 feed 解析与「新提交」筛选的自测（不联网、不改真实状态文件）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseCommitFeed, selectNewCommits } from '../dashboard/upstream-watch.mjs';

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
