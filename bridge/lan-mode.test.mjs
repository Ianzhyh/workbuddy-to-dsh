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
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { isPortInUseError, pickBridgePort, reserveBridgePort } from '../tools/dev/bridge-ports.mjs';
import { cleanInheritedBridgeEnv, removeDir, stopChild } from '../tools/dev/test-cleanup.mjs';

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
  for (const child of [...liveChildren]) await stopChild(child);
  liveChildren.clear();
});

async function stopBridge(child) {
  await stopChild(child);
}

async function startBridge(env) {
  let lastError = null;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const port = await reserveBridgePort();
    const dataDir = mkdtempSync(join(tmpdir(), 'wb-lan-'));
    let child;
    try {
      child = spawnTracked(process.execPath, [BRIDGE], {
        env: {
        ...cleanInheritedBridgeEnv(),
        WORKBUDDY_LOCAL_TOKEN: TOKEN,
        WORKBUDDY_PORT: String(port),
        WORKBUDDY_SKIP_MODEL_PREFLIGHT: '1',
        WORKBUDDY_AUTO_CHECKIN: '0',
        WORKBUDDY_DATA_DIR: dataDir,
        // 隔离真实账号/凭据/上游：否则默认场景 /health 会去读使用者桌面登录态，并行跑时被拖住
        WORKBUDDY_AUTH_DIR: dataDir,
        WORKBUDDY_AUTH_FILE: join(dataDir, 'fake-auth.info'),
        WORKBUDDY_CREDENTIAL_DIR: join(dataDir, 'credentials'),
        WORKBUDDY_USAGE_FILE: join(dataDir, 'usage.jsonl'),
        WORKBUDDY_MEDIA_STORE_FILE: join(dataDir, 'media-tasks.json'),
        WORKBUDDY_MODELS_DEFAULT_FILE: join(dataDir, 'models-default.json'),
        WORKBUDDY_ACCOUNT_HEALTH_FILE: join(dataDir, 'account-health.json'),
        WORKBUDDY_ACCOUNT_ARCHIVE_DIR: join(dataDir, 'archive'),
        WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '0',
        WORKBUDDY_BILLING_BASE: 'http://127.0.0.1:1',
        CODEBUDDY_ENDPOINT: 'http://127.0.0.1:1',
        WORKBUDDY_MIORA_BASE: 'http://127.0.0.1:1',
        DSH_HOME: join(dataDir, 'dsh'),
        ...env,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      await removeDir(dataDir, { quiet: true });
      lastError = err;
      if (attempt < 5 && ['EPERM', 'EAGAIN', 'EMFILE', 'ENFILE'].includes(err?.code)) {
        await new Promise((r) => setTimeout(r, 150 * attempt));
        continue;
      }
      throw err;
    }
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { out += c; });
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 200));
      try {
        const res = await fetch(`http://127.0.0.1:${port}/health`, { headers: auth, signal: AbortSignal.timeout(1500) });
        if (res.status === 200 || res.status === 503) {
          return {
            port,
            child,
            output: () => out,
            cleanup: async () => { await removeDir(dataDir, { quiet: true }); },
          };
        }
      } catch { /* 还没起来 */ }
    }
    await stopChild(child);
    await removeDir(dataDir, { quiet: true });
    lastError = new Error('桥没有在 15 秒内起来：\n' + out.slice(-1200));
    if (attempt < 5 && (child.exitCode !== null || isPortInUseError(out))) continue;
    throw lastError;
  }
  throw lastError || new Error('桥没有起来');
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
    await bridge.cleanup();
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
    await bridge.cleanup();
  }
});
