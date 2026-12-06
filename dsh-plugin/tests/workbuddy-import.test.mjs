/**
 * WorkBuddy → dsh 对话导入的回归测试。
 *
 * 钉住的都是**实际踩过的坑**，不是纸上规则：
 *
 *   1. cwd 编码 —— 空格要变 ~0020、盘符冒号变 `-`、两端 `--`
 *   2. 项目目录名反解**不可靠** —— `e-Qoder-to-dsh` 会解成 `E:\Qoder\to\dsh`，
 *      所以只在目录真实存在时才采信
 *   3. WorkBuddy 的标题字段是 `aiTitle` / `customTitle`，不是 `title`
 *   4. dsh 的会话文件必须是**多帧** zstd —— 一次压成一个帧的话 dsh 只能读第一帧
 *   5. 事件流 seq 必须从 0 连续、turn/step 必须成对
 *   6. cwd 过滤要归一化斜杠（DB 里正反斜杠混用）
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const mod = await import(
  `file://${join(HERE, '..', 'lib', 'workbuddy-import.mjs').replace(/\\/g, '/')}?t=${Date.now()}`
);

/* ── cwd 编码 ── */

test('mangleCwd：盘符 / 反斜杠 / 空格 / 空值', () => {
  assert.equal(mod.mangleCwd('E:\\workbuddy-to-dsh'), '--E-workbuddy-to-dsh--');
  assert.equal(mod.mangleCwd('D:\\java'), '--D-java--');
  /* 空格编码成 ~0020（真实目录 --D-AI~0020City-- 就是这样） */
  assert.equal(mod.mangleCwd('D:\\AI City'), '--D-AI~0020City--');
  assert.equal(mod.mangleCwd(''), '--unknown--');
  assert.equal(mod.mangleCwd(null), '--unknown--');
});

test('mangleCwd：正斜杠与反斜杠得到同一个目录名', () => {
  assert.equal(mod.mangleCwd('E:/workbuddy-to-dsh'), mod.mangleCwd('E:\\workbuddy-to-dsh'));
});

/* ── 项目目录名反解 ── */

test('cwdFromProjectDir：目录不存在时返回空（不可靠反解宁可不用）', () => {
  /*
   * 目录名把 `\` 和原本的 `-` 都压成了 `-`，信息已经丢了：
   *   e-Qoder-to-dsh          → E:\Qoder\to\dsh   （真实是 E:\Qoder-to-dsh）
   *   e-macOS-Web-Desktop     → E:\macOS\Web\Desktop
   * 24 个项目目录名反解后指向不存在的路径。所以只信"目录真的存在"。
   */
  assert.equal(mod.cwdFromProjectDir('e-Qoder-to-dsh', () => false), '');
});

test('cwdFromProjectDir：目录真实存在时才采信', () => {
  const paths = [];
  const got = mod.cwdFromProjectDir('c-Users-Ian-WorkBuddy-20260411181358', (p) => {
    paths.push(p);
    return true;
  });
  assert.equal(got, 'C:\\Users\\Ian\\WorkBuddy');
  assert.equal(paths[0], 'C:\\Users\\Ian\\WorkBuddy');
});

/* ── WorkBuddy 解析 ── */

