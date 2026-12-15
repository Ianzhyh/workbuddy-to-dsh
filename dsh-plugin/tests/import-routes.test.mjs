/**
 * `/workbuddy/import` 路由：POST body 必须原样交给共享入口 importRequest
 * （曾漏传 clientId / userId，导致「导入此账号 / 此客户端」变成全量导入）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouteTable } from '../lib/routes.mjs';

function makeHandler(captured) {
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
    importRequest: async (body) => {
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
    },
  });
  const route = routes.find((r) => r.path === '/workbuddy/import');
  assert.ok(route, '路由表里没有 /workbuddy/import');
  return route.handler;
}

function call(handler, { method = 'POST', headers = {}, body = '' } = {}) {
  const req = {
    method,
    headers: { 'x-workbuddy-panel': '1', 'content-type': 'application/json', ...headers },
    url: '/workbuddy/import',
    [Symbol.asyncIterator]: async function* iterate() {
      if (body) yield Buffer.from(body, 'utf8');
    },
  };
  return new Promise((resolve) => {
    let status = 0;
    let payload = '';
    const res = {
      writeHead(code) { status = code; return res; },
      end(text) { payload = text || ''; resolve({ status, body: payload ? JSON.parse(payload) : null }); },
      on() {}, off() {}, writableEnded: false,
    };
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
