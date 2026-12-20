/**
 * R9 验收（Task 5–7）：体检范围可控 / 一键取消勾选不可用 / 归档时间线。
 *
 *   node tools/dev/test-r9-scope.mjs
 *
 * 全程用 fetch 打桩喂已知数据，不碰真实桥、不消耗上游额度。
 *
 * ## 迁移到 React 版的依据
 *
 * - 勾选框改为受控组件：旧脚本直接改 `cb.checked` 不冒泡不会触发 React；
 *   这里改成真实点击（`cb.click()`）切换勾选，再等状态落 DOM。
 * - 旧 `.panel .hint` 静态提示与 `#probeAllBtn` 的「先勾选要测的模型」tooltip
 *   在 React 版不再存在（`ModelsPanel.tsx:1224-1238` 的 tooltip 是探测数量与积分估算）；
 *   「跳过只依据已知结论、不跳过未测」的规则仍由 `handleSelectVisible`
 *   （`ModelsPanel.tsx:632-649`）执行，这里改为点「全选」验证真实勾选结果与跳过数量。
 * - 「取消勾选不可用的」在无可取消项时直接从 DOM 移除（`ModelsPanel.tsx:1141`），
 *   不再是 `hidden` 属性；提示只写数量（`:680-683`），是否写盘仍用请求断言。
 * - 体检完成消息走全局 `setMsg`（渲染在 `#actionMsg`），不再写进 `#regMsg`；
 *   文案为 `体检完成：可用 M / N`（`ModelsPanel.tsx:810-815`）。
 * - 体检结果不再挂在全局 `probeResults`：改为对比表格 `data-probe` 单元格的
 *   结论/耗时/相对时间，并检查 POST /api/probe-results 只提交本轮范围内的模型，
 *   验证「范围外保留原结论与时间戳」的合并语义。
 */
import { startStaticServer, openPage, waitFor, click, q, sleep } from './ui-harness.mjs';
import { accountsFixture, bridgeFixture, checkinFixture, consoleFixture, credentialsFixture, diagnoseFixture, dshFixture, quotaFixture, requestsFixture } from './fixtures.mjs';

const PORT = 8796;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const CATALOG = ['m1', 'm2', 'm3', 'm4', 'm5'].map((id) => ({
  id, name: id.toUpperCase(), context_window: 128000, max_output_tokens: 8192, credits: 0.11,
}));
const REGISTERED = ['m1', 'm2', 'm3'];

const now = Date.now();
const PROBE_RESULTS = {
  m1: { ok: true, ms: 100, at: now - 60000, credit: 0 },
  m2: { ok: false, ms: 900, at: now - 50000, error: 'HTTP 400' },
  m3: { ok: true, ms: 120, at: now - 40000, credit: 0 },
  m5: { ok: false, ms: 800, at: now - 30000, error: 'HTTP 500' },
};

