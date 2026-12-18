/**
 * 对话导入主流程：keys 精确选择 / 原子写 / 覆盖前备份 / 重复目录合并 / 统一请求入口。
 *
 * 全部用临时目录（可注入 sources / sessionsDir / backupDir），不读写真实 ~/.dsh。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync, statSync, copyFileSync } from 'node:fs';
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
    /*
     * DSH 的会话 id 是全局唯一的：findLog(id) 会遍历所有项目目录按 id 找日志，
     * 两份同 id 会话会被判 duplicate JSONL session id。所以另一个客户端的同 id
     * 会话不能假装「未导入」再写一份 —— 盘点按全目录同 id 判已存在，两份都跳过。
     */
    assert.equal(compat.imported, 0, '同 id 已被另一个客户端占用，不能再写第二份');
    assert.equal(compat.skipped, 2);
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

test('mergeDuplicateSessionDirs：以规范目录为目标移动、同 id 重复副本隔离备份，dryRun 不动盘', () => {
  const fx = importFixture();
  try {
    const sdir = fx.sessionsDir;
    const canonical = mod.mangleCwd('E:\\A B');
    const legacy = '--E-A B--';
    const mk = (proj, sid, text) => {
      const d = join(sdir, proj, sid);
      mkdirSync(d, { recursive: true });
      const events = mod.toDshEvents({
        title: sid,
        cwd: 'E:\\A B',
        msgs: [
          { kind: 'user', text, time: 1000 },
          { kind: 'assistant', text: 'A', time: 2000 },
        ],
      }, sid, 1000);
      mod.writeZstdFrames(join(d, 'session.v4.jsonl.zstd'), events);
    };
    mk(canonical, 'session-a', 'canonical-a');
    mk(canonical, 'session-b', 'canonical-b');
    mk(canonical, 'session-d', 'canonical-d');
    mk(legacy, 'session-a', 'legacy-a');
    mk(legacy, 'session-c', 'legacy-c');

    const dry = mod.mergeDuplicateSessionDirs({ sessionsDir: sdir, backupDir: fx.backupDir, dryRun: true });
    assert.equal(dry.groups.length, 1);
    const g = dry.groups[0];
    assert.equal(g.target, canonical, '目标必须是对 header.cwd 规范编码的目录，而不是字面目录');
    assert.equal(dry.moved, 1);
    assert.equal(dry.quarantined, 1);
    assert.equal(dry.skipped, 0);
    assert.ok(readdirSync(sdir).includes(legacy), 'dryRun 不能动盘');

    const done = mod.mergeDuplicateSessionDirs({ sessionsDir: sdir, backupDir: fx.backupDir, dryRun: false });
    assert.equal(done.moved, 1);
    assert.equal(done.quarantined, 1);
    assert.equal(done.removed, 1, '搬空后的源目录应删除');
    assert.equal(done.renamed, 0, '不再把冲突会话改名为 -merged（那会破坏 header.id 与目录名的一致性）');
    assert.deepEqual(readdirSync(sdir), [canonical], '源目录合并后应被移除');
    assert.deepEqual(
      readdirSync(join(sdir, canonical)).sort(),
      ['session-a', 'session-b', 'session-c', 'session-d'],
    );
    assert.ok(existsSync(join(sdir, canonical, 'session-c', 'session.v4.jsonl.zstd')), '非冲突会话应移动到规范目录');
    const quarantined = done.groups[0].sources.find((x) => x.action === 'quarantine');
    assert.ok(quarantined && quarantined.to, '同 id 重复副本应隔离到备份目录');
    assert.ok(existsSync(join(quarantined.to, 'session.v4.jsonl.zstd')), '隔离副本必须保留原文件');
    assert.ok(quarantined.to.startsWith(fx.backupDir), '隔离目录应位于备份根下而不是 sessions 根内');
    assert.ok(!quarantined.to.startsWith(fx.sessionsDir), '隔离目录不能在 DSH 会话根里面');
    assert.equal(mod.readZstdFrames(join(quarantined.to, 'session.v4.jsonl.zstd'))[0].id, 'session-a', '隔离副本内容不变');
  } finally {
    fx.cleanup();
  }
});

