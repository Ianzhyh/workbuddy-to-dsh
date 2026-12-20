/**
 * 「一键接入」面板验收：**读取失败要说话，已接入要能验证**。
 *
 *   node tools/dev/test-connect-panel.mjs
 *
 * 覆盖两条真实踩过的坑（都不是"渲染得不好看"，而是"界面在说假话"）：
 *
 *   1. **读不到状态却一直显示「正在读取接入状态…」。** 控制台进程还在跑改动前的
 *      旧代码时，`/api/connect` 回 404；前端原来把失败吞掉（`lastConnect = null`），
 *      于是面板永远停在占位态 —— 用户看到的是一个转不完的圈，也没有任何重试入口。
 *   2. **「已接入」只是一个 manifest 文件的存在性。** 配置里写的是不是**当前**的
 *      桥地址与令牌，写进去的令牌现在还能不能连上桥 —— 服务端早就有
 *      `/api/connect/verify`，命令行 `npm run connect verify` 也在用，
 *      但控制台里没有任何按钮能触发它。
 *
 * 不启真控制台、不消耗上游额度：静态服务 + 无头 Chromium，`/api/*` 全打桩。
 *
 * ## React 改版后的 DOM 与规格（迁移依据）
 *
 * 旧测试断言的是手写 DOM（`.connectbox / .connectrow / .connectmeta / .connectacts /
 * .connectml-* / .connectmode / .connectprofile / .connectdetail / .notice`）。
 * 当前 React 版 `web/src/components/panels/ClientsPanel.tsx` 的结构是：
 *
 * - 一键接入块 = `#clientsBox` 的第一个子 div（`ClientsPanel.tsx:456-843`）。每个客户端
 *   是一张卡片：摘要行（`span.font-semibold` 名称 + `.wb-tag` 状态/模型数 + 路径 +
 *   「写入/重新写入」「详情/收起详情」按钮，521-566 行），点「详情」用 `Collapse`
 *   展开抽屉（569-836 行）。没有 `.connectrow` 等 class。
 * - 模型清单是抽屉里的复选框列表（679-784 行）：搜索框 placeholder「筛选模型…」、
 *   「全选 / 用精选集」、每项 checkbox + 模型 id + ★ 按钮（`aria-label="将 X 设为默认"`，
 *   主模型用实心星 `fill="currentColor"` 表示，没有旧版 `aria-pressed`）。
 * - 验证结论块是抽屉里的提示块（608-631 行）：成功文案「静态配置与桥鉴权全部通过」，
 *   失败「接入验证未通过」+ `written.reason/issues`；失败时摘要状态标签变为
 *   「已接入，验证未通过」（`wb-tag-fail`）。
 * - 模式切换（切回原始模型 / 切到桥的模型）在抽屉工具栏（572-605 行），没有独立
 *   `.connectmode` 区块；操作结论在 `opRes` 提示块（634-647 行），文案为
 *   「已切回客户端原始模型（重启客户端后生效）。」。
 * - Codex profile 通道在抽屉内的独立卡片（650-676 行），当前文案：
 *   「零侵入 Profile 通道（仅 CLI）」「不改动主 config.toml；注意桌面版 App 不支持命令行 -p 参数。」
 * - 确认框改为 React `Dialog`（`ui/Dialog.tsx:153-247`，DOM 是 `role="alertdialog"`），
 *   不再有 `.modal-scrim`，harness 的自动弹窗接管不会触发；测试改为显式点弹窗按钮。
 * - 顶部手动刷新按钮文案是「重新检测」（旧版「重新读取」）。
 * - 桥未运行提示在 485-494 行：令牌被拒 →「桥正在运行但拒绝了当前令牌（401），请重启桥以同步令牌后再写入。」；
 *   桥没起 →「桥当前未运行；候选模型清单可能已过期，建议先启动桥。」（旧版「上次抓到的目录」文案已收敛）。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { baseRoutes, connectFixture } from './fixtures.mjs';

const PORT = 8801;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);
const eq = (actual, expected, label) => {
  if (actual === expected) pass(`${label} = ${JSON.stringify(actual)}`);
  else fail(`${label} 期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
};

/** 扫描一个子树里的可见中文（含 title / aria-label 这类用户看得到的属性）。 */
const ZH_IN = (sel) => `(() => {
  const root = document.querySelector(${JSON.stringify(sel)});
  if (!root) return ['（找不到 ' + ${JSON.stringify(sel)} + '）'];
  const out = [];
  const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(n) {
      const p = n.parentElement;
      if (!p || p.closest('[data-i18n-skip]')) return NodeFilter.FILTER_REJECT;
      return /[\\u4e00-\\u9fff]/.test(n.data) ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  let n;
  while ((n = w.nextNode())) { const t = n.data.replace(/\\s+/g, ' ').trim(); if (t) out.push(t); }
  for (const el of root.querySelectorAll('[title],[aria-label],[placeholder]')) {
    if (el.closest('[data-i18n-skip]')) continue;
    for (const a of ['title', 'aria-label', 'placeholder']) {
      const v = el.getAttribute(a);
      if (v && /[\\u4e00-\\u9fff]/.test(v)) out.push('@' + a + ' | ' + v.replace(/\\s+/g, ' ').trim());
    }
  }
  return [...new Set(out)];
})()`;

/**
 * 三个客户端刻意覆盖三种状态（而不是清一色的"未接入"）：
 *   - codex  已接入且配置与当前值一致 → 绿色的「已接入」；
 *   - claude 已接入但**配置已变**（比如桥换过令牌）→ 必须提示"需重新写入"，
 *            不能继续挂绿色的「已接入」；
 *   - opencode 装了但没接入 → 中性标签，且不该出现「验证接入」。
 */
const CLIENTS = [
  {
    id: 'codex', label: 'Codex', e2e: true, installed: true, exists: true,
    path: 'C:\\Users\\you\\.codex\\config.toml',
    changed: false, applied: true, appliedAt: '2026-10-09T14:00:00.000Z', reformats: false,
    changes: [], preview: 'model_provider = "workbuddy"\n',
    pathSource: { source: 'client', envName: 'CODEX_HOME' },
    effectiveModel: 'deepseek-v4.1-flash',
    effectiveModels: ['deepseek-v4.1-flash', 'glm-5.3'],
    models: ['deepseek-v4.1-flash', 'glm-5.3'],
    /**
     * Codex 的 profile 通道（零写入接入）。它**不是第四行**，而是挂在 Codex 这一行
     * 详情里的一个可选项 —— 与"改基础配置"是同一个决策的两个选项。
     */
    profile: {
      id: 'codex-profile', label: 'Codex · profile',
      path: 'C:\\Users\\you\\.codex\\workbuddy.config.toml',
      exists: false, applied: false, changed: true, canSwitchBack: false,
      error: null, catalogSkipped: null,
      launch: 'codex -p workbuddy', appSupported: false,
    },
    catalog: {
      path: 'C:\\Users\\you\\.codex\\workbuddy-model-catalog.json',
      name: 'workbuddy-model-catalog.json',
      added: ['kimi-k3'],
      kept: 2,
      from: 'C:\\Users\\you\\.codex\\cc-switch-model-catalog.json',
    },
    catalogSkipped: null,
  },
  {
    id: 'claude', label: 'Claude Code', e2e: false, installed: true, exists: true,
    path: 'C:\\Users\\you\\.claude\\settings.json',
    changed: true, applied: true, appliedAt: '2026-10-08T09:00:00.000Z', reformats: false,
    changes: [
      { path: 'env.ANTHROPIC_API_KEY', kind: 'value', from: 'stale-token', to: 'stub-token-not-a-real-value-9f3a2b1c' },
    ],
    preview: '{}\n',
    effectiveModel: 'glm-5.3',
    effectiveModels: ['glm-5.3'],
    models: ['glm-5.3'],
    catalog: null,
    catalogSkipped: null,
  },
  {
    id: 'opencode', label: 'opencode', e2e: false, installed: true, exists: false,
    path: 'C:\\Users\\you\\.config\\opencode\\opencode.json',
    changed: true, applied: false, appliedAt: null, reformats: false,
    changes: [{ path: 'provider.workbuddy', kind: 'value', from: null, to: '{…}' }],
    preview: '{}\n',
    effectiveModel: 'deepseek-v4.1-flash',
    effectiveModels: ['deepseek-v4.1-flash', 'glm-5.3'],
    models: ['deepseek-v4.1-flash', 'glm-5.3'],
    catalog: null,
    catalogSkipped: null,
  },
];

