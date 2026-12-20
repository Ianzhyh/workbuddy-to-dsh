/**
 * 回归：上游更新弹窗/设置页必须显示「差几个提交」并列出提交（超过上限截断），
 * 本地已包含上游提交时不能再说「发现 N 个新提交」。
 */
import { startStaticServer, openPage, waitFor, q } from './ui-harness.mjs';
import { baseRoutes } from './fixtures.mjs';

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const commits = Array.from({ length: 12 }, (_, i) => {
  const sha = String(i + 1).padStart(40, 'a');
  return {
    sha,
    date: `2026-12-${String(20 - i).padStart(2, '0')}T10:00:00.000Z`,
    message: `feat: upstream change #${i + 1}`,
    url: `https://github.com/Ianzhyh/workbuddy-to-dsh/commit/${sha}`,
  };
});
const previewCommits = commits.map((c) => ({ short: c.sha.slice(0, 7), date: c.date.slice(0, 10), subject: c.message }));

function routesFor(hasUpdate, preview) {
  return {
    ...baseRoutes(),
    '/api/upstream-commits': {
      body: {
        ok: true, hasUpdate, checkedAt: '2026-12-20T12:00:00.000Z', error: null,
        commit: hasUpdate ? commits[0] : { ...commits[0], message: 'latest' },
        commits: hasUpdate ? commits : [], commitsTruncated: false,
        disclaimer: '仅反映仓库变化。',
      },
    },
    '/api/upstream-commits/preview': { body: preview },
    '/api/upstream-commits/ack': { body: { ok: true } },
  };
}

const server = await startStaticServer(0);
const port = server.address().port;
const cleanup = () => { try { server.close(); } catch { /* ignore */ } };
process.on('exit', cleanup);
try {
  // ── ① 12 个新提交：显示数量、列出 10 个、提示还有 2 个
  const p1 = await openPage(`http://127.0.0.1:${port}/`, routesFor(true, {
    ok: true, upToDate: false, canFastForward: false, commits: previewCommits, shortstat: '',
  }), { skipShapeCheck: true, inject: 'window.__pageErrors=[];window.addEventListener("error",e=>window.__pageErrors.push(String(e.message||e.error||"")));' });
  try {
    await waitFor(p1.cdp, `!!document.querySelector('#wb-upstream-title')`, 9000, '更新弹窗出现');
    await waitFor(p1.cdp, `(document.querySelector('#wb-upstream-title')?.textContent || '').includes('12')`, 5000, '弹窗标题显示 12 个提交');
    const title = await q(p1.cdp, `document.querySelector('#wb-upstream-title').textContent`);
    if (title.includes('12')) pass(`弹窗标题显示总数：${title}`);
    else fail(`弹窗标题没有总数：${title}`);
    const rows = await q(p1.cdp, `document.querySelectorAll('[role="dialog"] [data-upstream-commit]').length`);
    const cards = await q(p1.cdp, `document.querySelectorAll('[role="dialog"] .wb-inset [data-upstream-commit]').length`);
    const overflow = await q(p1.cdp, `document.body.innerText`);
    if (Number(rows) === 10) pass(`列表展示了 10 条（上限截断，共 12 条）`);
    else fail(`应展示 10 条提交行，实际 ${rows}（cards=${cards}）`);
    if (/还有\s*2\s*个/.test(overflow)) pass('超出上限时提示还有 2 个未显示');
    else fail('未提示剩余 2 个提交未显示');
    const errors = await q(p1.cdp, 'window.__pageErrors || []');
    if (!errors.length) pass('弹窗页面无未捕获错误');
    else fail(`页面报错：${errors.join(' | ').slice(0, 200)}`);
  } finally {
    try { await p1.close(); } catch { /* ignore */ }
  }

  // ── ② 本地已包含上游：不再显示「发现 N 个新提交」，显示已包含
  const p2 = await openPage(`http://127.0.0.1:${port}/`, routesFor(true, {
    ok: true, upToDate: true, canFastForward: true, commits: [], shortstat: '',
  }), { skipShapeCheck: true });
  try {
    await waitFor(p2.cdp, `!!document.querySelector('#wb-upstream-title')`, 9000, '更新弹窗出现');
    await waitFor(p2.cdp, `document.body.innerText.includes('本地已包含上游最新提交')`, 6000, '显示本地已包含提示');
    const body = await q(p2.cdp, 'document.body.innerText');
    if (body.includes('本地已包含上游最新提交')) pass('本地已包含上游时不再误报有新提交');
    else fail('没有显示本地已包含提示');
  } finally {
    try { await p2.close(); } catch { /* ignore */ }
  }

  // ── ③ 设置页显示完整差额（12 个）与列表截断
  const p3 = await openPage(`http://127.0.0.1:${port}/`, routesFor(true, {
    ok: true, upToDate: false, canFastForward: false, commits: previewCommits, shortstat: '',
  }), { skipShapeCheck: true });
  try {
    await waitFor(p3.cdp, `!!document.querySelector('[data-tab="settings"]')`, 9000, '设置页签');
    await q(p3.cdp, `(() => { document.querySelector('[data-tab="settings"]').click(); return true; })()`);
    await waitFor(p3.cdp, `!!document.querySelector('#sec-settings')`, 5000, '设置页');
    await waitFor(p3.cdp, `(document.querySelector('#sec-settings')?.innerText || '').includes('12')`, 5000, '设置页显示总差额 12');
    const text = await q(p3.cdp, `document.querySelector('#sec-settings').innerText`);
    if (/12\s*个/.test(text)) pass('设置页显示完整差额 12 个提交');
    else fail(`设置页未显示差额 12：${text.slice(0, 200)}`);
    if (/上游/.test(text)) pass('设置页明确标注与上游差异');
    else fail('设置页未标注上游差异');
  } finally {
    try { await p3.close(); } catch { /* ignore */ }
  }
} finally {
  cleanup();
  if (failures) process.exitCode = 1;
}
