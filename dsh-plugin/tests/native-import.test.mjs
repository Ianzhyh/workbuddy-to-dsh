/**
 * 插件内「原生服务写入」路径：
 *   sessionPersistence.create/append/flush/close → 回读校验 → 预热投影缓存 → 挂载工作区。
 * 全部用假服务 + 临时目录，不读写真实 ~/.dsh。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const mod = await import(
  `file://${join(HERE, '..', 'lib', 'workbuddy-import.mjs').replace(/\\/g, '/')}?t=${Date.now()}`
);
const native = await import(
  `file://${join(HERE, '..', 'lib', 'native-import.mjs').replace(/\\/g, '/')}?t=${Date.now()}`
);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'wb-native-import-'));
  const projA = join(root, 'wb-projects');
  const sessionsDir = join(root, 'dsh-sessions');
  const backupDir = join(root, 'backups');
  const dshHome = join(root, '.dsh');
  mkdirSync(projA, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const writeSession = (name, { cwd = 'E:\\Demo', title = '标题一', user = '问题', assistant = '回答' } = {}) => {
    const file = join(projA, 'proj-a', `${name}.jsonl`);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${[
      { type: 'session-meta', cwd },
      { type: 'ai-title', aiTitle: title },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: user }], timestamp: 1000 },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: assistant }], timestamp: 2000 },
    ].map((r) => JSON.stringify(r)).join('\n')}\n`);
    return file;
  };
  const sources = [
    { id: 'workbuddy', name: 'WorkBuddy', nameEn: 'WorkBuddy', kind: 'workbuddy', projects: projA, db: '' },
  ];
  const cleanup = () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows 句柄 */ } };
  return { root, projA, sessionsDir, backupDir, dshHome, sources, writeSession, cleanup };
}

function fakePersistence({ shortRead = false, failCreate = false, failRead = false } = {}) {
  const calls = [];
  const logs = new Map();
  return {
    calls,
    logs,
    async create(header) {
      calls.push({ op: 'create', header });
      if (failCreate) throw new Error('simulated create failure');
      const events = [];
      logs.set(header.id, { header, events });
      return {
        async append(batch) {
          calls.push({ op: 'append', count: batch.length, seqs: batch.map((e) => e.seq) });
          events.push(...batch);
        },
        async flush() { calls.push({ op: 'flush' }); },
        async close() { calls.push({ op: 'close' }); },
      };
    },
    async open(id, access) {
      calls.push({ op: 'open', id, access });
      const rec = logs.get(id);
      if (!rec) throw new Error(`session "${id}" not found`);
      return {
        async read() {
          if (failRead) throw new Error('simulated read failure');
          return { events: shortRead ? rec.events.slice(0, 1) : rec.events.slice() };
        },
        async close() { calls.push({ op: 'close-read' }); },
      };
    },
  };
}

function fakeCtx({ persistence, workspace, sessions, agents } = {}) {
  const calls = { warm: [], attach: [], createWorkspace: [], resolve: [] };
  const workspaces = new Map();
  const registry = workspace === false ? undefined : {
    async resolveByPath(cwd) {
      calls.resolve.push(cwd);
      return workspaces.get(cwd);
    },
    async create(cwd, title) {
      calls.createWorkspace.push({ cwd, title });
      const entity = {
        id: `ws-${workspaces.size + 1}`,
        path: cwd,
        title,
        async attachSession(id) { calls.attach.push({ cwd, id }); },
      };
      workspaces.set(cwd, entity);
      return entity;
    },
    list() { return [...workspaces.values()]; },
  };
  const services = {
    sessionPersistence: persistence,
    workspaceRegistry: registry,
    sessionProjectionCache: {
      async warm(id) { calls.warm.push(id); return true; },
    },
    ...(sessions ? { sessions } : {}),
    ...(agents ? { agents } : {}),
  };
  return { ctx: { get: (name) => services[name] }, calls };
}

