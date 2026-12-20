/**
 * 「客户端接入」面板验收。
 *
 *   node tools/dev/test-clients-panel.mjs
 *
 * 覆盖：页签可达性、三个接入值渲染、opencode / Claude Code 配置片段内容、
 * 模型选择器全量目录与配置联动、图形表单字段与逐格复制、兼容性分档、
 * 复制按钮接线与反馈、可访问性、对比度、多视口无横向溢出、一键接入摘要预览。
 *
 * 不启真控制台、不消耗上游额度：静态服务 + 无头 Chromium，`/api/*` 全打桩。
 *
 * ## React 改版后的 DOM 与规格（迁移依据）
 *
 * 控制台已重构为 React 19（`web/src/components/panels/ClientsPanel.tsx`），本文件
 * 按当前源码对齐，保留原验收意图：
 *
 * - 导航页签现为 7 个（`ConsoleShell.tsx:182-230`）；面板按 activeTab 条件渲染
 *   （`App.tsx:182-206`），不再用 `data-section` + `display:none`。
 * - 手动接入折叠区是 `#clientsBox details.manualconnect`（`ClientsPanel.tsx:846-864`），
 *   默认收起；点 summary 展开。三个接入值是卡片（126-132 行附近 872-889），
 *   代码片段是当前页签里的 `<pre>`；没有旧版 `.valuerow/.codeblock/.clientcard`。
 * - 模型选择器是 `#clientsBox .modelpick-chip` 按钮（906-956），页头显示「已选 N 个」；
 *   「全选 / 精选集」替代旧版「全选 / 清空」。
 * - 图形表单现为四列表格（1003-1039）：字段名 / 取值 / 操作 / 说明；不再有旧版
 *   `.formguide` 分组（提供商 ID / 基础 URL / API 密钥 / 各模型上下文与输出上限）。
 * - 兼容性分档现为三张卡片（1041-1070）：已实测 / 协议兼容 / 不支持（含 RAG 501 说明）；
 *   旧版桌面/网页/服务端分组指引卡与 Base URL 对照卡在 React 改版中已收敛掉。
 * - 复制按钮统一为 `CopyButton`（`ui/CopyButton.tsx:17-67`，`aria-label` = `复制 <label>`，
 *   文案就地变「已复制 / 失败」）；没有旧版 `.copybtn/.codeblock-toggle`，
 *   折叠由 `details.manualconnect` 承担。
 * - 可点击目标尺寸按当前设计 token（`styles/index.css:338-433,1206-1215`）与
 *   WCAG 2.2 AA 最小 24px 校验（旧版 32px 为旧样式常量）。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { baseRoutes, clientsFixture, connectFixture, CATALOG } from './fixtures.mjs';

const PORT = 8788;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);
const eq = (actual, expected, label) => {
  if (actual === expected) pass(`${label} = ${JSON.stringify(actual)}`);
  else fail(`${label} 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
};

/** 手工构造的已知输入：断言里直接写死期望值，不依赖真实使用数据。 */
// 桩数据来自共享夹具（tools/dev/fixtures.mjs）—— 形状由 ui-harness 自动校验。
// CLIENTS 与页面实际收到的 /api/clients 是同一份，断言直接对着它写。
const CLIENTS = clientsFixture();
/**
 * 目录里**多放一个精选集之外的模型**：用来验证「用户能把任意可用模型加进配置」。
 * 注意桩数据在 openPage 时就序列化进页面了，**事后改 routes 对象没用** ——
 * 必须在打开页面之前就准备好。
 */
const EXTRA_MODEL = { id: 'kimi-k3-9', name: 'Kimi-K3.9', context_window: 512000, max_output_tokens: 16000, credits: 0.5 };
const routes = baseRoutes({ catalog: [...CATALOG, EXTRA_MODEL] });

/** 在页面里注入的对比度测量工具（与 audit-clients-panel.mjs 同源）+ 剪贴板记录。 */
const MEASURE_HELPERS = `
window.__clip = null;
try {
  if (!navigator.clipboard) Object.defineProperty(navigator, 'clipboard', { value: {}, configurable: true });
  navigator.clipboard.writeText = (t) => { window.__clip = t; return Promise.resolve(); };
} catch (e) { /* 忽略 */ }
window.__AUDIT = {
  parseRgb(s) {
    const m = String(s).match(/rgba?\\(([^)]+)\\)/);
    if (!m) return null;
    const p = m[1].split(',').map(x => parseFloat(x.trim()));
    return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 };
  },
  lum(c) {
    const f = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
  },
  contrast(a, b) {
    const l1 = this.lum(a), l2 = this.lum(b);
    const hi = Math.max(l1, l2), lo = Math.min(l1, l2);
    return (hi + 0.05) / (lo + 0.05);
  },
  effBg(el) {
    let node = el, stack = [];
    while (node && node !== document.documentElement) {
      const bg = this.parseRgb(getComputedStyle(node).backgroundColor);
      if (bg && bg.a > 0) {
        if (bg.a >= 0.999) return { r: bg.r, g: bg.g, b: bg.b, a: 1 };
        stack.push(bg);
      }
      node = node.parentElement;
    }
    let base = { r: 255, g: 255, b: 255 };
    const htmlBg = this.parseRgb(getComputedStyle(document.documentElement).backgroundColor);
    if (htmlBg && htmlBg.a >= 0.999) base = { r: htmlBg.r, g: htmlBg.g, b: htmlBg.b };
    for (let i = stack.length - 1; i >= 0; i--) {
      const s = stack[i];
      base = {
        r: base.r * (1 - s.a) + s.r * s.a,
        g: base.g * (1 - s.a) + s.g * s.a,
        b: base.b * (1 - s.a) + s.b * s.a,
      };
    }
    return base;
  },
  ratioOf(el) {
    const cs = getComputedStyle(el);
    const fg = this.parseRgb(cs.color);
    const bg = this.effBg(el);
    if (!fg || !bg) return null;
    const f = fg.a >= 0.999 ? fg : {
      r: bg.r * (1 - fg.a) + fg.r * fg.a,
      g: bg.g * (1 - fg.a) + fg.g * fg.a,
      b: bg.b * (1 - fg.a) + fg.b * fg.a,
    };
    return { ratio: this.contrast(f, bg), size: parseFloat(cs.fontSize), weight: cs.fontWeight };
  },
};
`;

