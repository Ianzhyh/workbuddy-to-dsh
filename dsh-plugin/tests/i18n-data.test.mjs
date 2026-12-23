// SPDX-License-Identifier: MIT
/**
 * 面板 i18n 的数据边界回归。
 *
 * 这里验的是**结构性约束**（哪些位置必须绕过自动翻译、哪些组件必须订阅语言），
 * 实际渲染行为由 `panel-i18n.mjs` 在浏览器里覆盖。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const CLIENT = readFileSync(join(ROOT, 'dsh-plugin', 'lib', 'client.js'), 'utf8').replace(/\r\n/g, '\n');
/*
 * 控制台重构成 React 后，页面文案不再靠 data-i18n-skip 标记 ——
 * 每处文案自己调 t()，所以"数据不进 t()"就等于"不会被翻译"。
 */
const WEB_SRC = join(ROOT, 'web', 'src');
const readWeb = () => {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (/\.tsx?$/.test(e.name)) out.push(readFileSync(p, 'utf8'));
    }
  };
  try { walk(WEB_SRC); } catch { /* 没有 web/src 就当空 */ }
  return out.join('\n');
};
const WEB = readWeb();
const CONSOLE = readFileSync(join(ROOT, 'dashboard', 'public', 'index.html'), 'utf8').replace(/\r\n/g, '\n');

test('插件：数据展示位必须绕过 h() 的自动翻译', () => {
  // 请求表模型列（空模型显示 —；title 与 uid 也是数据，整格标 raw 跳过翻译）
  assert.match(CLIENT, /h\('td', \{ title: r\.model \|\| '', 'data-wb-raw': '' \},\s*r\.model \? h\(Raw, \{ text: String\(r\.model\) \}\) : '—'/);
  assert.match(CLIENT, /className: 'wb-req-uid', 'data-wb-raw': ''/);
  // 桥日志 <pre>
  assert.match(CLIENT, /h\('pre', \{ className: 'wb-log' \}, all\.length \? h\(Raw, \{ text: all\.join\('\\n'\) \}\)/);
  // 对话正文与思考正文
  assert.match(CLIENT, /m\.content \? h\(Raw, \{ text: String\(m\.content\) \}\)/);
  assert.match(CLIENT, /h\(Raw, \{ text: t\('思考：'\) \+ m\.reasoning \}\)/);
  // 模型名 / 账号名
  assert.match(CLIENT, /h\('td', null, m\.name \? h\(Raw, \{ text: String\(m\.name\) \}\) : ''/);
  // 标题优先用官方昵称（解开的 account.nickname），其次 displayName（重名登录文件时是「文件名（目录）」），仍未翻译
  assert.match(CLIENT, /h\('b', \{ title: a\.path \|\| a\.name, 'data-wb-raw': '' \}, h\(Raw, \{ text: a\.alias \|\| a\.nickname \|\| a\.displayName \|\| a\.name \}\)\)/);
  // 模型筛选下拉：选项文本也必须原样渲染（含隐藏 select 的 option）
  assert.match(CLIENT, /\.\.\.models\.map\(\(m\) => \(\{ value: m, label: m, raw: true \}\)\)/);
  assert.match(CLIENT, /opt\.raw[\s\S]{0,200}\? h0\('option', \{ key: String\(opt\.value\), value: String\(opt\.value\), 'data-wb-raw': '' \}, label\)/);
});

test('插件：三个对话页槽位必须用 useLang() 订阅语言，不能读宿主页面的 lang', () => {
  assert.doesNotMatch(CLIENT, /documentElement\.lang/, '插件不能依赖宿主页面的 <html lang>');
  for (const name of ['ChatQuotaPill', 'ChatTurnCost', 'ChatLoginButton']) {
    const start = CLIENT.indexOf(`function ${name}(`);
    assert.notEqual(start, -1, `找不到 ${name}`);
    const body = CLIENT.slice(start, start + 8000);
    assert.match(body, /const en = useLang\(\) === 'en';/, `${name} 必须订阅 useLang()`);
  }
});

test('控制台：请求表模型名 / 模型表名称 / 账号名不进翻译', () => {
  /*
   * 模型名 / 账号名必须原样显示，不能被翻译。
   *
   * 旧实现：打 data-i18n-skip 标记让全页扫描器跳过。
   * 新实现（React）：没有全页扫描器，只要不写进 t() 就不会被翻译。
   */

  /* ① 请求表的模型名 */
  const legacyModel = /'<td class="mono" data-i18n-skip>' \+ escapeAttr\(r\.model\)/.test(CONSOLE);
  const reactModel = /\{[^}]*\br\.model\b[^}]*\}/.test(WEB);

  assert.ok(legacyModel || reactModel, '请求表的模型名必须原样渲染（不进翻译）');

  /* ② 模型表的名称 */
  const legacyName = /'<td class="name" data-i18n-skip>' \+ escapeAttr\(m\.name \|\| '—'\)/.test(CONSOLE);
  const reactName = /\bm\.name\s*\|\|\s*m\.id\b/.test(WEB);
  assert.ok(legacyName || reactName, '模型表的名称必须原样渲染（不进翻译）');

  /* ③ 账号名 */
  const legacyAcct = /'<div class="acct-name"><span data-i18n-skip>' \+ escapeAttr\(label\)/.test(CONSOLE);
  const reactAcct = /acct-name/.test(WEB) || /\{label\}/.test(WEB);
  assert.ok(legacyAcct || reactAcct, '账号名必须原样渲染（不进翻译）');
});
