/**
 * 对话导入主流程：keys 精确选择 / 原子写 / 覆盖前备份 / 重复目录合并 / 统一请求入口。
 *
 * 全部用临时目录（可注入 sources / sessionsDir / backupDir），不读写真实 ~/.dsh。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const mod = await import(
  `file://${join(HERE, '..', 'lib', 'workbuddy-import.mjs').replace(/\\/g, '/')}?t=${Date.now()}`
);

function importFixture() {
  const root = mkdtempSync(join(tmpdir(), 'wb-import-flow-'));
  const projA = join(root, 'wb-projects');
  const projB = join(root, 'wbai-projects');
  const sessionsDir = join(root, 'dsh-sessions');
  const backupDir = join(root, 'backups');
  mkdirSync(projA, { recursive: true });
  mkdirSync(projB, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const writeSession = (file, { cwd = 'E:\\Demo', title = 'T', user = 'hi', assistant = 'hello' } = {}) => {
    mkdirSync(dirname(file), { recursive: true });
    const rows = [
      { type: 'session-meta', cwd },
      { type: 'ai-title', aiTitle: title },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: user }], timestamp: 1000 },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: assistant }], timestamp: 2000 },
    ];
    writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
  };
  const sources = [
    { id: 'workbuddy', name: 'WorkBuddy', nameEn: 'WorkBuddy', kind: 'workbuddy', projects: projA, db: '' },
    { id: 'workbuddy-ai', name: 'WorkBuddyAI', nameEn: 'WorkBuddy AI', kind: 'workbuddy', projects: projB, db: '' },
  ];
  const cleanup = () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows 句柄 */ } };
  return { root, projA, projB, sessionsDir, backupDir, sources, writeSession, cleanup };
}

test('writeZstdFrames：序列化失败时不碰旧文件、不留临时文件（原子写）', () => {
  const fx = importFixture();
  try {
    const target = join(fx.sessionsDir, '--E-Demo--', 'session-s1', 'session.v4.jsonl.zstd');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'OLD-CONTENT');
    const cyc = { type: 'x' };
    cyc.self = cyc;
    assert.throws(() => mod.writeZstdFrames(target, [cyc]), /circular|Converting|JSON/i);
    assert.equal(readFileSync(target, 'utf8'), 'OLD-CONTENT', '旧文件必须原样保留');
    assert.deepEqual(
      readdirSync(dirname(target)).filter((f) => f.includes('.tmp-')),
      [],
      '失败后不能留下临时文件',
    );
  } finally {
    fx.cleanup();
  }
});

test('importSessions：keys 精确命中跨客户端同 id；keys:[] 零导入；sessionIds 保持旧语义', () => {
  const fx = importFixture();
  try {
    fx.writeSession(join(fx.projA, 'proj-a', 'same-id.jsonl'), { cwd: 'E:\\Demo', title: 'WB same' });
    fx.writeSession(join(fx.projB, 'proj-b', 'same-id.jsonl'), { cwd: 'E:\\Other', title: 'WBAI same' });

    const one = mod.importSessions({
      keys: ['workbuddy:same-id'], sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir,
    });
    assert.equal(one.scanned, 1);
    assert.equal(one.imported, 1);
    assert.equal(one.items[0].clientId, 'workbuddy');
    assert.ok(one.items[0].key, 'item 带复合键');
    const wbTarget = join(fx.sessionsDir, '--E-Demo--', 'session-same-id', 'session.v4.jsonl.zstd');
    assert.ok(existsSync(wbTarget));
    assert.ok(!readdirSync(fx.sessionsDir).some((d) => d.includes('Other')), '另一个客户端同 id 的会话不能被误导入');

    const none = mod.importSessions({
      keys: [], sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, force: true,
    });
    assert.equal(none.scanned, 0, 'keys:[] 必须匹配 0 条');
    assert.equal(none.imported, 0);

    const compat = mod.importSessions({
      sessionIds: ['same-id'], sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir,
    });
    assert.equal(compat.scanned, 2, 'sessionIds 旧语义仍命中两个客户端');
    assert.equal(compat.imported, 1, '已导入的 workbuddy 那份跳过，另一客户端的同 id 仍能导入');
    assert.equal(compat.skipped, 1);
  } finally {
    fx.cleanup();
  }
});

