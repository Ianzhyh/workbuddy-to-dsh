/**
 * dsh-plugin-workbuddy —— 宿主端。
 *
 * 分工（插件 + 控制台的结合方式）：
 *   插件  = 引擎：原生模型路由、桥与控制台的生命周期、工具、命令、入口
 *   控制台 = 界面：逐条请求、趋势图、账号切换、CSV、签到、诊断（它本来就更全）
 *
 * 具体做这些事：
 *
 *   1. 桥的生命周期归插件管：启动时复用已在跑的桥，没跑就按配置拉起
 *      （桥仍是**独立进程**，控制台与其它 OpenAI 客户端照旧可用）；
 *   2. 控制台也一起管：复用/拉起 `dashboard/server.mjs`，让它常驻，
 *      这样 dsh 里一个链接就能进完整的控制台；
 *   3. 用 `ctx.llm.registerAdapter(['workbuddy'], adapter)` 注册一条原生路由：
 *      模型直接出现在 dsh 的模型选择器里，**不再需要**改 settings.yaml，
 *      也不再依赖 llm-pi-ai 那一行；
 *   4. 注册模型可见的工具（状态 / 模型 / 用量 / 签到 / 搜索 / 视频 / 图片 / 启停桥）；
 *   5. 注册 `/workbuddy` 斜杠命令，人可以直接在输入框里操作；
 *   6. 挂一组 `/workbuddy/*` 同源 HTTP 路由，给 dsh 里的入口页当数据面；
 *   7. 首次启动时把旧的 `llm-pi-ai.providers.workbuddy` 手写路由清理掉
 *      （先备份），否则两条路由会撞名。
 *
 * 这个文件刻意**不 import 任何 `@deepseek-ai/*` 包**：profile 的 node_modules
 * 里解析不到它们，而 llm 服务的注册路径也不要求适配器继承 LlmAdapter
 * （只调用 providerInfo / providerRetryPolicy，没有 instanceof 检查）。
 */

import {
  existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync, unlinkSync, renameSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BridgeClient, BridgeSupervisor, BRIDGE_SCRIPT_REL } from './bridge.mjs';
import { ConsoleSupervisor } from './console.mjs';
import { describePoolPlan, failoverSignal, pickAccountFailoverTarget, pickFailoverTarget } from '../vendor/lib/failover.mjs';
import { annotateAccountUpstreamHealth } from '../vendor/lib/account-visibility.mjs';
import { annotateAccountsHealth } from '../vendor/lib/account-health.mjs';
import {
  readProjectEnv,
  readProjectEnvReport,
  updateProjectEnv,
  formatEnvSourceReport,
  formatRejectedEnvWarning,
  formatDotenvSensitiveWarning,
} from '../vendor/lib/env-file.mjs';
import { detectDshProfile } from '../vendor/lib/find-dsh.mjs';
export { readProjectEnv };
/*
 * 用量上限（跨账号）的收集 / 合并 / 恢复时间兜底 —— **与控制台共用一份实现**。
 *
 * 这两个前端是"一个后端、两个前端"，同一件事各写一遍必然漂移：控制台说
 * 「额度已用尽」而面板说「没有账号触顶」，用户只能两边都信不了。规则（谁算
 * credits、空 resetAt 不能覆盖、三层兜底、7 天清理）全部在 lib/limits.mjs 里，
 * 这里只负责把桥的数据喂给它、把路径告诉它。
 */
import {
  parseResetFromText as sharedParseResetFromText,
  readLimitHistoryFile,
  writeLimitHistoryFile,
  collectLimitItems,
  mergeLimitHistory,
  listLimitHistory,
  backfillResetTimes,
} from '../vendor/lib/limits.mjs';
import { WorkBuddyAdapter, CODE, imageRequestTargetFor } from './adapter.mjs';
import { toDirectory, pickDefaultModel } from './models.mjs';
import { createTools } from './tools.mjs';
import { createRouteTable, mountRoutes } from './routes.mjs';
import { createPluginUpdater } from './plugin-update.mjs';
import { createModelPrefsSync } from './model-prefs-sync.mjs';
import { runNativeImportRequest } from './native-import.mjs';
import {
  configureWorkBuddyWebSearch,
  decideWebSearchAutoSetup,
  deriveSearchChannel,
  deriveWebSearchReadiness,
  deriveWebSearchStatus,
  hasExplicitSearchOverride,
  looksLikeManagedSearchConfig,
  markWorkBuddyWebSearchOptOut,
  readWebSearchConfig,
  resetWorkBuddyWebSearchOverrides,
  restoreWorkBuddyWebSearch,
  SEARCH_CHANNEL_BRIDGE,
  snapshotWorkBuddyWebSearch,
  switchWorkBuddyWebSearchToDeepSeek,
  verifyWorkBuddyWebSearch,
} from './web-search-config.mjs';
import { cleanLegacyRoutes, detectLegacyRoutes } from './legacy.mjs';
import { PLUGIN_PACKAGE_NAMES } from './packageNames.mjs';
import { registerDshGo } from './dsh-go.js';

export const name = 'workbuddy';
/** 硬依赖 llm：没有它就没有「原生路由」这件事，插件保持不激活比半激活好。 */
export const inject = ['llm'];

const PLUGIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(PLUGIN_DIR, 'package.json'), 'utf8')).version || '';
  } catch {
    return '';
  }
})();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 有界等待：最多等 promise（或 ms 毫秒），超时后照常往下走。
 *
 * 超时器**不能 unref**：等待期间它就是唯一活着的句柄，unref 会让纯等待的
 * 进程提前退出，promise 永远悬空（Node 22 的测试子进程里实测会直接
 * `Promise resolution is still pending but the event loop has already resolved`）。
 * 正常完成时在 finally 清掉定时器，不会多留 80ms/1.5s。
 */
