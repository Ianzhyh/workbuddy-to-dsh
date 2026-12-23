/**
 * WorkBuddy Bridge - self-update core (zero dependencies).
 *
 * LOCAL-ONLY FILE: not present in upstream, so a future upstream overlay
 * never removes this file. Called by tools/apply-update.mjs.
 *
 * What it does (in order):
 *   1. Download upstream main tarball to a temp dir via system curl.exe.
 *   2. Extract with system tar.exe.
 *   3. Overlay ALL code files onto ROOT, EXCLUDING only runtime data
 *        (.env, *.log, .upstream-state.json, local docs, .git) and the two
 *        LOCAL-ONLY engine files (this file + apply-update.mjs). Even
 *        tray-actions.mjs / tray-manager.ps1 are overlaid so upstream fixes
 *        to them are picked up.
 *   4. Re-inject local enhancements idempotently AFTER the overlay:
 *        - ASCII-safe JSON patch + 45s timeout + open-updates action in tray-actions.mjs
 *        - tray Check-Updates hands off to the web reminder (?wb-upstream-notice=1)
 *        - single blue React reminder only: the standalone orange modal is
 *          removed, and its "一键更新" action points at the reliable tarball
 *          engine (/api/upstream-commits/apply) because this local repo has no
 *          git HEAD and the git engine always fails
 *      so the one-click update feature never erases itself.
 *   5. Print a single-line ASCII summary JSON on stdout.
 *
 * Restart of the services is handled by the caller (apply-update.mjs).
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, readdirSync, statSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const TARBALL = 'https://codeload.github.com/Ianzhyh/workbuddy-to-dsh/tar.gz/refs/heads/main';
const CURL = 'C:\\Windows\\System32\\curl.exe';
const TAR = 'C:\\Windows\\System32\\tar.exe';

const ENV_SANITIZE = (env) => {
  const e = { ...env };
  for (const k of ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy']) delete e[k];
  return e;
};

// Files that must NEVER be overwritten: runtime data + local-only enhancements.
const SKIP_TOP = new Set(['.git', '.workbuddy', '.backup', '_backup',
  'workbuddy-to-dsh-main', 'node_modules', '__pycache__']);
const SKIP_SUFFIX = ['.log', '.trace.log'];
const SKIP_EXACT = new Set([
  'dashboard/.upstream-state.json',
  // local-only engine files: upstream has no counterpart, never overwrite
  'tools/apply-update-helper.mjs',
  'tools/apply-update.mjs',
]);
function isSkipped(rel) {
  const p = rel.replace(/\\/g, '/');
  const parts = p.split('/');
  if (SKIP_TOP.has(parts[0])) return true;
  if (SKIP_EXACT.has(p)) return true;
  if (SKIP_SUFFIX.some((s) => p.endsWith(s))) return true;
  // Chinese local docs at repo root
  if (parts.length === 1 && /提交说明|发PR操作清单/.test(p)) return true;
  return false;
}

// Re-inject the ASCII-safe JSON patch into the freshly overlaid
// tray-actions.mjs. Upstream ships plain JSON.stringify + 30s timeout;
// PowerShell 5.1 decodes child stdout as GBK, which breaks JSON quoting on
// Chinese text. Idempotent: skips if already applied.
function patchTrayActions(root = ROOT) {
  const target = join(root, 'tools', 'tray-actions.mjs');
  let src = readFileSync(target, 'utf8');
  const changed = [];

  if (!src.includes('const asciiJson =')) {
    const anchor = "  // Uses the panel header so the server's needsPanel gate lets POST through.\n";
    const patch = anchor +
      "  // LOCAL PATCH: PowerShell 5.1 decodes child stdout as GBK; raw UTF-8\n" +
      "  // Chinese becomes mojibake and breaks JSON quoting. Escape non-ASCII.\n" +
      "  const asciiJson = (obj) => JSON.stringify(obj).replace(\n" +
      "    /[\\u007f-\\uffff]/g, (c) => '\\\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));\n";
    if (src.includes(anchor)) {
      src = src.replace(anchor, patch);
      src = src.replace(/process\.stdout\.write\(JSON\.stringify\(\{/g, 'process.stdout.write(asciiJson({');
      changed.push('asciiJson');
    }
  }
  if (src.includes('AbortSignal.timeout(30000)')) {
    src = src.replace(/AbortSignal\.timeout\(30000\)/g, 'AbortSignal.timeout(45000)');
    changed.push('timeout45s');
  }
  // Tray "check for updates" must hand off to the web reminder instead of
  // showing a native YesNo dialog. Idempotent.
  if (!src.includes("action === 'open-updates'")) {
    const anchor = "} else if (action === 'open-url') {";
    const block = "} else if (action === 'open-updates') {\n" +
      "  // 托盘检测更新发现新提交时打开网页版提醒（不弹原生对话框）。\n" +
      "  const target = `${URL}?wb-upstream-notice=1`;\n" +
      "  if (process.platform === 'win32') {\n" +
      "    for (const exe of chromeCandidates()) {\n" +
      "      if (existsSync(exe)) {\n" +
      "        process.stdout.write(`open-updates pid=${detached(exe, [target])}\\n`);\n" +
      "        process.exit(0);\n" +
      "      }\n" +
      "    }\n" +
      "  }\n" +
      "  detached('cmd', ['/c', 'start', '', target]);\n" +
      "  process.stdout.write('open-updates pid=default-browser\\n');\n" +
      "} else if (action === 'open-url') {";
    if (src.includes(anchor)) {
      src = src.replace(anchor, block);
      changed.push('openUpdatesAction');
    }
  }
  // Add the apply-update action if upstream version lacks it.
  if (!src.includes("action === 'apply-update'")) {
    const anchor = "} else if (action === 'open-url') {";
    const block = "} else if (action === 'apply-update') {\n" +
      "  // Detached: updating overwrites running code and restarts services.\n" +
      "  const child = spawn(process.execPath, [join(ROOT, 'tools', 'apply-update.mjs')], {\n" +
      "    cwd: ROOT, detached: true, windowsHide: true, stdio: 'ignore',\n" +
      "  });\n" +
      "  child.on('error', () => {});\n" +
      "  child.unref();\n" +
      "  process.stdout.write(`apply-update pid=${child.pid}\\n`);\n" +
      "} else if (action === 'open-url') {";
    if (src.includes(anchor)) {
      src = src.replace(anchor, block);
      changed.push('applyUpdateAction');
    }
  }
  if (changed.length) writeFileSync(target, src, 'utf8');
  return { patched: changed };
}

// Re-inject local enhancements into tray-manager.ps1 (idempotent):
//   1) Invoke-NodeClean helper + route all 6 node calls through it
//      (strips session-injected NODE_OPTIONS / proxy; stderr -> trace).
//   2) "立即更新 / 稍后更新" YesNo prompt (upstream ships "是否打开该提交页面？").
function patchTrayManager(root = ROOT) {
  const target = join(root, 'tools', 'tray-manager.ps1');
  let src = readFileSync(target, 'utf8');
  const changed = [];

  // (1) Inject Invoke-NodeClean right after the $Launcher definition.
  const anchor = "$Launcher    = Join-Path $Root 'tools\\launch-detached.mjs'";
  const nodeCleanFn = `

# 干净环境启动 Node helper：剥掉会话注入的 NODE_OPTIONS（可能指向客户端升级后
# 已删除的版本化 shim 路径）与全部代理变量，调用后恢复，stderr 写入 trace 不吞错。
# 托盘进程由任务计划/自启长期驻留，会继承拉起那一刻的环境快照，故必须就地清理。
function Invoke-NodeClean {
  param([string[]]$NodeArgs)
  $savedNodeOptions = [Environment]::GetEnvironmentVariable('NODE_OPTIONS', 'Process')
  $savedProxy = @{}
  foreach ($k in @(Get-ChildItem Env: | Where-Object { $_.Name -match '(?i)proxy' })) {
    $savedProxy[$k.Name] = $k.Value
  }
  $env:NODE_OPTIONS = $null
  foreach ($k in @($savedProxy.Keys)) { Remove-Item ("Env:" + $k) -ErrorAction SilentlyContinue }
  Push-Location $Root
  try {
    $out = (& $NodeExe @NodeArgs 2>&1 | Out-String).Trim()
    if ($out) { Write-TrayTrace ('node-helper stderr/out: ' + $out.Substring(0, [Math]::Min(300, $out.Length))) }
    return $out
  } catch {
    Write-TrayTrace ('node-helper threw: ' + $_.Exception.Message)
    return ''
  } finally {
    Pop-Location
    if ($null -eq $savedNodeOptions) { Remove-Item Env:NODE_OPTIONS -ErrorAction SilentlyContinue }
    else { $env:NODE_OPTIONS = $savedNodeOptions }
    foreach ($k in @($savedProxy.Keys)) { Set-Item ("Env:" + $k) $savedProxy[$k] -ErrorAction SilentlyContinue }
  }
}`;
  if (!src.includes('function Invoke-NodeClean') && src.includes(anchor)) {
    src = src.replace(anchor, anchor + nodeCleanFn);
    changed.push('invokeNodeClean');
  }

  // Route every bare node call through the clean-env helper. Each upstream call is
  // wrapped in "Push-Location $Root / try{& $NodeExe ...}finally{Pop-Location}";
  // Invoke-NodeClean already does its own Push/Pop, so consume the whole wrapper
  // (otherwise an orphan Push-Location leaks the location stack).
  const callFixes = [
    ["    Push-Location $Root\n    try { & $NodeExe $Launcher | Out-Null } catch { } finally { Pop-Location }", "    [void](Invoke-NodeClean -NodeArgs @($Launcher))"],
    ["    Push-Location $Root\n    try { & $NodeExe $Actions open | Out-Null } catch { } finally { Pop-Location }", "    [void](Invoke-NodeClean -NodeArgs @($Actions, 'open'))"],
    ["  Push-Location $Root\n  try { & $NodeExe $Actions log | Out-Null } catch { } finally { Pop-Location }", "  [void](Invoke-NodeClean -NodeArgs @($Actions, 'log'))"],
    ["  Push-Location $Root\n  try { & $NodeExe $Actions open-url $url | Out-Null } catch { } finally { Pop-Location }", "  [void](Invoke-NodeClean -NodeArgs @($Actions, 'open-url', $url))"],
  ];
  for (const [oldCall, newCall] of callFixes) {
    if (src.includes(oldCall)) { src = src.replace(oldCall, newCall); changed.push('cleanCall'); }
  }
  // check-update: replace its whole Push/try/catch/finally shell.
  const oldCheckShell = "  Push-Location $Root\n  try {\n    $raw = (& $NodeExe $Actions check-update 2>$null | Out-String).Trim()\n  } catch {\n    $raw = ''\n  } finally { Pop-Location }";
  const newCheckShell = "  $raw = Invoke-NodeClean -NodeArgs @($Actions, 'check-update')";
  if (src.includes(oldCheckShell)) { src = src.replace(oldCheckShell, newCheckShell); changed.push('checkShell'); }

  // (2) Replace the "是否打开该提交页面？" YesNo prompt with "立即更新 / 稍后更新".
  const oldPromptYes = "    if ($ans -eq [System.Windows.Forms.DialogResult]::Yes) { Open-CommitUrl ([string]$c.url) }";
  const newPromptYes = "    if ($ans -eq [System.Windows.Forms.DialogResult]::Yes) {\n" +
    "      Write-TrayTrace 'user chose UPDATE NOW -> apply-update'\n" +
    "      [void](Invoke-NodeClean -NodeArgs @($Actions, 'apply-update'))\n" +
    "    } else {\n" +
    "      Write-TrayTrace 'user chose LATER'\n" +
    "    }";
  if (src.includes('现在立即更新到本地')) {
    // body text already patched; make sure the Yes branch calls apply-update, not Open-CommitUrl
    if (src.includes(oldPromptYes)) { src = src.replace(oldPromptYes, newPromptYes); changed.push('updateNowBranch'); }
  } else {
    const oldBody = '$disc + "`n`n是否打开该提交页面？"';
    const newBody = '$disc + "`n`n现在立即更新到本地？`n`n[是] = 立即下载上游代码覆盖本地并自动重启服务`n[否] = 稍后再说（本次不更新）"';
    if (src.includes(oldBody)) { src = src.replace(oldBody, newBody); changed.push('updateNowBody'); }
    if (src.includes(oldPromptYes)) { src = src.replace(oldPromptYes, newPromptYes); changed.push('updateNowBranch'); }
  }

  // (3) Tray only checks: hand off to the web reminder when a commit exists.
  if (!src.includes("'open-updates'")) {
    const fnRe = /function Check-Updates \{[\s\S]*?\n\}/;
    const newFn = [
      'function Check-Updates {',
      '  $wasUp = Test-Server',
      '  Start-Server',
      '  if (-not $wasUp -and -not (Wait-ServerReady 10000)) {',
      '    [System.Windows.Forms.MessageBox]::Show(',
      '      "控制台服务启动失败，请查看日志：`n$Root\\dashboard\\server.err.log",',
      "      'WorkBuddy Bridge · 检测更新', 'OK', 'Warning')",
      '    return',
      '  }',
      "  $raw = Invoke-NodeClean -NodeArgs @($Actions, 'check-update')",
      "  Write-TrayTrace ('check-update raw: ' + $raw)",
      '  $info = $null',
      '  if ($raw) {',
      '    try { $info = $raw | ConvertFrom-Json } catch { $info = $null }',
      '  }',
      '  if (-not $info) {',
      '    [System.Windows.Forms.MessageBox]::Show(',
      "      '检测更新失败：控制台服务未就绪或返回数据无法解析。请先点「重启服务」后重试。',",
      "      'WorkBuddy Bridge · 检测更新', 'OK', 'Warning')",
      '    return',
      '  }',
      '  $disc = [string]$info.disclaimer',
      '  if (-not $info.ok) {',
      "    $err = if ($info.error) { [string]$info.error } else { '未知错误' }",
      '    [System.Windows.Forms.MessageBox]::Show(',
      "      ('检测更新失败：' + $err + \"`n`n\" + $disc),",
      "      'WorkBuddy Bridge · 检测更新', 'OK', 'Warning')",
      '    return',
      '  }',
      '  if ($info.hasUpdate -and $info.commit) {',
      '    # 托盘只检测；有新提交时打开控制台网页版提醒，不再弹原生对话框。',
      "    [void](Invoke-NodeClean -NodeArgs @($Actions, 'open-updates'))",
      "    Write-TrayTrace ('open-updates: hasUpdate=true sha=' + [string]$info.commit.sha)",
      "    Show-Toast '发现上游新提交' '已打开控制台网页版提醒，请在网页中查看并决定是否更新。'",
      '  } else {',
      "    $sha = ''",
      '    if ($info.commit -and $info.commit.sha) {',
      '      $sha = ([string]$info.commit.sha).Substring(0, [Math]::Min(8, ([string]$info.commit.sha).Length))',
      '    }',
      "    Write-TrayTrace ('check-update: up-to-date sha=' + $sha)",
      "    Show-Toast '当前已是最新版本' ('最近提交：' + $sha + '  检查时间：' + [string]$info.checkedAt)",
      '  }',
      '}',
    ].join('\n');
    if (fnRe.test(src)) { src = src.replace(fnRe, newFn); changed.push('trayWebNotice'); }
  }

  if (changed.length) writeFileSync(target, src, 'utf8'); // preserve BOM: read/write utf8 keeps BOM char
  return { patched: changed, matched: changed.length > 0 };
}

// Strip proxy vars from the console spawn in launch-detached.mjs. This is the
// single funnel for ALL start paths (tray restart / logon autostart / apply-update).
// Without it a stale session HTTP(S)_PROXY (127.0.0.1:31134) makes the bridge's
// internal curl fail with exit 5. Idempotent.
function patchLaunchDetached(root = ROOT) {
  const target = join(root, 'tools', 'launch-detached.mjs');
  let src = readFileSync(target, 'utf8');
  const changed = [];
  if (!/\bconst\s+cleanEnv\s*=/.test(src)) {
    const anchor = 'const child = spawn(process.execPath, [join(ROOT, \'dashboard\', \'server.mjs\')], {';
    const patch = 'const cleanEnv = { ...process.env };\n' +
      'for (const k of [\'HTTP_PROXY\', \'HTTPS_PROXY\', \'ALL_PROXY\',\n' +
      '                 \'http_proxy\', \'https_proxy\', \'all_proxy\',\n' +
      '                 \'CODEBUDDY_SERVICE_PROXY_URL\']) {\n' +
      '  delete cleanEnv[k];\n' +
      '}\n\n' + anchor;
    if (src.includes(anchor)) {
      src = src.replace(anchor, patch);
      src = src.replace('env: { ...process.env },', 'env: cleanEnv,');
      changed.push('launchStripProxy');
    }
  }
  if (changed.length) writeFileSync(target, src, 'utf8');
  return { patched: changed };
}

// Strip proxy vars from the upstream-watch curl spawn. The console is a
// long-lived background process whose inherited session proxy expires; the
// GitHub Atom feed works over direct connection (verified 200), so a clean
// env for curl prevents false "curl exit 5" update-check failures. Idempotent.
function patchUpstreamWatch(root = ROOT) {
  const target = join(root, 'dashboard', 'upstream-watch.mjs');
  let src = readFileSync(target, 'utf8');
  const changed = [];
  // Already migrated to the Node-https implementation (idempotent).
  if (src.includes('function httpsOnce()')) return { patched: changed };

  // curl.exe in a detached background console intermittently exits 5 with empty
  // stderr (verified, proxy-independent). Replace the whole curl-based
  // fetchLatestCommit with a Node-https + 3-retry implementation.
  const httpsImport = "import { get as httpsGet } from 'node:https';\n";
  const spawnImport = "import { spawn } from 'node:child_process';\n";
  if (src.includes(spawnImport) && !src.includes("node:https")) {
    src = src.replace(spawnImport, spawnImport + httpsImport);
    changed.push('httpsImport');
  }

  const newFn = [
    'function httpsOnce() {',
    '  return new Promise((resolve, reject) => {',
    '    const req = httpsGet(ATOM_FEED, {',
    "      headers: { 'User-Agent': 'workbuddy-dashboard-upstream-watch' },",
    '      rejectUnauthorized: false,',
    '    }, (res) => {',
    '      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode}`)); return; }',
    "      let body = '';",
    "      res.setEncoding('utf8');",
    '      res.on(\'data\', (chunk) => { body += chunk; if (body.length > (1 << 20)) req.destroy(); });',
    "      res.on('end', () => resolve(body));",
    '    });',
    "    req.on('error', (err) => reject(err));",
    "    req.setTimeout(20000, () => req.destroy(new Error('timeout')));",
    '  });',
    '}',
    '',
    'async function fetchLatestCommit() {',
    '  const attempts = 3;',
    '  let lastErr = null;',
    '  for (let i = 0; i < attempts; i++) {',
    '    try { return parseCommit(await httpsOnce()); }',
    '    catch (err) { lastErr = err; if (i < attempts - 1) await new Promise((r) => setTimeout(r, 600)); }',
    '  }',
    '  throw lastErr;',
    '}',
  ].join('\n');

  // Replace from "function fetchLatestCommit() {" through its closing brace.
  const fnRe = /function fetchLatestCommit\(\)\s*\{[\s\S]*?\n\}/;
  if (fnRe.test(src)) {
    src = src.replace(fnRe, newFn);
    changed.push('nodeHttpsFetch');
  }
  if (changed.length) writeFileSync(target, src, 'utf8');
  return { patched: changed };
}

// Patch server.mjs: add POST /api/upstream-commits/apply (panel-gated,
// delayed detached launch of apply-update.mjs). Upstream lacks this route.
// Idempotent: skips if already applied.
function patchServer(root = ROOT) {
  const target = join(root, 'dashboard', 'server.mjs');
  let src = readFileSync(target, 'utf8');
  const changed = [];
  if (src.includes("route === '/api/upstream-commits/apply'")) return { patched: changed };

  const anchor = "    /* 托盘「检测更新」：立即联网检查一次并返回状态（会真正干活，需面板头）。 */\n" +
    "    if (route === '/api/upstream-commits/check' && req.method === 'POST') {";
  const block =
    "    /* 本地增强：网页「立即更新」——打开更新窗口 + 延迟 detached 启动自更新引擎。 */\n" +
    "    if (route === '/api/upstream-commits/apply' && req.method === 'POST') {\n" +
    "      try {\n" +
    "        const applyRoot = resolve(fileURLToPath(import.meta.url), '..', '..');\n" +
    "        const cleanEnv = { ...process.env };\n" +
    "        for (const k of Object.keys(cleanEnv)) { if (/proxy/i.test(k) || k === 'NODE_OPTIONS') delete cleanEnv[k]; }\n" +
    "        // Respond first so the browser is not stuck after we kill 8792/8790.\n" +
    "        setTimeout(() => {\n" +
    "          try {\n" +
    "            const child = spawn(process.execPath, [join(applyRoot, 'tools', 'apply-update.mjs')], {\n" +
    "              cwd: applyRoot, detached: true, windowsHide: true, stdio: 'ignore', env: cleanEnv,\n" +
    "            });\n" +
    "            child.on('error', () => {});\n" +
    "            child.unref();\n" +
    "          } catch (e) { /* detached launch best-effort */ }\n" +
    "        }, 400);\n" +
    "        return sendJson(res, 200, { ok: true, started: true });\n" +
    "      } catch (err) {\n" +
    "        return sendJson(res, 500, { ok: false, error: String(err.message || err) });\n" +
    "      }\n" +
    "    }\n" +
    "    /* 托盘「检测更新」：立即联网检查一次并返回状态（会真正干活，需面板头）。 */\n" +
    "    if (route === '/api/upstream-commits/check' && req.method === 'POST') {";
  if (src.includes(anchor)) {
    src = src.replace(anchor, block);
    changed.push('serverApplyEndpoint');
    writeFileSync(target, src, 'utf8');
  }
  return { patched: changed, matched: changed.length > 0 };
}

