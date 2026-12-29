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

test('worker 与 provider：对齐 5.13.2 参数（win32 3 参 configure / includesOutdatedMessage=false）、区域隔离与 32KB 大令牌', async () => {
  const recDir = mkdtempSync(join(tmpdir(), 'wb-turing-5132-'));
  const callLog = join(recDir, 'calls.json');
  const sdkDir = join(recDir, 'sdk');
  mkdirSync(join(sdkDir, 'build', 'Release'), { recursive: true });
  writeFileSync(join(sdkDir, 'package.json'), JSON.stringify({ name: 'fake-turing-5132', main: 'index.cjs' }));
  writeFileSync(join(sdkDir, 'build', 'Release', 'turing_sdk.node'), '');
  writeFileSync(join(sdkDir, 'build', 'Release', 'turing-sdk-variant.json'), JSON.stringify({ variant: 'domestic' }));
  const bigToken = `v3:${'x'.repeat(36 * 1024)}`;
  writeFileSync(join(sdkDir, 'index.cjs'), `
    const fs = require('node:fs');
    const calls = {};
    module.exports = {
      isSupported: () => true,
      getLoadError: () => null,
      configure: (...args) => { calls.configureArgs = args; },
      fetchDeviceToken: async (opts) => {
        calls.fetchOpts = opts;
        fs.writeFileSync(${JSON.stringify(callLog)}, JSON.stringify(calls));
        return ${JSON.stringify(bigToken)};
      },
    };
  `);
  const provider = createTuringDeviceTokenProvider({
    env: { WORKBUDDY_TURING_SDK_DIR: sdkDir, WORKBUDDY_DEVICE_TOKEN: 'on' },
    refreshIntervalMs: 600_000,
  });
  try {
    const token = await provider.ensure(8000);
    assert.equal(token.length, bigToken.length, '必须支持 >32KB 的大设备令牌不被 stdout 截断');
    assert.equal(provider.matchesRegion('cn'), true, 'domestic SDK 匹配国内区');
    assert.equal(provider.matchesRegion('global'), false, 'domestic SDK 不得错发给国际区');
    const calls = JSON.parse(readFileSync(callLog, 'utf8'));
    if (process.platform === 'darwin') {
      assert.equal(calls.configureArgs.length, 4, 'macOS 需传 4 参 configure');
    } else {
      assert.equal(calls.configureArgs.length, 3, 'Windows/非 macOS 对齐官方 5.13.2 传 3 参 configure');
    }
    assert.equal(calls.fetchOpts.usingCachedMessage, true);
    assert.equal(calls.fetchOpts.includesOutdatedMessage, false, '必须传 includesOutdatedMessage=false 避免返回过期离线票');
    assert.equal(calls.fetchOpts.includesDeviceInfo, true);

    const bigFile = join(recDir, 'big-token.txt');
    writeFileSync(bigFile, bigToken);
    assert.equal(readTokenFile(bigFile), bigToken, 'readTokenFile 必须支持 >16KB 的大令牌');
  } finally {
    provider.stop();
    rmSync(recDir, { recursive: true, force: true });
  }
});

