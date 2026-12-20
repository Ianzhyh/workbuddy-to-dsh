/**
 * 跨目录存在性回归：自动恢复只救「真正消失」的账号。
 *
 * 实测事故：账号只在旧登录目录（%LOCALAPPDATA%\CodeBuddyExtension\...\auth）有可用文件，
 * 新目录（~/.workbuddy/auth）里没有。旧版 collectPresentLoginEntries 只扫 loginScanDirs()
 * （显式 WORKBUDDY_AUTH_FILE 所在目录），于是误判它「消失」，每次桥启动都往新目录复制
 * 一份同号的 restored 快照（12:13 那次真实桥重启就多出 workbuddy-desktop.20261217T041311.restored-18400.info）。
 *
 * 这个用例不设 WORKBUDDY_AUTH_DIR / WORKBUDDY_AUTH_FILE，让桥走真实布局：
 *   HOME/.workbuddy/auth                                   （新版共享目录，当前活动文件）
 *   HOME/AppData/Local/CodeBuddyExtension/Data/Public/auth  （旧版平台目录）
 * 全部在 mkdtemp 的假 HOME 里，不碰真实账号。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { pickBridgePort, reserveBridgePort, isPortInUseError } from '../tools/dev/bridge-ports.mjs';
import { cleanInheritedBridgeEnv, readFileStable, removeDir, stopChild } from '../tools/dev/test-cleanup.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, 'workbuddy-bridge.mjs');
const TOKEN = 'test-token-auto-restore-crossdir';
const auth = { authorization: `Bearer ${TOKEN}` };

function jwt(sub) {
  const body = Buffer.from(JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + 86_400 }), 'utf8').toString('base64url');
  return `e30.${body}.sig`;
}
const mk = (sub, uin) => JSON.stringify({
  auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
  account: { uid: sub, uin },
});

test('跨目录：同号还活在旧登录目录时不被误判消失；真正哪里都没有的号才被自动恢复', { timeout: 60_000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-auto-restore-home-'));
  const homeDir = join(home, 'home');
  const newDir = join(homeDir, '.workbuddy', 'auth');
  const legacyDir = join(homeDir, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  const archiveDir = join(home, 'archive');
  const credDir = join(home, 'credentials');
  for (const d of [newDir, legacyDir, archiveDir, credDir]) mkdirSync(d, { recursive: true });
  const subCur = 'cross111-0000-0000-0000-000000000051';
  const subLegacy = 'cross222-0000-0000-0000-000000000052';
  const subGone = 'cross333-0000-0000-0000-000000000053';
  const curDoc = mk(subCur, '330101979251');
  const legacyName = 'workbuddy-desktop.20261215T080248.restored-41252.info';
  writeFileSync(join(newDir, 'workbuddy-desktop.info'), curDoc);
  // 这个号只活在旧目录（新版已迁移，旧位置还留着它）
  writeFileSync(join(legacyDir, legacyName), mk(subLegacy, '330101979252'));
  // 这个号只有存档、登录目录里哪里都没有
  const goneDoc = mk(subGone, '330101979253');
  const goneArc = join(archiveDir, subGone);
  mkdirSync(goneArc, { recursive: true });
  writeFileSync(join(goneArc, 'gone0001.info'), goneDoc);
  writeFileSync(join(goneArc, 'meta.json'), JSON.stringify({
    key: subGone, uid: subGone, uin: '330101979253', expiresAt: Date.now() + 86_400_000, latest: 'gone0001.info', verified: true,
  }));

  const inherited = cleanInheritedBridgeEnv();
  const port = await reserveBridgePort();
  const child = spawn(process.execPath, [BRIDGE], {
    cwd: newDir,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...inherited,
      WORKBUDDY_HOST: '127.0.0.1', WORKBUDDY_PORT: String(port), WORKBUDDY_LOCAL_TOKEN: TOKEN,
      USERPROFILE: homeDir, HOME: homeDir, LOCALAPPDATA: join(homeDir, 'AppData', 'Local'),
      WORKBUDDY_DATA_DIR: join(home, 'data'),
      WORKBUDDY_SKIP_MODEL_PREFLIGHT: '1',
      WORKBUDDY_ACCOUNT_FAILOVER_AFTER: '0',
      WORKBUDDY_BILLING_BASE: 'http://127.0.0.1:1', CODEBUDDY_ENDPOINT: 'http://127.0.0.1:1',
      WORKBUDDY_MIORA_BASE: 'http://127.0.0.1:1', DSH_HOME: join(home, 'dsh'),
      WORKBUDDY_ACCOUNT_ARCHIVE_DIR: archiveDir, WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0',
      WORKBUDDY_CREDENTIAL_DIR: credDir, WORKBUDDY_CREDENTIAL_STORE: 'file', WORKBUDDY_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
      WORKBUDDY_USAGE_FILE: join(home, 'usage.jsonl'), WORKBUDDY_MEDIA_STORE_FILE: join(home, 'media.json'),
      WORKBUDDY_MODELS_DEFAULT_FILE: join(home, 'models-default.json'),
      WORKBUDDY_ACCOUNT_HEALTH_FILE: join(home, 'account-health.json'),
      WORKBUDDY_AUTO_CHECKIN: '0', WORKBUDDY_LOG: '0',
    },
  });
  const out = [];
  child.stdout.on('data', (d) => out.push(String(d)));
  child.stderr.on('data', (d) => out.push(String(d)));
  const baseUrl = `http://127.0.0.1:${port}`;
  let ready = false;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) break;
    try {
      const r = await fetch(`${baseUrl}/health`, { headers: auth, signal: AbortSignal.timeout(1500) });
      if (r.status > 0) { ready = true; break; }
    } catch { /* 未就绪 */ }
    await new Promise((r) => setTimeout(r, 150));
  }
  try {
    assert.ok(ready, `桥未就绪：${out.join('').slice(-1200)}`);
    // 等启动扫描 + 自动恢复完成：只有 subGone 应出现新的 restored 快照
    const waitDeadline = Date.now() + 8000;
    let restored = [];
    while (Date.now() < waitDeadline) {
      restored = [...readdirSync(newDir), ...readdirSync(legacyDir)]
        .filter((f) => f.includes('.restored-') && f !== legacyName && f !== legacyName.replace('.info', '.info'));
      if (restored.length >= 1) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(restored.length, 1, `只应恢复真正消失的那个号，实际：${restored.join(',')}`);
    assert.equal(await readFileStable(join(newDir, 'workbuddy-desktop.info')), curDoc, '活动登录文件一个字节都不能变');
    const restoredPath = existsSync(join(newDir, restored[0])) ? join(newDir, restored[0]) : join(legacyDir, restored[0]);
    assert.equal(await readFileStable(restoredPath), goneDoc, '恢复的必须是真正消失的那个号的原始存档字节');
    // 新目录里只应有：活动文件 + 恢复的 subGone（旧目录里活着的 subLegacy 绝不能出现在新目录）
    const newNames = readdirSync(newDir).filter((f) => f.endsWith('.info'));
    assert.equal(newNames.length, 2, `新目录应只有活动文件 + 恢复的 subGone，实际：${newNames.join(',')}`);
    // 旧目录保持不变（只有原来那一个）
    assert.deepEqual(readdirSync(legacyDir).filter((f) => f.endsWith('.info')), [legacyName], '旧目录不该被改动');
  } finally {
    await stopChild(child);
    await removeDir(home, { quiet: true });
  }
});

// 文件级收尾：即使某个用例在 try 之前抛错，也不留下监听 socket / 子进程导致 node --test 挂住。
test.after(async () => { await new Promise((r) => setTimeout(r, 50)); });
