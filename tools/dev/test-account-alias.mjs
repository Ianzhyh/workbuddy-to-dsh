/**
 * 账号自定义名字（别名）界面验收。
 *
 *   node tools/dev/test-account-alias.mjs
 *
 * 盯五件事，每件都能单独失败：
 *   1. **有名字就用名字**：卡片主标题 = 自定义名（alias > nickname > displayName > name，
 *      当前 React `AccountsPanel.titleOf` 与 dsh 插件同一规则），uin 落到副行；
 *      没名字的卡片主标题退回文件显示名（React 改版的当前规格，见
 *      `web/src/components/panels/AccountsPanel.tsx:159-164,808-823`，不再把 uin 当标题），
 *      有名字时副行仍给出 uin 与域名，名字不会吞掉账号身份；没名字时副行给域名与剩余时间、不重复标题。
 *   2. 点「改名」→ 弹窗 → 输入 → 保存：POST `/api/account/alias`，body 是
 *      `{file: <登录文件名>, alias}`。**file 必须是文件名**：服务端要拿它现读 uin
 *      当键，前端传 uin 的话，客户端换号（同名文件被原地覆盖）后名字会贴到另一个账号上。
 *   3. 取消（Esc / 点遮罩）→ **一个请求都不发**。
 *   4. **按钮顺序契约**：自绘弹窗的「取消」必须排在「保存」前面，最后一个按钮才是确定。
 *      顺序反了不会报错，只会让依赖「末按钮=确定」的自动化静默点错。
 *      当前 React `Dialog` 渲染为 `.wb-backdrop-in` / `[role="dialog"]`（不再有
 *      `.modal-scrim`，harness 的 `.modal-scrim` 自动接管观察不到它），所以这里直接
 *      断言 DOM 按钮顺序并分别点「取消」「保存」验证行为。
 *   5. 英文模式下弹窗里没有残留中文 —— 弹窗是运行时新建的节点，最容易漏翻。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { baseRoutes } from './fixtures.mjs';

const PORT = 8836;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const now = Date.now();
const A1 = {
  name: 'workbuddy-desktop.info', path: 'C:\\auth\\workbuddy-desktop.info',
  active: true, usable: true, account: '330000000001', domain: 'www.workbuddy.cn',
  encrypted: true, expiresAt: now + 30 * 86400000, remainingMs: 30 * 86400000,
  modifiedAt: now - 3600000, userId: 'uid-1', aliasKey: '330000000001', alias: '工作号',
};
const A2 = {
  name: 'workbuddy-desktop-ai.info', path: 'C:\\auth\\workbuddy-desktop-ai.info',
  active: false, usable: true, account: '450000000002', domain: 'www.workbuddy.ai',
  encrypted: true, expiresAt: now + 30 * 86400000, remainingMs: 30 * 86400000,
  modifiedAt: now - 7200000, userId: 'uid-2', aliasKey: '450000000002', alias: '',
};

const routes = {
  ...baseRoutes({ accounts: [A1, A2] }),
  // 写接口的响应（只有真的发出请求才会用到）
  '/api/account/alias': { body: { ok: true, key: '450000000002', alias: '个人号', accountAliases: {} } },
};

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, routes);
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

const cards = () => q(cdp, `Array.from(document.querySelectorAll('#accountList .wb-account[data-account]')).map((el) => ({
  title: (el.querySelector('[data-i18n-skip]')?.textContent || '').trim(),
  sub: (el.querySelector('div.mono')?.textContent || '').trim(),
  file: el.getAttribute('data-account'),
}))`);
const posts = (path) => q(cdp, `window.__reqs.filter((r) => r.path === ${JSON.stringify(path)})`);
const resetReqs = () => q(cdp, `(window.__reqs = [], true)`);
const clickSel = (sel) => q(cdp, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
const openRename = (nth) => q(cdp, `(() => {
  const row = document.querySelectorAll('#accountList .wb-account')[${nth - 1}];
  const btn = row && row.querySelector('button[aria-label="改名"], button[aria-label="Rename"]');
  if (!btn) return false;
  btn.click();
  return true;
})()`);
const dialogOpen = () => q(cdp, `!!document.querySelector('[role="dialog"]')`);
const dialogText = () => q(cdp, `(document.querySelector('[role="dialog"]')?.textContent || '')`);
const setInput = (sel, text) => q(cdp, `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return false;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  setter.call(el, ${JSON.stringify(text)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
const esc = () => q(cdp, `(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), true)`);
const closeByBackdrop = () => q(cdp, `(() => {
  const dlg = document.querySelector('[role="dialog"]');
  const scrim = dlg && dlg.parentElement;
  if (!scrim) return false;
  scrim.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  return true;
})()`);

try {
  await waitFor(cdp, `document.querySelectorAll('#accountList .wb-account[data-account]').length === 2`, 10000, '账号卡片渲染');
  await sleep(250);

  // ── 1. 显示：有名字用名字，没名字退回文件显示名（当前 React 规格）──
  {
    const list = await cards();
    if (list[0].title.startsWith('工作号')) pass('有名字的卡片：主标题用自定义名');
    else fail(`有名字的卡片主标题不对：「${list[0].title}」`);
    if (list[0].sub.includes('330000000001') && list[0].sub.includes('www.workbuddy.cn')) {
      pass('有名字的卡片：副行仍给出 uin 与域名（名字不吞掉身份信息）');
    } else fail(`副行缺 uin/域名：「${list[0].sub}」`);

    if (list[1].title.startsWith('workbuddy-desktop-ai.info')) pass('没名字的卡片：主标题退回文件显示名（当前规格）');
    else fail(`没名字的卡片主标题不对：「${list[1].title}」`);
    // AccountsPanel.tsx:808-823：没有昵称/别名时标题就是文件显示名，副行只放域名与剩余时间，不再重复标题
    if (list[1].sub.includes('www.workbuddy.ai') && !list[1].sub.includes(list[1].title)) {
      pass('没名字的卡片：副行给出域名/剩余时间且不重复主标题');
    } else fail(`没名字的卡片副行/标题异常：「${list[1].title}」/「${list[1].sub}」`);
    if (list[0].file === 'workbuddy-desktop.info' && list[1].file === 'workbuddy-desktop-ai.info') {
      pass('卡片带的是**登录文件名**（不是 uin；改名请求体在下一节逐字校验）');
    } else fail(`卡片上的文件标识不对：${list[0].file} / ${list[1].file}`);
  }

  // ── 2. 改名：弹窗 + 输入 + 请求体 ───────────────────────────────────
  {
    await resetReqs();
    if (!await openRename(2)) fail('点不到第 2 张卡片的「改名」按钮');
    await waitFor(cdp, `!!document.querySelector('[role="dialog"] input.wb-input')`, 5000, '改名弹窗出现');
    const text = await dialogText();
    if (/给这个账号起个名字/.test(text)) pass('弹窗写明用途');
    else fail(`弹窗文案不对：「${text}」`);
    if (/留空/.test(text)) pass('弹窗写明「留空 = 恢复默认显示」');
    else fail('弹窗没写清留空的效果');
    const pre = await q(cdp, `document.querySelector('[role="dialog"] input.wb-input').value`);
    if (pre === '') pass('没名字时输入框为空（不是 undefined）');
    else fail(`输入框预填异常：「${pre}」`);
    const ph = await q(cdp, `document.querySelector('[role="dialog"] input.wb-input').placeholder`);
    if (/工作号/.test(ph)) pass('输入框有示例占位符（提示能填什么）');
    else fail(`占位符异常：「${ph}」`);

    await setInput('[role="dialog"] input.wb-input', '个人号');
    await clickSel('[role="dialog"] button.wb-btn-primary');
    await sleep(400);
    const list = await posts('/api/account/alias');
    if (list.length === 1) pass('保存后恰好发出一条改名请求');
    else fail(`改名请求条数异常：${list.length}`);
    const body = list[0] && list[0].body;
    if (body && body.file === 'workbuddy-desktop-ai.info') {
      pass('请求体 file = 登录文件名（服务端据此现读 uin 当键）');
    } else fail(`请求体 file 不对：${JSON.stringify(body)}`);
    if (body && body.alias === '个人号') pass('请求体 alias = 输入的名字');
    else fail(`请求体 alias 不对：${JSON.stringify(body)}`);
    if (!await dialogOpen()) pass('保存后弹窗关闭');
    else fail('保存后弹窗没关');
  }

  // ── 3. 取消：一个请求都不发 ─────────────────────────────────────────
  {
    await resetReqs();
    await openRename(1);
    await waitFor(cdp, `!!document.querySelector('[role="dialog"] input.wb-input')`, 5000, '第二次弹窗出现');
    const pre = await q(cdp, `document.querySelector('[role="dialog"] input.wb-input').value`);
    if (pre === '工作号') pass('已有名字时输入框预填现有名字（可直接改）');
    else fail(`输入框预填现有名字失败：「${pre}」`);
    await esc();
    await waitFor(cdp, `!document.querySelector('[role="dialog"]')`, 3000, 'Esc 关闭弹窗');
    if (!await dialogOpen()) pass('Esc 关闭弹窗');
    else fail('Esc 没关掉弹窗');

    await openRename(1);
    await waitFor(cdp, `!!document.querySelector('[role="dialog"] input.wb-input')`, 5000, '第三次弹窗出现');
    await closeByBackdrop();
    await waitFor(cdp, `!document.querySelector('[role="dialog"]')`, 3000, '点遮罩关闭弹窗');
    await sleep(50);
    if (!await dialogOpen()) pass('点遮罩关闭弹窗');
    else fail('点遮罩没关掉弹窗');

    const list = await posts('/api/account/alias');
    if (list.length === 0) pass('两次取消都**没有**发出改名请求');
    else fail(`取消后仍发出了 ${list.length} 条改名请求`);
  }

  // ── 4. 按钮顺序契约（取消在前 / 保存最后）──────────────────────────
  {
    await resetReqs();
    await openRename(1);
    await waitFor(cdp, `!!document.querySelector('[role="dialog"]')`, 5000, '按钮顺序检查弹窗');
    const labels = await q(cdp, `Array.from(document.querySelectorAll('[role="dialog"] button')).map((b) => b.textContent.trim()).filter(Boolean)`);
    if (labels.join('|') === '取消|保存') pass('按钮顺序：取消在前、保存最后');
    else fail(`按钮顺序不对：${JSON.stringify(labels)}`);

    // 4a. 取消：不发请求、弹窗关闭
    const canceled = await q(cdp, `(() => {
      const b = [...document.querySelectorAll('[role="dialog"] button')].find((x) => x.textContent.trim() === '取消');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!canceled) fail('点不到「取消」按钮');
    await waitFor(cdp, `!document.querySelector('[role="dialog"]')`, 3000, '取消后弹窗关闭');
    if ((await posts('/api/account/alias')).length === 0) pass('点「取消」不发请求');
    else fail('点「取消」却发出了请求 —— 按钮顺序/语义可能被调换了');

    // 4b. 确定：点最后一个按钮必须真的保存
    await resetReqs();
    await openRename(1);
    await waitFor(cdp, `!!document.querySelector('[role="dialog"]')`, 5000, '保存检查弹窗');
    const saved = await q(cdp, `(() => {
      const b = [...document.querySelectorAll('[role="dialog"] button')].pop();
      if (!b) return false;
      b.click();
      return true;
    })()`);
    if (!saved) fail('点不到最后一个按钮');
    await sleep(400);
    const list = await posts('/api/account/alias');
    if (list.length === 1) pass('最后一个按钮是**保存**（b[last]），请求正常发出');
    else fail(`最后一个按钮没发出请求（${list.length} 条）—— 按钮顺序可能被调换了`);
    await waitFor(cdp, `!document.querySelector('[role="dialog"]')`, 3000, '保存后弹窗关闭');
  }

  // ── 5. 英文模式：弹窗与副行都不能有残留中文 ─────────────────────────
  {
    await q(cdp, `document.getElementById('langToggle').click()`);
    await waitFor(cdp, `document.documentElement.lang === 'en'`, 3000, '切到英文');
    await openRename(1);
    await waitFor(cdp, `!!document.querySelector('[role="dialog"] input.wb-input')`, 5000, '英文模式弹窗出现');
    const text = await dialogText();
    const cjk = text.match(/[\u4e00-\u9fff]/g);
    if (!cjk) pass('英文模式下弹窗无残留中文');
    else fail(`英文模式弹窗仍有中文：${[...new Set(cjk)].join('')} —— 「${text}」`);
    const btns = await q(cdp, `Array.from(document.querySelectorAll('[role="dialog"] button')).map((b) => b.textContent.trim()).filter(Boolean)`);
    if (btns.join('|') === 'Cancel|Save') pass('英文模式按钮文案 = Cancel / Save');
    else fail(`英文模式按钮文案不对：${JSON.stringify(btns)}`);
    const ph = await q(cdp, `document.querySelector('[role="dialog"] input.wb-input').placeholder`);
    if (ph && !/[\u4e00-\u9fff]/.test(ph)) pass('英文模式占位符已翻（属性通道也要扫）');
    else fail(`英文模式占位符仍有中文：「${ph}」`);

    await esc();
    await waitFor(cdp, `!document.querySelector('[role="dialog"]')`, 3000, '英文弹窗关闭');
    // 副行的剩余时间也要能翻（当前英文文案是 TTL，见 AccountsPanel 的 t('剩余','TTL')）
    const enSub = await q(cdp, `document.querySelector('#accountList .wb-account div.mono').textContent`);
    if (enSub.includes('TTL') && !/剩余/.test(enSub) && !/[\u4e00-\u9fff]/.test(enSub)) pass('英文模式副行「剩余」已翻（当前文案 TTL）');
    else fail(`英文模式副行没翻干净：「${enSub}」`);

    await q(cdp, `document.getElementById('langToggle').click()`); // 还原中文，避免影响后续截图
    await sleep(300);
  }
} catch (err) {
  fail(`异常中断：${err.message}`);
} finally {
  cleanup();
}

console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
