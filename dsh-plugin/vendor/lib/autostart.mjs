/**
 * 跨平台开机自启动读写（Windows HKCU Run / macOS LaunchAgent / Linux systemd --user & XDG autostart）。
 *
 * 控制台设置页与平台启动脚本共用一份口径，全部只操作当前用户目录/配置（无需管理员权限）：
 *   - Windows：HKCU\Software\Microsoft\Windows\CurrentVersion\Run (`WorkBuddyBridgeTray`)
 *   - macOS  ：`~/Library/LaunchAgents/io.workbuddy.bridge.plist`
 *   - Linux  ：`~/.config/systemd/user/workbuddy-bridge.service`（systemd --user 可用时）
 *              与 `~/.config/autostart/workbuddy-bridge.desktop`（XDG 桌面自启）
 *
 * 所有状态均实时从系统配置回读（绝不返回陈旧乐观状态）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, posix as posixPath } from 'node:path';

export const AUTOSTART_RUN_KEY = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
export const AUTOSTART_VALUE_NAME = 'WorkBuddyBridgeTray';
export const AUTOSTART_LAUNCHD_LABEL = 'io.workbuddy.bridge';
export const AUTOSTART_SYSTEMD_UNIT = 'workbuddy-bridge.service';
export const AUTOSTART_XDG_FILENAME = 'workbuddy-bridge.desktop';

const trim = (s) => String(s || '').trim().slice(0, 300);

function xmlEscape(text) {
  return String(text || '')
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&apos;');
}

function xmlUnescape(text) {
  return String(text || '')
    .replace(/&apos;/gu, "'")
    .replace(/&quot;/gu, '"')
    .replace(/&gt;/gu, '>')
    .replace(/&lt;/gu, '<')
    .replace(/&amp;/gu, '&');
}

/** 开机自启命令：Windows 与 tray-manager.ps1 同格式；POSIX 指向 tools/autostart.mjs。 */
export function autostartCommand(nodePath, root, platform = process.platform) {
  const script = platform === 'win32'
    ? join(root, 'tools', 'autostart.mjs')
    : posixPath.join(String(root).replace(/\\/g, '/'), 'tools', 'autostart.mjs');
  return `"${nodePath}" "${script}"`;
}

/** macOS / Linux 当前用户的自启动配置文件路径。 */
export function posixAutostartPaths({ home = homedir(), env = process.env } = {}) {
  const h = String(home || homedir() || '').replace(/\\/g, '/');
  const xdgConfig = String(env?.XDG_CONFIG_HOME || '').trim() || posixPath.join(h, '.config');
  return {
    launchdPlist: posixPath.join(h, 'Library', 'LaunchAgents', `${AUTOSTART_LAUNCHD_LABEL}.plist`),
    systemdUnit: posixPath.join(xdgConfig, 'systemd', 'user', AUTOSTART_SYSTEMD_UNIT),
    xdgDesktop: posixPath.join(xdgConfig, 'autostart', AUTOSTART_XDG_FILENAME),
  };
}

/** 构造 macOS LaunchAgent plist。 */
export function buildLaunchdPlist({ nodePath, root, logDir = '' }) {
  const cleanRoot = String(root).replace(/\\/g, '/');
  const entry = posixPath.join(cleanRoot, 'tools', 'autostart.mjs');
  const logs = String(logDir || posixPath.join(cleanRoot, 'dashboard')).replace(/\\/g, '/');
  const outLog = posixPath.join(logs, 'autostart.log');
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${xmlEscape(AUTOSTART_LAUNCHD_LABEL)}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    `    <string>${xmlEscape(nodePath)}</string>`,
    `    <string>${xmlEscape(entry)}</string>`,
    '  </array>',
    '  <key>WorkingDirectory</key>',
    `  <string>${xmlEscape(cleanRoot)}</string>`,
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>StandardOutPath</key>',
    `  <string>${xmlEscape(outLog)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xmlEscape(outLog)}</string>`,
    '</dict>',
    '</plist>',
    '',
  ].join('\n');
}