async function waitAtMost(promise, ms) {
  let timer;
  try {
    await Promise.race([
      promise,
      new Promise((resolve) => { timer = setTimeout(resolve, ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 面板偏好的**稳定位置**：`<DSH_HOME>/workbuddy-model-prefs.json`。
 *
 * 旧版本写在插件目录旁（安装形态下是 profile 的 node_modules 内）。重装
 * 插件或清 pnpm 缓存会把那个文件一起抹掉，用户会静默回到官方默认（实测
 * 场景：面板里把 deepseek 调到 1M，重装后又变回 300K）。因此默认写
 * DSH_HOME；插件目录里的旧文件在读取时自动迁移过来。
 */
const MODEL_PREFS_PATH = join(
  process.env.DSH_HOME || join(homedir(), '.dsh'),
  'workbuddy-model-prefs.json',
);
/**
 * 旧位置（只读 + 迁移，不再作为首选写入位置）。
 *
 * 兼容已安装用户的旧文件：读取时若它比稳定位置新，就复制一份到 DSH_HOME；
 * 写入时仅在稳定位置不可写时才回退到这里（至少不让用户这次保存丢失）。
 */
const LEGACY_MODEL_PREFS_PATH = join(PLUGIN_DIR, '.model-prefs.json');
const modelPrefsPaths = () => [MODEL_PREFS_PATH, LEGACY_MODEL_PREFS_PATH];

/** 解析一份偏好文件；格式不对返回 null（由调用方继续尝试回退位置）。 */
function parseModelPrefs(raw) {
  const j = JSON.parse(raw);
  if (!j || typeof j !== 'object') return null;
  const paramsByModel = j.paramsByModel && typeof j.paramsByModel === 'object' && !Array.isArray(j.paramsByModel)
    ? j.paramsByModel
    : {};
  const hasDisplay = Array.isArray(j.visible) || j.hideAll === true || typeof j.includeUnofficial === 'boolean';
  // 每模型上下文预算（缺条目 = 跟随官方默认）
  const contextWindowByModel = {};
  if (j.contextWindowByModel && typeof j.contextWindowByModel === 'object' && !Array.isArray(j.contextWindowByModel)) {
    for (const [id, raw] of Object.entries(j.contextWindowByModel)) {
      const n = Number(raw);
      if (id && Number.isSafeInteger(n) && n > 0) contextWindowByModel[id] = n;
    }
  }
  // 只有"每个模型的默认参数"、没有显示偏好时也要能读回来
  if (!hasDisplay && !Object.keys(contextWindowByModel).length && !Object.keys(paramsByModel).length) return null;
  const visible = Array.isArray(j.visible) ? j.visible.map(String).filter(Boolean) : null;
  return {
    // visible=null 且 hideAll=false = 显示跟随配置（"恢复全部"就是写这个状态）
    visible,
    // 兼容旧文件：老面板的"全不选"写的也是空数组，且当时提示语承诺"全隐藏"
    hideAll: j.hideAll === true || (Array.isArray(j.visible) && visible.length === 0 && j.hideAll !== false),
    // 是否把"官方目录外"的模型也放进 dsh 选择器（默认 false）
    includeUnofficial: j.includeUnofficial === true,
    // 每模型上下文预算（缺条目 = 跟随官方默认/桥目录）
    contextWindowByModel,
    paramsByModel,
    /** 写入时刻：稳定位置与旧插件目录都有一份时取更新的那份。 */
    at: Number(j.at) || 0,
  };
}

/**
 * 从一组候选路径读取偏好（按 `at` 取最新），并在需要时把旧位置迁移到
 * 首个路径（稳定位置）。导出给测试用；生产调用 `readModelPrefs()`。
 *
 * **`visible: []` 与"没有偏好"必须分开**：前者是用户点了"全不选"，意思是
 * 一个都不显示；后者是"没设置过"，意思是全显示。旧实现把两者混为一谈，
 * 于是"全不选 → 保存"后 dsh 里反而全部还在。
 */
export function readModelPrefsFrom(paths) {
  let best = null;
  let bestFile = '';
  for (const file of paths) {
    if (!existsSync(file)) continue;
    try {
      const parsed = parseModelPrefs(readFileSync(file, 'utf8'));
      if (!parsed) continue;
      // 两处都有一份时（旧插件目录 + 新 DSH_HOME），按写入时刻取更新的一份。
      if (!best || (parsed.at || 0) > (best.at || 0)) {
        best = parsed;
        bestFile = file;
      }
    } catch { /* 损坏：尝试下一个位置 */ }
  }
  if (best && bestFile !== paths[0]) {
    /*
     * 旧位置（插件目录）的偏好更新：复制到稳定位置。重装/清缓存后旧文件
     * 会消失，但稳定位置的副本还在，用户不会静默回到默认值。
     * 迁移失败不阻断读取：本次仍用旧文件，下次再试。
     */
    try {
      writeModelPrefsTo([paths[0]], best);
    } catch (error) {
      console.warn(`[workbuddy] 模型偏好迁移到 ${paths[0]} 失败：${error?.message || error}`);
    }
  }
  return best;
}

/**
 * 写入一组候选路径（首个成功即返回）。
 * 导出给测试用；生产调用 `writeModelPrefs()`。
 * `prefs === null` = 清除偏好（删除所有候选文件）。
 */
export function writeModelPrefsTo(paths, prefs) {
  if (prefs === null) {
    for (const file of paths) {
      try { if (existsSync(file)) unlinkSync(file); } catch { /* 尽力清理 */ }
    }
    return;
  }
  const paramsByModel = prefs?.paramsByModel && typeof prefs.paramsByModel === 'object' ? prefs.paramsByModel : {};
  const visible = Array.isArray(prefs?.visible) ? prefs.visible.map(String).filter(Boolean) : null;
  const hideAll = prefs?.hideAll === true;
  const includeUnofficial = prefs?.includeUnofficial === true;
  const contextWindowByModel = {};
  const rawContext = prefs?.contextWindowByModel;
  if (rawContext && typeof rawContext === 'object' && !Array.isArray(rawContext)) {
    for (const [id, raw] of Object.entries(rawContext)) {
      const n = Number(raw);
      if (id && Number.isSafeInteger(n) && n > 0) contextWindowByModel[id] = n;
    }
  }
  // 显示"未设置"且没有每模型参数/上下文预算 → 没有可存的东西，删文件更干净
  if (visible === null && !hideAll && !includeUnofficial
    && !Object.keys(contextWindowByModel).length && !Object.keys(paramsByModel).length) {
    for (const file of paths) {
      try { if (existsSync(file)) unlinkSync(file); } catch { /* 尽力清理 */ }
    }
    return;
  }
  const body = `${JSON.stringify({ visible, hideAll, includeUnofficial, contextWindowByModel, paramsByModel, at: Date.now() }, null, 2)}\n`;
  let firstError = null;
  for (const file of paths) {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, body, 'utf8');
      return;
    } catch (error) {
      if (!firstError) firstError = error;
    }
  }
  throw new Error(`模型显示设置无法落盘：${firstError?.message || '未知原因'}`);
}

/** 读取面板偏好（稳定位置优先，旧位置自动迁移）。 */
export function readModelPrefs() {
  return readModelPrefsFrom(modelPrefsPaths());
}

/** 写偏好（稳定位置优先，失败才回退旧位置；两处都失败会抛错）。 */
export function writeModelPrefs(prefs) {
  return writeModelPrefsTo(modelPrefsPaths(), prefs);
}

/**
 * 读控制台写下的账号钉住状态（`.state.json`）。
 *
 * 插件与插件自带控制台共用同一个项目根；面板「切换账号」写的是这里。
 * 插件拉起桥时必须带上同一份 `authFile` + 桌面 UID，否则会出现：
 * 控制台按 A 账号启动、dsh 重启后插件按默认文件启动 —— 两边各服务一个账号。
 *
 * 只读两个字段，**不写**这份文件（它的唯一写者是控制台）。
 */
/**
 * 运行期数据目录。不要放安装目录：pnpm 换 tgz/重装会整个换掉，账号钉住、
 * 账本、本地令牌都会丢。默认 `~/.workbuddy-bridge`；`WORKBUDDY_DATA_DIR` 可覆盖。
 *
 * 与 `config.mjs` 的分工：那边在 import 时把项目根 `.env` 的普通键与允许的敏感配置合进
 * `process.env`；插件不这么做（`.env` 里可能有密钥，不该进 dsh 进程环境）。`apply()` 会把
 * `.env` 过滤后的副本放进 `projectEnvView`（危险键已拒绝，敏感配置启动时警告来源），
 * 这里同时查两处；真实进程环境变量同名时优先。
 *
 * 相对路径按项目根解析：`WORKBUDDY_DATA_DIR=./data` 在控制台（cwd=项目根）与
 * 插件里的含义必须一致；dsh 的 cwd 不一定是项目根，所以不能交给调用方 cwd。
 */
let projectEnvView = {};
let activeProjectRoot = '';
function resolveDataPath(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return '';
  return isAbsolute(text) ? text : resolve(activeProjectRoot || process.cwd(), text);
}
function lookupProjectEnv(key) {
  const fromProcess = process.env[key];
  if (fromProcess !== undefined && fromProcess !== '') return fromProcess;
  return projectEnvView[key];
}
function runtimeDataDir() {
  const explicit = lookupProjectEnv('WORKBUDDY_DATA_DIR');
  if (typeof explicit === 'string' && explicit.trim()) return resolveDataPath(explicit);
  return join(homedir(), '.workbuddy-bridge');
}

/**
 * 上次成功积分缓存（跨进程重启）的落盘位置。
 * 只存展示所需的 quota 值与取得时刻/账号，不含任何令牌；文件坏了当没有。
 */
function quotaCachePath() {
  return join(runtimeDataDir(), 'quota-cache.json');
}

function readPersistedQuotaCache() {
  try {
    const raw = JSON.parse(readFileSync(quotaCachePath(), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const at = Number(raw.at);
    const value = raw.value;
    if (!Number.isFinite(at) || at <= 0 || !value || typeof value !== 'object') return null;
    const account = typeof raw.account === 'string' && raw.account ? raw.account : null;
    return { at, value, account };
  } catch {
    return null;
  }
}

function writePersistedQuotaCache(cache) {
  if (!cache || !cache.value || !Number.isFinite(cache.at) || cache.at <= 0) return;
  const file = quotaCachePath();
  let tmp = '';
  try {
    mkdirSync(dirname(file), { recursive: true });
    tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    writeFileSync(tmp, JSON.stringify({
      version: 1,
      at: cache.at,
      value: cache.value,
      account: cache.account || null,
    }), 'utf8');
    renameSync(tmp, file);
  } catch {
    if (tmp) { try { unlinkSync(tmp); } catch { /* 清临时文件失败不影响 */ } }
  }
}

function clearPersistedQuotaCache() {
  try { unlinkSync(quotaCachePath()); } catch { /* 文件本来就不存在等 */ }
}

/**
 * 用量上限历史的**落盘**路径。
 *
 * 为什么必须落盘：这张表是"哪个账号的哪个模型用完了"的**唯一**记录 ——
 * 桥的 `rateLimit` 是进程内的，重启即清；插件自己的 `state.limitHistory`
 * 如果也只放内存，用户"重进应用"（dsh 重启）后整张卡就空了。
 * 那正是这张卡存在的意义所在（跨账号、跨重启都能看到）。
 */
export function limitHistoryPath() {
  return join(runtimeDataDir(), 'limit-history.json');
}

/**
 * 从磁盘读回上限历史。
 *
 * 实际实现已抽到共享模块 `../vendor/lib/limits.mjs`（控制台读同一份文件、
 * 用同一套过期过滤），这里只负责给出路径。容忍一切异常：文件不存在、被手改成
 * 坏 JSON、权限不对 —— 都当成"还没有历史"，绝不能因为一个缓存文件让插件启动失败。
 */
export function readLimitHistory() {
  return readLimitHistoryFile(limitHistoryPath());
}

/**
 * 把上限历史写回磁盘（尽力而为）。
 *
 * 不抛出：这是缓存，写不进去（磁盘满 / 只读目录）只会让下次重启后看不到历史，
 * 不该影响正在进行的任何操作。共享模块用「同目录唯一临时文件 + rename」，
 * 因为**控制台进程也会写这份文件**（两个前端一个后端，两边都要看到同一个结论）。
 */
export function writeLimitHistory(map) {
  writeLimitHistoryFile(limitHistoryPath(), map);
}

/**
 * 恢复时间解析 —— 实现已抽到共享模块 `../vendor/lib/limits.mjs`（控制台与插件
 * 用同一份，否则两边对同一句报错会给出不同结论）。
 *
 * 为什么需要它：桥只在当前账号的 `/health.rateLimit` 里带 `resetAt`，跨账号
 * 那条查不到；但报错原文里其实写着恢复时刻，两种写法都出现过：
 *
 *   `（恢复时间 2026-11-14T11:07:27.000Z）`   ← 桥自己拼的 ISO
 *   `恢复时间 2026-11-14 11:07:27`            ← 上游给的墙钟
 *   `2026-11-14T11:07:27+08:00`               ← 带偏移
 *
 * 桥的 `parseResetWallClock` 只认「带秒的日期时间 + 可选 UTC 偏移」，遇到
 * 纯 ISO 的 `…Z` 会按区域猜偏移（对 `Z` 会算错）。所以面板侧自己实现一份：
 * **只认明确写出来的偏移**；没有偏移就按本机时区理解（面板与桥同机）。
 *
 * 返回 epoch ms；解析不出或明显超范围（已过去 / 30 天后）返回 0 —— 不编造。
 */
export const parseResetFromText = sharedParseResetFromText;

/**
 * 读取桥的账号钉住状态；旧版在安装目录 `.state.json`，首次读取时迁移到
 * 数据目录（只复制，不删除，保留回滚余地）。
 */
function stateFilePath(projectRoot) {
  const explicit = lookupProjectEnv('WORKBUDDY_STATE_FILE');
  if (explicit) return resolveDataPath(explicit);
  const target = join(runtimeDataDir(), 'state.json');
  // 新版数据目录优先；还没迁移过就读旧安装目录（只读，不复制）。
  if (existsSync(target)) return target;
  return join(projectRoot || PLUGIN_DIR, '.state.json');
}

function readBridgeAccountState(projectRoot) {
  const file = stateFilePath(projectRoot);
  if (!file) return { authFile: '', desktopUid: '' };
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    return {
      authFile: typeof state?.authFile === 'string' ? state.authFile : '',
      desktopUid: typeof state?.authFileDesktopUid === 'string' ? state.authFileDesktopUid : '',
      // 自动签到的唯一用户设置存在 .state.json；插件没显式配 autoCheckin 时要跟随它，
      // 否则面板关了、插件拉起的桥仍按默认开启，出现“关了还签”。
      auto: typeof state?.checkin?.auto === 'boolean' ? state.checkin.auto : undefined,
    };
  } catch {
    return { authFile: '', desktopUid: '', auto: undefined };
  }
}

/**
 * 本地回环令牌的持久化位置。
 *
 * 为什么需要它：插件启动桥时会**显式注入** `WORKBUDDY_LOCAL_TOKEN`，所以
 * 令牌值从哪来决定了安全强度。历史默认值是硬编码的 `wb-local-bridge` ——
 * 一个公开口令，本机任何程序（包括网页里的脚本，只要绕开 Origin 检查）
 * 都能用它白嫖账号配额。改成随机生成后又带来新问题：**每次重启都换值**，
 * 用户已经填进客户端的密钥就全失效了。两难只能靠落盘解决：
 * 首次随机生成 → 存这里 → 后续复用同一个值。
 *
 * 权限：**只有当前用户可读**。POSIX 上靠 `mode: 0o600`，Windows 上 `mode` 无效，
 * 由 `hardenBridgeTokenFile()` 用 icacls 收紧 —— 别只看那一行 `mode` 就以为安全了。
 * 文件里是本地回环口令，泄漏不等于泄漏上游
 * 凭据，但也没有理由让同机其它用户读到。
 */
const LEGACY_BRIDGE_TOKEN_PATH = join(PLUGIN_DIR, '.bridge-token');
/**
 * 令牌路径**每次现算**：`WORKBUDDY_DATA_DIR`（真实环境变量或 .env 用户配置）要能影响它。
 * 写成模块级常量会在 import 那一刻定死，结果插件与会话/控制台各用一份令牌文件。
 */
const bridgeTokenPath = () => join(runtimeDataDir(), 'bridge-token');
const bridgeTokenFilePath = () => {
  const primary = bridgeTokenPath();
  if (existsSync(primary)) return primary;
  /*
   * 旧路径兜底只对**默认数据目录**生效：升级不该让用户重填密钥。用户显式
   * 指定了 `WORKBUDDY_DATA_DIR` 时应视为有意隔离（便携部署 / 测试 / 多实例），
   * 不能跨目录借一把旧令牌 —— 那会让"换目录"看起来没生效。
   */
  if (lookupProjectEnv('WORKBUDDY_DATA_DIR')) return primary;
  return existsSync(LEGACY_BRIDGE_TOKEN_PATH) ? LEGACY_BRIDGE_TOKEN_PATH : primary;
};

/** 读取已持久化的令牌；没有 / 读不通都返回 ''。旧路径只读兜底，不复制。 */
function readBridgeToken() {
  try {
    const text = readFileSync(bridgeTokenFilePath(), 'utf8').trim();
    // 同样的正则在仓库根的 `config.mjs:218` 还有一份 —— 改动时两处一起改，
    // 否则会出现「桥认、插件不认」的怪现象。
    return /^[A-Za-z0-9._-]{16,}$/.test(text) ? text : '';
  } catch { return ''; }
}

/**
 * 取本地回环令牌：env/config 显式给了就用给的，否则读盘，再否则**生成并落盘**。
 *
 * 用 `randomBytes` 而不是 `Math.random()`：后者不是密码学随机，令牌可预测
 * 就失去了「防同机误用」的意义。24 字节 base64url ≈ 192 位熵。
 */
function resolveLocalToken(rawToken) {
  const explicit = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (explicit) {
    /*
     * 令牌是配置显式给的 → 根本没落到磁盘上，也就没有「文件同机可读」这回事。
     * 必须**显式复位**这个状态：不复位的话它会是上一次调用的残留值，
     * 面板上就会报一个与当前配置不符的结论。
     */
    bridgeTokenHardenResult = { ok: true, code: 'skipped', reason: '令牌由配置显式给定，未落盘，无需加固' };
    return explicit;
  }
  const stored = readBridgeToken();
  if (stored) {
    bridgeTokenHardenResult = hardenBridgeTokenFile(); // 旧版本创建的文件权限是继承来的，这里补一次
    return stored;
  }
  const token = randomBytes(24).toString('base64url');
  try {
    const target = bridgeTokenPath();
    mkdirSync(dirname(target), { recursive: true });
    /*
     * `wx`：与 `config.mjs` 同款。控制台和插件可能同时首次启动，普通覆盖写会
     * 让两边各拿一把令牌（先起的桥对另一方 401）。抢输的进程回读赢家的值。
     */
    writeFileSync(target, `${token}\n`, { mode: 0o600, flag: 'wx' });
    bridgeTokenHardenResult = hardenBridgeTokenFile();
    return token;
  } catch (error) {
    if (error?.code === 'EEXIST') {
      const stored = readBridgeToken();
      if (stored) {
        bridgeTokenHardenResult = hardenBridgeTokenFile();
        return stored;
      }
    }
    /* 只读介质：本次运行用这个值，下次会换新的（用户需重填密钥） */
  }
  return token;
}

/**
 * 把令牌文件收成「只有当前用户能读」。
 *
 * **`writeFileSync({ mode: 0o600 })` 在 Windows 上不起作用**：那个 `mode` 只在
 * POSIX 上有意义，Windows 走 NTFS ACL，`mode` 基本被忽略。实测新建出来的文件
 * 继承目录权限，结果是 `Authenticated Users:(M)` + `Users:(RX)` ——
 * **同机任何用户都能读到令牌**。上面那句「权限：0600（仅本人可读）」在 Windows
 * 上是不成立的，这个函数才是让它成立的地方。
 *
 * 与 `config.mjs` 里那份是同一套做法（插件包不引用仓库根的 config，
 * 所以各自持有一份小实现，改动时两处要一起看）。
 * 尽力而为：拿不到就保持默认，绝不因此让插件启动失败 —— **但失败必须报出来**，
 * 见返回值。原先写成 `try { spawnSync(...) } catch {}`，等于没看结果：
 * `spawnSync` 失败**不抛异常**，它把失败放进 `r.error` / `r.status`。
 * 于是「icacls 没跑成」与「跑成了」在调用方看来一模一样，文件权限其实没收紧
 * 也没有任何地方会提到 —— 这类「静默失效」是本项目最该避免的。
 *
 * @returns {{ ok: boolean, code: 'ok'|'no-user'|'spawn-failed'|'icacls-failed'|'exception', reason?: string }}
 */
function hardenBridgeTokenFile() {
  try {
    if (process.platform !== 'win32') {
      chmodSync(bridgeTokenFilePath(), 0o600);
      return { ok: true, code: 'ok' };
    }
    const user = process.env.USERNAME || process.env.USER;
    if (!user) {
      return { ok: false, code: 'no-user', reason: 'USERNAME / USER 都为空，无法指定 ACL 主体' };
    }
    /*
     * 用 spawnSync 而不是 execSync：后者经 cmd.exe 且默认给 stdin 开管道，
     * 在 Windows 上必抛 EBUSY。
     *
     * `stdio[0]` 必须是 `'ignore'` —— **这条才是关键**。默认三个 `'pipe'` 时
     * stdin 也走管道，实测在本机每次调用都返回 `{ error: EBUSY }`：
     *   默认 stdio（stdin 管道）  → 22/22 失败
     *   `stdio[0]: 'ignore'`      → 0/22 失败
     * 也就是说「连打同一个可执行文件会 EBUSY」是误判，真正的触发条件是这个管道。
     */
    const r = spawnSync('icacls', [bridgeTokenFilePath(), '/inheritance:r', '/grant:r', `${user}:F`],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    if (r.error) {
      return { ok: false, code: 'spawn-failed', reason: `icacls 起不来：${r.error.code || r.error.message}` };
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
 * 最近一次令牌文件加固的结果。`resolveConfig()` 每次都会调 `resolveLocalToken()`，
 * 所以这个值随配置一起更新；`resolveConfig()` 把它作为 `localTokenHarden` 返回，
 * 让面板/诊断能说清「令牌文件到底有没有收紧」。
 */
let bridgeTokenHardenResult = { ok: false, code: 'exception', reason: '尚未执行（令牌由配置显式给定时会跳过）' };

/** 默认值集中在一处，README 与面板都读它。 */
export const DEFAULTS = {
  projectRoot: '',
  bridgeHost: '127.0.0.1',
  bridgePort: 8790,
  /**
   * 留空 = 首次运行生成随机令牌并持久化到 `.bridge-token`。
   *
   * **不要**在这里写死一个具体值：DEFAULTS 会被文档、面板、生成配置片段
   * 多处引用，写死等于把一个公开口令散播到所有地方 —— 这正是要修的问题。
   */
  localToken: '',
  nodePath: '',
  /** 登录文件：留空 = 交给桥自己探测（多账号时应显式指定）。 */
  authFile: '',
  /** 每日自动签到：undefined = 用桥的默认值（开）。 */
  autoCheckin: undefined,
  /**
   * 启动时自动把 dsh 的网页搜索接到 WorkBuddy（issue #7）。
   *
   * 只在「用户没显式选过后端」时生效；用户手写过 baseURL / key / provider
   * 就完全不碰。想永久关掉自动接入：点面板的「恢复接入前配置」，或把这里
   * 设为 false。
   */
  autoWebSearch: true,
  autoStart: true,
  autoStartTimeoutMs: 30_000,
  /**
   * 控制台默认**不随 dsh 启动**：它占 80+MB，而多数时间没人看数据。
   * 面板第一次取数（console-api 透传前会 ensure）或 `workbuddy console` 时
   * 按需拉起，闲置 `consoleIdleExitMs` 后自动退出。要恢复常驻设 true。
   */
  consoleAutoStart: false,
  /**
   * 插件拉起的控制台闲置多久自动退出（毫秒，0 = 常驻）。
   *
   * 控制台常驻 80+MB，而多数时间没人看数据；闲置后退出，下次面板取数或
   * `workbuddy console` 会再自动拉起。页面打开期间每 2 秒的 `/api/identity`
   * 轮询天然保活，只有页面/数据请求都停了才会计时。
   */
  consoleIdleExitMs: 10 * 60_000,
  /**
   * 账号限流自动切换（高级，默认关闭 = 0）：同一账号同一模型在 10 分钟内被
   * 上游 429 达到 N 次后，切到下一个可用账号。会切换钱包，只在显式配置时生效。
   *
   * ## 为什么默认关
   *
   * 换号是在"改写用户正在用的账号"。默认开会让用户在完全不知情的情况下被换号
   * —— 比如他正拿某个特定账号核对账单。这类动作必须显式开启。
   *
   * ## 取值语义
   *
   * 数字 = 阈值。「账号用量上限（6004/14018）」与「账号被风控（11140）」是
   * 账号级判定，一次即换，不需要累计；只有「瞬时 429」才累计到阈值。
   *
   * ## 与控制台同名开关的关系
   *
   * 控制台侧也有一份（它自己的 `config.mjs` 读 `WORKBUDDY_ACCOUNT_FAILOVER_AFTER`），
   * 两份判定复用同一个 `lib/failover.mjs`。**不要同时开**：各自有 60 秒冷却，
   * 同时开会在一次触顶里各换一次号，白换一次。
   */
  accountFailoverAfter: 0,
  consoleHost: '127.0.0.1',
  consolePort: 8792,
  provider: 'workbuddy',
  fallbackProvider: 'workbuddy-native',
  displayName: 'WorkBuddy',
  catalogTtlMs: 60_000,
  /** 设备码登录默认区域（cn / global）；桥侧也可用 WORKBUDDY_LOGIN_REGION 覆盖。 */
  loginRegion: 'cn',
  /**
   * 凭据来源：'' = 不锁定（桥默认 auto，UI 可切换）/ auto（软默认）/
   * desktop / plugin / api-key（后三者锁定）。
   * 只有显式配置时才注入 WORKBUDDY_CREDENTIAL_SOURCE —— 把默认 auto 注入过去
   * 没有意义，还会让"登录成功后切到插件"看起来像被环境变量挡住。
   */
  credentialSource: '',
  /** 凭据存储：'' = 平台默认（Windows dpapi，其余 file）；可显式写 dpapi / file / memory。 */
  credentialStore: '',
  /** 凭据目录：'' = 桥按用户目录推导；显式写则必须可写。 */
  credentialDir: '',
  /** 桥「已确认活着」结论的缓存时长（ensureReady 短路用）。对话失败会立即作废。 */
  bridgeAliveTtlMs: 5_000,
  modelAllow: [],
  modelDeny: [],
  /**
   * 给 agent 实际调用模型时的默认参数（对话测试面板另有独立的即时控制）。
   * undefined = 不下发该字段，交给上游默认 —— 刻意不猜：不同模型对
   * reasoning_effort 的接受度不同，硬发可能 400。
   */
  defaultMaxTokens: undefined,
  defaultTemperature: undefined,
  defaultReasoningEffort: undefined,
  /**
   * 空闲看门狗（毫秒，0 = 关）：只抓"上游多久没吐数据"，不看总时长，
   * 所以不会误杀长回答。默认 5 分钟 —— 与首字节超时互补，覆盖“流到一半停了”
   * 这种永久 loading；显式配 0 可关闭。
   */
  streamIdleTimeoutMs: 300_000,
  migrateLegacy: true,
  tools: true,
  commands: true,
  routes: true,
  panel: true,
  log: true,
};

/**
 * 毫秒配置：undefined/null → 默认；非法或负数 → 默认；0 合法（表示关闭）。
 *
 * ⚠️ 布尔值一律当**非法**：`Number(true) === 1`，一个 `streamIdleTimeoutMs: true`
 * 的笔误会变成"1 毫秒空闲就判卡死"，几乎每个流式回答都被砍断。
 * 这类配置只接受数字（或数字字符串）。
 */
function asMs(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/**
 * 必须为正的毫秒（超时这类）：`0` 没有意义（deadline 立刻到期），当默认处理。
 *
 * 与 {@link asMs} 分开是因为两者的「0」语义相反：TTL 的 0 是"每次都重取"（合法），
 * 超时的 0 是"立刻失败"（等于把功能关掉）。混用会让其中一边无法表达。
 */
function asPositiveMs(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * 端口：必须是 1–65535 的整数。
 *
 * 原先一律 `Number(x) || DEFAULT` —— 只挡住 0/NaN，**负数与 >65535 全部放行**，
 * 拼出来的 `http://127.0.0.1:-1` 让 `fetch` 直接抛 `Failed to parse URL`，
 * 于是 `probe()` 归成 `stopped`、`ensure()` 永远在"启动中"失败，
 * 用户看到的只是"桥拉不起来"（实测 `.tmp-audit2/t12` B 段）。
 * 非法值宁可回退默认并明确说明，也不要造一个语法错的 URL。
 */
function asPort(value, fallback) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return fallback;
  return n;
}

/**
 * 主机：只接受 IP / 主机名形状。
 *
 * 原先只 `String(x || default)`，`WORKBUDDY_HOST=127.0.0.1:8790` 这种很常见的
 * 误写会把 `:` 原样拼进 URL，得到 `http://127.0.0.1:8790:8790`
 * （实测 `.tmp-audit2/t30`）。带协议头、带斜杠、带查询串同理。
 */
function asHost(value, fallback) {
  const text = String(value ?? '').trim();
  if (!text) return fallback;
  // 允许 [::1] 这种 IPv6 字面量；其余只允许字母数字、点、连字符、下划线与冒号外的东西
  const bare = text.replace(/^\[|\]$/g, '');
  const ok = /^[A-Za-z0-9._:-]+$/.test(bare) && !/[/\\?#@\s]/.test(text);
  // 冒号只允许出现在 IPv6 字面量里（裸 IPv6 一定含多个冒号）
  const colonOk = !bare.includes(':') || /^[0-9A-Fa-f:]+$/.test(bare);
  return ok && colonOk ? text : fallback;
}

/**
 * 从控制台账号列表挑下一个可切换账号 —— 实现见 `vendor/lib/failover.mjs`
 * （与 Web 控制台共用一份，避免两边规则漂移）。这里重新导出是给单测用的。
 */
export { pickAccountFailoverTarget };


/**
 * 布尔开关。
 *
 * ⚠️ **空串不算 true**（实测缺陷，2026-11-06）：原先 `''` 在 true 列表里，于是
 * `.env` 里常见的留空行 `WORKBUDDY_AUTO_CHECKIN=` 会**打开**自动签到
 * （用户的本意是"这项留空、跟随默认/面板"）。实测 `.tmp-audit2/t33`：
 * `WORKBUDDY_AUTO_CHECKIN=` 空值 → `config.autoCheckin = true`。
 * 现在空串按"未设置"处理，回退到 `fallback`。
 */
function asBool(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === 'boolean') return value;
  const text = String(value).trim().toLowerCase();
  if (text === '') return fallback;
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return fallback;
}

/**
 * 模型清单（allow / deny）。
 *
 * 除了数组与逗号串，还要收 **mapping 形状**（`{deepseek: true}`）—— 用户在 YAML
 * 里把列表写成映射是很常见的误写。原先直接 `String(value)` 得到
 * `"[object Object]"`，于是 allow 集合里只有一个不存在的 id，
 * **所有模型都被过滤掉**，选择器空掉且不报错（实测 `.tmp-audit2/t17b`）。
 * 现在：mapping 取**键名**；无法识别的形状按"没配"处理，而不是造一个假 id。
 */
function asStringArray(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((v) => String(v)).filter(Boolean);
  if (typeof value === 'object') {
    // mapping / 集合：键名就是模型 id；值为 false 的键视为"显式排除"
    const keys = Object.keys(value).filter((k) => value[k] !== false);
    return keys.map((k) => String(k)).filter(Boolean);
  }
  return String(value).split(',').map((v) => v.trim()).filter(Boolean);
}

/** 合并 patch 里给的 config 与默认值。 */
export function resolveConfig(raw = {}, envView = null) {
  const cfg = { ...DEFAULTS, ...(raw && typeof raw === 'object' ? raw : {}) };
  /*
   * `.env` 视图由调用方（apply）显式传入，不读模块级 projectEnvView：
   * 那是上一次 apply 的项目根的残留，单独调用 resolveConfig({}) 会被上一个项目的
   * `.env` 污染（实测：项目根 .env 写了阈值，`resolveConfig({})` 也返回它）。
   */
  const envValue = (key) => {
    const fromProcess = process.env[key];
    if (fromProcess !== undefined && fromProcess !== '') return fromProcess;
    return envView && typeof envView === 'object' ? envView[key] : undefined;
  };
  return {
    ...cfg,
    projectRoot: String(cfg.projectRoot || ''),
    bridgeHost: asHost(cfg.bridgeHost, DEFAULTS.bridgeHost),
    bridgePort: asPort(cfg.bridgePort, DEFAULTS.bridgePort),
    localToken: resolveLocalToken(cfg.localToken),
    /*
     * 令牌文件权限加固的结果（`{ok, code, reason}`）。加固是「尽力而为、不阻断
     * 启动」，但**失败必须能被看见** —— 否则「文件其实同机可读」这件事在整条
     * 链路上没有任何地方会提到。放在 resolveConfig 的返回值里，面板/诊断可读。
     */
    localTokenHarden: bridgeTokenHardenResult,
    nodePath: String(cfg.nodePath || ''),
    authFile: String(cfg.authFile || ''),
    autoCheckin: cfg.autoCheckin === undefined || cfg.autoCheckin === null
      ? undefined
      : asBool(cfg.autoCheckin, undefined),
    autoWebSearch: asBool(cfg.autoWebSearch, DEFAULTS.autoWebSearch),
    autoStart: asBool(cfg.autoStart, DEFAULTS.autoStart),
    autoStartTimeoutMs: asPositiveMs(cfg.autoStartTimeoutMs, DEFAULTS.autoStartTimeoutMs),
    consoleAutoStart: asBool(cfg.consoleAutoStart, DEFAULTS.consoleAutoStart),
    consoleIdleExitMs: asMs(cfg.consoleIdleExitMs, DEFAULTS.consoleIdleExitMs),
    accountFailoverAfter: Math.max(0, Math.floor(Number(
    /*
     * 显式配置优先，其次 `.env`（`WORKBUDDY_ACCOUNT_FAILOVER_AFTER`）。
     *
     * 为什么插件也必须认 `.env`：这个值原先只喂给控制台（控制台自己的
     * `config.mjs` 读 env），而插件侧的自动换号看门狗（`maybeAutoSwitchAccount`）
     * 只看 `rawConfig` —— 于是用户在 `.env` 里写了阈值，插件这边**一直是 0**，
     * 功能静默不生效，界面上也没有任何地方能看出为什么。
     *
     * `.env` 只经 `projectEnvView` 读（见 `lookupProjectEnv`），不进
     * `process.env`，密钥不扩散这条不变。
     *
     * 判据必须是「raw 里有没有显式写这个键」：`cfg` 已经和 DEFAULTS 合并过，
     * DEFAULTS 里带着 `accountFailoverAfter: 0`，对合并后的值用 `??` 永远先拿到
     * 0，`.env` 的值根本轮不到（此前注释写了要读 .env，实际一直读不到）。
     */
    (raw && Object.prototype.hasOwnProperty.call(raw, 'accountFailoverAfter')
      && raw.accountFailoverAfter !== undefined && raw.accountFailoverAfter !== null)
      ? raw.accountFailoverAfter
      : (envValue('WORKBUDDY_ACCOUNT_FAILOVER_AFTER') ?? cfg.accountFailoverAfter)
  ) || 0)),
    consoleHost: asHost(cfg.consoleHost, DEFAULTS.consoleHost),
    consolePort: asPort(cfg.consolePort, DEFAULTS.consolePort),
    provider: String(cfg.provider || DEFAULTS.provider),
    fallbackProvider: String(cfg.fallbackProvider || DEFAULTS.fallbackProvider),
    displayName: String(cfg.displayName || DEFAULTS.displayName),
    /*
     * TTL 一律走 `asMs`：**0 是合法值**（"每次都重取 / 每次都重新探测"）。
     * 原先用 `Number(x) || DEFAULT`，0 被替换成默认值 —— 想关掉缓存的人配了等于没配，
     * 而配置层没有任何提示（实测 `.tmp-audit2/t16`：
     * `catalogTtlMs: 0 -> 60000`、`bridgeAliveTtlMs: 0 -> 5000`）。
     */
    catalogTtlMs: asMs(cfg.catalogTtlMs, DEFAULTS.catalogTtlMs),
    loginRegion: ['cn', 'global'].includes(String(cfg.loginRegion)) ? String(cfg.loginRegion) : DEFAULTS.loginRegion,
    credentialSource: ['auto', 'desktop', 'plugin', 'api-key'].includes(String(cfg.credentialSource))
      ? String(cfg.credentialSource) : DEFAULTS.credentialSource, // '' = 不锁定
    credentialStore: ['dpapi', 'keychain', 'secret-service', 'file', 'memory'].includes(String(cfg.credentialStore)) ? String(cfg.credentialStore) : '',
    credentialDir: String(cfg.credentialDir || ''),
    bridgeAliveTtlMs: asMs(cfg.bridgeAliveTtlMs, DEFAULTS.bridgeAliveTtlMs),
    modelAllow: asStringArray(cfg.modelAllow),
    modelDeny: asStringArray(cfg.modelDeny),
    defaultMaxTokens: cfg.defaultMaxTokens === undefined || cfg.defaultMaxTokens === null || cfg.defaultMaxTokens === ''
      ? undefined
      : (Number(cfg.defaultMaxTokens) > 0 ? Number(cfg.defaultMaxTokens) : undefined),
    defaultTemperature: cfg.defaultTemperature === undefined || cfg.defaultTemperature === null || cfg.defaultTemperature === ''
      ? undefined
      : (Number.isFinite(Number(cfg.defaultTemperature)) ? Number(cfg.defaultTemperature) : undefined),
    // 六档都允许设默认：旧实现只认 low/medium/high，选 minimal/xhigh/max 的
    // 用户配了也等于没配（dsh 选择器明明有这些档）。档位是否被具体模型接受，
    // 交给桥的实测表与适配器的"不猜"原则，不在这里提前砍掉。
    defaultReasoningEffort: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(String(cfg.defaultReasoningEffort))
      ? String(cfg.defaultReasoningEffort)
      : undefined,
    /*
     * 流空闲看门狗：**非数字不能悄悄变成 0**。
     *
     * 原先写的是 `Number(cfg.streamIdleTimeoutMs) > 0 ? Number(...) : 0`，
     * 于是 `"5m"` / `"300000ms"` / `true` 这类写法 `Number()` 得到 NaN、
     * `NaN > 0` 为 false → **0 = 关掉看门狗**，而用户的本意是"5 分钟"。
     * 默认是 5 分钟，也就是说一个笔误把"流卡死保护"彻底关了，且无任何提示
     * （实测 `.tmp-audit2/t7`：`"5m" -> 0`）。
     * 现在非法值回退默认；显式 0 仍然表示关闭（那是明确的意图）。
     */
    streamIdleTimeoutMs: cfg.streamIdleTimeoutMs === undefined || cfg.streamIdleTimeoutMs === null || cfg.streamIdleTimeoutMs === ''
      ? DEFAULTS.streamIdleTimeoutMs
      : asMs(cfg.streamIdleTimeoutMs, DEFAULTS.streamIdleTimeoutMs),
    migrateLegacy: asBool(cfg.migrateLegacy, DEFAULTS.migrateLegacy),
    tools: asBool(cfg.tools, DEFAULTS.tools),
    commands: asBool(cfg.commands, DEFAULTS.commands),
    routes: asBool(cfg.routes, DEFAULTS.routes),
    panel: asBool(cfg.panel, DEFAULTS.panel),
    log: asBool(cfg.log, DEFAULTS.log),
  };
}

/**
 * 定位 workbuddy-to-dsh 检出目录：桥脚本在里面。
 *
 * 顺序：显式配置 → 环境变量 → 插件目录的上一级（插件就在仓库里）→
 * **插件自带的 vendor/**（分发给别人时用它，见 scripts/vendor.mjs）→
 * node_modules 上溯三级（安装在 profile 里时）→ 常见位置。
 *
 * 仓库优先于 vendor 是有意的：本机开发时改 bridge/dashboard 立刻生效，
 * 不会被一份快照盖住。vendor 只在「仓库不在旁边」时兜底。
 */
export function projectRootCandidates(configured = '') {
  const candidates = [];
  if (configured) candidates.push({ path: configured, kind: 'configured' });
  if (process.env.WORKBUDDY_ROOT) candidates.push({ path: process.env.WORKBUDDY_ROOT, kind: 'env' });
  candidates.push({ path: dirname(PLUGIN_DIR), kind: 'repo' });                    // <root>/dsh-plugin → <root>
  candidates.push({ path: join(PLUGIN_DIR, 'vendor'), kind: 'vendor' });           // 自带副本（分发用）
  candidates.push({ path: resolve(PLUGIN_DIR, '..', '..', '..'), kind: 'node_modules' });
  candidates.push({ path: resolve(process.cwd(), '..'), kind: 'cwd' });
  candidates.push({ path: join(homedir(), 'workbuddy-to-dsh'), kind: 'home' });
  return candidates;
}

export function detectProjectRoot(configured = '') {
  for (const candidate of projectRootCandidates(configured)) {
    if (!candidate.path) continue;
    try {
      if (existsSync(join(candidate.path, BRIDGE_SCRIPT_REL))) return resolve(candidate.path);
    } catch { /* 忽略不可访问的候选 */ }
  }
  return configured ? resolve(configured) : '';
}

/**
 * `.env` 里**只给子进程**的机密变量。
 *
 * 这些值必须真的到达桥（否则有密钥的用户会发现桥"解不开凭据"），但**不能**
 * 写进 dsh 进程的 `process.env`：那会让整个宿主（以及它拉起的每个进程）
 * 都拿到密钥，且可能被诊断/快照顺手带出去。所以只在这里显式收集、只注入
 * 桥与控制台子进程，永不进日志、不进 snapshot。
 */
export const BRIDGE_SECRET_ENV = Object.freeze([
  'WORKBUDDY_CREDENTIAL_KEY',
  // 客户端凭据：每把 key 都是一个独立调用方（独立限流桶 + 账本归因）
  'WORKBUDDY_CLIENT_KEYS',
  // api-key 凭据来源（桥直接读 process.env.CODEBUDDY_API_KEY）
  'CODEBUDDY_API_KEY',
]);

export function collectBridgeSecretEnv(projectEnv = {}, env = process.env) {
  const out = {};
  for (const key of BRIDGE_SECRET_ENV) {
    /*
     * 与 `apply()` 里 `reconcile` 的优先级**必须一致**：进程环境 > `.env`。
     *
     * 原先写的是 `projectEnv[key] ?? env[key]`（`.env` 优先）。两处相反时，
     * 同一个 `WORKBUDDY_CREDENTIAL_KEY` / `WORKBUDDY_HOST` 会让"插件自己连的值"
     * 与"桥子进程拿到的值"分家 —— 表现为桥绑一个地址、插件连另一个，
     * 或者凭据用旧 key 解密失败（实测 `.tmp-audit2/t13`）。
     */
    const value = env[key] ?? projectEnv[key];
    if (value !== undefined && value !== '') out[key] = String(value);
  }
  return out;
}

/**
 * 从 `.env` / 进程环境透传给**插件拉起的桥**的非机密变量。
 *
 * 插件是独立进程：它读了 `.env` 不代表桥读得到。这里只列模型调用可靠性相关
 * 的开关；凭据、令牌、API key 一律不在此列，避免把秘密复制进子进程环境。
 */
export const BRIDGE_ENV_PASSTHROUGH = Object.freeze([
  // 运行期数据目录（测试 / 便携部署）
  /*
   * 局域网（手机）访问。写在 .env 里必须真的到桥，否则用户以为开了、实际只监听回环。
   * 与 WORKBUDDY_HOST 同类：都是监听地址相关的开关。
   */
  'WORKBUDDY_LAN',
  'WORKBUDDY_DATA_DIR',
  // 插件登录身份
  'WORKBUDDY_PLUGIN_IDENTITY',
  'WORKBUDDY_PLUGIN_APP_VERSION',
  'WORKBUDDY_PLUGIN_APP_VERSION_CN',
  'WORKBUDDY_PLUGIN_APP_VERSION_GLOBAL',
  'WORKBUDDY_CREDENTIAL_FAILOVER',
  'WORKBUDDY_LOGIN_UA',
  'WORKBUDDY_LOGIN_BASE',
  'WORKBUDDY_LOGIN_ORIGIN',
  // 客户端可执行文件路径覆盖（非常规安装目录 / 自定义包名）
  'WORKBUDDY_APP_EXECUTABLE',
  // 桌面端出站身份（默认跟随本机桌面端；上游版本漂移时的逃生门）
  'WORKBUDDY_IDENTITY',
  'WORKBUDDY_APP_VERSION',
  'WORKBUDDY_CLI_VERSION',
  'WORKBUDDY_IDE_VERSION',
  'WORKBUDDY_IDE_NAME',
  // 官方 5.13.2 协议对齐开关与设备标识（不含访问令牌）
  'WORKBUDDY_CHAT_GZIP',
  'WORKBUDDY_SESSION_PRESENCE',
  'WORKBUDDY_CONFIG_DIR',
  'WORKBUDDY_DEVICE_ID',
  'CODEBUDDY_DEVICE_ID',
  'WORKBUDDY_DEVICE_NAME',
  'WORKBUDDY_QIMEI36',
  'CODEBUDDY_QIMEI36',
  'WORKBUDDY_DEVICE_TOKEN_REGION',
  'WORKBUDDY_DEVICE_TOKEN_MAX_AGE_MS',
  'WORKBUDDY_TURING_EXEC_PATH',
  'WORKBUDDY_CHECKIN_ACCOUNT_GAP_MS',
  'CODEBUDDY_DISABLE_PROMPT_CACHING_1H',
  // 11128 / 预校验 / 诊断
  'WORKBUDDY_11128_FALLBACK',
  'WORKBUDDY_SKIP_MODEL_PREFLIGHT',
  'WORKBUDDY_CONTEXT_WINDOW',
  'WORKBUDDY_SHAPE',
  // 协议边界开关（关掉 = 退回原样透传；用户在 .env 写了就必须真的到桥）
  'WORKBUDDY_SSE_NORMALIZE',
  'WORKBUDDY_REPAIR_TOOL_HISTORY',
  'WORKBUDDY_STRIP_ASSISTANT_REASONING',
  'WORKBUDDY_SANITIZE_ASSISTANT_HISTORY',
  'WORKBUDDY_FORWARD_REASONING',
  'WORKBUDDY_CONVERSATION_ID_BODY',
  // 运行期文件（账本 / 媒体 / 额度历史 / 默认模型）
  'WORKBUDDY_AUTH_DIR',
  'WORKBUDDY_USAGE_FILE',
  'WORKBUDDY_MEDIA_STORE',
  'WORKBUDDY_MEDIA_STORE_FILE',
  'WORKBUDDY_QUOTA_HISTORY_FILE',
  'WORKBUDDY_MODELS_DEFAULT_FILE',
  /*
   * 账号存档目录（「登录就应该保存」，见桥的「账号存档 / 重建」段）。
   * 用户可能把它放到自己的归档盘上 —— 写在 .env 里就必须真的到桥，
   * 否则他会以为存档挪走了，实际还在 `~/.workbuddy-bridge`。
   */
  'WORKBUDDY_ACCOUNT_ARCHIVE_DIR',
  // 存档总开关（`0` = 完全不写存档，含临时目录夹具场景）
  'WORKBUDDY_ACCOUNT_ARCHIVE',
  // 多桥隔离账号视图（本地定制；默认关，额外桥由 tools/bridge-multi.mjs 注入）
  'WORKBUDDY_BRIDGE_SCOPED_ACCOUNTS',
  // 自动存档（启动即扫 / 目录监听 / 轮询兜底 / 降级存档）的细粒度开关
  'WORKBUDDY_ACCOUNT_ARCHIVE_AUTO',
  'WORKBUDDY_ACCOUNT_VAULT_REFRESH',
  'WORKBUDDY_ACCOUNT_HEALTH_FILE',
  'WORKBUDDY_FAILOVER_GAP_MS',
  'WORKBUDDY_ACCOUNT_ARCHIVE_WATCH',
  'WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS',
  'WORKBUDDY_ACCOUNT_ARCHIVE_DEBOUNCE_MS',
  'WORKBUDDY_ACCOUNT_ARCHIVE_DEGRADED',
  // 超时、连接池、重试
  'WORKBUDDY_TIMEOUT_MS',
  'WORKBUDDY_FIRST_BYTE_TIMEOUT_MS',
  'WORKBUDDY_QUEUE_TIMEOUT_MS',
  'WORKBUDDY_MAX_SOCKETS',
  'WORKBUDDY_5XX_RETRY',
  'WORKBUDDY_5XX_RETRY_DELAY_MS',
  'WORKBUDDY_TRANSIENT_400_RETRY',
  'WORKBUDDY_TRANSIENT_400_DELAYS',
  'WORKBUDDY_TRANSPORT_RETRY_MS',
  'WORKBUDDY_429_WAITS',
  'WORKBUDDY_KEEPALIVE_MS',
  'WORKBUDDY_LOG',
  'WORKBUDDY_MAX_BODY_BYTES',
  'WORKBUDDY_ACTIVE_ALERT_MS',
  'WORKBUDDY_RATE_LIMIT_RPM',
  'WORKBUDDY_RATE_LIMIT_MIN_INTERVAL_MS',
  'WORKBUDDY_RATE_LIMIT_MODE',
  'WORKBUDDY_RATE_LIMIT_WINDOW_MS',
  // 目录抓取失败后的负缓存时长（毫秒，默认 30s）
  'WORKBUDDY_CATALOG_RETRY_MS',
  // 默认视图给几个模型（curated / all / N）。插件拉起的桥必须跟控制台同口径，
  // 否则「插件起的桥只回 3 个、控制台起的回全部」——同一台机器两种行为。
  'WORKBUDDY_MODELS_DEFAULT',
  // 另外两条协议默认模型（其它客户端用）
  'WORKBUDDY_ANTHROPIC_MODEL',
  'WORKBUDDY_ANTHROPIC_FAST_MODEL',
  'WORKBUDDY_RESPONSES_MODEL',
  'WORKBUDDY_RESPONSES_FAST_MODEL',
  // 原生网页搜索（/v1/web_search 与 /v1/messages 的 web_search_20250305）
  'WORKBUDDY_SEARCH_BASE',
  'WORKBUDDY_SEARCH_VERSION',
  'WORKBUDDY_SEARCH_TIMEOUT_MS',
  'WORKBUDDY_SEARCH_MAX_RESULTS',
  // 计费网关覆盖（企业代理 / 自建网关）
  'WORKBUDDY_BILLING_BASE',
  // api-key 凭据来源的端点（密钥本身走 BRIDGE_SECRET_ENV）
  'CODEBUDDY_ENDPOINT',
  // 多号协同池与手动分配策略
  'WORKBUDDY_POOL_MODE',
  'WORKBUDDY_POOL_EXCLUDE_UIDS',
  'WORKBUDDY_POOL_STRATEGY',
  'WORKBUDDY_POOL_RULES',
  // 视频生成（Miora）
  'WORKBUDDY_MIORA_BASE',
]);

export function collectBridgeExtraEnv(projectEnv = {}, env = process.env) {
  const out = {};
  for (const key of BRIDGE_ENV_PASSTHROUGH) {
    // 同一优先级：进程环境 > .env（见 collectBridgeSecretEnv 的说明）
    const value = env[key] ?? projectEnv[key];
    if (value !== undefined && value !== '') out[key] = String(value);
  }
  return out;
}

/**
 * dsh home / profile 目录（旧路由清理、面板诊断要用）。
 *
 * 优先级与 `config.mjs` 的 `config.dsh.profileDir` 一致：
 * `DSH_PROFILE_DIR` > `DSH_PROFILE` > 自动探测实际装了本插件的 profile
 * （见 `detectDshProfile`；未设 env 时若运行在 web / acp profile，写死 desktop
 * 会让旧路由清理改错文件 —— issue #52）。
 */
function resolveDshPaths() {
  const rawHome = process.env.DSH_HOME;
  const home = rawHome && rawHome.trim() ? rawHome.trim() : join(homedir(), '.dsh');
  const rawDir = process.env.DSH_PROFILE_DIR;
  const rawProfile = process.env.DSH_PROFILE;
  let profile = '';
  let profileDir = '';
  if (rawDir && rawDir.trim()) {
    profileDir = rawDir.trim();
    profile = basename(profileDir);
  } else if (rawProfile && rawProfile.trim()) {
    profile = rawProfile.trim();
    profileDir = join(home, 'profiles', profile);
  } else {
    const detected = detectDshProfile(home);
    profile = detected.name;
    profileDir = detected.dir;
  }
  return {
    home,
    profile,
    profileDir,
    settingsPath: join(home, 'settings.yaml'),
    patchPath: join(profileDir, 'cordis.patch.yml'),
  };
}

/**
 * 客户端半边是否已被 dsh 组装进 Web 引导图。
 *
 * 这是「面板为什么没出现」最关键的一条诊断：宿主端把每个声明了 `dsh.client`
 * 的 Loader 条目组装成一条引导行，`ctx.clientModules.graph()` 就是那张表。
 */
export function clientGraphSummary(clientModules, packageName = PLUGIN_PACKAGE_NAMES) {
  if (!clientModules || typeof clientModules.graph !== 'function') {
    return { available: false, reason: 'clientModules 服务不可用（当前不是 Web 组合）' };
  }
  let graph;
  try {
    graph = clientModules.graph();
  } catch (error) {
    return { available: false, reason: `读取引导图失败：${error?.message || error}` };
  }
  const ids = new Set();
  const seen = new Set();
  const visit = (node, depth) => {
    if (!node || typeof node !== 'object' || depth > 5 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) { for (const item of node) visit(item, depth + 1); return; }
    if (typeof node.id === 'string') ids.add(node.id);
    if (typeof node.packageName === 'string') ids.add(node.packageName);
    for (const value of Object.values(node)) if (value && typeof value === 'object') visit(value, depth + 1);
  };
  visit(graph, 0);
  // 包名不是一个固定值：单文件夹分发是 dsh-plugin-workbuddy，github 直装是
  // workbuddy-to-dsh。只认其中一个会让另一种形态的诊断永远显示「未组装」。
  const wanted = (Array.isArray(packageName) ? packageName : [packageName]).filter(Boolean);
  let composed = wanted.some((name) => ids.has(name));
  if (!composed) {
    try {
      const text = JSON.stringify(graph);
      composed = wanted.some((name) => text.includes(name));
    } catch { /* 循环引用等，忽略 */ }
  }
  return { available: true, composed, ids: [...ids].slice(0, 300) };
}

/**
 * cordis 插件入口。
 * @param {any} ctx
 * @param {object} rawConfig patch 里给的 config
 */
export function apply(ctx, rawConfig = {}) {
  /*
   * 先定位项目根、读 `.env`，再解析配置：`WORKBUDDY_DATA_DIR` 决定运行期数据
   * 目录（状态 / 令牌 / 账本），而 `resolveConfig()` 会读或**创建**本地令牌 ——
   * 顺序反了就会把令牌写到默认目录，和用户 `.env` 指的数据目录分家。
   *
   * `.env` 只合并进插件自己的视图（`projectEnvView`），**不写 `process.env`**：
   * 里面有 `WORKBUDDY_CREDENTIAL_KEY` 这类密钥，不能让整个 dsh 宿主与它拉起的
   * 每个进程都拿到；密钥只经 `collectBridgeSecretEnv()` 注入桥/控制台子进程。
   */
  const projectRoot = detectProjectRoot(String(rawConfig?.projectRoot || ''));
  const projectEnvReport = readProjectEnvReport(projectRoot);
  const projectEnv = projectEnvReport.values;
  projectEnvView = projectEnv;
  activeProjectRoot = projectRoot;
  const config = resolveConfig(rawConfig, projectEnv);
  const log = (...args) => { if (config.log) ctx.logger?.info?.('[workbuddy]', ...args); };
  const warn = (...args) => {
    if (typeof ctx.logger?.warn === 'function') ctx.logger.warn('[workbuddy]', ...args);
    else console.warn('[workbuddy]', ...args);
  };
  const rejectedWarning = formatRejectedEnvWarning(projectEnvReport.rejected);
  if (rejectedWarning) warn(rejectedWarning);
  const dotenvSensitiveWarning = formatDotenvSensitiveWarning(projectEnvReport.dotenvSensitive);
  if (dotenvSensitiveWarning) warn(dotenvSensitiveWarning);
  const envSources = formatEnvSourceReport({
    rejected: projectEnvReport.rejected,
    dotenvSensitive: projectEnvReport.dotenvSensitive,
    processEnv: process.env,
  });
  if (typeof ctx.logger?.info === 'function') ctx.logger.info('[workbuddy]', envSources);
  else console.log('[workbuddy]', envSources);

  const dshPaths = resolveDshPaths();

  // 项目根 `.env` 补默认值：优先级 = 插件 config（显式）> **进程环境变量 > .env** > 内置默认。
  // 与 config.mjs 的 loadDotEnv 同规则（它也不覆盖已存在的环境变量）—— 两边顺序
  // 相反时，同一台机器上「插件拉起的桥」与「控制台拉起的桥」会选不同端口/令牌。
  // 只在用户**没有显式**在 config 里写这一项时才补，避免覆盖用户意图。
  const explicit = new Set(Object.keys(rawConfig || {}));
  /**
   * 把 `.env` / 进程环境的值补进配置。
   *
   * ## 优先级必须与注释一致：进程环境 > .env
   *
   * 这里和 `collectBridgeSecretEnv()` / `collectBridgeExtraEnv()` 注入**桥子进程**
   * 时都写 `env[key] ?? projectEnv[key]`（进程环境 > `.env`）。两处曾写反（子进程
   * 用 `.env` 优先），于是同一个 `WORKBUDDY_HOST` 可能出现「桥绑 .env 的值、
   * 插件连进程 env 的值」：看起来一切正常，实际连的是另一个实例
   * （实测 `.tmp-audit2/t13`）。现已统一。
   *
   * 另外，能执行代码或劫持流量的危险键（`NODE_OPTIONS`、代理/TLS、可执行文件/安装根、
   * 上游地址覆盖）由 `lib/env-file.mjs` 的 `ENV_ONLY_KEYS` 从 `.env` 来源拒绝；
   * 监听地址/局域网、本地令牌、凭据与数据路径等用户正经配置允许来自 `.env`
   * （`DOTENV_SENSITIVE_KEYS`），启动时会警告来源；真实进程环境变量同名时优先。
   *
   * ## `coerce` 不是可选项
   *
   * `resolveConfig()` 对枚举/端口/布尔都做过一轮校验，而这里是在**校验之后**
   * 用原始字符串覆盖。没有 coerce 的键会把非法值直接注进桥与控制台
   * （`WORKBUDDY_LOGIN_REGION=us` → 桥真的收到 `us`；实测 `.tmp-audit2/t12` A 段）。
   * 所以每个键都必须给一个复用同一套校验函数的 `coerce`。
   */
  const reconcile = (key, envName, coerce) => {
    if (explicit.has(key)) return;
    const raw = process.env[envName] ?? projectEnv[envName];
    if (raw === undefined || raw === '') return;
    config[key] = coerce(raw, config[key]);
  };
  /** 枚举：非法值回退到当前（已校验过的）值，绝不把原始字符串放进去。 */
  const asEnum = (allowed) => (raw, fallback) => {
    const text = String(raw).trim();
    return allowed.includes(text) ? text : fallback;
  };
  reconcile('bridgeHost', 'WORKBUDDY_HOST', asHost);
  reconcile('bridgePort', 'WORKBUDDY_PORT', asPort);
  reconcile('localToken', 'WORKBUDDY_LOCAL_TOKEN', (raw) => String(raw).trim());
  reconcile('authFile', 'WORKBUDDY_AUTH_FILE', (raw) => String(raw));
  // '' = 不锁定；枚举里含空串，所以空值走上面的 early-return（保持当前值）
  reconcile('credentialSource', 'WORKBUDDY_CREDENTIAL_SOURCE', asEnum(['auto', 'desktop', 'plugin', 'api-key']));
  reconcile('credentialStore', 'WORKBUDDY_CREDENTIAL_STORE', asEnum(['dpapi', 'keychain', 'secret-service', 'file', 'memory']));
  reconcile('credentialDir', 'WORKBUDDY_CREDENTIAL_DIR', (raw) => String(raw));
  reconcile('loginRegion', 'WORKBUDDY_LOGIN_REGION', asEnum(['cn', 'global']));
  // 控制台端口跟项目自己的 config.mjs 同源（读同一个 DASHBOARD_PORT）
  reconcile('consolePort', 'DASHBOARD_PORT', asPort);
  // 手动启动控制台也读同一个 DASHBOARD_IDLE_EXIT_MS（0 = 常驻）
  reconcile('consoleIdleExitMs', 'DASHBOARD_IDLE_EXIT_MS', (raw, fallback) => asMs(raw, fallback));
  /*
   * `autoCheckin` 的三态（true / false / **undefined = 跟随面板**）必须保住。
   *
   * 空串要当成"没设置"：`.env` 里 `WORKBUDDY_AUTO_CHECKIN=` 这种留空行是常见写法，
   * 用户的意思是"这项交给面板"。原先 `asBool('', true)` 返回 true，
   * 于是留空反而**打开了**自动签到（实测 `.tmp-audit2/t33`）。
   * 注意 `fallback` 必须传 `undefined` —— 传 `true` 等于把"没设置"强行变成"开"。
   */
  const rawAutoCheckin = process.env.WORKBUDDY_AUTO_CHECKIN ?? projectEnv.WORKBUDDY_AUTO_CHECKIN;
  if (!explicit.has('autoCheckin') && rawAutoCheckin !== undefined && String(rawAutoCheckin).trim() !== '') {
    config.autoCheckin = asBool(rawAutoCheckin, undefined);
  }
  reconcile('autoWebSearch', 'WORKBUDDY_AUTO_WEB_SEARCH', (raw, fallback) => asBool(raw, fallback));

  // 桥的上游身份/超时/11128/预校验等逃生门：`.env` 里写了必须真的到桥。
  const bridgeExtraEnv = collectBridgeExtraEnv(projectEnv, process.env);
  /*
   * 密钥只注入子进程（桥 / 插件拉起的控制台），不进 dsh 的 process.env，
   * 也不进任何日志或 snapshot。控制台切号后要能重起同一个桥，所以它也需要。
   */
  const bridgeSecretEnv = collectBridgeSecretEnv(projectEnv, process.env);
  const childBaseEnv = { ...bridgeExtraEnv, ...bridgeSecretEnv };

  /*
   * 与控制台共用账号选择：
   *   - 面板切换过账号 → `.state.json` 里是钉住的快照，同时带「钉住那一刻桌面端是谁」；
   *   - 没切换过 → 用 .env/配置里的 authFile（通常为空 = 桥自己探测默认登录文件）。
   * 插件原先只传 config.authFile，导致 dsh 拉起的桥完全不认面板的选择（issue #6）。
   */
  const initialAccountState = readBridgeAccountState(projectRoot);
  const followDesktop = Boolean(initialAccountState.authFile);
  const lanEnabled = ['1', 'true', 'yes', 'on'].includes(
    String(process.env.WORKBUDDY_LAN ?? projectEnv.WORKBUDDY_LAN ?? '').trim().toLowerCase(),
  );
  /*
   * 局域网模式（WORKBUDDY_LAN=1）：桥要绑 0.0.0.0，但插件自己仍连回环地址。
   * supervisor.start() 默认注入 WORKBUDDY_HOST=127.0.0.1（覆盖桥自身的 LAN 判断），
   * 所以未显式设 WORKBUDDY_HOST 时这里把给子进程的 WORKBUDDY_HOST 覆盖成 0.0.0.0；
   * 插件侧的 host / client 仍是 127.0.0.1，不受影响。
   */
  const explicitHostEnv = String(process.env.WORKBUDDY_HOST ?? projectEnv.WORKBUDDY_HOST ?? '').trim();
  const lanChildEnv = lanEnabled
    ? { WORKBUDDY_LAN: '1', ...(explicitHostEnv ? {} : { WORKBUDDY_HOST: '0.0.0.0' }) }
    : {};
  const supervisor = new BridgeSupervisor({
    projectRoot: projectRoot || process.cwd(),
    host: config.bridgeHost,
    port: config.bridgePort,
    token: config.localToken,
    authFile: initialAccountState.authFile || config.authFile || '',
    followAuthFile: followDesktop ? 'auto' : '',
    followUid: followDesktop ? initialAccountState.desktopUid : '',
    autoCheckin: config.autoCheckin !== undefined ? config.autoCheckin : initialAccountState.auto,
    autoStart: config.autoStart,
    nodePath: config.nodePath || undefined,
    timeoutMs: 8000,
    // 插件 config / .env / 进程环境三处的凭据来源设置都注入桥，启动方之间不漂移。
    env: {
      ...childBaseEnv,
      WORKBUDDY_DATA_DIR: runtimeDataDir(),
      ...lanChildEnv,
      ...(config.credentialSource ? { WORKBUDDY_CREDENTIAL_SOURCE: config.credentialSource } : {}),
      ...(config.credentialStore ? { WORKBUDDY_CREDENTIAL_STORE: config.credentialStore } : {}),
      ...(config.credentialDir ? { WORKBUDDY_CREDENTIAL_DIR: config.credentialDir } : {}),
      ...(config.loginRegion ? { WORKBUDDY_LOGIN_REGION: config.loginRegion } : {}),
      // 账号池（同请求内透明换号/健康存储/凭据保险箱）只在用户显式开启时生效。
      ...(Number(config.accountFailoverAfter) > 0 ? { WORKBUDDY_ACCOUNT_FAILOVER_AFTER: String(config.accountFailoverAfter) } : {}),
    },
    onLog: (line) => log(line),
  });
  const client = new BridgeClient({
    baseUrl: supervisor.baseUrl,
    token: config.localToken,
    timeoutMs: 8000,
  });

  /**
   * 把面板最新的账号选择同步给 supervisor。
   *
   * 面板切账号只重启了桥，插件进程里 `supervisor.authFile` 还是旧的；桥下次
   * 挂掉时插件会用旧账号把它拉起来。每次 ensure/快照前重读一次 `.state.json`
   * （小文件、毫秒级），保证「插件拉起的桥」和「控制台拉起的桥」选同一个账号。
   */
  const syncBridgeAccountConfig = () => {
    const saved = readBridgeAccountState(projectRoot);
    const fromState = Boolean(saved.authFile);
    const nextAuthFile = fromState ? saved.authFile : (config.authFile || '');
    const nextFollow = fromState ? 'auto' : '';
    const nextUid = fromState ? saved.desktopUid : '';
    const changed = supervisor.authFile !== nextAuthFile
      || supervisor.followAuthFile !== nextFollow
      || supervisor.followUid !== nextUid;
    if (changed) {
      supervisor.authFile = nextAuthFile;
      supervisor.followAuthFile = nextFollow;
      supervisor.followUid = nextUid;
      log(`账号配置已同步：authFile=${nextAuthFile || '(默认)'}`
        + `${nextFollow ? `, followDesktop=${nextUid || '(未记录)'}` : ''}`);
    }
    return changed;
  };

  /**
   * 桥的 `/health` 是否正在服务我们期望的登录文件。
   *
   * 跟随桌面换号时 `authFile` 是当前生效文件、`authFilePinned` 是钉住的那份，
   * 两者任一匹配都算 —— 与 `BridgeSupervisor.#ensure` 的判据保持一致。
   */
  const authFileMatchesHealth = (health, desired) => {
    const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
    const want = norm(desired);
    if (!want) return true;
    return norm(health?.authFile) === want || norm(health?.authFilePinned) === want;
  };

  /**
   * 控制台（数据界面）：默认按需拉起（首次取数 / console 命令），闲置自动退出。
   *
   * **必须把插件的桥配置一起交给它**：控制台是独立进程，自己读 `config.mjs`。
   * 插件配置里改过的桥端口 / 令牌 / 登录文件 / 数据目录不会自动出现在 `.env`
   * 里 —— 不注入就会出现「插件连 9900，控制台起来却按 8790 拉桥」，切号时
   * 停错进程、或者另起一个桥撞端口。控制台自己的 DASHBOARD_* 仍由
   * ConsoleSupervisor 注入（且优先级更高）。
   */
  const consoleSupervisor = new ConsoleSupervisor({
    projectRoot: projectRoot || process.cwd(),
    host: config.consoleHost,
    port: config.consolePort,
    autoStart: config.consoleAutoStart,
    idleExitMs: config.consoleIdleExitMs,
    nodePath: config.nodePath || undefined,
    env: {
      ...childBaseEnv,
      WORKBUDDY_HOST: config.bridgeHost,
      WORKBUDDY_PORT: String(config.bridgePort),
      WORKBUDDY_LOCAL_TOKEN: config.localToken,
      WORKBUDDY_DATA_DIR: runtimeDataDir(),
      // 局域网模式：控制台按同一设置拉起的桥也绑 0.0.0.0（其自身连接仍走回环）
      ...lanChildEnv,
      ...(config.authFile ? { WORKBUDDY_AUTH_FILE: config.authFile } : {}),
      ...(config.credentialSource ? { WORKBUDDY_CREDENTIAL_SOURCE: config.credentialSource } : {}),
      ...(config.credentialStore ? { WORKBUDDY_CREDENTIAL_STORE: config.credentialStore } : {}),
      ...(config.credentialDir ? { WORKBUDDY_CREDENTIAL_DIR: config.credentialDir } : {}),
      ...(config.loginRegion ? { WORKBUDDY_LOGIN_REGION: config.loginRegion } : {}),
    },
    onLog: (line) => log(line),
  });

  /** 运行态：注册结果、错误、迁移记录都放这里，入口页与工具读它。 */
  const state = {
    config,
    projectRoot,
    dshPaths,
    route: { registered: false, provider: config.provider, error: '', fallback: false },
    legacy: { found: false, files: [], detail: [], cleaned: null },
    /** 斜杠命令发起、尚未完成的设备码登录（面板有自己的轮询，不共用）。 */
    pendingLogin: null,
    readyPromise: null,
    lastEnsure: null,
    lastConsoleEnsure: null,
    quotaCache: (() => {
      const persisted = readPersistedQuotaCache();
      return persisted
        ? { at: persisted.at, value: persisted.value, error: '', account: persisted.account, persisted: true }
        : { at: 0, value: null, error: '', account: null };
    })(),
    checkinCache: { at: 0, value: null, error: '', account: null, day: '' },
    checkinInflight: null,
    bridgeAccount: null,
    /**
     * **按账号记账**的用量上限历史。
     *
     * 为什么需要这张表：桥的 `rateLimit` 是**按当前凭据统计**的 —— 它只知道
     * 现在登录的这个号被限了几次，切走之后就再也看不到那个号的情况。而用户
     * 要的恰恰相反："不管我现在是什么账号，都得能看到别的账号是不是用完了"。
     *
     * 唯一不付代价的办法是**见一次记一次**：每次探测到某个账号的 rateLimit，
     * 就按账号存下来；之后任何账号下都能看到全部历史。条目自带 resetAt，
     * 到点由读取侧过滤掉（不在写入侧删，避免"刚过期就再也查不到"）。
     *
     * 形状：`Map<uid, { uid, label, model, kind, count, lastAt, resetAt, seenAt }>`，
     * key 用 `${uid}\0${model}\0${kind}`（同一账号同一模型可能既限额又被风控）。
     *
     * **落盘**（`~/.workbuddy-bridge/limit-history.json`）：这张表是跨账号上限的
     * 唯一记录，桥重启会清自己的、插件重启会清内存 —— 用户"重进应用"后如果它
     * 也空了，这张卡就永远只能看到"当前会话里出现过的那几次"，失去意义。
     */
    limitHistory: readLimitHistory(),
    /** 桥进程身份：PID 或构建变了 = 模型目录/档位可能已经换代，必须让 dsh 重拉。 */
    bridgePid: 0,
    bridgeBuild: '',
    /** 桥最近一次确认「活着」的时刻；ensureReady 的短 TTL 缓存用。 */
    bridgeAliveAt: 0,
    /** 最近一次网页搜索自检，只存元数据（不存 query/令牌）。 */
    webSearchVerify: { at: 0, verified: null, sourceCount: null, error: '', baseURL: '' },
    /**
     * 一键接入前的 dsh 搜索配置快照。含上一份桥令牌，只留在内存里；
     * 对外只暴露 summary（baseURL/apiKeyRef/provider），绝不回传 credential。
     */
    webSearchPrevious: null,
    /**
     * 自动接入（issue #7）的进度。只放元数据，不含令牌与搜索词：
     *   pending / waiting / configuring / done / failed / skipped / opted-out / disabled
     */
    webSearchAuto: {
      enabled: config.autoWebSearch,
      status: 'pending',
      reason: '',
      at: 0,
      nextAt: 0,
      error: '',
      mode: '',
      inflight: false,
    },
  };

  /**
   * 等某个可选服务就绪后再注册（服务可能比本插件晚挂载）。
   * cordis 的 `ctx.inject(names, cb)` 是标准做法；它不在时退回即时 `get`，
   * 这样纯 Node 的装配测试也能跑。
   */
  const useService = (serviceName, fn) => {
    if (typeof ctx.inject === 'function') {
      ctx.inject([serviceName], (scope) => {
        const service = scope?.[serviceName] ?? scope?.get?.(serviceName);
        if (service) fn(service, scope);
      });
      return;
    }
    const service = ctx.get(serviceName);
    if (service) fn(service, ctx);
  };

  /**
   * 图片附件 → data URL（多模态消息用）。
   *
   * ## 为什么必须**原样**传 ref（2026-10-13 修：图读不了）
   *
   * 原先这一行是：
   *   `attachments.readImage({ attachmentId: ref.attachmentId, mediaType: ref.mediaType })`
   * —— 把 dsh 给的完整 `ImageAttachmentRef` 拆成两个字段再传。
   * 但 dsh 的 `readImage(ref)` 会用它做**元数据核对**（`@deepseek-ai/dsh-attachment-local`）：
   *
   *   const metadata = await probeImage(data);
   *   if (metadata.mediaType !== ref.mediaType
   *    || data.byteLength !== ref.bytes      // ← 拆完后 ref.bytes 是 undefined
   *    || metadata.width  !== ref.width      // ← undefined
   *    || metadata.height !== ref.height)    // ← undefined
   *     throw new AttachmentError('...', 'ATTACHMENT_CORRUPT');
   *
   * 于是**每一次**读图都抛 ATTACHMENT_CORRUPT，被这个函数的调用方
   * `.catch(() => null)` 吞掉 → adapter 把图换成文字占位
   * `[图片：无法读取该附件]` → **模型完全看不到图，且全程不报错**。
   *
   * `ImageAttachmentRef` 的真实形状（从 dsh 的类型声明里核出来的，不是猜的）：
   *   { attachmentId, mediaType, bytes, width, height, name?, originalDimensions? }
   * 注意 `bytes/width/height` 是**必填**，缺了核对必失败。
   *
   * 所以修法是**把 ref 原样传下去**（它本来就是那个接口要的形状），
   * 不要自己重建一个"看起来够用"的对象。
   *
   * ## 顺带修掉两处让问题更难查的地方
   *
   *   1. `stored.mediaType` 不存在 —— 返回值是 `{ ref, data }`，媒体类型在
   *      `stored.ref.mediaType`。取不到就回退 `ref.mediaType`，行为不变；
   *   2. 失败**不再静默**：原先一律 `return null`，用户只能看到"图没传上去"，
   *      日志里一个字都没有。现在读失败会把原因打出来（只打错误信息，
   *      不含图片内容），下次这类问题一眼可见。
   */
  const resolveImage = async (ref) => {
    if (!ref?.attachmentId) return null;
    const attachments = ctx.get('attachments');
    if (!attachments) {
      log('图片附件：dsh 没有挂载 attachments 服务，无法读取图片', String(ref.attachmentId).slice(0, 24));
      return null;
    }
    let stored;
    try {
      if (typeof attachments.readImageRequest === 'function') {
        /*
         * 交给 dsh 统一缩放/转码：超长截图按 `imageRequestTargetFor` 的预算缩小并复用
         * dsh 的请求图片缓存（与 llm-pi-ai 同一条链路），不再原图直发。
         * 额外带旧字段 `maxBytes`：0.2.1 时代的 dsh 读它，新 dsh 只读 maxImageBytes。
         */
        const target = imageRequestTargetFor(ref);
        stored = await attachments.readImageRequest(ref, { ...target, maxBytes: target.maxImageBytes });
      } else {
        // 旧版 dsh 没有 readImageRequest：保持原样读图，并把完整 ref 交给它核对
        stored = await attachments.readImage(ref);
      }
    } catch (error) {
      log('图片附件读取失败', `${error?.code || ''} ${error?.message || error}`.trim());
      return null;
    }
    const bytes = stored?.data ?? stored?.bytes ?? stored?.buffer;
    if (!bytes) {
      log('图片附件：读取结果里没有数据', String(ref.attachmentId).slice(0, 24));
      return null;
    }
    // readImageRequest 可能把 PNG 转成 JPEG：媒体类型优先取结果自己的
    const mediaType = stored?.mediaType || stored?.ref?.mediaType || ref.mediaType || 'image/png';
    const base64 = Buffer.from(bytes).toString('base64');
    return `data:${mediaType};base64,${base64}`;
  };

  const adapter = new WorkBuddyAdapter({
    provider: config.provider,
    displayName: config.displayName,
    client,
    resolveImage,
    log: (message, detail) => log(message, detail),
    // 对话出现 TRANSPORT 失败 = 桥可能刚挂：立刻作废「活着」缓存，
    // 下一次对话重新探测/拉起，而不是在 5 秒 TTL 内对着死桥空转。
    onTransportFailure: () => { state.bridgeAliveAt = 0; },
    filter: { allow: config.modelAllow, deny: config.modelDeny },
    // dsh 保存的默认模型选择（含 reasoningEffort）：用来兼容升级前存下的旧档位，
    // 并在选择器里保留"官方目录外但正在使用"的模型。
    getDefaultSelection: () => {
      try { return ctx.get('agentDefaultModel')?.currentSelection?.() || null; }
      catch { return null; }
    },
    defaults: {
      maxTokens: config.defaultMaxTokens,
      temperature: config.defaultTemperature,
      reasoningEffort: config.defaultReasoningEffort,
    },
    catalogTtlMs: config.catalogTtlMs,
    streamIdleTimeoutMs: config.streamIdleTimeoutMs,
    ensureReady: async () => {
      // 每次取用前保证桥在跑：桥挂了自动拉起来，用户不必管。
      // 桥刚被确认活着的一小段时间内直接复用结论 —— 省掉每次对话前那次
      // 串行的 /health 探测（本机回环也要 2-3ms，且在请求关键路径上）。
      // 对话失败时 reset() 会立刻作废缓存（见 stream 的 TRANSPORT 路径）。
      if (!config.autoStart) return client;
      if (state.readyPromise) return state.readyPromise;
      /*
       * ⚠️ **`readyPromise` 必须在任何 `await` 之前赋值**（实测缺陷，2026-11-06）。
       *
       * 原先的顺序是「查 readyPromise → `await supervisor.probe()` → 才赋值」。
       * 中间那个 await 让出事件循环，于是并发调用**全部**看到 null、全部走 probe、
       * 全部去 ensure：一次会话里两条消息同时发、或面板轮询与用户发消息重叠，
       * 就会拉起**多个真桥进程**。
       *
       * 实测（`.tmp-audit2/t27-e2e-clean-duplicate.mjs`，真进程真 socket）：
       *   并发 2 次 ensureReady → spawn 计数 = 2，pids = ["36560","36252"]，
       *   前者成了孤儿进程。
       *
       * 现在先把整段逻辑包进 promise 并**立刻**挂到 state 上，再让它内部去 await。
       * 并发调用者共享同一个 promise。
       */
      // 桥挂了要重新拉起时，先读一次面板最新选择（切过账号后不能用旧快照）
      if (syncBridgeAccountConfig()) state.bridgeAliveAt = 0;
      const now = Date.now();
      if (now - (state.bridgeAliveAt || 0) < config.bridgeAliveTtlMs) return client;
      state.readyPromise = (async () => {
        const probe = await supervisor.probe();
        let restart = false;
        if (probe.state === 'running') {
          /*
           * 桥活着但还在服务**别的登录文件**：面板切号只重启了桥并写了
           * `.state.json`，插件进程里的 supervisor 要到下一次 ensure 才会
           * 跟着改。不在这里重启，用户会在面板上看到"已切到 B"，对话却仍
           * 扣 A 的额度。
           */
          if (supervisor.authFile && !authFileMatchesHealth(probe.health, supervisor.authFile)) {
            restart = true;
            log(`桥仍在服务旧账号（${probe.health?.authFile || '未知'}），按当前选择重启`);
          } else if (probe.staleBuild === true) {
            /*
             * 桥是当前账号的，但**跑的是旧脚本**：升级后端口上还是旧进程。
             * 原先这里直接 `return client`，`staleBuild` 被丢掉 —— 用户升级
             * 插件后一直被旧逻辑服务（思考档位/换号跟随/目录判定全是旧的），
             * 而且**永不重启**（实测 `.tmp-audit2/t11`：ensure 调用次数 = 0）。
             * `#ensure` 里本来就有构建比对，这里必须把判定交给它。
             */
            restart = true;
            log(`桥仍是旧构建（${probe.bridgeBuild || '未知'} -> ${probe.expectedBuild || '当前'}），重启以加载新代码`);
          } else {
            state.bridgeAliveAt = now;
            return client;
          }
        }
        const result = await supervisor.ensure({ restart, readyTimeoutMs: config.autoStartTimeoutMs });
        state.lastEnsure = { at: Date.now(), ...result };
        if (!result.ok) {
          const err = new Error(result.error || '桥不可用');
          /*
           * 桥活着但登录凭据坏了（503：未登录 / 凭据过期）：必须归类 AUTH。
           * 旧实现一律抛普通错误 → 适配器按 TRANSPORT 处理（在 dsh 的可重试名单里，
           * 白重试两次，提示用户"去重启桥"而不是重新登录）。
           */
          if (result.state === 'unauthenticated' || result.state === 'degraded') err.code = CODE.AUTH;
          throw err;
        }
        adapter.invalidate();
        return client;
      })().finally(() => { state.readyPromise = null; });
      return state.readyPromise;
    },
  });

  // ── 0. 应用面板勾选的模型显示偏好 ─────────────────────────────────────
  // 用户在模型面板勾选"在 dsh 中显示"的清单持久化在 .model-prefs.json；
  // 启动时读回并应用到 adapter（与配置文件的 modelAllow 叠加：勾选清单优先 ——
  // 它是用户在界面上表达的最新意图）。
  const savedPrefs = readModelPrefs();
  if (savedPrefs) {
    if (savedPrefs.visible !== null || savedPrefs.hideAll || savedPrefs.includeUnofficial) {
      adapter.setFilter({
        // visible=null（只有 includeUnofficial 偏好）时必须保留 config.modelAllow，
        // 不能传空数组把它覆盖成“白名单为空”。
        allow: savedPrefs.visible === null ? undefined : savedPrefs.visible,
        hideAll: savedPrefs.hideAll,
        includeUnofficial: savedPrefs.includeUnofficial,
      });
    }
    if (savedPrefs.paramsByModel && Object.keys(savedPrefs.paramsByModel).length) {
      adapter.setModelParams(savedPrefs.paramsByModel);
    }
    if (savedPrefs.contextWindowByModel && Object.keys(savedPrefs.contextWindowByModel).length) {
      adapter.setContextWindows(savedPrefs.contextWindowByModel);
    }
    state.modelVisibility = {
      source: 'prefs',
      allow: savedPrefs.visible,
      hideAll: savedPrefs.hideAll,
      includeUnofficial: savedPrefs.includeUnofficial === true,
      contextWindowByModel: savedPrefs.contextWindowByModel || {},
      paramsByModel: savedPrefs.paramsByModel || {},
    };
    log(savedPrefs.hideAll
      ? '已应用模型显示偏好：全部隐藏（面板里点过「全不选」）'
      : (savedPrefs.visible === null
        ? `已应用模型偏好：显示跟随配置（含官方目录外：${savedPrefs.includeUnofficial ? '是' : '否'}）`
        : `已应用模型显示偏好：${savedPrefs.visible.length} 个模型`));
  }

  // ── 1. 旧路由清理（必须在注册自己的路由之前） ──────────────────────────
  try {
    const detected = detectLegacyRoutes({ settingsPath: dshPaths.settingsPath, patchPath: dshPaths.patchPath, provider: config.provider });
    state.legacy = { ...detected, cleaned: null };
    if (detected.found) {
      if (config.migrateLegacy) {
        const result = cleanLegacyRoutes({ settingsPath: dshPaths.settingsPath, patchPath: dshPaths.patchPath, provider: config.provider });
        // 清理后**重新探测**：否则面板/工具会一直拿着加载时的旧结论报警告
        const after = detectLegacyRoutes({ settingsPath: dshPaths.settingsPath, patchPath: dshPaths.patchPath, provider: config.provider });
        state.legacy = {
          found: after.found,
          files: after.files,
          detail: after.detail,
          cleaned: result,
          cleanedAt: new Date().toISOString(),
        };
        log(`已清理旧的 llm-pi-ai ${config.provider} 路由：`, JSON.stringify(result.files));
      } else {
        log(`检测到旧的 llm-pi-ai ${config.provider} 路由（migrateLegacy=false，未清理）：`, detected.files.join(', '));
      }
    }
  } catch (error) {
    log('旧路由探测失败（不影响启动）', error);
  }

  // ── 2. 注册原生 LLM 路由 ───────────────────────────────────────────────
  // `ctx.llm` 的访问**必须**走属性（服务代理会把 this.ctx 绑到调用方 fiber），
  // 提前取到局部变量再在异步重试里调用，绑定关系保持不变。
  const llm = ctx.llm;
  let adapterHandle = null;

  const registerRoute = (providerName) => {
    adapterHandle = llm.registerAdapter([providerName], adapter);
    state.route = { registered: true, provider: providerName, error: '', fallback: providerName !== config.provider };
    return adapterHandle;
  };

  /**
   * 通知 dsh 的 UI「模型拓扑变了」，让模型选择器重拉 listModels()。
   *
   * 为什么需要它：模型选择器不在每次打开时重查目录 —— 它订阅
   * `llm/adapters-updated` 事件（settings/document-updated、凭据变更、连接重置
   * 也会触发）。保存模型显示偏好只改了 adapter 内部的 filter，不产生任何事件，
   * UI 就一直显示旧清单 —— 用户保存完看到"模型数量没变"，就是这个原因。
   *
   * 实现取巧但安全：emitAdaptersUpdated() 本是 registerAdapter 的内部通知，
   * 这里把它当作"拓扑可能变了"的公开通知来用。防御式调用 —— 它不是文档化
   * 的公开 API，旧版 dsh 可能没有；没有就静默跳过，面板上会提示"重启一次 dsh
   * 后生效"作为兜底（见 onWritePrefs 的返回）。
   */
  const notifyAdaptersUpdated = () => {
    try {
      if (typeof llm?.emitAdaptersUpdated === 'function') {
        llm.emitAdaptersUpdated();
        return true;
      }
    } catch (error) {
      log('广播 llm/adapters-updated 失败（不影响偏好已保存）', error);
    }
    return false;
  };

  /*
   * 控制台（独立进程）也会写同一份按模型偏好（`workbuddy-model-prefs.json`）。
   * 监视文件变化，控制台改完上下文 / 输出预算后自动重读并应用到 adapter，不用重启 dsh。
   * 插件面板自己保存时已经即时 set + notify；这里只在内容真的不同时才广播。
   */
  const modelPrefsSync = createModelPrefsSync({
    paths: modelPrefsPaths,
    readPrefs: readModelPrefs,
    getContextWindows: () => (typeof adapter.contextWindowsSnapshot === 'function' ? adapter.contextWindowsSnapshot() : {}),
    getModelParams: () => (typeof adapter.modelParamsSnapshot === 'function' ? adapter.modelParamsSnapshot() : {}),
    applyPrefs: ({ contextWindowByModel, paramsByModel }) => {
      adapter.setContextWindows(contextWindowByModel);
      adapter.setModelParams(paramsByModel);
      state.modelVisibility = {
        ...(state.modelVisibility && typeof state.modelVisibility === 'object' ? state.modelVisibility : {}),
        contextWindowByModel,
        paramsByModel,
      };
    },
    notify: notifyAdaptersUpdated,
    log: (message, detail) => log(message, detail),
    intervalMs: 1000,
  });
  modelPrefsSync.start();
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => modelPrefsSync.stop(), 'workbuddy.model-prefs-sync');
  }

  /**
   * 桥启停 / 自动换号成功后的统一收尾：作废目录与账号相关缓存 + 后台重取目录 +
   * 通知宿主重拉模型清单。
   *
   * 旧实现只在部分路径 `adapter.invalidate()`：自动换号与 `workbuddy_bridge`
   * 工具重启桥既不广播（dsh 选择器不重拉）、也不清积分/签到缓存（面板显示旧账号数据）。
   */
  const refreshAfterBridgeChange = ({ warmup = true } = {}) => {
    adapter.invalidate();
    invalidateUpstreamCaches();
    if (warmup && typeof adapter.warmup === 'function') {
      Promise.resolve(adapter.warmup()).catch(() => {});
    }
    notifyAdaptersUpdated();
  };

  try {
    registerRoute(config.provider);
    log(`已注册原生模型路由：provider=${config.provider}（${config.displayName}）`);
  } catch (error) {
    const code = error?.code || '';
    state.route = { registered: false, provider: config.provider, error: String(error?.message || error), fallback: false, code };
    log(`注册 provider "${config.provider}" 失败：`, error?.message || error);
    // 撞名的典型原因是 llm-pi-ai 还握着旧路由（热重载需要一点时间），
    // 因此退避重试；仍失败则换一个不撞名的 route，保证功能可用。
    void (async () => {
      for (let attempt = 0; attempt < 6 && !state.route.registered; attempt += 1) {
        await sleep(400);
        try {
          registerRoute(config.provider);
          adapter.invalidate();
          log(`重试成功：provider=${config.provider}`);
          return;
        } catch (retryError) {
          state.route.error = String(retryError?.message || retryError);
        }
      }
      if (state.route.registered) return;
      try {
        registerRoute(config.fallbackProvider);
        log(`provider "${config.provider}" 被占用，已改用 "${config.fallbackProvider}" 兜底（模型选择器里仍显示 ${config.displayName}）`);
      } catch (fallbackError) {
        state.route = {
          registered: false,
          provider: config.provider,
          error: `注册失败：${state.route.error}；兜底 "${config.fallbackProvider}" 也失败：${fallbackError?.message || fallbackError}`,
          fallback: false,
        };
        log(state.route.error);
      }
    })();
  }

  // ── 3. 运行态快照（入口页 / 工具共用） ─────────────────────────────────
  const CHECKIN_TTL_MS = 30 * 60 * 1000;
  /** 本地自然日键：缓存跨午夜必须失效，否则 00:00 后仍显示“今日已签到”。 */
  const localDayKey = () => {
    const d = new Date();
    const p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  const QUOTA_TTL_MS = 120 * 1000;
  /** 旧积分最多展示 24 小时；超过后只显示加载中并重新取分 */
  const QUOTA_DISPLAY_MAX_AGE_MS = 24 * 60 * 60 * 1000;

  /**
   * 桥当前服务的是**哪个账号**。
   *
   * 来源（按可靠度）：/health 的 userId > 令牌剩余与 health.auth 一致性。
   * 拿不到时返回 null（探测未就绪 / 旧桥），调用方此时**不要**误判成"账号变了"。
   */
  function bridgeAccountOf(probe) {
    const userId = probe?.health?.auth?.userId;
    return typeof userId === 'string' && userId ? userId : null;
  }

  /**
   * 账号身份变化时的缓存失效。
   *
   * 这是「换账号后积分还是上一个的」那个 bug 的根治点：控制台切账号只清**它自己**
   * 进程里的缓存（`invalidateQuotaCache()`），插件进程里的 quotaCache（120s）/
   * checkinCache（30min）没人清 —— 面板就会把 A 账号的积分挂在 B 账号头上。
   * 现在所有跨账号的缓存值都打上账号标记，快照时发现身份不一致立即作废并强制重取。
   */
  /**
   * 桥进程换代（重启/升级/崩溃后重拉）时作废适配器目录并通知 dsh。
   *
   * 账号没变、只是桥重启的情况下，`reconcileAccount` 不会触发；但目录/思考
   * 档位是桥代码算的 —— 不重拉的话，dsh 选择器最多要等一个目录 TTL 才更新
   * （issue #5 的「升级后仍显示六档位」在桥被控制台重启时同样会复现）。
   */
  function reconcileBridgeProcess(probe) {
    if (probe.state !== 'running') return false;
    const pid = Number(probe.health?.pid) || 0;
    const build = String(probe.health?.build || '');
    const changed = (state.bridgePid && pid && pid !== state.bridgePid)
      || (state.bridgeBuild && build && build !== state.bridgeBuild);
    if (pid) state.bridgePid = pid;
    if (build) state.bridgeBuild = build;
    if (changed) {
      log(`桥进程已换代（pid ${state.bridgePid}，build ${state.bridgeBuild || '?'}）：重拉模型目录`);
      adapter.invalidate();
      notifyAdaptersUpdated();
    }
    return changed;
  }

  function reconcileAccount(probe) {
    const account = bridgeAccountOf(probe);
    // 桥还没就绪 / 旧桥没有 userId：保留现状（不能用 null 去作废有效缓存）
    if (account === null) return { changed: false, account: state.bridgeAccount };
    if (state.bridgeAccount === null) {
      // 首次观察到身份：只记录，不清缓存（缓存可能本来就是空的）
      state.bridgeAccount = account;
      // 从磁盘恢复的积分缓存可能属于别的账号：首屏不能把旧账号积分挂到新账号头上。
      if (state.quotaCache.value && state.quotaCache.account && state.quotaCache.account !== account) {
        log('持久化积分缓存属于另一个账号：作废');
        state.quotaCache = { at: 0, value: null, error: '', account: null };
        clearPersistedQuotaCache();
      }
      return { changed: false, account };
    }
    if (state.bridgeAccount !== account) {
      log(`桥的登录账号已变化（${state.bridgeAccount} → ${account}）：作废积分/签到缓存`);
      state.quotaCache = { at: 0, value: null, error: '', account: null };
      clearPersistedQuotaCache();
      state.checkinCache = { at: 0, value: null, error: '', account: null, day: '' };
      // 模型目录也属于"账号视角"的数据（不同账号可见模型可能不同）。
      // 只作废并通知选择器；让 listModels 在 UI 需要时再取，避免在探测路径里
      // 额外打一次上游（控制台切号后桥可能还在重启）。
      adapter.invalidate();
      notifyAdaptersUpdated();
      state.bridgeAccount = account;
      return { changed: true, account };
    }
    return { changed: false, account };
  }

  /**
   * 发起一次签到状态刷新（不 await）。在途去重：并发调用只会打一次上游。
   * 快照里始终返回缓存值，最坏情况是"少一次数据"，绝不会把状态查询拖慢。
   */
  function maybeRefreshCheckin(bridgeState) {
    if (bridgeState !== 'running') return;
    if (state.checkinInflight) return;
    // 缓存里记录的账号与当前账号不一致时必须刷新（换账号后的第一次快照就要新值）
    const stale = state.checkinCache.value && state.checkinCache.account !== state.bridgeAccount;
    const expiredByDay = state.checkinCache.day !== localDayKey();
    if (state.checkinCache.value && !stale && !expiredByDay
      && Date.now() - state.checkinCache.at < CHECKIN_TTL_MS) return;
    if (!state.checkinCache.value && Date.now() - state.checkinCache.at < 5_000) return; // 刚失败过，别打爆
    const account = state.bridgeAccount;
    state.checkinInflight = (async () => {
      try {
        const value = await client.checkin({});
        // 只有身份没再变时才入缓存（极端：刷新期间又切了账号）
        if (state.bridgeAccount === account) {
          state.checkinCache = { at: Date.now(), value, error: '', account, day: localDayKey() };
        }
      } catch (error) {
        if (state.bridgeAccount === account) {
          state.checkinCache = {
          ...state.checkinCache,
          at: Date.now(),
          error: String(error?.message || error),
          account,
          day: localDayKey(),
        };
        }
      } finally {
        state.checkinInflight = null;
      }
    })();
    // 明确吞掉 rejection：这是后台刷新，失败了只记在缓存里
    state.checkinInflight.catch(() => {});
  }

  /**
   * 面板用来判断“网页搜索是否已接上本地桥”。
   *
   * 只读 settings/credentials，不发搜索请求（status 每 8 秒轮询，不能顺带
   * 消耗搜索额度）。真正的一键配置会再跑一次 verifyWorkBuddyWebSearch。
   */
  async function readWebSearchStatus({ bridgeState = 'stopped' } = {}) {
    const expectedBaseURL = `${supervisor.baseUrl}/v1`;
    const settings = ctx.get('settings');
    const credentials = ctx.get('credentials');
    const revert = state.webSearchPrevious?.ok
      ? {
        available: true,
        at: new Date(state.webSearchPrevious.at).toISOString(),
        previous: state.webSearchPrevious.summary,
      }
      : { available: false };
    const unavailable = {
      available: false,
      configured: false,
      pointsToBridge: false,
      providerSelected: false,
      provider: '',
      baseURL: '',
      apiKeyRef: '',
      expectedBaseURL,
      // issue #33：读不到 provider 时通道是「未知」，不是「需要接 WorkBuddy」。
      ...deriveSearchChannel({ section: undefined, webSection: undefined, expectedBaseURL, available: false }),
      reason: 'unavailable',
      revert,
    };
    /*
     * 真实 dsh 的 settings 服务**没有 `get(ns)`**：只有 describe/update/
     * replace。旧代码在这一步判 `typeof settings.get !== 'function'`，于是
     * 明明配置好了也永远显示“不可用”，面板只能退化成操作区里的一个按钮。
     */
    /*
     * 注意别叫 `config`：那会遮蔽闭包里的插件配置，下面 `config.localToken`
     * 就永远读到 undefined —— 令牌比对静默失效（面板显示 ready，搜索却 401）。
     */
    const searchConfig = readWebSearchConfig(settings);
    /*
     * 通道判定（issue #33）：**先**把「现在走的是哪条路」算出来，再谈就绪度。
     *
     * 顺序很重要。旧实现只有「已接入本地桥 / 未接入」两态，于是
     *   · 用户主动切到 DeepSeek 官方搜索 → 被当成「未接入」报警；
     *   · 用户自己配了第三方端点 → 也被报警；
     *   · 报警文案还断言「会消耗 DeepSeek 钱包」—— 对第三方通道是假话。
     * 现在通道是独立维度：`bridge` 才谈就绪，其余通道是**用户的选择**。
     */
    const channel = deriveSearchChannel({
      section: searchConfig.section,
      webSection: searchConfig.webSection,
      expectedBaseURL,
      available: searchConfig.available === true,
      configError: searchConfig.error === true,
    });
    if (!settings || searchConfig.source === 'none') {
      return {
        ...unavailable,
        ...deriveWebSearchReadiness({
          status: unavailable,
          bridgeState,
          verification: state.webSearchVerify,
          expectedBaseURL,
        }),
      };
    }
    if (searchConfig.error) {
      const base = {
        ...unavailable,
        ...channel,
        available: true,
        reason: 'error',
        error: '读取 dsh 搜索配置失败',
      };
      return {
        ...base,
        ...deriveWebSearchReadiness({
          status: base,
          bridgeState,
          verification: state.webSearchVerify,
          expectedBaseURL,
        }),
      };
    }
    if (!searchConfig.available) {
      const base = { ...unavailable, ...channel, available: true, reason: 'namespace-missing' };
      return {
        ...base,
        ...deriveWebSearchReadiness({
          status: base,
          bridgeState,
          verification: state.webSearchVerify,
          expectedBaseURL,
        }),
      };
    }

    const section = searchConfig.section;
    const webSection = searchConfig.webSection;

    const apiKeyRef = typeof section?.apiKeyEnv === 'string' ? section.apiKeyEnv : '';
    const literalKey = typeof section?.apiKey === 'string' && section.apiKey.length > 0;
    let keyConfigured = literalKey;
    if (!keyConfigured && apiKeyRef && credentials && typeof credentials.describe === 'function') {
      try {
        keyConfigured = (await credentials.describe(apiKeyRef))?.configured === true;
      } catch { /* 凭据服务读不到就按未配置处理，让面板提醒用户 */ }
    }

    /*
     * 只比对**实际引用**：不再回退 DEEPSEEK_API_KEY。否则用户只配了 DeepSeek
     * key 时，面板会把“搜索指向桥”误判成已接入，实际搜索 401。
     * resolve 只用于比较，不写日志、不回传客户端。
     */
    let tokenMatches = null;
    if (config.localToken) {
      if (literalKey) {
        tokenMatches = section.apiKey === config.localToken;
      } else if (apiKeyRef && credentials && typeof credentials.resolve === 'function') {
        try {
          const resolved = await credentials.resolve(apiKeyRef);
          if (resolved && typeof resolved.value === 'string') {
            tokenMatches = resolved.value === config.localToken;
          }
        } catch { tokenMatches = null; }
      }
    }

    const status = deriveWebSearchStatus({
      section,
      webSection,
      expectedBaseURL,
      keyConfigured,
    });
    const managed = looksLikeManagedSearchConfig({ section, webSection, expectedBaseURL });
    // describe() 拿不到 user 层时 explicit 保持 null = 未知；自动接入会等下一轮，
    // 不会把“不知道”当成“用户没配过”。
    const explicit = searchConfig.searchUser === null
      ? null
      : hasExplicitSearchOverride({
        section: searchConfig.searchUser,
        webSection: searchConfig.webUser || {},
        expectedBaseURL,
      });

    /*
     * 没有内存快照时仍允许撤销：只要当前配置带着本插件的指纹
     * （本机桥地址 + 插件专用凭据引用），就能安全地只摘掉我们写的那几项。
     * 这是自动接入之后重启 dsh 的常见路径 —— 快照没了，但用户仍应能反悔。
     */
    const revertState = state.webSearchPrevious?.ok
      ? {
        available: true,
        mode: 'snapshot',
        at: new Date(state.webSearchPrevious.at).toISOString(),
        previous: state.webSearchPrevious.summary,
      }
      : {
        available: managed,
        mode: managed ? 'clear' : 'none',
        previous: managed ? { baseURL: '', apiKeyRef: '', hadLiteralKey: false, provider: 'deepseek-official' } : null,
      };

    return {
      available: true,
      expectedBaseURL,
      keyConfigured,
      managed,
      explicit,
      revert: revertState,
      /*
       * `channel` / `deliberate` 是 issue #33 的核心输出：
       *   - `channel = bridge` 才谈「接没接上」，其余通道都算「按用户选择在跑」；
       *   - `deliberate = true` 表示这不是故障，面板**不得**把它放进待办/红字。
       * 保留原来平铺的 configured/pointsToBridge/.../reason 字段不动：旧面板还在读。
       */
      ...status,
      ...channel,
      // 只有「桥通道」的就绪度才说明问题；别的通道 ready 恒为 true（它不归我们管）。
      ...(channel.channel === SEARCH_CHANNEL_BRIDGE
        ? deriveWebSearchReadiness({
          status,
          bridgeState,
          tokenMatches,
          verification: state.webSearchVerify,
          expectedBaseURL,
        })
        : {
          // 非桥通道：不谎报「已接入」，也不谎报故障。
          ready: true,
          reason: '',
          bridgeState,
          tokenMatches,
          lastVerifiedAt: '',
          lastVerifySourceCount: null,
          lastVerifyError: '',
          lastVerifyStale: false,
          lastVerifyFailed: false,
          lastVerifyVerified: null,
        }),
    };
  }

  /** 搜索状态 + 自动接入进度（面板轮询只走这个入口）。 */
  async function webSearchStatus(options = {}) {
    const status = await readWebSearchStatus(options);
    const auto = state.webSearchAuto;
    return {
      ...status,
      auto: {
        enabled: auto.enabled === true,
        status: auto.status,
        reason: auto.reason,
        mode: auto.mode,
        error: auto.error,
        at: auto.at ? new Date(auto.at).toISOString() : '',
      },
    };
  }

  /** 后台刷新积分（在途去重）。同账号缓存过期或冷启动时先返回当前值，不让状态页被上游拖住。 */
  let bgQuotaInflight = null;
  function refreshQuotaInBackground(account) {
    if (bgQuotaInflight) return bgQuotaInflight;
    bgQuotaInflight = (async () => {
      try {
        const value = await client.quota();
        const quotaAccount = value && typeof value.account === 'string' ? value.account : '';
        if (quotaAccount && account && quotaAccount !== account) return;
        if (state.bridgeAccount === account) {
          const next = { at: Date.now(), value, error: '', account: quotaAccount || account };
          state.quotaCache = next;
          writePersistedQuotaCache(next);
        }
      } catch (error) {
        if (state.bridgeAccount === account) {
          const prev = state.quotaCache;
          state.quotaCache = {
            ...prev,
            at: prev.value ? prev.at : Date.now(),
            error: String(error?.message || error),
            account: account || prev.account,
            persisted: false,
          };
        }
      } finally {
        bgQuotaInflight = null;
      }
    })();
    bgQuotaInflight.catch(() => {});
    return bgQuotaInflight;
  }

  /**
   * 冷启动预热：桥已就绪时立刻后台取一次积分并写入 quotaCache，
   * 首次 `/workbuddy/status` 不必再同步等一个 600ms 级上游往返。
   * 任何失败都只吞掉，由后续快照/显式刷新重试，绝不能拖垮插件启动。
   */
  function prewarmStatusQuota(health) {
    try {
      const account = bridgeAccountOf({ health });
      if (state.bridgeAccount === null && account) state.bridgeAccount = account;
      refreshQuotaInBackground(state.bridgeAccount);
    } catch { /* 预热失败不影响启动；留给正常快照路径 */ }
  }

  /** 冷启动首次 status 最多等预热这么久；慢上游继续在后台，不把状态页拖到 600ms。 */
  const COLD_QUOTA_WAIT_MS = 80;

  async function snapshot({ signal, quota = false } = {}) {
    // 面板切号只改 .state.json；插件每次取快照前同步，保证下面的探测/重启
    // 用的是当前账号，而不是加载插件时的旧值。
    syncBridgeAccountConfig();
    const probe = await supervisor.probe(signal);
    const consoleProbe = await consoleSupervisor.probe({ signal, cached: true });
    // 桥换代（重启/升级）→ 目录与档位属于新代码，先作废旧缓存
    reconcileBridgeProcess(probe);
    // 再对账号：身份变了就作废全部跨账号缓存（含模型目录）
    const reconciliation = reconcileAccount(probe);
    /*
     * autoStart=false 时启动流程不会跑 warmup，目录缓存一直是空的 —— 快照
     * （/workbuddy/status、workbuddy_status 工具）于是报「桥目录 0 个可用模型」。
     * 桥在跑且缓存为空时补一次拉取：最多等 1.5 秒让本次快照带上目录，
     * 等不到就让后台继续，下一次快照自然拿到。
     */
    if (probe.state === 'running' && !adapter.catalogCache.models.length) {
      await waitAtMost(Promise.resolve(adapter.warmup()).catch(() => null), 1500);
    }
    /*
     * 旧积分展示的最长时限：超过 24 小时的缓存不再展示旧值（界面显示加载中），
     * 同时触发重新取分。24 小时内的缓存可先展示并在界面标注“X 小时前”。
     */
    if (state.quotaCache.value && (!Number.isFinite(state.quotaCache.at)
      || Date.now() - state.quotaCache.at > QUOTA_DISPLAY_MAX_AGE_MS)) {
      state.quotaCache = { at: 0, value: null, error: '', account: null };
      clearPersistedQuotaCache();
    }
    let quotaValue = state.quotaCache.value;
    let quotaError = state.quotaCache.error;
    const staleQuota = state.quotaCache.value && state.quotaCache.account !== state.bridgeAccount;
    const persistedQuota = state.quotaCache.persisted === true;
    const expiredQuota = Boolean(state.quotaCache.value) && !staleQuota
      && Date.now() - state.quotaCache.at > QUOTA_TTL_MS;
    const wantQuota = quota
      || !state.quotaCache.value
      || staleQuota
      || expiredQuota
      || persistedQuota;
    if (probe.state === 'running' && wantQuota) {
      const coldQuota = !state.quotaCache.value;
      if ((expiredQuota || coldQuota || persistedQuota) && !quota && !staleQuota) {
        /*
         * 同账号 TTL 过期：stale-while-revalidate。先返回手里的旧值（带 quotaAt 给界面
         * 标注更新时间），后台去取新值，下一次轮询拿到；不再每 120 秒把 status 拖慢
         * 一个上游往返（实测 550–680ms）。强制刷新（?quota=1 / /workbuddy/quota）仍同步等新值。
         *
         * 冷缓存（刚启动/没预热完）走同一思路：后台发起一次刷新，只做很短的有界等待
         * （本地桥快时首屏仍带积分），慢上游直接返回空积分，绝不把首次 status 拖到 600ms。
         * 账号切换（staleQuota）仍同步等新值，避免把旧账号积分挂到新账号名下。
         */
        const warm = refreshQuotaInBackground(state.bridgeAccount);
        if (coldQuota) {
          await waitAtMost(warm.catch(() => {}), COLD_QUOTA_WAIT_MS);
          quotaValue = state.quotaCache.value;
          quotaError = state.quotaCache.error;
        }
      } else {
        try {
          quotaValue = await client.quota(signal);
          /*
           * 桥现在会带回「这份余额属于哪个账号」。与探测到的桥账号不一致
           * 说明取数期间又换号了 —— 宁可这一轮显示「—」，也不要把上一个
           * 账号的余额挂在新账号下。
           */
          const quotaAccount = quotaValue && typeof quotaValue.account === 'string' ? quotaValue.account : '';
          if (quotaAccount && reconciliation.account && quotaAccount !== reconciliation.account) {
            quotaValue = null;
            quotaError = '积分属于另一个账号，正在重新读取';
            state.quotaCache = { at: 0, value: null, error: quotaError, account: null };
            clearPersistedQuotaCache();
          } else if (state.bridgeAccount === reconciliation.account) {
            // 身份没再变才入缓存（避免"取的是新账号、标记却是旧账号"的错位）
            const next = {
              at: Date.now(),
              value: quotaValue,
              error: '',
              account: quotaAccount || reconciliation.account,
            };
            state.quotaCache = next;
            writePersistedQuotaCache(next);
            quotaError = '';
          }
        } catch (error) {
          quotaError = String(error?.message || error);
          if (state.bridgeAccount === reconciliation.account) {
            const prev = state.quotaCache;
            state.quotaCache = {
              ...prev,
              at: prev.value ? prev.at : Date.now(),
              error: quotaError,
              account: reconciliation.account,
              persisted: false,
            };
          }
        }
      }
    }
    // 签到状态：TTL 30 分钟，而且**绝不阻塞** status。
    //
    // 这个接口会打到上游计费端点，而 /workbuddy/status 每 8 秒就要应答一次；
    // 一旦上游慢，await 它会把状态页一起拖住。所以这里只"发起"刷新（带在途
    // 去重），快照永远返回当前缓存值 —— 下一次快照自然拿到新值。
    maybeRefreshCheckin(probe.state);
    /**
     * 最近失败请求：概览页的待办提醒只需要"有几条失败"，不必把 20 条明细
     * 搬给客户端（那会每 15 秒重复搬一遍，且与 status 的 8 秒轮询重叠）。
     * 从本地账本现算，成本极低；桥没跑时给空数组（不阻塞、不报错）。
     */
    let recentFailed = [];
    if (probe.state === 'running') {
      try {
        const recent = await client.requests({ limit: 20, signal });
        recentFailed = (recent?.requests || []).filter((r) => !r.ok && r.probe !== true)
          .map((r) => ({
            t: r.t, model: r.model, status: r.status, code: r.code, error: r.error,
            // 概览页要按失败分类（账号/通道/额度）聚合提醒；漏掉这个字段会让
            // 「最近失败属于账号/通道问题」的优先提醒永远不触发。
            ...(typeof r.failureKind === 'string' ? { failureKind: r.failureKind } : {}),
          }));
      } catch { /* 账本读不到就当"没有失败"，不要因此让整页报错 */ }
    }
    const catalog = adapter.catalogCache.models;
    return {
      bridge: {
        state: probe.state,
        health: probe.health || null,
        error: probe.error || '',
        /** 端口上的桥是不是当前插件里的脚本（旧进程会没有 build） */
        build: probe.bridgeBuild || probe.health?.build || '',
        expectedBuild: probe.expectedBuild || '',
        staleBuild: probe.staleBuild === true,
      },
      /** 控制台：数据界面在它那儿，插件只报状态与地址。 */
      console: {
        state: consoleProbe.state,
        url: consoleSupervisor.url,
        error: consoleProbe.error || '',
        /** 端口上的页面是不是当前插件里的控制台代码（旧进程没有 meta） */
        build: consoleProbe.build || '',
        expectedBuild: consoleProbe.expectedBuild || '',
        staleBuild: consoleProbe.staleBuild === true,
        /** true = 这个实例是插件拉起的（插件有权停它）。进程退出会清掉归属，
         *  所以还要确认端口上确实在跑，避免把"起过但已退出"报成可管理。 */
        managed: consoleSupervisor.spawnedPid !== null && consoleProbe.state === 'running',
        autoStart: config.consoleAutoStart,
      },
      config: {
        provider: state.route.provider,
        configuredProvider: config.provider,
        fallbackProvider: config.fallbackProvider,
        displayName: config.displayName,
        bridgeUrl: supervisor.baseUrl,
        consoleUrl: consoleSupervisor.url,
        projectRoot,
        autoStart: config.autoStart,
        autoWebSearch: config.autoWebSearch,
        consoleAutoStart: config.consoleAutoStart,
        migrateLegacy: config.migrateLegacy,
        logPath: supervisor.logPath,
        scriptPath: supervisor.scriptPath,
        modelAllow: config.modelAllow,
        modelDeny: config.modelDeny,
      },
      route: { ...state.route },
      directory: toDirectory(catalog, { contextWindows: adapter.contextWindowsSnapshot() }),
      catalogAt: adapter.catalogCache.at ? new Date(adapter.catalogCache.at).toISOString() : null,
      catalogError: adapter.catalogError || '',
      legacy: { found: state.legacy.found, files: state.legacy.files, cleaned: state.legacy.cleaned },
      /** 网页搜索是否已指向本地桥（面板据此高亮提醒并给一键接入按钮） */
      webSearch: await webSearchStatus({ bridgeState: probe.state }),
      quota: quotaValue,
      quotaError,
      /** 上次成功读到积分的时刻（ISO）；面板用它显示"更新于" */
      quotaAt: state.quotaCache.at ? new Date(state.quotaCache.at).toISOString() : null,
      /** 这份积分属于哪个账号（health.auth.userId）；与 bridgeAccount 不一致说明缓存还没换新 */
      quotaAccount: state.quotaCache.account,
      /** 桥当前登录的账号（本快照探测到的）——重启 dsh 后可在面板核对它与 quotaAccount 一致 */
      bridgeAccount: state.bridgeAccount,
      /**
       * 桌面登录文件里当前的账号（桥 /health 顺带读出）。
       * 与 bridgeAccount 不同 = 桌面已换号、但桥还在用插件账号另一条凭据
       * （或反过来），面板要把这件事说清楚，不能让人以为两者是同一个钱包。
       */
      desktopAccount: probe.health?.credential?.desktopUserId || '',
      checkin: state.checkinCache.value,
      checkinError: state.checkinCache.error || '',
      checkinAccount: state.checkinCache.account,
      /** 最近 20 条里的失败（概览页待办提醒用；避免客户端为"数几条"再拉一次明细） */
      recentFailed,
      dsh: { home: dshPaths.home, profile: dshPaths.profile, profileDir: dshPaths.profileDir, settingsPath: dshPaths.settingsPath, patchPath: dshPaths.patchPath },
      client: clientGraphSummary(ctx.get('clientModules')),
      runtime: { version: PLUGIN_VERSION, node: process.version, pid: process.pid, pluginDir: PLUGIN_DIR },
      sampleModel: pickDefaultModel(catalog),
    };
  }

  // ── 4. 工具 ────────────────────────────────────────────────────────────
  if (config.tools) {
    useService('tools', (tools) => {
      let count = 0;
      for (const definition of createTools({
        snapshot, supervisor, consoleSupervisor, client, adapter,
        // 工具内的桥启停 / 账号握手也要与路由入口一致：先同步 .state.json 的账号选择，
        // 变更成功后作废缓存、重取目录并广播。
        syncBridgeAccountConfig,
        onBridgeChanged: (opts) => refreshAfterBridgeChange(opts),
        onUpstreamMutation: () => invalidateUpstreamCaches(),
      })) {
        try {
          tools.register(definition);
          count += 1;
        } catch (error) {
          log(`注册工具 ${definition.name} 失败`, error);
        }
      }
      log(`已注册 ${count} 个工具（workbuddy_status/models/usage/checkin/web_search/video/image/bridge）`);
    });
  }

  // ── 5. 斜杠命令 ────────────────────────────────────────────────────────
  if (config.commands) {
    useService('commands', (commands) => {
      try {
        commands.register({
          name: 'workbuddy',
          description: 'WorkBuddy 中转：状态 / 登录 / 模型 / 用量 / 签到 / 启停桥 / 网页搜索 / 打开控制台 / 清理旧路由（视频/图片生成用工具，不占斜杠命令）',
          input: { hint: 'status | login | logout [uid前缀] | models | usage | checkin | console | websearch | start | stop | restart | cleanup' },
          async handler({ rawInput, signal }) {
            const parts = String(rawInput || '').trim().split(/\s+/).filter(Boolean);
            const arg = parts[0] || 'status';
            const sub = parts[1] || '';
            try {
              if (arg === 'console' || arg === 'ui') {
                const result = await consoleSupervisor.ensure({ signal });
                /* 用户显式要控制台 → 就绪后打开一次浏览器（见 openInBrowser 注释） */
                const opened = result.ok ? consoleSupervisor.openInBrowser() : { ok: false };
                return result.ok
                  ? {
                    kind: 'success',
                    text: `控制台已就绪：${consoleSupervisor.url}${result.reused ? '（复用已在运行的实例）' : '（本次新拉起）'}`
                      + (opened.ok ? '\n已在浏览器中打开。' : '\n（没能自动打开浏览器，请手动访问上面的地址）')
                      + '\n逐条请求、趋势图、CSV 导出、账号切换、签到与诊断都在那里。',
                  }
                  : { kind: 'error', text: `控制台启动失败：${result.error}` };
              }
              if (arg === 'start' || arg === 'restart') {
                syncBridgeAccountConfig();
                // 用户显式输入的命令：即使 autoStart=false 也算手动启动（manual）
                const result = await supervisor.ensure({ restart: arg === 'restart', signal, manual: true });
                refreshAfterBridgeChange({ warmup: result.ok });
                return result.ok
                  ? { kind: 'success', text: `桥已就绪：${supervisor.baseUrl}/v1（pid ${result.health?.pid}${result.reused ? '，复用已有实例' : ''}）` }
                  : { kind: 'error', text: `桥启动失败：${result.error}` };
              }
              if (arg === 'stop') {
                const result = await supervisor.stop(signal);
                refreshAfterBridgeChange({ warmup: false });
                return result.ok
                  ? { kind: 'success', text: result.stopped ? '桥已停止。' : '桥本来就没在运行。' }
                  : { kind: 'error', text: `停止失败：${result.error}` };
              }
              if (arg === 'cleanup') {
                const detected = detectLegacyRoutes({ settingsPath: dshPaths.settingsPath, patchPath: dshPaths.patchPath, provider: config.provider });
                if (!detected.found) return { kind: 'success', text: '没有检测到旧的 llm-pi-ai workbuddy 路由，无需清理。' };
                const result = cleanLegacyRoutes({ settingsPath: dshPaths.settingsPath, patchPath: dshPaths.patchPath, provider: config.provider });
                const lines = result.files.map((f) => `${f.path}：${f.changed ? `已清理（备份 ${f.backup}）` : f.reason}`);
                return { kind: 'success', text: `旧路由清理完成：\n${lines.join('\n')}` };
              }
              if (arg === 'websearch' || arg === 'web-search') {
                const result = await enableWebSearch();
                const base = `网页搜索已指向本地桥：${result.baseURL}（凭据 ${result.apiKeyRef}，不覆盖 DEEPSEEK_API_KEY）`;
                if (result.verified === true) {
                  return { kind: 'success', text: `${base}\n自检通过：dsh 的 web 服务已从桥拿到 ${result.sourceCount} 条结果。` };
                }
                if (result.verified === false) {
                  return { kind: 'error', text: `${base}\n配置已保存，但自检失败：${result.verifyError}\n可直接重跑 /workbuddy websearch，或看桥日志里的 web_search (anthropic)。` };
                }
                return { kind: 'success', text: `${base}\n当前 dsh 没有可用的 web 服务，未能自检；请随手搜一次确认。` };
              }
              if (arg === 'login') {
                /*
                 * 两步式：第一次发起并给出 URL，第二次（浏览器授权后再跑）检查结果。
                 * 面板里有自动轮询；斜杠命令不长期占用会话，所以做成幂等的"再跑一次"。
                 */
                const pending = state.pendingLogin;
                if (pending && Date.now() - pending.at < 10 * 60 * 1000) {
                  let result;
                  try { result = await client.deviceLoginPoll(pending.state, signal); }
                  catch (error) { return { kind: 'error', text: `检查登录状态失败：${error?.message || error}` }; }
                  if (result?.status === 'ready') {
                    state.pendingLogin = null;
                    adapter.invalidate();
                    adapter.warmup().then(() => notifyAdaptersUpdated(), () => notifyAdaptersUpdated());
                    invalidateUpstreamCaches();
                    return { kind: 'success', text: `登录成功：${result.account?.uid || ''}。已切换为插件账号。` };
                  }
                  return {
                    kind: 'success',
                    text: `尚未完成授权。请在浏览器打开：\n${pending.url}\n完成后再次运行 /workbuddy login 检查结果。`,
                  };
                }
                try {
                  const started = await client.deviceLoginStart({ region: config.loginRegion || 'cn', open: true }, signal);
                  state.pendingLogin = { state: started.state, url: started.url, at: Date.now() };
                  return {
                    kind: 'success',
                    text: `已尝试打开浏览器授权页（10 分钟内有效）。若没有自动打开，请手动访问：\n${started.url}\n完成后再次运行 /workbuddy login 检查结果。`,
                  };
                } catch (error) {
                  return { kind: 'error', text: `发起登录失败：${error?.message || error}` };
                }
              }
              if (arg === 'logout') {
                try {
                  const list = await client.authCredentials(signal);
                  const creds = Array.isArray(list?.credentials) ? list.credentials : [];
                  if (!creds.length) return { kind: 'success', text: '没有插件账号可退出。' };
                  const target = sub
                    ? creds.find((c) => String(c.uid).startsWith(sub))
                    : (creds.length === 1 ? creds[0] : null);
                  if (!target) {
                    const lines = creds.map((c) => `- ${String(c.uid).slice(0, 8)}…`
                      + `${c.nickname ? `（${c.nickname}）` : ''}${c.active ? ' [使用中]' : ''}`);
                    return {
                      kind: 'success',
                      text: `有 ${creds.length} 个插件账号，请指定 uid 前缀：\n${lines.join('\n')}`,
                    };
                  }
                  await client.authLogout(target.uid, signal);
                  adapter.invalidate();
                  adapter.warmup().then(() => notifyAdaptersUpdated(), () => notifyAdaptersUpdated());
                  invalidateUpstreamCaches();
                  return { kind: 'success', text: '已清除该插件账号的凭据（不影响上游账号）。' };
                } catch (error) {
                  return { kind: 'error', text: `退出失败：${error?.message || error}` };
                }
              }
              if (arg === 'models') {
                const catalog = await adapter.catalog({ signal });
                const lines = catalog.slice(0, 40).map((m) => `- ${m.id}${m.name ? `（${m.name}）` : ''}`);
                return { kind: 'success', text: `可用模型 ${catalog.length} 个：\n${lines.join('\n')}${catalog.length > 40 ? '\n…' : ''}` };
              }
              if (arg === 'usage') {
                const usage = await client.usage({ days: 7, signal });
                const total = usage?.total || {};
                return { kind: 'success', text: `最近 7 天：${total.calls || 0} 次调用，失败 ${total.failed || 0} 次，输入 ${total.promptTokens || 0} / 输出 ${total.completionTokens || 0} tokens，积分 ${typeof total.credit === 'number' ? total.credit.toFixed(2) : 0}` };
              }
              if (arg === 'checkin') {
                const result = await client.checkin({ signal });
                const s = result?.status || {};
                return { kind: 'success', text: `签到：${s.todayCheckedIn ? '今日已签' : '今日未签'}${typeof s.streakDays === 'number' ? `，连续 ${s.streakDays} 天` : ''}` };
              }
              const snap = await snapshot({ signal, quota: true });
              const lines = [
                `桥：${snap.bridge.state}${snap.bridge.health ? `（pid ${snap.bridge.health.pid}，已运行 ${Math.round((snap.bridge.health.uptimeMs || 0) / 60000)} 分钟）` : ''}`,
                `凭据：${snap.bridge.health?.credential?.source || '—'}${snap.bridge.health?.credential?.storeMode === 'memory' ? '（仅内存）' : ''}`,
                `地址：${snap.config.bridgeUrl}/v1`,
                `路由：${snap.route.registered ? `已注册 provider=${snap.route.provider}` : `未注册（${snap.route.error}）`}`,
                `模型：桥目录 ${snap.directory.length} 个`,
                `控制台：${snap.console.state === 'running' ? snap.console.url : `未运行（${snap.console.error || '未启动'}）`}`,
                snap.quota && (snap.quota.unlimited === true || (typeof snap.quota.total === 'number' && snap.quota.total < 0))
                  ? '积分：不限量'
                  : (snap.quota?.total !== undefined ? `积分：${snap.quota.total}` : ''),
                snap.legacy.found ? `注意：仍有旧路由 ${snap.legacy.files.join('、')}（用 /workbuddy cleanup 清理）` : '',
              ].filter(Boolean);
              return { kind: 'success', text: lines.join('\n') };
            } catch (error) {
              return { kind: 'error', text: `执行失败：${error?.message || error}` };
            }
          },
        });
        log('已注册 /workbuddy 命令');
      } catch (error) {
        log('注册 /workbuddy 命令失败', error);
      }
    });
  }

  /**
   * 上游会发生"余额/状态改变"的操作（领取签到等）成功后调用：
   * 立即作废插件侧的积分/签到缓存，让下一次快照重新打上游。
   * 没有它，面板在领取后最长 120 秒还显示旧余额（与换号 bug 同源的缓存一致性缺口）。
   */
  function invalidateUpstreamCaches() {
    state.quotaCache = { ...state.quotaCache, at: 0, value: null, persisted: false };
    clearPersistedQuotaCache();
    state.checkinCache = { ...state.checkinCache, at: 0, value: null };
  }

  /** 最近一次自检的写入口；只持久化在内存里，面板轮询时读取。 */
  async function runWebSearchVerify() {
    const verification = await verifyWorkBuddyWebSearch({ web: ctx.get('web') });
    state.webSearchVerify = {
      at: Date.now(),
      verified: verification.verified,
      sourceCount: verification.sourceCount ?? null,
      error: verification.verifyError || '',
      baseURL: `${supervisor.baseUrl}/v1`,
    };
    return verification;
  }

  let webSearchEnableInflight = null;

  /**
   * 一键把 dsh 的网页搜索切到 WorkBuddy：
   *   - 先确保桥在跑（拿当前 host/port/令牌）；
   *   - 把令牌写进 dsh credentials 的**独立引用**，不覆盖 DEEPSEEK_API_KEY；
   *   - 把 web-search-deepseek 的 baseURL 指到本地桥 /v1。
   *
   * 多个窗口同时点按钮时复用同一个在途任务：重复写配置没有意义，还会重复
   * 触发真实搜索自检、消耗搜索额度。
   */
  function enableWebSearch({ auto = false, reason = '' } = {}) {
    if (webSearchEnableInflight) return webSearchEnableInflight;
    const runReason = reason || (auto ? 'auto' : 'manual');
    webSearchEnableInflight = (async () => {
      state.webSearchAuto = {
        ...state.webSearchAuto,
        enabled: config.autoWebSearch,
        status: 'configuring',
        mode: auto ? 'auto' : 'manual',
        reason: runReason,
        at: Date.now(),
        error: '',
      };
      syncBridgeAccountConfig();
      /*
       * ## `autoStart: false` 时**绝不能**顺手把桥拉起来（实测缺陷，2026-11-06）
       *
       * `autoStart` 是一个用户明确配置的开关（"别自动帮我起桥"）。原先这里
       * 无条件 `supervisor.ensure(...)`，而启动路径
       * `index.js:2409` 的 `maybeAutoConfigureWebSearch('startup')` 被刻意放在
       * `if (config.autoStart)` 分支**之外**，于是：`autoStart=false` +
       * `autoWebSearch=true`（默认就是 true）→ 仍然 spawn 一个桥进程。
       *
       * 实测（`.tmp-audit2/t31-autostart-false-websearch.mjs`，端到端）：
       *   autoStart = false | autoWebSearch = true
       *   supervisor.ensure 被调用次数 = 1（应为 0）
       *
       * 现在：不自动起桥时，只接受**已经在跑**的桥；没在跑就给一条能照着做的
       * 错误，而不是偷偷替用户违反设置。手动点按钮同样遵守这条 —— 用户要的是
       * "接入搜索"，不是"顺便帮我起一个我明确关掉的进程"。
       */
      if (!config.autoStart) {
        const probe = await supervisor.probe();
        const alive = probe.state === 'running' || probe.state === 'degraded' || probe.state === 'unauthenticated';
        if (!alive) {
          throw new Error(
            'autoStart 已关闭，且端口上没有正在运行的桥。'
            + '请先手动启动桥（或把 autoStart 设回 true），再接入网页搜索。'
            + `当前状态：${probe.state}${probe.error ? `（${probe.error}）` : ''}`,
          );
        }
      }
      const ready = config.autoStart
        ? await supervisor.ensure({ readyTimeoutMs: config.autoStartTimeoutMs })
        : { ok: true, state: 'running' };
      if (!ready.ok) throw new Error(ready.error || ready.state || 'bridge is not ready');
      /*
       * 只保留**第一次接入前**的快照：用户点“重新接入”时不能把原始配置覆盖掉。
       * 快照含旧凭据值，仅存内存，不写日志、不进 HTTP 响应。
       */
      if (!state.webSearchPrevious) {
        const previous = await snapshotWorkBuddyWebSearch({
          settings: ctx.get('settings'),
          credentials: ctx.get('credentials'),
        });
        state.webSearchPrevious = previous.ok ? previous : null;
        log(previous.ok
          ? 'web search previous configuration captured for restore'
          : 'web search previous configuration is not restorable on this host');
      }
      // 配置即将变化：旧的自检结果不再代表当前链路。
      state.webSearchVerify = { at: 0, verified: null, sourceCount: null, error: '', baseURL: '' };
      const result = await configureWorkBuddyWebSearch({
        settings: ctx.get('settings'),
        credentials: ctx.get('credentials'),
        baseURL: `${supervisor.baseUrl}/v1`,
        token: config.localToken,
      });
      // 用 dsh 自己的 web 服务跑一次，令牌/桥/热更任何一环不对都会在这里暴露。
      const verification = await runWebSearchVerify();
      const failed = verification.verified === false;
      state.webSearchAuto = {
        ...state.webSearchAuto,
        enabled: config.autoWebSearch,
        status: failed ? 'failed' : 'done',
        mode: auto ? 'auto' : 'manual',
        reason: failed ? 'verify' : runReason,
        at: Date.now(),
        error: failed ? verification.verifyError || '' : '',
        // 自检失败不无限重试：桥/登录修好后由面板或下一次启动再试。
        nextAt: failed ? Date.now() + 300_000 : 0,
      };
      log('web search configured -> bridge', result.baseURL,
        verification.verified === true ? `verified sources=${verification.sourceCount}`
          : verification.verified === false ? `verify failed: ${verification.verifyError}`
            : 'verification skipped (no web service)');
      return { ...result, ...verification };
    })().catch((error) => {
      // 写配置/自检失败也要落地状态：否则面板会一直显示“配置中”，
      // 用户既不知道失败，也不知道可以重试。
      state.webSearchAuto = {
        ...state.webSearchAuto,
        enabled: config.autoWebSearch,
        status: 'failed',
        reason: 'error',
        error: String(error?.message || error),
        at: Date.now(),
        nextAt: Date.now() + 60_000,
      };
      throw error;
    }).finally(() => { webSearchEnableInflight = null; });
    return webSearchEnableInflight;
  }

  /**
   * 启动时自动接入（issue #7）。
   *
   * 目标不是“替用户做决定”，而是消除「插件装了、搜索却还走 DeepSeek 并 401」
   * 这个默认坏状态：
   *   - 用户显式选过后端（baseURL / key / provider）→ 一律不动；
   *   - 桥还没起来 / 没登录 → 先等，后面由身份轮询再触发；
   *   - 已经接好但桥令牌变了 / 端口换了 → 自愈（只在我们自己写过的配置上）；
   *   - 用户点过「恢复接入前配置」→ 记 opted-out，不再自动接回。
   */
  async function maybeAutoConfigureWebSearch(trigger = 'startup') {
    const auto = state.webSearchAuto;
    if (!config.autoWebSearch) {
      if (auto.status !== 'disabled') {
        state.webSearchAuto = { ...auto, enabled: false, status: 'disabled', reason: 'disabled', at: Date.now() };
      }
      return;
    }
    if (auto.inflight) return;
    if (auto.status === 'done' || auto.status === 'opted-out') return;
    if (Date.now() < (auto.nextAt || 0)) return;

    auto.inflight = true;
    const wait = (reason, ms) => {
      state.webSearchAuto = {
        ...state.webSearchAuto,
        enabled: true,
        status: 'waiting',
        reason,
        at: Date.now(),
        nextAt: Date.now() + ms,
        inflight: false,
      };
    };
    try {
      // 没有桥脚本（未安装完整分发包 / 单测空目录）就不要探测：自动接入
      // 必须建立在「这个插件真的能拉起或复用桥」之上。
      if (!existsSync(supervisor.scriptPath)) return;
      const settings = ctx.get('settings');
      const credentials = ctx.get('credentials');
      if (!settings || !credentials) {
        // settings/credentials 通常比插件晚几十毫秒挂载；5 秒后由身份轮询补试，
        // 不必让用户对着“等待中”等 15 秒。
        wait('services', 5_000);
        return;
      }
      const probe = await supervisor.probe();
      const status = await readWebSearchStatus({ bridgeState: probe.state });
      /*
       * `explicit` 为 null = describe() 还拿不到 user 层（宿主服务未就绪/太旧）。
       * 此时不能假设用户没配过，也不该立刻放弃：先等，等到了再判断。
       */
      if (status.explicit !== true && status.explicit !== false) {
        wait('settings', 5_000);
        return;
      }
      const decision = decideWebSearchAutoSetup({
        enabled: true,
        status,
        explicitOverride: status.explicit === true,
        managed: status.managed === true,
        bridgeState: probe.state,
      });
      if (decision.action === 'wait') {
        wait(decision.reason, 15_000);
        return;
      }
      if (decision.action === 'skip') {
        state.webSearchAuto = {
          ...state.webSearchAuto,
          enabled: true,
          status: decision.reason === 'configured' ? 'done' : 'skipped',
          reason: decision.reason,
          at: Date.now(),
          nextAt: 0,
          error: '',
          inflight: false,
        };
        if (decision.reason === 'explicit') {
          log('web search auto setup skipped: user has an explicit search configuration');
        }
        return;
      }

      // 保持 inflight：enableWebSearch 可能要跑 30s（冷启动桥）+ 20s 自检，
      // 期间身份轮询不能另起一条自动接入流程。
      state.webSearchAuto = {
        ...state.webSearchAuto,
        enabled: true,
        status: 'configuring',
        reason: decision.reason,
        at: Date.now(),
        error: '',
        inflight: true,
      };
      log(`web search auto setup (${trigger}): ${decision.reason}`);
      const result = await enableWebSearch({ auto: true, reason: decision.reason });
      log(result.verified === false
        ? `web search auto setup failed: ${result.verifyError}`
        : `web search auto setup done${result.verified === true ? ` (sources=${result.sourceCount})` : ''}`);
    } catch (error) {
      state.webSearchAuto = {
        ...state.webSearchAuto,
        enabled: true,
        status: 'failed',
        reason: 'error',
        error: String(error?.message || error),
        at: Date.now(),
        nextAt: Date.now() + 60_000,
        inflight: false,
      };
      log('web search auto setup failed', error);
    } finally {
      if (state.webSearchAuto.inflight) state.webSearchAuto = { ...state.webSearchAuto, inflight: false };
    }
  }

  /**
   * 恢复 dsh 的搜索配置。
   *
   * 两条路：
   *   - 本次会话点过接入 → 用内存快照精确恢复原分节与原凭据；
   *   - 自动接入后重启过 dsh（快照已随内存丢失）→ 只摘掉本插件写进去的字段。
   * 两条路都会留下“用户选择”标记，避免下次启动又被自动接回去。
   */
  async function revertWebSearch() {
    const settings = ctx.get('settings');
    const credentials = ctx.get('credentials');
    const previous = state.webSearchPrevious;
    let result;
    if (previous?.ok) {
      result = await restoreWorkBuddyWebSearch({ settings, credentials, snapshot: previous });
      const optOut = await markWorkBuddyWebSearchOptOut({ settings });
      result = { ...result, optOut };
    } else {
      result = await resetWorkBuddyWebSearchOverrides({
        settings,
        credentials,
        expectedBaseURL: `${supervisor.baseUrl}/v1`,
      });
      result = { ...result, optOut: { marked: true, reason: 'clear' } };
    }
    state.webSearchPrevious = null;
    state.webSearchAuto = {
      ...state.webSearchAuto,
      status: 'opted-out',
      reason: 'reverted',
      mode: '',
      at: Date.now(),
      nextAt: 0,
      error: '',
    };
    state.webSearchVerify = { at: 0, verified: null, sourceCount: null, error: '', baseURL: '' };
    log('web search configuration restored', result.optOut?.marked ? '(auto setup disabled)' : '');
    return result;
  }

  /**
   * 把网页搜索**手动切到 DeepSeek 官方**（issue #33）。
   *
   * 与 `enableWebSearch()` 对称：那个是「切到 WorkBuddy」，这个是「切回去」。
   * 三点必须在宿主侧做，不能只让面板改字段：
   *
   *   1. **先存快照**：切走之前把 dsh 的搜索配置存一份。这样用户点错了也能
   *      「恢复接入前配置」回来 —— 而快照只在内存里，含令牌也不能落盘；
   *   2. **关掉自动接入**：这是用户明确的选择，必须让状态机记下来
   *      （`webSearchAuto = opted-out`），否则下一次身份轮询/重启又会接回桥，
   *      表现为"我明明切走了，它自己又跳回去"（正是 issue #33 说的不尊重选择）；
   *   3. **第三方端点要确认**：那是用户自己的配置，静默抹掉既越权也让他下次
   *      无处可去。`confirmExternal` 由面板在二次确认后传入。
   *
   * @param {{confirmExternal?: boolean}} [options]
   */
  async function disableWebSearch({ confirmExternal = false } = {}) {
    const settings = ctx.get('settings');
    const credentials = ctx.get('credentials');
    const expectedBaseURL = `${supervisor.baseUrl}/v1`;
    if (!state.webSearchPrevious) {
      const previous = await snapshotWorkBuddyWebSearch({ settings, credentials });
      if (previous.ok) state.webSearchPrevious = previous;
    }
    const result = await switchWorkBuddyWebSearchToDeepSeek({
      settings,
      credentials,
      expectedBaseURL,
      confirmExternal,
    });
    if (!result.switched) {
      // 需要确认：什么都没改，也不该动自动接入状态（用户可能马上改主意）。
      return result;
    }
    /*
     * 先落"退出自动接入"的标记，再清状态。
     *
     * `markWorkBuddyWebSearchOptOut()` 写的是与默认值等价的 `searchProvider`，
     * 但它进了 user 层 —— 自动接入的 `hasExplicitSearchOverride()` 据此认出
     * 「用户选过」，这是「尊重用户选择」的**唯一**落地机制。
     */
    const optOut = await markWorkBuddyWebSearchOptOut({ settings }).catch((error) => ({
      marked: false,
      reason: String(error?.message || error),
    }));
    state.webSearchAuto = {
      ...state.webSearchAuto,
      status: 'opted-out',
      reason: 'manual-switch',
      mode: '',
      at: Date.now(),
      nextAt: 0,
      error: '',
      inflight: false,
    };
    // 上一次自检是桥通道的结论，切走之后不再代表任何东西。
    state.webSearchVerify = { at: 0, verified: null, sourceCount: null, error: '', baseURL: '' };
    log('web search switched to deepseek official', result.previousEndpoint ? `(removed ${result.previousEndpoint})` : '');
    return { ...result, optOut };
  }

  /**
   * dsh 的默认模型（`agent-default-model` 条目）。
   *
   * 读：该服务自己的 `currentSelection()` —— 与设置页/选择器读到的是同一份，
   * 不另存一份状态（自存必然与它漂移）。
   * 写：`saveSelection()` 走 configEditor 落盘到 profile 的 patch 层，然后由
   * Loader 重算；dsh 的模型选择器不轮询，所以写完要广播 adapters-updated。
   *
   * 服务不存在（旧构建 / 用户禁用了该条目）时读返回 null、写如实报错，右栏会
   * 显示"这一版 dsh 没有默认模型服务"，而不是静默把选择丢掉。
   */
  function readDefaultModel() {
    try {
      const service = ctx.get('agentDefaultModel');
      const selection = service?.currentSelection?.();
      if (!selection || typeof selection !== 'object') return null;
      return {
        provider: String(selection.provider || ''),
        model: String(selection.model || ''),
        reasoningEffort: typeof selection.reasoningEffort === 'string' ? selection.reasoningEffort : '',
      };
    } catch {
      return null;
    }
  }

  /**
   * 用量上限快照：**哪个账号的哪个模型触顶了**。
   *
   * 数据来自桥的 `/health.rateLimit`（按「账号 + 模型」统计最近 10 分钟最终
   * 返回给客户端的 429 / 额度上限）。这份数据早就在，但只被自动切号用过 ——
   * 面板上完全看不到，用户只能等请求整片变红才发现"这个号的这个模型满了"。
   *
   * 三种状态必须分开，因为**处置方式完全不同**：
   *   quota              账号级额度上限（6004 / 14018）→ 换模型或换号
   *   account_restricted 账号被风控（11140）        → 换号（重登无效）
   *   rate_limit         瞬时限流（14003 / 429）     → 等一下
   *
   * 账号归属：`health.auth.userId` 是桥当前登录的号；控制台的账号列表能把它
   * 翻成昵称。翻不出来就退回 uid 前 8 位 —— 至少能区分"是不是同一个号"。
   */
  async function readLimits() {
    const at = new Date().toISOString();
    const nowMs = Date.now();
    let health = null;
    try {
      health = await client.health(AbortSignal.timeout(4000));
    } catch (error) {
      /*
       * 「桥没跑」与「桥在跑但登录凭据坏了（503）」要分开说：旧实现一律报
       * 「本地桥未运行」，用户以为进程挂了去重启，其实该去重新登录。
       */
      const degraded = error?.status === 503
        && error?.payload && typeof error.payload === 'object' && error.payload.ok === false;
      const reason = String(error?.message || '').replace(/\s+/g, ' ').slice(0, 160);
      return {
        ok: false,
        limiting: [],
        accounts: [],
        at,
        error: degraded
          ? `本地桥已启动，但登录凭据异常，读不到用量上限：${reason}`
          : '本地桥未运行，读不到用量上限',
      };
    }
    const uid = String(health?.auth?.userId || health?.auth?.uid || '');
    const rateLimit = health?.rateLimit && typeof health.rateLimit === 'object' ? health.rateLimit : {};

    /* ① 收集：规则在共享模块里（控制台用同一份，见 lib/limits.mjs 的说明） */
    const { items, expiredCount: expiredNow } = collectLimitItems(rateLimit, uid, nowMs);

    /* 账号昵称：控制台在跑就翻成"名字"，否则只给 uid 前缀 */
    let accounts = [];
    try {
      if (consoleSupervisor?.url) {
        const listed = await fetch(`${consoleSupervisor.url}/api/accounts`, {
          headers: { 'x-workbuddy-panel': '1' },
          signal: AbortSignal.timeout(6000),
        }).then((r) => r.json()).catch(() => null);
        accounts = (Array.isArray(listed?.accounts) ? listed.accounts : [])
          .filter((a) => a && !a.hidden)
          .map((a) => ({
            uid: String(a.userId || ''),
            account: String(a.account || ''),
            label: String(a.alias || a.nickname || a.account || a.name || '').replace(/\.info$/i, ''),
            current: Boolean(a.active),
            usable: a.usable !== false,
            /** 控制台自己算的额度（有就一起给，比只看 429 更早发现"快满了"） */
            quota: a.quota && typeof a.quota === 'object' ? a.quota : null,
          }));
      }
    } catch { /* 控制台没跑：不带账号清单，不影响上限结论 */ }

    const labelOf = (id) => {
      if (!id) return '';
      const hit = accounts.find((a) => a.uid === id || (a.account && a.account === id));
      return hit ? hit.label : id.slice(0, 8);
    };

    /*
     * ② 记进跨账号历史，再把历史整体吐出来。
     *
     * 桥的 rateLimit 只反映当前凭据，切号之后那个号的数据就查不到了。而用户
     * 要的是"不管我现在是什么账号，都能看到别的号是不是用完了"（原话：
     * "我做这个就是为了看哪个用完了，所以不管我是什么账号都得看得到"）。
     *
     * 合并规则（空 resetAt 不能覆盖已知值）与过期清理都在 sharedMergeLimitHistory
     * 里 —— 与控制台逐字同一份。
     */
    const sharedMergeLimitHistory = mergeLimitHistory;
    const { changed: historyChanged } = sharedMergeLimitHistory(state.limitHistory, items, {
      at, nowMs, labelOf,
    });
    let dirtyHistory = historyChanged || expiredNow > 0;

    const listed = listLimitHistory(state.limitHistory, { uid, labelOf, nowMs });
    const merged = listed.limiting;

    /*
     * ③ 恢复时间兜底：health 文案 → 失败账本原文，只补空着的。
     *    都拿不到就保持空，界面如实显示"上游未给恢复时间"，绝不编造。
     */
    if (merged.some((it) => !it.resetAt)) {
      let ledgerRequests = [];
      try {
        const recent = await client.requests({ limit: 50, signal: AbortSignal.timeout(4000) });
        ledgerRequests = Array.isArray(recent?.requests) ? recent.requests : [];
      } catch { /* 账本读不到：保持"未给恢复时间"，不编造 */ }
      const backfilled = backfillResetTimes({
        map: state.limitHistory, limiting: merged, rateLimit, requests: ledgerRequests, nowMs,
      });
      if (backfilled.changed) dirtyHistory = true;
    }

    /*
     * ④ 落盘：本次所有改动（新增 / 清过期 / 回填 resetAt）都已完成后一次写，
     *    避免一轮请求写四次文件；没变就不碰磁盘。
     */
    if (dirtyHistory) writeLimitHistory(state.limitHistory);

    return {
      ok: true,
      /** 全部账号的上限（不只是当前账号） */
      limiting: merged,
      accounts,
      at,
      /** 桥当前登录的是哪个账号 */
      account: uid,
      accountLabel: labelOf(uid),
      /** 已经过了恢复时间、被丢掉几条 —— 让"怎么突然空了"有据可查 */
      expiredCount: listed.expiredCount || expiredNow,
      /** 这份列表覆盖了几个账号 —— 界面据此说明"历史攒了几天" */
      accountCount: listed.accountCount,
    };
  }

  async function saveDefaultModel(next) {
    const service = ctx.get('agentDefaultModel');
    if (!service || typeof service.saveSelection !== 'function') {
      throw new Error('这一版 dsh 没有默认模型服务（agent-default-model 条目未加载）');
    }
    await service.saveSelection(next);
  }

  // 多号协同池读写：路由层与 dsh-go 原生面板共用同一份实现。
  // - refresh=true：强制重读各号余额（`?refresh=1`，用户点击手动刷新时用）；默认走桥的 60s 缓存。
  // - brief=true：给常驻轮询的轻量消费方（对话页积分胶囊）用 —— 非多号协同时不拉各号余额
  //   （否则常驻轮询会让桥每分钟对所有账号打一轮上游），直接返回 pool:null；协同模式照常汇总。
  const getPoolConfig = async ({ refresh = false, brief = false } = {}) => {
    const validModes = new Set(['off', 'failover', 'dispatch']);
    const validStrategies = new Set(['smart', 'manual']);
    const readDiskState = () => {
      try {
        const p = process.env.WORKBUDDY_STATE_FILE
          || join((process.env.WORKBUDDY_DATA_DIR || '').trim() || join(homedir(), '.workbuddy-bridge'), 'state.json');
        if (!existsSync(p)) return {};
        const parsed = JSON.parse(readFileSync(p, 'utf8'));
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch { return {}; }
    };
    const envNow = readProjectEnv(projectRoot) || {};
    const disk = readDiskState();
    let source = 'local';
    let cfg = {
      after: Number(config.accountFailoverAfter) || 0,
      mode: '',
      strategy: validStrategies.has(String(disk.poolStrategy || '').toLowerCase()) ? String(disk.poolStrategy).toLowerCase() : 'smart',
      rules: (disk.poolRules && typeof disk.poolRules === 'object' && !Array.isArray(disk.poolRules)) ? { ...disk.poolRules } : {},
      excludedUids: Array.isArray(disk.poolExcludedUids) ? disk.poolExcludedUids.map(String).filter(Boolean) : [],
    };
    const rawDiskMode = String(disk.poolMode || '').trim().toLowerCase();
    const rawEnvMode = String(envNow.WORKBUDDY_POOL_MODE || '').trim().toLowerCase();
    cfg.mode = validModes.has(rawDiskMode) ? rawDiskMode : (validModes.has(rawEnvMode) ? rawEnvMode : (cfg.after > 0 ? 'dispatch' : 'off'));
    if (cfg.after <= 0 && cfg.mode !== 'dispatch') cfg.mode = 'off';
    for (const uid of cfg.excludedUids) {
      if (!cfg.rules[uid]) cfg.rules[uid] = { tier: 'exclude', weight: 1, reserve: 0 };
      else cfg.rules[uid] = { ...cfg.rules[uid], tier: 'exclude' };
    }
    const probed = await consoleSupervisor.probe().catch(() => null);
    if (probed?.state === 'running') {
      try {
        const cr = await fetch(`${consoleSupervisor.url}/api/pool/config`, {
          headers: { 'x-workbuddy-panel': '1' },
          signal: AbortSignal.timeout(3000),
        }).then((r) => (r.ok ? r.json() : null));
        if (cr?.ok) {
          source = 'console';
          cfg = {
            after: Number(cr.after) || 0,
            mode: validModes.has(String(cr.mode || '')) ? String(cr.mode) : cfg.mode,
            strategy: validStrategies.has(String(cr.strategy || '')) ? String(cr.strategy) : cfg.strategy,
            rules: (cr.rules && typeof cr.rules === 'object' && !Array.isArray(cr.rules)) ? cr.rules : cfg.rules,
            excludedUids: Array.isArray(cr.excludedUids) ? cr.excludedUids.map(String).filter(Boolean) : cfg.excludedUids,
          };
        }
      } catch { /* fallback to disk + bridge */ }
    }
    // 非 brief 保持原来的并行（余额与健康/桥配置一起取）；brief 先看模式，非协同就跳过余额。
    const quotaAllPromise = brief
      ? null
      : client.quotaAll({ refresh, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    const [health, bridgePool] = await Promise.all([
      client.health(AbortSignal.timeout(3500)).catch(() => null),
      client.poolConfig(AbortSignal.timeout(3500)).catch(() => null),
    ]);
    if (source === 'local' && bridgePool?.ok) source = 'bridge';
    const effectiveMode = (bridgePool?.ok && validModes.has(String(bridgePool.mode || ''))) ? String(bridgePool.mode) : cfg.mode;
    const effectiveStrategy = (bridgePool?.ok && validStrategies.has(String(bridgePool.strategy || ''))) ? String(bridgePool.strategy) : cfg.strategy;
    const effectiveRules = (bridgePool?.ok && bridgePool.rules && typeof bridgePool.rules === 'object') ? bridgePool.rules : cfg.rules;
    const effectiveExcluded = (bridgePool?.ok && Array.isArray(bridgePool.excludedUids)) ? bridgePool.excludedUids.map(String).filter(Boolean) : cfg.excludedUids;
    if (brief && effectiveMode !== 'dispatch') {
      return {
        source,
        after: cfg.after,
        mode: effectiveMode,
        strategy: effectiveStrategy,
        rules: effectiveRules,
        excludedUids: effectiveExcluded,
        envKey: 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER',
        pool: null,
        brief: true,
      };
    }
    const quotaAll = quotaAllPromise
      ? await quotaAllPromise
      : await client.quotaAll({ refresh, signal: AbortSignal.timeout(15_000) }).catch(() => null);
    const rows = Array.isArray(quotaAll?.accounts) ? quotaAll.accounts : [];
    const primaryUid = String(health?.auth?.userId || '').trim();
    const activeRow = primaryUid ? rows.find((r) => r && String(r.uid || r.userId || '') === primaryUid) : null;
    const activeRegionRaw = String(activeRow?.region || health?.auth?.region || '').trim().toLowerCase();
    const activeRegion = activeRegionRaw === 'intl' ? 'global' : (activeRegionRaw === 'global' || activeRegionRaw === 'cn' ? activeRegionRaw : '');
    const aliases = (disk.accountAliases && typeof disk.accountAliases === 'object' && !Array.isArray(disk.accountAliases))
      ? disk.accountAliases
      : {};
    const plan = describePoolPlan(rows, {
      activeRegion,
      primaryUid,
      excludedUids: effectiveExcluded,
      poolRules: effectiveRules,
      strategy: effectiveStrategy,
      accountHealth: health?.accountHealth || null,
      inflightByUid: bridgePool?.activeInflight || health?.pool?.activeInflight || null,
      dispatchCountByUid: bridgePool?.dispatchCounts || health?.pool?.dispatchCounts || null,
      aliases,
    });
    return {
      source,
      after: cfg.after,
      mode: effectiveMode,
      strategy: effectiveStrategy,
      rules: effectiveRules,
      excludedUids: effectiveExcluded,
      envKey: 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER',
      pool: {
        enabled: effectiveMode !== 'off' && (cfg.after > 0 || effectiveMode === 'dispatch'),
        mode: effectiveMode,
        failoverAfter: cfg.after,
        excludedUids: effectiveExcluded,
        rules: effectiveRules,
        activeInflight: bridgePool?.activeInflight || health?.pool?.activeInflight || {},
        dispatchCounts: bridgePool?.dispatchCounts || health?.pool?.dispatchCounts || {},
        activeRegion,
        ...plan,
      },
    };
  };
  const setPoolConfig = async (body) => {
    const validModes = new Set(['off', 'failover', 'dispatch']);
    const validStrategies = new Set(['smart', 'manual']);
    const validTiers = new Set(['prefer', 'auto', 'backup', 'exclude']);
    const normalizeRule = (raw) => {
      if (!raw || typeof raw !== 'object') return null;
      const t = String(raw.tier || 'auto').trim().toLowerCase();
      const tier = validTiers.has(t) ? t : 'auto';
      const wNum = Number(raw.weight);
      const weight = Number.isFinite(wNum) && wNum >= 1 ? Math.min(10, Math.round(wNum)) : 1;
      const rNum = Number(raw.reserve);
      const reserve = Number.isFinite(rNum) && rNum > 0 ? Math.min(10_000_000, Math.round(rNum * 100) / 100) : 0;
      if (tier === 'auto' && weight === 1 && reserve === 0) return null;
      return { tier, weight, reserve };
    };
    const poolStateFilePath = () => process.env.WORKBUDDY_STATE_FILE
      || join((process.env.WORKBUDDY_DATA_DIR || '').trim() || join(homedir(), '.workbuddy-bridge'), 'state.json');
    const writeStatePatchAtomic = (patch) => {
      const target = poolStateFilePath();
      let base = {};
      try {
        if (existsSync(target)) {
          const parsed = JSON.parse(readFileSync(target, 'utf8'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) base = parsed;
        }
      } catch { base = {}; }
      for (const [k, v] of Object.entries(patch)) {
        if (v === null || v === undefined) delete base[k];
        else base[k] = v;
      }
      mkdirSync(dirname(target), { recursive: true });
      const tmp = `${target}.${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}.tmp`;
      writeFileSync(tmp, JSON.stringify(base, null, 2), 'utf8');
      renameSync(tmp, target);
    };
    const syncWatchdog = (afterVal) => {
      const n = Number(afterVal) > 0 ? Math.floor(afterVal) : 0;
      config.accountFailoverAfter = n;
      if (n > 0) {
        try { startAccountFailoverWatchdog(); } catch { /* 已在跑就忽略 */ }
      } else {
        try { stopAccountFailoverWatchdog(); } catch { /* 没有定时器就忽略 */ }
      }
    };
    const probed = await consoleSupervisor.probe().catch(() => null);
    if (probed?.state === 'running') {
      const res = await fetch(`${consoleSupervisor.url}/api/pool/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workbuddy-panel': '1' },
        body: JSON.stringify(body || {}),
        signal: AbortSignal.timeout(5000),
      });
      const d = await res.json().catch(() => ({}));
      if (!d?.ok) throw new Error(d?.error || `HTTP ${res.status}`);
      syncWatchdog(d.after);
      return {
        source: 'console',
        after: Number(d.after) || 0,
        mode: d.mode,
        strategy: d.strategy,
        rules: d.rules || {},
        excludedUids: Array.isArray(d.excludedUids) ? d.excludedUids : [],
        saved: d.saved !== false,
      };
    }
    const p = poolStateFilePath();
    let disk = {};
    try {
      if (existsSync(p)) {
        const parsed = JSON.parse(readFileSync(p, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) disk = parsed;
      }
    } catch { disk = {}; }
    const envNow = readProjectEnv(projectRoot) || {};
    let after = Number(config.accountFailoverAfter) || 0;
    const rawDiskMode = String(disk.poolMode || '').trim().toLowerCase();
    const rawEnvMode = String(envNow.WORKBUDDY_POOL_MODE || '').trim().toLowerCase();
    let mode = validModes.has(rawDiskMode) ? rawDiskMode : (validModes.has(rawEnvMode) ? rawEnvMode : (after > 0 ? 'dispatch' : 'off'));
    if (after <= 0 && mode !== 'dispatch') mode = 'off';
    let strategy = validStrategies.has(String(disk.poolStrategy || '').toLowerCase()) ? String(disk.poolStrategy).toLowerCase() : 'smart';
    let rules = (disk.poolRules && typeof disk.poolRules === 'object' && !Array.isArray(disk.poolRules)) ? { ...disk.poolRules } : {};
    let excludedUids = Array.isArray(disk.poolExcludedUids) ? disk.poolExcludedUids.map(String).filter(Boolean) : [];
    for (const uid of excludedUids) {
      if (!rules[uid]) rules[uid] = { tier: 'exclude', weight: 1, reserve: 0 };
      else rules[uid] = { ...rules[uid], tier: 'exclude' };
    }
    if (body && body.after !== undefined) {
      const raw = Number(body.after);
      after = Number.isFinite(raw) && raw > 0 ? Math.min(50, Math.floor(raw)) : 0;
    }
    if (body && body.mode !== undefined) {
      const m = String(body.mode || '').trim().toLowerCase();
      if (validModes.has(m)) {
        mode = m;
        if (m === 'off') after = 0;
        else if (after <= 0) after = 10;
      }
    } else if (body && body.after !== undefined) {
      mode = after > 0 ? (mode === 'failover' ? 'failover' : 'dispatch') : 'off';
    }
    if (body && body.strategy !== undefined) {
      const s = String(body.strategy || '').trim().toLowerCase();
      if (validStrategies.has(s)) strategy = s;
    }
    if (body && body.resetRules) {
      rules = {};
      excludedUids = [];
      strategy = 'smart';
    } else if (body && body.ruleUid) {
      const id = String(body.ruleUid).trim();
      if (id) {
        const cur = rules[id] || { tier: excludedUids.includes(id) ? 'exclude' : 'auto', weight: 1, reserve: 0 };
        const merged = normalizeRule({
          tier: body.tier !== undefined ? body.tier : cur.tier,
          weight: body.weight !== undefined ? body.weight : cur.weight,
          reserve: body.reserve !== undefined ? body.reserve : cur.reserve,
        });
        if (merged) rules[id] = merged;
        else delete rules[id];
        excludedUids = Object.entries(rules).filter(([, r]) => r?.tier === 'exclude').map(([k]) => k);
        if (body.strategy === undefined) {
          const tVal = String(body.tier || '').toLowerCase();
          const wVal = Number(body.weight);
          const rVal = Number(body.reserve);
          if (tVal === 'prefer' || tVal === 'backup' || (Number.isFinite(wVal) && wVal > 1) || (Number.isFinite(rVal) && rVal > 0)) {
            strategy = 'manual';
          }
        }
      }
    } else if (body && body.rules && typeof body.rules === 'object') {
      const nextRules = {};
      for (const [k, v] of Object.entries(body.rules)) {
        const id = String(k || '').trim();
        const norm = normalizeRule(v);
        if (id && norm) nextRules[id] = norm;
      }
      rules = nextRules;
      excludedUids = Object.entries(rules).filter(([, r]) => r?.tier === 'exclude').map(([k]) => k);
    } else if (body && body.toggleExcludeUid) {
      const id = String(body.toggleExcludeUid).trim();
      if (id) {
        const set = new Set(excludedUids);
        if (body.exclude !== false) {
          set.add(id);
          rules[id] = normalizeRule({ ...(rules[id] || {}), tier: 'exclude' }) || { tier: 'exclude', weight: 1, reserve: 0 };
        } else {
          set.delete(id);
          if (rules[id]?.tier === 'exclude') {
            const norm = normalizeRule({ ...rules[id], tier: 'auto' });
            if (norm) rules[id] = norm;
            else delete rules[id];
          }
        }
        excludedUids = [...set];
      }
    } else if (body && Array.isArray(body.excludedUids)) {
      excludedUids = [...new Set(body.excludedUids.map((u) => String(u || '').trim()).filter(Boolean))];
    }
    const written = updateProjectEnv(projectRoot, 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER', after > 0 ? String(after) : '');
    updateProjectEnv(projectRoot, 'WORKBUDDY_POOL_MODE', mode === 'off' ? '' : mode);
    writeStatePatchAtomic({
      poolMode: mode,
      poolStrategy: strategy === 'smart' ? null : strategy,
      poolRules: Object.keys(rules).length ? rules : null,
      poolExcludedUids: excludedUids.length ? excludedUids : null,
    });
    syncWatchdog(after);
    await client.setPoolConfig({
      mode,
      strategy,
      failoverAfter: after,
      excludedUids,
      rules,
    }, AbortSignal.timeout(3000)).catch(() => null);
    return {
      source: 'local',
      after,
      mode,
      strategy,
      rules,
      excludedUids,
      saved: written.ok,
      envFile: written.file,
      ...(written.ok ? {} : { error: written.error }),
    };
  };

  // ── 6. HTTP 数据面（入口页用） ─────────────────────────────────────────
  if (config.routes) {
    /*
     * 插件自更新：状态/历史/备份都放运行期数据目录（`WORKBUDDY_DATA_DIR`），
     * 不进安装目录 —— pnpm 换包或重装不会把回滚备份一起带走。
     */
    const pluginUpdate = createPluginUpdater({
      pluginDir: PLUGIN_DIR,
      currentVersion: PLUGIN_VERSION,
      stateDir: join(runtimeDataDir(), 'plugin-updates'),
      log: (msg, error) => log(`${msg}${error ? ': ' + (error?.message || error) : ''}`),
      /*
       * 更新/回滚落盘后自动重启桥（以及正在运行的控制台），用户不用再手动
       * 重启；插件宿主侧的新代码由 dsh 热重启加载。
       */
      onApplied: async () => {
        const out = {};
        const bridgeProbe = await supervisor.probe().catch(() => null);
        if (bridgeProbe && (bridgeProbe.state === 'running' || bridgeProbe.state === 'starting')) {
          const res = await supervisor.ensure({ restart: true, readyTimeoutMs: config.autoStartTimeoutMs });
          state.bridgeAliveAt = 0;
          out.bridge = { ok: res.ok === true, restarted: res.ok === true, pid: res.health?.pid || null, error: res.error || '' };
          if (!res.ok) log(`更新后自动重启桥失败：${res.error || '未知错误'}`);
        } else {
          out.bridge = { ok: true, restarted: false, skipped: true };
        }
        const consoleProbe = await consoleSupervisor.probe({ cached: true }).catch(() => null);
        if (consoleProbe?.state === 'running') {
          const res = await consoleSupervisor.ensure({});
          out.console = { ok: res.ok === true, restarted: res.restartedForBuild === true, error: res.error || '' };
          if (!res.ok) log(`更新后自动重启控制台失败：${res.error || '未知错误'}`);
        }
        return out;
      },
    });
    /* 插件卸载时显式停掉下载缓存周期清理定时器（stopCleanup 幂等） */
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        try { pluginUpdate.stopCleanup?.(); } catch { /* 卸载清理失败不影响退出 */ }
      }, 'workbuddy.plugin-update-cleanup');
    }
    useService('webServer', (webServer) => {
      const routes = createRouteTable({
        snapshot,
        pluginVersion: PLUGIN_VERSION,
        pluginUpdate,
        supervisor,
        consoleSupervisor,
        client,
        adapter,
        paths: dshPaths,
        provider: config.provider,
        log,
        // 手动启停桥前同步面板最新账号选择（否则会按旧 authFile 拉起/重启）
        syncBridgeAccountConfig,
        /*
         * 对话导入：宿主内优先用 DSH 原生服务写入（sessionPersistence 落盘 +
         * workspaceRegistry 挂载 + 投影缓存预热），避免手写日志在 0.3.0 上
         * 不合规、导入后不进侧边栏需要重启。服务不可用时自动回退手写文件。
         */
        importRequest: (body, opts = {}) => runNativeImportRequest(ctx, body, { log, ...opts }),
        /*
 * 自动换号：读当前阈值、写回 .env 并立刻生效。
 *
 * 「立刻生效」很重要：用户在设置页拨了开关，不该被告知"重启后生效"。
 * 配置对象是 `config`，而 `maybeAutoSwitchAccount`（看门狗）每次都实时读它，
 * 所以改完下一个 10 秒周期就按新值工作。
 */
getAutoSwitch: () => ({
  after: Number(config.accountFailoverAfter) || 0,
  envKey: 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER',
  envFile: join(projectRoot, '.env'),
  consoleWarning: Number(config.accountFailoverAfter) > 0
    ? '同时开了控制台侧的同名功能时，一次触顶会各切一次号；建议只开一边'
    : '',
}),
setAutoSwitch: async (after) => {
  const cleanAfter = Number(after) > 0 ? Math.floor(after) : 0;
  const value = cleanAfter > 0 ? String(cleanAfter) : '';
  const written = updateProjectEnv(projectRoot, 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER', value);
  /* 立刻改内存里的配置：`.env` 只在启动时读一次，不重读的话要等重启 */
  config.accountFailoverAfter = cleanAfter;
  /*
   * 开/关的转变要立刻安排看门狗：它在启动时按阈值决定要不要起定时器，
   * 现在值变了必须同步 —— 否则"开了但不起作用"要等到下次重启。
   * 关到 0 时必须把已有定时器停掉（旧实现只调 start，<=0 直接 return，定时器空转）。
   */
  if (cleanAfter > 0) {
    try { startAccountFailoverWatchdog(); } catch { /* 已在跑就忽略 */ }
  } else {
    try { stopAccountFailoverWatchdog(); } catch { /* 没有定时器就忽略 */ }
  }
  try {
    const probed = await consoleSupervisor.probe().catch(() => null);
    if (probed?.state === 'running') {
      await fetch(`${consoleSupervisor.url}/api/pool/config`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workbuddy-panel': '1' },
        body: JSON.stringify({ after: cleanAfter }),
        signal: AbortSignal.timeout(4000),
      }).catch(() => null);
    } else {
      await client.setPoolConfig({ failoverAfter: cleanAfter }, AbortSignal.timeout(3000)).catch(() => null);
    }
  } catch { /* 桥或控制台暂不可用时仍保留 .env 写入结果 */ }
  return {
    saved: written.ok,
    envFile: written.file,
    ...(written.ok ? {} : { error: written.error }),
  };
},
getPoolConfig,
setPoolConfig,
onUpstreamMutation: invalidateUpstreamCaches,
        readPrefs: readModelPrefs,
        onWritePrefs: writeModelPrefs,
        notifyAdaptersUpdated,
        readDefaultModel,
        saveDefaultModel,
        limitsSnapshot: readLimits,
        enableWebSearch,
        verifyWebSearch: runWebSearchVerify,
        revertWebSearch,
        disableWebSearch,
      });
      const disposeRoutes = mountRoutes(webServer, routes, log);
      ctx.effect(() => disposeRoutes, 'workbuddy.panel-routes');
    });
  }

  // ── 6b. dsh-go 原生插槽与面板（仅在宿主挂载 dshGo 服务时激活） ──────────────
  // 绝不把 dshGo 放进顶层 inject，也绝不写 'dshGo?'，保持桌面 DSH Web 零改动。
  registerDshGo(ctx, {
    snapshot,
    supervisor,
    client,
    adapter,
    config,
    getPoolConfig,
    setPoolConfig,
    readLimits,
    readDefaultModel,
    saveDefaultModel,
    notifyAdaptersUpdated,
    invalidateUpstreamCaches,
    syncBridgeAccountConfig,
    refreshAfterBridgeChange,
    log,
  });

  // ── 7. 后台把桥与控制台拉起来（不阻塞插件加载） ────────────────────────
  /**
   * 后台身份监听：每 2 秒问桥“现在是谁”，账号一变就立刻作废目录/积分并
   * 通知 dsh 选择器。不能只靠面板打开时的 8 秒轮询 —— 用户切号后马上发
   * 消息也必须落到新账号上（模型目录/档位也是账号相关的）。
   */
  let identityPolling = false;
  async function pollBridgeIdentity() {
    if (identityPolling) return;
    identityPolling = true;
    try {
      const identity = await client.accountIdentity(AbortSignal.timeout(4000));
      if (!identity?.ok) return;
      const probe = {
        state: 'running',
        health: {
          ok: true,
          pid: identity.pid,
          build: identity.build,
          auth: identity.auth,
          credential: {
            source: identity.auth?.source || '',
            desktopUserId: identity.desktopUserId || '',
          },
        },
      };
      reconcileBridgeProcess(probe);
      reconcileAccount(probe);
      // 桥在、登录也在：如果启动时还没自动接入（例如登录比插件晚），
      // 这里补一次；状态机内部有节流与去重，不会每 2 秒写配置。
      void maybeAutoConfigureWebSearch('identity');
    } catch { /* 桥没跑 / 还没登录：下一轮再试 */ }
    finally { identityPolling = false; }
  }

  /*
   * 限流自动切号（opt-in，默认关闭）。
   *
   * 桥的 `/health.rateLimit` 按「账号 + 模型」统计最近 10 分钟最终返回给
   * 客户端的 429 次数；达到阈值后借控制台的 `/api/account/switch` 切换
   * （它是 .state.json 的唯一写者，并负责停/起桥与清理体检结论）。控制台
   * 没跑时按需拉起，用完照常闲置退出。只在本机用户自己配置的账号间切换。
   */
  let autoSwitchBusy = false;
  let lastAutoSwitchAt = 0;
  /**
 * 给账号列表补上 `quota`（余额）。排序用它决定"先花谁的钱"。
 *
 * 走桥的 `/v1/quota/all`：一次请求拿全部账号，桥侧串行打上游 + 60 秒缓存。
 * 逐个调 `/v1/quota` 会有 N 轮往返，且拿不到别的账号的余额。
 *
 * @param {Array<object>} [accounts] 控制台返回的账号数组
 * @returns {Promise<Array<object>>} 原数组（补了 quota 字段）
 */
async function attachQuotas(accounts) {
  const list = Array.isArray(accounts) ? accounts : [];
  if (!list.length) return list;
  let byUid = new Map();
  try {
    const data = await client.quotaAll({ signal: AbortSignal.timeout(30_000) });
    const rows = Array.isArray(data?.accounts) ? data.accounts : [];
    byUid = new Map(rows.filter((r) => r && r.uid).map((r) => [String(r.uid), r]));
  } catch (e) {
    log(`余额读取失败，切号按原顺序：${e?.message || e}`);
    return list;
  }
  return list.map((a) => {
    const uid = String(a?.userId ?? a?.account ?? '');
    const q = byUid.get(uid);
    if (!q || typeof q.total !== 'number') return a;
    /*
     * 形状要对上 `rankAccounts` 的期望：`quota.packages` 是数组（它逐条算临期）。
     * 这里只有总量、没有分包的到期时间，所以给一个"单包"的最小形状 ——
     * 排序键 ③（总量）生效，键 ①②（临期）不掺假数据。
     */
    return {
      ...a,
      quota: {
        ...(a.quota && typeof a.quota === 'object' ? a.quota : {}),
        packages: Array.isArray(a.quota?.packages) && a.quota.packages.length
          ? a.quota.packages
          : [{ remain: q.total, size: q.total, monthly: false }],
      },
    };
  });
}
async function maybeAutoSwitchAccount() {
    if (autoSwitchBusy || Date.now() - lastAutoSwitchAt < 60_000) return;
    autoSwitchBusy = true;
    try {
      const health = await client.health(AbortSignal.timeout(4000)).catch(() => null);
      const signal = failoverSignal(health, config.accountFailoverAfter);
      if (!signal) return;
      // 无论这次是否切成功都至少隔 60 秒再试，避免无可用账号时每 10 秒解一遍账号列表
      lastAutoSwitchAt = Date.now();
      const ensured = await consoleSupervisor.ensure({});
      if (!ensured.ok) {
        log(`自动切号跳过：控制台未就绪（${ensured.error}）`);
        return;
      }
      const listed = await fetch(`${consoleSupervisor.url}/api/accounts`, {
        headers: { 'x-workbuddy-panel': '1' },
        signal: AbortSignal.timeout(10_000),
      })
        .then((r) => r.json()).catch(() => null);
      /*
     * 把余额合进账号对象再排序。
     *
     * `rankAccounts` 的排序键 ③ 读的是 `account.quota.packages`，而控制台
     * `/api/accounts` 返回的对象里**没有** quota —— 不补这一步，排序会跳过
     * 余额，退化成"凭据更晚过期的优先"。
     *
     * 取余额失败时照旧切号：用户当下正被限流，切号比排序精确更重要。
     */
    const withQuota = await attachQuotas(listed?.accounts).catch(() => listed?.accounts);
    /*
     * 上游实测为 401 的账号不是可用候选：控制台的 /api/accounts 已按实测把
     * usable 标为 false；这里再按同一份 quota-all 复核一遍（防止拿旧缓存列表乱选）。
     */
    try {
      const qRows = (await client.quotaAll({ signal: AbortSignal.timeout(15_000) }))?.accounts;
      annotateAccountUpstreamHealth(withQuota, qRows);
      // 与控制台同一套证据：成功读到余额 → 旧吊销红标作废；正余额 → 旧耗尽结论作废。插件看门狗不能拿过期红标乱切号。
      if (health?.accountHealth) {
        const authedUids = new Set(); const positiveUids = new Set();
        for (const r of Array.isArray(qRows) ? qRows : []) {
          if (!r || r.error) continue;
          const uid = String(r.uid || '').trim();
          if (!uid || typeof r.total !== 'number' || !Number.isFinite(r.total)) continue;
          authedUids.add(uid);
          if (r.total > 0) positiveUids.add(uid);
        }
        annotateAccountsHealth(withQuota, health.accountHealth, Date.now(), { authedUids, positiveUids });
      }
    } catch { /* 读不到就沿用列表判定 */ }
    const target = pickFailoverTarget(withQuota, health?.auth?.userId || '');
      const why = signal.reason === 'quota'
        ? `账号用量已达上限（${signal.model || '?'}${signal.resetAt ? `，上游提示 ${signal.resetAt} 重置` : ''}）`
        : signal.reason === 'credential_invalid'
          ? `账号登录已失效（上游 401，需要重新登录该账号）`
          : signal.reason === 'account_restricted'
            ? `账号被上游限制（异常行为，${signal.model || '?'}）`
            : `上游限流 ${signal.count} 次（${signal.model || '?'}）`;
      if (!target) {
        log(`自动切号跳过：没有其它可用账号（${why}）`);
        return;
      }
      const res = await fetch(`${consoleSupervisor.url}/api/account/switch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-workbuddy-panel': '1' },
        body: JSON.stringify({ file: target.name }),
        signal: AbortSignal.timeout(45_000),
      });
      const out = await res.json().catch(() => null);
      if (!res.ok || !out?.switched) {
        log(`自动切号失败：${out?.error || `HTTP ${res.status}`}`);
        return;
      }
      // 控制台已写 .state.json 并重启桥时同步 supervisor；插件免重启热切无需重置 authFile。
      if (out?.restarted !== false) syncBridgeAccountConfig();
      // 自动换号成功后与其它账号/桥变更路径同口径：作废目录与积分/签到缓存、
      // 后台重取目录、广播 llm/adapters-updated（否则 dsh 选择器不重拉）。
      refreshAfterBridgeChange({ warmup: true });
      log(`${why}，已自动切换账号 -> ${target.name}${out?.hotSwitched ? '（插件热切）' : ''}`);
    } catch (error) {
      log('自动切号异常', error);
    } finally {
      autoSwitchBusy = false;
    }
  }

  if (config.autoStart) {
    /*
     * 定时器与 disposer 必须**同步**注册：懒启动 ensure 最长等 30 秒，若插件在
     * 那段时间被卸载，旧实现会把 `ctx.effect` 注册到一个已经销毁的 scope 上，
     * 2 秒轮询永久泄漏（还会从已卸载的实例里拉起桥）。
     */
    let identityWatchDisposed = false;
    const identityTimer = setInterval(() => {
      if (!identityWatchDisposed) pollBridgeIdentity();
    }, 2000);
    identityTimer.unref?.();
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => {
        identityWatchDisposed = true;
        clearInterval(identityTimer);
      }, 'workbuddy.identity-watch');
    }
    void (async () => {
      try {
        syncBridgeAccountConfig();
        const result = await supervisor.ensure({ readyTimeoutMs: config.autoStartTimeoutMs });
        state.lastEnsure = { at: Date.now(), ...result };
        if (result.ok) {
          adapter.invalidate();
          /*
           * 预热目录：首次模型调用/打开模型选择器时不必再等一次桥往返。
           * 冷启动时桥可能要去上游抓目录（最多十几秒），把它放在后台，
           * 用户发第一条消息时目录通常已经就位。
           */
          adapter.warmup().catch(() => {});
          // 冷启动预热积分：把首次 status 的 600ms 级上游等待挪到后台（失败不影响启动）。
          prewarmStatusQuota(result.health);
          log(`桥已就绪：${supervisor.baseUrl}/v1（pid ${result.health?.pid}${result.reused ? '，复用已有实例' : '，本次新拉起'}）`);
          void maybeAutoConfigureWebSearch('bridge-ready');
        } else {
          log(`桥未能就绪：${result.error}`);
        }
      } catch (error) {
        log('自动启动桥失败', error);
      }
      // 无论这一次桥是否就绪都补一次：登录/换号可能稍后发生
      if (!identityWatchDisposed) pollBridgeIdentity();
    })();
  }
  if (config.consoleAutoStart) {
    void (async () => {
      try {
        const result = await consoleSupervisor.ensure({});
        state.lastConsoleEnsure = { at: Date.now(), ...result };
        log(result.ok
          ? `控制台已就绪：${consoleSupervisor.url}${result.reused ? '（复用已在运行的实例）' : '（本次新拉起）'}`
          : `控制台未能就绪：${result.error}`);
      } catch (error) {
        log('自动启动控制台失败', error);
      }
    })();
  }
  /*
   * 自动换号的定时器。
   *
   * 做成模块级变量 + 具名函数，是因为它现在要能被**运行时开关**驱动：
   * 用户在设置页拨开时立刻起、拨关时立刻停，而不是等下次重启。
   * 原来它只是一段启动时的 if，拨开之后功能静默不生效 —— 那是最难排查的一种。
   */
  let accountFailoverTimer = null;
  function startAccountFailoverWatchdog() {
    if (!(Number(config.accountFailoverAfter) > 0)) return false;
    if (accountFailoverTimer) return true; // 已在跑，幂等
    accountFailoverTimer = setInterval(() => { void maybeAutoSwitchAccount(); }, 10_000);
    accountFailoverTimer.unref?.();
    if (typeof ctx.effect === 'function') {
      ctx.effect(() => () => stopAccountFailoverWatchdog(), 'workbuddy.account-failover');
    }
    log(`限流自动切号已开启：同一模型 10 分钟内 ${config.accountFailoverAfter} 次瞬时 429 后切换账号；账号用量上限（6004/14018）一次即切`);
    return true;
  }
  function stopAccountFailoverWatchdog() {
    if (!accountFailoverTimer) return;
    clearInterval(accountFailoverTimer);
    accountFailoverTimer = null;
    log('限流自动切号已关闭');
  }
  startAccountFailoverWatchdog();

  /*
   * 启动即尝试自动接入搜索（issue #7）。放在 `autoStart` 分支之外：
   * 桥可能是上一次 dsh 留下的、或由控制台/用户手工拉起的，这时同样该接。
   */
  void maybeAutoConfigureWebSearch('startup');

  log(`插件已加载：projectRoot=${projectRoot || '(未找到)'} bridge=${supervisor.baseUrl} console=${consoleSupervisor.url} provider=${state.route.provider}`);
  return { supervisor, consoleSupervisor, client, adapter, state, snapshot };
}

export default { name, inject, apply, DEFAULTS, resolveConfig, detectProjectRoot };
