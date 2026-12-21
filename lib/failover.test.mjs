/**
 * 共享的账号切号判定（`lib/failover.mjs`）。
 *
 * 这两条规则被 Web 控制台与 dsh 插件共用；任何一处改动都必须两边同时生效 ——
 * 所以测试直接钉这个模块，而不是各自的调用点。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { failoverSignal, pickAccountFailoverTarget, pickFailoverTarget, rankAccounts, rankPoolCandidates, selectCollaborativeAccount, describePoolPlan, accountRegionOf } from './failover.mjs';

test('pickAccountFailoverTarget：currentUid 优先于 active 标记（active 可能过期）', () => {
  const accounts = [
    { name: 'a.info', active: true, usable: true, userId: 'u1' }, // 控制台记录的钉住项
    { name: 'b.info', usable: true, userId: 'u2' },              // 桥实际在服务的账号
    { name: 'c.info', usable: true, userId: 'u3' },
  ];
  assert.equal(
    pickAccountFailoverTarget(accounts, 'u2')?.name,
    'c.info',
    '必须从桥当前真正服务的 u2 往后找，而不是从过期的 active（u1）往后找',
  );
});

test('pickAccountFailoverTarget：没有 currentUid 时 active 兜底', () => {
  const accounts = [
    { name: 'a.info', active: true, usable: true, userId: 'u1' },
    { name: 'b.info', usable: true, userId: 'u2' },
  ];
  assert.equal(pickAccountFailoverTarget(accounts, '')?.name, 'b.info');
});

test('pickAccountFailoverTarget：跳过不可用 / 隐藏 / 当前账号', () => {
  const accounts = [
    { name: 'a.info', active: true, usable: true, userId: 'u1' },
    { name: 'b.info', usable: false },
    { name: 'c.info', usable: true, hidden: true },
    { name: 'd.info', usable: true, userId: 'u4' },
  ];
  assert.equal(pickAccountFailoverTarget(accounts, 'u1')?.name, 'd.info');
  assert.equal(pickAccountFailoverTarget([{ name: 'a.info', active: true, usable: true }], 'u1'), null,
    '只有一个可用账号时没有可切换目标');
});

test('pickAccountFailoverTarget：同一账号的多份登录快照不算"下一个账号"', () => {
  const accounts = [
    { name: 'a.info', active: true, usable: true, userId: 'u1', account: '330000' },
    { name: 'a.snapshot.info', usable: true, userId: 'u1', account: '330000' },
    { name: 'b.info', usable: true, userId: 'u2', account: '450000' },
  ];
  assert.equal(pickAccountFailoverTarget(accounts, 'u1')?.name, 'b.info',
    '切到同账号的另一份文件还是同一个钱包，限流不会缓解');
  assert.equal(pickAccountFailoverTarget(accounts.slice(0, 2), 'u1'), null,
    '只有同账号快照时宁可不切');
});

test('pickAccountFailoverTarget：没有 active / uid 时从第一个可用账号开始', () => {
  assert.equal(pickAccountFailoverTarget([
    { name: 'x.info', usable: true },
    { name: 'y.info', usable: true },
  ], '')?.name, 'x.info');
});

test('pickAccountFailoverTarget：跳过已过期的登录文件（解不开≠能用，能解密但过期也不行）', () => {
  const now = 1_800_000_000_000;
  const accounts = [
    { name: 'cur.info', usable: true, userId: 'u1', remainingMs: 3_600_000 },
    { name: 'expired-snapshot.info', usable: true, userId: 'u2', remainingMs: -1_000 },
    { name: 'expired-by-date.info', usable: true, userId: 'u3', expiresAt: now - 1_000 },
    { name: 'fresh.info', usable: true, userId: 'u4', remainingMs: 3_600_000 },
  ];
  assert.equal(pickAccountFailoverTarget(accounts, 'u1', { now })?.name, 'fresh.info',
    '已过期的快照不能被当作可切换目标（切过去桥只会拿过期令牌撞墙）');
  assert.equal(
    pickAccountFailoverTarget(accounts.filter((a) => a.name !== 'fresh.info'), 'u1', { now }),
    null,
    '只剩过期账号时宁可不切',
  );
  assert.equal(
    pickAccountFailoverTarget([
      { name: 'cur.info', usable: true, userId: 'u1' },
      { name: 'no-meta.info', usable: true, userId: 'u2' },
    ], 'u1', { now })?.name,
    'no-meta.info',
    '没有任何过期信息的条目不能当过期处理',
  );
});

test('failoverSignal：desktop 与 plugin 来源达到阈值均可触发；api-key 不触发', () => {
  const health = (extra = {}) => ({
    ok: true,
    auth: { source: 'desktop', userId: 'u1' },
    rateLimit: { count: 3, model: 'glm-5.3', lastAt: '2026-10-30T00:00:00.000Z' },
    ...extra,
  });
  assert.deepEqual(failoverSignal(health(), 3), {
    count: 3, model: 'glm-5.3', lastAt: '2026-10-30T00:00:00.000Z', reason: 'rate_limit',
  });
  assert.equal(failoverSignal(health(), 4), null, '没到阈值不切');
  assert.equal(failoverSignal(health(), 0), null, '阈值为 0 = 功能关闭');
  assert.deepEqual(failoverSignal(health({ auth: { source: 'plugin', userId: 'u1' } }), 1), {
    count: 3, model: 'glm-5.3', lastAt: '2026-10-30T00:00:00.000Z', reason: 'rate_limit',
  }, '插件来源现已纳入统一热切自动换号');
  assert.equal(failoverSignal(health({ auth: { source: 'api-key' } }), 1), null);
  assert.equal(failoverSignal(health({ ok: false }), 1), null, '桥不健康时不切');
  assert.equal(failoverSignal(null, 1), null);
});

test('failoverSignal：11140 账号风控一次即切；14003/队列永不切', () => {
  const base = {
    ok: true,
    auth: { source: 'desktop', userId: 'u1' },
    rateLimit: { count: 0, model: '', lastAt: '' },
  };
  const restricted = {
    ...base,
    rateLimit: {
      ...base.rateLimit,
      accountRestricted: {
        model: 'glm-5.3',
        lastAt: '2026-11-02T11:15:00.000Z',
        resetAt: '',
      },
    },
  };
  assert.deepEqual(failoverSignal(restricted, 3), {
    count: 1,
    model: 'glm-5.3',
    lastAt: '2026-11-02T11:15:00.000Z',
    resetAt: '',
    reason: 'account_restricted',
  });
  assert.equal(failoverSignal(restricted, 0), null, '未开启自动切号时不切');
  // 模型级失败不能触发换号（换号拿到的是同一个模型）。
  assert.equal(failoverSignal({
    ...base,
    rateLimit: { ...base.rateLimit, modelBusy: { model: 'glm-5.3', lastAt: '', resetAt: '' } },
  }, 1), null, '14003 模型繁忙不能换号');
  assert.equal(failoverSignal({
    ...base,
    rateLimit: { ...base.rateLimit, queue: { model: 'glm-5.3', code: 6020, position: 7 } },
  }, 1), null, '队列不能换号');
});

test('failoverSignal：账号用量上限（6004/14018）一次就切，且带重置时刻', () => {
  /*
   * 重置在数小时后：等 N 次瞬时限流没有意义。同类项目（账号池/多账号反代）
   * 的共同做法就是 6004 一次即换号；这里只要求用户已开启自动切号（after>0）。
   */
  const health = {
    ok: true,
    auth: { source: 'desktop', userId: 'u1' },
    rateLimit: {
      count: 0,
      model: '',
      lastAt: '',
      quota: {
        count: 1,
        model: 'deepseek-v4.1-flash',
        lastAt: '2026-11-02T11:15:00.000Z',
        resetAt: '2026-11-03T07:19:12.000Z',
      },
    },
  };
  assert.deepEqual(failoverSignal(health, 3), {
    count: 1,
    model: 'deepseek-v4.1-flash',
    lastAt: '2026-11-02T11:15:00.000Z',
    resetAt: '2026-11-03T07:19:12.000Z',
    reason: 'quota',
  });
  assert.equal(failoverSignal(health, 0), null, '未开启自动切号时不切');
  assert.deepEqual(failoverSignal({ ...health, auth: { source: 'plugin', userId: 'u1' } }, 1), {
    count: 1,
    model: 'deepseek-v4.1-flash',
    lastAt: '2026-11-02T11:15:00.000Z',
    resetAt: '2026-11-03T07:19:12.000Z',
    reason: 'quota',
  }, '插件来源同样支持用量上限一次即切');
  assert.equal(failoverSignal({ ...health, auth: { source: 'api-key' } }, 1), null,
    'api-key 来源不在自动切号范围内');
  assert.deepEqual(
    failoverSignal({ ...health, rateLimit: { ...health.rateLimit, quota: { count: 1, model: 'm', resetAt: '' } } }, 1),
    { count: 1, model: 'm', lastAt: '', resetAt: '', reason: 'quota' },
    '上游没给重置时刻也要立即切，只是 resetAt 为空',
  );
});

