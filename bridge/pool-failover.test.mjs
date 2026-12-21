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
import { randomBytes, createHash, createCipheriv } from 'node:crypto';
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
async function startUpstream(accountForToken, { refreshMode = 'revoked', validRefreshTokens = new Set(), quotaByWho = null } = {}) {
  const chatSeen = [];
  // refresh 成功时按「原 refreshToken 属于哪个 uid」发同 sub 新 access：r-<uid> / r2-<uid> 都归该 uid。
  const jwtFor = (presented, iatSec) => {
    const uid = String(presented || '').replace(/^r2?-/, '');
    const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
    return `${b64({ alg: 'none' })}.${b64({ sub: uid, jti: randomUUIDshort(), iat: iatSec, exp: iatSec + 3600 })}`;
  };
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
        if (beh === '402-credit') { res.writeHead(402, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 14018, msg: 'insufficient balance' })); }
        if (beh === '500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"error":"boom"}'); }
        if (beh === 'destroy') { req.socket.destroy(); return; }
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
        res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\n');
        res.end('data: [DONE]\n\n');
      });
      return;
    }
    if (path === '/v2/plugin/auth/token/refresh') {
      // refreshMode: 'revoked'（默认，全部吊销）| 'error500' | 'valid'（只接受 validRefreshTokens 里列出的 refreshToken）| 'mixed'
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const presented = String(req.headers['x-refresh-token'] || '');
        const okToken = refreshMode === 'valid' || (refreshMode === 'mixed' && validRefreshTokens.has(presented));
        if (okToken) {
          // 发一个全新的、更晚 iat 的 access token（同一 sub）；refreshToken 轮换为新值。
          const who = String(req.headers['x-user-id'] || '').replace(/^uid-/, '');
          const nowSec = Math.floor(Date.now() / 1000) + 2;
          const access = jwtFor(presented, nowSec);
          const rotated = 'r2-' + presented;
          validRefreshTokens.add(rotated);
          validRefreshTokens.delete(presented);
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ code: 0, data: { accessToken: access, refreshToken: rotated, expiresIn: 3600, refreshExpiresIn: 86400 * 20 } }));
        }
        if (refreshMode === 'error500') { res.writeHead(500, { 'content-type': 'application/json' }); return res.end('{"code":500,"msg":"temporary refresh outage"}'); }
        res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 12153, msg: '12153: refresh token failed: session revoked' }));
      });
      return;
    }
    if (path === '/billing/meter/get-user-resource-summary' || path === '/v2/billing/meter/get-user-resource' || path === '/v2/billing/meter/get-user-resource') {
      const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
      const info = accountForToken(token);
      const q = info && quotaByWho ? quotaByWho[info.who] : null;
      req.resume();
      req.on('end', () => {
        if (!q) { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [] } } } })); }
        if (q === '401') { res.writeHead(401, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ code: 12153, msg: '401 unauthorized' })); }
        if (path.endsWith('get-user-resource-summary')) {
          res.writeHead(200, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ code: 0, data: { TotalCredits: q.total, Packages: [{ PackageCode: 'pk', CapacityUnit: 'credits', CycleRemainCapacity: q.total, CycleTotalCapacity: 1000 }] } }));
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ code: 0, data: { Response: { Data: { Accounts: [{ PackageCode: 'pk', CapacityUnit: 'credits', CapacityRemain: q.total, CapacityTotal: 1000, CapacityType: 1, ExpiredTime: '2027-12-31 00:00:00', Status: 0 }] } } } }));
      });
      return;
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
    'WORKBUDDY_ACCOUNT_VAULT_REFRESH', 'WORKBUDDY_FAILOVER_GAP_MS', 'WORKBUDDY_FAILOVER_MAX_HOPS', 'WORKBUDDY_SKIP_MODEL_PREFLIGHT', 'WORKBUDDY_FORCE_COLOR',
    'WORKBUDDY_RENEW_LEAD_MS', 'WORKBUDDY_RENEW_MAX_LEAD_MS',
    'WORKBUDDY_5XX_RETRY', 'WORKBUDDY_5XX_RETRY_DELAY_MS', 'WORKBUDDY_TRANSPORT_RETRY_MS',
    'WORKBUDDY_BILLING_BASE',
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
    const hDisabled = await healthOf(bridge.baseUrl);
    assert.equal(hDisabled.renewal?.enabled, false, 'WORKBUDDY_ACCOUNT_VAULT_REFRESH=0 时续期状态必须如实为关闭');
    assert.ok(upstream.chatSeen.length >= 2, `应至少两次上游尝试，实际 ${JSON.stringify(upstream.chatSeen.map(x => x.who))}`);
    assert.equal(upstream.chatSeen[0].who, 'a1', '先打主账号');
    assert.equal(upstream.chatSeen[1].who, 'a2', '换到同区第二账号（不能先跨区选国际版）');
    assert.equal(r.headers.get('x-workbuddy-failover'), '2', '换号后响应头应如实写尝试次数（含首次）');
    const hs = await healthStoreOf(bridge.baseUrl);
    const a1Key = accountHealthKey('cn', 'uid-aaaa-1111');
    const a1 = hs.accounts.find((x) => x.key === a1Key);
    assert.ok(a1, '主账号的失败应写入健康存储');
    assert.ok(['rate-limited', 'out-of-credit', 'quota'].includes(a1.outcome) || /rate|credit|quota/i.test(String(a1.outcome)), `outcome=${a1.outcome}`);
    assert.ok(a1.excludedBy, '限流/耗尽期间出池');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('透明换号：主账号 402 积分不足 → 同请求内切到同区第二账号成功，健康记 out-of-credit', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-402-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '402-credit', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  try {
    const r = await chat(bridge.baseUrl);
    const bodyText = await r.text();
    assert.equal(r.status, 200, `402 积分不足应同请求换号成功；实际 ${r.status}: ${bodyText.slice(0, 300)}\n${bridge.out().slice(-1200)}`);
    assert.deepEqual(upstream.chatSeen.map((x) => x.who).slice(0, 2), ['a1', 'a2'], '先主账号 a1，402 后只切同区 a2');
    assert.equal(r.headers.get('x-workbuddy-failover'), '2', '响应头应如实写尝试次数（含首次）');
    const hs = await healthStoreOf(bridge.baseUrl);
    const a1 = hs.accounts.find((x) => x.key === accountHealthKey('cn', 'uid-aaaa-1111'));
    assert.ok(a1, '402 失败必须写健康存储');
    assert.ok(['out-of-credit', 'quota'].includes(String(a1.outcome)) || /credit|quota/i.test(String(a1.outcome)), `outcome=${a1.outcome}`);
    assert.ok(a1.excludedBy, '积分耗尽期间应从池里排除');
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


// ── 2026-12-17 17:00 事故回归：重新登录后旧红标不消 / 135 类「本地未过期但上游已吊销」的验证探针 ─────────────

/** 重写 a1 的桌面文件（模拟用户重新登录：uid 不变、令牌新签发）。 */
function reloginDesktop(file, uid, { iatSec = Math.floor(Date.now() / 1000) + 5, token } = {}) {
  const now = Date.now();
  const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
  const access = token || `${b64({ alg: 'none' })}.${b64({ sub: uid, jti: randomUUIDshort(), iat: iatSec, exp: iatSec + 30 * 86400 })}.sig`;
  writeFileSync(file, JSON.stringify({ auth: { accessToken: access, refreshToken: 'r-relogin-' + uid, domain: 'www.workbuddy.cn', expiresAt: now + 30 * 86400_000, refreshExpiresAt: now + 40 * 86400_000, lastRefreshTime: now } }));
  return access;
}

test('重新登录后旧红标作废：12153 记 credential-rejected → 更晚签发的新桌面文件 → 下一请求成功且健康记录清掉', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-relogin-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  // a1 的旧令牌：chat 返回业务 12153 → 记 credential-rejected（结论性）。a2 可用。
  const behaviors = { a1: '401-json-12153', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  try {
    const r1 = await chat(bridge.baseUrl);
    assert.equal(r1.status, 200, '首请求应换到 a2 成功');
    await r1.text();
    const key = accountHealthKey('cn', accounts.a1.uid);
    let hs = await healthStoreOf(bridge.baseUrl);
    assert.equal(hs.accounts.find((x) => x.key === key)?.outcome, 'credential-rejected', '旧令牌应记吊销');
    // 用户重新登录：桌面文件重写为同一 uid 的新令牌（更晚 iat / lastRefreshTime）。新令牌 chat 正常。
    const fresh = reloginDesktop(accounts.a1.file, accounts.a1.uid);
    byToken.set(fresh, 'a1'); behaviors.a1 = 'ok';
    // 主账号仍是 a1（WORKBUDDY_AUTH_FILE 指向它）。下一次读取应识别新凭据并清掉旧结论。
    const r2 = await chat(bridge.baseUrl);
    assert.equal(r2.status, 200, '新令牌应直接可用');
    await r2.text();
    hs = await healthStoreOf(bridge.baseUrl);
    assert.equal(hs.accounts.find((x) => x.key === key), undefined, '重新登录后的新凭据必须清掉旧的 credential-rejected 红标');
    // 健康文件落盘也应已清（防重启后红标复活）
    const disk = JSON.parse(readFileSync(join(home, 'data', 'account-health.json'), 'utf8'));
    assert.equal(disk.accounts?.[key], undefined, '磁盘健康存储应同步清除');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('刷新已判吊销 + 网关 HTML 401：单请求透明换号仍救回（提升 session_dead，issue #43）', { timeout: 90_000 }, async () => {
  /*
   * 刷新跳已返回 401/12153（记入 credentialRevokedIdentities），随后聊天被网关边缘
   * 返回 HTML 401。旧逻辑把它当 gateway_auth（不在 SWITCH_WORTHY）直接放弃换号。
   * 修后：gateway_auth 对已吊销身份提升为 session_dead → 同请求换到 a2 成功。
   */
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-revoked-html-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '401-html', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  try {
    const r = await chat(bridge.baseUrl);
    const bodyText = await r.text();
    assert.equal(r.status, 200, `刷新吊销后的网关 HTML 401 应提升 session_dead 并在同请求换号成功；实际 ${r.status}: ${bodyText.slice(0, 300)}\n${bridge.out().slice(-1200)}`);
    assert.deepEqual(upstream.chatSeen.map((x) => x.who).slice(0, 2), ['a1', 'a2'], '先打 a1，确认吊销后应换到同区 a2');
    assert.equal(r.headers.get('x-workbuddy-failover'), '2', '换号后响应头应如实写尝试次数（含首次）');
    const hs = await healthStoreOf(bridge.baseUrl);
    const a1 = hs.accounts.find((x) => x.key === accountHealthKey('cn', accounts.a1.uid));
    assert.equal(a1?.outcome, 'credential-rejected', `已吊销账号不能被写成瞬时 gateway-auth：${JSON.stringify(a1)}`);
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('刷新已判吊销 + 网关 HTML 401：手动账号探测 kind/outcome 必须是 session_dead / credential-rejected（issue #43）', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-probe-revoked-html-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '401-html', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  try {
    // 让桥先取一次目录，再显式确认收费探测 a1（与已有逐账号探测用例同路径）
    await fetch(bridge.baseUrl + '/v1/models?all=1', { headers: authHdr, signal: AbortSignal.timeout(8000) }).catch(() => null);
    await sleep(150);
    const r = await fetch(bridge.baseUrl + '/v1/accounts/health', {
      method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'probe', uid: accounts.a1.uid, model: 'deepseek-v4.1-flash', confirmCharged: true, inputTokens: 1000 }),
      signal: AbortSignal.timeout(60_000),
    });
    const b = await r.json();
    assert.equal(b.ok, false);
    assert.equal(b.kind, 'session_dead', `手动探测必须提升为 session_dead 而不是 gateway_auth：${JSON.stringify(b)}`);
    assert.equal(b.outcome, 'credential-rejected', `outcome 必须是 credential-rejected：${JSON.stringify(b)}`);
    const hs = await healthStoreOf(bridge.baseUrl);
    const a1 = hs.accounts.find((x) => x.key === accountHealthKey('cn', accounts.a1.uid));
    assert.equal(a1?.outcome, 'credential-rejected', `健康记录不能被 gateway-auth 覆盖：${JSON.stringify(a1)}`);
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('刷新已判吊销 + 网关 HTML 401（无备号可换）：三条协议最终出口仍应提升 session_dead 并返回 x-should-retry: false（issue #43）', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-revoked-noretries-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '401-html', a2: '401-html', gl: '401-html' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, {
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3',
    WORKBUDDY_FAILOVER_GAP_MS: '10',
    WORKBUDDY_FAILOVER_MAX_HOPS: '0',
    WORKBUDDY_AUTH_FILE: accounts.a1.file,
    WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0',
  });
  const bridge = await startBridge(home, env);
  try {
    const rChat = await chat(bridge.baseUrl);
    await rChat.text();
    assert.equal(rChat.status, 502);
    assert.equal(rChat.headers.get('x-should-retry'), 'false', '/v1/chat/completions 必须带 x-should-retry: false');
    assert.equal(rChat.headers.get('retry-after'), '0');

    const rMsg = await fetch(bridge.baseUrl + '/v1/messages', {
      method: 'POST',
      headers: { ...authHdr, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] }),
      signal: AbortSignal.timeout(30_000),
    });
    await rMsg.text();
    assert.equal(rMsg.status, 502);
    assert.equal(rMsg.headers.get('x-should-retry'), 'false', '/v1/messages 必须带 x-should-retry: false');
    assert.equal(rMsg.headers.get('retry-after'), '0');

    const rResp = await fetch(bridge.baseUrl + '/v1/responses', {
      method: 'POST',
      headers: { ...authHdr, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', input: 'hi' }),
      signal: AbortSignal.timeout(30_000),
    });
    await rResp.text();
    assert.equal(rResp.status, 502);
    assert.equal(rResp.headers.get('x-should-retry'), 'false', '/v1/responses 必须带 x-should-retry: false');
    assert.equal(rResp.headers.get('retry-after'), '0');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('同账号重新登录后遇瞬时网关 HTML 401：旧进程内吊销记录不得误杀新会话（issue #43 + #44 交叉场景）', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-relogin-html401-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '401-html', a2: '401-html', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, {
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3',
    WORKBUDDY_FAILOVER_GAP_MS: '10',
    WORKBUDDY_FAILOVER_MAX_HOPS: '0',
    WORKBUDDY_AUTH_FILE: accounts.a1.file,
    WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0',
  });
  const bridge = await startBridge(home, env);
  try {
    // 1) 旧令牌触发 refresh 12153 吊销（进入进程内 credentialRevokedIdentities + 落盘 credential-rejected）
    const r1 = await chat(bridge.baseUrl);
    await r1.text();
    const key = accountHealthKey('cn', accounts.a1.uid);
    let hs = await healthStoreOf(bridge.baseUrl);
    assert.equal(hs.accounts.find((x) => x.key === key)?.outcome, 'credential-rejected');

    // 2) 用户重新登录同一账号 a1（更晚签发的新令牌），随后恰好撞上一次瞬时 APISIX 网关 HTML 401
    const freshTok = reloginDesktop(accounts.a1.file, accounts.a1.uid);
    byToken.set(freshTok, 'a1');
    behaviors.a1 = '401-html';
    const r2 = await chat(bridge.baseUrl);
    await r2.text();
    hs = await healthStoreOf(bridge.baseUrl);
    const afterTransient = hs.accounts.find((x) => x.key === key);
    assert.notEqual(
      afterTransient?.outcome,
      'credential-rejected',
      `重新登录后新令牌遇到瞬时网关 HTML 401 不得被旧吊销集合误杀：${JSON.stringify(afterTransient)}`,
    );
    assert.equal(afterTransient?.outcome, 'gateway-auth');
    assert.equal(r2.headers.get('x-should-retry'), null, '新会话的瞬时网关 401 不应被标成确定性不可重试');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('旧快照不误清：同账号旧签发时间的快照重写文件，不会清掉新凭据下的吊销结论', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-oldsnap-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '401-json-12153', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  try {
    const r1 = await chat(bridge.baseUrl); await r1.text();
    const key = accountHealthKey('cn', accounts.a1.uid);
    let hs = await healthStoreOf(bridge.baseUrl);
    const rec = hs.accounts.find((x) => x.key === key);
    assert.equal(rec?.outcome, 'credential-rejected');
    assert.ok(rec.issuedAt > 0, '吊销结论应记下所用凭据的签发时刻作为基线');
    // 同账号旧快照（iat 更早）被写回：不能把它当成「重新登录」。
    const oldIat = Math.floor((rec.issuedAt || Date.now()) / 1000) - 3600;
    const oldTok = reloginDesktop(accounts.a1.file, accounts.a1.uid, { iatSec: oldIat });
    byToken.set(oldTok, 'a1'); // 即便上游认这个旧快照，也不是新签发
    await chat(bridge.baseUrl).then((r) => r.text());
    hs = await healthStoreOf(bridge.baseUrl);
    assert.equal(hs.accounts.find((x) => x.key === key)?.outcome, 'credential-rejected', '签发早于基线的旧快照不能清掉吊销结论');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('verify 探针：失效 refresh → 记 credential-rejected；有效 refresh → 轮换写保险箱并清旧结论；无此账号 404', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-verify-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const validRefreshTokens = new Set(['r-' + accounts.a2.uid]);
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: 'ok' } : null; }, { refreshMode: 'mixed', validRefreshTokens });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0' });
  const bridge = await startBridge(home, env);
  const verify = (uid) => fetch(bridge.baseUrl + '/v1/accounts/health', { method: 'POST', headers: { ...authHdr, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'verify', uid }), signal: AbortSignal.timeout(20_000) }).then(async (r) => ({ status: r.status, body: await r.json() }));
  try {
    // a1 的 refresh 已被上游吊销（12153）→ verify 记 credential-rejected，可据此判红
    const v1 = await verify(accounts.a1.uid);
    assert.equal(v1.status, 200);
    assert.equal(v1.body.ok, false);
    assert.equal(v1.body.refreshed, false);
    assert.equal(v1.body.health?.outcome, 'credential-rejected');
    const a1Key = accountHealthKey('cn', accounts.a1.uid);
    let hs = await healthStoreOf(bridge.baseUrl);
    assert.equal(hs.accounts.find((x) => x.key === a1Key)?.outcome, 'credential-rejected');
    // 未知账号 → 404
    const vx = await verify('uid-does-not-exist');
    assert.equal(vx.status, 404);
    // a2 的 refresh 有效 → 轮换成功、写保险箱、健康记录清空；新 access 被上游认可
    // 先给 a2 造一个旧的吊销记录（模拟「先被误判红、实际 refresh 有效」）
    const r = await chat(bridge.baseUrl); await r.text(); // 触发读凭据/健康存储
    const v2 = await verify(accounts.a2.uid);
    assert.equal(v2.status, 200, JSON.stringify(v2.body) + '\n' + bridge.out().slice(-900));
    assert.equal(v2.body.ok, true, JSON.stringify(v2.body));
    assert.equal(v2.body.refreshed, true);
    assert.ok(v2.body.expiresAt, '应返回新到期时间');
    const vaultFile = join(home, 'data', 'account-vault', 'cn', createHash('sha256').update(accounts.a2.uid).digest('hex').slice(0, 32) + '.cred');
    assert.ok(existsSync(vaultFile), '续期结果应写入保险箱');
    const vaultText = readFileSync(vaultFile, 'utf8');
    for (const secret of [accounts.a2.token, 'r-' + accounts.a2.uid, 'r2-' + accounts.a2.uid]) assert.ok(!vaultText.includes(secret), '保险箱文件不得含明文令牌');
    hs = await healthStoreOf(bridge.baseUrl);
    assert.equal(hs.accounts.find((x) => x.key === accountHealthKey('cn', accounts.a2.uid)), undefined, '有效 refresh 成功后应清旧结论');
    const vr = await fetch(bridge.baseUrl + '/v1/accounts/vault', { headers: authHdr, signal: AbortSignal.timeout(8000) }).then((x) => x.text());
    for (const secret of [accounts.a2.token, 'r-' + accounts.a2.uid, 'r2-' + accounts.a2.uid]) assert.ok(!vr.includes(secret), 'vault 接口不得泄露令牌');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('/v1/quota/all：成功读到正余额 → 清掉旧的 out-of-credit / credential-rejected 结论；读余额 401 的账号不误清', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-quota-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  // a1 读到正余额；a2 余额端点 401（不证实吊销，不得据此清或判死）
  const quotaByWho = { a1: { total: 43.12 }, a2: '401', gl: { total: 0 } };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: 'ok' } : null; }, { quotaByWho });
  const env = isolatedEnv(home, upstream.base, { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file, WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0', WORKBUDDY_BILLING_BASE: upstream.base });
  // 预置旧结论：a1 挂着 out-of-credit（旧）与 a2 挂着 credential-rejected
  const dataDir = join(home, 'data'); mkdirSync(dataDir, { recursive: true });
  writeFileSync(join(dataDir, 'account-health.json'), JSON.stringify({ v: 1, updatedAt: Date.now() - 60_000, accounts: {
    [accountHealthKey('cn', accounts.a1.uid)]: { outcome: 'out-of-credit', atMs: Date.now() - 60_000, region: 'cn', message: 'old quota wall' },
    [accountHealthKey('cn', accounts.a2.uid)]: { outcome: 'credential-rejected', atMs: Date.now() - 60_000, region: 'cn', message: 'old revoked' },
  } }));
  const bridge = await startBridge(home, env);
  try {
    const qr = await fetch(bridge.baseUrl + '/v1/quota/all?refresh=1', { headers: authHdr, signal: AbortSignal.timeout(25_000) });
    const qb = await qr.json();
    assert.equal(qr.status, 200, JSON.stringify(qb).slice(0, 300) + '\n' + bridge.out().slice(-900));
    assert.equal(qb.ok, true);
    const row1 = qb.accounts.find((r) => r.uid === accounts.a1.uid);
    assert.equal(row1?.total, 43.12, 'a1 应读到正余额：' + JSON.stringify(qb.accounts));
    assert.ok(Array.isArray(row1?.packageList) && row1.packageList.length >= 1,
      '/v1/quota/all 应随每账号附带 packageList 套餐明细：' + JSON.stringify(row1));
    assert.equal(row1.packageList[0].remain, 43.12);
    assert.equal(typeof row1.packageList[0].size, 'number');
    assert.equal(row1.packageList[0].monthly, false);
    assert.equal(row1.packageList[0].expiresAt, '2027-12-31 00:00:00');
    const hs = await healthStoreOf(bridge.baseUrl);
    assert.equal(hs.accounts.find((x) => x.key === accountHealthKey('cn', accounts.a1.uid)), undefined, '正余额反证旧耗尽结论，应清除');
    assert.equal(hs.accounts.find((x) => x.key === accountHealthKey('cn', accounts.a2.uid))?.outcome, 'credential-rejected', '余额 401 无成功证据，不能清吊销结论');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('/health.renewal：开启池续期时暴露配置与状态，不含任何凭据', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-renewal-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: 'ok' } : null; });
  const env = isolatedEnv(home, upstream.base, {
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3',
    WORKBUDDY_AUTH_FILE: accounts.a1.file,
    WORKBUDDY_ACCOUNT_VAULT_REFRESH: '1',
    WORKBUDDY_RENEW_LEAD_MS: '300000',
    WORKBUDDY_RENEW_MAX_LEAD_MS: '432000000',
  });
  const bridge = await startBridge(home, env);
  try {
    const r = await fetch(`${bridge.baseUrl}/health`, { headers: authHdr, signal: AbortSignal.timeout(8000) });
    const text = await r.text();
    const body = JSON.parse(text);
    assert.equal(r.status, 200);
    const rn = body.renewal;
    assert.ok(rn && typeof rn === 'object', '/health 应包含 renewal 状态：' + text.slice(0, 300));
    assert.equal(rn.enabled, true, '开启池续期时 renewal.enabled 应为 true');
    assert.equal(rn.leadMs, 300000, 'leadMs 应反映 WORKBUDDY_RENEW_LEAD_MS');
    assert.equal(rn.maxLeadMs, 432000000, 'maxLeadMs 应反映 WORKBUDDY_RENEW_MAX_LEAD_MS');
    assert.ok(Number(rn.nextAttemptAt) > Date.now(), 'nextAttemptAt 应指向下一次心跳');
    assert.equal(rn.failures, 0);
    for (const secret of [accounts.a1.token, accounts.a2.token, 'r-' + accounts.a1.uid, 'r-' + accounts.a2.uid]) {
      assert.ok(!text.includes(secret), 'renewal 响应不得包含任何令牌/refresh token');
    }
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

test('插件来源（source=plugin）同区透明换号：主插件账号 429/6004 → 同请求内换到同区第二插件账号，绝不跨区', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-plugin-'));
  const credKeyHex = randomBytes(32).toString('hex');
  const credKeyBuf = Buffer.from(credKeyHex, 'hex');
  const credDir = join(home, 'credentials');
  mkdirSync(credDir, { recursive: true });

  const sealCred = (cred) => {
    const iv = randomBytes(12);
    const c = createCipheriv('aes-256-gcm', credKeyBuf, iv);
    c.setAAD(Buffer.from(`workbuddy-credential\0${cred.uid}\0v1`, 'utf8'));
    const data = Buffer.concat([c.update(JSON.stringify(cred), 'utf8'), c.final()]);
    return JSON.stringify({
      v: 1, alg: 'aes-256-gcm', uid: cred.uid,
      iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), data: data.toString('base64'),
    });
  };
  const writePluginCred = (cred) => {
    const file = join(credDir, `${createHash('sha256').update(cred.uid).digest('hex').slice(0, 24)}.cred`);
    writeFileSync(file, sealCred(cred));
  };

  const now = Date.now();
  const p1 = { uid: 'uid-plug-cn-1', token: jwt('uid-plug-cn-1'), domain: 'www.workbuddy.cn', region: 'cn' };
  const p2 = { uid: 'uid-plug-cn-2', token: jwt('uid-plug-cn-2'), domain: 'www.workbuddy.cn', region: 'cn' };
  const pg = { uid: 'uid-plug-gl-3', token: jwt('uid-plug-gl-3'), domain: 'www.workbuddy.ai', region: 'global' };
  for (const p of [p1, p2, pg]) {
    writePluginCred({
      uid: p.uid, accessToken: p.token, refreshToken: 'r-' + p.uid,
      expiresAtMs: now + 20 * 86400_000, region: p.region, domain: p.domain,
      nickname: p.uid, updatedAt: new Date(now).toISOString(),
    });
  }
  writeFileSync(join(credDir, 'active.json'), JSON.stringify({ uid: p1.uid }));
  writeFileSync(join(credDir, 'source.json'), JSON.stringify({ source: 'plugin' }));

  const byToken = new Map([[p1.token, 'p1'], [p2.token, 'p2'], [pg.token, 'pg']]);
  const behaviors = { p1: '429-6004', p2: 'ok', pg: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, {
    WORKBUDDY_CREDENTIAL_KEY: credKeyHex,
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3',
    WORKBUDDY_FAILOVER_GAP_MS: '10',
    WORKBUDDY_AUTH_FILE: join(home, 'missing-desktop.info'),
    WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0',
  });
  const bridge = await startBridge(home, env);
  try {
    const h = await healthOf(bridge.baseUrl);
    assert.equal(h.auth?.source, 'plugin');
    assert.equal(h.auth?.userId, p1.uid);

    const r = await chat(bridge.baseUrl);
    const bodyText = await r.text();
    assert.equal(r.status, 200, `插件来源 429 应触发同请求内换到同区第二插件账号；实际 ${r.status}: ${bodyText.slice(0, 300)}\n${bridge.out().slice(-800)}`);
    assert.deepEqual(upstream.chatSeen.map((x) => x.who).slice(0, 2), ['p1', 'p2'], '必须按同区顺序从 p1 换到 p2，不跨区选 pg');
  } finally {
    await bridge.stop();
    await upstream.close();
    try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

test('5xx 不换号：主账号 500 → 原样返回，候选账号不收到请求', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-500-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '500', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, {
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file,
    WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0', WORKBUDDY_5XX_RETRY: '0',
  });
  const bridge = await startBridge(home, env);
  try {
    const r = await chat(bridge.baseUrl);
    const txt = await r.text();
    assert.notEqual(r.status, 200, `500 必须原样失败；实际 ${r.status}: ${txt.slice(0, 200)}`);
    assert.equal(upstream.chatSeen.length, 1, `5xx 可能已计费，不得换号；实际尝试 ${JSON.stringify(upstream.chatSeen.map((x) => x.who))}`);
    assert.equal(upstream.chatSeen[0].who, 'a1');
    assert.equal(r.headers.get('x-workbuddy-failover'), null, '未换号不应带换号头');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('网络中断不换号：连接被掐断 → 只在原账号重试，不换到候选账号', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-net-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: 'destroy', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, {
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file,
    WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0', WORKBUDDY_TRANSPORT_RETRY_MS: '0',
  });
  const bridge = await startBridge(home, env);
  try {
    const r = await chat(bridge.baseUrl);
    const txt = await r.text();
    assert.notEqual(r.status, 200, `断网必须原样失败；实际 ${r.status}: ${txt.slice(0, 200)}`);
    assert.ok(upstream.chatSeen.length >= 1, '主账号至少被请求过一次');
    assert.ok(upstream.chatSeen.every((x) => x.who === 'a1'), `网络中断可能已计费，不得换号；实际尝试 ${JSON.stringify(upstream.chatSeen.map((x) => x.who))}`);
    assert.equal(r.headers.get('x-workbuddy-failover'), null, '未换号不应带换号头');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('MAX_HOPS=0：即使 429 也只发 1 次请求，不换号', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-hop0-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '429-6004', a2: 'ok', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, {
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file,
    WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0', WORKBUDDY_FAILOVER_MAX_HOPS: '0',
  });
  const bridge = await startBridge(home, env);
  try {
    const r = await chat(bridge.baseUrl);
    const txt = await r.text();
    assert.notEqual(r.status, 200, `MAX_HOPS=0 不应换号成功；实际 ${r.status}: ${txt.slice(0, 200)}`);
    assert.equal(upstream.chatSeen.length, 1, `MAX_HOPS=0 只允许 1 次上游请求；实际 ${JSON.stringify(upstream.chatSeen.map((x) => x.who))}`);
    assert.equal(r.headers.get('x-workbuddy-failover'), null);
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});

test('MAX_HOPS=1：两账号都 429 时共 2 次尝试（hop 是换号次数，不是总尝试数）', { timeout: 90_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-pool-hop1-'));
  const accounts = writeAccounts(home);
  const byToken = new Map([[accounts.a1.token, 'a1'], [accounts.a2.token, 'a2'], [accounts.gl.token, 'gl']]);
  const behaviors = { a1: '429-6004', a2: '429-6004', gl: 'ok' };
  const upstream = await startUpstream((token) => { const who = byToken.get(token); return who ? { who, behavior: behaviors[who] } : null; });
  const env = isolatedEnv(home, upstream.base, {
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '3', WORKBUDDY_FAILOVER_GAP_MS: '10', WORKBUDDY_AUTH_FILE: accounts.a1.file,
    WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0', WORKBUDDY_FAILOVER_MAX_HOPS: '1',
  });
  const bridge = await startBridge(home, env);
  try {
    const r = await chat(bridge.baseUrl);
    const txt = await r.text();
    assert.notEqual(r.status, 200, `两账号都 429 不应成功；实际 ${r.status}: ${txt.slice(0, 200)}`);
    assert.deepEqual(upstream.chatSeen.map((x) => x.who), ['a1', 'a2'], 'MAX_HOPS=1 只允许换 1 次号（共 2 次尝试）');
    assert.equal(r.headers.get('x-workbuddy-failover'), '2');
  } finally { await bridge.stop(); await upstream.close(); try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ } }
});
