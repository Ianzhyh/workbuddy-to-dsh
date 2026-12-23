/**
 * R10 积分与用量图表 验收（Task 28–30）。
 *
 *   node tools/dev/test-r10-charts.mjs
 *
 * 覆盖：三种指标形态、粒度联动、口径与面板一致、空态不画轴、排行「未回报」分区、
 * SVG 规范（自适应 / 网格 / 抽稀 / tooltip / aria）、异常态清图、无新依赖。
 *
 * ## 迁移到当前 React 实现的依据
 *
 * 旧手写 SVG 的 `.chart` / `<polyline>` / 每点 `<title>` / `.chart-legend` /
 * `.rank-row` / `.cards` / `loadUsage()` / `setReqModelFilter()` 在 React 版
 * （`web/src/components/panels/UsagePanel.tsx`）已换成另一套实现：
 * - 趋势图是 `#usageBox svg[role="img"]`（viewBox + w-full，CSS 自适应，无 preserveAspectRatio）；
 *   折线用 `<path fill="none">` + `stroke-dasharray` 画累计虚线（第 863–909 行）；
 *   柱状为 `rect[fill!="transparent"]`，透明 rect 是命中区/悬浮热区（第 828–861、936–950 行）。
 * - tooltip 改为悬浮时显示 `.wb-popover`（含指标值与该桶模型拆解，第 953–1006 行），
 *   不再为每个点写原生 `<title>`；这里用 `mouseover` 逐个桶验证 tooltip 内容。
 * - 图例与洞察条在图表容器内（第 692–736 行），两序列时显示系列名（输入/输出、积分/累计）。
 * - y 轴当前按 [0, 0.33, 0.66, 1] 画 4 条网格线与 4 个刻度（第 765–791 行）；旧版是 5 条，
 *   这里按当前规格断言 4/4。
 * - SVG aria-label 当前为通用 `用量图表`/`Usage chart`（第 751–753 行），不再拼接合计/未回报；
 *   合计一致性改由图表洞察条「窗口合计」、指标卡与悬浮 tooltip（累计末端）验证，
 *   「未回报」由「消耗积分」卡（已回报 4/6）和排行独立「未回报扣分」区验证（第 634–649、1235–1242 行）。
 * - 积分排行行是 `button[title*="点击筛选"]`（第 1193–1223 行），右侧显示「值（占比%）」；
 *   `creditCalls=0` 的模型单列在「未回报扣分：…」而不混进排行（第 1235–1242 行）。
 * - 不再暴露 `loadUsage()` / `setReqModelFilter()`：用 `#usageDays` / `#refreshBtn` 触发真实取数，
 *   用筛选芯片上的清除按钮清掉筛选（`RequestsPanel.tsx:215-226`）。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { accountsFixture, bridgeFixture, checkinFixture, consoleFixture, credentialsFixture, diagnoseFixture, dshFixture, quotaFixture, requestsFixture } from './fixtures.mjs';

const PORT = 8782;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const now = Date.now();
const CATALOG = ['alpha', 'beta'].map((id) => ({
  id, name: id.toUpperCase(), context_window: 128000, max_output_tokens: 8192, credits: 0.11,
}));

/** 已知输入：3 天积分 0.10 / 0.20 / 0.30 → 合计 0.60，累计折线末端也是 0.60 */
const USAGE_3D = {
  windowDays: 7,
  total: { calls: 6, promptTokens: 3000, completionTokens: 900, ms: 600, credit: 0.6, creditCalls: 4, failed: 1 },
  models: [
    { model: 'alpha', calls: 3, promptTokens: 2000, completionTokens: 600, ms: 300, credit: 0.45, creditCalls: 2 },
    { model: 'beta', calls: 2, promptTokens: 900, completionTokens: 300, ms: 200, credit: 0.15, creditCalls: 2 },
    { model: 'gamma', calls: 1, promptTokens: 100, completionTokens: 0, ms: 100, credit: 0, creditCalls: 0 },
  ],
  days: [
    { day: '2026-10-02', calls: 1, promptTokens: 500, completionTokens: 100, credit: 0.1, creditCalls: 1 },
    { day: '2026-10-03', calls: 2, promptTokens: 1000, completionTokens: 300, credit: 0.2, creditCalls: 2 },
    { day: '2026-10-04', calls: 3, promptTokens: 1500, completionTokens: 500, credit: 0.3, creditCalls: 1 },
  ],
  hours: Array.from({ length: 24 }, (_, i) => ({
    key: `2026-10-04 ${String(i).padStart(2, '0')}`,
    calls: i === 9 ? 2 : 0,
    promptTokens: i === 9 ? 200 : 0,
    completionTokens: i === 9 ? 50 : 0,
    credit: i === 9 ? 0.05 : 0,
    creditCalls: i === 9 ? 1 : 0,
  })),
  failures: [],
};

