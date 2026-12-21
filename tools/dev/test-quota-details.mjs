/**
 * 控制台细粒度积分来源面板 & 账号行套餐明细 UI 验收（无头 Chromium + 打桩）。
 *
 *   node tools/dev/test-quota-details.mjs
 */
import {
  startStaticServer, openPage, waitFor, q, sleep,
} from './ui-harness.mjs';
import {
  accountsFixture, baseRoutes, overviewFixture, quotaFixture, requestsFixture, usageFixture,
} from './fixtures.mjs';

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const stampInDays = (days) => {
  const d = new Date(Date.now() + days * 86_400_000);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} 23:59:59`;
};

const RICH_PACKAGES = [
  { name: 'Buddy AI个人体验版', remain: 0, size: 500, monthly: true, expiresAt: stampInDays(10) },
  { name: 'Buddy AI个人拉新权益包', remain: 372.32, size: 1500, monthly: false, expiresAt: stampInDays(25) },
  { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: stampInDays(5) },
  { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: stampInDays(26) },
  { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: stampInDays(27) },
  { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: stampInDays(28) },
  { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: stampInDays(29) },
  { name: 'Buddy AI个人国内运营裂变包', remain: 100, size: 100, monthly: false, expiresAt: stampInDays(30) },
];

const BASE_OV = overviewFixture({ total: 972.32 });
BASE_OV.quota = {
  ...quotaFixture({ total: 972.32 }),
  total: 972.32,
  quotaAt: Date.now() - 60_000,
  account: BASE_OV.bridge.auth.userId,
  packages: RICH_PACKAGES,
};

const BASE_ACCTS = accountsFixture();
if (BASE_ACCTS.accounts[0]) {
  BASE_ACCTS.accounts[0].balance = 972.32;
  BASE_ACCTS.accounts[0].quotaPackages = RICH_PACKAGES;
}
if (BASE_ACCTS.accounts[1]) {
  // 旧版桥/聚合占位（无 name / expiresAt / monthly）：不得变成可点击展开的「(未命名套餐)」
  BASE_ACCTS.accounts[1].balance = 50;
  BASE_ACCTS.accounts[1].quota = { packages: [{ remain: 50, size: 50, monthly: false }] };
}
BASE_ACCTS.quotaByUid = {
  'plugin-only-uid-999': {
    total: 250,
    packages: [
      { name: 'Buddy AI个人体验版', remain: 250, size: 500, monthly: true, expiresAt: stampInDays(12) },
    ],
  },
};

const DEFAULT_ROUTES = baseRoutes();
const BASE_LOGIN = {
  ...DEFAULT_ROUTES['/api/login'].body,
  plugin: { available: true, count: 1, activeUid: '', error: '' },
  credentials: [
    {
      uid: 'plugin-only-uid-999',
      nickname: 'PluginBuddy',
      region: 'cn',
      active: false,
      expiresAt: Date.now() + 20 * 86_400_000,
      remainingMs: 20 * 86_400_000,
      expired: false,
    },
  ],
};

const REFRESHED_OV_QUOTA = {
  ...BASE_OV.quota,
  total: 1072.32,
  quotaAt: Date.now(),
  packages: [
    ...RICH_PACKAGES,
    { name: '每日签到积分', remain: 100, size: 100, monthly: false, expiresAt: stampInDays(6) },
  ],
};

const BASE_USAGE = usageFixture({
  total: {
    calls: 100,
    promptTokens: 200000,
    completionTokens: 20000,
    ms: 50000,
    credit: 10.5,
    creditCalls: 95,
    upstreamCredit: 10.0,
    upstreamCreditCalls: 90,
    deltaCredit: 0.5,
    deltaCreditCalls: 5,
    failed: 1,
    localAuthFailed: 40,
    probeCalls: 6,
    cachedTokens: 80000,
    cacheKnownCalls: 80,
    cacheKnownPromptTokens: 100000,
    cacheHitRate: 0.8,
    balanceReconcile: { accounts: 2, snapshots: 10, startTotal: 200, endTotal: 189.5, netSpent: 10.5 },
  },
});

const BASE_REQS = requestsFixture({
  requests: [
    { t: Date.now() - 2000, model: '', localAuth: true, ok: false, ms: 0, status: 401, error: 'bad or missing token (client not identified)' },
    { t: Date.now() - 4000, model: 'deepseek-v4.1-flash', stream: true, ok: true, ms: 400, promptTokens: 100, completionTokens: 20, credit: 0.01 },
  ],
});

const routes = {
  ...baseRoutes(),
  '/api/overview': { body: BASE_OV },
  '/api/accounts': { allowExtra: true, body: BASE_ACCTS },
  '/api/login': { body: BASE_LOGIN },
  '/api/usage': { body: BASE_USAGE },
  '/api/requests': { body: BASE_REQS },
  '/api/quota/refresh': {
    method: 'POST',
    allowExtra: true,
    body: { ok: true, quota: REFRESHED_OV_QUOTA },
  },
};

const server = await startStaticServer(0);
const port = server.address().port;
const url = `http://127.0.0.1:${port}/`;

