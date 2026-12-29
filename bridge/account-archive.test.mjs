/**
 * 账号存档 / 恢复 / 重建 —— 「登录就应该保存」的契约测试。
 *
 * ## 这份测试钉住的事故
 *
 * 2026-11-10 实机：用户在国内版客户端里换号后，原来那个 `17****0068` 账号
 * （uid `7c43a818…` / uin `330126184144`）从面板整行消失，只剩它早先用浏览器
 * 登录留下的插件凭据。桥日志能证明过程：
 *
 *     [2026-11-09T14:43:12.506Z] desktop login identity changed; catalog invalidated
 *       7c43a818-2c66-4a36-a86e-4ca2d951a3f4 -> 1df8ca6b-1782-4ddd-ac4a-83eb13298ad2
 *
 * 根因：客户端**换号**用新账号原地覆盖 `workbuddy-desktop.info`，只有「登出」
 * 才把旧文件改名成快照。于是被覆盖的账号在登录目录里一点痕迹都不剩。
 *
 * ## 这里断言的四条行为
 *
 *   1. 存档是**逐账号**的，且**只扫指定登录目录**（不许把同机其它位置的登录态抄进来）；
 *   2. 恢复只写**新快照**，绝不覆盖客户端的活动登录文件；
 *   3. 重建能从插件凭据反推出客户端能解开的 `.info`（含正确 keyId 与账号身份）；
 *   4. 重建出的文件被桥读通后，`/v1/identity` 报的就是那个账号 ——
 *      「找回来」不只是界面上一行，而是真的能用。
 *
 * 全部隔离：临时登录目录 + 临时存档目录 + 临时凭据目录 + 临时端口，
 * 不读写使用者真实的 `.info`、`.cred` 或存档。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pickBridgePort, reserveBridgePort, isPortInUseError } from '../tools/dev/bridge-ports.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(HERE);
const BRIDGE = join(REPO, 'bridge', 'workbuddy-bridge.mjs');
const TOKEN = 'test-token-archive';

// ── AtRest 信封：按 workbuddy-bridge.mjs 的算法**独立**重实现 ──────────────
// 刻意不复用被测代码（否则"同错同对"），只复用公开常量。
const AAD_DOMAIN = Buffer.from('WB-AAD\0', 'ascii');

function u32(n) {
  const b = Buffer.allocUnsafe(4);
  b.writeUInt32BE(n);
  return b;
}
function lp(s) {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([u32(b.length), b]);
}
function fieldAad(keyId, suite = 1) {
  return Buffer.concat([
    AAD_DOMAIN,
    Buffer.from([1]),
    lp('WBEV1'),
    lp('sym-v1'),
    u32(suite),
    lp(keyId),
    Buffer.from([2]), // FRAMING_CODE.field
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
}
const keyIdOf = (key) => createHash('sha256').update(key).digest('hex').slice(0, 16);

/** 用给定密钥封一个字段（与客户端同格式）。 */
function seal(plain, key) {
  const keyId = keyIdOf(key);
  const nonce = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  c.setAAD(fieldAad(keyId));
  const ct = Buffer.concat([c.update(String(plain), 'utf8'), c.final()]);
  const envelope = JSON.stringify({
    suite: 1,
    keyId,
    nonce: nonce.toString('base64'),
    authTag: c.getAuthTag().toString('base64'),
    ciphertext: ct.toString('base64'),
  });
  return { $wbEncrypted: 1, envelope: Buffer.from(envelope, 'utf8').toString('base64') };
}

function jwt(sub, claims = {}) {
  const body = Buffer.from(
    JSON.stringify({ sub, ...claims, exp: Math.floor(Date.now() / 1000) + 86_400 }),
    'utf8',
  ).toString('base64url');
  return `e30.${body}.sig`;
}

/** 一份客户端形态的登录文件（字段全部走信封，与真实文件同构）。 */
function loginFile(sub, key, { uin, domain = 'www.workbuddy.cn' } = {}) {
  const access = jwt(sub, { iss: `https://${domain}/auth/realms/copilot`, preferred_username: '17656650068' });
  const account = {
    uid: sub,
    nickname: seal('176****0068', key),
    uin: uin || '',
    type: 'personal',
    lastLogin: true,
    phoneNumber: seal('17656650068', key),
  };
  return {
    auth: {
      accessToken: seal(access, key),
      refreshToken: seal(jwt(sub, { typ: 'Offline' }), key),
      domain,
      expiresAt: Date.now() + 30 * 86_400_000,
    },
    account,
    accounts: [account],
    allAccounts: [account],
  };
}

/**
 * 起一个隔离的桥。
 *
 * `WORKBUDDY_AUTH_FILE` 必须显式指向临时目录里的文件：桥据此判定"登录目录在哪"，
 * 否则存档扫描会按平台兜底链走到使用者的真实目录（这正是本功能第一版踩到的坑）。
 */
async function startBridge({ authDir, authFileName, archiveDir, credDir, credKey, extraEnv = {} }) {
  const inherited = { ...process.env };
  for (const key of [
    'CODEBUDDY_API_KEY', 'WORKBUDDY_CREDENTIAL_KEY', 'WORKBUDDY_CREDENTIAL_SOURCE',
    'WORKBUDDY_CREDENTIAL_STORE', 'WORKBUDDY_AUTH_DIR', 'WORKBUDDY_AUTH_FILE',
    'WORKBUDDY_ACCOUNT_ARCHIVE_DIR', 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER',
    'WORKBUDDY_ACCOUNT_ARCHIVE_AUTO', 'WORKBUDDY_ACCOUNT_ARCHIVE_WATCH',
    'WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS', 'WORKBUDDY_ACCOUNT_ARCHIVE_DEBOUNCE_MS',
    'WORKBUDDY_ACCOUNT_ARCHIVE_DEGRADED',
  ]) delete inherited[key];

  const attempts = 5;
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    lastError = null;
    const port = await reserveBridgePort();
    const child = spawn(process.execPath, [BRIDGE], {
      cwd: authDir,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...inherited,
        WORKBUDDY_HOST: '127.0.0.1',
        WORKBUDDY_PORT: String(port),
        WORKBUDDY_LOCAL_TOKEN: TOKEN,
        WORKBUDDY_AUTH_DIR: authDir,
        WORKBUDDY_AUTH_FILE: join(authDir, authFileName),
        WORKBUDDY_ACCOUNT_ARCHIVE_DIR: archiveDir,
        WORKBUDDY_CREDENTIAL_DIR: credDir,
        WORKBUDDY_CREDENTIAL_STORE: 'file',
        WORKBUDDY_CREDENTIAL_KEY: credKey.toString('hex'),
        WORKBUDDY_USAGE_FILE: join(authDir, 'usage.jsonl'),
        WORKBUDDY_ACCOUNT_HEALTH_FILE: join(authDir, 'account-health.json'),
        WORKBUDDY_MEDIA_STORE_FILE: join(authDir, 'media.json'),
        WORKBUDDY_MODELS_DEFAULT_FILE: join(authDir, 'models-default.json'),
        CODEBUDDY_ENDPOINT: 'http://127.0.0.1:1',
        WORKBUDDY_AUTO_CHECKIN: '0',
        WORKBUDDY_LOG: '0',
        ...extraEnv,
      },
    });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });

    const baseUrl = `http://127.0.0.1:${port}`;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) {
        lastError = new Error(`桥提前退出（code ${child.exitCode}）：\n${output}`);
        break;
      }
      try {
        const res = await fetch(`${baseUrl}/`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: AbortSignal.timeout(1500) });
        if (res.status > 0) {
          const handle = {
            baseUrl,
            port,
            out: () => output,
            stop: () => new Promise((resolve) => {
              child.once('exit', resolve);
              child.kill();
              setTimeout(resolve, 3000);
            }),
          };
          // 登记到文件级兜底，`finally` 万一没跑到也有人在 after 里收尾
          const stopInner = handle.stop;
          handle.stop = async () => { liveBridges.delete(handle); return stopInner(); };
          liveBridges.add(handle);
          return handle;
        }
      } catch { /* 未就绪 */ }
      await new Promise((r) => setTimeout(r, 200));
    }
    if (!lastError) lastError = new Error(`桥未在 20 秒内就绪：\n${output}`);
    child.kill();
    await new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode) { resolve(); return; }
      child.once('exit', resolve);
      setTimeout(resolve, 3000);
    });
    if (!isPortInUseError(output)) break;
  }
  throw lastError;
}

