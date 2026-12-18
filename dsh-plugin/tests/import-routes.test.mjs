/**
 * `/workbuddy/import` 路由：POST body 必须原样交给共享入口 importRequest
 * （曾漏传 clientId / userId，导致「导入此账号 / 此客户端」变成全量导入）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouteTable } from '../lib/routes.mjs';

function makeHandler(captured, importImpl, listImpl) {
  const routes = createRouteTable({
    snapshot: async () => ({}),
    supervisor: { logPath: 'bridge.log', readLog: () => ({ lines: [] }) },
    consoleSupervisor: { url: '', probe: async () => ({ state: 'stopped' }) },
    client: {},
    adapter: {
      catalog: async () => [],
      invalidate: () => {},
      filterSnapshot: () => ({ allow: [], deny: [], hideAll: false }),
    },
    paths: {},
    provider: 'workbuddy',
    log: () => {},
    readPrefs: () => null,
    listSessions: listImpl || (async () => []),
    importRequest: importImpl || (async (body) => {
      captured.push(body);
      return {
        ok: true,
        action: body?.action === 'merge' ? 'merge' : 'import',
        groups: [],
        imported: 0,
        skipped: 0,
        failed: 0,
        items: [],
      };
    }),
  });
  const route = routes.find((r) => r.path === '/workbuddy/import');
  assert.ok(route, '路由表里没有 /workbuddy/import');
  return route.handler;
}

function call(handler, {
  method = 'POST', headers = {}, body = '', panel = true, contentType = 'application/json', url = '/workbuddy/import', onRes,
} = {}) {
  const req = {
    method,
    headers: {
      ...(contentType ? { 'content-type': contentType } : {}),
      ...(panel ? { 'x-workbuddy-panel': '1' } : {}),
      ...headers,
    },
    url,
    [Symbol.asyncIterator]: async function* iterate() {
      if (body) yield Buffer.from(body, 'utf8');
    },
  };
  return new Promise((resolve) => {
    let status = 0;
    let payload = '';
    const listeners = new Map();
    const res = {
      writeHead(code) { status = code; return res; },
      end(text) {
        payload = text || '';
        res.writableEnded = true;
        resolve({ status, body: payload ? JSON.parse(payload) : null });
      },
      on(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, new Set());
        listeners.get(ev).add(fn);
      },
      off(ev, fn) { listeners.get(ev)?.delete(fn); },
      removeListener(ev, fn) { listeners.get(ev)?.delete(fn); },
      emit(ev) { for (const fn of [...(listeners.get(ev) || [])]) fn(); },
      writableEnded: false,
    };
    if (onRes) onRes(res);
    handler(req, res);
  });
}

test('/workbuddy/import POST：keys / clientId / userId / action=merge 原样透传给 importRequest', async () => {
  const captured = [];
  const handler = makeHandler(captured);

  const body = { keys: ['workbuddy:s1'], clientId: 'workbuddy', userId: 'u-1' };
  const res1 = await call(handler, { body: JSON.stringify(body) });
  assert.equal(res1.status, 200);
  assert.equal(res1.body.ok, true);
  assert.deepEqual(captured[0], body, 'body 必须原样透传，不能再丢字段');

  const res2 = await call(handler, { body: JSON.stringify({ action: 'merge', dryRun: true }) });
  assert.equal(res2.status, 200);
  assert.equal(res2.body.action, 'merge');
  assert.deepEqual(captured[1], { action: 'merge', dryRun: true });

  const res3 = await call(handler, { method: 'PUT' });
  assert.equal(res3.status, 405);
});

test('/workbuddy/import 守卫：无面板头 403、POST 非 JSON Content-Type 415，被拒请求不调用 importRequest', async () => {
  const captured = [];
  const handler = makeHandler(captured);

  const getNoHeader = await call(handler, { method: 'GET', panel: false });
  assert.equal(getNoHeader.status, 403, 'GET 也会暴露标题/cwd/uid 并触发全量扫描，必须要求面板头');
  assert.match(String(getNoHeader.body?.error), /x-workbuddy-panel/);

  const postNoHeader = await call(handler, { body: JSON.stringify({ keys: ['workbuddy:s1'], force: true }), panel: false });
  assert.equal(postNoHeader.status, 403, 'POST 可触发导入/覆盖/整理，必须要求面板头');

  const plain = await call(handler, { body: JSON.stringify({ keys: ['workbuddy:s1'] }), contentType: 'text/plain' });
  assert.equal(plain.status, 415, 'text/plain 简单请求不能解析为 JSON 导入指令');

  assert.equal(captured.length, 0, '被拒请求不能调用 importRequest');
});

test('/workbuddy/import：单飞锁 busy、进度快照、断开连接触发 AbortSignal', async () => {
  let resolveFirst;
  let firstOpts;
  let heldRes;
  const handler = makeHandler([], (body, opts) => {
    firstOpts = opts;
    opts?.onProgress?.({ done: 1, total: 2, item: { title: '会话一' } });
    return new Promise((resolve) => { resolveFirst = resolve; });
  });

  const first = call(handler, {
    body: JSON.stringify({ keys: ['workbuddy:s1'] }),
    onRes: (res) => { heldRes = res; },
  });
  /* 等第一个任务进入 importRequest */
  for (let i = 0; i < 20 && !resolveFirst; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.ok(resolveFirst, '第一个导入应已开始');

  const busy = await call(handler, { body: JSON.stringify({ keys: ['workbuddy:s2'] }) });
  assert.equal(busy.status, 409, '并发导入应返回 409');
  assert.equal(busy.body.busy, true);
  assert.equal(busy.body.ok, false);

  const progress = await call(handler, { method: 'GET', url: '/workbuddy/import?progress=1' });
  assert.equal(progress.status, 200);
  assert.equal(progress.body.progress.running, true);
  assert.equal(progress.body.progress.done, 1);
  assert.equal(progress.body.progress.total, 2);
  assert.equal(progress.body.progress.current, '会话一');
  assert.ok(firstOpts.signal instanceof AbortSignal, '应传入 AbortSignal 给 importRequest');

  /* 模拟客户端断开：响应未结束触发 close → abort */
  heldRes.emit('close');
  assert.equal(firstOpts.signal.aborted, true, '连接断开应触发 AbortController.abort()');

  resolveFirst({ ok: true, action: 'import', imported: 1, skipped: 0, failed: 0, items: [] });
  for (let i = 0; i < 20; i += 1) {
    const p = await call(handler, { method: 'GET', url: '/workbuddy/import?progress=1' });
    if (p.body.progress.running === false) break;
    await new Promise((r) => setTimeout(r, 5));
  }
  const after = await call(handler, { method: 'GET', url: '/workbuddy/import?progress=1' });
  assert.equal(after.body.progress.running, false, '任务结束后 busy 槽位与进度应复位');
  void first; // 断开后不再向已关闭响应写回结果
});