/**
 * 目录给足 20 个（真实环境是 30 个）。
 *
 * 为什么不能只给 2 个：模型清单是**可滚动的固定高度窗口**，候选太少时它不会滚动，
 * 「搜索」也没有东西可过滤 —— 这两条断言就会变成假绿（第一版就是这么写的，
 * 结果"清单可滚动"和"搜索过滤"两条根本验不到东西）。
 *
 * 第 5 个是**只在展示名里**含 "kimi" 的：用来钉住"搜索同时匹配 id 与展示名"，
 * 只按 id 过滤的话它会漏掉，而用户是按展示名找模型的。
 */
const MODEL_OPTIONS = [
  'deepseek-v4.1-flash', 'glm-5.3', 'kimi-k3-1', 'glm-5.2', 'gg-5.1', 'kimi-k2.8-preview',
  'deepseek-v4-flash', 'hunyuan-chat', 'minimax-m3', 'kimi-k2.7', 'glm-5.3-flash', 'space-bunny',
  'hy3', 'hy4-preview', 'glm-5v-turbo', 'default', 'kimi-k2.5', 'minimax-m2.5', 'kimi-k2.6', 'glm-5.0',
].map((id) => ({
  id,
  name: id === 'gg-5.1' ? 'Kimi K3.9 特别版' : id.replace(/-/g, ' ').toUpperCase(),
}));

const CONNECT = {
  ...connectFixture({ clients: CLIENTS }),
  modelOptions: MODEL_OPTIONS,
  bridge: { up: true, authRejected: false },
};

const VERIFY_OK = { ok: true, written: { ok: true }, auth: { ok: true, models: 5 } };

const routes = baseRoutes({ clients: CLIENTS });
routes['/api/connect'] = { body: CONNECT };
routes['/api/connect/verify'] = { body: VERIFY_OK };

const server = await startStaticServer(PORT);

/**
 * 记录**完整请求 URL**（含查询串）。
 *
 * 打桩骨架里的 `window.__calls` 只记路径（把 `?…` 切掉了），而「勾了几个模型」
 * 恰恰只在查询串里 —— 没有这个包装就断言不到"取消勾选真的发给了服务端"。
 * 打桩脚本先注册、这段后注册，所以包住的是打桩后的 fetch。
 */
const URL_RECORDER = `window.__urls = [];
  (() => { const orig = window.fetch; window.fetch = (input, init) => {
    window.__urls.push(typeof input === 'string' ? input : (input && input.url) || '');
    return orig(input, init);
  }; })();`;

const CONNECT_SECTION = '#clientsBox > div:first-child';
const CARD_SEL = '#clientsBox > div:first-child > div:last-child > div';

/** 页面内卡片查询小工具（React 版没有旧 class，按结构定位）。 */
const CARD_HELPERS = `
  // 卡片 = 一键接入区里那一组「每张都带摘要名称 span.font-semibold」的直接子卡片；
  // 不用 :last-child 死定位，避免错误提示/告警条占位时把提示块的子元素误当卡片。
  const cardEls = () => {
    const sec = document.querySelector(${JSON.stringify(CONNECT_SECTION)});
    if (!sec) return [];
    for (const cont of [...sec.children]) {
      if (cont.tagName !== 'DIV') continue;
      const cards = [...cont.children].filter((k) => {
        if (k.tagName !== 'DIV') return false;
        const s = k.firstElementChild && k.firstElementChild.querySelector('span.font-semibold');
        return !!s;
      });
      if (cards.length) return cards;
    }
    return [];
  };
  const summaryOf = (c) => c.firstElementChild;
  const labelOf = (c) => {
    const s = summaryOf(c) && summaryOf(c).querySelector('span.font-semibold');
    return s ? s.textContent.trim() : '';
  };
  const cardByName = (label) => cardEls().find((c) => labelOf(c) === label);
  const tagsOf = (c) => {
    const s = summaryOf(c);
    return s ? [...s.querySelectorAll('.wb-tag')].map((t) => t.textContent.trim()) : [];
  };
  const statusTagOf = (c) => {
    const s = summaryOf(c);
    return s ? s.querySelector('.wb-tag') : null;
  };
  const summaryButtons = (c) => {
    const s = summaryOf(c);
    return s ? [...s.querySelectorAll('button')].map((b) => b.textContent.trim()) : [];
  };
  const allButtons = (c) => [...c.querySelectorAll('button')].map((b) => b.textContent.trim());
  const detailOf = (c) => c.children[1] || null;
  const detailText = (c) => { const d = detailOf(c); return d ? d.textContent : ''; };
  const clickBtn = (c, text) => {
    const b = [...c.querySelectorAll('button')].find((x) => x.textContent.trim() === text);
    if (b) { b.click(); return true; }
    return false;
  };
  const modelRows = (c) => [...c.querySelectorAll('input[type=checkbox]')].map((i) => {
    const label = i.parentElement;
    const span = label ? label.querySelector('span') : null;
    return { id: span ? span.textContent.trim() : '', on: i.checked, input: i };
  });
  const countTagOf = (c) => tagsOf(c).find((t) => /^\\d+ 个模型$/.test(t)) || '';
  const setNativeValue = (el, value) => {
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
`;

const openDetail = async (cdp, label) => {
  await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName(${JSON.stringify(label)});
    if (!c) return false;
    if (detailText(c).includes('选择要写入的模型')) return true;
    return clickBtn(c, '详情');
  })()`);
  await waitFor(
    cdp,
    `(() => { ${CARD_HELPERS} const c = cardByName(${JSON.stringify(label)}); return !!c && detailText(c).includes('选择要写入的模型'); })()`,
    5000,
    `${label} 详情展开`,
  );
  await sleep(200);
};

const closeDetail = async (cdp, label) => {
  await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName(${JSON.stringify(label)});
    return c ? clickBtn(c, '收起详情') : false;
  })()`);
  await waitFor(
    cdp,
    `(() => { ${CARD_HELPERS} const c = cardByName(${JSON.stringify(label)}); return !!c && !detailText(c).includes('选择要写入的模型'); })()`,
    3000,
    `${label} 详情收起`,
  ).catch(() => {});
  await sleep(150);
};

const clickReload = () => q(cdp, `(() => {
  const b = [...document.querySelectorAll('#sec-clients button')].find((x) => x.textContent.trim() === '重新检测');
  if (!b) return false;
  b.click();
  return true;
})()`);

const confirmDialog = async (cdp) => {
  await waitFor(cdp, `!!document.querySelector('[role="alertdialog"]')`, 4000, '确认弹窗').catch(() => {});
  const dlg = await q(cdp, `(() => {
    const d = document.querySelector('[role="alertdialog"]');
    return d ? { text: d.textContent, buttons: [...d.querySelectorAll('button')].map((b) => b.textContent.trim()) } : null;
  })()`);
  await q(cdp, `(() => {
    const d = document.querySelector('[role="alertdialog"]');
    if (!d) return false;
    const bs = [...d.querySelectorAll('button')];
    const ok = bs[bs.length - 1];
    if (ok) ok.click();
    return true;
  })()`);
  await sleep(150);
  return dlg;
};

const cancelDialog = async (cdp) => {
  await q(cdp, `(() => {
    const d = document.querySelector('[role="alertdialog"]');
    if (!d) return false;
    const bs = [...d.querySelectorAll('button')];
    const cancel = bs.find((b) => ['取消', 'Cancel'].includes(b.textContent.trim())) || bs[0];
    if (cancel) cancel.click();
    return true;
  })()`);
  await sleep(200);
};

const rowsOf = (cdp) => q(cdp, `(() => { ${CARD_HELPERS}
  return cardEls().map((c) => {
    const summary = summaryOf(c);
    const pathEl = summary ? summary.querySelector('div.mono') : null;
    return {
      label: labelOf(c),
      tags: tagsOf(c),
      path: pathEl ? (pathEl.getAttribute('title') || pathEl.textContent.trim()) : '',
      count: countTagOf(c),
      buttons: summaryButtons(c),
      detailButtons: allButtons(c),
      detailText: detailText(c),
    };
  });
})()`);

// ── 第一段：正常读到状态 ─────────────────────────────────────────────────
const page1 = await openPage(URL_, routes, { width: 1440, height: 1000, cdpPort: 9335, inject: URL_RECORDER });
const cdp = page1.cdp;

