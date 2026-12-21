/**
 * 运行时状态 —— 跨控制台重启保留的用户选择。
 *
 * 与 `.env` 的分工：`.env` 是**用户手写**的配置（端口、路径），本文件是
 * **程序写入**的运行时偏好（例如当前选中的账号）。两者分开，避免程序去改
 * 用户手写的配置。
 *
 * 存放在项目根的 `.state.json`，已被 .gitignore 忽略。
 */
import {
  existsSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, mkdirSync, copyFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import config from '../config.mjs';
import { normalizeHiddenKey } from './account-visibility.mjs';

/**
 * 状态文件路径。
 *
 * 默认是仓库根的 `.state.json`（**运行时真实状态**），可用 `WORKBUDDY_STATE_FILE`
 * 覆盖 —— **测试必须用它**。
 *
 * 为什么不能只靠「备份 + 恢复」：控制台 / 插件在跑的时候会**周期性写这个文件**，
 * 于是「删掉再断言它不存在」的用例会被 live 进程重新创建出来而偶发失败。
 * （实测：单独跑 `npm run test:lib` 全过，放进 `release:check` 链里偶发红，
 * 而且失败时 `clearState()` 重试也删不掉 —— 因为不是锁，是有人在写。）
 *
 * 做成**函数**而不是常量：测试要在 `import` 之后才能设环境变量（ESM 的 import
 * 会被提升，没法在导入前设），所以这里必须**每次调用时**再读一次。
 */
function runtimeDataDir() {
  const explicit = process.env.WORKBUDDY_DATA_DIR;
  if (typeof explicit === 'string' && explicit.trim()) return explicit.trim();
  return join(homedir(), '.workbuddy-bridge');
}

export const statePath = () => process.env.WORKBUDDY_STATE_FILE
  || join(runtimeDataDir(), 'state.json');

/**
 * 同目录临时文件名。
 *
 * **必须每个进程/每次写都唯一**：早先固定写 `${statePath()}.tmp`，而
 * `.state.json` 会被两个进程同时写（控制台自己 + dsh 插件拉起的控制台，
 * 以及 `npm run connect` 这类 CLI）。实测（`.tmp-audit/probe-state-race.mjs`，
 * 三个进程各写 300 个键）：
 *
 *   A 写 tmp → B 覆盖同一个 tmp → A rename(tmp→state) 成功 →
 *   B rename 时 tmp 已被 A 搬走 → ENOENT → 被 catch 吞掉
 *
 * 结果磁盘上只剩 A 的 300 个键（期望 900），而 B/C 的内存缓存**都认为自己写成功**。
 * 这就是「切了号重启后账号又跳回去」「体检结论时有时无」那类查不出原因的丢写入。
 *
 * 用 pid + 单调计数 + 随机串拼名字：rename 的目标仍是同一个 state 文件（原子性
 * 不变），但每个写者的中转文件互不相干，谁也搬不走谁的那份。
 */
let tmpSeq = 0;
const tmpPath = () => `${statePath()}.${process.pid}-${(tmpSeq += 1)}-${Math.random().toString(36).slice(2, 8)}.tmp`;

let cache = null;
let migrated = false;

/**
 * 最近一次写盘是否真的落地（`{ok, code, reason}`）。
 *
 * `writeState` 的契约是"尽力而为、不抛错"，但**静默失败**正是本项目最该避免的
 * 那类缺陷：磁盘满 / 文件被独占 / 目录只读时，内存缓存已经变了，界面显示"已保存"，
 * 重启后却又回到旧值。这里把失败记下来，`stateWriteHealth()` 给诊断页与
 * `writeStateStrict` 的错误信息复用。
 *
 * @type {{ok: boolean, code: string, reason: string, at: number}}
 */
let lastWriteResult = { ok: true, code: 'ok', reason: '', at: 0 };

/** 最近一次 `writeState` 的落盘结果（诊断/日志用；不含任何状态内容）。 */
export function stateWriteHealth() {
  return { ...lastWriteResult };
}

/**
 * 旧版 `.state.json` 在安装目录里（`config.paths.root`）。升级/重装会把
 * 安装目录整个换掉，账号钉住、签到开关、体检结论一起丢。首次读到新路径
 * 不存在时，从旧路径复制一份过去；只复制不删除，保留回滚余地。
 *
 * `WORKBUDDY_STATE_FILE` 显式指定时不迁移 —— 测试和便携部署要的就是
 * “只认我给的路径”。
 */
function migrateStateIfNeeded() {
  if (migrated) return;
  migrated = true;
  if (process.env.WORKBUDDY_STATE_FILE) return;
  const target = statePath();
  if (existsSync(target)) return;
  const legacy = join(config.paths.root, '.state.json');
  if (!existsSync(legacy) || legacy === target) return;
  try {
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(legacy, target);
  } catch { /* 迁移失败就按空状态启动；不阻塞主流程 */ }
}

function load() {
  if (cache) return cache;
  migrateStateIfNeeded();
  cache = readStateFile();
  return cache;
}

/**
 * 直接读磁盘上的状态（不走进程内缓存）。
 *
 * 写路径必须用它：见 {@link writeState} 里「先合并磁盘现状」的说明。
 * 文件不存在 / 半截 JSON / 非对象一律返回 `{}` —— 与 `load()` 的容错口径一致，
 * 写路径不能因为读失败就把整个状态清空。
 */
function readStateFile() {
  let parsed;
  try {
    parsed = existsSync(statePath()) ? JSON.parse(readFileSync(statePath(), 'utf8')) : {};
  } catch {
    return {};
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
  return parsed;
}

/** 读状态（进程内缓存）。返回浅拷贝，调用方改它不会污染缓存。 */
export function readState() {
  return { ...load() };
}

/**
 * 清理本目录里**上一个进程**留下的中转文件。
 * 只清 `.tmp` 后缀、且名字里带的 pid 已经不是活进程的那些 —— 别的写者正在用的
 * 那份绝不碰。每个进程只扫一次（`tmpSwept`）。
 */
let tmpSwept = false;
function sweepStaleTmpFiles() {
  if (tmpSwept) return;
  tmpSwept = true;
  const dir = dirname(statePath());
  const base = `${basename(statePath())}.`;
  let names;
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    if (!name.startsWith(base) || !name.endsWith('.tmp')) continue;
    const pid = Number(name.slice(base.length).split('-')[0]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (pid === process.pid) continue;
    try {
      process.kill(pid, 0); // 还活着 → 它在用，跳过
      continue;
    } catch (error) {
      // ESRCH = 进程没了；EPERM = 有那个进程但没权限（跨用户），同样别动
      if (error?.code !== 'ESRCH') continue;
    }
    try { rmSync(join(dir, name), { force: true }); } catch { /* 清理失败不影响主流程 */ }
  }
}

/**
 * 写状态：**先合并磁盘现状，再落 patch**。
 *
 * ## 为什么必须重读磁盘（实测缺陷，2026-11-06）
 *
 * 原先 `next = { ...cache, ...patch }` —— `cache` 是**本进程**的镜像。而
 * `.state.json` 实际有多个写者：控制台自己、dsh 插件拉起的控制台、
 * `npm run connect` / `tools/doctor.mjs` 这类 CLI，以及账号钉住校正。
 * 后写的那一方拿着自己的旧镜像整体覆盖，于是先写方的键**凭空消失**。
 *
 * 实测（`.tmp-audit/probe-state-lost.mjs`，两个进程各写一个键）：
 *
 *   A: writeState({consoleProbe})   B: writeState({authFile})
 *   结果磁盘上只有 authFile —— consoleProbe 被整体覆盖掉，
 *   而 A 的内存缓存、A 返回给调用方的值都说"写成功了"。
 *
 * 这正是「刚设的账号钉住，过一会儿又变回去」「体检结论时有时无」那类
 * 查不出原因的丢数据：没有报错，只是别人的写入被静默吞掉。
 *
 * 现在的合并顺序是 `cache → 磁盘 → patch`：
 *   - 磁盘盖住 cache：别人写的新值不会被本进程的旧镜像回退；
 *   - patch 盖住两者：本次要改的键以调用方意图为准（同键冲突仍是后写者赢，
 *     这与"单文件无锁"的现实一致，也不该由这里臆造一个冲突策略）；
 *   - 删键（patch 里传 null）照旧生效，不会因为磁盘上还有它而"复活"。
 *
 * 代价是每次写多一次 stat+read（文件只有几百字节），换来的是不再丢写入。
 */
export function writeState(patch) {
  sweepStaleTmpFiles();
  const base = { ...load(), ...readStateFile() };
  const next = { ...base, ...patch };
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined || v === null) delete next[k];
  }
  cache = next;
  const tmp = tmpPath();
  try {
    /*
     * 原子写：先落临时文件、再 rename 覆盖。
     *
     * 原先直接 `writeFileSync(STATE_PATH, ...)`。进程在写入中途被杀、或磁盘写满时，
     * 会留下半截 JSON —— 下次 `load()` 的 try/catch 会**静默退回 `{}`**，
     * 用户当前选中的账号、签到开关、体检结论一起丢失，而界面上没有任何异常提示。
     * rename 在同一分区的 POSIX/NTFS 上是原子的：要么旧内容、要么新内容，
     * 不存在"读到一个写坏的中间态"。
     */
    mkdirSync(dirname(statePath()), { recursive: true });
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(tmp, statePath());
    lastWriteResult = { ok: true, code: 'ok', reason: '', at: Date.now() };
  } catch (error) {
    try { if (existsSync(tmp)) rmSync(tmp); } catch { /* 清理失败不影响主流程 */ }
    /*
     * 失败不再"完全静默"：仍然降级（只读介质上本次运行照样生效），但把原因记进
     * `lastWriteResult`，由 `stateWriteHealth()` 暴露给诊断页。见 tmpPath() 的注释
     * —— 这里原先连错误对象都丢掉了，于是「写入被 EPERM 顶掉」与「写成功」在
     * 调用方看来一模一样。
     */
    lastWriteResult = {
      ok: false,
      code: String(error?.code || 'WRITE_FAILED'),
      reason: String(error?.message || error),
      at: Date.now(),
    };
  }
  return { ...next };
}

