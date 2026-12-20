/**
 * 回归：桥/控制台返回 `{ error: { message, type, code } }` 时页面不能整页白屏。
 *
 * 真实触发：本地令牌不匹配时 `/api/checkin/accounts`、`/api/checkin?refresh=1`
 * 透传桥的 401 JSON；前端旧实现把 error 当字符串存进状态，CheckinPanel 直接
 * `{checkinAccounts.error}` 渲染，React 抛 #31（Objects are not valid as a React child）
 * 导致 #root 清空、正文为空。
 */
import { startStaticServer, openPage, waitFor, q } from './ui-harness.mjs';
import { baseRoutes } from './fixtures.mjs';

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const ERR_OBJ = {
  message: 'workbuddy-bridge: bad or missing token（测试桩）',
  type: 'invalid_api_key',
  code: 'invalid_api_key',
};
const routes = {
  ...baseRoutes(),
  '/api/checkin/accounts': {
    status: 401,
    body: { ok: false, error: ERR_OBJ, accounts: [] },
  },
  '/api/checkin': {
    status: 401,
    body: { ok: false, error: ERR_OBJ, status: null, checkin: { auto: true, lastAt: null, lastResult: null, lastError: null, lastSource: null } },
  },
};

const server = await startStaticServer(0);
const port = server.address().port;
const { cdp, close } = await openPage(`http://127.0.0.1:${port}/`, routes, {
  skipShapeCheck: true,
  inject: 'window.__pageErrors = []; window.addEventListener("error", (e) => window.__pageErrors.push(String(e.message || e.error || "")));',
});
const cleanup = () => { try { close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

try {
  await waitFor(cdp, `document.querySelector('#acctCheckinBox') && document.querySelector('#acctCheckinBox').textContent.includes('bad or missing token')`, 8000, '错误信息渲染到签到面板');
  const bodyText = await q(cdp, 'document.body.innerText.trim()');
  const rootChildren = await q(cdp, `document.querySelector('#root').childElementCount`);
  const errors = await q(cdp, 'window.__pageErrors || []');
  if (bodyText.length > 50 && rootChildren > 0) pass(`控制台正文正常渲染（${bodyText.length} 字符，root 子节点 ${rootChildren}）`);
  else fail(`控制台仍白屏：bodyTextLen=${bodyText.length} rootChildren=${rootChildren}`);
  if (!errors.some((e) => /Minified React error #31/.test(e))) pass('未出现 React #31 对象子节点崩溃');
  else fail(`仍触发 React #31：${errors.join(' | ').slice(0, 200)}`);
  const acctBox = await q(cdp, `document.querySelector('#acctCheckinBox').textContent`);
  if (/bad or missing token/.test(acctBox || '')) pass('对象错误被转成可读字符串显示在签到面板');
  else fail(`签到面板未显示错误文本：${String(acctBox).slice(0, 120)}`);
} finally {
  cleanup();
  if (failures) process.exitCode = 1;
}
