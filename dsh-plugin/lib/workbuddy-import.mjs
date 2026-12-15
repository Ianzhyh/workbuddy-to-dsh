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
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeSync, closeSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative } from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { parseCodexSession, parseQoderSession } from './client-parsers.mjs';

export const WB_PROJECTS = join(homedir(), '.workbuddy', 'projects');
export const WB_DB = join(homedir(), '.workbuddy', 'workbuddy.db');
export const DSH_SESSIONS = join(homedir(), '.dsh', 'sessions');
export const DSH_BACKUP_DIR = join(homedir(), '.dsh', 'import-backups');

/**
 * 本机所有「有对话数据」的客户端。
 *
 * 为什么不止 WorkBuddy：本机实测同时装着
 *   · WorkBuddy（国内）        ~/.workbuddy/projects      398MB / 87 会话
 *   · WorkBuddyAI（国际版）    ~/.workbuddy-ai/projects   278MB / 50 会话
 *   · Qoder                    ~/.qoder/projects          371MB / 418 会话
 *   · Codex                    ~/.codex/sessions          229MB / 39 会话
 *
 * **四种格式全都支持**（`kind` 决定用哪个解析器）：
 *   · workbuddy —— `{type:'message', role, content[]}`（国内与国际版共用）
 *   · qoder     —— `{type:'user'|'assistant', message:{content[]}}`
 *   · codex     —— `{type:'response_item', payload:{type:'message', …}}`
 *
 * `db` 是用于取 cwd/title 的 sqlite（只有 WorkBuddy 系有）。
 */
export const CLIENT_SOURCES = [
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    nameEn: 'WorkBuddy (CN)',
    kind: 'workbuddy',
    projects: join(homedir(), '.workbuddy', 'projects'),
    db: join(homedir(), '.workbuddy', 'workbuddy.db'),
  },
  {
    id: 'workbuddy-ai',
    name: 'WorkBuddyAI（国际版）',
    nameEn: 'WorkBuddy AI (Intl)',
    kind: 'workbuddy',
    projects: join(homedir(), '.workbuddy-ai', 'projects'),
    db: join(homedir(), '.workbuddy-ai', 'workbuddy.db'),
  },
  {
    id: 'qoder',
    name: 'Qoder',
    nameEn: 'Qoder',
    kind: 'qoder',
    projects: join(homedir(), '.qoder', 'projects'),
    db: '',
  },
  {
    id: 'codex',
    name: 'Codex',
    nameEn: 'Codex',
    kind: 'codex',
    projects: join(homedir(), '.codex', 'sessions'),
    db: '',
  },
];

/** 列出本机存在的客户端（有数据目录的）。 */
export function detectClients() {
  return CLIENT_SOURCES
    .filter((c) => existsSync(c.projects))
    .map((c) => ({
      id: c.id,
      name: c.name,
      nameEn: c.nameEn,
      kind: c.kind,
      path: c.projects,
      supported: true,
    }));
}

/**
 * 按客户端类型分派解析器。
 *
 * @param {string} kind workbuddy | qoder | codex
 * @param {string} file
 * @returns {{title: string, cwd: string, msgs: Array<object>}}
 */
function parseByKind(kind, file) {
  if (kind === 'qoder') return parseQoderSession(readFileSync(file, 'utf8'));
  if (kind === 'codex') return parseCodexSession(readFileSync(file, 'utf8'));
  return readWorkBuddySession(file);
}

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
 * **盘符统一大写**：Windows 路径不区分大小写，`e:\x` 和 `E:\x` 是同一个目录。
 * 不统一的话会生成 `--e-x--` 和 `--E-x--` 两个目录 —— 实测踩过。
 *
 * @param {string} cwd
 * @returns {string}
 */
export function mangleCwd(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw) return '--unknown--';
  let s = raw
    .replace(/ /g, '~0020')
    .replace(/:/g, '-')
    .replace(/[\\/]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  /* 盘符统一大写：`e-x` → `E-x` */
  if (/^[a-z]-/.test(s)) s = s[0].toUpperCase() + s.slice(1);
  return `--${s}--`;
}

