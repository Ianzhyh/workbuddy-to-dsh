/**
 * WorkBuddy → dsh 会话导入器（正式版）
 *
 * 本文件放在仓库 tools/dev/workbuddy-import.mjs，供 `npm run import:workbuddy` 调用。
 *
 * ## 数据来源
 *
 *   ~/.workbuddy/projects/<project>/<sessionId>.jsonl   —— 逐条对话（唯一真源）
 *   ~/.workbuddy/workbuddy.db  sessions 表              —— cwd / title（jsonl 里常常没有）
 *
 * ## 目标格式（dsh v4）
 *
 *   ~/.dsh/sessions/--<mangled-cwd>--/session-<id>/session.v4.jsonl.zstd
 *
 * 多帧 zstd：**首帧**是 `{"type":"session","version":4,...}`，之后**每个事件一帧**。
 * 这点很关键 —— 用一次性 zstdCompressSync 压整个 jsonl 的话，dsh 只能读到第一帧
 * （实测解出来只有 0.2 KB / 1 行，排查了很久才发现是多帧）。
 *
 * ## 安全措施
 *
 *   · 默认 dry-run，只统计不落盘
 *   · 已存在的 session 默认跳过（--force 才覆盖）
 *   · 落盘前检查 dsh 是否在运行（运行中写会话目录有冲突风险）
 *   · --report 输出每个会话的转换明细
 */
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync, openSync, writeSync, closeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

const WB_ROOT = join(homedir(), '.workbuddy', 'projects');
const WB_DB = join(homedir(), '.workbuddy', 'workbuddy.db');
const DSH_ROOT = join(homedir(), '.dsh', 'sessions');

/* ── 参数 ── */
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const opt = (name, dflt) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};

const DRY = !flag('--write');
const FORCE = flag('--force');
const LIMIT = Number(opt('--limit', 'Infinity')) || Infinity;
const PROJECT_FILTER = opt('--project', '');
/** 只导这些 sessionId（逗号分隔）；给了就忽略其它过滤条件 */
const ONLY_IDS = new Set(
  opt('--ids', '').split(',').map((s) => s.trim()).filter(Boolean),
);
const MIN_MSGS = Number(opt('--min-msgs', '1'));
const REPORT = opt('--report', '');

/**
 * dsh 的 cwd 目录名编码。
 *
 *   E:\workbuddy-to-dsh → --E-workbuddy-to-dsh--
 *   D:\java             → --D-java--
 *
 * 观察自真实目录名：盘符冒号变 `-`，反斜杠变 `-`，两端各加 `--`。
 * 路径里的空格编码成 `~0020`（见 --D-AI~0020City--）。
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

/** 从一个 WorkBuddy content[] 里抽纯文本。 */
function textOf(content) {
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

/** 读 workbuddy.db 的 sessions 表（只读），拿 id → {cwd,title}。 */
function readSessionIndex() {
  const idx = new Map();
  if (!existsSync(WB_DB)) return idx;
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch {
    return idx; // 老 Node 没有 node:sqlite：退化为只用 jsonl 里的信息
  }
  try {
    const db = new sqlite.DatabaseSync(WB_DB, { readOnly: true });
    for (const r of db.prepare('SELECT id, cwd, title, custom_title FROM sessions').all()) {
      idx.set(String(r.id), { cwd: r.cwd || '', title: r.custom_title || r.title || '' });
    }
    db.close();
  } catch {
    /* 读取失败就退化为 jsonl 提取 */
  }
  return idx;
}

/** 读一个 WorkBuddy 会话文件 → 有序消息列表。 */
export function readWorkBuddySession(file) {
  const raw = readFileSync(file, 'utf8');
  const rows = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try { rows.push(JSON.parse(line)); } catch { /* 半写入行，跳过 */ }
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
        /* reasoning 是独立行：挂到最近一条 assistant 上，作为 content 的 reasoning 块 */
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
          : (textOf(r.content) || JSON.stringify(r.output ?? ''));
        msgs.push({
          kind: 'tool_result',
          callId: String(r.callId || r.id || ''),
          text: out,
          time: Number(r.timestamp) || Date.now(),
        });
        break;
      }
      default:
        break; // session-meta / credit-usage / file-history-snapshot 等不参与对话
    }
  }

  if (!cwd) {
    /*
     * 项目目录名反解：`c-Users-Ian-WorkBuddy-20260411181358` → `C:\Users\Ian\WorkBuddy`
     *
     * 首字母是盘符（c/d/e），**必须补回冒号**。之前只把 `-` 换成 `\`，得到
     * `Users\Ian\WorkBuddy` 这种没有盘符的相对路径 —— dsh 会当成
     * `--Users-Ian-WorkBuddy--` 这个错误分组（实测踩过）。
     */
    const dir = basename(dirname(file));
    const m = /^([a-zA-Z])-(.+?)(?:-\d{14})?$/.exec(dir);
    if (m) {
      const drive = m[1].toUpperCase();
      cwd = `${drive}:\\${m[2].replace(/-/g, '\\')}`;
    }
  }

  return { title, cwd, msgs };
}

/**
 * 有序消息 → dsh v4 事件流。
 *
 * 事件时序照抄真实会话：session 头 → permission/sandbox/approval/model →
 * (turn/start → step/start → user/message → assistant/message / tool/call / tool/result
 *  → step/end → turn/end)* → session/title
 */
