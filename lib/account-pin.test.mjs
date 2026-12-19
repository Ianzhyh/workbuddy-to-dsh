/**
 * `.state.json` 账号钉住的校正逻辑（issue #6）。
 *
 * 纯文件 + 纯文本登录文件（不调 Electron / 不碰真实凭据），验证：
 *   - 桌面账号没变 → 保留用户钉住的快照；
 *   - 桌面账号变了 → 解除钉住，跟随桌面；
 *   - 旧状态没有 uid → 按"快照账号 ≠ 桌面账号"迁移一次；
 *   - 旧状态同账号 → 补记元数据，不解除。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'wb-account-pin-'));
const desktopPath = join(dir, 'workbuddy-desktop.info');
const snapshotPath = join(dir, 'workbuddy-desktop.2026-01-01T00-00-00-000Z.1.abc.info');
process.env.WORKBUDDY_AUTH_FILE = desktopPath;
process.env.WORKBUDDY_STATE_FILE = join(dir, '.state.json');

const { reconcileAccountPin } = await import('./diagnostics.mjs');
const { writeState, clearState, readState } = await import('./state.mjs');

function fakeJwt(sub) {
  const body = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 86_400 }), 'utf8').toString('base64url');
  return `e30.${body}.sig`;
}

function writeAuth(path, sub, { expiresAt = Date.now() + 30 * 86_400_000, mtimeMs } = {}) {
  writeFileSync(path, JSON.stringify({
    auth: {
      accessToken: fakeJwt(sub),
      refreshToken: 'refresh',
      domain: 'example.invalid',
      expiresAt,
    },
  }));
  if (mtimeMs !== undefined) utimesSync(path, new Date(mtimeMs), new Date(mtimeMs));
}

function reset({ pinnedUid, desktopUid, recordedUid }) {
  clearState();
  writeAuth(desktopPath, desktopUid);
  writeAuth(snapshotPath, pinnedUid);
  const state = { authFile: snapshotPath };
  if (recordedUid !== undefined) state.authFileDesktopUid = recordedUid;
  writeState(state);
}

test('桌面账号未变：保留钉住的快照', async () => {
  reset({ pinnedUid: 'account-a', desktopUid: 'account-a', recordedUid: 'account-a' });
  const result = await reconcileAccountPin();
  assert.equal(result.changed, false);
  assert.equal(result.reason, '');
});

test('桌面端换号：解除钉住并返回旧快照路径', async () => {
  reset({ pinnedUid: 'account-a', desktopUid: 'account-b', recordedUid: 'account-a' });
  const result = await reconcileAccountPin();
  assert.equal(result.changed, true);
  assert.equal(result.reason, 'desktop-switched');
  assert.equal(result.previousPin, snapshotPath);
});

test('旧状态（没有 uid 元数据）且账号不同：迁移一次并跟随桌面', async () => {
  reset({ pinnedUid: 'account-a', desktopUid: 'account-b' });
  const result = await reconcileAccountPin();
  assert.equal(result.changed, true);
  assert.equal(result.reason, 'legacy-pin-desktop-switched');
});

test('旧状态（没有 uid 元数据）但同账号：补记元数据，不解除', async () => {
  reset({ pinnedUid: 'account-a', desktopUid: 'account-a' });
  const result = await reconcileAccountPin();
  assert.equal(result.changed, false);
  assert.equal(result.reason, 'legacy-pin-adopted');
});

test('钉住的快照已不存在：解除钉住', async () => {
  reset({ pinnedUid: 'account-a', desktopUid: 'account-a', recordedUid: 'account-a' });
  rmSync(snapshotPath);
  const result = await reconcileAccountPin();
  assert.equal(result.changed, true);
  assert.equal(result.reason, 'pinned-file-missing');
});

test('同账号：钉住快照已过期、桌面文件有效 → 解除钉住跟随桌面（最新状态覆盖）', async () => {
  clearState();
  writeAuth(desktopPath, 'account-a', { expiresAt: Date.now() + 30 * 86_400_000 });
  writeAuth(snapshotPath, 'account-a', { expiresAt: Date.now() - 60_000 });
  const old = new Date(Date.now() - 120_000);
  utimesSync(snapshotPath, old, old);
  writeState({ authFile: snapshotPath, authFileDesktopUid: 'account-a' });
  const result = await reconcileAccountPin();
  assert.equal(result.changed, true, '同一账号的快照过期而桌面有效时必须解除钉住');
  assert.equal(result.reason, 'pinned-expired-desktop-fresh');
  assert.equal(result.previousPin, snapshotPath);
});

test('同账号：两份都有效但桌面文件更新 → 解除钉住（最新状态覆盖）', async () => {
  clearState();
  writeAuth(snapshotPath, 'account-a', { expiresAt: Date.now() + 10 * 86_400_000 });
  const old = new Date(Date.now() - 120_000);
  utimesSync(snapshotPath, old, old);
  writeAuth(desktopPath, 'account-a', { expiresAt: Date.now() + 30 * 86_400_000 });
  writeState({ authFile: snapshotPath, authFileDesktopUid: 'account-a' });
  const result = await reconcileAccountPin();
  assert.equal(result.changed, true, '同账号里桌面文件代表更新的令牌时必须跟随桌面');
  assert.equal(result.reason, 'same-account-desktop-newer');
});

test('同账号：桌面文件已过期而钉住快照仍有效 → 保留钉住，不倒退到失效文件', async () => {
  clearState();
  writeAuth(snapshotPath, 'account-a', { expiresAt: Date.now() + 30 * 86_400_000 });
  writeAuth(desktopPath, 'account-a', { expiresAt: Date.now() - 60_000 });
  writeState({ authFile: snapshotPath, authFileDesktopUid: 'account-a' });
  const result = await reconcileAccountPin();
  assert.equal(result.changed, false, '桌面文件过期时不能把有效的钉住快照解掉');
  assert.equal(result.reason, '');
});

test('不同账号：钉住的是另一个号（已过期、更旧），桌面文件有效且更新 → 仍保留钉住', async () => {
  clearState();
  writeAuth(desktopPath, 'account-desktop', { expiresAt: Date.now() + 30 * 86_400_000 });
  writeAuth(snapshotPath, 'account-other', { expiresAt: Date.now() - 60_000 });
  const old = new Date(Date.now() - 120_000);
  utimesSync(snapshotPath, old, old);
  writeState({ authFile: snapshotPath, authFileDesktopUid: 'account-desktop' });
  const result = await reconcileAccountPin();
  assert.equal(result.changed, false, '用户切到别的账号不能被同账号"最新状态覆盖"规则清掉（否则换不了号）');
  assert.equal(result.reason, '');
});

test('不同账号：两份都有效但桌面文件更新 → 仍保留钉住（不同账号不是同账号的新旧快照）', async () => {
  clearState();
  writeAuth(snapshotPath, 'account-other', { expiresAt: Date.now() + 10 * 86_400_000 });
  const old = new Date(Date.now() - 120_000);
  utimesSync(snapshotPath, old, old);
  writeAuth(desktopPath, 'account-desktop', { expiresAt: Date.now() + 30 * 86_400_000 });
  writeState({ authFile: snapshotPath, authFileDesktopUid: 'account-desktop' });
  const result = await reconcileAccountPin();
  assert.equal(result.changed, false);
  assert.equal(result.reason, '');
});

test('取钥不可用（无客户端 / CI）但登录文件是明文：照常校正，不判 key-unavailable', async () => {
  reset({ pinnedUid: 'account-a', desktopUid: 'account-b', recordedUid: 'account-a' });
  const now = Date.now();
  const listed = {
    keyError: '未找到 WorkBuddy 可执行文件（已探测默认位置并扫描常见安装目录）',
    desktopUid: 'account-b',
    accounts: [
      { path: desktopPath, encrypted: false, usable: true, userId: 'account-b', expiresAt: now + 86_400_000, modifiedAt: now },
      { path: snapshotPath, encrypted: false, usable: true, userId: 'account-a', expiresAt: now + 86_400_000, modifiedAt: now - 1000 },
    ],
  };
  const result = await reconcileAccountPin({ list: async () => listed });
  assert.equal(result.reason, 'desktop-switched', '明文文件不需要密钥，不能因为取不到密钥就跳过校正');
  assert.equal(result.changed, true);
  assert.ok(!readState().authFile, '解除钉住后 .state.json 不应再记着 authFile');
});

test('取钥不可用且钉住/桌面文件是加密信封：保留钉住，不清不换', async () => {
  reset({ pinnedUid: 'account-a', desktopUid: 'account-b', recordedUid: 'account-a' });
  const listed = {
    keyError: '未找到 WorkBuddy 可执行文件（已探测默认位置并扫描常见安装目录）',
    desktopUid: '',
    accounts: [
      { path: desktopPath, encrypted: true, usable: false, error: '未找到 WorkBuddy 可执行文件' },
      { path: snapshotPath, encrypted: true, usable: false, error: '未找到 WorkBuddy 可执行文件' },
    ],
  };
  const result = await reconcileAccountPin({ list: async () => listed });
  assert.equal(result.changed, false);
  assert.equal(result.reason, 'key-unavailable');
  assert.equal(readState().authFile, snapshotPath, '取钥抖动不能丢用户钉住的账号');
});
