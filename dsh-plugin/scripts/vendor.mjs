/**
 * 把仓库里的桥 / 控制台 / 共享库复制进插件，做成**自带一切**的独立包。
 *
 *   node dsh-plugin/scripts/vendor.mjs           # 生成/更新 vendor/
 *   node dsh-plugin/scripts/vendor.mjs --check   # 只校验是否与仓库同步（CI 用）
 *
 * 为什么要有这一步：插件本身只有宿主端/客户端两半，真正干活的是
 *   bridge/workbuddy-bridge.mjs（桥）
 *   dashboard/server.mjs + dashboard/public（数据控制台）
 *   config.mjs + lib/*.mjs（两者共用）
 * 这几样在仓库里是同级目录。把插件单独拷给别人时它们就找不到了 —— 于是把它们
 * 按同样的相对布局复制进 dsh-plugin/vendor/，插件把这个目录当作 projectRoot，
 * 一个文件夹就能跑（config.mjs 以自身位置为根，所以 .env/.state.json/日志
 * 全都落在 vendor/ 里，不会污染别处）。
 *
 * 优先顺序（见 lib/index.js 的 detectProjectRoot）：仓库检出目录**优先**，
 * vendor 只是"找不到仓库时"的后备 —— 这样本机开发时改 bridge 立刻生效，
 * 分发出去的单文件夹也能独立工作。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = dirname(HERE);
const REPO_ROOT = dirname(PLUGIN_DIR);
const VENDOR_DIR = join(PLUGIN_DIR, 'vendor');
const checkOnly = process.argv.includes('--check');

/** 要复制的东西：目标相对路径 → 源相对仓库根。目录会递归拷贝。 */
const ENTRIES = [
  ['bridge', 'bridge'],
  ['dashboard', 'dashboard'],
  ['config.mjs', 'config.mjs'],
  ['lib', 'lib'],
  /*
   * 控制台的多桥实例托管直接 import `../tools/bridge-multi.mjs`。
   * 不带进 vendor 时独立包启动控制台会报 ERR_MODULE_NOT_FOUND
   * （`verify:standalone` 的「自带 vendor 的控制台能启动」会拦住）。
   * 这个脚本只依赖 node 内置模块和 `../config.mjs`，在 vendor/tools 下路径同样成立。
   */
  ['tools/bridge-multi.mjs', 'tools/bridge-multi.mjs'],
  ['tools/launch-tray.mjs', 'tools/launch-tray.mjs'],
  /*
   * launch-tray.mjs（macOS 分支）按需 swiftc 编译 tools/tray-macos.swift，
   * 源码不随 vendor 的话独立包在 macOS 上一键启动就编译失败（优雅回退 SwiftBar）。
   */
  ['tools/tray-macos.swift', 'tools/tray-macos.swift'],
  ['tools/tray-host.mjs', 'tools/tray-host.mjs'],
  ['tools/tray-manager.ps1', 'tools/tray-manager.ps1'],
  ['tools/tray-actions.mjs', 'tools/tray-actions.mjs'],
  ['tools/launch-detached.mjs', 'tools/launch-detached.mjs'],
  ['tools/workbuddy-tray.ico', 'tools/workbuddy-tray.ico'],
  /*
   * 控制台（dashboard/server.mjs）直接复用插件的导入/昵称模块：
   * 它们位于 `dsh-plugin/lib/`，不在根 `lib/` 里。不随 vendor 带上这几个文件的话，
   * 独立包的 `vendor/dashboard/server.mjs` 一启动就 MODULE_NOT_FOUND（verify:standalone 会拦住）。
   * `workbuddy-import.mjs` 是公共门面，实现按职责拆在 `dsh-plugin/lib/import/`
   * （T-14），所以该目录也要整目录随 vendor 同步，否则门面 import 会断。
   */
  ['dsh-plugin/lib/workbuddy-import.mjs', 'dsh-plugin/lib/workbuddy-import.mjs'],
  ['dsh-plugin/lib/import', 'dsh-plugin/lib/import'],
  ['dsh-plugin/lib/workbuddy-accounts.mjs', 'dsh-plugin/lib/workbuddy-accounts.mjs'],
  ['dsh-plugin/lib/quota-view.mjs', 'dsh-plugin/lib/quota-view.mjs'],
  ['dsh-plugin/lib/client-parsers.mjs', 'dsh-plugin/lib/client-parsers.mjs'],
  ['LICENSE', 'LICENSE'],
  ['NOTICE.md', 'NOTICE.md'],
  ['.env.example', '.env.example'],
];

