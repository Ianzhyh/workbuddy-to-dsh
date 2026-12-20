/**
 * 项目根 `.env` 的读写 —— **插件与控制台共用一份**。
 *
 * ## 为什么要有这个模块
 *
 * 面板的「自动换号」开关、控制台的同名开关写的是同一个 `.env` 键。我先在
 * `dsh-plugin/lib/index.js` 里实现了 `updateProjectEnv`，然后在控制台直接调用 ——
 * 但控制台根本 import 不到那个函数，运行时会 `ReferenceError`。
 *
 * 两边各写一份也一样糟糕：`.env` 的解析规则（`export` 前缀、引号、重复键）
 * 一旦分叉，"在面板里改了、控制台看到的是旧值"会变成常态。
 *
 * 所以读写都收在这里，插件与控制台都从这里 import。
 *
 * ## 规则（与 `config.mjs` / `readProjectEnv` 保持一致）
 *
 * · 容忍 `export KEY=VALUE`（不剥掉前缀会让键名变成 "export KEY"，配置静默失效）；
 * · 去掉成对的单/双引号；
 * · **危险键（能执行代码或劫持流量/信任链）只认真实进程环境变量，`.env` 里的同名
 *   条目一律忽略、警告并给出迁移命令**（见 `ENV_ONLY_KEYS`）：`NODE_OPTIONS`/模块
 *   解析、可执行文件/安装根、代理与 TLS 信任链、上游网关地址覆盖；
 * · **用户正经配置（监听/局域网、本地令牌、凭据与数据路径、dsh 路径等）允许来自
 *   `.env`**（见 `DOTENV_SENSITIVE_KEYS`），但属于敏感配置：启动时明确警告来源、
 *   来源报告标注 `.env`（不打印值），真实进程环境变量同名时优先；
 * · 写：键已存在就地替换（位置不变），不存在追加；空值 = 删除该行；危险键拒绝写入；
 * · 重复键以最后一条为准（与 config.mjs 同一语义）；
 *   写回时就地替换第一条并移除其余重复行，结果只剩一条且值是新写的；
 * · 写入走临时文件 + rename：中途崩溃不会留下半个 `.env`。
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 危险键：只允许来自真实进程环境变量（`.env` 中的同名键会被拒绝、警告并给出迁移命令）。
 *
 * 分类依据不是“敏感程度”，而是**能否执行代码 / 加载任意模块 / 劫持流量与信任链**：
 * ① 进程运行时与解析路径（`NODE_OPTIONS`/`NODE_PATH`/`PATH`/`HOME`/`USERPROFILE` 等，
 *    可随子进程环境加载任意模块或改写配置来源）；
 * ② 可执行文件与安装根（`WORKBUDDY_APP_EXECUTABLE`/`WORKBUDDY_EXE_CANDIDATES`/
 *    `WORKBUDDY_ROOT`/`DSH_NODE_EXECUTABLE`/`DSH_RUNTIME`，可让程序启动/加载别的代码）；
 * ③ 代理与 TLS 信任链（`HTTP(S)_PROXY`/`ALL_PROXY`/`NO_PROXY`、
 *    `NODE_TLS_REJECT_UNAUTHORIZED`/`NODE_EXTRA_CA_CERTS`/`SSL_CERT_*`，可劫持或降级出站流量）；
 * ④ 上游地址覆盖（`WORKBUDDY_*_BASE`/`WORKBUDDY_LOGIN_ORIGIN`/`CODEBUDDY_ENDPOINT`/
 *    `WORKBUDDY_BRIDGE_URL`，可把带凭据/登录态的请求改发到其它主机）。
 *
 * 监听地址、本地令牌、凭据/密钥、数据路径等其他“敏感但属于用户正经配置”的键不在此列，
 * 见 `DOTENV_SENSITIVE_KEYS`：允许写在 `.env`，但启动时必须警告来源。
 */
export const ENV_ONLY_KEYS = Object.freeze([
  // 进程运行时 / 模块解析 / 系统路径
  'NODE_OPTIONS', 'NODE_PATH', 'ELECTRON_RUN_AS_NODE',
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA',
  // 可执行文件 / 安装根（会启动或加载别的代码）
  'WORKBUDDY_APP_EXECUTABLE', 'WORKBUDDY_EXE_CANDIDATES', 'WORKBUDDY_ROOT',
  // Turing SDK 原生模块目录：可让桥加载任意 .node（与可执行文件同级风险）
  'WORKBUDDY_TURING_SDK_DIR',
  'DSH_NODE_EXECUTABLE', 'DSH_RUNTIME',
  // 代理 / TLS 信任链
  'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  // 上游网关覆盖（改发请求目标）
  'WORKBUDDY_BILLING_BASE', 'WORKBUDDY_SEARCH_BASE', 'WORKBUDDY_MIORA_BASE',
  'WORKBUDDY_LOGIN_BASE', 'WORKBUDDY_LOGIN_ORIGIN', 'CODEBUDDY_ENDPOINT',
  'WORKBUDDY_BRIDGE_URL',
]);