const routes = {
  '/api/models': { body: { models: CATALOG } },
  '/api/overview': {
    body: {
      bridge: { ...bridgeFixture(), running: true, ok: true, host: '127.0.0.1', port: 8790, endpoint: 'http://127.0.0.1:8790/v1', pid: 1234, startedAt: new Date(now - 3600000).toISOString(), uptimeMs: 3600000, catalogSize: 5, catalogAt: new Date(now - 120000).toISOString() },
      credentials: credentialsFixture(),
      quota: { ...quotaFixture(), total: 120, packages: [] },
      dsh: { ...dshFixture(), settingsExists: true, settingsHasRoute: true, patchHasRoute: true, routeLive: true, routeSource: 'cordis.patch.yml', hasBridgeKey: true, bundlesOk: true, bundles: [], registeredModels: REGISTERED },
      console: { ...consoleFixture(), version: '1.0.0', node: 'v22.22.2' },
    },
  },
  '/api/probe-results': { body: { updatedAt: now - 60000, results: PROBE_RESULTS, lastRun: { scope: 'checked', count: 3 } } },
  /*
   * 每次探测返回递增耗时：这样「是否真的重测了 m1」以及「范围外是否被覆写」
   * 都能直接从表格单元格的可见耗时上看出来（旧用例用旧全局 probeResults 的 at 判断）。
   */
  '/api/probe': { body: () => ({ ok: true, ms: 50 + (window.__probeSeq = (window.__probeSeq || 0) + 1), credit: 0 }) },
  '/api/diagnose': { body: diagnoseFixture({ items: [] }) },
  '/api/usage': { body: { usage: { ok: true, windowDays: 7, total: { calls: 0, promptTokens: 0, completionTokens: 0, credit: 0, creditCalls: 0, failed: 0 }, models: [], days: [], failures: [] } } },
  '/api/requests': { body: requestsFixture({ requests: [] }) },
  // 当前 AccountsPanel 按真实接口形状读 a.name（React 版缺 name 会在 map 时崩），给全账号基础字段
  '/api/accounts': {
    body: accountsFixture({
      accounts: [{
        name: 'a.info', path: 'a.info', active: true, usable: true, account: '330000000000',
        domain: 'copilot.tencent.com', remainingMs: 40 * 86400000,
        aliasKey: '330000000000', alias: '', hidden: false, sameAccount: 1,
      }],
    }),
  },
  '/api/checkin': { body: checkinFixture() },
  '/api/bridge/log': { body: { lines: [] } },
};

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, routes);
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

const txt = (sel) => q(cdp, `(document.querySelector(${JSON.stringify(sel)})||{}).textContent || ''`);
const count = (sel) => q(cdp, `document.querySelectorAll(${JSON.stringify(sel)}).length`);
const visibleRows = () => q(cdp, `document.querySelectorAll('#modelTable tbody tr').length`);
const probeCalls = () => q(cdp, `window.__calls.filter(p => p === '/api/probe').length`);
const resetCalls = () => q(cdp, `(window.__calls = [], true)`);

/** 受控勾选框：逐个点真实 click 切换，再让 React 落状态。 */
async function setChecked(ids) {
  const want = new Set(ids);
  for (const id of CATALOG.map((m) => m.id)) {
    await q(cdp, `(() => {
      const cb = document.querySelector('#modelTable input[data-id="${id}"]');
      if (!cb) return false;
      if (cb.checked !== ${want.has(id)}) cb.click();
      return true;
    })()`);
    await sleep(40);
  }
  await sleep(120);
}
const checkedIds = () => q(cdp, `[...document.querySelectorAll('#modelTable input[data-id]:checked')].map(c => c.dataset.id)`);

/** 表格体检单元格：结论/耗时 + 标签 title（含相对时间）。 */
const probeCells = async () => JSON.parse(await q(cdp, `JSON.stringify(Object.fromEntries(
  [...document.querySelectorAll('#modelTable td[data-probe]')].map((td) => {
    const tag = td.querySelector('.wb-tag');
    return [td.getAttribute('data-probe'), {
      text: td.textContent.trim(),
      title: tag ? (tag.getAttribute('title') || '') : '',
    }];
  })
))`));
const agoSeconds = (title) => {
  const m = /(\d+)\s*(秒|分钟|小时|天)前/.exec(title || '');
  if (!m) return null;
  const mult = { 秒: 1, 分钟: 60, 小时: 3600, 天: 86400 }[m[2]];
  return Number(m[1]) * mult;
};

