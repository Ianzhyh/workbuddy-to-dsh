/**
 * WorkBuddy Bridge - tray launcher (Windows PowerShell tray / macOS native menu bar).
 *
 * - Windows：拉起 tray-host.mjs（持久父进程），由它托管 tray-manager.ps1 托盘；
 * - macOS  ：按需把 tools/tray-macos.swift 编译成 build/tray-macos（源码即交付物，
 *   仓库不带预编译二进制），随后 detached 派生菜单栏托盘；托盘功能经
 *   tools/tray-actions.mjs 与 Windows 托盘共享同一套动作口径；
 * - Linux  ：无托盘实现，干净退出（不报 powershell.exe ENOENT）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSpawnNodeEnv, resolveStableNode } from '../lib/node-runtime.mjs';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

if (process.platform === 'darwin') {
  const source = join(ROOT, 'tools', 'tray-macos.swift');
  const bin = join(ROOT, 'build', 'tray-macos');
  const stale = !existsSync(bin) || statSync(source).mtimeMs > statSync(bin).mtimeMs;
  if (stale) {
    mkdirSync(dirname(bin), { recursive: true });
    const compiled = spawnSync('swiftc', [
      '-O', '-swift-version', '5',
      '-framework', 'AppKit', '-framework', 'Foundation',
      source, '-o', bin,
    ], { cwd: ROOT, timeout: 180_000, encoding: 'utf8' });
    if (compiled.status !== 0) {
      process.stdout.write('[tray] swiftc 编译失败（未装 Xcode Command Line Tools？）\n');
      if (compiled.stderr) process.stderr.write(String(compiled.stderr).slice(0, 2000) + '\n');
      process.stdout.write('[tray] 可执行 `xcode-select --install` 后重试，或改用 SwiftBar：'
        + '把 tools/swiftbar/workbuddy-bridge.5s.sh 放进 SwiftBar 插件目录\n');
      process.exit(0);
    }
  }
  /* 已在运行则不重复派生（双击启动器 / 开机自启并发触发的场景）。 */
  const running = spawnSync('pgrep', ['-f', bin], { encoding: 'utf8' });
  if (running.status === 0 && String(running.stdout || '').trim()) {
    process.stdout.write('[tray] macOS 托盘已在运行，跳过重复启动\n');
    process.exit(0);
  }
  const nodeExe = resolveStableNode();
  /* 与 tray-macos.swift 同口径：剥离会话沙箱 shim 触发变量（NODE_OPTIONS=
     --require=…/node-language-shim.cjs），否则托盘 detached 后其 node 子进程
     的 broker 握手必然失败，托盘菜单全部点不动。 */
  const { NODE_OPTIONS, CODEBUDDY_BROKERED_FS_HOOK_ENABLED, ...sessionEnv } = process.env;
  const tray = spawn(bin, [], {
    cwd: ROOT,
    detached: true,
    stdio: 'ignore',
    env: {
      ...sessionEnv,
      WORKBUDDY_TRAY_ROOT: ROOT,
      WORKBUDDY_NODE_BIN: nodeExe,
    },
  });
  tray.on('error', (err) => {
    process.stderr.write(`[tray] failed to spawn macOS tray: ${err.message}\n`);
    process.exitCode = 1;
  });
  tray.unref();
  process.stdout.write(`[tray] macOS tray started, pid=${tray.pid}\n`);
  process.exit(0);
}

if (process.platform !== 'win32') {
  process.stdout.write('[tray] skipping Windows PowerShell tray on non-Windows platform\n');
  process.exit(0);
}

const host = join(ROOT, 'tools', 'tray-host.mjs');

const nodeExe = resolveStableNode();
const cleanEnv = buildSpawnNodeEnv(nodeExe);
const child = spawn(nodeExe, [host], {
  cwd: ROOT,
  detached: true,
  windowsHide: true,
  stdio: 'ignore',
  env: cleanEnv,
});

child.on('error', (err) => {
  process.stderr.write(`[tray] failed to spawn host: ${err.message}\n`);
  process.exitCode = 1;
});
child.unref();
process.stdout.write(`[tray] tray host started, pid=${child.pid}\n`);
