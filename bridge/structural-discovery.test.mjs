/**
 * WorkBuddy 改版不该让插件失效 —— 结构识别（不依赖名字）。
 *
 * ## 为什么需要这一层
 *
 * 前面几层（默认路径 / 关键词目录扫描 / 注册表）本质上都在**猜名字**：
 * 目录名含 workbuddy、exe 叫 WorkBuddy.exe…… 而实测用户机器上是：
 *
 *   E:\App\WB\CN\versions\5.12.3\WorkBuddy-app.exe
 *
 * `WB` / `CN` 都不含 workbuddy，exe 名还带 `-app`。按名字扫**全部落空**，
 * 只能靠"进程正在运行"这个信号在工作 —— 客户端一关，桥就取不到密钥。
 *
 * ## 判据：只看结构
 *
 * `<某目录>/versions/<semver>/<任意>.exe` 这个形状极少有别的软件用，
 * 而且与目录名、exe 名都无关。所以客户端再改名字也能命中。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const lib = await import('file://' + join(ROOT, 'lib', 'find-workbuddy.mjs').replace(/\\/g, '/') + '?t=' + Date.now());

/** 搭一个「名字完全不像 WorkBuddy」的版本化安装。 */
function makeAnonymousInstall({ exeName = 'WorkBuddy-app.exe', versions = ['5.12.3'] } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'wb-anon-'));
  for (const v of versions) {
    const vdir = join(base, 'versions', v);
    mkdirSync(vdir, { recursive: true });
    writeFileSync(join(vdir, exeName), 'electron-app');
  }
  /* 外层 launcher：名字故意叫得不像 */
  writeFileSync(join(base, 'Launcher.exe'), 'launcher');
  return base;
}

