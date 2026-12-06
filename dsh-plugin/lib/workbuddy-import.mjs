/**
 * WorkBuddy → dsh 对话导入（插件内置能力）
 *
 * ## 为什么要有这个
 *
 * WorkBuddy 的对话存在 `~/.workbuddy/projects/<项目>/<sessionId>.jsonl`，
 * dsh 存在 `~/.dsh/sessions/<cwd编码>/<sessionId>/session.v4.jsonl.zstd`。
 * 两边格式完全不同，官方也没有互通入口 —— 用户换工具时历史对话只能烂在原地。
 *
 * ## 两个格式的真实差异（都是实测出来的，不是猜的）
 *
 * WorkBuddy 每行一个对象，`type` 是：
 *   message             {role, content:[{type:"input_text"|"output_text"|"image_blob_ref",text}]}
 *   reasoning           {text}                      ← 独立行，要挂回最近的 assistant
 *   function_call       {callId, name, arguments}
 *   function_call_result{callId, output}
 *   ai-title            {aiTitle}                   ← 字段名是 aiTitle，不是 title
 *   custom-title        {customTitle}               ← 同上，且优先级更高
 *
 * dsh 的 `session.v4.jsonl.zstd` 是**多帧 zstd**：首帧 `{"type":"session","version":4,...}`，
 * 之后每个事件一帧，`seq` 从 0 连续递增。事件种类：
 *   permission/preset → sandbox/mode → approval/policy → model/selection
 *   → turn/start → step/start → user/message → assistant/message
 *   → tool/call → tool/result → step/end → turn/end → session/title
 *
 * ## 多帧这个坑
 *
 * 用一次性 `zstdCompressSync` 压整个 jsonl 的话，dsh 只能读到第一帧 ——
 * 解出来只有 0.2 KB / 1 行（我排查了很久）。必须**每个事件压一帧**。
 * 反过来读的时候也要逐帧解，`zstdDecompressSync` 只解第一帧。
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, writeSync, closeSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

export const WB_PROJECTS = join(homedir(), '.workbuddy', 'projects');
export const WB_DB = join(homedir(), '.workbuddy', 'workbuddy.db');
export const DSH_SESSIONS = join(homedir(), '.dsh', 'sessions');

/* ────────────────────────── cwd 编码 ────────────────────────── */

/**
 * dsh 的 cwd 目录名编码。
 *
 * 实测真实目录名归纳出的规则：
 *   E:\workbuddy-to-dsh  → --E-workbuddy-to-dsh--
 *   D:\java              → --D-java--
 *   D:\AI City           → --D-AI~0020City--   （空格 → ~0020）
 *
 * 盘符冒号变 `-`、反斜杠变 `-`、连续 `-` 合并、两端各补 `--`。
 *
 * @param {string} cwd
 * @returns {string}
 */
export function mangleCwd(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw) return '--unknown--';
  const encoded = raw
    .replace(/ /g, '~0020')
    .replace(/:/g, '-')
    .replace(/[\\/]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return `--${encoded}--`;
}

/* ────────────────────────── 读 WorkBuddy ────────────────────────── */

