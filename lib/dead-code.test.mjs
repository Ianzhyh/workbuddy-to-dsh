/**
 * 死代码扫描器回归：动态 import（模板字符串静态前缀）、目录扫描 + spawn 的动态测试发现、
 * allowlist 命中/过期条目。用临时 git 仓库跑真实扫描器，避免污染工作区。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCANNER = join(HERE, '..', 'tools', 'dev', 'dead-code.mjs');

function write(root, rel, text) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text, 'utf8');
}

test('dead-code 扫描器：动态 import / 目录发现 / allowlist', () => {
  const root = mkdtempSync(join(tmpdir(), 'wbd-dead-code-'));
  try {
    write(root, 'package.json', JSON.stringify({
      name: 'fixture',
      type: 'module',
      scripts: {
        'test:ui': 'node tools/dev/run-ui-tests.mjs',
        load: 'node tools/dev/tpl-user.mjs',
      },
    }));
    write(root, 'tools/dev/run-ui-tests.mjs', [
      "import { readdirSync, readFileSync } from 'node:fs';",
      "import { spawnSync } from 'node:child_process';",
      "import { dirname, join } from 'node:path';",
      "import { fileURLToPath } from 'node:url';",
      'const HERE = dirname(fileURLToPath(import.meta.url));',
      "const files = readdirSync(HERE).filter((f) => /^test-.*\\.mjs$/.test(f))",
      "  .filter((f) => readFileSync(join(HERE, f), 'utf8').includes(\"'./ui-harness.mjs'\"));",
      'for (const f of files) spawnSync(process.execPath, [join(HERE, f)]);',
      '',
    ].join('\n'));
    write(root, 'tools/dev/ui-harness.mjs', 'export function openPage() {}\n');
    write(root, 'tools/dev/test-ui.mjs', "import { openPage } from './ui-harness.mjs';\nvoid openPage;\n");
    write(root, 'tools/dev/test-manual.mjs', "console.log('manual');\n");
    write(root, 'tools/dev/tpl-target.mjs', 'export const value = 1;\n');
    write(root, 'tools/dev/tpl-user.mjs',
      'export async function load() { return import(`./tpl-target.mjs?t=${Date.now()}`); }\n');
    write(root, 'tools/dev/lonely.mjs', 'export const lonelyExport = 1;\n');
    write(root, 'tools/dev/allow-me.mjs', 'console.log("keep");\n');
    write(root, 'tools/dev/allow-export.mjs', 'export const kept = 1;\n');
    write(root, 'tools/dev/dead-code-allowlist.json', JSON.stringify({
      files: [{ path: 'tools/dev/allow-me.mjs', reason: '人工确认保留' }],
      exports: [{ file: 'tools/dev/allow-export.mjs', name: 'kept', reason: '公共约定导出' }],
    }));
    write(root, 'tools/dev/gone.mjs', 'export const gone = 1;\n');
    write(root, 'tools/dev/stale-allowlist.json', JSON.stringify({
      files: [{ path: 'tools/dev/live-entry.mjs', reason: '已过期' }],
    }));
    write(root, 'tools/dev/live-entry.mjs', 'console.log("entry");\n');

    mkdirSync(join(root, 'tools', 'dev'), { recursive: true });
    copyFileSync(SCANNER, join(root, 'tools', 'dev', 'dead-code.mjs'));
    write(root, 'package.json', JSON.stringify({
      name: 'fixture',
      type: 'module',
      scripts: {
        'test:ui': 'node tools/dev/run-ui-tests.mjs',
        load: 'node tools/dev/tpl-user.mjs',
        entry: 'node tools/dev/live-entry.mjs',
      },
    }));

    const git = (args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });
    assert.equal(git(['init', '-q']).status, 0, 'git init 失败');
    assert.equal(git(['add', '-A']).status, 0, 'git add 失败');

    const run = spawnSync(process.execPath, [
      join(root, 'tools', 'dev', 'dead-code.mjs'),
      '--json',
      '--allowlist', 'tools/dev/stale-allowlist.json',
    ], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.equal(run.status, 0, run.stderr || '扫描器退出非 0');
    const report = JSON.parse(run.stdout);
    const dead = new Set(report.deadFiles.map((x) => x.file));

    assert.equal(dead.has('tools/dev/test-ui.mjs'), false, '目录扫描 + spawn 发现的 UI 测试不能判死');
    assert.equal(dead.has('tools/dev/tpl-target.mjs'), false, '模板字符串动态 import 的目标不能判死');
    assert.equal(dead.has('tools/dev/test-manual.mjs'), true, '不满足内容标记的脚本仍应判死');
    assert.equal(dead.has('tools/dev/lonely.mjs'), true, '真正无引用的文件应判死');

    // 换成默认 allowlist 再扫一遍，验证 files/exports 抑制与 stale 记录
    const run2 = spawnSync(process.execPath, [
      join(root, 'tools', 'dev', 'dead-code.mjs'),
      '--json',
      '--allowlist', 'tools/dev/dead-code-allowlist.json',
    ], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    assert.equal(run2.status, 0, run2.stderr || '扫描器退出非 0');
    const rep2 = JSON.parse(run2.stdout);
    const dead2 = new Set(rep2.deadFiles.map((x) => x.file));
    assert.equal(dead2.has('tools/dev/allow-me.mjs'), false, 'allowlist 文件不应出现在死文件里');
    assert.deepEqual(
      rep2.unusedExports.filter((x) => x.name === 'kept').length, 0,
      'allowlist 导出不应出现在无引用导出里',
    );
    assert.equal(rep2.allowlist.matchedFiles.length, 1);
    assert.equal(rep2.allowlist.matchedExports.length, 1);
    assert.equal(rep2.summary.staleAllowlistEntries, 0);

    const run3 = spawnSync(process.execPath, [
      join(root, 'tools', 'dev', 'dead-code.mjs'),
      '--json',
      '--allowlist', 'tools/dev/stale-allowlist.json',
    ], { cwd: root, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    const rep3 = JSON.parse(run3.stdout);
    assert.deepEqual(rep3.allowlist.stale, [{ type: 'file', path: 'tools/dev/live-entry.mjs' }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