/**
 * 两个 dsh 目录名是否指向**同一个真实路径**。
 *
 * 判据是「归一化后相等」：展开 `~NNNN` 转义、统一斜杠与大小写、去掉首尾 `--`。
 * 用于把历史遗留的重复目录合并到一起。
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameSessionDir(a, b) {
  const norm = (x) => String(x || '')
    .replace(/^--|--$/g, '')
    /* ~0020 之类的转义还原成字符，便于和另一种写法比较 */
    .replace(/~([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\\/]+/g, '-')
    .replace(/-+/g, '-')
    .toLowerCase();
  return norm(a) === norm(b);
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
  // 先在内存里完成序列化与压缩：序列化错误发生在碰盘之前，旧文件不受影响
  const frames = events.map((e) => zstdCompressSync(Buffer.from(`${JSON.stringify(e)}\n`, 'utf8')));
  const tmp = `${file}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  let fd = null;
  try {
    fd = openSync(tmp, 'wx');
    for (const frame of frames) writeSync(fd, frame);
    closeSync(fd);
    fd = null;
    renameSync(tmp, file);
  } catch (error) {
    if (fd !== null) { try { closeSync(fd); } catch { /* 已关闭 */ } }
    try { rmSync(tmp, { force: true }); } catch { /* 无残留 */ }
    throw error;
  }
}

/**
 * 覆盖前备份一份已有会话文件（每会话滚动保留一份 `.bak`）。
 *
 * 放 `~/.dsh/import-backups/<cwd编码>/session-<id>/session.v4.jsonl.zstd.bak`，
 * 镜像 DSH 会话目录结构（一眼能对回原路径）。**不能放 `DSH_SESSIONS` 内** ——
 * `mergeDuplicateSessionDirs` 会把那下面每个目录当成 cwd 目录来扫。
 *
 * @param {string} targetFile
 * @param {{sessionsDir?: string, backupDir?: string}} [opts]
 * @returns {string} 备份文件路径
 */
export function backupSessionFile(targetFile, { sessionsDir = DSH_SESSIONS, backupDir } = {}) {
  const root = backupDir || join(dirname(sessionsDir), 'import-backups');
  const rel = relative(sessionsDir, targetFile);
  if (!rel || rel.startsWith('..') || /^[a-zA-Z]:/.test(rel)) {
    throw new Error('备份路径越界：目标不在 dsh 会话目录内');
  }
  const bak = join(root, `${rel}.bak`);
  mkdirSync(dirname(bak), { recursive: true });
  const tmp = `${bak}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    copyFileSync(targetFile, tmp);
    renameSync(tmp, bak);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* 无残留 */ }
    throw error;
  }
  return bak;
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
 * 读某个客户端的 sessions 表（只读）→ `Map<sessionId, {cwd, title, userId}>`。
 *
 * 为什么要读 DB：`cwd` 在 jsonl 里**基本没有**（7.5 万行里只出现 1 次），
 * 而 DB 里 75 个有值且大多目录真实存在。`user_id` 也只有 DB 里有 —— 那是
 * 区分「同一个客户端的哪个账号」的唯一依据。
 *
 * Node < 22 没有 `node:sqlite`，此时静默退化为只用 jsonl 里的信息。
 *
 * @param {string} [dbPath]
 * @returns {Map<string, {cwd: string, title: string, userId: string}>}
 */
export function readSessionIndex(dbPath = WB_DB) {
  const idx = new Map();
  if (!dbPath || !existsSync(dbPath)) return idx;
  let sqlite;
  try {
    sqlite = createRequire(import.meta.url)('node:sqlite');
  } catch {
    return idx;
  }
  try {
    const db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    for (const r of db.prepare('SELECT id, cwd, title, custom_title, user_id FROM sessions').all()) {
      idx.set(String(r.id), {
        cwd: r.cwd || '',
        title: r.custom_title || r.title || '',
        userId: r.user_id || '',
      });
    }
    db.close();
  } catch {
    /* DB 锁 / 损坏 / 没有该表：退化为 jsonl 提取 */
  }
  return idx;
}