/**
 * 严格写：写不进去就**抛错**，不静默降级。
 *
 * 切号流程必须在停桥之前确认「账号选择真的落盘」—— 用 {@link writeState}
 * 时磁盘失败没人知道，于是桥停了、状态还是旧的，重启后账号又跳回去。
 * 这里在写完后**读回磁盘**核对（只信磁盘，不信内存缓存）。
 *
 * 读回核对是**内容级**的：`JSON.parse` 只保证"是合法 JSON"，而 Windows 上
 * `renameSync` 覆盖一个正被别的句柄打开的目标会抛 EPERM（实测见
 * `.tmp-audit/probe-state-err.mjs`）。那种情况下我们既不能假装成功，也不该让
 * 切号流程卡死 —— 抛出去由调用方如实报给用户，这正是本函数存在的理由。
 */
export function writeStateStrict(patch) {
  sweepStaleTmpFiles();
  // 与 writeState 同一条合并口径：先吃磁盘现状，避免把别人的键覆盖掉。
  const base = { ...load(), ...readStateFile() };
  const next = { ...base, ...patch };
  for (const [k, v] of Object.entries(next)) {
    if (v === undefined || v === null) delete next[k];
  }
  mkdirSync(dirname(statePath()), { recursive: true });
  const tmp = tmpPath();
  try {
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    renameSync(tmp, statePath());
    JSON.parse(readFileSync(statePath(), 'utf8'));
  } catch (error) {
    try { if (existsSync(tmp)) rmSync(tmp); } catch { /* 忽略 */ }
    lastWriteResult = {
      ok: false,
      code: String(error?.code || 'WRITE_FAILED'),
      reason: String(error?.message || error),
      at: Date.now(),
    };
    throw error;
  }
  cache = next;
  lastWriteResult = { ok: true, code: 'ok', reason: '', at: Date.now() };
  return { ...next };
}

