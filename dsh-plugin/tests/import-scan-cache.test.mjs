import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('scan-cache：摘要缓存落盘后可读回（含 title/cwd/count），已删除文件不再载入', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-scan-cache-'));
  const cacheFile = join(dir, 'cache.json');
  const sample = join(dir, 'session.jsonl');
  const gone = join(dir, 'gone.jsonl');
  writeFileSync(sample, 'x');
  writeFileSync(gone, 'y');
  const prev = process.env.WORKBUDDY_IMPORT_SCAN_CACHE;
  process.env.WORKBUDDY_IMPORT_SCAN_CACHE = cacheFile;
  try {
    const mod = await import(`../lib/import/scan-cache.mjs?t=${Date.now()}`);
    const map = new Map([
      [sample, { mtimeMs: 111, size: 1, summary: { title: '演示会话', cwd: 'C:/work', count: 7 } }],
      [gone, { mtimeMs: 222, size: 1, summary: { title: '已删', cwd: '', count: 1 } }],
    ]);
    mod.persistScanCache(map);
    assert.ok(existsSync(cacheFile), '应写出缓存文件');
    rmSync(gone, { force: true });
    const back = new Map();
    mod.loadScanCacheFromDisk(back, 4000);
    assert.deepEqual(back.get(sample), map.get(sample));
    assert.equal(back.has(gone), false, '不存在的源文件不应载入缓存');
    assert.equal(back.size, 1);
  } finally {
    if (prev === undefined) delete process.env.WORKBUDDY_IMPORT_SCAN_CACHE;
    else process.env.WORKBUDDY_IMPORT_SCAN_CACHE = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});
