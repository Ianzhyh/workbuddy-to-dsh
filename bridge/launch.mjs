#!/usr/bin/env node
/**
 * 以统一配置独立启动桥（不经过控制台）。
 *
 * 控制台的「启动桥服务」走的是同一套环境变量（config.bridgeEnv()），
 * 因此两种启动方式的行为一致。
 *
 * 本地桥脚本被更新（git pull / 覆盖安装）后自动重启子进程，不用手动重启；
 * 插件/控制台托管的桥由各自更新流程重启，这里只负责独立启动这条路径。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import config, { bridgeEnv, envSafetyReport } from '../config.mjs';
import { effectiveAuthFile, readState } from '../lib/state.mjs';

if (!config.paths.bridgeScript) {
  console.error('找不到桥脚本。');
  process.exit(1);
}

/*
 * 与控制台/插件同一套账号选择：`.state.json` 里钉住的快照优先，并告诉桥
 * 「桌面活动登录文件」用于自动跟随换号。原实现直接 bridgeEnv()，独立启动
 * 的桥完全不认面板里的账号选择，和 dsh 插件各服务一个账号。
 */
const state = readState();
const authFile = effectiveAuthFile();
const pinned = typeof state.authFile === 'string' ? state.authFile : '';
const followAuthFile = pinned && pinned !== config.workbuddy.authFile ? 'auto' : '';
const followUid = pinned && typeof state.authFileDesktopUid === 'string' ? state.authFileDesktopUid : '';

console.log(`WorkBuddy 桥  ->  ${config.bridge.url}/v1`);
console.log(`登录文件      ->  ${authFile}${followAuthFile ? '（桌面换号时自动跟随）' : ''}`);
const envSafety = envSafetyReport();
if (envSafety.warning) console.warn(envSafety.warning);
console.log(envSafety.sources);

let cachedStat = '';
let cachedFingerprint = '';
function bridgeFingerprint() {
  try {
    const st = statSync(config.paths.bridgeScript);
    const statKey = `${st.size}:${st.mtimeMs}`;
    if (statKey === cachedStat && cachedFingerprint) return cachedFingerprint;
    const hash = createHash('sha256').update(readFileSync(config.paths.bridgeScript)).digest('hex').slice(0, 16);
    cachedStat = statKey;
    cachedFingerprint = `${st.size}:${hash}`;
    return cachedFingerprint;
  } catch {
    return '';
  }
}

let currentFingerprint = bridgeFingerprint();
let child = null;
let restarting = false;
let stopping = false;

function startBridge() {
  const spawned = spawn(process.execPath, [config.paths.bridgeScript], {
    cwd: config.paths.root,
    // 只传真正钉住的快照（state.authFile）；未钉住时让桥自己解析并在共享目录出现后自动切回。
    env: bridgeEnv({ authFile: pinned, followAuthFile, followUid }),
    stdio: 'inherit',
  });
  child = spawned;
  spawned.on('error', (error) => {
    console.error(`桥进程启动失败：${error?.message || error}`);
    process.exit(1);
  });
  spawned.on('exit', (code) => {
    if (child === spawned) child = null;
    if (stopping) process.exit(code ?? 0);
    if (restarting) {
      restarting = false;
      startBridge();
      return;
    }
    process.exit(code ?? 0);
  });
}

startBridge();

const watchMsRaw = Number(process.env.WORKBUDDY_BRIDGE_WATCH_MS);
const watchMs = Number.isFinite(watchMsRaw) && watchMsRaw >= 200 ? Math.trunc(watchMsRaw) : 1500;
const pollTimer = setInterval(() => {
  if (stopping || restarting || !child) return;
  const next = bridgeFingerprint();
  if (!next || next === currentFingerprint) return;
  currentFingerprint = next;
  console.log('桥脚本已更新，自动重启…');
  restarting = true;
  try { child.kill('SIGTERM'); } catch { /* 已退出 */ }
  const force = setTimeout(() => {
    if (restarting && child) {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
    }
  }, 5000);
  force.unref?.();
}, watchMs);
pollTimer.unref?.();

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    stopping = true;
    clearInterval(pollTimer);
    try { child?.kill(/** @type {NodeJS.Signals} */ (sig)); } catch { /* 已退出 */ }
  });
}
