/**
 * 桌面端「免吊销换号准备」（区分国内版 CN / 国际版 Global）。
 *
 * ## 为什么需要它
 *
 * WorkBuddy 5.13+ 在客户端里点击「退出登录」时，会先调用服务端
 * `POST /v2/plugin/auth/logout`（`revokeServerSession: true`）把桌面会话在服务端
 * 直接吊销，再删掉 `workbuddy-desktop.info` 及临时备份 —— 事后任何本地恢复都救不回
 * 已被吊销的 session。
 *
 * 相反，当客户端进程在**未运行**状态下失去活动 `.info` 文件（且没有 `.logged-out`
 * 标记）时，下次启动只会干净地进入登录页、**不调用 `/auth/logout`**，旧账号的
 * 服务端会话继续保持存活。
 *
 * ## 安全约束
 *
 *   1. **先备份再动原文件**：先把活动 `.info` 完整复制为同目录独立快照
 *      （`<prefix>.<stamp>.saved-<uid8>.info`）并校验字节数一致，绝不丢失原文件；
 *   2. **严格按版本隔离**：国内版只关/拉 `WorkBuddy(.exe/-app.exe)`、只动 `workbuddy-desktop.info`；
 *      国际版只关/拉 `WorkBuddyAI(.exe/-app.exe)`、只动 `workbuddy-desktop-ai.info`；
 *   3. **不写 `.logged-out` 标记**：若存在旧 `.logged-out` 标记则移除，确保重启后正常进入登录页；
 *   4. **先确认客户端已退出**：客户端仍在运行时移走 `.info` 会触发 `WB-44172`（客户端保住
 *      内存登录态不弹登录页），因此必须在确认对应版本进程全部退出后再移除活动文件。
 */
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import config, { legacyAuthDir, sharedAuthDirs } from '../config.mjs';
import { probeSystemSignalsExe, probeSystemSignalsExeAsync, workBuddyExeCandidates } from './find-workbuddy.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const EDITION_SPECS = {
  cn: {
    edition: 'cn',
    label: '国内版',
    labelEn: 'China',
    fileName: 'workbuddy-desktop.info',
    prefix: 'workbuddy-desktop',
    sharedDirName: '.workbuddy',
    exeMatch: (base, fullPath = '') => {
      if (process.platform === 'darwin' || /\.app\/contents\/macos\//i.test(String(fullPath || '').replace(/\\/g, '/'))) {
        const norm = String(fullPath || '').replace(/\\/g, '/');
        if (/\/workbuddy(?:\s*ai)?\/|\/codebuddy\//i.test(norm) && !/workbuddy\s*ai|codebuddy\s*ai/i.test(norm)) return true;
        const m = /\/([^/]+)\.app\/contents\/macos\//i.exec(norm);
        if (m) return !/workbuddy\s*ai|codebuddy\s*ai/i.test(m[1]) && /workbuddy|codebuddy/i.test(m[1]);
      }
      return /^(?:workbuddy(?:-app)?|codebuddy(?:-app)?)\.exe$/i.test(base)
        || /^(?:workbuddy|codebuddy)(?:-app)?(?:\.appimage)?$/i.test(base);
    },
    procMatch: (name, path = '') => {
      const p = String(path || '').replace(/\\/g, '/');
      if (/workbuddy-bridge|\.m?js$/i.test(p) || /workbuddy-bridge/i.test(name)) return false;
      if (p && /\/[^/]*\.app\/contents\/macos\//i.test(p)) {
        return !/workbuddy\s*ai|codebuddy\s*ai/i.test(p) && /workbuddy|codebuddy/i.test(p);
      }
      return /^(?:workbuddy(?:-app)?|codebuddy(?:-app)?)$/i.test(name);
    },
    launcherName: process.platform === 'win32' ? 'WorkBuddy.exe' : 'WorkBuddy',
    macAppName: 'WorkBuddy',
  },
  global: {
    edition: 'global',
    label: '国际版',
    labelEn: 'Global',
    fileName: 'workbuddy-desktop-ai.info',
    prefix: 'workbuddy-desktop-ai',
    sharedDirName: '.workbuddy-ai',
    exeMatch: (base, fullPath = '') => {
      const norm = String(fullPath || '').replace(/\\/g, '/');
      if (/\/([^/]+)\.app\/contents\/macos\//i.test(norm)) {
        return /workbuddy\s*ai|codebuddy\s*ai/i.test(norm);
      }
      return /^(?:workbuddy\s*ai(?:-app)?|codebuddy\s*ai(?:-app)?)\.exe$/i.test(base)
        || /^(?:workbuddy(?:\s*|-)?ai|codebuddy(?:\s*|-)?ai)(?:-app)?(?:\.appimage)?$/i.test(base);
    },
    procMatch: (name, path = '') => {
      const p = String(path || '').replace(/\\/g, '/');
      if (/workbuddy-bridge|\.m?js$/i.test(p) || /workbuddy-bridge/i.test(name)) return false;
      if (p && /\/[^/]*\.app\/contents\/macos\//i.test(p)) {
        return /workbuddy\s*ai|codebuddy\s*ai/i.test(p);
      }
      return /^(?:workbuddy(?:\s*|-)?ai(?:-app)?|codebuddy(?:\s*|-)?ai(?:-app)?)$/i.test(name);
    },
    launcherName: process.platform === 'win32' ? 'WorkBuddyAI.exe' : 'WorkBuddy AI',
    macAppName: 'WorkBuddy AI',
  },
};

