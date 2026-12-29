/**
 * 切号失败必须**回滚并如实报告**（1.20.0）。
 *
 * 原实现无论桥起没起来都回 `switched:true`：面板显示"已切换"，实际还在旧账号，
 * 最坏情况桥是停着的。这里用注入的 deps 精确控制每一步的成败，钉住：
 *   写 state 失败 → 不动桥；停桥失败 → 回滚 state；起桥失败 / 账号不符 →
 *   回滚 state 并用旧账号恢复；原本没跑 → 失败后保持停止。
 * 顺带钉住生命周期串行：并发两次切号不能交错。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

const { switchDesktopAccount, switchAccount } = await import('../../dashboard/server.mjs');

const ACCOUNTS = [
  { name: 'a.info', path: '/auth/a.info', usable: true, userId: 'u1', account: '111' },
  { name: 'b.info', path: '/auth/b.info', usable: true, userId: 'u2', account: '222' },
];

function makeHarness(overrides = {}) {
  let state = { authFile: '/auth/a.info', authFileDesktopUid: 'u1', authFilePinnedAt: 't0' };
  const calls = [];
  const applyPatch = (patch) => {
    const next = { ...state };
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || v === null) delete next[k];
      else next[k] = v;
    }
    state = next;
  };
  const deps = {
    listAccountFiles: async () => ({ accounts: ACCOUNTS.map((a) => ({ ...a })), desktopUid: 'desktop-uid' }),
    bridgeHealth: async () => ({ running: true, ok: true, body: { auth: { userId: 'u1' } } }),
    stopBridgeAndWait: async () => { calls.push('stop'); return { stopped: true, pid: 10 }; },
    startBridgeAndWait: async (opts = {}) => {
      calls.push(`start:${opts.authFile || '(default)'}`);
      return { started: true, reused: false, pid: 11, health: { auth: { userId: 'u2' } } };
    },
    readState: () => ({ ...state }),
    writeStateStrict: (patch) => { applyPatch(patch); },
    writeState: (patch) => { applyPatch(patch); },
    clearProbeResults: () => {},
    invalidateQuotaCache: () => {},
    ...overrides,
  };
  return { deps, calls, state: () => ({ ...state }) };
}

test('切号成功：先写 state，再停旧桥、起新桥', async () => {
  const h = makeHarness();
  const out = await switchDesktopAccount('b.info', h.deps);
  assert.equal(out.switched, true, out.error);
  assert.equal(out.restarted, true);
  assert.equal(h.state().authFile, '/auth/b.info');
  assert.deepEqual(h.calls, ['stop', 'start:/auth/b.info']);
});

test('写 state 失败：桥一点都不动，并如实返回失败', async () => {
  const h = makeHarness({
    writeStateStrict: () => { throw new Error('disk full'); },
  });
  const out = await switchDesktopAccount('b.info', h.deps);
  assert.equal(out.switched, false);
  assert.match(out.error, /无法写入账号选择.*disk full/);
  assert.deepEqual(h.calls, [], '写不进状态就不该停桥');
  assert.equal(h.state().authFile, '/auth/a.info');
});

test('停桥失败：回滚 state，不起新桥', async () => {
  const h = makeHarness({
    stopBridgeAndWait: async () => ({ stopped: false, error: 'pid 10 在 8 秒内没有退出' }),
  });
  const out = await switchDesktopAccount('b.info', h.deps);
  assert.equal(out.switched, false);
  assert.match(out.error, /旧桥没能停下来/);
  assert.deepEqual(h.calls, []);
  assert.equal(h.state().authFile, '/auth/a.info', 'state 必须回到原值');
});

test('新账号起不来：回滚 state 并用旧账号恢复，结果不是成功', async () => {
  const h = makeHarness({
    startBridgeAndWait: async (opts = {}) => {
      h.calls.push(`start:${opts.authFile || '(default)'}`);
      if (opts.authFile === '/auth/b.info') {
        return { started: false, error: '新进程启动失败：EADDRINUSE' };
      }
      return { started: true, reused: true, health: { auth: { userId: 'u1' } } };
    },
  });
  const out = await switchDesktopAccount('b.info', h.deps);
  assert.equal(out.switched, false);
  assert.equal(out.rolledBack, true);
  assert.match(out.error, /EADDRINUSE/);
  assert.match(out.error, /已恢复原账号/);
  assert.deepEqual(h.calls, ['stop', 'start:/auth/b.info', 'start:/auth/a.info']);
  assert.equal(h.state().authFile, '/auth/a.info');
  assert.equal(h.state().authFileDesktopUid, 'u1');
});

test('桥起来了但登录的是别的账号（目标文件被客户端换号覆盖）：按失败回滚', async () => {
  const h = makeHarness({
    startBridgeAndWait: async (opts = {}) => {
      h.calls.push(`start:${opts.authFile || '(default)'}`);
      return { started: true, reused: false, health: { auth: { userId: opts.authFile === '/auth/b.info' ? 'u1' : 'u1' } } };
    },
  });
  const out = await switchDesktopAccount('b.info', h.deps);
  assert.equal(out.switched, false);
  assert.match(out.error, /账号与目标不一致/);
  assert.equal(h.state().authFile, '/auth/a.info');
});

test('原本桥没跑：失败后保持停止（不顺手用旧账号起一个用户没要求的桥）', async () => {
  const h = makeHarness({
    bridgeHealth: async () => ({ running: false, ok: false }),
    startBridgeAndWait: async (opts = {}) => {
      h.calls.push(`start:${opts.authFile || '(default)'}`);
      return { started: false, error: '新进程启动失败' };
    },
  });
  const out = await switchDesktopAccount('b.info', h.deps);
  assert.equal(out.switched, false);
  assert.deepEqual(h.calls, ['start:/auth/b.info'], '只尝试过新账号，没有额外拉起旧账号');
  assert.equal(h.state().authFile, '/auth/a.info');
});

test('目标账号登录已过期：直接拒绝（说清原因），不写 state、不动桥', async () => {
  const h = makeHarness({
    listAccountFiles: async () => ({
      accounts: ACCOUNTS.map((a) => ({ ...a, expiresAt: Date.now() - 60_000, remainingMs: -60_000 })),
      desktopUid: 'desktop-uid',
    }),
  });
  await assert.rejects(() => switchDesktopAccount('b.info', h.deps), /已过期/);
  assert.deepEqual(h.calls, [], '已知过期的目标不该先停旧桥');
  assert.equal(h.state().authFile, '/auth/a.info');
});

test('并发两次切号必须串行（停/起不交错），最终状态与最后一次一致', async () => {
  const events = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let targetUid = 'u1';
  const h = makeHarness({
    stopBridgeAndWait: async () => {
      events.push('stop:begin');
      await sleep(40);
      events.push('stop:end');
      return { stopped: true };
    },
    startBridgeAndWait: async (opts = {}) => {
      events.push(`start:begin:${opts.authFile}`);
      await sleep(40);
      events.push(`start:end:${opts.authFile}`);
      targetUid = opts.authFile === '/auth/b.info' ? 'u2' : 'u1';
      return { started: true, reused: false, health: { auth: { userId: targetUid } } };
    },
  });
  const [first, second] = await Promise.all([
    switchDesktopAccount('b.info', h.deps),
    switchDesktopAccount('a.info', h.deps),
  ]);
  assert.equal(first.switched, true, first.error);
  assert.equal(second.switched, true, second.error);
  /*
   * 串行 = 每一段 begin/end 成对相邻；交错的话会出现
   *   stop:begin, stop:begin, stop:end, stop:end …
   */
  for (let i = 0; i < events.length; i += 2) {
    const [begin, end] = [events[i], events[i + 1]];
    assert.match(begin, /:begin/);
    assert.match(end, /:end/);
    assert.equal(begin.replace(':begin', ''), end.replace(':end', ''),
      `第 ${i / 2 + 1} 段操作被交错：${events.join(' | ')}`);
  }
  assert.equal(h.state().authFile, '/auth/a.info', '最终状态应是最后一次切换的账号');
});

