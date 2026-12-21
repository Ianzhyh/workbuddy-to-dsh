/**
 * Windows 开机自启动（HKCU Run 键）读写 —— 控制台设置页与托盘菜单共用一份口径。
 *
 * 值名 `WorkBuddyBridgeTray`、内容 `"<node.exe>" "<项目>\tools\autostart.mjs"`
 * 与 tools/tray-manager.ps1 的 Get-AutoStartCommand 完全一致：托盘勾选与控制台
 * 设置页开关操作的是同一条注册表值，谁改完另一边都能看到。
 *
 * 为什么走系统自带 PowerShell 的 Set-ItemProperty / Get-ItemProperty 而不是 reg.exe：
 *   - 托盘脚本本来就用同一套 cmdlet，语义一致；
 *   - 某些受限环境把 reg.exe 列进程序黑名单（本机沙箱实测被拦），PS 不受影响；
 *   - 值通过环境变量传入，路径含空格 / 中文 / 单引号都不用拼转义。
 *
 * 只写 HKCU（当前用户），不需要管理员权限；非 Windows 返回 supported:false。
 */
import { spawn, spawnSync } from 'node:child_process';
import { basename, join } from 'node:path';

export const AUTOSTART_RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const AUTOSTART_VALUE_NAME = 'WorkBuddyBridgeTray';

const trim = (s) => String(s || '').trim().slice(0, 300);

/** 开机自启命令：与 tray-manager.ps1 的 Get-AutoStartCommand 同格式。 */
export function autostartCommand(nodePath, root) {
  return `"${nodePath}" "${join(root, 'tools', 'autostart.mjs')}"`;
}

/**
 * Windows 登录自启由 Explorer 直接执行 HKCU\...\Run 命令，没有 ELECTRON_RUN_AS_NODE=1。
 * 若控制台由 Electron 宿主（如 DeepSeek Harness.exe）拉起，直接把 process.execPath 写进
 * Run 键会在每次开机弹宿主 GUI 窗口而不是跑托盘脚本。此处优先解析独立的 node.exe。
 */
export function resolveAutostartNodePath(nodePath, {
  platform = process.platform,
  isElectron = Boolean(process.versions?.electron),
  run = spawnSync,
} = {}) {
  const raw = String(nodePath || '').trim();
  const base = basename(raw.replace(/\\/g, '/')).toLowerCase();
  const looksLikeNode = base === 'node' || base === 'node.exe';
  if (platform !== 'win32' || (looksLikeNode && !isElectron)) {
    return { ok: true, nodePath: raw };
  }
  try {
    const r = run('where.exe', ['node'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    if (r && r.status === 0) {
      const hit = String(r.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((p) => p && /node\.exe$/i.test(p));
      if (hit) return { ok: true, nodePath: hit };
    }
  } catch { /* ignore */ }
  return {
    ok: false,
    nodePath: '',
    error: '当前控制台运行在 Electron 宿主下且未找到独立的 node.exe，不能把宿主程序写入开机自启动（否则开机只会拉起宿主窗口）；请安装 Node.js 或通过 启动.cmd 设置开机自启。',
  };
}

function runPs(script, env, { run = spawnSync, platform = process.platform } = {}) {
  const exe = platform === 'win32' ? 'powershell.exe' : 'pwsh';
  try {
    return run(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 8000, env: { ...process.env, ...env },
    });
  } catch (err) {
    return { status: 1, stdout: '', stderr: trim(err?.message || err) };
  }
}

const QUERY_SCRIPT = [
  `$v = (Get-ItemProperty -LiteralPath '${AUTOSTART_RUN_KEY}' -Name '${AUTOSTART_VALUE_NAME}' -ErrorAction SilentlyContinue).${AUTOSTART_VALUE_NAME}`,
  'if ($null -ne $v) { [Console]::Out.Write([string]$v) }',
].join('; ');

const ENABLE_SCRIPT = [
  `try { Set-ItemProperty -LiteralPath '${AUTOSTART_RUN_KEY}' -Name '${AUTOSTART_VALUE_NAME}' -Value $env:WB_AUTOSTART_CMD -Type String; exit 0 }`,
  'catch { [Console]::Error.Write($_.Exception.Message); exit 1 }',
].join(' ');

const DISABLE_SCRIPT = [
  `try { Remove-ItemProperty -LiteralPath '${AUTOSTART_RUN_KEY}' -Name '${AUTOSTART_VALUE_NAME}' -ErrorAction SilentlyContinue; exit 0 }`,
  'catch { [Console]::Error.Write($_.Exception.Message); exit 1 }',
].join(' ');

/**
 * 读取当前状态。`run` 可注入（单测用）。
 * @returns {{supported:boolean, enabled:boolean, command:string}}
 */
export function readAutostart({ platform = process.platform, run = spawnSync } = {}) {
  if (platform !== 'win32') return { supported: false, enabled: false, command: '' };
  const r = runPs(QUERY_SCRIPT, {}, { run, platform });
  if (!r || r.status !== 0) return { supported: true, enabled: false, command: '' };
  const command = String(r.stdout || '').trim();
  return { supported: true, enabled: command !== '', command };
}

/**
 * 异步版读取（控制台热路径用）：spawn 不阻塞事件循环。
 *
 * 原先控制台 GET /api/system/autostart 直接走 `readAutostart()` 的 spawnSync，
 * PowerShell 冷启动 300~550ms 会把整个控制台事件循环卡住，页面并发请求一起排队。
 * 这里改为异步子进程，接口本身仍等真实结果（不返回陈旧状态）。
 */
function runPsAsync(script, env, { spawnFn = spawn, platform = process.platform } = {}) {
  const exe = platform === 'win32' ? 'powershell.exe' : 'pwsh';
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn(exe, ['-NoProfile', '-NonInteractive', '-Command', script], {
        windowsHide: true, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ status: 1, stdout: '', stderr: trim(err?.message || err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已退出 */ }
      finish({ status: 1, stdout, stderr: stderr || 'timeout' });
    }, 8000);
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', (chunk) => { if (stdout.length < 8192) stdout += chunk; });
    child.stderr?.on('data', (chunk) => { if (stderr.length < 8192) stderr += chunk; });
    child.on('error', (err) => finish({ status: 1, stdout: '', stderr: trim(err?.message || err) }));
    child.on('close', (code) => finish({ status: code ?? 1, stdout, stderr }));
  });
}