const INJECT = MEASURE_HELPERS;

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, routes, { inject: INJECT });
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

/**
 * 切到某个客户端页签。
 *
 * 「客户端接入」现在是**先选后展开**（只渲染选中的那一块），所以每一节断言之前
 * 都要先切到对应页签 —— 否则量到的是空面板，断言会成片地假失败。
 */
const CLIENT_CHIP = { opencode: 'opencode', claude: 'Claude Code', codex: 'Codex', form: '图形表单', other: '其它客户端' };
async function selectClient(id) {
  const label = JSON.stringify(CLIENT_CHIP[id]);
  await q(cdp, '(() => { const b = [...document.querySelectorAll("#clientsBox .clientpicker button")]'
    + '.find((x) => x.textContent.trim() === ' + label + '); if (b) b.click(); })()');
  await sleep(180);
}

/**
 * 展开「手动接入（复制片段）」折叠区。
 *
 * 这一整块（三个接入值 + 页签 + 配置片段 + 兼容性清单）默认折叠：
 * 点 summary 触发 React AnimatedDetails 的 onOpenChange。
 */
async function openManual() {
  await q(cdp, `(() => {
    const d = document.querySelector('#clientsBox details.manualconnect');
    if (d && !d.open) d.querySelector('summary').click();
    return true;
  })()`);
  await waitFor(
    cdp,
    `(() => { const d = document.querySelector('#clientsBox details.manualconnect'); return !!d && d.open && !!d.querySelector('.wb-collapse.open'); })()`,
    5000,
    '手动接入折叠区展开',
  ).catch(() => {});
  await sleep(300);
}

/** 当前手动页签里唯一可见的配置片段 <pre>。 */
const readSnippet = () => q(cdp, `(() => {
  const pre = document.querySelector('#clientsBox details.manualconnect pre');
  return pre ? pre.textContent : '';
})()`);

/** 读取三个接入值卡片（旧版 .valuerow 在 React 版里是三张卡片）。 */
const readValues = () => q(cdp, `(() => {
  const d = document.querySelector('#clientsBox details.manualconnect');
  if (!d) return [];
  const grid = d.querySelector('.wb-collapse-inner > div > div.grid');
  if (!grid) return [];
  return [...grid.children].map((card) => ({
    label: (card.querySelector('span') || {}).textContent || '',
    value: (card.querySelector('code') || {}).textContent || '',
    hint: (card.children[2] || {}).textContent || '',
    copy: (card.querySelector('button') || { getAttribute: () => '' }).getAttribute('aria-label') || '',
    visible: card.getBoundingClientRect().height > 0,
  }));
})()`);

/** 模型选择器页头已选数文案。 */
const pickCountText = () => q(cdp, `(() => {
  const el = [...document.querySelectorAll('#clientsBox details.manualconnect span')].find((s) => s.textContent.includes('已选'));
  return el ? el.textContent.replace(/\\s+/g, ' ').trim() : '';
})()`);

// ── 1. 页签可达 ──────────────────────────────────────────────────────────
const tabCount = await q(cdp, `document.querySelectorAll('.nav-tab').length`);
// React 版主导航 7 项：全部 / 概览 / 可用模型 / 对话测试与诊断 / 客户端接入 / 对话导入 / 设置
eq(tabCount, 7, '导航页签数量');

const hasClientsTab = await q(cdp, `!!document.querySelector('.nav-tab[data-tab="clients"]')`);
if (hasClientsTab) pass('存在「客户端接入」页签'); else fail('缺少「客户端接入」页签');

await q(cdp, `document.querySelector('.nav-tab[data-tab="clients"]').click()`);
await sleep(300);

// React 版按 activeTab 条件渲染：切到 clients 后只渲染 clients 分区（不再有 display:none 的其它面板）
const vis = await q(cdp, `(() => {
  const secs = [...document.querySelectorAll('[data-section]')];
  return {
    sections: secs.map((s) => s.dataset.section),
    clientsVisible: (() => {
      const el = document.querySelector('[data-section="clients"]');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    })(),
  };
})()`);
if (vis.clientsVisible && vis.sections.length === 1 && vis.sections[0] === 'clients') {
  pass('切到页签后只显示 clients 区块');
} else {
  fail(`页签切换异常：${JSON.stringify(vis)}`);
}

// ── 2. 三个接入值 ────────────────────────────────────────────────────────
// 它们现在在「手动接入」折叠区里 —— 后面的几何断言都要求它是展开的
await openManual();
await waitFor(cdp, `(() => { const d = document.querySelector('#clientsBox details.manualconnect'); return !!d && !!d.querySelector('.wb-collapse-inner > div > div.grid code'); })()`, 8000, '三个接入值');

const vals = await readValues();
eq(vals.length, 3, '接入值行数');
eq(vals[0].value, CLIENTS.baseUrlOpenAI, 'OpenAI Base URL');
eq(vals[1].value, CLIENTS.baseUrlAnthropic, 'Anthropic Base URL');
eq(vals[2].value, CLIENTS.token, '令牌（必须来自接口，不能写死）');
if (vals.every((v) => v.visible)) pass('三个接入值默认可见'); else fail('接入值卡片不可见');
if (vals.every((v) => /^复制 /.test(v.copy))) pass('三个接入值各有可识别的复制按钮'); else fail(`复制按钮 aria-label 异常：${JSON.stringify(vals.map((v) => v.copy))}`);

// ── 3. opencode 片段 ────────────────────────────────────────────────────
await selectClient('opencode');
await sleep(200);
const opencodeCode = await readSnippet();
if (opencodeCode) {
  pass('opencode 片段存在');
  if (opencodeCode.includes('@ai-sdk/openai-compatible')) pass('opencode 片段含 @ai-sdk/openai-compatible');
  else fail('opencode 片段缺少 npm 包名');
  if (opencodeCode.includes(CLIENTS.baseUrlOpenAI)) pass('opencode 片段含真实 Base URL');
  else fail('opencode 片段未填真实 Base URL');
  if (opencodeCode.includes('glm-5.3')) pass('opencode 片段含真实模型清单');
  else fail('opencode 片段缺少模型清单');
  // limit 是「上下文 0」的根治点：自定义 provider 必须显式声明
  const firstModel = CLIENTS.modelDetails[0];
  if (opencodeCode.includes('"limit"') && opencodeCode.includes(`"context": ${firstModel.context}`) && opencodeCode.includes(`"output": ${firstModel.maxOutput}`)) {
    pass('opencode 片段含 limit（上下文 / 输出上限真实值）');
  } else fail('opencode 片段缺少 limit，客户端会显示「上下文 0」');
} else fail('缺少 opencode 片段');