/**
 * 明确不复制的东西：**运行期数据**与备份。
 *
 * `usage.jsonl` 是本地用量账本（含用户每次调用的时间/模型/token），
 * `bridge.log` / `console.log` 是日志，`.state.json` 是状态 —— 这些属于使用者本人，
 * 绝不能进分发包（`npm pack` 会把它一起发出去，等于泄漏使用记录）。
 */
const SKIP = [
  /\.log(?:\.\d+)?$/i,   // 日志与轮转日志（bridge.log.1 之类）
  /\.jsonl$/i,          // 用量账本
  /\.bak($|-)/i,        // 备份（index.html.bak 之类）
  // **测试文件不进分发包**：bridge.test.mjs 是仓库里的合约测试（要起真桥、
  // 用随机端口），复制进 vendor 既没用又会让 vendor:check 在 CI 上永远不同步
  //（CI 从 git checkout 拿不到它 —— 它不在 ENTRIES 的清单里，是整目录复制时
  // 跟着进来的）。同时排除一切测试/构建产物命名模式。
  /\.(test|spec)\.(mjs|js|cjs|ts)$/i,
  /^\.state\.json$/i,
  /^\.upstream-state\.json$/i,  // 控制台运行时状态（上游检查时间戳），不进分发包
  /^\.bridge-instances\.json(?:\.tmp-.*)?$/i,  // 多桥实例注册表（运行期数据），不进分发包
  /^\.update-history\.json$/i,  // 一键更新历史（运行期数据），不进分发包
  /^\.update-progress\.json$/i,  // 更新进度（运行期数据），不进分发包
  /^\.update-backup$/i,          // 非 git 更新备份（运行期数据），不进分发包
  /^\.env$/i,           // 使用者自己的配置（发 .env.example 就够）
  /^node_modules$/,
  /^\.backup$/,
  /^\.trae$/,
  /^\.workbuddy-ai$/,
  /^__pycache__$/,
  /^\.tmp-/,
];

function walk(base, rel, out) {
  const abs = join(base, rel);
  const stat = statSync(abs);
  if (stat.isDirectory()) {
    for (const name of readdirSync(abs)) {
      if (SKIP.some((re) => re.test(name))) continue;
      walk(base, join(rel, name), out);
    }
    return out;
  }
  if (SKIP.some((re) => re.test(rel.split(/[\\/]/).pop()))) return out;
  out.push({ rel, abs, size: stat.size });
  return out;
}

if (!existsSync(join(REPO_ROOT, 'bridge', 'workbuddy-bridge.mjs'))) {
  console.error(`✖ 这个脚本要在仓库里运行：${REPO_ROOT} 下找不到 bridge/workbuddy-bridge.mjs`);
  process.exit(1);
}

const files = [];
for (const [destRel, srcRel] of ENTRIES) {
  const src = join(REPO_ROOT, srcRel);
  if (!existsSync(src)) {
    console.warn(`• 跳过（仓库里没有）：${srcRel}`);
    continue;
  }
  const found = walk(REPO_ROOT, srcRel, []).map((f) => ({ ...f, destRel: join(destRel, relative(srcRel, f.rel) || '') }));
  files.push(...found);
}

let bytes = 0;
const stale = [];
const expected = new Set();
for (const file of files) {
  const dest = join(VENDOR_DIR, file.destRel);
  expected.add(dest.toLowerCase());
  const buf = readFileSync(file.abs);
  bytes += buf.length;
  const same = existsSync(dest) && readFileSync(dest).equals(buf);
  if (!same) stale.push(file.destRel);
  if (checkOnly) continue;
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, buf);
}