try {
  await waitFor(cdp, `document.querySelectorAll(${JSON.stringify(CARD_SEL)}).length === 3`, 10000, '一键接入三行');
  // 等自动验证这一轮跑完，避免算状态标签时还在 loading
  await waitFor(cdp, `window.__posts.filter((p) => p.path === '/api/connect/verify').length >= 1`, 6000, '自动验证完成').catch(() => {});
  await sleep(300);
  const rows = await rowsOf(cdp);
  const byLabel = Object.fromEntries(rows.map((r) => [r.label, r]));

  // ── 1. 状态必须三种都不一样，且都不是假的 ─────────────────────────────
  if ((byLabel['Codex'] || {}).tags?.includes('已接入')) pass('Codex：已接入且配置一致 → 显示「已接入」');
  else fail(`Codex 状态不对：${JSON.stringify((byLabel['Codex'] || {}).tags)}`);

  const claudeTags = (byLabel['Claude Code'] || {}).tags || [];
  if (claudeTags.some((t) => t.includes('需重新写入'))) pass('Claude Code：已接入但配置已变 → 提示「需重新写入」');
  else fail(`Claude Code 配置已变却没提示重新写入：${JSON.stringify(claudeTags)}`);

  const opencodeTags = (byLabel['opencode'] || {}).tags || [];
  if (opencodeTags.includes('已安装，尚未接入')) pass('opencode：已安装未接入 → 中性状态');
  else fail(`opencode 状态不对：${JSON.stringify(opencodeTags)}`);

  // ── 2. 「验证接入」在已接入的行**详情里**，没接入的行没有 ───────────────
  for (const [label, want] of [['Codex', true], ['Claude Code', true], ['opencode', false]]) {
    await openDetail(cdp, label);
    const btnTexts = await q(cdp, `(() => { ${CARD_HELPERS} const c = cardByName(${JSON.stringify(label)}); return c ? allButtons(c) : []; })()`);
    const has = btnTexts.includes('验证接入');
    if (has === want) pass(`${label}：验证接入按钮 ${want ? '在详情里有' : '没有'}（符合预期）`);
    else fail(`${label}：验证接入按钮 ${want ? '应该有' : '不该有'}，实际 ${JSON.stringify(btnTexts)}`);
    await closeDetail(cdp, label);
  }

  // ── 2b. 卡片摘要：信息与操作同排，模型计数可读 ───────────────────────────
  const compact = await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName('Codex');
    const summary = summaryOf(c);
    const left = summary.children[0];
    const acts = summary.children[summary.children.length - 1];
    const lr = left.getBoundingClientRect();
    const ar = acts.getBoundingClientRect();
    return {
      sameLine: Math.abs(lr.top + lr.height / 2 - (ar.top + ar.height / 2)) < 24,
      lineHeight: Math.round(Math.max(lr.height, ar.height)),
      count: countTagOf(c),
      hasDetailBtn: summaryButtons(c).includes('详情'),
      buttons: summaryButtons(c),
      rowHeight: Math.round(c.getBoundingClientRect().height),
    };
  })()`);
  /*
   * React 版把名称/标签与路径排成两行信息块（ClientsPanel.tsx:521-566），
   * 操作按钮与信息块同排。旧版「信息行高 ≤36px」的单行指标已不适用；
   * 保留「同排 + 卡片紧凑」的用户可见意图。
   */
  if (compact.sameLine && compact.rowHeight <= 90) pass(`客户端卡片紧凑且操作与信息同排（卡片高 ${compact.rowHeight}px，信息块高 ${compact.lineHeight}px）`);
  else fail(`客户端卡片布局不紧凑：${JSON.stringify(compact)}`);
  if (/^2 个模型$/.test(compact.count.trim())) pass(`模型计数显示「${compact.count.trim()}」`);
  else fail(`模型计数不对：${JSON.stringify(compact.count)}`);
  if (compact.hasDetailBtn) pass('有「详情」入口');
  else fail('没有「详情」入口');

  // ── 2b-2. 路径来源要如实标注（别人的机器上可能设了 CODEX_HOME / CLAUDE_CONFIG_DIR）──
  const srcInfo = await q(cdp, `(() => { ${CARD_HELPERS}
    const out = {};
    for (const c of cardEls()) {
      const pathEl = summaryOf(c) ? summaryOf(c).querySelector('div.mono') : null;
      out[labelOf(c)] = pathEl ? pathEl.textContent.trim() : null;
    }
    return out;
  })()`);
  if (srcInfo['Codex'] && srcInfo['Codex'].includes('CODEX_HOME')) {
    pass(`Codex 的路径来源如实标注：「${srcInfo['Codex']}」`);
  } else {
    fail(`Codex 的路径来源没标出来：${JSON.stringify(srcInfo['Codex'])}`);
  }
  if (srcInfo['opencode'] && !srcInfo['opencode'].includes('跟随')) pass('默认路径的行不啰嗦（没有多余的来源标注）');
  else fail(`默认路径的行多标了来源：${JSON.stringify(srcInfo['opencode'])}`);
  if (compact.buttons.length === 2
    && (compact.buttons.includes('写入') || compact.buttons.includes('重新写入'))) {
    pass(`默认态每行只有两个按钮：${JSON.stringify(compact.buttons)}`);
  } else {
    fail(`默认态按钮太多/不对：${JSON.stringify(compact.buttons)}`);
  }

  // ── 2b-2. 三行等高：详情里的东西不该把某一行撑高 ───────────────────────
  const heights = await q(cdp, `(() => { ${CARD_HELPERS} return cardEls().map((c) => Math.round(c.getBoundingClientRect().height)); })()`);
  if (Math.max(...heights) - Math.min(...heights) <= 8) {
    pass(`三行等高（${heights.join(' / ')}px）—— 验证结论不再撑高某一行`);
  } else {
    fail(`三行不等高：${JSON.stringify(heights)}`);
  }

  // ── 2c. 多模型：展开详情 → 勾选改变集合 → 请求带上 models.<client> ──────
  await openDetail(cdp, 'Codex');
  await waitFor(cdp, `document.querySelectorAll(${JSON.stringify(CARD_SEL + ' input[type=checkbox]')}).length > 0`, 8000, '模型清单').catch(() => {});
  const panel = await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName('Codex');
    if (!c) return null;
    const d = detailOf(c);
    if (!d) return null;
    const list = [...d.querySelectorAll('div')].find((x) => x.classList.contains('max-h-44'));
    const rows = [...d.querySelectorAll('input[type=checkbox]')].map((i) => {
      const opt = i.closest('div');
      const star = opt ? [...opt.querySelectorAll('button')].find((b) => /^将 /.test(b.getAttribute('aria-label') || '')) : null;
      const svg = star ? star.querySelector('svg') : null;
      const label = i.parentElement;
      const span = label ? label.querySelector('span') : null;
      return {
        id: span ? span.textContent.trim() : '',
        on: i.checked,
        main: !!svg && svg.getAttribute('fill') === 'currentColor',
      };
    });
    const search = [...d.querySelectorAll('input')].find((i) => i.type === 'text' && (i.placeholder || '').includes('筛选模型'));
    return {
      count: countTagOf(c),
      rows,
      hasSearch: !!search,
      listH: list ? Math.round(list.getBoundingClientRect().height) : 0,
      scrollable: list ? list.scrollHeight > list.clientHeight + 1 : false,
    };
  })()`);
  if (panel && panel.rows.filter((r) => r.on).length === 2 && panel.rows.length === MODEL_OPTIONS.length) {
    pass(`模型清单列出全部 ${panel.rows.length} 个候选，其中 2 个已勾选`);
  } else {
    fail(`模型清单勾选状态不对：${JSON.stringify(panel)}`);
  }
  if (panel && panel.rows.filter((r) => r.main).length === 1) pass('恰好一个主模型（★）');
  else fail(`主模型标记不对：${JSON.stringify(panel && panel.rows)}`);
  if (panel && panel.hasSearch) pass('模型清单带搜索框');
  else fail('模型清单没有搜索框');
  if (panel && panel.scrollable && panel.listH <= 240) {
    pass(`模型清单固定高度 ${panel.listH}px 且可滚动（${MODEL_OPTIONS.length} 个模型不再铺满面板）`);
  } else {
    fail(`模型清单没有做成可滚动窗口：${JSON.stringify(panel)}`);
  }

  // 搜索是纯前端过滤：不重新拉状态
  const urlsBefore = await q(cdp, `window.__urls.length`);
  await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName('Codex');
    const d = detailOf(c);
    const s = d ? [...d.querySelectorAll('input')].find((i) => i.type === 'text' && (i.placeholder || '').includes('筛选模型')) : null;
    if (s) setNativeValue(s, 'kimi');
  })()`);
  await sleep(200);
  const filtered = await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName('Codex');
    const rows = modelRows(c).map((r) => ({ id: r.id, on: r.on }));
    return { rows, urls: window.__urls.length };
  })()`);
  /*
   * 判据：命中项必须**id 或展示名**含关键词。当前界面只把 id 显示在行内，
   * 展示名匹配靠 gg-5.1（id 里没有 kimi）能出现在结果里来证明。
   */
  const hitsOk = filtered.rows.every((r) => r.id.includes('kimi') || r.id === 'gg-5.1');
  if (filtered.rows.length && hitsOk && filtered.urls === urlsBefore) {
    pass(`搜索是纯前端过滤（命中 ${filtered.rows.length} 个，未发请求）`);
  } else {
    fail(`搜索行为不对：${JSON.stringify(filtered)}（之前请求数 ${urlsBefore}）`);
  }
  // 展示名也要能搜到：gg-5.1 的 id 里没有 kimi，只有展示名里有
  if (filtered.rows.some((r) => r.id === 'gg-5.1')) {
    pass('搜索同时匹配展示名（gg-5.1 的展示名含 kimi，被搜出来了）');
  } else {
    fail(`搜索只按 id 过滤，漏了展示名匹配：${JSON.stringify(filtered.rows)}`);
  }

  // 取消勾选一个模型 → 重新拉状态时请求要带上 models.codex
  await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName('Codex');
    const d = detailOf(c);
    const s = d ? [...d.querySelectorAll('input')].find((i) => i.type === 'text' && (i.placeholder || '').includes('筛选模型')) : null;
    if (s) setNativeValue(s, '');
  })()`);
  await sleep(150);
  await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName('Codex');
    const row = modelRows(c).find((r) => r.id === 'glm-5.3');
    if (row && row.input.checked) row.input.click();
  })()`);
  await waitFor(cdp, `window.__urls.some((u) => u.includes('models.codex='))`, 8000, '带模型集合的请求').catch(() => {});
  const listReq = await q(cdp, `window.__urls.filter((u) => u.includes('models.codex=')).pop() || ''`);
  if (listReq.includes('models.codex=deepseek-v4.1-flash') && !listReq.includes('glm-5.3')) {
    pass(`取消勾选后请求带上了新的模型集合：${listReq.split('?')[1] || listReq}`);
  } else {
    fail(`取消勾选没有反映到请求里：${JSON.stringify(listReq)}`);
  }

  // ── 3. 已接入且配置一致的行**自动**验一遍：静态读回 + 端到端 ───────────
  await waitFor(cdp, `window.__posts.filter((p) => p.path === '/api/connect/verify').length >= 1`, 8000,
    '已接入且一致的行自动验证').catch(() => {});
  const verifies = await q(cdp, `window.__posts.filter((p) => p.path === '/api/connect/verify').map((p) => p.body && p.body.client)`);
  if (verifies.includes('codex')) pass(`已接入且配置一致的行自动验证：${JSON.stringify(verifies)}`);
  else fail(`已接入且一致的行没有自动验证（实际请求：${JSON.stringify(verifies)}）`);
  if (!verifies.includes('opencode')) pass('没接入的行不会被验证（不打扰）');
  else fail('没接入的行也被验证了 —— 会给出"读不到文件"这种没意义的失败');
  if (!verifies.includes('claude')) pass('配置已漂移的行不自动验证（避免制造已知的红色失败）');
  else fail('配置已漂移的行也被自动验证了 —— 会显示一条界面早已提示过的失败');

  await waitFor(cdp, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return detailText(c).includes('静态配置与桥鉴权全部通过'); })()`, 8000, '验证结果渲染').catch(() => {});
  const codexDetailAfterVerify = await q(cdp, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return c ? detailText(c) : ''; })()`);
  if (codexDetailAfterVerify.includes('静态配置与桥鉴权全部通过')) {
    pass(`Codex 验证结论渲染到位：「静态配置与桥鉴权全部通过」`);
  } else {
    fail(`Codex 的验证结论没渲染出来：${JSON.stringify(codexDetailAfterVerify.slice(0, 160))}`);
  }

  // ── 3b. 英文模式下这一块不许留中文（含上面刚渲染出来的验证结论）────────
  await q(cdp, `document.getElementById('langToggle').click()`);
  await sleep(400);
  const zh = await q(cdp, ZH_IN(CONNECT_SECTION));
  if (zh.length === 0) pass('英文模式：一键接入块（含验证结论）无残留中文');
  else fail(`英文模式下一键接入块仍有 ${zh.length} 处中文：\n     ` + zh.slice(0, 8).join('\n     '));
  await q(cdp, `document.getElementById('langToggle').click()`);
  await sleep(300);

  // ── 4. 手动验证：静态自检没过时，不能给出"通过" ────────────────────────
  await q(cdp, `window.__setRoute('/api/connect/verify', { status: 200, body: {
    ok: false, written: { ok: false, reason: '写入后读不到文件' }, auth: null } })`);
  await q(cdp, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return c ? clickBtn(c, '验证接入') : false; })()`);
  await waitFor(cdp, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); const t = detailText(c); return t.includes('接入验证未通过') && t.includes('写入后读不到文件'); })()`, 8000, '验证失败结论').catch(() => {});
  const failedState = await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName('Codex');
    return { detail: detailText(c), tag: statusTagOf(c) ? { text: statusTagOf(c).textContent.trim(), cls: statusTagOf(c).className } : null };
  })()`);
  if (failedState.detail.includes('接入验证未通过') && failedState.detail.includes('写入后读不到文件')) {
    pass(`验证失败如实渲染：${failedState.detail.replace(/\s+/g, ' ').slice(0, 120)}`);
  } else {
    fail(`验证失败没有如实渲染：${JSON.stringify(failedState.detail.slice(0, 160))}`);
  }
  if (failedState.detail.includes('接入验证未通过') && !failedState.detail.includes('静态配置与桥鉴权全部通过')) pass('失败结论不会同时显示通过结论');
  else fail(`失败时仍出现通过结论：${JSON.stringify(failedState.detail.slice(0, 160))}`);

  // ── 4b. 验证没过 → 状态标签不能再挂绿色的「已接入」────────────────────
  if (failedState.tag && failedState.tag.text === '已接入，验证未通过' && failedState.tag.cls.includes('wb-tag-fail') && !failedState.tag.cls.includes('wb-tag-ok')) {
    pass(`验证没过时标签如实变成「${failedState.tag.text}」（不再挂绿色的「已接入」）`);
  } else {
    fail(`验证没过却仍显示 ${JSON.stringify(failedState.tag)}`);
  }

  // ── 6. 读不到状态时（已加载过之后刷新失败）：必须说出来 + 给重试入口 ────
  /*
   * 真实缺陷（保留断言，不降级）：ClientsPanel.tsx:474 的渲染分支是
   * `connectError && !connect ? 错误块 : !connect ? 骨架 : 正常面板`。
   * 一旦之前成功加载过（connect 非空），后续「重新检测」失败虽然写了 connectError，
   * 界面却什么都不显示、也没有重试按钮 —— 用户看到旧数据以为刷新成功。
   */
  await q(cdp, `window.__setRoute('/api/connect', { status: 404, body: '404' })`);
  await clickReload();
  await sleep(600);
  const soft = await q(cdp, `(() => { ${CARD_HELPERS}
    const sec = document.querySelector(${JSON.stringify(CONNECT_SECTION)});
    return {
      text: sec ? sec.textContent : '',
      retry: [...(sec ? sec.querySelectorAll('button') : [])].map((b) => b.textContent.trim()).filter((x) => x === '重试'),
      rows: cardEls().length,
      spinner: sec ? sec.textContent.includes('正在读取接入状态') : false,
    };
  })()`);
  if (soft.retry.includes('重试')) pass('读取失败后给了「重试」按钮');
  else fail(`读取失败后没有重试入口：${JSON.stringify(soft.retry)}`);
  if (soft.text.includes('404') || soft.text.includes('重启控制台')) pass('读取失败的原因如实说出来');
  else fail('读取失败没说原因（用户只会看到旧数据，不知道刷新失败）');
  if (soft.spinner === false) pass('失败态不再显示「正在读取接入状态…」（不再假装还在加载）');
  else fail('读取失败却仍显示「正在读取接入状态…」—— 就是用户遇到的那个转不完的圈');
  eq(soft.rows, 3, '读取失败时保留上次读到的行（比清空更诚实）');

  // ── 7. 恢复后点「重试」/重新检测能真的回来 ─────────────────────────────
  await q(cdp, `window.__setRoute('/api/connect', { status: 200, body: ${JSON.stringify(CONNECT)} })`);
  await q(cdp, `(() => {
    const sec = document.querySelector(${JSON.stringify(CONNECT_SECTION)});
    const b = [...(sec ? sec.querySelectorAll('button') : [])].find((x) => x.textContent.trim() === '重试');
    if (b) { b.click(); return true; }
    return false;
  })()`);
  await sleep(200);
  await clickReload();
  await sleep(600);
  const recovered = await q(cdp, `(() => { ${CARD_HELPERS}
    const sec = document.querySelector(${JSON.stringify(CONNECT_SECTION)});
    return { rows: cardEls().length, text: sec ? sec.textContent : '' };
  })()`);
  eq(recovered.rows, 3, '重试后行还在');
  if (!recovered.text.includes('重启控制台') && !recovered.text.includes('读取接入状态超时')) pass('重试成功后失败提示消失');
  else fail('重试成功了却还留着失败提示');

  // ── 8. 「桥在跑但令牌被拒」不能说成「桥未运行」─────────────────────────
  const unauthorized = { ...CONNECT, running: false, bridge: { up: true, authRejected: true } };
  await q(cdp, `window.__setRoute('/api/connect', { status: 200, body: ${JSON.stringify(unauthorized)} })`);
  await clickReload();
  await waitFor(cdp, `document.querySelector(${JSON.stringify(CONNECT_SECTION)}).textContent.includes('拒绝了当前令牌')`, 8000, '令牌不一致提示').catch(() => {});
  const mismatch = await q(cdp, `(() => { const sec = document.querySelector(${JSON.stringify(CONNECT_SECTION)}); return sec ? sec.textContent : ''; })()`);
  if (mismatch.includes('拒绝了当前令牌') || mismatch.includes('令牌不一致')) pass('桥在跑但令牌被拒 → 说的是令牌被拒');
  else fail(`令牌被拒没有被如实说明：${JSON.stringify(mismatch.slice(0, 120))}`);
  if (mismatch.includes('重启桥')) pass('并指出处置办法（重启桥，而不是启动桥）');
  else fail('令牌不一致时没有指出处置办法');
  if (!mismatch.includes('桥未运行')) pass('没有把「令牌被拒」说成「桥未运行」');
  else fail('把令牌被拒说成了「桥未运行」—— 用户会去点启动桥服务，然后卡住');

  // ── 8b. 桥没起时：候选模型可能过期这件事必须说出来 ─────────────────────
  /*
   * 旧文案要求出现「上次抓到的目录」。React 版把提示收敛为
   * 「桥当前未运行；候选模型清单可能已过期，建议先启动桥。」（ClientsPanel.tsx:491），
   * 仍明确告知候选可能过期；这里按当前规格断言这句风险提示存在。
   */
  const staleDown = {
    ...CONNECT, running: false, catalogStale: true, catalogAt: '2026-10-10T08:00:00.000Z',
    bridge: { up: false, authRejected: false },
  };
  await q(cdp, `window.__setRoute('/api/connect', { status: 200, body: ${JSON.stringify(staleDown)} })`);
  await clickReload();
  await waitFor(cdp, `document.querySelector(${JSON.stringify(CONNECT_SECTION)}).textContent.includes('桥当前未运行')`, 8000, '桥未运行提示').catch(() => {});
  const staleNotice = await q(cdp, `(() => { const sec = document.querySelector(${JSON.stringify(CONNECT_SECTION)}); return sec ? sec.textContent : ''; })()`);
  if (staleNotice.includes('可能已过期')) {
    pass(`桥没起 → 明说候选可能已过期：${staleNotice.slice(0, 60)}…`);
  } else {
    fail(`没说清候选可能过期（用户会以为列出的模型一定存在）：${JSON.stringify(staleNotice.slice(0, 100))}`);
  }

  // ── 9. 点「重新写入」：POST 必须带上**整批勾选的模型** ──────────────────
  /*
   * 现场（用户实际遇到的那次）：面板里勾了 5 个模型 → 点「重新写入」→ 客户端里
   * 始终只有 4 个，重启客户端多少次都一样。
   *
   * 根因是这个 POST 只发了 `model`（主模型），没发 `models`（勾选的那一批）。
   * 这一段钉住两件事：
   *   a. 请求体里必须带 `models`（否则新勾的模型永远写不进去）；
   *   b. 写入成功后，面板显示的个数要跟着**真正写进去的那批**走，
   *      而不是继续念自己那份勾选状态。
   */
  await q(cdp, `window.__FIXCONNECT = ${JSON.stringify(CONNECT)}`);
  await q(cdp, `window.__setRoute('/api/connect', { body: (url) => {
    const raw = new URL(url, 'http://x').searchParams.get('models.codex');
    const ids = raw ? raw.split(',') : ['deepseek-v4.1-flash', 'glm-5.3'];
    const fix = window.__FIXCONNECT;
    return { ...fix, clients: fix.clients.map((c) => (c.id === 'codex'
      ? { ...c, effectiveModels: ids, models: ids, effectiveModel: ids[0], changed: false } : c)) };
  } })`);
  await clickReload();
  await sleep(500);
  await openDetail(cdp, 'Codex');
  await waitFor(cdp, `document.querySelectorAll(${JSON.stringify(CARD_SEL + ' input[type=checkbox]')}).length > 0`, 8000, '模型清单').catch(() => {});

  // 取消勾选 glm-5.3，只留 deepseek-v4.1-flash（上一段已经取消过则保持）
  const beforeSel = await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName('Codex');
    const rows = modelRows(c);
    return { checked: rows.filter((r) => r.on).map((r) => r.id), hasGlm: rows.some((r) => r.id === 'glm-5.3' && r.on) };
  })()`);
  if (beforeSel.hasGlm) {
    await q(cdp, `(() => { ${CARD_HELPERS}
      const c = cardByName('Codex');
      const row = modelRows(c).find((r) => r.id === 'glm-5.3');
      if (row && row.input.checked) row.input.click();
    })()`);
    await waitFor(cdp, `window.__urls.some((u) => u.includes('models.codex=deepseek-v4.1-flash') && !u.includes('glm-5.3'))`,
      8000, '勾选更新').catch(() => {});
  }
  if (beforeSel.checked.filter((x) => x !== 'glm-5.3').join(',') === 'deepseek-v4.1-flash' || beforeSel.hasGlm) {
    pass('写入前 Codex 勾选集合 = deepseek-v4.1-flash');
  } else {
    fail(`写入前勾选集合异常：${JSON.stringify(beforeSel.checked)}`);
  }

  // 写入接口回一份"真正写进去的是另外两个模型"的结果，用来验面板会不会跟着走
  await q(cdp, `window.__setRoute('/api/connect/apply', { status: 200, body: ${JSON.stringify({
    ok: true, changed: true, models: ['deepseek-v4.1-flash', 'glm-5.2'],
    verify: { ok: true }, auth: { ok: true, models: 2 },
  })} })`);
  await q(cdp, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return c ? clickBtn(c, '重新写入') : false; })()`);
  const dlgInfo = await confirmDialog(cdp);
  if (!dlgInfo) fail('点击「重新写入」没有弹出确认框');
  await waitFor(cdp, `window.__posts.some((p) => p.path === '/api/connect/apply')`, 8000, '写入请求').catch(() => {});
  const applyBody = await q(cdp, `(window.__posts.filter((p) => p.path === '/api/connect/apply').pop() || {}).body || null`);
  if (applyBody && Array.isArray(applyBody.models) && applyBody.models.join(',') === 'deepseek-v4.1-flash') {
    pass(`写入请求带上了整批勾选的模型：models=${JSON.stringify(applyBody.models)}`);
  } else {
    fail(`写入请求没带 models —— 勾选的模型永远写不进去：${JSON.stringify(applyBody)}`);
  }
  if (applyBody && applyBody.model === 'deepseek-v4.1-flash') pass(`写入请求带上了主模型：model=${applyBody.model}`);
  else fail(`写入请求没带主模型：${JSON.stringify(applyBody)}`);

  await sleep(600);
  const afterApply = await q(cdp, `(() => { ${CARD_HELPERS}
    const c = cardByName('Codex');
    return {
      count: countTagOf(c),
      checked: c ? modelRows(c).filter((r) => r.on).map((r) => r.id) : [],
    };
  })()`);
  /*
   * 真实缺陷（保留断言，不降级）：CHANGELOG 4945-4964 明确承诺「写入成功后，面板显示的
   * 模型集合以服务端真正写进去的那批为准，不再念自己那份勾选状态」。当前
   * ClientsPanel.tsx:142-203 的 handleApply 忽略响应里的 r.models，且 curModels
   * 优先取 savedSel.models（501 行），于是服务端回写 2 个模型后界面仍显示 1 个。
   */
  if (afterApply.count.trim() === '2 个模型' && afterApply.checked.join(',') === 'deepseek-v4.1-flash,glm-5.2') {
    pass(`写入后面板跟着真实结果走：${afterApply.count.trim()}（${afterApply.checked.join(' / ')}）`);
  } else {
    fail(`面板没跟着写入结果走（界面在说假话）：${JSON.stringify(afterApply)}`);
  }
} catch (err) {
  fail(`第一段抛错：${err.message}`);
} finally {
  page1.close();
}

// ── 第二段：**一开始就**读不到（用户实际遇到的那种：整个面板从没渲染出来过）──
{
  const broken = baseRoutes({ clients: CLIENTS });
  broken['/api/connect'] = { status: 404, body: '404' };
  const page2 = await openPage(`${URL_}?case=hard-404`, broken, { width: 1440, height: 1000, cdpPort: 9335 });
  const cdp2 = page2.cdp;
  try {
    await waitFor(cdp2, `document.querySelector(${JSON.stringify(CONNECT_SECTION)}) !== null`, 10000, '一键接入块').catch(() => {});
    await sleep(300);
    const hard = await q(cdp2, `(() => { ${CARD_HELPERS}
      const box = document.querySelector(${JSON.stringify(CONNECT_SECTION)});
      if (!box) return null;
      return {
        text: box.textContent,
        buttons: [...box.querySelectorAll('button')].map((b) => b.textContent.trim()),
        spinner: box.textContent.includes('正在读取接入状态'),
        rows: cardEls().length,
      };
    })()`);
    if (!hard) {
      fail('读不到 /api/connect 时整块都没渲染出来');
    } else {
      if (hard.spinner === false) pass('从未读到状态时也不显示「正在读取接入状态…」');
      else fail('从未读到状态时仍显示占位文案 —— 用户看到的就是这个');
      if (hard.buttons.includes('重试')) pass('从未读到状态时给了「重试」');
      else fail(`从未读到状态时没有重试入口：${JSON.stringify(hard.buttons)}`);
      if (hard.text.includes('重启控制台')) pass('提示了「控制台还在跑旧代码，重启控制台」（这就是本次的真实成因）');
      else fail('没有提示"重启控制台"，用户拿到 404 无从下手');
      eq(hard.rows, 0, '没有数据时不渲染伪行');
    }

    // 英文模式下同样不许留中文
    /*
     * 真实缺陷（保留断言，不降级）：ConsoleContext.tsx:574-578 的 404/超时错误文案是
     * 硬编码中文，没有经过 t()/tu()；ClientsPanel.tsx:475 直接渲染 connectError.message，
     * 所以英文模式下仍显示「控制台服务版本过旧…」。
     */
    await q(cdp2, `document.getElementById('langToggle').click()`);
    await sleep(400);
    const zh2 = await q(cdp2, ZH_IN(CONNECT_SECTION));
    if (zh2.length === 0) pass('英文模式：读取失败态无残留中文');
    else fail(`英文模式下失败态仍有中文：\n     ` + zh2.slice(0, 8).join('\n     '));
  } catch (err) {
    fail(`第二段抛错：${err.message}`);
  } finally {
    page2.close();
  }
}

// ── 第三段：用户自己照「复制片段」抄进配置文件的，要认成已接入 ─────────────
/*
 * 没有 manifest（不是我们写的）不等于没接入。这一档如果显示成「已安装，尚未接入」，
 * 用户会以为还得点一次「写入」—— 而那份配置其实完全正确。
 */
{
  const handWritten = CLIENTS.map((c) => (c.id === 'opencode'
    ? { ...c, applied: false, exists: true, changed: false, changes: [] }
    : c));
  const routes3 = baseRoutes({ clients: handWritten });
  routes3['/api/connect'] = { body: { ...CONNECT, clients: handWritten } };
  routes3['/api/connect/verify'] = { body: VERIFY_OK };
  const page3 = await openPage(`${URL_}?case=hand-written`, routes3, { width: 1440, height: 1000, cdpPort: 9335 });
  const cdp3 = page3.cdp;
  try {
    await waitFor(cdp3, `document.querySelectorAll(${JSON.stringify(CARD_SEL)}).length === 3`, 10000, '第三段三行');
    const oc = await q(cdp3, `(() => { ${CARD_HELPERS}
      const c = cardByName('opencode');
      const tag = c ? statusTagOf(c) : null;
      return { text: tag ? tag.textContent.trim() : '', cls: tag ? tag.className : '', buttons: c ? summaryButtons(c) : [] };
    })()`);
    if (oc.text === '已接入（非本控制台写入）' && oc.cls.includes('wb-tag-ok')) {
      pass('手抄进配置文件的客户端被认成「已接入（非本控制台写入）」');
    } else {
      fail(`手抄的配置没有被认成已接入：${JSON.stringify(oc)}`);
    }
    // 「验证接入」在详情里：展开再找
    await openDetail(cdp3, 'opencode');
    const ocDetail = await q(cdp3, `(() => { ${CARD_HELPERS}
      const c = cardByName('opencode');
      return { buttons: c ? allButtons(c) : [] };
    })()`);
    if (ocDetail.buttons.includes('验证接入')) pass('手抄的配置也能点「验证接入」（在详情里）');
    else fail(`手抄的配置没有验证入口：${JSON.stringify(ocDetail.buttons)}`);

    await waitFor(cdp3, `window.__posts.some((p) => p.path === '/api/connect/verify' && p.body && p.body.client === 'opencode')`,
      8000, '手抄配置自动验证').catch(() => {});
    const posted = await q(cdp3, `window.__posts.some((p) => p.path === '/api/connect/verify' && p.body && p.body.client === 'opencode')`);
    if (posted) pass('手抄的配置也会自动验证（否则它会悄悄烂掉，用户永远不知道）');
    else fail('手抄的配置没有自动验证');
  } catch (err) {
    fail(`第三段抛错：${err.message}`);
  } finally {
    page3.close();
  }
}

// ── 第四段：模式切换（走桥 ↔ 客户端自己的模型）────────────────────────────
/*
 * 这是「撤销」之外的另一条路，也是用户真正会问的那个问题：
 * "我这两天想用 Codex 自己的模型，回头还想接着用桥"。
 *
 * 这一段钉住三件事：
 *   a. 桥模式下详情里有「切回原始模型」这个入口（而不是只能靠「撤销」拆掉）；
 *   b. 点它发出的请求体是 `{client, mode:'native'}` —— 少了 mode 服务端就不知道
 *      用户要干什么（接口是显式的，不靠猜）；
 *   c. 切完之后界面必须跟着变成「已切回原始模型」，并且告诉用户**要重启客户端**
 *      —— 实测踩过：用户写完、客户端里没变、于是反复点写入，而客户端是启动时读一次配置。
 */
{
  const clientsFor = (mode) => CLIENTS.map((c) => (c.id === 'codex'
    ? { ...c, mode, applied: mode === 'bridge', canSwitchBack: true, changed: false }
    : c));
  const routes4 = baseRoutes({ clients: clientsFor('bridge') });
  routes4['/api/connect'] = {
    body: (url) => (window.__MODE === 'native' ? window.__C.native : window.__C.bridge),
  };
  routes4['/api/connect/verify'] = { body: VERIFY_OK };
  routes4['/api/connect/mode'] = {
    body: {
      ok: true, changed: true, mode: 'native', id: 'codex',
      backup: 'E:\\backup\\client-configs\\codex\\20261010-170000-config.toml',
      verify: { ok: true },
      catalog: { path: 'C:\\Users\\you\\.codex\\workbuddy-model-catalog.json', kept: true },
    },
  };
  const inject = 'window.__MODE = "bridge";'
    + 'window.__C = ' + JSON.stringify({
      bridge: { ...CONNECT, clients: clientsFor('bridge') },
      native: { ...CONNECT, clients: clientsFor('native') },
    }) + ';'
    + 'window.__modeBody = null;'
    + 'window.__applyBody = null;'
    + '(() => { const orig = window.fetch; window.fetch = (input, init) => {'
    + '  const u = typeof input === "string" ? input : (input && input.url) || "";'
    + '  if (u.includes("/api/connect/mode")) { window.__MODE = "native"; window.__modeBody = init && init.body; }'
    + '  if (u.includes("/api/connect/apply")) { window.__applyBody = init && init.body; }'
    + '  return orig(input, init); }; })();';

  const page4 = await openPage(`${URL_}?case=mode`, routes4, { width: 1440, height: 1000, cdpPort: 9335, inject });
  const cdp4 = page4.cdp;
  try {
    await waitFor(cdp4, `document.querySelectorAll(${JSON.stringify(CARD_SEL)}).length === 3`, 10000, '第四段三行');
    await openDetail(cdp4, 'Codex');
    await waitFor(cdp4, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return !!c && allButtons(c).includes('切回原始模型'); })()`, 8000, '模式按钮');

    const before = await q(cdp4, `(() => { ${CARD_HELPERS}
      const c = cardByName('Codex');
      const tag = c ? statusTagOf(c) : null;
      return {
        text: c ? detailText(c) : '',
        buttons: c ? allButtons(c) : [],
        tag: tag ? tag.textContent.trim() : '',
      };
    })()`);
    // React 版把模式切换收进详情工具栏，没有独立 .connectmode 文字块；
    // 「切回原始模型」按钮本身表明当前走桥模式（ClientsPanel.tsx:572-605）。
    if (before.buttons.includes('切回原始模型')) {
      pass(`桥模式下详情里有「切回原始模型」入口：${JSON.stringify(before.buttons.slice(0, 12))}`);
    } else {
      fail(`桥模式下的模式入口不对：${JSON.stringify(before.buttons)}`);
    }
    if (before.tag === '已接入') pass('桥模式下状态标签是「已接入」');
    else fail(`桥模式下的标签不对：${before.tag}`);

    // 点「切回原始模型」→ 确认弹窗 → 请求
    await q(cdp4, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return c ? clickBtn(c, '切回原始模型') : false; })()`);
    const modeDlg = await confirmDialog(cdp4);
    if (modeDlg && modeDlg.text.includes('原始模型')) pass('切回原始模型前有确认弹窗');
    else fail(`切回原始模型没有确认弹窗：${JSON.stringify(modeDlg)}`);
    await waitFor(cdp4, `window.__modeBody !== null`, 8000, '切模式请求').catch(() => {});
    const body = await q(cdp4, `window.__modeBody`);
    let parsed = null;
    try { parsed = JSON.parse(body || 'null'); } catch { /* 保留 null，下面断言会报出来 */ }
    if (parsed && parsed.client === 'codex' && parsed.mode === 'native') {
      pass(`切模式请求体明确带了目标模式：${body}`);
    } else {
      fail(`切模式请求体不对（服务端无从判断用户要干什么）：${JSON.stringify(body)}`);
    }

    await waitFor(cdp4, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); const tag = c ? statusTagOf(c) : null; return !!tag && tag.textContent.trim() === '已切回原始模型'; })()`, 8000, '切回原始模型标签').catch(() => {});
    await sleep(400);
    const after = await q(cdp4, `(() => { ${CARD_HELPERS}
      const c = cardByName('Codex');
      const tag = c ? statusTagOf(c) : null;
      return {
        text: c ? detailText(c) : '',
        buttons: c ? allButtons(c) : [],
        tag: tag ? tag.textContent.trim() : '',
      };
    })()`);
    if (after.tag === '已切回原始模型') pass(`切完之后标签变成「${after.tag}」（不再挂着绿色的「已接入」）`);
    else fail(`切完之后标签不对：${after.tag}`);
    if (after.buttons.includes('切到桥的模型')) pass(`模式入口给了反向入口：${JSON.stringify(after.buttons.slice(0, 12))}`);
    else fail(`切完之后没有「切到桥的模型」入口：${JSON.stringify(after.buttons)}`);
    if (after.text.includes('已切回客户端原始模型')) pass('结论如实说明现在用的是客户端原始模型');
    else fail(`结论没说清当前模式：${after.text.slice(0, 120)}`);
    if (after.text.includes('重启客户端后生效')) {
      pass('结论里明说「重启客户端后生效」（客户端是启动时读一次配置）');
    } else {
      fail(`没有告诉用户要重启客户端：${after.text.slice(0, 160)}`);
    }

    // ── 第四段 b：Codex 的 profile 通道（零写入接入）──────────────────────
    const prof = await q(cdp4, `(() => { ${CARD_HELPERS}
      const c = cardByName('Codex');
      const t = c ? detailText(c) : '';
      return { text: t, buttons: c ? allButtons(c) : [] };
    })()`);
    if (prof && prof.buttons.includes('写入 profile 文件')) {
      pass(`Codex 详情里有 profile 通道入口：${JSON.stringify(prof.buttons.slice(0, 12))}`);
    } else {
      fail(`没有 profile 通道入口：${JSON.stringify(prof && prof.buttons)}`);
    }
    if (prof && prof.text.includes('codex -p workbuddy')) pass('给出了要照着敲的启动命令');
    else fail('没有给出启动命令（用户不知道写完怎么用）');
    // 当前文案：「桌面版 App 不支持命令行 -p 参数」（ClientsPanel.tsx:673）
    if (prof && prof.text.includes('桌面版 App 不支持命令行 -p 参数')) pass('如实标注了「桌面应用不接受命令行开关」这条限制');
    else fail('没有标注限制 —— 用户会以为桌面应用也能用 profile');
    if (prof && prof.text.includes('不改动主 config.toml')) {
      pass('说清了它不动基础配置');
    } else {
      fail('没说清"不动你的配置"这个关键好处');
    }

    // 点「写入 profile 文件」→ 请求体必须指向 profile 那个客户端，并带上勾选的模型
    await q(cdp4, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return c ? clickBtn(c, '写入 profile 文件') : false; })()`);
    await waitFor(cdp4, `window.__applyBody !== null`, 8000, 'profile 写入请求').catch(() => {});
    const pbody = await q(cdp4, `window.__applyBody`);
    let pparsed = null;
    try { pparsed = JSON.parse(pbody || 'null'); } catch { /* 下面断言会报出来 */ }
    if (pparsed && pparsed.client === 'codex-profile') {
      pass(`profile 写入请求指向 profile 客户端：${pbody}`);
    } else {
      fail(`profile 写入请求的客户端不对（会写到基础配置上去）：${JSON.stringify(pbody)}`);
    }
    /*
     * 真实缺陷（保留断言，不降级）：ClientsPanel.tsx:276-289 的 handleProfileAction
     * 只从 savedSel 取 model/models；未手动改过勾选时界面显示的是 c.effectiveModels，
     * 但 savedSel 为空，写入 profile 的请求体只有 {client:'codex-profile'}，没带上
     * Codex 那行显示的 [deepseek-v4.1-flash, glm-5.3]，服务端会退回精选集。
     */
    if (pparsed && Array.isArray(pparsed.models) && pparsed.models.join(',') === 'deepseek-v4.1-flash,glm-5.3') {
      pass(`并沿用了 Codex 那行勾选的模型：${JSON.stringify(pparsed.models)}`);
    } else {
      fail(`profile 没沿用勾选的模型（用户得再勾一遍）：${JSON.stringify(pparsed && pparsed.models)}`);
    }

    // 英文模式下这块也不许留中文
    /*
     * 真实缺陷（保留断言，不降级）：ClientsPanel.tsx:226-237 在动作发生时把 t() 的结果
     * 存进 opResultMap（当时是中文），切换语言后不会重新翻译，英文界面仍残留
     * 「已切回客户端原始模型（重启客户端后生效）。」。
     */
    await q(cdp4, `document.getElementById('langToggle').click()`);
    await sleep(400);
    const zh4 = await q(cdp4, ZH_IN(CONNECT_SECTION));
    if (zh4.length === 0) pass('英文模式：模式与 profile 区块无残留中文');
    else fail(`英文模式下模式区块仍有 ${zh4.length} 处中文：\n     ` + zh4.slice(0, 8).join('\n     '));

    // ── 第四段 c：Esc 要能退出展开的详情（键盘可达性）──────────────────────
    // 此时界面是英文，不能再用中文占位文案判断详情是否展开；改用详情节点是否存在
    const openBefore = await q(cdp4, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return !!c && !!detailOf(c); })()`);
    await q(cdp4, `document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
    await waitFor(cdp4, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return !!c && !detailOf(c); })()`, 4000, 'Esc 收起详情').catch(() => {});
    const openAfter = await q(cdp4, `(() => { ${CARD_HELPERS} const c = cardByName('Codex'); return !!c && !!detailOf(c); })()`);
    if (openBefore && !openAfter) pass('Esc 关掉了展开的详情（键盘能进也能退）');
    else fail(`Esc 没能收起详情（前=${openBefore} 后=${openAfter}）—— 键盘用户只能去点按钮`);

    // ── 第四段 d：确认弹窗在英文模式下也必须是英文 ─────────────────────────
    // 此刻页面已经是英文（上面那条渲染断言切过去之后没有切回来）
    await q(cdp4, `(() => { ${CARD_HELPERS}
      const c = cardByName('Codex');
      const summary = c ? summaryOf(c) : null;
      const b = summary ? [...summary.querySelectorAll('button')].find((x) => x.className.includes('wb-btn-primary')) : null;
      if (b) b.click();
      return !!b;
    })()`);
    await waitFor(cdp4, `!!document.querySelector('[role="alertdialog"]')`, 4000, '英文写入确认弹窗').catch(() => {});
    const dlg = await q(cdp4, `(() => { const d = document.querySelector('[role="alertdialog"]'); return d ? d.textContent : ''; })()`);
    if (dlg && !/[\u4e00-\u9fff]/.test(dlg)) {
      pass(`英文模式下写入确认框是英文：${JSON.stringify(dlg.slice(0, 60))}…`);
    } else if (!dlg) {
      fail('没抓到确认框 —— 用例失效（按钮选择器变了？）');
    } else {
      fail(`英文模式的确认框里还有中文：${JSON.stringify(dlg.slice(0, 120))}`);
    }
    await cancelDialog(cdp4);
  } catch (err) {
    fail(`第四段抛错：${err.message}`);
  } finally {
    page4.close();
  }
}