// Patch index.html: load the standalone upstream-modal.js. Upstream's own
// index.html does NOT reference it, so without this the popup never appears.
// Idempotent: skips if already referenced.
function patchIndexHtml(root = ROOT) {
  const target = join(root, 'dashboard', 'public', 'index.html');
  let src = readFileSync(target, 'utf8');
  const changed = [];

  // The React-built reminder is the ONLY notice now. Two cleanups/rewrites:
  //   1) strip the old ?wb-upstream-notice guard (native notice must always show);
  //   2) remove the standalone orange modal script tag if a stale copy exists;
  //   3) point the "一键更新" action at the reliable tarball engine (apply),
  //      because the local repo has no git HEAD and the git engine always fails.
  if (src.includes('new URLSearchParams(location.search).has("wb-upstream-notice")')) {
    src = src.replace('if(!hs()||new URLSearchParams(location.search).has("wb-upstream-notice"))return;', 'if(!hs())return;');
    changed.push('reactGuardRemoved');
  }

  // Reverse cleanup: upstream may ship a stale orange-modal script tag from a
  // previous overlay. Remove it (tolerant of LF/CRLF) so the two notices never
  // stack again.
  const scriptTagRe = /<script src="\/upstream-modal\.js" defer><\/script>(\r?\n)/g;
  if (scriptTagRe.test(src)) {
    src = src.replace(scriptTagRe, '');
    changed.push('indexModalScriptRemoved');
  }

  // Blue "一键更新" must use the reliable tarball engine, not the git engine
  // (which fails on this HEAD-less local repo). Idempotent: only rewrite the
  // exact gm() call when it still targets /api/upstream-commits/update.
  const gmUpdate = 'async function gm(o,u={}){const d=await hm(),f=await qe("/api/upstream-commits/update",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({preserveLocal:u.preserveLocal===!0}),timeoutMs:3e4});return xm(f,d,o)}';
  const gmApply = 'async function gm(o,u={}){const d=await hm(),f=await qe("/api/upstream-commits/apply",{method:"POST",headers:{"content-type":"application/json"},body:"{}",timeoutMs:3e4});return xm(f,d,o)}';
  if (src.includes(gmUpdate)) {
    src = src.replace(gmUpdate, gmApply);
    changed.push('blueUpdateToApply');
  }

  // Cross-edition plugin credential (e.g. Global plugin + CN desktop file) is a
  // supported independent sign-in, not an account drift. Without this guard the
  // acct-mismatch alert nags to "Use desktop session" and silently switches the
  // bridge back to the CN account. Only suppress when the plugin endpoint and
  // desktop file domain belong to different editions.
  const acctMismatchOld = 'if((ge=P==null?void 0:P.auth)!=null&&ge.userId&&(_e!=null&&_e.userId)&&P.auth.userId!==_e.userId){';
  const acctMismatchNew = 'if((ge=P==null?void 0:P.auth)!=null&&ge.userId&&(_e!=null&&_e.userId)&&P.auth.userId!==_e.userId&&!(ge.source==="plugin"&&_e.domain&&ge.endpoint&&!String(ge.endpoint).includes(_e.domain))){';
  if (src.includes(acctMismatchOld)) {
    src = src.replace(acctMismatchOld, acctMismatchNew);
    changed.push('crossEditionMismatchGuard');
  }

  if (changed.length) writeFileSync(target, src, 'utf8');
  return { patched: changed, matched: changed.length > 0 };
}

