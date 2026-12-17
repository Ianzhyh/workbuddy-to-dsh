/**
 * 账号「隐藏」匹配与自动放回规则的单测（lib/account-visibility.mjs，纯函数）。
 *
 * 事故背景：当前生效账号明明已经恢复可用，却因旧版本按文件名 / 完整路径 / 展示名
 * 留下的隐藏记录，整行被折叠成「已隐藏」；以及用户要求「账号有用了就不要隐藏」。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeHiddenKey, hiddenTokenMatchesEntry, isEntryHidden, upstreamAuthError, planAccountVisibility,
} from './account-visibility.mjs';

const NOW = 1_790_000_000_000;

function file(fileName, over = {}) {
  const dir = over.dir || 'C:\\Users\\Ian\\.workbuddy\\auth';
  return {
    name: fileName,
    fileName,
    path: `${dir}\\${fileName}`,
    dir,
    aliasKey: over.aliasKey || '330101979236',
    account: over.aliasKey || '330101979236',
    userId: over.userId || 'uid-1',
    usable: true,
    remainingMs: 86_400_000,
    expiresAt: NOW + 86_400_000,
    active: false,
    ...over,
  };
}

test('隐藏标识匹配：完整路径、裸文件名、展示名三种历史写法都认，且不互相串台', () => {
  const e = file('workbuddy-desktop.info');
  const display = { ...e, name: 'workbuddy-desktop.info（.workbuddy\\auth）' };
  assert.equal(hiddenTokenMatchesEntry('C:\\Users\\Ian\\.workbuddy\\auth\\workbuddy-desktop.info', display), true, '完整路径命中');
  assert.equal(hiddenTokenMatchesEntry('c:/users/ian/.workbuddy/auth/WORKBUDDY-DESKTOP.INFO', display), true, '大小写与斜杠不敏感');
  assert.equal(hiddenTokenMatchesEntry('workbuddy-desktop.info', display), true, '裸文件名命中');
  assert.equal(hiddenTokenMatchesEntry('workbuddy-desktop.info（.workbuddy\\auth）', display), true, '展示名命中');
  assert.equal(hiddenTokenMatchesEntry('workbuddy-desktop.info（Public\\auth）', display), false, '别的目录的展示名不命中');
  assert.equal(hiddenTokenMatchesEntry('C:\\other\\workbuddy-desktop.info', display), false, '别的目录的完整路径不命中');
  assert.equal(hiddenTokenMatchesEntry('workbuddy-desktop-ai.info', display), false, '不同文件名不命中');
});

test('隐藏标识匹配：路径只与 path 精确比，不能退化成 basename 误伤', () => {
  const e = file('workbuddy-desktop.info');
  // 旧版本在同目录里按裸文件名记：命中是预期的；但带别的目录的完整路径不能命中
  assert.equal(hiddenTokenMatchesEntry('C:\\elsewhere\\auth\\workbuddy-desktop.info', e), false);
  assert.equal(hiddenTokenMatchesEntry('C:\\Users\\Ian\\.workbuddy\\auth\\workbuddy-desktop.info', e), true);
  assert.equal(isEntryHidden(e, ['C:\\elsewhere\\auth\\workbuddy-desktop.info']), false);
  assert.equal(isEntryHidden(e, ['WORKBUDDY-DESKTOP.INFO']), true);
});

test('自动放回：生效中的账号即使被隐藏也立即解除（整组记录一起移除）', () => {
  const files = [
    file('workbuddy-desktop.info', { active: true }),
    file('workbuddy-desktop.info', { dir: 'C:\\Users\\Ian\\AppData\\Local\\CodeBuddy\\auth', active: false }),
  ];
  const hidden = [
    'C:\\Users\\Ian\\AppData\\Local\\CodeBuddy\\auth\\workbuddy-desktop.info',
    'workbuddy-desktop.info',
  ];
  const plan = planAccountVisibility({ files, accounts: [], hidden, meta: {}, upstream: [{ uid: 'uid-1', total: 10 }], now: NOW });
  assert.deepEqual(plan.hidden, []);
  assert.equal(plan.revealed.length, 2);
  assert.ok(plan.revealed.every((r) => r.reason === 'active'));
  assert.equal(plan.changed, true);
});

test('自动放回：旧遗留隐藏但上游校验成功 → 解除；上游 401 仍然可用不了 → 保持隐藏', () => {
  const files = [file('workbuddy-desktop.info', { active: false })];
  const ok = planAccountVisibility({
    files, accounts: [], hidden: ['workbuddy-desktop.info'], meta: {},
    upstream: [{ uid: 'uid-1', total: 433.74 }], now: NOW,
  });
  assert.deepEqual(ok.hidden, []);
  assert.equal(ok.revealed[0].reason, 'upstream-verified');

  const dead = planAccountVisibility({
    files, accounts: [], hidden: ['workbuddy-desktop.info'], meta: {},
    upstream: [{ uid: 'uid-1', error: 'HTTP 401' }], now: NOW,
  });
  assert.deepEqual(dead.hidden, ['workbuddy-desktop.info'], '上游 401 的号不能被放出来');
  assert.equal(dead.changed, false, '没有变化就不写盘');

  const zero = planAccountVisibility({
    files, accounts: [], hidden: ['workbuddy-desktop.info'], meta: {},
    upstream: [{ uid: 'uid-1', total: 0 }], now: NOW,
  });
  assert.deepEqual(zero.hidden, [], '余额为 0 但请求成功仍是可用账号');
});

test('手动隐藏一个正在可用的账号：不会在下一轮轮询被放回；失效后标记为等恢复，再恢复可用才放回', () => {
  const files = [file('workbuddy-desktop.info', { active: false })];
  // 手动隐藏：meta.usable = true
  const hidden = ['workbuddy-desktop.info'];
  const meta = { 'workbuddy-desktop.info': { usable: true, at: NOW - 1000 } };
  const keep = planAccountVisibility({ files, accounts: [], hidden, meta, upstream: [{ uid: 'uid-1', total: 20 }], now: NOW });
  assert.deepEqual(keep.hidden, ['workbuddy-desktop.info'], '手动隐藏且仍可用 → 保持隐藏');
  assert.equal(keep.changed, false);

  // 之后失效（上游 401）→ 仍隐藏，但 meta 改成 usable:false
  const dead = planAccountVisibility({ files, accounts: [], hidden, meta, upstream: [{ uid: 'uid-1', total: null, error: 'HTTP 401' }], now: NOW + 1000 });
  assert.deepEqual(dead.hidden, ['workbuddy-desktop.info'], '失效期间仍保持隐藏');
  assert.equal(dead.meta['workbuddy-desktop.info'].usable, false);
  assert.equal(dead.markedDead.length, 1);

  // 再恢复可用（上游成功）→ 自动放回
  const revealed = planAccountVisibility({ files, accounts: [], hidden: dead.hidden, meta: dead.meta, upstream: [{ uid: 'uid-1', total: 20 }], now: NOW + 2000 });
  assert.deepEqual(revealed.hidden, [], '失效过的号重新可用就自动放回');
  assert.equal(revealed.revealed[0].reason, 'upstream-verified');
  assert.deepEqual(revealed.meta, {});
});

test('没有上游证据时（桥没跑）：本地能解开且未过期的隐藏号才放回；过期的绝不放回', () => {
  const fresh = file('workbuddy-desktop.info');
  const a = planAccountVisibility({ files: [fresh], accounts: [], hidden: ['workbuddy-desktop.info'], meta: {}, upstream: null, now: NOW });
  assert.deepEqual(a.hidden, [], '本地有效即可恢复显示（用户要求「有用了就不要隐藏」）');
  assert.equal(a.revealed[0].reason, 'usable-again');

  const expired = file('workbuddy-desktop.old.info', { expiresAt: NOW - 1, remainingMs: -1 });
  const b = planAccountVisibility({ files: [expired], accounts: [], hidden: ['workbuddy-desktop.old.info'], meta: {}, upstream: null, now: NOW });
  assert.deepEqual(b.hidden, ['workbuddy-desktop.old.info'], '过期的号不能放出');

  const unreadable = file('workbuddy-desktop.bad.info', { usable: false, encrypted: true });
  const c = planAccountVisibility({ files: [unreadable], accounts: [], hidden: ['workbuddy-desktop.bad.info'], meta: {}, upstream: null, now: NOW });
  assert.deepEqual(c.hidden, ['workbuddy-desktop.bad.info']);
});

test('隐藏表里的同名旧记录针对别的目录不会误伤：不同目录同名文件各自独立', () => {
  const newDir = file('workbuddy-desktop.info', { dir: 'C:\\Users\\Ian\\.workbuddy\\auth', active: true });
  const old = file('workbuddy-desktop.info', { dir: 'C:\\Users\\Ian\\AppData\\Local\\CodeBuddy\\auth', active: false });
  const plan = planAccountVisibility({
    files: [newDir, old], accounts: [],
    hidden: ['C:\\Users\\Ian\\AppData\\Local\\CodeBuddy\\auth\\workbuddy-desktop.info'], meta: {}, upstream: null, now: NOW,
  });
  assert.deepEqual(plan.hidden, [], '同一账号里有生效文件（新目录），整组隐藏记录应解除');
});

test('只藏旧快照而生效文件不在隐藏表时：手动隐藏整组语义在 /api 侧写入，这里不拆半', () => {
  // 两个不同账号，只隐藏了 B；A 的显示不受影响
  const a = file('a.info', { aliasKey: '100', userId: 'uA' });
  const b = file('b.info', { aliasKey: '200', userId: 'uB' });
  const plan = planAccountVisibility({ files: [a, b], accounts: [], hidden: ['b.info'], meta: {}, upstream: [{ uid: 'uB', total: 1 }], now: NOW });
  assert.equal(plan.changed, true);
  assert.deepEqual(plan.hidden, []);
  assert.ok(plan.revealed.every((r) => r.key === '200'));
});

test('upstreamAuthError 只认明确的 401/token 失效；超时 / 网络错误不算死', () => {
  assert.equal(upstreamAuthError({ error: 'HTTP 401' }), true);
  assert.equal(upstreamAuthError({ error: 'token expired' }), true);
  assert.equal(upstreamAuthError({ error: 'HTTP 502' }), false);
  assert.equal(upstreamAuthError({ error: 'timeout' }), false);
  assert.equal(upstreamAuthError({}), false);
});
