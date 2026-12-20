/**
 * 控制台「自绘控件」验收：自绘下拉（`.dd` / `Select.tsx`）与提示气泡（`.tip`）。
 *
 *   node tools/dev/test-ui-kit.mjs
 *
 * ## 为什么要单独一条
 *
 * 这些块都是「把系统自带的那一层换成本地绘制」，而它们**必须同时满足两个约束**：
 *   1. 用户看到的是自绘的那层（圆角、主题色、动画）；
 *   2. **原生控件仍然是真值来源** —— `.value` / `.options` / `change` 照旧，
 *      否则所有自动化用例（它们直接写 `.value` 再派 `change`）全部失效。
 *
 * 当前 React 版的 `Select.tsx` 把原生 `<select class="dd-native sr-only">`
 * 留在 DOM 里做真值来源，视觉层是 `.dd-trigger` 按钮 + portal 出来的
 * `.dd-menu[role=listbox]` 菜单（`.dd-item[role=option]`）。所以这里改为：
 *   - 每个自绘 Select 都有对应原生 select（且在 DOM 里隐藏保留，不露出系统原生框）；
 *   - 可见触发器盒模型正常、文案不为空；
 *   - 程序化写原生 `.value` + 派非冒泡 `change` 后触发器文案跟上；
 *   - 点菜单条目会写回原生 select、更新文案并收起菜单；
 *   - 动态渲染的 Select（#probeScope）同样由组件包装。
 *
 * 提示气泡还有个反直觉点：**浏览器没有禁用 `title` 提示的开关**，只能悬停时把
 * `title` 摘下来。所以断言里既要有「自绘气泡出现」，也要有「title 被摘下 / 移开后还原」。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { baseRoutes, CATALOG } from './fixtures.mjs';

const PORT = 8778;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const server = await startStaticServer(PORT);
const routes = baseRoutes({
  dshReady: false,
  catalog: CATALOG.map((m, i) => (i === 1 ? { ...m, badge: '限时免费' } : m)),
});
const { cdp, close } = await openPage(`http://127.0.0.1:${PORT}/`, routes, {
  width: 1280, height: 900, cdpPort: 9398,
  inject: `window.__ERRORS = []; window.addEventListener('error', (e) => window.__ERRORS.push(String(e.message)));`,
});

try {
  await waitFor(cdp, `document.querySelectorAll('#modelTable tbody tr').length > 0`, 15000, '模型表渲染');
  await waitFor(cdp, `!!(document.querySelector('#usageDays') && document.querySelector('#usageDays').closest('.dd'))`, 10000, '自绘下拉渲染');
  await sleep(700);

  // ── 1. 自绘 Select 与原生 select 的对应关系 ────────────────────────────
  const info = await q(cdp, `(() => {
    const sels = [...document.querySelectorAll('select')];
    const dds = [...document.querySelectorAll('.dd')];
    return {
      selects: sels.length,
      bound: sels.filter((s) => !!s.closest('.dd')).length,
      hiddenAll: sels.every((s) => {
        const cs = getComputedStyle(s);
        const r = s.getBoundingClientRect();
        return cs.position === 'absolute' && r.width <= 2 && r.height <= 2;
      }),
      dds: dds.length,
      nativeInDd: dds.filter((d) => !!d.querySelector('select.dd-native')).length,
      triggers: document.querySelectorAll('.dd-trigger').length,
      emptyLabels: [...document.querySelectorAll('.dd-label')].filter((e) => !e.textContent.trim()).length,
    };
  })()`);
  if (info.selects > 0 && info.dds > 0 && info.bound === info.dds && info.nativeInDd === info.dds
      && info.triggers === info.dds && info.hiddenAll) {
    pass(`${info.selects} 个原生 select 均隐藏保留为真值来源（${info.dds} 个由自绘 Select 包装，触发器 ${info.triggers} 个）`);
  } else {
    fail(`自绘下拉结构不完整：${JSON.stringify(info)}`);
  }
  if (info.emptyLabels === 0) pass('所有触发器都有文案（没有空白下拉）');
  else fail(`${info.emptyLabels} 个触发器文案为空`);

  // ── 2. 可见触发器盒模型 + 原生 select 仍是真值来源 ─────────────────────
  const box = await q(cdp, `(() => {
    const s = document.getElementById('usageDays');
    const t = s && s.closest('.dd') && s.closest('.dd').querySelector('.dd-trigger');
    if (!t) return null;
    const r = t.getBoundingClientRect();
    const sr = s.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height), nativeW: Math.round(sr.width), nativeH: Math.round(sr.height) };
  })()`);
  if (box && box.w > 40 && box.h >= 24) pass(`自绘触发器盒模型正常（${box.w}×${box.h}；原生 select 隐藏保留 ${box.nativeW}×${box.nativeH}）`);
  else fail(`自绘触发器盒模型异常：${JSON.stringify(box)}`);

  // 程序化写 .value + 派非冒泡 change（外部脚本习惯） → 触发器文案要跟上
  await q(cdp, `(() => { const s = document.getElementById('usageDays'); s.value = '1'; s.dispatchEvent(new Event('change')); })()`);
  try {
    await waitFor(cdp, `document.querySelector('#usageDays').closest('.dd').querySelector('.dd-label').textContent.trim() === '最近 1 天'`, 2000, '触发器文案跟随');
  } catch { /* 下面读取实际值给出失败信息 */ }
  const afterSet = await q(cdp, `(() => {
    const s = document.getElementById('usageDays');
    return { value: s.value, label: s.closest('.dd').querySelector('.dd-label').textContent };
  })()`);
  if (afterSet.value === '1' && afterSet.label.trim() === '最近 1 天') {
    pass(`程序化改值后触发器跟上：value=${afterSet.value} label=${afterSet.label}`);
  } else fail(`触发器没跟上：${JSON.stringify(afterSet)}`);

  // ── 3. 点菜单条目要写回原生 select 并派 change ─────────────────────────
  await q(cdp, `(() => {
    const t = document.getElementById('usageDays').closest('.dd').querySelector('.dd-trigger');
    t.scrollIntoView({ block: 'center' });
  })()`);
  // 等平滑滚动停稳（html { scroll-behavior: smooth }）：
  // Select 打开后收到 scroll 会立即收起，滚动还在跑时点开会"点了就关"。
  {
    let prevY = null;
    let stable = 0;
    for (let i = 0; i < 80; i++) {
      await sleep(50);
      const y = await q(cdp, `Math.round(window.scrollY)`);
      if (prevY !== null && y === prevY) {
        stable += 1;
        if (stable >= 2) break;
      } else {
        stable = 0;
      }
      prevY = y;
    }
    await sleep(100);
  }
  await q(cdp, `(() => { document.getElementById('usageDays').closest('.dd').querySelector('.dd-trigger').click(); })()`);
  await sleep(350);
  const menu = await q(cdp, `(() => {
    const m = document.querySelector('.dd-menu[role="listbox"]');
    if (!m) return { open: false };
    const items = [...m.querySelectorAll('[role="option"]')];
    return { open: true, items: items.length,
      radius: getComputedStyle(m).borderRadius,
      itemRadius: items[0] ? getComputedStyle(items[0]).borderRadius : null };
  })()`);
  if (menu.open && menu.items >= 2) {
    pass(`菜单打开，${menu.items} 个条目，圆角 ${menu.radius} / 条目 ${menu.itemRadius}`);
    await q(cdp, `(() => {
      const m = document.querySelector('.dd-menu[role="listbox"]');
      const items = m.querySelectorAll('[role="option"]');
      items[items.length - 1].click();
    })()`);
    await sleep(350);
    const picked = await q(cdp, `(() => {
      const s = document.getElementById('usageDays');
      const dd = s.closest('.dd');
      const t = dd.querySelector('.dd-trigger');
      return {
        value: s.value,
        label: dd.querySelector('.dd-label').textContent,
        expanded: t.getAttribute('aria-expanded'),
        menuGone: !document.querySelector('.dd-menu[role="listbox"]'),
      };
    })()`);
    if (picked.value === '30' && picked.label.trim() === '最近 30 天' && picked.expanded === 'false' && picked.menuGone) {
      pass(`点条目写回原生 select 并关菜单：value=${picked.value} label=${picked.label}`);
    } else fail(`点条目结果不对：${JSON.stringify(picked)}`);
  } else {
    fail(`菜单没打开或条目不对：${JSON.stringify(menu)}`);
    await q(cdp, `document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))`);
    await sleep(200);
  }

  // 动态渲染出来的 Select（#probeScope 由模型面板按目录渲染）同样由组件包装
  const dynamic = await q(cdp, `(() => {
    const s = document.getElementById('probeScope');
    if (!s) return { exists: false };
    const dd = s.closest('.dd');
    const t = dd && dd.querySelector('.dd-trigger');
    return {
      exists: true,
      wrapped: !!t,
      label: t ? (t.querySelector('.dd-label')?.textContent || '').trim() : '',
      options: s.options.length,
    };
  })()`);
  if (dynamic.exists && dynamic.wrapped && dynamic.label && dynamic.options >= 2) {
    pass(`动态渲染的 Select（#probeScope）也由自绘组件包装：${dynamic.label}（${dynamic.options} 项）`);
  } else fail(`动态渲染的 Select 没被正确包装：${JSON.stringify(dynamic)}`);

  // ── 4. 提示气泡 ────────────────────────────────────────────────────────
  // 自动挑一个**视口内可见**的带 title 元素（控制台是整页固定 + 内部滚动，
  // 写死选择器很容易落到视口外，鼠标事件就不会命中）
  const pick = await q(cdp, `(() => {
    const cands = [...document.querySelectorAll('[title]')].filter((e) => {
      const r = e.getBoundingClientRect();
      return r.width > 8 && r.height > 8 && r.top >= 0 && r.bottom <= innerHeight;
    }).sort((a, b) => (b.getAttribute('title') || '').length - (a.getAttribute('title') || '').length);
    const el = cands[0];
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { title: el.getAttribute('title'), x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  })()`);
  if (!pick) throw new Error('视口内找不到带 title 的元素');
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: pick.x, y: pick.y, buttons: 0 });
  await sleep(350);
  const tip = await q(cdp, `(() => {
    const el = document.elementFromPoint(${pick.x}, ${pick.y});
    const owner = el && el.closest('[title], [data-tip]');
    const t = document.getElementById('tip');
    return {
      tipExists: !!t,
      hidden: t ? t.hidden : null,
      text: t ? t.textContent : '',
      ownerTitle: owner ? owner.getAttribute('title') : null,
      radius: t ? getComputedStyle(t).borderRadius : null,
    };
  })()`);
  if (tip.tipExists && !tip.hidden && tip.text.trim()) pass(`悬停出现自绘气泡（圆角 ${tip.radius}）：${tip.text.slice(0, 40)}`);
  else fail(`气泡没出现：${JSON.stringify(tip)}`);
  if (tip.ownerTitle === null) pass('悬停期间 title 已摘下（原生提示框不会弹）');
  else fail(`悬停期间 title 还在：${tip.ownerTitle}`);

  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4, buttons: 0 });
  await sleep(300);
  const after = await q(cdp, `(() => {
    const t = document.getElementById('tip');
    const el = document.elementFromPoint(${pick.x}, ${pick.y});
    const owner = el && el.closest('[title], [data-tip]');
    return { tipHidden: t ? t.hidden : null, restored: owner ? owner.getAttribute('title') : null };
  })()`);
  if (after.tipHidden === true && after.restored === pick.title) pass('移开后气泡收起、title 还原');
  else fail(`移开后状态不对：${JSON.stringify(after)}`);

  // ── 5. 无运行时报错 ────────────────────────────────────────────────────
  const errs = await q(cdp, `window.__ERRORS || []`);
  if (!errs.length) pass('无运行时报错');
  else fail('运行时报错：' + errs.join(' | '));
} finally {
  close();
  server.close();
}

console.log(`\n${failures ? '✗ 失败 ' + failures + ' 项' : '✓ 全部通过'}`);
process.exit(failures ? 1 : 0);