test('mergeDuplicateSessionDirs：目标目录与 header.cwd 不匹配的会话跳过并保留现场', () => {
  const fx = importFixture();
  try {
    const sdir = fx.sessionsDir;
    const canonical = mod.mangleCwd('E:\\A B');
    const legacy = '--E-A B--';
    const writeAt = (proj, sid, cwd) => {
      const d = join(sdir, proj, sid);
      mkdirSync(d, { recursive: true });
      const events = mod.toDshEvents({
        title: sid,
        cwd,
        msgs: [{ kind: 'user', text: 'Q', time: 1000 }],
      }, sid, 1000);
      mod.writeZstdFrames(join(d, 'session.v4.jsonl.zstd'), events);
    };
    writeAt(canonical, 'session-a', 'E:\\A B');
    /* 同组但 header.cwd 是另一个项目：挪进 --E-A~0020B-- 会违反 assertStoredIdentity */
    writeAt(legacy, 'session-x', 'E:\\Other');

    const dry = mod.mergeDuplicateSessionDirs({ sessionsDir: sdir, backupDir: fx.backupDir, dryRun: true });
    assert.equal(dry.groups.length, 1);
    assert.equal(dry.groups[0].target, canonical);
    assert.equal(dry.moved, 0);
    assert.equal(dry.skipped, 1);
    const rep = dry.groups[0].sources.find((x) => x.session === 'session-x');
    assert.equal(rep.action, 'skip-invalid');
    assert.match(rep.reason, /规范键/);

    const done = mod.mergeDuplicateSessionDirs({ sessionsDir: sdir, backupDir: fx.backupDir, dryRun: false });
    assert.equal(done.skipped, 1);
    assert.equal(done.moved, 0);
    assert.ok(existsSync(join(sdir, legacy, 'session-x', 'session.v4.jsonl.zstd')), '被跳过的会话必须留在原目录');
    assert.ok(!existsSync(join(sdir, canonical, 'session-x')), '不能把身份不成立的会话挪进目标目录');
  } finally {
    fx.cleanup();
  }
});

test('mergeDuplicateSessionDirs：空规范目录也能当目标，把字面历史目录里的合法会话搬回规范路径', () => {
  const fx = importFixture();
  try {
    const sdir = fx.sessionsDir;
    const canonical = mod.mangleCwd('E:\\A B');
    const legacy = '--E-A B--';
    mkdirSync(join(sdir, canonical), { recursive: true });
    const d = join(sdir, legacy, 'session-a');
    mkdirSync(d, { recursive: true });
    mod.writeZstdFrames(join(d, 'session.v4.jsonl.zstd'), mod.toDshEvents({
      title: '字面目录会话',
      cwd: 'E:\\A B',
      msgs: [{ kind: 'user', text: 'Q', time: 1000 }],
    }, 'session-a', 1000));

    const dry = mod.mergeDuplicateSessionDirs({ sessionsDir: sdir, backupDir: fx.backupDir, dryRun: true });
    assert.equal(dry.groups.length, 1);
    assert.equal(dry.groups[0].target, canonical, '空规范目录应优先于字面历史目录当目标');
    assert.equal(dry.moved, 1);
    assert.equal(dry.skipped, 0);

    const done = mod.mergeDuplicateSessionDirs({ sessionsDir: sdir, backupDir: fx.backupDir, dryRun: false });
    assert.equal(done.moved, 1);
    assert.equal(done.skipped, 0);
    assert.deepEqual(readdirSync(sdir), [canonical]);
    assert.ok(existsSync(join(sdir, canonical, 'session-a', 'session.v4.jsonl.zstd')));
  } finally {
    fx.cleanup();
  }
});

test('runImportRequest：统一映射 import 与 merge（始终返回 Promise）', async () => {
  const fx = importFixture();
  try {
    fx.writeSession(join(fx.projA, 'proj-a', 's1.jsonl'), { cwd: 'E:\\Demo' });
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir };
    const impPromise = mod.runImportRequest({ keys: ['workbuddy:s1'], clientId: 'workbuddy' }, opts);
    assert.ok(impPromise instanceof Promise, 'runImportRequest 必须统一返回 Promise');
    const imp = await impPromise;
    assert.equal(imp.ok, true);
    assert.equal(imp.action, 'import');
    assert.equal(imp.imported, 1);
    assert.equal(imp.native, false, '手写路径明确标记 native:false');
    assert.equal(imp.needRestart, true);

    const dryMerge = await mod.runImportRequest({ action: 'merge', dryRun: true }, opts);
    assert.equal(dryMerge.ok, true);
    assert.equal(dryMerge.action, 'merge');
    assert.equal(dryMerge.needRestart, false);
    assert.ok(Array.isArray(dryMerge.groups));

    const zero = await mod.runImportRequest({ keys: [] }, opts);
    assert.equal(zero.imported, 0);
  } finally {
    fx.cleanup();
  }
});

