/**
 * 桌面免吊销换号（lib/desktop-safe-switch.mjs）隔离单测：
 * 全部在 mkdtemp 临时目录 + 注入进程/启动钩子里跑，绝不触碰真实客户端进程或登录文件。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  normalizeEdition,
  buildSavedSnapshotName,
  inspectDesktopEditions,
  matchPosixEditionProcesses,
  parsePsProcessRows,
  prepareDesktopSafeSwitch,
} from './desktop-safe-switch.mjs';

function makeTempDir() {
  const root = mkdtempSync(join(tmpdir(), 'wb-safe-switch-'));
  return {
    root,
    cleanup: () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } },
  };
}

test('normalizeEdition & buildSavedSnapshotName：规范化版本标识并构造唯一快照名', () => {
  assert.equal(normalizeEdition('cn'), 'cn');
  assert.equal(normalizeEdition('CN'), 'cn');
  assert.equal(normalizeEdition('global'), 'global');
  assert.equal(normalizeEdition('ai'), 'global');
  assert.equal(normalizeEdition('intl'), 'global');
  assert.equal(normalizeEdition('unknown'), '');

  const name = buildSavedSnapshotName('workbuddy-desktop', '1df8ca6b-1782-4ddd', '20261217T120000');
  assert.equal(name, 'workbuddy-desktop.20261217T120000.saved-1df8ca6b.info');
});

test('inspectDesktopEditions：同时独立探测国内版 CN 与国际版 AI 状态', () => {
  const tmp = makeTempDir();
  try {
    const cnFile = join(tmp.root, 'workbuddy-desktop.info');
    const cnExe = join(tmp.root, 'WorkBuddy.exe');
    writeFileSync(cnFile, JSON.stringify({
      account: { uid: 'uid-cn-1111', uin: '3301001' },
      auth: { domain: 'www.workbuddy.cn' },
    }));
    writeFileSync(cnExe, 'stub');

    const res = inspectDesktopEditions({
      resolveEditionActiveAuthFile: (ed) => (ed === 'cn' ? cnFile : ''),
      resolveEditionLauncherExe: (ed) => (ed === 'cn' ? cnExe : ''),
      findRunningEditionProcesses: (ed) => (ed === 'cn' ? [{ pid: 9001, name: 'WorkBuddy-app.exe', path: cnExe }] : []),
    });
    assert.equal(res.ok, true);
    assert.equal(res.editions.cn.hasActiveLogin, true);
    assert.equal(res.editions.cn.running, true);
    assert.equal(res.editions.cn.runningCount, 1);
    assert.equal(res.editions.cn.account.uid, 'uid-cn-1111');
    assert.equal(res.editions.global.hasActiveLogin, false);
    assert.equal(res.editions.global.running, false);
  } finally {
    tmp.cleanup();
  }
});

test('prepareDesktopSafeSwitch：先备份校验 + 存档 + 停进程 + 删活动文件与残留登出标记 + 重开客户端（绝不写 .logged-out）', async () => {
  const tmp = makeTempDir();
  try {
    const cnDir = join(tmp.root, 'cn-auth');
    const aiDir = join(tmp.root, 'ai-auth');
    mkdirSync(cnDir, { recursive: true });
    mkdirSync(aiDir, { recursive: true });

    const cnActive = join(cnDir, 'workbuddy-desktop.info');
    const aiActive = join(aiDir, 'workbuddy-desktop-ai.info');
    const payload = JSON.stringify({
      account: { uid: '1df8ca6b-1782-4ddd-ac4a-83eb13298ad2', uin: '330101' },
      auth: { domain: 'www.workbuddy.cn', accessToken: 'tok-cn' },
    });
    writeFileSync(cnActive, payload);
    writeFileSync(`${cnActive}.logged-out`, '1');
    writeFileSync(`${cnActive}.logout-origin.json`, '{"origin":"old"}');
    writeFileSync(aiActive, JSON.stringify({ account: { uid: 'uid-ai' }, auth: { domain: 'www.workbuddy.ai' } }));

    const fakeExe = join(tmp.root, 'WorkBuddy.exe');
    writeFileSync(fakeExe, 'exe-stub');

    let running = [{ pid: 4321, name: 'WorkBuddy-app.exe', path: fakeExe }];
    const events = [];

    const out = await prepareDesktopSafeSwitch({ edition: 'cn', closeClient: true, relaunchClient: true }, {
      resolveEditionActiveAuthFile: (ed) => (ed === 'cn' ? cnActive : aiActive),
      resolveEditionLauncherExe: (ed) => (ed === 'cn' ? fakeExe : ''),
      findRunningEditionProcesses: (ed) => (ed === 'cn' ? running : [{ pid: 8888, name: 'WorkBuddyAI.exe', path: '' }]),
      stopEditionProcesses: async (ed) => {
        events.push(`stop:${ed}`);
        running = [];
        return { closed: 1, remaining: [] };
      },
      onArchiveSweep: async () => { events.push('archive-sweep'); },
      launchClient: (exe) => { events.push(`launch:${exe}`); return true; },
    });

    assert.equal(out.ok, true, out.error);
    assert.equal(out.edition, 'cn');
    assert.equal(out.closedCount, 1);
    assert.equal(out.relaunched, true);
    assert.match(out.snapshotName, /^workbuddy-desktop\.\d{8}T\d{6}\.saved-1df8ca6b\.info$/);
    assert.equal(existsSync(out.snapshotPath), true, '快照文件必须落盘');
    assert.equal(readFileSync(out.snapshotPath, 'utf8'), payload, '快照内容必须与原活动文件逐字节一致');
    assert.equal(existsSync(cnActive), false, '活动 .info 应已移除');
    assert.equal(existsSync(`${cnActive}.logged-out`), false, '残留 .logged-out 应已清理且绝不重写');
    assert.equal(existsSync(`${cnActive}.logout-origin.json`), false, '残留 logout-origin 应已清理');
    assert.equal(existsSync(aiActive), true, '另一版本（国际版 AI）文件绝不受影响');
    assert.deepEqual(events, ['archive-sweep', 'stop:cn', `launch:${fakeExe}`], '顺序必须严格为：备份存档 → 停进程 → 删活动文件 → 重开');
  } finally {
    tmp.cleanup();
  }
});

test('prepareDesktopSafeSwitch：closeClient=false 且客户端正在运行时先留备份并中止，不删活动文件', async () => {
  const tmp = makeTempDir();
  try {
    const active = join(tmp.root, 'workbuddy-desktop-ai.info');
    writeFileSync(active, JSON.stringify({ account: { uid: '52627d74-0000' }, auth: { domain: 'www.workbuddy.ai' } }));
    const out = await prepareDesktopSafeSwitch({ edition: 'global', closeClient: false }, {
      resolveEditionActiveAuthFile: () => active,
      resolveEditionLauncherExe: () => '',
      findRunningEditionProcesses: () => [{ pid: 7777, name: 'WorkBuddyAI.exe', path: '' }],
    });
    assert.equal(out.ok, false);
    assert.equal(out.code, 'client-running');
    assert.equal(existsSync(active), true, '未关闭客户端时绝不能移除活动文件（避免 WB-44172 无效操作）');
    const saved = readdirSync(tmp.root).filter((f) => f.includes('.saved-52627d74.info'));
    assert.equal(saved.length, 1, '即使中止，备份快照也已提前落好');
  } finally {
    tmp.cleanup();
  }
});

test('prepareDesktopSafeSwitch：无活动登录或非法版本清晰返回错误码', async () => {
  const badEd = await prepareDesktopSafeSwitch({ edition: 'mars' });
  assert.equal(badEd.ok, false);
  assert.equal(badEd.code, 'invalid-edition');

  const noFile = await prepareDesktopSafeSwitch({ edition: 'cn' }, {
    resolveEditionActiveAuthFile: () => '',
  });
  assert.equal(noFile.ok, false);
  assert.equal(noFile.code, 'no-active-login');
});

test('POSIX 进程解析与版本隔离：精确区分国内版/国际版，绝不误匹配 workbuddy-bridge 自身', () => {
  const psOut = [
    '  1201 /Applications/WorkBuddy.app/Contents/MacOS/Electron /Applications/WorkBuddy.app/Contents/MacOS/Electron --type=renderer',
    '  1202 /Applications/WorkBuddy AI.app/Contents/MacOS/WorkBuddy AI /Applications/WorkBuddy AI.app/Contents/MacOS/WorkBuddy AI',
    '  1203 node /Users/test/workbuddy-to-dsh/bridge/workbuddy-bridge.mjs',
    '  1204 /opt/WorkBuddy/workbuddy /opt/WorkBuddy/workbuddy --no-sandbox',
    `${String(process.pid).padStart(6)} workbuddy /opt/WorkBuddy/workbuddy`,
  ].join('\n');
  const rows = parsePsProcessRows(psOut);
  const cn = matchPosixEditionProcesses(rows, 'cn');
  const global = matchPosixEditionProcesses(rows, 'global');
  assert.deepEqual(cn.map((r) => r.pid), [1201, 1204], '国内版应命中 Electron(.app) 与 linux binary，不能误杀 bridge 或国际版');
  assert.deepEqual(global.map((r) => r.pid), [1202], '国际版只命中 WorkBuddy AI.app');
});