export function clearState() {
  cache = {};
  try {
    if (existsSync(statePath())) rmSync(statePath());
  } catch {
    /* 同上 */
  }
}

/**
 * 账号列表的**自定义顺序**（登录文件名数组）。没列进去的文件按默认顺序排在后面。
 *
 * 键用**文件名**而不是 uin：顺序是"哪一行排在哪"的问题，行由文件决定
 * （同一账号的两份快照是两行，要能分别排）。
 */
export function readAccountOrder() {
  const list = load().accountOrder;
  if (!Array.isArray(list)) return [];
  return list.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim());
}

/** 保存账号顺序。传空数组 = 清掉（恢复默认排序）。返回写入后的顺序。 */
export function writeAccountOrder(files) {
  const seen = new Set();
  const list = (Array.isArray(files) ? files : [])
    .filter((f) => typeof f === 'string' && f.trim())
    .map((f) => f.trim())
    .filter((f) => (seen.has(f) ? false : (seen.add(f), true)));
  writeState({ accountOrder: list.length ? list : null });
  return readAccountOrder();
}

/**
 * 被**隐藏**（从列表里不显示）的账号文件。
 *
 * 为什么是"隐藏"而不是删文件：登录目录是 **WorkBuddy 客户端自己的**数据，
 * 里面那份 `.info` 就是客户端的登录态。我们只读它（见 SECURITY.md 的硬约束），
 * 删掉会把人家的客户端登出 —— 那是不可逆的破坏，不该由一个"整理列表"的按钮触发。
 * 隐藏只写我们自己的 `.state.json`，随时可恢复。
 */
