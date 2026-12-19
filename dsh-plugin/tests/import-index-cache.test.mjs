import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readSessionIndex } from '../lib/import/scan.mjs';

let sqlite = null;
try { sqlite = createRequire(import.meta.url)('node:sqlite'); } catch { /* 无 node:sqlite：跳过 */ }

test('readSessionIndex：返回副本且 sqlite 索引按库文件指纹缓存失效', { skip: !sqlite }, () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-index-cache-'));
  const dbPath = join(dir, 'workbuddy.db');
  try {
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, cwd TEXT, title TEXT, custom_title TEXT, user_id TEXT)');
    db.prepare('INSERT INTO sessions (id, cwd, title, custom_title, user_id) VALUES (?, ?, ?, ?, ?)')
      .run('s1', 'C:\\x', 't1', '', 'u1');
    db.close();

    const first = readSessionIndex(dbPath);
    assert.equal(first.get('s1')?.title, 't1');
    const second = readSessionIndex(dbPath);
    assert.equal(second.get('s1')?.userId, 'u1');
    assert.notEqual(second, first, '每次返回新 Map 副本，调用方修改不会污染缓存');
    second.clear();

    const db2 = new sqlite.DatabaseSync(dbPath);
    db2.prepare('UPDATE sessions SET custom_title = ?, title = ? WHERE id = ?').run('新标题', 't1', 's1');
    db2.prepare('INSERT INTO sessions (id, cwd, title, custom_title, user_id) VALUES (?, ?, ?, ?, ?)')
      .run('s-2', 'D:\\y', 't2', '', 'u2');
    db2.close();

    const updated = readSessionIndex(dbPath);
    assert.equal(updated.get('s1')?.title, '新标题', '库文件变化后必须重新读取，不能回旧缓存');
    assert.equal(updated.get('s-2')?.userId, 'u2');
  } finally {
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
