/**
 * 多桥实例注册表（tools/bridge-multi.mjs）单测。
 *
 *   node --test lib/bridge-multi.test.mjs
 *
 * 覆盖：最小 ID 复用、注册表清洗与原子写入、隔离实例判定、桌面登录文件发现
 * （只列活动登录文件、按区域+uid 去重、不返回令牌字段）。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 每次用独立查询串加载模块：注册表路径/数据根在导入时按 env 固化。 */
async function loadModule(tag) {
  return import(`../tools/bridge-multi.mjs?t=${tag}`);
}

test('bridge-multi：nextId 复用最小空号；makeInstance/isScopedInstance 判定', async () => {
  const m = await loadModule(`ids-${Date.now()}`);
  assert.equal(m.nextId([]), 1);
  assert.equal(m.nextId([{ id: 1 }, { id: 2 }, { id: 4 }]), 3);
  const first = m.makeInstance(1, 8790, '');
  assert.equal(m.isScopedInstance(first), false, '桥1 默认不是隔离桥');
  const extra = m.makeInstance(2, 8791, '', { scoped: true, clean: true });
  assert.equal(m.isScopedInstance(extra), true);
  assert.equal(extra.scoped, true);
  assert.equal(extra.clean, true);
  assert.equal(extra.port, 8791);
});