function powershellExe() {
  const full = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell';
}

/** 规范化版本标识（只接受 cn | global）。 */
export function normalizeEdition(raw) {
  const v = String(raw || '').trim().toLowerCase();
  if (v === 'global' || v === 'intl' || v === 'ai') return 'global';
  if (v === 'cn' || v === 'china' || v === '') return 'cn';
  return '';
}

/** 解析某版本客户端当前活动的 `.info` 路径（新版共享目录优先，旧版平台目录兜底）。 */
export function resolveEditionActiveAuthFile(edition, opts = {}) {
  const ed = normalizeEdition(edition);
  const spec = EDITION_SPECS[ed];
  if (!spec) return '';
  if (opts.authDir) {
    const p = join(opts.authDir, spec.fileName);
    return existsSync(p) ? p : '';
  }
  const home = opts.home || homedir();
  const candidates = [];
  const explicitDir = process.env.WORKBUDDY_AUTH_DIR;
  if (explicitDir) {
    candidates.push(join(explicitDir, spec.fileName));
  } else {
    candidates.push(join(home, spec.sharedDirName, 'auth', spec.fileName));
    for (const d of sharedAuthDirs()) {
      const p = join(d, spec.fileName);
      if (!candidates.includes(p)) candidates.push(p);
    }
    candidates.push(join(legacyAuthDir(), spec.fileName));
  }
  for (const p of candidates) {
    try {
      if (existsSync(p) && statSync(p).size > 0) return p;
    } catch { /* 忽略不可读路径 */ }
  }
  return '';
}

/**
 * 从候选 exe 里挑出指定版本的可执行文件，优先返回适合重启拉起的启动器路径
 * （例如 `E:\App\WB\CN\versions\5.13.1\WorkBuddy-app.exe` → `E:\App\WB\CN\WorkBuddy.exe`）。
 */
/** 在候选列表里挑指定版本的启动器（纯 existsSync，开销只在本地路径检查）。 */
function pickEditionLauncher(ed, spec, rawList) {
  const existing = rawList.filter((p) => p && existsSync(p));
  const matched = existing.filter((p) => {
    const base = basename(p);
    if (spec.exeMatch(base, p)) return true;
    // 版本化目录 `.../versions/<ver>/WorkBuddy-app.exe`：通过父目录或 launcher 名称区分国内版与国际版
    if (/-app\.exe$/i.test(base)) {
      const rootDir = dirname(dirname(dirname(p)));
      const hasAiLauncher = existsSync(join(rootDir, 'WorkBuddyAI.exe'));
      const hasCnLauncher = existsSync(join(rootDir, 'WorkBuddy.exe'));
      if (ed === 'global') return hasAiLauncher || /workbuddy\s*ai|\\ai\\|international/i.test(p);
      return hasCnLauncher || (!hasAiLauncher && !/workbuddy\s*ai|\\ai\\|international/i.test(p));
    }
    return false;
  });
  if (!matched.length) return '';
  // 优先外层启动器（WorkBuddy.exe / WorkBuddyAI.exe），其次直接用命中的 exe
  for (const exe of matched) {
    if (/-app\.exe$/i.test(basename(exe))) {
      const rootDir = dirname(dirname(dirname(exe)));
      const launcher = join(rootDir, spec.launcherName);
      if (existsSync(launcher)) return launcher;
    }
    if (basename(exe).toLowerCase() === spec.launcherName.toLowerCase()) return exe;
  }
  return matched[0];
}