/** 构造 Linux systemd --user unit。 */
export function buildSystemdUserUnit({ nodePath, root }) {
  const cleanRoot = String(root).replace(/\\/g, '/');
  const cmd = autostartCommand(nodePath, cleanRoot, 'linux');
  return [
    '[Unit]',
    'Description=WorkBuddy Bridge Local API & Console',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=oneshot',
    'RemainAfterExit=yes',
    `WorkingDirectory=${cleanRoot}`,
    `ExecStart=${cmd}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** 构造 Linux XDG Desktop Autostart 文件。 */
export function buildXdgDesktopEntry({ nodePath, root }) {
  const cleanRoot = String(root).replace(/\\/g, '/');
  const cmd = autostartCommand(nodePath, cleanRoot, 'linux');
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Version=1.0',
    'Name=WorkBuddy Bridge',
    'Comment=Start WorkBuddy Bridge & Console in background',
    `Exec=${cmd}`,
    `Path=${cleanRoot}`,
    'Terminal=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

function parsePlistCommand(content) {
  const m = /<key>\s*ProgramArguments\s*<\/key>\s*<array>([\s\S]*?)<\/array>/u.exec(String(content || ''));
  if (!m) return '';
  const args = [...m[1].matchAll(/<string>([\s\S]*?)<\/string>/gu)].map((x) => xmlUnescape(x[1].trim()));
  if (!args.length) return '';
  return args.map((a) => `"${a}"`).join(' ');
}

function parseExecLine(content) {
  const m = /^\s*(?:ExecStart|Exec)\s*=\s*(.+?)\s*$/mu.exec(String(content || ''));
  return m ? m[1].trim() : '';
}

/**
 * Electron 宿主下（没有 ELECTRON_RUN_AS_NODE=1）登录自启不能写宿主二进制路径，
 * 否则开机只会弹宿主 GUI。优先解析独立的 Node.js 二进制。
 */
export function resolveAutostartNodePath(nodePath, {
  platform = process.platform,
  isElectron = Boolean(process.versions?.electron),
  run = spawnSync,
  exists = existsSync,
} = {}) {
  const raw = String(nodePath || '').trim();
  const base = basename(raw.replace(/\\/g, '/')).toLowerCase();
  const looksLikeNode = base === 'node' || base === 'node.exe';
  if ((looksLikeNode && !isElectron) || (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux')) {
    return { ok: true, nodePath: raw };
  }
  try {
    const cmd = platform === 'win32' ? 'where.exe' : 'which';
    const r = run(cmd, ['node'], { encoding: 'utf8', windowsHide: true, timeout: 4000 });
    if (r && r.status === 0) {
      const hit = String(r.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((p) => p && (platform === 'win32' ? /node\.exe$/i.test(p) : /(?:^|\/)node$/i.test(p)));
      if (hit) return { ok: true, nodePath: hit };
    }
  } catch { /* ignore */ }
  if (platform === 'darwin' || platform === 'linux') {
    for (const candidate of ['/opt/homebrew/bin/node', '/usr/local/bin/node', '/usr/bin/node']) {
      try {
        if (exists(candidate)) return { ok: true, nodePath: candidate };
      } catch { /* ignore */ }
    }
  }
  return {
    ok: false,
    nodePath: '',
    error: '当前控制台运行在 Electron 宿主下且未找到独立的 Node.js 可执行文件，不能把宿主程序写入开机自启动（否则开机只会拉起宿主窗口）；请安装 Node.js 或通过启动脚本设置开机自启。',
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

function runPosixCmd(exe, args, { run = /** @type {any} */ (spawnSync) } = {}) {
  try {
    return run(exe, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    return { status: 1, stdout: '', stderr: trim(err?.message || err) };
  }
}

function defaultFsOps() {
  return {
    existsSync,
    readFileSync: (p) => readFileSync(p, 'utf8'),
    writeFileSync: (p, data) => writeFileSync(p, data, { encoding: 'utf8', mode: 0o644 }),
    mkdirSync: (d) => mkdirSync(d, { recursive: true }),
    rmSync: (p) => rmSync(p, { force: true }),
  };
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

function readDarwinAutostart({ home = homedir(), env = process.env, fsOps = defaultFsOps() } = {}) {
  const { launchdPlist } = posixAutostartPaths({ home, env });
  try {
    if (!fsOps.existsSync(launchdPlist)) {
      return { supported: true, enabled: false, command: '', backend: 'launchd', target: launchdPlist };
    }
    const content = fsOps.readFileSync(launchdPlist);
    const command = parsePlistCommand(content);
    return { supported: true, enabled: Boolean(command), command, backend: 'launchd', target: launchdPlist };
  } catch (err) {
    return { supported: true, enabled: false, command: '', backend: 'launchd', target: launchdPlist, error: trim(err?.message || err) };
  }
}

function readLinuxAutostart({ home = homedir(), env = process.env, run = /** @type {any} */ (spawnSync), fsOps = defaultFsOps() } = {}) {
  const { systemdUnit, xdgDesktop } = posixAutostartPaths({ home, env });
  try {
    if (fsOps.existsSync(systemdUnit)) {
      const cmd = parseExecLine(fsOps.readFileSync(systemdUnit));
      const check = runPosixCmd('systemctl', ['--user', 'is-enabled', AUTOSTART_SYSTEMD_UNIT], { run });
      const enabledBySystemctl = check?.status === 0;
      const xdgExists = fsOps.existsSync(xdgDesktop);
      if (cmd && (enabledBySystemctl || xdgExists)) {
        return { supported: true, enabled: true, command: cmd, backend: enabledBySystemctl ? 'systemd-user' : 'xdg-autostart', target: enabledBySystemctl ? systemdUnit : xdgDesktop };
      }
    }
  } catch { /* ignore */ }
  try {
    if (fsOps.existsSync(xdgDesktop)) {
      const content = fsOps.readFileSync(xdgDesktop);
      const disabledExplicit = /^\s*(?:Hidden|X-GNOME-Autostart-enabled)\s*=\s*(?:true|false)\s*$/gimu.test(content)
        && (/^\s*Hidden\s*=\s*true\s*$/imu.test(content) || /^\s*X-GNOME-Autostart-enabled\s*=\s*false\s*$/imu.test(content));
      const cmd = parseExecLine(content);
      return { supported: true, enabled: Boolean(cmd) && !disabledExplicit, command: cmd, backend: 'xdg-autostart', target: xdgDesktop };
    }
  } catch { /* ignore */ }
  const sysCheck = runPosixCmd('systemctl', ['--user', '--version'], { run });
  const hasSystemd = sysCheck?.status === 0;
  return {
    supported: true,
    enabled: false,
    command: '',
    backend: hasSystemd ? 'systemd-user' : 'xdg-autostart',
    target: hasSystemd ? systemdUnit : xdgDesktop,
  };
}

/**
 * 读取当前开机自启动状态。
 * @returns {{supported:boolean, enabled:boolean, command:string, backend?:string, target?:string, error?:string}}
 */
export function readAutostart({ platform = process.platform, run = spawnSync, home = homedir(), env = process.env, fsOps = defaultFsOps() } = {}) {
  if (platform === 'darwin') return readDarwinAutostart({ home, env, fsOps });
  if (platform === 'linux') return readLinuxAutostart({ home, env, run, fsOps });
  if (platform !== 'win32') return { supported: false, enabled: false, command: '' };
  const r = runPs(QUERY_SCRIPT, {}, { run, platform });
  if (!r || r.status !== 0) return { supported: true, enabled: false, command: '' };
  const command = String(r.stdout || '').trim();
  return { supported: true, enabled: command !== '', command };
}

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
 * 异步读取当前开机自启动状态（不阻塞控制台事件循环）。
 */
export async function readAutostartAsync({
  platform = process.platform,
  runAsync = runPsAsync,
  runFastAsync = runAsync === runPsAsync ? runRegAsync : null,
  home = homedir(),
  env = process.env,
  fsOps = defaultFsOps(),
} = {}) {
  if (platform === 'darwin') return readDarwinAutostart({ home, env, fsOps });
  if (platform === 'linux') {
    const { systemdUnit, xdgDesktop } = posixAutostartPaths({ home, env });
    if (fsOps.existsSync(systemdUnit)) {
      const cmd = parseExecLine(fsOps.readFileSync(systemdUnit));
      if (cmd) return { supported: true, enabled: true, command: cmd, backend: 'systemd-user', target: systemdUnit };
    }
    if (fsOps.existsSync(xdgDesktop)) {
      return readLinuxAutostart({ home, env, fsOps, run: () => ({ status: 1, stdout: '', stderr: '' }) });
    }
    return { supported: true, enabled: false, command: '', backend: 'xdg-autostart', target: xdgDesktop };
  }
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
 * 开启 / 关闭开机自启（Windows / macOS / Linux 全支持）。
 */
export function setAutostart(enabled, {
  platform = process.platform,
  root = '',
  nodePath = process.execPath,
  isElectron = Boolean(process.versions?.electron),
  run = spawnSync,
  home = homedir(),
  env = process.env,
  uid = typeof process.getuid === 'function' ? process.getuid() : 501,
  fsOps = defaultFsOps(),
} = {}) {
  if (platform === 'darwin') {
    const { launchdPlist } = posixAutostartPaths({ home, env });
    const domainTarget = `gui/${uid}`;
    if (enabled) {
      if (!root) return { supported: true, enabled: false, backend: 'launchd', target: launchdPlist, error: '缺少项目目录' };
      const resolved = resolveAutostartNodePath(nodePath, { platform, isElectron, run, exists: fsOps.existsSync });
      if (!resolved.ok) {
        return { ...readDarwinAutostart({ home, env, fsOps }), error: resolved.error };
      }
      try {
        fsOps.mkdirSync(dirname(launchdPlist.replace(/\\/g, '/')));
        const plist = buildLaunchdPlist({ nodePath: resolved.nodePath, root });
        fsOps.writeFileSync(launchdPlist, plist);
        runPosixCmd('launchctl', ['bootout', domainTarget, launchdPlist], { run });
        runPosixCmd('launchctl', ['bootstrap', domainTarget, launchdPlist], { run });
        return { supported: true, enabled: true, command: autostartCommand(resolved.nodePath, root, 'darwin'), backend: 'launchd', target: launchdPlist };
      } catch (err) {
        return { ...readDarwinAutostart({ home, env, fsOps }), error: trim(err?.message || err) || '写入 macOS LaunchAgent 失败' };
      }
    }
    try {
      runPosixCmd('launchctl', ['bootout', domainTarget, launchdPlist], { run });
      if (fsOps.existsSync(launchdPlist)) fsOps.rmSync(launchdPlist);
      return readDarwinAutostart({ home, env, fsOps });
    } catch (err) {
      return { ...readDarwinAutostart({ home, env, fsOps }), error: trim(err?.message || err) || '移除 macOS LaunchAgent 失败' };
    }
  }

  if (platform === 'linux') {
    const { systemdUnit, xdgDesktop } = posixAutostartPaths({ home, env });
    const sysAvail = runPosixCmd('systemctl', ['--user', '--version'], { run })?.status === 0;
    if (enabled) {
      if (!root) return { supported: true, enabled: false, backend: sysAvail ? 'systemd-user' : 'xdg-autostart', error: '缺少项目目录' };
      const resolved = resolveAutostartNodePath(nodePath, { platform, isElectron, run, exists: fsOps.existsSync });
      if (!resolved.ok) {
        return { ...readLinuxAutostart({ home, env, run, fsOps }), error: resolved.error };
      }
      try {
        const command = autostartCommand(resolved.nodePath, root, 'linux');
        fsOps.mkdirSync(dirname(xdgDesktop));
        fsOps.writeFileSync(xdgDesktop, buildXdgDesktopEntry({ nodePath: resolved.nodePath, root }));
        let usedSystemd = false;
        if (sysAvail) {
          fsOps.mkdirSync(dirname(systemdUnit));
          fsOps.writeFileSync(systemdUnit, buildSystemdUserUnit({ nodePath: resolved.nodePath, root }));
          runPosixCmd('systemctl', ['--user', 'daemon-reload'], { run });
          const en = runPosixCmd('systemctl', ['--user', 'enable', AUTOSTART_SYSTEMD_UNIT], { run });
          usedSystemd = en?.status === 0;
        }
        return {
          supported: true,
          enabled: true,
          command,
          backend: usedSystemd ? 'systemd-user' : 'xdg-autostart',
          target: usedSystemd ? systemdUnit : xdgDesktop,
        };
      } catch (err) {
        return { ...readLinuxAutostart({ home, env, run, fsOps }), error: trim(err?.message || err) || '写入 Linux 开机自启动失败' };
      }
    }
    try {
      if (sysAvail) {
        runPosixCmd('systemctl', ['--user', 'disable', AUTOSTART_SYSTEMD_UNIT], { run });
      }
      if (fsOps.existsSync(systemdUnit)) fsOps.rmSync(systemdUnit);
      if (fsOps.existsSync(xdgDesktop)) fsOps.rmSync(xdgDesktop);
      return {
        supported: true,
        enabled: false,
        command: '',
        backend: sysAvail ? 'systemd-user' : 'xdg-autostart',
        target: sysAvail ? systemdUnit : xdgDesktop,
      };
    } catch (err) {
      return { ...readLinuxAutostart({ home, env, run, fsOps }), error: trim(err?.message || err) || '关闭 Linux 开机自启动失败' };
    }
  }

  if (platform !== 'win32') return { supported: false, enabled: false, error: '当前操作系统不支持自动配置开机自启动' };
  if (enabled) {
    if (!root) return { supported: true, enabled: false, error: '缺少项目目录' };
    const resolved = resolveAutostartNodePath(nodePath, { platform, isElectron, run, exists: fsOps.existsSync });
    if (!resolved.ok) {
      return { supported: true, enabled: readAutostart({ platform, run }).enabled, error: resolved.error };
    }
    const command = autostartCommand(resolved.nodePath, root, 'win32');
    const r = runPs(ENABLE_SCRIPT, { WB_AUTOSTART_CMD: command }, { run, platform });
    if (!r || r.status !== 0) {
      return { supported: true, enabled: readAutostart({ platform, run }).enabled, error: trim(r?.stderr || r?.stdout || '写入开机自启动失败') };
    }
    return { supported: true, enabled: true, command };
  }
  const r = runPs(DISABLE_SCRIPT, {}, { run, platform });
  const status = readAutostart({ platform, run });
  if (r && r.status !== 0) {
    return { ...status, error: trim(r?.stderr || r?.stdout || '关闭开机自启动失败') };
  }
  return status;
}