export function readHiddenAccounts() {
  const list = load().hiddenAccounts;
  if (!Array.isArray(list)) return [];
  return list.filter((f) => typeof f === 'string' && f.trim()).map((f) => f.trim());
}

/**
 * 隐藏时记下的状态：`{ [规范化标识]: { usable: boolean, at: number } }`。
 *
 * `usable:true` = 用户隐藏它时它本来就能用（手动隐藏；只要还能用就保持隐藏）；
 * `usable:false` = 隐藏时它不可用（旧版本遗留 / 失效后才隐藏）→ 重新可用时自动放回。
 */
export function readHiddenAccountMeta() {
  const raw = load().hiddenAccountMeta;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!v || typeof v !== 'object') continue;
    out[normalizeHiddenKey(k)] = { usable: v.usable === true, at: Number(v.at) || 0 };
  }
  return out;
}

/**
 * 隐藏 / 恢复一个账号文件。返回写入后的整表。
 *
 * `opts.usable`：隐藏当下这个账号是否可用（默认 true = 视为用户手动隐藏一个可用账号）。
 * 只有 `opts.usable === false` 才记成「不可用状态下隐藏」，下次恢复可用时会自动放回。
 */
export function writeAccountHidden(file, hidden, opts = {}) {
  const name = typeof file === 'string' ? file.trim() : '';
  if (!name) return readHiddenAccounts();
  const key = normalizeHiddenKey(name);
  const set = new Set(readHiddenAccounts());
  if (hidden) set.add(name);
  else set.delete(name);
  const list = [...set];
  const meta = readHiddenAccountMeta();
  if (hidden) {
    // 同一账号（规范化后相同 → 同一把键）只保留最新一次的状态
    meta[key] = { usable: opts.usable !== false, at: Date.now() };
  } else {
    delete meta[key];
  }
  writeState({
    hiddenAccounts: list.length ? list : null,
    hiddenAccountMeta: list.length && Object.keys(meta).length ? meta : null,
  });
  return readHiddenAccounts();
}

/**
 * 应用一次「隐藏清单对账」的结果（见 lib/account-visibility.mjs 的 planAccountVisibility）。
 * 只写隐藏表与它的状态旁注；没有变化就不写盘，避免轮询放大写操作。
 *
 * @returns {boolean} 是否真的改了盘
 */
export function applyAccountVisibilityPlan(plan) {
  if (!plan || plan.changed !== true) return false;
  writeState({
    hiddenAccounts: plan.hidden.length ? plan.hidden : null,
    hiddenAccountMeta: plan.hidden.length && plan.meta && Object.keys(plan.meta).length ? plan.meta : null,
  });
  return true;
}

/**
 * 实际生效的登录文件：运行时选择优先，否则回落到配置探测出的默认值。
 */
export function effectiveAuthFile() {
  const chosen = load().authFile;
  return typeof chosen === 'string' && chosen ? chosen : config.workbuddy.authFile;
}

