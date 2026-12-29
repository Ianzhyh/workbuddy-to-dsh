/**
 * 本机 WorkBuddy 桌面端 Turing Shield 设备令牌（`X-Device-Token`）。
 *
 * ## 为什么需要它（Discussions #42，2026-12-20）
 *
 * WorkBuddy 5.13.2 官方聊天请求带一个约 1.3 KB 的 `x-device-token`（由桌面端
 * 自带的 `native/turing-sdk` 生成，约每 5 分钟刷新一次）。桥不带这个头时，CN
 * 账号的请求会被上游先放行一次、随后把整条会话（access + refresh token）吊销
 * （`401 / 12153 invalid_grant: refresh token revoked`），并可能连带把官方桌面
 * 端踢下线。上游的判定依据是「客户端形态 + 设备校验」，不是账号被封。
 *
 * ## 约束
 *
 *   - 原生模块从**用户本机已安装的 WorkBuddy** 读取（不随包分发闭源二进制）；
 *     找不到/加载失败/超时只记状态并退回原行为（不发这个头），不影响桥启动。
 *   - 取 token 走独立子进程（`turing-device-worker.cjs`）：原生模块加载失败或
 *     永不返回只让这一条失败，不拖垮桥主进程。
 *   - token 只留在内存，不写盘、不进日志（日志最多出现长度与前缀）。
 *   - 默认每 5 分钟后台刷新一次（与官方 `TuringSdkService` 一致），失败按
 *     30s → 5min 退避；刷新失败时继续用内存里的旧 token。
 *   - 设置 `WORKBUDDY_DEVICE_TOKEN=off` 可整体关闭（测试与排障用）；
 *     `WORKBUDDY_DEVICE_TOKEN_FILE` 可改从外部工具维护的文件读取（裸 token 或
 *     `{"token":"..."}`）。
 */
import { spawn as spawnChild, execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_WORKER = join(HERE, 'turing-device-worker.cjs');

export const DEFAULT_TURING_CHANNEL_ID = 109144;
/** 4 分钟主动刷新（早于 Turing v3 令牌 ~5 分钟有效窗），避免贴边发送临期票。 */
export const DEFAULT_REFRESH_INTERVAL_MS = 4 * 60_000;
/** 超过 5 分钟硬作废：宁可省略 X-Device-Token 也绝不继续发送已过期的 v3 令牌（yreidev #47）。 */
export const DEFAULT_MAX_AGE_MS = 5 * 60_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_RETRY_BASE_MS = 30_000;
export const DEFAULT_RETRY_MAX_MS = 5 * 60_000;
export const DEFAULT_INITIAL_BUDGET_MS = 5000;

/** 取 token 子进程允许继承的环境变量白名单（不含 NODE_OPTIONS / 任意业务密钥）。 */
const WORKER_ENV_ALLOW = [
  'PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'SystemDrive', 'WINDIR', 'windir', 'COMSPEC', 'ComSpec',
  'TEMP', 'TMP', 'TMPDIR', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN',
  'LOCALAPPDATA', 'APPDATA', 'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'COMMONPROGRAMFILES',
  'PROCESSOR_ARCHITECTURE', 'PROCESSOR_ARCHITEW6432', 'NUMBER_OF_PROCESSORS', 'LANG', 'LC_ALL', 'LC_CTYPE',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR',
  // DSH 桌面端以 Electron 作为 process.execPath 跑桥（dsh-plugin/lib/bridge.mjs 传 ELECTRON_RUN_AS_NODE=1）；
  // 子进程丢掉该标志会按 GUI 模式拉起 Electron，报缓存错误并反复抢焦点（issue #45）。
  'ELECTRON_RUN_AS_NODE',
];
const WORKER_ENV_ALLOW_LC = new Set(WORKER_ENV_ALLOW.map((k) => k.toLowerCase()));
const CHROMIUM_GUI_RE = /Unable to (?:move|create) the cache|Passthrough is not supported|gpu_process|second-instance/i;

function envOff(value) {
  return /^(?:0|false|off|no)$/i.test(String(value == null ? '' : value).trim());
}

function positiveInt(value, fallback, min) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0 || n < min) return fallback;
  return Math.trunc(n);
}