// ── 3b. 模型选择器：勾什么，配置就生成什么 ──────────────────────────────
// 选择器列的是完整目录（/api/models），要等它到 —— 它与桥状态解耦、允许后到
await waitFor(cdp, `document.querySelectorAll('#clientsBox .modelpick-chip').length === ${CATALOG.length + 1}`, 8000, '完整目录').catch(() => {});
await selectClient('opencode');

const pick = await q(cdp, `(() => {
  const chips = [...document.querySelectorAll('#clientsBox .modelpick-chip')];
  const pre = document.querySelector('#clientsBox details.manualconnect pre');
  return {
    chips: chips.map((c) => ({ id: c.textContent.trim(), on: c.classList.contains('on') })),
    count: ([...document.querySelectorAll('#clientsBox details.manualconnect span')].find((s) => s.textContent.includes('已选')) || {}).textContent || '',
    blockVisible: !!pre && pre.getBoundingClientRect().height > 0,
    blockText: pre ? pre.textContent : '',
  };
})()`);
if (pick.chips.length > 0) pass(`存在模型选择器（${pick.chips.length} 个芯片）`); else fail('缺少模型选择器');
if (pick.blockVisible) pass('配置块默认**展开可见**（看不到内容却要人复制是自相矛盾的）');
else fail('配置块默认不可见 —— 用户看不到自己要复制的东西');
if (pick.chips.some((c) => c.id === 'kimi-k3-9')) pass('目录里精选集之外的模型也出现在选择器里');
else fail('选择器只列了精选集，用户加不了别的模型');
// 芯片总数必须等于**完整目录**的长度，而不是精选集 —— 这条盯的是
// 「目录后到、选择器不重渲染」那个 bug（曾表现为 30 个模型只显示 4 个）
eq(pick.chips.length, CATALOG.length + 1, `选择器列出完整目录（${CATALOG.length + 1} 个），而非精选集`);
if (pick.blockText.includes('kimi-k3-9') === false) pass('未勾选的模型不在配置里');
else fail('未勾选的模型却出现在配置里');
if (pick.count.includes('已选 4 个')) pass(`页头显示当前已选数：${pick.count.trim()}`);
else fail(`页头已选数异常：${JSON.stringify(pick.count)}`);

// 勾上目录外的模型 → 配置里应出现，且带上真实上下文
await q(cdp, `(() => {
  const c = [...document.querySelectorAll('#clientsBox .modelpick-chip')].find((x) => x.textContent.includes('kimi-k3-9'));
  if (c) c.click();
})()`);
await sleep(250);
const afterAdd = await q(cdp, `(() => {
  const pre = document.querySelector('#clientsBox details.manualconnect pre');
  return {
    has: pre ? pre.textContent.includes('kimi-k3-9') : false,
    ctx: pre ? pre.textContent.includes('512000') : false,
    maxOut: pre ? pre.textContent.includes('16000') : false,
    count: ([...document.querySelectorAll('#clientsBox details.manualconnect span')].find((s) => s.textContent.includes('已选')) || {}).textContent || '',
  };
})()`);
if (afterAdd.has) pass('勾选后该模型出现在配置片段里');
else fail('勾选后配置片段没有更新 —— 选择器没接线');
if (afterAdd.ctx && afterAdd.maxOut) pass('新加入的模型带上了真实上下文长度（512000）与输出上限（16000）');
else fail('新加入的模型缺少真实上下文/输出上限，客户端会显示「上下文 0」');
if (afterAdd.count.includes('已选 5 个')) pass(`页头已选数随勾选更新：${afterAdd.count.trim()}`);
else fail(`页头已选数未更新：${JSON.stringify(afterAdd.count)}`);

// 取消勾选 → 应从配置里消失
await q(cdp, `(() => {
  const c = [...document.querySelectorAll('#clientsBox .modelpick-chip')].find((x) => x.textContent.includes('kimi-k3-9'));
  if (c) c.click();
})()`);
await sleep(250);
const afterRemove = await q(cdp, `(() => {
  const pre = document.querySelector('#clientsBox details.manualconnect pre');
  return pre ? pre.textContent.includes('kimi-k3-9') : false;
})()`);
if (!afterRemove) pass('取消勾选后该模型从配置里消失');
else fail('取消勾选后模型仍在配置里');

// 当前实现用「全选 / 精选集」控制批量勾选（旧版「清空」已移除）：逐一点掉已选芯片相当于清空
for (let i = 0; i < 8; i += 1) {
  const clicked = await q(cdp, `(() => {
    const c = [...document.querySelectorAll('#clientsBox .modelpick-chip.on')][0];
    if (!c) return null;
    const id = c.textContent.trim();
    c.click();
    return id;
  })()`);
  if (!clicked) break;
  await sleep(90);
}
const firstId = JSON.stringify(CLIENTS.modelDetails[0].id);
const cleared = await q(cdp, `(() => {
  const pre = document.querySelector('#clientsBox details.manualconnect pre');
  return pre ? pre.textContent : '';
})()`);
if (!cleared.includes(firstId)) pass('全部取消勾选后配置里不再残留模型');
else fail('全部取消勾选没有生效');
if (cleared.includes('"models": {}')) pass('无模型时配置里生成空 models 对象'); else fail(`清空后配置结构异常：${cleared.slice(0, 120)}`);

