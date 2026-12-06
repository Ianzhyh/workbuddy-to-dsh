/**
 * 局域网（手机）模式回归。
 *
 * ## 用户问「本地桥怎么给我手机用」
 *
 * 桥默认绑 `127.0.0.1`，手机连不上。即使绑 `0.0.0.0`，
 * `originAllowed()` 也只放行回环来源 —— 手机的
 * `Origin: http://10.7.8.191:8790` 会被 403。
 *
 * ## 这条用例钉四件事
 *
 * 1. 默认**不开**局域网（不显式设 WORKBUDDY_LAN 时仍绑回环）；
 * 2. 开了之后绑 0.0.0.0，且启动横幅打印手机可填的 URL 与令牌；
 * 3. 局域网模式下**本机网卡地址**作为 Origin 被放行；
 * 4. 非本机来源的 Origin（模拟 DNS rebinding）**仍然被拒**。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { pickBridgePort, reserveBridgePort } from '../tools/dev/bridge-ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, 'workbuddy-bridge.mjs');
const TOKEN = 'lan-mode-token';
const auth = { authorization: `Bearer ${TOKEN}` };

const liveChildren = new Set();
function spawnTracked(command, args, options) {
  const child = spawn(command, args, options);
  liveChildren.add(child);
  child.once('exit', () => liveChildren.delete(child));
  return child;
}

test.after(async () => {
  for (const child of liveChildren) {
    try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
  }
  await new Promise((r) => setTimeout(r, 500));
  for (const child of liveChildren) {
    try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
  }
  liveChildren.clear();
});

async function stopBridge(child) {
  child.kill('SIGTERM');
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  await new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      killer.on('error', done); killer.on('exit', done);
      setTimeout(done, 3000).unref?.();
    } catch { done(); }
  });
}

async function startBridge(env) {
  const port = await reserveBridgePort();
  const dataDir = mkdtempSync(join(tmpdir(), 'wb-lan-'));
  const child = spawnTracked(process.execPath, [BRIDGE], {
    env: {
      ...process.env,
      WORKBUDDY_LOCAL_TOKEN: TOKEN,
      WORKBUDDY_PORT: String(port),
      WORKBUDDY_SKIP_MODEL_PREFLIGHT: '1',
      WORKBUDDY_AUTO_CHECKIN: '0',
      WORKBUDDY_DATA_DIR: dataDir,
      ...env,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.stderr.on('data', (c) => { out += c; });
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: auth, signal: AbortSignal.timeout(1500) });
      if (res.status === 200 || res.status === 503) {
        return { port, child, output: () => out, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
      }
    } catch { /* 还没起来 */ }
  }
  child.kill('SIGKILL');
  throw new Error('桥没有在 20 秒内起来：\n' + out.slice(-1200));
}

/** 本机第一个非回环 IPv4。 */
function firstLanAddress() {
  for (const addrs of Object.values(networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.family === 'IPv4' && !a.internal && !a.address.startsWith('169.254.')) return a.address;
    }
  }
  return '';
}

test('默认不开局域网：仍绑回环，外网 Origin 被拒', { timeout: 120_000 }, async () => {
  const bridge = await startBridge({});
  try {
    const output = bridge.output();
    assert.match(output, /listening on http:\/\/127\.0\.0\.1:/,
      '默认应绑回环，不能对外监听');
    assert.doesNotMatch(output, /手机\/平板/,
      '默认不该打印手机地址');

    /* 带一个非回环 Origin：应被拒 */
    const res = await fetch(`http://127.0.0.1:${bridge.port}/health`, {
      headers: { ...auth, origin: 'http://192.168.1.99:8790' },
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(res.status, 403, '非回环 Origin 在默认模式下必须被拒');
  } finally {
    await stopBridge(bridge.child);
    bridge.cleanup();
  }
});

test('开启局域网：绑 0.0.0.0 / 打印手机地址 / 放行本机网卡 Origin', { timeout: 150_000 }, async () => {
  const lan = firstLanAddress();
  const bridge = await startBridge({ WORKBUDDY_LAN: '1' });
  try {
    const output = bridge.output();
    assert.match(output, /listening on http:\/\/0\.0\.0\.0:/,
      '局域网模式应绑 0.0.0.0');
    assert.match(output, /手机\/平板/, '应打印手机可填的地址');
    assert.match(output, /api key\s*:\s*lan-mode-token/, '应打印令牌');

    if (lan) {
      /* 本机网卡地址作为 Origin：应放行 */
      const ok = await fetch(`http://127.0.0.1:${bridge.port}/health`, {
        headers: { ...auth, origin: `http://${lan}:${bridge.port}` },
        signal: AbortSignal.timeout(5000),
      });
      /*
       * 判据是「不是 403」而不是「=== 200」：
       *   · 200 = 桥正常 + 凭据可用
       *   · 503 = 桥正常 + 凭据不可用（CI 里没有真实登录，这是正确行为）
       *   · 403 = Origin 被拒（唯一要区分的）
       */
      assert.notEqual(ok.status, 403,
        `本机网卡 Origin（${lan}）应被放行，实际 403 —— Origin 白名单没生效`);

      /* 另一个任意 IP：仍被拒（DNS rebinding 挡在门外） */
      const bad = await fetch(`http://127.0.0.1:${bridge.port}/health`, {
        headers: { ...auth, origin: 'http://evil.example:8790' },
        signal: AbortSignal.timeout(5000),
      });
      assert.equal(bad.status, 403, '任意域名 Origin 必须仍被拒 —— 局域网模式不是无差别放行');
    }
  } finally {
    await stopBridge(bridge.child);
    bridge.cleanup();
  }
});
