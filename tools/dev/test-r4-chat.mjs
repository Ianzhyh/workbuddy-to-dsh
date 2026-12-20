/**
 * R4 对话测试实用化 验收（Task 16–17）。
 *
 *   node tools/dev/test-r4-chat.mjs
 *
 * 覆盖：多轮上下文（msgs 计数）、输出分段、用量显示、停止只显示时间、
 * 阈值提示不裁剪、清空对话、复制回答。
 *
 * ## React 改版后的 DOM 与交互（迁移依据）
 *
 * 旧版是手写 DOM + 页面全局函数（`chatHistory` / `chatRounds` / `renderChat()`），
 * 旧选择器是 `#chatOut .turn.user / .turn.assistant / .turn-role / .chat-sendinfo`
 * 与 `[data-copy-turn]`。当前实现见 `web/src/components/panels/ChatPlaygroundPanel.tsx`
 * （状态在 `historyRef`/`rounds`，不再挂全局；消息列表在 628-708 行，发送逻辑 188-372）：
 *
 * - 每轮是 `#chatOut` 的直接子块：用户块 `:scope > div.flex.justify-end` +
 *   `.turn-body`，助手块 `:scope > div.flex.justify-start` + `.turn-body`；
 *   助手的用量/时间/停止结论是助手卡片最后一个子 div（`.text-[11.5px] mono`）。
 * - 发送规模/阈值提示在面板头部 `#chatClearBtn` 旁的 span，文案现为
 *   「本轮上下文 N 条 · 约 X 字符（建议清空对话）」。
 * - 复制回答是助手卡片里的 `CopyButton`（`aria-label` = `复制 回复`），不再有
 *   `data-copy-turn`。
 * - 阈值提示不再能直接改全局数组：这里改为**真的通过对话界面**把轮次发到阈值
 *   （20 条历史消息）再发一条，验证提示出现且请求体没有被裁剪。
 */
import { startStaticServer, openPage, waitFor, q, sleep } from './ui-harness.mjs';
import { accountsFixture, bridgeFixture, checkinFixture, consoleFixture, credentialsFixture, diagnoseFixture, dshFixture, quotaFixture, requestsFixture } from './fixtures.mjs';

const PORT = 8788;
const URL_ = `http://127.0.0.1:${PORT}/`;

let failures = 0;
const fail = (m) => { console.error('✗ ' + m); failures += 1; };
const pass = (m) => console.log('✓ ' + m);

const now = Date.now();
const CATALOG = ['alpha', 'beta'].map((id) => ({
  id, name: id.toUpperCase(), context_window: 128000, max_output_tokens: 8192, credits: 0.11,
}));

const sse = (obj) => `data: ${JSON.stringify(obj)}\n\n`;
const textChunk = (t) => sse({ choices: [{ index: 0, delta: { content: t } }] });
const usageChunk = (u) => sse({ choices: [{ index: 0, delta: {} }], usage: u });
const DONE = 'data: [DONE]\n\n';

const routes = {
  '/api/models': { body: { models: CATALOG } },
  '/api/overview': {
    body: {
      bridge: { ...bridgeFixture(), running: true, ok: true, host: '127.0.0.1', port: 8790, endpoint: 'http://127.0.0.1:8790/v1', pid: 1, startedAt: new Date(now - 1000).toISOString(), uptimeMs: 1000, catalogSize: 2, catalogAt: new Date(now - 60000).toISOString() },
      credentials: { ...credentialsFixture(), active: { account: 'a', userId: 'a', remainingMs: 40 * 86400000, expiresAt: now + 40 * 86400000 }, error: '' },
      quota: { ...quotaFixture(), total: 10, packages: [] },
      dsh: { ...dshFixture(), routeLive: true, hasBridgeKey: true, bundlesOk: true, bundles: [], registeredModels: ['alpha'] },
      console: { ...consoleFixture(), version: '1.0.0', node: 'v22' },
    },
  },
  '/api/probe-results': { body: { updatedAt: null, results: {}, lastRun: null } },
  '/api/diagnose': { body: diagnoseFixture({ items: [] }) },
  '/api/usage': { body: { usage: null } },
  '/api/requests': { body: requestsFixture({ requests: [] }) },
  '/api/accounts': { body: accountsFixture({ accounts: [] }) },
  '/api/checkin': { body: checkinFixture() },
  '/api/bridge/log': { body: { lines: [] } },
  '/api/chat': {
    type: 'text/event-stream',
    chunks: [
      { text: textChunk('第一轮回答') },
      { text: usageChunk({ prompt_tokens: 10, completion_tokens: 5, credit: 0.01 }) },
      { text: DONE },
    ],
  },
};

