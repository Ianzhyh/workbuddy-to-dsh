/**
 * 更新健康回滚端到端测试：真实 git 仓库 + 真实 tools/restart-console.mjs 子进程。
 *
 * 模拟“更新后新版本控制台起不来/健康检查不过”，验证：
 *   1. 脚本能自动 git reset --hard 回滚到旧提交；
 *   2. 旧版本真的被拉起并 /api/version 200（不是只测回滚函数）；
 *   3. .update-history.json 状态/错误如实说明回滚到了哪个版本。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const OLD_SERVER = `
import { createServer } from 'node:http';
const port = Number(process.env.DASHBOARD_PORT || 8792);
const server = createServer((req, res) => {
  if (req.url === '/api/version') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, pid: process.pid, version: '1.0.0-old' }));
    return;
  }
  res.writeHead(404); res.end();
});
server.listen(port, '127.0.0.1');
`;

const BROKEN_HTTP_SERVER = `
import { createServer } from 'node:http';
const port = Number(process.env.DASHBOARD_PORT || 8792);
const server = createServer((req, res) => {
  res.writeHead(503, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ ok: false, pid: process.pid, version: '2.0.0-broken' }));
});
server.listen(port, '127.0.0.1');
`;

const BROKEN_CRASH_SERVER = `
process.exit(1);
`;

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

function git(root, args) {
  const r = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, `git ${args.join(' ')} 失败：${r.stderr}`);
  return String(r.stdout || '').trim();
}

function hasGit() {
  try { return spawnSync('git', ['--version'], { windowsHide: true }).status === 0; } catch { return false; }
}

async function probeVersion(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/version`, { signal: AbortSignal.timeout(1200) });
    let body = null;
    try { body = await res.json(); } catch { /* ignore */ }
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

async function killPid(pid) {
  if (!(pid > 0) || pid === process.pid) return;
  try { process.kill(pid, 'SIGTERM'); } catch { /* 已退出 */ }
  await new Promise((r) => setTimeout(r, 150));
  try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
}

for (const scenario of [
  { name: '新版本健康检查不过（503 且仍占端口）', code: BROKEN_HTTP_SERVER },
  { name: '新版本拉起即崩溃（端口释放）', code: BROKEN_CRASH_SERVER },
]) {
  test(`更新健康回滚端到端：${scenario.name} → 自动滚回旧版且旧版正常提供服务`, { timeout: 40_000, skip: !hasGit() }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'wb-restart-e2e-'));
    const port = await freePort();
    t.after(async () => {
      const now = await probeVersion(port);
      if (now.body && now.body.pid) await killPid(Number(now.body.pid));
      try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    mkdirSync(join(root, 'dashboard'), { recursive: true });
    mkdirSync(join(root, 'tools'), { recursive: true });
    cpSync(join(REPO_ROOT, 'tools', 'restart-console.mjs'), join(root, 'tools', 'restart-console.mjs'));
    writeFileSync(join(root, 'dashboard', 'server.mjs'), OLD_SERVER, 'utf8');
    git(root, ['init', '-q']);
    git(root, ['config', 'user.name', 'test']);
    git(root, ['config', 'user.email', 'test@example.invalid']);
    git(root, ['add', '.']);
    git(root, ['commit', '-q', '-m', 'old healthy console']);
    const oldSha = git(root, ['rev-parse', 'HEAD']);

    writeFileSync(join(root, 'dashboard', 'server.mjs'), scenario.code, 'utf8');
    git(root, ['add', 'dashboard/server.mjs']);
    git(root, ['commit', '-q', '-m', 'new broken console']);
    const newSha = git(root, ['rev-parse', 'HEAD']);

    writeFileSync(join(root, 'dashboard', '.update-history.json'), JSON.stringify([
      { at: new Date().toISOString(), action: 'update', from: oldSha, to: newSha, status: 'restarting' },
    ], null, 2), 'utf8');

    const run = spawnSync(process.execPath, [
      join(root, 'tools', 'restart-console.mjs'),
      '--parent', '0',
      '--port', String(port),
      '--action', 'update',
      '--from', oldSha,
      '--to', newSha,
      '--rollback-sha', oldSha,
      '--health-timeout-ms', '1200',
      '--rollback-timeout-ms', '6000',
    ], {
      cwd: root,
      env: { ...process.env, DASHBOARD_PORT: String(port), DASHBOARD_OPEN_BROWSER: '0' },
      encoding: 'utf8',
      windowsHide: true,
      timeout: 35_000,
    });
    assert.equal(run.error, undefined, `restart-console 子进程异常：${run.error}`);
    assert.equal(run.status, 0, `回滚流程应成功退出 0，实际 ${run.status}\nstdout=${run.stdout}\nstderr=${run.stderr}\nlog=${existsSync(join(root, 'dashboard', 'update.log')) ? readFileSync(join(root, 'dashboard', 'update.log'), 'utf8') : ''}`);

    // 1) git 已回滚到旧提交
    assert.equal(git(root, ['rev-parse', 'HEAD']), oldSha, 'HEAD 必须回到旧版本提交');
    // 2) 旧版本真的能跑（HTTP 200 + version=old）
    const live = await probeVersion(port);
    assert.equal(live.status, 200, `旧版本应恢复服务：${JSON.stringify(live)}`);
    assert.equal(live.body?.version, '1.0.0-old');
    assert.ok(Number(live.body?.pid) > 0);
    // 3) 报告如实说明：rolled-back + 错误里有新旧版本 + pid
    const history = JSON.parse(readFileSync(join(root, 'dashboard', '.update-history.json'), 'utf8'));
    assert.equal(history[0].status, 'rolled-back');
    assert.equal(Number(history[0].pid), Number(live.body.pid));
    assert.match(String(history[0].error), new RegExp(`新版本（${newSha.slice(0, 7)}）`));
    assert.match(String(history[0].error), /健康检查|未能启动|启动失败/);
    assert.match(String(history[0].error), /自动回滚|自动回退/);
    assert.match(String(history[0].error), new RegExp(oldSha.slice(0, 7)));
    assert.match(String(history[0].error), /旧版本已恢复运行|已恢复/);
    const logText = readFileSync(join(root, 'dashboard', 'update.log'), 'utf8');
    assert.match(logText, /rollback server ok/);
  });
}

