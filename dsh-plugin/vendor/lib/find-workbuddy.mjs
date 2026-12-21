/**
 * WorkBuddy 客户端定位 —— 「装在哪都能找到」。
 *
 * 客户端可以安装到任意目录（默认安装、自定义盘符、绿色版……），exe 文件名
 * 也随版本变化（WorkBuddy.exe / WorkBuddyAI.exe / CodeBuddy.exe）。只写死
 * 几个路径的探测在用户"换目录重装"后必然失效 —— 表现为桥取不出 AtRest
 * 密钥：`key fetch failed: spawnSync … ENOENT`。
 *
 * 因此按可靠性从高到低探测：
 *   1. WORKBUDDY_APP_EXECUTABLE —— 显式覆盖，最高优先；
 *   2. 已知默认安装位置 —— 覆盖常规安装，零成本；
 *   3. 磁盘浅扫描 —— 在常见父目录（App / Program Files / Tencent / …）
 *      下找 `WorkBuddy*.exe` 一类的文件，覆盖自定义目录；
 *   4. 系统信号兜底 —— 运行中进程的镜像路径 + 注册表安装记录（卸载项 /
 *      深链协议 / App Paths），与安装位置无关，覆盖"目录名纯随机"的极端情况。
 * 廉价层（2/3）只在 1 落空时执行，兜底层（4）只在 1/2/3 全部落空时执行；
 * 各层带缓存与失败防抖，避免"客户端正在重装"的窗口期内反复重扫。
 *
 * 与 bridge/workbuddy-bridge.mjs 的 resolveWorkBuddyExe() 是同一套算法
 * （桥刻意保持自包含单文件、不 import 本项目其它模块，改动时两边需同步）。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

/**
 * 客户端 exe 的可能名字：国际版 / 国内版（WorkBuddyAI.exe）/ 旧名 CodeBuddy。
 *
 * `-app` 这一段是 WorkBuddy 5.12.3+ 的 Electron 主程序名（`WorkBuddy-app.exe`，
 * 放在 `versions\<版本>\` 下）；外层同名 exe 只是 launcher。不认 `-app` 的话，
 * 运行中进程的镜像路径这个最准的信号会被直接过滤掉（与 bridge 侧
 * `WB_EXE_NAME_RE` 同步）。
 */
const EXE_NAME_RE = /^(?:workbuddy(?:\s*ai)?|codebuddy(?:\s*ai)?)(?:-app)?\.exe$/i;

/** 目录名含这些词 → 该目录就是客户端安装目录（如 WorkbuddyInternational）。 */
const DIR_KEYWORD_RE = /workbuddy|codebuddy/i;

/**
 * 「再往下看看」的父目录白名单。
 *
 * 只对应用通常会被装进去的目录继续下探，避免在有海量目录的盘上乱扫。
 * 深度最多 3 层，覆盖两类常见布局：
 *   E:\App\WorkbuddyInternational\WorkBuddy.exe     （App → 关键词目录）
 *   C:\Program Files\Tencent\WorkBuddy\WorkBuddy.exe（Program Files → Tencent → 关键词目录）
 */
const DESCEND_RE = /^(?:app|apps|application|applications|program|programs|program files(?:\s*\(x86\))?|software|soft|tools?|tencent|portable|green|dev|develop|development|应用|软件)$/i;

/** 扫描预算：一次扫描最多列这么多目录，防止在超大目录树上失控。 */
const SCAN_DIR_BUDGET = 400;

/**
 * 「版本化安装」的结构特征 —— **不依赖任何名字**。
 *
 * ## 为什么需要它
 *
 * 前三层（默认路径 / 关键词目录扫描 / 注册表）本质上都在**猜名字**：
 * 目录名含 workbuddy、exe 叫 WorkBuddy.exe……而实测用户机器上：
 *
 *   E:\App\WB\CN\versions\5.12.3\WorkBuddy-app.exe
 *
 * `WB` / `CN` 两个目录名都不含 workbuddy，exe 名还带个 `-app`。
 * 结果前三层**全部落空**，只能靠"进程正在运行"这个信号在工作 ——
 * 客户端一关，桥就取不到密钥。
 *
 * ## 判据：只看结构
 *
 * WorkBuddy 5.12.3+ 的布局有一个**与名字无关**的特征：
 *
 *   <安装根>/
 *   ├── <某个 exe>                  ← launcher，名字可能变
 *   └── versions/
 *       └── <semver>/               ← 形如 5.12.3
 *           └── <某个>-app.exe      ← 真正的 Electron 主程序
 *
 * `versions/<semver>/` 这一层极少有别的软件会用，且同目录下有
 * 200MB 量级的 exe。满足这两点基本可以确定就是它。
 *
 * 所以探测不再问"目录叫什么"，而是问"**结构长什么样**"。
 */
const SEMVER_RE = /^\d+\.\d+(?:\.\d+)?(?:[.\-_]\d+)?$/;

/**
 * 判断 base 是否是「版本化安装根」。
 *
 * @param {string} base 候选安装根目录
 * @returns {string[]} 找到的 `versions\<semver>\*-app.exe` 列表（按版本降序）；不是则空数组
 */
