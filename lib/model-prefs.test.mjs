import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  modelPrefsPaths, parseModelPrefs, readModelPrefs, readModelPrefsFrom, writeModelPrefs,
  writeModelPrefsTo, updateModelBudget, updateModelBudgetsBatch,
  normalizeContextWindowInput, normalizeMaxTokensInput, modelBudgetSnapshot,
} from './model-prefs.mjs';

function withHome(fn) {
  const prev = process.env.DSH_HOME;
  const dir = mkdtempSync(join(tmpdir(), 'wb-model-prefs-'));
  process.env.DSH_HOME = join(dir, 'dsh');
  try { return fn(join(dir, 'dsh')); } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
    rmSync(dir, { recursive: true, force: true });
  }
}

test('按模型预算：读写往返保留显示偏好、温度与思考强度等其它字段', () => {
  withHome(() => {
    writeModelPrefs({
      visible: ['glm-5.3'],
      hideAll: false,
      includeUnofficial: true,
      contextWindowByModel: { 'glm-5.3': 600000 },
      paramsByModel: { 'glm-5.3': { temperature: 0.7, maxTokens: 32000, reasoningEffort: 'high' } },
    });
    const prefs = readModelPrefs();
    assert.deepEqual(prefs.contextWindowByModel, { 'glm-5.3': 600000 });
    assert.deepEqual(prefs.paramsByModel['glm-5.3'], { temperature: 0.7, maxTokens: 32000, reasoningEffort: 'high' });
    assert.deepEqual(prefs.visible, ['glm-5.3']);
    assert.equal(prefs.includeUnofficial, true);
    assert.ok(prefs.at > 0);
  });
});

test('按模型预算：updateModelBudget 只改出现的字段，且保留其它模型和其它参数', () => {
  withHome(() => {
    writeModelPrefs({
      visible: ['glm-5.3'],
      hideAll: false,
      includeUnofficial: false,
      contextWindowByModel: { 'glm-5.3': 600000, 'kimi-k3': 500000 },
      paramsByModel: { 'kimi-k3': { temperature: 0.5, maxTokens: 16000 }, 'glm-5.3': { reasoningEffort: 'max' } },
    });

    let r = updateModelBudget({ model: 'glm-5.3', contextWindow: 1000000 });
    assert.equal(r.ok, true);
    assert.equal(r.contextWindowByModel['glm-5.3'], 1000000);
    assert.equal(r.contextWindowByModel['kimi-k3'], 500000);
    assert.equal(r.paramsByModel['glm-5.3'].reasoningEffort, 'max', '没提交的参数不能被吞掉');

    r = updateModelBudget({ model: 'glm-5.3', maxTokens: 48000 });
    assert.equal(r.ok, true);
    assert.equal(r.paramsByModel['glm-5.3'].maxTokens, 48000);
    assert.equal(r.paramsByModel['glm-5.3'].reasoningEffort, 'max');
    assert.equal(r.contextWindowByModel['glm-5.3'], 1000000, '只改输出时上下文预算不动');
    assert.equal(r.paramsByModel['kimi-k3'].maxTokens, 16000);

    r = updateModelBudget({ model: 'glm-5.3', contextWindow: 0, maxTokens: 0 });
    assert.equal(r.ok, true);
    assert.equal(r.contextWindowByModel['glm-5.3'], undefined, '0 = 清除自定义');
    assert.equal(r.paramsByModel['glm-5.3'].maxTokens, undefined);
    assert.equal(r.paramsByModel['glm-5.3'].reasoningEffort, 'max', '清输出上限不影响其它参数');
    assert.deepEqual(r.contextWindowByModel, { 'kimi-k3': 500000 });

    const prefs = readModelPrefs();
    assert.deepEqual(prefs.visible, ['glm-5.3'], '控制台改预算不能把插件显示偏好改掉');
  });
});

test('按模型预算：非法值拒绝且不改动文件', () => {
  withHome(() => {
    writeModelPrefs({ visible: null, hideAll: false, includeUnofficial: false, contextWindowByModel: { a: 100000 }, paramsByModel: {} });
    const badCtx = updateModelBudget({ model: 'a', contextWindow: -5 });
    assert.equal(badCtx.ok, false);
    assert.match(badCtx.error, /正整数/);
    const badOut = updateModelBudget({ model: 'a', maxTokens: 'abc' });
    assert.equal(badOut.ok, false);
    const before = readModelPrefs();
    assert.deepEqual(before.contextWindowByModel, { a: 100000 });
    assert.equal(normalizeContextWindowInput('').value, 0);
    assert.equal(normalizeMaxTokensInput(null).value, 0);
    assert.equal(normalizeContextWindowInput(131072).value, 131072);
    assert.ok(normalizeContextWindowInput(1e9).error);
    assert.ok(updateModelBudget({ model: '' }).error);
  });
});

