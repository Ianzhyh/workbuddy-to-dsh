/**
 * 插件发版打包入口：同步 vendor → 真实 npm pack → 生成 `<asset>.sha256` → 强制校验 sidecar。
 *
 *   npm run pack:plugin                         # 产物与 sidecar 落在 dsh-plugin/
 *   node tools/dev/pack-release.mjs --out-dir <dir> [--no-vendor-sync]
 *
 * 缺 sidecar（生成失败或被删）时立即非零退出，不靠人工记忆保证发版完整性。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateChecksum, verifyChecksum } from './release-checksum.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 发版前门禁：sidecar 必须存在且与产物哈希一致，否则直接抛错。 */
export function assertPackSidecar(assetPath) {
  const abs = resolve(String(assetPath || ''));
  const sidecar = `${abs}.sha256`;
  if (!existsSync(sidecar)) {
    throw new Error(`缺少校验值文件：${basename(sidecar)} —— 打包流程必须生成 sidecar，拒绝完成`);
  }
  return verifyChecksum(abs);
}

function runNpm(args, cwd) {
  const npmCli = process.env.npm_execpath;
  const bundledNpm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  let out;
  if (npmCli && existsSync(npmCli)) {
    out = spawnSync(process.execPath, [npmCli, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } else if (existsSync(bundledNpm)) {
    out = spawnSync(process.execPath, [bundledNpm, ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } else {
    out = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: process.platform === 'win32',
    });
  }
  if (out.error) throw new Error(`npm ${args.join(' ')} 起不来：${out.error.message}`);
  if (out.status !== 0) {
    throw new Error(`npm ${args.join(' ')} 失败（exit ${out.status}）：${String(out.stderr || out.stdout || '').slice(0, 500)}`);
  }
  return out.stdout || '';
}

/**
 * 真实打包并生成/校验 sidecar。
 * @param {{root?: string, outDir?: string, syncVendor?: boolean, log?: (line: string) => void}} [opts]
 */
export function runPackRelease({
  root = ROOT,
  outDir = join(root, 'dsh-plugin'),
  syncVendor = true,
  log = () => {},
} = {}) {
  const pluginDir = join(root, 'dsh-plugin');
  if (syncVendor) {
    log('[pack] 1/4 同步 vendor（dsh-plugin/scripts/vendor.mjs）…');
    const v = spawnSync(process.execPath, [join(pluginDir, 'scripts', 'vendor.mjs')], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    });
    if (v.status !== 0) throw new Error(`vendor 同步失败：${String(v.stderr || v.stdout || '').slice(0, 500)}`);
  } else {
    log('[pack] 1/4 跳过 vendor 同步（调用方已确认 vendor:check 通过）');
  }
  const absOut = resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  log(`[pack] 2/4 真实 npm pack → ${absOut}`);
  const raw = runNpm(['pack', '--json', '--pack-destination', absOut], pluginDir);
  let parsed;
  try { parsed = JSON.parse(raw); } catch (err) {
    throw new Error(`npm pack 输出无法解析：${String(raw).slice(0, 200)}`, { cause: err });
  }
  const info = Array.isArray(parsed) ? parsed[0] : parsed;
  const asset = join(absOut, String(info?.filename || ''));
  if (!info?.filename || !existsSync(asset)) throw new Error('npm pack 没有产出 tgz');
  log(`[pack] 2/4 产物 ${basename(asset)}（${statSync(asset).size} bytes，${(info.files || []).length} 个文件）`);
  log('[pack] 3/4 生成 sidecar（<asset>.sha256）…');
  const gen = generateChecksum(asset);
  log(`[pack] 3/4 已生成 ${basename(gen.sidecar)}（${gen.sha256}）`);
  log('[pack] 4/4 门禁校验：sidecar 必须存在且哈希一致…');
  const ver = assertPackSidecar(asset);
  log(`[pack] 4/4 门禁通过（${ver.sha256}）`);
  return { asset, sidecar: gen.sidecar, sha256: ver.sha256, filename: info.filename, files: info.files || [] };
}

function main(argv) {
  let outDir = '';
  let syncVendor = true;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out-dir') { outDir = argv[i + 1] || ''; i += 1; }
    else if (argv[i] === '--no-vendor-sync') syncVendor = false;
    else throw new Error(`未知参数：${argv[i]}`);
  }
  const result = runPackRelease({
    outDir: outDir ? resolve(process.cwd(), outDir) : undefined,
    syncVendor,
    log: (line) => console.log(line),
  });
  console.log(`✓ 发版包已就绪：${result.asset}`);
}

/** 入口判断两侧取 realpath：macOS tmpdir 符号链接下 resolve(argv[1]) 会与 import.meta.url 不相等。 */
function isMain() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exitCode = 1;
  }
}
