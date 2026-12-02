/**
 * 可访问性标记回归：标签语义、读屏播报、错误全文、焦点可见。
 *
 * 这些是纯标记/样式约束，不需要浏览器；行为级断言在 panel-render.mjs
 * （role=tablist、ArrowRight 切换、tabpanel labelledby）。两处互补。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, '..');
const REPO = join(PLUGIN, '..');
const CLIENT = readFileSync(join(PLUGIN, 'lib', 'client.js'), 'utf8');
/*
 * 控制台在 b0e0561 重构成 React 后，a11y 标记都在 web/src/ 里。
 * 断言必须认新位置，否则找的是已迁走的内联 JS。
 */
const WEB_SRC = join(REPO, 'web', 'src');
const readWeb = () => {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (/\.(tsx?|css)$/.test(e.name)) out.push(readFileSync(p, 'utf8'));
    }
  };
  try { walk(WEB_SRC); } catch { /* 没有 web/src 就当空 */ }
  return out.join('\n');
};
const WEB = readWeb();
const DASHBOARD = readFileSync(join(REPO, 'dashboard', 'public', 'index.html'), 'utf8');
const STYLE = readFileSync(join(REPO, 'dashboard', 'public', 'style.css'), 'utf8');

test('插件标签栏：tablist/tab/tabpanel + aria 关联 + 键盘导航', () => {
  assert.match(CLIENT, /role: 'tablist'/);
  assert.match(CLIENT, /role: 'tab'/);
  assert.match(CLIENT, /'aria-selected': tab === t\.id/);
  assert.match(CLIENT, /'aria-controls': 'wb-panel-' \+ t\.id/);
  assert.match(CLIENT, /role: 'tabpanel'/);
  assert.match(CLIENT, /'aria-labelledby': 'wb-tab-' \+ tab/);
  assert.match(CLIENT, /onKeyDown: onTabsKeyDown/);
  assert.match(CLIENT, /event\.key === 'ArrowRight'/);
  assert.match(CLIENT, /\.wb-tab:focus-visible/);
});

test('插件提示与登录错误：读屏可播报、全文可换行、语义色用 token', () => {
  assert.match(CLIENT, /role: props\.bad \? 'alert' : 'status'/);
  assert.match(CLIENT, /'aria-live': props\.bad \? 'assertive' : 'polite'/);
  assert.doesNotMatch(CLIENT, /error\.length > 48 \? error\.slice\(0, 48\)/,
    '登录错误不能先截断再交给 CSS，全文只留在 title 里');
  assert.match(CLIENT, /role: 'alert',[\s\S]{0,120}wb-chat-login-error|className: 'wb-chat-login-error',[\s\S]{0,120}role: 'alert'/);
  assert.match(CLIENT, /\.wb-chat-login-error\{[^}]*overflow-wrap:anywhere/);
  assert.match(CLIENT, /\.wb-input:focus-visible,\.wb-select:focus-visible,\.wb-textarea:focus-visible/);
});

test('控制台：导航状态可被读屏识别、操作反馈进 liveRegion、错误可换行', () => {
  /*
   * ① 导航状态要能被读屏识别。
   *    · 旧：class="nav-tab active" ... aria-pressed="true"
   *    · 新：React 的 aria-pressed={active} / aria-selected={isSel}
   */
  const navAria = /class="nav-tab active"[^>]*aria-pressed="true"/.test(DASHBOARD)
    || /aria-pressed=\{active\}/.test(WEB)
    || /aria-selected=\{isSel\}/.test(WEB);
  assert.ok(navAria, '导航/分段控件的选中态必须暴露给读屏（aria-pressed / aria-selected）');

  /* ② 选中态随状态变化：旧实现靠 setAttribute，新实现靠 React 属性绑定 */
  const ariaUpdates = /setAttribute\('aria-pressed', active \? 'true' : 'false'\)/.test(DASHBOARD)
    || /aria-pressed=\{active\}/.test(WEB);
  assert.ok(ariaUpdates, '选中态必须跟随状态（旧 setAttribute 或 React 属性绑定）');

  /* ③ 操作反馈要进 liveRegion */
  const live = /if \(text\) announce\(text\);/.test(DASHBOARD)
    || (/aria-live="polite"/.test(WEB) && /role="status"/.test(WEB));
  assert.ok(live, '操作反馈必须进 liveRegion（aria-live + role=status 或 announce()）');

  /* ④ 错误文案要能换行（子进程输出常常是超长单行） */
  const wrapErr = /\.msg\.err \{[^}]*white-space: normal;[^}]*overflow-wrap: anywhere;/.test(STYLE)
    || /overflow-wrap:\s*anywhere/.test(WEB)
    || /break-words/.test(WEB);
  assert.ok(wrapErr, '错误文案必须能换行（overflow-wrap / break-words）');

  /* ⑤ 键盘焦点要可见 */
  const focusRing = /\.nav-tab:focus-visible \{/.test(STYLE)
    || /focus-visible/.test(WEB)
    || /focus:ring/.test(WEB);
  assert.ok(focusRing, '交互元素必须有可见的键盘焦点样式（focus-visible / focus:ring）');
});
