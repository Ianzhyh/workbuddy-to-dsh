/**
 * /api/checkin GET 副作用回归：普通 GET 只读缓存（不触上游），
 * 只有 `?refresh=1` 或 POST 签到才打到 bridge/上游；控制台签到/POST 流程仍正常。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function startStubBridge() {
  const hits = { checkinGet: 0, checkinPost: 0, health: 0 };
  let claimed = false;
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (obj) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (url.pathname === '/health') {
      hits.health += 1;
      send({
        ok: true, running: true, pid: process.pid, authFile: '/stub/auth.info',
        auth: { userId: 'stub-user' },
        autoCheckin: { at: new Date().toISOString(), result: 'ok', source: 'auto' },
      });
      return;
    }
    if (url.pathname === '/v1/checkin') {
      if (req.method === 'POST') {
        hits.checkinPost += 1;
        claimed = true;
        send({
          ok: true, already: false, credit: 5,
          status: { active: true, todayCheckedIn: true, streakDays: 1, todayCredit: 5 },
        });
        return;
      }
      hits.checkinGet += 1;
      send({
        ok: true,
        status: { active: true, todayCheckedIn: claimed, streakDays: 1, todayCredit: claimed ? 5 : 0 },
      });
      return;
    }
    if (url.pathname === '/v1/quota') {
      send({ ok: true, packages: [] });
      return;
    }
    send({ ok: true });
  });
  return {
    hits,
    server,
    start: () => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port))),
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

test('/api/checkin：普通 GET 只读缓存，显式 refresh 与 POST 才触上游', { timeout: 60_000 }, async () => {
  const stub = startStubBridge();
  const stubPort = await stub.start();
  const port = await freePort();
  const home = mkdtempSync(join(tmpdir(), 'wb-checkin-cache-'));
  const child = spawn(process.execPath, [join(REPO, 'dashboard', 'server.mjs')], {
    cwd: REPO,
    env: {
      ...process.env,
      DASHBOARD_PORT: String(port),
      DASHBOARD_AUTO_START_BRIDGE: '0',
      DASHBOARD_OPEN_BROWSER: '0',
      DASHBOARD_IDLE_EXIT_MS: '0',
      WORKBUDDY_HOST: '127.0.0.1',
      WORKBUDDY_LAN: '0',
      WORKBUDDY_PORT: String(stubPort),
      WORKBUDDY_LOCAL_TOKEN: 'checkin-cache-test-token',
      WORKBUDDY_DATA_DIR: join(home, 'data'),
      WORKBUDDY_STATE_FILE: join(home, 'state.json'),
      WORKBUDDY_AUTO_CHECKIN: '0',
      WORKBUDDY_CREDENTIAL_SOURCE: 'api-key',
      WORKBUDDY_CREDENTIAL_KEY: 'checkin-cache-test-key',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 80 && !ready; i += 1) {
      await sleep(250);
      try { ready = (await fetch(`${base}/api/version`)).ok; } catch { /* wait */ }
    }
    assert.equal(ready, true, '控制台未能在 20 秒内就绪');

    // 1) 冷缓存普通 GET：不能触上游，返回明确的缓存未命中（仍带本地签到设置）
    let res = await fetch(`${base}/api/checkin`);
    let body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(stub.hits.checkinGet, 0, '改后普通 GET 不能触上游（改前这里会 +1）');
    assert.equal(body.cacheMiss, true);
    assert.ok(body.checkin, '缓存未命中也要返回本地签到状态（自动开关等）');

    // 2) 显式 refresh=1：打一次上游并写入缓存
    res = await fetch(`${base}/api/checkin?refresh=1`);
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(stub.hits.checkinGet, 1, '显式 refresh 才允许触上游');
    assert.equal(body.status.todayCheckedIn, false);
    assert.equal(body.cached, false);

    // 3) 再普通 GET：读缓存，不再触上游
    res = await fetch(`${base}/api/checkin`);
    body = await res.json();
    assert.equal(stub.hits.checkinGet, 1, '缓存命中后普通 GET 不能触上游');
    assert.equal(body.cached, true);
    assert.equal(body.status.todayCheckedIn, false);
    assert.equal(typeof body.cacheAt, 'number');

    // 4) POST 签到（控制台正常操作）：打一次上游并更新缓存，随后普通 GET 看到已签到且不打上游
    res = await fetch(`${base}/api/checkin`, {
      method: 'POST',
      headers: { 'x-workbuddy-panel': '1' },
    });
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(stub.hits.checkinPost, 1);
    assert.equal(body.ok, true);
    assert.equal(body.status.todayCheckedIn, true);
    res = await fetch(`${base}/api/checkin`);
    body = await res.json();
    assert.equal(stub.hits.checkinGet, 1, 'POST 后普通 GET 仍不能触上游');
    assert.equal(body.cached, true);
    assert.equal(body.status.todayCheckedIn, true, 'POST 结果必须同步进缓存，控制台无需再打上游');

    // 5) 本地设置（自动签到开关）变化：普通 GET 反映最新本地值，但仍不触上游
    res = await fetch(`${base}/api/checkin/settings`, {
      method: 'POST',
      headers: { 'x-workbuddy-panel': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ auto: false }),
    });
    assert.equal(res.status, 200);
    res = await fetch(`${base}/api/checkin`);
    body = await res.json();
    assert.equal(stub.hits.checkinGet, 1, '读本地设置不能触上游');
    assert.equal(body.checkin.auto, false, '普通 GET 需合并最新本地签到设置');

    // 6) 再次显式刷新仍正常工作
    res = await fetch(`${base}/api/checkin?refresh=1`);
    body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(stub.hits.checkinGet, 2);
    assert.equal(body.status.todayCheckedIn, true);
  } finally {
    try { child.kill(); } catch { /* ignore */ }
    await stub.stop();
    await sleep(200);
    rmSync(home, { recursive: true, force: true });
  }
});
