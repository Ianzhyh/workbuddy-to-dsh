/**
 * 「上游已经拒绝这份登录」的桥侧契约（起真桥 + 本地打桩上游，绝不碰真实账号）。
 *
 * 复现 2026-12-17 13:19 的线上事故：
 *   1. 桌面登录文件本地仍未过期（JWT exp 还有 ~27 天），但上游对所有接口回 401；
 *   2. 桥在 401 后按「Bearer refresh token」调刷新端点，真实网关只认
 *      `X-Refresh-Token` 头，于是永远返回 10001:refreshToken is empty —— 刷新必败；
 *   3. 最终 /health.rateLimit 里没有任何「当前登录失效」的信号，自动换号看门狗
 *      不会切号，界面只看到「使用中」的账号反复报「API 钥匙无效」。
 *
 * 这里钉住三件事：
 *   A. 修好桌面续期协议头后，401 → 刷新成功 → 用新令牌重试成功；
 *   B. 刷新仍失败（refresh 回 12153 session revoked）时，/health.rateLimit 出现
 *      `credentialInvalid`，且同一账号随后一次成功调用会立刻清掉这个记录；
 *   C. 上游请求带 `X-Refresh-Token` + `X-Auth-Refresh-Source: workbuddy`（国内版）。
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
import { createConnection } from 'node:net';
import { pickBridgePort, reserveBridgePort, isPortInUseError } from '../tools/dev/bridge-ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, 'workbuddy-bridge.mjs');
const TOKEN = 'test-token-cred-invalid';

function jwt(sub, nonce = 'old') {
  const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ sub, jti: nonce, exp: Math.floor(Date.now() / 1000) + 86_400 })}.sig`;
}
const auth = { authorization: `Bearer ${TOKEN}` };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(fn, ms, label) {
  const deadline = Date.now() + ms;
  let last;
  while (Date.now() < deadline) {
    try { last = await fn(); if (last) return last; } catch { /* retry */ }
    await sleep(120);
  }
  throw new Error(`等待超时：${label}（最后结果 ${JSON.stringify(last)}）`);
}

/** 打桩上游：403/401/200 由 token 决定；记录刷新请求头。 */
async function startUpstream({ deadTokens = [], refreshHandler }) {
  const chatAuths = [];
  const refreshRequests = [];
  const srv = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path === '/v2/chat/completions') {
      const authHeader = req.headers.authorization || req.headers.Authorization || '';
      chatAuths.push(authHeader);
      const token = String(authHeader).replace(/^Bearer\s+/i, '');
      if (deadTokens.includes(token)) return res.writeHead(401, { 'content-type': 'text/html' }).end('<html><title>401 Authorization Required</title></html>');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1,"total_tokens":2}}\n\n');
      return res.end('data: [DONE]\n\n');
    }
    if (path === '/v2/plugin/auth/token/refresh') {
      refreshRequests.push({ headers: req.headers });
      return refreshHandler(req, res, refreshRequests.length);
    }
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return {
    base: `http://127.0.0.1:${srv.address().port}`,
    chatAuths,
    refreshRequests,
    close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }),
  };
}

function cleanEnv(home, upstreamBase) {
  const inherited = { ...process.env };
  for (const k of [
    'WORKBUDDY_AUTH_DIR', 'WORKBUDDY_AUTH_FILE', 'WORKBUDDY_AUTH_FILE_FOLLOW', 'WORKBUDDY_AUTH_FOLLOW_UID',
    'WORKBUDDY_ACCOUNT_ARCHIVE_DIR', 'WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS', 'WORKBUDDY_ACCOUNT_ARCHIVE_WATCH',
    'WORKBUDDY_DATA_DIR', 'WORKBUDDY_CREDENTIAL_DIR', 'WORKBUDDY_CREDENTIAL_KEY', 'WORKBUDDY_CREDENTIAL_STORE',
    'WORKBUDDY_CREDENTIAL_SOURCE', 'WORKBUDDY_RATE_LIMIT_WINDOW_MS', 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER',
    'WORKBUDDY_AUTO_CHECKIN', 'WORKBUDDY_ACCOUNT_ARCHIVE', 'WORKBUDDY_SKIP_MODEL_PREFLIGHT',
  ]) delete inherited[k];
  return {
    ...inherited,
    WORKBUDDY_HOST: '127.0.0.1',
    WORKBUDDY_LOCAL_TOKEN: TOKEN,
    USERPROFILE: home, HOME: home, LOCALAPPDATA: join(home, 'AppData', 'Local'),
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
  };
}