// ── 第五段：刷新页面不该丢掉"还没写入的勾选" ──────────────────────────────
/*
 * 实测的抱怨：勾好了 5 个、还没点写入，刷新一下回到 4 个 —— 因为面板的勾选状态
 * 原本只在内存里，刷新后是从配置文件重建的。现在把**选择**存进 localStorage
 * （只存选择，不存任何凭据），恢复出来的选择还要**真的发给服务端** ——
 * 只在本地显示没用，预览与写入都得按它算。
 */
{
  const routes5 = baseRoutes({ clients: CLIENTS });
  routes5['/api/connect'] = {
    body: (url) => {
      const fix = window.__F5;
      const raw = new URL(url, 'http://x').searchParams.get('models.codex');
      const ids = raw ? raw.split(',') : ['deepseek-v4.1-flash', 'glm-5.3'];
      return {
        ...fix,
        clients: fix.clients.map((c) => (c.id === 'codex'
          ? { ...c, effectiveModels: ids, models: ids, effectiveModel: ids[0], changed: false } : c)),
      };
    },
  };
  routes5['/api/connect/verify'] = { body: VERIFY_OK };
  const page5 = await openPage(`${URL_}?case=persist`, routes5, {
    width: 1440,
    height: 1000,
    cdpPort: 9335,
    inject: `window.__F5 = ${JSON.stringify({ ...CONNECT, clients: CLIENTS })};` + URL_RECORDER,
  });
  const cdp5 = page5.cdp;
  try {
    await waitFor(cdp5, `document.querySelectorAll(${JSON.stringify(CARD_SEL)}).length === 3`, 10000, '第五段三行');
    await openDetail(cdp5, 'Codex');
    await waitFor(cdp5, `document.querySelectorAll(${JSON.stringify(CARD_SEL + ' input[type=checkbox]')}).length > 0`, 8000, '模型清单');

    // 取消勾选 glm-5.3 → 只剩 1 个（模拟"改完还没点写入"）
    await q(cdp5, `(() => { ${CARD_HELPERS}
      const c = cardByName('Codex');
      const row = modelRows(c).find((r) => r.id === 'glm-5.3');
      if (row && row.input.checked) row.input.click();
    })()`);
    await waitFor(cdp5, `window.__urls.some((u) => u.includes('models.codex=deepseek-v4.1-flash') && !u.includes('glm-5.3'))`,
      8000, '勾选更新').catch(() => {});
    const stored = await q(cdp5, `window.localStorage.getItem('wb-connect-selection')`);
    if (stored && stored.includes('deepseek-v4.1-flash')) pass(`勾选写进了 localStorage：${String(stored).slice(0, 60)}…`);
    else fail(`勾选没落盘（刷新就会丢）：${stored}`);

    // 刷新页面（harness 只在 openPage 时清一次存储，重载不会清）
    /*
     * 重载要**确定性地等到新文档**，不能只等"行数 == 3"：
     * 重载期间 `Runtime.evaluate` 可能打在新旧文档交替的那一刻，于是抛
     * `Uncaught`（满负载跑时实测到过 —— 单跑这条用例却过，典型的竞态）。
     * 判据用一个只存在于旧文档的标记：新文档里它是 undefined。
     */
    await q(cdp5, `window.__OLD_DOC = 1`);
    await q(cdp5, `location.reload()`);
    await waitFor(cdp5, `typeof window.__OLD_DOC === 'undefined' && document.readyState === 'complete'`,
      20000, '重载到新文档').catch(() => {});
    await waitFor(cdp5, `document.querySelectorAll(${JSON.stringify(CARD_SEL)}).length === 3`, 20000, '刷新后三行');
    await waitFor(cdp5, `(() => { ${CARD_HELPERS} return !!cardByName('Codex'); })()`, 8000, '刷新后 Codex 行').catch(() => {});
    await openDetail(cdp5, 'Codex');
    await waitFor(cdp5, `document.querySelectorAll(${JSON.stringify(CARD_SEL + ' input[type=checkbox]')}).length > 0`, 8000, '刷新后模型清单');
    const after = await q(cdp5, `(() => { ${CARD_HELPERS}
      const c = cardByName('Codex');
      return {
        count: countTagOf(c),
        checked: c ? modelRows(c).filter((r) => r.on).map((r) => r.id) : [],
      };
    })()`);
    if (after.checked.join(',') === 'deepseek-v4.1-flash') {
      pass(`刷新后保住了"还没写入"的选择：${after.count.trim()}（${after.checked.join(',')}）`);
    } else {
      fail(`刷新把用户没写完的勾选丢了：${JSON.stringify(after)}`);
    }
    /*
     * 真实缺陷（保留断言，不降级）：ClientsPanel.tsx:54 的 loadSavedConnectSel 只把
     * localStorage 里的选择放进本地状态；挂载时/ConsoleContext 首屏 loadConnect()
     * （ConsoleContext.tsx:679）都不带 models.<client> 查询串，服务端预览/改动项仍按
     * 配置文件里的旧选择计算，与界面显示的勾选不一致。
     */
    const req = await q(cdp5, `window.__urls.filter((u) => u.includes('models.codex=')).pop() || ''`);
    if (req.includes('models.codex=deepseek-v4.1-flash') && !req.includes('glm-5.3')) {
      pass('恢复的选择也真的发给了服务端（预览与写入都会按它算）');
    } else {
      fail(`恢复的选择没发给服务端（只在本地显示，等于没用）：${req}`);
    }
  } catch (err) {
    fail(`第五段抛错：${err.message}`);
  } finally {
    page5.close();
  }
}

server.close();
console.log(failures === 0 ? '\n全部通过' : `\n${failures} 项失败`);
process.exit(failures === 0 ? 0 : 1);
