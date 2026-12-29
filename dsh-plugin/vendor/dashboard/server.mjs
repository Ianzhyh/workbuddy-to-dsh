/**
 * WorkBuddy 本地 API 桥 —— 控制台（本地管理服务）。
 *
 * 零依赖，仅绑 127.0.0.1。本身不碰凭据，只调用 lib/ 下的共享逻辑，
 * 因此页面看到的结论与 `tools/doctor.mjs` 完全一致。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { AsyncLocalStorage } from 'node:async_hooks';
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import config, { bridgeEnv, envSafetyReport } from '../config.mjs';
import { buildSpawnNodeEnv, resolveStableNode } from '../lib/node-runtime.mjs';
/*
 * 多桥请求级隔离：控制台同一时刻会并发发多个 /api/* 请求（概览、模型、用量、对话…），
 * 旧实现把选中的桥端口写进全局 config.bridge，并在每个请求 finish/close 时复位到桥1，
 * 并发时会把「桥2」的请求串到桥1（实测 16 个并发中有 12 个串号）。
 * 这里用 AsyncLocalStorage 让 config.bridge 的端口类字段按请求解析，互不干扰。
 */
const bridgeScope = new AsyncLocalStorage();
const realBridgeConfig = config.bridge;
config.bridge = new Proxy(realBridgeConfig, {
  get(target, prop, receiver) {
    const scope = bridgeScope.getStore();
    if (scope && Number.isInteger(scope.port)) {
      const base = `http://127.0.0.1:${scope.port}`;
      if (prop === 'port') return scope.port;
      if (prop === 'url') return base;
      if (prop === 'chatUrl') return `${base}/v1/chat/completions`;
      if (prop === 'modelsUrl') return `${base}/v1/models`;
      if (prop === 'healthUrl') return `${base}/health`;
    }
    return Reflect.get(target, prop, receiver);
  },
});
import { waitDrain } from '../bridge/wait-drain.mjs';
import { rotateLogIfNeeded } from '../lib/log-rotate.mjs';
import {
  bridgeHealth,
  bridgeIdentity,
  bridgeModels,
  bridgeModelsDefault,
  bridgeSaveModelsDefault,
  bridgeQuota,
  bridgeRequests,
  bridgeUsage,
  bridgeAuthSource,
  bridgeAuthCredentials,
  bridgeDeviceStart,
  bridgeDevicePoll,
  bridgeDeviceCancel,
  bridgeAuthActive,
  bridgeAuthLogout,
  bridgeSetAuthSource,
  bridgeAccountsArchive,
  bridgeAccountsArchiveSweep,
  bridgeAccountsRestore,
  bridgeAccountsRebuild,
  credentialStatus,
  diagnose,
  fileBuildHash,
  invalidateQuotaCache,
  listAccountFiles,
  listAccounts,
  mergeArchivedAccounts,
  mergePluginAccounts,
  normalizePath,
  probeModel,
  readBridgeLog,
  reconcileAccountPin,
  reconcileAccountVisibility,
  bridgeAccountsHealth,
  bridgeAccountProbe,
  bridgeAccountsVault,
} from '../lib/diagnostics.mjs';
import { readDshStatus, writeRegistration } from '../lib/dsh.mjs';
import {
  CONNECT_CLIENTS,
  applyClient,
  assertModelKnown,
  buildConnectBase,
  contextForClient,
  findClient,
  modelOptions,
  planClient,
  recordedConnect,
  resolveBackupRoot,
  resolveModelChoice,
  resolveSelection,
  assertModelsKnown,
  switchClientMode,
  undoClient,
  verifyAgainstBridge,
  verifyWritten,
} from '../lib/client-connect.mjs';
import {
  modelBudgetSnapshot,
  readModelPrefs as readSharedModelPrefs,
  updateModelBudget,
  updateModelBudgetsBatch,
} from '../lib/model-prefs.mjs';
import {
  effectiveAuthFile, readAccountAliases, readAccountOrder, readHiddenAccounts,
  readPoolExcludedUids, readPoolMode, readPoolRules, readPoolStrategy, readState,
  setAccountPoolExcluded, setAccountPoolRule,
  writeAccountAlias, writeAccountHidden, writeAccountOrder, writePoolExcludedUids,
  writePoolMode, writePoolRules, writePoolStrategy, writeState, writeStateStrict,
} from '../lib/state.mjs';
import { accountRegionOf, describePoolPlan, failoverSignal, isAccountExpired, pickAccountFailoverTarget, pickFailoverTarget } from '../lib/failover.mjs';
import { annotateAccountUpstreamHealth } from '../lib/account-visibility.mjs';
import { annotateAccountsHealth } from '../lib/account-health.mjs';
import { inspectDesktopEditionsAsync, prepareDesktopSafeSwitch } from '../lib/desktop-safe-switch.mjs';
import { updateProjectEnv } from '../lib/env-file.mjs';
import { detectClients, groupByClientAndUser, listWorkBuddySessionsAsync, runImportRequest } from '../dsh-plugin/lib/workbuddy-import.mjs';
import { readAccountNicknames } from '../dsh-plugin/lib/workbuddy-accounts.mjs';
import { compactQuotaHistory } from '../dsh-plugin/lib/quota-view.mjs';
/*
 * 用量上限（跨账号）—— **与 dsh 插件共用一份规则**。
 *
 * 分类（quota / credits / account_restricted / rate_limit）、历史合并（空
 * resetAt 不能覆盖已知值）、恢复时间三层兜底、7 天清理都在这里。两边各写
 * 一遍的后果是同一份桥数据能得出两个不同结论。
 */
import {
  collectLimitItems,
  mergeLimitHistory,
  listLimitHistory,
  backfillResetTimes,
  readLimitHistoryFile,
  writeLimitHistoryFile,
} from '../lib/limits.mjs';
// 本地增强：上游提交监控（fire-and-forget，前端据此弹窗提醒新 commit）。
import { acknowledgeUpstream, checkUpstreamNow, startUpstreamWatch, upstreamStatus } from './upstream-watch.mjs';
import * as multiBridge from '../tools/bridge-multi.mjs';
/**
 * 读取多桥注册表，并保证桥1 始终在册：
 * 桥1 是控制台原生单桥（端口与数据目录沿用配置），不交给 multiBridge 的隔离 spawn。
 */
function readBridgeRegistry({ persist = false } = {}) {
  const reg = multiBridge.readRegistry();
  let first = reg.instances.find((x) => x.id === 1);
  let changed = false;
  if (!first) {
    first = {
      ...multiBridge.makeInstance(1, Number(realBridgeConfig.port) || 8790, ''),
      dataDir: String(config.paths.data || ''),
    };
    reg.instances.unshift(first);
    changed = true;
  } else if (Number(first.port) !== Number(realBridgeConfig.port)) {
    first.port = Number(realBridgeConfig.port) || first.port;
    changed = true;
  }
  if (!reg.instances.some((x) => x.id === Number(reg.activeId))) {
    reg.activeId = 1;
    changed = true;
  }
  if (persist && changed) {
    try { multiBridge.writeRegistry(reg); } catch { /* 写失败不阻断 */ }
  }
  return reg;
}

/** 收集桥2+ 持有的账号 UID（来自独立凭据目录 active/凭据文件与绑定桌面 authFile）。 */
function collectExtraBridgeUids(reg) {
  const owners = new Map(); // uid → inst.dataDir
  const others = (reg?.instances || []).filter((x) => Number(x.id) !== 1 && x.dataDir);
  for (const inst of others) {
    const credDir = join(inst.dataDir, 'credentials');
    try {
      const active = JSON.parse(readFileSync(join(credDir, 'active.json'), 'utf8'));
      if (active?.uid) owners.set(String(active.uid), inst.dataDir);
    } catch { /* 暂无活动插件凭据 */ }
    try {
      for (const name of readdirSync(credDir)) {
        if (!name.endsWith('.json') || name === 'active.json') continue;
        try {
          const item = JSON.parse(readFileSync(join(credDir, name), 'utf8'));
          const u = String(item?.uid || item?.userId || '').trim();
          if (u) owners.set(u, inst.dataDir);
        } catch { /* 单文件异常跳过 */ }
      }
    } catch { /* 凭据目录不存在 */ }
    if (inst.authFile && existsSync(inst.authFile)) {
      try {
        const raw = JSON.parse(readFileSync(inst.authFile, 'utf8'));
        const u = String(raw?.account?.uid || raw?.auth?.uid || raw?.data?.account?.uid || raw?.data?.auth?.uid || '').trim();
        if (u) owners.set(u, inst.dataDir);
      } catch { /* 登录文件不可读 */ }
    }
  }
  return owners;
}

function authFileRegionHint(filePath) {
  if (!filePath || !existsSync(filePath)) return '';
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const d = raw?.data || raw;
    const reg = String(d?.region || raw?.region || '').toLowerCase();
    const domain = String(d?.auth?.domain || d?.domain || raw?.auth?.domain || raw?.domain || '');
    if (reg === 'global' || reg === 'intl' || /workbuddy\.ai|codebuddy\.ai/i.test(domain)) return 'global';
    if (reg === 'cn' || /workbuddy\.cn|codebuddy\.cn|copilot\.tencent\.com/i.test(domain)) return 'cn';
  } catch { /* ignore */ }
  return '';
}

/**
 * 首次切入多桥隔离目录时，把原共享目录里不与桥2+ 冲突的插件凭据平滑复制过去，
 * 避免已有插件登录的账号在「＋ 添加桥」后突然消失。
 */
function seedPrimaryCredentialDirOnce(targetDir, pinnedAuth, reg) {
  if (!targetDir || existsSync(targetDir)) return;
  const sharedDir = String(config.workbuddy.credentialDir || '').trim();
  if (!sharedDir || !existsSync(sharedDir) || normalizePath(sharedDir) === normalizePath(targetDir)) return;
  try {
    const entries = readdirSync(sharedDir).filter((f) => f.endsWith('.json'));
    if (!entries.length) return;
    const extraUids = collectExtraBridgeUids(reg);
    const pinnedReg = authFileRegionHint(pinnedAuth);
    mkdirSync(targetDir, { recursive: true });
    for (const name of entries) {
      const src = join(sharedDir, name);
      if (name === 'active.json') {
        try {
          const active = JSON.parse(readFileSync(src, 'utf8'));
          const activeUid = String(active?.uid || '').trim();
          const activeReg = String(active?.region || '').toLowerCase() === 'intl' ? 'global' : String(active?.region || '').toLowerCase();
          if (activeUid && extraUids.has(activeUid)) continue;
          if (pinnedReg && activeReg && activeReg !== pinnedReg) continue;
        } catch { continue; }
      } else {
        try {
          const item = JSON.parse(readFileSync(src, 'utf8'));
          const uid = String(item?.uid || item?.userId || '').trim();
          if (uid && extraUids.has(uid)) continue;
        } catch { /* 按普通文件复制 */ }
      }
      try { copyFileSync(src, join(targetDir, name)); } catch { /* ignore */ }
    }
  } catch { /* 迁移失败不阻断启动 */ }
}

/**
 * 桥1 插件凭据目录解析：
 *   - 显式配置了 `WORKBUDDY_CREDENTIAL_DIR`：完全尊重用户配置；
 *   - 单桥默认态（`!multiBridgeMode` 且 `first.dataDir === config.paths.data`）：
 *     继续与 DSH 插件共用 `config.workbuddy.credentialDir`，零破坏、零掉登；
 *   - 多桥模式（`multiBridgeMode`）或桥1 自定义了独立 `dataDir`：
 *     隔离到 `bridges/bridge-1/credentials`（首次进入时平滑迁移不冲突的现有插件凭据），
 *     防止插件 / 桥2 改写 `active.json` 把桥1 串号到跨区账号导致模型 404。
 */
function primaryCredentialDir({ multiBridgeMode = false, pinnedAuth = '' } = {}) {
  if (String(process.env.WORKBUDDY_CREDENTIAL_DIR || '').trim()) return '';
  let reg;
  try { reg = readBridgeRegistry({ persist: false }); } catch { reg = null; }
  const first = reg?.instances?.find((x) => x.id === 1);
  const customDataDir = first?.dataDir && normalizePath(first.dataDir) !== normalizePath(String(config.paths.data || ''));
  if (!multiBridgeMode && !customDataDir) return '';
  const targetDir = customDataDir
    ? join(first.dataDir, 'credentials')
    : join(String(config.paths.data || ''), 'bridges', 'bridge-1', 'credentials');
  seedPrimaryCredentialDirOnce(targetDir, pinnedAuth, reg);
  return targetDir;
}
import { readAutostartAsync, setAutostart } from '../lib/autostart.mjs';
import { previewSelfUpdate, runSelfRollback, runSelfUpdate, selfUpdateCapability } from '../lib/self-update.mjs';

// ── 基础工具 ────────────────────────────────────────────────────────────

/**
 * 所有响应的基础安全头。
 *
 * `nosniff`：不让浏览器猜 Content-Type。`frame-ancestors 'none'` + `X-Frame-Options`：
 * 控制台带「停止桥 / 切换账号 / 写 dsh 配置」这类按钮，绝不能被其它页面用 iframe
 * 嵌起来做点击劫持。`Referrer-Policy`：控制台 URL 不该出现在外链的 Referer 里。
 *
 * 刻意**不**加 `script-src`：页面是单文件、含一大段内联脚本，要上严格的
 * script-src 只能配 `'unsafe-inline'`，那等于没加（规范也明确反对这种"快修"）。
 * 真要上，得先把内联脚本抽成外部文件 —— 属于后续独立工作，不在本轮夹带。
 */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
};

function sendJson(res, code, body) {
  /*
   * 响应头已经发出去（流式透传中途出错、上层 catch 再来回 500）时不能再
   * writeHead —— 那会抛 ERR_HTTP_HEADERS_SENT，而异常发生在 catch 里就没人接了。
   * 这里安全收尾：已发头/已结束只结束响应，不覆盖已写出的内容。
   */
  if (res.headersSent || res.writableEnded) {
    try { if (!res.writableEnded) res.end(); } catch { /* 已断开 */ }
    return;
  }
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(JSON.stringify(body));
}

/**
 * 这个请求的 Origin 是否可以放行。
 *
 * **绑定 127.0.0.1 挡不住浏览器**：恶意网页可把域名解析到 127.0.0.1（DNS
 * rebinding），让浏览器把请求发到本机服务。控制台的**写**操作已有面板头
 * （会触发预检、跨站发不出），但**读**接口与静态页没有这一层 —— 补上 Origin
 * 白名单后，跨站形状的请求在到达任何路由之前就被拒掉。
 *
 * 判据：本机 CLI / 脚本 / 插件（curl、dsh、内部代理）**不发 Origin**，一律放行；
 * 带 Origin 的只放行**回环来源**（用户在本机另开网页访问控制台照常可用）。
 */
function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 非浏览器调用
  let host;
  try { host = new URL(origin).hostname; } catch { return false; } // 含 `Origin: null`
  const bare = String(host).replace(/^\[|\]$/g, '');
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1';
}

/**
 * Host 头是否指向本机回环（DNS rebinding 的第二道防线）。
 *
 * 只校验 Origin 不够：攻击者把自己的域名（evil.example）解析到 127.0.0.1 后，
 * 浏览器访问 `http://evil.example:8792/` 发出的请求是**同源**的 —— 既不带
 * `Origin`（同源 fetch 没有），JS 也能自由带 `x-workbuddy-panel`。此时唯一
 * 还保留真实访问意图的字段就是 `Host: evil.example:8792`。控制台只绑回环，
 * 合法访问的 Host 必然是 127.0.0.1 / localhost / [::1]。
 * 没有 Host（HTTP/1.0、本机原始 socket）时放行 —— 那不是浏览器能构造的形状。
 */
function hostAllowed(req) {
  const raw = req.headers.host;
  if (!raw) return true;
  let hostname;
  try { hostname = new URL(`http://${raw}`).hostname; } catch { return false; }
  const bare = String(hostname).replace(/^\[|\]$/g, '').toLowerCase();
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1';
}

/**
 * 这个请求是不是**浏览器形态**（可信浏览器会带 UA/Referer/Sec-Fetch-* / Client Hints）。
 *
 * 为什么光靠 `Sec-Fetch-Site` 不够：老浏览器不发 Sec-Fetch-*，而跨站简单 GET
 * （`<img>`/`<script>`）既没有 Origin 也读不到响应，却能打到本机 `/api/*` 并触发
 * 上游/本地副作用。对浏览器形态请求一律要求自定义头 `x-workbuddy-panel: 1`：
 * 跨站要带自定义头必须先过 CORS 预检（本服务不应答预检），所以请求根本发不出来。
 * curl / Node 脚本 / 插件探活不带这些头，保持现状不受影响。
 */
function browserShapedRequest(req) {
  const h = req.headers;
  if (/\bMozilla\//i.test(String(h['user-agent'] || ''))) return true;
  if (h.referer || h.origin) return true;
  // 注意别把 `sec-fetch-mode` 单独当浏览器特征：Node 的 fetch 默认就发 `sec-fetch-mode: cors`
  // （实测 user-agent=node），用它判会把插件/脚本自己挡掉。
  if (h['sec-fetch-site'] || h['sec-fetch-dest'] || h['sec-fetch-user']) return true;
  if (h['sec-ch-ua']) return true;
  return false;
}

// 控制台自身的版本信息（诊断报告要用）。读一次 package.json 就缓存，不每次请求都碰磁盘；
// 文件缺失或损坏时降级为 '?'，绝不让 /api/overview 因为读不到版本而 500。
const STARTED_AT = Date.now();
/**
 * 上一次看到的桥 PID。桥重启（换号/升级/手动重启）后积分可能已经换了钱包，
 * 即便账号相同也重取一次，避免「刚重启，页面还是重启前的余额」。
 */
/** 上一次见到的桥 PID（按桥端口分桶）：同端口 PID 变了 = 该桥刚重启，只作废当前桥配额缓存。 */
const lastBridgePidByPort = new Map();
/**
 * 上次尝试校正账号钉住的键（桌面账号|生效文件账号）。只在校正失败/用户
 * 主动钉住不同快照时避免每 20 秒重复启动客户端取密钥。
 */
let lastPinReconcileKey = '';
let consoleVersionCache = null;
function consoleVersion() {
  if (consoleVersionCache !== null) return consoleVersionCache;
  try {
    const pkg = JSON.parse(readFileSync(join(config.paths.root, 'package.json'), 'utf8'));
    consoleVersionCache = typeof pkg.version === 'string' && pkg.version ? pkg.version : '?';
  } catch {
    consoleVersionCache = '?';
  }
  return consoleVersionCache;
}

/**
 * 控制台自身的构建指纹（服务端 + 页面 + 样式）。
 *
 * 与桥同理：插件升级后，旧的 8792 进程会继续提供旧页面/旧接口。页面里
 * 嵌这个指纹，插件探活时就能判断「端口上的控制台是不是当前磁盘代码」，
 * 不一致时自动重启（issue #5 的保存回退 / #6 的账号卡片都可能因旧页面而复现）。
 */
let consoleBuildCache = null;
function consoleBuild() {
  if (consoleBuildCache !== null) return consoleBuildCache;
  try {
    const hash = createHash('sha256');
    for (const file of [
      fileURLToPath(import.meta.url),
      join(config.paths.dashboardPublic, 'index.html'),
      join(config.paths.dashboardPublic, 'style.css'),
    ]) {
      hash.update(readFileSync(file));
    }
    consoleBuildCache = hash.digest('hex').slice(0, 16);
  } catch {
    consoleBuildCache = '';
  }
  return consoleBuildCache;
}

/**
 * 静态文件内存缓存（按 mtimeMs + size 失效；index.html 另按构建指纹失效）。
 *
 * 首页 index.html ~570KB：每次刷新都同步 readFileSync + UTF-8 解码 + 替换
 * 构建占位符，浏览器每次打开/刷新都要重来一遍。文件没变时直接复用已处理的
 * Buffer（Buffer 不被修改，res.end 只读取）。
 */
const staticFileCache = new Map(); // full → { mtimeMs, size, build, body }
function readStaticCached(full, rel) {
  const st = statSync(full);
  const buildKey = rel === 'index.html' ? consoleBuild() : '';
  const hit = staticFileCache.get(full);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size && hit.build === buildKey) return hit.body;
  let body = readFileSync(full);
  if (rel === 'index.html' && buildKey) {
    body = Buffer.from(body.toString('utf8').replace('__WB_BUILD__', buildKey), 'utf8');
  }
  staticFileCache.set(full, { mtimeMs: st.mtimeMs, size: st.size, build: buildKey, body });
  return body;
}

/**
 * 读取请求体，超过 limit 立刻失败。
 *
 * **超限时不 destroy，调用方回完 413 再 resume() 把剩余字节读掉。**
 * 这是桥那边踩过两次坑才定下来的做法（详见 `bridge/workbuddy-bridge.mjs` 里
 * `readBody` 的长注释），控制台原先漏改了，后果实测可见：
 *
 *   往 `/api/chat` 发 600KB（>512KB 上限）→ 客户端拿到的是
 *   `curl: (56) Recv failure: Connection was reset`，**没有任何错误信息**。
 *   而「对话测试」的历史是**不自动裁剪**的，聊久了就会撞上。
 *
 * `destroy()` 会把 socket 直接拆掉，响应还没来得及写就 RST 了；`resume()` 之后
 * 没有任何东西被累计进内存，每条请求 512KB 的硬上限依然成立。
 *
 * 另外补了 `done` 守卫：Node 的 `data` 事件是同步派发的，`fail()` 之后仍可能有
 * 在途 chunk 被 push 进数组 —— 桥那边有这个守卫，控制台原来没有。
 */
function readBody(req, limit = 1024 * 512) {
  return new Promise((ok, fail) => {
    let size = 0;
    let done = false;
    const chunks = [];
    req.on('data', (c) => {
      if (done) return; // 已判定超限：后续在途 chunk 一律丢弃，不再累计
      size += c.length;
      if (size > limit) {
        done = true;
        req.pause(); // 只是暂停；真正丢弃剩余字节要等 413 写完之后
        const err = new Error(`请求体过大（${size} > ${limit} 字节）`);
        err.code = 'BODY_TOO_LARGE';
        fail(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; ok(Buffer.concat(chunks).toString('utf8')); } });
    req.on('error', (e) => { if (!done) { done = true; fail(e); } });
  });
}

/**
 * 请求体过大时的统一收尾：回**明确的 413**，再把剩余字节读掉丢弃。
 *
 * 见 `readBody` 的注释 —— 不 resume 的话连接会被客户端判成异常断开。
 */
function bodyTooLarge(req, res) {
  sendJson(res, 413, {
    ok: false,
    code: 'BODY_TOO_LARGE',
    error: '请求体过大，已被拒绝。若是「对话测试」的历史太长，请点「清空对话」后重试。',
  });
  req.resume();
}

/** Windows 系统工具的绝对路径，避免依赖 PATH 解析。 */
function systemExe(name) {
  if (process.platform !== 'win32') return name;
  return join(process.env.SystemRoot || 'C:\\Windows', 'System32', `${name}.exe`);
}

/** spawnSync 的公共选项：**必须**忽略 stdin，否则在 Windows 上会抛 EBUSY。 */
const SYNC_OPTS = {
  stdio: ['ignore', 'pipe', 'pipe'],
  encoding: 'utf8',
  windowsHide: true,
  timeout: 15000,
  maxBuffer: 4 * 1024 * 1024,
};

/** 异步 spawn 的公共选项：语义同上，但只收集 stdout（探测命令的 stderr 没有用）。 */
const ASYNC_OPTS = {
  stdio: ['ignore', 'pipe', 'ignore'],
  windowsHide: true,
};

/**
 * Windows 的 netstat 参数。
 *
 * `-p TCP` 是**必须**的：不带它时输出里混着 UDP（本机 DNS/DHCP/发现协议几百行），
 * 而我们只关心 TCP 监听端口。缩小输出面既省了解析，也让每次调用的内存与时间
 * 都可预期 —— 这个命令会被"停桥等待"的轮询反复调用。
 *
 * `-n` 关掉反向域名解析：否则每个外部地址都要去查一次 DNS，在断网或 DNS 慢的
 * 机器上单次 netstat 能卡到秒级（我们只需要端口号，主机名毫无用处）。
 */
const NETSTAT_ARGS = ['-ano', '-p', 'TCP', '-n'];

/**
 * 把一份 `netstat -ano` 风格的输出解析成该端口的监听 PID。
 *
 * 只认 LISTENING 行：否则会把「连到该端口的客户端」当成监听者，进而去 kill
 * 一个无辜的进程。端口匹配用 `:PORT` 结尾而不是 includes —— 否则找 790 会命中
 * `:8790`（前缀相同但完全是另一个端口）。
 */
function parsePortPid(stdout, port) {
  if (!stdout) return null;
  const suffix = `:${port}`;
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    // 快路径：绝大多数行不含目标端口，先做一次廉价子串判断
    if (!line.includes(suffix) || !/LISTENING/i.test(line)) continue;
    const cols = line.split(/\s+/);
    if (!cols[1].endsWith(suffix)) continue;
    const pid = Number(cols[cols.length - 1]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return null;
}

/**
 * 异步版的「按端口找监听进程」。
 *
 * 为什么要单独有一份异步实现：`stopBridgeAndWait` 要轮询"端口释放了没"
 * （最多 20 次，POSIX 升级 SIGKILL 后还有 12 次）。用同步版意味着每次轮询都
 * spawnSync 一个 netstat **把事件循环整个卡住** —— 停桥期间控制台连一个
 * `/api/overview` 都答不上来，页面表现为"点了停止，整个控制台卡死几秒"。
 * 异步版把等待时间还给事件循环，代价只是多一个 Promise。
 *
 * 只用于"等待端口释放"这条快路径；真正要 kill 的 PID 仍由同步版
 * {@link findPortPid} 给出（那条路径有 taskkill / process.kill 兜底，见 stopBridge）。
 *
 * 探测端口上还有没有监听者。**三种结果必须分开**：
 *
 *   `number`    —— 有监听者，这是它的 PID
 *   `null`      —— **确认**没有监听者（端口已释放）
 *   `undefined` —— **探测不出来**（命令缺失 / 超时 / 输出为空 / 子进程报错）
 *
 * 早先这三者都返回 `null`，而调用方把 `null` 读作「已释放」——
 * 于是在没有 `lsof` 的 Linux 上（`spawn` 直接抛），停桥**从不真正校验**就报成功；
 * 而且 `freed` 提前变 true 会让下面「SIGTERM 被忽略时升级 SIGKILL」那段
 * **永远不执行**，可它存在的理由正是防止重启撞在旧进程上。
 * 「探测不出来」和「确认没有」不是一回事，合并它们就会把未知当成好消息。
 */
function probePortPid(port) {
  return new Promise((ok) => {
    let child;
    try {
      child = process.platform === 'win32'
        ? spawn(systemExe('netstat'), NETSTAT_ARGS, ASYNC_OPTS)
        : spawn('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], ASYNC_OPTS);
    } catch {
      ok(undefined); // 探测命令都起不来：未知，不是「已释放」
      return;
    }
    let out = '';
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      ok(value);
    };
    // 探测命令本身卡住时必须能放弃：否则"停桥"会挂在一个永远不返回的 netstat 上
    const killer = setTimeout(() => { try { child.kill(); } catch { /* 已经退了 */ } finish(undefined); }, 5000);
    // 显式 utf8 流解码：按块 Buffer.toString() 会把跨块的多字节字符切坏
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (c) => {
      out += c;
      // 输出量兜底：真出问题时别把整个 stdout 攒进内存
      if (out.length > 4 * 1024 * 1024) { try { child.kill(); } catch { /* 同上 */ } finish(undefined); }
    });
    child.on('error', () => finish(undefined));
    child.on('close', (code) => {
      if (process.platform === 'win32') {
        // netstat 自身失败（非 0 退出）时输出不可信：是「探测不出来」而不是「没有监听者」
        if (code !== 0) { finish(undefined); return; }
        finish(parsePortPid(out, port));
        return;
      }
      // lsof：退出码 1 = 没有匹配（确认无监听者）；其它非 0 是探测失败
      if (code !== 0 && code !== 1) { finish(undefined); return; }
      const pid = Number(out.split('\n').map((s) => s.trim()).filter(Boolean)[0]);
      // 命令正常退出、输出解析不出 PID → 这是「确认没有监听者」，返回 null
      finish(Number.isInteger(pid) && pid > 0 ? pid : null);
    });
  });
}

/**
 * 按端口找监听进程，跨平台（同步版）。
 *
 * 不要用 execSync：它经 cmd.exe 执行且默认给 stdin 开管道，在 Windows 上必定
 * 抛 EBUSY。spawnSync + stdio:['ignore',...] 直连 exe 才是可靠路径。
 *
 * Windows 用 `netstat`，macOS / Linux 用 `lsof`（缺 lsof 时退回 `ss`）。
 */
function findPortPid(port) {
  if (process.platform === 'win32') {
    const r = spawnSync(systemExe('netstat'), NETSTAT_ARGS, SYNC_OPTS);
    if (r.error || !r.stdout) return null;
    return parsePortPid(r.stdout, port);
  }

  const lsof = spawnSync('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t'], SYNC_OPTS);
  if (!lsof.error && lsof.stdout) {
    const pid = Number(lsof.stdout.split('\n').map((s) => s.trim()).filter(Boolean)[0]);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }

  const ss = spawnSync('ss', ['-lptnH', `sport = :${port}`], SYNC_OPTS);
  if (!ss.error && ss.stdout) {
    const hit = /pid=(\d+)/.exec(ss.stdout);
    if (hit) return Number(hit[1]);
  }
  return null;
}

