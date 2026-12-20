/**
 * 趋势图「按周」粒度 验收（交接文档未完成项）。
 *
 *   node tools/dev/test-trend-week.mjs
 *
 * ## 口径（与实现同源，改了一边要改另一边）
 *
 * - 「按周」= 取数窗口 **84 天（12 周）**，按**自然周**分桶，**周一为一周之首**。
 * - 桶的起点锚在**数据**上：从「最早一天所在的那一周」画到「本周」，
 *   中间**空周补 0**。为什么不是固定画 12 个桶：取数窗口是**滚动 84 天**
 *   而不是对齐到周一，窗口首尾那两个半截周与 12 个整周对不齐 ——
 *   固定 12 桶会把窗口里最早那几天的数据漏在桶外，而它们仍计入面板 total
 *   （违反「图上的数字必须能在面板里对上」这条硬要求）。
 * - 空周补 0 与小时视图同一约定：缺的周直接消失会让柱状图"跳变"。
 *
 * ## 迁移到当前 React 实现的依据
 *
 * - 趋势图选择器由旧 `#usageBox svg.chart` 改为 `#usageBox svg[role="img"]`
 *   （`web/src/components/panels/UsagePanel.tsx:749-753`）。
 * - 当前版本每个桶的数值/合计通过悬浮 tooltip（`.wb-popover`）与洞察条
 *   「窗口合计」呈现（`UsagePanel.tsx:692-736, 953-1006`），不再写原生 `<title>`；
 *   用例用 `mouseover` 悬浮各桶，读 tooltip 验证空周补 0 与同周合并。
 * - 面板「调用次数」卡在周视图写明「最近 12 周」（`UsagePanel.tsx:590-594`），
 *   旧断言「最近 84 天」对应旧实现文案。
 * - SVG aria-label 当前为通用 `用量图表` / `Usage chart`（`UsagePanel.tsx:751-753`），
 *   不再拼接「最近 N 周…合计 M」；合计与面板一致改由洞察条/面板卡/tooltip 断言，
 *   aria 仅断言存在且英文模式无中文。
 * - React 版不再暴露全局 `loadUsage()`：通过 `#trendGran` 切换触发真实取数。
 * - 切回按天：当前 `ConsoleContext.loadUsage`（`ConsoleContext.tsx:500-536`）是
 *   「先用缓存立刻恢复日视图，再后台刷新一次」——旧用例断言「0 次请求」是旧实现；
 *   这里把响应延迟 700ms，验证日视图在请求返回前就已由缓存恢复（走缓存），
 *   并记录后台刷新未阻塞渲染。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { accountsFixture, bridgeFixture, checkinFixture, consoleFixture, credentialsFixture, diagnoseFixture, dshFixture, quotaFixture, requestsFixture } from './fixtures.mjs';

const PORT = 8834;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

/*
 * 日期一律**相对今天**构造 —— 「按周」分桶天然依赖今天是星期几，
 * 写死日期会让用例在某些工作日红、某些绿。
 */
const now = new Date();
const ymd = (d) => d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
const at = (y, m, d) => new Date(y, m, d);
const dow = (now.getDay() + 6) % 7;                       // 周一 = 0
const thisMonday = at(now.getFullYear(), now.getMonth(), now.getDate() - dow);
const mondayAgo = (weeks) => at(thisMonday.getFullYear(), thisMonday.getMonth(), thisMonday.getDate() - weeks * 7);
const plusDays = (d, n) => at(d.getFullYear(), d.getMonth(), d.getDate() + n);
const wk2 = ymd(mondayAgo(2));       // 两周前的周一
const wk1 = ymd(mondayAgo(1));       // 上周一（这一周故意没有数据 → 验「空周补 0」）
const wk0 = ymd(mondayAgo(0));       // 本周一
const today = ymd(now);
const d1 = ymd(plusDays(mondayAgo(2), 0));
const d2 = ymd(plusDays(mondayAgo(2), 3));

/**
 * 已知输入：两周前 2 次（分两天）、上周 0 次、本周 4 次 → 合计 6 次 / 0.6 积分。
 * 期望周桶：wk2=2、wk1=0（补的）、wk0=4。
 */
