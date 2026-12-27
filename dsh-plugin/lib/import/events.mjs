/**
 * 源消息 → DSH v4 事件流：工具配对修复、事件构建与写入前生命周期自检。
 *
 * 时序约束（均为 DSH 原生校验要求，见 docs/import-workbuddy.md）：
 *   每条 user 开新 turn；step 在每个 turn 内从 1 编号；assistant 正文的 tool-call
 *   与同 step 的 tool/call、tool/result 一一对应；不写权限事件（沿用 DSH 当前设置）。
 */
import { MAX_TEXT_CHARS, clipText } from './limits.mjs';
import { normalizeCwdForDsh } from './paths.mjs';

/* ────────────────────────── 转 dsh 事件 ────────────────────────── */

/**
 * 修复源消息里的工具调用配对问题（不修改入参）。
 *
 * DSH v4 校验要求：assistant/message 的每个 tool-call 块都必须在同一 step 内依次有
 * 同 callId/name/arguments 的 tool/call 与 tool/result，step/end 前不能留下未闭合调用。
 * 被中断或 rewind 的源会话常见：调用没有结果、结果没有调用、重复 callId、结果跨 turn。
 *
 * 规则（顺序敏感、确定性）：
 *   - 结果只与同一 turn 段（两次 user 消息之间）里、出现在它之前的未配对调用配对；
 *     缺 callId 的调用/结果按空串互相配对；
 *   - 无主结果丢弃；重复 callId 的后续调用分配新 id `<id>__dupN`；
 *   - 结束时仍无结果的调用记入 syntheticCallIds，由事件层在同一 step 补一条错误占位结果。
 *
 * @param {Array<object>} msgs
 * @returns {{msgs: Array<object>, stats: {orphanResults:number, syntheticResults:number, duplicateCalls:number}, syntheticCallIds: Set<string>}}
 */
export function repairToolPairing(msgs) {
  const source = Array.isArray(msgs) ? msgs : [];
  const list = [];
  const stats = { orphanResults: 0, syntheticResults: 0, duplicateCalls: 0 };
  const usedIds = new Set();
  /*
   * 每个 base 的重复序号游标：旧实现对重复 callId 每次都从 `__dup1` 重新线性
   * 试探 usedIds，同一 id 出现 k 次就是 O(k²)；游标只前进，合计 O(k)。
   */
  const dupNext = new Map();
  const matchedIds = new Set();
  let pending = new Map();

  const allocateId = (raw, fallbackIndex) => {
    const base = raw || `call_import_${fallbackIndex}`;
    if (!usedIds.has(base)) {
      usedIds.add(base);
      return base;
    }
    let n = dupNext.get(base) || 1;
    let id = `${base}__dup${n}`;
    while (usedIds.has(id)) {
      n += 1;
      id = `${base}__dup${n}`;
    }
    dupNext.set(base, n + 1);
    usedIds.add(id);
    return id;
  };

  for (let idx = 0; idx < source.length; idx += 1) {
    const m = source[idx];
    if (!m || typeof m !== 'object') { list.push(m); continue; }
    if (m.kind === 'user') {
      /* 新 turn 开始：上一段没等到结果的调用留在 matchedIds 外，稍后统一补占位结果。 */
      pending = new Map();
      list.push(m);
      continue;
    }
    if (m.kind === 'tool_call') {
      const raw = String(m.callId ?? '').trim();
      if (raw && usedIds.has(raw)) stats.duplicateCalls += 1;
      const call = { ...m, callId: allocateId(raw, idx) };
      const queue = pending.get(raw);
      if (queue) queue.push(call);
      else pending.set(raw, [call]);
      list.push(call);
      continue;
    }
    if (m.kind === 'tool_result') {
      const raw = String(m.callId ?? '').trim();
      const queue = pending.get(raw);
      const call = queue && queue.length ? queue.shift() : null;
      if (!call) {
        stats.orphanResults += 1;
        continue;
      }
      matchedIds.add(call.callId);
      list.push({ ...m, callId: call.callId });
      continue;
    }
    list.push(m);
  }

  const syntheticCallIds = new Set();
  for (const m of list) {
    if (m && m.kind === 'tool_call' && !matchedIds.has(m.callId)) {
      syntheticCallIds.add(m.callId);
      stats.syntheticResults += 1;
    }
  }
  return { msgs: list, stats, syntheticCallIds };
}

