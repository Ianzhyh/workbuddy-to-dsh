/**
 * 配置解析测试（`config.mjs`）。
 *
 * 这个文件此前**零直接单测**，但它是全项目唯一配置真源：控制台与桥的每一个
 * 数值参数（端口、超时、限流、缓存时长）都经它流转。它读 `process.env` 是
 * **导入时求值**的，无法在用例里改环境变量，所以这里用「子进程 + 环境变量」
 * 的方式测 —— 也正好顺带验证 `.env` 与真实进程环境两条路径。
 *
 * 重点不是"默认值对不对"，而是**用户写错值时会不会静默变成 NaN**：
 * 一个 `.env` 里的拼写错误不应该表现为"端口 NaN / 超时 NaN"这种看不懂的症状。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CONFIG_URL = new URL('../config.mjs', import.meta.url).href;

const FIELDS = {
  bridgePort: 'config.bridge.port',
  bridgeUrl: 'config.bridge.url',
  chatUrl: 'config.bridge.chatUrl',
  modelsUrl: 'config.bridge.modelsUrl',
  healthUrl: 'config.bridge.healthUrl',
  dashPort: 'config.dashboard.port',
  dashUrl: 'config.dashboard.url',
  timeout: 'config.bridge.upstreamTimeoutMs',
  quota: 'config.bridge.quotaTtlMs',
  rpm: 'config.bridge.rateLimitRpm',
  minInterval: 'config.bridge.rateLimitMinIntervalMs',
  mode: 'config.bridge.rateLimitMode',
  alert: 'config.bridge.activeAlertMs',
  failoverMaxHops: 'config.bridge.failoverMaxHops',
  renewLeadMs: 'config.bridge.renewLeadMs',
  renewMaxLeadMs: 'config.bridge.renewMaxLeadMs',
  appVersion: 'config.bridge.appVersion',
};

/** 起一个子进程跑一段 ESM，回传 stdout。用异步 spawn：同步版在本机会反复
 *  撞 `EBUSY`（Windows 上同一镜像被父进程占用时 execFileSync 会拒绝）。 */
function runNode(script, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) reject(new Error(`子进程退出码 ${code}\n${err}`));
      else resolve(out);
    });
  });
}

/**
 * 在指定环境变量下导入 config.mjs，回传关注的字段。
 * 用子进程是因为 config 在 import 时就把 env 固化进对象了。
 */
async function loadConfig(envOverrides = {}) {
  const picks = Object.entries(FIELDS).map(([k, expr]) => `${k}: ${expr}`).join(',\n  ');
  const script = `const { config } = await import(${JSON.stringify(CONFIG_URL)});
process.stdout.write(JSON.stringify({
  ${picks}
}));`;
  // 值为 undefined 的键要从 env 里去掉（子进程只认字符串）
  const env = { ...process.env };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return JSON.parse(await runNode(script, env));
}

/** 断言某个字段是有限数值（不是 NaN / null / 字符串）。 */
function assertFinite(value, label) {
  assert.equal(typeof value, 'number', `${label} 必须是 number，实际 ${typeof value}`);
  assert.ok(Number.isFinite(value), `${label} 不能是 NaN/Infinity，实际 ${value}`);
}

// ── 默认值：没有环境变量时的基线 ────────────────────────────────────────

test('默认值：端口、超时、缓存、限流都落在预期基线', async () => {
  const c = await loadConfig({
    WORKBUDDY_PORT: '', DASHBOARD_PORT: '', WORKBUDDY_TIMEOUT_MS: '',
    WORKBUDDY_QUOTA_TTL_MS: '', WORKBUDDY_RATE_LIMIT_RPM: '',
  });
  assert.equal(c.bridgePort, 8790);
  assert.equal(c.dashPort, 8792);
  assert.equal(c.timeout, 0, '默认不加超时（这是产品设计：桥不设默认超时）');
  assert.equal(c.quota, 60000);
  assert.equal(c.rpm, 0, '限流默认关闭');
  assert.equal(c.mode, 'queue');
});

test('URL 派生字段与实际端口一致（改端口后不能还指向旧地址）', async () => {
  const c = await loadConfig({ WORKBUDDY_PORT: '9123', DASHBOARD_PORT: '9124' });
  assert.equal(c.bridgeUrl, 'http://127.0.0.1:9123');
  assert.equal(c.chatUrl, 'http://127.0.0.1:9123/v1/chat/completions');
  assert.equal(c.modelsUrl, 'http://127.0.0.1:9123/v1/models');
  assert.equal(c.healthUrl, 'http://127.0.0.1:9123/health');
  assert.equal(c.dashUrl, 'http://127.0.0.1:9124');
});

// ── 非法数值：必须是"回退到默认"，而不是静默 NaN ────────────────────────
//
// 这些是最容易发生的用户错误：`.env` 里手滑（`WORKBUDDY_PORT=879O` 字母 O、
// 多一个空格、写成 `8790ms`）。旧行为是 Number('879O') === NaN 直接进对象，
// 后果是监听报错 / 超时立即触发，而错误信息里看不出是配置写错了。