// ── 桥进程管理 ──────────────────────────────────────────────────────────

/**
 * 读取日志文件从 offset（字节）之后新增的内容。
 *
 * 子进程的 stdout/stderr 直接写进 bridge.log（日志面板读的就是它），因此进程
 * 启动失败（如 EADDRINUSE）时，原因就在这个偏移量之后的新增段落里——不需要
 * 额外挂一根管道，也避免了父进程退出后管道断裂反过来影响桥。
 */
function readLogSince(offset) {
  try {
    const buf = readFileSync(config.paths.bridgeLog);
    return buf.slice(Math.min(offset, buf.length)).toString('utf8').trim().slice(-400);
  } catch {
    return '';
  }
}

function startBridge(opts = {}) {
  /*
   * 只有"显式钉住的快照"才作为 WORKBUDDY_AUTH_FILE 传给桥：面板选中的 .state.json
   * authFile 或调用方明确传入的 opts.authFile。没钉住时让桥自己动态解析默认登录文件
   * （否则启动时若共享目录为空，会把旧目录副本钉死，桌面端重新登录后也切不回，issue #44）。
   */
  const pinnedAuth = String(opts.authFile || readState().authFile || '').trim();
  const authFile = opts.authFile || effectiveAuthFile();
  const script = config.paths.bridgeScript;
  if (!existsSync(script)) return { started: false, error: `找不到桥脚本：${script}` };
  if (!existsSync(authFile)) return { started: false, error: `登录文件不存在：${authFile}` };

  /*
   * 钉住的是账号快照时，同时把「跟随桌面活动登录文件」告诉桥：用户在客户端
   * 换号（或改用另一个客户端）后桥会自动跟随。传 `auto` 而不是固定路径，
   * 让桥在每次检查时按当前活动文件（国内版/国际版）重新判断。
   * `followUid` 是钉住那一刻桌面文件里的账号；没有它（旧状态）由桥按
   * "快照账号 ≠ 桌面账号"迁移一次。
   */
  const desktopAuth = config.workbuddy.authFile;
  const statePinned = Boolean(String(readState().authFile || '').trim());
  const followAuthFile = opts.followAuthFile
    || ((statePinned && normalizePath(authFile) !== normalizePath(desktopAuth)) ? 'auto' : '');
  const followUid = opts.followUid !== undefined
    ? String(opts.followUid || '')
    : String(readState().authFileDesktopUid || '');

  /*
   * 滚动结果必须能被看见：`rotateLogIfNeeded` 现在会返回 `{rotated, to, error}`。
   * 早先它把失败吞在 catch 里，而失败的样子是「日志继续无限增长」——
   * 一年后才会有人发现。这里把失败写进控制台日志，成功则不动声色（常规路径）。
   */
  const rotation = rotateLogIfNeeded(config.paths.bridgeLog);
  if (rotation.error) {
    console.warn(`桥日志滚动失败（${config.paths.bridgeLog}）：${rotation.error}`);
  }
  const logPath = config.paths.bridgeLog;
  const logOffset = existsSync(logPath) ? statSync(logPath).size : 0;
  const logFd = openSync(logPath, 'a');
  const poolCfg = effectivePoolConfig();
  /*
   * 多桥模式下桥1 也启用 `BRIDGE_SCOPED_ACCOUNTS`：
   * 桥1 的凭据已隔离到 bridge-1/credentials，若仍按默认单桥语义扫整个桌面登录
   * 目录，用户在「账号管理」退出的国际版（已迁到桥2）会借桌面残留的
   * `workbuddy-desktop-ai.info` 重新出现在签到/账号列表里。单桥模式保持上游默认。
   */
  const multiBridgeMode = readBridgeRegistry({ persist: false }).instances.length > 1;
  const nodeExe = resolveStableNode();
  const baseEnv = bridgeEnv({
    authFile: pinnedAuth,
    credentialDir: primaryCredentialDir({ multiBridgeMode, pinnedAuth }),
    scopedAccounts: multiBridgeMode,
    autoCheckin: readCheckinState().auto,
    followAuthFile,
    followUid,
    poolMode: poolCfg.mode,
    poolExcludedUids: poolCfg.excludedUids,
    poolStrategy: poolCfg.strategy,
    poolRules: poolCfg.rules,
  });
  const child = spawn(nodeExe, [script], {
    cwd: config.paths.root,
    // 自动签到的开关随启动注入一次 —— 桥侧读 env，改了要重启桥才生效
    env: buildSpawnNodeEnv(nodeExe, baseEnv),
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  child.unref();
  // 子进程已继承自己的副本，父进程再留着就是纯泄漏（每次启停掉一个 fd）
  closeSync(logFd);

  // 记录退出事件与 stderr 摘要：调用方据此判断「新进程是不是真的起来了」
  const info = { started: true, pid: child.pid, logPath, authFile, exited: false, spawnError: null };
  child.on('error', (err) => {
    info.exited = true;
    info.spawnError = `进程启动失败：${err.message}`;
  });
  child.on('exit', (code, signal) => {
    info.exited = true;
    const tail = readLogSince(logOffset);
    info.spawnError = tail || `进程已退出（code ${code}${signal ? ` · ${signal}` : ''}）`;
  });
  return info;
}

/**
 * 端口上那个监听进程，**是不是我们的桥**？
 *
 * 为什么必须问这一句：`stopBridge` 拿到的 pid 来自 `netstat`/`lsof` 的
 * 「谁在监听这个端口」——那可以是**任何**进程。8790 被用户自己另起的服务
 * （另一个 node、某个开发服务器、别的工具）占着是常见情况，此时
 * "停止桥服务"会变成"强杀别人的进程"，且没有任何确认。
 *
 * 判据与 dsh 插件的 `BridgeSupervisor.probe()` 保持一致（`health.ok === true`
 * 且 `pid` 是数字）：两边对"这是不是桥"必须给出同一个答案，否则会出现
 * 「插件说 foreign、控制台照杀」这种自相矛盾的行为。
 *
 * 三态返回（与 probePortPid 同一套语义）：
 *   true      —— 确认是桥
 *   false     —— 确认不是（有响应但不是桥的形状 / 明确 401、403 等）
 *   undefined —— 探测不出来（超时 / 连不上 / 网络错），**不能当作"是"**
 *
 * 连不上返回 undefined 而不是 false，是因为"探测失败"与"确认不是桥"
 * 的处置完全不同：前者不该贸然 kill，也不该断言"不是桥"误导用户。
 */
async function isOurBridge(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: { Authorization: `Bearer ${config.bridge.token}` },
      signal: AbortSignal.timeout(3000),
    });
    /*
     * 401：可能是"我们的桥但令牌不一致"，也可能是**别人的**带鉴权服务。
     *
     * 原先这里直接 `return true`（"是我们的桥，可以停"）。实测后果很严重：
     * 用户自己的 dev server / API mock / 代理占着 8790 并回 401 时，点一下
     * 「停止桥服务」就会 `taskkill /F` 掉那个**完全无关的进程** ——
     * 这是本文件里唯一会主动破坏用户环境的行为，而它藏在一个标注为"安全"的
     * 守卫里（`.tmp-audit/p3-401-kill.mjs` 实测：无关服务被杀死、exitCode=1）。
     *
     * 401 本身**不含任何身份信息**，所以必须再要一份**正向证据**才敢认领：
     *   ① 桥的错误体有固定形状（`unauthorizedBody()`：`{ok:false, error, hint}`，
     *      且 error 里带 `workbuddy-bridge` 字样 / 提到本地令牌）；
     *   ② 或者它至少回了一个**能认出来源**的响应头。
     * 拿不到证据就判 `false`（确认不是），把决定权交回用户 —— 误判"不是桥"的
     * 代价只是"停不掉，请手动关"，误判"是桥"的代价是杀掉别人的进程。
     */
    if (res.status === 401 || res.status === 403) {
      const text = await res.text().catch(() => '');
      if (looksLikeOurBridgeBody(text)) return true;
      return false;
    }
    if (!res.ok) return false;
    const body = await res.json().catch(() => null);
    // 注意：必须显式 `=== true` 再转布尔。写成 `return body && body.ok === true && ...`
    // 会在 body 为 null 时返回 **null**（`&&` 返回操作数本身），而调用方的
    // `owner === false` 判定不成立 → 直接掉进 killPid，等于校验失效。
    return body !== null && body.ok === true && typeof body.pid === 'number';
  } catch {
    return undefined;
  }
}

/**
 * 401/403 的响应体是否**确实来自 workbuddy-bridge**。
 *
 * 桥自己的 401 是 `unauthorizedBody()` 造的，形状固定：
 * `{ error: { message, type: 'invalid_api_key', code: 'invalid_api_key' } }`，
 * 其中 message 以 `workbuddy-bridge: bad or missing token` 开头、并提到
 * `WORKBUDDY_LOCAL_TOKEN` / `.bridge-token`。
 *
 * 这里只认**能唯一指向本项目**的字符串，不认"任意带 error 的 JSON"——
 * 那等于没校验（别人的 401 也长这样）。
 */
function looksLikeOurBridgeBody(text) {
  const s = String(text || '');
  if (!s) return false;
  let parsed = null;
  try { parsed = JSON.parse(s); } catch { return false; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;
  const err = parsed.error;
  const hay = [
    typeof err === 'string' ? err : (err && typeof err === 'object' ? `${err.message || ''} ${err.code || ''}` : ''),
    parsed.hint, parsed.message,
  ].join(' ');
  return /workbuddy[- ]bridge|WORKBUDDY_LOCAL_TOKEN|\.bridge-token|本地回环令牌|本地令牌/i.test(hay);
}

async function stopBridge(port = config.bridge.port) {
  const pid = findPortPid(port);
  if (!pid) return { stopped: false, error: `端口 ${port} 上没有监听进程` };

  /*
   * 归属校验：**杀之前先确认这是我们的桥**。
   *
   * 早先这里直接 `killPid(pid)` —— 那个 pid 只是"谁在监听 8790"，
   * 完全可能是用户的其它服务。实测（本机起一个无关 HTTP 服务占住端口）：
   * 控制台会把它当成桥并 `taskkill /F` 杀掉，用户毫无察觉。
   * 插件侧一直有这道校验（`probe()` 的 foreign 判定），控制台漏了。
   */
  const owner = await isOurBridge(port);
  /*
   * 只放行「确认是桥」这一种情况。
   *
   * 早先写的是 `if (owner === false) reject; if (owner === undefined) reject;`
   * —— 两个否定条件都过完才 kill。那依赖 isOurBridge **严格**只返回三态值；
   * 它一旦因为任何写法原因返回了别的假值（null / 0 / ''），两个分支都不进，
   * 直接掉进 killPid —— 校验静默失效。正向放行是这类"守卫"唯一稳妥的写法。
   */
  if (owner !== true) {
    const why = owner === false
      ? `端口 ${port} 上的进程（PID ${pid}）不是 workbuddy-bridge，已拒绝结束它。`
        + '如果桥本应在这里，请检查它是否已经退出、或改 WORKBUDDY_PORT；'
        + '若该端口被你自己的其它程序占用，请自行处理。'
      : `无法确认端口 ${port} 上的进程（PID ${pid}）是不是 workbuddy-bridge`
        + '（/health 探测超时或连不上），为避免误杀无关进程，已放弃结束它。'
        + '请稍后重试，或手动确认该进程后再处理。';
    return { stopped: false, pid, error: why };
  }

  return killPid(pid);
}

/**
 * 真正结束一个进程，跨平台。
 * Windows 必须 taskkill /F（process.kill 对非本进程树的老进程不一定可靠），
 * POSIX 走 SIGTERM（SIGKILL 的升级逻辑在 stopBridgeAndWait 里）。
 */
function killPid(pid) {
  if (process.platform === 'win32') {
    const r = spawnSync(systemExe('taskkill'), ['/F', '/PID', String(pid)], SYNC_OPTS);
    if (r.status !== 0) {
      return { stopped: false, error: (r.stderr || r.stdout || 'taskkill 失败').trim() };
    }
    return { stopped: true, pid };
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch (err) {
    return { stopped: false, error: err.message };
  }
  return { stopped: true, pid };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 模型体检结果（跨刷新保留） ──────────────────────────────────────────
//
// 「测试可用性」要串行打几十个请求，刷新一次就全丢太浪费。结果存进 .state.json
// 的 probe 字段，页面重开还在，并显示体检时间。
//
// 这里的清洗是必要的：状态文件是**程序可写**的，POST 进来的内容不能原样落盘。

const PROBE_MAX_ENTRIES = 300;
const PROBE_MAX_ERROR = 200;
const PROBE_SCOPES = new Set(['checked', 'registered', 'all']);

/** 归一化单条体检结果；非法则返回 null。 */
function cleanProbeEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.ok !== 'boolean') return null;
  const entry = {
    ok: raw.ok,
    ms: Number.isFinite(Number(raw.ms)) ? Math.max(0, Math.round(Number(raw.ms))) : 0,
    at: Number.isFinite(Number(raw.at)) ? Number(raw.at) : Date.now(),
  };
  if (Number.isFinite(Number(raw.credit)) && raw.credit !== null && raw.credit !== '' && raw.credit !== undefined) {
    entry.credit = Number(raw.credit);
  }
  /*
   * `inputTokens` / `promptTokens`：页面每条结果都带、刷新后在可用性标签上显示
   * 「· 20k」；旧白名单只留 ok/ms/at/credit/error —— 存进去就被丢，刷新即消失。
   */
  for (const key of ['inputTokens', 'promptTokens']) {
    if (Number.isFinite(Number(raw[key])) && raw[key] !== null && raw[key] !== '' && raw[key] !== undefined) {
      entry[key] = Math.max(0, Math.round(Number(raw[key])));
    }
  }
  if (typeof raw.error === 'string' && raw.error) entry.error = raw.error.slice(0, PROBE_MAX_ERROR);
  return entry;
}

/**
 * 归一化「本轮体检范围」。非法一律返回 null（不落盘）——
 * 这个值会直接显示成「本轮 K 个」，宁可不说，也不能说错。
 *
 * `count` 必须是非负整数且不超过**本次提交的结果条数**：它描述的是
 * 「这一轮实际发起了几次探测」，不可能多于本轮提交上来的结果条数。
 */
function cleanLastRun(raw, incomingCount) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!PROBE_SCOPES.has(raw.scope)) return null;
  const count = Number(raw.count);
  if (!Number.isInteger(count) || count < 0 || count > incomingCount) return null;
  return { scope: raw.scope, count };
}

function readProbeResults() {
  const s = readState();
  const stored = s.probe;
  if (!stored || typeof stored !== 'object') return { updatedAt: null, results: {}, lastRun: null };
  const results = {};
  for (const [id, raw] of Object.entries(stored.results || {})) {
    const entry = cleanProbeEntry(raw);
    if (entry) results[id] = entry;
  }
  const lr = stored.lastRun;
  const lastRun = lr && typeof lr === 'object' && PROBE_SCOPES.has(lr.scope) && Number.isInteger(lr.count)
    ? { scope: lr.scope, count: lr.count }
    : null;
  return { updatedAt: Number(stored.updatedAt) || null, results, lastRun };
}

/**
 * 写入体检结果 —— **合并**语义，不是整体替换。
 *
 * 体检结论按模型各自成立：本轮没测到的模型必须保留历史条目（连同它自己的
 * `at`），否则「测两个就取消」会把其余模型的历史结论整片抹成「未测」。
 * 想彻底清除请走 {@link clearProbeResults}（DELETE /api/probe-results）。
 */
function writeProbeResults(payload) {
  const incoming = payload && typeof payload === 'object' ? payload.results : null;
  if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
    throw new Error('缺少 results 对象');
  }

  // 本轮范围随本批结果一起提交；非法就整条丢弃（不落盘），页面回退成不显示 K 段。
  // 注意是「整条」：不写入任何一半合法的 lastRun，避免页面上出现半个数字。
  const lastRun = cleanLastRun(payload.lastRun, Object.keys(incoming).length);

  const merged = { ...readProbeResults().results };
  let written = 0;
  for (const [id, raw] of Object.entries(incoming)) {
    const entry = cleanProbeEntry(raw);
    if (!entry) continue;
    merged[String(id).slice(0, 120)] = entry;
    written += 1;
  }

  // 超出上限时丢最旧的（按各自体检时间）
  const entries = Object.entries(merged);
  if (entries.length > PROBE_MAX_ENTRIES) {
    entries.sort((a, b) => (Number(b[1].at) || 0) - (Number(a[1].at) || 0));
    for (const [id] of entries.slice(PROBE_MAX_ENTRIES)) delete merged[id];
  }

  const updatedAt = Date.now();
  // writeState 是**合并写**，probe 整个对象被替换：本轮没带 lastRun 时，
  // 上一轮的 K 会自然消失——宁可不说，也不显示过期的「本轮 K 个」。
  const probe = { updatedAt, results: merged };
  if (lastRun) probe.lastRun = lastRun;
  writeState({ probe });
  return { saved: true, count: written, total: Object.keys(merged).length, updatedAt, lastRun };
}

function clearProbeResults() {
  // writeState 是**合并写**：传一个删掉 probe 的副本没用（load() 里的 probe 会
  // 被合回来）。传 null 才会被它剔除。
  writeState({ probe: null });
  return { cleared: true };
}

/** 按模型上下文 / 输出预算快照；文件缺失或损坏时当作没有自定义，不让接口 500。 */
function safeModelBudgetSnapshot() {
  try {
    return modelBudgetSnapshot(readSharedModelPrefs());
  } catch {
    return { contextWindowByModel: {}, paramsByModel: {} };
  }
}

// ── 每日自动签到（R11.1 / R11.3）───────────────────────────────────────
//
// 控制台侧覆盖「开着控制台但没人调模型」的情况：启动时 + 每小时检查一次。
// 桥侧另有触发（有人调模型时补签），两条路径共用同一接口与幂等语义。
//
// 开关是**程序可写的运行时偏好**，与 authFile 同类，存在 .state.json。

// 'auto' = 桥侧自动（定时器或顺带补签）；'manual' = 面板上点的手动签到。
// 旧版本写过 'startup' / 'hourly'，读取时仍要能认（历史 .state.json），但不新写。
const CHECKIN_SOURCES = new Set(['auto', 'startup', 'hourly', 'manual']);

/** 归一化签到运行时状态；非法值一律回落默认，绝不原样落盘。 */
function readCheckinState() {
  const c = readState().checkin;
  const o = (c && typeof c === 'object' && !Array.isArray(c)) ? c : {};
  return {
    auto: typeof o.auto === 'boolean' ? o.auto : true, // 默认**开**
    lastAt: Number.isFinite(Number(o.lastAt)) && Number(o.lastAt) > 0 ? Number(o.lastAt) : null,
    lastResult: typeof o.lastResult === 'string' ? o.lastResult.slice(0, 40) : null,
    lastError: typeof o.lastError === 'string' ? o.lastError.slice(0, 200) : null,
    lastSource: CHECKIN_SOURCES.has(o.lastSource) ? o.lastSource : null,
  };
}

function writeCheckinState(patch) {
  // writeState 是合并写，checkin 整个对象被替换 —— 这里显式给出完整字段
  const next = { ...readCheckinState(), ...patch };
  writeState({ checkin: next });
  return next;
}

/**
 * 把桥上报的自动签到结果合并进控制台的状态视图。
 *
 * ## 为什么控制台不再自己定时签到
 *
 * 原先控制台有一条 hourly tick：先 GET 签到状态、再决定要不要 POST。
 * 但**每日签到已经由桥独占**（桥才是常驻的那一方），那条 tick 完全重复 ——
 * 而且它每轮都要打一次上游 GET，**一天 24 次纯浪费**，签完之后也照打不误。
 *
 * 现在只剩两条触发路径，都是「直接签、不预检」：
 *   ① 桥自己的定时器（常驻，覆盖「不开控制台也不调模型」）
 *   ② 有人调模型时顺带补签
 * 两者的 POST 都是幂等的：上游「已签到」按成功处理，重复调用不会出问题。
 * 而且各自都有「当天签成功就不再试」的闸门，签完就停。
 *
 * ## 但面板仍要显示「上次尝试 · 自动（HH:MM）」
 *
 * 这份数据原先只有控制台那条 tick 在写。现在改从桥的 `/health.autoCheckin`
 * （`{at, result, credit}`）投影出来 —— 桥本来就在上报，不必再问一次。
 *
 * 取**较新的那个**：用户手动签过之后，`.state.json` 里的 'manual' 记录比桥的更近，
 * 这时不该被桥的旧记录盖掉。
 */
function checkinViewWithBridge(bridgeAuto) {
  const local = readCheckinState();
  const at = bridgeAuto && bridgeAuto.at ? Date.parse(bridgeAuto.at) : NaN;
  if (!Number.isFinite(at) || (local.lastAt && local.lastAt >= at)) return local;
  return {
    ...local,
    lastAt: at,
    lastResult: typeof bridgeAuto.result === 'string' ? bridgeAuto.result.slice(0, 40) : local.lastResult,
    lastError: typeof bridgeAuto.error === 'string' ? bridgeAuto.error.slice(0, 200) : null,
    // 'auto' = 桥的定时器/顺带补签；'manual' 由 /api/checkin 的 POST 分支写入
    lastSource: 'auto',
  };
}

/**
 * 桥健康响应是否符合"我们期望的登录文件"。
 *
 * 钉住快照 + 自动跟随时，桥可能已经跟随桌面端登录文件：`authFile` 是当前
 * 生效文件，`authFilePinned` 才是启动时钉住的那个。两者任一匹配都算——
 * 否则控制台会误判"端口被另一个账号的桥占用"。
 */
function authFileMatches(healthBody, expected) {
  const want = normalizePath(expected);
  return normalizePath(healthBody?.authFile) === want || normalizePath(healthBody?.authFilePinned) === want;
}

/* ── 用量上限（跨账号）─────────────────────────────────────────────────
 *
 * ## 为什么控制台也要有这张表
 *
 * 这份数据原先只有 dsh 面板有（插件侧 `readLimits`），控制台只把
 * `health.rateLimit` 用于「自动切号」——界面上一个字都看不到。后果是：
 * 请求开始整片变红时，用户不知道是**这个模型满了**、**这个号被风控**、还是
 * **积分耗尽**，而这三件的处置方式完全不同（换模型 / 换号 / 充钱）。
 *
 * ## 为什么必须与插件共用一份实现
 *
 * 两个前端、一个后端。分类规则（`quotaModels` 逐条 vs `quota` 单条、
 * `creditsEmpty` 的兼容判定）、历史合并（空 `resetAt` 不能覆盖已知值）、
 * 恢复时间三层兜底、过期清理 —— 任何一处各写一遍迟早会漂移，用户就会看到
 * 控制台说「额度已用尽」而面板说「没有账号触顶」。所以规则全在
 * `lib/limits.mjs`，这里只负责把桥数据喂给它、把路径告诉它。
 *
 * ## 为什么必须落盘
 *
 * 桥的 `rateLimit` 是**进程内**表：切号之后上一个账号的记录立刻查不到。
 * 而用户要的是"不管我现在是什么账号，都能看到别的号是不是用完了"。
 * 单桥时落盘文件与插件**同一个**：`<数据目录>/limit-history.json`。
 *
 * 多桥时**按实例分桶**：桥2+ 写各自 `dataDir/limit-history.json`（与它们的
 * `rate-state.json` / `usage.jsonl` 同源），桥1 仍写全局文件（与 dsh 插件同源）。
 * 否则桥2 国际版触顶的条目会串进桥1 国内版的「用量上限」卡片 —— 实测
 * `cc8232a0 / deepseek-v4.1-flash` 就是这么漏到桥1 的。
 */
const LIMIT_HISTORY_FILE = join(config.paths.data, 'limit-history.json');

/**
 * 当前请求所属桥的用量上限历史文件。
 * 用请求级 `bridgeScope`（`x-wb-bridge-id` / 注册表 activeId）解析，并发请求互不串桶。
 */
function limitHistoryFileForScope() {
  const scope = bridgeScope.getStore();
  if (scope && Number.isInteger(scope.id) && scope.id !== 1) {
    try {
      const reg = readBridgeRegistry({ persist: false });
      const inst = reg.instances.find((x) => Number(x.id) === Number(scope.id));
      if (inst?.dataDir) return join(inst.dataDir, 'limit-history.json');
    } catch { /* 注册表读不到：退回全局文件 */ }
    if (scope.port && scope.port !== Number(realBridgeConfig.port)) {
      return join(String(config.paths.data || ''), 'bridges', `bridge-${scope.port}`, 'limit-history.json');
    }
  }
  return LIMIT_HISTORY_FILE;
}

/**
 * 幂等迁移：把旧版共用全局 `limit-history.json` 里属于桥2+ 的条目
 * **搬到该实例自己的历史文件**（不是删除、不是隐藏），随后只留桥1 的账号记录。
 * 按当前桥2+ 的 UID 集合签名去重：新增/重绑额外桥后会自动再迁一次；
 * 绝不迁走桥1 当前正在服务的 `currentPrimaryUid`，也不拿旧条目覆盖目标桥的新条目。
 */
let migratedLimitHistorySig = '';
function entryFreshnessMs(entry) {
  const rec = Date.parse(String(entry?.recordedAt || entry?.updatedAt || '')) || 0;
  const rst = Date.parse(String(entry?.resetAt || '')) || 0;
  return Math.max(rec, rst);
}
function migrateGlobalLimitHistory(currentPrimaryUid = '') {
  try {
    if (!existsSync(LIMIT_HISTORY_FILE)) return;
    const reg = readBridgeRegistry({ persist: false });
    const owners = collectExtraBridgeUids(reg);
    if (currentPrimaryUid) owners.delete(String(currentPrimaryUid));
    if (!owners.size) return;
    const sig = [...owners.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([u, d]) => `${u}=${d}`).join('|');
    if (sig === migratedLimitHistorySig) return;
    migratedLimitHistorySig = sig;
    const nowMs = Date.now();
    const map = readLimitHistoryFile(LIMIT_HISTORY_FILE, nowMs);
    if (!map.size) return;
    const dirtyTargets = new Map(); // targetFile → Map
    let moved = false;
    for (const [key, it] of [...map]) {
      const dir = owners.get(String(it?.uid || ''));
      if (!dir) continue;
      const target = join(dir, 'limit-history.json');
      let targetMap = dirtyTargets.get(target);
      if (!targetMap) {
        targetMap = readLimitHistoryFile(target, nowMs);
        dirtyTargets.set(target, targetMap);
      }
      const existing = targetMap.get(key);
      if (!existing || entryFreshnessMs(it) >= entryFreshnessMs(existing)) {
        targetMap.set(key, it);
      }
      map.delete(key);
      moved = true;
    }
    if (moved) {
      for (const [target, targetMap] of dirtyTargets) {
        writeLimitHistoryFile(target, targetMap);
      }
      writeLimitHistoryFile(LIMIT_HISTORY_FILE, map);
    }
  } catch { /* 迁移失败不阻断页面 */ }
}

/**
 * 进程内缓存：15 秒内复用上一次的结论，**按历史文件分桶**。
 *
 * 面板与控制台都按 15 秒轮询这张表，而每次计算要读一次落盘文件 + 可能读一次
 * 失败账本（`/v1/requests`）。桥的 `rateLimit` 本身是内存表、读它不打上游，
 * 但落盘文件每次重读纯属浪费。TTL 与轮询间隔同级，不会让用户看到陈旧结论
 * （`?refresh=1` 可强制绕过）。以历史文件为 key，切桥（activeId 变化）时
 * 不会把上一座桥的结论端给另一座桥。
 */
const limitsCache = new Map(); // historyFile → { at, body }
const LIMITS_TTL_MS = 15_000;

