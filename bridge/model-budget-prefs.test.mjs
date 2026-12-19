/**
 * 按模型上下文 / 输出预算：桥 /v1/models 读取共享偏好文件并输出生效值。
 *
 *   node --test bridge/model-budget-prefs.test.mjs
 *
 * 覆盖：
 *   1. 没设自定义 → 默认取模型上限（上下文）与官方输出上限；
 *   2. 设了自定义 → context_window / max_output_tokens_effective 用自定义值，且不超过模型上限；
 *   3. context_window_default / context_window_max / options / max_output_tokens 等官方字段保持原样；
 *   4. 改文件后无需重启桥，下一次 /v1/models 就生效。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickBridgePort, reserveBridgePort } from '../tools/dev/bridge-ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, 'workbuddy-bridge.mjs');
const TOKEN = 'test-token-model-budget';

const upstream = createServer((req, res) => {
  if (!req.url.startsWith('/v2/chat/completions')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({
      code: 0,
      data: {
        models: [
          {
            id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1000000, maxOutputTokens: 48000, supportsToolCall: true,
            contextWindow: { defaultLength: 300000, supportedLengths: [300000, 600000, 1000000] },
          },
          { id: 'kimi-k3', name: 'Kimi-K3', maxInputTokens: 960000, maxOutputTokens: 32000, supportsToolCall: true },
        ],
      },
    }));
    return;
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end('{}');
});
await new Promise((r) => upstream.listen(0, '127.0.0.1', r));

const dir = mkdtempSync(join(tmpdir(), 'wb-model-budget-'));
const dshHome = join(dir, 'dsh');
mkdirSync(dshHome, { recursive: true });
const prefsFile = join(dshHome, 'workbuddy-model-prefs.json');
const writePrefs = (contextWindowByModel, paramsByModel) => {
  writeFileSync(prefsFile, JSON.stringify({
    visible: null, hideAll: false, includeUnofficial: false, contextWindowByModel, paramsByModel, at: Date.now(),
  }));
};
writePrefs({ 'glm-5.3': 600000 }, { 'glm-5.3': { maxTokens: 16000 } });

const authFile = join(dir, 'fake.info');
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
writeFileSync(authFile, JSON.stringify({
  account: { uin: '100000000000' },
  auth: {
    accessToken: `${b64({ alg: 'none' })}.${b64({ sub: 'u', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`,
    refreshToken: 'r1',
    expiresAt: Date.now() + 3600_000,
    domain: 'copilot.tencent.com',
  },
}));

const bridgePort = await reserveBridgePort().catch(() => pickBridgePort());
const child = spawn(process.execPath, [BRIDGE], {
  env: {
    ...process.env,
    WORKBUDDY_PORT: String(bridgePort),
    WORKBUDDY_LOCAL_TOKEN: TOKEN,
    WORKBUDDY_AUTH_FILE: authFile,
    WORKBUDDY_CREDENTIAL_DIR: join(dir, 'credentials'),
    WORKBUDDY_DATA_DIR: join(dir, 'data'),
    WORKBUDDY_ACCOUNT_HEALTH_FILE: join(dir, 'data', 'account-health.json'),
    WORKBUDDY_USAGE_FILE: join(dir, 'usage.jsonl'),
    CODEBUDDY_ENDPOINT: `http://127.0.0.1:${upstream.address().port}`,
    DSH_HOME: dshHome,
    WORKBUDDY_AUTO_CHECKIN: '0',
    WORKBUDDY_LOG: '0',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: true,
});
let bridgeLog = '';
child.stdout.on('data', (d) => { bridgeLog += d; });
child.stderr.on('data', (d) => { bridgeLog += d; });

const BASE = `http://127.0.0.1:${bridgePort}`;
async function waitReady() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const r = await fetch(`${BASE}/health`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(1000) });
      if (r.ok) return;
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`桥没能在 20 秒内就绪。日志：\n${bridgeLog.slice(-1500)}`);
}

async function modelsById() {
  const r = await fetch(`${BASE}/v1/models?all=1`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(r.status, 200);
  const j = await r.json();
  return new Map(j.data.map((m) => [m.id, m]));
}

test.after(() => {
  try { child.kill(); } catch { /* 已退出 */ }
  try { upstream.close(); } catch { /* 已关 */ }
  rmSync(dir, { recursive: true, force: true });
});

await waitReady();

test('按模型预算：自定义生效并受模型上限收敛，官方字段保持原样', async () => {
  const byId = await modelsById();
  const glm = byId.get('glm-5.3');
  assert.ok(glm);
  assert.equal(glm.context_window, 600000, '自定义上下文预算生效');
  assert.equal(glm.context_window_auto, 1000000, '自动值 = 模型真实上限');
  assert.equal(glm.context_window_default, 300000, '官方默认档保留');
  assert.equal(glm.context_window_max, 1000000);
  assert.deepEqual(glm.context_window_options, [300000, 600000, 1000000]);
  assert.equal(glm.context_length, 600000, '兼容别名与 context_window 同源');
  assert.equal(glm.max_input_tokens, 600000);
  assert.equal(glm.max_output_tokens, 48000, '官方输出上限不被改写');
  assert.equal(glm.max_output_tokens_effective, 16000, '自定义输出预算');
  assert.equal(glm.max_tokens, 48000);

  const kimi = byId.get('kimi-k3');
  assert.equal(kimi.context_window, 960000, '没设自定义 → 默认最大（模型上限）');
  assert.equal(kimi.context_window_auto, 960000);
  assert.equal(kimi.max_output_tokens_effective, undefined, '没设自定义输出就不出 effective 字段');
});

test('按模型预算：改文件不重启桥即生效，超过上限被收敛；清除自定义回到默认最大', async () => {
  writePrefs({ 'glm-5.3': 5_000_000 }, { 'glm-5.3': { maxTokens: 999_999 } });
  let glm = (await modelsById()).get('glm-5.3');
  assert.equal(glm.context_window, 1000000, '超过模型上限要收敛到上限');
  assert.equal(glm.max_output_tokens_effective, 48000, '输出超过官方上限也收敛');

  writePrefs({}, {});
  glm = (await modelsById()).get('glm-5.3');
  assert.equal(glm.context_window, 1000000, '清除自定义 = 回到默认最大');
  assert.equal(glm.context_window_auto, 1000000);
  assert.equal(glm.max_output_tokens_effective, undefined);

  unlinkSync(prefsFile);
  glm = (await modelsById()).get('glm-5.3');
  assert.equal(glm.context_window, 1000000, '文件不存在也不影响默认最大');
});
