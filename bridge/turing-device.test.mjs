import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createTuringDeviceTokenProvider,
  discoverTuringSdk,
  parseRegQueryInstallRoots,
  readTokenFile,
} from './turing-device.mjs';

const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });

function makeFakeSdk({ token = 'v3:unit-token', fail = '', delayMs = 0, logFile = '', transform = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wb-turing-unit-'));
  mkdirSync(join(dir, 'build', 'Release'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fake-turing', main: 'index.cjs' }));
  writeFileSync(join(dir, 'build', 'Release', 'turing_sdk.node'), '');
  writeFileSync(join(dir, 'build', 'Release', 'turing-sdk-variant.json'), JSON.stringify({ variant: 'domestic' }));
  const lines = [];
  lines.push('const fs = require("node:fs");');
  lines.push('module.exports = {');
  lines.push('  isSupported: () => true,');
  lines.push('  getLoadError: () => null,');
  lines.push('  configure: () => {},');
  lines.push('  fetchDeviceToken: async () => {');
  if (logFile) lines.push(`    fs.appendFileSync(${JSON.stringify(logFile)}, "x\\n");`);
  if (delayMs) lines.push(`    await new Promise((r) => setTimeout(r, ${delayMs}));`);
  if (fail) lines.push(`    throw new Error(${JSON.stringify(fail)});`);
  if (transform) {
    lines.push(`    const raw = ${logFile ? `fs.readFileSync(${JSON.stringify(logFile)}, "utf8").trim()` : '"x"'};`);
    lines.push(`    const n = raw ? raw.split(String.fromCharCode(10)).length : 0;`);
    lines.push(`    return ${JSON.stringify(token)} + '-' + n;`);
  } else {
    lines.push(`    return ${JSON.stringify(token)};`);
  }
  lines.push('  },');
  lines.push('};');
  writeFileSync(join(dir, 'index.cjs'), lines.join('\n'));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function writeProductFiles(root, { channelId = 109144, version = '5.13.2', name = 'WorkBuddy' } = {}) {
  const verDir = join(root, 'versions', version);
  mkdirSync(join(verDir, 'resources', 'app.asar.unpacked', 'cli'), { recursive: true });
  mkdirSync(join(verDir, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk', 'build', 'Release'), { recursive: true });
  writeFileSync(join(verDir, 'resources', 'app.asar.unpacked', 'cli', 'product.json'), JSON.stringify({
    applicationName: name,
    productName: name,
    genieVersion: version,
    config: { turingSdk: { channelId } },
  }));
  writeFileSync(join(verDir, 'resources', 'app.asar.unpacked', 'cli', 'package.json'), JSON.stringify({ version: '2.185.0' }));
  const sdkDir = join(verDir, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk');
  writeFileSync(join(sdkDir, 'index.cjs'), 'module.exports = {};');
  writeFileSync(join(sdkDir, 'build', 'Release', 'turing_sdk.node'), '');
  writeFileSync(join(sdkDir, 'build', 'Release', 'turing-sdk-variant.json'), JSON.stringify({ variant: 'domestic' }));
  return { sdkDir, root };
}

test('parseRegQueryInstallRoots：从卸载注册表输出解析带空格/引号的安装根目录', () => {
  const out = `
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\X
    DisplayName    REG_SZ    WorkBuddy 5.12.3
    UninstallString    REG_SZ    "E:\\App\\WB\\CN\\Uninstall WorkBuddy.exe" /currentuser
    DisplayIcon    REG_SZ    E:\\App\\WB\\CN\\WorkBuddy.exe,0
    InstallLocation    REG_SZ    D:\\Apps\\Work Buddy
`;
  const roots = parseRegQueryInstallRoots(out);
  assert.ok(roots.includes('E:\\App\\WB\\CN'));
  assert.ok(roots.includes('D:\\Apps\\Work Buddy'));
});

test('discoverTuringSdk：识别 versions 布局并读取 product.json 的 channelId / 版本 / variant', () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-install-root-'));
  try {
    const { sdkDir } = writeProductFiles(root, { channelId: 123456, version: '5.13.2' });
    const r = discoverTuringSdk({
      env: { WORKBUDDY_APP_EXECUTABLE: join(root, 'WorkBuddy.exe') },
      skipRegistry: true,
    });
    assert.ok(r.sdk, r.error);
    assert.equal(r.sdk.dir, sdkDir);
    assert.equal(r.sdk.channelId, 123456);
    assert.equal(r.sdk.productName, 'WorkBuddy');
    assert.equal(r.sdk.productVersion, '5.13.2');
    assert.equal(r.sdk.cliVersion, '2.185.0');
    assert.equal(r.sdk.variant, 'domestic');
    assert.equal(r.sdk.expectedVariant, 'domestic');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('discoverTuringSdk：显式目录优先；指向无效目录时明确报错；缺 SDK 不崩溃', () => {
  const valid = makeFakeSdk();
  const empty = mkdtempSync(join(tmpdir(), 'wb-install-empty-'));
  try {
    const ok = discoverTuringSdk({ env: { WORKBUDDY_TURING_SDK_DIR: valid.dir } });
    assert.equal(ok.sdk?.dir, valid.dir);

    const bad = discoverTuringSdk({ env: { WORKBUDDY_TURING_SDK_DIR: empty } });
    assert.equal(bad.sdk, null);
    assert.match(bad.error, /WORKBUDDY_TURING_SDK_DIR/);

    const none = discoverTuringSdk({ env: { WORKBUDDY_APP_EXECUTABLE: join(empty, 'Nope.exe') }, skipRegistry: true });
    assert.equal(none.sdk, null);
    assert.match(none.error, /未在本机找到/);
  } finally {
    valid.cleanup();
    rmSync(empty, { recursive: true, force: true });
  }
});

test('discoverTuringSdk：SDK variant 与安装版本不匹配时跳过并说明原因', () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-install-mismatch-'));
  try {
    const { sdkDir } = writeProductFiles(root, { version: '5.13.2' });
    writeFileSync(join(sdkDir, 'build', 'Release', 'turing-sdk-variant.json'), JSON.stringify({ variant: 'overseas' }));
    const r = discoverTuringSdk({
      env: { WORKBUDDY_APP_EXECUTABLE: join(root, 'WorkBuddy.exe') },
      skipRegistry: true,
    });
    assert.equal(r.sdk, null);
    assert.match(r.error, /不匹配/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('readTokenFile：裸 token 与 {"token"} 信封都吃，空文件/带空白拒绝', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-token-file-'));
  try {
    const f1 = join(dir, 'raw.txt');
    writeFileSync(f1, 'v3:raw-token\n');
    assert.equal(readTokenFile(f1), 'v3:raw-token');
    const f2 = join(dir, 'env.json');
    writeFileSync(f2, JSON.stringify({ token: 'v3:json-token' }));
    assert.equal(readTokenFile(f2), 'v3:json-token');
    const f3 = join(dir, 'bad.txt');
    writeFileSync(f3, '');
    assert.throws(() => readTokenFile(f3), /为空/);
    writeFileSync(f3, 'v3:has space');
    assert.throws(() => readTokenFile(f3), /空白/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider：从假 SDK 子进程取 token、状态不含原文、并发 ensure 只起一个子进程', async () => {
  const logFile = join(mkdtempSync(join(tmpdir(), 'wb-turing-log-')), 'spawns.log');
  const sdk = makeFakeSdk({ token: 'v3:single-flight', delayMs: 150, logFile, transform: true });
  const provider = createTuringDeviceTokenProvider({
    env: { WORKBUDDY_TURING_SDK_DIR: sdk.dir, WORKBUDDY_DEVICE_TOKEN: 'on' },
    refreshIntervalMs: 600_000,
  });
  try {
    const tokens = await Promise.all([provider.ensure(8000), provider.ensure(8000), provider.ensure(8000)]);
    assert.ok(tokens[0].startsWith('v3:single-flight-'), tokens[0]);
    assert.equal(tokens[0], tokens[1]);
    assert.equal(tokens[1], tokens[2]);
    assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 1, '并发 ensure 只能触发一次子进程');
    const st = provider.status();
    assert.equal(st.available, true);
    assert.equal(st.source, 'sdk');
    assert.equal(st.tokenLength, tokens[0].length);
    assert.equal(st.sdk.channelId, 109144);
    assert.ok(!JSON.stringify(st).includes('v3:single-flight'), 'status 不能包含 token 原文');
    const probe = await provider.probe();
    assert.equal(probe.ok, true);
    assert.equal(probe.supported, true);
  } finally {
    provider.stop();
    sdk.cleanup();
    rmSync(join(logFile, '..'), { recursive: true, force: true });
  }
});

test('provider：过了刷新周期会换新 token；取数失败保留旧 token 并记录错误', async () => {
  const logFile = join(mkdtempSync(join(tmpdir(), 'wb-turing-log2-')), 'spawns.log');
  const sdk = makeFakeSdk({ token: 'v3:rotating', logFile, transform: true });
  const provider = createTuringDeviceTokenProvider({
    env: { WORKBUDDY_TURING_SDK_DIR: sdk.dir, WORKBUDDY_DEVICE_TOKEN: 'on' },
    refreshIntervalMs: 80,
    retryBaseMs: 50,
    retryMaxMs: 100,
    requestTimeoutMs: 5000,
  });
  try {
    const first = await provider.ensure(8000);
    assert.match(first, /^v3:rotating-1$/);
    await sleep(100); // 超过 80ms 刷新周期：保留旧 token 的同时后台刷新
    let second = provider.peek();
    for (let i = 0; i < 50 && second === first; i += 1) {
      await sleep(80);
      second = provider.peek();
    }
    assert.match(second, /^v3:rotating-2$/, '过期后应刷新出新 token');
    assert.equal(readFileSync(logFile, 'utf8').trim().split('\n').length, 2);

    // 换成一个永远失败的 SDK：旧 token 继续可用，错误只进 status
    const badSdk = makeFakeSdk({ fail: 'boom' });
    const bad = createTuringDeviceTokenProvider({
      env: { WORKBUDDY_TURING_SDK_DIR: badSdk.dir, WORKBUDDY_DEVICE_TOKEN: 'on' },
      refreshIntervalMs: 50,
      retryBaseMs: 5000,
      retryMaxMs: 5000,
      requestTimeoutMs: 5000,
    });
    try {
      const t = await bad.ensure(5000);
      assert.equal(t, '');
      assert.match(bad.status().lastError, /fetch-failed|boom/);
    } finally {
      bad.stop();
      badSdk.cleanup();
    }
  } finally {
    provider.stop();
    sdk.cleanup();
    rmSync(join(logFile, '..'), { recursive: true, force: true });
  }
});

test('provider：WORKBUDDY_DEVICE_TOKEN_FILE 文件源与关闭开关', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-devfile-'));
  try {
    const file = join(dir, 'token.txt');
    writeFileSync(file, 'v3:from-file');
    const p = createTuringDeviceTokenProvider({
      env: { WORKBUDDY_DEVICE_TOKEN_FILE: file },
      refreshIntervalMs: 600_000,
    });
    try {
      assert.equal(await p.ensure(5000), 'v3:from-file');
      assert.equal(p.status().source, 'file');
      assert.equal(p.status().available, true);
    } finally {
      p.stop();
    }
    const off = createTuringDeviceTokenProvider({
      env: { WORKBUDDY_DEVICE_TOKEN_FILE: file, WORKBUDDY_DEVICE_TOKEN: 'off' },
    });
    assert.equal(off.enabled, false);
    assert.equal(await off.ensure(1000), '');
    assert.equal(off.status().available, false);
    off.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('provider：测试运行器上下文默认关闭（避免本机真实 SDK 拖慢用例），显式指定后启用', () => {
  const prev = { NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT };
  const p1 = createTuringDeviceTokenProvider({ env: { NODE_TEST_CONTEXT: 'child-v8' } });
  assert.equal(p1.enabled, false);
  p1.stop();
  const sdk = makeFakeSdk();
  const p2 = createTuringDeviceTokenProvider({
    env: { NODE_TEST_CONTEXT: 'child-v8', WORKBUDDY_TURING_SDK_DIR: sdk.dir },
  });
  assert.equal(p2.enabled, true);
  p2.stop();
  sdk.cleanup();
  for (const [k, v] of Object.entries(prev)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  assert.ok(!existsSync(join(tmpdir(), '__never_exists__')));
});

test('provider：worker 保留 ELECTRON_RUN_AS_NODE 且在 Electron 宿主下强制设为 1（issue #45），仍隔离无关环境变量', async () => {
  const { EventEmitter } = await import('node:events');
  const seen = [];
  const makeFakeSpawn = () => (cmd, args, options) => {
    seen.push({ cmd, args, env: options?.env || {}, windowsHide: options?.windowsHide });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdout.setEncoding = () => {};
    child.stderr = new EventEmitter();
    child.stderr.setEncoding = () => {};
    child.kill = () => {};
    queueMicrotask(() => {
      child.stdout.emit('data', `${JSON.stringify({ ok: true, token: 'v3:electron-safe' })}\n`);
      child.emit('close', 0);
    });
    return child;
  };
  const fakeSdk = { dir: '/fake/turing-sdk', channelId: 109144, productName: 'WorkBuddy', productVersion: '5.13.2', variant: 'domestic' };

  // 1) 父环境带 ELECTRON_RUN_AS_NODE=1（DSH 插件拉桥场景）：必须透传给 worker，同时继续剥离无关密钥 / NODE_OPTIONS
  const p1 = createTuringDeviceTokenProvider({
    env: {
      WORKBUDDY_DEVICE_TOKEN: 'on',
      ELECTRON_RUN_AS_NODE: '1',
      OPENAI_API_KEY: 'sk-should-not-leak',
      NODE_OPTIONS: '--require evil.js',
    },
    execPath: 'C:\\DeepSeek Harness\\DeepSeek Harness.exe',
    discover: () => ({ sdk: fakeSdk, error: '' }),
    spawn: makeFakeSpawn(),
    refreshIntervalMs: 600_000,
  });
  try {
    assert.equal(await p1.ensure(2000), 'v3:electron-safe');
  } finally {
    p1.stop();
  }
  assert.equal(seen[0].cmd, 'C:\\DeepSeek Harness\\DeepSeek Harness.exe');
  assert.equal(seen[0].windowsHide, true);
  assert.equal(seen[0].env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(seen[0].env.OPENAI_API_KEY, undefined);
  assert.equal(seen[0].env.NODE_OPTIONS, undefined);

  // 2) 宿主是 Electron 但 env 丢失或显式置 0：仍强制注入 ELECTRON_RUN_AS_NODE=1，避免弹 GUI 窗抢焦点
  const p2 = createTuringDeviceTokenProvider({
    env: { WORKBUDDY_DEVICE_TOKEN: 'on', ELECTRON_RUN_AS_NODE: '0' },
    isElectron: true,
    discover: () => ({ sdk: fakeSdk, error: '' }),
    spawn: makeFakeSpawn(),
    refreshIntervalMs: 600_000,
  });
  try {
    assert.equal(await p2.ensure(2000), 'v3:electron-safe');
  } finally {
    p2.stop();
  }
  assert.equal(seen[1].env.ELECTRON_RUN_AS_NODE, '1');

  // 3) 普通 Node 且未设 ELECTRON_RUN_AS_NODE：不凭空注入
  const p3 = createTuringDeviceTokenProvider({
    env: { WORKBUDDY_DEVICE_TOKEN: 'on' },
    isElectron: false,
    discover: () => ({ sdk: fakeSdk, error: '' }),
    spawn: makeFakeSpawn(),
    refreshIntervalMs: 600_000,
  });
  try {
    assert.equal(await p3.ensure(2000), 'v3:electron-safe');
  } finally {
    p3.stop();
  }
  assert.equal(seen[2].env.ELECTRON_RUN_AS_NODE, undefined);

  // 4) Windows 混合大小写键名（ProgramFiles / Electron_Run_As_Node）必须大小写不敏感匹配；Electron 下归一化为 ELECTRON_RUN_AS_NODE=1
  const p4 = createTuringDeviceTokenProvider({
    env: {
      WORKBUDDY_DEVICE_TOKEN: 'on',
      ProgramFiles: 'C:\\Program Files',
      'ProgramFiles(x86)': 'C:\\Program Files (x86)',
      Electron_Run_As_Node: '0',
      Secret_Token: 'must-drop',
    },
    isElectron: true,
    discover: () => ({ sdk: fakeSdk, error: '' }),
    spawn: makeFakeSpawn(),
    refreshIntervalMs: 600_000,
  });
  try {
    assert.equal(await p4.ensure(2000), 'v3:electron-safe');
  } finally {
    p4.stop();
  }
  assert.equal(seen[3].env.ProgramFiles, 'C:\\Program Files');
  assert.equal(seen[3].env['ProgramFiles(x86)'], 'C:\\Program Files (x86)');
  assert.equal(seen[3].env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(seen[3].env.Electron_Run_As_Node, undefined);
  assert.equal(seen[3].env.Secret_Token, undefined);
});

test('provider：stop() 会终止在途 worker 子进程，且 Chromium GUI 缓存报错给出明确提示', async () => {
  const { EventEmitter } = await import('node:events');
  const fakeSdk = { dir: '/fake/turing-sdk', channelId: 109144, productName: 'WorkBuddy', productVersion: '5.13.2', variant: 'domestic' };
  const killed = [];
  const pStop = createTuringDeviceTokenProvider({
    env: { WORKBUDDY_DEVICE_TOKEN: 'on' },
    discover: () => ({ sdk: fakeSdk, error: '' }),
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = (sig) => { killed.push(sig); child.emit('close', 1); };
      return child;
    },
    refreshIntervalMs: 600_000,
  });
  const inflight = pStop.ensure(5000);
  await sleep(20);
  pStop.stop();
  await inflight;
  assert.deepEqual(killed, ['SIGKILL'], 'stop() 必须立即杀掉在途 worker 防止残留孤儿进程');

  const pGui = createTuringDeviceTokenProvider({
    env: { WORKBUDDY_DEVICE_TOKEN: 'on' },
    discover: () => ({ sdk: fakeSdk, error: '' }),
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => {
        child.stderr.emit('data', 'ERROR:cache_util_win.cc: Unable to move the cache: Access is denied.');
        child.emit('close', 0);
      });
      return child;
    },
    retryBaseMs: 60_000,
    retryMaxMs: 60_000,
  });
  try {
    assert.equal(await pGui.ensure(2000), '');
    assert.match(pGui.status().lastError, /ELECTRON_RUN_AS_NODE=1/);
  } finally {
    pGui.stop();
  }
});
