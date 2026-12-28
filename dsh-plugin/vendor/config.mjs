/**
 * 统一配置 —— 全项目唯一的配置真源。
 *
 * 优先级：进程环境变量 > `.env` 文件 > 内置默认值。
 * 桥进程（bridge/workbuddy-bridge.mjs）不直接引用本模块，而是由控制台在
 * spawn 时注入同样的环境变量，从而保持桥的单文件自包含特性；两边使用的
 * 变量名以本文件为准。
 */
import {
  existsSync, readFileSync, readdirSync, statSync, writeFileSync, chmodSync,
  mkdirSync, copyFileSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findWorkBuddyExe } from './lib/find-workbuddy.mjs';
import { findDshRuntime, readPackedDshVersion } from './lib/find-dsh.mjs';
import {
  readEnvFile,
  formatRejectedEnvWarning,
  formatDotenvSensitiveWarning,
  formatEnvSourceReport,
} from './lib/env-file.mjs';

/** 项目根目录。 */
export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)));

// ── .env 加载（零依赖，不覆盖已存在的环境变量；敏感键只认真实环境变量） ──

/**
 * 加载 `.env` 到 `process.env`（普通键 + 允许的敏感用户配置，真实环境变量优先）。
 *
 * 危险键（`NODE_OPTIONS`、代理/TLS、可执行文件/安装根、上游 base 等）由
 * `readEnvFile()` 过滤：只记录键名用于警告与迁移命令，绝不写入 `process.env`。
 * 监听地址/令牌/凭据与数据路径等敏感但属于用户正经配置的键允许生效，但会在
 * `envSafetyReport()` 里明确标注来源 `.env`。重复键以最后一条为准；真实进程环境变量始终优先。
 */
function loadDotEnv(file) {
  const parsed = readEnvFile(file);
  const loaded = [];
  for (const [key, value] of Object.entries(parsed.values)) {
    if (process.env[key] === undefined) {
      process.env[key] = value;
      loaded.push(key);
    }
  }
  return { file, rejected: parsed.rejected, dotenvSensitive: parsed.dotenvSensitive, loaded };
}

/** 启动时 `.env` 的加载结果（被拒绝的危险键、生效的敏感配置键名等；不含值）。 */
export const dotEnvReport = loadDotEnv(join(ROOT, '.env'));

/**
 * 敏感键来源摘要（启动时打印用；只列键名与来源，绝不包含值）。
 * @param {NodeJS.ProcessEnv} [processEnv]
 */
export function envSafetyReport(processEnv = process.env) {
  const warning = [
    formatRejectedEnvWarning(dotEnvReport.rejected),
    formatDotenvSensitiveWarning(dotEnvReport.dotenvSensitive),
  ].filter(Boolean).join('\n');
  return {
    rejected: [...dotEnvReport.rejected],
    dotenvSensitive: [...dotEnvReport.dotenvSensitive],
    warning,
    sources: formatEnvSourceReport({
      rejected: dotEnvReport.rejected,
      dotenvSensitive: dotEnvReport.dotenvSensitive,
      dotenvLoaded: dotEnvReport.loaded,
      processEnv,
    }),
  };
}

const env = process.env;

/**
 * 局域网模式开关（`.env` 写 `WORKBUDDY_LAN=1`）：桥改绑 `0.0.0.0`。
 * 与桥内联读取用同一组真值；默认关。
 */
const LAN_MODE = ['1', 'true', 'yes', 'on'].includes(String(env.WORKBUDDY_LAN || '').trim().toLowerCase());

// ── 环境变量取值 ────────────────────────────────────────────────────────

/**
 * 读一个数值型环境变量，非法值回退默认。
 *
 * 为什么不能直接用 `Number(env.X || 默认)`：用户手滑写 `WORKBUDDY_PORT=879O`
 * （字母 O）、`8790ms`、多个空格时，`Number()` 得到 `NaN` 并被原样塞进配置。
 * 后果是一串**看不出根因**的症状：`listen` 报 errno、派生 URL 变成
 * `http://127.0.0.1:NaN`、`setTimeout(NaN)` 立即触发。用户看到的是"桥起不来"，
 * 而不是"我 .env 写错了"。
 *
 * 这里统一收口：非有限数 → 默认值；`min`/`max` 越界 → 默认值；小数 → 截断为整数。
 * 越界也回退（而不是截断到边界）是刻意的 —— 端口写 99999 多半是写错了，
 * 静默改成 65535 会让用户以为配置生效了。
 *
 * @param {string} name 环境变量名
 * @param {number} fallback 默认值
 * @param {{ min?: number, max?: number, integer?: boolean }} [range]
 */
function numEnv(name, fallback, range = {}) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  const min = range.min ?? -Infinity;
  const max = range.max ?? Infinity;
  if (value < min || value > max) return fallback;
  return range.integer ? Math.trunc(value) : value;
}

/** 端口专用：1..65535 的整数。 */
function portEnv(name, fallback) {
  return numEnv(name, fallback, { min: 1, max: 65535, integer: true });
}

// ── 路径解析 ────────────────────────────────────────────────────────────

/**
 * WorkBuddy 桌面客户端可执行文件。
 *
 * 探测 = 显式覆盖 → 默认安装位置 → 磁盘浅扫描（见 lib/find-workbuddy.mjs）。
 * 客户端重装到新目录后无需任何配置：静态列表落空时由扫描兜底。
 * 全部落空返回 ''（而不是返回一个不存在的路径）—— 这样它注入给桥时是空值，
 * 桥会用自己的同款探测重新定位，而不是盲目信任一个失效路径。
 */
export function resolveWorkBuddyExe() {
  return findWorkBuddyExe();
}

/**
 * dsh 运行时目录。
 *
 * 多级探测（env 覆盖 → 常见安装位置 → 运行中进程 → 磁盘浅扫描），
 * 实现见 lib/find-dsh.mjs —— 与 WorkBuddy 客户端探测同族：写死路径在
 * DSH 换目录安装后必然失配，而 dsh 集成（模型注册 / profile bundles /
 * 凭据引用）全都依赖这个目录。
 *
 * 注意优先取 **DSH Desktop** 的那一套 bundled 运行时：本机可能并存一份
 * 独立的旧安装，二者版本不同（例如 0.2.0-rc.2 与 0.1.0-rc.6），据此得出的
 * 结论（llm-pi-ai 可用版本、.credentials.yaml 格式要求）也不同。
 * 探测不到时返回 ''（而不是一个不存在的路径），各消费点对空值有防御。
 */
export function resolveDshRuntime() {
  return findDshRuntime();
}

