/**
 * WorkBuddy Bridge - 多桥实例注册表（本地定制，零依赖）。
 *
 * 每个桥实例拥有独立端口、登录凭据快照、运行数据目录与日志，
 * 但共享同一把本地回环令牌（.env 中的 WORKBUDDY_LOCAL_TOKEN），
 * 以便客户端切换桥时只需改端口、不必重填 API Key。
 *
 * 注册表落盘：dashboard/.bridge-instances.json
 * 仅由控制台 server.mjs 调用；托盘经 /api/bridges 读取状态。
 */
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, openSync, closeSync, appendFileSync, readFileSync, readdirSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import config from '../config.mjs';
import { buildSpawnNodeEnv, resolveStableNode } from '../lib/node-runtime.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BRIDGE_SCRIPT = join(ROOT, 'bridge', 'workbuddy-bridge.mjs');

/**
 * 注册表路径动态跟随环境变量：
 * `WORKBUDDY_BRIDGE_REGISTRY` > `WORKBUDDY_DATA_DIR/bridge-instances.json` > 默认 `dashboard/.bridge-instances.json`。
 */
function registryFile() {
  const explicit = String(process.env.WORKBUDDY_BRIDGE_REGISTRY || '').trim();
  if (explicit) return explicit;
  const dataDir = String(process.env.WORKBUDDY_DATA_DIR || '').trim();
  if (dataDir) return join(resolve(dataDir), 'bridge-instances.json');
  return join(ROOT, 'dashboard', '.bridge-instances.json');
}

function dataRoot() {
  const explicit = String(process.env.WORKBUDDY_BRIDGE_DATA_ROOT || '').trim();
  if (explicit) return explicit;
  const dataDir = String(process.env.WORKBUDDY_DATA_DIR || '').trim();
  if (dataDir) return join(resolve(dataDir), 'bridges');
  return join(process.env.USERPROFILE || process.env.HOME || homedir(), '.workbuddy-bridge', 'bridges');
}

function bridgeLogPath(inst) {
  const isolated = String(process.env.WORKBUDDY_DATA_DIR || '').trim()
    || String(process.env.WORKBUDDY_BRIDGE_DATA_ROOT || '').trim();
  if (isolated && inst?.dataDir) return join(inst.dataDir, 'bridge.log');
  return join(ROOT, 'dashboard', `bridge-${inst.id}.log`);
}

/** 与控制台/桥共用同一把本地令牌（进程环境变量优先，其余由 config 统一解析）。 */
export function bridgeLocalToken() {
  const fromEnv = String(process.env.WORKBUDDY_LOCAL_TOKEN || '').trim();
  if (fromEnv) return fromEnv;
  return String(config.bridge.token || '');
}

export function dashboardPort() {
  return Number(config.dashboard.port) || 8792;
}

export function readRegistry() {
  try {
    const data = JSON.parse(readFileSync(registryFile(), 'utf8'));
    if (Array.isArray(data?.instances)) {
      const instances = data.instances
        .filter((x) => x && Number.isInteger(Number(x.id)) && Number(x.id) > 0
          && Number.isInteger(Number(x.port)) && Number(x.port) > 0 && Number(x.port) <= 65535)
        .map((x) => ({ ...x, id: Number(x.id), port: Number(x.port) }));
      if (!instances.length) return { version: 1, activeId: 1, instances: [] };
      const activeId = instances.some((x) => x.id === Number(data.activeId)) ? Number(data.activeId) : instances[0].id;
      return { ...data, version: 1, activeId, instances };
    }
  } catch { /* 首次运行 */ }
  return { version: 1, activeId: 1, instances: [] };
}

export function writeRegistry(data) {
  const file = registryFile();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  renameSync(tmp, file);
}