const WEEK_USAGE = {
  ok: true,
  windowDays: 84,
  total: { calls: 6, promptTokens: 600, completionTokens: 120, ms: 600, credit: 0.6, creditCalls: 6, failed: 0 },
  models: [
    { model: 'alpha', calls: 5, promptTokens: 500, completionTokens: 100, ms: 500, credit: 0.5, creditCalls: 5 },
    { model: 'beta', calls: 1, promptTokens: 100, completionTokens: 20, ms: 100, credit: 0.1, creditCalls: 1 },
  ],
  days: [
    { day: d1, calls: 1, promptTokens: 100, completionTokens: 20, credit: 0.1, creditCalls: 1, byModel: [{ model: 'alpha', calls: 1, promptTokens: 100, completionTokens: 20, credit: 0.1, creditCalls: 1 }] },
    { day: d2, calls: 1, promptTokens: 100, completionTokens: 20, credit: 0.1, creditCalls: 1, byModel: [{ model: 'beta', calls: 1, promptTokens: 100, completionTokens: 20, credit: 0.1, creditCalls: 1 }] },
    { day: today, calls: 4, promptTokens: 400, completionTokens: 80, credit: 0.4, creditCalls: 4, byModel: [{ model: 'alpha', calls: 4, promptTokens: 400, completionTokens: 80, credit: 0.4, creditCalls: 4 }] },
  ],
  failures: [],
};

/** 按天视图用的 3 天（切回按天时应恢复成 3 根柱） */
const DAY_USAGE = {
  ok: true,
  windowDays: 7,
  total: { calls: 6, promptTokens: 600, completionTokens: 120, ms: 600, credit: 0.6, creditCalls: 6, failed: 0 },
  models: WEEK_USAGE.models,
  days: WEEK_USAGE.days,
  failures: [],
};

/** 只有本周有数据 → 周桶只有 1 个 → 应给「只有 1 个时间点」的文案而不是空白 */
const SINGLE_WEEK = {
  ...WEEK_USAGE,
  total: { calls: 4, promptTokens: 400, completionTokens: 80, ms: 400, credit: 0.4, creditCalls: 4, failed: 0 },
  models: [WEEK_USAGE.models[0]],
  days: [WEEK_USAGE.days[2]],
};

const FIX = { dayUsage: DAY_USAGE, weekUsage: WEEK_USAGE, hourUsage: WEEK_USAGE };

const USAGE_ROUTE_BODY = `(url) => {
  window.__REQ.push(url);
  if (url.indexOf('hours=1') >= 0) return { usage: window.__FIX.hourUsage };
  if (url.indexOf('days=84') >= 0) return { usage: window.__FIX.weekUsage };
  return { usage: window.__FIX.dayUsage };
}`;

const routes = {
  '/api/models': { body: { models: [] } },
  '/api/overview': {
    body: {
      bridge: { ...bridgeFixture(), running: true, ok: true, host: '127.0.0.1', port: 8790, endpoint: 'http://127.0.0.1:8790/v1', pid: 1, startedAt: new Date(now.getTime() - 1000).toISOString(), uptimeMs: 1000, catalogSize: 0, catalogAt: new Date(now.getTime() - 60000).toISOString() },
      credentials: { ...credentialsFixture(), active: { account: 'a', userId: 'a', remainingMs: 40 * 86400000, expiresAt: now.getTime() + 40 * 86400000 }, error: '' },
      quota: { ...quotaFixture(), total: 10, packages: [] },
      dsh: { ...dshFixture(), routeLive: true, hasBridgeKey: true, bundlesOk: true, bundles: [], registeredModels: [] },
      console: { ...consoleFixture(), version: '1.0.0', node: 'v22' },
    },
  },
  '/api/probe-results': { body: { updatedAt: null, results: {}, lastRun: null } },
  '/api/diagnose': { body: diagnoseFixture({ items: [] }) },
  '/api/requests': { body: requestsFixture({ requests: [] }) },
  '/api/accounts': { body: accountsFixture({ accounts: [] }) },
  '/api/checkin': { body: checkinFixture() },
  '/api/bridge/log': { body: { lines: [] } },
  /*
   * 函数体在页面里执行（**不能引用 Node 侧闭包**，共享状态挂 window.__FIX / __REQ）。
   * 顺手把请求 URL 记下来 —— 「按周要取 84 天」这条只能从请求上验。
   * （这段是模板字符串，注释里**不能带反引号**，会提前闭合。）
   */
  '/api/usage': { body: (url) => {
    window.__REQ.push(url);
    if (url.indexOf('hours=1') >= 0) return { usage: window.__FIX.hourUsage };
    if (url.indexOf('days=84') >= 0) return { usage: window.__FIX.weekUsage };
    return { usage: window.__FIX.dayUsage };
  } },
};