/**
 * 解析 `reg.exe query HKCU\...\Run` 的输出。
 * 返回值语义：对象=解析成功；null=格式不认识或编码不确定，交回 PowerShell 兜底。
 * 整个 Run 键的 VALUE 名是 ASCII（WorkBuddyBridgeTray），缺失时无需读数据；
 * 路径含中文/非 ASCII 时 UTF-8 解码会出现替换符，此时回退 PowerShell 保证不把
 * 路径读成乱码（历史上 GBK 乱码踩过坑）。
 */
export function parseAutostartRegOutput(text) {
  const raw = String(text || '');
  if (!raw || raw.includes('\uFFFD')) return null;
  if (!/HKEY_(CURRENT_USER|LOCAL_MACHINE|USERS)\\/i.test(raw)) return null;
  const line = raw.split(/\r?\n/).find((l) => new RegExp(`^\\s*${AUTOSTART_VALUE_NAME}\\s+`, 'i').test(l));
  if (!line) return { supported: true, enabled: false, command: '' };
  const m = new RegExp(`^\\s*${AUTOSTART_VALUE_NAME}\\s+(REG_[A-Z_]+)\\s+(.*?)\\s*$`, 'i').exec(line);
  if (!m) return null;
  const command = m[2].trim();
  return { supported: true, enabled: command !== '', command };
}

function runRegAsync({ spawnFn = spawn, platform = process.platform } = {}) {
  if (platform !== 'win32') return Promise.resolve(null);
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnFn('reg.exe', ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run'], {
        windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch { resolve(null); return; }
    let out = '';
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(null); }, 3000);
    child.stdout?.setEncoding?.('utf8');
    child.stderr?.on('data', () => {});
    child.stdout?.on('data', (chunk) => { if (out.length < 65536) out += chunk; });
    child.on('error', () => finish(null));
    child.on('close', (code) => finish(code === 0 ? parseAutostartRegOutput(out) : null));
  });
}

/**
 * 异步读取当前状态（与 readAutostart 同一口径 / 同一注册表值）。
 * 先尝试快速的 reg.exe 查询（~几十 ms）；返回 null（被拦截/缺失编码/格式陌生）
 * 才回退 PowerShell 权威查询（~400ms），路径含中文时不会读乱码。
 * `runAsync` / `runFastAsync` 可注入（单测用）；注入 runAsync 时默认不碰真实注册表。
 */
export async function readAutostartAsync({
  platform = process.platform,
  runAsync = runPsAsync,
  runFastAsync = runAsync === runPsAsync ? runRegAsync : null,
} = {}) {
  if (platform !== 'win32') return { supported: false, enabled: false, command: '' };
  if (typeof runFastAsync === 'function') {
    try {
      const fast = await runFastAsync({ platform });
      if (fast) return fast;
    } catch { /* 快速路径失败，回退 PowerShell */ }
  }
  const r = await runAsync(QUERY_SCRIPT, {}, { platform });
  if (!r || r.status !== 0) return { supported: true, enabled: false, command: '' };
  const command = String(r.stdout || '').trim();
  return { supported: true, enabled: command !== '', command };
}

/**
 * 开启 / 关闭开机自启。
 * @returns {{supported:boolean, enabled:boolean, command?:string, error?:string}}
 */
export function setAutostart(enabled, { platform = process.platform, root = '', nodePath = process.execPath, isElectron = Boolean(process.versions?.electron), run = spawnSync } = {}) {
  if (platform !== 'win32') return { supported: false, enabled: false, error: '仅 Windows 支持开机自启动' };
  if (enabled) {
    if (!root) return { supported: true, enabled: false, error: '缺少项目目录' };
    const resolved = resolveAutostartNodePath(nodePath, { platform, isElectron, run });
    if (!resolved.ok) {
      return { supported: true, enabled: readAutostart({ platform, run }).enabled, error: resolved.error };
    }
    const command = autostartCommand(resolved.nodePath, root);
    const r = runPs(ENABLE_SCRIPT, { WB_AUTOSTART_CMD: command }, { run, platform });
    if (!r || r.status !== 0) {
      return { supported: true, enabled: readAutostart({ platform, run }).enabled, error: trim(r?.stderr || r?.stdout || '写入开机自启动失败') };
    }
    return { supported: true, enabled: true, command };
  }
  const r = runPs(DISABLE_SCRIPT, {}, { run, platform });
  const status = readAutostart({ platform, run });
  if (r && r.status !== 0) {
    return { ...status, error: trim(r.stderr || r.stdout || '关闭开机自启动失败') };
  }
  return status;
}
