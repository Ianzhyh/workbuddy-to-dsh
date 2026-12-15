/**
 * Qoder 与 Codex 的会话解析器（转成和 WorkBuddy 一致的有序消息列表）。
 *
 * 三个客户端的事件形状完全不同：
 *
 *   WorkBuddy  {type:'message', role, content:[{type:'input_text'|'output_text'}]}
 *   Qoder      {type:'user'|'assistant', message:{role, content:[{type:'text'|'tool_use'}]}}
 *   Codex      {type:'response_item', payload:{type:'message', role, content:[…]}}
 *
 * 但转成 `readWorkBuddySession` 那种 `{kind, text, time}` 列表之后，
 * 下游（`toDshEvents`）就完全一样了 —— 这是这次能复用整套管道的关键。
 */

/** 从各种 content[] 里抽文本。 */
export function contentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((c) => {
      if (!c) return '';
      /* text / input_text / output_text 都是纯文本；tool_use / tool_result 跳过 */
      if (c.type === 'text' || c.type === 'input_text' || c.type === 'output_text') {
        return String(c.text || c.content || '');
      }
      if (c.type === 'image' || c.type === 'input_image' || c.type === 'image_blob_ref') return '[图片]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

/**
 * Qoder：`{type:'user'|'assistant', message:{role, content[]}, uuid, timestamp(ISO), cwd, sessionId}`
 *
 * 结构比 WorkBuddy 多嵌套一层（消息在 `message` 里），其余很像。
 *
 * @param {string} raw 文件全文
 * @returns {{title: string, cwd: string, msgs: Array<object>}}
 */
export function parseQoderSession(raw) {
  const msgs = [];
  let cwd = '';
  let title = '';
  const toolNames = new Map(); // tool_use id → name（tool_result 里要对上）

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.cwd && !cwd) cwd = o.cwd;

    if (o.type === 'custom-title' || o.type === 'title') {
      if (o.title || o.customTitle) title = String(o.title || o.customTitle);
      continue;
    }
    /* 有些版本把标题藏在 workspace 元信息里，先不管 */

    if (o.type !== 'user' && o.type !== 'assistant') continue;

    const msg = o.message || {};
    const content = msg.content;
    const time = o.timestamp ? Date.parse(o.timestamp) || Date.now() : Date.now();

    if (Array.isArray(content)) {
      for (const c of content) {
        if (!c) continue;
        if (c.type === 'tool_use') {
          toolNames.set(String(c.id || ''), String(c.name || 'tool'));
          msgs.push({
            kind: 'tool_call',
            callId: String(c.id || ''),
            name: String(c.name || 'tool'),
            args: JSON.stringify(c.input ?? {}),
            time,
          });
          continue;
        }
        if (c.type === 'tool_result') {
          msgs.push({
            kind: 'tool_result',
            callId: String(c.tool_use_id || c.id || ''),
            text: contentToText(c.content) || String(c.text || ''),
            time,
          });
          continue;
        }
        const text = contentToText([c]);
        if (!text) continue;
        if (o.type === 'user') msgs.push({ kind: 'user', text, time });
        else {
          /* assistant 的多个 text 块合成一条 */
          const last = msgs[msgs.length - 1];
          if (last && last.kind === 'assistant' && last.time === time) last.text += `\n${text}`;
          else msgs.push({ kind: 'assistant', text, time });
        }
      }
    } else {
      const text = contentToText(content);
      if (text) msgs.push({ kind: o.type === 'user' ? 'user' : 'assistant', text, time });
    }
  }

  return { title, cwd, msgs };
}

/**
 * Codex：`{timestamp(ISO), type:'response_item'|'event_msg'|…, payload:{…}}`
 *
 * 真正是对话的是 `response_item` 里 `payload.type === 'message'` 的那些，
 * `role` 为 user / assistant / developer / system。
 * `developer` / `system` 是注入的上下文（app-context、AGENTS.md），**不要导**。
 *
 * @param {string} raw
 * @returns {{title: string, cwd: string, msgs: Array<object>}}
 */
export function parseCodexSession(raw) {
  const msgs = [];
  let cwd = '';
  let title = '';

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }

    if (o.type === 'session_meta') {
      const p = o.payload || {};
      if (p.cwd && !cwd) cwd = p.cwd;
      continue;
    }
    if (o.type === 'turn_context') {
      const p = o.payload || {};
      if (p.cwd && !cwd) cwd = p.cwd;
      continue;
    }

    if (o.type === 'response_item') {
      const p = o.payload || {};
      const time = Date.parse(o.timestamp) || Date.now();

      if (p.type === 'message') {
        const role = String(p.role || '');
        /* developer / system 是 app-context 之类的注入内容，不是用户的对话 */
        if (role !== 'user' && role !== 'assistant') continue;
        const text = contentToText(p.content);
        if (!text) continue;
        msgs.push({ kind: role === 'user' ? 'user' : 'assistant', text, time });
        continue;
      }
      if (p.type === 'function_call' || p.type === 'local_shell_call') {
        msgs.push({
          kind: 'tool_call',
          callId: String(p.call_id || p.id || ''),
          name: String(p.name || p.type || 'tool'),
          args: typeof p.arguments === 'string' ? p.arguments : JSON.stringify(p.arguments ?? {}),
          time,
        });
        continue;
      }
      if (p.type === 'function_call_output') {
        msgs.push({
          kind: 'tool_result',
          callId: String(p.call_id || ''),
          text: typeof p.output === 'string' ? p.output : contentToText(p.output),
          time,
        });
        continue;
      }
      continue;
    }

    /* Codex 的标题在 event_msg 里（type: 'task_started' 之后常有一条） */
    if (o.type === 'event_msg') {
      const p = o.payload || {};
      if (p.type === 'session_title' || p.title) title = String(p.title || title);
    }
  }

  return { title, cwd, msgs };
}