test('provider：发现同目录官方 WorkBuddy-app.exe 时优先以其搭配 ELECTRON_RUN_AS_NODE=1 拉起 worker（避免密文暴露 node.exe / DSH）', async () => {
  const { EventEmitter } = await import('node:events');
  const root = mkdtempSync(join(tmpdir(), 'wb-host-exe-'));
  try {
    const { sdkDir } = writeProductFiles(root, { version: '5.13.2' });
    const expectedExe = join(root, 'versions', '5.13.2', 'WorkBuddy-app.exe');
    writeFileSync(expectedExe, '');
    const discovered = discoverTuringSdk({
      env: { WORKBUDDY_APP_EXECUTABLE: join(root, 'WorkBuddy.exe') },
      platform: 'win32',
      skipRegistry: true,
    });
    assert.equal(discovered.sdk?.dir, sdkDir);
    assert.equal(discovered.sdk?.hostExecutable, expectedExe, '必须自动发现同版本目录下的 WorkBuddy-app.exe');

    const spawns = [];
    const provider = createTuringDeviceTokenProvider({
      env: { WORKBUDDY_TURING_SDK_DIR: sdkDir, WORKBUDDY_DEVICE_TOKEN: 'on' },
      platform: 'win32',
      isElectron: false,
      spawn: (cmd, args, options) => {
        spawns.push({ cmd, args, env: options?.env || {} });
        const child = new EventEmitter();
        child.stdout = new EventEmitter();
        child.stdout.setEncoding = () => {};
        child.stderr = new EventEmitter();
        child.stderr.setEncoding = () => {};
        child.kill = () => {};
        queueMicrotask(() => {
          child.stdout.emit('data', `${JSON.stringify({ ok: true, token: 'v3:from-wb-host' })}\n`);
          child.emit('close', 0);
        });
        return child;
      },
      refreshIntervalMs: 600_000,
    });
    try {
      assert.equal(await provider.ensure(2000), 'v3:from-wb-host');
      assert.equal(spawns.length, 1);
      assert.equal(spawns[0].cmd, expectedExe, '必须用 WorkBuddy-app.exe 而不是 node.exe 拉起 Turing SDK worker');
      assert.equal(spawns[0].env.ELECTRON_RUN_AS_NODE, '1', '使用 WorkBuddy-app.exe 拉起 worker 时必须强制 ELECTRON_RUN_AS_NODE=1');
    } finally {
      provider.stop();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('provider：超过 maxAgeMs 硬过期后绝不继续发送陈旧 v3 令牌（yreidev #47）', async () => {
  const { EventEmitter } = await import('node:events');
  let clock = 1_700_000_000_000;
  let shouldFail = false;
  const fakeSdk = { dir: '/fake/turing-sdk', channelId: 109144, productName: 'WorkBuddy', productVersion: '5.13.2', variant: 'domestic' };
  const provider = createTuringDeviceTokenProvider({
    env: { WORKBUDDY_DEVICE_TOKEN: 'on' },
    now: () => clock,
    refreshIntervalMs: 4 * 60_000,
    maxAgeMs: 5 * 60_000,
    retryBaseMs: 30_000,
    discover: () => ({ sdk: fakeSdk, error: '' }),
    spawn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stdout.setEncoding = () => {};
      child.stderr = new EventEmitter();
      child.stderr.setEncoding = () => {};
      child.kill = () => {};
      queueMicrotask(() => {
        if (shouldFail) {
          child.stdout.emit('data', `${JSON.stringify({ ok: false, reason: 'fetch-failed', message: 'offline' })}\n`);
          child.emit('close', 2);
        } else {
          child.stdout.emit('data', `${JSON.stringify({ ok: true, token: `v3:tok-${clock}` })}\n`);
          child.emit('close', 0);
        }
      });
      return child;
    },
  });
  try {
    const t1 = await provider.ensure(2000);
    assert.equal(t1, `v3:tok-${clock}`);
    assert.equal(provider.peek(), t1);
    assert.equal(provider.status().stale, false);

    // 4m30s（软过期但未超 5m 硬上限）：允许返回当前票并触发后台刷新
    shouldFail = true;
    clock += 4 * 60_000 + 30_000;
    assert.equal(provider.peek(), t1, '未超 5 分钟硬上限时仍可用缓存票');

    // 5m01s（超硬上限且刷新失败）：宁可省略 X-Device-Token 也绝不继续发送已过期的 v3 令牌
    clock += 31_000;
    assert.equal(provider.peek(), '', '超过 maxAgeMs 后 peek() 必须返回空串');
    assert.equal(await provider.ensure(500), '', '超过 maxAgeMs 且刷新失败时 ensure() 必须返回空串');
    const st = provider.status();
    assert.equal(st.stale, true);
    assert.equal(st.available, false);
    assert.equal(st.tokenLength, 0);

    // SDK 恢复后（过退避期）：重新拿到新令牌并解除 stale
    shouldFail = false;
    clock += 60_000;
    const t2 = await provider.ensure(2000);
    assert.equal(t2, `v3:tok-${clock}`);
    assert.equal(provider.status().stale, false);
    assert.equal(provider.status().available, true);
  } finally {
    provider.stop();
  }
});