test('更新健康回滚端到端（archive 非 git 模式）：新版本 503 → 从备份快照还原并恢复旧版服务', { timeout: 40_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'wb-restart-arch-e2e-'));
  const port = await freePort();
  t.after(async () => {
    const now = await probeVersion(port);
    if (now.body && now.body.pid) await killPid(Number(now.body.pid));
    try { rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  const oldSha = '1111111111111111111111111111111111111111';
  const newSha = '2222222222222222222222222222222222222222';
  mkdirSync(join(root, 'dashboard', '.update-backup', 'previous', 'files', 'dashboard'), { recursive: true });
  mkdirSync(join(root, 'tools'), { recursive: true });
  cpSync(join(REPO_ROOT, 'tools', 'restart-console.mjs'), join(root, 'tools', 'restart-console.mjs'));
  // 备份保存旧健康版；当前目录放坏新版和模拟新增文件
  writeFileSync(join(root, 'dashboard', '.update-backup', 'previous', 'files', 'dashboard', 'server.mjs'), OLD_SERVER, 'utf8');
  writeFileSync(join(root, 'dashboard', '.update-backup', 'previous', 'manifest.json'), JSON.stringify({
    from: oldSha,
    to: newSha,
    overwritten: ['dashboard/server.mjs'],
    added: ['added-by-v2.mjs'],
  }, null, 2), 'utf8');
  writeFileSync(join(root, 'dashboard', 'server.mjs'), BROKEN_HTTP_SERVER, 'utf8');
  writeFileSync(join(root, 'added-by-v2.mjs'), '// should be deleted on rollback\n', 'utf8');
  writeFileSync(join(root, 'dashboard', '.upstream-state.json'), JSON.stringify({ lastSeenSha: newSha }), 'utf8');
  writeFileSync(join(root, 'dashboard', '.update-history.json'), JSON.stringify([
    { at: new Date().toISOString(), action: 'update', from: oldSha, to: newSha, status: 'restarting' },
  ], null, 2), 'utf8');

  const run = spawnSync(process.execPath, [
    join(root, 'tools', 'restart-console.mjs'),
    '--parent', '0',
    '--port', String(port),
    '--action', 'update',
    '--mode', 'archive',
    '--from', oldSha,
    '--to', newSha,
    '--rollback-sha', oldSha,
    '--health-timeout-ms', '1200',
    '--rollback-timeout-ms', '6000',
  ], {
    cwd: root,
    env: { ...process.env, DASHBOARD_PORT: String(port), DASHBOARD_OPEN_BROWSER: '0' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 35_000,
  });
  assert.equal(run.error, undefined, `restart-console 子进程异常：${run.error}`);
  assert.equal(run.status, 0, `archive 回滚应退出 0，实际 ${run.status}\nstderr=${run.stderr}\nlog=${existsSync(join(root, 'dashboard', 'update.log')) ? readFileSync(join(root, 'dashboard', 'update.log'), 'utf8') : ''}`);

  assert.equal(readFileSync(join(root, 'dashboard', 'server.mjs'), 'utf8'), OLD_SERVER);
  assert.equal(existsSync(join(root, 'added-by-v2.mjs')), false);
  assert.equal(JSON.parse(readFileSync(join(root, 'dashboard', '.upstream-state.json'), 'utf8')).lastSeenSha, oldSha);
  const live = await probeVersion(port);
  assert.equal(live.status, 200);
  assert.equal(live.body?.version, '1.0.0-old');
  const history = JSON.parse(readFileSync(join(root, 'dashboard', '.update-history.json'), 'utf8'));
  assert.equal(history[0].status, 'rolled-back');
  assert.match(String(history[0].error), new RegExp(oldSha.slice(0, 7)));
});
