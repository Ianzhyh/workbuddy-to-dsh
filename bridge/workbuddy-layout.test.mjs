/**
 * Issue #36 回归：WorkBuddy 5.12.3 的新安装布局。
 *
 * ## 缺陷
 *
 * 5.12.3 把真正的 Electron 主程序挪到 `versions\<版本>\WorkBuddy-app.exe`，
 * 外层 `WorkBuddy.exe` 变成 launcher。旧探测只找外层同名 exe →
 * 对它执行 `loggerGet()` 得到的是 `activation-log launch …` 而不是 JSON →
 * `unparsable payload` → 取不到 atRestSecretKey → 登录凭据解不开、无可用模型。
 *
 * ## 钉什么
 *
 * 1. 新布局（`versions\5.12.3\WorkBuddy-app.exe`）必须出现在候选列表里；
 * 2. 多版本目录按**数字段降序**（5.12.10 在 5.12.9 前面，字典序会反）；
 * 3. 旧布局（外层 `WorkBuddy.exe`）仍然保留 —— 不能为了修新的把旧的弄坏；
 * 4. `lib/` 与 `bridge/` 两份候选列表**都要有**（桥不 import lib，是双份实现）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/* 动态导入，确保拿到的是改后的源码 */
const lib = await import('file://' + join(ROOT, 'lib', 'find-workbuddy.mjs').replace(/\\/g, '/') + '?t=' + Date.now());

/** 搭一个假的 WorkBuddy 安装目录。 */
function makeInstall({ versionDirs = [], legacyExe = true } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'wb-layout-'));
  if (legacyExe) writeFileSync(join(base, 'WorkBuddy.exe'), 'launcher');
  for (const v of versionDirs) {
    const vdir = join(base, 'versions', v);
    mkdirSync(vdir, { recursive: true });
    writeFileSync(join(vdir, 'WorkBuddy-app.exe'), 'electron-app');
  }
  return base;
}