/**
 * 敏感但允许来自 `.env` 的用户正经配置：生效，但启动时明确警告来源（不打印值）。
 *
 * 判据：不能在操作系统层面执行任意代码，也不直接改写出站请求目标/信任链；它们是
 * 产品自身文档化的配置（监听地址/局域网、本地令牌、凭据与存储选择、账号/数据/dsh 路径、
 * 客户端缓存与产物目录等）。`.env` 是明文文件、可能被共享/拷贝，所以仍要提示来源，
 * 且真实进程环境变量同名时优先。
 */
export const DOTENV_SENSITIVE_KEYS = Object.freeze([
  // 监听地址 / 局域网 / 本地令牌
  'WORKBUDDY_HOST', 'WORKBUDDY_LAN', 'WORKBUDDY_LOCAL_TOKEN',
  // 凭据 / 密钥 / 存储选择（用户自己本地配置）
  'WORKBUDDY_CREDENTIAL_KEY', 'WORKBUDDY_CLIENT_KEYS', 'CODEBUDDY_API_KEY',
  'WORKBUDDY_EXT_TOKEN', 'WORKBUDDY_BRIDGE_KEY', 'WORKBUDDY_SEARCH_BRIDGE_KEY',
  'WORKBUDDY_DEVICE_TOKEN_FILE',
  'WORKBUDDY_CREDENTIAL_SOURCE', 'WORKBUDDY_CREDENTIAL_STORE', 'WORKBUDDY_CREDENTIAL_DIR',
  // 账号 / 数据 / 缓存路径
  'WORKBUDDY_AUTH_FILE', 'WORKBUDDY_AUTH_DIR', 'WORKBUDDY_AUTH_FILE_FOLLOW',
  'WORKBUDDY_DATA_DIR', 'WORKBUDDY_STATE_FILE', 'WORKBUDDY_QUOTA_HISTORY_FILE',
  'WORKBUDDY_USAGE_FILE', 'WORKBUDDY_MEDIA_STORE_FILE', 'WORKBUDDY_ACCOUNT_HEALTH_FILE',
  'WORKBUDDY_ACCOUNT_ARCHIVE_DIR', 'WORKBUDDY_MODELS_DEFAULT_FILE',
  'WORKBUDDY_IMPORT_SCAN_CACHE',
  // 客户端缓存 / 产物目录
  'WORKBUDDY_EXE_HITS_CACHE', 'WORKBUDDY_ARTIFACT_DIR',
  // dsh 配置路径（非可执行文件 / 运行时）
  'DSH_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_BACKUP_DIR', 'DSH_INSTALL_DIR',
]);
const ENV_ONLY_SET = new Set(ENV_ONLY_KEYS.map((k) => k.toUpperCase()));
const DOTENV_SENSITIVE_SET = new Set(DOTENV_SENSITIVE_KEYS.map((k) => k.toUpperCase()));
const ALL_SENSITIVE_KEYS = Object.freeze([...new Set([...ENV_ONLY_KEYS, ...DOTENV_SENSITIVE_KEYS])]);
const REJECTED_SOURCE_LABEL = '.env（已拒绝，只接受真实环境变量）';
const DOTENV_ACTIVE_LABEL = '.env（敏感配置，已生效，进程环境变量优先）';
// 这些是操作系统本来就有的路径变量：照样拒绝 .env 覆盖，但启动来源报告不必每次
// 都把 PATH/HOME 之类列出来（除非 .env 尝试设置它们，那会进入拒绝警告）。
const BASELINE_SYSTEM_KEYS = new Set(['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']);

export function isEnvOnlyKey(key) {
  return ENV_ONLY_SET.has(String(key ?? '').trim().toUpperCase());
}

export function isDotenvSensitiveKey(key) {
  return DOTENV_SENSITIVE_SET.has(String(key ?? '').trim().toUpperCase());
}