/** DSH Desktop 的版本号，读自 bundled 运行时的 runtime.json。 */
export function dshDesktopVersion(runtime = resolveDshRuntime()) {
  const manifest = join(runtime, 'primary-runtime', 'runtime.json');
  if (existsSync(manifest)) {
    try {
      return JSON.parse(readFileSync(manifest, 'utf8')).desktopVersion || '';
    } catch {
      /* 清单损坏则退回未知 */
    }
  }
  // 独立安装：runtime/node_modules/@deepseek-ai/dsh
  const pkg = join(runtime, 'node_modules', '@deepseek-ai', 'dsh', 'package.json');
  if (existsSync(pkg)) {
    try {
      return JSON.parse(readFileSync(pkg, 'utf8')).version || '';
    } catch {
      /* 同上 */
    }
  }
  // DSH Desktop 0.3+：resources/runtime 为空，版本在 resources/app.asar/dsh/package.json
  const packed = readPackedDshVersion(runtime);
  if (packed) return packed;
  return '';
}

/** 旧版客户端的登录目录（%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth 等）。 */
export function legacyAuthDir() {
  if (env.WORKBUDDY_AUTH_DIR) return env.WORKBUDDY_AUTH_DIR;
  const home = homedir();
  return process.platform === 'win32'
    ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    : process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
      : join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
}

/**
 * 新版客户端（WorkBuddy 5.13+）的登录目录。
 *
 * 5.13 起客户端把登录文件从旧目录**迁移**到共享数据目录下的 `auth/`
 * （`~/.workbuddy/auth/workbuddy-desktop.info`），旧位置只剩一份不再更新的
 * 迁移前副本（旁边有 `.migrated` 标记）。只扫旧目录会把迁移后新登录的账号
 * 整个漏掉 —— 面板 / 账号存档 / 积分都看不到它。
 *
 * 国际版的数据目录是 `~/.workbuddy-ai`，未来版本迁移后同样落在这里。
 */
export function sharedAuthDirs() {
  /* 显式 WORKBUDDY_AUTH_DIR 是覆盖语义：只看那一个目录（测试/便携部署靠它隔离）。 */
  if (env.WORKBUDDY_AUTH_DIR) return [];
  const home = homedir();
  return [
    join(home, '.workbuddy', 'auth'),
    join(home, '.workbuddy-ai', 'auth'),
  ];
}

/**
 * 所有可能放着登录文件的目录，**按优先级**：
 *   1. `WORKBUDDY_AUTH_DIR` 显式指定时只看它（覆盖语义）；
 *   2. 新版共享数据目录（存在活动登录文件时优先）；
 *   3. 旧版平台目录（尚未升级的国际版仍写这里）。
 */
export function authDirs() {
  if (env.WORKBUDDY_AUTH_DIR) return [env.WORKBUDDY_AUTH_DIR];
  /* 显式指定了登录文件（测试 / 便携部署）→ 只认它所在的目录，不去碰真实用户目录。 */
  if (env.WORKBUDDY_AUTH_FILE) return [dirname(env.WORKBUDDY_AUTH_FILE)];
  return [...sharedAuthDirs(), legacyAuthDir()];
}

/** 桌面登录文件所在目录（兼容旧调用：返回优先级最高的存在目录）。 */
export function authDir() {
  const dirs = authDirs();
  return dirs.find((d) => existsSync(d)) || dirs[0];
}

/**
 * 当前客户端的**活动**登录文件名（登出留下的快照是 `workbuddy-desktop.<时间>.info`，
 * 不能当成活动文件）。
 */
const ACTIVE_AUTH_NAMES = ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info'];

/**
 * 从目录里挑活动登录文件：两个客户端可能同时装着，**用最近被写入的那个**。
 *
 * 原先写死优先 `workbuddy-desktop.info`（国内版）。只用国际版、或两个客户端
 * 都装但当前用国际版时，桥会一直读国内版的旧账号 —— 客户端里换号也看不到
 * 变化。反之亦然。活动文件只有两个固定名字，按 mtime 取最新即可；快照
 * （带时间戳）永远不参与。
 */
function pickActiveAuthFile(dir) {
  let best = '';
  let bestAt = -1;
  for (const name of ACTIVE_AUTH_NAMES) {
    const full = join(dir, name);
    try {
      const st = statSync(full);
      // 同一时刻（粗粒度文件系统）时保留列表顺序，结果仍确定
      if (st.mtimeMs > bestAt) { best = full; bestAt = st.mtimeMs; }
    } catch { /* 这个客户端没装 */ }
  }
  return best;
}

/**
 * 实际使用的登录文件。
 *
 * 该目录下可能同时存在多个账号快照（例如国际版的 `workbuddy-desktop-ai.info`），
 * 按目录顺序取第一个会选错账号，所以必须显式指定。活动文件优先；都读不到时
 * 才退回排序后的第一个 `.info`（与桥的 resolveAuthPath() 同一判据）。
 *
 * 多目录优先级（见 {@link authDirs}）：
 *   1. `WORKBUDDY_AUTH_FILE` 显式指定 → 直接用；
 *   2. **新版共享目录**（WorkBuddy 5.13+ 的 `~/.workbuddy/auth`，以及国际版迁移后的
 *      `~/.workbuddy-ai/auth`）：只要有活动登录文件就用它。新一代客户端登录态
 *      写在这里，而旧版客户端（如国际版 5.9）只会在旧目录里**刷新令牌**、
 *      把 mtime 刷得更新 —— 单看 mtime 会让「刚在新版客户端里登录的账号」
 *      永远被后台刷新令牌的旧客户端压住；
 *   3. 旧版平台目录（`%LOCALAPPDATA%\CodeBuddyExtension\...\auth` 等）。
 */
export function resolveAuthFile() {
  if (env.WORKBUDDY_AUTH_FILE) return env.WORKBUDDY_AUTH_FILE;
  for (const dir of sharedAuthDirs()) {
    const active = pickActiveAuthFile(dir);
    if (active) return active;
  }
  const dir = legacyAuthDir();
  const active = pickActiveAuthFile(dir);
  if (active) return active;
  const preferred = join(dir, 'workbuddy-desktop.info');
  try {
    // 兜底必须**排序后取第一个**，与桥的 resolveAuthPath() 同一判据：
    // readdir 的顺序不受任何保证（随平台与文件系统而异），不排序就可能出现
    // "控制台认的是 A 账号、桥实际读的是 B 账号"这种两边不一致。
    const hit = readdirSync(dir).filter((f) => f.endsWith('.info')).sort()[0];
    if (hit) return join(dir, hit);
  } catch {
    /* 目录不存在 */
  }
  return preferred;
}

// ── 配置对象 ────────────────────────────────────────────────────────────

// ── dsh profile 探测 ────────────────────────────────────────────────────

