/**
 * 统一账号合并（mergePluginAccounts）与双凭据健康隔离（annotateAccountsHealth + credSource）单测。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergePluginAccounts } from './diagnostics.mjs';
import { annotateAccountsHealth, accountHealthKey } from './account-health.mjs';

const NOW = 1_800_000_000_000;

test('mergePluginAccounts：同 uid 双凭据在桌面过期时仍以健康插件凭据标记可用并首选 plugin', () => {
  const desktopAccounts = [
    {
      name: 'workbuddy-desktop.info',
      userId: 'uid-shared',
      account: '330101',
      nickname: '参樟',
      domain: 'www.workbuddy.cn',
      active: true,
      usable: false,
      expiresAt: NOW - 10_000,
      remainingMs: -10_000,
      error: '桌面令牌已过期',
    },
  ];
  const pluginCreds = [
    {
      uid: 'uid-shared',
      nickname: '参樟',
      region: 'cn',
      domain: 'www.workbuddy.cn',
      active: true,
      expiresAt: new Date(NOW + 10 * 86_400_000).toISOString(),
    },
    {
      uid: 'uid-plugin-only',
      nickname: 'ianzhyh',
      region: 'global',
      domain: 'www.workbuddy.ai',
      active: false,
      expiresAt: new Date(NOW + 12 * 86_400_000).toISOString(),
    },
  ];

  const merged = mergePluginAccounts(desktopAccounts, pluginCreds, {
    now: NOW,
    activeSource: 'plugin',
    activePluginUid: 'uid-shared',
    aliases: { '330999': '海外大号' },
    archiveEntries: [{ uid: 'uid-plugin-only', uin: '330999' }],
    order: ['plugin:uid-plugin-only', 'workbuddy-desktop.info'],
    hidden: [],
  });

  assert.equal(merged.length, 2);
  // 顺序遵守 accountOrder（纯插件账号排在第一）
  assert.equal(merged[0].name, 'plugin:uid-plugin-only');
  assert.equal(merged[0].source, 'plugin');
  assert.equal(merged[0].hasDesktop, false);
  assert.equal(merged[0].hasPlugin, true);
  assert.equal(merged[0].usable, true);
  assert.equal(merged[0].alias, '海外大号', '纯插件账号应复用归档 uin 对应的自定义别名');
  assert.equal(merged[0].active, false);

  const shared = merged[1];
  assert.equal(shared.name, 'workbuddy-desktop.info');
  assert.equal(shared.hasDesktop, true);
  assert.equal(shared.hasPlugin, true);
  assert.equal(shared.preferredSource, 'plugin');
  assert.equal(shared.usable, true, '桌面过期但同 uid 插件凭据健康 → 账号应保持可用');
  assert.equal(shared.active, true);
  assert.equal(shared.error, '', '健康插件接管后应清除桌面过期报错');
});

test('annotateAccountsHealth：桌面凭据被吊销（credSource=desktop）不得误杀同 uid 健康插件凭据', () => {
  const dual = {
    name: 'workbuddy-desktop.info',
    userId: 'uid-dual',
    domain: 'www.workbuddy.cn',
    usable: true,
    hasDesktop: true,
    hasPlugin: true,
    preferredSource: 'plugin',
  };
  const desktopOnly = {
    name: 'desktop-only.info',
    userId: 'uid-desk',
    domain: 'www.workbuddy.cn',
    usable: true,
    hasDesktop: true,
    hasPlugin: false,
    preferredSource: 'desktop',
  };
  const pluginRevoked = {
    name: 'plugin:uid-plug-dead',
    userId: 'uid-plug-dead',
    domain: 'www.workbuddy.cn',
    usable: true,
    hasDesktop: false,
    hasPlugin: true,
    preferredSource: 'plugin',
  };

  const healthMap = {
    [accountHealthKey('cn', 'uid-dual')]: {
      outcome: 'credential-rejected',
      credSource: 'desktop',
      atMs: NOW - 1000,
      message: '12153 session revoked',
      source: 'request',
    },
    [accountHealthKey('cn', 'uid-desk')]: {
      outcome: 'credential-rejected',
      credSource: 'desktop',
      atMs: NOW - 1000,
      message: '12153 session revoked',
      source: 'request',
    },
    [accountHealthKey('cn', 'uid-plug-dead')]: {
      outcome: 'credential-rejected',
      credSource: 'plugin',
      atMs: NOW - 1000,
      message: '12153 plugin revoked',
      source: 'request',
    },
  };

  const annotated = annotateAccountsHealth([dual, desktopOnly, pluginRevoked], healthMap, NOW);
  // 双凭据且首选插件：只标 desktopRevoked，不被标死
  assert.equal(annotated[0].desktopRevoked, true);
  assert.equal(annotated[0].usable, true);
  assert.equal(annotated[0].authInvalid, undefined);
  assert.notEqual(annotated[0].available, false);

  // 纯桌面账号被吊销：照常判死
  assert.equal(annotated[1].authInvalid, true);
  assert.equal(annotated[1].usable, false);
  assert.equal(annotated[1].available, false);

  // 插件凭据自己被吊销：照常判死
  assert.equal(annotated[2].authInvalid, true);
  assert.equal(annotated[2].usable, false);
  assert.equal(annotated[2].available, false);
});