/**
 * 写入前/转换后自检：按 DSH v4 的工具生命周期规则检查事件流，不依赖宿主包。
 * 修复逻辑万一有漏网，这里立即抛错（手写路径也不会把违规日志当成功写出）。
 */
function assertToolLifecycles(events, sid) {
  const tools = new Map();
  /*
   * DSH 存储格式要求：只要日志里出现 system/message，首个 surface 节点必须是
   * system/message（受保护的系统头）。导入器在首轮 step 里写一个空系统头占位；
   * 这里同步校验，防止以后改事件布局时又把它漏掉。
   */
  let hasSurface = false;
  let protectedHead = false;
  for (const e of events) {
    if (!e || e.type === 'session') continue;
    if (e.type === 'system/message' && hasSurface && !protectedHead) {
      throw new Error(`内部校验失败（${sid}）：system/message 前缺少受保护的系统头`);
    }
    if (e.type === 'system/message' && !hasSurface && e.surfaceOp === 'append') protectedHead = true;
    if (e.surfaceOp !== undefined) hasSurface = true;
    if (e.type === 'assistant/message') {
      for (const block of e.data?.message?.content || []) {
        if (block?.type !== 'tool-call') continue;
        if (tools.has(block.id)) {
          throw new Error(`内部校验失败（${sid}）：assistant/message 重复声明工具调用 ${block.id}`);
        }
        tools.set(block.id, { name: block.name, arguments: block.arguments, started: false });
      }
    } else if (e.type === 'tool/call') {
      const pending = tools.get(e.data?.callId);
      if (!pending || pending.started || pending.name !== e.data?.name || pending.arguments !== e.data?.arguments) {
        throw new Error(`内部校验失败（${sid}）：tool/call ${e.data?.callId} 与声明的调用不匹配`);
      }
      pending.started = true;
    } else if (e.type === 'tool/result') {
      const id = e.data?.message?.toolCallId;
      const pending = tools.get(id);
      if (!pending || !pending.started) {
        throw new Error(`内部校验失败（${sid}）：tool/result ${id} 没有已开始的工具调用`);
      }
      tools.delete(id);
    } else if ((e.type === 'step/end' || e.type === 'turn/end') && tools.size) {
      throw new Error(`内部校验失败（${sid}）：${e.type} 前仍有未闭合的工具调用 ${[...tools.keys()][0]}`);
    }
  }
}

/**
 * 有序消息 → dsh v4 事件流，并返回工具配对修复统计。
 *
 * 时序照抄真实会话：每条 user 消息开一个新 turn；assistant / tool 事件落在
 * 同一个 step 里；turn 与 step 必须成对（否则 dsh 载入时会认为日志残缺）。
 *
 * @param {{title: string, cwd?: string, msgs: Array<object>}} sess
 * @param {string} sessionId
 * @param {number} createdAt
 * @param {{ maxTextChars?: number }} [opts]
 * @returns {{events: Array<object>, repair: {orphanResults:number, syntheticResults:number, duplicateCalls:number}, limits: {truncated:number}}}
 */
export function toDshEventsWithReport(sess, sessionId, createdAt, opts = {}) {
  const repaired = repairToolPairing(sess?.msgs);
  const requested = Number(opts?.maxTextChars);
  const maxTextChars = Number.isFinite(requested) && requested > 0 ? requested : MAX_TEXT_CHARS;
  const limits = { truncated: 0 };
  const events = buildDshEvents(
    { ...(sess || {}), msgs: repaired.msgs },
    sessionId,
    createdAt,
    repaired.syntheticCallIds,
    limits,
    maxTextChars,
  );
  return { events, repair: repaired.stats, limits };
}