/** 端口空闲探测（同时探测 0.0.0.0 与 127.0.0.1 并设 exclusive，防 Windows 忽略 0.0.0.0 占用导致撞车）。 */
function canBind(port, host) {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.once('error', () => resolve(false));
    srv.listen({ port, host, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

export async function portFree(port) {
  const num = Number(port);
  if (!Number.isInteger(num) || num <= 0 || num > 65535) return false;
  if (num === dashboardPort()) return false;
  if (!(await canBind(num, '0.0.0.0'))) return false;
  return canBind(num, '127.0.0.1');
}

export async function allocatePort(reservedPorts = []) {
  const defaultBridgePort = Number(config.bridge.port) || 8790;
  const used = new Set([
    defaultBridgePort,
    dashboardPort(),
    ...readRegistry().instances.map((x) => Number(x.port)),
    ...(Array.isArray(reservedPorts) ? reservedPorts.map(Number) : []),
  ].filter((n) => Number.isInteger(n) && n > 0));
  const start = Math.max(8791, defaultBridgePort + 1);
  for (let p = start; p < start + 200; p += 1) {
    if (used.has(p) || p === dashboardPort() || p === defaultBridgePort) continue;
    if (await portFree(p)) return p;
  }
  throw new Error('没有可用的桥端口');
}

/** 从桌面端登录文件里取区域，供标签展示；读不到时返回空。 */
function authRegion(authFile) {
  try {
    const raw = JSON.parse(readFileSync(authFile, 'utf8'));
    const d = raw.data || raw;
    const region = d.region || raw.region || '';
    const domain = String(d.auth?.domain || d.domain || raw.auth?.domain || raw.domain || '');
    if (region === 'global' || region === 'intl' || /workbuddy\.ai|codebuddy\.ai/i.test(domain)) return 'global';
    if (region === 'cn' || /workbuddy\.cn|codebuddy\.cn|copilot\.tencent\.com/i.test(domain)) return 'cn';
  } catch { /* 忽略 */ }
  return '';
}

/** 额外桥（id>1）与新建桥一律走独立账号视图，共享桌面登录文件不得进入其数据源。 */
export function isScopedInstance(inst) {
  return Boolean(inst && (inst.scoped === true || Number(inst.id) > 1));
}

/**
 * 自动发现本机桌面端登录文件（国内版 / 国际版），供新桥自助绑定。
 * 只返回 uid / 域名 / 区域 / 路径 / 时间等元数据，**绝不返回 access / refresh token**。
 * 扫描顺序与 bridge/workbuddy-bridge.mjs 的 SHARED_AUTH_DIRS / LEGACY_AUTH_DIRS 一致：
 * 新版共享目录优先，旧版 CodeBuddyExtension 目录兜底（国际版 5.12 仍写在这里）。
 */
export function discoverAuthFiles() {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const localAppData = process.env.LOCALAPPDATA || (home ? join(home, 'AppData', 'Local') : '');
  const dirs = [
    home && join(home, '.workbuddy', 'auth'),
    home && join(home, '.workbuddy-ai', 'auth'),
    localAppData && join(localAppData, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    home && join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
    home && join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  ].filter((d, i, arr) => d && isAbsolute(d) && arr.indexOf(d) === i);
  const files = [];
  /* 只认桌面端当前活动登录文件：.saved-/.restored-/.observation. 等是自动归档副本，
     不应作为可选账号刷屏；同一 (区域, uid) 只保留最新一条。 */
  const activeName = /^workbuddy-desktop(?:-ai)?\.info$/i;
  for (const dir of dirs) {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isFile() || !activeName.test(ent.name)) continue;
      const full = join(dir, ent.name);
      try {
        const st = statSync(full);
        let uid = '';
        let domain = '';
        try {
          const data = JSON.parse(readFileSync(full, 'utf8'));
          const acc = data.account || {};
          uid = String(acc.uid || (data.auth && data.auth.uid) || '');
          domain = String((data.auth && data.auth.domain) || acc.domain || '');
        } catch { /* 损坏的快照只列路径，不参与绑定 */ }
        const region = /workbuddy\.ai|codebuddy\.ai/i.test(domain)
          ? 'global'
          : (/workbuddy\.cn|codebuddy\.cn|copilot\.tencent\.com/i.test(domain) ? 'cn' : '');
        const active = true;
        files.push({
          path: full,
          name: ent.name,
          uid,
          domain,
          region,
          active,
          label: region === 'global' ? '国际版' : (region === 'cn' ? '国内版' : '未知区域'),
          snapshot: !active,
          mtime: st.mtime.toISOString(),
          size: st.size,
        });
      } catch { /* 单文件不可读不影响其它候选 */ }
    }
  }
  /* 按「区域 + uid」去重：同一账号在不同目录出现时只保留最新一份 */
  const byAccount = new Map();
  for (const f of files) {
    const key = `${f.region || '?'}:${f.uid || f.path}`;
    const prev = byAccount.get(key);
    if (!prev || String(f.mtime).localeCompare(String(prev.mtime)) > 0) byAccount.set(key, f);
  }
  const result = [...byAccount.values()];
  result.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)) || a.path.localeCompare(b.path));
  return result;
}

