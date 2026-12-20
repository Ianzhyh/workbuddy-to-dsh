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
 * · **敏感/危险键只认真实进程环境变量，`.env` 里的同名条目一律忽略并记录**（见
 *   `ENV_ONLY_KEYS`）。`.env` 可能来自安装包/共享目录，不能让一个文件改掉子进程
 *   运行时（`NODE_OPTIONS`/代理/TLS）、上游地址、凭据/路径或监听地址；
 * · 写：键已存在就地替换（位置不变），不存在追加；空值 = 删除该行；危险键拒绝写入；
 * · 重复键以最后一条为准（与 config.mjs 同一语义）；
 *   写回时就地替换第一条并移除其余重复行，结果只剩一条且值是新写的；
 * · 写入走临时文件 + rename：中途崩溃不会留下半个 `.env`。
 */
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 只允许来自真实进程环境变量的键（`.env` 中的同名键会被拒绝并警告）。
 *
 * 分两类：① 进程/网络运行时劫持键（`NODE_OPTIONS`、代理、TLS、PATH 等，会随
 * 子进程环境生效）；② 应用自身的高危配置（监听地址/局域网、令牌/凭据/密钥、
 * 数据与账号路径、可执行文件、上游网关 base、dsh 路径）。普通配置（端口、模型、
 * 超时、协议开关等）仍可写在 `.env` 里。
 */
export const ENV_ONLY_KEYS = Object.freeze([
  // 进程运行时 / 一般出站劫持
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_TLS_REJECT_UNAUTHORIZED', 'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'ELECTRON_RUN_AS_NODE',
  // 监听地址 / 局域网暴露
  'WORKBUDDY_HOST', 'WORKBUDDY_LAN',
  // 凭据 / 令牌 / 密钥
  'WORKBUDDY_LOCAL_TOKEN', 'WORKBUDDY_CREDENTIAL_KEY', 'WORKBUDDY_CLIENT_KEYS',
  'CODEBUDDY_API_KEY', 'WORKBUDDY_EXT_TOKEN', 'WORKBUDDY_BRIDGE_KEY',
  'WORKBUDDY_SEARCH_BRIDGE_KEY', 'WORKBUDDY_CREDENTIAL_SOURCE',
  'WORKBUDDY_CREDENTIAL_STORE', 'WORKBUDDY_CREDENTIAL_DIR',
  // 账号 / 数据 / 缓存路径
  'WORKBUDDY_AUTH_FILE', 'WORKBUDDY_AUTH_DIR', 'WORKBUDDY_AUTH_FILE_FOLLOW',
  'WORKBUDDY_DATA_DIR', 'WORKBUDDY_STATE_FILE', 'WORKBUDDY_QUOTA_HISTORY_FILE',
  'WORKBUDDY_USAGE_FILE', 'WORKBUDDY_MEDIA_STORE_FILE', 'WORKBUDDY_ACCOUNT_HEALTH_FILE',
  'WORKBUDDY_ACCOUNT_ARCHIVE_DIR', 'WORKBUDDY_MODELS_DEFAULT_FILE',
  'WORKBUDDY_IMPORT_SCAN_CACHE',
  // 可执行文件 / 安装根
  'WORKBUDDY_APP_EXECUTABLE', 'WORKBUDDY_EXE_CANDIDATES', 'WORKBUDDY_EXE_HITS_CACHE',
  'WORKBUDDY_ROOT', 'WORKBUDDY_ARTIFACT_DIR',
  // dsh 集成路径
  'DSH_HOME', 'DSH_PROFILE', 'DSH_PROFILE_DIR', 'DSH_RUNTIME',
  'DSH_BACKUP_DIR', 'DSH_INSTALL_DIR', 'DSH_NODE_EXECUTABLE',
  // 上游网关覆盖
  'WORKBUDDY_BILLING_BASE', 'WORKBUDDY_SEARCH_BASE', 'WORKBUDDY_MIORA_BASE',
  'WORKBUDDY_LOGIN_BASE', 'WORKBUDDY_LOGIN_ORIGIN', 'CODEBUDDY_ENDPOINT',
  'WORKBUDDY_BRIDGE_URL',
]);
const ENV_ONLY_SET = new Set(ENV_ONLY_KEYS.map((k) => k.toUpperCase()));
const REJECTED_SOURCE_LABEL = '.env（已拒绝，只接受真实环境变量）';
// 这些是操作系统本来就有的路径变量：照样拒绝 .env 覆盖，但启动来源报告不必每次
// 都把 PATH/HOME 之类列出来（除非 .env 尝试设置它们，那会进入拒绝警告）。
const BASELINE_SYSTEM_KEYS = new Set(['PATH', 'HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']);

