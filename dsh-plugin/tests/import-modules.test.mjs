/**
 * T-14 模块结构守卫：workbuddy-import.mjs 仅为公共 API 门面，实现拆在 lib/import/*.mjs。
 *
 * 钉住拆分后必须持续成立的不变量：
 *   1. 门面公共导出集合与拆分前完全一致并包含 T-09 新增的 2 个异步导出（47 个，名称与类型不变）；
 *   2. 子模块依赖单向无环，且不得反向 import 门面；相对 import 必须指向真实文件；
 *   3. 体量守卫（门面 ≤ 120 行、单模块 ≤ 600 行），防止重新长回单体；
 *   4. 门面不写实现，只有显式重导出。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const LIB = join(HERE, '..', 'lib');
const IMPORT_DIR = join(LIB, 'import');
const FACADE = join(LIB, 'workbuddy-import.mjs');

const mod = await import(`file://${FACADE.replace(/\\/g, '/')}?t=${Date.now()}`);

/** 拆分前 workbuddy-import.mjs 的公共导出（顺序无关，仅比对集合）。 */
const EXPECTED_EXPORTS = [
  'BACKUP_ARCHIVE_LIMIT',
  'CLIENT_SOURCES',
  'DSH_BACKUP_DIR',
  'DSH_SESSIONS',
  'MAX_IMPORT_SESSIONS',
  'MAX_TEXT_CHARS',
  'WB_DB',
  'WB_PROJECTS',
  'attachSessionToWorkspaceFileSync',
  'backupSessionFile',
  'backupSessionIndex',
  'canonicalSessionId',
  'clearImportScanCache',
  'collectSessionDirs',
  'cwdFromProjectDir',
  'detectClients',
  'dshBackupDir',
  'dshSessionsDir',
  'encodeSegment',
  'groupByClientAndUser',
  'importScanCacheSize',
  'importSessions',
  'importSessionsAsync',
  'importSessionsWithWriter',
  'isAbsoluteCwd',
  'listSessionBackups',
  'listWorkBuddySessions',
  'listWorkBuddySessionsAsync',
  'mangleCwd',
  'mergeDuplicateSessionDirs',
  'normalizeCwdForDsh',
  'pruneImportScanCache',
  'readSessionIndex',
  'readWorkBuddySession',
  'readZstdFrames',
  'repairToolPairing',
  'resolveDshHome',
  'restoreBackupFile',
  'restoreLatestBackup',
  'runImportRequest',
  'sameSessionDir',
  'sessionFilesInDir',
  'splitZstdFrames',
  'textOf',
  'toDshEvents',
  'toDshEventsWithReport',
  'writeZstdFrames',
];

const EXPECTED_CONSTANTS = {
  BACKUP_ARCHIVE_LIMIT: 'number',
  CLIENT_SOURCES: 'object',
  DSH_BACKUP_DIR: 'string',
  DSH_SESSIONS: 'string',
  MAX_IMPORT_SESSIONS: 'number',
  MAX_TEXT_CHARS: 'number',
  WB_DB: 'string',
  WB_PROJECTS: 'string',
};

/** 拆分与 T-09 异步化后的 14 个职责模块（见 docs/import-split-plan-2026-12-18.md、import-async-plan-2026-12-18.md）。 */
const EXPECTED_MODULES = [
  'backup.mjs',
  'events.mjs',
  'import-run.mjs',
  'limits.mjs',
  'merge.mjs',
  'parse-worker.mjs',
  'paths.mjs',
  'readers.mjs',
  'request.mjs',
  'scan-cache.mjs',
  'scan.mjs',
  'sources.mjs',
  'worker-client.mjs',
  'workspace.mjs',
  'zstd.mjs',
];

const RELATIVE_IMPORT_RE = /from\s+['"](\.[^'"]+)['"]/g;
const lineCount = (text) => text.replace(/\r\n/g, '\n').split('\n').length - 1;

test('门面导出与拆分前完全一致：47 个符号（含 2 个异步 API），名称/类型无增删', () => {
  assert.deepEqual(Object.keys(mod).sort(), EXPECTED_EXPORTS.slice().sort(), '门面导出集合变化会破坏调用方');
  for (const name of EXPECTED_EXPORTS) {
    const expected = EXPECTED_CONSTANTS[name] || 'function';
    assert.equal(typeof mod[name], expected, `${name} 应为 ${expected}`);
  }
  assert.equal(mod.CLIENT_SOURCES.length, 4, '四个客户端源仍由门面暴露');
  assert.ok(Array.isArray(mod.CLIENT_SOURCES));
});

