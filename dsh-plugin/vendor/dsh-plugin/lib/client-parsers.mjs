/**
 * Qoder 与 Codex 的会话解析器（转成和 WorkBuddy 一致的有序消息列表）。
 *
 * 三个客户端的事件形状完全不同：
 *
 *   WorkBuddy  {type:'message', role, content:[{type:'input_text'|'output_text'}]}
 *   Qoder      {type:'user'|'assistant', message:{role, content:[{type:'text'|'thinking'|'tool_use'}]}}
 *   Codex      {type:'response_item', payload:{type:'message'|'custom_tool_call'|…}}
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
      /* text / input_text / output_text 都是纯文本；tool_use / tool_result / thinking 单独处理 */
      if (c.type === 'text' || c.type === 'input_text' || c.type === 'output_text') {
        return String(c.text || c.content || '');
      }
      if (c.type === 'image' || c.type === 'input_image' || c.type === 'image_blob_ref') return '[图片]';
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function parseTime(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * Qoder：`{type:'user'|'assistant', message:{role, content[]}, uuid, parentUuid, timestamp, cwd, sessionId}`
 *
 * 结构比 WorkBuddy 多嵌套一层（消息在 `message` 里），其余很像。
 * 分支：Qoder 每次 rewind 会在同一文件里保留多条分支，`active-leaf` 记录当前活动叶节点。
 * 存在可解析的最后一个 `active-leaf.leafUuid` 时，沿 `parentUuid` 回溯重建**活动分支**
 * （避免把废弃分支拼进同一会话造成重复/错序）；否则回退线性顺序。
 * `thinking` 块映射为 assistant 的 `reasoning`；`tool_result.is_error` 保留为 `isError`。
 *
 * @param {string} raw 文件全文
 * @returns {{title: string, cwd: string, msgs: Array<object>}}
 */
export function parseQoderSession(raw) {
  let cwd = '';
  let title = '';
  const timeline = [];
  /*
   * 分支回溯必须走**所有带 uuid 的行**，不能只走 user/assistant：
   * Qoder 的 parentUuid 链里常夹着 attachment / system 等行（根节点、active-leaf
   * 也可能指向它们）。只给消息行建图的话，回溯一撞到中间节点就停 —— 它之前的
   * 全部历史被丢掉（本机 200 个有 active-leaf 的会话里 55 个受影响）；leaf 不是
   * 消息行时更会整体回退线性顺序，把已 rewind 的废弃分支全导进来。
   */
  const allNodes = new Map(); // uuid → 任意带 uuid 的原始行
  let lastLeaf = '';

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o.cwd && !cwd) cwd = o.cwd;
    if (o.uuid) allNodes.set(String(o.uuid), o);

    if (o.type === 'custom-title' || o.type === 'title') {
      if (o.title || o.customTitle) title = String(o.title || o.customTitle);
      continue;
    }
    if (o.type === 'active-leaf') {
      if (o.leafUuid) lastLeaf = String(o.leafUuid);
      continue;
    }
    if (o.type !== 'user' && o.type !== 'assistant') continue;

    timeline.push({ raw: o });
  }

  /* 活动分支剪枝：最后一个 active-leaf 能解析时，沿 parentUuid 回溯成根→叶顺序。 */
  let ordered = timeline;
  if (lastLeaf && allNodes.has(lastLeaf)) {
    const chain = [];
    const seen = new Set();
    let cursor = lastLeaf;
    while (cursor && allNodes.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      const row = allNodes.get(cursor);
      if (row.type === 'user' || row.type === 'assistant') chain.push({ raw: row });
      cursor = row.parentUuid ? String(row.parentUuid) : '';
    }
    if (chain.length) ordered = chain.reverse();
  }

  const msgs = [];
  const toolNames = new Map(); // tool_use id → name
  let pendingReasoning = '';
  let lastTime = Date.now();

  for (const { raw: o } of ordered) {
    const msg = o.message || {};
    const content = msg.content;
    const time = parseTime(o.timestamp);
    lastTime = time;

    const assistantForTime = () => {
      const last = msgs[msgs.length - 1];
      if (last && last.kind === 'assistant' && last.time === time) return last;
      const next = { kind: 'assistant', text: '', time };
      if (pendingReasoning) {
        next.reasoning = pendingReasoning;
        pendingReasoning = '';
      }
      msgs.push(next);
      return next;
    };

    if (Array.isArray(content)) {
      for (const c of content) {
        if (!c) continue;
        if (c.type === 'thinking') {
          const think = String(c.thinking ?? c.text ?? '');
          if (!think) continue;
          const last = msgs[msgs.length - 1];
          if (o.type === 'assistant' && last && last.kind === 'assistant' && last.time === time) {
            last.reasoning = last.reasoning ? `${last.reasoning}\n${think}` : think;
          } else {
            pendingReasoning = pendingReasoning ? `${pendingReasoning}\n${think}` : think;
          }
          continue;
        }
        if (c.type === 'tool_use') {
          if (o.type === 'assistant' && pendingReasoning) assistantForTime();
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
            isError: Boolean(c.is_error ?? c.isError),
            time,
          });
          continue;
        }
        const text = contentToText([c]);
        if (!text) continue;
        if (o.type === 'user') {
          msgs.push({ kind: 'user', text, time });
        } else {
          /* assistant 的多个 text 块合成一条，reasoning 挂在同一条上 */
          const target = assistantForTime();
          target.text = target.text ? `${target.text}\n${text}` : text;
        }
      }
    } else {
      const text = contentToText(content);
      if (text) {
        if (o.type === 'user') {
          msgs.push({ kind: 'user', text, time });
        } else {
          const target = assistantForTime();
          target.text = target.text ? `${target.text}\n${text}` : text;
        }
      }
    }
  }
  if (pendingReasoning) {
    msgs.push({ kind: 'assistant', text: '', reasoning: pendingReasoning, time: lastTime });
  }

  return { title, cwd, msgs };
}

