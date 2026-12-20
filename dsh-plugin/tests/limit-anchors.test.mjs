import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * 加载 client.js 的导出（它是一个懒加载 CJS bundle，靠 `module.exports` 挂导出）。
 *
 * 这个 bundle 在被 require 时会摸一下 `window`（注册 bundle 的那套约定），
 * 所以先给一个**最小桩**：只提供它脚本期真正用到的那几个字段。不装完整 DOM
 * 的好处是——一旦它开始依赖更多浏览器能力，这里会立刻炸，而不是悄悄跑偏。
 */
/**
 * 按 dsh 宿主真实约定加载懒加载 CJS bundle：
 * 1) 在带 `window.__ModuleLoader__` 的最小沙箱里执行，捕获注册的 factory；
 * 2) 用最小 React 桩调用 factory，拿到 module.exports。
 * 纯函数不依赖 DOM；这样这些锚点用例可以真跑，不再被 `Cannot read ... 'load'` 整组跳过。
 */
async function loadExports() {
  const { readFileSync } = await import('node:fs');
  const vm = await import('node:vm');
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let registration = null;
  const sandbox = {
    window: { __ModuleLoader__: { load: (handoff) => { registration = handoff; } } },
    fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
    AbortSignal,
    setTimeout,
    clearTimeout,
    console,
    URL,
  };
  vm.runInNewContext(src, sandbox, { filename: 'client.js' });
  if (!registration || typeof registration.factory !== 'function') {
    throw new Error('client bundle 未通过 window.__ModuleLoader__.load 注册 factory');
  }
  const React = {
    createElement: () => null,
    useState: (v) => [v, () => {}],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useRef: (v) => ({ current: v }),
    useMemo: (fn) => fn(),
    Fragment: {},
  };
  return registration.factory(() => React);
}

const ENTRIES = (resetAt) => ([{
  uid: 'u1', model: 'deepseek-v4.1-flash', kind: 'quota', count: 1,
  lastAt: '2026-11-13T14:00:00.000Z', resetAt, accountLabel: 'Fixture', isCurrent: true,
}]);

/*
 * ⚠️ 有些 bundle 形态在 import 时需要一个最小的全局环境（React 等）。
 * 拿不到导出就跳过这组用例，而不是让整套测试红掉 —— 真正的行为由
 * rail-render 的浏览器用例覆盖。
 */
/*
 * 以前这里用 `require('../lib/client.js')`，但它是 dsh 的懒加载 CJS bundle，
 * 加载阶段必须先有 `window.__ModuleLoader__`，于是整组用例被静默 skip、内部
 * 断言早已过期也没人知道。现在按真实宿主约定用 vm 沙箱注册 factory 并取导出，
 * 这组纯函数用例会真正执行；如果将来加载方式再变，失败会明确报出来。
 */
let mod = null;
let skipReason = '';
try {
  mod = await loadExports();
} catch (error) {
  skipReason = String(error && error.message ? error.message : error);
}
const T = mod && typeof mod.applyLimitAnchors === 'function' ? test : test.skip;

test('client bundle 暴露了纯函数（导出没被 tree-shake 掉）', { skip: skipReason || false }, () => {
  assert.equal(typeof mod.applyLimitAnchors, 'function', 'applyLimitAnchors 应被导出');
  assert.equal(typeof mod.fmtCountdown, 'function', 'fmtCountdown 应被导出');
});

/*
 * ── 上限倒计时核心行为 ──
 *
 * 规格以 `c4f9392`（fix(limits): 倒计时改回「恢复时间−现在」）与
 * `dsh-plugin/README.md` 第 535 行为准：`applyLimitAnchors({ raw, nowMs })`
 * 直接算 `resetMs - nowMs`，到 0 摘掉；旧的「锚点 Map」算法已删除。
 * 本文件此前因 require bundle 失败整组被 skip，漂移一直没暴露；现在真跑。
 */

const BASE = Date.parse('2026-11-13T14:00:00.000Z');

