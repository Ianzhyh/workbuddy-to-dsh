/**
 * 「凭证消失自动恢复」决策规则的纯函数单测（bridge/account-auto-restore.mjs）。
 * 桥里的真实 IO 链路由 bridge/account-auto-restore.test.mjs 起真桥验证。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickAutoRestoreTargets, chooseAuthPathAfterAutoRestore, AUTO_RESTORE_COOLDOWN_MS } from './account-auto-restore.mjs';

const NOW = 1_790_000_000_000;

function archived(key, over = {}) {
  return {
    key, uid: `uid-${key}`, uin: `uin-${key}`, latest: 'abc.info', count: 1, verified: true, expired: false,
    expiresAt: NOW + 86_400_000, lastSeenAt: '2026-12-16T00:00:00.000Z', ...over,
  };
}

test('pickAutoRestoreTargets：只挑「存档里有、登录目录里已没有可用文件」的未过期账号', () => {
  const rows = [
    archived('a'),
    archived('b'),                                   // 还在 present 里 → 不恢复
    archived('c', { expired: true, expiresAt: NOW - 1 }),
    archived('d', { verified: false }),              // 降级存档：解不开，不恢复
    archived('e', { latest: '' }),
    archived('f', { uid: '', uin: '' }),
  ];
  const present = [{ userId: 'uid-b', usable: true }];
  const targets = pickAutoRestoreTargets({ archived: rows, present, recent: {}, now: NOW });
  assert.deepEqual(targets.map((t) => t.key), ['a']);
  assert.equal(targets[0].latest, 'abc.info');
});

test('pickAutoRestoreTargets：present 里同 uin 也可认领（uid 不同表记也认得出这个号还在）', () => {
  const rows = [archived('a', { uid: 'u-new', uin: '330101979236' })];
  const present = [{ userId: 'u-other', account: '330101979236', usable: true }];
  assert.deepEqual(pickAutoRestoreTargets({ archived: rows, present, now: NOW }), []);
});

test('pickAutoRestoreTargets：present 里 unusable 的条目不算「这个号还在」', () => {
  const rows = [archived('a')];
  const present = [{ userId: 'uid-a', usable: false }];
  assert.deepEqual(pickAutoRestoreTargets({ archived: rows, present, now: NOW }).map((t) => t.key), ['a']);
});

test('pickAutoRestoreTargets：冷却期内刚恢复过的号不重复恢复；过了冷却才允许再救', () => {
  const rows = [archived('a')];
  const recent = { a: NOW - 1000 };
  assert.deepEqual(pickAutoRestoreTargets({ archived: rows, present: [], recent, now: NOW }), []);
  assert.deepEqual(pickAutoRestoreTargets({ archived: rows, present: [], recent, now: NOW + AUTO_RESTORE_COOLDOWN_MS + 1 }).map((t) => t.key), ['a']);
});

test('pickAutoRestoreTargets：expiresAt 缺失（0=未知）不被当成过期；重复 key 只恢复一次', () => {
  const rows = [archived('a', { expiresAt: 0 }), archived('a')];
  const targets = pickAutoRestoreTargets({ archived: rows, present: [], now: NOW });
  assert.equal(targets.length, 1);
  assert.equal(targets[0].key, 'a');
});

test('pickAutoRestoreTargets：空输入 / 坏输入安全返回空数组', () => {
  assert.deepEqual(pickAutoRestoreTargets(), []);
  assert.deepEqual(pickAutoRestoreTargets({ archived: null, present: null }), []);
  assert.deepEqual(pickAutoRestoreTargets({ archived: [null, 1, 'x'], present: [] }), []);
});

test('chooseAuthPathAfterAutoRestore：当前读取文件不可用且同账号被恢复 → 切到恢复快照', () => {
  const restored = [{ key: 'a', uid: 'uid-a', path: 'C:\\auth\\restored-a.info' }];
  const next = chooseAuthPathAfterAutoRestore({
    restored, currentPath: 'C:\\auth\\workbuddy-desktop.info', currentUid: 'uid-a', currentUsable: false,
  });
  assert.deepEqual(next, { path: 'C:\\auth\\restored-a.info', uid: 'uid-a' });
});

test('chooseAuthPathAfterAutoRestore：当前文件还好着就别抢；恢复的是别的账号也不擅自切钱包', () => {
  const restored = [{ key: 'a', uid: 'uid-a', path: 'C:\\auth\\restored-a.info' }];
  assert.equal(chooseAuthPathAfterAutoRestore({ restored, currentPath: 'C:\\auth\\cur.info', currentUid: 'uid-a', currentUsable: true }), null, '当前文件可用就不抢');
  assert.equal(chooseAuthPathAfterAutoRestore({ restored, currentPath: 'C:\\auth\\cur.info', currentUid: 'uid-b', currentUsable: false }), null, '别的账号恢复不能动当前钱包');
  assert.equal(chooseAuthPathAfterAutoRestore({ restored: [], currentPath: '', currentUid: '', currentUsable: false }), null);
});

test('chooseAuthPathAfterAutoRestore：当前 uid 未知且文件不可用 → 取第一个恢复项兜底', () => {
  const restored = [{ key: 'a', uid: 'uid-a', path: 'C:\\auth\\restored-a.info' }];
  const next = chooseAuthPathAfterAutoRestore({ restored, currentPath: 'C:\\auth\\gone.info', currentUid: '', currentUsable: false });
  assert.deepEqual(next, { path: 'C:\\auth\\restored-a.info', uid: 'uid-a' });
});

test('pickAutoRestoreTargets：跳过已知桌面吊销（revokedUids）与已有健康插件凭据（pluginUids）的归档账号', () => {
  const rows = [
    archived('revoked', { uid: 'uid-revoked' }),
    archived('has-plugin', { uid: 'uid-plugin' }),
    archived('normal', { uid: 'uid-normal' }),
  ];
  const targets = pickAutoRestoreTargets({
    archived: rows,
    present: [],
    revokedUids: new Set(['uid-revoked']),
    pluginUids: ['uid-plugin'],
    now: NOW,
  });
  assert.deepEqual(targets.map((t) => t.key), ['normal'], '只应恢复既未吊销又无独立插件凭据的归档账号');
});
