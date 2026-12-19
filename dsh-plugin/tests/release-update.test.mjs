import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { checkReleaseUpdate, compareVersions, fetchReleaseChecksum, parseReleaseFeed, resetReleaseCache } from '../lib/release-update.mjs';

const SAMPLE_XML = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <id>tag:github.com,2008:Repository/1404193210/v1.27.0</id>
    <updated>2026-12-19T03:00:00Z</updated>
    <link rel="alternate" type="text/html" href="https://github.com/Ianzhyh/workbuddy-to-dsh/releases/tag/v1.27.0"/>
    <title>v1.27.0</title>
    <content type="html">&lt;h2&gt;更新&lt;/h2&gt;&lt;ul&gt;&lt;li&gt;修复 A &amp;amp; 优化 B&lt;/li&gt;&lt;/ul&gt;</content>
  </entry>
  <entry><title>v1.26.0</title></entry>
</feed>`;

test('compareVersions：按数字比较，忽略 v 前缀', () => {
  assert.equal(compareVersions('1.27.0', '1.26.0'), 1);
  assert.equal(compareVersions('v1.26.0', '1.26.0'), 0);
  assert.equal(compareVersions('1.9.9', '1.10.0'), -1);
  assert.equal(compareVersions('1.26.10', '1.26.9'), 1);
});

test('parseReleaseFeed：取第一条 Release，给出 tag/version/资产链接/说明与 hasUpdate', () => {
  const info = parseReleaseFeed(SAMPLE_XML, { currentVersion: '1.26.0' });
  assert.equal(info.tag, 'v1.27.0');
  assert.equal(info.version, '1.27.0');
  assert.equal(info.hasUpdate, true);
  assert.equal(info.publishedAt, '2026-12-19T03:00:00Z');
  assert.equal(info.url, 'https://github.com/Ianzhyh/workbuddy-to-dsh/releases/tag/v1.27.0');
  assert.equal(info.assetName, 'dsh-plugin-workbuddy-1.27.0.tgz');
  assert.equal(info.assetUrl, 'https://github.com/Ianzhyh/workbuddy-to-dsh/releases/download/v1.27.0/dsh-plugin-workbuddy-1.27.0.tgz');
  assert.equal(info.checksumUrl, info.assetUrl + '.sha256');
  assert.match(info.notes, /修复 A & 优化 B/);
  assert.equal(info.notes.includes('<'), false, '说明应是去掉 HTML 标签的纯文本');

  const same = parseReleaseFeed(SAMPLE_XML, { currentVersion: '1.27.0' });
  assert.equal(same.hasUpdate, false, '同版本不算有更新');
  const newerLocal = parseReleaseFeed(SAMPLE_XML, { currentVersion: '1.28.0' });
  assert.equal(newerLocal.hasUpdate, false, '本地版本更新时不算有更新');
});

test('checkReleaseUpdate：缓存、force 强制刷新、失败回退缓存与无缓存失败', async () => {
  resetReleaseCache();
  let calls = 0;
  const fetchFeed = async () => { calls += 1; return SAMPLE_XML; };
  const first = await checkReleaseUpdate({ currentVersion: '1.26.0', fetchFeed, now: 1000 });
  assert.equal(first.ok, true);
  assert.equal(first.hasUpdate, true);
  assert.equal(calls, 1);
  const cached = await checkReleaseUpdate({ currentVersion: '1.26.0', fetchFeed, now: 2000 });
  assert.equal(cached.cached, true);
  assert.equal(calls, 1, 'TTL 内走缓存，不再联网');
  const forced = await checkReleaseUpdate({ currentVersion: '1.26.0', fetchFeed, now: 3000, force: true });
  assert.equal(forced.cached, undefined);
  assert.equal(calls, 2, 'force 必须重新拉取');

  const stale = await checkReleaseUpdate({
    currentVersion: '1.26.0',
    force: true,
    now: 4000,
    fetchFeed: async () => { throw new Error('curl exit 7: 无响应'); },
  });
  assert.equal(stale.ok, true);
  assert.equal(stale.stale, true);
  assert.match(stale.error, /curl exit 7/);
  assert.equal(stale.hasUpdate, true, '刷新失败时保留上次结果并标记 stale');

  resetReleaseCache();
  const failed = await checkReleaseUpdate({
    currentVersion: '1.26.0',
    now: 5000,
    fetchFeed: async () => { throw new Error('offline'); },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.hasUpdate, false);
  assert.match(failed.error, /offline/);
});

test('fetchReleaseChecksum：200 返回校验值、404 明确标记 found:false、500 抛错', async (t) => {
  const hex = 'b'.repeat(64);
  const server = createServer((req, res) => {
    if (req.url === '/ok.sha256') { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`${hex}  pkg.tgz\n`); return; }
    if (req.url === '/missing.sha256') { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('Not Found'); return; }
    if (req.url === '/broken.sha256') { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('boom'); return; }
    res.writeHead(200, { 'content-type': 'text/plain' }); res.end('not-a-hash');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await fetchReleaseChecksum(`${base}/ok.sha256`), { found: true, sha256: hex });
  assert.deepEqual(await fetchReleaseChecksum(`${base}/missing.sha256`), { found: false });
  await assert.rejects(fetchReleaseChecksum(`${base}/broken.sha256`), /HTTP 500/);
  await assert.rejects(fetchReleaseChecksum(`${base}/invalid.sha256`), /格式无效/);
});
