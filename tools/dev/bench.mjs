#!/usr/bin/env node
/**
 * 可复跑的四项基准（零依赖、全部隔离在临时目录，不碰真实账号/真实上游）：
 *   1. bridge_startup_ms      spawn 桥 → /health 返回同一个 pid
 *   2. first_token_ms         POST /v1/chat/completions(stream) → 客户端收到第一块 SSE
 *      bridge_ttfb_overhead   first_token_ms - 打桩上游写下第一块的时刻（同机 Date.now）
 *   3. stream_forward_ms      最后一块 SSE 到达 - 上游写完 [DONE]
 *   4. console_startup_ms     spawn 控制台 → /api/version 就绪
 *      console_doc_ms         GET / 的耗时与字节数
 *      console_first_batch_ms 首屏 API 并发批（带面板头）耗时
 *
 * 用法：node tools/dev/bench.mjs [--runs 3] [--out path.json]
 * 口径：打桩上游固定首块延迟 150ms，随后每 30ms 一块共 5 块，最后 [DONE]；
 *       仅用于同一台机器上改动前后对比，不作为绝对性能承诺。
 */
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const BRIDGE = join(ROOT, 'bridge', 'workbuddy-bridge.mjs');
const CONSOLE = join(ROOT, 'dashboard', 'server.mjs');
const TOKEN = 'bench-local-token-0001';
const AUTH = { authorization: `Bearer ${TOKEN}` };
const PANEL = { 'x-workbuddy-panel': '1' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function arg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : fallback;
}
const RUNS = Math.max(1, Number(arg('--runs', '3')) || 3);
const OUT = arg('--out', '');

function jwt(sub) {
  const b64 = (o) => Buffer.from(JSON.stringify(o), 'utf8').toString('base64url');
  return `${b64({ alg: 'none' })}.${b64({ sub, jti: randomBytes(6).toString('hex'), exp: Math.floor(Date.now() / 1000) + 30 * 86400 })}.sig`;
}