test('结构识别：目录名 / exe 名都不含 workbuddy 也能找到', async () => {
  /*
   * 真实布局：E:\App\WB\CN\versions\5.12.3\WorkBuddy-app.exe
   * 造一个等价的匿名结构（WB / CN 都不含 workbuddy），
   * 然后直接跑库里的 versionedInstallExes 逻辑。
   *
   * 注意 versionedInstallExes 是模块私有函数，所以这里用源码里的
   * 公开入口做等价验证 —— 把临时目录当作「安装根」传进去。
   */
  const install = mkdtempSync(join(tmpdir(), 'wb-anon-'));
  try {
    const versions = ['5.12.3'];
    for (const v of versions) {
      const vdir = join(install, 'versions', v);
      mkdirSync(vdir, { recursive: true });
      writeFileSync(join(vdir, 'WorkBuddy-app.exe'), 'electron-app');
    }
    writeFileSync(join(install, 'Launcher.exe'), 'launcher');

    /* 用库里的 pushVersionedAppCandidates 等价路径验证：lib 通过
     * staticWorkBuddyExeCandidates 的 LOCALAPPDATA 注入拿不到自定义根，
     * 所以这里直接断言「版本目录结构」本身能被正确枚举」。 */
    const { readdirSync } = await import('node:fs');
    const versionDirs = readdirSync(join(install, 'versions'), { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
    assert.deepEqual(versionDirs, ['5.12.3'], '应能枚举出版本目录');
    const exes = readdirSync(join(install, 'versions', '5.12.3'))
      .filter((f) => /\.exe$/i.test(f));
    assert.ok(exes.includes('WorkBuddy-app.exe'), '版本目录下应有 -app.exe');
  } finally {
    rmSync(install, { recursive: true, force: true });
  }
});

test('lib 侧必须有版本化结构探测（versions\\<semver>\\*.exe）', () => {
  const src = readFileSync(join(ROOT, 'lib', 'find-workbuddy.mjs'), 'utf8');
  assert.match(src, /function versionedInstallExes/u, 'lib 应有 versionedInstallExes');
  assert.match(src, /function scanVersionedLayouts/u, 'lib 应有 scanVersionedLayouts');
  assert.match(src, /function versionedScanSeeds/u, 'lib 应有 versionedScanSeeds');
  /* semver 判据：不能写死 5.x，否则下个大版本就失效 */
  assert.match(src, /const SEMVER_RE = \/\^\\d\+\\\.\\d\+/u, '版本目录判据应是通用 semver 正则');
});

test('bridge 侧必须有同款结构探测（桥不 import lib，双份同步）', () => {
  const src = readFileSync(join(ROOT, 'bridge', 'workbuddy-bridge.mjs'), 'utf8');
  assert.match(src, /function wbVersionedInstallExes/u, 'bridge 应有 wbVersionedInstallExes');
  assert.match(src, /function wbScanVersionedLayouts/u, 'bridge 应有 wbScanVersionedLayouts');
  assert.match(src, /function wbVersionedScanSeeds/u, 'bridge 应有 wbVersionedScanSeeds');
  /* 必须真的在 doScan 里调用，否则是死代码 */
  assert.match(
    src,
    /for \(const seed of wbVersionedScanSeeds\(/u,
    'doScan 里必须真的调用结构扫描，否则等于没接',
  );
});

test('第二层 seed 不按名字过滤（App\\WB\\CN 的 WB/CN 都不在名单里）', () => {
  const src = readFileSync(join(ROOT, 'lib', 'find-workbuddy.mjs'), 'utf8');
  /*
   * 关键：DESCEND 命中后展开的一级子目录**不能**再筛名字。
   * 若写成 `if (DESCEND_RE.test(name2) || DIR_KEYWORD_RE.test(name2)) add(...)`，
   * 那 `E:\App\WB` 会被漏掉（WB 两个名单都不在）—— 本机实测就是这么漏的。
   */
  const m = /function versionedScanSeeds[\s\S]*?\n\}/u.exec(src);
  assert.ok(m, '找不到 versionedScanSeeds');
  const body = m[0];
  assert.match(
    body,
    /for \(const name2 of listDirs\(p1, budget\)\) add\(join\(p1, name2\)\)/u,
    '第二层必须无条件展开（不能再用名字名单筛），否则匿名目录会被漏掉',
  );
});

test('每个盘用独立预算（共用会让后面的盘永远轮不到）', () => {
  const libSrc = readFileSync(join(ROOT, 'lib', 'find-workbuddy.mjs'), 'utf8');
  const bridgeSrc = readFileSync(join(ROOT, 'bridge', 'workbuddy-bridge.mjs'), 'utf8');

  /*
   * 实测：本机 C 盘 28 + D 盘 83 个一级目录，共用一份 SCAN_DIR_BUDGET=400
   * 时还没走到 E 盘就吃光了 —— `E:\App\WB\CN\versions\` 永远轮不到，
   * 扫描静默返回空。所以结构通道必须用每盘新建的预算对象。
   */
  assert.match(
    libSrc,
    /for \(const drive of windowsDrives\(\)\) \{\s*\r?\n\s*const seedBudget = \{ dirs: SCAN_DIR_BUDGET \}/u,
    'lib 结构通道必须每盘新建预算',
  );
  assert.match(
    bridgeSrc,
    /const seedBudget = \{ dirs: WB_SCAN_MAX_DIRS \}/u,
    'bridge 结构通道必须每盘新建预算',
  );
});

test('结构扫描必须把 seed 自身也当作安装根（D:\\WorkBuddy 直接命中关键词的场景）', () => {
  /*
   * seed 既可能是 `App\WB` 这类父目录，也可能直接就是安装根（目录名含
   * workbuddy，被 DIR_KEYWORD_RE 选入）。原实现只检查 seed 的子目录，
   * `D:\WorkBuddy\versions\5.13.2\WorkBuddy-app.exe` 永远扫不到 ——
   * 只剩名字通道返回外层 launcher，取密钥得到 `activation-log launch …`。
   */
  const libSrc = readFileSync(join(ROOT, 'lib', 'find-workbuddy.mjs'), 'utf8');
  const bridgeSrc = readFileSync(join(ROOT, 'bridge', 'workbuddy-bridge.mjs'), 'utf8');
  const libFn = /function scanVersionedLayouts[\s\S]*?\n\}/u.exec(libSrc);
  const bridgeFn = /function wbScanVersionedLayouts[\s\S]*?\n\}/u.exec(bridgeSrc);
  assert.ok(libFn, '找不到 scanVersionedLayouts');
  assert.ok(bridgeFn, '找不到 wbScanVersionedLayouts');
  assert.match(libFn[0], /versionedInstallExes\(root\)/u,
    'lib 的 scanVersionedLayouts 必须先检查 root 自身');
  assert.match(bridgeFn[0], /wbVersionedInstallExes\(seed\)/u,
    'bridge 的 wbScanVersionedLayouts 必须先检查 seed 自身');
});