function versionedInstallExes(base) {
  const versionsDir = join(base, 'versions');
  let entries;
  try {
    entries = readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const versionDirs = entries
    .filter((e) => e.isDirectory() && SEMVER_RE.test(e.name))
    .map((e) => e.name)
    /* 版本号按数字段降序：5.12.10 必须排在 5.12.9 前面（字典序会反过来） */
    .sort((a, b) => {
      const pa = a.split(/[.\-_]/).map((x) => Number(x) || 0);
      const pb = b.split(/[.\-_]/).map((x) => Number(x) || 0);
      for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const d = (pb[i] || 0) - (pa[i] || 0);
        if (d !== 0) return d;
      }
      return 0;
    });

  const out = [];
  for (const v of versionDirs) {
    const vdir = join(versionsDir, v);
    let files;
    try {
      files = readdirSync(vdir, { withFileTypes: true });
    } catch {
      continue;
    }
    /*
     * exe 名**不做关键词限制**：只要求 .exe 且不是卸载器/修复器。
     * 产品改名时（WorkBuddy-app.exe → 别的）仍能命中。
     * 体积门槛放在调用方（这里不 stat，避免每层都付 IO）。
     */
    const exes = files
      .filter((f) => !f.isDirectory() && /\.exe$/i.test(f.name) && !/^(?:unins|uninstall|repair|update|setup)/i.test(f.name))
      .map((f) => f.name)
      /* 主程序名优先，其次 *-app.exe，最后其它 exe —— 避免 helper exe 排在前面被 findWorkBuddyExe 选中 */
      .sort((a, b) => {
        const rank = (name) => (EXE_NAME_RE.test(name) ? 0 : /-app\.exe$/i.test(name) ? 1 : 2);
        return rank(a) - rank(b) || a.localeCompare(b);
      });
    for (const f of exes) out.push(join(vdir, f));
  }
  return out;
}

/**
 * 在给定目录下按**结构**找版本化安装（不看目录名）。
 *
 * @param {string} root 盘的根或父目录
 * @param {{budget: {dirs: number}, depth?: number}} opts
 * @returns {string[]}
 */
function scanVersionedLayouts(root, { budget, depth = 3 }) {
  const found = [];
  /*
   * root 自己就可能是安装根（如 `D:\WorkBuddy` 目录名命中关键词，直接被
   * versionedScanSeeds 选作 seed）。原实现只检查 root 的子目录，于是
   * `D:\WorkBuddy\versions\5.13.2\WorkBuddy-app.exe` 会被跳过 —— 只剩名字通道
   * 找到外层 launcher，取密钥时拿到 `activation-log launch …`（issue #36 同款症状）。
   */
  for (const h of versionedInstallExes(root)) found.push(h);
  const walk = (dir, level) => {
    if (level > depth || budget.dirs <= 0) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (budget.dirs <= 0) return;
      budget.dirs -= 1;
      const sub = join(dir, e.name);
      /* 命中：这个目录下就有 versions\<semver>\*.exe */
      const hit = versionedInstallExes(sub);
      if (hit.length) {
        for (const h of hit) found.push(h);
        continue; // 已命中，不再往下
      }
      walk(sub, level + 1);
    }
  };
  walk(root, 1);
  return found;
}

/**
 * 按「一级 → 二级」把父目录展开成待查列表，用于结构通道。
 *
 * 结构通道要下探到 `versions\` 那一层，实测深度能到盘根 3–4 级
 * （`E:\App\WB\CN\versions\5.12.3\` 的 versions 在第 4 级），
 * 全盘深扫会失控。所以先用"应用通常会放东西的父目录"收窄。
 *
 * ## 为什么第二层**不再用名单过滤**
 *
 * `E:\App` 匹配 DESCEND（应用目录），但它下面放什么完全由用户决定：
 *
 *   E:\App\WB\CN\versions\5.12.3\…     ← WB / CN 都不在名单里
 *   E:\App\WorkbuddyInternational\…    ← 含关键词
 *
 * 只认名单的话第一种直接漏掉（本机实测就是这样漏的）。既然 `E:\App`
 * 已经判定为"应用目录"，它下面**任何**子目录都值得探一层 —— 判据交给
 * 后面的结构检查（有没有 `versions\<semver>\*.exe`），不靠名字。
 */
function versionedScanSeeds(drive, budget) {
  const seeds = [];
  const seen = new Set();
  const add = (d) => { if (!seen.has(d)) { seen.add(d); seeds.push(d); } };

  for (const name1 of listDirs(drive, budget)) {
    const p1 = join(drive, name1);
    if (DESCEND_RE.test(name1)) {
      add(p1);
      /*
       * 第二层：**不筛名字**，全部展开。
       * 数量由 SCAN_DIR_BUDGET 兜着，且只在下探时才算预算。
       */
      for (const name2 of listDirs(p1, budget)) add(join(p1, name2));
    } else if (DIR_KEYWORD_RE.test(name1)) {
      add(p1);
    }
  }
  return seeds;
}

/** 扫描结果为准的缓存；空数组不缓存（允许客户端装好后重扫）。 */
let scanCache = null;
/** 上次扫描时刻 —— 对"连续失败"做防抖。 */
let scanAt = 0;
const SCAN_MIN_INTERVAL_MS = 3000;

/** 探测成功后的稳定缓存（exe 被卸载则自动失效重探）。 */
let hitCache = '';
/** 上次"全部落空"的时刻，用于失败防抖。 */
let lastMissAt = 0;
const MISS_RETRY_MS = 5000;

