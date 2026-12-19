import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * 本地门禁：`npm run test:lib` 就会校验 vendor 快照是否同步。
 * 之前多次出现「改完 lib/self-update.mjs 又忘了 npm run vendor」→ 推送后 CI 第一个
 * 步骤 vendor --check 直接红；把这条并进 lib 单测，本地跑测试时当场发现。
 */
test('dsh-plugin/vendor 与仓库同步（改完 lib/ 或 dashboard/ 要 npm run vendor）', () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'dsh-plugin', 'scripts', 'vendor.mjs'), '--check'], {
    cwd: ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(r.status, 0, `vendor 与仓库不同步，请运行 npm run vendor\n${r.stdout || ''}${r.stderr || ''}`);
});