/** 让内核挑一个当前空闲的回环端口（listen 0 后立即释放；随后桥马上绑定）。 */
async function freePort() {
  const { createServer } = await import('node:net');
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function startIsolatedBridge({ upstreamBase, authDoc }) {
  const home = mkdtempSync(join(tmpdir(), 'wb-cred-invalid-'));
  const authDir = join(home, 'auth');
  mkdirSync(authDir, { recursive: true });
  const authFile = join(authDir, 'workbuddy-desktop.info');
  writeFileSync(authFile, JSON.stringify(authDoc));
  const env = cleanEnv(home, upstreamBase);
  let port = await reserveBridgePort();
  const child = spawn(process.execPath, [BRIDGE], {
    cwd: home,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, WORKBUDDY_PORT: String(port), WORKBUDDY_AUTH_FILE: authFile },
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(`桥提前退出：${out.slice(-1400)}`);
      const r = await fetch(`${baseUrl}/health`, { headers: auth, signal: AbortSignal.timeout(1500) });
      const b = await r.json();
      return b && Number(b.pid) === Number(child.pid) ? b : false;
    }, 20_000, `bridge ready:${port}`);
  } catch (e) {
    child.kill();
    throw e;
  }
  return {
    baseUrl, home, authFile,
    out: () => out,
    stop: () => new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode) { resolve(); return; }
      child.once('exit', resolve);
      child.kill();
      setTimeout(resolve, 3000);
    }),
    cleanup: () => { try { rmSync(home, { recursive: true, force: true }); } catch { /* 句柄 */ } },
  };
}


const chat = (baseUrl) => fetch(`${baseUrl}/v1/chat/completions`, {
  method: 'POST',
  headers: { ...auth, 'content-type': 'application/json' },
  body: JSON.stringify({ model: 'stub-model', stream: false, messages: [{ role: 'system', content: 'You are helpful.' }, { role: 'user', content: 'hi' }] }),
  signal: AbortSignal.timeout(20_000),
});
const healthOf = async (baseUrl) => (await (await fetch(`${baseUrl}/health`, { headers: auth, signal: AbortSignal.timeout(8000) })).json());

test('桌面续期：401 后按 X-Refresh-Token / X-Auth-Refresh-Source 刷新成功，并用新令牌重试成功', { timeout: 60_000 }, async () => {
  const uid = 'aaaaaaaa-1111-4111-8111-111111111111';
  const oldAccess = jwt(uid, 'old');
  const newAccess = jwt(uid, 'new');
  const upstream = await startUpstream({
    deadTokens: [oldAccess],
    refreshHandler(req, res, n) {
      if (req.headers['x-refresh-token'] === 'desktop-refresh-1') {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          code: 0, data: { accessToken: newAccess, refreshToken: 'desktop-refresh-2', expiresIn: 3600, refreshExpiresIn: 86400 },
        }));
      }
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 10001, msg: 'refreshToken is empty' }));
    },
  });
  const bridge = await startIsolatedBridge({
    upstreamBase: upstream.base,
    authDoc: { auth: { accessToken: oldAccess, refreshToken: 'desktop-refresh-1', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 30 * 86_400_000 }, account: { uid, uin: '330101979999', nickname: 'stub' } },
  });
  try {
    const first = await chat(bridge.baseUrl);
    assert.equal(first.status, 200, `401 刷新成功后重试应 200（桥输出：${bridge.out().slice(-1200)}）`);
    assert.equal(upstream.refreshRequests.length, 1, '应只刷新一次');
    const h = upstream.refreshRequests[0].headers;
    assert.equal(h['x-refresh-token'], 'desktop-refresh-1', '桌面续期必须把 refresh token 放进 X-Refresh-Token 头（否则真实网关回 10001 refreshToken is empty）');
    assert.equal(h['x-auth-refresh-source'], 'plugin', '官方 5.13.2 刷新来源头固定为 plugin');
    assert.equal(h['x-product'], 'SaaS', '官方刷新请求 X-Product 为 SaaS');
    assert.notEqual(h.authorization, 'Bearer desktop-refresh-1', '绝不能把 refreshToken 放进 Authorization 头');
    assert.ok(upstream.chatAuths.includes(`Bearer ${newAccess}`), '重试必须带刷新后的新 access token');
    assert.ok(upstream.chatAuths.includes(`Bearer ${oldAccess}`), '最初那次应带旧令牌并被 401');
    // 刷新结果应被缓存（桥自己的加密续期缓存），否则重启桥又拿旧令牌
    const health = await healthOf(bridge.baseUrl);
    assert.ok(!health.rateLimit?.credentialInvalid, '刷新成功并重试成功后不应留下「登录失效」记录');
  } finally {
    await bridge.stop(); await upstream.close(); bridge.cleanup();
  }
});