/** 从一个 WorkBuddy content[] 里抽纯文本。 */
export function textOf(content) {
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => {
      if (!c) return '';
      if (c.type === 'input_text' || c.type === 'output_text' || c.type === 'text') return String(c.text || '');
      if (c.type === 'image_blob_ref' || c.type === 'input_image') return '[图片]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * 从项目目录名反解 cwd —— **仅供参考，默认不启用**。
 *
 * 为什么不可靠：目录名把路径里的 `\` 和原本的 `-` **都压成了 `-`**，信息已经丢失。
 * 实测反例：
 *
 *   e-Qoder-to-dsh        → E:\Qoder\to\dsh     （真实是 E:\Qoder-to-dsh）
 *   e-Godot Game-logic's-world → E:\Godot Game\logic's\world（真实是 ...\logic's-world）
 *   e-macOS-Web-Desktop   → E:\macOS\Web\Desktop（真实是 E:\macOS-Web-Desktop）
 *
 * 24 个项目目录名反解后指向不存在的路径。所以**只在能验证目录真实存在时才用**，
 * 否则一律留空，让调用方退回 `--unknown--` 分组 —— 错的分组比没有分组更糟。
 *
 * @param {string} dirName
 * @param {(p: string) => boolean} exists 目录存在性判断（便于测试注入）
 * @returns {string} 反解成功且目录真实存在时返回路径，否则 ''
 */
export function cwdFromProjectDir(dirName, exists = existsSync) {
  const m = /^([a-zA-Z])-(.+?)(?:-\d{14})?$/.exec(String(dirName || ''));
  if (!m) return '';
  /* 逐个把 `-` 试成 `\` 不现实；先用"全换"的猜测，存在才采信 */
  const guess = `${m[1].toUpperCase()}:\\${m[2].replace(/-/g, '\\')}`;
  return exists(guess) ? guess : '';
}

/**
 * 读一个 WorkBuddy 会话文件 → `{title, cwd, msgs}`。
 *
 * msgs 是**有序**列表，每项 `kind` 为 user / assistant / tool_call / tool_result。
 * reasoning 不是独立消息：挂到最近一条 assistant 的 `.reasoning` 上。
 *
 * @param {string} file
 * @returns {{title: string, cwd: string, msgs: Array<object>}}
 */
export function readWorkBuddySession(file) {
  const raw = readFileSync(file, 'utf8');
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      rows.push(JSON.parse(line));
    } catch {
      /* 半写入行（客户端正在写），跳过 */
    }
  }

  let title = '';
  let cwd = '';
  const msgs = [];

  for (const r of rows) {
    switch (r.type) {
      case 'session-meta':
        if (!cwd && r.cwd) cwd = r.cwd;
        break;
      /* 字段名是 aiTitle / customTitle，不是 title（写成 r.title 会全是空） */
      case 'ai-title':
        if (r.aiTitle) title = r.aiTitle;
        break;
      case 'custom-title':
        if (r.customTitle) title = r.customTitle;
        break;
      case 'message': {
        const text = textOf(r.content);
        if (!text) break;
        msgs.push({
          kind: r.role === 'user' ? 'user' : 'assistant',
          text,
          time: Number(r.timestamp) || Date.now(),
        });
        break;
      }
      case 'reasoning': {
        const text = textOf(r.content) || String(r.text || '');
        if (!text) break;
        const last = [...msgs].reverse().find((m) => m.kind === 'assistant');
        if (last) last.reasoning = (last.reasoning || '') + text;
        break;
      }
      case 'function_call':
        msgs.push({
          kind: 'tool_call',
          callId: String(r.callId || r.id || `call_${msgs.length}`),
          name: String(r.name || 'tool'),
          args: typeof r.arguments === 'string' ? r.arguments : JSON.stringify(r.arguments ?? {}),
          time: Number(r.timestamp) || Date.now(),
        });
        break;
      case 'function_call_result': {
        const out = typeof r.output === 'string'
          ? r.output
          : textOf(r.content) || JSON.stringify(r.output ?? '');
        msgs.push({
          kind: 'tool_result',
          callId: String(r.callId || r.id || ''),
          text: out,
          time: Number(r.timestamp) || Date.now(),
        });
        break;
      }
      default:
        break; // credit-usage / file-history-snapshot / resend-fork-notice 不参与对话
    }
  }

  if (!cwd) cwd = cwdFromProjectDir(basename(dirname(file)));

  return { title, cwd, msgs };
}

/* ────────────────────────── 转 dsh 事件 ────────────────────────── */

/**
 * 有序消息 → dsh v4 事件流。
 *
 * 时序照抄真实会话：每条 user 消息开一个新 turn；assistant / tool 事件落在
 * 同一个 step 里；turn 与 step 必须成对（否则 dsh 载入时会认为日志残缺）。
 *
 * @param {{title: string, msgs: Array<object>}} sess
 * @param {string} sessionId
 * @param {number} createdAt
 * @returns {Array<object>}
 */
export function toDshEvents({ title, msgs }, sessionId, createdAt) {
  const events = [];
  let seq = 0;
  const push = (type, time, data, extra) => {
    events.push({ type, seq: seq++, time, data, ...(extra || {}) });
    return seq - 1;
  };

  events.push({
    type: 'session',
    version: 4,
    id: sessionId,
    createdAt,
    cwd: '',
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
  });
  push('permission/preset', createdAt, { preset: 'danger-full-access' });
  push('sandbox/mode', createdAt, { mode: 'danger-full-access' });
  push('approval/policy', createdAt, { policy: 'never' });
  push('model/selection', createdAt, { model: 'workbuddy-imported' });

  let turn = 0;
  let step = 0;
  let stepOpen = false;
  let turnOpen = false;
  let firstUserSeq = null;

  const closeStep = (t) => {
    if (stepOpen) {
      push('step/end', t, { turn, step });
      stepOpen = false;
    }
  };
  const closeTurn = (t) => {
    closeStep(t);
    if (turnOpen) {
      push('turn/end', t, { turn });
      turnOpen = false;
    }
  };
  const openTurn = (t) => {
    closeTurn(t);
    turn += 1;
    push('turn/start', t, { turn });
    turnOpen = true;
    step += 1;
    push('step/start', t, { turn, step });
    stepOpen = true;
  };
  const openStep = (t) => {
    if (!turnOpen) openTurn(t);
    if (!stepOpen) {
      step += 1;
      push('step/start', t, { turn, step });
      stepOpen = true;
    }
  };

  for (const m of msgs) {
    if (m.kind === 'user') {
      openTurn(m.time);
      if (firstUserSeq === null) firstUserSeq = seq;
      push(
        'user/message',
        m.time,
        {
          content: [{ type: 'text', text: m.text }],
          source: { kind: 'user', rpcId: `import-${sessionId}-${seq}`, clientTimeZone: 'Asia/Shanghai' },
          role: 'user',
          id: `import-${sessionId}-${seq}`,
        },
        { surfaceOp: 'append' },
      );
    } else if (m.kind === 'assistant') {
      openStep(m.time);
      const content = [];
      if (m.reasoning) content.push({ type: 'reasoning', text: m.reasoning });
      if (m.text) content.push({ type: 'text', text: m.text });
      if (!content.length) content.push({ type: 'text', text: '' });
      push(
        'assistant/message',
        m.time,
        { turn, step, message: { role: 'assistant', content } },
        { surfaceOp: 'append' },
      );
    } else if (m.kind === 'tool_call') {
      openStep(m.time);
      push('tool/call', m.time, { turn, step, callId: m.callId, name: m.name, arguments: m.args });
    } else if (m.kind === 'tool_result') {
      openStep(m.time);
      push('tool/result', m.time, {
        turn,
        step,
        message: {
          role: 'tool',
          source: { kind: 'tool', callId: m.callId },
          toolCallId: m.callId,
          content: [{ type: 'text', text: m.text }],
        },
      });
    }
  }
  closeTurn(Date.now());

  if (title) {
    push('session/title', createdAt, {
      title,
      messageSeqs: firstUserSeq !== null ? [firstUserSeq] : [],
      source: { kind: 'fallback' },
    });
  }

  return events;
}

/* ────────────────────────── 写 / 读 zstd ────────────────────────── */

/**
 * 写**多帧** zstd（每事件一帧）。
 *
 * 这是整个流程里最容易写错的一步：一次性压整个 jsonl，dsh 只能读到第一帧。
 *
 * @param {string} file
 * @param {Array<object>} events
 */
export function writeZstdFrames(file, events) {
  const fd = openSync(file, 'w');
  try {
    for (const e of events) {
      writeSync(fd, zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`, 'utf8')));
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * 读多帧 zstd → 每行一个对象的数组。
 *
 * `zstdDecompressSync` 只解第一帧，所以这里按 magic (0x28 0xB5 0x2F 0xFD)
 * 手动切帧、逐帧解压再拼接。
 *
 * @param {string} file
 * @returns {Array<object>}
 */