// 「精选集」恢复 4 个，再「全选」恢复全部 5 个，供后续表单/片段用例使用
await q(cdp, `(() => {
  const d = document.querySelector('#clientsBox details.manualconnect');
  const b = [...d.querySelectorAll('button')].find((x) => x.textContent.trim() === '精选集');
  if (b) b.click();
})()`);
await sleep(250);
const curatedBack = await q(cdp, `(document.querySelectorAll('#clientsBox .modelpick-chip.on').length)`);
eq(curatedBack, CLIENTS.models.length, '「精选集」恢复精选模型数');
await q(cdp, `(() => {
  const d = document.querySelector('#clientsBox details.manualconnect');
  const b = [...d.querySelectorAll('button')].find((x) => x.textContent.trim() === '全选');
  if (b) b.click();
})()`);
await sleep(250);
const allBack = await q(cdp, `(document.querySelectorAll('#clientsBox .modelpick-chip.on').length)`);
eq(allBack, CATALOG.length + 1, '「全选」选中完整目录');
if ((await readSnippet()).includes('kimi-k3-9')) pass('全选后目录外的模型也进入配置'); else fail('全选后配置未包含目录外模型');

// ── 4. Claude Code 片段 ─────────────────────────────────────────────────
await selectClient('claude');
await sleep(200);
const cc = await readSnippet();
if (cc) {
  pass('Claude Code 片段存在');
  if (cc.includes(`"ANTHROPIC_BASE_URL": "${CLIENTS.baseUrlAnthropic}"`)) pass('Claude Code 片段含正确 ANTHROPIC_BASE_URL');
  else fail(`Claude Code 片段 ANTHROPIC_BASE_URL 不正确：${cc.slice(0, 160)}`);
  if (cc.includes(CLIENTS.token)) pass('Claude Code 片段含真实令牌');
  else fail('Claude Code 片段未用真实令牌');
  if (cc.includes(`"ANTHROPIC_MODEL": "${CLIENTS.anthropicModel}"`)) pass('Claude Code 片段含映射模型');
  else fail('Claude Code 片段缺少映射模型');
} else fail('缺少 Claude Code 片段');

// ── 5. 图形表单：逐格可复制 ─────────────────────────────────────────────
await selectClient('form');
await sleep(200);
const form = await q(cdp, `(() => {
  const table = document.querySelector('#clientsBox details.manualconnect table');
  if (!table) return null;
  return {
    headers: [...table.querySelectorAll('thead th')].map((th) => th.textContent.trim()),
    rows: [...table.querySelectorAll('tbody tr')].map((tr) => {
      const tds = [...tr.querySelectorAll('td')];
      const btn = tr.querySelector('button');
      return {
        k: (tds[0] || {}).textContent || '',
        v: (tds[1] || {}).textContent || '',
        note: (tds[3] || {}).textContent || '',
        hasBtn: !!btn,
        copyAria: btn ? (btn.getAttribute('aria-label') || '') : '',
      };
    }),
  };
})()`);
if (form && form.rows.length >= 5) pass(`图形表单字段行 ${form.rows.length} 条`);
else fail(`图形表单字段行不足：${form ? form.rows.length : '缺少表格'}`);
if (form) {
  const expectHeaders = ['字段名', '取值', '操作', '说明'];
  if (JSON.stringify(form.headers) === JSON.stringify(expectHeaders)) pass(`表单表头正确：${form.headers.join(' / ')}`);
  else fail(`表单表头异常：${JSON.stringify(form.headers)}`);
}

const frows = form ? form.rows : [];
for (const [k, want] of Object.entries({
  '提供商 ID': 'workbuddy',
  '基础 URL': CLIENTS.baseUrlOpenAI,
  'API 密钥': CLIENTS.token,
  // 这两格是关键：留空/填 0 会让客户端把上下文显示成 0
  [`${CLIENTS.modelDetails[0].id} · 上下文`]: String(CLIENTS.modelDetails[0].context),
  [`${CLIENTS.modelDetails[0].id} · 最大输出`]: String(CLIENTS.modelDetails[0].maxOutput),
})) {
  const row = frows.find((r) => r.k === k);
  if (!row) { fail(`表单缺少字段「${k}」`); continue; }
  if (row.v === want) pass(`表单字段「${k}」→ ${want}`);
  else fail(`表单字段「${k}」取值错：${JSON.stringify(row.v)}`);
}

// 每个有值的格子都必须有**独立的**复制按钮（这是本次的核心诉求）
const noBtn = frows.filter((r) => r.v && !r.hasBtn).map((r) => r.k);
if (noBtn.length === 0) pass('每个有值的字段都有独立复制按钮');
else fail(`以下字段缺复制按钮：${JSON.stringify(noBtn)}`);
const badCopyLabel = frows.filter((r) => !/^复制 /.test(r.copyAria)).map((r) => r.k);
if (badCopyLabel.length === 0) pass('表单复制按钮都有唯一语义的 aria-label');
else fail(`表单复制按钮 aria-label 异常：${JSON.stringify(badCopyLabel)}`);

// 模型行：选择器里勾选的每个模型都要出现「上下文 + 最大输出」两行
const chosenNow = await q(cdp, `document.querySelectorAll('#clientsBox .modelpick-chip.on').length`);
const contextRows = frows.filter((r) => r.k.endsWith(' · 上下文'));
eq(contextRows.length, chosenNow, '模型上下文行数（应与选择器里勾选的数量一致）');
const chosenIds = await q(cdp, `[...document.querySelectorAll('#clientsBox .modelpick-chip.on')].map((c) => c.textContent.trim())`);
for (const id of chosenIds) {
  if (frows.some((r) => r.k === `${id} · 上下文`) && frows.some((r) => r.k === `${id} · 最大输出`)) {
    pass(`表单含模型 ${id} 的上下文 / 输出上限两行`);
  } else fail(`表单缺少模型 ${id} 的字段行`);
}

// ── 5a. 排版：四列必须全表对齐 ──────────────────────────────────────────
// 「照着抄」的场景里，值列如果每行起点不同，眼睛就没法竖着扫下来
const align = await q(cdp, `(() => {
  const rows = [...document.querySelectorAll('#clientsBox details.manualconnect table tbody tr')];
  const round = (n) => Math.round(n);
  const uniq = (arr) => [...new Set(arr)];
  return {
    kWidths: uniq(rows.map((r) => round(r.children[0].getBoundingClientRect().width))),
    valLefts: uniq(rows.map((r) => round(r.children[1].getBoundingClientRect().left))),
    btnLefts: uniq(rows.filter((r) => r.querySelector('button')).map((r) => round(r.querySelector('button').getBoundingClientRect().left))),
    noteLefts: uniq(rows.map((r) => round(r.children[3].getBoundingClientRect().left))),
  };
})()`);
eq(align.kWidths.length, 1, `字段名列宽一致（${align.kWidths.join('/')}px）`);
eq(align.valLefts.length, 1, '值列左边缘对齐');
eq(align.btnLefts.length, 1, '复制按钮左边缘对齐');
eq(align.noteLefts.length, 1, '说明列左边缘对齐');

