/**
 * mergeArchivedAccounts：归档账号进入账号列表「已归档」区的纯函数契约。
 *
 * 背景：客户端换号会原地覆盖/删掉登录文件，被覆盖的账号只剩桥的存档里还有。
 * 这里断言：不重复展示（live 已命中 uid/uin/key 就跳过）、归档间去重、
 * 别名按 uin → uid → key 兜底、字段归一、缺字段容错。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeArchivedAccounts } from './diagnostics.mjs';

test('已归档行：live 账号按 uid / uin / key 命中即跳过，不与实时列表重复', () => {
  const live = [
    { userId: 'u-1', account: '1001', aliasKey: '1001', name: 'a.info' },
    { userId: 'u-2', account: '1002', aliasKey: '1002', name: 'b.info' },
  ];
  const archived = [
    { key: 'u-1', uid: 'u-1', uin: '1001', domain: 'www.workbuddy.cn', latest: 'x.info', count: 2 },
    { key: '1002', uid: 'u-2', uin: '1002', latest: 'y.info' },
    { key: 'u-3', uid: 'u-3', uin: '1003', domain: 'www.workbuddy.cn', nickname: 'Carol', lastSeenAt: '2026-12-01T00:00:00.000Z', latest: 'z.info', count: 1 },
  ];
  const rows = mergeArchivedAccounts(live, archived);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].key, 'u-3');
  assert.equal(rows[0].archivedOnly, true);
  assert.equal(rows[0].account, '1003');
  assert.equal(rows[0].userId, 'u-3');
  assert.equal(rows[0].nickname, 'Carol');
  assert.equal(rows[0].latest, 'z.info');
  assert.equal(rows[0].verified, true);
});

test('已归档行：归档之间按 uid/uin/key 去重，别名按 uin→uid→key 兜底', () => {
  const archived = [
    { key: 'u-9', uid: 'u-9', uin: '900', latest: 'a.info', lastSeenAt: '2026-12-02T00:00:00Z' },
    { key: '900', uid: 'u-9', uin: '900', latest: 'b.info', lastSeenAt: '2026-12-01T00:00:00Z' },
    { key: 'u-10', uid: 'u-10', uin: '', latest: 'c.info' },
    { key: 'by-key', uid: '', uin: '', latest: 'd.info' },
  ];
  const aliases = { '900': '工作号', 'u-10': '个人号', 'by-key': '旧号' };
  const rows = mergeArchivedAccounts([], archived, aliases);
  assert.deepEqual(rows.map((r) => r.key), ['u-9', 'u-10', 'by-key']);
  assert.deepEqual(rows.map((r) => r.alias), ['工作号', '个人号', '旧号']);
  assert.equal(rows[1].account, 'u-10');
  assert.equal(rows[2].account, 'by-key');
});

test('已归档行：过期/未验证/缺字段的归一与容错', () => {
  const past = Date.now() - 60_000;
  const rows = mergeArchivedAccounts(null, [
    null,
    { key: '' },
    { key: 'k1', uid: 'u-1', expiresAt: past, verified: false },
    { key: 'k2', uid: 'u-2', expiresAt: past + 120_000, expired: false },
    { key: 'k3', uid: 'u-3', expired: true },
  ], undefined);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].expired, true, 'expiresAt 已过 → expired');
  assert.equal(rows[0].verified, false);
  assert.equal(rows[0].alias, '');
  assert.equal(rows[0].count, 0);
  assert.equal(rows[1].expired, false, '未来时间 → 未过期');
  assert.equal(rows[1].verified, true, '缺 verified 默认 true');
  assert.equal(rows[2].expired, true, '显式 expired:true 保留');
});