export function readZstdFrames(file) {
  const buf = readFileSync(file);
  const starts = [];
  for (let i = 0; i + 4 <= buf.length; i += 1) {
    if (buf[i] === 0x28 && buf[i + 1] === 0xb5 && buf[i + 2] === 0x2f && buf[i + 3] === 0xfd) {
      starts.push(i);
    }
  }
  const chunks = [];
  for (let k = 0; k < starts.length; k += 1) {
    const start = starts[k];
    const end = k + 1 < starts.length ? starts[k + 1] : buf.length;
    try {
      chunks.push(zstdDecompressSync(buf.subarray(start, end)));
    } catch {
      /* 数据里恰好出现 magic 字节：跳过这一"帧" */
    }
  }
  const out = [];
  for (const line of Buffer.concat(chunks).toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

/* ────────────────────────── 索引 / 盘点 ────────────────────────── */

/**
 * 读 workbuddy.db 的 sessions 表（只读）→ `Map<sessionId, {cwd, title}>`。
 *
 * 为什么要读 DB：`cwd` 在 jsonl 里**基本没有**（7.5 万行里只出现 1 次），
 * 109 个会话里 34 个 cwd 为空，而 DB 里 75 个有值且大多目录真实存在。
 *
 * Node < 22 没有 `node:sqlite`，此时静默退化为只用 jsonl 里的信息。
 *
 * @returns {Map<string, {cwd: string, title: string}>}
 */
export function readSessionIndex() {
  const idx = new Map();
  if (!existsSync(WB_DB)) return idx;
  let sqlite;
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite');
  } catch {
    return idx;
  }
  try {
    const db = new sqlite.DatabaseSync(WB_DB, { readOnly: true });
    for (const r of db.prepare('SELECT id, cwd, title, custom_title FROM sessions').all()) {
      idx.set(String(r.id), {
        cwd: r.cwd || '',
        title: r.custom_title || r.title || '',
      });
    }
    db.close();
  } catch {
    /* DB 锁 / 损坏：退化为 jsonl 提取 */
  }
  return idx;
}

/**
 * 盘点所有 WorkBuddy 会话（不写盘）。
 *
 * @param {object} [opts]
 * @param {number} [opts.minMsgs] 少于此消息数的会话不列
 * @returns {Array<{sessionId, project, title, cwd, msgs, events, targetFile, exists, size}>}
 */
export function listWorkBuddySessions({ minMsgs = 1 } = {}) {
  if (!existsSync(WB_PROJECTS)) return [];
  const index = readSessionIndex();
  const out = [];

  for (const p of readdirSync(WB_PROJECTS, { withFileTypes: true })) {
    if (!p.isDirectory()) continue;
    const dir = join(WB_PROJECTS, p.name);
    let files;
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    for (const f of files) {
      const sessionId = basename(f, '.jsonl');
      const src = join(dir, f);
      let sess;
      try {
        sess = readWorkBuddySession(src);
      } catch {
        continue;
      }
      if (!sess.msgs.length || sess.msgs.length < minMsgs) continue;

      const meta = index.get(sessionId);
      if (meta?.cwd && !sess.cwd) sess.cwd = meta.cwd;
      if (meta?.title && !sess.title) sess.title = meta.title;

      const targetFile = join(DSH_SESSIONS, mangleCwd(sess.cwd), `session-${sessionId}`, 'session.v4.jsonl.zstd');
      out.push({
        sessionId,
        project: p.name,
        title: sess.title,
        cwd: sess.cwd,
        msgs: sess.msgs.length,
        exists: existsSync(targetFile),
        size: (() => {
          try {
            return statSync(src).size;
          } catch {
            return 0;
          }
        })(),
        targetFile,
        src,
      });
    }
  }

  return out.sort((a, b) => b.msgs - a.msgs);
}

/** 路径归一化：比较 cwd 时统一斜杠与大小写（Windows 不区分大小写）。 */
function normPath(p) {
  return String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/g, '').toLowerCase();
}