/** 30 天：验证 x 轴抽稀 */
const USAGE_30D = {
  windowDays: 30,
  total: { calls: 30, promptTokens: 3000, completionTokens: 900, ms: 600, credit: 0.6, creditCalls: 30, failed: 0 },
  models: [{ model: 'alpha', calls: 30, promptTokens: 3000, completionTokens: 900, ms: 600, credit: 0.6, creditCalls: 30 }],
  days: Array.from({ length: 30 }, (_, i) => ({
    day: `2026-09-${String(i + 1).padStart(2, '0')}`,
    calls: 1, promptTokens: 100, completionTokens: 30, credit: 0.02, creditCalls: 1,
  })),
  failures: [],
};

/** 空态：有失败记录（所以面板不判「暂无数据」）但桶里全 0 */
const USAGE_EMPTY = {
  windowDays: 7,
  total: { calls: 0, promptTokens: 0, completionTokens: 0, ms: 0, credit: 0, creditCalls: 0, failed: 2 },
  models: [],
  days: [
    { day: '2026-10-03', calls: 0, promptTokens: 0, completionTokens: 0, credit: 0, creditCalls: 0 },
    { day: '2026-10-04', calls: 0, promptTokens: 0, completionTokens: 0, credit: 0, creditCalls: 0 },
  ],
  failures: [],
};

const FIX = { usage: USAGE_3D, usage30: USAGE_30D, hourUsage: USAGE_3D };

const routes = {
  '/api/models': { body: { models: CATALOG } },
  '/api/overview': {
    body: {
      bridge: { ...bridgeFixture(), running: true, ok: true, host: '127.0.0.1', port: 8790, endpoint: 'http://127.0.0.1:8790/v1', pid: 1, startedAt: new Date(now - 1000).toISOString(), uptimeMs: 1000, catalogSize: 2, catalogAt: new Date(now - 60000).toISOString() },
      credentials: { ...credentialsFixture(), active: { account: 'a', userId: 'a', remainingMs: 40 * 86400000, expiresAt: now + 40 * 86400000 }, error: '' },
      quota: { ...quotaFixture(), total: 10, packages: [] },
      dsh: { ...dshFixture(), routeLive: true, hasBridgeKey: true, bundlesOk: true, bundles: [], registeredModels: ['alpha'] },
      console: { ...consoleFixture(), version: '1.0.0', node: 'v22' },
    },
  },
  '/api/probe-results': { body: { updatedAt: null, results: {}, lastRun: null } },
  '/api/diagnose': { body: diagnoseFixture({ items: [] }) },
  // 函数体在页面里执行：夹具必须挂 window.__FIX，不能引用 Node 侧常量
  '/api/usage': {
    body: (url) => {
      if (url.includes('hours=1')) return { usage: window.__FIX.hourUsage };
      if (url.includes('days=30')) return { usage: window.__FIX.usage30 };
      return { usage: window.__FIX.usage };
    },
  },
  '/api/requests': { body: requestsFixture({ requests: [] }) },
  '/api/accounts': { body: accountsFixture({ accounts: [] }) },
  '/api/checkin': { body: checkinFixture() },
  '/api/bridge/log': { body: { lines: [] } },
};

const INJECT = `(() => { window.__FIX = ${JSON.stringify(FIX)}; })();`;

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, routes, { inject: INJECT });
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