// ── 2026-12-17 17:00 事故回归：国内版 429/6004 触顶后被自动切到国际版 ianzhyh，桥以国际版重启 ──────────

test('accountRegionOf：按域名区分国内 / 国际；未知域名返回空串（不拦老夹具）', () => {
  assert.equal(accountRegionOf({ domain: 'www.workbuddy.cn' }), 'cn');
  assert.equal(accountRegionOf({ domain: 'www.codebuddy.cn' }), 'cn');
  assert.equal(accountRegionOf({ domain: 'www.workbuddy.ai' }), 'global');
  assert.equal(accountRegionOf({ domain: 'www.workbuddy.cc' }), 'global');
  assert.equal(accountRegionOf({ domain: 'www.codebuddy.ai' }), 'global');
  assert.equal(accountRegionOf({ region: 'cn' }), 'cn');
  assert.equal(accountRegionOf({ region: 'global' }), 'global');
  assert.equal(accountRegionOf({ pluginRegion: 'global' }), 'global');
  assert.equal(accountRegionOf({}), '');
  assert.equal(accountRegionOf(null), '');
});

test('同区约束：国内版当前号绝不切到国际版，反之亦然；同区健康号正常轮转', () => {
  const now = 1_800_000_000_000;
  const accounts = [
    { name: 'cn1.info', userId: 'u-cn1', usable: true, active: true, domain: 'www.workbuddy.cn', expiresAt: now + 86400_000 },
    { name: 'intl1.info', userId: 'u-intl1', usable: true, domain: 'www.workbuddy.ai', expiresAt: now + 86400_000 },
    { name: 'intl2.info', userId: 'u-intl2', usable: true, domain: 'www.workbuddy.ai', expiresAt: now + 86400_000 },
  ];
  // 国内版只有一个可用号：没有同区候选 → 不切（事故：此时把 intl1 当候选切走了）。
  assert.equal(pickAccountFailoverTarget(accounts, 'u-cn1', { now }), null);
  assert.equal(pickFailoverTarget(accounts, 'u-cn1', { now }), null);
  assert.equal(rankAccounts(accounts, { now, excludeUid: 'u-cn1' }), null);
  // 国际版当前号：候选只有国际版；国内版不在候选里。
  const fromIntl = pickAccountFailoverTarget(accounts, 'u-intl1', { now });
  assert.equal(fromIntl?.userId, 'u-intl2', '国际版之间正常轮转');
  // 加一个同区国内号：国内当前号切到它，而不是国际版。
  const withCn2 = [...accounts, { name: 'cn2.info', userId: 'u-cn2', usable: true, domain: 'www.workbuddy.cn', expiresAt: now + 86400_000 }];
  assert.equal(pickAccountFailoverTarget(withCn2, 'u-cn1', { now })?.userId, 'u-cn2');
  assert.equal(pickFailoverTarget(withCn2, 'u-cn1', { now })?.userId, 'u-cn2');
  // rankAccounts 带 excludeUid：只排同区。
  const ranked = rankAccounts(withCn2, { now, excludeUid: 'u-cn1' });
  assert.equal(ranked?.userId, 'u-cn2');
  // 当前号已被判出池（不在 usable 里）：区域仍按完整列表里该 uid 的行判定，不能退化为「无约束」。
  const withDeadCurrent = withCn2.map((a) => (a.userId === 'u-cn1' ? { ...a, usable: false, authInvalid: true } : a));
  const onlyIntlUsable = withDeadCurrent.filter((a) => a.userId !== 'u-cn2');
  assert.equal(pickAccountFailoverTarget(onlyIntlUsable, 'u-cn1', { now }), null, '当前号出池后也不能跨到国际版');
});

