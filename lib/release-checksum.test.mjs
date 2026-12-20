/**
 * 发版辅助脚本 release-checksum.mjs 回归：生成/校验 sidecar、缺失报错、篡改报错、
 * 默认资产（从 dsh-plugin/package.json 推导版本）一键生成并校验。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const TOOL = join(ROOT, 'tools', 'dev', 'release-checksum.mjs');
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

function runTool(args, cwd = ROOT) {
  return spawnSync(process.execPath, [TOOL, ...args], { cwd, encoding: 'utf8' });
}

test('release-checksum：生成 sidecar、可被更新客户端解析，篡改/缺失都会失败', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-release-checksum-'));
  try {
    const asset = join(dir, 'demo-1.2.3.tgz');
    writeFileSync(asset, Buffer.from('fake-tgz-bytes-for-checksum'));
    const expected = sha256(readFileSync(asset));

    assert.equal(existsSync(`${asset}.sha256`), false);
    // 先跑 verify：sidecar 缺失必须非零并明确报缺
    const missing = runTool(['verify', asset]);
    assert.notEqual(missing.status, 0, '缺少 sidecar 时 verify 必须失败');
    assert.match(missing.stderr, /缺少校验值文件/);

    // 生成
    const gen = runTool(['generate', asset]);
    assert.equal(gen.status, 0, gen.stderr);
    assert.match(gen.stdout, new RegExp(expected));
    assert.equal(existsSync(`${asset}.sha256`), true);
    const sidecar = readFileSync(`${asset}.sha256`, 'utf8');
    assert.equal(sidecar, `${expected}  demo-1.2.3.tgz\n`);

    // 用客户端同一解析器读回来
    const parsed = (await import('../dsh-plugin/lib/release-update.mjs')).parseChecksumFile(sidecar);
    assert.equal(parsed, expected);

    // 校验通过
    const ok = runTool(['verify', asset]);
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /校验通过/);

    // 篡改资产 → 校验失败并指出不匹配
    writeFileSync(asset, Buffer.from('tampered-bytes'));
    const bad = runTool(['verify', asset]);
    assert.notEqual(bad.status, 0, '资产被篡改后 verify 必须失败');
    assert.match(bad.stderr, /SHA256 不匹配/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('verify-release 策略：老版本（<= 1.26.1）缺 sidecar 警告通过，新版本（> 1.26.1）缺 sidecar 必须报错', async () => {
  const { CHECKSUM_REQUIRED_AFTER, checksumRequiredForVersion, decideMissingSidecar } = await import('../tools/dev/release-policy.mjs');
  assert.equal(CHECKSUM_REQUIRED_AFTER, '1.26.1');
  for (const old of ['1.24.9', '1.26.0', '1.26.1']) {
    assert.equal(checksumRequiredForVersion(old), false, `${old} 属于历史版本，不强制 sidecar`);
    const decision = decideMissingSidecar(old);
    assert.equal(decision.allowed, true);
    assert.equal(decision.warning, true);
    assert.match(decision.message, /老版本|兼容|警告/);
  }
  for (const next of ['1.26.2', '1.27.0', '1.100.0', '2.0.0', 'not-a-version']) {
    assert.equal(checksumRequiredForVersion(next), true, `${next} 属于新版本/无法判定，必须要求 sidecar`);
    const decision = decideMissingSidecar(next);
    assert.equal(decision.allowed, false);
    assert.equal(decision.warning, false);
    assert.match(decision.message, /缺少|必须|校验/);
  }
});

test('打包门禁：缺 sidecar 时直接失败；生成后校验通过', async () => {
  const { assertPackSidecar } = await import('../tools/dev/pack-release.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'wb-pack-gate-'));
  try {
    const asset = join(dir, 'dsh-plugin-workbuddy-0.0.1.tgz');
    writeFileSync(asset, Buffer.from('packed-asset'));
    assert.throws(() => assertPackSidecar(asset), /缺少校验值文件/, '缺 sidecar 时打包门禁必须报错');
    const { generateChecksum } = await import('../tools/dev/release-checksum.mjs');
    generateChecksum(asset);
    const r = assertPackSidecar(asset);
    assert.equal(r.sha256, sha256(readFileSync(asset)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('release-checksum：默认资产从 dsh-plugin/package.json 版本推导，一键生成并校验', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-release-checksum-default-'));
  try {
    mkdirSync(join(dir, 'dsh-plugin', 'lib'), { recursive: true });
    mkdirSync(join(dir, 'tools', 'dev'), { recursive: true });
    copyFileSync(TOOL, join(dir, 'tools', 'dev', 'release-checksum.mjs'));
    copyFileSync(
      join(ROOT, 'dsh-plugin', 'lib', 'release-update.mjs'),
      join(dir, 'dsh-plugin', 'lib', 'release-update.mjs'),
    );
    writeFileSync(join(dir, 'dsh-plugin', 'package.json'), JSON.stringify({ version: '9.8.7' }));
    const asset = join(dir, 'dsh-plugin', 'dsh-plugin-workbuddy-9.8.7.tgz');
    writeFileSync(asset, Buffer.from('default-asset-bytes'));

    // 1) 打包产物存在 → 默认一键生成并校验
    const oneClick = spawnSync(process.execPath, [join(dir, 'tools', 'dev', 'release-checksum.mjs')], {
      cwd: dir, encoding: 'utf8',
    });
    assert.equal(oneClick.status, 0, oneClick.stderr);
    assert.match(oneClick.stdout, /已生成并校验通过/);
    assert.equal(readFileSync(`${asset}.sha256`, 'utf8').trim(), `${sha256(readFileSync(asset))}  dsh-plugin-workbuddy-9.8.7.tgz`);

    // 2) 资产不存在 → 非零退出，提示先 pack
    rmSync(asset);
    const missingAsset = spawnSync(process.execPath, [join(dir, 'tools', 'dev', 'release-checksum.mjs')], {
      cwd: dir, encoding: 'utf8',
    });
    assert.notEqual(missingAsset.status, 0);
    assert.match(missingAsset.stderr, /资产不存在/);
    assert.match(missingAsset.stderr, /pack:plugin/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