/**
 * 盘点会话（不写盘）。
 *
 * @param {object} [opts]
 * @param {number} [opts.minMsgs] 少于此消息数的会话不列
 * @param {string} [opts.clientId] 只列这个客户端（默认全部）
 * @param {string} [opts.userId] 只列这个账号
 * @returns {Array<object>}
 */
export function listWorkBuddySessions({ minMsgs = 1, clientId, userId, sources = CLIENT_SOURCES, sessionsDir = DSH_SESSIONS } = {}) {
  const out = [];
  const clients = sources.filter(
    (c) => existsSync(c.projects) && (!clientId || c.id === clientId),
  );

  for (const client of clients) {
    const index = client.kind === 'workbuddy' ? readSessionIndex(client.db) : new Map();

    /*
     * 目录结构因客户端而异：
     *   workbuddy / qoder   <projects>/<项目目录>/<sessionId>.jsonl
     *   codex               <sessions>/<年>/<月>/<日>/rollout-….jsonl   （扁平，无项目层）
     * 所以先把所有 jsonl 找出来，连同「项目名」一起交给下面统一处理。
     */
    const entries = [];
    if (client.kind === 'codex') {
      const walk = (d, depth = 0) => {
        if (depth > 4) return;
        let es;
        try {
          es = readdirSync(d, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of es) {
          const p = join(d, e.name);
          if (e.isDirectory()) walk(p, depth + 1);
          else if (e.name.endsWith('.jsonl')) entries.push({ file: p, project: 'codex' });
        }
      };
      walk(client.projects);
    } else {
      let projects;
      try {
        projects = readdirSync(client.projects, { withFileTypes: true }).filter((d) => d.isDirectory());
      } catch {
        projects = [];
      }
      for (const p of projects) {
        const dir = join(client.projects, p.name);
        let files;
        try {
          files = readdirSync(dir).filter((f) => f.endsWith('.jsonl') && !f.includes('file-rollback'));
        } catch {
          continue;
        }
        for (const f of files) entries.push({ file: join(dir, f), project: p.name });
      }
    }

    for (const { file, project } of entries) {
      /* codex 的 sessionId 在文件名里：rollout-<时间>-<uuid>.jsonl */
      const base = basename(file, '.jsonl');
      const sessionId = client.kind === 'codex'
        ? (/^rollout-.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base)?.[1] || base)
        : base;

      let sess;
      try {
        sess = parseByKind(client.kind, file);
      } catch {
        continue;
      }
      if (!sess.msgs.length || sess.msgs.length < minMsgs) continue;

      const meta = index.get(sessionId);
      if (meta?.cwd && !sess.cwd) sess.cwd = meta.cwd;
      if (meta?.title && !sess.title) sess.title = meta.title;
      const uid = meta?.userId || '';
      if (userId && uid !== userId) continue;

      const targetFile = join(
        sessionsDir,
        mangleCwd(sess.cwd),
        `session-${sessionId}`,
        'session.v4.jsonl.zstd',
      );
      out.push({
        key: `${client.id}:${sessionId}`,
        sessionId,
        project,
        title: sess.title,
        cwd: sess.cwd,
        userId: uid,
        clientId: client.id,
        clientName: client.name,
        kind: client.kind,
        msgs: sess.msgs.length,
        exists: existsSync(targetFile),
        size: (() => {
          try {
            return statSync(file).size;
          } catch {
            return 0;
          }
        })(),
        targetFile,
        src: file,
      });
    }
  }

  return out.sort((a, b) => b.msgs - a.msgs);
}

/**
 * 把会话按「客户端 × 账号」聚合成面板要的结构。
 *
 * 面板要回答的问题：**这批对话是哪个客户端的哪个账号的？**
 *
 * @param {Array<object>} list listWorkBuddySessions 的结果
 * @param {Map<string,string>} [nicknames] uid → 昵称（来自桥，已解密）
 * @returns {Array<{clientId, clientName, users: Array<{userId, shortId, nickname, displayName, cwdGroups}>}>}
 */
