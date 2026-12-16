/**
 * 「同一个账号的多份登录文件只显示一行」——`foldAccountSnapshots()` 的单测。
 *
 *   node --test lib/diagnostics.fold.test.mjs
 *
 * ## 缺陷现场
 *
 * WorkBuddy 客户端每次「登出」会把旧的 `.info` 改名成快照留在登录目录里。
 * 桥/控制台按文件列账号，于是同一个 uin 会显示成两三行 —— 用户原话是
 * "有的账号重复记录"、"不要让我看到两个一样的账号出现"。
 *
 * 这个函数是**列表展示的最后一层**：把同一账号的多份文件合并成一行，
 * 代表行挑选规则是 可用 > 未过期 > 最近修改 > 过期时间 > 生效中 > 文件名
 * （同账号"最新状态覆盖"：被钉住的旧快照不能压过同组里更新的未过期文件）。
 * 合并只影响展示，登录目录里的文件一个都不动（切换仍按代表行选中的那份文件走）。
 *
 * 单测直接喂造好的条目 —— 不读登录目录、不碰 WorkBuddy 客户端。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldAccountSnapshots, readOfficialNickname } from './diagnostics.mjs';
import { deriveAtRestKey, sealEncryptedField } from './atrest.mjs';

const T0 = 1_760_000_000_000;

/** 造一个登录文件条目（字段与 listAccountFiles() 的产出一致）。 */
function entry(name, account, extra = {}) {
  return {
    name,
    path: `C:\\auth\\${name}`,
    active: false,
    usable: true,
    account,
    domain: 'www.workbuddy.cn',
    encrypted: true,
    expiresAt: T0 + 30 * 86400000,
    remainingMs: 30 * 86400000,
    modifiedAt: T0,
    aliasKey: account,
    alias: '',
    hidden: false,
    ...extra,
  };
}

const names = (list) => list.map((a) => a.name);

test('同一个账号的两份登录文件合并成一行，并记下文件数', () => {
  const out = foldAccountSnapshots([
    entry('a.info', '330'),
    entry('a.2026-10-12.info', '330'),
    entry('b.info', '450'),
  ]);
  assert.equal(out.length, 2, '两个账号 → 两行');
  const a = out.find((x) => x.aliasKey === '330');
  assert.ok(a, '330 那一行还在');
  assert.equal(a.sameAccount, 2, 'sameAccount 记的是同一账号的文件数');
  assert.equal(out.filter((x) => x.aliasKey === '330').length, 1, '同一账号不能出现两行');
  assert.deepEqual(names(out.filter((x) => x.aliasKey === '450')), ['b.info'], '另一个账号不受影响');
});

test('代表行挑选：同账号最新状态覆盖（可用 > 未过期 > 最近 > 生效中）', () => {
  // 同账号里被钉住的旧快照即使 active，也不能压过更新的未过期文件 ——
  // 否则接口报过期时界面会把"同一组里明明有新令牌"的账号显示成已过期。
  const newerWins = foldAccountSnapshots([
    entry('old-active.info', '330', { active: true, modifiedAt: T0 - 5000 }),
    entry('new.info', '330', { modifiedAt: T0 }),
  ]);
  assert.equal(newerWins[0].name, 'new.info', '同账号取最近修改的文件，active 不能把旧快照顶上来');

  // 钉住的快照已过期、同账号另有未过期的文件：未过期的那份当代表行（即使它更旧）
  const expiredPinned = foldAccountSnapshots([
    entry('pinned-expired.info', '330', {
      active: true, modifiedAt: T0 + 1000, expiresAt: T0 - 1, remainingMs: -1,
    }),
    entry('fresh.info', '330', {
      modifiedAt: T0, expiresAt: T0 + 30 * 86400000, remainingMs: 30 * 86400000,
    }),
  ]);
  assert.equal(expiredPinned[0].name, 'fresh.info', '已过期的钉住快照不能让整行显示过期');

  // 坏掉的新快照不能占第一行：可用优先于更新（否则用户以为账号废了）
  const usableOld = foldAccountSnapshots([
    entry('broken-new.info', '330', { usable: false, modifiedAt: T0, error: '另一个 build 写入' }),
    entry('usable-old.info', '330', { modifiedAt: T0 - 5000 }),
  ]);
  assert.equal(usableOld[0].name, 'usable-old.info', '可用的旧快照要排在不可用的新快照前面');

  // 都可用且都未过期：最近修改的优先；完全同时间用文件名兜底（结果可复现）
  const newest = foldAccountSnapshots([
    entry('a-1.info', '330', { modifiedAt: T0 - 5000 }),
    entry('a-2.info', '330', { modifiedAt: T0 }),
  ]);
  assert.equal(newest[0].name, 'a-2.info', '两份都快照时选最近修改的');
});

test('一个账号只有一份文件时 sameAccount = 1', () => {
  const out = foldAccountSnapshots([entry('only.info', '330')]);
  assert.equal(out.length, 1);
  assert.equal(out[0].sameAccount, 1);
});

test('隐藏是"整行"的语义：任意一份快照被隐藏，这一行就算隐藏', () => {
  const out = foldAccountSnapshots([
    entry('a-new.info', '330', { modifiedAt: T0 }),
    entry('a-old.info', '330', { hidden: true, modifiedAt: T0 - 5000 }),
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].hidden, true, '同一账号的另一份文件被隐藏时，整行显示为隐藏（服务端恢复时会把整组一起恢复）');
});

test('不同账号不会被合并（uin 相同也不行时按 aliasKey 分）', () => {
  const out = foldAccountSnapshots([
    entry('a.info', '330', { aliasKey: 'uin-330' }),
    entry('b.info', '330', { aliasKey: 'uin-450' }), // 极端情况：两个键不同
  ]);
  assert.equal(out.length, 2, '键不同就是两个账号');
});