// ── 5b. 接入值也必须有可见的复制按钮 ────────────────────────────────────
const valBtns = (await readValues()).filter((v) => /^复制 /.test(v.copy)).length;
eq(valBtns, 3, '三个接入值各有复制按钮');

// ── 5c. 「复制全部」 ───────────────────────────────────────────────────
const allBtn = await q(cdp, `!!document.getElementById('clientsCopyAllBtn')`);
if (allBtn) pass('存在「复制全部」按钮'); else fail('缺少「复制全部」按钮');

await q(cdp, `(window.__clip = null, true)`);
const allBtnClick = await q(cdp, `(() => {
  try { document.getElementById('clientsCopyAllBtn').click(); return true; } catch (e) { return 'ERR: ' + e.message; }
})()`);
eq(allBtnClick, true, '点击「复制全部」不抛错');
await sleep(250);
const cheat = await q(cdp, `window.__clip || ''`);
if (cheat.includes(CLIENTS.baseUrlOpenAI) && cheat.includes(CLIENTS.baseUrlAnthropic) && cheat.includes(CLIENTS.token)) {
  pass('「复制全部」内容含三套接入值与令牌');
} else {
  fail(`「复制全部」内容异常：${cheat.slice(0, 120)}`);
}

// ── 6. 兼容性分档 ───────────────────────────────────────────────────────
await selectClient('other');
await sleep(200);
const compatCards = await q(cdp, `(() => {
  const d = document.querySelector('#clientsBox details.manualconnect');
  if (!d) return [];
  const grids = [...d.querySelectorAll('.grid')];
  const grid = grids[grids.length - 1];
  if (!grid) return [];
  return [...grid.children].map((card) => ({
    tag: ((card.children[0] || {}).textContent || '').trim(),
    items: (card.children[1] || {}).textContent || '',
    note: (card.children[2] || {}).textContent || '',
    text: card.textContent,
  }));
})()`);
const tags = compatCards.map((c) => c.tag);
for (const want of ['已实测', '协议兼容', '不支持']) {
  if (tags.includes(want)) pass(`存在「${want}」档`);
  else fail(`缺少「${want}」档：${JSON.stringify(tags)}`);
}
eq(compatCards.length, 3, '兼容性分档卡片数量');

/*
 * 名单完整性（当前 React 版分组内容：已实测 / 协议兼容 / 不支持）。
 * 旧版桌面/网页/服务端分组指引卡与 Base URL 对照卡在 React 改版中已收敛为这三张，
 * 这里按当前源码（ClientsPanel.tsx:1041-1070）逐项核对可见内容，确保名单不缩水。
 */
const compatText = compatCards.map((c) => c.text).join('\n');
for (const need of [
  'DeepSeek Harness (DSH)', 'Codex CLI', 'opencode', 'Claude Code',
  'Cherry Studio', 'Cursor', 'Cline', 'Continue', 'Open WebUI', 'Chatbox',
]) {
  if (compatText.includes(need)) pass(`兼容清单含 ${need}`); else fail(`兼容清单缺少 ${need}`);
}
const testedCard = compatCards.find((c) => c.tag === '已实测');
if (testedCard && /已在桥侧实跑通过/.test(testedCard.note)) pass('「已实测」卡片说明了实测依据');
else fail('「已实测」卡片缺少说明');
const protoCard = compatCards.find((c) => c.tag === '协议兼容');
if (protoCard && /\/v1\/models/.test(protoCard.items + protoCard.note) && /未逐个装机实测/.test(protoCard.note)) {
  pass('「协议兼容」卡片说明只依赖标准端点且未逐个实测');
} else fail('「协议兼容」卡片说明不完整');
const ragCard = compatCards.find((c) => c.tag === '不支持');
if (ragCard && ragCard.text.includes('501') && ragCard.text.includes('embedding')) pass('RAG 卡片如实说明 501 与 embedding 缺失');
else fail('RAG 卡片说明不完整');

// ── 6. 复制按钮接线 ─────────────────────────────────────────────────────
// 代码块只在具体客户端的页签里（opencode / Claude Code），先切过去
await selectClient('opencode');
await sleep(200);
const snippetCopySel = '#clientsBox button[aria-label="复制 opencode.json"]';
const copyExists = await q(cdp, `!!document.querySelector(${JSON.stringify(snippetCopySel)})`);
if (copyExists) pass('opencode 片段头部有复制按钮'); else fail('opencode 片段缺少复制按钮');

// 三个接入值卡片的复制按钮也要真的把对应值写进剪贴板
const endpointClips = [];
const valCards = await readValues();
for (let i = 0; i < valCards.length; i += 1) {
  await q(cdp, `(window.__clip = null, true)`);
  await q(cdp, `(() => {
    const grid = document.querySelector('#clientsBox details.manualconnect .wb-collapse-inner > div > div.grid');
    const b = grid && grid.children[${i}] ? grid.children[${i}].querySelector('button') : null;
    if (b) b.click();
  })()`);
  await sleep(150);
  endpointClips.push(await q(cdp, `window.__clip || ''`));
}
if (endpointClips[0] === CLIENTS.baseUrlOpenAI && endpointClips[1] === CLIENTS.baseUrlAnthropic && endpointClips[2] === CLIENTS.token) {
  pass('三个接入值复制按钮分别复制对应值');
} else fail(`接入值复制内容不符：${JSON.stringify(endpointClips)}`);