test('runNativeImportRequest：原生写入、回读校验、预热投影缓存并挂载工作区', async () => {
  const fx = fixture();
  try {
    fx.writeSession('s1', { cwd: 'E:\\Demo', title: '原生写入' });
    const persistence = fakePersistence();
    const { ctx, calls } = fakeCtx({ persistence });
    const res = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'] }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res.ok, true);
    assert.equal(res.native, true);
    assert.equal(res.imported, 1, JSON.stringify(res.items));
    assert.equal(res.failed, 0);
    assert.equal(res.needRestart, false, '原生写入后不需要重启');
    const item = res.items[0];
    assert.equal(item.native, true);
    assert.equal(item.attached, true);
    assert.equal(item.warmed, true);
    assert.equal(item.workspacePath, 'E:\\Demo');

    /* 写入顺序：create → append → flush → close → open(read) → close */
    assert.deepEqual(persistence.calls.map((c) => c.op), ['create', 'append', 'flush', 'close', 'open', 'close-read']);
    const header = persistence.calls[0].header;
    assert.equal(header.version, 4);
    assert.equal(header.id, 'session-s1');
    assert.equal(header.cwd, 'E:\\Demo');
    assert.equal(header.isSeeded, false);
    assert.equal(header.delegationDepth, 0);
    assert.equal('agentPreset' in header, false, '导入的历史会话不预设 Agent 配置');

    const appended = persistence.logs.get('session-s1').events;
    assert.ok(appended.length > 0);
    assert.deepEqual(appended.map((e) => e.seq), appended.map((_, i) => i), 'seq 从 0 连续递增');
    assert.equal(appended[0].type, 'turn/start');
    for (const forbidden of ['permission/preset', 'sandbox/mode', 'approval/policy']) {
      assert.equal(appended.some((e) => e.type === forbidden), false, `导入日志不应写 ${forbidden}；权限沿用 DSH 当前设置`);
    }
    assert.ok(appended.some((e) => e.type === 'session/title'), '带标题的会话必须写 session/title');
    assert.equal(persistence.calls.find((c) => c.op === 'open').access, 'read');

    assert.deepEqual(calls.warm, ['session-s1'], '导入后应预热投影缓存');
    assert.equal(calls.createWorkspace.length, 1);
    assert.equal(calls.createWorkspace[0].cwd, 'E:\\Demo');
    assert.deepEqual(calls.attach, [{ cwd: 'E:\\Demo', id: 'session-s1' }]);
  } finally {
    fx.cleanup();
  }
});

