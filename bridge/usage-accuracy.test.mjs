/**
 * 统计口径精确度回归（隔离本地 401 / 体检探测 / 无效 delta=0 / 缓存分母 / 多号余额净变动）。
 *
 *   node --test bridge/usage-accuracy.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reserveBridgePort } from '../tools/dev/bridge-ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, 'workbuddy-bridge.mjs');
const TOKEN = 'usage-accuracy-token';
const auth = { authorization: `Bearer ${TOKEN}` };

const liveChildren = new Set();
test.after(async () => {
  for (const child of liveChildren) { try { child.kill('SIGTERM'); } catch { /* ignore */ } }
  await new Promise((r) => setTimeout(r, 250));
  for (const child of liveChildren) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
  liveChildren.clear();
});

async function startBridge(env) {
  const tried = new Set();
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const port = await reserveBridgePort({ exclude: tried, tries: 8 });
    tried.add(port);
    const child = spawn(process.execPath, [BRIDGE], {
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
    liveChildren.add(child);
    child.once('exit', () => liveChildren.delete(child));
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      if (child.exitCode !== null) break;
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: auth, signal: AbortSignal.timeout(1200) });
        if (res.status === 200 || res.status === 503) return { baseUrl: `http://127.0.0.1:${port}`, child };
      } catch { /* retry */ }
    }
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
  }
  throw new Error('bridge startup failed');
}

test('/v1/usage：本地 401、体检探测、无效 delta=0 与缓存分母均精确隔离与归因', { timeout: 60_000 }, async () => {
  const upstream = createServer((_, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ code: 0, data: {} }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const up = `http://127.0.0.1:${upstream.address().port}`;
  const dir = mkdtempSync(join(tmpdir(), 'wb-usage-acc-'));
  const usageFile = join(dir, 'usage.jsonl');
  const qhFile = join(dir, 'quota-history.jsonl');
  const now = Date.now();
  const rows = [
    // 1. 真实上游回报 credit + cache 的模型调用（命中 800/1000 = 80%）
    { t: now - 5000, model: 'model-a', ok: true, ms: 500, promptTokens: 1000, completionTokens: 100, cachedTokens: 800, cacheMissTokens: 200, credit: 0.42, creditSource: 'upstream' },
    // 2. 真实不报缓存的模型（不得拉低 model-a 的 cacheHitRate 分母），仅靠 balance-delta 计费
    { t: now - 4000, model: 'model-b', ok: true, ms: 400, promptTokens: 1000, completionTokens: 50, credit: 0.5, creditSource: 'balance-delta' },
    // 3. 中断/无 token 且 balance-delta=0 的未确认行（不得算进 creditCalls 拉低均值）
    { t: now - 3500, model: 'model-a', ok: true, ms: 200, promptTokens: 0, completionTokens: 0, credit: 0, creditSource: 'balance-delta' },
    // 4. 成功体检探测与失败体检探测（均不得混进用户 calls / failed / ms / tokens）
    { t: now - 3000, model: 'model-probe', probe: true, ok: true, ms: 50, promptTokens: 5000, completionTokens: 10, credit: 0.1 },
    { t: now - 2500, model: 'model-probe', probe: true, ok: false, status: 500, ms: 50, error: 'probe fail' },
    // 5. 本地缺令牌 401（应单列 localAuthFailed，不进 failed / failures）
    { t: now - 2000, model: '', ok: false, status: 401, ms: 0, error: 'bad or missing token (client not identified)' },
    { t: now - 1800, model: '', localAuth: true, ok: false, status: 401, ms: 0, error: 'bad or missing token (client not identified)' },
    // 6. 真实上游模型失败（唯一应进 failed 的条目）
    { t: now - 1000, model: 'model-a', ok: false, status: 502, ms: 300, error: 'upstream reset' },
  ];
  writeFileSync(usageFile, `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  const qhRows = [
    { t: now - 6000, account: 'acct-1', total: 100 },
    { t: now - 1000, account: 'acct-1', total: 98.5 },
    { t: now - 6000, account: 'acct-2', total: 50 },
    { t: now - 1000, account: 'acct-2', total: 49 },
  ];
  writeFileSync(qhFile, `${qhRows.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  const authFile = join(dir, 'auth.json');
  writeFileSync(authFile, JSON.stringify({
    auth: { accessToken: 'tok', domain: 'example.invalid', endpoint: up, expiresAt: now + 86_400_000 },
  }), 'utf8');
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });

  const bridge = await startBridge({
    WORKBUDDY_USAGE_FILE: usageFile,
    WORKBUDDY_QUOTA_HISTORY_FILE: qhFile,
    WORKBUDDY_DATA_DIR: dataDir,
    WORKBUDDY_AUTH_FILE: authFile,
    WORKBUDDY_CREDENTIAL_DIR: join(dir, 'credentials'),
    WORKBUDDY_ACCOUNT_HEALTH_FILE: join(dir, 'account-health.json'),
    WORKBUDDY_MEDIA_STORE_FILE: join(dir, 'media.json'),
  });
  try {
    const res = await fetch(`${bridge.baseUrl}/v1/usage?days=7`, { headers: auth, signal: AbortSignal.timeout(15_000) });
    assert.equal(res.status, 200);
    const body = await res.json();
    const tot = body.total;

    assert.equal(tot.calls, 3, '真实模型成功调用应为 3（排除 2 条 probe 与失败）');
    assert.equal(tot.failed, 1, '真实上游模型失败应为 1（排除 2 条本地 401 与 probe 失败）');
    assert.equal(tot.localAuthFailed, 2, '本地缺令牌 401 应单独记为 localAuthFailed=2');
    assert.equal(tot.probeCalls, 2, '体检请求（成功+失败）应单列 probeCalls=2');
    assert.equal(tot.probeCredit, 0.1, '体检消耗积分单列 probeCredit=0.1');
    assert.equal(tot.promptTokens, 2000, '输入 token 不得混入 probe 的 5000');
    assert.equal(tot.creditCalls, 2, '无 token 且 balance-delta=0 的假行不得算进 creditCalls');
    assert.equal(tot.credit, 0.92);
    assert.equal(tot.upstreamCredit, 0.42);
    assert.equal(tot.upstreamCreditCalls, 1);
    assert.equal(tot.deltaCredit, 0.5);
    assert.equal(tot.deltaCreditCalls, 1);
    assert.equal(tot.cacheKnownPromptTokens, 1000, '缓存分母只包含真正回报了缓存的调用');
    assert.equal(tot.cacheHitRate, 0.8, '缓存命中率 800/1000 = 0.8（不被 model-b 的 1000 输入拉低成 0.4）');
    assert.equal(tot.balanceReconcile?.accounts, 2);
    assert.equal(tot.balanceReconcile?.netSpent, 2.5, '多账号各自首尾净变动求和：(100-98.5)+(50-49)=2.5');
    assert.equal(body.failures.length, 1, 'failures 列表不含本地 401 与 probe');
    assert.equal(body.failures[0].model, 'model-a');

    const reqRes = await fetch(`${bridge.baseUrl}/v1/requests?limit=10`, { headers: auth, signal: AbortSignal.timeout(15_000) });
    const reqBody = await reqRes.json();
    const localRows = reqBody.requests.filter((r) => r.localAuth === true);
    assert.equal(localRows.length, 2, '/v1/requests 应标出 localAuth: true 供排查与过滤');
  } finally {
    try { bridge.child.kill('SIGKILL'); } catch { /* ignore */ }
    upstream.close();
    await new Promise((r) => setTimeout(r, 200));
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
