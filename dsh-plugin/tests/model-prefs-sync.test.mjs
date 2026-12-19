import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createModelPrefsSync, sameModelMap, stableJson } from '../lib/model-prefs-sync.mjs';
import { readModelPrefsFrom } from '../../lib/model-prefs.mjs';

test('按模型预算同步：外部改文件后重读并应用一次，重复检查不重复广播', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-prefs-sync-'));
  const file = join(dir, 'workbuddy-model-prefs.json');
  try {
    const state = { context: { 'glm-5.3': 1000000 }, params: { 'glm-5.3': { reasoningEffort: 'high' } } };
    let notified = 0;
    const sync = createModelPrefsSync({
      paths: () => [file],
      readPrefs: () => readModelPrefsFrom([file]),
      getContextWindows: () => state.context,
      getModelParams: () => state.params,
      applyPrefs: ({ contextWindowByModel, paramsByModel }) => {
        state.context = contextWindowByModel;
        state.params = paramsByModel;
      },
      notify: () => { notified += 1; },
    });

    writeFileSync(file, JSON.stringify({
      visible: null, contextWindowByModel: { 'glm-5.3': 600000 }, paramsByModel: { 'glm-5.3': { maxTokens: 16000, reasoningEffort: 'high' } }, at: 1,
    }));
    let r = sync.checkNow();
    assert.equal(r.changed, true);
    assert.deepEqual(state.context, { 'glm-5.3': 600000 });
    assert.deepEqual(state.params['glm-5.3'], { maxTokens: 16000, reasoningEffort: 'high' });
    assert.equal(notified, 1);

    r = sync.checkNow();
    assert.equal(r.changed, false, '签名没变不重复应用');
    assert.equal(notified, 1);

    // 内容与当前一致（例如插件自己刚保存完）→ 不广播
    writeFileSync(file, JSON.stringify({
      visible: null, contextWindowByModel: { 'glm-5.3': 600000 }, paramsByModel: { 'glm-5.3': { maxTokens: 16000, reasoningEffort: 'high' } }, at: 2,
    }));
    r = sync.checkNow();
    assert.equal(r.changed, false);
    assert.equal(notified, 1, '等价内容不重复广播');

    // 删除文件 = 清空自定义
    unlinkSync(file);
    r = sync.checkNow();
    assert.equal(r.changed, true);
    assert.deepEqual(state.context, {});
    assert.deepEqual(state.params, {});
    assert.equal(notified, 2);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('按模型预算同步：键顺序不同视为等价（不能因为 JSON 顺序变化反复广播）', () => {
  assert.equal(sameModelMap({ a: 1, b: 2 }, { b: 2, a: 1 }), true);
  assert.equal(sameModelMap({ a: { x: 1, y: 2 } }, { a: { y: 2, x: 1 } }), true);
  assert.equal(sameModelMap({ a: 1 }, { a: 2 }), false);
  assert.equal(sameModelMap({}, null), true);
  assert.equal(stableJson({ b: 1, a: [2, { z: 1, y: 2 }] }), '{"a":[2,{"y":2,"z":1}],"b":1}');
});
