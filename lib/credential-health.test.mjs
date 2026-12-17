/**
 * 「明明显示还没过期怎么没用」—— 本地 JWT 的 exp 没到 ≠ 上游认这份登录。
 *
 * 线上事故（2026-12-17 13:19）：`135****1275`（uin 330154495267）的登录快照
 * 本地看 `剩余约 27 天 · 凭据 AtRest 信封`，面板给「使用中」；但上游计费与目录
 * 全部回 HTML 401，refresh 回 `12153 invalid_grant: session revoked`。自动换号
 * 在 参樟 429 时看它"可用、未过期"，把它当候选切了过去，随后 3 次对话全部 401，
 * 看门狗对 401 却完全没有信号，桥继续拿着死会话当「使用中」。
 *
 * 这个文件钉住修复后的规则（全纯函数，无 IO）：
 *   1. annotateAccountUpstreamHealth：quota/all 明确的 401 → usable=false +
 *      authInvalid=true + 人话 error；其它错误（超时/5xx）不算死；成功不误伤。
 *   2. pickAccountFailoverTarget / pickFailoverTarget / rankAccounts：authInvalid
 *      的号绝不作为自动切号候选。
 *   3. failoverSignal：上游 401 记进 health.rateLimit.credentialInvalid → 一次即切
 *      （credential_invalid），但只有 desktop 来源 + 自动换号显式开启才生效。
 *   4. isAccountAuthInvalid 判定。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { annotateAccountUpstreamHealth, upstreamAuthError } from './account-visibility.mjs';
import { failoverSignal, pickFailoverTarget, pickAccountFailoverTarget, rankAccounts, isAccountAuthInvalid } from './failover.mjs';

const NOW = Date.now();

function accounts() {
  return [
    { name: 'canz.info', fileName: 'workbuddy-desktop.info', userId: 'u-canz', account: '330101979236', usable: true, expiresAt: NOW + 30 * 86400_000, active: true, error: undefined },
    { name: 'dead135.info', fileName: 'restored-39556.info', userId: 'u-dead', account: '330154495267', usable: true, expiresAt: NOW + 26 * 86400_000, active: false },
    { name: 'intl.info', fileName: 'workbuddy-desktop-ai.info', userId: 'u-intl', account: '450702422472', usable: true, expiresAt: NOW + 300 * 86400_000, active: false },
  ];
}

test('annotateAccountUpstreamHealth：本地未过期但上游 401 → 标为不可用、authInvalid、写出人话原因', () => {
  const list = accounts();
  const rows = [
    { uid: 'u-canz', total: 363.11 },
    { uid: 'u-dead', error: 'HTTP 401' },
    { uid: 'u-intl', total: 117.16 },
  ];
  annotateAccountUpstreamHealth(list, rows);
  const dead = list.find((a) => a.userId === 'u-dead');
  assert.equal(dead.usable, false, '上游 401 的号不能继续 usable=true（界面会显示可用/使用中）');
  assert.equal(dead.authInvalid, true);
  assert.equal(dead.origUsable, true, '保留本地原本解得开的事实（排查用）');
  assert.match(dead.error, /上游已拒绝此登录（HTTP 401）/);
  assert.match(dead.error, /重新登录/);
  // 其它两个未被误伤
  assert.equal(list.find((a) => a.userId === 'u-canz').usable, true);
  assert.equal(list.find((a) => a.userId === 'u-canz').authInvalid, false);
  assert.equal(list.find((a) => a.userId === 'u-intl').usable, true);
});

test('annotateAccountUpstreamHealth：超时 / 5xx 这种非鉴权错误不算账号失效，只记 upstreamWarning', () => {
  const list = accounts();
  annotateAccountUpstreamHealth(list, [
    { uid: 'u-canz', error: 'timeout' },
    { uid: 'u-dead', error: 'HTTP 502' },
  ]);
  for (const a of list) {
    assert.equal(a.usable, true, '超时/网关错误不能把账号判死（否则一次抖动所有号都被禁选）');
    assert.notEqual(a.authInvalid, true);
  }
  assert.equal(list.find((a) => a.userId === 'u-canz').upstreamWarning, 'timeout');
  assert.ok(!list.find((a) => a.userId === 'u-canz').error);
});

test('annotateAccountUpstreamHealth：401 描述的其他写法（token expired / unauthorized）同样判死；成功后清除旧标记', () => {
  for (const err of ['token expired', 'HTTP 403 unauthorized', 'invalid token', 'expired']) {
    assert.equal(upstreamAuthError({ error: err }), true, `应识别为鉴权失败：${err}`);
  }
  const list = accounts();
  // 上一轮被标过 authInvalid
  list[1].authInvalid = true;
  list[1].usable = false;
  list[1].error = '旧错误';
  // 这一轮上游恢复了（重新登录后）
  annotateAccountUpstreamHealth(list, [{ uid: 'u-canz', total: 10 }, { uid: 'u-dead', total: 88 }, { uid: 'u-intl', total: 0 }]);
  const dead = list.find((a) => a.userId === 'u-dead');
  assert.equal(dead.authInvalid, false);
  assert.equal(dead.usable, false, '本地原本 unusable 的不会被强行改成 usable——只清除上游失效标记');
  assert.equal(dead.error, '旧错误', '恢复说明由下次 listAccounts 重新读文件给出');
});

test('annotateAccountUpstreamHealth：没有对应上游行（本地已过期被过滤）或 rows 缺失时不臆测', () => {
  const list = accounts();
  annotateAccountUpstreamHealth(list, [{ uid: 'u-canz', total: 1 }]);
  assert.equal(list.find((a) => a.userId === 'u-dead').usable, true);
  assert.equal(list.find((a) => a.userId === 'u-dead').authInvalid, undefined);
  // 空 rows / null 完全不改
  annotateAccountUpstreamHealth(list, null);
  annotateAccountUpstreamHealth(list, []);
  assert.equal(list.find((a) => a.userId === 'u-dead').usable, true);
  assert.equal(annotateAccountUpstreamHealth(null, []), null);
});

test('自动切号候选：上游已失效的号即使 usable 残留 true / 未过期也不能被选中', () => {
  const list = accounts();
  // 即便调用方只设了 authInvalid 而忘了清 usable
  list[1].authInvalid = true;
  assert.equal(pickAccountFailoverTarget(list, 'u-canz')?.userId, 'u-intl',
    '135 是坏号，应跳过它选国际版');
  // pickFailoverTarget 走 rankAccounts 或轮转两条路都必须跳过
  const viaRank = pickFailoverTarget(list, 'u-canz', { now: NOW });
  assert.equal(viaRank.userId, 'u-intl');
  assert.equal(rankAccounts(list, { now: NOW }).userId, 'u-intl', 'rankAccounts 同样跳过已标死的号（参樟未被标死，但 authInvalid 的 135 不能被选中；全序用 expiresAt 让更晚过期的国际版排前面）');
  // 只有坏号可切时宁可不切
  assert.equal(pickAccountFailoverTarget(list.filter((a) => a.authInvalid || a.userId === 'u-canz'), 'u-canz'), null);
});

test('自动换号信号：health.rateLimit.credentialInvalid → 一次即切（credential_invalid），带 model/lastAt', () => {
  const base = Retro();
  function Retro() { return { ok: true, auth: { source: 'desktop', userId: 'u-dead' }, rateLimit: { count: 0, model: '', lastAt: '' } }; }
  const health = { ...base, rateLimit: { count: 0, credentialInvalid: { model: 'deepseek-v4.1-flash', lastAt: '2026-12-17T05:19:56.179Z' } } };
  const sig = failoverSignal(health, 3);
  assert.ok(sig, '配置了自动换号（after>0）且有 credentialInvalid 时必须给出信号');
  assert.equal(sig.reason, 'credential_invalid');
  assert.equal(sig.count, 1);
  assert.equal(sig.model, 'deepseek-v4.1-flash');
  assert.equal(sig.resetAt, '');
  // 关闭自动换号（阈值 0）时一律不切
  assert.equal(failoverSignal(health, 0), null);
  // 插件来源 / api-key 来源不切桌面账号
  assert.equal(failoverSignal({ ...health, auth: { source: 'plugin' } }, 1), null);
  assert.equal(failoverSignal({ ...health, auth: { source: 'api-key' } }, 1), null);
  // 没这个字段时旧行为不变
  assert.equal(failoverSignal({ ...base }, 3), null);
});

test('自动换号信号优先级：同一份 health 里既有 429 计数又有 credentialInvalid，都要能报（这里各自独立触发）', () => {
  const health = {
    ok: true, auth: { source: 'desktop', userId: 'u1' },
    rateLimit: { count: 5, model: 'm', lastAt: 'x', credentialInvalid: { model: 'm2' } },
  };
  const sig = failoverSignal(health, 3);
  assert.equal(sig.reason, 'credential_invalid', '凭据失效是更根本的原因，先于普通限流报出');
  const sig2 = failoverSignal({ ...health, rateLimit: { count: 5, model: 'm', lastAt: 'x' } }, 3);
  assert.equal(sig2.reason, 'rate_limit');
});

test('isAccountAuthInvalid 只认显式 authInvalid=true', () => {
  assert.equal(isAccountAuthInvalid({ authInvalid: true }), true);
  assert.equal(isAccountAuthInvalid({ authInvalid: false }), false);
  assert.equal(isAccountAuthInvalid({ usable: false }), false, '本地解不开 ≠ 上游拒绝登录');
  assert.equal(isAccountAuthInvalid(null), false);
});
