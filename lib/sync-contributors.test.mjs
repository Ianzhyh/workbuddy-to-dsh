import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeContributors,
  renderContributorsBlock,
  replaceAutoContributorsBlock,
} from '../tools/sync-contributors.mjs';

test('normalizeContributors filters bots/hidden logins and sorts descending by commits', () => {
  const res = normalizeContributors([
    { login: 'github-actions[bot]', type: 'Bot', contributions: 99 },
    { login: 'sti-233', type: 'User', contributions: 1 },
    { login: 'Ianzhyh', type: 'User', contributions: 120 },
    { login: 'BOIEN227', type: 'User', contributions: 2 },
  ]);
  assert.deepEqual(res.map((x) => x.login), ['Ianzhyh', 'BOIEN227', 'sti-233']);
});

test('renderContributorsBlock and replaceAutoContributorsBlock update marker section idempotently', () => {
  const block = renderContributorsBlock([
    { login: 'Ianzhyh', contributions: 10 },
    { login: 'sti-233', contributions: 1 },
  ], 'zh');
  assert.match(block, /@sti-233/);
  assert.match(block, /WorkBuddy-app\.exe/);
  const sample = '# Title\n\n<!-- AUTO-CONTRIBUTORS:START -->\nold\n<!-- AUTO-CONTRIBUTORS:END -->\n\n## End\n';
  const next = replaceAutoContributorsBlock(sample, block);
  assert.equal(replaceAutoContributorsBlock(next, block), next);
  assert.ok(next.includes('# Title') && next.includes('## End'));
  const blockAfterNewPush = renderContributorsBlock([
    { login: 'Ianzhyh', contributions: 999 },
    { login: 'sti-233', contributions: 1 },
  ], 'zh');
  assert.equal(blockAfterNewPush, block, 'routine commits by existing contributors should not churn README');
});