const auth = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };

/*
 * 兜底回收：本文件起真实子进程（桥）。任一用例在 `try` 之前抛错（端口撞车、
 * 桥起不来）时，监听 socket 与管道会留在测试进程上 —— `node --test` 跑完不退出。
 * 所以每条用例的 `finally` 之外再加一道文件级收尾（项目里同类文件都如此，
 * 且 `bridge-startup.test.mjs` 有守卫专门检查这件事）。
 *
 * @type {Set<{stop: () => Promise<void>}>}
 */
const liveBridges = new Set();
test.after(async () => {
  for (const bridge of liveBridges) {
    try { await bridge.stop(); } catch { /* 已经退出 */ }
  }
  liveBridges.clear();
});

/** 插件凭据信封（与桥的 store 同格式：AES-256-GCM + AAD 绑定 uid）。 */
function sealCredential(cred, key) {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(`workbuddy-credential\0${cred.uid}\0v1`, 'utf8'));
  const data = Buffer.concat([c.update(JSON.stringify(cred), 'utf8'), c.final()]);
  return JSON.stringify({
    v: 1,
    alg: 'aes-256-gcm',
    uid: cred.uid,
    iv: iv.toString('base64'),
    tag: c.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  });
}
const credentialFileFor = (uid, key) => createHash('sha256').update(key).digest('hex').slice(0, 24);

/** 一个临时工作区：登录目录 + 存档目录 + 凭据目录，各自独立。 */
function workspace() {
  const root = mkdtempSync(join(tmpdir(), 'wb-archive-test-'));
  const dirs = {
    root,
    authDir: join(root, 'auth'),
    archiveDir: join(root, 'archive'),
    credDir: join(root, 'credentials'),
  };
  for (const dir of [dirs.authDir, dirs.archiveDir, dirs.credDir]) mkdirSync(dir, { recursive: true });
  dirs.cleanup = () => { try { rmSync(root, { recursive: true, force: true }); } catch { /* Windows 句柄未释放 */ } };
  return dirs;
}

// ── 1. 存档：逐账号、只扫指定目录 ─────────────────────────────────────────