try {
  await waitFor(cdp, `!!document.querySelector('#modelTable tbody tr')`, 10000, '模型表渲染');
  await waitFor(cdp, `document.querySelectorAll('#modelTable tbody tr').length === 5`, 10000, '5 行模型');

  // ── R9.1-1 默认范围与按钮文案 ────────────────────────────────────────
  {
    const scope = await q(cdp, `document.querySelector('#probeScope').value`);
    const label = await q(cdp, `document.querySelector('#probeScope').options[document.querySelector('#probeScope').selectedIndex].textContent`);
    const btn = await txt('#probeAllBtn');
    const k = await count('#modelTable input[data-id]:checked');

    if (k === 3) pass('R9.1-1 已注册的 3 个模型默认处于勾选态（K=3）');
    else fail(`R9.1-1 初始勾选数应为 3，实际 ${k}`);

    if (scope === 'checked') pass('R9.1-1 有勾选时默认范围 =「勾选的」');
    else fail(`R9.1-1 默认范围应为 checked，实际 ${scope}`);

    if (btn === '测试可用性（3 个）') pass(`R9.1-1 按钮文案带数量：${btn}`);
    else fail(`R9.1-1 按钮文案应为「测试可用性（3 个）」，实际「${btn}」`);

    if (/勾选的（3）/.test(label)) pass(`R9.1-1 范围选项带数量：${label}`);
    else fail(`R9.1-1 范围选项文案异常：「${label}」`);
  }

  // ── R9.1-5 跳过规则：只跳过已知不可用，未测的不跳过 ─────────────────
  {
    // 当前 ModelsPanel 不再渲染旧静态 hint 文案；直接验收它描述的规则：
    // 清空后点「全选」→ m2/m5（已知不可用）不选，m4（未测）必须选上。
    await click(cdp, '#clearSelBtn');
    await sleep(150);
    await click(cdp, '#checkAll');
    await sleep(250);
    const ids = await checkedIds();
    const msg = await txt('#regMsg');
    if (ids.length === 3 && ids.includes('m4') && !ids.includes('m2') && !ids.includes('m5')) {
      pass(`R9.1-5 全选只跳过已知不可用（m2/m5），未测的 m4 仍被选上：${ids.join(',')}`);
    } else {
      fail(`R9.1-5 全选跳过规则异常：勾选=${JSON.stringify(ids)}`);
    }
    if (/跳过 2 个已知不可用/.test(msg)) pass(`R9.1-5 提示写明跳过数量：${msg}`);
    else fail(`R9.1-5 提示未写明跳过数量：「${msg}」`);
  }

  // ── R9.1-1（续）无勾选 → 默认「全部」 ────────────────────────────────
  {
    await click(cdp, '#clearSelBtn');
    await sleep(200);
    const scope = await q(cdp, `document.querySelector('#probeScope').value`);
    const btn = await txt('#probeAllBtn');
    if (scope === 'all') pass('R9.1-1 K=0 时默认范围自动变为「全部」（首次使用不会只测 0 个）');
    else fail(`R9.1-1 K=0 时范围应为 all，实际 ${scope}`);
    if (btn === '测试可用性（5 个）') pass(`R9.1-1 K=0 时按钮显示全部数量：${btn}`);
    else fail(`R9.1-1 K=0 时按钮文案应为「测试可用性（5 个）」，实际「${btn}」`);
  }

  // ── R9.1-3 K=0 且选「勾选的」→ 禁用 ─────────────────────────────────
  {
    await q(cdp, `(() => { const s = document.querySelector('#probeScope'); s.value = 'checked'; s.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(180);
    const disabled = await q(cdp, `document.querySelector('#probeAllBtn').disabled`);
    const title = await q(cdp, `document.querySelector('#probeAllBtn').title`);
    if (disabled && /将探测 0 个模型/.test(title)) {
      pass('R9.1-3 K=0 且选「勾选的」→ 按钮禁用，tooltip 说明探测 0 个模型');
    } else {
      fail(`R9.1-3 应为禁用且 tooltip 反映数量，实际 disabled=${disabled} title=「${title}」`);
    }
  }

  // ── R9.2-1 一键取消勾选不可用 ───────────────────────────────────────
  {
    // 重新勾上 m1/m2/m3（其中 m2 结论为不可用）
    await setChecked(['m1', 'm2', 'm3']);

    const present = await q(cdp, `!!document.querySelector('#uncheckBadBtn')`);
    const label = await txt('#uncheckBadBtn');
    if (present && /（1）/.test(label)) pass(`R9.2-1 存在「不可用且被勾选」时按钮出现：${label}`);
    else fail(`R9.2-1 按钮状态异常：present=${present} text=「${label}」`);

    await resetCalls();
    await q(cdp, `(window.__posts = [], true)`);
    await click(cdp, '#uncheckBadBtn');
    await sleep(250);

    const m2 = await q(cdp, `document.querySelector('#modelTable input[data-id="m2"]').checked`);
    const k = await count('#modelTable input[data-id]:checked');
    const msg = await txt('#regMsg');
    const posts = await q(cdp, `window.__reqs.filter(r => r.method !== 'GET').length`);

    if (!m2 && k === 2) pass('R9.2-1 点击后不可用模型被取消勾选（m2 去掉，剩 2 个）');
    else fail(`R9.2-1 取消勾选结果异常：m2.checked=${m2} K=${k}`);
    if (/已取消勾选 1 个不可用模型/.test(msg)) {
      pass(`R9.2-1 提示写明取消数量：${msg}`);
    } else {
      fail(`R9.2-1 提示文案异常：「${msg}」`);
    }
    if (posts === 0) pass('R9.2-1 只改本地勾选，**未写盘**（没有任何非 GET 请求）');
    else fail(`R9.2-1 竟然发起了 ${posts} 次写盘请求`);
  }

  // ── R9.2-2 再次点击无副作用 ─────────────────────────────────────────
  {
    await click(cdp, '#uncheckBadBtn');
    await sleep(180);
    const gone = await q(cdp, `!document.querySelector('#uncheckBadBtn')`);
    if (gone) pass('R9.2-2 没有可取消项时按钮自动移除（无副作用）');
    else fail('R9.2-2 按钮仍然可见');
  }

  // ── R9.3-1 表头时间线 ───────────────────────────────────────────────
  {
    const stamp = await txt('#probeStamp');
    if (/上次体检 .+ · 本轮 3 个 · 可用 2\s*\/\s*4/.test(stamp)) {
      pass(`R9.3-1 表头显示「上次体检 X 前 · 本轮 K 个 · 可用 M / N」：${stamp}`);
    } else {
      fail(`R9.3-1 表头文案异常：「${stamp}」`);
    }
  }

  // ── R9.3-3「仅可用」筛选行数 == M ───────────────────────────────────
  {
    await q(cdp, `(() => { const s = document.querySelector('#modelKind'); s.value = 'probe-ok'; s.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(200);
    const rows = await visibleRows();
    if (rows === 2) pass(`R9.3-3「仅可用」筛选可见行数 == M（2 行）`);
    else fail(`R9.3-3「仅可用」可见行数应为 2，实际 ${rows}`);
    await q(cdp, `(() => { const s = document.querySelector('#modelKind'); s.value = ''; s.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(180);
  }

  // ── R9.1-2 三个范围实际发起的探测次数 = K / R / M ───────────────────
  {
    const cases = [
      ['checked', ['m1', 'm3'], 2],
      ['registered', ['m1', 'm2', 'm3'], 3],
      ['all', ['m1', 'm2', 'm3', 'm4', 'm5'], 5],
    ];
    for (const [scope, check, expect] of cases) {
      await setChecked(check);
      await q(cdp, `(() => { const s = document.querySelector('#probeScope'); s.value = ${JSON.stringify(scope)}; s.dispatchEvent(new Event('change')); return true; })()`);
      await sleep(180);

      await resetCalls();
      await click(cdp, '#probeAllBtn');
      // 等体检跑完（进度条消失且按钮重新可用）
      await waitFor(cdp, `!document.querySelector('#probeAllBtn').disabled && !document.querySelector('#probeProgress')`, 15000, `范围 ${scope} 体检结束`);
      await sleep(250);

      const n = await probeCalls();
      if (n === expect) pass(`R9.1-2 范围「${scope}」发起 ${n} 次探测（= 期望 ${expect}）`);
      else fail(`R9.1-2 范围「${scope}」发起 ${n} 次探测，期望 ${expect}`);

      const msg = await txt('#actionMsg');
      if (new RegExp(`体检完成：可用 ${expect} / ${expect}`).test(msg)) {
        pass(`R9.1-2 结束消息用真实范围数（${expect}）：${msg}`);
      } else {
        fail(`R9.1-2 结束消息未反映真实范围数：「${msg}」`);
      }
    }
  }

  // ── R9.1-4 范围外模型保持原结论与时间戳 ─────────────────────────────
  {
    // 只测 m1：m2..m5 的结论与 at 必须原样保留
    await setChecked(['m1']);
    await q(cdp, `(() => { const s = document.querySelector('#probeScope'); s.value = 'checked'; s.dispatchEvent(new Event('change')); return true; })()`);
    await sleep(150);

    const before = await probeCells();
    const t0 = Date.now();
    await resetCalls();
    await q(cdp, `(window.__posts = [], true)`);
    await click(cdp, '#probeAllBtn');
    await waitFor(cdp, `!document.querySelector('#probeAllBtn').disabled && !document.querySelector('#probeProgress')`, 15000, '单模型体检结束');
    await sleep(300);
    const dt = (Date.now() - t0) / 1000;
    const after = await probeCells();

    const keptVerdict = ['m2', 'm3', 'm4', 'm5'].every((id) => after[id] && after[id].text === before[id].text);
    if (keptVerdict) pass('R9.1-4 范围外模型的体检结论与耗时保持不变');
    else fail(`R9.1-4 范围外结论被改动：before=${JSON.stringify(before)} after=${JSON.stringify(after)}`);

    const agoBefore = agoSeconds(before.m2.title);
    const agoAfter = agoSeconds(after.m2.title);
    const titlePrefixKept = before.m2.title.split('(')[0] === after.m2.title.split('(')[0];
    const ageNatural = agoBefore != null && agoAfter != null && agoAfter >= agoBefore && agoAfter - agoBefore <= Math.ceil(dt) + 2;
    if (titlePrefixKept && ageNatural) {
      pass(`R9.1-4 范围外模型的测得时间戳未刷新（m2: ${before.m2.title} → ${after.m2.title}）`);
    } else {
      fail(`R9.1-4 范围外时间戳异常：${JSON.stringify(before.m2)} → ${JSON.stringify(after.m2)}（经过 ${dt.toFixed(1)}s）`);
    }

    if (/可用 \d+ms/.test(after.m1.text) && after.m1.text !== before.m1.text) {
      pass(`R9.1-4 范围内模型结论已刷新（${before.m1.text} → ${after.m1.text}）`);
    } else {
      fail(`R9.1-4 范围内模型未被重新测量：before=${JSON.stringify(before.m1)} after=${JSON.stringify(after.m1)}`);
    }

    const saved = await q(cdp, `(() => { const p = window.__posts.filter(x => x.path === '/api/probe-results').pop(); return p ? JSON.stringify(p.body) : ''; })()`);
    const body = saved ? JSON.parse(saved) : null;
    const keys = body && body.results ? Object.keys(body.results) : [];
    if (keys.length === 1 && keys[0] === 'm1' && body.lastRun && body.lastRun.count === 1) {
      pass('R9.1-4 只向服务端提交本轮范围内的结果（results 仅 m1 / lastRun.count=1）');
    } else {
      fail(`R9.1-4 提交的体检结果范围异常：${saved}`);
    }
  }
} catch (err) {
  fail(`异常中断：${err.message}`);
} finally {
  cleanup();
}

console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