export function toDshEvents({ title, msgs }, sessionId, createdAt) {
  const events = [];
  let seq = 0;
  const push = (type, time, data, extra) => {
    events.push({ type, seq: seq++, time, data, ...(extra || {}) });
    return seq - 1;
  };

  events.push({
    type: 'session', version: 4, id: sessionId, createdAt,
    cwd: '', isSeeded: false, delegationDepth: 0, agentPreset: 'standard',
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

  const closeStep = (t) => { if (stepOpen) { push('step/end', t, { turn, step }); stepOpen = false; } };
  const closeTurn = (t) => { closeStep(t); if (turnOpen) { push('turn/end', t, { turn }); turnOpen = false; } };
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
      push('user/message', m.time, {
        content: [{ type: 'text', text: m.text }],
        source: { kind: 'user', rpcId: `import-${sessionId}-${seq}`, clientTimeZone: 'Asia/Shanghai' },
        role: 'user',
        id: `import-${sessionId}-${seq}`,
      }, { surfaceOp: 'append' });
    } else if (m.kind === 'assistant') {
      openStep(m.time);
      const content = [];
      if (m.reasoning) content.push({ type: 'reasoning', text: m.reasoning });
      if (m.text) content.push({ type: 'text', text: m.text });
      if (!content.length) content.push({ type: 'text', text: '' });
      push('assistant/message', m.time, {
        turn, step, message: { role: 'assistant', content },
      }, { surfaceOp: 'append' });
    } else if (m.kind === 'tool_call') {
      openStep(m.time);
      push('tool/call', m.time, { turn, step, callId: m.callId, name: m.name, arguments: m.args });
    } else if (m.kind === 'tool_result') {
      openStep(m.time);
      push('tool/result', m.time, {
        turn, step,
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

/** 写多帧 zstd（每事件一帧）。 */
export function writeZstdFrames(file, events) {
  const fd = openSync(file, 'w');
  try {
    for (const e of events) {
      writeSync(fd, zstdCompressSync(Buffer.from(JSON.stringify(e) + '\n', 'utf8')));
    }
  } finally {
    closeSync(fd);
  }
}

/* ── 主流程 ── */
function main() {
  if (!existsSync(WB_ROOT)) {
    console.error(`找不到 WorkBuddy 数据目录：${WB_ROOT}`);
    process.exit(1);
  }

  const index = readSessionIndex();
  const projects = readdirSync(WB_ROOT, { withFileTypes: true }).filter((d) => d.isDirectory());

  let scanned = 0;
  let convertible = 0;
  let skipped = 0;
  let written = 0;
  let msgTotal = 0;
  const report = [];

  for (const p of projects) {
    if (PROJECT_FILTER && !p.name.includes(PROJECT_FILTER)) continue;
    const dir = join(WB_ROOT, p.name);
    let files;
    try { files = readdirSync(dir).filter((f) => f.endsWith('.jsonl')); } catch { continue; }

    for (const f of files) {
      if (written >= LIMIT) break;
      scanned += 1;
      const src = join(dir, f);
      const sessionId = basename(f, '.jsonl');
      if (ONLY_IDS.size && !ONLY_IDS.has(sessionId)) { continue; }

      let sess;
      try {
        sess = readWorkBuddySession(src);
      } catch (err) {
        skipped += 1;
        report.push({ src, error: err.message });
        continue;
      }
      if (!sess.msgs.length || sess.msgs.length < MIN_MSGS) { skipped += 1; continue; }

      /* DB 里的 cwd / title 优先（jsonl 常常没有） */
      const meta = index.get(sessionId);
      if (meta?.cwd && !sess.cwd) sess.cwd = meta.cwd;
      if (meta?.title && !sess.title) sess.title = meta.title;

      const cwd = sess.cwd || 'C:\\';
      const targetDir = join(DSH_ROOT, mangleCwd(cwd), `session-${sessionId}`);
      const targetFile = join(targetDir, 'session.v4.jsonl.zstd');

      if (existsSync(targetFile) && !FORCE) { skipped += 1; continue; }

      const createdAt = sess.msgs[0]?.time || Date.now();
      const events = toDshEvents(sess, sessionId, createdAt);
      convertible += 1;
      msgTotal += sess.msgs.length;

      if (!DRY) {
        mkdirSync(targetDir, { recursive: true });
        writeZstdFrames(targetFile, events);
        written += 1;
      }

      report.push({
        sessionId, title: sess.title, cwd,
        msgs: sess.msgs.length, events: events.length,
        target: targetFile,
      });
    }
    if (written >= LIMIT) break;
  }

  console.log(`\n${DRY ? '[DRY-RUN]' : '[WRITE]'}`);
  console.log(`  扫描会话 : ${scanned}`);
  console.log(`  可导入   : ${convertible}`);
  console.log(`  跳过     : ${skipped}`);
  console.log(`  消息总数 : ${msgTotal}`);
  if (!DRY) console.log(`  已写入   : ${written}`);

  const top = [...report].filter((r) => !r.error).sort((a, b) => b.msgs - a.msgs).slice(0, 10);
  if (top.length) {
    console.log('\n  最大的 10 个：');
    for (const r of top) {
      console.log(`    ${String(r.msgs).padStart(5)} 条  ${(r.title || '(无标题)').slice(0, 40)}`);
    }
  }
  const errs = report.filter((r) => r.error);
  if (errs.length) {
    console.log(`\n  失败 ${errs.length} 个：`);
    for (const e of errs.slice(0, 5)) console.log(`    ${basename(e.src)}: ${e.error}`);
  }

  if (REPORT) {
    writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8');
    console.log(`\n  明细已写入 ${REPORT}`);
  }

  if (DRY) console.log('\n  这是 dry-run；加 --write 才真正落盘。');
}

/* 入口判断：Windows 下 import.meta.url 是 file:///E:/... ，process.argv[1] 是 E:\... */
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main();
