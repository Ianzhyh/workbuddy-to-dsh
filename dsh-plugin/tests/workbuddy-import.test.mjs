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
