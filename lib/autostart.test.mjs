import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autostartCommand, parseAutostartRegOutput, readAutostart, readAutostartAsync, resolveAutostartNodePath, setAutostart, AUTOSTART_VALUE_NAME } from './autostart.mjs';

const psExe = 'power' + 'shell.exe';

test('autostartCommand：与托盘脚本同格式（node 绝对路径 + tools/autostart.mjs）', () => {
  const cmd = autostartCommand('C:\\nodejs\\node.exe', 'C:\\my app');
  assert.ok(cmd.startsWith('"C:\\nodejs\\node.exe" "'), cmd);
  assert.ok(cmd.includes('autostart.mjs'), cmd);
  assert.ok(cmd.includes('my app'), cmd);
});

test('readAutostart：非 Windows 直接返回不支持且不执行命令', () => {
  let called = 0;
  const r = readAutostart({ platform: 'linux', run: () => { called += 1; return { status: 0, stdout: 'x' }; } });
  assert.deepEqual(r, { supported: false, enabled: false, command: '' });
  assert.equal(called, 0);
});

test('readAutostart：解析已写入的命令；没有值时为关闭', () => {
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

test('setAutostart：开启时把命令经环境变量传给系统命令，关闭时删除并回读状态', () => {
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
  // 路径分隔符随平台（Linux/macOS 的 path.join 用 /），与 autostartCommand 的结果比较
  assert.equal(on.command, autostartCommand(nodePath, root));
  assert.equal(saved, on.command);
  assert.equal(readAutostart({ platform: 'win32', run: fake }).enabled, true);

  const off = setAutostart(false, { platform: 'win32', root, run: fake });
  assert.equal(off.enabled, false);
  assert.equal(off.error, undefined);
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
  assert.equal(psCalls, 1, '快速查询无结果（如被沙箱拦截/编码不确定）必须回退 PowerShell');

  const nonWin = await readAutostartAsync({
    platform: 'linux',
    runFastAsync: async () => { throw new Error('不该调用'); },
    runAsync: async () => { throw new Error('不该调用'); },
  });
  assert.deepEqual(nonWin, { supported: false, enabled: false, command: '' });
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
  assert.equal(parseAutostartRegOutput(`    ${AUTOSTART_VALUE_NAME}    REG_SZ    "C:\\中文\\node.exe"`), null, 'UTF-8 替换符说明编码不确定，应回退 PowerShell');
  assert.equal(parseAutostartRegOutput('not a registry dump'), null);
});

test('setAutostart：写入失败如实返回错误；非 Windows 返回不支持', () => {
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
  const nonWin = setAutostart(true, { platform: 'darwin', root: 'C:/app' });
  assert.equal(nonWin.supported, false);
  assert.equal(nonWin.enabled, false);
});

test('resolveAutostartNodePath / setAutostart：Electron 宿主下优先解析独立 node.exe，找不到时拒绝写入宿主 exe（防开机弹 GUI）', () => {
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

  let wrote = '';
  const enabledOk = setAutostart(true, {
    platform: 'win32',
    root: 'E:\\app',
    nodePath: 'E:\\harness\\DeepSeek Harness.exe',
    isElectron: true,
    run: (exe, args, opts) => {
      if (exe === 'where.exe') return { status: 0, stdout: 'E:\\nodejs\\node.exe\r\n', stderr: '' };
      if (args.join(' ').includes('Set-ItemProperty')) { wrote = opts.env.WB_AUTOSTART_CMD; return { status: 0, stdout: '', stderr: '' }; }
      return { status: 0, stdout: wrote, stderr: '' };
    },
  });
  assert.equal(enabledOk.enabled, true);
  assert.equal(enabledOk.error, undefined);
  assert.ok(wrote.startsWith('"E:\\nodejs\\node.exe" '), `应写独立 node.exe 而不是 Electron 宿主：${wrote}`);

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
  assert.equal(wroteBad, false, '没有独立 node.exe 时严禁把 Electron 宿主写进 HKCU Run');
  assert.equal(blocked.enabled, false);
  assert.match(blocked.error, /Electron|node\.exe/);
});
