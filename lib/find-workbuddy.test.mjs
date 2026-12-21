/**
 * find-workbuddy 的单元测试。
 *
 *   node --test lib/find-workbuddy.test.mjs
 *
 * 全部用例**自包含**：不依赖测试机是否真的装了 WorkBuddy。用到真实文件系统的
 * 用例都在临时目录里构造"假安装现场"；env 注入（WORKBUDDY_APP_EXECUTABLE）
 * 让探测在最优先层就收敛，不触碰真实磁盘与注册表。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  extractExePathsFromSignals,
  extractPosixExePaths,
  findWorkBuddyExe,
  inspectClientInstalls,
  linuxScanWorkBuddyExes,
  macAppDirs,
  macAppExeCandidates,
  parseLinuxDesktopExec,
  staticWorkBuddyExeCandidates,
} from './find-workbuddy.mjs';

const tmp = () => mkdtempSync(join(tmpdir(), 'wb-find-'));
const setEnv = (value) => {
  const prev = process.env.WORKBUDDY_APP_EXECUTABLE;
  if (value === undefined) delete process.env.WORKBUDDY_APP_EXECUTABLE;
  else process.env.WORKBUDDY_APP_EXECUTABLE = value;
  return () => {
    if (prev === undefined) delete process.env.WORKBUDDY_APP_EXECUTABLE;
    else process.env.WORKBUDDY_APP_EXECUTABLE = prev;
  };
};

test('信号提取：进程/图标/协议直认 + 卸载器目录回退 + 无关项忽略', () => {
  const dir = tmp();
  try {
    const exe = join(dir, 'WorkBuddy.exe');
    const uninst = join(dir, 'Uninstall WorkBuddy.exe');
    writeFileSync(exe, '');
    writeFileSync(uninst, '');
    const noDir = join(tmpdir(), 'wb-no-such-dir-xyz');

    const got = extractExePathsFromSignals({
      procs: [exe],
      reg: [
        { icon: `${exe},0` }, // 图标形态：尾部带 ",0"
        { uninst: `"${uninst}" /currentuser` }, // 卸载器：目录回退
        { cmd: `"${exe}" "%1"` }, // 深链协议形态
        { uninst: `"${join(noDir, 'Uninstall.exe')}" /currentuser` }, // 目录不存在 → 忽略
      ],
    });
    assert.deepEqual(got, [exe]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('信号提取：单元素（标量）形态不退化 —— ConvertTo-Json 单元素坑', () => {
  // PowerShell 5.1 会把 ["a"] 序列化成 "a"。单客户端机器上 procs / reg
  // 恰好可能只有一个元素——两个字段都用标量输入验证归一化。
  const dir = tmp();
  try {
    const exe = join(dir, 'WorkBuddyAI.exe');
    writeFileSync(exe, '');
    const got = extractExePathsFromSignals({
      procs: exe, // 字符串而非数组
      reg: { icon: `${exe},0` }, // 对象而非数组
    });
    assert.deepEqual(got, [exe]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('信号提取：空 / 缺字段 / 空数组输入均安全', () => {
  assert.deepEqual(extractExePathsFromSignals(undefined), []);
  assert.deepEqual(extractExePathsFromSignals({}), []);
  assert.deepEqual(extractExePathsFromSignals({ procs: [], reg: [] }), []);
});

test('信号提取：多客户端并存时全部提取（供 keyId 挑选 build）', () => {
  const a = tmp();
  const b = tmp();
  try {
    const intl = join(a, 'WorkBuddy.exe'); // 国际版
    const cn = join(b, 'WorkBuddyAI.exe'); // 国内版
    writeFileSync(intl, '');
    writeFileSync(cn, '');
    const got = extractExePathsFromSignals({ procs: [intl, cn] });
    assert.deepEqual(got, [intl, cn], '两个 build 都要保留，顺序不变');
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('信号提取：认 WorkBuddy-app.exe（5.12.3+ 版本化布局的 Electron 主程序）', () => {
  /*
   * 原 EXE_NAME_RE 只认 `workbuddy.exe` / `workbuddyai.exe` / `codebuddy*.exe`，
   * `versions\5.13.2\WorkBuddy-app.exe` 会被直接过滤掉 —— 于是只剩 launcher
   * 进入候选，取密钥拿到 `activation-log launch …`（issue #36 同款症状）。
   */
  const dir = tmp();
  try {
    const app = join(dir, 'WorkBuddy-app.exe');
    writeFileSync(app, '');
    assert.deepEqual(extractExePathsFromSignals({ procs: [app] }), [app],
      '进程镜像路径为 WorkBuddy-app.exe 时必须保留');
    assert.deepEqual(extractExePathsFromSignals({ procs: [join(dir, 'WorkBuddyAI-app.exe')] }),
      [join(dir, 'WorkBuddyAI-app.exe')], 'WorkBuddyAI-app.exe 也要认');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('信号提取：注册表只给 launcher 时，同目录 versions\\<ver>\\-app.exe 必须排在前面', () => {
  const dir = tmp();
  try {
    const launcher = join(dir, 'WorkBuddy.exe');
    const vdir = join(dir, 'versions', '5.13.2');
    mkdirSync(vdir, { recursive: true });
    writeFileSync(launcher, '');
    const app = join(vdir, 'WorkBuddy-app.exe');
    writeFileSync(app, '');

    const got = extractExePathsFromSignals({ reg: [{ icon: `${launcher},0` }] });
    assert.equal(got[0], app, `versions 下的 -app.exe 必须排第一，实际：${JSON.stringify(got)}`);
    assert.ok(got.includes(launcher), 'launcher 仍保留作退路');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('信号提取：卸载器路径回退时也要探 versions\\ 布局', () => {
  const dir = tmp();
  try {
    const uninst = join(dir, 'Uninstall WorkBuddy.exe');
    const vdir = join(dir, 'versions', '5.13.2');
    mkdirSync(vdir, { recursive: true });
    writeFileSync(uninst, '');
    const app = join(vdir, 'WorkBuddy-app.exe');
    writeFileSync(app, '');
    writeFileSync(join(dir, 'WorkBuddy.exe'), '');

    const got = extractExePathsFromSignals({ reg: [{ uninst: `"${uninst}" /allusers` }] });
    assert.equal(got[0], app, `卸载器同目录的 versions 布局必须被探到，实际：${JSON.stringify(got)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('静态候选：env 覆盖最优先，且 Win 下含 exe 名变体', () => {
  const restore = setEnv('X:\\custom-place\\WorkBuddy.exe');
  try {
    const list = staticWorkBuddyExeCandidates();
    assert.equal(list[0], 'X:\\custom-place\\WorkBuddy.exe');
    if (process.platform === 'win32') {
      assert.ok(list.some((p) => /WorkBuddyAI\.exe$/i.test(p)), '应含国内版 exe 名变体');
      assert.ok(list.some((p) => /CodeBuddy\.exe$/i.test(p)), '应含旧名变体');
    }
  } finally {
    restore();
  }
});

/*
 * macOS：Electron 应用的可执行文件名由 Info.plist 的 CFBundleExecutable 决定，
 * 不一定等于产品名 —— 腾讯 WorkBuddy 5.8.x 就是未改名的 `Electron`。写死
 * `MacOS/WorkBuddy` 会让探测全部落空（Issue #13）。
 * 用例通过 opts 注入 platform/home，在任意平台都能跑（不必 skip 到 macOS）。
 */
test('静态候选：darwin 下按 Info.plist 的 CFBundleExecutable 列出可执行文件', () => {
  const home = tmp();
  try {
    const app = join(home, 'Applications', 'WorkBuddy.app');
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(
      join(app, 'Contents', 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist><dict>'
      + '<key>CFBundleExecutable</key><string>Electron</string>'
      + '</dict></plist>',
    );

    const list = staticWorkBuddyExeCandidates({ platform: 'darwin', env: {}, home });
    assert.ok(list.includes(join(app, 'Contents', 'MacOS', 'Electron')),
      '应按 plist 声明名（Electron）列出用户级安装的可执行文件');
    assert.equal(list[0], join('/Applications', 'WorkBuddy.app', 'Contents', 'MacOS', 'WorkBuddy'),
      '系统级 /Applications 仍应排在最前');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('静态候选：darwin 下二进制/缺失 plist 时仍有 Electron 兜底', () => {
  const home = tmp();
  try {
    const app = join(home, 'Applications', 'WorkBuddy.app');
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(join(app, 'Contents', 'Info.plist'), 'bplist00\u0000binary');

    const list = staticWorkBuddyExeCandidates({ platform: 'darwin', env: {}, home });
    assert.ok(list.includes(join(app, 'Contents', 'MacOS', 'Electron')),
      'plist 读不出时必须有 Electron 兜底候选');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('静态候选：darwin 下任意 WorkBuddy*.app 目录名也能按 plist 取名', () => {
  // 用户可能把包名改成 `WorkBuddy 5.8.app`：扫描层按名字匹配 .app，再读 plist
  const home = tmp();
  try {
    const appsRoot = join(home, 'Applications');
    const app = join(appsRoot, 'WorkBuddy 5.8.app');
    mkdirSync(join(app, 'Contents', 'MacOS'), { recursive: true });
    writeFileSync(
      join(app, 'Contents', 'Info.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist><dict>'
      + '<key>CFBundleExecutable</key><string>Electron</string>'
      + '</dict></plist>',
    );

    assert.deepEqual(macAppDirs([appsRoot]), [app], '按名字匹配任意 .app');
    assert.ok(macAppExeCandidates(app).includes(join(app, 'Contents', 'MacOS', 'Electron')),
      '包名不是 WorkBuddy.app 时也要按 plist 找到 Electron');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('findWorkBuddyExe：env 命中最优先；文件被删后不复用陈旧缓存', () => {
  const dir = tmp();
  const fake = join(dir, 'WorkBuddy.exe');
  writeFileSync(fake, '');
  const restore = setEnv(fake);
  try {
    assert.equal(findWorkBuddyExe(), fake, 'env 覆盖应命中');
    // 模拟"客户端被卸载/移走"：删掉文件。此后不得再返回这个陈旧路径。
    // （后续可能命中测试机真实客户端、也可能全落空——两种都算通过。）
    rmSync(fake, { force: true });
    assert.notEqual(findWorkBuddyExe(), fake, '陈旧命中不得复用');
  } finally {
    restore();
    rmSync(dir, { recursive: true, force: true });
  }
});

/*
 * 安装布局体检：真实事故（2026-10-17，用户机器）——国内版 `WorkBuddy.exe` 与国际版
 * `WorkBuddyAI.exe` 被装进了同一个目录 `E:\App\WB\WorkBuddy`。两个产品共用
 * `resources/app.asar`，后装的（国际版 5.8.4）把前一套覆盖掉，国内版 exe 等于跑错版本。
 * 这个纯函数就是诊断项「WorkBuddy 客户端」的判据，**不能靠目录名猜**（那次目录名正常）。
 *
 * ⚠️ 用例必须**跨平台**（CI 有 Linux / macOS）：路径用 `join()` 拼，别写死 `E:\...` ——
 * POSIX 上 `dirname('E:\\A\\B.exe')` 是 `'.'`、`basename` 也认不出 exe 名，整组判据会假红。
 */
test('安装布局：两个产品装进同一目录 → 报 merged（真实事故的形态）', () => {
  const dir = join('App', 'WB', 'WorkBuddy');
  const out = inspectClientInstalls([join(dir, 'WorkBuddy.exe'), join(dir, 'WorkBuddyAI.exe')]);
  assert.equal(out.installs.length, 1, '同一目录只算一套安装');
  assert.equal(out.merged.length, 1, '同目录两个产品必须报出来');
  assert.deepEqual(out.merged[0].products.sort(), ['workbuddy', 'workbuddy-ai']);
});

test('安装布局：分别装到两个目录 → 不报 merged（可以共存）', () => {
  const out = inspectClientInstalls([
    join('App', 'WorkBuddyCN', 'WorkBuddy.exe'),
    join('App', 'WorkBuddyAI', 'WorkBuddyAI.exe'),
  ]);
  assert.equal(out.installs.length, 2, '两套独立安装');
  assert.equal(out.merged.length, 0, '不同目录不算合并');
});

test('安装布局：旧版 CodeBuddy 与 WorkBuddy 同目录也算合并', () => {
  const dir = join('x');
  const out = inspectClientInstalls([join(dir, 'CodeBuddy.exe'), join(dir, 'WorkBuddyAI.exe')]);
  assert.equal(out.merged.length, 1);
  assert.deepEqual([...out.merged[0].products].sort(), ['codebuddy', 'workbuddy-ai']);
});

test('安装布局：路径去重、无关 exe 忽略', () => {
  const dir = join('A');
  const out = inspectClientInstalls([
    join(dir, 'workbuddy.exe'),
    join(dir, 'uninstall.exe'),
    join(dir, 'notepad.exe'),
    join(dir, 'workbuddy.exe'), // 同一个路径重复给一次
  ]);
  assert.equal(out.installs.length, 1);
  assert.equal(out.installs[0].exes.length, 1, '同一路径不应重复计数');
  assert.equal(out.installs[0].products.length, 1);
  assert.equal(out.merged.length, 0);
});

test('安装布局：同一路径的大小写变体，Windows 上算同一个文件', () => {
  // Windows 路径大小写不敏感 → 去重后只有一份；POSIX 上它们是两个真实文件 → 两份。
  const dir = join('A');
  const out = inspectClientInstalls([join(dir, 'workbuddy.exe'), join(dir, 'WORKBUDDY.EXE')]);
  assert.equal(out.installs.length, 1);
  assert.equal(out.installs[0].exes.length, process.platform === 'win32' ? 1 : 2);
  assert.equal(out.installs[0].products.length, 1, '产品判据本身大小写不敏感');
  assert.equal(out.merged.length, 0);
});

test('安装布局：空输入 / 非客户端 exe 不崩' , () => {
  assert.deepEqual(inspectClientInstalls([]), { installs: [], merged: [] });
  assert.deepEqual(inspectClientInstalls(undefined), { installs: [], merged: [] });
  assert.deepEqual(inspectClientInstalls([join('Windows', 'System32', 'cmd.exe')]), { installs: [], merged: [] });
});

test('版本化候选排在 launcher 前，且文件名大小写不敏感、非 -app 主程序也不漏', () => {
  const root = mkdtempSync(join(tmpdir(), 'wb-order-'));
  try {
    const install = join(root, 'Programs', 'WorkBuddy');
    const vdir = join(install, 'versions', '5.12.3');
    mkdirSync(vdir, { recursive: true });
    writeFileSync(join(install, 'WorkBuddy.exe'), 'launcher');
    writeFileSync(join(vdir, 'workbuddy-app.exe'), 'app-lowercase');
    const cands = staticWorkBuddyExeCandidates({ platform: 'win32', env: { LOCALAPPDATA: root }, home: root });
    const appIdx = cands.findIndex((p) => p === join(vdir, 'workbuddy-app.exe'));
    const launcherIdx = cands.indexOf(join(install, 'WorkBuddy.exe'));
    assert.ok(appIdx >= 0, '小写 workbuddy-app.exe 必须被收录');
    assert.ok(launcherIdx >= 0, '外层 launcher 仍必须保留');
    assert.ok(appIdx < launcherIdx, '主程序必须排在 launcher 前（否则 config.exe / 桥会先注入 launcher）');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('信号提取：versions 目录里非 -app 命名的主程序也能命中（产品改名不漏）', () => {
  const dir = tmp();
  try {
    const launcher = join(dir, 'WorkBuddy.exe');
    const vdir = join(dir, 'versions', '5.12.3');
    mkdirSync(vdir, { recursive: true });
    writeFileSync(launcher, '');
    const renamed = join(vdir, 'WorkBuddyNew.exe');
    writeFileSync(renamed, '');
    const got = extractExePathsFromSignals({ reg: [{ icon: `${launcher},0` }] });
    assert.equal(got[0], renamed, `版本目录里的任意非卸载器 exe 都应优先于 launcher，实际：${JSON.stringify(got)}`);
    assert.ok(got.includes(launcher));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('安装布局体检：-app.exe 也要识别产品，否则 5.12.3+ 合并安装漏检', () => {
  const dir = tmp();
  try {
    const out = inspectClientInstalls([
      join(dir, 'WorkBuddy-app.exe'),
      join(dir, 'WorkBuddyAI-app.exe'),
    ]);
    assert.equal(out.merged.length, 1, '同目录两个 -app.exe 属于两个产品，应判为合并安装');
    assert.deepEqual(out.merged[0].products.sort(), ['workbuddy', 'workbuddy-ai']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('安装布局体检：版本化布局的 -app.exe 归属安装根，跨版本目录也能发现合并安装', () => {
  const root = join('E:', 'App', 'WB', 'CN');
  const out = inspectClientInstalls([
    join(root, 'WorkBuddy.exe'),
    join(root, 'versions', '5.12.3', 'WorkBuddyAI-app.exe'),
  ]);
  assert.equal(out.merged.length, 1, '同根下 launcher 与另一产品的 -app.exe 应判为合并安装');
  assert.equal(out.merged[0].dir, root, '合并安装的目录应归一到安装根');
  assert.deepEqual(out.merged[0].products.sort(), ['workbuddy', 'workbuddy-ai']);
});

test('Linux 探测与 POSIX 信号：支持 .desktop Exec / AppImage / macOS 子目录扫描并排除 workbuddy-bridge', () => {
  const root = tmp();
  try {
    const appDir = join(root, 'opt', 'WorkBuddy');
    const appBin = join(appDir, 'workbuddy');
    const desktopDir = join(root, 'applications');
    const binDir = join(root, 'bin');
    const appImage = join(root, 'Apps', 'WorkBuddy-x86_64.AppImage');
    const macSubApp = join(root, 'MacApps', 'Tencent', 'WorkBuddy.app', 'Contents', 'MacOS');
    const macBin = join(macSubApp, 'WorkBuddy');
    const bridgeScript = join(root, 'bin', 'workbuddy-bridge.mjs');

    mkdirSync(appDir, { recursive: true });
    mkdirSync(desktopDir, { recursive: true });
    mkdirSync(binDir, { recursive: true });
    mkdirSync(join(root, 'Apps'), { recursive: true });
    mkdirSync(macSubApp, { recursive: true });

    writeFileSync(appBin, 'elf');
    writeFileSync(appImage, 'appimage');
    writeFileSync(macBin, 'macho');
    writeFileSync(bridgeScript, 'node');
    writeFileSync(join(desktopDir, 'workbuddy.desktop'), `[Desktop Entry]\nExec="${appBin}" %U\n`);
    writeFileSync(join(desktopDir, 'workbuddy-bridge.desktop'), `[Desktop Entry]\nExec=node "${bridgeScript}"\n`);

    assert.equal(parseLinuxDesktopExec(`Exec="${appBin}" %U`), appBin);
    assert.equal(parseLinuxDesktopExec(`Exec=node "${bridgeScript}"`), '');

    const linuxFound = linuxScanWorkBuddyExes({
      home: root,
      roots: [join(root, 'opt'), join(root, 'Apps')],
      desktopDirs: [desktopDir],
      binDirs: [binDir],
    });
    assert.ok(linuxFound.includes(appBin));
    assert.ok(linuxFound.includes(appImage));
    assert.ok(!linuxFound.includes(bridgeScript));

    const macApps = macAppDirs([join(root, 'MacApps')]);
    assert.ok(macApps.some((p) => p.endsWith('WorkBuddy.app')));

    const posixMac = extractPosixExePaths(
      `${join(root, 'MacApps', 'Tencent', 'WorkBuddy.app')}\nnode ${bridgeScript}\n`,
      { platform: 'darwin' },
    );
    assert.ok(posixMac.includes(macBin));
    assert.ok(!posixMac.includes(bridgeScript));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
