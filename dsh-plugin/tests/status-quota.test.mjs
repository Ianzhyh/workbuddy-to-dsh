import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRouteTable } from '../lib/routes.mjs';

test('/workbuddy/status 只下发首尾两条积分快照；/workbuddy/quota 保留完整历史', async () => {
  const history = [1, 2, 3, 4, 5].map((n) => ({ t: n, account: 'a', total: n }));
  const quota = { ok: true, total: 15, packages: [{ name: 'p', remain: 15, size: 20 }], history, account: 'a' };
  const snapshots = [];
  const routes = createRouteTable({
    snapshot: async (opts) => {
      snapshots.push(opts);
      return { bridge: { state: 'running' }, quota, quotaAt: '2026-12-20T00:00:00.000Z' };
    },
    supervisor: { probe: async () => ({ state: 'running' }) },
    consoleSupervisor: { probe: async () => ({ state: 'stopped' }) },
    client: {},
    adapter: { catalogCache: { at: 0, models: [] }, catalogError: '' },
    paths: { settingsPath: 'x', patchPath: 'y' },
    provider: 'workbuddy',
    log: () => {},
  });

  const call = async (path) => {
    let raw = '';
    const res = { writeHead() {}, end(b) { raw += b || ''; } };
    const route = routes.find((r) => r.path === path);
    assert.ok(route, `缺少路由 ${path}`);
    await route.handler({ url: path, method: 'GET', headers: {} }, res);
    return JSON.parse(raw);
  };

  const status = await call('/workbuddy/status');
  assert.equal(status.quota.total, 15);
  assert.deepEqual(status.quota.history, [history[0], history[4]], '状态轮询只需首尾两条，避免每 8 秒重复下发整份历史');
  assert.equal(quota.history.length, 5, '不得修改插件缓存里的原始历史');

  const full = await call('/workbuddy/quota');
  assert.deepEqual(full.quota.history, history, '账实核对仍走完整历史');
  assert.equal(snapshots.length, 2);
});
