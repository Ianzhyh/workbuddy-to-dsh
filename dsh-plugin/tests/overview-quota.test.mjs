import { test } from 'node:test';
import assert from 'node:assert/strict';
import { quotaForOverview } from '../../dashboard/server.mjs';

test('quotaForOverview：只保留首尾快照、不修改入参，≤2 条原样返回', () => {
  const hist = [1, 2, 3, 4, 5].map((n) => ({ t: n, account: 'a', total: n, packages: [] }));
  const quota = { ok: true, total: 15, packages: [], history: hist, snapshotIntervalMs: 3600000, account: 'a' };
  const out = quotaForOverview(quota);
  assert.notEqual(out, quota, '裁剪应返回新对象，不原地改缓存里的 quota');
  assert.deepEqual(out.history, [hist[0], hist[4]], '首尾两条足以算余额变化 = 最早 − 最新');
  assert.equal(out.total, 15);
  assert.equal(out.snapshotIntervalMs, 3600000);
  assert.equal(quota.history.length, 5, '入参不得被修改');

  assert.equal(quotaForOverview(null), null);
  const two = { history: [{ t: 1 }, { t: 2 }] };
  assert.equal(quotaForOverview(two), two, '≤2 条无需裁剪');
  const empty = { history: [] };
  assert.equal(quotaForOverview(empty), empty);
  const noHistory = { total: 1 };
  assert.equal(quotaForOverview(noHistory), noHistory);
});