/**
 * 导入会话。
 *
 * @param {object} opts
 * @param {string[]} [opts.sessionIds] 只导这些（空 = 全部可导的）
 * @param {string} [opts.cwd] 只导这个 cwd 下的。**按归一化路径比较** ——
 *   DB 里混用正反斜杠（45 个正斜杠 / 30 个反斜杠），直接 `===` 会比不上。
 * @param {boolean} [opts.force] 覆盖已存在的
 * @param {number} [opts.minMsgs]
 * @param {boolean} [opts.dryRun]
 * @returns {{scanned:number, imported:number, skipped:number, failed:number, msgs:number, items:Array<object>}}
 */
export function importSessions({ sessionIds, cwd, force = false, minMsgs = 1, dryRun = false } = {}) {
  const wanted = sessionIds && sessionIds.length ? new Set(sessionIds) : null;
  const wantCwd = cwd ? normPath(cwd) : '';
  const list = listWorkBuddySessions({ minMsgs }).filter((s) => {
    if (wanted && !wanted.has(s.sessionId)) return false;
    if (wantCwd && normPath(s.cwd) !== wantCwd) return false;
    return true;
  });

  const result = { scanned: list.length, imported: 0, skipped: 0, failed: 0, msgs: 0, items: [] };

  for (const s of list) {
    if (s.exists && !force) {
      result.skipped += 1;
      result.items.push({ ...s, status: 'skipped' });
      continue;
    }
    try {
      const sess = readWorkBuddySession(s.src);
      const createdAt = sess.msgs[0]?.time || Date.now();
      const events = toDshEvents(sess, s.sessionId, createdAt);
      if (!dryRun) {
        mkdirSync(dirname(s.targetFile), { recursive: true });
        writeZstdFrames(s.targetFile, events);
      }
      result.imported += 1;
      result.msgs += sess.msgs.length;
      result.items.push({ ...s, events: events.length, status: dryRun ? 'convertible' : 'imported' });
    } catch (error) {
      result.failed += 1;
      result.items.push({ ...s, status: 'failed', error: String(error?.message || error) });
    }
  }

  return result;
}

/* ────────────────────────── 备份 ────────────────────────── */

/**
 * 把已有 dsh 会话索引导出成 JSON（导入前留个底，方便回滚）。
 *
 * @param {string} outFile
 * @returns {number} 备份的会话数
 */
export function backupSessionIndex(outFile) {
  const rows = [];
  if (existsSync(DSH_SESSIONS)) {
    for (const proj of readdirSync(DSH_SESSIONS, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue;
      const pdir = join(DSH_SESSIONS, proj.name);
      let sessions;
      try {
        sessions = readdirSync(pdir, { withFileTypes: true }).filter((d) => d.isDirectory());
      } catch {
        continue;
      }
      for (const s of sessions) {
        rows.push({ project: proj.name, session: s.name, path: join(pdir, s.name) });
      }
    }
  }
  writeFileSync(outFile, JSON.stringify({ at: Date.now(), count: rows.length, rows }, null, 2), 'utf8');
  return rows.length;
}
