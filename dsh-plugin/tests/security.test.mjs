/**
 * 安全回归：本轮审计修掉的几条，钉在这里防止回退。
 *
 *   node --test dsh-plugin/tests/
 *
 * 覆盖：
 *   1. **YAML 注入**：模型 id 会被拼进 dsh 的 settings.yaml / cordis.patch.yml，
 *      含换行的 id 能注入顶层 YAML 键（cordis patch 的顶层条目 = 插件/适配器条目
 *      → 配置注入 → 潜在任意代码执行）。实测确认过，这里钉死"必须拒绝"。
 *   2. **读取回环**：id 现在带引号写入，读回时必须剥掉引号，否则「已注册模型」
 *      会全部错位（失效检测全误判）。
 *   3. **跨站来源**：控制台必须拒绝外来 Origin（DNS rebinding 防线），且不能
 *      误伤本机调用；静态备份文件不得可下载；基础安全响应头必须到位。
 *
 * DSH_HOME 指向临时目录：`config.mjs` 在 import 时求值，所以必须在**动态 import
 * 之前**设好，绝不能碰使用者真实的 ~/.dsh。
 */
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = dirname(HERE);
const REPO = dirname(PLUGIN_DIR);

const home = mkdtempSync(join(tmpdir(), 'wb-sec-home-'));
process.env.DSH_HOME = home;
process.env.WORKBUDDY_PORT = '0';

// patch 文件先建好：writeRegistration 只在它存在时才同步 patch 层
mkdirSync(join(home, 'profiles', 'desktop'), { recursive: true });
writeFileSync(join(home, 'profiles', 'desktop', 'cordis.patch.yml'), '# 用户自己的 patch 文件\n', 'utf8');