const INJECT = `(() => { window.__FIX = ${JSON.stringify(FIX)}; window.__REQ = []; })();`;

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, routes, { inject: INJECT });
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

const setGran = (g) => q(cdp, `(() => { const s = document.querySelector('#trendGran'); s.value = ${JSON.stringify(g)}; s.dispatchEvent(new Event('change')); return true; })()`);
const setMetric = (m) => q(cdp, `(() => { const s = document.querySelector('#trendMetric'); s.value = ${JSON.stringify(m)}; s.dispatchEvent(new Event('change')); return true; })()`);
const setKind = (k) => q(cdp, `(() => { const s = document.querySelector('#trendKind'); s.value = ${JSON.stringify(k)}; s.dispatchEvent(new Event('change')); return true; })()`);
const xLabels = () => q(cdp, `[...document.querySelectorAll('#usageBox svg[role="img"] text')].filter(t => t.getAttribute('text-anchor') === 'middle').map(t => t.textContent)`);
const aria = () => q(cdp, `(document.querySelector('#usageBox svg[role="img"]')||{getAttribute:()=>''}).getAttribute('aria-label')`);
const resetReq = () => q(cdp, `(window.__REQ.length = 0, true)`);
const reqs = () => q(cdp, `window.__REQ.slice()`);
const chartBoxText = () => q(cdp, `(() => { const s = document.querySelector('#usageBox svg[role="img"]'); const b = s && s.closest('.wb-inset'); return b ? b.innerText.replace(/\\s+/g, ' ').trim() : ''; })()`);
const chartLegend = () => q(cdp, `(() => {
  const s = document.querySelector('#usageBox svg[role="img"]');
  if (!s) return [];
  const box = s.closest('.wb-inset');
  return [...box.querySelectorAll('span')]
    .filter((e) => e.children.length === 0 && !e.closest('svg'))
    .map((e) => e.textContent.trim())
    .filter((x) => x && !/^[(（]/.test(x));
})()`);
const barsCount = () => q(cdp, `(() => { const s = document.querySelector('#usageBox svg[role="img"]'); return s ? [...s.querySelectorAll('rect')].filter(r => r.getAttribute('fill') !== 'transparent').length : 0; })()`);
const tileText = (label) => q(cdp, `(() => {
  const el = [...document.querySelectorAll('#usageBox .wb-inset')].find((x) => x.children[0] && x.children[0].textContent.trim() === ${JSON.stringify(label)});
  return el ? el.innerText.replace(/\\s+/g, ' ').trim() : '';
})()`);
const hoverBucket = async (idx) => {
  await q(cdp, `(() => {
    const s = document.querySelector('#usageBox svg[role="img"]');
    if (!s) return false;
    const hit = [...s.querySelectorAll('rect')].filter((r) => r.getAttribute('fill') === 'transparent');
    if (!hit[${idx}]) return false;
    hit[${idx}].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    return true;
  })()`);
  await sleep(250);
  return q(cdp, `(document.querySelector('#usageBox .wb-popover')||{}).innerText || ''`);
};