export function isEnvOnlyKey(key) {
  return ENV_ONLY_SET.has(String(key ?? '').trim().toUpperCase());
}

/**
 * 解析一个 `.env` 文件并过滤掉只允许真实环境变量的键。
 * @returns {{ file: string, values: Record<string,string>, rejected: string[] }}
 */
export function readEnvFile(file) {
  const out = {};
  const rejected = [];
  if (!file || !existsSync(file)) return { file: file || '', values: out, rejected };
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
      out[key] = value;
    }
  } catch { /* 读不到就当空文件：调用方都有回退值 */ }
  return { file, values: out, rejected };
}

/**
 * 读项目根 `.env` 的详细结果（过滤后的值 + 被拒绝的敏感键名）。
 * @param {string} projectRoot
 */
export function readProjectEnvReport(projectRoot) {
  if (!projectRoot) return { file: '', values: {}, rejected: [] };
  return readEnvFile(join(projectRoot, '.env'));
}

/**
 * 读项目根 `.env` 成普通对象（已剔除敏感/危险键）。
 *
 * @param {string} projectRoot
 * @returns {Record<string, string>}
 */
export function readProjectEnv(projectRoot) {
  return readProjectEnvReport(projectRoot).values;
}

/** 被 `.env` 尝试设置但已拒绝的敏感键警告（只列键名，绝不打印值）。 */
export function formatRejectedEnvWarning(rejected = []) {
  const names = [...new Set(rejected.map((k) => String(k).trim()).filter(Boolean))];
  if (!names.length) return '';
  return `[env] 已忽略 .env 中的敏感键（只接受真实环境变量，值不显示）：${names.join('、')}`;
}

/** 敏感键的来源（真实进程环境变量 / .env 被拒绝），不含值。 */
export function sensitiveEnvSources({ rejected = [], processEnv = process.env } = {}) {
  const present = new Map();
  for (const key of Object.keys(processEnv || {})) {
    const upper = key.toUpperCase();
    if (ENV_ONLY_SET.has(upper)) present.set(upper, key);
  }
  const rejectedSet = new Set(rejected.map((k) => String(k).trim().toUpperCase()).filter(Boolean));
  const items = [];
  for (const key of ENV_ONLY_KEYS) {
    if (present.has(key)) {
      if (!BASELINE_SYSTEM_KEYS.has(key)) items.push({ key, source: 'env' });
    } else if (rejectedSet.has(key)) {
      items.push({ key, source: 'dotenv-rejected' });
    }
  }
  for (const raw of rejected) {
    const key = String(raw).trim().toUpperCase();
    if (key && !items.some((x) => x.key === key)) items.push({ key, source: 'dotenv-rejected' });
  }
  return items.sort((a, b) => a.key.localeCompare(b.key));
}

/** 启动时输出的一行「敏感键来源」（只列键名与来源，不含值）。 */
export function formatEnvSourceReport({ rejected = [], processEnv = process.env } = {}) {
  const items = sensitiveEnvSources({ rejected, processEnv });
  const parts = items.map(({ key, source }) => `${key}=${source === 'env' ? '进程环境变量' : REJECTED_SOURCE_LABEL}`);
  const rest = Math.max(0, ENV_ONLY_KEYS.length - items.length);
  if (!parts.length) return `[env] 敏感键来源（不显示值）：未设置（0/${ENV_ONLY_KEYS.length}）`;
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
    return { ok: false, file, error: `${name} 只接受真实环境变量，不能写入 .env` };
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