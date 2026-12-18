/**
 * Issue #35 回归：生图 / 生视频产物必须落盘，并在回执里给出 present 调用。
 *
 * 缺陷特征：工具只返回一段带 URL 的文字 → 模型念一遍 → 对话里看不到成品。
 * 没有任何报错，所以只能靠用例钉住"文案里有没有 present"。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SRC = join(HERE, '..', 'lib', 'tools.mjs');
const source = readFileSync(SRC, 'utf8');

test('视频与图片共用同一个 describeArtifacts（视频不会漏）', () => {
  /* 定义 1 处 + 调用 4 处 */
  const calls = [...source.matchAll(/describeArtifacts\(\{/g)].length;
  assert.equal(calls, 5, `应有 1 处定义 + 4 处调用，实际 ${calls}`);
  /* kind 还出现在函数体内的三元里，所以 >= 2 */
  assert.ok((source.match(/kind: 'video'/g) || []).length >= 2, '视频至少 2 处调用');
  assert.ok((source.match(/kind: 'image'/g) || []).length >= 2, '图片至少 2 处调用');
});

test('不传 save_to 也会落盘（默认目录）', () => {
  assert.match(source, /const ARTIFACT_DIR = 'workbuddy-artifacts'/, '默认目录常量应存在');
  assert.match(source, /function resolveArtifactDir\(\)/, '默认目录必须由一个可覆盖的决策点产出');
  assert.match(source, /process\.env\.WORKBUDDY_ARTIFACT_DIR/, '允许用环境变量把产物挪出工作区（测试也能注入临时目录）');
  assert.match(source, /const downloadDir = explicit \|\| artifactTarget\.dir/,
    '没传 save_to 时必须回落到默认目录，否则没有本地文件可供 present');
});

test('回执里明确指示调用 present', () => {
  assert.match(source, /请立即调用 present/, '文案必须明确让模型去调 present');
  assert.match(source, /present\(\{ files: /, '文案必须给出可照抄的 present 调用');
  // present 按 Session 工作目录解析 → 默认目录下必须给相对路径
  assert.match(source, /const presentBase = artifactTarget\.relativeToWorkspace \? ARTIFACT_DIR : artifactTarget\.dir/,
    'present 的路径基准要跟落盘目录一致');
  assert.match(source, /path: explicit \? item\.path : join\(presentBase, basename\(item\.path\)\)/,
    '默认目录用相对路径；给了 save_to 时必须用实际落盘路径（否则 present 找不到文件）');
});

test('落盘能力真实可用（走 saveMediaFile 的真实下载路径）', async () => {
  const workdir = mkdtempSync(join(tmpdir(), 'wb-art-'));
  const media = await import('file://' + join(HERE, '..', 'lib', 'media-file.mjs').replace(/\\/g, '/'));
  try {
    /*
     * saveMediaFile 只接受 https（安全限制：拒绝内网/明文）。
     * 这里用 fetchImpl 注入一个假的"下载"来验证落盘与命名，
     * 不去碰真实的 https 依赖 —— 用例不该联网。
     */
    const png = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010806000000'
      + '1f15c4890000000a49444154789c636000000200010005fe02fea7a40000000049454e44ae426082',
      'hex',
    );
    const out = await media.saveMediaFile(
      {
        url: 'https://example.test/a.png',
        saveTo: join(workdir, 'workbuddy-artifacts'),
        id: 'job1', kind: 'image', mimeType: 'image/png', index: 0,
      },
      {
        timeoutMs: 10000,
        fetchImpl: async () => new Response(png, {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': String(png.length) },
        }),
      },
    );
    assert.ok(existsSync(out.path), '产物应真实落盘：' + out.path);
    assert.equal(statSync(out.path).size, png.length, '落盘字节应与源一致');
    assert.ok(out.path.includes('workbuddy-artifacts'), '应落在 workbuddy-artifacts 目录下');
    assert.equal(readdirSync(join(workdir, 'workbuddy-artifacts')).length, 1, '目录里应有一个产物');
  } finally {
    rmSync(workdir, { recursive: true, force: true });
  }
});