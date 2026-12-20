/**
 * 视觉对齐守卫：**控件图标的颜色必须走令牌**（不得写死在图标本体里）。
 *
 *   node tools/dev/test-accent-icons.mjs
 *
 * ## 这条守卫的来历（真实缺陷）
 *
 * 自绘下拉的箭头原先画在一枚 SVG data-URI 里，颜色**写死**成上一套设计系统的
 * 皇家蓝（浅色 `#2563eb` / 深色 `#3b82f6`）与冷灰（`#64748b` / `#94a3b8`）。
 * data-URI 里的颜色改不了 —— 于是：
 *
 *   1. **不跟随配色方案**：切到陶土 / 苔绿 / 雾紫 / 青绿时全站都跟着变，
 *      只有这个箭头还是蓝的；
 *   2. **不跟随主题的中性色系**：暖纸底上压着两档冷灰，跟整页不一个调。
 *
 * 这种缺陷**读代码看不出来**（`stroke='%232563eb'` 混在一串 URL 编码里），
 * 页面上也不报错 —— 只有把"当前方案的主色"和"箭头实际渲染色"对起来量才发现。
 *
 * ## 现在的实现与两道检查
 *
 * React 控制台的下拉箭头是 `Select.tsx` 里的 lucide `ChevronDown` SVG，颜色在
 * 组件里用 CSS 令牌切换（空闲 `--muted` / 展开 `--primary-text`），不再有
 * mask data-URI。所以：
 *
 * 1. **静态**：样式与页面里不允许再出现"带写死颜色的图标 data-URI"；
 *    同时确认箭头实现仍在且颜色由令牌驱动（防"扫描空跑"）。
 * 2. **运行时**：5 套配色 × 2 主题逐个量箭头**实际渲染色**，
 *    必须分别等于 `--muted`（空闲）与 `--primary-text`（展开），
 *    且**绝不能等于**旧皇家蓝的那两个值；图形本身也必须真的画出来。
 *
 * 量之前必须 `withTransitionsOff`（箭头颜色本身是过渡属性）——
 * 否则读到的是过渡起始帧（本项目在对比度扫描上踩过同一个坑）。
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { baseRoutes } from './fixtures.mjs';
import { withTransitionsOff, ACCENT_IDS } from './contrast-scan.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PORT = 8835;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

// ── 一、静态守卫：不许有写死颜色的图标 data-URI ──────────────────────────
{
  const FILES = ['dashboard/public/style.css', 'dashboard/public/index.html'];
  let hits = 0;
  let masked = 0;
  for (const rel of FILES) {
    const lines = readFileSync(join(ROOT, rel), 'utf8').split(/\r?\n/);
    lines.forEach((line, i) => {
      if (!line.includes('data:image/svg+xml')) return;
      // mask 例外：颜色由 background-color 决定，图形里的色值不参与渲染
      if (/mask-image\s*:/.test(line)) { masked += 1; return; }
      // 写死的颜色：%23 是 URL 编码的 '#'；也兜住没编码的写法
      if (/(%23|#)[0-9a-fA-F]{3}/.test(line)) {
        hits += 1;
        fail(`${rel}:${i + 1} 图标 data-URI 里写死了颜色 —— 它不会跟随主题 / 配色方案`);
        console.error(`    ${line.trim().slice(0, 120)}…`);
      }
    });
  }
  if (!hits) pass(`静态扫描：${FILES.join(' / ')} 中没有写死颜色的图标 data-URI（mask 例外 ${masked} 处）`);

  // 防假绿：现在箭头是 React 里的 lucide SVG，不再用 mask data-URI。
  // 守卫落在实现源头：箭头组件必须存在，且颜色由令牌驱动（不是写死色值）。
  const selectSrc = readFileSync(join(ROOT, 'web/src/components/ui/Select.tsx'), 'utf8');
  const chevron = /<ChevronDown[\s\S]*?\/>/.exec(selectSrc)?.[0] || '';
  const tokenDriven = /var\(--muted\)/.test(chevron) && /var\(--primary-text\)/.test(chevron);
  const hardCoded = /#[0-9a-fA-F]{3,8}\b/.test(chevron);
  if (chevron && tokenDriven && !hardCoded) {
    pass('图标实现存在（Select.tsx 的 ChevronDown）且颜色由 --muted / --primary-text 令牌驱动 —— 静态扫描不是空跑');
  } else {
    fail(`下拉箭头图标没有走令牌：chevron=${!!chevron} tokenDriven=${tokenDriven} hardCoded=${hardCoded}`);
  }
}

// ── 二、运行时：5 套配色 × 2 主题，箭头实际渲染色必须跟着令牌走 ────────
const OLD_ROYAL = ['rgb(37, 99, 235)', 'rgb(59, 130, 246)']; // 旧设计系统残留色，绝不允许再出现

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(`http://127.0.0.1:${PORT}/`, baseRoutes(), { width: 1440, height: 900, cdpPort: 9399 });
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

/** 把某个 CSS 变量的**解析结果**用一枚探针元素量出来（hex 与 rgb 不好直接比）。 */
const tokenRgb = (name) => q(cdp, `(() => {
  const el = document.getElementById('__probe_token__') || Object.assign(document.createElement('span'), { id: '__probe_token__' });
  el.style.color = 'var(${name})';
  if (!el.isConnected) document.body.appendChild(el);
  return getComputedStyle(el).color;
})()`);

