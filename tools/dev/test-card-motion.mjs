/**
 * 卡片入场动效：**依次浮现**，且**不会把悬停交互压死**。
 *
 *   node tools/dev/test-card-motion.mjs
 *
 * ## 为什么值得单独测
 *
 * 入场动画用 CSS animation 实现，而 **animation 的优先级高于普通声明** ——
 * 只要 fill-mode 写了 `both`/`forwards`，动画的结束帧就会**永久**留在元素上，
 * 悬停态（`--shadow-lift` 抬升 / 边框加深）或 transform 会被无声地压掉：
 * 鼠标移上去什么都不发生，**代码读起来完全正常**，控制台也不报任何错。
 *
 * 这类"动画吃掉了交互"的问题没法靠看代码发现，只能真的把鼠标移上去量计算样式。
 * 所以本用例用 CDP 的 Input.dispatchMouseEvent 发真实鼠标事件，量计算样式。
 *
 * 另一条：延迟必须是**递增**的。八个延迟写成一样，看起来"有动画"，但那是
 * 八个各自为政的小动画，不是"一屏数据依次铺开"—— 编排和堆叠的区别就在这里。
 *
 * 当前 React 版 KpiCards 的结构是 `#cards` 下两组网格，每张卡是
 * `.wb-kpi.wb-animate-in`（动画名 `wb-fade-up`，fill-mode `backwards`，
 * 动画结束后不残留 transform；悬停反馈由边框 + `--shadow-lift` 表达）。
 */
import { startStaticServer, openPage, q, sleep, waitFor } from './ui-harness.mjs';
import { baseRoutes } from './fixtures.mjs';

let failures = 0;
const pass = (m) => console.log('✓ ' + m);
const fail = (m) => { console.error('✗ ' + m); failures += 1; };