/**
 * 账号自定义名字表：`{ [账号标识]: 名字 }`。
 *
 * ## 键为什么用「账号标识」而不是登录文件名
 *
 * 客户端换账号时会把**同名**登录文件原地覆盖（只有「登出」那条路才会把旧文件
 * 改名成快照，见 `docs/TROUBLESHOOTING.md`）。所以文件名会指向"另一个账号"，
 * 按文件名记名字必然张冠李戴 —— 用户给 A 起的名字，换号后贴在 B 身上。
 * 账号标识取 uin（读不出时退回 `claims.sub`，再退回文件名），换号不影响。
 *
 * 同一个账号可能同时有多份文件（快照），按标识记账让它们**共用一个名字** ——
 * 这正是用户想要的（"这两个文件是同一个号"）。
 */
export function readAccountAliases() {
  const map = load().accountAliases;
  if (typeof map !== 'object' || map === null || Array.isArray(map)) return {};
  const out = {};
  for (const [key, value] of Object.entries(map)) {
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return out;
}

/**
 * 给某个账号设名字；`alias` 传空 = **删掉**这个名字（恢复显示 uin）。
 *
 * 为什么整表重写而不是往嵌套对象里塞一个键：`writeState` 是**顶层**合并语义
 * （它只剔除顶层的 null/undefined），嵌套对象的删键它管不到 —— 只传
 * `{ accountAliases: { [key]: null } }` 会在磁盘上留一个 `"key": null`，
 * 下次读出来又得再过滤一遍。整表读写只有一处真源，没有中间态。
 *
 * @returns {Record<string, string>} 写入后的整表（已落盘的那份）
 */
export function writeAccountAlias(key, alias) {
  const id = typeof key === 'string' ? key.trim() : '';
  if (!id) return readAccountAliases();
  const next = readAccountAliases();
  const name = typeof alias === 'string' ? alias.replace(/\s+/gu, ' ').trim().slice(0, 24) : '';
  if (name) next[id] = name;
  else delete next[id];
  // 空表就把整个键删掉（传 null，writeState 会剔除）—— 别在 .state.json 里留一个 {}。
  writeState({ accountAliases: Object.keys(next).length ? next : null });
  return readAccountAliases();
}

const VALID_POOL_MODES = new Set(['off', 'failover', 'dispatch']);

/**
 * 读取多号池运行模式：`'off' | 'failover' | 'dispatch'`，未设置返回空串。
 * 当启用自动换号且未显式关闭协同模式时，由调用方按 `'dispatch'` 处理。
 */
export function readPoolMode() {
  const raw = String(load().poolMode || '').trim().toLowerCase();
  return VALID_POOL_MODES.has(raw) ? raw : '';
}

/** 保存多号池运行模式；传空清回默认。 */
export function writePoolMode(mode) {
  const m = String(mode || '').trim().toLowerCase();
  if (!m) {
    writeState({ poolMode: null });
    return '';
  }
  if (!VALID_POOL_MODES.has(m)) return readPoolMode();
  writeState({ poolMode: m });
  return readPoolMode();
}

/** 读取被用户主动「移出/暂停共用池」的账号 uid 列表（去重有序）。 */
export function readPoolExcludedUids() {
  const raw = load().poolExcludedUids;
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const uid = typeof item === 'string' ? item.trim() : '';
    if (uid && !seen.has(uid)) {
      seen.add(uid);
      out.push(uid);
    }
  }
  return out;
}

/** 写入完整的排除 uid 列表。 */
export function writePoolExcludedUids(uids) {
  const seen = new Set();
  const list = (Array.isArray(uids) ? uids : [])
    .map((u) => (typeof u === 'string' ? u.trim() : ''))
    .filter((u) => (u && !seen.has(u) ? (seen.add(u), true) : false));
  writeState({ poolExcludedUids: list.length ? list : null });
  return readPoolExcludedUids();
}

/** 单个账号开关入池 / 暂停（true = 暂停共用池，false = 参与协同池）。 */
export function setAccountPoolExcluded(uid, excluded) {
  const id = typeof uid === 'string' ? uid.trim() : '';
  if (!id) return readPoolExcludedUids();
  const set = new Set(readPoolExcludedUids());
  if (excluded) set.add(id);
  else set.delete(id);
  const next = writePoolExcludedUids([...set]);
  const rules = readPoolRules();
  const cur = rules[id];
  if (excluded) {
    setAccountPoolRule(id, { ...(cur || {}), tier: 'exclude' }, { syncExcluded: false });
  } else if (cur?.tier === 'exclude') {
    setAccountPoolRule(id, { ...cur, tier: 'auto' }, { syncExcluded: false });
  }
  return next;
}

