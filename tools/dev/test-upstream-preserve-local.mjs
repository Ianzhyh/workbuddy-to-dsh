/**
 * 回归：桥本地有未提交改动 / 本地分叉提交时，更新入口必须给出「保留本地修改并更新」，
 * 用户确认后才以 `preserveLocal: true` 发起更新；干净快进路径仍发送 `preserveLocal: false`。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { baseRoutes } from './fixtures.mjs';

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const sha = 'b'.repeat(40);
const commits = [
  { sha, date: '2026-12-20T10:00:00.000Z', message: 'feat: upstream change', url: `https://github.com/Ianzhyh/workbuddy-to-dsh/commit/${sha}` },
];
const previewCommits = [{ short: sha.slice(0, 7), date: '2026-12-20', subject: 'feat: upstream change' }];

function routesFor(preview) {
  return {
    ...baseRoutes(),
    '/api/upstream-commits': {
      body: {
        ok: true, hasUpdate: true, checkedAt: '2026-12-20T12:00:00.000Z', error: null,
        commit: commits[0], commits, commitsTruncated: false, disclaimer: '仅反映仓库变化。',
        autoUpdate: { supported: true, reason: '' },
      },
    },
    '/api/upstream-commits/preview': { body: preview },
    '/api/upstream-commits/ack': { body: { ok: true } },
    '/api/upstream-commits/update': {
      body: { ok: true, started: true, job: { id: 'j1', state: 'running', stage: 'done', progress: 100 } },
    },
    '/api/upstream-commits/update/status': {
      body: { ok: true, job: { id: 'j1', state: 'done', stage: 'done', progress: 100, upToDate: true, to: sha }, history: [] },
    },
  };
}

/** 点掉 React 确认框（最后一个按钮 = 确认）。 */
const clickConfirmOk = (cdp) => q(cdp, `
  (() => {
    const dlg = document.querySelector('[role="alertdialog"]');
    if (!dlg) return false;
    const btns = dlg.querySelectorAll('button');
    if (!btns.length) return false;
    btns[btns.length - 1].click();
    return true;
  })()
`);

const updatePosts = (cdp) => q(cdp, `window.__posts.filter((p) => p.path === '/api/upstream-commits/update').map((p) => p.body)`);

const server = await startStaticServer(0);
const port = server.address().port;
const cleanup = () => { try { server.close(); } catch { /* ignore */ } };
process.on('exit', cleanup);

