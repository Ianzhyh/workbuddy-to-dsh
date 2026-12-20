/**
 * R11 签到面板 验收（Task 33）。
 *
 *   node tools/dev/test-r11-checkin-ui.mjs
 *
 * 覆盖：开关默认开且可写、说明写清当前触发方式与「桥侧需重启桥生效」、
 * 状态分支（自动/手动已签、失败红字、国际版无活动）、手动签到入口、
 * 与未签到提醒的一致性。
 *
 * ## 迁移到当前规格的依据
 *
 * - 签到触发方式已改为「由桥定时自动执行；切换后桥侧需重启桥生效（这里不自动重启）」，
 *   不再有「桥在跑 / 控制台开着」两条触发路径（`web/src/components/panels/CheckinPanel.tsx:222-224`，
 *   及 `dashboard/README.md`「每日自动签到」一节）。旧断言对应旧规格，这里改写为当前说明。
 * - 已签文案为 `今日已签到 · 自动 (HH:MM)`（半角括号，`CheckinPanel.tsx:163-166`）。
 * - 失败分支直接显示 `lastError · 可手动重试`（红字，`CheckinPanel.tsx:182-186`），
 *   不再加「自动签到失败：」前缀；红字仍通过 `var(--fail)` 验证。
 * - React 版不再暴露全局 `loadCheckin()`：用页面自己的「刷新」（`#refreshBtn`，refreshAll）
 *   触发重新取数，再等 DOM 文本落到新分支。
 * - 未签到提醒在 `#alertBar [role="alert"]` 里（`AlertsAndActions.tsx:245-257`），
 *   不再有 `.alert-text` 节点。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { accountsFixture, bridgeFixture, consoleFixture, credentialsFixture, diagnoseFixture, dshFixture, quotaFixture, requestsFixture } from './fixtures.mjs';

const PORT = 8776;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const now = Date.now();
const CATALOG = [{ id: 'alpha', name: 'ALPHA', context_window: 128000, max_output_tokens: 8192, credits: 0.11 }];
const HHMM = new Date(now - 600000).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });

const FIX = {
  status: { active: true, todayCheckedIn: true, streakDays: 6, dailyCredit: 18 },
  checkin: { auto: true, lastAt: now - 600000, lastResult: 'ok', lastError: null, lastSource: 'startup' },
};

const routes = {
  '/api/models': { body: { models: CATALOG } },
  '/api/overview': {
    body: {
      bridge: { ...bridgeFixture(), running: true, ok: true, host: '127.0.0.1', port: 8790, endpoint: 'http://127.0.0.1:8790/v1', pid: 1, startedAt: new Date(now - 1000).toISOString(), uptimeMs: 1000, catalogSize: 1, catalogAt: new Date(now - 60000).toISOString() },
      credentials: { ...credentialsFixture(), active: { account: 'a', userId: 'a', remainingMs: 40 * 86400000, expiresAt: now + 40 * 86400000 }, error: '' },
      quota: { ...quotaFixture(), total: 10, packages: [] },
      dsh: { ...dshFixture(), routeLive: true, hasBridgeKey: true, bundlesOk: true, bundles: [], registeredModels: [] },
      console: { ...consoleFixture(), version: '1.0.0', node: 'v22' },
    },
  },
  '/api/probe-results': { body: { updatedAt: null, results: {}, lastRun: null } },
  '/api/diagnose': { body: diagnoseFixture({ items: [] }) },
  '/api/usage': { body: { usage: null } },
  '/api/requests': { body: requestsFixture({ requests: [] }) },
  '/api/accounts': { body: accountsFixture({ accounts: [] }) },
  '/api/checkin': {
    body: () => ({ ok: true, status: window.__FIX.status, checkin: window.__FIX.checkin }),
  },
  '/api/checkin/settings': { body: () => ({ saved: true, checkin: window.__FIX.checkin }) },
  '/api/bridge/log': { body: { lines: [] } },
};

const INJECT = `(() => { window.__FIX = ${JSON.stringify(FIX)}; try { localStorage.clear(); } catch (e) {} })();`;

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, routes, { inject: INJECT });
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

const boxText = () => q(cdp, `(document.querySelector('#checkinBox')||{}).textContent || ''`);
const alertText = () => q(cdp, `[...document.querySelectorAll('#alertBar [role="alert"]')].map(e => e.textContent).join(' | ')`);
const setFix = (patch) => { Object.assign(FIX, patch); return q(cdp, `(window.__FIX = ${JSON.stringify(FIX)}, true)`); };
/** React 版没有全局 loadCheckin；点顶栏「刷新」走 refreshAll（含 loadCheckin({refresh:true})）。 */
const reloadData = async () => {
  await q(cdp, `(document.querySelector('#refreshBtn').click(), true)`);
  await sleep(200);
  await waitFor(cdp, `!document.querySelector('#refreshBtn').disabled`, 8000, '刷新完成');
};
const waitBox = (pattern, label) => waitFor(
  cdp,
  `new RegExp(${JSON.stringify(pattern)}).test((document.querySelector('#checkinBox')||{}).textContent || '')`,
  10000,
  label,
);
const posts = (path) => q(cdp, `window.__posts.filter(p => p.path === ${JSON.stringify(path)}).map(p => p.body)`);
const checkinBtn = `[...document.querySelectorAll('#checkinBox button')].find(b => /立即签到/.test(b.textContent || ''))`;

