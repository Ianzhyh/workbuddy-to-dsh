/**
 * 回归：模型选择器必须列出**完整目录**，且不依赖两个接口的返回顺序。
 *
 *   node tools/dev/test-model-picker-catalog.mjs
 *
 * ## 为什么必须有这条
 *
 * 选择器列的是完整目录（`/api/models`），而它与 `/api/clients` 是**并行请求**的，
 * 谁先回来不确定。clients 先回来时选择器只能用精选集兜底渲染 —— 而
 * `loadModels()` 当时不重渲染客户端面板，于是它**永远停在精选集**。
 *
 * 用户的原话：「明明我有三十个模型可以用，只出现三个」。页面看起来完全正常，
 * 没有任何报错 —— 只有断言能盯住。
 *
 * 两种顺序都要测：**目录先到**与**目录后到**。
 *
 * ## React 改版后的 DOM 与文案（迁移依据）
 *
 * - 旧版依赖页面全局 `lastModels` 与 `#clientsBox .modelpick / .modelpick-count`。
 *   React 版（`web/src/components/panels/ClientsPanel.tsx:322-363,678-770,906-956`）
 *   把选择器放在「手动接入」折叠区里（默认 opencode 页签），芯片是
 *   `#clientsBox .modelpick-chip`（选中态加 `.on`），目录直接来自 React 上下文
 *   `models.models`，目录后到时 setState 会重渲染芯片列表。
 * - 当前页头只显示「已选 N 个」（选中数），不再显示旧版的「N / 全量」分母；
 *   因此这里改为断言：芯片覆盖完整目录、默认勾选仍是精选集、页头已选数与
 *   实际勾选芯片数一致。
 */
import { startStaticServer, openPage, waitFor, q } from './ui-harness.mjs';
import { baseRoutes, CATALOG } from './fixtures.mjs';

const PORT = 8774;
const server = await startStaticServer(PORT);

// 造 30 个模型的目录：包含 /api/clients 的 4 个精选模型（真实里精选必然是目录子集）
// + 26 个只在完整目录里出现的模型。旧夹具把 30 个全换成 model-XX，导致精选 id 不在
// 目录里（当前 React 版会显示「已选 4 个」却没有任何芯片可勾上），与真实数据不自洽。
const BIG = [
  ...CATALOG,
  ...Array.from({ length: 30 - CATALOG.length }, (_, i) => ({
    id: `model-${String(i + 1).padStart(2, '0')}`,
    name: `Model ${i + 1}`,
    context_window: 128000, max_output_tokens: 8192, credits: 0.1,
  })),
];

let failures = 0;

async function run(label, modelsDelayMs) {
  const routes = baseRoutes({ catalog: BIG });
  if (modelsDelayMs) routes['/api/models'] = { ...routes['/api/models'], delay: modelsDelayMs };
  const { cdp, close } = await openPage(`http://127.0.0.1:${PORT}/`, routes, { width: 1280, height: 900 });
  try {
    // 进入「客户端接入」并展开「手动接入」折叠区（React AnimatedDetails：点 summary 触发状态）
    await waitFor(cdp, `!!document.querySelector('.nav-tab[data-tab="clients"]')`, 10000, '导航页签');
    await q(cdp, `(document.querySelector('.nav-tab[data-tab="clients"]').click(), true)`);
    await waitFor(cdp, `!!document.querySelector('#clientsBox details.manualconnect')`, 8000, '客户端面板');
    await q(cdp, `(() => {
      const d = document.querySelector('#clientsBox details.manualconnect');
      if (d && !d.open) d.querySelector('summary').click();
      return true;
    })()`);
    await waitFor(cdp, `document.querySelectorAll('#clientsBox .modelpick-chip').length > 0`, 8000, '模型选择器');

    // 目录可能晚到（护栏场景）：等到芯片数量变成完整目录；超时则下方按失败计数
    await waitFor(
      cdp,
      `document.querySelectorAll('#clientsBox .modelpick-chip').length === ${BIG.length}`,
      8000,
      '完整目录渲染到芯片列表',
    ).catch(() => {});

    const r = await q(cdp, `(() => {
      const chips = [...document.querySelectorAll('#clientsBox .modelpick-chip')];
      const countEl = [...document.querySelectorAll('#clientsBox details.manualconnect span')]
        .find((s) => s.textContent.includes('已选'));
      return {
        chips: chips.map((c) => c.textContent.trim()),
        selected: chips.filter((c) => c.classList.contains('on')).length,
        count: countEl ? countEl.textContent.replace(/\\s+/g, ' ').trim() : '',
      };
    })()`);
    console.log(`[${label}] 目录 ${BIG.length} 个模型，选择器显示「${r.count}」`);
    if (r.chips.length === BIG.length && new Set(r.chips).size === BIG.length) {
      console.log('    ✅ 列出完整目录（30 个、无重复）');
    } else {
      failures += 1;
      console.error(`    ❌ 只有 ${r.chips.length} 个（去重 ${new Set(r.chips).size} 个），应为 ${BIG.length} 个`);
    }
    const missing = BIG.filter((m) => !r.chips.includes(m.id)).map((m) => m.id);
    if (missing.length === 0) {
      console.log('    ✅ 30 个目录模型 id 全部在列');
    } else {
      failures += 1;
      console.error(`    ❌ 缺少模型：${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` …共 ${missing.length} 个` : ''}`);
    }
    // 精选集默认勾选是刻意的（配置片段别太长），但**可选项**必须是全量
    if (r.selected === CATALOG.length && r.selected < BIG.length) {
      console.log(`    ✅ 默认仍只勾选精选集（${r.selected} 个），不会把 30 个都塞进配置`);
    } else {
      failures += 1;
      console.error(`    ❌ 默认勾选数应为精选集 ${CATALOG.length} 个，实际 ${r.selected} 个`);
    }
    if (r.count.includes(`已选 ${r.selected} 个`)) {
      console.log('    ✅ 页头「已选 N 个」与实际勾选芯片数一致');
    } else {
      failures += 1;
      console.error(`    ❌ 页头计数「${r.count}」与实际勾选 ${r.selected} 个不一致`);
    }
  } finally {
    close();
  }
}

console.log('精选集（/api/clients 返回的）:', CATALOG.length, '个');
console.log('完整目录（/api/models 返回的）:', BIG.length, '个\n');

await run('目录先到（无延迟）', 0);
await run('目录后到（延迟 1200ms）', 1200);

server.close();
console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