test('importSessions：孤立工具配对被修复并统计，写出的日志不含权限三事件', () => {
  const fx = importFixture();
  try {
    const file = join(fx.projA, 'proj-a', 'orphan.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${[
      { type: 'session-meta', cwd: 'E:\\Demo' },
      { type: 'ai-title', aiTitle: '配对修复' },
      { type: 'message', role: 'user', timestamp: 1000, content: [{ type: 'input_text', text: 'Q' }] },
      { type: 'function_call', callId: 'c1', name: 'read', arguments: '{}', timestamp: 2000 },
      { type: 'function_call_result', callId: 'ghost', output: 'x', timestamp: 2500 },
      { type: 'message', role: 'assistant', timestamp: 3000, content: [{ type: 'output_text', text: 'A' }] },
    ].map((r) => JSON.stringify(r)).join('\n')}\n`);
    const res = mod.importSessions({
      keys: ['workbuddy:orphan'], sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir,
    });
    assert.equal(res.imported, 1, JSON.stringify(res.items));
    assert.equal(res.failed, 0);
    assert.equal(res.repaired, 2);
    assert.deepEqual(res.items[0].repair, { orphanResults: 1, syntheticResults: 1, duplicateCalls: 0 });
    const rows = mod.readZstdFrames(res.items[0].targetFile);
    assert.equal(rows[0].type, 'session');
    assert.equal(rows[1].type, 'turn/start', '不再以 permission/preset 开头');
    for (const forbidden of ['permission/preset', 'sandbox/mode', 'approval/policy']) {
      assert.equal(rows.some((r) => r.type === forbidden), false, `不应写 ${forbidden}`);
    }
    const results = rows.filter((r) => r.type === 'tool/result');
    assert.equal(results.length, 1);
    assert.equal(results[0].data.message.isError, true, '补写的占位结果标记为错误');
    assert.equal(results[0].data.message.toolCallId, 'c1');
  } finally {
    fx.cleanup();
  }
});

test('importSessions：手写路径通过 workspace.json 回退挂入工作区并返回 attached', () => {
  const fx = importFixture();
  try {
    mkdirSync(join(fx.root, 'storages'), { recursive: true });
    writeFileSync(join(fx.root, 'storages', 'workspace.json'), JSON.stringify({
      tables: { workspaces: {} }, global: { workspaceIds: [] },
    }, null, 2));
    const src = join(fx.projA, 'proj-a', 's1.jsonl');
    fx.writeSession(src, { cwd: 'E:\\Demo', title: '挂载' });
    const res = mod.importSessions({ keys: ['workbuddy:s1'], sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir });
    assert.equal(res.imported, 1, JSON.stringify(res.items));
    const item = res.items[0];
    assert.equal(item.native, false);
    assert.equal(item.attached, true, JSON.stringify(item));
    assert.equal(item.workspacePath, 'E:\\Demo');
    const store = JSON.parse(readFileSync(join(fx.root, 'storages', 'workspace.json'), 'utf8'));
    const entry = Object.values(store.tables.workspaces).find((w) => w.path === 'E:\\Demo');
    assert.ok(entry && entry.sessionIds.includes('session-s1'), '会话应写入对应工作区的 sessionIds');
  } finally {
    fx.cleanup();
  }
});

test('importSessions：maxSessions 截断与超长文本截断统计', () => {
  const fx = importFixture();
  try {
    const long = '长'.repeat(200);
    fx.writeSession(join(fx.projA, 'proj-a', 's1.jsonl'), { cwd: 'E:\\Demo', title: 'A', user: long, assistant: long });
    fx.writeSession(join(fx.projA, 'proj-a', 's2.jsonl'), { cwd: 'E:\\Demo', title: 'B' });
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dryRun: true };
    const limited = mod.importSessions({ ...opts, keys: ['workbuddy:s1', 'workbuddy:s2'], maxSessions: 1 });
    assert.equal(limited.scanned, 2);
    assert.equal(limited.items.length, 1, '超出 maxSessions 的会话不应处理');
    assert.equal(limited.truncatedSessions, 1);

    const clipped = mod.importSessions({ ...opts, keys: ['workbuddy:s1'], maxTextChars: 60 });
    assert.equal(clipped.imported, 1, JSON.stringify(clipped.items));
    assert.ok(clipped.truncated >= 2, `result.truncated=${clipped.truncated}`);
    assert.ok(clipped.items[0].truncated >= 2, `item.truncated=${clipped.items[0].truncated}`);
  } finally {
    fx.cleanup();
  }
});

test('备份多版本轮转与恢复：保留最近 5 份归档，支持按 key / backupPath 恢复且拒绝越界', async () => {
  const fx = importFixture();
  try {
    const src = join(fx.projA, 'proj-a', 's1.jsonl');
    fx.writeSession(src, { cwd: 'E:\\Demo', title: 'v1' });
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir };
    const first = mod.importSessions(opts);
    assert.equal(first.imported, 1, JSON.stringify(first.items));
    const target = first.items[0].targetFile;
    for (let i = 0; i < 7; i += 1) {
      fx.writeSession(src, { cwd: 'E:\\Demo', title: `v${i + 2}`, user: `u${i}` });
      const r = mod.importSessions({ ...opts, force: true });
      assert.equal(r.imported, 1, JSON.stringify(r.items));
    }
    const backups = mod.listSessionBackups(target, { sessionsDir: fx.sessionsDir, backupDir: fx.backupDir });
    assert.equal(backups.length, 6, '最新 .bak + 最近 5 份归档');
    assert.ok(backups[0].endsWith('.bak'));
    assert.equal(mod.BACKUP_ARCHIVE_LIMIT, 5);

    const beforeRestore = readFileSync(target);
    const restored = mod.restoreLatestBackup(target, { sessionsDir: fx.sessionsDir, backupDir: fx.backupDir });
    assert.equal(restored.backup, backups[0]);
    assert.deepEqual(readFileSync(target), readFileSync(backups[0]));
    assert.notDeepEqual(readFileSync(target), beforeRestore, '恢复后应回到上一版内容');

    const viaPath = await mod.runImportRequest(
      { action: 'restore-backup', backupPath: backups[1] },
      { sessionsDir: fx.sessionsDir, backupDir: fx.backupDir },
    );
    assert.equal(viaPath.ok, true, JSON.stringify(viaPath));
    assert.equal(viaPath.restored, 1);
    assert.deepEqual(readFileSync(target), readFileSync(backups[1]), '按 backupPath 恢复应生效');

    const viaKey = await mod.runImportRequest(
      { action: 'restore-backup', key: 'workbuddy:s1' },
      { sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir },
    );
    assert.equal(viaKey.ok, true, JSON.stringify(viaKey));
    assert.deepEqual(readFileSync(target), readFileSync(backups[0]), '按 key 恢复应回到最新备份');

    assert.throws(
      () => mod.restoreBackupFile({ backupFile: join(fx.root, 'outside.bak'), sessionsDir: fx.sessionsDir, backupDir: fx.backupDir }),
      /备份根目录/,
    );
    const badAction = await mod.runImportRequest({ action: 'restore-backup', backupPath: join(fx.root, 'outside.bak') }, {
      sessionsDir: fx.sessionsDir, backupDir: fx.backupDir,
    });
    assert.equal(badAction.ok, false);
  } finally {
    fx.cleanup();
  }
});

test('importSessions：真实布局（空格/Unicode cwd + 嵌套工具调用）可被 DSH 原生后端发现并完整读回', async (t) => {
  /*
   * 有桌面安装才运行原生交叉验证；CI 没有 app.asar 时仍跑上方所有纯导入器测试。
   * 只开一个临时 sessions 根，不读也不要改写 ~/.dsh 的真实日志、索引或设置。
   */
  const exe = process.env.DSH_NODE_EXECUTABLE;
  const nodeModules = process.env.DSH_INSTALL_DIR && join(process.env.DSH_INSTALL_DIR, '..', '..');
  /*
   * 普通 Node 不能穿透 app.asar；打包安装的探测点是实际的 app.asar 文件，
   * 由子进程里的 Electron 按自身 ASAR-aware fs 加载内部包。npm 安装则直接探测 node_modules。
   */
  const asar = nodeModules && /^(.*?\.asar)(?:[\\/]|$)/i.exec(nodeModules)?.[1];
  const probePath = asar || (nodeModules && join(nodeModules, '@deepseek-ai', 'dsh-session-persistence-jsonl', 'lib', 'index.js'));
  if (!exe || !nodeModules || !probePath || !existsSync(exe) || !existsSync(probePath)) {
    t.skip('需要本机 DSH 安装与 ELECTRON_RUN_AS_NODE=1');
    return;
  }
  const fx = importFixture();
  try {
    fx.writeSession(join(fx.projA, 'proj-a', 'encoded-case.jsonl'), {
      cwd: 'D:\\项目 一 (A) ~x', title: '编码与协议', user: '问题', assistant: '回答',
    });
    const rawFile = join(fx.projA, 'proj-a', 'tool-case.jsonl');
    writeFileSync(rawFile, [
      { type: 'session-meta', cwd: 'D:\\项目 一 (A) ~x' },
      { type: 'message', role: 'user', timestamp: 1000, content: [{ type: 'input_text', text: 'Q' }] },
      { type: 'message', role: 'assistant', timestamp: 2000, content: [{ type: 'output_text', text: 'A' }] },
      { type: 'reasoning', timestamp: 2500, content: [{ type: 'text', text: 'think' }] },
      { type: 'function_call', callId: 'c1', name: 'read', arguments: '{}', timestamp: 3000 },
      { type: 'function_call_result', callId: 'c1', output: 'ok', timestamp: 4000 },
      { type: 'message', role: 'assistant', timestamp: 5000, content: [{ type: 'output_text', text: 'final' }] },
      /* 第二个 turn：step 编号必须从 1 重新开始（DSH v4 relationships 校验） */
      { type: 'message', role: 'user', timestamp: 6000, content: [{ type: 'input_text', text: 'Q2' }] },
      { type: 'message', role: 'assistant', timestamp: 7000, content: [{ type: 'output_text', text: 'A2' }] },
    ].map(x => JSON.stringify(x)).join('\n'));
    const res = mod.importSessions({ sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir });
    assert.equal(res.imported, 2, JSON.stringify(res.items));
    const expectedProject = '--D-~9879~76EE~0020~4E00~0020~0028A~0029~0020~007Ex--';
    assert.deepEqual(readdirSync(fx.sessionsDir), [expectedProject]);
    for (const rawId of ['encoded-case', 'tool-case']) {
      const sid = `session-${rawId}`;
      assert.ok(existsSync(join(fx.sessionsDir, expectedProject, mod.encodeSegment(sid), 'session.v4.jsonl.zstd')));
    }
    /* 给真实宿主预留的 temp 仅放探针；它把入参 root 当唯一数据根。 */
    const probe = join(fx.root, 'native-reader.mjs');
    const script = [
      "import { readFileSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "import { pathToFileURL } from 'node:url';",
      /* Electron 的 argv[1] 是脚本自身；配置固定取 argv[2]，避免把源码当 JSON。 */
      "const nodeModules = JSON.parse(readFileSync(process.argv[2], 'utf8')).nodeModules;",
      "const pkg = (name, file = 'lib/index.js') => pathToFileURL(join(nodeModules, '@deepseek-ai', name, file)).href;",
      "const { Context } = await import(pkg('cordis'));",
      "const { JsonlSessionPersistence } = await import(pkg('dsh-session-persistence-jsonl'));",
      "const { validateSessionLog } = await import(pkg('dsh-session-store'));",
      "const { root, expectedIds, cwd } = JSON.parse(readFileSync(process.argv[2], 'utf8'));",
      "const ctx = new Context();",
      "const logger = { info() {}, warn() {}, error() {}, debug() {} };",
      "const real = new JsonlSessionPersistence(ctx, { root, compression: 'zstd', listConcurrency: 2 });",
      "const listed = await real.list();",
      "const out = [];",
      "for (const s of listed) {",
      "  const h = await real.open(s.header.id, 'read');",
      "  try {",
      "    const got = await h.read();",
      "    validateSessionLog(s.header, got.events, 0);",
      "    out.push({ id: s.header.id, cwd: s.header.cwd, count: got.events.length, types: got.events.map(e => e.type), events: got.events });",
      "  } finally { await h.close(); }",
      "}",
      "console.log(JSON.stringify({ listed: listed.map(s => s.header.id).sort(), expectedIds: [...expectedIds].sort(), cwd, out }));",
    ].join('\n');
    writeFileSync(probe, script);
    const cfg = join(fx.root, 'config.json');
    writeFileSync(cfg, JSON.stringify({ nodeModules, root: fx.sessionsDir, cwd: 'D:\\项目 一 (A) ~x', expectedIds: ['session-encoded-case', 'session-tool-case'] }));
    const { spawnSync } = await import('node:child_process');
    const result = spawnSync(exe, [probe, cfg], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 30000,
    });
    assert.equal(result.status, 0, result.stderr || result.stdout);
    const { listed, expectedIds, cwd, out } = JSON.parse(result.stdout);
    assert.deepEqual(listed, expectedIds);
    assert.equal(out.length, 2);
    for (const item of out) {
      assert.equal(item.cwd, cwd);
      assert.equal(item.events.some(e => e.type === 'model/selection'), false);
      for (const h of item.events) {
        if (h.type === 'assistant/message') {
          assert.equal(h.data.stream.length, 0);
          assert.match(h.data.message.id, /^import-/);
          assert.equal(h.data.message.source.kind, 'model');
        }
        if (h.type === 'tool/result') {
          assert.equal(h.data.message.isError, false);
          assert.equal(h.surfaceOp, 'append');
        }
        if (h.type === 'turn/end') assert.deepEqual(h.data.reason, { kind: 'completed' });
      }
    }
    const toolCase = out.find(x => x.id === 'session-tool-case');
    assert.equal(toolCase.events.filter(e => e.type === 'assistant/message').length, 3, '工具结果后的最终回答与第二轮的 assistant 都不能被吞');
    assert.equal(toolCase.events.find(e => e.type === 'assistant/message').data.message.content.find(b => b.type === 'reasoning').text, 'think');
    assert.equal(toolCase.events.filter(e => e.type === 'tool/call').length, 1);
    assert.equal(toolCase.events.filter(e => e.type === 'tool/result').length, 1);
    assert.deepEqual(
      toolCase.events.filter(e => e.type === 'step/start').map(e => [e.data.turn, e.data.step]),
      [[1, 1], [2, 1]],
      '多轮会话每个 turn 的 step 从 1 重新编号',
    );

    /* 无 cwd 的实际导入落点必须是 _no-cwd；不写空字符串。 */
    const projUnknown = join(fx.root, 'no-project');
    mkdirSync(join(projUnknown, 'proj-u'), { recursive: true });
    writeFileSync(join(projUnknown, 'proj-u', 'bare.jsonl'), JSON.stringify({ type: 'message', role: 'user', timestamp: 1000, content: [{ type: 'input_text', text: 'Q' }] }) + '\n');
    const n = mod.importSessions({ keys: ['workbuddy:bare'], sources: [{ id: 'workbuddy', name: 'WorkBuddy', nameEn: 'WorkBuddy', kind: 'workbuddy', projects: projUnknown, db: '' }], sessionsDir: fx.sessionsDir, backupDir: fx.backupDir });
    assert.equal(n.imported, 1, JSON.stringify(n.items));
    assert.ok(existsSync(join(fx.sessionsDir, '_no-cwd', 'session-bare', 'session.v4.jsonl.zstd')));
    assert.equal(Object.hasOwn(mod.readZstdFrames(n.items[0].targetFile)[0], 'cwd'), false);

    /* 原生日志可能使用裸 UUID、无 session- 前缀：复制前若干字节做只读元数据探针，绝不原样搬旧导入产物。 */
    const installedRoot = join(process.env.DSH_HOME || '', 'sessions', '--D-java--', 'fca44f77-3267-4856-b70b-87d3008cd978', 'session.v4.jsonl.zstd');
    if (existsSync(installedRoot)) {
      const nativeCopy = join(fx.root, 'native-copy', '--D-java--', 'fca44f77-3267-4856-b70b-87d3008cd978', 'session.v4.jsonl.zstd');
      mkdirSync(dirname(nativeCopy), { recursive: true });
      copyFileSync(installedRoot, nativeCopy);
      writeFileSync(cfg, JSON.stringify({ nodeModules, root: join(fx.root, 'native-copy'), cwd: 'D:\\java', expectedIds: ['fca44f77-3267-4856-b70b-87d3008cd978'] }));
      const nativeRead = spawnSync(exe, [probe, cfg], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024,
      });
      assert.equal(nativeRead.status, 0, nativeRead.stderr || nativeRead.stdout);
      assert.deepEqual(JSON.parse(nativeRead.stdout).listed, ['fca44f77-3267-4856-b70b-87d3008cd978']);
    }
  } finally {
    fx.cleanup();
  }
});