try {
  await waitFor(cdp, `!!document.querySelector('#usageBox svg[role="img"]')`, 10000, '趋势图渲染');
  await sleep(300);

  // ── 1. 粒度选项存在 ─────────────────────────────────────────────────
  {
    const opt = await q(cdp, `(() => { const o = document.querySelector('#trendGran option[value="week"]'); return o ? o.textContent : ''; })()`);
    if (/周/.test(opt)) pass(`粒度下拉有「按周」选项：「${opt}」`);
    else fail(`#trendGran 里没有 value="week" 的选项（当前拿到「${opt}」）`);
  }

  // ── 2. 切「按周」→ 取 84 天窗口 ──────────────────────────────────────
  {
    await resetReq();
    await setGran('week');
    await sleep(500);
    const r = await reqs();
    if (r.length === 1 && r[0].indexOf('days=84') >= 0) pass(`切「按周」发起 1 次 /api/usage 且窗口为 84 天：${r[0]}`);
    else fail(`切「按周」的请求不对：${JSON.stringify(r)}`);
  }

  // ── 3. 自然周分桶（周一起算）：3 个桶、标签为「MM-DD 周」──────────────
  {
    await waitFor(cdp, `document.querySelectorAll('#usageBox svg[role="img"] text[text-anchor="middle"]').length === 3`, 6000, '按周 3 桶标签');
    const labels = await xLabels();
    const want = [wk2.slice(5) + ' 周', wk1.slice(5) + ' 周', wk0.slice(5) + ' 周'];
    if (labels.length === 3 && want.every((w) => labels.indexOf(w) >= 0)) {
      pass(`按周视图 3 个桶、x 轴为周一的「MM-DD 周」：${labels.join(' / ')}`);
    } else {
      fail(`按周 x 轴异常：期望 ${JSON.stringify(want)}，实际 ${JSON.stringify(labels)}`);
    }
  }

  // ── 4. 空周补 0 + 同周多天合并 ────────────────────────────────────────
  {
    // 当前版每桶用悬浮 tooltip 展示该周数值（tooltip 内为「调用次数\n2」）
    const first = await hoverBucket(0);
    const mid = await hoverBucket(1);
    if (mid.includes(wk1.slice(5) + ' 周') && /调用次数\s*0(?!\d)/.test(mid)) pass(`上周没数据 → 桶仍在且记 0：${mid.replace(/\s+/g, ' ')}`);
    else fail(`空周补 0 失败：${JSON.stringify(mid)}`);
    if (first.includes(wk2.slice(5) + ' 周') && /调用次数\s*2(?!\d)/.test(first)) pass(`同一周的两天合并成一个桶：${first.replace(/\s+/g, ' ')}`);
    else fail(`同周合并失败：${JSON.stringify(first)}`);
  }

  // ── 5. 合计与面板一致（图上数字必须能在面板里对上）────────────────────
  {
    const a = await aria();
    if (a) pass(`图表 aria-label 存在：${a}`);
    else fail('图表缺少 aria-label');
    const box = await chartBoxText();
    const callsTile = await tileText('调用次数');
    if (/窗口合计 6(?!\d)/.test(box) && /调用次数\s*6(?!\d)/.test(callsTile)) {
      pass(`按周合计与面板一致：洞察条「窗口合计 6」/ 面板「${callsTile}」`);
    } else {
      fail(`按周合计与面板不一致：box「${box.slice(0, 100)}」tile「${callsTile}」`);
    }
    if (/最近 12 周/.test(callsTile)) pass('面板卡片口径为 12 周窗口（与 days=84 请求一致）');
    else fail(`面板卡片窗口异常：「${callsTile}」`);
  }

  // ── 6. 积分指标在周视图同样对得上（周合计 == 面板 0.6）────────────────
  {
    await setMetric('credit');
    await sleep(350);
    const box = await chartBoxText();
    const creditTile = await tileText('消耗积分');
    if (/窗口合计 0\.6(?!\d)/.test(box) && /0\.6/.test(creditTile)) pass(`周视图积分合计 0.6，与面板一致：${creditTile}`);
    else fail(`周视图积分对不上：box「${box.slice(0, 100)}」tile「${creditTile}」`);
  }

  // ── 7. 按模型堆叠在周视图可用（byModel 逐周合并）──────────────────────
  {
    await setKind('bymodel');
    await sleep(350);
    const legend = await chartLegend();
    const bars = await barsCount();
    if (legend.includes('alpha') && legend.includes('beta') && bars > 0) pass(`按模型堆叠：图例含 alpha / beta（${bars} 段柱）`);
    else fail(`按模型堆叠异常：legend「${legend.join(' / ')}」bars=${bars}`);
    await setKind('auto');
    await setMetric('calls');
    await sleep(300);
  }

  // ── 8. 切回按天：先用缓存恢复日桶（不等待后台刷新）──────────────────
  {
    /*
     * 把 /api/usage 响应延迟 700ms：若切回按天依赖网络，700ms 内只会看到周视图或空白；
     * 当前实现会立刻用 usageCacheRef.day 恢复 3 根日柱（ConsoleContext.tsx:500-506），
     * 再后台刷新一次。
     */
    await q(cdp, `window.__setRoute('/api/usage', { delay: 700, body: ${USAGE_ROUTE_BODY} })`);
    await resetReq();
    await setGran('day');
    await sleep(180);
    const labelsEarly = await xLabels();
    // 延迟期内先把「已被缓存恢复」的日柱读下来，再等后台刷新请求真正返回
    await waitFor(cdp, `window.__REQ.length >= 1`, 4000, '后台按天刷新请求');
    const r = await reqs();
    await sleep(900);
    const labelsAfter = await xLabels();
    await q(cdp, `window.__setRoute('/api/usage', { body: ${USAGE_ROUTE_BODY} })`);
    if (r.length === 1 && r[0].indexOf('days=84') < 0) pass('切回按天触发一次按天后台刷新（缓存优先 + 后台更新）');
    else fail(`切回按天的请求异常：${JSON.stringify(r)}`);
    if (labelsEarly.length === 3 && labelsEarly.every((l) => /^\d{2}-\d{2}$/.test(l))) {
      pass(`切回按天在请求返回前即用缓存恢复 3 根日柱：${labelsEarly.join(' / ')}`);
    } else {
      fail(`切回按天未立刻用缓存恢复：${JSON.stringify(labelsEarly)}`);
    }
    if (labelsAfter.length === 3 && labelsAfter.every((l) => /^\d{2}-\d{2}$/.test(l))) {
      pass(`按天视图刷新后保持（3 根柱，标签无「周」后缀）：${labelsAfter.join(' / ')}`);
    } else {
      fail(`按天视图异常：${JSON.stringify(labelsAfter)}`);
    }
  }

  // ── 9. 单周数据 → 给文案，不是空白 ───────────────────────────────────
  {
    await q(cdp, `(window.__FIX.weekUsage = ${JSON.stringify(SINGLE_WEEK)}, true)`);
    // 切到周视图触发真实取数（当前没有全局 loadUsage）
    await setGran('week');
    await waitFor(cdp, `!document.querySelector('#usageBox svg[role="img"]') && /只有 1 个时间点/.test((document.querySelector('#usageBox')||{}).textContent || '')`, 8000, '单周提示');
    const hasSvg = await q(cdp, `!!document.querySelector('#usageBox svg[role="img"]')`);
    const text = await q(cdp, `(document.querySelector('#usageBox')||{}).textContent || ''`);
    if (!hasSvg && /只有 1 个时间点/.test(text)) pass('只有 1 个周桶 → 给文案而不是空白');
    else fail(`单桶文案异常：hasSvg=${hasSvg} text「${text.slice(0, 60)}」`);
  }

  // ── 10. 英文模式不留中文（新文案都必须进词条表）──────────────────────
  {
    await q(cdp, `document.getElementById('langToggle').click()`);
    await waitFor(cdp, `(document.querySelector('#trendGran option[value="week"]')||{}).textContent === 'Weekly'`, 5000, '英文粒度选项');
    const opt = await q(cdp, `(document.querySelector('#trendGran option[value="week"]')||{}).textContent || ''`);
    const text = await q(cdp, `document.querySelector('#usageBox').textContent`);
    const cjk = /[\u4e00-\u9fff]/;
    if (opt === 'Weekly') pass(`英文模式下「按周」选项已翻译：「${opt}」`);
    else fail(`英文模式下「按周」应为 Weekly，实际「${opt}」`);
    // 单桶文案此刻仍在屏上（夹具没换）——它也必须翻译过
    if (/Only one data point/.test(text) && !cjk.test(text)) pass('英文模式下单桶提示已翻译且无中文残留');
    else fail(`英文模式提示异常：「${text.slice(0, 80)}」`);
    await q(cdp, `document.getElementById('langToggle').click()`); // 还原
    await sleep(300);
  }

  // ── 11. 英文模式 aria 规则（周）也兜住 ───────────────────────────────
  {
    await q(cdp, `(window.__FIX.weekUsage = ${JSON.stringify(WEEK_USAGE)}, true)`);
    // 当前没有全局 loadUsage：切回按天再切回周触发重新取数
    await setGran('day');
    await sleep(250);
    await setGran('week');
    await waitFor(cdp, `!!document.querySelector('#usageBox svg[role="img"]')`, 8000, '恢复周视图');
    await sleep(250);
    await q(cdp, `document.getElementById('langToggle').click()`);
    await waitFor(cdp, `(document.querySelector('#usageBox svg[role="img"]')||{getAttribute:()=>''}).getAttribute('aria-label') === 'Usage chart'`, 5000, '英文 aria');
    const a = await aria();
    const box = await chartBoxText();
    if (/^Usage chart$/.test(a) && !/[\u4e00-\u9fff]/.test(a)) pass(`英文模式 aria-label 已翻译：${a}`);
    else fail(`英文 aria 异常：「${a}」`);
    if (/Window total 6(?!\d)/.test(box)) pass(`英文模式洞察条合计正确：${box.slice(box.indexOf('Window total'), box.indexOf('Window total') + 20)}`);
    else fail(`英文模式合计异常：「${box.slice(0, 120)}」`);
    await q(cdp, `document.getElementById('langToggle').click()`);
    await sleep(250);
  }
} catch (err) {
  fail(`异常中断：${err.message}`);
} finally {
  cleanup();
}

console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
