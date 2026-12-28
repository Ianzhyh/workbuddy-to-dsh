/**
 * workbuddy 的 dsh LLM 适配器。
 *
 * 只做「dsh 词汇 ↔ OpenAI Chat Completions 词汇」的双向翻译，然后交给本地桥
 * （bridge/workbuddy-bridge.mjs）转发。上游本来就讲 OpenAI 协议，所以这里
 * **不做协议转换**，只做两侧词汇表的对齐：
 *
 *   dsh GenerateOptions.messages  →  OpenAI messages / tools
 *   OpenAI SSE delta              →  dsh StreamChunk
 *
 * 契约来源（已核对 dsh 实现，不是猜的）：
 *   - `llm.registerAdapter(providers, adapter)` 只调用
 *     `adapter.providerInfo(provider)` 与 `adapter.providerRetryPolicy(provider)`，
 *     **没有 instanceof 检查** —— 适配器可以是普通对象，插件不必 import
 *     `@deepseek-ai/dsh-llm`（profile 的 node_modules 里也解析不到它）。
 *   - StreamChunk 顺序：block-start → *-delta → block-end，末尾 usage → finish。
 *   - 派发失败必须**以 finish 块收尾**（kind:'error'），不能向调用方抛。
 */
import { toAdapterModel, toAdapterModels, isChatModel } from './models.mjs';

/**
 * 目录数组 → id 索引（WeakMap 按数组引用缓存，目录刷新换新数组即自然失效）。
 * 原先每请求/每次解析模型都对 catalogCache.models 做 `.find` 线性扫描。
 */
const CATALOG_INDEX = new WeakMap();
function catalogFind(models, id) {
  if (!Array.isArray(models)) return undefined;
  let index = CATALOG_INDEX.get(models);
  if (!index) {
    index = new Map();
    for (const m of models) if (m && !index.has(m.id)) index.set(m.id, m);
    CATALOG_INDEX.set(models, index);
  }
  return index.get(id);
}

/*
 * 图片请求缩放预算 —— 与 DSH 0.4 给自定义 OpenAI 兼容路由（llm-pi-ai）的默认值一致：
 *   maxPixels 2048×2048、单边 2000、单图 786432 字节（20MB 请求预算 ÷ 20 份，再转原始字节）。
 *
 * WorkBuddy 上游经网关转发，和 DSH 的「自定义模型」同样会拒绝超长截图；与其在桥里
 * 自己写压缩，不如把预算告诉 DSH，由 attachments.readImageRequest() 统一缩放/转码
 * 并复用它的缓存（见 index.js 的 resolveImage）。
 */
const IMAGE_MAX_PIXELS = 2048 * 2048;
const IMAGE_MAX_DIMENSION = 2000;
const IMAGE_MAX_BYTES = Math.floor((20 * 1024 * 1024) / 20 / 4) * 3;

/** 按总像素、单边上限等比缩小（不放大）；算法与 DSH `requestImageDimensions` 一致。 */
function requestImageDimensions(width, height, maxPixels = IMAGE_MAX_PIXELS, maxWidth = IMAGE_MAX_DIMENSION, maxHeight = IMAGE_MAX_DIMENSION) {
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)), maxWidth / width, maxHeight / height);
  if (scale === 1) return { width, height };
  if (width >= height) {
    let projectedWidth = Math.max(1, Math.floor(width * scale));
    let projectedHeight = Math.max(1, Math.round(projectedWidth * height / width));
    while (projectedWidth * projectedHeight > maxPixels && projectedWidth > 1) {
      projectedWidth -= 1;
      projectedHeight = Math.max(1, Math.round(projectedWidth * height / width));
    }
    return { width: projectedWidth, height: projectedHeight };
  }
  let projectedHeight = Math.max(1, Math.floor(height * scale));
  let projectedWidth = Math.max(1, Math.round(projectedHeight * width / height));
  while (projectedWidth * projectedHeight > maxPixels && projectedHeight > 1) {
    projectedHeight -= 1;
    projectedWidth = Math.max(1, Math.round(projectedHeight * width / height));
  }
  return { width: projectedWidth, height: projectedHeight };
}

/**
 * 给 DSH 的图片请求目标（`ImageRequestTarget`）。
 *
 * 小图原样透传（不放大）；超长截图/超大图按预算缩小，再交给
 * `attachments.readImageRequest(ref, target)` 编码并限制字节数。
 * 无效尺寸（空对象/缺字段）退回原样透传，保持旧测试与异常输入的安全行为。
 */
export function imageRequestTargetFor(image) {
  const width = Number(image?.width);
  const height = Number(image?.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return {
      width: image?.width,
      height: image?.height,
      maxImageBytes: image?.bytes,
      imageTargetBytes: image?.bytes,
    };
  }
  return {
    ...requestImageDimensions(width, height),
    maxImageBytes: IMAGE_MAX_BYTES,
    imageTargetBytes: IMAGE_MAX_BYTES,
  };
}

/**
 * 思考强度的档位显示名（id → name）。
 *
 * 档位集合与**国际版桌面端产物**一致（`EXTENDED_THINKING_LEVELS`）。
 * `off` / `none` 不在表里：那是"关闭思考"，而网关对它们的处理不一致
 * （一部分模型 400、另一部分模型收了但仍然思考）—— 所以桥侧根本不发这两个值。
 */
export const EFFORT_NAMES = {
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
};

const EFFORT_ORDER = Object.keys(EFFORT_NAMES);
const KNOWN_EFFORTS = new Set(EFFORT_ORDER);

/** 每模型上下文预算：只留非空 id + 正整数 tokens。 */
function normalizeContextWindows(input) {
  const out = {};
  if (!input || typeof input !== 'object' || Array.isArray(input)) return out;
  for (const [id, raw] of Object.entries(input)) {
    const n = Number(raw);
    if (id && Number.isSafeInteger(n) && n > 0) out[id] = n;
  }
  return out;
}

/**
 * 老桥（没有 `reasoning_efforts` 字段）时的兜底档位。
 *
 * 这三个值是 OpenAI 系的标准档，也是实测里**所有可调通模型都接受**的一档
 * （见 bridge 的 REASONING_EFFORTS_BY_MODEL 注释）—— 宁可少两档，
 * 也不要给出上游不接受的值（那正是"选了就报错"的来源）。
 */
export const FALLBACK_EFFORTS = ['low', 'medium', 'high'];

export const CODE = {
  AUTH: 'AUTH',
  RATE_LIMIT: 'RATE_LIMIT',
  QUOTA: 'QUOTA_EXCEEDED',
  INVALID: 'INVALID_REQUEST',
  SERVER: 'SERVER',
  TIMEOUT: 'TIMEOUT',
  TRANSPORT: 'TRANSPORT',
  ABORTED: 'ABORTED',
  EMPTY: 'EMPTY_RESPONSE',
  CONTEXT: 'CONTEXT_WINDOW_EXCEEDED',
  MODEL_QUEUE: 'MODEL_QUEUE',
  ACCOUNT_RESTRICTED: 'ACCOUNT_RESTRICTED',
  POLICY_BLOCKED: 'CONTENT_POLICY_BLOCKED',
  MODEL_NOT_FOUND: 'MODEL_NOT_FOUND',
  MODEL_QUOTA: 'MODEL_QUOTA_EXCEEDED',
};

/** 失败时给用户一句"下一步做什么"（dsh 只展示 message，错误码本身不解释）。 */
export const ERROR_HINTS = {
  [CODE.AUTH]: '登录态可能已失效：到「账号」页重新登录（桌面端或插件登录均可），或运行 /workbuddy login 后重试。',
  [CODE.QUOTA]: '积分不足：签到可领取每日积分，或换一个免费模型/账号。',
  [CODE.RATE_LIMIT]: '触发上游频率限制：稍等再试，或换一个模型。',
  [CODE.CONTEXT]: '上下文超出该模型上限：压缩对话，或换上下文更大的模型。',
  [CODE.INVALID]: '上游拒绝了请求参数（常见：思考强度 / 输出上限不被该模型接受）——换个档位或恢复默认参数。',
  [CODE.TRANSPORT]: '本地桥连接异常：运行 /workbuddy restart 或确认桥进程还活着。',
  [CODE.SERVER]: '上游模型服务暂时不可用：稍后重试，或换一个模型；不要把 11134 当成模型不存在。',
  [CODE.TIMEOUT]: '上游响应超时：稍后重试，或换一个模型。',
  [CODE.MODEL_QUEUE]: '模型排队中：稍后重新发送这条消息，或换一个模型；换账号不会改变位次。',
  [CODE.ACCOUNT_RESTRICTED]: '账号被上游限制（异常行为）：重新登录通常无效；换账号或等上游恢复。',
  [CODE.POLICY_BLOCKED]: '内容未通过上游安全审核：换号/重试都无效；调整内容或新开会话。',
  [CODE.MODEL_NOT_FOUND]: '上游没有这个模型，或当前账号档位不允许：刷新模型目录/换模型；不要反复重试。',
  [CODE.MODEL_QUOTA]: '该模型的额度已用尽（账号其它模型可能正常）：换模型或等上游重置。',
};

/**
 * 给用户的一句"下一步做什么"。
 *
 * code 11128 是上游的**来源/模板校验**拦截（"Illegal API invocation from an
 * unapproved channel" / "first message is not system"），不是 `model_param_invalid`
 * 那类参数拒绝。按 INVALID 的通用文案提示"换思考档位 / 调输出上限"只会让人
 * 白折腾 —— 这类错误先重试，仍失败要看桥日志里的出站请求。
 */