function bridgeEnv(inst, nodeExe = resolveStableNode()) {
  const env = buildSpawnNodeEnv(nodeExe);
  // 控制台进程的 .env 里钉着桥1 的国内桌面登录文件；绝不让新桥/额外桥继承，
  // 否则「+ 添加桥」一创建就带着国内账号，既污染新桥也干扰已成功的桥。
  delete env.WORKBUDDY_AUTH_FILE;
  delete env.WORKBUDDY_AUTH_DIR;
  delete env.WORKBUDDY_CREDENTIAL_DIR;
  delete env.WORKBUDDY_ACCOUNT_ARCHIVE_DIR;
  // 多桥下每个实例钉住自己的账户，禁止跟随桌面端活动文件自动改号
  delete env.WORKBUDDY_AUTH_FILE_FOLLOW;
  delete env.WORKBUDDY_AUTH_FOLLOW_UID;
  env.WORKBUDDY_PORT = String(inst.port);
  env.WORKBUDDY_LOCAL_TOKEN = bridgeLocalToken();
  env.WORKBUDDY_DATA_DIR = inst.dataDir;
  env.WORKBUDDY_BRIDGE_ID = String(inst.id);
  if (isScopedInstance(inst)) {
    env.WORKBUDDY_BRIDGE_SCOPED_ACCOUNTS = '1';
    // 隔离登录目录：桌面登录文件与其它桥的快照根本不进入本桥扫描范围
    env.WORKBUDDY_AUTH_DIR = join(inst.dataDir, 'auth');
  }
  if (inst.authFile && existsSync(inst.authFile)) env.WORKBUDDY_AUTH_FILE = inst.authFile;
  return env;
}

function retireDataDir(dir) {
  try {
    if (!existsSync(dir) || readdirSync(dir).length === 0) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    renameSync(dir, `${dir}.retired-${stamp}`);
  } catch { /* 重命名失败时由调用方决定是否继续 */ }
}

export function spawnInstance(inst, attempt = 0) {
  if (!existsSync(BRIDGE_SCRIPT)) return { started: false, error: `找不到桥脚本：${BRIDGE_SCRIPT}` };
  if (inst.authFile && !existsSync(inst.authFile)) return { started: false, error: `登录文件不存在：${inst.authFile}` };
  // 干净新建：复用已删除桥的 id 时，旧数据目录整体归档，绝不继承旧凭据/用量
  if (inst.clean && attempt === 0) retireDataDir(inst.dataDir);
  mkdirSync(inst.dataDir, { recursive: true });
  if (isScopedInstance(inst)) mkdirSync(join(inst.dataDir, 'auth'), { recursive: true });
  const logPath = bridgeLogPath(inst);
  const fd = openSync(logPath, 'a');
  let fdClosed = false;
  const closeFdOnce = () => {
    if (fdClosed) return;
    fdClosed = true;
    try { closeSync(fd); } catch { /* ignore */ }
  };
  const startedAt = Date.now();
  const nodeExe = resolveStableNode();
  let child;
  try {
    child = spawn(nodeExe, [BRIDGE_SCRIPT], {
      cwd: ROOT,
      env: bridgeEnv(inst, nodeExe),
      detached: true,
      windowsHide: true,
      stdio: ['ignore', fd, fd],
    });
  } catch (err) {
    closeFdOnce();
    return { started: false, error: `启动桥进程失败：${err.message}` };
  }
  child.on('error', (err) => {
    closeFdOnce();
    try { appendFileSync(logPath, `[spawn] 进程启动失败：${err.message}\n`); } catch { /* ignore */ }
  });
  // 必须 once：on 会让每次重试都叠加一个监听器，code=5 时指数级拉起一堆进程
  child.once('exit', (code, signal) => {
    closeFdOnce();
    try { appendFileSync(logPath, `[spawn] 进程退出 code=${code} signal=${signal}\n`); } catch { /* ignore */ }
    // Windows 偶发 code=5（ERROR_ACCESS_DENIED）需多次重试才能拉起；
    // 重试前确认实例仍在注册表里（避免删桥后被后台拉起幽灵进程）
    if (attempt < 10 && code === 5 && Date.now() - startedAt < 6000) {
      setTimeout(() => {
        try {
          const cur = readRegistry().instances.find((x) => x.id === Number(inst.id) && x.port === Number(inst.port));
          if (!cur) return;
          spawnInstance({ ...inst, clean: false }, attempt + 1);
        } catch { /* ignore */ }
      }, 700 * (attempt + 1));
    }
  });
  child.once('spawn', closeFdOnce);
  child.unref();
  return { started: true, pid: child.pid, logPath };
}

