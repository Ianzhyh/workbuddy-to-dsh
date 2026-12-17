/**
 * 账号健康与出池规则（lib/account-health.mjs）的纯函数单测。
 * 对齐 dsh-connect-workbuddy 的证据化规则：结论性 vs 瞬时失败、冷却自愈、不覆盖结论。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accountHealthKey, normalizeHealthStore, outcomeFromKind, mergeProbe, exclusionOf, recoversAtOf,
  healthOutcomeLabel, annotateAccountsHealth, isGatewayEdgeAuth, COOLDOWN_UNKNOWN_MS, MODEL_BUSY_COOLDOWN_MS, TRANSPORT_COOLDOWN_MS, CONCLUSIVE, TRANSIENT,
} from './account-health.mjs';

const NOW = 1_790_000_000_000;

test('accountHealthKey：区域归一（intl/global → global；其它 → cn），uid 会 trim', () => {
  assert.equal(accountHealthKey('cn', ' u1 '), 'cn:u1');
  assert.equal(accountHealthKey('global', 'u2'), 'global:u2');
  assert.equal(accountHealthKey('intl', 'u3'), 'global:u3');
  assert.equal(accountHealthKey(undefined, 'u4'), 'cn:u4');
});

test('isGatewayEdgeAuth：只认 401/403 的 HTML/openresty/apisix/Authorization Required 页面', () => {
  assert.equal(isGatewayEdgeAuth(401, '<html><title>401 Authorization Required</title></html>'), true);
  assert.equal(isGatewayEdgeAuth(403, '<center>openresty</center>'), true);
  assert.equal(isGatewayEdgeAuth(401, JSON.stringify({ code: 12153, msg: 'session revoked' })), false, '业务 JSON 不是网关页面');
  assert.equal(isGatewayEdgeAuth(500, '<html>err</html>'), false, '只有 401/403 才走这条');
  assert.equal(isGatewayEdgeAuth(401, 'unexpected token'), false);
});

test('outcomeFromKind：账号级映射表全分支', () => {
  const rl = outcomeFromKind('rate_limit', { now: NOW, verdict: { resetAt: NOW + 3600_000 } });
  assert.equal(rl.outcome, 'rate-limited');
  assert.equal(rl.retryAtMs, NOW + 3600_000);
  assert.equal(outcomeFromKind('rate_limit', { now: NOW }).retryAtMs, NOW + COOLDOWN_UNKNOWN_MS);
  assert.equal(outcomeFromKind('model_busy', { now: NOW }).outcome, 'model-busy');
  assert.equal(outcomeFromKind('model_busy', { now: NOW }).retryAtMs, NOW + MODEL_BUSY_COOLDOWN_MS);
  assert.equal(outcomeFromKind('quota', { now: NOW, verdict: { noResetTime: true } }).outcome, 'out-of-credit');
  assert.equal(outcomeFromKind('quota', { now: NOW, verdict: { resetAt: NOW + 7200_000 } }).outcome, 'rate-limited');
  assert.equal(outcomeFromKind('session_dead').outcome, 'credential-rejected');
  assert.equal(outcomeFromKind('account_restricted').outcome, 'account-restricted');
  assert.equal(outcomeFromKind('gateway_auth', { now: NOW }).outcome, 'gateway-auth');
  assert.equal(outcomeFromKind('auth', { now: NOW }).outcome, 'gateway-auth', '普通 401 保守当瞬时，不永久出池');
  assert.equal(outcomeFromKind('server', { now: NOW }).outcome, 'unavailable');
  assert.equal(outcomeFromKind('network', { now: NOW }).outcome, 'failed');
  for (const k of ['client', 'parameter', 'policy_blocked', 'context_overflow', 'channel', 'queue', 'model_not_found', 'model_quota', 'model_dead']) {
    assert.equal(outcomeFromKind(k), null, `不应归咎账号：${k}`);
  }
});

test('exclusionOf：瞬时失败在 retryAtMs 之前出池、之后自动回池；结论性失败永久出池', () => {
  const rate = { outcome: 'rate-limited', atMs: NOW - 1000, retryAtMs: NOW + 5000 };
  assert.equal(exclusionOf(rate, NOW), 'rate-limited');
  assert.equal(exclusionOf(rate, NOW + 5000), undefined, '恰好到期即可作为候选');
  assert.equal(exclusionOf({ outcome: 'ok', atMs: NOW }, NOW), undefined);
  for (const o of ['credential-rejected', 'account-restricted', 'out-of-credit']) {
    assert.equal(exclusionOf({ outcome: o, atMs: NOW - 10 * 86400_000 }, NOW), o, `时间不能修复：${o}`);
    assert.equal(recoversAtOf({ outcome: o, atMs: NOW }, NOW), Infinity);
  }
  assert.equal(recoversAtOf(rate, NOW), NOW + 5000);
});

test('exclusionOf：缺 retryAtMs 时的兜底——模型繁忙 2 分钟、网关/失败 60 秒、其它 30 分钟', () => {
  const now = NOW;
  assert.equal(exclusionOf({ outcome: 'model-busy', atMs: now }, now + MODEL_BUSY_COOLDOWN_MS - 1), 'model-busy');
  assert.equal(exclusionOf({ outcome: 'model-busy', atMs: now }, now + MODEL_BUSY_COOLDOWN_MS), undefined);
  assert.equal(exclusionOf({ outcome: 'gateway-auth', atMs: now }, now + TRANSPORT_COOLDOWN_MS - 1), 'gateway-auth');
  assert.equal(exclusionOf({ outcome: 'gateway-auth', atMs: now }, now + TRANSPORT_COOLDOWN_MS), undefined);
  assert.equal(exclusionOf({ outcome: 'failed', atMs: now }, now + TRANSPORT_COOLDOWN_MS - 1), 'failed');
  assert.equal(exclusionOf({ outcome: 'failed', atMs: now }, now + TRANSPORT_COOLDOWN_MS), undefined);
  assert.equal(exclusionOf({ outcome: 'rate-limited', atMs: now }, now + COOLDOWN_UNKNOWN_MS - 1), 'rate-limited');
  assert.equal(exclusionOf({ outcome: 'rate-limited', atMs: now }, now + COOLDOWN_UNKNOWN_MS), undefined);
});

test('mergeProbe：瞬时失败不能覆盖结论性失败；更新者胜；成功可覆盖任何结论', () => {
  const conclusive = { outcome: 'credential-rejected', atMs: NOW - 5000, message: '12153' };
  const transient = { outcome: 'rate-limited', atMs: NOW, retryAtMs: NOW + 1000 };
  assert.deepEqual(mergeProbe(conclusive, transient), conclusive, '新瞬时失败不得抹掉吊销结论');
  const ok = { outcome: 'ok', atMs: NOW + 1 };
  assert.equal(mergeProbe(conclusive, ok).outcome, 'ok', '手动测试成功可以清除结论');
  const older = { outcome: 'ok', atMs: NOW - 99999 };
  assert.deepEqual(mergeProbe(conclusive, older), conclusive, '较旧的测量不覆盖');
  const restricted = { outcome: 'account-restricted', atMs: NOW - 1000 };
  assert.deepEqual(mergeProbe(restricted, { outcome: 'failed', atMs: NOW + 100 }), restricted);
  // 同刻：结论性优先
  assert.equal(mergeProbe({ outcome: 'out-of-credit', atMs: NOW }, { outcome: 'rate-limited', atMs: NOW }).outcome, 'out-of-credit');
  // 无旧记录时直接返回新记录（需含 atMs）
  assert.equal(mergeProbe(undefined, { outcome: 'ok', atMs: NOW }).outcome, 'ok');
  assert.equal(mergeProbe(conclusive, undefined).outcome, 'credential-rejected');
});

test('normalizeHealthStore：坏输入安全；丢弃无 atMs 的脏条目', () => {
  assert.deepEqual(normalizeHealthStore(null), { v: 1, accounts: {} });
  assert.deepEqual(normalizeHealthStore({ accounts: { a: { outcome: 'ok' }, b: { outcome: 'ok', atMs: 5 } } }).accounts, { b: { outcome: 'ok', atMs: 5 } });
  assert.deepEqual(normalizeHealthStore('junk'), { v: 1, accounts: {} });
});

test('healthOutcomeLabel：中英文都给出；未知 outcome 不返回 undefined', () => {
  assert.equal(healthOutcomeLabel('credential-rejected', false), '登录已失效（需要重新登录）');
  assert.equal(healthOutcomeLabel('ok', true), 'OK');
  assert.equal(typeof healthOutcomeLabel('weird'), 'string');
});

test('annotateAccountsHealth：有 health 结论时写 health/excludedBy；结论性吊销才设置 authInvalid；ok 清 authInvalid', () => {
  const accounts = [
    { userId: 'u1', domain: 'www.workbuddy.cn', usable: true },
    { userId: 'u2', domain: 'www.workbuddy.ai', usable: true },
    { userId: 'u3', domain: 'www.workbuddy.cn', usable: true, authInvalid: true },
  ];
  annotateAccountsHealth(accounts, {
    'cn:u1': { outcome: 'credential-rejected', atMs: NOW - 1, message: '12153 session revoked', source: 'refresh' },
    'global:u2': { outcome: 'rate-limited', atMs: NOW - 1000, retryAtMs: NOW + 60000 },
    'cn:u3': { outcome: 'ok', atMs: NOW - 1 },
  }, NOW);
  assert.equal(accounts[0].authInvalid, true);
  assert.equal(accounts[0].usable, false);
  assert.equal(accounts[0].available, false);
  assert.match(accounts[0].error, /重新登录/);
  assert.equal(accounts[1].authInvalid, undefined, '限流不是登录失效');
  assert.equal(accounts[1].available, false);
  assert.equal(accounts[1].usable, true, '本地凭据仍可用，只是暂不出池');
  assert.equal(accounts[2].authInvalid, false, 'ok 结论清掉旧 authInvalid');
  assert.equal(accounts[2].health.outcome, 'ok');
});

test('annotateAccountsHealth：没有健康记录的账号不动；非数组安全返回', () => {
  const accounts = [{ userId: 'x', domain: 'www.workbuddy.cn', usable: true }];
  annotateAccountsHealth(accounts, {}, NOW);
  assert.equal(accounts[0].usable, true);
  assert.equal(accounts[0].health, undefined);
  assert.equal(annotateAccountsHealth(null, {}, NOW), null);
  assert.equal(annotateAccountsHealth(accounts, null, NOW), accounts);
});

test('常量集合自洽：结论性三种、瞬时五种', () => {
  assert.equal(CONCLUSIVE.size, 3);
  assert.equal(TRANSIENT.size, 5);
  for (const o of CONCLUSIVE) assert.equal(exclusionOf({ outcome: o, atMs: 1 }, NOW), o);
});
