import { test } from 'node:test';
import assert from 'node:assert/strict';
import { autostartCommand, readAutostart, setAutostart, AUTOSTART_VALUE_NAME } from './autostart.mjs';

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
  const calls = [];
  const fake = (exe, args, opts) => {
    calls.push({ exe, args, opts });
    const script = args.join(' ');
    if (script.includes('Set-ItemProperty')) return { status: 0, stdout: '', stderr: '' };
    if (script.includes('Remove-ItemProperty')) return { status: 0, stdout: '', stderr: '' };
    // 查询：开启调用后返回刚写入的命令，删除后返回空
    const hasSet = calls.some((c) => c.args.join(' ').includes('Set-ItemProperty'));
    const hasRemove = calls.some((c) => c.args.join(' ').includes('Remove-ItemProperty'));
    return { status: 0, stdout: hasSet && !hasRemove ? (opts.env.WB_AUTOSTART_CMD || calls.find((c) => c.opts.env?.WB_AUTOSTART_CMD)?.opts.env.WB_AUTOSTART_CMD || '') : '', stderr: '' };
  };
  const on = setAutostart(true, { platform: 'win32', root: 'C:\\app', nodePath: 'C:\\nodejs\\node.exe', run: fake });
  assert.equal(on.supported, true);
  assert.equal(on.enabled, true);
  assert.equal(on.error, undefined);
  assert.equal(on.command, '"C:\\nodejs\\node.exe" "C:\\app\\tools\\autostart.mjs"');
  const setCall = calls.find((c) => c.args.join(' ').includes('Set-ItemProperty'));
  assert.ok(setCall, '应调用 Set-ItemProperty');
  assert.equal(setCall.opts.env.WB_AUTOSTART_CMD, on.command);

  calls.length = 0;
  // 用一个记录型假实现：删除后查询返回空
  const state = { value: '"C:\\nodejs\\node.exe" "C:\\app\\tools\\autostart.mjs"' };
  const fake2 = (exe, args, opts) => {
    const script = args.join(' ');
    if (script.includes('Set-ItemProperty')) { state.value = opts.env.WB_AUTOSTART_CMD; return { status: 0, stdout: '', stderr: '' }; }
    if (script.includes('Remove-ItemProperty')) { state.value = ''; return { status: 0, stdout: '', stderr: '' }; }
    return { status: 0, stdout: state.value, stderr: '' };
  };
  assert.equal(readAutostart({ platform: 'win32', run: fake2 }).enabled, true);
  const off = setAutostart(false, { platform: 'win32', root: 'C:\\app', run: fake2 });
  assert.equal(off.enabled, false);
  assert.equal(off.error, undefined);
});

test('setAutostart：写入失败如实返回错误；非 Windows 返回不支持', () => {
  const r = setAutostart(true, {
    platform: 'win32', root: 'C:\\app', nodePath: 'node.exe',
    run: (exe, args) => {
      const script = args.join(' ');
      if (script.includes('Set-ItemProperty')) return { status: 1, stdout: '', stderr: 'access denied' };
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(r.supported, true);
  assert.equal(r.enabled, false);
  assert.match(r.error, /access denied/);
  const nonWin = setAutostart(true, { platform: 'darwin', root: 'C:\\app' });
  assert.equal(nonWin.supported, false);
  assert.equal(nonWin.enabled, false);
});