const dsh = await import('../../lib/dsh.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 1. YAML 注入 ────────────────────────────────────────────────────────

test('安全：模型 id 含换行/引号等必须被拒绝，绝不写进 YAML', async () => {
  const settingsPath = join(home, 'settings.yaml');
  const patchPath = join(home, 'profiles', 'desktop', 'cordis.patch.yml');
  const before = {
    settings: existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : null,
    patch: readFileSync(patchPath, 'utf8'),
  };

  const hostile = [
    'evil\nmaliciousTopLevel:\n  enabled: true', // 顶层键
    'evil\n- id: injected-adapter\n  name: x',    // 顶层列表项（cordis 的插件条目）
    'evil" injected: 1',                          // 引号逃逸
    'evil model',                                 // 含空格
    '  leadingSpace',
    '',
  ];
  for (const id of hostile) {
    assert.throws(
      () => dsh.writeRegistration([{ id, name: 'n' }]),
      /不合法/,
      `hostile id 必须被拒绝：${JSON.stringify(id)}`,
    );
  }
  assert.equal(dsh.invalidModelIds(hostile).length, hostile.length);

  // "拒绝"意味着**一个字节都不写**（不是"写一半"）：settings 与 patch 都要原样
  const afterSettings = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : null;
  assert.equal(afterSettings, before.settings, '被拒绝时不得创建/改动 settings.yaml');
  assert.equal(readFileSync(patchPath, 'utf8'), before.patch, '被拒绝时不得改动 patch 文件');
});

test('安全：合法 id 正常写入，且生成物里没有顶层越权键', async () => {
  const ok = [{ id: 'deepseek-v4.1-flash', name: 'Flash' }, { id: 'glm-5.3', name: 'GLM' }];
  assert.deepEqual(dsh.invalidModelIds(ok), []);
  const out = dsh.writeRegistration(ok);
  assert.equal(out.saved, true);

  const text = readFileSync(join(home, 'settings.yaml'), 'utf8');
  // 顶层（0 缩进）只应有注释头与 llm-pi-ai: —— 任何其它顶层键都说明被注入
  const topLevel = text.split('\n').filter((l) => l.length > 0 && !/^\s/.test(l) && !l.startsWith('#'));
  assert.deepEqual(topLevel, ['llm-pi-ai:'], `出现了意外的顶层键：${JSON.stringify(topLevel)}`);

  // 纵深防御：即使有人绕过校验直接调 buildSettings，引号也要保证结构不被撑破
  const built = dsh.buildSettings([{ id: 'evil\nmaliciousTopLevel:\n  x: 1', name: 'n' }]);
  const builtTop = built.split('\n').filter((l) => l.length > 0 && !/^\s/.test(l) && !l.startsWith('#'));
  assert.deepEqual(builtTop, ['llm-pi-ai:'], 'buildSettings 也必须撑不破 YAML 结构');
});

// ── 2. 读取回环（id 带引号写入后必须能读回）────────────────────────────

test('安全/回归：带引号写入的 id 能原样读回（否则已注册模型会全部错位）', async () => {
  const ids = ['deepseek-v4.1-flash', 'glm-5.3', 'hy4-preview'];
  dsh.writeRegistration(ids.map((id) => ({ id, name: id })));

  const status = dsh.readDshStatus();
  assert.deepEqual(
    [...status.registeredModels].sort(),
    [...ids].sort(),
    '读回的 id 不得带引号（modelsUnder 必须容忍两种形式）',
  );
  assert.equal(status.routeLive, true);
});

// ── 3. 控制台：跨站来源 / 静态备份 / 安全头 ──────────────────────────────

test('安全：控制台拒绝外来 Origin、拒绝备份文件、带基础安全头（起真进程打真 HTTP）', { timeout: 60_000 }, async () => {
  const port = 23000 + Math.floor(Math.random() * 5000);
  const child = spawn(process.execPath, [join(REPO, 'dashboard', 'server.mjs')], {
    cwd: REPO,
    env: {
      ...process.env,
      DASHBOARD_PORT: String(port),
      WORKBUDDY_PORT: '0',
      // 别在测试里动本机真实的桥 / 触发签到 / 改使用者的 .state.json
      DASHBOARD_AUTO_START_BRIDGE: '0',
      DASHBOARD_OPEN_BROWSER: '0',
      WORKBUDDY_AUTO_CHECKIN: '0',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 60 && !ready; i += 1) {
      await sleep(250);
      try { ready = (await fetch(`${base}/api/overview`)).ok; } catch { /* 还没起来 */ }
    }
    assert.equal(ready, true, '控制台未能在 15 秒内就绪');

    // ① 外来 Origin 的写操作：在到达路由之前就被拒（连面板头都轮不到检查）
    const crossOrigin = await fetch(`${base}/api/checkin/settings`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ auto: true }),
    });
    assert.equal(crossOrigin.status, 403, '外来 Origin 必须 403（DNS rebinding 防线）');
    await crossOrigin.text();

    // ② 回环 Origin 但缺面板头：仍要 403（面板头这道防线不能被 Origin 顶替）
    const noHeader = await fetch(`${base}/api/checkin/settings`, {
      method: 'POST',
      headers: { Origin: `http://127.0.0.1:${port}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ auto: true }),
    });
    assert.equal(noHeader.status, 403, '缺面板头的写操作必须 403');
    await noHeader.text();

    // ③ 本机 CLI（无 Origin）的读操作不受影响
    const readOk = await fetch(`${base}/api/overview`);
    assert.equal(readOk.status, 200, '无 Origin 的读操作必须照常');

    // ③b 浏览器跨站简单 GET（<img> 不带 Origin，但带 Sec-Fetch-Site: cross-site）：
    //     会触发真实上游查询的 /api/checkin* 必须被挡掉，不能 200 干活。
    //     实测（2026-12-20）：修复前 live `/api/checkin` 与 `/api/checkin/accounts`
    //     带这个头均返回 200 并真的打上游。
    for (const path of ['/api/checkin', '/api/checkin/accounts']) {
      const crossSite = await fetch(`${base}${path}`, {
        headers: { 'sec-fetch-site': 'cross-site' },
      });
      assert.equal(crossSite.status, 403,
        `跨站浏览器 GET ${path} 必须 403（修复前会 200 并触发上游副作用）`);
      await crossSite.text();
    }
    // 页面本身仍可从外部链接打开（只挡 /api/*，不挡静态首页）
    const crossSitePage = await fetch(`${base}/`, { headers: { 'sec-fetch-site': 'cross-site' } });
    assert.equal(crossSitePage.status, 200, '外部链接打开控制台首页不应被误伤');
    await crossSitePage.text();

    // ③c 旧浏览器形态（Mozilla UA + 外站 Referer，无 Sec-Fetch-Site/Origin/面板头）：
    //     现代浏览器有 Sec-Fetch-Site 闸门；老浏览器没有，所以浏览器形态请求也必须
    //     带自定义头，否则跨站简单 GET 仍能触发 /api/*（含会打上游的 /api/checkin）。
    const legacyBrowserHeaders = {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/70.0.3538.110 Safari/537.36',
      referer: 'https://evil.example/attack.html',
    };
    for (const path of ['/api/overview', '/api/version', '/api/checkin', '/api/checkin/accounts']) {
      const legacy = await fetch(`${base}${path}`, { headers: legacyBrowserHeaders });
      assert.equal(legacy.status, 403, `旧浏览器形态访问 ${path} 必须 403`);
      await legacy.text();
    }
    // 只有外站 Referer（无 Mozilla UA）也应被识别为浏览器形态
    const refererOnly = await fetch(`${base}/api/overview`, { headers: { referer: 'https://evil.example/' } });
    assert.equal(refererOnly.status, 403, '带外站 Referer 的 /api/* 请求必须 403');
    await refererOnly.text();
    // 控制台正常路径：同样的浏览器形态但带面板头 → 放行
    for (const path of ['/api/overview', '/api/version']) {
      const viaConsole = await fetch(`${base}${path}`, {
        headers: { ...legacyBrowserHeaders, 'x-workbuddy-panel': '1' },
      });
      assert.equal(viaConsole.status, 200, `控制台正常路径（带面板头）访问 ${path} 不应被误伤`);
      await viaConsole.text();
    }
    // curl / CLI 无浏览器特征、不带头仍可用
    for (const ua of ['curl/8.5.0', '']) {
      const headers = ua ? { 'user-agent': ua } : {};
      for (const path of ['/api/overview', '/api/version']) {
        const cli = await fetch(`${base}${path}`, { headers });
        assert.equal(cli.status, 200, `CLI/curl（UA=${ua || '无'}）访问 ${path} 应保持可用`);
        await cli.text();
      }
    }
    // 插件正常路径：ConsoleSupervisor.fetchVersion 真实请求不能被误伤
    const { ConsoleSupervisor } = await import('../lib/console.mjs');
    const supervisor = new ConsoleSupervisor({ projectRoot: REPO, port });
    const supVersion = await supervisor.fetchVersion();
    assert.equal(supVersion?.ok, true, '插件的 /api/version 版本探测不能被误伤');

    // ④ 静态备份文件不得可下载
    const bak = await fetch(`${base}/index.html.bak`);
    assert.equal(bak.status, 404, '备份文件必须 404（不要把工作副本当发布物发出去）');
    await bak.text();

    // ⑤ 正常静态资源不受影响 + 安全头到位
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.equal(page.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.match(page.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);
    await page.text();

    // ⑥ 日志行数参数必须做数值校验：`Number('abc')` 是 NaN，而 `slice(-NaN)` 等价于
    //    `slice(0)` —— 会把整份日志返回（实测曾返回全部 1919 行而不是 80 行）。
    for (const [q, limit] of [['lines=abc', 80], ['lines=0', 80], ['lines=80', 80], ['lines=999999', 2000]]) {
      const j = await (await fetch(`${base}/api/bridge/log?${q}`)).json();
      const n = (j.lines || []).length;
      assert.ok(n <= limit, `${q} 返回了 ${n} 行，超过上限 ${limit}（参数没有被 clamp）`);
    }

    /*
     * ⑦ **畸形请求行不得打死控制台**（2026-11-06 审计修复）。
     *
     * 实测过的两条真实崩溃路径：
     *   · `GET //` —— `new URL(req.url, base)` 抛 ERR_INVALID_URL，而那一行原先在
     *     try 之外，异常从 async handler 逃成未捕获拒绝 → 进程 exit 1；
     *   · `GET /%2f` —— `decodeURIComponent` 得到 `//`、去掉前导斜杠得空串，
     *     `resolve(base,'')` 正是**目录本身**，路径校验因 `full !== base` 为 false
     *     而放行，`readFileSync(目录)` 抛 EISDIR，此时 200 响应头已发出 →
     *     外层 catch 二次 writeHead → ERR_HTTP_HEADERS_SENT → 进程退出。
     *
     * 一条无认证的 GET 就能打死控制台，用户看到的是白屏 + 插件反复重启。
     * 这里直接走 socket 发**原始请求行**（fetch 会规范化 URL，测不到这两种形状）。
     */
    const rawRequest = (line) => new Promise((resolve) => {
      const sock = connect(port, '127.0.0.1', () => {
        sock.write(`${line}\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`);
      });
      let buf = '';
      sock.on('data', (d) => { buf += d; });
      sock.on('error', (e) => resolve(`ERR ${e.code || e.message}`));
      sock.on('close', () => resolve(buf.split('\r\n')[0] || ''));
      setTimeout(() => { try { sock.destroy(); } catch { /* 忽略 */ } resolve(buf.split('\r\n')[0] || ''); }, 5000);
    });
    const malformed = await Promise.all([
      rawRequest('GET // HTTP/1.1'),
      rawRequest('GET /%2f HTTP/1.1'),
      rawRequest('GET /%2F HTTP/1.1'),
    ]);
    for (const [i, line] of ['GET //', 'GET /%2f', 'GET /%2F'].entries()) {
      assert.ok(/^HTTP\/1\.1 (400|403|404)/.test(malformed[i]),
        `${line} 应被明确拒绝（4xx），实际响应行：${malformed[i]}`);
    }
    // 关键断言：打完这些之后控制台**还活着**（进程没退出、还能正常服务）
    const alive = await fetch(`${base}/api/version`).catch(() => null);
    assert.equal(alive?.ok, true, '畸形请求之后控制台必须仍然存活（不能让一条 GET 打死进程）');
    const version = await alive.json();
    assert.equal(typeof version.pid, 'number', '控制台应仍能正常响应 /api/version');
  } finally {
    child.kill();
    await sleep(200);
  }
});

after(() => {
  try { rmSync(home, { recursive: true, force: true }); } catch { /* 已清理 */ }
});