async function limitsSnapshot({ force = false } = {}) {
  const historyFile = limitHistoryFileForScope();
  const cached = limitsCache.get(historyFile);
  if (!force && cached && Date.now() - cached.at < LIMITS_TTL_MS) return cached.body;
  const at = new Date().toISOString();
  const nowMs = Date.now();

  const health = await bridgeHealth(4000);
  if (!health.running) {
    /* 桥没跑：如实说"读不到"，不要伪造"没有上限" */
    const body = {
      ok: false, limiting: [], accounts: [], at, error: '本地桥未运行，读不到用量上限',
    };
    limitsCache.set(historyFile, { at: Date.now(), body });
    return body;
  }
  const uid = String(health.body?.auth?.userId || health.body?.auth?.uid || '');
  const rateLimit = health.body?.rateLimit && typeof health.body.rateLimit === 'object' ? health.body.rateLimit : {};

  /* ① 收集：四条分类规则在共享模块里 */
  const { items, expiredCount: expiredNow } = collectLimitItems(rateLimit, uid, nowMs);

  /* 账号昵称：复用控制台自己的账号列表（已合并快照、已带别名） */
  let accounts = [];
  try {
    const listed = await listAccounts();
    accounts = (Array.isArray(listed?.accounts) ? listed.accounts : [])
      .filter((a) => a && !a.hidden)
      .map((a) => ({
        uid: String(a.userId || ''),
        account: String(a.account || ''),
        label: String(a.alias || a.nickname || a.account || a.name || '').replace(/\.info$/i, ''),
        current: Boolean(a.active),
        usable: a.usable !== false,
      }));
  } catch { /* 账号清单读不到：只影响昵称显示 */ }
  const labelOf = (id) => {
    if (!id) return '';
    const hit = accounts.find((a) => a.uid === id || (a.account && a.account === id));
    return hit ? hit.label : String(id).slice(0, 8);
  };

  /* ② 读盘 + 合并（读-改-写：两个进程都会写这份文件） */
  if (historyFile === LIMIT_HISTORY_FILE) migrateGlobalLimitHistory(uid);
  const history = readLimitHistoryFile(historyFile, nowMs);
  const merged = mergeLimitHistory(history, items, { at, nowMs, labelOf });
  let dirty = merged.changed || expiredNow > 0;

  const listedHistory = listLimitHistory(history, { uid, labelOf, nowMs });
  const limiting = listedHistory.limiting;

  /* ③ 恢复时间兜底：health 文案 → 失败账本原文，只补空着的 */
  if (limiting.some((it) => !it.resetAt)) {
    let ledger = [];
    try {
      const recent = await bridgeRequests(50);
      ledger = Array.isArray(recent?.requests) ? recent.requests : [];
    } catch { /* 账本读不到：保持"未给恢复时间"，不编造 */ }
    const filled = backfillResetTimes({ map: history, limiting, rateLimit, requests: ledger, nowMs });
    if (filled.changed) dirty = true;
  }

  if (dirty) writeLimitHistoryFile(historyFile, history);

  const body = {
    ok: true,
    /** 全部账号的上限（不只是当前账号） */
    limiting,
    accounts,
    at,
    /** 桥当前登录的是哪个账号 */
    account: uid,
    accountLabel: labelOf(uid),
    /** 已经过了恢复时间、被丢掉几条 —— 让"怎么突然空了"有据可查 */
    expiredCount: listedHistory.expiredCount || expiredNow,
    /** 这份列表覆盖了几个账号 */
    accountCount: listedHistory.accountCount,
  };
  limitsCache.set(historyFile, { at: Date.now(), body });
  return body;
}

/**
 * 启动桥，并等到「本次 spawn 的那个进程」真正在服务为止。
 *
 * 不能再接受「端口上有个健康应答者」就算成功：端口被上一个桥占用时，新 spawn
 * 的进程会立刻以 EADDRINUSE 退出，而旧的应答者仍在——那样会把死进程的 PID
 * 报成「已启动」。这里只认 PID 相符；不符时如实返回 reused + spawnError。
 */
async function startBridgeAndWait(opts = {}) {
  const expected = normalizePath(opts.authFile || effectiveAuthFile());

  // 已经在跑且账号一致的桥：直接复用，不做注定失败的重复启动
  const before = await bridgeHealth();
  const expectedBuild = fileBuildHash(config.paths.bridgeScript);
  if (before.running && authFileMatches(before.body, expected)) {
    /*
     * 升级只换磁盘脚本，后台的桥仍是旧进程。构建不一致时必须重启一次，
     * 否则用户升级后继续被旧逻辑服务（思考档位/换号跟随/目录判定全是旧的）。
     */
    const runningBuild = before.body?.build || '';
    if (!expectedBuild || runningBuild === expectedBuild) {
      return { started: true, reused: true, pid: before.body?.pid ?? null, health: before.body, authFile: expected };
    }
    console.log(`桥构建已变化（${runningBuild || '旧版本'} -> ${expectedBuild}），重启桥以加载新代码`);
    await stopBridgeAndWait();
  }

  const result = startBridge(opts);
  if (!result.started) return result;

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    await sleep(500);
    if (result.exited) break; // 新进程已经退出，继续等也不会就绪
    const h = await bridgeHealth(1500);
    if (h.running && Number(h.body?.pid) === Number(result.pid)) {
      return { ...result, health: h.body };
    }
  }

  // 新进程没能成为服务方。端口上若仍有别的桥在答，说清楚「在复用谁」
  const now = await bridgeHealth(1500);
  if (now.running) {
    if (authFileMatches(now.body, expected)) {
      return {
        started: true,
        reused: true,
        pid: now.body?.pid ?? null,
        health: now.body,
        authFile: expected,
        spawnError: result.spawnError || null,
      };
    }
    return {
      started: false,
      pid: result.pid,
      authFile: expected,
      spawnError: result.spawnError || null,
      error: `端口 ${config.bridge.port} 已被另一个账号的桥占用（PID ${now.body?.pid ?? '未知'}），`
        + `本次启动的进程已退出：${result.spawnError || '原因见日志'}`,
    };
  }
  return {
    started: false,
    pid: result.pid,
    authFile: expected,
    logPath: result.logPath,
    spawnError: result.spawnError || null,
    error: result.spawnError
      ? `新进程启动失败：${result.spawnError}`
      : `端口 ${config.bridge.port} 在 10 秒内没有有效响应（进程 PID ${result.pid}）`,
  };
}

/**
 * 解除账号钉住后，把还在用旧快照的桥重启到桌面端当前账号。
 *
 * 只重启「确实是按 `previousPin` 启动」的桥：插件自己拉起、跟随默认文件的
 * 桥不该被控制台顺手重启。
 */
async function applyAccountPinCorrection(pin) {
  if (!pin?.changed) return { applied: false, restarted: false, error: null };
  /*
   * 这条路径也会停/起桥 —— 必须与切号排同一队列，否则 GET /api/accounts 触发的
   * 校正会和用户手动切号交错（一个停桥、另一个起桥，端口撞车）。
   */
  return runBridgeLifecycle(async () => {
    /*
     * 钉住状态变了 = 桥可能换了账号。无论这次是否真的重启桥，积分缓存都必须
     * 作废：否则页面会把上一个账号的余额继续显示在新账号下（issue #6）。
     */
    invalidateQuotaCache();
    const health = await bridgeHealth();
    if (!health.running) return { applied: false, restarted: false, error: null };
    /*
     * 看**当前生效文件**：桥可能已经跟随桌面换号（authFile=桌面文件），
     * 此时 authFilePinned 还是旧快照但桥早就不读它了。拿 pinned 判断会误重启
     * 一个已经正确的桥；只有当前生效文件仍是旧钉住文件时才需要重启。
     */
    const running = health.body?.authFile || health.body?.authFilePinned;
    if (pin.previousPin && normalizePath(running) !== normalizePath(pin.previousPin)) {
      return { applied: false, restarted: false, error: null };
    }
    await stopBridgeAndWait();
    const started = await startBridgeAndWait();
    return { applied: true, restarted: started.started === true, error: started.error || started.warning || null };
  });
}

/**
 * 切换桌面账号：写 `.state.json` → 停桥 → 用目标文件起桥 → 校验账号。
 *
 * 面板「切换账号」、限流自动切号、插件 failover 共用这一条路径，避免多套规则漂移。
 *
 * **失败必须如实报告，并回到原状态**（issue #17 的后续审计）：
 *   1. **先写期望态再停桥**：写不进去就根本不动桥。反过来的话，桥停了、状态
 *      没落盘，重启后账号跳回去，而调用方以为切换成功了。
 *   2. 停桥失败 → 回滚 state，返回 `switched:false`。
 *   3. 新账号起不来 / 起来的账号与目标不一致 → 回滚 state，并按旧账号把桥恢复。
 *      原先无论结果如何都回 `switched:true`，面板会显示"已切换"，实际还在旧账号
 *      （甚至桥停着）。
 *   4. 原本桥就没跑：失败后保持停止（不"顺手"用旧账号起一个用户没要求的桥）。
 *
 * `deps` 仅给单测注入用（真实调用一律用默认实现）。
 */
export async function switchDesktopAccount(file, deps = {}) {
  const api = {
    listAccountFiles,
    bridgeHealth,
    stopBridgeAndWait,
    startBridgeAndWait,
    readState,
    writeState,
    writeStateStrict,
    clearProbeResults,
    invalidateQuotaCache,
    ...deps,
  };
  return runBridgeLifecycle(async () => {
    const listed = await api.listAccountFiles();
    const hit = listed.accounts.find((a) => a.name === file);
    if (!hit) throw new Error(`未知账号：${file}`);
    if (!hit.usable) throw new Error(`该账号当前不可用：${hit.error || '无法解开凭据'}`);
    /*
     * 解不开≠能用：能解密但令牌已过期的旧快照（客户端换号留下的）切过去，
     * 桥一启动就拿过期令牌打上游（refreshToken 常为空，续不了），表现是
     * "切了号却用不了/又跳回去"。这类目标必须在停旧桥之前就拒绝，并说清原因。
     */
    if (isAccountExpired(hit)) {
      throw new Error(`该账号登录已过期（${hit.name}），请先在 WorkBuddy 客户端重新登录该账号后再切换`);
    }
    const account = { name: hit.name, account: hit.account, domain: hit.domain };
    const wasRunning = (await api.bridgeHealth()).running;

    /* 回滚快照：三个键都要精确还原；原来没有的键用 null 删除。 */
    const prev = api.readState();
    const snapshot = {
      authFile: prev.authFile ?? null,
      authFileDesktopUid: prev.authFileDesktopUid ?? null,
      authFilePinnedAt: prev.authFilePinnedAt ?? null,
    };
    const rollbackState = () => {
      try { api.writeState(snapshot); } catch { /* 回滚写失败：保留旧缓存，尽力而为 */ }
    };

    try {
      api.writeStateStrict({
        authFile: hit.path,
        authFileDesktopUid: listed.desktopUid || null,
        authFilePinnedAt: new Date().toISOString(),
      });
    } catch (error) {
      return {
        switched: false,
        restarted: false,
        account,
        error: `无法写入账号选择（${error?.message || error}），桥未改动`,
      };
    }

    if (wasRunning) {
      const stopped = await api.stopBridgeAndWait();
      if (stopped.stopped !== true) {
        rollbackState();
        return {
          switched: false,
          restarted: false,
          account,
          error: `旧桥没能停下来：${stopped.warning || stopped.error || '未知原因'}`,
        };
      }
    }
    api.clearProbeResults();
    api.invalidateQuotaCache();

    const started = await api.startBridgeAndWait({ authFile: hit.path, followUid: listed.desktopUid || '' });
    /*
     * 只有**真的起来了**才去核对登录账号。启动失败时端口上可能还有旧桥在答
     * （停桥没彻底生效），拿它的 userId 去比会得到"账号不一致"，把真正的
     * 启动错误掩盖掉。
     */
    const health = started.health
      || (started.started === true ? (await api.bridgeHealth()).body : null)
      || null;
    const actualUid = health?.auth?.userId ? String(health.auth.userId) : '';
    const uidMismatch = started.started === true
      && Boolean(hit.userId && actualUid && String(hit.userId) !== actualUid);
    if (started.started !== true || uidMismatch) {
      rollbackState();
      let rollbackNote = '';
      if (wasRunning) {
        const restored = await api.startBridgeAndWait(snapshot.authFile
          ? { authFile: snapshot.authFile, followUid: snapshot.authFileDesktopUid || '' }
          : {});
        rollbackNote = restored.started === true
          ? '；已恢复原账号'
          : `；原账号也未能恢复：${restored.error || restored.warning || '未知原因'}`;
      }
      return {
        switched: false,
        restarted: false,
        rolledBack: true,
        account,
        error: `${uidMismatch
          ? `桥登录的账号与目标不一致（目标 ${hit.userId}，实际 ${actualUid}）`
          : (started.error || started.warning || '桥未能以新账号启动')}${rollbackNote}`,
      };
    }
    return {
      switched: true,
      account,
      restarted: true,
      health,
      warning: started.warning || null,
    };
  });
}

/**
 * 从账号列表挑下一个可切换账号 —— 实现见 `lib/failover.mjs`（与 dsh 插件共用，
 * 避免两份副本规则漂移）。这里重新导出是给自测用的。
 */
export { pickAccountFailoverTarget };

/**
 * 桥未运行时，凭据来源偏好只存在于 `<凭据目录>/source.json`（桥的 `/v1/auth/source`
 * 走 HTTP，停了就读不到也改不了）。单桥直接读写这个文件兜底；多桥每个实例的
 * 凭据目录不同，这里返回空串，保持原有行为，避免写错目录。
 */
function localCredentialSourceFile() {
  try {
    const reg = readBridgeRegistry({ persist: false });
    if (Array.isArray(reg?.instances) && reg.instances.length > 1) return '';
  } catch { /* 没有注册表 = 单桥 */ }
  return join(config.workbuddy.credentialDir, 'source.json');
}

function readLocalAuthSource() {
  const pinned = String(config.workbuddy.credentialSource || '').trim();
  if (pinned) return { configured: pinned, envPinned: true };
  const file = localCredentialSourceFile();
  if (!file) return { configured: 'auto', envPinned: false };
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const configured = ['auto', 'desktop', 'plugin', 'api-key'].includes(parsed?.source) ? parsed.source : 'auto';
    return {
      configured,
      envPinned: false,
      ...(typeof parsed?.desktopUid === 'string' && parsed.desktopUid ? { desktopUid: parsed.desktopUid } : {}),
    };
  } catch {
    return { configured: 'auto', envPinned: false };
  }
}

function writeLocalAuthSource(source, { desktopUid = '' } = {}) {
  const value = String(source || '').trim().toLowerCase();
  if (!['auto', 'desktop', 'plugin'].includes(value)) throw new Error('source must be one of auto, desktop, plugin');
  const pinned = String(config.workbuddy.credentialSource || '').trim();
  if (pinned) throw new Error(`credential source is pinned by WORKBUDDY_CREDENTIAL_SOURCE=${pinned}`);
  const file = localCredentialSourceFile();
  if (!file) throw new Error('多桥模式下无法直接写凭据来源偏好');
  let prev = {};
  try { prev = JSON.parse(readFileSync(file, 'utf8')) || {}; } catch { /* 首次写入 */ }
  const next = { ...prev, source: value, updatedAt: new Date().toISOString() };
  if (value === 'plugin' && desktopUid) next.desktopUid = desktopUid;
  if (value !== 'plugin') delete next.desktopUid;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, file);
  return { ok: true, configured: value, envPinned: false };
}

/**
 * 统一账号切换：支持「插件 OAuth 免重启热切」与「桌面快照重启切换」。
 *
 * 规则：
 *   - 目标是 `plugin:<uid>`，或目标桌面账号对应的 `uid` 拥有未过期的独立插件 OAuth 凭据
 *     （且调用方未指定 `forceDesktop:true`、桥在运行且未被 env 锁在 desktop）：
 *     直接调桥的 `/v1/auth/active` + `/v1/auth/source(plugin)` **免重启热切**（不中断在途请求）；
 *   - 否则走既有 `switchDesktopAccount(file)`，并在需要时同步来源偏好。
 */
export async function switchAccount(file, { forceDesktop = false } = {}, deps = {}) {
  const api = {
    listAccountFiles,
    bridgeHealth,
    bridgeAuthCredentials,
    bridgeAuthSource,
    bridgeAuthActive,
    bridgeSetAuthSource,
    clearProbeResults,
    invalidateQuotaCache,
    switchDesktopAccount,
    readLocalAuthSource,
    writeLocalAuthSource,
    ...deps,
  };
  const target = String(file || '').trim();
  if (!target) throw new Error('缺少 file');

  const isPluginTarget = target.startsWith('plugin:');
  let hotUid = isPluginTarget ? target.slice('plugin:'.length).trim() : '';
  let desktopHit = null;
  if (!isPluginTarget) {
    const listed = await api.listAccountFiles();
    desktopHit = listed.accounts.find((a) => a.name === target) || null;
  }

  // 检查是否可以走免重启插件热切
  if (!forceDesktop && (isPluginTarget || desktopHit?.userId)) {
    const health = await api.bridgeHealth(1500).catch(() => null);
    if (health?.running === true) {
      const [credsRes, srcRes] = await Promise.all([
        api.bridgeAuthCredentials().catch(() => null),
        api.bridgeAuthSource().catch(() => null),
      ]);
      const envPinnedNonPlugin = srcRes?.envPinned === true && srcRes?.configured !== 'plugin';
      const envLockedDesktop = envPinnedNonPlugin && srcRes?.configured === 'desktop';
      const creds = Array.isArray(credsRes?.credentials) ? credsRes.credentials : [];
      const wantUid = hotUid || String(desktopHit?.userId || '').trim();
      const hitCred = wantUid ? creds.find((c) => String(c?.uid || '') === wantUid) : null;
      const expMs = hitCred?.expiresAt ? Date.parse(String(hitCred.expiresAt)) : 0;
      const credExpired = Number.isFinite(expMs) && expMs > 0 && expMs <= Date.now();

      if (isPluginTarget) {
        if (!hitCred) throw new Error(`未知插件账号：${wantUid || target}`);
        if (credExpired) throw new Error(`该插件账号凭据已过期（${hitCred.nickname || wantUid}），请重新通过浏览器授权`);
        if (envLockedDesktop) throw new Error('当前凭据来源被环境变量锁定为 desktop，无法切换到纯插件账号');
        if (envPinnedNonPlugin) throw new Error(`当前凭据来源被环境变量锁定为 ${srcRes?.configured || '其他来源'}，无法切换到插件账号`);
      }

      if (hitCred && !credExpired && !envPinnedNonPlugin) {
        return runBridgeLifecycle(async () => {
          const alreadyPlugin = srcRes?.configured === 'plugin';
          const prevActiveUid = String(credsRes?.activeUid || '');
          const act = await api.bridgeAuthActive(wantUid);
          if (act?.ok === false) {
            return { switched: false, restarted: false, error: act.error || '切换插件 active 失败' };
          }
          /*
           * 来源已经是 plugin（包括被环境变量锁在 plugin）时不再重复写来源：
           * 桥的 setSourcePreference 对任何 env 锁定都会拒绝，连"写成原值"也报错；
           * 之前会导致 active 已切成功却返回失败。
           */
          if (!alreadyPlugin) {
            const src = await api.bridgeSetAuthSource('plugin');
            if (src?.ok === false) {
              if (prevActiveUid && prevActiveUid !== wantUid) {
                await api.bridgeAuthActive(prevActiveUid).catch(() => {});
              }
              return { switched: false, restarted: false, error: src.error || '切换凭据来源到 plugin 失败' };
            }
          }
          api.clearProbeResults();
          api.invalidateQuotaCache();
          const nextHealth = (await api.bridgeHealth(2000).catch(() => null))?.body || null;
          const domain = hitCred.domain || (hitCred.region === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn');
          return {
            switched: true,
            hotSwitched: true,
            restarted: false,
            source: 'plugin',
            account: {
              name: isPluginTarget ? target : (desktopHit?.name || target),
              uid: wantUid,
              account: desktopHit?.account || wantUid,
              domain,
            },
            health: nextHealth,
            warning: null,
          };
        });
      }
    } else if (isPluginTarget) {
      throw new Error('桥未运行，无法切换到插件账号；请先启动桥');
    }
  }

  if (isPluginTarget) {
    throw new Error(`无法切换到插件账号：${target}`);
  }

  /*
   * 纯桌面账号：来源还停在 plugin 时，必须在重启桥**之前**解除。
   *
   * switchDesktopAccount 会停桥、用目标登录文件重新起桥；桥启动时按当前来源
   * 挑凭据。来源仍是 plugin 而目标账号没有插件凭据（只有桌面 .info）时，桥仍会
   * 选中旧的插件账号，账号核对不一致 → 回滚。之前把来源同步放在 switched===true
   * 之后，而成功的前提正是来源已不是 plugin，永远走不到。
   */
  let sourceBefore = null;
  let sourceReadableViaBridge = true;
  try {
    sourceBefore = await api.bridgeAuthSource();
  } catch {
    sourceReadableViaBridge = false;
    try { sourceBefore = await api.readLocalAuthSource(); } catch { sourceBefore = null; }
  }
  const sourceWasPlugin = String(sourceBefore?.configured || '') === 'plugin';
  const desiredSource = forceDesktop ? 'desktop' : 'auto';
  let sourceChanged = false;
  let sourceChangedLocally = false;
  if (sourceWasPlugin) {
    if (sourceBefore?.envPinned === true) {
      return {
        switched: false,
        restarted: false,
        error: `当前凭据来源被环境变量锁定为 plugin，无法切换到桌面账号；请取消 WORKBUDDY_CREDENTIAL_SOURCE=plugin 后重试`,
      };
    }
    let src = null;
    try {
      if (sourceReadableViaBridge) {
        src = await api.bridgeSetAuthSource(desiredSource);
      } else {
        src = await api.writeLocalAuthSource(desiredSource);
        sourceChangedLocally = true;
      }
    } catch (error) {
      return {
        switched: false,
        restarted: false,
        error: `切换凭据来源到 ${desiredSource} 失败：${error?.message || error}`,
      };
    }
    if (src?.ok === false) {
      return {
        switched: false,
        restarted: false,
        error: src.error || `切换凭据来源到 ${desiredSource} 失败`,
      };
    }
    sourceChanged = true;
  }

  const rollbackSource = async () => {
    if (!sourceChanged) return '';
    try {
      const restored = sourceChangedLocally
        ? await api.writeLocalAuthSource('plugin', { desktopUid: sourceBefore?.desktopUid || '' })
        : await api.bridgeSetAuthSource('plugin');
      if (restored?.ok === false) return restored.error || '未知原因';
      return '';
    } catch (error) {
      return String(error?.message || error);
    }
  };

  let res;
  try {
    res = await api.switchDesktopAccount(target);
  } catch (error) {
    const restoreError = await rollbackSource();
    if (restoreError) {
      error.message = `${error?.message || error}（凭据来源未能恢复为 plugin：${restoreError}）`;
    }
    throw error;
  }
  if (res?.switched) {
    /*
     * forceDesktop 且来源原本是 auto/desktop：成功后仍按原行为把来源钉到 desktop。
     * 来源是 plugin 时前面已经切到目标来源，不重复写。
     */
    if (!sourceChanged && forceDesktop) {
      try {
        const srcRes = await api.bridgeAuthSource().catch(() => null);
        if (srcRes && srcRes.envPinned !== true) await api.bridgeSetAuthSource('desktop');
      } catch { /* 来源同步失败不覆盖已成功的切号，由界面提示 */ }
    }
    return res;
  }
  const restoreError = await rollbackSource();
  if (restoreError && res && typeof res === 'object') {
    res.error = `${res.error || '切换失败'}（凭据来源未能恢复为 plugin：${restoreError}）`;
  }
  return res;
}

/**
 * Web 控制台的限流自动切号（`.env` 显式开启，默认关闭）。
 *
 * 只处理桌面来源：桥的 `/health.rateLimit` 给出当前账号同一模型最近 10 分钟
 * 的最终 429 次数；达到阈值后按「账号」页顺序切到下一个可用账号。插件来源
 * 不在本功能范围（dsh 插件侧有自己的同名 opt-in）。
 */
let accountFailoverBusy = false;
let lastAccountFailoverAt = 0;
/**
 * 从 /v1/quota/all 的行里抽出两类「上游实测反证」：
 *   authedUids  —— 没有报错且读到了数字余额（凭据仍被上游认可）
 *   positiveUids —— 读到正余额（积分未耗尽）
 * 只用于压过旧的结论性红标，不用于写新结论。
 */
function quotaEvidence(rows) {
  const authedUids = new Set();
  const positiveUids = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || r.error) continue;
    const uid = String(r.uid || '').trim();
    if (!uid || typeof r.total !== 'number' || !Number.isFinite(r.total)) continue;
    authedUids.add(uid);
    if (r.total > 0) positiveUids.add(uid);
  }
  return { authedUids, positiveUids };
}

async function maybeAutoSwitchAccount() {
  if (!(Number(config.dashboard.accountFailoverAfter) > 0) || accountFailoverBusy || Date.now() - lastAccountFailoverAt < 60_000) return;
  accountFailoverBusy = true;
  try {
    const health = await bridgeHealth();
    if (!health.running || !health.ok) return;
    const signal = failoverSignal(health.body, Number(config.dashboard.accountFailoverAfter) || 0);
    if (!signal) return;
    lastAccountFailoverAt = Date.now();
    const listed = await listAccounts();
    // 合并插件 OAuth 凭据 + 上游实测，使纯插件账号与双凭据账号全部参与自动换号。
    try {
      const [quotaAll, credsRes, archiveRes] = await Promise.all([
        fetch(`${config.bridge.url}/v1/quota/all`, {
          headers: { Authorization: `Bearer ${config.bridge.token}` },
          signal: AbortSignal.timeout(12000),
        }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
        bridgeAuthCredentials().catch(() => null),
        bridgeAccountsArchive().catch(() => null),
      ]);
      const pluginCreds = Array.isArray(credsRes?.credentials) ? credsRes.credentials : [];
      const activeSource = health.body?.auth?.source || health.body?.credential?.source || '';
      const activePluginUid = String(credsRes?.activeUid || (activeSource === 'plugin' ? health.body?.auth?.userId : '') || '');
      listed.accounts = mergePluginAccounts(listed.accounts, pluginCreds, {
        activeSource,
        activePluginUid,
        aliases: readAccountAliases(),
        order: readAccountOrder(),
        hidden: readHiddenAccounts(),
        archiveEntries: Array.isArray(archiveRes?.accounts) ? archiveRes.accounts : [],
      });
      if (quotaAll && Array.isArray(quotaAll.accounts)) {
        applyQuotaAllToAccounts(listed.accounts, quotaAll.accounts);
        annotateAccountUpstreamHealth(listed.accounts, quotaAll.accounts);
      }
      if (health.body?.accountHealth) {
        // 上游实测反证：成功读到余额 → 旧吊销结论作废；读到正余额 → 旧耗尽结论作废。看门狗不能拿过期红标乱切号。
        const { authedUids, positiveUids } = quotaEvidence(quotaAll && quotaAll.accounts);
        annotateAccountsHealth(listed.accounts, health.body.accountHealth, Date.now(), { authedUids, positiveUids });
      }
    } catch { /* 读不到实测就沿用本地判定 */ }
    const target = pickFailoverTarget(listed.accounts, health.body?.auth?.userId || '');
    const why = signal.reason === 'quota'
      ? `账号用量已达上限（${signal.model || '?'}${signal.resetAt ? `，上游提示 ${signal.resetAt} 重置` : ''}）`
      : signal.reason === 'credential_invalid'
        ? `账号登录已失效（上游 401，需要重新登录该账号）`
        : signal.reason === 'account_restricted'
          ? `账号被上游限制（异常行为，${signal.model || '?'}）`
          : `上游限流 ${signal.count} 次（${signal.model || '?'}）`;
    if (!target) {
      console.warn(`账号自动切换跳过：没有其它可用账号（${why}）`);
      return;
    }
    const result = await switchAccount(target.name);
    if (!result.switched) {
      console.warn(`账号自动切换失败：${result.error || '未知原因'}`);
      return;
    }
    console.log(`${why}，已自动切换账号 -> ${target.name}`);
  } catch (error) {
    console.warn(`账号自动切换失败：${error?.message || error}`);
  } finally {
    accountFailoverBusy = false;
  }
}

let accountFailoverTimer = null;
function startAccountFailoverWatchdog() {
  /*
   * 读**实时**配置，不能用启动时的快照常量：`/api/auto-switch` 会改
   * `config.dashboard.accountFailoverAfter` 再调 `restartAccountFailoverWatchdog()`；
   * 旧实现判断的是模块加载时的常量（默认 0），面板上打开开关后定时器永远起不来，
   * 界面却提示已开启；反之关掉开关还会留下空转的定时器。
   */
  const after = Number(config.dashboard.accountFailoverAfter) || 0;
  if (!(after > 0)) return;
  if (accountFailoverTimer) return; // 幂等
  accountFailoverTimer = setInterval(() => { void maybeAutoSwitchAccount(); }, 10_000);
  accountFailoverTimer.unref?.();
  console.log(`限流自动切号已开启：同一模型 10 分钟内 ${after} 次瞬时 429 后切换账号；账号用量上限（6004/14018）一次即切`);
}
/** 阈值改了之后重启看门狗：参数变化靠每次读 `config.dashboard.accountFailoverAfter` 生效。 */
function restartAccountFailoverWatchdog() {
  if (accountFailoverTimer) { clearInterval(accountFailoverTimer); accountFailoverTimer = null; }
  startAccountFailoverWatchdog();
}

/** 按桥端口分桶的全账号配额缓存（多桥切换绝不互相串台）。 */
const quotaAllByPort = new Map();
function getQuotaAllSlot(port = config.bridge.port) {
  const key = Number(port) || Number(realBridgeConfig.port) || 8790;
  let slot = quotaAllByPort.get(key);
  if (!slot) {
    slot = { accounts: [], warmAt: 0 };
    quotaAllByPort.set(key, slot);
  }
  return slot;
}

function triggerBackgroundQuotaAllWarm() {
  const port = Number(config.bridge.port) || Number(realBridgeConfig.port) || 8790;
  const slot = getQuotaAllSlot(port);
  const now = Date.now();
  if (now - slot.warmAt < 15_000) return;
  slot.warmAt = now;
  const url = `${config.bridge.url}/v1/quota/all`;
  const token = config.bridge.token;
  fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  })
    .then((r) => (r.ok ? r.json() : null))
    .then((q) => { if (Array.isArray(q?.accounts)) slot.accounts = q.accounts; })
    .catch(() => {});
}

