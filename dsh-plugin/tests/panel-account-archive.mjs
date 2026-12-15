/**
 * 面板「账号」页：已归档账号（不在登录目录、但桥存档里还有）必须展示并可一键恢复。
 *
 * 背景：客户端换号会原地覆盖/删掉登录 .info，旧账号只剩桥的存档里有。
 * 这里钉住：归档行渲染（标签/名称）、不带 data-account（不参与拖拽排序）、
 * 点「恢复」发出 POST /workbuddy/console-api/account/restore 且 body 带 key+file。
 */
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStaticServer, openPage, waitFor, sleep } from '../../tools/dev/ui-harness.mjs';
import { FIXTURES, buildRoutes, ensureVendor, harnessHtml } from './_panel-fixtures.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, '..');

async function freePort() {
  const srv = createServer();
  await new Promise((res, rej) => { srv.once('error', rej); srv.listen(0, '127.0.0.1', res); });
  const p = srv.address().port;
  await new Promise((r) => srv.close(r));
  return p;
}

const { react, reactDom } = await ensureVendor();
const clientSource = readFileSync(join(PLUGIN, 'lib', 'client.js'), 'utf8');
const routes = buildRoutes(FIXTURES);
const staticPort = await freePort();
const apiPort = await freePort();
const staticServer = await startStaticServer(staticPort);
const extra = createServer((req, res) => {
  const path = new URL(req.url, `http://127.0.0.1:${apiPort}`).pathname;
  if (path === '/harness.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(harnessHtml(routes)); }
  if (path === '/client.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(clientSource); }
  if (path === '/vendor/react.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(react); }
  if (path === '/vendor/react-dom.js') { res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8' }); return res.end(reactDom); }
  res.writeHead(404); return res.end('nf');
});
await new Promise((r) => extra.listen(apiPort, '127.0.0.1', r));

const page = await openPage(`http://127.0.0.1:${apiPort}/harness.html`, {}, {
  width: 1200, height: 1000, injectStub: false, cdpPort: await freePort(),
});

const problems = [];
try {
  await waitFor(page.cdp, 'window.__harness && window.__harness.rendered === true', 15000, '挂载');
  await sleep(500);
  await page.cdp.evaluate(`(() => {
    const root = document.getElementById('root');
    root.innerHTML = '';
    const frame = document.getElementById('frame');
    frame.style.width = '1000px'; frame.style.maxWidth = '1000px'; frame.style.padding = '0';
    const host = document.createElement('div');
    host.id = 'panel-host'; host.style.height = '2000px';
    root.appendChild(host);
    window.__panelRoot = ReactDOM.createRoot(host);
    window.__panelRoot.render(React.createElement(window.__module.WorkBuddyPanel));
  })()`);
  await waitFor(page.cdp, "document.querySelector('.wb-tabs') !== null", 15000, '面板');
  await sleep(1200);
  await page.cdp.evaluate(`(() => {
    const b = [...document.querySelectorAll('.wb-tab')].find((x) => /账号/.test(x.textContent || ''));
    if (b) b.click();
  })()`);
  await sleep(1500);
  await waitFor(page.cdp, "document.querySelectorAll('.wb-account-archived').length >= 2", 10000, '已归档账号行');

  const info = JSON.parse(await page.cdp.evaluate(`JSON.stringify((() => {
    const rows = [...document.querySelectorAll('.wb-account-archived')];
    return {
      count: rows.length,
      texts: rows.map((r) => (r.textContent || '').replace(/\\s+/g, ' ').trim()),
      hasDataAccount: rows.some((r) => r.hasAttribute('data-account')),
      dragRows: document.querySelectorAll('.wb-account[data-account]').length,
    };
  })())`));
  console.log('归档行：', JSON.stringify(info));

  if (info.count < 2) problems.push(`应有 2 行已归档账号，实际 ${info.count}`);
  if (info.hasDataAccount) problems.push('归档行不能带 data-account（否则被拖拽/排序逻辑当成实时账号）');
  const joined = info.texts.join(' | ');
  if (!/Archived One/.test(joined)) problems.push('归档行缺少昵称 Archived One');
  if (!/Raw Backup/.test(joined)) problems.push('归档行缺少昵称 Raw Backup');
  if (!/已归档/.test(joined)) problems.push('归档行缺少「已归档」标签');
  if (!/已过期/.test(joined)) problems.push('过期归档行缺少「已过期」标签');
  if (!/未验证/.test(joined)) problems.push('降级归档行缺少「未验证」标签');

  // 点第一行的「恢复」
  await page.cdp.evaluate(`(() => {
    const row = document.querySelector('.wb-account-archived');
    const btn = row && [...row.querySelectorAll('.wb-btn')].find((b) => /恢复/.test(b.textContent || ''));
    if (btn) btn.click();
  })()`);
  await sleep(800);
  const reqs = JSON.parse(await page.cdp.evaluate('JSON.stringify(window.__reqs || [])'));
  const restoreReq = reqs.find((r) => r.path === '/workbuddy/console-api/account/restore' && r.method === 'POST');
  if (!restoreReq) {
    problems.push(`点击恢复后没有发出 /account/restore 请求：${JSON.stringify(reqs.slice(-6))}`);
  } else {
    if (restoreReq.body?.key !== 'uid-fixture-0003') problems.push(`restore body.key 不对：${JSON.stringify(restoreReq.body)}`);
    if (restoreReq.body?.file !== 'abcd1234abcd1234.info') problems.push(`restore body.file 不对：${JSON.stringify(restoreReq.body)}`);
  }
  const dialogs = JSON.parse(await page.cdp.evaluate('JSON.stringify(window.__dialogs || [])'));
  if (!dialogs.some((d) => /Archived One/.test(d))) problems.push('恢复前应有确认弹窗并点名账号');
  const errs = JSON.parse(await page.cdp.evaluate('JSON.stringify(window.__errors || [])'));
  if (errs.length) problems.push(`页面报错：${errs.join(' | ')}`);
} catch (e) {
  problems.push(String(e?.message || e));
} finally {
  try { await page.close?.(); } catch { /* ignore */ }
  staticServer.close(); extra.close();
  if (problems.length) {
    console.error('\n✘ 问题：');
    for (const p of problems) console.error(' - ' + p);
    process.exit(1);
  }
  console.log('\n✔ 已归档账号展示 + 一键恢复请求均正常');
  process.exit(0);
}