function listDirs(dir, budget) {
  if (budget.dirs <= 0) return [];
  budget.dirs -= 1;
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** 直接位于 dir 下的客户端 exe（有则返回完整路径）。 */
function exeInDir(dir) {
  try {
    const hit = readdirSync(dir, { withFileTypes: true })
      .find((e) => !e.isDirectory() && EXE_NAME_RE.test(e.name));
    return hit ? join(dir, hit.name) : '';
  } catch {
    return '';
  }
}

/** 存在盘符列表（C:–Z:）。跳过的盘符如未挂载，existsSync 立即返回 false。 */
function windowsDrives() {
  const out = [];
  for (let c = 67; c <= 90; c += 1) {
    const root = `${String.fromCharCode(c)}:\\`;
    try {
      if (existsSync(root)) out.push(root);
    } catch {
      /* 盘符不可用（如未插入的读卡器） */
    }
  }
  return out;
}

/**
 * 磁盘浅扫描（仅 Windows）：
 *   盘根 → {App | Program Files | Tencent | …} → {含 workbuddy 的目录} → exe
 * 收集**所有**命中（可能同时装着国内版与国际版），交给调用方按 keyId 挑。
 *
 * 另有一条**不看名字**的通道（见 {@link scanVersionedLayouts}）：本机实测
 * 用户把客户端装在 `E:\App\WB\CN`，两个目录名都不含 workbuddy，按名字
 * 扫描全部落空 —— 那条通道按 `versions\<semver>\*.exe` 的结构认。
 */
function doScan() {
  if (process.platform === 'darwin') {
    // 包名可能被改（如 `WorkBuddy 5.8.app`）：按名字找 .app，再读 plist
    return macAppDirs().flatMap(macAppExeCandidates).filter((p) => existsSync(p));
  }
  if (process.platform === 'linux') {
    return linuxScanWorkBuddyExes();
  }
  if (process.platform !== 'win32') return [];
  const found = [];
  const seen = new Set();
  const push = (p) => {
    if (p && !seen.has(p)) {
      seen.add(p);
      found.push(p);
    }
  };

  /*
   * 先走结构通道：它不依赖目录名/exe 名，命中率最高，而且最不容易被
   * 客户端改版打穿。用「常见安装父目录」收窄后再找 versions\<semver>\。
   *
   * **每盘独立预算**：共用一份会出这种事 —— 实测本机 C 盘 28 个、D 盘 83 个
   * 一级目录，400 的预算还没走到 E 盘就用光，`E:\App\WB\CN\versions\`
   * 永远轮不到，扫描静默返回空（排查了半天才发现是预算，不是路径）。
   */
  for (const drive of windowsDrives()) {
    const seedBudget = { dirs: SCAN_DIR_BUDGET };
    for (const seed of versionedScanSeeds(drive, seedBudget)) {
      for (const p of scanVersionedLayouts(seed, { budget: seedBudget, depth: 2 })) push(p);
    }
  }

  for (const drive of windowsDrives()) {
    /*
     * 名字通道同样**每盘独立预算**：共用一份时 C/D 两盘的一级目录就能把
     * 400 额度吃光，E 盘上的安装永远轮不到（与结构通道同一个坑）。
     */
    const budget = { dirs: SCAN_DIR_BUDGET };
    /*
     * 名字通道命中的目录也要探 `versions\<ver>\`：目录名含 workbuddy 时，
     * 第一版实现只放进外层 launcher，版本目录里的 `-app.exe` 仍会漏掉。
     */
    const pushDir = (dir) => {
      const versioned = [];
      pushVersionedAppCandidates(dir, versioned);
      for (const p of versioned) push(p);
      push(exeInDir(dir));
    };
    for (const name1 of listDirs(drive, budget)) {
      const p1 = join(drive, name1);
      if (DIR_KEYWORD_RE.test(name1)) {
        // E:\App\WorkbuddyInternational\WorkBuddy.exe（盘根一级就是安装目录）
        pushDir(p1);
        // 再看一层：WorkBuddy\app\WorkBuddy.exe 这类"外壳目录"
        for (const name2 of listDirs(p1, budget)) pushDir(join(p1, name2));
      } else if (DESCEND_RE.test(name1)) {
        for (const name2 of listDirs(p1, budget)) {
          const p2 = join(p1, name2);
          if (DIR_KEYWORD_RE.test(name2)) {
            // E:\App\WorkbuddyInternational\WorkBuddy.exe
            pushDir(p2);
            for (const name3 of listDirs(p2, budget)) pushDir(join(p2, name3));
          } else if (DESCEND_RE.test(name2)) {
            // C:\Program Files\Tencent\WorkBuddy\WorkBuddy.exe
            for (const name3 of listDirs(p2, budget)) {
              if (DIR_KEYWORD_RE.test(name3)) pushDir(join(p2, name3));
            }
          }
        }
      }
    }
  }
  return found;
}

/**
 * 扫描（带缓存与失败防抖）。返回命中的 exe 列表，可能为空。
 *
 * 缓存**必须校验文件仍在**：客户端被卸载/移走后，陈旧的命中列表会让
 * 后续探测永远拿不到有效结果（调用方的 existsSync 过滤掉旧路径，但这里
 * 直接返回缓存、不再重扫）。校验成本是几次 existsSync，可忽略。
 */
export function scanForWorkBuddyExe() {
  if (scanCache && scanCache.some((p) => existsSync(p))) return scanCache;
  scanCache = null; // 陈旧：命中的文件都不在了 → 允许重扫（由防抖限制频率）
  if (Date.now() - scanAt < SCAN_MIN_INTERVAL_MS) return [];
  scanAt = Date.now();
  const hits = doScan();
  if (hits.length) scanCache = hits;
  return hits;
}

/**
 * 读 macOS `.app` 的 `CFBundleExecutable`（来自 `Contents/Info.plist`）。
 *
 * Electron 应用的可执行文件名由 plist 声明，**不一定等于产品名**：腾讯打包的
 * WorkBuddy 5.8.x 没改名，`Contents/MacOS/` 下只有 `Electron`。只拼产品名会让
 * 探测全部落空 —— 表现为「未找到 WorkBuddy 可执行文件」，而客户端装得好好的。
 *
 * 只解析 XML plist（官方 Electron 包都是 XML）；二进制 plist 或读取失败返回 ''，
 * 由调用方追加的 `Electron` 候选兜底。刻意不 spawn PlistBuddy：探测在启动路径上。
 */
const plistExeCache = new Map();
function plistExecutable(plistPath) {
  if (plistExeCache.has(plistPath)) return plistExeCache.get(plistPath);
  let name = '';
  try {
    const text = readFileSync(plistPath, 'utf8');
    if (!text.startsWith('bplist')) {
      const m = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]+)<\/string>/u.exec(text);
      if (m) name = String(m[1].trim()).split(/[\\/]/).pop() || '';
    }
  } catch {
    /* 没有 plist 或读不动：交给调用方的其它候选 */
  }
  plistExeCache.set(plistPath, name);
  return name;
}

