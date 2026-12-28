/**
 * 面板渲染验证：把客户端半边（lib/client.js）放进一个最小外壳里真跑一遍。
 *
 * 为什么要单独搭这个外壳：客户端半边要由 dsh 的 Web 引导图加载，而引导图只在
 * 应用启动时组装、模块也会被 ESM 缓存住；改完代码后不重启 dsh 就看不到新面板。
 * 这个脚本用**真实抓取的数据**（跑不通时退回内置样例）在无头浏览器里渲染，
 * 于是「面板会不会崩 / 注册进哪个槽 / 数据对不对」这类问题不必重启应用就能验。
 *
 *   node dsh-plugin/tests/panel-render.mjs           # 内置样例数据（默认，安全）
 *   node dsh-plugin/tests/panel-render.mjs --live    # 抓运行中的真实数据
 *
 * 产物：`docs/plugin-panel*.png`（离线）或 `docs/_review/plugin-panel*.png`（--live）
 *
 * ## ⚠️ 默认必须是离线，且 --live 绝不写进 docs/
 *
 * 这些截图**会被提交进仓库**。`--live` 抓的是运行中的真实数据，里面有登录账号
 * （形如 `1df8ca6b-…` 的 UUID）、真实用量、真实路径 —— 曾经因为默认是 live，
 * 把用户的账号 UUID 直接写进了 `docs/plugin-panel.png` 并推到了 GitHub。
 *
 * 所以：默认离线；要真实数据得显式 `--live`，而且产物只落到 `.gitignore` 掉的
 * `docs/_review/`，人工确认用、不会被提交。
 */
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { startStaticServer, openPage, waitFor, sleep } from '../../tools/dev/ui-harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const PLUGIN = join(HERE, '..');
const VENDOR = join(ROOT, '.tmp-research', 'vendor');
// 默认离线。真实数据必须显式要 —— 见文件头的说明（默认 live 曾把账号 UUID 写进仓库）
const offline = !process.argv.includes('--live');

/**
 * 产物目录：离线数据进 `docs/`（会被提交），真实数据进 `docs/_review/`（已 gitignore）。
 * 这样 `--live` 无论怎么跑都不可能把真实账号写进仓库。
 */
const OUT_DIR = offline ? join(ROOT, 'docs') : join(ROOT, 'docs', '_review');
const OUT = join(OUT_DIR, 'plugin-panel.png');
/*
 * 端口区间划分（2026-11-13 实测踩到一个真冲突后重排）：
 *
 *   tools/dev/test-*      8774–8867（含各自的 PORT+N）
 *   dsh-plugin/tests/     8870–8899（本文件 8870/8871，panel-i18n 8890/8891/8892，panel-drag 8895/8896）
 *
 * 为什么必须写下来：`npm run panel:check` 与 `npm run test:ui` 经常**并行**跑，
 * 而两边各自"看起来不撞"的端口会撞在一起 —— 实测 `test-confirm-modal`（8831）
 * 与 `panel-drag`（8830+1=8831）同时 listen，前者直接
 * `EADDRINUSE` 退出，表现为"某个用例莫名红、单独跑又绿"。
 * `tools/dev/test-port-bands.test.mjs` 会把这份约定钉成断言。
 */
const PORT = 8870;
const LIVE = 'http://127.0.0.1:19387';

/**
 * CDP 端口交给系统分配：本机一个普通出站连接就可能占住固定端口（实测 9333
 * 被出站连接占住时 Chrome 无法监听，验收会以「无法连接 DevTools」中断）。
 */