export function errorHint(code, detail = '') {
  const text = String(detail || '');
  if (code === CODE.INVALID && /illegal API invocation|unapproved channel|first message is not system/i.test(text)) {
    return '上游拦截了这次调用的来源或模板（code 11128）—— 先原样重试一次；仍失败请到「设置 → WorkBuddy → 日志」查看桥记录，并把该行反馈到 issue。';
  }
  /*
   * 6004 是**账号级用量上限**（上游文案：usage exceeds frequency limit /
   * 使用量已超出频率限制，并带重置时刻），重置常在数小时后；长上下文/大请求
   * 更容易触发。它与“积分不足”共用 QUOTA 码，但不能给“签到领积分”的建议 ——
   * 能做的只有等重置或换账号（换模型不一定有效）；重试同一请求不会恢复。
   */
  if (code === CODE.QUOTA && /\b6004\b|\b6008\b|usage exceeds frequency limit|使用量已超出频率限制/i.test(text)) {
    return '该账号的用量已达上限（不是积分不足）：按报错中的时刻重置，或切换账号；换模型不一定有效，重试不会恢复。'
      + '若桌面端此刻仍可用，核对「账号」页的凭据来源是否为另一个账号（桥的客户端身份已默认跟随桌面端版本）。';
  }
  if (code === CODE.QUOTA && /\b402\b|\b14018\b|credits? (?:exhausted|insufficient)|积分(?:已)?耗尽/i.test(text)) {
    return '该账号积分已耗尽：换一个账号或充值；重试不会恢复。';
  }
  if (code === CODE.QUOTA && /\b6000\b/.test(text) && !/切换其他模型/i.test(text)) {
    return '该账号的模型用量已达上限：按报错中的时刻重置，或换账号；不要连续重试。';
  }
  /*
   * 14003 是**模型级**繁忙：同一账号其它模型往往还能用。把它说成“账号限流/
   * 额度不足”会让用户去等或换号，而真正有效的是换模型。
   */
  if (code === CODE.RATE_LIMIT && /\b14003\b|负载较低的模型|less busy model/i.test(text)) {
    return '该模型当前繁忙（模型级，不是账号问题）：换一个模型即可；账号/余额正常。';
  }
  if (code === CODE.RATE_LIMIT && /\b6003\b/.test(text)) {
    return '上游频率限制（code 6003）：换一个模型或稍后再试；不要连续重试同一请求。';
  }
  if (code === CODE.SERVER && /\b11134\b|temporarily unavailable|provider is temporarily unavailable/i.test(text)) {
    return '模型提供方暂时不可用（code 11134）：稍后重试或换一个模型；不是模型不存在。';
  }
  if (code === CODE.INVALID && /\b11133\b|model_param_invalid|parameters were rejected/i.test(text)) {
    return '上游拒绝了请求参数（code 11133）：换一个模型或新开会话；不要原样连续重试。';
  }
  if (code === CODE.INVALID && /\b11151\b|assistant.*reasoning/i.test(text)) {
    return 'assistant 历史里带了 reasoning（code 11151）：新开会话，或让桥剥离历史 reasoning 后重试。';
  }
  if (code === CODE.AUTH && /\b12153\b|offline user session not found/i.test(text)) {
    return '上游会话已失效（code 12153）：到「账号」页重新登录。';
  }
  if (code === CODE.MODEL_NOT_FOUND && /\b11102\b|service info not found/i.test(text)) {
    return '上游没有这个模型 id（code 11102）：刷新模型目录或换模型；不要反复重试。';
  }
  if (code === CODE.MODEL_NOT_FOUND && /\b11158\b|not allowed for user type/i.test(text)) {
    return '该模型不对当前账号档位开放（code 11158）：换一个模型；账号本身正常。';
  }
  return ERROR_HINTS[code] || '';
}

/** 把上游错误文本 / HTTP 状态分类成 dsh 错误码。 */
export function classifyError(message, status) {
  const text = String(message || '');
  // 桥把"上游登录态失效"包成 502（本地令牌没错，错的是上游会话）——
  // 按 AUTH 归类，避免 dsh 把它当 5xx 重试两次再报同一个错。
  if (/upstream login expired|re-?login in the workbuddy/i.test(text)) return CODE.AUTH;

  /*
   * 11140 必须先于 403 → AUTH：它同一码承载三种含义（账号风控 / 内容审核 /
   * 带 rate 措辞的软限流）。按 403 归 AUTH 会让用户去重新登录，而登录对
   * 账号风控与内容审核都无效。
   */
  if (/\b11140\b|request illegal/i.test(text)) {
    if (/未通过安全审核|内容.*(?:审核|拦截)|content[_ ]?(?:policy|filter)|blocked by .*safety/i.test(text)) {
      return CODE.POLICY_BLOCKED;
    }
    if (/\b(?:rate|limit)\b|频率|重置|reset at/i.test(text)) {
      return /重置|reset at/i.test(text) ? CODE.QUOTA : CODE.RATE_LIMIT;
    }
    return CODE.ACCOUNT_RESTRICTED;
  }
  if (/\b12153\b|offline user session not found/i.test(text)) return CODE.AUTH;
  if (status === 401 || /\b401\b/.test(text)) return CODE.AUTH;
  if (status === 403 || /\b403\b/.test(text)) return CODE.AUTH;

  /*
   * 额度类必须先于 429：6004/6008/14018 的重置在数小时后，归到 RATE_LIMIT
   * 会让 dsh 按退避策略白重试（界面上就是「已重试模型请求 (2/2)」后仍失败）。
   * 6000 的措辞决定是模型级还是账号级。
   */
  if (/\b6004\b|\b6008\b|\b14018\b|usage exceeds frequency limit|使用量已超出频率限制|credits? (?:exhausted|insufficient)|积分(?:已)?耗尽|quota (?:exhausted|exceeded)/i.test(text)) {
    return CODE.QUOTA;
  }
  if (status === 402 || /\b402\b/.test(text)) return CODE.QUOTA;
  if (/\b6000\b/.test(text)) {
    return /切换其他模型|switch to .*other models/i.test(text) ? CODE.MODEL_QUOTA : CODE.QUOTA;
  }
  // 上游偶尔只给文案不给码：保留旧的额度措辞兜底。
  if (/quota|insufficient|balance|余额/i.test(text)) return CODE.QUOTA;

  // 队列：平台/模型级，不重试也不换号；位次在 message 里交给用户。
  if (/\b6020\b|\b6021\b|\b6022\b|模型排队|queue (?:full|waiting)|queue_position/i.test(text)) {
    return CODE.MODEL_QUEUE;
  }

  /*
   * 11115 有两种形态：带数字的英文，以及**只有中文**的“本次输入……”
   * 后者没有任何英文关键词，必须靠业务码/中文句识别，否则 dsh 会归成
   * INVALID_REQUEST，既不压缩上下文也不给准确提示。
   */
  if (/\b11115\b|prompt (?:is )?too long|context[_ ]?length[_ ]?exceeded|maximum context|too many tokens|输入内容过长|本次输入.*(?:超过|超出).*上限/i.test(text)) {
    return CODE.CONTEXT;
  }
  if (/\b11102\b|\b11158\b|service info not found|not allowed for user type|model_not_found/i.test(text)) {
    return CODE.MODEL_NOT_FOUND;
  }

  if (status === 429 || /\b429\b|rate.?limit|too many requests/i.test(text)) return CODE.RATE_LIMIT;
  if (/context|token.{0,12}(?:limit|exceed)|maximum context/i.test(text)) return CODE.CONTEXT;
  if (/\b11133\b|\b11151\b|model_param_invalid|invalid_reasoning_effort/i.test(text)) return CODE.INVALID;
  if (status === 400 || status === 422 || /\b(?:400|422)\b|invalid.?request/i.test(text)) return CODE.INVALID;
  if (status >= 500 || /\b5\d\d\b|\b11134\b/.test(text)) return CODE.SERVER;
  if (/timeout|timed?\s*out|ETIMEDOUT/i.test(text)) return CODE.TIMEOUT;
  // 「流中途断了」是传输层故障（可重试），不能落到 PROVIDER_ERROR：
  // 桥补发的错误帧消息形如 "upstream stream interrupted before completion: …"。
  if (/stream (?:interrupted|ended before)|interrupted before completion/i.test(text)) return CODE.TRANSPORT;
  if (/fetch failed|ECONN|socket|network|terminated|prematurely/i.test(text)) return CODE.TRANSPORT;
  return 'PROVIDER_ERROR';
}

/**
 * 取一组「同义字段」里最大的有限数值。
 *
 * 上游对同一件事常有多种写法，且**会同时下发真实值与恒 0 的占位**：本机实测
 * `prompt_tokens_details.cached_tokens = 1280` 与顶层 `cached_tokens = 0` 并存，
 * 用 `??` 逐个回退会被那个 0 直接挡住（0 不是 nullish）。取最大值只在这组确实
 * 是同一语义的别名时才安全，而它们全都是「缓存读」。
 */
function maxAlias(values) {
  let best = 0;
  for (const value of values) {
    const n = Number(value);
    if (Number.isFinite(n) && n > best) best = n;
  }
  return best;
}

/**
 * OpenAI usage → dsh TokenUsage。缺失字段省略，不编造 0。
 *
 * **`inputTokens` 是「未命中缓存的输入」，不是上游的 `prompt_tokens`。**
 * 契约依据（均来自 dsh 自身实现，非推测）：
 *   - `dsh-token-meter` 的 usage 投影：`uncachedInputTokens: usage.inputTokens`
 *     —— 它把适配器给的 inputTokens 直接当作「未命中」桶；
 *   - 会话命中率 = `cacheReadTokens / (uncachedInputTokens + cacheReadTokens +
 *     cacheWriteTokens)`（三个互斥计费桶之和）；
 *   - 内置适配器的算法：`input = max(0, prompt_tokens - cacheRead - cacheWrite)`，
 *     且 `totalTokens = input + output + cacheRead + cacheWrite`。
 *
 * 上游的 `prompt_tokens` 恰恰相反，是**含缓存**的全部输入（实测
 * `cached_tokens=1280` + `prompt_cache_miss_tokens=176` = `prompt_tokens=1456`）。
 * 所以把 prompt_tokens 直接映射过去，等于把缓存部分在分母里再算一遍：
 * 命中率会变成 `cached / (prompt + cached)`，**上限被死死压到 50%**（全命中时
 * 1280/(1456+1280) = 46.8%，而真实值是 87.9%）。
 */