// 复制按钮必须真的能跑通（点击后不抛错且剪贴板得到配置片段）
const opencodeTextNow = await readSnippet();
await q(cdp, `(window.__clip = null, true)`);
const clickOk = await q(cdp, `(() => {
  const b = document.querySelector(${JSON.stringify(snippetCopySel)});
  try { b.click(); return true; } catch (e) { return 'ERR: ' + e.message; }
})()`);
eq(clickOk, true, '点击复制按钮不抛错');
await sleep(200);
const copiedSnippet = await q(cdp, `window.__clip || ''`);
if (copiedSnippet === opencodeTextNow && opencodeTextNow.length > 0) pass('片段复制按钮把完整配置写进剪贴板');
else fail('片段复制内容与页面显示不一致');

// ── 6a. 折叠开关：必须始终可用 ──────────────────────────────────────────
// 旧版每个代码块单独折叠；React 版没有 per-codeblock 折叠，折叠由
// details.manualconnect（AnimatedDetails）统一承担。这里验证它可收起、可再展开。
const SNAP_MANUAL = `(() => {
  const d = document.querySelector('#clientsBox details.manualconnect');
  const c = d ? d.querySelector('.wb-collapse') : null;
  const inner = d ? d.querySelector('.wb-collapse-inner') : null;
  return d && c && inner ? {
    open: d.open,
    openCls: c.classList.contains('open'),
    h: Math.round(inner.getBoundingClientRect().height),
  } : null;
})()`;
const initialSnap = await q(cdp, SNAP_MANUAL);
console.log(`    · 初始       open=${initialSnap.open} openCls=${initialSnap.openCls} 高度=${String(initialSnap.h).padStart(4)}px`);
// 点 summary 收起（无头实例偶尔节流 rAF/过渡，用轮询等待稳定态）
await q(cdp, `(document.querySelector('#clientsBox details.manualconnect summary').click(), true)`);
const collapsed = await waitFor(
  cdp,
  `(() => { const s = ${SNAP_MANUAL}; return s && s.open === false && s.openCls === false && s.h < 40 ? s : false; })()`,
  4000,
  '手动接入收起',
).catch(() => q(cdp, SNAP_MANUAL));
console.log(`    · 收起后     open=${collapsed.open} openCls=${collapsed.openCls} 高度=${String(collapsed.h).padStart(4)}px`);
if (collapsed.open === false && collapsed.openCls === false && collapsed.h < 40) {
  pass(`折叠开关可用（收起到 ${collapsed.h}px）`);
} else {
  fail(`折叠开关点了没反应（${JSON.stringify(collapsed)}）`);
}
await q(cdp, `(document.querySelector('#clientsBox details.manualconnect summary').click(), true)`);
const restored = await waitFor(
  cdp,
  `(() => { const s = ${SNAP_MANUAL}; return s && s.open === true && s.openCls === true && s.h > 100 ? s : false; })()`,
  4000,
  '手动接入再次展开',
).catch(() => q(cdp, SNAP_MANUAL));
console.log(`    · 再展开     open=${restored.open} openCls=${restored.openCls} 高度=${String(restored.h).padStart(4)}px`);
if (restored.open === true && restored.openCls === true && restored.h > 100) {
  pass(`再次点击恢复展开（${restored.h}px）`);
} else {
  fail(`展开没恢复（${JSON.stringify(restored)}）`);
}

// ── 6b. 可访问性：可访问名、播报区、命中区 ──────────────────────────────
// 复制按钮点击后 1.6 秒内文案会变「已复制」；等所有复制按钮回到空闲再统计
await waitFor(
  cdp,
  `[...document.querySelectorAll('#clientsBox button')].filter((b) => /^复制 /.test(b.getAttribute('aria-label') || '')).every((b) => b.textContent.trim() === '复制')`,
  4000,
  '复制按钮文案恢复空闲',
).catch(() => {});
const a11y = await q(cdp, `(() => {
  const box = document.getElementById('clientsBox');
  const btns = [...box.querySelectorAll('button')];
  // 有效命中区 = 视觉 rect ∪ 伪元素 ::after（Chromium 读不到 inset 简写，得逐边读）
  const hit = (el) => {
    const r = el.getBoundingClientRect();
    const a = getComputedStyle(el, '::after');
    if (!a.content || a.content === 'none') return { w: r.width, h: r.height };
    const t = parseFloat(a.top) || 0, bo = parseFloat(a.bottom) || 0;
    const l = parseFloat(a.left) || 0, ri = parseFloat(a.right) || 0;
    return { w: r.width - l - ri, h: r.height - t - bo };
  };
  const copyBtns = btns.filter(b => (b.textContent || '').trim() === '复制');
  const copyNames = copyBtns.map(b => (b.getAttribute('aria-label') || '').trim());
  const liveEls = [...document.querySelectorAll('[aria-live]')];
  const liveReachable = liveEls.filter((el) => {
    for (let p = el; p && p !== document.documentElement; p = p.parentElement) {
      if (getComputedStyle(p).display === 'none') return false;
    }
    return true;
  }).length;
  return {
    total: btns.length,
    copyCount: copyBtns.length,
    copyLabelled: copyNames.filter(Boolean).length,
    copyUnique: new Set(copyNames.filter(Boolean)).size,
    live: liveEls.length,
    liveReachable,
    // 当前设计最小目标 24px（WCAG 2.2 AA；旧版 32px 是旧样式常量）
    small: btns.filter(b => { const h = hit(b); return h.h < 24 || h.w < 24; }).length,
  };
})()`);
if (a11y.copyCount > 0) pass(`当前页签有 ${a11y.copyCount} 个「复制」按钮`);
else fail('当前页签一个「复制」按钮都没有 —— 复制功能丢了');
eq(a11y.copyLabelled, a11y.copyCount, '每个「复制」按钮都有 aria-label');
eq(a11y.copyUnique, a11y.copyCount, '「复制」按钮的可访问名互不重复');
if (a11y.live >= 1) pass('存在 aria-live 播报区'); else fail('缺少 aria-live 播报区');
eq(a11y.liveReachable, a11y.live, '播报区都不在被隐藏的子树里（切到别的页签仍能播报）');
eq(a11y.small, 0, '有效命中区均 ≥ 24px（WCAG 2.2 AA）');