test('switchAccount：目标拥有健康插件凭据时直接免重启热切（含 plugin:<uid> 与双凭据桌面文件名）', async () => {
  const calls = [];
  const baseDeps = {
    listAccountFiles: async () => ({ accounts: ACCOUNTS.map((a) => ({ ...a })), desktopUid: 'u1' }),
    bridgeHealth: async () => ({ running: true, ok: true, body: { auth: { source: 'plugin', userId: 'u2' } } }),
    bridgeAuthCredentials: async () => ({
      credentials: [
        { uid: 'u2', region: 'cn', nickname: 'User2', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
        { uid: 'u-only', region: 'global', nickname: 'PluginOnly', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      ],
    }),
    bridgeAuthSource: async () => ({ configured: 'auto', envPinned: false }),
    bridgeAuthActive: async (uid) => { calls.push(`active:${uid}`); return { ok: true }; },
    bridgeSetAuthSource: async (src) => { calls.push(`source:${src}`); return { ok: true }; },
    clearProbeResults: () => { calls.push('clearProbe'); },
    invalidateQuotaCache: () => { calls.push('invalidateQuota'); },
    switchDesktopAccount: async (f) => { calls.push(`desktop:${f}`); return { switched: true, restarted: true }; },
  };

  // 1. 双凭据桌面文件名 → 走热切，不重启桥
  const r1 = await switchAccount('b.info', {}, baseDeps);
  assert.equal(r1.switched, true);
  assert.equal(r1.hotSwitched, true);
  assert.equal(r1.restarted, false);
  assert.equal(r1.source, 'plugin');
  assert.deepEqual(calls, ['active:u2', 'source:plugin', 'clearProbe', 'invalidateQuota']);

  // 2. 纯插件账号 plugin:<uid> → 热切成功
  calls.length = 0;
  const r2 = await switchAccount('plugin:u-only', {}, baseDeps);
  assert.equal(r2.switched, true);
  assert.equal(r2.hotSwitched, true);
  assert.equal(r2.restarted, false);
  assert.equal(r2.account.domain, 'www.workbuddy.ai');
  assert.deepEqual(calls, ['active:u-only', 'source:plugin', 'clearProbe', 'invalidateQuota']);

  // 3. forceDesktop: true → 跳过热切，走桌面文件重启
  calls.length = 0;
  const r3 = await switchAccount('b.info', { forceDesktop: true }, baseDeps);
  assert.equal(r3.switched, true);
  assert.equal(r3.restarted, true);
  assert.ok(calls.includes('desktop:b.info'));

  // 4. env 锁定 desktop 时拒绝纯插件账号
  await assert.rejects(
    () => switchAccount('plugin:u-only', {}, {
      ...baseDeps,
      bridgeAuthSource: async () => ({ configured: 'desktop', envPinned: true }),
    }),
    /环境变量锁定为 desktop/,
  );
});

test('switchAccount：来源已锁定为 plugin 时热切插件账号不再重复写来源，也不误报失败', async () => {
  const calls = [];
  const deps = {
    listAccountFiles: async () => ({ accounts: ACCOUNTS.map((a) => ({ ...a })), desktopUid: 'u1' }),
    bridgeHealth: async () => ({ running: true, ok: true, body: { auth: { source: 'plugin', userId: 'u2' } } }),
    bridgeAuthCredentials: async () => ({
      activeUid: 'u2',
      credentials: [
        { uid: 'u2', region: 'cn', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
        { uid: 'u-only', region: 'global', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      ],
    }),
    bridgeAuthSource: async () => ({ configured: 'plugin', envPinned: true }),
    bridgeAuthActive: async (uid) => { calls.push(`active:${uid}`); return { ok: true }; },
    bridgeSetAuthSource: async (src) => { calls.push(`source:${src}`); return { ok: false, error: 'should not be called' }; },
    clearProbeResults: () => { calls.push('clearProbe'); },
    invalidateQuotaCache: () => { calls.push('invalidateQuota'); },
  };
  const out = await switchAccount('plugin:u-only', {}, deps);
  assert.equal(out.switched, true, out.error);
  assert.equal(out.hotSwitched, true);
  assert.deepEqual(calls, ['active:u-only', 'clearProbe', 'invalidateQuota']);
});

test('switchAccount：env 锁定为 auto 时拒绝纯插件热切，且不先改 active', async () => {
  const calls = [];
  const deps = {
    listAccountFiles: async () => ({ accounts: ACCOUNTS.map((a) => ({ ...a })), desktopUid: 'u1' }),
    bridgeHealth: async () => ({ running: true, ok: true, body: { auth: { source: 'auto', userId: 'u2' } } }),
    bridgeAuthCredentials: async () => ({
      credentials: [{ uid: 'u-only', region: 'global', expiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    }),
    bridgeAuthSource: async () => ({ configured: 'auto', envPinned: true }),
    bridgeAuthActive: async (uid) => { calls.push(`active:${uid}`); return { ok: true }; },
    bridgeSetAuthSource: async (src) => { calls.push(`source:${src}`); return { ok: true }; },
  };
  await assert.rejects(() => switchAccount('plugin:u-only', {}, deps), /环境变量锁定为 auto/);
  assert.deepEqual(calls, [], '被 env 锁定时必须在改 active 之前拒绝');
});

test('switchAccount：热切写来源失败时回滚 active，不留下半切换状态', async () => {
  const calls = [];
  const deps = {
    listAccountFiles: async () => ({ accounts: ACCOUNTS.map((a) => ({ ...a })), desktopUid: 'u1' }),
    bridgeHealth: async () => ({ running: true, ok: true, body: { auth: { source: 'auto', userId: 'u2' } } }),
    bridgeAuthCredentials: async () => ({
      activeUid: 'u2',
      credentials: [{ uid: 'u-only', region: 'global', expiresAt: new Date(Date.now() + 3600_000).toISOString() }],
    }),
    bridgeAuthSource: async () => ({ configured: 'auto', envPinned: false }),
    bridgeAuthActive: async (uid) => { calls.push(`active:${uid}`); return { ok: true }; },
    bridgeSetAuthSource: async (src) => { calls.push(`source:${src}`); return { ok: false, error: '磁盘写失败' }; },
  };
  const out = await switchAccount('plugin:u-only', {}, deps);
  assert.equal(out.switched, false);
  assert.match(out.error, /磁盘写失败/);
  assert.deepEqual(calls, ['active:u-only', 'source:plugin', 'active:u2']);
});

test('switchAccount：桥未运行时从本地 source.json 读取 plugin 来源，先改本地来源再切桌面', async () => {
  const calls = [];
  let localSource = 'plugin';
  const deps = {
    listAccountFiles: async () => ({ accounts: ACCOUNTS.map((a) => ({ ...a })), desktopUid: 'u1' }),
    bridgeAuthSource: async () => { throw new Error('ECONNREFUSED'); },
    readLocalAuthSource: async () => ({ configured: localSource, envPinned: false, desktopUid: 'u1' }),
    writeLocalAuthSource: async (src, opts) => {
      calls.push(`local:${src}${opts?.desktopUid ? `:${opts.desktopUid}` : ''}`);
      localSource = src;
      return { ok: true, configured: src };
    },
    switchDesktopAccount: async (file) => {
      calls.push(`desktop:${file}:${localSource}`);
      return localSource === 'plugin'
        ? { switched: false, restarted: false, error: '桥登录的账号与目标不一致' }
        : { switched: true, restarted: true };
    },
  };
  const out = await switchAccount('b.info', {}, deps);
  assert.equal(out.switched, true, out.error);
  assert.deepEqual(calls, ['local:auto', 'desktop:b.info:auto']);
});

test('switchAccount：桥未运行时切桌面失败，把本地 source.json 恢复为 plugin 并保留原基线', async () => {
  const calls = [];
  let localSource = 'plugin';
  const deps = {
    listAccountFiles: async () => ({ accounts: ACCOUNTS.map((a) => ({ ...a })), desktopUid: 'u1' }),
    bridgeAuthSource: async () => { throw new Error('ECONNREFUSED'); },
    readLocalAuthSource: async () => ({ configured: localSource, envPinned: false, desktopUid: 'u1' }),
    writeLocalAuthSource: async (src, opts) => {
      calls.push(`local:${src}${opts?.desktopUid ? `:${opts.desktopUid}` : ''}`);
      localSource = src;
      return { ok: true, configured: src };
    },
    switchDesktopAccount: async (file) => {
      calls.push(`desktop:${file}:${localSource}`);
      return { switched: false, restarted: false, error: '新进程启动失败' };
    },
  };
  const out = await switchAccount('b.info', {}, deps);
  assert.equal(out.switched, false);
  assert.match(out.error, /新进程启动失败/);
  assert.deepEqual(calls, ['local:auto', 'desktop:b.info:auto', 'local:plugin:u1']);
  assert.equal(localSource, 'plugin');
});

/**
 * 切到「只有桌面登录文件」的账号时，来源还停在 plugin 的场景。
 *
 * 模拟真实桥：重启后按当前来源挑凭据。来源是 plugin 时，目标账号没有插件凭据，
 * 桥仍会选中旧的插件账号（u1），与目标桌面账号（u2）不一致 → 切换被回滚。
 */
function makeSourceSwitchHarness({ configured = 'plugin', envPinned = false } = {}) {
  const calls = [];
  let source = configured;
  const deps = {
    listAccountFiles: async () => ({ accounts: ACCOUNTS.map((a) => ({ ...a })), desktopUid: 'desktop-uid' }),
    bridgeHealth: async () => ({ running: true, ok: true, body: { auth: { source } } }),
    bridgeAuthCredentials: async () => ({
      credentials: [
        { uid: 'u1', region: 'cn', nickname: 'OldPlugin', expiresAt: new Date(Date.now() + 3600_000).toISOString() },
      ],
    }),
    bridgeAuthSource: async () => ({ configured: source, envPinned }),
    bridgeAuthActive: async (uid) => { calls.push(`active:${uid}`); return { ok: true }; },
    bridgeSetAuthSource: async (next) => {
      calls.push(`source:${next}`);
      if (envPinned) return { ok: false, error: `credential source is pinned by WORKBUDDY_CREDENTIAL_SOURCE=${configured}` };
      source = next;
      return { ok: true, configured: next };
    },
    clearProbeResults: () => { calls.push('clearProbe'); },
    invalidateQuotaCache: () => { calls.push('invalidateQuota'); },
    switchDesktopAccount: async (file) => {
      calls.push(`desktop:${file}`);
      if (source === 'plugin') {
        return {
          switched: false,
          restarted: false,
          rolledBack: true,
          error: '桥登录的账号与目标不一致（目标 u2，实际 u1）；已恢复原账号',
        };
      }
      return { switched: true, restarted: true, account: { name: file }, source };
    },
  };
  const stepCalls = () => calls.filter((c) => c.startsWith('source:') || c.startsWith('desktop:'));
  return { deps, calls, stepCalls, source: () => source };
}

test('switchAccount：来源停在 plugin 时切到纯桌面账号，先改来源再重启桥（回归）', async () => {
  const h = makeSourceSwitchHarness({ configured: 'plugin' });
  const out = await switchAccount('b.info', {}, h.deps);
  assert.equal(out.switched, true, out.error);
  assert.equal(out.restarted, true);
  assert.deepEqual(h.stepCalls(), ['source:auto', 'desktop:b.info'], '必须先解除 plugin 来源，再按目标文件重启桥');
  assert.equal(h.source(), 'auto');
});

test('switchAccount：forceDesktop 且来源为 plugin 时先切到 desktop 再重启桥', async () => {
  const h = makeSourceSwitchHarness({ configured: 'plugin' });
  const out = await switchAccount('b.info', { forceDesktop: true }, h.deps);
  assert.equal(out.switched, true, out.error);
  assert.deepEqual(h.stepCalls(), ['source:desktop', 'desktop:b.info']);
  assert.equal(h.source(), 'desktop');
});

test('switchAccount：切桌面失败时把来源恢复为 plugin，不留在半切换状态', async () => {
  const h = makeSourceSwitchHarness({ configured: 'plugin' });
  h.deps.switchDesktopAccount = async (file) => {
    h.calls.push(`desktop:${file}`);
    return { switched: false, restarted: false, rolledBack: true, error: '新进程启动失败：EADDRINUSE' };
  };
  const out = await switchAccount('b.info', {}, h.deps);
  assert.equal(out.switched, false);
  assert.match(out.error, /EADDRINUSE/);
  assert.deepEqual(h.stepCalls(), ['source:auto', 'desktop:b.info', 'source:plugin']);
  assert.equal(h.source(), 'plugin');
});

test('switchAccount：switchDesktopAccount 抛错时也恢复来源并保留原错误', async () => {
  const h = makeSourceSwitchHarness({ configured: 'plugin' });
  h.deps.switchDesktopAccount = async (file) => {
    h.calls.push(`desktop:${file}`);
    throw new Error('该账号登录已过期（b.info），请先在 WorkBuddy 客户端重新登录该账号后再切换');
  };
  await assert.rejects(() => switchAccount('b.info', {}, h.deps), /登录已过期/);
  assert.deepEqual(h.stepCalls(), ['source:auto', 'desktop:b.info', 'source:plugin']);
  assert.equal(h.source(), 'plugin');
});

test('switchAccount：来源为 auto / desktop 时不前置改来源；forceDesktop 成功后仍按原行为钉到 desktop', async () => {
  const autoH = makeSourceSwitchHarness({ configured: 'auto' });
  const out1 = await switchAccount('b.info', {}, autoH.deps);
  assert.equal(out1.switched, true, out1.error);
  assert.deepEqual(autoH.stepCalls(), ['desktop:b.info'], 'auto 来源不该被前置改写');

  const autoForceH = makeSourceSwitchHarness({ configured: 'auto' });
  const out2 = await switchAccount('b.info', { forceDesktop: true }, autoForceH.deps);
  assert.equal(out2.switched, true, out2.error);
  assert.deepEqual(autoForceH.stepCalls(), ['desktop:b.info', 'source:desktop'], 'forceDesktop 成功后保持原有的来源同步');

  const desktopH = makeSourceSwitchHarness({ configured: 'desktop' });
  const out3 = await switchAccount('b.info', {}, desktopH.deps);
  assert.equal(out3.switched, true, out3.error);
  assert.deepEqual(desktopH.stepCalls(), ['desktop:b.info']);
});

test('switchAccount：前置改来源失败时直接返回失败，不停桥、不重启', async () => {
  const h = makeSourceSwitchHarness({ configured: 'plugin' });
  h.deps.bridgeSetAuthSource = async (next) => {
    h.calls.push(`source:${next}`);
    throw new Error('HTTP 500 upstream exploded');
  };
  const out = await switchAccount('b.info', {}, h.deps);
  assert.equal(out.switched, false);
  assert.match(out.error, /切换凭据来源到 auto 失败.*HTTP 500/);
  assert.deepEqual(h.stepCalls(), ['source:auto']);
  assert.ok(!h.calls.some((c) => c.startsWith('desktop:')), '来源没改成就不该动桌面登录文件与桥');
});

test('switchAccount：来源被环境变量锁定为 plugin 时切桌面账号直接拒绝，不动桥', async () => {
  const h = makeSourceSwitchHarness({ configured: 'plugin', envPinned: true });
  const out = await switchAccount('b.info', {}, h.deps);
  assert.equal(out.switched, false);
  assert.match(out.error, /环境变量锁定为 plugin/);
  assert.deepEqual(h.stepCalls(), [], '已知被锁定时不该尝试停桥/重启');
  assert.equal(h.source(), 'plugin');
});