export function mapUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hasPrompt = raw.prompt_tokens != null || raw.input_tokens != null;
  const promptTokens = Number(raw.prompt_tokens ?? raw.input_tokens ?? 0) || 0;
  const output = Number(raw.completion_tokens ?? raw.output_tokens ?? 0) || 0;
  // 缓存读（命中）/ 缓存写：字段名与内置适配器同一套，另兼容 Anthropic 风格别名
  const cacheRead = maxAlias([
    raw.prompt_tokens_details?.cached_tokens,
    raw.prompt_cache_hit_tokens,
    raw.cache_read_tokens,
    raw.cache_read_input_tokens,
    raw.cached_tokens,
  ]);
  const cacheWrite = maxAlias([
    raw.prompt_tokens_details?.cache_write_tokens,
    raw.prompt_cache_write_tokens,
    raw.cache_creation_input_tokens,
  ]);
  /*
   * ⚠️ 桶之和**必须**等于 `totalTokens`。
   *
   * 契约（`docs/dsh-llm-adapter-contract.md` §6）要求
   * `totalTokens = input + output + cacheRead + cacheWrite`，并且明确写着：
   * 数字不可信 / 总数冲突时，`dsh-token-meter` 的整次测量会**直接丢弃**
   * （"returns no result when … counts are unsafe, or exact totals conflict"）。
   *
   * 上游**只给 `total_tokens`、不给 `prompt_tokens`** 时，原实现把 prompt 当 0，
   * 于是产出自相矛盾的对象：`{inputTokens:0, outputTokens:0, totalTokens:1050}`
   * （桶和 0 ≠ 1050）—— 既触发上面的"冲突即丢弃"，又形同一个
   * **"这次请求没花钱"的零点声明**（契约 §6 特别点名：零点声明比不给更糟）。
   *
   * 所以缺 prompt 时按恒等式**从 total 反推** input：这样桶和永远自洽、
   * `totalTokens` 这个锚点仍是上游原值，不会丢测量。
   */
  const totalRaw = Number(raw.total_tokens ?? 0) || 0;
  let input;
  if (!hasPrompt && totalRaw > 0) {
    input = Math.max(0, totalRaw - output - cacheRead - cacheWrite);
  } else {
    // 上游若直接给了未命中计数（DeepSeek 原生 prompt_cache_miss_tokens），优先采信它 ——
    // 但只在与另外两个桶**自洽**（相加等于 prompt_tokens）时才采信，避免上游漏报时倒推。
    const miss = Number(raw.prompt_cache_miss_tokens);
    const missSelfConsistent = Number.isFinite(miss) && miss >= 0
      && miss + cacheRead + cacheWrite === promptTokens;
    input = missSelfConsistent ? miss : Math.max(0, promptTokens - cacheRead - cacheWrite);
  }
  const total = totalRaw || input + output + cacheRead + cacheWrite;
  const reasoning = Number(raw.completion_tokens_details?.reasoning_tokens ?? raw.reasoning_tokens ?? 0) || 0;
  const usage = { inputTokens: input, outputTokens: output, totalTokens: total };
  if (cacheRead > 0) usage.cacheReadTokens = cacheRead;
  if (cacheWrite > 0) usage.cacheWriteTokens = cacheWrite;
  if (reasoning > 0) usage.reasoningTokens = reasoning;
  return usage;
}

/** OpenAI finish_reason → dsh FinishReason。 */
export function mapFinishReason(reason, sawToolCall, sawContent) {
  switch (reason) {
    case 'tool_calls':
    case 'function_call':
      return { kind: 'tool-calls' };
    case 'length':
      return { kind: 'max-tokens' };
    case 'content_filter':
      return { kind: 'error', failure: { message: '上游以 content_filter 结束本次回复', code: CODE.INVALID } };
    case 'stop':
      if (sawToolCall) return { kind: 'tool-calls' };
      // 与内置适配器同一判定：stop 但一个块都没有 = 空回复，属于错误而不是成功
      if (!sawContent) return { kind: 'error', failure: { message: '上游回复结束但没有任何内容', code: CODE.EMPTY } };
      return { kind: 'stop' };
    default:
      if (sawToolCall) return { kind: 'tool-calls' };
      if (!sawContent) {
        return { kind: 'error', failure: { message: '上游回复结束但没有任何内容', code: CODE.EMPTY } };
      }
      return { kind: 'stop' };
  }
}

/** 把 dsh 的内容块数组拍成纯文本。 */
function textOf(blocks) {
  if (typeof blocks === 'string') return blocks;
  if (!Array.isArray(blocks)) return '';
  return blocks.filter((b) => b && b.type === 'text').map((b) => b.text || '').join('');
}

/**
 * 图片缓存键。
 *
 * 长会话里**同一张图会在每一轮被重新带上**：dsh 的历史包含图片块，适配器每次
 * 组包都会拿到同一个 `ImageAttachmentRef`。不缓存的话，每一轮都要重新读盘 +
 * base64 编码（截图动辄几 MB），既费 CPU 又产生大量临时字符串。
 *
 * 键里带上体积与尺寸：附件 id 理论上一一对应内容，但元数据能让"同 id 不同图"
 * 这种异常情形直接判为未命中，不会把旧图发给模型。
 */
function imageCacheKey(ref) {
  return `${ref?.attachmentId || ''}\u0000${ref?.mediaType || ''}\u0000${ref?.bytes ?? ''}`
    + `\u0000${ref?.width ?? ''}\u0000${ref?.height ?? ''}`;
}

/**
 * tool 消息暂存图片用的私有键。
 *
 * 用 Symbol 而不是普通字符串字段：`JSON.stringify` 会**自动忽略** Symbol 键，
 * 所以哪怕有人漏了 {@link collectToolImages} 直接序列化，也不会把内部字段
 * 漏给上游（普通字段会变成 illegal property，上游可能直接 400）。
 * 另外它不会与 OpenAI 的任何既有字段撞名。
 */
const TOOL_IMAGES = Symbol('workbuddy.toolImages');

/**
 * 把 tool 消息里暂存的图片**搬**成一条合成 user 消息。
 *
 * ## 为什么不能直接塞进 tool 消息
 *
 * OpenAI 的 `role:'tool'` 消息 `content` 只有字符串一种合法形状。图片要发出去
 * 只能借 `role:'user'` 的多段内容 —— 这正是 pi-ai 的做法
 * （`pi-ai-openai-completions.js:1062-1122`：走完一串 toolResult 后，若其中有图，
 * 就补一条 `{role:'user', content:[{type:'text',text:'Attached image(s) from tool result:'}, ...image_urls]}`）。
 *
 * ## 插在哪
 *
 * **紧跟在那一串 tool 消息之后**，而不是整个请求的末尾。agent 循环里上一轮
 * 往往是「assistant(tool_calls) → tool(结果) → 下一轮」，图若被挪到末尾就会
 * 跟当前这一问混在一起，模型会把"上一轮看到的截图"当作"这一问的附件"。
 *
 * ## 非视觉模型
 *
 * 不在这里判断：桥侧 {@link degradeImagesForModel} 会把 `image_url` 换成文字占位
 * 并记账，比在这里静默丢掉更容易解释（面板能看到 "图片被忽略" 的次数）。
 *
 * @param {object[]} messages 已净化的 wire 消息
 * @returns {Promise<object[]>} 插好合成消息的新数组（不改动入参）
 */
async function collectToolImages(messages) {
  const out = [];
  /** 当前这串连续 tool 消息累积的图片（Promise 数组，保持出现顺序）。 */
  let pending = [];

  const flush = async () => {
    if (!pending.length) return;
    const urls = (await Promise.all(pending)).filter((url) => typeof url === 'string' && url);
    pending = [];
    if (!urls.length) return;
    out.push({
      role: 'user',
      content: [
        { type: 'text', text: 'Attached image(s) from tool result:' },
        ...urls.map((url) => ({ type: 'image_url', image_url: { url } })),
      ],
    });
  };

  for (const message of messages) {
    const images = message?.[TOOL_IMAGES];
    if (Array.isArray(images) && images.length) {
      // 摘掉私有键：Symbol 虽然不会被序列化，但留着会让对象形状不干净
      const rest = { ...message };
      delete rest[TOOL_IMAGES];
      out.push(rest);
      pending.push(...images);
      continue;
    }
    if (message?.role !== 'tool') await flush();  // 这串 tool 结束了，先把图发出去
    out.push(message);
  }
  await flush();
  return out;
}

/**
 * 一条 dsh 消息 → 一条 OpenAI wire 消息。
 *
 * @param {object} message dsh Message（system/developer/user/assistant/tool）
 * @param {(ref: object) => Promise<string|null>} resolveImage 图片引用 → data URL
 */
/**
 * wire 层净化：把历史里"上游一定会拒绝"的消息剔掉。
 *
 * dsh 侧的历史可能包含：
 *   - 空的助手消息（上一轮失败/中断留下的占位）→ 上游对 `content:null` 且无
 *     tool_calls 的助手轮态度不一，有的直接 400；
 *   - 孤儿 tool 结果（没有对应的 assistant.tool_calls 声明）→ OpenAI schema 要求
 *     每个 tool 消息必须能对上一次 tool_call_id，否则 400。
 * 两类都只影响"能不能发出去"，剔掉不改变语义（它们本来就没有内容）。
 */