/** 本插件的两种安装包名（与 lib/dsh.mjs 的 NATIVE_PLUGIN_BUNDLES 保持一致）。 */
const DSH_PLUGIN_BUNDLES = ['dsh-plugin-workbuddy', 'workbuddy-to-dsh'];

/** 读一个 profile 的 package.json 声明的 bundles；读不到或格式不对返回空数组。 */
function profileBundles(profileDir) {
  try {
    const pkg = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'));
    const list = pkg?.dsh?.profile?.bundles;
    return Array.isArray(list) ? list.map(String) : [];
  } catch {
    return [];
  }
}

/**
 * 未显式指定 profile 时，从 `<DSH_HOME>/profiles/` 里挑实际该看的那个。
 *
 * 判据按证据强弱：
 *   1. `package.json` 的 bundles 里声明了本插件的 profile（desktop 优先，
 *      多个命中时按名称排序取第一个，保证结果确定）；
 *   2. 存在 desktop 目录时用 desktop（历史默认）；
 *   3. 只有一个 profile 目录时用那一个；
 *   4. 都不成立（例如 DSH_HOME 指向尚未初始化的目录）→ desktop。
 *
 * 每次读取都会重新扫描（目录数量很少），因此安装插件/切换 profile 后立即生效。
 *
 * @param {string} home dsh 配置根目录（`<DSH_HOME>`）
 * @returns {{ name: string, dir: string }}
 */