/** 一个 `.app` 包里可能的可执行文件：产品名 / plist 声明名 / Electron 兜底。 */
export function macAppExeCandidates(appDir) {
  const macos = join(appDir, 'Contents', 'MacOS');
  const out = [join(macos, 'WorkBuddy')];
  const declared = plistExecutable(join(appDir, 'Contents', 'Info.plist'));
  if (declared) out.push(join(macos, declared));
  out.push(join(macos, 'Electron'));
  return out;
}

/**
 * macOS 应用目录里名字像客户端的 `.app`（用户可能改了包名，如 `WorkBuddy 5.8.app`）。
 * 只列两个标准应用目录，成本是两次 readdir，不做磁盘扫描。
 */
export function macAppDirs(roots = ['/Applications', join(homedir(), 'Applications')]) {
  const out = [];
  for (const root of roots) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = join(root, entry.name);
        if (/\.app$/i.test(entry.name) && DIR_KEYWORD_RE.test(entry.name)) {
          out.push(full);
          continue;
        }
        try {
          for (const sub of readdirSync(full, { withFileTypes: true })) {
            if (sub.isDirectory() && /\.app$/i.test(sub.name) && DIR_KEYWORD_RE.test(sub.name)) {
              out.push(join(full, sub.name));
            }
          }
        } catch {
          /* 子目录不可读 */
        }
      }
    } catch {
      /* 目录不存在 / 无权限 */
    }
  }
  return out;
}

const LINUX_BIN_NAME_RE = /^(?:workbuddy(?:\s*|-)?ai|workbuddy|codebuddy(?:\s*|-)?ai|codebuddy)(?:-[A-Za-z0-9._-]+)?(?:\.AppImage)?$/i;

/** 从 Linux `.desktop` 文本提取 WorkBuddy 客户端可执行路径（跳过桥脚本）。 */
export function parseLinuxDesktopExec(content) {
  const m = /^\s*Exec\s*=\s*(.+?)\s*$/mu.exec(String(content || ''));
  if (!m) return '';
  const line = m[1].trim();
  if (/workbuddy-bridge|dashboard\/server\.mjs|\.m?js\b/i.test(line)) return '';
  let raw = line;
  if (raw.startsWith('"')) {
    const end = raw.indexOf('"', 1);
    if (end > 1) raw = raw.slice(1, end);
  } else {
    raw = raw.replace(/\s+%[fFuUdDnNickvm]\b/gu, '').trim().split(/\s+/)[0] || '';
  }
  if (!raw || !/(?:workbuddy|codebuddy)/i.test(basename(raw))) return '';
  return raw;
}