const INJECT = `(() => {
  window.__clip = null;
  try {
    if (!navigator.clipboard) Object.defineProperty(navigator, 'clipboard', { value: {}, configurable: true });
    navigator.clipboard.writeText = (t) => { window.__clip = t; return Promise.resolve(); };
  } catch (e) { /* 忽略 */ }
})();`;

const server = await startStaticServer(PORT);
const { cdp, close } = await openPage(URL_, routes, { inject: INJECT });
const cleanup = () => { try { cdp.close(); } catch { /* 忽略 */ } try { server.close(); } catch { /* 忽略 */ } };
process.on('exit', cleanup);

const txt = (sel) => q(cdp, `(document.querySelector(${JSON.stringify(sel)})||{}).textContent || ''`);
const chatPosts = () => q(cdp, `window.__posts.filter(p => p.path === '/api/chat').map(p => p.body)`);
/**
 * 当前 React 版的轮次太不再有 `.turn.user/.turn.assistant` class。
 * 以 `#chatOut` 的直接子块里同时装得下用户/助手气泡的 div 作为一轮。
 */
const ROUNDS_JS = `[...document.querySelectorAll('#chatOut > div')].filter((d) => d.querySelector(':scope > div.flex.justify-end') || d.querySelector(':scope > div.flex.justify-start'))`;
const turnCount = (role) => q(cdp, `(() => {
  const rounds = ${ROUNDS_JS};
  return rounds.filter((r) => r.querySelector(${JSON.stringify(role === 'user' ? ':scope > div.flex.justify-end .turn-body' : ':scope > div.flex.justify-start')})).length;
})()`);
const bodyOf = (role, i = 0) => q(cdp, `(() => {
  const rounds = ${ROUNDS_JS};
  const r = rounds[${i}];
  if (!r) return '';
  const body = r.querySelector(${JSON.stringify(role === 'user' ? ':scope > div.flex.justify-end .turn-body' : ':scope > div.flex.justify-start .turn-body')});
  return body ? body.textContent : '';
})()`);
const metaOf = (i = 0) => q(cdp, `(() => {
  const rounds = ${ROUNDS_JS};
  const r = rounds[${i}];
  if (!r) return '';
  const card = r.querySelector(':scope > div.flex.justify-start > div');
  return card && card.lastElementChild ? card.lastElementChild.textContent : '';
})()`);
const sendInfo = () => q(cdp, `(() => {
  const btn = document.getElementById('chatClearBtn');
  const span = btn && btn.parentElement ? btn.parentElement.querySelector('span') : null;
  return span ? span.textContent : '';
})()`);

const setNativeValue = (sel, value) => q(cdp, `(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return false;
  const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
  setter.call(el, ${JSON.stringify(value)});
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
})()`);

async function send(prompt) {
  const before = await q(cdp, `(${ROUNDS_JS}).length`);
  await q(cdp, `(() => {
    const el = document.querySelector('#promptInput');
    el.value = ${JSON.stringify(prompt)};
    document.querySelector('#sendBtn').click();
    return true;
  })()`);
  await waitFor(cdp, `(() => !document.querySelector('#sendBtn').disabled && (${ROUNDS_JS}).length > ${before})()`, 10000, '发送结束');
  await sleep(150);
}