function detectDshProfile(home) {
  const profilesRoot = join(home, 'profiles');
  let names = [];
  try {
    names = readdirSync(profilesRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .sort();
  } catch {
    return { name: 'desktop', dir: join(profilesRoot, 'desktop') };
  }
  const withPlugin = names.filter((n) => profileBundles(join(profilesRoot, n))
    .some((b) => DSH_PLUGIN_BUNDLES.includes(b)));
  let picked = 'desktop';
  if (withPlugin.includes('desktop')) picked = 'desktop';
  else if (withPlugin.length) picked = withPlugin[0];
  else if (names.includes('desktop')) picked = 'desktop';
  else if (names.length === 1) picked = names[0];
  return { name: picked, dir: join(profilesRoot, picked) };
}

/**
 * 本地回环令牌的持久化位置。
 *
 * **与 DSH 插件共用同一个文件**（`dsh-plugin/lib/index.js` 的 BRIDGE_TOKEN_PATH
 * 指向同一路径）：控制台与插件都可能拉起桥，两边若各生成各的令牌，就会出现
 * 「插件起的桥用令牌 A、控制台拿令牌 B 去调 → 401」这种两边都自认正常的故障。
 * 单一真源，两边都读它。
 *
 * 路径必须同时适配两种形态：
 *   - 仓库检出：`ROOT` = 仓库根 → `<root>/dsh-plugin/.bridge-token`
 *   - vendor 分发：本文件被拷到 `dsh-plugin/vendor/config.mjs`，`ROOT` 变成
 *     vendor 目录。此时若仍拼 `ROOT/dsh-plugin/...` 会落到
 *     `vendor/dsh-plugin/...`，**与插件的令牌文件不是同一个** —— 两边各生成
 *     各的，必然 401。
 * 判据：本文件所在目录若有 `vendor/` 子目录，说明我们在分发形态里，往上一层
 * 取插件目录；否则就是仓库检出的布局。
 */
/**
 * 运行期数据目录 —— **不要放在安装目录里**。
 *
 * 插件用 pnpm 装到 profile 里，换 tgz / 重装 / 升级都会重写安装目录；把
 * `.state.json`、`usage.jsonl`、`.bridge-token` 放在那里，用户一升级就会丢
 * 账号钉住、用量历史和本地令牌（旧客户端随之 401）。同类项目已经把这个坑
 * 踩成事故（CLIProxyAPI #4438、one-api #1207）。
 *
 * 默认 `~/.workbuddy-bridge`；与桥的插件凭据目录同一棵树。
 * `WORKBUDDY_DATA_DIR` 可覆盖（测试、便携部署）。
 */
export function runtimeDataDir() {
  const explicit = env.WORKBUDDY_DATA_DIR;
  if (typeof explicit === 'string' && explicit.trim()) return resolve(explicit.trim());
  return join(homedir(), '.workbuddy-bridge');
}

/** 旧版令牌位置：安装目录里的 `.bridge-token`。 */
function legacyBridgeTokenPath() {
  const here = dirname(fileURLToPath(import.meta.url));
  const installed = basename(here) === 'vendor' && existsSync(join(here, '..', 'lib', 'index.js'));
  return installed
    ? join(here, '..', '.bridge-token')
    : join(ROOT, 'dsh-plugin', '.bridge-token');
}

function bridgeTokenPath() {
  return join(runtimeDataDir(), 'bridge-token');
}
const BRIDGE_TOKEN_PATH = bridgeTokenPath();

/**
 * 把旧安装目录里的令牌搬到新数据目录。只复制，不删除旧文件 ——
 * 旧文件留作回滚/降级时的备份；新路径写了之后所有新代码只读新路径。
 */
function migrateBridgeToken() {
  if (existsSync(BRIDGE_TOKEN_PATH)) return;
  const legacy = legacyBridgeTokenPath();
  if (!existsSync(legacy) || legacy === BRIDGE_TOKEN_PATH) return;
  try {
    mkdirSync(dirname(BRIDGE_TOKEN_PATH), { recursive: true });
    copyFileSync(legacy, BRIDGE_TOKEN_PATH);
    chmodSync(BRIDGE_TOKEN_PATH, 0o600);
  } catch { /* 迁移失败就继续走“生成新令牌”的路径，但别让启动失败 */ }
}

/**
 * 解析本地回环令牌：显式配置 > 已落盘 > 生成并落盘。
 *
 * 为什么不沿用历史上的硬编码默认值 `wb-local-bridge`：那是**公开口令**，
 * 本机任何程序（乃至能绕开 Origin 检查的网页脚本）都能拿它调用桥、白嫖
 * 账号配额。随机值能真正实现「仅本机授权客户端可用」这一设计意图。
 *
 * 为什么要落盘而不是每次随机：客户端（Claude Code / dsh 等）把令牌写在自己
 * 的配置里，每次重启就换值等于每次都要用户重填。落盘是唯一兼顾安全与可用的
 * 做法。文件权限 0600。
 *
 * 用 randomBytes 而非 Math.random()：后者不是密码学随机，令牌可预测就失去了
 * 防护意义。24 字节 base64url ≈ 192 位熵。
 */
let localTokenCache = '';

function resolveLocalToken() {
  if (localTokenCache) return localTokenCache;
  if (env.WORKBUDDY_LOCAL_TOKEN) {
    /*
     * 令牌是环境变量给的 → 根本没落到磁盘上，也就没有「文件同机可读」这回事。
     * 必须**显式复位**这个状态：不复位的话它会是上一次调用的残留值，
     * `doctor` 就会报一个与当前配置不符的结论。
     */
    tokenHardenResult = { ok: true, code: 'skipped', reason: '令牌由环境变量给定，未落盘，无需加固' };
    localTokenCache = env.WORKBUDDY_LOCAL_TOKEN;
    return localTokenCache;
  }
  migrateBridgeToken();
  try {
    const stored = readFileSync(BRIDGE_TOKEN_PATH, 'utf8').trim();
    /*
     * 令牌的合法形状。**同样的正则在 `dsh-plugin/lib/index.js:97` 还有一份**
     * （插件包不引用仓库根的 config，只能各持一份）—— 改动时两处一起改，
     * 否则会出现「桥认、插件不认」的怪现象。
     */
    if (/^[A-Za-z0-9._-]{16,}$/.test(stored)) {
      tokenHardenResult = hardenTokenFile(); // 旧版本创建的文件权限是继承来的，这里补一次
      localTokenCache = stored;
      return localTokenCache;
    }
  } catch { /* 首次运行：文件还不存在 */ }
  const token = randomBytes(24).toString('base64url');
  try {
    mkdirSync(dirname(BRIDGE_TOKEN_PATH), { recursive: true });
    /*
     * `wx`（排它创建）而不是普通覆盖写：控制台与 dsh 插件可能**同时**首次启动，
     * 各自走到这里。没有它时两个进程会各生成一把令牌、后写者覆盖先写者 ——
     * 先启动的桥立刻对另一方 401（用户看到的是"令牌不一致"，却不知道从哪来）。
     * 抢输的一方回读赢家写下的值，双方从第一次起就用同一把。
     */
    writeFileSync(BRIDGE_TOKEN_PATH, `${token}\n`, { mode: 0o600, flag: 'wx' });
    tokenHardenResult = hardenTokenFile();
    localTokenCache = token;
    return localTokenCache;
  } catch (error) {
    if (error?.code === 'EEXIST') {
      try {
        const stored = readFileSync(BRIDGE_TOKEN_PATH, 'utf8').trim();
        if (/^[A-Za-z0-9._-]{16,}$/.test(stored)) {
          tokenHardenResult = hardenTokenFile();
          localTokenCache = stored;
          return localTokenCache;
        }
      } catch { /* 回读失败：退回下面的一次性令牌 */ }
    }
    /* 只读介质：本次运行有效，下次会换新（用户需重填客户端密钥） */
  }
  localTokenCache = token;
  return localTokenCache;
}

/**
 * 令牌文件加固的结果。`reason` 只在失败时有值，所以是可选 —— `check:types`
 * 会照着这个形状校；返回 `{ok:true}` 时不带 reason 是**故意**的。
 *
 * @typedef {{ ok: boolean, code: string, reason?: string }} TokenHardenResult
 */

/**
 * 把令牌文件收成「只有当前用户能读」。
 *
 * **为什么 `writeFileSync({ mode: 0o600 })` 不够**：那个 `mode` 只在 POSIX 上有意义。
 * Windows 走 NTFS ACL，`mode` 基本被忽略 —— 实测新建出来的文件继承目录权限，
 * 结果是 `Authenticated Users:(M)`（任何已认证用户可改）+ `Users:(RX)`（任何用户可读），
 * 也就是**同机任何用户都能读到令牌**。而令牌改成随机的**理由**恰恰是
 * 「本机任何程序都能拿公开默认值调用桥」—— 权限不收，那个理由就被抵消了一半。
 *
 * 尽力而为：拿不到就保持默认，绝不因此让启动失败 —— **但失败必须报出来**，
 * 见下面的返回值。原先写成 `try { spawnSync(...) } catch {}`，等于没看结果：
 * `spawnSync` 失败**不抛异常**，它把失败放进 `r.error` / `r.status`。
 * 于是「icacls 没跑成」与「跑成了」在调用方看来一模一样，文件权限其实没收紧
 * 也没有任何地方会提到 —— 这正是本项目最该避免的那类「静默失效」。
 *
 * **同样的实现还有一份**在 `dsh-plugin/lib/index.js` 的 `hardenBridgeTokenFile()` ——
 * 插件包不引用仓库根的 config，所以只能各持一份。改动时**两处一起看**。
 *
 * @returns {{ ok: boolean, code: 'ok'|'no-user'|'spawn-failed'|'icacls-failed'|'exception', reason?: string }}
 *   `code` 让调用方能**区分**「本机压根起不来 icacls」（环境问题，可跳过验证）
 *   和「icacls 跑起来了但配置失败」（真实故障，必须报错）。
 */
export function hardenTokenFile(path = BRIDGE_TOKEN_PATH, { recursive = false } = {}) {
  try {
    if (process.platform !== 'win32') {
      if (!recursive) {
        chmodSync(path, 0o600);
        return { ok: true, code: 'ok' };
      }
      /*
       * 递归分支只用于**接入备份目录**（结构是扁平的 `<root>/<客户端>/<文件>`）：
       * 目录收到 0700，里面的文件逐个收到 0600。不做真递归 ——
       * 这个目录是我们自己建的，布局固定，走一遍 readdir 就够。
       */
      chmodSync(path, 0o700);
      for (const name of readdirSync(path)) {
        try { chmodSync(join(path, name), 0o600); } catch { /* 单个文件失败不影响其余 */ }
      }
      return { ok: true, code: 'ok' };
    }
    const user = env.USERNAME || env.USER;
    if (!user) {
      return { ok: false, code: 'no-user', reason: 'USERNAME / USER 都为空，无法指定 ACL 主体' };
    }
    // 去掉继承、只留给当前用户。用 spawnSync 而不是 execSync：
    // 后者经 cmd.exe 且默认给 stdin 开管道，在 Windows 上必抛 EBUSY。
    // `/T` 连**已有**的子文件一起收紧 —— 备份目录里躺着历史备份，逐个改会漏。
    const args = [path, '/inheritance:r', '/grant:r', `${user}:F`];
    if (recursive) args.push('/T');
    const r = spawnSync('icacls', args,
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    if (r.error) {
      const err = /** @type {NodeJS.ErrnoException} */ (r.error);
      return { ok: false, code: 'spawn-failed', reason: `icacls 起不来：${err.code || err.message}` };
    }
    if (r.status !== 0) {
      const first = String(r.stderr || '').trim().split('\n')[0];
      return {
        ok: false,
        code: 'icacls-failed',
        reason: `icacls 退出码 ${r.status}${first ? `：${first}` : ''}`,
      };
    }
    return { ok: true, code: 'ok' };
  } catch (e) {
    return { ok: false, code: 'exception', reason: e?.message || String(e) };
  }
}

/**
 * 最近一次令牌文件加固的结果。`resolveLocalToken()` 在模块初始化时就会跑，
 * 所以 `config` 建好之后这个值已经有了 —— `tools/doctor.mjs` 直接读它来告诉
 * 用户「令牌文件到底有没有收紧」。
 *
 * @type {TokenHardenResult}
 */
let tokenHardenResult = { ok: false, code: 'exception', reason: '尚未执行（令牌取自环境变量时会跳过）' };

export const config = {
  bridge: {
    /*
     * 监听地址：显式 `WORKBUDDY_HOST` 优先；否则 `WORKBUDDY_LAN=1` 时绑 `0.0.0.0`
     * （与桥自身读取同规则）。以前这里只给默认 127.0.0.1，`bridgeEnv()` 又无条件
     * 注入 `WORKBUDDY_HOST`，导致 `.env` 写 `WORKBUDDY_LAN=1` 时经控制台 / launch
     * 拉起的桥仍只绑回环，局域网模式静默失效。连接 URL 仍走回环（见下方 `bridge.url`）。
     */
    host: env.WORKBUDDY_HOST || (LAN_MODE ? '0.0.0.0' : '127.0.0.1'),
    port: portEnv('WORKBUDDY_PORT', 8790),
    /**
     * 本地回环令牌，仅用于防止同机其它程序误用；并非上游凭据。
     *
     * 默认值是**首次运行随机生成并落盘**的（见 resolveLocalToken），不再是
     * 从前的固定串 `wb-local-bridge` —— 那个值是公开的，等于没有防护。
     */
    get token() { return resolveLocalToken(); },
    /**
     * 令牌文件权限加固的结果（`{ok, code, reason}`）。
     *
     * 加固是「尽力而为、不阻断启动」—— 但**失败必须能被看见**，否则
     * 「文件其实同机可读」这件事在整条链路上没有任何地方会提到。
     * `tools/doctor.mjs` 读这个值把它讲给用户。
     *
     * 用 getter 而不是快照：`resolveLocalToken()` 的赋值时机在对象字面量求值
     * 过程里，写成快照就得依赖字段顺序，Getter 不依赖。
     */
    get tokenHarden() { return tokenHardenResult; },
    upstreamTimeoutMs: numEnv('WORKBUDDY_TIMEOUT_MS', 0, { min: 0 }),
    /**
     * 单请求内透明换号的次数上限（`hop`，不含首次请求）。
     * 0 = 只发一次不换号；默认 2 = 最多 3 次尝试。只在开启账号池换号时生效。
     */
    failoverMaxHops: numEnv('WORKBUDDY_FAILOVER_MAX_HOPS', 2, { min: 0, max: 4, integer: true }),
    /**
     * 账号池凭据后台续期提前量（差距收敛 P1-2）。
     * 寿命已知时提前量 = min(renewMaxLeadMs, 寿命×25%)；寿命未知时退回 renewLeadMs。
     * 默认都保持 10 分钟（与旧行为一致）；填 432000000 等值可把上限拉到 5 天。
     */
    renewLeadMs: numEnv('WORKBUDDY_RENEW_LEAD_MS', 10 * 60_000, { min: 0 }),
    renewMaxLeadMs: numEnv('WORKBUDDY_RENEW_MAX_LEAD_MS', 10 * 60_000, { min: 0 }),
    /**
     * 积分余额的缓存时长（毫秒）。
     *
     * 积分要打上游计费网关，控制台每 20 秒轮询一次总览 —— 不加缓存等于每 20 秒
     * 打一次计费端点，既没必要也容易触发限流。默认 60 秒。
     *
     * 调小可以让页面更快反映余额变化（签到后等），代价是更频繁的上游查询；
     * 自动化测试也用它来构造「缓存已过期但仍有旧值」这条分支，不必真等 60 秒。
     */
    quotaTtlMs: numEnv('WORKBUDDY_QUOTA_TTL_MS', 60 * 1000, { min: 0 }),
    /**
     * Anthropic 兼容层（`POST /v1/messages`，供 Claude Code 使用）的模型映射。
     *
     * Claude Code 发的是 `claude-sonnet-4-…` 这类名字，上游根本没有这些 id，
     * 必须映射到一个真实存在的模型。这里给两个默认值：
     *   - `anthropicModel`：主模型，取 `glm-5.3`（实测工具调用最稳的一个）
     *   - `anthropicFastModel`：Claude Code 拿它跑标题生成、文件摘要这类后台活，
     *     用小模型就够，用大的纯属浪费额度
     *
     * 想精确指定，把 `ANTHROPIC_MODEL` 设成任意上游真实模型 id 即可——
     * 桥会先拿请求里的名字去上游目录精确匹配，命中就原样使用。
     */
    anthropicModel: env.WORKBUDDY_ANTHROPIC_MODEL || 'glm-5.3',
    anthropicFastModel: env.WORKBUDDY_ANTHROPIC_FAST_MODEL || 'glm-5.3-flash',
    /**
     * Responses 兼容层（`POST /v1/responses`，供 **Codex** 使用）的模型映射。
     *
     * 与 Anthropic 那条同源：Codex 发的是它 config.toml 里的 `model`
     * （默认 `gpt-5.1-codex` 这类名字），上游没有这些 id，必须映射到真实模型。
     * 上游已经把 `wire_api = "chat"` 移除了，所以 Codex 只能走 Responses 协议，
     * 没法靠"把 Base URL 指过来"接上。
     *
     * 主模型同样取 `glm-5.3`（Codex 是 Agent，整轮依赖工具调用）。
     * fast 只有名字里带 mini/nano/flash 这类字样时才用 —— **刻意不匹配 "codex"**，
     * `gpt-5.1-codex` 是主力模型，拿它当 fast 会把主任务降级。
     */
    responsesModel: env.WORKBUDDY_RESPONSES_MODEL || 'glm-5.3',
    responsesFastModel: env.WORKBUDDY_RESPONSES_FAST_MODEL || 'glm-5.3-flash',
    /**
     * 本地限流（保护账号配额）。**默认全关**（0），关着时行为与没有本机制
     * 完全一致。RPM=每分钟上限、MIN_INTERVAL=两条最小间隔、MODE=queue|reject。
     */
    rateLimitRpm: numEnv('WORKBUDDY_RATE_LIMIT_RPM', 0, { min: 0 }),
    rateLimitMinIntervalMs: numEnv('WORKBUDDY_RATE_LIMIT_MIN_INTERVAL_MS', 0, { min: 0 }),
    rateLimitMode: env.WORKBUDDY_RATE_LIMIT_MODE === 'reject' ? 'reject' : 'queue',
    /**
     * 客户端凭据分层（opt-in）：逗号分隔的多把 key，每把一个独立调用方
     * （独立限流桶 + 账本 client 归因）；删除某把即可单独吊销（重启生效）。
     * **内存中只保留哈希**；默认空 = 功能关，只有 WORKBUDDY_LOCAL_TOKEN。
     */
    clientKeys: env.WORKBUDDY_CLIENT_KEYS || '',
    /**
     * 进行中请求超过该毫秒数即判「疑似卡死」（控制台标黄提醒）。
     * 只影响显示高亮，**不干预请求** —— 桥没有任何默认超时。
     */
    activeAlertMs: numEnv('WORKBUDDY_ACTIVE_ALERT_MS', 300_000, { min: 1000 }),
    /**
     * `GET /v1/models`（不带参数）给几个模型 —— 几乎所有客户端的「获取模型列表 /
     * 一键同步」按钮打的都是这个地址。
     *
     * 默认 `curated`（3 个精选），与历史行为一致。想让客户端一键拉到全部就设
     * `all`；想让默认视图大一点但不到全量，设正整数（如 `8`）。
     * `/v1/models?limit=N` 是请求级覆盖，不用重启桥。
     *
     * 取值原样透传给桥，**不在这里做校验**：桥侧 parseModelsDefault() 是唯一
     * 真源（控制台、插件拉起桥、独立启动桥三条路径都必须同一套判据）。
     */
    modelsDefault: env.WORKBUDDY_MODELS_DEFAULT || '',
    /**
     * 出站客户端身份（UA / X-IDE-* / X-Product-Version 的取值）。
     *
     * 默认留空 = 桥按本机已安装的 WorkBuddy 桌面端自动探测版本，并按官方
     * 桌面/CLI 形状发请求（目录通道决定模型列表，聊天通道由内置 CLI 发出）。
     * 只有探测不到或需要逃生时才在 .env 里显式覆盖；改完重启桥生效。
     */
    identity: env.WORKBUDDY_IDENTITY || '',
    appVersion: env.WORKBUDDY_APP_VERSION || '',
    cliVersion: env.WORKBUDDY_CLI_VERSION || '',
    ideVersion: env.WORKBUDDY_IDE_VERSION || '',
    ideName: env.WORKBUDDY_IDE_NAME || '',
  },
  dashboard: {
    host: '127.0.0.1',
    port: portEnv('DASHBOARD_PORT', 8792),
    /**
     * 控制台启动时自动拉起桥。默认开启，这是"双击即用"的关键——
     * 用户不需要知道桥和面板是两个东西，更不需要手动分开启动。
     */
    autoStartBridge: env.DASHBOARD_AUTO_START_BRIDGE !== '0',
    /**
     * 监听成功后自动打开浏览器。由 启动.cmd 置 1；
     * 地址取 dashboard.url（即 .env 里 DASHBOARD_PORT 生效后的真实地址），
     * 因此改端口后不会再打开一个空页面。
     */
    openBrowser: env.DASHBOARD_OPEN_BROWSER === '1',
    /**
     * 闲置多久自动退出（毫秒，0 = 不退出）。
     *
     * 插件在 dsh 里拉起控制台后会常驻 80+MB，但多数时间没人看数据 —— 所以插件
     * 启动控制台时默认注入 10 分钟；手动 `node dashboard/server.mjs` 不设这个
     * 变量就不退出，行为与以前一致。页面打开期间每 2 秒的 `/api/identity`
     * 轮询天然保活，只有页面/数据请求都停了才会计时。
     */
    idleExitMs: numEnv('DASHBOARD_IDLE_EXIT_MS', 0, { min: 0 }),
    /**
     * Web 控制台侧的限流自动切号（0 = 关闭，默认）。
     *
     * 同一账号同一模型在 10 分钟内被上游最终 429 达到 N 次后，控制台会按「账号」
     * 页的顺序切到下一个可用桌面账号（写 .state.json 并重启桥）。仅对桌面来源
     * 生效；会切换钱包，默认关闭，只在显式配置时启用。dsh 插件用户应改用插件
     * 配置 `accountFailoverAfter`，不要两边同时开。
     */
    accountFailoverAfter: numEnv('WORKBUDDY_ACCOUNT_FAILOVER_AFTER', 0, { min: 0 }),
    /**
     * 多号协同策略：'dispatch'（并发/多会话协同分摊，开启自动换号后默认）| 'failover'（仅异常换号）| 'off'。
     */
    poolMode: ['off', 'failover', 'dispatch'].includes(String(env.WORKBUDDY_POOL_MODE || '').trim().toLowerCase())
      ? String(env.WORKBUDDY_POOL_MODE || '').trim().toLowerCase()
      : '',
  },
  workbuddy: {
    /*
     * 与 dsh 路径切面同一个理由：探测可能扫盘 / 起 PowerShell（非标准安装
     * 位置下实测数秒），不能在 import 那一刻就付这笔钱。用 getter 让真正
     * 需要路径的调用方（拉桥、doctor）在用到时才算。
     */
    get exe() { return resolveWorkBuddyExe(); },
    get authFile() { return resolveAuthFile(); },
    /** 所有可能放着登录文件的目录（新版共享目录优先，旧版平台目录兜底）。 */
    get authDirs() { return authDirs(); },
    /*
     * 第二条凭据来源（插件登录）。凭据由桥自己保管：
     *   - source：auto（桌面端优先，本地不可用时回退插件）/ desktop / plugin / api-key
     *   - store ：dpapi（Windows 加密落盘）/ file（非 Windows 默认：文件密钥 +
     *             AES-GCM 落盘，重启/更新插件不用重登）/ memory（不落盘）
     *   - dir   ：凭据目录；默认在用户目录下，与仓库/插件目录无关
     */
    // 空串 = 不锁定；由桥按 auto + 运行时/持久化选择决定。只有显式设置才注入，
    // 否则会把 UI 里的来源切换当成"被环境变量锁定"而拒绝。
    credentialSource: env.WORKBUDDY_CREDENTIAL_SOURCE || '',
    credentialStore: env.WORKBUDDY_CREDENTIAL_STORE || (process.platform === 'win32' ? 'dpapi' : process.platform === 'darwin' ? (existsSync('/usr/bin/security') ? 'keychain' : 'file') : 'file'),
    /*
     * 默认跟着数据目录走（`runtimeDataDir()/credentials`）：
     * 以前写死 `~/.workbuddy-bridge/credentials`，而桥自己默认用
     * `join(WORKBUDDY_DATA_DIR, 'credentials')` —— 设了自定义数据目录但没单独
     * 设凭据目录时，控制台拉起的桥与插件/独立启动的桥会读两套不同的凭据目录。
     * 未设 WORKBUDDY_DATA_DIR 时默认值仍等价 `~/.workbuddy-bridge/credentials`。
     * 旧位置里的凭据由桥启动时的迁移逻辑搬到新位置（见 workbuddy-bridge.mjs）。
     */
    credentialDir: env.WORKBUDDY_CREDENTIAL_DIR || join(runtimeDataDir(), 'credentials'),
    loginRegion: env.WORKBUDDY_LOGIN_REGION || 'cn',
  },
  /**
   * dsh 的路径切面。
   *
   * ⚠️ 这四个都是 **getter**，不是普通属性 —— 刻意如此。
   * 原先它们在 import 那一刻就算成常量，于是「先 import 再设 `DSH_HOME`」
   * （最自然的写法：测试这么做，`启动.cmd` 这类脚本也可能先加载再补环境）
   * 会**静默失效**：用户以为 dsh 配置改到了别处，实际还在 `~/.dsh`。
   * 而写 dsh 配置是**会动用户文件的**（往里加模型路由），认错地方就可能
   * 往真实 profile 里写东西。
   *
   * 用 getter 而不是把 44 处消费点全改成函数调用：消费点全是普通属性读取，
   * getter 让它们一行都不用动，也不会漏掉某一处。
   */
  dsh: {
    get home() {
      const explicit = env.DSH_HOME;
      // 空白值不能当成路径（`DSH_HOME="   "` 会拼出一个叫 "   " 的目录）
      if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
      return join(homedir(), '.dsh');
    },
    get runtime() { return resolveDshRuntime(); },
    get desktopVersion() { return dshDesktopVersion(); },
    get settingsPath() { return join(config.dsh.home, 'settings.yaml'); },
    get credentialsPath() { return join(config.dsh.home, '.credentials.yaml'); },
    /**
     * 目标 profile 目录。
     *
     * 优先级：`DSH_PROFILE_DIR`（直接指定目录）> `DSH_PROFILE`（profile 名）>
     * 自动探测（见 {@link detectDshProfile}）。用户把插件装在 `web` / `acp` 等
     * 非 desktop profile 时，写死 desktop 会让诊断误报「模型路由/凭据引用缺失」。
     */
    get profileDir() {
      const explicitDir = env.DSH_PROFILE_DIR;
      if (typeof explicitDir === 'string' && explicitDir.trim()) return explicitDir.trim();
      const explicitName = env.DSH_PROFILE;
      if (typeof explicitName === 'string' && explicitName.trim()) {
        return join(config.dsh.home, 'profiles', explicitName.trim());
      }
      return detectDshProfile(config.dsh.home).dir;
    },
    /** 当前选中的 profile 名（展示/诊断用；`DSH_PROFILE_DIR` 时取目录末级名）。 */
    get profile() {
      const explicitDir = env.DSH_PROFILE_DIR;
      if (typeof explicitDir === 'string' && explicitDir.trim()) return basename(explicitDir.trim());
      const explicitName = env.DSH_PROFILE;
      if (typeof explicitName === 'string' && explicitName.trim()) return explicitName.trim();
      return detectDshProfile(config.dsh.home).name;
    },
  },
  paths: {
    root: ROOT,
    data: runtimeDataDir(),
    bridgeScript: join(ROOT, 'bridge', 'workbuddy-bridge.mjs'),
    bridgeLog: join(ROOT, 'bridge', 'bridge.log'),
    bridgeToken: BRIDGE_TOKEN_PATH,
    dashboardPublic: join(ROOT, 'dashboard', 'public'),
  },
};

/*
 * 连接用的主机名：监听地址是通配地址（0.0.0.0 / ::）时本机客户端要连回环，
 * 不能拿通配地址当目标（Windows 上连 0.0.0.0 会失败）。
 */
const BRIDGE_CONNECT_HOST = config.bridge.host === '0.0.0.0' || config.bridge.host === '::'
  ? '127.0.0.1'
  : config.bridge.host;
config.bridge.url = `http://${BRIDGE_CONNECT_HOST}:${config.bridge.port}`;
config.bridge.chatUrl = `${config.bridge.url}/v1/chat/completions`;
config.bridge.modelsUrl = `${config.bridge.url}/v1/models`;
config.bridge.healthUrl = `${config.bridge.url}/health`;
config.dashboard.url = `http://${config.dashboard.host}:${config.dashboard.port}`;

/*
 * `config.dsh` 的 settingsPath / credentialsPath / profileDir 是**在对象里声明的 getter**
 * —— 不在这里赋值。早先的写法是在这里 `= join(config.dsh.home, …)` 一次性算好，
 * 那样 `DSH_HOME` 在 import 之后再改就失效了（见 dsh getter 上的注释）。
 */

/**
 * 生成给桥进程用的环境变量（保持与桥读取的变量名一致）。
 *
 * @param {{ authFile?: string, credentialDir?: string, scopedAccounts?: boolean, autoCheckin?: boolean, followAuthFile?: string, followUid?: string, poolMode?: string, poolExcludedUids?: string[] | string, poolStrategy?: string, poolRules?: Record<string, any> | string }} [overrides] 运行时覆盖：
 *   `authFile` 用于多账号切换；`credentialDir` 隔离插件凭据 `active.json` 指针；
 *   `scopedAccounts` 让桥只认本桥生效凭据与同区域登录态（多桥模式下桥1 也要开启，
 *     否则签到/账号枚举会把已退出、放到别的桥上的国际版登录文件重新捡回来）；
 *   `followAuthFile`/`followUid` 让桥在桌面端换号后自动跟随桌面登录文件（issue #6），
 *   `autoCheckin` 来自 `.state.json` 的 `checkin.auto`
 *   ——桥侧的开关**要重启桥才生效**，所以这里只能启动时注入一次。
 */
export function bridgeEnv(overrides = {}) {
  return {
    ...process.env,
    // 控制台本身由 Electron 宿主（DSH Desktop）拉起时，确保桥子进程也始终以 Node 模式运行（issue #45）。
    ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    WORKBUDDY_HOST: config.bridge.host,
    WORKBUDDY_PORT: String(config.bridge.port),
    WORKBUDDY_DATA_DIR: config.paths.data,
    WORKBUDDY_LOCAL_TOKEN: config.bridge.token,
    WORKBUDDY_ANTHROPIC_MODEL: config.bridge.anthropicModel,
    WORKBUDDY_ANTHROPIC_FAST_MODEL: config.bridge.anthropicFastModel,
    WORKBUDDY_RESPONSES_MODEL: config.bridge.responsesModel,
    WORKBUDDY_RESPONSES_FAST_MODEL: config.bridge.responsesFastModel,
    // 出站身份：默认不注入，让桥按本机桌面端自动探测；只有显式配置时才覆盖。
    ...(config.bridge.identity ? { WORKBUDDY_IDENTITY: config.bridge.identity } : {}),
    ...(config.bridge.appVersion ? { WORKBUDDY_APP_VERSION: config.bridge.appVersion } : {}),
    ...(config.bridge.cliVersion ? { WORKBUDDY_CLI_VERSION: config.bridge.cliVersion } : {}),
    ...(config.bridge.ideVersion ? { WORKBUDDY_IDE_VERSION: config.bridge.ideVersion } : {}),
    ...(config.bridge.ideName ? { WORKBUDDY_IDE_NAME: config.bridge.ideName } : {}),
    WORKBUDDY_RATE_LIMIT_RPM: String(config.bridge.rateLimitRpm),
    WORKBUDDY_RATE_LIMIT_MIN_INTERVAL_MS: String(config.bridge.rateLimitMinIntervalMs),
    WORKBUDDY_RATE_LIMIT_MODE: config.bridge.rateLimitMode,
    WORKBUDDY_FAILOVER_MAX_HOPS: String(config.bridge.failoverMaxHops),
    WORKBUDDY_RENEW_LEAD_MS: String(config.bridge.renewLeadMs),
    WORKBUDDY_RENEW_MAX_LEAD_MS: String(config.bridge.renewMaxLeadMs),
    /*
     * 自动换号阈值：总是显式注入当前内存值（包括 0 = 关）。
     * 不注入时桥子进程只能拿到启动时 `...process.env` 里的旧值（若当时 .env 已加载），
     * 用户在控制台改了阈值后重启桥仍拿旧值；改成 0 时旧的 process.env 值还会赖着不走。
     */
    WORKBUDDY_ACCOUNT_FAILOVER_AFTER: String(config.dashboard.accountFailoverAfter),
    ...(() => {
      const pm = overrides.poolMode !== undefined ? overrides.poolMode : config.dashboard.poolMode;
      return pm ? { WORKBUDDY_POOL_MODE: String(pm) } : {};
    })(),
    ...(() => {
      const raw = overrides.poolExcludedUids !== undefined
        ? (Array.isArray(overrides.poolExcludedUids) ? overrides.poolExcludedUids.join(',') : String(overrides.poolExcludedUids || ''))
        : (env.WORKBUDDY_POOL_EXCLUDE_UIDS || '');
      return raw ? { WORKBUDDY_POOL_EXCLUDE_UIDS: raw } : {};
    })(),
    ...(() => {
      const st = overrides.poolStrategy !== undefined ? String(overrides.poolStrategy || '').trim().toLowerCase() : String(env.WORKBUDDY_POOL_STRATEGY || '').trim().toLowerCase();
      return (st === 'smart' || st === 'manual') ? { WORKBUDDY_POOL_STRATEGY: st } : {};
    })(),
    ...(() => {
      const rl = overrides.poolRules !== undefined
        ? (typeof overrides.poolRules === 'string' ? overrides.poolRules : JSON.stringify(overrides.poolRules || {}))
        : (env.WORKBUDDY_POOL_RULES || '');
      return rl && rl !== '{}' ? { WORKBUDDY_POOL_RULES: rl } : {};
    })(),
    // 局域网模式要一并告诉桥（桥侧用它放行本机网卡 Origin 并打印手机地址）
    ...(LAN_MODE ? { WORKBUDDY_LAN: '1' } : {}),
    WORKBUDDY_ACTIVE_ALERT_MS: String(config.bridge.activeAlertMs),
    // 空值不注入：让桥自己按「未配置」处理（等价于默认 curated），
    // 避免 `.env` 里写了个空行就把桥侧判据喂成空串。
    ...(config.bridge.modelsDefault ? { WORKBUDDY_MODELS_DEFAULT: config.bridge.modelsDefault } : {}),
    WORKBUDDY_CLIENT_KEYS: config.bridge.clientKeys,
    /*
     * 自动探测到的默认登录文件**不注入**：桥自己按同一套 AUTH_DIRS 顺序解析，
     * 并在共享目录重新出现活动文件时自动从旧目录副本切回（issue #44）。若在这里
     * 把启动那一刻探测到的旧路径写进 WORKBUDDY_AUTH_FILE，桥会把它当成用户显式
     * 钉住的快照，永远不再切回。只透传真正显式指定的值（环境变量/.env/面板快照）。
     */
    ...(overrides.authFile || env.WORKBUDDY_AUTH_FILE
      ? { WORKBUDDY_AUTH_FILE: overrides.authFile || env.WORKBUDDY_AUTH_FILE }
      : {}),
    // 钉住某个账号快照时，再告诉桥"桌面端当前登录文件 + 钉住时的账号 uid"：
    // 桌面端换号后桥自动跟随，避免面板一直显示旧账号。
    ...(overrides.followAuthFile ? { WORKBUDDY_AUTH_FILE_FOLLOW: overrides.followAuthFile } : {}),
    ...(overrides.followUid ? { WORKBUDDY_AUTH_FOLLOW_UID: overrides.followUid } : {}),
    ...(env.WORKBUDDY_CONTEXT_WINDOW ? { WORKBUDDY_CONTEXT_WINDOW: env.WORKBUDDY_CONTEXT_WINDOW } : {}),
    ...(config.workbuddy.credentialSource ? { WORKBUDDY_CREDENTIAL_SOURCE: config.workbuddy.credentialSource } : {}),
    ...(process.platform === 'win32' || env.WORKBUDDY_CREDENTIAL_STORE
      ? { WORKBUDDY_CREDENTIAL_STORE: config.workbuddy.credentialStore }
      : {}),
    WORKBUDDY_CREDENTIAL_DIR: overrides.credentialDir || config.workbuddy.credentialDir,
    ...(overrides.scopedAccounts ? { WORKBUDDY_BRIDGE_SCOPED_ACCOUNTS: '1' } : {}),
    WORKBUDDY_LOGIN_REGION: config.workbuddy.loginRegion,
    // 探测不到时不注入空值 —— 桥会用自己的同款探测重新定位，而不是把
    // 一个空串当成"显式指定的路径"。
    ...(config.workbuddy.exe ? { WORKBUDDY_APP_EXECUTABLE: config.workbuddy.exe } : {}),
    WORKBUDDY_LOG: env.WORKBUDDY_LOG || '1',
    // 默认开；只有显式 false 才关
    WORKBUDDY_AUTO_CHECKIN: overrides.autoCheckin === false ? '0' : '1',
  };
}

export default config;