test('aliasKey 缺失时的兜底键：account → userId → 文件名', () => {
  const out = foldAccountSnapshots([
    { name: 'x.info', account: '330', active: false, usable: true, modifiedAt: T0 },
    { name: 'y.info', account: '330', active: true, usable: true, modifiedAt: T0 - 1 },
    { name: 'u1.info', userId: 'uid-1', account: '', active: false, usable: true, modifiedAt: T0 },
    { name: 'u2.info', userId: 'uid-1', account: '', active: false, usable: true, modifiedAt: T0 },
  ]);
  assert.equal(out.length, 2, 'account 相同 → 一行；userId 相同 → 一行');
  assert.equal(out.find((x) => x.account === '330').name, 'x.info', '同账号取最近修改的文件（active 仅在同时刻兜底）');
});

test('自定义顺序按组生效：rank 可能是组里任意一份文件的名字（老数据）', () => {
  const accounts = [
    entry('a.info', '330'),
    entry('b.info', '450'),
    entry('c.info', '660'),
  ];
  // 老版本每份快照都能单独排：这里 rank 落在同组但非代表行的文件上
  const dup = entry('a.old.info', '330', { modifiedAt: T0 - 1000 });
  const list = [...accounts, dup];
  const rank = new Map([['a.old.info', 2], ['c.info', 0], ['b.info', 1]]);
  const out = foldAccountSnapshots(list, rank);
  assert.deepEqual(names(out), ['c.info', 'b.info', 'a.info'], '组顺序按 rank；rank 落在被合并的那份文件上也认');
});

test('没排过序时按 生效中 → 可用 → 最近 排组', () => {
  const out = foldAccountSnapshots([
    entry('idle.info', '330', { modifiedAt: T0 }),
    entry('active.info', '450', { active: true, modifiedAt: T0 - 9000 }),
    entry('usable.info', '660', { modifiedAt: T0 + 1000 }),
  ]);
  assert.deepEqual(names(out), ['active.info', 'usable.info', 'idle.info']);
});

test('默认参数：不传 rank 也能跑（listAccounts 之外没有状态可读的场景）', () => {
  const out = foldAccountSnapshots([entry('a.info', '330'), entry('b.info', '450')]);
  assert.equal(out.length, 2);
});

test('官方昵称跟着合并结果走：代表行没有昵称时取同账号其它快照的，绝不影响排序', () => {
  /*
   * 界面标题用「别名 > 官方昵称 > 文件显示名」。同一个账号的几份快照里，
   * 代表行（可用且最新）可能恰好没解开昵称，而同组旧快照里有 —— 合并后
   * 代表行必须带上它，否则界面又退回显示一串账号编号/文件名。
   */
  const newer = entry('new.info', '330', { modifiedAt: T0 + 1000, nickname: '' });
  const older = entry('old.info', '330', { modifiedAt: T0, nickname: '135****1275' });
  const out = foldAccountSnapshots([newer, older]);
  assert.equal(out.length, 1);
  assert.equal(out[0].name, 'new.info', '代表行仍是可用且最新的那份');
  assert.equal(out[0].nickname, '135****1275', '代表行没昵称时取同组任何一份的官方昵称');

  // 代表行自己有昵称时不被旧快照覆盖
  const own = foldAccountSnapshots([
    entry('new.info', '330', { modifiedAt: T0 + 1000, nickname: '参樟' }),
    entry('old.info', '330', { modifiedAt: T0, nickname: '旧名字' }),
  ]);
  assert.equal(own[0].nickname, '参樟');

  // 没有任何昵称时保持为空（界面才退回文件显示名），不编造
  const none = foldAccountSnapshots([entry('only.info', '330')]);
  assert.ok(!none[0].nickname, '没有昵称就留空，不拿编号伪装成昵称');
});

test('官方昵称解密：AtRest 信封/明文都还原；密钥不对或缺失时留空且不抛', async () => {
  /*
   * 真实登录文件里 `account.nickname` 是 `{$wbEncrypted:1, envelope}`（5.6+），
   * 明文只是个别人/旧文件。用与客户端同算法的 sealEncryptedField 造样本。
   */
  const key = Buffer.alloc(32, 7);
  const wrong = Buffer.alloc(32, 9);
  const uin = '330154495267';
  const uid = '22f76602-2ca1-4b22-90b8-3d64f7682928';
  const wire = {
    account: { uid, uin, nickname: sealEncryptedField('135****1275', key) },
  };
  assert.equal(await readOfficialNickname(wire, key), '135****1275', '信封用同一把密钥解开为官方昵称');
  assert.equal(await readOfficialNickname(wire, wrong), '', '密钥不对：留空，不抛错');
  assert.equal(await readOfficialNickname(wire, null), '', '没有密钥：留空');

  // 明文昵称（旧格式）直接返回，trim 首尾空白
  assert.equal(await readOfficialNickname({ account: { uid, uin, nickname: '  参樟  ' } }, null), '参樟');

  // 当前账号条目缺 nickname 时，从 allAccounts 里按 uin 找同一账号的（不能拿别的号的名字）
  const fallback = {
    account: { uid, uin, nickname: '' },
    allAccounts: [
      { uid: 'other', uin: '999', nickname: '别人的名字' },
      { uid, uin, nickname: sealEncryptedField('135****1275', key) },
    ],
  };
  assert.equal(await readOfficialNickname(fallback, key), '135****1275');
  assert.equal(await readOfficialNickname({ account: { uid, uin: '' }, allAccounts: [{ uid: 'other', uin: '999', nickname: '别人的名字' }] }, key), '');
  assert.equal(await readOfficialNickname({}, key), '');
  assert.equal(await readOfficialNickname(null, key), '');
});
