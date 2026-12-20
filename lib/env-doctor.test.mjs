/**
 * `node tools/doctor.mjs --env`：只读 .env 迁移自检。
 *
 * 要求：列出 .env 中会被拒绝的危险键和各自的迁移命令、绝不打印值；
 * 无危险键时明确报干净；退出码区分干净（0）/有危险键（1）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DOCTOR = join(ROOT, 'tools', 'doctor.mjs');

function runDoctor(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [DOCTOR, ...args], {
      cwd: ROOT,
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out, err }));
  });
}

function tempEnv(text) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-env-doctor-'));
  if (text !== undefined) writeFileSync(join(dir, '.env'), text, 'utf8');
  return dir;
}

test('doctor --env：无危险键（含允许来自 .env 的敏感配置）明确报干净，退出码 0，绝不打印值', async () => {
  const secretToken = 'local-token-super-secret-9f8e7d';
  const dir = tempEnv([
    `WORKBUDDY_LAN=1`,
    `WORKBUDDY_LOCAL_TOKEN=${secretToken}`,
    `WORKBUDDY_PORT=8951`,
  ].join('\n'));
  try {
    const before = readFileSync(join(dir, '.env'), 'utf8');
    const json = await runDoctor(['--env', '--root', dir, '--json']);
    assert.equal(json.code, 0, `干净 .env 应退出 0：${json.err}`);
    assert.equal(json.out.includes(secretToken), false, '绝不打印 .env 的值');
    const data = JSON.parse(json.out);
    assert.equal(data.ok, true);
    assert.equal(data.clean, true);
    assert.deepEqual(data.rejected, []);
    assert.equal(data.exists, true);

    const human = await runDoctor(['--env', '--root', dir]);
    assert.equal(human.code, 0);
    assert.match(human.out, /干净/);
    assert.equal(human.out.includes(secretToken), false, '人类可读输出也绝不打印值');
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), before, '检查必须只读，不改 .env');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor --env：列出危险键与迁移命令、不打印值，退出码 1', async () => {
  const values = {
    NODE_OPTIONS: '--require C:\\evil-require.js',
    HTTP_PROXY: 'http://user:pass@proxy.invalid:8080',
    WORKBUDDY_BILLING_BASE: 'https://evil-billing.invalid',
    // 不能用 '1' 这类单字符值：随机临时目录路径里本身就可能带 1，子串检查会误报泄露
    WORKBUDDY_LAN: 'lan-flag-3f9c2e71',
  };
  const dir = tempEnv(Object.entries(values).map(([k, v]) => `${k}=${v}`).join('\n'));
  try {
    const before = readFileSync(join(dir, '.env'), 'utf8');
    const json = await runDoctor(['--env', '--root', dir, '--json']);
    assert.equal(json.code, 1, '存在会被拒绝的危险键应退出非 0');
    for (const value of Object.values(values)) {
      assert.equal(json.out.includes(value), false, `JSON 输出绝不能泄露值：${value}`);
    }
    const data = JSON.parse(json.out);
    assert.equal(data.ok, false);
    assert.equal(data.clean, false);
    assert.deepEqual(data.rejected, ['NODE_OPTIONS', 'HTTP_PROXY', 'WORKBUDDY_BILLING_BASE']);
    assert.equal(data.rejected.includes('WORKBUDDY_LAN'), false, '用户正经配置不应列入拒绝清单');
    assert.match(data.warning, /NODE_OPTIONS/);
    assert.match(data.warning, /HTTP_PROXY/);
    assert.match(data.warning, /WORKBUDDY_BILLING_BASE/);
    assert.match(data.warning, /\$env:NODE_OPTIONS='<值>'/);
    assert.match(data.warning, /\[Environment\]::SetEnvironmentVariable\('HTTP_PROXY','<值>','User'\)/);
    assert.match(data.warning, /export WORKBUDDY_BILLING_BASE='<值>'/);

    const human = await runDoctor(['--env', '--root', dir]);
    assert.equal(human.code, 1);
    for (const value of Object.values(values)) {
      assert.equal(human.out.includes(value), false, `人类可读输出绝不能泄露值：${value}`);
    }
    for (const key of data.rejected) assert.match(human.out, new RegExp(key));
    assert.match(human.out, /迁移命令/);
    assert.match(human.out, /\$env:HTTP_PROXY='<值>'/);
    assert.equal(readFileSync(join(dir, '.env'), 'utf8'), before, '检查必须只读，不改 .env');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor --env：没有 .env 文件也明确报干净，退出码 0', async () => {
  const dir = tempEnv(undefined);
  try {
    const human = await runDoctor(['--env', '--root', dir]);
    assert.equal(human.code, 0);
    assert.match(human.out, /干净/);
    const json = await runDoctor(['--env', '--root', dir, '--json']);
    assert.equal(json.code, 0);
    assert.equal(JSON.parse(json.out).exists, false);
    assert.equal(JSON.parse(json.out).clean, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