test('同区约束兼容没有 domain 的老夹具：未知区域不拦截', () => {
  const accounts = [
    { name: 'a.info', active: true, usable: true, userId: 'u1' },
    { name: 'b.info', usable: true, userId: 'u2' },
  ];
  assert.equal(pickAccountFailoverTarget(accounts, 'u1')?.userId, 'u2');
});

test('临期积分分支也不跨区：国际版有临期包时，国内当前号仍只在国内候选里排序', () => {
  const now = 1_800_000_000_000;
  const soon = new Date(now + 1 * 86400_000).toISOString();
  const accounts = [
    { name: 'cn1.info', userId: 'u-cn1', usable: true, active: true, domain: 'www.workbuddy.cn', expiresAt: now + 86400_000 },
    { name: 'cn2.info', userId: 'u-cn2', usable: true, domain: 'www.workbuddy.cn', expiresAt: now + 86400_000, quota: { packages: [{ remain: 100, size: 100, monthly: false }] } },
    { name: 'intl.info', userId: 'u-intl', usable: true, domain: 'www.workbuddy.ai', expiresAt: now + 20 * 86400_000, quota: { packages: [{ remain: 999, size: 999, monthly: false, expireAt: soon }] } },
  ];
  // 国际版临期包存在 → hasExpiring 为真（旧代码会进 rankAccounts）；但排序前必须按当前号区域过滤。
  assert.equal(pickFailoverTarget(accounts, 'u-cn1', { now })?.userId, 'u-cn2', '只能选同区的 cn2，不能选临期积分更多的国际版');
  const ranked = rankAccounts(accounts, { now });
  assert.ok(ranked && ranked.domain === 'www.workbuddy.cn', 'active 当前号为国内版时，rankAccounts 只在同区里排：' + JSON.stringify(ranked?.userId));
  assert.equal(rankAccounts(accounts, { now, excludeUid: 'u-cn1' })?.userId, 'u-cn2', '排除当前号后选同区 cn2');
  // 没有 excludeUid、也没有 active：不约束（兼容老夹具）
  const noActive = accounts.map((a) => ({ ...a, active: false }));
  assert.ok(rankAccounts(noActive, { now }), '无当前号时仍返回一个可用账号');
});

