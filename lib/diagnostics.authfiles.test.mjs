/**
 * 「登录文件」诊断项：同路径去重、新旧目录同名文件标出目录末两级（含提示里的当前生效项）。
 *
 *   node --test lib/diagnostics.authfiles.test.mjs
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join, sep } from 'node:path';
import { summarizeAuthFiles } from './diagnostics.mjs';

test('新旧目录各有一份同名 workbuddy-desktop.info → warn，detail 与 hint 均标出目录', () => {
  const newDir = join('Users', 'demo', '.workbuddy', 'auth');
  const legacyDir = join('Users', 'demo', 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  const map = new Map([
    [newDir, ['workbuddy-desktop.info']],
    [legacyDir, ['workbuddy-desktop.info']],
  ]);
  const r = summarizeAuthFiles([newDir, legacyDir], join(newDir, 'workbuddy-desktop.info'), {
    readdir: (d) => map.get(d) || [],
  });
  assert.equal(r.status, 'warn');
  const shortNew = ['.workbuddy', 'auth'].join(sep);
  const shortLegacy = ['Public', 'auth'].join(sep);
  assert.equal(r.detail, `workbuddy-desktop.info（${shortNew}）  ·  workbuddy-desktop.info（${shortLegacy}）`);
  assert.equal(r.hint, `存在多个账号快照，已固定使用 workbuddy-desktop.info（${shortNew}），避免选错账号`);
});

test('dirs 中包含重复目录 → 按完整路径去重，不重复展示且为 ok', () => {
  const dir = join('Users', 'demo', '.workbuddy', 'auth');
  const r = summarizeAuthFiles([dir, dir], join(dir, 'workbuddy-desktop.info'), {
    readdir: () => ['workbuddy-desktop.info'],
  });
  assert.equal(r.status, 'ok');
  assert.equal(r.detail, 'workbuddy-desktop.info');
  assert.equal(r.hint, '');
});

test('目录中文件名唯一 → 保持裸文件名不加目录后缀', () => {
  const dir = join('Users', 'demo', '.workbuddy', 'auth');
  const r = summarizeAuthFiles([dir], join(dir, 'workbuddy-desktop.info'), {
    readdir: () => ['workbuddy-desktop.info', 'other.info'],
  });
  assert.equal(r.status, 'warn');
  assert.equal(r.detail, 'workbuddy-desktop.info  ·  other.info');
  assert.equal(r.hint, '存在多个账号快照，已固定使用 workbuddy-desktop.info，避免选错账号');
});

test('无登录文件：插件登录时 ok，桌面模式时 fail', () => {
  const dir = join('Users', 'demo', '.workbuddy', 'auth');
  const missing = () => { throw new Error('ENOENT'); };
  const p = summarizeAuthFiles([dir], join(dir, 'workbuddy-desktop.info'), { pluginActive: true, readdir: missing });
  assert.equal(p.status, 'ok');
  assert.match(p.detail, /插件登录/);
  const d = summarizeAuthFiles([dir], join(dir, 'workbuddy-desktop.info'), { pluginActive: false, readdir: missing });
  assert.equal(d.status, 'fail');
  assert.match(d.detail, /目录为空/);
});
