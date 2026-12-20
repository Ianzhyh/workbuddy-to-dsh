/**
 * R8 细节 验收（Task 25–26；Task 27 = R8.4 明确不做）。
 *
 *   node tools/dev/test-r8-details.mjs
 *
 * 覆盖：保存后的生效时机提示、同步可用模型到 dsh（集合正确 / 取消不写 / 空集合禁用）。
 *
 * ⚠ 2026-12-20 迁移核查（未改产品代码）：
 * 当前 React 控制台 `web/src/components/panels/ModelsPanel.tsx` 与构建产物
 * `dashboard/public/index.html` 里都没有 `#syncUsableBtn`（同步可用模型到 dsh）、
 * `#saveRegBtn`（保存到 dsh 设置）以及 `POST /api/register` 调用；但
 * `dashboard/server.mjs:3951` 仍保留 `/api/register`，`README.md:540` 与
 * `dashboard/README.md:373-374` 仍写明控制台支持这两项操作（`README.md:626` 另称
 * dsh 侧模型管理改到插件设置页，文档互相冲突）。旧版实现在
 * `dashboard/public/index.html.bak:2079,2257,2681-2682`。这属于当前实现缺失 /
 * 规格未收口，不是测试过期；下面仍把交互迁移到当前 React DOM（`[role=alertdialog]`、
 * 顶栏 `#refreshBtn`、`#probeClearBtn`），入口恢复后可直接跑通，缺失时会明确失败。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { accountsFixture, checkinFixture, diagnoseFixture, requestsFixture } from './fixtures.mjs';

const PORT = 8784;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const now = Date.now();
const CATALOG = ['alpha', 'beta', 'gamma', 'delta'].map((id) => ({
  id, name: id.toUpperCase(), context_window: 128000, max_output_tokens: 8192, credits: 0.11,
}));

// alpha 可用 / beta 不可用 / gamma 可用；ghost 可用但已不在目录 → 不算进 S
const PROBE = {
  alpha: { ok: true, ms: 100, at: now - 60000, credit: 0 },
  beta: { ok: false, ms: 900, at: now - 60000, error: 'HTTP 400' },
  gamma: { ok: true, ms: 120, at: now - 60000, credit: 0 },
  ghost: { ok: true, ms: 130, at: now - 60000, credit: 0 },
};

// 注意：函数体是在**页面里**执行的，闭包变量（如 now）不存在，
// 所有时间戳都要先在 Node 侧算好、放进 window.__FIX
const FIX = {
  routeSource: 'cordis.patch.yml',
  startedAt: new Date(now - 1000).toISOString(),
  catalogAt: new Date(now - 60000).toISOString(),
  expiresAt: now + 40 * 86400000,
  remainingMs: 40 * 86400000,
};

const routes = {
  '/api/models': { body: { models: CATALOG } },
  '/api/overview': {
    body: () => ({
      bridge: { running: true, ok: true, host: '127.0.0.1', port: 8790, endpoint: 'http://127.0.0.1:8790/v1', pid: 1, startedAt: window.__FIX.startedAt, uptimeMs: 1000, catalogSize: 4, catalogAt: window.__FIX.catalogAt },
      credentials: { active: { account: 'a', userId: 'a', remainingMs: window.__FIX.remainingMs, expiresAt: window.__FIX.expiresAt }, error: '' },
      quota: { total: 10, packages: [] },
      dsh: { routeLive: true, routeSource: window.__FIX.routeSource, hasBridgeKey: true, bundlesOk: true, bundles: [], registeredModels: ['alpha'] },
      console: { version: '1.0.0', node: 'v22' },
    }),
  },
  '/api/probe-results': { body: { updatedAt: now - 60000, results: PROBE, lastRun: { scope: 'checked', count: 3 } } },
  '/api/diagnose': { body: diagnoseFixture({ items: [] }) },
  '/api/usage': { body: { usage: null } },
  '/api/requests': { body: requestsFixture({ requests: [] }) },
  '/api/accounts': { body: accountsFixture({ accounts: [] }) },
  '/api/checkin': { body: checkinFixture() },
  '/api/bridge/log': { body: { lines: [] } },
  '/api/register': { body: { saved: true, count: 2, backup: true } },
};

const INJECT = `(() => { window.__FIX = ${JSON.stringify(FIX)}; })();`;

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, routes, { inject: INJECT });
const cleanup = () => { try { close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

const txt = (sel) => q(cdp, `(document.querySelector(${JSON.stringify(sel)})||{}).textContent || ''`);
const regPosts = () => q(cdp, `window.__posts.filter(p => p.path === '/api/register').map(p => p.body)`);
const resetPosts = () => q(cdp, `(window.__posts = [], true)`);
const click = (sel) => q(cdp, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
const dialogOpen = () => q(cdp, `!!document.querySelector('[role="alertdialog"], [role="dialog"]')`);
const dialogText = () => q(cdp, `(() => {
  const d = document.querySelector('[role="alertdialog"], [role="dialog"]');
  return d ? [...d.querySelectorAll('p')].map((p) => p.textContent).join(' / ') : '';
})()`);
const clickDialog = (which) => q(cdp, `(() => {
  const d = document.querySelector('[role="alertdialog"], [role="dialog"]');
  if (!d) return false;
  const btns = [...d.querySelectorAll('button')].filter((b) => b.textContent.trim().length > 0);
  if (!btns.length) return false;
  const target = ${JSON.stringify(which)} === 'ok' ? btns[btns.length - 1] : btns[btns.length - 2];
  target.click();
  return true;
})()`);
/** React 版不再暴露全局 `loadOverview()`：点顶栏刷新（refreshAll）重拉 overview。 */
const refreshAll = async () => {
  const ok = await click('#refreshBtn');
  if (!ok) throw new Error('找不到顶栏刷新按钮 #refreshBtn');
  await waitFor(cdp, `!document.getElementById('refreshBtn').disabled`, 5000, '刷新全部面板完成');
  await sleep(200);
};