function readJsonFile(readFile, file) {
  try {
    return JSON.parse(readFile(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 从 Windows 卸载注册表查询输出里提取安装根目录（`E:\App\WB\CN` 这类非默认盘）。
 * 只解析路径，不关心 DisplayName 的编码，避免中文/UTF-16 输出干扰。
 */
export function parseRegQueryInstallRoots(text) {
  const roots = [];
  const add = (p) => {
    // 输入永远是 Windows 注册表路径：用 win32.dirname，避免在 Linux/macOS 上把 `\` 当普通字符
    const dir = win32.dirname(String(p || '').replace(/^"+|"+$/g, '').replace(/,\d+$/, '').trim());
    if (dir && !roots.includes(dir)) roots.push(dir);
  };
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!/REG_SZ/i.test(line)) continue;
    const loc = /InstallLocation\s+REG_SZ\s+(.+)$/i.exec(line);
    if (loc) {
      const dir = loc[1].trim().replace(/^"+|"+$/g, '');
      if (dir && !roots.includes(dir)) roots.push(dir);
      continue;
    }
    if (!/WorkBuddy|CodeBuddy/i.test(line)) continue;
    const quoted = /"([A-Za-z]:\\[^"]+\.exe)"/i.exec(line);
    if (quoted) { add(quoted[1]); continue; }
    const bare = /([A-Za-z]:\\[^\s"].*?\.exe)/i.exec(line);
    if (bare) { add(bare[1]); continue; }
  }
  return roots;
}

function registryInstallRoots() {
  if (process.platform !== 'win32') return [];
  const keys = [
    'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  const roots = [];
  for (const key of keys) {
    try {
      const out = execFileSync('reg', ['query', key, '/s', '/f', 'WorkBuddy', '/d'], {
        encoding: 'utf8',
        timeout: 4000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      for (const r of parseRegQueryInstallRoots(out)) if (!roots.includes(r)) roots.push(r);
    } catch { /* 该键不存在或 reg 不可用：忽略 */ }
  }
  return roots;
}

function defaultInstallRoots(env, platform, home) {
  const roots = [];
  const push = (p) => { if (p && !roots.includes(p)) roots.push(p); };
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || '';
    const pf = env.ProgramFiles || '';
    const pf86 = env['ProgramFiles(x86)'] || '';
    for (const base of [local ? join(local, 'Programs') : '', local, pf, pf86]) {
      if (!base) continue;
      for (const name of ['WorkBuddy', 'WorkBuddy AI', 'WorkBuddyAI']) push(join(base, name));
    }
  } else if (platform === 'darwin') {
    for (const base of ['/Applications', home ? join(home, 'Applications') : '']) {
      if (!base) continue;
      for (const name of ['WorkBuddy.app', 'WorkBuddy AI.app', 'WorkBuddyAI.app']) push(join(base, name, 'Contents'));
    }
  }
  return roots;
}

function deriveRootsFromEnv(env) {
  const roots = [];
  const push = (p) => { if (p && !roots.includes(p)) roots.push(p); };
  const exe = String(env.WORKBUDDY_APP_EXECUTABLE || '').trim();
  if (exe) push(dirname(exe)); // versions\<ver>\WorkBuddy-app.exe 与 <install>\WorkBuddy.exe 都成立
  const dir = String(env.WORKBUDDY_APP_DIR || '').trim();
  if (dir) push(dir);
  return roots;
}

function compareVersionsDesc(a, b) {
  const pa = String(a).split(/[.-]/).map((s) => Number.parseInt(s, 10) || 0);
  const pb = String(b).split(/[.-]/).map((s) => Number.parseInt(s, 10) || 0);
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i += 1) {
    const d = (pb[i] || 0) - (pa[i] || 0);
    if (d !== 0) return d;
  }
  return String(b).localeCompare(String(a));
}

function sdkCandidatesForRoot(root, { exists, readdir, join: joinFn }) {
  const out = [];
  const push = (dir) => { if (dir && !out.includes(dir)) out.push(dir); };
  const base = String(root || '').trim();
  if (!base) return out;
  if (base.replace(/[\\/]+$/, '').split(/[\\/]/).pop()?.toLowerCase() === 'turing-sdk') {
    push(base);
    return out;
  }
  push(joinFn(base, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk'));
  push(joinFn(base, 'app.asar.unpacked', 'native', 'turing-sdk'));
  // WorkBuddy 5.13+ 的 versions 布局：versions\<ver>\resources\app.asar.unpacked\native\turing-sdk
  const versionsDir = joinFn(base, 'versions');
  if (exists(versionsDir)) {
    try {
      const vers = readdir(versionsDir, { withFileTypes: true })
        .filter((e) => e && e.isDirectory && e.isDirectory())
        .map((e) => e.name)
        .sort(compareVersionsDesc);
      for (const ver of vers) {
        push(joinFn(versionsDir, ver, 'resources', 'app.asar.unpacked', 'native', 'turing-sdk'));
      }
    } catch { /* ignore */ }
  }
  return out;
}

function resolveHostExecutable(resourcesDir, { exists, join: joinFn, platform }) {
  const installDir = dirname(resourcesDir);
  const candidates = platform === 'darwin'
    ? [
      joinFn(installDir, 'MacOS', 'WorkBuddy'),
      joinFn(installDir, 'MacOS', 'WorkBuddy AI'),
      joinFn(installDir, 'MacOS', 'Electron'),
    ]
    : [
      joinFn(installDir, 'WorkBuddy-app.exe'),
      joinFn(installDir, 'WorkBuddy.exe'),
      joinFn(installDir, 'WorkBuddyAI-app.exe'),
      joinFn(installDir, 'WorkBuddyAI.exe'),
    ];
  for (const exe of candidates) {
    if (exists(exe)) return exe;
  }
  return '';
}

function buildSdkMeta(sdkDir, { exists, readFile, join: joinFn = join, platform = process.platform }) {
  if (!exists(join(sdkDir, 'index.cjs'))) return null;
  if (!exists(join(sdkDir, 'build', 'Release', 'turing_sdk.node'))) return null;
  const variantRec = readJsonFile(readFile, join(sdkDir, 'build', 'Release', 'turing-sdk-variant.json'));
  const variant = typeof variantRec?.variant === 'string' ? variantRec.variant : '';
  // resources 目录 = .../resources（sdkDir 往上三层）
  const resourcesDir = dirname(dirname(dirname(sdkDir)));
  const hostExecutable = resolveHostExecutable(resourcesDir, { exists, join: joinFn, platform });
  const product = readJsonFile(readFile, join(resourcesDir, 'app.asar.unpacked', 'cli', 'product.json')) || {};
  const cliPkg = readJsonFile(readFile, join(resourcesDir, 'app.asar.unpacked', 'cli', 'package.json')) || {};
  const manifest = readJsonFile(readFile, join(resourcesDir, 'install-manifest.json')) || {};
  const channelRaw = Number(product?.config?.turingSdk?.channelId);
  const productName = String(product?.applicationName || product?.productName || 'WorkBuddy').trim() || 'WorkBuddy';
  const productVersion = String(product?.genieVersion || product?.productVersion || manifest?.appVersion || '').trim();
  const cliVersion = String(cliPkg?.version || '').trim();
  /*
   * 只有确实读到 product.json 时才判断 variant；没有 product.json 的旧/精简安装不猜，
   * 否则会把真正可用的 overseas SDK 误判成 variant 不匹配。
   */
  const hasProductConfig = Boolean(product?.applicationName || product?.productName || product?.isOversea !== undefined || product?.config);
  const expectedVariant = hasProductConfig
    ? (product?.isOversea === true || /workbuddy\s*ai/i.test(productName) ? 'overseas' : 'domestic')
    : '';
  return {
    dir: sdkDir,
    variant,
    expectedVariant,
    channelId: Number.isInteger(channelRaw) && channelRaw > 0 && channelRaw <= 2147483647
      ? channelRaw
      : DEFAULT_TURING_CHANNEL_ID,
    productName,
    productVersion,
    cliVersion,
    sdkNode: join(sdkDir, 'build', 'Release', 'turing_sdk.node'),
    resourcesDir,
    hostExecutable,
  };
}

/**
 * 找到本机可用的 Turing SDK 目录与元数据（不接触网络、不取 token）。
 *
 * @returns {{sdk: object|null, error: string, tried: string[]}}
 */
export function discoverTuringSdk(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const home = opts.home || env.USERPROFILE || env.HOME || '';
  const exists = opts.exists || existsSync;
  const readFile = opts.readFile || ((p, enc) => readFileSync(p, enc));
  const readdir = opts.readdir || readdirSync;
  const joinFn = opts.join || join;
  const helpers = { exists, readFile, readdir, join: joinFn, platform };

  const explicitRaw = String(env.WORKBUDDY_TURING_SDK_DIR || '').trim();
  if (explicitRaw) {
    const triedExplicit = [];
    const direct = [explicitRaw, ...sdkCandidatesForRoot(explicitRaw, helpers)];
    const candidates = direct.filter((dir, idx) => dir && direct.indexOf(dir) === idx);
    // 显式给的可能是 turing-sdk 目录本身，也可能是安装根目录（如 ...\App\WB\CN），两种都试。
    for (const dir of candidates) {
      triedExplicit.push(dir);
      const meta = buildSdkMeta(dir, helpers);
      if (meta) return { sdk: meta, error: '', tried: triedExplicit };
    }
    return {
      sdk: null,
      error: `WORKBUDDY_TURING_SDK_DIR 指向的目录不是可用的 Turing SDK：${explicitRaw}`,
      tried: triedExplicit,
    };
  }

  const roots = [
    ...deriveRootsFromEnv(env),
    ...defaultInstallRoots(env, platform, home),
    ...(opts.skipRegistry ? [] : (opts.registryRoots || registryInstallRoots())),
  ];
  const tried = [];
  const mismatches = [];
  for (const root of roots) {
    for (const dir of sdkCandidatesForRoot(root, helpers)) {
      if (tried.includes(dir)) continue;
      tried.push(dir);
      const meta = buildSdkMeta(dir, helpers);
      if (!meta) continue;
      if (meta.variant && meta.expectedVariant && meta.variant !== meta.expectedVariant) {
        mismatches.push(`${dir}（variant=${meta.variant}，期望 ${meta.expectedVariant}）`);
        continue;
      }
      return { sdk: meta, error: '', tried };
    }
  }
  return {
    sdk: null,
    error: mismatches.length
      ? `找到的 Turing SDK 与安装版本不匹配：${mismatches.join('；')}`
      : '未在本机找到 WorkBuddy 桌面端的 Turing SDK（native/turing-sdk）',
    tried,
  };
}

/** 从外部文件读设备 token（`WORKBUDDY_DEVICE_TOKEN_FILE`；裸 token 或 `{"token":...}`）。 */
export function readTokenFile(path) {
  const raw = readFileSync(path, 'utf8').trim();
  if (!raw) throw new Error('文件为空');
  let token = raw;
  if (raw.startsWith('{')) {
    const parsed = JSON.parse(raw);
    token = String(parsed?.token || parsed?.deviceToken || '').trim();
  }
  if (!token) throw new Error('文件里没有 token 字段');
  if (/\s/.test(token)) throw new Error('token 含有空白字符');
  if (token.length > 64 * 1024) throw new Error('token 过大');
  return token;
}

/**
 * 创建一个设备令牌提供器（桥进程内单例；测试可注入依赖/伪造 SDK）。
 */
export function createTuringDeviceTokenProvider(opts = {}) {
  const env = opts.env || process.env;
  const now = opts.now || Date.now;
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const spawnImpl = opts.spawn || spawnChild;
  const execPath = opts.execPath || process.execPath;
  const isElectron = Boolean(opts.isElectron ?? process.versions?.electron);
  const workerPath = opts.workerPath || DEFAULT_WORKER;
  const defaultProductVersion = typeof opts.defaultProductVersion === 'function'
    ? opts.defaultProductVersion
    : () => String(opts.defaultProductVersion || '');
  const onSdkDiscovered = typeof opts.onSdkDiscovered === 'function' ? opts.onSdkDiscovered : null;
  const refreshIntervalMs = positiveInt(opts.refreshIntervalMs ?? env.WORKBUDDY_DEVICE_TOKEN_REFRESH_MS, DEFAULT_REFRESH_INTERVAL_MS, 50);
  const explicitMaxAgeRaw = opts.maxAgeMs ?? env.WORKBUDDY_DEVICE_TOKEN_MAX_AGE_MS;
  const maxAgeMs = explicitMaxAgeRaw != null && String(explicitMaxAgeRaw).trim() !== ''
    ? positiveInt(explicitMaxAgeRaw, DEFAULT_MAX_AGE_MS, 50)
    : (opts.refreshIntervalMs != null
      ? Math.max(refreshIntervalMs * 5, 5000)
      : Math.max(DEFAULT_MAX_AGE_MS, refreshIntervalMs + 60_000));
  const requestTimeoutMs = positiveInt(opts.requestTimeoutMs ?? env.WORKBUDDY_TURING_TIMEOUT_MS, DEFAULT_REQUEST_TIMEOUT_MS, 1000);
  const retryBaseMs = positiveInt(opts.retryBaseMs, DEFAULT_RETRY_BASE_MS, 50);
  const retryMaxMs = positiveInt(opts.retryMaxMs, DEFAULT_RETRY_MAX_MS, retryBaseMs);
  /*
   * 测试运行器（node --test）设置 NODE_TEST_CONTEXT。默认在测试上下文里关闭，避免
   * 开发机上装着 WorkBuddy 时每个用例的桥进程都去起子进程取真实 token（慢且不确定）；
   * 需要验证设备令牌的用例显式传 WORKBUDDY_TURING_SDK_DIR / WORKBUDDY_DEVICE_TOKEN_FILE
   * 或 WORKBUDDY_DEVICE_TOKEN=on 即会启用。
   */
  const explicitDeviceEnv = String(env.WORKBUDDY_DEVICE_TOKEN ?? '').trim()
    || String(env.WORKBUDDY_TURING_SDK_DIR ?? '').trim()
    || String(env.WORKBUDDY_DEVICE_TOKEN_FILE ?? '').trim();
  const disabled = envOff(env.WORKBUDDY_DEVICE_TOKEN)
    || envOff(env.WORKBUDDY_TURING_ENABLED)
    || (Boolean(env.NODE_TEST_CONTEXT) && !explicitDeviceEnv);

  let sdkMeta = null;
  let sdkChecked = false;
  let sdkNotified = false;
  let discoveryError = '';
  let token = '';
  let source = '';
  let fetchedAt = 0;
  let lastError = '';
  let failures = 0;
  let nextRetryAt = 0;
  let inflight = null;
  let timer = null;
  let stopped = false;
  /** 追踪在途 worker 子进程，stop() 时立即清理，避免桥重启/退出后残留孤儿 Electron/Node 进程。 */
  const activeChildren = new Set();

  const resolveSdk = () => {
    if (sdkChecked) return sdkMeta;
    sdkChecked = true;
    if (typeof opts.discover === 'function') {
      const r = opts.discover({ env, platform: opts.platform || process.platform }) || {};
      sdkMeta = r.sdk || null;
      discoveryError = r.error || '';
    } else {
      const r = discoverTuringSdk({
        env,
        platform: opts.platform,
        home: opts.home,
        exists: opts.exists,
        readFile: opts.readFile,
        readdir: opts.readdir,
        join: opts.join,
        skipRegistry: opts.skipRegistry,
        registryRoots: opts.registryRoots,
      });
      sdkMeta = r.sdk;
      discoveryError = r.error;
    }
    if (sdkMeta && !sdkNotified) {
      sdkNotified = true;
      try { onSdkDiscovered?.(sdkMeta); } catch { /* 回调失败不影响取 token */ }
    }
    return sdkMeta;
  };

  const runWorker = (mode, meta) => new Promise((resolve) => {
    let child;
    /*
     * 子进程只拿白名单环境变量（与官方/参考实现同口径）：不把用户环境里的
     * 其它密钥（OPENAI_API_KEY 之类）整份交给厂商原生模块；但保留 Windows
     * 系统路径与代理/TLS 变量（SDK 要加载同目录 DLL 并访问 Turing 服务）。
     */
    const workerEnv = {};
    // Windows 环境变量名大小写不敏感（如 ProgramFiles / CommonProgramFiles / Electron_Run_As_Node）；
    // 传入普通对象副本时按小写白名单匹配，避免只写全大写键名导致静默漏传。
    for (const [key, val] of Object.entries(env)) {
      if (val !== undefined && WORKER_ENV_ALLOW_LC.has(key.toLowerCase())) {
        workerEnv[key] = val;
      }
    }
    /*
     * 宿主可执行文件选择（关键防风控点）：
     * `TuringShieldSDK.dll` 会调用 `GetModuleFileName` + `GetFileVersionInfo` 读取
     * 宿主 exe 的 PE ProductName/FileVersion 写入密文字段 13/14。若用 `node.exe` 或
     * `DeepSeek Harness.exe` 拉起 worker，密文内部会直接暴露 `Node.js&#&WorkBuddy` /
     * `DeepSeek Harness&#&WorkBuddy`！优先用同版本目录的官方 `WorkBuddy-app.exe` 搭配
     * `ELECTRON_RUN_AS_NODE=1` 拉起 worker，使密文内宿主 PE 信息与官方客户端完全一致。
     */
    const explicitExec = String(env.WORKBUDDY_TURING_EXEC_PATH || '').trim();
    const useWorkBuddyHost = !opts.execPath
      && (!explicitExec || !/^(?:self|node)$/i.test(explicitExec))
      && Boolean(explicitExec || meta.hostExecutable);
    const workerExecPath = opts.execPath
      || (explicitExec && !/^(?:self|node)$/i.test(explicitExec) ? explicitExec : '')
      || meta.hostExecutable
      || execPath;
    // 宿主是 Electron 或改用 WorkBuddy 官方 Electron exe 时，必须强制 ELECTRON_RUN_AS_NODE=1（issue #45）。
    if (isElectron || useWorkBuddyHost) {
      for (const key of Object.keys(workerEnv)) {
        if (key.toLowerCase() === 'electron_run_as_node' && key !== 'ELECTRON_RUN_AS_NODE') delete workerEnv[key];
      }
      workerEnv.ELECTRON_RUN_AS_NODE = '1';
    }
    const productVersion = meta.productVersion || String(defaultProductVersion() || '') || '5.13.2';
    try {
      child = spawnImpl(workerExecPath, [workerPath, mode], {
        env: {
          ...workerEnv,
          TURING_SDK_DIR: meta.dir,
          TURING_TIMEOUT_MS: String(requestTimeoutMs),
          TURING_CHANNEL_ID: String(meta.channelId || DEFAULT_TURING_CHANNEL_ID),
          TURING_PRODUCT_NAME: String(meta.productName || 'WorkBuddy'),
          TURING_PRODUCT_VERSION: productVersion,
          TURING_KEYCHAIN_STORAGE: '0',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ ok: false, reason: 'spawn-failed', message: String(error?.message || error) });
      return;
    }
    activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (value) => {
      if (done) return;
      done = true;
      activeChildren.delete(child);
      clearTimeout(killTimer);
      resolve(value);
    };
    const killTimer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finish({ ok: false, reason: 'timeout', message: `worker timeout after ${requestTimeoutMs + 2500}ms` });
    }, requestTimeoutMs + 2500);
    killTimer.unref?.();
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => { if (stdout.length < 128 * 1024) stdout += chunk; });
    child.stderr?.on('data', (chunk) => { if (stderr.length < 4096) stderr += chunk; });
    child.on('error', (error) => finish({ ok: false, reason: 'spawn-failed', message: String(error?.message || error) }));
    child.on('close', (code) => {
      const lines = String(stdout).split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      let parsed = null;
      try { parsed = JSON.parse(lines[lines.length - 1] || ''); } catch { /* 非 JSON */ }
      if (parsed && typeof parsed === 'object') {
        if (mode === 'probe' && parsed.ok === true) {
          finish(parsed);
        } else if (parsed.ok === true && typeof parsed.token === 'string' && parsed.token.trim()) {
          finish({ ok: true, token: parsed.token.trim() });
        } else {
          finish({
            ok: false,
            reason: String(parsed.reason || 'worker-error'),
            message: String(parsed.message || '').slice(0, 200),
          });
        }
        return;
      }
      const rawErr = (stderr || stdout || `worker exited ${code}`).replace(/\s+/g, ' ').slice(0, 200);
      const hint = CHROMIUM_GUI_RE.test(rawErr) ? ' (Electron host booted in GUI mode; ensure ELECTRON_RUN_AS_NODE=1)' : '';
      finish({
        ok: false,
        reason: 'bad-output',
        message: `${rawErr}${hint}`.slice(0, 240),
      });
    });
  });

  function scheduleNext() {
    if (stopped || disabled) return;
    if (timer) { clearTimeout(timer); timer = null; }
    const nextAt = failures > 0 ? nextRetryAt : (fetchedAt + refreshIntervalMs);
    const delay = Math.max(50, nextAt - now());
    timer = setTimeout(() => {
      timer = null;
      if (stopped) return;
      if (!token || now() - fetchedAt >= refreshIntervalMs) void startRefresh();
      else scheduleNext();
    }, delay);
    timer.unref?.();
  }

  function recordFailure(message) {
    failures += 1;
    lastError = String(message || 'unknown error').slice(0, 240);
    const delay = Math.min(retryBaseMs * (2 ** Math.min(failures - 1, 10)), retryMaxMs);
    nextRetryAt = now() + delay;
    if (failures === 1 || failures % 10 === 0) log(`device token unavailable: ${lastError}`);
    scheduleNext();
  }

  async function performRefresh() {
    const filePath = String(env.WORKBUDDY_DEVICE_TOKEN_FILE || '').trim();
    if (filePath) {
      try {
        const next = readTokenFile(filePath);
        token = next;
        source = 'file';
        fetchedAt = now();
        lastError = '';
        failures = 0;
        nextRetryAt = 0;
        scheduleNext();
        return token;
      } catch (error) {
        recordFailure(`token file: ${error?.message || error}`);
        return token;
      }
    }
    const meta = resolveSdk();
    if (!meta) {
      recordFailure(discoveryError || 'Turing SDK not found');
      return token;
    }
    const r = await runWorker('token', meta);
    if (r.ok && r.token) {
      token = r.token;
      source = 'sdk';
      fetchedAt = now();
      lastError = '';
      failures = 0;
      nextRetryAt = 0;
      const hostName = (meta.hostExecutable ? meta.hostExecutable.split(/[\\/]/).pop() : '') || execPath.split(/[\\/]/).pop() || 'node';
      log(`device token ready: length=${token.length} prefix=${token.slice(0, 3)} channel=${meta.channelId} variant=${meta.variant || '?'} host=${hostName}`);
      scheduleNext();
      return token;
    }
    recordFailure(`${r.reason}${r.message ? `: ${r.message}` : ''}`);
    return token;
  }

  function startRefresh() {
    if (disabled || stopped) return Promise.resolve(token);
    if (inflight) return inflight;
    if (failures > 0 && now() < nextRetryAt) return Promise.resolve(token);
    inflight = performRefresh()
      .catch((error) => {
        recordFailure(String(error?.message || error));
        return token;
      })
      .finally(() => { inflight = null; });
    return inflight;
  }

  const isHardExpired = () => Boolean(token) && fetchedAt > 0 && maxAgeMs > 0 && (now() - fetchedAt >= maxAgeMs);

  async function ensure(budgetMs = 0) {
    if (disabled || stopped) return '';
    const expired = isHardExpired();
    const current = expired ? '' : token;
    const softExpired = Boolean(token) && fetchedAt > 0 && now() - fetchedAt >= refreshIntervalMs;
    if (current && !softExpired) return current;
    if (!inflight && !(failures > 0 && now() < nextRetryAt)) void startRefresh();
    if (current) return current;
    if (!inflight || !(budgetMs > 0)) return '';
    let timerId = null;
    try {
      const out = await Promise.race([
        inflight.then(() => (isHardExpired() ? '' : token)),
        new Promise((resolve) => {
          timerId = setTimeout(() => resolve(isHardExpired() ? '' : token), budgetMs);
          timerId.unref?.();
        }),
      ]);
      return out || (isHardExpired() ? '' : token) || '';
    } finally {
      if (timerId) clearTimeout(timerId);
    }
  }

  function matchesRegion(region = 'cn') {
    if (disabled || stopped) return false;
    const target = region === 'global' || region === 'intl' ? 'global' : 'cn';
    const filePath = String(env.WORKBUDDY_DEVICE_TOKEN_FILE || '').trim();
    if (filePath || source === 'file') {
      const configured = String(env.WORKBUDDY_DEVICE_TOKEN_REGION || 'cn').trim().toLowerCase();
      if (configured === 'all' || configured === '*') return true;
      return configured === 'global' || configured === 'intl' ? target === 'global' : target === 'cn';
    }
    const meta = sdkChecked ? sdkMeta : resolveSdk();
    const variant = String(meta?.variant || meta?.expectedVariant || '').trim().toLowerCase();
    if (variant === 'overseas') return target === 'global';
    if (variant === 'domestic') return target === 'cn';
    // 未声明 variant 时默认只用于国内版，避免把 CN 渠道票错发给国际版网关。
    return target === 'cn';
  }

  return {
    enabled: !disabled,
    /** 当前设备令牌源是否匹配目标区域（防止把国内 domestic 票错发给国际版网关）。 */
    matchesRegion,
    /** 已有 token 且未超硬过期窗时同步返回；否则 ''（不触发副作用，绝不发送过期 v3 票）。 */
    peek() { return disabled || stopped || isHardExpired() ? '' : token; },
    /** 取 token：有缓存直接返；没有则触发一次刷新并按 budgetMs 等待（超时返回 ''，刷新继续在后台跑）。 */
    ensure,
    /** 启动预热：立即触发一次后台刷新（不阻塞）。 */
    warmUp() {
      if (disabled || stopped) return;
      if (token && now() - fetchedAt < refreshIntervalMs) return;
      void startRefresh();
    },
    async probe() {
      if (disabled) return { ok: false, reason: 'disabled' };
      const meta = resolveSdk();
      if (!meta) return { ok: false, reason: 'sdk-missing', error: discoveryError };
      return runWorker('probe', meta);
    },
    /** 诊断状态（绝不含 token 本身）。 */
    status() {
      const expired = isHardExpired();
      return {
        enabled: !disabled,
        available: Boolean(token) && !expired,
        stale: expired,
        source: source || (String(env.WORKBUDDY_DEVICE_TOKEN_FILE || '').trim() ? 'file' : 'sdk'),
        tokenLength: expired ? 0 : token.length,
        fetchedAt: fetchedAt || null,
        expiresAt: fetchedAt ? fetchedAt + refreshIntervalMs : null,
        hardExpiresAt: fetchedAt && maxAgeMs > 0 ? fetchedAt + maxAgeMs : null,
        maxAgeMs,
        lastError,
        failures,
        sdk: sdkMeta
          ? {
            dir: sdkMeta.dir,
            variant: sdkMeta.variant,
            channelId: sdkMeta.channelId,
            productName: sdkMeta.productName,
            productVersion: sdkMeta.productVersion,
            hostExecutable: sdkMeta.hostExecutable || '',
          }
          : null,
        discoveryError,
      };
    },
    stop() {
      stopped = true;
      if (timer) { clearTimeout(timer); timer = null; }
      for (const child of [...activeChildren]) {
        activeChildren.delete(child);
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
    },
  };
}

export default {
  DEFAULT_TURING_CHANNEL_ID,
  discoverTuringSdk,
  parseRegQueryInstallRoots,
  readTokenFile,
  createTuringDeviceTokenProvider,
};
