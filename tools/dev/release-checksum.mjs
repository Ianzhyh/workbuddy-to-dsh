/**
 * 发版辅助：生成 / 校验 Release 资产旁的 `<asset>.sha256`。
 *
 *   node tools/dev/release-checksum.mjs                    # 一键：为当前版本插件 tgz 生成并校验 sidecar
 *   node tools/dev/release-checksum.mjs generate [asset…]  # 只生成 sidecar
 *   node tools/dev/release-checksum.mjs verify   [asset…]  # 只校验；sidecar 缺失直接报错
 *
 * 默认资产从 `dsh-plugin/package.json` 的版本推导：
 * `dsh-plugin/dsh-plugin-workbuddy-<version>.tgz`（先跑 `npm run pack:plugin`）。
 *
 * 输出格式与客户端 `parseChecksumFile()` 兼容：`<hex>  <basename>`。
 * 这里复用客户端的解析函数，避免发布侧与更新侧各写一套校验值格式。
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseChecksumFile } from '../../dsh-plugin/lib/release-update.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SHA256_RE = /^[0-9a-f]{64}$/;

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
}

export function defaultPluginAsset(root = ROOT) {
  const pkg = readJson(join(root, 'dsh-plugin', 'package.json'));
  const name = `dsh-plugin-workbuddy-${pkg.version}.tgz`;
  return join(root, 'dsh-plugin', name);
}

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function display(path) {
  const rel = relative(process.cwd(), path);
  return rel && !rel.startsWith('..') ? rel : basename(path);
}

export function generateChecksum(assetPath) {
  const abs = resolve(assetPath);
  if (!existsSync(abs)) {
    throw new Error(`资产不存在：${display(abs)}（插件包先运行 npm run pack:plugin）`);
  }
  const hex = sha256File(abs);
  const sidecar = `${abs}.sha256`;
  const content = `${hex}  ${basename(abs)}\n`;
  // 写前自检格式，保证生成的文件一定能被客户端 parseChecksumFile 接受。
  if (parseChecksumFile(content) !== hex) throw new Error('内部错误：生成的校验值无法被客户端解析');
  writeFileSync(sidecar, content, 'utf8');
  return { asset: abs, sidecar, sha256: hex };
}

export function verifyChecksum(assetPath) {
  const abs = resolve(assetPath);
  if (!existsSync(abs)) {
    throw new Error(`资产不存在：${display(abs)}（插件包先运行 npm run pack:plugin）`);
  }
  const sidecar = `${abs}.sha256`;
  if (!existsSync(sidecar)) {
    throw new Error(`缺少校验值文件：${display(sidecar)} —— 发版必须同时生成并上传 <asset>.sha256`);
  }
  const expected = parseChecksumFile(readFileSync(sidecar, 'utf8'));
  if (!SHA256_RE.test(expected)) throw new Error(`校验值文件格式无效：${display(sidecar)}`);
  const actual = sha256File(abs);
  if (expected !== actual) {
    throw new Error(`SHA256 不匹配：${display(abs)} 期望 ${expected}，实际 ${actual}`);
  }
  return { asset: abs, sidecar, sha256: actual };
}

function normalizeAssets(args, useDefault) {
  if (args.length) return args.map((p) => resolve(process.cwd(), p));
  if (!useDefault) throw new Error('缺少资产路径');
  return [defaultPluginAsset()];
}

function main(argv) {
  const args = [...argv];
  let command = 'auto';
  if (args[0] === 'generate' || args[0] === 'verify' || args[0] === 'auto') {
    command = args.shift();
  } else if (args.length) {
    throw new Error(`未知子命令：${args[0]}（可用：generate / verify）`);
  }

  if (command === 'generate') {
    const assets = normalizeAssets(args, args.length === 0);
    for (const asset of assets) {
      const r = generateChecksum(asset);
      console.log(`✓ 已生成 ${display(r.sidecar)}  (${r.sha256})`);
    }
    return 0;
  }

  if (command === 'verify') {
    const assets = normalizeAssets(args, args.length === 0);
    let failures = 0;
    for (const asset of assets) {
      try {
        const r = verifyChecksum(asset);
        console.log(`✓ 校验通过 ${display(r.asset)}  (${r.sha256})`);
      } catch (err) {
        failures += 1;
        console.error(`✗ ${err.message}`);
      }
    }
    return failures ? 1 : 0;
  }

  // auto（无参数一键）：默认插件包 → 生成 sidecar → 立即校验。
  const assets = normalizeAssets(args, true);
  for (const asset of assets) {
    const gen = generateChecksum(asset);
    const ver = verifyChecksum(asset);
    console.log(`✓ ${display(gen.sidecar)} 已生成并校验通过（${ver.sha256}）`);
  }
  return 0;
}

/**
 * 是否作为入口脚本运行：两侧都取 realpath。
 * macOS 的 tmpdir 是 `/var/...`（指向 `/private/var/...` 的符号链接），Node 对主模块
 * 的 import.meta.url 已解析成真实路径，直接用 resolve(argv[1]) 比较会不相等 →
 * 脚本静默什么都不做、退出码 0、stdout 为空。
 */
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
    process.exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(`✗ ${err.message}`);
    process.exitCode = 1;
  }
}