test('readWorkBuddySession：标题读 aiTitle / customTitle（不是 title）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-read-'));
  try {
    const f = join(dir, 'sess.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'ai-title', aiTitle: 'AI 起的标题', sessionId: 's' }),
      JSON.stringify({ type: 'custom-title', customTitle: '用户改的标题', sessionId: 's' }),
      JSON.stringify({ type: 'message', role: 'user', timestamp: 1000, content: [{ type: 'input_text', text: '你好' }] }),
    ].join('\n'));

    const s = mod.readWorkBuddySession(f);
    /* custom-title 优先级更高（用户手动改的） */
    assert.equal(s.title, '用户改的标题');
    assert.equal(s.msgs.length, 1);
    assert.equal(s.msgs[0].kind, 'user');
    assert.equal(s.msgs[0].text, '你好');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorkBuddySession：reasoning 挂到最近的 assistant，不单独占一条消息', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-reason-'));
  try {
    const f = join(dir, 'sess.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'message', role: 'user', timestamp: 1000, content: [{ type: 'input_text', text: 'Q' }] }),
      JSON.stringify({ type: 'message', role: 'assistant', timestamp: 2000, content: [{ type: 'output_text', text: 'A' }] }),
      JSON.stringify({ type: 'reasoning', timestamp: 1500, content: [{ type: 'text', text: '先想一下' }] }),
    ].join('\n'));

    const s = mod.readWorkBuddySession(f);
    /* 2 条消息，不是 3 条 —— reasoning 不是独立消息 */
    assert.equal(s.msgs.length, 2);
    assert.equal(s.msgs[1].kind, 'assistant');
    assert.equal(s.msgs[1].reasoning, '先想一下');
    assert.equal(s.msgs[1].text, 'A');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('readWorkBuddySession：图片块变成 [图片] 占位', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-img-'));
  try {
    const f = join(dir, 'sess.jsonl');
    writeFileSync(f, JSON.stringify({
      type: 'message', role: 'user', timestamp: 1000,
      content: [{ type: 'image_blob_ref', mime: 'image/jpeg' }, { type: 'input_text', text: '这是什么' }],
    }));
    const s = mod.readWorkBuddySession(f);
    assert.match(s.msgs[0].text, /\[图片\]/);
    assert.match(s.msgs[0].text, /这是什么/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/* ── dsh 事件流 ── */

test('toDshEvents：seq 从 0 连续、turn/step 成对、首事件是 session', () => {
  const msgs = [
    { kind: 'user', text: '第一个问题', time: 1000 },
    { kind: 'assistant', text: '第一个回答', time: 2000 },
    { kind: 'tool_call', callId: 'c1', name: 'pwsh', args: '{}', time: 2500 },
    { kind: 'tool_result', callId: 'c1', text: '结果', time: 3000 },
    { kind: 'user', text: '第二个问题', time: 4000 },
    { kind: 'assistant', text: '第二个回答', time: 5000 },
  ];
  const events = mod.toDshEvents({ title: '测试会话', msgs }, 'sess-1', 1000);

  assert.equal(events[0].type, 'session');
  assert.equal(events[0].version, 4);
  assert.equal(events[0].id, 'sess-1');

  /* seq 从 0 连续 */
  for (let i = 1; i < events.length; i += 1) {
    assert.equal(events[i].seq, i - 1, `第 ${i} 个事件 seq 应为 ${i - 1}`);
  }

  const types = {};
  for (const e of events) types[e.type] = (types[e.type] || 0) + 1;
  assert.equal(types['turn/start'], types['turn/end'], 'turn 必须成对');
  assert.equal(types['step/start'], types['step/end'], 'step 必须成对');
  assert.equal(types['user/message'], 2);
  assert.equal(types['assistant/message'], 2);
  assert.equal(types['tool/call'], 1);
  assert.equal(types['tool/result'], 1);
  assert.equal(types['session/title'], 1);
});

test('toDshEvents：两条用户消息开两个 turn', () => {
  const msgs = [
    { kind: 'user', text: 'Q1', time: 1000 },
    { kind: 'assistant', text: 'A1', time: 2000 },
    { kind: 'user', text: 'Q2', time: 3000 },
    { kind: 'assistant', text: 'A2', time: 4000 },
  ];
  const events = mod.toDshEvents({ title: '', msgs }, 's', 1000);
  const starts = events.filter((e) => e.type === 'turn/start');
  assert.equal(starts.length, 2, '两条用户消息应开两个 turn');
  assert.deepEqual(starts.map((e) => e.data.turn), [1, 2]);
});

test('toDshEvents：assistant 的 reasoning 进 content 块', () => {
  const events = mod.toDshEvents({
    title: '',
    msgs: [{ kind: 'user', text: 'Q', time: 1000 }, { kind: 'assistant', text: 'A', reasoning: '思考', time: 2000 }],
  }, 's', 1000);
  const am = events.find((e) => e.type === 'assistant/message');
  const kinds = am.data.message.content.map((c) => c.type);
  assert.deepEqual(kinds, ['reasoning', 'text']);
});

/* ── 多帧 zstd（最关键的那个坑） ── */

test('writeZstdFrames + readZstdFrames：多帧往返', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-zstd-'));
  try {
    const f = join(dir, 'session.v4.jsonl.zstd');
    const events = [
      { type: 'session', version: 4, id: 's' },
      { type: 'user/message', seq: 0, data: { text: '一' } },
      { type: 'assistant/message', seq: 1, data: { text: '二' } },
    ];
    mod.writeZstdFrames(f, events);

    const back = mod.readZstdFrames(f);
    assert.equal(back.length, 3, '三个事件必须都能读回来');
    assert.deepEqual(back.map((e) => e.type), ['session', 'user/message', 'assistant/message']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('多帧：文件里确实有 N 个 zstd magic（不是压成单帧）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-frames-'));
  try {
    const f = join(dir, 'x.zstd');
    const events = Array.from({ length: 5 }, (_, i) => ({ type: 'e', seq: i }));
    mod.writeZstdFrames(f, events);

    const buf = readFileSync(f);
    let count = 0;
    for (let i = 0; i + 4 <= buf.length; i += 1) {
      if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) count += 1;
    }
    assert.equal(count, 5, '每个事件应独立成一帧 —— 压成单帧的话 dsh 只能读到第一条');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