export function resolveEditionLauncherExe(edition, opts = {}) {
  const ed = normalizeEdition(edition);
  const spec = EDITION_SPECS[ed];
  if (!spec) return '';
  if (Array.isArray(opts.candidates)) return pickEditionLauncher(ed, spec, opts.candidates);
  /*
   * 先用便宜的两层（静态路径 + 磁盘扫描）；全落空才动系统信号兜底。
   * 兜底要起 PowerShell（冷启动实测可达数秒），而常规安装位置前两层已命中；
   * 原实现每次无条件把系统信号拼进来，每次页面加载都白付这笔开销。
   */
  const primary = pickEditionLauncher(ed, spec, workBuddyExeCandidates());
  if (primary) return primary;
  return pickEditionLauncher(ed, spec, probeSystemSignalsExe());
}

/**
 * 异步版启动器解析：与同步版同一挑选规则，但兜底的系统信号探测走异步
 * （spawn 不阻塞事件循环 + 命中结果落盘，见 find-workbuddy.mjs）。
 */
export async function resolveEditionLauncherExeAsync(edition, opts = {}) {
  const ed = normalizeEdition(edition);
  const spec = EDITION_SPECS[ed];
  if (!spec) return '';
  if (Array.isArray(opts.candidates)) return pickEditionLauncher(ed, spec, opts.candidates);
  const primary = pickEditionLauncher(ed, spec, workBuddyExeCandidates());
  if (primary) return primary;
  return pickEditionLauncher(ed, spec, await probeSystemSignalsExeAsync());
}

/** 查询正在运行的 WorkBuddy/CodeBuddy 进程（PowerShell 脚本返回 base64 JSON）。 */
const LIST_RUNNING_SCRIPT = `$ErrorActionPreference='SilentlyContinue'; `
  + `$p = Get-Process | Where-Object { $_.Name -match '^(WorkBuddy|CodeBuddy)' } | ForEach-Object { @{ id = $_.Id; name = $_.Name; path = "$($_.Path)" } }; `
  + `[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes((@($p) | ConvertTo-Json -Depth 3 -Compress)))`;

/** 解析进程清单 stdout；解析不出返回 null（与"空列表"区分）。 */
function decodeProcessRows(stdout) {
  try {
    const decoded = Buffer.from(String(stdout || '').replace(/\s+/g, ''), 'base64').toString('utf8');
    const parsed = JSON.parse(decoded || '[]');
    return Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
  } catch {
    return null;
  }
}

/** 把进程行按版本过滤（判据与原先 spawnSync 版本逐条一致）。 */
function matchEditionProcessRows(rows, edition) {
  const ed = normalizeEdition(edition);
  const spec = EDITION_SPECS[ed];
  if (!spec) return [];
  const out = [];
  for (const row of rows) {
    if (!row || !Number.isInteger(Number(row.id))) continue;
    const name = String(row.name || '').trim();
    const path = String(row.path || '').trim();
    const byPath = path ? (ed === 'global'
      ? /workbuddy\s*ai|codebuddy\s*ai|\\ai\\|international/i.test(path)
      : !/workbuddy\s*ai|codebuddy\s*ai|\\ai\\|international/i.test(path)) : null;
    const hit = byPath !== null
      ? (byPath && (/^(?:workbuddy|codebuddy)/i.test(name)))
      : spec.procMatch(name);
    if (hit) out.push({ pid: Number(row.id), name, path });
  }
  return out;
}

/** 解析 `ps -axo pid=,comm=,args=` / `ps -eo pid=,comm=,args=` 的每行。 */
export function parsePsProcessRows(stdout) {
  const rows = [];
  for (const raw of String(stdout || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d+)\s+(\S+)(?:\s+(.*))?$/u.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const comm = m[2];
    const args = (m[3] || comm || '').trim();
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const name = basename(comm.replace(/\\/g, '/'));
    const path = args;
    rows.push({ id: pid, name, path });
  }
  return rows;
}