/** Linux 浅扫描：/opt、~/.local/opt、/usr/local/bin、.desktop 启动器与 AppImage。 */
export function linuxScanWorkBuddyExes({
  home = homedir(),
  env = process.env,
  roots = ['/opt', '/usr/lib', join(home, '.local', 'opt'), join(home, 'Applications')],
  desktopDirs = [
    join(String(env?.XDG_DATA_HOME || join(home, '.local', 'share')), 'applications'),
    '/usr/share/applications',
    '/usr/local/share/applications',
  ],
  binDirs = [join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin'],
} = {}) {
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  for (const dir of desktopDirs) {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile() || !e.name.endsWith('.desktop') || !DIR_KEYWORD_RE.test(e.name)) continue;
        try {
          const exe = parseLinuxDesktopExec(readFileSync(join(dir, e.name), 'utf8'));
          if (exe && existsSync(exe)) push(exe);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  for (const root of roots) {
    try {
      for (const e of readdirSync(root, { withFileTypes: true })) {
        const full = join(root, e.name);
        if (!DIR_KEYWORD_RE.test(e.name)) continue;
        if (!e.isDirectory()) {
          if (/\.AppImage$/i.test(e.name) && !/bridge/i.test(e.name) && LINUX_BIN_NAME_RE.test(e.name) && existsSync(full)) push(full);
          continue;
        }
        pushVersionedAppCandidates(full, out);
        for (const name of ['workbuddy', 'workbuddy-ai', 'WorkBuddy', 'WorkBuddyAI', 'codebuddy']) {
          const p = join(full, name);
          if (existsSync(p)) push(p);
        }
      }
    } catch { /* ignore */ }
  }
  for (const binDir of binDirs) {
    try {
      for (const e of readdirSync(binDir, { withFileTypes: true })) {
        if (e.isDirectory()) continue;
        if (!LINUX_BIN_NAME_RE.test(e.name) || /bridge/i.test(e.name)) continue;
        const p = join(binDir, e.name);
        if (existsSync(p)) push(p);
      }
    } catch { /* ignore */ }
  }
  return out;
}

/**
 * 静态候选：显式覆盖 + 各平台默认安装位置。
 * 长尾的自定义目录靠 scanForWorkBuddyExe()，不往这里堆。
 *
 * `platform` / `env` / `home` 仅用于测试注入（macOS 分支要在 Windows/CI 上验证），
 * 生产调用不传参。
 */
export function staticWorkBuddyExeCandidates({ platform = process.platform, env = process.env, home = homedir() } = {}) {
  const out = [];
  const explicit = env.WORKBUDDY_APP_EXECUTABLE;
  if (explicit) out.push(explicit);

  if (platform === 'win32') {
    const names = ['WorkBuddy.exe', 'WorkBuddyAI.exe', 'CodeBuddy.exe'];
    const roots = [
      env.LOCALAPPDATA && join(env.LOCALAPPDATA, 'Programs'),
      env.ProgramFiles,
      env['ProgramFiles(x86)'],
    ].filter(Boolean);
    for (const root of roots) {
      for (const dir of ['WorkBuddy', 'WorkBuddy AI', 'WorkBuddyAI', 'CodeBuddy']) {
        const base = join(root, dir);
        /*
         * 5.12.3+ 主程序在 versions\<版本>\ 下（issue #36）。必须排在 launcher
         * 前面：config.workbuddy.exe / findWorkBuddyExe 会取第一个存在的候选，
         * 若先给 launcher，会把 launcher 注入 WORKBUDDY_APP_EXECUTABLE，桥每次
         * 取密钥都先白启动一次 launcher（activation-log launch…）。
         */
        pushVersionedAppCandidates(base, out);
        for (const name of names) out.push(join(base, name));
      }
    }
    // 已知的自定义安装历史（本项目用户群常见于非默认盘）
    out.push('E:\\App\\WorkBuddy\\WorkBuddy.exe');
    out.push('E:\\App\\WorkBuddy\\WorkBuddyAI.exe');
    out.push('D:\\App\\WorkBuddy\\WorkBuddy.exe');
  } else if (platform === 'darwin') {
    for (const app of [
      '/Applications/WorkBuddy.app',
      '/Applications/WorkBuddy AI.app',
      join(home, 'Applications', 'WorkBuddy.app'),
      join(home, 'Applications', 'WorkBuddy AI.app'),
    ]) {
      // 产品名（改过名的 build）、plist 声明名（Electron 壳的权威来源）、
      // Electron（plist 读不出时的兜底）。
      out.push(...macAppExeCandidates(app));
    }
  } else {
    for (const p of [
      '/opt/WorkBuddy/workbuddy',
      '/opt/WorkBuddy AI/workbuddy-ai',
      '/opt/WorkBuddyAI/workbuddy-ai',
      '/opt/CodeBuddy/codebuddy',
      '/usr/lib/workbuddy/workbuddy',
      '/usr/local/bin/workbuddy',
      join(home, '.local', 'bin', 'workbuddy'),
      join(home, '.local', 'opt', 'WorkBuddy', 'workbuddy'),
    ]) {
      out.push(p);
    }
  }
  return out;
}

/**
 * 完整候选列表：静态在前（用户显式设置的最优先），扫描在后，去重。
 * 调用方通常用 find(existsSync) 选第一个存在的。
 */
export function workBuddyExeCandidates() {
  return [...new Set([...staticWorkBuddyExeCandidates(), ...scanForWorkBuddyExe()])];
}

// ── 系统信号兜底（Windows）：进程镜像路径 + 注册表安装记录 ───────────────

/**
 * 为什么还需要这一层：静态候选与目录扫描本质上都在"猜路径" —— 客户端要是
 * 装进 `D:\随便起的名字\`（目录名不含 workbuddy、父目录也不在白名单），
 * 前两层都会落空。而下面这两类信号是**客户端自己留下的、与安装位置无关**：
 *
 *   ① 运行中进程的镜像路径 —— 客户端在用时，它就是安装位置，最准；
 *   ② 注册表 —— 官方安装器必写卸载记录（否则"应用和功能"里看不到它），
 *      深链协议（workbuddy://…）与 App Paths 同样带完整 exe 路径。
 *
 * 代价是 PowerShell 冷启动需要数秒，所以**只在前面全部落空时执行**，且带
 * 成功缓存与失败防抖（见 probeSystemSignalsExe）。任何一步失败都静默返回
 * 空数组 —— 兜底层永远不能让整体探测变差。
 */
const SYS_PROBE_MIN_INTERVAL_MS = 120_000;
let sysHitsCache = null;
let sysProbeAt = 0;
let sysProbeInflight = null;

/*
 * 兜底探测一次 PowerShell 要 6~7 秒（枚举卸载项注册表）；系统信号命中的路径
 * 只随安装变化，没必要每个新进程重新付这笔钱（控制台按需拉起 + 闲置退出）。
 * 命中结果落盘复用，载入/使用时仍校验 exe 仍存在。单测进程默认不读写用户缓存。
 */
const SYS_HITS_FILE = (() => {
  const raw = String(process.env.WORKBUDDY_EXE_HITS_CACHE || '').trim();
  if (raw === '0' || raw === 'off') return '';
  if (raw) return raw;
  if (process.env.NODE_TEST_CONTEXT) return '';
  return join(homedir(), '.workbuddy-bridge', 'workbuddy-exe-hits.json');
})();
let sysHitsDiskLoaded = false;
function loadSysHitsFromDisk() {
  if (sysHitsDiskLoaded) return;
  sysHitsDiskLoaded = true;
  if (!SYS_HITS_FILE) return;
  try {
    const arr = JSON.parse(readFileSync(SYS_HITS_FILE, 'utf8'));
    const hits = Array.isArray(arr) ? arr.filter((p) => typeof p === 'string' && existsSync(p)) : [];
    if (hits.length && !sysHitsCache) sysHitsCache = hits;
  } catch { /* 无缓存/损坏：照常探测 */ }
}
function saveSysHitsToDisk(hits) {
  if (!SYS_HITS_FILE || !Array.isArray(hits) || !hits.length) return;
  try {
    mkdirSync(dirname(SYS_HITS_FILE), { recursive: true });
    const tmp = `${SYS_HITS_FILE}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(hits), 'utf8');
    renameSync(tmp, SYS_HITS_FILE);
  } catch { /* 写不进去不影响功能 */ }
}

function parseSystemSignalOutput(stdout) {
  try {
    const signal = JSON.parse(Buffer.from(String(stdout || '').replace(/\s+/g, ''), 'base64').toString('utf8'));
    const hits = extractExePathsFromSignals(signal).filter((p) => existsSync(p));
    if (hits.length) {
      sysHitsCache = hits;
      saveSysHitsToDisk(hits);
    }
    return hits;
  } catch {
    return [];
  }
}

/** PowerShell 全路径（PATH 异常时也稳）。 */
function powershellPath() {
  const full = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell';
}

/** PowerShell 侧脚本：一次调用同时收集进程与注册表信号，base64 输出（免受编码/引号影响）。 */
const SYS_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$out = @{ procs = @(); reg = @() }
Get-Process | Where-Object { $_.Name -match '^(WorkBuddy|CodeBuddy)' } | ForEach-Object {
  if ($_.Path) { $out.procs += $_.Path }
}
$roots = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($r in $roots) {
  Get-ChildItem $r | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    if ("$($p.DisplayName)" -match 'WorkBuddy|CodeBuddy') {
      $out.reg += @{ icon = "$($p.DisplayIcon)"; uninst = "$($p.UninstallString)" }
    }
  }
}
foreach ($proto in @('workbuddy', 'workbuddyai', 'codebuddy')) {
  foreach ($hive in @('HKCU:\Software\Classes', 'HKLM:\Software\Classes')) {
    $cmd = (Get-ItemProperty "$hive\$proto\shell\open\command").'(default)'
    if ($cmd) { $out.reg += @{ cmd = "$cmd" } }
  }
}
foreach ($hive in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths')) {
  Get-ChildItem $hive | Where-Object { $_.PSChildName -match 'WorkBuddy|CodeBuddy' } | ForEach-Object {
    $d = (Get-ItemProperty $_.PSPath).'(default)'
    if ($d) { $out.reg += @{ cmd = "$d" } }
  }
}
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($out | ConvertTo-Json -Depth 5 -Compress)))
`;

/**
 * PowerShell 5.1 的 ConvertTo-Json 会把**单元素数组退化成标量**（`["a"]` 输出成
 * `"a"`）。单客户端机器上 procs / reg 恰好可能只有一个元素——不归一化就会
 * 在 `for...of` 里遍历字符串的字符、或直接解析失败。一律先过数组。
 */
const asArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/**
 * 从进程/注册表信号里提取客户端 exe（导出以便开发期测试）。
 *
 * 注册表记录里的 exe 可能是卸载器（`Uninstall WorkBuddy.exe`）或图标路径
 * （`…\WorkBuddy.exe,0`）—— 前者取其所在目录再找客户端本体，后者剥离后缀直接用。
 */
export function extractExePathsFromSignals(signal) {
  const out = [];
  const push = (p) => {
    const v = String(p || '').trim();
    if (v && !out.includes(v)) out.push(v);
  };
  for (const p of asArray(signal?.procs)) {
    const base = basename(String(p || ''));
    if (EXE_NAME_RE.test(base)) push(p);
  }
  for (const rec of asArray(signal?.reg)) {
    // 三个字段都要尝试（而非短路取值）：icon 可能指向无关程序甚至系统图标，
    // 此时 uninst（卸载器路径）是唯一线索。形态示例：
    //   icon   "…\WorkBuddy.exe,0"
    //   uninst "…\Uninstall WorkBuddy.exe" /currentuser
    //   cmd    "…\WorkBuddy.exe" "%1"
    for (const raw of [rec.icon, rec.uninst, rec.cmd]) {
      /*
       * 接受盘符路径（C:\…）、UNC（\\server\…）与 POSIX 绝对路径（/opt/…）：
       * 注册表信号只出现在 Windows，但测试/跨平台调用会传临时目录的绝对路径，
       * 只认盘符会让同一段逻辑在非 Windows 上静默返回空数组。
       */
      const m = /((?:[A-Za-z]:[\\/]|\\\\|\/)[^"]*?\.exe)/i.exec(String(raw || ''));
      if (!m) continue;
      const exe = m[1];
      if (EXE_NAME_RE.test(basename(exe))) {
        /*
         * 名字像客户端，但 5.12.3+ 下它可能是 launcher：先从它所在目录探
         * versions\（有就优先用），没有才用它本身（与 bridge 侧
         * wbExtractExePaths 同步）。
         */
        const versioned = [];
        pushVersionedAppCandidates(dirname(exe), versioned);
        if (versioned.length) {
          for (const v of versioned) push(v);
          push(exe); // launcher 留作退路
        } else {
          push(exe);
        }
        continue;
      }
      // 卸载器/图标与客户端同目录：从目录里找本体
      /*
       * 卸载器 / 图标与客户端同目录，但 5.12.3+ 下同目录里的外层 exe 只是
       * launcher，真正的 Electron 主程序在 `versions\<semver>\` 下。只走
       * exeInDir 会漏掉 -app.exe，最后只拿到 launcher → `activation-log launch …`。
       */
      const versioned = [];
      pushVersionedAppCandidates(dirname(exe), versioned);
      for (const v of versioned) push(v);
      const hit = exeInDir(dirname(exe));
      if (hit) push(hit);
    }
  }
  return out;
}

/**
 * 系统信号兜底（Windows）。带成功缓存 + 失败防抖（PowerShell 贵，勿频繁跑）。
 * 返回命中的 exe 列表；任何失败都返回 []（不影响上层已有结论）。
 *
 * 与扫描层同理：缓存要校验文件仍在 —— 客户端被卸载/移走后，陈旧的命中
 * 会让兜底层永远失效，直至进程重启。
 */
/** 从 POSIX `mdfind` / `ps` 输出提取客户端可执行文件（排除 workbuddy-bridge 自身）。 */
export function extractPosixExePaths(stdout, { platform = process.platform, exists = existsSync } = {}) {
  const out = [];
  const push = (p) => {
    const clean = String(p || '').trim();
    if (!clean || clean.includes('workbuddy-bridge') || /\.m?js$/i.test(clean)) return;
    if (!out.includes(clean) && exists(clean)) out.push(clean);
  };
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (platform === 'darwin') {
      if (/\.app$/i.test(line) && DIR_KEYWORD_RE.test(line)) {
        for (const p of macAppExeCandidates(line)) push(p);
        continue;
      }
      const mApp = /(\/[^\n]*?\.app\/Contents\/MacOS\/[^\s]+)/i.exec(line);
      if (mApp && DIR_KEYWORD_RE.test(mApp[1])) push(mApp[1]);
      continue;
    }
    if (platform === 'linux') {
      const mBin = /(\/[^\s]*(?:workbuddy|codebuddy)[^\s]*)/i.exec(line);
      if (mBin && LINUX_BIN_NAME_RE.test(basename(mBin[1]))) push(mBin[1]);
    }
  }
  return out;
}

function probePosixSignalsSync(platform) {
  const hits = [];
  const add = (list) => { for (const p of list) if (!hits.includes(p)) hits.push(p); };
  if (platform === 'darwin') {
    const rMd = spawnSync('mdfind', ["kMDItemKind == 'Application' && (kMDItemFSName == '*WorkBuddy*' || kMDItemFSName == '*CodeBuddy*')"], {
      encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!rMd.error && rMd.status === 0) add(extractPosixExePaths(rMd.stdout, { platform: 'darwin' }));
    const rPs = spawnSync('ps', ['-axo', 'comm='], {
      encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!rPs.error && rPs.status === 0) add(extractPosixExePaths(rPs.stdout, { platform: 'darwin' }));
  } else if (platform === 'linux') {
    const rPs = spawnSync('ps', ['-eo', 'args='], {
      encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (!rPs.error && rPs.status === 0) add(extractPosixExePaths(rPs.stdout, { platform: 'linux' }));
  }
  if (hits.length) {
    sysHitsCache = hits;
    saveSysHitsToDisk(hits);
  }
  return hits;
}

export function probeSystemSignalsExe() {
  loadSysHitsFromDisk();
  if (sysHitsCache && sysHitsCache.some((p) => existsSync(p))) return sysHitsCache;
  sysHitsCache = null; // 陈旧：命中都已不存在 → 允许重探（由防抖限制频率）
  if (Date.now() - sysProbeAt < SYS_PROBE_MIN_INTERVAL_MS) return [];
  sysProbeAt = Date.now();
  if (process.platform === 'darwin' || process.platform === 'linux') {
    return probePosixSignalsSync(process.platform);
  }
  if (process.platform !== 'win32') return [];

  try {
    const res = spawnSync(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', SYS_PROBE_SCRIPT], {
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
      // stdin 必须 ignore：与 Electron 二进制的 EBUSY 教训同理，且 PowerShell 不需要输入
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024,
    });
    if (res.error || res.status !== 0 || !res.stdout) return [];
    return parseSystemSignalOutput(res.stdout);
  } catch {
    return [];
  }
}

/**
 * 异步版系统信号探测（控制台热路径用）：spawn 不阻塞事件循环；与同步版共用
 * 命中缓存 / 落盘 / 防抖，并做在途去重。冷启动仍需数秒，但只占后台，不卡页面。
 */
export function probeSystemSignalsExeAsync() {
  loadSysHitsFromDisk();
  if (sysHitsCache && sysHitsCache.some((p) => existsSync(p))) return Promise.resolve(sysHitsCache);
  sysHitsCache = null;
  if (sysProbeInflight) return sysProbeInflight;
  if (Date.now() - sysProbeAt < SYS_PROBE_MIN_INTERVAL_MS) return Promise.resolve([]);
  sysProbeAt = Date.now();
  if (process.platform === 'darwin' || process.platform === 'linux') {
    sysProbeInflight = new Promise((resolve) => {
      const [cmdExe, cmdArgs] = process.platform === 'darwin'
        ? ['mdfind', ["kMDItemKind == 'Application' && (kMDItemFSName == '*WorkBuddy*' || kMDItemFSName == '*CodeBuddy*')"]]
        : ['ps', ['-eo', 'args=']];
      let child;
      try {
        child = spawn(cmdExe, cmdArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      } catch {
        resolve([]);
        return;
      }
      let stdout = '';
      let done = false;
      const finish = (hits) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (hits.length) {
          sysHitsCache = hits;
          saveSysHitsToDisk(hits);
        }
        resolve(hits);
      };
      const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish([]); }, 10_000);
      child.stdout?.setEncoding?.('utf8');
      child.stdout?.on('data', (chunk) => { if (stdout.length < 512 * 1024) stdout += chunk; });
      child.on('error', () => finish([]));
      child.on('close', () => finish(extractPosixExePaths(stdout, { platform: process.platform })));
    }).finally(() => { sysProbeInflight = null; });
    return sysProbeInflight;
  }
  if (process.platform !== 'win32') return Promise.resolve([]);
  sysProbeInflight = new Promise((resolve) => {
    let child;
    try {
      child = spawn(powershellPath(), ['-NoProfile', '-NonInteractive', '-Command', SYS_PROBE_SCRIPT], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      resolve([]);
      return;
    }
    let stdout = '';
    let done = false;
    const finish = (hits) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(hits);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish([]);
    }, 20_000);
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => { if (stdout.length < 1024 * 1024) stdout += chunk; });
    child.on('error', () => finish([]));
    child.on('close', (code) => finish(code === 0 ? parseSystemSignalOutput(stdout) : []));
  }).finally(() => { sysProbeInflight = null; });
  return sysProbeInflight;
}

/**
 * 探测到一个存在的客户端 exe；全部落空返回 ''。
 *
 * 分两层：先便宜的（静态候选 + 磁盘扫描），全落空才动贵的系统信号兜底
 * （PowerShell 冷启动数秒）。结果缓存；缓存失效（文件被删）或上次落空超过
 * 防抖窗口后自动重探 —— 用户"重装到新目录"后无需重启控制台/桥。
 */
export function findWorkBuddyExe() {
  if (hitCache && existsSync(hitCache)) return hitCache;
  hitCache = '';
  if (Date.now() - lastMissAt < MISS_RETRY_MS) return '';
  let hit = staticWorkBuddyExeCandidates().find((p) => existsSync(p));
  if (!hit) hit = workBuddyExeCandidates().find((p) => existsSync(p));
  if (!hit) hit = probeSystemSignalsExe().find((p) => existsSync(p));
  if (hit) {
    hitCache = hit;
    return hit;
  }
  lastMissAt = Date.now();
  return '';
}

/**
 * 客户端产品标识（同一目录里两个不同产品 = 安装被覆盖/合并了）。
 *
 * 国内版是 `WorkBuddy.exe`、国际版是 `WorkBuddyAI.exe`、旧版叫 `CodeBuddy*.exe`。
 * 它们各自是独立 Electron 应用，但共用同一个 `resources/app.asar` —— 装进同一目录时
 * **后装的会把前一套的 resources 覆盖掉**，前一套的 exe 就成了跑错版本的壳。
 */
function clientProductOf(exePath) {
  const full = String(exePath || '').replace(/\\/g, '/').toLowerCase();
  const base = basename(full);
  const appMatch = /\/([^/]+)\.app\/contents\/macos\//i.exec(full);
  if (appMatch) {
    const appName = appMatch[1];
    if (/workbuddy\s*ai/i.test(appName)) return 'workbuddy-ai';
    if (/workbuddy/i.test(appName)) return 'workbuddy';
    if (/codebuddy\s*ai/i.test(appName)) return 'workbuddy-ai';
    if (/codebuddy/i.test(appName)) return 'codebuddy';
  }
  // 5.12.3+ 主程序名带 `-app`（WorkBuddy-app.exe / WorkBuddyAI-app.exe）+ Linux ELF 二进制
  if (/^workbuddy(?:\s*|-)?ai(?:-app)?(?:\.exe|\.appimage)?$/.test(base)) return 'workbuddy-ai';
  if (/^workbuddy(?:-app)?(?:\.exe|\.appimage)?$/.test(base)) return 'workbuddy';
  if (/^codebuddy(?:\s*|-)?ai(?:-app)?(?:\.exe|\.appimage)?$/.test(base)) return 'workbuddy-ai';
  if (/^codebuddy(?:-app)?(?:\.exe|\.appimage)?$/.test(base)) return 'codebuddy';
  return '';
}

/**
 * 检查客户端安装布局：把一组 exe 路径按目录分组，找出「两个产品装进同一目录」。
 *
 * 纯函数（不读磁盘）：调用方负责先过滤出**真实存在**的 exe。单测直接喂假路径。
 *
 * @param {string[]} exePaths 已确认存在的客户端 exe 路径
 * @returns {{ installs: Array<{dir: string, exes: string[], products: string[]}>,
 *             merged: Array<{dir: string, exes: string[], products: string[]}> }}
 *   `installs` 每套安装一行；`merged` 是其中「同目录多产品」的那些（正常应为空）
 */
export function inspectClientInstalls(exePaths) {
  /** Windows 路径大小写不敏感：按小写去重/分组，避免同一个文件被探针报两次。 */
  const norm = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  /*
   * 5.12.3+ 主程序在 `<安装根>\versions\<版本>\WorkBuddy-app.exe`：按「安装根」
   * 分组，不能按版本目录分组 —— 否则同一套安装的 launcher 与 -app.exe 被拆成
   * 两个 installs，甚至把同根下不同版本目录里的两个产品误判成可以共存。
   */
  const installDirOf = (p) => {
    const dir = dirname(p);
    if (/^versions$/i.test(basename(dirname(dir)))) return dirname(dirname(dir));
    return dir;
  };
  const byDir = new Map();
  for (const p of exePaths || []) {
    if (!p) continue;
    const product = clientProductOf(p);
    if (!product) continue;
    const dir = installDirOf(p);
    const key = norm(dir);
    if (!byDir.has(key)) byDir.set(key, { dir, exes: [], products: [] });
    const rec = byDir.get(key);
    if (!rec.exes.some((e) => norm(e) === norm(p))) rec.exes.push(p);
    if (!rec.products.includes(product)) rec.products.push(product);
  }
  const installs = [...byDir.values()];
  return { installs, merged: installs.filter((r) => r.products.length > 1) };
}

/**
 * WorkBuddy 5.12.3+ 的新布局：真正的 Electron 主程序在 `versions\<版本>\` 下。
 *
 * 外层同名 exe 只是 launcher —— 对它执行
 * `ELECTRON_RUN_AS_NODE=1 <exe> -e "…loggerGet()"` 只会打印
 * `activation-log launch …`，stdout 不是 JSON，于是 `unparsable payload`，
 * 取不到 atRestSecretKey，登录凭据解不开、模型目录为空（issue #36）。
 *
 * 调用方 atRestKey() 本来就是「逐个候选真实试一次，失败就试下一个」，
 * 缺的只是候选列表里没有这一项。
 *
 * @param {string} base 安装根目录（如 `%LOCALAPPDATA%\Programs\WorkBuddy`）
 * @param {string[]} out 候选数组（原地追加）
 */
function pushVersionedAppCandidates(base, out) {
  const versionsDir = join(base, 'versions');
  let entries = [];
  try {
    entries = readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    return; // 旧布局没有 versions\ 目录，正常情况
  }
  /* 版本号按数字段降序：5.12.10 必须排在 5.12.9 前面（字典序会反过来） */
  const versionDirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => {
      const pa = a.split(/[.\-_]/).map((x) => Number(x) || 0);
      const pb = b.split(/[.\-_]/).map((x) => Number(x) || 0);
      for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const d = (pb[i] || 0) - (pa[i] || 0);
        if (d !== 0) return d;
      }
      return 0;
    });
  for (const v of versionDirs) {
    const vdir = join(versionsDir, v);
    let files = [];
    try {
      files = readdirSync(vdir, { withFileTypes: true });
    } catch {
      continue;
    }
    /*
     * 与 versionedInstallExes 同口径：版本目录里除卸载/更新器外都是候选
     * （产品改名成不带 `-app` 的 exe 也不漏），只是排序上优先主程序名、
     * 其次 `*-app.exe`、最后其它 exe。文件名比较要大小写不敏感 —— Windows
     * 目录大小写保留原样，不能假设一定叫 `WorkBuddy-app.exe`。
     */
    const exes = files
      .filter((f) => !f.isDirectory() && /\.exe$/i.test(f.name) && !/^(?:unins|uninstall|repair|update|setup)/i.test(f.name))
      .map((f) => f.name)
      .sort((a, b) => {
        const rank = (name) => (EXE_NAME_RE.test(name) ? 0 : /-app\.exe$/i.test(name) ? 1 : 2);
        return rank(a) - rank(b) || a.localeCompare(b);
      });
    for (const f of exes) out.push(join(vdir, f));
  }
}