try {
  await waitFor(cdp, `document.querySelectorAll('#modelTable tbody tr').length === 4`, 10000, '模型表渲染');
  await sleep(300);

  const syncPresent = await q(cdp, `!!document.getElementById('syncUsableBtn')`);
  const savePresent = await q(cdp, `!!document.getElementById('saveRegBtn')`);
  if (!syncPresent || !savePresent) {
    fail(`R8 产品入口缺失：当前 React ModelsPanel 没有 ${!syncPresent ? '#syncUsableBtn' : ''}${!savePresent ? (syncPresent ? '' : '、') + '#saveRegBtn' : ''}（旧版「保存到 dsh 设置 / 同步可用模型到 dsh」未迁入 React，证据见文件头注释）`);
    const rows = await q(cdp, `document.querySelectorAll('#modelTable tbody tr').length`);
    if (rows === 4) pass('当前 React 模型表本身正常渲染 4 行（缺失的是 dsh 注册写入入口，不是页面加载失败）');
    else fail(`模型表行数异常：${rows}`);
  } else {
  // ── R8.3-1 集合与按钮状态 ───────────────────────────────────────────
  {
    const label = await txt('#syncUsableBtn');
    const disabled = await q(cdp, `document.querySelector('#syncUsableBtn').disabled`);
    if (!disabled && label === '同步可用模型到 dsh（2 个）') {
      pass(`R8.3-1 S = 体检可用 ∩ 目录 = 2 个（alpha/gamma；ghost 不在目录被排除）：${label}`);
    } else {
      fail(`R8.3-1 按钮状态异常：disabled=${disabled} text=「${label}」`);
    }
  }

  // ── R8.3-2 取消 → 什么都不写 ────────────────────────────────────────
  {
    await resetPosts();
    await click('#syncUsableBtn');
    await waitFor(cdp, `!!document.querySelector('[role="alertdialog"], [role="dialog"]')`, 4000, '同步确认框出现');
    const msg = await dialogText();
    if (/将把 2 个「体检可用」的模型写入 dsh/.test(msg) && /替换当前勾选/.test(msg) && /自动备份/.test(msg)) {
      pass('R8.3-2 确认框写清「替换勾选 + 自动备份」');
    } else {
      fail(`R8.3-2 确认文案异常：「${msg}」`);
    }
    await clickDialog('cancel');
    await waitFor(cdp, `!document.querySelector('[role="alertdialog"], [role="dialog"]')`, 3000, '取消关闭确认框');
    await sleep(150);
    const posts = await regPosts();
    if (posts.length === 0) pass('R8.3-2 取消 → 什么都没写（零 /api/register 请求）');
    else fail(`R8.3-2 取消后仍写盘 ${posts.length} 次`);
  }

  // ── R8.3-1 接受 → 写入的正好是 S ────────────────────────────────────
  {
    await resetPosts();
    await click('#syncUsableBtn');
    await waitFor(cdp, `!!document.querySelector('[role="alertdialog"], [role="dialog"]')`, 4000, '同步确认框出现');
    await clickDialog('ok');
    await waitFor(cdp, `!document.querySelector('[role="alertdialog"], [role="dialog"]')`, 3000, '确认关闭');
    await waitFor(cdp, `window.__posts.some((p) => p.path === '/api/register')`, 4000, '写入 dsh 请求发出');
    const posts = await regPosts();
    const ids = posts.length ? posts[0].models.map((m) => m.id).sort() : [];
    if (JSON.stringify(ids) === JSON.stringify(['alpha', 'gamma'])) {
      pass(`R8.3-1 写入的正是 S（${ids.join('、')}），ghost 被排除`);
    } else {
      fail(`R8.3-1 写入集合不对：${JSON.stringify(ids)}`);
    }
  }

  // ── R8.1-1 生效时机提示（cordis.patch.yml → 立即生效）───────────────
  {
    await waitFor(cdp, `(document.querySelector('#regMsg')?.textContent || '').includes('立即生效')`, 4000, '立即生效提示');
    const msg = await txt('#regMsg');
    if (/已写入 2 个模型/.test(msg) && /已写入 cordis\.patch\.yml，立即生效/.test(msg)) {
      pass(`R8.1-1 routeSource=cordis.patch.yml → 提示「立即生效」：${msg}`);
    } else {
      fail(`R8.1-1 生效时机提示异常：「${msg}」`);
    }
  }

  // ── R8.1-1 另一条路径：下次启动导入 ─────────────────────────────────
  {
    await q(cdp, `(window.__FIX.routeSource = 'settings.yaml', true)`);
    await refreshAll();
    await resetPosts();
    await click('#saveRegBtn');
    await sleep(200);
    if (await dialogOpen()) {
      await clickDialog('ok');
      await waitFor(cdp, `!document.querySelector('[role="alertdialog"], [role="dialog"]')`, 3000, '确认关闭');
    }
    await waitFor(cdp, `(document.querySelector('#regMsg')?.textContent || '').includes('下次启动')`, 4000, '下次启动导入提示');
    const msg = await txt('#regMsg');
    if (/DSH Desktop 0\.2\.0 会在下次启动时把 settings\.yaml 导入 patch 层/.test(msg)) {
      pass(`R8.1-1 非 patch 路径提示「下次启动导入」：${msg.slice(0, 70)}…`);
    } else {
      fail(`R8.1-1 提示异常：「${msg}」`);
    }
  }

  // ── R8.3-1 S 为空 → 禁用 + tooltip ──────────────────────────────────
  {
    // 当前 React 版不再暴露全局 probeResults；用模型面板的「清除体检」按钮清空体检结论
    const cleared = await click('#probeClearBtn');
    if (!cleared) fail('无法清空体检结果：找不到 #probeClearBtn');
    await sleep(350);
    const disabled = await q(cdp, `document.querySelector('#syncUsableBtn').disabled`);
    const title = await q(cdp, `document.querySelector('#syncUsableBtn').title`);
    if (disabled && /先做一次体检/.test(title)) pass('R8.3-1 S 为空 → 按钮禁用 + tooltip「先做一次体检」');
    else fail(`R8.3-1 空集合状态异常：disabled=${disabled} title=「${title}」`);

    await resetPosts();
    await click('#syncUsableBtn');
    await sleep(300);
    const posts = await regPosts();
    if (posts.length === 0) pass('R8.3-1 S 为空时点击不会写盘');
    else fail('R8.3-1 空集合却发起了写入');
  }
  }
} catch (err) {
  fail(`异常中断：${err.message}`);
} finally {
  cleanup();
}

console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