function effectivePoolConfig() {
  const after = Number(config.dashboard.accountFailoverAfter) || 0;
  const fromState = readPoolMode();
  const fromEnv = String(config.dashboard.poolMode || '').trim().toLowerCase();
  let mode = fromState || fromEnv;
  if (!mode) mode = after > 0 ? 'dispatch' : 'off';
  if (after <= 0 && mode !== 'dispatch') mode = 'off';
  const excludedUids = readPoolExcludedUids();
  const strategy = readPoolStrategy();
  const rules = readPoolRules();
  return { after, mode, strategy, rules, excludedUids };
}

async function pushPoolConfigToBridge(cfg) {
  try {
    await fetch(`${config.bridge.url}/v1/pool/config`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.bridge.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        mode: cfg.mode,
        strategy: cfg.strategy,
        failoverAfter: cfg.after,
        excludedUids: cfg.excludedUids,
        rules: cfg.rules,
      }),
      signal: AbortSignal.timeout(2500),
    });
  } catch { /* 桥未运行，启动时会带入最新 env */ }
}

function computePoolQuotaSummary({ activeRegion = '', primaryUid = '', accountHealth = null, bridgePool = null } = {}) {
  const cfg = effectivePoolConfig();
  const rows = getQuotaAllSlot(config.bridge.port).accounts;
  const strategy = bridgePool?.strategy || cfg.strategy || 'smart';
  const rules = bridgePool?.rules || cfg.rules || {};
  const plan = describePoolPlan(rows, {
    activeRegion,
    primaryUid,
    excludedUids: cfg.excludedUids,
    poolRules: rules,
    strategy,
    accountHealth,
    inflightByUid: bridgePool?.activeInflight || null,
    dispatchCountByUid: bridgePool?.dispatchCounts || null,
    aliases: readAccountAliases(),
  });
  return {
    enabled: cfg.mode !== 'off' && (cfg.after > 0 || cfg.mode === 'dispatch'),
    mode: bridgePool?.mode || cfg.mode,
    failoverAfter: cfg.after,
    excludedUids: cfg.excludedUids,
    rules,
    activeInflight: bridgePool?.activeInflight || {},
    dispatchCounts: bridgePool?.dispatchCounts || {},
    activeRegion,
    ...plan,
  };
}

// ── 首屏热路径「系统状态」缓存（autostart / safe-switch / checkin/accounts）──
/*
 * /api/system/autostart 与 /api/account/safe-switch 每次进控制台都会被请求。
 * 两者原先都 spawnSync 起 PowerShell（autostart 1 次 ~350ms；safe-switch 2 次
 * ~1000ms），同步阻塞整个事件循环 —— 页面并发请求全被卡住 ~1.3s，是「每次进
 * 控制台加载很久」的主因。现在：
 *   1. 进程查询换异步 spawn（lib 中的 async 版），且 autostart 先走快速
 *      reg 查询（~几十 ms）+ PowerShell 兜底，不阻塞事件循环；
 *   2. 结果按 TTL 缓存（页面内重复请求零成本）；过期后先返回上一条缓存并后台
 *      异步刷新（stale-while-revalidate），不让用户为下一次 PowerShell 冷启动买单；
 *      POST 写操作成功后立即回写/清空缓存，不会下发展开瞬间的旧状态；
 *   3. 服务启动时（listen 前）就发起后台预热；实测冷请求从 ~459ms 降到几十 ms。
 */
const SYSTEM_STATE_TTL_MS = 30_000;
function makeCachedLoader(loader, ttlMs = SYSTEM_STATE_TTL_MS) {
  const state = { at: 0, value: null, inflight: null };
  const refresh = () => {
    if (state.inflight) return state.inflight;
    state.inflight = Promise.resolve()
      .then(() => loader())
      .then((value) => { state.value = value; state.at = Date.now(); return value; })
      .finally(() => { state.inflight = null; });
    return state.inflight;
  };
  return {
    async get() {
      if (state.value) {
        if (Date.now() - state.at < ttlMs) return state.value;
        // 过期也先回旧值，后台刷新；下个请求拿到新值。
        refresh().catch(() => {});
        return state.value;
      }
      return refresh();
    },
    warm() { return refresh().catch(() => {}); },
    set(value) { state.value = value; state.at = Date.now(); },
    clear() { state.value = null; state.at = 0; },
  };
}
const autostartState = makeCachedLoader(() => readAutostartAsync());
const safeSwitchState = makeCachedLoader(() => inspectDesktopEditionsAsync());

/** 签到账号只读状态：按桥端口分桶，15 秒内复用（领取/手动签到成功后立即作废）。 */
const CHECKIN_ACCOUNTS_TTL_MS = 15_000;
const checkinAccountsCache = new Map(); // port → { at, value }
function invalidateCheckinAccountsCache() { checkinAccountsCache.clear(); }

/**
 * 当前账号签到状态缓存：只由 `GET /api/checkin?refresh=1` 或 `POST /api/checkin`
 * 写入；普通 `GET /api/checkin` 只读它，绝不触上游（防止 `<img src=/api/checkin>`
 * 这类浏览行为或重复轮询产生上游副作用）。
 */
let checkinCache = { at: 0, value: null, uid: '' };
function invalidateCheckinCache() { checkinCache = { at: 0, value: null, uid: '' }; }