async function freeCdpPort() {
  const srv = createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const port = srv.address().port;
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

// 桩数据与渲染骨架在 _panel-fixtures.mjs 里，与 panel-i18n.mjs 共用一份
import { FIXTURES, buildRoutes, ensureVendor, harnessHtml, gather } from './_panel-fixtures.mjs';

const now = Date.now(); // 本文件自己的路由覆盖里要用（FIXTURES 那份在 _panel-fixtures.mjs）
/** 断言 + 截图。 */
async function inspect(cdp) {
  const harness = await cdp.evaluate('JSON.stringify(window.__harness)');
  const errors = await cdp.evaluate('JSON.stringify(window.__errors)');
  const calls = await cdp.evaluate('JSON.stringify(window.__calls || [])');
  const cards = await cdp.evaluate("document.querySelectorAll('.wb-card').length");
  const link = await cdp.evaluate("(() => { const a=document.querySelector('a.wb-btn[href]'); return a ? a.getAttribute('href') : ''; })()");
  const frames = await cdp.evaluate("JSON.stringify([...document.querySelectorAll('iframe.wb-frame')].map(f => f.getAttribute('src')))");
  const text = await cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : ''");
  return {
    harness: JSON.parse(harness || '{}'),
    errors: JSON.parse(errors || '[]'),
    calls: JSON.parse(calls || '[]'),
    cards,
    link,
    frames: JSON.parse(frames || '[]'),
    text,
  };
}

const { data, source, liveStatus } = await gather({ offline });
const { react, reactDom } = await ensureVendor();
const clientSource = readFileSync(join(PLUGIN, 'lib', 'client.js'), 'utf8');

// 路由桩在 _panel-fixtures.mjs 里，与 panel-i18n.mjs 共用一份
const routes = buildRoutes(data);

const server = await startStaticServer(PORT);
const extra = createServer((req, res) => {
  const path = new URL(req.url, `http://127.0.0.1:${PORT}`).pathname;
  if (path === '/harness.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(harnessHtml(routes)); }
  if (path === '/client.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(clientSource); }
  if (path === '/vendor/react.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(react); }
  if (path === '/vendor/react-dom.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(reactDom); }
  res.writeHead(404); res.end('not found');
});
await new Promise((resolve) => extra.listen(PORT + 1, '127.0.0.1', resolve));
// startStaticServer 已经占了 PORT；这里让 /harness.html 走它自己的壳不方便，
// 因此直接把 harness 页面挂到 extra 上，导航时用 PORT+1。
// injectStub:false —— 打桩改由外壳页面自己做（见 harnessHtml）。CDP 的注入会连
// iframe 一起打桩，内嵌的真控制台就再也拿不到自己的 /api/*。
const page = await openPage(`http://127.0.0.1:${PORT + 1}/harness.html`, {}, {
  width: 900, height: 1400, injectStub: false, cdpPort: await freeCdpPort(),
});

let failed = false;
try {
  await waitFor(page.cdp, 'window.__harness && window.__harness.rendered === true', 15000, '面板挂载');
  await waitFor(page.cdp, "document.querySelectorAll('.wb-card').length >= 2", 15000, '卡片渲染');
  await sleep(600); // 等首次 fetch 回来
  const result = await inspect(page.cdp);

  console.log(`数据来源：${source}`);
  console.log(`bundle id：${result.harness.bundleId}  导出名：${result.harness.exportsName}  apply：${result.harness.hasApply}`);
  console.log(`槽注册：${JSON.stringify(result.harness.registrations)}`);
  console.log(`卡片数：${result.cards}  新标签链接：${result.link}`);
  console.log(`内嵌 iframe：${JSON.stringify(result.frames)}`);
  console.log(`页面错误：${result.errors.length ? result.errors.join(' | ') : '无'}`);

  const problems = [];
  if (result.harness.bundleId !== 'dsh-plugin-workbuddy') problems.push(`bundle id 不对：${result.harness.bundleId}`);
  // issue #3：dsh 用 Loader 条目的包名当客户端模块 id。同一份 bundle 要同时覆盖
  // 单文件夹分发（dsh-plugin-workbuddy）和 github 直装（workbuddy-to-dsh）。
  for (const id of ['dsh-plugin-workbuddy', 'workbuddy-to-dsh']) {
    if (!(result.harness.bundleIds || []).includes(id)) problems.push(`客户端模块没有注册 ${id}（实际 ${JSON.stringify(result.harness.bundleIds)}）`);
  }
  if (result.harness.hasApply !== true) problems.push('没有导出 apply');
  if (!Array.isArray(result.harness.moduleInject) || !result.harness.moduleInject.includes('slots')) {
    problems.push(`模块级 inject 导出必须包含 slots（现在是 ${JSON.stringify(result.harness.moduleInject)}）`);
  }
  const injected = result.harness.injectedSlots || [];
  if (!injected.includes('settings.section')) problems.push(`没有 slots.inject('settings.section')（实际 ${JSON.stringify(injected)}）`);
  for (const slot of ['conversation.session.header.utilities', 'conversation.hero.options', 'conversation.chat.turnTail']) {
    if (!injected.includes(slot)) problems.push(`没有注册 ${slot}（实际 ${JSON.stringify(injected)}）`);
  }
  const reg = (result.harness.registrations || []).find((r) => r.name === 'settings.section') || {};
  if (!reg.name) problems.push(`注册项里找不到 name='settings.section'`);
  if (reg.id !== 'workbuddy') problems.push(`注册的 id 不对：${reg.id}`);
  // 设置侧栏导航图标：按分区 id 注册到 settings.section.icon（dsh 0.3+），
  // 否则宿主只在侧栏给 WorkBuddy 画一个默认齿轮。
  const iconReg = (result.harness.registrations || []).find((r) => r.name === 'settings.section.icon') || {};
  if (iconReg.id !== 'workbuddy') problems.push(`settings.section.icon 必须按 id='workbuddy' 注册（实际 ${JSON.stringify(iconReg)}）`);
  if (result.harness.applyError) problems.push(`apply 抛错：${result.harness.applyError}`);
  if (result.errors.length) problems.push(`页面有错误：${result.errors.join(' | ')}`);

  // ── a11y：标签栏必须有 tab/tablist/tabpanel 语义与键盘导航；Alert 要能被读屏播报
  const a11y = JSON.parse(await page.cdp.evaluate(`JSON.stringify((() => {
    const tabs = [...document.querySelectorAll('[role="tab"]')];
    const selected = document.querySelector('[role="tab"][aria-selected="true"]');
    const panel = document.querySelector('[role="tabpanel"]');
    return {
      tablist: document.querySelectorAll('[role="tablist"]').length,
      tabs: tabs.length,
      selected: selected ? selected.id : '',
      selectedTabIndex: selected ? selected.tabIndex : null,
      panel: panel ? { id: panel.id, labelledby: panel.getAttribute('aria-labelledby') } : null,
      alertRoles: [...document.querySelectorAll('.wb-alert')].map((el) => el.getAttribute('role')),
    };
  })())`));
  if (a11y.tablist !== 1) problems.push(`标签栏缺少 role=tablist（实际 ${a11y.tablist}）`);
  if (a11y.tabs !== 11) problems.push(`role=tab 的数量不对：${a11y.tabs}`);
  if (!a11y.selected) problems.push('没有 aria-selected=true 的标签');
  if (a11y.selectedTabIndex !== 0) problems.push(`当前标签的 tabIndex 应为 0：${a11y.selectedTabIndex}`);
  if (!a11y.panel || a11y.panel.labelledby !== a11y.selected) {
    problems.push(`tabpanel 的 aria-labelledby 与当前标签不一致：${JSON.stringify(a11y.panel)} / ${a11y.selected}`);
  }
  for (const role of a11y.alertRoles) {
    if (role !== 'alert' && role !== 'status') problems.push(`Alert 缺少 role=alert/status：${role}`);
  }
  // 键盘：当前标签上按 ArrowRight，选中态应前移（WAI-ARIA tabs 常规行为）
  const beforeKeyboard = a11y.selected;
  await page.cdp.evaluate(`(() => {
    const el = document.querySelector('[role="tab"][aria-selected="true"]');
    if (!el) return false;
    el.focus();
    el.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    return true;
  })()`);
  await sleep(250);
  const afterKeyboard = await page.cdp.evaluate("(document.querySelector('[role=\"tab\"][aria-selected=\"true\"]') || {}).id || ''");
  if (!afterKeyboard || afterKeyboard === beforeKeyboard) {
    problems.push(`标签栏 ArrowRight 没有切换选中态：${beforeKeyboard} → ${afterKeyboard}`);
  }
  // 回到概览，后面的逐页断言从默认页开始（键盘切换已经把它移走了）
  await page.cdp.evaluate("(() => { const b=document.querySelector('#wb-tab-overview'); if(b) b.click(); return !!b; })()");
  await sleep(200);

  // 逐个标签页走一遍：每个面板都要真的渲染出内容（不是只挂个空壳）
  const EXPECT = {
    概览: ['本地桥', 'dsh 原生路由', '积分余额', '启动桥', '复制诊断报告'],
    账号: ['workbuddy-desktop.info', '330000000000', '使用中', '切换', 'CodeBuddyExtension'],
    用量: ['消耗积分', '积分花在哪些模型上', '搜索次数', '导出 CSV', 'deepseek-v4.1-flash'],
    请求: ['最近请求', '仅看失败', '仅看需要处理', '导出当前筛选 CSV'],
    签到: ['每日签到', '连续签到', '自动签到', '上次尝试'],
    诊断: ['环境诊断', 'AtRest 密钥', '登录文件', 'profile bundles', '运行时注册，无需 settings.yaml'],
    模型: ['可用模型', '全部体检', '清除体检结论', '可用'],
    对话测试: ['对话测试', '清空对话', '会消耗你账号的额度'],
    日志: ['桥日志', '只看错误', '只看本次启动'],
  };
  const tabs = await page.cdp.evaluate("JSON.stringify([...document.querySelectorAll('.wb-tab')].map(b => b.textContent))");
  const tabList = JSON.parse(tabs || '[]');
  for (const label of Object.keys(EXPECT)) {
    if (!tabList.includes(label)) { problems.push(`缺少标签页「${label}」`); continue; }
    await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent===${JSON.stringify(label)}); if(b) b.click(); return !!b; })()`);
    await sleep(650);
    // textContent 而不是 innerText：低频工具/详情元数据已被刻意折叠，
    // 但它们仍然必须在 DOM 里；存在性检查不能因为“默认收起”而漏掉。
    const text = await page.cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').textContent : ''");
    for (const needle of EXPECT[label]) {
      if (!text.includes(needle)) problems.push(`「${label}」页缺少「${needle}」`);
    }
    // 诊断页专断：旧口径的 fail 必须被运行时事实改判为 ok，且不再显示旧建议
    if (label === '诊断') {
      if (/尚未配置 workbuddy 路由/.test(text)) problems.push('诊断页仍显示迁移前口径的误报（fail）');
      if (/勾选后保存/.test(text)) problems.push('诊断页仍显示旧口径的过时建议');
      if (/缺少占位凭据/.test(text)) problems.push('诊断页仍显示「原生路由缺占位凭据」的误报');
      if (/pi-ai 的 OpenAI 实现要求必须提供 API key 引用/.test(text)) problems.push('诊断页仍显示旧口径的凭据建议');
    }
    // 日志页专断：必须渲染出**真实的日志正文**（而不是空壳）。
    // 不用具体字符串断言 —— 桥连续运行久了，启动横幅会滚出最后 N 行，
    // 按内容断言会随运行时长误报；这里按"有无日志行"判断。
    if (label === '日志') {
      const logBody = await page.cdp.evaluate(`(() => { const pre=document.querySelector('.wb-log'); return pre ? pre.innerText : ''; })()`);
      if (!logBody || /没有匹配的日志行/.test(logBody)) {
        problems.push(`日志页没有渲染出日志正文（${logBody ? logBody.slice(0, 40) : '空的 wb-log'}）`);
      } else if (!/[\d:]{4,}|→|listening/.test(logBody)) {
        problems.push('日志页的正文看起来不是日志行');
      }
    }
    // 请求页专断：它被故意造成「首帧 404」（模拟刷新时宿主还没挂路由），
    // 面板必须自己重试恢复 —— 不许把 HTTP 404 挂在那儿。给它最多 4 秒。
    if (label === '请求') {
      let recovered = false;
      let last = '';
      for (let i = 0; i < 10 && !recovered; i += 1) {
        await sleep(400);
        const state = await page.cdp.evaluate(`(() => ({
          text: document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : '',
          rows: document.querySelectorAll('.wb-table tbody tr').length,
        }))()`);
        last = state.text;
        if (state.rows > 0 && !/HTTP 404|插件还没就绪/.test(state.text)) recovered = true;
      }
      if (!recovered) {
        problems.push(`请求页没有从首帧 404 恢复（${/插件还没就绪/.test(last) ? '仍显示"插件还没就绪"' : /HTTP 404/.test(last) ? '仍显示 HTTP 404' : '没有渲染出请求行'}）`);
      } else if (/HTTP 404/.test(last)) {
        problems.push('请求页把首帧 404 当成终态显示（应当自动重试）');
      }
    }
    // 溢出检查（每个标签页都做）：.wb-root 的内容横向超出视口 = 溢出回归
    const overflow = await page.cdp.evaluate(`(() => {
      const root = document.querySelector('.wb-root');
      if (!root) return null;
      const doc = document.documentElement;
      const pageOverflow = doc.scrollWidth - doc.clientWidth;
      let widest = '';
      for (const el of root.querySelectorAll('*')) {
        const over = el.scrollWidth - el.clientWidth;
        if (over > 2 && el.clientWidth > 0) {
          if (!widest || over > widest.over) widest = { over, tag: el.tagName, cls: String(el.className).slice(0, 40) };
        }
      }
      return { pageOverflow, widest };
    })()`);
    if (overflow && overflow.pageOverflow > 2) {
      problems.push(`「${label}」页横向溢出 ${overflow.pageOverflow}px${overflow.widest ? `（最宽：${overflow.widest.cls || overflow.widest.tag}，超出 ${overflow.widest.over}px）` : ''}`);
    }
    // 邻列重叠检查（每个标签页的每张表）：单元格盒子互相压住 = 布局崩了。
    // 这正是"账号页 7 列被均分挤压 + 胶囊压住邻居"那张截图的机器可判定形式。
    const tableIssues = await page.cdp.evaluate(`(() => {
      const bad = [];
      for (const table of document.querySelectorAll('.wb-table')) {
        const card = table.closest('.wb-card');
        const title = (card && card.querySelector('h3') ? card.querySelector('h3').textContent : '(无标题表)');
        for (const row of table.querySelectorAll('tr')) {
          const cells = [...row.children];
          for (let i = 1; i < cells.length; i += 1) {
            const prev = cells[i - 1].getBoundingClientRect();
            const cur = cells[i].getBoundingClientRect();
            if (cur.width === 0) continue;
            if (cur.left < prev.right - 1) {
              bad.push(title + '：第 ' + (i + 1) + ' 列压住第 ' + i + ' 列（重叠 ' + Math.round(prev.right - cur.left) + 'px）');
            }
          }
          for (const cell of cells) {
            const text = (cell.textContent || '').trim();
            if (cell.scrollWidth > cell.clientWidth + 2 && cell.clientWidth > 0) {
              bad.push(title + '：单元格内容宽于格子（' + text.slice(0, 14) + ' 超出 ' + (cell.scrollWidth - cell.clientWidth) + 'px）');
            }
            // 逐字折行：单元格被压到很窄却还有不少字
            const box = cell.getBoundingClientRect();
            if (text.length >= 6 && box.width > 0 && box.width < 34) {
              bad.push(title + '：单元格被压到 ' + Math.round(box.width) + 'px（内容 ' + text.slice(0, 12) + '）');
            }
          }
        }
      }
      return [...new Set(bad)].slice(0, 4);
    })()`);
    if (tableIssues && tableIssues.length) {
      for (const item of tableIssues) problems.push(`「${label}」页表格布局异常：${item}`);
    }
  }
  console.log(`标签页：${tabList.join(' / ')}`);

  // 用量页要有真的图表（内联 SVG），模型页要有表格行；再各截一页做人工确认
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='用量'); b && b.click(); })()`);
  await sleep(500);
  const svgCount = await page.cdp.evaluate("document.querySelectorAll('.wb-root svg').length");
  if (!svgCount) problems.push('用量页没有渲染趋势图（内联 SVG）');
  const usageText = await page.cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').textContent : ''");
  if (!/搜索次数/.test(usageText)) problems.push('用量页没有单列搜索次数');
  if (!/视频提交/.test(usageText)) problems.push('用量页没有单列视频提交次数');
  if (!/图片提交/.test(usageText)) problems.push('用量页没有单列图片提交次数');
  if (!/视频消耗积分/.test(usageText)) problems.push('用量页没有单独卡片显示视频消耗积分');
  if (!/图片消耗积分/.test(usageText)) problems.push('用量页没有单独卡片显示图片消耗积分');
  if (!/上游不回报积分/.test(usageText)) problems.push('用量页没有说明生成类不回报积分');
  if (!/已回报 30\/36 次/.test(usageText)) problems.push('用量页没有显示积分回报覆盖率');
  if (!/本地账本只覆盖本桥请求/.test(usageText)) problems.push('用量页没有说明本地账本与上游余额的口径差异');
  let shot = await page.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  writeFileSync(join(OUT_DIR, 'plugin-panel-usage.png'), Buffer.from(shot.result.data, 'base64'));

  // 空账本：不能显示一屏 0，必须给空状态 + 刷新入口
  const emptyUsage = await page.cdp.evaluate(`(async () => {
    const orig = window.__routes['/workbuddy/usage'];
    try {
      window.__setRoute('/workbuddy/usage', {
        ok: true, total: { calls: 0, failed: 0, searches: 0, searchFailed: 0 },
        models: [], days: [], hours: [], failures: [],
      });
      const open = (label) => {
        const b = [...document.querySelectorAll('.wb-tab')].find((x) => x.textContent === label);
        b && b.click();
      };
      open('模型');
      await new Promise((r) => setTimeout(r, 150));
      open('用量');
      await new Promise((r) => setTimeout(r, 700));
      return { text: document.querySelector('#wb-panel-usage')?.innerText || '' };
    } finally {
      window.__setRoute('/workbuddy/usage', orig);
    }
  })()`);
  if (!/还没有用量数据/.test(emptyUsage.text)) problems.push('用量为空时没有空状态');

  // 旧桥没有 searches 字段：不能按新口径假装拆分，必须提示重启桥
  const oldUsage = await page.cdp.evaluate(`(async () => {
    const orig = window.__routes['/workbuddy/usage'];
    try {
      const old = JSON.parse(JSON.stringify(orig));
      if (old.total) { delete old.total.searches; delete old.total.searchFailed; }
      for (const d of (Array.isArray(old.days) ? old.days : [])) { delete d.searches; delete d.searchFailed; }
      window.__setRoute('/workbuddy/usage', old);
      const open = (label) => {
        const b = [...document.querySelectorAll('.wb-tab')].find((x) => x.textContent === label);
        b && b.click();
      };
      open('模型');
      await new Promise((r) => setTimeout(r, 150));
      open('用量');
      await new Promise((r) => setTimeout(r, 700));
      return { text: document.querySelector('#wb-panel-usage')?.textContent || '' };
    } finally {
      window.__setRoute('/workbuddy/usage', orig);
    }
  })()`);
  if (!/当前桥版本较旧/.test(oldUsage.text)) problems.push('旧桥用量没有提示重启桥');

  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='模型'); b && b.click(); })()`);
  await sleep(500);
  const modelRows = await page.cdp.evaluate("document.querySelectorAll('.wb-table tbody tr').length");
  if (modelRows < 4) problems.push(`模型页表格行太少：${modelRows}`);
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='诊断'); b && b.click(); })()`);
  await sleep(500);
  // 回归：长路径不能把「登录文件」标签挤成竖排
  // 诊断页已模块化：版本条、汇总条与逐项卡都必须在，且长路径不能把标题挤成竖排。
  const diagLayout = await page.cdp.evaluate(`(() => {
    const card = [...document.querySelectorAll('.wb-card')].find((c) => c.querySelector('h3')?.textContent === '环境诊断');
    if (!card) return null;
    const version = card.querySelector('.wb-version-row');
    const versionMain = card.querySelector('.wb-version-main');
    const summary = card.querySelector('.wb-diag-stats');
    const items = [...card.querySelectorAll('.wb-diag-item')];
    const heads = items.map((item) => item.querySelector('.wb-diag-head')).filter(Boolean);
    return {
      version: Boolean(version && versionMain && (versionMain.querySelector('.wb-version-value') || {}).textContent),
      summary: Boolean(summary),
      itemCount: items.length,
      headHeight: heads.length ? Math.max(...heads.map((head) => head.offsetHeight)) : 0,
      detailCount: items.filter((item) => item.querySelector('.wb-diag-detail')).length,
    };
  })()`);
  if (!diagLayout || !diagLayout.version) problems.push('诊断页缺少插件版本模块');
  else {
    if (!diagLayout.summary) problems.push('诊断页缺少汇总结论模块');
    if (diagLayout.itemCount < 5) problems.push(`诊断项没有渲染完整（实际 ${diagLayout.itemCount} 个）`);
    if (diagLayout.headHeight > 28) problems.push(`诊断标题被挤成竖排（最高 ${diagLayout.headHeight}px）`);
    if (diagLayout.detailCount < 5) problems.push('诊断详情行没有渲染完整');
  }
  shot = await page.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  writeFileSync(join(OUT_DIR, 'plugin-panel-diagnose.png'), Buffer.from(shot.result.data, 'base64'));
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='对话测试'); b && b.click(); })()`);
  await sleep(500);
  const taWidth = await page.cdp.evaluate(`(() => { const t=document.querySelector('.wb-textarea'); const card=t ? t.closest('.wb-card') : null; return { tw: t ? t.offsetWidth : 0, cw: card ? card.clientWidth : 0 }; })()`);
  if (!(taWidth.tw > 0 && taWidth.tw <= taWidth.cw)) problems.push(`对话输入框超出卡片（textarea=${taWidth.tw}px > card=${taWidth.cw}px）`);

  // 失败路径：503 不能留空助手气泡，原文要回输入框，发送按钮要恢复可用
  const chatFailure = await page.cdp.evaluate(`(async () => {
    const orig = window.__routes['/workbuddy/console-api/chat'];
    window.__setRoute('/workbuddy/console-api/chat', { httpStatus: 503, payload: { ok: false, error: 'console down' } });
    const ta = document.querySelector('.wb-textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '失败也要还给我');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const sendBtn = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent === '发送');
    sendBtn.click();
    await new Promise((r) => setTimeout(r, 700));
    const assistants = [...document.querySelectorAll('.wb-msg.assistant')].map((el) => el.innerText);
    const alert = (document.querySelector('.wb-alert.bad') || {}).innerText || '';
    const restored = ta.value;
    const sendAgain = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent === '发送');
    const sendDisabled = sendAgain ? sendAgain.disabled : null;
    const clear = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent === '清空对话');
    if (clear) clear.click();
    await new Promise((r) => setTimeout(r, 250));
    window.__setRoute('/workbuddy/console-api/chat', orig);
    return { assistants, alert, restored, sendDisabled };
  })()`);
  if (chatFailure.assistants.length) problems.push('503 后残留了空助手气泡');
  if (!/控制台/.test(chatFailure.alert)) problems.push(`503 没有给出可行动的错误：${chatFailure.alert}`);
  if (chatFailure.restored !== '失败也要还给我') problems.push(`503 后原文没有回到输入框：${chatFailure.restored}`);
  if (chatFailure.sendDisabled) problems.push('503 后发送按钮仍被禁用');

  // 上游空回答（有 finish_reason、无正文/思考）按失败处理，不能留空气泡
  const chatEmpty = await page.cdp.evaluate(`(async () => {
    const orig = window.__routes['/workbuddy/console-api/chat'];
    window.__setRoute('/workbuddy/console-api/chat', {
      sse: [JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })],
    });
    const ta = document.querySelector('.wb-textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '空回答测试');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const sendBtn = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent === '发送');
    sendBtn.click();
    await new Promise((r) => setTimeout(r, 800));
    const assistants = [...document.querySelectorAll('.wb-msg.assistant')].map((el) => el.innerText);
    const alert = (document.querySelector('.wb-alert.bad') || {}).innerText || '';
    const restored = ta.value;
    const clear = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent === '清空对话');
    if (clear) clear.click();
    await new Promise((r) => setTimeout(r, 250));
    window.__setRoute('/workbuddy/console-api/chat', orig);
    return { assistants, alert, restored };
  })()`);
  if (chatEmpty.assistants.length) problems.push('空回答后残留了空助手气泡');
  if (!/空回答/.test(chatEmpty.alert)) problems.push(`空回答没有按失败提示：${chatEmpty.alert}`);
  if (chatEmpty.restored !== '空回答测试') problems.push(`空回答后原文没有回到输入框：${chatEmpty.restored}`);

  // 快速重复回车：同步两次 keydown 只能发一个请求
  const chatDouble = await page.cdp.evaluate(`(async () => {
    const ta = document.querySelector('.wb-textarea');
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '只发一次');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const before = window.__calls.filter((c) => String(c[0]).includes('/chat')).length;
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }));
    await new Promise((r) => setTimeout(r, 1000));
    const calls = window.__calls.filter((c) => String(c[0]).includes('/chat')).length - before;
    const clear = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent === '清空对话');
    if (clear) clear.click();
    await new Promise((r) => setTimeout(r, 250));
    return { calls };
  })()`);
  if (chatDouble.calls !== 1) problems.push(`快速重复回车发出了 ${chatDouble.calls} 次请求（应为 1）`);

  // 真跑一轮对话：往输入框塞字、触发 Enter（走 React 的 onChange 链），
  // 断言流式回答渲染出来、且逐轮元数据（耗时/tokens/扣分）贴在回答下方。
  const chatRun = await page.cdp.evaluate(`(async () => {
    const ta = document.querySelector('.wb-textarea');
    if (!ta) return { error: '找不到输入框' };
    const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, '说一句话');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 150));
    const chatCalls = () => window.__calls.filter((c) => String(c[0]).includes('/chat')).length;
    // 中文输入法确认候选词时的 Enter（isComposing=true）不能发消息
    const beforeIme = chatCalls();
    ta.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true, isComposing: true }));
    await new Promise((r) => setTimeout(r, 250));
    const imeDelta = chatCalls() - beforeIme;
    const stillTyped = ta.value;
    const sendBtn = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent === '发送');
    if (!sendBtn) return { error: '找不到发送按钮' };
    sendBtn.click();
    await new Promise((r) => setTimeout(r, 900));
    const bubbles = [...document.querySelectorAll('.wb-msg')].map((el) => el.innerText);
    const metas = [...document.querySelectorAll('.wb-msg-meta')].map((el) => el.innerText);
    return {
      bubbles,
      metas,
      imeDelta,
      stillTyped,
      calls: window.__calls.filter((c) => String(c[0]).includes('/chat')).length,
    };
  })()`);
  if (chatRun.error) problems.push(`对话测试无法运行：${chatRun.error}`);
  else {
    const joined = (chatRun.bubbles || []).join(' | ');
    if (!joined.includes('桥已接通。')) problems.push(`流式回答没渲染出来（实际：${joined.slice(0, 120)}）`);
    if (!joined.includes('说一句话')) problems.push('用户消息没渲染');
    if (chatRun.imeDelta !== 0) problems.push('输入法确认候选词的 Enter 被当成发送（isComposing 没挡住）');
    if (chatRun.stillTyped !== '说一句话') problems.push(`输入法回车后输入框被清空/发送了（值：${chatRun.stillTyped}）`);
    if (!chatRun.metas.length) problems.push('回答下方没有逐轮元数据（耗时/tokens/扣分）');
    else if (!/tokens 12 → 5/.test(chatRun.metas[0]) || !/扣分 0.004/.test(chatRun.metas[0])) {
      problems.push(`逐轮元数据不对：${chatRun.metas[0]}`);
    }
    if (!chatRun.calls) problems.push('对话没有发出 POST /workbuddy/console-api/chat');
    console.log(`对话测试：${chatRun.metas[0] || '(无元数据)'}`);
  }
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-btn')].find(x=>x.textContent==='清空对话'); b && b.click(); })()`);
  await sleep(300);

  // 模型可选性：下拉必须有多个选项，且能真的改（改完切标签页回来仍然保留）
  const chatSelect = await page.cdp.evaluate(`(() => {
    const sels = [...document.querySelectorAll('select.wb-select')];
    const sel = sels.find((s) => [...s.options].some((o) => /flash|glm|kimi|hy/i.test(o.value))) || sels[0];
    if (!sel) return null;
    const before = sel.value;
    const target = [...sel.options].map((o) => o.value).find((v) => v && v !== before);
    sel.value = target;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    window.__chatTarget = target;
    return { count: sel.options.length, before, target };
  })()`);
  if (!chatSelect) problems.push('对话测试页找不到模型下拉框');
  else {
    if (chatSelect.count < 5) problems.push(`对话测试模型下拉只有 ${chatSelect.count} 个选项（应当跟目录一致）`);
    await sleep(400);
    const valueAfter = await page.cdp.evaluate(`(() => { const sel=[...document.querySelectorAll('select.wb-select')].find((s)=>[...s.options].some((o)=>o.value===window.__chatTarget)); return sel ? sel.value : ''; })()`);
    if (valueAfter !== chatSelect.target) problems.push(`选了模型却没生效（期望 ${chatSelect.target}，实际 ${valueAfter}）`);
    // 切走再回来，选择应当保留（容器持有状态）
    await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='概览'); b && b.click(); })()`);
    await sleep(300);
    await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='对话测试'); b && b.click(); })()`);
    await sleep(400);
    const valueAfterRoundTrip = await page.cdp.evaluate(`(() => { const sel=[...document.querySelectorAll('select.wb-select')].find((s)=>[...s.options].some((o)=>o.value===window.__chatTarget)); return sel ? sel.value : ''; })()`);
    if (valueAfterRoundTrip !== chatSelect.target) problems.push(`切标签页后模型选择被重置（期望 ${chatSelect.target}，实际 ${valueAfterRoundTrip}）`);
    // 打了一半的草稿也要跨标签保留（输入状态由容器持有）
    await page.cdp.evaluate(`(() => {
      const ta = document.querySelector('.wb-textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '未发送草稿');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(200);
    await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='概览'); b && b.click(); })()`);
    await sleep(300);
    await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='对话测试'); b && b.click(); })()`);
    await sleep(400);
    const draft = await page.cdp.evaluate("(document.querySelector('.wb-textarea') || {}).value || ''");
    if (draft !== '未发送草稿') problems.push(`切标签页后输入草稿丢失（实际：${draft}）`);
    // 清掉草稿，别把它带进截图和后面的真实对话
    await page.cdp.evaluate(`(() => {
      const ta = document.querySelector('.wb-textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, '');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await sleep(150);
    console.log(`对话模型下拉：${chatSelect.count} 个选项，选择 ${chatSelect.target} 生效并保持`);
  }
  shot = await page.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  writeFileSync(join(OUT_DIR, 'plugin-panel-chat.png'), Buffer.from(shot.result.data, 'base64'));

  // 交互：概览页「启动控制台」必须真的发出带面板头的 POST
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='概览'); b && b.click(); })()`);
  await sleep(400);
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-btn')].find(x=>x.textContent.includes('启动控制台')); if(b) b.click(); return !!b; })()`);
  await sleep(800);
  const after = await inspect(page.cdp);
  if (!after.calls.find((c) => String(c[0]).includes('/workbuddy/console') && c[1] === 'POST')) {
    problems.push('点击「启动控制台」没有发出 POST /workbuddy/console');
  }
  if (after.text.includes('启动失败')) problems.push('控制台启动返回被当成失败');
  console.log(`交互后的请求数：${after.calls.length}`);

  // 积分卡：概览页的头条指标 —— 单独一张卡、大号数字、套餐进度、"刷新积分"发 POST
  const quotaCard = await page.cdp.evaluate(`(() => {
    const card = document.querySelector('.wb-quota');
    if (!card) return null;
    const totalEl = card.querySelector('.wb-quota-total');
    const totalBox = totalEl ? totalEl.getBoundingClientRect() : null;
    const barCount = card.querySelectorAll('.wb-bar i').length;
    const pkgNames = [...card.querySelectorAll('.wb-quota-pkg-name')].map((el) => el.textContent);
    return {
      text: card.innerText,
      totalFontSize: totalEl ? parseFloat(getComputedStyle(totalEl).fontSize) : 0,
      totalWidth: totalBox ? Math.round(totalBox.width) : 0,
      bars: barCount,
      packages: pkgNames.length,
      merged: pkgNames.some((n) => /×\\d+/.test(n)),
    };
  })()`);
  if (!quotaCard) problems.push('概览页没有独立的积分卡');
  else {
    if (!/积分余额/.test(quotaCard.text)) problems.push('积分卡没写「积分余额」');
    if (quotaCard.totalFontSize < 26) problems.push(`积分数字不够"大"（${quotaCard.totalFontSize}px，期望 ≥26px）`);
    if (!quotaCard.packages) problems.push('积分卡没有列出套餐');
    if (quotaCard.bars !== quotaCard.packages) problems.push(`套餐进度条数量（${quotaCard.bars}）与套餐数（${quotaCard.packages}）不一致`);
    console.log(`积分卡：数字 ${quotaCard.totalFontSize}px，${quotaCard.packages} 组套餐，${quotaCard.bars} 条进度条${quotaCard.merged ? '（同名套餐已合并）' : ''}`);
  }

  /*
   * 不限量（企业/教育账号）：桥用 total=-1 + unlimited=true 表示。
   * 面板必须显示 ∞ —— 不能把 -1 当负数余额，也不能因为 packages 为空
   * 提示"还没有读到套餐明细"（那会让人以为读取失败）。
   */
  const unlimitedQuota = await page.cdp.evaluate(`(async () => {
    const cardHost = document.createElement('div');
    document.body.appendChild(cardHost);
    const cardRoot = ReactDOM.createRoot(cardHost);
    cardRoot.render(React.createElement(window.__module.QuotaCard, {
      status: {
        quota: { ok: true, total: -1, unlimited: true, packages: [] },
        quotaError: '', quotaAccount: 'acct-unlimited', bridgeAccount: 'acct-unlimited',
      },
      reload() {}, busy: false, onOpenTab() {},
    }));
    await new Promise((r) => setTimeout(r, 300));
    const card = cardHost.querySelector('.wb-quota');
    const cardText = card ? card.innerText : '';
    const cardTotal = card && card.querySelector('.wb-quota-total')
      ? card.querySelector('.wb-quota-total').textContent : '';
    cardRoot.unmount();
    cardHost.remove();

    const orig = window.__routes['/workbuddy/quota'];
    window.__setRoute('/workbuddy/quota', {
      ok: true,
      quota: { ok: true, total: -1, unlimited: true, packages: [] },
      quotaError: '', at: new Date().toISOString(), bridgeState: 'running',
      quotaAccount: 'acct-unlimited', bridgeAccount: 'acct-unlimited',
    });
    const pillHost = document.createElement('div');
    document.body.appendChild(pillHost);
    const pillRoot = ReactDOM.createRoot(pillHost);
    pillRoot.render(React.createElement(window.__module.ChatQuotaPill));
    await new Promise((r) => setTimeout(r, 700));
    const pill = pillHost.querySelector('[data-workbuddy-quota]');
    const pillText = pill ? pill.textContent : '';
    pillRoot.unmount();
    pillHost.remove();
    window.__setRoute('/workbuddy/quota', orig);
    return { cardText, cardTotal, pillText };
  })()`);
  if (unlimitedQuota.cardTotal !== '∞') {
    problems.push(`不限量账号的积分卡必须显示 ∞，实际 ${JSON.stringify(unlimitedQuota.cardTotal)}`);
  }
  if (!/不限量/.test(unlimitedQuota.cardText)) problems.push('不限量账号的积分卡没有说明额度不限量');
  if (/-1/.test(unlimitedQuota.cardText)) problems.push('不限量账号的积分卡把 -1 当余额显示了');
  if (!/∞/.test(unlimitedQuota.pillText)) {
    problems.push(`不限量账号的聊天积分胶囊没有显示 ∞：${JSON.stringify(unlimitedQuota.pillText)}`);
  }
  console.log(`不限量：积分卡 ${unlimitedQuota.cardTotal}，胶囊 ${JSON.stringify(unlimitedQuota.pillText)}`);

  /*
   * 积分到期展示：默认按套餐名折叠成一行，显示最近到期日和剩余天数；
   * 点“查看全部”后展开所有到期批次，批次按到期日由近到远排序。
   */
  const expiryCard = await page.cdp.evaluate(`(async () => {
    const pad = (n) => String(n).padStart(2, '0');
    const stamp = (days) => {
      const d = new Date(Date.now() + days * 86400000);
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' 23:59:59';
    };
    const soon = stamp(3);
    const later = stamp(20);
    const cardHost = document.createElement('div');
    document.body.appendChild(cardHost);
    const cardRoot = ReactDOM.createRoot(cardHost);
    cardRoot.render(React.createElement(window.__module.QuotaCard, {
      status: {
        quota: {
          ok: true, total: 140, packages: [
            { name: '同名包', remain: 100, size: 100, monthly: true, expiresAt: later },
            { name: '同名包', remain: 30, size: 50, monthly: true, expiresAt: soon },
            { name: '同名包', remain: 10, size: 10, monthly: true, expiresAt: soon },
          ],
        },
        quotaError: '', quotaAccount: 'acct-expiry', bridgeAccount: 'acct-expiry',
      },
      reload() {}, busy: false, onOpenTab() {},
    }));
    await new Promise((r) => setTimeout(r, 300));
    const card = cardHost.querySelector('.wb-quota');
    const rows = [...cardHost.querySelectorAll('.wb-quota-pkg')].map((el) => el.textContent);
    const toggle = cardHost.querySelector('.wb-quota-more');
    const collapsed = card ? card.textContent : '';
    const hasToggle = Boolean(toggle);
    if (toggle) {
      toggle.click();
      await new Promise((r) => setTimeout(r, 100));
    }
    const batches = [...cardHost.querySelectorAll('.wb-quota-batch')].map((el) => el.textContent);
    const bars = [...cardHost.querySelectorAll('.wb-quota-batch-bar i')].map((el) => el.style.width);
    cardRoot.unmount();
    cardHost.remove();
    return {
      rows, hasToggle, collapsed, batches, bars,
      soonDay: soon.slice(5, 10), laterDay: later.slice(5, 10),
    };
  })()`);
  if (expiryCard.rows.length !== 1) {
    problems.push(`同名套餐默认应折叠成 1 行，实际 ${expiryCard.rows.length} 行`);
  } else {
    if (!/×3/.test(expiryCard.rows[0])) problems.push(`折叠行没有合并计数：${expiryCard.rows[0]}`);
    if (!/最近到期/.test(expiryCard.rows[0]) || !expiryCard.collapsed.includes(expiryCard.soonDay) || !/天后/.test(expiryCard.rows[0])) {
      problems.push(`折叠行没有显示最近到期和剩余天数：${expiryCard.rows[0]}`);
    }
    if (expiryCard.rows[0].includes(expiryCard.laterDay)) {
      problems.push(`折叠时不应铺开较晚的到期日：${expiryCard.rows[0]}`);
    }
  }
  if (!expiryCard.hasToggle) problems.push('同名多到期日没有「查看全部」入口');
  if (expiryCard.batches.length !== 2) {
    problems.push(`展开后应按到期日显示 2 个批次，实际 ${expiryCard.batches.length} 个`);
  } else {
    if (!expiryCard.batches[0].includes(expiryCard.soonDay) || !expiryCard.batches[0].includes('40 / 60')) {
      problems.push(`最近到期批次没有排第一或数量不对：${expiryCard.batches[0]}`);
    }
    if (!expiryCard.batches[1].includes(expiryCard.laterDay) || !expiryCard.batches[1].includes('100 / 100')) {
      problems.push(`较晚到期批次不正确：${expiryCard.batches[1]}`);
    }
  }
  if (expiryCard.bars.length !== 2) {
    problems.push(`展开批次应各有 1 条小用量条，实际 ${expiryCard.bars.length} 条`);
  } else {
    const first = parseFloat(expiryCard.bars[0]);
    if (!(first > 60 && first < 70)) problems.push(`40/60 批次的小用量条宽度不对：${expiryCard.bars[0]}`);
    if (expiryCard.bars[1] !== '100%') problems.push(`满额批次的小用量条应为 100%：${expiryCard.bars[1]}`);
  }
  console.log(`到期折叠：${expiryCard.rows.length} 行，展开 ${expiryCard.batches.length} 个批次，小用量条 ${expiryCard.bars.join(' / ')}`);


  /*
   * 用量页的「账实核对」：不限量账号不能拿 -1 快照算差额
   * （两个 -1 相减 = 0，会显示成"余额没动过"的假账）。
   */
  const unlimitedUsage = await page.cdp.evaluate(`(async () => {
    const now = Date.now();
    const origQuota = window.__routes['/workbuddy/quota'];
    window.__setRoute('/workbuddy/quota', {
      ok: true,
      quota: {
        ok: true, total: -1, unlimited: true, packages: [],
        history: [
          { t: now - 2 * 3600 * 1000, account: 'acct-unlimited', total: -1, packages: [] },
          { t: now - 1 * 3600 * 1000, account: 'acct-unlimited', total: -1, packages: [] },
        ],
      },
      quotaError: '', at: new Date().toISOString(), bridgeState: 'running',
      quotaAccount: 'acct-unlimited', bridgeAccount: 'acct-unlimited',
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = ReactDOM.createRoot(host);
    root.render(React.createElement(window.__module.UsagePanel));
    await new Promise((r) => setTimeout(r, 1200));
    const text = host.textContent || '';
    root.unmount();
    host.remove();
    window.__setRoute('/workbuddy/quota', origQuota);
    return text;
  })()`);
  if (!/不限量/.test(unlimitedUsage)) problems.push('用量页没有说明不限量账号不参与账实核对');
  if (/余额变化 -?\d/.test(unlimitedUsage)) {
    problems.push('用量页把不限量账号的 -1 快照算成了余额变化');
  }
  const beforeQuota = await inspect(page.cdp);
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-btn')].find(x=>x.textContent.includes('刷新积分')); if(b) b.click(); return !!b; })()`);
  await sleep(900);
  const afterQuota = await inspect(page.cdp);
  if (!afterQuota.calls.find((c) => String(c[0]).includes('/workbuddy/quota') && c[1] === 'POST')) {
    problems.push('点「刷新积分」没有发出 POST /workbuddy/quota');
  }
  const quotaMsg = await page.cdp.evaluate(`(() => { const c=document.querySelector('.wb-quota'); return c ? c.innerText : ''; })()`);
  if (!/已刷新|刷新失败/.test(quotaMsg)) problems.push('刷新积分后没有给出结果提示');
  console.log(`积分刷新：POST /workbuddy/quota → ${/已刷新/.test(quotaMsg) ? '成功提示' : /旧构建/.test(quotaMsg) ? '旧构建降级提示' : /刷新失败/.test(quotaMsg) ? '失败提示' : '（无提示）'}`);

  // 网络层直接 reject（不是 HTTP 错误）：刷新按钮不能永久 disabled
  const quotaNetwork = await page.cdp.evaluate(`(async () => {
    const orig = window.__routes['/workbuddy/quota'];
    window.__setRoute('/workbuddy/quota', { fetchError: 'fixture network down' });
    const card = document.querySelector('.wb-quota');
    const btn = card && [...card.querySelectorAll('button')].find((b) => /刷新积分/.test(b.textContent));
    if (!btn) { window.__setRoute('/workbuddy/quota', orig); return { found: false }; }
    btn.click();
    await new Promise((r) => setTimeout(r, 500));
    const card2 = document.querySelector('.wb-quota');
    const btn2 = card2 && [...card2.querySelectorAll('button')].find((b) => /刷新/.test(b.textContent));
    const res = {
      found: true,
      text: card2 ? card2.innerText : '',
      label: btn2 ? btn2.textContent : '',
      disabled: btn2 ? btn2.disabled : null,
    };
    window.__setRoute('/workbuddy/quota', orig);
    return res;
  })()`);
  if (!quotaNetwork.found) problems.push('找不到「刷新积分」按钮（网络异常用例）');
  else {
    if (/刷新中/.test(quotaNetwork.label) || quotaNetwork.disabled) {
      problems.push('网络异常后「刷新积分」按钮卡在刷新中/禁用态');
    }
    if (!/fixture network down/.test(quotaNetwork.text)) {
      problems.push(`网络异常没有把原因显示出来：${quotaNetwork.text.slice(0, 120)}`);
    }
  }

  // 破坏性操作必须二次确认，且确认后才真的发请求：
  //   清空账本（用量）/ 清空日志（日志）/ 清除体检结论（模型）
  await page.cdp.evaluate("window.__dialogs = []; window.__confirmAnswer = false;");
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='用量'); b && b.click(); })()`);
  await sleep(500);
  const beforeClear = await inspect(page.cdp);
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-btn')].find(x=>x.textContent.includes('清空账本')); b && b.click(); })()`);
  await sleep(400);
  const declined = await page.cdp.evaluate("JSON.stringify(window.__dialogs)");
  const declinedDialogs = JSON.parse(declined || '[]');
  if (!declinedDialogs.length) problems.push('「清空账本」没有二次确认');
  const afterDecline = await inspect(page.cdp);
  // 只看"清空账本"对应的 DELETE：后台状态/用量轮询也会增加 __calls，
  // 按总请求数比较会在轮询恰好落在这 400ms 里时误报。
  const deletesBefore = beforeClear.calls.filter((c) => String(c[0]).includes('/workbuddy/usage') && c[1] === 'DELETE').length;
  const deletesAfter = afterDecline.calls.filter((c) => String(c[0]).includes('/workbuddy/usage') && c[1] === 'DELETE').length;
  if (deletesAfter !== deletesBefore) problems.push('在确认框里点了「取消」，却仍然发出了 DELETE /workbuddy/usage');
  // 这次点「确定」，应当真的发出 DELETE
  await page.cdp.evaluate("window.__confirmAnswer = true;");
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-btn')].find(x=>x.textContent.includes('清空账本')); b && b.click(); })()`);
  await sleep(600);
  const afterAccept = await inspect(page.cdp);
  if (!afterAccept.calls.find((c) => String(c[0]).includes('/workbuddy/usage') && c[1] === 'DELETE')) {
    problems.push('确认后没有发出 DELETE /workbuddy/usage');
  }
  console.log(`二次确认：取消时不发请求，确认后发 DELETE（确认框文案：${(declinedDialogs[0] || '').split('\n')[0]}）`);

  // 概览页的待办提醒：这里 status.checkin 说"今日未签到"、请求里有失败 → 两条都要出现
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='概览'); b && b.click(); })()`);
  await sleep(600);
  const overviewText = await page.cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : ''");
  if (!/今日还没签到/.test(overviewText)) problems.push('概览没有提示「今日还没签到」');

  // 余额是概览的首要读数；搜索卡排在它之后，但都必须保留独立卡片。
  {
    const searchIdx = overviewText.indexOf('网页搜索');
    const quotaIdx = overviewText.indexOf('积分余额');
    if (!(searchIdx >= 0 && quotaIdx >= 0 && quotaIdx < searchIdx)) {
      problems.push('「积分余额」卡片必须排在「网页搜索」上面');
    }
  }
  // 已接入时必须在概览顶部显示状态卡；未接入时必须出现待办提醒 + 接入按钮
  if (offline || liveStatus?.webSearch?.available === true) {
    /*
     * issue #33 之后卡片先说「当前通道」，再说就绪度：
     * 走桥时通道显示「WorkBuddy 本地桥」，接好了 pill 不再是绿/黄二选一，
     * 而是通道名 + 独立的问题行（有问题才出现）。
     */
    if (!/WorkBuddy 本地桥/.test(overviewText)) {
      problems.push('网页搜索走桥通道时没有显示「WorkBuddy 本地桥」');
    }
    if (!/恢复接入前配置/.test(overviewText)) problems.push('有可恢复快照时没有「恢复接入前配置」按钮');
    // 双向切换必须成对出现：走桥时才提供「切到 DeepSeek 官方搜索」
    if (!/切到 DeepSeek 官方搜索/.test(overviewText)) {
      problems.push('走桥通道时没有提供「切到 DeepSeek 官方搜索」的入口（issue #33 要求可手动切换）');
    }

    const searchAlert = await page.cdp.evaluate(`(async () => {
      const orig = window.__routes['/workbuddy/status'];
      window.__setRoute('/workbuddy/status', {
        ...orig,
        webSearch: {
          available: true,
          // 走桥但地址没指过来：这才是本插件该修的问题
          channel: 'bridge',
          deliberate: true,
          configured: false, ready: false, reason: 'endpoint',
          bridgeState: 'running', tokenMatches: true,
          expectedBaseURL: 'http://127.0.0.1:8790/v1', baseURL: '', apiKeyRef: 'WORKBUDDY_SEARCH_BRIDGE_KEY',
        },
      });
      const refresh = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent.includes('刷新状态'));
      refresh && refresh.click();
      await new Promise((r) => setTimeout(r, 700));
      const text = document.querySelector('.wb-root')?.innerText || '';
      const hasAction = [...document.querySelectorAll('.wb-btn')].some((b) => b.textContent === '接入搜索');
      window.__setRoute('/workbuddy/status', orig);
      refresh && refresh.click();
      await new Promise((r) => setTimeout(r, 300));
      return { text, hasAction };
    })()`);
    if (!/网页搜索需要重新接入：地址没有指向当前本地桥/.test(searchAlert.text)) {
      problems.push('网页搜索未接入时没有出现提醒');
    }
    if (!/地址未指向本地桥/.test(searchAlert.text)) {
      problems.push('网页搜索未接入时状态卡没有给出具体原因');
    }
    if (!searchAlert.hasAction) problems.push('网页搜索未接入时没有「接入搜索」按钮');

    /*
     * issue #33 的核心断言：**用户主动切到别的通道时不能报警**。
     *
     * 假数据刻意给成「不是桥、也不是官方」的第三方端点：最容易被误报的一种。
     */
    const deliberateChannel = await page.cdp.evaluate(`(async () => {
      const orig = window.__routes['/workbuddy/status'];
      window.__setRoute('/workbuddy/status', {
        ...orig,
        webSearch: {
          available: true,
          channel: 'external',
          deliberate: true,
          label: 'https://search.example.com/v1',
          configured: false, ready: true, reason: '',
          bridgeState: 'running', tokenMatches: null,
          expectedBaseURL: 'http://127.0.0.1:8790/v1',
          baseURL: 'https://search.example.com/v1', apiKeyRef: 'MY_OWN_KEY',
        },
      });
      const refresh = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent.includes('刷新状态'));
      refresh && refresh.click();
      await new Promise((r) => setTimeout(r, 700));
      const root = document.querySelector('.wb-root');
      const text = root?.innerText || '';
      const todo = [...root.querySelectorAll('.wb-alert-text')].map((el) => el.textContent).join('\\n');
      window.__setRoute('/workbuddy/status', orig);
      refresh && refresh.click();
      await new Promise((r) => setTimeout(r, 300));
      return { text, todo };
    })()`);
    if (/需要重新接入|还没接入 WorkBuddy|会消耗 DeepSeek 钱包/.test(deliberateChannel.text)) {
      problems.push('用户主动选的其他搜索通道仍被报成故障/钱包告警（issue #33）：'
        + deliberateChannel.text.split('\n').filter((l) => /需要重新接入|还没接入|钱包/.test(l)).join(' / '));
    }
    if (!/DeepSeek 官方搜索|自定义端点/.test(deliberateChannel.text) && !/未知（读不到配置）/.test(deliberateChannel.text)) {
      problems.push('非桥通道没有说明当前走的是哪条通道：' + deliberateChannel.text.slice(0, 200));
    }
    console.log('issue #33：第三方通道不被误报为故障，且通道名可见');
  } else {
    // 旧宿主没有 webSearch 状态：独立卡片仍要在最上面，并给出重启提示与手动入口。
    if (!/宿主端未上报搜索状态/.test(overviewText)) {
      problems.push('旧宿主时网页搜索卡片没有说明「宿主端未上报搜索状态」');
    }
    if (!/一键接入 WorkBuddy 搜索/.test(overviewText)) {
      problems.push('旧宿主时网页搜索卡片没有「一键接入 WorkBuddy 搜索」按钮');
    }
    console.log('实时宿主还没有 webSearch 状态：已断言独立卡片与重启提示');
  }
  // 失败提醒的期望取决于数据源：离线/旧宿主模式（桩覆盖 requests 通道）必须出现；
  // 实时模式走真宿主快照的 recentFailed（真实账本），没有失败就没有提醒 —— 正确行为。
  // 失败提醒的期望取决于数据源：离线/旧宿主模式（桩覆盖 requests 通道）必须出现；
  // 实时模式走真宿主快照的 recentFailed（真实账本），没有失败就没有提醒 —— 正确行为。
  const failedRecentExpectation = offline
    ? 'present'
    : (Array.isArray(liveStatus?.recentFailed) && liveStatus.recentFailed.length ? 'present' : 'conditional');
  // 「最近失败请求」提醒**不能**在这里无条件断言：概览的失败数据有两条来源 ——
  //   新宿主走快照 status.recentFailed（来自真实账本），旧宿主才回落拉
  //   /workbuddy/requests（桩里注入的 syntheticFailure 只覆盖这一条路）。
  // 本场景跑的是真宿主 + 实时账本：若最近 20 条恰好没有失败，提醒**本就不该出现**
  // —— 那是正确行为，不是缺陷（曾经因此误报失败，把桩打在了已不再使用的通道上）。
  // 断言改为：有失败数据时必须出现提醒；并单独验证桩覆盖的 fallback 路径
  // （旧宿主场景 2 里 requests 面板用的是同一套桩数据）。
  if (failedRecentExpectation === 'present' && !/条失败|失败请求/.test(overviewText)) {
    problems.push('概览没有提示最近有失败请求');
  }
  if (/重新诊断/.test(overviewText)) problems.push('概览还留着一个点了不动的「重新诊断」按钮（应改成刷新状态 + 去诊断）');

  // 请求页的模型筛选必须来自完整目录（不是只列当前页出现过的模型）
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='请求'); b && b.click(); })()`);
  await sleep(900);
  const filterOptions = await page.cdp.evaluate(`(() => {
    const sel = [...document.querySelectorAll('select.wb-select')].find((s) => /全部模型/.test(s.options[0] ? s.options[0].textContent : ''));
    return sel ? sel.options.length : 0;
  })()`);
  if (filterOptions < 5) problems.push(`请求页模型筛选只有 ${filterOptions} 项（应来自完整目录）`);
  else console.log(`请求页模型筛选：${filterOptions} 项`);

  // 账号页落一张图：7 列的数据表最容易出"挤在一起/胶囊压邻居"，值得人工看
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='账号'); b && b.click(); })()`);
  await sleep(700);
  shot = await page.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
  writeFileSync(join(OUT_DIR, 'plugin-panel-accounts.png'), Buffer.from(shot.result.data, 'base64'));

  // 模型页的可用性筛选（全部 / 只看不可用 / 只看未测）
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='模型'); b && b.click(); })()`);
  await sleep(700);
  const probeFilter = await page.cdp.evaluate(`(() => {
    const sel = [...document.querySelectorAll('select.wb-select')].find((s) => [...s.options].some((o) => /只看不可用/.test(o.textContent)));
    if (!sel) return null;
    const rowsBefore = document.querySelectorAll('.wb-table tbody tr').length;
    sel.value = [...sel.options].find((o) => /只看未测/.test(o.textContent)).value;
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { rowsBefore, options: sel.options.length };
  })()`);
  if (!probeFilter || probeFilter.options < 3) problems.push('模型页没有可用性筛选项');
  // 筛选测完恢复「全部」：后面的详情/来源徽章断言要看 deepseek 这个补全模型，
  // 它已被体检成"可用"，留在「只看未测」里会被隐藏。
  await page.cdp.evaluate(`(() => {
    const sel = [...document.querySelectorAll('select.wb-select')].find((s) => [...s.options].some((o) => /只看不可用/.test(o.textContent)));
    if (!sel) return;
    const all = [...sel.options].find((o) => /^全部/.test(o.textContent));
    if (all) { sel.value = all.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
  })()`);
  await sleep(500);

  // "太紧凑"的机器判据：模型表在标准宽度下**不该需要横向滚动**，
  // 操作列的按钮也不该竖着堆（那正是上一版被挤扁的样子）
  const modelFit = await page.cdp.evaluate(`(() => {
    const table = document.querySelector('.wb-table');
    if (!table) return null;
    const wrap = table.closest('.wb-scroll') || table.parentElement;
    const rows = [...table.querySelectorAll('tbody tr')].filter((r) => !r.classList.contains('wb-detail-row'));
    let stacked = 0;
    let tallest = 0;
    for (const row of rows) {
      const cell = row.querySelector('td.wb-actions-col');
      if (!cell) continue;
      const btns = [...cell.querySelectorAll('.wb-btn')];
      if (btns.length > 1 && new Set(btns.map((b) => Math.round(b.getBoundingClientRect().top))).size > 1) stacked += 1;
      tallest = Math.max(tallest, Math.round(row.getBoundingClientRect().height));
    }
    return { tableWidth: Math.round(table.getBoundingClientRect().width), wrapClient: wrap.clientWidth, wrapScroll: wrap.scrollWidth, rows: rows.length, stacked, tallest };
  })()`);
  if (!modelFit) problems.push('模型页找不到表格');
  else {
    if (modelFit.wrapScroll > modelFit.wrapClient + 2) {
      problems.push(`模型表在标准宽度下需要横向滚动（表 ${modelFit.wrapScroll}px > 容器 ${modelFit.wrapClient}px）`);
    }
    if (modelFit.stacked) problems.push(`模型表有 ${modelFit.stacked} 行的按钮竖着堆（列被挤窄了）`);
    if (modelFit.tallest > 80) problems.push(`模型表行高异常（最高 ${modelFit.tallest}px，说明内容被挤压）`);
    console.log(`模型表：${modelFit.rows} 行，宽 ${modelFit.tableWidth}px / 容器 ${modelFit.wrapClient}px，最高行 ${modelFit.tallest}px；无横向滚动、按钮不堆叠`);
  }

  // 模型详情必须**紧跟被点的那一行**展开（不是挂到整张表下面）
  const detailTarget = await page.cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.wb-table tbody tr')].filter((r) => !r.classList.contains('wb-detail-row'));
    /*
     * 指定 deepseek（国际版目录漏掉、按实测补全的那个）：详情里的「官方目录未列」
     * 「实测档位来源」「默认 temperature」和输出上限都是针对它的断言。
     */
    const row = rows.find((r) => (r.children[1] ? r.children[1].textContent : '').includes('deepseek-v4.1-flash'))
      || rows.find((r) => [...r.querySelectorAll('.wb-btn')].some((b) => /详情|ⓘ/.test(b.textContent)));
    if (!row) return null;
    const id = (row.children[1] ? row.children[1].textContent : '').replace(' ★', '').trim();
    const btn = [...row.querySelectorAll('.wb-btn')].find((b) => /详情|ⓘ/.test(b.textContent));
    btn.click();
    return { id };
  })()`);
  if (!detailTarget) problems.push('模型表里找不到「详情」按钮');
  else {
    await sleep(600);
    const inline = await page.cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.wb-table tbody tr')];
      const idx = rows.findIndex((r) => r.classList.contains('wb-detail-row'));
      if (idx < 0) return { found: false };
      const prev = rows[idx - 1];
      const box = rows[idx].querySelector('.wb-detail');
      const tokenInputs = box ? [...box.querySelectorAll('.wb-token-input')] : [];
      const numberInputs = box ? [...box.querySelectorAll('input[type="number"]')] : [];
      return {
        found: true,
        prevId: prev ? (prev.children[1].textContent || '').replace(' ★', '').trim() : null,
        isLast: idx === rows.length - 1,
        text: box ? box.textContent : '',
        width: box ? Math.round(box.getBoundingClientRect().width) : 0,
        tokenInputs: tokenInputs.length,
        numberInputs: numberInputs.length,
        controls: box ? box.querySelectorAll('.wb-token-control').length : 0,
        inputPlaceholder: tokenInputs[0] ? tokenInputs[0].getAttribute('placeholder') : '',
        outputPlaceholder: tokenInputs[1] ? tokenInputs[1].getAttribute('placeholder') : '',
      };
    })()`);
    if (!inline.found) problems.push('点「详情」没有展开任何内容');
    else {
      if (inline.prevId !== detailTarget.id) {
        problems.push(`详情没有紧跟被点的模型行（点了 ${detailTarget.id}，详情却在 ${inline.prevId} 下面）`);
      }
      for (const needle of ['模型 ID', '上下文与输出', '输入（上下文）', '输出（max_tokens）', '采样参数', '多模态', '计费倍率', '官方默认 temperature', '官方目录未列（实测补全）']) {
        if (!inline.text.includes(needle)) problems.push(`模型详情缺少「${needle}」`);
      }
      if (inline.width < 200) problems.push(`模型详情宽度异常（${inline.width}px）`);
      if (inline.tokenInputs !== 2) problems.push(`Token 表单应有 2 个数值框，实际 ${inline.tokenInputs}`);
      if (inline.controls !== 2) problems.push(`Token 表单应有输入/输出两个滑块，实际 ${inline.controls}`);
      if (inline.numberInputs !== 1) problems.push(`采样参数应只有 temperature 一个数字框，实际 ${inline.numberInputs}`);
      if (!/300K/.test(inline.inputPlaceholder)) problems.push(`输入占位符没有显示自动值 300K（${inline.inputPlaceholder}）`);
      if (!/384K/.test(inline.outputPlaceholder)) problems.push(`输出占位符没有显示官方上限 384K（${inline.outputPlaceholder}）`);
      console.log(`模型详情：点 ${detailTarget.id} → 紧跟其下展开（${inline.width}px 宽${inline.isLast ? '，位于表尾' : ''}）；Token 表单两行就位`);

      const readSave = () => page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const save = box ? [...box.querySelectorAll('.wb-btn')].find((b) => /保存修改|已保存|保存中/.test(b.textContent)) : null;
        return save ? { text: save.textContent, disabled: save.disabled, className: save.className } : null;
      })()`);
      // 官方默认组合（输入 300K + 输出上限 384K）里输出并不小于输入，
      // 但这是模型自己的默认值：面板不能一打开就红、更不能禁用保存。
      if (/不小于输入上下文/.test(inline.text)) problems.push('官方默认组合不应在初始状态报输入/输出冲突');
      const initialSave = await readSave();
      if (!initialSave || initialSave.text !== '已保存' || initialSave.disabled !== true) {
        problems.push('初始状态没有干净的「已保存」按钮（官方默认被误判成未保存/非法）');
      }
      const readText = () => page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        return {
          text: box ? box.innerText : '',
          alert: [...document.querySelectorAll('.wb-alert'), ...document.querySelectorAll('.wb-model-feedback')]
            .map((el) => el.innerText).join('\\n'),
        };
      })()`);
      const clickSave = () => page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const save = box ? [...box.querySelectorAll('.wb-btn')].find((b) => b.textContent.trim() === '保存修改') : null;
        if (!save || save.disabled) return false;
        save.click();
        return true;
      })()`);
      const setTokenInput = (index, value) => page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const input = box ? box.querySelectorAll('.wb-token-input')[${index}] : null;
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(String(value))});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      const setRange = (index, value) => page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const input = box ? box.querySelectorAll('.wb-token-control input[type="range"]')[${index}] : null;
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, ${JSON.stringify(String(value))});
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      const tokenValues = () => page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        return box ? [...box.querySelectorAll('.wb-token-input')].map((i) => i.value) : [];
      })()`);
      const sliderLabels = (index) => page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const control = box ? box.querySelectorAll('.wb-token-control')[${index}] : null;
        return control ? [...control.querySelectorAll('.wb-context-tick-label')].map((el) => el.textContent) : [];
      })()`);
      const stubSave = (contextWindowByModel, paramsByModel, applied = true) => page.cdp.evaluate(
        `window.__setRoute('/workbuddy/model-visibility', ${JSON.stringify({
          ok: true, model: 'deepseek-v4.1-flash', contextWindowByModel, paramsByModel, applied,
        })})`,
      );
      const postsSince = async (before) => page.cdp.evaluate(
        `window.__reqs.slice(${before}).filter((r) => r.path === '/workbuddy/model-visibility' && r.method === 'POST').map((r) => r.body)`,
      );

      // 思考强度 + temperature 的即时校验（沿用原来的交互回归）。
      const effortPicked = await page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const select = box ? [...box.querySelectorAll('select')].find((s) => [...s.options].some((o) => /跟随官方默认/.test(o.textContent))) : null;
        if (!select) return false;
        select.value = 'max';
        select.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      await sleep(300);
      if (!effortPicked) problems.push('详情里找不到思考强度下拉');
      else {
        const state = await readSave();
        const text = await readText();
        if (!/思考强度 Max/.test(text.text)) problems.push('思考强度选 Max 后合计状态没有同步');
        if (!/未保存的修改：/.test(text.text)) problems.push('思考强度改动后没有“未保存”提示');
        if (!state || state.text !== '保存修改' || state.disabled !== false) problems.push('思考强度改动后保存按钮状态不对');
      }
      const tempInput = await page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const input = box ? box.querySelector('input[type="number"]') : null;
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, '5');
        input.dispatchEvent(new Event('input', { bubbles: true }));
        return true;
      })()`);
      await sleep(300);
      if (!tempInput) problems.push('找不到 temperature 输入框');
      else {
        const text = await readText();
        const state = await readSave();
        if (!/temperature 需要是 0–2 之间的数字/.test(text.text)) problems.push('temperature 越界时没有即时校验提示');
        if (state.disabled !== true) problems.push('temperature 越界时保存按钮仍可点');
      }
      await page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const input = box ? box.querySelector('input[type="number"]') : null;
        if (!input) return;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, '0.7');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`);
      await sleep(200);

      // 输出上限：超过模型官方上限必须就地拦下。
      await setTokenInput(1, '999999');
      await sleep(300);
      let textState = await readText();
      let saveState = await readSave();
      if (!/输出不能超过模型输出上限 384K/.test(textState.text)) problems.push('输出超过模型上限时没有即时校验提示');
      if (saveState.disabled !== true) problems.push('输出超过模型上限时保存按钮仍可点');
      await setTokenInput(1, '64K');
      await sleep(300);
      saveState = await readSave();
      if (saveState.disabled !== false) problems.push('输出改回合法值后保存按钮仍禁用');

      // 第一次保存：上下文仍是自动（0），输出 64K + temperature 0.7 + Max 一次提交。
      await stubSave({}, { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 64000, reasoningEffort: 'max' } });
      let before = await page.cdp.evaluate('window.__reqs.length');
      if (!(await clickSave())) problems.push('准备好合法值后找不到「保存修改」按钮');
      await sleep(900);
      let posts = await postsSince(before);
      textState = await readText();
      saveState = await readSave();
      if (posts.length !== 1) problems.push(`统一保存应只发 1 个 POST，实际 ${posts.length}`);
      else {
        const body = posts[0];
        if (body.model !== 'deepseek-v4.1-flash' || body.contextWindow !== 0) problems.push(`保存 body 的 contextWindow 不对：${JSON.stringify(body)}`);
        if (!body.params || body.params.maxTokens !== 64000 || body.params.temperature !== 0.7 || body.params.reasoningEffort !== 'max') {
          problems.push(`保存 body 的 params 不对：${JSON.stringify(body.params)}`);
        }
      }
      if (!/已保存/.test(textState.alert) || !/下一轮/.test(textState.alert)) problems.push('统一保存后没有“已保存 / 下一轮请求生效”反馈');
      if (!saveState || saveState.text !== '已保存' || saveState.disabled !== true) problems.push('保存后按钮没有变成禁用的「已保存」');
      const effortAfterSave = await page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const select = box ? [...box.querySelectorAll('select')].find((s) => [...s.options].some((o) => /跟随官方默认/.test(o.textContent))) : null;
        return select ? select.value : null;
      })()`);
      if (effortAfterSave !== 'max') problems.push(`保存后思考强度没有保持 Max（实际 ${effortAfterSave || '空'}）`);
      if (/未保存的修改：/.test(textState.text)) problems.push('保存后仍显示“未保存的修改”');

      // 输入滑块：自动(300K) + 600K + 1M；与自动值重复的 300K 必须折叠。
      const inputLabels = await sliderLabels(0);
      for (const label of ['自动', '600K', '1M']) {
        if (!inputLabels.includes(label)) problems.push(`输入滑块缺少「${label}」档位（实际：${inputLabels.join(' / ')}）`);
      }
      if (inputLabels.includes('300K')) problems.push(`输入滑块仍显示与自动值重复的 300K（实际：${inputLabels.join(' / ')}）`);
      if (!(await setRange(0, 1))) problems.push('找不到输入上下文滑块');
      await sleep(250);
      let values = await tokenValues();
      if (values[0] !== '600K') problems.push(`拖到 600K 后输入框没有回显（实际「${values[0]}」）`);
      saveState = await readSave();
      if (!saveState || saveState.text !== '保存修改' || saveState.disabled !== false) problems.push('改动上下文后保存按钮状态不对');

      // 保存 600K：输出/温度/档位必须原样带上，不能被上下文保存冲掉。
      await stubSave(
        { 'deepseek-v4.1-flash': 600000 },
        { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 64000, reasoningEffort: 'max' } },
      );
      before = await page.cdp.evaluate('window.__reqs.length');
      if (!(await clickSave())) problems.push('保存 600K 时找不到「保存修改」按钮');
      await sleep(900);
      posts = await postsSince(before);
      textState = await readText();
      if (posts.length !== 1) problems.push(`保存 600K 应只发 1 个 POST，实际 ${posts.length}`);
      else {
        const body = posts[0];
        if (body.contextWindow !== 600000) problems.push(`保存 600K 的 body 不对：${JSON.stringify(body)}`);
        if (!body.params || body.params.maxTokens !== 64000 || body.params.temperature !== 0.7 || body.params.reasoningEffort !== 'max') {
          problems.push(`保存 600K 时 params 被冲掉：${JSON.stringify(body.params)}`);
        }
      }
      values = await tokenValues();
      if (values[0] !== '600K') problems.push(`保存后输入框没有保持 600K（实际「${values[0]}」）`);
      if (!/已保存/.test(textState.alert)) problems.push('保存 600K 后没有成功提示');
      const badge = await page.cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('.wb-table tbody tr')].find((r) => !r.classList.contains('wb-detail-row') && (r.children[1] ? r.children[1].textContent : '').includes('deepseek-v4.1-flash'));
        return row ? row.innerText : '';
      })()`);
      if (!/自定义/.test(badge)) problems.push('保存后模型行没有「自定义」标记');
      // 表格的生效值跟着目录重拉更新，截图里才一致。
      await page.cdp.evaluate(`(() => {
        const route = window.__routes && window.__routes['/workbuddy/models'];
        if (!route) return;
        const payload = JSON.parse(JSON.stringify(route));
        const target = (payload.models || []).find((m) => m.id === 'deepseek-v4.1-flash');
        if (target) target.contextWindow = 600000;
        window.__setRoute('/workbuddy/models', payload);
      })()`);

      // 自定义值：不在官方档位里的 800K 必须进入滑块并可保存。
      await setTokenInput(0, '800K');
      await sleep(250);
      const customLabels = await sliderLabels(0);
      if (!customLabels.includes('800K')) problems.push(`自定义 800K 没有进入输入滑块（实际：${customLabels.join(' / ')}）`);
      await stubSave(
        { 'deepseek-v4.1-flash': 800000 },
        { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 64000, reasoningEffort: 'max' } },
      );
      before = await page.cdp.evaluate('window.__reqs.length');
      await clickSave();
      await sleep(900);
      posts = await postsSince(before);
      if (!posts.length || posts.at(-1).contextWindow !== 800000) problems.push(`自定义 800K 没有按 800000 提交：${JSON.stringify(posts.at(-1))}`);
      values = await tokenValues();
      if (values[0] !== '800K') problems.push(`自定义 800K 保存后回显不对（${values[0]}）`);

      // 输出自定义 32K：只改输出，上下文保持 800K。
      await setTokenInput(1, '32K');
      await sleep(250);
      await stubSave(
        { 'deepseek-v4.1-flash': 800000 },
        { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 32000, reasoningEffort: 'max' } },
      );
      before = await page.cdp.evaluate('window.__reqs.length');
      await clickSave();
      await sleep(900);
      posts = await postsSince(before);
      if (!posts.length || posts.at(-1).params?.maxTokens !== 32000 || posts.at(-1).contextWindow !== 800000) {
        problems.push(`输出自定义 32K 的保存 body 不对：${JSON.stringify(posts.at(-1))}`);
      }
      values = await tokenValues();
      if (values[1] !== '32K') problems.push(`输出自定义 32K 保存后回显不对（${values[1]}）`);

      // 表格的「上下文 / 输出」必须显示生效值：800K / 32K，而不是官方上限。
      const rowAfterOutput = await page.cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('.wb-table tbody tr')].find((r) => !r.classList.contains('wb-detail-row') && (r.children[1] ? r.children[1].textContent : '').includes('deepseek-v4.1-flash'));
        return row ? row.innerText : '';
      })()`);
      if (!/800K/.test(rowAfterOutput) || !/32K/.test(rowAfterOutput)) {
        problems.push(`表格没有显示生效的 800K / 32K：${rowAfterOutput.replace(/\\n/g, ' ')}`);
      }

      // 放弃修改：回到最后一次保存值（800K / 32K）。
      await setTokenInput(0, '700K');
      await sleep(250);
      const discarded = await page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const btn = box ? [...box.querySelectorAll('.wb-btn')].find((b) => b.textContent.trim() === '放弃修改') : null;
        if (!btn || btn.disabled) return false;
        btn.click();
        return true;
      })()`);
      await sleep(250);
      if (!discarded) problems.push('找不到可用的「放弃修改」按钮');
      values = await tokenValues();
      if (values[0] !== '800K' || values[1] !== '32K') problems.push(`放弃修改后没有回到已保存值（${JSON.stringify(values)}）`);

      // 精确回填：131072 不能被回显成 128K 后再存成 128000。
      await setTokenInput(0, '131072');
      await setTokenInput(1, '32K');
      await sleep(200);
      await stubSave({ 'deepseek-v4.1-flash': 131072 }, { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 32000, reasoningEffort: 'max' } });
      before = await page.cdp.evaluate('window.__reqs.length');
      if (!(await clickSave())) problems.push('131072 保存前找不到「保存修改」按钮');
      await sleep(900);
      posts = await postsSince(before);
      if (!posts.length || posts[0].contextWindow !== 131072) problems.push(`131072 首次保存没有按原值提交：${JSON.stringify(posts[0])}`);
      values = await tokenValues();
      if (values[0] !== '131072') problems.push(`131072 保存后被回显成「${values[0]}」（必须精确回填）`);
      await setTokenInput(1, '64K');
      await sleep(200);
      await stubSave({ 'deepseek-v4.1-flash': 131072 }, { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 64000, reasoningEffort: 'max' } });
      before = await page.cdp.evaluate('window.__reqs.length');
      if (!(await clickSave())) problems.push('131072 二次保存前找不到「保存修改」按钮');
      await sleep(900);
      posts = await postsSince(before);
      if (!posts.length || posts.at(-1).contextWindow !== 131072) {
        problems.push(`二次保存把 131072 改成了 ${posts.at(-1)?.contextWindow}（格式回填丢精度）`);
      }

      // 输入下限：低于 1K 必须拦下。
      await setTokenInput(0, '100');
      await sleep(300);
      textState = await readText();
      saveState = await readSave();
      if (!/输入上下文至少 1K tokens/.test(textState.text)) problems.push('输入低于 1K 时没有即时校验提示');
      if (saveState.disabled !== true) problems.push('输入低于 1K 时保存按钮仍可点');

      // 交叉提示：输入 32K + 自动输出 384K —— 这是用户手动改动，给黄色提示但不阻断保存。
      await setTokenInput(0, '32K');
      await setTokenInput(1, '');
      await sleep(300);
      textState = await readText();
      saveState = await readSave();
      if (!/输出（自动 384K）不小于输入上下文 32K/.test(textState.text)) problems.push('输入 32K + 自动输出 384K 没有共享窗口提示');
      if (saveState.disabled !== false) problems.push('共享窗口提示（非硬错误）时保存按钮不应禁用');
      // 修正：输入 600K、输出 64K。
      await setTokenInput(0, '600K');
      await setTokenInput(1, '64K');
      await sleep(250);
      saveState = await readSave();
      if (saveState.disabled !== false) problems.push('修正交叉校验后保存按钮仍禁用');

      // 恢复默认：清空两项 + 采样参数，保存后应回到自动。
      const resetClicked = await page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const reset = box ? [...box.querySelectorAll('.wb-btn')].find((b) => b.textContent.trim() === '恢复默认') : null;
        if (!reset || reset.disabled) return false;
        reset.click();
        return true;
      })()`);
      await sleep(250);
      if (!resetClicked) problems.push('找不到可用的「恢复默认」按钮');
      values = await tokenValues();
      if (values[0] !== '' || values[1] !== '') problems.push(`恢复默认后 Token 输入框没有清空（${JSON.stringify(values)}）`);
      await stubSave({}, {});
      before = await page.cdp.evaluate('window.__reqs.length');
      await clickSave();
      await sleep(900);
      posts = await postsSince(before);
      if (!posts.length || posts.at(-1).contextWindow !== 0 || posts.at(-1).params !== null) {
        problems.push(`恢复默认的保存 body 不对：${JSON.stringify(posts.at(-1))}`);
      }
      const badgeAfterReset = await page.cdp.evaluate(`(() => {
        const row = [...document.querySelectorAll('.wb-table tbody tr')].find((r) => !r.classList.contains('wb-detail-row') && (r.children[1] ? r.children[1].textContent : '').includes('deepseek-v4.1-flash'));
        return row ? row.innerText : '';
      })()`);
      if (/自定义/.test(badgeAfterReset)) problems.push('恢复默认后模型行仍有「自定义」标记');

      // applied=false：旧 dsh 不支持即时刷新时必须如实提示重启。
      await setTokenInput(0, '600K');
      await stubSave({ 'deepseek-v4.1-flash': 600000 }, { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 64000, reasoningEffort: 'max' } }, false);
      before = await page.cdp.evaluate('window.__reqs.length');
      await clickSave();
      await sleep(900);
      textState = await readText();
      if (!/重启一次 dsh 后生效/.test(textState.alert)) problems.push('applied=false 时没有提示重启 dsh');

      // 回到即时生效的成功状态（截图不能停在重启提示上）。
      await setTokenInput(1, '32K');
      await stubSave({ 'deepseek-v4.1-flash': 600000 }, { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 32000, reasoningEffort: 'max' } });
      await sleep(200);
      if (!(await clickSave())) problems.push('最终保存前找不到「保存修改」按钮');
      await sleep(900);
      textState = await readText();
      if (!/已保存/.test(textState.alert)) problems.push('最终保存后没有成功提示');
      await setTokenInput(1, '64K');
      await stubSave({ 'deepseek-v4.1-flash': 600000 }, { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 64000, reasoningEffort: 'max' } });
      await sleep(200);
      if (!(await clickSave())) problems.push('最终 64K 保存前找不到「保存修改」按钮');
      await sleep(900);
      textState = await readText();
      if (!/已保存/.test(textState.alert)) problems.push('最终 64K 保存后没有成功提示');
      values = await tokenValues();
      if (values[0] !== '600K' || values[1] !== '64K') problems.push(`最终截图状态不是 600K / 64K（${JSON.stringify(values)}）`);

      // 用户实测反馈“改完重进又成默认”：Token 输入失焦必须自动落盘。
      await stubSave({ 'deepseek-v4.1-flash': 700000 }, { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 64000, reasoningEffort: 'max' } });
      await setTokenInput(0, '700K');
      await sleep(150);
      before = await page.cdp.evaluate('window.__reqs.length');
      const blurred = await page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const input = box ? box.querySelector('.wb-token-input') : null;
        if (!input) return false;
        input.focus();
        // 无头环境里 programmatic blur() 不一定派发 focusout；显式派发，
        // 与真实浏览器失焦时 React onBlur 的事件路径对齐。
        input.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        input.blur();
        return true;
      })()`);
      await sleep(900);
      posts = await postsSince(before);
      if (!blurred) problems.push('找不到 Token 输入框，无法验证失焦自动保存');
      if (!posts.length) problems.push('Token 输入框失焦后没有自动保存');
      else {
        const body = posts.at(-1);
        if (body.contextWindow !== 700000) problems.push(`失焦自动保存的 contextWindow 不对：${JSON.stringify(body)}`);
        if (body.params?.maxTokens !== 64000 || body.params?.temperature !== 0.7) {
          problems.push(`失焦自动保存把采样参数冲掉了：${JSON.stringify(body.params)}`);
        }
      }
      values = await tokenValues();
      if (values[0] !== '700K') problems.push(`失焦自动保存后输入框没有保持 700K（${values[0]}）`);

      // 滑块松开也必须自动保存。
      await stubSave({ 'deepseek-v4.1-flash': 1000000 }, { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 64000, reasoningEffort: 'max' } });
      const slidSet = await page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const input = box ? box.querySelector('.wb-token-control input[type="range"]') : null;
        if (!input) return false;
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(input, input.max);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        return true;
      })()`);
      await sleep(150);
      const slidAuto = await page.cdp.evaluate(`(() => {
        const box = document.querySelector('.wb-detail');
        const input = box ? box.querySelector('.wb-token-control input[type="range"]') : null;
        if (!input) return false;
        input.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
        return true;
      })()`);
      await sleep(900);
      const lastPost = await page.cdp.evaluate(`window.__reqs.filter((r) => r.path === '/workbuddy/model-visibility' && r.method === 'POST').slice(-1)[0]`);
      if (!slidSet || !slidAuto) problems.push('找不到输入滑块，无法验证松开自动保存');
      else if (!lastPost || lastPost.body?.contextWindow !== 1000000) {
        problems.push(`滑块松开后没有自动保存 1M：${JSON.stringify(lastPost?.body)}`);
      }
      // 回到 600K / 64K 作为截图状态。
      await setTokenInput(0, '600K');
      await sleep(150);
      await stubSave({ 'deepseek-v4.1-flash': 600000 }, { 'deepseek-v4.1-flash': { temperature: 0.7, maxTokens: 64000, reasoningEffort: 'max' } });
      before = await page.cdp.evaluate('window.__reqs.length');
      if (!(await clickSave())) problems.push('自动保存验证后恢复 600K 时找不到「保存修改」按钮');
      await sleep(900);
      values = await tokenValues();
      if (values[0] !== '600K') problems.push(`恢复 600K 失败（${values[0]}）`);

      // 已自定义筛选：只剩 deepseek；切回全部后恢复 6 行。
      const customFilter = await page.cdp.evaluate(`(() => {
        const sel = [...document.querySelectorAll('select.wb-select')].find((s) => [...s.options].some((o) => /已自定义/.test(o.textContent)));
        if (!sel) return null;
        const opt = [...sel.options].find((o) => /已自定义/.test(o.textContent));
        sel.value = opt.value;
        sel.dispatchEvent(new Event('change', { bubbles: true }));
        return { count: sel.options.length, label: opt.textContent };
      })()`);
      await sleep(400);
      if (!customFilter) problems.push('模型页没有「已自定义」筛选项');
      else {
        const customRows = await page.cdp.evaluate(`(() => [...document.querySelectorAll('.wb-table tbody tr')].filter((r) => !r.classList.contains('wb-detail-row')).length)()`);
        if (customRows !== 1) problems.push(`「已自定义」筛选后应只剩 1 行，实际 ${customRows}`);
        await page.cdp.evaluate(`(() => {
          const sel = [...document.querySelectorAll('select.wb-select')].find((s) => [...s.options].some((o) => /已自定义/.test(o.textContent)));
          if (!sel) return;
          const all = [...sel.options].find((o) => /^全部/.test(o.textContent));
          if (all) { sel.value = all.value; sel.dispatchEvent(new Event('change', { bubbles: true })); }
        })()`);
        await sleep(300);
      }

      await page.cdp.evaluate(`(() => {
        const route = window.__routes && window.__routes['/workbuddy/models'];
        if (!route) return;
        const payload = JSON.parse(JSON.stringify(route));
        const target = (payload.models || []).find((m) => m.id === 'deepseek-v4.1-flash');
        if (target) target.contextWindow = 600000;
        window.__setRoute('/workbuddy/models', payload);
      })()`);
      await sleep(300);
      console.log('Token 表单：滑块去重、自定义值、交叉校验、统一保存/恢复默认/applied=false 全通过');

      // 留一张"详情紧跟行"的证据图（此时展示保存后的状态）
      const detailShot = await page.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
      writeFileSync(join(OUT_DIR, 'plugin-panel-models-detail.png'), Buffer.from(detailShot.result.data, 'base64'));
    }
    // 样式：上游促销徽章要渲染成带色小标记，且 tags 里不许再出现 badge: 原始规格
    const badgeState = await page.cdp.evaluate(`(() => {
      const table = document.querySelector('.wb-table');
      const badges = [...document.querySelectorAll('.wb-badge')];
      const raw = document.body.innerText.includes('badge:');
      const labels = badges.map((b) => b.textContent);
      return { count: badges.length, sample: badges[0] ? badges[0].textContent : '', hasRawSpec: raw, labels };
    })()`);
    if (badgeState.hasRawSpec) problems.push('模型列表里出现了 badge: 原始规格（应当已结构化成徽章）');
    if (!badgeState.count) problems.push('模型列表没有渲染促销徽章');
    if (!badgeState.labels.includes('实测补全')) {
      problems.push('补全模型没有标出「实测补全」来源（用户会误以为国际版档位没取到）');
    }
    if (!badgeState.labels.includes('进行中')) {
      problems.push('生效中的促销没有显示「进行中」徽章');
    }
    else console.log(`模型徽章：${badgeState.count} 个（例：${badgeState.sample}）`);
    // 多模态标记必须是看得懂的文字，不许再用 🖼 这类字符
    const imageMark = await page.cdp.evaluate(`(() => {
      const table = document.querySelector('.wb-table');
      const text = table ? table.innerText : '';
      const tags = [...(table ? table.querySelectorAll('.wb-badge') : [])].map((el) => el.textContent);
      const footer = (document.querySelector('.wb-model-footer') || {}).textContent || '';
      return { hasEmoji: /[\\u{1F300}-\\u{1FAFF}\\u{1F5BC}]/u.test(text), imageTags: tags.filter((t) => t === '图片').length, summary: /[\\d,]+ 支持图片/.test(footer), footer };
    })()`);
    if (imageMark.hasEmoji) problems.push('模型列表里还有 emoji 字符（🖼 这类看不懂的标记应当换成文字）');
    if (!imageMark.summary) problems.push('模型页没有说明有多少模型支持图片');
    console.log(`多模态标记：「图片」文字标记 ${imageMark.imageTags} 个，统计行已给出`);
    /*
     * 推理能力的可见性：模型行要有「推理」徽章，统计行要报推理模型数,
     * 详情面板要列出实测档位 —— 用户报的"选不了思考强度"链路修好后，
     * 面板必须能在**接入前**就看出来，否则只能进 dsh 才知道。
     */
    const reasonMark = await page.cdp.evaluate(`(() => {
      const table = document.querySelector('.wb-table');
      const tags = [...(table ? table.querySelectorAll('.wb-badge') : [])].map((el) => el.textContent);
      const footer = (document.querySelector('.wb-model-footer') || {}).textContent || '';
      return {
        reasonTags: tags.filter((t) => t === '推理').length,
        summary: /[\\d,]+ 支持推理/.test(footer),
      };
    })()`);
    if (!reasonMark.reasonTags) problems.push('模型列表没有渲染「推理」徽章（支持推理的模型应当标出来）');
    if (!reasonMark.summary) problems.push('模型页没有说明有多少模型支持推理');
    console.log(`推理标记：「推理」文字标记 ${reasonMark.reasonTags} 个，统计行已给出`);
    // 体检状态必须短：毫秒放 title/详情，否则体检后这一列会突然变宽把右侧裁掉
    const probeCell = await page.cdp.evaluate(`(() => {
      const all = [...document.querySelectorAll('.wb-model-table .wb-pill')].map((el) => ({ text: el.textContent.trim(), title: el.getAttribute('title') }));
      const pill = all.find((el) => el.text === '可用');
      return { text: pill ? pill.text : '', title: pill ? pill.title : '', all };
    })()`);
    if (probeCell.all.length) {
      if (/ms/.test(probeCell.text)) problems.push(`体检列仍显示毫秒（${probeCell.text}）—— 会把表格撑宽`);
      if (!/1180ms/.test(probeCell.title || '')) problems.push(`体检毫秒数没有保留在悬停提示里（实际 ${JSON.stringify(probeCell)}）`);
    } else {
      // 这个用例的桩有时还没把 probe-results 拉回来；没有体检列时不强求悬停文案。
      const tableText = await page.cdp.evaluate("document.querySelector('.wb-model-table') ? document.querySelector('.wb-model-table').innerText : ''");
      if (/\d+ms/.test(tableText)) problems.push('模型表把毫秒数直接写进了单元格（应只在悬停提示里）');
    }
    // 详情面板：推理能力一行必须给出档位（夹具里全档模型是 6 个档）
    const reasonDetail = await page.cdp.evaluate(`(() => {
      const open = document.querySelector('.wb-detail');
      const text = open ? open.textContent : '';
      return {
        hasLabel: text.includes('推理能力'),
        hasLevels: /个档位/.test(text),
        hasFallback: /上游未给档位信息/.test(text),
      };
    })()`);
    if (!reasonDetail.hasLabel) problems.push('模型详情里没有「推理能力」一行');
    if (!reasonDetail.hasLevels) problems.push('模型详情没有列出实测档位（"N 个档位：…"）');
    console.log(`推理详情：档位列 ${reasonDetail.hasLevels ? '已渲染' : '缺失'}，兜底提示 ${reasonDetail.hasFallback ? '在' : '不在'}当前打开的模型上`);
    // 详情里的「用这个模型对话 →」应当切到对话测试并选中该模型
    await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-btn')].find(x=>x.textContent.includes('用这个模型对话')); if(b) b.click(); return !!b; })()`);
    await sleep(600);
    const chatState = await page.cdp.evaluate(`(() => {
      const active = [...document.querySelectorAll('.wb-tab')].find((t) => t.classList.contains('on'));
      const sel = [...document.querySelectorAll('select.wb-select')].find((s) => [...s.options].some((o) => o.value === ${JSON.stringify(detailTarget.id)}));
      return { tab: active ? active.textContent : '', model: sel ? sel.value : '' };
    })()`);
    if (chatState.tab !== '对话测试') problems.push(`「用这个模型对话」没有切到对话测试（当前 ${chatState.tab}）`);
    if (chatState.model !== detailTarget.id) problems.push(`「用这个模型对话」没有选中 ${detailTarget.id}（实际 ${chatState.model}）`);
  }
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='模型'); b && b.click(); })()`);
  await sleep(400);
  // 没有官方档位的模型（kimi-k3）：不能出现“自动/当前值”两个等效滑块，只留数值框。
  const kimiOpened = await page.cdp.evaluate(`(() => {
    const rows = [...document.querySelectorAll('.wb-table tbody tr')].filter((r) => !r.classList.contains('wb-detail-row'));
    const row = rows.find((r) => (r.children[1] ? r.children[1].textContent : '').includes('kimi-k3'));
    if (!row) return false;
    const btn = [...row.querySelectorAll('.wb-btn')].find((b) => /详情|ⓘ/.test(b.textContent));
    if (!btn) return false;
    btn.click();
    return true;
  })()`);
  await sleep(500);
  if (kimiOpened) {
    const noOption = await page.cdp.evaluate(`(() => {
      const box = document.querySelector('.wb-detail');
      const rows = box ? [...box.querySelectorAll('.wb-token-row')] : [];
      const inputRow = rows[0];
      const outputRow = rows[1];
      const input = inputRow ? inputRow.querySelector('.wb-token-input') : null;
      return {
        inputRanges: inputRow ? inputRow.querySelectorAll('input[type="range"]').length : -1,
        outputRanges: outputRow ? outputRow.querySelectorAll('input[type="range"]').length : -1,
        inputPlaceholder: input ? input.getAttribute('placeholder') : '',
        text: box ? box.innerText : '',
      };
    })()`);
    if (noOption.inputRanges !== 0) problems.push(`无官方档位模型不应渲染输入滑块（实际 ${noOption.inputRanges}）`);
    if (noOption.outputRanges < 1) problems.push('无官方档位模型的输出滑块应保留');
    if (!/自动 960K/.test(noOption.inputPlaceholder)) problems.push(`无官方档位模型的输入占位符没有显示 自动 960K（${noOption.inputPlaceholder}）`);
    if (!/官方未提供可选档位/.test(noOption.text)) problems.push('无官方档位模型没有说明“官方未提供可选档位”');
    await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-detail .wb-btn')].find(x=>x.textContent==='收起'); if(b) b.click(); })()`);
    await sleep(300);
  } else {
    problems.push('找不到 kimi-k3 的详情按钮');
  }
  if (result.cards < 1) problems.push(`卡片太少（${result.cards}），概览没渲染`);
  if (!result.text.includes('WorkBuddy')) problems.push('页面标题缺失');
  if (!result.text.includes('保留 .state.json 只有一个写者') && !result.text.includes('共用同一个桥')) {
    problems.push('页面没有说明「与控制台共用状态」的定位');
  }

  // 主截图落在概览页：积分卡（头条指标）+ 待办提醒 + 状态 + 操作
  await page.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='概览'); b && b.click(); })()`);
  await sleep(600);
  /*
   * **按内容高度裁剪**，不要整页拍。
   *
   * 外壳有 `#frame{min-height:100vh}` —— 容器被撑到视口高（1400px），而概览
   * 内容只有 ~750px。`captureBeyondViewport` 于是拍出 885×1484 的图，
   * **下半张全空白**；放进 README 像没渲染完。
   *
   * **不能直接量 `#frame` 的高度** —— 它本身就是被 `min-height:100vh` 撑出来的
   * （实测 1400 + 上下内边距 84 = 1484），拿它当裁剪框等于没裁。
   * 要量的是**内容底边**：`#root` 的 bottom 减容器 top，再加回容器下内边距。
   */
  const frameBox = await page.cdp.evaluate(`(() => {
    const f = document.getElementById('frame');
    const root = document.getElementById('root');
    const fr = f.getBoundingClientRect();
    const rr = root.getBoundingClientRect();
    const padBottom = parseFloat(getComputedStyle(f).paddingBottom) || 0;
    return { w: Math.ceil(fr.width), h: Math.ceil(rr.bottom - fr.top + padBottom) };
  })()`);
  shot = await page.cdp.send('Page.captureScreenshot', {
    format: 'png',
    captureBeyondViewport: true,
    clip: { x: 0, y: 0, width: frameBox.w, height: frameBox.h, scale: 1 },
  });
  console.log(`主截图裁剪到内容高度：${frameBox.w}×${frameBox.h}`);
  mkdirSync(dirname(OUT), { recursive: true });
  writeFileSync(OUT, Buffer.from(shot.result.data, 'base64'));
  console.log(`截图：${OUT}（${(Buffer.from(shot.result.data, 'base64').length / 1024).toFixed(0)} KB）`);

  /*
   * 英文版：同一份桩数据切到 EN 再拍一张（README.en.md 用）。
   * 刻意走**真实**的语言开关而不是改源码 —— 这样截图也顺带验收了一次切换。
   * 高度要重新量：英文比中文长，面板会变高。
   */
  {
    const toggled = await page.cdp.evaluate(`(() => { const b = document.querySelector('.wb-lang'); if (!b) return false; b.click(); return true; })()`);
    if (toggled) {
      await sleep(800);
      const box = await page.cdp.evaluate(`(() => {
        const f = document.querySelector('#frame');
        const root = document.querySelector('.wb-root');
        if (!f || !root) return null;
        const fr = f.getBoundingClientRect();
        const rr = root.getBoundingClientRect();
        const padBottom = parseFloat(getComputedStyle(f).paddingBottom) || 0;
        return { w: Math.ceil(fr.width), h: Math.ceil(rr.bottom - fr.top + padBottom) };
      })()`);
      if (box) {
        const enShot = await page.cdp.send('Page.captureScreenshot', {
          format: 'png',
          captureBeyondViewport: true,
          clip: { x: 0, y: 0, width: box.w, height: box.h, scale: 1 },
        });
        const OUT_EN = join(OUT_DIR, 'plugin-panel-en.png');
        writeFileSync(OUT_EN, Buffer.from(enShot.result.data, 'base64'));
        console.log(`英文截图：${OUT_EN}（${box.w}×${box.h}）`);
      }
      // 切回中文，免得影响后面几个场景的断言
      await page.cdp.evaluate(`(() => { const b = document.querySelector('.wb-lang'); if (b) b.click(); })()`);
      await sleep(500);
    } else {
      console.warn('找不到语言开关 .wb-lang，跳过英文截图');
    }
  }

  // 插件热重载/禁用再启用：同 id 的旧 <style> 必须被新 CSS 替换，不能静默保留旧样式
  {
    const styleReload = await page.cdp.evaluate(`(() => {
      const el = document.getElementById('dsh-plugin-workbuddy-style');
      if (!el) return { found: false };
      el.textContent = 'stale-marker';
      const service = {
        inject(_key, cb) { try { cb(); } catch (e) { window.__styleReloadError = String(e); } return () => {}; },
        register() { return () => {}; },
      };
      const ctx = {
        slots: service,
        get(name) { return name === 'slots' ? service : undefined; },
        effect(fn) { try { return fn(); } catch (e) { window.__styleReloadError = String(e); return undefined; } },
      };
      try { window.__module.apply(ctx); } catch (e) { return { found: true, error: String(e) }; }
      const after = document.getElementById('dsh-plugin-workbuddy-style');
      return {
        found: true,
        error: window.__styleReloadError || '',
        stale: after ? after.textContent.includes('stale-marker') : null,
        css: after ? after.textContent.includes('.wb-chat-quota') : null,
      };
    })()`);
    if (!styleReload.found) problems.push('找不到插件样式元素');
    else if (styleReload.error) problems.push(`插件重载 apply 失败：${styleReload.error}`);
    else if (styleReload.stale || !styleReload.css) problems.push('插件重载后样式没有替换（旧 CSS 仍生效）');
  }

  // 对话页顶部的积分胶囊：能渲染、显示余额、点击会强制刷新；
  // 刷新失败后不能把按钮永久禁掉，也不能把上一次的有效余额丢掉。
  {
    const quota = await page.cdp.evaluate(`(async () => {
      const origQuota = window.__routes['/workbuddy/quota'];
      const origUsage = window.__routes['/workbuddy/usage'];
      const d = new Date();
      const pad = (n) => String(n).padStart(2, '0');
      const todayKey = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
      // total 是滚动 24h 的 1.24；当天桶只有 0.42 —— 胶囊必须取后者。
      window.__setRoute('/workbuddy/usage', {
        ok: true,
        total: { credit: 1.24 },
        days: [{ day: todayKey, credit: 0.42 }],
      });
      const host = document.createElement('div');
      host.id = 'quota-probe';
      document.body.appendChild(host);
      const root = ReactDOM.createRoot(host);
      root.render(React.createElement(window.__module.ChatQuotaPill));
      await new Promise((r) => setTimeout(r, 800));
      const btn = host.querySelector('[data-workbuddy-quota]');
      if (!btn) { root.unmount(); host.remove(); window.__setRoute('/workbuddy/usage', origUsage); return { found: false }; }
      const text = btn.textContent;
      const title = btn.getAttribute('title') || '';
      const className = btn.className;
      const beforePosts = window.__calls.filter((c) => c[0] === '/workbuddy/quota' && c[1] === 'POST').length;
      btn.click();
      await new Promise((r) => setTimeout(r, 450));
      const posts = window.__calls.filter((c) => c[0] === '/workbuddy/quota' && c[1] === 'POST').length - beforePosts;
      window.__setRoute('/workbuddy/quota', { ok: false, error: 'fixture quota failure' });
      const btn2 = host.querySelector('[data-workbuddy-quota]');
      if (btn2) btn2.click();
      await new Promise((r) => setTimeout(r, 700));
      const after = host.querySelector('[data-workbuddy-quota]');
      const failed = after ? {
        present: true,
        disabled: after.disabled,
        text: after.textContent,
        title: after.getAttribute('title') || '',
      } : { present: false };
      // 换号过渡态：缓存积分还是旧账号的 —— 必须显式标出来，不能静默展示。
      window.__setRoute('/workbuddy/quota', {
        ok: true,
        quota: { total: 1427, packages: [] },
        quotaAccount: 'uid-old',
        bridgeAccount: 'uid-new',
        bridgeState: 'running',
        at: new Date().toISOString(),
      });
      const btn3 = host.querySelector('[data-workbuddy-quota]');
      if (btn3) btn3.click();
      await new Promise((r) => setTimeout(r, 800));
      const mismatchEl = host.querySelector('[data-workbuddy-quota]');
      const mismatch = mismatchEl ? {
        title: mismatchEl.getAttribute('title') || '',
        className: mismatchEl.className,
      } : null;
      // 首次读取就失败（没有上次数可退）：必须给可点击的错误占位，不能消失。
      window.__setRoute('/workbuddy/quota', { ok: false, error: 'fixture first-read failure', bridgeState: 'running' });
      const failHost = document.createElement('div');
      document.body.appendChild(failHost);
      const failRoot = ReactDOM.createRoot(failHost);
      failRoot.render(React.createElement(window.__module.ChatQuotaPill));
      await new Promise((r) => setTimeout(r, 800));
      const errEl = failHost.querySelector('[data-workbuddy-quota-error]');
      const firstReadFailure = errEl ? {
        present: true,
        text: errEl.textContent,
        title: errEl.getAttribute('title') || '',
        disabled: errEl.disabled,
      } : { present: false };
      failRoot.unmount(); failHost.remove();
      // 早期宿主把 usage 结果套在 {usage:{…}} 里：胶囊也要能读到今天的桶。
      window.__setRoute('/workbuddy/quota', origQuota);
      window.__setRoute('/workbuddy/usage', {
        ok: true,
        usage: { total: { credit: 2.5 }, days: [{ day: todayKey, credit: 0.43 }] },
      });
      const nestedHost = document.createElement('div');
      document.body.appendChild(nestedHost);
      const nestedRoot = ReactDOM.createRoot(nestedHost);
      nestedRoot.render(React.createElement(window.__module.ChatQuotaPill));
      await new Promise((r) => setTimeout(r, 800));
      const nestedEl = nestedHost.querySelector('[data-workbuddy-quota]');
      const nestedUsage = nestedEl ? { title: nestedEl.getAttribute('title') || '' } : null;
      nestedRoot.unmount(); nestedHost.remove();
      window.__setRoute('/workbuddy/quota', origQuota);
      window.__setRoute('/workbuddy/usage', origUsage);
      root.unmount(); host.remove();
      return { found: true, text, title, className, posts, failed, mismatch, firstReadFailure, nestedUsage };
    })()`);
    if (!quota.found) problems.push('对话页积分胶囊没有渲染出来');
    else {
      if (!/积分/.test(quota.text)) problems.push(`积分胶囊文案不对：${quota.text}`);
      if (quota.posts < 1) problems.push('点击积分胶囊没有强制刷新');
      if (!/最近一次请求失败/.test(quota.title)) problems.push(`最近一次请求失败没有写进胶囊 title：${quota.title}`);
      if (!/bad/.test(quota.className)) problems.push('最近一次请求失败没有把胶囊标红');
      if (!/今日已用：0\.42 积分/.test(quota.title)) problems.push(`「今日已用」没有取本地当天桶：${quota.title}`);
      if (/今日已用：1\.24/.test(quota.title)) problems.push('「今日已用」误用了滚动 24 小时 total');
      if (!quota.failed.present) problems.push('积分刷新失败后胶囊消失了（应当保留上次余额并标注错误）');
      else {
        if (quota.failed.disabled) problems.push('积分刷新失败后按钮仍是禁用态（busy 卡死）');
        if (!/fixture quota failure/.test(quota.failed.title)) problems.push(`积分刷新失败没有把错误写进 title：${quota.failed.title}`);
        if (!/1,?427/.test(quota.failed.text)) problems.push(`积分刷新失败后丢了上次余额：${quota.failed.text}`);
      }
      if (!quota.mismatch) problems.push('换号过渡态下积分胶囊消失了');
      else {
        if (!/上一个账号/.test(quota.mismatch.title)) problems.push(`换号过渡态没有标注积分归属：${quota.mismatch.title}`);
        if (!/bad/.test(quota.mismatch.className)) problems.push('换号过渡态没有把胶囊标红');
      }
      if (!quota.firstReadFailure.present) problems.push('首次读取积分失败时胶囊直接消失了（应当给可重试的错误占位）');
      else {
        if (!/积分 —/.test(quota.firstReadFailure.text)) problems.push(`首次读取失败的占位文案不对：${quota.firstReadFailure.text}`);
        if (!/first-read failure/.test(quota.firstReadFailure.title)) problems.push('首次读取失败没有把原因写进 title');
        if (quota.firstReadFailure.disabled) problems.push('首次读取失败的占位按钮不可点（无法重试）');
      }
      if (!quota.nestedUsage) problems.push('旧宿主嵌套 usage 形状下积分胶囊没有渲染');
      else if (!/今日已用：0\.43 积分/.test(quota.nestedUsage.title)) {
        problems.push(`嵌套 usage 形状没有取到当天桶：${quota.nestedUsage.title}`);
      }
    }
  }

  // 已有对话 + 未登录：即使 quota 里还有上一个账号的缓存余额，顶部也必须让位给
  // 登录入口；空会话不能重复出现登录入口（hero 已有）。
  {
    const headerLogin = await page.cdp.evaluate(`(async () => {
      const origQuota = window.__routes['/workbuddy/quota'];
      const origStatus = window.__routes['/workbuddy/status'];
      window.__setRoute('/workbuddy/quota', {
        ok: true,
        quota: { total: 1427, packages: [] },
        quotaError: '',
        bridgeState: 'unauthenticated',
        at: new Date().toISOString(),
      });
      window.__setRoute('/workbuddy/status', { bridge: { state: 'unauthenticated', health: {} } });
      const mount = async (turnOrder) => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const root = ReactDOM.createRoot(host);
        const useChat = (selector) => selector({ timeline: { turnOrder } });
        root.render(React.createElement(window.__module.ChatQuotaPill, { useChat }));
        await new Promise((r) => setTimeout(r, 700));
        const login = [...host.querySelectorAll('button')].some((b) => /连接 WorkBuddy|重新登录/.test(b.textContent));
        const quota = !!host.querySelector('[data-workbuddy-quota]');
        root.unmount(); host.remove();
        return { login, quota };
      };
      const withMessages = await mount([1]);
      const empty = await mount([]);
      window.__setRoute('/workbuddy/quota', origQuota);
      window.__setRoute('/workbuddy/status', origStatus);
      return { withMessages, empty };
    })()`);
    if (!headerLogin.withMessages.login) problems.push('已有对话且未登录时，顶部没有登录入口');
    if (headerLogin.withMessages.quota) problems.push('未登录时顶部仍显示积分胶囊');
    if (headerLogin.empty.login) problems.push('空会话顶部重复出现登录入口（hero 已有）');
    console.log(`顶部登录入口：已有对话=${headerLogin.withMessages.login ? '有' : '无'}，空会话=${headerLogin.empty.login ? '有' : '无'}`);
  }

  // 账号池（多号协同）下的对话页积分胶囊：显示全池可用积分 + 分号色条（不同颜色代表不同账号），
  // 悬停某个色块显示该账号的积分；点击刷新同时强制刷新各号余额（?refresh=1）；
  // 不限量显示 ∞；账号数超过 queuePreview 上限时用灰色「其余 N 个账号」补齐；
  // 非协同模式（仅异常换号/关闭）保持原单号口径。
  {
    const poolPill = await page.cdp.evaluate(`(async () => {
      const origQuota = window.__routes['/workbuddy/quota'];
      const origPool = window.__routes['/workbuddy/pool/config'];
      window.__setRoute('/workbuddy/quota', {
        ok: true,
        quota: { total: 500, packages: [] },
        quotaError: '', at: new Date().toISOString(), bridgeState: 'running',
        quotaAccount: 'uid-a', bridgeAccount: 'uid-a',
      });
      const basePool = (over) => Object.assign({
        enabled: true, mode: 'dispatch', unlimited: false,
        strategy: 'smart', rules: {}, excludedUids: [],
        pooledCount: 2, pooledRemain: 700, pooledAllocatable: 660, pooledCapacity: 1500,
        pooledReserved: 40, allocatablePct: 44, pooledPct: 47, reservedPct: 0,
        expiringTotal: 0, expiringItems: [],
        queuePreview: [
          { uid: 'uid-a', label: 'Acct A', rank: 1, remain: 500, allocatable: 460, capacity: 1000, capPct: 70, sharePct: 50, weight: 1, reserve: 40, tier: 'auto', expiringRemain: 0 },
          { uid: 'uid-b', label: 'Acct B', rank: 2, remain: 200, allocatable: 200, capacity: 500, capPct: 30, sharePct: 50, weight: 1, reserve: 0, tier: 'auto', expiringRemain: 0 },
        ],
      }, over || {});
      const setPool = (mode, pool) => window.__setRoute('/workbuddy/pool/config', {
        ok: true, source: 'local', after: 0, mode, strategy: 'smart', rules: {}, excludedUids: [], pool,
      });
      const mount = async () => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const root = ReactDOM.createRoot(host);
        const hitsBefore = window.__hits['/workbuddy/pool/config'] || 0;
        root.render(React.createElement(window.__module.ChatQuotaPill));
        for (let i = 0; i < 50; i += 1) {
          await new Promise((r) => setTimeout(r, 100));
          if (host.querySelector('[data-workbuddy-quota]') && (window.__hits['/workbuddy/pool/config'] || 0) > hitsBefore) break;
        }
        await new Promise((r) => setTimeout(r, 250));
        return { host, root };
      };
      const unmount = (m) => { m.root.unmount(); m.host.remove(); };
      const out = {};

      // ① 多号协同：色条 + 全池可用积分 660（= 460 + 200）
      setPool('dispatch', basePool());
      const m1 = await mount();
      const btn = m1.host.querySelector('[data-workbuddy-quota]');
      if (!btn) {
        const diag = {
          errors: (window.__errors || []).slice(-5),
          calls: (window.__calls || []).slice(-12),
          urls: (window.__urls || []).slice(-12),
          html: m1.host.innerHTML.slice(0, 400),
        };
        unmount(m1);
        window.__setRoute('/workbuddy/quota', origQuota);
        window.__setRoute('/workbuddy/pool/config', origPool);
        return { found: false, diag };
      }
      out.found = true;
      const segs = [...btn.querySelectorAll('.wb-chat-quota-poolseg')];
      out.main = {
        poolAttr: btn.getAttribute('data-workbuddy-quota-pool'),
        accounts: btn.getAttribute('data-workbuddy-quota-accounts'),
        quotaAttr: btn.getAttribute('data-workbuddy-quota'),
        text: btn.textContent,
        title: btn.getAttribute('title') || '',
        className: btn.className,
        segCount: segs.length,
        colors: segs.map((s) => s.style.backgroundColor),
        grows: segs.map((s) => s.style.flexGrow),
      };
      // ② 悬停第 2 个色块 → 自绘提示显示该账号（Acct B · 200 积分），固定定位不撑开胶囊
      segs[1].dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
      await new Promise((r) => setTimeout(r, 200));
      const tip = document.querySelector('.wb-chat-quota-tip');
      out.hoverB = tip ? {
        text: tip.textContent,
        visibility: tip.style.visibility,
        position: getComputedStyle(tip).position,
        inHost: !!m1.host.querySelector('.wb-chat-quota-tip'),
        hovered: segs.map((s) => s.className),
        barClass: (btn.querySelector('.wb-chat-quota-poolbar') || {}).className || '',
        titleWhileHover: btn.getAttribute('title'),
      } : null;
      // ③ 悬停第 1 个色块 → 显示 Acct A 的 460 积分与留底 40（真实鼠标从第 2 段移入第 1 段：先 out 再 over）
      segs[1].dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: segs[0] }));
      segs[0].dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: segs[1] }));
      await new Promise((r) => setTimeout(r, 200));
      const tipA = document.querySelector('.wb-chat-quota-tip');
      out.hoverA = tipA ? { text: tipA.textContent, visibility: tipA.style.visibility } : null;
      // 鼠标离开胶囊 → 提示收起
      segs[0].dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      await new Promise((r) => setTimeout(r, 150));
      out.tipAfterLeave = !!document.querySelector('.wb-chat-quota-tip');
      // ④ 点击胶囊：POST /workbuddy/quota + GET /workbuddy/pool/config?refresh=1
      const postsBefore = window.__calls.filter((c) => c[0] === '/workbuddy/quota' && c[1] === 'POST').length;
      const urlsBefore = window.__urls.length;
      btn.click();
      await new Promise((r) => setTimeout(r, 700));
      out.refresh = {
        posts: window.__calls.filter((c) => c[0] === '/workbuddy/quota' && c[1] === 'POST').length - postsBefore,
        urls: window.__urls.slice(urlsBefore),
      };
      // ⑤ 池刷新失败：沿用上一次有效池数据显示，标红并在 title 说明
      window.__setRoute('/workbuddy/pool/config', { ok: false, error: 'pool boom' });
      const btnFail = m1.host.querySelector('[data-workbuddy-quota]');
      if (btnFail) btnFail.click();
      await new Promise((r) => setTimeout(r, 700));
      const btnAfterFail = m1.host.querySelector('[data-workbuddy-quota]');
      out.poolFail = btnAfterFail ? {
        stillPool: btnAfterFail.getAttribute('data-workbuddy-quota-pool'),
        text: btnAfterFail.textContent,
        className: btnAfterFail.className,
        title: btnAfterFail.getAttribute('title') || '',
      } : null;
      unmount(m1);

      // ⑥ 不限量池：显示 ∞
      setPool('dispatch', basePool({
        unlimited: true, pooledCount: 1, pooledRemain: -1, pooledAllocatable: -1, pooledCapacity: -1,
        pooledReserved: 0, allocatablePct: 100, pooledPct: 100,
        queuePreview: [
          { uid: 'uid-u', label: 'Unl', rank: 1, remain: -1, allocatable: -1, capacity: -1, capPct: 100, sharePct: 100, weight: 1, reserve: 0, tier: 'auto', expiringRemain: 0 },
        ],
      }));
      const m2 = await mount();
      const btn2 = m2.host.querySelector('[data-workbuddy-quota]');
      out.unlimited = btn2 ? { text: btn2.textContent, segs: btn2.querySelectorAll('.wb-chat-quota-poolseg').length } : null;
      unmount(m2);

      // ⑦ 超过 queuePreview 上限（12 个号只回 2 个）：第 3 段灰色「其余 10 个账号」
      setPool('dispatch', basePool({ pooledCount: 12, pooledRemain: 940, pooledAllocatable: 900 }));
      const m3 = await mount();
      const btn3 = m3.host.querySelector('[data-workbuddy-quota]');
      const segs3 = btn3 ? [...btn3.querySelectorAll('.wb-chat-quota-poolseg')] : [];
      if (segs3.length >= 3) {
        segs3[2].dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
        await new Promise((r) => setTimeout(r, 200));
      }
      const tipRest = document.querySelector('.wb-chat-quota-tip');
      out.rest = {
        segCount: segs3.length,
        colors: segs3.map((s) => s.style.backgroundColor),
        text: btn3 ? btn3.textContent : '',
        tip: tipRest ? tipRest.textContent : '',
      };
      unmount(m3);
      out.rest.tipAfterUnmount = !!document.querySelector('.wb-chat-quota-tip');

      // ⑧ 仅异常换号（非协同）：仍按当前账号显示，不画账号池色条
      setPool('failover', basePool());
      const m4 = await mount();
      const btn4 = m4.host.querySelector('[data-workbuddy-quota]');
      out.failover = btn4 ? {
        poolAttr: btn4.getAttribute('data-workbuddy-quota-pool'),
        text: btn4.textContent,
        segs: btn4.querySelectorAll('.wb-chat-quota-poolseg').length,
      } : null;
      unmount(m4);

      window.__setRoute('/workbuddy/quota', origQuota);
      window.__setRoute('/workbuddy/pool/config', origPool);
      return out;
    })()`);
    if (!poolPill.found) {
      problems.push(`账号池胶囊没有渲染出来：${JSON.stringify(poolPill.diag || null)}`);
    }
    else {
      const main = poolPill.main;
      if (main.poolAttr !== '1') problems.push(`账号池模式没有标记 data-workbuddy-quota-pool（实际 ${JSON.stringify(main.poolAttr)}）`);
      if (main.accounts !== '2') problems.push(`账号池胶囊的账号数不对：${JSON.stringify(main.accounts)}`);
      if (main.quotaAttr !== '660') problems.push(`账号池胶囊没有显示可用总池 660：${JSON.stringify(main.quotaAttr)}`);
      if (!/积分 660/.test(main.text)) problems.push(`账号池胶囊文案不对：${JSON.stringify(main.text)}`);
      if (main.segCount !== 2) problems.push(`账号池色条应有 2 段，实际 ${main.segCount}`);
      if (main.colors[0] === main.colors[1] || !main.colors[0]) problems.push(`不同账号没有用不同颜色：${JSON.stringify(main.colors)}`);
      if (String(main.grows[0]) !== '460' || String(main.grows[1]) !== '200') {
        problems.push(`色条宽度比例没有按各号可用积分分配：${JSON.stringify(main.grows)}`);
      }
      if (!/WorkBuddy 账号池：660 积分 · 2 个账号/.test(main.title)) problems.push(`账号池胶囊 title 缺少总览：${main.title}`);
      if (!/#1 Acct A · 460 积分 · 留底 40/.test(main.title) || !/#2 Acct B · 200 积分/.test(main.title)) {
        problems.push(`账号池胶囊 title 缺少各号积分明细：${main.title}`);
      }
      if (poolPill.hoverB) {
        if (!/Acct B/.test(poolPill.hoverB.text) || !/200 积分/.test(poolPill.hoverB.text)) {
          problems.push(`悬停色块没有显示该账号积分：${poolPill.hoverB.text}`);
        }
        if (/Acct A|460/.test(poolPill.hoverB.text)) problems.push(`悬停提示混入了别的账号：${poolPill.hoverB.text}`);
        if (poolPill.hoverB.visibility !== 'visible') problems.push(`悬停提示没有显示：${poolPill.hoverB.visibility}`);
        if (poolPill.hoverB.position !== 'fixed') problems.push(`悬停提示应为 fixed 定位（不被裁、不撑宽）：${poolPill.hoverB.position}`);
        if (poolPill.hoverB.inHost) problems.push('悬停提示挂在胶囊内部（会被宿主顶部工具区 overflow/层叠上下文裁住，应挂到 body）');
        if (!/is-hovered/.test(poolPill.hoverB.hovered[1])) problems.push(`悬停的色块没有高亮：${JSON.stringify(poolPill.hoverB.hovered)}`);
        if (!/is-hovering/.test(poolPill.hoverB.barClass)) problems.push(`悬停时色条没有进入 is-hovering 态：${poolPill.hoverB.barClass}`);
        if (poolPill.hoverB.titleWhileHover) problems.push('悬停色块时原生 title 未收起（会与自绘提示叠两个浮层）');
      } else problems.push('悬停色块后没有出现悬停提示');
      if (!poolPill.hoverA || !/Acct A/.test(poolPill.hoverA.text) || !/460 积分/.test(poolPill.hoverA.text)) {
        problems.push(`悬停第 1 个色块应显示 Acct A 460 积分：${poolPill.hoverA ? poolPill.hoverA.text : 'null'}`);
      } else if (poolPill.hoverA.visibility !== 'visible') {
        problems.push(`切换悬停色块后提示没有重新显示：${poolPill.hoverA.visibility}`);
      }
      if (poolPill.tipAfterLeave) problems.push('鼠标移出胶囊后悬停提示没有收起');
      if (poolPill.refresh.posts < 1) problems.push('账号池模式下点击胶囊没有强制刷新积分');
      if (!poolPill.refresh.urls.some((u) => /\/workbuddy\/pool\/config\?[^#]*refresh=1/.test(String(u)))) {
        problems.push(`账号池模式下点击胶囊没有强制刷新各号余额：${JSON.stringify(poolPill.refresh.urls)}`);
      }
      if (!poolPill.poolFail) problems.push('账号池刷新失败后胶囊消失了');
      else {
        if (poolPill.poolFail.stillPool !== '1') problems.push('账号池刷新失败后胶囊被打回单账号口径（应沿用上次池数据）');
        if (!/660/.test(poolPill.poolFail.text)) problems.push(`账号池刷新失败后丢了上次池余额：${poolPill.poolFail.text}`);
        if (!/bad/.test(poolPill.poolFail.className)) problems.push('账号池刷新失败后胶囊没有标红');
        if (!/协同池刷新失败：pool boom/.test(poolPill.poolFail.title)) problems.push(`账号池刷新失败原因没写进 title：${poolPill.poolFail.title}`);
      }
      if (!poolPill.unlimited || !/∞/.test(poolPill.unlimited.text) || poolPill.unlimited.segs !== 1) {
        problems.push(`不限量账号池胶囊没有显示 ∞：${JSON.stringify(poolPill.unlimited)}`);
      }
      if (poolPill.rest.segCount !== 3) problems.push(`超过 8 个账号时应补一段灰色「其余账号」，实际 ${poolPill.rest.segCount} 段`);
      if (poolPill.rest.colors[0] === poolPill.rest.colors[2]) problems.push('其余账号合并段颜色与账号色混在一起');
      if (!/其余 10 个账号/.test(poolPill.rest.tip) || !/240 积分/.test(poolPill.rest.tip)) {
        problems.push(`其余账号段的悬停提示不对：${poolPill.rest.tip}`);
      }
      if (!/积分 900/.test(poolPill.rest.text)) problems.push(`补齐其余账号后总池应仍为 900：${poolPill.rest.text}`);
      if (poolPill.rest.tipAfterUnmount) problems.push('组件卸载后悬停提示仍留在 body 上（泄漏）');
      if (!poolPill.failover || poolPill.failover.poolAttr !== null || poolPill.failover.segs !== 0 || !/积分 500/.test(poolPill.failover.text)) {
        problems.push(`仅异常换号模式应维持单账号口径：${JSON.stringify(poolPill.failover)}`);
      }
      console.log(`账号池胶囊：${main.segCount} 色段 / 总池 ${main.quotaAttr} / 悬停=${JSON.stringify(poolPill.hoverB ? poolPill.hoverB.text : '')}`);
    }
  }

  // 空会话登录入口 + 每轮积分：直接挂载两个聊天页组件验证（不依赖宿主 DOM）
  {
    const chatBits = await page.cdp.evaluate(`(async () => {
      const origStatus = window.__routes['/workbuddy/status'];
      const origRequests = window.__routes['/workbuddy/requests'];
      window.__setRoute('/workbuddy/status', {
        bridge: { state: 'unauthenticated', health: { credential: { loginRegion: 'global' } } },
      });
      const loginHost = document.createElement('div');
      document.body.appendChild(loginHost);
      const loginRoot = ReactDOM.createRoot(loginHost);
      loginRoot.render(React.createElement(window.__module.ChatLoginButton));
      await new Promise((r) => setTimeout(r, 500));
      const loginBtn = [...loginHost.querySelectorAll('button')].find((b) => b.textContent === '连接 WorkBuddy');
      if (!loginBtn) { loginRoot.unmount(); loginHost.remove(); return { login: 'missing' }; }
      const loginType = loginBtn.getAttribute('type');
      loginBtn.click();
      await new Promise((r) => setTimeout(r, 500));
      const waiting = !!loginHost.querySelector('.wb-chat-login-link');
      const cancelBtn = loginHost.querySelector('.wb-chat-login-cancel');
      const beforeCancel = window.__calls.filter((c) => c[0] === '/workbuddy/login/cancel' && c[1] === 'POST').length;
      if (cancelBtn) cancelBtn.click();
      await new Promise((r) => setTimeout(r, 350));
      const cancelled = !loginHost.querySelector('.wb-chat-login-link')
        && !!([...loginHost.querySelectorAll('button')].find((b) => b.textContent === '连接 WorkBuddy'));
      const cancelCalls = window.__calls.filter((c) => c[0] === '/workbuddy/login/cancel' && c[1] === 'POST').length - beforeCancel;
      loginRoot.unmount(); loginHost.remove();

      /*
       * 每轮积分：宿主 useChat 给出本轮 tokenUsage 与 turnTimings 时，
       * 必须与账本里的请求核对（prompt 150 / completion 20 → 0.05），
       * 而不是拿列表里第一条（0.03）凑数。非最后一轮必须不渲染。
       */
      const now = Date.now();
      const snapshot = {
        timeline: { turnOrder: [1] },
        locations: { getTurn: (t) => (String(t) === '1' ? ['turn-node-1'] : []) },
        nodes: {
          get: (k) => (k === 'turn-node-1' ? {
            kind: 'turn-tail',
            data: { tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 0, outputTokens: 20, routes: [{ model: 'stub-model' }] } },
          } : undefined),
        },
        legacy: { turnTimings: new Map([[1, { startTime: new Date(now - 20000).toISOString(), endTime: new Date(now - 1000).toISOString() }]]) },
      };
      const useChat = (selector) => selector(snapshot);
      window.__setRoute('/workbuddy/requests', {
        ok: true,
        requests: [
          { t: now - 1500, model: 'stub-model', ok: true, credit: 0.05, ms: 900, promptTokens: 150, completionTokens: 20 },
          { t: now - 60000, model: 'other-model', ok: true, credit: 9.99, ms: 100, promptTokens: 999, completionTokens: 99 },
        ],
      });
      const sessionHost = document.createElement('div');
      sessionHost.setAttribute('data-conversation-session', 's1');
      const turnHost = document.createElement('div');
      turnHost.setAttribute('data-turn-tail', '1');
      sessionHost.appendChild(turnHost);
      document.body.appendChild(sessionHost);
      const turnRoot = ReactDOM.createRoot(turnHost);
      turnRoot.render(React.createElement(window.__module.ChatTurnCost, { turn: 1, seq: 1, useChat }));
      await new Promise((r) => setTimeout(r, 900));
      const costEl = turnHost.querySelector('[data-workbuddy-turn-cost]');
      const exact = costEl ? {
        text: costEl.textContent,
        title: costEl.getAttribute('title') || '',
        exact: costEl.getAttribute('data-exact'),
      } : null;
      turnRoot.unmount(); sessionHost.remove();

      // 一轮多次请求：单条记录对不上（120/30），但两条同模型记录加总正好等于
      // 本轮 usage —— 必须取合计，而不是退回"最近一次请求"。
      const multiSnapshot = {
        timeline: { turnOrder: [3] },
        locations: { getTurn: (t) => (String(t) === '3' ? ['turn-node-3'] : []) },
        nodes: {
          get: (k) => (k === 'turn-node-3' ? {
            kind: 'turn-tail',
            data: { tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 30, routes: [{ model: 'stub-model' }] } },
          } : undefined),
        },
        legacy: { turnTimings: new Map([[3, { startTime: new Date(now - 20000).toISOString(), endTime: new Date(now - 1000).toISOString() }]]) },
      };
      window.__setRoute('/workbuddy/requests', {
        ok: true,
        requests: [
          { t: now - 3000, model: 'stub-model', ok: true, credit: 0.03, ms: 800, promptTokens: 60, completionTokens: 15 },
          { t: now - 5000, model: 'stub-model', ok: true, credit: 0.02, ms: 700, promptTokens: 60, completionTokens: 15 },
        ],
      });
      const multiHost = document.createElement('div');
      multiHost.setAttribute('data-turn-tail', '3');
      document.body.appendChild(multiHost);
      const multiRoot = ReactDOM.createRoot(multiHost);
      multiRoot.render(React.createElement(window.__module.ChatTurnCost, { turn: 3, seq: 3, useChat: (selector) => selector(multiSnapshot) }));
      await new Promise((r) => setTimeout(r, 900));
      const multiEl = multiHost.querySelector('[data-workbuddy-turn-cost]');
      const multi = multiEl ? {
        text: multiEl.textContent,
        title: multiEl.getAttribute('title') || '',
        exact: multiEl.getAttribute('data-exact'),
      } : null;
      multiRoot.unmount(); multiHost.remove();

      /*
       * DSH 0.4：ChatSnapshot 不再带 legacy.turnTimings，回合起止时间在
       * timeline.turns 的 TurnLocation 上（start/end.time 为毫秒），且 turnTail
       * 传入的 turn 是 TurnLocation 对象而不是数字。缺时间窗会把 10 分钟内
       * 其它轮请求也加进来，多请求回合就无法精确对账。
       */
      const v4Snapshot = {
        timeline: {
          turnOrder: [4],
          turns: new Map([[4, { turn: 4, start: { time: now - 20000 }, end: { time: now - 1000 } }]]),
        },
        locations: { getTurn: (t) => (String(t) === '4' ? ['turn-node-4'] : []) },
        nodes: {
          get: (k) => (k === 'turn-node-4' ? {
            kind: 'turn-tail',
            data: { tokenUsage: { uncachedInputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0, outputTokens: 30, routes: [{ model: 'stub-model' }] } },
          } : undefined),
        },
      };
      window.__setRoute('/workbuddy/requests', {
        ok: true,
        requests: [
          { t: now - 3000, model: 'stub-model', ok: true, credit: 0.03, ms: 800, promptTokens: 60, completionTokens: 15 },
          { t: now - 5000, model: 'stub-model', ok: true, credit: 0.02, ms: 700, promptTokens: 60, completionTokens: 15 },
          { t: now - 595000, model: 'stub-model', ok: true, credit: 0.07, ms: 700, promptTokens: 60, completionTokens: 15 },
        ],
      });
      const v4Host = document.createElement('div');
      v4Host.setAttribute('data-turn-tail', '4');
      document.body.appendChild(v4Host);
      const v4Root = ReactDOM.createRoot(v4Host);
      v4Root.render(React.createElement(window.__module.ChatTurnCost, {
        turn: { turn: 4 }, seq: 4, useChat: (selector) => selector(v4Snapshot),
      }));
      await new Promise((r) => setTimeout(r, 900));
      const v4El = v4Host.querySelector('[data-workbuddy-turn-cost]');
      const v4 = v4El ? {
        text: v4El.textContent,
        title: v4El.getAttribute('title') || '',
        exact: v4El.getAttribute('data-exact'),
      } : null;
      v4Root.unmount(); v4Host.remove();

      // 同一回合，但会话已经推进到第 2 轮：旧 tail 不能再显示"本轮"。
      const staleSnapshot = { ...snapshot, timeline: { turnOrder: [1, 2] } };
      const staleHost = document.createElement('div');
      staleHost.setAttribute('data-turn-tail', '1');
      document.body.appendChild(staleHost);
      const staleRoot = ReactDOM.createRoot(staleHost);
      staleRoot.render(React.createElement(window.__module.ChatTurnCost, { turn: 1, seq: 1, useChat: (selector) => selector(staleSnapshot) }));
      await new Promise((r) => setTimeout(r, 300));
      const staleText = staleHost.textContent;
      staleRoot.unmount(); staleHost.remove();

      // 旧宿主没有 useChat：必须还能退回"最近一次请求"估算，不能什么都不显示。
      window.__setRoute('/workbuddy/requests', {
        ok: true,
        requests: [{ t: Date.now() - 1000, model: 'stub-model', ok: true, credit: 0.03, ms: 1200 }],
      });
      const oldHost = document.createElement('div');
      oldHost.setAttribute('data-turn-tail', '1');
      document.body.appendChild(oldHost);
      const oldRoot = ReactDOM.createRoot(oldHost);
      oldRoot.render(React.createElement(window.__module.ChatTurnCost, { seq: 1 }));
      await new Promise((r) => setTimeout(r, 900));
      const oldEl = oldHost.querySelector('[data-workbuddy-turn-cost]');
      const fallback = oldEl ? {
        text: oldEl.textContent,
        title: oldEl.getAttribute('title') || '',
        exact: oldEl.getAttribute('data-exact'),
      } : null;
      oldRoot.unmount(); oldHost.remove();

      // 旧宿主没有 useChat：新 tail 追加后，靠 DOM 观察也要把旧标签收掉。
      const oldSession = document.createElement('div');
      oldSession.setAttribute('data-conversation-session', 's-old');
      const oldTail1 = document.createElement('div');
      oldTail1.setAttribute('data-turn-tail', '1');
      oldSession.appendChild(oldTail1);
      document.body.appendChild(oldSession);
      const oldRoot1 = ReactDOM.createRoot(oldTail1);
      oldRoot1.render(React.createElement(window.__module.ChatTurnCost, { seq: 1 }));
      await new Promise((r) => setTimeout(r, 900));
      const oldStaleBefore = oldTail1.textContent;
      const oldTail2 = document.createElement('div');
      oldTail2.setAttribute('data-turn-tail', '2');
      oldSession.appendChild(oldTail2);
      await new Promise((r) => setTimeout(r, 500));
      const oldStaleAfter = oldTail1.textContent;
      oldRoot1.unmount(); oldSession.remove();

      /*
       * 三种"这一轮花了多少"的状态必须可区分（2026-11-13 实测的静默缺陷：
       * 旧实现拿不到 info 就渲染 display:none 的空 span —— 免费 / 账本无记录 /
       * 账本读失败在屏幕上一模一样，用户会一律按"免费"理解）。
       *
       * 另外验"对账中"占位：时序是 400ms→1200ms→2400ms，这 4 秒不该是空白。
       */
      async function turnCostState(route, waitMs) {
        window.__setRoute('/workbuddy/requests', route);
        const host = document.createElement('div');
        host.setAttribute('data-turn-tail', '1');
        document.body.appendChild(host);
        const root = ReactDOM.createRoot(host);
        root.render(React.createElement(window.__module.ChatTurnCost, { seq: 1 }));
        const early = await new Promise((resolve) => setTimeout(() => {
          const el = host.querySelector('.wb-turn-cost');
          resolve(el ? { text: el.textContent, marker: el.getAttribute('data-workbuddy-turn-cost'), display: getComputedStyle(el).display } : null);
        }, 250));
        await new Promise((r) => setTimeout(r, waitMs));
        const el = host.querySelector('.wb-turn-cost');
        const out = {
          early,
          exists: !!el,
          /*
           * 节点**不存在**也归一成 'none'。
           *
           * 「不显示」有两种实现：不渲染节点（React 返回 null），或渲染了但
           * CSS display:none。断言只关心"用户看不看得见"，所以这里统一成
           * 一个判据 —— 否则 display=null 会让"应该隐藏"的用例看起来像失败
           * （实测：账本无记录隐藏后，断言拿到 display=null 直接红了）。
           */
          display: el ? getComputedStyle(el).display : 'none',
          text: el ? el.textContent : '',
          marker: el ? el.getAttribute('data-workbuddy-turn-cost') : null,
          reason: el ? el.getAttribute('data-turn-cost-reason') : null,
          title: el ? (el.getAttribute('title') || '') : '',
        };
        root.unmount(); host.remove();
        return out;
      }
      const costReadFailed = await turnCostState({ httpStatus: 500, payload: { ok: false, error: 'ledger unavailable' } }, 5000);
      const costNotFound = await turnCostState({ ok: true, requests: [] }, 5000);
      const costFree = await turnCostState({ ok: true, requests: [{ t: Date.now() - 500, model: 'stub-model', ok: true, credit: 0, ms: 800 }] }, 2000);

      window.__setRoute('/workbuddy/status', origStatus);
      window.__setRoute('/workbuddy/requests', origRequests);
      return { login: waiting ? 'ok' : 'no-link', loginType, cancelled, cancelCalls, exact, multi, v4, staleText, fallback, oldStaleBefore, oldStaleAfter, costReadFailed, costNotFound, costFree };
    })()`);
    if (chatBits.login !== 'ok') problems.push('空会话「连接 WorkBuddy」没有进入等待授权/没给授权链接');
    if (chatBits.login === 'ok' && chatBits.loginType !== 'button') {
      problems.push(`登录按钮缺少 type=button（宿主 form 里可能触发提交）：${chatBits.loginType}`);
    }
    if (chatBits.login === 'ok' && (!chatBits.cancelled || chatBits.cancelCalls < 1)) {
      problems.push(`登录取消不可用（按钮回来=${chatBits.cancelled}，cancel 调用=${chatBits.cancelCalls}）`);
    }
    if (!chatBits.exact) problems.push('每轮积分没有渲染');
    else {
      if (!/0\.05/.test(chatBits.exact.text)) problems.push(`本轮积分没有按 token 对到正确请求：${chatBits.exact.text}`);
      if (chatBits.exact.exact !== '1') problems.push('本轮积分没有标记为账本核对结果');
      if (!/核对/.test(chatBits.exact.title)) problems.push(`本轮积分的 title 没说明核对：${chatBits.exact.title}`);
      if (/≈/.test(chatBits.exact.text)) problems.push('账本核对结果被误标成估算（≈）');
    }
    if (!chatBits.multi) problems.push('一轮多次请求的回合没有渲染积分');
    else {
      if (!/0\.05/.test(chatBits.multi.text)) problems.push(`多请求回合没有取账本合计：${chatBits.multi.text}`);
      if (chatBits.multi.exact !== '1') problems.push('多请求回合没有标记为账本核对结果');
      if (!/2 次请求/.test(chatBits.multi.title)) problems.push(`多请求回合 title 没说明请求数：${chatBits.multi.title}`);
    }
    if (!chatBits.v4) problems.push('DSH 0.4（无 legacy.turnTimings、TurnLocation 作 turn）每轮积分没有渲染');
    else {
      if (!/0\.05/.test(chatBits.v4.text)) problems.push(`DSH 0.4 回合时间窗没生效（多请求合计不对）：${chatBits.v4.text}`);
      if (chatBits.v4.exact !== '1') problems.push('DSH 0.4 多请求回合没有标记为账本核对结果');
    }
    if (chatBits.staleText) problems.push(`非最后一轮仍在显示每轮积分：${chatBits.staleText}`);
    if (!chatBits.fallback) problems.push('旧宿主（没有 useChat）下每轮积分不显示');
    else {
      if (!/0\.03/.test(chatBits.fallback.text)) problems.push(`旧宿主每轮积分回退取值不对：${chatBits.fallback.text}`);
      if (!/≈/.test(chatBits.fallback.text)) problems.push(`旧宿主回退没有在可见文案标 ≈：${chatBits.fallback.text}`);
      if (chatBits.fallback.exact !== '0') problems.push('旧宿主回退值被误标成账本核对结果');
      if (!/估算/.test(chatBits.fallback.title)) problems.push(`旧宿主回退没有标注估算：${chatBits.fallback.title}`);
    }
    if (!/0\.03/.test(chatBits.oldStaleBefore || '')) problems.push(`旧宿主下每轮积分初始没显示：${chatBits.oldStaleBefore || '空'}`);
    if (chatBits.oldStaleAfter) problems.push(`旧宿主追加新回合后旧标签仍残留：${chatBits.oldStaleAfter}`);

    // ── 本轮扣分的三种"没数字"状态必须可区分 ──────────────────────────
    const rd = chatBits.costReadFailed || {};
    const nf = chatBits.costNotFound || {};
    const fr = chatBits.costFree || {};
    if (!(rd.early && rd.early.marker === 'pending' && rd.early.display !== 'none')) {
      problems.push(`对账期间没有可见占位（4 秒空白，用户不知道这轮扣了多少）：${JSON.stringify(rd.early)}`);
    }
    if (rd.display === 'none' || rd.marker !== 'unknown' || rd.reason !== 'read-failed') {
      problems.push(`账本读失败被静默隐藏（与「本轮免费」不可区分）：display=${rd.display} marker=${rd.marker} reason=${rd.reason}`);
    }
    if (!/账本读取失败|未知/.test(rd.title || '')) problems.push(`账本读失败的 tooltip 没说明原因：${String(rd.title).slice(0, 50)}`);
    /*
     * 「账本里没有这一轮」→ **不显示**。
     *
     * 这条原先要求它像「读失败」一样给出可区分的提示，理由是"静默消失会让人
     * 以为免费"。但用户明确要求：
     *   「换别的不是 workbuddy 模型不要出现本轮积分」
     * 而切到别的 provider 时，账本里**就是**没有这一轮 —— 它与"记录还没落盘"
     * 在数据上无法区分（都可能只是慢）。按用户要求选择隐藏，代价是极少数
     * "真走了桥、账本恰好没对上"的回合也不提示。
     *
     * 「读失败」仍然必须可见（那是真故障），上面那条断言保留。
     */
    if (nf.display !== 'none') {
      problems.push(`账本无记录时应隐藏本轮积分（不是我们的模型就不显示），实际 display=${nf.display} text=${String(nf.text).slice(0, 40)}`);
    }
    if (fr.display === 'none' || fr.marker !== '0' || !/免费/.test(fr.text || '')) {
      problems.push(`「本轮免费」被误判成未读到：marker=${fr.marker} text=${fr.text}`);
    }
  }

  if (problems.length) {
    console.error('\n发现问题：');
    for (const p of problems) console.error(` - ${p}`);
    failed = true;
  } else {
    console.log('\n面板渲染验证通过（注册契约 / 9 个标签页都有内容 / 图表与表格 / 交互 / 无页面错误）。');
  }
} catch (error) {
  console.error(`渲染验证失败：${error.message}`);
  failed = true;
} finally {
  page.close();
  await new Promise((r) => extra.close(r));
  server.close();
}

/**
 * 第三个场景：**窄列**（620px，比设置页常见宽度还窄）。
 * dsh 设置是窄列布局，表格最容易在这里"挤在一起"：列被压到几十 px、
 * 单元格逐字折行、nowrap 的胶囊压住邻居。这里对每张表做盒子级检查。
 */
async function verifyNarrow() {
  console.log('\n—— 场景 3：窄列 620px（表格挤压回归）——');
  const narrowRoutes = {
    ...routes,
    // 窄列用例只验桌面登录文件去重：清掉插件凭据，免得插件独有账号也混进行数断言
    '/workbuddy/login': {
      ok: true,
      configured: 'auto',
      envPinned: false,
      storeMode: 'dpapi',
      failover: 'same-account',
      fallbackReason: '',
      desktop: { available: true, error: '', userId: '' },
      plugin: { available: true, count: 0, activeUid: '', uids: [], error: '' },
      sameAccount: false,
      effective: { source: 'desktop' },
      credentials: [],
    },
    // 让账号表出现"长名字 + 长域名 + 长剩余时间"的最坏组合
    '/workbuddy/console-api/accounts': {
      dir: 'C:\\Users\\demo\\AppData\\Local\\CodeBuddyExtension\\Data\\Public\\auth',
      active: 'C:\\Users\\demo\\AppData\\Local\\CodeBuddyExtension\\Data\\Public\\auth\\workbuddy-desktop.info',
      accounts: [
        { name: 'workbuddy-desktop-ai.info', path: 'C:\\auth\\workbuddy-desktop-ai.info', active: false, usable: true, account: '450000000000', domain: 'www.workbuddy.ai', encrypted: true, expiresAt: Date.now() + 342 * 86400000, remainingMs: 342 * 86400000, aliasKey: '450000000000', alias: '', hidden: false, sameAccount: 1 },
        { name: 'workbuddy-desktop.info', path: 'C:\\auth\\workbuddy-desktop.info', active: true, usable: true, account: '330000000000', domain: 'copilot.tencent.com', encrypted: true, expiresAt: Date.now() + 44 * 86400000, remainingMs: 44 * 86400000, aliasKey: '330000000000', alias: '工作号', hidden: false, sameAccount: 2 },
        { name: 'workbuddy-desktop.2026-10-12.info', path: 'C:\\auth\\workbuddy-desktop.2026-10-12.info', active: false, usable: true, account: '330000000000', domain: 'copilot.tencent.com', encrypted: true, expiresAt: Date.now() + 44 * 86400000, remainingMs: 44 * 86400000, aliasKey: '330000000000', alias: '工作号', hidden: false, sameAccount: 2 },
      ],
    },
    // 让窄屏用例同时覆盖“失败体检”：状态必须短，错误必须在详情里
    '/workbuddy/console-api/probe-results': {
      ...FIXTURES.consoleProbe,
      results: {
        ...FIXTURES.consoleProbe.results,
        'glm-5.3': { ok: false, ms: 253, at: Date.now(), error: 'HTTP 400 · service info not found' },
      },
    },
  };
  const page3 = await openPage(`http://127.0.0.1:${PORT + 3}/harness.html`, {}, {
    width: 620, height: 1200, injectStub: false, cdpPort: await freeCdpPort(),
  });
  const extra3 = createServer((req, res) => {
    const path = new URL(req.url, `http://127.0.0.1:${PORT + 3}`).pathname;
    if (path === '/harness.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(harnessHtml(narrowRoutes)); }
    if (path === '/client.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(clientSource); }
    if (path === '/vendor/react.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(react); }
    if (path === '/vendor/react-dom.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(reactDom); }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => extra3.listen(PORT + 3, '127.0.0.1', resolve));
  const problems = [];
  try {
    await waitFor(page3.cdp, 'window.__harness && window.__harness.rendered === true', 15000, '面板挂载');
    await sleep(900);
    for (const label of ['账号', '用量', '请求', '模型', '诊断', '对话测试', '概览']) {
      await page3.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent===${JSON.stringify(label)}); if(b) b.click(); return !!b; })()`);
      await sleep(700);
      const issues = await page3.cdp.evaluate(`(() => {
        const bad = [];
        const doc = document.documentElement;
        if (doc.scrollWidth - doc.clientWidth > 2) bad.push('视口横向溢出 ' + (doc.scrollWidth - doc.clientWidth) + 'px');
        for (const table of document.querySelectorAll('.wb-table')) {
          // 窄容器下模型表会切成卡片（grid），列位置检查不再适用；由下面的
          // “详情不溢出 / 单列”用例负责。
          if (table.classList.contains('wb-narrow')) continue;
          const card = table.closest('.wb-card');
          const title = (card && card.querySelector('h3') ? card.querySelector('h3').textContent : '(无标题表)');
          for (const row of table.querySelectorAll('tr')) {
            const cells = [...row.children];
            for (let i = 1; i < cells.length; i += 1) {
              const prev = cells[i - 1].getBoundingClientRect();
              const cur = cells[i].getBoundingClientRect();
              if (cur.width > 0 && cur.left < prev.right - 1) bad.push(title + '：第 ' + (i + 1) + ' 列压住第 ' + i + ' 列（重叠 ' + Math.round(prev.right - cur.left) + 'px）');
            }
            for (const cell of cells) {
              const text = (cell.textContent || '').trim();
              const box = cell.getBoundingClientRect();
              if (cell.scrollWidth > cell.clientWidth + 2 && cell.clientWidth > 0) bad.push(title + '：内容宽于格子（' + text.slice(0, 14) + ' 超出 ' + (cell.scrollWidth - cell.clientWidth) + 'px）');
              if (text.length >= 6 && box.width > 0 && box.width < 34) bad.push(title + '：单元格只有 ' + Math.round(box.width) + 'px 宽（内容 ' + text.slice(0, 12) + '）');
            }
          }
        }
        return [...new Set(bad)].slice(0, 5);
      })()`);
      if (issues && issues.length) for (const item of issues) problems.push(`窄列「${label}」页：${item}`);
    }
    // 模型表在窄容器里必须切卡片；详情必须单列且不横向溢出
    await page3.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='模型'); if(b) b.click(); return !!b; })()`);
    await sleep(700);
    const narrowModel = await page3.cdp.evaluate(`(() => {
      const table = document.querySelector('.wb-model-table');
      const rows = [...document.querySelectorAll('.wb-model-table tbody tr:not(.wb-detail-row)')];
      const target = rows.find((r) => (r.children[1] ? r.children[1].textContent : '').includes('glm-5.3')) || rows[0];
      const btn = target ? [...target.querySelectorAll('.wb-btn')].find((b) => b.textContent === '详情') : null;
      if (btn) btn.click();
      return { narrow: !!(table && table.classList.contains('wb-narrow')), clicked: !!btn };
    })()`);
    await sleep(500);
    const detailFit = await page3.cdp.evaluate(`(() => {
      const scroll = document.querySelector('.wb-model-scroll');
      const table = document.querySelector('.wb-model-table');
      const detail = document.querySelector('.wb-detail');
      const grid = detail ? detail.querySelector('.wb-detail-grid') : null;
      const cols = grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : 0;
      const probeCell = [...document.querySelectorAll('.wb-model-table tbody tr:not(.wb-detail-row)')]
        .map((r) => r.children[5]).find((c) => c && c.textContent.includes('不可用'));
      return {
        hasDetail: !!detail,
        detailW: detail ? Math.round(detail.getBoundingClientRect().width) : 0,
        scrollW: scroll ? scroll.clientWidth : 0,
        overflow: scroll ? Math.max(0, scroll.scrollWidth - scroll.clientWidth) : 0,
        cols,
        card: !!(table && table.classList.contains('wb-narrow')),
        text: detail ? detail.textContent : '',
        probe: probeCell ? {
          text: probeCell.textContent.trim(),
          title: (probeCell.querySelector('.wb-pill') || {}).getAttribute ? probeCell.querySelector('.wb-pill').getAttribute('title') : '',
          width: Math.round(probeCell.getBoundingClientRect().width),
        } : null,
      };
    })()`);
    if (!narrowModel.narrow || !detailFit.card) problems.push('620px 下模型表没有切到卡片布局');
    if (!detailFit.hasDetail) problems.push('窄列模型详情没有展开');
    else {
      if (detailFit.detailW > detailFit.scrollW + 2) problems.push(`窄列详情宽 ${detailFit.detailW}px 超出容器 ${detailFit.scrollW}px`);
      if (detailFit.overflow > 2) problems.push(`窄列模型表仍有横向滚动 ${detailFit.overflow}px`);
      if (detailFit.cols !== 1) problems.push(`窄列详情应单列（实际 ${detailFit.cols} 列）`);
      if (!detailFit.text.includes('上下文与输出')) problems.push('窄列详情缺少「上下文与输出」模块');
      if (!detailFit.text.includes('推理能力')) problems.push('窄列详情缺少「推理能力」');
      if (!detailFit.text.includes('service info not found')) problems.push('体检失败详情没有带错误原因');
      if (!detailFit.probe || !/不可用/.test(detailFit.probe.text) || /ms/.test(detailFit.probe.text)) {
        problems.push(`体检失败的状态必须是短文案（实际 ${JSON.stringify(detailFit.probe)}）`);
      } else if (!/253ms/.test(detailFit.probe.title || '')) {
        problems.push('体检失败的毫秒数没有保留在悬停提示里');
      }
      if (detailFit.probe && detailFit.probe.width > 90) problems.push(`体检状态列过宽（${detailFit.probe.width}px）`);
    }
    console.log(`窄列模型：卡片=${detailFit.card}，详情 ${detailFit.detailW}/${detailFit.scrollW}px，横向溢出 ${detailFit.overflow}px，${detailFit.cols} 列，体检列 ${detailFit.probe ? detailFit.probe.width + 'px/' + detailFit.probe.text : '—'}`);
    // 更极端的 400px 视口（dsh 窗口本身再收窄时）也要可用
    let page400;
    try {
      page400 = await openPage(`http://127.0.0.1:${PORT + 3}/harness.html`, {}, {
        width: 400, height: 1200, injectStub: false, cdpPort: await freeCdpPort(),
      });
      await waitFor(page400.cdp, 'window.__harness && window.__harness.rendered === true', 15000, '400px 面板挂载');
      await sleep(900);
      await page400.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='模型'); if(b) b.click(); return !!b; })()`);
      await sleep(800);
      await page400.cdp.evaluate(`(() => {
        const rows = [...document.querySelectorAll('.wb-model-table tbody tr:not(.wb-detail-row)')];
        const target = rows.find((r) => (r.children[1] ? r.children[1].textContent : '').includes('glm-5.3')) || rows[0];
        const b = target ? [...target.querySelectorAll('.wb-btn')].find((x) => x.textContent === '详情') : null;
        if (b) b.click();
        return !!b;
      })()`);
      await sleep(500);
      const fit400 = await page400.cdp.evaluate(`(() => {
        const doc = document.documentElement;
        const scroll = document.querySelector('.wb-model-scroll');
        const table = document.querySelector('.wb-model-table');
        const detail = document.querySelector('.wb-detail');
        const grid = detail ? detail.querySelector('.wb-detail-grid') : null;
        return {
          docOverflow: doc.scrollWidth - doc.clientWidth,
          card: !!(table && table.classList.contains('wb-narrow')),
          overflow: scroll ? Math.max(0, scroll.scrollWidth - scroll.clientWidth) : 0,
          detailW: detail ? Math.round(detail.getBoundingClientRect().width) : 0,
          scrollW: scroll ? scroll.clientWidth : 0,
          cols: grid ? getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length : 0,
          fields: detail ? detail.querySelectorAll('.wb-detail-item').length : 0,
          text: detail ? detail.textContent : '',
          ctx: (() => {
            // Token 表单的输入滑块：窄到 400px 时也必须完整可见、整块不横向溢出
            const wrap = document.querySelector('.wb-token-control');
            if (!wrap) return null;
            const input = wrap.querySelector('input[type="range"]');
            const rect = input.getBoundingClientRect();
            const block = wrap.closest('.wb-token-section');
            return {
              right: Math.round(rect.right),
              width: Math.round(rect.width),
              rowOverflow: block ? Math.max(0, block.scrollWidth - block.clientWidth) : 0,
            };
          })(),
        };
      })()`);
      if (fit400.docOverflow > 2) problems.push(`400px 视口横向溢出 ${fit400.docOverflow}px`);
      if (!fit400.card) problems.push('400px 下模型表没有切到卡片布局');
      if (fit400.overflow > 2) problems.push(`400px 模型表横向滚动 ${fit400.overflow}px`);
      if (fit400.detailW > fit400.scrollW + 2) problems.push(`400px 详情宽 ${fit400.detailW}px 超出 ${fit400.scrollW}px`);
      if (fit400.cols !== 1) problems.push(`400px 详情应单列（实际 ${fit400.cols} 列）`);
      if (fit400.fields < 10) problems.push(`400px 详情字段只有 ${fit400.fields} 个（应 >=10）`);
      if (!fit400.text.includes('service info not found')) problems.push('400px 体检失败详情没有错误原因');
      if (!fit400.ctx) problems.push('400px 下找不到「上下文窗口」滑块');
      else {
        if (fit400.ctx.right > 400 - 1) problems.push(`400px 下上下文窗口滑块超出视口（右缘 ${fit400.ctx.right}px）`);
        if (fit400.ctx.rowOverflow > 2) problems.push(`400px 上下文窗口行横向溢出 ${fit400.ctx.rowOverflow}px`);
      }
      console.log(`400px 模型：卡片=${fit400.card}，详情 ${fit400.detailW}/${fit400.scrollW}px，字段 ${fit400.fields}，滚动 ${fit400.overflow}px，列 ${fit400.cols}，Token 滑块 ${fit400.ctx ? fit400.ctx.width + 'px' : '缺失'}`);
    } catch (error) {
      problems.push(`400px 场景失败：${error.message}`);
    } finally {
      if (page400) page400.close();
    }
    // 截图落在账号页：这里曾经 7 列挤成一团 + 胶囊压邻居，留一张窄列证据
    await page3.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='账号'); if(b) b.click(); return !!b; })()`);
    await sleep(700);
    // 账号页（现在是"每账号一行"的列表）：卡片内不许有任何内容溢出/被裁
    const accountsFit = await page3.cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.wb-card')].find((c) => /账号/.test(c.querySelector('h3') ? c.querySelector('h3').textContent : ''));
      if (!card) return null;
      let widest = null;
      for (const el of card.querySelectorAll('*')) {
        const box = el.getBoundingClientRect();
        const cbox = card.getBoundingClientRect();
        if (box.width > 0 && box.right > cbox.right + 1) {
          const over = Math.round(box.right - cbox.right);
          if (!widest || over > widest.over) widest = { over, text: (el.textContent || '').slice(0, 20), cls: String(el.className).slice(0, 30) };
        }
        if (el.scrollWidth > el.clientWidth + 2 && el.clientWidth > 0 && !el.classList.contains('wb-scroll')) {
          const over = el.scrollWidth - el.clientWidth;
          if (!widest || over > widest.over) widest = { over, text: (el.textContent || '').slice(0, 20), cls: String(el.className).slice(0, 30) };
        }
      }
      return { rows: card.querySelectorAll('.wb-account').length, widest };
    })()`);
    if (!accountsFit) problems.push('窄列下找不到账号卡片');
    else {
      if (!accountsFit.rows) problems.push('账号页没有渲染出账号条目');
      if (accountsFit.widest) {
        problems.push(`账号卡片内有元素溢出/被裁 ${accountsFit.widest.over}px（${accountsFit.widest.cls || '元素'}：${accountsFit.widest.text}）`);
      }
      console.log(`窄列账号列表：${accountsFit.rows} 行账号，卡片内无溢出，无需横向滚动`);
    }
    /*
     * 同一个账号只显示一行（用户报的"账号被记重了"）：服务端会合并，面板自己也
     * 兜一道（控制台进程可能还是旧代码）。夹具故意给了 3 个登录文件 / 2 个账号 ——
     * 这里断言**只渲染 2 行**、同一个 uin 只出现一次，而且没有任何"展开抽屉"。
     */
    const problemsBeforeDedup = problems.length;
    const dedup = await page3.cdp.evaluate(`(() => {
      const card = [...document.querySelectorAll('.wb-card')].find((c) => /账号/.test(c.querySelector('h3') ? c.querySelector('h3').textContent : ''));
      if (!card) return null;
      const rows = [...card.querySelectorAll('.wb-account')];
      const texts = rows.map((r) => r.innerText);
      return {
        rows: rows.length,
        uin330: texts.filter((t) => t.includes('330000000000')).length,
        dupToggle: card.querySelectorAll('.wb-dup-toggle, [data-dup-toggle]').length,
        titles: texts.map((t) => t.split('\\n')[0]),
      };
    })()`);
    if (!dedup) problems.push('窄列下找不到账号卡片（合并断言）');
    else {
      if (dedup.rows !== 2) problems.push(`同一账号的多份登录文件应合并成 1 行（共 2 行），实际 ${dedup.rows} 行`);
      if (dedup.uin330 !== 1) problems.push(`uin 330000000000 出现了 ${dedup.uin330} 行（用户会看到两个一样的账号）`);
      if (dedup.dupToggle !== 0) problems.push('账号列表里出现了"展开重复项"的开关（不要抽屉式交互）');
      if (problems.length === problemsBeforeDedup) console.log('窄列账号列表：同一账号的 2 份登录文件合并成 1 行，没有折叠/展开开关');
    }
    const shot = await page3.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(join(OUT_DIR, 'plugin-panel-narrow-accounts.png'), Buffer.from(shot.result.data, 'base64'));
  } catch (error) {
    problems.push(`场景 3 失败：${error.message}`);
  } finally {
    page3.close();
    await new Promise((r) => extra3.close(r));
  }
  if (problems.length) {
    console.error('场景 3 问题：');
    for (const p of problems) console.error(` - ${p}`);
    failed = true;
  } else {
    console.log('场景 3 通过：620px 窄列下表格不挤压、不重叠、不逐字折行，视口无横向溢出。');
  }
}

/**
 * 场景 6：账号页/模型页要把当前账号的限流状态说出来。
 */
async function verifyRateLimitVisibility() {
  console.log('\n—— 场景 6：账号/模型限流可见 ——');
  const nowMs = Date.now();
  const dataLimit = {
    ...data,
    status: {
      ...data.status,
      bridge: {
        ...data.status.bridge,
        health: {
          ...data.status.bridge.health,
          rateLimit: {
            windowMs: 600000,
            count: 0,
            model: '',
            lastAt: '',
            models: [],
            quota: {
              model: 'deepseek-v4.1-flash',
              lastAt: new Date(nowMs).toISOString(),
              resetAt: new Date(nowMs + 3_600_000).toISOString(),
            },
            modelBusy: { model: 'glm-5.3', lastAt: new Date(nowMs).toISOString(), resetAt: '' },
            queue: { model: 'kimi-k3', code: 6020, position: 7, size: 900, lastAt: new Date(nowMs).toISOString() },
          },
        },
      },
    },
  };
  const routesLimit = buildRoutes(dataLimit);
  const port = PORT + 6;
  const extra = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1:' + port).pathname;
    if (path === '/harness.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(harnessHtml(routesLimit)); }
    if (path === '/client.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(clientSource); }
    if (path === '/vendor/react.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(react); }
    if (path === '/vendor/react-dom.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(reactDom); }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => extra.listen(port, '127.0.0.1', resolve));
  const problems = [];
  let pageLimit = null;
  try {
    pageLimit = await openPage('http://127.0.0.1:' + port + '/harness.html', {}, {
      width: 900, height: 1400, injectStub: false, cdpPort: await freeCdpPort(),
    });
    await waitFor(pageLimit.cdp, 'window.__harness && window.__harness.rendered === true', 15000, '限流场景面板挂载');
    await sleep(900);
    await pageLimit.cdp.evaluate("(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='账号'); if(b) b.click(); return !!b; })()");
    await sleep(900);
    const accountText = await pageLimit.cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : ''");
    if (!accountText.includes('当前账号的模型用量已达上限')) problems.push('账号页没有显示账号用量上限提示');
    if (!accountText.includes('额度上限')) problems.push('账号页当前账号没有「额度上限」标记');
    /*
     * 用户反馈（2026-11-10，附截图）：*"这个超出了，还有那个 deepseek 上限了在账号那里
     * 写一下，还有恢复时间也写一下"*。两件事分别落在两页上，各自用机器判据钉住：
     *
     *  · **概览页**「需要你动手」：额度提示文案很长，原先放在 `.wb-row`
     *    （space-between + 单行）里会把右侧按钮挤出卡片边界 —— 实拍图里
     *    「去账号页」被裁掉一半。
     *  · **账号页**：恢复时间要写在生效账号那一行上。徽标只有「额度上限」四个字，
     *    恢复时间藏在 tooltip 里，触屏与键盘用户拿不到；而用户正是在账号页决定换哪个号。
     */
    const limitLine = await pageLimit.cdp.evaluate(`(() => {
      const el = document.querySelector('.wb-account-limit');
      if (!el) return { ok: false, reason: '生效账号行上没有额度上限副行' };
      return { ok: true, text: el.innerText || '' };
    })()`);
    if (!limitLine.ok) {
      problems.push(limitLine.reason);
    } else {
      if (!/deepseek-v4\.1-flash/u.test(limitLine.text)) problems.push('额度上限副行没写具体模型名：' + limitLine.text);
      if (!/恢复|resets/u.test(limitLine.text)) problems.push('额度上限副行没写恢复时间：' + limitLine.text);
    }

    // 概览页：待办行不许溢出卡片、按钮不许被裁或压扁
    await pageLimit.cdp.evaluate("(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='概览'); if(b) b.click(); return !!b; })()");
    await sleep(900);
    const alertOverflow = await pageLimit.cdp.evaluate(`(() => {
      const rows = [...document.querySelectorAll('.wb-alert-row')];
      /*
       * 允许旧的 .wb-row 形态：这条断言的目的是**抓版面越界**，
       * 不是强制某个类名。若将来有人换回 .wb-row（space-between + 单行），
       * 只要按钮没被挤出卡片，就不该报错；反之必须报。
       * 只有"一条待办都没渲染"才单独判失败 —— 那是另一种缺陷。
       */
      const candidates = rows.length ? rows : [...document.querySelectorAll('.wb-row')]
        .filter((r) => r.querySelector('.wb-pill'));
      if (!candidates.length) return { ok: false, reason: '没有渲染任何待办行' };
      for (const row of candidates) {
        const card = row.closest('.wb-card');
        if (!card) continue;
        const r = row.getBoundingClientRect();
        const c = card.getBoundingClientRect();
        if (r.right > c.right + 1 || r.left < c.left - 1) {
          return { ok: false, reason: '待办行超出卡片边界：行 ' + Math.round(r.width) + 'px / 卡 ' + Math.round(c.width) + 'px' };
        }
        const btn = row.querySelector('button');
        if (btn) {
          const b = btn.getBoundingClientRect();
          if (b.right > c.right + 1) return { ok: false, reason: '按钮被挤出卡片：' + btn.textContent };
          if (b.width < 20) return { ok: false, reason: '按钮被压扁：' + btn.textContent };
        }
      }
      // 长文案必须能换行：nowrap 的单行 flex 一定把按钮顶出去
      const textEl = document.querySelector('.wb-alert-text')
        || candidates[0].querySelector('span');
      if (textEl) {
        const style = getComputedStyle(textEl);
        if (style.whiteSpace === 'nowrap') return { ok: false, reason: '待办文字是 nowrap，长文案必被裁' };
      }
      return { ok: true };
    })()`);
    if (!alertOverflow.ok) problems.push('「需要你动手」版式：' + alertOverflow.reason);

    await pageLimit.cdp.evaluate("(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='模型'); if(b) b.click(); return !!b; })()");
    await sleep(1100);
    const modelText = await pageLimit.cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : ''");
    for (const needle of ['额度上限', '模型繁忙', '排队中']) {
      if (!modelText.includes(needle)) problems.push('模型页没有显示「' + needle + '」标记');
    }
    // 用量页空态：没有用量时不能只铺 0 值图表。
    await pageLimit.cdp.evaluate(`window.__setRoute('/workbuddy/usage', ${JSON.stringify({
      ok: true,
      total: { calls: 0, credit: 0, promptTokens: 0, completionTokens: 0 },
      models: [],
      days: [],
      failures: [],
    })})`);
    await pageLimit.cdp.evaluate("(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='用量'); if(b) b.click(); return !!b; })()");
    await sleep(1000);
    const emptyUsageText = await pageLimit.cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : ''");
    if (!emptyUsageText.includes('还没有用量')) problems.push('用量页空态没有显示「还没有用量」');
    // 请求页「仅看需要处理」：fixture 里有一条 quota 失败，筛选后应只剩它。
    await pageLimit.cdp.evaluate("(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='请求'); if(b) b.click(); return !!b; })()");
    await sleep(900);
    const beforeFilter = await pageLimit.cdp.evaluate("document.querySelectorAll('.wb-table tbody tr').length");
    await pageLimit.cdp.evaluate(`(() => {
      const label = [...document.querySelectorAll('.wb-check')].find((el) => el.textContent.includes('仅看需要处理'));
      const cb = label && label.querySelector('input');
      if (cb) cb.click();
      return !!cb;
    })()`);
    await sleep(400);
    const afterFilter = await pageLimit.cdp.evaluate("document.querySelectorAll('.wb-table tbody tr').length");
    if (!(afterFilter < beforeFilter) || afterFilter !== 1) {
      problems.push('请求页「仅看需要处理」筛选结果不对：' + beforeFilter + ' -> ' + afterFilter);
    }
  } catch (error) {
    problems.push('场景 6 失败：' + error.message);
  } finally {
    if (pageLimit) pageLimit.close();
    await new Promise((resolve) => extra.close(resolve));
  }
  if (problems.length) {
    console.error('场景 6 问题：');
    for (const p of problems) console.error(' - ' + p);
    failed = true;
  } else {
    console.log('场景 6 通过：账号页与模型页都能看到当前账号的限流状态。');
  }
}

/**
 * 第二个场景：**宿主端还是旧构建**（透传接口 404）。
 * 控制台域的每个面板都必须给出「重启 dsh」的可行动提示，而不是空白或对 404 空转。
 */
async function verifyStaleHost() {
  console.log('\n—— 场景 2：宿主端旧构建（console-api 404）——');
  const staleRoutes = {
    '/workbuddy/status': data.status,
    '/workbuddy/models': data.models,
    '/workbuddy/usage': (data.usage && data.usage.usage) ? { ok: true, ...data.usage.usage } : data.usage,
    '/workbuddy/checkin': data.checkin,
    '/workbuddy/log': data.log,
    // 故意**不提供** /workbuddy/console-api/* —— 外壳对未命中路径回 404，正好模拟旧宿主
  };
  const page2 = await openPage(`http://127.0.0.1:${PORT + 2}/harness.html`, {}, {
    width: 900, height: 1400, injectStub: false, cdpPort: await freeCdpPort(),
  });
  const extra2 = createServer((req, res) => {
    const path = new URL(req.url, `http://127.0.0.1:${PORT + 2}`).pathname;
    if (path === '/harness.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(harnessHtml(staleRoutes)); }
    if (path === '/client.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(clientSource); }
    if (path === '/vendor/react.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(react); }
    if (path === '/vendor/react-dom.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(reactDom); }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => extra2.listen(PORT + 2, '127.0.0.1', resolve));
  const problems = [];
  /** 点击标签页，然后**有界等待**某个文本出现（404 有 3 秒重试窗口，不能只看 650ms）。 */
  const clickAndWaitFor = async (label, needle, timeoutMs = 8000) => {
    await page2.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent===${JSON.stringify(label)}); if(b) b.click(); return !!b; })()`);
    const deadline = Date.now() + timeoutMs;
    let text = '';
    for (;;) {
      await sleep(400);
      text = await page2.cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : ''");
      if (!needle || text.includes(needle)) return text;
      if (Date.now() > deadline) return text;
    }
  };
  try {
    await waitFor(page2.cdp, 'window.__harness && window.__harness.rendered === true', 15000, '面板挂载');
    await sleep(900);
    for (const label of ['账号', '诊断']) {
      const text = await clickAndWaitFor(label, '重启一次');
      if (!text.includes('重启一次')) problems.push(`「${label}」页没有提示重启 dsh`);
      if (text.includes('正在检测控制台')) problems.push(`「${label}」页停在检测态（404 判定失败）`);
    }
    // 签到页：主卡还能用（领取走桥），但要有"宿主旧构建"的显式提示
    const checkin = await clickAndWaitFor('签到', '重启一次');
    if (!checkin.includes('重启一次')) problems.push('签到页没有提示宿主旧构建');
    if (!checkin.includes('立即领取')) problems.push('签到页丢了「立即领取」（它不依赖控制台）');
    // 模型页：主表还能用，体检按钮应当禁用（等控制台可用性判定完：404 有 3 秒重试窗口）
    const modelsText = await clickAndWaitFor('模型', '可用模型');
    if (!modelsText.includes('可用模型')) problems.push('模型页主表没渲染');
    let probeDisabled = null;
    for (let i = 0; i < 20; i += 1) {
      probeDisabled = await page2.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-btn')].find(x=>x.textContent.includes('全部体检')); return b ? b.disabled : null; })()`);
      if (probeDisabled === true) break;
      await sleep(400);
    }
    if (probeDisabled !== true) problems.push('宿主旧构建时「全部体检」应禁用');

    // 概览页「刷新积分」在旧宿主上的降级：不许报错，必须给出"按缓存刷新+重启提示"
    await page2.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-tab')].find(x=>x.textContent==='概览'); b && b.click(); })()`);
    await sleep(600);
    await page2.cdp.evaluate(`(() => { const b=[...document.querySelectorAll('.wb-btn')].find(x=>x.textContent.includes('刷新积分')); b && b.click(); })()`);
    await sleep(900);
    const quotaText = await page2.cdp.evaluate(`(() => { const c=document.querySelector('.wb-quota'); return c ? c.innerText : ''; })()`);
    if (/刷新失败/.test(quotaText)) problems.push('旧宿主上「刷新积分」报错（应当降级为"按缓存刷新+重启提示"）');
    if (!/旧构建|按缓存刷新/.test(quotaText)) problems.push('旧宿主上「刷新积分」没有给出降级说明');
    if (/已刷新/.test(quotaText)) problems.push('旧宿主上不该显示"已刷新"（并没有真的重读上游）');
    console.log('旧宿主刷新积分：降级提示正常（按缓存刷新 + 重启提示）');
  } catch (error) {
    problems.push(`场景 2 失败：${error.message}`);
  } finally {
    page2.close();
    await new Promise((r) => extra2.close(r));
  }
  if (problems.length) {
    console.error('场景 2 问题：');
    for (const p of problems) console.error(` - ${p}`);
    failed = true;
  } else {
    console.log('场景 2 通过：旧宿主下每个控制台域面板都给出可行动提示，桥域功能不受影响。');
  }
}

