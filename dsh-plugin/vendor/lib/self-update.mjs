/**
 * 一键更新：从 GitHub 上游快进拉取最新 main（后台执行，不跳转浏览器）。
 *
 * 安全边界（宁可拒绝也不破坏现场）：
 *   - 只支持 git 工作区（`.git` 存在且 git 可用）；解压包 / npm 安装返回明确原因；
 *   - 工作区有已跟踪文件的未提交改动 → 拒绝（防止 merge 覆盖用户修改）；
 *   - 只做 fast-forward：本地有上游没有的提交（分叉）→ 拒绝，不 merge、不 reset；
 *   - 网络失败 / 超时（默认 90 秒）把 stderr 原文带回给界面。
 *
 * git 子进程全程异步 spawn：拉取期间控制台事件循环不被阻塞（页面照常响应）。
 * 更新完成后由调用方负责让进程加载新代码（控制台重启、桥重启）。
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const trim = (s) => String(s || '').trim().slice(0, 600);

function gitEnv() {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0' };
}

function runGit(root, args, { run = spawn, timeout = 60000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = run('git', ['-C', root, ...args], {
        cwd: root,
        env: gitEnv(),
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      resolve({ ok: false, stdout: '', stderr: '', error: trim(err?.message || err) });
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* 已退出 */ }
      finish({ ok: false, stdout: stdout.trim(), stderr: stderr.trim(), error: `git 超时（${Math.round(timeout / 1000)} 秒）` });
    }, timeout);
    timer.unref?.();
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.length > 2 * 1024 * 1024) { try { child.kill('SIGKILL'); } catch { /* ignore */ } }
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 16 * 1024) stderr += chunk;
    });
    child.on('error', (err) => finish({ ok: false, stdout: stdout.trim(), stderr: stderr.trim(), error: trim(err?.message || err) }));
    child.on('close', (code) => finish({
      ok: code === 0,
      stdout: stdout.trim(),
      stderr: stderr.trim(),
      error: '',
    }));
  });
}

/** 当前目录是否具备一键更新条件（给界面显示按钮/禁用提示）。 */
export function selfUpdateCapability(root, { run = spawnSync, exists = existsSync } = {}) {
  if (!root || !exists(join(root, '.git'))) {
    return { supported: false, reason: '当前目录不是 git 仓库（可能是解压包安装），无法一键更新，请手动下载最新版本' };
  }
  let r;
  try {
    r = run('git', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  } catch {
    r = null;
  }
  if (!r || r.status !== 0) {
    return { supported: false, reason: '未找到 git 命令，无法一键更新；可点「查看提交」手动下载' };
  }
  return { supported: true, reason: '' };
}

/**
 * 执行一次快进更新（异步）。
 * @returns {Promise<{ok:boolean, updated?:boolean, upToDate?:boolean, from?:string, to?:string, sha?:string, error?:string}>}
 */
export async function runSelfUpdate(root, { run = spawn, exists = existsSync, timeoutMs = 90000 } = {}) {
  const cap = selfUpdateCapability(root, { exists });
  if (!cap.supported) return { ok: false, error: cap.reason };

  // 只查已跟踪文件的改动：未跟踪的日志/临时目录（如 output/、.tmp-*）不挡更新
  const dirty = await runGit(root, ['status', '--porcelain', '--untracked-files=no'], { run });
  if (!dirty.ok) return { ok: false, error: `无法检查工作区状态：${trim(dirty.stderr || dirty.error) || 'git status 失败'}` };
  if (dirty.stdout) {
    return { ok: false, error: '本地有未提交的修改，自动更新可能覆盖它们，已取消；请先提交或还原后再试' };
  }

  const before = await runGit(root, ['rev-parse', 'HEAD'], { run });
  if (!before.ok) return { ok: false, error: `无法读取当前版本：${trim(before.stderr || before.error)}` };

  const fetched = await runGit(root, ['fetch', '--prune', 'origin', 'main'], { run, timeout: timeoutMs });
  if (!fetched.ok) return { ok: false, error: `拉取上游失败：${trim(fetched.stderr || fetched.error) || 'git fetch 失败'}` };

  const remote = await runGit(root, ['rev-parse', 'FETCH_HEAD'], { run });
  if (!remote.ok) return { ok: false, error: '无法解析拉取到的上游提交' };

  if (remote.stdout === before.stdout) {
    return { ok: true, updated: false, upToDate: true, from: before.stdout, to: remote.stdout, sha: before.stdout };
  }

  const ancestor = await runGit(root, ['merge-base', '--is-ancestor', before.stdout, remote.stdout], { run });
  if (!ancestor.ok) {
    return { ok: false, error: '本地分支有未同步到上游的提交，无法快进更新；请手动处理' };
  }

  const merged = await runGit(root, ['merge', '--ff-only', remote.stdout], { run, timeout: timeoutMs });
  if (!merged.ok) {
    return { ok: false, error: `更新失败（工作区可能有改动）：${trim(merged.stderr || merged.stdout || merged.error)}` };
  }

  const after = await runGit(root, ['rev-parse', 'HEAD'], { run });
  const sha = after.ok ? after.stdout : remote.stdout;
  return { ok: true, updated: true, upToDate: false, from: before.stdout, to: sha, sha };
}