/** 匹配 POSIX 进程行（精确排除 workbuddy-bridge 与 node 宿主脚本）。 */
export function matchPosixEditionProcesses(rows, edition) {
  const ed = normalizeEdition(edition);
  const spec = EDITION_SPECS[ed];
  if (!spec) return [];
  const out = [];
  for (const row of rows || []) {
    const pid = Number(row?.id ?? row?.pid);
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    const name = String(row.name || '').trim();
    const path = String(row.path || '').trim();
    if (/(?:^|\/)node(?:\s|$)|workbuddy-bridge|dashboard\/server\.mjs/i.test(path)) continue;
    const appHit = /\/([^/]+\.app)\/contents\/macos\//i.exec(path.replace(/\\/g, '/'));
    if (appHit) {
      const isGlobalApp = /workbuddy\s*ai|codebuddy\s*ai/i.test(appHit[1]);
      if ((ed === 'global') === isGlobalApp && /workbuddy|codebuddy/i.test(appHit[1])) {
        out.push({ pid, name: appHit[1], path });
      }
      continue;
    }
    if (spec.procMatch(name, path)) {
      out.push({ pid, name, path });
    }
  }
  return out;
}

/** 查询指定版本正在运行的客户端进程 PID 列表（Windows / macOS / Linux）。 */
export function findRunningEditionProcesses(edition, opts = {}) {
  const ed = normalizeEdition(edition);
  const spec = EDITION_SPECS[ed];
  if (!spec) return [];
  const platform = opts.platform || process.platform;
  if (platform === 'win32') {
    const r = spawnSync(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', LIST_RUNNING_SCRIPT], {
      encoding: 'utf8',
      timeout: 12_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 1024 * 1024,
    });
    if (r.error || r.status !== 0 || !r.stdout) return [];
    const rows = decodeProcessRows(r.stdout);
    return rows ? matchEditionProcessRows(rows, ed) : [];
  }
  const r = spawnSync('ps', ['-axo', 'pid=,comm=,args='], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (r.error || r.status !== 0 || !r.stdout) return [];
  return matchPosixEditionProcesses(parsePsProcessRows(r.stdout), ed);
}