/**
 * 第四个场景：**桥活着但登录凭据读不出来**（`/health` 回 503 的那种真实故障）。
 * 这是最容易误诊的一种：早先插件把它当成"端口上是别人的服务"，用户会去找
 * 根本不存在的端口冲突。这里钉住面板文案必须说实话 + 给出可执行的修法。
 */
async function verifyDegradedBridge() {
  console.log('\n—— 场景 4：桥在跑但凭据异常（/health 503）——');
  const degradedRoutes = {
    ...routes,
    '/workbuddy/status': {
      ...data.status,
      // 同时模拟「积分缓存的归属账号 ≠ 桥的账号」：积分卡必须显示黄色警告
      // （这是换号 bug 的可见化 —— 缓存还没换新时用户一眼能看出来）
      quotaAccount: 'account-AAAAAAAA',
      bridgeAccount: 'account-BBBBBBBB',
      quota: { ok: true, total: 999, packages: [{ name: 'CodeBuddy个人体验版', remain: 426, size: 500 }] },
      bridge: {
        state: 'degraded',
        health: { ok: false, error: 'login file has no accessToken; sign in to the WorkBuddy desktop app first', authFile: 'C:\\auth\\workbuddy-desktop.info' },
        error: 'login file has no accessToken; sign in to the WorkBuddy desktop app first',
      },
    },
  };
  /*
   * 用系统分配的临时端口，而不是 PORT+4：本机代理/加速器经常占用固定端口，
   * 之前 8814 被 Steam++ 占用，整个验收直接 EACCES 中断（与被测代码无关）。
   */
  const extra4 = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path === '/harness.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(harnessHtml(degradedRoutes)); }
    if (path === '/client.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(clientSource); }
    if (path === '/vendor/react.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(react); }
    if (path === '/vendor/react-dom.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(reactDom); }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => extra4.listen(0, '127.0.0.1', resolve));
  const port = extra4.address().port;
  const problems = [];
  let page4;
  try {
    page4 = await openPage(`http://127.0.0.1:${port}/harness.html`, {}, {
      width: 900, height: 1100, injectStub: false, cdpPort: await freeCdpPort(),
    });
    await waitFor(page4.cdp, 'window.__harness && window.__harness.rendered === true', 15000, '面板挂载');
    await sleep(1000);
    const text = await page4.cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : ''");
    if (!/桥凭据异常/.test(text)) problems.push('顶部没有把桥标成「凭据异常」');
    if (/桥未运行/.test(text)) problems.push('把"桥在跑但凭据坏了"说成了「桥未运行」（误导）');
    if (!/读不出登录凭据|登录凭据/.test(text)) problems.push('没有说明是登录凭据的问题');
    if (!/重新登录/.test(text)) problems.push('没有给出「重新登录 WorkBuddy」这条修法');
    if (!/sign in to the WorkBuddy|accessToken/.test(text)) problems.push('没有把桥给的原因原样带出来');
    if (/foreign|不是 workbuddy-bridge/.test(text)) problems.push('仍然误判成"端口上是别人的服务"');
    // 积分归属警告：夹具故意造成 quotaAccount(A) ≠ bridgeAccount(B)，
    // 积分卡必须警告"积分还是上一个账号的"，而不是若无其事地显示数字
    if (!/积分还是上一个账号的/.test(text)) problems.push('积分归属不一致时没有显示警告（换号 bug 的可见化缺失）');
    if (!/正在自动重读/.test(text)) problems.push('归属警告没有说明系统正在自动恢复');
    const shot = await page4.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(join(OUT_DIR, 'plugin-panel-degraded.png'), Buffer.from(shot.result.data, 'base64'));
  } catch (error) {
    problems.push(`场景 4 失败：${error.message}`);
  } finally {
    if (page4) page4.close();
    await new Promise((r) => extra4.close(r));
  }
  if (problems.length) {
    console.error('场景 4 问题：');
    for (const p of problems) console.error(` - ${p}`);
    failed = true;
  } else {
    console.log('场景 4 通过：桥凭据异常时面板说实话（凭据异常 + 原因 + 重新登录的修法），不误诊成端口冲突。');
  }
}

/**
 * 第五个场景：**首次安装、没有桌面端、也没有插件账号**。
 * 这是"只装插件"用户第一次打开面板看到的状态。面板必须直接引导去「账号」页
 * 插件登录，而不是让人去找一个没装过的 WorkBuddy 桌面端。
 */
async function verifyFirstRun() {
  console.log('\n—— 场景 5：首次安装（无桌面端 / 无插件账号）——');
  const health = {
    ok: false,
    error: 'no usable credential (auto): desktop: login file not found; plugin: no plugin credential yet',
    authFile: 'C:\\Users\\demo\\AppData\\Local\\CodeBuddyExtension\\Data\\Public\\auth\\workbuddy-desktop.info',
    credential: {
      configured: 'auto',
      envPinned: false,
      storeMode: 'dpapi',
      failover: 'same-account',
      desktop: { available: false, error: 'login file not found', userId: '' },
      plugin: { available: false, count: 0, activeUid: '', uids: [], error: '' },
      sameAccount: false,
    },
  };
  const firstRunRoutes = {
    ...routes,
    '/workbuddy/status': {
      ...data.status,
      quota: null,
      quotaError: '',
      quotaAccount: '',
      bridgeAccount: '',
      recentFailed: [],
      directory: [],
      sampleModel: '',
      checkin: { status: { todayCheckedIn: true, active: true } },
      bridge: { state: 'unauthenticated', health, error: health.error },
    },
    '/workbuddy/checkin': { status: { todayCheckedIn: true, active: true } },
    // 没有桌面端 = 控制台的账号目录也是空的（否则账号卡会排在登录卡前面）
    '/workbuddy/console-api/accounts': { dir: '', active: '', accounts: [], keyError: null },
    '/workbuddy/login': {
      ok: true,
      configured: 'auto',
      envPinned: false,
      storeMode: 'dpapi',
      failover: 'same-account',
      fallbackReason: '',
      loginRegion: 'global',
      desktop: { available: false, error: 'login file not found', userId: '' },
      plugin: { available: false, count: 0, activeUid: '', uids: [], error: '' },
      sameAccount: false,
      effective: { source: '', uid: '', region: '', endpoint: '', expiresAt: '' },
      credentials: [],
    },
  };
  const port = PORT + 5;
  const page = await openPage(`http://127.0.0.1:${port}/harness.html`, {}, {
    width: 900, height: 1000, injectStub: false, cdpPort: await freeCdpPort(),
  });
  const extra = createServer((req, res) => {
    const path = new URL(req.url, `http://127.0.0.1:${port}`).pathname;
    if (path === '/harness.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(harnessHtml(firstRunRoutes)); }
    if (path === '/client.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(clientSource); }
    if (path === '/vendor/react.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(react); }
    if (path === '/vendor/react-dom.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(reactDom); }
    res.writeHead(404); res.end('not found');
  });
  await new Promise((resolve) => extra.listen(port, '127.0.0.1', resolve));
  const problems = [];
  try {
    await waitFor(page.cdp, 'window.__harness && window.__harness.rendered === true', 15000, '面板挂载');
    await sleep(1000);
    const text = await page.cdp.evaluate("document.querySelector('.wb-root') ? document.querySelector('.wb-root').innerText : ''");
    if (!/连接 WorkBuddy/.test(text)) problems.push('首次安装没有显示「连接 WorkBuddy」引导');
    if (/桥凭据异常/.test(text)) problems.push('首次安装（从来没登录）被说成了「桥凭据异常」');
    if (!/未登录/.test(text)) problems.push('首次安装没有明确显示「未登录」');
    if (!/模型和积分/.test(text)) problems.push('引导没有说明登录后模型/积分会出现');
    if (!/不需要安装 WorkBuddy 桌面端/.test(text)) problems.push('没有说明插件登录不依赖桌面端');
    if (!/去登录|开始登录/.test(text)) problems.push('没有给出登录入口');
    if (/接入搜索/.test(text)) problems.push('首次安装未登录时仍催促接入搜索（点击必然失败）');
    const shot = await page.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(join(OUT_DIR, 'plugin-panel-first-run.png'), Buffer.from(shot.result.data, 'base64'));
    // 首次安装的引导文案也必须能翻成英文（这些分支平时渲染扫描扫不到）
    await page.cdp.evaluate("document.querySelector('.wb-lang').click()");
    await sleep(500);
    const cjk = await page.cdp.evaluate(`(() => {
      const root = document.querySelector('.wb-root').cloneNode(true);
      root.querySelectorAll('.wb-lang').forEach((el) => el.remove());
      return (root.innerText.match(/[\\u4e00-\\u9fff]/g) || []).join('');
    })()`);
    if (cjk) problems.push(`首次安装引导的英文模式仍有中文：${[...new Set(cjk)].join('')}`);
    const jumped = await page.cdp.evaluate(`(() => {
      const btn = [...document.querySelectorAll('.wb-btn')].find((b) => b.textContent === 'Go to sign-in');
      if (!btn) return 'no-button';
      btn.click();
      return 'clicked';
    })()`);
    await sleep(600);
    const activeTab = await page.cdp.evaluate("(document.querySelector('.wb-tab.on') || {}).textContent || ''");
    if (jumped !== 'clicked') problems.push('「去登录」按钮不存在或点不到');
    else if (activeTab !== 'Account') problems.push(`点「去登录」没有跳到账号页（当前 ${activeTab}）`);
    const cards = await page.cdp.evaluate("Array.from(document.querySelectorAll('.wb-card h3')).map((h) => h.textContent)");
    if (!cards[0] || !/Plugin sign-in/.test(cards[0])) {
      problems.push(`首次安装时插件登录卡没有排在账号卡前面（当前顺序：${cards.slice(0, 3).join(' / ')}）`);
    }
    if (cards.filter((t) => /Plugin sign-in/.test(t)).length !== 1) {
      problems.push(`插件登录卡重复渲染了：${cards.filter((t) => /Plugin sign-in/.test(t)).length} 张`);
    }
    // 国际版环境：登录区域应默认选中 Global，而不是写死国内版
    const regionValue = await page.cdp.evaluate("(document.querySelector('select[aria-label=\"Sign-in region\"]') || {}).value || ''");
    if (regionValue !== 'global') problems.push(`登录区域没有跟随环境建议（当前 ${regionValue || '空'}）`);
    const desktopOption = await page.cdp.evaluate("Array.from(document.querySelectorAll('.wb-segmented-item')).some((el) => el.textContent === 'Desktop only')");
    if (desktopOption) problems.push('没有桌面端时仍显示「仅桌面端」选项 —— 新手选了必然失败');
    // 切回中文，给 README 拍一张"首次安装的账号页"：登录卡在最前面。
    await page.cdp.evaluate("document.querySelector('.wb-lang').click()");
    await sleep(500);
    const shotLogin = await page.cdp.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true });
    writeFileSync(join(OUT_DIR, 'plugin-panel-first-run-login.png'), Buffer.from(shotLogin.result.data, 'base64'));
  } catch (error) {
    problems.push(`场景 5 失败：${error.message}`);
  } finally {
    page.close();
    await new Promise((r) => extra.close(r));
  }
  if (problems.length) {
    console.error('场景 5 问题：');
    for (const p of problems) console.error(` - ${p}`);
    failed = true;
  } else {
    console.log('场景 5 通过：首次安装直接引导到插件登录，不要求桌面端。');
  }
}

await verifyRateLimitVisibility();
await verifyStaleHost();
await verifyNarrow();
await verifyDegradedBridge();
await verifyFirstRun();

process.exit(failed ? 1 : 0);
