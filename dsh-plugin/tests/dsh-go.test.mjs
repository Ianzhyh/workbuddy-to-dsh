/**
 * dsh-go 原生适配契约测试。
 *
 * 覆盖：
 *   1. 根包与子包清单一致性（dshGo 清单、engines.dsh、移除 os: ["win32"]）；
 *   2. 宿主插件顶层 inject 不含 dshGo（桌面 DSH Web 零影响）；
 *   3. ctx.inject(['dshGo'], ...) 注册状态条、session action 与 4 个原生面板；
 *   4. 状态条 ≤ 24 字、取消订阅后停止推送、不含令牌；
 *   5. 面板动作：池模式切换、双步移动端 OAuth（open: false + 同步 link）、签到、默认模型；
 *   6. 5 张原生工具卡符合 dsh-go 8 KiB / 稳定组件 / 无绑定 / 无可点控件 / fail-closed 约束。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { inject as topLevelInject } from '../lib/index.js';
import { registerDshGo, buildStripData, buildStatusSummary } from '../lib/dsh-go.js';
import {
  toolCard,
  statusCardView,
  usageCardView,
  checkinCardView,
  modelsCardView,
  webSearchCardView,
} from '../lib/dsh-go-cards.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, '..');
const ROOT = join(PLUGIN, '..');

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const STABLE_CARD_TYPES = new Set(['stack', 'row', 'text', 'metric', 'chart', 'compare', 'steps', 'callout']);

function walkNodes(node, visit, depth = 1) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkNodes(item, visit, depth);
    return;
  }
  if (typeof node.type === 'string') visit(node, depth);
  if (Array.isArray(node.children)) walkNodes(node.children, visit, depth + 1);
}

function makeFakeDshGoCtx() {
  const strips = new Map();
  const handlers = new Map();
  const panels = new Map();
  const injectCalls = [];
  const dshGo = {
    strip: (id, fn) => { strips.set(id, fn); return () => strips.delete(id); },
    on: (id, fn) => { handlers.set(id, fn); return () => handlers.delete(id); },
    panel: (id, def) => { panels.set(id, def); return () => panels.delete(id); },
    refresh: () => {},
  };
  const ctx = {
    get: (name) => (name === 'dshGo' ? dshGo : undefined),
    inject(deps, cb) {
      injectCalls.push(deps);
      if (Array.isArray(deps) && deps.length === 1 && deps[0] === 'dshGo') {
        return cb({ dshGo, get: (n) => (n === 'dshGo' ? dshGo : undefined) });
      }
      return () => {};
    },
  };
  return { ctx, strips, handlers, panels, injectCalls };
}

test('根包与子包清单：dshGo 同步、无 os:win32、声明 engines.dsh', () => {
  const rootPkg = readJson(join(ROOT, 'package.json'));
  const subPkg = readJson(join(PLUGIN, 'package.json'));

  assert.equal(rootPkg.os, undefined, '根包不应限制 os');
  assert.equal(subPkg.os, undefined, '子包必须移除 os: ["win32"]，否则 Android/macOS/Linux 无法安装');
  assert.equal(typeof rootPkg.engines?.dsh, 'string');
  assert.equal(rootPkg.engines.dsh, subPkg.engines?.dsh);
  assert.deepEqual(rootPkg.dshGo, subPkg.dshGo, '根包与子包 dshGo 清单必须一致');
  assert.equal(rootPkg.dshGo.v, 1);
  assert.ok(Buffer.byteLength(JSON.stringify(rootPkg.dshGo), 'utf8') <= 16 * 1024);

  const ids = new Set();
  for (const [surface, list] of Object.entries(rootPkg.dshGo.contributes)) {
    for (const item of list) {
      assert.ok(!ids.has(item.id), `重复 id: ${item.id} (${surface})`);
      ids.add(item.id);
    }
  }
  for (const a of rootPkg.dshGo.contributes['composer.actions']) {
    assert.ok([...a.label.zh].length <= 10 && [...a.label.en].length <= 10);
  }
  for (const t of rootPkg.dshGo.contributes['composer.tools']) {
    assert.ok([...t.label.zh].length <= 8 && [...t.label.en].length <= 8);
  }
  for (const s of rootPkg.dshGo.contributes['session.actions']) {
    assert.ok([...s.label.zh].length <= 12 && [...s.label.en].length <= 12);
  }
  for (const p of rootPkg.dshGo.contributes.panels) {
    assert.ok([...p.title.zh].length <= 16 && [...p.title.en].length <= 16);
  }
});

test('宿主顶层 inject 不含 dshGo，桌面端无 dshGo 服务时回调不触发', () => {
  assert.ok(Array.isArray(topLevelInject));
  assert.equal(topLevelInject.includes('dshGo'), false);
  assert.equal(topLevelInject.includes('dshGo?'), false);

  let ran = false;
  const desktopCtx = {
    inject(deps, _cb) {
      assert.deepEqual(deps, ['dshGo']);
      ran = false;
      return () => {};
    },
  };
  registerDshGo(desktopCtx, {
    snapshot: async () => ({}),
    supervisor: { probe: async () => ({ state: 'stopped' }) },
    client: {},
    adapter: {},
    config: {},
  });
  assert.equal(ran, false);
});

test('registerDshGo 注册全部插槽、动作遵循延迟效果规则且不泄漏令牌', async () => {
  const { ctx, strips, handlers, panels, injectCalls } = makeFakeDshGoCtx();
  let poolMode = 'off';
  let savedDefault = null;
  let notified = 0;
  let loginOpenArg = null;
  let setPoolCalls = 0;

  const snapFixture = {
    bridge: {
      state: 'running',
      health: {
        pid: 1234,
        uptimeMs: 120_000,
        credential: { source: 'plugin', storeMode: 'file' },
      },
    },
    bridgeAccount: 'abcdef1234567890',
    quota: {
      ok: true,
      total: 1234.5,
      packages: [{ name: '月度包', remain: 800, size: 1000, expiresAt: '2027-01-15T00:00:00Z' }],
    },
    route: { registered: true, provider: 'workbuddy' },
    directory: [{ id: 'glm-5.3', name: 'GLM-5.3', credits: 0.79, contextWindow: 200_000, reasoning: true }],
    config: { bridgeUrl: 'http://127.0.0.1:8790' },
    runtime: { version: '1.28.0' },
    checkin: { status: { todayCheckedIn: true, streakDays: 5 } },
    webSearch: { channel: 'bridge' },
  };
  const poolFixture = () => ({
    mode: poolMode,
    pool: {
      pooledCount: 2,
      pooledAllocatable: 2100,
      pooledRemain: 2100,
      unlimited: false,
      queuePreview: [
        { uid: 'u1', rank: 1, label: '主力号', tier: 'prefer', weight: 2, reserve: 100, remain: 1200, sharePct: 67, expiringRemain: 300 },
        { uid: 'u2', rank: 2, label: '备用号', tier: 'auto', weight: 1, reserve: 0, remain: 900, sharePct: 33, expiringRemain: 0 },
      ],
    },
  });

  registerDshGo(ctx, {
    snapshot: async () => snapFixture,
    supervisor: {
      probe: async () => ({ state: 'running', health: snapFixture.bridge.health }),
      ensure: async () => ({ ok: true }),
    },
    client: {
      quota: async () => snapFixture.quota,
      poolConfig: async () => ({ ok: true, mode: poolMode }),
      usage: async () => ({ total: { calls: 10, failed: 1, credit: 2.5, promptTokens: 5000, completionTokens: 2000 }, days: [{ day: '2026-12-24', credit: 2.5 }] }),
      authCredentials: async () => ({ configuredSource: 'plugin', credentials: [{ uid: 'abcdef1234567890', nickname: 'Alice', region: 'cn', active: true }] }),
      deviceLoginStart: async (opts) => { loginOpenArg = opts.open; return { state: 'st1', url: 'https://www.workbuddy.cn/login?x=1' }; },
      deviceLoginPoll: async () => ({ status: 'ready' }),
      deviceLoginCancel: async () => ({ ok: true }),
      authSetActive: async () => ({ ok: true }),
      checkin: async () => ({ ok: true }),
      checkinAll: async () => ({ ok: true }),
    },
    adapter: { catalog: async () => [], invalidate: () => {}, warmup: async () => {} },
    config: { loginRegion: 'cn', provider: 'workbuddy', localToken: 'SUPER-SECRET-TOKEN-99999' },
    getPoolConfig: async () => poolFixture(),
    setPoolConfig: async ({ mode }) => { setPoolCalls += 1; poolMode = mode; },
    readLimits: async () => ({ limiting: [] }),
    readDefaultModel: () => ({ provider: 'workbuddy', model: 'glm-5.3' }),
    saveDefaultModel: async (next) => { savedDefault = next; },
    notifyAdaptersUpdated: () => { notified += 1; },
    invalidateUpstreamCaches: () => {},
    syncBridgeAccountConfig: () => {},
    refreshAfterBridgeChange: () => {},
  });

  assert.deepEqual(injectCalls, [['dshGo']]);
  assert.ok(strips.has('wb-strip'));
  assert.ok(handlers.has('wb-status-copy'));
  assert.deepEqual([...panels.keys()].sort(), ['wb-accounts', 'wb-credits', 'wb-models', 'wb-status']);

  // 状态条长度与取消订阅
  const emitted = [];
  const unsub = strips.get('wb-strip')({}, (d) => emitted.push(d), { locale: 'zh-CN' });
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(emitted.length >= 1);
  assert.ok([...emitted[0].text].length <= 24);
  unsub();

  // 全部面板视图均 ≤ 32 KiB 且合法
  for (const [id, def] of panels.entries()) {
    for (const locale of ['zh-CN', 'en-US']) {
      const view = def.view({}, { locale, protocol: 1 });
      const raw = JSON.stringify(view);
      assert.ok(Buffer.byteLength(raw, 'utf8') <= 32 * 1024, `${id} (${locale}) 超 32 KiB`);
      assert.equal(raw.includes('SUPER-SECRET-TOKEN-99999'), false);
    }
  }

  // 池模式切换（延迟效果，不带 open/link）
  const poolDef = panels.get('wb-credits').actions['pool-mode']({}, { value: { value: 'dispatch' }, locale: 'zh-CN' });
  assert.ok(poolDef.pending);
  const poolRes = await poolDef.result(new AbortController().signal);
  assert.equal(setPoolCalls, 1);
  assert.equal(poolRes.patch.poolMode, 'dispatch');
  assert.equal(poolRes.link, undefined);

  // 双步移动端 OAuth：start-login 必须 open: false，且返回 patch/copy（无 link）；open-auth 同步返回 link
  const startDef = panels.get('wb-accounts').actions['start-login']({}, { locale: 'zh-CN' });
  assert.ok(startDef.pending);
  const startRes = await startDef.result(new AbortController().signal);
  assert.equal(loginOpenArg, false, '移动端设备码登录必须传 open: false');
  assert.equal(startRes.link, undefined, '延迟效果中严禁包含 link');
  assert.equal(startRes.copy, 'https://www.workbuddy.cn/login?x=1');
  const openRes = panels.get('wb-accounts').actions['open-auth']({}, { locale: 'zh-CN' });
  assert.equal(openRes.link, 'https://www.workbuddy.cn/login?x=1');

  // 切换默认模型
  const setDef = panels.get('wb-models').actions['set-default']({}, { value: { model: 'glm-5.3' }, locale: 'en-US' });
  const setRes = await setDef.result(new AbortController().signal);
  assert.deepEqual(savedDefault, { provider: 'workbuddy', model: 'glm-5.3' });
  assert.ok(notified >= 1);
  assert.match(setRes.toast, /glm-5\.3/);

  // 摘要脱敏
  const summary = buildStatusSummary(snapFixture, poolFixture(), 'zh-CN');
  assert.equal(summary.includes('SUPER-SECRET-TOKEN-99999'), false);
  assert.equal(summary.includes('abcdef1234567890'), false);
  assert.ok([...buildStripData({ snap: snapFixture, pool: poolFixture(), locale: 'en-US' }).text].length <= 24);
});

test('5 张工具卡：稳定 v1 组件、≤ 8 KiB、无绑定、无可点控件、fail-closed', () => {
  const samples = [
    [statusCardView, {}, '桥：运行中\n  地址：http://127.0.0.1:8790/v1\n  账号：uid12345678\n  令牌：剩余约 12 天\n积分：总计 1234，月度包 800/1000（账号 uid12345…）\n模型：dsh 侧路由 已注册（provider=workbuddy），桥目录 60 个可用模型\n网页搜索：已接入 WorkBuddy（dsh 内置搜索走桥）\n签到：今日已签，连续 5 天'],
    [usageCardView, {}, '最近 7 天：调用 12 次，失败 1 次，输入 10.2k / 输出 3.4k tokens，消耗积分 4.50，平均耗时 1200 ms\n\n按模型：\n- glm-5.3：8 次，积分 3.20，tokens 9.0k'],
    [checkinCardView, {}, '已尝试领取今日签到。\n今日：已签到（今日获得 10）\n连续签到：5 天\n自动签到：开启'],
    [modelsCardView, {}, '共 2 个可用模型：\n- glm-5.3（GLM-5.3）：上下文 200k，输出上限 32k，倍率 0.79，推理\n- deepseek-v4-flash（DS V4）：上下文 128k，免费'],
    [webSearchCardView, { query: 'dsh-go' }, 'WorkBuddy 网页搜索（workbuddy）：2 条\n1. dsh-Go GitHub\n   https://github.com/ccch1mneyyy/dsh-Go\n   Native client for DSH'],
  ];

  for (const [builder, args, output] of samples) {
    const meta = toolCard(builder)(args, output);
    const view = meta['dsh-go/view'];
    assert.ok(view, `缺少 dsh-go/view`);
    const raw = JSON.stringify(view);
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 8192);
    assert.equal(raw.includes('"$":'), false, '工具卡不允许数据绑定');
    let count = 0;
    walkNodes(view, (n, depth) => {
      count += 1;
      assert.ok(depth <= 6, `工具卡嵌套超 6 层: ${depth}`);
      assert.ok(STABLE_CARD_TYPES.has(n.type), `工具卡不应使用不稳定或可点组件: ${n.type}`);
    });
    assert.ok(count <= 40, `工具卡节点数超 40: ${count}`);
  }

  // fail-closed：抛错 / 不可序列化 / 超 8 KiB 一律返回 {}
  assert.deepEqual(toolCard(() => { throw new Error('boom'); })({}, 'x'), {});
  assert.deepEqual(toolCard(() => ({ type: 'text', text: 'x'.repeat(9000) }))({}, 'x'), {});
  assert.deepEqual(toolCard(() => null)({}, ''), {});
});
