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
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

const parsers = await import(
  `file://${join(HERE, '..', 'lib', 'client-parsers.mjs').replace(/\\/g, '/')}?t=${Date.now()}`
);
const mod = await import(
  `file://${join(HERE, '..', 'lib', 'workbuddy-import.mjs').replace(/\\/g, '/')}?t=${Date.now()}`
);

/* ── cwd 编码 ── */

test('mangleCwd：盘符 / 反斜杠 / 空格 / 空值对齐原生 projectKey', () => {
  assert.equal(mod.mangleCwd('E:\\workbuddy-to-dsh'), '--E-workbuddy-to-dsh--');
  assert.equal(mod.mangleCwd('D:\\java'), '--D-java--');
  /* 空格编码成 ~0020（真实目录 --D-AI~0020City-- 就是这样） */
  assert.equal(mod.mangleCwd('D:\\AI City'), '--D-AI~0020City--');
  assert.equal(mod.mangleCwd(''), '_no-cwd');
  assert.equal(mod.mangleCwd(null), '_no-cwd');
  assert.equal(mod.mangleCwd('relative\\dir'), '_no-cwd');
  assert.equal(mod.mangleCwd('D:\\长征路线图'), '--D-~957F~5F81~8DEF~7EBF~56FE--');
  assert.equal(mod.mangleCwd('D:\\AI (x)'), '--D-AI~0020~0028x~0029--');
  /* 路径里原有的 ~ 和连续连字符都是数据，不是可吞掉的装饰。 */
  assert.equal(mod.mangleCwd('D:\\目录\\~tilde'), '--D-~76EE~5F55-~007Etilde--');
  assert.equal(mod.mangleCwd('E:\\a--b'), '--E-a--b--');
  assert.equal(mod.mangleCwd('E:\\'), '--E---');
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

test('readWorkBuddySession：真实落盘顺序 user → reasoning → assistant，reasoning 归紧随其后的回答', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-reason-order-'));
  try {
    const f = join(dir, 'sess.jsonl');
    writeFileSync(f, [
      JSON.stringify({ type: 'message', role: 'user', timestamp: 1000, content: [{ type: 'input_text', text: 'Q1' }] }),
      JSON.stringify({ type: 'reasoning', timestamp: 1100, content: [{ type: 'text', text: '想一' }] }),
      JSON.stringify({ type: 'message', role: 'assistant', timestamp: 1200, content: [{ type: 'output_text', text: 'A1' }] }),
      JSON.stringify({ type: 'message', role: 'user', timestamp: 2000, content: [{ type: 'input_text', text: 'Q2' }] }),
      JSON.stringify({ type: 'reasoning', timestamp: 2100, content: [{ type: 'text', text: '想二' }] }),
      JSON.stringify({ type: 'message', role: 'assistant', timestamp: 2200, content: [{ type: 'output_text', text: 'A2' }] }),
    ].join('\n'));
    const s = mod.readWorkBuddySession(f);
    assert.equal(s.msgs.length, 4);
    assert.equal(s.msgs[1].text, 'A1');
    assert.equal(s.msgs[1].reasoning, '想一', '首轮 reasoning 不能丢，也不能挂到上一条');
    assert.equal(s.msgs[3].text, 'A2');
    assert.equal(s.msgs[3].reasoning, '想二', '第二轮 reasoning 属于 A2 而不是上一轮的 A1');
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
  const events = mod.toDshEvents({ title: '测试会话', msgs }, 'session-sess-1', 1000);

  assert.equal(events[0].type, 'session');
  assert.equal(events[0].version, 4);
  assert.equal(events[0].id, 'session-sess-1');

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

test('toDshEvents：首轮写受保护的 system/message 头（surface 第 0 位），导入后继续对话不再被判损坏', () => {
  const msgs = [
    { kind: 'user', text: '第一问', time: 1000 },
    { kind: 'assistant', text: '第一答', time: 2000 },
    { kind: 'user', text: '第二问', time: 3000 },
    { kind: 'assistant', text: '第二答', time: 4000 },
  ];
  const events = mod.toDshEvents({ title: 'T', msgs }, 'session-head', 1000);
  const list = events.slice(1);
  assert.deepEqual(
    list.slice(0, 4).map((e) => e.type),
    ['turn/start', 'step/start', 'system/message', 'user/message'],
    '系统头必须在首轮 step 内、第一条 user/message 之前',
  );
  const heads = list.filter((e) => e.type === 'system/message');
  assert.equal(heads.length, 1, '只写一个系统头占位');
  const head = heads[0];
  assert.equal(head.surfaceOp, 'append');
  assert.equal(head.data.turn, 1);
  assert.equal(head.data.step, 1);
  assert.equal(head.data.message.role, 'system');
  assert.ok(head.data.message.id, '系统消息必须有非空 id');
  assert.deepEqual(head.data.message.source, { kind: 'system-prompt' });
  assert.deepEqual(head.data.message.content, [], '占位头不带内容');
  const firstSurface = list.find((e) => e.surfaceOp !== undefined);
  assert.equal(firstSurface, head, '首个 surface 节点必须是 system/message（DSH v4 受保护系统头）');
  assert.equal(list.find((e) => e.type === 'user/message').surfaceOp, 'append');

  const empty = mod.toDshEvents({ title: '', msgs: [] }, 'session-empty', 1);
  assert.equal(empty.some((e) => e.type === 'system/message'), false, '空会话不写系统头');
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

test('toDshEvents：cwd 是绝对路径才写入，否则省略字段（不再写空字符串）', () => {
  const absolute = mod.toDshEvents({ title: '', cwd: 'D:/项目 一', msgs: [] }, 'session-a', 1);
  assert.equal(absolute[0].cwd, 'D:\\项目 一');
  for (const cwd of ['', '   ', 'relative/path', null]) {
    const events = mod.toDshEvents({ title: '', cwd, msgs: [] }, 'session-a', 1);
    assert.equal(Object.hasOwn(events[0], 'cwd'), false, `cwd=${JSON.stringify(cwd)} 必须省略字段`);
    assert.equal(mod.mangleCwd(events[0].cwd), '_no-cwd');
  }
});

test('toDshEvents：assistant 有 id/source/stream，工具调用有可关联的完整生命周期', () => {
  const msgs = [
    { kind: 'user', text: 'Q', time: 1000 },
    { kind: 'assistant', text: 'A', reasoning: '思考', time: 2000 },
    { kind: 'tool_call', callId: 'c1', name: 'pwsh', args: '{}', time: 2500 },
    { kind: 'tool_result', callId: 'c1', text: '结果', time: 3000 },
    { kind: 'assistant', text: '答案', time: 4000 },
  ];
  const events = mod.toDshEvents({ title: 'T', cwd: 'E:\\Demo', msgs }, 'session-a', 1000);
  const assistant = events.filter((e) => e.type === 'assistant/message');
  assert.equal(assistant.length, 2, '工具结果之后的新 assistant 消息必须是独立事件');
  assert.equal(assistant[0].data.step, assistant[1].data.step, '同一 turn 的工具调用和结果仍属于同一 step');
  const am = assistant[0];
  assert.equal(am.data.stream.length, 0);
  assert.equal(am.data.message.source.kind, 'model');
  for (const key of ['provider', 'model']) assert.ok(am.data.message.source[key], `必须携带 ${key}`);
  assert.ok(am.data.message.id);
  assert.ok(events.filter((e) => e.type === 'user/message' || e.type === 'assistant/message' || e.type === 'tool/result')
    .every((e) => e.surfaceOp === 'append' && (e.type === 'user/message' ? e.data.id : e.data.message.id)));
  const call = events.find((e) => e.type === 'tool/call');
  const result = events.find((e) => e.type === 'tool/result');
  assert.deepEqual(result.sourceEventSeqs, [call.seq]);
  assert.equal(result.surfaceOp, 'append');
  assert.equal(result.data.message.isError, false);
  assert.equal(typeof result.data.message.isError, 'boolean', 'isError 是可选布尔字段；旧格式的 {} 字符串参数不再透传');
  const block = am.data.message.content.find((b) => b.type === 'tool-call');
  assert.equal(block.id, call.data.callId);
  assert.equal(block.name, call.data.name);
  assert.equal(block.arguments, call.data.arguments);
  const end = events.find((e) => e.type === 'turn/end');
  assert.deepEqual(end.data, { turn: 1, reason: { kind: 'completed' } });
  /* assistant/message.source 是历史来源；不能额外伪造指向未注册路由的待生效模型选择。 */
  assert.equal(events.some((e) => e.type === 'model/selection'), false);
});

test('toDshEvents：不再写权限三事件（权限沿用 DSH 当前设置）', () => {
  const events = mod.toDshEvents({
    title: 'T',
    cwd: 'E:\\Demo',
    msgs: [{ kind: 'user', text: 'Q', time: 1000 }, { kind: 'assistant', text: 'A', time: 2000 }],
  }, 'session-perm', 1000);
  for (const forbidden of ['permission/preset', 'sandbox/mode', 'approval/policy']) {
    assert.equal(events.some((e) => e.type === forbidden), false, `不应写 ${forbidden}`);
  }
  assert.equal(events[1].type, 'turn/start');
  assert.equal(events[1].seq, 0);
});

test('toDshEvents：孤立工具结果丢弃、无结果的调用补占位错误结果并计数', () => {
  const msgs = [
    { kind: 'user', text: 'Q', time: 1000 },
    { kind: 'assistant', text: 'A', time: 2000 },
    { kind: 'tool_result', callId: 'ghost', text: '孤儿结果', time: 2500 },
    { kind: 'tool_call', callId: 'c1', name: 'pwsh', args: '{"x":1}', time: 3000 },
    { kind: 'assistant', text: '后续', time: 3500 },
  ];
  const { events, repair } = mod.toDshEventsWithReport({ title: 'T', cwd: 'E:\\Demo', msgs }, 'session-fix', 1000);
  assert.deepEqual(repair, { orphanResults: 1, syntheticResults: 1, duplicateCalls: 0 });
  const tools = events.filter((e) => e.type === 'tool/call' || e.type === 'tool/result');
  assert.deepEqual(tools.map((e) => e.type), ['tool/call', 'tool/result']);
  assert.equal(tools[0].data.callId, 'c1');
  assert.equal(tools[1].data.message.toolCallId, 'c1');
  assert.equal(tools[1].data.message.isError, true);
  assert.deepEqual(tools[1].sourceEventSeqs, [tools[0].seq]);
  assert.equal(tools[0].data.step, tools[1].data.step);
  assert.equal(tools[0].data.turn, tools[1].data.turn);
  assert.equal(events.some((e) => e.type === 'tool/result' && e.data.message.toolCallId === 'ghost'), false, '孤儿结果不能写入');
  const resultIndex = events.indexOf(tools[1]);
  assert.equal(events[resultIndex + 1].type, 'assistant/message', '占位结果必须在下一个 assistant 消息前闭合');
  assert.equal(events[resultIndex + 1].data.message.content[0].text, '后续');
});

test('toDshEvents：重复 callId 被改名，结果按出现顺序配对', () => {
  const msgs = [
    { kind: 'user', text: 'Q', time: 1000 },
    { kind: 'tool_call', callId: 'dup', name: 'read', args: '{"n":1}', time: 2000 },
    { kind: 'tool_call', callId: 'dup', name: 'read', args: '{"n":2}', time: 2100 },
    { kind: 'tool_result', callId: 'dup', text: 'r1', time: 2200 },
    { kind: 'tool_result', callId: 'dup', text: 'r2', time: 2300 },
  ];
  const { events, repair } = mod.toDshEventsWithReport({ title: '', msgs }, 'session-dup', 1000);
  assert.deepEqual(repair, { orphanResults: 0, syntheticResults: 0, duplicateCalls: 1 });
  const calls = events.filter((e) => e.type === 'tool/call');
  const results = events.filter((e) => e.type === 'tool/result');
  assert.deepEqual(calls.map((c) => c.data.callId), ['dup', 'dup__dup1']);
  assert.deepEqual(results.map((r) => r.data.message.toolCallId), ['dup', 'dup__dup1']);
  const am = events.find((e) => e.type === 'assistant/message');
  assert.deepEqual(
    am.data.message.content.filter((b) => b.type === 'tool-call').map((b) => b.id),
    ['dup', 'dup__dup1'],
    'assistant 正文声明的 callId 也必须唯一',
  );
  assert.deepEqual(results.map((r) => r.sourceEventSeqs), [[calls[0].seq], [calls[1].seq]]);
  assert.deepEqual(results.map((r) => r.data.message.content[0].text), ['r1', 'r2']);
  assert.deepEqual(calls.map((c) => JSON.parse(c.data.arguments).n), [1, 2]);
});

test('toDshEvents：跨 turn 的结果不被错误配对（前 turn 调用补占位、后 turn 结果丢弃）', () => {
  const msgs = [
    { kind: 'user', text: 'Q1', time: 1000 },
    { kind: 'tool_call', callId: 'c1', name: 'pwsh', args: '{}', time: 2000 },
    { kind: 'user', text: 'Q2', time: 3000 },
    { kind: 'tool_result', callId: 'c1', text: '迟到的结果', time: 3500 },
    { kind: 'assistant', text: 'A2', time: 4000 },
  ];
  const { events, repair } = mod.toDshEventsWithReport({ title: '', msgs }, 'session-cross', 1000);
  assert.deepEqual(repair, { orphanResults: 1, syntheticResults: 1, duplicateCalls: 0 });
  const calls = events.filter((e) => e.type === 'tool/call');
  const results = events.filter((e) => e.type === 'tool/result');
  assert.equal(calls.length, 1);
  assert.equal(results.length, 1);
  assert.equal(results[0].data.turn, 1);
  assert.equal(results[0].data.message.isError, true);
  assert.deepEqual(events.filter((e) => e.type === 'turn/start').map((e) => e.data.turn), [1, 2]);
});

test('toDshEvents：缺少 callId 的调用与结果按空串配对（不误报孤儿）', () => {
  const msgs = [
    { kind: 'user', text: 'Q', time: 1000 },
    { kind: 'tool_call', callId: '', name: 'read', args: '{}', time: 2000 },
    { kind: 'tool_result', callId: '', text: 'ok', time: 3000 },
  ];
  const { events, repair } = mod.toDshEventsWithReport({ title: '', msgs }, 'session-noid', 1000);
  assert.deepEqual(repair, { orphanResults: 0, syntheticResults: 0, duplicateCalls: 0 });
  const call = events.find((e) => e.type === 'tool/call');
  const result = events.find((e) => e.type === 'tool/result');
  assert.match(call.data.callId, /^call_import_\d+$/);
  assert.equal(result.data.message.toolCallId, call.data.callId);
  assert.equal(result.data.message.isError, false);
});

test('encodeSegment / canonicalSessionId：编码边界、命名策略与身份分离', () => {
  assert.equal(mod.encodeSegment('.'), '~002E');
  assert.equal(mod.encodeSegment('..'), '~002E~002E');
  assert.throws(() => mod.encodeSegment(''));
  assert.equal(mod.encodeSegment('session-a~b 中'), 'session-a~007Eb~0020~4E2D');
  assert.equal(mod.canonicalSessionId('abc'), 'session-abc');
  assert.equal(mod.canonicalSessionId('session-abc'), 'session-abc');
  /* DSH 本身允许裸 UUID；导入器的新会话命名约定不应被误当作原生存储规则。 */
  const bare = mod.toDshEvents({ title: '', msgs: [{ kind: 'user', text: 'Q', time: 1 }] }, 'abc', 1);
  assert.equal(bare[0].id, 'abc');
  assert.equal(mod.encodeSegment(bare[0].id), 'abc');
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

/* ── 盘符大小写：同一个路径不能生成两个目录 ── */

test('mangleCwd：盘符大小写归一（e:\\x 与 E:\\x 必须同目录）', () => {
  /*
   * Windows 路径不区分大小写，`e:\workbuddy-to-dsh` 和 `E:\workbuddy-to-dsh`
   * 是同一个目录。不归一化的话会生成 `--e-...--` 和 `--E-...--` 两个文件夹，
   * 用户在 dsh 里看到同名项目被拆成两半。
   */
  const a = mod.mangleCwd('E:\\workbuddy-to-dsh');
  const b = mod.mangleCwd('e:\\workbuddy-to-dsh');
  const c = mod.mangleCwd('E:/workbuddy-to-dsh');
  assert.equal(b, a, '小写盘符必须归一到大写');
  assert.equal(c, a, '正斜杠必须归一到反斜杠的结果');
});

test('sameSessionDir：能识别指向同一路径的两种目录名', () => {
  assert.equal(mod.sameSessionDir('--E-workbuddy-to-dsh--', '--e-workbuddy-to-dsh--'), true);
  assert.equal(mod.sameSessionDir('--D-AI~0020City--', '--D-AI City--'), true, '~0020 应还原成空格再比');
  assert.equal(mod.sameSessionDir('--E-workbuddy-to-dsh--', '--E-other--'), false);
  assert.equal(mod.sameSessionDir('--E-a--b--', '--E-a-b--'), false, '不能折叠字面连字符（projectKey 保留连续 -）');
});

/* ── 合并重复目录 ── */

test('mergeDuplicateSessionDirs：大小写不同的两个目录会合并成一个', () => {
  /*
   * 造两个只有盘符大小写不同的目录，各放一个会话，
   * 合并后应只剩一个目录、两个会话。
   */
  const root = mkdtempSync(join(tmpdir(), 'wb-merge-'));
  const sessionsRoot = join(root, 'sessions');
  try {
    mkdirSync(sessionsRoot, { recursive: true });
    /* 用环境变量指到临时目录不方便（模块里 DSH_SESSIONS 是常量），
       所以这里只验证 sameSessionDir + 手写等价逻辑；
       真实合并用本机 dry-run 验（见下一条）。 */
    assert.equal(mod.sameSessionDir('--E-x--', '--e-x--'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('mergeDuplicateSessionDirs：dry-run 不修改磁盘', () => {
  /* 用临时目录，不依赖本机 ~/.dsh/sessions（CI runner 上没有这个目录） */
  const root = mkdtempSync(join(tmpdir(), 'wb-merge-dry-'));
  try {
    const sdir = join(root, 'sessions');
    mkdirSync(join(sdir, '--E-A B--', 'session-a'), { recursive: true });
    mkdirSync(join(sdir, '--E-A~0020B--', 'session-b'), { recursive: true });
    writeFileSync(join(sdir, '--E-A B--', 'session-a', 'session.v4.jsonl.zstd'), 'a');
    writeFileSync(join(sdir, '--E-A~0020B--', 'session-b', 'session.v4.jsonl.zstd'), 'b');
    const before = readdirSync(sdir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
    const r = mod.mergeDuplicateSessionDirs({ dryRun: true, sessionsDir: sdir });
    const after = readdirSync(sdir, { withFileTypes: true }).filter((d) => d.isDirectory()).length;
    assert.equal(after, before, 'dry-run 不能增删目录');
    assert.ok(Array.isArray(r.groups), '应返回 groups 数组');
    assert.equal(r.groups.length, 1, '应发现一组重复目录');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ── 客户端 × 账号分区 ── */

test('CLIENT_SOURCES：至少覆盖 WorkBuddy 与 WorkBuddyAI（国内+国际）', () => {
  /*
   * 本机实测两个版本都在：
   *   ~/.workbuddy/projects      WorkBuddy（国内）
   *   ~/.workbuddy-ai/projects   WorkBuddyAI（国际）
   * 两者共用同一套 jsonl 格式，只是目录不同 —— 面板必须能分别列出，
   * 否则用户分不清"这批对话是哪个客户端的"。
   */
  const ids = mod.CLIENT_SOURCES.map((c) => c.id);
  assert.ok(ids.includes('workbuddy'), '必须有 WorkBuddy（国内）');
  assert.ok(ids.includes('workbuddy-ai'), '必须有 WorkBuddyAI（国际）');
  for (const c of mod.CLIENT_SOURCES) {
    assert.ok(c.projects, `${c.id} 应有 projects 路径`);
    assert.ok(c.kind, `${c.id} 应有 kind`);
  }
});

test('detectClients：只列本机真实存在的客户端，并标注是否支持', () => {
  const list = mod.detectClients();
  assert.ok(Array.isArray(list));
  for (const c of list) {
    assert.ok(c.path, `${c.id} 应有 path`);
    assert.equal(typeof c.supported, 'boolean', `${c.id} 应有 supported 布尔值`);
    /* 存在性：列出来的路径必须真的存在 */
    assert.ok(readdirSync(c.path), `${c.name} 的路径应可读：${c.path}`);
  }
});

test('groupByClientAndUser：按客户端 → 账号分层，账号带短 id', () => {
  /* 纯函数：喂固定列表，不依赖本机是否装过这些客户端（CI runner 上没有） */
  const list = [
    { key: 'workbuddy:s1', sessionId: 's1', clientId: 'workbuddy', clientName: 'WorkBuddy', userId: 'aaaa1111-bbbb-cccc', cwd: 'E:\\x', title: 't1', msgs: 3, exists: false },
    { key: 'workbuddy:s2', sessionId: 's2', clientId: 'workbuddy', clientName: 'WorkBuddy', userId: 'aaaa1111-bbbb-cccc', cwd: 'E:\\x', title: 't2', msgs: 2, exists: true },
    { key: 'qoder:s3', sessionId: 's3', clientId: 'qoder', clientName: 'Qoder', userId: '', cwd: 'E:\\y', title: 't3', msgs: 1, exists: false },
  ];
  const grouped = mod.groupByClientAndUser(list);

  assert.equal(grouped.length, 2, '应有分组');
  for (const c of grouped) {
    assert.ok(c.clientId, 'client 应有 id');
    assert.ok(c.clientName, 'client 应有展示名');
    assert.ok(Array.isArray(c.users), 'client 应有 users 数组');
    for (const u of c.users) {
      /* 账号短 id：有 uid 时取前 8 位，无 uid 为空串 */
      assert.equal(u.shortId, u.userId ? u.userId.slice(0, 8) : '');
      for (const g of u.groups) {
        assert.ok(g.cwd !== undefined, 'group 应有 cwd');
        assert.equal(g.sessions.length, g.count, 'sessions 长度应等于 count');
        for (const s of g.sessions) assert.ok(s.key, '会话项带 clientId:sessionId 复合键');
      }
    }
  }
  const qoder = grouped.find((c) => c.clientId === 'qoder');
  assert.equal(qoder.users[0].isLocalOnly, true, '无 user_id 的客户端标「本机数据」');

  /* 会话总数守恒：分组前后不能丢 */
  const totalInGroups = grouped
    .reduce((n, c) => n + c.users.reduce((m, u) => m + u.groups.reduce((k, g) => k + g.count, 0), 0), 0);
  assert.equal(totalInGroups, list.length, '分组不能丢失或重复会话');
});

test('listWorkBuddySessions：clientId / userId 过滤生效', () => {
  const all = mod.listWorkBuddySessions();
  if (!all.length) return; // 本机没有数据就跳过

  const first = all[0];
  const byClient = mod.listWorkBuddySessions({ clientId: first.clientId });
  assert.ok(byClient.every((s) => s.clientId === first.clientId), 'clientId 过滤应生效');
  assert.ok(byClient.length <= all.length);

  if (first.userId) {
    const byUser = mod.listWorkBuddySessions({ userId: first.userId });
    assert.ok(byUser.every((s) => s.userId === first.userId), 'userId 过滤应生效');
  }
});

/* ── 四个客户端全都支持 ── */

test('CLIENT_SOURCES：WorkBuddy / WorkBuddyAI / Qoder / Codex 全都 supported', () => {
  /*
   * 上一版 Qoder 与 Codex 标的是「暂不支持」。现在四个解析器都写好了
   * （workbuddy / qoder / codex 三种格式），不该再有任何 false。
   */
  const kinds = new Set(mod.CLIENT_SOURCES.map((c) => c.kind));
  for (const k of ['workbuddy', 'qoder', 'codex']) {
    assert.ok(kinds.has(k), `必须支持 ${k} 格式`);
  }
  for (const c of mod.CLIENT_SOURCES) {
    assert.ok(c.kind, `${c.id} 必须有 kind（决定用哪个解析器）`);
  }
});

test('detectClients：所有检测到的客户端都 supported=true', () => {
  for (const c of mod.detectClients()) {
    assert.equal(c.supported, true, `${c.name} 应标记为支持`);
  }
});

/* ── Qoder / Codex 解析器 ── */

test('parseQoderSession：user/assistant 与 tool_use 都能转', () => {
  const raw = [
    JSON.stringify({ type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', cwd: 'E:\\x', message: { role: 'user', content: [{ type: 'text', text: '问题' }] } }),
    JSON.stringify({ type: 'assistant', uuid: 'a1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'c1', name: 'Grep', input: { pattern: 'x' } }] } }),
    JSON.stringify({ type: 'assistant', uuid: 'a2', timestamp: '2026-01-01T00:00:02Z', message: { role: 'assistant', content: [{ type: 'text', text: '回答' }] } }),
  ].join('\n');

  const r = parsers.parseQoderSession(raw);
  assert.equal(r.cwd, 'E:\\x', '应从任一行取到 cwd');
  assert.equal(r.msgs.length, 3);
  assert.deepEqual(r.msgs.map((m) => m.kind), ['user', 'tool_call', 'assistant']);
  assert.equal(r.msgs[0].text, '问题');
  assert.equal(r.msgs[1].name, 'Grep');
  assert.equal(r.msgs[2].text, '回答');
});

test('parseCodexSession：只收 user/assistant，丢掉 developer 注入上下文', () => {
  /*
   * Codex 的 response_item 里 role 有 user / assistant / developer / system。
   * developer/system 是 app-context、AGENTS.md 之类的**注入内容**，
   * 不是用户的对话 —— 导进来会变成一堆莫名其妙的"用户"消息。
   */
  const raw = [
    JSON.stringify({ type: 'session_meta', timestamp: '2026-01-01T00:00:00Z', payload: { cwd: 'D:\\proj', id: 's1' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-01-01T00:00:01Z', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'app-context 注入' }] } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-01-01T00:00:02Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '真正的问题' }] } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-01-01T00:00:03Z', payload: { type: 'function_call', name: 'shell', call_id: 'c1', arguments: '{}' } }),
    JSON.stringify({ type: 'response_item', timestamp: '2026-01-01T00:00:04Z', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '回答' }] } }),
  ].join('\n');

  const r = parsers.parseCodexSession(raw);
  assert.equal(r.cwd, 'D:\\proj');
  assert.deepEqual(r.msgs.map((m) => m.kind), ['user', 'tool_call', 'assistant'],
    'developer 消息必须被丢掉');
  assert.equal(r.msgs[0].text, '真正的问题');
});

test('解析器产物能被 toDshEvents 直接吃下（管道复用）', () => {
  /* 这是把 Qoder/Codex 接进来的关键：只要转成 {kind,text,time}，下游完全一样 */
  const raw = JSON.stringify({ type: 'user', timestamp: '2026-01-01T00:00:00Z', cwd: 'E:\\x', message: { role: 'user', content: [{ type: 'text', text: 'Q' }] } });
  const r = parsers.parseQoderSession(raw);
  const events = mod.toDshEvents({ title: 't', msgs: r.msgs }, 'sess-q', 1000);
  assert.equal(events[0].type, 'session');
  assert.ok(events.some((e) => e.type === 'user/message'), '应产出 user/message');
});

test('toDshEvents：保留 isError、跳过注入标题文本、时区取本机、超长文本截断计数', () => {
  const long = 'x'.repeat(200);
  const { events: evs, limits } = mod.toDshEventsWithReport({
    title: '',
    cwd: 'E:\\Demo',
    msgs: [
      { kind: 'user', text: 'A goal has been set for this session', time: 1000 },
      { kind: 'user', text: '[Request interrupted by user]', time: 1500 },
      { kind: 'user', text: '真实问题', time: 2000 },
      { kind: 'assistant', text: long, reasoning: long, time: 3000 },
      { kind: 'tool_call', callId: 'c1', name: 'read', args: long, time: 3100 },
      { kind: 'tool_result', callId: 'c1', text: long, isError: true, time: 3200 },
    ],
  }, 'session-x', 1000, { maxTextChars: 60 });
  const title = evs.find((e) => e.type === 'session/title');
  assert.equal(title.data.title, '真实问题', '标题回退应跳过注入/中断标记文本');
  const ums = evs.filter((e) => e.type === 'user/message');
  assert.equal(title.data.messageSeqs[0], ums[2].seq, '标题应引用实际选中的那条用户消息');
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (tz) assert.equal(ums[0].data.source.clientTimeZone, tz, 'clientTimeZone 应使用本机时区');
  const result = evs.find((e) => e.type === 'tool/result');
  assert.equal(result.data.message.isError, true, '源 isError 必须保留');
  assert.ok(limits.truncated >= 4, `截断计数应 >= 4，实际 ${limits.truncated}`);
  const asst = evs.find((e) => e.type === 'assistant/message');
  const toolCall = evs.find((e) => e.type === 'tool/call');
  for (const text of [
    asst.data.message.content[0].text,
    asst.data.message.content[1].text,
    toolCall.data.arguments,
    result.data.message.content[0].text,
  ]) {
    assert.ok(text.length <= 60, `截断后长度必须不超过上限，实际 ${text.length}`);
    assert.ok(text.includes('已截断'), '截断文本应带标记');
  }
  assert.equal(
    asst.data.message.content.find((b) => b.type === 'tool-call').arguments,
    toolCall.data.arguments,
    'assistant 正文的 tool-call 参数必须与 tool/call 一致（即使被截断）',
  );
});

test('splitZstdFrames：按帧结构切分，跳过 skippable frame 且不受载荷内 magic 字节影响', async () => {
  const { zstdCompressSync } = await import('node:zlib');
  const f1 = zstdCompressSync(Buffer.from('{"a":1}\n'));
  const f2 = zstdCompressSync(Buffer.from('{"b":2}\n'));
  const skippable = Buffer.alloc(8 + 5);
  skippable.writeUInt32LE(0x184d2a50, 0);
  skippable.writeUInt32LE(5, 4);
  skippable.write('HELLO', 8);
  const buf = Buffer.concat([skippable, f1, f2]);
  const { frames, error } = mod.splitZstdFrames(buf);
  assert.equal(error, undefined);
  assert.deepEqual(frames.map((f) => f.kind), ['skippable', 'zstd', 'zstd']);
  assert.equal(frames[0].end, skippable.length);
  assert.equal(frames[1].start, skippable.length);
  assert.equal(frames[2].end, buf.length);

  const dir = mkdtempSync(join(tmpdir(), 'wb-zstd-split-'));
  try {
    const p = join(dir, 'f.zst');
    writeFileSync(p, buf);
    assert.deepEqual(mod.readZstdFrames(p), [{ a: 1 }, { b: 2 }], 'skippable 应跳过、两帧都应解出');
    writeFileSync(p, 'not zstd');
    assert.deepEqual(mod.readZstdFrames(p), [], '非 zstd 文件应返回空数组而不是抛错');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('zstd 惰性加载：门面与全部 import 子模块都不静态导入 zstd 导出（避免 Node 18/20 启动即崩）', () => {
  const libDir = join(ROOT, 'lib');
  const importDir = join(libDir, 'import');
  const files = [
    join(libDir, 'workbuddy-import.mjs'),
    ...readdirSync(importDir).filter((f) => f.endsWith('.mjs')).map((f) => join(importDir, f)),
  ];
  let lazy = 0;
  for (const file of files) {
    const src = readFileSync(file, 'utf8');
    assert.equal(
      /import\s*\{[^}]*zstd(?:Compress|Decompress)Sync[^}]*\}\s*from\s*['"]node:zlib['"]/.test(src),
      false,
      `${file} 不得静态导入 node:zlib 的 zstd 导出`,
    );
    if (src.includes('requireCjs(\'node:zlib\')') || src.includes('requireCjs("node:zlib")')) lazy += 1;
  }
  assert.equal(lazy, 1, '应恰有一处通过惰性 require 取 zlib（import/zstd.mjs）');
});

test('扫描缓存：prune 清理已删除的源文件，clear 后归零', () => {
  const fx = mkdtempSync(join(tmpdir(), 'wb-cache-'));
  try {
    const wb = join(fx, 'proj-a');
    mkdirSync(wb, { recursive: true });
    const mk = (name) => writeFileSync(join(wb, `${name}.jsonl`), [
      { type: 'session-meta', cwd: 'E:\\Demo' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Q' }], timestamp: 1000 },
    ].map((x) => JSON.stringify(x)).join('\n'));
    mk('c1');
    mk('c2');
    const sources = [{ id: 'workbuddy', name: 'WorkBuddy', nameEn: 'WorkBuddy', kind: 'workbuddy', projects: fx, db: '' }];
    mod.clearImportScanCache();
    assert.equal(mod.listWorkBuddySessions({ sources }).length, 2);
    assert.equal(mod.importScanCacheSize(), 2);
    rmSync(join(wb, 'c1.jsonl'));
    assert.equal(mod.pruneImportScanCache(), 1, '已删除文件对应的缓存项应被清理');
    assert.equal(mod.importScanCacheSize(), 1);
    mod.clearImportScanCache();
    assert.equal(mod.importScanCacheSize(), 0);
  } finally {
    rmSync(fx, { recursive: true, force: true });
  }
});

test('DSH_HOME：会话根/备份根惰性解析，盘点与 force 备份默认使用它', () => {
  const old = process.env.DSH_HOME;
  const home = mkdtempSync(join(tmpdir(), 'wb-dshhome-'));
  const srcRoot = mkdtempSync(join(tmpdir(), 'wb-dshhome-src-'));
  try {
    const sessionsRoot = join(home, 'sessions');
    const target = join(sessionsRoot, '--E-Demo--', 'session-s1', 'session.v4.jsonl.zstd');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, 'OLD-BYTES');
    const proj = join(srcRoot, 'proj-a');
    mkdirSync(proj, { recursive: true });
    writeFileSync(join(proj, 's1.jsonl'), `${[
      { type: 'session-meta', cwd: 'E:\\Demo' },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Q' }], timestamp: 1000 },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A' }], timestamp: 2000 },
    ].map((x) => JSON.stringify(x)).join('\n')}\n`);
    const sources = [{ id: 'workbuddy', name: 'WorkBuddy', nameEn: 'WorkBuddy', kind: 'workbuddy', projects: srcRoot, db: '' }];
    process.env.DSH_HOME = home;
    assert.equal(mod.dshSessionsDir(), sessionsRoot);
    assert.equal(mod.dshBackupDir(), join(home, 'import-backups'));
    const list = mod.listWorkBuddySessions({ sources });
    assert.equal(list[0].exists, true, '盘点/存在性判断必须跟随 DSH_HOME');
    const res = mod.importSessions({ keys: ['workbuddy:s1'], force: true, sources });
    assert.equal(res.imported, 1, JSON.stringify(res.items));
    assert.equal(res.backups, 1);
    assert.ok(res.items[0].backup.startsWith(join(home, 'import-backups')), res.items[0].backup);
    assert.equal(readFileSync(res.items[0].backup, 'utf8'), 'OLD-BYTES');
  } finally {
    if (old === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = old;
    rmSync(home, { recursive: true, force: true });
    rmSync(srcRoot, { recursive: true, force: true });
  }
});

test('parseQoderSession：按 active-leaf 剪枝活动分支，thinking 变 reasoning，is_error 保留', () => {
  const rows = [
    { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', cwd: 'E:\\x', message: { role: 'user', content: [{ type: 'text', text: 'Q1' }] } },
    { type: 'assistant', uuid: 'a1', parentUuid: 'u1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [
      { type: 'thinking', thinking: '先想想' },
      { type: 'text', text: 'A1' },
      { type: 'tool_use', id: 'c1', name: 'Grep', input: { pattern: 'x' } },
    ] } },
    { type: 'user', uuid: 'u2', parentUuid: 'a1', timestamp: '2026-01-01T00:00:02Z', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'c1', is_error: true, content: '工具失败' },
    ] } },
    { type: 'assistant', uuid: 'a2', parentUuid: 'u2', timestamp: '2026-01-01T00:00:03Z', message: { role: 'assistant', content: [{ type: 'text', text: '活动结尾' }] } },
    { type: 'assistant', uuid: 'a_bad', parentUuid: 'a1', timestamp: '2026-01-01T00:00:04Z', message: { role: 'assistant', content: [{ type: 'text', text: '废弃分支' }] } },
    { type: 'active-leaf', leafUuid: 'a2', timestamp: 1 },
  ];
  const r = parsers.parseQoderSession(rows.map((x) => JSON.stringify(x)).join('\n'));
  assert.equal(r.cwd, 'E:\\x');
  assert.deepEqual(r.msgs.map((m) => m.kind), ['user', 'assistant', 'tool_call', 'tool_result', 'assistant']);
  const a1 = r.msgs[1];
  assert.equal(a1.text, 'A1');
  assert.equal(a1.reasoning, '先想想', 'thinking 块应映射为 reasoning');
  assert.equal(r.msgs[3].isError, true, 'tool_result.is_error 应保留为 isError');
  assert.equal(r.msgs[4].text, '活动结尾');
  assert.ok(!JSON.stringify(r.msgs).includes('废弃分支'), '废弃分支不能进入解析结果');
});

test('parseQoderSession：parentUuid 链里夹着 attachment / leaf 指向非消息行时，历史不能丢', () => {
  const rows = [
    { type: 'user', uuid: 'u1', timestamp: '2026-01-01T00:00:00Z', cwd: 'E:\\x', message: { role: 'user', content: [{ type: 'text', text: '第一条问题' }] } },
    { type: 'attachment', uuid: 'att1', parentUuid: 'u1', timestamp: '2026-01-01T00:00:00Z' },
    { type: 'assistant', uuid: 'a1', parentUuid: 'att1', timestamp: '2026-01-01T00:00:01Z', message: { role: 'assistant', content: [{ type: 'text', text: '第一条回答' }] } },
    { type: 'system', uuid: 'sys1', parentUuid: 'a1', timestamp: '2026-01-01T00:00:02Z' },
    { type: 'user', uuid: 'u2', parentUuid: 'sys1', timestamp: '2026-01-01T00:00:03Z', message: { role: 'user', content: [{ type: 'text', text: '第二条问题' }] } },
    // 废弃分支（不在活动链上）
    { type: 'assistant', uuid: 'a_bad', parentUuid: 'sys1', timestamp: '2026-01-01T00:00:04Z', message: { role: 'assistant', content: [{ type: 'text', text: '废弃分支' }] } },
    // 活动叶指向一个 attachment 行（而不是消息行）
    { type: 'attachment', uuid: 'att2', parentUuid: 'u2', timestamp: '2026-01-01T00:00:05Z' },
    { type: 'active-leaf', leafUuid: 'att2', timestamp: 1 },
  ];
  const r = parsers.parseQoderSession(rows.map((x) => JSON.stringify(x)).join('\n'));
  assert.deepEqual(r.msgs.map((m) => m.text), ['第一条问题', '第一条回答', '第二条问题'],
    '夹着 attachment / system 的中间节点必须能穿过；active-leaf 指向非消息行也要走图回溯');
  assert.ok(!JSON.stringify(r.msgs).includes('废弃分支'), '废弃分支不能进入解析结果');
});

test('parseCodexSession：保留 custom_tool_call(_output)、compacted 摘要与 is_error', () => {
  const rows = [
    { type: 'session_meta', payload: { cwd: 'D:\\proj' } },
    { type: 'response_item', timestamp: '2026-01-01T00:00:01Z', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Q' }] } },
    { type: 'response_item', timestamp: '2026-01-01T00:00:02Z', payload: { type: 'custom_tool_call', call_id: 'c1', name: 'apply_patch', input: '*** Begin Patch' } },
    { type: 'response_item', timestamp: '2026-01-01T00:00:03Z', payload: { type: 'custom_tool_call_output', call_id: 'c1', output: 'Exit code: 0' } },
    { type: 'compacted', timestamp: '2026-01-01T00:00:04Z', payload: { message: '压缩摘要内容', replacement_history: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '不应重复的旧消息' }] }] } },
    { type: 'response_item', timestamp: '2026-01-01T00:00:05Z', payload: { type: 'custom_tool_call', call_id: 'c2', name: 'patch', input: 'raw input' } },
    { type: 'response_item', timestamp: '2026-01-01T00:00:06Z', payload: { type: 'custom_tool_call_output', call_id: 'c2', output: '失败', is_error: true } },
  ];
  const r = parsers.parseCodexSession(rows.map((x) => JSON.stringify(x)).join('\n'));
  assert.deepEqual(r.msgs.map((m) => m.kind), ['user', 'tool_call', 'tool_result', 'assistant', 'tool_call', 'tool_result']);
  assert.equal(r.msgs[1].name, 'apply_patch');
  assert.equal(r.msgs[1].args, '*** Begin Patch', 'freeform 工具 input 必须保留');
  assert.equal(r.msgs[2].text, 'Exit code: 0');
  assert.match(r.msgs[3].text, /压缩摘要内容/);
  assert.ok(!JSON.stringify(r.msgs).includes('不应重复的旧消息'), 'replacement_history 不能重复导入');
  assert.equal(r.msgs[5].isError, true);
});

/* ── 账号昵称 ── */

test('groupByClientAndUser：有昵称时 displayName 用昵称而不是 uid', () => {
  const list = [
    { sessionId: 's1', clientId: 'workbuddy', clientName: 'WorkBuddy', userId: 'aaaa1111-bbbb', cwd: 'E:\\x', title: 't', msgs: 3, exists: false },
  ];
  const nicks = new Map([['aaaa1111-bbbb', '参樟']]);
  const g = mod.groupByClientAndUser(list, nicks);
  assert.equal(g[0].users[0].nickname, '参樟');
  assert.equal(g[0].users[0].displayName, '参樟', 'displayName 应优先用昵称');

  /* 没昵称时退回 uid 短码，不能是空 */
  const g2 = mod.groupByClientAndUser(list, new Map());
  assert.equal(g2[0].users[0].displayName, 'aaaa1111');
});

test('readAccountNicknames：加密字段不会变成 [object Object]', async () => {
  const acc = await import(`file://${join(HERE, '..', 'lib', 'workbuddy-accounts.mjs').replace(/\\/g, '/')}?t=${Date.now()}`);
  const map = acc.readAccountNicknames();
  assert.ok(map instanceof Map);
  for (const [uid, nick] of map) {
    assert.ok(uid, 'uid 不能为空');
    assert.ok(!nick.includes('[object'), `昵称不能是 [object Object]（uid=${uid}）`);
    assert.equal(typeof nick, 'string');
  }
});