test('双账号：当前号被判出池（限流/401）只剩 1 个健康号时必须切过去', () => {
  const now = 1_800_000_000_000;
  const base = [
    { name: 'a.info', active: true, usable: true, userId: 'u1', domain: 'www.workbuddy.cn', expiresAt: now + 86400_000 },
    { name: 'b.info', usable: true, userId: 'u2', domain: 'www.workbuddy.cn', expiresAt: now + 86400_000 },
  ];
  const excluded = [{ ...base[0], health: { excludedBy: 'rate-limited' } }, base[1]];
  assert.equal(pickAccountFailoverTarget(excluded, 'u1', { now })?.name, 'b.info',
    '当前号刚触发限流被出池时，唯一的健康候选就是它');
  assert.equal(pickFailoverTarget(excluded, 'u1', { now })?.name, 'b.info');
  const invalid = [{ ...base[0], authInvalid: true }, base[1]];
  assert.equal(pickAccountFailoverTarget(invalid, 'u1', { now })?.name, 'b.info');
  // 只有当前号自己可用、另一个候选被排除时仍然不切
  const onlySelf = [base[0], { ...base[1], health: { excludedBy: 'quota' } }];
  assert.equal(pickAccountFailoverTarget(onlySelf, 'u1', { now }), null, '不能切给自己');
  assert.equal(pickFailoverTarget(onlySelf, 'u1', { now }), null);
});

test('临期积分分支：currentUid 为空时不得把 active 当前号选成目标', () => {
  const now = 1_800_000_000_000;
  const soon = new Date(now + 86400_000).toISOString();
  const accounts = [
    { name: 'a.info', active: true, usable: true, userId: 'u1', domain: 'www.workbuddy.cn', expiresAt: now + 86400_000, quota: { packages: [{ remain: 500, size: 500, monthly: false, expiresAt: soon }] } },
    { name: 'b.info', usable: true, userId: 'u2', domain: 'www.workbuddy.cn', expiresAt: now + 86400_000, quota: { packages: [{ remain: 10, size: 10, monthly: false, expiresAt: soon }] } },
  ];
  assert.equal(pickFailoverTarget(accounts, '', { now })?.name, 'b.info',
    '没有 currentUid 时按 active 认出当前号，不能因为临期积分更多就切给自己');
  assert.equal(pickFailoverTarget(accounts, 'u1', { now })?.name, 'b.info');
});