test('bridge-multi：注册表清洗坏条目、原子写入后可读回', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-multi-reg-'));
  const prev = process.env.WORKBUDDY_BRIDGE_REGISTRY;
  process.env.WORKBUDDY_BRIDGE_REGISTRY = join(dir, 'reg.json');
  try {
    const m = await loadModule(`reg-${Date.now()}`);
    assert.deepEqual(m.readRegistry(), { version: 1, activeId: 1, instances: [] }, '不存在时返回空注册表');
    m.writeRegistry({
      version: 1,
      activeId: 99,
      instances: [
        { id: 1, port: 8790, authFile: '', dataDir: join(dir, 'b1') },
        { id: 2, port: 8791, authFile: '', dataDir: join(dir, 'b2'), scoped: true },
        { id: 'bad', port: 0 },
        null,
      ],
    });
    const reg = m.readRegistry();
    assert.equal(reg.instances.length, 2, '非法条目被丢弃');
    assert.equal(reg.activeId, 1, 'activeId 不存在时回落到第一个实例');
    assert.equal(reg.instances[1].port, 8791);
    const onDisk = JSON.parse(readFileSync(process.env.WORKBUDDY_BRIDGE_REGISTRY, 'utf8'));
    assert.equal(onDisk.instances.length, 4, '原始写入内容仍在盘上可读');
  } finally {
    if (prev === undefined) delete process.env.WORKBUDDY_BRIDGE_REGISTRY;
    else process.env.WORKBUDDY_BRIDGE_REGISTRY = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridge-multi：discoverAuthFiles 只列活动登录文件、按区域+uid 去重、不含令牌', async () => {
  const home = mkdtempSync(join(tmpdir(), 'wb-multi-auth-'));
  const shared = join(home, '.workbuddy', 'auth');
  const legacy = join(home, 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth');
  mkdirSync(shared, { recursive: true });
  mkdirSync(legacy, { recursive: true });
  const writeInfo = (file, uid, domain, mtimeSec, extra = {}) => {
    writeFileSync(file, JSON.stringify({
      auth: { accessToken: `secret-access-${uid}`, refreshToken: `secret-refresh-${uid}`, domain },
      account: { uid, nickname: uid },
      ...extra,
    }));
    const t = new Date(mtimeSec * 1000);
    utimesSync(file, t, t);
  };
  const nowSec = Math.floor(Date.now() / 1000);
  // 同名账号新旧版本：共享目录更新 → 只保留共享目录那条
  writeInfo(join(shared, 'workbuddy-desktop.info'), 'uid-cn-1', 'www.workbuddy.cn', nowSec);
  writeInfo(join(legacy, 'workbuddy-desktop.info'), 'uid-cn-1', 'www.workbuddy.cn', nowSec - 60);
  // 另一个国际版账号
  writeInfo(join(shared, 'workbuddy-desktop-ai.info'), 'uid-gl-2', 'www.workbuddy.ai', nowSec - 10);
  // 历史快照/恢复副本不应出现
  writeInfo(join(shared, 'workbuddy-desktop.20261216T104052.restored-1.info'), 'uid-old', 'www.workbuddy.cn', nowSec + 5);
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  const prevLocal = process.env.LOCALAPPDATA;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.LOCALAPPDATA = join(home, 'AppData', 'Local');
  try {
    const m = await loadModule(`discover-${Date.now()}`);
    const files = m.discoverAuthFiles();
    assert.deepEqual(files.map((f) => f.uid).sort(), ['uid-cn-1', 'uid-gl-2']);
    const cn = files.find((f) => f.uid === 'uid-cn-1');
    assert.equal(cn.path, join(shared, 'workbuddy-desktop.info'), '同账号保留最新（共享目录）那份');
    assert.equal(cn.region, 'cn');
    const gl = files.find((f) => f.uid === 'uid-gl-2');
    assert.equal(gl.region, 'global');
    const text = JSON.stringify(files);
    assert.ok(!text.includes('secret-access') && !text.includes('secret-refresh'), '只返回元数据，绝不包含令牌');
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = prevLocal;
    rmSync(home, { recursive: true, force: true });
  }
});

test('bridge-multi：WORKBUDDY_DATA_DIR 与 WORKBUDDY_LOCAL_TOKEN 动态隔离', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-multi-iso-'));
  const prevReg = process.env.WORKBUDDY_BRIDGE_REGISTRY;
  const prevRoot = process.env.WORKBUDDY_BRIDGE_DATA_ROOT;
  const prevData = process.env.WORKBUDDY_DATA_DIR;
  const prevTok = process.env.WORKBUDDY_LOCAL_TOKEN;
  delete process.env.WORKBUDDY_BRIDGE_REGISTRY;
  delete process.env.WORKBUDDY_BRIDGE_DATA_ROOT;
  process.env.WORKBUDDY_DATA_DIR = dir;
  process.env.WORKBUDDY_LOCAL_TOKEN = 'env-isolated-tok';
  try {
    const m = await loadModule(`iso-${Date.now()}`);
    assert.equal(m.bridgeLocalToken(), 'env-isolated-tok');
    const inst = m.makeInstance(2, 18791, '', { scoped: true, clean: true });
    assert.equal(inst.dataDir, join(dir, 'bridges', 'bridge-2'));
    m.writeRegistry({ version: 1, activeId: 2, instances: [inst] });
    assert.equal(readFileSync(join(dir, 'bridge-instances.json'), 'utf8').includes('18791'), true);
    assert.equal(m.readRegistry().instances[0].id, 2);
  } finally {
    if (prevReg === undefined) delete process.env.WORKBUDDY_BRIDGE_REGISTRY; else process.env.WORKBUDDY_BRIDGE_REGISTRY = prevReg;
    if (prevRoot === undefined) delete process.env.WORKBUDDY_BRIDGE_DATA_ROOT; else process.env.WORKBUDDY_BRIDGE_DATA_ROOT = prevRoot;
    if (prevData === undefined) delete process.env.WORKBUDDY_DATA_DIR; else process.env.WORKBUDDY_DATA_DIR = prevData;
    if (prevTok === undefined) delete process.env.WORKBUDDY_LOCAL_TOKEN; else process.env.WORKBUDDY_LOCAL_TOKEN = prevTok;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bridge-multi：allocatePort 绝不复用桥1 默认端口，portFree 检测 0.0.0.0 占用', async () => {
  const { createServer } = await import('node:net');
  const dir = mkdtempSync(join(tmpdir(), 'wb-multi-port-'));
  const prevReg = process.env.WORKBUDDY_BRIDGE_REGISTRY;
  process.env.WORKBUDDY_BRIDGE_REGISTRY = join(dir, 'empty-reg.json');
  const srv = createServer();
  await new Promise((r) => srv.listen({ port: 0, host: '0.0.0.0', exclusive: true }, r));
  const occupied = srv.address().port;
  try {
    const m = await loadModule(`port-${Date.now()}`);
    assert.equal(await m.portFree(occupied), false, '0.0.0.0 已占用的端口不得被判为空闲');
    const allocated = await m.allocatePort([]);
    assert.notEqual(allocated, 8790, '空注册表下也绝不能把桥1 默认端口 8790 分给新桥');
    assert.notEqual(allocated, m.dashboardPort(), '不得分配控制台端口');
    assert.ok(allocated > 8790, `新桥端口应从 8791+ 分配，实际 ${allocated}`);
  } finally {
    await new Promise((r) => srv.close(r));
    if (prevReg === undefined) delete process.env.WORKBUDDY_BRIDGE_REGISTRY; else process.env.WORKBUDDY_BRIDGE_REGISTRY = prevReg;
    rmSync(dir, { recursive: true, force: true });
  }
});
