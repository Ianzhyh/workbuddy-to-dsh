import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSpawnNodeEnv, dshBundledNodeCandidates, isSessionScopedNode, resolveStableNode } from './node-runtime.mjs';

test('isSessionScopedNode：识别 WorkBuddy / CodeBuddy 会话内置 Node，不误判系统 Node', () => {
  assert.equal(isSessionScopedNode('C:\\Users\\Alice\\.workbuddy\\binaries\\node\\versions\\22.23.4\\node.exe'), true);
  assert.equal(isSessionScopedNode('/Users/alice/.workbuddy-ai/binaries/node/22/bin/node'), true);
  assert.equal(isSessionScopedNode('C:\\Users\\Alice\\AppData\\Local\\WorkBuddy\\versions\\5.13\\node.exe'), true);
  assert.equal(isSessionScopedNode('C:\\Users\\Alice\\.codebuddy\\binaries\\node\\22\\node.exe'), true);
  assert.equal(isSessionScopedNode('E:\\nodejs\\node.exe'), false);
  assert.equal(isSessionScopedNode('C:\\Program Files\\nodejs\\node.exe'), false);
  assert.equal(isSessionScopedNode('/opt/homebrew/bin/node'), false);
  assert.equal(isSessionScopedNode('E:\\harness\\DeepSeek Harness.exe'), false);
});

test('resolveStableNode：非会话 Node 原样透传，不触发 PATH 扫描', () => {
  let ran = false;
  const out = resolveStableNode('E:\\nodejs\\node.exe', {
    platform: 'win32',
    run: () => { ran = true; return { status: 0, stdout: '' }; },
  });
  assert.equal(out, 'E:\\nodejs\\node.exe');
  assert.equal(ran, false);
});

test('resolveStableNode：会话 Node 优先过滤 PATH 里的会话项并命中自定义盘符系统 Node', () => {
  const sessionExe = 'C:\\Users\\Ian\\.workbuddy\\binaries\\node\\versions\\22.23.4\\node.exe';
  const customSystem = 'E:\\nodejs\\node.exe';
  const out = resolveStableNode(sessionExe, {
    platform: 'win32',
    env: { ProgramFiles: 'C:\\Program Files' },
    run: () => ({
      status: 0,
      stdout: `${sessionExe}\r\n${customSystem}\r\n`,
    }),
    exists: (p) => p === customSystem,
  });
  assert.equal(out, customSystem);
});

test('resolveStableNode：支持 WORKBUDDY_NODE_PATH 覆盖与 macOS/Linux 标准目录回退', () => {
  const sessionMac = '/Users/dev/.workbuddy/binaries/node/versions/22/bin/node';
  assert.equal(
    resolveStableNode(sessionMac, {
      platform: 'darwin',
      env: { WORKBUDDY_NODE_PATH: '/custom/bin/node' },
      run: () => ({ status: 1, stdout: '' }),
      exists: (p) => p === '/custom/bin/node',
    }),
    '/custom/bin/node',
  );
  assert.equal(
    resolveStableNode(sessionMac, {
      platform: 'darwin',
      env: {},
      run: () => ({ status: 1, stdout: '' }),
      exists: (p) => p === '/opt/homebrew/bin/node',
    }),
    '/opt/homebrew/bin/node',
  );
  assert.equal(
    resolveStableNode(sessionMac, {
      platform: 'linux',
      env: {},
      run: () => ({ status: 1, stdout: '' }),
      exists: (p) => p === '/usr/bin/node',
    }),
    '/usr/bin/node',
  );
});

test('resolveStableNode：Electron 宿主（DSH Desktop）优先改用 DSH 自带 Node，不再复用宿主 exe', () => {
  const hostExe = 'E:\\harness\\DeepSeek Harness.exe';
  const bundled = 'E:\\harness\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe';
  let pathScanned = false;
  const out = resolveStableNode(hostExe, {
    platform: 'win32',
    electron: true,
    env: { ProgramFiles: 'C:\\Program Files' },
    run: () => { pathScanned = true; return { status: 0, stdout: 'E:\\nodejs\\node.exe\r\n' }; },
    exists: (p) => p === bundled || p === 'E:\\nodejs\\node.exe',
  });
  assert.equal(out, bundled);
  assert.equal(pathScanned, false, '命中自带 Node 后不应再扫 PATH');
});