async function freePort() {
  const { createServer: createNet } = await import('node:net');
  return new Promise((resolve, reject) => {
    const s = createNet();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

function isolatedEnv(home, extra = {}) {
  const inherited = { ...process.env };
  for (const key of Object.keys(inherited)) {
    if (/^(WORKBUDDY_|CODEBUDDY_|DASHBOARD_|DSH_)/.test(key)) delete inherited[key];
  }
  return {
    ...inherited,
    USERPROFILE: home,
    HOME: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    WORKBUDDY_HOST: '127.0.0.1',
    WORKBUDDY_LOCAL_TOKEN: TOKEN,
    WORKBUDDY_AUTH_DIR: join(home, 'auth'),
    WORKBUDDY_AUTH_FILE: join(home, 'auth', 'workbuddy-desktop.info'),
    WORKBUDDY_DATA_DIR: join(home, 'data'),
    WORKBUDDY_CREDENTIAL_DIR: join(home, 'credentials'),
    WORKBUDDY_CREDENTIAL_STORE: 'file',
    WORKBUDDY_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
    WORKBUDDY_USAGE_FILE: join(home, 'usage.jsonl'),
    WORKBUDDY_MEDIA_STORE_FILE: join(home, 'media.json'),
    WORKBUDDY_MODELS_DEFAULT_FILE: join(home, 'models-default.json'),
    WORKBUDDY_ACCOUNT_HEALTH_FILE: join(home, 'account-health.json'),
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '0',
    WORKBUDDY_ACCOUNT_ARCHIVE: '0',
    WORKBUDDY_AUTO_CHECKIN: '0',
    WORKBUDDY_ACCOUNT_VAULT_REFRESH: '0',
    WORKBUDDY_SKIP_MODEL_PREFLIGHT: '1',
    WORKBUDDY_LOG: '0',
    ...extra,
  };
}

function writeAccount(home) {
  const authDir = join(home, 'auth');
  mkdirSync(authDir, { recursive: true });
  const now = Date.now();
  writeFileSync(join(authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: {
      accessToken: jwt('uid-bench'), refreshToken: 'r-uid-bench', domain: 'www.workbuddy.cn',
      expiresAt: now + 20 * 86400_000, refreshExpiresAt: now + 25 * 86400_000,
      lastRefreshTime: Math.floor(now / 1000),
    },
    account: { uid: 'uid-bench', uin: '9990001', nickname: 'bench' },
  }));
}

async function startUpstream({ firstDelay = 150, chunkGap = 30, chunks = 5 } = {}) {
  const state = { chats: [] };
  const server = createServer((req, res) => {
    const path = new URL(req.url, 'http://127.0.0.1').pathname;
    if (path === '/v2/chat/completions') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const rec = { requestAt: Date.now(), firstWriteAt: 0, endAt: 0 };
        state.chats.push(rec);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' });
        let i = 0;
        const emit = () => {
          if (i === 0) rec.firstWriteAt = Date.now();
          if (i < chunks) {
            res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `c${i}` } }] })}\n\n`);
            i += 1;
            setTimeout(emit, chunkGap);
            return;
          }
          res.write('data: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\n');
          res.write('data: [DONE]\n\n');
          rec.endAt = Date.now();
          res.end();
        };
        setTimeout(emit, firstDelay);
      });
      return;
    }
    if (path.startsWith('/billing/') || path.startsWith('/v2/billing/')) {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"code":0,"data":{"Response":{"Data":{"Accounts":[]}},"TotalCredits":0,"Packages":[]}}');
      });
      return;
    }
    req.resume();
    res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${server.address().port}`, state, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

async function startBridge(home, upstreamBase) {
  const port = await freePort();
  const child = spawn(process.execPath, [BRIDGE], {
    cwd: home,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: isolatedEnv(home, {
      WORKBUDDY_PORT: String(port),
      CODEBUDDY_ENDPOINT: upstreamBase,
      WORKBUDDY_BILLING_BASE: upstreamBase,
    }),
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const baseUrl = `http://127.0.0.1:${port}`;
  const spawnedAt = Date.now();
  const deadline = spawnedAt + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`bridge exited early: ${out.slice(-600)}`);
    try {
      const r = await fetch(`${baseUrl}/health`, { headers: AUTH, signal: AbortSignal.timeout(1000) });
      const b = await r.json();
      if (Number(b.pid) === Number(child.pid)) {
        return {
          baseUrl, readyMs: Date.now() - spawnedAt, out: () => out,
          stop: () => new Promise((resolve) => {
            if (child.exitCode !== null || child.signalCode) { resolve(); return; }
            const t = setTimeout(resolve, 2500);
            child.once('exit', () => { clearTimeout(t); resolve(); });
            child.kill();
          }),
        };
      }
    } catch { /* not ready */ }
    await sleep(5);
  }
  child.kill();
  throw new Error(`bridge not ready in 20s: ${out.slice(-600)}`);
}

async function runChat(baseUrl) {
  const t0 = Date.now();
  const res = await fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { ...AUTH, 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'stub-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    signal: AbortSignal.timeout(20000),
  });
  if (!res.ok) throw new Error(`chat HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  let firstAt = 0;
  let bytes = 0;
  let chunks = 0;
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!firstAt) firstAt = Date.now();
    bytes += value.byteLength;
    chunks += 1;
  }
  const endAt = Date.now();
  return { startedAt: t0, firstAt, endAt, bytes, chunks, totalMs: endAt - t0 };
}

async function startConsole(home, bridgePort, upstreamBase) {
  const port = await freePort();
  const child = spawn(process.execPath, [CONSOLE], {
    cwd: ROOT,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: isolatedEnv(home, {
      WORKBUDDY_PORT: String(bridgePort),
      CODEBUDDY_ENDPOINT: upstreamBase,
      WORKBUDDY_BILLING_BASE: upstreamBase,
      DASHBOARD_PORT: String(port),
      DASHBOARD_OPEN_BROWSER: '0',
      DASHBOARD_IDLE_EXIT_MS: '0',
    }),
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const baseUrl = `http://127.0.0.1:${port}`;
  const spawnedAt = Date.now();
  const deadline = spawnedAt + 20000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`console exited early: ${out.slice(-600)}`);
    try {
      const r = await fetch(`${baseUrl}/api/version`, { headers: PANEL, signal: AbortSignal.timeout(800) });
      if (r.ok) {
        return {
          baseUrl, readyMs: Date.now() - spawnedAt, out: () => out,
          stop: () => new Promise((resolve) => {
            if (child.exitCode !== null || child.signalCode) { resolve(); return; }
            const t = setTimeout(resolve, 2500);
            child.once('exit', () => { clearTimeout(t); resolve(); });
            child.kill();
          }),
        };
      }
    } catch { /* not ready */ }
    await sleep(5);
  }
  child.kill();
  throw new Error(`console not ready in 20s: ${out.slice(-600)}`);
}

