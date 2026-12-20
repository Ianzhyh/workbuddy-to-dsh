/**
 * 验收：「进行中请求」区块（卡死可见性，对应 ACTION-PLAN 2.3 / 报告 P1-8）。
 *
 *   node tools/dev/test-active-requests.mjs
 *
 * 打桩 /api/requests 喂已知数据（正常 + 超阈值各一条），断言：
 *   ① 进行中条目按 active[] 渲染（数量 / 模型 / 方式 / 时长）；
 *   ② 超过 activeAlertMs 的条目恰有一条标黄，且带「疑似卡死」提示；
 *   ③ 耗时秒级刷新（ticker 生效）。
 * 不碰真实桥、不消耗上游额度。
 *
 * ## 迁移到 React 版的依据
 *
 * 旧手写 DOM 给每条进行中请求挂了 `.reqactive` / `.hot` / `.runfor`。
 * 当前 `web/src/components/panels/RequestsPanel.tsx` 的进行中区块（第 231–261 行）
 * 用带 `wb-dot-pulse` 的 Radio 图标行 + 内联样式 `--warn-soft` 表达超阈值，
 * 时长用 `fmtRunMs`（`15.0s` / `6m 40s`）直接显示，不再有「已运行」前缀与 `.runfor`。
 * 这里按当前结构取行、按渲染色与「疑似卡死」文案判定标黄，验收意图不变。
 */
import { startStaticServer, openPage, waitFor, q, sleep, shapeStub } from './ui-harness.mjs';

const PORT = 8797;
const URL_ = `http://127.0.0.1:${PORT}/`;
let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const now = Date.now();
// 值不重要的接口全部用形状表生成合法桩（结构永远对得上，不手抄）；
// 只有 /api/requests 需要真实值 —— 在形状底上覆盖。
const ROUTES = {
  '/api/overview': { body: shapeStub('/api/overview') },
  '/api/models': { body: shapeStub('/api/models') },
  '/api/usage': { body: shapeStub('/api/usage') },
  '/api/accounts': { body: shapeStub('/api/accounts') },
  '/api/checkin': { body: shapeStub('/api/checkin') },
  '/api/diagnose': { body: shapeStub('/api/diagnose') },
  '/api/probe-results': { body: shapeStub('/api/probe-results') },
  '/api/bridge/log': { body: { lines: [] } },
  '/api/requests': {
    body: {
      ...shapeStub('/api/requests'),
      requests: [{
        t: now - 60_000, model: 'deepseek-v4.1-flash', stream: true, ms: 1200,
        ok: true, promptTokens: 10, completionTokens: 5, credit: 0.01, status: 200, code: 0, error: '',
      }],
      active: [
        { id: 'req_a', startedAt: now - 15_000, model: 'deepseek-v4.1-flash', stream: true, runningMs: 15_000 },
        { id: 'req_b', startedAt: now - 400_000, model: 'glm-5.3', stream: false, runningMs: 400_000 },
      ],
      activeAlertMs: 300_000,
    },
  },
};

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, ROUTES);
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

/**
 * 当前 React DOM 的进行中行：`#sec-requests` 里每行开头是带 `wb-dot-pulse`
 * 的 Radio 图标，行容器是最近的 `div.rounded-xl`。同时量出 `--warn-soft` 的
 * 实际渲染色作为标黄判据（不靠查 class 名）。
 */
const ACTIVE_ROWS = `(() => {
  const rows = [...document.querySelectorAll('#sec-requests .wb-dot-pulse')]
    .map((ico) => ico.closest('div.rounded-xl'))
    .filter(Boolean);
  const probe = document.createElement('div');
  probe.style.background = 'var(--warn-soft)';
  document.body.appendChild(probe);
  const warnBg = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return {
    warnBg,
    rows: rows.map((r) => ({
      text: r.innerText.replace(/\\s+/g, ' ').trim(),
      bg: getComputedStyle(r).backgroundColor,
      time: (r.children[1] ? r.children[1].textContent : '').trim(),
    })),
  };
})()`;

try {
  await waitFor(cdp, `(function(){
    const rows = [...document.querySelectorAll('#sec-requests .wb-dot-pulse')]
      .map((ico) => ico.closest('div.rounded-xl')).filter(Boolean);
    return rows.length === 2;
  })()`, 10000, '进行中条目渲染');
  pass('进行中条目按 active[] 渲染（2 条）');

  const snap = await q(cdp, ACTIVE_ROWS);
  const hotRows = snap.rows.filter((r) => r.text.includes('疑似卡死'));
  const warnRows = snap.rows.filter((r) => r.bg === snap.warnBg);
  if (hotRows.length === 1 && warnRows.length === 1 && warnRows[0] === hotRows[0]) {
    pass('超过 activeAlertMs 的条目恰有 1 条被标黄（--warn-soft）并带提示');
  } else {
    fail(`标黄条目应为 1，实测 hot=${hotRows.length} warnBg=${warnRows.length}`);
  }

  const firstText = snap.rows[0]?.text || '';
  if (firstText.includes('deepseek-v4.1-flash') && /(?:^|\s)\d+(?:\.\d+)?s(?:\s|$)/.test(firstText)) {
    pass('条目含模型名与进行时长');
  } else {
    fail('条目文本缺模型或时长：' + JSON.stringify(firstText));
  }

  const hotText = hotRows[0]?.text || '';
  if (hotText.includes('疑似卡死') && hotText.includes('超过 5 分钟')) {
    pass('标黄条目带「疑似卡死」及阈值提示');
  } else {
    fail('标黄条目缺提示文案：' + JSON.stringify(hotText));
  }

  // 秒级 ticker：等一个更新周期，时长文本必须变化（15.0s → 更大）
  const t1 = snap.rows[0]?.time || '';
  await sleep(1600);
  const t2 = (await q(cdp, ACTIVE_ROWS)).rows[0]?.time || '';
  if (t1 && t2 && t1 !== t2) pass(`进行时长秒级刷新（${t1} → ${t2}）`);
  else fail(`进行时长未刷新（${t1} → ${t2}）`);
} catch (err) {
  fail('异常：' + err.message);
}

console.log(failures ? `\n${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
