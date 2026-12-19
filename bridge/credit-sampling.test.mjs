/**
 * 回归：余额差采样按模型自适应。
 *   · 上游 usage 已回报 credit（绝大多数）→ 仅首个请求采样（每模型一次），后续 0 次账务调用；
 *   · 上游缺 credit → 回到 sample 窗口，余额差写入账本（creditSource: 'balance-delta'）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickBridgePort } from '../tools/dev/bridge-ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, 'workbuddy-bridge.mjs');
const TOKEN = 'credit-sampling-token';
const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

const liveChildren = new Set();
function spawnTracked(command, args, options) {
  const child = spawn(command, args, options);
  liveChildren.add(child);
  child.once('exit', () => liveChildren.delete(child));
  return child;
}
test.after(async () => {
  for (const child of liveChildren) { try { child.kill('SIGTERM'); } catch { /* 已退出 */ } }
  await new Promise((r) => setTimeout(r, 300));
  for (const child of liveChildren) { try { child.kill('SIGKILL'); } catch { /* 已退出 */ } }
  await new Promise((r) => setTimeout(r, 200));
  liveChildren.clear();
});

async function startBridge(env) {
  let lastError = null;
  for (let i = 0; i < 5; i += 1) {
    const port = pickBridgePort();
    const child = spawnTracked(process.execPath, [BRIDGE], {
      env: {
        ...process.env,
        WORKBUDDY_LOCAL_TOKEN: TOKEN,
        WORKBUDDY_HOST: '127.0.0.1',
        WORKBUDDY_PORT: String(port),
        WORKBUDDY_SKIP_MODEL_PREFLIGHT: '1',
        WORKBUDDY_AUTO_CHECKIN: '0',
        WORKBUDDY_LOG: '0',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      if (child.exitCode !== null || child.signalCode !== null) break;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(1500) });
        if (res.status === 200 || res.status === 503) return { baseUrl: `http://127.0.0.1:${port}`, child };
      } catch { /* 还没起来 */ }
    }
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    lastError = new Error(`桥启动失败：\n${out.slice(-1200)}`);
    if (!/EADDRINUSE|address already in use/i.test(out)) throw lastError;
  }
  throw lastError || new Error('桥起不来');
}

const fakeJwt = (sub) => `e30.${Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 86400 })).toString('base64url')}.sig`;

async function setup({ hasCredit, chargeOnChat }) {
  const state = { billingCalls: 0, balance: 100 };
  const up = createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    if (p.includes('/billing/meter/')) {
      state.billingCalls += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      if (p.includes('resource-summary')) {
        return res.end(JSON.stringify({ code: 0, data: { Packages: [{ PackageCode: 'p', CycleRemainCapacity: state.balance, CycleTotalCapacity: 100, CapacityUnit: 'credits' }], TotalCredits: state.balance } }));
      }
      return res.end(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [{ PackageName: 'p', CapacityType: 4, CycleCapacitySize: 100, CycleCapacityRemain: state.balance }] } } } }));
    }
    if (p === '/v2/chat/completions') {
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        if (chargeOnChat) state.balance -= 3;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
        const usage = hasCredit
          ? '{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4,"credit":0.01}'
          : '{"prompt_tokens":3,"completion_tokens":1,"total_tokens":4}';
        res.write(`data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":${usage}}\n\n`);
        res.end('data: [DONE]\n\n');
      });
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 0, data: {} }));
  });
  await new Promise((r) => up.listen(0, '127.0.0.1', r));
  const upUrl = `http://127.0.0.1:${up.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'wb-credit-sample-'));
  mkdirSync(join(dir, 'data'), { recursive: true });
  const authFile = join(dir, 'auth.json');
  writeFileSync(authFile, JSON.stringify({ auth: { accessToken: fakeJwt('cs-uid'), refreshToken: 'r', domain: 'example.invalid', endpoint: upUrl, expiresAt: Date.now() + 86400000 } }), 'utf8');
  const usageFile = join(dir, 'usage.jsonl');
  writeFileSync(usageFile, '', 'utf8');
  const bridge = await startBridge({
    WORKBUDDY_DATA_DIR: join(dir, 'data'), WORKBUDDY_AUTH_FILE: authFile, WORKBUDDY_USAGE_FILE: usageFile,
    WORKBUDDY_ACCOUNT_HEALTH_FILE: join(dir, 'health.json'), WORKBUDDY_CREDENTIAL_DIR: join(dir, 'cred'),
    WORKBUDDY_MEDIA_STORE_FILE: join(dir, 'media.json'), CODEBUDDY_ENDPOINT: upUrl, WORKBUDDY_BILLING_BASE: upUrl,
  });
  const chat = async (model) => {
    const r = await fetch(`${bridge.baseUrl}/v1/chat/completions`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ model, stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      signal: AbortSignal.timeout(15000),
    });
    await r.text();
    assert.equal(r.status, 200);
  };
  const ledger = () => readFileSync(usageFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  const cleanup = async () => {
    try { bridge.child.kill('SIGKILL'); } catch { /* 已退出 */ }
    up.close();
    await new Promise((r) => setTimeout(r, 150));
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  return { state, chat, ledger, cleanup };
}

test('credit 采样：上游回报 credit 后不再每请求打余额接口（仅首次采样）', { timeout: 60_000 }, async () => {
  const ctx = await setup({ hasCredit: true, chargeOnChat: false });
  try {
    await ctx.chat('model-credit-a');
    const afterFirst = ctx.state.billingCalls;
    assert.ok(afterFirst > 0, '首次遇到该模型应采样一次（保留原有兜底与学习）');
    await ctx.chat('model-credit-a');
    await ctx.chat('model-credit-a');
    assert.equal(ctx.state.billingCalls, afterFirst, '已回报 credit 的模型后续请求不应再调用余额接口');
    assert.ok(ctx.ledger().every((r) => r.creditSource === 'upstream' && r.credit === 0.01));
  } finally { await ctx.cleanup(); }
});

test('credit 采样：上游缺 credit 时回到采样窗口并用余额差写入账本', { timeout: 60_000 }, async () => {
  const ctx = await setup({ hasCredit: false, chargeOnChat: true });
  try {
    await ctx.chat('model-nocredit-b');
    const first = ctx.ledger().at(-1);
    assert.equal(first.creditSource, 'balance-delta', '缺 credit 时由余额差兜底');
    assert.equal(first.credit, 3, '前后余额差 100→97 记 3');
    const calls1 = ctx.state.billingCalls;
    await ctx.chat('model-nocredit-b');
    assert.ok(ctx.state.billingCalls > calls1, '缺过 credit 的模型进入采样窗口，下一请求继续采样');
    assert.equal(ctx.ledger().at(-1).creditSource, 'balance-delta');
  } finally { await ctx.cleanup(); }
});