try {
  await waitFor(cdp, `!!document.querySelector('#modelSel') && document.querySelector('#modelSel').options.length > 0`, 10000, '模型下拉就绪');
  await waitFor(cdp, `document.querySelector('#modelSel').value !== ''`, 5000, '默认模型已选中').catch(() => {});
  await sleep(200);
  const model = await q(cdp, `document.querySelector('#modelSel').value`);
  if (!model) { fail('模型下拉没有选中项，后续断言无法进行'); throw new Error('无选中模型'); }

  // ── R4.1-1 多轮上下文 ───────────────────────────────────────────────
  {
    await send('第一轮问题');
    if (await turnCount('user') === 1 && await turnCount('assistant') === 1) pass('R4.1-2 输出区按轮次分段（1 用户 + 1 助手）');
    else fail(`R4.1-2 轮次分段异常：user=${await turnCount('user')} assistant=${await turnCount('assistant')}`);
    if (/第一轮回答/.test(await bodyOf('assistant'))) pass('R4.1-1 助手回答正确渲染');
    else fail(`R4.1-1 助手内容异常：「${await bodyOf('assistant')}」`);

    await send('第二轮问题');
    const posts = await chatPosts();
    const last = posts[posts.length - 1];
    const roles = (last.messages || []).map((m) => m.role);
    if (last.messages && last.messages.length === 4) pass('R4.1-1 第二次请求带 4 条消息（system+user+assistant+user）');
    else fail(`R4.1-1 第二次请求消息数应为 4，实际 ${last.messages ? last.messages.length : 'n/a'}`);
    if (JSON.stringify(roles) === JSON.stringify(['system', 'user', 'assistant', 'user'])) {
      pass(`R4.1-1 角色顺序正确：${roles.join(' → ')}`);
    } else {
      fail(`R4.1-1 角色顺序异常：${JSON.stringify(roles)}`);
    }
    if (last.messages[1].content === '第一轮问题' && last.messages[2].content === '第一轮回答') {
      pass('R4.1-1 上一轮的问题与回答都进了上下文（回答能引用上一轮）');
    } else {
      fail('R4.1-1 上下文内容不对');
    }
  }

  // ── R4.1-2 面板头部显示上下文规模 ───────────────────────────────────
  {
    // 当前实现显示的是「本轮上下文 N 条」（system + 两轮 4 条 = 5 条），不是旧版
    // 「本轮发送 N 条消息」；仍验证规模会随历史更新。
    const info = await sendInfo();
    if (/本轮上下文 5 条 · 约 [\d,]+ 字符/.test(info)) pass(`R4.1-2 头部显示上下文规模：${info}`);
    else fail(`R4.1-2 头部文案异常：「${info}」`);
  }

  // ── R4.2-1 用量显示 ─────────────────────────────────────────────────
  {
    const meta = await metaOf(0);
    if (/输入 10 \/ 输出 5 tokens · 扣分 0\.01 · \d+\.\d+s/.test(meta)) {
      pass(`R4.2-1 显示「输入 x / 输出 y tokens · 扣分 z · Ns」：${meta}`);
    } else {
      fail(`R4.2-1 用量文案异常：「${meta}」`);
    }
  }

  // ── R4.2-1（续）未回报扣分 → —（上游未回报）────────────────────────
  {
    await q(cdp, `window.__setRoute('/api/chat', { type: 'text/event-stream', chunks: [
      { text: ${JSON.stringify(textChunk('没有扣分的回答'))} },
      { text: ${JSON.stringify(usageChunk({ prompt_tokens: 7, completion_tokens: 3 }))} },
      { text: ${JSON.stringify(DONE)} }
    ] })`);
    await send('第三轮问题');
    const meta = await metaOf(2);
    if (/扣分 —（上游未回报）/.test(meta)) pass(`R4.2-1 未回报扣分显示「—（上游未回报）」：${meta}`);
    else fail(`R4.2-1 未回报扣分文案异常：「${meta}」`);
  }

  // ── R4.2-2 / R4.1-1 停止但已有内容 ──────────────────────────────────
  {
    await q(cdp, `window.__setRoute('/api/chat', { type: 'text/event-stream', chunks: [
      { text: ${JSON.stringify(textChunk('部分内容'))} },
      { delay: 2500, text: ${JSON.stringify(DONE)} }
    ] })`);
    await q(cdp, `(() => {
      document.querySelector('#promptInput').value = '第四轮问题';
      document.querySelector('#sendBtn').click();
      return true;
    })()`);
    await waitFor(cdp, `!!document.querySelector('#chatStopBtn')`, 3000, '停止按钮出现').catch(() => {});
    await sleep(500); // 第一块已到、第二块还在等
    await q(cdp, `(document.querySelector('#chatStopBtn').click(), true)`);
    await waitFor(cdp, `!document.querySelector('#sendBtn').disabled`, 8000, '停止结束');
    await sleep(250);

    const meta = await metaOf(3);
    if (/已手动停止 · 用时 \d+\.\d+s/.test(meta)) pass(`R4.2-2 停止只显示已用时间：${meta}`);
    else fail(`R4.2-2 停止文案异常：「${meta}」`);
    if (!/tokens|扣分/.test(meta)) pass('R4.2-2 停止时**不猜** token / 扣分');
    else fail(`R4.2-2 停止时出现了猜测的数值：「${meta}」`);
    if (/部分内容/.test(await bodyOf('assistant', 3))) pass('R4.1-1 停止时已输出的内容保留');
    else fail(`R4.1-1 停止时内容丢失：「${await bodyOf('assistant', 3)}」`);

    // 「停止且已有内容」也要入历史（恢复成快的桩再发下一轮，避免再等 2.5s）
    await q(cdp, `window.__setRoute('/api/chat', { type: 'text/event-stream', chunks: [
      { text: ${JSON.stringify(textChunk('ok'))} },
      { text: ${JSON.stringify(DONE)} }
    ] })`);
    await send('第五轮问题');
    const posts = await chatPosts();
    const last = posts[posts.length - 1];
    if (last.messages.some((m) => m.role === 'assistant' && m.content === '部分内容')) {
      pass('R4.1-1 停止但已有内容 → 助手回复已入历史');
    } else {
      fail(`R4.1-1 停止后的部分内容未入历史：${JSON.stringify(last.messages.map((m) => m.role))}`);
    }
  }

  // ── R4.1-3 阈值提示且不裁剪 ─────────────────────────────────────────
  {
    await q(cdp, `window.__setRoute('/api/chat', { type: 'text/event-stream', chunks: [
      { text: ${JSON.stringify(textChunk('ok'))} },
      { text: ${JSON.stringify(DONE)} }
    ] })`);
    /*
     * 旧版直接改 `chatHistory = 20 条` 再 `renderChat()` 构造超阈值历史。
     * React 版历史是组件内 ref，没有全局入口；这里用真实多轮对话把历史推到阈值
     * （每轮 user+assistant 两条，达到 20 条时 `historyNearLimit` 为真）。
     */
    let warned = false;
    for (let n = 0; n < 12; n += 1) {
      await send(`上下文累积第 ${n + 1} 轮`);
      if (/建议清空对话/.test(await sendInfo())) { warned = true; break; }
    }
    if (warned) pass(`R4.1-3 达到阈值提示「建议清空对话」：${await sendInfo()}`);
    else fail(`R4.1-3 未出现阈值提示：「${await sendInfo()}」`);

    const roundsBefore = await q(cdp, `(${ROUNDS_JS}).length`);
    await send('触发阈值');
    const info = await sendInfo();
    if (/建议清空对话/.test(info)) pass('R4.1-3 超阈值后继续发送仍提示「建议清空对话」');
    else fail(`R4.1-3 超阈值后提示消失：「${info}」`);

    const posts = await chatPosts();
    const last = posts[posts.length - 1];
    // 历史 = system(1) + roundsBefore 轮 × (user+assistant) + 本条新 user
    const expected = 1 + roundsBefore * 2 + 1;
    if (last.messages.length === expected) {
      pass(`R4.1-3 实际发送内容**未裁剪**（${last.messages.length} 条 = 历史 ${expected - 1} + 新 1）`);
    } else {
      fail(`R4.1-3 发送内容被裁剪：${last.messages.length} 条（应为 ${expected}）`);
    }
    if (last.messages[1] && last.messages[1].content === '第一轮问题') {
      pass('R4.1-3 最早一轮的问题仍在请求体里（不是从头部裁剪）');
    } else {
      fail(`R4.1-3 最早一轮内容丢失：${JSON.stringify(last.messages.slice(0, 2))}`);
    }
  }

  // ── R4.3-1 复制回答 ─────────────────────────────────────────────────
  {
    await q(cdp, `(window.__clip = null, true)`);
    await q(cdp, `(() => {
      const bs = [...document.querySelectorAll('#chatOut button[aria-label^="复制"]')];
      if (bs.length) bs[bs.length - 1].click();
      return true;
    })()`);
    await sleep(250);
    const clip = await q(cdp, `window.__clip || ''`);
    if (clip === 'ok') pass('R4.3-1 复制得到纯文本回答（不含角色标签 / 用量文字）');
    else fail(`R4.3-1 剪贴板内容不符：「${clip}」`);
  }

  // ── R4.1-4 清空对话 ─────────────────────────────────────────────────
  {
    await setNativeValue('#modelSearch', 'alp');
    await sleep(150);
    const selBefore = await q(cdp, `document.querySelector('#modelSel').value`);
    await q(cdp, `(document.querySelector('#chatClearBtn').click(), true)`);
    await sleep(250);
    const out = await txt('#chatOut');
    const roundsAfterClear = await q(cdp, `(${ROUNDS_JS}).length`);
    const search = await q(cdp, `document.querySelector('#modelSearch').value`);
    const selAfter = await q(cdp, `document.querySelector('#modelSel').value`);
    if (roundsAfterClear === 0 && /等待发送/.test(out)) pass('R4.1-4 清空后输出区重置为等待发送');
    else fail(`R4.1-4 清空异常：rounds=${roundsAfterClear} out=「${out.slice(0, 40)}」`);
    if (search === 'alp' && selAfter === selBefore) pass('R4.1-4 清空**不影响**模型选择与搜索词');
    else fail(`R4.1-4 清空影响了模型选择/搜索词：search=「${search}」sel=${selAfter} vs ${selBefore}`);

    // 旧版直接断言全局 `chatHistory.length === 1`；React 版看实际请求体：
    // 清空后下一次请求只应带 system + 新 user（证明历史已只剩 system）。
    await send('清空后提问');
    const posts = await chatPosts();
    const lastReq = posts[posts.length - 1];
    const roles = (lastReq.messages || []).map((m) => m.role);
    if (lastReq.messages.length === 2 && roles.join(',') === 'system,user' && lastReq.messages[1].content === '清空后提问') {
      pass('R4.1-4 清空后历史只剩 system（下次请求仅 system + 新问题）');
    } else {
      fail(`R4.1-4 清空后历史未重置：${JSON.stringify(roles)} / ${lastReq.messages.length} 条`);
    }
  }
} catch (err) {
  fail(`异常中断：${err.message}`);
} finally {
  cleanup();
}

console.log(failures ? `\n存在 ${failures} 项失败` : '\n全部通过');
process.exit(failures ? 1 : 0);