test('resolveStableNode：Electron 宿主没有自带 Node 时回退 PATH / 系统 Node，全落空才回退宿主 exe', () => {
  const hostExe = 'E:\\harness\\DeepSeek Harness.exe';
  const fromPath = resolveStableNode(hostExe, {
    platform: 'win32',
    electron: true,
    env: {},
    run: () => ({ status: 0, stdout: 'E:\\nodejs\\node.exe\r\n' }),
    exists: (p) => p === 'E:\\nodejs\\node.exe',
  });
  assert.equal(fromPath, 'E:\\nodejs\\node.exe');

  const system = resolveStableNode(hostExe, {
    platform: 'win32',
    electron: true,
    env: { ProgramFiles: 'C:\\Program Files' },
    run: () => ({ status: 1, stdout: '' }),
    exists: (p) => p === 'C:\\Program Files\\nodejs\\node.exe',
  });
  assert.equal(system, 'C:\\Program Files\\nodejs\\node.exe');

  const fallback = resolveStableNode(hostExe, {
    platform: 'win32',
    electron: true,
    env: {},
    run: () => ({ status: 1, stdout: '' }),
    exists: () => false,
  });
  assert.equal(fallback, hostExe);
});

test('resolveStableNode：Electron 宿主下 WORKBUDDY_NODE_PATH 可显式覆盖，但指向宿主 exe 时忽略', () => {
  const hostExe = 'E:\\harness\\DeepSeek Harness.exe';
  const custom = 'D:\\node\\node.exe';
  assert.equal(
    resolveStableNode(hostExe, {
      platform: 'win32',
      electron: true,
      env: { WORKBUDDY_NODE_PATH: custom },
      run: () => ({ status: 1, stdout: '' }),
      exists: (p) => p === custom,
    }),
    custom,
  );
  assert.equal(
    resolveStableNode(hostExe, {
      platform: 'win32',
      electron: true,
      env: { WORKBUDDY_NODE_PATH: hostExe, ProgramFiles: 'C:\\Program Files' },
      run: () => ({ status: 1, stdout: '' }),
      exists: (p) => p === hostExe || p === 'C:\\Program Files\\nodejs\\node.exe',
    }),
    'C:\\Program Files\\nodejs\\node.exe',
  );
});

test('dshBundledNodeCandidates：覆盖安装目录自带、DSH_RUNTIME 与 ~/.dsh 运行时三种来源', () => {
  const win = dshBundledNodeCandidates('win32', {
    DSH_RUNTIME: 'D:\\dsh\\runtime',
    USERPROFILE: 'C:\\Users\\Alice',
  }, 'E:\\harness\\DeepSeek Harness.exe');
  assert.ok(win.includes('E:\\harness\\resources\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'));
  assert.ok(win.includes('D:\\dsh\\runtime\\primary-runtime\\dependencies\\node\\bin\\node.exe'));
  assert.ok(win.includes('C:\\Users\\Alice\\.dsh\\dsh-runtimes\\dsh-primary-runtime\\dependencies\\node\\bin\\node.exe'));

  const mac = dshBundledNodeCandidates('darwin', { HOME: '/Users/alice' }, '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness');
  assert.ok(mac.includes('/Applications/DeepSeek Harness.app/Contents/Resources/runtime/primary-runtime/dependencies/node/bin/node'));
});

test('buildSpawnNodeEnv：剥离 NODE_OPTIONS 并合并附加键值', () => {
  const out = buildSpawnNodeEnv('E:\\nodejs\\node.exe', {
    PATH: 'x',
    NODE_OPTIONS: '--require=/tmp/shim.cjs',
  }, { DASHBOARD_OPEN_BROWSER: '0' });
  assert.equal('NODE_OPTIONS' in out, false);
  assert.equal(out.DASHBOARD_OPEN_BROWSER, '0');
  assert.equal(out.PATH, 'x');
});