test('新布局：versions\\<ver>\\WorkBuddy-app.exe 必须出现在候选里', () => {
  const root = makeInstall({ versionDirs: ['5.12.3'] });
  try {
    /* 用 LOCALAPPDATA 注入：候选列表按 <LOCALAPPDATA>\Programs\WorkBuddy 拼接 */
    const programs = join(root, 'Programs');
    mkdirSync(programs, { recursive: true });
    const install = join(programs, 'WorkBuddy');
    mkdirSync(join(install, 'versions', '5.12.3'), { recursive: true });
    writeFileSync(join(install, 'versions', '5.12.3', 'WorkBuddy-app.exe'), 'app');
    writeFileSync(join(install, 'WorkBuddy.exe'), 'launcher');

    const cands = lib.staticWorkBuddyExeCandidates({
      platform: 'win32',
      env: { LOCALAPPDATA: root },
      home: root,
    });
    const hit = cands.filter((p) => p.includes('WorkBuddy-app.exe'));
    assert.equal(hit.length, 1, `应有一个 -app.exe 候选，实际：${JSON.stringify(cands.slice(0, 12))}`);
    assert.ok(hit[0].includes(join('versions', '5.12.3')), `路径应含 versions\\5.12.3：${hit[0]}`);
    assert.ok(existsSync(hit[0]), '候选路径应真实存在');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('多版本目录按数字段降序（5.12.10 在 5.12.9 前）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-ver-'));
  try {
    const programs = join(root, 'Programs');
    const install = join(programs, 'WorkBuddy');
    for (const v of ['5.9.1', '5.12.9', '5.12.10', '5.11.0']) {
      mkdirSync(join(install, 'versions', v), { recursive: true });
      writeFileSync(join(install, 'versions', v, 'WorkBuddy-app.exe'), 'app');
    }

    const cands = lib.staticWorkBuddyExeCandidates({
      platform: 'win32',
      env: { LOCALAPPDATA: root },
      home: root,
    });
    const apps = cands.filter((p) => p.includes('WorkBuddy-app.exe'));
    const order = apps.map((p) => p.split(/[\\/]/).slice(-2)[0]);
    assert.deepEqual(order, ['5.12.10', '5.12.9', '5.11.0', '5.9.1'],
      `版本应按数字段降序，实际：${JSON.stringify(order)}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('旧布局仍然保留（不能为了修新的把旧的弄坏）', () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-old-'));
  try {
    const programs = join(root, 'Programs');
    const install = join(programs, 'WorkBuddy');
    mkdirSync(install, { recursive: true });
    writeFileSync(join(install, 'WorkBuddy.exe'), 'legacy');

    const cands = lib.staticWorkBuddyExeCandidates({
      platform: 'win32',
      env: { LOCALAPPDATA: root },
      home: root,
    });
    const legacy = cands.filter((p) => p.endsWith(join('WorkBuddy', 'WorkBuddy.exe')));
    assert.ok(legacy.length >= 1, `旧布局候选必须保留，实际：${JSON.stringify(cands.slice(0, 10))}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('lib 与 bridge 两份候选列表都要有 -app.exe 探测（双份实现必须同步）', async () => {
  const { readFileSync } = await import('node:fs');
  const bridgeSrc = readFileSync(join(ROOT, 'bridge', 'workbuddy-bridge.mjs'), 'utf8');
  assert.match(bridgeSrc, /WorkBuddy-app\.exe/,
    'bridge 里的 workBuddyStaticCandidates 也必须探测 -app.exe（桥不 import lib）');
  assert.match(bridgeSrc, /versions/,
    'bridge 侧应识别 versions\\ 目录');
});

test('显式 WORKBUDDY_APP_EXECUTABLE 仍排第一（临时绕过方案不能被破坏）', () => {
  const explicit = 'D:\\Custom\\WorkBuddy-app.exe';
  const cands = lib.staticWorkBuddyExeCandidates({
    platform: 'win32',
    env: { LOCALAPPDATA: 'C:\\x', WORKBUDDY_APP_EXECUTABLE: explicit },
    home: 'C:\\x',
  });
  assert.equal(cands[0], explicit, '用户显式指定的可执行文件必须仍是第一候选');
});

test('WB_EXE_NAME_RE 必须认得 WorkBuddy-app.exe（否则进程信号被过滤掉）', async () => {
  /*
   * 原正则 `/^(?:workbuddy(?:\s*ai)?|codebuddy(?:\s*ai)?)\.exe$/i` 要求以
   * `workbuddy.exe` 结尾，`WorkBuddy-app.exe` **不匹配** —— 于是进程镜像路径
   * 这个最准的信号会被 wbExtractExePaths 直接过滤掉。
   *
   * 这正是 issue #36 报告者看到 `key fetch failed from all 1 candidate(s)` 里
   * 只有 launcher 一个候选的原因之一。
   */
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(join(ROOT, 'bridge', 'workbuddy-bridge.mjs'), 'utf8');
  const m = /const WB_EXE_NAME_RE = (\/.*?\/[a-z]*);/.exec(src);
  assert.ok(m, '应能找到 WB_EXE_NAME_RE');
  const re = new Function(`return ${m[1]}`)();

  for (const name of ['WorkBuddy-app.exe', 'WorkBuddyAI-app.exe', 'CodeBuddy-app.exe']) {
    assert.ok(re.test(name), `WB_EXE_NAME_RE 必须匹配 ${name}`);
  }
  /* 旧布局与产品名仍要匹配，不能被 -app 改动破坏 */
  for (const name of ['WorkBuddy.exe', 'WorkBuddyAI.exe', 'CodeBuddy.exe']) {
    assert.ok(re.test(name), `WB_EXE_NAME_RE 必须仍匹配 ${name}`);
  }
  /* 不相关的 exe 不能被误认 */
  for (const name of ['Uninstall WorkBuddy.exe', 'chrome.exe', 'workbuddy-helper.exe']) {
    assert.ok(!re.test(name), `WB_EXE_NAME_RE 不应匹配 ${name}`);
  }
});

test('注册表 DisplayIcon 指向 launcher 时，必须优先解析出 versions\\ 下的 -app.exe', async () => {
  /*
   * 真实场景（issue #36 报告者）：
   *   注册表 DisplayIcon = <安装根>\WorkBuddy.exe   ← launcher，不是主程序
   *   真正能取密钥的     = <安装根>\versions\5.12.3\WorkBuddy-app.exe
   *
   * 只回 launcher 等于没修 —— 拿到它照样 unparsable payload。
   */
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(join(ROOT, 'bridge', 'workbuddy-bridge.mjs'), 'utf8');

  /* 结构断言：wbExtractExePaths 里必须对 exe 所在目录探 versions\ */
  assert.match(
    src,
    /pushVersionedAppCandidates\(dirname\(exe\)/,
    'wbExtractExePaths 必须对注册表给出的 exe 目录探 versions\\ 布局',
  );
  assert.match(
    src,
    /const versioned = \[\];\s*\r?\n\s*pushVersionedAppCandidates/,
    '必须先收集 versions\\ 候选再决定用哪个',
  );
});

test('第一轮全失败后必须再探系统信号（否则 launcher 存在时永远走不到兜底）', async () => {
  /*
   * 这是 issue #36 的**根因之二**：
   *
   *   原逻辑 `if (candidates.length === 0) candidates = await wbProbeSystemSignals()`
   *
   * 5.12.3 布局下外层 launcher **是存在的**，所以 candidates 非空 →
   * 永远不进系统信号分支 → 只剩 `unparsable payload`。
   *
   * 运行中进程的镜像路径恰好就是真正的 `versions\<ver>\WorkBuddy-app.exe`，
   * 是唯一不靠猜路径就能命中的信号，所以第二轮必须无条件补上。
   */
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(join(ROOT, 'bridge', 'workbuddy-bridge.mjs'), 'utf8');

  /* 必须存在"第一轮失败后再探一次"的结构：extra = (await wbProbeSystemSignals()) */
  assert.match(
    src,
    /const\s+extra\s*=\s*\(await\s+wbProbeSystemSignals\(\)\)/,
    '第一轮失败后必须再调一次 wbProbeSystemSignals()，不能只在 candidates 为空时探',
  );

  /* 且必须真的拿 extra 再试一次 */
  assert.match(
    src,
    /await\s+tryCandidates\(extra\)/,
    '探到的额外候选必须真正参与第二轮取密钥尝试',
  );

  /* 旧写法（只在空数组时探）不能再作为唯一入口 */
  const onlyWhenEmpty = /if\s*\(candidates\.length\s*===\s*0\)\s*candidates\s*=\s*\(await\s+wbProbeSystemSignals\(\)\)/;
  const hasExtraRound = /const\s+extra\s*=\s*\(await\s+wbProbeSystemSignals\(\)\)/.test(src);
  assert.ok(
    !onlyWhenEmpty.test(src) || hasExtraRound,
    '不能只有「空数组才探」这一个入口',
  );
});
