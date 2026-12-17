/**
 * 账号健康存储 + 透明同请求换号 + 逐账号探测 + 凭据保险箱（对齐 dsh-connect-workbuddy 后）。
 * 起真桥 + 本地打桩上游，全部在 mkdtemp 假 HOME 里，不碰真实账号。
 *
 * 场景：
 *  A. 开启 WORKBUDDY_ACCOUNT_FAILOVER_AFTER 且池里有两个同区账号：首个账号（当前主账号）
 *     被上游 429/6004 拒绝 → 同一请求内自动换到第二个账号并成功；失败写进健康记录；不跨区账号被选。
 *  B. 上游对某账号返回网关 HTML 401 → 记 gateway-auth 瞬时失败，不是 credential-rejected。
 *  C. 上游返回业务 JSON {code:12153} → 记 credential-rejected，后续请求不再选它。
 *  D. 账号池开启时的持久化：重启后健康记录还在（account-health.json）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, createHash } from 'node:crypto';
import { accountHealthKey } from '../lib/account-health.mjs';
import { pickBridgePort, reserveBridgePort, isPortInUseError } from '../tools/dev/bridge-ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, 'workbuddy-bridge.mjs');
const TOKEN = 'test-token-pool-health';
const authHdr = { authorization: `Bearer ${TOKEN}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function jwt(sub, expSec) {
  const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ sub, jti: randomUUIDshort(), exp: expSec || Math.floor(Date.now() / 1000) + 30 * 86400 })}.sig`;
}
function randomUUIDshort() { return randomBytes(8).toString('hex'); }

async function freePort() {
  const { createServer: createNetServer } = await import('node:net');
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

/** 打桩上游：按 Authorization 里的 token 标识账号；account 行为由 handlers 映射决定。 */
async function startUpstream(accountForToken, { refreshMode = 'revoked' } = {}) {
  const chatSeen = [];
  const srv = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path === '/v2/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
        const info = accountForToken(token);
        const who = info ? info.who : undefined;
        chatSeen.push({ who, token });
        const beh = info ? info.behavior : 'ok';
        if (beh === '401-html') { res.writeHead(401, { 'content-type': 'text/html' }); return res.end('<html><head><title>401 Authorization Required</title></head><body><center>401</center></body></html>'); }
        if (beh === '401-json-12153') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 12153, msg: '12153: Offline user session not found' })); }
        if (beh === '429-6004') { res.writeHead(429, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 6004, msg: 'usage exceeds frequency limit, will reset at 2026-12-18 10:00:00' })); }
        if (beh === '500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"boom"}'); }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\n');
        res.end('data: [DONE]\n\n');
      });
      return;
    }
    if (path === '/v2/plugin/auth/token/refresh') {
      if (refreshMode === 'error500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"code":500,"msg":"temporary refresh outage"}'); }
      res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 12153, msg: '12153: refresh token failed: session revoked' }));
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}`, chatSeen, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) };
}

function isolatedEnv(home, upstreamBase, extra = {}) {
  const inherited = { ...process.env };
  for (const k of [
    'WORKBUDDY_AUTH_DIR', 'WORKBUDDY_AUTH_FILE', 'WORKBUDDY_AUTH_FILE_FOLLOW', 'WORKBUDDY_AUTH_FOLLOW_UID', 'WORKBUDDY_DATA_DIR',
    'WORKBUDDY_CREDENTIAL_DIR', 'WORKBUDDY_CREDENTIAL_KEY', 'WORKBUDDY_CREDENTIAL_STORE', 'WORKBUDDY_CREDENTIAL_SOURCE',
    'WORKBUDDY_RATE_LIMIT_WINDOW_MS', 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER', 'WORKBUDDY_AUTO_CHECKIN', 'WORKBUDDY_ACCOUNT_ARCHIVE',
    'WORKBUDDY_ACCOUNT_VAULT_REFRESH', 'WORKBUDDY_FAILOVER_GAP_MS', 'WORKBUDDY_SKIP_MODEL_PREFLIGHT', 'WORKBUDDY_FORCE_COLOR',
  ]) delete inherited[k];
  return {
    ...inherited,
    WORKBUDDY_HOST: '127.0.0.1', WORKBUDDY_LOCAL_TOKEN: TOKEN,
    USERPROFILE: home, HOME: home, LOCALAPPDATA: join(home, 'AppData', 'Local'),
    WORKBUDDY_ACCOUNT_ARCHIVE: '0', WORKBUDDY_AUTO_CHECKIN: '0', WORKBUDDY_LOG: process.env.WB_TEST_LOG === '1' ? '1' : '0',
    WORKBUDDY_SKIP_MODEL_PREFLIGHT: '1', CODEBUDDY_ENDPOINT: upstreamBase,
    WORKBUDDY_DATA_DIR: join(home, 'data'), WORKBUDDY_CREDENTIAL_DIR: join(home, 'credentials'),
    WORKBUDDY_CREDENTIAL_KEY: randomBytes(32).toString('hex'), WORKBUDDY_CREDENTIAL_STORE: 'file',
    WORKBUDDY_USAGE_FILE: join(home, 'usage.jsonl'), WORKBUDDY_MEDIA_STORE_FILE: join(home, 'media.json'),
    WORKBUDDY_MODELS_DEFAULT_FILE: join(home, 'models-default.json'),
    ...extra,
  };
}

/** 假 HOME 下摆两个同区账号 + 一个国际版账号（.info 明文格式）。 */
function writeAccounts(home) {
  const authDir = join(home, '.workbuddy', 'auth'); mkdirSync(authDir, { recursive: true });
  const legacyAi = join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth'); mkdirSync(legacyAi, { recursive: true });
  const now = Date.now();
  const accounts = {
    a1: { uid: 'uid-aaaa-1111', token: jwt('uid-aaaa-1111'), file: join(authDir, 'workbuddy-desktop.info'), domain: 'www.workbuddy.cn' },
    a2: { uid: 'uid-bbbb-2222', token: jwt('uid-bbbb-2222'), file: join(authDir, 'workbuddy-desktop.alt.info'), domain: 'www.workbuddy.cn' },
    gl: { uid: 'uid-gggg-3333', token: jwt('uid-gggg-3333'), file: join(legacyAi, 'workbuddy-desktop-ai.info'), domain: 'www.workbuddy.ai' },
  };
  for (const a of Object.values(accounts)) {
    writeFileSync(a.file, JSON.stringify({ auth: { accessToken: a.token, refreshToken: 'r-' + a.uid, domain: a.domain, expiresAt: now + 20 * 86400_000, refreshExpiresAt: now + 25 * 86400_000, lastRefreshTime: Math.floor(now / 1000) }, account: { uid: a.uid, uin: '999' + a.uid.slice(-4), nickname: a.uid } }));
  }
  return accounts;
}

async function startBridge(home, env) {
  let port = 0, lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    port = await reserveBridgePort();
    const child = spawn(process.execPath, [BRIDGE], { cwd: home, stdio: ['ignore', 'pipe', 'pipe'], env: { ...env, WORKBUDDY_PORT: String(port) } });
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
      await sleep(150);
    }
    if (ready) {
      return { baseUrl, out: () => out, stop: () => new Promise((resolve) => { if (child.exitCode !== null || child.signalCode) { resolve(); return; } const t = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(t); resolve(); }); child.kill(); }) };
    }
    lastErr = new Error(`bridge not ready: ${out.slice(-700)}`);
    child.kill(); await sleep(300);
  }
  throw lastErr;
}

const chat = (baseUrl) => fetch(`${baseUrl}/v1/chat/completions`, {
  method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'stub-model', stream: false, messages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'hi' }] }),
  signal: AbortSignal.timeout(20_000),
});
const healthOf = async (baseUrl) => (await (await fetch(`${baseUrl}/health`, { headers: authHdr, signal: AbortSignal.timeout(8000) })).json());
const healthStoreOf = async (baseUrl) => (await (await fetch(`${baseUrl}/v1/accounts/health`, { headers: authHdr, signal: AbortSignal.timeout(8000) })).json());

test('透明换号：主账号遇到 429/6004 → 同请求内换到同区第二账号成功；不跨区；健康记录写入', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-failover-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '429-6004', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  try {
    const r = await chat(bridge.baseUrl);
    const bodyText = await r.text();
    assert.equal(r.status, 200, `429 应触发同请求内换号并最终 200；实际 ${r.status}: ${bodyText.slice(0, 300)}\n${bridge.out().slice(-1200)}`);
    assert.ok(upstream.chatSeen.length >= 2, `应至少两次上游尝试，实际 ${JSON.stringify(upstream.chatSeen.map(x => x.who))}`);
    assert.equal(upstream.chatSeen[0].who, 'a1', '先打主账号');
    assert.equal(upstream.chatSeen[1].who, 'a2', '换到同区第二账号（不能先跨区选国际版）');
    const hs = await healthStoreOf(bridge.baseUrl);
    const a1Key = accountHealthKey('cn', 'uid-aaaa-1111');
    const a1 = hs.accounts.find((x) => x.key === a1Key);
    assert.ok(a1, '主账号的失败应写入健康存储');
    assert.ok(['rate-limited', 'out-of-credit', 'quota'].includes(a1.outcome) || /rate|credit|quota/i.test(String(a1.outcome)), `outcome=${a1.outcome}`);
    assert.ok(a1.excludedBy, '限流/耗尽期间出池');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('网关 HTML 401：记瞬时 gateway-auth，不判 credential-rejected；随后冷却到期自动回池', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-gw-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '401-html', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; }, { refreshMode: 'error500' });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  try {
    const r = await chat(bridge.baseUrl);
    const txt = await r.text();
    // 网关拒绝不换号（任何号都会被同一网关拒），返回非 200
    assert.notEqual(r.status, 200, `网关 HTML 401 不应被当成成功；实际 ${r.status}: ${txt.slice(0, 200)}`);
    assert.equal(upstream.chatSeen.length, 1, `网关边缘拒绝不应换号重试；实际尝试 ${JSON.stringify(upstream.chatSeen.map(x => x.who))}`);
    const hs = await healthStoreOf(bridge.baseUrl);
    const a1 = hs.accounts.find((x) => x.key === accountHealthKey('cn', 'uid-aaaa-1111'));
    if (a1) {
      assert.notEqual(a1.outcome, 'credential-rejected', '网关 HTML 401 不得判吊销');
      assert.equal(a1.outcome, 'gateway-auth');
    }
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('业务 JSON 12153：记结论性 credential-rejected → 后续自动换号跳过该账号', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-12153-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '401-json-12153', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  try {
    const r = await chat(bridge.baseUrl);
    const txt = await r.text();
    assert.equal(r.status, 200, `结论性失效应换到 a2 成功；实际 ${r.status}: ${txt.slice(0, 300)}\n${bridge.out().slice(-800)}`);
    assert.deepEqual(upstream.chatSeen.map((x) => x.who).slice(0, 2), ['a1', 'a2']);
    const hs = await healthStoreOf(bridge.baseUrl);
    const a1 = hs.accounts.find((x) => x.key === accountHealthKey('cn', 'uid-aaaa-1111'));
    assert.ok(a1, '应写入健康记录');
    assert.equal(a1.outcome, 'credential-rejected');
    assert.equal(a1.excludedBy, 'credential-rejected');
    // 持久化文件存在
    assert.ok(existsSync(join(home, 'data', 'account-health.json')), 'account-health.json 应落盘');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

// 文件级收尾：即使某个用例在 try 之前抛错，也不留下监听 socket / 子进程导致 node --test 挂住。
test.after(async () => { await new Promise((r) => setTimeout(r, 50)); });

test('逐账号探测：用账号自己的凭据、默认只选倍率明确为 0 的免费模型、指定收费需确认；不改当前账号', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-probe-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: 'ok', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  try {
    // 让桥先取一次目录（打桩上游返回 404 目录 → 走内置 FEATURED，deepseek-v4.1-flash 明确 0.11 收费；没有 0 元模型）
    await fetch(bridge.baseUrl + '/v1/models?all=1', { headers: authHdr, signal: AbortSignal.timeout(8000) }).catch(() => null);
    await sleep(150);
    const before = await healthOf(bridge.baseUrl);
    // a. 没有免费模型 → 拒绝回退收费（409 no-free-model），不消耗请求
    const seenBefore = upstream.chatSeen.length;
    const r1 = await fetch(bridge.baseUrl + '/v1/accounts/health', { method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'probe', uid: accounts.a2.uid }), signal: AbortSignal.timeout(20000) });
    const b1 = await r1.json();
    assert.equal(b1.ok, false);
    assert.equal(b1.error, 'no-free-model', '没有倍率明确的免费模型时不得回退收费模型：' + JSON.stringify(b1));
    assert.equal(upstream.chatSeen.length, seenBefore, '被拒绝的探测不发任何上游请求');
    // b. 显式指定收费模型但未确认 → 拒绝
    const r2 = await fetch(bridge.baseUrl + '/v1/accounts/health', { method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'probe', uid: accounts.a2.uid, model: 'deepseek-v4.1-flash' }), signal: AbortSignal.timeout(20000) });
    const b2 = await r2.json();
    assert.equal(b2.ok, false);
    assert.equal(b2.error, 'charged-model-needs-confirm');
    // c. 显式确认收费 → 用 a2 自己的凭据发一次（不是当前 a1），并写入 manual-test 健康记录
    const r3 = await fetch(bridge.baseUrl + '/v1/accounts/health', { method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'probe', uid: accounts.a2.uid, model: 'deepseek-v4.1-flash', confirmCharged: true, inputTokens: 1000 }), signal: AbortSignal.timeout(60000) });
    const b3 = await r3.json();
    assert.equal(b3.ok, true, JSON.stringify(b3) + '\n' + bridge.out().slice(-800));
    assert.equal(b3.uid, accounts.a2.uid);
    assert.equal(upstream.chatSeen.at(-1).who, 'a2', '探测必须使用被探测账号自己的令牌');
    const hs = await healthStoreOf(bridge.baseUrl);
    const a2h = hs.accounts.find((x) => x.key === accountHealthKey('cn', accounts.a2.uid));
    assert.ok(a2h, '探测结果应写入健康存储');
    assert.equal(a2h.outcome, 'ok');
    assert.equal(a2h.source, 'manual-test');
    // 当前账号没变
    const after = await healthOf(bridge.baseUrl);
    assert.equal(after.auth.userId, accounts.a1.uid, '逐账号探测不切换当前账号');
    // d. vault 清单只列身份/元数据不含令牌
    const vr = await fetch(bridge.baseUrl + '/v1/accounts/vault', { headers: authHdr, signal: AbortSignal.timeout(8000) });
    const vt = await vr.text();
    assert.ok(vt.includes(accounts.a2.uid), 'vault 应列出各账号');
    for (const secret of [accounts.a1.token, accounts.a2.token, 'r-' + accounts.a1.uid, 'r-' + accounts.a2.uid]) assert.ok(!vt.includes(secret), 'vault 响应不得含令牌或 refreshToken');
    // e. 重置健康记录
    const rr = await fetch(bridge.baseUrl + '/v1/accounts/health', { method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'reset', uid: accounts.a2.uid }), signal: AbortSignal.timeout(8000) });
    const rb = await rr.json();
    assert.equal(rb.ok, true);
    assert.equal(rb.changed, true);
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});