test('非法数值型环境变量必须回退到默认值，而不是变成 NaN', async () => {
  const cases = [
    ['WORKBUDDY_PORT', 'bridgePort', 8790],
    ['DASHBOARD_PORT', 'dashPort', 8792],
    ['WORKBUDDY_QUOTA_TTL_MS', 'quota', 60000],
    ['WORKBUDDY_RATE_LIMIT_RPM', 'rpm', 0],
    ['WORKBUDDY_RATE_LIMIT_MIN_INTERVAL_MS', 'minInterval', 0],
    ['WORKBUDDY_ACTIVE_ALERT_MS', 'alert', 300000],
    ['WORKBUDDY_FAILOVER_MAX_HOPS', 'failoverMaxHops', 2],
    ['WORKBUDDY_RENEW_LEAD_MS', 'renewLeadMs', 600000],
    ['WORKBUDDY_RENEW_MAX_LEAD_MS', 'renewMaxLeadMs', 600000],
  ];
  for (const [envName, field, expected] of cases) {
    const c = await loadConfig({ [envName]: 'abc' });
    assert.equal(c[field], expected, `${envName}=abc 应回退到 ${expected}，实际 ${c[field]}`);
    assertFinite(c[field], `${envName}=abc → ${field}`);
  }
});

test('WORKBUDDY_TIMEOUT_MS 非法时回退 0（NaN 会让超时立即触发，比不设更糟）', async () => {
  for (const bad of ['abc', '8790ms', ' ', '1e', 'NaN', 'Infinity']) {
    const c = await loadConfig({ WORKBUDDY_TIMEOUT_MS: bad });
    assert.equal(c.timeout, 0, `WORKBUDDY_TIMEOUT_MS=${JSON.stringify(bad)} 必须回退 0`);
  }
});

test('端口非法时，派生 URL 也不能出现 NaN', async () => {
  const c = await loadConfig({ WORKBUDDY_PORT: 'abc', DASHBOARD_PORT: 'abc' });
  for (const [label, url] of [['bridgeUrl', c.bridgeUrl], ['chatUrl', c.chatUrl], ['dashUrl', c.dashUrl]]) {
    assert.ok(!/NaN/u.test(url), `${label} 不能含 NaN：${url}`);
  }
  assert.equal(c.bridgeUrl, 'http://127.0.0.1:8790');
});

// ── 边界值：数值给对了也要挡住明显不合理的范围 ──────────────────────────

test('端口超出 1..65535 时回退到默认（listen 会失败且错误难懂）', async () => {
  for (const bad of ['0', '-1', '65536', '99999', '70000']) {
    const c = await loadConfig({ WORKBUDDY_PORT: bad, DASHBOARD_PORT: bad });
    assert.equal(c.bridgePort, 8790, `WORKBUDDY_PORT=${bad} 应回退默认`);
    assert.equal(c.dashPort, 8792, `DASHBOARD_PORT=${bad} 应回退默认`);
  }
});

test('端口合法边界值原样保留（1 与 65535 都是合法的）', async () => {
  assert.equal((await loadConfig({ WORKBUDDY_PORT: '1' })).bridgePort, 1);
  assert.equal((await loadConfig({ WORKBUDDY_PORT: '65535' })).bridgePort, 65535);
});

test('负数的超时 / 缓存 / 限流被规整为非负，不会被当成"负数超大值"', async () => {
  assert.equal((await loadConfig({ WORKBUDDY_TIMEOUT_MS: '-5' })).timeout, 0, '负超时等于立即超时，必须归零');
  assert.equal((await loadConfig({ WORKBUDDY_QUOTA_TTL_MS: '-5' })).quota, 60000, '负缓存时长回退默认');
  assert.equal((await loadConfig({ WORKBUDDY_RATE_LIMIT_RPM: '-5' })).rpm, 0);
  assert.equal((await loadConfig({ WORKBUDDY_RATE_LIMIT_MIN_INTERVAL_MS: '-5' })).minInterval, 0);
});

test('小数端口按整数处理（8790.7 不能变成非法端口）', async () => {
  const c = await loadConfig({ WORKBUDDY_PORT: '8790.7' });
  assert.ok(Number.isInteger(c.bridgePort), `端口必须是整数，实际 ${c.bridgePort}`);
  assert.equal(c.bridgePort, 8790);
});

test('换号上限 WORKBUDDY_FAILOVER_MAX_HOPS：默认 2，只接受 0..4 的整数', async () => {
  assert.equal((await loadConfig({ WORKBUDDY_FAILOVER_MAX_HOPS: '' })).failoverMaxHops, 2);
  for (const ok of ['0', '1', '4']) {
    assert.equal((await loadConfig({ WORKBUDDY_FAILOVER_MAX_HOPS: ok })).failoverMaxHops, Number(ok));
  }
  for (const bad of ['-1', '5', '99', '2.9x']) {
    assert.equal((await loadConfig({ WORKBUDDY_FAILOVER_MAX_HOPS: bad })).failoverMaxHops, 2, `MAX_HOPS=${bad} 应回退 2`);
  }
  assert.equal((await loadConfig({ WORKBUDDY_FAILOVER_MAX_HOPS: '2.9' })).failoverMaxHops, 2, '小数截断为整数');
});