test('importSessions：dryRun 不落盘；force 覆盖前备份 .bak，连续 force 备份上一版；备份失败不覆盖', () => {
  const fx = importFixture();
  try {
    const src = join(fx.projA, 'proj-a', 's1.jsonl');
    fx.writeSession(src, { cwd: 'E:\\Demo', title: 'v1', user: 'first-version' });
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir };
    const target = join(fx.sessionsDir, '--E-Demo--', 'session-s1', 'session.v4.jsonl.zstd');
    const bak = join(fx.backupDir, '--E-Demo--', 'session-s1', 'session.v4.jsonl.zstd.bak');

    const dry = mod.importSessions({ ...opts, dryRun: true });
    assert.equal(dry.imported, 1);
    assert.equal(dry.items[0].status, 'convertible');
    assert.ok(!existsSync(target), 'dryRun 不能写目标');
    assert.ok(!existsSync(bak), 'dryRun 不能写备份');

    const first = mod.importSessions(opts);
    assert.equal(first.imported, 1);
    assert.equal(first.backups, 0);
    const v1Bytes = readFileSync(target);

    const skip = mod.importSessions(opts);
    assert.equal(skip.skipped, 1);
    assert.equal(skip.imported, 0);

    fx.writeSession(src, { cwd: 'E:\\Demo', title: 'v2', user: 'second-version' });
    const second = mod.importSessions({ ...opts, force: true });
    assert.equal(second.imported, 1);
    assert.equal(second.backups, 1);
    assert.deepEqual(readFileSync(bak), v1Bytes, 'force 覆盖前备份的必须是上一版字节');
    assert.equal(second.items[0].backup, bak);
    const v2Bytes = readFileSync(target);

    fx.writeSession(src, { cwd: 'E:\\Demo', title: 'v3', user: 'third-version' });
    const third = mod.importSessions({ ...opts, force: true });
    assert.equal(third.backups, 1);
    assert.deepEqual(readFileSync(bak), v2Bytes, '连续 force 时备份滚动为上一版（v2）');
    const v3Bytes = readFileSync(target);

    // 备份失败 → 该项 failed 且目标不被覆盖
    const blocker = join(fx.root, 'blocker-file');
    writeFileSync(blocker, 'not-a-dir');
    fx.writeSession(src, { cwd: 'E:\\Demo', title: 'v4', user: 'fourth-version' });
    const bad = mod.importSessions({ ...opts, backupDir: blocker, force: true });
    assert.equal(bad.failed, 1);
    assert.equal(bad.imported, 0);
    assert.match(String(bad.items[0].error), /备份/u);
    assert.deepEqual(readFileSync(target), v3Bytes, '备份失败时绝不能覆盖目标');
  } finally {
    fx.cleanup();
  }
});

test('mergeDuplicateSessionDirs：临时目录 dryRun 不动盘，真合并移动/重命名/删空壳', () => {
  const fx = importFixture();
  try {
    const sdir = fx.sessionsDir;
    const mk = (proj, sid) => {
      const d = join(sdir, proj, sid);
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, 'session.v4.jsonl.zstd'), sid);
    };
    /*
     * Windows 文件系统大小写不敏感，不能建两个只差大小写的目录；
     * 用同一路径的两种编码写法（空格 vs ~0020）—— 归一化后是同一个 key。
     */
    mk('--E-A B--', 'session-a');
    mk('--E-A B--', 'session-b');
    mk('--E-A B--', 'session-d');
    mk('--E-A~0020B--', 'session-a');
    mk('--E-A~0020B--', 'session-c');

    const dry = mod.mergeDuplicateSessionDirs({ sessionsDir: sdir, dryRun: true });
    assert.equal(dry.groups.length, 1);
    const g = dry.groups[0];
    assert.equal(g.target, '--E-A B--');
    assert.equal(dry.moved, 1);
    assert.equal(dry.renamed, 1);
    assert.ok(readdirSync(sdir).includes('--E-A~0020B--'), 'dryRun 不能动盘');

    const done = mod.mergeDuplicateSessionDirs({ sessionsDir: sdir, dryRun: false });
    assert.equal(done.moved, 1);
    assert.equal(done.renamed, 1);
    assert.deepEqual(readdirSync(sdir), ['--E-A B--'], '源目录合并后应被移除');
    const kept = readdirSync(join(sdir, '--E-A B--')).sort();
    assert.deepEqual(kept, ['session-a', 'session-a-merged', 'session-b', 'session-c', 'session-d']);
  } finally {
    fx.cleanup();
  }
});

test('runImportRequest：统一映射 import 与 merge', () => {
  const fx = importFixture();
  try {
    fx.writeSession(join(fx.projA, 'proj-a', 's1.jsonl'), { cwd: 'E:\\Demo' });
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir };
    const imp = mod.runImportRequest({ keys: ['workbuddy:s1'], clientId: 'workbuddy' }, opts);
    assert.equal(imp.ok, true);
    assert.equal(imp.action, 'import');
    assert.equal(imp.imported, 1);
    assert.equal(imp.needRestart, true);

    const dryMerge = mod.runImportRequest({ action: 'merge', dryRun: true }, opts);
    assert.equal(dryMerge.ok, true);
    assert.equal(dryMerge.action, 'merge');
    assert.equal(dryMerge.needRestart, false);
    assert.ok(Array.isArray(dryMerge.groups));

    const zero = mod.runImportRequest({ keys: [] }, opts);
    assert.equal(zero.imported, 0);
  } finally {
    fx.cleanup();
  }
});
