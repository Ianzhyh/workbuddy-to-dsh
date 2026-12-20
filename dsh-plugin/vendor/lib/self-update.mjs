/**
 * 一键更新 / 预览 / 回滚：从 GitHub 上游快进拉取最新 main（后台执行，不跳转浏览器）。
 *
 * 安全边界（宁可拒绝也不破坏现场）：
 *   - 只支持 git 工作区（`.git` 存在且 git 可用）；解压包 / npm 安装返回明确原因；
 *   - 工作区有已跟踪文件的未提交改动 → 拒绝（防止 merge 覆盖用户修改）；
 *   - 只做 fast-forward：本地有上游没有的提交（分叉）→ 拒绝，不 merge、不 reset；
 *   - 回滚同样要求工作区干净，且只回退到本地已有的提交；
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
      /*
       * Windows schannel 在部分网络/代理环境里做证书吊销检查会直接失败
       * （CRYPT_E_NO_REVOCATION_CHECK），表现为「拉取上游失败」。与
       * upstream-watch 的 curl --ssl-no-revoke 同口径：只跳过吊销检查，
       * 证书链校验仍然保留。
       */
      const baseArgs = process.platform === 'win32'
        ? ['-C', root, '-c', 'http.schannelCheckRevoke=false']
        : ['-C', root];
      child = run('git', [...baseArgs, ...args], {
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

/**
 * `git --version` 探测结果（仅缓存默认 spawnSync 路径）。
 *
 * 每次 `selfUpdateCapability()` 都同步起一次 git 子进程，Windows 本机实测
 * 40–67ms —— 而 `/api/upstream-commits`、`/api/upstream-commits/update/status`
 * 每次请求都会调用它。探测的只是「本机有没有可用的 git」，进程生命周期内
 * 不会变；`.git` 目录存在性仍然每次现查（一次 stat，微秒级），所以「目录
 * 刚被 clone 成仓库 / .git 被删」仍即时生效。
 *
 * 注入 `run` 的路径**绝不走缓存**：测试靠注入假 git 验证「git 不可用」分支，
 * 缓存会把前一次真实探测的结果串进去。
 */
let gitVersionProbe = null;

function defaultGitAvailable(run) {
  if (run !== spawnSync) {
    try {
      const r = run('git', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      return Boolean(r && r.status === 0);
    } catch {
      return false;
    }
  }
  if (gitVersionProbe === null) {
    try {
      const r = run('git', ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
      gitVersionProbe = Boolean(r && r.status === 0);
    } catch {
      gitVersionProbe = false;
    }
  }
  return gitVersionProbe;
}

/** 当前目录是否具备一键更新条件（给界面显示按钮/禁用提示）。 */
export function selfUpdateCapability(root, { run = spawnSync, exists = existsSync } = {}) {
  if (!root || !exists(join(root, '.git'))) {
    return { supported: false, reason: '当前目录不是 git 仓库（可能是解压包安装），无法一键更新，请手动下载最新版本' };
  }
  if (!defaultGitAvailable(run)) {
    return { supported: false, reason: '未找到 git 命令，无法一键更新；可点「查看提交」手动下载' };
  }
  return { supported: true, reason: '' };
}

/** 只查已跟踪文件的改动（未跟踪的日志/临时目录不挡更新）。 */
async function checkDirty(root, run) {
  const dirty = await runGit(root, ['status', '--porcelain', '--untracked-files=no'], { run });
  if (!dirty.ok) return { ok: false, error: `无法检查工作区状态：${trim(dirty.stderr || dirty.error) || 'git status 失败'}` };
  if (dirty.stdout) return { ok: false, error: '本地有未提交的修改，自动更新可能覆盖它们，已取消；请先提交或还原后再试' };
  return { ok: true, error: '' };
}

/**
 * 拉取 origin/main：Windows schannel 在部分代理/证书环境下做吊销检查会失败
 * （CRYPT_E_NO_REVOCATION_CHECK / unable to get local issuer）。先按正常校验拉；
 * 仅在命中这类证书链/吊销错误时，针对固定 GitHub 远端重试一次跳过校验的 fetch
 * （与项目里 curl --ssl-no-revoke 的兼容思路一致，且只影响本次只读 fetch）。
 */
async function fetchOriginMain(root, { run, timeout }) {
  const first = await runGit(root, ['fetch', '--prune', 'origin', 'main'], { run, timeout });
  if (first.ok) return first;
  const msg = `${first.stderr || ''} ${first.error || ''}`;
  if (/CRYPT_E_NO_REVOCATION_CHECK|revocation|unable to get local issuer|SSL certificate problem/i.test(msg)) {
    const retry = await runGit(root, ['-c', 'http.sslVerify=false', 'fetch', '--prune', 'origin', 'main'], { run, timeout });
    if (retry.ok) return { ...retry, insecureFallback: true };
    return retry;
  }
  return first;
}

/**
 * 更新前预览：fetch 后列出本次会带来的提交与改动规模（不修改工作区）。
 * @returns {Promise<{ok:boolean, supported?:boolean, dirty?:boolean, upToDate?:boolean, canFastForward?:boolean,
 *   from?:string, to?:string, commits?:Array<{short:string,date:string,subject:string}>, shortstat?:string, error?:string}>}
 */
export async function previewSelfUpdate(root, { run = spawn, exists = existsSync, timeoutMs = 60000 } = {}) {
  const cap = selfUpdateCapability(root, { exists });
  if (!cap.supported) return { ok: false, supported: false, error: cap.reason };
  const dirty = await runGit(root, ['status', '--porcelain', '--untracked-files=no'], { run });
  const before = await runGit(root, ['rev-parse', 'HEAD'], { run });
  if (!before.ok) return { ok: false, supported: true, error: `无法读取当前版本：${trim(before.stderr || before.error)}` };
  const fetched = await fetchOriginMain(root, { run, timeout: timeoutMs });
  if (!fetched.ok) return { ok: false, supported: true, error: `拉取上游失败：${trim(fetched.stderr || fetched.error) || 'git fetch 失败'}` };
  const remote = await runGit(root, ['rev-parse', 'FETCH_HEAD'], { run });
  if (!remote.ok) return { ok: false, supported: true, error: '无法解析拉取到的上游提交' };
  const same = remote.stdout === before.stdout;
  // 本地已包含上游（相同，或上游是本地 HEAD 的祖先）：没有落后的提交，无需更新
  const remoteInLocal = same
    ? { ok: true }
    : await runGit(root, ['merge-base', '--is-ancestor', remote.stdout, before.stdout], { run });
  const upToDate = same || remoteInLocal.ok;
  const ancestor = upToDate
    ? { ok: true }
    : await runGit(root, ['merge-base', '--is-ancestor', before.stdout, remote.stdout], { run });
  let commits = [];
  let shortstat = '';
  if (!upToDate) {
    // 即使本地分叉（不能快进），也如实列出上游有而本地没有的提交与改动规模
    const log = await runGit(root, ['log', '--format=%h%x09%ad%x09%s', '--date=short', `${before.stdout}..${remote.stdout}`], { run });
    commits = log.ok && log.stdout
      ? log.stdout.split('\n').filter(Boolean).map((line) => {
        const [short, date, ...rest] = line.split('\t');
        return { short, date, subject: rest.join('\t') };
      })
      : [];
    const stat = await runGit(root, ['diff', '--shortstat', `${before.stdout}...${remote.stdout}`], { run });
    shortstat = stat.ok ? stat.stdout : '';
  }
  return {
    ok: true,
    supported: true,
    dirty: Boolean(dirty.stdout),
    upToDate,
    canFastForward: upToDate ? true : ancestor.ok,
    from: before.stdout,
    to: remote.stdout,
    commits,
    shortstat,
  };
}

/**
 * 执行一次更新（异步）。`onStage(stage, progress, detail)` 用于给界面报进度。
 *
 * `preserveLocal: false`（默认）保持严格安全边界：工作区有未提交改动或本地分支分叉时拒绝。
 * `preserveLocal: true`（界面在预览发现本地改动、经用户确认后才传）：
 *   - 未提交的已跟踪改动：合并前 `git stash`，合并后 `git stash pop` 恢复；
 *   - 本地分叉提交：用 `git merge --no-edit` 把上游合入当前分支（保留本地提交历史，不改写历史）；
 *   - 任一步冲突：`git reset --hard` 回到更新前并恢复暂存改动，不留下半截冲突状态。
 * @returns {Promise<{ok:boolean, updated?:boolean, upToDate?:boolean, from?:string, to?:string, sha?:string,
 *   preserved?:{dirty:boolean, merged:boolean}, error?:string}>}
 */
export async function runSelfUpdate(root, {
  run = spawn, exists = existsSync, timeoutMs = 90000, onStage = null, preserveLocal = false,
} = {}) {
  const report = (stage, progress, detail = {}) => {
    try { onStage?.(stage, progress, detail); } catch { /* 进度回调失败不影响更新 */ }
  };
  report('preflight', 8);
  const cap = selfUpdateCapability(root, { exists });
  if (!cap.supported) return { ok: false, error: cap.reason };

  const dirty = await runGit(root, ['status', '--porcelain', '--untracked-files=no'], { run });
  if (!dirty.ok) return { ok: false, error: `无法检查工作区状态：${trim(dirty.stderr || dirty.error) || 'git status 失败'}` };
  const hasDirty = Boolean(dirty.stdout);
  if (hasDirty && !preserveLocal) {
    return { ok: false, error: '本地有未提交的修改，自动更新可能覆盖它们，已取消；请先提交或还原后再试' };
  }

  const before = await runGit(root, ['rev-parse', 'HEAD'], { run });
  if (!before.ok) return { ok: false, error: `无法读取当前版本：${trim(before.stderr || before.error)}` };
  report('fetching', 18, { from: before.stdout });

  const fetched = await fetchOriginMain(root, { run, timeout: timeoutMs });
  if (!fetched.ok) return { ok: false, error: `拉取上游失败：${trim(fetched.stderr || fetched.error) || 'git fetch 失败'}` };
  report('fetching', 38, { from: before.stdout });

  const remote = await runGit(root, ['rev-parse', 'FETCH_HEAD'], { run });
  if (!remote.ok) return { ok: false, error: '无法解析拉取到的上游提交' };

  if (remote.stdout === before.stdout) {
    report('done', 100, { from: before.stdout, to: remote.stdout });
    return { ok: true, updated: false, upToDate: true, from: before.stdout, to: remote.stdout, sha: before.stdout };
  }

  report('merging', 55, { from: before.stdout, to: remote.stdout });
  const ancestor = await runGit(root, ['merge-base', '--is-ancestor', before.stdout, remote.stdout], { run });
  const diverged = !ancestor.ok;
  if (diverged && !preserveLocal) {
    return { ok: false, error: '本地分支有未同步到上游的提交，无法快进更新；请手动处理' };
  }

  let stashed = false;
  const restoreStash = async () => {
    if (!stashed) return { ok: true };
    const popped = await runGit(root, ['stash', 'pop'], { run });
    if (!popped.ok) return { ok: false, error: trim(popped.stderr || popped.error) || 'git stash pop 失败' };
    stashed = false;
    return { ok: true };
  };
  /** 冲突/失败时回到更新前的 HEAD，再把暂存的本地修改原样放回去。 */
  const abortUpdate = async (reason) => {
    await runGit(root, ['merge', '--abort'], { run });
    const reset = await runGit(root, ['reset', '--hard', before.stdout], { run, timeout: timeoutMs });
    if (!reset.ok) return `${reason}；回滚到更新前失败，请手动检查工作区（本地修改保存在 git stash 中）`;
    const restored = await restoreStash();
    return restored.ok ? reason : `${reason}；恢复本地修改失败：${restored.error}`;
  };

  if (hasDirty) {
    const stash = await runGit(root, ['stash', 'push', '--quiet', '-m', 'workbuddy-bridge-self-update'], { run });
    if (!stash.ok) return { ok: false, error: `暂存本地修改失败：${trim(stash.stderr || stash.error) || 'git stash 失败'}` };
    stashed = true;
  }

  const merged = diverged
    ? await runGit(root, ['merge', '--no-edit', 'FETCH_HEAD'], { run, timeout: timeoutMs })
    : await runGit(root, ['merge', '--ff-only', remote.stdout], { run, timeout: timeoutMs });
  if (!merged.ok) {
    const detail = trim(merged.stderr || merged.stdout || merged.error);
    if (diverged) {
      return { ok: false, error: await abortUpdate(`本地提交与上游改动有冲突，无法自动合并，已取消更新并恢复原样：${detail}`), from: before.stdout, to: remote.stdout };
    }
    if (preserveLocal) {
      return { ok: false, error: await abortUpdate(`更新失败（工作区可能有改动），已恢复原样：${detail}`), from: before.stdout, to: remote.stdout };
    }
    return { ok: false, error: `更新失败（工作区可能有改动）：${detail}` };
  }

  const after = await runGit(root, ['rev-parse', 'HEAD'], { run });
  const sha = after.ok ? after.stdout : remote.stdout;
  if (stashed) {
    const restored = await restoreStash();
    if (!restored.ok) {
      return { ok: false, error: await abortUpdate(`本地未提交的修改与上游更新冲突，已取消更新并恢复原样：${restored.error}`), from: before.stdout, to: sha };
    }
  }
  report('done', 75, { from: before.stdout, to: sha });
  return {
    ok: true,
    updated: true,
    upToDate: false,
    from: before.stdout,
    to: sha,
    sha,
    preserved: { dirty: hasDirty, merged: diverged },
  };
}

/**
 * 回滚到指定提交（仅本地已存在、且工作区干净的 fast rollback；保留未跟踪文件）。
 * @returns {Promise<{ok:boolean, updated?:boolean, upToDate?:boolean, from?:string, to?:string, sha?:string, error?:string}>}
 */
export async function runSelfRollback(root, sha, { run = spawn, exists = existsSync, timeoutMs = 60000, onStage = null } = {}) {
  const report = (stage, progress, detail = {}) => {
    try { onStage?.(stage, progress, detail); } catch { /* 忽略 */ }
  };
  const target = typeof sha === 'string' ? sha.trim() : '';
  if (!target) return { ok: false, error: '缺少要回滚到的提交' };
  report('preflight', 8);
  const cap = selfUpdateCapability(root, { exists });
  if (!cap.supported) return { ok: false, error: cap.reason };
  const dirty = await checkDirty(root, run);
  if (!dirty.ok) return { ok: false, error: dirty.error };
  const valid = await runGit(root, ['cat-file', '-e', `${target}^{commit}`], { run });
  if (!valid.ok) return { ok: false, error: '本地找不到要回滚到的提交' };
  const before = await runGit(root, ['rev-parse', 'HEAD'], { run });
  if (!before.ok) return { ok: false, error: `无法读取当前版本：${trim(before.stderr || before.error)}` };
  if (before.stdout === target) {
    report('done', 100, { from: before.stdout, to: target });
    return { ok: true, updated: false, upToDate: true, from: before.stdout, to: target, sha: target };
  }
  report('merging', 50, { from: before.stdout, to: target });
  const reset = await runGit(root, ['reset', '--hard', target], { run, timeout: timeoutMs });
  if (!reset.ok) return { ok: false, error: `回滚失败：${trim(reset.stderr || reset.error)}` };
  const after = await runGit(root, ['rev-parse', 'HEAD'], { run });
  const to = after.ok ? after.stdout : target;
  report('done', 75, { from: before.stdout, to });
  return { ok: true, updated: true, from: before.stdout, to, sha: to };
}