/**
 * 解析一个 `.env` 文件并过滤掉危险键（只允许真实环境变量的那些）。
 * @returns {{ file: string, values: Record<string,string>, rejected: string[], dotenvSensitive: string[] }}
 */
export function readEnvFile(file) {
  const out = {};
  const rejected = [];
  const dotenvSensitive = [];
  if (!file || !existsSync(file)) return { file: file || '', values: out, rejected, dotenvSensitive };
  try {
    for (const rawLine of readFileSync(file, 'utf8').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const body = line.replace(/^export\s+/u, '');
      const eq = body.indexOf('=');
      if (eq <= 0) continue;
      const key = body.slice(0, eq).trim();
      let value = body.slice(eq + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"'))
        || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (isEnvOnlyKey(key)) {
        if (!rejected.includes(key)) rejected.push(key);
        continue;
      }
      if (isDotenvSensitiveKey(key) && !dotenvSensitive.includes(key)) dotenvSensitive.push(key);
      out[key] = value;
    }
  } catch { /* 读不到就当空文件：调用方都有回退值 */ }
  return { file, values: out, rejected, dotenvSensitive };
}

/**
 * 读项目根 `.env` 的详细结果（过滤后的值 + 被拒绝的危险键 + 生效的敏感配置键名）。
 * @param {string} projectRoot
 */
export function readProjectEnvReport(projectRoot) {
  if (!projectRoot) return { file: '', values: {}, rejected: [], dotenvSensitive: [] };
  return readEnvFile(join(projectRoot, '.env'));
}

/**
 * 读项目根 `.env` 成普通对象（已剔除危险键）。
 *
 * @param {string} projectRoot
 * @returns {Record<string, string>}
 */
export function readProjectEnv(projectRoot) {
  return readProjectEnvReport(projectRoot).values;
}

/**
 * 只读 `.env` 迁移自检（供 `tools/doctor.mjs --env` 与测试使用）。
 * 只返回被拒绝的键名、迁移命令与干净/危险判定；**绝不包含任何值**。
 */
export function checkProjectEnv(projectRoot) {
  const report = readProjectEnvReport(projectRoot);
  const rejected = normalizeKeyNames(report.rejected);
  const exists = Boolean(report.file && existsSync(report.file));
  const clean = rejected.length === 0;
  return {
    ok: clean,
    clean,
    file: report.file || '',
    exists,
    rejected,
    warning: formatRejectedEnvWarning(rejected),
  };
}

function normalizeKeyNames(list = []) {
  return [...new Set(list.map((k) => String(k).trim()).filter(Boolean))];
}

/**
 * 被 `.env` 尝试设置但已拒绝的危险键警告（只列键名，绝不打印值）。
 * 同时给出可直接照做的迁移命令：从 `.env` 删除对应行，改用真实环境变量提供。
 */
export function formatRejectedEnvWarning(rejected = []) {
  const names = normalizeKeyNames(rejected);
  if (!names.length) return '';
  const lines = [
    `[env] 已忽略 .env 中的危险键（能执行代码或劫持流量，只接受真实环境变量，值不显示）：${names.join('、')}`,
    '  迁移命令（先备份 .env，把 <值> 换成你的实际值；把这些行从 .env 删除后执行）：',
  ];
  for (const name of names) {
    lines.push(`  · ${name}: PowerShell 当前会话 $env:${name}='<值>'；永久 [Environment]::SetEnvironmentVariable('${name}','<值>','User')；bash export ${name}='<值>'`);
  }
  return lines.join('\n');
}

/** 来自 `.env` 并已生效的敏感配置警告（只列键名，绝不打印值）。 */
export function formatDotenvSensitiveWarning(dotenvSensitive = []) {
  const names = normalizeKeyNames(dotenvSensitive);
  if (!names.length) return '';
  return `[env] 以下敏感配置来自 .env（已生效，值不显示；真实环境变量同名时优先）：${names.join('、')}。.env 是明文文件，请勿提交或共享。`;
}

/**
 * 敏感键的来源（真实进程环境变量 / .env 生效 / .env 被拒绝），不含值。
 * `dotenvLoaded`：由 `.env` 真正写入进程环境的键（config.mjs 用），区分“进程环境
 * 本来就有”与“刚从 .env 载入”；插件路径不传（它不写 process.env）。
 */
export function sensitiveEnvSources({
  rejected = [],
  dotenvSensitive = [],
  dotenvLoaded = [],
  processEnv = process.env,
} = {}) {
  const present = new Map();
  for (const key of Object.keys(processEnv || {})) {
    const upper = key.toUpperCase();
    if (ENV_ONLY_SET.has(upper) || DOTENV_SENSITIVE_SET.has(upper)) present.set(upper, key);
  }
  const rejectedSet = new Set(rejected.map((k) => String(k).trim().toUpperCase()).filter(Boolean));
  const dotenvSet = new Set(dotenvSensitive.map((k) => String(k).trim().toUpperCase()).filter(Boolean));
  const loadedSet = new Set(dotenvLoaded.map((k) => String(k).trim().toUpperCase()).filter(Boolean));
  const items = [];
  for (const key of ALL_SENSITIVE_KEYS) {
    if (loadedSet.has(key) && present.has(key)) {
      items.push({ key, source: 'dotenv' });
    } else if (present.has(key)) {
      if (!BASELINE_SYSTEM_KEYS.has(key)) items.push({ key, source: 'env' });
    } else if (rejectedSet.has(key)) {
      items.push({ key, source: 'dotenv-rejected' });
    } else if (dotenvSet.has(key)) {
      items.push({ key, source: 'dotenv' });
    }
  }
  for (const raw of rejected) {
    const key = String(raw).trim().toUpperCase();
    if (key && !items.some((x) => x.key === key)) items.push({ key, source: 'dotenv-rejected' });
  }
  for (const raw of dotenvSensitive) {
    const key = String(raw).trim().toUpperCase();
    if (key && !items.some((x) => x.key === key)) items.push({ key, source: 'dotenv' });
  }
  return items.sort((a, b) => a.key.localeCompare(b.key));
}

/** 启动时输出的一行「敏感键来源」（只列键名与来源，不含值）。 */
export function formatEnvSourceReport({
  rejected = [],
  dotenvSensitive = [],
  dotenvLoaded = [],
  processEnv = process.env,
} = {}) {
  const items = sensitiveEnvSources({ rejected, dotenvSensitive, dotenvLoaded, processEnv });
  const label = {
    env: '进程环境变量',
    'dotenv-rejected': REJECTED_SOURCE_LABEL,
    dotenv: DOTENV_ACTIVE_LABEL,
  };
  const parts = items.map(({ key, source }) => `${key}=${label[source] || source}`);
  const rest = Math.max(0, ALL_SENSITIVE_KEYS.length - items.length);
  if (!parts.length) return `[env] 敏感键来源（不显示值）：未设置（0/${ALL_SENSITIVE_KEYS.length}）`;
  return `[env] 敏感键来源（不显示值）：${parts.join('；')}${rest > 0 ? `；其余 ${rest} 项未设置` : ''}`;
}

/**
 * 把**一个键**写回 `.env`，其余内容（注释、顺序、其它键）原样保留。
 *
 * @param {string} projectRoot
 * @param {string} key 必须是大写下划线形式（防注入）
 * @param {string} value 空串 = 删除该行（回到默认）
 * @returns {{ ok: boolean, file: string, error?: string }}
 */
export function updateProjectEnv(projectRoot, key, value) {
  if (!projectRoot) return { ok: false, file: '', error: '找不到项目根目录' };
  const name = String(key || '').trim();
  if (!/^[A-Z_][A-Z0-9_]*$/.test(name)) {
    return { ok: false, file: '', error: `非法的变量名：${name}` };
  }
  const file = join(projectRoot, '.env');
  if (isEnvOnlyKey(name)) {
    return { ok: false, file, error: `${name} 属于危险键（可执行代码或劫持流量），只接受真实环境变量，不能写入 .env` };
  }
  let lines = [];
  try {
    lines = existsSync(file) ? readFileSync(file, 'utf8').split(/\r?\n/) : [];
  } catch (e) {
    return { ok: false, file, error: String(e?.message || e) };
  }

  const text = String(value ?? '').trim();
  const re = new RegExp(`^(\\s*)(export\\s+)?${name}\\s*=`);
  let replaced = false;
  const next = [];
  for (const line of lines) {
    if (re.test(line)) {
      if (replaced) continue;
      replaced = true;
      if (!text) continue;
      next.push(`${name}=${text}`);
      continue;
    }
    next.push(line);
  }
  if (!replaced && text) {
    while (next.length && next[next.length - 1].trim() === '') next.pop();
    next.push(`${name}=${text}`);
    next.push('');
  }

  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, next.join('\n'), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* 临时文件可能没建起来 */ }
    return { ok: false, file, error: String(e?.message || e) };
  }
  return { ok: true, file };
}