export function groupByClientAndUser(list, nicknames = new Map()) {
  const byClient = new Map();

  for (const s of list) {
    if (!byClient.has(s.clientId)) {
      byClient.set(s.clientId, { clientId: s.clientId, clientName: s.clientName, users: new Map() });
    }
    const client = byClient.get(s.clientId);
    const uid = s.userId || '';
    if (!client.users.has(uid)) {
      const nick = (nicknames.get(uid) || '').trim();
      /*
       * Qoder / Codex 没有「账号」概念（数据里没有 user_id），
       * 此时 displayName 留空会让面板显示 "(未知账号)" —— 那看起来像出错了。
       * 给个如实的占位：「本机数据」。
       */
      const name = nick || (uid ? uid.slice(0, 8) : '');
      client.users.set(uid, {
        userId: uid,
        shortId: uid ? uid.slice(0, 8) : '',
        nickname: nick,
        displayName: name,
        /* 没有账号体系时，面板显示这个本地化占位 */
        isLocalOnly: !uid,
        groups: new Map(),
      });
    }
    const user = client.users.get(uid);
    const cwd = s.cwd || '';
    if (!user.groups.has(cwd)) {
      user.groups.set(cwd, { cwd, count: 0, msgs: 0, imported: 0, sessions: [] });
    }
    const g = user.groups.get(cwd);
    g.count += 1;
    g.msgs += s.msgs;
    if (s.exists) g.imported += 1;
    g.sessions.push({
      key: `${s.clientId}:${s.sessionId}`,
      sessionId: s.sessionId,
      title: s.title,
      msgs: s.msgs,
      exists: s.exists,
      clientId: s.clientId,
    });
  }

  return [...byClient.values()].map((c) => ({
    clientId: c.clientId,
    clientName: c.clientName,
    users: [...c.users.values()]
      .map((u) => ({
        userId: u.userId,
        shortId: u.shortId,
        nickname: u.nickname,
        displayName: u.displayName,
        isLocalOnly: u.isLocalOnly === true,
        groups: [...u.groups.values()].sort((a, b) => b.count - a.count),
      }))
      .sort((a, b) => {
        const ca = a.groups.reduce((n, g) => n + g.count, 0);
        const cb = b.groups.reduce((n, g) => n + g.count, 0);
        return cb - ca;
      }),
  }));
}

/** 路径归一化：比较 cwd 时统一斜杠与大小写（Windows 不区分大小写）。 */
function normPath(p) {
  return String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/g, '').toLowerCase();
}

/**
 * 导入会话。
 *
 * @param {object} opts
 * @param {string[]} [opts.keys] 复合键 `clientId:sessionId`（存在时**唯一生效**；空数组 = 0 条）
 * @param {string[]} [opts.sessionIds] 只导这些（旧语义，仅按 id；空 = 全部可导的）
 * @param {string} [opts.cwd] 只导这个 cwd 下的。**按归一化路径比较** ——
 *   DB 里混用正反斜杠（45 个正斜杠 / 30 个反斜杠），直接 `===` 会比不上。
 * @param {string} [opts.clientId] 只导这个客户端的
 * @param {string} [opts.userId] 只导这个账号的
 * @param {boolean} [opts.force] 覆盖已存在的（覆盖前备份一份 `.bak`）
 * @param {number} [opts.minMsgs]
 * @param {boolean} [opts.dryRun]
 * @param {Array<object>} [opts.sources] 可注入的客户端源（测试用）
 * @param {string} [opts.sessionsDir] 可注入的 dsh 会话目录（测试用）
 * @param {string} [opts.backupDir] 可注入的备份根目录（测试用）
 * @returns {{scanned:number, imported:number, skipped:number, failed:number, backups:number, msgs:number, items:Array<object>}}
 */