/** 从 Codex reasoning item 的 summary / content 中提取可读文本（没有则空串）。 */
function codexReasoningText(payload) {
  const parts = [];
  const collect = (value) => {
    if (typeof value === 'string') {
      if (value.trim()) parts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) collect(item);
      return;
    }
    if (value && typeof value === 'object') {
      if (typeof value.text === 'string') collect(value.text);
      else if (typeof value.summary === 'string') collect(value.summary);
    }
  };
  collect(payload?.summary);
  collect(payload?.content);
  if (typeof payload?.text === 'string') collect(payload.text);
  return parts.join('\n').trim();
}

/** 从 Codex tool output / 自定义工具输出中提取文本。 */
function codexOutputText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    const text = contentToText(output);
    if (text) return text;
  }
  if (output && typeof output === 'object') {
    if (typeof output.content === 'string') return output.content;
    if (typeof output.output === 'string') return output.output;
    if (typeof output.text === 'string') return output.text;
  }
  try {
    return JSON.stringify(output ?? '');
  } catch {
    return String(output ?? '');
  }
}

/**
 * Codex：`{timestamp(ISO), type:'response_item'|'event_msg'|'compacted'|…, payload:{…}}`
 *
 * 真正是对话的是 `response_item` 里 `payload.type === 'message'` 的那些，
 * `role` 为 user / assistant / developer / system。
 * `developer` / `system` 是注入的上下文（app-context、AGENTS.md），**不要导**。
 * 工具：`function_call(_output)`、`local_shell_call` 与 freeform 的
 * `custom_tool_call(_output)` 都保留；`reasoning` 的摘要文本映射为 reasoning；
 * 顶层 `compacted` 只保留非空的压缩摘要（不重复导入 replacement_history）。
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

    if (o.type === 'session_meta' || o.type === 'turn_context') {
      const p = o.payload || {};
      if (p.cwd && !cwd) cwd = p.cwd;
      continue;
    }

    /* 上下文压缩：payload.message 非空时保留摘要；replacement_history 是旧消息重排，不能重复导入 */
    if (o.type === 'compacted') {
      const p = o.payload || {};
      const summary = typeof p.message === 'string' ? p.message.trim() : '';
      if (summary) {
        msgs.push({
          kind: 'assistant',
          text: `[上下文压缩摘要]\n${summary}`,
          time: parseTime(o.timestamp),
        });
      }
      continue;
    }

    if (o.type === 'response_item') {
      const p = o.payload || {};
      const time = parseTime(o.timestamp);

      if (p.type === 'message') {
        const role = String(p.role || '');
        /* developer / system 是 app-context 之类的注入内容，不是用户的对话 */
        if (role !== 'user' && role !== 'assistant') continue;
        const text = contentToText(p.content);
        if (!text) continue;
        msgs.push({ kind: role === 'user' ? 'user' : 'assistant', text, time });
        continue;
      }
      if (p.type === 'reasoning') {
        const summary = codexReasoningText(p);
        if (summary) msgs.push({ kind: 'assistant', text: '', reasoning: summary, time });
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
      if (p.type === 'custom_tool_call') {
        msgs.push({
          kind: 'tool_call',
          callId: String(p.call_id || p.id || ''),
          name: String(p.name || 'custom_tool'),
          args: typeof p.input === 'string' ? p.input : JSON.stringify(p.input ?? {}),
          time,
        });
        continue;
      }
      if (p.type === 'function_call_output' || p.type === 'custom_tool_call_output') {
        msgs.push({
          kind: 'tool_result',
          callId: String(p.call_id || ''),
          text: codexOutputText(p.output),
          isError: Boolean(p.is_error ?? p.isError),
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