/** 优雅关闭指定 PID 列表：先发关闭主窗口/SIGTERM，未退出再结束剩余已校验 PID。 */
export async function stopEditionProcesses(edition, deps = {}) {
  const findProcs = deps.findRunningEditionProcesses || findRunningEditionProcesses;
  const platform = deps.platform || process.platform;
  const initial = findProcs(edition);
  if (!initial.length) return { closed: 0, remaining: [] };

  if (typeof deps.terminatePids === 'function') {
    await deps.terminatePids(initial.map((p) => p.pid));
    const left = findProcs(edition);
    return { closed: initial.length - left.length, remaining: left };
  }

  const pids = initial.map((p) => p.pid).filter((n) => Number.isInteger(n) && n > 0);
  if (platform === 'win32') {
    const idList = pids.join(',');
    // 第一步：通知主窗口优雅关闭（等同点击关闭），留 3 秒退出
    spawnSync(powershellExe(), [
      '-NoProfile', '-NonInteractive', '-Command',
      `$ErrorActionPreference='SilentlyContinue'; Get-Process -Id ${idList} | ForEach-Object { if ($_.MainWindowHandle -ne 0) { $_.CloseMainWindow() | Out-Null } }`,
    ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 8000 });
    for (let i = 0; i < 6; i += 1) {
      await sleep(500);
      if (!findProcs(edition).length) return { closed: initial.length, remaining: [] };
    }
    // 第二步：托盘常驻或子进程未自动退出 → 只结束仍属于该版本的已校验 PID
    const still = findProcs(edition);
    if (still.length) {
      const stillIds = still.map((p) => p.pid).join(',');
      spawnSync(powershellExe(), [
        '-NoProfile', '-NonInteractive', '-Command',
        `$ErrorActionPreference='SilentlyContinue'; Stop-Process -Id ${stillIds} -Force`,
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 8000 });
      for (let i = 0; i < 10; i += 1) {
        await sleep(500);
        if (!findProcs(edition).length) return { closed: initial.length, remaining: [] };
      }
    }
    const remaining = findProcs(edition);
    return { closed: Math.max(0, initial.length - remaining.length), remaining };
  }

  if (platform === 'darwin') {
    const spec = EDITION_SPECS[normalizeEdition(edition)];
    if (spec?.macAppName) {
      spawnSync('osascript', ['-e', `tell application "${spec.macAppName}" to quit`], {
        stdio: ['ignore', 'pipe', 'pipe'], timeout: 4000,
      });
      for (let i = 0; i < 6; i += 1) {
        await sleep(350);
        if (!findProcs(edition).length) return { closed: initial.length, remaining: [] };
      }
    }
  }
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
  }
  for (let i = 0; i < 8; i += 1) {
    await sleep(500);
    if (!findProcs(edition).length) return { closed: initial.length, remaining: [] };
  }
  const still = findProcs(edition);
  for (const p of still) {
    try { process.kill(p.pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
  await sleep(500);
  const remaining = findProcs(edition);
  return { closed: Math.max(0, initial.length - remaining.length), remaining };
}

/** 从 `.info` 文件里尽力提取明文账号提示（绝不提取或返回令牌）。 */
function peekSafeAccountMeta(filePath) {
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const uid = String(raw?.account?.uid || '').trim();
    const uin = String(raw?.account?.uin || '').trim();
    const domain = String(raw?.auth?.domain || '').trim();
    const nickRaw = raw?.account?.nickname;
    const nickname = typeof nickRaw === 'string' ? nickRaw.trim() : '';
    return { uid, uin, domain, nickname };
  } catch {
    return { uid: '', uin: '', domain: '', nickname: '' };
  }
}

/** 构造同目录安全快照文件名（绝不撞活动文件名）。 */
export function buildSavedSnapshotName(prefix, uid, stamp = '') {
  const ts = stamp || new Date().toISOString().replace(/[-:]/gu, '').replace(/\..+$/u, '');
  const tag = String(uid || '').replace(/[^0-9a-zA-Z_-]/gu, '').slice(0, 8) || randomBytes(3).toString('hex');
  return `${prefix}.${ts}.saved-${tag}.info`;
}

/** 只读探测两套桌面版（国内版 / 国际版）的当前状态，供前端弹窗展示。 */
export function inspectDesktopEditions(opts = {}) {
  const findProcs = opts.findRunningEditionProcesses || findRunningEditionProcesses;
  const resolveAuth = opts.resolveEditionActiveAuthFile || resolveEditionActiveAuthFile;
  const resolveExe = opts.resolveEditionLauncherExe || resolveEditionLauncherExe;
  const editions = {};
  for (const ed of ['cn', 'global']) {
    const spec = EDITION_SPECS[ed];
    const activePath = resolveAuth(ed, opts);
    const launcherExe = resolveExe(ed, opts);
    const procs = findProcs(ed, opts);
    const meta = activePath ? peekSafeAccountMeta(activePath) : { uid: '', uin: '', domain: '', nickname: '' };
    editions[ed] = {
      edition: ed,
      label: spec.label,
      labelEn: spec.labelEn,
      installed: Boolean(launcherExe || activePath),
      hasActiveLogin: Boolean(activePath),
      activePath,
      launcherExe,
      running: procs.length > 0,
      runningCount: procs.length,
      account: {
        uid: meta.uid,
        uin: meta.uin,
        domain: meta.domain,
      },
    };
  }
  return { ok: true, editions, platform: opts.platform || process.platform };
}

/** 异步列出全部版本进程行（Windows / macOS / Linux，spawn 不阻塞事件循环）。 */
function listEditionProcessRowsAsync() {
  return new Promise((resolve) => {
    const isWin = process.platform === 'win32';
    let child;
    try {
      child = isWin
        ? spawn(powershellExe(), ['-NoProfile', '-NonInteractive', '-Command', LIST_RUNNING_SCRIPT], {
          windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        })
        : spawn('ps', ['-axo', 'pid=,comm=,args='], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch {
      resolve(null);
      return;
    }
    let stdout = '';
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(v);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish(null);
    }, 12_000);
    child.stdout?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => { if (stdout.length < 1024 * 1024) stdout += chunk; });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? stdout : null));
  });
}

/**
 * inspectDesktopEditions 的异步版（控制台热路径用）。
 *
 * 与同步版的差别：
 *   - 进程清单只起**一次** PowerShell（spawn，不阻塞事件循环），同时供两个版本过滤；
 *     同步版各自 spawnSync 一次，两次冷启动合起来约 1~1.1s，且会把事件循环整段卡住；
 *   - 其它判定（登录文件、exe 候选）与同步版同一口径。
 */