test('rankPoolCandidates：临期积分优先，其次更早到期 / 数量；再比总余额、到期时间与手动顺序', () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;
  const expiringIn2d = new Date(now + 2 * day).toISOString();
  const expiringIn1d = new Date(now + 1 * day).toISOString();
  const expiringIn10d = new Date(now + 10 * day).toISOString();
  const mk = (uid, extra = {}) => ({ uid, c: { expiresAt: now + 30 * day }, ...extra });
  const list = [
    mk('big-total', { quota: { total: 50000, packages: [{ remain: 50000, size: 50000, monthly: false, expiresAt: expiringIn10d }] } }),
    mk('small-expiring', { quota: { total: 100, packages: [{ remain: 10, size: 10, monthly: false, expiresAt: expiringIn2d }] } }),
    mk('earlier-expiring', { quota: { total: 200, packages: [{ remain: 5, size: 5, monthly: false, expiresAt: expiringIn1d }] } }),
    mk('bigger-same-day', { quota: { total: 900, packages: [{ remain: 80, size: 80, monthly: false, expiresAt: expiringIn2d }] } }),
    mk('no-quota'),
  ];
  const ranked = rankPoolCandidates(list, { now }).map((x) => x.uid);
  assert.deepEqual(ranked, ['earlier-expiring', 'bigger-same-day', 'small-expiring', 'big-total', 'no-quota'],
    '临期优先且更早到期在前，同到期日数量多者在前；无临期按余额高者在前；无快照的账号排在已知余额之后但仍保留');
});

test('属性：随机账号池下 pickAccountFailoverTarget / pickFailoverTarget 永不选自己、过期、隐藏或跨区账号', () => {
  // 固定种子（mulberry32），失败可复现；只描述一组建模后必须永远成立的不变量。
  let seed = 0x5eed1234;
  const rnd = () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const now = 1_800_000_000_000;
  const domains = ['www.workbuddy.cn', 'www.workbuddy.ai', undefined];
  const idOf = (a) => String(a.userId ?? a.account ?? '');
  const regionOf = (a) => (!a.domain ? '' : a.domain.includes('.cn') ? 'cn' : 'global');
  const eligible = (a) => a && a.usable === true && a.available !== false && a.authInvalid !== true
    && !a.health?.excludedBy && a.hidden !== true
    && !(Number(a.remainingMs) <= 0) && !(Number.isFinite(a.expiresAt) && a.expiresAt <= now);

  for (let round = 0; round < 400; round += 1) {
    const n = 2 + Math.floor(rnd() * 5);
    const accounts = [];
    for (let i = 0; i < n; i += 1) {
      const remainingMs = rnd() < 0.2 ? -1000 : 3_600_000 + Math.floor(rnd() * 10_000_000);
      accounts.push({
        name: `a${i}.info`,
        account: `acct-${i}`,
        userId: `u${i}`,
        active: i === 0 && rnd() < 0.8,
        usable: rnd() < 0.82,
        hidden: rnd() < 0.12,
        available: rnd() < 0.9,
        authInvalid: rnd() < 0.08,
        health: rnd() < 0.1 ? { excludedBy: 'rate-limited' } : {},
        domain: domains[Math.floor(rnd() * domains.length)],
        remainingMs,
        expiresAt: now + remainingMs,
        quota: rnd() < 0.25 ? { packages: [{
          remain: 5 + Math.floor(rnd() * 100), size: 100, monthly: false,
          expiresAt: new Date(now + 1 * 86400_000).toISOString(),
        }] } : { packages: [] },
      });
    }
    const current = accounts[0];
    const curRegion = regionOf(current);
    for (const fn of [pickAccountFailoverTarget, pickFailoverTarget]) {
      const picked = fn(accounts, current.userId, { now });
      if (picked === null) continue;
      assert.notEqual(picked.name, current.name, `round=${round} ${fn.name} 选到了当前账号自己`);
      assert.notEqual(idOf(picked), current.userId, `round=${round} ${fn.name} 选到了当前账号的其它快照`);
      assert.notEqual(picked.account, current.account, `round=${round} ${fn.name} 选到了同钱包的另一份文件`);
      assert.ok(eligible(picked), `round=${round} ${fn.name} 选到了不可用/过期/隐藏账号：${JSON.stringify(picked)}`);
      if (curRegion && regionOf(picked)) {
        assert.equal(regionOf(picked), curRegion, `round=${round} ${fn.name} 跨区切换：${current.domain} -> ${picked.domain}`);
      }
    }
  }
});

