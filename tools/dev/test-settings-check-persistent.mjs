/**
 * 回归：设置页「立即检查」的成功/失败结果必须在页面上持久保留，不能只靠 3.2 秒就消失的 toast。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { baseRoutes } from './fixtures.mjs';

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const sha = 'a'.repeat(40);
const routes = {
  ...baseRoutes(),
  '/api/upstream-commits': {
    body: {
      ok: true, hasUpdate: false, checkedAt: '2026-12-20T12:00:00.000Z',
      error: null, commit: { sha, date: '2026-12-20T11:00:00.000Z', message: 'chore: fixture', url: `https://github.com/Ianzhyh/workbuddy-to-dsh/commit/${sha}` },
      commits: [], commitsTruncated: false, disclaimer: '仅反映仓库变化。',
    },
  },
  '/api/upstream-commits/check': {
    body: {
      ok: true, hasUpdate: false, checkedAt: '2026-12-20T12:34:56.000Z',
      error: null, commit: { sha, date: '2026-12-20T11:00:00.000Z', message: 'chore: fixture', url: `https://github.com/Ianzhyh/workbuddy-to-dsh/commit/${sha}` },
      commits: [], commitsTruncated: false, disclaimer: '仅反映仓库变化。',
    },
  },
};

const server = await startStaticServer(0);
const port = server.address().port;
const page = await openPage(`http://127.0.0.1:${port}/`, routes, {
  skipShapeCheck: true,
  inject: 'window.__pageErrors=[]; window.addEventListener("error",(e)=>window.__pageErrors.push(String(e.message||e.error||"")));',
});
const { cdp, close } = page;
const cleanup = () => { try { close(); } catch { /* ignore */ } try { server.close(); } catch { /* ignore */ } };
process.on('exit', cleanup);
try {
  await waitFor(cdp, `!!document.querySelector('[data-tab="settings"]')`, 12000, '设置页签出现');
  await q(cdp, `(() => { document.querySelector('[data-tab="settings"]').click(); return true; })()`);
  await waitFor(cdp, `!!document.querySelector('#settingsCheckUpdateBtn')`, 10000, '立即检查按钮出现');
  await q(cdp, `(() => { document.querySelector('#settingsCheckUpdateBtn').click(); return true; })()`);
  await waitFor(cdp, `(() => { const n = document.querySelector('#settingsUpdateNote'); return !!(n && /已是最新|检查完成/.test(n.textContent || '')); })()`, 8000, '检查结果显示在持久提示区');
  await sleep(3800); // 超过 FloatingToast 的 3.2 秒自动消失时间
  const note = await q(cdp, `(() => { const n = document.querySelector('#settingsUpdateNote'); return n ? n.textContent.trim() : ''; })()`);
  if (/已是最新|检查完成/.test(note)) pass(`3.8 秒后检查结果仍在页面保留：${note.slice(0, 60)}`);
  else fail(`检查结果 3.2 秒后消失了：${note}`);
  const errors = await q(cdp, 'window.__pageErrors || []');
  if (!errors.length) pass('页面无未捕获错误');
  else fail(`页面报错：${errors.join(' | ').slice(0, 200)}`);
} finally {
  cleanup();
  if (failures) process.exitCode = 1;
}