test('按模型预算：DSH_HOME 现算 + 旧位置按 at 取更新 + 清空后删文件', () => {
  withHome((home) => {
    const [stable, legacy] = modelPrefsPaths();
    assert.equal(stable, join(home, 'workbuddy-model-prefs.json'));
    assert.match(legacy, /dsh-plugin/);

    // 旧位置（用临时路径，绝不碰仓库里的真实文件）
    const dir = mkdtempSync(join(tmpdir(), 'wb-model-prefs-legacy-'));
    try {
      const legacyTmp = join(dir, 'old.json');
      writeFileSync(legacyTmp, JSON.stringify({ visible: null, contextWindowByModel: { old: 111 }, paramsByModel: {}, at: 100 }));
      assert.equal(readModelPrefsFrom([legacyTmp]).contextWindowByModel.old, 111, '只有旧位置时也能读到');

      writeModelPrefsTo([stable, legacyTmp], { visible: null, hideAll: false, includeUnofficial: false, contextWindowByModel: { fresh: 222 }, paramsByModel: {} });
      assert.equal(readModelPrefsFrom([stable, legacyTmp]).contextWindowByModel.fresh, 222, '稳定位置更新（at 更大）时优先');

      writeFileSync(stable, JSON.stringify({ visible: null, contextWindowByModel: {}, paramsByModel: {}, at: 10 }));
      assert.equal(readModelPrefsFrom([stable, legacyTmp]).contextWindowByModel.old, 111, '稳定位置更旧时取旧位置更新的一份');
      rmSync(legacyTmp, { force: true });

      writeModelPrefs({ visible: null, hideAll: false, includeUnofficial: false, contextWindowByModel: {}, paramsByModel: {} });
      assert.equal(existsSync(stable), false, '没有任何可存内容时删文件');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test('按模型预算：快照只带预算字段，损坏文件视作没有自定义', () => {
  withHome(() => {
    writeModelPrefs({ visible: ['x'], contextWindowByModel: { a: 600000 }, paramsByModel: { a: { maxTokens: 32000 } } });
    const snap = modelBudgetSnapshot();
    assert.deepEqual(snap, { contextWindowByModel: { a: 600000 }, paramsByModel: { a: { maxTokens: 32000 } } });
    assert.equal(parseModelPrefs('{bad'), null);
    const dir = mkdtempSync(join(tmpdir(), 'wb-model-prefs-bad-'));
    try {
      const badFile = join(dir, 'bad.json');
      writeFileSync(badFile, '{bad');
      const good = join(modelPrefsPaths()[0]);
      assert.equal(readModelPrefsFrom([good, badFile]).contextWindowByModel.a, 600000, '坏文件不覆盖有效文件');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

test('批量预算：一次写入多个模型，保留其它模型 / 其它参数；非法值整批不写', () => {
  withHome(() => {
    writeModelPrefs({
      visible: ['keep'],
      hideAll: false,
      includeUnofficial: false,
      contextWindowByModel: { keep: 500000, a: 300000 },
      paramsByModel: { a: { temperature: 0.4, maxTokens: 8000, reasoningEffort: 'high' } },
    });
    const r = updateModelBudgetsBatch({ models: ['a', 'b', 'b', ' ', 'c'], contextWindow: 600000, maxTokens: 16000 });
    assert.equal(r.ok, true);
    assert.deepEqual(r.models, ['a', 'b', 'c'], '去重 + 去空 + 保序');
    assert.equal(r.count, 3);
    assert.equal(r.contextWindowByModel.a, 600000);
    assert.equal(r.contextWindowByModel.b, 600000);
    assert.equal(r.contextWindowByModel.keep, 500000, '未选中的模型不动');
    assert.deepEqual(r.paramsByModel.a, { temperature: 0.4, maxTokens: 16000, reasoningEffort: 'high' }, '其它参数保留');
    assert.equal(r.paramsByModel.b.maxTokens, 16000);

    const bad = updateModelBudgetsBatch({ models: ['a', 'b'], contextWindow: 600000, maxTokens: -1 });
    assert.equal(bad.ok, false, '一个字段非法整批拒绝');
    const after = readModelPrefs();
    assert.equal(after.contextWindowByModel.a, 600000);
    assert.equal(after.paramsByModel.a.maxTokens, 16000, '非法请求不能写进去半个');
    assert.equal(updateModelBudgetsBatch({ models: [] }).ok, false);
    assert.equal(updateModelBudgetsBatch({ models: ['a'] }).ok, false, '两个字段都没给要拒绝');

    const reset = updateModelBudgetsBatch({ models: ['a', 'b'], contextWindow: 0, maxTokens: 0 });
    assert.equal(reset.ok, true);
    assert.equal(reset.contextWindowByModel.a, undefined);
    assert.equal(reset.contextWindowByModel.b, undefined);
    assert.equal(reset.paramsByModel.a.maxTokens, undefined);
    assert.equal(reset.paramsByModel.a.temperature, 0.4, '清预算不动温度');
    assert.equal(reset.contextWindowByModel.keep, 500000);
    assert.deepEqual(readModelPrefs().visible, ['keep'], '显示偏好原样保留');
  });
});

test('偏好读取缓存：外部改写同一文件后立刻读到新值（指纹变化即失效）', () => {
  withHome((home) => {
    const [file] = modelPrefsPaths();
    mkdirSync(home, { recursive: true });
    writeFileSync(file, JSON.stringify({ visible: null, contextWindowByModel: { a: 111 }, paramsByModel: {}, at: 1 }));
    assert.deepEqual(readModelPrefs().contextWindowByModel, { a: 111 });
    writeFileSync(file, JSON.stringify({ visible: null, contextWindowByModel: { a: 222222 }, paramsByModel: {}, at: 2 }));
    assert.deepEqual(readModelPrefs().contextWindowByModel, { a: 222222 }, '外部改写后不能读到缓存旧值');
    // 返回的是克隆：调用方修改不会污染缓存
    const first = readModelPrefs();
    first.contextWindowByModel.a = 999;
    assert.equal(readModelPrefs().contextWindowByModel.a, 222222);
  });
});