/** 默认面板上「统计天数」自绘下拉的触发器（可见、稳定） */
const TRIGGER = `document.querySelector('#usageDays')?.closest('.dd')?.querySelector('.dd-trigger')`;

const arrowNow = () => q(cdp, `(() => {
  const t = ${TRIGGER};
  if (!t) return null;
  const svg = t.querySelector('svg');
  if (!svg) return null;
  const cs = getComputedStyle(svg);
  const r = svg.getBoundingClientRect();
  return {
    color: cs.color,
    w: r.width,
    h: r.height,
    expanded: t.getAttribute('aria-expanded'),
    paths: svg.querySelectorAll('path,circle,line,polyline,rect').length,
    strokeAttr: svg.getAttribute('stroke'),
  };
})()`);

try {
  await waitFor(cdp, `!!(${TRIGGER} && ${TRIGGER}.querySelector('svg'))`, 15000, '自绘下拉就绪');
  await sleep(300);

  await withTransitionsOff(cdp, async () => {
    let checked = 0;
    for (const theme of ['light', 'dark']) {
      for (const accent of ACCENT_IDS) {
        await q(cdp, `(() => {
          document.documentElement.setAttribute('data-theme', '${theme}');
          document.documentElement.setAttribute('data-accent', '${accent}');
          const t = ${TRIGGER};
          if (t && t.getAttribute('aria-expanded') === 'true') t.click();
          return true;
        })()`);
        await sleep(200);

        const wantIdle = await tokenRgb('--muted');
        const wantActive = await tokenRgb('--primary-text');
        const info = await arrowNow();
        if (!info || !(info.w > 0) || !(info.h > 0)) { fail(`[${theme}/${accent}] 找不到箭头元素（或尺寸为 0）`); continue; }

        // 空闲态
        if (info.color === wantIdle) pass(`[${theme}/${accent}] 空闲箭头 = --muted ${wantIdle}`);
        else fail(`[${theme}/${accent}] 空闲箭头 = ${info.color}，应为 --muted ${wantIdle}`);
        if (OLD_ROYAL.includes(info.color)) fail(`[${theme}/${accent}] 空闲箭头又出现了旧皇家蓝 ${info.color}`);

        // 展开态
        await q(cdp, `(() => { const t = ${TRIGGER}; t.click(); return true; })()`);
        await sleep(120);
        const open = await arrowNow();
        const menuOpen = await q(cdp, `!!document.querySelector('.dd-menu[role="listbox"]')`);
        if (!menuOpen || !open || open.expanded !== 'true') { fail(`[${theme}/${accent}] 下拉没打开，展开态量不到`); continue; }
        if (open.color === wantActive) pass(`[${theme}/${accent}] 展开箭头 = --primary-text ${wantActive}`);
        else fail(`[${theme}/${accent}] 展开箭头 = ${open.color}，应为 --primary-text ${wantActive}`);
        if (OLD_ROYAL.includes(open.color)) fail(`[${theme}/${accent}] 展开箭头又出现了旧皇家蓝 ${open.color}`);

        // 图形还在且描边跟令牌走（不是被换成一整块实心方块）
        if (open.paths > 0 && open.strokeAttr === 'currentColor') {
          pass(`[${theme}/${accent}] 箭头图形存在且描边跟令牌（lucide SVG path）`);
        } else {
          fail(`[${theme}/${accent}] 箭头图形缺失或描边不跟令牌（paths=${open.paths} stroke=${open.strokeAttr}）`);
        }

        // 收起，供下一轮使用
        await q(cdp, `(() => { const t = ${TRIGGER}; if (t && t.getAttribute('aria-expanded') === 'true') t.click(); return true; })()`);
        await sleep(200);
        checked += 1;
      }
    }
    if (checked === ACCENT_IDS.length * 2) pass(`共体检 ${checked} 个主题 × 配色组合`);
    else fail(`只体检了 ${checked} 个组合（应为 ${ACCENT_IDS.length * 2}）—— 防假绿`);
  });
} catch (err) {
  fail(`异常中断：${err.message}`);
} finally {
  cleanup();
}

console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