const svgInfo = () => q(cdp, `(function(){
  const s = document.querySelector('#usageBox svg[role="img"]');
  if (!s) return null;
  const r = s.getBoundingClientRect();
  const pr = s.parentElement.getBoundingClientRect();
  const rects = [...s.querySelectorAll('rect')];
  const paths = [...s.querySelectorAll('path')];
  return {
    viewBox: s.getAttribute('viewBox'),
    par: s.getAttribute('preserveAspectRatio'),
    widthRatio: pr.width > 0 ? r.width / pr.width : 0,
    role: s.getAttribute('role'),
    aria: s.getAttribute('aria-label'),
    bars: rects.filter((x) => x.getAttribute('fill') !== 'transparent').length,
    hitTargets: rects.filter((x) => x.getAttribute('fill') === 'transparent').length,
    linePaths: paths.filter((p) => p.getAttribute('fill') === 'none').length,
    dashedPaths: paths.filter((p) => p.hasAttribute('stroke-dasharray')).length,
    circles: s.querySelectorAll('circle').length,
    grid: [...s.querySelectorAll('line')].filter((l) => l.getAttribute('stroke') === 'var(--border)').length,
    yTicks: [...s.querySelectorAll('text')].filter((t) => t.getAttribute('text-anchor') === 'end').length,
    xTicks: [...s.querySelectorAll('text')].filter((t) => t.getAttribute('text-anchor') === 'middle').length,
    titles: s.querySelectorAll('title').length,
  };
})()`);
const setMetric = (m) => q(cdp, `(() => { const s = document.querySelector('#trendMetric'); s.value = ${JSON.stringify(m)}; s.dispatchEvent(new Event('change')); return true; })()`);
const setGran = (g) => q(cdp, `(() => { const s = document.querySelector('#trendGran'); s.value = ${JSON.stringify(g)}; s.dispatchEvent(new Event('change')); return true; })()`);
const setDays = (d) => q(cdp, `(() => { const s = document.querySelector('#usageDays'); s.value = ${JSON.stringify(String(d))}; s.dispatchEvent(new Event('change')); return true; })()`);
const xLabels = () => q(cdp, `[...document.querySelectorAll('#usageBox svg[role="img"] text')].filter(t => t.getAttribute('text-anchor') === 'middle').map(t => t.textContent)`);
const chartLegend = () => q(cdp, `(() => {
  const s = document.querySelector('#usageBox svg[role="img"]');
  if (!s) return [];
  const box = s.closest('.wb-inset');
  return [...box.querySelectorAll('span')]
    .filter((e) => e.children.length === 0 && !e.closest('svg'))
    .map((e) => e.textContent.trim())
    .filter((x) => x && !/^[(（]/.test(x));
})()`);
const chartBoxText = () => q(cdp, `(() => { const s = document.querySelector('#usageBox svg[role="img"]'); const b = s && s.closest('.wb-inset'); return b ? b.innerText.replace(/\\s+/g, ' ').trim() : ''; })()`);
const hoverBucket = async (idx) => {
  await q(cdp, `(() => {
    const s = document.querySelector('#usageBox svg[role="img"]');
    if (!s) return false;
    const hit = [...s.querySelectorAll('rect')].filter((r) => r.getAttribute('fill') === 'transparent');
    if (!hit[${idx}]) return false;
    hit[${idx}].dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    return true;
  })()`);
  await sleep(220);
  return q(cdp, `(document.querySelector('#usageBox .wb-popover')||{}).innerText || ''`);
};
const tileText = (label) => q(cdp, `(() => {
  const el = [...document.querySelectorAll('#usageBox .wb-inset')].find((x) => x.children[0] && x.children[0].textContent.trim() === ${JSON.stringify(label)});
  return el ? el.innerText.replace(/\\s+/g, ' ').trim() : '';
})()`);
const rankingRows = () => q(cdp, `[...document.querySelectorAll('#usageBox button[title*="点击筛选"]')].map((b) => {
  const lines = b.innerText.split(/\\n+/).map((s) => s.trim()).filter(Boolean);
  return { name: lines[1] || '', val: lines[2] || '' };
})`);
const unreportedText = () => q(cdp, `(() => {
  const el = [...document.querySelectorAll('#usageBox *')].find((e) => e.children.length === 0 && /^未回报扣分：/.test(e.textContent || ''));
  return el ? el.textContent : '';
})()`);