const VALID_POOL_STRATEGIES = new Set(['smart', 'manual']);
const VALID_ACCOUNT_TIERS = new Set(['prefer', 'auto', 'backup', 'exclude']);

/** 读取多号池分配策略：`'smart'`（默认，临期与并发自动优先）或 `'manual'`（严格按手动顺位/权重配比）。 */
export function readPoolStrategy() {
  const raw = String(load().poolStrategy || '').trim().toLowerCase();
  return VALID_POOL_STRATEGIES.has(raw) ? raw : 'smart';
}

/** 写入多号池分配策略。 */
export function writePoolStrategy(strategy) {
  const s = String(strategy || '').trim().toLowerCase();
  if (!s || s === 'smart') {
    writeState({ poolStrategy: null });
    return 'smart';
  }
  if (!VALID_POOL_STRATEGIES.has(s)) return readPoolStrategy();
  writeState({ poolStrategy: s });
  return readPoolStrategy();
}

function normalizePoolRule(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const t = String(raw.tier || 'auto').trim().toLowerCase();
  const tier = VALID_ACCOUNT_TIERS.has(t) ? t : 'auto';
  const wNum = Number(raw.weight);
  const weight = Number.isFinite(wNum) && wNum >= 1 ? Math.min(10, Math.round(wNum)) : 1;
  const rNum = Number(raw.reserve);
  const reserve = Number.isFinite(rNum) && rNum > 0 ? Math.min(10_000_000, Math.round(rNum * 100) / 100) : 0;
  if (tier === 'auto' && weight === 1 && reserve === 0) return null;
  return { tier, weight, reserve };
}

/** 读取逐账号手动分配规则（`{ [uid]: { tier, weight, reserve } }`）。 */
export function readPoolRules() {
  const raw = load().poolRules;
  const out = {};
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw)) {
      const uid = String(k || '').trim();
      const norm = normalizePoolRule(v);
      if (uid && norm) out[uid] = norm;
    }
  }
  for (const uid of readPoolExcludedUids()) {
    if (!out[uid]) out[uid] = { tier: 'exclude', weight: 1, reserve: 0 };
    else out[uid].tier = 'exclude';
  }
  return out;
}

/** 整体写入逐账号手动分配规则，并同步 `poolExcludedUids`。 */
export function writePoolRules(rulesMap) {
  const next = {};
  const excluded = [];
  if (rulesMap && typeof rulesMap === 'object') {
    for (const [k, v] of Object.entries(rulesMap)) {
      const uid = String(k || '').trim();
      if (!uid) continue;
      const norm = normalizePoolRule(v);
      if (norm) next[uid] = norm;
      if (norm?.tier === 'exclude') excluded.push(uid);
    }
  }
  writeState({
    poolRules: Object.keys(next).length ? next : null,
    poolExcludedUids: excluded.length ? excluded : null,
  });
  return readPoolRules();
}

/** 更新单个账号的手动分配规则（`tier` / `weight` / `reserve`）。 */
export function setAccountPoolRule(uid, patch, { syncExcluded = true } = {}) {
  const id = typeof uid === 'string' ? uid.trim() : '';
  if (!id) return readPoolRules();
  const raw = load().poolRules;
  const currentMap = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? { ...raw } : {};
  const cur = currentMap[id] && typeof currentMap[id] === 'object'
    ? { ...currentMap[id] }
    : { tier: readPoolExcludedUids().includes(id) ? 'exclude' : 'auto', weight: 1, reserve: 0 };
  const merged = {
    tier: patch?.tier !== undefined ? patch.tier : cur.tier,
    weight: patch?.weight !== undefined ? patch.weight : cur.weight,
    reserve: patch?.reserve !== undefined ? patch.reserve : cur.reserve,
  };
  const norm = normalizePoolRule(merged);
  if (norm) currentMap[id] = norm;
  else delete currentMap[id];
  if (syncExcluded) {
    return writePoolRules(currentMap);
  }
  writeState({ poolRules: Object.keys(currentMap).length ? currentMap : null });
  return currentMap;
}