test('/workbuddy/import GET：await 注入的异步 listSessions 并返回客户端/账号分组', async () => {
  const calls = [];
  const handler = makeHandler([], undefined, async (opts, asyncOpts) => {
    calls.push({ opts, asyncOpts });
    return [
      {
        key: 'workbuddy:s1', clientId: 'workbuddy', clientName: 'WorkBuddy', sessionId: 's1',
        userId: 'u-1', cwd: 'E:////Demo', title: '会话一', msgs: 2, exists: false,
      },
      {
        key: 'workbuddy:s2', clientId: 'workbuddy', clientName: 'WorkBuddy', sessionId: 's2',
        userId: 'u-1', cwd: 'E:////Demo', title: '会话二', msgs: 3, exists: true,
      },
    ];
  });
  const res = await call(handler, { method: 'GET' });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.total, 2);
  assert.equal(res.body.imported, 1);
  assert.equal(calls.length, 1, 'GET 必须等待注入的 listSessions');
  assert.equal(calls[0].opts.clientId, undefined);
  assert.ok(calls[0].asyncOpts.signal instanceof AbortSignal, '应传入 AbortSignal 以便断开时取消扫描');
  const wb = res.body.clients.find((c) => c.clientId === 'workbuddy');
  assert.ok(wb && wb.users.length === 1 && wb.users[0].groups[0].count === 2);
});

test('/workbuddy/import GET：客户端断开触发扫描 AbortSignal，且不向已关闭响应写回', async () => {
  let seenSignal;
  let heldRes;
  const handler = makeHandler([], undefined, (opts, asyncOpts) => {
    seenSignal = asyncOpts.signal;
    return new Promise((_resolve, reject) => {
      asyncOpts.signal.addEventListener('abort', () => {
        const error = new Error('aborted');
        error.name = 'AbortError';
        reject(error);
      }, { once: true });
    });
  });
  const pending = call(handler, { method: 'GET', onRes: (res) => { heldRes = res; } });
  for (let i = 0; i < 20 && !seenSignal; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.ok(seenSignal && !seenSignal.aborted, '扫描应已开始且信号未中止');
  heldRes.emit('close');
  assert.equal(seenSignal.aborted, true, '未结束响应收到 close 应中止扫描');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(heldRes.writableEnded, false, '断开后不应尝试结束响应');
  void pending;
});