function sanitizeWire(messages) {
  const kept = [];
  const declaredCallIds = new Set();
  for (const message of messages) {
    if (message.role === 'assistant') {
      /*
       * ⚠️ "有内容"的判据必须同时认**字符串**与**多段数组**。
       *
       * 原先只判 `typeof content === 'string'`。而助手消息一旦带图，content 就是
       * `[{type:'text'},{type:'image_url'}]` 这种数组 —— 被这里判成"空助手轮"
       * **整条丢掉**：不光丢图，连文字也一起没了（实测：助手轮直接从历史里消失，
       * 表现为模型"忘了自己刚说过什么"）。
       *
       * 数组形态要求至少有一个真有内容的段（text 非空，或有 image_url）。
       */
      const c = message.content;
      const hasText = (typeof c === 'string' && c.length > 0)
        || (Array.isArray(c) && c.some((p) => (
          (p?.type === 'text' && typeof p.text === 'string' && p.text.length > 0)
          || p?.type === 'image_url'
        )));
      const hasCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0;
      if (!hasText && !hasCalls) continue; // 空的助手轮：丢掉
      if (hasCalls) for (const call of message.tool_calls) declaredCallIds.add(String(call.id));
      kept.push(message);
      continue;
    }
    if (message.role === 'tool') {
      if (!declaredCallIds.has(String(message.tool_call_id))) continue; // 孤儿工具结果：丢掉
      kept.push(message);
      continue;
    }
    kept.push(message);
  }
  return kept;
}

async function toWireMessage(message, resolveImage) {
  const role = message.role === 'developer' ? 'system' : message.role;
  const blocks = Array.isArray(message.content) ? message.content : [];

  if (role === 'tool') {
    const parts = [];
    /*
     * ⚠️ tool 结果里的**图片块**也必须带出去（2026-11-08 修）。
     *
     * 原先这里只收 `type === 'text'`，`type === 'image'` 被**静默丢弃**。
     * 而 dsh 的 `read_image`（`@deepseek-ai/dsh-tool-fs`）返回的正是两段：
     *   [{type:'text', text:'<path>…</path>\n<type>image</type>\n<content>…' },
     *    {type:'image', attachment:{…}}]
     * 于是模型只收到一句"这里有一张 png，720x240"，**图本身没了** ——
     * 表现是"模型看不见图却硬答"，或直接说读不到；全程不报错。
     * 同一族的洞此前只修了 user / assistant 两侧，tool 侧漏了。
     *
     * OpenAI wire 里 tool 消息的 content 只能是字符串，图**塞不进去**
     * （实测：桥接受 `content:[{type:'text'},{type:'image_url'}]` 的 tool 消息，
     * 但那是非标形状，其它兼容端点会 400）。所以按 pi-ai 的做法：
     * tool 消息只留文字，随后**追加一条合成的 user 消息**统一携带这些图。
     * 合成消息由 {@link collectToolImages} 在「这一串 tool 结果之后」插入
     * （不是挪到请求末尾 —— 那样上一轮的截图会被当成这一问的附件）。
     */
    const imageRefs = [];
    for (const block of blocks) {
      if (block?.type === 'text') parts.push(block.text || '');
      else if (block?.type === 'image' && block.offloaded !== true) {
        imageRefs.push(resolveImage(block.attachment).catch(() => null));
      }
    }
    const out = {
      role: 'tool',
      tool_call_id: String(message.toolCallId || ''),
      content: parts.join('') || '(no output)',
    };
    // 非标准字段，只在本地传递：进入 payload 前会被 collectToolImages 摘掉。
    if (imageRefs.length) out[TOOL_IMAGES] = imageRefs;
    return out;
  }

  if (role === 'assistant') {
    const textParts = [];
    const toolCalls = [];
    /*
     * ⚠️ 助手消息里的**图片块**也要带上（2026-10-13 修）。
     *
     * 原先这里只处理 `text` 与 `tool-call`，`image` 块被**静默丢掉**。
     * 影响的是「模型自己产出过图（截图/绘图）后、用户下一轮追问」：
     * 历史被重发时图没了 → 模型只能凭记忆答，或直接说"我看不到那张图"。
     * 与 user 侧同因：丢了不报错，只是"看不见"。
     *
     * 注意 assistant 的 content 允许为 `null`（只有 tool_calls 时），
     * 所以"有图"时必须换成数组形态，不能仍走 `content: null`。
     */
    const imageRefs = [];
    for (const block of blocks) {
      if (block?.type === 'text') textParts.push(block.text || '');
      else if (block?.type === 'tool-call') {
        toolCalls.push({
          id: String(block.id || ''),
          type: 'function',
          function: { name: String(block.name || ''), arguments: String(block.arguments ?? '{}') },
        });
      } else if (block?.type === 'image' && block.offloaded !== true) {
        imageRefs.push(resolveImage(block.attachment).catch(() => null));
      }
      // reasoning 块不回灌：兼容端点对 reasoning 字段的接受度不一致，上游也不需要。
    }
    // 多图并行解析（顺序由 Promise.all 保证与块顺序一致）：串行读盘时每张图
    // 的 I/O 会叠加进"开始回答前"的等待里。
    const imageParts = (await Promise.all(imageRefs))
      .filter(Boolean)
      .map((url) => ({ type: 'image_url', image_url: { url } }));
    const text = textParts.join('');
    if (imageParts.length) {
      // 多段内容：文字在前、图在后（与 user 侧同序，读起来自然）
      const content = [...(text ? [{ type: 'text', text }] : []), ...imageParts];
      const out = { role: 'assistant', content };
      if (toolCalls.length) out.tool_calls = toolCalls;
      return out;
    }
    const out = { role: 'assistant', content: text || null };
    if (toolCalls.length) out.tool_calls = toolCalls;
    return out;
  }

  // system / user：带图片时走 OpenAI 的多段内容数组
  const hasImage = blocks.some((b) => b?.type === 'image' && b.offloaded !== true);
  if (!hasImage) return { role, content: textOf(blocks) };

  // 并行解析，输出顺序仍与块顺序一致（文字/图片交错时不会乱序）。
  const parts = (await Promise.all(blocks.map(async (block) => {
    if (block?.type === 'text' && block.text) return { type: 'text', text: block.text };
    if (block?.type === 'image') {
      const url = await resolveImage(block.attachment).catch(() => null);
      return url
        ? { type: 'image_url', image_url: { url } }
        : { type: 'text', text: '[图片：无法读取该附件]' };
    }
    return null;
  }))).filter(Boolean);
  if (!parts.length) parts.push({ type: 'text', text: '' });
  return { role, content: parts };
}

/** dsh 工具表 → OpenAI tools；toolHistory 里的动态新增一并带上。 */
export function toWireTools(options) {
  const byName = new Map();
  const add = (tool) => {
    if (!tool || typeof tool.name !== 'string' || !tool.name || byName.has(tool.name)) return;
    byName.set(tool.name, {
      type: 'function',
      function: {
        name: tool.name,
        description: typeof tool.description === 'string' ? tool.description : '',
        parameters: tool.parameters && typeof tool.parameters === 'object'
          ? tool.parameters
          : { type: 'object', properties: {} },
      },
    });
  };
  for (const tool of options.tools || []) add(tool);
  for (const update of options.toolHistory?.updates || []) {
    for (const tool of update.additions || []) add(tool);
  }
  return [...byName.values()];
}

/**
 * SSE 增量解析器：把上游的 `data:` 行喂进来，产出 dsh 的流块。
 *
 * 状态机与内置适配器一致：块索引按**出现顺序**分配，每个块先 block-start、
 * 期间发增量、收尾时 block-end 携带完整内容。
 */
class StreamTranslator {
  constructor() {
    this.nextIndex = 0;
    this.text = null;
    this.reasoning = null;
    this.tools = new Map(); // wire tool index → { index, id, name, args }
    this.order = [];
    this.usage = null;
    this.finishReason = undefined;
    this.sawToolCall = false;
    /**
     * 流内错误帧（`data: {"error":{…}}`）。
     *
     * OpenAI 兼容网关表达「这一轮出错」的方式就是这样发一帧 `error` 再 `[DONE]`；
     * 本项目自己的桥在「上游流中途断了」时也补发同一形状（见 bridge 的
     * `upstream stream interrupted before completion`）。
     *
     * 这一帧**没有 `choices`**。原实现的 `pushLine` 只认 `choices`，于是它被
     * 静默忽略；只要此前吐过内容，`finish()` 里的 `mapFinishReason(undefined, …)`
     * 就返回 `stop` —— 用户看到半截回答、dsh 认为成功、不会重试。
     */
    this.error = null;
  }

  get sawContent() {
    return this.text !== null || this.reasoning !== null || this.sawToolCall;
  }

  /** 解析一行 `data: {...}`；返回本次新增的块数组。 */
  pushLine(line) {
    const out = [];
    const trimmed = line.trim();
    if (!trimmed.startsWith('data:')) return out;
    const body = trimmed.slice(5).trim();
    if (!body || body === '[DONE]') return out;
    let frame;
    try { frame = JSON.parse(body); } catch { return out; }
    if (frame.usage) this.usage = frame.usage;
    /*
     * 错误帧必须**先于 choices 判断**接住：OpenAI 兼容网关与本地桥都用
     * `{"error":{…}}`（有的还带 `type:"error"`）表达流内失败，而这一帧没有
     * `choices`。原先直接 `if (!choice) return out` 会把它吞掉，使断流变成
     * 「正常 stop」（见构造函数里 `this.error` 的说明）。
     */
    if (frame.error && typeof frame.error === 'object') {
      const err = frame.error;
      const message = (typeof err.message === 'string' && err.message)
        || (typeof frame.message === 'string' && frame.message)
        || (typeof err.type === 'string' && err.type)
        || '上游在流中途报错';
      const upstreamCode = err.code ?? frame.code;
      this.error = {
        message: upstreamCode !== undefined && upstreamCode !== null && String(upstreamCode)
          ? `${message}（code ${upstreamCode}）`
          : message,
      };
      return out;
    }
    const choice = frame.choices?.[0];
    if (!choice) return out;
    const delta = choice.delta || {};

    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length) {
      if (!this.reasoning) {
        this.reasoning = { index: this.nextIndex++, text: '' };
        this.order.push({ kind: 'reasoning', index: this.reasoning.index });
        out.push({ type: 'block-start', index: this.reasoning.index, blockType: 'reasoning' });
      }
      this.reasoning.text += delta.reasoning_content;
      out.push({ type: 'reasoning-delta', index: this.reasoning.index, text: delta.reasoning_content });
    }