try {
  await waitFor(cdp, `!!document.querySelector('#usageBox svg[role="img"]')`, 10000, '趋势图渲染');
  await sleep(300);

  // ── R10.1-1 三种指标形态 ────────────────────────────────────────────
  {
    let info = await svgInfo();
    if (info.bars > 0 && info.linePaths === 0) pass(`R10.1-1「调用次数」= 柱状（${info.bars} 段柱）`);
    else fail(`R10.1-1 调用次数形态异常：bars=${info.bars} linePaths=${info.linePaths}`);

    await setMetric('tokens');
    await sleep(350);
    info = await svgInfo();
    if (info.bars > 0 && info.linePaths === 0) pass(`R10.1-1「tokens」= 堆叠柱（${info.bars} 段 rect）`);
    else fail(`R10.1-1 tokens 形态异常：bars=${info.bars} linePaths=${info.linePaths}`);
    const legend = await chartLegend();
    if (legend.includes('输入') && legend.includes('输出')) pass(`R10.1-1 tokens 图例区分输入/输出：${legend.join(' / ')}`);
    else fail(`R10.1-1 tokens 图例异常：「${legend.join(' / ')}」`);

    await setMetric('credit');
    await sleep(350);
    info = await svgInfo();
    if (info.linePaths === 2 && info.dashedPaths === 1 && info.bars === 0) {
      pass('R10.1-1「积分」= 折线 + 累计虚线（2 条折线 path，其中 1 条虚线）');
    } else {
      fail(`R10.1-1 积分形态异常：linePaths=${info.linePaths} dashed=${info.dashedPaths} bars=${info.bars}`);
    }
    const cl = await chartLegend();
    if (cl.includes('积分') && cl.includes('累计')) pass(`R10.1-1 积分图例含「累计」：${cl.join(' / ')}`);
    else fail(`R10.1-1 积分图例异常：「${cl.join(' / ')}」`);
  }

  // ── R10.1-2 口径与面板一致 ──────────────────────────────────────────
  {
    // 累计末端 = 0.10+0.20+0.30 = 0.60，与面板「消耗积分」一致
    const box = await chartBoxText();
    if (/窗口合计 0\.6/.test(box)) pass(`R10.1-2 图表洞察条窗口合计与面板口径一致：${box.slice(box.indexOf('窗口合计'), box.indexOf('窗口合计') + 20)}`);
    else fail(`R10.1-2 洞察条窗口合计异常：「${box.slice(0, 120)}」`);

    const tip = await hoverBucket(2);
    if (/累计\s*0\.6/.test(tip)) pass(`R10.1-2 累计折线末端为 0.6：${tip.replace(/\s+/g, ' ')}`);
    else fail(`R10.1-2 末桶 tooltip 累计异常：「${tip}」`);

    const panelCredit = await tileText('消耗积分');
    if (/0\.6/.test(panelCredit)) pass('R10.1-2 面板「消耗积分」卡片也是 0.6（两处对得上）');
    else fail(`R10.1-2 面板积分卡片异常：「${panelCredit}」`);
  }

  // ── R10.1-3 未回报扣分如实标注（失败/未回报不计入占比）──────────────
  {
    // total.calls=6，creditCalls=4 → 2 次未回报；卡片写明「已回报 4/6」
    const panelCredit = await tileText('消耗积分');
    if (/已回报 4\/6/.test(panelCredit) && /失败 1/.test(panelCredit)) {
      pass(`R10.1-3 「消耗积分」卡如实标注已回报 4/6 与失败 1：${panelCredit}`);
    } else {
      fail(`R10.1-3 未如实标注未回报/失败：「${panelCredit}」`);
    }
    const noCredit = await unreportedText();
    const rows = await rankingRows();
    if (/未回报扣分：gamma/.test(noCredit) && rows.every((r) => r.name !== 'gamma')) {
      pass(`R10.1-3 creditCalls=0 的模型单列「未回报」区，不混进占比：${noCredit}`);
    } else {
      fail(`R10.1-3「未回报」区异常：「${noCredit}」，排行=${JSON.stringify(rows)}`);
    }
  }

  // ── R10.2-1 积分排行与「未回报」分区 ────────────────────────────────
  {
    const rows = await rankingRows();
    if (rows.length === 2 && rows[0].name === 'alpha' && /0\.45/.test(rows[0].val) && /75%/.test(rows[0].val)) {
      pass(`R10.2-1 排行按积分降序、右侧带「值（占比）」：${rows[0].name} ${rows[0].val}`);
    } else {
      fail(`R10.2-1 排行异常：${JSON.stringify(rows)}`);
    }
    const noCredit = await unreportedText();
    if (/未回报扣分：gamma/.test(noCredit)) {
      pass(`R10.2-1 creditCalls=0 的模型单列「未回报」区：${noCredit}`);
    } else {
      fail(`R10.2-1「未回报」区异常：「${noCredit}」`);
    }
  }

  // ── R10.3-1 / R10.3-3 SVG 规范 ──────────────────────────────────────
  {
    await setMetric('calls');
    await sleep(350);
    const info = await svgInfo();
    if (info.viewBox && info.par === null && info.widthRatio > 0.97) {
      pass(`R10.3-1 SVG 宽度自适应（viewBox + 满宽渲染 ${(info.widthRatio * 100).toFixed(1)}%）`);
    } else {
      fail(`R10.3-1 SVG 自适应异常：viewBox=${info.viewBox} par=${info.par} widthRatio=${info.widthRatio}`);
    }
    if (info.role === 'img' && /图/.test(info.aria || '')) pass(`R10.3-3 容器有 role="img" 与描述性 aria-label：${info.aria}`);
    else fail(`R10.3-3 role/aria 异常：role=${info.role} aria=${info.aria}`);

    // 旧版每点写原生 <title>；当前版用悬浮 tooltip（每个桶都有透明命中区）
    const tips = [];
    for (let i = 0; i < 3; i += 1) tips.push(await hoverBucket(i));
    const allTips = tips.every((t) => /调用次数/.test(t) && /\b[123]\b/.test(t));
    if (info.hitTargets === 3 && allTips) {
      pass(`R10.3-3 每个桶都有悬浮 tooltip（3 个命中区，内容含指标与数值）`);
    } else {
      fail(`R10.3-3 tooltip 覆盖异常：hitTargets=${info.hitTargets} tips=${JSON.stringify(tips)}`);
    }
  }

  // ── R10.3-2 网格与抽稀 ──────────────────────────────────────────────
  {
    const info = await svgInfo();
    if (info.grid === 4 && info.yTicks === 4) pass('R10.3-2 y 轴 4 条网格线 + 4 个刻度（当前按 0/0.33/0.66/1 分 4 段）');
    else fail(`R10.3-2 网格异常：grid=${info.grid} yTicks=${info.yTicks}`);

    await setDays('30');
    await waitFor(cdp, `(() => { const xs = [...document.querySelectorAll('#usageBox svg[role="img"] text')].filter(t => t.getAttribute('text-anchor') === 'middle'); return xs.length >= 6 && xs.length < 30; })()`, 8000, '30 天视图 x 轴抽稀');
    const labels30 = await xLabels();
    if (labels30.length < 30 && labels30.length >= 6) pass(`R10.3-2 30 天视图 x 轴抽稀（30 个桶只画 ${labels30.length} 个标签）`);
    else fail(`R10.3-2 30 天 x 轴未抽稀：${labels30.length} 个标签`);
    await setDays('7');
    await waitFor(cdp, `document.querySelectorAll('#usageBox svg[role="img"] text[text-anchor="middle"]').length === 3`, 8000, '恢复 7 天视图');
    await sleep(200);
  }

  // ── R10.1-1 粒度联动 ────────────────────────────────────────────────
  {
    await setGran('hour');
    await waitFor(cdp, `[...document.querySelectorAll('#usageBox svg[role="img"] text')].some(t => /^\\d{2} 时$/.test(t.textContent))`, 8000, '小时视图 x 轴');
    const labels = await xLabels();
    if (labels.some((l) => /^\d{2} 时$/.test(l))) pass('R10.1-1 粒度切「最近 24 小时」后 x 轴为「HH 时」');
    else fail(`R10.1-1 小时视图 x 轴异常：${JSON.stringify(labels.slice(0, 6))}`);
    await setGran('day');
    await waitFor(cdp, `document.querySelectorAll('#usageBox svg[role="img"] text[text-anchor="middle"]').length === 3`, 8000, '切回按天');
    await sleep(200);
  }

  // ── R10.1-4 空态：不画空轴 ──────────────────────────────────────────
  {
    await q(cdp, `(window.__FIX.usage = ${JSON.stringify(USAGE_EMPTY)}, true)`);
    await setDays('1');
    await waitFor(cdp, `!document.querySelector('#usageBox svg[role="img"]') && /这段时间没有调用/.test((document.querySelector('#usageBox')||{}).textContent || '')`, 8000, '空态渲染');
    const hasSvg = await q(cdp, `!!document.querySelector('#usageBox svg[role="img"]')`);
    const text = await q(cdp, `(document.querySelector('#usageBox')||{}).textContent || ''`);
    if (!hasSvg && /这段时间没有调用/.test(text)) pass('R10.1-4 窗口内全 0 → 提示「这段时间没有调用」且**不画空轴**');
    else fail(`R10.1-4 空态异常：hasSvg=${hasSvg}`);
    await q(cdp, `(window.__FIX.usage = ${JSON.stringify(USAGE_3D)}, true)`);
    await setDays('7');
    await waitFor(cdp, `!!document.querySelector('#usageBox svg[role="img"]')`, 8000, '恢复趋势图');
  }

  // ── R10.3-4 异常态清图 ──────────────────────────────────────────────
  {
    const before = await q(cdp, `!!document.querySelector('#usageBox svg[role="img"]')`);

    // 接口失败（usage 为 null）
    await q(cdp, `(window.__FIX.usage = null, true)`);
    await setDays('1');
    await waitFor(cdp, `!document.querySelector('#usageBox svg[role="img"]') && /暂无数据|桥未运行/.test((document.querySelector('#usageBox')||{}).textContent || '')`, 8000, '异常态清图');
    const after = await q(cdp, `!!document.querySelector('#usageBox svg[role="img"]')`);
    const text = await q(cdp, `(document.querySelector('#usageBox')||{}).textContent || ''`);
    if (before && !after) pass('R10.3-4 接口失败时**清掉**上一次的图（不残留）');
    else fail(`R10.3-4 旧图残留：before=${before} after=${after}`);
    if (/暂无数据|桥未运行/.test(text)) pass(`R10.3-4 异常态有独立文案：${text.slice(0, 30)}`);
    else fail(`R10.3-4 异常态文案异常：「${text.slice(0, 40)}」`);
  }

  // ── R10.2-2 条形点击联动 ────────────────────────────────────────────
  {
    await q(cdp, `(window.__FIX.usage = ${JSON.stringify(USAGE_3D)}, true)`);
    await setDays('7');
    await waitFor(cdp, `!!document.querySelector('#usageBox svg[role="img"]')`, 8000, '恢复趋势图后联动');
    await sleep(250);
    const clicked = await q(cdp, `(() => {
      const b = [...document.querySelectorAll('#usageBox button[title*="点击筛选"]')].find((x) => x.textContent.includes('alpha'));
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!clicked) fail('R10.2-2 未找到 alpha 排行条形');
    await waitFor(cdp, `document.querySelector('#reqModelFilter').value === 'alpha' && /alpha/.test((document.querySelector('#reqFilterChip')||{}).textContent || '')`, 4000, '排行联动筛选');
    const sel = await q(cdp, `document.querySelector('#reqModelFilter').value`);
    const chip = await q(cdp, `(document.querySelector('#reqFilterChip')||{}).textContent || ''`);
    if (sel === 'alpha' && /alpha/.test(chip)) {
      pass('R10.2-2 点排行条形 → 设 reqModelFilter 并出现筛选标记（复用 R1.1 同一状态）');
    } else {
      fail(`R10.2-2 联动失败：sel=「${sel}」chip=「${chip}」`);
    }
    // 清掉筛选：点筛选芯片上的清除按钮
    const cleared = await q(cdp, `(() => { const b = document.querySelector('#reqFilterChip button'); if (!b) return false; b.click(); return true; })()`);
    if (!cleared) fail('R10.2-2 未找到筛选芯片清除按钮');
    await waitFor(cdp, `document.querySelector('#reqModelFilter').value === ''`, 3000, '清除筛选');
    await sleep(150);
  }

  // ── R10.4-1 无新依赖 ────────────────────────────────────────────────
  {
    const extScripts = await q(cdp, `[...document.querySelectorAll('script[src]')].map((s) => s.getAttribute('src') || '')`);
    // 只允许本地多桥标签栏脚本；不得出现任何外部/CDN/图表库脚本
    const allowed = (extScripts || []).filter((src) => src === '/bridge-tabs.js');
    if ((extScripts || []).length === allowed.length) {
      pass(`R10.4-1 未引入任何图表库/外部脚本（script[src] 仅本地：${allowed.join(', ') || '无'}）`);
    } else {
      fail(`R10.4-1 出现了外部脚本：${(extScripts || []).filter((s) => s !== '/bridge-tabs.js').join(', ')}`);
    }
  }
} catch (err) {
  fail(`异常中断：${err.message}`);
} finally {
  cleanup();
}

console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