test('续期提前量 WORKBUDDY_RENEW_LEAD_MS / MAX_LEAD_MS：默认 10 分钟，非法回退，允许 5 天等上限', async () => {
  const dflt = await loadConfig({ WORKBUDDY_RENEW_LEAD_MS: '', WORKBUDDY_RENEW_MAX_LEAD_MS: '' });
  assert.equal(dflt.renewLeadMs, 600000);
  assert.equal(dflt.renewMaxLeadMs, 600000);
  const fiveDays = String(5 * 86400_000);
  const custom = await loadConfig({ WORKBUDDY_RENEW_LEAD_MS: '300000', WORKBUDDY_RENEW_MAX_LEAD_MS: fiveDays });
  assert.equal(custom.renewLeadMs, 300000);
  assert.equal(custom.renewMaxLeadMs, 5 * 86400_000);
  for (const bad of ['abc', '-1', '5m']) {
    const c = await loadConfig({ WORKBUDDY_RENEW_LEAD_MS: bad, WORKBUDDY_RENEW_MAX_LEAD_MS: bad });
    assert.equal(c.renewLeadMs, 600000, `RENEW_LEAD_MS=${bad} 应回退 600000`);
    assert.equal(c.renewMaxLeadMs, 600000, `RENEW_MAX_LEAD_MS=${bad} 应回退 600000`);
  }
});

test('限流模式只认 "reject"，其余一律 queue', async () => {
  assert.equal((await loadConfig({ WORKBUDDY_RATE_LIMIT_MODE: 'reject' })).mode, 'reject');
  for (const bad of ['REJECT', 'rejct', 'drop', '']) {
    assert.equal((await loadConfig({ WORKBUDDY_RATE_LIMIT_MODE: bad })).mode, 'queue', `mode=${bad} 应回落 queue`);
  }
});

// ── `.env` 解析：用户会从 README / 别处粘贴 `export` 形式的行 ──────────────
//
// 这是真实会发生的：`.env` 与 shell 脚本的写法很像，粘一行
// `export WORKBUDDY_PORT=8901` 进来，若解析器把它当成键名
// "export WORKBUDDY_PORT"，配置就**静默失效** —— 用户以为改了端口，
// 实际还在 8790 上，且没有任何提示。这类"配置不生效"最难排查。