try {
  // ── 1. 弹窗：有未提交改动 → 文案与按钮变成「保留本地修改并更新」，确认后发送 preserveLocal:true
  {
    const p = await openPage(`http://127.0.0.1:${port}/`, routesFor({
      ok: true, upToDate: false, dirty: true, canFastForward: true, commits: previewCommits, shortstat: '1 file changed',
    }), { skipShapeCheck: true });
    try {
      await waitFor(p.cdp, `!!document.querySelector('#wb-upstream-update-btn')`, 9000, '更新弹窗出现');
      await waitFor(p.cdp, `(document.querySelector('#wb-upstream-update-btn')?.textContent || '').includes('保留本地修改并更新')`, 5000, '按钮切换为保留本地修改并更新');
      const label = await q(p.cdp, `document.querySelector('#wb-upstream-update-btn').textContent.trim()`);
      pass(`有未提交改动时按钮文案：${label}`);
      const dir = await q(p.cdp, `(() => { const d = document.getElementById('wb-upstream-title')?.closest('[role="dialog"]'); return d ? d.innerText : ''; })()`);
      if (/未提交改动/.test(dir) && /暂存/.test(dir)) pass('弹窗说明写清会先暂存未提交改动');
      else fail(`弹窗缺少未提交改动说明：${dir.slice(0, 160)}`);

      await q(p.cdp, `document.querySelector('#wb-upstream-update-btn').click(), true`);
      await waitFor(p.cdp, `!!document.querySelector('[role="alertdialog"]')`, 5000, '确认框出现');
      const dialogText = await q(p.cdp, `document.querySelector('[role="alertdialog"]').innerText`);
      if (/暂存/.test(dialogText) && /合并/.test(dialogText) && /冲突/.test(dialogText)) pass('确认框说明暂存/合并与冲突自动恢复');
      else fail(`确认框说明不完整：${dialogText.slice(0, 200)}`);

      const before = await updatePosts(p.cdp);
      if (before.length === 0) pass('确认前没有发出更新请求');
      else fail(`确认前就发出了更新请求：${JSON.stringify(before)}`);

      await clickConfirmOk(p.cdp);
      await waitFor(p.cdp, `window.__posts.some((p) => p.path === '/api/upstream-commits/update')`, 5000, '确认后发出更新请求');
      const posts = await updatePosts(p.cdp);
      if (posts.length === 1 && posts[0]?.preserveLocal === true) pass('确认后发送 preserveLocal:true');
      else fail(`更新请求 body 不对：${JSON.stringify(posts)}`);
    } finally {
      try { await p.close(); } catch { /* ignore */ }
    }
  }

  // ── 2. 弹窗：本地分叉（不能快进）→ 同样提供保留更新
  {
    const p = await openPage(`http://127.0.0.1:${port}/`, routesFor({
      ok: true, upToDate: false, dirty: false, canFastForward: false, commits: previewCommits, shortstat: '',
    }), { skipShapeCheck: true });
    try {
      await waitFor(p.cdp, `!!document.querySelector('#wb-upstream-update-btn')`, 9000, '更新弹窗出现');
      await waitFor(p.cdp, `(document.querySelector('#wb-upstream-update-btn')?.textContent || '').includes('保留本地修改并更新')`, 5000, '分叉时按钮切换为保留本地修改并更新');
      const dir = await q(p.cdp, `(() => { const d = document.getElementById('wb-upstream-title')?.closest('[role="dialog"]'); return d ? d.innerText : ''; })()`);
      if (/分叉/.test(dir) && /合并/.test(dir) && /保留本地提交/.test(dir)) pass('分叉说明写清会合并上游并保留本地提交');
      else fail(`分叉说明不完整：${dir.slice(0, 160)}`);
    } finally {
      try { await p.close(); } catch { /* ignore */ }
    }
  }

  // ── 3. 弹窗：干净快进 → 仍是一键更新，直接发送 preserveLocal:false（无确认框）
  {
    const p = await openPage(`http://127.0.0.1:${port}/`, routesFor({
      ok: true, upToDate: false, dirty: false, canFastForward: true, commits: previewCommits, shortstat: '1 file changed',
    }), { skipShapeCheck: true });
    try {
      await waitFor(p.cdp, `!!document.querySelector('#wb-upstream-update-btn')`, 9000, '更新弹窗出现');
      await sleep(1500); // 等预览返回
      const label = await q(p.cdp, `document.querySelector('#wb-upstream-update-btn').textContent.trim()`);
      if (label.includes('一键更新')) pass(`干净快进时仍显示：${label}`);
      else fail(`干净快进时按钮文案异常：${label}`);
      await q(p.cdp, `document.querySelector('#wb-upstream-update-btn').click(), true`);
      await waitFor(p.cdp, `window.__posts.some((p) => p.path === '/api/upstream-commits/update')`, 5000, '发出更新请求');
      const dialogShown = await q(p.cdp, `!!document.querySelector('[role="alertdialog"]')`);
      if (!dialogShown) pass('干净快进不需要额外确认框');
      else fail('干净快进却弹出了保留确认框');
      const posts = await updatePosts(p.cdp);
      if (posts.length === 1 && posts[0]?.preserveLocal === false) pass('干净快进发送 preserveLocal:false');
      else fail(`更新请求 body 不对：${JSON.stringify(posts)}`);
    } finally {
      try { await p.close(); } catch { /* ignore */ }
    }
  }

  // ── 4. 设置页：有未提交改动 → 同一按钮切换为保留更新，确认后发送 preserveLocal:true
  {
    const p = await openPage(`http://127.0.0.1:${port}/`, routesFor({
      ok: true, upToDate: false, dirty: true, canFastForward: false, commits: previewCommits, shortstat: '',
    }), { skipShapeCheck: true });
    try {
      await waitFor(p.cdp, `!!document.querySelector('[data-tab="settings"]')`, 9000, '设置页签');
      await q(p.cdp, `document.querySelector('[data-tab="settings"]').click(), true`);
      await waitFor(p.cdp, `!!document.querySelector('#settingsUpdateNowBtn')`, 6000, '设置页更新按钮');
      await waitFor(p.cdp, `(document.querySelector('#settingsUpdateNowBtn')?.textContent || '').includes('保留本地修改并更新')`, 6000, '设置页按钮切换为保留本地修改并更新');
      await q(p.cdp, `document.querySelector('#settingsUpdateNowBtn').click(), true`);
      await waitFor(p.cdp, `!!document.querySelector('[role="alertdialog"]')`, 5000, '确认框出现');
      await clickConfirmOk(p.cdp);
      await waitFor(p.cdp, `window.__posts.some((p) => p.path === '/api/upstream-commits/update')`, 5000, '确认后发出更新请求');
      const posts = await updatePosts(p.cdp);
      if (posts.length === 1 && posts[0]?.preserveLocal === true) pass('设置页确认后发送 preserveLocal:true');
      else fail(`设置页更新请求 body 不对：${JSON.stringify(posts)}`);
    } finally {
      try { await p.close(); } catch { /* ignore */ }
    }
  }
} finally {
  cleanup();
  if (failures) process.exitCode = 1;
}
console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