export async function inspectDesktopEditionsAsync(opts = {}) {
  const resolveAuth = opts.resolveEditionActiveAuthFile || resolveEditionActiveAuthFile;
  const resolveExe = opts.resolveEditionLauncherExe || resolveEditionLauncherExeAsync;
  const injected = typeof opts.findRunningEditionProcesses === 'function' ? opts.findRunningEditionProcesses : null;
  const allRows = injected ? null : await listEditionProcessRowsAsync();
  const rows = allRows === null
    ? null
    : (process.platform === 'win32' ? decodeProcessRows(allRows) : parsePsProcessRows(allRows));
  const editions = {};
  for (const ed of ['cn', 'global']) {
    const spec = EDITION_SPECS[ed];
    const activePath = resolveAuth(ed, opts);
    const launcherExe = await resolveExe(ed, opts);
    let procs;
    if (injected) procs = injected(ed, opts) || [];
    else if (process.platform === 'win32') procs = rows ? matchEditionProcessRows(rows, ed) : [];
    else procs = rows ? matchPosixEditionProcesses(rows, ed) : findRunningEditionProcesses(ed, opts);
    const meta = activePath ? peekSafeAccountMeta(activePath) : { uid: '', uin: '', domain: '', nickname: '' };
    editions[ed] = {
      edition: ed,
      label: spec.label,
      labelEn: spec.labelEn,
      installed: Boolean(launcherExe || activePath),
      hasActiveLogin: Boolean(activePath),
      activePath,
      launcherExe,
      running: procs.length > 0,
      runningCount: procs.length,
      account: {
        uid: meta.uid,
        uin: meta.uin,
        domain: meta.domain,
      },
    };
  }
  return { ok: true, editions, platform: opts.platform || process.platform };
}

/**
 * 执行一次「桌面免吊销换号准备」：
 *   1. 先把活动 `.info` 完整备份成同目录独立 `.saved-*.info` 快照（+ 触发桥存档）；
 *   2. 关闭对应版本的 WorkBuddy 进程（避免 WB-44172 保住内存登录态）；
 *   3. 移除活动 `.info` 文件与残留 `.logged-out` 标记（绝不调服务端 `/auth/logout`）；
 *   4. 重新拉起对应版本客户端直接进入登录页。
 */