test('模块布局：15 个职责模块存在，门面轻薄且不写实现', () => {
  const actual = readdirSync(IMPORT_DIR).filter((f) => f.endsWith('.mjs')).sort();
  assert.deepEqual(actual, EXPECTED_MODULES.slice().sort(), 'lib/import 下只应有约定的 14 个模块');

  const facadeSrc = readFileSync(FACADE, 'utf8').replace(/\r\n/g, '\n');
  assert.ok(lineCount(facadeSrc) <= 120, `门面应保持轻薄（当前 ${lineCount(facadeSrc)} 行，上限 120）`);
  assert.equal(/^(?:export\s+)?(?:async\s+)?function\s/m.test(facadeSrc), false, '门面不得定义函数实现');
  assert.equal(/^(?:export\s+)?(?:const|let|var|class)\s/m.test(facadeSrc), false, '门面不得持有实现状态/常量');
  assert.equal(/from\s+['"]node:/.test(facadeSrc), false, '门面不应直接依赖 Node 内置模块');

  for (const name of EXPECTED_MODULES) {
    const file = join(IMPORT_DIR, name);
    const src = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    const lines = lineCount(src);
    assert.ok(lines <= 600, `${name} 过长（${lines} 行，上限 600）`);
    assert.ok(lines > 1, `${name} 不能是空模块`);
  }
});

test('依赖关系：子模块单向无环、不反向依赖门面，相对 import 均指向真实文件', () => {
  const files = EXPECTED_MODULES.map((name) => join(IMPORT_DIR, name));
  const byPath = new Map(files.map((file) => [resolve(file), file]));
  const graph = new Map(files.map((file) => [resolve(file), []]));

  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    for (const match of src.matchAll(RELATIVE_IMPORT_RE)) {
      const target = resolve(dirname(file), match[1]);
      assert.ok(existsSync(target), `${basename(file)} 的 import ${match[1]} 指向不存在的文件`);
      assert.notEqual(
        target.toLowerCase(),
        resolve(FACADE).toLowerCase(),
        `${basename(file)} 不得反向 import 门面 workbuddy-import.mjs（会形成循环依赖）`,
      );
      if (byPath.has(target)) graph.get(resolve(file)).push(target);
    }
  }

  /* 三色 DFS 判环 */
  const state = new Map();
  const visit = (node, trail) => {
    const current = state.get(node) || 0;
    if (current === 1) {
      const cycle = [...trail, node].map((p) => basename(p)).join(' → ');
      assert.fail(`lib/import 依赖图存在环：${cycle}`);
    }
    if (current === 2) return;
    state.set(node, 1);
    for (const next of graph.get(node) || []) visit(next, [...trail, node]);
    state.set(node, 2);
  };
  for (const file of files) visit(resolve(file), []);
});

test('职责边界：底层叶子模块不反向依赖高层模块，入口层只依赖执行/合并/备份', () => {
  const depsOf = (name) => {
    const src = readFileSync(join(IMPORT_DIR, name), 'utf8');
    return [...src.matchAll(RELATIVE_IMPORT_RE)]
      .map((m) => resolve(dirname(join(IMPORT_DIR, name)), m[1]))
      .filter((p) => p.startsWith(IMPORT_DIR))
      .map((p) => relative(IMPORT_DIR, p).replace(/\\/g, '/'));
  };

  /* 叶子层：无内部依赖 */
  for (const leaf of ['paths.mjs', 'limits.mjs', 'zstd.mjs', 'sources.mjs']) {
    assert.deepEqual(depsOf(leaf), [], `${leaf} 应保持为叶子模块`);
  }
  /* 单向分层：底层不得依赖上层 */
  const layers = {
    'paths.mjs': 0, 'limits.mjs': 0, 'zstd.mjs': 0, 'sources.mjs': 0, 'worker-client.mjs': 0, 'scan-cache.mjs': 0,
    'readers.mjs': 1, 'events.mjs': 1, 'workspace.mjs': 1, 'backup.mjs': 1,
    'parse-worker.mjs': 2, 'scan.mjs': 2, 'merge.mjs': 2,
    'import-run.mjs': 3,
    'request.mjs': 4,
  };
  for (const [name, layer] of Object.entries(layers)) {
    for (const dep of depsOf(name)) {
      assert.ok(layers[dep] < layer, `${name}（层 ${layer}）不得依赖 ${dep}（层 ${layers[dep]}）`);
    }
  }
});
