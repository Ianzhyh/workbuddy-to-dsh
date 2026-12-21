import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  autostartCommand,
  parseAutostartRegOutput,
  posixAutostartPaths,
  readAutostart,
  readAutostartAsync,
  resolveAutostartNodePath,
  setAutostart,
  AUTOSTART_LAUNCHD_LABEL,
  AUTOSTART_VALUE_NAME,
} from './autostart.mjs';

const psExe = 'power' + 'shell.exe';

test('autostartCommand：与托盘脚本同格式（node 绝对路径 + tools/autostart.mjs）', () => {
  const cmd = autostartCommand('C:\\nodejs\\node.exe', 'C:\\my app', 'win32');
  assert.ok(cmd.startsWith('"C:\\nodejs\\node.exe" "'), cmd);
  assert.ok(cmd.includes('autostart.mjs'), cmd);
  assert.ok(cmd.includes('my app'), cmd);

  const macCmd = autostartCommand('/opt/homebrew/bin/node', '/Users/test/workbuddy', 'darwin');
  assert.equal(macCmd, '"/opt/homebrew/bin/node" "/Users/test/workbuddy/tools/autostart.mjs"');
});

test('readAutostart：不支持的系统直接返回 supported:false 且不执行命令', () => {
  let called = 0;
  const r = readAutostart({ platform: 'freebsd', run: () => { called += 1; return { status: 0, stdout: 'x' }; } });
  assert.deepEqual(r, { supported: false, enabled: false, command: '' });
  assert.equal(called, 0);
});

test('readAutostart：解析 Windows 注册表已写入的命令；没有值时为关闭', () => {
  const command = '"C:\\n.exe" "C:\\app\\tools\\autostart.mjs"';
  let seen = null;
  const on = readAutostart({
    platform: 'win32',
    run: (exe, args, opts) => { seen = { exe, args, opts }; return { status: 0, stdout: command, stderr: '' }; },
  });
  assert.equal(on.supported, true);
  assert.equal(on.enabled, true);
  assert.equal(on.command, command);
  assert.equal(seen.exe, psExe);
  assert.ok(seen.args.join(' ').includes(AUTOSTART_VALUE_NAME));

  const off = readAutostart({ platform: 'win32', run: () => ({ status: 0, stdout: '', stderr: '' }) });
  assert.deepEqual(off, { supported: true, enabled: false, command: '' });
});

test('setAutostart：Windows 开启与关闭走 HKCU Run 并回读真实状态', () => {
  const nodePath = 'C:/nodejs/node.exe';
  const root = 'C:/app';
  let saved = '';
  const fake = (exe, args, opts) => {
    const script = args.join(' ');
    if (script.includes('Set-ItemProperty')) { saved = opts.env.WB_AUTOSTART_CMD; return { status: 0, stdout: '', stderr: '' }; }
    if (script.includes('Remove-ItemProperty')) { saved = ''; return { status: 0, stdout: '', stderr: '' }; }
    return { status: 0, stdout: saved, stderr: '' };
  };
  const on = setAutostart(true, { platform: 'win32', root, nodePath, run: fake });
  assert.equal(on.supported, true);
  assert.equal(on.enabled, true);
  assert.equal(on.error, undefined);
  assert.equal(on.command, autostartCommand(nodePath, root, 'win32'));
  assert.equal(saved, on.command);
  assert.equal(readAutostart({ platform: 'win32', run: fake }).enabled, true);

  const off = setAutostart(false, { platform: 'win32', root, run: fake });
  assert.equal(off.enabled, false);
  assert.equal(off.error, undefined);
});