try {
  await waitFor(cdp, `!!document.querySelector('#checkinAuto')`, 10000, '签到面板渲染');
  await sleep(300);

  // ── R11.1-1 / R11.1-2 开关与说明 ────────────────────────────────────
  {
    const checked = await q(cdp, `document.querySelector('#checkinAuto').checked`);
    if (checked) pass('R11.1-1「每日自动签到」默认勾选');
    else fail('R11.1-1 默认未勾选');

    const text = await boxText();
    if (/由桥定时自动执行/.test(text) && /切换后桥侧需重启桥生效/.test(text)) {
      pass('R11.1-2 说明写清当前触发方式为「由桥定时自动执行」及桥侧生效时机');
    } else {
      fail(`R11.1-2 触发方式/生效说明缺失：${text.slice(0, 160)}`);
    }
    if (/上次尝试：/.test(text) && /自动（启动时）/.test(text) && /成功/.test(text)) {
      pass('R11.1-2 / R11.4-1「上次尝试」含时间、来源与结果，可追溯');
    } else {
      fail(`R11.1-2 缺少「上次尝试」留痕：${text.slice(0, 180)}`);
    }
  }

  // ── R11.4-1 分支一：今日已签到 · 自动 ───────────────────────────────
  {
    const text = await boxText();
    const autoRe = new RegExp('今日已签到\\s*·\\s*自动 \\(' + HHMM.replace(':', '\\:') + '\\)');
    if (autoRe.test(text)) {
      pass(`R11.4-1 显示「今日已签到 · 自动 (${HHMM})」`);
    } else {
      fail(`R11.4-1 自动已签分支异常：${text.slice(0, 160)}`);
    }
    const alert = await alertText();
    if (!/还没签到/.test(alert)) pass('R11.5-2 自动签到成功 → **不**出现「未签到」提醒');
    else fail(`R11.5-2 已签却仍提醒：「${alert}」`);
  }

  // ── R11.4-1 分支一（续）：手动 ──────────────────────────────────────
  {
    await setFix({ checkin: { auto: true, lastAt: now - 300000, lastResult: 'ok', lastError: null, lastSource: 'manual' } });
    await reloadData();
    await waitBox('手动 \\(\\d{2}:\\d{2}\\)', '手动签到状态刷新');
    const text = await boxText();
    if (/今日已签到\s*·\s*手动 \(\d{2}:\d{2}\)/.test(text)) pass('R11.4-1 手动签到时标注「手动 (HH:MM)」');
    else fail(`R11.4-1 手动分支异常：${text.slice(0, 160)}`);
  }

  // ── R11.4-1 分支二：自动签到失败（红字 + 可手动重试）────────────────
  {
    await setFix({
      status: { active: true, todayCheckedIn: false, streakDays: 5, dailyCredit: 18 },
      checkin: { auto: true, lastAt: now - 120000, lastResult: 'error', lastError: 'upstream boom', lastSource: 'hourly' },
    });
    await reloadData();
    await waitBox('upstream boom · 可手动重试', '失败分支刷新');
    const text = await boxText();
    if (/今日尚未签到/.test(text) && /upstream boom\s*·\s*可手动重试/.test(text)) {
      pass('R11.4-1 失败分支：正文标「今日尚未签到」+ 原因与「可手动重试」');
    } else {
      fail(`R11.4-1 失败分支异常：${text.slice(0, 180)}`);
    }
    const isRed = await q(cdp, `(() => {
      const el = [...document.querySelectorAll('#checkinBox div')].find(d => d.children.length === 0 && /可手动重试/.test(d.textContent || ''));
      if (!el) return false;
      const probe = document.createElement('span');
      probe.style.color = 'var(--fail)';
      document.body.appendChild(probe);
      const failColor = getComputedStyle(probe).color;
      probe.remove();
      return getComputedStyle(el).color === failColor;
    })()`);
    if (isRed) pass('R11.4-1 失败文案用 --fail 红字（不静默）');
    else fail('R11.4-1 失败文案没有红字样式');

    const alert = await alertText();
    if (/还没签到/.test(alert) && /上次自动签到失败：upstream boom/.test(alert)) {
      pass(`R11.5-2 失败时提醒出现且带上失败原因：${alert}`);
    } else {
      fail(`R11.5-2 提醒未带失败原因：「${alert}」`);
    }
    const hasBtn = await q(cdp, `!!(${checkinBtn})`);
    if (hasBtn) pass('R11.5-1 未签到时「立即签到」按钮保留');
    else fail('R11.5-1 缺少手动签到入口');
  }

  // ── R11.4-1 分支三：国际版无签到活动 ────────────────────────────────
  {
    await setFix({
      status: { active: false, todayCheckedIn: false, streakDays: 0, dailyCredit: 0 },
      checkin: { auto: true, lastAt: now - 60000, lastResult: 'no-activity', lastError: null, lastSource: 'startup' },
    });
    await reloadData();
    await waitBox('当前账号没有签到活动', '无签到活动分支刷新');
    const text = await boxText();
    if (/当前账号没有签到活动（国际版网关不含积分系统）/.test(text)) {
      pass('R11.4-1 第三分支：国际版如实说明，不算失败');
    } else {
      fail(`R11.4-1 无活动分支异常：${text.slice(0, 160)}`);
    }
    if (!/自动签到失败/.test(text)) pass('R11.4-1 无签到活动**不**被显示成失败');
    else fail('R11.4-1 无活动被误显示为失败');
    const alert = await alertText();
    if (!/还没签到/.test(alert)) pass('R11.4-1 无签到活动时不弹「未签到」提醒');
    else fail(`R11.4-1 无活动却提醒未签到：「${alert}」`);
  }

  // ── R11.1-1 开关写入 ────────────────────────────────────────────────
  {
    await setFix({ status: { active: true, todayCheckedIn: true, streakDays: 6, dailyCredit: 18 } });
    await reloadData();
    await waitBox('今日已签到', '恢复已签状态');
    await q(cdp, `(window.__posts = [], true)`);
    await q(cdp, `(() => { const cb = document.querySelector('#checkinAuto'); cb.checked = false; cb.dispatchEvent(new Event('change')); return true; })()`);
    await waitFor(cdp, `window.__posts.some(p => p.path === '/api/checkin/settings')`, 5000, '开关写入请求');
    const sent = await posts('/api/checkin/settings');
    if (sent.length === 1 && sent[0].auto === false) {
      pass('R11.1-1 取消勾选 → POST /api/checkin/settings {auto:false}');
    } else {
      fail(`R11.1-1 开关未写入：${JSON.stringify(sent)}`);
    }
  }

  // ── R11.5-1 手动签到（走同一接口、标注 manual）──────────────────────
  {
    await setFix({
      status: { active: true, todayCheckedIn: false, streakDays: 5, dailyCredit: 18 },
      checkin: { auto: true, lastAt: now - 60000, lastResult: 'ok', lastError: null, lastSource: 'startup' },
    });
    await reloadData();
    await waitFor(cdp, `!!(${checkinBtn})`, 8000, '立即签到按钮出现');
    await q(cdp, `(window.__reqs = [], true)`);
    // 模拟服务端：手动签完之后状态变为「已签到 · 手动」
    await q(cdp, `(window.__FIX.status = { active: true, todayCheckedIn: true, streakDays: 6, dailyCredit: 18 },
      window.__FIX.checkin = { auto: true, lastAt: Date.now(), lastResult: 'ok', lastError: null, lastSource: 'manual' }, true)`);
    await q(cdp, `(() => { const b = ${checkinBtn}; if (!b) return false; b.click(); return true; })()`);
    await waitFor(cdp, `window.__reqs.filter(r => r.path === '/api/checkin' && r.method === 'POST').length === 1`, 6000, '手动签到 POST');
    await waitBox('手动 \\(\\d{2}:\\d{2}\\)', '手动签到后状态刷新');
    const sent = await q(cdp, `window.__reqs.filter(r => r.path === '/api/checkin' && r.method === 'POST').length`);
    if (sent === 1) pass('R11.5-1「立即签到」走 POST /api/checkin（与自动同一接口）');
    else fail(`R11.5-1 手动签到请求异常：POST ${sent} 次`);
    const text = await boxText();
    if (/今日已签到\s*·\s*手动 \(\d{2}:\d{2}\)/.test(text)) pass('R11.5-1 手动成功后状态标注为「手动」');
    else fail(`R11.5-1 手动后状态异常：${text.slice(0, 160)}`);
  }
} catch (err) {
  fail(`异常中断：${err.message}`);
} finally {
  cleanup();
}

console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