/**
 * 兼容入口：只要事件流（首项是磁盘头）。
 *
 * @param {{title: string, cwd?: string, msgs: Array<object>}} sess
 * @param {string} sessionId
 * @param {number} createdAt
 * @returns {Array<object>}
 */
export function toDshEvents(sess, sessionId, createdAt) {
  return toDshEventsWithReport(sess, sessionId, createdAt).events;
}

function buildDshEvents(
  { title, cwd = '', msgs },
  sessionId,
  createdAt,
  syntheticCallIds = new Set(),
  limits = { truncated: 0 },
  maxTextChars = MAX_TEXT_CHARS,
) {
  const safeTime = (t, fallback = Date.now()) => {
    const n = Math.trunc(Number(t));
    if (Number.isSafeInteger(n) && n >= 0) return n;
    const fb = Math.trunc(Number(fallback));
    return Number.isSafeInteger(fb) && fb >= 0 ? fb : Date.now();
  };
  const baseTime = safeTime(createdAt);
  const cleanCwd = normalizeCwdForDsh(cwd);
  const sid = String(sessionId || '');
  // assistant/message 必填的模型来源，仅用于标识历史消息；不把占位值写进可继续生效的模型选择。
  const modelSource = { kind: 'model', provider: 'workbuddy', model: 'workbuddy-imported' };
  let clientTimeZone = 'Asia/Shanghai';
  try {
    clientTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || clientTimeZone;
  } catch { /* 保留兜底时区 */ }
  const clip = (value) => {
    const out = clipText(value, maxTextChars);
    if (out.clipped) limits.truncated += 1;
    return out.text;
  };

  const events = [];
  let seq = 0;
  const push = (type, time, data, extra) => {
    const t = safeTime(time, baseTime);
    events.push({ type, seq: seq++, time: t, data, ...(extra || {}) });
    return seq - 1;
  };

  /*
   * DSH 0.3.0 validateSessionHeader 强校验：
   *   - cwd 出现时必须是绝对路径，空字符串会被判损坏直接从列表静默丢弃；
   *   - 无 cwd 时必须省略 cwd 键（并把文件写入 _no-cwd/）；
   *   - 磁盘目录名必须等于 encodeSegment(id)，不能另加或漏掉 session-。
   * model/selection 是可选的实时待生效选择，不是历史 assistant 消息的来源字段。
   * 导入不伪造指向不存在模型路由的待生效选择；继续对话时由 DSH 使用当前的模型选项。
   */
  events.push({
    type: 'session',
    version: 4,
    id: sid,
    createdAt: baseTime,
    ...(cleanCwd ? { cwd: cleanCwd } : {}),
    isSeeded: false,
    delegationDepth: 0,
    agentPreset: 'standard',
  });
  let turn = 0;
  let step = 0;
  let stepOpen = false;
  let turnOpen = false;
  let firstUserSeq = null;
  const userSeqByMsg = new Map();
  let lastTime = baseTime;
  const callSeqById = new Map();

  const closeStep = (t) => {
    if (stepOpen) {
      push('step/end', t, { turn, step });
      stepOpen = false;
    }
  };
  const closeTurn = (t) => {
    closeStep(t);
    if (turnOpen) {
      push('turn/end', t, { turn, reason: { kind: 'completed' } });
      turnOpen = false;
    }
  };
  const openTurn = (t) => {
    closeTurn(t);
    turn += 1;
    push('turn/start', t, { turn });
    turnOpen = true;
    /*
     * DSH 的 turn/step 关系校验（assertReleasedV4Relationships）：
     *   turn/start 会重置 nextStep = 1，随后第一个 step/start 必须是 step 1，
     *   每个 step/end 把 nextStep 加一。所以 **step 编号在每个 turn 内从 1 开始**，
     *   不能跨 turn 全局递增 —— 否则多轮会话原生读回会报
     *   `step/start does not match the open turn and next step`（2026-12-18 实测）。
     */
    step = 0;
    step += 1;
    push('step/start', t, { turn, step });
    stepOpen = true;
    /*
     * 首轮写一个空的 system/message 占住 surface 第 0 位（受保护的系统头）。
     *
     * DSH 0.4 的会话格式校验（assertReleasedV4Relationships / foldSurface）规定：
     * 只要日志后续出现 system/message，首个 surface 节点必须是 system/message。
     * 导入会话的历史从 user/message 开始；如果这里不占位，用户导入后继续对话时
     * Agent 追加的系统提示词会落在 user/assistant 之后，DSH 重新载入就会报
     * `system/message requires a protected first surface head`（实测 2026-12-27）。
     *
     * 不写 sections（只写 kind）是照官方导入器 dsh-deepseek-chat-import 的做法：
     * 系统提示词投影把它视为「需要重建」，下次继续对话时用真实系统提示词替换
     * 这个占位节点，而不是把系统提示词追加到历史之后。
     */
    if (turn === 1) {
      push(
        'system/message',
        t,
        {
          turn,
          step,
          message: {
            id: `import-${sid}-system-head`,
            role: 'system',
            source: { kind: 'system-prompt' },
            content: [],
          },
        },
        { surfaceOp: 'append' },
      );
    }
  };
  const openStep = (t) => {
    if (!turnOpen) openTurn(t);
    if (!stepOpen) {
      step += 1;
      push('step/start', t, { turn, step });
      stepOpen = true;
    }
  };

  const list = Array.isArray(msgs) ? msgs : [];
  let i = 0;
  while (i < list.length) {
    const m = list[i];
    if (!m || typeof m !== 'object') { i += 1; continue; }
    const mt = safeTime(m.time, lastTime);
    lastTime = mt;

    if (m.kind === 'user') {
      openTurn(mt);
      if (firstUserSeq === null) firstUserSeq = seq;
      userSeqByMsg.set(m, seq);
      const msgId = `import-${sid}-${seq}`;
      push(
        'user/message',
        mt,
        {
          id: msgId,
          role: 'user',
          content: [{ type: 'text', text: clip(m.text ?? '') }],
          source: { kind: 'user', rpcId: msgId, clientTimeZone },
        },
        { surfaceOp: 'append' },
      );
      i += 1;
    } else if (m.kind === 'assistant' || m.kind === 'tool_call') {
      openStep(mt);
      const content = [];
      if (m.kind === 'assistant') {
        if (m.reasoning) content.push({ type: 'reasoning', text: clip(m.reasoning) });
        if (m.text) content.push({ type: 'text', text: clip(m.text) });
        i += 1;
      }
      // 把紧随其后的连续 tool_call 折入同一条 assistant/message 的 content（保证继续对话时工具调用成对），
      // 随后再逐条发射 tool/call 事件供时间线与 tool/result 的 sourceEventSeqs 关联。
      const pendingCalls = [];
      while (i < list.length && list[i]?.kind === 'tool_call') {
        const tc = list[i];
        const callId = String(tc.callId || '').trim() || `call_import_${seq}_${pendingCalls.length}`;
        const name = String(tc.name || 'tool');
        const rawArgs = typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args ?? {});
        const args = clip(rawArgs);
        const tcTime = safeTime(tc.time, lastTime);
        lastTime = tcTime;
        content.push({ type: 'tool-call', id: callId, name, arguments: args });
        pendingCalls.push({ callId, name, args, time: tcTime });
        i += 1;
      }
      if (!content.length) content.push({ type: 'text', text: '' });
      const msgId = `import-${sid}-${seq}`;
      push(
        'assistant/message',
        mt,
        {
          turn,
          step,
          message: {
            id: msgId,
            role: 'assistant',
            source: modelSource,
            content,
          },
          stream: [],
        },
        { surfaceOp: 'append' },
      );
      for (const tc of pendingCalls) {
        const callSeq = push('tool/call', tc.time, {
          turn,
          step,
          callId: tc.callId,
          name: tc.name,
          arguments: tc.args,
        });
        callSeqById.set(tc.callId, callSeq);
        if (syntheticCallIds.has(tc.callId)) {
          /* 源会话里这次调用没有结果（被中断/源记录残缺）：补一条同 step 的错误占位结果，
             否则 DSH v4 在 step/end 报 `leaves unresolved tool call`。 */
          const repairMsgId = `import-${sid}-${seq}`;
          push(
            'tool/result',
            tc.time,
            {
              turn,
              step,
              message: {
                id: repairMsgId,
                role: 'tool',
                source: { kind: 'tool', callId: tc.callId },
                toolCallId: tc.callId,
                content: [{ type: 'text', text: '工具调用没有返回结果（源记录缺失或会话被中断）；这是导入时补写的占位结果。' }],
                isError: true,
              },
            },
            { surfaceOp: 'append', sourceEventSeqs: [callSeq] },
          );
        }
      }
    } else if (m.kind === 'tool_result') {
      openStep(mt);
      const callId = String(m.callId || '').trim() || `call_import_orphan_${seq}`;
      const callSeq = callSeqById.get(callId);
      const msgId = `import-${sid}-${seq}`;
      push(
        'tool/result',
        mt,
        {
          turn,
          step,
          message: {
            id: msgId,
            role: 'tool',
            source: { kind: 'tool', callId },
            toolCallId: callId,
            content: [{ type: 'text', text: clip(m.text ?? '') }],
            isError: Boolean(m.isError),
          },
        },
        {
          surfaceOp: 'append',
          ...(callSeq !== undefined ? { sourceEventSeqs: [callSeq] } : {}),
        },
      );
      i += 1;
    } else {
      i += 1;
    }
  }
  closeTurn(lastTime);

  /*
   * 标题：源标题优先；没有标题的源会话（实测 WorkBuddy 里有不少）取第一条用户消息，
   * 避免导入后在侧边栏全是「未命名」。
   * DSH 要求 fallback 标题的 messageSeqs 必须引用更早的真人消息（空数组只对 user
   * 设置的标题合法），所以没有用户消息时不写 session/title。
   * 标题截到 80 UTF-8 字节以内（session-title 的 maxTitleBytes 默认 80）。
   */
  let titleText = String(title || '')
    .replace(/[\u0000-\u001f\u007f\u009b]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  let titleSeq = firstUserSeq;
  if (!titleText) {
    const isInjectedTitle = (text) => {
      const t = String(text || '').trim();
      if (!t) return true;
      if (t.startsWith('<system-reminder>')) return true;
      if (/^A goal has been set\b/i.test(t)) return true;
      if (/^\[(?:Request interrupted|Request interrupted by user)[^\]]*\]$/i.test(t)) return true;
      if (/^\[图片\]$/.test(t)) return true;
      return false;
    };
    const firstUser = list.find((m) => m && m.kind === 'user' && !isInjectedTitle(m.text));
    if (firstUser) {
      titleSeq = userSeqByMsg.get(firstUser) ?? firstUserSeq;
      titleText = String(firstUser.text)
        .replace(/[\u0000-\u001f\u007f\u009b]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    }
  }
  if (titleText && titleSeq !== null) {
    let bytes = 0;
    let clipped = '';
    for (const ch of titleText) {
      const size = Buffer.byteLength(ch, 'utf8');
      if (bytes + size > 78) break;
      bytes += size;
      clipped += ch;
    }
    titleText = clipped.trim();
  }
  if (titleText && titleSeq !== null) {
    push('session/title', baseTime, {
      title: titleText,
      messageSeqs: [titleSeq],
      source: { kind: 'fallback' },
    });
  }

  assertToolLifecycles(events, sid);
  return events;
}