// ── 6c. 交互：就地反馈（顶部提示条在长面板底部够不着）────────────────────
// 「复制全部」的播报还留在 #liveRegion 里：先等它落定并记下基线，再确认这次点击有没有新播报
await waitFor(cdp, `((document.getElementById('liveRegion') || {}).textContent || '').trim().length > 0`, 1500, '复制全部播报落定').catch(() => {});
const liveBefore = await q(cdp, `(document.getElementById('liveRegion') || {}).textContent || ''`);
await q(cdp, `(document.querySelector(${JSON.stringify(snippetCopySel)}).click(), true)`);
await sleep(200);
const fbState = await q(cdp, `(() => {
  const b = document.querySelector(${JSON.stringify(snippetCopySel)});
  const live = document.getElementById('liveRegion');
  return { text: (b.textContent || '').trim(), live: (live ? live.textContent : '').trim() };
})()`);
if (fbState.text === '已复制' || fbState.text === '失败') pass(`就地反馈生效（按钮文本 → "${fbState.text}"）`);
else fail(`就地反馈未生效，按钮文本仍是 "${fbState.text}"`);
/*
 * 真实缺陷（保留断言，不降级）：DESIGN_SYSTEM 6.8 要求复制动作「按钮文案变已复制 +
 * aria-live 播报」。当前 CopyButton（web/src/components/ui/CopyButton.tsx:30-67）
 * 只改自己的按钮文案，没有调用 ConsoleContext 的 announce()/setMsg()，所以
 * #liveRegion（ConsoleShell.tsx:431-433）收不到新的播报。
 */
if (fbState.live && fbState.live !== liveBefore) pass(`aria-live 收到新的播报（"${fbState.live}"）`);
else fail(`aria-live 未收到新的复制播报（仍为「${fbState.live}」，点击复制没有写入 #liveRegion）`);
await sleep(1800);
eq(await q(cdp, `document.querySelector(${JSON.stringify(snippetCopySel)}).textContent.trim()`), '复制', '1.8 秒后按钮文本恢复');

// ── 6d. 对比度（WCAG AA 4.5:1）──────────────────────────────────────────
// 表单区只在「图形表单」页签里渲染，先切过去；选择器按当前 React DOM 对应元素
await selectClient('form');
await sleep(200);
for (const theme of ['light', 'dark']) {
  await q(cdp, `document.documentElement.setAttribute('data-theme','${theme}')`);
  await sleep(150);
  const rows = await q(cdp, `(() => {
    const sel = {
      '字段名': '#clientsBox details.manualconnect table tbody td:first-child',
      '说明文字': '#clientsBox details.manualconnect table tbody td:last-child',
      '值': '#clientsBox details.manualconnect table tbody td:nth-child(2)',
      '卡片说明': '#clientsBox details.manualconnect .wb-collapse-inner p',
      '值行说明': '#clientsBox details.manualconnect .grid > div > div:last-child',
      '时间戳': '#clientsStamp',
    };
    return Object.entries(sel).map(([k, s]) => {
      const el = document.querySelector(s);
      if (!el) return { k, ratio: null };
      const m = window.__AUDIT.ratioOf(el);
      return { k, ratio: m ? Number(m.ratio.toFixed(2)) : null };
    });
  })()`);
  /*
   * 真实缺陷（保留断言，不降级）：当前 React 样式把接入值卡片的说明文字与面板时间戳
   * 设为 `var(--faint)`（ClientsPanel.tsx:886、469；Panel.tsx:84），而 token 在
   * styles/index.css:41,124 是 #86868b / #636366，实测对比度 light 3.25/3.62、
   * dark 2.59/2.84，低于 WCAG AA 4.5:1（与 DESIGN_SYSTEM 6.8 说明类文字用 --hint 相悖）。
   */
  for (const r of rows) {
    if (r.ratio === null) { fail(`[${theme}] 找不到元素「${r.k}」`); continue; }
    if (r.ratio >= 4.5) pass(`[${theme}] ${r.k} 对比度 ${r.ratio}:1`);
    else fail(`[${theme}] ${r.k} 对比度仅 ${r.ratio}:1，低于 WCAG AA 的 4.5:1`);
  }
}
await q(cdp, `document.documentElement.setAttribute('data-theme','light')`);

// 片段头部（旧 .codeblock-head 对应当前 pre 所在的头部行）单独量
await selectClient('opencode');
await sleep(200);
for (const theme of ['light', 'dark']) {
  await q(cdp, `document.documentElement.setAttribute('data-theme','${theme}')`);
  await sleep(150);
  const m = await q(cdp, `(() => {
    const pre = document.querySelector('#clientsBox details.manualconnect pre');
    const el = pre && pre.parentElement ? pre.parentElement.firstElementChild : null;
    if (!el) return null;
    const r = window.__AUDIT.ratioOf(el);
    return r ? Number(r.ratio.toFixed(2)) : null;
  })()`);
  if (m === null) fail(`[${theme}] 找不到片段头部`);
  else if (m >= 4.5) pass(`[${theme}] 片段头部 对比度 ${m}:1`);
  else fail(`[${theme}] 片段头部 对比度仅 ${m}:1，低于 WCAG AA 的 4.5:1`);
}
await q(cdp, `document.documentElement.setAttribute('data-theme','light')`);

// ── 7. 多视口横向溢出扫描 ───────────────────────────────────────────────
for (const w of [320, 390, 768, 1024, 1440]) {
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: 900, deviceScaleFactor: 1, mobile: w < 768 });
  await sleep(250);
  const ov = await q(cdp, `(() => {
    const box = document.getElementById('clientsBox');
    const de = document.documentElement;
    // 祖先有溢出裁剪（如 truncate/overflow-hidden）时，子元素 rect 超出视口不代表可见溢出
    const clippedByAncestor = (el) => {
      for (let p = el.parentElement; p && p !== box && p !== document.documentElement; p = p.parentElement) {
        const cs = getComputedStyle(p);
        if (['hidden', 'clip', 'auto', 'scroll'].includes(cs.overflowX) && p.getBoundingClientRect().right <= de.clientWidth + 1) return true;
      }
      return false;
    };
    const bad = [...box.querySelectorAll('*')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.right > de.clientWidth + 1 && !clippedByAncestor(el);
    }).slice(0, 3).map(el => el.className || el.tagName);
    // 配置片段不该需要横向滚动：窄屏上没有「横着滚一下」这个习惯，
    // 用户会以为内容被截断了（而这些片段本来就是整段复制走的，换行不影响用途）
    const scrollers = [...box.querySelectorAll('pre')].filter(p => p.scrollWidth > p.clientWidth + 1).length;
    return { doc: de.scrollWidth - de.clientWidth, bad, scrollers };
  })()`);
  /*
   * 真实回归（保留断言）：正文无横向溢出（doc=0），但配置片段 <pre> 当前使用
   * `overflow-x-auto`（ClientsPanel.tsx:826-832,965-999），320/390px 下
   * scrollWidth 422 > clientWidth，需横向滚动才能看全；旧规格要求窄屏自动换行、
   * 无需横向滚动（片段本来整段复制，换行不影响用途）。
   */
  if (ov.doc <= 1 && ov.bad.length === 0 && ov.scrollers === 0) pass(`视口 ${w}px 无横向溢出，配置片段无需横向滚动`);
  else fail(`视口 ${w}px：doc=${ov.doc}px 溢出元素=${JSON.stringify(ov.bad)} 需横向滚动的代码块=${ov.scrollers}`);
}
await cdp.send('Emulation.clearDeviceMetricsOverride');
await sleep(200);

