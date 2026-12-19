/**
 * 回归：/v1/quota 的积分历史解析缓存（按文件指纹失效）不能把外部改动看漏。
 *
 * 旧实现每次请求都重读并逐行 JSON.parse 整本 quota-history.jsonl（实测 3000+ 行 ~14ms）；
 * 新实现缓存已解析行，文件被追加 / 改写 / 截断 / 删除时必须重读。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickBridgePort } from '../tools/dev/bridge-ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, 'workbuddy-bridge.mjs');
const TOKEN = 'quota-history-cache-token';
const auth = { authorization: `Bearer ${TOKEN}` };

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
  const attempts = 5;
  let lastError = null;
  for (let i = 0; i < attempts; i += 1) {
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
        const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: auth, signal: AbortSignal.timeout(1500) });
        if (res.status === 200 || res.status === 503) return { port, baseUrl: `http://127.0.0.1:${port}`, child };
      } catch { /* 还没起来 */ }
    }
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    lastError = new Error(`桥启动失败（端口 ${port}）：\n${out.slice(-1200)}`);
    if (!/EADDRINUSE|address already in use/i.test(out)) throw lastError;
  }
  throw lastError || new Error('桥起不来');
}

const row = (t, total) => JSON.stringify({ t, account: 'quota-uid', total, packages: [] });

test('/v1/quota 积分历史：文件被外部改写 / 删除 / 重建后缓存必须失效', { timeout: 90_000 }, async () => {
  const upstream = createServer((req, res) => {
    const p = new URL(req.url, 'http://127.0.0.1').pathname;
    res.writeHead(200, { 'content-type': 'application/json' });
    if (p === '/v2/billing/meter/get-user-resource') {
      return res.end(JSON.stringify({
        code: 0,
        data: { Response: { Data: { Accounts: [{ PackageName: 'pkg', CapacityType: 4, CycleCapacitySize: 100, CycleCapacityRemain: 42 }] } } },
      }));
    }
    res.end(JSON.stringify({ code: 0, data: {} }));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  const up = `http://127.0.0.1:${upstream.address().port}`;

  const dir = mkdtempSync(join(tmpdir(), 'wb-quota-cache-'));
  const historyFile = join(dir, 'quota-history.jsonl');
  const now = Date.now();
  writeFileSync(historyFile, `${[row(now - 3000, 11), row(now - 2000, 22), row(now - 1000, 33)].join('\n')}\n`, 'utf8');
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const authFile = join(dir, 'auth.json');
  writeFileSync(authFile, JSON.stringify({
    auth: {
      accessToken: `e30.${Buffer.from(JSON.stringify({ sub: 'quota-uid', exp: Math.floor(now / 1000) + 86400 })).toString('base64url')}.sig`,
      refreshToken: 'fake-refresh-token',
      domain: 'example.invalid',
      endpoint: up,
      expiresAt: now + 30 * 86_400_000,
    },
  }), 'utf8');

  const bridge = await startBridge({
    WORKBUDDY_QUOTA_SNAPSHOT_MS: '86400000',
    WORKBUDDY_QUOTA_HISTORY_FILE: historyFile,
    WORKBUDDY_DATA_DIR: dataDir,
    WORKBUDDY_AUTH_FILE: authFile,
    WORKBUDDY_USAGE_FILE: join(dir, 'usage.jsonl'),
    WORKBUDDY_ACCOUNT_HEALTH_FILE: join(dir, 'account-health.json'),
    WORKBUDDY_CREDENTIAL_DIR: join(dir, 'credentials'),
    WORKBUDDY_MEDIA_STORE_FILE: join(dir, 'media.json'),
    CODEBUDDY_ENDPOINT: up,
    WORKBUDDY_BILLING_BASE: up,
  });
  try {
    const totals = async () => {
      const r = await fetch(`${bridge.baseUrl}/v1/quota`, { headers: auth, signal: AbortSignal.timeout(15000) });
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.ok((body.history || []).every((x) => !('packages' in x)),
        '/v1/quota 的 history 只回轻量余额快照（t/account/total），不能把重复 packages 带进 7 天历史');
      return (body.history || []).map((x) => x.total);
    };

    const first = await totals();
    assert.ok(first.includes(11) && first.includes(22) && first.includes(33), `首次应读到预置快照：${JSON.stringify(first)}`);

    // 外部改写（新的行内容 + 新的大小/时间）：缓存必须失效
    writeFileSync(historyFile, `${[row(now - 500, 77), row(now - 400, 88)].join('\n')}\n`, 'utf8');
    assert.deepEqual(await totals(), [77, 88], '外部改写后必须重新解析，不能回旧缓存');

    // 外部删除：再读应为空（不能把缓存里的 77/88 当现存历史）
    rmSync(historyFile);
    assert.deepEqual(await totals(), [], '文件不存在时应返回空历史');

    // 外部重建：重新读取
    writeFileSync(historyFile, `${row(now - 100, 55)}\n`, 'utf8');
    assert.deepEqual(await totals(), [55], '文件重建后应读到新内容');
  } finally {
    try { bridge.child.kill('SIGKILL'); } catch { /* 已退出 */ }
    upstream.close();
    await new Promise((r) => setTimeout(r, 200));
    try { rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});