/** 查端口占用 PID（Windows 走 Get-NetTCPConnection，POSIX 走 lsof）。 */
export function portPid(port) {
  const numPort = Number(port);
  if (!Number.isInteger(numPort) || numPort <= 0 || numPort > 65535) return null;
  try {
    if (process.platform === 'win32') {
      const r = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference='SilentlyContinue'; Get-NetTCPConnection -State Listen -LocalPort ${numPort} | Select-Object -ExpandProperty OwningProcess -Unique`,
      ], { encoding: 'utf8', timeout: 2500, windowsHide: true });
      const pid = Number(String(r.stdout || '').split(/\r?\n/).map((s) => s.trim()).find((s) => /^\d+$/.test(s)));
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    }
    const r = spawnSync('lsof', ['-nP', `-iTCP:${numPort}`, '-sTCP:LISTEN', '-t'], { encoding: 'utf8', timeout: 4000 });
    const pid = Number(String(r.stdout || '').trim().split(/\r?\n/)[0]);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch { return null; }
}

export async function probeInstance(inst, token = bridgeLocalToken()) {
  const port = inst.port;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  let ok = false;
  let reachable = false;
  let body = null;
  let error = null;
  let status = 0;
  let authRejected = false;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: controller.signal,
    });
    reachable = true;
    status = res.status;
    authRejected = res.status === 401;
    body = await res.json().catch(() => null);
    ok = res.ok && !!(body && body.ok !== false);
    if (!ok) error = authRejected ? '令牌不匹配（401）' : `健康检查失败（HTTP ${res.status}）`;
  } catch (err) {
    const msg = String(err?.message || err || '');
    const code = String(err?.cause?.code || '');
    // 连接被拒 = 桥正常停止；其余（超时、令牌错、连接重置）按异常处理，与上游徽章一致
    if (code !== 'ECONNREFUSED' && !/ECONNREFUSED|connect refused/i.test(msg)) {
      error = msg || '健康检查失败';
    }
  } finally {
    clearTimeout(timer);
  }
  let pid = body && Number.isInteger(Number(body.pid)) ? Number(body.pid) : null;
  let running = reachable || pid !== null;
  if (!running) {
    const osPid = portPid(port);
    running = osPid !== null;
    pid = osPid;
  }
  return {
    id: inst.id,
    name: `桥${inst.id}`,
    port,
    running,
    ok,
    error,
    status,
    authRejected,
    pid,
    authFile: inst.authFile || '',
    region: authRegion(inst.authFile),
    dataDir: inst.dataDir,
    health: body ? {
      pid: body.pid,
      region: body.region || body.auth?.region || '',
      authFile: body.authFile || body.effective?.authFile || '',
      account: body.account || body.effective?.account || '',
      error: body.error || '',
    } : null,
  };
}

export async function stopInstance(inst) {
  const probe = await probeInstance(inst);
  /*
   * 归属校验：只有健康检查明确通过（健康响应带本桥 pid）才允许停。
   * 端口被其它服务占用、401 令牌不匹配、超时/连接重置时一律拒绝 ——
   * 旧实现会把端口 PID 当成桥进程直接 kill，可能杀掉别的程序。
   */
  if (!probe.ok) {
    if (!probe.running && probe.pid === null) return { stopped: false, pid: null, notRunning: true };
    return {
      stopped: false,
      pid: probe.pid ?? null,
      refused: true,
      reason: probe.authRejected
        ? '端口返回 401（令牌不匹配），拒绝停止该进程'
        : (probe.error || `端口 ${inst.port} 健康检查未通过，拒绝按端口停止`),
    };
  }
  const pid = probe.pid;
  if (pid === null) return { stopped: false, pid: null, refused: true, reason: '健康响应缺少 PID' };
  try { process.kill(pid); } catch { /* 已退出 */ }
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline) {
    const still = await probeInstance(inst);
    if (!still.running) return { stopped: true, pid };
    await new Promise((r) => setTimeout(r, 200));
  }
  return { stopped: !(await probeInstance(inst)).running, pid };
}

export async function ensureInstance(inst) {
  const probe = await probeInstance(inst);
  if (probe.ok) return { started: false, alreadyRunning: true, pid: probe.pid };
  if (probe.running) {
    const stopped = await stopInstance(inst);
    if (!stopped.stopped) {
      return { started: false, error: stopped.reason || `端口 ${inst.port} 上的进程无法安全停止` };
    }
  }
  return spawnInstance(inst);
}

function dataDirFor(id) {
  return join(dataRoot(), `bridge-${id}`);
}

/** 取注册表未占用的最小 ID（删除桥后重建复用该编号；旧数据由 clean 启动归档隔离）。 */
export function nextId(instances) {
  const used = new Set(instances.map((x) => Number(x.id)).filter(Number.isInteger));
  for (let id = 1; id < 1000; id += 1) if (!used.has(id)) return id;
  throw new Error('没有可用的桥 ID');
}

export function makeInstance(id, port, authFile = '', opts = {}) {
  return {
    id,
    port,
    authFile,
    dataDir: dataDirFor(id),
    createdAt: new Date().toISOString(),
    ...(opts.clean ? { clean: true } : {}),
    ...(opts.scoped ? { scoped: true } : {}),
  };
}
