/**
 * R7 防误操作与阅读体验 验收（Task 23–24）。
 *
 *   node tools/dev/test-r7-safety.mjs
 *
 * 覆盖：三个危险动作的二次确认（文案含动作、最近 60 秒请求事实与相关后果）、
 * 体检中追加提示、取消不产生请求、暂停自动刷新、重绘保持滚动位置。
 *
 * ## 迁移到 React 版的依据
 *
 * - 确认框已是 React `DialogProvider` 的自绘框：`[role="alertdialog"]`（危险动作），
 *   没有 `.modal-scrim` / `.modal-body p` / `.modal-actions button`，也不再靠全局
 *   `lastDialog()`（harness 只监听旧 `.modal-scrim`）。这里直接等 `[role="alertdialog"]`
 *   出现、读它的 `innerText`，再点其中「取消 / 确定」按钮（`Dialog.tsx:156-245`）。
 * - 停止/重启标题为 `确定停止本地 API 桥？` / `确定重启本地 API 桥？`（`App.tsx:118,141`）；
 *   React 版把旧的长句影响说明收敛为「标题 + 最近 60 秒请求事实（含是否打断在途调用）
 *   + probeRunning 时的体检提示」（`Dialog.tsx:78-103`、`App.tsx:92-93`）。
 * - 账号切换按钮没有 `data-switch`：当前账号行是 `#accountList .wb-account[data-account]`，
 *   行内主按钮文案为「切换」（`AccountsPanel.tsx:726-862`）。
 * - 体检进行中不再暴露全局 `probeCtrl`：当前由 `#probeProgress` 进度条（含 `#probeCancelBtn`）
 *   表示（`ModelsPanel.tsx:1009-1050`），取消按钮调用 `AbortController.abort()`。
 * - 暂停自动刷新不再能直接调 `loadOverview()/loadRequests()` 等旧全局；为了不必等真实
 *   20 秒，这里只在注入阶段把 20000ms 的轮询定时器缩短到 800ms（调度逻辑、暂停判断
 *   完全走 `ConsoleContext.tsx:741-758` 的真实实现）。暂停标记现在由面板右上角
 *   `#reqStamp` 显示「已暂停自动刷新」（`RequestsPanel.tsx:145-152`）。
 * - 滚动位置：不再有全局 `renderRequests()`，改用真实的手动「刷新」（`#reqRefreshBtn`）
 *   触发一次请求列表重渲染（`RequestsPanel.tsx:196-199`），检查 `#reqTableWrap.scrollTop`。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { accountsFixture, bridgeFixture, checkinFixture, consoleFixture, credentialsFixture, diagnoseFixture, dshFixture, quotaFixture } from './fixtures.mjs';

const PORT = 8785;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const now = Date.now();
const CATALOG = ['alpha', 'beta'].map((id) => ({
  id, name: id.toUpperCase(), context_window: 128000, max_output_tokens: 8192, credits: 0.11,
}));

const FIX = {
  // 默认：最近 60 秒内没有请求
  requests: [
    { t: now - 300000, model: 'alpha', stream: false, ok: true, ms: 100, promptTokens: 1, completionTokens: 1, credit: 0 },
  ],
};

const routes = {
  '/api/models': { body: { models: CATALOG } },
  '/api/overview': {
    body: {
      bridge: { ...bridgeFixture(), running: true, ok: true, host: '127.0.0.1', port: 8790, endpoint: 'http://127.0.0.1:8790/v1', pid: 555, startedAt: new Date(now - 1000).toISOString(), uptimeMs: 1000, catalogSize: 2, catalogAt: new Date(now - 60000).toISOString() },
      credentials: { ...credentialsFixture(), active: { account: '330000000000', userId: 'a', remainingMs: 40 * 86400000, expiresAt: now + 40 * 86400000 }, error: '' },
      quota: { ...quotaFixture(), total: 10, packages: [] },
      dsh: { ...dshFixture(), routeLive: true, hasBridgeKey: true, bundlesOk: true, bundles: [], registeredModels: ['alpha'] },
      console: { ...consoleFixture(), version: '1.0.0', node: 'v22' },
    },
  },
  '/api/probe-results': { body: { updatedAt: null, results: {}, lastRun: null } },
  '/api/diagnose': { body: diagnoseFixture({ items: [] }) },
  '/api/usage': { body: { usage: null } },
  '/api/requests': { body: () => ({ requests: window.__FIX.requests }) },
  '/api/accounts': {
    body: accountsFixture({
      accounts: [{
        name: 'other.info', path: 'other.info', account: '999',
        active: false, usable: true, remainingMs: 40 * 86400000, domain: 'www.codebuddy.cn',
      }],
    }),
  },
  '/api/checkin': { body: checkinFixture() },
  '/api/bridge/log': { body: { lines: [] } },
  // 危险动作的响应（只有「接受确认」时才会被调用到）
  '/api/bridge/stop': { body: { stopped: true, pid: 555 } },
  '/api/bridge/restart': { body: { started: true, pid: 556 } },
  '/api/account/switch': { body: { switched: true, account: { account: '999' } } },
  // 体检：挂住不返回，用来制造「体检进行中」
  '/api/probe': { hang: true },
};

const INJECT = `(() => {
  window.__FIX = ${JSON.stringify(FIX)};
  // 只把真实 20 秒轮询周期缩短，便于无头验收「暂停自动刷新」；调度与暂停判断原样走页面实现
  const origSetInterval = window.setInterval.bind(window);
  window.setInterval = (fn, ms, ...args) => origSetInterval(fn, ms === 20000 ? 800 : ms, ...args);
})();`;

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, routes, { inject: INJECT });
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

const calls = () => q(cdp, `window.__calls.slice()`);
const resetCalls = () => q(cdp, `(window.__calls = [], true)`);
const click = (sel) => q(cdp, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);

const waitDialog = () => waitFor(cdp, `!!document.querySelector('[role="alertdialog"]')`, 6000, '确认框出现');
const waitDialogGone = () => waitFor(cdp, `!document.querySelector('[role="alertdialog"]')`, 3000, '确认框关闭');
const dialogText = () => q(cdp, `(document.querySelector('[role="alertdialog"]')||{}).innerText || ''`);
const clickDialogBtn = (label) => q(cdp, `(() => {
  const d = document.querySelector('[role="alertdialog"]');
  if (!d) return false;
  const b = [...d.querySelectorAll('button')].find((x) => x.textContent.trim() === ${JSON.stringify(label)});
  if (!b) return false;
  b.click();
  return true;
})()`);
const cancelDialog = async () => { await clickDialogBtn('取消'); await waitDialogGone(); };
const acceptDialog = async () => { await clickDialogBtn('确定'); await waitDialogGone(); };
const openAndRead = async (sel) => {
  await click(sel);
  await waitDialog();
  return dialogText();
};
const setSwitch = (id, want) => q(cdp, `(() => {
  const c = document.querySelector(${JSON.stringify(id)});
  if (!c) return false;
  if (c.checked !== ${want}) {
    c.checked = ${want};
    c.dispatchEvent(new Event('change'));
  }
  return true;
})()`);

try {
  await waitFor(cdp, `document.querySelectorAll('#modelTable tbody tr').length === 2`, 10000, '模型表渲染');
  await sleep(300);

  // ── R7.1-1 / R7.1-3 停止桥：取消 → 零请求 ───────────────────────────
  {
    await resetCalls();
    const msg = await openAndRead('#stopBtn');
    if (/确定停止本地 API 桥/.test(msg)) pass('R7.1-1 停止桥弹出确认框');
    else fail(`R7.1-1 确认文案异常：「${msg}」`);
    if (/最近 60 秒没有请求/.test(msg)) pass('R7.1-1 文案含「最近 60 秒没有请求」（无请求时如实写）');
    else fail(`R7.1-1 缺少最近请求事实：「${msg}」`);
    await cancelDialog();
    await sleep(150);
    const list = await calls();
    if (!list.includes('/api/bridge/stop')) pass('R7.1-3 取消确认 → **未**发出停止请求');
    else fail('R7.1-3 取消后仍发出了停止请求');
  }

  // ── R7.1-1 有请求时文案写清条数/影响 ────────────────────────────────
  {
    await q(cdp, `(window.__FIX.requests = [
      { t: Date.now() - 5000, model: 'alpha', stream: false, ok: true, ms: 1, promptTokens: 1, completionTokens: 1, credit: 0 },
      { t: Date.now() - 8000, model: 'beta', stream: false, ok: true, ms: 1, promptTokens: 1, completionTokens: 1, credit: 0 },
      { t: Date.now() - 90000, model: 'alpha', stream: false, ok: true, ms: 1, promptTokens: 1, completionTokens: 1, credit: 0 }
    ], true)`);
    const msg = await openAndRead('#stopBtn');
    if (/最近 60 秒内有 2 条请求，会打断正在进行的调用/.test(msg)) {
      pass('R7.1-1 有请求时写明条数（当场取明细，2 条在窗口内、1 条不在）与影响');
    } else {
      fail(`R7.1-1 条数/影响文案异常：「${msg}」`);
    }
    await cancelDialog();
  }

  // ── R7.1-1 重启桥确认 ───────────────────────────────────────────────
  {
    await resetCalls();
    const msg = await openAndRead('#restartBtn');
    // 当前 Dialog 的最近请求提示用「会打断正在进行的调用」（Dialog.tsx:88），语义与旧「中断」一致
    if (/确定重启本地 API 桥/.test(msg) && /打断正在进行的调用/.test(msg)) pass('R7.1-1 重启桥确认写清动作与「会打断正在进行的调用」');
    else fail(`R7.1-1 重启确认文案异常：「${msg}」`);
    await cancelDialog();
    const list = await calls();
    if (!list.includes('/api/bridge/restart')) pass('R7.1-3 取消重启 → 未发出请求');
    else fail('R7.1-3 取消后仍发出了重启请求');
  }

  // ── R7.1-1 切换账号确认（含清空体检结论）────────────────────────────
  {
    await resetCalls();
    const clicked = await q(cdp, `(() => {
      const row = document.querySelector('#accountList .wb-account[data-account="other.info"]');
      if (!row) return false;
      const b = [...row.querySelectorAll('button')].find((x) => x.textContent.trim() === '切换');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!clicked) { fail('R7.1-1 未找到账号「切换」按钮'); throw new Error('账号切换按钮缺失'); }
    await waitDialog();
    const msg = await dialogText();
    if (/确定切换到账号 other\.info/.test(msg)) pass('R7.1-1 切换账号弹出确认框');
    else fail(`R7.1-1 切换账号确认文案异常：「${msg}」`);
    if (/清空上一个账号的体检结论/.test(msg)) pass('R7.1-1 切账号额外说明「会清空体检结论」');
    else fail(`R7.1-1 缺少体检结论说明：「${msg}」`);
    await cancelDialog();
    await sleep(150);
    const list = await calls();
    if (!list.includes('/api/account/switch')) pass('R7.1-3 取消切账号 → 未发出请求');
    else fail('R7.1-3 取消后仍发出了切账号请求');
  }

  // ── R7.1-2 体检进行中追加提示 ───────────────────────────────────────
  {
    await click('#probeAllBtn');
    const running = await waitFor(cdp, `!!document.querySelector('#probeProgress')`, 4000, '体检进行中').then(() => true).catch(() => false);
    if (!running) { fail('R7.1-2 未能制造「体检进行中」状态'); } else {
      const msg = await openAndRead('#stopBtn');
      if (/体检进行中，停止桥会中断本轮体检/.test(msg)) pass('R7.1-2 体检进行中时追加「会中断本轮体检」');
      else fail(`R7.1-2 缺少体检提示：「${msg}」`);
      await cancelDialog();
      // 收尾：取消体检（挂起的 fetch 由 AbortController.abort 触发）
      await click('#probeCancelBtn');
      await sleep(400);
    }
  }

  // ── R7.1-3 接受确认 → 请求正常发出 ──────────────────────────────────
  {
    await resetCalls();
    await openAndRead('#stopBtn');
    await acceptDialog();
    await waitFor(cdp, `window.__calls.includes('/api/bridge/stop')`, 4000, '停止请求发出');
    pass('R7.1-3 接受确认 → 停止请求正常发出');
  }

  // ── R7.2-1 暂停自动刷新 ─────────────────────────────────────────────
  {
    await setSwitch('#reqPause', false);
    await resetCalls();
    await waitFor(cdp, `window.__calls.includes('/api/requests')`, 4000, '未暂停时轮询请求明细');
    pass('R7.2-1 未暂停时轮询会请求 /api/requests');

    await setSwitch('#reqPause', true);
    await waitFor(cdp, `(document.querySelector('#reqStamp')||{}).textContent === '已暂停自动刷新'`, 3000, '暂停标记出现');
    const note = await q(cdp, `(document.querySelector('#reqStamp')||{}).textContent || ''`);
    if (note === '已暂停自动刷新') pass('R7.2-1 暂停后面板显示「已暂停自动刷新」');
    else fail(`R7.2-1 缺少暂停标记：「${note}」`);

    await resetCalls();
    await sleep(1900); // 至少跨过 2 个 800ms 轮询周期
    let list = await calls();
    if (!list.includes('/api/requests')) pass('R7.2-1 暂停后轮询**跳过** /api/requests');
    else fail('R7.2-1 暂停后仍请求了明细');

    // 手动刷新仍可用
    await resetCalls();
    await click('#reqRefreshBtn');
    await waitFor(cdp, `window.__calls.includes('/api/requests')`, 3000, '暂停期间手动刷新请求明细');
    pass('R7.2-1 暂停期间手动「刷新」仍然可用');
    await setSwitch('#reqPause', false);
    await sleep(200);
  }

  // ── R7.2-2 重绘保持滚动位置 ─────────────────────────────────────────
  {
    // 造 200 条明细，让面板可滚动
    await q(cdp, `(window.__FIX.requests = Array.from({ length: 200 }, (_, i) => ({
      t: Date.now() - i * 1000, model: i % 2 ? 'alpha' : 'beta', stream: false, ok: true, ms: 10,
      promptTokens: 1, completionTokens: 1, credit: 0
    })), true)`);
    // 条数走真实 change（受控 Select 才会把 reqLimit 落到状态并重拉）
    await q(cdp, `(() => { const s = document.querySelector('#reqLimit'); s.value = '200'; s.dispatchEvent(new Event('change')); return true; })()`);
    await click('#reqRefreshBtn');
    await waitFor(cdp, `!!document.querySelector('#reqTableWrap') && document.querySelector('#reqTableWrap').scrollHeight > 400`, 8000, '明细可滚动');
    await sleep(200);

    await q(cdp, `(document.querySelector('#reqTableWrap').scrollTop = 420, true)`);
    const before = await q(cdp, `document.querySelector('#reqTableWrap').scrollTop`);
    await resetCalls();
    await click('#reqRefreshBtn');
    await waitFor(cdp, `window.__calls.includes('/api/requests')`, 4000, '刷新列表重绘');
    await sleep(300);
    const after = await q(cdp, `document.querySelector('#reqTableWrap').scrollTop`);
    if (before > 0 && Math.abs(after - before) <= 2) pass(`R7.2-2 重绘前后 scrollTop 保持（${before} → ${after}）`);
    else fail(`R7.2-2 滚动位置丢失：${before} → ${after}`);
  }
} catch (err) {
  // 内部提前抛出已单独记失败时避免重复计数
  if (!/账号切换按钮缺失/.test(err.message)) fail(`异常中断：${err.message}`);
} finally {
  cleanup();
}

console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
