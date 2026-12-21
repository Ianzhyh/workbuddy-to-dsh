/**
 * 多号协同共享额度集成测试（dispatch / 会话粘性 / 临期优先 / 同区隔离 / 热更新 / 账本归属）。
 * 起真桥 + 本地打桩上游，全部在 mkdtemp 隔离目录中运行，使用动态分配端口。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { reserveBridgePort } from '../tools/dev/bridge-ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, 'workbuddy-bridge.mjs');
const TOKEN = 'test-token-pool-collab';
const authHdr = { authorization: `Bearer ${TOKEN}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function randomUUIDshort() { return randomBytes(8).toString('hex'); }
function jwt(sub) {
  const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ sub, jti: randomUUIDshort(), exp: Math.floor(Date.now() / 1000) + 30 * 86400 })}.sig`;
}

async function startUpstream(accountForToken, quotaForWho) {
  const chatSeen = [];
  const srv = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/v2/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const info = accountForToken(token);
        const who = info?.who || 'unknown';
        chatSeen.push({ who, token, conv: req.headers['x-conversation-id'] || '' });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: {"choices":[{"delta":{"content":"ok-${who}"}}]}\n\n`);
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}\n\n');
        res.end('data: [DONE]\n\n');
      });
      return;
    }
    if (pathname === '/billing/meter/get-user-resource-summary' || pathname === '/v2/billing/meter/get-user-resource') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const info = accountForToken(token);
      const q = info ? quotaForWho(info.who) : null;
      req.resume();
      req.on('end', () => {
        if (!q) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [] } } } }));
        }
        if (pathname.endsWith('get-user-resource-summary')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({
            code: 0,
            data: {
              TotalCredits: q.total,
              Packages: [{
                PackageCode: 'pk-' + info.who,
                PackageName: q.name || 'Pack',
                CapacityUnit: 'credits',
                CycleRemainCapacity: q.total,
                CycleTotalCapacity: 1000,
                ExpiredTime: q.expiredTime,
              }],
            },
          }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({
          code: 0,
          data: {
            Response: {
              Data: {
                Accounts: [{
                  PackageCode: 'pk-' + info.who,
                  PackageName: q.name || 'Pack',
                  CapacityUnit: 'credits',
                  CapacityRemain: q.total,
                  CapacityTotal: 1000,
                  CapacityType: 1,
                  ExpiredTime: q.expiredTime,
                  Status: 0,
                }],
              },
            },
          },
        }));
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    chatSeen,
    close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }),
  };
}

function isolatedEnv(home, upstreamBase, extra = {}) {
  const inherited = { ...process.env };
  for (const k of [
    'WORKBUDDY_AUTH_DIR', 'WORKBUDDY_AUTH_FILE', 'WORKBUDDY_AUTH_FILE_FOLLOW', 'WORKBUDDY_AUTH_FOLLOW_UID',
    'WORKBUDDY_DATA_DIR', 'WORKBUDDY_CREDENTIAL_DIR', 'WORKBUDDY_CREDENTIAL_KEY', 'WORKBUDDY_CREDENTIAL_STORE',
    'WORKBUDDY_CREDENTIAL_SOURCE', 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER', 'WORKBUDDY_POOL_MODE',
    'WORKBUDDY_POOL_EXCLUDE_UIDS', 'WORKBUDDY_AUTO_CHECKIN', 'WORKBUDDY_ACCOUNT_ARCHIVE',
    'WORKBUDDY_SKIP_MODEL_PREFLIGHT', 'WORKBUDDY_BILLING_BASE',
  ]) delete inherited[k];
  return {
    ...inherited,
    WORKBUDDY_HOST: '127.0.0.1',
    WORKBUDDY_LOCAL_TOKEN: TOKEN,
    USERPROFILE: home,
    HOME: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    WORKBUDDY_ACCOUNT_ARCHIVE: '0',
    WORKBUDDY_AUTO_CHECKIN: '0',
    WORKBUDDY_LOG: '0',
    WORKBUDDY_SKIP_MODEL_PREFLIGHT: '1',
    CODEBUDDY_ENDPOINT: upstreamBase,
    WORKBUDDY_DATA_DIR: join(home, 'data'),
    WORKBUDDY_CREDENTIAL_DIR: join(home, 'credentials'),
    WORKBUDDY_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
    WORKBUDDY_CREDENTIAL_STORE: 'file',
    WORKBUDDY_USAGE_FILE: join(home, 'usage.jsonl'),
    WORKBUDDY_MEDIA_STORE_FILE: join(home, 'media.json'),
    WORKBUDDY_MODELS_DEFAULT_FILE: join(home, 'models-default.json'),
    ...extra,
  };
}

function writeAccounts(home) {
  const authDir = join(home, '.workbuddy', 'auth');
  const legacyAi = join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  mkdirSync(authDir, { recursive: true });
  mkdirSync(legacyAi, { recursive: true });
  const now = Date.now();
  const accounts = {
    a1: { uid: 'uid-aaaa-1111', token: jwt('uid-aaaa-1111'), file: join(authDir, 'workbuddy-desktop.info'), domain: 'www.workbuddy.cn' },
    a2: { uid: 'uid-bbbb-2222', token: jwt('uid-bbbb-2222'), file: join(authDir, 'workbuddy-desktop.alt.info'), domain: 'www.workbuddy.cn' },
    gl: { uid: 'uid-gggg-3333', token: jwt('uid-gggg-3333'), file: join(legacyAi, 'workbuddy-desktop-ai.info'), domain: 'www.workbuddy.ai' },
  };
  for (const a of Object.values(accounts)) {
    writeFileSync(a.file, JSON.stringify({
      auth: {
        accessToken: a.token,
        refreshToken: 'r-' + a.uid,
        domain: a.domain,
        expiresAt: now + 20 * 86400_000,
        refreshExpiresAt: now + 25 * 86400_000,
        lastRefreshTime: Math.floor(now / 1000),
      },
      account: { uid: a.uid, uin: '999' + a.uid.slice(-4), nickname: a.uid },
    }));
  }
  return accounts;
}

async function startBridge(home, env) {
  let port = 0;
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    port = await reserveBridgePort();
    const child = spawn(process.execPath, [BRIDGE], {
      cwd: home,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...env, WORKBUDDY_PORT: String(port) },
    });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const r = await fetch(`${baseUrl}/health`, { headers: authHdr, signal: AbortSignal.timeout(1500) });
        const b = await r.json();
        if (b && Number(b.pid) === Number(child.pid)) { ready = true; break; }
      } catch { /* retry */ }
      await sleep(120);
    }
    if (ready) {
      return {
        baseUrl,
        stop: () => new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode) { resolve(); return; }
          const t = setTimeout(resolve, 3000);
          child.once('exit', () => { clearTimeout(t); resolve(); });
          child.kill();
        }),
      };
    }
    lastErr = new Error(`bridge not ready: ${out.slice(-700)}`);
    child.kill();
    await sleep(250);
  }
  throw lastErr;
}