test('rankPoolCandidates：不限量 total<0 视为最高余额；健康 ok 优先；同分保持手动顺序', () => {
  const now = 1_800_000_000_000;
  const day = 86_400_000;
  const list = [
    { uid: 'a', c: { expiresAt: now + 30 * day }, quota: { total: 1000, packages: [] } },
    { uid: 'b', c: { expiresAt: now + 30 * day }, quota: { total: -1, packages: [] } },
    { uid: 'c', c: { expiresAt: now + 30 * day }, quota: { total: 1000, packages: [] }, health: { outcome: 'rate-limited' } },
  ];
  assert.deepEqual(rankPoolCandidates(list, { now }).map((x) => x.uid), ['b', 'a', 'c']);
  // 同分保持手动顺序（不按 uid 字典序抖动）
  const ties = [
    { uid: 'z', c: { expiresAt: now + 60 * day }, quota: { total: 100, packages: [] } },
    { uid: 'a', c: { expiresAt: now + 60 * day }, quota: { total: 100, packages: [] } },
  ];
  assert.deepEqual(rankPoolCandidates(ties, { now }).map((x) => x.uid), ['z', 'a']);
});

test('属性：rankPoolCandidates 随机池从规格钉死健康/临期/余额/过期/手动顺序/同区隔离不变量', () => {
  let seed = 0x51a7c0de;
  const rnd = () => {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const now = 1_800_000_000_000;
  const DAY = 86_400_000;
  const THREE_DAYS = 3 * DAY;

  // 独立按规格计算，不调用实现里的排序/临期函数
  const specExpiry = (c) => {
    let expiring = 0;
    let earliest = Infinity;
    const q = c.quota;
    if (q && Array.isArray(q.packages)) {
      for (const p of q.packages) {
        if (!p || typeof p !== 'object') continue;
        const remain = Number(p.remain);
        if (!Number.isFinite(remain) || remain <= 0) continue;
        if (p.monthly === true) continue;
        const at = Date.parse(String(p.expiresAt || '').replace(' ', 'T'));
        if (!Number.isFinite(at) || at <= now || at - now > THREE_DAYS) continue;
        expiring += remain;
        if (at < earliest) earliest = at;
      }
    }
    return { expiring, earliest };
  };
  const specTotal = (c) => {
    if (!c.quota || c.quota.total === undefined || c.quota.total === null) return { known: false, value: 0 };
    const n = Number(c.quota.total);
    if (!Number.isFinite(n)) return { known: false, value: 0 };
    return { known: true, value: n < 0 ? Infinity : n };
  };
  const healthyOf = (c) => { const o = String(c.health?.outcome || ''); return !o || o === 'ok'; };
  const expiryOf = (c) => Number(c.expiresAt ?? c.c?.expiresAt) || 0;
  const regionOf = (c) => String(c.c?.region || c.region || '');

  for (let round = 0; round < 300; round += 1) {
    const n = 2 + Math.floor(rnd() * 5);
    const list = [];
    for (let i = 0; i < n; i += 1) {
      const region = i % 2 === 0 ? 'cn' : 'global'; // 每池必然混区
      const outcomeRoll = rnd();
      const health = outcomeRoll < 0.55 ? undefined : { outcome: outcomeRoll < 0.7 ? 'ok' : 'rate-limited' };
      let quota = null;
      if (rnd() < 0.8) {
        const totals = [-1, 0, 50, 100, 200, 500, 1000];
        const packages = [];
        if (rnd() < 0.55) packages.push({
          remain: 10 + Math.floor(rnd() * 90), size: 100, monthly: false,
          expiresAt: new Date(now + (1 + Math.floor(rnd() * 2)) * DAY).toISOString(), // 3 天内临期
        });
        if (rnd() < 0.3) packages.push({ remain: 99, size: 99, monthly: false, expiresAt: new Date(now + 8 * DAY).toISOString() }); // 远期
        if (rnd() < 0.2) packages.push({ remain: 77, size: 77, monthly: true, expiresAt: new Date(now + DAY).toISOString() }); // 月包不算临期
        if (rnd() < 0.2) packages.push({ remain: 55, size: 55, monthly: false, expiresAt: new Date(now - DAY).toISOString() }); // 已过期
        quota = { total: totals[Math.floor(rnd() * totals.length)], packages };
      }
      const expiresIn = [1, 2, 5, 10][Math.floor(rnd() * 4)] * DAY;
      list.push({
        uid: `r${round}-u${i}`,
        region,
        health,
        quota,
        c: { expiresAt: now + expiresIn, region },
      });
    }
    const beforeOrder = list.map((x) => x.uid);
    const wantRegion = round % 2 === 0 ? 'cn' : 'global';
    const out = rankPoolCandidates(list, { now, region: wantRegion });
    assert.deepEqual(list.map((x) => x.uid), beforeOrder, '不得修改入参数组顺序');
    assert.deepEqual(new Set(out.map((x) => x.uid)), new Set(list.filter((x) => regionOf(x) === wantRegion).map((x) => x.uid)),
      `round=${round} 同区隔离失败：输出必须恰好是 ${wantRegion} 的候选`);
    for (const c of out) assert.equal(regionOf(c), wantRegion, `round=${round} 跨区泄漏：${c.uid} region=${regionOf(c)}`);

    for (let i = 0; i < out.length; i += 1) {
      for (let j = i + 1; j < out.length; j += 1) {
        const a = out[i]; const b = out[j];
        const ai = list.findIndex((x) => x.uid === a.uid);
        const bi = list.findIndex((x) => x.uid === b.uid);
        const ta = specExpiry(a); const tb = specExpiry(b);
        assert.ok(!(healthyOf(a) === false && healthyOf(b) === true), `round=${round} 健康账号被排到不健康之后：${a.uid} before ${b.uid}`);
        if (healthyOf(a) === healthyOf(b)) {
          const aExp = ta.expiring > 0; const bExp = tb.expiring > 0;
          assert.ok(!(aExp === false && bExp === true), `round=${round} 非临期账号排在临期账号前：${a.uid} before ${b.uid}`);
          if (aExp && bExp) {
            assert.ok(!(ta.earliest > tb.earliest), `round=${round} 更晚到期的临期包排前面：${a.uid} before ${b.uid}`);
            if (ta.earliest === tb.earliest) {
              assert.ok(!(ta.expiring < tb.expiring), `round=${round} 同到期日临期积分少的排前面：${a.uid} before ${b.uid}`);
            }
          }
          const priorTied = (!aExp && !bExp) || (aExp && bExp && ta.earliest === tb.earliest && ta.expiring === tb.expiring);
          if (priorTied) {
            const totA = specTotal(a); const totB = specTotal(b);
            if (totA.known && totB.known && totA.value !== totB.value) {
              assert.ok(totA.value >= totB.value, `round=${round} 余额低的排前面：${a.uid}=${totA.value} before ${b.uid}=${totB.value}`);
            } else if (expiryOf(a) !== expiryOf(b)) {
              assert.ok(expiryOf(a) > expiryOf(b), `round=${round} 更早过期的凭据排前面：${a.uid} before ${b.uid}`);
            } else {
              assert.ok(ai < bi, `round=${round} 全键相同未保持手动顺序：${a.uid} before ${b.uid}`);
            }
          }
        }
      }
    }
  }
});


test('selectCollaborativeAccount：粘性保缓存 + 并行均摊 + 临期优先 + 排除开关与同区隔离', () => {
  const now = Date.UTC(2026, 11, 21, 10, 0, 0);
  const DAY = 86_400_000;
  const cands = [
    { uid: 'u1', region: 'cn', expiresAt: now + 20 * DAY, quota: { total: 500, packages: [] } },
    { uid: 'u2', region: 'cn', expiresAt: now + 20 * DAY, quota: { total: 900, packages: [] } },
    { uid: 'u3', region: 'cn', expiresAt: now + 20 * DAY, quota: { total: 200, packages: [{ remain: 60, size: 100, monthly: false, expiresAt: new Date(now + DAY).toISOString() }] } },
    { uid: 'gl1', region: 'global', expiresAt: now + 20 * DAY, quota: { total: 1000, packages: [] } },
  ];

  const rExp = selectCollaborativeAccount(cands, { now, region: 'cn', primaryUid: 'u1' });
  assert.equal(rExp.selected?.uid, 'u3');
  assert.equal(rExp.reason, 'dispatch');
  assert.ok(!rExp.ordered.some((c) => c.uid === 'gl1'));

  const rConcurrent = selectCollaborativeAccount(cands, {
    now, region: 'cn', primaryUid: 'u1',
    inflightByUid: { u3: 1 },
  });
  assert.equal(rConcurrent.selected?.uid, 'u2');

  const rSticky = selectCollaborativeAccount(cands, {
    now, region: 'cn', primaryUid: 'u1', stickyUid: 'u1',
    inflightByUid: { u1: 0 },
  });
  assert.equal(rSticky.selected?.uid, 'u1');
  assert.equal(rSticky.reason, 'sticky');

  const rExcluded = selectCollaborativeAccount(cands, {
    now, region: 'cn', primaryUid: 'u1', stickyUid: 'u1',
    excludedUids: new Set(['u1', 'u3']),
  });
  assert.equal(rExcluded.selected?.uid, 'u2');
  assert.deepEqual(rExcluded.ordered.map((x) => x.uid), ['u2']);
});

test('describePoolPlan：汇总协同池总容量/剩余比率与优先消耗队列', () => {
  const now = Date.UTC(2026, 11, 21, 10, 0, 0);
  const DAY = 86_400_000;
  const rows = [
    {
      uid: 'u1',
      region: 'cn',
      nickname: '主号',
      total: 400,
      packages: [{ name: '主力包', remain: 400, size: 1000, monthly: false, expiresAt: new Date(now + 20 * DAY).toISOString() }],
    },
    {
      uid: 'u2',
      region: 'cn',
      nickname: '临期小号',
      total: 150,
      packages: [{ name: '活动包', remain: 150, size: 500, monthly: false, expiresAt: new Date(now + DAY).toISOString() }],
    },
    {
      uid: 'gl1',
      region: 'global',
      nickname: '国际号',
      total: 800,
      packages: [{ name: '国际包', remain: 800, size: 1000, monthly: false, expiresAt: new Date(now + 20 * DAY).toISOString() }],
    },
  ];
  const plan = describePoolPlan(rows, { now, activeRegion: 'cn', primaryUid: 'u1' });
  assert.equal(plan.pooledCount, 2);
  assert.equal(plan.pooledRemain, 550);
  assert.equal(plan.pooledCapacity, 1500);
  assert.equal(plan.pooledPct, 37);
  assert.equal(plan.expiringTotal, 150);
  assert.equal(plan.nextDispatchUid, 'u2');
  assert.equal(plan.nextDispatchReason, 'expiring');
  assert.equal(plan.priorityByUid.u2?.rank, 1);
  assert.equal(plan.priorityByUid.u1?.rank, 2);
  assert.equal(plan.priorityByUid.gl1, undefined);
});

test('describePoolPlan & selectCollaborativeAccount：兼容 /v1/quota/all packageList 形状并支持手动权重/顺位/保留底线', () => {
  const now = Date.UTC(2026, 11, 21, 10, 0, 0);
  const DAY = 86_400_000;
  // 模拟 /v1/quota/all 真实形状：packages 是个数整数，明细数组在 packageList
  const rows = [
    {
      uid: 'u1',
      region: 'cn',
      nickname: '主力号',
      total: 972,
      packages: 2,
      packageList: [
        { name: '包1', remain: 372, size: 1500, monthly: false, expiresAt: new Date(now + 25 * DAY).toISOString() },
        { name: '包2', remain: 600, size: 1100, monthly: false, expiresAt: new Date(now + 26 * DAY).toISOString() },
      ],
    },
    {
      uid: 'u2',
      region: 'cn',
      nickname: '小号',
      total: 300,
      packages: 1,
      packageList: [
        { name: '小包', remain: 300, size: 500, monthly: false, expiresAt: new Date(now + 20 * DAY).toISOString() },
      ],
    },
  ];
  const rules = {
    u1: { tier: 'auto', weight: 1, reserve: 400 },
    u2: { tier: 'prefer', weight: 2, reserve: 0 },
  };
  const plan = describePoolPlan(rows, { now, activeRegion: 'cn', poolRules: rules, strategy: 'manual' });
  assert.equal(plan.pooledCapacity, 3100);
  assert.equal(plan.pooledRemain, 1272);
  assert.equal(plan.pooledReserved, 400);
  assert.equal(plan.pooledAllocatable, 872);
  assert.equal(plan.nextDispatchUid, 'u2');
  assert.equal(plan.nextDispatchReason, 'prefer');

  // u1 余额 <= reserve 时自动受保护退池
  const blockedPlan = describePoolPlan(rows, {
    now,
    activeRegion: 'cn',
    poolRules: { u1: { tier: 'auto', weight: 1, reserve: 972 }, u2: { tier: 'auto', weight: 1, reserve: 0 } },
  });
  assert.equal(blockedPlan.priorityByUid.u1?.belowReserve, true);
  assert.equal(blockedPlan.pooledCount, 1);
  assert.equal(blockedPlan.nextDispatchUid, 'u2');
});