test('macOS LaunchAgent：支持读写 ~/Library/LaunchAgents plist 并调用 launchctl', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-mac-autostart-'));
  const calls = [];
  const run = (exe, args) => {
    calls.push([exe, ...args]);
    return { status: 0, stdout: '', stderr: '' };
  };
  try {
    const init = readAutostart({ platform: 'darwin', home });
    assert.equal(init.supported, true);
    assert.equal(init.enabled, false);
    assert.equal(init.backend, 'launchd');

    const on = setAutostart(true, {
      platform: 'darwin',
      root: '/Applications/workbuddy-to-dsh',
      nodePath: '/opt/homebrew/bin/node',
      isElectron: false,
      home,
      uid: 501,
      run,
    });
    assert.equal(on.supported, true);
    assert.equal(on.enabled, true);
    assert.equal(on.backend, 'launchd');
    assert.ok(on.target.endsWith(`${AUTOSTART_LAUNCHD_LABEL}.plist`));
    assert.ok(calls.some((c) => c[0] === 'launchctl' && c[1] === 'bootstrap' && c[2] === 'gui/501'));

    const reread = readAutostart({ platform: 'darwin', home });
    assert.equal(reread.enabled, true);
    assert.ok(reread.command.includes('/opt/homebrew/bin/node'));
    assert.ok(reread.command.includes('tools/autostart.mjs'));

    const asyncRead = await readAutostartAsync({ platform: 'darwin', home });
    assert.equal(asyncRead.enabled, true);
    assert.equal(asyncRead.backend, 'launchd');

    const off = setAutostart(false, { platform: 'darwin', home, uid: 501, run });
    assert.equal(off.enabled, false);
    assert.equal(readAutostart({ platform: 'darwin', home }).enabled, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('Linux：支持 systemd --user 与 XDG autostart .desktop 读写', () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-linux-autostart-'));
  let enabledUnit = false;
  const runSystemd = (exe, args) => {
    if (exe === 'systemctl' && args[1] === '--version') return { status: 0, stdout: 'systemd 255', stderr: '' };
    if (exe === 'systemctl' && args[1] === 'enable') { enabledUnit = true; return { status: 0, stdout: '', stderr: '' }; }
    if (exe === 'systemctl' && args[1] === 'disable') { enabledUnit = false; return { status: 0, stdout: '', stderr: '' }; }
    if (exe === 'systemctl' && args[1] === 'is-enabled') return { status: enabledUnit ? 0 : 1, stdout: '', stderr: '' };
    return { status: 0, stdout: '', stderr: '' };
  };
  try {
    const on = setAutostart(true, {
      platform: 'linux',
      root: '/opt/workbuddy-to-dsh',
      nodePath: '/usr/bin/node',
      isElectron: false,
      home,
      env: {},
      run: runSystemd,
    });
    assert.equal(on.supported, true);
    assert.equal(on.enabled, true);
    assert.equal(on.backend, 'systemd-user');
    assert.equal(readAutostart({ platform: 'linux', home, env: {}, run: runSystemd }).enabled, true);

    const off = setAutostart(false, { platform: 'linux', home, env: {}, run: runSystemd });
    assert.equal(off.enabled, false);
    assert.equal(readAutostart({ platform: 'linux', home, env: {}, run: runSystemd }).enabled, false);

    // 无 systemd 时自动走 XDG .desktop
    const xdgHome = mkdtempSync(join(tmpdir(), 'wb-linux-xdg-'));
    try {
      const noSys = () => ({ status: 1, stdout: '', stderr: 'no systemd' });
      const onXdg = setAutostart(true, {
        platform: 'linux',
        root: '/home/u/wb',
        nodePath: '/usr/local/bin/node',
        isElectron: false,
        home: xdgHome,
        env: {},
        run: noSys,
      });
      assert.equal(onXdg.enabled, true);
      assert.equal(onXdg.backend, 'xdg-autostart');
      assert.equal(onXdg.target, posixAutostartPaths({ home: xdgHome, env: {} }).xdgDesktop);
      assert.equal(readAutostart({ platform: 'linux', home: xdgHome, env: {}, run: noSys }).enabled, true);
    } finally {
      rmSync(xdgHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('readAutostartAsync：优先快速注册表查询；无结果/失败才回退 PowerShell', async () => {
  const command = '"C:\\nodejs\\node.exe" "C:\\app\\tools\\autostart.mjs"';
  let psCalls = 0;
  const ps = async () => { psCalls += 1; return { status: 0, stdout: 'from-ps', stderr: '' }; };
  const fast = await readAutostartAsync({
    platform: 'win32',
    runAsync: ps,
    runFastAsync: async () => ({ supported: true, enabled: true, command }),
  });
  assert.deepEqual(fast, { supported: true, enabled: true, command });
  assert.equal(psCalls, 0, '快速查询成功时不应启动 PowerShell');

  const fellBack = await readAutostartAsync({
    platform: 'win32',
    runAsync: ps,
    runFastAsync: async () => null,
  });
  assert.equal(fellBack.command, 'from-ps');
  assert.equal(psCalls, 1, '快速查询无结果必须回退 PowerShell');

  const unsupported = await readAutostartAsync({
    platform: 'freebsd',
    runFastAsync: async () => { throw new Error('不该调用'); },
    runAsync: async () => { throw new Error('不该调用'); },
  });
  assert.deepEqual(unsupported, { supported: false, enabled: false, command: '' });
});

test('parseAutostartRegOutput：解析 reg.exe 输出，缺值=关闭，非 UTF-8/异常输出返回 null 交回 PowerShell', () => {
  const command = '"C:\\nodejs\\node.exe" "C:\\app\\tools\\autostart.mjs"';
  const on = parseAutostartRegOutput([
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run',
    '    SecurityHealth    REG_EXPAND_SZ    %windir%\\system32\\SecurityHealthSystray.exe',
    `    ${AUTOSTART_VALUE_NAME}    REG_SZ    ${command}`,
    '',
  ].join('\r\n'));
  assert.deepEqual(on, { supported: true, enabled: true, command });
  assert.deepEqual(parseAutostartRegOutput('HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Run\r\n    Other    REG_SZ    x\r\n'), { supported: true, enabled: false, command: '' });
  assert.equal(parseAutostartRegOutput(`    ${AUTOSTART_VALUE_NAME}    REG_SZ    "C:\\中文\\node.exe"`), null);
  assert.equal(parseAutostartRegOutput('not a registry dump'), null);
});

test('setAutostart：写入失败如实返回错误；非 Windows/macOS/Linux 返回不支持', () => {
  const r = setAutostart(true, {
    platform: 'win32', root: 'C:/app', nodePath: 'node.exe',
    run: (exe, args) => {
      const script = args.join(' ');
      if (script.includes('Set-ItemProperty')) return { status: 1, stdout: '', stderr: 'access denied' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(r.supported, true);
  assert.equal(r.enabled, false);
  assert.match(r.error, /access denied/);
  const unsup = setAutostart(true, { platform: 'sunos', root: '/opt/app' });
  assert.equal(unsup.supported, false);
  assert.equal(unsup.enabled, false);
});

test('resolveAutostartNodePath / setAutostart：Electron 宿主下优先解析独立 node，找不到时拒绝写入宿主二进制', () => {
  const found = resolveAutostartNodePath('E:\\harness\\DeepSeek Harness.exe', {
    platform: 'win32',
    isElectron: true,
    run: (exe, args) => {
      assert.equal(exe, 'where.exe');
      assert.deepEqual(args, ['node']);
      return { status: 0, stdout: 'E:\\nodejs\\node.exe\r\n', stderr: '' };
    },
  });
  assert.deepEqual(found, { ok: true, nodePath: 'E:\\nodejs\\node.exe' });

  const macFound = resolveAutostartNodePath('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness', {
    platform: 'darwin',
    isElectron: true,
    run: () => ({ status: 1, stdout: '', stderr: '' }),
    exists: (p) => p === '/opt/homebrew/bin/node',
  });
  assert.deepEqual(macFound, { ok: true, nodePath: '/opt/homebrew/bin/node' });

  let wroteBad = false;
  const blocked = setAutostart(true, {
    platform: 'win32',
    root: 'E:\\app',
    nodePath: 'E:\\harness\\DeepSeek Harness.exe',
    isElectron: true,
    run: (exe, args) => {
      if (exe === 'where.exe') return { status: 1, stdout: '', stderr: 'not found' };
      if (args.join(' ').includes('Set-ItemProperty')) { wroteBad = true; return { status: 0, stdout: '', stderr: '' }; }
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(blocked.enabled, false);
  assert.equal(wroteBad, false);
  assert.match(blocked.error, /Electron|Node/);
});