async function sendChat(baseUrl, convId, prompt) {
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      ...authHdr,
      'content-type': 'application/json',
      ...(convId ? { 'x-conversation-id': convId } : {}),
    },
    body: JSON.stringify({
      model: 'glm-5.3',
      stream: false,
      messages: [{ role: 'user', content: prompt }],
    }),
  });
  const body = await res.json();
  return { status: res.status, body };
}

const cleanups = [];
test.after(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    await Promise.resolve().then(fn).catch(() => {});
  }
});

test('collaborative dispatch spreads load, preserves conversation affinity, prioritizes expiring quota, and supports live /v1/pool/config updates', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-collab-'));
  const accts = writeAccounts(home);
  const byToken = new Map([
    [accts.a1.token, { who: 'a1' }],
    [accts.a2.token, { who: 'a2' }],
    [accts.gl.token, { who: 'gl' }],
  ]);

  const fmtIsoDate = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const quotaState = {
    a1: { total: 500, name: 'Long Pack', expiredTime: fmtIsoDate(Date.now() + 180 * 86400_000) },
    a2: { total: 500, name: 'Long Pack', expiredTime: fmtIsoDate(Date.now() + 180 * 86400_000) },
    gl: { total: 900, name: 'Global Pack', expiredTime: fmtIsoDate(Date.now() + 180 * 86400_000) },
  };
  const upstream = await startUpstream((tok) => byToken.get(tok), (who) => quotaState[who]);
  const env = isolatedEnv(home, upstream.base, {
    WORKBUDDY_AUTH_FILE: accts.a1.file,
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '10',
    WORKBUDDY_POOL_MODE: 'dispatch',
    WORKBUDDY_BILLING_BASE: upstream.base,
  });
  const bridge = await startBridge(home, env);

  cleanups.push(async () => {
    await bridge.stop();
    await upstream.close();
    rmSync(home, { recursive: true, force: true });
  });

  // 1. /health reports dispatch mode
  const healthRes = await fetch(`${bridge.baseUrl}/health`, { headers: authHdr });
  const health = await healthRes.json();
  assert.equal(health.pool?.mode, 'dispatch');
  assert.equal(health.pool?.enabled, true);

  // 2. Sticky conversation affinity keeps same convId on one account while distinct convIds spread across a1 & a2 (never gl)
  const r1 = await sendChat(bridge.baseUrl, 'conv-sticky-A', 'hello 1');
  const r2 = await sendChat(bridge.baseUrl, 'conv-sticky-A', 'hello 2');
  const r3 = await sendChat(bridge.baseUrl, 'conv-other-B', 'hello 3');
  assert.equal(r1.status, 200);
  assert.equal(r2.status, 200);
  assert.equal(r3.status, 200);
  assert.equal(upstream.chatSeen[0].who, upstream.chatSeen[1].who, 'same conversation_id sticks to one account for KV cache');
  const distinctWho = new Set(upstream.chatSeen.map((x) => x.who));
  assert.equal(distinctWho.has('gl'), false, 'global region account must stay isolated from cn dispatch pool');
  assert.equal(distinctWho.size, 2, `fresh conversation rotates to the other cn account (${[...distinctWho].join(',')})`);

  // 3. Expiring quota (< 3 days) takes priority over non-expiring account after /v1/quota/all warms snapshots
  quotaState.a2.expiredTime = fmtIsoDate(Date.now() + 24 * 3600_000);
  quotaState.a2.total = 320;
  const qRes = await fetch(`${bridge.baseUrl}/v1/quota/all`, { headers: authHdr });
  assert.equal(qRes.status, 200);
  upstream.chatSeen.length = 0;
  await sendChat(bridge.baseUrl, 'conv-expiring-C', 'pick expiring');
  assert.equal(upstream.chatSeen[0].who, 'a2', 'expiring credit pack (<3 days) should be dispatched first');

  // 4. Live POST /v1/pool/config excludes a2 without restart
  const exRes = await fetch(`${bridge.baseUrl}/v1/pool/config`, {
    method: 'POST',
    headers: { ...authHdr, 'content-type': 'application/json' },
    body: JSON.stringify({ excludedUids: [accts.a2.uid] }),
  });
  const exJson = await exRes.json();
  assert.equal(exJson.ok, true);
  assert.deepEqual(exJson.excludedUids, [accts.a2.uid]);

  upstream.chatSeen.length = 0;
  await sendChat(bridge.baseUrl, 'conv-after-excl-1', 'excl 1');
  await sendChat(bridge.baseUrl, 'conv-after-excl-2', 'excl 2');
  assert.ok(upstream.chatSeen.every((x) => x.who === 'a1'), 'excluded uid must not receive new dispatches');

  // 5. Switch to failover-only keeps healthy traffic on primary a1 even after clearing excludedUids
  const foRes = await fetch(`${bridge.baseUrl}/v1/pool/config`, {
    method: 'POST',
    headers: { ...authHdr, 'content-type': 'application/json' },
    body: JSON.stringify({ mode: 'failover', excludedUids: [] }),
  });
  const foJson = await foRes.json();
  assert.equal(foJson.mode, 'failover');
  upstream.chatSeen.length = 0;
  await sendChat(bridge.baseUrl, 'conv-failover-1', 'f1');
  await sendChat(bridge.baseUrl, 'conv-failover-2', 'f2');
  assert.ok(upstream.chatSeen.every((x) => x.who === 'a1'), 'failover mode stays pinned to primary while healthy');

  // 6. Manual allocation rules (prefer / reserve floor) override smart defaults in dispatch mode
  quotaState.a1.total = 500;
  quotaState.a2.total = 400;
  quotaState.a2.expiredTime = fmtIsoDate(Date.now() + 180 * 86400_000);
  await fetch(`${bridge.baseUrl}/v1/quota/all`, { headers: authHdr });
  const manRes = await fetch(`${bridge.baseUrl}/v1/pool/config`, {
    method: 'POST',
    headers: { ...authHdr, 'content-type': 'application/json' },
    body: JSON.stringify({
      mode: 'dispatch',
      strategy: 'manual',
      excludedUids: [],
      rules: {
        [accts.a1.uid]: { tier: 'auto', weight: 1, reserve: 600 },
        [accts.a2.uid]: { tier: 'prefer', weight: 2, reserve: 0 },
      },
    }),
  });
  const manJson = await manRes.json();
  assert.equal(manJson.ok, true);
  assert.equal(manJson.strategy, 'manual');
  assert.equal(manJson.rules?.[accts.a1.uid]?.reserve, 600);
  assert.equal(manJson.rules?.[accts.a2.uid]?.tier, 'prefer');
  upstream.chatSeen.length = 0;
  await sendChat(bridge.baseUrl, 'conv-manual-1', 'm1');
  await sendChat(bridge.baseUrl, 'conv-manual-2', 'm2');
  assert.ok(upstream.chatSeen.every((x) => x.who === 'a2'), 'manual prefer + reserve floor on a1 must route new conversations to a2');

  // 7. Request ledger records handling uid on /v1/requests
  const reqsRes = await fetch(`${bridge.baseUrl}/v1/requests?limit=15`, { headers: authHdr });
  const reqsJson = await reqsRes.json();
  assert.ok(Array.isArray(reqsJson.requests) && reqsJson.requests.length >= 8);
  assert.ok(reqsJson.requests.every((r) => r.uid === accts.a1.uid || r.uid === accts.a2.uid));
});