const { cdp, close } = await openPage(url, routes, {
  inject: `window.__ERRORS = []; window.addEventListener('error', (e) => window.__ERRORS.push(String(e.message)));`,
});

const cleanup = () => {
  try { cdp.close(); } catch { /* ignore */ }
  try { server.close(); } catch { /* ignore */ }
};
process.on('exit', cleanup);

try {
  await waitFor(cdp, `document.querySelectorAll('#sec-quota [data-testid="quota-group"]').length === 3`, 15000, '积分来源分 3 组渲染');
  await sleep(300);

  // 1. Hero 2 保持紧凑分组摘要 + 「明细 ▾」入口（不截断在 +6）
  const cardsText = await q(cdp, `(document.querySelector('#cards')||{}).textContent || ''`);
  if (cardsText.includes('3 组') && cardsText.includes('8 笔') && !cardsText.includes('+6')) {
    pass('Hero 2 显示分组汇总（3 组 · 8 笔），不再截断为 +6');
  } else {
    fail(`Hero 2 汇总异常：${cardsText}`);
  }
  const hasDetailsBtn = await q(cdp, `!!document.querySelector('[data-testid="hero-quota-details-btn"]')`);
  if (hasDetailsBtn) pass('Hero 2 包含「明细 ▾」直达按钮');
  else fail('Hero 2 缺少「明细 ▾」直达按钮');

  // 2. 分组明细卡片 + 7 日内临期提示 + 「查看全部 ▾」展开批次
  const groupsSummary = await q(cdp, `
    [...document.querySelectorAll('#sec-quota [data-testid="quota-group"]')].map(el => el.textContent.replace(/\\s+/g, ' ').trim())
  `);
  if (groupsSummary.some((s) => s.includes('×6') && s.includes('600 / 600'))) {
    pass('多笔同类套餐正确合并显示 ×6 与 600 / 600');
  } else {
    fail(`×6 合并不正确：${JSON.stringify(groupsSummary)}`);
  }

  const hasExpiringBanner = await q(cdp, `!!document.querySelector('[data-testid="quota-expiring-banner"]')`);
  if (hasExpiringBanner) pass('7 日内到期套餐展示临期提醒条');
  else fail('未渲染临期提醒条');

  await q(cdp, `document.querySelector('#sec-quota [data-testid="quota-toggle-batches"]').click()`);
  await waitFor(cdp, `document.querySelectorAll('#sec-quota [data-testid="quota-batch-list"]').length === 1`, 5000, '展开裂变包批次明细');
  pass('点击「查看全部 ▾」成功展开多笔到期明细');

  // 3. 折叠后点 Hero 2「明细 ▾」应自动重新展开
  await q(cdp, `document.querySelector('[data-testid="quota-panel-toggle"]').click()`);
  await sleep(150);
  const collapsedVal = await q(cdp, `document.querySelector('[data-testid="quota-panel-toggle"]').getAttribute('aria-expanded')`);
  if (collapsedVal === 'false') pass('点击「收起」可折叠积分来源面板');
  else fail(`收起后 aria-expanded 应为 false，实际 ${collapsedVal}`);

  await q(cdp, `document.querySelector('[data-testid="hero-quota-details-btn"]').click()`);
  await waitFor(cdp, `document.querySelector('[data-testid="quota-panel-toggle"]').getAttribute('aria-expanded') === 'true'`, 5000, 'Hero 2 明细按钮重新展开面板');
  pass('点击 Hero 2「明细 ▾」重新展开积分来源面板');

  // 4. 独立「刷新积分」按钮直打 /api/quota/refresh 并即时更新 UI
  const callsBefore = await q(cdp, `window.__calls.filter(p => p === '/api/quota/refresh').length`);
  await q(cdp, `document.querySelector('[data-testid="quota-refresh-btn"]').click()`);
  await waitFor(cdp, `((document.querySelector('#cards')||{}).textContent||'').includes('1,072.32')`, 8000, '刷新积分后更新余额');
  const callsAfter = await q(cdp, `window.__calls.filter(p => p === '/api/quota/refresh').length`);
  if (callsAfter > callsBefore) pass('点击「刷新积分」调用 POST /api/quota/refresh 并更新页面积分');
  else fail('未观测到 /api/quota/refresh 调用');

  // 5. 账号列表中可点余额胶囊直接查看该账号套餐明细（桌面账号 + 纯插件账号；无名占位不可点开）
  const toggleCount = await q(cdp, `document.querySelectorAll('#sec-accounts [data-testid="acct-balance-toggle"]').length`);
  if (toggleCount === 2) pass(`账号区渲染 ${toggleCount} 个可展开套餐明细的余额胶囊（占位包不显示假展开按钮）`);
  else fail(`账号区可展开余额胶囊应为 2（不含占位包），实际：${toggleCount}`);

  await q(cdp, `document.querySelectorAll('#sec-accounts [data-testid="acct-balance-toggle"]')[0].click()`);
  await waitFor(cdp, `document.querySelectorAll('#sec-accounts [data-testid="acct-quota-drawer"]').length >= 1`, 5000, '桌面账号套餐抽屉展开');
  pass('点击账号余额胶囊直接展开该账号分套餐来源');

  await q(cdp, `document.querySelectorAll('#sec-accounts [data-testid="acct-balance-toggle"]')[1].click()`);
  await waitFor(cdp, `((document.querySelector('#sec-accounts [data-testid="acct-quota-drawer"]')||{}).textContent||'').includes('250 / 500')`, 5000, '插件账号套餐抽屉展开');
  pass('点击纯插件账号余额胶囊也可展开其分套餐来源');

  // 6. 统计准确率与本地 401 隔离验收
  const alertTxt = await q(cdp, `(document.querySelector('#alertBar')||{}).textContent || ''`);
  if (!alertTxt.includes('新的失败')) pass('localAuth 401 不误触发顶部「N 条新的失败」红标告警');
  else fail(`localAuth 401 不应触发新失败告警，实际：${alertTxt}`);

  const accStrip = await q(cdp, `(document.querySelector('[data-testid="usage-accuracy-strip"]')||{}).textContent || ''`);
  if (accStrip.includes('90') && accStrip.includes('估算 5') && accStrip.includes('6 次体检探测') && accStrip.includes('-10.5')) {
    pass('用量区精确展示上游账单/余额差估算/剔除探测/多号余额净变动口径');
  } else {
    fail(`用量准确率口径条缺失关键信息：${accStrip}`);
  }
  const usageTxt = await q(cdp, `(document.querySelector('#sec-usage')||{}).textContent || ''`);
  if (usageTxt.includes('99.0%') && usageTxt.includes('40 次本地未携带令牌 401')) {
    pass('健康度按真实模型请求算 99.0%，本地 401 单列提示');
  } else {
    fail(`健康度未正确隔离本地 401：${usageTxt.slice(0, 400)}`);
  }

  const errs = await q(cdp, `window.__ERRORS`);
  if (!errs || errs.length === 0) pass('全程无运行时错误');
  else fail(`控制台运行时报错：${JSON.stringify(errs)}`);
} finally {
  close();
  cleanup();
}

if (failures > 0) process.exit(1);
console.log('\n全部积分来源专项验收通过');
process.exit(0);