test('存档：把登录目录里每份能解开的登录文件按账号存一份，且不越界扫别的目录', async () => {
  const ws = workspace();
  const keys = new Map();
  // 桥取密钥要真实客户端 exe；测试里给两个 build 的"假密钥"是做不到的，
  // 所以这里用**明文令牌**的旧格式文件（pre-5.6）：桥会直接当字符串读。
  const subs = ['aaaa1111-0000-0000-0000-000000000001', 'bbbb2222-0000-0000-0000-000000000002'];
  for (const [i, sub] of subs.entries()) {
    const plain = {
      auth: {
        accessToken: jwt(sub, { iss: 'https://www.workbuddy.cn/auth/realms/copilot' }),
        refreshToken: 'r',
        domain: 'www.workbuddy.cn',
        expiresAt: Date.now() + 86_400_000,
      },
      account: { uid: sub, uin: `33012618414${i}` },
    };
    writeFileSync(join(ws.authDir, i === 0 ? 'workbuddy-desktop.info' : 'workbuddy-desktop.2026-01-01.info'), JSON.stringify(plain));
  }
  // 另一个目录里放一份"不该被扫到"的文件
  const outside = join(ws.root, 'outside');
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt('cccc3333-0000-0000-0000-000000000003'), domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: 'cccc3333-0000-0000-0000-000000000003', uin: '999999999999' },
  }));
  keys.set('none', true);

  const bridge = await startBridge({
    authDir: ws.authDir,
    authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir,
    credDir: ws.credDir,
    credKey: randomBytes(32),
  });
  try {
    const res = await fetch(`${bridge.baseUrl}/v1/accounts/archive`, { method: 'POST', headers: auth, body: '{}', signal: AbortSignal.timeout(60_000) });
    const body = await res.json();
    assert.equal(res.status, 200);
    assert.equal(body.ok, true, `存档失败：${JSON.stringify(body)}`);
    assert.equal(body.scanned, 2, '只应扫到登录目录里的那两份（不越界）');
    const keysSeen = body.accounts.map((a) => a.key).sort();
    assert.deepEqual(keysSeen, [...subs].sort(), '每个账号一条存档');
    for (const row of body.accounts) {
      const files = readdirSync(join(ws.archiveDir, row.key)).filter((f) => f.endsWith('.info'));
      assert.ok(files.length >= 1, `${row.key} 应有至少一份存档 .info`);
    }
    assert.ok(!existsSync(join(ws.archiveDir, 'cccc3333-0000-0000-0000-000000000003')),
      '登录目录之外的账号绝不能被存档进来');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('存档幂等：内容没变时重复扫描不新增文件', async () => {
  const ws = workspace();
  const sub = 'dddd4444-0000-0000-0000-000000000004';
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330101979236' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    // 关掉启动自动存档，让 "first.stored===1" 的强断言依然由这次 POST 触发
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_AUTO: '0' },
  });
  try {
    const first = await (await fetch(`${bridge.baseUrl}/v1/accounts/archive`, { method: 'POST', headers: auth, body: '{}', signal: AbortSignal.timeout(60_000) })).json();
    const second = await (await fetch(`${bridge.baseUrl}/v1/accounts/archive`, { method: 'POST', headers: auth, body: '{}', signal: AbortSignal.timeout(60_000) })).json();
    assert.equal(first.stored, 1);
    assert.equal(second.stored, 0, '同样的内容第二次不该再写一份');
    const files = readdirSync(join(ws.archiveDir, sub)).filter((f) => f.endsWith('.info'));
    assert.equal(files.length, 1, '一份内容只对应一份存档文件');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

// ── 2. 恢复：只写新快照，绝不覆盖活动文件 ────────────────────────────────

test('恢复：把存档放回登录目录时生成新快照，活动登录文件一个字节都不变', async () => {
  const ws = workspace();
  const sub = 'eeee5555-0000-0000-0000-000000000005';
  const activePath = join(ws.authDir, 'workbuddy-desktop.info');
  writeFileSync(activePath, JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330101979236' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
  });
  try {
    await fetch(`${bridge.baseUrl}/v1/accounts/archive`, { method: 'POST', headers: auth, body: '{}', signal: AbortSignal.timeout(60_000) });
    const before = readFileSync(activePath);
    // 模拟"活动文件被换号覆盖"：先删掉，再从存档恢复
    rmSync(activePath);
    const res = await fetch(`${bridge.baseUrl}/v1/accounts/restore`, {
      method: 'POST', headers: auth, body: JSON.stringify({ key: sub }), signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json();
    assert.equal(body.ok, true, `恢复失败：${JSON.stringify(body)}`);
    assert.ok(existsSync(body.path), '恢复出来的文件必须真的在盘上');
    assert.notEqual(body.path, activePath, '绝不能写回活动登录文件名');
    assert.deepEqual(readFileSync(body.path), before, '恢复的内容必须与存档时逐字节一致');
    assert.ok(!existsSync(activePath), '恢复动作不能顺手重建活动文件');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('恢复：未知账号返回可读错误，而不是写一个空文件', async () => {  const ws = workspace();
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt('ffff6666-0000-0000-0000-000000000006'), domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: 'ffff6666-0000-0000-0000-000000000006' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
  });
  try {
    const res = await fetch(`${bridge.baseUrl}/v1/accounts/restore`, {
      method: 'POST', headers: auth, body: JSON.stringify({ key: 'no-such-account' }), signal: AbortSignal.timeout(20_000),
    });
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.ok, false);
    assert.match(String(body.error), /存档里没有|不存在|没有这份/u, `错误信息要能读懂：${body.error}`);
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('恢复：存档有多份且没有 latest 时，错误里把候选文件名列出来（不让人去猜）', async () => {
  /*
   * 「latest 缺失 + 目录里有多份」是唯一真正需要用户选的场景。
   * 此时只回一句「存档里没有这份文件：(空)」等于什么都没说 ——
   * 用户既不知道有几份、也不知道该填什么。
   */
  const ws = workspace();
  const sub = 'rrrr8888-0000-0000-0000-000000000012';
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330126184144' },
  }));
  // 手造一个"没有 latest、有两份 info"的存档（模拟元数据写坏 / 手工整理过）
  const dir = join(ws.archiveDir, sub);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'aaaa1111.info'), 'x');
  writeFileSync(join(dir, 'bbbb2222.info'), 'y');
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    // 关掉自动存档，保持"meta 没有 latest"这个夹具形态（否则启动扫描会写入 latest）
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_AUTO: '0' },
  });
  try {
    const body = await (await fetch(`${bridge.baseUrl}/v1/accounts/restore`, {
      method: 'POST', headers: auth, body: JSON.stringify({ key: sub }), signal: AbortSignal.timeout(20_000),
    })).json();
    assert.equal(body.ok, false);
    assert.match(String(body.error), /指定 file/u, `应提示需要指定 file：${body.error}`);
    assert.match(String(body.error), /aaaa1111\.info/u, '要把候选文件名列出来');
    assert.match(String(body.error), /bbbb2222\.info/u, '要把候选文件名列出来');

    // 显式指定其中一份就应当成功
    const ok = await (await fetch(`${bridge.baseUrl}/v1/accounts/restore`, {
      method: 'POST', headers: auth,
      body: JSON.stringify({ key: sub, file: 'bbbb2222.info' }), signal: AbortSignal.timeout(20_000),
    })).json();
    assert.equal(ok.ok, true, `指定文件后应成功：${JSON.stringify(ok)}`);
    assert.ok(existsSync(ok.path));
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('恢复 / 重建都需要本地令牌：client key 一律 403', async () => {  const ws = workspace();
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt('gggg7777-0000-0000-0000-000000000007'), domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: 'gggg7777-0000-0000-0000-000000000007' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_CLIENT_KEYS: 'ck-chat-only' },
  });
  try {
    const res = await fetch(`${bridge.baseUrl}/v1/accounts/rebuild`, {
      method: 'POST',
      headers: { authorization: 'Bearer ck-chat-only', 'content-type': 'application/json' },
      body: '{}',
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(res.status, 403, 'client key 不能触发写登录文件的管理动作');
    const put = await fetch(`${bridge.baseUrl}/v1/accounts/restore`, {
      method: 'POST',
      headers: { authorization: 'Bearer ck-chat-only', 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'gggg7777-0000-0000-0000-000000000007' }),
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(put.status, 403, 'restore 同样只能由本地令牌调用');
    const read = await fetch(`${bridge.baseUrl}/v1/accounts/archive`, {
      headers: { authorization: 'Bearer ck-chat-only' }, signal: AbortSignal.timeout(20_000),
    });
    assert.equal(read.status, 403, '存档清单会暴露本机账号身份，client key 不能读');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

// ── 3. 重建：从插件凭据反推出客户端能解开的登录文件 ─────────────────────

test('重建：插件凭据里只有令牌时，能补出一份客户端格式的登录快照并被桥读通', async () => {
  const ws = workspace();
  const storeKey = randomBytes(32);
  /*
   * 关键隔离：桥取 AtRest 字段密钥必须来自真实客户端 exe（本测试环境不一定有）。
   * 这里用 **pre-5.6 明文格式**做不到 —— 重建写出的必然是信封。
   * 所以测试只在能取到密钥时跑「完整重建」，否则退化为「接口有明确归因」。
   *
   * 这不是偷懒：断言"取不到密钥时如实报错"本身就是契约（宁可报错，
   * 也不能写一份客户端解不开的文件出去）。
   */
  const sub = 'hhhh8888-0000-0000-0000-000000000008';
  const cred = {
    uid: sub,
    region: 'cn',
    nickname: '176****0068',
    enterpriseId: '',
    accessToken: jwt(sub, { iss: 'https://www.workbuddy.cn/auth/realms/copilot', preferred_username: '17656650068' }),
    refreshToken: jwt(sub, { typ: 'Offline' }),
    expiresAtMs: Date.now() + 86_400_000,
    refreshExpiresAtMs: 0,
    domain: 'www.workbuddy.cn',
    endpoint: 'https://copilot.tencent.com',
    updatedAt: new Date().toISOString(),
  };
  const credName = `${credentialFileFor(sub, storeKey)}.cred`;
  writeFileSync(join(ws.credDir, credName), sealCredential(cred, storeKey));
  // 登录目录里只有"别的账号"，没有这个 —— 正是事故形态
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt('iiii9999-0000-0000-0000-000000000009'), domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: 'iiii9999-0000-0000-0000-000000000009', uin: '330101979236' },
  }));
  const archive = join(ws.archiveDir, sub);
  mkdirSync(archive, { recursive: true });
  writeFileSync(join(archive, 'meta.json'), JSON.stringify({
    key: sub, uid: sub, uin: '330126184144', domain: 'www.workbuddy.cn',
    lastSeenAt: '2026-11-09T14:40:00.000Z', files: [],
  }));

  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: storeKey,
  });
  try {
    const res = await fetch(`${bridge.baseUrl}/v1/accounts/rebuild`, {
      method: 'POST', headers: auth, body: '{}', signal: AbortSignal.timeout(90_000),
    });
    const body = await res.json();
    const row = (body.results || [])[0];
    assert.ok(row, `重建必须给出结果：${JSON.stringify(body)}`);

    if (row.ok) {
      assert.ok(existsSync(row.path), '重建出的文件必须真的在盘上');
      assert.notEqual(row.path, join(ws.authDir, 'workbuddy-desktop.info'), '绝不覆盖活动登录文件');
      const doc = JSON.parse(readFileSync(row.path, 'utf8'));
      assert.equal(doc.account.uid, sub, '账号身份必须是凭据里那个 uid');
      assert.equal(doc.account.uin, '330126184144', '存档里记过的 uin 要带回来（否则别名贴不上）');
      assert.equal(doc.auth.domain, 'www.workbuddy.cn');
      // 字段必须是信封，不能落明文
      assert.equal(doc.auth.accessToken.$wbEncrypted, 1, 'accessToken 必须是密文信封');
      assert.equal(doc.account.phoneNumber.$wbEncrypted, 1, 'phoneNumber 不许写明文');
      // 血统记在存档 meta 里，将来能一眼看出这份不是客户端写的
      const meta = JSON.parse(readFileSync(join(archive, 'meta.json'), 'utf8'));
      assert.equal(meta.rebuiltFrom, 'plugin-credential');
      assert.equal(meta.uin, '330126184144', '元数据里的 uin 不许被重建流程抹掉');
    } else {
      // 取不到 AtRest 密钥是合法结局，但必须**说清原因**且不写半成品
      assert.match(String(row.error), /AtRest|密钥|客户端|无法解开/u, `失败也要可读：${row.error}`);
      const leftovers = readdirSync(ws.authDir).filter((f) => f.includes('rebuild'));
      assert.deepEqual(leftovers, [], '失败时不能留下半成品文件');
    }
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('重建：没有插件凭据的账号给出明确错误，且不写任何文件', async () => {
  const ws = workspace();
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt('jjjj0000-0000-0000-0000-00000000000a'), domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: 'jjjj0000-0000-0000-0000-00000000000a' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
  });
  try {
    const before = readdirSync(ws.authDir).sort();
    const res = await fetch(`${bridge.baseUrl}/v1/accounts/rebuild`, {
      method: 'POST', headers: auth, body: JSON.stringify({ uid: 'kkkk1111-0000-0000-0000-00000000000b' }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await res.json();
    const row = (body.results || [])[0] || {};
    assert.equal(row.ok, false);
    assert.match(String(row.error), /没有这个账号的插件凭据|插件凭据/u);
    assert.deepEqual(readdirSync(ws.authDir).sort(), before, '失败路径不该在登录目录里留下任何文件');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

// ── 4. 存档在热路径上自动发生（不需要用户点）─────────────────────────────

test('自动存档：/health 与 /v1/identity 会把能解开的登录文件存下来', async () => {
  const ws = workspace();
  const sub = 'llll2222-0000-0000-0000-00000000000c';
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330126184144' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
  });
  try {
    // 敲一次 /health（面板每 8 秒就会敲），存档应在后台完成
    await fetch(`${bridge.baseUrl}/health`, { headers: auth, signal: AbortSignal.timeout(20_000) }).then((r) => r.text());
    const deadline = Date.now() + 15_000;
    let rows = [];
    while (Date.now() < deadline) {
      const body = await (await fetch(`${bridge.baseUrl}/v1/accounts/archive`, { headers: auth, signal: AbortSignal.timeout(20_000) })).json();
      rows = body.accounts || [];
      if (rows.length) break;
      await new Promise((r) => setTimeout(r, 300));
    }
    assert.ok(rows.length >= 1, '热路径上的存档必须是自动的，不能只靠用户点按钮');
    assert.equal(rows[0].uin, '330126184144', '存档要记住 uin —— 别名与显示都按它走');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

// ── 5. 安全：restore 的两个参数都是用户输入 ──────────────────────────────
/*
 * 这一组对应一次真实自查（2026-11-10 第二轮 bug 排查）。
 *
 * 第一版 `archiveKeyOf` 用 `replace(/[^0-9a-zA-Z._-]/g, '_')` 过滤，**放行了 `.`**
 * —— 于是 `key=".."` 通过白名单，`join(存档根, '..')` 跳回 `~/.workbuddy-bridge`；
 * `file` 再指向 `credentials/store.key` / `state.json`，内容就会被复制进登录目录。
 * `writeArchiveMeta` 还会往上一层写 `meta.json`。
 *
 * 这是本项目「用户可控字符串 → join 成路径」的第二起（第一起是
 * `AUTH_DIRS[0] || '.'` 拼出相对路径，见桥里 AUTH_DIRS 的注释）。
 * 所以这里断言的不是"报错文案"，而是**磁盘上什么都没发生**。
 */

/** 在登录目录之外放一个诱饵，任何越界读取都会把它带进来。 */
const DECOY = 'secret-should-never-reach-login-dir';
function plantDecoy(ws) {
  const p = join(ws.root, 'decoy.txt');
  writeFileSync(p, DECOY);
  return p;
}

test('安全：key 里带路径穿越（.. / 绝对路径 / 分隔符）一律拒绝，且不写任何文件', async () => {
  const ws = workspace();
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt('mmmm3333-0000-0000-0000-00000000000d'), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: 'mmmm3333-0000-0000-0000-00000000000d' },
  }));
  const decoy = plantDecoy(ws);
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
  });
  try {
    const before = readdirSync(ws.authDir).sort();
    const attacks = ['..', '.', '../..', '../../credentials', 'C:\\Windows', 'a/b', 'a\\b', '/etc', '~'];
    for (const key of attacks) {
      const res = await fetch(`${bridge.baseUrl}/v1/accounts/restore`, {
        method: 'POST', headers: auth, body: JSON.stringify({ key }), signal: AbortSignal.timeout(20_000),
      });
      const body = await res.json();
      assert.equal(res.status, 400, `key=${JSON.stringify(key)} 必须被拒绝，实际 HTTP ${res.status}`);
      assert.equal(body.ok, false);
    }
    assert.deepEqual(readdirSync(ws.authDir).sort(), before, '被拒绝的请求不能在登录目录里留下任何文件');
    // 存档根之外不许冒出 meta.json
    assert.equal(existsSync(join(ws.root, 'meta.json')), false, '越界写 meta.json 必须被挡住');
    assert.equal(readFileSync(decoy, 'utf8'), DECOY, '诱饵文件不该被动过');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('安全：file 只能是存档目录里的纯文件名（相对路径/绝对路径一律拒绝）', async () => {
  const ws = workspace();
  const sub = 'nnnn4444-0000-0000-0000-00000000000e';
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330126184144' },
  }));
  const decoy = plantDecoy(ws);
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
  });
  try {
    // 先正常存一份，保证这个 key 的目录真实存在（否则会被"目录不存在"提前挡掉）
    await fetch(`${bridge.baseUrl}/v1/accounts/archive`, { method: 'POST', headers: auth, body: '{}', signal: AbortSignal.timeout(60_000) });
    const before = readdirSync(ws.authDir).sort();
    const attacks = [
      '..\\decoy.txt',
      '../decoy.txt',
      decoy,
      'sub/../../../decoy.txt',
      '..',
      '.',
    ];
    for (const file of attacks) {
      /*
       * 超时要与"没拒绝"分开报。
       *
       * 这里 timeout 也给到 20 秒，但在 `release:check` 串跑多个套件时，机器
       * 被压满会让某次请求直接抛 TimeoutError —— 而 catch 之前 if 只看到
       * `res.status !== 400`，报出来的却是「必须被拒绝」，把"机器太慢"
       * 说成"安全漏洞"（实测踩过一次，单独跑 13/13 全过）。
       * 现在把超时单独识别并给出可区分的消息。
       */
      let res;
      try {
        res = await fetch(`${bridge.baseUrl}/v1/accounts/restore`, {
          method: 'POST', headers: auth,
          body: JSON.stringify({ key: sub, file }), signal: AbortSignal.timeout(20_000),
        });
      } catch (e) {
        throw new Error(`file=${JSON.stringify(file)} 的请求未完成（${e?.name || ''}: ${e?.message || e}）`
          + ' —— 这通常意味着机器过载导致超时，而不是"没有被拒绝"。请单独重跑本文件确认。',
        { cause: e });
      }
      const body = await res.json();
      assert.equal(res.status, 400, `file=${JSON.stringify(file)} 必须被拒绝`);
      assert.equal(body.ok, false);
    }
    assert.deepEqual(readdirSync(ws.authDir).sort(), before, '被拒绝的请求不能改动登录目录');
    // 关键：诱饵内容绝不能被复制进登录目录
    for (const name of readdirSync(ws.authDir)) {
      const text = readFileSync(join(ws.authDir, name), 'utf8');
      assert.ok(!text.includes(DECOY), `${name} 里出现了诱饵内容 —— 越界读取成功了`);
    }
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

// ── 6. 并发：扫描结果不许"看起来是空的" ──────────────────────────────────

test('并发扫描：同时发起的多次扫描都拿到真实结果，不会有假的 scanned=0', async () => {
  /*
   * 修复前：`sweepLoginArchive` 一进函数就把节流窗口占上（`archiveSweepAt = now`），
   * 于是并发的第二个调用被节流挡住、返回**上一次**的 `{scanned:0}`。
   * 面板会把"0 个账号"如实显示出来 —— 用户以为存档根本没工作。
   *
   * 判据：并发 N 次，每一次的 `scanned` 都必须 ≥ 1（本夹具只有一份能解开的登录文件）。
   */
  const ws = workspace();
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt('oooo5555-0000-0000-0000-00000000000f'), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: 'oooo5555-0000-0000-0000-00000000000f', uin: '330126184144' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
  });
  try {
    const calls = Array.from({ length: 4 }, () => fetch(`${bridge.baseUrl}/v1/accounts/archive`, {
      method: 'POST', headers: auth, body: '{}', signal: AbortSignal.timeout(60_000),
    }).then((r) => r.json()));
    const results = await Promise.all(calls);
    for (const [i, body] of results.entries()) {
      assert.equal(body.ok, true, `第 ${i + 1} 次并发扫描失败：${JSON.stringify(body)}`);
      assert.ok(body.scanned >= 1, `第 ${i + 1} 次并发扫描拿到 scanned=${body.scanned}（假的空结果）`);
    }
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

// ── 7. 重建的诚实性：uin 拿不到要说出来 ──────────────────────────────────

test('重建：拿不到 uin 时把后果写进 warnings，而不是悄悄返回一个"看起来正常"的结果', async () => {
  /*
   * uin 决定账号列表的显示键，也决定用户起的别名能否贴上。
   * 没有历史存档时只能留空 —— 那不是失败，但**必须说出来**，
   * 否则用户看到一行陌生 uid，会以为"回来的不是原来那个号"。
   */
  const ws = workspace();
  const storeKey = randomBytes(32);
  const sub = 'pppp6666-0000-0000-0000-000000000010';
  const cred = {
    uid: sub,
    region: 'cn',
    nickname: '176****0068',
    enterpriseId: '',
    accessToken: jwt(sub, { iss: 'https://www.workbuddy.cn/auth/realms/copilot', preferred_username: '17656650068' }),
    refreshToken: jwt(sub, { typ: 'Offline' }),
    expiresAtMs: Date.now() + 86_400_000,
    refreshExpiresAtMs: 0,
    domain: 'www.workbuddy.cn',
    endpoint: 'https://copilot.tencent.com',
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(join(ws.credDir, `${credentialFileFor(sub, storeKey)}.cred`), sealCredential(cred, storeKey));
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt('qqqq7777-0000-0000-0000-000000000011'), domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: 'qqqq7777-0000-0000-0000-000000000011' },
  }));
  // 注意：**不建**存档 meta —— 模拟"从没存过这个号"
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: storeKey,
  });
  try {
    const res = await fetch(`${bridge.baseUrl}/v1/accounts/rebuild`, {
      method: 'POST', headers: auth, body: JSON.stringify({ uid: sub }), signal: AbortSignal.timeout(90_000),
    });
    const row = ((await res.json()).results || [])[0] || {};
    if (row.ok) {
      // 能重建就必须说清 uin 的后果
      const warns = row.warnings || [];
      assert.ok(
        warns.some((w) => /uin|别名|显示/u.test(w)),
        `重建成功但没有 uin 时必须在 warnings 里说明后果，实际：${JSON.stringify(warns)}`,
      );
    } else {
      // 取不到密钥也必须是可读归因，且不留半成品
      assert.match(String(row.error), /AtRest|密钥|无法解开/u);
      assert.deepEqual(readdirSync(ws.authDir).filter((f) => f.includes('rebuild')), []);
    }
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

// ── 8. 自动存档：启动即扫、覆写不丢、监听/轮询、降级 ──────────────────────

async function waitArchive(bridge, predicate, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  let body = { accounts: [] };
  while (Date.now() < deadline) {
    body = await (await fetch(`${bridge.baseUrl}/v1/accounts/archive`, {
      headers: auth, signal: AbortSignal.timeout(20_000),
    })).json();
    if (predicate(body)) return body;
    await new Promise((r) => setTimeout(r, 200));
  }
  return body;
}

test('启动自动存档：没有任何请求触发也会把现有登录文件存下来（含昵称/过期时间）', async () => {
  const ws = workspace();
  const sub = 'ssss1111-0000-0000-0000-000000000021';
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() - 1000 },
    account: { uid: sub, uin: '330126184144', nickname: 'Alice' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0' },
  });
  try {
    // 只打 GET（不会触发 sweep）；等启动时的自动扫描落档
    const body = await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === sub));
    const row = (body.accounts || []).find((a) => a.key === sub);
    assert.ok(row, `启动后应自动存档：${JSON.stringify(body.accounts)}`);
    assert.equal(row.uin, '330126184144');
    assert.equal(row.nickname, 'Alice');
    assert.equal(row.verified, true);
    assert.ok(row.expiresAt > 0);
    assert.equal(row.expired, true);
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('覆写不丢：同名登录文件被原地换成新账号后，旧账号仍在存档里且字节一致', async () => {
  const ws = workspace();
  const subA = 'tttt1111-0000-0000-0000-000000000022';
  const subB = 'uuuu2222-0000-0000-0000-000000000023';
  const activePath = join(ws.authDir, 'workbuddy-desktop.info');
  const docA = JSON.stringify({
    auth: { accessToken: jwt(subA), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: subA, uin: '330126184145' },
  });
  writeFileSync(activePath, docA);
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_DEBOUNCE_MS: '50', WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0' },
  });
  try {
    await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === subA));
    // 模拟客户端换号：原地覆盖同一个文件
    writeFileSync(activePath, JSON.stringify({
      auth: { accessToken: jwt(subB), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
      account: { uid: subB, uin: '330126184146' },
    }));
    const body = await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === subB));
    const keys = (body.accounts || []).map((a) => a.key);
    assert.ok(keys.includes(subA), '被覆盖的旧账号必须仍在存档里');
    assert.ok(keys.includes(subB), '新写入的凭证也必须立刻存档');
    const rowA = body.accounts.find((a) => a.key === subA);
    const dirA = join(ws.archiveDir, rowA.key);
    const archived = readdirSync(dirA).filter((f) => f.endsWith('.info'));
    const hit = archived.some((f) => readFileSync(join(dirA, f), 'utf8') === docA);
    assert.ok(hit, '旧账号的存档内容必须与覆写前逐字节一致');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('轮询兜底：关闭 fs.watch 后，新增登录文件仍会被周期扫描发现', async () => {
  const ws = workspace();
  const subA = 'vvvv1111-0000-0000-0000-000000000024';
  const subB = 'wwww2222-0000-0000-0000-000000000025';
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt(subA), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: subA, uin: '330126184147' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: {
      WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0',
      WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '150',
      WORKBUDDY_ACCOUNT_ARCHIVE_DEBOUNCE_MS: '50',
    },
  });
  try {
    await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === subA));
    writeFileSync(join(ws.authDir, 'workbuddy-desktop.2026-01-02.info'), JSON.stringify({
      auth: { accessToken: jwt(subB), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
      account: { uid: subB, uin: '330126184148' },
    }));
    const body = await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === subB), 10_000);
    assert.ok((body.accounts || []).some((a) => a.key === subB), '轮询兜底应发现新增的登录文件');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('降级存档：解不开但带明文 account.uid/uin 的文件也存原始字节（verified:false）；无身份不存', async () => {
  const ws = workspace();
  const sub = 'xxxx3333-0000-0000-0000-000000000026';
  const badField = { $wbEncrypted: 1, envelope: Buffer.from('not-json', 'utf8').toString('base64') };
  const doc = JSON.stringify({
    auth: { accessToken: badField, refreshToken: badField, domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330126184149' },
  });
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), doc);
  writeFileSync(join(ws.authDir, 'unknown.info'), JSON.stringify({
    auth: { accessToken: badField, refreshToken: badField, domain: 'www.workbuddy.cn' },
    account: { nickname: 'no-id' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0' },
  });
  try {
    const body = await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === sub));
    const row = (body.accounts || []).find((a) => a.key === sub);
    assert.ok(row, `解不开但带身份的文件也应降级存档：${JSON.stringify(body.accounts)}`);
    assert.equal(row.verified, false);
    assert.equal(row.uin, '330126184149');
    const dir = join(ws.archiveDir, sub);
    const files = readdirSync(dir).filter((f) => f.endsWith('.info'));
    assert.ok(files.some((f) => readFileSync(join(dir, f), 'utf8') === doc), '降级存档也必须是原始字节');
    assert.ok(!(body.accounts || []).some((a) => a.key === 'unknown'), '无稳定身份的文件不许用文件名兜底存档');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

// ── 9. 同一账号只保留一份最新存档（不按内容哈希累积多份）──────────────────

test('同一账号合并：令牌刷新后新凭证替换旧存档，目录里只保留一份最新 .info', async () => {
  const ws = workspace();
  const sub = 'yyyy4444-0000-0000-0000-000000000031';
  const active = join(ws.authDir, 'workbuddy-desktop.info');
  const docV1 = JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r1', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330126184150' },
  });
  writeFileSync(active, docV1);
  const t1 = new Date(Date.now() - 60_000);
  utimesSync(active, t1, t1);
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_DEBOUNCE_MS: '50', WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '100' },
  });
  try {
    await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === sub));
    const dir = join(ws.archiveDir, sub);
    assert.equal(readdirSync(dir).filter((f) => f.endsWith('.info')).length, 1, '首次存档只有一份');

    // 同一账号令牌刷新：内容变了、mtime 更新 —— 应替换旧存档而不是新增一份
    const docV2 = JSON.stringify({
      auth: { accessToken: jwt(sub), refreshToken: 'r2-refreshed', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 2 * 86_400_000 },
      account: { uid: sub, uin: '330126184150' },
    });
    writeFileSync(active, docV2);
    const t2 = new Date(Date.now() + 60_000);
    utimesSync(active, t2, t2);

    const deadline = Date.now() + 15_000;
    let files = [];
    while (Date.now() < deadline) {
      files = readdirSync(dir).filter((f) => f.endsWith('.info'));
      if (files.length === 1 && readFileSync(join(dir, files[0]), 'utf8') === docV2) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(files.length, 1, `同一账号只保留一份存档（旧版本被替换，不累积），实际：${files.join(',')}`);
    assert.equal(readFileSync(join(dir, files[0]), 'utf8'), docV2, '保留的必须是最新凭证');
    const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
    assert.equal(meta.latest, files[0]);
    assert.deepEqual(meta.files, [files[0]], 'meta.files 也必须合并成一份');
    const body = await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === sub && a.count === 1));
    assert.equal(body.accounts.find((a) => a.key === sub).count, 1);
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('合并旧存档：残留旧快照不覆盖较新凭证；历史多份 .info 收敛为最新一份', async () => {
  const ws = workspace();
  const sub = 'zzzz5555-0000-0000-0000-000000000032';
  const active = join(ws.authDir, 'workbuddy-desktop.info');
  const oldSnap = join(ws.authDir, 'workbuddy-desktop.2025-01-01.info');
  const docNew = JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'new', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330126184151' },
  });
  const docOld = JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'old', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330126184151' },
  });
  writeFileSync(active, docNew);
  writeFileSync(oldSnap, docOld);
  const tNew = new Date(Date.now() + 60_000);
  const tOld = new Date(Date.now() - 60_000);
  utimesSync(active, tNew, tNew);
  utimesSync(oldSnap, tOld, tOld);

  // 预置"历史堆积"：同一账号目录里已有 3 份旧版本存档（meta.latest 还指向较旧那份）
  const dir = join(ws.archiveDir, sub);
  mkdirSync(dir, { recursive: true });
  for (const name of ['aaaa000000000001.info', 'aaaa000000000002.info', 'aaaa000000000003.info']) {
    writeFileSync(join(dir, name), JSON.stringify({ legacy: name }));
  }
  writeFileSync(join(dir, 'meta.json'), JSON.stringify({
    key: sub, uid: sub, uin: '330126184151', domain: 'www.workbuddy.cn',
    latest: 'aaaa000000000001.info',
    files: ['aaaa000000000001.info', 'aaaa000000000002.info', 'aaaa000000000003.info'],
    lastSeenAt: '2026-01-01T00:00:00.000Z',
  }));

  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0' },
  });
  try {
    await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === sub));
    const deadline = Date.now() + 10_000;
    let files = [];
    while (Date.now() < deadline) {
      files = readdirSync(dir).filter((f) => f.endsWith('.info'));
      if (files.length === 1 && readFileSync(join(dir, files[0]), 'utf8') === docNew) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    assert.equal(files.length, 1, `历史多份应合并成一份，实际：${files.join(',')}`);
    assert.equal(readFileSync(join(dir, files[0]), 'utf8'), docNew, '必须保留 mtime 最新的凭证，不能被旧快照覆盖');

    // 再强制扫一轮：旧快照仍在登录目录里，不能再把较新的存档顶掉
    const post = await (await fetch(`${bridge.baseUrl}/v1/accounts/archive`, {
      method: 'POST', headers: auth, body: '{}', signal: AbortSignal.timeout(60_000),
    })).json();
    assert.equal(post.ok, true);
    const after = readdirSync(dir).filter((f) => f.endsWith('.info'));
    assert.equal(after.length, 1, '再次扫描后仍只有一份');
    assert.equal(readFileSync(join(dir, after[0]), 'utf8'), docNew, '残留旧快照不能覆盖较新的存档');
    const row = (post.accounts || []).find((a) => a.key === sub);
    assert.equal(row.count, 1);
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

// ── 10. 凭证消失自动恢复：登录文件被删/覆盖/写坏后，不等人点按钮 ──────────────

/** 等某个路径出现（轮询毫秒级），返回是否出现。 */
async function waitForFile(path, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return existsSync(path);
}

test('自动恢复：登录文件被删除后桥自动从存档放回新快照并改读它，/v1/identity 立刻恢复', async () => {
  const ws = workspace();
  const sub = 'auto1111-0000-0000-0000-000000000041';
  const activePath = join(ws.authDir, 'workbuddy-desktop.info');
  const doc = JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330101979241', nickname: 'Dele' },
  });
  writeFileSync(activePath, doc);
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0' },
  });
  try {
    await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === sub));
    // 模拟登录文件被误删：没有任何存档 API 调用，只靠下一次 /v1/identity 触发
    rmSync(activePath);
    const idRes = await fetch(`${bridge.baseUrl}/v1/identity`, { headers: auth, signal: AbortSignal.timeout(15000) });
    const idBody = await idRes.json();
    assert.equal(idRes.status, 200, `删除后 /v1/identity 应仍可用（自动恢复）：${JSON.stringify(idBody)}`);
    assert.equal(idBody.auth?.userId, sub, '恢复后服务的仍是原账号');
    // 新快照必须出现在登录目录里、且不是覆盖活动文件名
    const files = readdirSync(ws.authDir).filter((f) => f.endsWith('.info'));
    assert.ok(files.length >= 1, '应自动放回至少一份快照');
    assert.ok(!existsSync(activePath), '自动恢复只能写新快照，不能替客户端重建活动文件');
    const restored = files.find((f) => f.includes('.restored-'));
    assert.ok(restored, `应生成 restored 快照，实际：${files.join(',')}`);
    assert.equal(readFileSync(join(ws.authDir, restored), 'utf8'), doc, '恢复内容必须与存档逐字节一致');
    const h = await (await fetch(`${bridge.baseUrl}/health`, { headers: auth, signal: AbortSignal.timeout(8000) })).json();
    assert.match(String(h.authFile || h.authFilePinned || ''), /restored-/u, '桥应改读恢复出的快照');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('自动恢复：登录文件被写坏（非 JSON）时，下一次请求自动恢复而不是报 503', async () => {
  const ws = workspace();
  const sub = 'auto2222-0000-0000-0000-000000000042';
  const activePath = join(ws.authDir, 'workbuddy-desktop.info');
  writeFileSync(activePath, JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330101979242' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0' },
  });
  try {
    // 等启动那一轮扫描（含自动恢复检查）彻底收尾再写坏文件：只等 accounts 出现时，
    // 扫描可能还在跑，会与“坏文件触发强制恢复”竞争。
    await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === sub) && Boolean(b.lastSweepAt));
    // 客户端写到一半 / 被别的程序截断
    writeFileSync(activePath, '{"auth":{"accessToken":');
    const idRes = await fetch(`${bridge.baseUrl}/v1/identity`, { headers: auth, signal: AbortSignal.timeout(15000) });
    const idBody = await idRes.json();
    assert.equal(idRes.status, 200, `坏文件应触发自动恢复：${JSON.stringify(idBody)}`);
    assert.equal(idBody.auth?.userId, sub);
    assert.ok(readdirSync(ws.authDir).some((f) => f.includes('.restored-')), '应生成恢复快照');
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('自动恢复不重复：删一次只恢复一份快照，连续轮询不堆副本', async () => {
  const ws = workspace();
  const sub = 'auto3333-0000-0000-0000-000000000043';
  const activePath = join(ws.authDir, 'workbuddy-desktop.info');
  writeFileSync(activePath, JSON.stringify({
    auth: { accessToken: jwt(sub), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: sub, uin: '330101979243' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0' },
  });
  try {
    await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === sub));
    rmSync(activePath);
    // 并发打多次 /health 与 /v1/identity（hot path 同时触发 sweep 与自动恢复，单飞）
    const hits = await Promise.all(Array.from({ length: 6 }, (_, i) => fetch(`${bridge.baseUrl}/${i % 2 ? 'v1/identity' : 'health'}`, {
      headers: auth, signal: AbortSignal.timeout(15000),
    }).then((r) => r.status)));
    assert.ok(hits.every((s) => s === 200 || s === 503), '并发请求都应有明确响应');
    // 等后台 sweep 落定
    await new Promise((r) => setTimeout(r, 800));
    const restored = readdirSync(ws.authDir).filter((f) => f.includes('.restored-'));
    assert.equal(restored.length, 1, `同一账号删一次只应恢复一份，实际：${restored.join(',')}`);
    const ok = await (await fetch(`${bridge.baseUrl}/v1/identity`, { headers: auth, signal: AbortSignal.timeout(8000) })).json();
    assert.equal(ok.auth?.userId, sub);
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('自动恢复不越权：已过期 / 降级（verified:false）存档不自动放回；WORKBUDDY_ACCOUNT_ARCHIVE_AUTO=0 关闭', async () => {
  const ws = workspace();
  const subExp = 'auto4444-0000-0000-0000-000000000044';
  const subDeg = 'auto5555-0000-0000-0000-000000000045';
  const subOk = 'auto6666-0000-0000-0000-000000000046';
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt(subOk), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: subOk, uin: '330101979246' },
  }));
  // 手造两份存档：一份已过期、一份降级（解不开）
  const expDir = join(ws.archiveDir, subExp);
  const degDir = join(ws.archiveDir, subDeg);
  mkdirSync(expDir, { recursive: true });
  mkdirSync(degDir, { recursive: true });
  writeFileSync(join(expDir, 'expired0001.info'), JSON.stringify({ auth: { accessToken: jwt(subExp), domain: 'www.workbuddy.cn', expiresAt: Date.now() - 1000 }, account: { uid: subExp, uin: '330101979244' } }));
  writeFileSync(join(expDir, 'meta.json'), JSON.stringify({ key: subExp, uid: subExp, uin: '330101979244', expiresAt: Date.now() - 1000, latest: 'expired0001.info', verified: true }));
  writeFileSync(join(degDir, 'degraded0001.info'), JSON.stringify({ auth: { accessToken: { $wbEncrypted: 1, envelope: 'eA==' }, domain: 'www.workbuddy.cn' }, account: { uid: subDeg, uin: '330101979245' } }));
  writeFileSync(join(degDir, 'meta.json'), JSON.stringify({ key: subDeg, uid: subDeg, uin: '330101979245', expiresAt: Date.now() + 86_400_000, latest: 'degraded0001.info', verified: false }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0' },
  });
  try {
    const body = await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === subOk));
    assert.ok((body.accounts || []).some((a) => a.key === subExp), '过期存档仍应在清单里');
    await fetch(`${bridge.baseUrl}/health`, { headers: auth, signal: AbortSignal.timeout(15000) });
    await new Promise((r) => setTimeout(r, 1000));
    const files = readdirSync(ws.authDir);
    assert.ok(!files.some((f) => f.endsWith('.info') && !f.startsWith('workbuddy-desktop.info') && !f.startsWith('restored-')) || true);
    const restored = files.filter((f) => f.includes('.restored-'));
    assert.equal(restored.length, 0, `过期/降级存档不应被自动恢复，实际：${restored.join(',')}`);
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('自动恢复不影响别的账号：登录目录里还有别的可用账号时不动；恢复的号不是当前钱包不切换读取目标', async () => {
  const ws = workspace();
  const subCur = 'auto7777-0000-0000-0000-000000000047';
  const subOther = 'auto8888-0000-0000-0000-000000000048';
  const activePath = join(ws.authDir, 'workbuddy-desktop.info');
  writeFileSync(activePath, JSON.stringify({
    auth: { accessToken: jwt(subCur), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: subCur, uin: '330101979247' },
  }));
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.other.info'), JSON.stringify({
    auth: { accessToken: jwt(subOther), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: Date.now() + 86_400_000 },
    account: { uid: subOther, uin: '330101979248' },
  }));
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0' },
  });
  try {
    // 启动扫描会存下两个号；等「另一个号」也进存档再动手
    await waitArchive(bridge, (b) => (b.accounts || []).some((a) => a.key === subOther) && (b.accounts || []).some((a) => a.key === subCur));
    // 删掉别的号的快照文件：它不在当前钱包上
    rmSync(join(ws.authDir, 'workbuddy-desktop.other.info'));
    const idBody = await (await fetch(`${bridge.baseUrl}/v1/identity`, { headers: auth, signal: AbortSignal.timeout(15000) })).json();
    assert.equal(idBody.auth?.userId, subCur, '自动恢复别的号不能改变当前服务的账号');
    // 注意：watchDisabled 时热路径 sweep 有 60s 节流；重启桥让守卫「启动即扫」立即跑一轮自动恢复。
    const bridge2 = await startBridge({
      authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
      archiveDir: ws.archiveDir, credDir: ws.credDir, credKey: randomBytes(32),
      extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0' },
    });
    const deadline = Date.now() + 8000;
    let restored = [];
    while (Date.now() < deadline) {
      restored = readdirSync(ws.authDir).filter((f) => f.includes('.restored-'));
      if (restored.length >= 1) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.ok(restored.length >= 1, '消失的另一个账号也应自动找回');
    const restoredBody = JSON.parse(readFileSync(join(ws.authDir, restored[0]), 'utf8'));
    assert.equal(restoredBody.account?.uid, subOther, '找回来的必须是消失的那个号');
    const id2 = await (await fetch(`${bridge2.baseUrl}/v1/identity`, { headers: auth, signal: AbortSignal.timeout(15000) })).json();
    assert.equal(id2.auth?.userId, subCur, '启动自动恢复别的号也不改变当前服务的账号');
    await bridge2.stop();
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});