test('runNativeImportRequest：孤立工具调用/结果先修复再写入，item 与结果带 repair 统计', async () => {
  const fx = fixture();
  try {
    const file = join(fx.projA, 'proj-a', 'orphan.jsonl');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${[
      { type: 'session-meta', cwd: 'E:\\Demo' },
      { type: 'message', role: 'user', timestamp: 1000, content: [{ type: 'input_text', text: 'Q' }] },
      { type: 'function_call', callId: 'c1', name: 'read', arguments: '{}', timestamp: 2000 },
      { type: 'function_call_result', callId: 'ghost', output: 'x', timestamp: 2500 },
      { type: 'message', role: 'assistant', timestamp: 3000, content: [{ type: 'output_text', text: 'A' }] },
    ].map((r) => JSON.stringify(r)).join('\n')}\n`);
    const persistence = fakePersistence();
    const { ctx, calls } = fakeCtx({ persistence });
    const res = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:orphan'] }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res.imported, 1, JSON.stringify(res.items));
    assert.equal(res.failed, 0);
    assert.equal(res.repaired, 2);
    assert.deepEqual(res.items[0].repair, { orphanResults: 1, syntheticResults: 1, duplicateCalls: 0 });
    const appended = persistence.logs.get('session-orphan').events;
    assert.deepEqual(appended.filter((e) => e.type === 'tool/call').map((e) => e.data.callId), ['c1']);
    const results = appended.filter((e) => e.type === 'tool/result');
    assert.equal(results.length, 1);
    assert.equal(results[0].data.message.toolCallId, 'c1');
    assert.equal(results[0].data.message.isError, true);
    assert.equal(appended.some((e) => e.type === 'permission/preset'), false);
    assert.equal(calls.attach.length, 1, '修复后的会话应正常挂载工作区');
  } finally {
    fx.cleanup();
  }
});

test('工作区注册表不可用时回退 workspace.json：挂到已存在项目，没有则新建并登记', async () => {
  const fx = fixture();
  try {
    fx.writeSession('s1', { cwd: 'E:\\Demo' });
    const storeFile = join(fx.dshHome, 'storages', 'workspace.json');
    mkdirSync(dirname(storeFile), { recursive: true });
    writeFileSync(storeFile, JSON.stringify({
      unit: { name: 'workspace', version: 2 },
      global: { initialized: true, workspaceIds: ['w-existing'] },
      tables: {
        workspaces: {
          'w-existing': { path: 'E:\\Demo', title: 'Demo', sessionIds: [], createdAt: 'x', updatedAt: 'x' },
        },
      },
    }, null, 2));

    const persistence = fakePersistence();
    const { ctx } = fakeCtx({ persistence, workspace: false });
    const res = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'] }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res.imported, 1, JSON.stringify(res.items));
    assert.equal(res.items[0].attached, true);
    assert.equal(res.items[0].workspacePath, 'E:\\Demo');
    const store = JSON.parse(readFileSync(storeFile, 'utf8'));
    assert.deepEqual(store.tables.workspaces['w-existing'].sessionIds, ['session-s1']);
    assert.deepEqual(store.global.workspaceIds, ['w-existing'], '已有工作区不应产生新条目');

    /* 没有对应路径的 cwd → 新建工作区并挂入 global.workspaceIds */
    fx.writeSession('s2', { cwd: 'D:\\其它 项目' });
    const res2 = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s2'] }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res2.imported, 1, JSON.stringify(res2.items));
    assert.equal(res2.items[0].attached, true);
    const store2 = JSON.parse(readFileSync(storeFile, 'utf8'));
    const created = Object.values(store2.tables.workspaces).find((w) => w.path === 'D:\\其它 项目');
    assert.ok(created, '应新建 cwd 对应的工作区');
    assert.deepEqual(created.sessionIds, ['session-s2']);
    assert.equal(store2.global.workspaceIds.length, 2);
    assert.ok(store2.global.workspaceIds.includes(Object.keys(store2.tables.workspaces).find((k) => store2.tables.workspaces[k].path === 'D:\\其它 项目')));
  } finally {
    fx.cleanup();
  }
});

test('DSH 0.4 workspace 存储域 v3：按默认环境主目录挂载，新建时写 environments 表而不是 record.path', async () => {
  const fx = fixture();
  try {
    fx.writeSession('s1', { cwd: 'E:\\Demo' });
    const storeFile = join(fx.dshHome, 'storages', 'workspace.json');
    mkdirSync(dirname(storeFile), { recursive: true });
    writeFileSync(storeFile, JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      global: { initialized: true, workspaceIds: ['w-existing'], archivedSessionIds: [], pinnedSessionIds: [] },
      tables: {
        workspaces: {
          'w-existing': {
            title: 'Demo', defaultEnvironmentId: 'env-existing', sessionIds: [], createdAt: 'x', updatedAt: 'x',
          },
        },
        environments: {
          'env-existing': {
            resources: [{ kind: 'dir', path: 'E:\\Demo' }], createdAt: 'x', updatedAt: 'x',
          },
        },
      },
    }, null, 2));

    const persistence = fakePersistence();
    const { ctx } = fakeCtx({ persistence, workspace: false });
    const res = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'] }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res.imported, 1, JSON.stringify(res.items));
    assert.equal(res.items[0].attached, true);
    assert.equal(res.items[0].workspacePath, 'E:\\Demo');
    const store = JSON.parse(readFileSync(storeFile, 'utf8'));
    assert.deepEqual(store.tables.workspaces['w-existing'].sessionIds, ['session-s1']);
    assert.deepEqual(store.global.workspaceIds, ['w-existing'], '命中已有环境主目录不应新建工作区');

    /* 没有对应目录的 cwd → 新建 v3 工作区 + 环境记录，且不再写 v2 的 path 字段 */
    fx.writeSession('s2', { cwd: 'D:\\其它 项目' });
    const res2 = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s2'] }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res2.imported, 1, JSON.stringify(res2.items));
    assert.equal(res2.items[0].attached, true);
    const store2 = JSON.parse(readFileSync(storeFile, 'utf8'));
    const createdId = store2.global.workspaceIds.find((id) => id !== 'w-existing');
    assert.ok(createdId, '应把新建工作区登记进 global.workspaceIds');
    const created = store2.tables.workspaces[createdId];
    assert.equal('path' in created, false, 'v3 工作区记录不应再带 path');
    assert.ok(created.defaultEnvironmentId, '应指向默认环境');
    const env = store2.tables.environments[created.defaultEnvironmentId];
    assert.ok(env, '应写入 environments 表');
    assert.deepEqual(env.resources[0], { kind: 'dir', path: 'D:\\其它 项目' });
    assert.deepEqual(created.sessionIds, ['session-s2']);

    /* 0.4 单归属：会话已记在另一个工作区名下时，不能再写进第二个工作区 */
    fx.writeSession('s3', { cwd: 'E:\\Demo' });
    const pre = JSON.parse(readFileSync(storeFile, 'utf8'));
    pre.tables.environments['env-other'] = {
      resources: [{ kind: 'dir', path: 'D:\\Other' }], createdAt: 'x', updatedAt: 'x',
    };
    pre.tables.workspaces['w-other'] = {
      title: 'Other', defaultEnvironmentId: 'env-other', sessionIds: ['session-s3'], createdAt: 'x', updatedAt: 'x',
    };
    pre.global.workspaceIds.push('w-other');
    writeFileSync(storeFile, JSON.stringify(pre, null, 2));
    const res3 = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s3'] }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res3.imported, 1, JSON.stringify(res3.items));
    assert.equal(res3.items[0].attached, true);
    assert.equal(res3.items[0].workspacePath, 'D:\\Other');
    const after = JSON.parse(readFileSync(storeFile, 'utf8'));
    const owners = Object.entries(after.tables.workspaces)
      .filter(([, w]) => Array.isArray(w.sessionIds) && w.sessionIds.includes('session-s3'))
      .map(([id]) => id);
    assert.deepEqual(owners, ['w-other'], '同一会话只能属于一个工作区，不得双写');
    assert.equal(after.tables.workspaces['w-existing'].sessionIds.includes('session-s3'), false);
  } finally {
    fx.cleanup();
  }
});

test('没有 sessionPersistence 服务时回退手写 zstd 文件（旧宿主/CLI 行为）', async () => {
  const fx = fixture();
  try {
    fx.writeSession('s1', { cwd: 'E:\\Demo' });
    const { ctx } = fakeCtx({ persistence: undefined });
    const res = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'] }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res.imported, 1, JSON.stringify(res.items));
    assert.equal(res.native, false);
    assert.equal(res.needRestart, true, '回退手写路径仍需要重启 dsh 才能看到');
    const target = res.items[0].targetFile;
    assert.ok(existsSync(target), '落后备用的手写会话文件应存在');
    const rows = mod.readZstdFrames(target);
    assert.equal(rows[0].type, 'session');
    assert.equal(rows[0].cwd, 'E:\\Demo');
    assert.ok(rows.some((r) => r.type === 'session/title'));
  } finally {
    fx.cleanup();
  }
});

test('已存在且未 force → skipped 不调用写入；force → 先备份旧文件再重建', async () => {
  const fx = fixture();
  try {
    fx.writeSession('s1', { cwd: 'E:\\Demo', title: '第一次' });
    const persistence = fakePersistence();
    const { ctx, calls } = fakeCtx({ persistence });
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome };
    const first = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'] }, opts);
    assert.equal(first.imported, 1, JSON.stringify(first.items));

    /* 模拟磁盘上已存在上一版会话文件（真实 DSH 写入后它就在 targetFile） */
    const target = first.items[0].targetFile;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'OLD-SESSION-BYTES');

    const again = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'] }, opts);
    assert.equal(again.imported, 0);
    assert.equal(again.skipped, 1);
    assert.equal(again.items[0].status, 'skipped');

    const force = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'], force: true }, opts);
    assert.equal(force.imported, 1, JSON.stringify(force.items));
    assert.equal(force.backups, 1);
    const bak = force.items[0].backup;
    assert.ok(bak && existsSync(bak), '覆盖前必须备份旧文件');
    assert.equal(readFileSync(bak, 'utf8'), 'OLD-SESSION-BYTES');
    assert.equal(existsSync(target), false, '旧会话目录应已移除，等待 DSH 重新创建');
    assert.equal(force.items[0].native, true);
    assert.equal(calls.warm.filter((id) => id === 'session-s1').length, 2, '首次与 force 各预热一次');
  } finally {
    fx.cleanup();
  }
});

test('回读校验不足 → 该项记为失败且不挂载工作区', async () => {
  const fx = fixture();
  try {
    fx.writeSession('s1', { cwd: 'E:\\Demo' });
    const persistence = fakePersistence({ shortRead: true });
    const { ctx, calls } = fakeCtx({ persistence });
    const res = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'] }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res.imported, 0);
    assert.equal(res.failed, 1);
    assert.match(res.items[0].error, /回读校验失败/);
    assert.deepEqual(calls.warm, [], '回读失败不应预热缓存');
    assert.deepEqual(calls.attach, [], '回读失败不应挂载工作区');
  } finally {
    fx.cleanup();
  }
});

test('历史遗留项目目录里的同 id 会话：盘点认作已存在；未 force 跳过，force 备份真实文件并清掉遗留目录', async () => {
  const fx = fixture();
  try {
    fx.writeSession('s1', { cwd: 'E:\\Demo', title: '遗留会话' });
    /* 旧导入器把 cwd 编码成了字面量目录（--E-Demo-legacy--）；规范路径在 --E-Demo-- */
    const legacyDir = join(fx.sessionsDir, '--E-Demo-legacy--', 'session-s1');
    const legacyFile = join(legacyDir, 'session.v4.jsonl.zstd');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(legacyFile, 'LEGACY-BYTES');
    /* 再来一份重复的遗留目录：findLog 会因 duplicate 报错，force 应一并清掉 */
    const legacyDir2 = join(fx.sessionsDir, '--E-另一个遗留--', 'session-s1');
    const legacyFile2 = join(legacyDir2, 'session.v4.jsonl.zstd');
    mkdirSync(legacyDir2, { recursive: true });
    writeFileSync(legacyFile2, 'LEGACY-BYTES-2');

    const listed = mod.listWorkBuddySessions({ sources: fx.sources, sessionsDir: fx.sessionsDir });
    assert.equal(listed.length, 1);
    assert.equal(listed[0].exists, true, '同 id 的遗留目录也必须算已导入（对齐 DSH findLog 的全目录查找）');
    assert.ok(listed[0].existingFile, '应给出真实存储文件供备份');
    assert.ok(listed[0].existingFile.endsWith('session.v4.jsonl.zstd'));

    const persistence = fakePersistence();
    const { ctx, calls } = fakeCtx({ persistence });
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome };

    const skip = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'] }, opts);
    assert.equal(skip.imported, 0);
    assert.equal(skip.skipped, 1, '存在遗留同 id 会话时应跳过，而不是失败 already exists');
    assert.equal(skip.failed, 0);
    assert.equal(persistence.calls.length, 0, '跳过时不应调用持久层');

    const force = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'], force: true }, opts);
    assert.equal(force.imported, 1, JSON.stringify(force.items));
    assert.equal(force.failed, 0);
    assert.equal(force.backups, 2, '两个同 id 旧目录都要备份，不能只备第一份');
    const baks = force.items[0].backups || [force.items[0].backup];
    assert.equal(baks.length, 2);
    for (const bak of baks) assert.ok(bak && existsSync(bak), '应备份每一个真实存储的旧文件');
    assert.deepEqual(
      baks.map((bak) => readFileSync(bak, 'utf8')).sort(),
      ['LEGACY-BYTES', 'LEGACY-BYTES-2'],
      '两份旧目录内容都必须保留在备份里',
    );
    assert.equal(existsSync(legacyDir), false, '遗留目录应被移除');
    assert.equal(existsSync(legacyDir2), false, '重复的遗留目录也应被移除');
    assert.equal(persistence.calls[0].op, 'create');
    assert.equal(persistence.calls[0].header.id, 'session-s1');
    assert.equal(persistence.calls[0].header.cwd, 'E:\\Demo');
    assert.equal(force.items[0].attached, true);

    /* 手写回退路径（CLI/控制台）同样处理遗留目录 */
    const legacyDir3 = join(fx.sessionsDir, '--E-Demo-legacy--', 'session-s1');
    mkdirSync(legacyDir3, { recursive: true });
    writeFileSync(join(legacyDir3, 'session.v4.jsonl.zstd'), 'LEGACY-3');
    const hand = mod.importSessions({ keys: ['workbuddy:s1'], force: true, sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir });
    assert.equal(hand.imported, 1, JSON.stringify(hand.items));
    assert.equal(existsSync(legacyDir3), false);
    assert.ok(existsSync(hand.items[0].targetFile), '应写回规范路径');
    assert.equal(calls.warm.length, 1, '只有原生 force 那次预热缓存');
  } finally {
    fx.cleanup();
  }
});

test('force 覆盖活跃会话被拒绝：旧文件不动、不调用持久层', async () => {
  const fx = fixture();
  try {
    fx.writeSession('s1', { cwd: 'E:\\Demo', title: '活跃会话' });
    const target = join(fx.sessionsDir, '--E-Demo--', 'session-s1', 'session.v4.jsonl.zstd');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'LIVE-OLD-BYTES');
    const persistence = fakePersistence();
    const { ctx } = fakeCtx({
      persistence,
      sessions: { get: (id) => (id === 'session-s1' ? { id } : undefined) },
    });
    const res = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'], force: true }, {
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
    });
    assert.equal(res.imported, 0);
    assert.equal(res.failed, 1);
    assert.match(res.items[0].error, /拒绝覆盖.*打开/);
    assert.equal(readFileSync(target, 'utf8'), 'LIVE-OLD-BYTES', '拒绝时旧文件必须原样保留');
    assert.equal(persistence.calls.length, 0, '拒绝时不能调用持久层');
    assert.equal(res.backups, 0);
  } finally {
    fx.cleanup();
  }
});

test('force 写入/回读失败可回滚：旧会话恢复原位、备份保留、错误带备份路径', async () => {
  for (const mode of ['create', 'read']) {
    const fx = fixture();
    try {
      fx.writeSession('s1', { cwd: 'E:\\Demo', title: '失败回滚' });
      const targetDir = join(fx.sessionsDir, '--E-Demo--', 'session-s1');
      const target = join(targetDir, 'session.v4.jsonl.zstd');
      mkdirSync(targetDir, { recursive: true });
      writeFileSync(target, 'OLD-STABLE-BYTES');
      const persistence = fakePersistence(mode === 'create' ? { failCreate: true } : { failRead: true });
      const { ctx } = fakeCtx({ persistence });
      const res = await native.runNativeImportRequest(ctx, { keys: ['workbuddy:s1'], force: true }, {
        sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dshHome: fx.dshHome,
      });
      assert.equal(res.imported, 0, mode);
      assert.equal(res.failed, 1, mode);
      const err = String(res.items[0].error);
      assert.match(err, /旧会话已恢复/, mode);
      assert.match(err, /备份：/, mode);
      assert.equal(readFileSync(target, 'utf8'), 'OLD-STABLE-BYTES', `${mode} 失败后旧文件必须恢复原状`);
      assert.ok(res.items[0].backup && existsSync(res.items[0].backup), `${mode} 失败时仍应有备份`);
      assert.equal(
        readdirSync(fx.root).filter((n) => n.startsWith('.import-staging-')).length,
        0,
        '回滚后不能残留暂存目录',
      );
    } finally {
      fx.cleanup();
    }
  }
});

test('多轮会话：step 在每个 turn 内从 1 重新编号；无源标题时用首条用户消息作 fallback 标题', () => {
  const events = mod.toDshEvents({
    title: '',
    cwd: 'E:\\Demo',
    msgs: [
      { kind: 'user', text: '第一问', time: 1000 },
      { kind: 'assistant', text: '第一答', time: 2000 },
      { kind: 'user', text: '第二问', time: 3000 },
      { kind: 'assistant', text: '第二答', time: 4000 },
    ],
  }, 'session-t', 1000);
  const list = events.slice(1);
  /* DSH assertReleasedV4Relationships：turn/start 重置 nextStep=1，step 不能跨 turn 全局递增 */
  assert.deepEqual(
    list.filter((e) => e.type === 'step/start').map((e) => [e.data.turn, e.data.step]),
    [[1, 1], [2, 1]],
    '每个 turn 的第一个 step 必须是 step 1',
  );
  assert.deepEqual(
    list.filter((e) => e.type === 'step/end').map((e) => [e.data.turn, e.data.step]),
    [[1, 1], [2, 1]],
    'step/end 必须与 step/start 的 turn/step 对应',
  );
  assert.equal(list.filter((e) => e.type === 'turn/start').length, 2);
  assert.equal(list.filter((e) => e.type === 'turn/end').length, 2);

  const title = list.find((e) => e.type === 'session/title');
  assert.ok(title, '无源标题时应从首条用户消息生成 fallback 标题（避免侧边栏全是未命名）');
  assert.equal(title.data.title, '第一问');
  assert.equal(title.data.source.kind, 'fallback');
  assert.equal(title.data.messageSeqs[0], list.find((e) => e.type === 'user/message').seq);
  assert.ok(Buffer.byteLength(title.data.title, 'utf8') <= 80, '标题不得超过 80 UTF-8 字节');
});

test('扫描缓存：同文件重复盘点命中缓存，源文件变化后失效', () => {
  const fx = fixture();
  try {
    fx.writeSession('s1', { cwd: 'E:\\Demo', title: '旧标题' });
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir };
    const first = mod.listWorkBuddySessions(opts);
    assert.equal(first.length, 1);
    assert.equal(first[0].title, '旧标题');
    const second = mod.listWorkBuddySessions(opts);
    assert.equal(second.length, 1);
    assert.equal(second[0].title, '旧标题');

    fx.writeSession('s1', { cwd: 'E:\\Demo', title: '新标题', user: '换了内容' });
    const third = mod.listWorkBuddySessions(opts);
    assert.equal(third.length, 1);
    assert.equal(third[0].title, '新标题', '文件变化后缓存必须失效');
  } finally {
    fx.cleanup();
  }
});