export async function prepareDesktopSafeSwitch(input = {}, deps = {}) {
  const ed = normalizeEdition(input.edition);
  const spec = EDITION_SPECS[ed];
  if (!spec) {
    return { ok: false, code: 'invalid-edition', error: 'edition 必须是 cn 或 global' };
  }
  const closeClient = input.closeClient !== false;
  const relaunchClient = input.relaunchClient !== false;

  const resolveAuth = deps.resolveEditionActiveAuthFile || resolveEditionActiveAuthFile;
  const resolveExe = deps.resolveEditionLauncherExe || resolveEditionLauncherExe;
  const findProcs = deps.findRunningEditionProcesses || findRunningEditionProcesses;
  const stopProcs = deps.stopEditionProcesses || stopEditionProcesses;
  const onArchiveSweep = typeof deps.onArchiveSweep === 'function' ? deps.onArchiveSweep : null;
  const launchFn = typeof deps.launchClient === 'function'
    ? deps.launchClient
    : (exe) => {
      const macBundleMatch = process.platform === 'darwin'
        ? /^(.*\.app)(?:\/Contents\/MacOS\/.*)?$/i.exec(String(exe || '').replace(/\\/g, '/'))
        : null;
      const child = macBundleMatch
        ? spawn('open', ['-a', macBundleMatch[1]], { detached: true, stdio: 'ignore' })
        : spawn(exe, [], { detached: true, stdio: 'ignore', windowsHide: false });
      child.on('error', () => {});
      child.unref();
      return true;
    };

  const activePath = resolveAuth(ed, deps);
  if (!activePath || !existsSync(activePath)) {
    return {
      ok: false,
      code: 'no-active-login',
      edition: ed,
      error: `${spec.label}客户端当前没有活动登录文件，可直接打开客户端登录新账号`,
    };
  }

  const origSize = statSync(activePath).size;
  if (origSize <= 0) {
    return {
      ok: false,
      code: 'empty-active-login',
      edition: ed,
      error: `${spec.label}活动登录文件为空，无法安全备份`,
    };
  }

  // ① 先把原文件安全备份为同目录独立快照，并通知桥存档（此时尚未改动任何客户端文件/进程）
  const meta = peekSafeAccountMeta(activePath);
  const dir = dirname(activePath);
  let snapshotName = buildSavedSnapshotName(spec.prefix, meta.uid || meta.uin);
  let snapshotPath = join(dir, snapshotName);
  if (existsSync(snapshotPath)) {
    snapshotName = snapshotName.replace(/\.info$/u, `.${randomBytes(3).toString('hex')}.info`);
    snapshotPath = join(dir, snapshotName);
  }
  try {
    copyFileSync(activePath, snapshotPath);
    if (!existsSync(snapshotPath) || statSync(snapshotPath).size !== origSize) {
      throw new Error('快照文件校验大小不一致');
    }
  } catch (e) {
    return {
      ok: false,
      code: 'backup-failed',
      edition: ed,
      error: `备份活动登录文件失败，未改动任何文件：${String(e?.message || e)}`,
    };
  }
  if (onArchiveSweep) {
    try { await onArchiveSweep(); } catch { /* 存档刷新失败不阻断：同目录已有完整快照 */ }
  }

  // ② 检查并关闭该版本正在运行的客户端进程
  const runningBefore = findProcs(ed, deps);
  let closedCount = 0;
  if (runningBefore.length > 0) {
    if (!closeClient) {
      return {
        ok: false,
        code: 'client-running',
        edition: ed,
        runningCount: runningBefore.length,
        snapshotName,
        snapshotPath,
        error: `检测到${spec.label}客户端正在运行（${runningBefore.length} 个进程）。快照已先备份为 ${snapshotName}，请关闭客户端后再执行或允许自动关闭`,
      };
    }
    const stopped = await stopProcs(ed, deps);
    closedCount = stopped.closed;
    if (stopped.remaining.length > 0) {
      return {
        ok: false,
        code: 'close-failed',
        edition: ed,
        runningCount: stopped.remaining.length,
        snapshotName,
        snapshotPath,
        error: `未能完全关闭${spec.label}客户端（仍有 ${stopped.remaining.length} 个进程）；已安全备份为 ${snapshotName}，未移除活动登录文件`,
      };
    }
  }

  // ③ 再次确认快照完好后，移除活动 .info 与残留 .logged-out 标记（绝不写登出标记、绝不调服务端 logout）
  if (!existsSync(snapshotPath) || statSync(snapshotPath).size !== origSize) {
    return {
      ok: false,
      code: 'backup-missing',
      edition: ed,
      error: '备份快照校验失败，已中止移除活动登录文件',
    };
  }
  try {
    if (existsSync(activePath)) unlinkSync(activePath);
  } catch (e) {
    return {
      ok: false,
      code: 'remove-failed',
      edition: ed,
      snapshotName,
      snapshotPath,
      error: `移除活动登录文件失败（快照已保留在 ${snapshotName}）：${String(e?.message || e)}`,
    };
  }
  // 清理旧的 .logged-out 标记，防止客户端重开时因残留标记卡在登出态
  for (const stale of [`${activePath}.logged-out`, `${activePath}.logout-origin.json`]) {
    try { if (existsSync(stale)) unlinkSync(stale); } catch { /* 清理失败不影响 */ }
  }

  // ④ 重新拉起该版本客户端进入登录页
  const launchExe = resolveExe(ed, deps);
  let relaunched = false;
  let launchError = '';
  if (relaunchClient) {
    if (launchExe && existsSync(launchExe)) {
      try {
        relaunched = launchFn(launchExe) !== false;
      } catch (e) {
        launchError = String(e?.message || e);
      }
    } else {
      launchError = `未找到${spec.label}客户端可执行文件，请手动打开客户端登录新账号`;
    }
  }

  return {
    ok: true,
    edition: ed,
    label: spec.label,
    activePath,
    snapshotName,
    snapshotPath,
    closedCount,
    relaunched,
    launchExe: launchExe || '',
    ...(launchError ? { launchError } : {}),
    note: relaunched
      ? `已将${spec.label}原账号安全保存为 ${snapshotName}（未触发服务端吊销），并重新打开了客户端；直接登录新账号即可。`
      : `已将${spec.label}原账号安全保存为 ${snapshotName}（未触发服务端吊销）；重新打开${spec.label}客户端即可直接登录新账号。`,
  };
}

export default {
  normalizeEdition,
  resolveEditionActiveAuthFile,
  resolveEditionLauncherExe,
  findRunningEditionProcesses,
  stopEditionProcesses,
  buildSavedSnapshotName,
  inspectDesktopEditions,
  prepareDesktopSafeSwitch,
};

// 保留 config 引用以便未来读取自定义配置时保持单一真源
void config;