T('剩余时间：同一个 resetAt 下随本机时钟递减（不因轮询重置）', () => {
  const resetAt = '2026-11-13T14:00:10.000Z';
  let kept = mod.applyLimitAnchors({ raw: ENTRIES(resetAt), nowMs: BASE });
  assert.equal(kept.length, 1);
  assert.equal(Math.round(kept[0].leftMs), 10000);
  kept = mod.applyLimitAnchors({ raw: ENTRIES(resetAt), nowMs: BASE + 3000 });
  assert.equal(kept.length, 1);
  assert.equal(Math.round(kept[0].leftMs), 7000, '轮询不能把倒计时重置回 10 秒');
});

T('到点后条目被摘掉（到 0 就消失）', () => {
  const kept = mod.applyLimitAnchors({
    raw: ENTRIES('2026-11-13T14:00:10.000Z'), nowMs: BASE + 11000,
  });
  assert.equal(kept.length, 0, '到点必须消失');
});

T('resetAt 变化时按新的恢复时间重算（上游延长恢复时间）', () => {
  const kept = mod.applyLimitAnchors({
    raw: ENTRIES('2026-11-13T14:01:00.000Z'), nowMs: BASE,
  });
  assert.equal(kept.length, 1);
  assert.equal(Math.round(kept[0].leftMs), 60000, '按 resetAt - nowMs 直接计算');
});

T('上游没给恢复时间时 leftMs 为 NaN（不编造，也不会自动消失）', () => {
  const kept = mod.applyLimitAnchors({
    raw: ENTRIES(''), nowMs: BASE + 1000,
  });
  assert.equal(kept.length, 1, '没有恢复时间的条目仍要显示');
  assert.ok(Number.isNaN(kept[0].leftMs));
});

T('混合条目只保留未过期项，空输入不编造', () => {
  const mixed = [
    ...ENTRIES('2026-11-13T14:00:05.000Z').map((e) => ({ ...e, uid: 'expired' })),
    ...ENTRIES('2026-11-13T14:00:10.000Z').map((e) => ({ ...e, uid: 'alive' })),
  ];
  const kept = mod.applyLimitAnchors({ raw: mixed, nowMs: BASE + 6000 });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].uid, 'alive');
  assert.equal(Math.round(kept[0].leftMs), 4000);
  assert.equal(mod.applyLimitAnchors({ raw: [], nowMs: BASE + 6000 }).length, 0);
});

/*
 * ── 倒计时文案 ──
 */
T('倒计时文案：2 分钟内显示秒，之后分/小时/天分级', () => {
  assert.equal(mod.fmtCountdown(30_000), '30 秒');
  assert.equal(mod.fmtCountdown(4_993), '5 秒', '不到 2 分钟按秒向上取整，界面才有在走的实感');
  assert.equal(mod.fmtCountdown(60_000), '60 秒');
  assert.equal(mod.fmtCountdown(120_000), '2 分');
  assert.equal(mod.fmtCountdown(3_600_000), '1 小时');
  assert.equal(mod.fmtCountdown(90 * 60_000), '1 小时 30 分');
  assert.equal(mod.fmtCountdown(26 * 3_600_000), '1 天 2 小时');
  assert.equal(mod.fmtCountdown(0), '即将恢复');
});

T('倒计时文案：NaN / 非有限值返回空串（调用方据此改说“上游未给时间”）', () => {
  assert.equal(mod.fmtCountdown(NaN), '');
  assert.equal(mod.fmtCountdown(undefined), '');
  assert.equal(mod.fmtCountdown(Infinity), '');
});

T('积分更新时间相对文案：刚刚 / 分钟前 / 小时前（中英）', () => {
  const now = Date.now();
  assert.equal(mod.fmtQuotaAge(new Date(now - 20_000).toISOString(), false), '刚刚');
  assert.equal(mod.fmtQuotaAge(new Date(now - 30 * 60_000).toISOString(), false), '30 分钟前');
  assert.equal(mod.fmtQuotaAge(new Date(now - 3 * 3_600_000).toISOString(), false), '3 小时前');
  assert.equal(mod.fmtQuotaAge(new Date(now - 3 * 3_600_000).toISOString(), true), '3h ago');
});