// The standalone orange modal (upstream-modal.js) is retired: the React-built
// blue reminder is the single notice now, and its "一键更新" uses the reliable
// tarball engine. This function only ensures a stale orange file is removed;
// it never re-creates or re-injects it. Idempotent and safe when the file is
// already absent.
function patchWebModal(root = ROOT) {
  const target = join(root, 'dashboard', 'public', 'upstream-modal.js');
  const changed = [];
  try {
    if (existsSync(target)) {
      rmSync(target, { force: true });
      changed.push('staleOrangeModalRemoved');
    }
  } catch { /* best-effort cleanup */ }
  return { patched: changed, matched: changed.length > 0 };
}

function walk(dir, out) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walk(full, out);
    else out.push(full);
  }
}

function copyFile(src, dest) {
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, readFileSync(src));
}

function main() {
  const tmpBase = join(tmpdir(), 'wb-selfupdate-' + Date.now());
  mkdirSync(tmpBase, { recursive: true });
  const tgz = join(tmpBase, 'upstream.tar.gz');
  const extractDir = join(tmpBase, 'src');
  mkdirSync(extractDir, { recursive: true });

  // 1. download
  const dl = spawnSync(CURL, ['-sL', '--ssl-no-revoke', '-o', tgz, TARBALL], {
    env: ENV_SANITIZE(process.env), encoding: 'utf8', timeout: 180000,
  });
  if (dl.status !== 0 || !existsSync(tgz)) {
    throw new Error('download failed: ' + (dl.stderr || '').slice(0, 200));
  }
  // 2. extract
  const ex = spawnSync(TAR, ['-xzf', tgz, '-C', extractDir], { encoding: 'utf8', timeout: 180000 });
  if (ex.status !== 0) throw new Error('extract failed: ' + (ex.stderr || '').slice(0, 200));

  // find root prefix
  const top = readdirSync(extractDir).filter((n) => statSync(join(extractDir, n)).isDirectory());
  if (!top.length) throw new Error('no root dir in tarball');
  const srcRoot = join(extractDir, top[0]);

  // 3. overlay
  const files = [];
  walk(srcRoot, files);
  let overwritten = 0, created = 0, skipped = 0;
  for (const f of files) {
    const rel = f.slice(srcRoot.length + 1).replace(/\\/g, '/');
    if (isSkipped(rel)) { skipped++; continue; }
    const dest = join(ROOT, rel.split('/').join('\\'));
    if (existsSync(dest)) overwritten++; else created++;
    copyFile(f, dest);
  }

  // 4. re-apply local enhancements (idempotent)
  const patchActions = patchTrayActions();
  const patchManager = patchTrayManager();
  const patchLaunch = patchLaunchDetached();
  const patchUpstream = patchUpstreamWatch();
  const srvPatch = patchServer();
  const htmlPatch = patchIndexHtml();
  const modalPatch = patchWebModal();

  // cleanup temp
  try { rmSync(tmpBase, { recursive: true, force: true }); } catch { }

  const result = { ok: true, overwritten, created, skipped, patchActions, patchManager, patchLaunch, patchUpstream, patchServer: srvPatch, patchIndexHtml: htmlPatch, patchWebModal: modalPatch };
  process.stdout.write(JSON.stringify(result).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n');
}

export { patchTrayActions, patchTrayManager, patchLaunchDetached, patchUpstreamWatch, patchServer, patchIndexHtml, patchWebModal };

// Only run main when invoked directly, never when imported as a module.
const isDirect = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (!isDirect) {
  // imported as a library: do nothing
} else if (process.argv[2] === '--check') {
  // Diagnostics only: report whether the current tray files already carry
  // the local enhancements, without downloading or overwriting anything.
  const ta = readFileSync(join(ROOT, 'tools', 'tray-actions.mjs'), 'utf8');
  const tm = readFileSync(join(ROOT, 'tools', 'tray-manager.ps1'), 'utf8');
  const report = {
    asciiJson: ta.includes('const asciiJson ='),
    timeout45: ta.includes('AbortSignal.timeout(45000)'),
    applyUpdateAction: ta.includes("action === 'apply-update'"),
    openUpdatesAction: ta.includes("action === 'open-updates'"),
    trayWebNotice: tm.includes("'open-updates'") && !tm.includes('YesNoCancel'),
    nodeCleanHelper: tm.includes('function Invoke-NodeClean') && (tm.match(/Invoke-NodeClean -NodeArgs/g) || []).length >= 6,
    launchStripProxy: /\bconst\s+cleanEnv\s*=/.test(readFileSync(join(ROOT, 'tools', 'launch-detached.mjs'), 'utf8')),
    upstreamStripProxy: readFileSync(join(ROOT, 'dashboard', 'upstream-watch.mjs'), 'utf8').includes('function httpsOnce()'),
    serverApplyEndpoint: readFileSync(join(ROOT, 'dashboard', 'server.mjs'), 'utf8').includes("route === '/api/upstream-commits/apply'"),
    orangeModalRemoved: !existsSync(join(ROOT, 'dashboard', 'public', 'upstream-modal.js')),
    indexModalScript: readFileSync(join(ROOT, 'dashboard', 'public', 'index.html'), 'utf8').includes('upstream-modal.js'),
    reactForceGuard: readFileSync(join(ROOT, 'dashboard', 'public', 'index.html'), 'utf8').includes('wb-upstream-notice'),
    blueUpdateUsesApply: readFileSync(join(ROOT, 'dashboard', 'public', 'index.html'), 'utf8').includes('async function gm(o,u={}){const d=await hm(),f=await qe("/api/upstream-commits/apply"'),
    crossEditionMismatchGuard: readFileSync(join(ROOT, 'dashboard', 'public', 'index.html'), 'utf8').includes('ge.source==="plugin"&&_e.domain&&ge.endpoint'),
  };
  process.stdout.write(JSON.stringify(report) + '\n');
} else {
  try { main(); } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: String(err.message || err) }).replace(/[\u007f-\uffff]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')) + '\n');
    process.exitCode = 1;
  }
}
