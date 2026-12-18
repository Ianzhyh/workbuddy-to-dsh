/**
 * 导入资源上限与文本截断（纯常量与纯函数，无内部依赖）。
 */

/** 单文本/推理/工具参数/工具结果块的最大字符数（超出截断并计数，避免超大输出进入日志）。 */
export const MAX_TEXT_CHARS = 262144;
/** 单次导入最多处理的会话数（防止一次请求重写过多日志；超出数量在结果里报告）。 */
export const MAX_IMPORT_SESSIONS = 1000;

export function clipText(value, maxChars = MAX_TEXT_CHARS) {
  const text = String(value ?? '');
  const limit = Number(maxChars);
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return { text, clipped: false };
  const suffix = `\n…[已截断，原文 ${text.length} 字符]`;
  return { text: text.slice(0, Math.max(0, limit - suffix.length)) + suffix, clipped: true };
}