    if (typeof delta.content === 'string' && delta.content.length) {
      if (!this.text) {
        this.text = { index: this.nextIndex++, text: '' };
        this.order.push({ kind: 'text', index: this.text.index });
        out.push({ type: 'block-start', index: this.text.index, blockType: 'text' });
      }
      this.text.text += delta.content;
      out.push({ type: 'text-delta', index: this.text.index, text: delta.content });
    }

    for (const call of delta.tool_calls || []) {
      const wireIndex = Number.isInteger(call.index) ? call.index : 0;
      let entry = this.tools.get(wireIndex);
      if (!entry) {
        entry = { index: this.nextIndex++, id: '', name: '', args: '' };
        this.tools.set(wireIndex, entry);
        this.sawToolCall = true;
        this.order.push({ kind: 'tool-call', index: entry.index });
        out.push({ type: 'block-start', index: entry.index, blockType: 'tool-call' });
      }
      if (call.id) entry.id = String(call.id);
      if (!entry.id) entry.id = `call_${wireIndex}`;
      if (call.function?.name) entry.name += String(call.function.name);
      const argsDelta = call.function?.arguments;
      if (typeof argsDelta === 'string' && argsDelta.length) {
        entry.args += argsDelta;
        out.push({
          type: 'tool-call-delta',
          index: entry.index,
          id: entry.id,
          ...(entry.name ? { name: entry.name } : {}),
          argumentsDelta: argsDelta,
        });
      }
    }

    if (choice.finish_reason) this.finishReason = choice.finish_reason;
    return out;
  }

  /** 收尾：按开启顺序补 block-end，再补 usage 与 finish。 */
  finish() {
    const out = [];
    for (const { kind, index } of this.order) {
      if (kind === 'text' && this.text) out.push({ type: 'block-end', index, block: { type: 'text', text: this.text.text } });
      else if (kind === 'reasoning' && this.reasoning) out.push({ type: 'block-end', index, block: { type: 'reasoning', text: this.reasoning.text } });
      else if (kind === 'tool-call') {
        for (const entry of this.tools.values()) {
          if (entry.index !== index) continue;
          out.push({
            type: 'block-end',
            index,
            block: { type: 'tool-call', id: entry.id, name: entry.name, arguments: entry.args || '{}' },
          });
        }
      }
    }
    const usage = mapUsage(this.usage);
    if (usage) out.push({ type: 'usage', usage });
    if (this.error) {
      // 流内错误：已吐出的块照常收尾（上面已补 block-end），但这一轮**不是成功**。
      out.push({
        type: 'finish',
        reason: { kind: 'error', failure: { message: this.error.message, code: classifyError(this.error.message) } },
      });
      return out;
    }
    out.push({ type: 'finish', reason: mapFinishReason(this.finishReason, this.sawToolCall, this.sawContent) });
    return out;
  }
}

/**
 * workbuddy 适配器（普通对象，不需要继承 dsh 的 LlmAdapter 抽象类）。
 */
export class WorkBuddyAdapter {
  /**
   * @param {object} options
   * @param {string} options.provider provider 路由名
   * @param {string} options.displayName 模型选择器里显示的名字
   * @param {import('./bridge.mjs').BridgeClient} options.client
   * @param {() => Promise<import('./bridge.mjs').BridgeClient>} [options.ensureReady] 取用前保证桥在跑
   * @param {(ref: object) => Promise<string|null>} [options.resolveImage]
   * @param {(message: string, detail?: unknown) => void} [options.log]
   * @param {{ allow?: string[], deny?: string[] }} [options.filter] 模型允许/排除清单
   * @param {{ maxTokens?: number, temperature?: number, reasoningEffort?: string }} [options.defaults]
   *   agent 链路的默认请求参数：调用方没显式给时用这里的值下发。undefined 的字段
   *   完全不下发（交给上游默认）—— 不同模型对 reasoning_effort 接受度不同，不猜。
   */
  constructor(options) {
    this.provider = options.provider;
    this.displayName = options.displayName;
    this.client = options.client;
    this.ensureReady = options.ensureReady || (async () => this.client);
    this.resolveImage = options.resolveImage || (async () => null);
    this.log = options.log || (() => {});
    /**
     * dsh 保存的「默认模型选择」读取器（`agentDefaultModel.currentSelection()`）。
     * 只用于两件事：把**已保存的旧档位**临时加回可选列表（避免升级后
     * `UNSUPPORTED_REASONING_EFFORT` 直接拒绝），以及在目录里保留当前模型。
     */
    this.getDefaultSelection = typeof options.getDefaultSelection === 'function'
      ? options.getDefaultSelection
      : () => null;
    /** 对话 TRANSPORT 失败时回调（宿主端用来作废「桥活着」的短 TTL 缓存）。 */
    this.onTransportFailure = options.onTransportFailure || (() => {});
    this.filter = {
      allow: Array.isArray(options.filter?.allow) ? options.filter.allow.map(String) : [],
      deny: Array.isArray(options.filter?.deny) ? options.filter.deny.map(String) : [],
      hideAll: options.filter?.hideAll === true,
      includeUnofficial: options.filter?.includeUnofficial === true,
    };
    /** 构造时的过滤器：面板点「恢复全部」时回到这份配置意图（含 deny）。 */
    this.configFilter = {
      allow: [...this.filter.allow],
      deny: [...this.filter.deny],
      hideAll: this.filter.hideAll,
      includeUnofficial: this.filter.includeUnofficial,
    };
    this.defaults = options.defaults || {};
    /**
     * 面板为**每个模型**单独设置的上下文预算（`{ [modelId]: tokens }`）。
     * 没有条目 = 跟随桥目录里的官方默认；dsh 的适配器契约只有一个
     * `contextWindow`，但那是**每模型**解析的，所以可以按模型给不同的值。
     */
    this.contextWindows = normalizeContextWindows(options.contextWindows);
    /**
     * 每个模型自己的默认参数（`{ [modelId]: { temperature, maxTokens, reasoningEffort } }`）。
     * 优先级：调用方显式 > 该模型默认 > 全局配置默认 > 不发。
     */
    this.modelParams = {};
    /**
     * 空闲看门狗（毫秒，0 = 关）。**只看"多久没数据"，不看总时长** ——
     * 长回答该等多久等多久，这里只抓"上游卡住不吐字"的场景。
     * 默认关：与项目红线「不加默认上游超时」一致，需要的人显式打开。
     */
    this.streamIdleTimeoutMs = Number(options.streamIdleTimeoutMs) > 0
      ? Number(options.streamIdleTimeoutMs)
      : 0;
    this.catalogTtlMs = options.catalogTtlMs ?? 60_000;
    /** 目录缓存，避免每次模型选择都打一次桥。 */
    this.catalogCache = { at: 0, models: [] };
    /** 在飞的目录请求：并发调用共用同一次桥往返。 */
    this.catalogInflight = null;
    /** 单调序号：invalidate() 之后，旧请求的结果不许覆盖新缓存。 */
    this.catalogSeq = 0;
    this.catalogAppliedSeq = 0;
    /** 最近一次目录请求的刷新结果（`staleMs>0` = 刷新失败、退回旧缓存）。 */
    this.lastRefresh = { refresh: false, staleMs: 0, at: 0 };
    /** 最近一次目录错误的文本，给面板显示。 */
    this.catalogError = '';

    /**
     * 图片 data URL 缓存（同一附件跨轮次复用）。
     *
     * 双上限：条数防止小图无限堆积，字符数防止几张超大截图吃光内存。
     * `imageInflight` 让"同一张图在一条消息里出现两次"也只读一次盘。
     */
    this.imageCache = new Map();
    this.imageCacheChars = 0;
    this.imageCacheMaxEntries = Math.max(1, Number(options.imageCacheMaxEntries) || 64);
    this.imageCacheMaxChars = Math.max(0, Number(options.imageCacheMaxChars) || 48 * 1024 * 1024);
    this.imageInflight = new Map();
  }

  /** 注册时**同步**调用：不能有 I/O。 */
  providerInfo(provider) {
    return { id: provider, name: this.displayName };
  }

  /**
   * 声明「本路由不做图片计价」——**必须存在，不能省略**。
   *
   * dsh 的 `llm.imageRequestPricing(provider, model)` 只对 *适配器本身* 做了可选链
   * （`this.adapters.get(provider)?.adapter.imageRequestPricing(provider, model)`），
   * 对**方法**没有：适配器注册上了但没这个方法，就是
   * `TypeError: ...imageRequestPricing is not a function`。
   *
   * 触发点很具体：**压缩上下文（compact）**要重建历史并按图片计价，于是走这条路径；
   * 平时的纯文本对话不碰它，所以只有 compact 才炸。0.2.1-rc.2 的三处调用点仍无判空。
   *
   * 契约文档（`docs/dsh-llm-adapter-contract.md:892-898`）说「纯文本端点**省略**它即可」，
   * 与运行时的实际行为不一致 —— 按运行时的要求来：返回 `undefined` 表示不声明计价，
   * 由 token meter 退回中性估算，正是我们想要的。
   *
   * 同步、无 I/O（契约要求）；桥这边的目录是异步的，这里也**不能**去查。
   */
  imageRequestPricing() {
    return undefined;
  }