/** 删掉 vendor/ 里"不该在"的文件：运行期数据（账本/日志/状态）与上一次遗留的旧文件。 */
function prune(dir) {
  const removed = [];
  if (!existsSync(dir)) return removed;
  for (const name of readdirSync(dir)) {
    const abs = join(dir, name);
    const rel = relative(VENDOR_DIR, abs);
    if (SKIP.some((re) => re.test(name))) {
      rmSync(abs, { recursive: true, force: true });
      removed.push(rel);
      continue;
    }
    if (statSync(abs).isDirectory()) { removed.push(...prune(abs)); continue; }
    if (!expected.has(abs.toLowerCase())) { rmSync(abs, { force: true }); removed.push(rel); }
  }
  return removed;
}
/**
 * 列出 vendor/ 里源侧已经不存在的文件。
 *
 * 只查“源→快照”方向发现不了删掉源文件后遗留的旧副本；这些文件会被
 * `npm pack` 一起发给用户。SKIP 命中的运行期数据不算多余 —— `prune()`
 * 会在正常生成时清理它们，`--check` 不应因此假红。
 */
function extrasIn(dir) {
  const extras = [];
  if (!existsSync(dir)) return extras;
  const walkExtras = (base) => {
    for (const name of readdirSync(base)) {
      const abs = join(base, name);
      if (SKIP.some((re) => re.test(name))) continue;
      if (statSync(abs).isDirectory()) { walkExtras(abs); continue; }
      if (!expected.has(abs.toLowerCase())) extras.push(relative(VENDOR_DIR, abs));
    }
  };
  walkExtras(dir);
  return extras;
}

const pruned = checkOnly ? [] : prune(VENDOR_DIR);
const extras = checkOnly ? extrasIn(VENDOR_DIR) : [];

if (checkOnly) {
  if (stale.length || extras.length) {
    if (stale.length) {
      console.error(`✖ vendor/ 与仓库不同步，共 ${stale.length} 个文件需要更新：`);
      for (const f of stale.slice(0, 20)) console.error(`   ${f}`);
    }
    if (extras.length) {
      console.error(`✖ vendor/ 里有 ${extras.length} 个源侧不存在的文件：`);
      for (const f of extras.slice(0, 20)) console.error(`   ${f}`);
    }
    console.error('   运行：node dsh-plugin/scripts/vendor.mjs');
    process.exit(1);
  }
  console.log(`✅ vendor/ 与仓库一致（${files.length} 个文件，${(bytes / 1024).toFixed(0)} KB）`);
  process.exit(0);
}

console.log(`✅ 已生成 ${VENDOR_DIR}`);
console.log(`   ${files.length} 个文件，${(bytes / 1024).toFixed(0)} KB（本次更新 ${stale.length} 个）`);
if (pruned.length) {
  console.log(`   清理掉 ${pruned.length} 个不该在分发件里的文件（运行期数据/旧文件）：`);
  for (const f of pruned.slice(0, 10)) console.log(`   · ${f}`);
}
for (const f of files.filter((x) => /(bridge|server\.mjs|index\.html|config\.mjs)$/.test(x.destRel))) {
  console.log(`   · ${f.destRel}  ${(f.size / 1024).toFixed(0)} KB`);
}
console.log(`
下一步：
  · 本机开发：不用管 vendor/ —— 插件会优先用仓库检出目录，改完立刻生效。
  · 分发给别人：把整个 dsh-plugin/ 文件夹（含 vendor/）拷过去，或
      cd dsh-plugin && npm pack        # 生成 dsh-plugin-workbuddy-<版本>.tgz
    对方用 dsh 的插件安装功能指向该文件夹 / tgz 即可。
  · 提醒：vendor/ 是快照。仓库里的 bridge/dashboard/lib 改动后要重新跑一次本脚本
    （npm run vendor），CI/发布前用 npm run vendor:check 校验同步。`);
