/**
 * 各客户端会话文件解析：WorkBuddy jsonl 读取与项目目录反解，以及按客户端类型的解析器调度。
 *
 * Qoder / Codex 的具体格式由 ../client-parsers.mjs 负责；本模块统一 `{title, cwd, msgs}` 形状。
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { parseCodexSession, parseQoderSession } from '../client-parsers.mjs';

/**
 * 按客户端类型从**已读入的文本**解析（worker / 异步回退 / 同步路径共用同一实现）。
 *
 * @param {string} kind workbuddy | qoder | codex
 * @param {string} raw 文件全文
 * @param {string} [file] 源文件路径（WorkBuddy 无 cwd 时按项目目录反解用）
 * @returns {{title: string, cwd: string, msgs: Array<object>}}
 */
export function parseRawByKind(kind, raw, file = '') {
  if (kind === 'qoder') return parseQoderSession(raw);
  if (kind === 'codex') return parseCodexSession(raw);
  return parseWorkBuddyRaw(raw, file);
}

/**
 * 按客户端类型分派解析器（同步读文件版本）。
 *
 * @param {string} kind workbuddy | qoder | codex
 * @param {string} file
 * @returns {{title: string, cwd: string, msgs: Array<object>}}
 */
export function parseByKind(kind, file) {
  return parseRawByKind(kind, readFileSync(file, 'utf8'), file);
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
 * 否则一律留空，让调用方退回 `_no-cwd` 分组并省略 header.cwd —— 错的分组比没有分组更糟。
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
  return parseWorkBuddyRaw(readFileSync(file, 'utf8'), file);
}

/**
 * 解析 WorkBuddy 会话文本（与 readWorkBuddySession 同一实现，供异步回退直接使用已读内容）。
 *
 * @param {string} raw 文件全文
 * @param {string} [file] 源文件路径（无 cwd 时按项目目录反解用）
 * @returns {{title: string, cwd: string, msgs: Array<object>}}
 */
export function parseWorkBuddyRaw(raw, file = '') {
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
  /** WorkBuddy 的 reasoning 行在 user 之后、assistant 之前 —— 先攒着，给紧随其后的 assistant */
  let pendingReasoning = '';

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
        const msg = {
          kind: r.role === 'user' ? 'user' : 'assistant',
          text,
          time: Number(r.timestamp) || Date.now(),
        };
        if (msg.kind === 'assistant' && pendingReasoning) {
          msg.reasoning = pendingReasoning;
          pendingReasoning = '';
        }
        msgs.push(msg);
        break;
      }
      case 'reasoning': {
        const text = textOf(r.content) || String(r.text || '');
        if (!text) break;
        /*
         * 行顺序是 message:user → reasoning → message:assistant（每步如此）：
         * reasoning 属于**紧随其后的** assistant。旧实现挂到"最近一条已出现的
         * assistant"——那是上一条/上一轮的回答（首轮则直接丢弃）。
         */
        if (pendingReasoning) {
          pendingReasoning = `${pendingReasoning}\n${text}`;
        } else {
          /*
           * 兼容另一种落盘顺序（message:assistant → reasoning）：紧跟在 assistant
           * 后面的 reasoning 仍归它；只要最后一条是 user（新一轮开始）就攒给下一个
           * assistant —— 不能越过 user 去挂到上一轮的 assistant 上。
           */
          const last = msgs[msgs.length - 1];
          if (last && last.kind === 'assistant') last.reasoning = (last.reasoning || '') + text;
          else pendingReasoning = text;
        }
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
          isError: Boolean(r.isError ?? r.is_error),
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
