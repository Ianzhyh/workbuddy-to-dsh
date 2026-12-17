/**
 * 「明明显示还没过期怎么没用」—— 本地 JWT 的 exp 没到 ≠ 上游认这份登录。
 *
 * 线上事故（2026-12-17 13:19）：`135****1275` 的登录快照本地看起来「剩余约 27 天」，
 * 但上游计费与目录接口全部回 HTML 401，refresh 回 `12153 invalid_grant: session revoked`。
 *
 * 对齐 dsh-connect-workbuddy 后的证据规则（issue #305/#316）：
 *   - `/v1/quota/all` 的 HTTP 401 可能是**网关边缘**拒绝（HTML），不证明登录被吊销：
 *     annotateAccountUpstreamHealth 只记录 `upstreamWarning / balanceError`，
 *     **不再**据此把账号 usable 设为 false / authInvalid=true。
 *   - 结论性吊销由桥的逐账号健康存储给出（业务 JSON 12153 / 刷新跳 401/403 /
 *     invalid_grant），经 annotateAccountsHealth 推出 authInvalid / available=false。
 *   - pickAccountFailoverTarget / rankAccounts / pickFailoverTarget 跳过出池的账号。
 *   - failoverSignal：health.rateLimit.credentialInvalid → 一次即切 credential_invalid。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { annotateAccountUpstreamHealth, upstreamAuthError } from './account-visibility.mjs';
import { annotateAccountsHealth, accountHealthKey } from './account-health.mjs';
import { failoverSignal, pickFailoverTarget, pickAccountFailoverTarget, rankAccounts, isAccountAuthInvalid } from './failover.mjs';

const NOW = Date.now();

function accounts() {
  return [
    { name: 'canz.info', fileName: 'workbuddy-desktop.info', userId: 'u-canz', account: '330101979236', usable: true, expiresAt: NOW + 30 * 86400_000, active: true, domain: 'workbuddy.cn' },
    { name: 'dead135.info', fileName: 'restored-39556.info', userId: 'u-dead', account: '330154495267', usable: true, expiresAt: NOW + 26 * 86400_000, active: false, domain: 'workbuddy.cn' },
    { name: 'intl.info', fileName: 'workbuddy-desktop-ai.info', userId: 'u-intl', account: '450702422472', usable: true, expiresAt: NOW + 300 * 86400_000, active: false, domain: 'workbuddy.ai' },
  ];
}

test('annotateAccountUpstreamHealth：quota/all 的 HTTP 401 只记警告，不再直接把账号判死（网关边缘拒绝 ≠ 吊销）', () => {
  const list = accounts();
  annotateAccountUpstreamHealth(list, [
    { uid: 'u-canz', total: 363.11 },
    { uid: 'u-dead', error: 'HTTP 401' },
    { uid: 'u-intl', total: 117.16 },
  ]);
  const dead = list.find((a) => a.userId === 'u-dead');
  assert.equal(dead.usable, true, '单凭 quota 401 不能把本地未过期的账号标为不可用（可能只是网关某一跳拒绝）');
  assert.notEqual(dead.authInvalid, true);
  assert.equal(dead.upstreamWarning, 'HTTP 401');
  assert.match(dead.balanceError, /余额读取 401（未证实吊销）/);
  assert.equal(list.find((a) => a.userId === 'u-canz').usable, true);
  assert.equal(list.find((a) => a.userId === 'u-dead').usable, true);
});

test('annotateAccountsHealth：桥健康存储的结论性 credential-rejected 才推出 authInvalid / 不可用；其它账号不受影响', () => {
  const list = accounts();
  annotateAccountsHealth(list, {
    [accountHealthKey('cn', 'u-dead')]: { outcome: 'credential-rejected', atMs: NOW - 1000, message: '12153 invalid_grant: session revoked', source: 'refresh' },
  }, NOW);
  const dead = list.find((a) => a.userId === 'u-dead');
  assert.equal(dead.usable, false);
  assert.equal(dead.authInvalid, true);
  assert.equal(dead.available, false);
  assert.equal(dead.health.excludedBy, 'credential-rejected');
  assert.match(dead.error, /重新登录/);
  assert.equal(list.find((a) => a.userId === 'u-canz').usable, true);
  assert.equal(list.find((a) => a.userId === 'u-canz').authInvalid, undefined);
  assert.equal(list.find((a) => a.userId === 'u-intl').authInvalid, undefined);
});

test('annotateAccountsHealth：瞬时结论（限流/模型繁忙/网关拒绝）到期自动回池；credentials-rejected 永久直到手动测试/新凭据', () => {
  const list = accounts();
  const store = {
    [accountHealthKey('cn', 'u-dead')]: { outcome: 'rate-limited', atMs: NOW - 60_000, retryAtMs: NOW - 1, source: 'live-request' },
  };
  annotateAccountsHealth(list, store, NOW);
  assert.equal(list.find((a) => a.userId === 'u-dead').health.excludedBy, null, '冷却到期应自动回池');
  const store2 = {
    [accountHealthKey('cn', 'u-dead')]: { outcome: 'rate-limited', atMs: NOW - 60_000, retryAtMs: NOW + 600_000 },
  };
  annotateAccountsHealth(list, store2, NOW);
  const d = list.find((a) => a.userId === 'u-dead');
  assert.equal(d.health.excludedBy, 'rate-limited');
  assert.equal(d.available, false);
  assert.equal(d.authInvalid, undefined, '限流不是登录失效');
});

test('自动切号候选：出池（health.excludedBy / available=false）与 authInvalid 的号都不选；国际版不跨区被选中', () => {
  const list = accounts();
  annotateAccountsHealth(list, {
    [accountHealthKey('cn', 'u-dead')]: { outcome: 'credential-rejected', atMs: NOW - 1000 },
    [accountHealthKey('global', 'u-intl')]: { outcome: 'rate-limited', atMs: NOW - 1000, retryAtMs: NOW + 600_000 },
  }, NOW);
  // 当前 u-canz：死号被跳过，国际版也在冷却 → 没有目标
  assert.equal(pickAccountFailoverTarget(list, 'u-canz'), null, '没有可用候选时宁可不切');
  // 国内版当前号 + 国内死号 + 国际健康号：绝不跨区切到国际版（2026-12-17 17:00 实际事故：参樟 429 后被切到 ianzhyh）。
  const healthy = accounts();
  annotateAccountsHealth(healthy, {
    [accountHealthKey('cn', 'u-dead')]: { outcome: 'credential-rejected', atMs: NOW - 1000 },
  }, NOW);
  assert.equal(pickAccountFailoverTarget(healthy, 'u-canz'), null, '只剩国际版可用时不切（跨区必 401）');
  assert.equal(pickFailoverTarget(healthy, 'u-canz', { now: NOW }), null, 'pickFailoverTarget 同样不跨区');
  assert.equal(rankAccounts(healthy, { now: NOW, excludeUid: 'u-canz' }), null, '排除当前号后没有同区候选');
  // 同区健康候选存在时：死号跳过，选同区那个。
  const withCn = accounts();
  withCn.push({ name: 'cn2.info', fileName: 'workbuddy-desktop-2.info', userId: 'u-cn2', account: '330126184144', usable: true, expiresAt: NOW + 20 * 86400_000, active: false, domain: 'workbuddy.cn' });
  annotateAccountsHealth(withCn, {
    [accountHealthKey('cn', 'u-dead')]: { outcome: 'credential-rejected', atMs: NOW - 1000 },
  }, NOW);
  assert.equal(pickAccountFailoverTarget(withCn, 'u-canz')?.userId, 'u-cn2', '死号跳过，选同区下一个可用账号');
  assert.equal(pickFailoverTarget(withCn, 'u-canz', { now: NOW })?.userId, 'u-cn2');
  const ranked = rankAccounts(withCn, { now: NOW, excludeUid: 'u-canz' });
  assert.ok(ranked, 'rankAccounts 仍返回一个可用账号');
  assert.notEqual(ranked.userId, 'u-dead', '出池账号不能被排序选中');
  assert.notEqual(ranked.userId, 'u-intl', '排序也不会把国际版排给国内当前号');
});

test('upstreamAuthError：识别 401/unauthorized/expired，但仅用于显示余额读取警告', () => {
  for (const err of ['HTTP 401', '401', 'token expired', 'expired']) assert.equal(upstreamAuthError({ error: err }), true, err);
  assert.equal(upstreamAuthError({ error: 'HTTP 502' }), false);
  assert.equal(upstreamAuthError({}), false);
});

test('自动换号信号：health.rateLimit.credentialInvalid → 一次即切（credential_invalid），带 model/lastAt', () => {
  const base = { ok: true, auth: { source: 'desktop', userId: 'u-dead' }, rateLimit: { count: 0, model: '', lastAt: '' } };
  const health = { ...base, rateLimit: { count: 0, credentialInvalid: { model: 'deepseek-v4.1-flash', lastAt: '2026-12-17T05:19:56.179Z' } } };
  const sig = failoverSignal(health, 3);
  assert.ok(sig);
  assert.equal(sig.reason, 'credential_invalid');
  assert.equal(sig.count, 1);
  assert.equal(sig.model, 'deepseek-v4.1-flash');
  assert.equal(sig.resetAt, '');
  assert.equal(failoverSignal(health, 0), null, '关闭自动换号一律不切');
  assert.equal(failoverSignal({ ...health, auth: { source: 'plugin', userId: 'u-dead' } }, 1)?.reason, 'credential_invalid',
    '插件来源同样支持失效一次即切');
  assert.equal(failoverSignal({ ...health, auth: { source: 'api-key' } }, 1), null);
  assert.equal(failoverSignal({ ...base }, 3), null, '没这个字段旧行为不变');
});

test('isAccountAuthInvalid 只认显式 authInvalid=true', () => {
  assert.equal(isAccountAuthInvalid({ authInvalid: true }), true);
  assert.equal(isAccountAuthInvalid({ authInvalid: false }), false);
  assert.equal(isAccountAuthInvalid({ usable: false }), false, '本地解不开 ≠ 上游拒绝登录');
  assert.equal(isAccountAuthInvalid(null), false);
});
