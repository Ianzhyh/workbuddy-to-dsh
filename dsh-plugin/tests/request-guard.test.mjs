/**
 * 前端请求层守卫：超时、轮询在途去重、登录 poll 的晚到响应。
 *
 * 回归背景：`getJson`/`postJson` 没有超时，宿主半死时 fetch 永不返回，
 * useJson 的重试和按钮的 finally 都等不到；轮询也没有在途锁，桥慢时请求会
 * 叠着飞、晚到的响应还可能盖掉新状态。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, '..');
const REPO = join(PLUGIN, '..');
const CLIENT = readFileSync(join(PLUGIN, 'lib', 'client.js'), 'utf8');
const DASHBOARD = readFileSync(join(REPO, 'dashboard', 'public', 'index.html'), 'utf8');
/*
 * 控制台在 b0e0561 重构成 React 后，登录 poll / 轮询表 / 晚到响应守卫都在这里。
 * 断言必须认**新位置**，否则永远找的是已迁走的旧内联 JS。
 */
const CONSOLE_CTX_PATH = join(REPO, 'web', 'src', 'context', 'ConsoleContext.tsx');
const CONSOLE_CTX = existsSync(CONSOLE_CTX_PATH) ? readFileSync(CONSOLE_CTX_PATH, 'utf8') : '';

function loadClient(fetchImpl) {
  let registration;
  const sandbox = {
    window: { __ModuleLoader__: { load: (h) => { registration = h; } } },
    fetch: fetchImpl,
    AbortSignal,
    setTimeout,
    clearTimeout,
    console,
  };
  vm.runInNewContext(CLIENT, sandbox, { filename: 'client.js' });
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

test('请求超时：getJson 抛错、postJson 返回可读的失败响应', async () => {
  const timeoutError = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  const mod = loadClient(async () => { throw timeoutError; });
  await assert.rejects(() => mod.getJson('/workbuddy/status'), /aborted|timeout/i,
    'getJson 必须把超时抛给 useJson，才能触发失败重试');
  const res = await mod.postJson('/workbuddy/quota', {});
  assert.equal(res.status, 0, 'postJson 网络/超时失败统一成 status 0');
  assert.match(res.data.error, /请求超时/);
});

test('轮询在途排队、登录 poll 去重 / 晚到响应守卫', () => {
  assert.match(CLIENT, /const inFlight = useRef\(false\)/, 'useJson 缺少在途标记');
  /*
   * 旧语义是“在途时直接 return”，但切换统计范围这类**必须立刻生效**的调用会被丢掉：
   * 选中态变了，数据要等下一次轮询才变。这里必须允许新请求排队，等旧请求结束后补发。
   */
  assert.match(CLIENT, /if \(inFlight\.current\) \{\s*pendingReload\.current = \(\) => reload\(overridePath\);\s*return;\s*\}/,
    'useJson 在途时没有把新请求排队');
  assert.match(CLIENT, /const next = pendingReload\.current;\s*pendingReload\.current = null;\s*if \(next && alive\.current\) next\(\);/,
    'useJson 在途请求结束后没有补发排队请求');
  assert.match(CLIENT, /pendingReload\.current = null;\s*stopTimer\(\)/, 'useJson 卸载时没有清空排队请求');
  assert.match(CLIENT, /const pollInFlight = useRef\(false\)/, '登录 poll 缺少在途标记');
  assert.match(CLIENT, /pendingRef\.current\?\.state !== state/, '登录 poll 没有丢弃晚到响应');
  assert.match(DASHBOARD, /const API_TIMEOUT_MS = 20000/, '控制台 api() 缺少超时');
  /*
   * 登录 poll 的守卫：**认性质，不认文件**。
   *
   * React 重构前它在 dashboard/public/index.html 的内联 JS 里（pluginLoginState.polling）；
   * 现在在 web/src/context/ConsoleContext.tsx。两处任一满足即可 —— 断言的是
   * "存在在途标记与晚到响应守卫"，而不是某个变量名。
   */
  const legacyPolling = /pluginLoginState\.polling/.test(DASHBOARD);
  const reactPolling = /identityPollingRef/.test(CONSOLE_CTX)
    && /lastIdentityKeyRef/.test(CONSOLE_CTX);
  assert.ok(legacyPolling || reactPolling,
    '控制台登录 poll 缺少在途标记 / 晚到响应守卫（旧内联 JS 与新 React 实现里都没找到）');

  /* 轮询表必须存在（visibility-aware 调度的前提），同样认性质不认文件 */
  const hasPollers = /const pollers:\s*Array<\{ every: number; run: \(\) => void \}>/.test(CONSOLE_CTX)
    || /pollers\s*=\s*\[/.test(DASHBOARD);
  assert.ok(hasPollers, '控制台缺少轮询表（pollers）');
});

test('超时文案明确、默认 20 秒，不把 TimeoutError 原样甩给用户', () => {
  assert.match(CLIENT, /const REQUEST_TIMEOUT_MS = 20_000/);
  // 秒数跟随本次请求实际用的超时预算（默认 REQUEST_TIMEOUT_MS=20 秒，长超时请求报真实秒数）
  assert.ok(CLIENT.includes('请求超时（${Math.round((Number(timeoutMs) || REQUEST_TIMEOUT_MS) / 1000)} 秒）'));
  assert.ok(DASHBOARD.includes('请求超时（${Math.round(API_TIMEOUT_MS / 1000)} 秒）'));
});