// ── 7b. 一键接入：检测、状态、预览、按钮 ─────────────────────────────────
/*
 * 这一块是面板里**唯一会动到仓库之外文件**的功能。它曾经因为桩数据里
 * 没有 `/api/connect` 而整块渲染失败、且没有任何用例发现 —— 
 * 「客户端页签只找到 0 个」那种失败很容易被当成环境问题忽略掉。
 * 所以这里的断言对着桩数据逐项写死，渲染不出来就是红。
 *
 * React 版一键接入是卡片列表（ClientsPanel.tsx:456-843）：
 * 卡片摘要行含名称/状态标签/模型数/路径/「写入」与「详情」按钮；
 * 点「详情」展开 Collapse 抽屉（改动项、预览等）。
 */
{
  const CONNECT = connectFixture();
  const cardSelector = '#clientsBox > div:first-child > div:last-child > div';
  await waitFor(cdp, `document.querySelectorAll(${JSON.stringify(cardSelector)}).length === 3`, 8000, '一键接入区块');
  const rows = await q(cdp, `[...document.querySelectorAll(${JSON.stringify(cardSelector)})].map((r) => {
    const pathEl = r.querySelector('.mono');
    return {
      label: (r.querySelector('span.font-semibold') || {}).textContent || '',
      path: pathEl ? (pathEl.getAttribute('title') || pathEl.textContent || '') : '',
      tags: [...r.querySelectorAll('.wb-tag')].map((t) => t.textContent.trim()),
      buttons: [...r.querySelectorAll('button')].map((b) => b.textContent.trim()),
    };
  })`);
  eq(rows.length, 3, '一键接入行数');

  const byLabel = Object.fromEntries(rows.map((r) => [r.label, r]));
  for (const def of CONNECT.clients) {
    const row = byLabel[def.label];
    if (!row) { fail(`一键接入缺少 ${def.label}`); continue; }
    eq(row.path, def.path, `${def.label} 显示的配置路径`);
    // 状态必须**如实**：没实测过就标出来，不许写成"已验证"
    const hasE2e = def.e2e;
    const markedUnverified = row.tags.includes('本机未实测');
    if (hasE2e && markedUnverified) fail(`${def.label} 本机实测过却标了「本机未实测」`);
    if (!hasE2e && !markedUnverified) fail(`${def.label} 未实测却没有标注`);
    // 默认态每行只该有「写入」与「详情」：撤销/验证/改动都在详情里
    if (!row.buttons.includes('写入') && !row.buttons.includes('重新写入')) fail(`${def.label} 缺少「写入」按钮`);
    if (!row.buttons.includes('详情')) fail(`${def.label} 缺少「详情」按钮`);
    if (row.buttons.includes('撤销') || row.buttons.includes('撤销接入')) fail(`${def.label} 默认摘要里出现了「撤销」按钮`);
  }

  // 展开「详情」：逐行列出将改动的键，并且**预览必须带跳过翻译的标记**
  await q(cdp, `(() => { const r = [...document.querySelectorAll(${JSON.stringify(cardSelector)})][0]; const b = [...r.querySelectorAll('button')].find((x) => x.textContent.trim() === '详情'); if (b) b.click(); })()`);
  await sleep(450);
  const detail = await q(cdp, `(() => {
    const r = [...document.querySelectorAll(${JSON.stringify(cardSelector)})][0];
    const head = [...r.querySelectorAll('div')].find((d) => d.textContent.trim() === '将要修改的配置项');
    const block = head ? head.nextElementSibling : null;
    const changes = block ? [...block.children].map((x) => x.textContent.trim()) : [];
    const pre = r.querySelector('pre[data-i18n-skip]');
    return { changes, hasPre: !!pre, skipped: pre ? pre.hasAttribute('data-i18n-skip') : false, previewText: pre ? pre.textContent : '' };
  })()`);
  eq(detail.changes.length, 3, 'Codex 计划的改动条数');
  if (detail.hasPre && detail.skipped) pass('预览块带 data-i18n-skip（配置是数据不是界面文案）');
  else fail('预览块没有跳过翻译，英文模式下会被当成界面文案去翻');
  if (detail.previewText.includes('model_provider = "workbuddy"')) pass('预览块渲染真实配置内容');
  else fail('预览块内容为空');
  // 收起
  await q(cdp, `(() => { const r = [...document.querySelectorAll(${JSON.stringify(cardSelector)})][0]; const b = [...r.querySelectorAll('button')].find((x) => x.textContent.trim() === '收起详情'); if (b) b.click(); })()`);
  await sleep(350);
}

// ── 8. 深色模式渲染不报错 ───────────────────────────────────────────────
await q(cdp, `document.documentElement.setAttribute('data-theme','dark')`);
await sleep(200);
const darkOk = await q(cdp, `(() => {
  const v = document.querySelector('#clientsBox details.manualconnect .grid code');
  if (!v) return null;
  const cs = getComputedStyle(v);
  return { color: cs.color, bg: cs.backgroundColor };
})()`);
if (darkOk && darkOk.color && darkOk.bg) pass(`深色模式样式可解析（color=${darkOk.color}）`);
else fail('深色模式样式异常');

cleanup();
console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