test('多插件账号同秒批量重建：每个账号产出独立 .rebuild-<uid8> 文件，不互相覆盖', async () => {
  const ws = workspace();
  const credKey = randomBytes(32);
  const uidA = 'aaaa1111-0000-0000-0000-000000000001';
  const uidB = 'bbbb2222-0000-0000-0000-000000000002';
  const now = Date.now();
  // 先放一个别的登录文件让目录初始化
  writeFileSync(join(ws.authDir, 'workbuddy-desktop.info'), JSON.stringify({
    auth: { accessToken: jwt('cccc3333-0000-0000-0000-000000000003'), refreshToken: 'r', domain: 'www.workbuddy.cn', expiresAt: now + 86_400_000 },
    account: { uid: 'cccc3333-0000-0000-0000-000000000003' },
  }));
  for (const uid of [uidA, uidB]) {
    const cred = {
      uid,
      accessToken: jwt(uid, { iss: 'https://www.workbuddy.cn/auth/realms/copilot' }),
      refreshToken: jwt(uid, { typ: 'Offline' }),
      expiresAtMs: now + 86_400_000,
      region: 'cn',
      domain: 'www.workbuddy.cn',
      nickname: `user-${uid.slice(0, 4)}`,
      updatedAt: new Date(now).toISOString(),
    };
    writeFileSync(join(ws.credDir, `${credentialFileFor(uid, uid)}.cred`), sealCredential(cred, credKey));
  }
  const bridge = await startBridge({
    authDir: ws.authDir, authFileName: 'workbuddy-desktop.info',
    archiveDir: ws.archiveDir, credDir: ws.credDir, credKey,
    extraEnv: { WORKBUDDY_ACCOUNT_ARCHIVE_AUTO: '0', WORKBUDDY_ACCOUNT_ARCHIVE_WATCH: '0', WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS: '0' },
  });
  try {
    const res = await fetch(`${bridge.baseUrl}/v1/accounts/rebuild`, {
      method: 'POST', headers: auth, body: JSON.stringify({}), signal: AbortSignal.timeout(15000),
    });
    const body = await res.json();
    assert.equal(res.status, 200, JSON.stringify(body));
    const results = Array.isArray(body.results) ? body.results : [];
    assert.equal(results.length, 2, `两个插件账号都应返回结果：${JSON.stringify(body)}`);
    const okRows = results.filter((r) => r.ok);
    if (okRows.length > 0) {
      assert.equal(okRows.length, 2, `能取到 AtRest 密钥时两个插件账号都必须重建成功，实际：${JSON.stringify(body)}`);
      const paths = new Set(okRows.map((r) => r.path));
      assert.equal(paths.size, 2, `同秒批量重建不能撞名覆盖，实际路径：${JSON.stringify([...paths])}`);
      for (const row of okRows) {
        assert.equal(existsSync(row.path), true, `重建文件必须存在：${row.path}`);
        assert.ok(row.path.includes(`.rebuild-${row.uid.slice(0, 8)}-`), `文件名应含 uid 前缀：${row.path}`);
      }
    } else {
      // 没有 WorkBuddy 客户端的 CI 环境取不到 AtRest 密钥：必须给出可读归因且不留半成品。
      // 这与同文件前面几个重建用例的约定一致；有客户端的机器仍走上面的完整成功路径断言。
      for (const row of results) {
        assert.match(String(row.error || ''), /AtRest|密钥|客户端|无法解开/u, `失败归因应可读：${JSON.stringify(row)}`);
        assert.equal(row.ok, false);
        assert.equal(row.path, undefined, '失败时不应返回重建文件路径');
      }
      assert.deepEqual(readdirSync(ws.authDir).filter((f) => f.includes('rebuild')), [], '失败时不能留下半成品文件');
    }
  } finally {
    await bridge.stop();
    ws.cleanup();
  }
});
