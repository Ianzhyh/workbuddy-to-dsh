/**
 * 控制台「整页切换」动效验收：主题切换与语言切换。
 *
 *   node tools/dev/test-transitions.mjs
 *
 * ## 这两处为什么必须有验收
 *
 * 它们是**整页状态换一次**，动画写错了不会报错、也不影响功能 —— 只会让人看到
 * 「啪一下」。历史上连着踩了三轮（逐属性补间漏属性、全局规则加 box-shadow 后
 * 性能崩塌、两段式计时器与 CSS 时长对不上），而**读 CSS 看不出来**。
 *
 * ## 现在的机制
 *
 * 交给平台的 View Transitions API：React 版的 `withViewTransition(cb)`
 * （`ConsoleContext.tsx` / `i18n.tsx`）包住状态变更，浏览器把「旧的一帧」
 * 「新的一帧」各自快照后自己交叉淡化。
 * 所以断言的对象是：
 *
 *   1. `startViewTransition` **真的被调用**（用 spy，不是查有没有 class）；
 *   2. 过渡期间存在 `::view-transition-old/new(root)` 的伪元素动画，
 *      **且 currentTime 在推进** —— 只有动画对象、不推进，等于没动；
 *   3. 状态落点正确（主题属性、lucide 太阳/月亮图标切换、语言文案）；
 *   4. **降级路径**：没有这个 API 时状态**照样要能切** ——
 *      动画是装饰，状态不能因为动画而丢；
 *   5. **reduce 下保留交叉淡化但压短**（颜色/透明度不是 motion），
 *      与 docs/DESIGN_SYSTEM.md §6.9 的约定一致。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { baseRoutes, CATALOG } from './fixtures.mjs';

const PORT = 8779;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(`http://127.0.0.1:${PORT}/`, baseRoutes({ dshReady: true, catalog: CATALOG }), {
  width: 1280, height: 900, cdpPort: 9397,
  inject: `window.__ERRORS = []; window.addEventListener('error', (e) => window.__ERRORS.push(String(e.message)));`,
});

/** 给 `startViewTransition` 装个计数器。 */
const SPY = `(() => {
  if (window.__vtSpy) return;
  window.__vtSpy = { calls: 0 };
  const orig = document.startViewTransition.bind(document);
  document.startViewTransition = (cb) => { window.__vtSpy.calls += 1; return orig(cb); };
})()`;

/** 过渡期间正在跑的伪元素动画（含进度，用来判「有没有在推进」）。 */
const PSEUDO = `document.getAnimations()
  .filter((a) => a.effect && a.effect.pseudoElement)
  .map((a) => ({ p: a.effect.pseudoElement, t: Math.round(a.currentTime || 0) }))`;

/**
 * 轮询等伪元素动画出现（最长 ~900ms，远短于过渡本身的时长）。
 *
 * 为什么不能只 `sleep(90)` 一次：伪元素是浏览器**下一帧**才建的，
 * 单次固定等待在机器忙的时候会取到空数组 —— 实测：**整套连跑时偶发**
 * `没有整页交叉淡化的伪元素动画：[]` 一次，单跑必过。
 * 那种红是时序噪声不是产品缺陷，但会把"全套绿"这个基线搅浑。
 */
async function waitPseudo(maxMs = 900) {
  const t0 = Date.now();
  let out = [];
  do {
    out = await q(cdp, PSEUDO);
    if (out.length) return out;
    await sleep(40);
  } while (Date.now() - t0 < maxMs);
  return out;
}

/**
 * 轮询采两次样，确认同一批伪元素动画的 `currentTime` 真的向前走了。
 * 返回 `{ first, later }`：first 是第一次看到动画时的采样，later 是推进后的采样。
 */
async function waitPseudoAdvance(maxMs = 900) {
  const t0 = Date.now();
  let first = [];
  let later = [];
  do {
    const cur = await q(cdp, PSEUDO);
    if (cur.length) {
      if (!first.length) first = cur;
      else {
        const m0 = Math.max(0, ...first.map((x) => x.t));
        const m1 = Math.max(0, ...cur.map((x) => x.t));
        if (m1 > m0) { later = cur; return { first, later }; }
      }
    }
    await sleep(25);
  } while (Date.now() - t0 < maxMs);
  return { first, later };
}