export function importSessions({
  sessionIds, keys, cwd, clientId, userId, force = false, minMsgs = 1, dryRun = false, sources, sessionsDir, backupDir,
} = {}) {
  const hasKeys = Array.isArray(keys);
  const wantedKeys = hasKeys
    ? new Set(keys.map(String).filter((k) => {
      const i = k.indexOf(':');
      return i > 0 && i < k.length - 1;
    }))
    : null;
  const wanted = !hasKeys && sessionIds && sessionIds.length ? new Set(sessionIds.map(String)) : null;
  const wantCwd = cwd ? normPath(cwd) : '';
  const listOpts = { minMsgs, clientId, userId };
  if (sources) listOpts.sources = sources;
  if (sessionsDir) listOpts.sessionsDir = sessionsDir;
  const list = listWorkBuddySessions(listOpts).filter((s) => {
    if (wantedKeys) {
      if (!wantedKeys.has(`${s.clientId}:${s.sessionId}`)) return false;
    } else if (wanted && !wanted.has(s.sessionId)) return false;
    if (wantCwd && normPath(s.cwd) !== wantCwd) return false;
    return true;
  });

  const result = { scanned: list.length, imported: 0, skipped: 0, failed: 0, backups: 0, msgs: 0, items: [] };
  const sessionsRoot = sessionsDir || DSH_SESSIONS;

  for (const s of list) {
    if (s.exists && !force) {
      result.skipped += 1;
      result.items.push({ ...s, status: 'skipped' });
      continue;
    }
    try {
      const sess = parseByKind(s.kind || 'workbuddy', s.src);
      const createdAt = sess.msgs[0]?.time || Date.now();
      const events = toDshEvents(sess, s.sessionId, createdAt);
      let backupPath;
      if (!dryRun) {
        if (s.exists && force) {
          try {
            backupPath = backupSessionFile(s.targetFile, {
              sessionsDir: sessionsRoot,
              ...(backupDir ? { backupDir } : {}),
            });
            result.backups += 1;
          } catch (error) {
            throw new Error(`覆盖前备份失败：${String(error?.message || error)}`, { cause: error });
          }
        }
        mkdirSync(dirname(s.targetFile), { recursive: true });
        writeZstdFrames(s.targetFile, events);
      }
      result.imported += 1;
      result.msgs += sess.msgs.length;
      result.items.push({
        ...s,
        events: events.length,
        status: dryRun ? 'convertible' : 'imported',
        ...(backupPath ? { backup: backupPath } : {}),
      });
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

/**
 * 把 dsh 里指向同一真实路径的多个目录**合并成一个**。
 *
 * ## 为什么会有重复
 *
 * dsh 的目录名是 cwd 的编码。同一个路径的不同写法会产生不同目录名：
 *
 *   E:\workbuddy-to-dsh  → --E-workbuddy-to-dsh--
 *   e:\workbuddy-to-dsh  → --e-workbuddy-to-dsh--   ← 盘符小写，被拆成两个
 *
 * 这个 bug 已在 `mangleCwd` 里修掉（盘符统一大写），但**历史上已经产生的
 * 重复目录还在**，需要合并。
 *
 * ## 合并策略
 *
 * 同一组里选一个「目标目录」保留，其余目录里的会话**移动**进去：
 *   · 目标优先选会话最多的那个（通常是用户真正在用的）
 *   · 会话 id 冲突时不覆盖 —— 保留目标里的，把对方的改名为 `<id>-merged`
 *   · 挪空的源目录删掉
 *
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun] 只报告不实际移动
 * @returns {{groups: Array<object>, moved: number, renamed: number, removed: number}}
 */
export function mergeDuplicateSessionDirs({ dryRun = true, sessionsDir = DSH_SESSIONS } = {}) {
  const result = { groups: [], moved: 0, renamed: 0, removed: 0 };
  if (!existsSync(sessionsDir)) return result;

  const dirs = readdirSync(sessionsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  /* 按归一化 key 分组 */
  const byKey = new Map();
  for (const d of dirs) {
    const norm = d.replace(/^--|--$/g, '')
      .replace(/~([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/[\\/]+/g, '-')
      .replace(/-+/g, '-')
      .toLowerCase();
    if (!byKey.has(norm)) byKey.set(norm, []);
    byKey.get(norm).push(d);
  }

  for (const [key, group] of byKey) {
    if (group.length < 2) continue;

    /* 统计每组的会话数，选最多的当目标 */
    const stats = group.map((name) => {
      const p = join(sessionsDir, name);
      let sessions = [];
      try {
        sessions = readdirSync(p, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .filter((d) => existsSync(join(p, d.name, 'session.v4.jsonl.zstd')))
          .map((d) => d.name);
      } catch { /* 读不了就当空 */ }
      return { name, sessions, count: sessions.length };
    }).sort((a, b) => b.count - a.count);

    const target = stats[0];
    const sources = stats.slice(1);
    const groupReport = {
      key,
      target: target.name,
      targetSessions: target.count,
      sources: [],
      dryRun,
    };

    for (const src of sources) {
      if (!src.count) {
        /* 空壳：直接删（或 dry-run 只报告） */
        groupReport.sources.push({ name: src.name, sessions: 0, action: 'remove-empty' });
        if (!dryRun) {
          try { rmSync(join(sessionsDir, src.name), { recursive: true, force: true }); result.removed += 1; } catch { /* 忽略 */ }
        }
        continue;
      }

      for (const sid of src.sessions) {
        let destName = sid;
        if (existsSync(join(sessionsDir, target.name, destName))) {
          destName = `${sid}-merged`;
          groupReport.sources.push({ name: src.name, session: sid, action: 'rename', to: destName });
          result.renamed += 1;
        } else {
          groupReport.sources.push({ name: src.name, session: sid, action: 'move' });
          result.moved += 1;
        }
        if (!dryRun) {
          try {
            mkdirSync(join(sessionsDir, target.name), { recursive: true });
            renameSync(join(sessionsDir, src.name, sid), join(sessionsDir, target.name, destName));
          } catch { /* 单个挪失败不影响其它 */ }
        }
      }
      if (!dryRun) {
        try {
          /* 只剩空目录就删掉 */
          const left = readdirSync(join(sessionsDir, src.name));
          if (!left.length) { rmSync(join(sessionsDir, src.name), { recursive: true, force: true }); result.removed += 1; }
        } catch { /* 忽略 */ }
      }
    }

    result.groups.push(groupReport);
  }

  return result;
}

/**
 * 两条 HTTP 路由共用的请求入口（插件 `/workbuddy/import` 与控制台 `/api/import`）。
 *
 * 集中做参数映射，避免两边各写一份再次漂移（插件路由曾漏传 clientId/userId，
 * 导致「导入此账号 / 此客户端」变成全量导入）。
 *
 * @param {object} [body]
 * @param {{sources?: Array<object>, sessionsDir?: string, backupDir?: string}} [opts]
 * @returns {object}
 */
export function runImportRequest(body = {}, opts = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const dryRun = b.dryRun === true;
  if (b.action === 'merge') {
    const merged = mergeDuplicateSessionDirs({
      dryRun,
      ...(opts.sessionsDir ? { sessionsDir: opts.sessionsDir } : {}),
    });
    return {
      ok: true,
      action: 'merge',
      ...merged,
      needRestart: !dryRun && (merged.moved > 0 || merged.renamed > 0),
    };
  }
  const request = {
    keys: Array.isArray(b.keys) ? b.keys.map(String) : undefined,
    sessionIds: Array.isArray(b.sessionIds) ? b.sessionIds.map(String) : undefined,
    clientId: b.clientId ? String(b.clientId) : undefined,
    userId: b.userId ? String(b.userId) : undefined,
    cwd: b.cwd ? String(b.cwd) : undefined,
    force: b.force === true,
    minMsgs: Number.isFinite(Number(b.minMsgs)) ? Number(b.minMsgs) : 1,
    dryRun,
  };
  if (opts.sources) request.sources = opts.sources;
  if (opts.sessionsDir) request.sessionsDir = opts.sessionsDir;
  if (opts.backupDir) request.backupDir = opts.backupDir;
  const result = importSessions(request);
  return {
    ok: true,
    action: 'import',
    ...result,
    needRestart: !dryRun && result.imported > 0,
  };
}