test('凭证失效：刷新也失败（session revoked）时 /health.rateLimit.credentialInvalid 给出信号；同账号一旦成功立即清除', { timeout: 60_000 }, async () => {
  const uid = 'bbbbbbbb-2222-4222-8222-222222222222';
  const deadAccess = jwt(uid, 'dead');
  const goodAccess = jwt(uid, 'good');
  const upstream = await startUpstream({
    deadTokens: [deadAccess],
    refreshHandler(req, res) {
      if (req.headers['x-refresh-token'] === 'dead-refresh') {
        return res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 12153, msg: '12153:refresh token failed:idsvc token: invalid_grant: session revoked (http 401)' }));
      }
      if (req.headers['x-refresh-token'] === 'good-refresh') {
        return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 0, data: { accessToken: goodAccess, refreshToken: 'good-refresh-2', expiresIn: 3600 } }));
      }
      res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 10001, msg: 'refreshToken is empty' }));
    },
  });
  const bridge = await startIsolatedBridge({
    upstreamBase: upstream.base,
    authDoc: { auth: { accessToken: deadAccess, refreshToken: 'dead-refresh', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 26 * 86_400_000 }, account: { uid, uin: '330154499999', nickname: 'stub-dead' } },
  });
  try {
    // 本地看起来 token 还剩 26 天；请求上游 401，刷新（带了正确头）仍被拒绝
    const res = await chat(bridge.baseUrl);
    assert.ok([401, 502].includes(res.status), `刷新失败后应明确报鉴权失败（实际 ${res.status}）`);
    const resBody = await res.text();
    assert.match(resBody, /login expired|relogin|re-login|401/i, `错误体要指向登录失效：${resBody.slice(0,200)}`);
    const h = await healthOf(bridge.baseUrl);
    assert.equal(h.auth?.userId, uid, '桥还在使用这个已失效的登录');
    assert.ok(h.rateLimit?.credentialInvalid, `/health.rateLimit 必须带 credentialInvalid（实际 rateLimit=${JSON.stringify(h.rateLimit)}）`);
    assert.equal(h.rateLimit.credentialInvalid.model, 'stub-model');
    assert.ok(h.rateLimit.credentialInvalid.lastAt, '要带 lastAt 供面板显示');
    assert.equal(upstream.refreshRequests[0].headers['x-refresh-token'], 'dead-refresh', '刷新请求头必须修好（否则真实世界根本走不到 12153 这一步，就被 10001 拦了）');

    // 同一个账号重新登录 / 会话恢复：原地换上新令牌（同 uid，排除「切账号导致身份重置清空」的干扰）
    const before = JSON.parse((await import('node:fs')).readFileSync(bridge.authFile, 'utf8'));
    writeFileSync(bridge.authFile, JSON.stringify({
      ...before,
      auth: { ...before.auth, accessToken: goodAccess, refreshToken: 'good-refresh', expiresAt: Date.now() + 30 * 86_400_000 },
    }));
    const ok = await chat(bridge.baseUrl);
    assert.equal(ok.status, 200, '恢复后的请求必须成功');
    const h2 = await healthOf(bridge.baseUrl);
    assert.equal(h2.auth?.userId, uid, '还是同一账号');
    assert.equal(h2.rateLimit?.credentialInvalid, undefined,
      '同一账号一旦有请求成功，必须立刻清掉 credentialInvalid（否则切回来/重登后看门狗还会误以为它死了）');
  } finally {
    await bridge.stop(); await upstream.close(); bridge.cleanup();
  }
});

// 文件级收尾：即使某个用例在 try 之前抛错，也不留下监听 socket / 子进程导致 node --test 挂住。
test.after(async () => { await new Promise((r) => setTimeout(r, 50)); });
