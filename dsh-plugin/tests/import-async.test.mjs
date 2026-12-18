/**
 * T-09 异步化回归：同步/异步扫描与导入结果一致、缓存语义、进度/取消、worker 降级、
 * 主线程响应性（心跳）与会话之间让出事件循环。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(HERE, '..', 'lib');

const mod = await import(
  `file://${join(LIB, 'workbuddy-import.mjs').replace(/\\/g, '/')}?t=${Date.now()}`
);
/* worker-client 必须用无 query 的 URL 导入：scan.mjs 依赖的是同一份模块实例（同一单例）。 */
const worker = await import(pathToFileURL(join(LIB, 'import', 'worker-client.mjs')).href);

function writeWorkBuddySession(file, { cwd = 'E:\\Demo', title = 'T', user = 'hi', assistant = 'yo', extraMsgs = 0 } = {}) {
  mkdirSync(dirname(file), { recursive: true });
  const rows = [
    { type: 'session-meta', cwd },
    { type: 'ai-title', aiTitle: title },
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: user }], timestamp: 1000 },
  ];
  for (let i = 0; i < extraMsgs; i += 1) {
    rows.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `a${i}` }], timestamp: 2000 + i });
  }
  rows.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: assistant }], timestamp: 5000 });
  writeFileSync(file, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`);
}

function makeFixture(prefix = 'wb-async-', { withExisting = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const wbProj = join(root, 'wb-projects');
  const qoderProj = join(root, 'qoder-projects');
  const codexProj = join(root, 'codex-projects');
  const sessionsDir = join(root, 'dsh-sessions');
  const backupDir = join(root, 'backups');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(join(wbProj, 'proj-a'), { recursive: true });
  mkdirSync(join(wbProj, 'proj-b'), { recursive: true });
  mkdirSync(join(qoderProj, 'q-proj'), { recursive: true });
  mkdirSync(join(codexProj, '2026', '12', '18'), { recursive: true });

  writeWorkBuddySession(join(wbProj, 'proj-a', 's1.jsonl'), { cwd: 'E:\\Demo', title: '会话一' });
  writeWorkBuddySession(join(wbProj, 'proj-a', 's2.jsonl'), { cwd: 'E:\\Demo', title: '会话二', extraMsgs: 3 });
  writeWorkBuddySession(join(wbProj, 'proj-b', 's3.jsonl'), { cwd: 'D:\\Other', title: '会话三' });
  writeFileSync(join(qoderProj, 'q-proj', 'q1.jsonl'), `${[
    {
      type: 'user', uuid: 'u1', parentUuid: null, cwd: 'E:\\Qoder',
      message: { role: 'user', content: [{ type: 'text', text: 'q问' }] },
      timestamp: '2026-12-18T00:00:00Z',
    },
    {
      type: 'assistant', uuid: 'a1', parentUuid: 'u1',
      message: { role: 'assistant', content: [{ type: 'text', text: 'q答' }] },
      timestamp: '2026-12-18T00:00:01Z',
    },
  ].map((r) => JSON.stringify(r)).join('\n')}\n`);
  writeFileSync(
    join(codexProj, '2026', '12', '18', 'rollout-2026-12-18T00-00-00-019fe0a0-a618-7841-9030-000000000001.jsonl'),
    `${[
      { type: 'session_meta', payload: { cwd: 'E:\\Codex' } },
      {
        type: 'response_item', timestamp: '2026-12-18T00:00:00Z',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'c问' }] },
      },
      {
        type: 'response_item', timestamp: '2026-12-18T00:00:01Z',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'c答' }] },
      },
    ].map((r) => JSON.stringify(r)).join('\n')}\n`,
  );

  if (withExisting) {
    const legacyDir = join(sessionsDir, '--E-Demo--', 'session-s1');
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, 'session.v4.jsonl.zstd'), 'EXISTING');
  }

  const sources = [
    { id: 'workbuddy', name: 'WorkBuddy', nameEn: 'WorkBuddy', kind: 'workbuddy', projects: wbProj, db: '' },
    { id: 'qoder', name: 'Qoder', nameEn: 'Qoder', kind: 'qoder', projects: qoderProj, db: '' },
    { id: 'codex', name: 'Codex', nameEn: 'Codex', kind: 'codex', projects: codexProj, db: '' },
  ];
  return {
    root, sessionsDir, backupDir, sources,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** 把结果中的临时根路径替换成占位符后比较（两个独立夹具的根目录不同）。 */
function normalizePaths(value, root) {
  const escaped = JSON.stringify(root).slice(1, -1);
  return JSON.parse(JSON.stringify(value).split(escaped).join('<ROOT>'));
}

const FIXTURE_FILES = 5; // 3 workbuddy + 1 qoder + 1 codex

test('listWorkBuddySessionsAsync 与同步结果 deepEqual；缓存条数一致且进度回调完整', async () => {
  const fx = makeFixture('wb-async-scan-', { withExisting: true });
  try {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir };
    const sync = mod.listWorkBuddySessions(opts);
    const cacheSync = mod.importScanCacheSize();
    assert.equal(sync.length, FIXTURE_FILES);
    assert.equal(sync.filter((s) => s.exists).length, 1, '遗留目录同 id 文件应被判为已导入');
    assert.equal(cacheSync, FIXTURE_FILES);

    mod.clearImportScanCache();
    const progress = [];
    const asyncList = await mod.listWorkBuddySessionsAsync(opts, { onProgress: (p) => progress.push(p) });
    assert.deepEqual(asyncList, sync, '异步扫描结果必须与同步逐项一致');
    assert.equal(mod.importScanCacheSize(), cacheSync, '缓存条数必须一致');

    assert.equal(progress.length, FIXTURE_FILES);
    assert.deepEqual(progress.map((p) => p.done), [1, 2, 3, 4, 5]);
    assert.ok(progress.every((p) => p.total === FIXTURE_FILES && typeof p.current === 'string' && p.current.length > 0));

    const status = worker.getScanWorkerStatus();
    assert.ok(status.spawned >= 1, '应通过真实 worker 解析');
    assert.equal(status.jobsDone, FIXTURE_FILES);

    /* clientId / minMsgs 过滤路径一致 */
    mod.clearImportScanCache();
    const filteredSync = mod.listWorkBuddySessions({ ...opts, clientId: 'workbuddy', minMsgs: 3 });
    mod.clearImportScanCache();
    const filteredAsync = await mod.listWorkBuddySessionsAsync({ ...opts, clientId: 'workbuddy', minMsgs: 3 });
    assert.deepEqual(filteredAsync, filteredSync);
  } finally {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    fx.cleanup();
  }
});

test('异步扫描共享主进程缓存：命中不调用 worker、源文件变更失效、prune 清理删除项', async () => {
  const fx = makeFixture('wb-async-cache-');
  try {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir };
    const first = await mod.listWorkBuddySessionsAsync(opts);
    const jobsAfterFirst = worker.getScanWorkerStatus().jobsDone;
    assert.equal(jobsAfterFirst, FIXTURE_FILES);
    const cacheAfterFirst = mod.importScanCacheSize();
    assert.equal(cacheAfterFirst, FIXTURE_FILES);

    const second = await mod.listWorkBuddySessionsAsync(opts);
    assert.deepEqual(second, first);
    assert.equal(worker.getScanWorkerStatus().jobsDone, jobsAfterFirst, '缓存命中不应再调用 worker');
    assert.equal(mod.importScanCacheSize(), cacheAfterFirst);

    /* 修改一个源文件（大小与 mtime 变化）→ 只重解析该文件 */
    const changedFile = join(fx.root, 'wb-projects', 'proj-a', 's1.jsonl');
    writeWorkBuddySession(changedFile, { cwd: 'E:\\Demo', title: '改过的标题', assistant: '变化的回答内容' });
    const third = await mod.listWorkBuddySessionsAsync(opts);
    assert.ok(third.some((s) => s.title === '改过的标题'));
    assert.equal(worker.getScanWorkerStatus().jobsDone, jobsAfterFirst + 1, '只应重解析变更的那一个文件');

    /* 删除源文件后 prune 清掉对应缓存项 */
    rmSync(changedFile);
    assert.equal(mod.pruneImportScanCache(), 1);
    assert.equal(mod.importScanCacheSize(), cacheAfterFirst - 1);
  } finally {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    fx.cleanup();
  }
});

test('worker 降级：useWorker:false 与 worker 启动失败均退回进程内异步解析，结果一致且可恢复', async () => {
  const fx = makeFixture('wb-async-fallback-');
  try {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir };
    const sync = mod.listWorkBuddySessions(opts);

    mod.clearImportScanCache();
    const noWorker = await mod.listWorkBuddySessionsAsync(opts, { useWorker: false });
    assert.deepEqual(noWorker, sync);
    assert.equal(worker.getScanWorkerStatus().jobsDone, 0);

    await worker.resetScanWorker();
    worker.setScanWorkerFactory(() => { throw new Error('spawn denied'); });
    mod.clearImportScanCache();
    const fallback = await mod.listWorkBuddySessionsAsync(opts);
    assert.deepEqual(fallback, sync, 'worker 启动失败时结果仍应与同步一致');
    const status = worker.getScanWorkerStatus();
    assert.equal(status.jobsDone, 0);
    assert.match(status.disabledReason, /spawn denied|不可用/);

    /* reset 后重新启用真实 worker */
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    const recovered = await mod.listWorkBuddySessionsAsync(opts);
    assert.deepEqual(recovered, sync);
    assert.ok(worker.getScanWorkerStatus().jobsDone >= FIXTURE_FILES);
  } finally {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    fx.cleanup();
  }
});

test('异步扫描支持取消：预先中止立即拒绝、中途取消停止后续文件、worker 仍可复用', async () => {
  const fx = makeFixture('wb-async-abort-');
  try {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    const opts = { sources: fx.sources, sessionsDir: fx.sessionsDir };
    const pre = new AbortController();
    pre.abort();
    await assert.rejects(
      () => mod.listWorkBuddySessionsAsync(opts, { signal: pre.signal }),
      (error) => error?.name === 'AbortError',
    );

    await worker.resetScanWorker();
    mod.clearImportScanCache();
    const ctrl = new AbortController();
    const seen = [];
    await assert.rejects(
      () => mod.listWorkBuddySessionsAsync(opts, {
        signal: ctrl.signal,
        onProgress: (p) => {
          seen.push(p.done);
          if (p.done === 1) ctrl.abort();
        },
      }),
      (error) => error?.name === 'AbortError',
    );
    assert.deepEqual(seen, [1], '取消后不应继续处理后续文件');

    mod.clearImportScanCache();
    const sync = mod.listWorkBuddySessions(opts);
    mod.clearImportScanCache();
    const after = await mod.listWorkBuddySessionsAsync(opts);
    assert.deepEqual(after, sync, '取消后 worker 仍应可复用');
  } finally {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    fx.cleanup();
  }
});

test('异步扫描期间主线程仍可响应：大文件解析时心跳定时器持续触发', async () => {
  const fx = makeFixture('wb-async-hb-');
  try {
    await worker.resetScanWorker();
    const bigDir = join(fx.root, 'wb-projects', 'proj-big');
    mkdirSync(bigDir, { recursive: true });
    const line = JSON.stringify({
      type: 'message', role: 'user',
      content: [{ type: 'input_text', text: 'x'.repeat(300) }],
      timestamp: 1000,
    });
    const lines = [
      JSON.stringify({ type: 'session-meta', cwd: 'E:\\Big' }),
      JSON.stringify({ type: 'ai-title', aiTitle: '大文件' }),
      ...Array(30000).fill(line),
    ];
    writeFileSync(join(bigDir, 'big.jsonl'), `${lines.join('\n')}\n`);

    mod.clearImportScanCache();
    let ticks = 0;
    let maxGap = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      if (now - last > maxGap) maxGap = now - last;
      last = now;
      ticks += 1;
    }, 5);
    let list;
    try {
      list = await mod.listWorkBuddySessionsAsync(
        { sources: fx.sources, sessionsDir: fx.sessionsDir, clientId: 'workbuddy' },
      );
    } finally {
      clearInterval(timer);
    }
    assert.ok(list.some((s) => s.title === '大文件' && s.msgs === 30000));
    assert.ok(
      ticks >= 2,
      `扫描期间心跳应持续触发（实际 ${ticks} 次，最大间隔 ${Math.round(maxGap)}ms）；同步实现会 0 次`,
    );
  } finally {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    fx.cleanup();
  }
});

test('importSessionsAsync 与 importSessions 结果一致（dryRun / 写入 / force 备份 / 预先取消）', async () => {
  const syncFx = makeFixture('wb-async-parity-sync-');
  const asyncFx = makeFixture('wb-async-parity-async-');
  try {
    await worker.resetScanWorker();
    const common = (fx) => ({
      sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir,
    });

    /* dryRun：不落盘，可转换列表与统计一致 */
    mod.clearImportScanCache();
    const syncDry = mod.importSessions({ ...common(syncFx), dryRun: true });
    mod.clearImportScanCache();
    const asyncDry = await mod.importSessionsAsync({ ...common(asyncFx), dryRun: true });
    assert.deepEqual(normalizePaths(asyncDry, asyncFx.root), normalizePaths(syncDry, syncFx.root));
    assert.equal(asyncDry.failed, 0);

    /* 真实写入：结果字段、写入文件集合与事件内容一致 */
    mod.clearImportScanCache();
    const syncWrite = mod.importSessions({ ...common(syncFx) });
    mod.clearImportScanCache();
    const asyncWrite = await mod.importSessionsAsync({ ...common(asyncFx) });
    assert.deepEqual(normalizePaths(asyncWrite, asyncFx.root), normalizePaths(syncWrite, syncFx.root));
    assert.equal(asyncWrite.imported, FIXTURE_FILES);
    assert.equal(asyncWrite.failed, 0);
    const syncItems = syncWrite.items.filter((i) => i.status === 'imported');
    const asyncItems = asyncWrite.items.filter((i) => i.status === 'imported');
    assert.equal(asyncItems.length, syncItems.length);
    for (let i = 0; i < syncItems.length; i += 1) {
      assert.ok(existsSync(syncItems[i].targetFile));
      assert.ok(existsSync(asyncItems[i].targetFile));
      assert.deepEqual(
        mod.readZstdFrames(asyncItems[i].targetFile),
        mod.readZstdFrames(syncItems[i].targetFile),
        '两侧写入的事件流应一致',
      );
    }

    /* force 覆盖：先写入旧文件再强制覆盖，结果与备份一致 */
    const oldFile = join(syncFx.sessionsDir, '--E-Demo--', 'session-s2', 'session.v4.jsonl.zstd');
    const oldFileB = join(asyncFx.sessionsDir, '--E-Demo--', 'session-s2', 'session.v4.jsonl.zstd');
    mkdirSync(dirname(oldFile), { recursive: true });
    mkdirSync(dirname(oldFileB), { recursive: true });
    writeFileSync(oldFile, 'OLD-CONTENT');
    writeFileSync(oldFileB, 'OLD-CONTENT');
    mod.clearImportScanCache();
    const syncForce = mod.importSessions({ ...common(syncFx), force: true });
    mod.clearImportScanCache();
    const asyncForce = await mod.importSessionsAsync({ ...common(asyncFx), force: true });
    assert.deepEqual(normalizePaths(asyncForce, asyncFx.root), normalizePaths(syncForce, syncFx.root));
    const syncBackups = syncForce.items.filter((i) => i.backup).map((i) => i.backup);
    const asyncBackups = asyncForce.items.filter((i) => i.backup).map((i) => i.backup);
    assert.equal(asyncBackups.length, syncBackups.length);
    assert.ok(asyncBackups.length >= 1);
    assert.equal(readFileSync(asyncBackups[0], 'utf8'), 'OLD-CONTENT');
    assert.equal(readFileSync(syncBackups[0], 'utf8'), 'OLD-CONTENT');

    /* 预先取消：保持原语义（逐项记失败「导入已取消」），结果与同步一致 */
    const preAborted = new AbortController();
    preAborted.abort();
    mod.clearImportScanCache();
    const syncCancel = mod.importSessions({ ...common(syncFx), signal: preAborted.signal });
    mod.clearImportScanCache();
    const asyncCancel = await mod.importSessionsAsync({ ...common(asyncFx), signal: preAborted.signal });
    assert.deepEqual(normalizePaths(asyncCancel, asyncFx.root), normalizePaths(syncCancel, syncFx.root));
    assert.equal(asyncCancel.failed, FIXTURE_FILES);
  } finally {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    syncFx.cleanup();
    asyncFx.cleanup();
  }
});

test('runImportRequest 无 writer 分支使用异步链路并保持返回结构', async () => {
  const fx = makeFixture('wb-async-request-');
  try {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    const res = await mod.runImportRequest(
      { keys: ['workbuddy:s1'], dryRun: true },
      { sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir },
    );
    assert.equal(res.ok, true);
    assert.equal(res.action, 'import');
    assert.equal(res.native, false);
    assert.equal(res.needRestart, false);
    assert.equal(res.imported, 1);
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].title, '会话一');
  } finally {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    fx.cleanup();
  }
});

test('importSessionsAsync：异步读与会话间让出事件循环（导入期间定时器可触发）', async () => {
  const fx = makeFixture('wb-async-yield-');
  try {
    await worker.resetScanWorker();
    /* 增加会话数量，让会话之间的 yield 有足够机会被观测 */
    for (let i = 0; i < 12; i += 1) {
      writeWorkBuddySession(
        join(fx.root, 'wb-projects', 'proj-b', `extra-${i}.jsonl`),
        { cwd: 'D:\\Other', title: `额外会话 ${i}` },
      );
    }
    mod.clearImportScanCache();
    let ticks = 0;
    const timer = setInterval(() => { ticks += 1; }, 1);
    let res;
    try {
      res = await mod.importSessionsAsync({
        sources: fx.sources, sessionsDir: fx.sessionsDir, backupDir: fx.backupDir, dryRun: true,
      });
    } finally {
      clearInterval(timer);
    }
    assert.ok(res.imported >= 15);
    assert.ok(ticks >= 1, `异步导入期间定时器应能触发（实际 ${ticks} 次）`);
  } finally {
    await worker.resetScanWorker();
    mod.clearImportScanCache();
    fx.cleanup();
  }
});