const PORT = 8814;
const URL_ = `http://127.0.0.1:${PORT}/`;

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, baseRoutes(), { width: 1440, height: 1200, cdpPort: 9364 });
const cleanup = () => { try { close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

// ── 1. 延迟递增 ────────────────────────────────────────────────────────
await waitFor(cdp, `document.querySelectorAll('#cards .wb-kpi.wb-animate-in').length >= 4`, 15000, '状态卡渲染');
/*
 * **按各自的网格容器分组**再判递增。
 *
 * `:nth-child` 是**按父元素**数的 —— 拍平成一个序列去看，第二个网格会从 0
 * 重新开始，于是"递增"这条会假失败。这里直接按 parentElement 分组。
 */
const grids = await q(cdp, `(() => {
  const groups = [];
  for (const c of document.querySelectorAll('#cards .wb-kpi.wb-animate-in')) {
    let g = groups.find((x) => x.parent === c.parentElement);
    if (!g) { g = { parent: c.parentElement, delays: [] }; groups.push(g); }
    const d = getComputedStyle(c).animationDelay;
    g.delays.push(d.endsWith('ms') ? parseFloat(d) : parseFloat(d) * 1000);
  }
  return groups.map((g) => g.delays);
})()`);

console.log('  各网格的 animation-delay: ' + JSON.stringify(grids));
const total = grids.reduce((n, g) => n + g.length, 0);
if (total >= 4) pass('卡片渲染出 ' + total + ' 张（' + grids.length + ' 个网格）');
else fail('只渲染出 ' + total + ' 张卡，网格没铺开（后续断言无意义）');

for (let i = 0; i < grids.length; i++) {
  const g = grids[i];
  const rising = g.length > 1 && g.every((d, k) => k === 0 || d > g[k - 1]);
  if (rising) pass('网格 #' + (i + 1) + '（' + g.length + ' 张）延迟严格递增 —— 依次铺开，不是同时闪');
  else fail('网格 #' + (i + 1) + ' 的延迟没有递增：' + JSON.stringify(g));
}

// ── 2. 动画结束后 transform 必须"还"给层叠 ─────────────────────────────
await sleep(900); // 让 0.24s 动画 + 最长 230ms 延迟全部跑完
const settled = await q(cdp, `(() => {
  const c = document.querySelector('#cards .wb-kpi.wb-animate-in');
  const cs = getComputedStyle(c);
  return { transform: cs.transform, opacity: cs.opacity };
})()`);
console.log('  动画结束后: transform=' + settled.transform + ' opacity=' + settled.opacity);
/*
 * 必须**严格**是 `none`。
 *
 * `.wb-kpi` 自己没有任何 transform 声明，只有"动画确实不再生效"时才会是 `none`；
 * `both`/`forwards` 留下的结束帧会是 `matrix(1, 0, 0, 1, 0, 0)`，这条断言能直接分清。
 */
if (settled.transform === 'none') {
  pass('动画结束后 transform 已归还层叠（没有残留动画帧）');
} else {
  fail('动画结束后 transform 仍是 ' + settled.transform + ' —— fill-mode 用错了，会永久压住交互');
}

// ── 3. 真实鼠标悬停：抬升反馈必须生效 ──────────────────────────────────
// 量 idle 与 hover 两种计算样式；悬停抬升由 --border-strong + --shadow-lift 表达。
const box = await q(cdp, `(() => {
  const r = document.querySelector('#cards .wb-kpi.wb-animate-in').getBoundingClientRect();
  return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
})()`);
const styleOfFirst = () => q(cdp, `(() => {
  const cs = getComputedStyle(document.querySelector('#cards .wb-kpi.wb-animate-in'));
  return { border: cs.borderTopColor, shadow: cs.boxShadow, transform: cs.transform };
})()`);
const wantBorder = await q(cdp, `(() => {
  const el = document.getElementById('__probe_border__') || Object.assign(document.createElement('span'), { id: '__probe_border__' });
  el.style.border = '1px solid var(--border-strong)';
  if (!el.isConnected) document.body.appendChild(el);
  return getComputedStyle(el).borderTopColor;
})()`);
const idle = await styleOfFirst();
await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, buttons: 0 });
await sleep(420); // 过渡 180ms
const hovered = await styleOfFirst();
console.log('  悬停前: border=' + idle.border + ' shadow=' + idle.shadow.slice(0, 60));
console.log('  悬停后: border=' + hovered.border + ' shadow=' + hovered.shadow.slice(0, 60));
if (hovered.border === wantBorder && hovered.shadow !== idle.shadow) {
  pass('悬停抬升生效（边框→--border-strong，阴影变为 --shadow-lift）—— 动画没有吃掉交互');
} else {
  fail(`悬停没有抬升：border ${idle.border} → ${hovered.border}（期望 ${wantBorder}），shadow 是否变化=${hovered.shadow !== idle.shadow}`);
}

// 移开鼠标，别影响后续断言
await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 4, y: 4, buttons: 0 });

// ── 4. prefers-reduced-motion 下必须关掉动效 ───────────────────────────
// 设计系统用 animation-duration: 0.01ms 压到不可见（而不是 animation: none），
// 所以这里认「动画名为 none 或有效时长 ≤ 1ms」。
await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
await sleep(200);
const rm = await q(cdp, `(() => {
  const cs = getComputedStyle(document.querySelector('#cards .wb-kpi.wb-animate-in'));
  const d = cs.animationDuration;
  return {
    name: cs.animationName,
    durationMs: d.endsWith('ms') ? parseFloat(d) : parseFloat(d) * 1000,
    opacity: cs.opacity,
    transform: cs.transform,
  };
})()`);
if (rm.name === 'none' || rm.durationMs <= 1) {
  pass(`prefers-reduced-motion: reduce 下入场动画已压到不可见（name=${rm.name} duration=${rm.durationMs}ms）`);
} else {
  fail(`晕动症用户仍会看到入场动画（animation-name=${rm.name} duration=${rm.durationMs}ms）`);
}
await cdp.send('Emulation.setEmulatedMedia', { features: [] });

console.log('\n' + (failures ? failures + ' 项失败' : '全部通过'));
cleanup();
process.exit(failures ? 1 : 0);