/** 首屏概览依赖的慢上游（配额/凭据）在启动时后台预热，避免首个页面请求等冷启动。 */
async function warmOverviewCaches() {
  try { await credentialStatus(); } catch { /* 预热失败不影响后续请求 */ }
  try {
    const health = await bridgeHealth();
    if (!health?.running) return;
    const uid = health.body?.auth?.userId || '';
    const warmPort = Number(config.bridge.port) || Number(realBridgeConfig.port) || 8790;
    const warmSlot = getQuotaAllSlot(warmPort);
    await Promise.allSettled([
      bridgeQuota({ expectedAccount: uid }),
      // 账号表（/api/accounts）依赖全账号余额：预热后，进程启动后的第一次进页面
      // 不必等上游串行取完全部账号（实测 2~3 秒）；过期后由桥侧 stale-while-revalidate 兜底。
      fetch(`${config.bridge.url}/v1/quota/all`, {
        headers: { Authorization: `Bearer ${config.bridge.token}` },
        signal: AbortSignal.timeout(15000),
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((q) => { if (Array.isArray(q?.accounts)) warmSlot.accounts = q.accounts; })
        .catch(() => {}),
    ]);
  } catch { /* 同上 */ }
}

/**
 * 停桥并等端口真正释放，避免重启时撞上 TIME_WAIT。
 *
 * 等待循环走**异步探测**（{@link probePortPid}）：早期版本在这里调同步的
 * findPortPid，于是一次"重启桥"最坏会 spawnSync 几十次 netstat，每次都把事件
 * 循环卡住 —— 控制台在停桥期间整段无响应。异步探测不影响正确性，只是把等待
 * 时间还给了事件循环。
 *
 * 返回值结构保持不变（`{stopped, ...}`，失败时补 `warning`）：前端与测试都在用。
 *
 * 导出（而不是只在本文件里用）是为了让自测能真的把桥停一遍：`/api/bridge/*`
 * 是破坏性接口，能直接调到的测试比"起个控制台进程再打 HTTP"稳得多。
 *
 * @param {string} [target] 只停**这一个** `host:port` 上的监听者。
 *   路由都走默认的 `config.bridge.port`；显式传值只给自测用 —— 否则测试要拿
 *   真实端口做断言就只能去改 `.env`（会连带把控制台自己也换到别的端口）。
 */
export async function stopBridgeAndWait(target) {
  const port = target || config.bridge.port;
  // stopBridge 现在会先做归属校验（发一次 /health），所以是异步的。
  const result = await stopBridge(port);
  // stopBridge 已经确认过"端口上没有监听进程"（`stopped:false`）：此时再去
  // 轮询端口纯属浪费 —— 直接原样返回。这条短路同时保证了"桥本来就没跑"时
  // 停止按钮是**立刻**返回的，不会先白等 5 秒。
  if (!result.stopped) return result;

  // 三态：null = 确认没监听者（已释放）；undefined = 探测不出来（不能当已释放）
  let freed = await waitPortReleased(port, 20);
  // POSIX 下 SIGTERM 被忽略时升级为 SIGKILL，否则重启会一直撞在旧进程上
  if (!freed && process.platform !== 'win32') {
    try { process.kill(result.pid, 'SIGKILL'); } catch { /* 已经退出了 */ }
    freed = await waitPortReleased(port, 12);
  }
  return freed ? result : { ...result, warning: `进程未在超时内退出，端口 ${port} 可能仍被占用` };
}

/**
 * 轮询等待端口释放，最多 `attempts` 次（每次 250ms）。
 *
 * `probePortPid` 的 undefined 表示「探测不出来」，不能当已释放继续等；
 * 直接返回 false，把决定权交给调用方的 SIGKILL 兜底与告警。
 */
async function waitPortReleased(port, attempts) {
  for (let i = 0; i < attempts; i += 1) {
    await sleep(250);
    const pid = await probePortPid(port);
    if (pid === null) return true;
    if (pid === undefined) return false;
  }
  return false;
}

/**
 * 桥生命周期单锁（进程内 Promise 队列）。
 *
 * 停桥 / 起桥是**多步、非原子**的操作（停旧 → 起新 → 等就绪），两个并发调用
 * 会交错：A 停、B 停、A 起、B 起 —— 端口撞车、状态错乱，最坏是"报告成功但
 * 服务的是旧账号"。所有会改变桥进程的入口都必须排队：
 *   /api/account/switch、/api/bridge/start|stop|restart、账号钉住校正、
 *   限流自动切号。
 *
 * 锁只包住 stop/start/写 state，不在这里递归调用自己；任务抛错不影响后续任务
 * （前一个失败时下一个照常执行，否则一次失败会把队列永久卡死）。
 */
let bridgeLifecycleTail = Promise.resolve();
let bridgeLifecycleBusy = 0;
function runBridgeLifecycle(task) {
  bridgeLifecycleBusy += 1;
  // 切号/重启期间算「有活动」：闲置看门狗不能在多步操作中途把控制台关掉。
  if (IDLE_EXIT_MS) lastActivityAt = Date.now();
  const run = bridgeLifecycleTail.then(task, task);
  bridgeLifecycleTail = run
    .finally(() => {
      bridgeLifecycleBusy -= 1;
      if (IDLE_EXIT_MS) lastActivityAt = Date.now();
    })
    .catch(() => {});
  return run;
}

// ── 对话代理（流式原样透传） ────────────────────────────────────────────

/**
 * 对话代理（流式原样透传）。
 *
 * 浏览器断开（关标签页 / 点停止 / 刷新）必须同步取消上游：否则控制台会把
 * 上游整段流读完再丢弃，白白占着桥与上游的连接。
 */
async function proxyChat(req, res, payload) {
  const ac = new AbortController();
  const onClientClose = () => { if (!res.writableEnded) ac.abort(); };
  res.on('close', onClientClose);

  try {
    let upstream;
    try {
      upstream = await fetch(config.bridge.chatUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${config.bridge.token}`,
        },
        body: JSON.stringify(payload),
        signal: ac.signal,
      });
    } catch (err) {
      if (!res.headersSent && !ac.signal.aborted) {
        sendJson(res, 502, { error: { message: `无法连接桥服务：${err.message}` } });
      }
      return;
    }

    if (!upstream.ok || !upstream.body) {
      const text = await upstream.text().catch(() => '');
      sendJson(res, upstream.status, { error: { message: text || `上游 HTTP ${upstream.status}` } });
      return;
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      ...SECURITY_HEADERS,
    });
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(Buffer.from(value))) await waitDrain(res);
    }
    res.end();
  } catch (err) {
    // 客户端主动断开时 reader.read() 会以 AbortError 终止，属预期路径
    if (!ac.signal.aborted) console.error('代理对话失败：', err.message);
    try { res.end(); } catch { /* 已断开 */ }
  } finally {
    res.off('close', onClientClose);
  }
}

// ── 静态资源 ────────────────────────────────────────────────────────────

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function serveStatic(res, pathname) {
  const base = resolve(config.paths.dashboardPublic);
  let rel;
  try {
    rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  } catch {
    // 百分号编码非法（decodeURIComponent 会抛）：当作 404，而不是 500
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
    return;
  }
  /*
   * `resolve(base, rel)` 再比对，`..` 与符号链接都被规范化掉；加分隔符避免
   * public-x 这类同前缀目录被放行。
   *
   * ⚠️ **`full === base` 必须拒绝**（实测缺陷，2026-11-06）：`GET /%2f` 的
   * `pathname` 是 `/%2f`（URL 解析器不把 `%2f` 当分隔符），`decodeURIComponent`
   * 得到 `//`，`replace(/^\/+/,'')` 得到**空串**，于是 `resolve(base, '')` 正是
   * `base` 本身 —— 目录。原判据 `full !== base && !startsWith(...)` 因为
   * `full !== base` 为 false 而放行，接着 `readFileSync(目录)` 抛 EISDIR，
   * 而 200 的响应头**已经发出去了**，外层 catch 再 writeHead 触发
   * ERR_HTTP_HEADERS_SENT → 未捕获拒绝 → **整个控制台进程退出**。
   * 一条无认证的 GET 就能打死控制台，用户看到的是页面白屏 + 插件反复重启。
   */
  const full = resolve(base, rel);
  if (full === base || !full.startsWith(base + sep)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('403');
    return;
  }
  /*
   * 只服务页面真正需要的文件：**拒绝点文件、备份/临时文件与 Windows ADS 流**。
   * 实测 `GET /index.html.bak` 会 200 返回整份旧页面 —— 这不是密钥泄漏，但它把
   * 工作副本（历史版本、编辑器残留）暴露给任何能打到本机端口的人。
   * Windows 上 `index.html.bak::$DATA`（NTFS 备用数据流）能绕过旧正则读到同一份
   * 备份：`.bak` 后面是 `:` 而不是 `.`/结尾，`(\.|$)` 不匹配；所以带 `:` 的路径段
   * 一律拒绝（POSIX 上合法文件名带冒号的情况在发布物里不存在）。
   */
  const denied = rel.split(/[\\/]/).some((seg) => seg.startsWith('.') || seg.includes(':'))
    || /\.(bak|orig|tmp|swp|rej|save)(\.|$)/i.test(rel);
  if (denied) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
    return;
  }
  if (!existsSync(full)) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('404');
    return;
  }
  const ext = full.slice(full.lastIndexOf('.'));
  /*
   * **先读文件，再发响应头。**
   *
   * 原顺序是 `writeHead(200)` → `readFileSync(full)`。文件在两步之间读失败
   * （被杀软独占、编辑器原子保存的那一瞬间、权限问题）时，异常冒到外层 catch，
   * 那里再 `sendJson(...)` 就会二次 `writeHead` → ERR_HTTP_HEADERS_SENT →
   * 未捕获拒绝 → 进程退出。实测：锁住 index.html 请求一次即崩。
   *
   * 读失败是**可恢复的常规故障**，应当回 503（或 404），而不是让整个控制台陪葬。
   */
  let body;
  try {
    body = readStaticCached(full, rel);
  } catch (error) {
    if (res.headersSent) { try { res.end(); } catch { /* 已断开 */ } return; }
    const code = error?.code === 'ENOENT' ? 404 : 503;
    res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(code === 404 ? '404' : '503 静态文件暂时读不出来（被占用或权限不足），刷新重试');
    return;
  }
  res.writeHead(200, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Cache-Control': 'no-store',
    ...SECURITY_HEADERS,
  });
  res.end(body);
}

// ── 路由 ────────────────────────────────────────────────────────────────

/**
 * 归一化「要接入哪些模型」这个入参：数组或逗号分隔串都收。
 *
 * 查询串里用逗号串（少一层序列化）、POST 体里用数组，两种都得认 ——
 * 各写一套解析必然漂移，而"少勾了一个模型"这种错用户很难发现。
 */
function normalizeModelList(value) {
  if (Array.isArray(value)) return value.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim());
  if (typeof value === 'string' && value.trim()) return value.split(',').map((s) => s.trim()).filter(Boolean);
  return null;
}

// 「一键接入」的上下文构造（桥地址、令牌、模型清单、各客户端默认模型）已收口到
// `lib/client-connect.mjs` 的 buildConnectBase / contextForClient —— 命令行
// `tools/connect.mjs` 与本控制台共用同一份口径，两边不会各写一套而漂移。

/**
 * 闲置自动退出：控制台常驻 80+MB，但多数时间没人看数据。
 *
 * 只对**插件拉起**的控制台开启（插件注入 `DASHBOARD_IDLE_EXIT_MS`；手动
 * `node dashboard/server.mjs` 不设就不退出，行为与以前一致）。计活动只看
 * 页面/数据请求：插件每 20 秒探活打的 `/` 与 `/api/version` 不算，否则永远
 * 等不到闲置。页面打开后每 5 秒的 `/api/identity` 轮询会持续保活；SSE
 * 长连接在途时也不退出（activeRequests > 0）。
 */
const IDLE_EXIT_MS = config.dashboard.idleExitMs;
const IDLE_PROBE_ROUTES = new Set(['/', '/api/version']);
let lastActivityAt = Date.now();
let activeRequests = 0;

function touchConsoleActivity(route) {
  if (!IDLE_EXIT_MS || IDLE_PROBE_ROUTES.has(route)) return;
  lastActivityAt = Date.now();
}

function shutdownForIdle(idleForMs) {
  console.log(`控制台已闲置 ${Math.max(1, Math.round(idleForMs / 60_000))} 分钟，自动退出（下次由插件按需拉起）`);
  try { server.close(() => process.exit(0)); } catch { process.exit(0); }
  // 没有在途请求（activeRequests === 0）才会走到这里：keep-alive 连接可直接断开
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
  // 兜底：个别平台 close 回调仍可能不触发
  const force = setTimeout(() => process.exit(0), 3000);
  force.unref?.();
}

function startIdleExitWatchdog() {
  if (!IDLE_EXIT_MS) return;
  const tick = Math.min(60_000, Math.max(1000, Math.floor(IDLE_EXIT_MS / 4)));
  const timer = setInterval(() => {
    if (activeRequests > 0) return;
    // 切号 / 重启桥是多步操作：中途退出会让桥停在半路（甚至停着不再拉起）。
    if (bridgeLifecycleBusy > 0) return;
    const idleFor = Date.now() - lastActivityAt;
    if (idleFor < IDLE_EXIT_MS) return;
    clearInterval(timer);
    shutdownForIdle(idleFor);
  }, tick);
  timer.unref?.();
}

/** 一键更新 / 回滚任务（内存状态；重启后从 .update-history.json 读历史）。 */
let updateJob = null;
let consoleRestartScheduled = false;

const UPDATE_HISTORY_FILE = join(config.paths.root, 'dashboard', '.update-history.json');

function readUpdateHistory() {
  try {
    const arr = JSON.parse(readFileSync(UPDATE_HISTORY_FILE, 'utf8'));
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

function appendUpdateHistory(entry) {
  try {
    const arr = readUpdateHistory();
    arr.unshift({ at: new Date().toISOString(), ...entry });
    writeFileSync(UPDATE_HISTORY_FILE, `${JSON.stringify(arr.slice(0, 12), null, 2)}\n`, 'utf8');
  } catch (err) {
    console.warn(`写更新记录失败：${err?.message || err}`);
  }
}

function publicUpdateJob() {
  return updateJob ? { ...updateJob } : null;
}

function setUpdateJob(patch) {
  if (updateJob) Object.assign(updateJob, patch);
}

/**
 * 执行一次更新/回滚任务：git 操作 → 确认基准 → 重启桥 → 安排控制台重启。
 * 进度写入 updateJob 供前端轮询；成功后由 restart-console.mjs 拉起新进程并校验健康，
 * 校验失败会自动回退到 `from`（旧版本）再拉起，避免更新后控制台起不来。
 */
async function runUpdateJob(action, sha = '', { preserveLocal = false } = {}) {
  const job = updateJob;
  const onStage = (stage, progress, detail = {}) => {
    if (!job) return;
    job.stage = stage;
    job.progress = progress;
    if (detail.from) job.from = detail.from;
    if (detail.to) job.to = detail.to;
  };
  try {
    const up = upstreamStatus();
    const result = action === 'rollback'
      ? await runSelfRollback(config.paths.root, sha, { onStage })
      : await runSelfUpdate(config.paths.root, { onStage, preserveLocal, targetSha: up.commit?.sha || '' });
    if (!result.ok) {
      setUpdateJob({ state: 'error', error: result.error || '更新失败', finishedAt: new Date().toISOString() });
      appendUpdateHistory({ action, from: result.from || job?.from || '', to: result.to || job?.to || '', status: 'failed', error: result.error || '更新失败' });
      return;
    }
    if (job) {
      job.from = result.from || job.from;
      job.to = result.to || result.from || job.to;
      if (result.preserved) job.preserved = result.preserved;
    }
    if (result.upToDate) {
      setUpdateJob({ state: 'done', stage: 'done', progress: 100, upToDate: true, finishedAt: new Date().toISOString() });
      acknowledgeUpstream(result.sha || result.to || '');
      return;
    }
    if (!result.updated) {
      setUpdateJob({ state: 'done', stage: 'done', progress: 100, finishedAt: new Date().toISOString() });
      return;
    }
    acknowledgeUpstream(result.to || '');
    appendUpdateHistory({ action, from: result.from || '', to: result.to || '', status: 'restarting' });

    setUpdateJob({ stage: 'restarting-bridge', progress: 82 });
    try {
      const health = await bridgeHealth().catch(() => null);
      if (health?.running) {
        await runBridgeLifecycle(async () => {
          const stopped = await stopBridgeAndWait();
          if (stopped?.stopped === true) await startBridgeAndWait();
        });
      }
    } catch (err) {
      console.warn(`更新后重启桥失败（不影响控制台重启）：${err?.message || err}`);
    }
    setUpdateJob({ stage: 'restarting-console', progress: 92 });
    scheduleConsoleRestartForUpdate({ action, from: result.from || '', to: result.to || '', mode: result.mode || '' });
  } catch (err) {
    const message = String(err?.message || err);
    setUpdateJob({ state: 'error', error: message, finishedAt: new Date().toISOString() });
    appendUpdateHistory({ action, from: job?.from || '', to: job?.to || '', status: 'failed', error: message });
  }
}

/**
 * 让新代码生效：由独立脚本等本进程退出后拉起新的控制台进程并做健康探测；
 * 新版本起不来时自动 git 回退到 `from` 再拉起旧版本。
 */
function scheduleConsoleRestartForUpdate({ action = 'update', from = '', to = '', mode = '' } = {}) {
  if (consoleRestartScheduled) return;
  consoleRestartScheduled = true;
  setTimeout(() => {
    try {
      const args = [
        join(config.paths.root, 'tools', 'restart-console.mjs'),
        '--parent', String(process.pid),
        '--port', String(config.dashboard.port),
        '--action', action,
        '--from', from,
        '--to', to,
        '--rollback-sha', from,
        ...(mode ? ['--mode', mode] : []),
      ];
      const env = { ...process.env, DASHBOARD_OPEN_BROWSER: '0', ...(process.versions?.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
      delete env.NODE_OPTIONS;
      const child = spawn(process.execPath, args, {
        cwd: config.paths.root,
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env,
      });
      child.on('error', () => { /* 拉起失败时用户可手动重启 */ });
      child.unref();
    } catch { /* 同上 */ }
    console.log('控制台即将重启以加载更新后的代码…');
    try { server.close(() => process.exit(0)); } catch { process.exit(0); }
    server.closeIdleConnections?.();
    server.closeAllConnections?.();
    const force = setTimeout(() => process.exit(0), 2000);
    force.unref?.();
  }, 450);
}

async function handleConsoleRequest(req, res) {
  activeRequests += 1;
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    activeRequests -= 1;
  };
  res.once('close', release);
  /*
   * URL 解析必须**在 try 里面**。
   *
   * `new URL(req.url, base)` 对 `GET //`（以及其它畸形请求行）会抛
   * ERR_INVALID_URL。原先这一行在 try 之外，异常从 async handler 里逃成
   * 未捕获拒绝 → **进程直接退出**（实测：`GET //` → ECONNRESET + exit 1，
   * 之后再请求就是 ECONNREFUSED）。一条无认证的请求不该能打死控制台。
   */
  let url;
  try {
    url = new URL(req.url, config.dashboard.url);
  } catch {
    release();
    if (!res.headersSent) {
      try { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('400 无法解析的请求地址'); } catch { /* 已断开 */ }
    } else {
      try { res.end(); } catch { /* 已断开 */ }
    }
    return undefined;
  }
  const route = url.pathname;

  try {
    // 跨站来源 / 非回环 Host 一律拒（DNS rebinding 的两道防线，见 originAllowed / hostAllowed）。
    // 放在最前面：无论读还是写、无论路由存不存在，跨站形状的请求都进不来。
    if (!originAllowed(req)) {
      return sendJson(res, 403, { ok: false, error: 'cross-origin request rejected (this console serves local clients only)' });
    }
    if (!hostAllowed(req)) {
      return sendJson(res, 403, { ok: false, error: 'invalid Host header (this console serves loopback clients only)' });
    }
    /*
     * 浏览器跨站简单 GET（<img>/<script>/<link>）**不带 Origin**，但现代浏览器会带
     * `Sec-Fetch-Site: cross-site`。originAllowed 对无 Origin 的请求是放行的 → 任意
     * 网页都能用 `<img src="http://127.0.0.1:8792/api/checkin">` 触发真实上游查询
     * （实测修复前 `/api/checkin`、`/api/checkin/accounts` 带该头均 200 且打上游）。
     * 这里拒绝 /api/* 的跨站浏览器请求；命令行/脚本不带该头不受影响，且只挡接口
     * 不挡静态首页（外部链接仍可正常打开控制台）。
     */
    if (route.startsWith('/api/') && String(req.headers['sec-fetch-site'] || '').toLowerCase() === 'cross-site') {
      return sendJson(res, 403, { ok: false, error: 'cross-site browser request rejected (this console serves its own page only)' });
    }
    /*
     * 只有**通过来源校验**的请求才算活动。原先放在 origin 检查之前：任意网页
     * 只要能让浏览器发几个被 403 的跨站请求，就能无限延后闲置退出
     * （控制台白白常驻 80+MB，而用户根本没在用）。
     */
    touchConsoleActivity(route);

    /**
     * 写操作的准入检查：必须带 `x-workbuddy-panel: 1`。
     *
     * 为什么需要：控制台是"浏览器里任何网页都打得通的本地 HTTP 服务"。跨站的
     * **简单请求**（POST + 简单 Content-Type）浏览器不做预检、直接发出，恶意页面
     * 可以在用户不知情的情况下触发停桥 / 切账号 / 写 dsh 配置 / 消耗额度 ——
     * 响应它读不到，但副作用已经发生（实测：外部页面 POST /api/checkin/settings
     * 真的改动了 .state.json）。要求一个自定义头会强制 CORS 预检，而本服务不解答
     * 预检 → 跨站请求根本发不出来。与插件侧数据面（lib/routes.mjs）同一套做法。
     */
    const panelHeader = req.headers['x-workbuddy-panel'] === '1';
    const isRead = req.method === 'GET' || req.method === 'HEAD';

    /* ===== 多桥实例托管（桥1 = 控制台原生单桥；额外桥 id>1 由注册表托管） ===== */
    if (route === '/api/bridges' || route.startsWith('/api/bridges/')) {
      /*
       * 该路由会返回本机账号登录文件路径/uid（auth-files），或触发启停/账号操作；
       * 所有方法都强制面板头，不把本机账号元数据暴露给无头 GET。
       */
      if (!panelHeader) {
        return sendJson(res, 403, { ok: false, error: '需要 x-workbuddy-panel: 1' });
      }
      if (isRead) {
        /* 新用户/新桥自助绑定账号：列出本机桌面端登录文件元数据（不含令牌） */
        if (route === '/api/bridges/auth-files') {
          return sendJson(res, 200, { ok: true, files: multiBridge.discoverAuthFiles() });
        }
        const reg = readBridgeRegistry();
        const statuses = await Promise.all(reg.instances.map((x) => multiBridge.probeInstance(x)));
        return sendJson(res, 200, { ok: true, activeId: reg.activeId, instances: statuses });
      }
      let body = {};
      try {
        const raw = await readBody(req, 64 * 1024);
        if (raw && raw.trim()) body = JSON.parse(raw);
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      const action = String(body.action || '');
      const reg = readBridgeRegistry({ persist: false });
      const findInst = (id) => reg.instances.find((x) => x.id === Number(id));
      const isRegularInfoFile = (p) => {
        if (!p || !/\.info$/i.test(p)) return false;
        try { return statSync(p).isFile(); } catch { return false; }
      };
      /* 临时把请求级 scope 切到目标实例：桥1 走原生 startBridgeAndWait/stopBridgeAndWait 时端口才对得上 */
      const withInstanceScope = async (inst, fn) => {
        const scope = bridgeScope.getStore();
        const prev = scope ? scope.port : null;
        if (scope && inst?.port) scope.port = inst.port;
        try { return await fn(); } finally { if (scope && prev !== null) scope.port = prev; }
      };
      try {
        if (action === 'add') {
          const port = await multiBridge.allocatePort(reg.instances.map((x) => x.port));
          if (port === Number(realBridgeConfig.port) || reg.instances.some((x) => Number(x.port) === port)) {
            throw new Error(`分配的端口 ${port} 与已有桥冲突，已中止创建`);
          }
          const id = multiBridge.nextId(reg.instances);
          /*
           * 新建桥从空白环境起步：绝不继承 .env 里钉住的桥1 国内桌面登录文件，
           * 也不共享桌面登录目录与全局账号状态。新桥只用自己的隔离 auth/凭据目录，
           * 未登录时呈现干净的「待登录」界面；用户可单独给它登录/切号，
           * 全程不触碰已成功的桥。
           */
          const requestedAuth = String(body.authFile || '').trim();
          if (requestedAuth && !isRegularInfoFile(requestedAuth)) {
            throw new Error(`登录文件无效或不存在（需为 .info 文件）：${requestedAuth}`);
          }
          const authFile = requestedAuth || '';
          const inst = multiBridge.makeInstance(id, port, authFile, { clean: false, scoped: true });
          const spawned = multiBridge.spawnInstance({ ...inst, clean: !authFile });
          if (!spawned.started) throw new Error(spawned.error || '桥启动失败');
          reg.instances.push(inst);
          /* 新桥就绪前不切 activeId，避免默认桥端口抖动影响启动；clean 仅在首次创建生效，落盘为 false 防后续重启误归档 */
          multiBridge.writeRegistry(reg);
          return sendJson(res, 200, { ok: true, action, id, port, clean: !authFile, activeId: reg.activeId });
        }
        if (action === 'select') {
          const inst = findInst(body.id);
          if (!inst) throw new Error(`找不到桥${body.id}`);
          reg.activeId = inst.id;
          multiBridge.writeRegistry(reg);
          return sendJson(res, 200, { ok: true, action, activeId: inst.id, port: inst.port });
        }
        if (action === 'start' || action === 'restart') {
          const inst = findInst(body.id);
          if (!inst) throw new Error(`找不到桥${body.id}`);
          let r;
          if (inst.id === 1) {
            /*
             * 桥1 必须走控制台原生启动逻辑：它用的 .env / WORKBUDDY_DATA_DIR / 凭据目录
             * 与既有单桥完全一致，不能用隔离桥的 env 覆写（否则会丢旧账本与凭据）。
             */
            const res1 = await runBridgeLifecycle(async () => {
              if (action === 'restart') await stopBridgeAndWait(inst.port);
              return withInstanceScope(inst, () => startBridgeAndWait());
            });
            r = { started: res1?.started === true, alreadyRunning: res1?.reused === true, pid: res1?.pid ?? null, error: res1?.error || null };
          } else {
            if (action === 'restart') await multiBridge.stopInstance(inst);
            r = await multiBridge.ensureInstance(inst);
          }
          if (action === 'start') { reg.activeId = inst.id; multiBridge.writeRegistry(reg); }
          return sendJson(res, 200, { ok: r.started !== false && !r.error, action, id: inst.id, ...r });
        }
        if (action === 'stop') {
          const inst = findInst(body.id);
          if (!inst) throw new Error(`找不到桥${body.id}`);
          if (inst.id !== 1 && Number(inst.port) === Number(realBridgeConfig.port)) {
            throw new Error(`桥${inst.id} 与桥1 共用端口 ${inst.port}，已拒绝停止以免误停桥1`);
          }
          const r = inst.id === 1
            ? await runBridgeLifecycle(() => stopBridgeAndWait(inst.port))
            : await multiBridge.stopInstance(inst);
          return sendJson(res, 200, { ok: true, action, id: inst.id, ...r });
        }
        if (action === 'remove') {
          const inst = findInst(body.id);
          if (!inst) throw new Error(`找不到桥${body.id}`);
          if (inst.id === 1) throw new Error('桥1 是控制台默认实例，不能删除');
          if (reg.instances.length <= 1) throw new Error('至少保留一个桥实例');
          const sharesPrimaryPort = Number(inst.port) === Number(realBridgeConfig.port)
            || reg.instances.some((x) => x.id !== inst.id && Number(x.port) === Number(inst.port));
          if (!sharesPrimaryPort) {
            const stopped = await multiBridge.stopInstance(inst);
            if (!stopped.stopped && stopped.refused) throw new Error(stopped.reason || '删除前停止桥失败');
          }
          reg.instances = reg.instances.filter((x) => x.id !== inst.id);
          if (reg.activeId === inst.id) reg.activeId = reg.instances[0].id;
          multiBridge.writeRegistry(reg);
          // 清理已删除实例的进程内缓存，防止端口复用后读到旧桥缓存
          if (inst.dataDir) limitsCache.delete(join(inst.dataDir, 'limit-history.json'));
          if (!sharesPrimaryPort) {
            quotaAllByPort.delete(Number(inst.port));
            lastBridgePidByPort.delete(Number(inst.port));
          }
          return sendJson(res, 200, { ok: true, action, id: inst.id, activeId: reg.activeId, skippedStop: sharesPrimaryPort });
        }
        if (action === 'account') {
          const inst = findInst(body.id);
          if (!inst) throw new Error(`找不到桥${body.id}`);
          if (inst.id === 1) throw new Error('桥1 请在账号页切换账号；绑定账号用于额外桥实例');
          if (Number(inst.port) === Number(realBridgeConfig.port)) {
            throw new Error(`桥${inst.id} 与桥1 共用端口 ${inst.port}，请先删除该异常实例后重新添加`);
          }
          const authFile = String(body.authFile || '').trim();
          if (!isRegularInfoFile(authFile)) throw new Error(`登录文件无效或不存在（需为 .info 文件）：${authFile}`);
          const stopped = await multiBridge.stopInstance(inst);
          if (!stopped.stopped && stopped.refused) throw new Error(stopped.reason || '绑定前停止桥失败');
          inst.authFile = authFile;
          inst.clean = false;
          inst.scoped = true;
          multiBridge.writeRegistry(reg);
          const r = multiBridge.spawnInstance(inst);
          if (!r.started) throw new Error(r.error || '桥重启失败');
          return sendJson(res, 200, { ok: true, action, id: inst.id, authFile, ...r });
        }
        /*
         * 新用户/新账号通用登录：桥内置设备码 OAuth，凭据落在本桥独立目录，
         * 不需要桌面端登录文件，也不会污染其它桥。region=global 即国际版账号。
         */
        if (action === 'device-login') {
          const inst = findInst(body.id);
          if (!inst) throw new Error(`找不到桥${body.id}`);
          const probe = await multiBridge.probeInstance(inst);
          if (!probe.ok) throw new Error(`桥${inst.id} 未运行，请先启动该桥`);
          const region = body.region === 'global' ? 'global' : 'cn';
          const started = await withInstanceScope(inst, () => bridgeDeviceStart(region, { open: body.open === true }));
          if (!started || started.ok === false) {
            return sendJson(res, 200, { ok: false, action, id: inst.id, error: started?.error || '发起设备码登录失败' });
          }
          return sendJson(res, 200, { ok: true, action, id: inst.id, region, ...started });
        }
        if (action === 'device-login-poll') {
          const state = String(body.state || '').trim();
          if (!state) throw new Error('缺少登录 state');
          const inst = body.id ? findInst(body.id) : null;
          const polled = await withInstanceScope(inst || { port: config.bridge.port }, () => bridgeDevicePoll(state));
          if (!polled || polled.ok === false) {
            return sendJson(res, 200, { ok: false, action, error: polled?.error || '查询登录状态失败' });
          }
          if (polled.status === 'ready' && inst) {
            /* 设备码登录成功后清理 clean 标记，若原先钉住了桌面文件则解除钉住并重启该桥立即生效 */
            const hadAuthFile = Boolean(inst.authFile);
            if (inst.clean || hadAuthFile) {
              inst.authFile = '';
              inst.clean = false;
              multiBridge.writeRegistry(reg);
            }
            if (hadAuthFile) {
              if (inst.id === 1) {
                await runBridgeLifecycle(async () => {
                  await stopBridgeAndWait(inst.port);
                  await withInstanceScope(inst, () => startBridgeAndWait());
                });
              } else {
                await multiBridge.stopInstance(inst);
                const r = multiBridge.spawnInstance(inst);
                if (!r.started) throw new Error(r.error || '桥重启失败');
              }
            }
          }
          return sendJson(res, 200, { ok: true, action, ...polled });
        }
        if (action === 'device-login-cancel') {
          const state = String(body.state || '').trim();
          if (state) {
            const inst = body.id ? findInst(body.id) : null;
            await withInstanceScope(inst || { port: config.bridge.port }, () => bridgeDeviceCancel(state)).catch(() => {});
          }
          return sendJson(res, 200, { ok: true, action });
        }
        return sendJson(res, 400, { ok: false, error: `未知操作：${action}` });
      } catch (err) {
        return sendJson(res, 200, { ok: false, action, id: body.id, error: String(err?.message || err) });
      }
    }
    /**
     * 读接口里也有需要这道门槛的（审计 R2 / R4，2026-10-10）：
     *
     *   1. **会回令牌的** —— `/api/connect`（面板要显示与复制令牌）、
     *      `/api/clients`（复制片段那一页）。控制台本身没有身份认证，而 Windows 上
     *      127.0.0.1 **不按用户隔离**：同机任何用户/进程一句 curl 就能拿到令牌，
     *      再拿去调桥、消耗账号额度。`Origin` 白名单挡的是浏览器，挡不住本机进程。
     *   2. **会真的干活的** —— `/api/diagnose`（跑一轮诊断）、
     *      `/api/models?refresh=1`（强制桥去上游重取目录）。浏览器发
     *      `<img src="http://127.0.0.1:8792/…">` 时**不带 Origin**，而
     *      `originAllowed` 对无 Origin 的请求是放行的 → 任意网页都能反复触发它们。
     *
     * 代价（写出来，别让人踩）：命令行/脚本调这几个接口要自己加
     * `-H "x-workbuddy-panel: 1"`。控制台页面走 `api()` 封装，**每个请求都带**这个头，
     * 所以界面不受影响。
     */
    /*
     * `/api/accounts` 读的是本机账号列表（uid/路径），且钉住状态过期时会
     * **写 .state.json 并重启桥** —— 属于"会真的干活"的读接口。无 Origin 的
     * 浏览器请求（`<img>`）带不上自定义头，必须和 diagnose 一样挡在这里。
     */
    /*
     * `PANEL_ONLY_GET`：这些 GET 会带回本机账号身份（uid / uin / 登录目录），
     * 不能让一个跨站简单请求随随便便读到 —— 所以即使只是读也要求面板头。
     * `/api/account/archive` 同理：它是账号清单的第二份（含存档时间与路径）。
     */
    const PANEL_ONLY_GET = new Set(['/api/connect', '/api/clients', '/api/diagnose', '/api/accounts', '/api/account/archive', '/api/account/safe-switch', '/api/limits', '/api/tps', '/api/import']);
    const needsPanel = !isRead
      || PANEL_ONLY_GET.has(route)
      || (route === '/api/models' && url.searchParams.get('refresh') === '1')
      // 浏览器形态的 /api/* 一律要面板头：老浏览器没有 Sec-Fetch-Site，不能靠它兜底；
      // curl / Node 探活不带浏览器特征，保持无头可用（见 browserShapedRequest）。
      || (route.startsWith('/api/') && browserShapedRequest(req));
    if (needsPanel && !panelHeader) {
      return sendJson(res, 403, {
        ok: false,
        error: 'missing x-workbuddy-panel header',
        hint: '这个接口会回令牌或触发真实动作，需要带自定义头 x-workbuddy-panel: 1（控制台页面会自动带；curl/CLI 不受浏览器形态闸门影响）。',
      });
    }

    /*
     * 控制台自述版本/构建 —— 插件用它判断 8792 上的进程是不是当前代码。
     * 只读且不含任何凭据；旧版本没有这个路由（404），插件按“旧构建”处理。
     */
    /* 本地增强：上游提交检查（只读）——返回内存里后台异步查到的结果，不联网不阻塞。 */
    if (route === '/api/upstream-commits' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, { ...upstreamStatus(), autoUpdate: selfUpdateCapability(config.paths.root) });
    }
    /* 用户点「我已经更新了」：把当前上游 sha 确认为新基准，此后不再提示。 */
    if (route === '/api/upstream-commits/ack' && req.method === 'POST') {
      return sendJson(res, 200, acknowledgeUpstream());
    }
    /* 更新提醒开关（服务端持久化，控制台弹窗与插件面板共用同一份偏好）。 */
    if (route === '/api/upstream-commits/prefs' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, { ok: true, notify: readState().upstreamNotify !== false });
    }
    if (route === '/api/upstream-commits/prefs' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req, 32 * 1024));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      const notify = body?.notify !== false;
      try {
        writeState({ upstreamNotify: notify });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: String(err?.message || err) });
      }
      return sendJson(res, 200, { ok: true, notify });
    }
    /* 托盘「检测更新」：立即联网检查一次并返回状态（会真正干活，需面板头）。 */
    if (route === '/api/upstream-commits/check' && req.method === 'POST') {
      try {
        return sendJson(res, 200, await checkUpstreamNow());
      } catch (err) {
        return sendJson(res, 502, { ok: false, error: String(err.message || err) });
      }
    }
    /*
     * 一键更新（后台快进拉取，不跳转浏览器）：POST 需面板头。
     * 立即返回 started，git/重启在后台跑；前端轮询 update/status 看阶段与进度。
     */
    if (route === '/api/upstream-commits/update' && req.method === 'POST') {
      let preserveLocal = false;
      try {
        const raw = await readBody(req, 32 * 1024);
        if (raw && raw.trim()) {
          const body = JSON.parse(raw);
          preserveLocal = body?.preserveLocal === true;
        }
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      if (updateJob && updateJob.state === 'running') {
        return sendJson(res, 200, { ok: true, started: false, alreadyRunning: true, job: publicUpdateJob() });
      }
      updateJob = {
        id: `${Date.now().toString(36)}`,
        action: 'update',
        state: 'running',
        stage: 'preflight',
        progress: 5,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        from: '',
        to: '',
        error: '',
        upToDate: false,
        preserveLocal: preserveLocal === true,
      };
      void runUpdateJob('update', '', { preserveLocal });
      return sendJson(res, 200, { ok: true, started: true, job: publicUpdateJob() });
    }
    /* 更新/回滚任务状态 + 历史 + 当前目录能力。 */
    if (route === '/api/upstream-commits/update/status' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, {
        ok: true,
        job: publicUpdateJob(),
        history: readUpdateHistory(),
        capability: selfUpdateCapability(config.paths.root),
      });
    }
    /* 更新前预览：git 模式 fetch 对比提交；archive 模式对比上游提交与本地基准 sha。 */
    if (route === '/api/upstream-commits/preview' && req.method === 'POST') {
      try {
        const up = upstreamStatus();
        return sendJson(res, 200, await previewSelfUpdate(config.paths.root, {
          upstreamCommits: up.commits,
          upstreamCommit: up.commit,
        }));
      } catch (err) {
        return sendJson(res, 200, { ok: false, error: String(err?.message || err) });
      }
    }
    /* 回滚到上一版本（仅本地已有提交 + 工作区干净）。 */
    if (route === '/api/upstream-commits/rollback' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req, 32 * 1024));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      const sha = String(body?.sha || '').trim();
      if (!sha) return sendJson(res, 400, { ok: false, error: '缺少要回滚到的提交' });
      if (updateJob && updateJob.state === 'running') {
        return sendJson(res, 200, { ok: false, error: '已有更新任务在进行中，请稍候' });
      }
      updateJob = {
        id: `${Date.now().toString(36)}`,
        action: 'rollback',
        state: 'running',
        stage: 'preflight',
        progress: 5,
        startedAt: new Date().toISOString(),
        finishedAt: null,
        from: '',
        to: sha,
        error: '',
        upToDate: false,
      };
      void runUpdateJob('rollback', sha);
      return sendJson(res, 200, { ok: true, started: true, job: publicUpdateJob() });
    }
    /* 设置页：开机自启动开关（HKCU Run，与托盘菜单同一条值；仅 Windows 支持）。 */
    if (route === '/api/system/autostart' && (req.method === 'GET' || req.method === 'HEAD')) {
      try {
        return sendJson(res, 200, { ok: true, ...(await autostartState.get()) });
      } catch (err) {
        return sendJson(res, 200, { ok: true, supported: true, enabled: false, command: '', error: String(err?.message || err) });
      }
    }
    if (route === '/api/system/autostart' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req, 64 * 1024));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      const result = setAutostart(body?.enabled === true, { root: config.paths.root, nodePath: process.execPath });
      // 系统命令刚写完：立刻把真实结果写进缓存，下一次页面加载不必再等 PowerShell
      autostartState.set({
        supported: result.supported !== false,
        enabled: result.enabled === true,
        command: result.command || '',
      });
      return sendJson(res, result.error ? 500 : 200, { ok: !result.error, ...result });
    }
    if (route === '/api/version' && (req.method === 'GET' || req.method === 'HEAD')) {
      return sendJson(res, 200, {
        ok: true,
        version: consoleVersion(),
        build: consoleBuild(),
        pid: process.pid,
        startedAt: new Date(STARTED_AT).toISOString(),
      });
    }

    /*
     * 轻量身份端点：浏览器每 2 秒问一次「桥现在服务谁」，账号/构建一变就
     * 立刻重拉概览、账号与模型目录。不能等 20/60/120 秒的整页轮询 ——
     * 切号后页面必须当场换成新账号，而不是把上一个账号的余额继续摆着。
     */
    if (route === '/api/identity' && (req.method === 'GET' || req.method === 'HEAD')) {
      const identity = await bridgeIdentity(4000);
      return sendJson(res, 200, identity
        ? { ok: true, ...identity }
        : { ok: false, error: 'bridge identity unavailable' });
    }

    if (route === '/api/quota/refresh' && req.method === 'POST') {
      // 用户主动刷新积分：核对当前桥生效账号后作废控制台 SWR 缓存，强制直打桥 `/v1/quota`。
      const health = await bridgeHealth();
      if (!health.running) {
        return sendJson(res, 503, {
          ok: false,
          error: health.error || '桥未运行，无法刷新积分',
        });
      }
      const bridgeAccount = health.body?.auth?.userId || '';
      invalidateQuotaCache();
      const quota = await bridgeQuota({ force: true, expectedAccount: bridgeAccount });
      if (!quota || quota.ok === false) {
        return sendJson(res, 502, {
          ok: false,
          error: quota?.error || '查询积分失败或超时',
        });
      }
      return sendJson(res, 200, { ok: true, quota: quotaForOverview(quota) });
    }

    if (route === '/api/overview') {      // 只包含页面真正使用的字段：**不带** model 目录（另有 /api/models），
      // 桥冷启动时抓目录要串行打两个上游端点，不能让徽章陪着一起等。
      /*
       * 先取 /health（本地、毫秒级），再让积分按**桥当前账号**取。
       * 顺序不能反过来：桌面端换号后，桥的账号是唯一权威；拿 `effectiveAuthFile`
       * （.state.json 里的钉住文件）去配积分会出现「账号新、余额旧」（issue #6）。
       */
      // 三个互不依赖的读取并行：桥 /health、本机凭据状态、dsh 配置状态。
      // 原先串行时每次轮询白付 credentialStatus(~7ms) + readDshStatus(~1ms) 的等待。
      const expectedBuild = fileBuildHash(config.paths.bridgeScript);
      const [health, initialCreds, dsh] = await Promise.all([
        bridgeHealth(),
        credentialStatus(),
        Promise.resolve().then(() => readDshStatus()),
      ]);
      let bridgeAccount = health.body?.auth?.userId || '';
      const bridgePid = Number(health.body?.pid) || 0;
      const curBridgePort = Number(config.bridge.port) || Number(realBridgeConfig.port) || 8790;
      const prevBridgePid = lastBridgePidByPort.get(curBridgePort) || 0;
      if (bridgePid && bridgePid !== prevBridgePid) {
        if (prevBridgePid) invalidateQuotaCache();
        lastBridgePidByPort.set(curBridgePort, bridgePid);
      }
      let creds = initialCreds;
      /*
       * 钉住状态过期：桥已经跟随桌面换号（来源=desktop），或来源是插件
       * 但桌面登录文件已经换了人 —— 两种情况下 `.state.json` 里的旧快照
       * 都不该继续当作“当前桌面账号”展示。按「桌面 UID|生效文件 UID」做
       * 一次性校正，避免用户主动钉住不同快照时每轮都启动客户端取密钥。
       */
      const desktopUid = health.body?.credential?.desktopUserId || '';
      const pinReconcileKey = `${desktopUid}|${creds.active?.userId || ''}`;
      const scopedBridge = bridgeScope.getStore()?.scoped === true;
      const pinLooksStale = Boolean(!scopedBridge && health.running && creds.active?.userId && (
        (health.body?.auth?.source === 'desktop'
          && bridgeAccount && creds.active.userId !== bridgeAccount)
        || (health.body?.auth?.source === 'plugin'
          && desktopUid && desktopUid !== creds.active.userId)
      ));
      if (pinLooksStale && pinReconcileKey !== lastPinReconcileKey) {
        lastPinReconcileKey = pinReconcileKey;
        try {
          const pin = await reconcileAccountPin();
          if (pin.changed) {
            const correction = await applyAccountPinCorrection(pin);
            creds = await credentialStatus();
            /*
             * 校正可能重启桥并换了生效账号（比如从旧钉住快照切回桌面号）：
             * 重启后的账号才是积分该归属的人。不重读 /health 的话下面还拿
             * 校正前的 bridgeAccount 当 expectedAccount —— 新账号的余额被
             * 按账号核对判成不匹配而丢弃（或把旧账号的缓存当成新账号的）。
             */
            if (correction?.applied) {
              const after = await bridgeHealth();
              if (after?.body?.auth?.userId) bridgeAccount = after.body.auth.userId;
            }
          }
        } catch (err) {
          console.warn(`概览校正账号钉住失败：${err.message}`);
        }
      }
      // 积分在账号校正之后再取：即使桥刚被重启，也拿当前这个账号的余额。
      const quota = await bridgeQuota({ expectedAccount: bridgeAccount });
      const runningBuild = health.body?.build || '';
      const desktopEditions = await safeSwitchState.get().catch(() => null);
      /*
       * 独立桥「当前账号」卡片的昵称/账号取自本桥自己的凭据源（/v1/accounts/names、
       * /v1/auth/credentials），不能留空退回 `uid cc8232a0…` 占位；仍绝不读共享桌面登录文件。
       */
      let scopedAccountMeta = null;
      if (scopedBridge && health.body?.auth?.userId) {
        const uid = String(health.body.auth.userId);
        try {
          const r = await fetch(`${config.bridge.url}/v1/accounts/names`, {
            headers: { Authorization: `Bearer ${config.bridge.token}` },
            signal: AbortSignal.timeout(5000),
          });
          const j = await r.json().catch(() => null);
          const nick = String(j?.names?.[uid] || '').trim();
          if (nick) scopedAccountMeta = { nickname: nick };
        } catch { /* 再试凭据清单 */ }
        if (!scopedAccountMeta) {
          try {
            const r = await fetch(`${config.bridge.url}/v1/auth/credentials`, {
              headers: { Authorization: `Bearer ${config.bridge.token}` },
              signal: AbortSignal.timeout(5000),
            });
            const j = await r.json().catch(() => null);
            const hit = (j?.credentials || []).find((c) => String(c?.uid || '') === uid);
            if (hit?.nickname) scopedAccountMeta = { nickname: String(hit.nickname) };
          } catch { /* 保持空昵称 */ }
        }
      }
      /* 独立桥的凭据视图同样只认本桥生效身份，绝不把共享桌面登录文件塞进「当前账号」卡片 */
      const loginRequired = Boolean(health.body?.loginRequired)
        || /no local login credential/i.test(String(health.body?.error || ''));
      const overviewCredentials = scopedBridge ? {
        files: [],
        active: health.body?.auth?.userId ? {
          userId: health.body.auth.userId,
          account: '',
          nickname: scopedAccountMeta?.nickname || '',
          domain: String(health.body?.auth?.endpoint || '').replace(/^https?:\/\//, ''),
          expiresAt: health.body?.auth?.expiresAt ? Date.parse(health.body.auth.expiresAt) : 0,
          encrypted: true,
          keyIdMatches: true,
        } : (loginRequired ? {
          userId: '',
          account: '未登录',
          nickname: '',
          domain: '',
          expiresAt: 0,
          encrypted: false,
          keyIdMatches: false,
        } : null),
        error: null,
        authFile: health.body?.authFile || '',
      } : creds;
      sendJson(res, 200, {
        bridge: {
          running: health.running,
          ok: health.ok,
          host: config.bridge.host,
          port: config.bridge.port,
          endpoint: config.bridge.url,
          error: health.error || null,
          upstream: health.body?.auth?.endpoint || '',
          // 桥**实际生效**的账号与来源。页面必须用它来显示「账号」，
          // 不能拿桌面登录文件代替（来源可能是 plugin，二者会不同）。
          auth: health.body?.auth || null,
          credentialSource: health.body?.credential?.source || health.body?.auth?.source || '',
          desktopUserId: health.body?.credential?.desktopUserId || '',
          /* 桥生效账号是否与国际版桌面端当前登录一致（用于消除「与桌面端登录文件不一致」误报） */
          desktopMatch: (() => {
            const uid = String(health.body?.auth?.userId || '');
            const globalUid = String(desktopEditions?.editions?.global?.account?.uid || '');
            return Boolean(uid && globalUid && uid === globalUid);
          })(),
          build: runningBuild,
          expectedBuild,
          // 空 build = 旧桥（没有这个字段）；与本地脚本不一致 = 升级后旧进程还在跑
          staleBuild: !!(expectedBuild && runningBuild !== expectedBuild),
          authFile: health.body?.authFile || (scopedBridge ? '' : effectiveAuthFile()),
          selectedAuthFile: scopedBridge ? (health.body?.authFile || '') : effectiveAuthFile(),
          // 桥自述的进程信息：用于在页面上显示 PID 与运行时长
          pid: health.body?.pid ?? null,
          startedAt: health.body?.startedAt ?? null,
          uptimeMs: typeof health.body?.uptimeMs === 'number' ? health.body.uptimeMs : null,
          catalogSize: typeof health.body?.catalogSize === 'number' ? health.body.catalogSize : null,
          // 目录上次成功抓取的时间（桥 /health 已有）；桥未运行时为 null，页面据此隐藏「目录 HH:MM」
          catalogAt: health.body?.catalogAt || null,
          // 目录治理的诊断形状（含 droppedNonChat）：诊断报告要回答「某个模型为什么不在列表里」
          upstreamShape: health.body?.upstreamShape || null,
          /**
           * 桥侧的**自动签到**内存态：`{ at, result, credit? }`，桥重启后清空。
           *
           * 为什么必须透出来：自动签到有两条后台路径（桥的定时器、有人调模型时
           * 顺带补签），它们发生时**没有任何东西通知页面**。页面若不
           * 刷新，就会一直显示「今日尚未签到」—— 而积分其实早已到账。实测证据：
           * 桥日志记录 `auto checkin ok 100`，同一时刻页面仍显示「今日尚未签到」。
           * 这属于"结论在说谎"，比不显示更糟。
           *
           * 为什么放在 /api/overview 而不是新增一次 /api/checkin 轮询：overview
           * 本来就在每 20 秒轮询，这里只是顺带带上，**零额外上游请求**；而
           * /api/checkin 每次都打上游计费端点，拿它去轮询纯属浪费。页面据 `at`
           * 的变化判断"有新一次自动签到发生了"，再按需刷新签到面板。
           */
          autoCheckin: health.body?.autoCheckin || null,
          /** 桥侧是否启用自动签到（启动时由 env 注入，改开关需重启桥才生效）。 */
          autoCheckinEnabled: health.body?.autoCheckinEnabled === true,
          /** 账号池凭据后台续期状态（时间戳/计数/错误类型，不含令牌）。 */
          renewal: health.body?.renewal || null,
        },
        // 控制台自身版本：诊断报告头部要用，避免用户报障时说不清是哪个版本
        console: { version: consoleVersion(), build: consoleBuild(), pid: process.pid, node: process.version },
        credentials: overviewCredentials,
        quota: quotaForOverview(quota),
        pool: (() => {
          if (health.running && getQuotaAllSlot(config.bridge.port).accounts.length === 0) triggerBackgroundQuotaAllWarm();
          const ep = String(health.body?.auth?.endpoint || '');
          const reg = ep ? (/workbuddy\.ai|codebuddy\.ai/i.test(ep) ? 'global' : 'cn') : accountRegionOf(creds.active);
          return computePoolQuotaSummary({
            activeRegion: reg,
            primaryUid: bridgeAccount,
            accountHealth: health.body?.accountHealth || null,
            bridgePool: health.body?.pool || null,
          });
        })(),
        dsh: {
          settingsExists: dsh.settingsExists,
          settingsHasRoute: dsh.settingsHasRoute,
          patchHasRoute: dsh.patchHasRoute,
          routeLive: dsh.routeLive,
          routeSource: dsh.routeSource,
          // native = 插件在 dsh 运行时注册的 provider；控制台拿不到运行时信号，
          // 只能按 profile 配置判定（见 lib/dsh.mjs 的 detectNativeRoute）
          routeMode: dsh.routeMode,
          nativeRoute: dsh.nativeRoute,
          hasBridgeKey: dsh.hasBridgeKey,
          bundlesOk: dsh.bundlesOk,
          bundles: dsh.bundles,
          registeredModels: dsh.registeredModels,
        },
      });
      return;
    }

    /**
     * 客户端接入信息。
     *
     * 为什么不塞进 `/api/overview`：overview 每 20 秒轮询一次，而这里返回的
     * 东西**全是静态的**（地址、令牌、模型映射），没必要跟着轮询反复下发；
     * 面板也只在打开时取一次。
     *
     * 关于返回本地令牌：它是 `WORKBUDDY_LOCAL_TOKEN`，作用是防止同机其它程序
     * 误用这个回环端口，**不是上游凭据**（上游凭据全程不出桥、也从不落日志）。
     * 面板存在的意义就是让人把这个值填进客户端，不给值面板就没用了。
     * 接口与整个控制台一样只绑 127.0.0.1。
     */
    if (route === '/api/clients') {
      const [health, catalog] = await Promise.all([bridgeHealth(), bridgeModels(8000)]);
      /**
       * 只取桥默认精选的那几个，口径与 `/v1/models` 保持一致，但**带上完整元数据**。
       *
       * 为什么必须带 `context` / `maxOutput`：GUI 客户端的「自定义提供商」表单里有
       * 「上下文长度」「输出上限」两格，填 0 或留空会让客户端把上下文显示成 **0**，
       * 用户以为桥坏了。桥明明知道真实值（`context_window` / `max_output_tokens`），
       * 没理由让用户自己猜。
       */
      const featured = new Set(health.body?.models || []);
      const details = (catalog.models || [])
        .filter((m) => featured.has(m.id))
        .map((m) => ({
          id: m.id,
          name: m.name || m.id,
          context: Number(m.context_window) || 0,
          // 模型**真实上限**：Claude Code 不读 /v1/models，它的窗口只能靠
          // CLAUDE_CODE_MAX_CONTEXT_TOKENS 告诉；上限与生效值分开给。
          contextMax: Math.max(
            Number(m.context_window_max) || 0,
            ...(Array.isArray(m.context_window_options) ? m.context_window_options.map(Number) : []),
            Number(m.context_window_default) || 0,
            Number(m.context_window_auto) || 0,
            Number(m.context_window) || 0,
          ),
          // 生效输出上限：按模型自定义优先（没有就用官方上限）。
          maxOutput: Number(m.max_output_tokens_effective || m.max_output_tokens) || 0,
          supportsReasoning: m.supports_reasoning === true,
          supportsImages: m.supports_images === true,
        }));
      sendJson(res, 200, {
        running: health.running,
        host: config.bridge.host,
        port: config.bridge.port,
        /** OpenAI 系客户端填这个（opencode / Cherry Studio / Cursor / Trae …） */
        baseUrlOpenAI: `${config.bridge.url}/v1`,
        /** Anthropic 系客户端填这个（Claude Code 走 ANTHROPIC_BASE_URL） */
        baseUrlAnthropic: config.bridge.url,
        token: config.bridge.token,
        /**
         * Anthropic 层的模型映射。必须如实展示：用户在 Claude Code 里选的是
         * sonnet、实际跑的是 glm-5.3——不说清楚，他会以为桥把模型选错了。
         */
        anthropicModel: config.bridge.anthropicModel,
        anthropicFastModel: config.bridge.anthropicFastModel,
        /**
         * Responses 层（Codex）的模型映射，同样如实展示 —— 用户在 Codex 里配的是
         * `gpt-5.1-codex`、实际跑的是 glm-5.3，不说清楚他会以为桥选错了模型。
         */
        responsesModel: config.bridge.responsesModel,
        responsesFastModel: config.bridge.responsesFastModel,
        models: details.map((m) => m.id),
        modelDetails: details,
      });
      return;
    }

    /*
     * 对话导入（控制台版）。
     *
     * 为什么要单独一条：控制台是**独立 HTTP 服务**（本文件），只认 `/api/*`。
     * 插件侧的 `/workbuddy/import` 是 dsh 宿主路由，控制台前端请求不到 ——
     * 开发时忘了这点，前端直接吃了 404。
     *
     * 逻辑复用 dsh-plugin/lib/workbuddy-import.mjs，不重复实现。
     */
    if (route === '/api/import' && req.method === 'GET') {
      const list = await listWorkBuddySessionsAsync();

      /*
       * 账号昵称：优先问桥（它解密了 AtRest 信封），拿不到再读登录文件。
       *
       * 本机实测 4 个账号有 3 个的 nickname 被加密成 {$wbEncrypted:1,…}，
       * 直接读登录文件会得到 [object Object] 或干脆空。
       *
       * 用 /v1/accounts/names（纯本地、几十毫秒）而不是 /v1/checkin/accounts
       * （后者逐个打上游拿签到状态，十几秒）。
       */
      let nicknames = new Map();
      try {
        const upstream = await fetch(`${config.bridge.url}/v1/accounts/names`, {
          headers: { Authorization: `Bearer ${config.bridge.token}` },
          signal: AbortSignal.timeout(10_000),
        });
        const acc = await upstream.json().catch(() => null);
        for (const [uid, nick] of Object.entries(acc?.names || {})) {
          const v = String(nick || '').trim();
          if (uid && v) nicknames.set(String(uid), v);
        }
      } catch {
        /* 桥没跑：忽略，下面退回登录文件 */
      }
      if (!nicknames.size) nicknames = readAccountNicknames();

      const clients = groupByClientAndUser(list, nicknames);
      sendJson(res, 200, {
        ok: true,
        total: list.length,
        imported: list.filter((s) => s.exists).length,
        clients,
        detected: detectClients(),
      });
      return;
    }

    if (route === '/api/import' && req.method === 'POST') {
      /*
       * 解析失败**不能**吞成 `{}`：空 body 等于一次默认全量导入（dryRun:false），
       * 非法 JSON 或超限请求会变成真实的写盘/备份操作。超限回 413（并 resume 丢弃余量），
       * 非法 JSON / 非对象回 400。
       */
      let body;
      try {
        const raw = await readBody(req);
        body = raw ? JSON.parse(raw) : {};
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        const isSyntax = err instanceof SyntaxError;
        sendJson(res, 400, { ok: false, error: isSyntax ? '请求体不是合法 JSON' : String(err?.message || err) });
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        sendJson(res, 400, { ok: false, error: '请求体必须是 JSON 对象' });
        return;
      }
      /*
       * 与插件路由共用 runImportRequest：映射 keys/sessionIds/clientId/userId/
       * cwd/force/minMsgs/dryRun，并处理 action:'merge'（合并重复会话目录）。
       */
      try {
        sendJson(res, 200, await runImportRequest(body));
      } catch (error) {
        sendJson(res, 500, { ok: false, error: String(error?.message || error) });
      }
      return;
    }

    if (route === '/api/diagnose') {
      sendJson(res, 200, await diagnose());
      return;
    }

    /*
     * ── 一键接入 ────────────────────────────────────────────────────────
     *
     * 把 Base URL 与令牌**写进**客户端的配置文件（`lib/client-connect.mjs`）。
     * 这是控制台里少见的"会动到仓库之外的文件"的接口，所以：
     *   - 全部走 POST（写操作准入检查已经要求 `x-workbuddy-panel: 1`）；
     *   - 真正动手之前，界面会先用 GET 拿到「将要改成什么样」给用户确认；
     *   - 每次写入都先整份备份，撤销按记录逐键还原（不是拿备份整份盖回去）。
     */
    if (route === '/api/connect' && req.method === 'GET') {
      const base = await buildConnectBase();
      /*
       * 每个客户端可带 `?model.<id>=<模型>` 覆盖默认；预览与写入用同一次派生，
       * 守住 planClient 注释里的「所见即所写」。非法 id 只让该项报错，不牵连其余。
       *
       * 没带参数时**不是**直接用桥的默认，而是先认配置文件里现在写着的那个模型
       * （`resolveModelChoice`）：模型是用户的选择，重新打开页面就把它当漂移、
       * 报一句「需重新写入」，等于界面在制造一件不存在的事，还会顺手覆盖掉它。
       */
      const planOne = (c) => {
        const raw = url.searchParams.get(`model.${c.id}`);
        const explicit = typeof raw === 'string' && raw.trim() ? raw.trim() : null;
        const chosen = resolveModelChoice(base, c, explicit);
        /**
         * 模型**集合**：`?models.<id>=a,b,c`。没给就认配置文件里现在声明的那批
         * （`resolveSelection`），同样是为了不把用户自己的选择当成"漂移"。
         */
        const rawList = url.searchParams.get(`models.${c.id}`);
        const explicitList = normalizeModelList(rawList);
        const selection = resolveSelection(base, c, explicitList);
        const bad = assertModelKnown(chosen, base) || assertModelsKnown(selection, base);
        const ctx = contextForClient(base, c.id, bad ? null : chosen, bad ? null : selection);
        const plan = planClient(c.id, ctx);
        return bad
          ? { ...plan, error: bad, changes: [], effectiveModel: null }
          : { ...plan, effectiveModel: ctx.model, effectiveModels: ctx.models.map((m) => m.id) };
      };
      /*
       * 行 = 真正的客户端。**Codex 的 profile 通道不作为独立一行** ——
       * 它和"改基础配置"是同一个决策的两个选项，所以挂在 Codex 那一行的详情里。
       * 状态要单独算一次：它有自己的文件、自己的记录（见 CONNECT_CLIENTS 的说明）。
       */
      const clients = CONNECT_CLIENTS.filter((c) => !c.profileFor).map(planOne);
      const codexRow = clients.find((c) => c.id === 'codex');
      const profileDef = CONNECT_CLIENTS.find((c) => c.profileFor === 'codex');
      if (codexRow && profileDef) {
        const p = planOne(profileDef);
        codexRow.profile = {
          id: profileDef.id,
          label: profileDef.label,
          path: p.path,
          exists: p.exists,
          applied: p.applied,
          changed: p.changed,
          canSwitchBack: p.canSwitchBack,
          error: p.error || null,
          catalogSkipped: p.catalogSkipped || null,
          /** 用户要照着敲的那一句 —— 界面直接显示它，别让他自己拼 */
          launch: `codex -p ${profileDef.profileName}`,
          /**
           * **桌面应用不接受命令行开关**（`-p` / `-c` 都是 CLI 的参数），
           * 这条必须让用户知道，否则他会以为 profile 对 app 也生效。
           */
          appSupported: false,
        };
      }
      sendJson(res, 200, {
        clients,
        /** 配置里该出现的值，供界面在出错时对照 */
        token: base.token,
        baseUrlOpenAI: base.baseUrlOpenAI,
        baseUrlAnthropic: base.baseUrlAnthropic,
        model: base.defaultModel,
        /** 界面模型下拉的候选（完整目录，桥没起时退回精选集） */
        modelOptions: modelOptions(base),
        /**
         * 目录是不是"上次抓到的"（桥没起时的兜底校验用，审计 R5）。
         * 界面据此把话说全：候选可能已过期，**不能**保证那些模型现在还存在。
         */
        catalogStale: base.catalogStale === true,
        catalogAt: base.catalogAt || null,
        running: base.running,
        /**
         * 桥的进程级状态：`up` 有人应答、`authRejected` 回的是 401（两边令牌不一致）。
         * 界面据此把「桥未运行」与「桥在跑但令牌被拒」分开说 —— 这两种情况的处置
         * 完全不同（启动桥 / 重启桥），含糊成一句会让用户按错的按钮。
         */
        bridge: base.bridge,
        /** 备份落在哪个目录（界面要如实告诉用户去哪找） */
        backupDir: resolveBackupRoot(),
      });
      return;
    }

    if (route === '/api/connect/apply' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      const id = String(body?.client || '');
      if (!findClient(id)) return sendJson(res, 400, { ok: false, error: `不认识的客户端：${id}` });
      const rawModel = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : null;
      const base = await buildConnectBase();
      const client = findClient(id);
      // 没显式选就沿用文件里那个模型 / 那批模型：否则「重新写入」会把用户自己的选择改掉
      const chosen = resolveModelChoice(base, client, rawModel);
      const selection = resolveSelection(base, client, normalizeModelList(body?.models));
      const bad = assertModelKnown(chosen, base) || assertModelsKnown(selection, base);
      if (bad) return sendJson(res, 400, { ok: false, error: bad });
      const context = contextForClient(base, id, chosen, selection);
      const result = applyClient(id, context);
      /**
       * 端到端验证：拿**刚写进文件里**的令牌真的打一次桥。
       *
       * 静态读回只能证明"文件里写对了"；这一步才能证明"这个令牌真的能用"
       * ——比如桥重启后换了新令牌而旧文件没更新，静态读回是发现不了的。
       * 失败不影响写入结果，如实回报即可。
       */
      if (result.changed) {
        result.auth = await verifyAgainstBridge(findClient(id), {
          baseUrl: context.baseUrlOpenAI, tokenOverride: context.token, model: context.model,
        });
      }
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    /*
     * ── 模式切换：走桥 / 走客户端自己的模型 ──────────────────────────────
     *
     * 与「撤销」的区别（用户最容易问的一点）：
     *   - 撤销 = **拆掉**：记录改名归档、我们建的目录文件删掉，再想用桥得重新接入；
     *   - 切模式 = **换挡**：记录与目录都留着（只是不再被引用），随时一键切回来。
     *
     * 切回原始模型**不需要网络也不需要令牌** —— 它只把我们接管过的键按记录还原；
     * 切回桥则一定要重新取令牌（可能已轮换），所以走 `buildConnectBase()`。
     */
    if (route === '/api/connect/mode' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      const id = String(body?.client || '');
      if (!findClient(id)) return sendJson(res, 400, { ok: false, error: `不认识的客户端：${id}` });
      const raw = body?.mode;
      const target = raw === 'native' || raw === 'bridge' ? raw : null;
      if (!target) return sendJson(res, 400, { ok: false, error: `不认识的目标模式：${String(raw)}（只能是 native / bridge）` });

      if (target === 'native') {
        const result = switchClientMode(id, 'native');
        sendJson(res, result.ok ? 200 : 400, result);
        return;
      }

      /*
       * 切回桥：模型集合优先用**记录里上次接的那批**（用户不必重新勾一遍），
       * 显式传了就以显式为准。令牌一律重新取。
       */
      const base = await buildConnectBase();
      const client = findClient(id);
      const rec = recordedConnect(id);
      const rawModel = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : null;
      const explicitModels = normalizeModelList(body?.models);
      /*
       * 记录里「上次接的那批模型」可能已经下架：原样当显式选择传下去会被
       * assertModelKnown/assertModelsKnown 挡成 400「未知的模型」—— 而界面切回桥时
       * 只发 `{client, mode}`，用户没有任何入口改掉这条记录，于是永远切不回去。
       * 只保留仍在当前目录里的记录项；全没了就退回「文件里现有的 / 精选集」。
       */
      const knownIds = base?.catalogIds instanceof Set && base.catalogIds.size ? base.catalogIds : null;
      const stillKnown = (m) => typeof m === 'string' && m !== '' && (!knownIds || knownIds.has(m));
      const recModel = stillKnown(rec.model) ? rec.model : null;
      const recModels = Array.isArray(rec.models) ? rec.models.filter(stillKnown) : [];
      const chosen = resolveModelChoice(base, client, rawModel || recModel);
      const selection = resolveSelection(base, client, explicitModels || (recModels.length ? recModels : null));
      const bad = assertModelKnown(chosen, base) || assertModelsKnown(selection, base);
      if (bad) return sendJson(res, 400, { ok: false, error: bad });
      const context = contextForClient(base, id, chosen, selection);
      const result = switchClientMode(id, 'bridge', context);
      if (result.ok && result.changed) {
        result.auth = await verifyAgainstBridge(findClient(id), {
          baseUrl: context.baseUrlOpenAI, tokenOverride: context.token, model: context.model,
        });
      }
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (route === '/api/connect/undo' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      const id = String(body?.client || '');
      if (!findClient(id)) return sendJson(res, 400, { ok: false, error: `不认识的客户端：${id}` });
      const result = undoClient(id);
      sendJson(res, result.ok ? 200 : 400, result);
      return;
    }

    if (route === '/api/connect/verify' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      const id = String(body?.client || '');
      const client = findClient(id);
      if (!client) return sendJson(res, 400, { ok: false, error: `不认识的客户端：${id}` });
      const rawModel = typeof body?.model === 'string' && body.model.trim() ? body.model.trim() : null;
      const base = await buildConnectBase();
      // 验证要用与写入同一个模型 / 同一批模型：否则静态读回会拿别的集合去比，报出假的"未通过"
      const chosen = resolveModelChoice(base, client, rawModel);
      const selection = resolveSelection(base, client, normalizeModelList(body?.models));
      const bad = assertModelKnown(chosen, base) || assertModelsKnown(selection, base);
      if (bad) return sendJson(res, 400, { ok: false, error: bad });
      const context = contextForClient(base, id, chosen, selection);
      const written = verifyWritten(client, context);
      const auth = written.ok
        ? await verifyAgainstBridge(client, { baseUrl: context.baseUrlOpenAI, tokenOverride: context.token, model: context.model })
        : null;
      sendJson(res, 200, { ok: written.ok && (auth?.ok ?? false), written, auth });
      return;
    }

    if (route === '/api/bridge/start' && req.method === 'POST') {
      const result = await runBridgeLifecycle(() => startBridgeAndWait());
      if (result.started) setImmediate(() => { void warmOverviewCaches(); });
      sendJson(res, result.started ? 200 : 400, result);
      return;
    }

    if (route === '/api/bridge/stop' && req.method === 'POST') {
      // 端点是 POST：浏览器把「页面/请求断开」和「用户点了停止」都报在这里。
      // 客户端已经断开时没人收响应，但**停桥必须照做**（用户取消/关页不该让桥
      // 留着）；而且要对齐 proxyChat 的做法——断了就取消后续的等待，别为一个
      // 没人要的响应白等 5 秒端口轮询。
      let clientGone = false;
      const onClientClose = () => { if (!res.writableEnded) clientGone = true; };
      res.on('close', onClientClose);
      try {
        // 停桥本身照做（不随断连取消，否则桥会留在半停状态）；只是没人收响应时不再写回
        const result = await runBridgeLifecycle(() => stopBridgeAndWait());
        if (!clientGone && !res.writableEnded) sendJson(res, 200, result);
      } finally {
        res.off('close', onClientClose);
      }
      return;
    }

    if (route === '/api/bridge/restart' && req.method === 'POST') {
      const result = await runBridgeLifecycle(async () => {
        const wasRunning = (await bridgeHealth()).running;
        if (wasRunning) await stopBridgeAndWait();
        const started = await startBridgeAndWait();
        return { ...started, wasRunning };
      });
      if (result.started) setImmediate(() => { void warmOverviewCaches(); });
      sendJson(res, result.started ? 200 : 400, result);
      return;
    }

    // 模型目录单独成接口（与 /api/overview 解耦）：冷启动时桥要串行抓两个
    // 上游端点，这里可以慢慢等，页面先用占位。
    if (route === '/api/models') {
      // refresh=1 透传给桥（强制重取上游）；失败时桥会带回 staleMs，
      // 页面据此提示「仍显示 HH:MM 的缓存」，而不是假装刷新成功。
      const refresh = url.searchParams.get('refresh') === '1';
      const [result, modelsDefault] = await Promise.all([
        bridgeModels(25000, refresh),
        bridgeModelsDefault(),
      ]);
      sendJson(res, 200, {
        models: result.models,
        // 「客户端一键拉取会看到几个」的当前设置：面板顶部那一行据此渲染。
        // 桥没起来时它是 null（页面据此隐藏那一行，而不是显示一个假的默认值）。
        modelsDefault,
        /*
         * 按模型上下文 / 输出预算（与 dsh 插件面板同一份文件）。
         * 「可用模型」详情据此显示「自定义 / 自动（最高）」并回填输入框。
         */
        modelPrefs: safeModelBudgetSnapshot(),
        ...(result.staleMs !== null ? { staleMs: result.staleMs } : {}),
        ...(result.error ? { error: result.error } : {}),
      });
      return;
    }

    /*
     * 按模型上下文 / 输出预算的读写（控制台「可用模型」详情用）。
     *
     * 与 dsh 插件面板共用 `<DSH_HOME>/workbuddy-model-prefs.json`：
     * 只改 contextWindowByModel 与 paramsByModel[id].maxTokens，插件自己的
     * 显示偏好 / 温度 / 思考强度原样保留。桥每次 /v1/models 现读该文件，
     * 所以保存后下一次请求就生效（不需要重启桥）。
     */
    if (route === '/api/model-prefs' && (req.method === 'GET' || req.method === 'HEAD')) {
      sendJson(res, 200, { ok: true, ...safeModelBudgetSnapshot() });
      return;
    }
    if (route === '/api/model-prefs' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      // 单个（`{ model }`）与批量（`{ models: [...] }`）共用同一套校验与落盘逻辑
      const isBatch = Array.isArray(body?.models);
      const patch = isBatch
        ? { models: body.models }
        : { model: typeof body?.model === 'string' ? body.model : '' };
      if (Object.prototype.hasOwnProperty.call(body || {}, 'contextWindow')) patch.contextWindow = body.contextWindow;
      if (Object.prototype.hasOwnProperty.call(body || {}, 'maxTokens')) patch.maxTokens = body.maxTokens;
      const result = isBatch ? updateModelBudgetsBatch(patch) : updateModelBudget(patch);
      if (!result.ok) {
        sendJson(res, 400, { ok: false, error: result.error });
        return;
      }
      sendJson(res, 200, result);
      return;
    }

    /*
     * 「桥默认返回几个模型」的读写。
     *
     * 为什么不是写 `.env`：`.env` 是**部署级**配置、改了要重启桥；而这是
     * 「我现在想让客户端都看到全量」这种随手调整，放在桥的数据目录里能立刻
     * 生效。桥侧是唯一真源（它自己解析、自己校验），这里只做转发 + 超时兜底。
     */
    if (route === '/api/models/default' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, modelsDefault: await bridgeModelsDefault() });
      return;
    }

    if (route === '/api/models/default' && req.method === 'POST') {
      let body;
      try {
        body = JSON.parse(await readBody(req));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${err.message}` });
      }
      try {
        /*
         * 原样转发两种形状（`{ value }` / `{ ids }`），**不要在这里挑字段**。
         *
         * 踩过的坑：这里曾写成 `body?.value ?? null`，于是面板提交的
         * `{ ids: [...] }` 被丢掉变成 `{ value: null }` —— 效果是"清空偏好"，
         * 用户勾选完点保存，客户端清单直接跳回精选 3 个。
         * 语义由桥侧判定，转发层只负责透传。
         */
        const payload = {};
        if (Array.isArray(body?.ids)) payload.ids = body.ids;
        if (body?.value !== undefined) payload.value = body.value;
        if (!payload.ids && payload.value === undefined) payload.value = null;
        const saved = await bridgeSaveModelsDefault(payload);
        sendJson(res, 200, saved);
      } catch (err) {
        // 桥的 400（不认识的取值）要原样带回，页面据此提示；500 同理。
        sendJson(res, err.status || 502, { ok: false, error: String(err.message || err) });
      }
      return;
    }

    if (route === '/api/bridge/log') {
      if (req.method === 'DELETE') {
        // 桥持有 bridge.log 的追加 fd：截断后它的写入会从新文件末尾继续（O_APPEND）
        try {
          writeFileSync(config.paths.bridgeLog, '');
          sendJson(res, 200, { cleared: true });
        } catch (err) {
          sendJson(res, 500, { cleared: false, error: String(err.message || err) });
        }
        return;
      }
      // lines 必须做数值校验：`Number('abc')` 是 NaN，而 `list.slice(-NaN)` 等价于
      // `slice(0)` —— 会把**整份日志**返回。实测 lines=abc / 0 / 999999 都返回了全部
      // 1919 行（而不是 80 行）。这里与插件侧 /workbuddy/log 用同一套 clamp，
      // 非法值回落到本接口的默认 80，有效值上限 2000。
      const rawLines = Number(url.searchParams.get('lines'));
      const lineCount = Number.isFinite(rawLines) && rawLines > 0 ? Math.min(Math.floor(rawLines), 2000) : 80;
      sendJson(res, 200, {
        lines: readBridgeLog(lineCount, {
          currentOnly: url.searchParams.get('current') === '1',
        }),
      });
      return;
    }

    if (route === '/api/usage') {
      if (req.method === 'DELETE') {
        // 账本由桥维护（内存副本 + 文件），必须让桥自己清：
        // 只删文件的话，桥一旦触发整块重写就会把旧行写回来。
        try {
          const upstream = await fetch(`${config.bridge.url}/v1/usage`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${config.bridge.token}` },
            signal: AbortSignal.timeout(5000),
          });
          const body = await upstream.json().catch(() => null);
          if (!upstream.ok || !body?.ok) throw new Error((body && body.error) || `HTTP ${upstream.status}`);
          sendJson(res, 200, { cleared: true });
        } catch (err) {
          sendJson(res, 502, {
            cleared: false,
            error: `未能清空账本：${err.message}`,
          });
        }
        return;
      }
      sendJson(res, 200, {
        usage: await bridgeUsage(
          Math.min(Math.max(Number(url.searchParams.get('days')) || 7, 1), 90),
          url.searchParams.get('hours') === '1',
        ),
      });
      return;
    }

    if (route === '/api/requests') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 200);
      // 形状：{ requests, active, activeAlertMs }（桥不可用时 requests=null、
      // active 为空数组 —— 前端按同一形状渲染，不必分叉）。
      const data = await bridgeRequests(limit);
      sendJson(res, 200, data || { requests: null, active: [], activeAlertMs: null });
      return;
    }

    /*
     * 用量上限（跨账号）：**哪个账号的哪个模型触顶了**。
     *
     * 这份数据原先只有 dsh 面板有（插件侧 `readLimits`）；控制台只把它用于
     * 自动切号，界面上完全看不到 —— 用户只能在请求整片变红之后才反应过来。
     * 现在两边共用 `lib/limits.mjs` 的规则（分类 / 历史合并 / 恢复时间三层兜底 /
     * 过期清理），所以控制台与面板给出的结论**逐字一致**。
     *
     * 桥的 `rateLimit` 是**进程内**表：读一次不打上游、几乎零成本，但切号之后
     * 上一个账号的记录就没了。跨账号要靠落盘的 `limit-history.json`（与插件
     * 同一份文件），这也是「不管我现在是什么账号都要看得到」的唯一实现方式。
     */
    if (route === '/api/limits') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'GET only' });
        return;
      }
      try {
        /* `?refresh=1` 绕过 15 秒进程内缓存：面板上的「刷新上限」按钮用它 */
        sendJson(res, 200, await limitsSnapshot({ force: url.searchParams.get('refresh') === '1' }));
      } catch (error) {
        /* 结论读不到要如实说，不能回一个空的"没有上限" */
        sendJson(res, 200, {
          ok: false, error: String(error?.message || error), limiting: [], accounts: [], at: null,
        });
      }
      return;
    }

    if (route === '/api/probe-results') {
      if (req.method === 'GET') {
        sendJson(res, 200, readProbeResults());
        return;
      }
      if (req.method === 'POST') {
        try {
          sendJson(res, 200, writeProbeResults(JSON.parse(await readBody(req))));
        } catch (err) {
          if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
          sendJson(res, 400, { saved: false, error: err.message });
        }
        return;
      }
      if (req.method === 'DELETE') {
        sendJson(res, 200, clearProbeResults());
        return;
      }
    }

    /*
   * 自动换号：读写阈值。与插件面板共用 .env 里同一个键，
   * 所以用户在哪儿改都一样，两边看到同一个值。
   */
  if (route === '/api/auto-switch' || route === '/api/pool/config') {
    if (req.method === 'GET') {
      const cfg = effectivePoolConfig();
      sendJson(res, 200, {
        ok: true,
        after: cfg.after,
        mode: cfg.mode,
        strategy: cfg.strategy,
        rules: cfg.rules,
        excludedUids: cfg.excludedUids,
        envKey: 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER',
      });
      return;
    }
    if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'GET or POST only' }); return; }
    try {
      let rawBody;
      try {
        rawBody = await readBody(req);
      } catch (e) {
        if (e.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        throw e;
      }
      let body = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' });
        return;
      }
      const prev = effectivePoolConfig();
      let after = prev.after;
      if (body && body.after !== undefined) {
        const raw = Number(body.after);
        after = Number.isFinite(raw) && raw > 0 ? Math.min(50, Math.floor(raw)) : 0;
      }
      let mode = prev.mode;
      if (body && body.mode !== undefined) {
        const m = String(body.mode || '').trim().toLowerCase();
        if (m === 'off' || m === 'failover' || m === 'dispatch') {
          mode = m;
          if (m === 'off') after = 0;
          else if (after <= 0) after = 10;
        }
      } else if (body && body.after !== undefined) {
        mode = after > 0 ? (prev.mode === 'failover' ? 'failover' : 'dispatch') : 'off';
      }
      if (body && body.strategy !== undefined) {
        writePoolStrategy(body.strategy);
      }
      if (body && body.resetRules) {
        writePoolRules({});
        writePoolStrategy('smart');
      } else if (body && body.ruleUid) {
        setAccountPoolRule(String(body.ruleUid), {
          ...(body.tier !== undefined ? { tier: body.tier } : {}),
          ...(body.weight !== undefined ? { weight: body.weight } : {}),
          ...(body.reserve !== undefined ? { reserve: body.reserve } : {}),
        });
        if (body.strategy === undefined) {
          const tVal = String(body.tier || '').toLowerCase();
          const wVal = Number(body.weight);
          const rVal = Number(body.reserve);
          if (tVal === 'prefer' || tVal === 'backup' || (Number.isFinite(wVal) && wVal > 1) || (Number.isFinite(rVal) && rVal > 0)) {
            writePoolStrategy('manual');
          }
        }
      } else if (body && body.rules && typeof body.rules === 'object') {
        writePoolRules(body.rules);
      } else if (body && body.toggleExcludeUid) {
        setAccountPoolExcluded(String(body.toggleExcludeUid), body.exclude !== false);
      } else if (body && Array.isArray(body.excludedUids)) {
        writePoolExcludedUids(body.excludedUids);
      }
      const written = updateProjectEnv(config.projectRoot, 'WORKBUDDY_ACCOUNT_FAILOVER_AFTER', after > 0 ? String(after) : '');
      updateProjectEnv(config.projectRoot, 'WORKBUDDY_POOL_MODE', mode === 'off' ? '' : mode);
      config.dashboard.accountFailoverAfter = after;
      config.dashboard.poolMode = mode === 'off' ? '' : mode;
      writePoolMode(mode);
      const nextCfg = effectivePoolConfig();
      try { restartAccountFailoverWatchdog(); } catch { /* 看门狗不存在时忽略 */ }
      await pushPoolConfigToBridge(nextCfg);
      sendJson(res, 200, {
        ok: true,
        after: nextCfg.after,
        mode: nextCfg.mode,
        strategy: nextCfg.strategy,
        rules: nextCfg.rules,
        excludedUids: nextCfg.excludedUids,
        saved: written.ok,
        envFile: written.file,
      });
    } catch (error) {
      sendJson(res, 200, { ok: false, error: String(error?.message || error) });
    }
    return;
  }

  if (route === '/api/accounts') {
      /*
       * 独立桥（桥2 及以后新建的桥）的账号数据源只从该桥自身的凭据与
       * /v1/quota/all 来，根本不进入共享桌面登录目录枚举与全局钉住对账，
       * 避免把桥1 的国内账号、全局隐藏/存档状态混进独立桥。
       */
      const scopedBridge = bridgeScope.getStore()?.scoped === true;
      /*
       * 先校正"钉住的快照 vs 桌面端当前账号"：用户在 WorkBuddy 客户端里换号后，
       * 这里解除旧钉住并让桥跟着桌面走（issue #6）。列表随后再读，active 标记
       * 才是当前真实生效的那份文件。
       */
      const pin = scopedBridge ? { changed: false, reason: '' } : await reconcileAccountPin();
      const correction = scopedBridge ? { restarted: false, error: null } : await applyAccountPinCorrection(pin);
      let listed = scopedBridge
        ? { dir: '', active: '', desktopAuth: '', desktopUid: '', accounts: [], keyError: null }
        : await listAccounts();
      /*
       * 给账号条目附上**积分包**，供切号排序判断"有没有临期积分"。
       *
       * ## 三条约束（每条都关系到这个接口能不能用）
       *
       * 1. **只取一次，且只给"正在服务"的那个账号**：`/v1/quota` 走的是当前登录
       *    凭据，要给别的账号取就得多起 N 次桥 —— 代价远超"省下几笔临期积分"，
       *    而且这条路径绝不能停桥。
       * 2. **并行，不串行**：quota 与 health 互不依赖。串行时最坏是 8s + 8s，
       *    而这个接口是 8 秒轮询的 —— 一次慢请求会叠加下一次，越拖越长。
       * 3. **任何失败都不影响主响应**：这是附加信息，不是接口的语义。失败就不设
       *    这个字段（而不是给空数组）：`expiringCredits()` 用 `known` 区分
       *    "没有到期信息"与"零积分"，编一个空数组会把后者说成前者。
       */
      let archivedAccounts = [];
      /** `/v1/quota/all` 的上游行：既用于给账号附余额，也用于判「这个隐藏号现在还能不能用」。 */
      let quotaAccounts = null;
      let bridgePoolHealth = null;
      /** @type {{ok: boolean, dir: string, lastSweepAt: string, count: number, error: string}} */
      let archiveMeta = { ok: false, dir: '', lastSweepAt: '', count: 0, error: '' };
      try {
        /*
         * 先花 1.2 秒确认桥活着，再决定要不要问它要数据。
         *
         * 为什么需要这一步：桥**没在跑**时，Windows 上连"连接被拒"都要等满
         * 每个请求自己的超时（实测让首个 `/api/accounts` 拖到 4.5 秒）。而这条
         * 接口是 8 秒轮询的，一次慢请求会与下一次叠加。
         * 一次快速探活把"桥不在"这个最常见的情况变成 1.2 秒内结束，
         * 而不是等两个请求各自超时。
         */
        const alive = await bridgeHealth(1200);
        bridgePoolHealth = alive?.body || null;
        if (alive?.running === true) {
    const [quotaAll, archiveRes, credsRes] = await Promise.all([
            fetch(`${config.bridge.url}/v1/quota/all`, {
              headers: { Authorization: `Bearer ${config.bridge.token}` },
              signal: AbortSignal.timeout(15000),
            }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
            bridgeAccountsArchive().catch((e) => ({ ok: false, error: String(e?.message || e) })),
            bridgeAuthCredentials().catch(() => null),
    ]);
    const pluginCreds = Array.isArray(credsRes?.credentials) ? credsRes.credentials : [];
    const activeSource = alive.body?.auth?.source || alive.body?.credential?.source || '';
    const activePluginUid = String(credsRes?.activeUid || (activeSource === 'plugin' ? alive.body?.auth?.userId : '') || '');
    const archiveEntries = Array.isArray(archiveRes?.accounts) ? archiveRes.accounts : [];
    if (scopedBridge) {
      /*
       * 独立桥只认本桥生效 uid 对应的那一份凭据：同机其它账号（包括桥1 的
       * 国内桌面号）连进入列表的机会都没有，而不是列出来再过滤。
       */
      const ownCreds = activePluginUid
        ? pluginCreds.filter((c) => String(c?.uid || '') === activePluginUid)
        : [];
      const mergeOpts = {
        activeSource,
        activePluginUid,
        aliases: readAccountAliases(),
        order: readAccountOrder(),
        hidden: [],
        archiveEntries: [],
      };
      listed = { ...listed, accounts: mergePluginAccounts([], ownCreds, mergeOpts) };
      archiveMeta = { ok: true, dir: '', lastSweepAt: '', count: 0, error: '' };
      archivedAccounts = [];
    } else {
      // 把插件 OAuth 凭据按 uid 合并进主账号列表（同号优先健康插件凭据，纯插件号成一等账号行）。
      listed.accounts = mergePluginAccounts(listed.accounts, pluginCreds, {
        activeSource,
        activePluginUid,
        aliases: readAccountAliases(),
        order: readAccountOrder(),
        hidden: readHiddenAccounts(),
        archiveEntries,
      });
      /*
       * 已归档账号（既不在登录目录里，也没有活着的插件凭据，只在存档里还有）：单独一列。
       * 归档拉取失败不影响主列表（沿用「附加信息失败不 500」原则）。
       */
      {
        archiveMeta = {
          ok: archiveRes?.ok === true,
          dir: String(archiveRes?.dir || ''),
          lastSweepAt: String(archiveRes?.lastSweepAt || ''),
          count: archiveEntries.length,
          error: archiveRes?.ok === true ? '' : String(archiveRes?.error || ''),
        };
        archivedAccounts = mergeArchivedAccounts(listed.accounts, archiveEntries, readAccountAliases());
      }
    }
    /*
     * 每个账号一行余额：`balance` 给界面显示，`quota.packages` 给切号排序
     * （`rankAccounts` 的排序键读这个字段）。
     *
     * 用 `/v1/quota/all`：桥内部串行打上游、一次拿全部账号，带 60 秒缓存。
     * 原先只给"正在服务"的那个账号附积分包，是因为 `/v1/quota` 只读当前凭据；
     * 那个约束在 quota-all 出现后不再成立。
     *
     * 读不到就不设/设 null：`expiringCredits()` 用 `known` 区分"没有到期信息"
     * 与"零积分"，编一个 0 会把后者说成前者。
     */
    if (quotaAll && Array.isArray(quotaAll.accounts) && Array.isArray(listed?.accounts)) {
      quotaAccounts = quotaAll.accounts;
      getQuotaAllSlot(config.bridge.port).accounts = quotaAll.accounts;
      applyQuotaAllToAccounts(listed.accounts, quotaAll.accounts, { setNullOnMissing: true });
      /*
       * 上游实测裁决：本地「解得开 + 剩余约 27 天」只是 JWT 的 exp，不代表上游还认。
       * /v1/quota/all 明确返回 401 的号必须显示成不可用（且不可作为切号候选）——
       * 之前界面只看 usable，把被上游撤销会话的号显示成「可用 / 使用中」，误导了用户。
       */
      annotateAccountUpstreamHealth(listed.accounts, quotaAll.accounts);
      if (alive?.body?.accountHealth) {
        const { authedUids, positiveUids } = quotaEvidence(quotaAll.accounts);
        annotateAccountsHealth(listed.accounts, alive.body.accountHealth, Date.now(), { authedUids, positiveUids });
      }
    }
    /*
     * 「账号有用了就不要隐藏」：拿到上游实测后对一次隐藏表。
     * 生效中 / 曾经不可用而现在上游校验成功的号自动放回；手动隐藏且仍可用的号保持隐藏。
     * 放在附余额之后、发送响应之前，这样这一次响应里它就已经可见。
     */
    if (!scopedBridge) try {
      const visibility = await reconcileAccountVisibility({ upstream: quotaAccounts });
      if (visibility.changed) {
        listed = await listAccounts();
        listed.accounts = mergePluginAccounts(listed.accounts, pluginCreds, {
          activeSource,
          activePluginUid,
          aliases: readAccountAliases(),
          order: readAccountOrder(),
          hidden: readHiddenAccounts(),
          archiveEntries,
        });
        // 放回的账号若之前被当作归档-only 算过，重新按 live 列表合并（避免同一号两处显示）。
        archivedAccounts = mergeArchivedAccounts(listed.accounts, archiveEntries, readAccountAliases());
        if (quotaAccounts && Array.isArray(listed.accounts)) {
          applyQuotaAllToAccounts(listed.accounts, quotaAccounts, { setNullOnMissing: true });
          annotateAccountUpstreamHealth(listed.accounts, quotaAccounts);
          if (alive?.body?.accountHealth) {
            const { authedUids, positiveUids } = quotaEvidence(quotaAccounts);
            annotateAccountsHealth(listed.accounts, alive.body.accountHealth, Date.now(), { authedUids, positiveUids });
          }
        }
      }
    } catch (error) {
      console.warn(`隐藏账号可见性对账失败（不影响账号列表）：${error?.message || error}`);
    }
        }
      } catch (error) {
        /*
         * 附加信息拿不到 = 少一列数据，不是接口失败。
         * 记一行日志便于排查，但**绝不能**让它变成 500 ——
         * 面板的账号表会因为一行"积分包"而整块消失。
         */
        console.warn(`账号积分包附加失败（不影响账号列表）：${error?.message || error}`);
      }
      /*
       * 单桥场景下若桥自身使用插件凭据，仍保留展示层兜底；
       * 独立桥（scopedBridge）的数据源本就只有本桥那一份凭据，无需再过滤。
       */
      if (!scopedBridge && bridgePoolHealth?.auth?.source === 'plugin' && Array.isArray(listed?.accounts)) {
        const pluginAccounts = listed.accounts.filter((a) => a && (a.source === 'plugin' || a.hasPlugin));
        if (pluginAccounts.length) listed = { ...listed, accounts: pluginAccounts };
      }
      const poolCfg = effectivePoolConfig();
      const poolExcludedSet = new Set(poolCfg.excludedUids || []);
      const ep = String(bridgePoolHealth?.auth?.endpoint || '');
      const activeReg = ep ? (/workbuddy\.ai|codebuddy\.ai/i.test(ep) ? 'global' : 'cn') : '';
      const primaryUid = String(bridgePoolHealth?.auth?.userId || '');
      const poolBodyRef = bridgePoolHealth?.pool || null;
      const poolSummary = computePoolQuotaSummary({
        activeRegion: activeReg,
        primaryUid,
        accountHealth: bridgePoolHealth?.accountHealth || null,
        bridgePool: poolBodyRef,
      });
      if (Array.isArray(listed?.accounts)) {
        for (const row of listed.accounts) {
          const u = String(row.userId || row.account || '');
          const rule = u ? poolCfg.rules?.[u] : null;
          row.poolTier = rule?.tier || (u && poolExcludedSet.has(u) ? 'exclude' : 'auto');
          row.poolWeight = rule?.weight || 1;
          row.poolReserve = rule?.reserve || 0;
          row.poolExcluded = row.poolTier === 'exclude';
          row.inPool = Boolean(u && !row.poolExcluded && row.usable !== false && row.available !== false && row.authInvalid !== true && !row.health?.excludedBy && row.hidden !== true);
          if (u && poolBodyRef?.dispatchCounts?.[u] != null) row.poolDispatches = Number(poolBodyRef.dispatchCounts[u]) || 0;
          if (u && poolBodyRef?.activeInflight?.[u] != null) row.poolInflight = Number(poolBodyRef.activeInflight[u]) || 0;
          const pInfo = u ? poolSummary.priorityByUid?.[u] : null;
          if (pInfo) {
            row.poolPriorityRank = pInfo.rank;
            row.poolPriorityReason = pInfo.reason;
            row.poolCapacity = pInfo.capacity;
            row.poolRemain = pInfo.remain;
            row.poolAllocatable = pInfo.allocatable;
            row.belowReserve = pInfo.belowReserve;
            row.expiringRemain = pInfo.expiringRemain;
            row.expiringDays = pInfo.daysLeft;
          }
        }
      }
      sendJson(res, 200, {
        ...listed,
        pool: poolSummary,
        quotaByUid: buildQuotaByUidMap(quotaAccounts),
        archivedAccounts,
        archive: archiveMeta,
        pin: {
          followedDesktop: pin.changed === true,
          reason: pin.reason || '',
          restarted: correction.restarted === true,
          error: correction.error || null,
        },
      });
      return;
    }

    // ── 插件登录（第二条凭据来源）─────────────────────────────────────
    // 与插件面板走同一套桥端点；响应里不含任何令牌。
    if (route === '/api/login' && req.method === 'GET') {
      try {
        const [source, creds] = await Promise.all([bridgeAuthSource(), bridgeAuthCredentials()]);
        sendJson(res, 200, {
          ok: true,
          ...source,
          configuredSource: creds.configuredSource,
          credentials: Array.isArray(creds.credentials) ? creds.credentials : [],
        });
      } catch (err) {
        sendJson(res, 200, { ok: false, error: String(err?.message || err), credentials: [] });
      }
      return;
    }

    if (route === '/api/login/start' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        const started = await bridgeDeviceStart(
          body?.region === 'global' ? 'global' : 'cn',
          { open: body?.open === true },
        );
        sendJson(res, 200, { ok: true, ...started });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 200, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (route === '/api/login/poll' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        if (!body?.state) return sendJson(res, 400, { ok: false, error: 'state is required' });
        const result = await bridgeDevicePoll(String(body.state));
        if (result?.status === 'ready') invalidateQuotaCache();
        sendJson(res, 200, result);
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 200, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (route === '/api/login/cancel' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        sendJson(res, 200, { ok: true, ...(await bridgeDeviceCancel(String(body?.state || ''))) });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 200, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (route === '/api/login/active' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        if (!body?.uid) return sendJson(res, 400, { ok: false, error: 'uid is required' });
        const result = await bridgeAuthActive(String(body.uid));
        invalidateQuotaCache();
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 200, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (route === '/api/login/logout' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        if (!body?.uid) return sendJson(res, 400, { ok: false, error: 'uid is required' });
        const result = await bridgeAuthLogout(String(body.uid));
        invalidateQuotaCache();
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 200, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (route === '/api/login/source' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        const target = String(body?.source || 'auto');
        /*
         * 设置成当前已经是同一来源时直接按成功返回：桥的 setSourcePreference
         * 只要检测到 WORKBUDDY_CREDENTIAL_SOURCE 锁定，连写成原值都会报错；
         * 面板「切到插件凭据」在锁定为 plugin 时会先改 active 再写来源，
         * 于是明明已经切过去却显示失败。这里对同值做幂等成功。
         */
        const current = await bridgeAuthSource().catch(() => null);
        if (current && String(current.configured || '') === target) {
          invalidateQuotaCache();
          sendJson(res, 200, { ok: true, ...current, unchanged: true });
          return;
        }
        const result = await bridgeSetAuthSource(target);
        invalidateQuotaCache();
        sendJson(res, 200, { ok: true, ...result });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 200, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (route === '/api/account/switch' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        const rawFile = typeof body?.file === 'string' && body.file
          ? body.file
          : (typeof body?.uid === 'string' && body.uid ? `plugin:${body.uid.trim()}` : '');
        if (!rawFile) throw new Error('缺少 file');

        const result = await switchAccount(rawFile, { forceDesktop: body?.forceDesktop === true });
        if (result.switched) {
          /* 多桥：把切号后的有效登录文件回写到当前桥实例，避免下次重启回到旧账号 */
          try {
            const reg = multiBridge.readRegistry();
            const active = reg.instances.find((x) => x.id === reg.activeId);
            if (active) {
              const h = await fetch(`http://127.0.0.1:${active.port}/health`, {
                headers: { Authorization: `Bearer ${config.bridge.token}` },
                signal: AbortSignal.timeout(2000),
              }).then((r) => r.json()).catch(() => null);
              const eff = h?.effective?.authFile || h?.authFile || '';
              if (eff && existsSync(eff)) {
                active.authFile = eff;
                multiBridge.writeRegistry(reg);
              }
            }
          } catch { /* 同步失败不影响切号结果 */ }
        }
        sendJson(res, result.switched ? 200 : 500, result);
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { switched: false, error: err.message });
      }
      return;
    }

    /*
     * 给账号起个自定义名字（**只影响显示**，不碰任何凭据文件）。
     *
     * `file` 用登录文件名，与 `/api/account/switch` 同一套校验：必须是列举结果里的
     * 那一个，避免构造任意路径。**键由服务端现读文件决定**（uin → userId → 文件名）——
     * 让客户端传键，就等于让它决定"这个名字属于哪个账号"，换号后会贴错。
     */
    if (route === '/api/account/alias' && req.method === 'POST') {
      try {
        const { file, alias } = JSON.parse(await readBody(req));
        if (typeof file !== 'string' || !file) throw new Error('缺少 file');
        if (alias !== undefined && alias !== null && typeof alias !== 'string') {
          throw new Error('alias 必须是字符串（留空 = 恢复默认显示）');
        }
        let aliasKey = '';
        if (file.startsWith('plugin:')) {
          const uid = file.slice('plugin:'.length).trim();
          const [credsRes, archRes] = await Promise.all([
            bridgeAuthCredentials().catch(() => null),
            bridgeAccountsArchive().catch(() => null),
          ]);
          const hitCred = (Array.isArray(credsRes?.credentials) ? credsRes.credentials : []).find((c) => String(c?.uid || '') === uid);
          if (!hitCred) throw new Error(`未知账号：${file}`);
          const arch = (Array.isArray(archRes?.accounts) ? archRes.accounts : []).find((a) => String(a?.uid || '') === uid);
          aliasKey = String(arch?.uin || uid).trim();
        } else {
          // alias 也按**未折叠**列表校验：旧页面可能拿着被合并掉的那份快照文件名来改名，
          // 键由服务端现读该文件决定（同一账号自然得到同一个键），结果是对的。
          const listed = await listAccountFiles();
          const hit = listed.accounts.find((a) => a.name === file);
          if (!hit) throw new Error(`未知账号：${file}`);
          aliasKey = hit.aliasKey || '';
        }
        if (!aliasKey) throw new Error('这个账号读不出标识（uin），无法命名');
        const accountAliases = writeAccountAlias(aliasKey, alias ?? '');
        sendJson(res, 200, {
          ok: true,
          key: aliasKey,
          alias: accountAliases[aliasKey] || '',
          accountAliases,
        });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    /*
     * 账号列表的自定义顺序（**只影响显示顺序**）。
     *
     * 收的是**整个顺序数组**，不是"把 A 移到 B 前面"这种指令：前端手里就有完整列表，
     * 直接给结果，两边不会因为各算一套插入规则而对不上。服务端只接受**列举结果里
     * 真实存在**的文件名，其余丢弃 —— 不让这个接口变成往 `.state.json` 里塞任意字符串的口子。
     */
    if (route === '/api/account/order' && req.method === 'POST') {
      try {
        const { order } = JSON.parse(await readBody(req));
        if (!Array.isArray(order)) throw new Error('order 必须是数组');
        const [listed, credsRes] = await Promise.all([
          listAccounts(),
          bridgeAuthCredentials().catch(() => null),
        ]);
        const known = new Set(listed.accounts.map((a) => a.name));
        for (const c of Array.isArray(credsRes?.credentials) ? credsRes.credentials : []) {
          if (c?.uid) known.add(`plugin:${String(c.uid).trim()}`);
        }
        const clean = order.filter((f) => typeof f === 'string' && known.has(f));
        sendJson(res, 200, { ok: true, order: writeAccountOrder(clean) });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    /*
     * 隐藏 / 恢复一个账号 —— **只写我们自己的 `.state.json`，不碰登录目录里的文件**。
     *
     * 为什么不删文件：那份 `.info` 就是 WorkBuddy 客户端的登录态，我们只是它的读者
     * （见 `docs/SECURITY.md` 的硬约束）。删掉等于把人家的客户端登出，不可逆 ——
     * 不该由一个"整理列表"的按钮触发。隐藏随时可恢复。
     */
    if (route === '/api/account/hidden' && req.method === 'POST') {
      try {
        const { file, hidden } = JSON.parse(await readBody(req));
        if (typeof file !== 'string' || !file) throw new Error('缺少 file');
        if (typeof hidden !== 'boolean') throw new Error('hidden 必须是布尔值');
        if (file.startsWith('plugin:')) {
          const uid = file.slice('plugin:'.length).trim();
          const [credsRes, alive] = await Promise.all([
            bridgeAuthCredentials().catch(() => null),
            bridgeHealth(1200).catch(() => null),
          ]);
          const hitCred = (Array.isArray(credsRes?.credentials) ? credsRes.credentials : []).find((c) => String(c?.uid || '') === uid);
          if (!hitCred) throw new Error(`未知账号：${file}`);
          const isEff = alive?.running === true
            && alive.body?.auth?.source === 'plugin'
            && String(alive.body?.auth?.userId || '') === uid;
          if (hidden && isEff) throw new Error('当前生效中的账号不能隐藏，请先切换到别的账号');
          const expMs = hitCred.expiresAt ? Date.parse(String(hitCred.expiresAt)) : 0;
          const wasUsable = !(Number.isFinite(expMs) && expMs > 0 && expMs <= Date.now());
          const list = writeAccountHidden(file, hidden, { usable: wasUsable });
          sendJson(res, 200, { ok: true, hidden: list, files: [file] });
          return;
        }
        const listed = await listAccountFiles();
        const hit = listed.accounts.find((a) => a.name === file);
        if (!hit) throw new Error(`未知账号：${file}`);
        /*
         * 列表是"一个账号一行"（同一号的几份登录文件由 lib/diagnostics.mjs 合并），
         * 但 `.state.json` 里的隐藏清单应按**原始登录文件名**记（不能写展示名：
         * `workbuddy-desktop.info（.workbuddy\auth）` 这种带目录后缀的字符串不是任何
         * 账号标识，换一个目录/版本就对不上了）。所以这里取 `fileName`。
         */
        const groups = listed.accounts
          .filter((a) => (a.aliasKey || a.name) === (hit.aliasKey || hit.name));
        /*
         * **当前生效中的那个不允许隐藏**：它正被桥用来读凭据，藏起来只会让用户在列表里
         * 找不到自己正在用的账号。要停用它得先切到别的账号。
         * 按**整组**判断：一次操作会把同组的所有原始文件都写进隐藏清单 —— 只看 hit
         * 这一份的话，同组另一份文件正是当前生效文件时会被一起隐藏。
         */
        if (hidden && (hit.active || groups.some((a) => a.active))) {
          throw new Error('当前生效中的账号不能隐藏，请先切换到别的账号');
        }
        const group = [...new Set(groups.map((a) => a.fileName || a.name))];
        /*
         * 隐藏时记下「当时它是否可用」：
         *   - 手动隐藏一个正在可用的号 → 下次轮询不能立刻把它放回来；
         *   - 隐藏时本来就不可用（或旧版本遗留无记录）→ 一旦恢复可用自动取消隐藏。
         */
        const now = Date.now();
        const wasUsable = groups.some((a) => a.usable === true
          && (Number(a.remainingMs) > 0 || Number(a.expiresAt) > now));
        let list = writeAccountHidden(group[0] || file, hidden, { usable: wasUsable });
        for (const name of group.slice(1)) list = writeAccountHidden(name, hidden, { usable: wasUsable });
        sendJson(res, 200, { ok: true, hidden: list, files: group });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    /*
     * ── 账号存档 / 恢复 / 重建 ──────────────────────────────────────────
     *
     * `GET  /api/account/archive`   存档清单（不含令牌）
     * `POST /api/account/archive`   立刻扫一遍登录目录并保存
     * `POST /api/account/restore`   把存档里的某份放回登录目录 → `{key, file?}`
     * `POST /api/account/rebuild`   用插件凭据反向重建登录快照 → `{uid?}`
     *
     * 为什么要有这一组：客户端**换号**时用新账号原地覆盖 `workbuddy-desktop.info`，
     * 被覆盖的账号在磁盘上没有第二份（只有「登出」才留快照）。这组接口是
     * 「账号不见了」时唯一能把它找回来的路径 —— 不需要用户去客户端里重登。
     *
     * 全部是管理面动作（会写登录目录），所以只挂在控制台默认的本地回环上。
     */
    if (route === '/api/account/archive') {
      try {
        if (req.method === 'POST') {
          const body = await bridgeAccountsArchiveSweep();
          sendJson(res, 200, { ok: true, ...body });
          return;
        }
        const body = await bridgeAccountsArchive();
        sendJson(res, 200, { ok: true, ...body });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (route === '/api/account/restore' && req.method === 'POST') {
      try {
        const { key, file } = JSON.parse(await readBody(req));
        const id = typeof key === 'string' ? key.trim() : '';
        if (!id) throw new Error('缺少 key（账号 uid / uin）');
        const body = await bridgeAccountsRestore(id, typeof file === 'string' ? file : undefined);
        /*
         * 放回去的是一份**新快照**：账号相关的缓存（积分、体检、桥的账号钉住）
         * 都可能已经按"这个号不在"算过，必须作废重取，否则页面还是看不见它。
         */
        invalidateQuotaCache();
        await reconcileAccountPin().catch(() => {});
        sendJson(res, 200, { ok: true, ...body });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (route === '/api/account/safe-switch' && req.method === 'GET') {
      try {
        sendJson(res, 200, await safeSwitchState.get());
      } catch (err) {
        sendJson(res, 500, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (route === '/api/account/safe-switch' && req.method === 'POST') {
      try {
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) : {};
        const edition = typeof body?.edition === 'string' ? body.edition : 'cn';
        const result = await prepareDesktopSafeSwitch({
          edition,
          closeClient: body?.closeClient !== false,
          relaunchClient: body?.relaunchClient !== false,
        }, {
          onArchiveSweep: async () => {
            try { await bridgeAccountsArchiveSweep(); } catch { /* 桥未跑不阻塞 */ }
          },
        });
        if (result.ok) {
          try { await bridgeAccountsArchiveSweep(); } catch { /* 刷新快照索引 */ }
          // 换号准备会关闭/重启客户端：版本运行态缓存立刻作废，并后台重读
          safeSwitchState.clear();
          void safeSwitchState.warm();
        }
        sendJson(res, result.ok ? 200 : 400, result);
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { ok: false, error: String(err?.message || err) });
      }
      return;
    }

    if (route === '/api/account/rebuild' && req.method === 'POST') {
      let parsed;
      try {
        const raw = await readBody(req);
        parsed = raw ? JSON.parse(raw) : {};
      } catch (err) {
        /*
         * 解析失败不能当 `{}`：uid 变空会触发「按插件凭据重建全部缺失快照」的批量操作。
         */
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { ok: false, error: err instanceof SyntaxError ? '请求体不是合法 JSON' : String(err?.message || err) });
        return;
      }
      try {
        const uid = typeof parsed?.uid === 'string' ? parsed.uid.trim() : '';
        const body = await bridgeAccountsRebuild(uid || undefined);
        if (body?.ok) {
          invalidateQuotaCache();
          await reconcileAccountPin().catch(() => {});
        }
        sendJson(res, 200, { ok: body?.ok !== false, ...body });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    if (route === '/api/account/health') {
      if (req.method !== 'POST') { sendJson(res, 405, { ok: false, error: 'POST only' }); return; }
      try {
        const parsed = await readBody(req).then((raw) => (raw ? JSON.parse(raw) : {})).catch(() => ({}));
        const action = String(parsed?.action || '');
        if (action === 'probe') {
          const uid = typeof parsed?.uid === 'string' ? parsed.uid.trim() : '';
          if (!uid) { sendJson(res, 400, { ok: false, error: 'uid is required' }); return; }
          const out = await bridgeAccountProbe({ uid, model: typeof parsed?.model === 'string' ? parsed.model : '', ...(parsed?.inputTokens ? { inputTokens: parsed.inputTokens } : {}), ...(parsed?.confirmCharged === true ? { confirmCharged: true } : {}) }).catch((e) => ({ ok: false, error: e?.message || String(e), status: e?.status || 502 }));
          sendJson(res, 200, out);
          return;
        }
        if (action === 'reset') {
          const uid = typeof parsed?.uid === 'string' ? parsed.uid.trim() : '';
          const r2 = await fetch(config.bridge.url + '/v1/accounts/health', { method: 'POST', headers: { Authorization: 'Bearer ' + config.bridge.token, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'reset', ...(uid ? { uid } : {}) }), signal: AbortSignal.timeout(8000) }).then((r) => r.json()).catch(() => ({ ok: false, error: 'bridge unavailable' }));
          sendJson(res, 200, r2);
          return;
        }
        if (action === 'vault') {
          const out = await bridgeAccountsVault().catch((e) => ({ ok: false, error: e?.message || String(e) }));
          sendJson(res, 200, out);
          return;
        }
        if (action === 'list') {
          const out = await bridgeAccountsHealth().catch((e) => ({ ok: false, error: e?.message || String(e) }));
          sendJson(res, 200, out);
          return;
        }
        if (action === 'maintain') {
          const r2 = await fetch(config.bridge.url + '/v1/accounts/health', { method: 'POST', headers: { Authorization: 'Bearer ' + config.bridge.token, 'content-type': 'application/json' }, body: JSON.stringify({ action: 'maintain' }), signal: AbortSignal.timeout(90000) }).then((r) => r.json()).catch(() => ({ ok: false, error: 'bridge unavailable' }));
          sendJson(res, 200, r2);
          return;
        }
        sendJson(res, 400, { ok: false, error: 'unknown action' });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
      return;
    }

    // 自动签到的开关（R11.1）。写 .state.json 的 checkin.auto；
    // **桥侧要重启桥才生效**，这里只负责控制台侧与下次启动时的注入。
    if (route === '/api/checkin/settings' && req.method === 'POST') {
      try {
        const { auto } = JSON.parse(await readBody(req));
        if (typeof auto !== 'boolean') throw new Error('auto 必须是布尔值');
        sendJson(res, 200, { saved: true, checkin: writeCheckinState({ auto }) });
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { saved: false, error: err.message });
      }
      return;
    }

    if (route === '/api/checkin') {
      const isPost = req.method === 'POST';
      const refresh = req.method === 'GET' && url.searchParams.get('refresh') === '1';
      // 普通 GET：只读缓存 + 本地 /health / state，绝不触上游。
      if (!isPost && !refresh) {
        const health = await bridgeHealth(2000);
        const local = checkinViewWithBridge(health.body?.autoCheckin);
        const currentUid = String(health.body?.auth?.userId || '');
        const accountChanged = Boolean(checkinCache.uid && currentUid && checkinCache.uid !== currentUid);
        if (!checkinCache.value || accountChanged) {
          sendJson(res, 200, {
            ok: false,
            cached: false,
            cacheMiss: true,
            error: accountChanged
              ? '账号已切换，签到状态缓存已失效；请显式刷新（GET /api/checkin?refresh=1）'
              : '尚无签到状态缓存；请显式刷新（GET /api/checkin?refresh=1）或 POST 签到',
            status: null,
            checkin: local,
          });
          return;
        }
        sendJson(res, 200, {
          ...checkinCache.value,
          cached: true,
          cacheAt: checkinCache.at,
          checkin: local,
        });
        return;
      }
      try {
        // 注意别把这里命名成 res —— 那会遮蔽 HTTP 响应对象
        const upstream = await fetch(`${config.bridge.url}/v1/checkin`, {
          method: isPost ? 'POST' : 'GET',
          headers: { Authorization: `Bearer ${config.bridge.token}` },
          signal: AbortSignal.timeout(30000),
        });
        const body = await upstream.json().catch(() => ({ ok: false, error: `HTTP ${upstream.status}` }));
        // 领取成功后余额会变，缓存必须失效，否则页面还显示旧的积分
        if (isPost) {
          invalidateQuotaCache();
          invalidateCheckinAccountsCache();
          // 手动签到也记一笔：面板上的「上次尝试」要能区分自动 / 手动
          const s = body && body.status;
          writeCheckinState({
            lastAt: Date.now(),
            lastResult: body && body.ok ? (body.already ? 'already' : 'ok') : 'error',
            lastError: body && body.ok ? null : String((body && body.error) || '签到失败').slice(0, 200),
            lastSource: 'manual',
          });
          if (s && s.active === false) {
            writeCheckinState({ lastResult: 'no-activity', lastError: null });
          }
        }
        // 把本地运行时状态一起带上，页面据此显示开关与「上次自动尝试」。
        // 「上次自动尝试」的**真实来源是桥**（签到由桥独占），所以要把桥上报的
        // autoCheckin 合并进来 —— 否则面板永远显示不出桥做过的事。
        // 这是本地 /health 调用（不打上游），代价可忽略。
        const health = await bridgeHealth(2000);
        const local = checkinViewWithBridge(health.body?.autoCheckin);
        const cacheable = upstream.ok && body && body.ok !== false;
        if (cacheable) {
          checkinCache = { at: Date.now(), value: { ...body }, uid: String(health.body?.auth?.userId || '') };
        }
        const payload = { ...body, checkin: local };
        if (cacheable) {
          payload.cached = false;
          payload.cacheAt = checkinCache.at;
        }
        sendJson(res, upstream.ok ? 200 : upstream.status, payload);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err.message || err), checkin: readCheckinState() });
      }
      return;
    }

    /*
     * 本机各账号的签到（只读 / 全部领取）。
     *
     * ## 为什么控制台需要它
     *
     * 原先这一页只有「当前账号」的签到状态，而本机常常登着 3–4 个号。用户真正
     * 想做的是「一次把今天能领的都领了」—— 只签当前账号等于每次都要手动切号
     * 再点一次。dsh 面板早就有这张表（`/workbuddy/checkin/accounts`），控制台
     * 一直没有，属于同一件事的两个前端只做了一个。
     *
     * 桥的两个端点都是**管理面**（会枚举本机所有账号身份、`/all` 会给每个账号
     * 各发一次领取），所以桥侧只接受 local 令牌；控制台本身不带桥令牌以外的
     * 凭据，透传时必须带上本地令牌 —— `bridgeFetch` 已经统一做了。
     *
     * 红线不变：**只读登录文件、只做签到，不参与模型请求路由**（仍然是单账号
     * 供给）。只读状态查询在桥侧按小并发拉取（各账号独立，输出顺序不变）；
     * 领取（POST）保持逐账号串行，避免有副作用的操作撞上游限流。
     */
    if (route === '/api/checkin/accounts' || route === '/api/checkin/all') {
      const claim = route === '/api/checkin/all';
      if (claim && req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: 'POST only' });
        return;
      }
      if (!claim && req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'GET only' });
        return;
      }
      // 只读状态 15 秒内复用：按桥端口分桶，避免切桥后把上一座桥的签到表发给另一座桥
      const cacheKey = config.bridge.port;
      const cachedCheckin = checkinAccountsCache.get(cacheKey);
      if (!claim && cachedCheckin && Date.now() - cachedCheckin.at < CHECKIN_ACCOUNTS_TTL_MS) {
        sendJson(res, 200, cachedCheckin.value);
        return;
      }
      try {
        const upstream = await fetch(`${config.bridge.url}/v1${route.slice(4)}`, {
          method: claim ? 'POST' : 'GET',
          headers: { Authorization: `Bearer ${config.bridge.token}` },
          signal: AbortSignal.timeout(claim ? 120_000 : 60_000),
        });
        const body = await upstream.json().catch(() => ({ ok: false, error: `HTTP ${upstream.status}` }));
        if (claim && body && body.ok) {
          /* 领到了钱：余额缓存必须失效，否则页面还显示旧的积分 */
          invalidateQuotaCache();
          const totals = body.totals || {};
          writeCheckinState({
            lastAt: Date.now(),
            lastResult: Number(totals.claimed) > 0 ? 'ok' : (Number(totals.already) > 0 ? 'already' : 'ok'),
            lastError: Number(totals.failed) > 0 ? '有账号领取失败' : null,
            lastSource: 'manual',
          });
          invalidateCheckinAccountsCache();
          invalidateCheckinCache();
        }
        if (!claim && upstream.ok && body && body.ok !== false) {
          checkinAccountsCache.set(cacheKey, { at: Date.now(), value: body });
        }
        sendJson(res, upstream.ok ? 200 : upstream.status, body);
      } catch (err) {
        sendJson(res, 502, { ok: false, error: String(err.message || err), accounts: [] });
      }
      return;
    }

    /*
     * 模型输出速度测速（tokens/second）。
     *
     * ## 为什么控制台也做
     *
     * 用户选模型时只能看倍率与上下文窗口，而**输出速度才是决定总耗时的那一项**
     * （dsh 把模型当子代理并发跑、每个还要多轮往返，便宜的慢模型可能比贵的
     * 快模型更费总时间）。dsh 面板早就有这个按钮，控制台作为「看数据的地方」
     * 反而没有 —— 而恰恰是在控制台对比几十个模型时最需要这一列。
     *
     * ## 三条纪律（与桥、插件一致）
     *
     *   1. **必须显式触发**：每次三趟测量花 0.01–0.15 积分，任何自动跑的设计
     *      都是让用户在不知情的情况下付费；
     *   2. **结果不落盘**：这是"眼下这个模型多快"的读数，不是账本；落盘会造出
     *      第二份数据，与上游实际状态可能不一致（桥侧有 30 分钟内存缓存）；
     *   3. **失败不撒谎**：桥回的 `sample.reason` 原样透传，界面据此说清是
     *      「三次都失败」还是「上游没回报用量」，而不是显示一个破折号。
     */
    if (route === '/api/tps') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { ok: false, error: 'GET only' });
        return;
      }
      const model = String(url.searchParams.get('model') || '').trim();
      if (!model) {
        sendJson(res, 400, { ok: false, error: '缺少 model' });
        return;
      }
      const refresh = url.searchParams.get('refresh') === '1' ? '&refresh=1' : '';
      try {
        const upstream = await fetch(
          `${config.bridge.url}/v1/tps?model=${encodeURIComponent(model)}${refresh}`,
          {
            headers: { Authorization: `Bearer ${config.bridge.token}` },
            /*
             * 三趟测量 + 每趟最长 256 token 输出；桥侧自己还有 150 秒上限，
             * 这里给的预算必须**大于**它（否则控制台先超时、桥还在付钱测）。
             */
            signal: AbortSignal.timeout(180_000),
          },
        );
        const body = await upstream.json().catch(() => ({ ok: false, error: `HTTP ${upstream.status}` }));
        sendJson(res, upstream.ok ? 200 : upstream.status, body);
      } catch (err) {
        const timeout = err?.name === 'TimeoutError' || err?.name === 'AbortError';
        sendJson(res, 502, {
          ok: false,
          error: timeout ? '测速超时（桥仍在测量，稍后再试可读到缓存结果）' : String(err.message || err),
        });
      }
      return;
    }

    if (route === '/api/probe' && req.method === 'POST') {
      try {
        const body = JSON.parse(await readBody(req));
        const { model, inputTokens } = body || {};
        if (typeof model !== 'string' || !model) throw new Error('缺少 model');
        /*
         * `inputTokens` 可选：不传就用默认档。
         *
         * 体检必须发**真实体积**才能回答"我这个长对话能不能过"（上游按体积
         * 限流）。档位由 `resolveProbeInputTokens()` 归一 —— 传 25000 会按
         * 20000 跑，而不是报错：这是诊断动作，能跑出结果比让人先改配置有用。
         */
        sendJson(res, 200, await probeModel(model, { inputTokens }));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { model: null, ok: false, error: err.message });
      }
      return;
    }

    if (route === '/api/chat' && req.method === 'POST') {
      // 「对话测试」的历史**不自动裁剪**，聊久了请求体就会超 512KB 上限。
      // 这条路径原来是直接 `readBody` 往外抛、由外层 catch 成 500 —— 而那时
      // socket 已经被 destroy，客户端只看到 `Connection was reset`，
      // 完全不知道发生了什么（实测 curl: (56)）。这里单独接住，回明确的 413。
      let raw;
      try {
        raw = await readBody(req);
      } catch (e) {
        if (e.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        throw e;
      }
      let chatBody;
      try {
        chatBody = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { error: '请求体不是合法 JSON' });
        return;
      }
      await proxyChat(req, res, chatBody);
      return;
    }

    if (route === '/api/register' && req.method === 'POST') {
      try {
        const { models } = JSON.parse(await readBody(req));
        sendJson(res, 200, writeRegistration(models));
      } catch (err) {
        if (err.code === 'BODY_TOO_LARGE') return bodyTooLarge(req, res);
        sendJson(res, 400, { saved: false, error: err.message });
      }
      return;
    }

    serveStatic(res, route);
  } catch (err) {
    sendJson(res, 500, { error: String(err.message || err) });
  }
}

const server = createServer((req, res) => {
  let port = null;
  let inst = null;
  try {
    const reg = readBridgeRegistry();
    const wanted = Number(req.headers['x-wb-bridge-id'] || reg.activeId) || 1;
    inst = reg.instances.find((x) => x.id === wanted) || reg.instances[0];
    port = inst ? inst.port : realBridgeConfig.port;
  } catch { /* 读注册表失败时退回默认桥 */ }
  return bridgeScope.run({ port, id: inst?.id ?? null, scoped: inst ? multiBridge.isScopedInstance(inst) : false }, () => handleConsoleRequest(req, res));
});

/** 用系统默认浏览器打开地址（仅 启动.cmd 会开启这个行为）。 */
function openBrowser(url) {
  const table = {
    win32: ['cmd', ['/c', 'start', '', url]],
    darwin: ['open', [url]],
  };
  const [file, args] = table[process.platform] || ['xdg-open', [url]];
  try {
    const child = spawn(file, args, { detached: true, stdio: 'ignore', windowsHide: true });
    child.on('error', () => { /* 打不开浏览器不影响服务本身 */ });
    child.unref();
  } catch {
    /* 同上 */
  }
}

function normalizeQuotaPackageList(packageList) {
  if (!Array.isArray(packageList)) return [];
  return packageList.map((p) => ({
    name: typeof p?.name === 'string' ? p.name : '',
    remain: Number(p?.remain) || 0,
    size: Number(p?.size) || 0,
    monthly: p?.monthly === true,
    ...(p?.expiresAt ? { expiresAt: String(p.expiresAt) } : {}),
  }));
}

/**
 * 将 `/v1/quota/all` 返回的余额与真实套餐明细合并到账号数组。
 * 保留真实 `packageList`（含 `monthly` 与 `expiresAt`），使优先级排序和账号列表都能用到精准临期数据。
 */
function applyQuotaAllToAccounts(accounts, quotaRows, { setNullOnMissing = false } = {}) {
  if (!Array.isArray(accounts) || !Array.isArray(quotaRows)) return;
  const byUid = new Map(quotaRows.filter((r) => r && r.uid).map((r) => [String(r.uid), r]));
  for (const a of accounts) {
    if (!a || typeof a !== 'object') continue;
    const id = String(a.userId || a.account || '');
    const row = id ? byUid.get(id) : null;
    if (!row) continue;
    if (typeof row.total === 'number') {
      a.balance = row.total;
      const hasList = Array.isArray(row.packageList);
      const pkgs = hasList ? normalizeQuotaPackageList(row.packageList) : [];
      a.quota = {
        packages: pkgs.length > 0
          ? pkgs
          : (hasList && row.total <= 0 ? [] : [{ remain: row.total, size: row.total, monthly: false }]),
      };
      if (hasList) a.quotaPackages = pkgs;
    } else if (setNullOnMissing) {
      /* 读不到：明确给 null，前端据此显示破折号 */
      a.balance = null;
    }
    if (row.error) a.balanceError = String(row.error).slice(0, 160);
  }
}

/**
 * 构建 `uid -> 余额与套餐` 索引，供插件凭据行等无桌面条目直接展示细粒度套餐。
 */
function buildQuotaByUidMap(quotaRows) {
  /** @type {Record<string, { total: number | null, unlimited?: boolean, packages: ReturnType<typeof normalizeQuotaPackageList>, error?: string }>} */
  const out = {};
  if (!Array.isArray(quotaRows)) return out;
  for (const row of quotaRows) {
    const uid = row?.uid ? String(row.uid) : '';
    if (!uid) continue;
    const total = typeof row.total === 'number' ? row.total : null;
    const unlimited = row.unlimited === true || (total !== null && total < 0);
    out[uid] = {
      total,
      ...(unlimited ? { unlimited: true } : {}),
      packages: normalizeQuotaPackageList(row.packageList),
      ...(row.error ? { error: String(row.error).slice(0, 160) } : {}),
    };
  }
  return out;
}

/**
 * `/api/overview` 下发的积分块裁剪：保留首尾两条快照，丢掉中间的历史明细。
 *
 * 为什么能剪：`/api/overview` 每 20 秒被控制台轮询一次，而控制台前端**不消费**
 * `quota.history`（插件面板的「账实核对」走 `/workbuddy/quota` 自己的接口，仍拿
 * 完整历史）。真实数据 7 天快照约 763 条 ≈ 1.4MB —— 占整份 overview 响应体积的
 * 99%，却对页面显示没有任何作用：白占桥→控制台→浏览器的序列化、传输与解析。
 * 首尾两条足以让任何需要「余额变化 = 最早 − 最新」的消费方算出差额。
 */
export function quotaForOverview(quota) {
  // 与插件 `/workbuddy/status` 共用同一份裁剪口径（dsh-plugin/lib/quota-view.mjs），
  // 保留导出名给既有调用/测试。
  return compactQuotaHistory(quota);
}

/**
 * 这个文件**被当作程序运行时**才起服务（`node dashboard/server.mjs`）。
 *
 * 为什么要这道门：`stopBridgeAndWait` 是导出给自测用的，而"import 就跑
 * `server.listen`"会让测试进程多出一个永不关闭的监听 socket —— `node --test`
 * 的子进程因此**永远不会退出**，runner 只能把它判成失败（现场看不到任何断言
 * 报错，只有一个笼统的 "test failed"，极难排查）。副作用不该在 import 时发生。
 *
 * 用 `import.meta.url` 与 `process.argv[1]` 比对是零依赖的判据；`.cmd`/快捷方式
 * 直接 `node dashboard/server.mjs` 时 argv[1] 就是它自己的路径。
 * 路径在 Windows 上大小写与分隔符都可能不一致，因此先 resolve 再比对。
 */
function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return resolve(entry) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

/** 启动控制台服务（进程入口调用；测试 import 时不执行）。 */
function startConsoleServer() {
  startIdleExitWatchdog();
  startAccountFailoverWatchdog();
  // 本地增强：上游提交检查 fire-and-forget，不阻塞控制台启动（失败静默）。
  startUpstreamWatch();
  // 首屏会请求的两项系统状态（开机自启 / 桌面版本检测）在 listen 前就发起后台预热，
  // 别让第一个页面请求替 PowerShell / reg 查询冷启动买单。
  void autostartState.warm();
  void safeSwitchState.warm();
  /*
   * 端口被占用时必须给**人话**，不能让 Node 以裸栈崩掉。
   *
   * 「旧实例还在」是最常见的启动场景（插件拉起的控制台 + 用户双击 `启动.cmd`，
   * 或升级后旧进程没退），而原先没有 `server.on('error')`，用户看到的是
   * `throw er; // Unhandled 'error' event` 加一整屏 Node 内部栈 —— 完全看不出
   * "控制台已经在运行了"这件简单事实。
   */
  server.once('error', (error) => {
    const err = /** @type {NodeJS.ErrnoException} */ (error);
    if (err.code === 'EADDRINUSE') {
      console.error(`✖ 端口 ${config.dashboard.port} 已被占用 —— 控制台可能已经在运行了。`);
      console.error(`  直接打开 ${config.dashboard.url} 看看；要换端口请改 .env 的 DASHBOARD_PORT。`);
    } else if (err.code === 'EACCES') {
      console.error(`✖ 没有权限监听 ${config.dashboard.host}:${config.dashboard.port}（EACCES）。`);
      console.error('  该端口可能被系统保留或被安全软件拦截，换一个 DASHBOARD_PORT 再试。');
    } else {
      console.error(`✖ 控制台启动失败：${err.message}`);
    }
    process.exit(1);
  });
  server.listen(config.dashboard.port, config.dashboard.host, async () => {
    console.log(`WorkBuddy 控制台  ->  ${config.dashboard.url}`);
    console.log(`登录文件          ->  ${effectiveAuthFile()}`);
    const envSafety = envSafetyReport();
    if (envSafety.warning) console.warn(envSafety.warning);
    console.log(envSafety.sources);

    // 地址以实际监听结果为准（.env 里的 DASHBOARD_PORT 已生效），不再由脚本猜端口
    if (config.dashboard.openBrowser) openBrowser(config.dashboard.url);

    // 每日自动签到**不在这里做**：它由桥独占（桥是常驻的那一方）。
    // 控制台原先那条 hourly tick 每轮都要打一次上游 GET，一天 24 次纯浪费，
    // 且与桥的定时器完全重复 —— 详见 checkinViewWithBridge 的说明。

    if (!config.dashboard.autoStartBridge) {
      console.log(`桥地址            ->  ${config.bridge.url}/v1（未自动启动）`);
      console.log('仅监听回环地址，Ctrl+C 退出。');
      return;
    }

    /*
     * 上次钉住的账号快照可能已经过期（用户之后在 WorkBuddy 客户端里换了号）。
     * 先校正，再判断桥是否可复用 —— 否则会 happily 复用旧快照的桥，
     * 表现就是"重启了 dsh Web 还是旧账号"（issue #6）。
     */
    try {
      const pin = await reconcileAccountPin();
      if (pin.changed) {
        await applyAccountPinCorrection(pin);
        console.log(`账号钉住状态已校正（${pin.reason}）-> 跟随桌面端当前账号`);
      }
    } catch (err) {
      console.warn(`账号钉住状态校正失败（不影响启动）：${err.message}`);
    }

    /*
     * 桥若已在跑就直接复用；但从上一个版本升级后，端口上的进程是**旧代码**，
     * 必须按构建指纹重启一次（startBridgeAndWait 内部处理）。
     * 走同一个生命周期队列：启动期间的 HTTP 请求（页面自动刷新）可能也触发
     * 重启，两条路径不能交错。
     */
    /*
     * 桥1 一律走原生单桥启动逻辑（保留用户既有 .env / WORKBUDDY_DATA_DIR / 凭据目录）；
     * 多桥注册表只额外托管 id>1 的实例。
     */
    const result = await runBridgeLifecycle(() => startBridgeAndWait());
    if (result.started) {
      console.log(`桥地址            ->  ${config.bridge.url}/v1（${result.reused ? '已在运行，复用' : '已就绪'}，PID ${result.pid}）`);
      /* 多桥初始化：把现有单桥登记为「桥1」，并拉起注册表里的额外实例 */
      try {
        const reg = readBridgeRegistry();
        for (const inst of reg.instances) {
          if (inst.id === 1) continue;
          const r = await multiBridge.ensureInstance(inst);
          console.log(`多桥实例         -> 桥${inst.id} :${inst.port} ${r.alreadyRunning ? '复用' : (r.started ? '已启动' : '启动失败')}`);
        }
      } catch (err) {
        console.warn(`多桥初始化失败（不影响单桥）：${err.message}`);
      }
      // 概览首屏依赖的配额/凭据在后台先取一次：否则进程启动后的第一次进控制台仍要等上游计费接口
      setImmediate(() => { void warmOverviewCaches(); });
    } else {
      console.log(`桥启动失败        ->  ${result.error || result.warning || '未知原因'}`);
      console.log('可在页面上点「启动桥服务」重试。');
    }
    console.log('仅监听回环地址，Ctrl+C 退出控制台（桥会继续在后台运行）。');
  });
}

if (isMainModule()) startConsoleServer();