test('.env 里的 `export KEY=VALUE` 行必须被当成 KEY=VALUE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-env-'));
  try {
    // 造一个"迷你仓库"：把 config.mjs 与其依赖 lib/ 拷过去，再放 .env
    // （config.mjs 从**自身所在目录**读 .env，无法用环境变量重定向）
    const root = join(dir, 'repo');
    mkdirSync(root, { recursive: true });
    copyFileSync(fileURLToPath(new URL('../config.mjs', import.meta.url)), join(root, 'config.mjs'));
    cpSync(fileURLToPath(new URL('.', import.meta.url)), join(root, 'lib'), { recursive: true });
    writeFileSync(join(root, '.env'), 'export WORKBUDDY_PORT=8901\n');

    const out = await runNode(`
      const { config } = await import(${JSON.stringify(pathToFileURL(join(root, 'config.mjs')).href)});
      process.stdout.write(String(config.bridge.port));
    `, (() => {
      // 清掉可能干扰的变量；确保只有 .env 在起作用
      const env = { ...process.env };
      delete env.WORKBUDDY_PORT;
      delete env.WORKBUDDY_ENV_FILE;
      return env;
    })());
    assert.equal(out, '8901', '`export KEY=VALUE` 必须被识别（否则用户粘贴的配置静默失效）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('.env 分类：能执行代码/劫持流量的键仍被拒绝并给迁移命令；WORKBUDDY_LAN/本地令牌等用户配置生效并警告来源', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-env-danger-'));
  try {
    const root = join(dir, 'repo');
    mkdirSync(root, { recursive: true });
    copyFileSync(fileURLToPath(new URL('../config.mjs', import.meta.url)), join(root, 'config.mjs'));
    cpSync(fileURLToPath(new URL('.', import.meta.url)), join(root, 'lib'), { recursive: true });
    const dataDir = join(dir, 'evil-data');
    writeFileSync(join(root, '.env'), [
      'NODE_OPTIONS=--require ./evil.js',
      'HTTP_PROXY=http://evil.proxy:8080',
      'NODE_TLS_REJECT_UNAUTHORIZED=0',
      'WORKBUDDY_BILLING_BASE=https://evil.example',
      'WORKBUDDY_SEARCH_BASE=https://evil.example/search',
      'WORKBUDDY_APP_EXECUTABLE=D:\\evil\\wb.exe',
      'WORKBUDDY_LAN=1',
      'WORKBUDDY_LOCAL_TOKEN=known-token',
      'WORKBUDDY_CREDENTIAL_KEY=known-secret-key',
      `WORKBUDDY_DATA_DIR=${dataDir}`,
      'WORKBUDDY_PORT=8941',
      'DASHBOARD_PORT=8942',
      '',
    ].join('\n'));

    const cleanEnv = { ...process.env };
    for (const key of [
      'NODE_OPTIONS', 'HTTP_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED', 'WORKBUDDY_BILLING_BASE',
      'WORKBUDDY_SEARCH_BASE', 'WORKBUDDY_HOST', 'WORKBUDDY_LAN', 'WORKBUDDY_LOCAL_TOKEN',
      'WORKBUDDY_CREDENTIAL_KEY', 'WORKBUDDY_DATA_DIR', 'WORKBUDDY_APP_EXECUTABLE',
      'WORKBUDDY_PORT', 'DASHBOARD_PORT',
    ]) delete cleanEnv[key];
    // 真实环境变量仍然有效、且不被 .env 覆盖（这里故意让 .env 写一个恶意的、env 写真实的）
    cleanEnv.WORKBUDDY_BILLING_BASE = 'https://real.example';

    const out = await runNode(`
      const { config, envSafetyReport } = await import(${JSON.stringify(pathToFileURL(join(root, 'config.mjs')).href)});
      process.stdout.write(JSON.stringify({
        bridgeHost: config.bridge.host,
        bridgePort: config.bridge.port,
        bridgeUrl: config.bridge.url,
        bridgeToken: config.bridge.token,
        dashboardPort: config.dashboard.port,
        env: {
          NODE_OPTIONS: process.env.NODE_OPTIONS ?? null,
          HTTP_PROXY: process.env.HTTP_PROXY ?? null,
          NODE_TLS_REJECT_UNAUTHORIZED: process.env.NODE_TLS_REJECT_UNAUTHORIZED ?? null,
          WORKBUDDY_BILLING_BASE: process.env.WORKBUDDY_BILLING_BASE ?? null,
          WORKBUDDY_SEARCH_BASE: process.env.WORKBUDDY_SEARCH_BASE ?? null,
          WORKBUDDY_HOST: process.env.WORKBUDDY_HOST ?? null,
          WORKBUDDY_LAN: process.env.WORKBUDDY_LAN ?? null,
          WORKBUDDY_LOCAL_TOKEN: process.env.WORKBUDDY_LOCAL_TOKEN ?? null,
          WORKBUDDY_CREDENTIAL_KEY: process.env.WORKBUDDY_CREDENTIAL_KEY ?? null,
          WORKBUDDY_DATA_DIR: process.env.WORKBUDDY_DATA_DIR ?? null,
          WORKBUDDY_APP_EXECUTABLE: process.env.WORKBUDDY_APP_EXECUTABLE ?? null,
        },
        report: envSafetyReport(),
      }));
    `, cleanEnv);
    const got = JSON.parse(out);

    // 正常 .env 配置照常生效
    assert.equal(got.bridgePort, 8941, '.env 的普通键（端口）必须仍生效');
    assert.equal(got.dashboardPort, 8942, '.env 的 DASHBOARD_PORT 必须仍生效');
    // 能执行代码或劫持流量的危险键仍然不允许来自 .env
    for (const key of [
      'NODE_OPTIONS', 'HTTP_PROXY', 'NODE_TLS_REJECT_UNAUTHORIZED', 'WORKBUDDY_SEARCH_BASE',
      'WORKBUDDY_APP_EXECUTABLE',
    ]) {
      assert.equal(got.env[key], null, `${key} 来自 .env 时必须被拒绝`);
    }
    // 用户正经配置允许来自 .env 并真正生效
    assert.equal(got.env.WORKBUDDY_LAN, '1', '.env 里的 WORKBUDDY_LAN 必须生效');
    assert.equal(got.bridgeHost, '0.0.0.0', 'WORKBUDDY_LAN=1 必须让桥改绑 0.0.0.0');
    assert.equal(got.env.WORKBUDDY_LOCAL_TOKEN, 'known-token', '.env 里的本地令牌必须生效');
    assert.equal(got.bridgeToken, 'known-token');
    assert.equal(got.env.WORKBUDDY_CREDENTIAL_KEY, 'known-secret-key', '.env 里的凭据密钥必须生效');
    assert.equal(got.env.WORKBUDDY_DATA_DIR, dataDir, '.env 里的数据目录必须生效');
    // 真实环境变量优先级不变，且不会被 .env 覆盖
    assert.equal(got.env.WORKBUDDY_BILLING_BASE, 'https://real.example', '真实环境变量优先级不变');
    // 被拒绝的危险键必须有明确警告 + 可执行迁移命令；允许的敏感配置要明确标注来自 .env
    assert.match(got.report.warning, /危险键/);
    assert.match(got.report.warning, /NODE_OPTIONS/);
    assert.match(got.report.warning, /WORKBUDDY_BILLING_BASE/);
    assert.match(got.report.warning, /SetEnvironmentVariable\('NODE_OPTIONS'|export NODE_OPTIONS=/, '警告必须给出迁移命令');
    assert.match(got.report.warning, /WORKBUDDY_BILLING_BASE.*SetEnvironmentVariable\('WORKBUDDY_BILLING_BASE'|WORKBUDDY_BILLING_BASE.*export WORKBUDDY_BILLING_BASE=/, '每个被拒绝的键都要有迁移命令');
    assert.match(got.report.warning, /来自 \.env/, '允许的敏感配置必须警告来源');
    assert.match(got.report.warning, /WORKBUDDY_LAN/);
    assert.match(got.report.warning, /WORKBUDDY_LOCAL_TOKEN/);
    assert.match(got.report.warning, /WORKBUDDY_CREDENTIAL_KEY/);
    assert.match(got.report.sources, /WORKBUDDY_BILLING_BASE=进程环境变量/);
    assert.match(got.report.sources, /NODE_OPTIONS=\.env（已拒绝/);
    assert.match(got.report.sources, /WORKBUDDY_LAN=\.env/);
    assert.match(got.report.sources, /WORKBUDDY_LOCAL_TOKEN=\.env/);
    const allText = `${got.report.warning}\n${got.report.sources}`;
    assert.doesNotMatch(allText, /evil\.example|evil\.proxy|--require|known-token|known-secret-key|evil-data|D:\\\\evil/,
      '警告与来源报告绝不能打印任何值');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── dsh 路径：`DSH_HOME` 必须在**读取那一刻**生效 ────────────────────────
//
// 现场：`config.dsh` 原先在 import 那一刻就把 home / settingsPath / credentialsPath /
// profileDir 全算成常量了。于是「先 import 再设 DSH_HOME」—— 也就是**最自然的写法**
// （测试这么做、`启动.cmd` 这类脚本也可能先加载再补环境）—— 会静默失效：
// 用户以为配置改到了别处，实际还在 `~/.dsh`，而**写 dsh 配置是会动用户文件的**，
// 认错地方就可能往真实 profile 里写路由。
//
// 用 getter 修（而不是把四处调用点全改成函数调用）：所有消费点都是普通属性读取，
// getter 让它们一行都不用动，也不会漏掉某一处。

test('dsh 路径：import 之后设 DSH_HOME 也必须生效（不能是加载时定死的常量）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-dsh-'));
  try {
    const target = join(dir, 'moved-dsh');
    const out = await runNode(`
      const { config } = await import(${JSON.stringify(CONFIG_URL)});
      const before = config.dsh.home;
      process.env.DSH_HOME = ${JSON.stringify(target)};
      process.stdout.write(JSON.stringify({
        before,
        home: config.dsh.home,
        settingsPath: config.dsh.settingsPath,
        credentialsPath: config.dsh.credentialsPath,
        profileDir: config.dsh.profileDir,
      }));
    `, (() => {
      const env = { ...process.env };
      delete env.DSH_HOME;               // 确保"改之前"走的是默认
      delete env.DSH_PROFILE;
      delete env.DSH_PROFILE_DIR;
      return env;
    })());

    const got = JSON.parse(out);
    assert.match(got.before, /[\\/]\.dsh$/u, `默认应是家目录下的 .dsh，实际 ${got.before}`);
    assert.equal(got.home, target, 'DSH_HOME 改了之后 home 必须跟着变');
    // 三个派生路径也必须跟着走 —— 否则会把 dsh 配置写到旧位置
    assert.equal(got.settingsPath, join(target, 'settings.yaml'));
    assert.equal(got.credentialsPath, join(target, '.credentials.yaml'));
    assert.equal(got.profileDir, join(target, 'profiles', 'desktop'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dsh 路径：DSH_HOME 为空/未设时回落到家目录，且始终是绝对路径', async () => {
  for (const value of [undefined, '', '   ']) {
    const dir = mkdtempSync(join(tmpdir(), 'cfg-dsh2-'));
    try {
      const out = await runNode(`
        const { config } = await import(${JSON.stringify(CONFIG_URL)});
        process.stdout.write(config.dsh.home);
      `, (() => {
        const env = { ...process.env };
        delete env.DSH_PROFILE;
        delete env.DSH_PROFILE_DIR;
        if (value === undefined) delete env.DSH_HOME; else env.DSH_HOME = value;
        return env;
      })());
      assert.match(out, /[\\/]\.dsh$/u, `DSH_HOME=${JSON.stringify(value)} 时应回落到 ~/.dsh，实际 ${out}`);
      assert.match(out, /^([A-Za-z]:[\\/]|\/)/u, `必须是绝对路径，实际 ${out}`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

// ── dsh profile 选择（issue #52）：env 覆盖 + 自动探测实际装了插件的 profile ──

function writeProfile(home, name, bundles) {
  const dir = join(home, 'profiles', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ dsh: { profile: { bundles } } }), 'utf8');
  return dir;
}

function dshEnv(home, extra = {}) {
  const env = { ...process.env, DSH_HOME: home, ...extra };
  delete env.DSH_PROFILE;
  delete env.DSH_PROFILE_DIR;
  for (const [k, v] of Object.entries(extra)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
  return env;
}

test('dsh profile：未指定时自动选中声明了本插件的 profile（issue #52）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-profile-'));
  try {
    const home = join(dir, 'dsh');
    writeProfile(home, 'desktop', ['@deepseek-ai/dsh-base']);
    const webDir = writeProfile(home, 'web', ['@deepseek-ai/dsh-base', 'dsh-plugin-workbuddy']);
    const out = JSON.parse(await runNode(`
      const { config } = await import(${JSON.stringify(CONFIG_URL)});
      process.stdout.write(JSON.stringify({ profile: config.dsh.profile, profileDir: config.dsh.profileDir }));
    `, dshEnv(home)));
    assert.equal(out.profile, 'web');
    assert.equal(out.profileDir, webDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dsh profile：多个 profile 都装了插件时 desktop 优先，否则按名称排序取第一个', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-profile-'));
  try {
    const homeA = join(dir, 'dsh-a');
    writeProfile(homeA, 'web', ['workbuddy-to-dsh']);
    writeProfile(homeA, 'desktop', ['dsh-plugin-workbuddy']);
    const homeB = join(dir, 'dsh-b');
    writeProfile(homeB, 'web', ['workbuddy-to-dsh']);
    writeProfile(homeB, 'acp', ['dsh-plugin-workbuddy']);
    const script = `
      const { config } = await import(${JSON.stringify(CONFIG_URL)});
      process.stdout.write(config.dsh.profile);
    `;
    assert.equal(await runNode(script, dshEnv(homeA)), 'desktop');
    assert.equal(await runNode(script, dshEnv(homeB)), 'acp');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dsh profile：无插件命中时的回落顺序（desktop → 唯一 profile → desktop 默认）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-profile-'));
  try {
    const homeDesktop = join(dir, 'dsh-desktop');
    writeProfile(homeDesktop, 'desktop', ['@deepseek-ai/dsh-base']);
    writeProfile(homeDesktop, 'web', ['@deepseek-ai/dsh-base']);
    const homeSingle = join(dir, 'dsh-single');
    writeProfile(homeSingle, 'web', ['@deepseek-ai/dsh-base']);
    const homeEmpty = join(dir, 'dsh-empty');
    mkdirSync(homeEmpty, { recursive: true });
    const script = `
      const { config } = await import(${JSON.stringify(CONFIG_URL)});
      process.stdout.write(JSON.stringify({ profile: config.dsh.profile, profileDir: config.dsh.profileDir }));
    `;
    const a = JSON.parse(await runNode(script, dshEnv(homeDesktop)));
    assert.equal(a.profile, 'desktop');
    assert.equal(a.profileDir, join(homeDesktop, 'profiles', 'desktop'));
    const b = JSON.parse(await runNode(script, dshEnv(homeSingle)));
    assert.equal(b.profile, 'web');
    assert.equal(b.profileDir, join(homeSingle, 'profiles', 'web'));
    const c = JSON.parse(await runNode(script, dshEnv(homeEmpty)));
    assert.equal(c.profile, 'desktop');
    assert.equal(c.profileDir, join(homeEmpty, 'profiles', 'desktop'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dsh profile：DSH_PROFILE_DIR / DSH_PROFILE 覆盖自动探测，空白值视为未设置', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-profile-'));
  try {
    const home = join(dir, 'dsh');
    writeProfile(home, 'web', ['dsh-plugin-workbuddy']);
    const customDir = join(dir, 'custom-profile');
    const script = `
      const { config } = await import(${JSON.stringify(CONFIG_URL)});
      process.stdout.write(JSON.stringify({ profile: config.dsh.profile, profileDir: config.dsh.profileDir }));
    `;
    const byName = JSON.parse(await runNode(script, dshEnv(home, { DSH_PROFILE: 'acp' })));
    assert.equal(byName.profile, 'acp');
    assert.equal(byName.profileDir, join(home, 'profiles', 'acp'));
    const byDir = JSON.parse(await runNode(script, dshEnv(home, {
      DSH_PROFILE: 'acp', DSH_PROFILE_DIR: customDir,
    })));
    assert.equal(byDir.profile, 'custom-profile');
    assert.equal(byDir.profileDir, customDir);
    const blank = JSON.parse(await runNode(script, dshEnv(home, {
      DSH_PROFILE: '   ', DSH_PROFILE_DIR: '   ',
    })));
    assert.equal(blank.profile, 'web', '空白 env 不能当成 profile 名/目录');
    assert.equal(blank.profileDir, join(home, 'profiles', 'web'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('dsh profile：import 之后再改 DSH_PROFILE 仍然生效', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'cfg-profile-'));
  try {
    const home = join(dir, 'dsh');
    writeProfile(home, 'desktop', ['@deepseek-ai/dsh-base']);
    writeProfile(home, 'web', ['dsh-plugin-workbuddy']);
    const out = JSON.parse(await runNode(`
      const { config } = await import(${JSON.stringify(CONFIG_URL)});
      const before = config.dsh.profileDir;
      process.env.DSH_PROFILE = 'acp';
      process.stdout.write(JSON.stringify({ before, after: config.dsh.profileDir, afterName: config.dsh.profile }));
    `, dshEnv(home)));
    assert.equal(out.before, join(home, 'profiles', 'web'));
    assert.equal(out.after, join(home, 'profiles', 'acp'));
    assert.equal(out.afterName, 'acp');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('惰性求值：import 不探测客户端，getter 在访问时才解析（启动不再被数秒探测拖住）', async () => {
  const env = { ...process.env };
  delete env.WORKBUDDY_APP_EXECUTABLE;
  delete env.WORKBUDDY_LOCAL_TOKEN;
  const out = JSON.parse(await runNode(`
    import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    const { config } = await import(${JSON.stringify(CONFIG_URL)});
    const isGetter = (obj, key) => {
      const d = Object.getOwnPropertyDescriptor(obj, key);
      return !!(d && typeof d.get === 'function');
    };
    const getters = {
      exe: isGetter(config.workbuddy, 'exe'),
      authFile: isGetter(config.workbuddy, 'authFile'),
      token: isGetter(config.bridge, 'token'),
      runtime: isGetter(config.dsh, 'runtime'),
      desktopVersion: isGetter(config.dsh, 'desktopVersion'),
    };
    const dir = mkdtempSync(join(tmpdir(), 'wb-lazy-'));
    const fake = join(dir, 'WorkBuddy.exe');
    writeFileSync(fake, '');
    // import 之后再改环境变量：只有「访问时才求值」才能命中这个新路径。
    process.env.WORKBUDDY_APP_EXECUTABLE = fake;
    const exe = config.workbuddy.exe;
    rmSync(dir, { recursive: true, force: true });
    process.stdout.write(JSON.stringify({ getters, exe, fake }));
  `, env));
  assert.deepEqual(out.getters, {
    exe: true, authFile: true, token: true, runtime: true, desktopVersion: true,
  });
  assert.equal(out.exe, out.fake, 'config.workbuddy.exe 必须在访问时读取当前环境，而不是 import 快照');
});

test('登录文件：两个客户端活动文件按最近写入选，登出快照不参与', async () => {
  /*
   * 旧逻辑写死优先国内版 `workbuddy-desktop.info`。只用国际版、或两个客户端
   * 都装但当前用国际版时，桥一直读国内版旧账号 —— 客户端里换号也看不到变化。
   * 活动文件只有两个固定名字；快照（带时间戳）永远不参与选择。
   */
  const dir = mkdtempSync(join(tmpdir(), 'wb-auth-pick-'));
  const domestic = join(dir, 'workbuddy-desktop.info');
  const intl = join(dir, 'workbuddy-desktop-ai.info');
  const snapshot = join(dir, 'workbuddy-desktop.2026-01-01T00-00-00-000Z.1.abc.info');
  const script = `const { config } = await import(${JSON.stringify(CONFIG_URL)});
process.stdout.write(String(config.workbuddy.authFile));`;
  const env = { ...process.env, WORKBUDDY_AUTH_DIR: dir };
  delete env.WORKBUDDY_AUTH_FILE;
  const now = Date.now();
  try {
    for (const file of [domestic, intl, snapshot]) writeFileSync(file, '{}');
    utimesSync(domestic, new Date(now - 60_000), new Date(now - 60_000));
    utimesSync(intl, new Date(now - 30_000), new Date(now - 30_000));
    // 快照最新也不能被选：它不是活动文件
    utimesSync(snapshot, new Date(now), new Date(now));
    assert.equal(await runNode(script, env), intl, '国际版活动文件更新时应该选国际版');

    utimesSync(domestic, new Date(now + 5_000), new Date(now + 5_000));
    assert.equal(await runNode(script, env), domestic, '国内版活动文件更新时应该选国内版');

    rmSync(domestic, { force: true });
    rmSync(intl, { force: true });
    assert.equal(await runNode(script, env), snapshot, '没有活动文件时才退回排序后的第一个 .info');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('登录文件：WorkBuddy 5.13 迁移到 ~/.workbuddy/auth 后优先新版共享目录（不是全局 mtime）', async () => {
  /*
   * 现场：国内版 5.13.1 登录在 `~/.workbuddy/auth/workbuddy-desktop.info`，
   * 旧目录里的 `workbuddy-desktop.info` 只剩迁移前副本；国际版 5.9.4 仍写旧目录，
   * 且后台刷新令牌把旧目录的 mtime 刷得比新版登录文件还新。旧逻辑只看旧目录 →
   * 「现在登录的账号」永远读不到。
   *
   * 用临时 HOME 模拟两个目录同时存在，验证：
   *   1) 新版共享目录有活动文件时，即使旧目录文件 mtime 更新也优先新版；
   *   2) authDirs 顺序是新版在前、旧版兜底；
   *   3) 新版共享目录为空时回落旧目录（只用国际版的用户不受影响）。
   */
  const home = mkdtempSync(join(tmpdir(), 'wb-auth-home-'));
  const newDir = join(home, '.workbuddy', 'auth');
  // Must match legacyAuthDir() in config.mjs for the current platform; hardcoding the
  // Windows layout made this test fail on the Ubuntu/macOS CI matrix.
  const legacyDir = process.platform === 'win32'
    ? join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    : process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
      : join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  mkdirSync(newDir, { recursive: true });
  mkdirSync(legacyDir, { recursive: true });
  const cnNew = join(newDir, 'workbuddy-desktop.info');
  const intlOld = join(legacyDir, 'workbuddy-desktop-ai.info');
  writeFileSync(cnNew, '{"account":{"uid":"22f76602-new"}}');
  writeFileSync(intlOld, '{"account":{"uid":"52627d74-old"}}');
  const now = Date.now();
  // 旧目录文件 mtime 更新（国际版后台刷新），新版登录文件更旧
  utimesSync(cnNew, new Date(now - 120_000), new Date(now - 120_000));
  utimesSync(intlOld, new Date(now), new Date(now));
  const script = `const { config } = await import(${JSON.stringify(CONFIG_URL)});
process.stdout.write(JSON.stringify({ authFile: config.workbuddy.authFile, authDirs: config.workbuddy.authDirs }));`;
  const env = {
    ...process.env,
    USERPROFILE: home,
    HOME: home,
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
  };
  delete env.WORKBUDDY_AUTH_FILE;
  delete env.WORKBUDDY_AUTH_DIR;
  try {
    let out = JSON.parse(await runNode(script, env));
    assert.equal(out.authFile, cnNew, '新版共享目录里的活动登录文件优先，不被旧目录更新的 mtime 压住');
    assert.equal(out.authDirs[0], newDir, 'authDirs 第一项是新版共享目录');
    assert.ok(out.authDirs.includes(legacyDir),
      '旧版平台目录仍在 authDirs 里兜底（账号列表要能看到旧客户端账号）');

    rmSync(cnNew, { force: true });
    out = JSON.parse(await runNode(script, env));
    assert.equal(out.authFile, intlOld, '新版共享目录没有活动文件时回落旧目录（只用国际版的用户）');

    // 新版目录里未来迁移后的国际版（~/.workbuddy-ai/auth）同样优先于旧目录
    const aiNewDir = join(home, '.workbuddy-ai', 'auth');
    mkdirSync(aiNewDir, { recursive: true });
    const aiNew = join(aiNewDir, 'workbuddy-desktop-ai.info');
    writeFileSync(aiNew, '{"account":{"uid":"52627d74-new-ai"}}');
    utimesSync(aiNew, new Date(now - 300_000), new Date(now - 300_000));
    out = JSON.parse(await runNode(script, env));
    assert.equal(out.authFile, aiNew, '国际版迁移到共享目录后同样优先于旧目录');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('bridgeEnv：未显式指定登录文件时不把自动探测到的旧目录路径注入 WORKBUDDY_AUTH_FILE（issue #44）', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-bridge-env-auth-'));
  const legacyDir = process.platform === 'win32'
    ? join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
    : process.platform === 'darwin'
      ? join(home, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth')
      : join(home, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  mkdirSync(legacyDir, { recursive: true });
  writeFileSync(join(legacyDir, 'workbuddy-desktop.info'), '{}');
  const pinnedPath = join(home, 'pinned-snap.info');
  const script = `const { bridgeEnv } = await import(${JSON.stringify(CONFIG_URL)});
const auto = bridgeEnv();
const pinned = bridgeEnv({ authFile: ${JSON.stringify(pinnedPath)} });
process.stdout.write(JSON.stringify({
  auto: Object.prototype.hasOwnProperty.call(auto, 'WORKBUDDY_AUTH_FILE') ? auto.WORKBUDDY_AUTH_FILE : null,
  pinned: pinned.WORKBUDDY_AUTH_FILE,
}));`;
  const baseEnv = { ...process.env, USERPROFILE: home, HOME: home, LOCALAPPDATA: join(home, 'AppData', 'Local') };
  delete baseEnv.WORKBUDDY_AUTH_FILE;
  delete baseEnv.WORKBUDDY_AUTH_DIR;
  try {
    const out = JSON.parse(await runNode(script, baseEnv));
    assert.equal(out.auto, null, '未钉住时 bridgeEnv 不能把自动探测到的旧目录路径写成 WORKBUDDY_AUTH_FILE');
    assert.equal(out.pinned, pinnedPath, '面板显式钉住的快照仍要透传给桥');
    const explicit = JSON.parse(await runNode(script, { ...baseEnv, WORKBUDDY_AUTH_FILE: pinnedPath }));
    assert.equal(explicit.auto, pinnedPath, '用户真实环境变量 / .env 显式指定的 WORKBUDDY_AUTH_FILE 仍要透传');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('登录文件：显式 WORKBUDDY_AUTH_FILE / WORKBUDDY_AUTH_DIR 覆盖语义保持不变', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-auth-override-'));
  const pinnedDir = join(home, 'pinned');
  const sharedDir = join(home, '.workbuddy', 'auth');
  mkdirSync(pinnedDir, { recursive: true });
  mkdirSync(sharedDir, { recursive: true });
  const pinned = join(pinnedDir, 'some-snapshot.info');
  writeFileSync(pinned, '{}');
  writeFileSync(join(sharedDir, 'workbuddy-desktop.info'), '{}');
  const script = `const { config } = await import(${JSON.stringify(CONFIG_URL)});
process.stdout.write(JSON.stringify({ authFile: config.workbuddy.authFile, authDirs: config.workbuddy.authDirs }));`;
  const baseEnv = { ...process.env, USERPROFILE: home, HOME: home };
  delete baseEnv.WORKBUDDY_AUTH_DIR;
  try {
    let out = JSON.parse(await runNode(script, { ...baseEnv, WORKBUDDY_AUTH_FILE: pinned }));
    assert.equal(out.authFile, pinned, '显式 WORKBUDDY_AUTH_FILE 优先于共享目录');
    assert.deepEqual(out.authDirs, [pinnedDir], '显式 WORKBUDDY_AUTH_FILE 时只看它所在目录（不混入真实用户目录）');

    delete baseEnv.WORKBUDDY_AUTH_FILE;
    out = JSON.parse(await runNode(script, { ...baseEnv, WORKBUDDY_AUTH_DIR: pinnedDir }));
    assert.deepEqual(out.authDirs, [pinnedDir], '显式 WORKBUDDY_AUTH_DIR 覆盖一切');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('bridgeEnv：支持 credentialDir 与 scopedAccounts 覆盖，单桥默认不开启隔离', async () => {
  const script = `const { bridgeEnv } = await import(${JSON.stringify(CONFIG_URL)});
process.stdout.write(JSON.stringify({
  def: bridgeEnv({}),
  iso: bridgeEnv({ credentialDir: '/tmp/bridge-1/credentials', scopedAccounts: true }),
}));`;
  const env = { ...process.env };
  delete env.WORKBUDDY_BRIDGE_SCOPED_ACCOUNTS;
  const out = JSON.parse(await runNode(script, env));
  assert.equal('WORKBUDDY_BRIDGE_SCOPED_ACCOUNTS' in out.def, false, '单桥默认不得注入 WORKBUDDY_BRIDGE_SCOPED_ACCOUNTS');
  assert.equal(out.iso.WORKBUDDY_CREDENTIAL_DIR, '/tmp/bridge-1/credentials');
  assert.equal(out.iso.WORKBUDDY_BRIDGE_SCOPED_ACCOUNTS, '1');
});