async function timedFetch(url, headers) {
  const t0 = Date.now();
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(30000) });
  const buf = await r.arrayBuffer();
  return { ms: Date.now() - t0, status: r.status, bytes: buf.byteLength };
}

const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const summaries = { bridgeStartup: [], firstToken: [], ttfbOverhead: [], streamForwardTail: [], consoleStartup: [], consoleDoc: [], consoleFirstBatch: [] };

for (let run = 1; run <= RUNS; run += 1) {
  const home = mkdtempSync(join(tmpdir(), 'wb-bench-'));
  let upstream;
  let bridge;
  let consoleProc;
  try {
    writeAccount(home);
    upstream = await startUpstream();
    bridge = await startBridge(home, upstream.base);
    summaries.bridgeStartup.push(bridge.readyMs);

    // 预热一次（建连接/模型缓存），之后取首 token 与流式尾巴
    await runChat(bridge.baseUrl);
    upstream.state.chats.length = 0;
    const chat = await runChat(bridge.baseUrl);
    const up = upstream.state.chats[0];
    if (!up || !up.firstWriteAt || !up.endAt) throw new Error('stub upstream did not record timestamps');
    summaries.firstToken.push(chat.firstAt - chat.startedAt);
    summaries.ttfbOverhead.push(chat.firstAt - up.firstWriteAt);
    summaries.streamForwardTail.push(chat.endAt - up.endAt);

    // 控制台：保持同一对隔离桥/上游存活，量首屏真实并发 API 批
    const bridgePort = Number(new URL(bridge.baseUrl).port);
    consoleProc = await startConsole(home, bridgePort, upstream.base);
    summaries.consoleStartup.push(consoleProc.readyMs);
    const doc = await timedFetch(`${consoleProc.baseUrl}/`, {});
    if (doc.status !== 200) throw new Error(`console / HTTP ${doc.status}`);
    summaries.consoleDoc.push(doc.ms);
    const endpoints = [
      '/api/version', '/api/identity', '/api/overview', '/api/models', '/api/accounts',
      '/api/clients', '/api/connect', '/api/checkin', '/api/checkin/accounts',
      '/api/upstream-commits', '/api/limits',
    ];
    const t0 = Date.now();
    const batchDetail = await Promise.all(endpoints.map(async (p) => {
      const t = Date.now();
      const r = await fetch(`${consoleProc.baseUrl}${p}`, { headers: PANEL, signal: AbortSignal.timeout(15000) });
      await r.arrayBuffer();
      return [p, Date.now() - t, r.status];
    }));
    summaries.consoleFirstBatch.push(Date.now() - t0);
    summaries.lastBatchDetail = batchDetail;
  } finally {
    try { if (consoleProc) await consoleProc.stop(); } catch { /* ignore */ }
    try { if (bridge) await bridge.stop(); } catch { /* ignore */ }
    try { if (upstream) await upstream.close(); } catch { /* ignore */ }
    try { rmSync(home, { recursive: true, force: true }); } catch { /* ignore */ }
  }
  process.stderr.write(`run ${run}/${RUNS} done\n`);
}

const result = {
  at: new Date().toISOString(),
  runs: RUNS,
  condition: { upstream_first_delay_ms: 150, upstream_chunk_gap_ms: 30, upstream_chunks: 5, node: process.version },
  medians: {
    bridge_startup_ms: median(summaries.bridgeStartup),
    first_token_ms: median(summaries.firstToken),
    bridge_ttfb_overhead_ms: median(summaries.ttfbOverhead),
    stream_forward_tail_ms: median(summaries.streamForwardTail),
    console_startup_ms: median(summaries.consoleStartup),
    console_doc_ms: median(summaries.consoleDoc),
    console_first_batch_ms: median(summaries.consoleFirstBatch),
  },
  samples: summaries,
  last_console_batch_detail: summaries.lastBatchDetail || [],
};
if (OUT) writeFileSync(OUT, JSON.stringify(result, null, 2));
console.log(JSON.stringify(result.medians, null, 2));