/** 主题按钮里的 lucide 图标（浅色显月亮、深色显太阳）。 */
const themeState = () => q(cdp, `(() => {
  const svgs = document.querySelectorAll('#themeToggle svg');
  return {
    theme: document.documentElement.getAttribute('data-theme'),
    icon: svgs[0] ? (svgs[0].getAttribute('class') || '') : '',
    iconCount: svgs.length,
  };
})()`);

try {
  await waitFor(cdp, `document.querySelectorAll('#modelTable tbody tr').length > 0`, 15000, '控制台渲染');
  await sleep(700);
  await q(cdp, SPY);

  // ── 1. 主题切换 ───────────────────────────────────────────────────────
  // 给断言一个确定的浅色起点（替代旧全局 commitTheme('light')）：
  // 无头浏览器可能偏好深色，必要时点一次主题按钮切到浅色，并等过渡走完。
  if (await q(cdp, `document.documentElement.getAttribute('data-theme')`) !== 'light') {
    await q(cdp, `document.getElementById('themeToggle').click()`);
    await waitFor(cdp, `document.documentElement.getAttribute('data-theme') === 'light'`, 3000, '切到浅色起点');
    await sleep(450);
  }
  const before = { ...(await themeState()), calls: await q(cdp, `window.__vtSpy.calls`) };

  await q(cdp, `document.getElementById('themeToggle').click()`);
  // 取样用**轮询**而不是固定等待（见 waitPseudo 的注释）
  const during = { calls: await q(cdp, `window.__vtSpy.calls`), ...(await waitPseudoAdvance()) };
  await sleep(500);
  const after = await themeState();

  if (during.calls === before.calls + 1) pass('切主题调用了 startViewTransition');
  else fail(`切主题没有走 View Transition（调用数 ${before.calls} → ${during.calls}）`);

  const kinds = new Set(during.first.map((x) => x.p));
  if ([...kinds].some((p) => p.includes('view-transition-new(root)'))) {
    pass(`过渡期间有整页伪元素动画（${[...kinds].join(' / ')}）`);
  } else fail(`没有整页交叉淡化的伪元素动画：${JSON.stringify(during.first)}`);

  const maxT0 = Math.max(0, ...during.first.map((x) => x.t));
  const maxT1 = Math.max(0, ...during.later.map((x) => x.t));
  if (during.later.length && maxT1 > maxT0) pass(`交叉淡化在推进（currentTime ${maxT0}ms → ${maxT1}ms）`);
  else fail(`伪元素动画没有推进：${JSON.stringify(during.first)} → ${JSON.stringify(during.later)}`);

  if (before.theme === 'light' && after.theme === 'dark') pass('主题状态落点正确（light → dark）');
  else fail(`主题没切换：${before.theme} → ${after.theme}`);
  const iconsOk = before.iconCount === 1 && /lucide-moon/.test(before.icon)
    && after.iconCount === 1 && /lucide-sun/.test(after.icon);
  if (iconsOk) pass('图标状态正确（浅色显月亮 lucide-moon、深色显太阳 lucide-sun）');
  else fail(`图标状态不对：浅色图标=${before.icon}（${before.iconCount} 个），深色图标=${after.icon}（${after.iconCount} 个）`);

  // ── 2. 语言切换 ───────────────────────────────────────────────────────
  const langBefore = await q(cdp, `(() => ({
    text: document.getElementById('langToggleText').textContent,
    nav: document.querySelector('.nav-tab').textContent.trim(),
    calls: window.__vtSpy.calls,
  }))()`);
  await q(cdp, `document.getElementById('langToggle').click()`);
  const langDuring = { calls: await q(cdp, `window.__vtSpy.calls`), pseudo: await waitPseudo() };
  await sleep(500);
  const langAfter = await q(cdp, `(() => ({
    text: document.getElementById('langToggleText').textContent,
    nav: document.querySelector('.nav-tab').textContent.trim(),
  }))()`);

  if (langDuring.calls === langBefore.calls + 1) pass('切语言调用了 startViewTransition');
  else fail(`切语言没有走 View Transition（调用数 ${langBefore.calls} → ${langDuring.calls}）`);
  if (langDuring.pseudo.length) pass('语言切换期间有整页交叉淡化');
  else fail('语言切换期间没有伪元素动画');
  if (langAfter.text !== langBefore.text && langAfter.nav !== langBefore.nav && /^[\x20-\x7e]+$/.test(langAfter.nav)) {
    pass(`语言确实切了（${langBefore.nav} → ${langAfter.nav}）`);
  } else fail(`语言没切换：${langBefore.nav} → ${langAfter.nav}`);

  // ── 3. 降级路径：没有这个 API 时，状态照样要能切 ─────────────────────
  await q(cdp, `(() => { window.__vtOrig = document.startViewTransition; document.startViewTransition = undefined; })()`);
  await q(cdp, `document.getElementById('themeToggle').click()`);
  let fbTheme = null;
  try {
    await waitFor(cdp, `document.documentElement.getAttribute('data-theme') !== ${JSON.stringify(after.theme)}`, 2000, '降级主题切换');
  } catch { /* 下面读取实际值给出失败信息 */ }
  fbTheme = await q(cdp, `document.documentElement.getAttribute('data-theme')`);
  await q(cdp, `document.getElementById('langToggle').click()`);
  let fbLang = null;
  try {
    await waitFor(cdp, `document.getElementById('langToggleText').textContent !== ${JSON.stringify(langAfter.text)}`, 2000, '降级语言切换');
  } catch { /* 下面读取实际值给出失败信息 */ }
  fbLang = await q(cdp, `document.getElementById('langToggleText').textContent`);
  if (fbTheme !== after.theme) pass('无 View Transitions 时主题仍然切换（状态不依赖动画）');
  else fail(`降级时主题没切：${after.theme} → ${fbTheme}`);
  if (fbLang !== langAfter.text) pass('无 View Transitions 时语言仍然切换');
  else fail('降级时语言没切 —— 动画失败把状态一起带走了');
  await q(cdp, `document.startViewTransition = window.__vtOrig`);

  // ── 4. reduce 下交叉淡化保留（只是压短）──────────────────────────────
  await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await sleep(200);
  const rmReduce = await q(cdp, `matchMedia('(prefers-reduced-motion: reduce)').matches`);
  const rmCallsBefore = await q(cdp, `window.__vtSpy.calls`);
  await q(cdp, `document.getElementById('themeToggle').click()`);
  /*
   * 只看 `old` / `new` 两条淡入淡出：`::view-transition-group(root)` 那一条是
   * 浏览器给快照做定位/尺寸用的（默认 250ms），不该被我们改 ——
   * 改它会与淡入淡出的节奏错开。第一版把三条一起断言，于是恒红。
   * （这一段同样用轮询等动画建出来，理由见 waitPseudo。）
   */
  const RM_DUR = `document.getAnimations()
    .filter((a) => a.effect && a.effect.pseudoElement && /view-transition-(old|new)/.test(a.effect.pseudoElement))
    .map((a) => a.effect.getTiming().duration)`;
  let rmDurations = [];
  {
    const t0 = Date.now();
    do {
      rmDurations = await q(cdp, RM_DUR);
      if (rmDurations.length) break;
      await sleep(40);
    } while (Date.now() - t0 < 900);
  }
  await sleep(300);
  const rmCallsAfter = await q(cdp, `window.__vtSpy.calls`);
  await cdp.send('Emulation.setEmulatedMedia', { features: [] });
  if (!rmReduce) fail('模拟 prefers-reduced-motion 没生效，这段断言没意义');
  else if (rmDurations.length && rmDurations.every((d) => d <= 200)) {
    pass(`reduce 下交叉淡化保留但压短（${rmDurations[0]}ms）—— 颜色/透明度不是 motion，不该被一起关掉`);
  } else fail(`reduce 下的过渡时长不符合预期：${JSON.stringify(rmDurations)}（startViewTransition 调用 ${rmCallsBefore} → ${rmCallsAfter}）`);

  // ── 5. 运行时报错 ─────────────────────────────────────────────────────
  const errs = await q(cdp, `window.__ERRORS`);
  if (!errs.length) pass('无页面运行时报错');
  else fail(`有运行时报错：${errs.slice(0, 3).join(' / ')}`);
} finally {
  try { close(); } catch { /* 忽略 */ }
  server.close();
}

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