  /**
   * 图片请求尺寸投影：**不可省略**，原因同上（dsh 对方法不做判空）。
   *
   * 预算与 DSH 0.4 给自定义 OpenAI 兼容路由的默认值一致（见 `imageRequestTargetFor`）；
   * 真正的缩放/转码由 dsh 的 `attachments.readImageRequest()` 完成，适配器不再原样
   * 透传长截图，避免上游网关拒绝。
   *
   * 字段形状（0.3.0-rc.2 起）：`{ width, height, maxImageBytes, imageTargetBytes }`。
   */
  imageRequestTarget(_provider, _model, image) {
    return imageRequestTargetFor(image);
  }

  providerRetryPolicy() {
    return {
      mode: 'normal',
      maxRetries: 2,
      retryableCodes: [CODE.RATE_LIMIT, CODE.SERVER, CODE.TRANSPORT, CODE.TIMEOUT],
      initialDelayMs: 600,
      maxDelayMs: 10_000,
      jitterRatio: 0.2,
    };
  }

  /** 真正打一次桥的目录请求；`seq` 保证乱序返回时旧结果不会覆盖新结果。 */
  #fetchCatalog({ refresh = false, signal } = {}) {
    const seq = ++this.catalogSeq;
    const promise = (async () => {
      const client = await this.ensureReady();
      const payload = await client.models({ all: true, refresh, signal });
      const data = Array.isArray(payload?.data) ? payload.data : [];
      if (seq > this.catalogAppliedSeq) {
        this.catalogAppliedSeq = seq;
        this.catalogCache = { at: Date.now(), models: data };
        /*
         * 桥在"强制刷新失败、退回旧缓存"时会带 `staleMs`（缓存有多旧）。
         * 面板必须能说出"这次刷新没成功、你看到的是 N 分钟前的目录" ——
         * 旧实现把它丢掉，刷新失败看起来和成功一模一样。
         */
        this.lastRefresh = {
          refresh: refresh === true,
          staleMs: Number(payload?.staleMs) > 0 ? Number(payload.staleMs) : 0,
          at: Date.now(),
        };
        this.catalogError = '';
      }
      return data;
    })();
    // 失败只记录，不制造未处理的 rejection（后台刷新没人 await）。
    promise.catch((error) => {
      if (seq > this.catalogAppliedSeq) this.catalogError = String(error?.message || error);
    });
    return promise;
  }

  /**
   * 发起/复用在飞目录请求。
   *
   * 显式 `refresh` 必须真的强制刷新：若此刻在飞的是后台刷新，等它结束后
   * 再发一次 `refresh=1`，不能把"用户点了刷新"悄悄降级成普通读取。
   */
  #startCatalogFetch({ refresh = false, signal } = {}) {
    const inflight = this.catalogInflight;
    if (inflight) {
      if (!refresh || inflight.refresh) return inflight.promise;
      return inflight.promise.catch(() => {}).then(() => this.#startCatalogFetch({ refresh: true, signal }));
    }
    const entry = { refresh, promise: null };
    entry.promise = this.#fetchCatalog({ refresh, signal }).finally(() => {
      if (this.catalogInflight === entry) this.catalogInflight = null;
    });
    this.catalogInflight = entry;
    return entry.promise;
  }

  /**
   * 后台刷新目录：失败只记在 `catalogError`，不打断调用方。
   *
   * 为什么需要：目录过期（默认 60s）时旧实现会让**下一次模型调用**在组包前
   * 串行等一次桥往返。桥本机虽快，但桥可能刚重启、或正被面板刷新占着 ——
   * 这段等待直接变成用户感知的"模型卡住不开始回答"。旧目录本来就能用，
   * 先返回、后台换新即可。
   */
  #backgroundRefresh() {
    this.#startCatalogFetch({ refresh: false }).catch((error) => {
      this.log('model catalog background refresh failed', String(error?.message || error));
    });
  }

  /**
   * 拉取桥的目录。
   *
   * - 缓存新鲜 → 直接返回；
   * - 缓存过期 → **立刻返回旧目录**，后台刷新（stale-while-revalidate）；
   * - 没有缓存（冷启动）→ 阻塞一次（模型选择器不能空着）。
   *
   * `refresh: true` 是显式刷新（面板「刷新目录」），始终阻塞并强制重取。
   */
  async catalog({ refresh = false, signal } = {}) {
    if (refresh) return this.#startCatalogFetch({ refresh: true, signal });
    const cached = this.catalogCache.models;
    if (cached.length) {
      if (Date.now() - this.catalogCache.at < this.catalogTtlMs) return cached;
      this.#backgroundRefresh();
      return cached;
    }
    return this.#startCatalogFetch({ refresh: false, signal });
  }

  /**
   * 启动预热：把首次模型调用/选择器要等的目录请求挪到后台。
   * 返回 promise 方便测试与需要等待的调用方，失败不会抛给调用方。
   */
  warmup() {
    if (this.catalogCache.models.length
      && Date.now() - this.catalogCache.at < this.catalogTtlMs) {
      return Promise.resolve(this.catalogCache.models);
    }
    const task = this.#startCatalogFetch({ refresh: false });
    task.catch(() => {});
    return task;
  }

  /** 失效缓存（面板里「刷新目录」/ 启停桥之后调用）。 */
  invalidate() {
    // 冻结在飞请求的写入权：桥重启后，重启前发出的目录请求即使晚到也不能
    // 把旧进程的目录重新灌回来。
    this.catalogAppliedSeq = this.catalogSeq;
    this.catalogInflight = null;
    this.catalogCache = { at: 0, models: [] };
  }

  #storeImage(key, dataUrl) {
    if (!dataUrl || dataUrl.length > this.imageCacheMaxChars) return;
    const previous = this.imageCache.get(key);
    if (previous !== undefined) this.imageCacheChars -= previous.length;
    else if (this.imageCache.size >= this.imageCacheMaxEntries) {
      const [oldestKey, oldestUrl] = this.imageCache.entries().next().value;
      this.imageCache.delete(oldestKey);
      this.imageCacheChars -= oldestUrl.length;
    }
    this.imageCache.set(key, dataUrl);
    this.imageCacheChars += dataUrl.length;
    while (this.imageCacheChars > this.imageCacheMaxChars && this.imageCache.size > 1) {
      const [oldestKey, oldestUrl] = this.imageCache.entries().next().value;
      this.imageCache.delete(oldestKey);
      this.imageCacheChars -= oldestUrl.length;
    }
  }

  /**
   * 带缓存的图片解析：同一附件只读盘 + 编码一次，并发请求共用同一个在飞 promise。
   * 返回 null 的解析结果不缓存（附件可能下一轮才写入完成）。
   */
  async resolveImageCached(ref) {
    if (!ref?.attachmentId) return null;
    const key = imageCacheKey(ref);
    const cached = this.imageCache.get(key);
    if (cached !== undefined) {
      // 命中即刷新 LRU 次序
      this.imageCache.delete(key);
      this.imageCache.set(key, cached);
      return cached;
    }
    const inflight = this.imageInflight.get(key);
    if (inflight) return inflight;
    const task = (async () => {
      const dataUrl = await this.resolveImage(ref).catch(() => null);
      if (dataUrl) this.#storeImage(key, dataUrl);
      return dataUrl;
    })();
    this.imageInflight.set(key, task);
    try {
      return await task;
    } finally {
      this.imageInflight.delete(key);
    }
  }

  /**
   * 运行时更新模型过滤器（面板勾选"在 dsh 中显示"时调用）。
   *
   * 为什么不重建适配器：adapter 已注册进 dsh 的 llm 路由，重建意味着解绑重绑
   * （模型选择器会闪断）。过滤只影响 listModels 的输出，改一个字段就够。
   * allow 语义是"只显示勾选的"（空 = 全显示），与配置文件里的 modelAllow 一致。
   */
  setFilter(filter) {
    /*
     * `deny` **不随面板勾选消失**：它是配置文件（modelDeny）表达的排除意图，
     * 面板只表达"显示哪些"。旧实现整体替换 filter，于是用户在面板保存一次
     * 显示设置，配置里的 deny 就被清空 —— 被排除的模型重新出现在选择器里，
     * 而界面上没有任何地方提示这件事。
     */
    this.filter = {
      allow: Array.isArray(filter?.allow) ? filter.allow.map(String) : this.filter.allow,
      deny: Array.isArray(filter?.deny) ? filter.deny.map(String) : this.filter.deny,
      hideAll: filter?.hideAll === true,
      includeUnofficial: typeof filter?.includeUnofficial === 'boolean'
        ? filter.includeUnofficial
        : this.filter.includeUnofficial === true,
    };
  }

  /**
   * 运行时更新**每模型**的上下文预算（面板详情里拖动后即时生效）。
   *
   * 条目缺失 = 跟随桥目录里的值（官方默认或 `.env`）。目录本身不需要重取：
   * 它只是元数据，下一次 listModels/resolveModel 会用新预算重新映射；
   * 宿主收到 adapters-updated 后会重新解析每个模型的容量。
   */
  setContextWindows(map) {
    this.contextWindows = normalizeContextWindows(map);
  }

  /** 当前生效的每模型上下文预算快照。 */
  contextWindowsSnapshot() {
    return { ...this.contextWindows };
  }

  /** 运行时更新「每模型默认参数」（面板保存后即时生效，无需重建适配器）。 */
  setModelParams(map) {
    this.modelParams = map && typeof map === 'object' && !Array.isArray(map) ? map : {};
  }

  /** 当前生效的每模型默认参数快照。 */
  modelParamsSnapshot() {
    return { ...(this.modelParams || {}) };
  }

  /** 回到构造时的配置过滤器（面板「恢复全部」/ 未设置偏好时使用）。 */
  resetFilter() {
    this.filter = { ...this.configFilter, allow: [...this.configFilter.allow], deny: [...this.configFilter.deny] };
  }

  /** 当前生效的过滤器快照（面板展示"哪些是配置排除的"用）。 */
  filterSnapshot() {
    return { ...this.filter, allow: [...this.filter.allow], deny: [...this.filter.deny] };
  }

  /** 模型选择器看到的目录。 */
  async listModels(provider = this.provider) {
    let catalog;
    try {
      catalog = await this.catalog();
    } catch (error) {
      this.catalogError = String(error?.message || error);
      throw error;
    }
    // 当前 dsh 默认模型即使属于"官方目录外"，也要留在清单里 —— 否则用户
    // 打开选择器找不到自己正在用的模型，只能去改配置文件。
    const saved = this.#savedSelection();
    const keep = saved && saved.provider === provider && typeof saved.model === 'string'
      ? [saved.model]
      : [];
    return toAdapterModels(catalog, {
      ...this.filter,
      keep,
      contextWindows: this.contextWindows,
    }).map((m) => ({
      provider,
      id: m.id,
      name: m.name,
      // 选择器里唯一能看到"这个模型多大 / 多贵 / 吃不吃图"的地方：
      // dsh 的 LlmModelInfo 只带 id/name/description/inputModalities。
      ...(m.description ? { description: m.description } : {}),
      ...(m.inputModalities ? { inputModalities: m.inputModalities } : {}),
    }));
  }

  #savedSelection() {
    try {
      const selection = this.getDefaultSelection?.();
      return selection && typeof selection === 'object' ? selection : null;
    } catch {
      return null;
    }
  }

  /**
   * 单个模型的精确元数据（上下文 / 输出上限 / 推理等级）。
   *
   * reasoning 元数据的形状由 dsh 的 llm 服务校验（INVALID_MODEL_REASONING）：
   * `efforts` 每项 {id, name} 且 id 非空不重复；`defaultEffort` 必须在 efforts 里。
   * 选择器据此显示"推理等级"下拉；用户选的值经 stream(options.reasoningEffort)
   * 回到我们这里，翻成上游的 reasoning_effort（见 stream 内）。
   *
   * 档位来源分三种：
   *   1. 桥给了 `reasoning_efforts`（**每模型实测**的档位表）→ 照单全给。
   *      **显式空数组也算数**：那是桥实测"一个档都不收"（如网关暂时不接的
   *      claude-*），此时不给 reasoning 字段，选择器不显示思考强度；
   *   2. 桥老、没这个字段、但目录说支持推理 → 退回 FALLBACK_EFFORTS（低/中/高）；
   *   3. 目录没说支持推理 → 不给 reasoning 字段（发了上游可能 400，
   *      与"不猜参数"同一原则）。
   */
  async resolveModel(provider, model, signal) {
    // 传 signal：取消一次生成时，冷启动的目录请求也能一起停下（不再空等桥）。
    /*
     * 目录只是"选择器元数据"，不是模型调用本身。目录短暂失败时不能让
     * dsh 认为模型不存在 —— 退回最小元数据，真正的调用由 stream() 决定。
     * 这样桥刚重启/目录 401 的瞬间，已选模型的对话仍与原生模型一样可用。
     */
    let catalog;
    try {
      catalog = await this.catalog({ signal });
    } catch (error) {
      if (signal?.aborted) throw error;
      this.log?.('resolveModel catalog failed; using minimal model info', String(error?.message || error));
      return { provider, id: model, name: model };
    }
    const hit = catalogFind(catalog, model);
    if (!hit) return { provider, id: model, name: model };
    /*
     * 直接用单模型映射：`toAdapterModels` 会按「官方目录外（official === false）默认不进
     * dsh 选择器」把未勾选的模型过滤掉 —— 传 `[hit]` 进去得到空数组，这里拿不到元数据
     * （推理档位/上下文/图片能力全丢，已选中的目录外模型于是被当成普通纯文本模型）。
     */
    const mapped = toAdapterModel(hit, { contextWindow: this.contextWindows[hit.id] });
    let levels = Array.isArray(mapped?.reasoningEfforts)
      ? [...mapped.reasoningEfforts]
      : (mapped?.reasoning ? [...FALLBACK_EFFORTS] : []);
    /*
     * 已保存的旧档位兼容。
     *
     * 1.9.x 曾按实测表给 6 档（如 medium），而官方目录只给 low/high/max。
     * 用户升级后，dsh 的 `agent-default-model` 里可能还存着 medium；直接按
     * 官方表声明会让 dsh 在请求前抛 UNSUPPORTED_REASONING_EFFORT。这里把
     * **仅当前已保存的那个值**补回列表：能用、不改变新用户看到的官方档位，
     * 用户重新选一次后它就自然消失。
     *
     * 局限：这里只能读到 agent-default-model 的默认选择；某个旧会话自己
     * 存了表外档位时，dsh 仍会在校验阶段拒绝，需要在该会话里重选一次。
     */
    const saved = this.#savedSelection();
    const savedEffort = saved && saved.provider === provider && saved.model === model
      && typeof saved.reasoningEffort === 'string'
      ? saved.reasoningEffort
      : '';
    if (mapped?.reasoning && savedEffort && KNOWN_EFFORTS.has(savedEffort) && !levels.includes(savedEffort)) {
      levels = [...levels, savedEffort].sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
    }
    /*
     * dsh 的 resolveCall 会把这里的 `defaultMaxTokens` / `reasoning.defaultEffort`
     * **物化进请求参数**（config.maxTokens / reasoningEffort），之后 stream() 看到
     * 的就是“调用方显式给了值”。所以这里必须返回**面板保存的每模型默认值**，
     * 而不是只返回上游目录的默认；否则「保存为该模型默认」在 dsh 里会被
     * dsh 自己的物化值盖掉，界面显示已保存、实际请求却没变。
     */
    const perModel = this.modelParams?.[model] && typeof this.modelParams[model] === 'object'
      ? this.modelParams[model]
      : {};
    const configuredMaxTokens = Number(perModel.maxTokens) > 0
      ? Number(perModel.maxTokens)
      : (Number(this.defaults.maxTokens) > 0 ? Number(this.defaults.maxTokens) : 0);
    const modelMaxOutput = Number(mapped?.maxTokens) > 0 ? Number(mapped.maxTokens) : 0;
    // 用户填的上限不能超过该模型官方输出上限；超了上游会 400。这里收敛后再交给
    // dsh 物化（dsh 会把它当成调用方显式值，所以必须在这里就钳好）。
    const defaultMaxTokens = modelMaxOutput && configuredMaxTokens > modelMaxOutput
      ? modelMaxOutput
      : (configuredMaxTokens || mapped?.maxTokens);
    // defaultEffort 必须在列表里（dsh 会校验）：每模型默认 > 全局默认 > 上游默认，
    // 再退 medium/high，最后退化到最强档。
    const configuredEffort = (typeof perModel.reasoningEffort === 'string' && perModel.reasoningEffort)
      || (typeof this.defaults.reasoningEffort === 'string' && this.defaults.reasoningEffort)
      || '';
    const officialDefault = typeof mapped?.defaultReasoningEffort === 'string'
      ? mapped.defaultReasoningEffort
      : '';
    const preferredDefault = configuredEffort && levels.includes(configuredEffort)
      ? configuredEffort
      : officialDefault;
    const defaultEffort = (preferredDefault && levels.includes(preferredDefault))
      ? preferredDefault
      : (['medium', 'high'].find((e) => levels.includes(e)) || levels[levels.length - 1]);
    return {
      provider,
      id: model,
      name: mapped?.name || model,
      ...(mapped?.description ? { description: mapped.description } : {}),
      ...(mapped?.contextWindow ? { context: { contextWindow: mapped.contextWindow } } : {}),
      ...(defaultMaxTokens ? { defaultMaxTokens } : {}),
      ...(mapped?.inputModalities ? { inputModalities: mapped.inputModalities } : {}),
      ...(levels.length
        ? { reasoning: { efforts: levels.map((id) => ({ id, name: EFFORT_NAMES[id] || id })), defaultEffort } }
        : {}),
    };
  }

  /** one-generation 绑定：解析与派发之间不让配置变化串味。 */
  async prepareCall(provider, model, signal) {
    const resolved = await this.resolveModel(provider, model, signal);
    return { model: resolved, stream: (options) => this.stream(options) };
  }

  /**
   * 真正的流式调用。所有失败都以 `finish` 块收尾。
   * @param {object} options dsh GenerateOptions
   */
  async *stream(options) {
    const model = String(options.model || '');
    const signal = options.signal;
    if (!isChatModel(model)) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: `workbuddy 不接受模型 "${model}"`, code: CODE.INVALID } } };
      return;
    }

    let client;
    try {
      client = await this.ensureReady();
    } catch (error) {
      // 桥活着但登录凭据坏了时，ensureReady 会带 code=AUTH —— 别归成 TRANSPORT：
      // 那会让 dsh 自动重试两次，并提示去重启桥而不是重新登录。
      const code = error?.code === CODE.AUTH ? CODE.AUTH : CODE.TRANSPORT;
      if (code === CODE.TRANSPORT) this.onTransportFailure();
      yield { type: 'finish', reason: { kind: 'error', failure: { message: `本地桥不可用：${error?.message || error} —— ${ERROR_HINTS[code]}`, code } } };
      return;
    }

    // ── 组装 OpenAI 请求 ────────────────────────────────────────────────
    let payload;
    try {
      const messages = [];
      if (typeof options.system === 'string' && options.system.length) {
        messages.push({ role: 'system', content: options.system });
      }
      const resolveImage = (ref) => this.resolveImageCached(ref);
      // 历史消息之间没有依赖，一起组包：多图会话不必串行等每一张图读完。
      const converted = await Promise.all(
        (options.messages || []).map((message) => toWireMessage(message, resolveImage)),
      );
      messages.push(...converted);
      /*
       * 顺序是刻意的：先 sanitizeWire 剔掉孤儿 tool 结果与空助手轮，再搬图。
       * 反过来的话，一条**随后会被剔掉**的孤儿 tool 结果也会附上合成 user 消息，
       * 于是上游看到一条"凭空多出来的图片消息"，却找不到对应的 tool_call。
       */
      const sanitized = sanitizeWire(messages);
      payload = { model, messages: await collectToolImages(sanitized), stream: true };
      const tools = toWireTools(options);
      if (tools.length) payload.tools = tools;
      // 参数优先级：调用方显式给的 > 该模型自己的默认 > 插件全局默认 > 不发。
      // 刻意不用 ?? 链合并成一层：显式 undefined 与"没配"是同一件事，
      // 但显式 0（temperature=0 是合法值）必须被保留。
      const perModel = this.modelParams?.[model] && typeof this.modelParams[model] === 'object'
        ? this.modelParams[model]
        : {};
      const hasCallerTemp = typeof options.temperature === 'number';
      const temperature = hasCallerTemp
        ? options.temperature
        : (typeof perModel.temperature === 'number' ? perModel.temperature : this.defaults.temperature);
      if (typeof temperature === 'number') payload.temperature = temperature;
      const callerMax = typeof options.maxTokens === 'number' && options.maxTokens > 0;
      const maxTokens = callerMax
        ? options.maxTokens
        : (Number(perModel.maxTokens) > 0 ? Number(perModel.maxTokens) : this.defaults.maxTokens);
      // 最后一道按模型上限收敛：dsh 可能把旧的/手填的更大的值当“显式值”传进来，
      // 直接发给上游只会 400。目录还没加载时不知道上限，保持原值不猜。
      const rawHit = catalogFind(this.catalogCache.models, model);
      const modelMaxOutput = Number(rawHit?.max_output_tokens) || 0;
      const fittedMaxTokens = modelMaxOutput && typeof maxTokens === 'number' && maxTokens > modelMaxOutput
        ? modelMaxOutput
        : maxTokens;
      if (typeof fittedMaxTokens === 'number' && fittedMaxTokens > 0) payload.max_tokens = fittedMaxTokens;
      // 推理强度：选择器里用户选的（options.reasoningEffort）优先；其次该模型的
      // 默认；最后全局默认。都没有就完全不发 —— 上游对未知/无意义参数的容忍度
      // 不一，不猜（与 max_tokens/temperature 同一原则）。
      const reasoningEffort = typeof options.reasoningEffort === 'string' && options.reasoningEffort
        ? options.reasoningEffort
        : (typeof perModel.reasoningEffort === 'string' && perModel.reasoningEffort
          ? perModel.reasoningEffort
          : this.defaults.reasoningEffort);
      if (reasoningEffort) payload.reasoning_effort = reasoningEffort;
      if (Array.isArray(options.stop) && options.stop.length) payload.stop = options.stop;
    } catch (error) {
      yield { type: 'finish', reason: { kind: 'error', failure: { message: `请求组装失败：${error?.message || error}`, code: CODE.INVALID } } };
      return;
    }

    let res;
    try {
      res = await client.chat(payload, { signal });
    } catch (error) {
      const aborted = signal?.aborted === true;
      if (!aborted) this.onTransportFailure(); // 桥可能刚挂：作废「活着」缓存，下次先探测
      yield {
        type: 'finish',
        reason: aborted
          ? { kind: 'aborted', failure: { message: '已取消', code: CODE.ABORTED } }
          : { kind: 'error', failure: { message: `本地桥连接失败：${error?.message || error} —— ${ERROR_HINTS[CODE.TRANSPORT]}`, code: CODE.TRANSPORT } },
      };
      return;
    }

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let detail = text;
      let codeLabel = null;
      try {
        const parsed = JSON.parse(text);
        // 桥现在包成 { error: { message, type, code } }（上游原始字段名兜底兼容）
        detail = parsed?.error?.message || parsed?.msg || parsed?.message || text;
        const rawCode = parsed?.error?.code ?? parsed?.code;
        codeLabel = rawCode === undefined || rawCode === null ? null : String(rawCode);
      } catch { /* 非 JSON 错误体，保留原文 */ }
      const failureCode = signal?.aborted
        ? CODE.ABORTED
        : classifyError(`${detail} ${codeLabel || ''}`, res.status);
      /*
       * 错误消息要给**下一步动作**，不能只有上游原文：dsh 的界面只展示 message，
       * 用户看到 "upstream 400: the request parameters were rejected" 时无从下手。
       */
      const hint = errorHint(failureCode, detail);
      const message = `上游 ${res.status}：${String(detail || '').slice(0, 400)}`
        + `${codeLabel ? `（code ${codeLabel}）` : ''}`
        + `${hint ? ` —— ${hint}` : ''}`;
      this.log(`chat failed model=${model} status=${res.status}`, String(detail || '').slice(0, 200));
      yield {
        type: 'finish',
        reason: {
          kind: signal?.aborted ? 'aborted' : 'error',
          failure: {
            message,
            code: failureCode,
            ...(res.status ? { status: res.status } : {}),
          },
        },
      };
      return;
    }

    // ── 逐块转译并**即时** yield（不能攒到最后，否则流式就废了） ────────
    const translator = new StreamTranslator();
    const decoder = new TextDecoder();
    let tail = '';
    /*
     * ⚠️ 取 reader 必须在 try **内部**。
     *
     * `res.body` 理论上总是有 `getReader()`（`client.chat` 走 fetch，200 且
     * 有体时一定有流），但适配器的硬契约是「任何失败都以 finish 块收尾、
     * 绝不向调用方抛」。放在 try 外面时，一个不合形状的响应（替身 / 中间层 /
     * 将来换传输）会让 `getReader is not a function` 直接冒泡出去，
     * 契约当场破裂 —— 实测被打桩测试抓到。
     */
    let reader = null;
    try {
      reader = res.body.getReader();
      /*
       * 空闲看门狗：只对"读到下一块"计时。上游卡住（不回也不断）时，
       * 旧实现会永远等下去 —— dsh 一直转圈，用户只能手动取消。
       * 默认 0（关），显式配置后才启用，符合「不加默认上游超时」的红线。
       */
      const readNext = async () => {
        if (!this.streamIdleTimeoutMs) return reader.read();
        let timer = null;
        const idle = new Promise((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(`上游 ${Math.max(1, Math.round(this.streamIdleTimeoutMs / 1000))} 秒没有返回数据`);
            error.code = 'IDLE_TIMEOUT';
            reject(error);
          }, this.streamIdleTimeoutMs);
        });
        try {
          return await Promise.race([reader.read(), idle]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      for (;;) {
        const { done, value } = await readNext();
        if (done) break;
        tail += decoder.decode(value, { stream: true });
        const lines = tail.split('\n');
        tail = lines.pop() ?? '';
        for (const line of lines) {
          for (const chunk of translator.pushLine(line)) yield chunk;
        }
        if (tail.length > 200_000) tail = tail.slice(-8192); // 上游不按行收尾时的兜底
      }
      if (tail.trim()) {
        for (const chunk of translator.pushLine(tail)) yield chunk;
      }
      for (const chunk of translator.finish()) yield chunk;
    } catch (error) {
      // 流中断：已吐出的内容保留，补上已开块的 block-end，再用终止块收尾。
      // 绝不向调用方抛 —— 契约要求失败也走 finish 块。
      for (const { kind, index } of translator.order) {
        if (kind === 'text' && translator.text) yield { type: 'block-end', index, block: { type: 'text', text: translator.text.text } };
        else if (kind === 'reasoning' && translator.reasoning) yield { type: 'block-end', index, block: { type: 'reasoning', text: translator.reasoning.text } };
        else if (kind === 'tool-call') {
          for (const entry of translator.tools.values()) {
            if (entry.index !== index) continue;
            yield { type: 'block-end', index, block: { type: 'tool-call', id: entry.id, name: entry.name, arguments: entry.args || '{}' } };
          }
        }
      }
      const aborted = signal?.aborted === true;
      const idleTimeout = error?.code === 'IDLE_TIMEOUT';
      this.log(`stream interrupted model=${model}`, error?.message || error);
      yield {
        type: 'finish',
        reason: aborted
          ? { kind: 'aborted', failure: { message: '已取消', code: CODE.ABORTED } }
          : (idleTimeout
            ? { kind: 'error', failure: { message: `${error.message} —— 已停止等待，可重试或换模型。`, code: CODE.TIMEOUT } }
            : { kind: 'error', failure: { message: `流中断：${error?.message || error} —— 上游连接提前结束，可重试或换模型。`, code: CODE.TRANSPORT } }),
      };
    } finally {
      /*
       * 消费方**提前退出**（不再 next()，dsh 会对迭代器调 `return()`）时，这个
       * 生成器在 yield 点被就地恢复并跑 finally —— 此时上游的响应体还开着。
       * 契约要求适配器主动收掉它（`docs/dsh-llm-adapter-contract.md` §4.6：
       * "adapters abort the underlying fetch from their own `finally` so the
       * socket does not leak"），否则每次"用户停止"都白留一条上游连接，
       * 直到上游把整段回答吐完。
       *
       * `cancel()` 会一路传到被包装的源流，进而 abort 掉 fetch —— 与调用方
       * signal 那条路径互补：signal 管"上层要取消"，这里管"消费者不要了"。
       *
       * `reader` 为 null 表示连 `getReader()` 都没成功（响应体不合形状）：
       * 那种情况已在 catch 里报过错，这里无事可做。
       */
      if (reader) await reader.cancel().catch(() => {});
    }
  }
}
