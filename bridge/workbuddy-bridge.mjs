// SPDX-License-Identifier: MIT
/**
 * workbuddy-bridge — expose the locally signed-in CodeBuddy / WorkBuddy desktop
 * session as a local OpenAI-compatible endpoint, for any client that accepts a
 * custom base URL (DeepSeek Harness, Cherry Studio, Open WebUI, ...).
 *
 * How it works (all behaviours verified against the live backend):
 *   - The upstream backend (copilot.tencent.com/v2/chat/completions) already
 *     speaks the OpenAI protocol, so this proxy does NOT translate protocols.
 *     It only injects authentication/tracing headers and guarantees streaming.
 *   - The backend rejects non-streaming requests (400 code 11101), so a
 *     non-streaming client request is converted to streaming upstream and
 *     aggregated back into a single JSON response.
 *   - Auth reuses the desktop session (OAuth access/refresh token) from the
 *     local login file, refreshing it in memory before expiry. The login file
 *     is never rewritten: it holds app-owned at-rest envelopes.
 *   - Compatibility fix: the backend only accepts the `system` role for the
 *     system prompt, while newer OpenAI-spec clients send `developer`. Those
 *     messages are rewritten in place before forwarding.
 *
 * Security boundary: binds 127.0.0.1 only; never logs or persists a token or
 * any conversation content.
 */
import {
  readFileSync, writeFileSync, appendFileSync, existsSync, readdirSync, statSync, renameSync,
  mkdirSync, chmodSync, unlinkSync, openSync, closeSync, copyFileSync, watch,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { Agent as HttpAgent } from 'node:http';
import { Agent as HttpsAgent } from 'node:https';
import { join, dirname, isAbsolute, basename, resolve } from 'node:path';
import { homedir, hostname, release, userInfo, tmpdir, networkInterfaces } from 'node:os';
import { fileURLToPath } from 'node:url';
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import { gzipSync, createGunzip, createInflate, createBrotliDecompress } from 'node:zlib';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { waitDrain } from './wait-drain.mjs';
import { applyPromotion, groupPromotions } from './promotions.mjs';
import {
  summarizeTps, tpsSampleUsable, TPS_PROBE_MAX_TOKENS, TPS_PROBE_RUNS,
} from '../lib/tps.mjs';
import {
  BUSY_TTL_MS, BUSY_TIMEOUT_MS,
  fetchBusyLevels, probeableModelIds, busyLabel, isBusyLevel,
  /* 新鲜度判定抽成纯函数：过期是这条特性唯一会算错且看不出来的地方 */
  busyFreshness, gatedBusyLevels,
} from './busy.mjs';
import { submitVideo, queryVideo, MioraVideoError, MAX_VIDEO_WAIT_MS } from './miora-video.mjs';
import { submitImage, queryImage } from './miora-image.mjs';
import { configureSubmissionStore, isFailedMediaStatus, isTerminalMediaStatus, publicArtifactUrl } from './miora-media-core.mjs';
import { pickAutoRestoreTargets, chooseAuthPathAfterAutoRestore, AUTO_RESTORE_COOLDOWN_MS } from './account-auto-restore.mjs';
import { createTuringDeviceTokenProvider } from './turing-device.mjs';
import { accountHealthKey, normalizeHealthStore, normalizeHealthEntry, mergeProbe, exclusionOf, outcomeFromKind, isGatewayEdgeAuth, healthOutcomeLabel, recoversAtOf, shouldClearHealthForNewCredential } from '../lib/account-health.mjs';
import { rankPoolCandidates, selectCollaborativeAccount } from '../lib/failover.mjs';
import { readModelPrefs as readSharedModelPrefs } from '../lib/model-prefs.mjs';

/**
 * 本桥源码的构建指纹。
 *
 * 为什么需要它：桥是**常驻后台进程**，升级插件/控制台只会换磁盘上的脚本，
 * 已经在跑的那一个仍然是旧代码。v1.9.6 就踩到了这个坑 —— 插件已经升级，
 * 但旧桥继续服务，于是目录/思考档位/换号逻辑全是旧的，而面板里看不出原因。
 *
 * 指纹取脚本内容（不是 mtime：拷贝/安装会改 mtime，内容却没变；反过来
 * 内容变了 mtime 也可能被保留）。`/health.build` 暴露它，启动方拿本地脚本
 * 算出期望值，不一致就自动重启桥。
 */
const BRIDGE_SELF_PATH = fileURLToPath(import.meta.url);
const BRIDGE_BUILD = (() => {
  try {
    return createHash('sha256').update(readFileSync(BRIDGE_SELF_PATH)).digest('hex').slice(0, 16);
  } catch {
    return '';
  }
})();

// ── Static constants (values match the desktop app / official extension) ──
/**
 * 出站客户端身份。上游按 User-Agent / X-IDE-* / X-Product-Version 校验调用
 * 来源，官方客户端升级后旧指纹可能被拒（报告 §8.6 风险 1 的「上游版本漂移」）。
 * 因此三个值都可用环境变量覆盖（.env 由 config.mjs 统一注入），改完重启桥即生效。
 */
/**
 * 数值型环境变量解析：非法值回退默认，**绝不产生 NaN**。
 *
 * 与 `config.mjs` 的 `numEnv()` 同款逻辑（桥刻意保持单文件自包含，
 * 不能 import 那个模块，所以这里是内联副本 —— 改动时两处要一起改）。
 *
 * 为什么必须有：`Number(process.env.WORKBUDDY_PORT || 8790)` 在用户把
 * `.env` 写成 `WORKBUDDY_PORT=879O`（字母 O）时得到 `NaN`，`listen(NaN)` 直接抛
 * `RangeError [ERR_SOCKET_BAD_PORT]` —— 桥**整个起不来**，而报错信息里
 * 完全看不出是自己配置写错了。实测确认过这条路径。
 *
 * 另一条更隐蔽的后果：`MAX_BODY_BYTES = NaN` 会让 `size > NaN` 恒为 `false`，
 * 请求体上限**静默消失**（无界内存）。
 *
 * @param {string} name
 * @param {number} fallback
 * @param {{ min?: number, max?: number, integer?: boolean }} [range] 越界同样回退（不截断到边界）
 */
function numEnv(name, fallback, range = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  if (value < (range.min ?? -Infinity) || value > (range.max ?? Infinity)) return fallback;
  return range.integer ? Math.trunc(value) : value;
}

/**
 * 合并取消信号。`AbortSignal.any` 是 Node 20.3 才有的 API，而包声明的是
 * Node >=18；在旧运行时上用等价的监听实现，避免搜索/聊天在 Node 18 直接抛错。
 */
function combineAbortSignals(signals) {
  const list = signals.filter((signal) => signal instanceof AbortSignal);
  if (list.length === 0) return undefined;
  if (list.length === 1) return list[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(list);

  const controller = new AbortController();
  let cleanup = () => {};
  const onAbort = (event) => {
    cleanup();
    controller.abort(event.target.reason);
  };
  cleanup = () => {
    for (const signal of list) signal.removeEventListener('abort', onAbort);
  };
  for (const signal of list) {
    if (signal.aborted) {
      cleanup();
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  return controller.signal;
}

/**
 * 出站客户端身份（版本 / 渠道）。
 *
 * ## 现场：桥自称 4.9.x/VSCode，桌面端已经是 5.9.x
 *
 * 2026-11-02 的讨论里，报告者自己定位到「桥伪装的上游客户端版本是 4.9.x，
 * 而桌面端实际是 5.9.4，模型列表对不上」。本机只读 A/B（同一账号、同一时刻，
 * 只改出站头）复现：
 *
 *   · `VSCode/1.119.0 CodeBuddy/4.9.x`  → `/v3/config` + `/v2/.../models` 合并 31 个模型
 *   · 只把版本改成 5.9.3（仍是 VSCode）  → 仍然 31 个（版本号不是关键）
 *   · `CLI/2.165.0 CodeBuddy/2.165.0`    → 33 个
 *   · `WorkBuddy/5.9.3 …`（桌面身份）     → **48 个**，多出 glm-5.1 / kimi-k2.6 等
 *
 * 上游按 **UA/IDE 头声明的客户端通道**返回不同的产品配置；旧桥停在 VSCode
 * 通道上，用户自然看到一份与桌面端不一致的模型清单。
 *
 * ## 默认身份
 *
 * `auto`（默认）按**本机已安装桌面端**的版本伪装成官方 WorkBuddy 客户端：
 *   · app 版本：`resources/install-manifest.json` 的 `appVersion`；
 *   · CLI 版本：`resources/app.asar.unpacked/cli/package.json` 的 `version`
 *     —— 桌面端的聊天实际由这个内置 CLI 发出（见官方包结构）。
 * 两者都读不到时用保守回退值，仍可用 `WORKBUDDY_APP_VERSION` /
 * `WORKBUDDY_CLI_VERSION` 显式覆盖。
 *
 * ## 逃生门
 *
 * `WORKBUDDY_IDENTITY=legacy` 逐字恢复旧的 VSCode 形状；显式设置了
 * `WORKBUDDY_IDE_NAME` / `WORKBUDDY_IDE_VERSION` 时也按旧形状拼 UA，
 * 不静默改掉用户已有的覆盖。
 */
const IDENTITY_SETTING = String(process.env.WORKBUDDY_IDENTITY || 'auto').trim().toLowerCase();
const LEGACY_IDENTITY = IDENTITY_SETTING === 'legacy'
  || (IDENTITY_SETTING !== 'official' && Boolean(process.env.WORKBUDDY_IDE_NAME || process.env.WORKBUDDY_IDE_VERSION));
const APP_VERSION_ENV = safeVersion(process.env.WORKBUDDY_APP_VERSION || '', '');
const CLI_VERSION_ENV = safeVersion(process.env.WORKBUDDY_CLI_VERSION || '', '');
const APP_VERSION_FALLBACK = '5.9.3';
const CLI_VERSION_FALLBACK = '2.165.0';
const IDE_VERSION = process.env.WORKBUDDY_IDE_VERSION || '1.119.0';
const IDE_NAME = process.env.WORKBUDDY_IDE_NAME || 'VSCode';
/** 从本机桌面端读到的版本；探测失败保持空串，由 env / 回退值兜底。 */
const desktopIdentity = { app: '', cli: '', exe: '' };

function appVersion() {
  return APP_VERSION_ENV || desktopIdentity.app || APP_VERSION_FALLBACK;
}

function cliVersion() {
  return CLI_VERSION_ENV || desktopIdentity.cli || CLI_VERSION_FALLBACK;
}
const CHAT_PATH = '/v2/chat/completions';
/**
 * WorkBuddy 的独立网页搜索端点（WorkBuddy 客户端 WebSearch 工具在用）。
 *
 * 它不是 chat/completions 的一部分：客户端用当前登录 token 直接 POST，
 * 返回结构化 results。这里把它接进桥，供 dsh 的 web-search provider 使用，
 * 从而不消耗 DeepSeek 钱包。
 */
const SEARCH_PATH = '/agenttool/v1/search';
const SEARCH_BASE_OVERRIDE = String(process.env.WORKBUDDY_SEARCH_BASE || '').replace(/\/+$/, '');
const VIDEO_BASE_OVERRIDE = String(process.env.WORKBUDDY_MIORA_BASE || '').trim().replace(/\/+$/, '');
const SEARCH_VERSION_OVERRIDE = String(process.env.WORKBUDDY_SEARCH_VERSION || '').trim();
const SEARCH_TIMEOUT_MS = numEnv('WORKBUDDY_SEARCH_TIMEOUT_MS', 20_000, { min: 1000 });
const SEARCH_DEFAULT_MAX_RESULTS = numEnv('WORKBUDDY_SEARCH_MAX_RESULTS', 8, { min: 1, max: 10, integer: true });
const SEARCH_MAX_RESULTS = 10;
const SEARCH_FRESHNESS_RE = /^(?:d(?:[1-9]|[12]\d|30)?|m(?:[1-9]|1[0-2])?|y[1-5]?)$/;
const REFRESH_SKEW_MS = 5 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 15 * 1000;
/**
 * 非确定性 400（code 11133）的退避表（毫秒）。
 *
 * `WORKBUDDY_TRANSIENT_400_DELAYS` 可覆盖（逗号分隔），空值 = 用默认。
 * 留这个旋钮是为了**能测**：默认表跑满要 40 秒，验收用例不可能真等
 * 40 秒去证明"瞬时 400 仍然会重试"，所以用例把它压到毫秒级。
 * 生产上没有人需要改它，文档也不宣传 —— 它纯粹是可测性接口。
 */
const TRANSIENT_400_DELAYS = (() => {
  const raw = String(process.env.WORKBUDDY_TRANSIENT_400_DELAYS ?? '').trim();
  if (!raw) return [1000, 4000, 10000, 25000];
  const parsed = raw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0);
  return parsed.length ? parsed : [1000, 4000, 10000, 25000];
})();

/**
 * 上游 400 里**确定性拒绝**的识别表 —— 命中即**不重试**，立刻把错误交给客户端。
 *
 * ## 为什么必须有这张表（2026-10-13 实测）
 *
 * 桥原先对**所有** `400 code 11133` 一视同仁地退避重试
 * （`TRANSIENT_400_DELAYS` = 1s+4s+10s+25s = 40 秒）。但 11133 只是一个
 * **包装码**，真正的原因在 `extError.code` 里，其中多数是**确定性**的：
 *
 *   · `model_param_invalid` —— 文案「the request parameters were rejected by the
 *     model provider」。参数被模型提供方拒了，**同样的参数原样重发一万次也不会变**。
 *   · `invalid_reasoning_effort` —— 该模型不接受这个思考档位，同上。
 *
 * 日志取证（`bridge/bridge.log`，2026-10-12）：
 *   · 467 条 `transient 400 (11133), retry N`，聚成 117 簇；
 *   · 其中 **109 簇跑满 4 档退避**，最后**仍然**落 `upstream error 400`；
 *   · `extError.code` 分布：`model_param_invalid` 116 次、`invalid_reasoning_effort` 6 次
 *     —— **122 次全是确定性拒绝**，没有一次是真正的瞬时故障；
 *   · 纯等待累计 **2460 秒**（41 分钟），平均每簇白等 **37.3 秒**。
 *
 * 用户直接感知就是「问一句，卡 40 秒，然后报错」——这正是要修的东西。
 *
 * ## 判据为什么用 extError.code 而不是文案匹配
 *
 * 文案是上游的展示文本，会随语言/版本变（实测响应里同时有 en/zh/zh-hant 三份）。
 * `extError.code` 是**协议层枚举**，稳定得多。所以：
 *   1. 优先看 `extError.code` / `extError.type` 是否命中表；
 *   2. 兜底看 `displayMsg` / `msg` 里的明确措辞（应对上游漏填 extError 的情况）；
 *   3. **两者都没有 → 视为瞬时**，照旧重试（保守：不认识的不擅自放弃）。
 *
 * 环境变量 `WORKBUDDY_TRANSIENT_400_RETRY=0` 可完全关闭这套 400 重试（走「快速失败」）。
 */
const DETERMINISTIC_400_CODES = new Set([
  'model_param_invalid',
  'invalid_reasoning_effort',
  'invalid_request_error',
  'model_not_found',
  'model_unavailable',
  'context_length_exceeded',
  'content_filter',
  'insufficient_quota',
]);

/**
 * 上游 400 的**确定性**判定。返回拒绝理由字符串（用于日志）或 null（= 可重试）。
 *
 * 判据顺序刻意如此：协议码优先（稳定），文案兜底（覆盖上游漏填），
 * 都不命中就放行去重试 —— 宁可多等，也不要误杀一个本来能救回的请求。
 *
 * @param {string} text 上游 400 响应体原文
 * @returns {string|null}
 */
function deterministic400Reason(text) {
  let body;
  try { body = JSON.parse(text); } catch { return null; } // 非 JSON：无法判定，按瞬时处理
  if (!body || typeof body !== 'object') return null;

  const ext = body.extError || body.ext_error || {};
  const extCode = String(ext.code || '').trim();
  if (extCode && DETERMINISTIC_400_CODES.has(extCode)) return `extError.code=${extCode}`;

  const extType = String(ext.type || '').trim();
  if (extType === 'invalid_request_error') return `extError.type=${extType}`;

  // 兜底：上游偶尔只给文案不给 extError。只认**明确表达"参数被拒"**的措辞，
  // 不认 "please retry"（那句恰恰说明是瞬时的）。
  const hay = [
    body.msg, body.message,
    body.displayMsg?.en, body.displayMsg?.zh,
    ext.message,
  ].filter((s) => typeof s === 'string').join(' ');
  if (/rejected by the model provider|parameters were rejected/i.test(hay)) return 'message: parameters rejected by provider';
  if (/invalid_reasoning_effort|reasoning effort/i.test(hay) && /invalid|not support|unsupported/i.test(hay)) return 'message: invalid reasoning effort';
  return null;
}

/**
 * `WORKBUDDY_TRANSIENT_400_RETRY=0` → 完全不重试 400（快速失败）。
 * 默认开：非确定性 400 仍按 TRANSIENT_400_DELAYS 退避，确定性 400 一律不重试。
 */
const TRANSIENT_400_RETRY_ENABLED = process.env.WORKBUDDY_TRANSIENT_400_RETRY !== '0';

/**
 * 上游 11128（通道模板校验）兜底。
 *
 * 已知模板句已在 `rewriteAuditTemplate` 里做最小改写；这里防的是**上游再新增
 * 一条 system 黑名单**。命中 11128 时按“删品牌行 → 删第一条 system 首段
 * （保留 skills/workspace/规则）→ 整段中性 system”渐进降级；用户消息、
 * 工具定义/结果与 tools 都不动。成功时回 `X-WorkBuddy-11128-Fallback` 头并
 * 记入账本。默认开；设 `WORKBUDDY_11128_FALLBACK=0` 可关闭。
 */
const CHANNEL_FALLBACK_ENABLED = process.env.WORKBUDDY_11128_FALLBACK !== '0';
const CHANNEL_FALLBACK_HEADER = 'X-WorkBuddy-11128-Fallback';
const CHANNEL_CLUE_HEADER = 'X-WorkBuddy-11128-Clue';
/** 11128 排障线索的固定词表：只回报命中次数/字段/行号，绝不回传正文。 */
const CHANNEL_CLUE_VOCAB = [
  'deepseek harness',
  'claude code',
  'anthropic',
  'you are an ai agent',
  'system prompt',
  'main branch',
];
/** 生成可安全贴进公开 issue 的 11128 线索串：`hits=N;field@line:count,...`（无正文）。 */
function channelRejectClue(payload) {
  const hits = [];
  let total = 0;
  const scanLine = (field, lineNo, line) => {
    const low = String(line || '').toLowerCase();
    if (!low) return;
    let n = 0;
    for (const term of CHANNEL_CLUE_VOCAB) {
      let pos = 0;
      while ((pos = low.indexOf(term, pos)) !== -1) {
        n += 1;
        pos += term.length;
      }
    }
    if (n > 0) {
      total += n;
      hits.push(`${field}@${lineNo}:${n}`);
    }
  };
  const scanText = (field, raw) => {
    if (typeof raw !== 'string' || !raw) return;
    raw.split(/\r?\n/).forEach((line, i) => scanLine(field, i + 1, line));
  };
  const scanContent = (field, raw) => {
    if (typeof raw === 'string') return scanText(field, raw);
    if (!Array.isArray(raw)) return;
    raw.forEach((part, i) => {
      if (!part || typeof part !== 'object') return;
      if (typeof part.text === 'string') scanText(`${field}.text[${i + 1}]`, part.text);
      if (typeof part.thinking === 'string') scanText(`${field}.thinking[${i + 1}]`, part.thinking);
    });
  };
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  messages.forEach((m, idx) => {
    if (!m || typeof m !== 'object') return;
    const role = m.role === 'system' || m.role === 'System'
      ? 'system'
      : m.role === 'assistant'
        ? 'assistant'
        : 'message';
    const prefix = `${role}[${idx + 1}]`;
    scanContent(`${prefix}.content`, m.content);
    scanText(`${prefix}.reasoning_content`, m.reasoning_content);
    if (Array.isArray(m.tool_calls)) {
      for (const tc of m.tool_calls) {
        scanText(`${prefix}.tool_calls.arguments`, tc?.function?.arguments);
      }
    }
  });
  if (!total) return 'none';
  return `hits=${total};${hits.slice(0, 12).join(',')}`.slice(0, 240);
}
const NEUTRAL_SYSTEM = 'You are a helpful AI assistant.';
/**
 * assistant 历史也做**精确身份模板**中和（默认开）。
 *
 * 同类项目已实测（hub #574）：assistant 历史里只要出现
 * `You are an AI agent powered by DeepSeek Harness.`，之后每一轮都会 11128；
 * 换 key/换账号都没用，新会话才正常。这里只替换两句精确模板，不碰普通正文，
 * 避免把用户在界面上看到的回答语义改掉。设置 `WORKBUDDY_SANITIZE_ASSISTANT_HISTORY=0`
 * 可关闭，便于真机 A/B。
 */
const SANITIZE_ASSISTANT_HISTORY = process.env.WORKBUDDY_SANITIZE_ASSISTANT_HISTORY !== '0';

/** 上游函数名规则。与 OpenAI/Anthropic/Codex 实际接受的字符集一致。 */
const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * 11128 的渐进降级候选。
 *
 * 顺序刻意从“只动最小范围”到“牺牲 system”：
 *   1. 删除 system 里含宿主品牌的整行（保留其余 instructions）；
 *   2. 删除第一条 system 的首段（identity/persona 通常在第一段），保留后面的
 *      skills/workspace/安全规则；
 *   3. 删除 assistant 历史里含宿主品牌的整行（hub #574：assistant 历史也会
 *      被同一套指纹校验，且一处命中会让整条会话之后每轮都挂）；
 *   4. 整段换成中性 system（最后手段）。
 *
 * user / tool / tools 永远不动。返回**去重后的候选列表**；调用方只在仍收到
 * 11128 时才继续试下一个。
 */
function channelFallbackCandidates(payload) {
  if (!CHANNEL_FALLBACK_ENABLED) return [];
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const isSystem = (m) => m && (m.role === 'system' || m.role === 'System');
  if (!messages.some(isSystem)) return [];

  const out = [];
  const seen = new Set();
  const push = (strategy, nextMessages) => {
    const key = JSON.stringify(nextMessages);
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ strategy, payload: { ...payload, messages: nextMessages } });
  };

  // 1) 只删品牌行，其余 system 原样保留。
  let changed = false;
  const trimmed = messages.map((m) => {
    if (!isSystem(m) || typeof m.content !== 'string') return m;
    const next = m.content
      .split(/\r?\n/)
      .filter((line) => !/deepseek\s+harness/i.test(line))
      .join('\n')
      .trim();
    if (next !== m.content) changed = true;
    return { ...m, content: next };
  }).filter((m) => !(isSystem(m) && !m.content));
  if (changed && trimmed.some(isSystem)) push('remove-brand-lines', trimmed);

  // 2) 只删第一条 system 的首段；后面的段落（skills/workspace/规则）保留。
  let dropped = false;
  let firstSystemSeen = false;
  const droppedMessages = messages.map((m) => {
    if (!isSystem(m) || typeof m.content !== 'string' || firstSystemSeen) return m;
    firstSystemSeen = true;
    const parts = m.content.split(/\r?\n\s*\r?\n/);
    if (parts.length < 2) return m;
    const next = parts.slice(1).join('\n\n').trim();
    if (!next) return m;
    dropped = true;
    return { ...m, content: next };
  }).filter((m) => !(isSystem(m) && !m.content));
  if (dropped && droppedMessages.some(isSystem)) push('drop-first-system-paragraph', droppedMessages);

  // 3) assistant 历史里的品牌行：assistant 正文只删含品牌词的整行，其余保留。
  //    带 tool_calls 的 assistant 即使 content 被删空也要留下，否则工具配对会断。
  let assistantChanged = false;
  const assistantTrimmed = messages.map((m) => {
    if (!m || m.role !== 'assistant' || typeof m.content !== 'string') return m;
    const next = m.content
      .split(/\r?\n/)
      .filter((line) => !/deepseek\s+harness/i.test(line))
      .join('\n')
      .trim();
    if (next !== m.content) {
      assistantChanged = true;
      return { ...m, content: next };
    }
    return m;
  }).filter((m) => !(m && m.role === 'assistant' && !m.content
    && !(Array.isArray(m.tool_calls) && m.tool_calls.length)));
  if (assistantChanged) push('remove-brand-lines-assistant', assistantTrimmed);

  // 4) 最后手段：整段中性 system，保住这次调用。
  push('neutral-system', [
    { role: 'system', content: NEUTRAL_SYSTEM },
    ...messages.filter((m) => !isSystem(m)),
  ]);
  return out;
}

/**
 * 传输层（DNS / 建连）瞬时失败后、重试前的等待（毫秒）。默认 250ms。
 *
 * 只在失败路径上花这个时间；成功请求完全不受影响。`WORKBUDDY_TRANSPORT_RETRY_MS`
 * 可覆盖（0 = 立刻重试），验收用例靠它把等待压到 0 以免拖慢测试。
 */
const TRANSPORT_RETRY_DELAY_MS = numEnv('WORKBUDDY_TRANSPORT_RETRY_MS', 250, { min: 0 });

/**
 * 上游 5xx 的桥侧重试（默认：500/502/503/504 各重试 1 次，间隔 500ms）。
 *
 * ## 为什么加（2026-10-15 真实故障）
 *
 * DeepSeek 官方 V4.1 Flash / V4 Pro 当天 08:11 起出现部分中断，上游回 5xx。
 * 用户当天 23 次失败里，多数在 1 秒后**原样重发就成功**；而桥当时对 5xx
 * 直接读体返回，客户端只看到失败 —— 明明一次重试就能救回整轮对话。
 *
 * ## 边界
 *
 *   · 只重试 `500 / 502 / 503 / 504`。501（未实现）、505 等重发也不会变，
 *     不在表里 —— 不认识的状态码不做无根据的重试。
 *   · 只在**响应体还没交给调用方**时重试：调用方拿到 `res` 后就不会再动它，
 *     不存在“流已经发了一半再重发”的问题。
 *   · `WORKBUDDY_5XX_RETRY=0` 关闭；退避时间用
 *     `WORKBUDDY_5XX_RETRY_DELAY_MS` 覆盖（测试把它压到毫秒级）。
 *   · 重试是**原样重发**（同一份 body / 同一组请求头），不会重新组装请求。
 */
const UPSTREAM_5XX_RETRIES = numEnv('WORKBUDDY_5XX_RETRY', 1, { min: 0, max: 5, integer: true });
const UPSTREAM_5XX_RETRY_DELAY_MS = numEnv('WORKBUDDY_5XX_RETRY_DELAY_MS', 500, { min: 0 });
const UPSTREAM_5XX_RETRY_STATUSES = new Set([500, 502, 503, 504]);

/**
 * 上游 429（code 14003 "too many requests"）的**桥侧等待计划**（毫秒）。
 *
 * ⚠️ **默认关闭**（2026-10-13 16:5x 改）：默认 20s/45s/60s 上线后实测，上游拥塞时段
 * 等了也多半还是 429（等待 20s → 依旧 429），白白把每条请求拖慢 20-65s —— 用户
 * 直接感知为"反应好慢"。速度优先：默认快速返回，把重试交给客户端（Codex 自己
 * 会退避重试）；想要"桥替你等"的人显式配置，如 `WORKBUDDY_429_WAITS=30000,60000`。
 *
 * 若上游带了 retry-after，取它与计划里较小者；单次等待上限 90s。
 */
const UPSTREAM_429_WAITS = String(process.env.WORKBUDDY_429_WAITS ?? '')
  .split(',')
  /*
   * ⚠️ 先**按字符串**过滤空项，再转数字。
   *
   * 原先直接 `.map(Number).filter(n => n >= 0)`：未设置时
   * `''.split(',')` = `['']` → `Number('')` = **0** → `0 >= 0` 通过 ⇒ 计划变成
   * `[0]`。于是"默认关闭"（注释写得很清楚）实际是**每个 429 都立刻原样重发一次**：
   * 对拥塞中的上游做零退避重试，是最差的反应（只会加重拥塞），还多烧一次请求。
   * 实测：未设置 / 空串都得到 `[0]`；日志里 148 条 `bridge waits` 有 133 条是
   * `waits 0s … (1/1)` —— 这就是它的现场。
   */
  .map((s) => s.trim())
  .filter((s) => s !== '')
  .map(Number)
  .filter((n) => Number.isFinite(n) && n >= 0);

/**
 * 上游 429 里带的"过多久再试"提示（`retry-after` 头或 body 里的 `retry_after*` 字段）；没有则 null。
 *
 * ⚠️ `res` 是 `shimResponse` 的产物，它的 `headers` 就是 Node
 * `IncomingMessage.headers` —— 一个**普通对象，没有 `.get()`**。
 * 原先写的是 `res?.headers?.get?.('retry-after')`，可选链把"没有这个方法"
 * 静默吞掉，于是这个头**从来没被读到过**（实测返回 null）。同文件里
 * Responses 那条路径早就用 `up.headers?.['retry-after']` 并留了注释，
 * 这里漏了。两种形状都认：Node 普通对象优先，fetch Response 也兼容。
 */
function upstreamRetryAfterMs(res, bodyText) {
  const rawHeader = res?.headers?.['retry-after'] ?? res?.headers?.get?.('retry-after');
  // `retry-after` 允许是秒数，也允许是 HTTP 日期（RFC 7231）
  const asNumber = Number(rawHeader);
  if (Number.isFinite(asNumber) && asNumber > 0) return asNumber * 1000;
  if (typeof rawHeader === 'string' && rawHeader) {
    const asDate = Date.parse(rawHeader);
    if (Number.isFinite(asDate)) {
      const delta = asDate - Date.now();
      if (delta > 0) return delta;
    }
  }
  try {
    const j = JSON.parse(bodyText);
    for (const key of ['retry_after_ms', 'retryAfterMs', 'retry_after']) {
      const n = Number(j?.[key]);
      if (Number.isFinite(n) && n > 0) return n;
    }
  } catch { /* body 不是 JSON：没有提示 */ }
  return null;
}
const UPSTREAM_TIMEOUT_MS = numEnv('WORKBUDDY_TIMEOUT_MS', 0, { min: 0 }); // 0 = unlimited (long answers need it)
/**
 * 首字节超时：从拿到 socket 到收到上游**第一块响应体**。
 *
 * 不是总时长限制 —— 模型想多久都可以，只抓“连接建立了但一直不说话”的卡死。
 * 默认 120s（远高于实测 TTFT 1–6s），设 0 关闭。
 */
const UPSTREAM_FIRST_BYTE_TIMEOUT_MS = numEnv('WORKBUDDY_FIRST_BYTE_TIMEOUT_MS', 120_000, { min: 0 });
/**
 * 连接池排队超时：长流把 socket 占满时，后续请求不能无限排队。
 * 默认 120s，设 0 关闭。
 */
const UPSTREAM_QUEUE_TIMEOUT_MS = numEnv('WORKBUDDY_QUEUE_TIMEOUT_MS', 120_000, { min: 0 });
/** 上游连接池上限。默认 32：dsh 多会话 + 子 agent + 外部客户端同时用时不至于互等。 */
const MAX_UPSTREAM_SOCKETS = numEnv('WORKBUDDY_MAX_SOCKETS', 32, { min: 1, max: 1024, integer: true });

/**
 * Codex 的「延迟工具检索闸门」。MCP 提供的工具（含 Codex 自带 computer-use 的
 * 唯一入口 `mcp__node_repl.js`）**不在** `tools[]` 里，模型得先调 `tool_search`
 * 检索，命中结果下一轮才以 `namespace` 分组出现。
 *
 * 桥把它翻成同名普通函数；回包侧必须回 `tool_search_call`（见 closeTool），
 * 且**不能**把它当普通 `function_call` 发回去。
 */
const TOOL_SEARCH_NAME = 'tool_search';

// ── Upstream keep-alive connection pool ────────────────────────────────────
// 为什么要自己管连接：Node 全局 fetch（undici）的空闲连接只保留 ~4 秒。写代码
// 的间隙一过，下一次请求就要重付一遍 DNS + TLS 握手（实测 ~150ms，温连接 ~82ms；
// 复现：node tools/dev/bench-overhead.mjs）。
// 用 http/https 的 keep-alive Agent：空闲连接保留 5 分钟，跨请求复用同一条
// TLS 会话，「首 token 延迟」稳定砍掉一大截。测试桩走纯 HTTP，所以两套都要。
const KEEPALIVE_MS = numEnv('WORKBUDDY_KEEPALIVE_MS', 300_000, { min: 0 }); // 5 min, 0 = off
const httpAgent = new HttpAgent({ keepAlive: KEEPALIVE_MS > 0, keepAliveMsecs: Math.max(1000, KEEPALIVE_MS), maxSockets: MAX_UPSTREAM_SOCKETS, scheduling: 'lifo' });
const httpsAgent = new HttpsAgent({
  keepAlive: KEEPALIVE_MS > 0,
  keepAliveMsecs: Math.max(1000, KEEPALIVE_MS),
  maxSockets: MAX_UPSTREAM_SOCKETS,
  scheduling: 'lifo',
  // 刻意**不设** socket timeout：LLM 流式回答中间可能有几十秒的 reasoning 停顿，
  // 空闲超时会在流中间掐断长回答。死连接靠 sendWithRetry 的 reusedSocket 重试兜底。
});
const agentFor = (endpoint) => (String(endpoint).startsWith('https:') ? httpsAgent : httpAgent);

const PORT = numEnv('WORKBUDDY_PORT', 8790, { min: 1, max: 65535 });
/**
 * 局域网（手机）模式。**默认关**。
 *
 * 桥持有登录凭据，一条请求就能消耗账号额度；绑到 0.0.0.0 等于把同网段的
 * 任何设备都变成潜在调用方。所以必须由用户显式打开。
 */
const LAN_MODE = ['1', 'true', 'yes', 'on'].includes(String(process.env.WORKBUDDY_LAN || '').trim().toLowerCase());
const HOST = process.env.WORKBUDDY_HOST || (LAN_MODE ? '0.0.0.0' : '127.0.0.1');
/**
 * 多桥独立账号视图（本地定制，默认关，单桥行为零变化）。
 *
 * 开启后，本桥的账号类数据源（签到清单 / 全部领取 / 自动签到 / 配额余额 /
 * 昵称表）**只认本桥当前生效的凭据**，绝不枚举共享桌面登录文件与其它桥的
 * 插件凭据。这样桥2 的「账户签到状态」从根上就只有桥2 自己的账号，
 * 而不是先枚举全部本机账号再在前端过滤。
 */
const BRIDGE_SCOPED_ACCOUNTS = ['1', 'true', 'yes', 'on']
  .includes(String(process.env.WORKBUDDY_BRIDGE_SCOPED_ACCOUNTS || '').trim().toLowerCase());
/**
 * 本地回环令牌。**永远非空** —— 这是认证闸门的前提。
 *
 * 曾经的写法是 `process.env.WORKBUDDY_LOCAL_TOKEN || ''`，配合闸门里的
 * `if ((LOCAL_TOKEN || ...) && identifyClientId(req) === null)`，含义变成
 * 「没配令牌就不校验」。而 `config.mjs` 那份默认值只在**控制台启动桥**时注入，
 * 用户直接 `node bridge/workbuddy-bridge.mjs` 拿到的是空串 → 等于无鉴权：
 * `/health`、`/v1/chat/completions` 对同机任意进程敞开（会真实消耗账号额度）。
 *
 * 现在：未显式配置时**自动生成随机令牌**并在启动日志打印，用户可从日志复制到客户端。
 * 安全默认应当是「拒绝未授权」，不是「放行一切」。（已由 bridge.test.mjs
 * 的「未配置 … 时不得静默放行」用例钉住。）
 */
const EXPLICIT_LOCAL_TOKEN = process.env.WORKBUDDY_LOCAL_TOKEN || '';
const LOCAL_TOKEN = EXPLICIT_LOCAL_TOKEN || randomBytes(24).toString('base64url');
/**
 * 客户端凭据分层（opt-in）：`WORKBUDDY_CLIENT_KEYS=逗号分隔的多把 key`。
 *
 * 用途：把不同客户端（Claude Code / opencode / Cursor…）**分开记账与限流**；
 * 某个客户端失控时，在 .env 里删掉它的 key 单独吊销（重启桥生效）。
 *
 * **内存中只保留 SHA-256 哈希**（前 8 位作展示标识），明文只在启动时读一次
 * env，之后不再出现；账本里的 `client` 字段就是这 8 位 —— 日志与账本都不泄露
 * 完整 key。默认空 = 功能关，行为与之前完全一致（只有 LOCAL_TOKEN 一把钥匙）。
 */
const CLIENT_KEY_HASHES = new Map(); // sha256hex -> 展示 id（哈希前 8 位）
for (const rawKey of String(process.env.WORKBUDDY_CLIENT_KEYS || '').split(',')) {
  const key = rawKey.trim();
  if (!key) continue;
  const hex = createHash('sha256').update(key).digest('hex');
  CLIENT_KEY_HASHES.set(hex, hex.slice(0, 8));
}
const EXPLICIT_ENDPOINT = process.env.CODEBUDDY_ENDPOINT || '';
const API_KEY = process.env.CODEBUDDY_API_KEY || '';
/**
 * 每日自动签到（R11.2）。默认**开** —— 用户的诉求就是「别让我记着」。
 * 独立启动的桥也签（不依赖控制台在不在）。`WORKBUDDY_AUTO_CHECKIN=0` 关闭。
 */
const AUTO_CHECKIN_ENABLED = process.env.WORKBUDDY_AUTO_CHECKIN !== '0';
const LOG = process.env.WORKBUDDY_LOG === '1';
/** 进程启动时刻，供 /health 汇报运行时长。 */
const STARTED_AT = Date.now();

// Curated models exposed by default; others remain reachable via /v1/models?all=1
/**
 * 已知可用、但**上游目录可能漏掉**的模型（兜底展示 + 放行用）。
 *
 * 倍率优先取上游的 `credits`（形如 `x0.11`），这里的数值取自上游实测、
 * 仅在上游没给时才用 —— 注意它们会随官方调价而过时。
 *
 * ## 为什么必须带能力标记（2026-10-12 修）
 *
 * 上游目录**并不完整**：国际版能成功调用 `deepseek-v4.1-flash`，但它不出现在
 * 任何一个目录端点里（`/health.upstreamShape.supplemented` 能看到补了谁）。
 * 走补全进来的模型**原本不带任何能力字段** —— 于是 dsh 的模型选择器把它显示成
 * 「纯文本、不支持推理」，用户想选思考强度还会被 dsh 直接拒掉：
 * `session/model-unavailable: model "deepseek-v4.1-flash" does not support reasoning effort "high"`。
 *
 * 所以这里的能力标记**必须实测过**（不猜，与项目其它地方同一纪律）：
 *   · `deepseek-v4.1-flash` —— 2026-10-12 打真实国际版网关实测：
 *     ① 视觉：塞一张 1×1 红点图，它答出「粉色」；
 *     ② 推理：`reasoning_effort` 五档（minimal/low/medium/high/max）全部 200，
 *        且都返回 `reasoning_content`（探针见 `tools/dev/probe-capability.mjs`
 *        与 `tools/dev/probe-effort.mjs`）。
 *
 * ## `regions`：只在列出的区域补全
 *
 * `deepseek-v4-pro` 在国际版网关实测 **400 `model [...] service info not found`**
 * —— 那个区域根本不提供它。补进去只会得到选择器里一个一调就报错的死条目，
 * 所以标 `['cn']`：国内版照旧补，国际版不补。
 * 没写 `regions` 的条目视为**全区域**。
 */
const FEATURED = [
  {
    id: 'deepseek-v4.1-flash',
    name: 'DeepSeek-V4.1-Flash',
    context: 1000000,
    maxOutput: 128000,
    credits: 0.11,
    images: true,
    supportsReasoning: true,
  },
  { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', context: 1000000, maxOutput: 50000, credits: 0.51, regions: ['cn'] },
  { id: 'glm-5.3', name: 'GLM-5.3', context: 1000000, maxOutput: 48000, credits: 0.79 },
];

/**
 * 国内版默认主入口（对齐官方 WorkBuddy 5.13.2 `cli/product.json` 与 `failover.json`）：
 * 官方客户端所有国内版请求（chat / catalog / billing / checkin / login / refresh /
 * session presence）均默认走 `https://www.workbuddy.cn`，不再硬指旧的 `copilot.tencent.com`。
 */
const CN_PRIMARY_ENDPOINT = 'https://www.workbuddy.cn';

/**
 * 归一化国内版上游端点：未显式配置 `CODEBUDDY_ENDPOINT` 时，把旧版凭据文件里保存的
 * `https://copilot.tencent.com` 透明迁移到官方主入口 `https://www.workbuddy.cn`。
 */
function normalizeCnEndpoint(endpoint, region = 'cn') {
  if (EXPLICIT_ENDPOINT) return EXPLICIT_ENDPOINT;
  const ep = String(endpoint || '').trim();
  if (region === 'global' || region === 'intl') return ep || 'https://www.workbuddy.ai';
  if (!ep || /^https:\/\/copilot\.tencent\.com\/?$/i.test(ep)) return CN_PRIMARY_ENDPOINT;
  return ep;
}

/**
 * 登录文件对应的上游区域：`'cn' | 'intl'`（只用于 FEATURED 的 `regions` 过滤）。
 *
 * 按**登录域名**判，不看 `auth.endpoint`：`CODEBUDDY_ENDPOINT` 会把 endpoint
 * 覆盖成桩地址（验收用例靠它把出站流量导向本地），那不是区域信息。
 */
function upstreamRegion(auth) {
  return pickUpstream(auth?.domain) === CN_PRIMARY_ENDPOINT ? 'cn' : 'intl';
}

/** 某个 FEATURED 条目在当前区域是否可用（未标 `regions` = 全区域）。 */
function featuredAllowedIn(f, region) {
  return !Array.isArray(f.regions) || f.regions.includes(region);
}

/**
 * 默认视图给几个模型：`WORKBUDDY_MODELS_DEFAULT` / 面板里保存的偏好。
 *
 * ## 为什么需要它（2026-10-26 反馈）
 *
 * `/v1/models` 不带 `all=1` 时**只回 3 个精选**，而几乎所有客户端的「获取模型
 * 列表 / 一键同步」按钮打的就是这个不带参数的地址 —— 于是用户看到「桥只认三个
 * 模型」，完整目录其实躺在 `?all=1` 里。精选是**给默认视图收窄噪音**的默认值，
 * 不该是唯一选项：用户想把 32 个全灌进客户端，必须有办法说出口。
 *
 * ## 取值
 *
 * - 不设（默认）→ `curated`：精选集，行为与之前完全一致；
 * - `all`        → 全量目录（等价于让客户端自动带 `all=1`）；
 * - 正整数 N     → 精选在前、其余按目录顺序补上，取前 N 个。
 *
 * ## 两个来源，优先级明确
 *
 * ① 面板「可用模型」里保存的值（`models-default.json`，改了**立即生效**）；
 * ② 环境变量 `WORKBUDDY_MODELS_DEFAULT`（部署级默认）。
 *
 * 面板存的优先 —— 用户点了保存就该立刻看到效果，不该被 `.env` 里一个旧值压回去。
 * 面板没存过（文件不存在 / 空）才用环境变量。
 *
 * 另外 `/v1/models?limit=N` 是**请求级**覆盖，两者取更宽的那个。
 *
 * 非法值**不报错**：回退 `curated` 并记一次日志 —— 与 `numEnv()` 同一套纪律
 * （写错一个环境变量不应该让桥起不来，但也不能静默假装生效）。
 */
function parseModelsDefault(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return { mode: 'curated' };
  if (text === 'all' || text === 'full') return { mode: 'all' };
  if (text === 'curated') return { mode: 'curated' };
  /*
   * 只认严格正整数串（与 lib/config-schema.mjs 的判据 `^[1-9]\d*$` 完全一致）：
   * 旧实现用 Number() 接受 `10.0` / `8.9` / `1e1`，而诊断页按 schema 判它们非法
   * 并提示「实际按 curated」—— 两边结论相反。
   */
  if (/^[1-9]\d*$/.test(text)) return { mode: 'limit', limit: Number(text) };
  return { mode: 'curated', invalid: String(raw) };
}

/**
 * 「只给这几个模型」——`{ mode: 'ids', ids: [...] }`。
 *
 * 与 `all` / 数字三选一：数字按**目录顺序**取前 N 个（用户不关心是哪几个），
 * 而这里是用户**逐个点名**的（比如"只要三个能看图的和一个便宜的快模型"）。
 * 顺序按用户提交的顺序保留 —— 它同时决定了客户端模型列表里的先后。
 *
 * id 会过一遍可见 ASCII 与长度校验（与 `HEADER_SAFE_RE` 同一套理由：这些 id
 * 之后要作为 `X-Model-ID` 发上游，含中文/换行的 id 会让请求在更远的地方炸）。
 * **不能直接引用 `HEADER_SAFE_RE` / `MAX_MODEL_ID_LEN`**：它们定义在本文件后段，
 * 模块顶层求值的解析函数引用了它们会撞 TDZ（报错还跟"选哪几个模型"毫无关系）。
 *
 * 不存在的 id **不在这里剔除**：目录可能只是暂时没刷到，硬删等于把用户的选择
 * 静默改掉；由 `/v1/models` 返回时与实际目录求交集即可。
 */
const MODELS_DEFAULT_ID_MAX = 200;
const MODELS_DEFAULT_ID_RE = /^[\x20-\x7e]+$/;
function parseIdsDefault(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const seen = new Set();
  const ids = [];
  for (const item of list) {
    const id = typeof item === 'string' ? item.trim() : '';
    if (!id || id.length > MODELS_DEFAULT_ID_MAX) continue;
    if (!MODELS_DEFAULT_ID_RE.test(id)) continue;
    if (seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids.length ? { mode: 'ids', ids } : null;
}
/**
 * 面板保存的偏好文件（`WORKBUDDY_MODELS_DEFAULT_FILE` 仅供测试覆盖）。
 *
 * **惰性求值**：`RUNTIME_DATA_DIR` 在本文件后面才定义（它还要读 HOME 兜底），
 * 在模块顶层直接引用会撞 TDZ —— 表现为桥启动即 `Cannot access before
 * initialization`，而这个错误跟"默认给几个模型"毫无关系，极难对上号。
 */
function modelsDefaultFile() {
  return process.env.WORKBUDDY_MODELS_DEFAULT_FILE
    || join(RUNTIME_DATA_DIR, 'models-default.json');
}
/**
 * 已保存面板偏好（内存副本）。`undefined` = 还没读过，`null` = 读过但没有偏好。
 * 每次读文件太亏（`/v1/models` 是客户端的高频路径），但**改了要立刻生效**：
 * 保存接口会就地更新这份内存副本，不需要重启桥。
 */
let savedModelsDefault = undefined;
function readSavedModelsDefault() {
  if (savedModelsDefault !== undefined) return savedModelsDefault;
  try {
    const raw = JSON.parse(readFileSync(modelsDefaultFile(), 'utf8'));
    // 指定清单优先：文件里两种形状都认（`value` 字符串 = curated/all/N，
    // `ids` 数组 = 用户逐个点名的模型）。写成数组而不是把 id 拼成逗号串，
    // 是为了让 id 里的逗号 / 空格不需要转义。
    const ids = parseIdsDefault(raw?.ids);
    if (ids) { savedModelsDefault = ids; return savedModelsDefault; }
    const value = typeof raw?.value === 'string' ? raw.value.trim() : '';
    savedModelsDefault = value ? parseModelsDefault(value) : null;
  } catch {
    savedModelsDefault = null; // 没有文件 / 读坏了：都当「没保存过」
  }
  return savedModelsDefault;
}
/**
 * 当前生效的默认视图规模。
 *
 * `source` 只用于展示与排查（面板要能说清「这个数是从哪来的」）：
 * `panel` = 面板保存的；`env` = 环境变量；`builtin` = 都没设，用精选。
 */
function effectiveModelsDefault() {
  const saved = readSavedModelsDefault();
  if (saved) return { ...saved, source: 'panel' };
  const fromEnv = parseModelsDefault(process.env.WORKBUDDY_MODELS_DEFAULT);
  if (process.env.WORKBUDDY_MODELS_DEFAULT && process.env.WORKBUDDY_MODELS_DEFAULT.trim()) {
    return { ...fromEnv, source: 'env' };
  }
  return { ...fromEnv, source: 'builtin' };
}

/**
 * 每个模型**实测**支持的 `reasoning_effort` 档位。
 *
 * ## 为什么需要它（2026-10-12 用户反馈）
 *
 * 插件给 dsh 声明的档位原先**写死**成低/中/高三档。而上游到底收哪些值，
 * 目录里**没有任何字段可查**（`supportsReasoning` 只说"这个模型会推理"，
 * 不说"接受哪几档 reasoning_effort"）。声明了却不接受的值，用户一选就报错
 * （`does not support reasoning effort "xxx"`）—— 与"能力标记"是同一类问题。
 *
 * ## 数据怎么来的：实测，不猜
 *
 * `tools/dev/probe-efforts-all.mjs` 对**真实网关**逐模型 × 逐档位打一遍
 * （判据 = HTTP 200；另打一个**不带档位的对照组**，用来把"模型不可用"和
 * "这个档位不支持"分开）。2026-10-12 国际版账号、20 个模型的结论：
 *
 * - 档位全集取自**国际版桌面端产物**的 `EXTENDED_THINKING_LEVELS`
 *   （off / minimal / low / medium / high / xhigh / max，另加 none）；
 * - **档位差异是真实存在的**（这正是不能写死的原因）：
 *   · `gpt-5.6-sol / terra / luna` **不收 `minimal`**；`gpt-6-luna` 收；
 *   · `gpt-5.3-codex / 5.4 / 5.5 / primary-model` 连 **`max` 都不收**；
 *   · `gemini-3.5-flash` 不收 `xhigh`；`deepseek-v4.1-flash` 不收 `off`；
 * - **`off` / `none` 一律不声明**：`off` 对一部分模型 400、对另一部分模型虽然
 *   200 但**照样思考**（实测 reasoning_tokens > 0）；`none` 对 gemini 400。
 *   暴露出来只会造成误导或报错；
 * - `claude-haiku-4.5` / `claude-opus-4.8`：对照请求就 400
 *   （`service info not found`）—— 网关当前不接。显式空数组 = 不声明推理。
 *
 * 同日国内版账号、CN 目录 29 个推理模型的结论（矩阵与上表**按模型 id 共用**）：
 *
 * - **22 个全档**；`deepseek-v4-pro` / `deepseek-v4-flash` 只拒 `off`
 *   （`off` 照例不声明）；`deepseek-v4-pro` 国内版可用（国际版目录里根本没有它，
 *   只在国内版补全，所以并表对国际版无影响）；
 * - **7 个目录在列但网关不接**（对照即 400 `service info not found`）：
 *   `glm-4.6 / 4.6v / 4.7 / 5.0`、`hy4-preview-x`、`kimi-k2-thinking`、
 *   `minimax-m2.5` —— 显式空数组，与 claude-* 同款处理；
 * - 两端共有的 5 个模型（hy3 / hy4-preview / glm-5.2 / glm-5.3 / kimi-k2.6）
 *   复测**结论一致** → 表不需要区域维度；
 * - `deepseek-v4.1-flash` 的 CN 复测**已于 2026-10-12 16:04 补完**（换新账号后
 *   不起 429 了）：对照组 200、`off` 400、`none` 200、`minimal…max` 六档全 200
 *   （reasoning_tokens 99/147/164/49/40/123/60）→ **与国际版结论一致**，
 *   即"只拒 `off`"。先前的 429 是**旧账号**的模型级频率限制，与档位无关。
 *
 * ## 教训：第一批矩阵全错，原因是探针自己
 *
 * 第一版探针用 `max_tokens: 8` 发请求，而**推理模型会拒绝过小的输出预算**
 * （`gpt-5.6-sol`：8 → 400 `model_param_invalid`，≥64 → 200 正常答题），
 * 于是 9 个模型被误判成"完全不可调"——对照组也用 8，所以对照没对照出问题。
 * 探针现在用 1024。**测量脚本自己的参数也是被测系统的一部分。**
 *
 * ## 教训：孤立单格 400 要复测再缩表（2026-10-12 CN）
 *
 * CN 矩阵里 `space-bunny/minimal` 与 `hunyuan-2.0-thinking/xhigh` 各出现过
 * **一次** 400，其余格子全 200。直接信它就会把这两个模型误判成"不收某档"。
 * 复测 **6/6 全 200** → 判定为网关在 16 分钟持续高压下的**偶发拒绝**。
 * 区分依据：真不支持的档位是**确定性** 400（7 个死模型 9/9 格全 400、
 * gpt-5.6 不收 minimal、gemini 不收 xhigh），而偶发拒绝是孤立单格。
 * 探针对 400 不重试（只对 429 退避）—— **看到孤立 400，手动复测再决定**。
 *
 * ⚠️ 表会随上游变化而过时。上游改了档位、或加了新模型，**复跑探针**并按结果更新本表
 * （新模型先用默认三档 —— 安全：宁可少一档，不可多一个会 400 的档）。
 */
const DEFAULT_REASONING_EFFORTS = ['low', 'medium', 'high'];

/** 实测与默认不同的模型（key = 模型 id，value = 实测接受的档位，顺序即展示顺序）。 */
const REASONING_EFFORTS_BY_MODEL = {
  // 全档（minimal…max + xhigh）—— 2026-10-12 实测
  'deepseek-v4.1-flash': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'fast-model': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'balanced-model': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'hy3': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'hy4-preview': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'glm-5.2': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'glm-5.3': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k3': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k2.6': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-6-luna': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  // gpt-5.6 系：**不收 minimal**（实测 400）
  'gpt-5.6-sol': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-terra': ['low', 'medium', 'high', 'xhigh', 'max'],
  'gpt-5.6-luna': ['low', 'medium', 'high', 'xhigh', 'max'],
  // 这四个连 max 都不收
  'gpt-5.3-codex': ['low', 'medium', 'high', 'xhigh'],
  'gpt-5.4': ['low', 'medium', 'high', 'xhigh'],
  'gpt-5.5': ['low', 'medium', 'high', 'xhigh'],
  'primary-model': ['low', 'medium', 'high', 'xhigh'],
  // gemini：不收 xhigh（none / off 也 400）
  'gemini-3.5-flash': ['minimal', 'low', 'medium', 'high', 'max'],

  // ===== 国内版 2026-10-12 实测（CN 目录 29 个推理模型，全部实测）=====
  // 与上表**共有的 5 个模型**（hy3 / hy4-preview / glm-5.2 / glm-5.3 / kimi-k2.6）
  // 复测结论一致，已在上表，不重复列。deepseek-v4.1-flash 的 CN 复测**已补完**
  // （2026-10-12 16:04，换账号后）：只拒 off、其余六档全 200，与国际版一致
  // —— 同一 id 共用上表条目，此处不重复列。
  //
  // 全档（minimal…max + xhigh）——16 个。其中 space-bunny / hunyuan-2.0-thinking
  // 探针各有一格偶发 400（space-bunny/minimal、hunyuan/xhigh），**复测 6/6 全 200**
  // —— 判定为网关在持续高压下的偶发拒绝，按全档入表。真不支持的档位（见上表
  // gpt-5.6 不收 minimal、gemini 不收 xhigh）是**确定性** 400，与此不同。
  'auto': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'deepseek-v3-2-volc': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'deepseek-v4-flash': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'deepseek-v4-pro': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'glm-5.1': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'glm-5.3-flash': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'glm-5v-turbo': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'hunyuan-2.0-thinking': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'hy3-x': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k2.5': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k2.7': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k2.8-preview': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'kimi-k3-1': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'minimax-m3': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'space-bunny': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  'step-5-preview': ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],

  // 网关当前不接（对照请求 400 `service info not found`）→ 显式空数组 =
  // "不声明推理"，dsh 选择器不显示思考强度（比显示一个必然失败的控件好）。
  // 网关真提供后：复跑探针，把实测档位填回来。
  // claude-*（国际版目录在列）：
  'claude-haiku-4.5': [],
  'claude-opus-4.8': [],
  // 国内版目录在列、**网关不接**：连不带档位的对照请求都 400
  // `service info not found`（与 claude-* 同类，是可用性问题不是档位问题）。
  // 显式空数组 = 不声明推理，dsh 选择器不显示思考强度（比显示一个必然失败的控件好）。
  'glm-4.6': [],
  'glm-4.6v': [],
  'glm-4.7': [],
  'glm-5.0': [],
  'hy4-preview-x': [],
  'kimi-k2-thinking': [],
  'minimax-m2.5': [],
};

/** 取某模型的档位（只有目录说它支持推理时才该调用）。 */
function effortsFor(id) {
  const hit = REASONING_EFFORTS_BY_MODEL[id];
  // 显式空数组 = 实测一个档都不收 → 照实返回（插件会因此不声明推理）
  return Array.isArray(hit) ? hit : DEFAULT_REASONING_EFFORTS;
}

/**
 * Anthropic 的 `thinking.budget_tokens` → 上游 `reasoning_effort`。
 *
 * 为什么不原样透传 `thinking`：上游只认 `reasoning_effort`，塞 thinking 会 400。
 * 预算→档位是**近似映射**（上游按 token 预算内部控制思考量），口径写死在这里：
 *   ≤2k → low、≤8k → medium、≤24k → high、≤64k → xhigh、>64k → max。
 *
 * 只对**实测过档位**的模型下发（`REASONING_EFFORTS_BY_MODEL` 里没有这个模型
 * 就不下发）—— 与 OpenAI 路径同纪律：没有实测数据时擅自加参数，等于静默改行为。
 */
function effortForThinkingBudget(model, budget) {
  const supported = REASONING_EFFORTS_BY_MODEL[model];
  if (!Array.isArray(supported) || !supported.length) return '';
  /*
   * 没给预算 / 预算 <= 0 **不等于** medium：Claude Code 的 `thinking.type:
   * "adaptive"` 与手工构造的请求都可能不带 `budget_tokens`，猜一个档位
   * 会让上游多开思考（更慢、更贵），而客户端并没有要求。
   */
  if (!Number.isFinite(budget) || budget <= 0) return '';
  const wanted = budget <= 2000 ? 'low'
    : budget <= 8000 ? 'medium'
      : budget <= 24000 ? 'high'
        : budget <= 64000 ? 'xhigh' : 'max';
  const ladder = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  const target = ladder.indexOf(wanted);
  let best = '';
  let bestDist = Infinity;
  for (const eff of supported) {
    const idx = ladder.indexOf(eff);
    if (idx < 0) continue;
    const dist = Math.abs(idx - target);
    if (dist < bestDist) {
      bestDist = dist;
      best = eff;
    }
  }
  return best;
}

/** 该模型的输出上限（目录优先，其次 FEATURED）；取不到返回 0。 */
function maxOutputForModel(modelId) {
  const hit = catalogCache.models.find((m) => m.id === modelId);
  if (hit && Number(hit.maxOutput) > 0) return Number(hit.maxOutput);
  const featured = FEATURED.find((x) => x.id === modelId);
  return Number(featured?.maxOutput) || 0;
}

/**
 * 上游目录里 `reasoning.supportedEfforts` 的合法取值。
 *
 * 官方客户端（以及 dsh 适配器）只认这几个 id；未知值既不能展示也不能下发。
 * `off` / `none` 不在表里：它们表达"关闭思考"，而网关对它们处理不一致。
 */
const KNOWN_REASONING_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** 目录数组 → 去空、去重、只留已知档位；不是数组/没有有效值返回 null。 */
function normalizeEfforts(list) {
  if (!Array.isArray(list)) return null;
  const out = [];
  for (const raw of list) {
    const id = String(raw || '').trim();
    if (KNOWN_REASONING_EFFORTS.includes(id) && !out.includes(id)) out.push(id);
  }
  return out.length ? out : null;
}

/** 上下文档位（如 300000 / 600000 / 1000000）→ 去重升序；无效返回空数组。 */
function normalizeContextLengths(list) {
  if (!Array.isArray(list)) return [];
  return [...new Set(list.map((n) => Number(n)).filter((n) => Number.isSafeInteger(n) && n > 0))].sort((a, b) => a - b);
}

/**
 * 全局上下文预算（`WORKBUDDY_CONTEXT_WINDOW=600000`）。
 *
 * 默认（不设置）= 模型真实上限（`maxInputTokens`）：「一键接入 / 读 /v1/models」
 * 直接拿到模型能吃下的最大上下文；要保守可在「可用模型」里按模型调小 ——
 * 那份按模型偏好与控制台、dsh 插件共用同一份文件（见 `lib/model-prefs.mjs`）。
 * 上限仍受模型 maxInputTokens 约束；不设置时默认 0 = 用模型上限。
 */
const CONTEXT_WINDOW_OVERRIDE = numEnv('WORKBUDDY_CONTEXT_WINDOW', 0, { min: 1, integer: true });

/** 读按模型预算（控制台「可用模型」/ dsh 面板写在同一份偏好文件里）；坏文件视作没有自定义。 */
function readModelBudgets() {
  try {
    const prefs = readSharedModelPrefs();
    return {
      contextWindowByModel: prefs?.contextWindowByModel || {},
      paramsByModel: prefs?.paramsByModel || {},
    };
  } catch {
    return { contextWindowByModel: {}, paramsByModel: {} };
  }
}

/** 该模型「自动」时的上下文容量：全局覆盖 > 模型上限（默认最大；都无则官方默认）。 */
function autoContextWindowForModel(model) {
  const max = Number(model?.context) || 0;
  const wanted = CONTEXT_WINDOW_OVERRIDE || max || Number(model?.contextDefault) || 0;
  return max && wanted > max ? max : wanted;
}

/** 该模型对客户端暴露的上下文容量：按模型自定义 > 自动值，且不超过模型上限。 */
function contextWindowForModel(model, override = 0) {
  const max = Number(model?.context) || 0;
  const wanted = Number(override) > 0 ? Number(override) : autoContextWindowForModel(model);
  return max && wanted > max ? max : wanted;
}

/**
 * 同一模型在 `/v2/.../models` 与 `/v3/config` 里各有一份描述。
 *
 * 两个端点字段并不等价：`/v3/config` 带官方选择器用的 `reasoning.supportedEfforts`
 * 与 `contextWindow.supportedLengths`，`/v2/.../models` 有时反而缺。合并时
 * **不能让后到的薄条目把先到的丰富字段冲掉**，否则又会退回"硬编码六档"。
 */
function mergeCatalogModel(prev, next) {
  if (!prev) return next;
  // `/v3/config` 先到（官方真源）：它的标量字段优先，`/v2` 只补 v3 没给的。
  const merged = { ...next, ...prev };
  for (const [key, value] of Object.entries(next)) {
    if (merged[key] === undefined) merged[key] = value;
  }
  // reasoning / contextWindow 必须**按子字段合并**：v3 可能只给
  // supportedEfforts、v2 才带 defaultEffort/canDisableThinking；整块二选一
  // 会把另一半丢掉（实测 defaultEffort 因此消失）。
  if (prev?.reasoning || next?.reasoning) {
    merged.reasoning = {
      ...(next?.reasoning && typeof next.reasoning === 'object' ? next.reasoning : {}),
      ...(prev?.reasoning && typeof prev.reasoning === 'object' ? prev.reasoning : {}),
    };
    if (!normalizeEfforts(merged.reasoning.supportedEfforts)
      && normalizeEfforts(next?.reasoning?.supportedEfforts)) {
      merged.reasoning.supportedEfforts = next.reasoning.supportedEfforts;
    }
  }
  if (prev?.contextWindow || next?.contextWindow) {
    merged.contextWindow = {
      ...(next?.contextWindow && typeof next.contextWindow === 'object' ? next.contextWindow : {}),
      ...(prev?.contextWindow && typeof prev.contextWindow === 'object' ? prev.contextWindow : {}),
    };
    if (!normalizeContextLengths(merged.contextWindow.supportedLengths).length
      && normalizeContextLengths(next?.contextWindow?.supportedLengths).length) {
      merged.contextWindow.supportedLengths = next.contextWindow.supportedLengths;
    }
    if (!(Number(merged.contextWindow.defaultLength) > 0)
      && Number(next?.contextWindow?.defaultLength) > 0) {
      merged.contextWindow.defaultLength = next.contextWindow.defaultLength;
    }
  }
  // tags 取并集：官方选择器判定依赖 craft/chat 标签，任一端点给了都算。
  const tags = [...new Set([...(Array.isArray(prev.tags) ? prev.tags : []), ...(Array.isArray(next.tags) ? next.tags : [])])];
  if (tags.length) merged.tags = tags;
  return merged;
}

/**
 * 官方模型选择器实际列出的 id。
 *
 * 桌面端 GUI 不是把 `/v2/.../models` 全量铺出来：它用 `/v3/config` 里
 * `agents[]` 的会话 agent（tag=default → name=cli → 第一个有 models 的）
 * 加 `chat` 标签模型。这里复刻同一判据（付费线路过滤依赖账号权益，桥侧
 * 拿不到可靠输入，不做臆测）；拿不到 agent 时返回 null（= 未知，不能因此
 * 把所有模型都打成"非官方"）。
 */
function officialPickerIds(agents, models) {
  const list = Array.isArray(agents) ? agents.filter((a) => a && Array.isArray(a.models) && a.models.length) : [];
  const picker = list.find((a) => Array.isArray(a.tags) && a.tags.includes('default'))
    || list.find((a) => a.name === 'cli')
    || list[0]
    || null;
  const ids = new Set();
  if (picker) for (const id of picker.models) if (typeof id === 'string' && id) ids.add(id);
  for (const m of Array.isArray(models) ? models : []) {
    if (!m || typeof m.id !== 'string' || !m.id) continue;
    if (Array.isArray(m.tags) && m.tags.includes('chat')) ids.add(m.id);
    // 用户自定义模型在 GUI 里始终可见（selectConversationModels 的 custom 分支）
    if ((Array.isArray(m.tags) && m.tags.includes('custom')) || m.id.startsWith('custom:')) ids.add(m.id);
  }
  return ids.size ? ids : null;
}

/**
 * 取某模型的消耗倍率。
 *
 * 上游给的 `credits` 可能是**数字**，也可能是形如 `"x0.03"` 的**字符串**——
 * 只认数字会把后者静默丢掉。
 *
 * **拿不到就返回 undefined，不回退到别的区域的值**：倍率随区域与促销变化，
 * 用国内实测值去填国际版的同一个模型 id，会把免费模型标成 0.11。
 */
function creditsOf(model) {
  const raw = model?.credits;
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    const hit = /x\s*([0-9]*\.?[0-9]+)/i.exec(raw);
    if (hit) return Number(hit[1]);
  }
  return undefined;
}

// Locate the CodeBuddy / WorkBuddy desktop login file across platforms.
// Override with WORKBUDDY_AUTH_FILE when the desktop app stores it elsewhere.
//
// ⚠️ 这里必须与 `config.mjs` 的 `authDir()` **同一套口径**（两处实现，只能靠这条注释
// 与用例守住）。原先桥这边少两样，实测都出真故障：
//   1. **没有 `USERPROFILE` 兜底** —— 而 Windows 默认只有 `USERPROFILE`、没有 `HOME`；
//   2. 三个变量全空时会拼出 `join('.', 'workbuddy-desktop.info')` = **相对路径**，
//      按 cwd 解析 → 桥找不到登录文件，表现却是"用户没登录"，真凶完全看不出来。
// Windows 上优先用 LOCALAPPDATA，缺失时退回 `<home>/AppData/Local`（与 config.mjs 一致）。
/**
 * 家目录，**三级兜底**：`USERPROFILE`（Windows）→ `HOME`（POSIX）→ 系统查询。
 *
 * 为什么要 `userInfo()` 这一层（实测踩到，CI 矩阵上两个平台同时红）：
 * `homedir()` 在 `HOME` **存在但为空字符串**时直接返回**空串** ——
 * libuv 只判断 `getenv("HOME") != NULL`，**不看内容**。
 * 于是 `USERPROFILE`(无) || `HOME`('') || `homedir()`('') 整条链全落空，
 * 家目录变成空串，`join('', 'Library', ...)` 拼出相对路径。
 * `userInfo().homedir` 在 POSIX 上走 `getpwuid`，**不受空 HOME 影响**，
 * 正是「LOCALAPPDATA / HOME 都缺」这个场景需要的兜底。
 */
const HOME_FOR_AUTH = (() => {
  const fromEnv = process.env.USERPROFILE || process.env.HOME;
  if (fromEnv && fromEnv.trim()) return fromEnv.trim();
  const h = homedir();
  if (h && h.trim()) return h.trim();
  try { return userInfo().homedir || ''; } catch { return ''; }
})();
/**
 * 运行期数据目录（账本、状态、令牌）。默认 `~/.workbuddy-bridge`，与插件
 * 凭据目录同一棵树；`WORKBUDDY_DATA_DIR` 可覆盖（测试 / 便携部署）。
 *
 * 不放在安装目录的原因：pnpm 换 tgz / 重装会重写安装目录，账本与令牌
 * 都会丢（同类项目已多次因此让客户端 401、历史清零）。
 */
const RUNTIME_DATA_DIR = (() => {
  const raw = String(process.env.WORKBUDDY_DATA_DIR || '').trim();
  if (raw) return isAbsolute(raw) ? raw : join(process.cwd(), raw);
  return join(HOME_FOR_AUTH || homedir(), '.workbuddy-bridge');
})();
/**
 * 媒体任务元数据落盘：同步任务上游不保存，桥重启后必须靠本地缓存才能回答查询。
 * 只存 id/元数据（不含 prompt）；`WORKBUDDY_MEDIA_STORE=0` 可关闭。
 */
const MEDIA_STORE_FILE = process.env.WORKBUDDY_MEDIA_STORE_FILE
  || join(RUNTIME_DATA_DIR, 'media-tasks.json');
if (process.env.WORKBUDDY_MEDIA_STORE !== '0') {
  configureSubmissionStore({ file: MEDIA_STORE_FILE });
}
const WIN_LOCAL_APPDATA = process.env.LOCALAPPDATA
  || (process.platform === 'win32' ? join(HOME_FOR_AUTH, 'AppData', 'Local') : '');
/*
 * 新版客户端（WorkBuddy 5.13+）的登录目录：`~/.workbuddy/auth`（国际版迁移后是
 * `~/.workbuddy-ai/auth`）。5.13 把登录文件从旧的 `%LOCALAPPDATA%\CodeBuddyExtension\
 * Data\Public\auth` **迁移**到这里，旧位置只剩不再更新的副本。
 *
 * 优先级：显式 `WORKBUDDY_AUTH_DIR`（覆盖）→ 新版共享目录 → 旧版平台目录。
 * 与 `config.mjs` 的 `sharedAuthDirs()/legacyAuthDir()/resolveAuthFile()` 同一判据。
 */
const SHARED_AUTH_DIRS = process.env.WORKBUDDY_AUTH_DIR
  ? []
  : [
    join(HOME_FOR_AUTH, '.workbuddy', 'auth'),
    join(HOME_FOR_AUTH, '.workbuddy-ai', 'auth'),
  ];
const LEGACY_AUTH_DIRS = [
  WIN_LOCAL_APPDATA && join(WIN_LOCAL_APPDATA, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  /*
   * macOS / Linux 这两条**必须用 `HOME_FOR_AUTH`（三级兜底）**，
   * 不能用裸 `process.env.HOME`。
   *
   * 现场（CI 矩阵实测）：`LOCALAPPDATA` / `HOME` / `XDG_DATA_HOME` 三者全空时
   * （精简环境、计划任务启动、CI），上面第二条在**非 Windows 平台**上是空串，
   * 而这两条又都依赖 `process.env.HOME` —— 于是整个候选列表为空，
   * 末尾 `AUTH_DIRS[0] || '.'` 拼出**相对路径** `workbuddy-desktop.info`。
   * 相对路径按 cwd 解析，于是「桥找不到登录文件」会表现成「用户没登录」，
   * 真凶却是环境变量缺失 —— 极难查。
   *
   * Windows 之所以没暴露这个问题：`WIN_LOCAL_APPDATA` 会退到
   * `HOME_FOR_AUTH/AppData/Local`（那条**已经有兜底**）。同一个文件里两套写法不一致，
   * 于是只在矩阵里才现形。顺序不变 —— Windows 上第二条仍先命中，这两条只是兜底。
   */
  join(HOME_FOR_AUTH, 'Library', 'Application Support', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  join(HOME_FOR_AUTH, '.local', 'share', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  process.env.XDG_DATA_HOME && join(process.env.XDG_DATA_HOME, 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
];
const AUTH_DIRS = [
  process.env.WORKBUDDY_AUTH_DIR,
  ...SHARED_AUTH_DIRS,
  /* 显式 WORKBUDDY_AUTH_DIR 是覆盖而不是追加：与 config.mjs「覆盖一切」同义，
     独立桥才能彻底不扫同机其它桌面登录文件。 */
  ...(process.env.WORKBUDDY_AUTH_DIR ? [] : LEGACY_AUTH_DIRS),
  /*
   * 最后一道闸：**只放行绝对路径**。
   * 家目录万一还是解析不出来（极端容器 / 被剥光的 env），宁可让这个候选为空，
   * 也不能让一个相对路径混进 AUTH_DIRS —— 那正是本 bug 的形态。
   */
].filter((d) => d && isAbsolute(d));

/**
 * Explicit override wins; otherwise the default file name, then the first
 * `*.info` in sorted order.
 *
 * Taking "the first entry the directory happens to list" is NOT safe: the
 * login directory commonly holds more than one account snapshot (e.g. the
 * international build's `workbuddy-desktop-ai.info`) and that one sorts before
 * `workbuddy-desktop.info`. Standing alone, the bridge would then silently
 * serve the wrong account. config.mjs resolves the same way, so both entry
 * points agree.
 */
/**
 * 当前客户端的**活动**登录文件名。
 *
 * 客户端登出/换号会留下 `workbuddy-desktop.<时间>.info` 快照；它们不是活动
 * 文件，按文件名排序还会排到活动文件前面。活动文件只有这两个固定名字。
 */
const ACTIVE_AUTH_NAMES = ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info'];

/**
 * 挑活动登录文件。
 *
 * 按目录优先级：新版共享目录（`~/.workbuddy/auth`、`~/.workbuddy-ai/auth`）
 * 只要存在活动登录文件就用它（**同一目录内**两个客户端并存时取最近写入的）；
 * 都没有才落到旧版平台目录。这样「新版客户端里刚登录的账号」不会被旧版
 * 客户端后台刷新令牌（mtime 更新）压住 —— 与 config.mjs 的 resolveAuthFile()
 * 必须同一判据。
 */
function pickActiveAuthFile(dirs = AUTH_DIRS) {
  for (const dir of dirs) {
    let best = '';
    let bestAt = -1;
    for (const name of ACTIVE_AUTH_NAMES) {
      const full = join(dir, name);
      try {
        const st = statSync(full);
        if (st.mtimeMs > bestAt) { best = full; bestAt = st.mtimeMs; }
      } catch { /* 这个客户端没装 */ }
    }
    if (best) return best;
  }
  return '';
}

function defaultAuthPath() {
  const active = pickActiveAuthFile();
  if (active) return active;
  const fallback = join(AUTH_DIRS[0] || HOME_FOR_AUTH || process.cwd(), 'workbuddy-desktop.info');
  for (const dir of AUTH_DIRS) {
    try {
      const hit = readdirSync(dir).filter((f) => f.endsWith('.info')).sort()[0];
      if (hit) return join(dir, hit);
    } catch { /* directory absent on this platform */ }
  }
  /*
   * `AUTH_DIRS` 已经滤掉了非绝对路径，正常情况下 `[0]` 必然是绝对的。
   * 万一全空（家目录与所有 env 都解析不出来），**也不能退回 `'.'`** ——
   * 那正是「绝对路径悄悄变成相对路径」这个 bug 的形态。
   * 退到 `HOME_FOR_AUTH`，再不行退到 cwd，两者都是绝对的。
   */
  return fallback;
}

function resolveAuthPath() {
  if (process.env.WORKBUDDY_AUTH_FILE) return process.env.WORKBUDDY_AUTH_FILE;
  return defaultAuthPath();
}

/*
 * 多账号切换时，控制台会把桥钉在某个 `.info` 快照上（WORKBUDDY_AUTH_FILE）。
 * 但用户随后在 WorkBuddy 客户端里换号，客户端覆盖的是**它自己的默认登录文件**，
 * 不是我们钉住的快照 —— 于是桥一直读旧账号，面板显示旧账号（issue #6）。
 *
 * `WORKBUDDY_AUTH_FILE_FOLLOW` 是「桌面端当前登录文件」，`WORKBUDDY_AUTH_FOLLOW_UID`
 * 是**钉住那一刻**该文件里的账号 uid。之后该文件账号变了 = 用户在客户端换了号，
 * 桥自动改读它；账号没变（只是令牌刷新）则继续用用户显式选的快照。
 * 没给 FOLLOW_UID（旧状态）时按"快照账号 ≠ 桌面账号"迁移一次。
 */
const AUTH_FILE_FOLLOW_RAW = String(process.env.WORKBUDDY_AUTH_FILE_FOLLOW || '').trim();
/** FOLLOW 是 `auto`（不是固定路径）：启动时落到旧目录的话，运行期要能改跟共享目录新文件。 */
const AUTH_FILE_FOLLOW_IS_AUTO = AUTH_FILE_FOLLOW_RAW.toLowerCase() === 'auto';
let AUTH_FILE_FOLLOW = (() => {
  if (!AUTH_FILE_FOLLOW_RAW) return '';
  /*
   * `auto` = 跟随客户端自己的默认登录文件。
   *
   * 插件拉起桥时只知道 `.state.json` 里的钉住快照，不应该自己再复制一份
   * 「默认登录文件在哪」的探测逻辑（两套规则迟早漂移）。让桥在这里解析，
   * 与控制台/配置共用同一套 AUTH_DIRS 顺序。
   */
  if (AUTH_FILE_FOLLOW_IS_AUTO) return defaultAuthPath();
  return isAbsolute(AUTH_FILE_FOLLOW_RAW) ? AUTH_FILE_FOLLOW_RAW : '';
})();
const AUTH_FOLLOW_UID = String(process.env.WORKBUDDY_AUTH_FOLLOW_UID || '').trim();
/**
 * 显式指定了登录文件 = 用户/面板的钉住选择；否则启动时取“当前活动客户端”的文件。
 *
 * 启动后不随另一个客户端的令牌刷新来回切 —— 两个客户端同时装着时，后台刷新
 * 会让 mtime 互相追超，动态跟着切会把钱包切来切去。客户端内换号（同一个文件
 * 被重写）由 readStoredAuth 的文件指纹处理。
 *
 * 唯一的动态调整（issue #44）：启动那一刻新版共享目录为空（桌面端刚登出），
 * 只选到旧目录 CodeBuddyExtension 的过期副本；之后桌面端重新登录写回共享目录
 * 活动文件时自动切回。只向上切（旧→新），且显式钉住（WORKBUDDY_AUTH_FILE）不动。
 */
const AUTH_PINNED_EXPLICIT = Boolean(String(process.env.WORKBUDDY_AUTH_FILE || '').trim());
let AUTH_PINNED_PATH = resolveAuthPath();
let AUTH_PATH = AUTH_PINNED_PATH;
/**
 * 自动恢复出来的登录快照（代替丢失的原钉住文件被读取）。
 * 原文件重新出现且可读后会在 syncAuthPathFollow 里释放这个覆盖。
 */
let AUTH_AUTO_RESTORED_PATH = '';
const authPinnedTarget = () => AUTH_AUTO_RESTORED_PATH || AUTH_PINNED_PATH;
const authFollowProbe = { path: '', mtimeMs: -1, size: -1, uid: '', expiresAt: 0, error: '' };
const authPinnedProbe = { mtimeMs: -1, size: -1, uid: '', expiresAt: 0 };

const log = (...a) => { if (LOG) console.error(`[${new Date().toISOString()}]`, ...a); };

/*
 * 设备令牌（Discussions #42）：本机 WorkBuddy 桌面端自带的 Turing SDK 生成
 * `X-Device-Token`；没有这个头时 CN 账号会被上游先放行一次再吊销整条会话。
 * 取不到（未装桌面端 / SDK 不兼容 / 超时）时静默退回旧行为，不影响桥启动。
 */
const deviceTokenProvider = createTuringDeviceTokenProvider({
  env: process.env,
  log: (msg) => log(msg),
  defaultProductVersion: () => appVersion(),
  /*
   * 从 WorkBuddy 安装目录的 product.json / cli/package.json 反推桌面端与 CLI 版本：
   * 即使登录文件是明文（不需要读 AtRest 密钥 → 未触发 exe 版本探测）或只用插件登录，
   * 出站 UA / X-IDE-Version 也跟随本机真实版本，而不是回退到 5.9.3 / 2.165.0。
   * 显式 WORKBUDDY_APP_VERSION / WORKBUDDY_CLI_VERSION 仍优先（appVersion() 先读 env）。
   */
  onSdkDiscovered: (meta) => {
    try {
      const appV = safeVersion(String(meta?.productVersion || ''), '');
      const cliV = safeVersion(String(meta?.cliVersion || ''), '');
      if (appV && !desktopIdentity.app) desktopIdentity.app = appV;
      if (cliV && !desktopIdentity.cli) desktopIdentity.cli = cliV;
      if (meta?.dir && !desktopIdentity.exe) desktopIdentity.exe = meta.dir;
      if (appV || cliV) {
        log('desktop identity', `from Turing SDK layout: app ${desktopIdentity.app || '(unknown)'} / cli ${desktopIdentity.cli || '(unknown)'}`);
      }
    } catch { /* 身份反推失败不影响取 token */ }
  },
});
/** 同步读当前缓存 token 组成的头（仅附加到与 SDK variant / 区域匹配的请求，避免 CN 票错发国际版）。 */
function deviceTokenRegionOf(authOrRegion) {
  if (!authOrRegion) return 'cn';
  if (typeof authOrRegion === 'string') return authOrRegion === 'global' || authOrRegion === 'intl' ? 'global' : 'cn';
  if (authOrRegion.region === 'global' || authOrRegion.region === 'intl') return 'global';
  if (authOrRegion.region === 'cn') return 'cn';
  return upstreamRegion(authOrRegion) === 'intl' ? 'global' : 'cn';
}
function deviceTokenHeaders(authOrRegion = 'cn') {
  const region = deviceTokenRegionOf(authOrRegion);
  if (!deviceTokenProvider.matchesRegion(region)) return {};
  const t = deviceTokenProvider.peek();
  return t ? { 'X-Device-Token': t } : {};
}
/** 发请求前确保 token 已就绪：有缓存立刻返回；冷启动最多等 budgetMs（超时不阻塞请求）。 */
async function ensureDeviceToken(budgetMs = 5000, authOrRegion = 'cn') {
  if (!deviceTokenProvider.enabled) return '';
  if (!deviceTokenProvider.matchesRegion(deviceTokenRegionOf(authOrRegion))) return '';
  try { return await deviceTokenProvider.ensure(budgetMs); } catch { return ''; }
}

// ── 本机设备身份（对齐官方 5.13.2 `main/server.js` device-report + qimei36）──
const DEVICE_ID_SAFE_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const QIMEI36_SAFE_RE = /^[A-Za-z0-9_-]{16,64}$/;
let hostDeviceIdCache = '';
let qimei36Cache = { loaded: false, value: '' };

/**
 * 解析本机稳定的 `X-Device-Id` / `X-Channel-Device-Id`：
 *   1. 显式环境变量 `CODEBUDDY_DEVICE_ID` / `WORKBUDDY_DEVICE_ID`；
 *   2. 本机官方 WorkBuddy 桌面端的 `~/.workbuddy/device-id`（与本机 Turing SDK 载荷同机一致）；
 *   3. 回退到桥数据目录 `${RUNTIME_DATA_DIR}/device-id` 持久化 UUIDv4。
 */
function resolveHostDeviceId() {
  const envVal = String(process.env.CODEBUDDY_DEVICE_ID || process.env.WORKBUDDY_DEVICE_ID || '').trim();
  if (envVal && DEVICE_ID_SAFE_RE.test(envVal)) return envVal.toLowerCase();
  if (hostDeviceIdCache) return hostDeviceIdCache;
  if (!process.env.NODE_TEST_CONTEXT) {
    try {
      const wbCfgDir = String(process.env.WORKBUDDY_CONFIG_DIR || '').trim() || join(homedir(), '.workbuddy');
      const officialId = readFileSync(join(wbCfgDir, 'device-id'), 'utf8').trim().toLowerCase();
      if (officialId && DEVICE_ID_SAFE_RE.test(officialId)) {
        hostDeviceIdCache = officialId;
        return hostDeviceIdCache;
      }
    } catch { /* 本机未装桌面端或无 device-id 文件：走桥持久化 */ }
  }
  const bridgeDeviceFile = join(RUNTIME_DATA_DIR, 'device-id');
  try {
    const saved = readFileSync(bridgeDeviceFile, 'utf8').trim().toLowerCase();
    if (saved && DEVICE_ID_SAFE_RE.test(saved)) {
      hostDeviceIdCache = saved;
      return hostDeviceIdCache;
    }
  } catch { /* 首次生成 */ }
  hostDeviceIdCache = randomUUID().toLowerCase();
  try {
    mkdirSync(RUNTIME_DATA_DIR, { recursive: true });
    writeFileAtomic(bridgeDeviceFile, `${hostDeviceIdCache}\n`, 0o600);
  } catch { /* 只读环境仍留在内存 */ }
  return hostDeviceIdCache;
}

/** 对齐官方 `main/server.js` `encodeDeviceNameHeader`：截断 64 字符后 `encodeURIComponent`。 */
function resolveHostDeviceName() {
  const raw = String(process.env.WORKBUDDY_DEVICE_NAME || hostname() || '').trim();
  if (!raw) return '';
  return encodeURIComponent(Array.from(raw).slice(0, 64).join(''));
}

/** 官方 5.13.2 `device-report` 头组：仅发在 `/auth/state` 与 `/auth/sessions/report`。 */
function deviceReportHeaders() {
  const id = resolveHostDeviceId();
  if (!id) return {};
  const name = resolveHostDeviceName();
  return {
    'X-Device-Id': id,
    'X-Channel-Device-Id': id,
    ...(name ? { 'X-Device-Name': name } : {}),
  };
}

/**
 * 读取本机 qimei36（绝不进日志）：
 *   1. `CODEBUDDY_QIMEI36` / `WORKBUDDY_QIMEI36`（设为 `0`/`off`/`false` 可关闭）；
 *   2. 非测试环境下自动读取 `~/.workbuddy/qimei-cache.json` 中的 `qimei36`（Windows 官方客户端写入）。
 */
function resolveQimei36() {
  const explicitRaw = process.env.CODEBUDDY_QIMEI36 ?? process.env.WORKBUDDY_QIMEI36;
  if (explicitRaw !== undefined) {
    const trimmed = String(explicitRaw).trim();
    if (!trimmed || /^(?:0|false|off|no)$/i.test(trimmed)) return '';
    return QIMEI36_SAFE_RE.test(trimmed) ? trimmed : '';
  }
  if (process.env.NODE_TEST_CONTEXT) return '';
  if (qimei36Cache.loaded) return qimei36Cache.value;
  qimei36Cache.loaded = true;
  try {
    const wbCfgDir = String(process.env.WORKBUDDY_CONFIG_DIR || '').trim() || join(homedir(), '.workbuddy');
    const parsed = JSON.parse(readFileSync(join(wbCfgDir, 'qimei-cache.json'), 'utf8'));
    const q = String(parsed?.qimei36 || '').trim();
    if (q && QIMEI36_SAFE_RE.test(q)) qimei36Cache.value = q;
  } catch { /* 无缓存文件：按官方 fallback 省略 X-Device-Id-List */ }
  return qimei36Cache.value;
}

/** 对齐官方 5.13.2 `main/client-identity.js` `toWorkbuddyClientPlatform`。 */
function officialClientPlatform() {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'linux') return 'linux';
  return process.platform;
}

/** 对齐官方 5.14.x `X-Client-Platform-Version`（如 `windows/11`、`macos/15.2`）。 */
function officialClientPlatformVersion() {
  if (process.platform === 'win32') {
    const build = Number(String(release() || '').split('.')[2]) || 0;
    return build >= 22000 ? 'windows/11' : 'windows/10';
  }
  if (process.platform === 'darwin') {
    const major = Number(String(release() || '').split('.')[0]) || 0;
    // Darwin 24 = macOS 15, Darwin 23 = macOS 14
    const macMajor = major >= 20 ? major - 9 : 15;
    return `macos/${macMajor}.0`;
  }
  return 'linux';
}

/** 对齐官方 5.13.2 `main/client-identity.js` `X-Client-Product`（不含空格）。 */
function officialClientProduct(authOrRegion) {
  const region = deviceTokenRegionOf(authOrRegion);
  return region === 'global' ? 'workbuddy-ai' : 'WorkBuddy';
}

/** 对齐官方 `main/client-identity.js` 注入的三项客户端身份头（全第一方通道共用）。 */
function clientIdentityHeaders(authOrRegion, version = appVersion()) {
  return {
    'X-Client-Version': version,
    'X-Client-Platform': officialClientPlatform(),
    'X-Client-Product': officialClientProduct(authOrRegion),
  };
}

/** 对齐官方 5.13.2 内置 OpenAI Node SDK 7.39.0 的 `X-Stainless-*` 头组。 */
function stainlessSdkHeaders() {
  const osName = process.platform === 'win32'
    ? 'Windows'
    : process.platform === 'darwin'
      ? 'MacOS'
      : process.platform === 'linux'
        ? 'Linux'
        : `Other:${process.platform}`;
  const archName = process.arch === 'x64' || process.arch === 'arm64' || process.arch === 'ia32'
    ? process.arch
    : `other:${process.arch}`;
  return {
    'X-Stainless-Retry-Count': '0',
    'X-Stainless-Timeout': '1200',
    'X-Stainless-Lang': 'js',
    'X-Stainless-Package-Version': '7.39.0',
    'X-Stainless-OS': osName,
    'X-Stainless-Arch': archName,
    'X-Stainless-Runtime': 'node',
    // WorkBuddy 5.13.2 Electron 37.10.3 内置 Node 版本
    'X-Stainless-Runtime-Version': 'v22.21.1',
  };
}

// ── At-rest credential opener (WorkBuddy desktop 5.6.0+) ─────────────────
// 5.6.0+ seals auth fields in an AES-256-GCM envelope
// ({"$wbEncrypted":1,"envelope":"<base64 of {suite,keyId,nonce,authTag,ciphertext}>"}).
// The field key is a build-time constant that the app exposes only through its
// own Electron native binding, so we ask the installed binary for it and cache
// the derived key for the process lifetime.
const ATREST_AAD_DOMAIN = Buffer.from('WB-AAD\0', 'ascii');
let atRestKeyCache;
let atRestKeyPending = null; // 并发取钥合并：第二个请求等第一个 Promise，不重复拉 Electron
let atRestUsedExe = ''; // 最近一次成功取到密钥的客户端 exe（供启动日志/诊断显示）
let wantedKeyId = ''; // 登录文件里信封的 keyId —— 由 readStoredAuth 每次读取时刷新
let memoryAuth = null; // refreshed in-process; the desktop file is never rewritten

// ── Locate the WorkBuddy desktop executable ──────────────────────────────
// 客户端可以装到任意目录（E:\App\WorkBuddy、E:\App\WorkbuddyInternational、
// C:\Program Files\Tencent\WorkBuddy…），exe 名也随版本不同（WorkBuddy.exe /
// WorkBuddyAI.exe / CodeBuddy.exe）。只写死几个路径在"换目录重装"后必然失效
// —— 现象正是 `key fetch failed: spawnSync … ENOENT`。
//
// 探测顺序：显式覆盖 → 默认位置 → 磁盘浅扫描 → 系统信号兜底（进程路径 +
// 注册表安装记录，见下方）。与 lib/find-workbuddy.mjs 是同一套算法（桥刻意
// 保持自包含单文件、不 import 本项目模块；改动时两边需同步）。
/**
 * 客户端 exe 名识别。
 *
 * `-app` 这一段是 issue #36 加的：WorkBuddy 5.12.3 把真正的 Electron 主程序
 * 命名为 `WorkBuddy-app.exe`（放在 `versions\<版本>\` 下），外层同名 exe 只是
 * launcher。不认 `-app` 的话，进程镜像路径这个最准的信号会被直接过滤掉。
 */
const WB_EXE_NAME_RE = /^(?:workbuddy(?:\s*ai)?|codebuddy(?:\s*ai)?)(?:-app)?\.exe$/i;
const WB_DIR_KEYWORD_RE = /workbuddy|codebuddy/i;
const WB_DESCEND_RE = /^(?:app|apps|application|applications|program|programs|program files(?:\s*\(x86\))?|software|soft|tools?|tencent|portable|green|dev|develop|development|应用|软件)$/i;
const WB_SCAN_MAX_DIRS = 400;
const WB_SCAN_MIN_INTERVAL_MS = 3000;
const WB_MISS_RETRY_MS = 5000;

let wbExeCache = '';
let wbScanCache = null;
let wbScanAt = 0;
let wbMissAt = 0;

function wbListDirs(dir, budget) {
  if (budget.dirs <= 0) return [];
  budget.dirs -= 1;
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

/** Direct child of `dir` that looks like the client binary (full path or ''). */
function wbExeInDir(dir) {
  try {
    const hit = readdirSync(dir, { withFileTypes: true })
      .find((e) => !e.isDirectory() && WB_EXE_NAME_RE.test(e.name));
    return hit ? join(dir, hit.name) : '';
  } catch {
    return '';
  }
}

/** 磁盘浅扫描：盘根 → {App | Program Files | Tencent | …} → {含 workbuddy 的目录} → exe。 */
const WB_LINUX_BIN_RE = /^(?:workbuddy(?:\s*|-)?ai|workbuddy|codebuddy(?:\s*|-)?ai|codebuddy)(?:-[A-Za-z0-9._-]+)?(?:\.AppImage)?$/i;

function wbParseLinuxDesktopExec(content) {
  const m = /^\s*Exec\s*=\s*(.+?)\s*$/mu.exec(String(content || ''));
  if (!m) return '';
  const line = m[1].trim();
  if (/workbuddy-bridge|dashboard\/server\.mjs|\.m?js\b/i.test(line)) return '';
  let raw = line;
  if (raw.startsWith('"')) {
    const end = raw.indexOf('"', 1);
    if (end > 1) raw = raw.slice(1, end);
  } else {
    raw = raw.replace(/\s+%[fFuUdDnNickvm]\b/gu, '').trim().split(/\s+/)[0] || '';
  }
  if (!raw || !/(?:workbuddy|codebuddy)/i.test(basename(raw))) return '';
  return raw;
}

function wbLinuxScan() {
  const home = HOME_FOR_AUTH;
  const out = [];
  const push = (p) => { if (p && !out.includes(p)) out.push(p); };
  const desktopDirs = [
    join(String(process.env.XDG_DATA_HOME || join(home, '.local', 'share')), 'applications'),
    '/usr/share/applications',
    '/usr/local/share/applications',
  ];
  for (const dir of desktopDirs) {
    try {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (!e.isFile() || !e.name.endsWith('.desktop') || !WB_DIR_KEYWORD_RE.test(e.name)) continue;
        try {
          const exe = wbParseLinuxDesktopExec(readFileSync(join(dir, e.name), 'utf8'));
          if (exe && existsSync(exe)) push(exe);
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  for (const root of ['/opt', '/usr/lib', join(home, '.local', 'opt'), join(home, 'Applications')]) {
    try {
      for (const e of readdirSync(root, { withFileTypes: true })) {
        const full = join(root, e.name);
        if (!WB_DIR_KEYWORD_RE.test(e.name)) continue;
        if (!e.isDirectory()) {
          if (/\.AppImage$/i.test(e.name) && !/bridge/i.test(e.name) && WB_LINUX_BIN_RE.test(e.name) && existsSync(full)) push(full);
          continue;
        }
        for (const v of wbVersionedInstallExes(full)) push(v);
        for (const name of ['workbuddy', 'workbuddy-ai', 'WorkBuddy', 'WorkBuddyAI', 'codebuddy']) {
          const p = join(full, name);
          if (existsSync(p)) push(p);
        }
      }
    } catch { /* ignore */ }
  }
  for (const binDir of [join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin']) {
    try {
      for (const e of readdirSync(binDir, { withFileTypes: true })) {
        if (e.isDirectory() || /bridge/i.test(e.name) || !WB_LINUX_BIN_RE.test(e.name)) continue;
        const p = join(binDir, e.name);
        if (existsSync(p)) push(p);
      }
    } catch { /* ignore */ }
  }
  return out;
}

function wbScan() {
  if (process.platform === 'darwin') {
    // 包名可能被改，或放在子目录（如 /Applications/Tencent/WorkBuddy.app）
    const found = [];
    for (const app of wbMacAppDirs()) {
      for (const p of wbMacAppExeCandidates(app)) {
        if (existsSync(p) && !found.includes(p)) found.push(p);
      }
    }
    return found;
  }
  if (process.platform === 'linux') {
    return wbLinuxScan();
  }
  if (process.platform !== 'win32') return [];
  const found = [];
  const seen = new Set();
  const push = (p) => { if (p && !seen.has(p)) { seen.add(p); found.push(p); } };

  for (let c = 67; c <= 90; c += 1) { // C: … Z:
    const drive = `${String.fromCharCode(c)}:\\`;
    if (!existsSync(drive)) continue;
    // 名字通道也每盘独立预算（与结构通道 / lib/find-workbuddy.mjs 同口径）
    const budget = { dirs: WB_SCAN_MAX_DIRS };
    /*
     * 先走结构通道：不依赖目录名/exe 名，最不容易被客户端改版打穿。
     * **每盘独立预算** —— 共用一份时，实测本机 C 盘 28 + D 盘 83 个一级目录
     * 就把额度吃光，E 盘永远轮不到，扫描静默返回空。
     */
    const seedBudget = { dirs: WB_SCAN_MAX_DIRS };
    for (const seed of wbVersionedScanSeeds(drive, seedBudget)) {
      for (const p of wbScanVersionedLayouts(seed, seedBudget)) push(p);
    }
    /*
     * 名字通道命中的目录也要探 `versions\<ver>\`：只放外层 launcher 的话，
     * 版本目录里的 `-app.exe` 仍会漏掉（与 lib/find-workbuddy.mjs 同步）。
     */
    const pushDir = (dir) => {
      const versioned = [];
      pushVersionedAppCandidates(dir, versioned);
      for (const p of versioned) push(p);
      push(wbExeInDir(dir));
    };
    for (const name1 of wbListDirs(drive, budget)) {
      const p1 = join(drive, name1);
      if (WB_DIR_KEYWORD_RE.test(name1)) {
        // E:\App\WorkbuddyInternational\WorkBuddy.exe
        pushDir(p1);
        for (const name2 of wbListDirs(p1, budget)) pushDir(join(p1, name2));
      } else if (WB_DESCEND_RE.test(name1)) {
        for (const name2 of wbListDirs(p1, budget)) {
          const p2 = join(p1, name2);
          if (WB_DIR_KEYWORD_RE.test(name2)) {
            pushDir(p2);
            for (const name3 of wbListDirs(p2, budget)) pushDir(join(p2, name3));
          } else if (WB_DESCEND_RE.test(name2)) {
            // C:\Program Files\Tencent\WorkBuddy\WorkBuddy.exe
            for (const name3 of wbListDirs(p2, budget)) {
              if (WB_DIR_KEYWORD_RE.test(name3)) pushDir(join(p2, name3));
            }
          }
        }
      }
    }
  }
  return found;
}

/**
 * 「版本化安装」的结构特征 —— **不依赖任何名字**。
 *
 * WorkBuddy 5.12.3+ 的布局有一个与名字无关的特征：
 *
 *   <安装根>/
 *   ├── WorkBuddy.exe            ← launcher（名字可能变）
 *   └── versions/
 *       └── 5.12.3/              ← 形如 semver
 *           └── WorkBuddy-app.exe ← 真正的 Electron 主程序
 *
 * 实测用户把客户端装在 `E:\App\WB\CN`，`WB` / `CN` 都不含 workbuddy，
 * exe 名还带 `-app`。按名字扫全部落空，只能靠"进程正在运行"兜着 ——
 * 客户端一关就取不到密钥。所以这里改成问「结构长什么样」。
 *
 * 与 lib/find-workbuddy.mjs 的 versionedInstallExes 同款
 * （桥保持自包含单文件，改动时两处同步）。
 */
const WB_SEMVER_RE = /^\d+\.\d+(?:\.\d+)?(?:[.\-_]\d+)?$/;

/**
 * base 下 `versions\<semver>\*.exe`（排除卸载器/更新器），按版本降序。
 *
 * @param {string} base 候选安装根目录
 * @returns {string[]}
 */
function wbVersionedInstallExes(base) {
  const versionsDir = join(base, 'versions');
  let entries;
  try {
    entries = readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const versionDirs = entries
    .filter((e) => e.isDirectory() && WB_SEMVER_RE.test(e.name))
    .map((e) => e.name)
    /* 版本号按数字段降序：5.12.10 必须排在 5.12.9 前面（字典序会反） */
    .sort((a, b) => {
      const pa = a.split(/[.\-_]/).map((x) => Number(x) || 0);
      const pb = b.split(/[.\-_]/).map((x) => Number(x) || 0);
      for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const d = (pb[i] || 0) - (pa[i] || 0);
        if (d !== 0) return d;
      }
      return 0;
    });

  const out = [];
  for (const v of versionDirs) {
    const vdir = join(versionsDir, v);
    let files;
    try {
      files = readdirSync(vdir, { withFileTypes: true });
    } catch {
      continue;
    }
    /* exe 名不做关键词限制：产品改名时仍能命中；只挡掉卸载器/更新器 */
    const exes = files
      .filter((f) => !f.isDirectory() && /\.exe$/i.test(f.name) && !/^(?:unins|uninstall|repair|update|setup)/i.test(f.name))
      .map((f) => f.name)
      /* 主程序名优先，其次 *-app.exe，最后其它 exe —— 避免 helper exe 排在前面被当成主程序 */
      .sort((a, b) => {
        const rank = (name) => (WB_EXE_NAME_RE.test(name) ? 0 : /-app\.exe$/i.test(name) ? 1 : 2);
        return rank(a) - rank(b) || a.localeCompare(b);
      });
    for (const f of exes) out.push(join(vdir, f));
  }
  return out;
}

/**
 * 在 seed 目录下按结构找版本化安装（深度 2）。
 *
 * @param {string} seed
 * @param {{dirs: number}} budget
 * @param {number} [depth]
 * @returns {string[]}
 */
function wbScanVersionedLayouts(seed, budget, depth = 2) {
  const found = [];
  /*
   * seed 自己就可能是安装根（如 `D:\WorkBuddy` 目录名命中关键词，直接被
   * wbVersionedScanSeeds 选作 seed）。原实现只检查 seed 的子目录，于是
   * `D:\WorkBuddy\versions\5.13.2\WorkBuddy-app.exe` 会被跳过 —— 只剩名字通道
   * 找到外层 launcher，取密钥时拿到 `activation-log launch …`（issue #36 同款症状）。
   */
  for (const h of wbVersionedInstallExes(seed)) found.push(h);
  const walk = (dir, level) => {
    if (level > depth || budget.dirs <= 0) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      if (budget.dirs <= 0) return;
      budget.dirs -= 1;
      const sub = join(dir, e.name);
      const hit = wbVersionedInstallExes(sub);
      if (hit.length) {
        for (const h of hit) found.push(h);
        continue; // 已命中，不再往下
      }
      walk(sub, level + 1);
    }
  };
  walk(seed, 1);
  return found;
}

/**
 * 把盘根展开成结构扫描的 seed（`App` / `Program Files` 等父目录及其一级子目录）。
 *
 * 第二层**不筛名字**：`E:\App` 一旦判定为应用目录，它下面叫什么由用户决定
 * （`WB` / `CN` 都不在名单里），判据交给后面的结构检查。
 */
function wbVersionedScanSeeds(drive, budget) {
  const seeds = [];
  const seen = new Set();
  const add = (d) => { if (!seen.has(d)) { seen.add(d); seeds.push(d); } };
  for (const name1 of wbListDirs(drive, budget)) {
    const p1 = join(drive, name1);
    if (WB_DESCEND_RE.test(name1)) {
      add(p1);
      for (const name2 of wbListDirs(p1, budget)) add(join(p1, name2));
    } else if (WB_DIR_KEYWORD_RE.test(name1)) {
      add(p1);
    }
  }
  return seeds;
}

/**
 * 读 macOS `.app` 的 `CFBundleExecutable`（`Contents/Info.plist`）。
 *
 * Electron 应用的可执行文件名由 plist 声明，不一定等于产品名：腾讯打包的
 * WorkBuddy 5.8.x 没改名，`Contents/MacOS/` 下只有 `Electron`。只拼产品名会让
 * 探测全部落空（「未找到可执行文件」而客户端其实装得好好的）。
 *
 * 只解析 XML plist；二进制 plist / 读取失败返回 ''，由 `Electron` 候选兜底。
 * 与 lib/find-workbuddy.mjs 同款（桥保持自包含单文件，改动时两处同步）。
 */
const wbPlistExeCache = new Map();
function macAppExecutableName(appDir) {
  const plistPath = join(appDir, 'Contents', 'Info.plist');
  if (wbPlistExeCache.has(plistPath)) return wbPlistExeCache.get(plistPath);
  let name = '';
  try {
    const text = readFileSync(plistPath, 'utf8');
    if (!text.startsWith('bplist')) {
      const m = /<key>\s*CFBundleExecutable\s*<\/key>\s*<string>([^<]+)<\/string>/u.exec(text);
      if (m) name = String(m[1].trim()).split(/[\\/]/).pop() || '';
    }
  } catch {
    /* 没有 plist 或读不动：交给调用方的其它候选 */
  }
  wbPlistExeCache.set(plistPath, name);
  return name;
}

/** 一个 `.app` 包里可能的可执行文件：产品名 / plist 声明名 / Electron 兜底。 */
function wbMacAppExeCandidates(appDir) {
  const macos = join(appDir, 'Contents', 'MacOS');
  const out = [join(macos, 'WorkBuddy')];
  const declared = macAppExecutableName(appDir);
  if (declared) out.push(join(macos, declared));
  out.push(join(macos, 'Electron'));
  return out;
}

/** macOS 标准应用目录里名字像客户端的 `.app`（包名可能被改，不能只认两个固定名字）。 */
function wbMacAppDirs() {
  const out = [];
  for (const root of ['/Applications', join(homedir(), 'Applications')]) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const full = join(root, entry.name);
        if (/\.app$/i.test(entry.name) && WB_DIR_KEYWORD_RE.test(entry.name)) {
          out.push(full);
          continue;
        }
        try {
          for (const sub of readdirSync(full, { withFileTypes: true })) {
            if (sub.isDirectory() && /\.app$/i.test(sub.name) && WB_DIR_KEYWORD_RE.test(sub.name)) {
              out.push(join(full, sub.name));
            }
          }
        } catch { /* ignore */ }
      }
    } catch {
      /* 目录不存在 / 无权限 */
    }
  }
  return out;
}

/**
 * 静态候选：显式覆盖 + 各平台默认安装位置，最可信在前。
 * 只做路径拼接、不碰磁盘 —— 调用方可先用它做廉价的 `existsSync` 命中判断。
 */
/**
 * WorkBuddy 5.12.3+ 的新布局：真正的 Electron 主程序在 `versions\<版本>\` 下。
 *
 * 外层同名 exe 只是 launcher（545 KB）—— 对它执行
 * `ELECTRON_RUN_AS_NODE=1 <exe> -e "…loggerGet()"` 只会打印
 * `activation-log launch …`，stdout 不是 JSON，于是 `unparsable payload`，
 * 取不到 atRestSecretKey，登录凭据解不开、模型目录为空（issue #36）。
 *
 * atRestKey() 本来就是「逐个候选真实试一次，失败就试下一个」，
 * 缺的只是候选列表里没有这一项。
 *
 * 注：`lib/find-workbuddy.mjs` 里有一份等价实现 —— 桥不 import lib
 * （保持单文件可分发），两处必须同步改。
 *
 * @param {string} base 安装根目录（如 `%LOCALAPPDATA%\Programs\WorkBuddy`）
 * @param {string[]} out 候选数组（原地追加）
 */
function pushVersionedAppCandidates(base, out) {
  const versionsDir = join(base, 'versions');
  let entries = [];
  try {
    entries = readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    return; // 旧布局没有 versions\ 目录，正常情况
  }
  /* 版本号按数字段降序：5.12.10 必须排在 5.12.9 前面（字典序会反过来） */
  const versionDirs = entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => {
      const pa = a.split(/[.\-_]/).map((x) => Number(x) || 0);
      const pb = b.split(/[.\-_]/).map((x) => Number(x) || 0);
      for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
        const d = (pb[i] || 0) - (pa[i] || 0);
        if (d !== 0) return d;
      }
      return 0;
    });
  for (const v of versionDirs) {
    const vdir = join(versionsDir, v);
    let files = [];
    try {
      files = readdirSync(vdir, { withFileTypes: true });
    } catch {
      continue;
    }
    /*
     * 与 wbVersionedInstallExes 同口径：版本目录里除卸载/更新器外都是候选
     * （产品改名成不带 `-app` 的 exe 也不漏）；排序优先主程序名、其次
     * `*-app.exe`、最后其它 exe。Windows 文件名大小写不敏感，按 /i 匹配，
     * 不能假设磁盘上一定叫 `WorkBuddy-app.exe`。
     */
    const exes = files
      .filter((f) => !f.isDirectory() && /\.exe$/i.test(f.name) && !/^(?:unins|uninstall|repair|update|setup)/i.test(f.name))
      .map((f) => f.name)
      .sort((a, b) => {
        const rank = (name) => (WB_EXE_NAME_RE.test(name) ? 0 : /-app\.exe$/i.test(name) ? 1 : 2);
        return rank(a) - rank(b) || a.localeCompare(b);
      });
    for (const f of exes) out.push(join(vdir, f));
  }
}

function workBuddyStaticCandidates() {
  const out = [];
  if (process.env.WORKBUDDY_APP_EXECUTABLE) out.push(process.env.WORKBUDDY_APP_EXECUTABLE);
  if (process.platform === 'win32') {
    const names = ['WorkBuddy.exe', 'WorkBuddyAI.exe', 'CodeBuddy.exe'];
    for (const root of [
      process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'Programs'),
      process.env.ProgramFiles,
      process.env['ProgramFiles(x86)'],
    ].filter(Boolean)) {
      for (const dir of ['WorkBuddy', 'WorkBuddy AI', 'WorkBuddyAI', 'CodeBuddy']) {
        const base = join(root, dir);
        /*
         * 5.12.3+ 主程序在 versions\<版本>\ 下（issue #36），排在 launcher 前：
         * 外层同名 exe 只是 launcher，先试它只会得到 `activation-log launch …`。
         */
        pushVersionedAppCandidates(base, out);
        for (const name of names) out.push(join(base, name));
      }
    }
    out.push('E:\\App\\WorkBuddy\\WorkBuddy.exe');
    out.push('E:\\App\\WorkBuddy\\WorkBuddyAI.exe');
    out.push('D:\\App\\WorkBuddy\\WorkBuddy.exe');
  } else if (process.platform === 'darwin') {
    for (const app of [
      '/Applications/WorkBuddy.app',
      '/Applications/WorkBuddy AI.app',
      join(homedir(), 'Applications', 'WorkBuddy.app'),
      join(homedir(), 'Applications', 'WorkBuddy AI.app'),
    ]) {
      // 产品名（改过名的 build）、plist 声明名（Electron 壳的权威来源）、
      // Electron（plist 读不出时的兜底）。
      out.push(...wbMacAppExeCandidates(app));
    }
  } else {
    for (const p of [
      '/opt/WorkBuddy/workbuddy',
      '/opt/WorkBuddy AI/workbuddy-ai',
      '/opt/WorkBuddyAI/workbuddy-ai',
      '/opt/CodeBuddy/codebuddy',
      '/usr/lib/workbuddy/workbuddy',
      '/usr/local/bin/workbuddy',
      join(HOME_FOR_AUTH, '.local', 'bin', 'workbuddy'),
      join(HOME_FOR_AUTH, '.local', 'opt', 'WorkBuddy', 'workbuddy'),
    ]) {
      out.push(p);
    }
  }
  return out;
}

/**
 * 全部候选：静态在前，扫描兜底（带缓存与失败防抖 —— "客户端正在重装"的窗口期内
 * 不会每次调用都全盘扫一遍）。返回**数组**而不是单个路径：机器上可能并存
 * 多个 build，由 atRestKey() 按登录文件的 keyId 挑选。
 * 只想找一个可用 exe 时优先用 workBuddyStaticCandidates()，别为标准安装白付扫描成本。
 */
function workBuddyExeCandidates() {
  if (wbExeCache && existsSync(wbExeCache)) return [wbExeCache];

  const out = workBuddyStaticCandidates();

  if (wbScanCache && !wbScanCache.some((p) => existsSync(p))) {
    wbScanCache = null; // 陈旧：命中的文件都不在了 → 允许重扫（由防抖限制频率）
  }
  if (!wbScanCache && Date.now() - wbScanAt >= WB_SCAN_MIN_INTERVAL_MS) {
    wbScanAt = Date.now();
    const hits = wbScan();
    if (hits.length) wbScanCache = hits;
  }
  if (wbScanCache) {
    for (const p of wbScanCache) {
      if (!out.includes(p)) out.push(p); // 静态与扫描可能重叠，去重
    }
  }
  return out;
}

// ── 系统信号兜底（Windows）：进程镜像路径 + 注册表安装记录 ───────────────
// 静态候选与目录扫描本质上都在"猜路径"；客户端装进 `D:\随机名字\` 就会全部
// 落空。而下面两类信号是**客户端自己留下的、与安装位置无关**：
//   ① 运行中进程的镜像路径（客户端在用时即安装位置，最准）；
//   ② 注册表卸载记录 / 深链协议（workbuddy://…）/ App Paths —— 官方安装器
//      必写（否则"应用和功能"里看不到它），装到任何目录都有。
// PowerShell 冷启动数秒，故只在前面全部落空时执行，且带缓存与失败防抖。
// 与 lib/find-workbuddy.mjs 同款（桥保持自包含单文件；改动时两边需同步）。
const WB_SYS_PROBE_MIN_INTERVAL_MS = 120000;
let wbSysHits = null;
let wbSysProbeAt = 0;

/**
 * 异步子进程：stdin 可选、输出有限收集、超时 kill。
 *
 * 请求路径上的 `spawnSync` 会阻塞整个事件循环（取密钥最长 20s，期间所有
 * 在途流式响应停摆），所以统一走这里。返回形状与 spawnSync 对齐：
 * `{ error, code, stdout, stderr }`，调用方自己决定如何解释。
 */
/**
 * @param {string} exe
 * @param {string[]} args
 * @param {{
 *   input?: string | null,
 *   env?: NodeJS.ProcessEnv,
 *   timeout?: number,
 *   maxBuffer?: number,
 *   stdio?: import('node:child_process').StdioOptions,
 * }} [options]
 * @returns {Promise<{ error: Error | null, code: number | null, stdout: string, stderr: string }>}
 */
function runChild(exe, args, {
  input = null,
  env = undefined,
  timeout = 20000,
  maxBuffer = 1024 * 1024,
  stdio = ['ignore', 'pipe', 'pipe'],
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let child = null;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    timer = setTimeout(() => {
      try { child?.kill(); } catch { /* 已经退出 */ }
      finish({ error: new Error(`timeout after ${timeout}ms`), code: null, stdout, stderr });
    }, timeout);
    try {
      child = spawn(exe, args, { env: env || process.env, stdio, cwd: tmpdir(), windowsHide: true });
    } catch (e) {
      finish({ error: e, code: null, stdout: '', stderr: '' });
      return;
    }
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
        if (stdout.length > maxBuffer) {
          try { child.kill(); } catch { /* 已经退出 */ }
          finish({ error: new Error(`stdout exceeded ${maxBuffer} bytes`), code: null, stdout: '', stderr });
        }
      });
    }
    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (chunk) => {
        if (stderr.length < maxBuffer) stderr += chunk;
      });
    }
    child.on('error', (e) => finish({ error: e, code: null, stdout, stderr }));
    child.on('close', (code) => finish({ error: null, code, stdout, stderr }));
    if (input !== null && child.stdin) {
      // 子进程提前退出时 EPIPE 不应变成未捕获异常。
      child.stdin.on('error', () => { /* ignore */ });
      child.stdin.end(input);
    }
  });
}

function wbPowershellPath() {
  const full = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  return existsSync(full) ? full : 'powershell';
}

/** 一次调用收集全部信号，base64 输出（免受编码/引号影响）。 */
const WB_SYS_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$out = @{ procs = @(); reg = @() }
Get-Process | Where-Object { $_.Name -match '^(WorkBuddy|CodeBuddy)' } | ForEach-Object {
  if ($_.Path) { $out.procs += $_.Path }
}
$roots = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall'
)
foreach ($r in $roots) {
  Get-ChildItem $r | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    if ("$($p.DisplayName)" -match 'WorkBuddy|CodeBuddy') {
      $out.reg += @{ icon = "$($p.DisplayIcon)"; uninst = "$($p.UninstallString)" }
    }
  }
}
foreach ($proto in @('workbuddy', 'workbuddyai', 'codebuddy')) {
  foreach ($hive in @('HKCU:\Software\Classes', 'HKLM:\Software\Classes')) {
    $cmd = (Get-ItemProperty "$hive\$proto\shell\open\command").'(default)'
    if ($cmd) { $out.reg += @{ cmd = "$cmd" } }
  }
}
foreach ($hive in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\App Paths', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\App Paths')) {
  Get-ChildItem $hive | Where-Object { $_.PSChildName -match 'WorkBuddy|CodeBuddy' } | ForEach-Object {
    $d = (Get-ItemProperty $_.PSPath).'(default)'
    if ($d) { $out.reg += @{ cmd = "$d" } }
  }
}
[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($out | ConvertTo-Json -Depth 5 -Compress)))
`;

/**
 * PowerShell 5.1 的 ConvertTo-Json 会把**单元素数组退化成标量**（`["a"]` 输出成
 * `"a"`）。单客户端机器上 procs / reg 恰好可能只有一个元素 —— 不归一化就会在
 * `for...of` 里遍历字符串的字符。一律先过数组。
 */
const wbAsArray = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

/** 从信号里提取客户端 exe：exe 名直接认；卸载器/图标路径取所在目录再找本体。 */
function wbExtractExePaths(signal) {
  const out = [];
  const push = (p) => {
    const v = String(p || '').trim();
    if (v && !out.includes(v)) out.push(v);
  };
  /**
   * 从一个目录里找客户端 exe，**并顺带探 5.12.3+ 的 versions\ 布局**。
   *
   * Issue #36：注册表 `DisplayIcon` 记的是安装根目录下的**launcher**
   * （如 `E:\App\WB\CN\WorkBuddy.exe`），真正的 Electron 主程序在
   * `versions\5.12.3\WorkBuddy-app.exe`。只回 launcher 等于没修 ——
   * 拿到它照样 `unparsable payload`。所以这里把 versions\ 下的候选
   * **排在前面**（它们才是能真正取到密钥的那个）。
   */
  const hitInDir = (dir) => {
    const versioned = [];
    pushVersionedAppCandidates(dir, versioned);
    if (versioned.length) {
      /* versions\ 命中优先：launcher 在后，作为"万一 -app.exe 不可用"的退路 */
      for (const v of versioned) push(v);
      const legacy = wbExeInDir(dir);
      if (legacy) push(legacy);
      return versioned[0];
    }
    const hit = wbExeInDir(dir);
    if (hit) push(hit);
    return hit;
  };
  const baseOf = (p) => String(p || '').split(/[\\/]/).pop() || '';
  for (const p of wbAsArray(signal?.procs)) {
    if (WB_EXE_NAME_RE.test(baseOf(p))) push(p);
  }
  for (const rec of wbAsArray(signal?.reg)) {
    // 三个字段都要尝试（而非短路取值）：icon 可能指向无关程序甚至系统图标，
    // 此时 uninst（卸载器路径）是唯一线索。
    for (const raw of [rec.icon, rec.uninst, rec.cmd]) {
      const m = /([A-Za-z]:\\[^"]*?\.exe)/i.exec(String(raw || ''));
      if (!m) continue;
      const exe = m[1];
      if (WB_EXE_NAME_RE.test(baseOf(exe))) {
        /*
         * 名字像客户端，但 5.12.3+ 下它可能是 launcher。
         * 先从它所在目录探 versions\（有就优先用），没有才用它本身。
         */
        const versioned = [];
        pushVersionedAppCandidates(dirname(exe), versioned);
        if (versioned.length) {
          for (const v of versioned) push(v);
          push(exe); // launcher 留作退路
        } else {
          push(exe);
        }
        continue;
      }
      hitInDir(dirname(exe)); // 卸载器与客户端同目录
    }
  }
  return out;
}

/** 系统信号兜底（Windows）。成功缓存；失败 2 分钟内不重试；任何异常静默返回 []。 */
async function wbProbePosixSystemSignals() {
  const hits = [];
  const push = (p) => {
    const clean = String(p || '').trim();
    if (!clean || clean.includes('workbuddy-bridge') || /\.m?js$/i.test(clean)) return;
    if (!hits.includes(clean) && existsSync(clean)) hits.push(clean);
  };
  if (process.platform === 'darwin') {
    const rMd = await runChild('mdfind', ["kMDItemKind == 'Application' && (kMDItemFSName == '*WorkBuddy*' || kMDItemFSName == '*CodeBuddy*')"], { timeout: 8000 });
    for (const line of String(rMd.stdout || '').split(/\r?\n/)) {
      const app = line.trim();
      if (/\.app$/i.test(app) && WB_DIR_KEYWORD_RE.test(app)) {
        for (const p of wbMacAppExeCandidates(app)) push(p);
      }
    }
    const rPs = await runChild('ps', ['-axo', 'comm='], { timeout: 4000 });
    for (const line of String(rPs.stdout || '').split(/\r?\n/)) {
      const m = /(\/[^\n]*?\.app\/Contents\/MacOS\/[^\s]+)/i.exec(line.trim());
      if (m && WB_DIR_KEYWORD_RE.test(m[1])) push(m[1]);
    }
  } else if (process.platform === 'linux') {
    const rPs = await runChild('ps', ['-eo', 'args='], { timeout: 4000 });
    for (const line of String(rPs.stdout || '').split(/\r?\n/)) {
      const m = /(\/[^\s]*(?:workbuddy|codebuddy)[^\s]*)/i.exec(line.trim());
      if (m && WB_LINUX_BIN_RE.test(basename(m[1]))) push(m[1]);
    }
  }
  if (hits.length) wbSysHits = hits;
  return hits;
}

async function wbProbeSystemSignals() {
  if (wbSysHits && wbSysHits.some((p) => existsSync(p))) return wbSysHits;
  wbSysHits = null; // 陈旧：命中都已不存在 → 允许重探（由防抖限制频率）
  if (Date.now() - wbSysProbeAt < WB_SYS_PROBE_MIN_INTERVAL_MS) return [];
  wbSysProbeAt = Date.now();
  if (process.platform === 'darwin' || process.platform === 'linux') {
    return wbProbePosixSystemSignals();
  }
  if (process.platform !== 'win32') return [];

  let signal;
  try {
    const res = await runChild(wbPowershellPath(), ['-NoProfile', '-NonInteractive', '-Command', WB_SYS_PROBE_SCRIPT], {
      timeout: 20000,
      maxBuffer: 1048576,
    });
    if (res.error || res.code !== 0 || !res.stdout) return [];
    signal = JSON.parse(Buffer.from(String(res.stdout).replace(/\s+/g, ''), 'base64').toString('utf8'));
  } catch {
    return [];
  }
  const hits = wbExtractExePaths(signal).filter((p) => existsSync(p));
  if (hits.length) wbSysHits = hits;
  return hits;
}

/**
 * 读 JSON；文件不存在 / 半写入 / 权限问题一律返回 null。
 *
 * 版本探测发生在启动与凭据读取路径上，任何异常都不该影响桥主流程。
 */
function readJsonSafe(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * 从桌面端安装目录读版本，供出站身份使用（见 APP_VERSION 那段注释）。
 *
 * 两个真源都在安装目录里、无需启动 PowerShell：
 *   · `resources/install-manifest.json` → `appVersion`（桌面端自身版本）
 *   · `resources/app.asar.unpacked/cli/package.json` → `version`（内置 CLI）
 *
 * macOS 的 exe 在 `<app>/Contents/MacOS/`，资源在 `<app>/Contents/Resources/`；
 * Windows/Linux 的 exe 在安装根，资源在同级 `resources/`。两类形状都试。
 * 读不到就保持空串 —— 由 env 覆盖或回退值兜底，不猜、不影响请求。
 */
function detectDesktopVersionsFromExe(exe) {
  if (!exe) return;
  const exeDir = dirname(exe);
  const resourceDirs = [...new Set([
    join(exeDir, 'resources'),
    join(exeDir, 'Resources'),
    join(dirname(exeDir), 'Resources'),
    /*
     * 版本化布局 `root\versions\<ver>\WorkBuddy-app.exe` 的 resources 也可能
     * 挂在安装根（再上两级）而不是版本目录里；老布局 launcher 则在根目录。
     */
    join(dirname(dirname(exeDir)), 'resources'),
    join(dirname(dirname(exeDir)), 'Resources'),
  ])];
  let app = '';
  let cli = '';
  for (const dir of resourceDirs) {
    const manifest = readJsonSafe(join(dir, 'install-manifest.json'))
      || readJsonSafe(join(dir, 'resources', 'install-manifest.json'));
    const cliPkg = readJsonSafe(join(dir, 'app.asar.unpacked', 'cli', 'package.json'))
      || readJsonSafe(join(dir, 'resources', 'app.asar.unpacked', 'cli', 'package.json'));
    app = app || safeVersion(String(manifest?.appVersion || ''), '');
    cli = cli || safeVersion(String(cliPkg?.version || ''), '');
    if (app || cli) break;
  }
  if (!app && !cli) return;
  desktopIdentity.app = app;
  desktopIdentity.cli = cli;
  desktopIdentity.exe = exe;
  log('desktop identity', `app ${app || '(unknown)'} / cli ${cli || '(unknown)'}`);
}

/**
 * 首个存在的客户端 exe；全部落空返回 ''。成功结果缓存，缓存失效自动重探。
 * 先便宜的（静态 + 扫描），全落空才动 PowerShell 兜底。
 */
async function resolveWorkBuddyExe() {
  if (wbExeCache && existsSync(wbExeCache)) return wbExeCache;
  wbExeCache = '';
  if (Date.now() - wbMissAt < WB_MISS_RETRY_MS) return '';
  let hit = workBuddyStaticCandidates().find((p) => existsSync(p));
  if (!hit) hit = workBuddyExeCandidates().find((p) => existsSync(p));
  if (!hit) hit = (await wbProbeSystemSignals()).find((p) => existsSync(p));
  if (hit) {
    wbExeCache = hit;
    detectDesktopVersionsFromExe(hit);
    return hit;
  }
  wbMissAt = Date.now();
  return '';
}

/*
 * 标准安装路径在启动时就能命中，先同步读一次版本：这样第一笔目录/聊天请求
 * 就用上桌面端的真实版本，而不是回退值。装在自定义目录的用户由
 * resolveWorkBuddyExe() 在读取桌面凭据时补探测。
 */
try {
  const exe = workBuddyStaticCandidates().find((p) => existsSync(p));
  if (exe) detectDesktopVersionsFromExe(exe);
} catch { /* 版本探测失败不影响桥启动 */ }

/** Length-prefixed UTF-8 string: uint32 big-endian length then the bytes. */
function encodeLengthPrefixed(value) {
  const bytes = Buffer.from(value, 'utf8');
  const len = Buffer.allocUnsafe(4);
  len.writeUInt32BE(bytes.length);
  return Buffer.concat([len, bytes]);
}

/** Additional authenticated data for a FIELD-framed sym-v1 envelope. */
function atRestFieldAad(keyId, suite) {
  const suiteBytes = Buffer.allocUnsafe(4);
  suiteBytes.writeUInt32BE(suite);
  return Buffer.concat([
    ATREST_AAD_DOMAIN,
    Buffer.from([1]),
    encodeLengthPrefixed('WBEV1'),
    encodeLengthPrefixed('sym-v1'),
    suiteBytes,
    encodeLengthPrefixed(keyId),
    Buffer.from([2]),
    Buffer.from([0]),
    Buffer.from([0]),
  ]);
}

/** keyId of a derived field key — same truncation the envelopes use. */
function atRestKeyId(key) {
  return createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/** Envelope keyId carried by an encrypted field ('' for plaintext / malformed). */
function fieldKeyIdOf(value) {
  if (!isEncryptedField(value)) return '';
  try {
    return JSON.parse(Buffer.from(value.envelope, 'base64').toString('utf8')).keyId || '';
  } catch {
    return '';
  }
}

/** 从某个 exe 取一次密钥载荷；失败返回 { error }。按 exe 缓存 Promise（并发合并）。 */
const keyPayloadCache = new Map();
async function fetchKeyPayloadFrom(exe) {
  const slot = String(exe || '');
  const cached = keyPayloadCache.get(slot);
  if (cached) return cached;
  const pending = (async () => {
    const script =
      "try{process.stdout.write(process._linkedBinding('electron_browser_workbuddy_storage').loggerGet())}"
      + 'catch(e){process.exitCode=3;process.stderr.write(String((e&&e.message)||e))}';
    // stdin 必须忽略：Electron 二进制在 stdin 开管道时会 EBUSY（runChild 默认 ignore）。
    const res = await runChild(exe, ['-e', script], {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      timeout: 20000,
      maxBuffer: 1048576,
    });
    if (res.error) return { error: res.error.message };
    if (res.code !== 0) {
      return { error: `exit ${res.code}: ${String(res.stderr || '').trim()}` };
    }
    try {
      const secret = JSON.parse(res.stdout).atRestSecretKey;
      if (typeof secret !== 'string' || secret === '') {
        return { error: 'payload carries no atRestSecretKey' };
      }
      return { secret };
    } catch (err) {
      return { error: `unparsable payload: ${String((err && err.message) || err)}` };
    }
  })();
  keyPayloadCache.set(slot, pending);
  const result = await pending;
  if (!result.secret) keyPayloadCache.delete(slot); // 失败不缓存，下次仍可重试
  return result;
}

/**
 * The 32-byte field key, derived from the app's own key payload.
 *
 * 机器上可能并存多个 WorkBuddy build（如国内版 WorkBuddyAI.exe 与国际版
 * WorkBuddy.exe）——它们的 atRestSecretKey 不同，只有"写登录文件的那个"能
 * 解开信封。所以按登录文件里信封的 keyId 逐个候选试，命中即用；一个都不
 * 匹配时退回第一个能取到密钥的，让 openAuthField 给出准确的 keyId 报错。
 */
async function atRestKey(wantKeyId = wantedKeyId) {
  /*
   * `wantKeyId` 必须参与缓存判定。原先只要缓存非空就直接返回，而
   * `fileAccountUid()`（桌面换号检测）打开的是**另一个**登录文件、可能由另一
   * 个 build 加密 —— 拿钉住文件的密钥去解它必然失败，换号检测因此静默失效。
   */
  if (atRestKeyPending) {
    const pendingKey = await atRestKeyPending;
    if (!wantKeyId || atRestKeyId(pendingKey) === wantKeyId) return pendingKey;
  }
  if (atRestKeyCache && (!wantKeyId || atRestKeyId(atRestKeyCache) === wantKeyId)) return atRestKeyCache;
  atRestKeyPending = (async () => {
    let candidates = workBuddyExeCandidates().filter((p) => existsSync(p));
    // 廉价层全 miss 才动 PowerShell 兜底（系统信号：进程 + 注册表）
    if (candidates.length === 0) candidates = (await wbProbeSystemSignals()).filter((p) => existsSync(p));
    if (candidates.length === 0) {
      throw new Error(
        'key fetch failed: WorkBuddy 客户端可执行文件未找到'
        + '（已探测默认安装位置并扫描常见目录）。'
        + '若客户端装在非常规目录，请在 .env 设置 WORKBUDDY_APP_EXECUTABLE 指向客户端可执行文件'
        + '（macOS 在 .app/Contents/MacOS/ 下，文件名以 Info.plist 的 CFBundleExecutable 为准）',
      );
    }
    const failures = [];
    let fallback;

    /**
     * 逐个候选真实试一次。
     *
     * 返回 key 表示成功；返回 undefined 表示这批全失败（调用方决定是否换一批再试）。
     * 抽成函数是因为**可能要跑两轮**：见下方 issue #36 的注释。
     */
    const tryCandidates = async (list) => {
      for (const exe of list) {
        const { secret, error } = await fetchKeyPayloadFrom(exe);
        if (!secret) {
          failures.push(`${exe} -> ${error}`);
          continue;
        }
        // The app hashes the base64 STRING, not its decoded bytes.
        const key = createHash('sha256').update(secret, 'utf8').digest();
        if (!wantKeyId || atRestKeyId(key) === wantKeyId) {
          atRestKeyCache = key;
          atRestUsedExe = exe;
          return key;
        }
        if (!fallback) fallback = { key, exe }; // 可能不是写登录文件的那个 build：先留着
      }
      return undefined;
    };

    const first = await tryCandidates(candidates);
    if (first) return first;

    /*
     * Issue #36：第一轮全失败后**必须**再探一次系统信号。
     *
     * 原先只在 candidates 为空时才探测 —— 但 WorkBuddy 5.12.3 的布局下
     * 外层 `WorkBuddy.exe`（launcher）**是存在的**，所以 candidates 非空、
     * 永远走不到系统信号那一层，最后只剩一句 `unparsable payload`。
     *
     * 而运行中进程的镜像路径恰好就是那个真正的 `versions\<ver>\WorkBuddy-app.exe`，
     * 是唯一不靠猜路径就能命中的信号。这里补上第二轮。
     */
    const extra = (await wbProbeSystemSignals()).filter(
      (p) => existsSync(p) && !candidates.includes(p),
    );
    if (extra.length) {
      candidates = [...candidates, ...extra];
      const second = await tryCandidates(extra);
      if (second) return second;
    }

    if (fallback) {
      atRestKeyCache = fallback.key;
      atRestUsedExe = fallback.exe;
      return fallback.key;
    }
    throw new Error(`key fetch failed from all ${candidates.length} candidate(s): ${failures.join(' | ')}`);
  })();
  try {
    return await atRestKeyPending;
  } finally {
    atRestKeyPending = null;
  }
}

/** Whether a value is the app's encrypted-field wrapper. */
function isEncryptedField(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  return keys.length === 2 && keys[0] === '$wbEncrypted' && keys[1] === 'envelope'
    && value.$wbEncrypted === 1 && typeof value.envelope === 'string';
}

/**
 * 把明文重新封成客户端能解开的字段 —— {@link openAuthField} 的逆运算。
 *
 * 存在理由只有一条：**客户端换号会原地覆盖同名登录文件**（不是登出，不留快照），
 * 于是上一个账号在登录目录里一点痕迹都不剩，面板里那一行直接消失。而插件凭据
 * 里仍握着该账号完整的 access + refresh，完全可以反向补一份合法的登录快照。
 *
 * `keyId` 参与 AAD，所以必须用**目标域名对应的那个 build** 的密钥；错了客户端
 * 读回来是「信封属于另一把钥」，等于把账号写成不可用 —— 调用方写完必须回读校验。
 */
function sealAuthField(plain, key, suite = 1) {
  const keyId = atRestKeyId(key);
  const nonce = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
  cipher.setAAD(atRestFieldAad(keyId, suite));
  const ciphertext = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const envelope = JSON.stringify({
    suite,
    keyId,
    nonce: nonce.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  });
  return { $wbEncrypted: 1, envelope: Buffer.from(envelope, 'utf8').toString('base64') };
}

/** Plaintext of an auth field, transparently opening the 5.6+ envelope. */
async function openAuthField(value, label) {
  if (typeof value === 'string') return value; // pre-5.6 plaintext, or a refreshed value
  if (!isEncryptedField(value)) return '';
  const envelope = JSON.parse(Buffer.from(value.envelope, 'base64').toString('utf8'));
  // 以**这份信封自己的 keyId** 取密钥：机器上并存两个 build 时，跟随文件
  // 可能不是钉住文件那个 build 写的。
  const key = await atRestKey(envelope.keyId);
  const expected = createHash('sha256').update(key).digest('hex').slice(0, 16);
  if (envelope.keyId !== expected) {
    throw new Error(`${label} was sealed under key ${envelope.keyId}, not ${expected};`
      + ' is this the desktop build that wrote the login file?');
  }
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.nonce, 'base64'), { authTagLength: 16 });
  decipher.setAAD(atRestFieldAad(envelope.keyId, envelope.suite));
  decipher.setAuthTag(Buffer.from(envelope.authTag, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(envelope.ciphertext, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/**
 * 取登录文件里展示用的昵称（`account.nickname`，可能是明文也可能是 AtRest 信封）。
 *
 * 失败一律返回空串：昵称只用于展示，不能让它挡住鉴权 / 存档。
 * 独立成函数是因为「读到即存」和「目录扫描」两处都要用 —— 之前「读到即存」
 * 没带昵称，先落盘的 meta 就成了空名字；而钉在旧目录时扫描又看不到新目录，
 * 于是空名字一直补不回来（WorkBuddy 5.13 迁移后的新账号就是这样）。
 */
async function loginNicknameOf(raw) {
  try {
    const value = raw?.account?.nickname;
    if (typeof value === 'string') return value.trim();
    if (value) return String((await openAuthField(value, 'nickname')) || '').trim();
  } catch { /* 昵称只用于展示，解不开就不显示 */ }
  return '';
}

/**
 * 按登录域名选择上游网关。
 *
 * 国际版与国内版是**不同的网关**，用错会直接 401：
 *   workbuddy.ai / workbuddy.cc  →  https://www.workbuddy.ai
 *   codebuddy.ai                 →  https://www.codebuddy.ai
 *   国内版（默认）                →  https://www.workbuddy.cn（对齐 WorkBuddy 5.13.2 product.json）
 */
function pickUpstream(domain) {
  const d = String(domain || '');
  if (d.includes('workbuddy.ai') || d.includes('workbuddy.cc')) return 'https://www.workbuddy.ai';
  if (d.includes('codebuddy.ai')) return 'https://www.codebuddy.ai';
  return CN_PRIMARY_ENDPOINT;
}

// ── Auth: read the local desktop session ─────────────────────────────────
/**
 * 登录文件解析缓存：`{ mtimeMs, size, auth }`。
 *
 * 每个模型请求（以及控制台每 8 秒一次的 /health）都要读一次登录文件，再做
 * AES-256-GCM 解密与 JWT 解码 —— 单次只有几毫秒，但它在**请求关键路径**上，
 * 而且内容几乎从不变。用 stat 指纹判新旧：桌面端刷新令牌 / 换账号会原子替换
 * 文件，mtime 与（通常）size 都会变，下次调用自然重读。
 *
 * 读失败（文件被换走、权限问题）不缓存，保持原先"每次都能自愈"的行为。
 */
let authFileCache = null;

/** 读取某个登录文件里的账号 uid（只解密 accessToken，不缓存全量 auth）。 */
async function fileAccountState(path) {
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const field = raw?.auth?.accessToken;
  if (!field) return { uid: '', expiresAt: 0 };
  const token = await openAuthField(field, 'accessToken');
  const claims = decodeJwt(token);
  // 过期时间与 readStoredAuth() 同口径：文件里的 expiresAt 优先，缺了退回 JWT exp。
  const expiresAt = Number(raw?.auth?.expiresAt) || (claims.exp ? Number(claims.exp) * 1000 : 0);
  return { uid: claims.sub || '', expiresAt };
}

async function fileAccountUid(path) {
  return (await fileAccountState(path)).uid;
}

const normAuthPathForCompare = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
const sameAuthPath = (a, b) => normAuthPathForCompare(a) === normAuthPathForCompare(b);
function isUnderAuthDir(file, dir) {
  const f = normAuthPathForCompare(file);
  const d = normAuthPathForCompare(dir);
  return Boolean(d) && (f === d || f.startsWith(d + '/'));
}
const isLegacyAuthPath = (p) => LEGACY_AUTH_DIRS.some((d) => isUnderAuthDir(p, d));
const isActiveAuthName = (p) => ACTIVE_AUTH_NAMES.includes(basename(String(p || '')).toLowerCase());
/**
 * 是否处于“启动兜底态”（未命中共享目录里真正存在的活动登录文件）：
 *   1. 落到旧目录 CodeBuddyExtension 的副本（issue #44 原场景）；
 *   2. 落到共享/旧目录里的历史快照（`workbuddy-desktop.<ts>.info`，非活动文件名）；
 *   3. 启动时没有任何 `.info`，指向一个尚不存在的默认路径（如用户稍后登录国际版 `workbuddy-desktop-ai.info`）。
 * 只要已经指向共享目录里真实存在的活动文件，就返回 false，绝不在两个活动客户端间来回追 mtime。
 */
function isUpgradeableFallbackAuthPath(p) {
  if (!p) return true;
  if (isLegacyAuthPath(p)) return true;
  if (!isActiveAuthName(p)) return true;
  return !existsSync(p);
}

/**
 * issue #44（含共享目录历史快照 / 空启动兜底场景）：
 * 启动时共享目录没有活动文件 → 选到了旧目录副本、历史快照或尚不存在的默认路径；
 * 桌面端重新登录后共享目录出现活动文件时自动切回，不再锁死。
 * 只做「兜底态 → 共享目录活动文件」向上切换；不反向切、不在两个活动文件间追 mtime、不动显式 WORKBUDDY_AUTH_FILE。
 */
function upgradeLegacyAuthSelection() {
  const needPinned = !AUTH_PINNED_EXPLICIT && isUpgradeableFallbackAuthPath(AUTH_PINNED_PATH);
  const needFollow = AUTH_FILE_FOLLOW_IS_AUTO && isUpgradeableFallbackAuthPath(AUTH_FILE_FOLLOW);
  if (!needPinned && !needFollow) return;
  const shared = pickActiveAuthFile(SHARED_AUTH_DIRS);
  if (!shared) return;
  if (needPinned && !sameAuthPath(shared, AUTH_PINNED_PATH)) {
    const wasLegacy = isLegacyAuthPath(AUTH_PINNED_PATH);
    AUTH_PINNED_PATH = shared;
    AUTH_PATH = shared;
    AUTH_AUTO_RESTORED_PATH = '';
    memoryAuth = null;
    authFileCache = null;
    authFollowProbe.path = '';
    authPinnedProbe.mtimeMs = -1;
    invalidateCatalogCache();
    log(
      wasLegacy
        ? 'shared auth file appeared; switched from legacy auth path'
        : 'shared auth file appeared; switched from fallback auth path',
      shared,
    );
    if (needFollow) AUTH_FILE_FOLLOW = shared;
    return;
  }
  if (needFollow && !sameAuthPath(shared, AUTH_FILE_FOLLOW)) {
    const previousFollow = AUTH_FILE_FOLLOW;
    AUTH_FILE_FOLLOW = shared;
    if (sameAuthPath(AUTH_PATH, previousFollow)) {
      AUTH_PATH = shared;
      AUTH_AUTO_RESTORED_PATH = '';
      memoryAuth = null;
      authFileCache = null;
      authFollowProbe.path = '';
      authPinnedProbe.mtimeMs = -1;
      invalidateCatalogCache();
    }
    log('desktop follow file switched to shared auth path', shared);
  }
}

/**
 * 桌面端换号检测：只做 stat + （文件变了才）解密 accessToken。
 *
 * 热路径上每个请求会多一次 stat（微秒级）；文件没变就直接用上次结论。
 * 解密失败（另一个 build 写的信封 / 文件正在替换）时**不切换**，保持原位。
 */
async function syncAuthPathFollow() {
  upgradeLegacyAuthSelection();
  /*
   * 自动恢复覆盖：原钉住文件丢失后桥临时改读自动恢复出的快照（AUTH_AUTO_RESTORED_PATH）。
   * 如果原文件又出现了且重新可读，就释放覆盖回到正常选择逻辑；否则保持读恢复快照。
   */
  if (AUTH_AUTO_RESTORED_PATH) {
    let originalBack = false;
    try {
      const st = statSync(AUTH_PINNED_PATH);
      if (st.size > 0) {
        const probeState = await fileAccountState(AUTH_PINNED_PATH);
        originalBack = Boolean(probeState.uid);
      }
    } catch { /* 原文件仍缺失 */ }
    if (AUTH_AUTO_RESTORED_PATH && !existsSync(AUTH_AUTO_RESTORED_PATH)) {
      // 恢复出的快照也被删了：交给读取失败路径再处理（冷却期内不会重复恢复）
      AUTH_PATH = AUTH_PINNED_PATH;
      AUTH_AUTO_RESTORED_PATH = '';
      memoryAuth = null;
      authFileCache = null;
      invalidateCatalogCache();
      log('auto-restored auth snapshot disappeared; falling back to pinned path');
    } else if (originalBack) {
      AUTH_AUTO_RESTORED_PATH = '';
      if (AUTH_PATH !== (AUTH_FILE_FOLLOW || AUTH_PINNED_PATH)) AUTH_PATH = AUTH_PINNED_PATH;
      memoryAuth = null;
      authFileCache = null;
      invalidateCatalogCache();
      log('pinned auth file is readable again; released auto-restored override');
    }
  }
  const followPath = AUTH_FILE_FOLLOW;
  if (!followPath || followPath === AUTH_PINNED_PATH) return;
  let stat;
  try {
    stat = statSync(followPath);
  } catch {
    authFollowProbe.error = 'missing';
    /*
     * 正在跟随桌面文件时它被删掉（客户端登出/换号中间态）：不能继续拿一个
     * 不存在的路径读令牌。回到用户钉住的快照；若快照也没了，下一次读取会
     * 如实报“登录文件不存在”，而不是把旧 AUTH_PATH 留在内存里。
     */
    if (AUTH_PATH !== authPinnedTarget()) {
      AUTH_PATH = authPinnedTarget();
      memoryAuth = null;
      authFileCache = null;
      invalidateCatalogCache();
      log('desktop auth file disappeared; falling back to pinned file');
    }
    return;
  }
  if (authFollowProbe.path === followPath
    && authFollowProbe.mtimeMs === stat.mtimeMs
    && authFollowProbe.size === stat.size) {
    // 结论已缓存，直接按上次结果执行下方切换
  } else {
    let state = { uid: '', expiresAt: 0 };
    let error = '';
    try { state = await fileAccountState(followPath); }
    catch (e) { error = String(e?.message || e).slice(0, 160); }
    Object.assign(authFollowProbe, {
      path: followPath, mtimeMs: stat.mtimeMs, size: stat.size,
      uid: state.uid || '', expiresAt: Number(state.expiresAt) || 0, error,
    });
    if (error) log('auth follow file is unreadable; keeping the pinned account', error);
  }
  const followUid = authFollowProbe.uid;
  if (!followUid) return;
  // 钉住快照的账号与令牌有效期（供"同账号最新状态覆盖"判断；旧控制台的基线迁移也用它）。
  let pinnedUid = '';
  let pinnedExpiresAt = 0;
  try {
    const st = statSync(AUTH_PINNED_PATH);
    if (authPinnedProbe.mtimeMs !== st.mtimeMs || authPinnedProbe.size !== st.size) {
      const state = await fileAccountState(AUTH_PINNED_PATH);
      authPinnedProbe.uid = state.uid;
      authPinnedProbe.expiresAt = Number(state.expiresAt) || 0;
      authPinnedProbe.mtimeMs = st.mtimeMs;
      authPinnedProbe.size = st.size;
    }
    pinnedUid = authPinnedProbe.uid || '';
    pinnedExpiresAt = Number(authPinnedProbe.expiresAt) || 0;
  } catch { /* 读不出钉住文件：按已过期处理，旧逻辑的"跟随桌面"仍生效 */ }
  let shouldFollow = false;
  if (AUTH_FOLLOW_UID) {
    shouldFollow = followUid !== AUTH_FOLLOW_UID;
  } else {
    shouldFollow = !pinnedUid || followUid !== pinnedUid;
  }
  /*
   * 同一账号（uid 没变）也有"最新状态覆盖"：钉住的快照是静态的，客户端刷新
   * 令牌写的是桌面登录文件。桌面文件带有效令牌、且钉住的快照已过期或令牌更旧
   * 时，继续读快照会把同一账号卡在过期令牌上 —— 跟随桌面文件。
   * 只在两边确实是**同一个账号**时生效：不同账号时 followUid === AUTH_FOLLOW_UID
   * 代表桌面换回了钉住那一刻的桌面账号，应回到钉住快照（用户显式选择，issue #6）。
   */
  if (!shouldFollow && pinnedUid && pinnedUid === followUid) {
    const followExpiresAt = Number(authFollowProbe.expiresAt) || 0;
    if (followExpiresAt > Date.now()
      && (pinnedExpiresAt <= Date.now() || followExpiresAt > pinnedExpiresAt)) {
      shouldFollow = true;
    }
  }
  if (shouldFollow && !AUTH_AUTO_RESTORED_PATH && AUTH_PATH !== followPath) {
    AUTH_PATH = followPath;
    memoryAuth = null;
    authFileCache = null;
    // 目录属于账号：换号后旧目录的模型/倍率/官方标记都不再成立。
    invalidateCatalogCache();
    log(followUid === AUTH_FOLLOW_UID && pinnedUid === followUid
      ? 'pinned snapshot is stale; following newer desktop login'
      : 'desktop switched account; following', followPath);
  } else if (!shouldFollow && !AUTH_AUTO_RESTORED_PATH && AUTH_PATH !== AUTH_PINNED_PATH) {
    AUTH_PATH = AUTH_PINNED_PATH;
    memoryAuth = null;
    authFileCache = null;
    invalidateCatalogCache();
    log('desktop account restored; using pinned auth file', AUTH_PINNED_PATH);
  }
}

/**
 * 桌面端换号时，把来源从 plugin 带回桌面。
 *
 * 真实场景：用户以前用浏览器登录过插件账号（来源因此固定为 plugin），
 * 后来在 WorkBuddy 客户端里换号。旧实现只让 desktop 来源跟随，于是面板
 * 显示旧账号/旧余额，桌面登录文件却是新账号 —— issue #6 的「账号是新的、
 * 积分是旧的」。
 *
 * 规则：**客户端换号是更新的用户意图**，桥跟随桌面；用户若随后在面板里
 * 主动选回「仅插件登录」，记下当前桌面 UID，不再反复抢回来。桌面下一次
 * 换号时再跟随。环境变量锁定来源时永远不抢。
 *
 * 只在 AUTH_FOLLOW_UID（钉住那一刻的桌面账号）与当前桌面账号不同的时候
 * 触发；单纯令牌刷新（UID 不变）不会改变来源。
 */
let adoptedDesktopFollowUid = '';
const authAdoptProbe = { path: '', mtimeMs: -1, size: -1, uid: '', error: '' };
async function probeAuthFileUid(path) {
  if (!path) return '';
  const probe = path === AUTH_FILE_FOLLOW ? authFollowProbe : authAdoptProbe;
  try {
    const st = statSync(path);
    if (probe.path === path
      && probe.mtimeMs === st.mtimeMs
      && probe.size === st.size) {
      return probe.uid;
    }
    const uid = await fileAccountUid(path);
    Object.assign(probe, {
      path, mtimeMs: st.mtimeMs, size: st.size, uid, error: '',
    });
    return uid;
  } catch (e) {
    probe.error = String(e?.message || e).slice(0, 160);
    return '';
  }
}

/** 没有钉住快照时，插件来源也能跟随“客户端自己的默认登录文件”。 */
function pluginFollowPath() {
  const follow = AUTH_FILE_FOLLOW;
  if (follow) return follow;
  const candidate = defaultAuthPath();
  const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
  // 显式 WORKBUDDY_AUTH_FILE 指向别的快照时，不越过用户的显式选择
  return norm(AUTH_PINNED_PATH) === norm(candidate) ? candidate : '';
}

async function probeFollowUidForAdopt() {
  return probeAuthFileUid(pluginFollowPath());
}

/*
 * 显式使用插件凭据（source === 'plugin'）时，不再因为桌面客户端换号/退出而抢回桌面来源：
 * 桌面端退出会吊销服务端会话，插件 OAuth 凭据是独立的长期会话。
 */

async function readStoredAuth() {
  // 先确认"桌面端是否换号"：换号后必须立刻改读桌面登录文件，
  // 否则下面 memoryAuth/authFileCache 会继续供旧账号（issue #6）。
  await syncAuthPathFollow();
  /*
   * 凭证消失自动恢复：当前生效登录文件被删 / 读不出 / 解析坏了（客户端换号写到一半、
   * 文件被误删），而上游存档里还有这个号的原始快照 —— 不用等人点「恢复」，这里直接
   * 自动放回一份新快照并改读它。只有文件确实缺失/不可读时才动作；正常可读路径零开销。
   */
  let readPath = AUTH_PATH;
  if (!existsSync(readPath)) {
    const recovered = await autoRestoreMissingCredentials('auth-missing');
    if (recovered) readPath = AUTH_PATH;
  } else {
    try {
      const probeSt = statSync(readPath);
      if (probeSt.size === 0) {
        const recovered = await autoRestoreMissingCredentials('auth-empty');
        if (recovered) readPath = AUTH_PATH;
      }
    } catch { /* stat 失败留给下方正常读取路径报错 */ }
  }
  /** 重读前的身份：同一个文件内容被换号时，也要让账号相关的目录缓存失效。 */
  const previousAuth = memoryAuth || authFileCache?.auth || null;
  /*
   * 刷新出的内存令牌可以比文件新，但**不能越过文件里的账号切换**：
   * 桌面端换号会原子替换 auth 文件，此时必须立刻丢掉旧 memoryAuth，
   * 否则桥会继续用旧账号令牌（旧钱包）直到过期，甚至在全量 401 后才自愈。
   */
  if (memoryAuth) {
    let fileChanged = false;
    try {
      const st = statSync(readPath);
      fileChanged = memoryAuth.authFileMtimeMs !== st.mtimeMs || memoryAuth.authFileSize !== st.size;
    } catch {
      fileChanged = true;
    }
    if (fileChanged) {
      memoryAuth = null;
      authFileCache = null;
    } else {
      /*
       * 文件没变：memoryAuth 就是这份登录文件当前最新的凭据（刷新成功后换上的
       * access + 上游轮换后的 refresh token）。**即使临近/超过过期也返回它** ——
       * 调用方（callUpstream 等）会拿这份最新 refresh token 去续期；旧实现临期时
       * 落回 authFileCache（刷新前的旧 auth / 旧 refresh token），上游轮换过
       * refresh token 的话下一次刷新必 401 → 账号被误记为 credential-rejected。
       */
      return memoryAuth;
    }
  }
  const stat = statSync(readPath);
  if (authFileCache && authFileCache.mtimeMs === stat.mtimeMs && authFileCache.size === stat.size) {
    return authFileCache.auth;
  }
  let raw;
  let rawText = '';
  try {
    rawText = readFileSync(readPath, 'utf8');
    raw = JSON.parse(rawText);
  } catch (e) {
    // 文件内容坏了（写到一半 / 被截断 / 被别的程序覆盖成非 JSON）→ 尝试自动恢复再重读。
    const recovered = await autoRestoreMissingCredentials('auth-unreadable', { forceSwitch: true });
    if (recovered.length && AUTH_PATH !== readPath) return readStoredAuth();
    throw e;
  }
  const auth = raw.auth || {};
  if (!auth.accessToken) {
    // 文件在但内容不完整（写到一半 / 被别的程序清空）→ 同样走一次自动恢复，再重读。
    const recovered = await autoRestoreMissingCredentials('auth-incomplete', { forceSwitch: true });
    if (recovered && AUTH_PATH !== readPath) {
      readPath = AUTH_PATH;
      return readStoredAuth();
    }
    throw new Error('login file has no accessToken; sign in to the WorkBuddy desktop app first');
  }
  // 密钥选择以本文件为基准：机器上多客户端并存时，优先用"写这份登录文件的
  // build"。文件被另一个 build 重写过 → 已缓存的密钥失效，重新挑。
  wantedKeyId = fieldKeyIdOf(auth.accessToken) || fieldKeyIdOf(auth.refreshToken) || '';
  if (wantedKeyId && atRestKeyCache && atRestKeyId(atRestKeyCache) !== wantedKeyId) {
    atRestKeyCache = undefined;
  }
  const access = await openAuthField(auth.accessToken, 'accessToken');
  const refresh = await openAuthField(auth.refreshToken, 'refreshToken');
  const claims = decodeJwt(access);
  const domain = auth.domain || claims.iss || '';
  const endpoint = EXPLICIT_ENDPOINT || pickUpstream(domain);
  /* 昵称/uin/区域随 auth 一起返回：隔离桥的账号列表、/v1/accounts/names 直接取这里，不读到空昵称 */
  let nickname = '';
  try { nickname = await loginNicknameOf(raw); } catch { /* 昵称缺失不影响鉴权 */ }
  const result = {
    source: 'desktop',
    access,
    refresh,
    expiresAt: Number(auth.expiresAt || claims.exp * 1000 || 0),
    refreshExpiresAt: Number(auth.refreshExpiresAt || 0),
    userId: claims.sub || '',
    enterpriseId: claims.enterprise_id || '',
    tenantId: claims.tenant_id || claims.tenant || '',
    endpoint,
    domain,
    nickname,
    uin: String(raw?.account?.uin || ''),
    region: regionOfDomain(domain),
    // 凭据签发时刻：重新登录/续期后 issuedAt 变新，用来作废旧的「登录已失效」结论。
    issuedAt: Number(auth.lastRefreshTime || 0) || Number(claims.iat || 0) * 1000 || 0,
  };
  /*
   * 读到即存：这份文件刚被读出来（说明此刻还在盘上），立刻把原始字节归档。
   * 客户端换号是原地覆盖同名文件 —— 等下一轮定时 sweep 可能已经晚了。
   */
  try {
    if (loginArchiveAutoEnabled() && result.userId) {
      /* 昵称一起带上：先写一个空昵称的 meta 后，目录扫描若看不到这份文件就再也补不回来。 */
      archiveOneLoginFile({
        path: AUTH_PATH,
        name: basename(AUTH_PATH),
        uid: result.userId,
        uin: String(raw?.account?.uin || ''),
        domain: result.domain,
        nickname,
        expiresAt: result.expiresAt,
        verified: true,
      }, Buffer.from(rawText, 'utf8'));
    }
  } catch { /* 存档失败不影响鉴权 */ }
  /*
   * 同一个登录文件被客户端原地换号时，路径没变、`syncAuthPathFollow` 也可能
   * 因为 followPath === AUTH_PATH 而不走“切换路径”分支。目录属于账号：
   * 身份或区域变了就必须作废，否则模型/倍率/思考档位会继续用上一个账号的。
   */
  if (previousAuth && (
    String(previousAuth.userId || '') !== String(result.userId || '')
    || String(previousAuth.endpoint || '') !== String(result.endpoint || '')
    || String(previousAuth.domain || '') !== String(result.domain || '')
  )) {
    invalidateCatalogCache();
    log('desktop login identity changed; catalog invalidated',
      `${previousAuth.userId || '?'} -> ${result.userId || '?'}`);
    scheduleLoginArchiveSweep('identity-change');
  }
  /*
   * 保险箱优先：同一 uid 的保险箱副本若是**更晚签发**（后台续期成功写入），或桌面文件
   * 里的 access 已过期而保险箱副本仍有效，就用保险箱的令牌顶上。桌面文件只读不改；
   * 这样「桌面端很久没开、令牌过期但保险箱有新的」不会把可用账号判死。
   */
  let effective = result;
  try {
    const vRegion = upstreamRegion(result) === 'intl' ? 'global' : 'cn';
    const vFile = vaultCredentialFile(vRegion, result.userId || '');
    if (result.userId && existsSync(vFile)) {
      const rec = await openCredential(readFileSync(vFile, 'utf8'));
      if (rec && String(rec.uid) === String(result.userId) && rec.access) {
        const vIssued = Number(rec.issuedAt) || 0;
        const fExp = Number(result.expiresAt) || 0;
        const vExp = Number(rec.expiresAt) || 0;
        const fileExpired = fExp > 0 && fExp <= Date.now();
        const vaultValid = !(vExp > 0 && vExp <= Date.now());
        if (vIssued > (Number(result.issuedAt) || 0) || (fileExpired && vaultValid)) {
          effective = {
            ...result,
            access: rec.access,
            refresh: rec.refresh || result.refresh,
            expiresAt: vExp || fExp,
            refreshExpiresAt: Number(rec.refreshExpiresAt) || Number(result.refreshExpiresAt) || 0,
            issuedAt: vIssued || Number(result.issuedAt) || 0,
            vaulted: true,
          };
        }
      }
    }
  } catch { /* 保险箱读不到/损坏：沿用桌面文件 */ }
  /*
   * 桌面文件里的令牌可能**已经过期**（桌面端几小时没开、没自己续期），
   * 而桥在某次续期时拿到过一份有效的新令牌 —— 只是它当初只留在内存里。
   * 重启后内存清空，这里就用缓存的续期结果顶上，避免"重启就要重登"。
   *
   * 只在**文件里的确实过期**时才用缓存：桌面端自己续期过说明它才是权威。
   * ⚠️ 必须先把优选结果算出来，再写 authFileCache —— 旧实现缓存的是优选前的
   * `effective`，第二次 readStoredAuth 命中缓存就退回过期文件令牌（桌面刷新缓存
   * 只对第一次读取生效）。
   */
  /** @type {any} */
  const finalAuth = await preferFreshDesktopAuth(effective);
  authFileCache = { mtimeMs: stat.mtimeMs, size: stat.size, auth: finalAuth };
  /*
   * 「重新登录后红标不消」修复：读到一份**比失败结论更新签发**的桌面凭据
   * （用户重新登录 / 客户端续期），旧的 credential-rejected 结论立即作废。
   * 只认更晚签发的凭据；同账号旧快照（签发时间早于失败时刻）不会误清新结论。
   */
  try {
    const hRegion = upstreamRegion(finalAuth) === 'intl' ? 'global' : 'cn';
    const hKey = accountHealthKey(hRegion, finalAuth.userId || '');
    if (shouldClearHealthForNewCredential(healthStore.accounts[hKey], finalAuth.issuedAt)) {
      // 同时清掉 healthStore、credentialInvalidStats 与进程内 credentialRevokedIdentities，
      // 避免重新登录同账号后遇到瞬时网关 HTML 401 被旧吊销集合误杀成新吊销。
      clearAccountHealthOnNewCredential(hRegion, finalAuth.userId || '');
      log('account health cleared: newer credential', hRegion, String(finalAuth.userId || '').slice(0, 8), finalAuth.vaulted ? 'vault' : 'desktop');
    }
  } catch { /* 健康清理失败不影响鉴权 */ }
  return finalAuth;
}

function decodeJwt(token) {
  try { return JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8')); }
  catch { return {}; }
}

// ── Plugin-owned credentials: DPAPI / file key + AES-256-GCM store ───────
/*
 * 第二条凭据来源：不读桌面端登录文件，由本桥自己走 OAuth 设备码登录。
 * 令牌是**我们自己的**，所以必须落盘（否则桥一重启就要重登），也就必须加密：
 *
 *   store.key   32 字节随机密钥。Windows 默认由 DPAPI（CurrentUser）保护；
 *               file 模式（非 Windows 默认）直接存 0600 权限的密钥文件。
 *   <sha256(uid)>.cred  AES-256-GCM 信封（AAD 绑定 uid）
 *   active.json 当前 active 的账号（非机密）
 *
 * file 模式优先读 `WORKBUDDY_CREDENTIAL_KEY`（不落盘，Docker/NAS 推荐）：
 * 64 位 hex / base64(32B) 按原始密钥用，其余按口令经 scrypt 派生。
 * 没设环境变量时生成 store.key —— 它与密文同目录，能防"单独拷走 .cred"，
 * 但防不住整个目录被拷走；容器部署请把凭据目录挂到持久卷并设置环境变量密钥。
 *
 * 密钥不可用时**绝不静默写明文**：退回进程内内存，诊断里如实说明。
 * 注意：这防的是"文件被拷走"，不防同用户的恶意进程（它也能读密钥 / 内存）。
 */
const CREDENTIAL_SOURCE_ENV = (() => {
  const raw = String(process.env.WORKBUDDY_CREDENTIAL_SOURCE || '').trim().toLowerCase();
  return ['auto', 'desktop', 'plugin', 'api-key'].includes(raw) ? raw : '';
})();
/**
 * `auto` 是**软默认**，不是锁：它表示"按运行时/持久化选择，默认桌面优先"。
 * 只有显式写 desktop / plugin / api-key 才锁定（UI 的切换会被拒绝）。
 * 这样 `.env` 里留着 `WORKBUDDY_CREDENTIAL_SOURCE=auto` 不会让"插件登录成功"
 * 变成"登录了但永远不生效"。
 */
const CREDENTIAL_SOURCE_PINNED = CREDENTIAL_SOURCE_ENV !== '' && CREDENTIAL_SOURCE_ENV !== 'auto';
/**
 * 鉴权失败时的另一条凭据接管策略：
 *   same-account（默认）—— 只有两边是**同一账号**才自动接管（钱包不变，安全）；
 *   any                  —— 任意账号都接管（会切换账号/钱包，显式 opt-in）；
 *   off                  —— 不接管，按原样报错。
 */
const CREDENTIAL_FAILOVER = (() => {
  const raw = String(process.env.WORKBUDDY_CREDENTIAL_FAILOVER || '').trim().toLowerCase();
  return ['off', 'same-account', 'any'].includes(raw) ? raw : 'same-account';
})();
/** 未用 env 锁定时的运行时选择（登录成功后切到 plugin，面板可切回）。 */
let credentialSourcePreference = null;
function hasExecutableInPath(cmd, extraPaths = []) {
  for (const p of extraPaths) {
    try { if (p && existsSync(p)) return true; } catch { /* ignore */ }
  }
  const pathVal = String(process.env.PATH || '');
  for (const dir of pathVal.split(process.platform === 'win32' ? ';' : ':').filter(Boolean)) {
    try { if (existsSync(join(dir, cmd))) return true; } catch { /* ignore */ }
  }
  return false;
}

const CREDENTIAL_STORE_EXPLICIT = String(process.env.WORKBUDDY_CREDENTIAL_STORE || '').trim().toLowerCase();
let credentialStoreAutoMode = '';
const CREDENTIAL_STORE_MODE = (() => {
  const raw = CREDENTIAL_STORE_EXPLICIT;
  if (raw === 'memory' || raw === 'dpapi' || raw === 'keychain' || raw === 'secret-service' || raw === 'file') return raw;
  if (process.platform === 'win32') return 'dpapi';
  if (process.platform === 'darwin' && existsSync('/usr/bin/security')) return 'keychain';
  if (process.platform === 'linux' && process.env.DBUS_SESSION_BUS_ADDRESS && hasExecutableInPath('secret-tool', ['/usr/bin/secret-tool', '/usr/local/bin/secret-tool'])) {
    return 'secret-service';
  }
  return 'file';
})();
/**
 * 密钥来源：优先环境变量（不落盘），否则按平台选用 DPAPI / macOS Keychain / Linux Secret Service / store.key。
 */
const CREDENTIAL_KEY_ENV = String(process.env.WORKBUDDY_CREDENTIAL_KEY || '').trim();
let credentialKeySource = ''; // env | file | dpapi | keychain | secret-service | ''
const CREDENTIAL_DIR = (() => {
  const raw = String(process.env.WORKBUDDY_CREDENTIAL_DIR || '').trim();
  if (raw) return isAbsolute(raw) ? raw : join(process.cwd(), raw);
  return join(RUNTIME_DATA_DIR, 'credentials');
})();

/*
 * 凭据目录默认跟随 `WORKBUDDY_DATA_DIR`（`<数据目录>/credentials`）之后：
 * 设了自定义数据目录但没单独设凭据目录的老用户，旧凭据还在
 * `~/.workbuddy-bridge/credentials`。首次启动时若新目录还没有任何凭据、旧目录存在，
 * 就把旧的加密凭据文件复制过去（只复制不删除；旧文件留作回滚）。
 * 只在 CREDENTIAL_DIR 就是默认推导路径时才搬；显式指到别处的目录不动。
 *
 * 两个闸门（否则会误伤）：
 *   1. 数据目录必须已有桥自己的运行痕迹（state / 账本 / 日志…）：全新目录（测试用的
 *      临时目录、刚建的空数据目录）不该把本机 `~/.workbuddy-bridge/credentials`
 *      里的真实凭据复制进去；
 *   2. 显式 `WORKBUDDY_AUTH_FILE` 钉住了桌面登录文件时不搬 `source.json`：
 *      旧目录里的来源偏好（可能是 plugin）会盖过调用方显式指定的登录文件。
 */
(function migrateLegacyCredentialDir() {
  try {
    if (CREDENTIAL_DIR !== join(RUNTIME_DATA_DIR, 'credentials')) return;
    const legacy = join(homedir(), '.workbuddy-bridge', 'credentials');
    if (legacy === CREDENTIAL_DIR || !existsSync(legacy)) return;
    const dataLooksUsed = ['state.json', 'usage.jsonl', 'account-health.json', 'quota-history.jsonl', 'bridge.log', 'models-default.json']
      .some((f) => existsSync(join(RUNTIME_DATA_DIR, f)));
    if (!dataLooksUsed) return;
    const hasStored = (dir) => {
      try {
        return readdirSync(dir).some((f) => f.endsWith('.cred') || f === 'store.key' || f === 'active.json' || f === 'source.json');
      } catch { return false; }
    };
    if (hasStored(CREDENTIAL_DIR)) return;
    const explicitAuthFile = String(process.env.WORKBUDDY_AUTH_FILE || '').trim();
    mkdirSync(CREDENTIAL_DIR, { recursive: true, mode: 0o700 });
    for (const f of readdirSync(legacy)) {
      if (!/\.(cred|json|key)$/.test(f)) continue;
      if (f === 'source.json' && explicitAuthFile) continue;
      const src = join(legacy, f);
      const dst = join(CREDENTIAL_DIR, f);
      try {
        if (existsSync(dst) || !statSync(src).isFile()) continue;
        copyFileSync(src, dst);
        chmodSync(dst, 0o600);
      } catch { /* 单个文件复制失败不影响其余 */ }
    }
  } catch { /* 迁移失败不影响启动 */ }
})();

/** DPAPI 失败后的进程内回退原因（空串 = 未回退）。 */
let credentialStoreFallback = '';
/**
 * 回退发生在什么时刻（0 = 从未回退）。
 *
 * 用户痛点（issue #16）：「每次更新插件或重启服务都需要重新登录」。
 * 根因是 `credentialStoreFallback` 一旦被设上，**整个进程永久**切到 memory
 * 模式：磁盘上已有的凭据读不到、新登录只写内存 —— 重启必然要重登。
 * 而触发它的事件（DPAPI 密钥服务暂时不可用、目录被占用…）通常是**瞬时**的。
 *
 * 记下时刻，配合下面的 `CREDENTIAL_FALLBACK_RETRY_MS` 做"降级可自愈"：
 * 到点后重新尝试磁盘路径，成功就清掉回退标记。
 */
let credentialStoreFallbackAt = 0;
/**
 * 降级后多久重试一次磁盘存储。
 *
 * 60 秒：既不会在瞬时故障里反复砸磁盘，也不会让用户真的去重启才能恢复。
 * 0 = 禁用自愈（退化成旧行为），给排障留出口。
 */
const CREDENTIAL_FALLBACK_RETRY_MS = numEnv('WORKBUDDY_CREDENTIAL_FALLBACK_RETRY_MS', 60_000, { min: 0 });
/** 进程内凭据（memory 模式 / DPAPI 回退时使用）。 */
const memoryCredentials = new Map();
let memoryActiveUid = '';
/** store.key 与 active 凭据的进程内缓存。 */
let credentialKey = null;
let credentialKeyPrint = '';
let credentialKeyPending = null; // 并发首次建钥合并：否则两个请求可能各写一把，先写的凭据再也解不开
let pluginAuthCache = { file: '', uid: '', mtimeMs: -1, size: -1, auth: null };
let credentialFilesCache = { dir: '', fp: '', keyPrint: '', list: null };
let poolCredsCache = { at: 0, map: null };
function invalidatePoolCredsCache() {
  poolCredsCache = { at: 0, map: null };
}
function invalidatePluginAuthCache() {
  pluginAuthCache = { file: '', uid: '', mtimeMs: -1, size: -1, auth: null };
  credentialFilesCache = { dir: '', fp: '', keyPrint: '', list: null };
  invalidatePoolCredsCache();
}
let credentialLockTail = Promise.resolve();

const credentialStoreMode = () => (credentialStoreFallback ? 'memory' : (credentialStoreAutoMode || CREDENTIAL_STORE_MODE));
/**
 * 降级是否**已到期**、该重新试一次磁盘了。
 *
 * 只读判断（不产生副作用）——副作用留给 {@link tryRecoverCredentialStore}，
 * 因为这里可能被 `/health` 之类的高频路径调到。
 */
function credentialFallbackExpired(now = Date.now()) {
  if (!credentialStoreFallback) return false;
  if (CREDENTIAL_FALLBACK_RETRY_MS <= 0) return false;
  return now - credentialStoreFallbackAt >= CREDENTIAL_FALLBACK_RETRY_MS;
}

/**
 * 尝试从"仅内存"回退里恢复。
 *
 * 用户不需要重启就能恢复持久化：到点后用一次**真实的磁盘探测**（建目录 +
 * 写删一个探针文件）确认存储可用，可用就清掉回退标记。
 *
 * 为什么不直接"下次保存时顺便试"：那要等到用户**再次登录**才恢复 ——
 * 而用户此刻已经在受"重启就重登"的苦，不能把恢复推迟到下一次同样的事故。
 *
 * 探针而不是直接写凭据：写凭据有副作用（可能覆盖），而这里只想回答
 * "磁盘这条路现在通不通"。
 *
 * @returns {Promise<boolean>} 是否已恢复
 */
async function tryRecoverCredentialStore() {
  if (!credentialFallbackExpired()) return false;
  if (CREDENTIAL_STORE_MODE === 'memory') {
    // 用户显式选了 memory：那不是"降级"，没有可恢复的东西
    return false;
  }
  const probe = join(CREDENTIAL_DIR, `.probe-${randomUUID().slice(0, 8)}`);
  try {
    ensureCredentialDir();
    writeFileSync(probe, 'ok', { mode: 0o600 });
    unlinkSync(probe);
  } catch (e) {
    // 还是不通：把时间戳往后推，避免每条请求都重试
    credentialStoreFallbackAt = Date.now();
    try { unlinkSync(probe); } catch { /* 探针没写成功，删不掉也无所谓 */ }
    log('credential store still unavailable', shortError(e?.message || e, 160));
    return false;
  }
  credentialStoreFallback = '';
  credentialStoreFallbackAt = 0;
  log('credential store recovered; persistent storage is usable again');
  /*
   * 内存里那份凭据要落盘：它可能是**降级期间**登录的，只存在于内存。
   * 不落盘的话，"恢复了"对用户仍然是空的 —— 重启还是丢。
   * 失败不影响恢复结论（磁盘探针已经通过，这里只是补写）。
   */
  for (const record of memoryCredentials.values()) {
    try {
      ensureCredentialDir();
      writeFileAtomic(credentialFileFor(record.uid), await sealCredential(record), 0o600);
    } catch (e) {
      log('failed to persist an in-memory credential after recovery', shortError(e?.message || e, 160));
    }
  }
  if (memoryActiveUid) {
    try { writeActiveUid(memoryActiveUid); } catch { /* 同上：不影响恢复结论 */ }
  }
  memoryCredentials.clear();
  memoryActiveUid = '';
  invalidatePluginAuthCache();
  return true;
}
const credentialFileFor = (uid) => join(CREDENTIAL_DIR, `${createHash('sha256').update(String(uid), 'utf8').digest('hex').slice(0, 24)}.cred`);

/** 凭据目录里有没有凭据**文件**（只 stat 名称，不解密）。 */
function hasPluginCredentialFiles() {
  if (credentialStoreMode() === 'memory') return memoryCredentials.size > 0;
  try { return readdirSync(CREDENTIAL_DIR).some((f) => f.endsWith('.cred')); }
  catch { return false; }
}
const credentialActiveFile = () => join(CREDENTIAL_DIR, 'active.json');
const credentialSourceFile = () => join(CREDENTIAL_DIR, 'source.json');
const VALID_SOURCES = new Set(['auto', 'desktop', 'plugin', 'api-key']);

/** env 优先；否则用运行时/持久化的选择；都没有 = auto。 */
async function effectiveSource() {
  if (CREDENTIAL_SOURCE_PINNED) return CREDENTIAL_SOURCE_ENV;
  if (credentialSourcePreference !== null) return credentialSourcePreference || 'auto';
  let stored = '';
  try {
    const parsed = JSON.parse(readFileSync(credentialSourceFile(), 'utf8'));
    if (VALID_SOURCES.has(parsed?.source)) stored = parsed.source;
  } catch { /* 没有就是 auto */ }
  /*
   * 上次选了 plugin，但凭据已经不存在（memory 模式重启 / 被手动删掉）：
   * 继续按 plugin 只会让每个请求都报"没有插件凭据"。回到 auto，桌面端可用时照常服务；
   * 诊断里仍能看到 source.json 的内容，不会假装没发生过。
   *
   * 判据必须是「**没有凭据文件**」，不能是「这次没读出可用的凭据」：DPAPI /
   * 磁盘抖动会让 `.cred` 暂时解不开，那种情况下降级 = 悄悄改用桌面账号的钱包，
   * 与用户显式选择的 plugin 相悖。读不出时宁可如实报错，让用户决定是否切回。
   */
  if (stored === 'plugin' && !hasPluginCredentialFiles()) {
    log('stored source=plugin but no plugin credential; falling back to auto');
    stored = '';
  }
  credentialSourcePreference = stored;
  return stored || 'auto';
}

async function setSourcePreference(source) {
  const value = String(source || '').trim().toLowerCase();
  if (!VALID_SOURCES.has(value)) throw new Error(`source must be one of ${[...VALID_SOURCES].join(', ')}`);
  if (CREDENTIAL_SOURCE_PINNED) throw new Error(`credential source is pinned by WORKBUDDY_CREDENTIAL_SOURCE=${CREDENTIAL_SOURCE_ENV}`);
  if (value === 'plugin' && (await readAllPluginCredentials()).length === 0) {
    throw new Error(pluginCredentialError
      ? `plugin credentials are unreadable: ${pluginCredentialError}`
      : 'no plugin credential yet; sign in first');
  }
  credentialSourcePreference = value;
  /*
   * 用户在面板里主动选「仅插件登录」：记住**当前桌面账号**作为换号基线，
   * 避免下一次请求又被自动抢回桌面；桌面下一次换号仍会跟随。
   */
  let desktopUid = '';
  if (value === 'plugin') {
    adoptedDesktopFollowUid = await probeFollowUidForAdopt();
    desktopUid = adoptedDesktopFollowUid || '';
  }
  // 来源变了 → 账号/区域可能也变了，模型目录必须重取（后台，不阻塞本请求）。
  invalidateCatalogCache();
  if (credentialStoreMode() === 'memory') return;
  try {
    await withCredentialLock(async () => {
      ensureCredentialDir();
      writeFileAtomic(credentialSourceFile(), JSON.stringify({
        source: value,
        updatedAt: new Date().toISOString(),
        ...(desktopUid ? { desktopUid } : {}),
      }, null, 2), 0o600);
    });
  } catch (e) {
    // 持久化失败不影响本次进程内的选择（下次启动回到 auto）
    log('credential source preference not persisted', shortError(e?.message || e, 160));
  }
}
const credentialKeyFile = () => join(CREDENTIAL_DIR, 'store.key');
const credentialLockFile = () => join(CREDENTIAL_DIR, '.lock');
const credentialAad = (uid) => Buffer.from(`workbuddy-credential\0${uid}\0v1`, 'utf8');

function ensureCredentialDir() {
  mkdirSync(CREDENTIAL_DIR, { recursive: true, mode: 0o700 });
  try { chmodSync(CREDENTIAL_DIR, 0o700); } catch { /* Windows 上大多无效，尽力而为 */ }
}

function writeFileAtomic(file, text, mode = 0o600) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, text, { mode });
  try { chmodSync(tmp, mode); } catch { /* 同上 */ }
  renameSync(tmp, file);
}

/** DPAPI 调用的 PowerShell 脚本：密钥走 stdin，绝不进命令行（进程列表可见）。 */
async function dpapiCall(verb, inputBase64) {
  if (process.platform !== 'win32') throw new Error('DPAPI is only available on Windows');
  const script = 'Add-Type -AssemblyName System.Security; '
    + '$in=[Console]::In.ReadToEnd().Trim(); $b=[Convert]::FromBase64String($in); '
    + `$p=[Security.Cryptography.ProtectedData]::${verb}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); `
    + '[Console]::Out.Write([Convert]::ToBase64String($p))';
  const res = await runChild(wbPowershellPath(), ['-NoProfile', '-NonInteractive', '-Command', script], {
    input: inputBase64,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 20000,
    maxBuffer: 1024 * 1024,
  });
  if (res.error) throw new Error(`DPAPI ${verb} failed: ${res.error.message}`);
  if (res.code !== 0) {
    throw new Error(`DPAPI ${verb} failed: exit ${res.code} ${String(res.stderr || '').trim().slice(0, 200)}`);
  }
  const out = String(res.stdout || '').trim();
  if (!out) throw new Error(`DPAPI ${verb} returned empty output`);
  return out;
}

const dpapiProtect = (buffer) => dpapiCall('Protect', buffer.toString('base64'));
const dpapiUnprotect = async (base64) => Buffer.from(await dpapiCall('Unprotect', base64), 'base64');

/** 解析 file 模式密钥：hex / base64(32B) 原样用，其余按口令经 scrypt 派生。 */
function parseCredentialKey(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  if (/^[0-9a-f]{64}$/i.test(text)) return Buffer.from(text, 'hex');
  try {
    const decoded = Buffer.from(text, 'base64');
    if (decoded.length === 32) return decoded;
  } catch { /* 不是 base64：按口令处理 */ }
  return scryptSync(text, 'workbuddy-credential-store-v1', 32);
}

/**
 * 凭据目录里有没有已加密的凭据（用来判断「密钥丢了」是不是致命）。
 * 只看文件名，不解密；读不到目录按"没有"处理（首次运行）。
 */
function hasEncryptedCredentials() {
  try { return readdirSync(CREDENTIAL_DIR).some((f) => f.endsWith('.cred')); }
  catch { return false; }
}

/**
 * 排它地写密钥文件（`wx`）。多个进程同时首次启动时只有一个能创建成功，
 * 输家回读赢家写下的值 —— 否则两个进程各生成一把密钥，先写入的凭据
 * 从此再也解不开（`writeFileAtomic` 是覆盖写，挡不住这种竞争）。
 */
function writeCredentialKeyExclusive(file, content) {
  try {
    writeFileSync(file, content, { mode: 0o600, flag: 'wx' });
    return { created: true };
  } catch (error) {
    if (error?.code === 'EEXIST') return { created: false };
    throw error;
  }
}

/** 取/建字段密钥；失败**不静默明文**，由调用方回退到 memory。 */
async function loadOrCreateCredentialKey() {
  /*
   * 环境变量密钥是常量来源，可以安全短路。**其余来源不能**：早先这里对所有
   * 来源都 `if (credentialKey) return credentialKey`，于是下面的 stat 比对
   * 永远走不到 —— store.key 轮换后桥会一直用旧密钥，新写入的凭据下次启动
   * 就解不开了。
   */
  if (credentialKey && credentialKeySource === 'env') return credentialKey;
  if (credentialKeyPending) return credentialKeyPending;
  credentialKeyPending = (async () => {
    ensureCredentialDir();
    const file = credentialKeyFile();
    const keyringTag = () => createHash('sha256').update(CREDENTIAL_DIR).digest('hex').slice(0, 16);
    const readKeychainSecret = async () => {
      const r = await runChild('/usr/bin/security', ['find-generic-password', '-a', keyringTag(), '-s', 'workbuddy-bridge-store-key', '-w'], { timeout: 10000 });
      if (r.error || r.code !== 0) return null;
      const k = parseCredentialKey(r.stdout);
      return k && k.length === 32 ? k : null;
    };
    const writeKeychainSecret = async (hexKey) => {
      // 通过 -i 从 stdin 送指令，密钥不会出现在 ps / 命令行参数里
      const cmd = `add-generic-password -U -a "${keyringTag()}" -s "workbuddy-bridge-store-key" -w "${hexKey}"\n`;
      const r = await runChild('/usr/bin/security', ['-i'], { input: cmd, stdio: ['pipe', 'pipe', 'pipe'], timeout: 10000 });
      if (r.error || r.code !== 0) throw new Error(`macOS Keychain write failed: ${r.error?.message || r.stderr || r.code}`);
    };
    const readSecretService = async () => {
      const r = await runChild('secret-tool', ['lookup', 'service', 'workbuddy-bridge', 'tag', keyringTag()], { timeout: 8000 });
      if (r.error || r.code !== 0) return null;
      const k = parseCredentialKey(r.stdout);
      return k && k.length === 32 ? k : null;
    };
    const writeSecretService = async (hexKey) => {
      const r = await runChild('secret-tool', ['store', '--label=WorkBuddy Bridge Store Key', 'service', 'workbuddy-bridge', 'tag', keyringTag()], {
        input: hexKey, stdio: ['pipe', 'pipe', 'pipe'], timeout: 8000,
      });
      if (r.error || r.code !== 0) throw new Error(`Linux Secret Service write failed: ${r.error?.message || r.stderr || r.code}`);
    };

    if (CREDENTIAL_KEY_ENV) {
      const fromEnv = parseCredentialKey(CREDENTIAL_KEY_ENV);
      if (!fromEnv || fromEnv.length !== 32) throw new Error('WORKBUDDY_CREDENTIAL_KEY is not a valid key');
      credentialKey = fromEnv;
      credentialKeySource = 'env';
      credentialKeyPrint = 'env';
      return credentialKey;
    }

    if (CREDENTIAL_STORE_MODE === 'keychain' || CREDENTIAL_STORE_MODE === 'secret-service') {
      const activeMode = CREDENTIAL_STORE_MODE;
      const reader = activeMode === 'keychain' ? readKeychainSecret : readSecretService;
      const writer = activeMode === 'keychain' ? writeKeychainSecret : writeSecretService;
      if (credentialKey && credentialKeySource === activeMode) return credentialKey;
      try {
        const existing = await reader();
        if (existing) {
          credentialKey = existing;
          credentialKeySource = activeMode;
          credentialKeyPrint = `${activeMode}:${keyringTag()}`;
          return existing;
        }
        // 兼容升级：若磁盘已有明文 hex store.key，自动迁移进系统钥匙串并用标记文件替换
        let seedKey = null;
        if (existsSync(file)) {
          try {
            const raw = readFileSync(file, 'utf8').trim();
            if (!raw.startsWith('{')) seedKey = parseCredentialKey(raw);
          } catch { /* ignore */ }
        }
        if (!seedKey && hasEncryptedCredentials()) {
          throw new Error(`${activeMode} key entry is missing while encrypted credentials exist; refusing to orphan them`);
        }
        const key = seedKey && seedKey.length === 32 ? seedKey : randomBytes(32);
        await writer(key.toString('hex'));
        writeFileAtomic(file, `${JSON.stringify({ v: 1, store: activeMode, tag: keyringTag() })}\n`, 0o600);
        credentialKey = key;
        credentialKeySource = activeMode;
        credentialKeyPrint = `${activeMode}:${keyringTag()}`;
        return key;
      } catch (e) {
        if (!CREDENTIAL_STORE_EXPLICIT && !hasEncryptedCredentials()) {
          log(`${activeMode} unavailable (${e?.message || e}); falling back to 0600 store.key`);
          credentialStoreAutoMode = 'file';
        } else {
          throw e;
        }
      }
    }

    /*
     * file 模式：支持环境变量或 0600 的 store.key。
     */
    if (CREDENTIAL_STORE_MODE === 'file' || credentialStoreAutoMode === 'file') {
      if (existsSync(file)) {
        const st = statSync(file);
        const print = `${st.mtimeMs}:${st.size}`;
        if (credentialKey && credentialKeyPrint === print) return credentialKey;
        let blob;
        try { blob = readFileSync(file, 'utf8').trim(); }
        catch (e) { throw new Error(`cannot read credential key: ${e.message}`, { cause: e }); }
        const key = parseCredentialKey(blob);
        if (!key || key.length !== 32) throw new Error('credential key file is malformed');
        credentialKey = key;
        credentialKeySource = 'file';
        credentialKeyPrint = print;
        return key;
      }
      /*
       * store.key 不见了、但目录里还有 `.cred`：**绝不能**静默生成新密钥。
       * 新密钥能正常工作，旧凭据却永远解不开，用户只会看到"登录过期"，
       * 完全不知道根因（下一条就静默覆盖了旧文件）。明确报错，让人把
       * store.key 找回来或显式设置 WORKBUDDY_CREDENTIAL_KEY。
       */
      if (hasEncryptedCredentials()) {
        throw new Error(`credential key file is missing (${file}) while encrypted credentials exist; `
          + 'restore store.key or set WORKBUDDY_CREDENTIAL_KEY (refusing to create a new key that would orphan them)');
      }
      const key = randomBytes(32);
      const created = writeCredentialKeyExclusive(file, key.toString('hex'));
      if (!created.created) {
        // 另一个进程刚建好：用它的，否则两边的凭据互相解不开
        const blob = readFileSync(file, 'utf8').trim();
        const winner = parseCredentialKey(blob);
        if (!winner || winner.length !== 32) throw new Error('credential key file is malformed');
        credentialKey = winner;
        credentialKeySource = 'file';
        const st = statSync(file);
        credentialKeyPrint = `${st.mtimeMs}:${st.size}`;
        return winner;
      }
      credentialKey = key;
      credentialKeySource = 'file';
      const st = statSync(file);
      credentialKeyPrint = `${st.mtimeMs}:${st.size}`;
      return key;
    }
    // dpapi：Windows 默认
    if (existsSync(file)) {
      const st = statSync(file);
      const print = `${st.mtimeMs}:${st.size}`;
      if (credentialKey && credentialKeyPrint === print) return credentialKey;
      let blob;
      try { blob = readFileSync(file, 'utf8').trim(); }
      catch (e) { throw new Error(`cannot read credential key: ${e.message}`, { cause: e }); }
      try { credentialKey = await dpapiUnprotect(blob); }
      catch (e) { throw new Error(`credential key cannot be opened on this machine/user: ${e.message}`, { cause: e }); }
      credentialKeyPrint = print;
      credentialKeySource = 'dpapi';
      return credentialKey;
    }
    if (hasEncryptedCredentials()) {
      throw new Error(`DPAPI key file is missing (${file}) while encrypted credentials exist; refusing to create a new key`);
    }
    const key = randomBytes(32);
    const blob = await dpapiProtect(key);
    /*
     * DPAPI 分支同样要**排他创建**（与 file 模式的 writeCredentialKeyExclusive 对齐）：
     * 两个进程同时首次启动时，各自 randomBytes 后直接覆盖写 —— 后写者胜，
     * 先写者用不同 key 封装的 .cred 对胜者永远解不开（重启后也就丢了）。
     * 用 wx 独占建：建输了就回读赢家的密钥。
     */
    let dpapiCreated = false;
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, blob, { flag: 'wx', mode: 0o600 });
      dpapiCreated = true;
    } catch (e) {
      if (e?.code !== 'EEXIST') throw e;
    }
    if (!dpapiCreated) {
      const st = statSync(file);
      const print = `${st.mtimeMs}:${st.size}`;
      const winnerBlob = readFileSync(file, 'utf8').trim();
      try { credentialKey = await dpapiUnprotect(winnerBlob); }
      catch (e) { throw new Error(`credential key cannot be opened on this machine/user: ${e.message}`, { cause: e }); }
      credentialKeyPrint = print;
      credentialKeySource = 'dpapi';
      return credentialKey;
    }
    credentialKey = key;
    credentialKeySource = 'dpapi';
    const st = statSync(file);
    credentialKeyPrint = `${st.mtimeMs}:${st.size}`;
    return key;
  })();
  try {
    return await credentialKeyPending;
  } finally {
    credentialKeyPending = null;
  }
}

async function sealCredential(cred) {
  const key = await loadOrCreateCredentialKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(credentialAad(cred.uid));
  const data = Buffer.concat([cipher.update(JSON.stringify(cred), 'utf8'), cipher.final()]);
  return JSON.stringify({
    v: 1,
    alg: 'aes-256-gcm',
    uid: cred.uid,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  });
}

async function openCredential(text) {
  const env = JSON.parse(text);
  if (!env || env.v !== 1 || env.alg !== 'aes-256-gcm' || typeof env.uid !== 'string' || !env.uid) {
    throw new Error('unsupported credential envelope');
  }
  const key = await loadOrCreateCredentialKey();
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'), { authTagLength: 16 });
  decipher.setAAD(credentialAad(env.uid));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(env.data, 'base64')),
    decipher.final(),
  ]).toString('utf8');
  const cred = JSON.parse(plain);
  if (String(cred.uid) !== env.uid) throw new Error('credential envelope uid mismatch');
  return cred;
}

/**
 * 进程还活着吗（锁的持有者判断）。signal 0 不发送任何信号，只探测存在性；
 * Windows 上也支持。EPERM = 进程存在但没权限，同样算"活着"。
 */
function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; }
}

/** 跨进程刷新锁：同一凭据目录只允许一个刷新/写入者。 */
async function acquireCredentialLock() {
  ensureCredentialDir();
  const file = credentialLockFile();
  /*
   * 锁内容形如 `<pid>:<random>`。两件事都靠它：
   *   1. 释放时**只删自己的锁** —— 持有超过 15 秒（DPAPI 冷启动最长 20 秒）
   *      时旧实现会被等待者按"过期"清掉并重建；原持有者随后无条件 unlink，
   *      删掉的是**新持有者**的锁，互斥从此失效。
   *   2. 判"崩溃遗留"先看 pid 是否还活着：活着的慢持有者不能被抢；死进程
   *      的锁可以立刻清掉，不必等 15 秒。
   */
  const token = `${process.pid}:${randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + 8000;
  for (;;) {
    try {
      const fd = openSync(file, 'wx');
      try { writeFileSync(fd, token); } finally { closeSync(fd); }
      return () => {
        try {
          if (readFileSync(file, 'utf8').trim() === token) unlinkSync(file);
        } catch { /* 已被清理 / 已被新持有者接管 */ }
      };
    } catch (e) {
      const code = /** @type {{ code?: string }} */ (e).code;
      if (code !== 'EEXIST') throw e;
      let holder = '';
      try { holder = readFileSync(file, 'utf8').trim(); } catch { /* 锁刚被释放 */ }
      const holderPid = Number(String(holder).split(':')[0]);
      let stale = false;
      if (Number.isInteger(holderPid) && holderPid > 0) {
        stale = !processAlive(holderPid);
        /*
         * 硬上限：正常临界区最长 ~20 秒（DPAPI）。一个"活着"的 pid 十分钟还
         * 攥着锁，更可能是 pid 被系统回收后复用给了无关进程 —— 不能让一份
         * 遗留锁永久挡住凭据写入。
         */
        if (!stale) {
          try { stale = Date.now() - statSync(file).mtimeMs > 10 * 60_000; } catch { /* 刚释放 */ }
        }
      } else {
        // 旧格式 / 内容损坏：退回 mtime 判据
        try {
          const st = statSync(file);
          stale = Date.now() - st.mtimeMs > 15000;
        } catch { /* 锁刚被释放 */ }
      }
      if (stale) { try { unlinkSync(file); } catch { /* 别人先清了 */ } continue; }
      if (Date.now() > deadline) {
        const error = /** @type {Error & { code?: string }} */ (new Error('credential store is locked by another process'));
        error.code = 'CREDENTIAL_LOCK_TIMEOUT';
        throw error;
      }
      await sleep(60);
    }
  }
}

async function withCredentialLock(fn) {
  const run = credentialLockTail.then(async () => {
    const release = await acquireCredentialLock();
    try { return await fn(); } finally { release(); }
  });
  credentialLockTail = run.catch(() => {});
  return run;
}

function writeActiveUid(uid) {
  if (credentialStoreMode() === 'memory') { memoryActiveUid = uid; return; }
  ensureCredentialDir();
  writeFileAtomic(credentialActiveFile(), JSON.stringify({ uid, updatedAt: new Date().toISOString() }, null, 2), 0o600);
}

function readActiveUid() {
  if (credentialStoreMode() === 'memory') return memoryActiveUid;
  try {
    const parsed = JSON.parse(readFileSync(credentialActiveFile(), 'utf8'));
    return typeof parsed.uid === 'string' ? parsed.uid : '';
  } catch { return ''; }
}

/**
 * 写入一条插件凭据；返回 `{stored:'dpapi'|'file'|'memory', degraded?:true, reason?}`。
 *
 * `activate:false` 只更新该 uid 的凭据文件、**不改 active.json 指针**：池里别的账号
 * 后台续期时不能顺手把当前生效的插件账号换掉（那是登录/手动切换才有的语义）。
 */
async function savePluginCredential(cred, { activate = true } = {}) {
  const uid = String(cred.uid || '').trim();
  if (!uid) throw new Error('credential has no uid');
  const record = { ...cred, uid, updatedAt: new Date().toISOString() };
  if (credentialStoreMode() === 'memory') {
    memoryCredentials.set(uid, record);
    if (activate) memoryActiveUid = uid;
    invalidatePluginAuthCache();
    return { stored: 'memory' };
  }
  try {
    return await withCredentialLock(async () => {
      ensureCredentialDir();
      writeFileAtomic(credentialFileFor(uid), await sealCredential(record), 0o600);
      if (activate) writeActiveUid(uid);
      invalidatePluginAuthCache();
      return { stored: credentialStoreMode() };
    });
  } catch (e) {
    /*
     * **锁竞争不是"存储不可用"**：把它设成 credentialStoreFallback 会让整个
     * 进程永久切到 memory 模式 —— 磁盘上已有的凭据从此不可见，直到重启。
     * 刷新路径会保留内存里的新令牌、下次再落盘；登录路径应如实失败。
     */
    if (e?.code === 'CREDENTIAL_LOCK_TIMEOUT') throw e;
    credentialStoreFallback = String(e?.message || e);
    memoryCredentials.set(uid, record);
    memoryActiveUid = uid;
    invalidatePluginAuthCache();
    log('credential store unavailable; keeping this login in memory only', credentialStoreFallback);
    return { stored: 'memory', degraded: true, reason: credentialStoreFallback };
  }
}

/** 最近一次读取插件凭据时的错误（诊断/UI 用；不含令牌）。 */
let pluginCredentialError = '';

/** 全部插件凭据（含令牌，**仅供内部使用**）。 */
async function readAllPluginCredentials() {
  const out = [];
  pluginCredentialError = '';
  /*
   * 降级到"仅内存"之后，**磁盘上的旧凭据不该就此消失**。
   *
   * 用户痛点：降级后读到的只有内存里那一份（通常还没有 —— 降级发生在
   * 保存时），于是面板显示"没有账号"，即使磁盘上明明躺着可用的凭据。
   * 先试一次自愈；没恢复也要把磁盘那份**读出来用**（只读不写，安全）。
   */
  await tryRecoverCredentialStore().catch(() => false);
  if (credentialStoreMode() === 'memory') {
    for (const cred of memoryCredentials.values()) out.push(cred);
    /*
     * 内存为空或不全时，磁盘上的凭据仍然属于这个用户 —— 读出来合并
     * （memory 里同 uid 的优先，它是更新的那一份）。
     */
    if (CREDENTIAL_STORE_MODE !== 'memory') {
      const seen = new Set(out.map((c) => String(c.uid)));
      for (const cred of await readCredentialFiles({ tolerant: true })) {
        if (seen.has(String(cred.uid))) continue;
        out.push(cred);
      }
    }
    return out;
  }
  return readCredentialFiles();
}

/**
 * 从磁盘读出全部凭据（解密后的完整记录）。
 *
 * 抽出来是为了让"正常模式"与"降级模式"共用同一段读盘逻辑 —— 降级时也要能
 * 看到磁盘上的旧凭据，否则用户会以为账号丢了（issue #16 的伴随症状）。
 *
 * @param {{ tolerant?: boolean }} [options] `tolerant` 时不把读失败记成全局错误
 */
async function readCredentialFiles({ tolerant = false } = {}) {
  let files;
  try { files = readdirSync(CREDENTIAL_DIR).filter((f) => f.endsWith('.cred')).sort(); }
  catch { return []; }
  if (!files.length) return [];
  const fpParts = [];
  try {
    const keyBuf = readFileSync(credentialKeyFile());
    fpParts.push(`key:${createHash('sha256').update(keyBuf).digest('hex').slice(0, 16)}`);
  } catch {
    fpParts.push('key:none');
  }
  for (const file of files) {
    try {
      const st = statSync(join(CREDENTIAL_DIR, file));
      fpParts.push(`${file}:${st.mtimeMs}:${st.size}`);
    } catch {
      fpParts.push(`${file}:0:0`);
    }
  }
  const fp = fpParts.join('|');
  if (
    credentialFilesCache.list
    && credentialFilesCache.dir === CREDENTIAL_DIR
    && credentialFilesCache.fp === fp
    && credentialFilesCache.keyPrint === credentialKeyPrint
  ) {
    return credentialFilesCache.list.map((c) => ({ ...c }));
  }
  const out = [];
  let hadError = false;
  for (const file of files) {
    const full = join(CREDENTIAL_DIR, file);
    try { out.push(await openCredential(readFileSync(full, 'utf8'))); }
    catch (e) {
      hadError = true;
      if (!tolerant) {
        pluginCredentialError = `${file}: ${e.message}`;
        log('credential file unreadable', shortError(pluginCredentialError, 160));
      }
    }
  }
  if (!hadError) {
    credentialFilesCache = { dir: CREDENTIAL_DIR, fp, keyPrint: credentialKeyPrint, list: out.map((c) => ({ ...c })) };
  }
  return out;
}

/** 对外清单：永不含 access / refresh。 */
function publicCredential(cred) {
  return {
    uid: cred.uid,
    region: cred.region || '',
    nickname: cred.nickname || '',
    // 与生效凭据同口径：老凭据没存企业标识时，从 token claims 补上，
    // 面板的「企业版」标记才不会漏。
    enterpriseId: enterpriseIdOfCredential(cred),
    domain: cred.domain || '',
    expiresAt: cred.expiresAtMs ? new Date(cred.expiresAtMs).toISOString() : '',
    updatedAt: cred.updatedAt || '',
  };
}

async function listPluginCredentials() {
  const active = readActiveUid();
  const all = await readAllPluginCredentials();
  return all
    .map((c) => ({ ...publicCredential(c), active: c.uid === active }))
    .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

// ── 账号存档 / 重建：登录就应该保存 ──────────────────────────────────────
/*
 * ## 这份逻辑存在的唯一理由
 *
 * WorkBuddy 客户端有两条处理登录态的路，后果天差地别：
 *
 *   1. **登出**：把 `workbuddy-desktop.info` 改名成
 *      `workbuddy-desktop.<时间戳>.info` 留在同目录 —— 账号还在，只是不再生效。
 *   2. **换号 / 重新登录**：直接用新账号**原地覆盖**同名文件 ——
 *      上一个账号在这个目录里**一点痕迹都不剩**。
 *
 * 第 2 条是真实事故（2026-11-10）：用户在国内版换号后，原来的 `17****0068`
 * 账号从面板整行消失，只剩它早先用浏览器登录留下的插件凭据。桥自己的日志就是
 * 证据：`desktop login identity changed; catalog invalidated 7c43a818… -> 1df8ca6b…`
 * 而登录目录里当时已没有 7c43a818 的任何 `.info`。
 *
 * 所以这里做两件事：
 *   - **存档**：每读到一份能解开的登录文件，就把**原始字节**复制进
 *     `~/.workbuddy-bridge/account-archive/<uid>/<内容哈希>.info`。存的是客户端
 *     自己写的密文，不新增任何明文令牌落盘；哈希去重，不会把磁盘写爆。
 *   - **重建**：某个账号只剩插件凭据时，用该域名对应 build 的 AtRest 密钥把
 *     access/refresh 反向封成一份合法 `.info` 快照，让它重新出现在账号列表里。
 *
 * ## 红线（与 docs/SECURITY.md 一致）
 *   - **绝不覆盖活动登录文件**：只写 `<base>.<时间戳>.info` 形态的新快照；
 *   - **不写明文**：重建出来的字段一律走 `$wbEncrypted` 信封；
 *   - **不删任何文件**：恢复只是"再放一份回去"，回滚 = 删掉我们放的那份。
 */
const ACCOUNT_ARCHIVE_DIR = (() => {
  const raw = String(process.env.WORKBUDDY_ACCOUNT_ARCHIVE_DIR || '').trim();
  if (raw) return isAbsolute(raw) ? raw : join(process.cwd(), raw);
  return join(RUNTIME_DATA_DIR, 'account-archive');
})();

/**
 * 这个登录目录是不是"临时夹具"，因而不该往真实存档里写东西？
 *
 * ## 为什么必须有这道闸
 *
 * 存档功能上线后实测踩到：项目自带的测试大量用 `mkdtempSync` 造临时登录目录
 * （`fake-auth.info`、`uid-1`、`catalog-a` 这些假账号），但它们**不隔离存档目录** ——
 * 于是跑一次 `npm run test:bridge`，这些假账号就被写进了使用者真实的
 * `~/.workbuddy-bridge/account-archive`。那是把测试垃圾混进"账号备份"里，
 * 而备份是用户会拿来回滚账号的东西：里面出现 `catalog-a` 这种名字，等于让
 * 人在最需要信任它的时候不敢信。
 *
 * 判据只用**登录目录的位置**：系统临时目录下的登录目录一律视为夹具。
 * 显式设置了 `WORKBUDDY_ACCOUNT_ARCHIVE_DIR` 时视为"调用方已经隔离过"，
 * 照常工作（本项目的 `account-archive.test.mjs` 正是这么做的）。
 */
const ARCHIVE_DISABLED_REASON = (() => {
  if (String(process.env.WORKBUDDY_ACCOUNT_ARCHIVE || '').trim() === '0') return 'disabled by WORKBUDDY_ACCOUNT_ARCHIVE=0';
  if (String(process.env.WORKBUDDY_ACCOUNT_ARCHIVE_DIR || '').trim()) return '';
  const tmp = tmpdir();
  const dirs = [(() => { try { return dirname(AUTH_PATH); } catch { return ''; } })(), ...loginScanDirsSafe()];
  for (const dir of dirs) {
    if (!dir) continue;
    const norm = dir.replace(/[\\/]+$/u, '').toLowerCase();
    if (norm.startsWith(tmp.replace(/[\\/]+$/u, '').toLowerCase())) {
      return `login directory is inside the system temp dir (${dir}); set WORKBUDDY_ACCOUNT_ARCHIVE_DIR to archive from fixtures`;
    }
  }
  return '';
})();

/** `loginScanDirs` 在模块加载早期还不能安全调用（AUTH_DIRS 可能尚未就绪）。 */
function loginScanDirsSafe() {
  try { return loginScanDirs(); } catch { return []; }
}

/**
 * 存档目录名 / 文件名只允许这组字符。
 *
 * ## 为什么必须收紧
 *
 * 原先用 `replace(/[^0-9a-zA-Z._-]/gu, '_')` 洗一遍就拼接，**但 `.` 被放行了** ——
 * 于是 `key=".."` 原样通过，`join(存档根, '..')` 直接跳回 `~/.workbuddy-bridge`：
 * `restore` 的 `file` 随之可以读到任意路径（实测能读到 `credentials/store.key`、
 * `state.json`），再被复制进登录目录；`writeArchiveMeta` 还会往上一层写 `meta.json`。
 * 这是本项目里"用户可控字符串 -> join 成路径"的第二次踩坑（第一次是
 * `AUTH_DIRS[0] || '.'` 拼出相对路径），所以这次把判据写成**白名单 + 显式拒绝点号**。
 *
 * @param {unknown} value
 * @returns {string} 安全的单个路径段；不安全时返回空串（调用方必须当成错误）
 */
function safeArchiveSegment(value) {
  const text = String(value ?? '').trim();
  if (!text || text === '.' || text === '..') return '';
  // 只允许字母数字与 _ -，**点号整体不允许**：合法 uid / uin 里没有点，
  // 而点号是所有路径穿越的入口（`..`、`...`、Windows 的 `a.` 尾点归一化）。
  if (!/^[0-9a-zA-Z_-]{1,128}$/u.test(text)) return '';
  return text;
}

const archiveKeyOf = (uid, uin, name) => safeArchiveSegment(uid)
  || safeArchiveSegment(uin)
  || safeArchiveSegment(name)
  || '';

/**
 * 读 JSON 文件并容忍 UTF-8 BOM（Windows 记事本 / 脚本另存常带 BOM，
 * JSON.parse 遇到 BOM 直接抛错）。存档 meta.json 可能被用户/脚本改过，读取侧统一走这里。
 */
function readJsonFileTolerant(file) {
  return JSON.parse(String(readFileSync(file, 'utf8')).replace(/^\uFEFF/u, ''));
}

/**
 * 写存档元数据（合并语义）。
 *
 * **身份字段的空值不许覆盖已有值** —— 这条是实测踩出来的：重建流程先读 meta
 * 拿到这个号的 uin，紧接着 `archiveOneLoginFile()` 又用 `uin: ''`（重建出来的
 * 文件本来就没有 uin）写回去，于是刚读到的 uin 被自己抹掉了，账号列表里
 * 那一行仍然显示 uid 而不是原来的 `330126184144`，用户起过的名字也贴不上。
 *
 * @param {string} key 存档目录名（uid / uin）
 * @param {Record<string, any> & {file?: string}} patch 要合并进去的字段
 */
function writeArchiveMeta(key, patch) {
  const dir = join(ACCOUNT_ARCHIVE_DIR, key);
  const metaPath = join(dir, 'meta.json');
  /** @type {Record<string, any>} */
  let prev = {};
  try { prev = readJsonFileTolerant(metaPath); } catch { /* 首次 */ }
  const { file, replaceFiles, ...rest } = patch;
  const files = new Set(Array.isArray(prev.files) ? prev.files : []);
  // 同一账号只保留一份存档：replaceFiles 时清掉旧的 files 列表，只留本次这份
  if (replaceFiles) files.clear();
  if (file) files.add(file);
  /** @type {Record<string, any>} */
  const next = { ...prev };
  for (const [k, v] of Object.entries(rest)) {
    const isIdentity = k === 'uid' || k === 'uin' || k === 'domain' || k === 'nickname' || k === 'expiresAt';
    // 身份字段：空串/缺省一律视为「这次没读到」，保留旧值
    if (isIdentity && (v === '' || v === null || v === undefined || (k === 'expiresAt' && !(Number(v) > 0)))) continue;
    next[k] = v;
  }
  next.key = key;
  next.files = [...files];
  next.lastSeenAt = patch.lastSeenAt || prev.lastSeenAt || new Date().toISOString();
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(metaPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch { /* 元数据不是关键路径 */ }
}

/** 存档文件对应的源文件 mtime（没有记录时退回存档副本自己的 mtime）。 */
function archiveFileMtimeMs(dir, name) {
  try { return statSync(join(dir, name)).mtimeMs; } catch { return 0; }
}

function effectiveSourceMtime(meta, dir, file) {
  const map = meta && meta.sourceMtimes && typeof meta.sourceMtimes === 'object' ? meta.sourceMtimes : null;
  const fromMap = Number(map?.[file]);
  if (fromMap > 0) return fromMap;
  if (meta && meta.latest === file && Number(meta.sourceMtimeMs) > 0) return Number(meta.sourceMtimeMs);
  return archiveFileMtimeMs(dir, file);
}

/** 同一账号只保留一份存档：删掉归档目录里除 keepFile 外的 .info（失败留给下次）。 */
function pruneArchiveKeyFiles(key, keepFile) {
  const dir = join(ACCOUNT_ARCHIVE_DIR, key);
  let names = [];
  try { names = readdirSync(dir).filter((f) => f.endsWith('.info')); } catch { return 0; }
  if (!keepFile || !names.includes(keepFile)) return 0;
  let removed = 0;
  for (const name of names) {
    if (name === keepFile) continue;
    try { unlinkSync(join(dir, name)); removed += 1; } catch { /* 占用/权限：下次再试 */ }
  }
  return removed;
}

/**
 * 存量合并：历史上同一账号每次刷新令牌都会多存一个 `<hash>.info`（同一凭证的
 * 不同版本），这里把每个账号目录收敛到一份最新存档（按记录的源 mtime；旧数据
 * 退回存档副本 mtime）。在 sweep 末尾顺手跑；只动我们的存档，不碰登录目录。
 */
function consolidateArchiveDirs() {
  let keys = [];
  try { keys = readdirSync(ACCOUNT_ARCHIVE_DIR).filter((n) => !n.startsWith('.')); } catch { return 0; }
  let removedTotal = 0;
  for (const key of keys) {
    const dir = join(ACCOUNT_ARCHIVE_DIR, key);
    let names = [];
    try {
      if (!statSync(dir).isDirectory()) continue;
      names = readdirSync(dir).filter((f) => f.endsWith('.info'));
    } catch { continue; }
    if (names.length <= 1) continue;
    let meta = {};
    try { meta = readJsonFileTolerant(join(dir, 'meta.json')); } catch { /* 缺元数据 */ }
    let keeper = '';
    let keeperM = -1;
    for (const name of names) {
      const m = effectiveSourceMtime(meta, dir, name);
      if (m > keeperM) { keeperM = m; keeper = name; }
    }
    if (!keeper) continue;
    const removed = pruneArchiveKeyFiles(key, keeper);
    removedTotal += removed;
    if (removed > 0) {
      writeArchiveMeta(key, {
        file: keeper,
        latest: keeper,
        replaceFiles: true,
        ...(keeperM > 0 ? { sourceMtimeMs: keeperM, sourceMtimes: { [keeper]: keeperM } } : {}),
      });
    }
  }
  return removedTotal;
}

/**
 * 把一个账号的登录文件存一份档。
 *
 * **同一账号只保留一份最新存档**：新版本（源文件 mtime 更新）原子替换旧存档并
 * 删掉旧版本文件，不再按内容哈希累积多份；较旧的残留快照（源 mtime 更早）
 * 不会把更新过的存档顶回去。内容没变时只按需补写元数据（幂等）。
 *
 * @param {{path: string, name: string, uid?: string, uin?: string, domain?: string, nickname?: string, expiresAt?: number, verified?: boolean}} entry
 * @returns {{stored: boolean, file?: string, key?: string, reason?: string}}
 */
function archiveOneLoginFile(entry, rawBytes = null) {
  const path = String(entry?.path || '');
  const key = archiveKeyOf(entry?.uid, entry?.uin, entry?.name);
  if (!path || !key || !existsSync(path)) return { stored: false, reason: 'missing' };
  // 临时目录里的登录文件是测试夹具：不许进真实存档（见 ARCHIVE_DISABLED_REASON）
  if (ARCHIVE_DISABLED_REASON) return { stored: false, reason: ARCHIVE_DISABLED_REASON, key };
  /*
   * 内容只读一次：调用方若已把文件读进内存（sweep / readStoredAuth），必须把同一份
   * 字节传进来。否则“先解析出 uid、稍后再 copy 文件”之间若客户端正好原地换号/截断，
   * 会把新内容存到旧账号目录下（或用坏字节覆盖好快照）。
   */
  let bytes = rawBytes;
  if (!bytes) {
    try { bytes = readFileSync(path); } catch { return { stored: false, reason: 'unreadable' }; }
  }
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  if (!hash) return { stored: false, reason: 'unreadable' };
  const file = `${hash}.info`;
  const keyDir = join(ACCOUNT_ARCHIVE_DIR, key);
  const target = join(keyDir, file);
  let prevMeta = {};
  try { prevMeta = readJsonFileTolerant(join(keyDir, 'meta.json')); } catch { /* 首次 */ }
  let existingFiles = [];
  try { existingFiles = readdirSync(keyDir).filter((f) => f.endsWith('.info')); } catch { /* 首次 */ }
  let sourceMtimeMs = 0;
  try { sourceMtimeMs = statSync(path).mtimeMs; } catch { /* 读不到 mtime */ }
  const incomingMtime = sourceMtimeMs || Date.now();
  // 现有存档里最新的一份（按记录的源 mtime；旧数据退回副本 mtime）
  let keeper = '';
  let keeperMtime = 0;
  for (const f of existingFiles) {
    const m = effectiveSourceMtime(prevMeta, keyDir, f);
    if (!keeper || m > keeperMtime) { keeper = f; keeperMtime = m; }
  }
  const metaPatch = {
    uid: String(entry.uid || ''),
    uin: String(entry.uin || ''),
    domain: String(entry.domain || ''),
    nickname: String(entry.nickname || ''),
    expiresAt: Number(entry.expiresAt) || 0,
    verified: entry.verified !== false,
    latest: file,
    file,
    replaceFiles: true,
    lastSeenAt: new Date().toISOString(),
  };

  if (existingFiles.includes(file)) {
    /*
     * 同一份内容已在档。如果它不是最新那份（例如残留旧快照晚扫到），保持现有
     * 最新，不把存档降级回旧内容；否则把它收口成唯一一份。
     */
    if (keeper && file !== keeper && incomingMtime < keeperMtime) {
      return { stored: false, file: keeper, key, reason: 'stale' };
    }
    const removed = pruneArchiveKeyFiles(key, file);
    const bestMtime = Math.max(incomingMtime, keeperMtime, effectiveSourceMtime(prevMeta, keyDir, file));
    try {
      const stale = removed > 0 || !prevMeta.uid || !prevMeta.uin || !prevMeta.domain || !prevMeta.nickname
        || !(Number(prevMeta.expiresAt) > 0)
        || prevMeta.verified !== metaPatch.verified
        || prevMeta.latest !== file
        || !(Number(prevMeta.sourceMtimeMs) > 0)
        || (Date.now() - (Date.parse(prevMeta.lastSeenAt || '') || 0)) > 5 * 60_000;
      if (stale) {
        writeArchiveMeta(key, { ...metaPatch, sourceMtimeMs: bestMtime, sourceMtimes: { [file]: bestMtime } });
      }
    } catch {
      writeArchiveMeta(key, { ...metaPatch, sourceMtimeMs: bestMtime, sourceMtimes: { [file]: bestMtime } });
    }
    return { stored: false, file, key, reason: 'already' };
  }

  // 新内容比现有最新还旧（扫到残留旧快照）：不覆盖更新过的存档
  if (keeper && incomingMtime < keeperMtime) {
    return { stored: false, file: keeper, key, reason: 'stale' };
  }

  try {
    mkdirSync(keyDir, { recursive: true, mode: 0o700 });
    const tmp = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(tmp, bytes);
      renameSync(tmp, target);
    } catch (error) {
      try { unlinkSync(tmp); } catch { /* 无残留 */ }
      throw error;
    }
    pruneArchiveKeyFiles(key, file);
    writeArchiveMeta(key, { ...metaPatch, sourceMtimeMs: incomingMtime, sourceMtimes: { [file]: incomingMtime } });
    log('login file archived', `${key} ${file}`);
    return { stored: true, file, key, reason: 'archived' };
  } catch (error) {
    return { stored: false, reason: shortError(error?.message || error, 120), key };
  }
}

/**
 * 该扫哪些目录找登录文件（存档 / 重建共用同一判据）。
 *
 * 优先级：显式 `WORKBUDDY_AUTH_DIR`（覆盖语义，与 `readLocalAccounts` 一致）
 * → `WORKBUDDY_AUTH_FILE` 的所在目录 → 平台兜底链 `AUTH_DIRS`。
 *
 * 中间那条**必须有**：测试与便携部署用 `WORKBUDDY_AUTH_FILE` 指向临时目录里的
 * 一份假登录文件，此时若仍按 `AUTH_DIRS` 扫，就会把**使用者真实目录**里的登录
 * 文件抄进存档（实测撞到过：沙箱指定了临时文件，却仍扫到真实目录）。存档是
 * "复制用户凭据"，扫错目录等于把无关账号的登录态也拉进来。
 */
function loginScanDirs() {
  const explicitDir = String(process.env.WORKBUDDY_AUTH_DIR || '').trim();
  if (explicitDir && isAbsolute(explicitDir)) return [explicitDir];
  const explicitFile = String(process.env.WORKBUDDY_AUTH_FILE || '').trim();
  if (explicitFile && isAbsolute(explicitFile)) {
    const dirs = [dirname(explicitFile)];
    /*
     * 桥被钉在某个快照（WORKBUDDY_AUTH_FILE）时，桌面端换号会由跟随逻辑把
     * AUTH_PATH 切到**桌面当前登录文件** —— WorkBuddy 5.13 迁移后它在另一个目录
     * （~/.workbuddy/auth）。扫描仍只看钉住文件所在目录，就会漏掉新账号：
     * 「读到即存」虽然把它存了进来，但扫描看不到它，昵称之类的元数据补不上。
     * 只追加 AUTH_PATH 的实际所在目录：桥没跟随到别处时，显式文件仍只扫它自己的目录
     * （测试 / 便携部署不碰真实用户目录）。
     */
    try {
      const activeDir = dirname(AUTH_PATH);
      if (activeDir && isAbsolute(activeDir) && !dirs.includes(activeDir) && existsSync(activeDir)) dirs.push(activeDir);
    } catch { /* AUTH_PATH 尚未就绪：只扫显式文件所在目录 */ }
    return dirs;
  }
  return AUTH_DIRS;
}

/**
 * 写快照时该落到哪个目录。
 *
 * 与 {@link loginScanDirs} 同一判据，但**必须返回一个真实存在的目录**：
 * 优先当前生效登录文件所在目录（`AUTH_PATH` 的 dirname）—— 那是桥此刻真正
 * 在读的位置，写回它才能保证"放回去的文件立刻可见"。全都不可用时返回空串。
 */
function loginWriteDir() {
  /*
   * 独立桥（scoped）的快照只能写进本桥隔离目录：AUTH_PATH 可能指向共享桌面
   * 登录文件（如 WORKBUDDY_AUTH_FILE 钉住国际版），若沿用 dirname(AUTH_PATH)
   * 会把 restored 快照写回共享目录，污染非隔离桥的账号枚举（实测桥2 恢复
   * 国际版快照后，桥1 的签到/账号列表凭空多出已退出的国际版账号）。
   */
  const explicitDir = String(process.env.WORKBUDDY_AUTH_DIR || '').trim();
  if ((BRIDGE_SCOPED_ACCOUNTS || explicitDir) && explicitDir && isAbsolute(explicitDir)) {
    return existsSync(explicitDir) ? explicitDir : '';
  }
  const candidates = [
    ...(BRIDGE_SCOPED_ACCOUNTS ? [] : [(() => { try { return dirname(AUTH_PATH); } catch { return ''; } })()]),
    ...loginScanDirs(),
  ];
  for (const dir of candidates) {
    if (dir && existsSync(dir)) return dir;
  }
  return '';
}

/**
 * 扫一遍登录目录，把每份**能解开**的登录文件存档。带节流：默认 60 秒最多一次。
 *
 * 为什么不每请求都扫：`/health` 被面板/插件 8 秒轮询一次，而每次要 open 若干
 * 信封（AES + 可能的取密钥）。60 秒一次足够 —— 会发生"覆盖"的时机是用户在
 * 客户端里换号，那时桥自己就读到新账号了；而正因旧文件会被覆盖，才必须**先存**。
 *
 * ## 三条并发纪律（第一版全踩了）
 *
 * 1. **节流窗口在扫描「完成」后才推进**：原先一进函数就写 `archiveSweepAt`，
 *    于是第一个请求刚开始扫、第二个请求就被节流挡住并拿到 `{scanned:0}` ——
 *    面板如实显示「0 个账号」，用户以为存档没工作（实测用 Promise.all 复现）。
 * 2. **同一时刻只跑一次**：并发调用合并到同一个 Promise，而不是各扫一遍
 *    （各扫一遍会在同一目录上重复解密，最长 20 秒的取密钥成本翻倍）。
 * 3. **同步段短**：读文件前先让出事件循环。这段跑在 `/health` 上，
 *    而控制台的探活超时只有 4 秒 —— 同步读一堆 `.info` 会把探测拖成
 *    「桥未运行」（本文件对同类问题已有过教训）。
 */
let archiveSweepAt = 0;
let archiveSweepResult = { at: 0, stored: 0, scanned: 0, degraded: 0, merged: 0 };
/** @type {Promise<{at:number, stored:number, scanned:number, degraded:number, merged:number}> | null} */
let archiveSweepPending = null;
let archiveRescanRequested = false;
async function sweepLoginArchive(force = false) {
  if (force) {
    // 正在扫时又来了强制请求（文件刚变化）：记下来，这一轮结束后补扫一遍
    if (archiveSweepPending) {
      archiveRescanRequested = true;
      return archiveSweepPending;
    }
  } else if (Date.now() - archiveSweepAt < 60_000) {
    // 节流命中：若有一轮正在跑，把**那一轮**的结果给它（而不是旧的 0）
    return archiveSweepPending || archiveSweepResult;
  }
  if (archiveSweepPending) return archiveSweepPending;
  const run = (async () => {
    // 让出一次事件循环：让正在等响应的 /health、流式请求先走完
    await new Promise((r) => setImmediate(r));
    const scanDirs = loginScanDirs();
    let stored = 0;
    let scanned = 0;
    let degraded = 0;
    const allowDegraded = String(process.env.WORKBUDDY_ACCOUNT_ARCHIVE_DEGRADED || '') !== '0';
    for (const dir of scanDirs) {
      let names = [];
      try { names = readdirSync(dir).filter((n) => n.endsWith('.info')); } catch { continue; }
      for (const name of names) {
        const path = join(dir, name);
        let raw;
        let rawText = '';
        try {
          rawText = readFileSync(path, 'utf8');
          raw = JSON.parse(rawText);
        } catch { continue; }
        const rawBytes = Buffer.from(rawText, 'utf8');
        const field = raw?.auth?.accessToken;
        if (!field) continue;
        let access = '';
        try { access = await openAuthField(field, 'accessToken'); } catch { /* 解不开：看是否可降级存档 */ }
        const claims = access ? decodeJwt(access) : {};
        const uin = String(raw?.account?.uin || '');
        const rawUid = String(raw?.account?.uid || '');
        const domain = String(raw?.auth?.domain || claims.iss || '');
        const expiresAt = Number(raw?.auth?.expiresAt || claims.exp * 1000 || 0);
        const nickname = await loginNicknameOf(raw);
        const sub = String(claims.sub || '');
        if (sub) {
          scanned += 1;
          const res = archiveOneLoginFile({
            path, name, uid: sub, uin, domain, nickname, expiresAt, verified: true,
          }, rawBytes);
          if (res.stored) stored += 1;
          continue;
        }
        /*
         * 降级存档：解不开（密钥取不到 / 另一个 build 写的）但文件自带明文的
         * account.uid/uin —— 仍把原始字节存下来，标 verified:false。身份目录
         * 只认文件自带的稳定身份，**禁止用文件名兜底**（换号覆盖后会同名混账）。
         */
        if (!allowDegraded || !archiveKeyOf(rawUid, uin, '')) continue;
        scanned += 1;
        degraded += 1;
        const res = archiveOneLoginFile({
          path, name, uid: rawUid, uin, domain, nickname, expiresAt, verified: false,
        }, rawBytes);
        if (res.stored) stored += 1;
      }
    }
    let merged = 0;
    try { merged = consolidateArchiveDirs(); } catch { /* 存量合并失败不影响扫描 */ }
    /*
     * 「凭证消失自动恢复」：这一轮扫描把仍然存在的登录文件存好后，紧接着检查
     * 有没有账号在登录目录里已没有可用文件、但存档里还有未过期的原始快照 ——
     * 有就自动放回新快照（绝不覆盖活动文件）。放在存档之后：先保全还活着的，再救丢了的。
     */
    let restored = 0;
    let restoreSkipped = 0;
    try {
      const r = await autoRestoreMissingCredentials(`sweep:${force ? 'force' : 'throttled'}`);
      restored = r.length;
      restoreSkipped = (autoRestoreResult.skipped || 0);
    } catch { /* 自动恢复失败不影响存档结果 */ }
    archiveSweepResult = { at: Date.now(), stored, scanned, degraded, merged, restored, restoreSkipped };
    // 窗口在**完成时**推进：失败/提前返回都不会把 60 秒白白占掉
    archiveSweepAt = Date.now();
    return archiveSweepResult;
  })();
  archiveSweepPending = run;
  try {
    return await run;
  } finally {
    if (archiveSweepPending === run) archiveSweepPending = null;
    if (archiveRescanRequested) {
      archiveRescanRequested = false;
      setImmediate(() => { void sweepLoginArchive(true).catch(() => {}); });
    }
  }
}

/* ── 登录目录自动存档守卫：启动即扫 + 目录监听 + 轮询兜底 ──────────────── */

const loginArchiveAutoEnabled = () => !ARCHIVE_DISABLED_REASON
  && String(process.env.WORKBUDDY_ACCOUNT_ARCHIVE_AUTO || '') !== '0';

let loginArchiveGuard = null;
let loginArchiveDebounceTimer = null;

/** 登录目录指纹（只看 stat，不解密）：轮询只在真有变化时才触发 sweep。 */
function loginArchiveFingerprint() {
  const parts = [];
  for (const dir of loginScanDirs()) {
    let names = [];
    try { names = readdirSync(dir).filter((n) => n.endsWith('.info')).sort(); } catch { continue; }
    for (const name of names) {
      try {
        const st = statSync(join(dir, name));
        parts.push(`${dir}\0${name}\0${st.mtimeMs}\0${st.size}`);
      } catch { /* 刚被删掉 */ }
    }
  }
  return parts.join('\n');
}

function triggerArchiveSweep(reason) {
  sweepLoginArchive(true).then(
    (r) => { if (r?.stored) log('login archive sweep', reason, `stored=${r.stored}`); },
    () => {},
  );
}

function scheduleLoginArchiveSweep(reason = 'change') {
  if (loginArchiveDebounceTimer) return;
  const delay = numEnv('WORKBUDDY_ACCOUNT_ARCHIVE_DEBOUNCE_MS', 400, { min: 0, max: 60_000 });
  loginArchiveDebounceTimer = setTimeout(() => {
    loginArchiveDebounceTimer = null;
    triggerArchiveSweep(reason);
  }, delay);
  loginArchiveDebounceTimer.unref?.();
}

/**
 * 为什么需要这个守卫：客户端换号会原地覆盖/删掉 `.info`，旧账号只有在**被覆盖
 * 之前**已经存档才救得回来。只在 `/health`、`/v1/identity` 上按 60 秒节流扫不够：
 * 桥启动时没人保证先扫过，文件变化也不会马上被发现。
 * 三层兜底：启动即扫、fs.watch 目录变化（去抖 + 单飞）、指纹轮询（fs.watch 在
 * Windows 上可能丢事件/目录重建）。
 */
function startLoginArchiveGuard() {
  if (loginArchiveGuard || !loginArchiveAutoEnabled()) return;
  const state = { watchers: new Map(), pollTimer: null };
  loginArchiveGuard = state;
  const watchDisabled = String(process.env.WORKBUDDY_ACCOUNT_ARCHIVE_WATCH || '') === '0';
  const attach = () => {
    if (watchDisabled || !loginArchiveGuard) return;
    const seen = new Set();
    for (const dir of loginScanDirs()) {
      if (!dir) continue;
      let real = dir;
      try { real = resolve(dir); } catch { /* 保留原值 */ }
      const key = real.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (state.watchers.has(key) || !existsSync(dir)) continue;
      try {
        const watcher = watch(dir, { persistent: false }, (_event, filename) => {
          if (filename && !String(filename).endsWith('.info')) return;
          scheduleLoginArchiveSweep('watch');
        });
        watcher.on('error', () => {
          try { watcher.close(); } catch { /* 已关闭 */ }
          if (state.watchers.get(key) === watcher) state.watchers.delete(key);
        });
        watcher.on('close', () => {
          if (state.watchers.get(key) === watcher) state.watchers.delete(key);
        });
        state.watchers.set(key, watcher);
      } catch { /* 目录不存在/平台不支持：靠轮询兜底 */ }
    }
  };
  attach();
  const pollMs = numEnv('WORKBUDDY_ACCOUNT_ARCHIVE_POLL_MS', 30_000, { min: 0, max: 3_600_000 });
  if (pollMs > 0) {
    let fp = loginArchiveFingerprint();
    state.pollTimer = setInterval(() => {
      if (!loginArchiveGuard) return;
      attach();
      const next = loginArchiveFingerprint();
      if (next !== fp) {
        fp = next;
        scheduleLoginArchiveSweep('poll');
      }
    }, pollMs);
    state.pollTimer.unref?.();
  }
  // 启动即扫，但不抢在启动日志与 resolveAuth 前面
  setImmediate(() => { triggerArchiveSweep('startup'); });
}

function stopLoginArchiveGuard() {
  if (loginArchiveDebounceTimer) {
    clearTimeout(loginArchiveDebounceTimer);
    loginArchiveDebounceTimer = null;
  }
  const state = loginArchiveGuard;
  loginArchiveGuard = null;
  if (!state) return;
  if (state.pollTimer) clearInterval(state.pollTimer);
  for (const watcher of state.watchers.values()) {
    try { watcher.close(); } catch { /* 已关闭 */ }
  }
  state.watchers.clear();
}

/** 存档清单（不含令牌；只有身份 + 文件名 + 时间）。 */
function listArchivedAccounts() {
  let names = [];
  try { names = readdirSync(ACCOUNT_ARCHIVE_DIR).filter((n) => !n.startsWith('.')); } catch { return []; }
  const out = [];
  for (const key of names) {
    const dir = join(ACCOUNT_ARCHIVE_DIR, key);
    try { if (!statSync(dir).isDirectory()) continue; } catch { continue; }
    let meta = {};
    try { meta = readJsonFileTolerant(join(dir, 'meta.json')); } catch { /* 缺元数据 */ }
    const files = readdirSync(dir).filter((f) => f.endsWith('.info'));
    if (!files.length) continue;
    const expiresAt = Number(meta.expiresAt) || 0;
    out.push({
      key,
      uid: String(meta.uid || ''),
      uin: String(meta.uin || ''),
      domain: String(meta.domain || ''),
      nickname: String(meta.nickname || ''),
      lastSeenAt: String(meta.lastSeenAt || ''),
      latest: files.includes(String(meta.latest || '')) ? String(meta.latest) : (files.sort().at(-1) || ''),
      count: files.length,
      restoredAt: String(meta.restoredAt || ''),
      rebuiltAt: String(meta.rebuiltAt || ''),
      expiresAt,
      expired: expiresAt > 0 && expiresAt <= Date.now(),
      verified: meta.verified !== false,
    });
  }
  return out.sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
}

/** 取某个域名对应 build 的 AtRest 密钥：能解开该域名现役登录文件的那把。 */
async function atRestKeyForDomain(domain) {
  const global = /workbuddy\.ai|workbuddy\.cc|codebuddy\.ai/iu.test(String(domain || ''));
  const refName = global ? 'workbuddy-desktop-ai.info' : 'workbuddy-desktop.info';
  for (const dir of AUTH_DIRS) {
    const ref = join(dir, refName);
    if (!existsSync(ref)) continue;
    try {
      const raw = JSON.parse(readFileSync(ref, 'utf8'));
      const keyId = fieldKeyIdOf(raw?.auth?.accessToken) || fieldKeyIdOf(raw?.auth?.refreshToken);
      if (keyId) return await atRestKey(keyId);
    } catch { /* 这个 build 的参考文件读不动，继续找 */ }
  }
  return atRestKey(); // 没有参考文件：退回"第一个能取到密钥的 build"
}

/**
 * 用插件凭据反向重建一份客户端能解开的登录快照。
 *
 * 只写**新快照**（`.rebuild-<pid>.info`），不碰活动文件；写完立刻回读校验，
 * 校验不过就报错收工 —— 留一份客户端解不开的文件比不留更糟。
 *
 * @param {string} uid
 * @returns {Promise<{ok: boolean, path?: string, uid?: string, error?: string, verified?: boolean, domain?: string}>}
 */
async function rebuildLoginFileFromCredential(uid) {
  const all = await readAllPluginCredentials();
  const cred = all.find((c) => String(c.uid) === String(uid));
  if (!cred) return { ok: false, error: `没有这个账号的插件凭据：${uid}` };
  if (!cred.accessToken) return { ok: false, error: '凭据里没有 accessToken，无法重建登录文件' };
  const domain = String(cred.domain || (cred.region === 'global' ? 'www.workbuddy.ai' : 'www.workbuddy.cn'));

  let key;
  try { key = await atRestKeyForDomain(domain); }
  catch (e) { return { ok: false, error: `取不到 AtRest 密钥：${shortError(e?.message || e, 200)}` }; }

  const claims = decodeJwt(cred.accessToken);
  const refreshClaims = decodeJwt(cred.refreshToken || '');
  const now = Date.now();
  const accessExp = Number(claims.exp) ? Number(claims.exp) * 1000 : Number(cred.expiresAtMs) || 0;
  const refreshExp = Number(refreshClaims.exp) ? Number(refreshClaims.exp) * 1000 : 0;
  /*
   * 凭据里的 nickname 是上游打过码的（`176****0068`）；原始手机号只存在于 token 的
   * preferred_username。**不写明文**：按客户端同一格式再打一次码。
   */
  const phone = String(claims.preferred_username || '');
  const phoneLike = /^\d{6,}$/u.test(phone);
  const maskPhone = (v) => (v.length < 7 ? v : `${v.slice(0, 3)}****${v.slice(-4)}`);
  const nickname = String(cred.nickname || (phoneLike ? maskPhone(phone) : ''));
  /*
   * uin 是客户端侧的账号编号，插件凭据里没有 —— 但**存档里可能有**：
   * 只要这个号以前在登录目录里出现过，meta.json 就记着它的 uin。
   *
   * 为什么不直接留空：账号列表的显示键是 `uin → userId → 文件名`（见
   * lib/diagnostics.mjs 的 aliasKey），uin 空着时这一行会显示成 uid，
   * 用户给这个号起过的名字（`.state.json` 的 accountAliases 按 uin 记）
   * 也就贴不上去 —— 看起来像个陌生账号，而不是"原来那个号回来了"。
   */
  const archivedUin = (() => {
    try {
      const meta = readJsonFileTolerant(join(ACCOUNT_ARCHIVE_DIR, archiveKeyOf(uid), 'meta.json'));
      return String(meta.uin || '');
    } catch { return ''; }
  })();

  const account = {
    uid: String(uid),
    nickname: sealAuthField(nickname, key),
    uin: archivedUin,
    type: 'personal',
    lastLogin: true,
    isCreator: false,
    isAdmin: false,
    pluginEnabled: true,
    deployStatus: { statusCode: 0, statusMsg: '', detailMsg: '' },
    accountType: '',
    sso: { domain: '', domainModifiedTimes: 0 },
    idp: '',
    areaInfoComplete: false,
    oneidAccountId: '',
    uniqueUserId: `personal_${uid}`,
    isCurrentOneIdEnterprise: false,
    isCurrentOneIdPersonal: false,
    isFirstLogin: false,
    phoneNumber: phoneLike ? sealAuthField(phone, key) : '',
    mpOpenId: String(claims.mp_open_id || ''),
    logOutEnable: false,
  };
  const doc = {
    auth: {
      accessToken: sealAuthField(cred.accessToken, key),
      expiresIn: Math.max(0, Math.round((accessExp - now) / 1000)),
      refreshExpiresIn: refreshExp ? Math.max(0, Math.round((refreshExp - now) / 1000)) : 0,
      refreshToken: sealAuthField(cred.refreshToken || '', key),
      tokenType: 'Bearer',
      sessionState: String(claims.session_state || claims.sid || ''),
      domain,
      lastRefreshTime: now,
      expiresAt: accessExp || now,
      refreshExpiresAt: refreshExp || 0,
    },
    account,
    accounts: [account],
    allAccounts: [account],
  };

  // 回读校验：用同一把钥能解出同一个 sub 才算成功
  let verifiedUid = '';
  try {
    const back = await openAuthField(doc.auth.accessToken, 'accessToken');
    verifiedUid = String(decodeJwt(back).sub || '');
  } catch (e) {
    return { ok: false, error: `重建的登录文件自身无法解开：${shortError(e?.message || e, 200)}` };
  }
  if (verifiedUid !== String(uid)) {
    return { ok: false, error: `重建校验失败：解出的账号是 ${verifiedUid || '(空)'}，不是 ${uid}` };
  }

  const dir = loginWriteDir();
  if (!dir) return { ok: false, error: '找不到登录目录' };
  const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\..+$/u, '');
  const prefix = /workbuddy\.ai|workbuddy\.cc|codebuddy\.ai/iu.test(domain)
    ? 'workbuddy-desktop-ai'
    : 'workbuddy-desktop';
  const uidTag = safeArchiveSegment(String(uid)).slice(0, 8) || randomBytes(3).toString('hex');
  let name = `${prefix}.${stamp}.rebuild-${uidTag}-${process.pid}.info`;
  if (ACTIVE_AUTH_NAMES.includes(name)) {
    return { ok: false, error: '拒绝覆盖客户端正在使用的活动登录文件' };
  }
  let target = join(dir, name);
  if (existsSync(target)) {
    name = `${prefix}.${stamp}.rebuild-${uidTag}-${process.pid}-${randomBytes(3).toString('hex')}.info`;
    target = join(dir, name);
  }
  try {
    writeFileSync(target, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  } catch (e) {
    return { ok: false, error: `写登录文件失败：${shortError(e?.message || e, 200)}` };
  }
  /*
   * 快照已经落盘 —— 从这里往下**不能再"失败返回"**，否则会在登录目录里留下
   * 一份没人登记的快照（账号列表看得见它，存档里却没有它的血统），
   * 用户看到"多了一行但说不清是什么"。所以下面全部尽力而为，结果如实带回。
   */
  const warnings = [];
  const stored = archiveOneLoginFile({ path: target, name, uid: String(uid), uin: '', domain });
  if (!stored.stored && stored.reason && stored.reason !== 'already') {
    warnings.push(`快照已写入，但未能存档：${stored.reason}`);
  }
  try {
    writeArchiveMeta(archiveKeyOf(uid), {
      rebuiltAt: new Date().toISOString(),
      rebuiltFrom: 'plugin-credential',
      ...(stored.file ? { latest: stored.file, file: stored.file } : {}),
      lastSeenAt: new Date().toISOString(),
    });
  } catch (e) {
    warnings.push(`快照已写入，但存档元数据没写成：${shortError(e?.message || e, 120)}`);
  }
  /*
   * uin 缺失要说出来：它决定账号列表的显示键，也决定用户起过的别名能否贴上。
   * 只留空不解释，用户会以为"回来的不是原来那个号"。
   */
  if (!archivedUin) {
    warnings.push('不知这个号的 uin（没有历史存档）：列表里会显示 uid，之前起过的名字也贴不上；在客户端正常登录一次即可补齐');
  }
  log('login file rebuilt from plugin credential', `${uid} -> ${name}`);
  return {
    ok: true,
    path: target,
    uid: String(uid),
    verified: true,
    domain,
    ...(warnings.length ? { warnings } : {}),
  };
}

/**
 * 把存档里的一份登录文件放回登录目录（新快照，不覆盖活动文件）。
 *
 * ## 两个参数都必须当"用户输入"校验
 *
 * `key` 与 `file` 都直接来自 HTTP 请求体。第一版只用 `archiveKeyOf()` 洗字符，
 * 而它放行了 `.` —— 实测 `key=".."` 能让 `join` 跳回 `~/.workbuddy-bridge`，
 * 再让 `file` 读到 `credentials/store.key` / `state.json` 并复制进登录目录。
 * 现在：`key` 走白名单段校验；`file` 只接受**存档目录里真实存在的文件名**
 * （纯文件名，不含任何分隔符），并且最终解析出的路径必须仍在存档目录内。
 */
function restoreArchivedLoginFile(key, file) {
  if (ARCHIVE_DISABLED_REASON) return { ok: false, error: ARCHIVE_DISABLED_REASON };
  const id = archiveKeyOf(key);
  if (!id) return { ok: false, error: '账号标识不合法：只允许字母、数字、下划线与连字符' };
  const dir = join(ACCOUNT_ARCHIVE_DIR, id);
  /*
   * 目录必须真实存在且确实在存档根之下。`id` 已经过白名单，这一步是**第二道闸**：
   * 万一以后有人放宽了白名单，这里仍能挡住跳出去（纵深防御，成本只有一次 resolve）。
   */
  const rootResolved = resolve(ACCOUNT_ARCHIVE_DIR);
  const dirResolved = resolve(dir);
  if (dirResolved !== join(rootResolved, id)) {
    return { ok: false, error: '存档路径越界：拒绝访问存档目录之外的位置' };
  }
  if (!existsSync(dir)) return { ok: false, error: `存档里没有这个账号：${id}` };

  let meta = {};
  let metaError = '';
  try {
    const text = readFileSync(join(dir, 'meta.json'), 'utf8');
    // 容忍 BOM：这个文件可能被用户的编辑器/脚本改过（实测 PowerShell 默认带 BOM），
    // 而 JSON.parse 遇到 BOM 直接抛错 —— 那会让"没传 file"的调用变成一句
    // 毫无线索的「存档里没有这份文件：(空)」。
    meta = JSON.parse(text.replace(/^\uFEFF/u, ''));
  } catch (e) {
    metaError = e?.code === 'ENOENT' ? '' : String(e?.message || e);
  }
  const requested = String(file || '').trim();
  const pick = requested || String(meta.latest || '').trim();
  if (!pick) {
    /*
     * 这里必须区分三种情况，否则用户拿到的都是同一句「(空)」：
     *   - 元数据损坏 → 告诉他文件坏了、可以显式指定 file；
     *   - 目录里其实有 .info → 直接把文件名列出来（不问也能救）；
     *   - 真的空 → 如实说。
     */
    let available = [];
    try { available = readdirSync(dir).filter((f) => f.endsWith('.info')); } catch { /* 读不到 */ }
    if (metaError) {
      return {
        ok: false,
        error: `存档元数据读不出来（${shortError(metaError, 120)}）；可显式指定 file 重试${available.length ? `，可选：${available.join(', ')}` : ''}`,
      };
    }
    if (available.length === 1) {
      // 只有一份：直接用，不必让用户去猜文件名
      return restorePick(id, dir, available[0]);
    }
    return {
      ok: false,
      error: available.length
        ? `这个账号有多份存档，请指定 file：${available.join(', ')}`
        : '这个账号的存档目录里没有任何 .info 文件',
    };
  }
  /*
   * `file` 只能是**存档目录里的一个纯文件名**。不接受相对路径（`../x`）、
   * 绝对路径、或任何带分隔符的写法 —— 这些只会是攻击或调用方写错，
   * 两种都不该被"猜着修"。
   */
  if (pick !== basename(pick) || /[\\/]/u.test(pick) || pick === '.' || pick === '..') {
    return { ok: false, error: '文件名不合法：只能是存档目录里的文件名，不能包含路径' };
  }
  return restorePick(id, dir, pick);
}

/**
 * 把 `dir` 下的 `pick` 复制进登录目录，生成新快照。
 *
 * 与 {@link restoreArchivedLoginFile} 拆开是因为"用户没指定 file、目录里只有一份"
 * 时也要走这条路 —— 那条分支拿到的文件名来自 `readdirSync`（可信），
 * 不该被"用户输入校验"重复拦一遍。
 */
function restorePick(id, dir, pick, opts = {}) {
  const source = join(dir, pick);
  if (!existsSync(source)) return { ok: false, error: `存档里没有这份文件：${pick}` };
  // 自动恢复必须写回「刚刚发现缺失的那个登录目录」；手动恢复沿用原有优先级。
  const explicitDir = String(opts.dir || '').trim();
  const authDir = explicitDir && isAbsolute(explicitDir) && existsSync(explicitDir) ? explicitDir : loginWriteDir();
  if (!authDir) return { ok: false, error: '找不到登录目录' };
  const stamp = new Date().toISOString().replace(/[-:]/gu, '').replace(/\..+$/u, '');
  const prefix = /workbuddy-desktop-ai/u.test(pick) ? 'workbuddy-desktop-ai' : 'workbuddy-desktop';
  const name = `${prefix}.${stamp}.restored-${process.pid}.info`;
  if (ACTIVE_AUTH_NAMES.includes(name)) {
    return { ok: false, error: '拒绝覆盖客户端正在使用的活动登录文件' };
  }
  /*
   * 自动恢复可能因目录监听抖动在短时间内被触发多次（Windows ReadDirectoryChanges
   * 对一个新文件会连发多条事件）。绝不能因此堆出一串同秒同名的 restored 副本：
   * 同名就重试几次等下一毫秒，仍撞名则直接沿用已恢复的那一份。
   */
  const auto = opts.auto === true;
  /*
   * 自动恢复去重必须**按账号**（opts.key）：同一轮里要恢复两个账号时，
   * 旧实现只记一个全局 autoRestoreLastPath —— 第二个账号命中第一个账号的快照路径
   * 被当成「复用」，实际没复制文件、还把它的 uid 配到别人的快照上。
   */
  const autoKey = String(opts.key || id || '');
  const target = join(authDir, name);
  if (auto) {
    const existing = newestAutoRestoredInDir(authDir, prefix, autoKey);
    if (existing) return { ok: true, path: existing, name: basename(existing), reused: true, auto: true };
  }
  let finalName = name;
  let finalTarget = target;
  if (existsSync(target)) {
    // 同名已存在（同秒/同进程并发、另一个账号也在这秒恢复、或手动恢复撞名）：
    // 加随机后缀，绝不覆盖/复用别人的文件。
    finalName = name.replace(/\.info$/u, `.${randomBytes(3).toString('hex')}.info`);
    finalTarget = join(authDir, finalName);
  }
  try {
    copyFileSync(source, finalTarget);
  } catch (e) {
    return { ok: false, error: `恢复失败：${shortError(e?.message || e, 200)}` };
  }
  if (auto) {
    autoRestoreLastPath = finalTarget;
    autoRestoreLastWriteAt = Date.now();
    autoRestoreLastKey = autoKey;
  }
  writeArchiveMeta(id, { restoredAt: new Date().toISOString() });
  log('archived login file restored', `${id} ${pick} -> ${finalName}${auto ? ' (auto)' : ''}`);
  return { ok: true, path: finalTarget, name: finalName, ...(auto ? { auto: true } : {}) };
}

/** 本进程刚为自动恢复写下的、仍然存在的快照（用于防抖去重，绝不碰用户/手动恢复的文件）。 */
function newestAutoRestoredInDir(dir, prefix, key = '') {
  const age = Date.now() - (autoRestoreLastWriteAt || 0);
  const path = autoRestoreLastPath || '';
  if (!path || age < 0 || age > 5_000) return '';
  if (key && autoRestoreLastKey !== key) return '';
  if (dirname(path).toLowerCase() !== String(dir || '').toLowerCase()) return '';
  if (!basename(path).startsWith(`${prefix}.`) || !existsSync(path)) return '';
  return path;
}
/** 本进程最近一次自动恢复写下的快照路径/账号与时刻（防抖用）。 */
let autoRestoreLastPath = '';
let autoRestoreLastWriteAt = 0;
let autoRestoreLastKey = '';

/* ── 凭证消失自动恢复：登录目录里的账号没了 → 从存档自动放回新快照 ───────── */

/** 最近一次自动恢复的时刻（按存档 key）：冷却期内同一个号不重复恢复，避免和外部删除/换号打架。 */
const autoRestoreRecent = new Map();
let autoRestorePending = null;
/** 最近一轮自动恢复的摘要（诊断/测试用；不含令牌）。 */
let autoRestoreResult = { at: 0, restored: 0, skipped: 0, reason: '', items: [] };

/**
 * 扫描登录目录，返回「现在就能解开、未过期」的登录文件条目。
 * 只读，不写盘；解不开的文件（另一个 build 写的 / 写坏了）不算「这个号还在」。
 */
async function collectPresentLoginEntries() {
  const out = [];
  const seen = new Set();
  /*
   * 判断「这个账号还在不在」要看**所有会被账号列表扫描的登录目录**（新旧两处：
   * `~/.workbuddy/auth` 与旧版 `%LOCALAPPDATA%\...\auth`）—— 否则同一个号只在旧目录
   * 有可用文件时会被误判为「消失」，每次启动都往新目录多复制一份同号快照（实测踩到：
   * 旧目录里的 131****6730 被无谓地自动恢复了一份）。
   * 测试 / 便携部署显式设置了 WORKBUDDY_AUTH_DIR 时仍只扫那一个隔离目录。
   */
  const explicitDir = String(process.env.WORKBUDDY_AUTH_DIR || '').trim();
  const explicitFile = String(process.env.WORKBUDDY_AUTH_FILE || '').trim();
  /*
   * 与 loginScanDirs 同判据：显式设置了 WORKBUDDY_AUTH_DIR **或**
   * WORKBUDDY_AUTH_FILE（固定文件部署）时都只扫那一个隔离目录。
   * 旧实现只认 AUTH_DIR，显式固定文件时仍去扫描真实系统目录 —— 把系统里的
   * 账号当作 present，固定目录里的账号永远被判「缺失」→ 隔 10 分钟就多恢复一份。
   */
  const scanDirs = ((explicitDir && isAbsolute(explicitDir)) || (explicitFile && isAbsolute(explicitFile)))
    ? loginScanDirs()
    : AUTH_DIRS;
  for (const dir of scanDirs) {
    let names = [];
    try { names = readdirSync(dir).filter((n) => n.endsWith('.info')); } catch { continue; }
    for (const name of names) {
      const path = join(dir, name);
      let raw;
      try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
      const field = raw?.auth?.accessToken;
      if (!field) continue;
      let access = '';
      try { access = await openAuthField(field, 'accessToken'); } catch { continue; }
      const claims = decodeJwt(access);
      const userId = String(claims.sub || raw?.account?.uid || '');
      const uin = String(raw?.account?.uin || '');
      if (!userId && !uin) continue;
      const expiresAt = Number(raw?.auth?.expiresAt || claims.exp * 1000 || 0);
      // 已过期的快照不代表这个号当前可用（恢复它也救不回来），不算 present
      if (expiresAt > 0 && expiresAt <= Date.now()) continue;
      const key = `${userId}\0${uin}\0${path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path, userId, account: uin, uin, usable: true });
    }
  }
  return out;
}

/**
 * 「凭证消失自动恢复」的 IO 编排（决策纯函数在 account-auto-restore.mjs）。
 *
 * 触发时机：
 *   1. 自动存档守卫每轮扫描之后（启动 / 目录监听 / 轮询）；
 *   2. readStoredAuth 发现当前生效登录文件缺失或内容不完整时。
 *
 * 只放回**存档里有、登录目录里已经没有可用文件**的账号；写回的是新文件名快照，
 * 绝不覆盖活动登录文件。返回本次新恢复出的 `[{key, uid, path, name}]`。
 */
async function autoRestoreMissingCredentials(reason = 'sweep', opts = {}) {
  if (!loginArchiveAutoEnabled()) return [];
  if (autoRestorePending) {
    if (opts.forceSwitch !== true) return autoRestorePending;
    /*
     * forceSwitch（readStoredAuth 刚证明当前登录文件读不出来）不能被一个在途的
     * 普通 sweep 吞掉：那个 sweep 可能把坏文件当成「这个号还在」而不恢复不切换。
     * 等它结束后自己再跑一轮（force 语义完整生效）。
     */
    try { await autoRestorePending; } catch { /* 在途失败不影响本轮 */ }
    if (autoRestorePending) return autoRestorePending;
  }
  const run = (async () => {
    await new Promise((r) => setImmediate(r));
    const archived = listArchivedAccounts();
    if (!archived.length) return [];
    let present = [];
    try { present = await collectPresentLoginEntries(); } catch { present = []; }
    // 当前读取目标（AUTH_PATH）若已确定不可用（缺失 / 空 / 坏 JSON），它即使有同 uid 的旧可用快照
    // 也不算「这个号还在」—— 否则 forceSwitch 永远不会触发恢复。
    if (opts.forceSwitch === true) present = present.filter((p) => String(p.path || '').toLowerCase() !== String(AUTH_PATH || '').toLowerCase());
    const recent = Object.fromEntries(autoRestoreRecent.entries());
    const now = Date.now();
    // 跳过已知桌面会话被服务端吊销（credential-rejected）或已拥有健康插件 OAuth 凭据的账号：
    // 放回被吊销的桌面快照只会不断制造 401；已有健康独立插件凭据的账号也不需要桌面副本。
    const revokedUids = new Set();
    for (const [hk, entry] of Object.entries(healthStore.accounts || {})) {
      if (!entry || entry.outcome !== 'credential-rejected') continue;
      if (entry.credSource === 'plugin') continue;
      const uidPart = String(hk).includes(':') ? String(hk).slice(String(hk).indexOf(':') + 1) : '';
      if (uidPart) revokedUids.add(uidPart);
    }
    const pluginUids = new Set();
    try {
      const pCreds = await readAllPluginCredentials();
      for (const c of pCreds) {
        if (isPluginCredentialHealthy(c, { now, allowRefreshable: true })) pluginUids.add(String(c.uid));
      }
    } catch { /* 插件凭据读不到不影响自动恢复 */ }
    const wantUid = String(memoryAuth?.userId || authFileCache?.auth?.userId || '');
    const force = opts.forceSwitch === true && Boolean(wantUid);
    // 强制切换场景：当前读取目标所属的账号不可用（文件坏了）。它若不在 present 里且未被吊销/无健康插件凭据，就优先恢复它。
    const forceRow = force && !present.some((p) => String(p.userId || '') === wantUid)
      && !revokedUids.has(wantUid) && !pluginUids.has(wantUid)
      ? archived.find((a) => String(a.uid || '') === wantUid && a.verified !== false && a.latest && a.expired !== true)
      : null;
    let targets = pickAutoRestoreTargets({
      archived,
      present: force ? present.filter((p) => String(p.userId || '') !== wantUid) : present,
      recent,
      revokedUids,
      pluginUids,
      now,
      cooldownMs: AUTO_RESTORE_COOLDOWN_MS,
    });
    if (forceRow && !(Number(recent[forceRow.key]) > 0 && now - Number(recent[forceRow.key]) < AUTO_RESTORE_COOLDOWN_MS)
      && !targets.some((t) => t.key === forceRow.key)) {
      targets = [{ key: forceRow.key, uid: String(forceRow.uid || ''), uin: String(forceRow.uin || ''), latest: String(forceRow.latest), reason: 'current-unreadable' }, ...targets];
    }
    if (!targets.length) return [];
    // 恢复写回：优先当前生效登录文件所在目录（它刚被删时目录通常还在），否则 loginWriteDir()。
    let targetDir = '';
    try {
      const curDir = dirname(AUTH_PINNED_PATH);
      if (curDir && isAbsolute(curDir) && existsSync(curDir)) targetDir = curDir;
    } catch { /* 用默认 */ }
    const restored = [];
    for (const target of targets) {
      const dir = join(ACCOUNT_ARCHIVE_DIR, target.key);
      const pick = target.latest || '';
      if (!pick) continue;
      const res = restorePick(target.key, dir, pick, { auto: true, key: target.key, ...(targetDir ? { dir: targetDir } : {}) });
      autoRestoreRecent.set(target.key, Date.now());
      if (res.ok && res.path) {
        restored.push({ key: target.key, uid: target.uid, path: res.path, name: res.name || basename(res.path), reused: res.reused === true });
      }
    }
    // 清理过期冷却记录，避免 Map 无限增长
    for (const [k, t] of autoRestoreRecent) {
      if (now - t > AUTO_RESTORE_COOLDOWN_MS * 4) autoRestoreRecent.delete(k);
    }
    if (restored.length) {
      const currentUid = String(memoryAuth?.userId || authFileCache?.auth?.userId || '');
      const currentUsable = (() => {
        /*
         * forceSwitch=true 表示调用方（readStoredAuth）刚刚**证明了**当前登录文件
         * 读不出来（JSON 坏 / 无 accessToken）。旧实现只看 `size > 0` 就当可用，
         * 于是恢复成功也不切 AUTH_PATH（还读回坏文件继续抛错）。
         */
        if (opts.forceSwitch === true) return false;
        try {
          const st = statSync(AUTH_PATH);
          return st.size > 0;
        } catch { return false; }
      })();
      let applyPath = force ? null : chooseAuthPathAfterAutoRestore({
        restored: restored.map((r) => ({ key: r.key, uid: r.uid, path: r.path })),
        currentPath: AUTH_PATH,
        currentUid,
        currentUsable,
      });
      if (force) {
        const hit = restored.find((r) => r.uid === currentUid) || (forceRow ? restored.find((r) => r.key === forceRow.key) : null) || restored[0];
        if (hit) applyPath = { path: hit.path, uid: hit.uid };
      }
      if (applyPath) {
        AUTH_PATH = applyPath.path;
        AUTH_AUTO_RESTORED_PATH = applyPath.path;
        memoryAuth = null;
        authFileCache = null;
        try { invalidateCatalogCache(); } catch { /* 目录缓存清理失败不影响恢复 */ }
        log('auth credential missing; auto-restored from archive', applyPath.path);
      }
      log('auto-restored archived login snapshots', reason, restored.map((r) => r.key).join(', '));
    }
    autoRestoreResult = { at: Date.now(), restored: restored.length, skipped: targets.length - restored.length, reason, items: restored.map((r) => ({ key: r.key, uid: r.uid, path: r.path })) };
    return restored;
  })();
  autoRestorePending = run;
  try {
    return await run;
  } finally {
    if (autoRestorePending === run) autoRestorePending = null;
  }
}

/**
 * 企业/教育号标识：与桌面凭据同口径，优先取 access token 的 `enterprise_id`，
 * 缺失时再用登录接口回填的值。
 *
 * 插件登录原先只认 `/v2/plugin/login/account` 的可选字段；接口不返回时企业号
 * 会退回个人套餐端点、余额重新变成 0。
 */
function enterpriseIdOfCredential(cred) {
  const fromToken = String(decodeJwt(cred?.accessToken || '').enterprise_id || '').trim();
  if (fromToken) return fromToken;
  return String(cred?.enterpriseId || '').trim();
}

function pluginAuthFromCredential(cred) {
  const issuedAt = Number(cred.issuedAtMs)
    || (cred.updatedAt ? Date.parse(String(cred.updatedAt)) || 0 : 0)
    || Number(decodeJwt(cred.accessToken || '').iat || 0) * 1000
    || 0;
  return {
    source: 'plugin',
    uid: cred.uid,
    // 刷新路径会把 auth 原样存回凭据；昵称必须带过去，否则第一次刷新就被抹成空
    nickname: cred.nickname || '',
    access: cred.accessToken,
    refresh: cred.refreshToken || '',
    expiresAt: Number(cred.expiresAtMs) || 0,
    refreshExpiresAt: Number(cred.refreshExpiresAtMs) || 0,
    issuedAt,
    userId: cred.uid,
    enterpriseId: enterpriseIdOfCredential(cred),
    tenantId: '',
    endpoint: normalizeCnEndpoint(cred.endpoint, cred.region === 'global' ? 'global' : 'cn'),
    domain: cred.domain || (cred.region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn'),
    region: cred.region || 'cn',
  };
}

/** 插件 OAuth 凭据是否健康可用（未过期或可刷新，且未被健康存储标记为插件侧吊销）。 */
function isPluginCredentialHealthy(cred, { now = Date.now(), allowRefreshable = false } = {}) {
  if (!cred || !cred.uid || !cred.accessToken) return false;
  const exp = Number(cred.expiresAtMs) || 0;
  const accessValid = !(exp > 0 && exp <= now);
  if (!accessValid) {
    if (!allowRefreshable) return false;
    const hasRefresh = Boolean(cred.refreshToken);
    const refExp = Number(cred.refreshExpiresAtMs) || 0;
    if (!hasRefresh || (refExp > 0 && refExp <= now)) return false;
  }
  const region = cred.region === 'global' || /workbuddy\.ai|workbuddy\.cc|codebuddy\.ai/i.test(String(cred.domain || '')) ? 'global' : 'cn';
  const entry = healthStore.accounts[accountHealthKey(region, cred.uid)];
  if (entry && entry.outcome === 'credential-rejected') {
    // 桌面端登出吊销（credSource === 'desktop'）只作废桌面会话，绝不波及独立的插件 OAuth 会话。
    if (entry.credSource === 'plugin') {
      const issued = Number(cred.issuedAtMs) || (cred.updatedAt ? Date.parse(String(cred.updatedAt)) || 0 : 0) || Number(decodeJwt(cred.accessToken || '').iat || 0) * 1000 || 0;
      if (!shouldClearHealthForNewCredential(entry, issued)) return false;
    }
  }
  return true;
}

/** 查找同 uid 下健康的插件 OAuth 凭据（用于同号优先、免受桌面登出吊销影响）。 */
async function findHealthyPluginAuthForUid(uid, opts = {}) {
  const id = String(uid || '').trim();
  if (!id) return null;
  try {
    const creds = await readAllPluginCredentials();
    const hit = creds.find((c) => String(c?.uid || '') === id && isPluginCredentialHealthy(c, opts));
    return hit ? pluginAuthFromCredential(hit) : null;
  } catch {
    return null;
  }
}

/**
 * 目录里**最近写入且能解开**的凭据（跳过 excludeFile）。
 * 解不开的（换过密钥/文件损坏）直接略过，不要因为它们挡住可用账号。
 */
async function newestReadableCredential(excludeFile = '') {
  let files;
  try { files = readdirSync(CREDENTIAL_DIR).filter((f) => f.endsWith('.cred')); }
  catch { return null; }
  const candidates = [];
  for (const name of files) {
    const file = join(CREDENTIAL_DIR, name);
    if (file === excludeFile) continue;
    try { candidates.push({ file, mtimeMs: statSync(file).mtimeMs }); }
    catch { /* 刚被删掉 */ }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const cand of candidates) {
    try {
      const st = statSync(cand.file);
      const cred = await openCredential(readFileSync(cand.file, 'utf8'));
      return { file: cand.file, cred, st };
    } catch { /* 解不开：试下一个 */ }
  }
  return null;
}

/** 取 active 插件凭据（热路径，按文件 mtime 缓存解密结果）。 */
async function readPluginAuth() {
  if (credentialStoreMode() === 'memory') {
    const uid = memoryActiveUid;
    const cred = (uid && memoryCredentials.get(uid)) || [...memoryCredentials.values()].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))[0];
    if (!cred) throw new Error('no plugin credential; sign in first (POST /v1/auth/device)');
    return pluginAuthFromCredential(cred);
  }
  const uid = readActiveUid();
  const requested = uid ? credentialFileFor(uid) : '';
  let picked = null;
  let failure = '';
  if (!requested || !existsSync(requested)) {
    failure = 'active credential file is missing';
  } else {
    const st = statSync(requested);
    if (pluginAuthCache.auth && pluginAuthCache.file === requested
      && pluginAuthCache.mtimeMs === st.mtimeMs && pluginAuthCache.size === st.size) {
      return pluginAuthCache.auth;
    }
    try {
      picked = { file: requested, cred: await openCredential(readFileSync(requested, 'utf8')), st };
    } catch (error) {
      failure = `active credential unreadable: ${error.message}`;
    }
  }
  /*
   * active.json 指向的那份不见了 / 解不开：回退到最近**可读**的凭据并修好指针。
   * 否则用户明明还有可用账号，每次请求却都报"读不出凭据"（换过密钥或文件
   * 损坏时最常见）。一个都读不出才报错。
   */
  if (!picked) {
    const alt = await newestReadableCredential(requested);
    if (!alt) {
      throw new Error(failure && requested && existsSync(requested)
        ? `no readable plugin credential (${failure})`
        : 'no plugin credential; sign in first (POST /v1/auth/device)');
    }
    log('active credential unavailable; falling back to another one', shortError(failure, 140));
    picked = alt;
    try { writeActiveUid(picked.cred.uid); } catch { /* 只影响下次选择 */ }
  }
  const auth = pluginAuthFromCredential(picked.cred);
  pluginAuthCache = {
    file: picked.file, uid: picked.cred.uid, mtimeMs: picked.st.mtimeMs, size: picked.st.size, auth,
  };
  return auth;
}

async function deletePluginCredential(uid) {
  if (!uid) throw new Error('uid is required');
  if (credentialStoreMode() === 'memory') {
    memoryCredentials.delete(uid);
    if (memoryActiveUid === uid) memoryActiveUid = [...memoryCredentials.keys()][0] || '';
    invalidatePluginAuthCache();
  } else {
    await withCredentialLock(async () => {
      const file = credentialFileFor(uid);
      try { unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      if (readActiveUid() === uid) {
        const rest = (await readAllPluginCredentials()).filter((c) => c.uid !== uid);
        writeActiveUid(rest[0]?.uid || '');
      }
      invalidatePluginAuthCache();
    });
  }
  // 最后一条插件凭据被删掉时，来源回到 auto（否则下次请求会报"没有插件凭据"）。
  if (!CREDENTIAL_SOURCE_PINNED && (await effectiveSource()) === 'plugin' && (await readAllPluginCredentials()).length === 0) {
    try { await setSourcePreference('auto'); } catch { /* 下次启动回到 auto */ }
  }
}

async function setActivePluginCredential(uid) {
  const exists = (await readAllPluginCredentials()).some((c) => c.uid === uid);
  if (!exists) throw new Error(`unknown credential: ${uid}`);
  if (credentialStoreMode() === 'memory') {
    writeActiveUid(uid);
  } else {
    await withCredentialLock(async () => { writeActiveUid(uid); });
  }
  invalidatePluginAuthCache();
  invalidateCatalogCache();
}

/** auto / desktop / plugin / api-key 的来源解析。 */
function apiKeyAuth() {
  return {
    source: 'api-key',
    endpoint: EXPLICIT_ENDPOINT || CN_PRIMARY_ENDPOINT,
    domain: (EXPLICIT_ENDPOINT || '').includes('codebuddy.ai') ? 'www.codebuddy.ai' : 'www.codebuddy.cn',
    access: '',
    refresh: '',
    expiresAt: 0,
  };
}

/**
 * 当前凭据身份的“版本”：账号/来源/区域一变就更新 `changedAt`。
 *
 * 面板/客户端不必等 8~20 秒的整页轮询：轮询一个极轻的 `/v1/identity`，发现
 * `changedAt` 变了就立刻重拉账号、积分与模型目录。账号切换必须**当场生效**，
 * 而不是等下一次目录 TTL 或余额缓存过期。
 */
let authIdentity = { key: '', changedAt: 0, source: '', userId: '', enterpriseId: '', tenantId: '' };
function identityKeyOf(auth) {
  return [
    auth?.source || '',
    auth?.userId || auth?.uid || '',
    auth?.enterpriseId || '',
    auth?.tenantId || '',
    auth?.endpoint || '',
    auth?.domain || '',
  ].join('\u0000');
}
function noteAuthIdentity(auth) {
  const key = identityKeyOf(auth);
  if (key === authIdentity.key) return;
  const previous = authIdentity.key;
  authIdentity = {
    key,
    changedAt: Date.now(),
    source: auth?.source || '',
    userId: auth?.userId || auth?.uid || '',
    enterpriseId: auth?.enterpriseId || '',
    tenantId: auth?.tenantId || '',
  };
  if (previous) {
    log('auth identity changed', `${authIdentity.source}:${authIdentity.userId || '?'}`);
  }
}

/** 内部解析 + 记录身份版本；对外只暴露 {@link resolveAuth}。 */
async function resolveAuthInner() {
  if (API_KEY) return apiKeyAuth();
  const configured = await effectiveSource();
  if (configured === 'api-key') {
    throw new Error('credential source is api-key but CODEBUDDY_API_KEY is not set');
  }
  /*
   * 显式选择插件来源（source === 'plugin'）时，不再因为桌面客户端换号/退出而把来源抢回桌面：
   * 桌面端退出会吊销桌面会话，插件 OAuth 凭据是独立的长期会话，应保持由用户显式控制。
   */
  if (configured === 'plugin') {
    return await readPluginAuth();
  }
  await syncAuthPathFollow();
  if (configured === 'desktop') return await readStoredAuth();
  // auto：读取桌面端当前账号；若同一 uid 拥有健康的独立插件 OAuth 凭据，优先使用该插件凭据
  // （同一钱包不变，且不受桌面端退出登录吊销影响）。桌面读不到时回退到插件登录。
  let desktopError;
  try {
    const desktop = await readStoredAuth();
    if (desktop?.userId) {
      const sameUidPlugin = await findHealthyPluginAuthForUid(desktop.userId, { allowRefreshable: true });
      if (sameUidPlugin) return sameUidPlugin;
    }
    return desktop;
  } catch (e) { desktopError = e; }
  try { return await readPluginAuth(); }
  catch (e) {
    /** @type {Error & { code?: string }} */
    const err = new Error(noCredentialMessage(desktopError, e));
    err.code = 'NO_CREDENTIAL';
    throw err;
  }
}

/**
 * 本地读不到凭据时给**人**看的文案。
 *
 * 旧文案：`no usable credential (auto): desktop: <底层错误>; plugin: <底层错误>`
 * ——把内部来源名（auto/desktop/plugin）与底层报错原文直接摊给用户，既没说
 * 要做什么，也容易在客户端里被简化成一句 "api invalid"（用户原话：不要说
 * api invalid）。
 *
 * 现在明确三件事：
 *   1. 发生了什么：**本机没有可用的登录凭据**。不是"key 无效"——这条路径
 *      根本没走到上游鉴权，一个字节都没发出去；
 *   2. 怎么修：在 WorkBuddy 客户端重新登录，或用面板里的插件登录；
 *   3. 细节留在末尾括号里给排障（截断，且不含任何令牌）。
 *
 * 措辞刻意避开 "api key"：说 key 无效会把人引去改一个并不存在的问题。
 *
 * @param {Error} desktopError
 * @param {Error} pluginError
 */
function noCredentialMessage(desktopError, pluginError) {
  const clip = (v) => String(v?.message || v || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  const detail = `desktop: ${clip(desktopError)}; plugin: ${clip(pluginError)}`;
  return 'workbuddy-bridge: no local login credential — sign in again in the WorkBuddy desktop app '
    + '(or use the plugin login in the panel), then retry. Nothing was sent upstream. '
    + `(${detail})`;
}

async function resolveAuth() {
  const auth = await resolveAuthInner();
  noteAuthIdentity(auth);
  return auth;
}

/**
 * 另一条可接管的凭据（鉴权失败时用）。
 *
 * same-account 只认 uid 相等：桌面 JWT 的 `sub` 与插件凭据的 `uid` 是同一套
 * 账号标识（实测对得上）。any 模式才允许跨账号接管 —— 那会换钱包，必须显式开。
 */
async function resolveCredentialAlternative(auth) {
  if (!auth || auth.source === 'api-key' || CREDENTIAL_FAILOVER === 'off') return null;
  if (auth.source === 'desktop') {
    const creds = await readAllPluginCredentials();
    if (!creds.length) return null;
    /*
     * `readAllPluginCredentials()` 返回的是解密后的原始记录，**没有** `active`
     * 字段（active 只在 listPluginCredentials 的对外形状里）。原先查 `c.active`
     * 永远 undefined，any 模式会落到 creds[0]（目录顺序）—— 401 接管时可能
     * 换到用户没选的那个钱包。active 必须从 active.json 读。
     */
    const activeUid = readActiveUid();
    const match = CREDENTIAL_FAILOVER === 'any'
      ? (creds.find((c) => c.uid === auth.userId) || creds.find((c) => c.uid === activeUid) || creds[0])
      : creds.find((c) => c.uid === auth.userId);
    return match ? pluginAuthFromCredential(match) : null;
  }
  if (auth.source === 'plugin') {
    try {
      const desktop = await readStoredAuth();
      if (CREDENTIAL_FAILOVER === 'any' || (auth.uid && desktop.userId === auth.uid)) return desktop;
    } catch { /* 桌面端不可用：没有可接管项 */ }
  }
  return null;
}

/**
 * 登录区域默认值：显式 env > 当前插件账号 > 桌面账号域名 > 国内版。
 * 以前面板写死 cn，国际版用户每次都要手动切；这里让环境自己说话。
 */
async function suggestedLoginRegion() {
  const env = String(process.env.WORKBUDDY_LOGIN_REGION || '').trim().toLowerCase();
  if (env === 'global' || env === 'cn') return env;
  try {
    const list = await listPluginCredentials();
    const active = list.find((c) => c.active) || list[0];
    if (active?.region === 'global' || active?.region === 'cn') return active.region;
  } catch { /* 没有插件凭据 */ }
  try {
    const d = await readStoredAuth();
    if (/workbuddy\.ai|codebuddy\.ai|\.ai(?:\/|$)/i.test(`${d.domain || ''} ${d.endpoint || ''}`)) return 'global';
  } catch { /* 桌面端不可用 */ }
  return 'cn';
}

/** 诊断/健康用的来源状态：不含任何令牌。 */
async function credentialStatus() {
  const status = {
    configured: await effectiveSource(),
    envPinned: CREDENTIAL_SOURCE_PINNED,
    storeMode: credentialStoreMode(),
    storeKeySource: credentialKeySource,
    storeDir: credentialStoreMode() === 'memory' ? '' : CREDENTIAL_DIR,
    fallbackReason: credentialStoreFallback,
    failover: CREDENTIAL_FAILOVER,
    desktop: { available: false, error: '', userId: '' },
    plugin: { available: false, count: 0, activeUid: '', uids: [], error: '' },
    /** 当前选中的桌面账号与插件 active 账号是否为同一账号（用 JWT sub ↔ plugin uid 匹配）。 */
    sameAccount: false,
    effective: null,
    error: '',
  };
  try {
    const d = await readStoredAuth();
    status.desktop.available = true;
    status.desktop.userId = d.userId || '';
  } catch (e) { status.desktop.error = String(e?.message || e).slice(0, 300); }
  try {
    const list = await listPluginCredentials();
    status.plugin.available = list.length > 0;
    status.plugin.count = list.length;
    status.plugin.activeUid = list.find((c) => c.active)?.uid || '';
    status.plugin.uids = list.map((c) => c.uid);
    if (pluginCredentialError) status.plugin.error = pluginCredentialError.slice(0, 300);
    status.sameAccount = !!(status.desktop.userId && status.plugin.activeUid
      && String(status.desktop.userId) === String(status.plugin.activeUid));
  } catch (e) { status.plugin.error = String(e?.message || e).slice(0, 300); }
  try {
    const auth = await resolveAuth();
    status.effective = {
      source: auth.source,
      uid: auth.uid || auth.userId || '',
      region: auth.region || '',
      endpoint: auth.endpoint || '',
      expiresAt: auth.expiresAt ? new Date(auth.expiresAt).toISOString() : '',
      /*
       * 过期判定与 200 分支的 `auth.expired` **同一套规则**（提前 60 秒、无
       * expiresAt 时 null=不适用）。两处若各写一份，迟早漂移成"200 说过期、
       * 503 说没过期"这种自相矛盾的状态。
       */
      expired: typeof auth.expiresAt === 'number' && auth.expiresAt > 0
        ? Date.now() >= auth.expiresAt - 60_000
        : null,
    };
    if (status.effective.expired === true) {
      status.effective.hint = auth.source === 'plugin'
        ? 'workbuddy-bridge: upstream login expired — re-login in the WorkBuddy plugin panel, then retry'
        : 'workbuddy-bridge: upstream login expired — re-login in the '
          + 'WorkBuddy desktop app (or use the plugin login in the panel), then retry';
    }
  } catch (e) { status.error = String(e?.message || e).slice(0, 400); }
  // 读取凭据时才真正加载密钥：字段在对象字面量里可能还是空，这里补齐
  status.storeMode = credentialStoreMode();
  status.storeKeySource = credentialKeySource;
  status.storeDir = credentialStoreMode() === 'memory' ? '' : CREDENTIAL_DIR;
  status.fallbackReason = credentialStoreFallback;
  status.loginRegion = await suggestedLoginRegion();
  return status;
}

/**
 * 抹掉自由文本里的**本机绝对路径**。
 *
 * 桥的很多错误串是 Node 原始异常（`ENOENT: no such file or directory, stat
 * 'C:\Users\alice\AppData\…'`）。这些内容对**本机管理面**是排查线索，对
 * 只该聊天的 client key 却是"这台机器上有个叫 alice 的用户、数据在哪个目录"
 * —— 一次 key 泄漏顺带泄漏系统身份。
 *
 * 只抹路径片段、保留错误类型（ENOENT / EACCES / 过期…）：后者才是客户端
 * 给修法的依据，整条删掉会让"为什么登录不上"变成谜。
 */
function scrubLocalPaths(text, limit = 300) {
  return String(text || '')
    .replace(/[A-Za-z]:\\[^\s'"]+/g, '<path>')
    .replace(/\/(?:Users|home)\/[^\s'"]+/g, '<path>')
    .slice(0, limit);
}

/**
 * 凭据状态里**与身份无关**的那部分。
 *
 * `credentialStatus()` 会带 `desktop.userId` / `plugin.uids[]` / `effective.uid`
 * —— 全是账号枚举信息。它被 `auth` 管理端点（管理面，只认 local）和 `/health`
 * 两处共用，而 `/health` 是**所有**调用方都能打的探活端点。
 *
 * 于是同一个对象从 `/health` 泄出去就等于「一把 chat-only key 能列出本机所有
 * 账号」。这里剥掉标识，只留"配了什么来源、存储模式、有没有可用凭据"——
 * 那些才是客户端判断"要不要提示用户去登录"真正需要的信息。
 *
 * 保留 `desktop.available` / `plugin.count` 是刻意的：面板第一屏要靠它们决定
 * 引导去「账号页」还是「登录页」（issue #6 的 UX），但它们不含任何 uid。
 */
function redactCredentialStatus(status) {
  if (!status || typeof status !== 'object') return status;
  const out = { ...status };
  /*
   * `sameAccount` 只说明"桌面和插件是不是同一个号"，本身不含 uid。
   * 但它是从两个 uid 推出来的 —— 留在 client 视图里等于承认"本机有桌面号
   * 和插件号两份凭据"，仍属账号拓扑信息。客户端引导登录用不到它。
   *
   * 用 delete 而不是赋 undefined：后者虽然会被 JSON.stringify 丢掉，
   * 但对象本身还留着键，`Object.keys()` / 深比较都会看见。
   */
  delete out.sameAccount;
  out.desktop = status.desktop
    ? { available: status.desktop.available === true, error: status.desktop.error || '' }
    : status.desktop;
  out.plugin = status.plugin
    ? {
      available: status.plugin.available === true,
      count: status.plugin.count || 0,
      error: status.plugin.error || '',
    }
    : status.plugin;
  out.effective = status.effective
    ? {
      source: status.effective.source || '',
      region: status.effective.region || '',
      endpoint: status.effective.endpoint || '',
    }
    : status.effective;
  /*
   * `desktop.error` / `error` 里会带**本机绝对路径**（`ENOENT: … stat
   * C:\Users\<用户名>\AppData\…`），路径本身就泄漏了系统用户名。
   * 只抹路径片段、保留错误类型 —— 后者才是客户端给修法的依据。
   */
  /*
   * `storeDir` 也是本机绝对路径。client key 只需要知道凭据存在哪种模式
   * （dpapi / file / memory），存哪儿与它无关。
   */
  delete out.storeDir;
  out.desktop = out.desktop ? { ...out.desktop, error: scrubLocalPaths(out.desktop.error) } : out.desktop;
  out.plugin = out.plugin ? { ...out.plugin, error: scrubLocalPaths(out.plugin.error) } : out.plugin;
  if (typeof out.error === 'string') out.error = scrubLocalPaths(out.error);
  return out;
}

// ── OAuth device-code sign-in (second credential source) ─────────────────
const LOGIN_UA_OVERRIDE = process.env.WORKBUDDY_LOGIN_UA || '';
const LOGIN_BASE_OVERRIDE = process.env.WORKBUDDY_LOGIN_BASE || '';
const LOGIN_ORIGIN_OVERRIDE = process.env.WORKBUDDY_LOGIN_ORIGIN || '';
// 可调是为了让用例不必真等 10 分钟 / 3 秒；生产没有理由改它们。
const LOGIN_STATE_TTL_MS = numEnv('WORKBUDDY_LOGIN_STATE_TTL_MS', 10 * 60 * 1000, { min: 1000 });
const LOGIN_POLL_MIN_MS = numEnv('WORKBUDDY_LOGIN_POLL_MIN_MS', 3000, { min: 0 });

/**
 * 插件登录来源的"上游身份"。
 *
 * 桌面端令牌配桌面仿真头（现行默认）已经实测可用；设备码令牌是另一条授权
 * 来源，参考实现（molly-ovo/dsh-workbuddy-oauth）实测下来用的是 **WorkBuddy
 * 桌面 App 形状**的 UA/身份头，而不是 CodeBuddy 扩展的 VSCode 形状：
 *
 *   User-Agent: WorkBuddy/<ver> WorkBuddy/<ver>（国际版第二段是 WorkBuddy AI）
 *   X-IDE-Type / X-IDE-Name: WorkBuddy, X-IDE-Version: <ver>
 *   Origin / Referer: 区域站点（国内 codebuddy.cn / 国际 workbuddy.ai）
 *
 * 因此插件来源单独走这套；桌面来源一个字不动。上游若收紧，可用
 * `WORKBUDDY_PLUGIN_IDENTITY=vscode` 退回旧头，或用版本变量覆盖声明值。
 */
const PLUGIN_IDENTITY = process.env.WORKBUDDY_PLUGIN_IDENTITY === 'vscode' ? 'vscode' : 'workbuddy';
const PLUGIN_APP_VERSION_CN = safeVersion(
  process.env.WORKBUDDY_PLUGIN_APP_VERSION_CN || process.env.WORKBUDDY_PLUGIN_APP_VERSION,
  '',
);
const PLUGIN_APP_VERSION_GLOBAL = safeVersion(
  process.env.WORKBUDDY_PLUGIN_APP_VERSION_GLOBAL || process.env.WORKBUDDY_PLUGIN_APP_VERSION,
  '',
);

/** 版本会进 HTTP 头：只接受形如 5.5.6 的安全值，非法值回退（绝不注入换行）。 */
function safeVersion(raw, fallback) {
  const value = String(raw || '').trim();
  return /^\d{1,6}(?:\.\d{1,6}){1,3}(?:-[0-9A-Za-z.]+)?$/.test(value) ? value : fallback;
}

function pluginClientVersion(region) {
  return (region === 'global' ? PLUGIN_APP_VERSION_GLOBAL : PLUGIN_APP_VERSION_CN) || appVersion();
}

/**
 * 官方 WorkBuddy 5.13.2 形态的 UA：`WorkBuddy/<app> <platform>/<app> CLI/<cli>`。
 * 旧版写死的 `WorkBuddy/5.5.6` 与 `CLI/2.63.2 CodeBuddy/2.63.2` 都是「非官方桌面形态」的
 * 特征（#516 12-20 的对照里这类 CN 身份被上游成批吊销），因此统一跟随本机客户端版本。
 */
function officialUaForRegion(region) {
  const v = appVersion();
  const platform = region === 'global' ? 'WorkBuddy AI' : 'WorkBuddy';
  return `WorkBuddy/${v} ${platform}/${v} CLI/${cliVersion()}`;
}

function loginUserAgent(region = 'cn') {
  return LOGIN_UA_OVERRIDE || officialUaForRegion(region);
}

function pluginUserAgent(region) {
  const v = pluginClientVersion(region);
  const platform = region === 'global' ? 'WorkBuddy AI' : 'WorkBuddy';
  return `WorkBuddy/${v} ${platform}/${v} CLI/${cliVersion()}`;
}

function pluginCatalogUserAgent(region) {
  // 参考实现实测：国际版目录要 `WorkBuddyAI/<ver>`（无空格）；国内版对齐官方桌面 UA。
  return region === 'global' ? `WorkBuddyAI/${pluginClientVersion(region)}` : pluginUserAgent('cn');
}
/** 在飞的登录尝试（state → 元数据）。令牌**不**放在这里。 */
const pendingLogins = new Map();

function loginRegionConfig(region) {
  const r = String(region || 'cn').toLowerCase();
  if (r !== 'cn' && r !== 'global') throw new Error('region must be "cn" or "global"');
  const global = r === 'global';
  return {
    region: r,
    loginBase: LOGIN_BASE_OVERRIDE || (global ? 'https://www.workbuddy.ai' : CN_PRIMARY_ENDPOINT),
    origin: LOGIN_ORIGIN_OVERRIDE || (global ? 'https://www.workbuddy.ai' : 'https://www.codebuddy.cn'),
    endpoint: EXPLICIT_ENDPOINT || (global ? 'https://www.workbuddy.ai' : CN_PRIMARY_ENDPOINT),
    domain: global ? 'www.workbuddy.ai' : 'www.codebuddy.cn',
  };
}

/**
 * 官方 WorkBuddy 5.13.2 后台服务请求框架（`restOperations`）公共头：
 * 用于登录（`/auth/state`、`/auth/token`、`/account`）、刷新令牌（`/auth/token/refresh`）
 * 与会话保活（`/auth/sessions/report|heartbeat`）。官方桌面端从不发浏览器 `Origin`/`Referer`。
 */
function buildLoginFrameworkHeaders(region, {
  token = '',
  domain = '',
  noAuth = false,
  hasBody = false,
  extra = {},
  traceId = '',
} = {}) {
  const tid = traceId || trace();
  const spanId = tid.slice(0, 16);
  const reqId = trace();
  const h = {
    Accept: 'application/json, text/plain, */*',
    ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': loginUserAgent(region),
    'X-Product': 'SaaS',
    ...clientIdentityHeaders(region),
    'X-Request-ID': reqId,
    'X-Trace-ID': tid,
    traceparent: `00-${tid}-${spanId}-01`,
    b3: `${tid}-${spanId}-1-`,
    'X-B3-TraceId': tid,
    'X-B3-ParentSpanId': '',
    'X-B3-SpanId': spanId,
    'X-B3-Sampled': '1',
    ...(domain ? { 'X-Domain': domain } : {}),
    ...(noAuth ? {
      'X-No-Authorization': 'true',
      'X-No-User-Id': 'true',
      'X-No-Enterprise-Id': 'true',
      'X-No-Department-Info': 'true',
      'X-No-Tenant-Id': 'true',
    } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...extra,
  };
  return h;
}

/**
 * @param {string} url
 * @param {{ method?: string, headers?: Record<string, string>, body?: string, timeoutMs?: number, region?: string }} init
 */
async function loginJson(url, { method = 'GET', headers = {}, body, timeoutMs = 30000, region = 'cn' }) {
  await ensureDeviceToken(5000, region);
  const res = await fetch(url, {
    method,
    headers: { ...headers, ...deviceTokenHeaders(region) },
    ...(body === undefined ? {} : { body }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text().catch(() => '');
  let parsed = null;
  try { parsed = JSON.parse(text); } catch { /* 非 JSON：下面按原文报错 */ }
  return { res, text, parsed };
}

function prunePendingLogins() {
  const now = Date.now();
  for (const [state, entry] of pendingLogins) {
    if (now - entry.createdAt > LOGIN_STATE_TTL_MS) pendingLogins.delete(state);
  }
}

/** 开始一次设备码登录：返回用户需要在浏览器打开的 URL。 */
/**
 * 打开授权页。只接受 https，且不等待子进程 —— 登录结果仍以轮询为准。
 * 调用方必须显式要求（open:true）；默认不弹浏览器，方便脚本与远程环境。
 */
function openExternalUrl(url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { return false; }
  if (parsed.protocol !== 'https:') return false;
  try {
    const [cmd, args] = process.platform === 'win32'
      ? ['rundll32', ['url.dll,FileProtocolHandler', parsed.toString()]]
      : process.platform === 'darwin'
        ? ['open', [parsed.toString()]]
        : ['xdg-open', [parsed.toString()]];
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true });
    // xdg-open 在精简环境里可能不存在：不接 error 会变成未捕获异常，把桥带走
    child.on('error', () => {});
    child.unref();
    return true;
  } catch { return false; }
}

async function startDeviceLogin(region) {
  const cfg = loginRegionConfig(region);
  const platformParam = cfg.region === 'global' ? 'workbuddy-ai' : 'workbuddy';
  const url = `${cfg.loginBase}/v2/plugin/auth/state?platform=${platformParam}`;
  const loginSessionId = randomUUID();
  const loginTraceId = loginSessionId.replace(/-/g, '');
  const deviceIds = deviceIdListHeader(cfg.region);
  const stateHeaders = buildLoginFrameworkHeaders(cfg.region, {
    domain: cfg.domain,
    noAuth: true,
    hasBody: true,
    traceId: loginTraceId,
    extra: {
      'X-Custom-Channel-Id': 'unknown',
      'X-Client-Platform-Version': officialClientPlatformVersion(),
      ...deviceReportHeaders(),
      ...(deviceIds ? { 'X-Device-Id-List': deviceIds } : {}),
    },
  });
  const { res, text, parsed } = await loginJson(url, {
    method: 'POST', headers: stateHeaders, body: '{}', region: cfg.region,
  });
  if (!res.ok || !parsed || parsed.code !== 0 || !parsed.data?.state || !parsed.data?.authUrl) {
    throw new Error(`login state rejected: HTTP ${res.status} ${shortError(parsed?.msg || text, 200)}`);
  }
  const state = String(parsed.data.state);
  let authUrl = String(parsed.data.authUrl);
  try {
    const u = new URL(authUrl);
    if (!u.searchParams.has('version')) u.searchParams.set('version', appVersion());
    if (!u.searchParams.has('loginSessionId')) u.searchParams.set('loginSessionId', loginSessionId);
    if (cfg.region === 'cn' && !u.searchParams.has('traceparent')) {
      u.searchParams.set('traceparent', `00-${loginTraceId}-${trace().slice(0, 16)}-01`);
    }
    authUrl = u.href;
  } catch { /* 上游给的 URL 解析不了就原样返回 */ }
  prunePendingLogins();
  pendingLogins.set(state, { region: cfg.region, traceId: loginTraceId, createdAt: Date.now(), lastPolledAt: 0 });
  return {
    region: cfg.region,
    state,
    url: authUrl,
    expiresAt: new Date(Date.now() + LOGIN_STATE_TTL_MS).toISOString(),
  };
}

/**
 * 轮询一次。返回 `{status:'pending'|'ready', ...}`；上游业务失败抛错。
 * 节流是**先于请求**执行的：连点/重试不会打到上游。
 */
async function pollDeviceLogin(state) {
  prunePendingLogins();
  const entry = pendingLogins.get(state);
  if (!entry) throw new Error('unknown or expired login state; start a new login');
  const now = Date.now();
  if (now - entry.lastPolledAt < LOGIN_POLL_MIN_MS) {
    return { status: 'pending', retryAfterMs: LOGIN_POLL_MIN_MS - (now - entry.lastPolledAt) };
  }
  entry.lastPolledAt = now;
  const cfg = loginRegionConfig(entry.region);
  const pollHeaders = buildLoginFrameworkHeaders(cfg.region, {
    domain: cfg.domain,
    noAuth: true,
    traceId: entry.traceId,
  });
  const { res, text, parsed } = await loginJson(
    `${cfg.loginBase}/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
    { method: 'GET', headers: pollHeaders, region: cfg.region },
  );
  const code = parsed?.code;
  const msg = String(parsed?.msg || '');
  if (code === 11217 || /login ing/i.test(msg)) return { status: 'pending' };
  if (!res.ok || code !== 0 || !parsed?.data?.accessToken) {
    throw new Error(`login token rejected: HTTP ${res.status} ${shortError(msg || text, 200)}`);
  }
  const d = parsed.data;
  const accessToken = String(d.accessToken);
  const refreshToken = typeof d.refreshToken === 'string' ? d.refreshToken : '';
  const expiresIn = Number(d.expiresIn) || 0;
  const domain = typeof d.domain === 'string' && d.domain ? d.domain : cfg.domain;

  /*
   * 账号身份（对齐官方 5.13.2 `main/common2.js`）：
   *   - 国内版 `AccountScopedExternalLinkAuthenticationProvider` 走 `GET /v2/plugin/account`；
   *   - 国际版 `ExternalLinkAuthenticationProvider` 走 `GET /v2/plugin/login/account?state=...`；
   *   - 两者互为回退以兼容旧网关与测试桩；拿不到 uid 才视为登录失败。
   */
  const accountPaths = cfg.region === 'cn'
    ? ['/v2/plugin/account', `/v2/plugin/login/account?state=${encodeURIComponent(state)}`]
    : [`/v2/plugin/login/account?state=${encodeURIComponent(state)}`, '/v2/plugin/account'];
  let account = {};
  for (const acctPath of accountPaths) {
    const acctHeaders = buildLoginFrameworkHeaders(cfg.region, {
      token: accessToken,
      domain,
      traceId: entry.traceId,
      extra: acctPath.includes('/login/account')
        ? { 'X-No-User-Id': 'true', 'X-No-Enterprise-Id': 'true', 'X-No-Department-Info': 'true' }
        : {},
    });
    const acct = await loginJson(`${cfg.loginBase}${acctPath}`, {
      method: 'GET', headers: acctHeaders, region: cfg.region,
    }).catch(() => null);
    if (acct?.res?.ok && acct.parsed?.code === 0 && acct.parsed.data?.uid) {
      account = acct.parsed.data;
      break;
    }
  }
  const uid = typeof account.uid === 'string' ? account.uid : '';
  if (!uid) throw new Error('login completed but the upstream returned no uid');

  // expiresIn 偶发缺失 → 用 JWT exp 兜底（否则会立刻触发一次刷新）
  const expiresAtMs = expiryFromToken(accessToken, expiresIn);
  const stored = await savePluginCredential({
    uid,
    region: cfg.region,
    nickname: typeof account.nickname === 'string' ? account.nickname : '',
    enterpriseId: enterpriseIdOfCredential({ enterpriseId: account.enterpriseId, accessToken }),
    accessToken,
    refreshToken,
    expiresAtMs,
    refreshExpiresAtMs: 0,
    domain,
    endpoint: cfg.endpoint,
  });
  pendingLogins.delete(state);
  // 重新登录拿到全新会话：立刻清除该账号旧的 credential-rejected 结论，
  // 否则下面紧接着的 sessionPresence.onSession() 会误把新会话当已吊销而跳过上报与心跳。
  const loginIssuedAt = Date.now();
  try { clearAccountHealthOnNewCredential(cfg.region, uid); } catch { /* ignore */ }
  // 登录是用户的显式动作：没被 env 锁定时，立即让新账号生效（面板会明示）。
  let sourceSwitched = false;
  if (!CREDENTIAL_SOURCE_PINNED) {
    try { await setSourcePreference('plugin'); sourceSwitched = true; }
    catch (e) { log('switch to plugin source failed', shortError(e?.message || e, 160)); }
  }
  // 对齐官方 5.13.2 `SessionPresenceService`：登录后上报设备会话并启动心跳。
  sessionPresence.onSession({
    source: 'plugin',
    uid,
    userId: uid,
    access: accessToken,
    issuedAt: loginIssuedAt,
    domain,
    endpoint: cfg.endpoint,
    region: cfg.region,
    enterpriseId: enterpriseIdOfCredential({ enterpriseId: account.enterpriseId, accessToken }),
  }, { afterLogin: true });
  log(`device login complete region=${cfg.region} store=${stored.stored}${stored.degraded ? ' (degraded)' : ''}`);
  return {
    status: 'ready',
    account: {
      uid,
      nickname: typeof account.nickname === 'string' ? account.nickname : '',
      region: cfg.region,
      expiresAt: new Date(expiresAtMs).toISOString(),
    },
    stored,
    sourceSwitched,
    effectiveSource: await effectiveSource(),
  };
}

// ── Session Presence Service（对齐官方 5.13.2 `main/connector-harness-marketplace.js`）──
/**
 * 官方 WorkBuddy 5.13.2 在登录/恢复会话后会调用：
 *   1. `POST /v2/plugin/auth/sessions/report`（每组设备+账号指纹只报一次，带 `X-Device-Id`/`X-Channel-Device-Id`/`X-Device-Name`）
 *   2. `POST /v2/plugin/auth/sessions/heartbeat`（按上游 `next_heartbeat_seconds` 钳制到 10s~3600s 调度，永不触发刷新）
 * 遇到 401/403 或刷新吊销时立刻停表，直到用户重新登录换入新令牌。
 */
const SESSION_PRESENCE_ENABLED = (() => {
  const raw = String(process.env.WORKBUDDY_SESSION_PRESENCE ?? '').trim().toLowerCase();
  if (/^(?:0|false|off|no)$/.test(raw)) return false;
  if (/^(?:1|true|on|yes)$/.test(raw)) return true;
  // 测试上下文默认关，避免每个用例额外打 /sessions/report 与 /sessions/heartbeat；专项用例显式传 on。
  return !process.env.NODE_TEST_CONTEXT;
})();

const sessionPresence = (() => {
  const MIN_INTERVAL_S = 10;
  const MAX_INTERVAL_S = 3600;
  const DEFAULT_INTERVAL_MS = 30_000;
  const MAX_BACKOFF_MS = 300_000;
  const UNSUPPORTED_BACKOFF_MS = 1_800_000;
  const TIMEOUT_MS = 15_000;
  const reportedFingerprints = new Set();
  let timer = null;
  let abort = null;
  let stopped = false;
  let disposed = false;
  let failures = 0;
  let activeSession = null;
  let activeIdentity = '';
  let activeToken = '';

  const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
  const abortInflight = () => { if (abort) { try { abort.abort(); } catch { /* ignore */ } abort = null; } };

  const fingerprintOf = (session) => {
    const devId = resolveHostDeviceId();
    if (!devId) return '';
    return [devId, resolveHostDeviceName(), session?.uid || session?.userId || '', session?.enterpriseId || ''].join(' ');
  };

  const clampIntervalMs = (sec) => {
    if (typeof sec !== 'number' || !Number.isFinite(sec) || sec <= 0) return DEFAULT_INTERVAL_MS;
    return Math.min(MAX_INTERVAL_S, Math.max(MIN_INTERVAL_S, sec)) * 1000;
  };

  const schedule = (delayMs) => {
    clearTimer();
    if (stopped || disposed || !SESSION_PRESENCE_ENABLED) return;
    timer = setTimeout(() => { tick().catch(() => {}); }, delayMs);
    timer.unref?.();
  };

  const buildSessionHeaders = (session, includeDeviceReport) => {
    const region = deviceTokenRegionOf(session);
    const uid = String(session?.uid || session?.userId || '');
    return {
      Accept: 'application/json, text/plain, */*',
      'Content-Type': 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'User-Agent': loginUserAgent(region),
      'X-Product': 'SaaS',
      ...clientIdentityHeaders(region),
      'X-Request-ID': trace(),
      Authorization: `Bearer ${session.access}`,
      ...(session.domain ? { 'X-Domain': session.domain } : {}),
      ...(uid ? { 'X-User-Id': uid } : {}),
      ...(session.enterpriseId ? { 'X-Enterprise-Id': session.enterpriseId, 'X-Tenant-Id': session.enterpriseId } : {}),
      ...(includeDeviceReport ? deviceReportHeaders() : {}),
      ...deviceTokenHeaders(region),
    };
  };

  const tick = async () => {
    timer = null;
    if (stopped || disposed || !SESSION_PRESENCE_ENABLED) return;
    const session = activeSession;
    const token = String(session?.access || '').trim();
    const endpoint = String(session?.endpoint || '').trim().replace(/\/+$/, '');
    if (!session || !token || !endpoint || session.source === 'api-key') return;
    if (accountPollingPaused(session)) {
      stopped = true;
      return;
    }
    const region = deviceTokenRegionOf(session);
    await ensureDeviceToken(5000, region);
    if (stopped || disposed) return;

    const ac = new AbortController();
    abort = ac;
    const sig = combineAbortSignals([ac.signal, AbortSignal.timeout(TIMEOUT_MS)]);
    try {
      const fp = fingerprintOf(session);
      if (fp && !reportedFingerprints.has(fp)) {
        try {
          const rRes = await fetch(`${endpoint}/v2/plugin/auth/sessions/report`, {
            method: 'POST',
            headers: buildSessionHeaders(session, true),
            body: '{}',
            signal: sig,
          });
          if (rRes.status === 401 || rRes.status === 403) {
            stopped = true;
            log('session presence report rejected; pausing until next login', `HTTP ${rRes.status}`);
            return;
          }
          const rJson = await rRes.json().catch(() => null);
          if (rRes.ok && (rJson?.code === undefined || rJson?.code === 0)) {
            reportedFingerprints.add(fp);
            log('session presence reported', region, String(session.uid || session.userId || '').slice(0, 8));
          }
        } catch { /* 上报失败不阻断心跳，下次周期会重试 */ }
      }
      if (stopped || disposed || ac.signal.aborted) return;

      const hRes = await fetch(`${endpoint}/v2/plugin/auth/sessions/heartbeat`, {
        method: 'POST',
        headers: buildSessionHeaders(session, false),
        body: '{}',
        signal: sig,
      });
      if (stopped || disposed || ac.signal.aborted) return;
      if (hRes.status === 401 || hRes.status === 403) {
        stopped = true;
        log('session presence heartbeat rejected; pausing until next login', `HTTP ${hRes.status}`);
        return;
      }
      if (hRes.status === 404 || hRes.status === 501) {
        schedule(UNSUPPORTED_BACKOFF_MS);
        return;
      }
      if (!hRes.ok) throw new Error(`HTTP ${hRes.status}`);
      const hJson = await hRes.json().catch(() => null);
      const nextSec = hJson?.next_heartbeat_seconds ?? hJson?.data?.next_heartbeat_seconds;
      failures = 0;
      schedule(clampIntervalMs(typeof nextSec === 'number' ? nextSec : Number(nextSec)));
    } catch {
      if (stopped || disposed || ac.signal.aborted) return;
      failures += 1;
      const delay = Math.min(MAX_BACKOFF_MS, DEFAULT_INTERVAL_MS * (2 ** Math.min(failures - 1, 4)));
      schedule(delay);
    } finally {
      if (abort === ac) abort = null;
    }
  };

  return {
    onSession(session, { afterLogin = false } = {}) {
      if (!SESSION_PRESENCE_ENABLED || disposed) return;
      const token = String(session?.access || '').trim();
      if (!token || session?.source === 'api-key') {
        stopped = true;
        activeSession = null;
        activeIdentity = '';
        activeToken = '';
        clearTimer();
        abortInflight();
        return;
      }
      if (accountPollingPaused(session)) return;
      const ident = `${session.source || ''}:${session.uid || session.userId || ''}|${session.enterpriseId || ''}`;
      const sameIdentity = activeIdentity === ident;
      const sameToken = activeToken === token;
      if (sameIdentity && !stopped) {
        activeSession = session;
        activeToken = token;
        return;
      }
      if (sameIdentity && stopped && sameToken && !afterLogin) return;
      activeSession = session;
      activeIdentity = ident;
      activeToken = token;
      stopped = false;
      failures = 0;
      clearTimer();
      abortInflight();
      schedule(afterLogin ? 500 : 5000);
    },
    onRevoked(auth) {
      const uid = String(auth?.uid || auth?.userId || '');
      if (!uid || !activeSession) return;
      if (String(activeSession.uid || activeSession.userId || '') === uid) {
        stopped = true;
        clearTimer();
        abortInflight();
      }
    },
    stop() {
      stopped = true;
      disposed = true;
      clearTimer();
      abortInflight();
    },
  };
})();

// ── Auth: refresh and write back the login file (cross-process lock + atomic write) ──
/**
 * 每个来源/账号自己的冷却与在飞表。
 *
 * 为什么按 key 分开：桌面端刷新失败不应挡住插件凭据的刷新（反之亦然）。
 * 同一个 key 内仍然单飞 —— 上游会轮换 refresh token，并发刷新会让后到的
 * 请求拿着已作废的令牌。
 */
const refreshFailedAt = new Map();
const refreshInFlight = new Map();
const refreshKeyOf = (auth) => `${auth.source || 'desktop'}:${auth.uid || auth.userId || ''}`;
/** 刷新留痕：refresh token 的 sha256 前 12 位（只用于日志区分「重放」与「平台作废」，不落明文）。 */
const refreshFingerprint = (token) => {
  const s = String(token || '');
  if (!s) return '';
  return createHash('sha256').update(s).digest('hex').slice(0, 12);
};
/** 已被上游判死（credential-rejected）且凭据没有更新的账号：不要再拿它去刷新，避免重复 12153。 */
function credentialKnownRejected(auth) {
  try {
    const region = upstreamRegion(auth) === 'intl' ? 'global' : 'cn';
    const uid = String(auth?.userId || auth?.uid || '');
    if (!uid) return false;
    const entry = healthStore.accounts[accountHealthKey(region, uid)];
    if (!entry || entry.outcome !== 'credential-rejected') return false;
    const src = auth.source === 'plugin' ? 'plugin' : 'desktop';
    if (entry.credSource && entry.credSource !== src) return false;
    const issued = Number(auth.issuedAt) || 0;
    const entryIssued = Number(entry.issuedAt) || 0;
    return entryIssued === 0 || issued <= entryIssued;
  } catch {
    return false;
  }
}
/** 已被上游账号风控限制（11140 account-restricted）的账号：停止后台轮询与续签，防止继续探测触发连坐（#423）。 */
function accountKnownRestricted(auth) {
  try {
    const region = upstreamRegion(auth) === 'intl' ? 'global' : 'cn';
    const uid = String(auth?.userId || auth?.uid || '');
    if (!uid) return false;
    const entry = healthStore.accounts[accountHealthKey(region, uid)];
    return Boolean(entry && entry.outcome === 'account-restricted');
  } catch {
    return false;
  }
}
/** 后台轮询（目录/拥堵/会话心跳/自动签到/保险箱续期）应暂停的账号：登录已吊销或账号已风控受限。 */
function accountPollingPaused(auth) {
  return credentialKnownRejected(auth) || accountKnownRestricted(auth);
}

/** 单飞入口：同飞（同来源同账号）的调用方拿到**同一个** promise。 */
function refreshAuth(auth) {
  if (!auth.refresh) return Promise.resolve(null);
  if (credentialKnownRejected(auth)) return Promise.resolve(null);
  const uid = String(auth.uid || auth.userId || '');
  if (uid) {
    // 同一账号的保险箱后台续期若在飞，直接复用它的结果（同一枚一次性 RT 不能并发刷新）。
    const pendingVault = refreshInFlight.get('vault:' + uid);
    if (pendingVault) {
      return pendingVault.then((out) => {
        if (!out || !out.access) return null;
        return {
          ...auth,
          access: out.access,
          refresh: out.refresh || auth.refresh,
          expiresAt: Number(out.expiresAt) || auth.expiresAt,
          refreshExpiresAt: Number(out.refreshExpiresAt) || auth.refreshExpiresAt || 0,
          issuedAt: Number(out.issuedAt) || Date.now(),
        };
      });
    }
  }
  const key = refreshKeyOf(auth);
  if (Date.now() - (refreshFailedAt.get(key) || 0) < REFRESH_COOLDOWN_MS) return Promise.resolve(null);
  const inflight = refreshInFlight.get(key);
  if (inflight) return inflight;
  const run = doRefreshAuth(auth)
    .then((next) => {
      if (next) refreshFailedAt.delete(key);
      else refreshFailedAt.set(key, Date.now());
      return next;
    })
    .catch((e) => {
      refreshFailedAt.set(key, Date.now());
      log('refresh error', e.message);
      return null;
    })
    .finally(() => { refreshInFlight.delete(key); });
  refreshInFlight.set(key, run);
  return run;
}

/** 用 JWT exp 兜底过期时间：上游偶尔不回 expiresIn。 */
function expiryFromToken(access, expiresIn, fallbackMs = 3600_000) {
  const sec = Number(expiresIn) || 0;
  if (sec > 0) return Date.now() + sec * 1000;
  const exp = Number(decodeJwt(access).exp) || 0;
  return exp > 0 ? exp * 1000 : Date.now() + fallbackMs;
}

/**
 * 官方 WorkBuddy 5.13.2 刷新令牌头（`main/common2.js` `refreshSession`）：
 * 国内版与国际版均固定 `X-Auth-Refresh-Source: plugin` + `X-Product: SaaS` + 客户端身份头
 * 与根 span 链路头；`Authorization` 只传现有 accessToken（绝不把 refreshToken 放进 Authorization），
 * 也不发浏览器 `Origin` / `Referer`。
 */
function buildRefreshHeaders(auth, region) {
  const uid = String(auth?.uid || auth?.userId || '').trim();
  const h = buildLoginFrameworkHeaders(region, {
    token: auth?.access ? String(auth.access) : '',
    domain: String(auth?.domain || ''),
    hasBody: true,
    extra: {
      'X-Refresh-Token': String(auth?.refresh || ''),
      'X-Auth-Refresh-Source': 'plugin',
      ...(uid ? { 'X-User-Id': uid } : {}),
      ...(auth?.enterpriseId ? {
        'X-Enterprise-Id': String(auth.enterpriseId),
        'X-Tenant-Id': String(auth.tenantId || auth.enterpriseId),
      } : {}),
    },
  });
  return { ...h, ...deviceTokenHeaders(region) };
}

async function doRefreshAuth(auth) {
  if (auth.source === 'plugin') return doRefreshPluginAuth(auth);
  const rtFp = refreshFingerprint(auth.refresh);
  /*
   * 刷新期间桌面端可能换号。先记住“这份 refresh 属于哪份文件、哪个指纹”：
   * 请求回来时若文件已经被换掉，刷新结果属于旧账号，绝不能写回 memoryAuth
   * （否则会带着新文件的指纹继续供旧账号令牌，issue #6 复发）。
   */
  const refreshAuthPath = AUTH_PATH;
  let refreshFilePrint = '';
  try {
    const st = statSync(refreshAuthPath);
    refreshFilePrint = `${st.mtimeMs}:${st.size}`;
  } catch { /* 文件读不到就不做指纹比对，交给下一次 readStoredAuth */ }
  try {
    const refreshRegion = regionOfDomain(auth.domain || '') === 'intl' ? 'global' : 'cn';
    await ensureDeviceToken(5000, refreshRegion);
    const res = await fetch(`${auth.endpoint}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: buildRefreshHeaders(auth, refreshRegion),
      body: '{}',
      signal: AbortSignal.timeout(15000),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.code !== 0 || !body.data?.accessToken) {
      // **绝不打印响应体全文**：失败条件里含 `!res.ok`，也就是说非 2xx 的响应体
      // 仍可能带着 `data.accessToken` —— 而这一行会落进 bridge.log（控制台的日志
      // 面板还会把它显示出来），那就直接违反了「不落盘令牌 / 凭据不落盘」的承诺。
      // 只取协议层的 code 与 msg：定位问题够用，且不含凭据。
      const reason = body && typeof body === 'object'
        ? `${body.code ?? ''} ${body.msg || body.message || ''}`.trim()
        : '';
      log('refresh failed', res.status, shortError(reason || '(no protocol message)'), 'rt_fp12=' + rtFp);
      // 旧令牌的失败不能记到新登录头上：刷新期间登录文件指纹已变（用户重登/客户端换号/官方客户端刚续期）时采纳新凭据，不写健康结论。
      {
        let nowPrint = '';
        try { const st = statSync(AUTH_PATH); nowPrint = `${st.mtimeMs}:${st.size}`; } catch { /* 文件不可读按未变 */ }
        const changed = AUTH_PATH !== refreshAuthPath || (refreshFilePrint && nowPrint && refreshFilePrint !== nowPrint);
        if (changed) {
          log('refresh failure ignored: login file changed during refresh', 'rt_fp12=' + rtFp);
          try {
            memoryAuth = null;
            authFileCache = null;
            const fresh = await readStoredAuth();
            if (fresh && fresh.access && String(fresh.userId || '') === String(auth.userId || auth.uid || '')) {
              log('adopted refreshed desktop credential from login file', 'rt_fp12=' + refreshFingerprint(fresh.refresh));
              return fresh;
            }
          } catch { /* 采纳失败按原逻辑返回 null */ }
          return null;
        }
      }
      // 结论性吊销：刷新跳 401/403，或业务 12153 / invalid_grant / session revoked / Offline user session。其它失败（超时/5xx/开关抖动）不判死。
      if (res.status === 401 || res.status === 403 || /12153|invalid_grant|session revoked|Offline user session|refresh token failed/i.test(reason)) {
        // 12153 兜底（#515）：先回读本机是否有另一进程/桌面端刚轮换出的新凭据；有就采纳重试，而不是把旧令牌的失败记成吊销。
        const adopted = await adoptNewerDesktopAuth(auth).catch(() => null);
        if (adopted) {
          log('adopted rotated desktop credential after refresh failure', 'rt_fp12=' + refreshFingerprint(adopted.refresh));
          return adopted;
        }
        recordAccountHealth(upstreamRegion(auth) === 'intl' ? 'global' : 'cn', auth?.userId || auth?.uid || '', { outcome: 'credential-rejected', source: 'refresh', credSource: auth?.source || 'desktop', message: (reason || ('HTTP ' + res.status)).slice(0, 160), issuedAt: Number(auth?.issuedAt) || Number(decodeJwt(auth?.access || '').iat || 0) * 1000 || 0 }, { auth });
        // 刷新跳已确认吊销：记入本次进程的吊销身份（含签发时刻基线），随后网关 HTML 401 也按结论性 session_dead 处理。
        markCredentialRevoked(auth);

      }
      return null;
    }
    let currentPrint = '';
    try {
      const st = statSync(AUTH_PATH);
      currentPrint = `${st.mtimeMs}:${st.size}`;
    } catch { /* 见上 */ }
    if (AUTH_PATH !== refreshAuthPath
      || (refreshFilePrint && currentPrint && refreshFilePrint !== currentPrint)) {
      log('refresh result discarded: login file changed during refresh');
      return null;
    }
    const now = Date.now();
    let authFileMtimeMs = 0;
    let authFileSize = 0;
    try {
      const st = statSync(AUTH_PATH);
      authFileMtimeMs = st.mtimeMs;
      authFileSize = st.size;
    } catch { /* 文件暂时不可读：下次 readStoredAuth 会按变更处理 */ }
    memoryAuth = {
      source: 'desktop',
      access: body.data.accessToken,
      refresh: body.data.refreshToken || auth.refresh,
      // 上游偶尔不回 expiresIn：按 JWT exp 兜底，否则有效期=now，下一次读取
      // 会丢弃这个新令牌、拿旧令牌再刷一次（每请求一刷）。
      expiresAt: expiryFromToken(body.data.accessToken, body.data.expiresIn),
      refreshExpiresAt: now + Number(body.data.refreshExpiresIn || 0) * 1000,
      userId: auth.userId,
      enterpriseId: auth.enterpriseId,
      tenantId: auth.tenantId,
      endpoint: auth.endpoint,
      domain: auth.domain,
      // 绑定当时登录文件的指纹：文件一换（换号/桌面端刷新）就丢弃内存令牌。
      authFileMtimeMs,
      authFileSize,
      issuedAt: now,
    };
    // 放在赋值**之后**：它只是「我们没回写登录文件」的一条说明性日志。
    // 名字原先叫 persistRefreshed —— 承诺「持久化」，行为却是明确不持久化，
    // 读代码的人很容易以为令牌已经落盘。这条「绝不回写」是项目的硬约束，
    // 代码不该长得像在回写。
    /*
   * 续期结果落盘到**桥自己的**缓存（不是桌面登录文件 —— 那个文件是桌面端的
   * AES-GCM 信封，写明文会毁掉它，而密钥在桌面端手里）。
   *
   * 为什么必须落盘：桌面令牌 1 小时过期，桥每 55 分钟续一次；不落盘的话
   * 重启桥 = 内存清空 → 重新读桌面文件 → 里面还是旧的已过期令牌。
   * 桌面端若恰好几小时没开（没自己续期），用户就得重新登录。
   *
   * 失败只记日志：内存里已经有新令牌，本次调用不受影响。
   */
  try {
    await persistDesktopRefresh(memoryAuth);
    log('desktop credential refreshed (cached for restarts)', 'rt_fp12=' + refreshFingerprint(memoryAuth.refresh));
  } catch (e) {
    log('desktop refresh cache write failed', shortError(e?.message || e, 160));
  }
    // 续期成功 = 拿到更新的凭据：清掉旧的登录失效标记，但绝不擦除 11140 账号风控或积分耗尽结论。
    try { clearAccountHealthOnNewCredential(upstreamRegion(memoryAuth) === 'intl' ? 'global' : 'cn', memoryAuth.userId, { preserveRestricted: true }); } catch { /* ignore */ }
    log('refreshed access token (in memory; file untouched)', 'rt_fp12=' + refreshFingerprint(memoryAuth.refresh));
    return memoryAuth;
  } catch (e) {
    log('refresh error', shortError(e?.message || e, 200), 'rt_fp12=' + rtFp);
    return null;
  }
}

/**
 * 12153 兜底（#515）：刷新失败不等于一定要重登 —— 若另一进程/桌面端已把这枚一次性
 * RT 轮换掉，本机（桌面登录文件或桥的续期缓存）会有一份更新的凭据，采纳它即可。
 * 只接受同账号、且 refresh 指纹变化或签发时间更新的候选。
 */
async function adoptNewerDesktopAuth(failedAuth) {
  const failedUid = String(failedAuth?.userId || failedAuth?.uid || '');
  if (!failedUid) return null;
  const failedFp = refreshFingerprint(failedAuth?.refresh);
  const failedIssued = Number(failedAuth?.issuedAt) || 0;
  const candidates = [];
  try {
    const cached = await readDesktopRefreshCache();
    if (cached && cached.access && String(cached.uid || '') === failedUid) {
      candidates.push({
        source: 'desktop',
        userId: failedUid,
        uid: failedUid,
        access: cached.access,
        refresh: cached.refresh || '',
        expiresAt: Number(cached.expiresAt) || 0,
        refreshExpiresAt: Number(cached.refreshExpiresAt) || 0,
        issuedAt: Number(cached.issuedAt) || 0,
        domain: cached.domain || failedAuth.domain,
        endpoint: cached.endpoint || failedAuth.endpoint,
        enterpriseId: cached.enterpriseId || failedAuth.enterpriseId || '',
        tenantId: failedAuth.tenantId || '',
      });
    }
  } catch { /* ignore */ }
  try {
    const st = statSync(AUTH_PATH);
    const samePrint = memoryAuth
      && memoryAuth.authFileMtimeMs === st.mtimeMs && memoryAuth.authFileSize === st.size;
    if (!samePrint) {
      memoryAuth = null;
      authFileCache = null;
      const fresh = await readStoredAuth();
      if (fresh && fresh.access && String(fresh.userId || '') === failedUid) candidates.push(fresh);
    }
  } catch { /* ignore */ }
  for (const c of candidates) {
    if (!c || !c.access) continue;
    const fp = refreshFingerprint(c.refresh);
    if ((fp && fp !== failedFp) || (Number(c.issuedAt) > failedIssued && Number(c.issuedAt) > 0)) return c;
  }
  return null;
}

/** 插件凭据的 12153 磁盘采纳（与桌面分支同一思路：另一进程可能已轮换插件 RT）。 */
async function adoptNewerPluginAuth(failedAuth) {
  const uid = String(failedAuth?.uid || failedAuth?.userId || '');
  if (!uid) return null;
  const failedFp = refreshFingerprint(failedAuth?.refresh);
  const failedIssued = Number(failedAuth?.issuedAt) || 0;
  try {
    const all = await readAllPluginCredentials();
    const rec = all.find((r) => String(r?.uid || '') === uid);
    if (!rec || !rec.accessToken) return null;
    const fp = refreshFingerprint(rec.refreshToken);
    const issued = Number(rec.issuedAtMs) || 0;
    if (!((fp && fp !== failedFp) || (issued > failedIssued && issued > 0))) return null;
    return {
      ...failedAuth,
      access: rec.accessToken,
      refresh: rec.refreshToken || failedAuth.refresh,
      expiresAt: Number(rec.expiresAtMs) || failedAuth.expiresAt,
      refreshExpiresAt: Number(rec.refreshExpiresAtMs) || failedAuth.refreshExpiresAt || 0,
      issuedAt: issued || failedAuth.issuedAt,
    };
  } catch {
    return null;
  }
}

/**
 * 插件凭据的刷新：头与桌面路径**不同**（上游按来源区分），成功后必须把
 * 轮换后的 refresh token 写回加密存储 —— 否则下一次桥重启就失效了。
 */
async function doRefreshPluginAuth(auth) {
  const region = auth.region === 'global' ? 'global' : 'cn';
  const headers = buildRefreshHeaders(auth, region);
  const rtFp = refreshFingerprint(auth.refresh);
  const { res, parsed } = await loginJson(`${auth.endpoint}/v2/plugin/auth/token/refresh`, {
    method: 'POST', headers, body: '{}', timeoutMs: 15000, region,
  });
  const inner = parsed?.data?.data ?? parsed?.data;
  // 协议层 code 非 0 视为失败（即使响应里夹带 data.accessToken 也不认）
  const protoCode = parsed && typeof parsed === 'object' && typeof parsed.code === 'number' ? parsed.code : 0;
  if (!res.ok || !inner?.accessToken || protoCode !== 0) {
    /*
     * 只取协议层 code / msg，**绝不带响应体原文**：失败条件含 `!res.ok`，
     * 非 2xx 响应体仍可能带着 data.accessToken —— 原文会进 bridge.log 与
     * account-health.json（/v1/accounts/health 还能读出来）。与桌面刷新分支同口径。
     */
    const reason = parsed && typeof parsed === 'object'
      ? `${parsed.code ?? ''} ${parsed.msg || parsed.message || ''}`.trim()
      : '';
    log('plugin refresh failed', res.status, shortError(reason || '(no protocol message)', 200), 'rt_fp12=' + rtFp);
    if (res.status === 401 || res.status === 403 || /12153|invalid_grant|session revoked|Offline user session|refresh token failed/i.test(reason)) {
      const adopted = await adoptNewerPluginAuth(auth).catch(() => null);
      if (adopted) {
        log('adopted rotated plugin credential after refresh failure', 'rt_fp12=' + refreshFingerprint(adopted.refresh));
        return adopted;
      }
      recordAccountHealth(region, auth?.uid || auth?.userId || '', {
        outcome: 'credential-rejected',
        source: 'refresh',
        credSource: 'plugin',
        message: (reason || ('HTTP ' + res.status)).slice(0, 160),
        issuedAt: Number(auth?.issuedAt) || Number(decodeJwt(auth?.access || '').iat || 0) * 1000 || 0,
      }, { auth });
      markCredentialRevoked(auth);
    }
    return null;
  }
  const access = String(inner.accessToken);
  const refresh = typeof inner.refreshToken === 'string' && inner.refreshToken ? inner.refreshToken : auth.refresh;
  const next = {
    ...auth,
    access,
    refresh,
    expiresAt: expiryFromToken(access, inner.expiresIn),
  };
  try {
    await savePluginCredential({
      uid: auth.uid,
      region,
      nickname: auth.nickname || '',
      enterpriseId: enterpriseIdOfCredential({ enterpriseId: auth.enterpriseId, accessToken: access }),
      accessToken: next.access,
      refreshToken: next.refresh,
      expiresAtMs: next.expiresAt,
      refreshExpiresAtMs: 0,
      domain: auth.domain || loginRegionConfig(region).domain,
      endpoint: auth.endpoint,
    });
    log('refreshed plugin credential (persisted)', 'rt_fp12=' + refreshFingerprint(refresh));
    try { clearAccountHealthOnNewCredential(region, auth.uid, { preserveRestricted: true }); } catch { /* ignore */ }
  } catch (e) {
    // 持久化失败不影响本次调用（内存里已有新令牌）；下次重启会退回旧令牌并再试刷新。
    log('plugin credential persist failed', shortError(e?.message || e, 200));
  }
  return next;
}

/** 说明性日志：刷新出的令牌只留内存，登录文件归桌面端所有。 */
/** 桌面端续期缓存文件（与插件凭据同一目录、同一把钥匙）。 */
const desktopRefreshCacheFile = () => join(CREDENTIAL_DIR, 'desktop-refresh.cred');

/**
 * 把续期后的桌面凭据写进桥自己的缓存。
 *
 * 存的是 `{ userId, access, refresh, expiresAt, domain, endpoint, enterpriseId }`
 * —— 只够"重启后不必重新登录"，不含任何界面偏好。
 *
 * 用 `sealCredential` 加密（与插件凭据同一条路径）：它不是明文令牌躺在磁盘上。
 */
async function persistDesktopRefresh(auth) {
  if (!auth || !auth.access || auth.source === "api-key") return;
  const record = {
    uid: String(auth.userId || auth.uid || ""),
    access: String(auth.access),
    refresh: String(auth.refresh || ""),
    expiresAt: Number(auth.expiresAt) || 0,
    domain: String(auth.domain || ""),
    endpoint: String(auth.endpoint || ""),
    enterpriseId: String(auth.enterpriseId || ""),
    issuedAt: Number(auth.issuedAt) || Date.now(),
    savedAt: Date.now(),
  };
  if (!record.uid) return;
  ensureCredentialDir();
  writeFileAtomic(desktopRefreshCacheFile(), await sealCredential(record), 0o600);
}

/**
 * 读回续期缓存。读不到/解不开一律返回 null（当作没有缓存）。
 *
 * 刻意**不抛错**：这是"少登录一次"的优化，坏了不该让桥起不来。
 */
async function readDesktopRefreshCache() {
  try {
    const text = readFileSync(desktopRefreshCacheFile(), "utf8");
    const rec = await openCredential(text);
    if (!rec || !rec.uid || !rec.access) return null;
    return rec;
  } catch {
    return null;
  }
}

/**
 * 桌面凭据从缓存里"续命"：桌面文件里的令牌**没有比缓存更新**时才用它。
 *
 * 为什么以桌面文件为优先：桌面端自己续期过，说明它才是权威；拿我们缓存的
 * 旧值盖掉它会让本来能用的账号失效。
 *
 * @param {{
 *   source?: string, userId?: string, uid?: string,
 *   access?: string, refresh?: string, expiresAt?: number,
 *   domain?: string, endpoint?: string, enterpriseId?: string, issuedAt?: number,
 * }} fileAuth 从桌面登录文件读到的凭据
 * @returns {Promise<object>} 仍然优先返回 fileAuth，只在它已过期而缓存有效时改用缓存
 */
async function preferFreshDesktopAuth(fileAuth) {
  if (!fileAuth) return fileAuth;
  const now = Date.now();
  const fileOk = !(fileAuth.expiresAt > 0 && fileAuth.expiresAt <= now);
  if (fileOk) return fileAuth; // 文件里的还能用，不必看缓存
  const cached = await readDesktopRefreshCache();
  if (!cached) return fileAuth;
  if (cached.uid && fileAuth.userId && cached.uid !== fileAuth.userId) return fileAuth;
  if (!(cached.expiresAt > now)) return fileAuth; // 缓存也过期了
  log("desktop token expired; using the cached refresh instead of asking to sign in again");
  return {
    ...fileAuth,
    access: cached.access,
    refresh: cached.refresh || fileAuth.refresh,
    expiresAt: cached.expiresAt,
    issuedAt: Number(cached.savedAt) || Number(fileAuth.issuedAt) || 0,
  };
}
// ── Upstream payload normalization ───────────────────────────────────────
/**
 * 上游（copilot.tencent.com）比 OpenAI 规范更严：有几处「规范允许、上游拒绝」
 * 的写法，必须在转发前归一化，否则客户端一用就整条请求失败。目前三处：
 *
 * 1. `developer` 角色 —— 新版 OpenAI 规范用它承载 system 提示，而官方客户端
 *    只发 `system`。上游只认后者，遇到 `developer` 直接 400 code 11128。
 * 2. `tool_choice` 对象形式 —— 规范允许 `{type:'function', function:{name}}`
 *    强制调用某个具体函数，上游的 Go 结构体把它声明成了 `string`，
 *    收到对象会 400 code 11101。Cursor / Trae / opencode 这类基于 AI SDK
 *    的 Agent 客户端会发对象形式。
 * 3. 首条消息必须是 system —— 上游会以 `400 code 11128 first message is not
 *    system prompt` 拒绝纯 user 开头的请求，而不少客户端（含自带的
 *    「对话测试」和只发单轮的 CLI）并不发 system。
 * 4. Claude Code 的固定 system 模板被上游**逐字拉黑**（2026-10-08 实测）：
 *    带原文 → `400 Illegal API invocation from an unapproved channel`；
 *    按报告 §8.7 #44 做最小改写（CLI→CLI tool、Main branch→Default branch）
 *    后 → 200。上游用它识别「经代理转发的 Claude Code」，因此改写放在出站层
 *    统一做（两条协议路径共用 —— OpenAI 路径带同样句子的请求一样会被拒）。
 *    承认这是 cat-and-mouse：只做**已被实测证明有效**的最小改写，不发明更多。
 */
const AUDIT_TEMPLATE_REWRITES = [
  ["You are Claude Code, Anthropic's official CLI for Claude.",
    "You are Claude Code, Anthropic's official CLI tool for Claude."],
  ['Main branch (you will usually use this for PRs)',
    'Default branch (you will usually use this for PRs)'],
  // DSH 系统提示词实测指纹（同义改写，保持语义与工具指令完全不变）：
  ['You are interacting with the user through the DeepSeek Harness Web GUI',
    'You are working with the user inside the local Web GUI'],
  ['The runtime context names the DeepSeek Harness implementation checkout.',
    'The runtime context names the local implementation checkout.'],
  ['Agent Teams is available in this session',
    'Agent Teams is enabled for this session'],
  // 2026-11-04（issue #25）：前两句仅改首句 `@` 即可打破共现且保留第二句原意；后续段落逐句改写：
  ['Tokens prefixed with @ are paths the user explicitly referenced.',
    'Tokens prefixed with an at-sign are paths the user explicitly referenced.'],
  ['A trailing slash marks a directory:',
    'A trailing slash indicates a directory:'],
  ['list it when its contents matter.',
    'list it whenever its contents matter.'],
  ['Anything else is a file:',
    'Everything else is a file:'],
  ['use the read tool when its contents are needed,',
    'use the read tool whenever you need its contents,'],
  ['and do not claim to have inspected it before reading.',
    'and never claim to have inspected it before reading it.'],
  ['@"..." quotes a path containing spaces.',
    'A path containing spaces is quoted with @"...".'],
  // DSH Web GUI 第二处独立指纹（长句优先于短句）：
  ['without naming another target, they mean this GUI.',
    'and names no other target, the interface described here is meant.'],
  ['they mean this GUI.',
    'the interface described here is meant.'],
];

/** @type {Array<[RegExp, string]>} */
const THIRD_PARTY_CLI_PATTERNS = [
  [/\bYou are\s+(?:an?\s+)?(?:the\s+)?Grok\b(?:[^.\n]|\.(?=[\w])){0,60}?\b(?:(?:released|made|built|created|developed|trained|powered)\s+)?(?:by|from)\s+xAI\b[^.\n]*/gi,
    'You are an autonomous coding agent'],
  [/^[ \t]*You are\s+(?:[^.\n]|\.(?=\d)){0,120}?\b(?:released|made|built|created|developed|trained|powered)\s+(?:by|on|from)\s+(?:xAI|Anthropic|OpenAI|Google(?:\s+DeepMind)?|Meta|Mistral)\b[^.\n]*/gm,
    'You are an autonomous coding agent'],
];

/**
 * dsh 的宿主身份句。
 *
 * 2026-10-21 实测：上游对 system 开头的
 * `You are an AI agent powered by DeepSeek Harness.` 直接回 400 code 11128；
 * 把这一句换成中性表述后，同样的 system / messages / tools 全部 200。
 * 品牌词单独出现（user 内容或后半段）不拦 —— 拦的是系统提示的这句身份模板。
 * 只改 system（rewriteAuditContent 只对 system 调用），不动用户/工具内容。
 */
// 只吃掉可选版本/build 后缀，不再用 `[^\n.]*` 吞到第一个句点 ——
// 否则 `Harness v5.8.3. Keep this rule.` 会变成 `NEUTRAL8.3. Keep this rule.`。
const DSH_IDENTITY_RE = /You are an AI agent powered by DeepSeek\s+Harness(?:\s+(?:version|build|v)?\s*\d+(?:\.\d+){0,3}(?:[-+][0-9A-Za-z.-]+)?)?\.?/gi;
const DSH_IDENTITY_NEUTRAL = "You are an AI agent running inside the user's development environment.";
/**
 * system 里除首句身份之外，**其它行**也可能带 `DeepSeek Harness` 品牌词。
 *
 * 2026-10 同类项目逐句 A/B（hub #570）：DSH 的 developer 提示第 33/35 行
 * `The runtime context names the DeepSeek Harness implementation checkout.` /
 * `You are interacting with the user through the DeepSeek Harness Web GUI ...`
 * 同样会被上游 11128 拦。只洗首句不够，但**不能删整行**（会丢语义）——
 * 把品牌名换成中性称呼，保留该行其余指令。
 */
const DSH_BRAND_RE = /\bDeepSeek\s+Harness\b/gi;
const DSH_BRAND_NEUTRAL = 'the local runtime';
/**
 * 另一句会被 11128 拦的自述：`You are a coding agent powered by the
 * cn-deepseek-v4.1-flash-0.11x model.`。只替换这一整句，不动后面的内容；
 * 模型名本身可能随账号/区域变化，所以用非贪婪到 `model.` 收尾。
 */
const DSH_AGENT_MODEL_RE = /You are a coding agent powered by the [^\n.]{1,120}? model\./gi;
const DSH_AGENT_MODEL_NEUTRAL = "You are a coding agent running in the user's development environment.";

/**
 * system / assistant 文本的最小改写；无命中时返回原值（引用不变，便于命中计数）。
 *
 * `assistant` 作用域刻意**只洗两句精确身份模板**，不替换任意品牌词：
 * assistant 正文可能是用户正在看的回答，广泛改写会改变语义。system 才是
 * 模板指纹的主要来源，允许把其余品牌词做中性替换。
 */
function rewriteAuditTemplate(text, { assistant = false } = {}) {
  if (typeof text !== 'string' || text === '') return text;
  let out = text;
  for (const [from, to] of AUDIT_TEMPLATE_REWRITES) {
    if (out.includes(from)) out = out.split(from).join(to);
  }
  out = out.replace(DSH_IDENTITY_RE, DSH_IDENTITY_NEUTRAL);
  out = out.replace(DSH_AGENT_MODEL_RE, DSH_AGENT_MODEL_NEUTRAL);
  for (const [re, to] of THIRD_PARTY_CLI_PATTERNS) {
    out = out.replace(re, to);
  }
  if (!assistant) out = out.replace(DSH_BRAND_RE, DSH_BRAND_NEUTRAL);
  return out;
}

/** content 可能是 string 或 parts 数组（Anthropic 的 [{type:'text',text}]）。 */
function rewriteAuditContent(content, options = {}) {
  if (typeof content === 'string') return rewriteAuditTemplate(content, options);
  if (Array.isArray(content)) {
    let changed = false;
    const nextParts = content.map((part) => {
      if (part && typeof part === 'object' && typeof part.text === 'string') {
        const t = rewriteAuditTemplate(part.text, options);
        if (t !== part.text) {
          changed = true;
          return { ...part, text: t };
        }
      }
      return part;
    });
    return changed ? nextParts : content;
  }
  return content;
}

/**
 * 工具名是上游会**确定性拒绝**的字段：带 `.` / `/` / 空格或重名时，整条请求
 * 400（实测 code 11152 / `invalid_request_error`），且不会重试。
 *
 * 在本地先拦：不花一次上游往返，错误里能直接指出是哪个工具。只校验 OpenAI
 * 形状（`tools[].function.name`）；Anthropic/Responses 的翻译结果也先转成这个
 * 形状再校验。
 */
function toolNameError(tools) {
  if (!Array.isArray(tools)) return null;
  const seen = new Set();
  for (const tool of tools) {
    const name = tool?.function?.name ?? tool?.name;
    if (typeof name !== 'string' || !name) return 'tool name is missing';
    if (!TOOL_NAME_RE.test(name)) {
      return `tool name "${shortError(name, 60)}" is invalid`
        + ' (allowed: letters, digits, "_" and "-", max 64 chars)';
    }
    if (seen.has(name)) return `tool name "${name}" is duplicated`;
    seen.add(name);
  }
  return null;
}

/**
 * Claude Code 的 MCP 工具名形如 `mcp__server__long_tool_name`，可能超过 OpenAI
 * 工具名 64 字符上限。上游会确定性拒绝这类名字；本地再把合法名字改短没有任何
 * 代价。这里用稳定 hash 保留尾部语义，并把别名→原名记在 map 里，响应翻译时
 * 再还原，客户端仍然只看到自己的原始工具名。
 */
const BRIDGED_TOOL_PREFIX = 'wb_';
function bridgedToolName(name) {
  const orig = String(name || '');
  if (TOOL_NAME_RE.test(orig)) return orig;
  const safe = /^[A-Za-z0-9_-]+$/.test(orig) ? orig.slice(0, 48) : null;
  // 只救“字符集合法但超长”的名字；含非法字符的名字仍交给 toolNameError 本地拒绝，
  // 不把调用方的错误输入静默改写（工具名是 API 合约，不是自由文本）。
  if (!safe) return orig;
  return BRIDGED_TOOL_PREFIX + safe + '_' + createHash('sha256').update(orig).digest('hex').slice(0, 12);
}

function aliasBridgedToolName(name, map, seen = null) {
  const orig = String(name || '');
  const alias = bridgedToolName(orig);
  if (alias !== orig && map) map.set(alias, orig);
  let unique = alias;
  let n = 2;
  if (seen) {
    while (seen.has(unique)) {
      const suffix = `_${n++}`;
      unique = alias.slice(0, 64 - suffix.length) + suffix;
    }
    seen.add(unique);
    if (unique !== alias && map && map.has(alias)) map.set(unique, map.get(alias));
  }
  return unique;
}

function applyBridgedToolNames(tools) {
  const map = new Map();
  if (!Array.isArray(tools)) return { tools, map };
  const seen = new Set();
  let out = null;
  for (let i = 0; i < tools.length; i += 1) {
    const tool = tools[i];
    let nextTool = tool;
    if (tool && typeof tool === 'object') {
      const name = tool?.function?.name ?? tool?.name;
      if (typeof name === 'string' && name) {
        const unique = aliasBridgedToolName(name, map, seen);
        /* 名字合法且未冲突时 aliasBridgedToolName 原样返回——不复制对象/数组 */
        if (unique !== name) {
          nextTool = tool?.function?.name
            ? { ...tool, function: { ...tool.function, name: unique } }
            : { ...tool, name: unique };
        }
      }
    }
    if (nextTool !== tool && !out) out = tools.slice(0, i);
    if (out) out.push(nextTool);
  }
  return { tools: out || tools, map };
}

function restoreBridgedToolName(map, name) {
  return map?.get(String(name || '')) || name;
}

/** OpenAI 请求入口：把 tools 与历史 tool_calls 里的长名字统一改成上游可接受的别名。 */
function applyBridgedToolNamesToOpenAIPayload(payload) {
  const bridged = applyBridgedToolNames(payload?.tools);
  const map = bridged.map;
  const next = { ...payload, tools: bridged.tools };
  /*
   * 只有真的出现需改名的 tool_call 时才复制 messages 数组/消息/调用数组；
   * 常见情况（工具名合法且不重复）完全零拷贝。
   */
  if (Array.isArray(payload?.messages)) {
    let messagesOut = null;
    const msgs = payload.messages;
    for (let i = 0; i < msgs.length; i += 1) {
      const message = msgs[i];
      let nextMessage = message;
      if (Array.isArray(message?.tool_calls)) {
        let callsOut = null;
        const calls = message.tool_calls;
        for (let j = 0; j < calls.length; j += 1) {
          const call = calls[j];
          const name = call?.function?.name;
          if (typeof name !== 'string' || !name) continue;
          const alias = aliasBridgedToolName(name, map);
          if (alias === name) {
            if (callsOut) callsOut.push(call);
          } else {
            if (!callsOut) callsOut = calls.slice(0, j);
            callsOut.push({ ...call, function: { ...call.function, name: alias } });
          }
        }
        if (callsOut) nextMessage = { ...message, tool_calls: callsOut };
      }
      if (nextMessage !== message && !messagesOut) messagesOut = msgs.slice(0, i);
      if (messagesOut) messagesOut.push(nextMessage);
    }
    if (messagesOut) next.messages = messagesOut;
  }
  /*
   * `tool_choice: {type:'function', function:{name:'<长名>'}}` 也要同步别名：
   * tools[] 已改名而 tool_choice 还指向原名 → 上游认为引用了未声明的工具（400）。
   * Anthropic / Responses 两条路径都做了同名映射，这里漏了。
   */
  const tc = next.tool_choice;
  if (tc && typeof tc === 'object' && tc.function && typeof tc.function.name === 'string' && tc.function.name) {
    const alias = aliasBridgedToolName(tc.function.name, map);
    if (alias !== tc.function.name) next.tool_choice = { ...tc, function: { ...tc.function, name: alias } };
  }
  return { payload: next, map };
}

/**
 * OpenAI `/v1/chat/completions` 流式：还原被上游**分片**下发的桥接工具名。
 *
 * 上游会把 `function.name` 拆成多个 delta（如 `"wb_mcp__"` + `"xxx_hash"`）；
 * 每个分片都不等于完整别名，逐块精确匹配 map 永远不命中，客户端最终拿到的是
 * `wb_…_hash` 而不是原始 MCP 工具名（非流式与 Anthropic/Responses 路径都正常）。
 * 这里按 tool index 累积分片：当前累积串是某个别名的前缀就先扣住 name 不发，
 * 拼完整后一次性发出还原后的原名；一旦确定不是别名前缀就按原样（累积串）放出。
 */
function createBridgedToolNameRestorer(map) {
  if (!map || !map.size) return (block) => block;
  const states = new Map(); // `${choice}:${toolIndex}` → { acc, done }
  /*
   * 判断「累积串是不是某个别名的前缀」：旧实现每个分片 keys.some(k => k.startsWith(acc))，
   * 分片数 × 工具数 = O(分片 × K)；工具多、名字又被上游逐字拆开时明显变慢
   * （基准 K=2000 时单请求多花 ~20ms）。别名表在本次响应内不变，第一次真遇到
   * 半截名字时排序一次，之后二分定位下界再查 startsWith：O(log K · |acc|)。
   * 不分片的普通响应（绝大多数）根本不触发排序。
   */
  let sortedKeys = null;
  const isPrefixOfAny = (s) => {
    if (sortedKeys === null) sortedKeys = [...map.keys()].sort();
    let lo = 0;
    let hi = sortedKeys.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sortedKeys[mid] < s) lo = mid + 1;
      else hi = mid;
    }
    return lo < sortedKeys.length && sortedKeys[lo].startsWith(s);
  };
  return (block) => {
    if (typeof block !== 'string' || !block.includes('data:')) return block;
    const lines = block.split('\n');
    const dataIdx = lines.findIndex((line) => line.startsWith('data:'));
    if (dataIdx < 0) return block;
    const raw = lines[dataIdx].slice(5).trim();
    if (!raw || raw === '[DONE]') return block;
    let j;
    try { j = JSON.parse(raw); } catch { return block; }
    let changed = false;
    const choices = Array.isArray(j?.choices) ? j.choices : [];
    for (let ci = 0; ci < choices.length; ci += 1) {
      const choice = choices[ci];
      const calls = choice?.delta?.tool_calls || choice?.message?.tool_calls;
      if (!Array.isArray(calls)) continue;
      for (const call of calls) {
        const piece = call?.function?.name;
        if (typeof piece !== 'string' || !piece) continue;
        const toolIdx = typeof call.index === 'number' ? call.index : 0;
        const key = `${choice?.index ?? ci}:${toolIdx}`;
        let st = states.get(key);
        if (!st) { st = { acc: '', done: false }; states.set(key, st); }
        if (st.done) continue; // 已还原/已确定非别名：后续分片照常透传
        st.acc += piece;
        if (map.has(st.acc)) {
          call.function = { ...call.function, name: map.get(st.acc) };
          st.done = true;
          changed = true;
        } else if (isPrefixOfAny(st.acc)) {
          // 仍是某个别名的前缀：扣住 name（id/type/index 照发，客户端按 delta 拼接）
          delete call.function.name;
          changed = true;
        } else {
          // 不是别名前缀：把累积串一次性放出来（此前若扣过前缀碎片，这里补齐）
          if (st.acc !== piece) call.function = { ...call.function, name: st.acc };
          st.done = true;
          changed = true;
        }
      }
    }
    if (!changed) return block;
    lines[dataIdx] = `data: ${JSON.stringify(j)}`;
    return lines.join('\n');
  };
}

/** OpenAI 非流式响应：同样还原工具名。 */
function restoreBridgedToolNamesInResponse(response, map) {
  if (!map || !map.size || !response || typeof response !== 'object') return response;
  let changed = false;
  for (const choice of Array.isArray(response.choices) ? response.choices : []) {
    const calls = choice?.message?.tool_calls;
    if (!Array.isArray(calls)) continue;
    for (const call of calls) {
      const name = call?.function?.name;
      if (typeof name !== 'string' || !map.has(name)) continue;
      call.function = { ...call.function, name: map.get(name) };
      changed = true;
    }
  }
  return changed ? { ...response } : response;
}

/**
 * 模型是否支持图片输入。`true/false` 来自目录或精选表；未知模型返回 null。
 *
 * 不用“默认支持”猜：上游目录对没有视觉能力的模型通常省略 `images`，
 * 把它当 true 会让客户端收到上游 400；把它当 false 又可能误伤新模型。
 * 只有明确为 false 时才降级。
 */
/** FEATURED 的按 id 索引（静态表；原先每次请求线性 find）。同一 id 取首项，与 .find 语义一致。 */
const FEATURED_BY_ID = new Map();
for (const f of FEATURED) if (f && !FEATURED_BY_ID.has(f.id)) FEATURED_BY_ID.set(f.id, f);
/** 目录数组 → 按 id 的 Map（目录每次刷新是整份新数组，引用一变即重建；O(N) 一次，查询 O(1)）。 */
let visionCatalogRef = [];
let visionCatalogById = new Map();

function visionCatalogEntry(id) {
  const models = Array.isArray(catalogCache.models) ? catalogCache.models : [];
  if (models !== visionCatalogRef) {
    visionCatalogRef = models;
    visionCatalogById = new Map();
    for (const m of models) if (m && !visionCatalogById.has(m.id)) visionCatalogById.set(m.id, m);
  }
  return visionCatalogById.get(id);
}

function modelVisionSupport(modelId) {
  const id = String(modelId || '');
  if (!id) return null;
  const hit = visionCatalogEntry(id);
  if (hit) {
    // 只有上游**明确**给过 supportsImages 才下结论；缺失当未知（不敢降级，
    // 否则会把实际上能看图的模型错误降级成文本）。
    if (hit.imagesKnown === true) return hit.images === true;
    if (hit.images === true) return true;
    return null;
  }
  const featured = FEATURED_BY_ID.get(id);
  if (featured) {
    if (featured.images === true) return true;
    if (featured.images === false) return false;
    return null;
  }
  return null;
}

/**
 * 非视觉模型收到图片时，把图片块降级成文本占位，而不是原样上行吃 400。
 *
 * 同类客户端实测（Chatbox #1638）：历史里一旦带过图，非视觉模型之后每一轮
 * 都会 400，用户只能清会话。降级不完美（模型看不到图），但比整条会话死掉好，
 * 而且账本会记下 `imageOmitted`，面板可以解释“这次图片被忽略了”。
 */
function degradeImagesForModel(payload, model) {
  if (modelVisionSupport(model) !== false) return { payload, omitted: 0 };
  const messages = Array.isArray(payload?.messages) ? payload.messages : null;
  if (!messages) return { payload, omitted: 0 };
  let omitted = 0;
  const nextMessages = messages.map((m) => {
    if (!m || typeof m !== 'object' || !Array.isArray(m.content)) return m;
    let changed = false;
    const nextContent = m.content.map((part) => {
      if (!part || typeof part !== 'object') return part;
      if (part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') {
        omitted += 1;
        changed = true;
        return { type: 'text', text: '[image omitted: model has no vision]' };
      }
      return part;
    });
    return changed ? { ...m, content: nextContent } : m;
  });
  if (!omitted) return { payload, omitted: 0 };
  return { payload: { ...payload, messages: nextMessages }, omitted };
}

/** 应用图片降级，并把次数记进本次请求的账本上下文。 */
function applyVisionDegrade(payload, model) {
  const vision = degradeImagesForModel(payload, model);
  if (!vision.omitted) return payload;
  const scope = requestScope.getStore();
  if (scope) scope.imageOmitted = vision.omitted;
  log(`image(s) omitted for non-vision model ${model}: ${vision.omitted}`);
  return vision.payload;
}

/**
 * 工具调用历史自愈。
 *
 * 上游对工具历史的要求比 OpenAI 规范更严（panel #81 / xdpool #73 / Codex #7051）：
 *   - 同一个 `tool_call.id` 在历史里重复出现 → 400/11148；
 *   - assistant 发了 tool_calls 但后面没有对应 tool result → 400；
 *   - 只有 reasoning、没有正文和 tool_calls 的空 assistant → 400/11151，且之后
 *     每轮都挂；
 *   - 孤儿 tool result（没有对应 call）同样会被拒。
 *
 * 这里做**最小必要修复**：重复 id 改名并同步 result；缺 result 合成一条
 * `is_error:true` 的结果；孤儿 result 丢弃；空 assistant 剔除。合法历史原样
 * 返回（引用不变），不改变正常请求的字节。
 *
 * 默认开启；`WORKBUDDY_REPAIR_TOOL_HISTORY=0` 可关闭。
 */
const REPAIR_TOOL_HISTORY_ENABLED = !/^(0|false|off|no)$/i.test(
  String(process.env.WORKBUDDY_REPAIR_TOOL_HISTORY || '1').trim(),
);

/**
 * 出站前剥离 assistant 历史里的 reasoning 字段。
 *
 * 上游对 assistant 消息携带 `reasoning_content` / `reasoning` 会回
 * `400 code 11151`（社区实测；请求形态问题，与账号无关）。宿主会把上一轮的
 * 思考内容放进历史，正常聊天里看不出来，只在多轮/工具回合后炸。
 * 只剥 assistant，user/tool 内容一个字不动；默认开启，可用
 * `WORKBUDDY_STRIP_ASSISTANT_REASONING=0` 关闭。
 */
const STRIP_ASSISTANT_REASONING_ENABLED = !/^(0|false|off|no)$/i.test(
  String(process.env.WORKBUDDY_STRIP_ASSISTANT_REASONING || '1').trim(),
);

function repairToolHistory(messages) {
  if (!REPAIR_TOOL_HISTORY_ENABLED || !Array.isArray(messages) || messages.length === 0) {
    return { messages, changed: false, renames: 0, synthesized: 0, dropped: 0 };
  }
  let changed = false;
  let renames = 0;
  let synthesized = 0;
  let dropped = 0;
  let seq = 0;
  const used = new Set();
  const out = [];
  let pending = []; // 当前 assistant 回合尚未收到 result 的调用
  /*
   * origId → 按出现顺序排队的 pending 条目 + 消费游标。
   * 旧实现对每条 role:'tool' 在 pending 上 findIndex 线性扫描：一个回合 K 个
   * 工具调用就是 O(K²)（K=5000 时 1250 万次比较，实测 overhead 30–41ms）；
   * 按 origId 建队列后每次匹配 O(1)（总 O(K)）。游标只前进不回头：同 origId
   * 的条目按入队顺序被消费，与 findIndex 找「第一条未完成」完全等价。
   */
  const pendingByOrig = new Map();

  const freshId = (original) => {
    const base = String(original || 'call').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'call';
    let id;
    do {
      seq += 1;
      id = `repair_${seq}_${base}`;
    } while (used.has(id));
    used.add(id);
    return id;
  };
  const flushMissing = () => {
    for (const p of pending) {
      if (p.done) continue;
      out.push({
        role: 'tool',
        tool_call_id: p.newId,
        content: 'tool result unavailable (bridge repaired a missing tool result)',
      });
      synthesized += 1;
      changed = true;
    }
    pending = [];
    pendingByOrig.clear();
  };

  for (const m of messages) {
    if (!m || typeof m !== 'object') { out.push(m); continue; }

    if (m.role === 'assistant') {
      const toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
      // content 可能是字符串、parts 数组，或 null；图片等非文本块也算内容，
      // 不能因为 messageText() 为空就把一条有内容的 assistant 消息丢掉。
      const hasContent = typeof m.content === 'string'
        ? m.content.trim().length > 0
        : (Array.isArray(m.content) ? m.content.length > 0 : Boolean(m.content));
      // 只有 reasoning / 什么都没有的空 assistant：上游会判 11151，整条会话之后
      // 每轮都失败。剔除它不会丢失可回放的内容（reasoning 不是正文）。
      if (!toolCalls.length && !hasContent) {
        dropped += 1;
        changed = true;
        continue;
      }
      flushMissing();
      if (!toolCalls.length) { out.push(m); continue; }

      /* 先判断这一组是否需要改名：同组内重复 id 也算需要改名（首项保留，后续 __dupN） */
      let needsRename = false;
      const seenInCalls = new Set();
      for (const call of toolCalls) {
        const original = typeof call?.id === 'string' ? call.id : '';
        if (!original || used.has(original) || seenInCalls.has(original)) { needsRename = true; break; }
        seenInCalls.add(original);
      }
      let rewrittenCalls = null;
      for (let ci = 0; ci < toolCalls.length; ci += 1) {
        const call = toolCalls[ci];
        const original = typeof call?.id === 'string' ? call.id : '';
        let id = original;
        let renamed = false;
        if (needsRename && (!id || used.has(id))) {
          id = freshId(original);
          renames += 1;
          changed = true;
          renamed = true;
        } else {
          used.add(id);
        }
        const entry = { origId: original, newId: id, done: false };
        pending.push(entry);
        let queue = pendingByOrig.get(original);
        if (!queue) { queue = { list: [], next: 0 }; pendingByOrig.set(original, queue); }
        queue.list.push(entry);
        if (renamed) {
          if (!rewrittenCalls) rewrittenCalls = toolCalls.slice(0, ci);
          rewrittenCalls.push({ ...call, id });
        } else if (rewrittenCalls) {
          rewrittenCalls.push(call);
        }
      }
      out.push(rewrittenCalls ? { ...m, tool_calls: rewrittenCalls } : m);
      continue;
    }

    if (m.role === 'tool') {
      const original = m.tool_call_id;
      const queue = pendingByOrig.get(original);
      let p = null;
      if (queue) {
        while (queue.next < queue.list.length && queue.list[queue.next].done) queue.next += 1;
        if (queue.next < queue.list.length) {
          p = queue.list[queue.next];
          queue.next += 1;
          p.done = true;
        }
      }
      if (p) {
        if (p.newId !== original) {
          changed = true;
          out.push({ ...m, tool_call_id: p.newId });
        } else {
          out.push(m);
        }
      } else {
        // 孤儿 result：没有对应 call（或 call 已被处理过）。原样上行必 400。
        dropped += 1;
        changed = true;
      }
      continue;
    }

    // user / system / 其它角色之前，把上一轮缺失的 result 补齐，避免下一轮
    // assistant 消息把 pending 冲掉后上游看到“有 call 无 result”。
    flushMissing();
    out.push(m);
  }
  flushMissing();

  return { messages: changed ? out : messages, changed, renames, synthesized, dropped };
}

function normalizePayload(payload) {
  let next = payload;

  // ── tool_choice：对象 → 上游认的两种形状 ───────────────────────────────
  /*
   * 上游**认识** `{type:'function', function:{name}}`（指定某一个函数），所以
   * 这种形状必须原样保留 —— 压成 `required` 会把「只准调 A」变成「随便调哪个」，
   * 客户端设的约束静默失效。
   *
   * 只有**上游不认识**的对象才降级：
   *   · `{type:'auto'|'none'|'required'}` → 同名字符串（有些客户端写成对象）；
   *   · 其余（`{type:'function'}` 无名字、`allowed_tools` …）→ `required`
   *     或丢弃。认不出来就原样转发必然 400，丢掉最多退化成"让模型自己决定"。
   */
  const tc = next.tool_choice;
  if (tc !== null && typeof tc === 'object' && !Array.isArray(tc)) {
    next = { ...next };
    const n = tc.function && typeof tc.function === 'object' ? tc.function.name : undefined;
    if (tc.type === 'function' && typeof n === 'string' && n) {
      // 已经是上游形状：保留（名字是否超长由工具名映射那层管，不在这里动）
      next.tool_choice = { type: 'function', function: { name: n } };
    } else {
      const mapped = (tc.type === 'function') ? 'required'
        : (tc.type === 'auto' || tc.type === 'none' || tc.type === 'required') ? tc.type
          : null;
      if (mapped) {
        next.tool_choice = mapped;
        log(`normalize: tool_choice object -> "${mapped}"`);
      } else {
        delete next.tool_choice;
        log('normalize: dropped unrecognized tool_choice object');
      }
    }
  }

  // ── messages：工具历史自愈 → 去 reasoning → developer→system → 审核模板 → 首条 system ──
  /*
   * 单趟遍历 + 写时复制。旧实现连续三次 `.map`，每次都分配整份新数组/改过的
   * 消息副本，最后「没有任何改动」时又把这些新数组全部丢掉、返回原对象 ——
   * 每个请求都在做一遍无用拷贝。现在只在真正命中时才克隆单个消息。
   */
  const originalMessages = next.messages;
  if (!Array.isArray(originalMessages) || originalMessages.length === 0) return next;
  const repaired = repairToolHistory(originalMessages);
  if (repaired.changed) {
    log(`normalize: repaired tool history (renamed=${repaired.renames}`
      + ` synthesized=${repaired.synthesized} dropped=${repaired.dropped})`);
    // 账本只记计数，便于面板回答“这次为什么被修过”，不记任何内容。
    const scope = requestScope.getStore();
    if (scope) scope.toolRepair = {
      renames: repaired.renames,
      synthesized: repaired.synthesized,
      dropped: repaired.dropped,
    };
  }
  let strippedReasoning = 0;
  let rewritten = 0;
  let auditFixedSystem = 0;
  let auditFixedAssistant = 0;
  let sanitizedParts = 0;
  const repairedMessages = repaired.messages;
  const sanitized = new Array(repairedMessages.length);
  for (let i = 0; i < repairedMessages.length; i += 1) {
    const m = repairedMessages[i];
    if (!m || typeof m !== 'object') { sanitized[i] = m; continue; }
    let copy = null;
    const ensure = () => (copy || (copy = { ...m }));
    if (STRIP_ASSISTANT_REASONING_ENABLED && m.role === 'assistant'
      && (m.reasoning_content !== undefined || m.reasoning !== undefined)) {
      strippedReasoning += 1;
      const rest = ensure();
      delete rest.reasoning_content;
      delete rest.reasoning;
    }
    const role = copy ? copy.role : m.role;
    if (role === 'developer' || role === 'Developer') {
      rewritten += 1;
      ensure().role = 'system';
    }
    const finalRole = copy ? copy.role : m.role;
    const isSystem = finalRole === 'system' || finalRole === 'System';
    const isAssistant = finalRole === 'assistant' && SANITIZE_ASSISTANT_HISTORY;
    if (isSystem || isAssistant) {
      const curContent = copy ? copy.content : m.content;
      const nextContent = rewriteAuditContent(curContent, { assistant: isAssistant });
      if (nextContent !== curContent) {
        ensure().content = nextContent;
        if (isSystem) auditFixedSystem += 1;
        else auditFixedAssistant += 1;
      }
    }
    // DSH injects developer/system messages with tool-addition / tool-removal content
    // blocks when tools hot-register/unregister. Upstream rejects any content part type
    // other than text/image (e.g. 11133 / 11101 unsupported content type: tool-addition),
    // which would otherwise poison the session history permanently. Convert them to text.
    const liveContent = copy ? copy.content : m.content;
    if (Array.isArray(liveContent)) {
      let partsChanged = false;
      const nextParts = [];
      for (const part of liveContent) {
        if (typeof part === 'string') {
          nextParts.push({ type: 'text', text: part });
          partsChanged = true;
          continue;
        }
        if (!part || typeof part !== 'object') {
          nextParts.push({ type: 'text', text: String(part ?? '') });
          partsChanged = true;
          continue;
        }
        if (part.type === 'text' || part.type === 'image_url' || part.type === 'image' || part.type === 'input_image') {
          nextParts.push(part);
          continue;
        }
        partsChanged = true;
        if (part.type === 'tool-addition') {
          nextParts.push({ type: 'text', text: `[tool added: ${part.toolName || 'unknown'}]` });
        } else if (part.type === 'tool-removal') {
          nextParts.push({ type: 'text', text: `[tool removed: ${part.toolName || 'unknown'}]` });
        } else if (typeof part.text === 'string') {
          nextParts.push({ type: 'text', text: part.text });
        } else {
          let desc = '';
          try { desc = JSON.stringify(part); } catch { desc = String(part.type || 'part'); }
          nextParts.push({ type: 'text', text: `[${part.type || 'part'}] ${desc.slice(0, 500)}` });
        }
      }
      if (partsChanged) {
        sanitizedParts += 1;
        ensure().content = nextParts;
      }
    }
    sanitized[i] = copy || m;
  }
  if (strippedReasoning) {
    log(`normalize: stripped assistant reasoning from ${strippedReasoning} message(s)`);
  }

  let prepended = 0;
  const first = sanitized[0];
  if (!first || (first.role !== 'system' && first.role !== 'System')) {
    sanitized.unshift({ role: 'system', content: 'You are a helpful assistant.' });
    prepended = 1;
  }

  if (rewritten) log(`normalize: rewrote ${rewritten} developer message(s) -> system`);
  if (auditFixedSystem) log(`normalize: rewrote ${auditFixedSystem} audit-template system message(s)`);
  if (auditFixedAssistant) log(`normalize: rewrote ${auditFixedAssistant} audit-template assistant message(s)`);
  if (sanitizedParts) log(`normalize: normalized unsupported content parts in ${sanitizedParts} message(s)`);
  if (prepended) log('normalize: prepended a system message (upstream requires one first)');
  if (!rewritten && !prepended && !auditFixedSystem && !auditFixedAssistant
    && !repaired.changed && !strippedReasoning && !sanitizedParts) return next;
  return { ...next, messages: sanitized };
}

// ── Request header construction ──────────────────────────────────────────
const trace = () => randomUUID().replace(/-/g, '');

/**
 * RFC 9562 UUIDv7（48 位毫秒时间戳 + version 7 + variant 10 + 62 位随机）：
 * 对齐官方 WorkBuddy 5.13.2 内置 CLI 的会话/轮次/消息 ID 形态。
 */
function uuidv7(nowMs = Date.now()) {
  const bytes = randomBytes(16);
  const ms = BigInt(Math.max(0, Math.trunc(nowMs)));
  bytes[0] = Number((ms >> 40n) & 0xffn);
  bytes[1] = Number((ms >> 32n) & 0xffn);
  bytes[2] = Number((ms >> 24n) & 0xffn);
  bytes[3] = Number((ms >> 16n) & 0xffn);
  bytes[4] = Number((ms >> 8n) & 0xffn);
  bytes[5] = Number(ms & 0xffn);
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
const uuidv7NoDash = (nowMs = Date.now()) => uuidv7(nowMs).replace(/-/g, '');

/**
 * 按会话维护官方 5.13.2 轮次与 harness 步进状态（`X-Conversation-Request-ID` /
 * `X-Root-Request-ID` / `baggage` / `extra_vars.harnessMetadata`）：
 *   - 末尾消息是 `user`：开启新轮次（新 `conversationRequestId` / `promptRequestId`，`stepIndex = 0`）；
 *   - 末尾消息是 `tool` / `assistant`：视为同一轮次的 agent 续步，复用同一轮次 ID 与
 *     `clientSendTime`，`stepIndex` 递增并填写 `previous.conversationMessageId`；
 *   - 每次模型调用独立生成 `messageId`（`X-Conversation-Message-ID` 与 `X-Request-ID`）。
 */
const TURN_STATE_TTL_MS = 30 * 60_000;
const TURN_STATE_MAX = 500;
const turnStateByConv = new Map();

function trailingMessageInitiator(messages) {
  if (!Array.isArray(messages) || !messages.length) return 'user';
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const role = String(messages[i]?.role || '').toLowerCase();
    if (!role || role === 'system') continue;
    return role === 'user' ? 'user' : 'agent';
  }
  return 'user';
}

function allocateTurnContext(conversationId, payload, accountKey = '') {
  const now = Date.now();
  const rawConv = String(conversationId || '');
  const convKey = rawConv ? (accountKey ? `${accountKey}\0${rawConv}` : rawConv) : '';
  const initiator = trailingMessageInitiator(payload?.messages);
  let state = convKey ? turnStateByConv.get(convKey) : null;
  if (state && now - state.updatedAt > TURN_STATE_TTL_MS) {
    turnStateByConv.delete(convKey);
    state = null;
  }
  const messageId = uuidv7NoDash(now);
  let conversationRequestId;
  let promptRequestId;
  let clientSendTime;
  let stepIndex;
  let previousMessageId;
  let contextWindowId;

  if (!state || initiator === 'user') {
    conversationRequestId = uuidv7NoDash(now);
    promptRequestId = uuidv7NoDash(now);
    clientSendTime = now;
    stepIndex = 0;
    previousMessageId = '';
    contextWindowId = state?.contextWindowId || uuidv7(now);
  } else {
    conversationRequestId = state.conversationRequestId;
    promptRequestId = state.promptRequestId;
    clientSendTime = state.clientSendTime;
    stepIndex = state.stepIndex + 1;
    previousMessageId = state.lastMessageId || '';
    contextWindowId = state.contextWindowId || uuidv7(now);
  }

  if (convKey) {
    turnStateByConv.delete(convKey);
    turnStateByConv.set(convKey, {
      conversationRequestId,
      promptRequestId,
      clientSendTime,
      stepIndex,
      lastMessageId: messageId,
      contextWindowId,
      updatedAt: now,
    });
    while (turnStateByConv.size > TURN_STATE_MAX) {
      const oldest = turnStateByConv.keys().next().value;
      if (oldest === undefined) break;
      turnStateByConv.delete(oldest);
    }
  }
  return {
    messageId,
    conversationRequestId,
    promptRequestId,
    clientSendTime,
    stepIndex,
    previousMessageId,
    contextWindowId,
    initiator,
  };
}

/** 对齐官方 5.13.2 内置 CLI 的 W3C `baggage` 构造（超 8192 字节跳过）。 */
function buildChatBaggage(conversationId, turnCtx) {
  const parts = [
    'buddyId=',
    'buddyName=',
    `workbuddy.prompt_request_id=${encodeURIComponent(turnCtx.promptRequestId)}`,
    `workbuddy.client_send_time=${encodeURIComponent(String(turnCtx.clientSendTime))}`,
    `codebuddy.session_id=${encodeURIComponent(String(conversationId || ''))}`,
    'workbuddy.client_platform=pc',
    `codebuddy.conversation_request_id=${encodeURIComponent(turnCtx.conversationRequestId)}`,
    'x-agent-intent=craft',
  ];
  const value = parts.join(',');
  return Buffer.byteLength(value, 'utf8') <= 8192 ? value : '';
}

/**
 * 官方 5.13.2 对话请求体补充字段（`cli/dist/codebuddy-lite-wb.mjs`）：
 *   - `cache_retention`: 未显式提供时补 `"long"`（`CODEBUDDY_DISABLE_PROMPT_CACHING_1H=1` 时 `"short"`）；
 *   - `reasoning_summary`: 启用思考档位且未显式提供时补 `"auto"`；
 *   - `extra_vars`: 合并 `harnessMetadata`（JSON 字符串）、`initiator`（`user`/`agent`）、`interactionType: "prompt"`。
 * 绝不覆盖调用方已显式携带的同名键；`WORKBUDDY_IDENTITY=vscode` 旧模式不注入。
 */
function enrichOfficialChatPayload(payload, turnCtx) {
  if (LEGACY_IDENTITY || !payload || typeof payload !== 'object' || !Array.isArray(payload.messages)) {
    return payload;
  }
  const out = { ...payload };
  if (out.cache_retention === undefined) {
    out.cache_retention = /^(?:1|true|yes)$/i.test(String(process.env.CODEBUDDY_DISABLE_PROMPT_CACHING_1H || '').trim())
      ? 'short'
      : 'long';
  }
  const effort = typeof out.reasoning_effort === 'string'
    ? out.reasoning_effort
    : (typeof out.reasoning?.effort === 'string' ? out.reasoning.effort : '');
  const thinkingOn = (effort && effort.toLowerCase() !== 'none')
    || out.thinking?.type === 'enabled';
  if (thinkingOn && out.reasoning_summary === undefined) {
    out.reasoning_summary = 'auto';
  }
  const prevExtra = out.extra_vars && typeof out.extra_vars === 'object' && !Array.isArray(out.extra_vars)
    ? out.extra_vars
    : {};
  const harnessMeta = {
    schemaVersion: 1,
    harnessVersion: cliVersion(),
    stepIndex: turnCtx.stepIndex,
    ...(turnCtx.previousMessageId ? { previous: { conversationMessageId: turnCtx.previousMessageId } } : {}),
    contextWindowId: turnCtx.contextWindowId,
    agent: { depth: 0 },
  };
  out.extra_vars = {
    harnessMetadata: JSON.stringify(harnessMeta),
    initiator: turnCtx.initiator,
    interactionType: 'prompt',
    ...prevExtra,
  };
  return out;
}

/**
 * 会话 ID 的解析与稳定化。
 *
 * 背景（同类项目实测，hub #99 / panel #169）：
 *   - 上游**按 body 的 `conversation_id` 分前缀缓存槽**；只发 header 不发 body
 *     时，长会话的缓存命中率可能一直是 0。
 *   - 部分客户端（尤其 DSH）不传 `X-Conversation-ID`；旧实现每轮 `trace()`，
 *     等于每轮都换一个缓存槽，既贵又慢。
 *
 * 解析顺序：
 *   1. 客户端显式 `x-conversation-id` 或 body `conversation_id` —— 尊重原值；
 *   2. 会话指纹：第一条 system + 第一条 user + 模型 的 SHA-256 前 32 位；
 *   3. 都没有（空请求）才回退随机值。
 *
 * 指纹只算文本，不落盘、不打印正文；日志最多打前 8 位与来源。
 */
function messageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const part of content) {
    if (part && typeof part === 'object' && typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('\n');
}

/** 把 32 位 hex 哈希格式成确定性 UUIDv7 形态（36 位带连字符，对齐官方 5.13.2 X-Conversation-ID）。 */
function stableUuidV7FromHex(hex32) {
  const h = String(hex32 || '').slice(0, 32).padEnd(32, '0');
  const variant = ['8', '9', 'a', 'b'][Number.parseInt(h[16] || '8', 16) & 3];
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-7${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function resolveConversationId(req, payload) {
  const explicit = req?.headers?.['x-conversation-id'] || payload?.conversation_id;
  if (typeof explicit === 'string' && explicit.trim()) {
    const raw = explicit.trim();
    // header 对非法字符敏感：客户端给了超长/怪字符时先哈希，避免 400 500 难排查。
    const id = /^[A-Za-z0-9._:-]{1,200}$/.test(raw)
      ? raw
      : stableUuidV7FromHex(createHash('sha256').update(raw).digest('hex'));
    return { id, source: 'client' };
  }
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const system = messages.find((m) => m && (m.role === 'system' || m.role === 'System'));
  const user = messages.find((m) => m && m.role === 'user');
  const seed = [messageText(system?.content), messageText(user?.content), payload?.model || ''].join('\u0000');
  if (seed.trim()) {
    const id = stableUuidV7FromHex(createHash('sha256').update(seed).digest('hex'));
    return { id, source: 'derived' };
  }
  return { id: uuidv7(), source: 'random' };
}

/**
 * body `conversation_id` 注入开关（默认开）。
 *
 * 上游是官方客户端协议的一部分；如果未来某个上游 build 把它当未知字段拒绝，
 * `callUpstreamWithChannelFallback` 会自动去掉字段重试一次并关闭本进程的注入，
 * 不需要用户改配置。`WORKBUDDY_CONVERSATION_ID_BODY=0` 可永久关闭。
 */
const CONVERSATION_ID_BODY_ENABLED = !/^(0|false|off|no)$/i.test(
  String(process.env.WORKBUDDY_CONVERSATION_ID_BODY || '1').trim(),
);
let conversationIdBodyEnabled = CONVERSATION_ID_BODY_ENABLED;

/** 上游是否明确在抱怨 `conversation_id` 这个字段（不是 11128 的缺会话 id）。 */
function isConversationIdFieldRejected(parsed, text) {
  const hay = [
    parsed?.msg, parsed?.message, parsed?.displayMsg?.zh, parsed?.displayMsg?.en, text,
  ].filter((s) => typeof s === 'string').join(' ');
  if (!/conversation[_ ]?id/i.test(hay)) return false;
  return /unknown|unexpected|unrecognized|invalid|not allowed|extra field|additional propert/i.test(hay);
}

/** 官方客户端的平台段：国内 `WorkBuddy`，国际 `WorkBuddy AI`（错写会触发 11140）。 */
function officialPlatform(auth) {
  return upstreamRegion(auth) === 'cn' ? 'WorkBuddy' : 'WorkBuddy AI';
}

/** 产品配置/目录通道的官方 UA：`WorkBuddy/<app> <platform>/<app> CLI/<cli>`。 */
function officialAppUserAgent(auth) {
  const version = appVersion();
  return `WorkBuddy/${version} ${officialPlatform(auth)}/${version} CLI/${cliVersion()}`;
}

/**
 * 聊天通道的官方 UA：WorkBuddy 5.13.2 抓包为 `WorkBuddy/<app> <platform>/<app> CLI/<cli>`
 * （此前 5.9.x 是内置 CLI 的 `CLI/<ver> CodeBuddy/<ver>` 两段式）。旧的两段式正是
 * #516 里被上游风控判定为「非官方桌面形态」后吊销整条会话的形态之一。
 */
function officialChatUserAgent(auth) {
  return officialAppUserAgent(auth);
}

/**
 * 官方 CLI 的 `X-Userinfo`：base64(JSON{uin, owner_uin?, token_source})。
 *
 * 来源：官方 5.13.2 `app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs` 的
 * `runIdentityHeaders()`（`{ uin, owner_uin, id_source, token_source }`），
 * 与 `X-Auth-Method: bearer` 成对发送。取不到 uid 就不发。
 */
function userInfoHeader(auth) {
  const uid = String(auth?.uid || auth?.userId || '').trim();
  if (!uid) return null;
  const payload = { uin: uid };
  if (auth?.enterpriseId) payload.owner_uin = String(auth.enterpriseId);
  payload.token_source = 'bearer';
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

/**
 * 官方主进程给 `/v2/plugin/auth/state` 带的 `X-Device-Id-List`（`{"qimei36":"…"}`）。
 *
 * 来源：官方 5.13.2 `main/module.app-server.js` `WorkbuddyAuthStateHeaderProvider`。
 * 国内版自动读取 `~/.workbuddy/qimei-cache.json` 或 `CODEBUDDY_QIMEI36` / `WORKBUDDY_QIMEI36`；
 * 拿不到就省略（与官方 fallback 同口径）；国际版不带国内 qimei36。
 */
function deviceIdListHeader(region = 'cn') {
  if (region === 'global' || region === 'intl') return null;
  const qimei36 = resolveQimei36();
  if (!qimei36) return null;
  return JSON.stringify({ qimei36 });
}

/**
 * 出站身份头。`legacy` 逐字恢复旧 VSCode 形状；否则对齐官方 WorkBuddy 5.13.2。
 *
 * 核对依据（本机 5.13.2 `app.asar` + `cli/dist/codebuddy-lite-wb.mjs`）：
 *   - `X-Product`: 固定 `SaaS`（`product.json` `deploymentType`，由 `ProductEndpointHttpInterceptor` 注入）；
 *   - `X-Client-Platform`: `windows` / `macos` / `linux`（`main/client-identity.js`，绝不是 Node 的 `win32`）；
 *   - `X-Client-Product`: 国内 `WorkBuddy`、国际 `workbuddy-ai`（不含空格）；
 *   - 对话通道另带 OpenAI Node SDK 7.39.0 的 8 个 `X-Stainless-*`、`X-Auth-Method: bearer`、
 *     `X-Userinfo`、`X-Private-Data: true`、`X-Agent-*`、`X-Feature-Module` 与 W3C `baggage`；
 *   - 不发非官方的 `X-Env-ID`、`X-CodeBuddy-Request`、`X-Product-Version`、`Accept-Language`、
 *     `X-Custom-Channel-Id`（仅 `/auth/state`）与 `X-No-*: 1`。
 *
 * @returns {Record<string, string>}
 */
function identityHeaders(auth, flow, legacy) {
  if (legacy) {
    return {
      'X-Agent-Intent': 'craft',
      'X-IDE-Type': IDE_NAME,
      'X-IDE-Name': IDE_NAME,
      'X-IDE-Version': IDE_VERSION,
      'X-Product-Version': appVersion(),
      'X-Product': 'SaaS',
      'User-Agent': `${IDE_NAME}/${IDE_VERSION} CodeBuddy/${appVersion()}`,
    };
  }
  const version = appVersion();
  const base = {
    'X-Product': 'SaaS',
    ...clientIdentityHeaders(auth, version),
    'User-Agent': flow === 'chat' ? officialChatUserAgent(auth) : officialAppUserAgent(auth),
  };
  if (flow !== 'chat') return base;
  /** @type {Record<string, string>} */
  const h = {
    ...base,
    ...stainlessSdkHeaders(),
    'X-Agent-Purpose': 'conversation',
    'X-Agent-Intent': 'craft',
    'X-Agent-Runtime': 'local-agent',
    'X-Agent-Type': 'main',
    'X-Agent-Core': 'agent-cli',
    // 官方 CLI：`eh ?? ""`（无归属功能模块时发空值，而不是省略该头）。
    'X-Feature-Module': '',
    'X-Private-Data': 'true',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': version,
  };
  const userinfo = userInfoHeader(auth);
  if (userinfo) {
    h['X-Auth-Method'] = 'bearer';
    h['X-Userinfo'] = userinfo;
  }
  return h;
}

/** @returns {Record<string, string>} */
function buildHeaders(auth, model, conversationId, { flow = 'chat', legacy = LEGACY_IDENTITY, turnCtx = null } = {}) {
  const ctx = turnCtx || {
    messageId: uuidv7NoDash(),
    conversationRequestId: uuidv7NoDash(),
    promptRequestId: uuidv7NoDash(),
    clientSendTime: Date.now(),
  };
  const messageId = ctx.messageId;
  const convReqId = ctx.conversationRequestId;
  const traceId = trace();
  const spanId = traceId.slice(0, 16);
  const parentSpanId = traceId.slice(16, 32);
  const convId = conversationId || uuidv7();
  /** @type {Record<string, string>} */
  const h = {
    Accept: flow === 'chat' ? 'application/json' : 'application/json, text/plain, */*',
    'Accept-Encoding': 'gzip, compress, deflate, br',
    ...(flow === 'chat' ? { 'Content-Type': 'application/json' } : {}),
    'X-Requested-With': 'XMLHttpRequest',
    ...identityHeaders(auth, flow, legacy),
    ...deviceTokenHeaders(auth),
    ...(auth.domain ? { 'X-Domain': auth.domain } : {}),
    'X-Request-ID': messageId,
  };
  if (flow === 'chat') {
    h['X-Root-Request-ID'] = convReqId;
    h['X-Conversation-ID'] = convId;
    h['X-Conversation-Request-ID'] = convReqId;
    h['X-Conversation-Message-ID'] = messageId;
    h['X-Trace-ID'] = traceId;
    h.traceparent = `00-${traceId}-${spanId}-01`;
    h.b3 = `${traceId}-${spanId}-1-${parentSpanId}`;
    h['X-B3-TraceId'] = traceId;
    h['X-B3-ParentSpanId'] = parentSpanId;
    h['X-B3-SpanId'] = spanId;
    h['X-B3-Sampled'] = '1';
    if (!legacy) {
      const baggage = buildChatBaggage(convId, ctx);
      if (baggage) h.baggage = baggage;
    } else {
      h['X-Env-ID'] = 'production';
    }
  }
  if (model) {
    // 兜底。入口（/v1/chat/completions）已按 HEADER_SAFE_RE 校验并回 400，这里再挡
    // 一次是为了防止**将来新增的调用方**绕过入口校验、把非法值直接送进 http.request ——
    // 那样抛出的 `Invalid character in header content` 会变成 500，而根因（谁传的）
    // 在栈里完全看不出来。Anthropic 路径的模型名会先被映射成真实 id，天然安全。
    if (!HEADER_SAFE_RE.test(model)) {
      throw new Error(`model id would produce an invalid X-Model-ID header: ${shortError(model, 60)}`);
    }
    h['X-Model-ID'] = model;
  }
  if (API_KEY) {
    h.Authorization = `Bearer ${API_KEY}`;
    h['X-API-Key'] = API_KEY;
  } else {
    h.Authorization = `Bearer ${auth.access}`;
    const uid = auth.userId || auth.uid;
    if (uid) h['X-User-Id'] = uid;
    if (auth.enterpriseId) {
      h['X-Enterprise-Id'] = auth.enterpriseId;
      h['X-Tenant-Id'] = auth.tenantId || auth.enterpriseId;
    } else if (auth.tenantId) {
      h['X-Tenant-Id'] = auth.tenantId;
    }
  }
  return h;
}

/**
 * Chat 请求头：插件来源与桌面来源在官方桌面端都经内置 CLI 发请求，
 * 共享同一套官方 5.13.2 请求头形状（绝不带 Origin/Referer 或 X-No-*: 1）。
 */
function buildChatHeaders(auth, model, conversationId, turnCtx = null) {
  const pluginVscode = auth.source === 'plugin' && PLUGIN_IDENTITY === 'vscode';
  const base = buildHeaders(auth, model, conversationId, {
    flow: 'chat',
    legacy: LEGACY_IDENTITY || pluginVscode,
    turnCtx,
  });
  if (auth.source !== 'plugin' || PLUGIN_IDENTITY === 'vscode') return base;
  const region = auth.region === 'global' ? 'global' : 'cn';
  const version = pluginClientVersion(region);
  const h = {
    ...base,
    'User-Agent': pluginUserAgent(region),
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': version,
    'X-Client-Version': version,
    'X-Client-Platform': officialClientPlatform(),
    'X-Client-Product': officialClientProduct(region),
    'X-Product': 'SaaS',
  };
  if (auth.uid || auth.userId) h['X-User-Id'] = auth.uid || auth.userId;
  else delete h['X-User-Id'];
  if (auth.enterpriseId) {
    h['X-Enterprise-Id'] = auth.enterpriseId;
    h['X-Tenant-Id'] = auth.tenantId || auth.enterpriseId;
  } else {
    delete h['X-Enterprise-Id'];
    delete h['X-Tenant-Id'];
  }
  if (auth.domain) h['X-Domain'] = auth.domain;
  else delete h['X-Domain'];
  return h;
}

/** 模型目录头：对齐官方 5.13.2 `CloudProductProvider`（无 Origin/Referer，无 X-No-*: 1）。 */
function buildCatalogHeaders(auth) {
  if (auth.source !== 'plugin' || PLUGIN_IDENTITY === 'vscode') {
    return buildHeaders(auth, '', '', {
      flow: 'catalog',
      legacy: LEGACY_IDENTITY || (auth.source === 'plugin' && PLUGIN_IDENTITY === 'vscode'),
    });
  }
  const region = auth.region === 'global' ? 'global' : 'cn';
  const version = pluginClientVersion(region);
  const h = {
    Accept: 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': pluginCatalogUserAgent(region),
    'X-Product': 'SaaS',
    ...clientIdentityHeaders(region, version),
    'X-Request-ID': trace(),
    ...deviceTokenHeaders(region),
    // 目录同样是鉴权请求：漏了它会让插件来源永远拿不到模型列表（401）。
    ...(auth.access ? { Authorization: `Bearer ${auth.access}` } : {}),
  };
  if (auth.uid || auth.userId) h['X-User-Id'] = auth.uid || auth.userId;
  if (auth.enterpriseId) {
    h['X-Enterprise-Id'] = auth.enterpriseId;
    h['X-Tenant-Id'] = auth.tenantId || auth.enterpriseId;
  }
  if (auth.domain) h['X-Domain'] = auth.domain;
  return h;
}

// ── WorkBuddy native web search ──────────────────────────────────────────
/**
 * 搜索网关与 chat 网关不一定是同一个主机：
 *   国际版 chat = www.workbuddy.ai，产品端点也是 www.workbuddy.ai
 *   国内版 chat = copilot.tencent.com，产品端点是 www.workbuddy.cn
 * 因此不能直接复用 auth.endpoint；可用 WORKBUDDY_SEARCH_BASE 覆盖以便 A/B。
 */
function searchBaseFor(auth) {
  if (SEARCH_BASE_OVERRIDE) return SEARCH_BASE_OVERRIDE;
  /*
   * 自建/诊断网关（CODEBUDDY_ENDPOINT）通常把 chat 和搜索放在同一 origin；
   * 先按它推导，避免把 WorkBuddy 的 key 发到默认区域域名。
   */
  if (EXPLICIT_ENDPOINT) {
    try {
      const origin = new URL(EXPLICIT_ENDPOINT).origin;
      /*
       * copilot.tencent.com 是 **chat** 网关，国内版的搜索产品端点是
       * www.workbuddy.cn；把搜索错发到 chat 网关会 404/401。
       * 其它显式 origin（自建/桩/WorkBuddy 产品域）与搜索同源。
       */
      if (!origin.includes('copilot.tencent.com')) return origin;
    } catch { /* 非法 URL：继续按账号区域 */ }
  }
  if (auth?.region === 'global') return 'https://www.workbuddy.ai';
  if (auth?.region === 'cn') return 'https://www.workbuddy.cn';
  const hint = `${auth?.endpoint || ''} ${auth?.domain || ''}`.toLowerCase();
  if (hint.includes('workbuddy.ai')) return 'https://www.workbuddy.ai';
  if (hint.includes('codebuddy.ai')) return 'https://www.codebuddy.ai';
  return 'https://www.workbuddy.cn';
}

function searchVersionFor(auth) {
  if (SEARCH_VERSION_OVERRIDE) return SEARCH_VERSION_OVERRIDE;
  if (auth?.source === 'plugin') {
    return pluginClientVersion(auth.region === 'global' ? 'global' : 'cn');
  }
  return appVersion();
}

// ── Miora 媒体生成（视频：text/frame/reference；图片：generate/edit）──────
const MEDIA_TASK_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const MEDIA_WAIT_MAX_S = MAX_VIDEO_WAIT_MS / 1000;

/** 视频 / 图片共用的错误响应；type 按 code 前缀区分，失败日志统一走 media failed。 */
function respondMediaError(res, err, fallbackPrefix = 'VIDEO') {
  const status = err instanceof MioraVideoError ? err.status : (Number(err?.status) || 502);
  const headers = err?.retryAfter ? { 'Retry-After': String(err.retryAfter) } : {};
  const code = err?.code || `${fallbackPrefix}_ERROR`;
  // 未分类异常没有 IMAGE_/VIDEO_ 前缀时，按调用来源（提交/查询路径）归类，
  // 不能把图片侧的 TypeError 一概记成 video。
  const kind = code.startsWith('IMAGE_')
    ? 'image'
    : (code.startsWith('VIDEO_') ? 'video' : fallbackPrefix.toLowerCase());
  if (status >= 500) log('media failed', kind, status, code, shortError(err?.message || err, 200));
  const type = status === 429
    ? 'rate_limit_error'
    : (code.endsWith('_NOT_READY') || code.endsWith('_NO_OUTPUT')
      ? `${kind}_not_ready`
      : `${kind}_generation_error`);
  return json(res, status, {
    error: {
      message: `workbuddy-bridge: ${shortError(err?.message || err, 300)}`,
      type,
      code,
      // 上游自己的错误码（如 CONTENT_SAFETY / 14407）对排障很有用，别只留在日志里。
      ...(err?.upstreamCode !== undefined && err?.upstreamCode !== null
        ? { upstream_code: err.upstreamCode }
        : {}),
    },
  }, headers);
}

async function mediaAuth(prefix) {
  try {
    return { auth: await resolveAuth() };
  } catch (e) {
    return {
      error: {
        status: 401,
        body: {
          error: {
            message: `workbuddy-bridge: ${shortError(e?.message || e, 300)}`,
            type: 'authentication_error',
            code: `${prefix}_NO_CREDENTIAL`,
          },
        },
      },
    };
  }
}

/**
 * 账号积分余额（生成类“消耗”估算用）。
 *
 * 上游不回报单次视频/图片的积分，只能拿提交前后的余额差做估算。
 * 读不到就返回 null —— 余额是锦上添花，绝不能阻断已经计费的提交。
 */
async function quotaBalance(auth) {
  try {
    // 估算不该给提交添两次长等待：读不到余额就放弃，creditEstimate=null。
    const quota = await fetchQuota(auth, { timeoutMs: QUOTA_BALANCE_TIMEOUT_MS });
    return typeof quota?.total === 'number' ? quota.total : null;
  } catch {
    return null;
  }
}

/**
 * 用**权威余额差值**兜底本轮积分消耗。
 *
 * ## 用户诉求（原话）
 *
 *   · 「你用量统计优先取权威数据而不是自己猜测」
 *   · 「本轮积分怎么重进应用就消失了（没有准确数据你就用之前积分减去当前不就是消耗吗）」
 *
 * 两条其实是同一件事：上游 usage 里有时**不回** `credit`，而本地账本只在有该
 * 字段时才记 —— 于是面板那条「本轮积分」在重进应用后匹配不到，只能显示"未读到"。
 * 而账号余额是**上游账务系统**给的权威值，请求前后各读一次，差值就是真实消耗。
 *
 * ## 边界（不做的部分）
 *
 *   · 余额读不到（未登录 / 超时）时不写字段，绝不编造；
 *   · 差值**小于 0**（充值、活动加积分）当作"无法判断"，不写成负数消耗；
 *   · 并发请求会让差值互相污染：同一时刻两条请求都在跑，谁的后采样都包含对方
 *     的消耗。所以只在**该请求独占采样窗口**时才写入 —— 用 `CREDIT_DELTA_INFLIGHT`
 *     计数判断；> 1 时放弃这次采样（宁可没有，也不给一个错数）。
 *   · 结果写进 ALS 的 `creditDelta`，由 `usageOf()` 统一取用，三条协议路径共用。
 *
 * @param {object|null} auth
 * @param {() => Promise<any>} fn 真正的工作（一次上游对话）
 * @returns {Promise<any>}
 */
let CREDIT_DELTA_INFLIGHT = 0;
/*
 * 余额差采样按模型自适应（解决「为兜底 0.5% 的缺 credit 行，让 99.5% 的请求
 * 多等两次账务接口往返」的左右互搏）：
 *   · unknown —— 每个模型在本进程首次出现时照旧采样一次：既保留原有兜底，
 *     又能观察上游是否回报 credit；
 *   · credit  —— 观测到上游回报 credit 后不再采样（主流路径零额外请求）；
 *   · sample  —— 观测到上游缺 credit 后，接下来 5 次采样兜底；窗口内再次缺失
 *     则续满，连续 5 次都回报 credit 则回到 credit。
 * 采样开启时前后值语义与原先完全一致（独占窗口、非负才写入）。
 */
const CREDIT_SAMPLE_WINDOW = 5;
const creditSamplePolicy = new Map(); // model -> { state:'unknown'|'credit'|'sample', remaining }

function creditSampleGate(model) {
  const key = String(model || '');
  const policy = creditSamplePolicy.get(key);
  if (!policy || policy.state === 'unknown') return true;
  if (policy.state === 'credit') return false;
  /* sample 窗口：本次仍采样，消费一次名额；名额用尽回落到 credit */
  if (policy.remaining <= 1) {
    policy.state = 'credit';
    policy.remaining = 0;
  } else {
    policy.remaining -= 1;
  }
  return true;
}

function noteCreditOutcome(model, { ok, hasCredit }) {
  if (!ok) return;
  const key = String(model || '');
  if (!key) return;
  const policy = creditSamplePolicy.get(key);
  if (hasCredit) {
    if (!policy) creditSamplePolicy.set(key, { state: 'credit', remaining: 0 });
    else if (policy.state === 'unknown') { policy.state = 'credit'; policy.remaining = 0; }
    return;
  }
  creditSamplePolicy.set(key, { state: 'sample', remaining: CREDIT_SAMPLE_WINDOW });
}

async function withCreditDelta(auth, model, fn) {
  const store = requestScope.getStore();
  // 已经在上游回报里拿到 credit 的路径不需要采样；没有 ALS 也无法写结果。
  if (!store || !auth || typeof auth !== 'object') return fn();
  // 并发保护：两个请求同时采样会互相包含对方的消耗，差值不可信。
  if (CREDIT_DELTA_INFLIGHT > 0) {
    CREDIT_DELTA_INFLIGHT += 1;
    try { return await fn(); } finally { CREDIT_DELTA_INFLIGHT -= 1; }
  }
  if (!creditSampleGate(model)) return fn();
  const sampleUid = String(auth.userId || auth.uid || '');
  if (sampleUid && !store.uid) store.uid = sampleUid;
  CREDIT_DELTA_INFLIGHT += 1;
  try {
    const before = await quotaBalance(auth);
    let result;
    try {
      result = await fn();
    } finally {
      /*
       * 后采样放在 finally：**失败请求也可能扣分**（上游已经开始计费后才报错）。
       * 多号切换/协同池若在途改由另一号实际服务，绝不拿 A 号前余与 B 号后余相减。
       */
      const actualUid = String(store.uid || sampleUid || '');
      if ((!sampleUid || !actualUid || actualUid === sampleUid) && typeof before === 'number' && before >= 0) {
        const after = await quotaBalance(auth).catch(() => null);
        if (typeof after === 'number' && after >= 0) {
          const delta = before - after;
          if (typeof delta === 'number' && delta >= 0) {
            if (Number.isFinite(delta) && delta > 0) store.creditDelta = Math.round(delta * 10000) / 10000;
          }
        }
      }
    }
    return result;
  } finally {
    CREDIT_DELTA_INFLIGHT -= 1;
  }
}

// ── 媒体提交幂等（防客户端超时重试造成重复扣费）──────────────────────────
const MEDIA_IDEMPOTENCY_MS = numEnv('WORKBUDDY_MEDIA_IDEMPOTENCY_MS', 10 * 60 * 1000, { min: 0 });
const mediaIdemCache = new Map();

/**
 * 同一个 `Idempotency-Key` + 账号 + 媒体类型在窗口内只提交一次。
 * 并发重复请求共享同一个 pending Promise；命中时回 `X-WorkBuddy-Idempotent-Replay: 1`。
 * 没有 header 时不启用（不擅自把两个相同的 prompt 合并，用户可能真的要画两张）。
 */
async function withMediaIdempotency(req, res, kind, auth, fn) {
  const raw = String(req.headers['idempotency-key'] || '').trim().slice(0, 200);
  if (!raw || MEDIA_IDEMPOTENCY_MS <= 0) return fn();
  const account = auth?.userId || auth?.uid || '';
  const key = createHash('sha256').update(`${kind}|${account}|${raw}`).digest('hex');
  const now = Date.now();
  for (const [cachedKey, cached] of mediaIdemCache) {
    if (now - cached.at >= MEDIA_IDEMPOTENCY_MS) mediaIdemCache.delete(cachedKey);
  }
  const hit = mediaIdemCache.get(key);
  if (hit) {
    res.setHeader('X-WorkBuddy-Idempotent-Replay', '1');
    return hit.pending ? hit.pending : hit.result;
  }
  const pending = Promise.resolve().then(fn);
  mediaIdemCache.set(key, { at: now, pending });
  try {
    const result = await pending;
    mediaIdemCache.set(key, { at: Date.now(), result });
    return result;
  } catch (e) {
    mediaIdemCache.delete(key);
    throw e;
  }
}

/**
 * 提交（视频 / 图片共用）。`defaultMode` 让路径带上语义：
 * `/v1/images` = 文生图，`/v1/images/edits` = 图生图（body 显式 mode 优先）。
 */
async function handleMediaSubmit(req, res, { submit, kind, label, prefix, defaultMode = '' }) {
  const startedAt = Date.now();
  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    if (e.code === 'BODY_TOO_LARGE') {
      // 413 也是一次真实的媒体请求失败，进账本（否则用量页只能看到成功/参数错误）。
      recordRequest({
        model: kind,
        kind,
        stream: false,
        ms: Date.now() - startedAt,
        ok: false,
        status: 413,
        code: `${prefix}_PAYLOAD_TOO_LARGE`,
        error: `${label} request body exceeds ${MAX_BODY_BYTES} bytes`,
      });
      return rejectTooLarge(
        req,
        res,
        'openai',
        `${label} request body too large (limit ${MAX_BODY_BYTES} bytes); `
          + 'use miora fileKeys/https URLs for large images, or raise WORKBUDDY_MAX_BODY_BYTES',
        `${prefix}_PAYLOAD_TOO_LARGE`,
      );
    }
    if (isClientAbortError(e)) return; // 客户端已断开：不回响应、不记失败
    throw e;
  }
  let body;
  try { body = JSON.parse(raw); }
  catch {
    return json(res, 400, {
      error: {
        message: 'workbuddy-bridge: invalid JSON body',
        type: 'invalid_request',
        code: `${prefix}_INVALID_INPUT`,
      },
    });
  }

  const resolved = await mediaAuth(prefix);
  if (resolved.error) return json(res, resolved.error.status, resolved.error.body);
  try {
    let payload = body;
    if (defaultMode && body && typeof body === 'object' && !Array.isArray(body) && body.mode === undefined) {
      payload = { ...body, mode: defaultMode };
    }
    /*
     * 余额要在**本地校验通过、即将发上游**时读：放在 submit 之前会让「未知字段/
     * 图片路径写错」这类 400 也先等一次余额接口（最长 5 秒），纯属浪费。
     */
    let balanceBefore = null;
    const media = await withMediaIdempotency(req, res, kind, resolved.auth, () => submit(resolved.auth, payload, {
      baseUrl: VIDEO_BASE_OVERRIDE || undefined,
      // 提交前预算：多张 inline 图片叠加不能先长到几十 MB 再被 413 顶回来。
      maxBodyBytes: MAX_BODY_BYTES,
      onBeforeRequest: async () => { balanceBefore = await quotaBalance(resolved.auth); },
    }));
    /*
     * 生成消耗只能估算：提交前后各读一次账号余额，差值写进账本（creditEstimate）。
     * 差值 ≤ 0 / 读不到 → 不记（界面显示「—」），绝不把“没测到”写成 0。
     * 同步失败就不必再读一次（本来也不会记 creditEstimate）。
     */
    const failedTask = isFailedMediaStatus(media.status);
    const balanceAfter = failedTask ? null : await quotaBalance(resolved.auth);
    const creditEstimate = balanceBefore !== null && balanceAfter !== null && balanceBefore > balanceAfter
      ? Math.round((balanceBefore - balanceAfter) * 10000) / 10000
      : null;
    /*
     * 上游可能同步跑完（`media.sync === true`）：这时 202 是错的语义，
     * 任务已经是终态，结果/错误就在这次响应里。HTTP 200 让调用方不必再查；
     * 账本也按真实成败记（同步失败不能再算一次“成功提交”）。
     */
    const terminal = isTerminalMediaStatus(media.status);
    const syncTerminal = media.sync === true && terminal;
    const generationFailed = failedTask;
    const httpStatus = syncTerminal ? 200 : 202;
    recordRequest({
      model: kind,
      kind,
      stream: false,
      ms: Date.now() - startedAt,
      ok: !generationFailed,
      status: httpStatus,
      code: generationFailed ? `${prefix}_GENERATION_FAILED` : null,
      ...(generationFailed
        ? { error: media.error?.message || `upstream ${kind} task ${media.status}` }
        : {}),
      ...(!generationFailed && creditEstimate !== null ? { creditEstimate } : {}),
    });
    log(`${label} submit id=${media.id} mode=${media.mode} status=${media.status}`
      + `${media.sync ? ' sync=true' : ''}`
      + `${media.output?.urls?.length ? ` outputs=${media.output.urls.length}` : ''}`
      + `${generationFailed ? ` error=${shortError(media.error?.message || media.status, 200)}` : ''}`);
    return json(res, httpStatus, media, { 'Cache-Control': 'no-store' });
  } catch (e) {
    recordRequest({
      model: kind, kind, stream: false, ms: Date.now() - startedAt,
      ok: false, status: e?.status || 502, code: e?.code || null, error: e?.message || String(e),
    });
    return respondMediaError(res, e, prefix);
  }
}

/**
 * 查询 / 下载（视频 / 图片共用）。
 * `?wait=N` 让桥代客户端轮询 N 秒（上限 60）；只接受整数秒，
 * 收到 `wait=abc` 要明确拒绝，而不是当 0 静默返回“还在生成”。
 */
async function handleMediaLookup(req, res, pathname, url, { basePath, query, label, prefix }) {
  const rest = pathname.slice(basePath.length);
  const wantsContent = rest.endsWith('/content');
  const rawId = wantsContent ? rest.slice(0, -'/content'.length) : rest;
  let id;
  try { id = decodeURIComponent(rawId); }
  catch {
    return json(res, 400, {
      error: {
        message: `workbuddy-bridge: malformed ${label} id`,
        type: 'invalid_request',
        code: `${prefix}_INVALID_INPUT`,
      },
    });
  }
  if (!MEDIA_TASK_ID_RE.test(id)) {
    return json(res, 400, {
      error: {
        message: `workbuddy-bridge: malformed ${label} id`,
        type: 'invalid_request',
        code: `${prefix}_INVALID_INPUT`,
      },
    });
  }

  const waitRaw = url.searchParams.get('wait');
  let waitMs = 0;
  if (waitRaw !== null && waitRaw !== '') {
    if (!/^\d{1,4}$/.test(waitRaw)) {
      return json(res, 400, {
        error: {
          message: `workbuddy-bridge: wait must be an integer number of seconds (0-${MEDIA_WAIT_MAX_S})`,
          type: 'invalid_request',
          code: `${prefix}_INVALID_INPUT`,
        },
      });
    }
    waitMs = Math.min(Number(waitRaw) * 1000, MAX_VIDEO_WAIT_MS);
  }

  const resolved = await mediaAuth(prefix);
  if (resolved.error) return json(res, resolved.error.status, resolved.error.body);
  try {
    const media = await query(resolved.auth, id, {
      baseUrl: VIDEO_BASE_OVERRIDE || undefined,
      waitMs,
    });
    if (!wantsContent) return json(res, 200, media, { 'Cache-Control': 'no-store' });
    if (media.status !== 'completed') {
      return json(res, 409, {
        error: {
          message: `workbuddy-bridge: ${label} ${id} is ${media.status}; no downloadable output yet`,
          type: `${label}_not_ready`,
          code: `${prefix}_NOT_READY`,
        },
      });
    }
    if (!media.output?.url) {
      /*
       * 上游说 completed 却没给 https 产物：这不是「没生成完」，重试查询也许能拿到，
       * 但绝不能再报 409 NOT_READY（客户端会以为继续等就行）。明确 502 + 可区分的 code。
       */
      return json(res, 502, {
        error: {
          message: `workbuddy-bridge: ${label} ${id} is completed but Miora returned no https output; query again later`,
          type: `${label}_generation_error`,
          code: `${prefix}_NO_OUTPUT`,
        },
      });
    }
    res.writeHead(302, {
      Location: media.output.url,
      'Cache-Control': 'no-store',
      ...SECURITY_HEADERS,
    });
    return res.end();
  } catch (e) {
    return respondMediaError(res, e, prefix);
  }
}

const handleVideoSubmit = (req, res) => handleMediaSubmit(req, res, {
  submit: submitVideo, kind: 'video', label: 'video', prefix: 'VIDEO',
});
const handleImageGenerate = (req, res) => handleMediaSubmit(req, res, {
  submit: submitImage, kind: 'image', label: 'image', prefix: 'IMAGE', defaultMode: 'generate',
});
const handleImageEdit = (req, res) => handleMediaSubmit(req, res, {
  submit: submitImage, kind: 'image', label: 'image', prefix: 'IMAGE', defaultMode: 'edit',
});
const handleVideoLookup = (req, res, pathname, url) => handleMediaLookup(req, res, pathname, url, {
  basePath: '/v1/videos/', query: queryVideo, label: 'video', prefix: 'VIDEO',
});
const handleImageLookup = (req, res, pathname, url) => handleMediaLookup(req, res, pathname, url, {
  basePath: '/v1/images/', query: queryImage, label: 'image', prefix: 'IMAGE',
});

// ── OpenAI Images 兼容门面 ────────────────────────────────────────────────
/*
 * 标准客户端（Cherry Studio / Open WebUI / LobeChat）只认
 * `POST /v1/images/generations` 的同步语义，不认本项目的异步任务 id。
 * 这里复用现有 submitImage/queryImage：提交后最多等 N 秒；同步完成直接回
 * `{created,data:[{url|b64_json}]}`，仍未完成回 202 + job id（非标准降级，
 * 文档会说明客户端可能不认）。自定义 `/v1/images` 保持原样。
 */
const OPENAI_IMAGE_SYNC_WAIT_S = numEnv('WORKBUDDY_IMAGE_SYNC_WAIT_S', 90, { min: 0, max: 300 });
const OPENAI_IMAGE_B64_MAX_BYTES = numEnv('WORKBUDDY_IMAGE_B64_MAX_BYTES', 20 * 1024 * 1024, { min: 1024 });
const OPENAI_IMAGE_ALLOWED_FIELDS = new Set([
  'prompt', 'model', 'n', 'size', 'quality', 'response_format', 'style', 'user',
  'background', 'moderation', 'output_compression', 'output_format', 'partial_images', 'stream',
]);
const isOpenAIImageTerminal = isTerminalMediaStatus;

function openAIImageError(res, status, message, code = 'IMAGE_INVALID_INPUT') {
  return json(res, status, {
    error: { message: `workbuddy-bridge: ${message}`, type: 'image_generation_error', code },
  });
}

async function imageUrlToBase64(url) {
  /*
   * 产物地址可能是 http（COS 签名地址）：上游给的就是 http，这里不能按
   * 「输入 URL 必须 https」去拦，否则 b64_json 响应格式直接 502。
   * 内网/本机拦截仍由 publicArtifactUrl 保证。
   */
  const safe = publicArtifactUrl(url, 'image output URL', 'IMAGE_NO_OUTPUT');
  const res = await fetch(safe, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`image download failed HTTP ${res.status}`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > OPENAI_IMAGE_B64_MAX_BYTES) {
    throw new Error(`image is larger than ${OPENAI_IMAGE_B64_MAX_BYTES} bytes`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > OPENAI_IMAGE_B64_MAX_BYTES) {
    throw new Error(`image is larger than ${OPENAI_IMAGE_B64_MAX_BYTES} bytes`);
  }
  return buf.toString('base64');
}

async function handleOpenAIImagesGenerations(req, res) {
  const startedAt = Date.now();
  let raw;
  try {
    raw = await readBody(req);
  } catch (e) {
    if (e.code === 'BODY_TOO_LARGE') {
      recordRequest({
        model: 'image', kind: 'image', stream: false, ms: Date.now() - startedAt,
        ok: false, status: 413, code: 'IMAGE_PAYLOAD_TOO_LARGE',
        error: `image request body exceeds ${MAX_BODY_BYTES} bytes`,
      });
      return rejectTooLarge(req, res, 'openai', oversizeMessage(e, 'image'),
        'IMAGE_PAYLOAD_TOO_LARGE');
    }
    if (isClientAbortError(e)) return; // 客户端已断开：不回响应、不记失败
    throw e;
  }
  let body;
  try { body = JSON.parse(raw); }
  catch { return openAIImageError(res, 400, 'invalid JSON body'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return openAIImageError(res, 400, 'body must be a JSON object');
  }
  const unknown = Object.keys(body).filter((key) => !OPENAI_IMAGE_ALLOWED_FIELDS.has(key));
  if (unknown.length) {
    return openAIImageError(res, 400,
      `unknown field(s): ${unknown.join(', ')}; accepted: ${[...OPENAI_IMAGE_ALLOWED_FIELDS].join(', ')}`);
  }
  if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
    return openAIImageError(res, 400, 'prompt is required');
  }
  const n = body.n === undefined ? 1 : Number(body.n);
  if (!Number.isInteger(n) || n !== 1) {
    return openAIImageError(res, 400, 'n must be 1 (multiple images would multiply billing)');
  }
  const responseFormat = body.response_format === undefined ? 'url' : body.response_format;
  if (responseFormat !== 'url' && responseFormat !== 'b64_json') {
    return openAIImageError(res, 400, 'response_format must be "url" or "b64_json"');
  }
  if (body.stream === true) {
    return openAIImageError(res, 400, 'stream=true is not supported; use the custom /v1/images job API');
  }

  const input = {
    prompt: body.prompt,
    mode: 'generate',
    ...(body.size !== undefined ? { size: body.size } : {}),
    ...(body.quality !== undefined ? { quality: body.quality } : {}),
  };
  const resolved = await mediaAuth('IMAGE');
  if (resolved.error) return json(res, resolved.error.status, resolved.error.body);
  try {
    let balanceBefore = null;
    const submitted = await withMediaIdempotency(req, res, 'image', resolved.auth, () => submitImage(resolved.auth, input, {
      baseUrl: VIDEO_BASE_OVERRIDE || undefined,
      maxBodyBytes: MAX_BODY_BYTES,
      onBeforeRequest: async () => { balanceBefore = await quotaBalance(resolved.auth); },
    }));
    const failedAtSubmit = isFailedMediaStatus(submitted.status);
    const balanceAfter = failedAtSubmit ? null : await quotaBalance(resolved.auth);
    const creditEstimate = balanceBefore !== null && balanceAfter !== null && balanceBefore > balanceAfter
      ? Math.round((balanceBefore - balanceAfter) * 10000) / 10000
      : null;

    let media = submitted;
    const deadline = Date.now() + OPENAI_IMAGE_SYNC_WAIT_S * 1000;
    while (!isOpenAIImageTerminal(media.status) && Date.now() < deadline) {
      const waitMs = Math.min(Math.max(0, deadline - Date.now()), MAX_VIDEO_WAIT_MS);
      try {
        media = await queryImage(resolved.auth, media.id, {
          baseUrl: VIDEO_BASE_OVERRIDE || undefined,
          waitMs,
        });
      } catch (e) {
        log('openai images: query while waiting failed', e.message);
        break;
      }
    }

    const failed = isFailedMediaStatus(media.status);
    const terminal = isOpenAIImageTerminal(media.status);
    let httpStatus = terminal ? (failed ? 400 : 200) : 202;
    let payload;
    if (terminal && failed) {
      payload = {
        error: {
          message: `workbuddy-bridge: ${media.error?.message || 'image generation failed'}`,
          type: 'image_generation_error',
          code: 'IMAGE_GENERATION_FAILED',
        },
      };
    } else if (terminal) {
      const url = media.output?.url;
      if (!url) {
        httpStatus = 502;
        payload = {
          error: {
            message: 'workbuddy-bridge: image completed but upstream returned no https output; query again later',
            type: 'image_generation_error',
            code: 'IMAGE_NO_OUTPUT',
          },
        };
      } else if (responseFormat === 'b64_json') {
        try {
          payload = { created: Math.floor(Date.now() / 1000), data: [{ b64_json: await imageUrlToBase64(url) }] };
        } catch (e) {
          httpStatus = 502;
          payload = {
            error: {
              message: `workbuddy-bridge: ${e.message}`,
              type: 'image_generation_error',
              code: 'IMAGE_NO_OUTPUT',
            },
          };
        }
      } else {
        payload = { created: Math.floor(Date.now() / 1000), data: [{ url }] };
      }
    } else {
      // 非标准降级：标准客户端可能不认 202；文档要求调用方按 job id 查询。
      payload = {
        id: media.id,
        object: 'image',
        status: media.status,
        sync: false,
        created: Math.floor(Date.now() / 1000),
        model: media.model || '',
      };
    }

    recordRequest({
      model: 'image', kind: 'image', stream: false, ms: Date.now() - startedAt,
      ok: httpStatus === 200 || httpStatus === 202,
      status: httpStatus,
      code: httpStatus === 400 ? 'IMAGE_GENERATION_FAILED'
        : httpStatus === 502 ? 'IMAGE_NO_OUTPUT' : null,
      ...(httpStatus === 400 || httpStatus === 502
        ? { error: payload?.error?.message || 'image generation failed' }
        : {}),
      ...(!failed && creditEstimate !== null ? { creditEstimate } : {}),
    });
    const headers = {
      'Cache-Control': 'no-store',
      ...(httpStatus === 202 ? {
        'X-WorkBuddy-Job-Id': media.id,
        Location: `/v1/images/${media.id}`,
        'Retry-After': '5',
      } : {}),
    };
    return json(res, httpStatus, payload, headers);
  } catch (e) {
    recordRequest({
      model: 'image', kind: 'image', stream: false, ms: Date.now() - startedAt,
      ok: false, status: e?.status || 502, code: e?.code || null, error: e?.message || String(e),
    });
    return respondMediaError(res, e, 'IMAGE');
  }
}

/**
 * 搜索端的头与 chat 不同：对齐官方 WorkBuddy 5.13.2 内置 CLI `performWebSearch`
 * (`User-Agent: CLI/<ver>`, `X-Product: SaaS`, `X-Agent-Core: agent-cli`, `X-Client-*`,
 * 以及国内版 `X-Device-Token`)。
 */
function buildSearchHeaders(auth, conversationId) {
  const version = searchVersionFor(auth);
  const messageId = uuidv7NoDash();
  const convReqId = uuidv7NoDash();
  const h = {
    Accept: 'application/json',
    'Content-Type': 'application/json;charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    'User-Agent': `CLI/${version}`,
    Authorization: `Bearer ${API_KEY || auth.access}`,
    'X-Agent-Intent': 'craft',
    'X-Agent-Runtime': 'local-agent',
    'X-Agent-Core': 'agent-cli',
    'X-Conversation-ID': conversationId || uuidv7(),
    'X-Conversation-Request-ID': convReqId,
    'X-Conversation-Message-ID': messageId,
    'X-Request-ID': messageId,
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': version,
    ...clientIdentityHeaders(auth, version),
    'X-Department-Info': '',
    ...deviceTokenHeaders(auth),
  };
  const userId = auth.userId || auth.uid;
  if (userId) h['X-User-Id'] = userId;
  return h;
}

/** 一次搜索请求；401/403 时刷新/接管凭据后重试一次（与 chat 路径一致）。 */
async function searchUpstream(auth, requestBody, conversationId, clientSignal) {
  /*
   * 端点必须**按每次 attempt 的凭据**重算：401/403 后可能换到另一个来源/区域的
   * 账号（国内 copilot.tencent.com vs 国际 www.workbuddy.ai）。用第一次的
   * endpoint 会把新区域令牌发到旧区域搜索网关，必然再次 401。
   */
  const endpointFor = (a) => `${searchBaseFor(a)}${SEARCH_PATH}`;
  /*
   * 整个搜索（含 401 刷新、换凭据、5xx 重试）共享一个预算。原先每个 attempt
   * 各算一次 20s，最坏会把一次搜索拖到 ~80s；dsh 早就放弃了，桥却还在扣额度。
   */
  const deadline = Date.now() + SEARCH_TIMEOUT_MS;
  const timeoutError = () => {
    const err = /** @type {Error & { code?: string }} */ (new Error(
      `web search timed out after ${SEARCH_TIMEOUT_MS}ms`,
    ));
    err.code = 'WEB_SEARCH_TIMEOUT';
    return err;
  };
  const abortedError = () => {
    const err = /** @type {Error & { code?: string }} */ (new Error('web search aborted'));
    err.code = 'WEB_SEARCH_ABORTED';
    return err;
  };
  const attempt = async (a) => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw timeoutError();
    const timeoutSignal = AbortSignal.timeout(remaining);
    const signal = combineAbortSignals([clientSignal, timeoutSignal]);
    try {
      await ensureDeviceToken(5000, a);
      const res = await fetch(endpointFor(a), {
        method: 'POST',
        // 与 WorkBuddy 客户端一致：允许网关做同站重定向（例如区域入口跳转）。
        redirect: 'follow',
        headers: { ...buildSearchHeaders(a, conversationId), ...deviceTokenHeaders(a) },
        body: JSON.stringify(requestBody),
        signal,
      });
      let text;
      try {
        text = await res.text();
      } catch (error) {
        if (clientSignal?.aborted) throw abortedError();
        const readError = /** @type {Error & { code?: string }} */ (new Error(
          `web search response read failed: ${error?.message || error}`,
        ));
        readError.code = 'WEB_SEARCH_TRANSPORT';
        throw readError;
      }
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* 非 JSON 原文留给错误处理 */ }
      return { res, text, parsed };
    } catch (error) {
      // 先看调用方取消：fetch/undici 的 abort 错误也可能自带 code（如 ABORT_ERR），
      // 不能因为“有 code”就把取消误报成上游 502。
      if (clientSignal?.aborted) throw abortedError();
      if (error?.code === 'WEB_SEARCH_TRANSPORT'
        || error?.code === 'WEB_SEARCH_ABORTED'
        || error?.code === 'WEB_SEARCH_TIMEOUT') throw error;
      const timeout = error?.name === 'TimeoutError' || /timeout|timed out/i.test(String(error?.message || ''));
      const err = /** @type {Error & { code?: string }} */ (new Error(
        timeout ? `web search timed out after ${SEARCH_TIMEOUT_MS}ms` : `web search request failed: ${error?.message || error}`,
      ));
      err.code = timeout ? 'WEB_SEARCH_TIMEOUT' : 'WEB_SEARCH_TRANSPORT';
      throw err;
    }
  };

  let currentAuth = auth;
  let result = await attempt(currentAuth);
  if (upstreamAuthFailure(result.res, result.parsed)
    && currentAuth.source !== 'api-key' && currentAuth.refresh) {
    const next = await refreshAuth(currentAuth).catch(() => null);
    if (next) {
      currentAuth = next;
      result = await attempt(currentAuth);
    }
  }
  if (upstreamAuthFailure(result.res, result.parsed)) {
    const alt = await resolveCredentialAlternative(currentAuth).catch(() => null);
    if (alt) {
      let fresh = alt;
      if (fresh.refresh && fresh.expiresAt - REFRESH_SKEW_MS < Date.now()) {
        const next = await refreshAuth(fresh).catch(() => null);
        if (next) fresh = next;
      }
      currentAuth = fresh;
      result = await attempt(currentAuth);
    }
  }
  // 与 chat 路径一致：搜索网关的短时 5xx 也原样重试（只重试常见的四个状态码）。
  for (let i = 0; UPSTREAM_5XX_RETRY_STATUSES.has(result.res.status) && i < UPSTREAM_5XX_RETRIES; i += 1) {
    const wait = UPSTREAM_5XX_RETRY_DELAY_MS * (i + 1);
    if (wait > 0) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw timeoutError();
      await sleep(Math.min(wait, remaining));
      if (Date.now() >= deadline) throw timeoutError();
    }
    result = await attempt(currentAuth);
  }
  return { ...result, endpoint: endpointFor(currentAuth) };
}

/**
 * 调 WorkBuddy 搜索并归一化。结果按 maxResults 截断；错误码区分凭据/限流/上游。
 * 不记录 query 原文（用户内容），只记录结果数与耗时。
 * @param {{ query: string, maxResults?: number, allowedDomains?: string[], freshness?: string }} request
 * @param {{ conversationId?: string, signal?: AbortSignal }} [options]
 */
async function workbuddySearch({ query, maxResults = SEARCH_DEFAULT_MAX_RESULTS, allowedDomains, freshness }, { conversationId, signal } = {}) {
  const auth = await resolveAuth();
  const requestBody = {
    query,
    type: 'text2text',
    max_results: Math.min(Math.max(Number(maxResults) || 5, 1), SEARCH_MAX_RESULTS),
    ...(Array.isArray(allowedDomains) && allowedDomains.length
      ? { allowed_domains: allowedDomains.filter((d) => typeof d === 'string' && d.trim()).slice(0, 20) }
      : {}),
    ...(typeof freshness === 'string' && SEARCH_FRESHNESS_RE.test(freshness) ? { freshness } : {}),
  };
  const startedAt = Date.now();
  const { res, text, parsed, endpoint } = await searchUpstream(auth, requestBody, conversationId, signal);
  if (res.status === 401 || res.status === 403) {
    const err = /** @type {Error & { code?: string, status?: number }} */ (new Error(
      auth.source === 'api-key'
        ? 'workbuddy search rejected the API key — check WORKBUDDY_SEARCH_BASE / credentials'
        : auth.source === 'plugin'
          ? 'workbuddy search login expired — re-login in the WorkBuddy plugin panel'
          : 'workbuddy search login expired — re-login in the WorkBuddy desktop app',
    ));
    err.code = 'WEB_SEARCH_AUTH';
    err.status = 502;
    throw err;
  }
  if (!res.ok) {
    const err = /** @type {Error & { code?: string, status?: number, retryAfterMs?: number }} */ (new Error(
      String(parsed?.msg || parsed?.message || text || `workbuddy search HTTP ${res.status}`).slice(0, 300),
    ));
    err.code = res.status === 429 || Number(parsed?.code) === 15001 ? 'WEB_SEARCH_RATE_LIMITED' : 'WEB_SEARCH_UPSTREAM';
    err.status = res.status === 429 || Number(parsed?.code) === 15001 ? 429 : 502;
    err.retryAfterMs = upstreamRetryAfterMs(res, text) ?? 5000;
    throw err;
  }
  /*
   * 上游 200 但返回 HTML / 空体时，JSON.parse 会得到 null；旧逻辑把它当成
   * “0 条结果”回 200，面板自检也会通过 —— 故障被伪装成成功。这里把
   * “不是对象 / 没有 results 数组”明确归为上游错误。
   */
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = /** @type {Error & { code?: string, status?: number }} */ (new Error(
      'workbuddy search returned a non-JSON response',
    ));
    err.code = 'WEB_SEARCH_UPSTREAM';
    err.status = 502;
    throw err;
  }
  if (parsed.code !== undefined && Number(parsed.code) !== 0) {
    const code = Number(parsed.code);
    const err = /** @type {Error & { code?: string, status?: number, retryAfterMs?: number }} */ (new Error(
      String(parsed.msg || parsed.message || `workbuddy search error ${parsed.code}`).slice(0, 300),
    ));
    err.code = code === 15001 ? 'WEB_SEARCH_RATE_LIMITED' : 'WEB_SEARCH_UPSTREAM';
    err.status = code === 15001 ? 429 : 502;
    err.retryAfterMs = upstreamRetryAfterMs(res, text) ?? 5000;
    throw err;
  }
  const data = parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)
    ? parsed.data
    : parsed;
  if (!Array.isArray(data.results)) {
    const err = /** @type {Error & { code?: string, status?: number }} */ (new Error(
      'workbuddy search response is missing a results array',
    ));
    err.code = 'WEB_SEARCH_UPSTREAM';
    err.status = 502;
    throw err;
  }
  const rawResults = data.results;
  const results = rawResults
    // 只接受 http(s) 绝对地址：避免把 javascript:/file: 之类的结果交给下游渲染。
    .filter((r) => r && typeof r.url === 'string' && /^https?:\/\//i.test(r.url))
    .map((r) => ({
      title: typeof r.title === 'string' && r.title ? r.title : r.url,
      url: r.url,
      snippet: typeof r.snippet === 'string' ? r.snippet : '',
      ...(typeof r.site === 'string' && r.site ? { site: r.site } : {}),
      ...(typeof r.favicon === 'string' && r.favicon ? { favicon: r.favicon } : {}),
      // 不同搜索网关的日期字段名不一；有就带上，没有不影响 provider。
      ...(typeof (r.publishedAt || r.published_at || r.page_age || r.date) === 'string'
        ? { publishedAt: r.publishedAt || r.published_at || r.page_age || r.date }
        : {}),
    }));
  const truncated = results.length > requestBody.max_results;
  const capped = truncated ? results.slice(0, requestBody.max_results) : results;
  return {
    provider: typeof data.provider === 'string' ? data.provider : '',
    results: capped,
    total_results: Number(data.total_results) || capped.length,
    response_time_ms: Number(data.response_time_ms) || (Date.now() - startedAt),
    truncated,
    endpoint,
    status: res.status,
  };
}

/**
 * dsh 的 `dsh-web-search-deepseek` provider 通过 Anthropic Messages 发送
 * `web_search_20250305`。桥在这里识别这种请求，直接返回 WorkBuddy 搜索结果
 * 的 Anthropic 形状（web_search_tool_result + text citations），不再打 DeepSeek。
 */
function nativeSearchTool(body) {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  return tools.find((t) => t && (t.type === 'web_search_20250305'
    || (t.type === 'web_search' && t.name === 'web_search')));
}

function extractNativeSearchQuery(body) {
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  // 只取**最后一条 user**：最后一条是图片/空文本时不能回头搜更早的旧问题。
  let message = null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') { message = messages[i]; break; }
  }
  if (!message) return '';
  const text = typeof message.content === 'string'
    ? message.content
    : Array.isArray(message.content)
      ? message.content.map((part) => (part && part.type === 'text' ? part.text || '' : '')).join('\n')
      : '';
  return text.replace(/^\s*Perform a web search for the query:\s*/i, '').trim();
}

function anthropicSearchMessage(model, search, query) {
  const toolUseId = `srvtoolu_${trace().slice(0, 24)}`;
  /** @type {any[]} */
  const blocks = [{
    // Anthropic 的 tool_use_id 必须指向同一响应里的 server_tool_use；原实现
    // 只回 tool_result，严格客户端会把它当成悬空引用。dsh provider 按 type
    // 过滤，不依赖块顺序，因此补在前面是安全的。
    type: 'server_tool_use',
    id: toolUseId,
    name: 'web_search',
    input: { query },
  }, {
    type: 'web_search_tool_result',
    tool_use_id: toolUseId,
    content: search.results.map((r) => ({
      type: 'web_search_result',
      title: r.title,
      url: r.url,
      ...(r.publishedAt ? { page_age: r.publishedAt } : {}),
    })),
  }];
  const citations = search.results
    .filter((r) => r.snippet)
    .map((r) => ({
      type: 'web_search_result_location',
      url: r.url,
      title: r.title,
      cited_text: r.snippet,
    }));
  if (citations.length) blocks.push({ type: 'text', text: '', citations });
  return {
    id: `msg_${trace().slice(0, 24)}`,
    type: 'message',
    role: 'assistant',
    model,
    content: blocks,
    stop_reason: 'end_turn',
    stop_sequence: null,
    /*
     * 不伪造 encrypted_content / encrypted_index：它们是 Anthropic 侧生成、
     * 用于多轮回放的 opaque 字段，桥无法凭空签发。dsh provider 只消费
     * web_search_tool_result 与 citations，因此这里如实省略。
     */
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      /*
       * Claude Code 读这两个字段算上下文占用；native search 走的是本地桥的
       * 搜索分支、没有 prompt cache，但**字段不能缺**（缺字段时部分客户端
       * 会当成 undefined 参与运算）。
       */
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
      server_tool_use: { web_search_requests: 1 },
    },
  };
}

// ── Upstream call (with refresh retry and transient-400 retry) ───────────
/**
 * 用 node:http/https + keep-alive Agent 发一次上游请求，返回 IncomingMessage。
 *
 * 为什么不用全局 fetch：Node 内建 fetch（undici）的连接池不开放、空闲连接只留
 * ~4 秒，达不到「跨请求复用 TLS 连接」的目的。node:http 的 Agent 可以。
 * 返回的 res 兼容 bridge 现有消费方式（res.ok / res.status / res.text() /
 * res.body.getReader() 由下面的 shim 补齐）。
 */
/**
 * 对话 POST 请求体 gzip 压缩开关（对齐官方 5.13.2 `GzipRequestProcessor`，`RequestBodyGzip: true`）：
 *   - `WORKBUDDY_CHAT_GZIP=0/false/off` 强制关闭；
 *   - `WORKBUDDY_CHAT_GZIP=1/true/on` 强制开启（含本地 HTTP 测试桩）；
 *   - 默认（auto）：所有 HTTPS 官方上游自动开启，HTTP 本地测试桩默认不压缩，且遇到 415/400 编码拒绝时
 *     本进程自动降级明文重试一次。
 */
const CHAT_GZIP_MODE = (() => {
  const raw = String(process.env.WORKBUDDY_CHAT_GZIP ?? '').trim().toLowerCase();
  if (/^(?:0|false|off|no)$/.test(raw)) return 'off';
  if (/^(?:1|true|on|yes)$/.test(raw)) return 'on';
  return 'auto';
})();
let chatGzipDisabledByUpstream = false;

function shouldCompressChatBody(url, compressBody) {
  if (!compressBody || chatGzipDisabledByUpstream || LEGACY_IDENTITY) return false;
  if (CHAT_GZIP_MODE === 'off') return false;
  if (CHAT_GZIP_MODE === 'on') return true;
  return url.protocol === 'https:';
}

async function upstreamRequest(endpointUrl, { headers, body, signal, auth = null, compressBody = false }) {
  await ensureDeviceToken(5000, auth || 'cn');
  const url = new URL(endpointUrl);
  const doRequest = url.protocol === 'https:' ? httpsRequest : httpRequest;
  let wireBody = body;
  let gzipped = false;
  if (wireBody !== undefined && shouldCompressChatBody(url, compressBody)) {
    const rawBuf = Buffer.isBuffer(wireBody) ? wireBody : Buffer.from(String(wireBody), 'utf8');
    if (rawBuf.length > 0) {
      wireBody = gzipSync(rawBuf);
      gzipped = true;
    }
  }
  /*
   * 显式给 Content-Length：不设时 Node 会退回 `Transfer-Encoding: chunked`，
   * 上游要按块重组 1MB+ 的请求体；给长度后网关可以直接按总量读取与分配。
   * 大上下文（实测单次 40 万 token）下这是每个请求都要付一次的固定成本。
   */
  const payloadLength = wireBody === undefined ? 0 : Buffer.byteLength(wireBody);
  const finalHeaders = {
    ...headers,
    ...deviceTokenHeaders(auth || 'cn'),
    ...(gzipped ? { 'Content-Encoding': 'gzip' } : {}),
    'Content-Length': String(payloadLength),
  };
  return new Promise((resolve, reject) => {
    let settled = false;
    let queueTimer = null;
    let headerTimer = null;
    const clearQueueTimer = () => {
      if (queueTimer) { clearTimeout(queueTimer); queueTimer = null; }
    };
    const clearHeaderTimer = () => {
      if (headerTimer) { clearTimeout(headerTimer); headerTimer = null; }
    };

    const req = doRequest(
      {
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port || (url.protocol === 'https:' ? 443 : 80),
        path: `${url.pathname}${url.search}`,
        method: 'POST',
        headers: finalHeaders,
        agent: agentFor(url.protocol),
      },
      (res) => {
        clearQueueTimer();
        clearHeaderTimer();
        /** @type {any} */ (res)._requestGzipped = gzipped;
        resolve(res);
      },
    );
    req.once('socket', () => {
      if (settled) return;
      clearQueueTimer();
      // 连接建立后到响应头到达也不能无限等（DNS 卡住/TCP 半开/网关不响应）。
      if (UPSTREAM_FIRST_BYTE_TIMEOUT_MS > 0) {
        headerTimer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const error = /** @type {Error & { code?: string }} */ (new Error(
            `upstream response-header timeout after ${UPSTREAM_FIRST_BYTE_TIMEOUT_MS}ms`,
          ));
          error.code = 'UPSTREAM_FIRST_BYTE_TIMEOUT';
          req.destroy(error);
          reject(error);
        }, UPSTREAM_FIRST_BYTE_TIMEOUT_MS);
      }
    });
    if (UPSTREAM_QUEUE_TIMEOUT_MS > 0) {
      queueTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const error = /** @type {Error & { code?: string }} */ (new Error(
          `upstream socket queue timeout after ${UPSTREAM_QUEUE_TIMEOUT_MS}ms (maxSockets=${MAX_UPSTREAM_SOCKETS})`,
        ));
        error.code = 'UPSTREAM_QUEUE_TIMEOUT';
        req.destroy(error);
        reject(error);
      }, UPSTREAM_QUEUE_TIMEOUT_MS);
    }
    req.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearQueueTimer();
      clearHeaderTimer();
      reject(error);
    });
    if (signal) {
      if (signal.aborted) { req.destroy(new Error('aborted')); return; }
      const onAbort = () => req.destroy(new Error(signal.reason?.message || 'aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => signal.removeEventListener('abort', onAbort));
      req.on('response', (res) => res.on('close', () => signal.removeEventListener('abort', onAbort)));
    }
    req.end(wireBody);
  });
}

/**
 * 从响应到达的那一刻起**就**开始攒数据，与调用方何时消费无关。
 *
 * 为什么必须在拿到响应时立刻挂监听：`IncomingMessage` 是「热」流 ——
 * 数据在网卡到达就派发，没有暂停机制。真实调用链里，响应回到
 * `callUpstream` 之后还要先等 `refreshAuth`（失败路径有 8 秒超时）
 * 才轮到读体；这段时间里没人 `data`/`end` 监听，等轮到读时流早已
 * `complete && destroyed`，**事件永远不会再触发**，`text()` 永久挂起、
 * 客户端只看到超时。这不是理论风险，是实测复现的线上卡死（上游回
 * 401 + 非 JSON 体时必现）。
 */
function shimResponse(res) {
  const chunks = [];
  let done = false;
  let failure = null;
  let settle;
  const finished = new Promise((r) => { settle = r; });

  // 按 Content-Encoding 透明解压（出站带 Accept-Encoding: gzip, compress, deflate, br）
  const enc = String(res.headers?.['content-encoding'] || '').trim().toLowerCase();
  let stream = res;
  if (enc === 'gzip' || enc === 'x-gzip') {
    stream = res.pipe(createGunzip());
  } else if (enc === 'deflate' || enc === 'x-deflate') {
    stream = res.pipe(createInflate());
  } else if (enc === 'br') {
    stream = res.pipe(createBrotliDecompress());
  }

  stream.on('data', (c) => { chunks.push(c); });
  stream.on('end', () => { done = true; settle(); });
  stream.on('error', (e) => { failure = failure || e; done = true; settle(); });
  res.on('aborted', () => { failure = failure || new Error('upstream aborted'); done = true; settle(); });
  if (stream !== res) {
    res.on('error', (e) => { failure = failure || e; done = true; settle(); });
  }
  stream.on('close', () => {
    // 没等到 'end' 就 close = 连接被掐断：不能再等，否则永久挂起。
    if (!done) { failure = failure || new Error('upstream closed before response completed'); done = true; settle(); }
  });

  /*
   * 首字节超时放在这里，而不是 upstreamRequest：这里一进来就同步挂 data 监听，
   * 不会和 shimResponse 的缓冲抢流。只收到响应头、迟迟没有第一块体时才触发。
   */
  if (UPSTREAM_FIRST_BYTE_TIMEOUT_MS > 0) {
    let firstByteTimer = null;
    const clearFirstByteTimer = () => {
      if (firstByteTimer) { clearTimeout(firstByteTimer); firstByteTimer = null; }
    };
    firstByteTimer = setTimeout(() => {
      if (done) return;
      const error = /** @type {Error & { code?: string }} */ (new Error(
        `upstream first-byte timeout after ${UPSTREAM_FIRST_BYTE_TIMEOUT_MS}ms`,
      ));
      error.code = 'UPSTREAM_FIRST_BYTE_TIMEOUT';
      failure = failure || error;
      done = true;
      res.destroy(error);
      settle();
    }, UPSTREAM_FIRST_BYTE_TIMEOUT_MS);
    stream.once('data', clearFirstByteTimer);
    stream.once('end', clearFirstByteTimer);
    res.once('aborted', clearFirstByteTimer);
    stream.once('error', clearFirstByteTimer);
    stream.once('close', clearFirstByteTimer);
  }

  const bodyText = () => Buffer.concat(chunks).toString('utf8');

  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    headers: res.headers,
    requestGzipped: /** @type {any} */ (res)._requestGzipped === true,
    text: async () => {
      if (!done) await finished;
      if (failure) throw failure;
      return bodyText();
    },
    body: new ReadableStream({
      async start(controller) {
        // 数据可能已经在 `text()` 之外的时机攒好了：先补发缓冲区，再接力实时事件。
        let sent = 0;
        const flush = () => {
          // 直接入队 Buffer：它本身就是 Uint8Array，`new Uint8Array(buf)` 会整块拷贝。
          // 流式大响应下这段拷贝是纯开销（适配器只读内容，不改底层字节）。
          while (sent < chunks.length) controller.enqueue(chunks[sent++]);
        };
        for (;;) {
          flush();
          if (done) break;
          const before = chunks.length;
          await Promise.race([finished, new Promise((r) => stream.once('data', r))]);
          if (chunks.length === before && done) break;
        }
        flush();
        if (failure) controller.error(failure);
        else controller.close();
      },
      cancel() { res.destroy(); },
    }),
    // 诊断/重试逻辑用：这条连接是不是复用的（见 sendWithRetry）
    reusedSocket: res.reusedSocket === true,
  };
}

/**
 * 发送并处理「复用的空闲连接已被服务端掐断」：ECONNRESET / socket hang up
 * 发生在**复用** socket 且还没收到任何响应字节时，换新连接重试一次。
 */
// ── Local rate limiting (opt-in) ─────────────────────────────────────────
/**
 * 本地限流 —— 「保护账号配额」的唯一机制：单个失控的客户端（脚本 bug、
 * 死循环重试）能把账号打爆，而在此之前代码里零实现、文档里只有一句提醒。
 *
 * 两个独立旋钮、**默认全关**（0），关着时行为与没有本机制完全一致：
 *   WORKBUDDY_RATE_LIMIT_RPM               每分钟最多向上游发多少条
 *   WORKBUDDY_RATE_LIMIT_MIN_INTERVAL_MS   两条之间的最小间隔
 *
 * 超限行为（WORKBUDDY_RATE_LIMIT_MODE）：
 *   queue （默认）—— 排队等待，轮到再发（对齐 copilot-api 的 --wait 语义）；
 *   reject        —— 立刻 429 + Retry-After，适合会自行退避重试的客户端。
 *
 * 实现：许可分配走一条 promise 链**串行化** —— 并发请求按到达顺序排队，不惊群；
 * 等待循环对客户端断开敏感（abort 即退出队列，不占位）。闸门在读凭据 / 打上游
 * **之前**：被限流的请求不产生任何上游副作用。
 */
const RATE_LIMIT_RPM = Math.floor(numEnv('WORKBUDDY_RATE_LIMIT_RPM', 0, { min: 0 }));
const RATE_LIMIT_MIN_INTERVAL_MS = Math.floor(numEnv('WORKBUDDY_RATE_LIMIT_MIN_INTERVAL_MS', 0, { min: 0 }));
const RATE_LIMIT_MODE = process.env.WORKBUDDY_RATE_LIMIT_MODE === 'reject' ? 'reject' : 'queue';

const rateState = {
  /** scope -> { recent, lastStart, tail }：local 与每个 client key 各一个独立桶。 */
  byScope: new Map(),
  /** 触发计数：账本与控制台可见「被限流了多少次」。 */
  limited: 0,
};

/** 取（或建）调用方自己的限流桶 —— 桶之间互不影响（B2 凭据分层）。 */
function bucketFor(scope) {
  let bucket = rateState.byScope.get(scope);
  if (!bucket) {
    bucket = { recent: [], lastStart: 0, tail: Promise.resolve() };
    rateState.byScope.set(scope, bucket);
  }
  return bucket;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 现在能不能放行？不能则返回还需等待的毫秒数。 */
function rateWaitMs(now, bucket) {
  let wait = 0;
    if (RATE_LIMIT_RPM > 0) {
      const cutoff = now - 60_000;
      /* 一次性裁掉窗口外的旧时间戳：原先 while + shift() 每次搬整个数组，O(n²) → O(n) */
      let drop = 0;
      while (drop < bucket.recent.length && bucket.recent[drop] <= cutoff) drop += 1;
      if (drop) bucket.recent.splice(0, drop);
      if (bucket.recent.length >= RATE_LIMIT_RPM) {
      wait = Math.max(wait, bucket.recent[0] + 60_000 - now + 1);
    }
  }
  if (RATE_LIMIT_MIN_INTERVAL_MS > 0 && bucket.lastStart > 0) {
    wait = Math.max(wait, bucket.lastStart + RATE_LIMIT_MIN_INTERVAL_MS - now + 1);
  }
  return wait;
}

/**
 * 取一张「发往上游」的许可。
 * queue 模式等到许可返回；reject 模式超限抛 code=RATE_LIMITED（带 retryAfterMs）。
 * @returns {Promise<{ waitedMs: number, limited: boolean }>}
 */
async function acquireRateSlot(clientSignal, scope = 'local') {
  if (RATE_LIMIT_RPM <= 0 && RATE_LIMIT_MIN_INTERVAL_MS <= 0) return { waitedMs: 0, limited: false };
  const bucket = bucketFor(scope);
  const enter = Date.now();
  const prev = bucket.tail;
  let release;
  bucket.tail = new Promise((resolve) => { release = resolve; });
  await prev;
  let limited = false;
  try {
    for (;;) {
      const now = Date.now();
      const wait = rateWaitMs(now, bucket);
      if (wait <= 0) {
        bucket.recent.push(now);
        bucket.lastStart = now;
        return { waitedMs: now - enter, limited };
      }
      if (!limited) {
        limited = true;
        rateState.limited += 1;
        log(`rate limit engaged (mode=${RATE_LIMIT_MODE}): waiting ${wait}ms`);
      }
      if (RATE_LIMIT_MODE === 'reject') {
        // Node 惯用：给 Error 挂自定义字段（识别码 + Retry-After 毫秒数）
        const err = /** @type {Error & { code?: string, retryAfterMs?: number }} */ (new Error(`local rate limit exceeded; retry in ${Math.ceil(wait / 1000)}s`));
        err.code = 'RATE_LIMITED';
        err.retryAfterMs = wait;
        throw err;
      }
      if (clientSignal?.aborted) {
        const err = /** @type {Error & { code?: string }} */ (new Error('client aborted while waiting for a rate-limit slot'));
        err.code = 'RATE_LIMIT_ABORTED';
        throw err;
      }
      await sleep(Math.min(wait, 500));
    }
  } finally {
    release();
  }
}

/**
 * 上游限流统计（runtime only，不进账本/日志）。
 *
 * 按「账号 + 模型」记最近 10 分钟被上游 429 的次数，供插件/控制台 opt-in 的
 * 自动切号判断使用。只有**最终返回给客户端的 429** 才计数（桥内等待重试
 * 成功的不算），所以它反映的是用户真正看到的失败次数。
 *
 * 用**时间戳数组**而不是 `{count, lastAt}`：后者只要相邻两次 429 间隔不超过
 * 窗口，`count` 就一直累加 —— 稀疏的偶发限流攒到阈值同样会触发切号，
 * 而"最近 10 分钟到底几次"根本不是它算的东西。
 *
 * `WORKBUDDY_RATE_LIMIT_WINDOW_MS` 只给测试/高级调优用。
 */
const RATE_LIMIT_STATS_WINDOW_MS = numEnv('WORKBUDDY_RATE_LIMIT_WINDOW_MS', 10 * 60_000, { min: 1000, integer: true });
/** 每个 key 最多留多少个时间戳：超过阈值早已该切号，不需要无限增长。 */
const RATE_LIMIT_STATS_MAX = 200;
/** `${source}:${uid}\0${model}` -> number[]（429 发生时刻，升序） */
const rateLimitStats = new Map();
/**
 * 账号级额度上限（6004 / 14018）的最近一次命中。
 *
 * 与 `rateLimitStats` 分开：6004 的重置在数小时后，把它混进「10 分钟 N 次」
 * 的瞬时限流计数会让 opt-in 自动切号等一个毫无意义的次数。同类项目的共同
 * 做法是**一次额度上限就切号**；这里只记事实，判定在 `lib/failover.mjs`。
 * `resetAt` 来自上游文案（解析不到就是 0，不编造）。
 *
 * `${source}:${uid}\0${model}` -> `{ resetAt, lastAt }`
 */
const quotaResetStats = new Map();
/** 上一次统计所属的账号身份；变化时清空（切回旧账号不应被旧计数立刻踢走）。 */
let rateLimitIdentity = '';
/**
 * 最终以 401 收场的请求：`${source}:${uid}\0${model}` -> `{ lastAt, model }`。
 * 与 429 的滚动窗口分开记；按账号身份隔离（切到别的号不会带着旧号的记录），
 * 同一账号一旦有请求成功也立即清掉 —— 那说明上游已经认它了（例如重新登录）。
 */
const credentialInvalidStats = new Map();
/**
 * 刷新跳已确认吊销的账号身份（`source:uid` → 做出吊销结论时凭据的签发毫秒 `issuedAt`，未知记 0）。
 * 挂签发时刻基线而不是裸 Set：同一账号重新登录得到更晚签发的新令牌时，旧吊销记录自动失效，
 * 绝不会把新会话的瞬时网关 HTML 401 误杀成 session_dead。
 */
const credentialRevokedIdentities = new Map();
const rateLimitKey = (auth, model) => `${auth?.source || ''}:${auth?.uid || auth?.userId || ''}\0${model || ''}`;
function authIssuedAtMs(auth) {
  return Number(auth?.issuedAt) || Number(decodeJwt(auth?.access || '').iat || 0) * 1000 || 0;
}
function markCredentialRevoked(auth) {
  const ident = rateLimitKey(auth, '').split('\0')[0];
  if (!ident) return;
  const issued = authIssuedAtMs(auth);
  const prev = Number(credentialRevokedIdentities.get(ident)) || 0;
  credentialRevokedIdentities.set(ident, issued > prev ? issued : prev);
  sessionPresence.onRevoked(auth);
}
function isCredentialRevokedInMemory(auth) {
  const ident = rateLimitKey(auth, '').split('\0')[0];
  if (!ident || !credentialRevokedIdentities.has(ident)) return false;
  const revokedIssuedAt = Number(credentialRevokedIdentities.get(ident)) || 0;
  const curIssuedAt = authIssuedAtMs(auth);
  if (revokedIssuedAt > 0 && curIssuedAt > revokedIssuedAt) {
    credentialRevokedIdentities.delete(ident);
    return false;
  }
  return true;
}

/* ── 账号健康存储 + 凭据保险箱（持久化）───────────────────────────────────
 * 对齐 dsh-connect-workbuddy：每个账号的最近一次测量（ok/限流/耗尽/登录被拒…）落盘，
 * 出池与回池只按结论性证据；每个账号的续期凭据加密落盘（轮换后的 refreshToken 也保存），
 * 桌面登录文件仍只读不改，而「账号消失」由存档/保险箱双重兜底。
 */
const healthStoreFile = () => process.env.WORKBUDDY_ACCOUNT_HEALTH_FILE || join(RUNTIME_DATA_DIR, 'account-health.json');
let healthStore = { v: 1, accounts: {} };
let healthSaveTimer = null;
function loadAccountHealth() {
  try {
    const raw = JSON.parse(readFileSync(healthStoreFile(), 'utf8'));
    healthStore = normalizeHealthStore(raw);
  } catch { healthStore = { v: 1, accounts: {} }; }
}
function saveAccountHealthSoon() {
  // 账号健康是低频、小体积的事实文件：同步落盘（原子写），重启后仍保留出池/回池结论。
  try {
    mkdirSync(RUNTIME_DATA_DIR, { recursive: true });
    writeFileAtomic(healthStoreFile(), JSON.stringify({ v: 1, updatedAt: Date.now(), accounts: healthStore.accounts }), 0o600);
  } catch (e) { log('save account health failed', String(e?.message || e)); }
}
/** @param {string} region @param {string} uid @param {any} update @param {any} [authOrOpts] */
function recordAccountHealth(region, uid, update, authOrOpts = {}) {
  if (!uid) return;
  const key = accountHealthKey(region, uid);
  const opts = /** @type {any} */ (authOrOpts && typeof authOrOpts === 'object' ? authOrOpts : {});
  // 结论性失败才长期出池；普通成功的 live 请求不能清除已结论性失败（需手动测试/凭据更换/正余额）。
  const usedForSource = opts.auth || opts.usedAuth || null;
  const credSource = String(update.credSource || usedForSource?.source || '').trim();
  const updateEntry = {
    ...update,
    atMs: update.atMs || Date.now(),
    region: (region === 'global' || region === 'intl') ? 'global' : 'cn',
    ...(credSource ? { credSource } : {}),
  };
  const existing = healthStore.accounts[key];
  if (update.outcome === 'credential-rejected' && !(Number(updateEntry.issuedAt) > 0)) {
    // 记下「做出吊销结论时所用的那份凭据签发于何时」：之后读到更晚签发的新凭据（重新登录/续期）即作废旧结论。
    const used = opts.auth || opts.usedAuth || null;
    const issued = Number(used?.issuedAt) || 0;
    if (issued > 0) updateEntry.issuedAt = issued;
  }
  // 手动测试（manual:true）成功可以清除任何旧结论；普通 live 成功 / successOnly 不能清除结论性失败（需手动测试/凭据更换/正余额）。
  if (update.outcome === 'ok' && opts.manual !== true) {
    if (existing && ['credential-rejected', 'account-restricted', 'out-of-credit'].includes(existing.outcome)) return;
  }
  if (existing && update.outcome !== 'ok' && update.outcome !== 'credential-rejected'
    && shouldClearHealthForNewCredential(existing, Number(opts.credentialIssuedAt) || 0)) {
    // 调用方拿到了比失败结论更新的凭据（例如桌面登录文件重新签发）：旧结论作废，本次是新凭据下的真实测量。
    delete healthStore.accounts[key];
  }
  const merged = mergeProbe(healthStore.accounts[key], updateEntry);
  if (!merged) return;
  if (healthStore.accounts[key] && JSON.stringify(healthStore.accounts[key]) === JSON.stringify(merged)) return;
  healthStore.accounts[key] = merged;
  saveAccountHealthSoon();
  // 结论性登录失效 / 账号风控同步写日志并立即暂停会话心跳，防止继续轮询加重风控（#423）。
  if (merged.outcome === 'credential-rejected') {
    log('account health: credential-rejected', region, String(uid).slice(0, 8), String(merged.message || '').slice(0, 120));
    sessionPresence.onRevoked({ uid });
  } else if (merged.outcome === 'account-restricted') {
    log('account health: account-restricted', region, String(uid).slice(0, 8), String(merged.message || '').slice(0, 120));
    sessionPresence.onRevoked({ uid });
  }
}
/** 凭据更新：清掉旧登录失效结论；若仅是 token 刷新（preserveRestricted），保留 11140 账号风控与积分耗尽记录。 */
function clearAccountHealthOnNewCredential(region, uid, { preserveRestricted = false } = {}) {
  const key = accountHealthKey(region, uid);
  const existing = healthStore.accounts[key];
  const keepRestricted = preserveRestricted && existing
    && (existing.outcome === 'account-restricted' || existing.outcome === 'out-of-credit');
  if (existing && !keepRestricted) {
    delete healthStore.accounts[key];
    saveAccountHealthSoon();
  }
  // 刷新成功/重新签发：旧的「登录失效」标记作废。按账号身份清，不要求它此刻是 memoryAuth（换号后仍要清得到）。
  const id = String(uid || '');
  clearStickyUidForRegion(region === 'global' || region === 'intl' ? 'global' : 'cn');
  if (id) {
    if (!keepRestricted) autoCheckinByAccount.delete(id);
    poolDispatchCountByUid.delete(id);
    poolLastDispatchedByUid.delete(id);
    let changed = false;
    for (const key2 of [...credentialInvalidStats.keys()]) {
      if (String(key2).split('\0')[0].endsWith(':' + id)) { credentialInvalidStats.delete(key2); changed = true; }
    }
    if (changed) saveRateStateSoon();
    for (const ident of [...credentialRevokedIdentities.keys()]) if (String(ident).endsWith(':' + id)) credentialRevokedIdentities.delete(ident);
  }
}

/** 多号池配置（支持环境变量初始化 + /v1/pool/config 热更新）。 */
let poolFailoverAfterOverride = null;
let poolModePref = (() => {
  const raw = String(process.env.WORKBUDDY_POOL_MODE || '').trim().toLowerCase();
  return raw === 'off' || raw === 'failover' || raw === 'dispatch' ? raw : '';
})();
let poolStrategyPref = (() => {
  const raw = String(process.env.WORKBUDDY_POOL_STRATEGY || '').trim().toLowerCase();
  return raw === 'manual' ? 'manual' : 'smart';
})();
const poolExcludedUids = new Set(
  String(process.env.WORKBUDDY_POOL_EXCLUDE_UIDS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);
let poolRulesMap = parsePoolRulesInput(process.env.WORKBUDDY_POOL_RULES || '');

function parsePoolRulesInput(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    const s = raw.trim();
    if (!s) return {};
    try { obj = JSON.parse(s); } catch { return {}; }
  }
  const out = {};
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const uid = String(k || '').trim();
    if (!uid || !v || typeof v !== 'object') continue;
    const t = String(v.tier || 'auto').trim().toLowerCase();
    const tier = (t === 'prefer' || t === 'auto' || t === 'backup' || t === 'exclude') ? t : 'auto';
    const w = Number(v.weight);
    const weight = Number.isFinite(w) && w >= 1 ? Math.min(10, Math.round(w)) : 1;
    const r = Number(v.reserve);
    const reserve = Number.isFinite(r) && r > 0 ? Math.min(10_000_000, Math.round(r * 100) / 100) : 0;
    if (tier !== 'auto' || weight !== 1 || reserve > 0) {
      out[uid] = { tier, weight, reserve };
    }
  }
  return out;
}
const poolInflightByUid = new Map();
const poolDispatchCountByUid = new Map();
const poolLastDispatchedByUid = new Map();
const conversationAffinity = new Map(); // region + '\0' + convId -> { uid, at }
const AFFINITY_TTL_MS = 30 * 60_000;
const AFFINITY_MAX_ENTRIES = 500;

function effectiveFailoverAfter() {
  if (poolFailoverAfterOverride !== null) return poolFailoverAfterOverride;
  return numEnv('WORKBUDDY_ACCOUNT_FAILOVER_AFTER', 0, { min: 0, integer: true });
}

/** 账号池是否开启：WORKBUDDY_POOL_MODE=dispatch 可单独启用，或者开启了自动换号阈值且未设为 off。 */
function poolFailoverEnabled() {
  if (poolModePref === 'off') return false;
  if (poolModePref === 'dispatch') return true;
  return effectiveFailoverAfter() > 0;
}

/** 当前池运行策略：'off' | 'failover' | 'dispatch'（开启自动换号时默认 'dispatch' 多号协同共享）。 */
function poolMode() {
  if (!poolFailoverEnabled()) return 'off';
  return poolModePref || 'dispatch';
}

function getStickyUid(region, conv) {
  if (!conv || conv.source === 'random' || !conv.id) return '';
  const key = `${region}\0${conv.id}`;
  const rec = conversationAffinity.get(key);
  if (!rec) return '';
  if (Date.now() - rec.at > AFFINITY_TTL_MS) {
    conversationAffinity.delete(key);
    return '';
  }
  return rec.uid || '';
}

function setStickyUid(region, conv, uid) {
  if (!conv || conv.source === 'random' || !conv.id || !uid) return;
  const key = `${region}\0${conv.id}`;
  conversationAffinity.delete(key);
  conversationAffinity.set(key, { uid: String(uid), at: Date.now() });
  while (conversationAffinity.size > AFFINITY_MAX_ENTRIES) {
    const oldestKey = conversationAffinity.keys().next().value;
    if (oldestKey === undefined) break;
    conversationAffinity.delete(oldestKey);
  }
}

function clearStickyUidForRegion(region) {
  const prefix = `${region}\0`;
  for (const key of [...conversationAffinity.keys()]) {
    if (key.startsWith(prefix)) conversationAffinity.delete(key);
  }
}

/** 凭据保险箱目录：每账号一份加密记录（只存插件刷新所得，桌面文件只读）。 */
const accountVaultDir = () => join(RUNTIME_DATA_DIR, 'account-vault');
function vaultCredentialFile(region, uid) {
  return join(accountVaultDir(), region === 'global' ? 'global' : 'cn', createHash('sha256').update(String(uid)).digest('hex').slice(0, 32) + '.cred');
}

/**
 * 读取磁盘上所有账号的「统一凭据视图」：桌面登录文件 + 插件凭据 + 保险箱里更新过的副本。
 * 返回 Map<uid, Credential>（同一 uid 多份时取「更晚签发/刷新成功过」的那份）。
 * 绝不在返回或日志里泄露令牌。
 */
async function readPoolCredentials({ forceRefresh = false } = {}) {
  if (!forceRefresh && poolCredsCache.map && Date.now() - poolCredsCache.at < 15_000) {
    return new Map(poolCredsCache.map);
  }
  const byUid = new Map();
  try {
    const desktops = await readLocalAccounts();
    for (const d of desktops) {
      if (!d?.userId || !d.access) continue;
      const prev = byUid.get(d.userId);
      const cand = {
        source: 'desktop', uid: d.userId, userId: d.userId, access: d.access, refresh: d.refresh || '',
        expiresAt: d.expiresAt || 0, refreshExpiresAt: d.refreshExpiresAt || 0, issuedAt: d.issuedAt || 0,
        domain: d.domain || '', endpoint: d.endpoint || pickUpstream(d.domain || ''), enterpriseId: d.enterpriseId || '',
        tenantId: d.tenantId || '', nickname: d.nickname || '', uin: d.uin || '', authFile: d.authFile || '',
        region: d.region || (regionOfDomain(d.domain) === 'intl' ? 'global' : 'cn'), fileMtimeMs: d.mtimeMs || 0,
      };
      if (!prev || (Number(prev.fileMtimeMs) || 0) <= (cand.fileMtimeMs || 0)) byUid.set(d.userId, cand);
    }
  } catch { /* 桌面文件读不到：不影响其它来源 */ }
  try {
    const plugins = await readAllPluginCredentials();
    const now = Date.now();
    for (const p of plugins) {
      const uid = String(p?.uid || ''); if (!uid || !p.accessToken) continue;
      const prev = byUid.get(uid);
      const issuedAt = Number(p.issuedAtMs) || (p.updatedAt ? Date.parse(String(p.updatedAt)) || 0 : 0) || Number(decodeJwt(p.accessToken || '').iat || 0) * 1000 || 0;
      const cand = {
        source: 'plugin', uid, userId: uid, access: p.accessToken, refresh: p.refreshToken || '',
        expiresAt: Number(p.expiresAtMs) || 0, refreshExpiresAt: Number(p.refreshExpiresAtMs) || 0, issuedAt,
        domain: p.domain || (p.region === 'global' ? 'www.workbuddy.ai' : 'www.codebuddy.cn'),
        endpoint: normalizeCnEndpoint(p.endpoint, p.region === 'global' ? 'global' : 'cn'),
        enterpriseId: enterpriseIdOfCredential(p), tenantId: '', nickname: p.nickname || prev?.nickname || '', uin: prev?.uin || '', authFile: prev?.authFile || '',
        region: p.region === 'global' || /workbuddy\.ai|workbuddy\.cc|codebuddy\.ai/.test(String(p.domain || '')) ? 'global' : 'cn', fileMtimeMs: Number(p.mtimeMs) || 0,
      };
      // 同 uid 优先健康的独立插件 OAuth 凭据（不受桌面登出吊销影响）；插件本身不可用时保留桌面那份。
      const pluginHealthy = isPluginCredentialHealthy(p, { now, allowRefreshable: true });
      if (!prev || pluginHealthy || (prev.source === 'plugin' && (Number(prev.fileMtimeMs) || 0) <= (cand.fileMtimeMs || 0))) {
        byUid.set(uid, cand);
      }
    }
  } catch { /* 插件凭据读不到不影响 */ }
  // 保险箱副本：只有「比桌面/插件那份更新」（签发时间更晚，或桌面那份已过期而副本未过期）才覆盖。
  try {
    for (const region of ['cn', 'global']) {
      const dir = join(accountVaultDir(), region);
      let names = []; try { names = readdirSync(dir).filter((f) => f.endsWith('.cred')); } catch { continue; }
      for (const name of names) {
        try {
          const rec = await openCredential(readFileSync(join(dir, name), 'utf8'));
          if (!rec?.uid || !rec?.access) continue;
          const uid = String(rec.uid);
          const cur = byUid.get(uid);
          const newer = !cur
            || (Number(rec.issuedAt) > (Number(cur.issuedAt) || 0))
            || (Number(rec.expiresAt) > (Number(cur.expiresAt) || 0) && !(Number(cur.expiresAt) > Date.now()));
          if (!newer) continue;
          byUid.set(uid, {
            ...cur, source: cur?.source || 'vault', uid, userId: uid, access: rec.access, refresh: rec.refresh || cur?.refresh || '',
            expiresAt: Number(rec.expiresAt) || 0, refreshExpiresAt: Number(rec.refreshExpiresAt) || 0, issuedAt: Number(rec.issuedAt) || 0,
            domain: rec.domain || cur?.domain || '', endpoint: rec.endpoint || cur?.endpoint || pickUpstream(rec.domain || cur?.domain || ''),
            enterpriseId: rec.enterpriseId || cur?.enterpriseId || '', nickname: rec.nickname || cur?.nickname || '',
            uin: cur?.uin || '', authFile: cur?.authFile || '', region: rec.region || region || cur?.region || 'cn',
            vaulted: true,
          });
        } catch { /* 单个损坏不影响其它 */ }
      }
    }
  } catch { /* ignore */ }
  poolCredsCache = { at: Date.now(), map: new Map(byUid) };
  return byUid;
}

/**
 * 候选出池判定（按模型）：`model-busy` 只是**某个模型**忙，别的模型仍可用；
 * 冷却期过了自动回池（健康条目不会自动清除，旧代码 `else if outcome === 'model-busy' continue`
 * 会让该账号对该模型**永久**不再进候选）。
 */
function poolExclusion(health, model, now = Date.now()) {
  if (!health) return undefined;
  if (health.outcome === 'model-busy') {
    const sameModel = !health.modelId || health.modelId === model;
    if (!sameModel) return undefined;
  }
  return exclusionOf(health, now);
}

/**
 * 账号池 ctx：在开启自动换号且初始凭据来自桌面或插件 OAuth 时，为本次请求准备同区候选名单
 * （不含初始账号；按可用性、健康结论与余额快照排序）。失败安全：任何异常都退化成单账号。
 */
async function buildPoolCtx(initialAuth, model, conv = null) {
  try {
    const mode = poolMode();
    if (mode === 'off') return { eligible: false, initialAuth };
    if (!initialAuth || (initialAuth.source !== 'desktop' && initialAuth.source !== 'plugin')) return { eligible: false, initialAuth };
    const envSourcePin = CREDENTIAL_SOURCE_PINNED ? CREDENTIAL_SOURCE_ENV : '';
    const region = upstreamRegion(initialAuth) === 'intl' ? 'global' : 'cn';
    const initialUid = String(initialAuth.userId || initialAuth.uid || '');

    const loadEligible = async (includeInitial = false) => {
      const creds = await readPoolCredentials();
      const now = Date.now();
      const candidates = [];
      const seenUids = new Set();
      const consider = (uid, c) => {
        if (!uid || seenUids.has(uid)) return;
        seenUids.add(uid);
        if (!includeInitial && uid === initialUid) return;
        if (poolExcludedUids.has(uid) || poolRulesMap[uid]?.tier === 'exclude') return;
        if (envSourcePin === 'plugin' && c.source !== 'plugin') return;
        if (envSourcePin === 'desktop' && c.source !== 'desktop') return;
        const r = c.region === 'global' ? 'global' : 'cn';
        if (r !== region) return; // 绝不跨区
        if (!(c.expiresAt > now + 30_000)) return;
        const health = healthStore.accounts[accountHealthKey(r, uid)];
        const skipBecauseDesktopRevoked = health?.outcome === 'credential-rejected'
          && health?.credSource === 'desktop'
          && c.source === 'plugin';
        const excludedBy = skipBecauseDesktopRevoked ? undefined : poolExclusion(health, model, now);
        if (excludedBy) return;
        candidates.push({ uid, key: accountHealthKey(r, uid), c, health, quota: poolQuotaSnapshots.get(accountHealthKey(r, uid)) });
      };
      if (includeInitial && initialUid) {
        const fromCreds = creds.get(initialUid);
        consider(initialUid, fromCreds || initialAuth);
      }
      for (const [uid, c] of creds) consider(uid, c);
      return candidates;
    };

    if (mode === 'dispatch') {
      const allEligible = await loadEligible(true);
      const stickyUid = getStickyUid(region, conv);
      const decision = selectCollaborativeAccount(allEligible, {
        now: Date.now(),
        region,
        primaryUid: initialUid,
        stickyUid,
        inflightByUid: poolInflightByUid,
        dispatchCountByUid: poolDispatchCountByUid,
        lastDispatchedByUid: poolLastDispatchedByUid,
        excludedUids: poolExcludedUids,
        poolRules: poolRulesMap,
        strategy: poolStrategyPref,
      });
      const ordered = decision.ordered || [];
      const chosen = decision.selected?.c || initialAuth;
      const chosenUid = String(chosen?.userId || chosen?.uid || initialUid || '');
      const rest = ordered.filter((x) => String(x.uid) !== chosenUid);
      if (allEligible.length > 1) {
        log(`pool dispatch (${decision.reason}): ${chosenUid.slice(0, 8)} pool=${allEligible.length}`);
      }
      return {
        eligible: true,
        mode: 'dispatch',
        conv,
        initialAuth: chosen,
        region,
        getCandidates: async () => rest,
      };
    }

    let loaded = null;
    const getCandidates = async () => {
      if (loaded) return loaded;
      const raw = await loadEligible(false);
      const ranked = rankPoolCandidates(raw, { now: Date.now(), region });
      if (ranked.length) {
        log('pool ctx: candidates=' + ranked.length, ranked.map((x) => x.uid.slice(0, 8)).join(','));
      }
      loaded = ranked;
      return loaded;
    };
    return { eligible: true, mode: 'failover', conv, initialAuth, region, getCandidates };
  } catch (e) {
    log('pool ctx build failed', String(e?.message || e));
    return { eligible: false, initialAuth };
  }
}

/** 从候选里挑下一个尚未试过且此刻未被出池的账号凭据。 */
async function pickNextPoolAuth(candidates, tried, region, signal, model = '') {
  const now = Date.now();
  for (const cand of candidates) {
    if (signal?.aborted) return null;
    if (tried.has(String(cand.uid))) continue;
    const health = healthStore.accounts[cand.key];
    if (poolExclusion(health, model, now)) continue;
    if (!(cand.c.expiresAt > now + 15_000)) continue;
    if (!cand.c.access) continue;
    // 若 access 已过期但 refresh 可用，先用保险箱里的 refresh 换新（同一账号，不改变候选身份）。
      if (cand.c.refresh && cand.c.expiresAt <= now + 60_000) {
      try {
        const refreshed = await refreshPoolCredential(cand.c, region);
        if (refreshed) return { ...refreshed, poolOwned: true };
      } catch { /* 刷新失败就试下一个 */ }
      continue;
    }
    return { ...cand.c, poolOwned: true };
  }
  return null;
}

/** 对任意账号的凭据做一次刷新（用该账号自己的 domain/endpoint 与 refreshToken），成功持久化到保险箱。 */
async function refreshPoolCredential(cred, region) {
  if (!cred?.refresh) return null;
  if (credentialKnownRejected(cred)) return null;
  const uid = String(cred.uid || '');
  if (uid) {
    // 同一账号的前台刷新若在飞，复用它的结果；同一枚一次性 RT 不能两路并发刷新。
    const pending = refreshInFlight.get((cred.source === 'plugin' ? 'plugin:' : 'desktop:') + uid);
    if (pending) {
      return pending.then((out) => (!out || !out.access ? null : {
        ...cred,
        access: out.access,
        refresh: out.refresh || cred.refresh,
        expiresAt: Number(out.expiresAt) || cred.expiresAt,
        refreshExpiresAt: Number(out.refreshExpiresAt) || cred.refreshExpiresAt || 0,
        issuedAt: Number(out.issuedAt) || Date.now(),
        refreshedAtMs: Date.now(),
      }));
    }
  }
  const key = 'vault:' + String(cred.uid);
  // 失败冷却：非结论性失败（超时/5xx）别每次选候选都重试刷新（refreshFailedAt 以前只写不读）
  if (Date.now() - (refreshFailedAt.get(key) || 0) < REFRESH_COOLDOWN_MS) return null;
  const inflight = refreshInFlight.get(key);
  if (inflight) return inflight;
  const rtFp = refreshFingerprint(cred.refresh);
  const run = (async () => {
    const refreshRegion = (region || cred.region) === 'global' ? 'global' : 'cn';
    try {
      await ensureDeviceToken(5000, refreshRegion);
      const res = await fetch(`${cred.endpoint}/v2/plugin/auth/token/refresh`, {
        method: 'POST',
        headers: buildRefreshHeaders(cred, refreshRegion),
        body: '{}',
        signal: AbortSignal.timeout(15000),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || body.code !== 0 || !body.data?.accessToken) {
        // 结论性刷新失败（401/403 或 12153/invalid_grant/session revoked）→ 记凭据被拒。
        const msg = String(body?.msg || body?.message || '').slice(0, 160) + ' (HTTP ' + res.status + ')';
        const conclusive = res.status === 401 || res.status === 403 || /12153|invalid_grant|session revoked|refresh token failed|Offline user session/i.test(msg);
        refreshErrorKind.set(key, conclusive ? 'invalid_grant' : 'upstream');
        if (conclusive) {
          log('pool refresh failed', res.status, shortError(msg, 160), 'rt_fp12=' + rtFp);
          // 12153 兜底：保险箱里若已有另一进程轮换出的新 RT，采纳它而不是把旧令牌判死。
          try {
            const vaultFile = vaultCredentialFile(cred.region === 'global' ? 'global' : 'cn', cred.uid);
            if (existsSync(vaultFile)) {
              const rec = await openCredential(readFileSync(vaultFile, 'utf8'));
              if (rec && rec.access && String(rec.uid) === String(cred.uid)) {
                const recFp = refreshFingerprint(rec.refresh);
                if (recFp && recFp !== rtFp) {
                  log('adopted rotated vault credential after refresh failure', 'rt_fp12=' + recFp);
                  const adopted = {
                    ...cred,
                    access: rec.access,
                    refresh: rec.refresh || cred.refresh,
                    expiresAt: Number(rec.expiresAt) || cred.expiresAt,
                    refreshExpiresAt: Number(rec.refreshExpiresAt) || cred.refreshExpiresAt || 0,
                    issuedAt: Number(rec.issuedAt) || cred.issuedAt,
                    refreshedAtMs: Date.now(),
                  };
                  invalidatePoolCredsCache();
                  refreshFailedAt.delete(key);
                  return adopted;
                }
              }
            }
          } catch { /* ignore */ }
          recordAccountHealth(region || cred.region || 'cn', cred.uid, { outcome: 'credential-rejected', credSource: cred.source || 'desktop', message: msg, source: 'refresh', issuedAt: Number(cred.issuedAt) || Number(decodeJwt(cred.access || '').iat || 0) * 1000 || 0 }, { auth: cred });
          markCredentialRevoked(cred);
          refreshFailedAt.set(key, Date.now());
        }
        return null;
      }
      const now = Date.now();
      /*
       * refreshExpiresIn 缺省时**不能**写成 now（旧式 `now + Number(...)*1000 || old`
       * 的 `||` 优先级更低，缺字段时变成 `(now+0) || old` = now）：那会让后台续期
       * 永远跳过该号、到期后候选被永久过滤。
       */
      const refreshIn = Number(body.data.refreshExpiresIn) || 0;
      const next = {
        ...cred,
        access: String(body.data.accessToken),
        refresh: typeof body.data.refreshToken === 'string' && body.data.refreshToken ? body.data.refreshToken : cred.refresh,
        expiresAt: expiryFromToken(body.data.accessToken, body.data.expiresIn),
        refreshExpiresAt: refreshIn > 0 ? now + refreshIn * 1000 : (Number(cred.refreshExpiresAt) || 0),
        issuedAt: now,
        refreshedAtMs: now,
      };
      try {
        const dir = join(accountVaultDir(), next.region === 'global' ? 'global' : 'cn');
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        writeFileAtomic(vaultCredentialFile(next.region, next.uid), await sealCredential({ uid: next.uid, access: next.access, refresh: next.refresh, expiresAt: next.expiresAt, refreshExpiresAt: next.refreshExpiresAt, issuedAt: next.issuedAt, domain: next.domain, endpoint: next.endpoint, enterpriseId: next.enterpriseId || '', nickname: next.nickname || '', region: next.region }), 0o600);
      } catch (e) { log('vault write failed', String(e?.message || e)); }
      /*
       * 插件来源的凭据还要写回插件凭据库本身：上游刷新会**轮换 refresh token**，
       * 只写保险箱的话插件侧存的还是旧 refresh token —— 插件登录页显示过期、
       * 任何直接读插件凭据的路径（readPluginAuth / 面板）下次刷新必 401。
       * `activate:false`：只更新这份凭据，不把 active.json 切到这个号（不换钱包）。
       */
      if (cred.source === 'plugin') {
        try {
          await savePluginCredential({
            uid: next.uid,
            region: next.region === 'global' ? 'global' : 'cn',
            nickname: next.nickname || '',
            enterpriseId: enterpriseIdOfCredential({ enterpriseId: next.enterpriseId, accessToken: next.access }),
            accessToken: next.access,
            refreshToken: next.refresh,
            expiresAtMs: next.expiresAt,
            refreshExpiresAtMs: next.refreshExpiresAt,
            domain: next.domain,
            endpoint: next.endpoint,
          }, { activate: false });
        } catch (e) { log('plugin credential persist failed', String(e?.message || e).slice(0, 160)); }
      }
      // 当前主账号就是它时，同步内存，供后续请求继续使用新令牌。
      if (String(memoryAuth?.userId || '') === String(next.uid)) {
        Object.assign(memoryAuth, { access: next.access, refresh: next.refresh, expiresAt: next.expiresAt, refreshExpiresAt: next.refreshExpiresAt, issuedAt: next.issuedAt });
      }
      clearAccountHealthOnNewCredential(next.region, next.uid);
      invalidatePoolCredsCache();
      refreshErrorKind.delete(key);
      log('vault credential refreshed', 'rt_fp12=' + refreshFingerprint(next.refresh));
      return next;
    } catch (e) {
      refreshErrorKind.set(key, 'network');
      log('pool refresh error', String(e?.message || e));
      return null;
    }
  })();
  refreshInFlight.set(key, run);
  try {
    const out = await run;
    if (out) refreshFailedAt.delete(key); else refreshFailedAt.set(key, Date.now());
    return out;
  } finally { refreshInFlight.delete(key); }
}

/**
 * 刷新一份凭据：**池候选（poolOwned）只走保险箱刷新**。
 *
 * 池候选是"换号/探测时临时拿来用"的别的账号凭据；若走 refreshAuth 的
 * 「当前账号」分支（doRefreshAuth / doRefreshPluginAuth），成功后会改写
 * `memoryAuth`、`desktop-refresh.cred`、甚至插件 `active.json` —— 静默把
 * 当前生效账号换成候选（钱包被换掉，原账号回不来直到文件变化/重启）。
 * refreshPoolCredential 只更新保险箱 / 对应记录，且有同账号保护。
 */
async function refreshAuthFor(auth) {
  if (!auth?.refresh) return null;
  if (auth.poolOwned) return refreshPoolCredential(auth, auth.region === 'global' ? 'global' : 'cn').catch(() => null);
  return refreshAuth(auth);
}

/**
 * 后台维护：池里快到期的凭据提前续期，写入保险箱（绝不回写桌面登录文件）。
 *
 * 提前量 = 寿命的 25%，上限 `WORKBUDDY_RENEW_MAX_LEAD_MS`（默认 10 分钟，保持旧行为）；
 * 寿命未知时退回 `WORKBUDDY_RENEW_LEAD_MS`（默认 10 分钟）。需要更早续期可把上限
 * 调到 5 天等值 —— 默认不主动拉到 5 天，先保持现网验证过的节奏。
 */
const RENEW_LEAD_MS = numEnv('WORKBUDDY_RENEW_LEAD_MS', 10 * 60_000, { min: 0 });
const RENEW_MAX_LEAD_MS = numEnv('WORKBUDDY_RENEW_MAX_LEAD_MS', 10 * 60_000, { min: 0 });
const POOL_REFRESH_INTERVAL_MS = 60_000;
/** 刷新失败原因（给 `/health.renewal.lastErrorKind` 用；不含令牌与响应正文） */
const refreshErrorKind = new Map();
const renewalState = {
  enabled: false,
  lastTickAt: 0,
  lastAttemptAt: 0,
  lastSuccessAt: 0,
  nextAttemptAt: 0,
  failures: 0,
  lastErrorKind: '',
  checked: 0,
  refreshed: 0,
  leadMs: RENEW_LEAD_MS,
  maxLeadMs: RENEW_MAX_LEAD_MS,
};
function renewalLeadFor(c) {
  const lifetime = c.issuedAt > 0 && c.expiresAt > c.issuedAt ? c.expiresAt - c.issuedAt : 0;
  if (lifetime > 0) return Math.max(0, Math.min(RENEW_MAX_LEAD_MS, Math.floor(lifetime * 0.25)));
  return RENEW_LEAD_MS;
}
let poolRefreshTimer = null;
async function maintainPoolCredentialsOnce() {
  renewalState.lastTickAt = Date.now();
  renewalState.leadMs = RENEW_LEAD_MS;
  renewalState.maxLeadMs = RENEW_MAX_LEAD_MS;
  if (!poolFailoverEnabled() || String(process.env.WORKBUDDY_ACCOUNT_VAULT_REFRESH || '') === '0') {
    renewalState.enabled = false;
    return;
  }
  renewalState.enabled = true;
  try {
    const creds = await readPoolCredentials();
    const now = Date.now();
    let checked = 0;
    let refreshed = 0;
    for (const c of creds.values()) {
      if (!c.refresh || !(c.expiresAt > 0)) continue;
      if (accountPollingPaused(c)) continue;
      const margin = renewalLeadFor(c);
      if (now + margin < c.expiresAt) continue;
      if (c.refreshExpiresAt > 0 && c.refreshExpiresAt <= now) continue;
      checked += 1;
      renewalState.lastAttemptAt = Date.now();
      const out = await refreshPoolCredential(c, c.region);
      if (out) {
        refreshed += 1;
        renewalState.lastSuccessAt = Date.now();
        renewalState.failures = 0;
        renewalState.lastErrorKind = '';
      } else {
        renewalState.failures += 1;
        renewalState.lastErrorKind = refreshErrorKind.get('vault:' + String(c.uid)) || 'upstream';
      }
    }
    renewalState.checked = checked;
    renewalState.refreshed = refreshed;
  } catch {
    renewalState.failures += 1;
    renewalState.lastErrorKind = 'network';
  } finally {
    renewalState.nextAttemptAt = Date.now() + POOL_REFRESH_INTERVAL_MS;
  }
}
function startPoolRefreshTimer() {
  if (poolRefreshTimer) return;
  if (!poolFailoverEnabled() || String(process.env.WORKBUDDY_ACCOUNT_VAULT_REFRESH || '') === '0') {
    renewalState.enabled = false;
    return;
  }
  renewalState.enabled = true;
  renewalState.nextAttemptAt = Date.now() + POOL_REFRESH_INTERVAL_MS;
  poolRefreshTimer = setInterval(() => { void maintainPoolCredentialsOnce(); }, POOL_REFRESH_INTERVAL_MS);
  try { poolRefreshTimer.unref?.(); } catch { /* ignore */ }
}

/**
 * 逐账号真实探测：用该账号自己的凭据向该区聊天端发一条真实请求（与 chat 同路径同头），
 * 默认目标只选「倍率明确为 0」的免费模型（credits 缺失不等于免费），没有免费模型拒绝回退收费。
 * 不切换 AUTH_PATH、不重启桥、并发单飞。
 */
async function probeAccountByUid(uid, { model: wantModel = '', inputTokens = 25000, confirmCharged = false } = {}) {
  const creds = await readPoolCredentials();
  const cred = creds.get(String(uid));
  if (!cred) return { ok: false, error: 'unknown-account', status: 404 };
  const region = cred.region === 'global' ? 'global' : 'cn';
  let targetModel = String(wantModel || '').trim();
  let charged = false;
  if (!targetModel) {
    // 从目录缓存里找免费模型：credits 明确为 0，或目录显式标了 free。
    let catalog = null;
    try { catalog = await getCatalogCachedOrFetch(); } catch { catalog = null; }
    const rows = Array.isArray(catalog) ? catalog : (Array.isArray(catalog?.models) ? catalog.models : []);
    /*
     * `credits: null` 的语义是「上游没给倍率」，不是免费 —— `Number(null) === 0`
     * 会把它误当免费模型去真实调用（扣的是收费模型的额度）。只认数值 0 或显式 free。
     */
    const free = rows.find((m) => m && (m.free === true || (typeof m.credits === 'number' && m.credits === 0)));
    if (!free) return { ok: false, error: 'no-free-model', status: 409, message: '本区目录里没有倍率明确为 0 的免费模型；不静默回退收费模型。显式指定收费模型须带 confirmCharged:true。' };
    targetModel = String(free.id);
  } else {
    // 显式指定：查目录判断是否收费。
    let catalog = null;
    try { catalog = await getCatalogCachedOrFetch(); } catch { catalog = null; }
    const rows = Array.isArray(catalog) ? catalog : (Array.isArray(catalog?.models) ? catalog.models : []);
    const hit = rows.find((m) => m && m.id === targetModel);
    charged = !(hit && (hit.free === true || Number(hit.credits) === 0));
    if (charged && confirmCharged !== true) return { ok: false, error: 'charged-model-needs-confirm', status: 409, modelId: targetModel, message: '指定的是收费模型（或倍率未知）；会消耗积分，须显式 confirmCharged:true。' };
  }
  // 用聊天路径发真实请求；system 开头；长度按 probeFiller 类似的填充，上限沿用安全值。
  const tokens = Math.min(Math.max(Number(inputTokens) || 25000, 1000), 60000);
  const filler = 'Hello. ' .repeat(Math.min(tokens, 60000));
  const payload = { model: targetModel, stream: false, max_tokens: 8, messages: [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: filler }] };
  const started = Date.now();
  try {
    const usedCred = { ...cred, source: cred.source || 'desktop', poolOwned: true };
    const attempt = await callUpstreamWithChannelFallback(payload, targetModel, 'probe-' + randomUUID(), AbortSignal.timeout(60000), { eligible: false, usedAuth: usedCred });
    const status = Number(attempt.res?.status) || 0;
    if (attempt.res?.ok) {
      recordAccountHealth(region, uid, { outcome: 'ok', source: 'manual-test', modelId: targetModel }, { manual: true });
      return { ok: true, uid, region, modelId: targetModel, charged: charged === true, status, ms: Date.now() - started };
    }
    const authUsed = attempt.auth || usedCred;
    const text = String(attempt.bodyText || '');
    const verdict = classifyUpstreamFailure({ status, parsed: attempt.parsed, text, region: upstreamRegion(authUsed) });
    let kind = status === 0 ? 'network' : verdict.kind;
    if ((status === 401 || status === 403) && isGatewayEdgeAuth(status, text)) kind = 'gateway_auth';
    else if (kind === 'auth') kind = 'gateway_auth';
    // 刷新跳已确认吊销（12153）的账号，随后网关 HTML 401 也按结论性 session_dead 归（issue #43）
    kind = liftKindForRevokedCredential(kind, authUsed);
    const mapped = outcomeFromKind(kind, { verdict, model: targetModel });
    if (mapped) recordAccountHealth(region, uid, { ...mapped, source: 'manual-test', modelId: targetModel, message: redactSecrets(text).slice(0, 160), issuedAt: Number(authUsed.issuedAt) || Number(decodeJwt(authUsed.access || '').iat || 0) * 1000 || 0 }, { manual: true, auth: authUsed });
    return { ok: false, uid, region, modelId: targetModel, status, kind, outcome: mapped?.outcome || 'failed', message: redactSecrets(text).slice(0, 200), ms: Date.now() - started };
  } catch (e) {
    return { ok: false, uid, region, modelId: targetModel, error: 'probe-failed', message: String(e?.message || e).slice(0, 200), ms: Date.now() - started };
  }
}

/** 取目录里的模型列表（只读现有缓存；没有缓存返回空表，不主动联网）。 */
async function getCatalogCachedOrFetch() {
  try {
    if (typeof catalogCache !== 'undefined' && Array.isArray(catalogCache?.models) && catalogCache.models.length) return catalogCache.models;
  } catch { /* ignore */ }
  return [];
}


/**
 * 刷新跳已经明确判定吊销（`credentialRevokedIdentities`）的账号，随后请求被网关
 * 边缘返回 HTML 401/403 时，仍按结论性 `session_dead` 归类 —— 否则
 *  · 单请求透明换号会把它当 `gateway_auth`（不在 SWITCH_WORTHY）而放弃换号；
 *  · 手动探测/健康记录会写成瞬时 `gateway-auth`，覆盖/弱化已吊销结论（issue #43）。
 * 只命中已知吊销身份，不影响真正的网关边缘错误。
 */
function liftKindForRevokedCredential(kind, auth) {
  if (kind !== 'gateway_auth' && kind !== 'auth') return kind;
  if (isCredentialRevokedInMemory(auth)) return 'session_dead';
  // 也认已经落盘的结论性吊销（桥重启后进程内记录为空，但 health 仍记着 credential-rejected）
  return credentialKnownRejected(auth) ? 'session_dead' : kind;
}
function liftVerdictForRevokedCredential(verdict, auth) {
  if (!verdict) return verdict;
  const nextKind = liftKindForRevokedCredential(verdict.kind, auth);
  return nextKind === verdict.kind ? verdict : { ...verdict, kind: nextKind, retryable: false, accountSwitchable: true };
}

/*
 * ── 限流 / 触顶状态的落盘（用户：「账号触顶为什么我退出应用就没了」）──
 *
 * 这几张表原先都是纯内存 Map，桥一退出就清零。对 429 瞬时限流（10 分钟窗口）
 * 影响不大；但**账号级额度上限（6004 / 14018）的重置时刻在数小时后**，
 * 重启就等于把"这个号已触顶、几点恢复"的事实删掉 —— 用户会看到面板上
 * 什么都没有，然后立刻又撞一次墙。
 *
 * 只落盘这三个"事实型"表：
 *   · rateLimitStats        —— 429 时间戳数组（窗口内才有意义，读取侧照旧 prune）
 *   · quotaResetStats       —— 额度上限 + 重置时刻
 *   · accountRestrictedStats—— 账号风控
 * 不落盘 modelBusyStats / queueStats：那是"当前这一刻忙不忙"，跨进程没有意义。
 *
 * 文件损坏 / 半截写入一律当作空表：这是**缓存**，绝不能因为它读取失败而让桥起不来。
 */
function rateStateFile() {
  return join(RUNTIME_DATA_DIR, 'rate-state.json');
}

/** 读回上次落盘的状态（启动时调一次）。 */
function loadRateState() {
  let raw;
  try {
    raw = readFileSync(rateStateFile(), 'utf8');
  } catch {
    return; // 首次运行 / 文件不存在：正常情况，不必吵闹
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log('rate-state.json 解析失败，按空状态启动');
    return;
  }
  const now = Date.now();
  const restore = (map, entries, valid) => {
    if (!Array.isArray(entries)) return;
    for (const [key, value] of entries) {
      if (typeof key !== 'string' || !valid(value, now)) continue;
      map.set(key, value);
    }
  };
  // 数组型：清掉窗口外的旧时间戳，保留仍有效的
  restore(rateLimitStats, parsed?.rateLimit, (v, nowMs) => (
    Array.isArray(v) && pruneRateLimitList(v, nowMs).length > 0
  ));
  // 额度上限：重置时刻已过的直接丢（这条最关键：重启后不该继续报已恢复的触顶）
  restore(quotaResetStats, parsed?.quotaReset, (v, nowMs) => (
    v && typeof v === 'object'
      && Number(v.lastAt) > 0
      && nowMs - Number(v.lastAt) < 24 * 3_600_000
      && (!Number(v.resetAt) || Number(v.resetAt) > nowMs)
  ));
  restore(accountRestrictedStats, parsed?.accountRestricted, (v, nowMs) => (
    v && typeof v === 'object' && Number(v.lastAt) > 0 && nowMs - Number(v.lastAt) < 24 * 3_600_000
  ));
  restore(credentialInvalidStats, parsed?.credentialInvalid, (v, nowMs) => (
    v && typeof v === 'object' && Number(v.lastAt) > 0 && nowMs - Number(v.lastAt) < 24 * 3_600_000
  ));
  if (typeof parsed?.identity === 'string') rateLimitIdentity = parsed.identity;
  log('restored rate state: '
    + `429=${rateLimitStats.size} quota=${quotaResetStats.size} restricted=${accountRestrictedStats.size}`);
}

/** 把当前状态写回磁盘。调用点是**变更之后**（低频，不是每次请求）。 */
let rateStateSaveTimer = null;
function saveRateStateSoon() {
  // 合并同一轮里的多次变更：一次请求可能同时记 429 与队列，避免重复写盘
  if (rateStateSaveTimer) return;
  rateStateSaveTimer = setTimeout(() => {
    rateStateSaveTimer = null;
    try {
      mkdirSync(RUNTIME_DATA_DIR, { recursive: true });
      writeFileSync(rateStateFile(), JSON.stringify({
        v: 1,
        savedAt: Date.now(),
        identity: rateLimitIdentity,
        rateLimit: [...rateLimitStats],
        quotaReset: [...quotaResetStats],
        accountRestricted: [...accountRestrictedStats],
        credentialInvalid: [...credentialInvalidStats],
      }), 'utf8');
    } catch (error) {
      // 写不了盘不影响服务：这些状态本来就是"尽力记住"
      log('save rate state failed', String(error?.message || error));
    }
  }, 2000);
  rateStateSaveTimer.unref?.();
}
const pruneRateLimitList = (list, now) => list.filter((at) => now - at < RATE_LIMIT_STATS_WINDOW_MS && at <= now);

function noteQuotaReset(auth, model, text, now = Date.now()) {
  quotaResetStats.set(rateLimitKey(auth, model), {
    resetAt: parseResetWallClock(text, upstreamRegion(auth), now),
    lastAt: now,
  });
  if (quotaResetStats.size > 300) {
    for (const [key, info] of quotaResetStats) {
      if (now - info.lastAt > 24 * 3_600_000) quotaResetStats.delete(key);
    }
  }
  // 触顶事实要跨进程保留：用户退出应用再进来，仍应看到「这个号已触顶、几点恢复」
  saveRateStateSoon();
}

/**
 * 查「这个账号 + 这个模型」是不是已经处在**已知的、短期内不会恢复**的失败里。
 *
 * ## 为什么需要它（实测缺口）
 *
 * 桥早就把 6004 配额上限、11140 账号风控记进了 `quotaResetStats` /
 * `accountRestrictedStats`，但那些表**只在 `rateLimitSummary()` 里被读** ——
 * 也就是只用于 `/health` 展示。请求路径从不查它们。
 *
 * 实测（假上游，2026-11-07）：第 1 次请求被 6004 拒，`/health` 立刻报出
 * `resetAt=2026-11-30`（即"这个账号到月底都废了"）；第 2 次请求仍被原样发往
 * 上游、又吃一次同样的 6004。那个往返是**纯浪费**：结果在发出前就已经知道。
 *
 * ## 只对"等待能解决问题"的失败生效
 *
 * 只在**上游给了明确恢复时刻、且还没到**时才拒。理由是这三类的区别：
 *   · 6004 配额上限 → 上游写了重置时刻 → 到点前发多少次都是同一个答案；
 *   · 11140 账号风控 → 同样账号级、等待才有出路；
 *   · 瞬时 429 / 模型繁忙 → **不进这里**（它们由 opt-in 的等待与切号处理，
 *     把它们也拒掉会让一次偶发限流变成一个长达十分钟的自我封锁）。
 *
 * 没解析出 `resetAt` 的一律**不拒**：没有恢复时刻就没有依据说"现在发了也白发"。
 *
 * @param {{ source?: string, uid?: string, userId?: string } | null} auth
 * @param {string} model
 * @param {number} [now]
 * @returns {{ reason: string, resetAt: number } | null}
 */
/**
 * 造一个与真实上游**同形**的响应（`shimResponse` 的形状），供"已知失败快速拒绝"用。
 *
 * 为什么必须同形、而不是直接在上层写一个 `json(res, 429, …)`：
 * `callUpstream()` 的返回被三条协议（chat / messages / responses）共用，
 * 下游还要走账本、错误分类、`x-should-retry` 头、协议翻译。
 * 只要形状一致，**下游逻辑一行都不用改** —— 它根本不知道这个响应没经过网络。
 *
 * @param {number} status
 * @param {string} bodyString 上游格式的 JSON（`{code,msg}`），让分类器走同一条路
 * @param {Record<string,string>} [extraHeaders]
 */
function syntheticUpstreamResponse(status, bodyString, extraHeaders = {}) {
  const buf = Buffer.from(String(bodyString), 'utf8');
  return {
    ok: false,
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
    text: async () => String(bodyString),
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(buf);
        controller.close();
      },
    }),
  };
}

function knownUnavailable(auth, model, now = Date.now()) {
  const key = rateLimitKey(auth, model);
  const quota = quotaResetStats.get(key);
  if (quota && quota.resetAt && quota.resetAt > now) {
    return { reason: 'quota', resetAt: quota.resetAt };
  }
  const restricted = accountRestrictedStats.get(key);
  if (restricted && restricted.resetAt && restricted.resetAt > now) {
    return { reason: 'account_restricted', resetAt: restricted.resetAt };
  }
  return null;
}

/** 账号风控（11140）：账号级，开启自动切号时一次即切。 */
const accountRestrictedStats = new Map();
/** 模型繁忙（14003/6003）：模型级，仅展示，不参与账号切号。 */
const modelBusyStats = new Map();
/** 模型排队（6020/6021/6022）：平台/模型级，仅展示，不参与账号切号。 */
const queueStats = new Map();

function noteTimedFailure(map, auth, model, text, now = Date.now()) {
  map.set(rateLimitKey(auth, model), {
    lastAt: now,
    resetAt: parseResetWallClock(text, upstreamRegion(auth), now),
  });
  if (map.size > 300) {
    for (const [key, info] of map) {
      if (now - info.lastAt > 24 * 3_600_000) map.delete(key);
    }
  }
}

function noteQueue(auth, model, queue, now = Date.now()) {
  queueStats.set(rateLimitKey(auth, model), { lastAt: now, queue });
  if (queueStats.size > 300) {
    for (const [key, info] of queueStats) {
      if (now - info.lastAt > 24 * 3_600_000) queueStats.delete(key);
    }
  }
}

/**
 * 积分 / 余额不足（14018 / 402）的最近一次命中。
 *
 * 与 `quotaResetStats` **分开记**：积分不足**没有"恢复时刻"** —— 充钱或换号才有用，
 * 等多久都不会自己好。早先把它和 6004 归成一类去解析文案，于是套餐到期日之类
 * 被当成恢复时间，界面上出现"积分不足但还剩 X 小时"（用户直接指出来的）。
 *
 * ⚠️ 但**下游契约不变**：`/health.rateLimit.quota.model` 仍要给出这个模型
 * （面板靠它显示，既有测试也钉着），所以 `noteCreditsEmpty` 同时往
 * `quotaResetStats` 写一条 `resetAt: 0` 的记录 —— 出现在 quota 里、但没有倒计时。
 */
const creditsEmptyStats = new Map();

function noteCreditsEmpty(auth, model, now = Date.now()) {
  creditsEmptyStats.set(rateLimitKey(auth, model), { lastAt: now });
  if (creditsEmptyStats.size > 300) {
    for (const [key, info] of creditsEmptyStats) {
      if (now - info.lastAt > 24 * 3_600_000) creditsEmptyStats.delete(key);
    }
  }
  /*
   * 同时写进 quotaResetStats（resetAt = 0）：
   *   - 保留 `quota.model` 的既有契约；
   *   - resetAt 为 0 ⇒ rateLimitSummary 里 `resetAt: ''`，面板据此不显示倒计时。
   */
  quotaResetStats.set(rateLimitKey(auth, model), { lastAt: now, resetAt: 0 });
}

/**
 * 最终失败只记一次账/统计。放在 `callUpstreamWithChannelFallback` 的出口，
 * 而不是 `callUpstream` 内部的 429 分支：402/11140/队列等并不都是 429，
 * 而且 11128 的多轮救援只应该记最终那一次。
 *
 * 分类结果决定动作：
 *   · quota / 402 / 11140-rate → 账号级，记 resetAt，供 opt-in 立即切号；
 *   · account_restricted → 账号级，记入 `/health.rateLimit.accountRestricted`；
 *   · 14003 / 6003 / 队列 → 模型级，仅展示，**不**进账号切号计数；
 *   · 通用 429 → 仍按 10 分钟 N 次阈值。
 */
function noteFailureStats(auth, model, attempt) {
  if (!auth || !attempt || attempt.res?.ok || attempt.channelRejected) return;
  /*
   * 已知不可用快拒（synthetic）：表格里已有这条结论，不能再拿合成报文重新解析。
   * 合成报文里的恢复时间是 UTC ISO（`...Z`），parseResetWallClock 不认 Z：
   * intl 区域解析成 0、cn 区域按 UTC+8 墙钟再减 8 小时 —— 把正确的 resetAt 覆盖坏，
   * 下次请求的快拒就失效/提前。
   */
  if (attempt.synthetic === true) return;
  const status = Number(attempt.res?.status) || 0;
  const text = String(attempt.bodyText || '');
  const verdict = classifyUpstreamFailure({
    status,
    parsed: attempt.parsed,
    text,
    region: upstreamRegion(auth),
  });
  /* 刷新跳已确认吊销（12153/401 on refresh）：即使网关随后回 HTML 401，也按结论性 session_dead 记。 */
  const effectiveKind = liftKindForRevokedCredential(verdict.kind, auth);
  const verdictForStats = { ...verdict, kind: effectiveKind };
  /* 统一写入逐账号健康存储（仅账号级、脱敏原因；手动测试/凭据更换/正余额才清结论性失败）。 */
  try {
    const hUid = String(auth.uid || auth.userId || '');
    const mapped = outcomeFromKind(effectiveKind, { verdict: verdictForStats, now: Date.now(), model });
    if (mapped && hUid) {
      recordAccountHealth(upstreamRegion(auth) === 'intl' ? 'global' : 'cn', hUid, { ...mapped, source: 'live-request', modelId: model, ...(text ? { message: redactSecrets(text).slice(0, 180) } : {}) }, { auth });
    }
  } catch { /* 健康记录失败不影响统计 */ }
  switch (effectiveKind) {
    case 'quota':
      /*
       * `noResetTime`：积分/余额耗尽（14018）。它有 quota 的一切下游语义
       * （不可重试、账号级、映射 insufficient_quota），但**没有"到点恢复"**：
       * 文案里的套餐到期日不是恢复时间，解析它会让界面显示一个假的倒计时。
       * 所以只记事实、不进 quotaResetStats。
       */
      if (verdict.noResetTime) noteCreditsEmpty(auth, model);
      else noteQuotaReset(auth, model, text);
      break;
    case 'session_dead':
      /* 业务 JSON 12153 / Offline user session not found：结论性凭据被拒（健康记录已在上面统一写入）+ rateLimit 临时事实。 */
      credentialInvalidStats.set(rateLimitKey(auth, model), { lastAt: Date.now(), model });
      if (credentialInvalidStats.size > 300) {
        const nowMs = Date.now();
        for (const [k, info] of credentialInvalidStats) {
          if (!info || nowMs - Number(info.lastAt) > 24 * 3_600_000) credentialInvalidStats.delete(k);
        }
      }
      saveRateStateSoon();
      break;
    case 'account_restricted':
      noteTimedFailure(accountRestrictedStats, auth, model, text);
      break;
    case 'model_busy':
      noteTimedFailure(modelBusyStats, auth, model, text);
      break;
    case 'queue':
      noteQueue(auth, model, verdict.queue);
      break;
    case 'rate_limit':
      if (verdict.accountWorthy && verdict.resetAt) noteQuotaReset(auth, model, text);
      else if (verdict.accountWorthy) noteUpstream429(auth, model);
      else noteTimedFailure(modelBusyStats, auth, model, text);
      break;
    default:
      break;
  }
}

function noteUpstream429(auth, model, now = Date.now()) {
  const key = rateLimitKey(auth, model);
  const list = pruneRateLimitList(rateLimitStats.get(key) || [], now);
  list.push(now);
  if (list.length > RATE_LIMIT_STATS_MAX) list.splice(0, list.length - RATE_LIMIT_STATS_MAX);
  rateLimitStats.set(key, list);
  if (rateLimitStats.size > 300) {
    for (const [k, times] of rateLimitStats) {
      const kept = pruneRateLimitList(times, now);
      if (kept.length) rateLimitStats.set(k, kept);
      else rateLimitStats.delete(k);
    }
  }
  // 429 计数跨进程保留（窗口内才有意义，读取侧会照旧 prune）
  saveRateStateSoon();
}

function rateLimitSummary(auth) {
  const source = auth?.source || '';
  const uid = auth?.uid || auth?.userId || '';
  const prefix = `${source}:${uid}\0`;
  const identity = `${source}:${uid}`;
  const now = Date.now();
  /*
   * 账号/来源变化：旧账号的计数对新账号没有意义，而且切回旧账号时不该被
   * 一段陈年历史立刻再踢走一次。只在**真有身份**（uid 非空）时切换并清空；
   * 未登录时的空身份不参与。
   */
  if (uid && rateLimitIdentity && rateLimitIdentity !== identity) {
    rateLimitStats.clear();
    quotaResetStats.clear();
    accountRestrictedStats.clear();
    modelBusyStats.clear();
    queueStats.clear();
    credentialInvalidStats.clear();
  }
  if (uid) rateLimitIdentity = identity;
  const models = [];
  let top = { count: 0, model: '', lastAt: 0 };
  for (const [key, times] of rateLimitStats) {
    if (!key.startsWith(prefix)) continue;
    const kept = pruneRateLimitList(times, now);
    if (!kept.length) { rateLimitStats.delete(key); continue; }
    if (kept.length !== times.length) rateLimitStats.set(key, kept);
    const model = key.slice(prefix.length);
    models.push({ model, count: kept.length, lastAt: new Date(kept[kept.length - 1]).toISOString() });
    if (kept.length > top.count) top = { count: kept.length, model, lastAt: kept[kept.length - 1] };
  }
  models.sort((a, b) => b.count - a.count);
  /*
   * 额度上限：保留到上游给的重置时刻（解析不到则 24 小时）。过期的条目
   * 清掉——重置时刻过了还不切号，只会拿一个已经恢复的账号去切走。
   */
  let quota = null;
  /*
   * 每条触顶记录的完整信息。
   *
   * 上面的 `quota` 只保留**最新一条**（自动切号只要知道"该切了、切哪个"），
   * 其余条目只累加 count，于是多个模型同时触顶时面板只能看到一个 ——
   * 用户的原话："我用别的不是 workbuddy 的用量上限怎么又只剩一个了"。
   * 这里把每条都留下来，`/health.rateLimit.quotaModels` 供面板逐条展示。
   */
  const quotaModels = [];
  for (const [key, info] of quotaResetStats) {
    if (!key.startsWith(prefix)) continue;
    const expired = (info.resetAt && info.resetAt <= now) || now - info.lastAt > 24 * 3_600_000;
    if (expired) { quotaResetStats.delete(key); continue; }
    const model = key.slice(prefix.length);
    quotaModels.push({
      model,
      /* kind 让面板不必猜"这条要不要显示倒计时"：credits 永远没有 resetAt */
      kind: 'quota',
      count: 1,
      lastAt: new Date(info.lastAt).toISOString(),
      resetAt: info.resetAt ? new Date(info.resetAt).toISOString() : '',
      lastAtMs: info.lastAt,
    });
    if (!quota || info.lastAt > quota.lastAtMs) {
      quota = {
        model,
        count: (quota?.count || 0) + 1,
        lastAt: new Date(info.lastAt).toISOString(),
        resetAt: info.resetAt ? new Date(info.resetAt).toISOString() : '',
        lastAtMs: info.lastAt,
      };
    } else {
      quota.count += 1;
    }
  }
  if (quota) delete quota.lastAtMs;
  /*
   * 积分 / 余额不足：**永不带 resetAt**。
   *
   * 它们已经在 quotaModels 里（`noteCreditsEmpty` 同时写了 quotaResetStats，
   * resetAt=0），这里只**改 kind**，让面板知道"这条不是等时间能好的"。
   * 不新增条目，避免同一条重复出现两次。
   */
  for (const [key, info] of creditsEmptyStats) {
    if (!key.startsWith(prefix)) continue;
    if (now - info.lastAt > 24 * 3_600_000) { creditsEmptyStats.delete(key); continue; }
    const model = key.slice(prefix.length);
    const hit = quotaModels.find((q) => q.model === model);
    if (hit) {
      hit.kind = 'credits';
      hit.resetAt = '';        // 明确清空：积分不足没有恢复时刻
    }
  }
  quotaModels.sort((a, b) => b.lastAtMs - a.lastAtMs);
  for (const q of quotaModels) delete q.lastAtMs;

  /** 取某个“带 reset 的失败”表里最新的一条（过期/超过 24h 清掉）。 */
  const latestTimed = (map) => {
    let found = null;
    for (const [key, info] of map) {
      if (!key.startsWith(prefix)) continue;
      const expired = (info.resetAt && info.resetAt <= now) || now - info.lastAt > 24 * 3_600_000;
      if (expired) { map.delete(key); continue; }
      if (!found || info.lastAt > found.lastAtMs) {
        found = { model: key.slice(prefix.length), lastAtMs: info.lastAt, resetAtMs: info.resetAt };
      }
    }
    if (!found) return null;
    return {
      model: found.model,
      lastAt: new Date(found.lastAtMs).toISOString(),
      resetAt: found.resetAtMs ? new Date(found.resetAtMs).toISOString() : '',
    };
  };
  const accountRestricted = latestTimed(accountRestrictedStats);
  const modelBusy = latestTimed(modelBusyStats);
  /** 最终 401 的最近一条（upstream 拒绝当前登录）：给 /health → failoverSignal 一次即切、面板提示用。 */
  let credentialInvalid = null;
  for (const [key, info] of credentialInvalidStats) {
    if (!key.startsWith(prefix)) continue;
    if (!info || Number(info.lastAt) <= 0 || now - Number(info.lastAt) > 24 * 3_600_000) { credentialInvalidStats.delete(key); continue; }
    // 同一账号可能同时有「空模型（刷新吊销）」与具体模型的记录：优先保留带模型名的（信息量更大），否则保留任意一条。
    const modelOfKey = key.slice(prefix.length);
    if (!credentialInvalid || Number(info.lastAt) > credentialInvalid.lastAtMs
      || (Number(info.lastAt) === credentialInvalid.lastAtMs && modelOfKey && !credentialInvalid.model)) {
      credentialInvalid = { model: modelOfKey, lastAt: new Date(info.lastAt).toISOString(), lastAtMs: Number(info.lastAt) };
    }
  }
  if (credentialInvalid) delete credentialInvalid.lastAtMs;
  let queue = null;
  for (const [key, info] of queueStats) {
    if (!key.startsWith(prefix)) continue;
    if (now - info.lastAt > 24 * 3_600_000) { queueStats.delete(key); continue; }
    if (!queue || info.lastAt > queue.lastAtMs) {
      queue = {
        model: key.slice(prefix.length),
        lastAtMs: info.lastAt,
        code: info.queue?.code || 0,
        position: info.queue?.position ?? null,
        size: info.queue?.size ?? null,
        retryAfter: info.queue?.retryAfter ?? null,
      };
    }
  }
  if (queue) {
    queue.lastAt = new Date(queue.lastAtMs).toISOString();
    delete queue.lastAtMs;
  }

  return {
    windowMs: RATE_LIMIT_STATS_WINDOW_MS,
    count: top.count,
    model: top.model,
    lastAt: top.lastAt ? new Date(top.lastAt).toISOString() : '',
    models: models.slice(0, 5),
    /* 单条 quota 保留给自动切号（它只关心"最新那条"） */
    ...(quota ? { quota } : {}),
    /* 每条触顶记录的完整列表：面板用它逐条展示，不再被压成一条 */
    ...(quotaModels.length ? { quotaModels } : {}),
    /* 其中属于"积分不足"的有几条 —— 面板据此提示"充钱/换号"，而不显示倒计时 */
    ...(quotaModels.some((q) => q.kind === 'credits')
      ? { creditsEmpty: quotaModels.filter((q) => q.kind === 'credits').length }
      : {}),
    ...(accountRestricted ? { accountRestricted } : {}),
    ...(credentialInvalid ? { credentialInvalid } : {}),
    ...(modelBusy ? { modelBusy } : {}),
    ...(queue ? { queue } : {}),
  };
}

/**
 * 刚按需刷新拿到新令牌但原位重发仍返回 401/403 时的 60 秒防抖窗口：
 * 避免上游持续 401 时反复消耗一次性 refreshToken（key = source:uid -> { tokenFp, until }）。
 */
const POST_REFRESH_401_DEBOUNCE_MS = 60_000;
const postRefresh401Debounce = new Map();

function isGzipRejectedResponse(status, text) {
  if (status === 415) return true;
  if (status === 400 && /gzip|content[- ]?encoding|decompress|invalid\s+(?:json|character|utf)/i.test(String(text || ''))) {
    return true;
  }
  return false;
}

async function callUpstream(bodyString, model, conversationId, clientSignal, { skipRateLimit = false, usedAuth = null, turnCtx = null } = {}) {
  // 限流闸门（opt-in；默认关）。放在最前：超限的请求连凭据都不读、更不打上游。
  // 限流桶按调用方分（local / 各 client key）—— B2 凭据分层的一部分。
  // 11128 的兜底重试是**同一次逻辑请求**，不能再占一个许可（RPM=1 时会白等 60s）。
  if (!skipRateLimit) await acquireRateSlot(clientSignal, requestScope.getStore()?.client || 'local');
  // 上游开始前的时刻戳（供端点计算 `X-WorkBuddy-Overhead-Ms`：
  // overhead = 上游请求发出前，桥自身做的前置处理耗时 —— 鉴权、读凭据、
  // payload 归一化、Anthropic→OpenAI 翻译。**不含限流排队**（那是我们主动
  // 让请求等的）也**不含上游等待**（那是上游的耗时）—— 口径精确、可复现。
  const upEnter = Date.now();

  // 凭据来源：api-key（显式覆盖）→ 桌面端 → 插件登录（auto，见 resolveAuth）。
  let auth = usedAuth || await resolveAuth();
  if (auth.source !== 'api-key' && auth.refresh && auth.expiresAt - REFRESH_SKEW_MS < Date.now()) {
    const next = await refreshAuthFor(auth);
    if (next) auth = next;
  }

  const attempt = (a, { compressBody = true } = {}) => {
    // WORKBUDDY_TIMEOUT_MS > 0 时给整个上游往返加超时（0/未设 = 不限，
    // LLM 长回答需要）；与客户端取消信号合并。
    const timeoutSignal = UPSTREAM_TIMEOUT_MS > 0 ? AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) : null;
    const signal = combineAbortSignals([clientSignal, timeoutSignal]);
    return upstreamRequest(`${a.endpoint}${CHAT_PATH}`, {
      headers: buildChatHeaders(a, model, conversationId, turnCtx),
      body: bodyString,
      signal,
      auth: a,
      compressBody,
    }).then(shimResponse);
  };

  const attemptWithStaleRetry = async (a) => {
    try {
      return await attempt(a);
    } catch (error) {
      if (clientSignal?.aborted) throw error;
      const msg = String(error?.message || error?.code || '');
      /*
       * ① 复用的空闲连接被上游掐断（服务器先关）→ 换新连接重试一次。
       *    新连接必然不是 reused；首次连接就失败属于真故障，不重试。
       *
       * 注意：这里仍会对**首次连接**上的 reset 重试。这是被验收用例钉住的
       * 产品行为（`传输层瞬时失败重试后必须救回完整响应`）：网关抖动时宁可
       * 多试一次，也不要把整轮对话直接 500。代价是极端情况下上游可能已受理，
       * 存在重复计费风险；改变它需要同时调整那条用例与文档。
       */
      if (/ECONNRESET|socket hang up|EPIPE/i.test(msg)) {
        log('stale keep-alive socket, retrying once on a fresh connection');
        return attempt(a);
      }
      /*
       * ② **瞬时 DNS / 建连失败**：同样换新连接重试一次。
       *
       * 为什么必须有（2026-10-13 实测）：账本里 20 条
       * `getaddrinfo ENOTFOUND www.workbuddy.ai`，**17 条挤在同一个小时里** ——
       * 典型的解析器抖动（VPN/代理切换、DNS 缓存过期、上游 LB 换 IP），
       * 不是"域名不存在"。同一台机器随后连测 12 次解析全部成功、中位 0.2ms。
       *
       * 原先只认 ECONNRESET 那一族，于是这类抖动**一次都不重试**就直接
       * 500 给客户端 —— 用户看到「本地桥连接失败」，实际只是抖了一下。
       * 重试一次的代价是毫秒级，救回的却是一整轮对话（含已发送的上下文）。
       *
       * 注意 ENOTFOUND 也可能是真·域名配错；但那种情况重试一次同样立刻失败，
       * 成本仅一次解析，不会掩盖配置错误（错误原文照旧回给客户端）。
       */
      if (/ENOTFOUND|EAI_AGAIN|ETIMEDOUT|ECONNREFUSED|EADDRNOTAVAIL|network|getaddrinfo/i.test(msg)) {
        log(`transient transport failure (${shortError(msg, 80)}), retrying once in ${TRANSPORT_RETRY_DELAY_MS}ms`);
        /*
         * 隔一小会儿再试，而不是立刻重发：DNS 抖动往往是"这一刻的解析器不可用"，
         * 立刻重查很可能撞上同一个坏状态。延迟只在**失败路径**上产生，
         * 成功路径一分钱不花。
         */
        if (TRANSPORT_RETRY_DELAY_MS > 0) await sleep(TRANSPORT_RETRY_DELAY_MS);
        if (clientSignal?.aborted) throw error;
        return attempt(a);
      }
      throw error;
    }
  };

  /*
   * ## 已知失败：直接拒，不再打上游（实测缺口，2026-11-07）
   *
   * 桥早就把 6004 配额上限 / 11140 账号风控记进了内存表，但那些表**只被
   * `rateLimitSummary()` 读**（供 `/health` 展示）—— 请求路径从不看它们。
   *
   * 实测（假上游）：第 1 次被 6004 拒，`/health` 立刻报出 `resetAt=2026-11-30`，
   * 即"这个账号到月底都废了"；第 2 次请求仍被原样发往上游、又吃一次同样的 6004。
   * 那一个往返是**纯浪费** —— 结果在发出前就已经确定。
   *
   * 只在「上游给了明确恢复时刻且还没到」时才拒（见 `knownUnavailable` 的注释）：
   * 瞬时 429 / 模型繁忙不在此列，把它们也拒掉等于把一次偶发限流变成自我封锁。
   */
  const known = knownUnavailable(auth, model);
  if (known) {
    const when = new Date(known.resetAt).toISOString();
    log(`known failure (${known.reason}) — skipping upstream until ${when}`);
    /*
     * 报文用上游的 `{code,msg}` 形状，让分类器产出与真实拒绝**完全一样**的
     * `type` / `code`（6004 → insufficient_quota，11140 → account_restricted）。
     * 措辞里明确说"这是记忆中的结论"，而不是伪装成刚刚被拒 ——
     * 用户看到的是可据以行动的信息（何时恢复），不是一次假装的失败。
     */
    const code = known.reason === 'account_restricted' ? 11140 : 6004;
    const body = JSON.stringify({
      code,
      msg: `该账号在此模型上已确认不可用（恢复时间 ${when}），本次请求未发往上游` ,
    });
    /*
     * ⚠️ 必须返回 `{ res, bodyText, upstreamStartedAt }` 这层**包装**，
     * 不能直接返回裸响应：`callUpstreamWithChannelFallback` 的 `readFailure()`
     * 读的是 `attempt.res.ok`。直接返回裸响应会得到
     * `Cannot read properties of undefined (reading 'ok')` → 500，
     * 而那个 500 看起来像"桥坏了"，掩盖了真正的原因（实测踩过一次）。
     */
    return {
      /*
       * 刻意**不加自定义响应头**：桥会重建给客户端的响应头（安全头 +
       * `deterministicErrorHeaders`），上游头并不透传 —— 加了也不会到达客户端，
       * 那就是死代码。可判读的信息全部放在 `msg` 里（见下），
       * 面板/账本读报文即可，不需要第二套信号。
       */
      res: syntheticUpstreamResponse(429, body),
      bodyText: body,
      upstreamStartedAt: upEnter, auth,
      /*
       * 标记这是「已知不可用」的合成快拒（没经过上游）：失败统计已有原结论，
       * noteFailureStats 不得再拿合成报文重解析恢复时间。
       */
      synthetic: true,
    };
  }

  let res = await attemptWithStaleRetry(auth);
  // 若上游明确拒绝 gzip 请求体（415 或 400 编码错误），本进程降级明文并原位重试一次。
  if (res.requestGzipped && (res.status === 415 || res.status === 400)) {
    const probeText = await res.text().catch(() => '');
    if (isGzipRejectedResponse(res.status, probeText)) {
      chatGzipDisabledByUpstream = true;
      log(`upstream rejected gzip chat body (HTTP ${res.status}); disabling gzip for this process and retrying plaintext`);
      res = await attempt(auth, { compressBody: false });
    } else {
      return { res, bodyText: probeText, upstreamStartedAt: upEnter, auth };
    }
  }
  /*
   * 仅对真正的鉴权失败触发刷新/凭据接管：HTTP 403 + code 11140（账号风控/内容审核）
   * 并非令牌过期（实测 11140 下 token 刷新仍会 200，刷新+原样重发不仅无用还会白白轮换
   * 一次性 RT、甚至触发继续探测连坐）。遇到 403 先读体判定 `upstreamAuthFailure`。
   */
  let authProbeText = null;
  let isAuthRejected = res.status === 401;
  if (res.status === 403) {
    authProbeText = await res.text().catch(() => '');
    let authProbeParsed = null;
    try { authProbeParsed = JSON.parse(authProbeText); } catch { /* 非 JSON：按网关裸 403 处理 */ }
    isAuthRejected = upstreamAuthFailure(res, authProbeParsed);
    if (!isAuthRejected) {
      return { res, bodyText: authProbeText, upstreamStartedAt: upEnter, auth };
    }
  }
  if (auth.source !== 'api-key' && isAuthRejected && auth.refresh) {
    const dKey = refreshKeyOf(auth);
    const curFp = refreshFingerprint(auth.access);
    const debounced = postRefresh401Debounce.get(dKey);
    const skipRefresh = Boolean(debounced && debounced.tokenFp === curFp && Date.now() < debounced.until);
    if (!skipRefresh) {
      const next = await refreshAuthFor(auth);
      if (next) {
        auth = next;
        sessionPresence.onSession(auth);
        res = await attemptWithStaleRetry(auth);
        authProbeText = null;
        if (res.status === 403) {
          authProbeText = await res.text().catch(() => '');
          let postParsed = null;
          try { postParsed = JSON.parse(authProbeText); } catch { /* 非 JSON */ }
          isAuthRejected = upstreamAuthFailure(res, postParsed);
          if (!isAuthRejected) {
            return { res, bodyText: authProbeText, upstreamStartedAt: upEnter, auth };
          }
        } else {
          isAuthRejected = res.status === 401;
        }
        if (isAuthRejected) {
          postRefresh401Debounce.set(dKey, {
            tokenFp: refreshFingerprint(auth.access),
            until: Date.now() + POST_REFRESH_401_DEBOUNCE_MS,
          });
          log('on-demand refresh succeeded but immediate retry still got', res.status, '— suppressing re-refresh for 60s');
        } else {
          postRefresh401Debounce.delete(dKey);
        }
      }
    }
  }
  /*
   * 另一条凭据接管（默认只接同一账号）。
   * 桌面端与插件端如果是同一个账号，两把钥匙本来就是互通的；一把鉴权失败时
   * 自动换另一把，不改变钱包。不同账号默认不接管（那会静默换钱包），
   * 需要 WORKBUDDY_CREDENTIAL_FAILOVER=any 显式开启。
   */
  if (auth.source !== 'api-key' && isAuthRejected) {
    const alt = await resolveCredentialAlternative(auth).catch(() => null);
    if (alt) {
      let fresh = alt;
      if (fresh.refresh && fresh.expiresAt - REFRESH_SKEW_MS < Date.now()) {
        const next = await refreshAuthFor(fresh).catch(() => null);
        if (next) fresh = next;
      }
      const previous = auth;
      log(`credential failover: ${previous.source} -> ${fresh.source}`
        + `${CREDENTIAL_FAILOVER === 'any' ? ' (any account)' : ' (same account)'}`);
      auth = fresh;
      // 换到不同账号时旧目录不再可信；至少清掉预校验依据，避免误杀新账号模型。
      if (previous.source !== auth.source
        || String(previous.uid || previous.userId || '') !== String(auth.uid || auth.userId || '')) {
        invalidateCatalogCache();
      }
      res = await attemptWithStaleRetry(auth);
      authProbeText = null;
    }
  }
  // 403 已被预读过体且未换出新响应（例如被 60s 刷新防抖或刷新失败返回）：直接回传已读文本，避免二次读流。
  if (authProbeText !== null && (res.status < 200 || res.status >= 300)) {
    return { res, bodyText: authProbeText, upstreamStartedAt: upEnter, auth };
  }

  /*
   * 上游 429（code 14003）：按 UPSTREAM_429_WAITS 的计划在**桥这层**等待并原样重发，
   * 客户端没断就一直等到成功或计划用完。这期间上游还没开始流，重发没有副作用；
   * 客户端断开（abort）就立刻放弃，把已读到的 429 原样返回。
   */
  for (let i = 0; res.status === 429 && i < UPSTREAM_429_WAITS.length; i++) {
    const text = await res.text().catch(() => '');
    if (clientSignal?.aborted) return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
    /*
     * 6004 是账号级用量上限，重置时刻常在数小时后：等待计划（默认关闭，
     * 用户显式配置 `WORKBUDDY_429_WAITS` 时才生效）对它毫无意义 ——
     * 等待只会把一次注定失败的请求白白拖慢最多 90 秒。立刻原样返回，
     * 让客户端按“换模型/等重置”处理。
     */
    let quotaParsed = null;
    try { quotaParsed = JSON.parse(text); } catch { /* 非 JSON：按文案判 */ }
    if (isUsageQuotaExhausted(quotaParsed, text)) {
      return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
    }
    const wait = Math.min(Math.max(upstreamRetryAfterMs(res, text) ?? UPSTREAM_429_WAITS[i], 0), 90_000);
    log(`upstream 429, bridge waits ${Math.round(wait / 1000)}s then retries (${i + 1}/${UPSTREAM_429_WAITS.length})`);
    await new Promise((r) => setTimeout(r, wait));
    if (clientSignal?.aborted) return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
    res = await attemptWithStaleRetry(auth);
    // 重试后的响应若不再是 429/400/2xx，同样要在这里把体读掉（见下面的说明）
    if (res.status !== 429 && res.status !== 400 && (res.status < 200 || res.status >= 300)) {
      const t = await res.text().catch(() => '');
      return { res, bodyText: t, upstreamStartedAt: upEnter, auth };
    }
  }
  /*
   * 最终仍是 429：记一笔（供插件侧 opt-in 的自动切号判断）；等待重试成功的不算。
   *
   * 必须在**这里**把体读完并返回：额度上限（6004/14018）要解析重置时刻，
   * 而且下面的 5xx/400 重试与通用非 2xx 分支对 429 都不适用。调用方拿到
   * `bodyText` 后不会再碰这个流。
   */
  if (res.status === 429) {
    const text = await res.text().catch(() => '');
    return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
  }

  /*
   * 上游 5xx（网关/模型服务短时中断）：在桥这层等一小会儿原样重发。
   * 实测（2026-10-15）这类失败里多数 1 秒后重发即成功；不重试等于让用户
   * 白白丢掉一整轮已经发出去的上下文。响应体还没交给调用方，重发无歧义。
   */
  for (let i = 0; UPSTREAM_5XX_RETRY_STATUSES.has(res.status) && i < UPSTREAM_5XX_RETRIES; i += 1) {
    const text = await res.text().catch(() => '');
    if (clientSignal?.aborted) return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
    const wait = UPSTREAM_5XX_RETRY_DELAY_MS * (i + 1);
    log(`upstream ${res.status}, bridge retries in ${wait}ms (${i + 1}/${UPSTREAM_5XX_RETRIES})`);
    if (wait > 0) await sleep(wait);
    if (clientSignal?.aborted) return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
    res = await attemptWithStaleRetry(auth);
  }

  // the gateway occasionally wraps a momentary upstream failure as 400 code 11133: retry idempotently
  /*
   * 非 2xx 的响应体必须**在这里读完**并随 `bodyText` 一起返回。
   *
   * 为什么：调用方拿到 `!up.ok` 后会 `bodyText ?? await up.text()`。
   * 而 `shimResponse.text()` 是**事件式**的（`res.on('data')` / `on('end')`）——
   * 只有在第一份数据到达**之前**挂上监听才收得全。若中途换过一次响应
   * （401 刷新重试、或 400-11133 重试），新响应的 `end` 很可能在调用方
   * 挂监听之前就已经派发过了，于是 `await up.text()` **永远不 resolve**，
   * 请求挂死且客户端只看到超时。
   *
   * 实测复现：上游先回 400（触发一次重试）再回 401 + 一段 HTML →
   * 桥在 25 秒后仍未响应（`tools/dev` 之外的独立脚本验证）。
   * 修法：在返回前就把体读出来，让调用方**不需要**再碰这个流。
   */
  const status = res.status;
  if (status !== 400 && (status < 200 || status >= 300)) {
    const text = await res.text().catch(() => '');
    return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
  }

  for (let i = 0; res.status === 400 && TRANSIENT_400_RETRY_ENABLED && i < TRANSIENT_400_DELAYS.length; i++) {
    const text = await res.text();
    let code;
    try { code = JSON.parse(text)?.code; } catch {}
    if (code !== 11133) return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
    /*
     * 确定性拒绝 → **立刻**返回，不进退避。
     *
     * 11133 只是包装码；`model_param_invalid` / `invalid_reasoning_effort` 这类
     * 表示"参数被模型提供方拒了"，原样重发不可能成功。实测这类占了 11133 的
     * **全部**（122/122），每次都白等 40 秒后照样报错 —— 见 DETERMINISTIC_400_CODES
     * 的注释（含日志取证数字）。
     */
    const deterministic = deterministic400Reason(text);
    if (deterministic) {
      log(`deterministic 400 (11133, ${deterministic}), not retrying`);
      return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
    }
    if (clientSignal?.aborted) return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
    log(`transient 400 (11133), retry ${i + 1}`);
    await new Promise((r) => setTimeout(r, TRANSIENT_400_DELAYS[i]));
    if (clientSignal?.aborted) return { res, bodyText: text, upstreamStartedAt: upEnter, auth };
    res = await attemptWithStaleRetry(auth);
    // 重试后的响应若不再是 400/2xx，同样要在这里把体读掉（见上面的说明）
    if (res.status !== 400 && (res.status < 200 || res.status >= 300)) {
      const t = await res.text().catch(() => '');
      return { res, bodyText: t, upstreamStartedAt: upEnter, auth };
    }
  }
  return { res, bodyText: null, upstreamStartedAt: upEnter, auth };
}

/** 11128 可能出现在顶层 code，也可能被网关塞进 extError；两种都认。 */
function is11128Response(res, parsed) {
  if (!res || res.status !== 400) return false;
  return businessCodeOf(parsed) === 11128;
}

function upstreamAuthFailure(res, parsed) {
  if (res?.status === 401) return true;
  if (res?.status !== 403) return false;
  /*
   * 11140 是账号风控/内容审核，不是登录态失效：刷新令牌/提示重新登录都
   * 救不了它（同类项目实测：额度接口仍 200，换 token 无变化）。只有没有
   * 这个业务码的裸 403 才按鉴权失败处理。
   */
  return businessCodeOf(parsed) !== 11140;
}

/** 客户端可见的细粒度码：11133 这类包装码的 extError.code 比顶层 11133 更有用。 */
function upstreamDetailCode(parsed) {
  return parsed?.extError?.code
    ?? parsed?.ext_error?.code
    ?? parsed?.error?.code
    ?? parsed?.error?.data?.code
    ?? businessCodeOf(parsed)
    ?? null;
}

/** 账本优先记上游业务码（11128/11133/6004），便于统计；没有才退回 extError。 */
function upstreamLedgerCode(parsed) {
  return businessCodeOf(parsed)
    ?? parsed?.extError?.code
    ?? parsed?.ext_error?.code
    ?? null;
}

/**
 * 上游 `429 code 6004` = **账号级用量上限**，不是普通的瞬时限流。
 *
 * 实测文案（`bridge/bridge.log`，两种语言都有）：
 *   · usage exceeds frequency limit, but don't worry, your usage will reset at …,
 *     alternatively, you can switch to the other models to continue using it.
 *   · 您的使用量已超出频率限制，将在 … 重置，您也可以切换其他模型继续使用。
 *
 * 报错里的重置时刻常在**数小时甚至隔天**之后；社区长会话实测显示它与请求
 * 体积强相关（长上下文更快撞上）。上游文案里的“换模型”建议并不可靠（免费
 * 模型也会撞），真正有效的是等重置或换账号。把它当成 `14003 too many
 * requests` 那样退避重试，只会让用户白等（dsh 的 2 次重试、桥侧可配的
 * 429 等待都救不回来）。必须单独归因。
 *
 * 注意：`insufficient_quota` / `credit balance` 这类**积分**耗尽也在同一类
 * 处理（不可重试），与 6004 一起收口。
 */
/**
 * 上游业务码（结构化读取）。
 *
 * 上游信封不止一种：顶层 `{code:6004}`、`{error:{data:{code:14018}}}`、
 * `extError.code`、字符串码。这里只读 JSON 字段，**绝不对整段文本做子串
 * 匹配** —— requestId 里可能恰好含 `11140` / `6004`，拿子串判会把一次正常
 * 失败误判成另一种（同类项目踩过，直接导致误换号/误冷却）。
 *
 * `code:0` 是成功信封，不算业务码。
 */
function businessCodeOf(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  const values = [
    parsed.code,
    parsed.extError?.code,
    parsed.ext_error?.code,
    parsed.error?.code,
    parsed.error?.data?.code,
    parsed.data?.code,
  ];
  for (const value of values) {
    if (typeof value === 'number' && Number.isFinite(value) && value !== 0) return value;
    if (typeof value === 'string' && /^[1-9]\d*$/.test(value.trim())) return Number(value.trim());
  }
  return null;
}

/** 上游错误里**给人看**的句子：displayMsg/displayTips 优先，协议 msg 兜底。 */
/**
 * 上游错误体里的凭据字段一律抹掉。
 *
 * ## 为什么必须有（实测缺陷，2026-11-06）
 *
 * {@link upstreamHumanText} 在 `displayMsg` / `msg` 都缺失时会**回退到响应体原文**，
 * 而这条文本会进两处：客户端看到的 `error.message`，以及 `bridge.log` 的
 * `log('upstream error', …)`。上游 401/400 的调试信封里带
 * `data.accessToken` / `data.refreshToken` 时，凭据就同时出现在**响应**和**日志**里。
 *
 * 文件头写着「never logs or persists a token」，`doRefreshAuth` 那边也专门为
 * 「绝不打印响应体全文」写了长注释 —— 这条通用兜底路径把它绕过去了。
 * 实测：客户端 message 里直接出现 `SECRET-ACCESS-abc`。
 *
 * 做法是**替换而不是丢弃整段**：错误原文对排查仍然有用（code、requestId、
 * 中文提示都在里面），只是把像凭据的键值抹成 `<redacted>`。
 */
function redactSecrets(text) {
  const s = String(text ?? '');
  if (!s) return s;
  return s
    // JSON 键值：accessToken / refreshToken / idToken / apiKey / secret / password …
    .replace(/("(?:[A-Za-z0-9_]*(?:access|refresh|id|session|auth)?_?[Tt]oken|[A-Za-z0-9_]*[Aa]pi[_-]?[Kk]ey|[A-Za-z0-9_]*[Ss]ecret|[Pp]assword|[Pp]asswd|[Cc]redential)"\s*:\s*")[^"]*"/g, '$1<redacted>"')
    // Authorization: Bearer xxx
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <redacted>')
    // 裸的 JWT（三段 base64url）—— 上游有时把它塞在字符串里而不是键值里
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<redacted-jwt>');
}

function upstreamHumanText(parsed, raw, res) {
  const display = parsed?.displayMsg?.zh || parsed?.displayMsg?.en
    || parsed?.displayTips?.zh || parsed?.displayTips?.en;
  const msg = parsed?.error?.message || parsed?.msg || parsed?.message;
  /*
   * `raw` 是**响应体原文**：只有前面几项全缺失时才会用到。用之前必须过
   * {@link redactSecrets} —— 这条文本会进客户端响应与 bridge.log（见那里的注释）。
   */
  const detail = String(display || msg || (raw ? redactSecrets(raw) : '') || `upstream HTTP ${res?.status || 0}`).trim();
  // `msg` 常是协议短语（如 `request illegal`），displayMsg 才有操作含义；
  // 两者不同时把 msg 附在后面，保留上游原话便于对照。
  const extra = display && msg && !detail.includes(String(msg)) && String(msg).length <= 160
    ? ` (${String(msg).trim()})`
    : '';
  return `${detail}${extra}`.slice(0, 600);
}

function isContextOverflow(parsed, text) {
  if (businessCodeOf(parsed) === 11115) return true;
  return /prompt (?:is )?too long|context[_ ]?length[_ ]?exceeded|context[_ ]?window|maximum context|too many tokens|exceeds? the maximum|maximum (?:number of )?tokens|输入内容过长|本次输入.*(?:超过|超出).*上限|上下文(?:长度|窗口)?(?:超|超过)/i.test(String(text || ''));
}

/**
 * 解析上游给的重置时刻（6004/6008/6000 共用）。
 *
 * 实测两种形态：
 *   · CN 裸墙钟：`将在 2026-11-03 15:19:12 重置`（CST，按 UTC+8）
 *   · Intl/带偏移：`reset at 2026-11-03 15:19:12 UTC+8`
 *
 * 解析失败返回 0 —— 调用方如实显示「上游未给出时刻」，不拿本地时间/自然日
 * 猜倒计时（同类项目踩过：编造的倒计时会让用户去等一个毫无意义的时刻）。
 *
 * @param {string} text 上游错误原文
 * @param {'cn'|'intl'} [region] 无显式偏移时，CN 按 UTC+8；其它不猜
 * @param {number} [now] 当前时刻（测试可注入）
 * @returns {number} epoch ms；无法解析 / 已过期 / 超远未来返回 0
 */
function parseResetWallClock(text, region = 'intl', now = Date.now()) {
  const m = String(text || '').match(
    /(\d{4})[-/](\d{2})[-/](\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\s*\(?\s*UTC\s*([+-])(\d{1,2})(?::?(\d{2}))?\s*\)?)?/i,
  );
  if (!m) return 0;
  const [, year, month, day, hour, minute, second, offSign, offH, offM] = m;
  const utc = Date.UTC(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second),
  );
  const wall = new Date(utc);
  if (wall.getUTCFullYear() !== Number(year) || wall.getUTCMonth() !== Number(month) - 1
    || wall.getUTCDate() !== Number(day) || wall.getUTCHours() !== Number(hour)
    || wall.getUTCMinutes() !== Number(minute) || wall.getUTCSeconds() !== Number(second)) {
    return 0;
  }
  let offsetMinutes;
  if (offSign) {
    const hours = Number(offH);
    if (hours > 14) return 0;
    offsetMinutes = hours * 60 + Number(offM || 0);
    if (offSign === '-') offsetMinutes = -offsetMinutes;
  } else if (region === 'cn') {
    // CN 的裸墙钟是 CST（UTC+8）；Intl 无偏移时不猜。
    offsetMinutes = 8 * 60;
  } else {
    return 0;
  }
  const at = utc - offsetMinutes * 60_000;
  // 已过期（含 1 分钟时钟偏差）或超过 30 天：不采信。
  if (!Number.isFinite(at) || at <= now - 60_000 || at > now + 30 * 86_400_000) return 0;
  return at;
}

/** 兼容旧调用点（无区域信息时只认显式 UTC 偏移）。 */
function parseQuotaResetAt(text, now = Date.now()) {
  return parseResetWallClock(text, 'intl', now);
}

function isUsageQuotaExhausted(parsed, text = '') {
  const code = businessCodeOf(parsed);
  // 6004/6008 = 账号用量上限；14018 = 积分耗尽（同属不可重试、应换号）。
  if (code === 6004 || code === 6008 || code === 14018) return true;
  const hay = `${parsed?.msg || ''} ${parsed?.message || ''} ${parsed?.error?.message || ''} ${parsed?.displayMsg?.zh || ''} ${parsed?.displayMsg?.en || ''} ${text || ''}`;
  return /usage exceeds frequency limit|使用量已超出频率限制|insufficient[_ ]?quota|insufficient[_ ]?balance|余额不足|quota (?:exhausted|exceeded)|credits? (?:balance|exhausted|insufficient)|积分(?:已)?耗尽/i.test(hay);
}

const QUEUE_CODES = new Set([6020, 6021, 6022]);

/**
 * 识别上游排队条件。6020 等待（带位次）、6021 队列满、6022 用户排队数达上限。
 *
 * 三种信封都要认（同类项目实测）：顶层 `{code,data}`、`data.code` 嵌套、
 * `_meta['codebuddy.ai/errorMessage']` 里的 JSON 字符串。队列跟随模型/平台，
 * 换账号拿到的是同一位次，**不能**参与账号切号。
 */
function parseQueueAnswer(parsed) {
  const read = (obj) => {
    if (!obj || typeof obj !== 'object') return null;
    const code = businessCodeOf(obj);
    if (!QUEUE_CODES.has(code)) return null;
    const data = obj.data && typeof obj.data === 'object' ? obj.data : obj;
    const num = (key) => {
      const value = Number(data?.[key]);
      return Number.isFinite(value) && value >= 0 ? value : undefined;
    };
    return {
      code,
      position: num('queue_position') ?? num('position'),
      size: num('queue_size') ?? num('size'),
      retryAfter: num('retry_after') ?? num('retryAfter'),
    };
  };
  const direct = read(parsed);
  if (direct) return direct;
  const meta = parsed?._meta?.['codebuddy.ai/errorMessage'];
  if (typeof meta === 'string') {
    try { return read(JSON.parse(meta)); } catch { /* 不是 JSON：忽略 */ }
  }
  return read(parsed?.data);
}

function queueMessage(queue) {
  const position = Number.isFinite(queue?.position) ? queue.position : null;
  const size = Number.isFinite(queue?.size) ? queue.size : null;
  if (queue?.code === 6021) return '模型排队队列已满，请稍后重新发送这条消息，或换一个模型。';
  if (queue?.code === 6022) return '该模型的排队数已达上限，请稍后重新发送这条消息，或换一个模型。';
  if (position !== null && size !== null) {
    return `模型排队中：你排在第 ${position} 位，队列共 ${size} 个请求。请稍后重新发送这条消息，或换一个模型。`;
  }
  if (position !== null) return `模型排队中：你排在第 ${position} 位。请稍后重新发送这条消息，或换一个模型。`;
  return '模型排队中，请稍后重新发送这条消息，或换一个模型。';
}

/**
 * 统一的“上游失败 → 动作”分类。三条协议、账本、统计全部读这一份判据，
 * 避免同一份报文在不同路径得出不同结论（同类项目最常见的漂移点）。
 *
 * @param {{status?: number, parsed?: any, text?: string, region?: 'cn'|'intl', now?: number}} input
 * @returns {{kind: string, action: string, retryable: boolean, accountWorthy: boolean,
 *   resetAt: number, queue: any, code: number|null, message: string,
 *   noResetTime?: boolean}}
 */
function classifyUpstreamFailure({ status = 0, parsed = null, text = '', region = 'intl', now = Date.now() } = {}) {
  const code = businessCodeOf(parsed);
  const human = upstreamHumanText(parsed, text, { status });
  const hay = `${human} ${parsed?.msg || ''} ${parsed?.message || ''} ${parsed?.displayMsg?.zh || ''} ${parsed?.displayMsg?.en || ''} ${text || ''}`;
  const resetAt = parseResetWallClock(hay, region, now);
  const result = (kind, action, retryable, accountWorthy, extra = {}) => ({
    kind, action, retryable, accountWorthy, resetAt, queue: null, code, message: human, ...extra,
  });

  const queue = parseQueueAnswer(parsed);
  if (queue) {
    return result('queue', 'wait-queue', false, false, { queue, message: queueMessage(queue) });
  }

  /*
   * 11140 同一码承载三种含义（同类项目实测）：内容审核、账号风控、以及
   * 带 rate/limit 措辞的软限流。**措辞决定动作**，不能只看码。
   */
  if (code === 11140) {
    if (/未通过安全审核|内容.*(?:审核|拦截)|content[_ ]?(?:policy|filter)|blocked by .*safety/i.test(hay)) {
      return result('policy_blocked', 'adjust-content', false, false);
    }
    if (/rate|limit|频率/i.test(hay)) {
      return result('rate_limit', resetAt ? 'wait-reset' : 'backoff', true, true);
    }
    return result('account_restricted', 'switch-account', false, true);
  }
  if (code === 12153 || /offline user session not found/i.test(hay)) {
    return result('session_dead', 'relogin', false, false);
  }
  if (code === 6000) {
    if (/切换其他模型|switch to .*other models/i.test(hay)) {
      return result('model_quota', 'switch-model', false, false);
    }
    if (resetAt || /quota|额度|usage exceeds/i.test(hay)) {
      return result('quota', 'wait-reset', false, true);
    }
    return result('rate_limit', 'switch-model', true, false);
  }
  if (isUsageQuotaExhausted(parsed, hay) || status === 402) {
    /*
     * **积分不足 ≠ 额度用尽**，两者必须分开——但**只分"有没有恢复时刻"**，
     * 分类结果（kind / action / 可重试性）保持与原先完全一致：
     *
     *   6004 / 6008（账号用量上限）→ 有重置时刻，等它回来 → `quota` / wait-reset
     *   14018（积分 / 余额耗尽）    → **没有"重置时刻"**，充钱或换号才有用
     *
     * 早先把两者都当 `quota` 并去文案里解析时刻，于是 14018 的套餐到期日被
     * 当成"恢复时间"，界面上出现"积分不足但还剩 X 小时"（用户直接指出来的）。
     *
     * 但对**下游**（映射到 insufficient_quota、不可重试、账号级可切号）它们
     * 必须完全一样 —— 所以这里仍然返回 `quota`，只额外带一个
     * `noResetTime: true`，让 `noteFailureStats` 别去解析 resetAt。
     */
    /*
     * 402（billing: credits exhausted）与 14018 同理：积分/余额耗尽。
     * 两者都**没有恢复时刻**，只是下游分类保持一致。
     */
    const creditsOnly = status === 402 || code === 14018
      || /insufficient[_ ]?balance|余额不足|积分(?:已)?耗尽|credits? (?:balance|exhausted|insufficient)/i.test(hay);
    return result('quota', 'wait-reset', false, true, creditsOnly ? { noResetTime: true } : {});
  }
  if (code === 14003) {
    return result('model_busy', 'switch-model', true, false);
  }
  if (isContextOverflow(parsed, hay)) {
    const marker = /prompt (?:is )?too long/i.test(human) ? '' : ' (prompt is too long)';
    return result('context_overflow', 'compact-context', false, false, { message: `${human}${marker}` });
  }
  if (code === 11102 || code === 11158
    || /service info not found|not allowed for user type/i.test(hay)) {
    return result('model_not_found', 'switch-model', false, false);
  }
  if (code === 11128 || /unapproved channel|channel verification/i.test(hay)) {
    return result('channel', 'diagnose', false, false);
  }
  if (code === 11133 || /model_param_invalid|invalid_reasoning_effort/i.test(hay)) {
    return result('parameter', 'fix-request', false, false);
  }
  if (code === 11151 || code === 11101) {
    return result('parameter', 'new-session', false, false);
  }
  if (code === 11134) {
    return result('server', 'retry', true, false);
  }
  if ((status === 401 || status === 403) && isGatewayEdgeAuth(status, ` ${human} ${text || ''} `)) {
    /* 网关边缘 HTML/OPENRESTY/APISIX 401/403：不判吊销、也不当作账号必然失效（有冷却自动回池）。 */
    return result('gateway_auth', 'retry-later', false, false);
  }
  if (status === 401) return result('auth', 'relogin', false, false);
  if (status === 403) return result('account', 'check-account', false, false);
  if (status === 429 || code === 6003 || code === 15001) {
    const accountWorthy = Number(code) !== 6003 && Number(code) !== 15001;
    return result('rate_limit', 'backoff', true, accountWorthy);
  }
  if (status >= 500) return result('server', 'retry', true, false);
  if (status >= 400) return result('client', 'fix-request', false, false);
  if (status === 0) return result('network', 'retry', true, false);
  return result('unknown', 'diagnose', false, false);
}

/** 上面的错误原文里保留上游 msg，同时给出“是 WorkBuddy 登录过期”的可操作说明。 */
function upstreamAuthMessage(parsed, source = '') {
  const detail = String(parsed?.msg || parsed?.message || '').trim();
  /* 当前生效的是插件 OAuth 凭据时提示去插件面板重登；桌面凭据才提示桌面端（issue #43 附带建议） */
  const where = source === 'plugin' ? 'the WorkBuddy plugin panel' : 'the WorkBuddy desktop app';
  return `workbuddy-bridge: upstream login expired — re-login in ${where}, then retry`
    + (detail ? ` (${shortError(detail, 160)})` : '');
}

/**
 * 单请求内透明换号：只救「上游明确证明未处理、未扣费」的失败。
 * 限流（429/6004）、额度/积分耗尽（402/14018）、会话失效（12153）、账号风控（11140）。
 * 5xx 与网络中断可能已到达模型并计费，换号会重复扣费 → 不换；
 * gateway_auth（边缘跳拒绝）/ account / channel / model_busy / queue / client 换号无效 → 不换。
 * 注：classifyUpstreamFailure 不产出 credential_rejected（12153 走 session_dead），
 * 若将来新增该 kind 再按设计矩阵补进来。
 */
const SWITCH_WORTHY = new Set(['rate_limit', 'quota', 'session_dead', 'account_restricted']);
/** 换号次数响应头：只写尝试次数（含首次），不暴露账号 / uid / 错误正文。 */
const FAILOVER_HEADER = 'X-WorkBuddy-Failover';

/**
 * 三条协议共用的上游调用：11128 时按“删品牌行 → 删首段 → 中性 system”渐进
 * 重试，并把成功/最后尝试的兜底策略带回去，供响应头与账本记录。
 *
 * 限流许可只取一次：兜底是同一逻辑请求的延续。
 */
async function callUpstreamWithChannelFallback(payload, model, conversationId, clientSignal, poolCtx = null) {
  const readFailure = async (attempt) => {
    const text = attempt.res.ok ? '' : (attempt.bodyText ?? await attempt.res.text().catch(() => ''));
    let parsed;
    try { parsed = JSON.parse(text); } catch { /* 非 JSON：保留原文 */ }
    return { ...attempt, bodyText: text, parsed, fallback: null };
  };
  /*
   * 最终失败只记一次统计（见 noteFailureStats）。中间 11128 救援尝试不记，
   * 否则一次请求会被算成 N 次限流；成功也不记。
   */
  const finalize = async (attempt) => {
    if (!attempt.res.ok) {
      const auth = attempt.auth || await resolveAuth().catch(() => null);
      attempt.auth = auth;
      noteFailureStats(auth, model, attempt);
    } else {
      /* 成功一次只作废本模型的「登录失效」临时标记；账号健康记录由健康存储按结论性证据管理。 */
      try {
        const a = attempt.auth || await resolveAuth();
        if (credentialInvalidStats.size) {
          const prefix = rateLimitKey(a, '');
          let changed = false;
          for (const k of [...credentialInvalidStats.keys()]) if (k.startsWith(prefix)) { credentialInvalidStats.delete(k); changed = true; }
          if (changed) saveRateStateSoon();
        }
        credentialRevokedIdentities.delete(rateLimitKey(a, '').split('\0')[0]);
      } catch { /* 清账失败不影响响应 */ }
    }
    return attempt;
  };

  /*
   * ── 同请求内透明换号（对齐 dsh-connect-workbuddy 的核心体验）──────────────
   * 触发：用户显式开启自动换号（poolCtx.eligible）、用的是桌面账号池凭据、且上游在
   * 还没向客户端写任何字节时返回非 2xx（流一旦开始不会走到这里）。换到同区另一个
   * 可用账号重试。只对「上游明确证明未处理、未扣费」的失败换号：限流、额度/积分耗尽、
   * 会话失效、账号风控（见 SWITCH_WORTHY）。5xx 与网络中断可能已计费，不换号；
   * 请求/内容/模型/渠道/排队/网关边缘拒绝也不换号。绝不跨区。
   */
  const ctx = poolCtx && poolCtx.eligible === true
    && (typeof poolCtx.getCandidates === 'function' || (Array.isArray(poolCtx.candidates) && poolCtx.candidates.length >= 1))
    ? poolCtx : null;
  if (!ctx) {
    // 未开启池 / 没有候选：单次调用，与原行为逐字一致（仅透传 usedAuth 以支持逐账号探测）。
    return runWithoutPool(poolCtx && poolCtx.usedAuth ? poolCtx.usedAuth : null);
  }
  const region = upstreamRegion(ctx.initialAuth || {});
  const tried = new Set([String(ctx.initialAuth?.userId || ctx.initialAuth?.uid || '')]);
  const failures = [];
  const runTrackedAttempt = async (authToUse, convForAttempt = conversationId) => {
    const uid = String(authToUse?.userId || authToUse?.uid || '');
    const store = requestScope.getStore();
    if (store && uid) store.uid = uid;
    if (uid) {
      poolInflightByUid.set(uid, (poolInflightByUid.get(uid) || 0) + 1);
    }
    try {
      const result = await runWithoutPool(authToUse, convForAttempt);
      if (uid && result?.res?.ok) {
        poolDispatchCountByUid.set(uid, (poolDispatchCountByUid.get(uid) || 0) + 1);
        poolLastDispatchedByUid.set(uid, Date.now());
      }
      return result;
    } finally {
      if (uid) {
        const cur = poolInflightByUid.get(uid) || 1;
        if (cur <= 1) poolInflightByUid.delete(uid);
        else poolInflightByUid.set(uid, cur - 1);
      }
    }
  };
  let attempt = await runTrackedAttempt(ctx.initialAuth || null);
  if (attempt.res.ok && ctx.conv) {
    const okUid = String(attempt.auth?.userId || ctx.initialAuth?.userId || ctx.initialAuth?.uid || '');
    if (okUid) setStickyUid(region, ctx.conv, okUid);
  }
  const switchedFrom = String(attempt.auth?.userId || ctx.initialAuth?.userId || '');
  let candidates = Array.isArray(ctx.candidates) ? ctx.candidates : null;
  // `hop` 是换号次数（不是总尝试数）：0 → 只发 1 次；默认 2 → 最多 3 次尝试。
  const maxHops = numEnv('WORKBUDDY_FAILOVER_MAX_HOPS', 2, { min: 0, max: 4, integer: true });
  for (let hop = 0; hop < maxHops; hop += 1) {
    if (attempt.res.ok || clientSignal?.aborted) break;
    const status = Number(attempt.res?.status) || 0;
    const text = String(attempt.bodyText || '');
    const authUsed = attempt.auth || ctx.initialAuth;
    const verdict = classifyUpstreamFailure({ status, parsed: attempt.parsed, text, region: upstreamRegion(authUsed) });
    let kind = status === 0 ? 'network' : verdict.kind;
    if ((status === 401 || status === 403) && isGatewayEdgeAuth(status, text)) kind = 'gateway_auth';
    else if (kind === 'auth') kind = 'gateway_auth';
    // 刷新跳已确认吊销（12153）的账号，随后网关 HTML 401 也按结论性 session_dead 归（issue #43）
    kind = liftKindForRevokedCredential(kind, authUsed);
    const previousUid = String(authUsed?.userId || authUsed?.uid || '');
    failures.push({ uid: previousUid, kind, status });
    // 每次失败立即写健康记录（live-request）：下一轮排序天然避开坏号，无需等看门狗。
    const mapped = outcomeFromKind(kind, { verdict, model });
    if (mapped && previousUid) {
      recordAccountHealth(region, previousUid, { ...mapped, modelId: model, source: 'live-request', ...(text ? { message: redactSecrets(text).slice(0, 200) } : {}) }, { auth: authUsed, reason: kind });
    }
    if (!SWITCH_WORTHY.has(kind)) break;
    if (candidates === null) {
      candidates = typeof ctx.getCandidates === 'function' ? (await ctx.getCandidates().catch(() => [])) : [];
    }
    if (!candidates.length) break;
    const nextAuth = await pickNextPoolAuth(candidates, tried, region, clientSignal, model);
    if (!nextAuth) break;
    tried.add(String(nextAuth.userId || nextAuth.uid || ''));
    // 400ms 间隔（可中断）：用量上限按请求频率触发，零间隔会把每个候选都撞一遍。
    await new Promise((/** @type {(value?: any) => void} */ resolve) => {
      if (clientSignal?.aborted) return resolve();
      const timer = setTimeout(resolve, numEnv('WORKBUDDY_FAILOVER_GAP_MS', 400, { min: 0, max: 10_000, integer: true }));
      clientSignal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
    });
    if (clientSignal?.aborted) break;
    const nextUid = String(nextAuth.userId || nextAuth.uid || '');
    log('pool failover retry', kind, status, previousUid.slice(0, 8), '->', nextUid.slice(0, 8));
    // 跨号故障转移按目标账号隔离 X-Conversation-ID，避免新账号原样重放旧账号刚触发限流/风控的会话 ID（yreidev #38）。
    const hopConvId = nextUid && conversationId && nextUid !== previousUid
      ? stableUuidV7FromHex(createHash('sha256').update(`${nextUid}\0${conversationId}`).digest('hex'))
      : conversationId;
    attempt = await runTrackedAttempt(nextAuth, hopConvId);
    if (attempt.res.ok) {
      // 成功的账号记一次 ok（清掉它之前的瞬时失败；结论性失败不因一次普通成功而清）。
      const okUid = String(attempt.auth?.userId || attempt.auth?.uid || '');
      if (okUid) {
        recordAccountHealth(region, okUid, { outcome: 'ok', source: 'live-request', modelId: model }, { auth: attempt.auth, successOnly: true });
        if (ctx.conv) setStickyUid(region, ctx.conv, okUid);
      }
    }
  }
  if (failures.length) {
    attempt.failover = { from: switchedFrom, attempts: tried.size, failures: failures.map((f) => ({ uid: f.uid, kind: f.kind, status: f.status })) };
    log('pool failover done', attempt.res.ok ? 'ok' : 'failed', 'attempts=' + tried.size, failures.map((f) => f.kind).join(','));
  }
  return attempt;

  async function runWithoutPool(usedAuth, convForAttempt = conversationId) {
    const acctKey = String(usedAuth?.userId || usedAuth?.uid || '');
    const turnCtx = allocateTurnContext(convForAttempt, payload, acctKey);
    // body 级 conversation_id：上游按它分前缀缓存槽；若某个上游 build 把它当未知字段拒绝就自动去掉并关闭本进程注入。
    const withBodyId = (p) => (conversationIdBodyEnabled && convForAttempt
      ? { ...p, conversation_id: convForAttempt }
      : p);
    const preparePayload = (p) => enrichOfficialChatPayload(withBodyId(p), turnCtx);
    let first = await readFailure(
      await callUpstream(JSON.stringify(preparePayload(payload)), model, convForAttempt, clientSignal, { usedAuth, turnCtx }),
    );
    if (!first.res.ok && isConversationIdFieldRejected(first.parsed, first.bodyText)) {
      conversationIdBodyEnabled = false;
      log('upstream rejected conversation_id body field; disabling body injection for this process');
      first = await readFailure(
        await callUpstream(JSON.stringify(enrichOfficialChatPayload(payload, turnCtx)), model, convForAttempt, clientSignal, { skipRateLimit: true, usedAuth, turnCtx }),
      );
    }
    if (!is11128Response(first.res, first.parsed)) return finalize(first);
    // 11128 渠道校验：沿用原救援阶梯（同账号内改写 system），与换号无关。
    return finalize(await rescueChannel11128(first, payload, convForAttempt, clientSignal, model, turnCtx));
  }
}

/**
 * 11128 渠道校验的救援阶梯（仅同账号内改写 system / 退避），与透明换号无关。
 * 只处理一个已是 11128 的 attempt；其它失败原样返回。
 */
async function rescueChannel11128(first, payload, conversationId, clientSignal, model, turnCtx = null) {
  const readFailure = async (attempt) => {
    const text = attempt.res.ok ? '' : (attempt.bodyText ?? await attempt.res.text().catch(() => ''));
    let parsed;
    try { parsed = JSON.parse(text); } catch { /* 非 JSON：保留原文 */ }
    return { ...attempt, bodyText: text, parsed, fallback: null };
  };
  let attempt = first;
  const withBodyId = (p) => (conversationIdBodyEnabled && conversationId
    ? { ...p, conversation_id: conversationId }
    : p);
  let payloadForUpstream = enrichOfficialChatPayload(withBodyId(payload), turnCtx || allocateTurnContext(conversationId, payload));
  let lastFallback = null;
  let tried = 0;
  attempt.fallback = null;
  for (const candidate of channelFallbackCandidates(payloadForUpstream)) {
    if (clientSignal?.aborted) break;
    tried += 1;
    lastFallback = candidate.strategy;
    log(`upstream 11128; retrying with ${candidate.strategy}`);
    attempt = await readFailure(
      await callUpstream(
        JSON.stringify(candidate.payload),
        model,
        conversationId,
        clientSignal,
        { skipRateLimit: true, usedAuth: first.auth || null, turnCtx },
      ),
    );
    attempt.fallback = candidate.strategy;
    if (attempt.res.ok) return attempt;
    if (!is11128Response(attempt.res, attempt.parsed)) return attempt;
  }
  log('channel fallback exhausted', attempt.res.status, String(attempt.bodyText || '').slice(0, 300));
  attempt.fallback = lastFallback;
  if (is11128Response(attempt.res, attempt.parsed)) {
    attempt.channelRejected = true;
    attempt.channelAttempts = 1 + tried;
    // 零隐私排障线索：固定词表命中次数 + 字段 + 行号，不含任何正文。
    attempt.clue = channelRejectClue(payload);
  }
  return attempt;
}

/** 一次上游尝试的账本/响应头元数据（三条协议共用）。 */
function channelAttemptMeta(attempt, up) {
  return {
    ...(attempt.fallback ? { fallback: attempt.fallback, fallbackOk: up.ok } : {}),
    ...(attempt.channelRejected
      ? { channelRejected: true, channelAttempts: attempt.channelAttempts }
      : {}),
    ...(attempt.clue ? { clue: attempt.clue } : {}),
  };
}

/** 11128 全降级失败时给用户的可操作文案（不包含任何对话内容）。 */
function channelRejectedMessage(attempt) {
  const n = Math.max(1, Number(attempt?.channelAttempts) || 1);
  return 'workbuddy-bridge: upstream channel verification rejected this request'
    + ` after ${n} attempt(s). The bridge already neutralized the known host/identity templates;`
    + ' resending the same payload is unlikely to help. See docs/TROUBLESHOOTING.md (11128).';
}

/** 确定性拒绝：告诉所有会重试的客户端“别再试了”。 */
const DETERMINISTIC_NO_RETRY_KINDS = new Set([
  'quota', 'model_quota', 'account_restricted', 'policy_blocked', 'context_overflow',
  'model_not_found', 'parameter', 'channel', 'session_dead',
]);

function deterministicErrorHeaders(verdict) {
  if (verdict.kind === 'queue') {
    const wait = Number(verdict.queue?.retryAfter) > 0 ? Number(verdict.queue.retryAfter) : 5;
    return { 'x-should-retry': 'false', 'retry-after': String(wait) };
  }
  if (DETERMINISTIC_NO_RETRY_KINDS.has(verdict.kind)) {
    // quota 的重置在数小时后：给 0 是“现在别等”，不是“立刻重试”；
    // 配合 x-should-retry=false，SDK 会直接停手。
    return { 'x-should-retry': 'false', 'retry-after': '0' };
  }
  return {};
}

/** 统一的上游失败 HTTP 状态（三条协议共用语义，客户端各自包形状）。 */
function upstreamFailureStatus(verdict, upStatus) {
  switch (verdict.kind) {
    case 'queue':
    case 'model_quota':
    case 'model_busy':
    case 'rate_limit':
      return 429;
    case 'quota':
      return Number(upStatus) === 402 ? 402 : 429;
    case 'account_restricted':
      return 403;
    case 'policy_blocked':
      return Number(upStatus) === 403 ? 403 : 400;
    case 'context_overflow':
    case 'parameter':
    case 'channel':
      return 400;
    case 'model_not_found':
      return Number(upStatus) === 404 ? 404 : 400;
    case 'session_dead':
    case 'auth':
      return 502;
    case 'gateway_auth':
      return 502;
    case 'server':
      return Number(upStatus) >= 500 ? Number(upStatus) : 502;
    case 'client':
      return Number(upStatus) >= 400 ? Number(upStatus) : 400;
    case 'network':
      return 502;
    default:
      return Number(upStatus) >= 400 ? Number(upStatus) : 502;
  }
}

/** OpenAI 兼容错误 type。 */
function openAIErrorType(verdict, { authFailure = false, channelRejected = false } = {}) {
  if (authFailure) return 'upstream_auth_error';
  if (channelRejected || verdict.kind === 'channel') return 'upstream_channel_error';
  switch (verdict.kind) {
    case 'quota': return 'insufficient_quota';
    case 'model_quota': return 'model_quota_exceeded';
    case 'model_busy':
    case 'rate_limit': return 'rate_limit_error';
    case 'account_restricted': return 'account_restricted';
    case 'policy_blocked': return 'content_policy_error';
    case 'queue': return 'model_queue';
    case 'context_overflow':
    case 'model_not_found':
    case 'parameter':
    case 'client': return 'invalid_request_error';
    case 'server':
    case 'network':
    default: return 'upstream_error';
  }
}

/** OpenAI 兼容错误 code：优先保留上游业务码/字符串码。 */
function errorCodeForVerdict(verdict, extCode) {
  switch (verdict.kind) {
    case 'queue': return 'MODEL_QUEUE';
    case 'context_overflow': return 'context_length_exceeded';
    case 'model_not_found': return verdict.code === 11158 ? 'model_not_allowed' : 'model_not_found';
    case 'account_restricted': return 11140;
    case 'policy_blocked': return 'CONTENT_POLICY';
    default: return extCode ?? verdict.code ?? null;
  }
}

/** Anthropic Messages 错误 type。 */
function anthropicErrorType(verdict, { authFailure = false, channelRejected = false } = {}) {
  if (authFailure) return 'authentication_error';
  if (channelRejected || verdict.kind === 'channel') return 'api_error';
  switch (verdict.kind) {
    case 'quota':
    case 'model_quota':
    case 'model_busy':
    case 'rate_limit':
    case 'queue': return 'rate_limit_error';
    case 'account_restricted':
    case 'policy_blocked': return 'permission_error';
    case 'context_overflow':
    case 'model_not_found':
    case 'parameter':
    case 'client': return 'invalid_request_error';
    case 'server':
    case 'network': return 'overloaded_error';
    default: return 'api_error';
  }
}

/** Responses 错误 code（Codex 按这个决定是否退避）。 */
function responsesErrorCodeForVerdict(verdict, extCode) {
  switch (verdict.kind) {
    case 'quota': return 'insufficient_quota';
    case 'model_quota': return 'model_quota_exceeded';
    case 'model_busy':
    case 'rate_limit': return 'rate_limit_exceeded';
    case 'queue': return 'model_queue';
    case 'account_restricted': return 'account_restricted';
    case 'policy_blocked': return 'content_policy_violation';
    case 'context_overflow': return 'context_length_exceeded';
    case 'model_not_found': return verdict.code === 11158 ? 'model_not_allowed' : 'model_not_found';
    case 'session_dead':
    case 'auth': return 'authentication_error';
    case 'gateway_auth': return 'upstream_gateway_auth';
    case 'parameter': return typeof extCode === 'string' && extCode ? extCode : 'invalid_request_error';
    case 'server':
    case 'network': return 'server_is_overloaded';
    case 'client': return 'invalid_request_error';
    case 'channel': return 'invalid_request_error';
    default: return typeof extCode === 'string' && extCode ? extCode : 'upstream_error';
  }
}

/** 失败文案：保留上游原话 + 业务码，便于用户对照和 adapter 分类。 */
function failureMessage(verdict, status, { authFailure = false, channelRejected = false, attempt = null } = {}) {
  if (authFailure) return upstreamAuthMessage(attempt?.parsed, attempt?.auth?.source);
  if (channelRejected) return channelRejectedMessage(attempt);
  const code = verdict.code ? ` (code ${verdict.code})` : '';
  return `workbuddy-bridge: upstream ${status}${code}: ${verdict.message}`;
}

/**
 * 首包/排队超时的统一错误响应。返回 true 表示已处理（调用方直接 return）。
 * 三条协议各自保留自己的错误形状，但状态码统一 504，客户端会按超时重试。
 */
function handleUpstreamTimeout(res, protocol, error) {
  if (error?.code !== 'UPSTREAM_FIRST_BYTE_TIMEOUT' && error?.code !== 'UPSTREAM_QUEUE_TIMEOUT') return false;
  const message = `workbuddy-bridge: ${error.message}`;
  if (protocol === 'anthropic') {
    json(res, 504, { type: 'error', error: { type: 'api_error', message } });
  } else if (protocol === 'responses') {
    json(res, 504, { error: { type: 'upstream_error', code: 'upstream_timeout', message } });
  } else {
    json(res, 504, { error: { type: 'upstream_timeout', message } });
  }
  return true;
}

// ── SSE parsing and aggregation (non-streaming clients only) ─────────────
function mergeToolCallDelta(acc, deltas) {
  for (const d of deltas || []) {
    /*
     * 上游偶尔省略 `index`。旧写法把每个分片都当成新调用（`acc.length`），
     * 一次调用会被拆成 N 个截断的 tool_call。无 index 时按"同一调用的分片"
     * 处理；只有带新 id 且与上一槽不同，才认为开始了下一次调用。
     */
    const last = acc.length ? acc[acc.length - 1] : null;
    const idx = Number.isInteger(d.index)
      ? d.index
      : (d.id && last?.id && d.id !== last.id ? acc.length : Math.max(0, acc.length - 1));
    acc[idx] ??= { id: undefined, type: 'function', function: { name: '', arguments: '' } };
    const slot = acc[idx];
    if (d.id) slot.id = d.id;
    if (d.type) slot.type = d.type;
    if (d.function?.name) slot.function.name += d.function.name;
    if (d.function?.arguments) slot.function.arguments += d.function.arguments;
  }
}

async function aggregateStream(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '', reasoning = '', finishReason = null, usage = null, id = null, model = null, created = null;
  /*
   * 成功解析出的 SSE 数据块数。
   *
   * 为什么需要它：上游回 **HTTP 200 但不是 SSE**（典型：网关把错误包成 200 的
   * HTML）时，这个函数会安静地返回一个「content 为空」的聚合结果 —— 调用方原先
   * 无条件记 `ok: true` 并回 200，用户拿到的是「结构完整但没内容」的成功响应，
   * 账本也记成功。**静默错数据**比报错难查得多。
   * `parsed === 0` 就是「这一坨根本不是 SSE」，据此按失败处理。
   */
  let parsed = 0;
  /*
   * 是否看到了「这一轮正常结束」的信号：`finish_reason` 或 `[DONE]`。
   *
   * 为什么与 `parsed` 分开：`parsed > 0` 只说明"解析出了 SSE 块"，不代表流**跑完了**。
   * 上游在吐了几段内容之后**干净地半关**（代理超时后正常收尾、chunked 结束但没给
   * finish_reason / usage / [DONE]）时，原先这个函数照样返回
   * `finish_reason: "stop"` 的完整对象 → 调用方回 200 并记 `ok:true`，客户端以为
   * 回答说完了（其实是半句），账本上还是一条健康的 0/0 tokens 记录。
   * 实测：只喂一帧 content、然后干净 EOF → `parsed=1, finish_reason="stop", usage=undefined`。
   */
  let sawDone = false;
  let sawFinishReason = false;
  const toolCalls = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      if (payload === '[DONE]') { sawDone = true; continue; }
      let j; try { j = JSON.parse(payload); } catch { continue; }
      parsed += 1;
      id ??= j.id; model ??= j.model; created ??= j.created;
      if (j.usage) usage = j.usage;
      const choice = j.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) { finishReason = choice.finish_reason; sawFinishReason = true; }
      const d = choice.delta || {};
      if (typeof d.content === 'string') content += d.content;
      if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
      if (d.tool_calls) mergeToolCallDelta(toolCalls, d.tool_calls);
    }
  }
  // 收尾：最后一行可能没有换行符结尾（干净结束但缺 `\n`），别把它丢掉
  if (buffer.trim()) {
    const payload = buffer.trim().startsWith('data:') ? buffer.trim().slice(5).trim() : '';
    if (payload === '[DONE]') sawDone = true;
    else if (payload) {
      try {
        const j = JSON.parse(payload);
        parsed += 1;
        id ??= j.id; model ??= j.model; created ??= j.created;
        if (j.usage) usage = j.usage;
        const choice = j.choices?.[0];
        if (choice) {
          if (choice.finish_reason) { finishReason = choice.finish_reason; sawFinishReason = true; }
          const d = choice.delta || {};
          if (typeof d.content === 'string') content += d.content;
          if (typeof d.reasoning_content === 'string') reasoning += d.reasoning_content;
          if (d.tool_calls) mergeToolCallDelta(toolCalls, d.tool_calls);
        }
      } catch { /* 半截 JSON：丢弃 */ }
    }
  }
  const message = { role: 'assistant', content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.length) message.tool_calls = toolCalls.filter(Boolean);
  return {
    parsed,
    /*
     * 「这一轮真的跑完了吗」。`parsed === 0` 是"根本不是 SSE"；这里再补一条
     * "是 SSE、但流在半路干净地断了" —— 调用方据此按失败处理，不要伪装成成功。
     * 工具调用也算终止信号：上游给了完整 tool_calls 就会带 finish_reason，
     * 但万一只给工具不给 finish_reason，我们也不该把它判成截断。
     */
    completed: sawDone || sawFinishReason || toolCalls.length > 0,
    id: id || `chatcmpl-${trace().slice(0, 24)}`,
    object: 'chat.completion',
    created: created || Math.floor(Date.now() / 1000),
    model: model || '',
    choices: [{ index: 0, message, finish_reason: finishReason || 'stop' }],
    ...(usage ? { usage } : {}),
  };
}

/**
 * 上游 usage → 本地账本字段。
 *
 * **必须留在模块级**：OpenAI 的 `/v1/chat/completions` 与 Anthropic 的
 * `/v1/messages` 两条协议路径都要用它。原先它定义在 chat/completions 的
 * 块作用域里，Anthropic 路由根本看不到，一调就是 `ReferenceError`。
 */
const usageOf = (u) => ({
  promptTokens: Number(u?.prompt_tokens) || 0,
  completionTokens: Number(u?.completion_tokens) || 0,  /*
   * 提示缓存命中量（2026-10-13 加）。
   *
   * ## 为什么必须记它
   *
   * 提示缓存是这条链路上**最大的单因素**，而且只体现在两处、都不记账：
   *   · **成本**：实测同一批大请求，未命中 0.0142 积分/1k tokens、
   *     已命中 0.0005 —— 差 **26 倍**。93 条 >=40k 的请求里，
   *     **6 条未命中就花掉 10.00 积分**，而 87 条命中合计才 10.20。
   *     不记缓存量的话，这 10 个积分在控制台上看起来和"正常用量"毫无区别。
   *   · **延迟**：实测冷缓存 TTFT 14.8s → 命中后 5.9s（2.5 倍）；
   *     66k 上下文下 4.6s → 5.6s 量级的抖动也主要来自这里。
   *
   * ## 字段口径
   *
   * 上游同时给 `prompt_tokens_details.cached_tokens`（真实值）与顶层的
   * `cached_tokens`/`prompt_cache_hit_tokens`（有时是恒 0 的占位）——
   * 所以取**一组同义字段的最大值**，而不是 `??` 链：0 不是 nullish，
   * 用 `??` 会被那个占位 0 挡住（`adapter.mjs` 的 `maxAlias` 是同款理由）。
   *
   * 缺失时**不写字段**（老账本、桩上游都没有），而不是写 0 ——
   * 0 是"确实没命中"，与"上游没报"是两件事，混起来会让命中率统计失真。
   */
  ...(() => {
    const cached = [
      u?.prompt_tokens_details?.cached_tokens,
      u?.prompt_cache_hit_tokens,
      u?.cached_tokens,
      u?.cache_read_tokens,
    ].reduce((best, v) => {
      const n = Number(v);
      return Number.isFinite(n) && n > best ? n : best;
    }, 0);
    // 上游直接给了未命中计数时优先采信（DeepSeek 原生 prompt_cache_miss_tokens）
    const miss = Number(u?.prompt_cache_miss_tokens);
    const out = {};
    if (cached > 0) out.cachedTokens = cached;
    if (Number.isFinite(miss) && miss >= 0) out.cacheMissTokens = miss;
    return out;
  })(),
  /*
   * 本轮积分：上游给了就记上游的；**没给就用余额差值兜底**。
   *
   * ## 为什么需要兜底（用户两个诉求合成一条）
   *
   *   1. 「本轮积分怎么重进应用就消失了」—— 面板的 `ChatTurnCost` 完全依赖
   *      本地账本里的 `credit` 字段去匹配；上游不回 `credit` 时账本里根本没有
   *      这个字段，重进应用后匹配不到就只能显示「未读到」。
   *   2. 「没有准确数据你就用之前积分减去当前不就是消耗吗」—— 完全正确：
   *      余额是**权威值**（上游账务系统给的），前后相减就是这一轮真实消耗。
   *
   * 值由 `withCreditDelta()` 在请求前后采样余额算好，放在 ALS 里（`creditDelta`），
   * 所以三条协议路径（chat / messages / responses）共用同一份兜底，不必各写一遍。
   *
   * `creditSource` 明确标出来源，面板据此区分「上游回报」与「余额差值」 ——
   * 后者可能被同一时刻的其它请求影响（并发时两次采样之间混入了别人的消耗），
   * 不标出来源就是在把估算冒充权威。
   */
  ...(typeof u?.credit === 'number'
    ? { credit: u.credit, creditSource: 'upstream' }
    : (() => {
      const delta = requestScope.getStore()?.creditDelta;
      const hasTokens = (Number(u?.prompt_tokens) || 0) > 0 || (Number(u?.completion_tokens) || 0) > 0;
      return typeof delta === 'number' && Number.isFinite(delta) && (delta > 0 || (delta === 0 && hasTokens))
        ? { credit: delta, creditSource: 'balance-delta' }
        : {};
    })()),
});

// ── Anthropic Messages API 兼容层（POST /v1/messages）─────────────────────
/**
 * 为什么需要这一层
 * ----------------
 * Claude Code 说的是 Anthropic 的 Messages 协议，**不是** OpenAI 的
 * chat/completions。两者在请求结构、响应结构、流式事件格式上都不一样，
 * 光把 Base URL 指过来是接不上的（会直接 404，因为桥原先没有这个路由）。
 *
 * 这一层做两件事：把 Anthropic 请求翻译成上游认的 OpenAI 请求；再把上游的
 * OpenAI 流翻译回 Anthropic 的事件流。翻译是**有损但语义等价**的，下面每处
 * 不可逆的映射都单独注明了原因。
 *
 * 上游只支持流式，所以这里统一走上游流式：`stream:false` 的客户端先收完
 * 再聚合成一个完整 message。
 */

/**
 * 模型名解析。Claude Code 会发 `claude-sonnet-4-...` 这类名字，上游没有这些 id。
 *
 * 顺序：① 精确命中上游目录就原样用（允许用 `ANTHROPIC_MODEL` 指定真实模型）；
 * ② 带 haiku/flash 这类「小快」字样的走 fast 模型（Claude Code 拿它跑标题生成、
 * 文件摘要这类后台活，用大模型纯属浪费额度）；③ 其余走默认模型。
 *
 * 默认取 `glm-5.3` 而不是桥的通用默认 `deepseek-v4.1-flash`：Claude Code 是
 * Agent，全程依赖工具调用，而 `glm-5.3` 是实测 tool_calls 最稳的一个。
 */
const ANTHROPIC_MODEL = process.env.WORKBUDDY_ANTHROPIC_MODEL || 'glm-5.3';
const ANTHROPIC_FAST_MODEL = process.env.WORKBUDDY_ANTHROPIC_FAST_MODEL || 'glm-5.3-flash';

/**
 * Claude Code 的 `[1m]` 模型名后缀（`deepseek-v4.1-flash[1m]`）。
 *
 * 它**不是**上游模型 id 的一部分，而是客户端的开关：Claude Code 对不认识的
 * 模型名一律按 200K 规划会话（自动压缩、用量分母），只有名字带 `[1m]` 时才承认
 * 1M 上下文（二进制里的判断是 `/\[1m\]/i`）。客户端会在提示里让用户加这个后缀。
 *
 * ⚠️ 所以必须在匹配**之前**剥掉：不剥的话精确匹配落空，再撞上下面那条
 * 「名字里有 flash 就算小快模型」的正则 —— 实测 `deepseek-v4.1-flash[1m]`
 * 被静默路由成 `glm-5.3-flash`，客户端界面仍显示 deepseek。
 */
const MODEL_1M_SUFFIX_RE = /\[1m\]$/i;

/**
 * 客户端原生模型名（别名）—— **封闭白名单**，不能靠"长得像"。
 *
 * PR #19 修掉了「`[1m]` 后缀落进 flash 正则」这一条，但判定本身仍是
 * `/haiku|flash|mini|small|fast/i`：而 `flash` 恰恰是 WorkBuddy 真实模型名
 * 的一部分（`deepseek-v4.1-flash` / `glm-5.3-flash`）—— 目录冷启动时
 * 合法的 id 依然会被当成"小快别名"换掉（issue #18 的第二条路径）。
 *
 * 现在只有**客户端真会发的那些名字**才算别名：
 *   - Anthropic 侧（Claude Code）：`claude-*` / `sonnet` / `opus` / `fable` /
 *     `opusplan` / `default`；名字里带 `haiku` 的走小快模型；
 *   - Responses 侧（Codex）：`gpt-*` / `o1…` / `codex-*`；名字里带
 *     `mini` / `nano` / `small` / `fast` 的走小快模型（**刻意不匹配 `codex`**：
 *     `gpt-5.1-codex` 是它的主力模型，不能降级）。
 */
const ANTHROPIC_ALIAS_MAIN_RE = /^(?:claude|opus|sonnet|haiku|fable|opusplan|default)(?:[-_. ].*)?$/i;
const ANTHROPIC_ALIAS_FAST_RE = /haiku/i;
const RESPONSES_ALIAS_MAIN_RE = /^(?:gpt|chatgpt|o[0-9]|codex)(?:[-_. ].*)?$/i;
const RESPONSES_ALIAS_FAST_RE = /mini|nano|small|fast/i;

function classifyClientAlias(id, protocol) {
  if (protocol === 'responses') {
    if (RESPONSES_ALIAS_MAIN_RE.test(id) && RESPONSES_ALIAS_FAST_RE.test(id)) return 'fast';
    if (RESPONSES_ALIAS_MAIN_RE.test(id)) return 'main';
    return '';
  }
  if (ANTHROPIC_ALIAS_MAIN_RE.test(id) && ANTHROPIC_ALIAS_FAST_RE.test(id)) return 'fast';
  if (ANTHROPIC_ALIAS_MAIN_RE.test(id)) return 'main';
  return '';
}

/**
 * 解析请求里的模型名（两条协议共用机制，别名表分开）。
 *
 * 判定顺序：
 *   1. 剥掉客户端后缀（`[1m]` 等，PR #19）；
 *   2. 精确命中目录（或 FEATURED 的精选 id）→ 原样用（用户指定的就是它）；
 *   3. **客户端原生别名** → 映射到默认 / 小快模型（兼容，不是偷换模型）；
 *   4. 其它名字 → **原样交给上游裁决**：目录已知时由预校验明确报 404
 *      （`preflightModelError`，与 OpenAI 路径同一套判据），目录还冷着时直接
 *      转发上游 —— 既不静默换模型，也不因为上游抖动就让请求失败。
 */
function resolveRequestedModel(requested, { defaultModel, fastModel, protocol }) {
  const raw = typeof requested === 'string' ? requested.trim() : '';
  const id = raw.replace(MODEL_1M_SUFFIX_RE, '').trim();
  if (!id) return defaultModel;
  const known = (m) => m && m.id === id;
  if (catalogCache.models.some(known) || FEATURED.some(known)) return id;
  const alias = classifyClientAlias(id, protocol);
  if (alias === 'fast') return fastModel || defaultModel;
  if (alias === 'main') return defaultModel;
  log(`${protocol}: unknown model id; forwarding as-is`, id);
  return id;
}

/** Anthropic 侧（Claude Code 直连）。 */
function resolveAnthropicModel(requested) {
  return resolveRequestedModel(requested, {
    defaultModel: ANTHROPIC_MODEL,
    fastModel: ANTHROPIC_FAST_MODEL,
    protocol: 'anthropic',
  });
}

/** Responses 侧（Codex 直连）。 */
function resolveResponsesModel(requested) {
  return resolveRequestedModel(requested, {
    defaultModel: RESPONSES_MODEL,
    fastModel: RESPONSES_FAST_MODEL,
    protocol: 'responses',
  });
}

/**
 * Anthropic 的 stop_reason 与 OpenAI 的 finish_reason 不是一一对应，需显式映射。
 *
 * ⚠️ `sawToolUse` 这一路是必要的兜底，不能只认 `finish_reason`：
 * Anthropic 的协议不变量是「有 `tool_use` 内容块 ⇒ `stop_reason: "tool_use"`」。
 * 而上游偶尔以 `stop` 收尾却已经把工具块发了出来（工具块已经在 wire 上了），
 * 此时报 `end_turn` 会让客户端把工具块当成**装饰性内容**、直接结束回合 ——
 * 工具调用被静默丢掉。既然块已经发出去了，stop_reason 就必须与之一致。
 */
function anthropicStopReason(finishReason, sawToolUse = false) {
  if (finishReason === 'tool_calls') return 'tool_use';
  if (finishReason === 'length') return 'max_tokens';
  if (sawToolUse) return 'tool_use';
  return 'end_turn';
}

/** 上游给的 arguments 是字符串形式的 JSON；模型偶尔吐半截，别让整个请求炸掉。 */
function safeJsonParse(s) {
  if (typeof s !== 'string' || !s.trim()) return {};
  try {
    const v = JSON.parse(s);
    // Anthropic 要求 tool_use.input 必须是对象
    return v && typeof v === 'object' ? v : {};
  } catch { return {}; }
}

/**
 * 零依赖的 token 估算（如实标注"估算"）。
 *
 * 上游没有任何 tokenizer 端点；这里用经验公式：ASCII ≈ 4 字符/token，
 * 非 ASCII（CJK 等）≈ 1 token/字 —— 比原来的"字节数 / 4"准得多（UTF-8 中文
 * 是 3 字节/字，按字节估会把中文算少一半以上）。Claude Code 用它显示上下文
 * 占用，**量级正确**即可。
 */
function estimateTokens(text) {
  const s = String(text ?? '');
  let ascii = 0;
  let wide = 0;
  /*
   * 等价于 `for (const ch of s)` 的码点语义（UTF-16 代理对算 1 个宽字符、孤立代理
   * 算 1 个宽字符），但用 charCodeAt 下标循环避免字符串迭代器开销 —— 每请求
   * 巨型 system prompt 上实测约快 2–3 倍，结果逐字符一致。
   */
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c < 0x80) { ascii += 1; continue; }
    wide += 1;
    if (c >= 0xD800 && c <= 0xDBFF && i + 1 < s.length) {
      const d = s.charCodeAt(i + 1);
      if (d >= 0xDC00 && d <= 0xDFFF) i += 1;
    }
  }
  return Math.ceil(ascii / 4) + wide;
}

/**
 * 一张图片折算多少 token。
 *
 * 图片按**像素**计价，与 base64 长度无关（Anthropic 官方口径：约 `宽×高/750`，
 * 单图大致落在 1,000–1,600）。我们没有解码尺寸的依赖（零依赖项目），
 * 所以取一个居中的常数。
 *
 * 为什么必须单独有这个常数：原先 `estimateRequestTokens` **完全没有图片分支**，
 * 于是同一张 260KB 的截图按放置位置得到两个都错的结果 ——
 *   ① 放在 `tool_result.content`（数组）里：走 `JSON.stringify` → 按字符数计价
 *      得 **66,584** tokens（真实约 1,000–1,600，**高估约 40–60 倍**）；
 *   ② 放在顶层 `{type:'image'}` 块里：既无 `.text` 无 `.content` 无 `.input`
 *      → 计 **0–4** tokens（**几乎不计**）。
 *
 * 这两个数字都直接喂给 Claude Code 的 `/context` 占用条与自动压缩阈值：
 * ① 会让它在每个截图工具的后续回合**过早压缩/拒绝历史**；② 则相反，
 * 让它**低估到溢出**。同一张图两种答案本身就说明口径不一致。
 */
const IMAGE_TOKEN_ALLOWANCE = 1200;

/** 这个内容块是不是一张图（Anthropic image / OpenAI image_url 两种形状）。 */
function isImagePart(part) {
  return part.type === 'image' || part.type === 'image_url';
}

/**
 * 从 `tool_result.content` / 工具输入等**任意嵌套结构**里估 token：
 * 文本按字符计价，图片按常数计价，**裸 base64 载荷不按字符算**。
 *
 * 递归是必要的：`tool_result.content` 可能是
 * `[{type:'text'}, {type:'image'}]`，也可能被再套一层（`{content:[...]}`）。
 * 只要在任意深度认出 `type:'image'` 就按图片计价（`isImagePart` 已经提前返回，
 * 连它的 `source.data` 都不会走到）。
 */
function estimateStructuredTokens(value, depth = 0) {
  if (value == null || depth > 8) return 0;
  if (typeof value === 'string') {
    // data URL 整串按一张图算；其余按字符
    return /^data:[^;,]+;base64,/i.test(value) ? IMAGE_TOKEN_ALLOWANCE : estimateTokens(value);
  }
  if (typeof value !== 'object') return 0;
  if (Array.isArray(value)) {
    let sum = 0;
    for (const item of value) sum += estimateStructuredTokens(item, depth + 1);
    return sum;
  }
  if (isImagePart(value)) return IMAGE_TOKEN_ALLOWANCE;
  let sum = 0;
  for (const [key, v] of Object.entries(value)) {
    /*
     * 兜底：没有 `type:'image'` 标记、但挂着**一长串 base64** 的载荷
     * （`{data: "iVBORw0..."}` 这类）。只对"长且是 base64 字符集"的值按图片算 ——
     * 不能无条件跳过 `data` / `base64` 键：工具输入里完全可能有个正经的短字段
     * 就叫 `data`，无条件跳过会把它的内容算丢。
     */
    if ((key === 'data' || key === 'base64') && typeof v === 'string'
      && v.length >= 512 && /^[A-Za-z0-9+/=\s]+$/.test(v)) {
      sum += IMAGE_TOKEN_ALLOWANCE;
      continue;
    }
    sum += estimateStructuredTokens(v, depth + 1);
  }
  return sum;
}

/**
 * 估算一条 /v1/messages 请求的输入 token：system + messages + tools 的文本面。
 * 供 `POST /v1/messages/count_tokens` 与流式首帧的 input_tokens 兜底使用。
 */
function estimateRequestTokens(body) {
  let total = estimateTokens(anthropicSystemText(body?.system));
  const messages = Array.isArray(body?.messages) ? body.messages : [];
  for (const m of messages) {
    total += 4; // 每条消息的角色与分隔开销（Anthropic 实测约 3–5）
    const c = m?.content;
    if (typeof c === 'string') {
      total += estimateTokens(c);
    } else if (Array.isArray(c)) {
      for (const part of c) {
        if (!part || typeof part !== 'object') continue;
        if (typeof part.text === 'string') total += estimateTokens(part.text);
        // 图片块：整块计价（不能再落到下面按字符算）
        if (isImagePart(part)) { total += IMAGE_TOKEN_ALLOWANCE; continue; }
        // tool_result（字符串 / 块数组）与 tool_use 的 input：递归估，
        // 图片按常数、base64 不计字符 —— 见 estimateStructuredTokens 的说明。
        if (part.content !== undefined) total += estimateStructuredTokens(part.content);
        if (part.input !== undefined) total += estimateStructuredTokens(part.input);
      }
    }
  }
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  for (const t of tools) {
    total += estimateTokens(t?.name) + estimateTokens(t?.description) + estimateTokens(JSON.stringify(t?.input_schema || {}));
  }
  return Math.max(1, total);
}

/**
 * Responses 请求体的输入 token 估算（`/v1/responses` 专用）。
 *
 * ## 为什么不能复用 {@link estimateRequestTokens}
 *
 * 那个函数按 **Anthropic** 的形状读 `body.system` / `body.messages` / `body.tools`，
 * 而 Responses 请求的输入在 `body.instructions` 与 `body.input[]`。三个字段全不存在
 * → 只累加 `Math.max(1, total)` 的 **1**。
 *
 * 实测（`.tmp-audit3/t2-responses-est-and-body.mjs`）：同一段 20000 字符正文，
 * Anthropic 路径估出 5004，Responses 路径估出 **1**。这个数直接喂给 Codex 算
 * 上下文占用与自动压缩阈值 —— 报 1 等于告诉它"这一轮什么都没吃"，于是
 * **永不触发自动压缩**，最后撞上游 400 `prompt is too long`（用户看到的是
 * 聊着聊着突然全红，且找不到原因）。
 *
 * 只估"会被上游计入 prompt 的文本"：instructions、input 里的消息文本 /
 * 工具调用参数 / 工具输出、以及工具定义。图片按常数（与 Anthropic 侧同一口径）。
 *
 * @param {any} body `/v1/responses` 的请求体
 * @returns {number} 至少 1
 */
function estimateResponsesTokens(body) {
  let total = estimateTokens(body?.instructions);

  const items = Array.isArray(body?.input) ? body.input : [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    total += 4; // 每条的封装开销（与 Anthropic 侧同口径）
    /*
     * `input` 既可能是 Responses 的条目数组，也可能被客户端直接塞成
     * Anthropic/OpenAI 风格的消息（`{role, content}`）—— 两种都收：
     * `content` 走结构化估算（能认出图片与嵌套块），`output`/`arguments`
     * 是工具结果与工具调用参数。
     */
    total += estimateStructuredTokens(item.content);
    total += estimateStructuredTokens(item.output);
    total += estimateStructuredTokens(item.arguments);
    // function_call_output 的 output 可能是字符串，estimateStructuredTokens 已覆盖；
    // 这里再兜住 `text` 字段（部分网关的形状）
    if (typeof item.text === 'string') total += estimateTokens(item.text);
  }

  const tools = Array.isArray(body?.tools) ? body.tools : [];
  for (const t of tools) {
    total += estimateTokens(t?.name) + estimateTokens(t?.description);
    total += estimateStructuredTokens(t?.parameters || t?.input_schema || {});
  }
  return Math.max(1, total);
}

/** Anthropic 的 `system` 可以是字符串，也可以是 `[{type:'text',text}]`。 */
function anthropicSystemText(system) {
  if (typeof system === 'string') return system;
  if (Array.isArray(system)) {
    return system
      .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text)
      .join('\n');
  }
  return '';
}

/**
 * Anthropic 的 `tool_result.content` 同样有字符串 / 块数组两种形态。
 *
 * ⚠️ 与 Responses 侧同源的坑（那边已修，见 `responsesOutputContent`）：
 * 这里原来**只挑 `type:"text"` 的块**，于是 `tool_result` 里的图片被**静默丢掉**。
 * Anthropic 协议允许 `tool_result.content` 里放 image 块（Claude Code 的截图工具
 * 就是这么回的），丢了不报错、只是模型"看不见图"，排查起来毫无线索。
 *
 * 这里改成返回**内容块数组**（保留 `image_url` 块），与 Responses 侧同款；
 * 只有纯文本时才降成字符串。
 */
function anthropicToolResultContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text' && typeof b.text === 'string') {
        parts.push({ type: 'text', text: b.text });
        continue;
      }
      if (b.type === 'image') {
        const img = anthropicImageToOpenAI(b);
        if (img) parts.push(img);
      }
    }
    if (!parts.length) return '';
    if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
    return parts;
  }
  if (content == null) return '';
  return JSON.stringify(content);
}

/**
 * Anthropic 的 `tool_result.is_error` 必须透传。
 *
 * Claude Code 的工具失败（文件不存在、命令报错、编辑没命中）会带着
 * `is_error:true` 回传；上游这条协议没有错误位，于是把内容原样当**成功结果**
 * 喂给模型 —— 模型于是以为文件已经改好、路径已经建好，继续基于错误结果推理
 * （用户看到的是「Claude Code 自信地说改完了，其实没改」）。这里在内容前加
 * 明确错误标记，让模型知道上一次调用失败了。
 */
function markToolError(content, isError) {
  if (!isError) return content;
  const note = '[tool_error] 上一次工具调用失败了（客户端标记为错误），请据此判断，不要当成成功：';
  if (typeof content === 'string') return `${note}\n${content}`;
  if (Array.isArray(content)) return [{ type: 'text', text: note }, ...content];
  return note;
}

/**
 * 服务端工具块（web_search / code_execution / server_tool_use 等）→ 带标签的文本。
 *
 * 上游没有这些能力，但**不能静默丢**：丢掉等于模型凭空失忆（"我刚才搜过"没了）。
 * 降级成文本，至少让模型知道发生过什么。
 */
function anthropicServerToolText(block) {
  const type = String(block?.type || 'server_tool');
  let payload = '';
  try {
    payload = JSON.stringify(block?.content ?? block?.result ?? block?.input ?? '');
  } catch {
    payload = '';
  }
  return `[${type}] ${String(payload || '').slice(0, 2000)}`;
}

/** 不认识的内容块 → 带标签的文本（同样不静默丢）。 */
function anthropicUnsupportedBlockText(block) {
  const type = String(block?.type || 'unknown');
  let payload = '';
  try {
    payload = JSON.stringify(block ?? '');
  } catch {
    payload = '';
  }
  return `[anthropic block:${type}] ${String(payload).slice(0, 500)}`;
}

/** Anthropic 的 image block → OpenAI 的 image_url（base64 走 data URI）。 */
function anthropicImageToOpenAI(block) {
  const src = block && block.source;
  if (!src) return null;
  if (src.type === 'base64' && src.data) {
    return { type: 'image_url', image_url: { url: `data:${src.media_type || 'image/png'};base64,${src.data}` } };
  }
  if (src.type === 'url' && src.url) {
    return { type: 'image_url', image_url: { url: src.url } };
  }
  return null;
}

/**
 * Anthropic messages → OpenAI messages。
 *
 * 三处结构性差异必须处理，否则上游一定拒：
 * 1. Anthropic 的 system 是**顶层字段**，OpenAI 是**首条消息**；而且上游要求
 *    首条必须是 system，所以即使 system 为空也要补一条占位。
 * 2. Anthropic 把工具调用和结果**混在 content 块数组**里（`tool_use` /
 *    `tool_result`），OpenAI 拆成 assistant.tool_calls + 独立的 `role:"tool"` 消息。
 * 3. 顺序不能乱：带 tool_calls 的 assistant 消息必须排在对应 `role:"tool"`
 *    消息之前，否则上游会以「tool 消息没有前置调用」拒绝。
 */
function anthropicToOpenAIMessages(body, bridgedToolNames = null) {
  const out = [];
  const sys = anthropicSystemText(body.system);
  out.push({ role: 'system', content: sys || 'You are a helpful assistant.' });

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';

    // 纯字符串是最常见的形态，直接透传
    if (typeof msg.content === 'string') {
      out.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    const parts = [];       // OpenAI content 数组（text / image_url）
    const toolCalls = [];   // assistant 的 tool_calls
    const toolResults = []; // user 的 tool_result → 独立的 role:"tool" 消息

    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push({ type: 'text', text: block.text });
      } else if (block.type === 'image') {
        const img = anthropicImageToOpenAI(block);
        if (img) parts.push(img);
      } else if (block.type === 'tool_use') {
        toolCalls.push({
          id: block.id || `call_${trace().slice(0, 20)}`,
          type: 'function',
          function: { name: aliasBridgedToolName(block.name || '', bridgedToolNames), arguments: JSON.stringify(block.input ?? {}) },
        });
      } else if (block.type === 'tool_result' || block.type === 'mcp_tool_result') {
        /*
         * 真实 MCP 结果块的块名是 `mcp_tool_result`（与 `mcp_tool_use` 配对），
         * 形状与 `tool_result` 相同。原先只认 `tool_result`，于是它落进
         * `anthropicUnsupportedBlockText`：被截断成 500 字、丢了 `is_error`，
         * 工具的完整输出（大文件、构建日志）模型根本看不到。
         */
        toolResults.push({
          role: 'tool',
          tool_call_id: block.tool_use_id || '',
          /*
           * ⚠️ 用 `anthropicToolResultContent`（保留 image 块），不是 `…Text`。
           * Claude Code 的截图工具把图放在 `tool_result.content` 里；
           * 只取 text 块会让图片**静默消失**（不报错、模型只是"看不见"）。
           *
           * `is_error` 也要带过去：工具失败被当成成功结果，模型会以为已经改好了。
           */
          content: markToolError(anthropicToolResultContent(block.content), block.is_error === true),
        });
      } else if (block.type === 'mcp_tool_use') {
        /*
         * MCP 工具调用（Claude Code 的 MCP server）：形状与 tool_use 同构，
         * 当成一次函数调用交给上游 —— 丢掉等于模型凭空失忆这次调用。
         * 对应的结果仍走上面 tool_result 那条（tool_use_id 对得上）。
         */
        toolCalls.push({
          id: block.id || `call_${trace().slice(0, 20)}`,
          type: 'function',
          function: { name: aliasBridgedToolName(block.name || '', bridgedToolNames), arguments: JSON.stringify(block.input ?? {}) },
        });
      } else if (block.type === 'server_tool_use' || block.type === 'web_search_tool_result'
        || block.type === 'code_execution_tool_result') {
        parts.push({ type: 'text', text: anthropicServerToolText(block) });
      } else if (block.type === 'thinking' || block.type === 'redacted_thinking') {
        parts.push({ type: 'text', text: '[thinking] （客户端回传的思考块，桥不解析其内容）' });
      } else {
        parts.push({ type: 'text', text: anthropicUnsupportedBlockText(block) });
      }
    }

    if (role === 'assistant') {
      const m = { role: 'assistant' };
      const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('');
      // 有 tool_calls 时 content 允许为 null（OpenAI 语义就是如此）
      m.content = text || (toolCalls.length ? null : '');
      if (toolCalls.length) m.tool_calls = toolCalls;
      out.push(m);
    } else {
      // tool_result 逻辑上先于本轮的新内容
      for (const tr of toolResults) out.push(tr);
      if (parts.length) {
        out.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
      } else if (!toolResults.length) {
        out.push({ role: 'user', content: '' });
      }
    }
  }
  return out;
}

/**
 * Anthropic tools → OpenAI tools。`input_schema` 与 `parameters` 是同一份
 * JSON Schema，只是字段名不同。
 */
function anthropicToolsToOpenAIMessages(tools) {
  if (!Array.isArray(tools)) return null;
  const out = tools
    .filter((t) => t && typeof t.name === 'string' && t.name)
    .map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
  return out.length ? out : null;
}

/**
 * Anthropic: {type:'auto'} | {type:'any'} | {type:'tool',name} | {type:'none'}
 * OpenAI:    'auto' | 'required' | {type:'function',...} | 'none'
 *
 * 这里**直接产出字符串**：上游只收字符串，虽然 normalizePayload 会兜底把对象
 * 转掉，但没必要多绕一圈。
 */
function anthropicToolChoiceToOpenAI(tc, bridgedToolNames = null) {
  if (!tc || typeof tc !== 'object') return null;
  /*
   * Anthropic 的 `{type:'tool', name}` = **只准调这一个**；OpenAI 侧对应的是
   * `{type:'function', function:{name}}`。
   *
   * 旧实现把两者都压成字符串 `'required'`，于是"只许调 A"退化成"随便调哪个"——
   * 工具多的会话里模型会去调别的工具，客户端的约束形同虚设，而且**毫无报错**
   * （上游合法、客户端也合法，只是行为不是用户要的）。
   *
   * 名字必须用**别名**（与 tools[] 里的一致），否则上游会说 tools 里没有这个名字。
   */
  if (tc.type === 'tool') {
    const name = typeof tc.name === 'string' ? tc.name : '';
    if (!name) return 'required';
    return {
      type: 'function',
      function: { name: aliasBridgedToolName(name, bridgedToolNames) },
    };
  }
  if (tc.type === 'any') return 'required';
  if (tc.type === 'auto' || tc.type === 'none') return tc.type;
  /*
   * 认不出来的类型丢掉（返回 null），由调用方不写 tool_choice —— 让模型自己
   * 决定，比整条请求 400 好。这条边界与 `normalizePayload` 里那段同款。
   */
  return null;
}

/** 聚合后的 OpenAI 响应 → Anthropic message 对象（非流式）。 */
function openAIToAnthropicMessage(agg, model, estInputTokens = 0, bridgedToolNames = null) {
  const choice = (agg.choices || [])[0] || {};
  const msg = choice.message || {};
  const content = [];

  if (typeof msg.content === 'string' && msg.content) {
    content.push({ type: 'text', text: msg.content });
  }
  for (const tc of msg.tool_calls || []) {
    if (!tc) continue;
    content.push({
      type: 'tool_use',
      id: tc.id || `toolu_${trace().slice(0, 24)}`,
      name: restoreBridgedToolName(bridgedToolNames, tc.function?.name || ''),
      input: safeJsonParse(tc.function?.arguments),
    });
  }
  /*
   * 上游**没给 usage** 时不能报 0：Claude Code 会用这两个数字算上下文占用与
   * 自动压缩阈值，0 会让它以为这一轮什么都没吃（实际可能几万 token）。
   * 用本地估算兜底 —— 与 count_tokens 同一套口径，量级正确即可。
   */
  const estOutput = estimateStructuredTokens(msg.content || '')
    + (msg.tool_calls || []).reduce((sum, tc) => sum + estimateStructuredTokens(tc?.function?.arguments || ''), 0);

  return {
    id: `msg_${String(agg.id || trace()).replace(/[^A-Za-z0-9]/g, '').slice(0, 40)}`,
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: anthropicStopReason(choice.finish_reason, content.some((b) => b.type === 'tool_use')),
    stop_sequence: null,
    usage: {
      input_tokens: Number(agg.usage?.prompt_tokens) || estInputTokens || 0,
      output_tokens: Number(agg.usage?.completion_tokens) || estOutput,
      // 上游没有 prompt caching 语义，但 Claude Code 会读这两个字段算上下文占用；
      // 给 0 比**缺字段**更兼容（缺字段时部分客户端会当成 undefined 而报错）。
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  };
}

/**
 * 把上游的 OpenAI SSE 流翻译成 Anthropic 的 SSE 事件流，直接写进 `res`。
 *
 * Anthropic 的流比 OpenAI 严格得多：它用 `event:` 行标注事件类型，而且
 * **每个内容块必须有 start / delta… / stop 三件套配对**，块索引单调递增且
 * 不复用。少任何一对，Claude Code 会判定流损坏并中断会话。
 *
 * 文本块与工具块共用一个索引空间：文本先来就占 0、工具接着占 1，反之亦然。
 *
 * 返回 `{ finishReason, usage, streamError }` 供调用方记账。
 */
async function relayAnthropicStream(up, res, model, estInputTokens, bridgedToolNames = null) {
  /*
   * 背压状态：`res.write()` 返回 false 表示已超过高水位线。
   *
   * 这里只**记录**、不 await —— `write` 被散落在十几处事件写入里调用，改成 async
   * 会污染每一处调用点。统一在下面读循环的顶部等排空就够了（见 waitDrain）：
   * 那里才是「从上游拉下一块」的节流点。
   */
  let backpressured = false;
  const write = (type, obj) => {
    backpressured = !res.write(`event: ${type}\ndata: ${JSON.stringify(obj)}\n\n`);
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...SECURITY_HEADERS,
  });

  write('message_start', {
    type: 'message_start',
    message: {
      id: `msg_${trace().slice(0, 32)}`,
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      // input_tokens 在流开始时上游还没给，先用字符数粗估；真实值在
      // message_delta 里补正。给 0 会让 Claude Code 的上下文占用显示失真。
      usage: { input_tokens: estInputTokens, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
    },
  });

  let blockIndex = -1;
  /**
   * 正文块。**同一时刻至多一个**：文本流是连续的，遇到工具块就收尾。
   *
   * `toolSlots` 里的工具块则**允许同时打开多个** —— 这正是 Anthropic 自己
   * 流式下发并行工具调用的形状（客户端不受"只有一个块是打开的"这个假设约束，
   * 它按 index 组装）。原先用一个 `openKind` 表示"当前打开的块"，
   * 于是任何新块到来都得先把上一个关掉，见下面 `toolSlots` 处的事故说明。
   */
  let textBlock = null; // { index, open }
  const toolSlots = new Map(); // 上游 tool_calls 的 index -> { blockIndex, id, name, started, closed }

  /** 补发工具块的 content_block_start（幂等）。 */
  const flushTool = (slot) => {
    if (!slot || slot.started) return;
    slot.started = true;
    write('content_block_start', {
      type: 'content_block_start',
      index: slot.blockIndex,
      content_block: { type: 'tool_use', id: slot.id, name: restoreBridgedToolName(bridgedToolNames, slot.name), input: {} },
    });
  };

  /** 收尾正文块（工具块不受影响 —— 它们可以同时开着）。 */
  const closeText = () => {
    if (!textBlock || !textBlock.open) return;
    textBlock.open = false;
    write('content_block_stop', { type: 'content_block_stop', index: textBlock.index });
  };

  /**
   * 收尾**全部**仍打开的块，按 index 升序发出 `content_block_stop`。
   *
   * 为什么必须按 index 升序、且不能提前关：见下面新工具块分支的长注释。
   *
   * 未发过 start 的块要先补 start：否则 stop 会落在一个从未 start 过的 index 上
   * （Anthropic 判协议错）。补发必须是**对每个未 start 的块**，不能只补"最后
   * 一个"—— 用一个 `pendingTool` 变量记"待发块"曾在这里出过事故：
   * **两个工具都只有 name、没有 arguments** 时（模型决定不传参数），
   * 第二个块创建时把 pendingTool 覆盖掉，于是第一个块永远没 start，
   * 收尾却仍给它补了一个 stop —— 实测 starts=[1] / stops=[0,1]，
   * 客户端那边第一个工具调用**根本不存在**（被静默吞掉）。
   * 现在直接遍历 toolSlots 逐个补，不存在"被覆盖"的状态。
   */
  const closeAll = () => {
    for (const slot of toolSlots.values()) {
      if (!slot.started) flushTool(slot);
    }
    const closes = [];
    if (textBlock && textBlock.open) closes.push({ index: textBlock.index, kind: 'text' });
    for (const slot of toolSlots.values()) {
      if (!slot.closed) closes.push({ index: slot.blockIndex, kind: 'tool', slot });
    }
    closes.sort((a, b) => a.index - b.index);
    for (const entry of closes) {
      if (entry.kind === 'text') textBlock.open = false;
      else entry.slot.closed = true;
      write('content_block_stop', { type: 'content_block_stop', index: entry.index });
    }
  };

  let finishReason = null;
  let usage = null;
  let streamError = null;
  /** 上游没回 usage 时的本地估算：累计正文与工具参数。 */
  let outText = '';
  let outArgs = '';
  /** 是否见过 `[DONE]`：与 finish_reason 一起作为"这一轮真的跑完了"的信号。 */
  let sawDone = false;
  const reader = up.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      // 背压：上一轮写满了就先等客户端排空，再向上游拉下一块
      if (backpressured) { await waitDrain(res); backpressured = false; }
      const { done, value } = await reader.read();
      if (!done) {
        buffer += decoder.decode(value, { stream: true });
      } else {
        // 冲掉解码器里可能残留的多字节字符
        buffer += decoder.decode();
        if (!buffer.trim()) break;
        /*
         * 上游/代理可能在最后一帧（finish_reason / usage / [DONE]）之后
         * **不发换行**就正常 close。原实现把这份 `buffer` 留着不解析，
         * 于是要么丢 usage，要么把已经完成的回答判成"流中断"。
         * 补一个换行，让它走下面同一套解析。
         */
        buffer += '\n';
      }
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        if (raw === '[DONE]') { sawDone = true; continue; }
        let j; try { j = JSON.parse(raw); } catch { continue; }
        if (j.usage) usage = j.usage;
        const choice = (j.choices || [])[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const d = choice.delta || {};

        if (typeof d.content === 'string' && d.content) {
          if (!textBlock || !textBlock.open) {
            closeText(); // 理论上已关；留一道幂等保险
            blockIndex++;
            textBlock = { index: blockIndex, open: true };
            write('content_block_start', {
              type: 'content_block_start',
              index: blockIndex,
              content_block: { type: 'text', text: '' },
            });
          }
          outText += d.content;
          write('content_block_delta', {
            type: 'content_block_delta',
            index: textBlock.index,
            delta: { type: 'text_delta', text: d.content },
          });
        }

        for (const tc of d.tool_calls || []) {
          if (!tc) continue;
          /*
           * 上游偶尔省略 index：带**新 id** 的视为新调用（与 mergeToolCallDelta 一致），
           * 无 id 的续写最近一个槽。旧实现省略 index 时一律落 0 号槽 —— 两个并行
           * 工具调用的 name/arguments 被拼在一起（`get_weatherget_time`），损坏且丢调用。
           */
          let upIdx = typeof tc.index === 'number' ? tc.index : null;
          if (upIdx === null) {
            const maxKey = toolSlots.size ? Math.max(...toolSlots.keys()) : -1;
            if (tc.id) {
              upIdx = null;
              for (const [idx, s] of toolSlots) {
                if (s && s.id === tc.id) { upIdx = idx; break; }
              }
              if (upIdx === null) upIdx = maxKey + 1;
            } else {
              upIdx = maxKey >= 0 ? maxKey : 0;
            }
          }
          let slot = toolSlots.get(upIdx);
          if (!slot) {
            /*
             * 新工具块：**不能**在这里把上一个工具块关掉。
             *
             * 原先这里调 `closeOpen()`（把唯一"打开的块"收尾）再 `blockIndex++`。
             * 而 OpenAI 的并行工具调用**允许多个调用交错下发** —— 典型形状是
             * "先把所有 name/id 发完，再逐个发 arguments"。此时第二个工具的
             * name 一到，第一个工具块就被提前 stop，紧接着它的 arguments 分片
             * 变成"stop 之后的 delta"：
             *
             *   content_block_start idx=0 {name:"Read"}
             *   content_block_stop  idx=0            ← 提前关闭
             *   content_block_delta idx=0 {partial_json:'{"file_path":"/a.ts"}'}  ← 落在 stop 之后
             *   content_block_start idx=1 {name:"Grep"}
             *
             * 按 Anthropic 协议，块关闭后的 delta 会被客户端丢弃，于是第一个
             * 工具调用的 input 变成空对象；更糟的是参数可能被算到"当前打开的块"
             * 头上。并行工具调用在 Claude Code 里是常态，代价很大。
             *
             * 实测（合成交错 SSE 驱动本函数）：修复前 `index 0 在
             * content_block_stop 之后又收到了 delta`；修复后无违规。
             *
             * 所以工具块改为**各自独立**打开，只在真正的收尾点（读完 / 出错）
             * 统一按 index 升序关闭。正文块仍然独占（文本是连续的，遇到工具
             * 就该收尾），见上面的 closeText()。
             */
            closeText();
            blockIndex++;
            slot = {
              blockIndex,
              id: tc.id || `toolu_${trace().slice(0, 24)}`,
              name: '',
              started: false,
              closed: false,
            };
            toolSlots.set(upIdx, slot);
            /*
             * 先不发 `content_block_start`，等名字收齐再发：`function.name`
             * **可能分片到达**，而 start 一旦发出，里面的 name 就定死了 ——
             * 先发会把半截名字（如 `get_`）交给客户端，工具调用必然失败。
             * OpenAI 的流式协议里名字总在 arguments 之前到齐，所以"等第一个
             * arguments 分片来了再发"是安全的（见下面 flushTool 的调用点）；
             * 完全没有 arguments 的调用由 `closeAll()` 遍历补发。
             */
          }
          if (slot.closed) continue; // 已收尾的块不再接受 delta（幂等）
          /*
           * 名字**累加**，不是「只在为空时取一次」。
           *
           * 原先的守卫是 `else if (tc.function?.name && !slot.name)`，而 slot 建立时
           * 已经把首片写进了 `name` —— 于是 `!slot.name` 恒为 false，除首片外的
           * 分片全被丢掉。`+=` 本身就说明这里预期分片到达，两者自相矛盾。
           * 现在初值是空串、每片都追加，收齐后再由 flushTool 一次性发出。
           */
          if (tc.function?.name) slot.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
            flushTool(slot); // 参数开始来了 → 名字必然已收齐，这时才发 start
            outArgs += tc.function.arguments;
            write('content_block_delta', {
              type: 'content_block_delta',
              index: slot.blockIndex,
              delta: { type: 'input_json_delta', partial_json: tc.function.arguments },
            });
          }
        }
      }
    }
  } catch (e) {
    streamError = e;
    log('anthropic stream interrupted', e.message);
  }

  closeAll();

  /*
   * usage 缺失/不完整时的兜底：Codex/Claude Code 用 input/output_tokens 算
   * 上下文占用与自动压缩阈值，报 0 会让它们以为这一轮什么都没吃。
   * message_start 已给 input 估算；这里补齐 output（正文 + 工具参数）。
   */
  const estOutput = estimateStructuredTokens(outText) + estimateStructuredTokens(outArgs);
  const inputTokens = Number(usage?.prompt_tokens) || estInputTokens || 0;
  const outputTokens = Number(usage?.completion_tokens) || estOutput;
  usage = {
    ...(usage || {}),
    prompt_tokens: inputTokens,
    completion_tokens: outputTokens,
    total_tokens: Number(usage?.total_tokens) || inputTokens + outputTokens,
  };

  /*
   * 干净半关（上游正常收尾、但既没有 finish_reason 也没有 [DONE]）与"连接被掐"
   * 是同一个结果：回答截断在半句话上。之前只认 `catch` 里的异常，于是干净半关
   * 会一路走到 `end_turn + message_stop` —— Claude Code 认为回合正常结束。
   */
  // 与 chat / 非流式路径一致：已经吐出完整 tool_calls 后正常 EOF（无 finish_reason/[DONE]）算完成
  if (!streamError && !sawDone && !finishReason && toolSlots.size === 0 && !res.writableEnded) {
    streamError = new Error('upstream stream ended before completion (no finish_reason / [DONE])');
    log('anthropic stream ended without a completion signal, reporting as failure');
  }

  /*
   * ⚠️ **上游在流中途断掉时，绝不能以「干净的 end_turn + message_stop」收尾。**
   *
   * `streamError` 非空表示上游连接在流中间断了（被掐 / 网络故障 / 上游超时），
   * 此时回答**已经截断在半句话上**。原来这里无条件写 `message_delta`
   * （stop_reason 落到 `end_turn`）+ `message_stop` → Claude Code 认为
   * "回合正常结束" → 用户看到的就是**说话说一半突然停下**，而且不报错、
   * 不重试（它以为成功了）。`streamError` 当时只被用来记一笔账，从未影响
   * 发给客户端的事件流。
   *
   * 这与 Responses 那条路径是**同一个坑**（见 `response.failed` 处的长注释），
   * 那边已经修好，Anthropic 这条漏了 —— 同一个坑出现在两条路径上时，
   * 改完一处要顺手搜另一处（项目里已记过这条教训）。
   *
   * Anthropic 流式协议里表达"这一轮没跑完"的方式是 `event: error`：客户端
   * 认它、会转成可读错误并按错误类型决定是否重试。所以这里改发 error 并
   * **不发 `message_stop`** —— 一个失败的消息不该有"消息结束"信号。
   * 用法与形状对齐官方流式错误事件：
   *   event: error
   *   data: {"type":"error","error":{"type":"api_error","message":"..."}}
   */
  if (streamError && !res.writableEnded) {
    write('error', {
      type: 'error',
      error: {
        type: 'api_error',
        message: `workbuddy-bridge: upstream stream interrupted before completion: ${streamError.message}`,
      },
    });
    res.end();
    return { finishReason, usage, streamError };
  }

  write('message_delta', {
    type: 'message_delta',
    delta: { stop_reason: anthropicStopReason(finishReason, toolSlots.size > 0), stop_sequence: null },
    usage: {
      input_tokens: Number(usage?.prompt_tokens) || estInputTokens,
      output_tokens: Number(usage?.completion_tokens) || 0,
      cache_creation_input_tokens: 0,
      cache_read_input_tokens: 0,
    },
  });
  write('message_stop', { type: 'message_stop' });
  res.end();
  return { finishReason, usage, streamError };
}

// ── OpenAI Responses API 兼容层（POST /v1/responses，Codex 走这条）─────────
/**
 * 为什么需要这一层
 * ----------------
 * Codex 说的是 OpenAI 的 **Responses 协议**（`/v1/responses`），不是
 * chat/completions。而且上游已经把 `wire_api = "chat"` **彻底移除**了 ——
 * 配置里写 `chat` 会直接报「`chat` is no longer supported」
 * （见 codex-rs/model-provider-info 的 CHAT_WIRE_API_REMOVED_ERROR，0.162.0
 * 稳定版里已经是这样）。所以「把 Base URL 指过去就行」这条路对 Codex 关死了，
 * 必须由桥来转换协议。
 *
 * 职责与 Anthropic 那层完全对称：把 Responses 请求翻译成上游认的
 * chat/completions，再把上游的流翻译回 Responses 的事件流。
 * CC Switch 走的也是这个思路（Codex Responses → 本地路由 → 第三方
 * Chat Completions → 转换回 Responses 响应）。
 *
 * ## 这些约束是**从 Codex 自己的解析器读出来的**，不是猜的
 *
 * 事件名与字段对照 `codex-rs/codex-api/src/sse/responses.rs` 的
 * `process_responses_event` 逐条核过：
 *
 * 1. **Codex 只在 `response.output_item.done` 里取内容**（文本与工具调用都是）。
 *    `response.function_call_arguments.done` 它直接忽略 —— 所以每个 item 的
 *    `done` 必须带**完整**数据，光发 delta 是不够的。
 * 2. `response.output_text.delta` 与工具参数 delta 到达时，Codex 要求
 *    `active_item` 已存在（否则 `error_or_panic`）—— 所以
 *    `response.output_item.added` 必须**先于**第一个 delta 发出。
 * 3. `response.completed.response.usage` 只要出现，`input_tokens` /
 *    `output_tokens` / `total_tokens` 就都是**必填**（`ResponseCompletedUsage`
 *    里这三个没有 Option）。漏一个会让 Codex 判「流损坏」并中断整轮。
 * 4. 未知事件与任何 `*.delta` 都是安全忽略的，所以多发的噪音事件不会炸。
 * 5. **freeform（`type:"custom"`）工具另有项类型**：请求侧声明成 custom 的工具
 *    （Codex 的 `apply_patch`），回包必须用 `custom_tool_call`（正文在 `input`），
 *    配 `response.custom_tool_call_input.delta/.done` 事件；发成 `function_call`
 *    会被 Codex 的工具路由器判 `tool … invoked with incompatible payload`。
 *    这两条是 2026-10-13 用**真实 codex.exe**（0.162.0-alpha.17.2，临时 CODEX_HOME +
 *    桩上游）对照实验确认的：桩按上面形状发，Codex 照常执行补丁并把
 *    `custom_tool_call` / `custom_tool_call_output` 回传进下一轮 `input`。
 * 6. `apply_patch` 是否声明**由客户端的模型目录决定**（`apply_patch_tool_type`，
 *    本机 Codex 只认 `"freeform"`，写别的报 `unknown variant`；不写=完全不提供）。
 * 7. **MCP / 分组工具是「延迟下发」的**（2026-10-13 实测，`codex-cli 0.162`，
 *    证据 `.workbuddy/artifacts/capture-codex-mcp-tools.md` + 真实 rollout）：
 *    它们**不在** `tools[]` 里，模型得先调 `type:"tool_search"` 的检索工具；
 *    命中结果以 `tool_search_output` 出现在**下一轮请求的 `input[]`** 里，形如
 *      `{type:"namespace", name:"mcp__node_repl", tools:[{type:"function", name:"js", …}]}`
 *    （注意：分组靠 `type:"namespace"` 的**嵌套对象**，不是 function 上的字符串字段）。
 *    桥三处都要做：① `tool_search` 翻成同名普通函数；② namespace 内层拍平成
 *    `mcp__<server>__<tool>` 声明给上游；③ 把 `tool_search_output` 里的工具**补进
 *    上游 `tools[]`**。回包侧：`tool_search` 必须回 `tool_search_call`
 *    （`execution:"client"`，`arguments` 是**对象**），分组工具必须回
 *    **短名 + 独立的 `namespace` 字段**（`FunctionCallResponseItem` 的可空字段；
 *    本机 08-09 那次跑通的会话里 135/135 条 MCP 调用都是这个形状）。
 *    少了任何一处，Codex 自带的 computer-use（唯一入口 `mcp__node_repl.js`）走桥
 *    就用不了 —— 而且**全程不报错**，只表现为"模型说要用但用不上"。
 * 8. `web_search` 等上游没有对应能力的内置工具**仍然丢掉**；丢的时候可以在请求日志
 *    的 `names=[…]` 里看出来（那里列出发往上游的**全部工具名**）。
 */

/**
 * 模型名解析。Codex 发的是它 config.toml 里的 `model`（默认 `gpt-5.1-codex`
 * 这类名字），上游没有这些 id。
 *
 * 顺序：① 精确命中上游目录就原样用（允许用户在 config.toml 里直接写真实模型）；
 * ② 带 mini/nano/flash/haiku 这类「小快」字样的走 fast 模型；
 * ③ 其余走默认。
 *
 * 默认取 `glm-5.3` 而不是桥的通用默认 `deepseek-v4.1-flash`：Codex 是 Agent，
 * 整轮依赖工具调用，`glm-5.3` 是实测 tool_calls 最稳的一个（与 Anthropic 层同理）。
 * **刻意不匹配 "codex" 这个词** —— `gpt-5.1-codex` 是它的主力模型，不是小快模型，
 * 拿它去当 fast 会把主任务降级。
 */
const RESPONSES_MODEL = process.env.WORKBUDDY_RESPONSES_MODEL || 'glm-5.3';
const RESPONSES_FAST_MODEL = process.env.WORKBUDDY_RESPONSES_FAST_MODEL || 'glm-5.3-flash';

/*
 * 模型名解析与 Anthropic 层共用 `resolveRequestedModel()`（见那里的判定顺序）：
 * 剥后缀 → 目录精确命中 → 客户端原生别名 → 未知 id 明确报错。
 */

/** Responses 的 id 形如 `resp_…` / `msg_…` / `fc_…`；统一在这里生成。 */
const responsesId = (prefix) => `${prefix}_${trace().slice(0, 32)}`;

/**
 * Responses 的 `content` 归一成 chat/completions 的 content。
 *
 * 允许三种形态（真实客户端三种都会发）：
 *   - 纯字符串
 *   - `[{type:'input_text'|'output_text'|'text', text}]`
 *   - 带图片：`{type:'input_image', image_url}`（Responses 里 image_url 是**字符串**，
 *     与 chat 的 `{image_url:{url}}` 不同，要转一层）
 * `file_id` 形态的图片上游不支持，**显式丢弃并在日志里说一声**，不静默丢。
 */
function responsesPartsToOpenAI(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const p of content) {
    if (!p || typeof p !== 'object') continue;
    if (typeof p.text === 'string') {
      parts.push({ type: 'text', text: p.text });
      continue;
    }
    if (p.type === 'input_image' || p.type === 'image_url') {
      const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
      if (typeof url === 'string' && url) {
        parts.push({ type: 'image_url', image_url: { url } });
      } else if (p.file_id) {
        // 上游没有文件 API，引用式图片接不了 —— 说清楚，别让模型凭空猜
        parts.push({ type: 'text', text: '[image omitted: file_id references are not supported by this bridge]' });
      }
      continue;
    }
  }
  if (!parts.length) return '';
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
  return parts;
}

/**
 * `function_call_output.output` 在线上是字符串**或**内容块数组。
 *
 * ⚠️ **图片块必须走视觉通道，绝不能 `JSON.stringify` 成文本。**
 *
 * 2026-10-13 实测（`.tmp-tool-image-degrade.mjs`，真实网关）：同一张 26 万字符的
 * 截图，两种发法的上游 `prompt_tokens`：
 *
 *   | 发法 | prompt_tokens | 单图成本 |
 *   |---|---|---|
 *   | 作为 `image_url` 内容块（视觉通道） | 1,005 | **987** |
 *   | `JSON.stringify` 成纯文本（原行为） | 184,736 | **184,718** |
 *
 * **差 187 倍。** 后果不是"慢"，而是**整轮崩掉**：Codex 自己按 ~1K 记帐，认为
 * 上下文才用 20 万 / 95 万，于是**永不触发自动压缩**；上游实际已收到 125 万
 * tokens → 400 `prompt is too long: 1252936 tokens > 1048576 maximum`。
 * 用户看到的是"干到一半整个回合突然断掉"（真实 rollout + bridge.log 双证）。
 *
 * 该会话 4 张图的复刻实验（`.tmp-reproduce-crash.mjs`）：
 * 降级 = 476,483 tokens；视觉通道 = 7,668 tokens（降 62 倍）。
 *
 * 所以这里返回**内容块数组** —— chat 协议里 `role:"tool"` 的 content 允许是数组，
 * 实测上游 200 且按视觉通道计费。只有"纯文本"时才降成字符串（省一层包装）。
 *
 * `file_id` 引用式图片上游没有文件 API，换成一句明确说明（不静默丢）；
 * 认不出的块保留 `JSON.stringify` 兜底 —— 丢内容比多花 token 更糟，
 * 只是不再有"图片被当文本"这种量级的代价。
 */
function responsesOutputContent(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) {
    const parts = [];
    for (const p of output) {
      if (typeof p === 'string') { parts.push({ type: 'text', text: p }); continue; }
      if (!p || typeof p !== 'object') { parts.push({ type: 'text', text: String(p) }); continue; }
      if (typeof p.text === 'string') { parts.push({ type: 'text', text: p.text }); continue; }
      if (p.type === 'input_image' || p.type === 'image_url') {
        const url = typeof p.image_url === 'string' ? p.image_url : p.image_url?.url;
        if (typeof url === 'string' && url) {
          parts.push({ type: 'image_url', image_url: { url } });
        } else if (p.file_id) {
          parts.push({ type: 'text', text: '[image omitted: file_id references are not supported by this bridge]' });
        }
        continue;
      }
      parts.push({ type: 'text', text: JSON.stringify(p) });
    }
    if (!parts.length) return '';
    if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
    return parts;
  }
  if (output == null) return '';
  return JSON.stringify(output);
}

/**
 * 只要文本的地方用它（`custom_tool_call.input` 之类**必须**是字符串的字段）。
 *
 * 图片在这里**降级成一句占位**而不是 `JSON.stringify` 整段 base64 —— 那些调用点
 * 没有视觉通道可走，把 26 万字符塞进字符串参数只会重演"图当文本"的灾难。
 */
function responsesOutputText(output) {
  const c = responsesOutputContent(output);
  if (typeof c === 'string') return c;
  return c.map((p) => (p.type === 'text' ? p.text : '[image omitted in this field]')).join('\n');
}

/**
 * Responses 的 `input` → OpenAI messages。
 *
 * 与 Anthropic 那层同源的几处结构性差异：
 * 1. 系统提示在这里可能出现在**两个地方**：顶层的 `instructions`，或 `input`
 *    第一条 `role:"system"|"developer"` 的 message（**Codex 用的是后者** ——
 *    它的请求结构里根本没有 `instructions` 字段）。两处都收，合并成一条 system。
 * 2. 工具调用与结果在 Responses 里是**平铺的独立 item**
 *    （`function_call` / `function_call_output`，以及 freeform 工具的
 *    `custom_tool_call` / `custom_tool_call_output`），而 chat 要求前者嵌在
 *    assistant.tool_calls、后者是独立的 `role:"tool"` 消息。freeform 的裸正文
 *    要按出站时声明过的 `{input}` 形状重新包成 JSON（见 `customToolDescription`）。
 * 3. 连续多个 `function_call` 必须**合成同一条** assistant 消息（chat 的语义就是
 *    "一次 assistant 回合发出多个调用"），否则上游会看到多条只带 tool_calls 的
 *    assistant 消息，与随后的 tool 结果对不上号。
 */
function responsesToOpenAIMessages(body) {
  const out = [];
  let systemText = typeof body?.instructions === 'string' ? body.instructions : '';

  const rawInput = body?.input;
  const items = typeof rawInput === 'string'
    ? [{ type: 'message', role: 'user', content: rawInput }]
    : (Array.isArray(rawInput) ? rawInput : []);

  /** 收集中的连续 function_call，攒够一段再合成一条 assistant 消息。 */
  let pendingCalls = [];
  const flushCalls = () => {
    if (!pendingCalls.length) return;
    out.push({ role: 'assistant', content: null, tool_calls: pendingCalls });
    pendingCalls = [];
  };

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const type = typeof item.type === 'string' ? item.type : (item.role ? 'message' : '');

    if (type === 'message') {
      const role = item.role === 'assistant' ? 'assistant'
        : (item.role === 'system' || item.role === 'developer') ? 'system' : 'user';
      const content = responsesPartsToOpenAI(item.content);
      if (role === 'system') {
        /*
         * ⚠️ **多段 content 必须拍成文本，不能因为"不是字符串"就整段丢掉。**
         *
         * `responsesPartsToOpenAI` 的返回值有两种形态：纯文本时是 string，
         * 多段时是**内容块数组**。原先这里写的是
         *   `const text = typeof content === 'string' ? content : ''`
         * —— 数组一律变成空串，于是**整个 system 提示被静默丢弃**。
         *
         * 这不是理论问题：Codex Desktop 的 system prompt 正是
         * **一个 developer 项里挂 5 个 part**（app-context / skills_instructions /
         * permissions / collaboration_mode / plugins_instructions，实测 24,273 字符、
         * 占整个 system 的约 65%）。丢掉之后走下面的兜底
         * （`systemText || 'You are a helpful assistant.'`），模型拿到的是**一句
         * 通用问候语**：agent 人设、技能清单、沙箱与权限规则、协作模式全没了。
         *
         * 实测（假上游抓桥真正转发的 messages）：5 个 part 到达 0 个，
         * 转发的 system 就是 `"You are a helpful assistant."`。
         *
         * 所以这里按块拍平：文本块取 `text`，图片块给一句**明确说明**
         * （与 `file_id` 图片同一套处理 —— 不静默丢，也绝不把 base64 塞进 system）。
         * 空块跳过，避免拼出多余的空行。
         */
        const text = Array.isArray(content)
          ? content.map((p) => (p?.type === 'text' ? (p.text || '')
            : p?.type === 'image_url' ? '[image omitted: system messages carry text only]'
              : '')).filter(Boolean).join('\n')
          : (typeof content === 'string' ? content : '');
        if (text) systemText = systemText ? `${systemText}\n${text}` : text;
        continue;
      }
      flushCalls();
      out.push({ role, content });
    } else if (type === 'function_call') {
      /*
       * 分组工具（MCP / namespace）的调用记录带 `namespace` 字段（实测：
       * `{name:"js", namespace:"mcp__node_repl"}`）。回放给上游时必须拍平成**出站
       * 声明过的同一个名字** `mcp__node_repl__js`，否则上游看到的是一个从没声明过的工具。
       */
      const ns = typeof item.namespace === 'string' ? item.namespace : '';
      pendingCalls.push({
        id: item.call_id || item.id || `call_${trace().slice(0, 20)}`,
        type: 'function',
        function: {
          name: flattenToolName(ns, typeof item.name === 'string' ? item.name : ''),
          // 回放空参数时也要合法 JSON；上游同样不接受 ""
          arguments: (typeof item.arguments === 'string' && item.arguments.trim())
            ? item.arguments
            : JSON.stringify(item.arguments ?? {}),
        },
      });
    } else if (type === 'custom_tool_call') {
      /*
       * freeform 工具（apply_patch）的调用记录：客户端手里是裸正文，而上游的
       * 函数接口要 JSON —— 回传时按我们在出站时声明的同一形状（`{input}`）重新包上，
       * 否则下一轮上游会看到一条"参数不是合法 JSON"的 assistant tool_call。
       */
      const ns = typeof item.namespace === 'string' ? item.namespace : '';
      pendingCalls.push({
        id: item.call_id || item.id || `call_${trace().slice(0, 20)}`,
        type: 'function',
        function: {
          name: flattenToolName(ns, typeof item.name === 'string' ? item.name : ''),
          arguments: JSON.stringify({ input: responsesOutputText(item.input) }),
        },
      });
    } else if (type === 'tool_search_call') {
      /*
       * 上一轮模型做的「延迟工具检索」。上游没有这个概念，按出站声明过的名字
       * （`tool_search`）回放成一次普通函数调用 —— 不回放的话历史里就少了一环，
       * 模型会以为检索没做过、对同一个 query 反复重试。
       */
      pendingCalls.push({
        id: item.call_id || item.id || `call_${trace().slice(0, 20)}`,
        type: 'function',
        function: {
          name: TOOL_SEARCH_NAME,
          arguments: JSON.stringify(item.arguments ?? {}),
        },
      });
    } else if (type === 'tool_search_output') {
      /*
       * 检索结果：内容是一堆 `namespace{tools[]}` 分组定义。那些工具接下来会被
       * 补进上游的 `tools[]`（见 withDeferredTools），所以这里只需要给模型一条
       * **工具结果消息**，把「现在多了哪些工具」讲清楚；不回的话模型不知道检索
       * 生效了，会反复检索。原先这里与 reasoning 一起被**静默丢弃**。
       */
      flushCalls();
      out.push({
        role: 'tool',
        /*
         * ⚠️ 必须与上面 push `pendingCalls` 时**用同一个表达式**取 id。
         *
         * assistant 侧写的是 `item.call_id || item.id || call_…`，而这里原先只认
         * `item.call_id` —— 于是历史里出现「调用 id = `fc_1`、结果 id = ""」的
         * 不对称：上游拿这个 tool 消息对不上任何一次调用，只能把它当孤儿丢掉，
         * 模型表现为"忘了自己刚才查过什么"、然后重复做同一件事。
         *
         * `call_id` 在客户端 schema 里是可选的（桥自己发出的每一项都带 `id`），
         * 所以 `item.id` 这条回退是必需的 —— 与 assistant 侧保持一致。
         */
        tool_call_id: item.call_id || item.id || '',
        content: describeDiscoveredTools(item.tools),
      });
    } else if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      flushCalls();
      out.push({
        role: 'tool',
        // 同上：与 assistant 侧同款回退，避免出现对不上号的 tool 结果
        tool_call_id: item.call_id || item.id || '',
        /*
         * ⚠️ 这里用 `responsesOutputContent`（保留图片块），**不是** `responsesOutputText`。
         * 截图经 tool 输出回来时是 `{type:"input_image", image_url:"data:image/jpeg;base64,…"}`；
         * 一旦降级成字符串，单图从 ~1K 变 18 万 tokens（实测 187 倍），
         * 会话会因上游 `prompt is too long` 整轮崩掉。详见该函数的注释。
         */
        content: responsesOutputContent(item.output),
      });
    }
    // reasoning / 其它 item：丢弃。思维链不回传给上游（拿不到加密的
    // reasoning content，回传一个空壳反而会污染上下文）。
  }
  flushCalls();

  out.unshift({ role: 'system', content: systemText || 'You are a helpful assistant.' });
  return out;
}

/**
 * Responses tools → OpenAI tools。
 *
 * 两种写法都收：Responses 是**扁平**的 `{type:'function',name,parameters}`，
 * chat 是**嵌套**的 `{type:'function',function:{name,parameters}}`。
 * 只认一种的话，客户端换个写法就在桥这里静默变成「没有工具」——
 * 那会让 Agent 直接失去动手能力，且不报错。
 *
 * 逐类工具的处理：
 *   1. `function` —— 直接翻；
 *   2. `custom`（freeform，如 Codex 的 `apply_patch`）—— **翻成 `input: string` 的
 *      普通函数**（见 `customToolFunction`）。原先这里是**静默丢掉**，结果是
 *      "系统提示让模型用 apply_patch、工具表里却没有它"：模型靠提示去蒙调用，
 *      Codex 收到 function_call 又因为该工具声明是 freeform 而判
 *      `tool apply_patch invoked with incompatible payload`，整轮白烧（2026-10-13
 *      实测现场）。回包侧按 `custom_tool_call` 回（见 relayResponsesStream）。
 *   3. `tool_search`（**延迟工具检索的闸门**，`execution:"client"`）—— 翻成同名普通
 *      函数，回包侧必须回 `tool_search_call`（见 closeTool）。**原先这里与 web_search
 *      一起被丢掉**：于是 Codex 的 MCP 工具（含 computer-use 的唯一入口
 *      `mcp__node_repl.js`）走桥时永远发现不了，而且**不报错**——这是
 *      「走桥就用不了 computer-use」的直接原因，不是"协议本来不通"。
 *   4. `namespace` 分组（`{type:"namespace", name:"mcp__x", tools:[…]}`）—— 内层拍平成
 *      `mcp__x__tool`（见 flattenToolName），回包侧再拆回短名 + `namespace` 字段。
 *      原先整个分组被丢掉，组里的工具一个都到不了上游。
 *   5. 其它内置工具（`web_search` / `local_shell` 等）上游没有对应能力，丢掉。
 *      ⚠️ **丢掉的名字要记下来**（`dropped`），请求日志里打出来 ——
 *      2026-10-13 的 `apply_patch`（custom）与 `tool_search` 两次翻车，
 *      根因都是"工具被静默丢掉"，而日志只记**翻译后**的个数与名字，
 *      于是这件事在日志里完全不可见。见 `buildToolRoutes` 的 `dropped`。
 */
function responsesToolsToOpenAI(tools) {
  if (!Array.isArray(tools)) return null;
  const out = [];
  for (const t of tools) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === 'custom') {
      const name = typeof t.name === 'string' ? t.name : '';
      if (!name) continue;
      out.push(customToolFunction(name, t));
      continue;
    }
    if (t.type === TOOL_SEARCH_NAME) {
      out.push({
        type: 'function',
        function: {
          name: TOOL_SEARCH_NAME,
          description: typeof t.description === 'string' ? t.description : '',
          parameters: t.parameters && typeof t.parameters === 'object'
            ? t.parameters
            : { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
        },
      });
      continue;
    }
    if (Array.isArray(t.tools)) {
      const ns = typeof t.name === 'string' ? t.name : '';
      for (const child of t.tools) {
        const decl = toolDeclarationToOpenAI(ns, child);
        if (decl) out.push(decl);
      }
      continue;
    }
    if (typeof t.type === 'string' && t.type !== 'function') continue;
    const fn = t.function && typeof t.function === 'object' ? t.function : t;
    const name = typeof fn.name === 'string' ? fn.name : '';
    if (!name) continue;
    out.push({
      type: 'function',
      function: {
        name,
        description: typeof fn.description === 'string' ? fn.description : '',
        parameters: fn.parameters && typeof fn.parameters === 'object'
          ? fn.parameters
          : { type: 'object', properties: {} },
      },
    });
  }
  return out.length ? out : null;
}

/** 桥给 custom（freeform）工具补的说明：告诉模型"在这里它就是个普通函数"。 */
const CUSTOM_TOOL_BRIDGE_NOTE = 'Local bridge note: this tool is exposed here as an ordinary '
  + 'function — put the complete payload text (not a JSON-wrapped copy) in the string argument `input`.';

/**
 * custom/freeform 工具的描述改写。
 *
 * 原文是给 freeform 通道写的（Codex 的 apply_patch 明说 "do not wrap the patch in
 * JSON"），而桥这边**必须**让模型包一层 JSON —— 两句话直接打架，模型就会犹豫或
 * 蒙调用。把那一句就地改写成事实（用 `input` 参数），再补一条桥说明。
 */
function customToolDescription(t) {
  const raw = typeof t.description === 'string' ? t.description : '';
  const fixed = raw.replace(
    /do not wrap the (?:patch|payload|tool input|input) in json/gi,
    'pass the patch text in the `input` argument',
  );
  return fixed ? `${fixed}\n\n${CUSTOM_TOOL_BRIDGE_NOTE}` : CUSTOM_TOOL_BRIDGE_NOTE;
}

/**
 * 请求里声明为 `custom`（freeform）的工具名集合 —— 回包侧要靠它决定**项类型**
 * （`custom_tool_call` 还是 `function_call`），错了客户端就判
 * `incompatible payload`。
 *
 * 两种摆放位置都扫（与 `responsesToolsToOpenAI` / `responsesToolsFromAdditional`
 * 同一套遍历规则）：顶层 `tools`，以及 code mode 的 `input[].additional_tools`（可嵌套 namespace）。
 */
function collectCustomToolNames(body) {
  const names = new Set();
  const walk = (list) => {
    if (!Array.isArray(list)) return;
    for (const t of list) {
      if (!t || typeof t !== 'object') continue;
      if (Array.isArray(t.tools)) { walk(t.tools); continue; }
      if (t.type === 'custom' && typeof t.name === 'string' && t.name) names.add(t.name);
    }
  };
  walk(body?.tools);
  if (Array.isArray(body?.input)) {
    for (const it of body.input) {
      if (it && it.type === 'additional_tools') walk(it.tools);
    }
  }
  return names;
}

/**
 * Codex 的「分组工具」命名约定 → 上游函数名。
 *
 * Codex 里一组工具长这样：`{type:"namespace", name:"mcp__node_repl",
 * tools:[{type:"function", name:"js", …}]}` —— 内层用的是**短名**；调用记录则是
 * `{type:"function_call", name:"js", namespace:"mcp__node_repl", arguments:"{…}"}`
 * （本机 2026-08-09 那次真正跑通的 computer-use 会话里，135 条 MCP 调用**全部**
 * 是这个形状：短名 + 独立的 `namespace` 字段）。
 *
 * 上游 chat/completions 没有 namespace 概念，所以拍平成一个唯一名字
 * `mcp__node_repl__js`（这个格式 Codex 自己的二进制里也写着）。
 */
function flattenToolName(namespace, name) {
  return namespace ? `${namespace}__${name}` : name;
}

/** 出站时记下的映射：上游函数名 → Codex 的 namespace。回包时按它拆回短名。 */
function splitWireName(routes, wireName) {
  const namespace = routes?.namespace?.get(wireName);
  if (!namespace) return { name: wireName, namespace: '' };
  return { name: wireName.slice(namespace.length + 2), namespace };
}

/** `tool_search` 的实参：Codex 要的是**对象**（`{query, limit?}`），不是 JSON 字符串。 */
function parseToolSearchArgs(args) {
  if (args && typeof args === 'object') return args;
  if (typeof args !== 'string') return { query: '' };
  try {
    const parsed = JSON.parse(args);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch { /* 不是 JSON：按原样塞进 query，别把调用整条丢掉 */ }
  return { query: args };
}

/** custom（freeform）声明的上游函数形状：唯一必需的字符串参数 `input`。 */
function customToolFunction(name, spec) {
  return {
    type: 'function',
    function: {
      name,
      description: customToolDescription(spec),
      /*
       * freeform 的 grammar 传不过去（chat/completions 没有这个字段），
       * 退化成唯一必需的字符串参数。模型按 JSON 调，桥再把 `input` 拆出来
       * 当 freeform 正文回给客户端。
       */
      parameters: {
        type: 'object',
        properties: {
          input: {
            type: 'string',
            description: 'The complete payload for this freeform tool (e.g. the full patch text).',
          },
        },
        required: ['input'],
        additionalProperties: false,
      },
    },
  };
}

/** 一份工具声明 → 上游函数（`custom` 与 `function` 的差异只在这一处）。 */
function toolDeclarationToOpenAI(namespace, spec) {
  if (!spec || typeof spec !== 'object') return null;
  const name = typeof spec.name === 'string' ? spec.name : '';
  if (!name) return null;
  const wire = flattenToolName(namespace, name);
  if (spec.type === 'custom') return customToolFunction(wire, spec);
  return {
    type: 'function',
    function: {
      name: wire,
      description: typeof spec.description === 'string' ? spec.description : '',
      parameters: spec.parameters && typeof spec.parameters === 'object'
        ? spec.parameters
        : { type: 'object', properties: {} },
    },
  };
}

function addDeferred(map, namespace, spec) {
  if (!spec || typeof spec !== 'object') return;
  const name = typeof spec.name === 'string' ? spec.name : '';
  if (!name) return;
  const wire = flattenToolName(namespace, name);
  if (!map.has(wire)) map.set(wire, { namespace, name, spec });
}

/**
 * 收集**延迟下发**的工具声明。
 *
 * Codex 不把 MCP 工具放进顶层 `tools[]`，只给一个 `type:"tool_search"` 的检索工具；
 * 模型检索过之后，命中结果才以 `{type:"tool_search_output", tools:[namespace…]}`
 * 的形式出现在**下一轮请求**的 `input[]` 里（实测：`codex-cli 0.162`，见
 * `.workbuddy/artifacts/capture-codex-mcp-tools.md`）。
 *
 * 桥必须把它们补进上游的 `tools[]` —— 否则模型既看不到也调不了。Codex 自带
 * computer-use 的唯一入口 `mcp__node_repl.js` 正是走这条路：**这就是「走桥就用不了
 * computer-use」的直接原因**，不是「协议本来不通」。
 */
function collectDeferredTools(body) {
  const out = new Map();
  const items = Array.isArray(body?.input) ? body.input : [];
  for (const item of items) {
    if (!item || item.type !== 'tool_search_output') continue;
    for (const group of Array.isArray(item.tools) ? item.tools : []) {
      if (!group || typeof group !== 'object') continue;
      if (Array.isArray(group.tools)) {
        const ns = typeof group.name === 'string' ? group.name : '';
        for (const child of group.tools) addDeferred(out, ns, child);
      } else {
        addDeferred(out, '', group);
      }
    }
  }
  return out;
}

/**
 * 一次 `/v1/responses` 请求的工具路由表：请求侧建好，回包侧照着还原。
 *
 * - `custom`     freeform 工具名 → 回 `custom_tool_call`（裸正文放 `input`）
 * - `namespace`  上游函数名 → Codex 的 namespace → 回 `function_call` 时补 `namespace`
 * - `deferred`   `tool_search_output` 带出来的工具定义 → 补进上游 `tools[]`
 * - `toolSearch` 本次是否声明了 `tool_search` → 模型调它时要回 `tool_search_call`
 * - `dropped`    **被丢掉、没转发给上游**的工具名/类型 → 只用于日志
 *
 * ## `dropped` 为什么必须有
 *
 * 请求日志原先打 `tools=N names=[…]`，而 `N` 与 `names` 都是**翻译后**的结果，
 * 两者必然自洽 —— 于是"某个工具被静默丢掉"在日志里**完全看不出来**。
 * 2026-10-13 连续两次翻车（`apply_patch` 的 `custom`、MCP 的 `tool_search`）
 * 都栽在这个盲区上：日志显示 `tools=10` 看着正常，实际少了模型唯一的入口。
 *
 * 现在把丢掉的名字也打出来，下次同类问题**一眼可见**。
 */
function buildToolRoutes(body) {
  const routes = {
    custom: collectCustomToolNames(body),
    namespace: new Map(),
    deferred: collectDeferredTools(body),
    toolSearch: false,
    dropped: new Set(),
  };
  for (const [wire, entry] of routes.deferred) {
    if (entry.namespace) routes.namespace.set(wire, entry.namespace);
    if (entry.spec && entry.spec.type === 'custom') routes.custom.add(wire);
  }
  // 顶层 `tools[]` 里的分组声明（Codex 的 multi-agent / `collaboration` 用这个形状）
  const list = Array.isArray(body?.tools) ? body.tools : [];
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    if (t.type === TOOL_SEARCH_NAME) { routes.toolSearch = true; continue; }
    if (!Array.isArray(t.tools)) {
      /*
       * 判据必须与 `responsesToolsToOpenAI` **逐条一致**，否则会误报：
       * 那里能处理的类型是 `custom`（freeform）、`function`、以及无 type 的普通函数；
       * 其余（`web_search` / `local_shell` / `mcp` …）才是真的被丢掉。
       *
       * 实测教训：第一版这里漏了排除 `custom`，于是日志打出
       * `dropped=apply_patch,web_search` —— 而同一行还写着 `freeform=apply_patch`
       * （即它**转发成功了**）。一条自相矛盾的日志比没有日志更坏：
       * 它会让人去查一个根本不存在的故障。
       */
      if (typeof t.type === 'string' && t.type !== 'function' && t.type !== 'custom') {
        routes.dropped.add(typeof t.name === 'string' && t.name ? t.name : t.type);
      }
      continue;
    }
    const ns = typeof t.name === 'string' ? t.name : '';
    if (!ns) continue;
    for (const child of t.tools) {
      const cn = child && typeof child.name === 'string' ? child.name : '';
      if (!cn) continue;
      routes.namespace.set(flattenToolName(ns, cn), ns);
      if (child.type === 'custom') routes.custom.add(flattenToolName(ns, cn));
    }
  }
  return routes;
}

/** 把延迟工具补进上游的 `tools[]`（已有同名声明就不重复发）。 */
function withDeferredTools(tools, deferred) {
  if (!deferred || !deferred.size) return tools;
  const out = Array.isArray(tools) ? tools.slice() : [];
  const seen = new Set(out.map((t) => t?.function?.name).filter(Boolean));
  for (const [wire, entry] of deferred) {
    if (seen.has(wire)) continue;
    const decl = toolDeclarationToOpenAI(entry.namespace, entry.spec);
    if (!decl) continue;
    seen.add(wire);
    out.push(decl);
  }
  return out.length ? out : null;
}

/**
 * `tool_search` 检索结果 → 给模型的**工具结果正文**。
 *
 * 只列名字、不重复描述：这些描述紧接着会随 `tools[]` 一起发过去，抄两遍纯属烧
 * token（本仓对上行 token 很敏感）。但没有这条消息的话，模型不知道检索生效了，
 * 会对同一个 query 反复检索。
 */
function describeDiscoveredTools(groups) {
  const names = [];
  for (const g of Array.isArray(groups) ? groups : []) {
    if (!g || typeof g !== 'object') continue;
    if (Array.isArray(g.tools)) {
      const ns = typeof g.name === 'string' ? g.name : '';
      for (const c of g.tools) {
        const n = c && typeof c.name === 'string' ? c.name : '';
        if (n) names.push(flattenToolName(ns, n));
      }
    } else if (typeof g.name === 'string') {
      names.push(g.name);
    }
  }
  if (!names.length) return 'Tool search returned no matching tools. Try a different query.';
  return `Tool search results. These tools are now callable: ${names.join(', ')}`;
}

/**
 * 模型回给 custom 工具的调用参数 → freeform 正文。
 *
 * 模型按上游的函数接口调用，参数是 JSON（`{"input":"*** Begin Patch…"}`）；
 * 客户端要的是**裸正文**。认几个常见键名，都没有就原样回 —— 至少不会丢内容，
 * 客户端那边会给出"补丁格式不对"的明确报错，比静默乱猜好。
 */
function customToolInput(argumentsText) {
  const raw = typeof argumentsText === 'string' ? argumentsText : '';
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return raw; }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    for (const key of ['input', 'patch', 'text', 'content', 'body']) {
      if (typeof parsed[key] === 'string') return parsed[key];
    }
  }
  return raw;
}

/**
 * 新版 Codex 的 **code mode** 把工具定义塞在 `input[]` 的 `additional_tools` 条目里
 * （顶层**没有** `tools`），形状是 `namespace` 套 `function`，外加一个 freeform 的
 * `custom` 工具（`exec`：让模型写 JavaScript 去编排工具调用，shell / apply_patch
 * 都收在它后面）。
 *
 * 桥的上游是 chat/completions，**接不了 freeform 那套**：`exec` 是"让模型写 JS
 * 去编排工具"的**编排协议**，不是普通工具调用（与 `apply_patch` 那种独立
 * freeform 工具不同 —— 后者在经典 function tools 路径上已经支持，见
 * `responsesToolsToOpenAI` 的 `custom` 分支）。这里把能翻的 `function` 工具
 * 翻出来（至少 collaboration 那几个还能用），并在碰到 `custom` 时**说清楚**：
 * 否则用户看到的是"模型把工具调用写进正文"（一串
 * `<||DSML||invoke name="exec_command">` 标记），完全不知道问题出在哪。
 * 正解是让客户端的模型目录里 `use_responses_lite: false`（见 lib/client-connect.mjs
 * 的 makeCatalogEntry）——那会走经典 function tools，也就是这条兜底路径没被触发的状态。
 */
function responsesToolsFromAdditional(body) {
  const items = Array.isArray(body?.input)
    ? body.input.filter((x) => x && x.type === 'additional_tools')
    : [];
  if (!items.length) return null;

  const flat = [];
  const freeform = [];
  const walk = (list) => {
    for (const t of list || []) {
      if (!t || typeof t !== 'object') continue;
      if (Array.isArray(t.tools)) { walk(t.tools); continue; }        // namespace
      if (t.type === 'custom') { freeform.push(t.name || '(未命名)'); continue; }
      if (t.type === 'function' || (!t.type && typeof t.name === 'string')) flat.push(t);
    }
  };
  for (const it of items) walk(it.tools);

  if (freeform.length) {
    log(
      `code-mode 工具协议：客户端把工具放在 input[].additional_tools 里，其中 `
      + `${freeform.join('/')} 是 freeform 编排工具（模型要写 JS 去编排），桥这层不翻译 `
      + `—— 只转发了 ${flat.length} 个 classic function 工具。`
      + `解决办法：让该客户端的模型目录里 use_responses_lite=false（回到经典 function tools）。`,
    );
  }
  return responsesToolsToOpenAI(flat);
}

/**
 * Responses 的 tool_choice：字符串（`auto`/`none`/`required`）或对象
 * （`{type:'function',name}` / `{type:'allowed_tools',...}`）。
 *
 * `{type:'function', name}` 必须**保住名字**，映射成上游的
 * `{type:'function', function:{name}}`：压成 `required` 会从「只准调这一个」
 * 退化成「随便调哪个」（与 Anthropic 那条同一个缺陷，见
 * `anthropicToolChoiceToOpenAI`）。名字同样要用别名。
 *
 * `allowed_tools` 是"限定候选集合"，上游没有等价物；保留成 `required`
 * （至少保证会调工具），并在日志里留痕 —— 静默降级比说出来更坏。
 */
function responsesToolChoiceToOpenAI(tc, bridgedToolNames = null) {
  if (typeof tc === 'string') return ['auto', 'none', 'required'].includes(tc) ? tc : null;
  if (tc && typeof tc === 'object') {
    // custom（freeform）工具在出站时已被转成普通 function（见 responsesToolsToOpenAI），
    // tool_choice 也必须映射成同形 —— 旧实现落到 return 'required'，指定的工具约束静默消失。
    if (tc.type === 'function' || tc.type === 'custom') {
      const name = typeof tc.name === 'string' ? tc.name : '';
      if (!name) return 'required';
      return { type: 'function', function: { name: aliasBridgedToolName(name, bridgedToolNames) } };
    }
    if (tc.type === 'allowed_tools') log('normalize: tool_choice allowed_tools -> required (no upstream equivalent)');
    return 'required';
  }
  return null;
}

/**
 * 上游 usage → Responses 的 usage。三个总数是 Codex 的必填项，一律补齐。
 *
 * **明细要透传**（`input_tokens_details.cached_tokens` /
 * `output_tokens_details.reasoning_tokens`）—— Codex 的 `ResponseCompletedUsage`
 * 会把它们读进 `TokenUsage`
 * （`codex-rs/codex-api/src/sse/responses.rs` 的 `impl From<ResponseCompletedUsage>`），
 * 用户据此看到「缓存命中」与「思考 token」。原来硬编码成 0，等于把上游给的账丢了。
 *
 * 上游 chat 协议里的对应字段名不同（`prompt_tokens_details.cached_tokens` /
 * `completion_tokens_details.reasoning_tokens`），这里做一次映射；
 * 上游没给就补 0（Codex 这几个子字段是非 Option 的，缺了会解析失败）。
 */
function responsesUsage(u, fallback = {}) {
  /*
   * 上游偶尔不回 usage（或流被截断导致 usage 帧丢失）。Codex/Claude Code 用
   * 这两个数字算上下文占用与自动压缩阈值，报 0 会让它们以为这一轮什么都没吃。
   * 拿本地估算兜底 —— 与 count_tokens 同一套口径，量级正确即可。
   */
  const input = Number(u?.prompt_tokens) || Number(fallback.input) || 0;
  const output = Number(u?.completion_tokens) || Number(fallback.output) || 0;
  const total = Number(u?.total_tokens) || input + output;
  const cached = Number(u?.prompt_tokens_details?.cached_tokens) || 0;
  const reasoning = Number(u?.completion_tokens_details?.reasoning_tokens) || 0;
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: total,
  };
}

/** 聚合后的 assistant 消息 → Responses 的 `output` 数组。 */
function openAIToResponsesOutput(message, routes = null, bridgedToolNames = null) {
  const customTools = routes?.custom ?? new Set();
  const items = [];
  const text = typeof message?.content === 'string' ? message.content : '';
  if (text) {
    items.push({
      id: responsesId('msg'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }
  for (const tc of message?.tool_calls || []) {
    if (!tc) continue;
    const name = restoreBridgedToolName(bridgedToolNames, tc.function?.name || '');
    const callId = tc.id || `call_${trace().slice(0, 20)}`;
    const args = typeof tc.function?.arguments === 'string'
      ? tc.function.arguments
      : JSON.stringify(tc.function?.arguments ?? {});
    /*
     * 形状必须与**流式那条一致**：请求里声明为 custom（freeform）的工具回
     * `custom_tool_call`（裸正文），普通工具回 `function_call`（JSON 字符串）。
     * 两边不一致时，非流式客户端的工具路由器会判 `incompatible payload`。
     */
    if (customTools.has(name)) {
      // 与流式 / 普通 function 路径同口径：分组（MCP）工具拆回短名 + namespace
      const { name: customName, namespace: customNamespace } = splitWireName(routes, name);
      items.push({
        id: responsesId('ctc'),
        type: 'custom_tool_call',
        status: 'completed',
        call_id: callId,
        name: customName,
        ...(customNamespace ? { namespace: customNamespace } : {}),
        input: customToolInput(args),
      });
      continue;
    }
    /*
     * 延迟工具检索：Codex 只认 `tool_search_call`（`execution:"client"`，且
     * `arguments` 是**对象**而不是 JSON 字符串）。回 `function_call` 会被它的
     * 工具路由器拒掉。与流式那条同形。
     */
    if (name === TOOL_SEARCH_NAME && routes?.toolSearch) {
      items.push({
        id: responsesId('tsc'),
        type: 'tool_search_call',
        status: 'completed',
        execution: 'client',
        call_id: callId,
        arguments: parseToolSearchArgs(args),
      });
      continue;
    }
    /*
     * 分组工具还原成 Codex 认的形状：`name` 用**短名** + 独立的 `namespace` 字段
     * （实测 135/135 条 MCP 调用都是这个形状）。上游侧用的是拍平名
     * `mcp__node_repl__js`，这里按出站时记下的映射拆回去。
     */
    const { name: emitName, namespace } = splitWireName(routes, name);
    items.push({
      id: responsesId('fc'),
      type: 'function_call',
      status: 'completed',
      call_id: callId,
      name: emitName,
      ...(namespace ? { namespace } : {}),
      // 无参函数调用必须给合法 JSON：空串会让 Codex 解析失败（custom/tool_search 不走这里）
      arguments: args.trim() ? args : '{}',
    });
  }
  // 空回答也要给一条 message：output 是空数组时 Codex 会当成「没有任何输出」，
  // 用户看到的是卡住而不是「模型返回了空内容」，两者处置方式完全不同。
  if (!items.length) {
    items.push({
      id: responsesId('msg'),
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: '', annotations: [] }],
    });
  }
  return items;
}

/** output 数组 → 顶层的 `output_text`（真实 API 会带这个便利字段）。 */
const responsesTextOf = (output) => output
  .filter((i) => i.type === 'message')
  .flatMap((i) => i.content || [])
  .map((c) => c.text || '')
  .join('');

/** 聚合结果 → 完整的 Responses 对象（非流式）。 */
function openAIToResponsesResponse(agg, model, routes = null, estInputTokens = 0, bridgedToolNames = null) {
  const choice = (agg.choices || [])[0] || {};
  const message = choice.message || {};
  const output = openAIToResponsesOutput(message, routes, bridgedToolNames);
  const truncated = choice.finish_reason === 'length';
  const estOutput = estimateStructuredTokens(typeof message.content === 'string' ? message.content : '')
    + (message.tool_calls || []).reduce(
      (sum, tc) => sum + estimateStructuredTokens(tc?.function?.arguments || ''), 0,
    );
  return {
    id: responsesId('resp'),
    object: 'response',
    created_at: Number(agg.created) || Math.floor(Date.now() / 1000),
    status: truncated ? 'incomplete' : 'completed',
    model,
    headers: { 'openai-model': model },
    output,
    output_text: responsesTextOf(output),
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
    usage: responsesUsage(agg.usage, { input: estInputTokens, output: estOutput }),
    error: null,
    // 同流式那条：`incomplete` 的 reason 只能是 `interrupted`（见 relayResponsesStream
    // 里那段说明）。`end_turn` 两边一致地给。
    incomplete_details: truncated ? { reason: 'interrupted' } : null,
    end_turn: !truncated,
    instructions: null,
    metadata: {},
    temperature: null,
    top_p: null,
    max_output_tokens: null,
  };
}

/**
 * 把上游的 OpenAI SSE 流翻译成 Responses 的 SSE 事件流，直接写进 `res`。
 *
 * 事件顺序（照真实 Responses API 的形状，见本层顶部那四条实测约束）：
 *
 *   text : created → in_progress → output_item.added → content_part.added
 *          → output_text.delta× → output_text.done → content_part.done
 *          → output_item.done
 *   tool : output_item.added → function_call_arguments.delta×
 *          → function_call_arguments.done → output_item.done
 *   freeform 工具（`customTools`，如 Codex 的 apply_patch）:
 *          output_item.added(item.type=custom_tool_call)
 *          → custom_tool_call_input.delta → custom_tool_call_input.done
 *          → output_item.done(item.type=custom_tool_call, input=裸正文)
 *   延迟工具检索（模型调 `tool_search`）:
 *          output_item.done(item.type=tool_search_call, arguments=**对象**)
 *          —— 它没有 delta 事件，所以既不发 added 也不发任何 `*_arguments.*`
 *   分组工具（MCP，出站声明为 `mcp__node_repl__js`）:
 *          与普通 tool 同形，但回包时把名字拆回**短名 + `namespace` 字段**
 *   收尾 : response.completed（带完整 output 与 usage）
 *
 * 文本块与工具块共用一个 **单调递增的 output_index**，且每开新块前必须先把
 * 上一个块关掉（`closeText()`）—— 顺序乱了 Codex 会判流损坏。
 *
 * 返回 `{ finishReason, usage, streamError }` 供调用方记账。
 */
async function relayResponsesStream(up, res, model, routes = null, options = {}) {
  const customTools = routes?.custom ?? new Set();
  const restoreToolName = (name) => restoreBridgedToolName(options.bridgedToolNames, name);
  let backpressured = false;
  const send = (type, obj) => {
    backpressured = !res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...obj })}\n\n`);
  };

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
    ...SECURITY_HEADERS,
  });

  const responseId = responsesId('resp');
  const createdAt = Math.floor(Date.now() / 1000);
  /**
   * `headers.openai-model` 是 Codex 认「**实际生效的模型**」的地方
   * （`codex-rs/codex-api/src/sse/responses.rs` 的 `response_model()` 优先读
   * `response.headers` 里的 `openai-model`）。我们这里 model 是**解析后**的真实
   * 上游模型（Codex 发来的可能是 `gpt-5.1-codex`），回显它，客户端的模型显示
   * 才是真的、而不是它自己填的那个占位名。
   */
  const envelope = (status) => ({
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status,
    model,
    headers: { 'openai-model': model },
    output: [],
    output_text: '',
    parallel_tool_calls: true,
    tool_choice: 'auto',
    tools: [],
    usage: null,
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: {},
  });

  send('response.created', { response: envelope('in_progress') });
  send('response.in_progress', { response: envelope('in_progress') });

  let outputIndex = -1;
  const output = [];          // 按顺序攒完整 item，最后一次给 response.completed
  let textSlot = null;        // 打开中的 message 项
  const toolSlots = new Map(); // 上游 tool_calls 的 index → slot（Map 保持创建顺序）

  /**
   * 这个工具块之前还有未收尾的工具块吗？
   *
   * Codex 按**顺序递增且互不重叠**的 output_index 解析 item。上游可能把并行
   * 调用（index 0 / 1）交错下发：后一个块不能在前一个 `output_item.done`
   * 之前 announce，否则会出现两个同时打开的 item。此时后来的块只累积参数、
   * 不发 delta，等前面的块收尾后由统一收尾循环按顺序补发。
   */
  const hasOpenEarlierTool = (slot) => {
    for (const s of toolSlots.values()) {
      if (s === slot) return false;
      if (!s.closed) return true;
    }
    return false;
  };

  /**
   * 上游的思维链要不要转给 Codex（`WORKBUDDY_FORWARD_REASONING=1`）。
   *
   * ## 为什么默认**关**
   *
   * Codex 要求 `response.reasoning_summary_text.delta` 到达时**已有 active output
   * item**（桥的注释里记着：不满足会让它中断整轮），而上游的 `reasoning_content`
   * 总是先于任何 content / tool_call 到达 —— 所以要先把 reasoning 项**打开**、
   * 发完 delta 再关掉，才轮到文本块。顺序是：reasoning item → message item。
   *
   * 事件名不是猜的：在 `codex.exe` 里能搜到 `reasoning_summary_text.delta` /
   * `reasoning_summary_part.added` / `response.reasoning_summary_text.done` /
   * `output_item.added`，说明它认这套。但**两件事必须真机对照实验才能定论**：
   *   1. 这个事件顺序它是否全盘接受（不接受的表现是整轮中断）；
   *   2. 我们目录条目里的 `default_reasoning_summary` 取值（本机模板给的是
   *      `"none"`）—— 若 Codex 尊重它，光转发事件用户还是看不到东西。
   *
   * 所以做成开关：**默认行为一个字节不变**（丢弃 + 记一条日志），想试的人自己开，
   * 试坏了把开关去掉即可。验证办法见 `docs/TROUBLESHOOTING.md`。
   */
  /*
   * 思维链事件只发给**明确要它的客户端**。
   *
   * 背景（Cherry Studio #20940）：Cherry 的 Responses 解析器是 Zod 白名单，
   * 只认 `response.output_text.delta` 一类事件；收到
   * `response.reasoning_summary_text.delta` / `response.output_item.added`
   * 会直接 abort 整轮。Codex 则需要 reasoning summary 事件才会显示摘要。
   *
   * 因此即使打开 `WORKBUDDY_FORWARD_REASONING=1`，也只对 Codex UA、请求里
   * 显式声明 reasoning summary、或带 `x-workbuddy-forward-reasoning: 1` 的
   * 请求转发；其它客户端保持最小事件集。
   */
  const forwardReasoning = options.forwardReasoning === true;
  let reasoningSlot = null;

  /** 关闭打开中的 reasoning 项（幂等）。必须在文本/工具块之前调用。 */
  const closeReasoning = () => {
    if (!reasoningSlot) return;
    send('response.reasoning_summary_text.done', {
      item_id: reasoningSlot.id, output_index: reasoningSlot.outputIndex, summary_index: 0, text: reasoningSlot.text,
    });
    send('response.reasoning_summary_part.done', {
      item_id: reasoningSlot.id,
      output_index: reasoningSlot.outputIndex,
      summary_index: 0,
      part: { type: 'summary_text', text: reasoningSlot.text },
    });
    const item = {
      id: reasoningSlot.id,
      type: 'reasoning',
      status: 'completed',
      summary: [{ type: 'summary_text', text: reasoningSlot.text }],
    };
    send('response.output_item.done', { output_index: reasoningSlot.outputIndex, item });
    output[reasoningSlot.outputIndex] = item;
    reasoningSlot = null;
  };

  /** 打开 reasoning 项（幂等）。`summary` 先给空数组，真实 API 也是这么发的。 */
  const openReasoning = () => {
    if (reasoningSlot) return reasoningSlot;
    outputIndex += 1;
    reasoningSlot = { id: responsesId('rs'), outputIndex, text: '' };
    send('response.output_item.added', {
      output_index: reasoningSlot.outputIndex,
      item: { id: reasoningSlot.id, type: 'reasoning', status: 'in_progress', summary: [] },
    });
    send('response.reasoning_summary_part.added', {
      item_id: reasoningSlot.id,
      output_index: reasoningSlot.outputIndex,
      summary_index: 0,
      part: { type: 'summary_text', text: '' },
    });
    return reasoningSlot;
  };

  /** 关闭打开中的文本项（幂等）。 */
  const closeText = () => {
    if (!textSlot) return;
    send('response.output_text.done', {
      item_id: textSlot.id, output_index: textSlot.outputIndex, content_index: 0, text: textSlot.text,
    });
    send('response.content_part.done', {
      item_id: textSlot.id,
      output_index: textSlot.outputIndex,
      content_index: 0,
      part: { type: 'output_text', text: textSlot.text, annotations: [] },
    });
    const item = {
      id: textSlot.id,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text: textSlot.text, annotations: [] }],
    };
    send('response.output_item.done', { output_index: textSlot.outputIndex, item });
    output[textSlot.outputIndex] = item;
    textSlot = null;
  };

  /**
   * 补发工具块的 `output_item.added`（幂等）。
   *
   * 为什么要拖后发：`function.name` 与 Anthropic 那条流一样**可能分片到达**，
   * 而 `added` 一旦发出，里面的 name 就定死了 —— 先发会把半截名字（`get_`）
   * 交给客户端。等第一个 arguments 分片来了再发（chat 协议里名字总在参数之前
   * 到齐），没有参数的在收尾时补发。
   *
   * 注意 `added` 里 arguments 给空串（真实 API 就是这么发的），
   * 完整参数靠 `output_item.done` —— Codex 只认后者。
   *
   * **项类型按请求侧的声明定**：`custom`（freeform）工具回 `custom_tool_call`
   * + `input`，否则 Codex 的工具路由器判 `incompatible payload`（2026-10-13
   * 用真实 codex.exe 对照实验确认过：`custom_tool_call` 它照常执行）。
   */
  const flushTool = (slot) => {
    if (!slot || slot.started) return;
    slot.started = true;
    /*
     * `tool_search` 不发 `output_item.added`：它的 item 形状里 `arguments` 是
     * **对象**（见 closeTool），参数分片过程中拼不出合法形状。它也没有 delta
     * 事件，而「任何 `*.delta` 前必须先发 added」那条硬约束只约束
     * `function_call_arguments.*` / `custom_tool_call_input.*`，所以直接等收尾
     * 一次性给 `output_item.done` 是安全的。
     *
     * ⚠️ 但**必须与 `closeTool` 的判据完全一致**：`closeTool` 只在
     * `routes?.toolSearch` 为真时才发 `tool_search_call`，否则会落到普通
     * `function_call` 分支 —— 那条分支**会**发 `function_call_arguments.done`
     * 与 `output_item.done`。此时若这里仍然 `return`（跳过 added），客户端收到的
     * 就是一个**从未 announced 过的 item** 在收参数，正好违反桥自己文档化的
     * 「added 必须先于第一个 delta」硬约束（Codex 要求有 active item）。
     *
     * 触发条件：模型这一轮调了 `tool_search`，而当前请求**没有**声明它
     * （Codex 在轮次之间丢掉/改名该工具、或历史回放）。所以判据要与 closeTool 同款。
     */
    const wireName = restoreToolName(slot.name);
    if (wireName === TOOL_SEARCH_NAME && routes?.toolSearch) return;
    const isCustom = customTools.has(wireName);
    /*
     * 分组工具（MCP）必须还原成 Codex 认的形状：`name` 用**短名**、命名空间放
     * 独立的 `namespace` 字段（实测 135/135 条 MCP 调用都是这个形状）。上游侧
     * 用的是拍平名 `mcp__node_repl__js`。
     */
    const { name: emitName, namespace } = splitWireName(routes, wireName);
    send('response.output_item.added', {
      output_index: slot.outputIndex,
      item: isCustom
        ? {
          id: slot.id,
          type: 'custom_tool_call',
          status: 'in_progress',
          call_id: slot.callId,
          name: emitName,
          input: '',
        }
        : {
          id: slot.id,
          type: 'function_call',
          status: 'in_progress',
          call_id: slot.callId,
          name: emitName,
          ...(namespace ? { namespace } : {}),
          arguments: '',
        },
    });
  };

  const closeTool = (slot) => {
    flushTool(slot);
    /*
     * 延迟工具检索：Codex 只认 `tool_search_call`
     * （`{type, arguments, execution:"client", call_id, status}`，且 `arguments`
     * 是**对象**而不是 JSON 字符串）。回 `function_call` 会被它的工具路由器拒掉，
     * 检索这一步就永远发生不了，MCP 工具也就永远发现不了 —— 而 `mcp__node_repl.js`
     * （Codex 自带 computer-use 的唯一入口）正是只能靠检索拿到。
     */
    const wireName = restoreToolName(slot.name);
    if (wireName === TOOL_SEARCH_NAME && routes?.toolSearch) {
      const item = {
        id: slot.id,
        type: 'tool_search_call',
        status: 'completed',
        execution: 'client',
        call_id: slot.callId,
        arguments: parseToolSearchArgs(slot.arguments),
      };
      send('response.output_item.done', { output_index: slot.outputIndex, item });
      output[slot.outputIndex] = item;
      return;
    }
    if (customTools.has(wireName)) {
      /*
       * freeform：上游给的是 JSON 参数，客户端要裸正文。`input` 在 added 里
       * 是空串（真实 API 同款），正文靠 delta/done 送到 —— 一次给全即可，
       * 反正参数在桥这边已经攒完整了。
       */
      const input = customToolInput(slot.arguments);
      send('response.custom_tool_call_input.delta', {
        item_id: slot.id, output_index: slot.outputIndex, delta: input,
      });
      send('response.custom_tool_call_input.done', {
        item_id: slot.id, output_index: slot.outputIndex, input,
      });
      const item = {
        id: slot.id,
        type: 'custom_tool_call',
        status: 'completed',
        call_id: slot.callId,
        ...(() => {
          const parts = splitWireName(routes, wireName);
          return { name: parts.name, ...(parts.namespace ? { namespace: parts.namespace } : {}) };
        })(),
        input,
      };
      send('response.output_item.done', { output_index: slot.outputIndex, item });
      output[slot.outputIndex] = item;
      return;
    }
    const { name: emitName, namespace } = splitWireName(routes, wireName);
    // 无参函数调用的 arguments 必须是合法 JSON：done 事件与 item 两处用同一个规范化结果
    // （旧实现 done 发空串、item 发 '{}'，严格解析 done 事件的客户端会解析失败）
    const finalArgs = String(slot.arguments || '').trim() ? slot.arguments : '{}';
    send('response.function_call_arguments.done', {
      item_id: slot.id, output_index: slot.outputIndex, arguments: finalArgs,
    });
    const item = {
      id: slot.id,
      type: 'function_call',
      status: 'completed',
      call_id: slot.callId,
      name: emitName,
      ...(namespace ? { namespace } : {}),
      arguments: finalArgs,
    };
    send('response.output_item.done', { output_index: slot.outputIndex, item });
    output[slot.outputIndex] = item;
  };

  let finishReason = null;
  let usage = null;
  let streamError = null;
  let sawReasoning = false;
  /** 上游没回 usage 时的本地估算：累计正文与工具参数。 */
  let outText = '';
  let outArgs = '';
  const estInputTokens = Number(options.estInputTokens) || 0;
  /** 是否见过 `[DONE]`：与 finish_reason 一起作为"这一轮真的跑完了"的信号。 */
  let sawDone = false;
  const reader = up.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  try {
    for (;;) {
      if (backpressured) { await waitDrain(res); backpressured = false; }
      const { done, value } = await reader.read();
      if (!done) {
        buffer += decoder.decode(value, { stream: true });
      } else {
        // 冲掉解码器里可能残留的多字节字符
        buffer += decoder.decode();
        if (!buffer.trim()) break;
        /*
         * 上游/代理可能在最后一帧（finish_reason / usage / [DONE]）之后
         * **不发换行**就正常 close。原实现把这份 `buffer` 留着不解析，
         * 于是要么丢 usage，要么把已经完成的回答判成"流中断"。
         * 补一个换行，让它走下面同一套解析。
         */
        buffer += '\n';
      }
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('data:')) continue;
        const raw = line.slice(5).trim();
        if (!raw) continue;
        if (raw === '[DONE]') { sawDone = true; continue; }
        let j; try { j = JSON.parse(raw); } catch { continue; }
        if (j.usage) usage = j.usage;
        const choice = (j.choices || [])[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        const d = choice.delta || {};

        // 上游给的思维链：默认**刻意不往 Codex 发**（见上面 forwardReasoning 的说明），
        // 开了开关才按 reasoning 项转发。无论发不发都要记下"上游给了"，日志里要说。
        if (typeof d.reasoning_content === 'string' && d.reasoning_content) {
          sawReasoning = true;
          if (forwardReasoning) {
            const rs = openReasoning();
            rs.text += d.reasoning_content;
            send('response.reasoning_summary_text.delta', {
              item_id: rs.id, output_index: rs.outputIndex, summary_index: 0, delta: d.reasoning_content,
            });
          }
        }

        if (typeof d.content === 'string' && d.content) {
          if (!textSlot) {
            // 工具块先关掉，output_index 才能安全前进；reasoning 项也必须先关
            for (const s of toolSlots.values()) if (!s.closed) { s.closed = true; closeTool(s); }
            closeReasoning();
            outputIndex += 1;
            textSlot = { id: responsesId('msg'), outputIndex, text: '' };
            send('response.output_item.added', {
              output_index: outputIndex,
              item: { id: textSlot.id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
            });
            send('response.content_part.added', {
              item_id: textSlot.id,
              output_index: outputIndex,
              content_index: 0,
              part: { type: 'output_text', text: '', annotations: [] },
            });
          }
          textSlot.text += d.content;
          outText += d.content;
          send('response.output_text.delta', {
            item_id: textSlot.id, output_index: textSlot.outputIndex, content_index: 0, delta: d.content,
          });
        }

        for (const tc of d.tool_calls || []) {
          if (!tc) continue;
          /*
           * 省略 index 的工具分片：带新 id 的视为新调用开新槽（同 Anthropic / 非流式），
           * 旧实现一律落 0 号槽 → 多个并行调用的 name/arguments 被串在一起。
           */
          let upIdx = typeof tc.index === 'number' ? tc.index : null;
          if (upIdx === null) {
            const maxKey = toolSlots.size ? Math.max(...toolSlots.keys()) : -1;
            if (tc.id) {
              upIdx = null;
              for (const [idx, s] of toolSlots) {
                if (s && s.callId === tc.id) { upIdx = idx; break; }
              }
              if (upIdx === null) upIdx = maxKey + 1;
            } else {
              upIdx = maxKey >= 0 ? maxKey : 0;
            }
          }
          let slot = toolSlots.get(upIdx);
          if (!slot) {
            closeText(); // 文本块必须先关，索引才能前进
            closeReasoning();
            outputIndex += 1;
            slot = {
              id: responsesId('fc'),
              outputIndex,
              callId: tc.id || `call_${trace().slice(0, 20)}`,
              name: '',
              arguments: '',
              started: false,
              closed: false,
            };
            toolSlots.set(upIdx, slot);
            // 先不发 added：名字可能分片到达；且前面若有未收尾的工具块，
            // 现在宣告会让两个 item 同时打开（见 hasOpenEarlierTool）。
          }
          /*
           * ⚠️ **已收尾的块绝不能再接受 delta。**
           *
           * 文本块一开就会把当时所有工具块强制收尾（上面 `closeText()` 前那段
           * `s.closed = true; closeTool(s)`）—— 而 `closeTool` 会发出
           * `output_item.done` 并把 item 钉进 `output[slot.outputIndex]`。
           * 如果之后还有同一个 `index` 的 tool_calls 分片（上游在文本之后
           * 继续补参数、或把该 index 复用给下一个调用），原先这里**没有守卫**：
           *
           *   - 参数继续累加进那个**已经完成**的 slot，而发出去的 item 是收尾
           *     那一刻的快照 → 客户端拿到**被截断的 arguments**（实测
           *     `{"cmd":` 这种非法 JSON，工具直接执行失败）；
           *   - 该 index 若是被复用成**新的一次调用**，新调用的 name/arguments
           *     全部挂到旧 item 上，**永远不会成为 output item** —— 模型的工具
           *     调用凭空消失，而 `response.completed` 里少一次调用。
           *
           * Anthropic 那层刚修过同一类问题（那边允许多块同时打开，做法是让工具块
           * 各自独立）；**但 Responses 这条不能照搬**：Codex 按**顺序递增且互不
           * 重叠**的 `output_index` 解析 item（见上面 `closeText()` 那句
           * "工具块先关掉，output_index 才能安全前进"），所以这里保持"文本一开
           * 就收尾工具块"的行为，只补上守卫：宁可**显式丢弃**迟到的分片，
           * 也绝不让它污染一个已经交给客户端的 item。
           */
          if (slot.closed) continue;
          // 名字**累加**（与 Anthropic 层同款修复：首片写入 + `!slot.name` 守卫
          // 会让后续分片全被丢掉）
          if (tc.function?.name) slot.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string' && tc.function.arguments) {
            /*
             * 前面还有未收尾的工具块时**不 announce、也不发 delta**：只累积
             * 参数，等前一个 done 之后由收尾循环按 output_index 顺序补发。
             * 否则 Codex 会看到两个同时 active 的 output item。
             */
            const deferred = !slot.started && hasOpenEarlierTool(slot);
            if (!deferred) flushTool(slot);
            slot.arguments += tc.function.arguments;
            outArgs += tc.function.arguments;
            /*
             * custom（freeform）工具的参数是 JSON 外壳（`{"input":…}`），
             * 逐片转发出去只会让客户端看到乱码般的 JSON 片段 —— 它要的是
             * 裸正文，而正文要等参数攒完才拆得出来。所以这类块**不发** delta，
             * 收尾时一次性给 `custom_tool_call_input.done` + `output_item.done`。
             * `tool_search` 同理：它的 `arguments` 在 Codex 侧必须是**对象**，
             * 分片拼不出合法形状，也只在收尾给一次 `output_item.done`。
             */
            /*
             * 判据必须用**还原后的名字**（`restoreToolName`）。
             *
             * `customTools` / `TOOL_SEARCH_NAME` 都是**客户端原名**的集合；而
             * `slot.name` 累加的是**上游回显的名字**，长工具名在这里已经被
             * `bridgedToolName()` 改成 `wb_…_<hash>`（PR #31）。原先这行直接拿
             * `slot.name` 去查，于是超长 freeform 工具被当成普通工具 ——
             * 逐片发 `function_call_arguments.delta`，而客户端等的是
             * `custom_tool_call_input.delta`，整段参数被丢掉。
             * 同一个表达式的两半（has / !==）都要还原，缺一半仍会错。
             */
            const deltaWireName = restoreToolName(slot.name);
            if (!deferred && !customTools.has(deltaWireName) && deltaWireName !== TOOL_SEARCH_NAME) {
              send('response.function_call_arguments.delta', {
                item_id: slot.id, output_index: slot.outputIndex, delta: tc.function.arguments,
              });
            }
          }
        }
      }
    }
  } catch (e) {
    streamError = e;
    log('responses stream interrupted', e.message);
  }

  // 收尾：先关 reasoning 与文本，再按创建顺序逐个补发/收尾工具块。
  // 工具块的 added 必须在它自己的 done 之前、且不能早于前一个块的 done；
  // Map 的插入顺序就是 output_index 顺序，逐个 closeTool 天然满足。
  closeReasoning();
  closeText();
  for (const s of toolSlots.values()) if (!s.closed) { s.closed = true; closeTool(s); }

  /*
   * usage 缺失时的兜底：input 用请求估算，output 用本轮累计的正文 + 工具参数
   * 估算。Codex 的 usage 字段是必填，报 0 会让自动压缩永不触发。
   */
  const estOutput = estimateStructuredTokens(outText) + estimateStructuredTokens(outArgs);
  const usageForEnvelope = () => responsesUsage(usage, { input: estInputTokens, output: estOutput });
  const accountingUsage = usage || {
    prompt_tokens: estInputTokens,
    completion_tokens: estOutput,
    total_tokens: estInputTokens + estOutput,
  };

  if (sawReasoning && !forwardReasoning) {
    log('responses: upstream sent reasoning_content; it is not forwarded '
      + '(set WORKBUDDY_FORWARD_REASONING=1 to try forwarding it as a reasoning item; '
      + 'see docs/TROUBLESHOOTING.md)');
  }

  const finalOutput = output.filter(Boolean);
  const truncated = finishReason === 'length';
  /*
   * 干净半关同样要按失败处理：旧实现只在 `catch` 里设 `streamError`，
   * 上游"正常收尾但没有 finish_reason / [DONE]"时会发 `response.completed`。
   */
  // 与 chat / 非流式路径一致：已经吐出完整 tool_calls 后正常 EOF（无 finish_reason/[DONE]）算完成
  if (!streamError && !sawDone && !finishReason && toolSlots.size === 0 && !res.writableEnded) {
    streamError = new Error('upstream stream ended before completion (no finish_reason / [DONE])');
    log('responses stream ended without a completion signal, reporting as failure');
  }
  /*
   * ⚠️ **上游在流中途断掉时，绝不能发 `response.completed`。**
   *
   * `streamError` 非空表示上游连接在流中间断了（被掐 / 网络故障 / 上游超时），
   * 此时回答**已经截断在半句话上**。原来这里无条件发 `completed` + `end_turn:true`
   * → Codex 认为"回合正常结束" → 用户看到的就是**说话说一半突然停下**，
   * 而且不报错、不重试（它以为成功了）。
   *
   * 这与 `docs/TROUBLESHOOTING.md` 里记的"跑一半就断"是**两种不同成因**：
   * 那种是模型自己决定结束回合（`model_needs_follow_up=false`），
   * 这种是**传输层断了却被我们报成成功** —— 后者是桥的错，必须修。
   *
   * 正确的收尾：发 `response.failed`（Codex 认这个事件，会转成可读错误并按
   * `error.code` 决定要不要重试），让客户端知道这一轮**没跑完**。
   * `end_turn` 不给（失败响应没有"回合结束"语义）。
   */
  if (streamError && !res.writableEnded) {
    send('response.failed', {
      response: {
        ...envelope('failed'),
        output: finalOutput,
        output_text: responsesTextOf(finalOutput),
        usage: usageForEnvelope(),
        error: {
          type: 'upstream_error',
          code: 'server_error',
          message: `workbuddy-bridge: upstream stream interrupted before completion: ${streamError.message}`,
        },
      },
    });
    res.end();
    return { finishReason, usage: accountingUsage, streamError };
  }

  /*
   * ⚠️ `response.incomplete` 的 `reason` **只能是 `"interrupted"`**。
   *
   * Codex 的解析器（`codex-rs/codex-api/src/sse/responses.rs`：
   *   let interrupted = kind == "response.incomplete";
   *   if reason == "content_filter" { return Err(ContentFilter); }
   *   if reason != "interrupted" {
   *       return Err(ApiError::Stream("Incomplete response returned, reason: {reason}"));
   *   }
   * ）**会把任何别的 reason 当成流损坏并中断整轮**。
   *
   * 我们原来发的是 `"max_output_tokens"`（照 OpenAI 官方文档写的）—— 结果
   * 上游一旦因 max_tokens 截断，用户看到的不是「回答被截断」，而是整轮报错。
   * 实测（本机 glm-5.3 + max_output_tokens:16）确认了这条。
   *
   * 真实 OpenAI 在「被中断」时用的也是 `interrupted`；`max_output_tokens` 那种
   * 语义在这里**没有客户端认**，所以只能映射成 `interrupted`。
   * 另：官方 `responses.rs` 在 interrupted 分支里把 `end_turn` 强制成 `Some(false)`，
   * 我们两边都显式带上 `end_turn`（completed 为 `true`）。
   */
  send(truncated ? 'response.incomplete' : 'response.completed', {
    response: {
      ...envelope(truncated ? 'incomplete' : 'completed'),
      output: finalOutput,
      output_text: responsesTextOf(finalOutput),
      usage: usageForEnvelope(),
      end_turn: !truncated,
      ...(truncated ? { incomplete_details: { reason: 'interrupted' } } : {}),
    },
  });
  res.end();
  return { finishReason, usage: accountingUsage, streamError };
}

// ── Usage accounting (local only) ────────────────────────────────────────
/**
 * 本地请求账本（`bridge/usage.jsonl`）。**只记元数据，从不记对话内容**：
 * 时间、模型、是否流式、耗时、token 数、扣分；失败时记状态码与错误码。
 *
 * 成功与失败写同一个文件，靠 `ok` 区分——旧记录没有该字段，一律按成功处理。
 * 把失败也记下来是必要的：否则「某个模型调不通」在控制台上完全不可见，
 * 只能去翻原始日志。
 *
 * 上限 MAX_USAGE_LINES 条，超出后截断保留最近一半，避免文件无限增长。
 */
const MAX_USAGE_LINES = 2000;
let usageLines = null;
/*
 * 解析结果与聚合结果缓存（避免 /v1/usage 每次轮询都重新 JSON.parse 2000 行 + 重算）：
 *   · usageRowsCache 随镜像任何变化（落盘追加 / 截断 / 外部重载 / 清空）失效；
 *   · usageSummaryCache 以「代数 + days + 是否小时视图 + 桶锚点」为键，
 *     同一整点/同一本地日内的重复轮询直接命中。
 */
let usageRowsCache = null;
let usageRowsGeneration = 0;
let usageSummaryCache = { key: '', value: null };
/**
 * 上次与账本文件同步后的**指纹**（字节数 + mtimeMs），用来发现「文件被外部改动」。
 *
 * 为什么不能只用字节数比大小：镜像可能是空的（`usageBytes === 0`，例如外部刚把
 * 文件删掉、或进程还没记过任何账），这时 `size < usageBytes` 恒为 false ——
 * 于是外部随后写进来的**任何**文件都不会触发重载，镜像会永久性地读成空。
 * 实测这条在「删除文件 → 外部写入新账本」的序列里会真实发生（D4-E7）。
 * 带上 mtime 后，"外部换了个文件" 与 "我们自己刚追加过" 就能区分开。
 */
let usageBytes = 0;
let usageMtimeMs = -1;
/** 账本位置：运行期数据目录，可用 `WORKBUDDY_USAGE_FILE` 覆盖。 */
let usageMigrated = false;
function usageFile() {
  if (process.env.WORKBUDDY_USAGE_FILE) return process.env.WORKBUDDY_USAGE_FILE;
  const target = join(RUNTIME_DATA_DIR, 'usage.jsonl');
  if (!usageMigrated) {
    usageMigrated = true;
    // 旧版账本在 bridge/ 脚本目录；升级后第一次启动复制过去。只复制不删除。
    if (!existsSync(target)) {
      const legacy = join(dirname(fileURLToPath(import.meta.url)), 'usage.jsonl');
      if (existsSync(legacy) && legacy !== target) {
        try {
          mkdirSync(dirname(target), { recursive: true });
          copyFileSync(legacy, target);
          log('usage ledger migrated to runtime data dir');
        } catch { /* 迁移失败就起一份新账本；不阻塞请求 */ }
      }
    }
  }
  return target;
}

/** 读文件指纹；文件不存在时返回 { size: 0, mtimeMs: -1 }。 */
function usageStat(file) {
  try {
    const st = statSync(file);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return { size: 0, mtimeMs: -1 };
  }
}

function loadUsageLines(file) {
  const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
  usageLines = text.split('\n').filter(Boolean);
  usageBytes = Buffer.byteLength(text);
  usageMtimeMs = usageStat(file).mtimeMs;
  usageRowsCache = null;
  usageRowsGeneration += 1;
}

/**
 * 错误摘要：单行、截断。
 *
 * 上游的错误消息是协议层的（`code` + 一句说明），**不含用户输入**；这里再截一刀
 * 防止异常里夹带整段 HTML（APISIX 的 401 就是一大段 HTML）。
 */
function shortError(text, limit = 160) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/**
 * 确保内存镜像与文件一致，必要时重新加载。
 *
 * 抽成独立函数是因为它现在有**两个**调用方：`recordRequest`（写之前要确认
 * 镜像没被外部清空）和 `readUsageRows`（读之前同样要确认）。这段判断是语义
 * 核心，复制成两份迟早会分叉。
 *
 * **判据：文件指纹与上次同步时不一致就重载。** 指纹 = 字节数 + mtimeMs。
 *
 * 演进过程（两次都栽在"只比大小"上，记下来免得再犯）：
 *   - 最初只判 `size < usageBytes`。这能覆盖「清空账本」（0 字节）与「截断」，
 *     但**镜像为空时失效**：`usageBytes === 0` 意味着 `size < 0` 恒为 false，
 *     外部此后写的任何文件都不会被看到。实测 D4-E7 就是这样读成空账本的
 *     （外部删除文件 → 换入一个非空文件 → 桥永远读 0 条），而 HEAD 的全量
 *     重读没有这个问题。
 *   - 补 `mtimeMs < usageMtimeMs` 也没救：外部**新写**的文件 mtime 只会变大。
 *
 * 所以改成「指纹不等就重载」。这样「删除→重建」「换成另一个文件」「清空」
 * 全都能覆盖，代价只是我们自己每次 append 后要刷新一次指纹
 * （见 recordRequest 末尾），否则会把自己的写入误判成外部改动、白重载一次。
 *
 * `usageLines === null`（进程刚起，一次请求都还没记过）也走这里初始化：
 * 这正是 D4 之前缺失的路径 —— 冷启动后第一个 `/v1/usage` 请求读不到内存副本，
 * 只能回磁盘，改成镜像优先之后必须有地方把它建起来。
 */
function syncUsageMirror(file) {
  if (usageLines === null) {
    loadUsageLines(file);
    return;
  }
  const { size, mtimeMs } = usageStat(file);
  if (size !== usageBytes || mtimeMs !== usageMtimeMs) loadUsageLines(file);
}

/**
 * 失败归因：把上游状态码/错误码/文案收敛成有限类别。
 *
 * 这不是为了好看，而是为了决定“要不要重试”。11128/403/额度耗尽重试多少次
 * 都不会变，而 429/5xx/流中断值得退避重试；面板必须能一眼分开。
 */
function classifyFailure(entry) {
  const status = Number(entry?.status) || 0;
  const errorText = String(entry?.error || '');
  const hay = `${entry?.code ?? ''} ${errorText}`;
  if (entry?.channelRejected === true) {
    return { failureKind: 'channel', retryable: false, failureAction: 'diagnose' };
  }
  // 11148 / 断流有独立处置，先于通用分类保留原语义。
  if (Number(entry?.code) === 11148 || /11148|tool calls and tool results/i.test(hay)) {
    return { failureKind: 'tool_history', retryable: false, failureAction: 'new-session' };
  }
  if (/stream ended|stream interrupted|no finish_reason|no parseable SSE|EMPTY_RESPONSE|no parseable SSE data/i.test(hay)) {
    return { failureKind: 'stream', retryable: true, failureAction: 'retry' };
  }
  const verdict = classifyUpstreamFailure({
    status,
    parsed: { code: entry?.code, msg: errorText },
    text: hay,
  });
  const map = {
    quota: ['quota', 'wait-reset'],
    model_busy: ['model_busy', 'switch-model'],
    model_quota: ['model_quota', 'switch-model'],
    account_restricted: ['account_restricted', 'switch-account'],
    policy_blocked: ['policy', 'adjust-content'],
    queue: ['queue', 'wait-queue'],
    context_overflow: ['context', 'compact-context'],
    model_not_found: ['model_not_found', 'switch-model'],
    session_dead: ['auth', 'relogin'],
    channel: ['channel', 'diagnose'],
    parameter: ['parameter', verdict.action],
    server: ['upstream', 'retry'],
    rate_limit: ['rate_limit', verdict.resetAt ? 'wait-reset' : 'backoff'],
    client: ['request', 'fix-request'],
    network: ['stream', 'retry'],
    auth: ['auth', 'relogin'],
    account: ['account', 'check-account'],
    unknown: ['unknown', 'diagnose'],
  };
  const [failureKind, failureAction] = map[verdict.kind] || map.unknown;
  return { failureKind, retryable: verdict.retryable, failureAction };
}

function recordRequest(entry) {
  try {
    // 调用方归因（B2 凭据分层）： ALS 里带着本次请求的 client id（local 或
    // key 哈希前 8 位）—— 桥不可用时静默跳过，不影响记账主流程。
    const client = requestScope.getStore()?.client;
    if (client) entry = { ...entry, client };
    // 工具历史修复计数：只记数字，便于面板回答“这次为什么被修过”。
    const toolRepair = requestScope.getStore()?.toolRepair;
    if (toolRepair) entry = { ...entry, toolRepair };
    const imageOmitted = requestScope.getStore()?.imageOmitted;
    if (imageOmitted) entry = { ...entry, imageOmitted };
    // 面板「体检」是主动探测，失败是预期结果之一；单独标记，避免计入待办。
    if (requestScope.getStore()?.probe === true) entry = { ...entry, probe: true };
    // 记录实际服务该次请求的账号 uid（协同多号调度 & 账实核对用）。
    const uid = requestScope.getStore()?.uid;
    if (uid && !entry.uid) entry = { ...entry, uid: String(uid) };
    /*
     * 学习该模型的上游是否回报 credit：回报过的模型后续不再做余额差采样；
     * 缺 credit 的成功请求把该模型拉回 sample 窗口（余额差兜底只在真需要时付费）。
     */
    if (entry.probe !== true && entry.kind === undefined && typeof entry.model === 'string' && entry.model) {
      noteCreditOutcome(entry.model, {
        ok: entry.ok !== false,
        hasCredit: typeof entry.credit === 'number' && entry.creditSource !== 'balance-delta',
      });
    }
    /*
     * 失败原文在**写入侧**就压平并截断。
     *
     * 上游的错误体常常是一整段 HTML（网关 401/502 页面），动辄几 KB 且带换行。
     * 账本是一行一条 JSON 的 jsonl：原文里的 `\n` 会被 JSON.stringify 转义成
     * `\\n` 尚可，但**整段 HTML 灌进去**会让单行膨胀到几 KB，控制台「最近请求」
     * 与 CSV 导出都会被撑爆，而且真正有用的信息（状态码 + 头几个字）被淹没。
     *
     * 放在这里而不是每个调用点：调用点有十来处，漏一处就是一个新的漏口。
     * 读取侧（recentRequests / summary）的 shortError 保留 —— 那是给**历史
     * 账本**兜底的，老文件里已经存着未截断的原文。
     */
    /*
     * 额度上限（6004/14018）的重置时刻在原文**尾部**：先解析再截断，
     * 否则 160 字的上限可能把时间戳切掉，面板只能显示“上游未给出时刻”。
     */
    if (entry.ok === false && typeof entry.error === 'string') {
      const resetAt = parseQuotaResetAt(entry.error);
      if (resetAt) entry = { ...entry, quotaResetAt: new Date(resetAt).toISOString() };
    }
    if (typeof entry.error === 'string') entry = { ...entry, error: shortError(entry.error) };
    if (entry.ok === false && !entry.failureKind) {
      entry = { ...entry, ...classifyFailure(entry) };
    }
    const file = usageFile();
    // 账本目录可能还不存在（首次运行/自定义 WORKBUDDY_USAGE_FILE）：不先建目录，
    // appendFileSync 会 ENOENT，而这里 catch 掉就变成"内存有、磁盘没有"。
    mkdirSync(dirname(file), { recursive: true });
    syncUsageMirror(file);

    const line = JSON.stringify({ t: Date.now(), ...entry });
    usageLines.push(line);
    usageRowsCache = null;
    usageRowsGeneration += 1;
    if (usageLines.length > MAX_USAGE_LINES) {
      usageLines = usageLines.slice(-Math.floor(MAX_USAGE_LINES / 2));
      const text = `${usageLines.join('\n')}\n`;
      /*
       * **原子替换**：先写临时文件再 rename，不直接覆盖账本。
       *
       * 截断是「重写整份文件」，用 `writeFileSync(file, ...)` 的话，进程正好
       * 在这时被杀 / 断电就会留下半份文件 —— 丢的是**用户自己的用量历史**，
       * 而项目里没有第二份副本。同目录内 rename 是原子的（Windows 上也是），
       * 崩在任何一步都不会破坏原文件。
       *
       * 这也是项目自己的标准：`lib/dsh.mjs` 写 dsh 配置是先备份再写。
       * 账本这份数据比配置更没有第二份副本，不该比它更随意。
       */
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, text);
      renameSync(tmp, file);
      usageBytes = Buffer.byteLength(text);
    } else {
      appendFileSync(file, `${line}\n`);
      usageBytes += Buffer.byteLength(`${line}\n`);
    }
    // 我们自己刚写过，指纹要跟上：否则下一次 syncUsageMirror 会把自己的写入
    // 当成「外部改动」而白重载一次（虽然结果正确，纯属浪费一次全文件解析）。
    usageMtimeMs = usageStat(file).mtimeMs;
  } catch (e) {
    log('usage record failed', e.message); // 记账失败绝不影响请求
  }
}

/** 清空账本：文件与进程内副本一起重置（DELETE /v1/usage）。 */
function resetUsageLedger() {
  const file = usageFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, '');
  usageLines = [];
  usageBytes = 0;
  usageMtimeMs = usageStat(file).mtimeMs;
  usageRowsCache = null;
  usageRowsGeneration += 1;
}

// ── 配额快照（账实核对用）────────────────────────────────────────────────
/**
 * 余额积分只在 `/v1/quota` 成功时取得到；把它按小时留一份快照，页面才能
 * 回答“本地账本合计”和“账号余额变化”对不对得上。只存数字与套餐名，
 * 不存任何对话内容；默认最多每小时一条，避免把轮询写成大文件。
 */
const QUOTA_SNAPSHOT_INTERVAL_MS = numEnv('WORKBUDDY_QUOTA_SNAPSHOT_MS', 3600000, { min: 0 });
const QUOTA_HISTORY_MAX_LINES = 4000;
/*
 * 按**账号**分别节流：旧实现是单一全局槽 `{at, account}`，`/v1/quota/all` 依次
 * 查 A、B 再回来时每个号都"和上一个不同"→ 每次轮询每个号都写一行，1 小时节流形同虚设。
 */
const lastQuotaSnapshot = new Map(); // account → 上次成功写入的时间戳
/**
 * 账号池排序用的余额快照（仅内存）：key = `<region>:<uid>`，值 = `{ total, packages, at }`。
 * `fetchQuota()` 每成功读到一次就更新；`/v1/quota/all` 会顺带把每个账号都刷一遍，
 * 因此打开过控制台后，池内候选的排序就能按「临期积分优先 → 余额 → 到期时间」工作。
 */
const poolQuotaSnapshots = new Map();
function quotaHistoryFile() {
  return process.env.WORKBUDDY_QUOTA_HISTORY_FILE
    || join(RUNTIME_DATA_DIR, 'quota-history.jsonl');
}
function recordQuotaSnapshot(quota, auth) {
  const account = auth?.userId || auth?.uid || '';
  const now = Date.now();
  // 池排序快照不节流也不落盘：每次成功读到余额都刷新，供同请求换号时排序使用。
  if (account && quota && typeof quota.total === 'number' && Number.isFinite(quota.total)) {
    try {
      const region = upstreamRegion(auth) === 'intl' ? 'global' : 'cn';
      poolQuotaSnapshots.set(accountHealthKey(region, account), {
        total: quota.total,
        packages: Array.isArray(quota.packages) ? quota.packages : [],
        at: now,
      });
    } catch { /* 排序快照失败不影响余额查询 */ }
  }
  /*
   * 不限量账号（total < 0）没有可比较的余额数字。把 -1 写进历史，
   * 用量页的「账实核对」会拿 -1 当余额，算出一个虚假的差额。
   */
  if (!quota || typeof quota.total !== 'number' || quota.total < 0) return;
  if (now - (lastQuotaSnapshot.get(account) || 0) < QUOTA_SNAPSHOT_INTERVAL_MS) return;
  const file = quotaHistoryFile();
  const line = JSON.stringify({
    t: now,
    account,
    total: quota.total,
    packages: (quota.packages || []).map((p) => ({
      name: p.name, remain: p.remain, size: p.size, monthly: p.monthly, expiresAt: p.expiresAt || '',
    })),
  });
  try {
    mkdirSync(dirname(file), { recursive: true });
    const before = existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
    if (before.length >= QUOTA_HISTORY_MAX_LINES) {
      const tmp = `${file}.tmp`;
      writeFileSync(tmp, `${before.slice(-Math.floor(QUOTA_HISTORY_MAX_LINES / 2)).join('\n')}\n${line}\n`);
      renameSync(tmp, file);
    } else {
      appendFileSync(file, `${line}\n`);
    }
    // 写入成功后才推进节流时间（写入失败不能白白吃掉这一小时）
    lastQuotaSnapshot.set(account, now);
    log('quota snapshot', quota.total);
  } catch (e) {
    log('quota snapshot failed', e.message); // 快照失败绝不影响余额查询
  }
}
/*
 * 快照历史的解析缓存：文件指纹（字节数 + mtimeMs）不变就复用已解析的行。
 *
 * `/v1/quota` 每次都会拼上最近 7 天的快照历史；真实账本 3000+ 行 / 2.6MB 时
 * 每请求重新 readFile + 逐行 JSON.parse 实测 ~14ms，而面板/控制台是轮询读取。
 * 语义与 readUsageRows 的镜像一致：文件被追加、改写、截断或删除，指纹变化即重读。
 */
let quotaHistoryCache = { file: '', size: -1, mtimeMs: -1, rows: [] };

function quotaHistoryStat(file) {
  try {
    const st = statSync(file);
    return { size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  }
}

function readQuotaHistoryRows(file) {
  const st = quotaHistoryStat(file);
  if (!st) {
    if (quotaHistoryCache.file === file) quotaHistoryCache = { file: '', size: -1, mtimeMs: -1, rows: [] };
    return [];
  }
  if (quotaHistoryCache.file === file
    && quotaHistoryCache.size === st.size
    && quotaHistoryCache.mtimeMs === st.mtimeMs) {
    return quotaHistoryCache.rows;
  }
  let rows = [];
  try {
    rows = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter((row) => row && typeof row.t === 'number');
  } catch {
    rows = [];
  }
  quotaHistoryCache = { file, size: st.size, mtimeMs: st.mtimeMs, rows };
  return rows;
}

function readQuotaHistory(days = 7) {
  const since = Date.now() - Math.max(1, Math.min(Number(days) || 7, 90)) * 86400000;
  try {
    const file = quotaHistoryFile();
    return readQuotaHistoryRows(file).filter((row) => row.t >= since);
  } catch {
    return [];
  }
}

/**
 * 读账本原始行（解析失败的行直接跳过）。
 *
 * 优先用内存镜像（`usageLines`），不再每次 `readFileSync` 全文件 + 逐行
 * `JSON.parse`：这个函数被 `/v1/usage` 与 `/v1/requests` 调用，而控制台每 20 秒
 * 轮询一次、插件面板也按 interval 拉 —— 每次重读磁盘并解析 2000 行 JSON，
 * 纯属把事件循环堵上一段，而进程里本来就有一份同步的副本。
 *
 * 镜像里的行是**写入时的原样字符串**（`recordRequest` 只 push 不重排），所以
 * 解析结果与直接读文件**逐字节等价**；输出结构因此完全不变。
 *
 * 保留的唯一磁盘访问是 `syncUsageMirror` 里的 `statSync` —— 它撑住「外部清空
 * 账本」的语义，删掉就会让已清掉的历史被下一次整块重写带回来。
 */
function readUsageRows() {
  try {
    syncUsageMirror(usageFile());
    if (usageRowsCache) return usageRowsCache;
    usageRowsCache = usageLines
      .map((line) => { try { return JSON.parse(line); } catch { return null; } })
      .filter((r) => r && typeof r.t === 'number');
    return usageRowsCache;
  } catch {
    return [];
  }
}

/** 本地未携带正确令牌触发的 401（空模型、0ms）：单独统计，不污染上游模型失败率。 */
function isLocalAuthReject(r) {
  if (!r || r.ok !== false) return false;
  if (r.localAuth === true) return true;
  return !r.model && Number(r.status) === 401 && /client not identified|bad or missing token/i.test(String(r.error || ''));
}

/** 过滤掉未采集到有效 token 且余差为 0 的未确认 balance-delta 行，防止假 0 拉低每千 token / 均耗统计。 */
function isConfirmedCreditRow(r) {
  if (!r || typeof r.credit !== 'number' || !Number.isFinite(r.credit) || r.credit < 0) return false;
  if (r.creditSource === 'balance-delta' && r.credit === 0 && (Number(r.promptTokens) || 0) === 0 && (Number(r.completionTokens) || 0) === 0) {
    return false;
  }
  return true;
}

/**
 * 最近请求明细（新的在前）。
 *
 * 只回元数据白名单字段——**不回请求体、不回消息内容**，即使账本里将来多写了字段
 * 也不会泄漏出去。
 */
function recentRequests(limit = 50) {
  /*
   * 只解析尾部：`readUsageRows()` 会把整本账（可能上万行）全部 JSON.parse，
   * 而聊天页每 15 秒、请求页每 5 秒都只要最新 N 条。从尾部往前凑够 limit
   * 就停；解析失败的行和坏行跳过，语义与 readUsageRows 的过滤一致。
   */
  let rows = [];
  try {
    syncUsageMirror(usageFile());
    rows = [];
    for (let i = usageLines.length - 1; i >= 0 && rows.length < limit; i -= 1) {
      try {
        const r = JSON.parse(usageLines[i]);
        if (r && typeof r.t === 'number') rows.push(r);
      } catch { /* 坏行跳过 */ }
    }
  } catch {
    rows = [];
  }
  return rows.map((r) => ({
    t: r.t,
    model: r.model || '',
    ...(r.kind === 'search' || r.kind === 'video' || r.kind === 'image' ? { kind: r.kind } : {}),
    ...(r.probe === true ? { probe: true } : {}),
    ...(typeof r.uid === 'string' && r.uid ? { uid: r.uid } : {}),
    ...(isLocalAuthReject(r) ? { localAuth: true } : {}),
    stream: r.stream === true,
    ms: Number(r.ms) || 0,
    ok: r.ok !== false,
    ...(r.ok === false
      ? { status: Number(r.status) || 0, code: r.code ?? null, error: shortError(r.error) }
      : {}),
    ...(typeof r.promptTokens === 'number' ? { promptTokens: r.promptTokens } : {}),
    ...(typeof r.completionTokens === 'number' ? { completionTokens: r.completionTokens } : {}),
    // 缓存命中量：上游不一定回报，缺字段就不写 0（0 是“确实未命中”）。
    ...(typeof r.cachedTokens === 'number' ? { cachedTokens: r.cachedTokens } : {}),
    ...(typeof r.cacheMissTokens === 'number' ? { cacheMissTokens: r.cacheMissTokens } : {}),
    ...(r.toolRepair && typeof r.toolRepair === 'object' ? { toolRepair: r.toolRepair } : {}),
    ...(typeof r.imageOmitted === 'number' ? { imageOmitted: r.imageOmitted } : {}),
    ...(typeof r.channelRejected === 'boolean' ? { channelRejected: r.channelRejected } : {}),
    ...(typeof r.channelAttempts === 'number' ? { channelAttempts: r.channelAttempts } : {}),
    ...(typeof r.clue === 'string' && r.clue ? { clue: r.clue } : {}),
    ...(typeof r.failureKind === 'string' ? { failureKind: r.failureKind } : {}),
    ...(typeof r.retryable === 'boolean' ? { retryable: r.retryable } : {}),
    ...(typeof r.failureAction === 'string' ? { failureAction: r.failureAction } : {}),
    // 额度上限（6004/14018）的重置时刻：写入侧解析后存进账本，读取侧要透出去才不是死字段
    ...(typeof r.quotaResetAt === 'string' && r.quotaResetAt ? { quotaResetAt: r.quotaResetAt } : {}),
    ...(typeof r.credit === 'number' ? { credit: r.credit } : {}),
    ...(typeof r.creditSource === 'string' && r.creditSource ? { creditSource: r.creditSource } : {}),
    // 生成类（视频/图片）的**估算**消耗：提交前后账号余额差。上游不回报单次积分，
    // 这个值可能为 null（余额没变化/读不到），调用方必须当“参考值”而非账单。
    ...(typeof r.creditEstimate === 'number' ? { creditEstimate: r.creditEstimate } : {}),
    // 诊断用的两个时延拆分：桥前置处理 vs 上游首个字节（不含内容解析耗时）。
    // 面板/控制台用它回答"慢在桥还是慢在上游"，账本里可能没有（旧记录 / 非流式）。
    ...(typeof r.overheadMs === 'number' ? { overheadMs: r.overheadMs } : {}),
    ...(typeof r.ttfbMs === 'number' ? { ttfbMs: r.ttfbMs } : {}),
    ...(typeof r.fallback === 'string' ? { fallback: r.fallback } : {}),
    ...(typeof r.fallbackOk === 'boolean' ? { fallbackOk: r.fallbackOk } : {}),
  }));
}

/**
 * 本地日期 `YYYY-MM-DD`。
 *
 * 必须与页面其它地方（「最近请求」用 getHours() 显示本地时间）同一时区口径。
 * `toISOString().slice(0,10)` 取的是 **UTC 日期**，UTC+8 下凌晨 00:00–07:59 的
 * 调用会被记进前一天，趋势图看起来「少了一天、多了一天」。
 */
function localDay(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** 本地时区的小时键 `YYYY-MM-DD HH`。与 localDay() 同一套补零规则，**不用 UTC**——
 *  否则页面上的「今天 13 时」会和用户墙上时钟错位。 */
function localHour(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}`;
}

/** 汇总用量：总数、按模型、按天（本地日期）、按小时（可选），外加失败统计（失败不计入 token / 扣分）。 */
function summarizeUsage(days = 7, opts = {}) {
  // 小时桶只在显式要求时才算：7/30 天视图用不到，白算 24 个桶没意义。
  const wantHours = opts.hours === true;

  /*
   * 两种视图都要**对齐桶边界**，否则最旧的桶只统计半截，图上的合计与 total
   * 对不上（「图上的每个数字都能在面板里对上」是硬要求）：
   *   - 小时视图：当前整点往前推 23 小时，共 24 个整点桶；
   *   - 天视图：本地零点往前推 days-1 天。原先用 `now - days*24h`，只要当前
   *     时间过了零点，窗口就会多出"前天"的半截（days=7 实际 8 个桶），
   *     days=1 时更明显：total 含昨天尾巴，图上只有今天。
   */
  const hourAnchor = (() => { const a = new Date(); a.setMinutes(0, 0, 0); return a.getTime(); })();
  const dayAnchor = (() => {
    const a = new Date();
    a.setHours(0, 0, 0, 0);
    a.setDate(a.getDate() - (Math.max(1, Math.min(Number(days) || 7, 90)) - 1));
    return a.getTime();
  })();
  const since = wantHours ? hourAnchor - 23 * 3600000 : dayAnchor;

  // 先跟磁盘指纹对齐（一次 statSync）：外部清空/改写账本仍即时生效；内容没变就直接复用上次聚合结果。
  try { syncUsageMirror(usageFile()); } catch { /* readUsageRows 会兜底 */ }
  const summaryKey = `${usageRowsGeneration}|${days}|${wantHours ? 1 : 0}|${wantHours ? hourAnchor : dayAnchor}`;
  if (usageSummaryCache.key === summaryKey) return usageSummaryCache.value;

  const rows = readUsageRows();

  const byModel = new Map();
  const byDay = new Map();
  const byHour = wantHours ? new Map() : null;
  const failures = [];
  const failureByModel = new Map();
  // creditCalls 单独计数：上游**并非每次**都回报 credit。不区分「回报了 0」和
  // 「没回报」的话，两者在页面上只能显示成同一个「—」，看起来像统计坏了。
  // 另外上游是**两位小数**量化，几十 token 的小请求真实扣分就是 0.00——
  // 那是「这次没扣到」，不是「没数据」。
  // searches / searchFailed 与模型调用分开：搜索不消耗模型 tokens/积分，
  // 混进 calls 会让「调用次数」和平均耗时对不上模型账。
  // videos / videoFailed 同理：视频提交按次计费，但不回报 token；单独一列，
  // 才能和模型调用、网页搜索放在同一张账本里而不互相污染。
  // images / imageFailed 与视频同构：图片提交也不回报 token/积分。
  let total = {
    calls: 0, promptTokens: 0, completionTokens: 0, ms: 0,
    credit: 0, creditCalls: 0,
    upstreamCredit: 0, upstreamCreditCalls: 0, deltaCredit: 0, deltaCreditCalls: 0,
    failed: 0, localAuthFailed: 0, probeCalls: 0, probeCredit: 0,
    searches: 0, searchFailed: 0,
    videos: 0, videoFailed: 0, images: 0, imageFailed: 0,
    failureKinds: {},
    // 生成类的估算积分（提交前后余额差）。Known 表示有多少次采到了差值；
    // 0 次时界面要显示「—」而不是 0，避免把“没测到”说成“没花钱”。
    videoCredit: 0, videoCreditKnown: 0, imageCredit: 0, imageCreditKnown: 0,
    // 提示缓存：上游回报了才计数。cacheKnownCalls 区分「没命中」与「没回报」，
    // cacheKnownPromptTokens 避免没报缓存的模型拉低命中率分母。
    cachedTokens: 0, cacheMissTokens: 0, cacheKnownCalls: 0, cacheKnownPromptTokens: 0, cacheHitRate: null,
  };

  const ensureDay = (ts) => {
    const day = localDay(ts);
    let bucket = byDay.get(day);
    if (!bucket) {
      bucket = {
        day, calls: 0, promptTokens: 0, completionTokens: 0, credit: 0, creditCalls: 0,
        searches: 0, searchFailed: 0, videos: 0, videoFailed: 0,
        images: 0, imageFailed: 0, failed: 0, byModel: new Map(),
      };
      byDay.set(day, bucket);
    }
    return bucket;
  };
  const ensureHour = (ts) => {
    if (!byHour) return null;
    const key = localHour(ts);
    let bucket = byHour.get(key);
    if (!bucket) {
      bucket = {
        key, calls: 0, promptTokens: 0, completionTokens: 0, credit: 0, creditCalls: 0,
        searches: 0, searchFailed: 0, videos: 0, videoFailed: 0,
        images: 0, imageFailed: 0, failed: 0, byModel: new Map(),
      };
      byHour.set(key, bucket);
    }
    return bucket;
  };
  // 老账本没有 kind；model=web-search 是 v1.9.4 起的稳定标记。
  const isSearchRow = (row) => row.kind === 'search' || row.model === 'web-search';
  const isVideoRow = (row) => row.kind === 'video';
  const isImageRow = (row) => row.kind === 'image';

  for (const r of rows) {
    if (r.t < since) continue;
    const isSearch = isSearchRow(r);
    const isVideo = isVideoRow(r);
    const isImage = isImageRow(r);
    // 体检请求（成功与失败）均属主动探测，单独计数，不混入真实用户用量、延迟与成功率。
    if (r.probe === true) {
      total.probeCalls += 1;
      if (isConfirmedCreditRow(r)) total.probeCredit += r.credit;
      continue;
    }

    // 失败的请求单独归类：本地缺令牌/错令牌 401 单列 localAuthFailed，不把模型可用率拉红
    if (r.ok === false) {
      if (isLocalAuthReject(r)) {
        total.localAuthFailed += 1;
        continue;
      }
      if (isVideo) total.videoFailed += 1;
      else if (isImage) total.imageFailed += 1;
      else if (isSearch) total.searchFailed += 1;
      else total.failed += 1;
      const failureKind = r.failureKind || 'unknown';
      total.failureKinds[failureKind] = (total.failureKinds[failureKind] || 0) + 1;
      failures.push({
        t: r.t,
        model: r.model || '',
        stream: r.stream === true,
        ms: Number(r.ms) || 0,
        status: Number(r.status) || 0,
        code: r.code ?? null,
        error: shortError(r.error),
        kind: isVideo ? 'video' : (isImage ? 'image' : (isSearch ? 'search' : 'call')),
        failureKind,
        retryable: r.retryable === true,
        ...(typeof r.failureAction === 'string' ? { failureAction: r.failureAction } : {}),
      });
      const failModel = r.model || '(unknown)';
      // `models` 保持“成功调用过的模型”这一既有契约（D4）；失败单独放
      // `failureByModel`，否则图片/视频/搜索的失败会把模型排行污染成
      // image / video / web-search（回归用例已钉住）。
      const fm = failureByModel.get(failModel) || { model: failModel, failed: 0, byKind: {} };
      fm.failed += 1;
      fm.byKind[failureKind] = (fm.byKind[failureKind] || 0) + 1;
      failureByModel.set(failModel, fm);
      /*
       * 失败计数先记在 failureByModel，循环结束后再并进"有成功调用的模型"。
       * 不能在这里按 byModel 是否已有桶累加：账本顺序不保证先成功后失败，
       * 失败早于成功的模型会显示 0 failed（成功率虚高）。也不能为只有失败的
       * 模型新建桶 —— `models[]` 的契约是"成功模型排行"，失败模型另有
       * `failureByModel`（媒体/搜索也不该混进这张表）。
       */
      const failDay = ensureDay(r.t);
      failDay.failed = (failDay.failed || 0) + 1;
      const failHour = ensureHour(r.t);
      if (failHour) failHour.failed = (failHour.failed || 0) + 1;
      if (isVideo) {
        ensureDay(r.t).videoFailed += 1;
        const h = ensureHour(r.t);
        if (h) h.videoFailed += 1;
      } else if (isImage) {
        ensureDay(r.t).imageFailed += 1;
        const h = ensureHour(r.t);
        if (h) h.imageFailed += 1;
      } else if (isSearch) {
        ensureDay(r.t).searchFailed += 1;
        const h = ensureHour(r.t);
        if (h) h.searchFailed += 1;
      }
      continue;
    }

    if (isVideo) {
      total.videos += 1;
      if (typeof r.creditEstimate === 'number') {
        total.videoCredit += r.creditEstimate;
        total.videoCreditKnown += 1;
      }
      ensureDay(r.t).videos += 1;
      const h = ensureHour(r.t);
      if (h) h.videos += 1;
      continue;
    }

    if (isImage) {
      total.images += 1;
      if (typeof r.creditEstimate === 'number') {
        total.imageCredit += r.creditEstimate;
        total.imageCreditKnown += 1;
      }
      ensureDay(r.t).images += 1;
      const h = ensureHour(r.t);
      if (h) h.images += 1;
      continue;
    }

    if (isSearch) {
      total.searches += 1;
      ensureDay(r.t).searches += 1;
      const h = ensureHour(r.t);
      if (h) h.searches += 1;
      continue;
    }

    const pt = Number(r.promptTokens) || 0;
    const ct = Number(r.completionTokens) || 0;
    const hasCredit = isConfirmedCreditRow(r);
    const cr = hasCredit ? r.credit : 0;
    const isDeltaCredit = hasCredit && r.creditSource === 'balance-delta';
    // 缓存字段缺失 ≠ 未命中：只有上游真的回报了才计入命中率。
    const hasCache = typeof r.cachedTokens === 'number' || typeof r.cacheMissTokens === 'number';
    const cached = Number(r.cachedTokens) || 0;
    const cacheMiss = Number(r.cacheMissTokens) || 0;
    const knownPrompt = pt > 0 ? pt : (cached + cacheMiss);
    const addCache = (bucket) => {
      if (!hasCache) return;
      bucket.cachedTokens = (bucket.cachedTokens || 0) + cached;
      bucket.cacheMissTokens = (bucket.cacheMissTokens || 0) + cacheMiss;
      bucket.cacheKnownPromptTokens = (bucket.cacheKnownPromptTokens || 0) + knownPrompt;
    };

    total.calls += 1;
    total.promptTokens += pt;
    total.completionTokens += ct;
    total.ms += Number(r.ms) || 0;
    if (hasCredit) {
      total.credit += cr;
      total.creditCalls += 1;
      if (isDeltaCredit) {
        total.deltaCredit += cr;
        total.deltaCreditCalls += 1;
      } else {
        total.upstreamCredit += cr;
        total.upstreamCreditCalls += 1;
      }
    }
    if (hasCache) total.cacheKnownCalls += 1;
    addCache(total);

    const m = byModel.get(r.model)
      || { model: r.model, calls: 0, promptTokens: 0, completionTokens: 0, ms: 0, credit: 0, creditCalls: 0, upstreamCreditCalls: 0, deltaCreditCalls: 0 };
    m.calls += 1; m.promptTokens += pt; m.completionTokens += ct; m.ms += Number(r.ms) || 0;
    if (hasCredit) {
      m.credit += cr;
      m.creditCalls += 1;
      if (isDeltaCredit) m.deltaCreditCalls += 1;
      else m.upstreamCreditCalls += 1;
    }
    addCache(m);
    byModel.set(r.model, m);

    const d = ensureDay(r.t);
    d.calls += 1; d.promptTokens += pt; d.completionTokens += ct;
    if (hasCredit) { d.credit += cr; d.creditCalls += 1; }
    addCache(d);
    /*
     * 当天 × 该模型的小计。
     *
     * 「哪些模型把积分花掉了」在时间轴上是**叠加**的，而上面两个聚合各自缺一半：
     * `models[]` 只有整窗口的合计、`days[]` 只有每天不分模型的合计。
     * 图表要按模型堆叠每天那根柱，就得有这个交叉维度。
     */
    const dm = d.byModel.get(r.model)
      || { model: r.model, calls: 0, promptTokens: 0, completionTokens: 0, credit: 0, creditCalls: 0 };
    dm.calls += 1; dm.promptTokens += pt; dm.completionTokens += ct;
    if (hasCredit) { dm.credit += cr; dm.creditCalls += 1; }
    addCache(dm);
    d.byModel.set(r.model, dm);

    const h = ensureHour(r.t);
    if (h) {
      h.calls += 1; h.promptTokens += pt; h.completionTokens += ct;
      if (hasCredit) { h.credit += cr; h.creditCalls += 1; }
      addCache(h);
      // 小时桶同样带按模型小计 —— 否则切到「最近 24 小时」这个功能就没了
      const hm = h.byModel.get(r.model)
        || { model: r.model, calls: 0, promptTokens: 0, completionTokens: 0, credit: 0, creditCalls: 0 };
      hm.calls += 1; hm.promptTokens += pt; hm.completionTokens += ct;
      if (hasCredit) { hm.credit += cr; hm.creditCalls += 1; }
      addCache(hm);
      h.byModel.set(r.model, hm);
    }
  }

  // 浮点累加会攒出 0.6900000000000001 这种噪声，出接口前收一下
  const round4 = (n) => Math.round(n * 10000) / 10000;
  total.credit = round4(total.credit);
  total.upstreamCredit = round4(total.upstreamCredit);
  total.deltaCredit = round4(total.deltaCredit);
  total.probeCredit = round4(total.probeCredit);
  total.videoCredit = round4(total.videoCredit);
  total.imageCredit = round4(total.imageCredit);
  /*
   * 命中率 = cachedTokens / cacheKnownPromptTokens。分母只取「确实回报了缓存字段的调用」的输入 token，
   * 避免 window 内另一些不报缓存字段的模型把分母撑大、导致命中率虚低。
   */
  if (total.cacheKnownCalls > 0 && total.cacheKnownPromptTokens > 0) {
    total.cacheHitRate = round4(total.cachedTokens / total.cacheKnownPromptTokens);
  }
  for (const m of byModel.values()) {
    m.credit = round4(m.credit);
    if ((m.cacheKnownPromptTokens || 0) > 0 && (m.cachedTokens || m.cacheMissTokens)) {
      m.cacheHitRate = round4((m.cachedTokens || 0) / m.cacheKnownPromptTokens);
    }
  }
  // 多账号余额净变化对账参考（按 account 分桶比各自在窗口内的首尾快照，绝不把 A 号减去 B 号）
  try {
    const qhRows = readQuotaHistory(Math.max(1, Math.min(Number(days) || 7, 90)))
      .filter((q) => q && q.t >= since && typeof q.total === 'number' && q.total >= 0);
    const byAcct = new Map();
    for (const q of qhRows) {
      const k = String(q.account || 'default');
      let slot = byAcct.get(k);
      if (!slot) {
        slot = { first: q, last: q, count: 0 };
        byAcct.set(k, slot);
      }
      slot.count += 1;
      if (q.t < slot.first.t) slot.first = q;
      if (q.t > slot.last.t) slot.last = q;
    }
    let accounts = 0;
    let snapshots = 0;
    let startTotal = 0;
    let endTotal = 0;
    for (const slot of byAcct.values()) {
      if (slot.count < 2) continue;
      accounts += 1;
      snapshots += slot.count;
      startTotal += slot.first.total;
      endTotal += slot.last.total;
    }
    if (accounts > 0) {
      total.balanceReconcile = {
        accounts,
        snapshots,
        startTotal: round4(startTotal),
        endTotal: round4(endTotal),
        netSpent: round4(startTotal - endTotal),
      };
    }
  } catch { /* 历史快照异常不影响用量汇总 */ }
  for (const d of byDay.values()) {
    d.credit = round4(d.credit);
    for (const dm of d.byModel.values()) dm.credit = round4(dm.credit);
  }

  // 补齐 24 个桶：没调用的整点也要出现（记 0），否则柱状图会跳变——
  // 空的那小时直接消失，看上去像时间轴缺了一段。
  let hours = null;
  if (byHour) {
    for (const h of byHour.values()) {
      h.credit = round4(h.credit);
      for (const hm of h.byModel.values()) hm.credit = round4(hm.credit);
    }
    hours = [];
    for (let i = 23; i >= 0; i -= 1) {
      const key = localHour(hourAnchor - i * 3600000);
      // 补出来的空桶也要带 `byModel: []`，形状与真实桶一致 —— 前端不必分支判空
      const h = byHour.get(key) || {
        key, calls: 0, promptTokens: 0, completionTokens: 0, credit: 0, creditCalls: 0,
        searches: 0, searchFailed: 0, videos: 0, videoFailed: 0,
        images: 0, imageFailed: 0, byModel: new Map(),
      };
      hours.push({ ...h, byModel: [...h.byModel.values()].sort((a, b) => b.credit - a.credit) });
    }
  }

  // 把失败计数并进对应的成功模型桶（与账本行序无关）
  for (const [model, fm] of failureByModel) {
    const hit = byModel.get(model);
    if (hit) hit.failed = fm.failed;
  }

  const summary = {
    windowDays: days,
    total,
    models: [...byModel.values()].sort((a, b) => b.calls - a.calls),
    /*
     * 每天一行，带**当天按模型的小计**（`byModel`，按扣分降序）——
     * 图表的「按模型堆叠」靠它。排序放在这里而不是前端：前端拿到的顺序就是
     * 图例顺序，两处各排一次迟早不一致。
     */
    days: [...byDay.values()]
      .sort((a, b) => a.day.localeCompare(b.day))
      .map((d) => ({ ...d, byModel: [...d.byModel.values()].sort((a, b) => b.credit - a.credit) })),
    // 只有 ?hours=1 才带这个字段（checklist R1.4-4：按需计算，不白算）
    ...(hours ? { hours } : {}),
    // 最近 20 条失败，新的在前；页面用它做「为什么调不通」的第一手线索
    failures: failures.slice(-20).reverse(),
    // 按模型的失败计数，与成功模型排行分开；byKind 便于直接看是通道还是限流
    failureByModel: [...failureByModel.values()].sort((a, b) => b.failed - a.failed),
  };
  usageSummaryCache = { key: summaryKey, value: summary };
  return summary;
}

// ── Model list ───────────────────────────────────────────────────────────
/**
 * 判定「明显不能对话」的内部模型 —— 完全基于上游目录字段，不猜哪些能调通。
 *
 * 实测样本：`nes-gf` 没有上下文窗口（maxInputTokens 缺省）、最大输出仅 256、
 * 也没有倍率，选中它必然失败。规则只排除**同时**满足「未声明上下文」与
 * 「声明了输出上限但低于 1024」的条目；字段缺失无法判定的一律保留。
 */
function isNonChatModel(m) {
  const ctx = Number(m?.maxInputTokens) || 0;
  const out = Number(m?.maxOutputTokens) || 0;
  return ctx <= 0 && out > 0 && out < 1024;
}

/**
 * 模型目录端点。两个端点返回的**不是同一份目录**：
 *
 *   /v2/enterprises/personal/models  具体模型（带 credits 倍率、tags）
 *   /v3/config                       产品配置，其中 models 是**档位/内部型号**
 *                                    （default-model、enhance-1.0 这类）
 *
 * 单用任何一个都会漏。`/v3/config` 是**官方模型选择器的真源**（models + agents，
 * 带 supportedEfforts / contextWindow），所以放第一位、字段优先；`/v2/.../models`
 * 用来补 v3 没列出的型号。两个都请求、按 id 合并。
 */
const CATALOG_PATHS = ['/v3/config', '/v2/enterprises/personal/models'];

function catalogPathsFor() {
  return CATALOG_PATHS;
}

const CATALOG_TTL_MS = 5 * 60 * 1000;
/**
 * 目录抓取失败后的负缓存时长。冷目录（还没有任何缓存）时，每个 `/v1/models`
 * 请求原本都会重新打两个上游端点（各 8 秒超时）—— 上游故障期间客户端会被
 * 一路拖到超时。失败后先安静一会儿再重试；`refresh=1`（用户手动刷新）无视它。
 */
const CATALOG_RETRY_MS = numEnv('WORKBUDDY_CATALOG_RETRY_MS', 30_000, { min: 0, integer: true });
// `upstreamModelCount` 初值必须是 0：冷启动时一个模型都没看过，此时任何请求都
// 该放行。它同时也是「模型预校验能不能启用」的唯一开关（见 preflightModelError）。
let catalogCache = { at: 0, models: [], shape: null, upstreamModelCount: 0, account: '', source: '' };
let catalogRefreshing = null;
/** 目录连续失败后的下次重试时刻（负缓存）。0 = 立即可试。 */
let catalogNextRetryAt = 0;
let catalogConsecutiveFailures = 0;
const CATALOG_RETRY_MAX_MS = 5 * 60_000;
function scheduleCatalogRetryBackoff() {
  catalogConsecutiveFailures += 1;
  if (CATALOG_RETRY_MS <= 0) {
    catalogNextRetryAt = 0;
    return;
  }
  const factor = 2 ** Math.min(catalogConsecutiveFailures - 1, 4);
  catalogNextRetryAt = Date.now() + Math.min(CATALOG_RETRY_MS * factor, CATALOG_RETRY_MAX_MS);
}
/**
 * 目录代次：换号 / 换来源时 +1。
 *
 * 光清空缓存不够 —— 换号前已经在飞的目录请求还会把**旧账号**的结果写回来。
 * `fetchCatalog` 捕获发起时的代次，写缓存前必须再核对；不一致就直接丢弃。
 * 这也是 `refreshCatalog({force:true})` 存在的原因：旧请求无法取消，只能作废
 * 它的结果并立刻发起新一代请求。
 */
let catalogGeneration = 0;

/**
 * 模型拥堵等级缓存（`POST /v2/chat/busy`，实现见 `busy.mjs`）。
 *
 * ## 为什么单独一份缓存，而不是塞进 `catalogCache.models`
 *
 * 目录是**可以落盘、可以活过重启**的事实（模型 id、价格、上下文长度），
 * 而拥堵是**这一分钟**的事实。混在一起会让人把"上次运行时的负载"当成现在的，
 * 于是用户看着一个"空闲"的徽标去选模型、然后被 429。
 *
 * 所以这里只放内存，TTL 也很短（`BUSY_TTL_MS`）。`/health` 与 `/v1/models`
 * 在**输出时**才把它并进响应，磁盘上没有它的任何副本。
 *
 * ## 失败是常态，不是异常
 *
 * 国际区上游根本没有这个端点（实测 404，同一凭据读 `/v3/config` 正常）。
 * 所以探测失败只记一行日志、保留上一份数据（若还没过期），
 * **绝不影响目录与 `/health` 的可用性**。
 */
/**
 * @type {{
 *   at: number,
 *   levels: ReadonlyMap<string, string>,
 *   error: string,
 *   errorAt: number,
 *   unsupported: boolean,
 * }}
 */
/**
 * 测速结果缓存：modelId → { at, sample }。
 *
 * 为什么必须缓存：一次测速要发 3 个请求、花约 0.01-0.15 积分。用户在模型页
 * 来回切换时反复点「测速」不该反复付费。
 *
 * TTL 默认 30 分钟：模型速度是上游状态（同一天不同时段能差 4%），缓存太久
 * 会让用户拿一个过时的数字做选型决策。
 */
const tpsCache = new Map();
const TPS_CACHE_TTL_MS = numEnv('WORKBUDDY_TPS_CACHE_MS', 30 * 60_000, { min: 0 });

/**
 * 跑一次测速：三次「极短输入 + 长输出」，取中位数。
 *
 * 为什么与可用性探测**相反**的形状：可用性探测灌 25k 输入、只让模型吐 1 个
 * token —— 它量的是输入侧限流，那个耗时是首字节延迟。测速要的是吞吐，
 * 需要极小输入 + 长输出。
 *
 * 为什么三次：实测同一模型五次能差 72%（110/105/177/103/109），单次会被
 * 离群值骗。三次取中位数丢弃离群值，成本仍只有约三分之一分。
 *
 * @param {string} modelId
 */
async function measureTpsForModel(modelId) {
  const runs = [];
  let attempted = 0;
  let lastError = '';
  for (let i = 0; i < TPS_PROBE_RUNS; i += 1) {
    attempted += 1;
    try {
      const reading = await measureOneRun(modelId);
      if (reading) runs.push(reading);
    } catch (e) {
      /*
       * 单次失败不终止整轮：一次网络抖动不该让用户看到「测速失败」。
       * 但**必须记下原因** —— 三次全失败时那句 lastError 是唯一能回答
       * 「为什么测不出来」的证据（否则面板只有一个 all-failed，用户无从下手）。
       */
      lastError = shortError(e?.message || e, 200);
      log('tps probe run failed', lastError);
    }
  }
  const sample = summarizeTps(modelId, runs, attempted);
  // 有失败时把原因带上；成功则不写（避免误导）
  return lastError && !sample.complete ? { ...sample, lastError } : sample;
}

/**
 * 一次测速：发一个极短 prompt，读流，量「首字节」与「生成完成」两个时刻。
 *
 * 只统计**正文** token（不含 reasoning）：思考 token 的速度与正文差一个量级，
 * 混在一起会让推理模型的数字失去意义。
 *
 * @param {string} modelId
 * @returns {Promise<{firstContentMs?: number, generationMs?: number, outputTokens?: number, credit?: number} | null>}
 */
async function measureOneRun(modelId) {
  const payload = {
    model: modelId,
    stream: true,
    max_tokens: TPS_PROBE_MAX_TOKENS,
    messages: [
      /*
       * 上游要求第一条必须是 system prompt（否则 400 code 11128
       * "first message is not system prompt"）—— 所有出站对话都受这条约束，
       * 新增调用点最容易漏。
       */
      { role: 'system', content: 'You are a helpful assistant.' },
      // 极短输入：这一项只测「写得多快」，不需要长上下文
      { role: 'user', content: 'Count upward from 1, one number per line. Do not stop early.' },
    ],
  };
  const startedAt = Date.now();
  /*
   * callUpstream 返回 { res, bodyText, upstreamStartedAt } —— 不是裸 Response。
   * 直接用 up.ok / up.text() / up.body 会一路 undefined，最终在 up.text()
   * 上抛 "not a function"（本实现第一版就踩了这个，靠 lastError 才看见）。
   */
  const { res } = await callUpstream(JSON.stringify(payload), modelId, '', undefined);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(withPrefix('upstream ', res.status, ': ', shortError(text, 160)));
  }
  if (!res.body) throw new Error('upstream returned no stream body');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let firstContentMs;
  let lastContentMs;
  let textChars = 0;
  let outputTokens;
  let credit;
  let finishKind = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const now = Date.now();
      buffer += decoder.decode(value, { stream: true });
      const chunkLines = buffer.split('\n');
      buffer = chunkLines.pop() ?? '';
      for (const line of chunkLines) {
        if (!line.startsWith('data:')) continue;
        const chunk = line.slice(5).trim();
        if (!chunk || chunk === '[DONE]') continue;
        let j; try { j = JSON.parse(chunk); } catch { continue; }
        const choice = Array.isArray(j.choices) ? j.choices[0] : null;
        const delta = choice?.delta || {};
        // 只算正文；reasoning 是「思考」阶段，速度口径不同
        if (typeof delta.content === 'string' && delta.content.length) {
          if (firstContentMs === undefined) firstContentMs = now - startedAt;
          lastContentMs = now - startedAt;
          textChars += delta.content.length;
        }
        if (choice?.finish_reason) finishKind = String(choice.finish_reason);
        if (j.usage) {
          if (typeof j.usage.completion_tokens === 'number') outputTokens = j.usage.completion_tokens;
          if (typeof j.usage.credit === 'number') credit = j.usage.credit;
        }
      }
    }
  } finally {
    try { reader.releaseLock(); } catch { /* 已释放 */ }
  }
  /*
   * 输出 token 数：上游给 usage 就用它；否则按字符数估（约 4 字符/token）。
   * 缺 usage 时**不静默丢整条测量** —— 那会让面板永远显示「测不出来」；
   * 用估算并把样本数如实带出去，调用方能判断可信度。
   */
  const tokens = Number.isFinite(outputTokens)
    ? outputTokens
    : (textChars > 0 ? Math.max(1, Math.round(textChars / 4)) : undefined);
  const generationMs = (firstContentMs !== undefined && lastContentMs !== undefined)
    ? Math.max(1, lastContentMs - firstContentMs)
    : undefined;
  /*
   * finish 不是 stop/length 的测量不可用（内容过滤 / 工具调用）——
   * 那种情况下输出 token 数不代表「模型写得多快」。
   */
  if (!tpsSampleUsable({ kind: finishKind })) {
    if (finishKind) throw new Error(withPrefix('finish=', finishKind));
    if (!textChars) throw new Error('no content produced');
  }
  return {
    ...(firstContentMs === undefined ? {} : { firstContentMs }),
    ...(generationMs === undefined ? {} : { generationMs }),
    ...(tokens === undefined ? {} : { outputTokens: tokens }),
    ...(typeof credit === 'number' ? { credit } : {}),
  };
}

/** 拼字符串的极简助手（避免在生成脚本里嵌套模板字符串）。 */
function withPrefix(...parts) {
  return parts.map((p) => String(p)).join('');
}

let busyCache = {
  /** 上次成功探测的时刻 */
  at: 0,
  /** modelId → 等级 */
  levels: new Map(),
  /** 上次失败的原因（诊断用；成功时清空） */
  error: '',
  /** 上次失败的时刻 */
  errorAt: 0,
  /** 实测里是否确认过"这个区域没有这个端点"——有的话就别每轮都问 */
  unsupported: false,
};
/** 在飞的探测（并发调用合并成一次）。 */
let busyRefreshing = null;
/** 拥堵探测失败后的最小重试间隔（自动刷新；手动 force 不受限）。 */
const BUSY_FAILURE_BACKOFF_MS = 60_000;

/**
 * 探测一次模型拥堵；并发合并，失败降级。
 *
 * @param {{ force?: boolean }} [options] `force` 忽略 TTL（手动刷新时用）
 * @returns {Promise<void>} 永不 reject —— 失败只更新缓存里的 error
 */
function refreshBusyLevels({ force = false } = {}) {
  if (busyRefreshing) return busyRefreshing;
  if (busyCache.unsupported && !force) return Promise.resolve();
  /*
   * 探测失败后的最小重试间隔：失败时 busyCache.at 归零（永远 stale），
   * 不加退避的话每次 /health（面板每 4 秒）与 /v1/models 都会再打一次上游；
   * 国际区端点不存在 / 上游持续超时时就是每几秒一次的无谓请求。
   * 手动刷新（force）不受此限。
   */
  if (!force && busyCache.errorAt && Date.now() - busyCache.errorAt < BUSY_FAILURE_BACKOFF_MS) return Promise.resolve();
  const age = Date.now() - busyCache.at;
  if (!force && age < BUSY_TTL_MS) return Promise.resolve();

  const modelIds = probeableModelIds(catalogCache.models);
  if (!modelIds.length) return Promise.resolve();

  busyRefreshing = (async () => {
    let auth = await resolveAuth();
    if (auth.source !== 'api-key' && accountPollingPaused(auth)) {
      busyCache = { ...busyCache, error: accountKnownRestricted(auth) ? 'account restricted' : 'credential revoked', errorAt: Date.now() };
      return;
    }
    const doFetch = async (path, { body }) => {
      await ensureDeviceToken(5000, auth);
      let res = await fetch(`${auth.endpoint}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...buildCatalogHeaders(auth), ...deviceTokenHeaders(auth) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(BUSY_TIMEOUT_MS),
      });
      let text = null;
      let json = null;
      let shouldRefresh = res.status === 401;
      if (res.status === 403) {
        text = await res.text().catch(() => '');
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        shouldRefresh = upstreamAuthFailure(res, json);
      }
      // 令牌过期：刷新一次再试（403 code 11140 不是令牌过期，绝不刷新/重发）
      if (shouldRefresh) {
        const refreshed = await refreshAuth(auth).catch(() => null);
        if (refreshed) {
          auth = refreshed;
          res = await fetch(`${auth.endpoint}${path}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', ...buildCatalogHeaders(auth), ...deviceTokenHeaders(auth) },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(BUSY_TIMEOUT_MS),
          });
          text = null;
          json = null;
        }
      }
      if (text === null) {
        text = await res.text().catch(() => '');
        try { json = JSON.parse(text); } catch { /* 非 JSON：交给上层判 ok */ }
      }
      return { ok: res.ok, status: res.status, json, text };
    };

    try {
      const { levels } = await fetchBusyLevels({ fetchJson: doFetch, modelIds });
      busyCache = {
        at: Date.now(),
        levels,
        error: '',
        errorAt: 0,
        unsupported: false,
      };
      const counts = {};
      for (const level of levels.values()) counts[level] = (counts[level] || 0) + 1;
      log('busy probe ok', `${levels.size} models`, JSON.stringify(counts));
    } catch (error) {
      const status = Number(error?.status) || 0;
      /*
       * 404/400 = 这个区域没有这个端点。**记住**它，别每轮刷新都白打一次
       * （国际区每次都是 404；不记住的话每次目录刷新都多一个无用往返）。
       * 但 `force` 会忽略这个记忆 —— 上游哪天补上了，用户点一次刷新就能拿到。
       */
      /*
       * ⚠️ 失败时必须**清空旧等级**，只保留"这次失败了"这件事。
       *
       * 拥堵是"这一分钟"的事实。保留上一轮的值会让用户看着一个几分钟前的
       * 「空闲」去选模型 —— 那比不显示更糟，因为它看起来是当前数据。
       * 这与目录缓存的策略**刻意相反**：目录陈旧还有价值（至少模型还在），
       * 负载陈旧就是误导。`at` 归零后 `currentBusyLevels()` 会如实报
       * `ageMs: -1`，面板显示「—」。
       *
       * 实测过：探针从中断恢复后如果沿用旧 map，`/v1/load` 会一边报错
       * 一边给出三个"当前等级"，而它们其实来自上一次成功。
       */
      busyCache = {
        at: 0,
        levels: new Map(),
        error: String(error?.message || error),
        errorAt: Date.now(),
        unsupported: status === 404 || status === 400,
      };
      log('busy probe failed', busyCache.error, busyCache.unsupported ? '(region has no busy endpoint)' : '');
    }
  })().finally(() => { busyRefreshing = null; });
  return busyRefreshing;
}

/**
 * 当前的拥堵数据（给输出层用）。
 * @returns {{ at: number, ageMs: number, stale: boolean, levels: ReadonlyMap<string,string>, error: string, unsupported: boolean }}
 */
function currentBusyLevels(now = Date.now()) {
  const { ageMs, stale } = busyFreshness(busyCache.at, now, BUSY_TTL_MS);
  /*
   * ## 过期就**不交出等级**（实测缺陷，2026-11-07）
   *
   * 原先这里只算出 stale 标志，但输出层（/v1/models）从不看它 —— 于是目录
   * 刷新（5 分钟）触发的探测过期后（TTL 30 秒），/v1/models 会**一直**把几十秒
   * 甚至几分钟前的等级当当前值输出。实测：ageMs 从 48s 一路涨到 64s，
   * 而 22 个模型的 busy_level 一直挂着。
   *
   * 用户据此选模型 = 用"上一分钟"的负载做"现在"的决定。所以过期时交空 map，
   * 界面显示「—」，那是诚实的（"这会儿没有数据"）。
   *
   * 同时**后台补一次**：fire-and-forget，绝不阻塞这次响应 ——
   * 否则一次过期就要让 /v1/models 等 5 秒的上游探测（实测修复后仍 3-5ms）。
   */
  if (stale && !busyRefreshing) refreshBusyLevels().catch(() => {});
  return {
    at: busyCache.at,
    ageMs,
    stale,
    levels: gatedBusyLevels(busyCache.levels, busyCache.at, now, BUSY_TTL_MS),
    error: busyCache.error,
    unsupported: busyCache.unsupported,
  };
}

/**
 * 换号 / 换凭据来源后，模型目录可能属于另一个账号或另一个区域：清空并后台重取。
 * 不能在旧目录上继续做预校验，否则会把新账号可用的模型误杀。
 */
function invalidateCatalogCache() {
  catalogGeneration += 1;
  catalogCache = { at: 0, models: [], shape: null, upstreamModelCount: 0, account: '', source: '' };
  /* 换了账号/来源：上一次账号的失败不能继续挡住新账号的首次抓取。 */
  catalogNextRetryAt = 0;
  catalogConsecutiveFailures = 0;
  refreshCatalog({ force: true }).catch(() => {});
}

/**
 * 触发一次目录刷新；同一时刻只允许一个在飞（并发调用复用同一个 Promise）。
 *
 * `force`：忽略在飞请求，按当前代次重新发起。只给 `invalidateCatalogCache`
 * 用 —— 普通调用必须复用在飞请求，否则每次轮询都会多打一轮上游。
 *
 * 返回 `{ ok, at }`：`ok` 表示这次确实把缓存更新了（失败、空目录、因换号
 * 作废都算 false）。手动刷新目录（`/v1/models?refresh=1`）要靠它判断
 * 「是不是白刷了一次」，以便如实告诉用户「刷新失败，仍显示旧缓存」。
 */
function refreshCatalog({ force = false, bypassNegative = false } = {}) {
  if (catalogRefreshing && !force) return catalogRefreshing;
  /*
   * 负缓存退避（同时覆盖冷目录与旧缓存过期）：
   * 旧实现只对 `!catalogCache.models.length` 检查 `catalogNextRetryAt`，导致一旦账号
   * 被吊销且已有旧目录过期，`/health` 每 2 秒轮询就会反复带着死令牌打上游。
   * 手动刷新（`?refresh=1`，bypassNegative）与换号（force）仍可绕过退避。
   */
  if (!force && !bypassNegative && Date.now() < catalogNextRetryAt) {
    return Promise.resolve({ ok: false, at: catalogCache.at, retryAt: catalogNextRetryAt });
  }
  const generation = catalogGeneration;
  const promise = fetchCatalog(generation)
    .then((r) => ({ ok: r.upstreamOk && !r.stale, at: catalogCache.at }))
    .catch((e) => {
      log('catalog fetch failed', e.message);
      return { ok: false, at: catalogCache.at };
    })
    .finally(() => {
      // 只清自己的标记：换号后旧请求晚到的 finally 不能把新一代的在飞标记抹掉
      if (catalogRefreshing === promise) catalogRefreshing = null;
    });
  catalogRefreshing = promise;
  return promise;
}

/**
 * 模型目录。
 *
 * 冷启动（还没有任何缓存）才同步抓一次；已有缓存一律**立刻返回**，过期只在
 * 后台刷新。控制台的健康探测超时是 4 秒，而抓目录要串行打两个上游端点——
 * 把这段延迟转嫁给调用方，会让「桥在跑」被误判成「桥没起」。
 */
async function upstreamCatalog() {
  /*
   * 目录属于账号：缓存里记着它是用哪个账号抓的。来源变化（plugin ↔ desktop、
   * 自动回退到另一条凭据）不一定走 setSourcePreference，不能只靠那里作废；
   * 这里按当前实际凭据再核一次，避免把上一个账号的模型/倍率发给客户端。
   */
  if (catalogCache.models.length && catalogCache.account) {
    try {
      const auth = await resolveAuth();
      const account = auth.userId || auth.uid || '';
      if (account && account !== catalogCache.account) {
        log('catalog account changed; refetching', `${catalogCache.account} -> ${account}`);
        invalidateCatalogCache();
        await refreshCatalog();
      }
    } catch { /* 凭据读不出来：沿用缓存，调用方会另行报鉴权错误 */ }
  }
  if (!catalogCache.models.length && Date.now() >= catalogNextRetryAt) await refreshCatalog();
  else if (catalogCache.models.length && Date.now() - catalogCache.at > CATALOG_TTL_MS && Date.now() >= catalogNextRetryAt) refreshCatalog();
  return catalogCache.models;
}

/**
 * 是否对请求里的 model 做目录预校验。`WORKBUDDY_SKIP_MODEL_PREFLIGHT=1` 关闭。
 *
 * 为什么必须留这个开关：上游目录**已知是不完整的** —— 上面 fetchCatalog 里
 * 「FEATURED 补全」那段注释记着同一件事（国际版能调 deepseek-v4.1-flash，
 * 目录端点里却没有它）。目录滞后于实际上线模型时，预校验会**误杀一个本来
 * 能用的模型**，这比「省一次上游往返」严重得多。所以：默认开（它能挡住的
 * 是绝大多数拼错 id 的调用），但必须给用户一个立刻能关掉它的出口。
 */
const MODEL_PREFLIGHT_ENABLED = process.env.WORKBUDDY_SKIP_MODEL_PREFLIGHT !== '1';

/**
 * 客户端送来的模型 id 长度上限。
 *
 * 为什么必须有：model 是**客户端可控**且会被**存进账本、写进日志、原样回显**
 * 的字段（400 响应体、/v1/requests、/v1/usage 的分组键）。实测：一个 30 万字符
 * 的 model 会让账本单行变成 30 万字符（文件 600KB/次）、让 400 响应体也是
 * 30 万字符、让 /v1/requests 回显 30 万字符 —— 反复打就能把磁盘/内存灌爆。
 * 真实模型 id 都很短（`deepseek-v4.1-flash` 19 字符），200 是极宽松的上限。
 */
const MAX_MODEL_ID_LEN = 200;

/**
 * 模型 id 会被当作 `X-Model-ID` 请求头发给上游，所以**必须只含 HTTP 头能承载的字符**。
 *
 * 这条约束与「模型在不在目录里」无关，因此**不能交给 `preflightModelError`** ——
 * 后者在目录没拿到时会直接放行（`upstreamModelCount === 0`）。而目录没拿到是常见状态：
 * 冷启动、上游目录接口抖动，以及用户按桥自己的提示设了
 * `WORKBUDDY_SKIP_MODEL_PREFLIGHT=1`。
 *
 * 不校验的后果（实测）：传 `模型-中文名` → Node 的 `http.request` 抛
 * `Invalid character in header content ["X-Model-ID"]` → 外层 catch 把它当未知故障，
 * 客户端收到 **500** 与一段内部报错。含 CR/LF 同理（Node 会拒绝，所以**不存在注入**，
 * 但用户拿到的仍是一个无法理解的 500）。
 *
 * 真实模型 id 都是可见 ASCII（见 `/v1/models`），所以这个约束挡不掉任何合法请求。
 */
const HEADER_SAFE_RE = /^[\x20-\x7e]*$/;

/**
 * chat 前的本地模型预校验。返回错误文本表示「该拒」，返回 null 表示「放行」。
 *
 * **启用条件只有一个：`catalogCache.upstreamModelCount > 0`** —— 即这一轮缓存里
 * 确实有模型是从上游目录端点拿到并留下的。
 *
 * 这里踩过一个真实的坑，记下来免得再犯：最初的判据是 `catalogCache.models.length
 * > 0`，看起来等价，其实完全不等价 —— `fetchCatalog` 末尾会用 FEATURED **无条件**
 * 补全，所以只要两个目录端点都**不返回 5xx**（404 / 字段改名 / 返回空数组 /
 * 模型全被 isNonChatModel 过滤掉…），缓存里也至少躺着 3 个精选模型。
 * 于是「桥对真实目录一无所知」被误判成「目录已知」，任何不在 FEATURED 里的
 * 真实可用模型都会被本地 400 拦下、一次上游都不打 —— 正是这条预校验本该
 * 避免的伤害。FEATURED 是**给客户端兜底的展示数据**，不是目录已知的证据。
 * 实测这条误杀在 404 / 空数组 / 字段改名 / 全被 supportsToolCall:false 挡掉
 * 四种常见故障下**全部可达**（只有 500 硬失败那条路径是对的）。
 *
 * 计数为 0（目录未知）时一律放行：我们不知道有哪些模型，就不该猜。
 *
 * 判定用 `catalogCache` 而不是 `upstreamCatalog()`：后者是 async 且可能触发一次
 * 抓取，放在请求路径上会把「校验」变成「多等几秒」。预校验的卖点就是省一次
 * 上游往返，不能自己先花掉一次。
 *
 * **FEATURED 仍然要在放行名单里**：`/v1/models` 在缓存为空时会退回 FEATURED
 * 定义（见那个端点的 `if (!catalog.length)` 分支），也就是桥刚刚才把这些 id
 * 告诉过客户端。若预校验只认缓存，就会出现「桥让你选 deepseek-v4.1-flash，
 * 转头又说这个模型不在目录里」的自相矛盾。所以放行判断是「在目录里 **或**
 * 在精选定义里」—— 桥对外承诺过的 id 一律不能自己否掉。
 * 注意这两件事是分开的：FEATURED 参与**放行**，但不参与**激活**预校验。
 */
function preflightModelError(model) {
  if (!MODEL_PREFLIGHT_ENABLED) return null;
  // 只在「真的从上游拿到过模型」时才敢拒。404 / 空数组 / 字段改名 / 全被过滤
  // 以及 5xx 硬失败，全都落在这个 0 上。
  if (!catalogCache.upstreamModelCount) return null;
  const catalog = catalogCache.models;
  if (!catalog.length) return null; // 理论上计数 > 0 时不会为空，兜一手
  if (typeof model !== 'string' || !model) return null; // 交给后面的默认值逻辑
  if (catalog.some((m) => m.id === model)) return null;
  if (FEATURED.some((f) => f.id === model)) return null;

  // 提示要**可操作**：光说「模型不存在」，用户下一步只能去猜。这里给出三个
  // 真实出口 —— 看完整目录（默认只回精选，具体模型在 ?all=1 里）、刷新目录
  // （缓存可能过期）、关掉预校验（目录可能漏了这个模型）。
  return `workbuddy-bridge: model "${model}" is not in the current catalog`
    + ` (${catalog.length} models). Check GET /v1/models?all=1 for the full list`
    + ' or GET /v1/models?refresh=1 if the catalog may be stale;'
    + ' set WORKBUDDY_SKIP_MODEL_PREFLIGHT=1 to forward unknown model ids anyway.';
}

async function fetchCatalog(generation = catalogGeneration) {
  // 是否**真的**从上游取到了目录。下面 FEATURED 补全会让 merged 永远非空，
  // 所以不能靠「目录非空」判断这次抓取成没成功。
  let upstreamOk = false;
  // 上游目录里**真正进了缓存的**模型条数（即通过了下面那套过滤、且不是
  // FEATURED 补出来的）。这才是「桥认识哪些模型」的唯一硬证据：
  // upstreamOk 只说明「端点回了 models 数组」，一个空数组也算 true，
  // 而全被过滤掉的情况（非对话模型 / supportsToolCall:false）同样算 true。
  // 模型预校验只有在这个计数 > 0 时才敢启用（见 preflightModelError）。
  let upstreamModelCount = 0;
  // 是否遇到**硬失败**（上游 5xx / 网络异常 / 解析异常）。硬失败时绝不用半份
  // 目录顶掉完整缓存——否则用户的模型列表会凭空少几个，还看不出原因。
  let hardError = false;
  let authFailed = false;
  try {
    let auth = await resolveAuth();
    // 已确认被上游吊销（12153）或风控限制（11140）的账号不再反复打目录端点，避免高频冲击上游。
    if (auth.source !== 'api-key' && accountPollingPaused(auth)) {
      scheduleCatalogRetryBackoff();
      return { models: catalogCache.models, upstreamOk: false };
    }
    const shape = { paths: catalogPathsFor(), sources: {}, model: [] };
    const merged = new Map();
    /**
     * modelId → 促销规则数组。一个模型可以有多条规则（例如 glm-5.2 的
     * 夜间五折 + 白天原价两段），所以不能像旧实现那样只留最后一条。
     */
    const promotions = new Map();
    // `/v3/config` 是官方模型选择器的真源；单独留下 models/agents 用来标 official。
    let productModels = [];
    let productAgents = [];

    for (const path of catalogPathsFor()) {
      try {
        const doFetch = async () => {
          await ensureDeviceToken(5000, auth);
          return fetch(`${auth.endpoint}${path}`, {
            // 用外层 auth：刷新/同账号接管后会更新它；旧 auth 会继续 401。
            headers: { ...buildCatalogHeaders(auth), ...deviceTokenHeaders(auth) },
            signal: AbortSignal.timeout(8000),
          });
        };
        let res = await doFetch();
        /*
         * 401/403 不是「这个区域没有这个端点」，而是**令牌过期**（或会话失效）。
         * 但**另一个目录端点已经成功**时不能因为这份 401 去刷新/换号：
         * `/v2/enterprises/personal/models` 对部分 workbuddy.cn 账号就会单独
         * 401，而权威的 `/v3/config` 正常返回 —— 旧逻辑会因此每 8 秒刷新一次、
         * 再接管到插件凭据，目录永远建不起来。
         */
        let catalogAuthRetry = res.status === 401;
        if (res.status === 403 && merged.size === 0) {
          const probeText = await res.text().catch(() => '');
          let probeJson = null;
          try { probeJson = JSON.parse(probeText); } catch { /* 非 JSON */ }
          catalogAuthRetry = upstreamAuthFailure(res, probeJson);
          if (!catalogAuthRetry) {
            hardError = true;
            shape.sources[path] = `HTTP 403 (code ${businessCodeOf(probeJson) ?? 'restricted'})`;
            break;
          }
        }
        if (catalogAuthRetry && merged.size === 0) {
          const refreshed = await refreshAuth(auth).catch(() => null);
          if (refreshed) {
            auth = refreshed;
            log('catalog auth expired, retried after token refresh');
            res = await doFetch();
          }
          // 同账号的另一条凭据可以接管；不同账号默认不接管（见 resolveCredentialAlternative）。
          if (res.status === 401 || res.status === 403) {
            const alt = await resolveCredentialAlternative(auth).catch(() => null);
            if (alt) {
              let fresh = alt;
              if (fresh.refresh && fresh.expiresAt - REFRESH_SKEW_MS < Date.now()) {
                const next = await refreshAuth(fresh).catch(() => null);
                if (next) fresh = next;
              }
              auth = fresh;
              log(`catalog credential failover: -> ${auth.source}`);
              res = await doFetch();
            }
          }
          if (res.status === 401 || res.status === 403) {
            authFailed = true;
            hardError = true;
            shape.sources[path] = `HTTP ${res.status}`;
            break;
          }
        } else if (res.status === 401 || res.status === 403) {
          shape.sources[path] = `HTTP ${res.status} (ignored: another catalog endpoint already succeeded)`;
          continue;
        }
        // 5xx 是上游临时故障 → 硬失败；4xx / 端点没有 models 字段只算「这个
        // 区域没有这个端点」，不能因此让目录永远不更新。
        if (res.status >= 500) {
          hardError = true;
          shape.sources[path] = `HTTP ${res.status}`;
          continue;
        }
        const body = await res.json();
        // 包裹层级随端点而异，都试一遍
        const data = body?.data || {};
        const list = body?.data?.models
          ?? body?.data?.data?.models
          ?? body?.data?.Data?.models;
        if (!Array.isArray(list)) {
          shape.sources[path] = `no models (HTTP ${res.status})`;
          continue;
        }
        /*
         * **空数组不算成功**。`models: []` 是"这个端点这次没给模型"，不是
         * "目录就是空的"：把它记成成功，下面的保留逻辑就会被绕过，一份完整的
         * 旧目录会被 FEATURED 的 2-3 条顶掉、还要等满 TTL 才恢复。
         */
        if (list.length) upstreamOk = true;
        shape.sources[path] = list.length;
        if (path === '/v3/config') {
          productModels = list;
          productAgents = Array.isArray(data.agents) ? data.agents : [];
        }
        for (const m of list) {
          if (!m || typeof m.id !== 'string') continue;
          merged.set(m.id, mergeCatalogModel(merged.get(m.id), m));
        }
        if (!shape.model.length && list[0]) shape.model = Object.keys(list[0]);

        // 诊断：客户端界面里的模型可能有别的来源，把这些候选字段的类型记下来
        const d = body?.data || {};
        shape.dataKeys = Object.keys(d);
        // agents[].models 可能是另一个模型来源，值得单独看
        const ag = d.agents;
        if (Array.isArray(ag)) {
          const holders = ag.filter((a) => a && Array.isArray(a.models) && a.models.length);
          shape.agentsWithModels = holders.length;
          if (holders[0]) {
            shape.agentModelsSample = JSON.stringify(holders[0].models.slice(0, 4));
            shape.agentName = holders[0].name;
          }
        }
        const wl = d.fillToolCallContentModelWhitelist;
        if (Array.isArray(wl)) shape.whitelistSample = JSON.stringify(wl.slice(0, 6));

        for (const key of ['agents', 'fillToolCallContentModelWhitelist', 'productFeatures']) {
          const v = d[key];
          if (Array.isArray(v)) {
            const first = v.find((x) => x && typeof x === 'object');
            shape[key] = `array(${v.length})${first ? ` keys=${Object.keys(first).join('/')}` : ''}`;
          } else if (v && typeof v === 'object') {
            shape[key] = `object keys=${Object.keys(v).slice(0, 8).join('/')}`;
          } else {
            shape[key] = typeof v;
          }
        }

        // modelPromotions 是**促销标注**（badge/discount + modelIds），不是模型本身：
        // 它给已有模型挂上「Free now」这类徽章，别把它当模型加进目录。
        const promos = body?.data?.modelPromotions;
        if (Array.isArray(promos) && promos.length) {
          shape.sources[`${path}#modelPromotions`] = promos.length;
          if (!shape.promotionFields) shape.promotionFields = Object.keys(promos[0] || {});
          shape.promotionDetail = promos.map((p) => ({
            badge: typeof p.badge === 'object' ? JSON.stringify(p.badge) : p.badge,
            discount: p.discount,
            enabled: p.enabled,
            kind: p.kind,
            models: p.modelIds,
            // 诊断用：活动时间窗/文案。真正是否生效由 promotions.mjs 现算，
            // 这样 23:00/08:00 切换时不必等目录重新抓取。
            schedule: p.schedule,
            hover: p.hover,
          }));
          for (const [modelId, rules] of groupPromotions(promos)) {
            const existing = promotions.get(modelId) || [];
            promotions.set(modelId, [...existing, ...rules]);
          }
        }
      } catch (e) {
        hardError = true;
        shape.sources[path] = `error: ${e.message}`;
      }
    }

    /*
     * 浏览器登录来源的促销补抓。
     *
     * 实测（同账号只读 A/B，issue #10）：
     *   - 桌面来源 `/v3/config`：25 个模型 + 8 条 modelPromotions；
     *   - 插件来源（默认 WorkBuddy/CLI 身份）：34 个模型，但 **0 条促销**；
     *   - 插件来源 + `WORKBUDDY_PLUGIN_IDENTITY=vscode`：25 个模型 + 8 条促销。
     * 也就是说插件身份能拿到更全的模型清单（v2 独有 13 个），但拿不到促销规则；
     * 促销只认桌面身份。不能整体切回 vscode 身份（会丢那 13 个模型），
     * 所以这里**额外用桌面身份只抓一份 /v3/config，只合并 modelPromotions**，
     * 模型清单仍以插件身份那份为准。
     *
     * 这是只读请求；失败只写进 shape 诊断，不影响模型目录和请求主链路。
     */
    if (!authFailed && auth.source === 'plugin' && PLUGIN_IDENTITY !== 'vscode') {
      try {
        await ensureDeviceToken(5000, auth);
        const res = await fetch(`${auth.endpoint}/v3/config`, {
          headers: { ...buildHeaders(auth, '', '', { flow: 'catalog' }), ...deviceTokenHeaders(auth) },
          signal: AbortSignal.timeout(8000),
        });
        if (res.ok) {
          const body = await res.json();
          const promos = body?.data?.modelPromotions;
          if (Array.isArray(promos) && promos.length) {
            shape.sources['/v3/config#desktopPromotions'] = promos.length;
            for (const [modelId, rules] of groupPromotions(promos)) {
              const existing = promotions.get(modelId) || [];
              const mergedRules = [...existing];
              for (const rule of rules) {
                if (!mergedRules.some((r) => JSON.stringify(r) === JSON.stringify(rule))) {
                  mergedRules.push(rule);
                }
              }
              promotions.set(modelId, mergedRules);
            }
            log(`plugin catalog: merged ${promos.length} promotion rule(s) from desktop identity`);
          } else {
            shape.sources['/v3/config#desktopPromotions'] = 0;
          }
        } else {
          shape.sources['/v3/config#desktopPromotions'] = `HTTP ${res.status}`;
        }
      } catch (e) {
        shape.sources['/v3/config#desktopPromotions'] = `error: ${e.message}`;
      }
    }

    // 在这里定格「上游给了几个模型」：**必须**在下面 FEATURED 补全之前取，
    // 因为补全之后 merged 至少会有 3 条，那个数字就不再代表上游了。
    // 用 merged.size 而不是各端点 list 长度之和：merged 是去重后的 Map，
    // 重复 id 不会把计数灌水，正好等于「桥实际认识多少个上游模型」。
    upstreamModelCount = merged.size;

    /*
     * 官方选择器的模型清单。**只用来标注 official，不删模型**：
     * `/v2/.../models` 里有些模型官方 GUI 不列（老型号 / 未开通线路），
     * 但直接调网关仍可能可用。插件默认只把 official 的放进 dsh 选择器，
     * 面板仍能看到全部并手动勾选。
     */
    const officialIds = officialPickerIds(productAgents, productModels);
    if (officialIds) {
      /*
       * v2 也可能单独给某个模型挂 `chat` 标签（v3 目录没列它）。官方 GUI 的
       * selectConversationModels 同样认这个标签；只遍历 v3 会把这类模型误标成
       * 非官方并在 dsh 里隐藏。
       */
      for (const m of merged.values()) {
        if (m._supplemented) continue;
        if (Array.isArray(m.tags) && m.tags.includes('chat')) officialIds.add(m.id);
      }
      shape.officialPickerCount = officialIds.size;
      shape.officialPicker = [...officialIds];
    }
    shape.productModelCount = productModels.length;

    // 目录接口**并不完整**：国际版能成功调用 deepseek-v4.1-flash，
    // 但它不出现在任何一个目录端点里。因此把已知可用、目录却漏掉的模型补进来
    // ——能不能用最终由上游决定，列出来才有机会被选到。
    //
    // ⚠️ 能力标记（images / supportsReasoning）**必须一起带上**：补全项一旦缺了
    // 它们，dsh 就会把模型显示成「纯文本、不支持推理」，用户连思考强度都选不了
    // （2026-10-12 的真实反馈）。这些值都是实测过的，见 FEATURED 的注释。
    // `regions` 过滤同理：不提供的区域不要补，否则是个一调就报错的死条目。
    const region = upstreamRegion(auth);
    for (const f of FEATURED) {
      if (merged.has(f.id)) continue;
      if (!featuredAllowedIn(f, region)) {
        shape.skippedByRegion = [...(shape.skippedByRegion || []), f.id];
        continue;
      }
      // 倍率**不猜**：本区域目录没给这个模型，就说明不知道该区域的定价。
      // 早前直接套用 FEATURED 的值（那是国内实测），会把国际版的免费模型
      // 标成 0.11——除非促销明确说它免费，否则一律留空。促销规则照存，
      // 由输出层按当前时间算（夜间活动不会整天显示免费）。
      const promotionRules = promotions.get(f.id) || [];
      merged.set(f.id, {
        id: f.id,
        name: f.name,
        maxInputTokens: f.context,
        maxOutputTokens: f.maxOutput,
        ...(f.images ? { supportsImages: true } : {}),
        ...(f.supportsReasoning ? { supportsReasoning: true } : {}),
        ...(promotionRules.length ? { promotionRules } : {}),
        _supplemented: true,
      });
      shape.supplemented = [...(shape.supplemented || []), f.id];
    }

    const models = [...merged.values()];
    // 某个端点 5xx 不代表另一个端点拿到的目录不可用；只有“一个成功端点都没有”
    // 时才保留旧缓存、拒绝写入。
    if (models.length && (upstreamOk || !hardError)) {
      /*
       * 发起后发生过换号 / 换来源：这份结果属于**旧凭据**，绝不能写进新缓存。
       * 旧请求无法取消（已经打出去了），只能在这里作废；invalidate 已经用
       * force 发起了新一代请求，最终缓存由新一代决定。
       */
      if (generation !== catalogGeneration) {
        log('catalog refresh result discarded: credential/source changed');
        return { models: catalogCache.models, upstreamOk: false, stale: true };
      }
      // 目录里排掉的东西登记下来，便于在 /health 的 upstreamShape 里追溯
      shape.droppedNonChat = models.filter((m) => isNonChatModel(m)).map((m) => m.id);
      // 与写进缓存的 models 用**同一套过滤**，保证这个计数就是"桥认识几个模型"，
      // 不会因为过滤规则前后不一致而虚高。
      const kept = models.filter((m) => m.supportsToolCall !== false
        && !/^(codewise|hunyuan-image)/.test(m.id)
        && !isNonChatModel(m));
      // 过滤后还剩几个是**真的来自上游**的（FEATURED 补全项带 _supplemented 标记，
      // 要排除掉——否则补全又会把计数顶上去，等于没修）。
      const upstreamKept = kept.filter((m) => !m._supplemented).length;
      /*
       * 这次**一条上游模型都没拿到**（401/403 刷新后仍失败、端点全无 models）：
       * 绝不能拿 FEATURED 补出来的 2-3 条顶掉已有目录 —— 用户会看到"模型只剩
       * 几个"，而且要等满 5 分钟 TTL 才可能恢复。保留旧目录，把缓存时间往前拨
       * 30 秒（下次请求就会再试），并在日志里说清楚。
       */
      const nextAt = upstreamOk ? Date.now() : Date.now() - CATALOG_TTL_MS + 30_000;
      /*
       * 负缓存只在**这次真的没拿到上游目录**时启用；成功一次就清掉。
       * 否则冷启动 + 上游故障期间，每个请求都重新打两个上游端点。
       */
      if (upstreamOk) {
        catalogNextRetryAt = 0;
        catalogConsecutiveFailures = 0;
      } else {
        scheduleCatalogRetryBackoff();
      }
      if (!upstreamOk && catalogCache.models.length > 0) {
        /*
         * 保留旧目录继续服务，但把 `upstreamModelCount` 归零：这一轮**没有**
         * 从上游确认过目录，模型预校验应退回"判不了就原样转发"，而不是拿
         * 30 秒前的旧结论把未知模型打成 404。
         */
        catalogCache = { ...catalogCache, at: nextAt, upstreamModelCount: 0 };
        log('catalog refresh got no upstream models; keeping previous catalog, retry in 30s');
      } else {
      catalogCache = {
        at: nextAt,
        account: auth.userId || auth.uid || '',
        source: auth.source || '',
        models: kept.map((m) => ({
          id: m.id,
          name: m.name || m.id,
          context: m.maxInputTokens,
          maxOutput: m.maxOutputTokens,
          /*
           * 官方 GUI 的上下文选择器（300K / 600K / 1M）来自
           * `contextWindow.{defaultLength,supportedLengths}`。默认预算与上限
           * 是两回事：上限仍是 maxInputTokens，选择器只影响客户端压缩预算。
           */
          contextDefault: Number(m.contextWindow?.defaultLength) > 0 ? Number(m.contextWindow.defaultLength) : 0,
          contextOptions: normalizeContextLengths(m.contextWindow?.supportedLengths),
          /*
           * 官方模型的默认采样温度。上游目录的模型对象里**确实有这个字段**
           * （见 /health 的 upstreamShape.model），旧实现整个丢掉了 —— 面板
           * 只能写"官方未公开"，用户无法判断该填多少。`temperature: 0` 是合法值，
           * 所以用 null 表示"上游没给"，不能拿 0 当缺省。
           */
          defaultTemperature: m.temperature != null && Number.isFinite(Number(m.temperature)) && Number(m.temperature) >= 0
            ? Number(m.temperature)
            : null,
          // 只有上游明确给了 supportsImages 才落 imagesKnown；缺失当未知，
          // 避免把“没上报”误判成“不支持图片”而错误降级。
          ...(m.supportsImages === true ? { images: true, imagesKnown: true } : {}),
          ...(m.supportsImages === false ? { images: false, imagesKnown: true } : {}),
          // 基础倍率；真正展示给客户端的是按当前促销时段算出的有效倍率，
          // 见 /v1/models 的输出层。
          credits: m.credits,
          ...(Array.isArray(promotions.get(m.id)) && promotions.get(m.id).length
            ? { promotionRules: promotions.get(m.id) }
            : {}),
          // 上游的推理能力标记：supportsReasoning=true 表示该模型接受推理强度控制
          //（选择器要据此显示"推理等级"下拉）；onlyReasoning 表示该模型只能以
          // 推理模式使用。不上报数据里的这两个字段，插件就无法给模型声明
          // reasoning 元数据 —— dsh 的选择器会少一个有用的控件。
          supportsReasoning: m.supportsReasoning === true,
          /*
           * 档位首选**上游目录**的 `reasoning.supportedEfforts`（这正是官方
           * GUI 下拉里的 low/high/max）。没有这个字段时才退回按 id 的实测表
           * （见 REASONING_EFFORTS_BY_MODEL）；两者都没有则按默认三档。
           * 存 null = "上游没给，输出时走实测兜底"。
           */
          reasoningEfforts: normalizeEfforts(m.reasoning?.supportedEfforts),
          defaultReasoningEffort: typeof m.reasoning?.defaultEffort === 'string'
            ? m.reasoning.defaultEffort
            : '',
          canDisableThinking: m.reasoning?.canDisableThinking === true,
          onlyReasoning: m.onlyReasoning === true,
          /*
           * 官方模型选择器是否列出它。supplemented 项是我们按实测补的，
           * 无法据此断言"官方未上架"，所以留 null（未知），既不隐藏也不冒充。
           */
          official: m._supplemented ? null : (officialIds ? officialIds.has(m.id) : null),
          supplemented: m._supplemented === true,
          // 保留上游的说明与标签：国际版把具体型号写在 description 里，
          // 光看 id（default-model 这类档位名）无法判断它其实是哪个模型
          vendor: m.vendor,
          tags: m.tags,
          descriptionZh: m.descriptionZh,
          descriptionEn: m.descriptionEn,
          isDefault: m.isDefault,
        })),
        // 诊断用：各端点的命中数量与模型字段名
        shape,
        /**
         * 缓存里**真正来自上游目录**、且能对话的模型条数。模型预校验的启用
         * 依据（见 preflightModelError），0 表示放行一切。
         *
         * 为什么不能用 `models.length > 0`：上面的 FEATURED 补全会**无条件**
         * 把 3 个精选模型塞进来，所以哪怕两个目录端点一个模型都没给出
         * （404 / 字段改名 / 空数组 / 全被 isNonChatModel 过滤），`models`
         * 照样非空。**非空 ≠ 已知**，差的就是这个 `_supplemented` 的排除。
         *
         * 也不要拿 upstreamOk 顶替：那个变量的语义是「端点回了一个 models
         * 数组」，空数组同样算 true，它服务于 /v1/models?refresh=1 的
         * "这次刷新算不算成功"提示，与本处的「桥认识几个模型」不是一回事。
         */
        upstreamModelCount: upstreamOk && !hardError ? upstreamKept : 0,
        // 原始计数留在诊断口径里，/health 的 upstreamShape 能直接看到
        upstreamModelsSeen: upstreamModelCount,
      };
      /*
       * 目录到手后**后台**探一次拥堵（fire-and-forget）。
       *
       * 绝不能 await：负载数据回答的是"现在"，而目录是"有哪些" —— 让目录刷新
       * 等一个负载探针，等于让可用性最好的那条路径去陪跑。探到之后由
       * `currentBusyLevels()` 在输出层并进响应。
       */
      refreshBusyLevels().catch(() => {});
      }
    } else if (hardError) {
      scheduleCatalogRetryBackoff();
      log('catalog refresh failed; keeping cached catalog');
    } else {
      scheduleCatalogRetryBackoff();
    }
  } catch (e) {
    log('catalog fetch failed', e.message);
    hardError = true;
    scheduleCatalogRetryBackoff();
  }
  // 至少一个目录端点成功就算刷新成功；另一个端点的 5xx 只记在 shape.sources。
  return { models: catalogCache.models, upstreamOk };
}

/**
 * 精选模型：优先取 FEATURED 里**上游确实存在**的那些。
 *
 * 上游模型目录随地区而异——国际版（www.workbuddy.ai）就没有
 * deepseek-v4.1-flash，只有 default-model / fast-model 这类档位名。
 * 若一律照搬 FEATURED，就会报出上游根本没有的模型。
 */
/**
 * 默认视图的精选集：目录里有的用目录条目，缺的用定义兜底。
 *
 * `region` 只约束**兜底**那部分：目录里**有**的条目一律保留（它来自上游，
 * 说明这个区域确实提供它）；要拿定义补的则必须过 `regions` 过滤 ——
 * 否则国际版的默认视图里还会挂着 `deepseek-v4-pro` 这个一调就 400 的死条目。
 */
function pickFeatured(catalog, region = '') {
  const byId = new Map(catalog.map((m) => [m.id, m]));
  // 精选模型始终保留：目录里没有的用定义值补上（上游目录并不完整，
  // 例如国际版能调 deepseek-v4.1-flash，但目录里没有它）。
  //
  // ⚠️ 能力标记要跟着一起补（原先这里只补 id/name/context/maxOutput/credits）——
  // 少了 `images` / `supportsReasoning`，默认视图里的精选模型就是"纯文本 +
  // 不支持推理"，与补全路径（fetchCatalog）给的形状不一致。
  return FEATURED
    .filter((f) => byId.has(f.id) || featuredAllowedIn(f, region))
    .map((f) => byId.get(f.id) ?? {
      id: f.id,
      name: f.name,
      context: f.context,
      maxOutput: f.maxOutput,
      credits: f.credits,
      ...(f.images ? { images: true, imagesKnown: true } : {}),
      ...(f.images === false ? { images: false, imagesKnown: true } : {}),
      ...(f.supportsReasoning ? { supportsReasoning: true } : {}),
    });
}

/** 目录为空时的兜底视图：直接照 FEATURED 的定义造（过区域过滤）。 */
function fallbackCatalog(region = '') {
  return FEATURED
    .filter((f) => featuredAllowedIn(f, region))
    .map((f) => ({
      id: f.id,
      name: f.name,
      context: f.context,
      maxOutput: f.maxOutput,
      images: f.images === true,
      supportsReasoning: f.supportsReasoning === true,
    }));
}

/**
 * 把「保存的默认值」（面板 / 环境变量）与 `?limit=N`（请求级）合流成一次生效值。
 *
 * 语义：**请求级优先**。显式在 URL 里写 `limit=2` 就是"这次只要 2 个"，
 * 不该被桥里保存的那个更大的默认值放大回去（早先写成取更宽的那个，
 * 实测 `?limit=2` 在默认值 4 的情况下回了 4 个 —— 与用户的字面要求相反）。
 * 返回 `Infinity` 表示全量。
 *
 * @param {number} [requestLimit] `?limit=N` 解析后的值（非法/缺省传 0）
 */
function effectiveModelLimit(requestLimit = 0) {
  if (requestLimit > 0) return requestLimit;
  const current = effectiveModelsDefault();
  return current.mode === 'all' ? Infinity : (current.limit || 0);
}

/**
 * 精选里某个 id 的兜底条目（目录里暂时没它时用）。
 *
 * 只认**精选定义里有的** id：不在精选里、又不在当前目录里的 id，我们既不知道
 * 它的能力也不知道它还能不能用 —— 发给客户端只会得到一个必然失败的条目
 * （模型下架后尤其明显：用户点名过一个已下架的 id，不该继续挂在客户端列表里）。
 */
function fallbackCatalogEntry(id, region = '') {
  const f = FEATURED.find((x) => x.id === id);
  if (!f || !featuredAllowedIn(f, region)) return null;
  return {
    id: f.id,
    name: f.name,
    context: f.context,
    maxOutput: f.maxOutput,
    images: f.images === true,
    supportsReasoning: f.supportsReasoning === true,
  };
}

/**
 * 点名清单里**被丢掉**了哪些，以及各自为什么。
 *
 * ## 为什么需要它（2026-11-07 实机发现）
 *
 * `defaultViewModels()` 对点名清单与目录求交集：用户勾选时它在目录里，
 * 之后上游下架了就不该继续冒充"可用"（客户端会拿着它去调，必然 404）。
 * 那个过滤本身是对的，但它是**静默**的。
 *
 * 实机：保存了 `glm-5.1 / kimi-k3.1-pro / kimi-k3-1` 三个，`/v1/models` 只回 2 个。
 * `/health` 里 `ids` 有 3 个、`count` 是 2 —— 线索都在，但**必须自己比对两个
 * 数组**才能发现少了一个，而且完全看不出少的是谁、为什么。用户只会觉得
 * "我明明勾了三个"。
 *
 * 这里把那句话直接算好放进去：`{ id, reason }`。`reason` 只做事实判断、不猜：
 *   · `not-in-catalog` —— 上游目录里没有它（下架 / 改名 / 不属于当前区域）；
 *   · `not-delivered`  —— 目录里有却没给出去（理论上不该发生，出现即是缺陷）。
 *
 * @param {{ mode?: string, ids?: string[] } | null} current
 * @param {Array<{ id: string }>} catalog
 * @param {Array<{ id: string }>} delivered 实际给出的模型
 * @returns {Array<{ id: string, reason: string }>}
 */
function droppedFromIds(current, catalog, delivered) {
  if (!current || current.mode !== 'ids' || !Array.isArray(current.ids)) return [];
  /*
   * 目录为空时**一律不报**。
   *
   * `/health` 只读缓存、不 await 上游（它有 4 秒超时约束，慢探测会让控制台
   * 把桥误判成"未运行"）。所以冷启动第一次进来时目录往往是空的 ——
   * 此时"在不在目录里"**无从判断**。
   *
   * 实测踩过：复现脚本里目录还没加载，这条规则把 present-model / another-model
   * **全部**标成 `not-in-catalog`，而同一时刻 `/v1/models` 明明正常返回了它们
   * （那条路径会 await 目录）。凭空指控比静默更坏：用户会去查一个不存在的问题。
   *
   * 目录空这件事本身已有信号（`catalogSize: 0` / `catalogAt: null` /
   * `count: 0`），不需要再用一个假的 dropped 重复表达。
   */
  if (!Array.isArray(catalog) || catalog.length === 0) return [];
  const given = new Set((delivered || []).map((m) => m.id));
  const inCatalog = new Set((catalog || []).map((m) => m.id));
  return current.ids
    .filter((id) => !given.has(id))
    .map((id) => ({
      id,
      reason: inCatalog.has(id) ? 'not-delivered' : 'not-in-catalog',
    }));
}

/**
 * 默认视图（不带 `all=1`）到底给哪些模型。
 *
 * `/v1/models` 与 `/health.modelsDefault.count` **必须**走同一个函数 —— 否则
 * 面板说「一键拉取会拿到 8 个」、客户端真拉到 3 个，就是又一处自相矛盾。
 *
 * @param {Array<{ id: string, [key: string]: any }>} catalog 完整目录（可能为空）
 * @param {string} region 区域（只影响精选兜底那部分）
 * @param {number} [requestLimit] `?limit=N`
 */
function defaultViewModels(catalog, region = '', requestLimit = 0) {
  const current = effectiveModelsDefault();
  /*
   * 「只给这几个」（面板里勾选的模型）：**先于**数量规则。
   *
   * 三个来源的优先级在这一个函数里定死，别处不要再判一次：
   *   ① `?limit=N`（请求级，最具体）
   *   ② 面板/环境变量里点名的 `ids`
   *   ③ `all` / 数字 / curated
   *
   * 点名清单与目录求交集：用户勾的时候它在目录里，之后上游下架了就不该继续
   * 冒充"可用"（客户端会拿着它去调，必然 404/400）。**顺序按用户点的顺序**，
   * 因为那同时是客户端列表里的显示顺序。
   */
  if (!(requestLimit > 0) && current.mode === 'ids' && Array.isArray(current.ids)) {
    const byId = new Map(catalog.map((m) => [m.id, m]));
    return current.ids
      .map((id) => byId.get(id) ?? fallbackCatalogEntry(id, region))
      .filter(Boolean);
  }
  const wanted = effectiveModelLimit(requestLimit);
  /*
   * 精选集是**保底**：`wanted` 没设（0 = curated）时全给；设了就给到 `wanted`
   * 个 —— 包括**少于**精选数的情况。
   *
   * 早先这里写成"少于精选数就照旧全给"，看起来更安全（别把精选砍掉），
   * 但直接违背了用户的字面要求：`?limit=2` 回了 3 个。精选的用处是"默认视图
   * 先给几个"，用户显式要 2 个时，priority 是**他要 2 个**。
   */
  const slice = (list) => (wanted > 0 && wanted !== Infinity ? list.slice(0, wanted) : list);
  if (!catalog.length) return slice(fallbackCatalog(region));
  const curated = pickFeatured(catalog, region).map((u) => ({
    ...u,
    name: FEATURED.find((f) => f.id === u.id)?.name || u.name,
  }));
  if (wanted === Infinity) return catalog;
  if (wanted === 0 || wanted <= curated.length) return slice(curated);
  /*
   * 精选在前，其余按目录顺序补齐到 wanted。用 id 去重：目录里**有**的精选条目
   * 本身就在 catalog 里，不去重会重复列出同一个模型。
   */
  const seen = new Set(curated.map((m) => m.id));
  return [...curated, ...catalog.filter((m) => !seen.has(m.id))].slice(0, wanted);
}

// ── Billing / credits ────────────────────────────────────────────────────
/**
 * 计费网关与 chat 网关**不是同一个主机**：
 *   国内 chat = copilot.tencent.com，计费 = www.codebuddy.cn
 *   国际 = www.workbuddy.ai（chat 与计费同域；codebuddy.ai 登录则用 www.codebuddy.ai）
 */
/**
 * 显式覆盖计费网关。正常部署下不设，按域名推断；
 * 自建网关或验收脚本可以指到本地 stub，否则签到这条路径没法在离线环境验证。
 */
const EXPLICIT_BILLING_BASE = process.env.WORKBUDDY_BILLING_BASE || '';

function billingBase(auth) {
  if (EXPLICIT_BILLING_BASE) return EXPLICIT_BILLING_BASE;
  /*
   * 对齐官方 WorkBuddy 5.13.2 `AuthService`：国内版积分与签到统一走产品入口
   * `https://www.workbuddy.cn`（即使登录域 `X-Domain` 是 `www.codebuddy.cn`）；
   * 国际版走 `https://www.workbuddy.ai` / `https://www.codebuddy.ai`。
   */
  const endpoint = typeof auth === 'string' ? auth : String(auth?.endpoint || '');
  const domain = typeof auth === 'object' ? String(auth?.domain || '') : '';
  const hint = `${endpoint} ${domain}`.toLowerCase();
  if (hint.includes('codebuddy.ai')) return 'https://www.codebuddy.ai';
  if (hint.includes('workbuddy.ai') || hint.includes('workbuddy.cc')) return 'https://www.workbuddy.ai';
  return CN_PRIMARY_ENDPOINT;
}

/** 计费/签到请求头（对齐官方 5.13.2 `AuthService.buildHeaders` + `proxy-env2.js` + `device-token.js`）。 */
function billingHeaders(auth) {
  const region = deviceTokenRegionOf(auth);
  const uid = String(auth?.userId || auth?.uid || '');
  return {
    Authorization: `Bearer ${auth.access}`,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': 'axios/1.16.1',
    'X-Request-ID': randomBytes(16).toString('hex'),
    ...clientIdentityHeaders(region),
    'Accept-Language': region === 'global' ? 'en' : 'zh',
    ...deviceTokenHeaders(region),
    ...(uid ? { 'X-User-Id': uid } : { 'X-User-Id': '' }),
    ...(auth?.domain ? { 'X-Domain': auth.domain } : {}),
    ...(auth?.enterpriseId ? {
      'X-Enterprise-Id': auth.enterpriseId,
      'X-Tenant-Id': auth.tenantId || auth.enterpriseId,
    } : {}),
  };
}

/**
 * 向计费网关发一次 POST，返回解包后的 data。
 *
 * `timeoutMs` 必须能被调用方收紧：积分余额会在媒体提交前后各读一次，
 * 那两处要的是 5 秒预算（见 `quotaBalance`），不能因为签到之类的调用需要
 * 宽裕一点就把提交路径也拖成 15 秒。
 */
async function billingPost(auth, path, body = {}, { timeoutMs = 15000 } = {}) {
  await ensureDeviceToken(5000, auth);
  const res = await fetch(`${billingBase(auth)}${path}`, {
    method: 'POST',
    headers: billingHeaders(auth),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const envelope = await res.json().catch(() => null);
  if (!res.ok || !envelope || envelope.code !== 0) {
    throw new Error((envelope && (envelope.msg || envelope.message)) || `HTTP ${res.status}`);
  }
  return typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {};
}

/**
 * 「这个账号没有签到活动」的判据（上游常见文案：签到活动未开启或已过期）。
 *
 * 抽成一份常量：单账号领取、多账号领取、以及 `/v1/checkin` 的 POST 分支都要用它。
 * 各写一遍迟早分叉 —— 一处把令牌过期误判成「没活动」，另一处又把「没活动」报成失败。
 * 匹配必须卡在「签到活动」这个词上：只写 `已过期` 会把真故障也吞掉。
 */
const NO_CHECKIN_ACTIVITY_RE = /签到活动[^。；;]{0,12}(未开启|未开放|已过期|已结束|不存在)|no.?activity|not.?support/i;

/** 今日签到状态（只读，不改状态）。 */
async function fetchCheckinStatus(auth) {
  const d = await billingPost(auth, '/v2/billing/meter/checkin-activity-status');
  const num = (k) => (typeof d[k] === 'number' ? d[k] : 0);
  return {
    active: d.active === true,
    todayCheckedIn: d.today_checked_in === true,
    streakDays: num('streak_days'),
    dailyCredit: num('daily_credit'),
    todayCredit: num('today_credit'),
    isStreakDay: d.is_streak_day === true,
    nextStreakDay: num('next_streak_day'),
    streakBonusDays: num('streak_bonus_days'),
    streakBonusCredit: num('streak_bonus_credit'),
  };
}

/**
 * 领取今日签到奖励。
 *
 * 重复签到上游会返回非零业务码（含「已签到」），那是**幂等成功**而非失败——
 * 今天的奖励已经在账上，报成失败反而会误导用户。
 */
async function claimDailyCheckin(auth) {
  try {
    const d = await billingPost(auth, '/v2/billing/meter/daily-checkin');
    const num = (k) => (typeof d[k] === 'number' ? d[k] : 0);
    return {
      ok: true,
      already: false,
      credit: num('credit'),
      streakDays: num('streak_days'),
      isStreakDay: d.is_streak_day === true,
    };
  } catch (e) {
    const msg = String(e.message || e);
    if (/已签到|already/i.test(msg)) {
      return { ok: true, already: true, credit: 0, message: msg };
    }
    throw e;
  }
}

// ── 多账号签到：本机已登录的每个账号各自领自己那一份 ────────────────────
/**
 * 枚举本机桌面端**所有**登录态。
 *
 * 边界（重要，不要把它扩成「账号池」）：
 *   - **只读**：绝不写回 `.info`；解出来的令牌只活在本次调用的内存里，不外发、不落盘；
 *   - **只服务签到**：不参与模型请求路由，chat 永远只用当前账号（红线：单账号供给）；
 *   - 返回给控制台的只有 uid / 昵称 / 区域 / 过期时间 / 状态。
 *
 * 同一账号会留下多个快照（客户端换号时带时间戳的旧文件），按 `mtime` 取最新一份；
 * 解不开的（另一个 build 的信封）直接跳过，不影响其它账号。
 */
/** 当前桥活动登录文件所属区域（cn/intl）；空目录启动时返回空，保持自动切换语义。 */
function activeAuthRegion() {
  try {
    const raw = JSON.parse(readFileSync(AUTH_PATH, 'utf8'));
    const domain = String(raw?.auth?.domain || '');
    return domain ? regionOfDomain(domain) : '';
  } catch { return ''; }
}

async function readLocalAccounts() {
  const byUid = new Map();
  /*
   * 显式 `WORKBUDDY_AUTH_DIR` 是**覆盖**而不是追加（与 `WORKBUDDY_AUTH_FILE`
   * 语义一致）：用户/测试指了目录，就只读那一个，不去碰同机其它位置的登录态。
   * 未指定时才按 AUTH_DIRS 的平台兜底链逐个扫。
   */
  const explicit = String(process.env.WORKBUDDY_AUTH_DIR || '').trim();
  const scanDirs = explicit && isAbsolute(explicit) ? [explicit] : AUTH_DIRS;
  /*
   * 桥只识别与自己同一账号体系的桌面登录态：桥1 钉住国内版桌面文件时，
   * 共享目录里残留的国际版快照（用户已退出国际版，或别的桥恢复出来的副本）
   * 不是本桥的可用账号，不能进签到/账号列表。空目录启动时 activeRegion 为空，
   * 保持「用户登录国际版后自动切换」的既有语义。
   */
  /*
   * 只在隔离桥（BRIDGE_SCOPED_ACCOUNTS）启用区域/恢复副本过滤：
   * 默认单桥仍按原契约枚举所有区域的登录文件（多号协同配额池等依赖跨区列表）。
   */
  const activeRegion = BRIDGE_SCOPED_ACCOUNTS ? activeAuthRegion() : '';
  for (const dir of scanDirs) {
    let names = [];
    try {
      names = readdirSync(dir).filter((name) => name.endsWith('.info')
        && !(BRIDGE_SCOPED_ACCOUNTS && /\.restored-\d+\.info$/i.test(name)));
    } catch { continue; }
    for (const name of names) {
      const path = join(dir, name);
      let stat;
      let raw;
      try {
        stat = statSync(path);
        raw = JSON.parse(readFileSync(path, 'utf8'));
      } catch { continue; }
      const field = raw?.auth?.accessToken;
      if (!field) continue;
      let access = '';
      // 另一个 build 写的信封解不开：跳过这一个账号，绝不让它毒死整批
      try { access = await openAuthField(field, 'accessToken'); } catch { continue; }
      const claims = decodeJwt(access);
      const userId = String(claims.sub || '');
      if (!userId) continue;
      const previous = byUid.get(userId);
      if (previous && previous.mtimeMs >= stat.mtimeMs) continue;
      const domain = String(raw?.auth?.domain || claims.iss || '');
      if (activeRegion && regionOfDomain(domain) !== activeRegion) continue;
      let nickname = '';
      try {
        const value = raw?.account?.nickname;
        if (typeof value === 'string') nickname = value;
        else if (value) nickname = await openAuthField(value, 'nickname');
      } catch { /* 昵称只用于展示，解不开就不显示 */ }
      let refresh = '';
      try { if (raw?.auth?.refreshToken) refresh = await openAuthField(raw.auth.refreshToken, 'refreshToken'); } catch { /* 无 refreshToken 也能用 access */ }
      byUid.set(userId, {
        source: 'desktop',
        access,
        refresh,
        refreshExpiresAt: Number(raw?.auth?.refreshExpiresAt || 0),
        issuedAt: Number(raw?.auth?.lastRefreshTime || 0) || Number(claims.iat || 0) * 1000 || 0,
        userId,
        uid: userId,
        region: regionOfDomain(domain) === 'intl' ? 'global' : 'cn',
        enterpriseId: String(claims.enterprise_id || ''),
        tenantId: String(claims.tenant_id || claims.tenant || ''),
        expiresAt: Number(raw?.auth?.expiresAt || claims.exp * 1000 || 0),
        domain,
        endpoint: EXPLICIT_ENDPOINT || pickUpstream(domain),
        nickname,
        uin: String(raw?.account?.uin || ''),
        authFile: name,
        filePath: path,
        mtimeMs: stat.mtimeMs,
      });
    }
  }
  return [...byUid.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 国际版 / 国内版：判定只看**登录域名**（与 pickUpstream 同一套规则）。 */
function regionOfDomain(domain) {
  const d = String(domain || '');
  return d.includes('workbuddy.ai') || d.includes('workbuddy.cc') || d.includes('codebuddy.ai')
    ? 'intl'
    : 'cn';
}

/** 一行账号签到状态：**不含任何令牌**。 */
function accountCheckinRow(account, currentUserId) {
  const expiresAt = Number(account.expiresAt || 0);
  return {
    userId: account.userId,
    nickname: account.nickname || '',
    uin: account.uin || '',
    region: regionOfDomain(account.domain),
    domain: account.domain,
    authFile: account.authFile,
    current: String(currentUserId || '') === String(account.userId || ''),
    expired: expiresAt > 0 ? expiresAt <= Date.now() : false,
    expiresAt,
  };
}

/**
 * `GET /v1/checkin/accounts`（只读）与 `POST /v1/checkin/all`（领取）。
 *
 * 逐个串行：这些请求打向**不同网关**，并发没有收益，反而更容易触发上游限流。
 * 单个账号失败只落进它自己那一行 —— 一个账号令牌过期，不能让其它账号也领不到。
 *
 * ## 账号清单来自 `checkinAccountList()`（issue #34）
 *
 * 这里原先自己调 `readLocalAccounts()`，于是**只覆盖桌面来源**：仅通过插件
 * OAuth 登录、桌面目录没有痕迹的账号既不显示、也不被「全部领取」处理。
 * 现在与自动签到共用同一个清单函数，去重与过滤规则只有一份。
 */
async function handleCheckinAccounts(req, res, claim) {
  let current = null;
  try { current = await resolveAuth(); } catch { /* 当前账号不可用不影响其它账号 */ }
  const accounts = await checkinAccountList();
  const totals = { accounts: accounts.length, claimed: 0, already: 0, failed: 0, skipped: 0, credit: 0 };
  /*
   * 只读查询（GET）并发取各账号状态：各账号是不同登录身份/网关，只读状态
   * 互不依赖，串行会把 2 个账号的 ~350ms 叠成 ~700ms（控制台每次进页面都要
   * 等它，首屏骨架全压在最后这一条上）。先建行，再并发补 status，输出顺序
   * 与串行版一致；POST 领取（claim）仍保持逐个串行 —— 那是有副作用的领取，
   * 没有必要为了快一点去冒险撞上游限流。
   */
  if (!claim) {
    const rows = accounts.map((account) => {
      const row = accountCheckinRow(account, current?.userId);
      if (row.expired) {
        row.error = '登录已过期，请在客户端重新登录';
        totals.failed += 1;
      }
      return row;
    });
    const tasks = accounts.map(async (account, i) => {
      const row = rows[i];
      if (row.expired) return;
      try {
        row.status = await fetchCheckinStatus(account);
        // 只读接口也要标出「没有签到活动」：否则国际版账号会被当成漏签。
        if (row.status && row.status.active === false) {
          row.noActivity = true;
          totals.skipped += 1;
        }
      } catch { /* 状态是附加信息，取不到就留空，不影响其它账号 */ }
    });
    // 小并发上限：账号多时避免一次性打出几十个上游请求
    const CONCURRENCY = 4;
    let cursor = 0;
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, tasks.length) }, async () => {
      while (cursor < tasks.length) {
        const i = cursor++;
        await tasks[i];
      }
    }));
    return json(res, 200, { ok: true, claim, totals, accounts: rows });
  }
  const rows = [];
  for (const account of accounts) {
    const row = accountCheckinRow(account, current?.userId);
    if (row.expired) {
      row.error = '登录已过期，请在客户端重新登录';
      totals.failed += 1;
      rows.push(row);
      continue;
    }
    if (claim) {
      try {
        const result = await claimDailyCheckin(account);
        row.claim = result;
        if (result.already) totals.already += 1;
        else { totals.claimed += 1; totals.credit += Number(result.credit) || 0; }
      } catch (e) {
        const msg = String(e.message || e);
        /*
         * 「这个账号没有签到活动」不是失败 —— 国际版网关就没有积分活动。
         * 匹配要卡在「签到活动」这个词上：只写 `已过期` 会把令牌过期之类的
         * 真故障也误判成"没活动"，那是最容易把问题藏起来的一类写法。
         */
        if (NO_CHECKIN_ACTIVITY_RE.test(msg)) {
          row.noActivity = true;
          totals.skipped += 1;
        } else {
          row.error = shortError(msg);
          totals.failed += 1;
        }
      }
    }
    try {
      row.status = await fetchCheckinStatus(account);
      /*
       * 只读接口也要标出「这个账号没有签到活动」。
       *
       * 只靠 `claim` 时的报错来判定的话，GET 拿到的行只有 `active:false`，
       * 面板只能显示「未签」—— 用户会以为国际版账号漏签了，实际那个网关
       * 根本没有积分活动。状态里已经有 `active`，就别再让调用方自己猜。
       */
      if (row.status && row.status.active === false) {
        row.noActivity = true;
        if (!claim) totals.skipped += 1;
      }
    } catch { /* 状态是附加信息，取不到就留空，不影响领取结论 */ }
    rows.push(row);
  }
  return json(res, 200, { ok: true, claim, totals, accounts: rows });
}

// ── 每日自动签到（R11.2）────────────────────────────────────────────────
// 内存态：桥重启后重新判定（上游幂等兜底，重复签也只是「已签到」）。
// 触发点有两个：/v1/chat/completions 开头（fire-and-forget，绝不阻塞这次调用）
// 与**桥自己的定时器**（见 startAutoCheckinTimer 的说明）。
const AUTO_CHECKIN_COOLDOWN_MS = numEnv('WORKBUDDY_CHECKIN_COOLDOWN_MS', 3600000, { min: 0 }); // 失败后冷却 1 小时再试
const AUTO_CHECKIN_MAX_PER_DAY = 3;       // 当天最多试 3 次，避免对上游打无效请求
/*
 * 「全部账号今天都结束了」之后，隔多久允许**重新扫一次账号清单**。
 *
 * 为什么需要：全部 settled 的快速退出原来会一路静默到跨天，于是当天新登录的
 * 账号（尤其是只在插件里 OAuth 登录、桌面目录没有痕迹的那种）永远发现不了。
 * 30 分钟是折中：新账号最多等半小时就被捡到，而热路径仍然是内存判断
 * （只有到点那一次才真的扫目录/解凭据）。
 *
 * 0 表示禁用重新发现（退化成旧行为），给排障留出口。
 */
const AUTO_CHECKIN_REDISCOVER_MS = numEnv('WORKBUDDY_CHECKIN_REDISCOVER_MS', 30 * 60_000, { min: 0 });
/*
 * 暂时性失败（网络抖动 / 5xx / 超时）的**重试间隔**。
 *
 * 比默认的 1 小时短得多：网络抖动通常在几分钟内就恢复了，让用户白等一小时
 * 才补签是没有必要的。默认 5 分钟，且只在当天内生效（跨天归零）。
 * 可用 `WORKBUDDY_CHECKIN_TRANSIENT_COOLDOWN_MS` 调整。
 */
const AUTO_CHECKIN_TRANSIENT_COOLDOWN_MS = numEnv('WORKBUDDY_CHECKIN_TRANSIENT_COOLDOWN_MS', 5 * 60_000, { min: 0 });
/** 多账号自动签到之间的错峰间隔（默认 3s，测试上下文 0ms）：避免同 IP 同设备令牌在几十毫秒内连打多个号。 */
const AUTO_CHECKIN_ACCOUNT_GAP_MS = numEnv(
  'WORKBUDDY_CHECKIN_ACCOUNT_GAP_MS',
  process.env.NODE_TEST_CONTEXT ? 0 : 3000,
  { min: 0, max: 60_000, integer: true },
);

/**
 * 每个账号各自的当天签到进度（issue #32）。
 *
 * ## 为什么必须是"每账号一份"
 *
 * 原先这四个变量（day / done / tries / lastAt）是**全局唯一**的，整套自动签到
 * 只照顾"当前账号"一个人。多账号机器上于是出现这种确定性坏结果：
 *
 *   1. 当前账号是**国际版**（`workbuddy.ai` 网关没有积分活动）；
 *   2. 自动签到试一次 → 上游回「签到活动未开启或已过期」→ 判定 no-activity；
 *   3. 原实现把 no-activity 也写进全局 `autoCheckinDoneDay`（"当天收工"）；
 *   4. 于是**国内账号当天彻底不再被尝试** —— 明明有活动、明明没签，却一次都不签；
 *      切换账号也一样，因为那个标记是进程级的、不随账号走。
 *
 * 换号以后更糟：新账号继承了上一个账号的「今天已签成功」/「今天已试满 3 次」。
 *
 * 现在每天的签到状态按 `uid` 分桶，一个账号的「无活动」「已签」「失败冷却」
 * 都只影响它自己。当前账号仍然排在最前面（兼容单账号与 `api-key` 这类没有
 * uid 的来源，它们共用 `key` 为空的桶）。
 *
 * @type {Map<string, { day: string, done: boolean, tries: number, lastAt: number, result: string, credit: number | null, cooldownMs?: number }>}
 */
const autoCheckinByAccount = new Map();

/** 当前账号最近一次自动签到的结果（`/health` 与面板的信号源，全局取最近一次）。 */
let autoCheckinState = null;
/** 是否有一轮 autoCheckin 正在进行（全局闸门：别让定时器与请求路径同时开跑）。 */
let autoCheckinInflight = null;
/**
 * 上次**真正扫过**账号清单（桌面登录目录 + 插件凭据）的时刻。
 *
 * 与 `autoCheckinByAccount` 配合实现"周期性重新发现"：全部账号都已 settled 时
 * 快速退出只挡 `AUTO_CHECKIN_REDISCOVER_MS` 之内，超过就放行再扫一次，
 * 这样当天新登录的账号不会永远发现不了。
 */
let autoCheckinLastScanAt = 0;

/**
 * 给**非管理面**调用方看的自动签到状态。
 *
 * 去掉一切账号标识（`key` / `label` / 逐账号明细），只留"今天这台机器上自动
 * 签到发生过没有、结果是什么"。client key 只能聊天，不该知道本机有几个号、是谁
 * —— 那是 `/v1/checkin/accounts` 那种管理面才给的信息。
 *
 * 保留 `at` 是刻意的：面板与插件靠它判断「刚又签了一次」并刷新签到卡片，
 * 而它们的调用方是 local，走的是完整视图；这条降级视图只给不属于本机的客户端。
 */
function autoCheckinPublicView() {
  if (!autoCheckinState) return null;
  const { at, result, credit } = autoCheckinState;
  return {
    at: at || '',
    result: typeof result === 'string' ? result : '',
    ...(typeof credit === 'number' ? { credit } : {}),
  };
}

/** 取（或重置）某个账号当天的签到进度。跨天自动归零。 */
function autoCheckinSlot(accountKey, today) {
  const key = String(accountKey || '');
  let slot = autoCheckinByAccount.get(key);
  if (!slot || slot.day !== today) {
    // `cooldownMs` 逐槽可覆盖：暂时性失败用短冷却，业务错误回落到全局默认
    slot = { day: today, done: false, tries: 0, lastAt: 0, result: '', credit: null, cooldownMs: 0 };
    autoCheckinByAccount.set(key, slot);
  }
  return slot;
}

/**
 * 这个失败是**暂时性**的吗（网络抖动 / 上游 5xx / 超时）？
 *
 * 用户反馈（issue #32 后续）：「实际日志曾出现 `fetch failed`；连续三次失败后
 * 当天停止尝试，网络恢复后也没有再次自动重试。」
 *
 * 区分它的意义：`tries >= 3` 的**当天上限**是为了别对上游打无效请求 ——
 * 那是给"业务错误"（令牌过期、参数不对、活动不存在）设的，因为重试一万次
 * 结果也一样。但网络抖动不一样：网一恢复就该能签，把它也锁到跨天是过度惩罚。
 *
 * 判据只认明确的暂时性特征（ENOTFOUND / ECONNRESET / timeout / 5xx / 网关错误），
 * 业务错误不会被误判成暂时性 —— 宁可少重试，也不要对真错误反复打。
 *
 * @param {unknown} error
 */
function isTransientCheckinError(error) {
  const err = /** @type {{ code?: unknown, message?: unknown }} */ (error) || {};
  const code = String(err.code || '');
  const msg = String(err.message || error || '');
  if (/^(ENOTFOUND|EAI_AGAIN|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH)$/.test(code)) {
    return true;
  }
  // 上游 5xx / 网关错误 / 明确的重置连接
  return /\b(50[0-9]|502|503|504)\b/.test(msg)
    || /fetch failed|socket hang up|network|timeout|timed out|ECONNRESET|ENOTFOUND/i.test(msg);
}
/**
 * 这个账号今天还需要试吗？
 *
 * 四种"今天不用再管"的情形分开表达，日志里才能看出到底卡在哪一条：
 * `done`（已签/无活动）、`tries`（暂时性失败试满上限）、`cooldown`（失败后间隔内）。
 *
 * 注意 `tries` 现在只挡**暂时性失败**：业务错误（令牌过期、活动不存在）第一次
 * 就该收工，而网络抖动最多试 `AUTO_CHECKIN_MAX_PER_DAY` 次；跨过上限后再遇到
 * 一次成功就会 `done`，不会因为历史失败被永久挡住（跨天也会归零）。
 */
function autoCheckinSkipReason(slot, now) {
  if (slot.done) return 'done';
  if (slot.tries >= AUTO_CHECKIN_MAX_PER_DAY) return 'tries';
  /*
   * 冷却时长**逐槽可覆盖**：暂时性失败用短冷却（5 分钟），业务错误用默认的
   * 1 小时。`slot.cooldownMs` 为 0/未设时回落到全局默认。
   */
  const cooldownMs = Number(slot.cooldownMs) > 0 ? Number(slot.cooldownMs) : AUTO_CHECKIN_COOLDOWN_MS;
  if (slot.lastAt && now - slot.lastAt < cooldownMs) return 'cooldown';
  return '';
}

/**
 * 一个待签账号：`{ key, label, auth }`。`auth` 是**该账号自己**的凭据。
 *
 * 账号清单由 {@link checkinAccountList} 提供（桌面 + 插件已合并去重），
 * 这里只做两件无害的事：
 *   1. 当前账号排在最前（单账号机器走这一个，行为与旧版一致）；
 *   2. 把统一记录转成签到循环要的 `{ key, label, auth }` 形状。
 *
 * **去重与过期过滤不在这一层**：它们属于"本机有哪些可用账号"的语义，
 * 与签到页共用一份实现。早先把它们写在这里，结果 issue #34 的签到页
 * 漏掉插件账号时，改完这边那边还是错的。
 */
function autoCheckinTargets(currentAuth, accounts) {
  const targets = [];
  const seen = new Set();
  const push = (key, label, auth) => {
    if (!auth || !key || seen.has(key)) return;
    seen.add(key);
    targets.push({ key, label, auth });
  };
  // 当前账号优先：它的结果会作为 /health 的顶层结论
  if (currentAuth) push(String(currentAuth.userId || currentAuth.uid || ''), 'current', currentAuth);
  for (const account of accounts || []) {
    const key = String(account.userId || '');
    if (!key) continue;
    push(key, account.nickname || key.slice(0, 8), account);
  }
  return targets;
}

/**
 * 插件凭据 → 与桌面账号**同形状**的记录。
 *
 * 为什么必须统一形状：`accountCheckinRow()` 读 `userId` / `uin` / `authFile` /
 * `expiresAt`（毫秒数），`claimDailyCheckin()` 经由 `billingHeaders()` 读 `access`。
 * 而插件凭据的字段名不同（`uid` / `accessToken` / `expiresAtMs`），不转一手
 * 就会在签到页显示成一堆空字段、领取时拿到 `Bearer undefined`。
 *
 * `authFile` / `uin` 留空：插件凭据里没有这两个信息，伪造只会让面板显示假数据。
 *
 * @param {{
 *   uid?: string, userId?: string,
 *   accessToken?: string, refreshToken?: string,
 *   enterpriseId?: string,
 *   expiresAtMs?: number, expiresAt?: number,
 *   domain?: string, endpoint?: string, region?: string, nickname?: string,
 * }} cred `readAllPluginCredentials()` 的产物
 */
function pluginAccountShape(cred) {
  const uid = String(cred?.uid || cred?.userId || '');
  return {
    source: 'plugin',
    access: String(cred?.accessToken || ''),
    refresh: String(cred?.refreshToken || ''),
    userId: uid,
    enterpriseId: String(cred?.enterpriseId || ''),
    expiresAt: Number(cred?.expiresAtMs || cred?.expiresAt || 0),
    domain: String(cred?.domain || ''),
    endpoint: String(cred?.endpoint || ''),
    region: cred?.region === 'global' || /workbuddy\.ai|workbuddy\.cc|codebuddy\.ai/i.test(String(cred?.domain || '')) ? 'global' : 'cn',
    nickname: String(cred?.nickname || ''),
    uin: '',
    authFile: '',
    mtimeMs: 0,
  };
}

/**
 * 签到链路共用的账号清单：**桌面登录态 + 插件 OAuth**，按 uid 去重。
 *
 * ## 为什么要有这一个函数（issue #34）
 *
 * 上一轮我给**自动签到**加了插件来源，但用户随即发现**签到页与「全部领取」**
 * 仍然只覆盖桌面来源 —— 因为 `handleCheckinAccounts()` 还自己调
 * `readLocalAccounts()`。同一份"本机有哪些账号"的语义散在两处，必然一处修了
 * 另一处漏。
 *
 * 现在三处（自动签到 / `GET /v1/checkin/accounts` / `POST /v1/checkin/all`）
 * 全部走这里，去重与过滤规则只有一份：
 *   · 按 uid 去重，**桌面凭据优先**（桌面那份随用户实际登录刷新，插件那份可能
 *     已过期；同一账号两边都登录过时用桌面那份去领）；
 *   · 跳过**已过期**与**缺令牌**的条目 —— `billingHeaders()` 不会刷新令牌，
 *     拿过期的去打上游只会换来 401，还白占当天的重试额度。
 *
 * 这里**不**过滤 `noActivity`：国际版无活动是"领取时才知道"的事实，
 * 签到页要把它显示出来，而不是从清单里悄悄消失。
 *
 * @returns {Promise<Array<{
 *   source?: string, userId?: string, uid?: string,
 *   access?: string, refresh?: string, expiresAt?: number,
 *   domain?: string, endpoint?: string, nickname?: string,
 *   enterpriseId?: string, uin?: string, authFile?: string, mtimeMs?: number,
 *   region?: string,
 * }>>} 同形状的账号记录（桌面优先顺序）
 */
async function checkinAccountList() {
  /*
   * 多桥独立账号视图：数据源直接收敛为本桥生效凭据，不进入桌面/插件全量枚举。
   * 签到页、全部领取、自动签到、/v1/quota/all 共用这个函数，所以一处收口全部生效。
   */
  if (BRIDGE_SCOPED_ACCOUNTS) {
    try {
      const auth = await resolveAuth();
      if (!auth || !auth.userId || !auth.access) return [];
      const expired = Number(auth.expiresAt || 0) > 0 && Number(auth.expiresAt) <= Date.now();
      if (expired) return [];
      return [{
        source: auth.source || '',
        access: auth.access,
        refresh: auth.refresh || '',
        userId: auth.userId,
        enterpriseId: auth.enterpriseId || '',
        expiresAt: Number(auth.expiresAt || 0),
        domain: auth.domain || '',
        endpoint: auth.endpoint || '',
        nickname: auth.nickname || '',
        uin: auth.uin || '',
        authFile: auth.source === 'desktop' ? AUTH_PATH : '',
        mtimeMs: 0,
        region: auth.region || '',
      }];
    } catch { return []; }
  }
  const [desktopRaw, pluginRaw] = await Promise.all([
    safeLocalAccounts(),
    safePluginAccounts(),
  ]);
  const now = Date.now();
  const usable = (rec) => {
    if (!rec || !rec.userId || !rec.access) return false;
    return !(rec.expiresAt > 0 && rec.expiresAt <= now);
  };
  const desktopByUid = new Map();
  for (const rec of desktopRaw || []) {
    if (!usable(rec)) continue;
    const key = String(rec.userId);
    if (!desktopByUid.has(key)) desktopByUid.set(key, rec);
  }
  const byUid = new Map();
  // 健康插件 OAuth 凭据优先占位：桌面登出吊销不会拖垮同 uid 仍存活的独立插件会话；
  // 顺手补齐桌面记录里的 uin，方便下游按账号编号对齐别名。
  for (const cred of pluginRaw || []) {
    if (!isPluginCredentialHealthy(cred, { now, allowRefreshable: false })) continue;
    const rec = pluginAccountShape(cred);
    if (!usable(rec)) continue;
    const key = String(rec.userId);
    if (!key || byUid.has(key)) continue;
    const desk = desktopByUid.get(key);
    if (desk?.uin && !rec.uin) rec.uin = desk.uin;
    if (desk?.nickname && !rec.nickname) rec.nickname = desk.nickname;
    byUid.set(key, rec);
  }
  for (const [key, rec] of desktopByUid) {
    if (!byUid.has(key)) byUid.set(key, rec);
  }
  return [...byUid.values()];
}

async function safePluginAccounts() {
  try {
    return await readAllPluginCredentials();
  } catch {
    return [];
  }
}

/**
 * 本机已登录账号（只用于自动签到，失败一律当成"没有别的账号"）。
 *
 * `readLocalAccounts()` 要扫目录、解信封，失败原因很多（另一个 build 写的、
 * 文件被占用…）。自动签到是后台补偿动作，扫不到就只签当前账号 —— 绝不能因为
 * 一次枚举失败把当前账号也拖住。
 */
async function safeLocalAccounts() {
  try {
    return await readLocalAccounts();
  } catch {
    return [];
  }
}

/**
 * 触发一轮自动签到（不 await）。失败策略写死，避免对上游打无效请求：
 * 失败后冷却 1 小时、每账号每天最多 3 次；上游「已签到」按**成功**处理。
 *
 * ## 与旧实现的三处差别（都是 issue #32 的点）
 *
 *   1. **按账号独立**：本机每个已登录账号各有自己的 day/done/tries/lastAt，
 *      一个账号「无活动」或「失败」不阻止其它账号；
 *   2. **不切换当前账号**：只是拿各自的令牌去各自的网关领，`resolveAuth()`
 *      与模型路由一个字都不动（红线仍然是「单账号供给」）；
 *   3. **当前账号不可用时也照样照顾其它账号**：以前 `resolveAuth()` 抛错
 *      （没登录 / 过期）整轮直接结束，本机其它账号明明能签也不签。
 */
function maybeAutoCheckin() {
  if (!AUTO_CHECKIN_ENABLED) return;
  if (autoCheckinInflight) return;

  const now = Date.now();
  const today = localDay(now);
  // 跨天：整张表只保留今天的桶（历史上按账号记的那些直接丢弃，键会自然重建）
  for (const [key, slot] of autoCheckinByAccount) {
    if (slot.day !== today) autoCheckinByAccount.delete(key);
  }
  /*
   * ## 快速退出：**别让每条模型请求都去扫登录目录**
   *
   * 这个函数挂在 `/v1/chat/completions`、`/v1/messages`、`/v1/responses` 三个
   * 入口上（fire-and-forget），也就是每个 token 流都会碰一次。而 issue #32 之后
   * 它要做的事比原来重得多：`resolveAuth()` + `readLocalAccounts()`（扫目录、
   * 逐个解 at-rest 信封、解 JWT）+ 插件凭据 + 最多三次上游往返。
   *
   * 原先只有一个「已签」闸门，一次网络往返就可能撞上好几条并发请求 ——
   * 每次都要把上面这套全跑一遍，纯属白烧 CPU 和目录 I/O。这里在**进入异步之前**
   * 就按"今天还有没有活要干"挡掉：
   *
   *   · 所有已知账号今天都已结束（done / 试满 / 冷却中）→ 直接返回；
   *   · 例外 1：`autoCheckinByAccount` 为空（桥刚起、还没跑过）时必须放行；
   *   · 例外 2：**距上次真正扫过账号已超过 `AUTO_CHECKIN_REDISCOVER_MS`** 也放行。
   *
   * 例外 2 是用户反馈的修复（issue #32 后续）：原来"全部结束"等于**永久**静默
   * 到跨天 —— 当天新登录的账号（尤其是只在插件里 OAuth 登录、桌面目录没有痕迹
   * 的那种）永远发现不了。现在每 30 分钟允许重新扫一次账号清单，热路径成本
   * 仍然只是内存判断，只有到点那一次才真的碰磁盘。
   */
  if (autoCheckinByAccount.size && now - autoCheckinLastScanAt < AUTO_CHECKIN_REDISCOVER_MS) {
    let allSettled = true;
    for (const slot of autoCheckinByAccount.values()) {
      if (!autoCheckinSkipReason(slot, now)) { allSettled = false; break; }
    }
    if (allSettled) return;
  }

  autoCheckinInflight = (async () => {
    let currentAuth = null;
    let currentError = null;
    try { currentAuth = await resolveAuth(); } catch (e) { currentError = e; }

    /*
     * 枚举账号清单：桌面登录态 + 插件 OAuth 凭据。
     *
     * **不再因为"当前账号已结束"就跳过枚举**。原来那句
     * `currentSettled ? [] : await safeLocalAccounts()` 会让当前账号签完之后
     * 其它账号当天再也进不来 —— 尤其是只在插件里 OAuth 登录、桌面目录没有
     * 痕迹的那些号（issue #32 后续反馈）。
     * 成本由上面的 `AUTO_CHECKIN_REDISCOVER_MS` 闸门控制（30 分钟才真扫一次），
     * 不是每条模型请求都付。
     */
    /*
     * 扫描**真正成功**（目标清单已算出来）之后才记录时刻。
     *
     * `checkinAccountList()` 内部两个 safe* 都吞异常，但它自己仍可能因数据形状
     * 意外抛错。抢先把时间戳推前，会让这一轮的失败被记成"刚扫过"，
     * 于是又白等 AUTO_CHECKIN_REDISCOVER_MS（30 分钟）才重试。
     */
    const accounts = await checkinAccountList();
    const targets = autoCheckinTargets(currentAuth, accounts);
    autoCheckinLastScanAt = Date.now();
    if (!targets.length) {
      // 一个凭据都拿不到：如实记账（面板据此显示原因），但不制造无谓重试。
      autoCheckinState = {
        at: new Date().toISOString(),
        result: 'error',
        error: shortError(currentError || new Error('no usable credential for auto check-in')),
      };
      log('auto checkin', 'no-account', autoCheckinState.error);
      return;
    }

    const results = [];
    let upstreamAttempts = 0;
    for (const target of targets) {
      const slot = autoCheckinSlot(target.key, today);
      const skip = autoCheckinSkipReason(slot, now);
      if (skip) {
        // 已经结束的账号不重复打上游；但仍然让它出现在结果里，日志才完整。
        results.push({
          key: target.key,
          label: target.label,
          result: slot.result || 'skipped',
          skip,
          ...(typeof slot.credit === 'number' ? { credit: slot.credit } : {}),
        });
        continue;
      }
      if (target.auth && target.auth.source !== 'api-key' && accountPollingPaused(target.auth)) {
        const skipKind = accountKnownRestricted(target.auth) ? 'account-restricted' : 'credential-rejected';
        // 标记当日已 settled，否则后续每条 chat 请求都会以为还有未签到账号、反复扫盘解凭据并刷屏日志。
        slot.result = 'skipped';
        slot.done = true;
        results.push({
          key: target.key,
          label: target.label,
          result: 'skipped',
          skip: skipKind,
        });
        continue;
      }
      if (upstreamAttempts > 0 && AUTO_CHECKIN_ACCOUNT_GAP_MS > 0) {
        await sleep(AUTO_CHECKIN_ACCOUNT_GAP_MS);
      }
      upstreamAttempts += 1;
      slot.lastAt = now;
      slot.tries += 1;
      try {
        /*
         * 当前账号的凭据可能已过期（resolveAuth 只读文件、不续期）：拿过期 access
         * 去领只会换回 401，随后被当成业务错误「当天收工」—— 明明有 refresh token
         * 可续期。与 callUpstream 同口径：临期/过期且有 refresh 时先续一次再领。
         */
        let claimAuth = target.auth;
        if (claimAuth.source !== 'api-key' && claimAuth.refresh
          && Number(claimAuth.expiresAt || 0) - REFRESH_SKEW_MS < Date.now()) {
          const next = await refreshAuthFor(claimAuth).catch(() => null);
          if (next) claimAuth = next;
        }
        const claim = await claimDailyCheckin(claimAuth);
        // 上游「已签到」是成功，不是失败（复用 claimDailyCheckin 的幂等语义）
        slot.result = claim.already ? 'already' : 'ok';
        slot.credit = typeof claim.credit === 'number' ? claim.credit : 0;
        slot.done = true;
        results.push({
          key: target.key,
          label: target.label,
          result: slot.result,
          credit: slot.credit,
        });
      } catch (e) {
        const msg = shortError(e);
        /*
         * 「没有签到活动」= 这个账号（通常是国际版网关）没有积分活动。
         *
         * 判据必须与 `/v1/checkin` 用同一份正则：那边已经把「令牌过期」之类
         * 真故障和「签到活动未开启」分开了，这里再写一套迟早分叉。
         * 无活动的账号当天收工（它永远不会有活动），但**只收它自己**。
         */
        const noActivity = NO_CHECKIN_ACTIVITY_RE.test(msg);
        slot.result = noActivity ? 'no-activity' : 'error';
        if (noActivity) {
          // 这个号永远不会有活动：当天收工，但只收它自己
          slot.done = true;
        } else if (isTransientCheckinError(e)) {
          /*
           * 暂时性失败（网络抖动 / 5xx / 超时）：用**短冷却**并保留 `done=false`，
           * 让网络一恢复就能补签。
           *
           * 用户反馈：「实际日志曾出现 `fetch failed`；连续三次失败后当天停止
           * 尝试，网络恢复后也没有再次自动重试。」—— 三次上限本来是给业务错误
           * 设的（重试一万次结果一样），套在网络失败上就是过度惩罚。
           * 现在网络失败走 `AUTO_CHECKIN_TRANSIENT_COOLDOWN_MS`（默认 5 分钟），
           * 配合 30 分钟一次的重新发现闸门，当天会持续有机会补上；跨天自然归零。
           */
          slot.cooldownMs = AUTO_CHECKIN_TRANSIENT_COOLDOWN_MS;
          results.push({
            key: target.key,
            label: target.label,
            result: slot.result,
            error: msg,
            transient: true,
          });
          log('auto checkin', `${target.label || target.key}:transient`, msg);
          continue;
        } else {
          // 业务错误（令牌过期 / 权限 / 参数）：重试没有意义，当天收工并保留原因
          slot.done = true;
        }
        results.push({
          key: target.key,
          label: target.label,
          result: slot.result,
          error: noActivity ? undefined : msg,
        });
      }
    }

    const current = results.find((r) => r.key === String(currentAuth?.userId || currentAuth?.uid || '')) || results[0];
    autoCheckinState = {
      at: new Date().toISOString(),
      result: current?.result || 'error',
      ...(typeof current?.credit === 'number' ? { credit: current.credit } : {}),
      ...(current?.error ? { error: current.error } : {}),
      // 多账号明细（不含任何令牌）：面板/控制台据此说明"另一个号签到了"。
      accounts: results.map((r) => ({
        key: r.key,
        label: r.label,
        result: r.result,
        ...(r.skip ? { skip: r.skip } : {}),
        ...(typeof r.credit === 'number' ? { credit: r.credit } : {}),
        ...(r.error ? { error: r.error } : {}),
      })),
    };
    for (const row of results) log('auto checkin', `${row.label || row.key}:${row.result}`, row.credit ?? row.error ?? '');
  })().catch((e) => {
    // 兜底：任何未预期的异常也不能让 inflight 卡死（否则之后再也不自动签）。
    autoCheckinState = { at: new Date().toISOString(), result: 'error', error: shortError(e) };
    log('auto checkin', 'unexpected', autoCheckinState.error);
  }).finally(() => {
    autoCheckinInflight = null;
  });
}

/**
 * 桥自己的每日签到定时器。
 *
 * **为什么必须有这个**：签到原先只挂在 `/v1/chat/completions` 开头 ——
 * 也就是说「有人调模型」才顺带签一次。但**桥才是常驻后台的那个进程**，
 * 而用户完全可能一整天不调模型（刚装好还没接客户端、周末没写代码、
 * 只用网页版而没走这个桥……）。
 *
 * 实测就撞上了：桥从 13:03 一直跑着，10-07 一整天**没有一条模型请求**，
 * 于是**一次签到都没发生**，用户晚上打开控制台才发现还得手动签。
 *
 * 控制台侧的 hourly 定时覆盖不了这种情况 —— 它要求控制台开着，而控制台
 * 恰恰是用户平时会关掉的那个（关掉后桥会留下，这是刻意的）。
 * 所以「按天自动」这件事必须由常驻的那一方负责。
 *
 * 间隔取 1 小时与失败冷却同频：`maybeAutoCheckin` 自己会挡掉重复调用
 * （当天成功过、超次数、冷却中都会直接返回），这里不需要再判。
 */
function startAutoCheckinTimer() {
  if (!AUTO_CHECKIN_ENABLED) return;
  // 启动后先等一会儿再试：上游连接预热与目录抓取都在开头，别挤在一起。
  // 可调是为了让测试不必真等 20 秒（生产环境没有理由改它）。
  const kickMs = numEnv('WORKBUDDY_CHECKIN_KICK_MS', 20000, { min: 0 });
  const kick = () => maybeAutoCheckin();
  setTimeout(kick, kickMs).unref?.();
  setInterval(kick, AUTO_CHECKIN_COOLDOWN_MS).unref?.();
}


/**
 * 读一次余额的**总预算**（企业接口 + 可能的个人套餐回退共用这一份）。
 *
 * 抽成环境变量是为了能被压到毫秒级做回归测试：测试要验证的正是
 * 「企业接口超时后回退只花剩下的时间」，而这个行为在 15 秒尺度上没法断言。
 */
const QUOTA_TIMEOUT_MS = numEnv('WORKBUDDY_QUOTA_TIMEOUT_MS', 15_000, { min: 100 });

/**
 * 回退到个人套餐端点的最低剩余预算。
 *
 * 企业接口若把预算吃干（超时），剩下的几毫秒不可能拿到结果，直接放弃回退，
 * 而不是发一个注定被 abort 的请求。企业接口**快速失败**时剩余预算充足，
 * 回退照常工作。
 */
const MIN_QUOTA_FALLBACK_MS = 250;

/**
 * `quotaBalance()` 用的预算（媒体提交前后各读一次）。
 *
 * 5000 是刻意小的：这两次读取串在提交链路上，读不到余额就放弃，
 * 不该让一次提交在估算上先花掉十几秒。
 */
const QUOTA_BALANCE_TIMEOUT_MS = numEnv('WORKBUDDY_QUOTA_BALANCE_TIMEOUT_MS', 5_000, { min: 100 });

/**
 * 企业/教育账号的配额。
 *
 * 企业号（含 WorkBuddy 教育公益版，登录凭据带 enterprise_id）的月度额度不在
 * 个人套餐端点（ProductCode=p_tcaca）里：那边返回 Accounts=null，面板会显示 0。
 * 上游客户端对企业号改走 `get-enterprise-user-usage`（limitNum 总额、credit 已用），
 * 这里对齐同一口径，避免把可用余额误报成 0。
 */
async function fetchEnterpriseQuota(auth, { timeoutMs = QUOTA_TIMEOUT_MS } = {}) {
  const data = await billingPost(
    auth,
    '/v2/billing/meter/get-enterprise-user-usage',
    {},
    { timeoutMs },
  );
  const usage = data?.Response?.Data && typeof data.Response.Data === 'object' ? data.Response.Data : data;
  const rawLimit = usage?.limitNum;
  const limit = Number(rawLimit);
  /*
   * `Number(null)` / `Number('')` 都是 0：上游把 limitNum 漏成空值时，
   * 旧写法会把它当成「额度 0」直接返回，又回到「企业号恒显示 0」。
   * 空值必须按「没有可用配额数据」处理，交给回退路径。
   */
  if (rawLimit === null || rawLimit === undefined
    || (typeof rawLimit === 'string' && rawLimit.trim() === '')
    || !Number.isFinite(limit)) {
    throw new Error('enterprise usage response has no usable limitNum');
  }
  const unlimited = limit < 0;
  const rawCredit = usage?.credit;
  const used = Number(rawCredit);
  /*
   * 限额账号的 `credit` 是唯一能算出剩余量的字段；缺失时按 0 处理会把
   * 「已用未知」报成「一分没用」，余额被高估。不限量账号不依赖它。
   */
  if (!unlimited && (rawCredit === null || rawCredit === undefined
    || (typeof rawCredit === 'string' && rawCredit.trim() === '')
    || !Number.isFinite(used))) {
    throw new Error('enterprise usage response has no usable credit');
  }
  const total = unlimited ? -1 : Math.max(0, limit - (Number.isFinite(used) ? used : 0));
  const result = {
    total,
    unlimited,
    packages: unlimited ? [] : [{
      name: '企业/教育月度额度',
      remain: total,
      size: limit,
      monthly: true,
      expiresAt: usage?.cycleEndTime || undefined,
    }],
    productCode: 'enterprise',
    used: Number.isFinite(used) ? used : 0,
    cycleStartTime: usage?.cycleStartTime,
    cycleEndTime: usage?.cycleEndTime,
    cycleResetTime: usage?.cycleResetTime,
  };
  recordQuotaSnapshot(result, auth);
  return result;
}

/**
 * 把积分数字收敛到两位小数。
 *
 * 上游的精确字段是字符串（如 `477.71000003`），直接累加会出现
 * `1977.7100000300002` 这类浮点尾巴；展示与比较都按两位小数。
 */
const roundCredits = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

/**
 * 个人积分余额的**权威口径**：`POST /billing/meter/get-user-resource-summary`。
 *
 * 为什么不用 `get-user-resource` 的 Accounts 自己求和（issue #37）：
 *   - 那个接口把「资源点包」（`CapacityUnit: "point"`，例如体验版送的 15000 点）
 *     也列在 Accounts 里。它和 credits 是两种计价单位，直接累加会把余额
 *     虚报一个数量级（15000 点 + 2100 积分 = 17100）。
 *   - 它只给整数 `CycleCapacityRemain`，精确值在 `CycleRemainCapacity` 字符串里；
 *     客户端「套餐与积分」页面显示的是 `TotalCredits`（两位小数的精确值）。
 *
 * 注意路径**没有 `/v2`**：`/v2/billing/meter/get-user-resource-summary` 是 404，
 * 客户端走的就是 `/billing/meter/get-user-resource-summary`，body 为 `{}`。
 *
 * @returns {Promise<{total:number, packages:Array<{packageCode:string, remain:number, size:number}>, subscriptionName:string}>}
 */
async function fetchQuotaSummary(auth, { timeoutMs = QUOTA_TIMEOUT_MS } = {}) {
  await ensureDeviceToken(5000, auth);
  const res = await fetch(`${billingBase(auth)}/billing/meter/get-user-resource-summary`, {
    method: 'POST',
    headers: billingHeaders(auth),
    body: '{}',
    signal: AbortSignal.timeout(timeoutMs),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.code !== 0) {
    throw new Error((body && (body.msg || body.message || body.error_msg)) || `HTTP ${res.status}`);
  }
  const data = body?.data;
  if (!data || typeof data !== 'object') throw new Error('resource summary has no data');
  const toNum = (v) => {
    if (v === null || v === undefined || v === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };
  const rawPackages = Array.isArray(data.Packages) ? data.Packages : null;
  if (!rawPackages && !Number.isFinite(toNum(data.TotalCredits))) {
    throw new Error('resource summary has neither Packages nor TotalCredits');
  }
  const packages = [];
  for (const p of rawPackages || []) {
    if (!p || typeof p !== 'object') continue;
    /* 只认 credits；point 等其它单位即使出现在这里也不算积分 */
    const unit = String(p.CapacityUnit || '').trim().toLowerCase();
    if (unit && unit !== 'credits') continue;
    const remain = toNum(p.CycleRemainCapacity);
    if (!Number.isFinite(remain)) continue;
    const size = toNum(p.CycleTotalCapacity);
    packages.push({
      packageCode: String(p.PackageCode || ''),
      remain: Math.max(0, remain),
      size: Number.isFinite(size) ? Math.max(0, size) : 0,
    });
  }
  const totalRaw = toNum(data.TotalCredits);
  const total = Number.isFinite(totalRaw) ? Math.max(0, totalRaw) : packages.reduce((n, p) => n + p.remain, 0);
  return {
    total: roundCredits(total),
    packages: packages.map((p) => ({ ...p, remain: roundCredits(p.remain), size: roundCredits(p.size) })),
    subscriptionName: String(data.SubscriptionPackageName || ''),
  };
}

/**
 * 只读查询积分余额（按套餐聚合）。
 *
 * 该端点不会消耗积分，可安全地按需调用。月度套餐（CapacityType=4）看
 * CycleCapacityRemain，一次性套餐看 CapacityRemain。
 * 到期时刻不能只读 ExpiredTime：上游对非月度包经常把它留空，真实到期写在
 * CycleEndTime（如裂变包 2026-11-16）；月度包的 CycleEndTime 是本周期结束。
 *
 * ## 口径（issue #37）
 *
 * `total` / `packages` **只统计 credits**。资源点包（`CapacityUnit: "point"`）
 * 不是积分，不能加进余额；它们被单独收进 `nonCreditPackages` 供排查，不参与
 * `total`。`total` 优先取 `get-user-resource-summary` 的 `TotalCredits`（与客户端
 * 「套餐与积分」一致）；摘要接口不可用时退回 `get-user-resource` 的 credits 包
 * 精确字段求和。名称/到期时间/是否月度仍来自 `get-user-resource`。
 */
async function fetchQuota(auth, { timeoutMs = QUOTA_TIMEOUT_MS } = {}) {
  /*
   * 预算按**整次读取**算，不是每个端点各给一份。
   *
   * `quotaBalance()` 在媒体提交前后各调一次，传的是 5000ms；若企业接口
   * 独占 5s、失败回退个人套餐再独占 5s，一次读余额就能占掉 10s（20s 的
   * 上限由此而来）。先落一个 deadline，回退时只花剩下的时间。
   */
  const deadline = Date.now() + timeoutMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  /** 企业接口的失败原因：回退到个人端点后仍为空时要如实报出去，而不是返回假 0。 */
  let enterpriseError = null;
  if (auth.enterpriseId) {
    try {
      return await fetchEnterpriseQuota(auth, { timeoutMs: remaining() });
    } catch (e) {
      /*
       * 预算已经耗光就别再撞一次上游：剩下的几毫秒只会变成一个必然被
       * abort 的请求，既拿不到余额，还可能在上游侧留下一条无意义的调用。
       * 直接把企业接口的错抛出去 —— 调用方本来就要处理"读不到余额"。
       */
      if (remaining() < MIN_QUOTA_FALLBACK_MS) {
        log('enterprise quota failed and budget is spent; not falling back', e.message);
        throw e;
      }
      enterpriseError = e;
      log('enterprise quota failed; falling back to personal packages', e.message);
    }
  }
  const pad = (n) => String(n).padStart(2, '0');
  const fmt = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    + ` ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const now = new Date();

  await ensureDeviceToken(5000, auth);
  const res = await fetch(`${billingBase(auth)}/v2/billing/meter/get-user-resource`, {
    method: 'POST',
    headers: billingHeaders(auth),
    body: JSON.stringify({
      PageNumber: 1,
      PageSize: 100,
      ProductCode: 'p_tcaca',
      Status: [0, 3],
      PackageEndTimeRangeBegin: fmt(now),
      PackageEndTimeRangeEnd: fmt(new Date(now.getTime() + 3185136e6)),
    }),
    // 与 `timeoutMs` 同义，但按剩余预算算：企业接口已经失败过一次时
    // 不能再给它一整个超时窗口。
    signal: AbortSignal.timeout(remaining()),
  });

  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.code !== 0) {
    throw new Error((body && (body.msg || body.message)) || `HTTP ${res.status}`);
  }

  const accounts = body?.data?.Response?.Data?.Accounts;
  const list = Array.isArray(accounts) ? accounts : [];

  /*
   * 同时取「权威积分摘要」（issue #37）。
   *
   * `get-user-resource-summary` 的 TotalCredits 才是客户端「套餐与积分」显示的
   * 数字（精确到小数）；`get-user-resource` 的 Accounts 里混着资源点包，
   * 只拿它求和会虚高。摘要失败（旧网关 / 404 / 超时）不报错，退回本地求和。
   */
  let summary = null;
  try {
    summary = await fetchQuotaSummary(auth, { timeoutMs: remaining() });
  } catch (e) {
    log('quota summary unavailable; summing credits packages only', shortError(e?.message || e, 160));
  }

  /**
   * 单位是否属于积分。字段缺失（旧网关 / 测试桩）时用子产品码兜底排除资源点包；
   * 两个判别字段都缺失才保持旧的兼容行为（按积分处理）。
   */
  const isCreditUnit = (a) => {
    const unit = String(a?.CapacityUnit ?? a?.OriginUnit ?? '').trim().toLowerCase();
    if (unit) return unit === 'credits' || unit === 'credit';
    const sub = String(a?.SubProductCode ?? a?.subProductCode ?? '').trim().toLowerCase();
    return sub !== 'resource_points';
  };

  let total = 0;
  const packages = [];
  /** 非积分单位的包（如资源点 point）：如实带出，但不计入 total / packages。 */
  const nonCreditPackages = [];
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    const num = (k) => (typeof a[k] === 'number' ? a[k] : 0);
    /** 精确值优先（字符串小数），缺了退回整数。 */
    const precise = (k, fallback) => {
      const raw = a[k];
      if (raw === null || raw === undefined || raw === '') return fallback;
      const n = Number(raw);
      return Number.isFinite(n) ? n : fallback;
    };
    const monthly = num('CapacityType') === 4;
    const remainRaw = monthly
      ? precise('CycleCapacityRemainPrecise', num('CycleCapacityRemain'))
      : precise('CapacityRemainPrecise', num('CapacityRemain'));
    const remain = remainRaw < 0 ? 0 : remainRaw;
    if (!monthly && remain <= 0) continue;
    const size = monthly
      ? precise('CycleCapacitySizePrecise', num('CycleCapacitySize'))
      : precise('CapacitySizePrecise', num('CapacitySize'));
    const unit = String(a.CapacityUnit ?? a.OriginUnit ?? '').trim().toLowerCase();
    const sub = String(a.SubProductCode ?? a.subProductCode ?? '').trim().toLowerCase();
    const entry = {
      name: a.PackageName || '(unnamed)',
      remain: roundCredits(remain),
      size: roundCredits(size),
      monthly,
      expiresAt: a.ExpiredTime || a.CycleEndTime || undefined,
      packageCode: String(a.PackageCode || ''),
      // 被 SubProductCode 排除的包单位为空：不能兜底成 credits（自相矛盾）。
      unit: unit || sub || 'credits',
    };
    if (!isCreditUnit(a)) {
      nonCreditPackages.push(entry);
      continue;
    }
    packages.push(entry);
  }
  /*
   * 金额口径：
   *   - 摘要可用 → 用 TotalCredits（客户端同口径，两位小数）；
   *   - 否则 → 只用 credits 单位包求和（绝不把 point 加进来）。
   */
  total = summary
    ? roundCredits(summary.total)
    : roundCredits(packages.reduce((n, p) => n + p.remain, 0));
  /*
   * 同一档权益会被上游拆成多条，且到期日可能不同。按到期时间由近到远排，
   * 没有到期日的排最后；相同到期日先看剩余量。消费端直接按这个顺序展示，
   * 用户才能先看到快过期的积分。
   */
  const expiryOrder = (p) => (p.expiresAt ? String(p.expiresAt) : '\uffff');
  packages.sort((a, b) => {
    const byExpiry = expiryOrder(a).localeCompare(expiryOrder(b));
    return byExpiry !== 0 ? byExpiry : b.remain - a.remain;
  });
  const result = { total, packages, productCode: 'p_tcaca' };
  if (nonCreditPackages.length) result.nonCreditPackages = nonCreditPackages;
  if (summary?.subscriptionName) result.subscriptionPackageName = summary.subscriptionName;
  if (enterpriseError && total === 0 && packages.length === 0) {
    /*
     * 企业接口失败时，个人端点返回空只说明"那边也没有数据"，不代表企业额度是 0。
     * 把 0 当成功返回，面板会在故障期间显示一个假余额；如实报错。
     */
    throw enterpriseError;
  }
  recordQuotaSnapshot(result, auth);
  return result;
}

// ── HTTP server ──────────────────────────────────────────────────────────
/**
 * chat 请求体上限。
 *
 * 32MB 这个数是**从最大合法请求倒推**的，不是随手取的：dsh / 控制台的「图片
 * 转 base64 内联」会把整张图塞进 messages，1MB 的 PNG 编码后约 1.37MB，一条
 * 多轮带图对话叠到十几 MB 是正常现象。控制台自己那条 readBody 只给 512KB ——
 * 那是**控制台内部**的管理类小请求，桥这边不能照抄，否则一张稍大的图就被拒。
 * 反过来，无上限就等于「一个坏客户端能把这个零依赖的本地进程内存吃干」。
 * 32MB 足够覆盖真实的多模态对话，又能在单个请求层面兜住内存。
 *
 * 可用 `WORKBUDDY_MAX_BODY_BYTES` 覆盖：上限是随用法变的（比如有人专门灌长
 * 上下文做压测），写死会让那种场景没有任何出口。
 */
const MAX_BODY_BYTES = numEnv('WORKBUDDY_MAX_BODY_BYTES', 32 * 1024 * 1024, { min: 1024 });

/**
 * 单个 SSE 事件块的字符上限（超了就当协议错误，而不是截断）。
 *
 * 为什么是 32MB：正常的"大块"确实存在 —— 长 base64 图、一次吐完的超长
 * tool arguments、整段代码。给它足够余量，只有真的**从不发空行**的流才会命中。
 * 上限的意义只是"别让缓冲无限增长"，不是"限制正文大小"。
 *
 * 为什么不能截断：见流式 chat 循环里的长注释（截断会丢掉 `data:` 前缀，
 * 残片被原样转发、正文静默丢失而账本记成功）。
 */
const SSE_BLOCK_LIMIT_CHARS = numEnv('WORKBUDDY_SSE_BLOCK_LIMIT_CHARS', 32 * 1024 * 1024, { min: 64 * 1024 });

/**
 * 读取请求体，超过 MAX_BODY_BYTES 立刻失败。
 *
 * **超限时既不在这里 destroy，调用方也不 destroy** —— 这是两次实测才定下来的：
 *
 *   1. 控制台那份 readBody 是「fail() + req.destroy()」，桥这边不能照抄：destroy
 *      会把 socket 直接拆掉，413 还没写出去，客户端只收到 ECONNRESET。
 *   2. 于是改成「这里 pause()、调用方写完 413 再 destroy」—— **仍然不行**。
 *      实测（1MB~16MB）：pause() 之后客户端**还在继续发**，此时 destroy 让内核
 *      回 RST，客户端在读到 413 之前就被复位，丢失率最高到 10/10（8MB）。
 *      对照实验：把 destroy 换成 resume()、其余一字不改 → 0/50 丢失。
 *
 * 所以最终做法是：超限时 `req.pause()` 停止为它累计内存，调用方回完 413 后
 * 用 `req.resume()` 把剩余字节**读掉并丢弃**，让这条连接自然收尾。
 *
 * 代价是确实还会从网络上读走那部分字节 —— 但这不违背 D2 的目标：D2 要挡的是
 * 「无上限地往内存里 Buffer.concat」，而 resume() 之后没有任何东西被累计，
 * 每条请求仍有 MAX_BODY_BYTES 的硬上限兜底。
 *
 * 抛出的错误带上 `code = 'BODY_TOO_LARGE'`：调用方要据此回**明确的 413**，
 * 而不是和「JSON 解析失败」共用同一个 400。
 */
/**
 * 客户端在上传途中断开（点停止 / 网络断 / 超时取消）。
 *
 * 这类错误**不能向调用方抛**：socket 已经没了，写响应没有意义；更重要的是它
 * 会从「没有 await 的异步 handler」里逃成 unhandled rejection，把整个桥进程
 * 带走（实测：取消一次 /v1/images 上传，进程 exit 1）。「没收到完整请求」也
 * 没有上游副作用，不该进失败账本。
 */
const isClientAbortError = (e) => e?.code === 'ECONNRESET' || e?.code === 'EPIPE'
  || /aborted|socket hang up/i.test(String(e?.message || ''));

const readBody = (req, limit = MAX_BODY_BYTES) => new Promise((resolve, reject) => {
  let size = 0;
  let done = false;
  const chunks = [];
  req.on('data', (c) => {
    if (done) return; // 已经判定超限：后续在途 chunk 一律丢弃，不再累计
    size += c.length;
    if (size > limit) {
      done = true;
      const err = /** @type {Error & { code?: string, actualBytes?: number, limitBytes?: number }} */ (
        new Error(`request body exceeds ${limit} bytes`)
      );
      err.code = 'BODY_TOO_LARGE';
      /*
       * 把**已经读到的字节数**带出去。
       *
       * 用户在客户端只看到「limit 33554432 bytes」，无从判断自己是 33MB 还是
       * 300MB，也就不知道该不该去调 WORKBUDDY_MAX_BODY_BYTES。带上实际值后，
       * 413 能直接说「你的请求至少 N MB，上限 M MB」——可行动的信息。
       *
       * 注意这是**下界**：超限那一刻就停了，真实体积只会更大（所以我们写
       * "at least"）。停在这里也正是内存上限的意义。
       */
      err.actualBytes = size;
      err.limitBytes = limit;
      // 先停住继续灌数据，再 reject —— 顺序反过来的话，pause 之前可能又塞进来
      // 几个 chunk（Node 的 data 事件是同步派发的），白占内存。
      // 注意这里**只是暂停**：真正丢弃剩余字节要等 413 写完之后（见调用方）。
      req.pause();
      reject(err);
      return;
    }
    chunks.push(c);
  });
  req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks).toString('utf8')); } });
  // 连接被对端提前掐断等情况：已经 settle 过就别再 reject 一次
  req.on('error', (e) => { if (!done) { done = true; reject(e); } });
});

/**
 * JSON 请求体必须是**对象**（不能是 null / 数组 / 标量）：
 * 旧实现 `curl -d 'null'` 会在读 `body.stream` 时抛 TypeError → 外层记 500，
 * 数组/字符串则被当成"没给 model/messages"继续往下走。统一回 400。
 */
function isJsonObjectBody(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 所有响应的基础安全头。
 *
 * `nosniff`：不让浏览器去猜 Content-Type（响应里既有 JSON 又有 SSE，猜错会
 * 把数据当可执行内容处理）。`frame-ancestors 'none'`：本服务不该被任何页面嵌。
 */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "frame-ancestors 'none'",
};

const json = (res, status, obj, extraHeaders = {}) => {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...extraHeaders, ...SECURITY_HEADERS });
  res.end(body);
};

/**
 * 把体积说成人话（MB / KB）。
 *
 * 413 原文里给的是字节数（33554432）——用户得自己换算才知道是 32MB。
 * 换算一次、两边都带上，读起来才不费劲。
 */
function fmtBytes(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v < 0) return '?';
  if (v >= 1024 * 1024) return `${(v / (1024 * 1024)).toFixed(1)} MB`;
  if (v >= 1024) return `${Math.round(v / 1024)} KB`;
  return `${v} B`;
}

/**
 * 超限时给用户的**可执行**建议。
 *
 * 三档递进，对应三种真实场景：
 *   1. 差得不多（≤2 倍）→ 调环境变量最省事；
 *   2. 差很多 → 更可能是上下文/工具输出失控，先看是不是重复发送；
 *   3. 无论如何都给调大的具体写法（不要只说"raise ..."，得给命令行）。
 */
function oversizeHint(actualBytes, limitBytes) {
  const ratio = Number.isFinite(actualBytes) && limitBytes > 0 ? actualBytes / limitBytes : 1;
  const parts = [];
  if (ratio > 2) {
    parts.push('体积远超上限，通常不是"差点不够"，而是上下文里有超长工具输出/日志被反复带入；'
      + '先清一次会话或减少附带内容往往比调大上限更有效。');
  }
  parts.push(`确属合法长上下文时：设 WORKBUDDY_MAX_BODY_BYTES=${Math.max(
    limitBytes * 2,
    Math.ceil((Number(actualBytes) || limitBytes) * 1.5),
  )} 后重启桥。`);
  return parts.join('');
}

/**
 * 从 `readBody` 抛出的超限错误生成**可行动**的 413 文案。
 *
 * 用户原文反馈：
 *   `workbuddy-bridge: request body too large (limit 33554432 bytes);
 *    raise WORKBUDDY_MAX_BODY_BYTES if this is a legitimate multi-modal request`
 *
 * ## 为什么文案里**必须**出现 "context window"
 *
 * dsh 的自动压缩（`dsh-compaction-basic`）只在收到
 * `code === 'CONTEXT_WINDOW_EXCEEDED'` 时才触发「压缩后重试」：
 *
 *     ctx.on('agent/request-error', ...) {
 *       if (failure.code !== CONTEXT_WINDOW_EXCEEDED_CODE) return next();
 *       ...compactIfNeeded(agent, 'context-overflow', ...)
 *     }
 *
 * 而这个 code 由 `dsh-llm-deepseek` 从**错误文案**里正则匹配得出：
 *   · `context[ _-](length|window)[ _-](exceeded|overflow|limit-exceeded)`
 *   · `(request|prompt|input|messages?) too (large|long) for ... context`
 *   · `(input|prompt|request) ... exceed ... context (length|window)`
 * 三条都要求出现 "context" 这个词。
 *
 * 旧文案只说 "request body too large"，一个 context 都没有 → 被判成
 * `INVALID_REQUEST`（413 的兜底分支）→ **不触发压缩** → 整轮直接失败。
 * 实测（本机）：prompt 47.5 万 tokens、压缩阈值只有 10.6 万，本该早就压缩，
 * 却因为文案对不上而从未触发。
 *
 * 所以这里主动写出 "exceeds the model context window" —— 既让 dsh 能识别并
 * 压缩重试，也是**更准确的描述**：这个请求确实是因为上下文太长而超限。
 *
 * @param {Error & { actualBytes?: number, limitBytes?: number }} err
 * @param {string} [what] 场景名（如 'web_search'），用于区分非对话端点
 */
function oversizeMessage(err, what = '') {
  const limit = Number(err?.limitBytes) || MAX_BODY_BYTES;
  const actual = Number(err?.actualBytes) || 0;
  /*
   * "at least" 是必须的：超限那一刻就停止累计了，真实体积只会更大。
   * 写成精确值会让人以为量准了，反而误导。
   */
  /*
   * 文案要同时满足两类读者：
   *   ① **dsh 的溢出识别**：必须出现 "context window" + exceed 类措辞，
   *      否则被判成 INVALID_REQUEST、不触发压缩（见上面的因果链）；
   *   ② **人和既有契约**：413 要说明"太大"（`/too large/i`，bridge-input-guard
   *      用例也钉着这条），否则别处按词判断的代码/人都会懵。
   * 所以两句都写：先"too large"给人，再"exceeds the model context window"给机器。
   */
  const sizePart = actual > 0
    ? `request body too large: at least ${fmtBytes(actual)} (bridge limit ${fmtBytes(limit)})`
    : `request body too large (bridge limit ${fmtBytes(limit)})`;
  const contextHint = what
    ? ''
    : ' — the request exceeds the model context window; dsh can compact and retry';
  return `workbuddy-bridge: ${what ? `${what}: ` : ''}${sizePart}${contextHint}. ${oversizeHint(actual, limit)}`;
}

/**
 * 统一的「请求体超限」出口。
 *
 * 两条协议的错误形状不同，但**收尾动作必须一致**：`readBody` 超限时只
 * `pause()`、不丢字节；413 写完后必须 `resume()` 把剩余字节读掉，否则
 * keep-alive 连接会停在暂停状态，下一条请求要么挂住、要么 ECONNRESET。
 * 这个动作曾在两个端点漏掉（`/v1/responses`、`/v1/messages/count_tokens`），
 * 所以收敛成一个函数，避免再靠手写复制。
 */
function rejectTooLarge(
  req,
  res,
  protocol,
  message = `request body too large (limit ${MAX_BODY_BYTES} bytes)`,
  code = null,
) {
  const body = protocol === 'anthropic'
    ? { type: 'error', error: { type: 'request_too_large', message, ...(code ? { code } : {}) } }
    : { error: { type: 'payload_too_large', message, ...(code ? { code } : {}) } };
  json(res, 413, body);
  req.resume();
}

/**
 * 读 JSON 请求体，**超限走 413 而不是被当成"JSON 写错"**。
 *
 * ## 为什么必须收口（实测缺陷，2026-11-06）
 *
 * 管理端点原先各自写 `try { body = JSON.parse(await readBody(req)); } catch { body = null; }`。
 * `readBody` 超限抛的是 `code='BODY_TOO_LARGE'`，那个 catch 把它和"JSON 语法错"
 * 归成同一件事，于是三个后果一起发生：
 *
 *   1. **真因被掩盖**：超限被报成 `uid is required` / `source must be one of …` /
 *      `body must be a JSON object` —— 调用方永远看不到"请求太大"。
 *   2. **`/v1/auth/device` 会真的发起登录**：`body = null` 后 `region` 落到默认
 *      `'cn'`，于是超限请求反而向上游申请了一次设备码（有副作用，且花配额）。
 *   3. **keep-alive 连接被永久卡死**：`readBody` 超限只 `pause()`，只有
 *      `rejectTooLarge()` 会 `resume()`。走 catch 的路径没人恢复读流，这条 socket
 *      停在暂停状态，下一条复用它的请求一直等不到响应（实测 6s 后 ECONNRESET）。
 *
 * 收口成一个函数：超限 → `rejectTooLarge()`（写 413 + resume），返回 `{ok:false}`；
 * 其余解析失败 → `{ok:true, body:null}`，保持各端点原有的"body 缺失"语义。
 *
 * @returns {Promise<{ok: true, body: any} | {ok: false}>}
 */
async function readJsonBody(req, res, protocol = 'openai') {
  let text;
  try {
    text = await readBody(req);
  } catch (e) {
    if (e?.code === 'BODY_TOO_LARGE') {
      rejectTooLarge(req, res, protocol, oversizeMessage(e));
      return { ok: false };
    }
    // 客户端半路断开：socket 没了，写响应没有意义
    if (isClientAbortError(e)) return { ok: false };
    throw e;
  }
  try {
    return { ok: true, body: JSON.parse(text) };
  } catch {
    return { ok: true, body: null };
  }
}

/**
 * 这个请求的 Origin 是否可以放行。
 *
 * **为什么必须校验：绑定 127.0.0.1 挡不住浏览器。** 恶意网页可以把域名解析到
 * 127.0.0.1（DNS rebinding），让浏览器把请求发到本机服务；响应被 CORS 挡住读不到，
 * 但**副作用已经发生** —— 桥会照常转发、消耗账号配额。实测：带
 * `Origin: https://evil.example` 的跨站形状请求（text/plain、无鉴权）得到 200，
 * 打桩上游确实被调用。桥自身的本地令牌默认是**空**，所以不能只靠令牌兜底。
 *
 * 判据：本机 CLI / SDK（curl、dsh 插件、控制台）**不发 Origin**，一律放行；
 * 带 Origin 的只放行**回环来源**（本机网页版客户端照常可用），其余一律拒绝。
 */
/**
 * 本机所有非回环 IPv4 地址。局域网模式下用于：
 *   · Origin 白名单（只认自己的网卡地址，不认任意 IP）；
 *   · 启动横幅打印手机可访问的 URL。
 *
 * 结果**缓存**：网卡变动是分钟级的事，而这函数会被每个请求的 Origin 校验调用。
 */
let lanAddressesCache = { at: 0, list: [] };
function lanAddresses() {
  if (Date.now() - lanAddressesCache.at < 60_000) return lanAddressesCache.list;
  const out = [];
  try {
    for (const [name, addrs] of Object.entries(networkInterfaces())) {
      if (!addrs) continue;
      for (const a of addrs) {
        if (a.family !== 'IPv4' || a.internal) continue;
        if (a.address.startsWith('169.254.')) continue; // 链路本地，连不通
        out.push({ address: a.address, name });
      }
    }
  } catch { /* 拿不到就当没有 */ }
  /*
   * 排掉虚拟网卡：VMware / VirtualBox / Hyper-V 那些地址手机连不上，
   * 而启动横幅只展示第一项作为推荐值。按关键词降权，其余保持系统顺序。
   */
  const VIRTUAL_RE = /vmware|virtualbox|hyper-v|vethernet|loopback|tap[-\s]?windows|tailscale|zerotier|docker|wsl/i;
  out.sort((a, b) => {
    const av = VIRTUAL_RE.test(a.name) ? 1 : 0;
    const bv = VIRTUAL_RE.test(b.name) ? 1 : 0;
    return av - bv;
  });
  lanAddressesCache = { at: Date.now(), list: out };
  return out;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // 非浏览器调用（CLI / SDK / 内部代理）
  let host;
  try { host = new URL(origin).hostname; } catch { return false; } // 含 `Origin: null`
  const bare = String(host).replace(/^\[|\]$/g, '');
  if (bare === '127.0.0.1' || bare === 'localhost' || bare === '::1') return true;
  /*
   * 局域网模式：额外放行**本机自己的网卡地址**。
   *
   * 不是"放行任意 Origin" —— 只认这台机器实际持有的 IP。这样手机用
   * `http://10.7.8.191:8790` 打开页面时，浏览器发的 Origin 能被认出来；
   * 而 evil.example 把域名解析到同一 IP 时，Origin 仍然是 evil.example，
   * 照样被拒（DNS rebinding 挡在门外）。
   */
  if (LAN_MODE && lanAddresses().some((a) => a.address === bare)) return true;
  return false;
}

/**
 * 回环 Origin 的 CORS 响应头（**只回显回环，永不 `*`**）。
 *
 * ## 为什么需要
 *
 * `originAllowed()` 的注释承诺「本机网页版客户端照常可用」，但浏览器做跨源
 * 请求**必须先过预检**，而预检按设计**不带 Authorization** —— 它会先撞上令牌
 * 闸门（401）或被 404 兜底吃掉，于是这条承诺从来没能兑现（实测：
 * `OPTIONS /v1/chat/completions` 带回环 Origin → 401；带合法令牌 → 404，
 * 两个状态下都没有任何 `Access-Control-Allow-*`）。
 *
 * ## 为什么不是"放开"
 *
 * 加 CORS 会动到 `docs/CLIENT-CONNECT-AUDIT.md` 里明确依赖的一条性质
 * （"跨站页面读不到响应"）。所以这里取**收窄**做法：
 *   - 只对 `originAllowed()` 已经认可的回环 Origin 回显该 Origin —— 非回环一律不发头，
 *     跨站页面仍然读不到响应（原性质保留）；
 *   - **永不发 `*`**：`*` 会让任意网页读响应，等于把原性质直接拆掉；
 *   - **不发 `Access-Control-Allow-Credentials`**：本桥不靠 Cookie 鉴权（靠
 *     Bearer / x-api-key 头），带上它只会平白扩大攻击面。
 *
 * 回显得用请求里的**原样** Origin（预检是逐 Origin 的，回显别的值浏览器不认）；
 * 能用 `originAllowed()` 做谓词说明它已过 URL 解析，这里再取一次是安全的。
 *
 * @returns {object} 要合并进响应的头；非回环 / 无 Origin 时返回 `{}`
 */
function corsHeaders(req) {
  const origin = req.headers.origin;
  if (!origin || !originAllowed(req)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Vary': 'Origin',
  };
}

/**
 * 处理浏览器预检（`OPTIONS` + `Access-Control-Request-Method`）。
 *
 * **必须放在令牌闸门之前**：预检按规范**不带凭证**，放到闸门后面等于没加
 * （这正是当前 401 的成因）。预检本身不碰上游、不落账、不产生副作用，
 * 所以在这里放行是安全的 —— 真正的安全性仍由后续真实请求的令牌校验保证。
 *
 * 只对回环 Origin 应答；非回环 Origin 返回 false，让调用方走正常流程
 * （那会和以前一样被 `originAllowed` 判 403）。
 *
 * @returns {boolean} 已处理并结束响应则 true
 */
function handlePreflight(req, res) {
  if (req.method !== 'OPTIONS') return false;
  const origin = req.headers.origin;
  if (!origin || !originAllowed(req)) return false; // 非回环：交给正常流程拒绝
  // 请求预检时浏览器会带 Access-Control-Request-Method；不带也照答，无害。
  res.writeHead(204, {
    // 只声明我们真的会处理的请求头/方法，不做无根据的放大
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-api-key, anthropic-version, anthropic-beta',
    'Access-Control-Max-Age': '600',
    ...corsHeaders(req),
    ...SECURITY_HEADERS,
  });
  res.end();
  return true;
}

/**
 * 本地令牌校验。两种写法都收：
 *   - `Authorization: Bearer <token>` —— OpenAI 系客户端的惯例
 *   - `x-api-key: <token>`            —— Anthropic 系客户端的惯例（Claude Code 用这个）
 *
 * 两者承载的是同一个「本机回环令牌」，用途完全一致，没有理由让用户为了换一个
 * 客户端就记两套写法。**只影响本机回环端口上的这一个校验点**，与上游凭据无关。
 * （B2 起鉴权入口改用下方的 identifyClientId —— 它在令牌之上还支持客户端
 * 凭据分层；本函数保留给只需要「是不是管理钥匙」布尔判断的调用方。）
 */

/**
 * 请求级上下文（AsyncLocalStorage）：把「这是哪个调用方」传播到请求处理链的
 * 任何深处（账本、限流都在深处取用），不需要把 res 一路传下去。
 */
const requestScope = new AsyncLocalStorage();

/**
 * 识别调用方：`'local'`（管理 / 控制台 / 默认钥匙）| 客户端 id（key 哈希前 8 位）
 * | `null`（未识别 → 401）。LOCAL_TOKEN 是万能钥匙；client key 是分层的调用方
 * 凭据（可单独吊销、独立限流、独立记账）。两种写法（Bearer / x-api-key）同
 * hasLocalToken，一并支持。
 */
function identifyClientId(req) {
  let token = null;
  if (typeof req.headers.authorization === 'string' && req.headers.authorization.startsWith('Bearer ')) {
    token = req.headers.authorization.slice(7);
  }
  if (!token && typeof req.headers['x-api-key'] === 'string') token = req.headers['x-api-key'];
  if (!token) return null;
  if (safeEqual(token, LOCAL_TOKEN)) return 'local';
  const hex = createHash('sha256').update(token).digest('hex');
  return CLIENT_KEY_HASHES.get(hex) || null;
}

/**
 * 常量时间字符串比较。
 *
 * 为什么不能直接 `token === LOCAL_TOKEN`：JS 的字符串比较**短路**——
 * 第一个不同的字符就返回，比较耗时与实际匹配长度成正比。本机进程可以反复
 * 发请求、按返回时序逐字节恢复口令（`wb-local-bridge` 这种短口令尤其容易）。
 * 走 timingSafeEqual 先比长度（长度不等直接 false，这个信息本身不敏感），
 * 等长时定时比较。
 */
function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

/**
 * 401 的响应体：失败原因 + **可操作的排查步骤**。
 *
 * 为什么值得单独写一段：令牌默认值从固定串 `wb-local-bridge` 改为随机生成后，
 * **所有历史用户升级后都会撞 401** —— 他们的客户端配置里还存着旧口令，
 * 而原响应体只有干巴巴一句 `bad or missing token`，用户既不知道"为什么昨天还行"
 * 也不知道"去哪找新值"。401 是升级后最高频的故障，却只给了一句无信息量的话。
 *
 * **绝不能把真实令牌写进这里**：桥绑在回环端口上，同机的任何进程（包括攻击者
 * 的脚本）都能发请求拿到响应体 —— 把答案写在错误信息里，等于把 401 变成
 * "免费领取令牌"接口。所以只给**获取路径**，不给值。
 *
 * 措辞刻意覆盖三种来源，因为它们的第一反应各不相同：
 *   - 老用户升级 → "昨天还能用" → 要明确说令牌变过、旧值请换；
 *   - 新用户首次接入 → "还没填" → 要直接指到控制台面板；
 *   - 填错 → 指到同一个地方即可，无需单独分支。
 */
function unauthorizedBody() {
  const hints = [
    'workbuddy-bridge: bad or missing token',
    '',
    '如果之前能用、升级后突然 401：本地回环令牌的默认值已改为**随机生成**'
      + '（旧版本是固定串 wb-local-bridge）。请把客户端里填的旧值换成新令牌。',
    '',
    '**如果你填的就是文件里的新令牌、却仍然 401**：那不是客户端填错了，而是'
      + '**在跑的桥**内存里还是旧令牌 —— 它是在升级前启动的，而令牌文件后来被'
      + '别的进程创建成了另一个值（`config.mjs` 在**模块求值时**就会生成并落盘，'
      + '所以跑测试、跑工具也会创建它）。',
    '处置：把**桥和控制台一起重启**（走 `启动.cmd`），两边会收敛到文件里的同一个值；'
      + '只重启一边会继续 401。',
    '如果这是首次接入：还没填过令牌。',
    '',
    '新令牌在这里：',
    '  · 控制台 →「客户端接入」面板（直接显示，可一键复制）',
    '  · 或读文件 dsh-plugin/.bridge-token',
    '  · 或看你启动桥时的日志：WORKBUDDY_LOCAL_TOKEN=<值>',
    '',
    '想固定成自己的值：在 .env 里设 WORKBUDDY_LOCAL_TOKEN=<你的值>（优先级最高）。',
    '注意：桥只服务本机（127.0.0.1），不对外提供令牌查询接口。',
  ];
  return { error: { message: hints.join('\n'), type: 'invalid_api_key', code: 'invalid_api_key' } };
}

// ── 响应观测：进程级计数 + 开销头（横切两件事，只包一次）──────────────────
/**
 * 进程级计数（供 /health 的 `process` 段）：
 *   requests —— 真实客户端请求数（**排除 /health 探活**，否则会被控制台
 *               每 20 秒的轮询灌水，"本进程处理了多少请求"就没意义了）；
 *   errors / byStatus —— 4xx/5xx 数与状态码分布，排障时一眼看清失败类形。
 */
const procStats = { requests: 0, errors: 0, byStatus: {} };

/**
 * 包装 `res.writeHead`，统一做两件事：
 *   ① 计数（真实请求的状态码分布，健康探活不计）；
 *   ② 注入 `X-WorkBuddy-Overhead-Ms` —— 端点把「桥自身处理耗时」写到
 *      `res.__overheadMs`（= 总耗时 − 上游往返），这里统一发出。
 * 这样各响应点不必各自拼头；没设置该字段的响应（/health、/v1/models 等
 * 本地应答）自然不带 —— 头只出现在"性能主张相关"的对话路径上。
 */
function observeResponse(req, res) {
  if (req.url?.startsWith('/health')) return; // 探活不计数、不加头
  // CORS 头在这里统一注入：**所有**响应（含 401 / 403 / 404 / 上游错误）
  // 都要带上，否则浏览器读不到那条错误 —— 用户看到的是"CORS 错误"而不是
  // "令牌不对"，排查会南辕北辙。非回环 Origin 时 corsHeaders 返回 {}，等于不加。
  // 放在 writeHead 包装里是刻意的：8 个响应点分散在各处，逐个改必漏。
  const cors = corsHeaders(req);
  const origWriteHead = res.writeHead.bind(res);
  res.writeHead = (...args) => {
    const statusCode = args[0];
    if (typeof statusCode === 'number') {
      /*
       * 探活类请求不进进程计数：控制台/插件现在每 2 秒打一次 /v1/identity
       * （外加各自的 /health）。算进去会把“真实请求数/失败数”稀释成噪音，
       * 面板的待办与成功率也会被探活污染。
       */
      const statPath = String(req.url || '').split('?')[0];
      if (statPath !== '/health' && statPath !== '/v1/identity') {
        procStats.requests += 1;
        procStats.byStatus[statusCode] = (procStats.byStatus[statusCode] || 0) + 1;
        if (statusCode >= 400) procStats.errors += 1;
      }
    }
    // 只在 (status, headers对象) 形态时注入；其余形态（数组头/statusMessage）原样放行
    if (args.length === 2 && args[1] && typeof args[1] === 'object' && !Array.isArray(args[1])) {
      args[1] = { ...cors, ...args[1] };
      if (res.__overheadMs !== undefined) {
        args[1] = { 'X-WorkBuddy-Overhead-Ms': String(res.__overheadMs), ...args[1] };
      }
    }
    return origWriteHead(...args);
  };
}

// ── 在途请求注册表（卡死可见性）──────────────────────────────────────────
/**
 * 进行中的对话请求（id / 开始时刻 / 模型 / 流式标记）。
 *
 * 目的：长回答静默几十秒时，用户能区分「模型在想」与「真的卡死了」——
 * 控制台「最近请求」显示进行中条目与已运行时长，超阈值标黄提醒。
 *
 * **红线：不加任何默认超时** —— 长回答需要无限等待（见 README 注意事项），
 * 本注册表只负责**显示**，绝不主动打断请求。
 *
 * 释放：统一挂 `res.once('close')`（响应完成或连接中断都会触发），
 * 成功 / 失败 / 客户端断开三条路径一个挂点全覆盖 —— 不会泄漏。
 */
const inflight = new Map();
let inflightSeq = 0;
/** 运行超过该毫秒数即判「疑似卡死」——只影响显示高亮，不干预请求。 */
const ACTIVE_ALERT_MS = numEnv('WORKBUDDY_ACTIVE_ALERT_MS', 300_000, { min: 1000 });

function trackInflight(req, res, model, stream) {
  const id = `req_${(++inflightSeq).toString(36)}-${Date.now().toString(36)}`;
  inflight.set(id, { id, startedAt: Date.now(), model: String(model || ''), stream: !!stream });
  res.once('close', () => { inflight.delete(id); });
}

const server = createServer((req, res) => {
  // 请求级上下文：入口处识别调用方一次（local / client key 哈希前 8 位），
  // 账本与限流在处理链的任何深处用 requestScope.getStore() 取用。
  requestScope.run({
    client: identifyClientId(req),
    probe: req.headers['x-workbuddy-probe'] === '1',
  }, () => handleRequest(req, res));
});

/** `/v1/quota/all` 的进程内缓存。60 秒：用户不会 1 分钟内反复刷新余额，但会拖窗口。 */
/*
 * ⚠️ 必须是**模块级**：这两个原先声明在 handleRequest 的 try 块里，
 * 每次请求都重新初始化为 `{at: 0}` → 缓存命中分支恒为 false，每次调用都串行
 * 打上游拿所有账号余额（16707-16717 那段"命中时清健康结论"也成了死代码）。
 */
let quotaAllCache = { at: 0, body: { at: null, accounts: [] } };
const QUOTA_ALL_TTL_MS = numEnv('WORKBUDDY_QUOTA_ALL_TTL_MS', 60_000, { min: 0 });
/** 在途的全账号配额刷新（并发去重：页面多个请求同时命中过期缓存时只打一轮上游）。 */
let quotaAllInflight = null;

/** 用一次 /v1/quota/all 的余额结果清理旧的「吊销/耗尽」结论（只清反证，不写新结论）。 */
function applyQuotaAllHealthEvidence(rows) {
  try {
    for (const row of (rows || [])) {
      if (!row || row.error) continue;
      const hk = accountHealthKey(row.region === 'global' ? 'global' : 'cn', row.uid);
      const cur = healthStore.accounts[hk];
      if (cur && (cur.outcome === 'credential-rejected' || (cur.outcome === 'out-of-credit' && typeof row.total === 'number' && row.total > 0))) {
        delete healthStore.accounts[hk];
        saveAccountHealthSoon();
      }
    }
  } catch { /* ignore */ }
}

/** 真正打上游取全部账号余额（逐账号串行；单账号失败只落自己那行）。 */
async function fetchQuotaAllBody() {
  const accounts = await checkinAccountList();
  const rows = [];
  for (const account of accounts) {
    const uid = String(account.userId || '');
    try {
      const quota = await fetchQuota(account);
      rows.push({
        uid,
        nickname: account.nickname || '',
        source: account.source || '',
        region: /** @type {any} */ (account).region === 'global' || regionOfDomain(account.domain || '') === 'intl' ? 'global' : 'cn',
        total: typeof quota.total === 'number' ? quota.total : null,
        ...(quota.unlimited === true ? { unlimited: true } : {}),
        packages: Array.isArray(quota.packages) ? quota.packages.length : 0,
        packageList: Array.isArray(quota.packages)
          ? quota.packages.map((p) => ({
            name: String(p?.name || ''),
            remain: Number(p?.remain) || 0,
            size: Number(p?.size) || 0,
            monthly: p?.monthly === true,
            ...(p?.expiresAt ? { expiresAt: String(p.expiresAt) } : {}),
          }))
          : [],
      });
    } catch (e) {
      /* 单账号失败：只标它自己，不影响其它账号 */
      rows.push({ uid, nickname: account.nickname || '', source: account.source || '', region: /** @type {any} */ (account).region === 'global' || regionOfDomain(account.domain || '') === 'intl' ? 'global' : 'cn', error: shortError(e?.message || e, 160) });
    }
  }
  // 正余额 / 成功读取余额 = 凭据仍被上游认可的反证：清掉旧的结论性标记（吊销/耗尽）。
  for (const row of rows) {
    if (!row || row.error) continue;
    const r = String(row.region || '') === 'global' ? 'global' : 'cn';
    const hk = accountHealthKey(r, row.uid);
    const cur = healthStore.accounts[hk];
    if (!cur) continue;
    if (cur.outcome === 'credential-rejected' || (cur.outcome === 'out-of-credit' && typeof row.total === 'number' && row.total > 0)) {
      delete healthStore.accounts[hk];
      saveAccountHealthSoon();
      log('account health cleared: quota/all evidence', r, String(row.uid).slice(0, 8), 'was', cur.outcome);
    }
  }
  return { at: new Date().toISOString(), accounts: rows };
}

/** 刷新缓存（在途去重）。失败抛出，由调用方决定回 502 还是静默（后台刷新）。 */
function refreshQuotaAll() {
  if (quotaAllInflight) return quotaAllInflight;
  quotaAllInflight = (async () => {
    const body = await fetchQuotaAllBody();
    quotaAllCache = { at: Date.now(), body };
    return body;
  })().finally(() => { quotaAllInflight = null; });
  return quotaAllInflight;
}

async function handleRequest(req, res) {
  /*
   * `Host` 是**客户端可控的**，而 `new URL()` 会对非法 Host 抛 `ERR_INVALID_URL`。
   * 这一句原先在下面那个 try **之外** —— 抛出的异常没被捕获，Node 直接退出进程：
   * 任何能访问本机端口的进程用一条 `Host: bad host with spaces` 就能把桥打死
   * （实测 exitCode=1，见 bridge.test.mjs 的「畸形 Host 头回 400」）。
   * 现在按「非法请求」挡下，与其余入口校验同一处理方式。
   *
   * `Host` 缺失/为空时给个回环默认值：`http://undefined` 也是合法 URL，
   * 但把它当成本机更贴近事实，也不会让下游的绝对 URL 拼出怪东西。
   */
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    return json(res, 400, { error: { message: 'workbuddy-bridge: invalid Host header' } });
  }
  /*
   * 客户端 Base URL 兼容归一（只影响本桥的入站路由，不动上游与凭据）：
   * 1) 面板「复制地址」给出的通用 OpenAI Base URL 带 /v1；部分客户端会再自动拼 /v1，
   *    于是发出 /v1/v1/models 导致 404。把连续的 /v1 前缀折叠掉。
   * 2) 少数客户端按 Base URL 拼接后请求不带 /v1 的标准 OpenAI 路径（如 /models），
   *    一并映射到 /v1/...；/health 等非 OpenAI 路由不受影响。
   */
  {
    let p = url.pathname;
    for (let i = 0; i < 3 && (p === '/v1/v1' || p.startsWith('/v1/v1/')); i++) p = p.slice(3);
    if (p === '/models' || p === '/chat/completions' || p === '/responses'
      || p === '/embeddings' || p === '/audio/speech' || p === '/audio/transcriptions'
      || p === '/audio/translations' || p === '/images/generations' || p === '/images/edits'
      || p === '/videos' || p === '/videos/generations') p = `/v1${p}`;
    /*
     * 桌面端自定义模型（api=openai-responses, useCustomProtocol=true, URL passthrough）
     * 直接 POST 到 Base URL 根路径，不拼 /responses 或 /v1/responses；
     * 原先根路径返回 200 的服务说明横幅（502 字节），客户端解析不到任何输出项，
     * 最终报「Model did not produce a final response!」。GET / 仍保留服务说明。
     */
    if (p === '/' && req.method === 'POST') p = '/v1/responses';
    if (p !== url.pathname) url.pathname = p;
  }
  observeResponse(req, res);
  try {
    if (!originAllowed(req)) {
      return json(res, 403, { error: { message: 'workbuddy-bridge: cross-origin request rejected (this bridge serves local clients only)' } });
    }
    /*
     * 浏览器预检必须在令牌闸门**之前**处理：预检按规范不带 Authorization，
     * 放到闸门后面就会被 401 吃掉（这正是「本机网页版客户端」一直不可用的原因）。
     * 详见 handlePreflight 的说明。
     */
    if (handlePreflight(req, res)) return;
    /*
     * 令牌**始终必需**。
     *
     * 旧写法是 `if ((LOCAL_TOKEN || CLIENT_KEY_HASHES.size) && ...)` —— 未配置令牌时
     * 整个分支不执行，等于「不配令牌就不鉴权」。LOCAL_TOKEN 现在永远非空
     * （未配置时自动生成，见 LOCAL_TOKEN 定义），所以这里可以直接判 null。
     * 保留 `CLIENT_KEY_HASHES.size` 只是为了让「只配了 client key」的语义清楚。
     */
    if (identifyClientId(req) === null) {
      // 带着排查指引返回（见 unauthorizedBody 的说明）；**不含真实令牌**。
      // API-key-404 的失败同样要落账，否则"客户端为什么连不上"在控制台上
      // 完全不可见 —— 用户只能看到一个 401，账本上一片空白。
      recordRequest({
        model: '',
        localAuth: true,
        stream: false,
        ms: 0,
        ok: false,
        status: 401,
        code: null,
        error: 'bad or missing token (client not identified)',
      });
      return json(res, 401, unauthorizedBody());
    }

    /*
     * 管理面只认 local（LOCAL_TOKEN）。
     *
     * client key 是给普通 OpenAI 客户端用的：能聊天、列模型就够了。旧实现里
     * 它同样能切凭据来源、切换 active 账号、删插件凭据、发起设备码登录、
     * 清空账本 —— 只要客户端配置泄漏一把 key，就能切走别人的钱包或清掉历史。
     */
    const managementRequest = url.pathname.startsWith('/v1/auth/')
      || (url.pathname === '/v1/usage' && req.method === 'DELETE')
      /*
       * 「客户端一键拉取给哪些模型」是持久化设置，会改变所有客户端（含 dsh）
       * 看到的目录 —— 不是聊天能力。client key 只应聊天/列模型，不能改它。
       */
      || (url.pathname === '/v1/models/default' && req.method === 'POST')
      /*
       * 多账号签到同样是管理面：`/accounts` 会列出本机**所有**已登录账号的
       * 昵称与 uid，`/all` 会对每个账号各发一次领取请求。client key 是
       * 聊天用的，不能被它拿来枚举账号或批量操作别人的钱包。
       */
      || url.pathname === '/v1/checkin/accounts'
      || url.pathname === '/v1/checkin/all'
      /*
       * 账号存档 / 恢复 / 重建：会把登录文件写回磁盘、能列出本机所有账号身份。
       * 这是管理面动作，client key 一律拒绝（它只用于聊天）。
       */
      || url.pathname.startsWith('/v1/accounts/')
      /*
       * 余额/测速同样是管理面（client key 按设计「只聊天」）：
       * `/v1/quota[/all]` 带出本机所有账号 uid/昵称/余额；`/v1/tps` 每次真实打
       * 3 趟上游（花积分），`refresh=1` 可无限重复 —— 普通客户端 key 不该能调。
       */
      || url.pathname === '/v1/quota'
      || url.pathname === '/v1/quota/all'
      || url.pathname === '/v1/tps'
      || (url.pathname === '/v1/checkin' && req.method === 'POST');
    if (managementRequest && requestScope.getStore()?.client !== 'local') {
      return json(res, 403, {
        error: {
          message: 'workbuddy-bridge: management endpoint requires the local token '
            + '(client keys are chat-only)',
          type: 'management_forbidden',
        },
      });
    }

    /*
     * 视频/图片接口能读本机绝对路径图片、且提交会消耗账号积分 —— 和聊天不是同一类
     * 能力。client key 按设计是“仅聊天”，不能借媒体接口越权读文件或花积分。
     */
    const videoRequest = url.pathname === '/v1/videos' || url.pathname.startsWith('/v1/videos/');
    const imageRequest = url.pathname === '/v1/images'
      || url.pathname === '/v1/images/edits'
      || url.pathname.startsWith('/v1/images/');
    if ((videoRequest || imageRequest) && requestScope.getStore()?.client !== 'local') {
      const kind = imageRequest ? 'image' : 'video';
      return json(res, 403, {
        error: {
          message: `workbuddy-bridge: ${kind} generation requires the local token `
            + '(client keys are chat-only)',
          type: `${kind}_forbidden`,
          code: `${kind.toUpperCase()}_LOCAL_TOKEN_REQUIRED`,
        },
      });
    }

    /*
     * 极轻的身份端点：只解析凭据并返回「现在是谁」，不抓目录、不打上游。
     * 面板每 2 秒轮询它，身份版本一变就立刻重拉账号/积分/模型目录。
     */
    if (url.pathname === '/v1/identity') {
      /*
       * 与 `/health` 同口径分层：client key 不该读到账号身份与本机绝对路径
       * （authFile 含系统用户名、desktopUserId/userId 是账号标识）。
       */
      const isLocalCaller = requestScope.getStore()?.client === 'local';
      try {
        const a = await resolveAuth();
        let desktopUserId = '';
        try {
          const desktop = a.source === 'desktop' ? a : await readStoredAuth();
          desktopUserId = desktop.userId || '';
        } catch { /* 桌面文件读不出：只报桥自己的身份 */ }
        /*
         * 顺带存档：这个端点是最勤的（面板 2 秒一次），而"账号消失"的根因是
         * 客户端**覆盖**了同名登录文件。存档放在这里才可能在覆盖**之前**留下副本。
         * 内部有 60 秒节流，热路径上几乎没有成本；失败不影响响应。
         */
        sweepLoginArchive().catch(() => {});
        return json(res, 200, {
          ok: true,
          pid: process.pid,
          build: BRIDGE_BUILD,
          startedAt: new Date(STARTED_AT).toISOString(),
          ...(isLocalCaller ? {
            authFile: AUTH_PATH,
            ...(AUTH_PATH !== AUTH_PINNED_PATH ? { authFilePinned: AUTH_PINNED_PATH, authFollow: true } : {}),
          } : {}),
          auth: {
            source: a.source,
            ...(isLocalCaller ? {
              userId: a.userId || a.uid || '',
              enterpriseId: a.enterpriseId || '',
              tenantId: a.tenantId || '',
            } : {}),
            endpoint: a.endpoint || '',
            expiresAt: a.expiresAt ? new Date(a.expiresAt).toISOString() : '',
            changedAt: authIdentity.changedAt ? new Date(authIdentity.changedAt).toISOString() : '',
          },
          ...(isLocalCaller ? { desktopUserId } : {}),
        });
      } catch (e) {
        return json(res, 503, {
          ok: false,
          error: isLocalCaller ? e.message : 'workbuddy-bridge: login credential unavailable',
          pid: process.pid,
          build: BRIDGE_BUILD,
          ...(isLocalCaller ? {
            authFile: AUTH_PATH,
            ...(AUTH_PATH !== AUTH_PINNED_PATH ? { authFilePinned: AUTH_PINNED_PATH, authFollow: true } : {}),
          } : {}),
        });
      }
    }

    if (url.pathname === '/health') {
      /*
       * 探活端点**先试一次凭据存储自愈**（issue #16 的收尾）。
       *
       * 只在 readAllPluginCredentials() 里恢复是不够的：那条路径只有面板列账号、
       * 或日志读凭据时才走；而 /health 是控制台每 4 秒、插件每 2 秒都在打的端点
       * —— 用户不需要主动做任何事就能等到恢复。
       *
       * 这不会给探活增加磁盘负担：tryRecoverCredentialStore() 第一句就是纯内存的
       * "窗口到了吗"，没到直接返回 false。
       */
      await tryRecoverCredentialStore().catch(() => false);
      let auth = null;
      let region = '';
      /** 限流摘要按账号统计：用**未脱敏前**的真实 id 算（非 local 调用的 auth 里 userId 被剥掉） */
      let rateLimitIdentity = null;
      /*
       * `/health` 是**所有**调用方都能打的探活端点（控制台 4 秒探测、插件
       * 2 秒身份轮询、客户端列表探测都靠它）。所以它回的内容必须按调用方分层：
       * 只有本机管理钥匙（local）能拿到账号身份，client key 只能拿到
       * "配了什么来源 / 有没有可用凭据"。
       *
       * 早先这里无条件带 `desktopUserId` + `auth.userId`，等于一把 chat-only
       * key 就能把本机账号枚举出来（issue #32 的 accounts[] 是同一类问题的第四处）。
       */
      const isLocalCaller = requestScope.getStore()?.client === 'local';
      /**
       * 凭据状态。
       *
       * 显式列出可选字段：`desktopUserId` / `storeDir` / `desktopError` 只在
       * 本机管理钥匙（local）那一侧才写，靠 `isLocalCaller` 分层。
       * 不写类型注解的话 tsc 会把对象推断成"没有这些键"，后面赋值全报错。
       *
       * @type {{
       *   configured: string, storeMode: string, storeKeySource: string,
       *   storeDir?: string, fallbackReason: string, source: string, pluginCount: number,
       *   desktopUserId?: string, desktopError?: string,
       * }}
       */
      const credential = {
        configured: await effectiveSource(),
        storeMode: credentialStoreMode(),
        storeKeySource: credentialKeySource,
        /*
         * `storeDir` 是本机绝对路径，含系统用户名 —— 只给本机管理钥匙。
         * client key 只需要 `storeMode`（dpapi / file / memory）来判断
         * "凭据是加密存的吗"，不需要知道它在哪个目录。
         */
        ...(isLocalCaller ? { storeDir: credentialStoreMode() === 'memory' ? '' : CREDENTIAL_DIR } : {}),
        fallbackReason: credentialStoreFallback,
        source: '',
        pluginCount: 0,
      };
      try {
        let a = await resolveAuth();
        credential.source = a.source;
        rateLimitIdentity = { source: a.source, uid: a.userId || a.uid || '' };
        /*
         * 桌面登录文件当前是谁：用于面板/插件对照「桥实际使用的账号」。
         * 来源是 plugin 时 `a` 是插件账号，必须再读一次桌面文件才能发现
         * 「桌面已换号、桥还在用旧账号」这种不一致（issue #6）。
         */
        try {
          const desktop = a.source === 'desktop' ? a : await readStoredAuth();
          // `desktopUserId` 是账号标识：只给本机管理钥匙。
          // `desktopError` 留下 —— 它是"为什么读不出凭据"，不含身份，客户端靠它给修法；
          // 但里面可能带本机绝对路径（含系统用户名），非 local 要抹掉路径片段。
          if (isLocalCaller) credential.desktopUserId = desktop.userId || '';
        } catch (desktopError) {
          if (isLocalCaller) credential.desktopUserId = '';
          const raw = String(desktopError?.message || desktopError).slice(0, 200);
          credential.desktopError = isLocalCaller ? raw : scrubLocalPaths(raw);
        }
        /*
         * 并发请求可能在这段时间完成“跟随桌面”并改写来源。再对一次，避免
         * 这一份 /health 同时报出新账号的 desktopUserId 和旧账号的 auth。
         */
        if ((await effectiveSource()) !== a.source) a = await resolveAuth();
        region = upstreamRegion(a);
        credential.source = a.source;
        rateLimitIdentity = { source: a.source, uid: a.userId || a.uid || '' };
        // 读取凭据时才加载密钥：对象字面量里的值可能还没填上
        // 读取凭据时才加载密钥：对象字面量里的值可能还没填上
        credential.storeMode = credentialStoreMode();
        credential.storeKeySource = credentialKeySource;
        // 与上面同一个理由：绝对路径只给本机管理钥匙
        if (isLocalCaller) credential.storeDir = credentialStoreMode() === 'memory' ? '' : CREDENTIAL_DIR;
        credential.fallbackReason = credentialStoreFallback;
        try {
          credential.pluginCount = credentialStoreMode() === 'memory'
            ? memoryCredentials.size
            : readdirSync(CREDENTIAL_DIR).filter((f) => f.endsWith('.cred')).length;
        } catch { credential.pluginCount = 0; }
        auth = {
          source: a.source,
          // `userId` 只给本机管理钥匙：client key 不需要知道是哪一个号
          ...(isLocalCaller ? { userId: a.userId || a.uid || '' } : {}),
          endpoint: a.endpoint,
          expiresAt: a.expiresAt ? new Date(a.expiresAt).toISOString() : '',
          /*
           * 登录态是否已过期。
           *
           * 这个字段本来就有，但只写 `expiresAt < now` —— 两个缺陷：
           *   · 没有提前量：刚好卡在边界时，面板会一会儿说有效一会儿说过期；
           *   · 只有布尔、没有"该怎么办"，用户看到 `expired: true` 仍不知道下一步。
           * 用户问的正是这个（「账号令牌过期桥有提示吗不要说 api invalid」）。
           *
           * 现在提前 60 秒判过期（与内部刷新阈值同向：宁可早提醒），
           * 并在过期时附带 `hint` 说清"重新登录即可"。措辞刻意不提 api key ——
           * 这是登录态过期，与客户端里填的 key 无关。
           */
          expired: typeof a.expiresAt === 'number' && a.expiresAt > 0
            ? Date.now() >= a.expiresAt - 60_000
            : false,
          ...(typeof a.expiresAt === 'number' && a.expiresAt > 0 && Date.now() >= a.expiresAt - 60_000
            ? {
              hint: a.source === 'plugin'
                ? 'workbuddy-bridge: upstream login expired — re-login in the WorkBuddy plugin panel, then retry'
                : 'workbuddy-bridge: upstream login expired — re-login in the WorkBuddy desktop app '
                  + '(or use the plugin login in the panel), then retry',
            }
            : {}),
          changedAt: authIdentity.changedAt ? new Date(authIdentity.changedAt).toISOString() : '',
        };
      } catch (e) {
        // 带上 pid：未登录/凭据异常时 stop() 也要能停掉自己的进程（否则用户点停止只会得到一个假错误）
        const rawCredential = await credentialStatus();
        const msg = String(e?.message || e);
        // 干净新建的桥尚未登录：桥服务本身健康，只是没有凭据。
        // 回 503 会让控制台/托盘把「待登录」误判成「异常」并隐藏端口。
        if (BRIDGE_SCOPED_ACCOUNTS && /no local login credential/i.test(msg)) {
          /*
           * 仅隔离桥（多桥新建的待登录实例）用 200 + loginRequired 表示「服务健康、只是还没登录」。
           * 默认单桥保持原契约 503，插件/托盘据此判定「凭据异常」。
           */
          return json(res, 200, {
            ok: true,
            loginRequired: true,
            loginMessage: msg,
            pid: process.pid,
            build: BRIDGE_BUILD,
            startedAt: new Date(STARTED_AT).toISOString(),
            uptimeMs: Date.now() - STARTED_AT,
            scopedAccounts: BRIDGE_SCOPED_ACCOUNTS,
            auth: null,
            credential: isLocalCaller ? rawCredential : redactCredentialStatus(rawCredential),
            authFile: isLocalCaller ? AUTH_PATH : basename(AUTH_PATH),
            rateLimit: rateLimitSummary(rateLimitIdentity),
            clientExe: atRestUsedExe || wbExeCache || '',
            models: [],
          });
        }
        return json(res, 503, {
          ok: false, error: msg,
          // 与 200 分支同一套分层：路径只给本机管理钥匙
          authFile: isLocalCaller ? AUTH_PATH : basename(AUTH_PATH),
          pid: process.pid,
          build: BRIDGE_BUILD,
          ...(AUTH_PATH !== AUTH_PINNED_PATH
            ? {
              authFilePinned: isLocalCaller ? AUTH_PINNED_PATH : basename(AUTH_PINNED_PATH),
              authFollow: true,
            }
            : {}),
          startedAt: new Date(STARTED_AT).toISOString(),
          // 与 200 分支同一套分层：非管理面拿不到 uid / uids
          credential: isLocalCaller ? rawCredential : redactCredentialStatus(rawCredential),
        });
      }
      /*
       * 顺带存档（60 秒节流）：`/health` 是面板与插件最勤的端点，
       * 而"账号消失"的根因是客户端**覆盖**同名登录文件 —— 只有在这之前
       * 存过副本才救得回来。失败一律不影响健康响应。
       */
      sweepLoginArchive().catch(() => {});
      // 这里**绝不能等上游**：控制台的探测超时是 4 秒，冷缓存时抓目录要好几秒，
      // 一旦超时就会被误判成「桥未运行」。有缓存立刻答，没有或过期都只触发后台刷新。
      if (!catalogCache.models.length) {
        // 冷目录 + 刚失败过：别让每次健康探测都再打一轮上游（负缓存）。
        if (Date.now() >= catalogNextRetryAt) refreshCatalog();
      } else if (Date.now() - catalogCache.at > CATALOG_TTL_MS && Date.now() >= catalogNextRetryAt) {
        refreshCatalog();
      }
      const catalog = catalogCache.models;
      const dv = defaultViewModels(catalog, region);
      /*
       * 点名清单里谁被丢掉了（上游下架导致的静默少给）。
       * 只算一次，下面 `modelsDefault` 直接引用。
       */
      const dropped = droppedFromIds(effectiveModelsDefault(), catalog, dv);
      return json(res, 200, {
        ok: true,
        pid: process.pid,
        build: BRIDGE_BUILD,
        startedAt: new Date(STARTED_AT).toISOString(),
        uptimeMs: Date.now() - STARTED_AT,
        scopedAccounts: BRIDGE_SCOPED_ACCOUNTS,
        auth,
        /*
         * 账号身份同样分层（`auth.userId` 是本机账号的 sub）。
         *
         * client key 只知道"走的是哪条来源、令牌过没过期"就够了 —— 它不需要
         * 知道具体是哪一个号。`rateLimit` 是按账号统计的，但它的键只在桥内部
         * 有意义，下面单独处理。
         */
        ...(requestScope.getStore()?.client === 'local' ? {} : {
          auth: auth
            ? {
              source: auth.source,
              endpoint: auth.endpoint,
              expiresAt: auth.expiresAt,
              expired: auth.expired,
              changedAt: auth.changedAt,
            }
            : auth,
        }),
        // 最近 10 分钟「最终返回给客户端的 429」按账号+模型计数（runtime only）
        rateLimit: rateLimitSummary(rateLimitIdentity),
        // 多号协同与容灾池状态（管理面信息只含策略/排队计数器，绝不含任何令牌）。
        ...(isLocalCaller
          ? {
            pool: {
              enabled: poolFailoverEnabled(),
              mode: poolMode(),
              strategy: poolStrategyPref,
              failoverAfter: effectiveFailoverAfter(),
              excludedUids: [...poolExcludedUids],
              rules: poolRulesMap,
              activeInflight: Object.fromEntries(poolInflightByUid),
              dispatchCounts: Object.fromEntries(poolDispatchCountByUid),
            },
            accountHealth: healthStore.accounts,
          }
          : {}),
        /*
         * 拥堵：**主动探测**到的当前负载（`POST /v2/chat/busy`，见 busy.mjs）。
         *
         * 与 `rateLimit.modelBusy` 是两件事，刻意分开放：
         *   - `rateLimit.modelBusy`：从真实的 429 里学到的"刚才是哪个模型忙"（事后）
         *   - `load`              ：现在各个模型挤不挤（事前探测，30 秒 TTL）
         * 面板该同时显示两者：一个回答"为什么刚才失败"，一个回答"现在该选谁"。
         *
         * 区域没有这个端点时只有 `unsupported: true` —— 绝不编造等级。
         */
        load: (() => {
          const snapshot = currentBusyLevels();
          const counts = {};
          for (const level of snapshot.levels.values()) counts[level] = (counts[level] || 0) + 1;
          const warnings = [...snapshot.levels.entries()]
            .filter(([, level]) => isBusyLevel(level))
            .map(([model, level]) => ({ model, level, label: busyLabel(level) }));
          return {
            at: snapshot.at ? new Date(snapshot.at).toISOString() : '',
            ageMs: snapshot.ageMs,
            stale: snapshot.stale,
            known: snapshot.levels.size,
            counts,
            warnings,
            ...(snapshot.unsupported ? { unsupported: true } : {}),
            ...(snapshot.error ? { error: snapshot.error } : {}),
          };
        })(),
        /*
         * `authFile` 同样是本机绝对路径（`C:\Users\<名>\AppData\…\.info`）。
         *
         * 它原先无条件回给所有调用方，控制台/插件靠它对照"桥用的是哪个登录
         * 文件"。但那是管理面信息：client key 只要知道"有凭据"就够了，
         * 不需要知道这台机器上的用户名与目录结构。
         *
         * 非 local 时只回**文件名**（不含目录）：既保留"是哪个文件的快照"这层
         * 可读线索，又不泄漏路径。
         */
        authFile: isLocalCaller ? AUTH_PATH : basename(AUTH_PATH),
        ...(AUTH_PATH !== AUTH_PINNED_PATH
          ? {
            authFilePinned: isLocalCaller ? AUTH_PINNED_PATH : basename(AUTH_PINNED_PATH),
            authFollow: true,
          }
          : {}),
        /*
         * 凭据状态：**逐字段**在构造时就分好层了（见上面 `isLocalCaller` 的说明），
         * 这里直接回 —— 不要再套一层 redact，否则 local 视图会连自己需要的
         * `desktopUserId` 也拿不到（面板要靠它显示"桌面 vs 桥"是不是同一个钱包）。
         */
        credential,
        // 客户端定位结果（**只读内存缓存、绝不触发探测** —— /health 有 4 秒超时
        // 约束，慢探测会让控制台把桥误判成"未运行"；没定位过就显示空）
        clientExe: atRestUsedExe || wbExeCache || '',
        /*
         * 默认视图**实际**给哪些模型：与 `GET /v1/models`（不带参数）走同一个
         * 函数。面板拿它当「客户端一键拉取会看到什么」的权威口径 —— 早先这里
         * 写死 `pickFeatured`，一改默认规模就会与客户端真正拉到的对不上。
         */
        models: dv.map((m) => m.id),
        /*
         * 默认视图的规模设置。
         *
         * 面板与「接入」卡片要能说清三件事：客户端一键拉取会看到几个（`count`）、
         * 这个数**从哪来**（`source`：panel / env / builtin）、全量目录有多少
         * （`total`）。写错值时 `invalid` 会带上原始字符串，诊断页据此提示
         * 「这个值没被采用」—— 而不是让用户以为配置生效了。
         */
        modelsDefault: {
          ...effectiveModelsDefault(),
          total: catalog.length || fallbackCatalog(region).length,
          /** 客户端不带参数时（`GET /v1/models`）实际会拿到几个。 */
          count: dv.length,
          /*
           * 点名清单里被丢掉的那些（通常因为上游下架）。**只在非空时出现**，
           * 这样正常状态下 `/health` 不会多出一个恒为空的字段。
           *
           * 有了它，面板就能直接说「glm-5.1 已不在目录里，所以你没看到它」，
           * 而不是让用户对着"我明明勾了三个"自己猜。
           */
          ...(dropped.length ? { dropped } : {}),
        },
        catalogSize: catalog.length,
        catalogAt: catalogCache.at ? new Date(catalogCache.at).toISOString() : null,
        catalogRefreshing: !!catalogRefreshing,
        upstreamShape: catalogCache.shape || null,
        // 进程级计数：真实请求数（不含 /health 探活）/ 失败数 / 状态码分布 / 限流触发数
        process: {
          requests: procStats.requests,
          errors: procStats.errors,
          byStatus: procStats.byStatus,
          rateLimited: rateState.limited,
        },
        // 客户端凭据分层（B2）：只暴露启用状态与数量，**绝不回显 key 或哈希**
        clients: { enabled: CLIENT_KEY_HASHES.size > 0, count: CLIENT_KEY_HASHES.size },
        // 自动签到的内存态：桥重启后清空、重新判定（上游幂等兜底）
        autoCheckinEnabled: AUTO_CHECKIN_ENABLED,
        /*
         * 自动签到状态（issue #32 之后带多账号明细）。
         *
         * ## 为什么按调用方分层
         *
         * `accounts[]` 里有本机**每一个**已登录账号的 uid 与昵称 —— 那是账号
         * 枚举能力，与 `/v1/checkin/accounts` 同一级别（那边已经明确挡在管理面
         * 闸门后）。而 `/health` 是给**所有**调用方用的探活端点，chat-only 的
         * client key 也能打进来（控制台/插件/客户端都靠它判“桥在不在”）。
         *
         * 所以：
         *   · local（本机管理钥匙）→ 完整 `autoCheckin`（含 accounts[]）；
         *   · client key           → 只给"有没有跑、结果是什么"这两个非身份字段，
         *                            不含任何账号标识。
         *
         * 这不是"过度谨慎"：把别人的账号列表递给一把只该聊天的 key，等于让
         * 一次 key 泄漏顺带暴露"这台机器上有几个号、分别是谁"。
         */
        autoCheckin: requestScope.getStore()?.client === 'local'
          ? autoCheckinState
          : autoCheckinPublicView(),
        /*
         * 后台续期状态（仅时间戳 / 计数 / 错误类型，不含任何凭据内容）。
         * 池换号关闭或 WORKBUDDY_ACCOUNT_VAULT_REFRESH=0 时 enabled=false。
         * 给控制台、插件和 doctor 一个统一的可观测入口（差距收敛 P1-2）。
         */
        renewal: { ...renewalState },
        /* 设备令牌状态（仅本机管理钥匙可见；不含 token 本身，只含来源/长度/时间/错误）。 */
        ...(isLocalCaller ? { deviceToken: deviceTokenProvider.status() } : {}),
      });
    }

    // ── 默认视图规模（面板「可用模型」里的「桥返回几个模型」）─────────────
    /*
     * 这条不是 OpenAI 协议的一部分，是本项目自己的设置面：客户端的「获取模型
     * 列表」按钮不会带 `all=1`，用户想让它们看到全部就得改**默认视图**。
     *
     * 存在桥的数据目录（不是 `.env`）：改了**立即生效**、不需要重启桥，也不需要
     * 用户去手改配置文件。环境变量仍是部署级默认，面板没存过时才用。
     */
    if (url.pathname === '/v1/models/default' && req.method === 'GET') {
      const current = effectiveModelsDefault();
      /*
       * 与 POST 回同一套字段（含 `count` / `total`）。
       *
       * 为什么 GET 也要算这两个数：面板刚打开时只调一次 GET 就要把
       * 「当前一键拉取给 N 个 · 目录共 M 个」显示出来 —— 若 GET 不给，
       * 页面得等一次目录加载才敢显示，而那时文案会先空一截。
       * 用**缓存**里的目录算，不触发上游抓取（这条是高频探活路径）。
       */
      const catalog = catalogCache.models;
      let region = '';
      try { region = upstreamRegion(await resolveAuth()); } catch { region = ''; }
      return json(res, 200, {
        ok: true,
        ...current,
        env: process.env.WORKBUDDY_MODELS_DEFAULT || '',
        saved: readSavedModelsDefault(),
        file: modelsDefaultFile(),
        total: catalog.length || fallbackCatalog(region).length,
        count: defaultViewModels(catalog, region).length,
      });
    }

    if (url.pathname === '/v1/models/default' && req.method === 'POST') {
      // 超限必须回 413（原先被 catch 吞成 "body must be a JSON object"，见 readJsonBody）
      const parsedBody = await readJsonBody(req, res);
      if (!parsedBody.ok) return undefined;
      const body = parsedBody.body;
      if (!body || typeof body !== 'object') {
        return json(res, 400, { ok: false, error: 'body must be a JSON object' });
      }
      /*
       * 两种提交形状，二选一：
       *   - `{ value }` → `curated` / `all` / 正整数（按数量给）；
       *        传 `null` / 空串 = 清掉面板偏好，回落到环境变量或内建精选。
       *   - `{ ids: [...] }` → **只给这几个**（按名字点名，保持提交顺序）。
       *
       * 非法值**直接 400**（与配置校验同一套判据）：这是用户主动提交的设置，
       * 静默回退会让面板显示的和实际生效的不是一回事。
       */
      const rawIds = body.ids;
      const wantsIds = Array.isArray(rawIds);
      const rawValue = body.value;
      const clearing = !wantsIds && (rawValue === null || rawValue === undefined
        || (typeof rawValue === 'string' && rawValue.trim() === ''));
      const parsedIds = wantsIds ? parseIdsDefault(rawIds) : null;
      if (wantsIds && !parsedIds) {
        return json(res, 400, {
          ok: false,
          error: 'ids 里没有可用的模型 id（不能为空，且必须是可见 ASCII）',
        });
      }
      const parsed = wantsIds ? parsedIds : (clearing ? null : parseModelsDefault(rawValue));
      if (!wantsIds && !clearing
        && (parsed.invalid || (parsed.mode === 'curated' && String(rawValue).trim().toLowerCase() !== 'curated'))) {
        return json(res, 400, {
          ok: false,
          error: `不认识的取值：${String(rawValue)}（只能是 curated / all / 正整数）`,
        });
      }
      try {
        if (clearing) {
          if (existsSync(modelsDefaultFile())) unlinkSync(modelsDefaultFile());
          savedModelsDefault = null;
        } else {
          mkdirSync(dirname(modelsDefaultFile()), { recursive: true });
          // 原子写：半截 JSON 会让下次启动读到「没保存过」，看似回滚、毫无提示
          const tmp = `${modelsDefaultFile()}.tmp`;
          const record = wantsIds
            ? { ids: parsed.ids, savedAt: new Date().toISOString() }
            : {
              value: String(typeof rawValue === 'number' ? rawValue : String(rawValue).trim()),
              savedAt: new Date().toISOString(),
            };
          writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
          renameSync(tmp, modelsDefaultFile());
          savedModelsDefault = parsed;
        }
      } catch (e) {
        return json(res, 500, { ok: false, error: `保存失败：${e.message}` });
      }
      const current = effectiveModelsDefault();
      const catalog = await upstreamCatalog().catch(() => []);
      let region = '';
      try { region = upstreamRegion(await resolveAuth()); } catch { region = ''; }
      return json(res, 200, {
        ok: true,
        ...current,
        saved: readSavedModelsDefault(),
        total: catalog.length || fallbackCatalog(region).length,
        count: defaultViewModels(catalog, region).length,
      });
    }

    // ── OAuth device-code sign-in（第二条凭据来源）─────────────────────
    // 全部走同一道本地令牌闸门；响应里**永远不含** access / refresh token。
    if (url.pathname === '/v1/auth/source' && req.method === 'GET') {
      return json(res, 200, { ok: true, ...await credentialStatus() });
    }

    if (url.pathname === '/v1/auth/source' && req.method === 'POST') {
      // 超限回 413（原先被吞成 "source must be one of …"；连接也会被 pause 卡死）
      const parsedBody = await readJsonBody(req, res);
      if (!parsedBody.ok) return undefined;
      const body = parsedBody.body;
      try {
        await setSourcePreference(body?.source);
        return json(res, 200, { ok: true, ...await credentialStatus() });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    }

    if (url.pathname === '/v1/auth/credentials' && req.method === 'GET') {
      const credentials = await listPluginCredentials();
      return json(res, 200, {
        ok: true,
        configuredSource: await effectiveSource(),
        // 读取动作本身会加载密钥：状态字段必须放在 credentials 之后取
        storeMode: credentialStoreMode(),
        storeKeySource: credentialKeySource,
        fallbackReason: credentialStoreFallback,
        activeUid: readActiveUid(),
        credentials,
        ...(pluginCredentialError ? { error: pluginCredentialError } : {}),
      });
    }

    if (url.pathname === '/v1/auth/credentials' && req.method === 'DELETE') {
      const uid = url.searchParams.get('uid') || '';
      if (!uid) return json(res, 400, { ok: false, error: 'uid is required' });
      try {
        await deletePluginCredential(uid);
        return json(res, 200, { ok: true, credentials: await listPluginCredentials() });
      } catch (e) {
        return json(res, 500, { ok: false, error: e.message });
      }
    }

    if (url.pathname === '/v1/auth/active' && req.method === 'POST') {
      // 超限回 413（原先被吞成 "uid is required"）
      const parsedBody = await readJsonBody(req, res);
      if (!parsedBody.ok) return undefined;
      const body = parsedBody.body;
      if (!body || typeof body.uid !== 'string' || !body.uid) {
        return json(res, 400, { ok: false, error: 'uid is required' });
      }
      try {
        await setActivePluginCredential(body.uid);
        return json(res, 200, { ok: true, activeUid: body.uid });
      } catch (e) {
        return json(res, 400, { ok: false, error: e.message });
      }
    }

    if (url.pathname === '/v1/auth/device' && req.method === 'POST') {
      /*
       * 超限回 413，且**绝不带着默认值继续**。
       *
       * 原先 `body = null` 之后 `region` 落到默认 `'cn'`，于是一个超限请求反而
       * 向上游申请了一次设备码 —— 有副作用（花配额、可能弹出授权页）而且用户
       * 完全不知道这次登录从哪来。
       */
      const parsedBody = await readJsonBody(req, res);
      if (!parsedBody.ok) return undefined;
      const body = parsedBody.body;
      const region = body?.region || process.env.WORKBUDDY_LOGIN_REGION || 'cn';
      try {
        const started = await startDeviceLogin(region);
        const opened = body?.open === true ? openExternalUrl(started.url) : false;
        return json(res, 200, { ok: true, ...started, opened });
      } catch (e) {
        return json(res, 502, { ok: false, error: e.message });
      }
    }

    if (url.pathname === '/v1/auth/device' && req.method === 'GET') {
      const state = url.searchParams.get('state') || '';
      if (!state) return json(res, 400, { ok: false, error: 'state is required' });
      try {
        const result = await pollDeviceLogin(state);
        return json(res, 200, { ok: true, ...result });
      } catch (e) {
        return json(res, 502, { ok: false, error: e.message });
      }
    }

    if (url.pathname === '/v1/auth/device' && req.method === 'DELETE') {
      const state = url.searchParams.get('state') || '';
      pendingLogins.delete(state);
      return json(res, 200, { ok: true });
    }

    /*
     * `GET /v1/load` —— 当前各模型的拥堵程度（只读、免费）。
     *
     * 为什么单独开一个端点而不是只塞在 /v1/models 里：
     *   1. 拥堵的 TTL（30s）比目录（5min）短得多，把两者绑在一起会让用户
     *      要么拿到过期负载、要么为了刷新负载把整份目录也重取一遍；
     *   2. 面板/CLI 想显示"现在挤不挤"时不需要模型清单；
     *   3. `?refresh=1` 的语义干净：只强制重探负载。
     *
     * 区域没有这个端点时（国际区实测 404）返回 200 + `unsupported: true`，
     * **不是错误** —— 那不是调用方的问题，也不该让面板显示一个红叉。
     */
    /*
     * `/v1/tps` —— 输出速度测速（tokens/second）。
     *
     * ## 为什么要有这个端点
     *
     * 用户选模型时只能看倍率与上下文窗口，但**输出速度才是决定总耗时的那一项**：
     * dsh 把模型当子代理并发跑、每个还要多轮往返，于是"便宜的慢模型"可能比
     * "贵的快模型"更费总时间。实测（同类项目）：同样倍率的四个模型中位速度差 3.8 倍。
     *
     * ## 为什么必须显式触发
     *
     * 它花的是真积分（每次约 0.01–0.15）。任何"自动跑"的设计都会让用户在
     * 不知情的情况下付费，所以只能由调用方点名（`?model=`）。
     *
     * ## 缓存
     *
     * 默认 30 分钟内复用结果：同一段会话里反复点"测速"不该反复付费。
     * `?refresh=1` 强制重测。
     */
    if (url.pathname === '/v1/tps') {
      if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'GET only' });
      const modelId = String(url.searchParams.get('model') || '').trim();
      if (!modelId) return json(res, 400, { ok: false, error: 'model is required' });
      const wantRefresh = url.searchParams.get('refresh') === '1';
      const cached = tpsCache.get(modelId);
      if (!wantRefresh && cached && Date.now() - cached.at < TPS_CACHE_TTL_MS) {
        return json(res, 200, { ok: true, cached: true, sample: cached.sample });
      }
      try {
        const sample = await measureTpsForModel(modelId);
        tpsCache.set(modelId, { at: Date.now(), sample });
        return json(res, 200, { ok: true, cached: false, sample });
      } catch (e) {
        /*
         * 测速失败**不撒谎**：如实回错误，且不往缓存里塞假数据 ——
         * 否则用户会在 30 分钟内一直看到一个编出来的数字。
         */
        return json(res, 200, {
          ok: false,
          error: shortError(e?.message || e, 200),
          sample: summarizeTps(modelId, [], TPS_PROBE_RUNS),
        });
      }
    }

    if (url.pathname === '/v1/load') {
      const wantRefresh = url.searchParams.get('refresh') === '1';
      if (wantRefresh || !busyCache.at) {
        // 冷启动时目录可能还没取过：先确保有模型 id 可问
        if (!catalogCache.models.length) {
          await refreshCatalog().catch(() => {});
        }
        await refreshBusyLevels({ force: wantRefresh }).catch(() => {});
      }
      const snapshot = currentBusyLevels();
      const models = [];
      for (const [model, level] of snapshot.levels) {
        models.push({
          model,
          level,
          label: busyLabel(level),
          warning: isBusyLevel(level),
        });
      }
      // 忙的排前面：面板/CLI 最想知道"哪些现在别选"
      models.sort((a, b) => Number(b.warning) - Number(a.warning));
      return json(res, 200, {
        ok: true,
        at: snapshot.at ? new Date(snapshot.at).toISOString() : '',
        ageMs: snapshot.ageMs,
        stale: snapshot.stale,
        ttlMs: BUSY_TTL_MS,
        known: snapshot.levels.size,
        models,
        ...(snapshot.unsupported ? { unsupported: true } : {}),
        ...(snapshot.error ? { error: snapshot.error } : {}),
      });
    }

    if (url.pathname === '/v1/models') {
      const all = url.searchParams.get('all') === '1';
      // refresh=1：强制重取上游目录。失败**不清空旧缓存**——宁可给一份标了
      // 年纪的目录，也别让页面突然空白；staleMs 就是那个「年纪」。
      const wantRefresh = url.searchParams.get('refresh') === '1';
      let staleMs = null;
      if (wantRefresh) {
        const startedAt = Date.now();
        // 手动刷新是明确的用户动作：无视负缓存，否则"点了没反应"。
        const r = await refreshCatalog({ bypassNegative: true });
        if (!r.ok) {
          // 只有缓存**确实比本次刷新更旧**才叫「旧缓存」。若本次刷新已经更新过
          // 缓存（例如冷启动只拿到部分目录），说「0 秒前的缓存」是误导。
          staleMs = catalogCache.at && catalogCache.at < startedAt ? Date.now() - catalogCache.at : null;
          log('models refresh failed; serving cached catalog',
            staleMs === null ? 'no usable cache' : `${Math.round(staleMs / 1000)}s old`);
        }
      }
      // 刚刷过就别再走 upstreamCatalog()（它在缓存为空时会再触发一次刷新，等于白打一轮上游）
      const catalog = wantRefresh ? catalogCache.models : await upstreamCatalog();

      /*
       * 区域（用于 FEATURED 的 `regions` 过滤）。
       * 凭据读不出来时给空串 —— 那时只列**全区域**条目：region-restricted 的
       * 条目在没有区域信息时不敢声称可用（多报一个一调就 400 的模型比少报更糟）。
       */
      let region = '';
      try { region = upstreamRegion(await resolveAuth()); } catch { region = ''; }

      let models;
      if (!catalog.length) {
        // 上游目录取不到：退回精选定义，至少让客户端能用。
        // 能力标记照抄 FEATURED 的定义（原先这里给所有模型硬写 `images: true`
        // 且从不给 reasoning —— 对非视觉模型是**多报**，对推理模型是**漏报**）。
        models = fallbackCatalog(region);
      } else if (all) {
        models = catalog;
      } else {
        /*
         * 默认视图：精选集 + 可选放大。
         *
         * `WORKBUDDY_MODELS_DEFAULT`（桥级）与 `?limit=N`（请求级）在
         * `defaultViewModels` 里合流：没配就是原来的 3 个精选，配了才放宽。
         */
        const rawLimit = Number(url.searchParams.get('limit'));
        models = defaultViewModels(
          catalog,
          region,
          Number.isFinite(rawLimit) && rawLimit > 0 ? Math.trunc(rawLimit) : 0,
        );
      }

      /*
       * 按模型上下文 / 输出预算（控制台「可用模型」与 dsh 插件面板共用同一份文件）。
       * 每次输出目录时现读小文件，保证控制台改完立刻生效，不需要重启桥。
       *
       * 语义：
       *   - context_window = 生效值：按模型自定义 > （全局覆盖 > 模型真实上限，即默认最大）
       *   - context_window_auto = 不含按模型自定义的自动值（dsh 面板据此区分「自动 / 自定义」）
       *   - max_output_tokens 保持官方输出上限；max_output_tokens_effective = 按模型输出预算（设了自定义才给）
       */
      const budgets = readModelBudgets();
      // 促销是否生效按“现在”算，而不是目录抓取那一刻：夜间免费/折扣在
      // 23:00、08:00 切换时，只要客户端重新拉目录就能看到新价格。
      const promoNow = new Date();
      /*
       * 拥堵等级（这一分钟的事实，不落盘）。
       *
       * 只在**输出时**并入：目录条目本身不带它，所以它不会有磁盘副本 ——
       * 一个能活过重启的"空闲"徽标就是假话。
       * 探针没答的模型保持不出现该字段（`unknown` 是上游的明确回答，不混为一谈）。
       */
      const busySnapshot = currentBusyLevels();
      const list = models.map((m) => {
        const promo = applyPromotion({
          baseCredits: creditsOf(m),
          promotions: m.promotionRules,
          now: promoNow,
        });
        const credits = promo.credits;
        // 上游 tags 里混着旧促销徽章；这里只保留有效的那一个，过期活动
        // （step-5-preview / space-bunny）不会继续以 badge: 形式露出来。
        const tags = Array.isArray(m.tags)
          ? m.tags.filter((tag) => !/^badge:/.test(String(tag)))
          : [];
        if (promo.badge) {
          tags.push(`badge:${promo.badge}${promo.badgeColor ? `:${promo.badgeColor}` : ''}`);
        }
        /*
         * 档位：只在目录说"支持推理"时才给。
         *   1. 上游给了 `reasoning.supportedEfforts`（官方 GUI 的档位表）→ 原样用；
         *   2. 没给（老账号 / 老目录）→ 退回按 id 的实测表；
         *   3. 实测表也没有 → 默认低/中/高。
         * **空数组也要发**：那是"实测一个档都不收"（如网关暂时不接的 claude-*），
         * 插件看到空数组就不声明推理 —— 选择器不显示一个必然失败的控件。
         */
        const upstreamEfforts = Array.isArray(m.reasoningEfforts) && m.reasoningEfforts.length
          ? m.reasoningEfforts
          : null;
        const efforts = m.supportsReasoning ? (upstreamEfforts || effortsFor(m.id)) : null;
        const defaultEffort = typeof m.defaultReasoningEffort === 'string'
          && Array.isArray(efforts) && efforts.includes(m.defaultReasoningEffort)
          ? m.defaultReasoningEffort
          : '';
        const contextOverride = Number(budgets.contextWindowByModel[m.id]) || 0;
        const autoContextWindow = autoContextWindowForModel(m);
        const contextWindow = contextWindowForModel(m, contextOverride);
        const outputOverride = Number(budgets.paramsByModel?.[m.id]?.maxTokens) || 0;
        const effectiveOutput = outputOverride > 0
          ? (m.maxOutput && outputOverride > m.maxOutput ? m.maxOutput : outputOverride)
          : 0;
        return {
          id: m.id,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'workbuddy',
          ...(busySnapshot.levels.get(m.id) && busySnapshot.levels.get(m.id) !== 'unknown'
            ? {
              busy_level: busySnapshot.levels.get(m.id),
              busy_label: busyLabel(busySnapshot.levels.get(m.id)),
              ...(isBusyLevel(busySnapshot.levels.get(m.id)) ? { busy_warning: true } : {}),
            }
            : {}),
          ...(m.name ? { name: m.name } : {}),
          ...(contextWindow ? { context_window: contextWindow } : {}),
          // 自动值（不含按模型自定义）；dsh 面板用它区分「自动 / 自定义」并显示自动档位。
          ...(autoContextWindow ? { context_window_auto: autoContextWindow } : {}),
          // 官方 GUI 的上下文档位（默认 + 可选）；上限 = 模型 maxInputTokens。
          ...(m.contextDefault ? { context_window_default: m.contextDefault } : {}),
          ...(Array.isArray(m.contextOptions) && m.contextOptions.length
            ? { context_window_options: m.contextOptions }
            : {}),
          ...(m.context ? { context_window_max: m.context } : {}),
          ...(m.maxOutput ? { max_output_tokens: m.maxOutput } : {}),
          // 按模型输出预算（只有设了自定义才给；没给 = 跟随官方输出上限 max_output_tokens）。
          ...(effectiveOutput > 0 ? { max_output_tokens_effective: effectiveOutput } : {}),
          // 兼容别名：不同客户端读不同的字段名（Claude Code 读 context_length /
          // max_input_tokens，Roo 读 max_tokens）。值与上一行保持同源，不另算一套。
          ...(contextWindow ? { context_length: contextWindow, max_input_tokens: contextWindow } : {}),
          ...(m.maxOutput ? { max_tokens: m.maxOutput } : {}),
          capabilities: {
            vision: m.images === true,
            tools: m.supportsToolCall !== false,
            reasoning: m.supportsReasoning === true,
          },
          architecture: { input_modalities: m.images ? ['text', 'image'] : ['text'] },
          ...(typeof credits === 'number' ? { credits } : {}),
          ...(m.images ? { supports_images: true } : {}),
          ...(m.supportsReasoning ? { supports_reasoning: true } : {}),
          ...(Array.isArray(efforts) ? { reasoning_efforts: efforts } : {}),
          ...(defaultEffort ? { default_reasoning_effort: defaultEffort } : {}),
          // 来源必须能分辨三种：官方目录给了 → upstream；按 id 实测过 → measured；
          // 两者都没有、只能用默认三档 → fallback。面板据此决定是否标「实测档位」。
          ...(Array.isArray(efforts)
            ? {
              reasoning_efforts_source: upstreamEfforts
                ? 'upstream'
                : (REASONING_EFFORTS_BY_MODEL[m.id] ? 'measured' : 'fallback'),
            }
            : {}),
          ...(Number.isFinite(m.defaultTemperature) ? { default_temperature: m.defaultTemperature } : {}),
          ...(m.canDisableThinking ? { can_disable_thinking: true } : {}),
          ...(m.onlyReasoning ? { only_reasoning: true } : {}),
          ...(m.official === true ? { official: true } : m.official === false ? { official: false } : {}),
          ...(m.supplemented ? { supplemented: true } : {}),
          ...(m.vendor ? { vendor: m.vendor } : {}),
          ...(tags.length ? { tags } : {}),
          ...(m.descriptionZh ? { description_zh: m.descriptionZh } : {}),
          ...(m.descriptionEn ? { description_en: m.descriptionEn } : {}),
          ...(promo.badge ? { badge: promo.badge } : {}),
          ...(promo.free ? { free: true } : {}),
          ...(promo.promotionActive ? { promotion_active: true } : {}),
          ...(promo.promotionText ? { promotion_text: promo.promotionText } : {}),
          ...(promo.promotionTextEn ? { promotion_text_en: promo.promotionTextEn } : {}),
          ...(promo.promotionUntil ? { promotion_until: promo.promotionUntil } : {}),
          ...(Number.isFinite(promo.promotionFactor) ? { promotion_factor: promo.promotionFactor } : {}),
        };
      });
      // staleMs 只在「刷新失败、退回过期缓存」时出现；成功时不带这个字段
      return json(res, 200, { object: 'list', data: list, ...(staleMs !== null ? { staleMs } : {}) });
    }
/*
 * `GET /v1/quota/all` —— 每个账号一份余额（面板的「账号旁显示余额」用）。
 *
 * 与 `/v1/quota` 的区别：那个只报**当前**账号。面板列所有账号时若自己循环调
 * N 次，会有 N 轮 HTTP + N 次上游请求，且错误口径与桥不一致。
 *
 * 串行打上游：这些请求打向不同网关，并发没有收益反而容易触发限流。
 * 单账号失败只落进它自己那行 —— 一个号令牌过期不该让整批显示不出来。
 */
if (url.pathname === '/v1/quota/all') {
  const wantRefresh = url.searchParams.get('refresh') === '1';
  if (!wantRefresh && quotaAllCache.at && Date.now() - quotaAllCache.at < QUOTA_ALL_TTL_MS) {
    // 缓存命中：同样把「成功读到余额」当反证清旧结论（只清，不写新结论）。
    applyQuotaAllHealthEvidence(quotaAllCache.body?.accounts);
    return json(res, 200, { ok: true, cached: true, ...quotaAllCache.body });
  }
  /*
   * 有过期缓存：先回旧值 + 后台刷新（与 /v1/quota 同口径的 stale-while-revalidate）。
   * 控制台每次打开页面都会走 /api/accounts → 这里；同步等上游（多账号串行 2~3 秒）
   * 会把整张账号表按在骨架屏上。旧值里仍可作健康反证，照常清理。
   */
  if (!wantRefresh && quotaAllCache.at) {
    applyQuotaAllHealthEvidence(quotaAllCache.body?.accounts);
    refreshQuotaAll().catch(() => { /* 后台刷新失败保留旧缓存，下次再试 */ });
    return json(res, 200, { ok: true, cached: true, stale: true, ...quotaAllCache.body });
  }
  try {
    const body = await refreshQuotaAll();
    return json(res, 200, { ok: true, cached: false, ...body });
  } catch (e) {
    return json(res, 502, { ok: false, error: shortError(e?.message || e, 200) });
  }
}

if (url.pathname === '/v1/quota') {
      try {
        /*
         * 把「这份余额属于哪个账号」一并带回。
         *
         * 控制台/插件都有自己的积分缓存；换号后如果只比余额数字，根本看不出
         * 旧账号的值还挂着（issue #6 的「账号新、余额旧」）。带 account 后，
         * 缓存可以按身份作废，而不是靠某个进程记得去 invalidate。
         */
        const auth = await resolveAuth();
        const quota = await fetchQuota(auth);
        // 成功读到余额 = 凭据仍被上游认可：清掉旧的结论性标记（吊销；正余额另清耗尽）。
        try {
          const qRegion = upstreamRegion(auth) === 'intl' ? 'global' : 'cn';
          const qUid = String(auth?.userId || auth?.uid || '');
          const qKey = accountHealthKey(qRegion, qUid);
          const qCur = healthStore.accounts[qKey];
          if (qCur && qCur.outcome !== 'ok') {
            const positive = typeof quota.total === 'number' && quota.total > 0;
            if (qCur.outcome === 'credential-rejected' || (qCur.outcome === 'out-of-credit' && positive)) {
              clearAccountHealthOnNewCredential(qRegion, qUid);
              log('account health cleared: quota evidence', qRegion, qUid.slice(0, 8), 'was', qCur.outcome);
            }
          }
        } catch { /* 清理失败不影响余额响应 */ }
        return json(res, 200, {
          ok: true,
          ...quota,
          quotaAt: Date.now(),
          account: auth.userId || auth.uid || '',
          source: auth.source,
          // 账实核对：最近 7 天的余额快照 + 采集间隔。页面用首尾快照对比
          // 本地账本；不足两条时显示“—”，不拿单点冒充变化。
          /*
           * 快照按账号分别记录。混着返回时，面板的"账实核对"会拿 A 账号最早
           * 的快照减 B 账号最新的快照 —— 两个钱包相减，差额毫无意义。
           *
           * 不限量账号的 -1 也要滤掉：老版本可能已经写入过，两个 -1 相减
           * 会得到 0，看起来像"余额没动过"。
           */
          /*
           * 只回轻量余额快照（t / account / total）：落盘文件保留完整 packages，
           * 但没有任何消费方读历史快照里的套餐明细（账实核对只比 total，当前套餐
           * 明细用顶层的 quota.packages）。真实 7 天 774 行里重复的 packages 把
           * 响应撑到 1.66MB；裁剪后约 50KB，序列化与传输都降一个数量级。
           */
          history: readQuotaHistory(7)
            .filter((row) => !row.account || row.account === (auth.userId || auth.uid || ''))
            .filter((row) => Number(row.total) >= 0)
            .map((row) => ({
              t: row.t,
              ...(row.account ? { account: row.account } : {}),
              total: row.total,
            })),
          snapshotIntervalMs: QUOTA_SNAPSHOT_INTERVAL_MS,
        });
      } catch (e) {
        return json(res, 502, { ok: false, error: e.message });
      }
    }

    if (url.pathname === '/v1/usage') {
      if (req.method === 'DELETE') {
        try {
          resetUsageLedger();
          return json(res, 200, { ok: true, cleared: true });
        } catch (e) {
          return json(res, 500, { ok: false, error: e.message });
        }
      }
      const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 7, 1), 90);
      const hours = url.searchParams.get('hours') === '1';
      return json(res, 200, { ok: true, ...summarizeUsage(days, { hours }) });
    }

    if (url.pathname === '/v1/requests') {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 500);
      // 进行中的请求（卡死可见性）：只报告，不干预 —— 本桥没有任何默认超时。
      const active = [...inflight.values()].map((r) => ({ ...r, runningMs: Date.now() - r.startedAt }));
      return json(res, 200, { ok: true, requests: recentRequests(limit), active, activeAlertMs: ACTIVE_ALERT_MS });
    }

    /*
     * ── 账号存档 / 重建（管理面，需本地令牌）───────────────────────────
     *
     * `GET  /v1/accounts/archive`              存档清单（不含令牌）
     * `POST /v1/accounts/archive`              立刻扫一遍并保存（`{refresh:true}` 同义）
     * `POST /v1/accounts/restore`              把存档里的某份放回登录目录 → `{key, file?}`
     * `POST /v1/accounts/rebuild`              用插件凭据反向重建登录快照 → `{uid}`
     *
     * 「登录就应该保存」的落地口：客户端换号是**覆盖**同名登录文件，被覆盖的那个
     * 账号在磁盘上没有第二份。这三个接口让"丢掉的客户端账号"能自己回来。
     * 响应里**永不含任何令牌**（存档是原样复制，重建后的凭据只写进登录文件）。
     */
    /*
     * `GET /v1/accounts/names` —— 纯本地的「uid → 昵称」表。
     *
     * 为什么需要独立一条：`/v1/checkin/accounts` 会**逐个打上游**（为了拿签到
     * 状态），耗时十几秒。而「导入对话」只需要昵称来做展示 —— 为了显示个名字
     * 等十几秒（还可能超时）不值得。
     *
     * 这里只做本地解密：读登录文件里的 account / allAccounts，用已有的
     * openAuthField 解开 `{$wbEncrypted:1, envelope}`。不解密就拿不到真名
     * （实测 4 个账号有 3 个是加密的）。
     *
     * 响应里**只有 uid 与昵称**，不含任何令牌。
     */
    if (url.pathname === '/v1/accounts/names') {
      const names = {};
      try {
        if (BRIDGE_SCOPED_ACCOUNTS) {
          const auth = await resolveAuth();
          if (auth?.userId && auth.nickname) names[auth.userId] = String(auth.nickname).trim();
          return json(res, 200, { ok: true, names, count: Object.keys(names).length });
        }
        /*
         * 不经过 readStoredAuth：它只返回派生的令牌字段（source/access/expiresAt…），
         * 把 account 那一层丢掉了。这里直接读原始文件。
         *
         * **要扫整个登录目录**，不能只读 AUTH_PATH —— 当前登录文件只有正在用的
         * 那个账号；历史上登录过的还在同目录的其它 .info 快照里（实测 4 个账号
         * 只有 1 个在当前文件里）。
         */
        /* 与 readLocalAccounts 同一判据：只认本桥区域的登录态，排除其它桥恢复出来的快照 */
        const activeRegion = BRIDGE_SCOPED_ACCOUNTS ? activeAuthRegion() : '';
        const files = [];
        try {
          for (const dir of AUTH_DIRS) {
            if (!dir) continue;
            let list;
            try {
              list = readdirSync(dir);
            } catch {
              continue;
            }
            for (const f of list) {
              if (f.endsWith('.info') && !f.includes('.observation.')
                && !(BRIDGE_SCOPED_ACCOUNTS && /\.restored-\d+\.info$/i.test(f))) {
                files.push(join(dir, f));
              }
            }
          }
        } catch { /* 目录读不到 */ }
        /* 当前文件排最后（优先用它的值） */
        if (!files.includes(AUTH_PATH)) files.push(AUTH_PATH);

        for (const file of files) {
          let raw;
          try {
            raw = JSON.parse(readFileSync(file, 'utf8'));
          } catch {
            continue; // 加密的 / 坏文件
          }
          const domain = String(raw?.auth?.domain || '');
          if (activeRegion && domain && regionOfDomain(domain) !== activeRegion) continue;
          const candidates = [raw.account, ...Object.values(raw.allAccounts || {})];
          for (const a of candidates) {
            if (!a) continue;
            const uid = String(a.uid || a.userId || a.uin || '');
            if (!uid) continue;
            let nick = '';
            try {
              nick = String((await openAuthField(a.nickname, 'nickname')) || '').trim();
            } catch {
              nick = '';
            }
            if (nick && !names[uid]) names[uid] = nick;
          }
        }
      } catch { /* 读不到就返回空表，调用方自行退回 */ }
      return json(res, 200, { ok: true, names, count: Object.keys(names).length });
    }

    if (url.pathname === '/v1/accounts/health') {
      if (req.method === 'GET') {
        const at = new Date();
        const accounts = Object.entries(healthStore.accounts).map(([key, e]) => {
          const [region, ...rest] = key.split(':');
          return { key, region, uid: rest.join(':'), ...normalizeHealthEntry(e) || e, excludedBy: exclusionOf(e, Date.now()) || null, label: healthOutcomeLabel(e.outcome, false), recoversAt: recoversAtOf(e, Date.now()) === Infinity ? null : new Date(recoversAtOf(e, Date.now())).toISOString() };
        });
        return json(res, 200, { ok: true, at: at.toISOString(), accounts, failoverEnabled: poolFailoverEnabled() });
      }
      if (req.method === 'POST') {
        const parsedBody = await readJsonBody(req, res);
        if (!parsedBody.ok) return undefined;
        const body = parsedBody.body || {};
        const action = String(body.action || '');
        if (action === 'probe') {
          const result = await probeAccountByUid(String(body.uid || ''), { model: body.model || '', inputTokens: body.inputTokens, confirmCharged: body.confirmCharged === true });
          const status = result.status && ![200].includes(result.status) ? 200 : 200;
          return json(res, status, result);
        }
        if (action === 'reset') {
          const key = String(body.key || ''); const uid = String(body.uid || '');
          let changed = false;
          for (const k of Object.keys(healthStore.accounts)) {
            if ((key && k === key) || (uid && k.endsWith(':' + uid))) { delete healthStore.accounts[k]; changed = true; }
          }
          if (changed) { healthSaveTimer && clearTimeout(healthSaveTimer); healthSaveTimer = null; try { mkdirSync(RUNTIME_DATA_DIR, { recursive: true }); writeFileAtomic(healthStoreFile(), JSON.stringify({ v: 1, updatedAt: Date.now(), accounts: healthStore.accounts }), 0o600); } catch { /* ignore */ } }
          return json(res, 200, { ok: true, changed, accounts: healthStore.accounts });
        }
        if (action === 'verify') {
          // 刷新探针：用该账号当前凭据打一次 refresh。有效 → 轮换并写入保险箱、清旧结论；
          // 结论性拒绝（401/403/12153/invalid_grant）→ refreshPoolCredential 记 credential-rejected。不消耗积分。
          const uid = String(body.uid || '');
          const creds = await readPoolCredentials();
          const cred = creds.get(uid);
          if (!cred) return json(res, 404, { ok: false, error: 'unknown-account', uid });
          const region = cred.region === 'global' ? 'global' : 'cn';
          if (!cred.refresh) return json(res, 200, { ok: false, refreshed: false, uid, region, error: 'no-refresh-token', health: healthStore.accounts[accountHealthKey(region, uid)] || null });
          const next = await refreshPoolCredential(cred, region);
          const entry = healthStore.accounts[accountHealthKey(region, uid)] || null;
          if (next) {
            return json(res, 200, { ok: true, refreshed: true, uid, region, expiresAt: next.expiresAt ? new Date(next.expiresAt).toISOString() : '', issuedAt: next.issuedAt ? new Date(next.issuedAt).toISOString() : '', health: null });
          }
          return json(res, 200, { ok: false, refreshed: false, uid, region, health: entry ? { ...normalizeHealthEntry(entry), excludedBy: exclusionOf(entry, Date.now()) || null, label: healthOutcomeLabel(entry.outcome, false) } : null });
        }
        if (action === 'maintain') {
          await maintainPoolCredentialsOnce();
          return json(res, 200, { ok: true });
        }
        return json(res, 400, { ok: false, error: 'unknown action' });
      }
      return json(res, 405, { ok: false, error: 'method not allowed' });
    }

    if (url.pathname === '/v1/pool/config') {
      if (req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          enabled: poolFailoverEnabled(),
          mode: poolMode(),
          strategy: poolStrategyPref,
          failoverAfter: effectiveFailoverAfter(),
          excludedUids: [...poolExcludedUids],
          rules: poolRulesMap,
          activeInflight: Object.fromEntries(poolInflightByUid),
          dispatchCounts: Object.fromEntries(poolDispatchCountByUid),
        });
      }
      if (req.method === 'POST') {
        const parsedBody = await readJsonBody(req, res);
        if (!parsedBody.ok) return undefined;
        const body = parsedBody.body || {};
        if (body.mode !== undefined) {
          const m = String(body.mode || '').trim().toLowerCase();
          if (m === 'off' || m === 'failover' || m === 'dispatch' || m === '') poolModePref = m;
        }
        if (body.strategy !== undefined) {
          const s = String(body.strategy || '').trim().toLowerCase();
          if (s === 'smart' || s === 'manual') poolStrategyPref = s;
        }
        if (body.failoverAfter !== undefined) {
          const n = Number(body.failoverAfter);
          poolFailoverAfterOverride = Number.isFinite(n) && n >= 0 ? Math.min(50, Math.floor(n)) : 0;
        }
        if (Array.isArray(body.excludedUids)) {
          poolExcludedUids.clear();
          for (const rawUid of body.excludedUids) {
            const uid = typeof rawUid === 'string' ? rawUid.trim() : '';
            if (uid) poolExcludedUids.add(uid);
          }
        }
        if (body.rules !== undefined) {
          poolRulesMap = parsePoolRulesInput(body.rules);
          for (const [uid, rule] of Object.entries(poolRulesMap)) {
            if (rule?.tier === 'exclude') poolExcludedUids.add(uid);
          }
        }
        clearStickyUidForRegion('cn');
        clearStickyUidForRegion('global');
        return json(res, 200, {
          ok: true,
          enabled: poolFailoverEnabled(),
          mode: poolMode(),
          strategy: poolStrategyPref,
          failoverAfter: effectiveFailoverAfter(),
          excludedUids: [...poolExcludedUids],
          rules: poolRulesMap,
        });
      }
      return json(res, 405, { ok: false, error: 'method not allowed' });
    }

    if (url.pathname === '/v1/accounts/vault') {
      // 诊断：凭据保险箱里有哪些账号（仅 uid/region/expiresAt；永不含令牌）。
      const creds = await readPoolCredentials();
      const rows = [...creds.values()].map((c) => ({ uid: c.uid, region: c.region, source: c.source, vaulted: c.vaulted === true, expiresAt: c.expiresAt ? new Date(c.expiresAt).toISOString() : '', hasRefresh: Boolean(c.refresh), refreshedAtMs: c.refreshedAtMs || 0 }));
      return json(res, 200, { ok: true, failoverEnabled: poolFailoverEnabled(), accounts: rows });
    }

    if (url.pathname === '/v1/accounts/archive') {
      if (req.method === 'GET') {
        return json(res, 200, {
          ok: true,
          dir: ACCOUNT_ARCHIVE_DIR,
          lastSweepAt: archiveSweepResult.at ? new Date(archiveSweepResult.at).toISOString() : '',
          scanned: archiveSweepResult.scanned,
          degraded: archiveSweepResult.degraded || 0,
          merged: archiveSweepResult.merged || 0,
          restored: archiveSweepResult.restored || 0,
          autoRestore: {
            at: autoRestoreResult.at ? new Date(autoRestoreResult.at).toISOString() : '',
            restored: autoRestoreResult.restored || 0,
            skipped: autoRestoreResult.skipped || 0,
            reason: autoRestoreResult.reason || '',
            items: (autoRestoreResult.items || []).map((i) => ({ key: i.key, uid: i.uid })),
          },
          accounts: listArchivedAccounts(),
        });
      }
      if (req.method === 'POST') {
        const started = Date.now();
        const result = await sweepLoginArchive(true);
        return json(res, 200, {
          ok: true,
          dir: ACCOUNT_ARCHIVE_DIR,
          ms: Date.now() - started,
          stored: result.stored,
          scanned: result.scanned,
          degraded: result.degraded || 0,
          merged: result.merged || 0,
          restored: result.restored || 0,
          accounts: listArchivedAccounts(),
        });
      }
      return json(res, 405, { ok: false, error: 'method not allowed' });
    }

    if (url.pathname === '/v1/accounts/restore' && req.method === 'POST') {
      const parsedBody = await readJsonBody(req, res);
      if (!parsedBody.ok) return undefined;
      const body = parsedBody.body || {};
      const key = typeof body.key === 'string' ? body.key : (typeof body.uid === 'string' ? body.uid : '');
      if (!key) return json(res, 400, { ok: false, error: 'key (uid / uin) is required' });
      const result = restoreArchivedLoginFile(key, typeof body.file === 'string' ? body.file : '');
      if (!result.ok) return json(res, 400, result);
      // 恢复出来的快照要立刻出现在账号列表里 → 目录与积分都属于账号，作废重取
      invalidateCatalogCache();
      return json(res, 200, {
        ...result,
        note: '已作为新快照放回登录目录；面板下一次刷新会看到它。切换仍按文件走。',
      });
    }

    if (url.pathname === '/v1/accounts/rebuild' && req.method === 'POST') {
      const parsedBody = await readJsonBody(req, res);
      if (!parsedBody.ok) return undefined;
      const body = parsedBody.body || {};
      /*
       * uid 省略时：把所有"只剩插件凭据、登录目录里已没有它的文件"的账号都重建一遍。
       * 这正是用户说「客户端账号不见了」时的最短修复路径 —— 不必先知道 uid。
       *
       * 判据必须是**登录目录里有没有它的 .info**，不能是"存档里有没有它"：
       * 存档只记录"曾经见过"，而事故形态恰恰是文件被覆盖后存档里也没有
       * （第一次存档发生在覆盖之后）。用存档当判据会漏掉真正该救的那个号。
       */
      const wanted = typeof body.uid === 'string' && body.uid ? [body.uid] : null;
      let targets = wanted;
      if (!targets) {
        const here = new Set();
        for (const dir of loginScanDirs()) {
          let names = [];
          try { names = readdirSync(dir).filter((n) => n.endsWith('.info')); } catch { continue; }
          for (const name of names) {
            const path = join(dir, name);
            let raw;
            try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { continue; }
            const field = raw?.auth?.accessToken;
            if (!field) continue;
            try {
              const claims = decodeJwt(await openAuthField(field, 'accessToken'));
              if (claims.sub) here.add(String(claims.sub));
            } catch { continue; }
          }
        }
        const creds = await readAllPluginCredentials();
        targets = creds.map((c) => String(c.uid)).filter((uid) => uid && !here.has(uid));
      }
      const results = [];
      for (const uid of targets) {
        try {
          results.push(await rebuildLoginFileFromCredential(uid));
        } catch (e) {
          results.push({ ok: false, uid, error: shortError(e?.message || e, 200) });
        }
      }
      if (results.some((r) => r.ok)) invalidateCatalogCache();
      return json(res, 200, {
        ok: results.every((r) => r.ok) || results.some((r) => r.ok),
        results,
        note: '重建的是登录目录里的**新快照**（*.rebuild-*.info），客户端活动文件未被改动。',
      });
    }

    /*
     * 多账号签到：本机每个已登录账号各领各的。
     * 只读登录文件、只做签到 —— **不参与模型请求路由**（红线：单账号供给）。
     */
    if (url.pathname === '/v1/checkin/accounts') {
      return await handleCheckinAccounts(req, res, false);
    }
    if (url.pathname === '/v1/checkin/all') {
      if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'method not allowed' });
      return await handleCheckinAccounts(req, res, true);
    }

    if (url.pathname === '/v1/checkin') {
      try {
        const auth = await resolveAuth();
        if (req.method === 'POST') {
          let claim;
          try {
            claim = await claimDailyCheckin(auth);
          } catch (e) {
            const msg = String(e.message || e);
            /*
             * 「这个账号没有签到活动」不是失败：国际版网关根本没有积分活动。
             *
             * 以前这里直接落进外层 catch 变成 502 `ok:false`，面板只能显示
             * 「领取失败：签到活动未开启或已过期」—— 用户会以为账号坏了/漏签了，
             * 实际是这个网关不提供这事。现在如实回 200 + `noActivity`，让界面
             * 说「没有签到活动」，而不是报错。
             */
            if (NO_CHECKIN_ACTIVITY_RE.test(msg)) {
              const status = await fetchCheckinStatus(auth).catch(() => null);
              return json(res, 200, { ok: true, noActivity: true, status, message: msg });
            }
            throw e;
          }
          const status = await fetchCheckinStatus(auth).catch(() => null);
          return json(res, 200, { ...claim, status });
        }
        return json(res, 200, { ok: true, status: await fetchCheckinStatus(auth) });
      } catch (e) {
        return json(res, 502, { ok: false, error: e.message });
      }
    }

    // ── Miora 媒体生成（计费能力，提交是异步的）─────────────────────────
    /*
     * 这些 handler 必须 await：不 await 的异步 handler 一旦 reject（客户端中途
     * 断开的 readBody、上游/磁盘意外错误），rejection 会绕过本函数的 try/catch
     * 变成 unhandled rejection —— Node 默认直接退出整个桥进程。
     */
    if (url.pathname === '/v1/videos' && req.method === 'POST') {
      return await handleVideoSubmit(req, res);
    }
    if (url.pathname.startsWith('/v1/videos/') && req.method === 'GET') {
      return await handleVideoLookup(req, res, url.pathname, url);
    }
    if (url.pathname === '/v1/images/generations' && req.method === 'POST') {
      return await handleOpenAIImagesGenerations(req, res);
    }
    if (url.pathname === '/v1/images' && req.method === 'POST') {
      return await handleImageGenerate(req, res);
    }
    if (url.pathname === '/v1/images/edits' && req.method === 'POST') {
      return await handleImageEdit(req, res);
    }
    if (url.pathname.startsWith('/v1/images/') && url.pathname !== '/v1/images/edits' && req.method === 'GET') {
      return await handleImageLookup(req, res, url.pathname, url);
    }

    // ── WorkBuddy 原生网页搜索（不经过 DeepSeek）────────────────────────
    if (url.pathname === '/v1/web_search' && req.method === 'POST') {
      let raw;
      try {
        raw = await readBody(req, 64 * 1024);
      } catch (e) {
        if (e.code === 'BODY_TOO_LARGE') {
          return rejectTooLarge(req, res, 'openai', oversizeMessage(e, 'web_search'));
        }
        throw e;
      }
      let body;
      try { body = JSON.parse(raw); }
      catch { return json(res, 400, { error: { message: 'invalid JSON body', type: 'invalid_request' } }); }
      const query = typeof body?.query === 'string' ? body.query.trim() : '';
      if (query.length < 2) {
        return json(res, 400, { error: { message: 'workbuddy-bridge: "query" must be at least 2 characters', type: 'invalid_request' } });
      }
      if (query.length > 4000) {
        return json(res, 400, { error: { message: 'workbuddy-bridge: "query" is too long (max 4000)', type: 'invalid_request' } });
      }
      if (body?.freshness !== undefined && !SEARCH_FRESHNESS_RE.test(String(body.freshness))) {
        return json(res, 400, {
          error: {
            message: 'workbuddy-bridge: "freshness" must be d/d1..d30, m/m1..m12 or y/y1..y5',
            type: 'invalid_request',
          },
        });
      }
      let maxResults = 5;
      if (body?.max_results !== undefined) {
        const n = Number(body.max_results);
        if (!Number.isInteger(n) || n < 1 || n > SEARCH_MAX_RESULTS) {
          return json(res, 400, {
            error: {
              message: `workbuddy-bridge: "max_results" must be an integer 1-${SEARCH_MAX_RESULTS}`,
              type: 'invalid_request',
            },
          });
        }
        maxResults = n;
      }
      const startedAt = Date.now();
      const ac = new AbortController();
      req.on('aborted', () => ac.abort());
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });
      try {
        await acquireRateSlot(ac.signal, requestScope.getStore()?.client || 'local');
        const search = await workbuddySearch(
          {
            query,
            maxResults,
            allowedDomains: body?.allowed_domains,
            freshness: body?.freshness,
          },
          { conversationId: req.headers['x-conversation-id'] || trace(), signal: ac.signal },
        );
        recordRequest({
          model: 'web-search', kind: 'search', stream: false, ms: Date.now() - startedAt,
          ok: true, status: 200, code: null,
        });
        log(`web_search results=${search.results.length} provider=${search.provider || '-'} ms=${Date.now() - startedAt}`);
        return json(res, 200, {
          object: 'web_search',
          query,
          provider: search.provider,
          results: search.results,
          total_results: search.total_results,
          response_time_ms: search.response_time_ms,
          truncated: search.truncated,
        });
      } catch (e) {
        if (e?.code === 'RATE_LIMIT_ABORTED' || e?.code === 'WEB_SEARCH_ABORTED' || ac.signal.aborted) return;
        const rateLimited = e?.code === 'RATE_LIMITED' || e?.code === 'WEB_SEARCH_RATE_LIMITED';
        const status = rateLimited ? 429 : (Number(e?.status) || (e?.code === 'WEB_SEARCH_TIMEOUT' ? 504 : 502));
        recordRequest({
          model: 'web-search', kind: 'search', stream: false, ms: Date.now() - startedAt,
          ok: false, status, code: e?.code || null, error: e?.message || String(e),
        });
        log('web_search failed', status, e?.code || '', shortError(e?.message || e, 200));
        const retryAfter = (rateLimited || status === 429)
          ? Math.max(1, Math.ceil((e?.retryAfterMs || (rateLimited ? 1000 : 5000)) / 1000))
          : 0;
        return json(res, status, {
          error: {
            message: `workbuddy-bridge: ${shortError(e?.message || e, 300)}`,
            type: rateLimited ? 'rate_limit_error' : 'web_search_error',
            code: e?.code || 'WEB_SEARCH_ERROR',
          },
        }, retryAfter ? { 'Retry-After': String(retryAfter) } : {});
      }
    }

    if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
      let raw;
      try {
        raw = await readBody(req);
      } catch (e) {
        if (e.code === 'BODY_TOO_LARGE') {
          // 明确的 413 + JSON：客户端要能一眼分清「请求太大」和「JSON 写错了」，
          // 这两种 400 类失败的处置方式完全不同。这里**不记账**是对的 ——
          // 连 body 都没读全，没有 model / 耗时可言，记一条全是 0 的账只会污染
          // 控制台的失败列表。
          log('rejected oversized body', e.message);
          /*
           * 413 写完后 `resume()` 把剩余字节读掉丢弃（helper 内统一做）。
           *
           * **不要改成 destroy()**：实测这样会让客户端在读到 413 之前就吃 RST
           * （8MB 下丢失率可达 10/10，详见 readBody 的注释）。resume() 之后
           * 没有任何东西被累计进内存，D2 的内存上限目标依然成立，而契约
           * （"明确的 413 JSON"）才真的兑现了。
           */
          return rejectTooLarge(req, res, 'openai', oversizeMessage(e));
        }
        throw e;
      }
      let payload;
      try { payload = JSON.parse(raw); } catch { return json(res, 400, { error: { message: 'invalid JSON body' } }); }
      if (!isJsonObjectBody(payload)) {
        return json(res, 400, { error: { message: 'workbuddy-bridge: request body must be a JSON object', type: 'invalid_request' } });
      }
      const wantStream = payload.stream === true;
      // model 的类型与长度必须**先收敛**：它是客户端可控字段，会进账本、进日志、
      // 还会被原样回显（见 MAX_MODEL_ID_LEN 的说明）。数组/对象/数字/布尔一律拒绝
      // —— 否则类型混淆会让"长度"判断失效（如数组的 length 是元素个数），而且
      // 静默换成默认模型等于"替用户换了个要计费的模型"，比直接报错更糟。
      // `null` 与缺省视同"没给"（沿用原有的回落行为），不当成类型错误。
      if (payload.model != null && typeof payload.model !== 'string') {
        return json(res, 400, { error: { message: 'workbuddy-bridge: "model" must be a string', type: 'invalid_request' } });
      }
      const model = payload.model || 'deepseek-v4.1-flash';
      if (model.length > MAX_MODEL_ID_LEN) {
        const message = `workbuddy-bridge: model id too long (${model.length} chars, max ${MAX_MODEL_ID_LEN})`;
        // 落账与日志都只留**截断版**：账本行必须有界，也绝不把这段垃圾原样回显
        const trimmed = shortError(model, MAX_MODEL_ID_LEN);
        log('rejected oversized model id', trimmed);
        recordRequest({
          model: trimmed, stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message,
        });
        return json(res, 400, { error: { message, type: 'invalid_request' } });
      }

      // 字符集校验：模型 id 会进 `X-Model-ID` 请求头，非可见 ASCII 会让
      // Node 的 http.request 直接抛异常（外层只能回 500）。见 HEADER_SAFE_RE 的说明。
      // **放在 preflightModelError 之前**：这是格式错误，与目录无关，任何时候都该拦。
      if (!HEADER_SAFE_RE.test(model)) {
        const message = 'workbuddy-bridge: model id must be printable ASCII'
          + ' (it is forwarded as the X-Model-ID header)';
        const trimmed = shortError(model, MAX_MODEL_ID_LEN);
        log('rejected non-ascii model id', trimmed);
        // 与其它拒绝路径一致地落账：否则这次拒绝在控制台「最近请求」里不可见
        recordRequest({
          model: trimmed, stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message,
        });
        return json(res, 400, { error: { message, type: 'invalid_request' } });
      }

      // 模型预校验：桥手里就有目录，拼错的 id 不该花一次上游往返（详见
      // preflightModelError 的注释）。放在 maybeAutoCheckin 之前是刻意的 ——
      // 一次注定失败的调用不该顺带触发签到。
      // 工具名是上游确定性拒绝的字段：先把超长/非法名字变成可逆短名，
      // 再校验剩下的结构性问题；响应侧会把名字还原给客户端。
      const bridgedRequest = applyBridgedToolNamesToOpenAIPayload(payload);
      payload = bridgedRequest.payload;
      const openAIBridgedToolNames = bridgedRequest.map;
      // 流式响应里工具名可能被分片下发：用带状态的还原器（按块的精确匹配会漏掉分片）
      const restoreStreamToolNames = createBridgedToolNameRestorer(openAIBridgedToolNames);
      const toolError = toolNameError(payload.tools);
      if (toolError) {
        const message = `workbuddy-bridge: ${toolError}`;
        log('rejected invalid tool name', toolError);
        recordRequest({
          model, stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message,
        });
        return json(res, 400, { error: { message, type: 'invalid_request' } });
      }

      const modelError = preflightModelError(model);
      if (modelError) {
        log('rejected unknown model', model);
        // **必须落账**：否则这次拒绝在控制台「最近请求」里完全不可见，用户
        // 看到的是一个客户端报错、而账本上什么都没有，只能去翻原始日志 ——
        // 这正是 D3 想解决的场景，不记等于白改。
        recordRequest({
          model,
          stream: wantStream,
          ms: 0,
          ok: false,
          status: 404,
          code: 'model_not_found',
          error: modelError,
        });
        return json(res, 404, { error: { message: modelError, type: 'model_not_found' } });
      }

      // 每日自动签到：**先转发、后台补签**。放在这里是因为「有人调模型」
      // 就是「在用」的最强信号；不 await，绝不拖慢这次请求。
      maybeAutoCheckin();
      // diagnostics: log request shape only, never conversation content
      if (process.env.WORKBUDDY_SHAPE === '1') {
        const roles = {};
        let chars = 0;
        for (const m of payload.messages || []) {
          roles[m.role] = (roles[m.role] || 0) + 1;
          chars += JSON.stringify(m.content ?? '').length;
        }
        const sys = (payload.messages || []).find((m) => m.role === 'system' || m.role === 'developer');
        const hdrs = Object.keys(req.headers).sort();
        log('SHAPE ' + JSON.stringify({
          bodyKeys: Object.keys(payload).sort(),
          model, stream: payload.stream,
          roles, chars,
          sysChars: typeof sys?.content === 'string' ? sys.content.length : null,
          toolCount: payload.tools?.length ?? 0,
          toolNames: (payload.tools || []).map((t) => t?.function?.name).slice(0, 40),
          headers: hdrs,
          ua: req.headers['user-agent'],
        }));
      }
      log(`→ ${model} stream=${wantStream} msgs=${payload.messages?.length ?? 0} tools=${payload.tools?.length ?? 0}`);
      const startedAt = Date.now();
      trackInflight(req, res, model, wantStream);

      // the backend is streaming-only: always stream upstream, aggregate for non-streaming clients
      const upstream = applyVisionDegrade(
        normalizePayload({ ...payload, stream: true, stream_options: { include_usage: true } }),
        model,
      );
      /*
       * `max_completion_tokens` 是**新式写法**（OpenAI 现行字段），上游 Go 结构体只认
       * `max_tokens`。原先这里直接 `delete` —— 于是客户端给的**输出上限静默消失**：
       * 它预算了 500 token，实际拿到的是一次**无上限**的回合（模型跑自己的默认值）。
       * 而 `max_tokens` 是原样转发的，两种写法行为完全不同，用户只会觉得"设了没用"。
       *
       * 正确做法是**翻译**而不是丢弃：两个都给时以 `max_tokens` 为准（保留原注释
       * 里"避免语义冲突"的意图），只给新式字段时把它挪过去，然后再删掉旧键。
       */
      if (upstream.max_completion_tokens != null && upstream.max_tokens == null) {
        upstream.max_tokens = upstream.max_completion_tokens;
      }
      delete upstream.max_completion_tokens;
      /*
       * 思考档位按**实测表**校验：目录里声明了 reasoning_efforts，请求侧却从不检查，
       * 于是客户端发来目录外的值（老客户端写死三档、curl 直接写 off/none、
       * 本地表比上游旧）必然吃 400 `invalid_reasoning_effort`。这类 400 被
       * DETERMINISTIC_400_CODES 判成"确定性拒绝、不重试"，用户只能看到
       * "不支持该思考强度"这类无从下手的错误。
       *
       * 只对**表里明确测过**的模型动手：不在表里的模型（新模型）保持原样 ——
       * 没有实测数据时擅自删参数，等于把用户的选择静默吞掉。
       */
      if (upstream.reasoning_effort != null) {
        const measured = REASONING_EFFORTS_BY_MODEL[model];
        if (Array.isArray(measured) && !measured.includes(String(upstream.reasoning_effort))) {
          log(`drop unsupported reasoning_effort=${upstream.reasoning_effort} model=${model} (measured: ${measured.join('/') || 'none'})`);
          delete upstream.reasoning_effort;
        }
      }
      const conv = resolveConversationId(req, upstream);
      const conversationId = conv.id;
      if (conv.source !== 'client') {
        log(`conversation id: source=${conv.source} id=${conversationId.slice(0, 8)}…`);
      }

      const ac = new AbortController();
      req.on('aborted', () => ac.abort());
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });

      // 从这一刻起的任何异常都要落账：否则「登录文件坏了 / 取密钥失败」这类故障
      // 在控制台上完全不可见（只有原始日志里有），用户只能看到一个 500。
      try {
        /*
         * 用余额差值兜底本轮积分（见 withCreditDelta 的长注释）。
         *
         * `resolveAuth()` 在这里只是一次轻量解析（已经缓存过），拿它去采样余额；
         * 采样失败 / 并发时不写 `creditDelta`，`usageOf()` 就不会凭空编一个数。
         */
        const creditAuth = await resolveAuth().catch(() => null);
        const poolCtxChat = await buildPoolCtx(creditAuth, model, conv);
        const dispatchAuthChat = poolCtxChat?.initialAuth || creditAuth;
        const attempt = await withCreditDelta(dispatchAuthChat, model, () => (
          callUpstreamWithChannelFallback(upstream, model, conversationId, ac.signal, poolCtxChat)
        ));
        const up = attempt.res;
        const upstreamStartedAt = attempt.upstreamStartedAt;
        const text = attempt.bodyText ?? (up.ok ? '' : await up.text().catch(() => ''));
        const parsed = attempt.parsed;
        const fallbackInfo = channelAttemptMeta(attempt, up);
        if (attempt.fallback) res.setHeader(CHANNEL_FALLBACK_HEADER, attempt.fallback);
        if (attempt.clue) res.setHeader(CHANNEL_CLUE_HEADER, attempt.clue);
        if (attempt.failover && attempt.failover.attempts > 1) res.setHeader(FAILOVER_HEADER, String(attempt.failover.attempts));
        if (!up.ok) {
          // 日志里绝不能出现上游凭据（见 redactSecrets 的注释）
          log('upstream error', up.status, redactSecrets(text).slice(0, 300));
          const channelRejected = attempt.channelRejected === true;
          const authFailure = upstreamAuthFailure(up, parsed);
          const verdict = liftVerdictForRevokedCredential(classifyUpstreamFailure({
            status: up.status,
            parsed,
            text,
            region: attempt.auth ? upstreamRegion(attempt.auth) : 'intl',
          }), attempt.auth);
          const extCode = upstreamDetailCode(parsed);
          const message = failureMessage(verdict, up.status, { authFailure, channelRejected, attempt });
          recordRequest({
            model,
            stream: wantStream,
            ms: Date.now() - startedAt,
            ok: false,
            status: up.status,
            code: upstreamLedgerCode(parsed),
            error: message,
            overheadMs: Math.max(0, upstreamStartedAt - startedAt),
            ...fallbackInfo,
          });
          /*
           * 错误体必须包成 OpenAI 的 `{ error: { message, type, code } }`。
           * 具体 type/code 由统一分类决定：6004/402/14018 → insufficient_quota，
           * 队列 → model_queue，11115 → context_length_exceeded，11140 →
           * account_restricted / content_policy_error，14003/429 → rate_limit_error。
           * 确定性拒绝额外带 `x-should-retry: false`，避免客户端白重试。
           */
          const code = channelRejected ? 'CHANNEL_REJECTED' : errorCodeForVerdict(verdict, extCode);
          return json(
            res,
            upstreamFailureStatus(verdict, up.status),
            {
              error: {
                message,
                type: openAIErrorType(verdict, { authFailure, channelRejected }),
                ...(code === null || code === undefined ? {} : { code }),
              },
            },
            deterministicErrorHeaders(verdict),
          );
        }

        if (wantStream) {
          res.__overheadMs = Math.max(0, upstreamStartedAt - startedAt);
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            ...SECURITY_HEADERS,
          });
          const reader = up.body.getReader();
          const decoder = new TextDecoder();
          let usageSeen = null;
          /*
           * 首字节时刻：用户感知的"多久开始出字"。
           * 与 `X-WorkBuddy-Overhead-Ms`（桥前置处理）和总耗时一起落账后，
           * 才能区分"上游排队/预填充慢"与"桥自己慢"。
           */
          let firstChunkAt = 0;
          let streamError = null;
          /*
           * 「这一轮到底跑完了没有」—— 与非流式路径（`aggregateStream` 的
           * `completed`）用同一套判据：`finish_reason` / `[DONE]` / 完整工具调用。
           *
           * 旧实现只跟踪 `usage`，于是**干净半关**被当成了成功：上游吐几段内容后
           * 正常收尾（代理超时、chunked 结束、网关省略 `[DONE]`），客户端看到的是
           * 一个干净的 EOF；dsh 适配器据此判 `stop` —— 用户看到半句话就停，
           * 既不报错也不重试。非流式路径早就修过这个坑，流式才是真实流量。
           */
          let sawDone = false;
          let sawFinish = false;
          let sawToolCall = false;

          /*
           * 流式帧归一（`WORKBUDDY_SSE_NORMALIZE=0` 可整段关掉）。
           *
           * 上游是能跑的，但它的帧不是所有客户端都吃得下：
           *   - Cline 在 `choices[0].delta` 缺失时直接 `reading 'type'` 崩（#939）；
           *   - Cherry Studio 会把逐字符的 `reasoning_content` 当成一个个独立
           *     思考块（issue #9），这里把 reasoning 聚合到内容/工具/终止帧前
           *     一次性发出；
           *   - 顺手补齐缺失的 `delta`，不改 content/tool 的顺序与内容。
           *
           * 按 **SSE block**（空行分隔）处理，而不是按行/按字节：块边界是协议
           * 语义，拆行会把一个事件拆散。没有 data 的注释块原样透传。
           */
          const normalizeSse = process.env.WORKBUDDY_SSE_NORMALIZE !== '0';
          /*
           * reasoning 分片阈值（字符）。
           *
           * 聚合**不能无限期**：旧实现把整段思考扣在 `reasoningBuf` 里，直到正文/
           * 工具/终止帧才 flush —— 对 Cherry Studio（issue #9）没问题，但它让
           * **首 token 到达时间 = 整个思考时长**。任何按「首 token 到达」测量
           * TTFT/TPS 的客户端（dsh 的 sessionStats）都会被算坏：
           * 实测一轮思考 15.8s 才出正文时，dsh 记 TTFT=15755ms、解码段只剩 1701ms，
           * 于是 2045 个输出 token 被算成 1202 tok/s（真实端到端约 130）。
           *
           * 攒到 64 字符就先发一帧：Cherry 拿到的是「较大块」而不是「每字符一块」
           * （原问题仍被修复），而首帧最多晚 64 个字符的生成时间（约 0.4s），
           * TTFT 回到真实量级。正文/工具/终止帧前依旧强制 flush，短思考不受影响。
           */
          const REASONING_FLUSH_CHARS = 64;
          let sseBuf = '';
          let reasoningBuf = '';
          let chunkMeta = null;
          const writeOut = async (text) => {
            // 背压：写不动就等排空，别把上游的数据堆进内存（见 waitDrain）。
            if (!res.write(text)) await waitDrain(res);
          };
          const flushReasoning = async () => {
            if (!reasoningBuf) return;
            const obj = {
              id: chunkMeta?.id || 'chatcmpl-bridge',
              object: 'chat.completion.chunk',
              created: chunkMeta?.created || Math.floor(Date.now() / 1000),
              ...(chunkMeta?.model ? { model: chunkMeta.model } : {}),
              choices: [{ index: 0, delta: { reasoning_content: reasoningBuf }, finish_reason: null }],
            };
            reasoningBuf = '';
            await writeOut(`data: ${JSON.stringify(obj)}\n\n`);
          };
          const inspectBlock = (block) => {
            const dataLine = block.split('\n').find((line) => line.startsWith('data:'));
            if (!dataLine) return;
            const raw = dataLine.slice(5).trim();
            if (!raw) return;
            if (raw === '[DONE]') { sawDone = true; return; }
            // 只解析可能带终止/用量信息的块；纯内容帧不值得逐块 JSON.parse。
            if (!raw.includes('"usage"') && !raw.includes('"finish_reason"') && !raw.includes('"tool_calls"')) return;
            try {
              const j = JSON.parse(raw);
              if (j.usage) usageSeen = j.usage; // 最后一帧的 usage 胜出
              const choice = j.choices?.[0];
              if (choice?.finish_reason) sawFinish = true;
              if (Array.isArray(choice?.delta?.tool_calls) && choice.delta.tool_calls.length) sawToolCall = true;
            } catch { /* 半截帧，忽略 */ }
          };
          const normalizeBlock = (block) => {
            const lines = block.split('\n');
            const dataIdx = lines.findIndex((line) => line.startsWith('data:'));
            if (dataIdx < 0) return block;
            const raw = lines[dataIdx].slice(5).trim();
            if (!raw || raw === '[DONE]') return block;
            let j;
            try { j = JSON.parse(raw); } catch { return block; }
            if (!chunkMeta && j && typeof j === 'object') {
              chunkMeta = { id: j.id, created: j.created, model: j.model };
            }
            if (!Array.isArray(j?.choices) || !j.choices.length) return block;

            let hasNonReasoning = false;
            for (const choice of j.choices) {
              if (!choice || typeof choice !== 'object') continue;
              if (!choice.delta || typeof choice.delta !== 'object') {
                // Cline #939：没有 delta 时客户端直接崩；把顶层 content 挪进去。
                choice.delta = {};
                if (typeof choice.content === 'string') {
                  choice.delta.content = choice.content;
                  delete choice.content;
                }
              }
              /*
               * 上游每帧都会带一堆**空占位**（实测 deepseek-v4.1-flash）：
               *   {"content":"","reasoning_content":"We","function_call":null,
               *    "refusal":"","tool_calls":[],"extra_fields":null}
               * Cherry Studio 的 @ai-sdk/openai-compatible 把 `tool_calls != null`
               * 当成“reasoning 段结束”，空数组 `[]` 也满足——于是每个字符都被切成
               * 一个独立思考块（issue #9）。桥在转发前剔掉空占位，既修 Cherry，
               * 也不影响其它客户端（它们本来就忽略空数组）。
               */
              for (const key of Object.keys(choice.delta)) {
                const value = choice.delta[key];
                const emptyToolCalls = key === 'tool_calls' && Array.isArray(value) && value.length === 0;
                const emptyText = (key === 'content' || key === 'reasoning_content' || key === 'refusal')
                  && value === '';
                const nullPlaceholder = (key === 'function_call' || key === 'extra_fields')
                  && (value === null || value === undefined);
                if (emptyToolCalls || emptyText || nullPlaceholder) delete choice.delta[key];
              }
              if (typeof choice.delta.reasoning_content === 'string' && choice.delta.reasoning_content) {
                reasoningBuf += choice.delta.reasoning_content;
                delete choice.delta.reasoning_content;
              }
              if (Object.keys(choice.delta).length || choice.finish_reason) hasNonReasoning = true;
            }
            // 纯 reasoning 帧先扣住，等正文/工具/终止帧来了再合并发出。
            if (!hasNonReasoning) return null;
            lines[dataIdx] = `data: ${JSON.stringify(j)}`;
            return lines.join('\n');
          };
          const handleBlock = async (block) => {
            block = restoreStreamToolNames(block);
            inspectBlock(block);
            if (!normalizeSse) {
              await writeOut(`${block}\n\n`);
              return;
            }
            const next = normalizeBlock(block);
            // 纯 reasoning 帧（next === null）被扣住：攒够阈值就先发一帧，
            // 不能等正文 —— 否则首 token 时间等于整段思考时长。
            if (reasoningBuf.length >= REASONING_FLUSH_CHARS) await flushReasoning();
            if (next === null) return;
            if (reasoningBuf) await flushReasoning();
            await writeOut(`${next}\n\n`);
          };

          try {
            for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!firstChunkAt) firstChunkAt = Date.now();
              sseBuf += decoder.decode(value, { stream: true });
              const blocks = sseBuf.split('\n\n');
              sseBuf = blocks.pop() ?? '';
              for (const block of blocks) await handleBlock(block);
              /*
               * 上游不按空行收尾时的保护 —— **不能截断后继续**。
               *
               * 原先写的是 `sseBuf = sseBuf.slice(-4096)`：保留的是**块尾** 4096 字节，
               * 丢掉的正是 `data: {...}` 前缀。这个残片随后被 `handleBlock` 当成
               * 一个完整 SSE block 原样转发（`normalizeBlock` 里 JSON.parse 失败会
               * 直接 `return block`），客户端收到一段不以 `data:` 开头的裸文本，
               * 解析器整段丢弃；真正的正文一个字都没到。而后面还有正常的
               * finish_reason 帧与 `[DONE]`，`sawFinish`/`sawDone` 都为真 →
               * 账本记 **ok:true**，客户端也不知道自己被截了。
               * （实测：上游正文 400000 字符 → 客户端收到 0 字符、账本 ok:true。）
               *
               * 正确做法是把它当**协议错误**：抛出去走下面已有的
               * `streamError` 分支 —— 客户端会收到 error 帧、账本记 ok:false。
               */
              if (sseBuf.length > SSE_BLOCK_LIMIT_CHARS) {
                throw new Error(`upstream SSE block exceeded ${SSE_BLOCK_LIMIT_CHARS} chars without a blank-line terminator`);
              }
            }
            // 最后一个块可能没有结尾空行
            if (sseBuf.trim()) await handleBlock(sseBuf);
            if (reasoningBuf) await flushReasoning();
          } catch (e) {
            streamError = e;
            log('stream interrupted', e.message);
          }
          const aborted = ac.signal.aborted;
          if (!streamError && !aborted && !(sawDone || sawFinish || sawToolCall)) {
            streamError = new Error('upstream stream ended before completion (no finish_reason / [DONE])');
            log('stream ended without a completion signal, reporting as failure');
          }
          // 上游在流中途断了（连接被掐 / 网络故障）**不是成功**：客户端的回答
          // 已被截断，账本要如实记一笔失败，否则「回答为什么少了一半」在控制台上
          // 完全不可见 —— 与非流式路径的处理保持一致（那里同样记 ok:false）。
          //
          // 客户端自己断开（用户点了停止 / 关了页面）不是失败的另一种：请求已经
          // 服务过了，照旧记成功。用 ac.signal.aborted 区分这两者。
          if (streamError && !aborted) {
            recordRequest({
              model,
              stream: true,
              ms: Date.now() - startedAt,
              ok: false,
              status: 0,
              code: null,
              error: streamError.message,
              overheadMs: Math.max(0, upstreamStartedAt - startedAt),
              ...(firstChunkAt ? { ttfbMs: firstChunkAt - startedAt } : {}),
              ...fallbackInfo,
            });
            /*
             * ⚠️ **截断必须让客户端知道**，不能只记一笔账就 `res.end()`。
             *
             * 原先这条路径**一个字节都不写**就结束响应：客户端在 200 事件流上看到
             * 一个干净的 EOF。dsh 的适配器据此判定"上游说完了"（
             * `mapFinishReason(undefined, sawToolCall, sawContent)` 在**有内容**时
             * 返回 `{kind:'stop'}`），于是 agent 被告知"这一轮正常完成" ——
             * 用户看到的就是**说话说一半突然停下**，既不报错也不重试。
             *
             * 另两条路径早就修过同一个坑（Anthropic 发 `event: error`、Responses 发
             * `response.failed`，注释里都写着"绝不能伪装成干净回合"），只有 chat
             * 这条漏了。日志取证：`stream interrupted` 在这条路径上有 21 条，
             * 另两条各 0 条 —— 说明真实流量就在走这里。
             *
             * OpenAI 的流式协议里表达"出错"就是发一个 `error` 对象再 `[DONE]`；
             * 客户端（含本项目自己的适配器）认它并按错误处理。
             */
            if (!res.writableEnded) {
              try {
                res.write(`data: ${JSON.stringify({
                  error: {
                    // 已经自带 "upstream stream …" 前缀的消息（干净半关那条）原样用，
                    // 免得写成 "interrupted …: upstream stream ended …" 这种叠词
                    message: /^upstream stream/i.test(streamError.message)
                      ? `workbuddy-bridge: ${streamError.message}`
                      : `workbuddy-bridge: upstream stream interrupted before completion: ${streamError.message}`,
                    type: 'upstream_error',
                  },
                })}\n\n`);
                res.write('data: [DONE]\n\n');
              } catch { /* 客户端已经走了：写不进去也没关系 */ }
            }
          } else {
            recordRequest({
              model,
              stream: true,
              ok: true,
              ms: Date.now() - startedAt,
              overheadMs: Math.max(0, upstreamStartedAt - startedAt),
              ...(firstChunkAt ? { ttfbMs: firstChunkAt - startedAt } : {}),
              ...usageOf(usageSeen),
              ...fallbackInfo,
            });
          }
          return res.end();
        }

        const aggregated = await aggregateStream(up);
        res.__overheadMs = Math.max(0, upstreamStartedAt - startedAt);
        /*
         * 上游回 200 但一个 SSE 块都没解析出来 → 这不是「空回答」，是失败。
         * 典型场景：网关把错误包成 200 的 HTML。原先这里无条件记 ok:true 并回 200，
         * 用户看到空白回答、控制台把它算作成功 —— 静默错数据。
         */
        /*
         * 上游在吐了内容之后**干净地半关**（没有 finish_reason / usage / [DONE]）
         * 同样是失败，不能报成"完整回答"。
         *
         * 与上面 `parsed === 0`（根本不是 SSE）是**两条不同的**判据：
         * `parsed > 0` 只说明解析出了 SSE 块。实测：只喂一帧 content 然后干净 EOF →
         * `parsed=1, finish_reason="stop"`，客户端拿到半句却以为说完了、不重试，
         * 账本还记成 ok:true 的 0/0 tokens 健康记录。
         */
        if (!aggregated.parsed || aggregated.completed === false) {
          const reason = !aggregated.parsed
            ? 'upstream returned 200 but no parseable SSE data'
            : 'upstream stream ended before completion (no finish_reason / usage / [DONE])';
          recordRequest({
            model,
            stream: false,
            ms: Date.now() - startedAt,
            ok: false,
            status: up.status,
            code: null,
            error: reason,
            overheadMs: Math.max(0, upstreamStartedAt - startedAt),
            ...fallbackInfo,
          });
          return json(res, 502, {
            error: {
              message: `workbuddy-bridge: ${reason}`,
              type: 'upstream_error',
            },
          });
        }
        recordRequest({
          model,
          stream: false,
          ok: true,
          ms: Date.now() - startedAt,
          overheadMs: Math.max(0, upstreamStartedAt - startedAt),
          ...usageOf(aggregated.usage),
          ...fallbackInfo,
        });
        return json(res, 200, restoreBridgedToolNamesInResponse(aggregated, openAIBridgedToolNames));
      } catch (e) {
        if (handleUpstreamTimeout(res, 'openai', e)) {
          recordRequest({
            model, stream: wantStream, ms: Date.now() - startedAt, ok: false,
            status: 504, code: null, error: e.message,
          });
          return;
        }
        if (e?.code === 'RATE_LIMITED') {
          const retryAfter = Math.max(1, Math.ceil((e.retryAfterMs || 1000) / 1000));
          recordRequest({ model, stream: wantStream, ms: Date.now() - startedAt, ok: false, status: 429, code: null, error: `rate_limited (retry in ${retryAfter}s)` });
          return json(res, 429, { error: { type: 'rate_limit_error', message: e.message } }, { 'Retry-After': String(retryAfter) });
        }
        if (e?.code === 'RATE_LIMIT_ABORTED') {
          // 客户端在队列里等待时断开：没打到上游、也没发出任何响应，不记账
          return;
        }
        recordRequest({
          model,
          stream: wantStream,
          ms: Date.now() - startedAt,
          ok: false,
          status: 0,
          code: null,
          error: e.message,
        });
        throw e; // 交给外层统一回 500
      }
    }

    // ── Anthropic count_tokens（Claude Code 用它显示上下文占用）───────────
    // 纯本地**估算**（上游没有 tokenizer 端点，口径见 estimateTokens 注释）；
    // 不打上游、不记账 —— 这个端点随输入变化频繁调用，转上游纯属烧额度。
    if (url.pathname === '/v1/messages/count_tokens' && req.method === 'POST') {
      let raw;
      try {
        raw = await readBody(req);
      } catch (e) {
        if (e.code === 'BODY_TOO_LARGE') {
          return rejectTooLarge(req, res, 'anthropic', oversizeMessage(e));
        }
        throw e;
      }
      let body;
      try { body = JSON.parse(raw); }
      catch { return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid JSON body' } }); }
      if (!isJsonObjectBody(body)) {
        return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'workbuddy-bridge: request body must be a JSON object' } });
      }
      /*
       * 与 `/v1/messages` 同一套模型判据：先剥客户端后缀、认别名，再做目录预校验。
       * 目录已知时未知模型回 404 —— 否则「验证接入」拿 count_tokens 打一次会
       * 得到 200，把"配置里的模型根本不存在"报成"路由与令牌可用"（假阳性）。
       * 目录未知（冷启动 / 上游不可达）时预校验自动放行，不阻断上下文显示。
       */
      if (body?.model !== undefined && body.model !== null && typeof body.model !== 'string') {
        return json(res, 400, {
          type: 'error',
          error: { type: 'invalid_request_error', message: 'workbuddy-bridge: model must be a string' },
        });
      }
      const requested = typeof body?.model === 'string' ? body.model.trim() : '';
      if (requested) {
        const model = resolveAnthropicModel(requested);
        const bad = preflightModelError(model);
        if (bad) {
          return json(res, 404, { type: 'error', error: { type: 'not_found_error', message: bad } });
        }
      }
      return json(res, 200, { input_tokens: estimateRequestTokens(body) });
    }

    // ── Anthropic Messages API（Claude Code 等）────────────────────────────
    if (url.pathname === '/v1/messages' && req.method === 'POST') {
      let raw;
      try {
        raw = await readBody(req);
      } catch (e) {
        if (e.code === 'BODY_TOO_LARGE') {
          // 同 /v1/web_search：先把剩余字节读掉，保证 413 后连接仍可复用。
          return rejectTooLarge(req, res, 'anthropic', oversizeMessage(e));
        }
        throw e;
      }
      let body;
      try { body = JSON.parse(raw); }
      catch { return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'invalid JSON body' } }); }
      if (!isJsonObjectBody(body)) {
        return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'workbuddy-bridge: request body must be a JSON object' } });
      }

      /*
       * DeepSeek 的网页搜索 provider 会向 Messages API 发 `web_search_20250305`
       * 服务端工具。这里不转发给 chat 上游（那边没有这个能力），而是直接调用
       * WorkBuddy 的原生搜索端点，并回 Anthropic 的 web_search_tool_result。
       * dsh 的 provider 只解析这些结构化块，因此不需要伪造模型答案。
       */
      const nativeSearch = nativeSearchTool(body);
      if (nativeSearch) {
        /*
         * 这条兼容分支只服务 dsh provider 的非流式搜索调用。流式请求不能返回
         * JSON（客户端会把它当 SSE 解析），也不能伪造模型答案；明确 400 比
         * “结构不对的 200”安全。
         */
        if (body.stream === true) {
          return json(res, 400, {
            type: 'error',
            error: {
              type: 'invalid_request_error',
              message: 'workbuddy-bridge: native web search is non-streaming; send stream:false',
            },
          });
        }
        const query = extractNativeSearchQuery(body);
        if (query.length < 2 || query.length > 4000) {
          return json(res, 400, {
            type: 'error',
            error: { type: 'invalid_request_error', message: 'web search query must be 2-4000 characters' },
          });
        }
        // `max_uses` 是服务端工具可执行次数，不是结果条数；结果上限独立配置。
        const maxResults = SEARCH_DEFAULT_MAX_RESULTS;
        const startedAt = Date.now();
        const ac = new AbortController();
        req.on('aborted', () => ac.abort());
        res.on('close', () => { if (!res.writableEnded) ac.abort(); });
        try {
          await acquireRateSlot(ac.signal, requestScope.getStore()?.client || 'local');
          const search = await workbuddySearch(
            { query, maxResults },
            { conversationId: req.headers['x-conversation-id'] || trace(), signal: ac.signal },
          );
          recordRequest({
            model: 'web-search', kind: 'search', stream: false, ms: Date.now() - startedAt,
            ok: true, status: 200, code: null,
          });
          log(`web_search (anthropic) results=${search.results.length} provider=${search.provider || '-'} ms=${Date.now() - startedAt}`);
          return json(res, 200, anthropicSearchMessage(body.model || 'workbuddy-web-search', search, query));
        } catch (e) {
          if (e?.code === 'RATE_LIMIT_ABORTED' || e?.code === 'WEB_SEARCH_ABORTED' || ac.signal.aborted) return;
          const rateLimited = e?.code === 'RATE_LIMITED' || e?.code === 'WEB_SEARCH_RATE_LIMITED';
          const status = rateLimited ? 429 : (Number(e?.status) || (e?.code === 'WEB_SEARCH_TIMEOUT' ? 504 : 502));
          recordRequest({
            model: 'web-search', kind: 'search', stream: false, ms: Date.now() - startedAt,
            ok: false, status, code: e?.code || null, error: e?.message || String(e),
          });
          log('web_search (anthropic) failed', status, e?.code || '', shortError(e?.message || e, 200));
          const retryAfter = rateLimited
            ? Math.max(1, Math.ceil((e?.retryAfterMs || 1000) / 1000))
            : (status === 429 ? Math.max(1, Math.ceil((e?.retryAfterMs || 5000) / 1000)) : 0);
          return json(res, status, {
            type: 'error',
            error: {
              type: rateLimited ? 'rate_limit_error' : 'api_error',
              message: `workbuddy-bridge: ${shortError(e?.message || e, 300)}`,
              ...(e?.code ? { code: e.code } : {}),
            },
          }, retryAfter ? { 'Retry-After': String(retryAfter) } : {});
        }
      }

      // Anthropic 的 `stream` 缺省是 false（与 OpenAI 相反）
      const wantStream = body.stream === true;
      /*
       * 非字符串 model（数组 / 数字 / 对象）直接 400 —— 与 OpenAI 路径一致。
       * 原先 `typeof body.model === 'string' ? ... : ''` 会把它当成"没给"，
       * 静默使用默认模型：用户传错了参数，却在跑另一个模型。native search 分支
       * 在更上面（它不走模型），所以放在这里不会影响那条路径。
       */
      if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
        const message = 'workbuddy-bridge: model must be a string';
        recordRequest({ model: '', stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message });
        return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message } });
      }
      /*
       * 模型名解析（与 Responses 共用 `resolveRequestedModel`）：剥后缀 → 目录精确命中
       * → 客户端别名 → 未知 id 明确报错。**不再静默换成别的模型**（issue #18）。
       */
      /*
       * 模型 id 会进出站的 `X-Model-ID` 头：**长度**与**字符集**先校验
       * （与 `/v1/chat/completions` 同一套护栏）—— 否则超长或带非可见 ASCII 的 id
       * 会让 Node 的 http.request 直接抛异常，客户端只会收到 500。
       */
      const requestedName = typeof body.model === 'string' ? body.model : '';
      if (requestedName.length > MAX_MODEL_ID_LEN) {
        const message = `workbuddy-bridge: model id too long (${requestedName.length} chars, max ${MAX_MODEL_ID_LEN})`;
        const trimmed = shortError(requestedName, MAX_MODEL_ID_LEN);
        log('rejected oversized model id (anthropic)', trimmed);
        recordRequest({
          model: trimmed, stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message,
        });
        return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message } });
      }
      if (requestedName && !HEADER_SAFE_RE.test(requestedName)) {
        const message = 'workbuddy-bridge: model id contains characters that are not allowed in a header';
        const trimmed = shortError(requestedName, MAX_MODEL_ID_LEN);
        log('rejected unsafe model id (anthropic)', trimmed);
        recordRequest({
          model: trimmed, stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message,
        });
        return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message } });
      }
      const model = resolveAnthropicModel(body.model);
      const bridgedTools = applyBridgedToolNames(anthropicToolsToOpenAIMessages(body.tools));
      const tools = bridgedTools.tools;
      const bridgedToolNames = bridgedTools.map;
      const messages = anthropicToOpenAIMessages(body, bridgedToolNames);
      const toolChoice = anthropicToolChoiceToOpenAI(body.tool_choice, bridgedToolNames);

      const oai = { model, messages, stream: true, stream_options: { include_usage: true } };
      if (tools) oai.tools = tools;
      if (toolChoice) oai.tool_choice = toolChoice;
      if (typeof body.max_tokens === 'number') oai.max_tokens = body.max_tokens;
      if (typeof body.temperature === 'number') oai.temperature = body.temperature;
      if (typeof body.top_p === 'number') oai.top_p = body.top_p;
      if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) oai.stop = body.stop_sequences;
      /*
       * Claude Code 的扩展思考开关（`thinking`）→ 上游 `reasoning_effort`：
       * 上游只认 effort，透传 thinking 会直接 400。原先整个 thinking 被丢掉，
       * 用户开了"思考"却看不到任何思考、模型也不思考（issue #18 的连带缺口）。
       */
      if (body.thinking && typeof body.thinking === 'object' && body.thinking.type === 'enabled') {
        const effort = effortForThinkingBudget(model, Number(body.thinking.budget_tokens) || 0);
        if (effort) oai.reasoning_effort = effort;
      }
      /*
       * 输出上限按模型能力收敛：Claude Code 按自己的假设窗口算 max_tokens，
       * 可能超过该模型的上限，上游会直接 400。收敛并留痕（与 OpenAI 路径
       * `max_completion_tokens` 的处理同纪律）。
       */
      const outCap = maxOutputForModel(model);
      if (outCap > 0 && Number(oai.max_tokens) > outCap) {
        log('clamped max_tokens to model limit (anthropic)', `${oai.max_tokens} -> ${outCap}`);
        oai.max_tokens = outCap;
      } else if (!outCap && Number(oai.max_tokens) > 0) {
        // 目录里没有这个模型的上限：不能收敛，但要让排查的人知道"为什么没收敛"。
        log('max_tokens not clamped: model output limit unknown (anthropic)', `${model} ${oai.max_tokens}`);
      }

      const toolError = toolNameError(tools);
      if (toolError) {
        const message = `workbuddy-bridge: ${toolError}`;
        log('rejected invalid tool name (anthropic)', toolError);
        recordRequest({
          model, stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message,
        });
        return json(res, 400, {
          type: 'error',
          error: { type: 'invalid_request_error', message },
        });
      }

      const modelError = preflightModelError(model);
      if (modelError) {
        log('rejected unknown model (anthropic)', model);
        recordRequest({
          model, stream: wantStream, ms: 0, ok: false, status: 404, code: 'model_not_found', error: modelError,
        });
        return json(res, 404, {
          type: 'error',
          error: { type: 'not_found_error', message: modelError },
        });
      }

      maybeAutoCheckin();
      log(`→ [anthropic] ${body.model || '(no model)'} => ${model} stream=${wantStream} msgs=${messages.length} tools=${tools?.length ?? 0}`);

      const startedAt = Date.now();
      trackInflight(req, res, model, wantStream);
      const ac = new AbortController();
      req.on('aborted', () => ac.abort());
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });

      try {
        const upstreamPayload = applyVisionDegrade(normalizePayload(oai), model);
        const conv = resolveConversationId(req, upstreamPayload);
        if (conv.source !== 'client') {
          log(`conversation id: source=${conv.source} id=${conv.id.slice(0, 8)}…`);
        }
        const creditAuthMessages = await resolveAuth().catch(() => null);
        const poolCtxMessages = await buildPoolCtx(creditAuthMessages, model, conv);
        const dispatchAuthMessages = poolCtxMessages?.initialAuth || creditAuthMessages;
        const attempt = await withCreditDelta(dispatchAuthMessages, model, () => (
          callUpstreamWithChannelFallback(
            upstreamPayload,
            model,
            conv.id,
            ac.signal,
            poolCtxMessages,
          )
        ));
        const up = attempt.res;
        const upstreamStartedAt = attempt.upstreamStartedAt;
        const text = attempt.bodyText ?? (up.ok ? '' : await up.text().catch(() => ''));
        const parsed = attempt.parsed;
        const fallbackInfo = channelAttemptMeta(attempt, up);
        if (attempt.fallback) res.setHeader(CHANNEL_FALLBACK_HEADER, attempt.fallback);
        if (attempt.clue) res.setHeader(CHANNEL_CLUE_HEADER, attempt.clue);
        if (attempt.failover && attempt.failover.attempts > 1) res.setHeader(FAILOVER_HEADER, String(attempt.failover.attempts));
        if (!up.ok) {
          const authFailure = upstreamAuthFailure(up, parsed);
          const channelRejected = attempt.channelRejected === true;
          const verdict = liftVerdictForRevokedCredential(classifyUpstreamFailure({
            status: up.status,
            parsed,
            text,
            region: attempt.auth ? upstreamRegion(attempt.auth) : 'intl',
          }), attempt.auth);
          const extCode = upstreamDetailCode(parsed);
          const message = failureMessage(verdict, up.status, { authFailure, channelRejected, attempt });
          log('upstream error (anthropic)', up.status, redactSecrets(text).slice(0, 300));
          recordRequest({
            model,
            stream: wantStream,
            ms: Date.now() - startedAt,
            ok: false,
            status: up.status,
            code: upstreamLedgerCode(parsed),
            error: message,
            ...fallbackInfo,
          });
          // 错误体也必须是 Anthropic 的形状，否则客户端只会显示「未知错误」。
          const code = channelRejected ? 'CHANNEL_REJECTED' : errorCodeForVerdict(verdict, extCode);
          return json(
            res,
            upstreamFailureStatus(verdict, up.status),
            {
              type: 'error',
              error: {
                type: anthropicErrorType(verdict, { authFailure, channelRejected }),
                message,
                ...(code === null || code === undefined ? {} : { code }),
              },
            },
            deterministicErrorHeaders(verdict),
          );
        }

        if (wantStream) {
          res.__overheadMs = Math.max(0, upstreamStartedAt - startedAt);
          const r = await relayAnthropicStream(up, res, model, estimateRequestTokens(body), bridgedToolNames);
          if (r.streamError && !ac.signal.aborted) {
            recordRequest({ model, stream: true, ms: Date.now() - startedAt, ok: false, status: 0, code: null, error: r.streamError.message, ...fallbackInfo });
          } else {
            recordRequest({ model, stream: true, ok: true, ms: Date.now() - startedAt, ...usageOf(r.usage), ...fallbackInfo });
          }
          return;
        }

        const aggregated = await aggregateStream(up);
        res.__overheadMs = Math.max(0, upstreamStartedAt - startedAt);
        // 同 OpenAI 路径：上游 200 但解析不出任何 SSE 块 = 失败，不是「空回答」；
        // 解析出了块但流在半路干净地断了（`completed === false`）同样是失败。
        if (!aggregated.parsed || aggregated.completed === false) {
          const reason = !aggregated.parsed
            ? 'upstream returned 200 but no parseable SSE data'
            : 'upstream stream ended before completion (no finish_reason / usage / [DONE])';
          recordRequest({
            model,
            stream: false,
            ms: Date.now() - startedAt,
            ok: false,
            status: up.status,
            code: null,
            error: reason,
            ...fallbackInfo,
          });
          return json(res, 502, {
            type: 'error',
            error: { type: 'api_error', message: `workbuddy-bridge: ${reason}` },
          });
        }
        recordRequest({
          model,
          stream: false,
          ok: true,
          ms: Date.now() - startedAt,
          overheadMs: Math.max(0, upstreamStartedAt - startedAt),
          ...usageOf(aggregated.usage),
          ...fallbackInfo,
        });
        return json(res, 200, openAIToAnthropicMessage(aggregated, model, estimateRequestTokens(body), bridgedToolNames));
      } catch (e) {
        if (handleUpstreamTimeout(res, 'anthropic', e)) {
          recordRequest({
            model, stream: wantStream, ms: Date.now() - startedAt, ok: false,
            status: 504, code: null, error: e.message,
          });
          return;
        }
        if (e?.code === 'RATE_LIMITED') {
          const retryAfter = Math.max(1, Math.ceil((e.retryAfterMs || 1000) / 1000));
          recordRequest({ model, stream: wantStream, ms: Date.now() - startedAt, ok: false, status: 429, code: null, error: `rate_limited (retry in ${retryAfter}s)` });
          return json(res, 429, { type: 'error', error: { type: 'rate_limit_error', message: e.message } }, { 'Retry-After': String(retryAfter) });
        }
        if (e?.code === 'RATE_LIMIT_ABORTED') {
          return; // 客户端等待时断开：无上游副作用，不记账
        }
        recordRequest({ model, stream: wantStream, ms: Date.now() - startedAt, ok: false, status: 0, code: null, error: e.message });
        throw e;
      }
    }

    // ── OpenAI Responses API（Codex 等）────────────────────────────────────
    // 形状与 /v1/messages 那条保持一致：同样的读体、同样的限流/记账/中断处理，
    // 只换翻译层。Codex 只认这条协议（`wire_api="chat"` 已被上游移除）。
    if (url.pathname === '/v1/responses' && req.method === 'POST') {
      let raw;
      try {
        raw = await readBody(req);
      } catch (e) {
        if (e.code === 'BODY_TOO_LARGE') {
          return rejectTooLarge(req, res, 'openai', oversizeMessage(e));
        }
        throw e;
      }
      let body;
      try { body = JSON.parse(raw); }
      catch { return json(res, 400, { error: { type: 'invalid_request', message: 'invalid JSON body' } }); }
      if (!isJsonObjectBody(body)) {
        return json(res, 400, { error: { type: 'invalid_request', message: 'workbuddy-bridge: request body must be a JSON object' } });
      }
      /* 根路径 POST 归一到 Responses 后，兼容客户端发 chat 风格 messages 字段 */
      if (body.input === undefined && Array.isArray(body.messages)) body.input = body.messages;

      /*
       * 桥是无状态的：没有实现 Responses 的服务端 store。客户端带
       * `previous_response_id` 时，如果静默当新会话处理，会把上一轮上下文吞掉，
       * 用户只会看到“模型失忆”。明确拒绝，让客户端改发完整 input 历史。
       */
      if (typeof body.previous_response_id === 'string' && body.previous_response_id.trim()) {
        const message = 'workbuddy-bridge: previous_response_id is not supported '
          + '(the bridge is stateless); send the full input history and omit store/previous_response_id';
        recordRequest({
          // 账本里的 model 必须有界：客户端可控字段，其它分支都截断到 MAX_MODEL_ID_LEN
          model: shortError(String(body.model || ''), MAX_MODEL_ID_LEN), stream: false, ms: 0, ok: false, status: 400,
          code: 'previous_response_not_found', error: message,
        });
        return json(res, 400, {
          error: { type: 'invalid_request_error', code: 'previous_response_not_found', message },
        });
      }

      const wantStream = body.stream === true;
      /* 同 Anthropic 侧：非字符串 model 明确 400，不能静默回默认模型。 */
      if (body.model !== undefined && body.model !== null && typeof body.model !== 'string') {
        const message = 'workbuddy-bridge: model must be a string';
        recordRequest({ model: '', stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message });
        return json(res, 400, {
          error: { type: 'invalid_request_error', code: 'invalid_request', message },
        });
      }
      /* 同 Anthropic 侧：模型 id 进请求头前先过长度与字符集（否则会 500）。 */
      const requestedName = typeof body.model === 'string' ? body.model : '';
      if (requestedName.length > MAX_MODEL_ID_LEN) {
        const message = `workbuddy-bridge: model id too long (${requestedName.length} chars, max ${MAX_MODEL_ID_LEN})`;
        const trimmed = shortError(requestedName, MAX_MODEL_ID_LEN);
        log('rejected oversized model id (responses)', trimmed);
        recordRequest({
          model: trimmed, stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message,
        });
        return json(res, 400, {
          error: { type: 'invalid_request_error', code: 'invalid_request', message },
        });
      }
      if (requestedName && !HEADER_SAFE_RE.test(requestedName)) {
        const message = 'workbuddy-bridge: model id contains characters that are not allowed in a header';
        const trimmed = shortError(requestedName, MAX_MODEL_ID_LEN);
        log('rejected unsafe model id (responses)', trimmed);
        recordRequest({
          model: trimmed, stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message,
        });
        return json(res, 400, {
          error: { type: 'invalid_request_error', code: 'invalid_request', message },
        });
      }
      const model = resolveResponsesModel(body.model);
      let messages = responsesToOpenAIMessages(body);
      /*
       * 工具可能出现在三个地方：
       *   1. 顶层 `tools`（经典 function tools）；
       *   2. `input[].additional_tools`（新版 Codex 的 code mode）；
       *   3. `input[].tool_search_output`（**延迟下发**：Codex 把 MCP 工具藏起来，
       *      模型得先用 `tool_search` 检索，命中结果在下一轮才以 namespace 分组出现）。
       * 三处都收 —— 只看前两处的话，Codex 自带的 MCP 工具（含 computer-use 的唯一
       * 入口 `mcp__node_repl.js`）走桥时一个都到不了上游，而且全程不报错。
       */
      const routes = buildToolRoutes(body);
      const tools = withDeferredTools(
        responsesToolsToOpenAI(body.tools) || responsesToolsFromAdditional(body),
        routes.deferred,
      );
      // LiteLLM 把 Anthropic /v1/messages 翻成 Responses /v1/responses 时会把
      // MCP 长工具名放在这里；与另外两条协议路径一样，缩短后转发、响应再还原。
      const bridgedTools = applyBridgedToolNames(tools);
      const responsesToolNames = bridgedTools.map;
      const upstreamTools = bridgedTools.tools;
      messages = messages.map((message) => {
        if (!Array.isArray(message?.tool_calls)) return message;
        return {
          ...message,
          tool_calls: message.tool_calls.map((call) => {
            const name = call?.function?.name;
            if (typeof name !== 'string' || !name) return call;
            const alias = aliasBridgedToolName(name, responsesToolNames);
            return alias === name ? call : { ...call, function: { ...call.function, name: alias } };
          }),
        };
      });
      const toolChoice = responsesToolChoiceToOpenAI(body.tool_choice, responsesToolNames);
      const modelError = preflightModelError(model);
      if (modelError) {
        log('rejected unknown model (responses)', model);
        recordRequest({
          model, stream: wantStream, ms: 0, ok: false, status: 404, code: 'model_not_found', error: modelError,
        });
        return json(res, 404, {
          error: { type: 'invalid_request_error', code: 'model_not_found', message: modelError },
        });
      }
      /*
       * 请求里声明为 custom（freeform）的工具名 —— 回包侧要按 `custom_tool_call`
       * 回（Codex 的 apply_patch 就是这一类）。丢了这份名单，工具调用就会被当成
       * 普通 function_call 发回去，客户端判 `incompatible payload`。
       * `routes.namespace` 同理：分组工具的调用必须带回 `namespace` 字段，否则
       * Codex 的工具路由器认不出它属于哪个 MCP server。
       */
      const customTools = routes.custom;

      const oai = { model, messages, stream: true, stream_options: { include_usage: true } };
      if (upstreamTools) oai.tools = upstreamTools;
      if (toolChoice) oai.tool_choice = toolChoice;
      // Responses 的 `max_output_tokens` 对应 chat 的 `max_tokens`
      if (typeof body.max_output_tokens === 'number') oai.max_tokens = body.max_output_tokens;
      if (typeof body.temperature === 'number') oai.temperature = body.temperature;
      if (typeof body.top_p === 'number') oai.top_p = body.top_p;

      const toolError = toolNameError(upstreamTools);
      if (toolError) {
        const message = `workbuddy-bridge: ${toolError}`;
        log('rejected invalid tool name (responses)', toolError);
        recordRequest({
          model, stream: wantStream, ms: 0, ok: false, status: 400, code: null, error: message,
        });
        return json(res, 400, {
          error: { type: 'invalid_request', message },
        });
      }

      maybeAutoCheckin();
      /*
       * 工具**名字**也打出来：只记个数的话，「工具被静默丢掉」这类问题在日志里
       * 完全不可见 —— 2026-10-13 的 `tool_search` 被丢就是这样：`tools=10` 看着
       * 正常，实际少了 MCP 工具的唯一入口。名字属元数据，不含任何对话内容。
       */
      log(`→ [responses] ${body.model || '(no model)'} => ${model} stream=${wantStream} msgs=${messages.length} tools=${tools?.length ?? 0}`
        + (customTools.size ? ` freeform=${[...customTools].join(',')}` : '')
        + (routes.deferred.size ? ` deferred=${[...routes.deferred.keys()].join(',')}` : '')
        + (routes.toolSearch ? ' tool_search=1' : '')
        /*
         * **被丢掉的工具**也要打出来（见 buildToolRoutes 的 `dropped` 说明）。
         * 不打的话，"模型有个工具用不了"在日志里完全不可见 ——
         * `apply_patch` 与 `tool_search` 两次翻车都是这么被藏起来的。
         */
        + (routes.dropped.size ? ` dropped=${[...routes.dropped].join(',')}` : '')
        + ` names=[${(tools || []).map((t) => t.function?.name).filter(Boolean).join(',')}]`);

      const startedAt = Date.now();
      trackInflight(req, res, model, wantStream);
      const ac = new AbortController();
      req.on('aborted', () => ac.abort());
      res.on('close', () => { if (!res.writableEnded) ac.abort(); });

      try {
        const upstreamPayload = applyVisionDegrade(normalizePayload(oai), model);
        const conv = resolveConversationId(req, upstreamPayload);
        if (conv.source !== 'client') {
          log(`conversation id: source=${conv.source} id=${conv.id.slice(0, 8)}…`);
        }
        const creditAuthA = await resolveAuth().catch(() => null);
        const poolCtxResponses = await buildPoolCtx(creditAuthA, model, conv);
        const dispatchAuthResponses = poolCtxResponses?.initialAuth || creditAuthA;
        const attempt = await withCreditDelta(dispatchAuthResponses, model, () => (
          callUpstreamWithChannelFallback(
            upstreamPayload,
            model,
            conv.id,
            ac.signal,
            poolCtxResponses,
          )
        ));
        const up = attempt.res;
        const upstreamStartedAt = attempt.upstreamStartedAt;
        const text = attempt.bodyText ?? (up.ok ? '' : await up.text().catch(() => ''));
        const parsed = attempt.parsed;
        const fallbackInfo = channelAttemptMeta(attempt, up);
        if (attempt.fallback) res.setHeader(CHANNEL_FALLBACK_HEADER, attempt.fallback);
        if (attempt.clue) res.setHeader(CHANNEL_CLUE_HEADER, attempt.clue);
        if (attempt.failover && attempt.failover.attempts > 1) res.setHeader(FAILOVER_HEADER, String(attempt.failover.attempts));
        if (!up.ok) {
          log('upstream error (responses)', up.status, redactSecrets(text).slice(0, 300));
          const authFailure = upstreamAuthFailure(up, parsed);
          const channelRejected = attempt.channelRejected === true;
          const verdict = liftVerdictForRevokedCredential(classifyUpstreamFailure({
            status: up.status,
            parsed,
            text,
            region: attempt.auth ? upstreamRegion(attempt.auth) : 'intl',
          }), attempt.auth);
          const message = failureMessage(verdict, up.status, { authFailure, channelRejected, attempt });
          const errorCode = authFailure
            ? 'upstream_auth_error'
            : channelRejected
              ? 'CHANNEL_REJECTED'
              : responsesErrorCodeForVerdict(verdict, upstreamDetailCode(parsed));
          const errorHeaders = deterministicErrorHeaders(verdict);
          recordRequest({
            model,
            stream: wantStream,
            ms: Date.now() - startedAt,
            ok: false,
            status: up.status,
            code: upstreamLedgerCode(parsed),
            error: message,
            ...fallbackInfo,
          });
          // 非流式：按 Responses 的错误形状回
          if (!wantStream) {
            return json(
              res,
              upstreamFailureStatus(verdict, up.status),
              {
                error: {
                  type: authFailure
                    ? 'upstream_auth_error'
                    : channelRejected ? 'upstream_channel_error' : 'upstream_error',
                  code: errorCode,
                  message,
                },
              },
              errorHeaders,
            );
          }
          // 已经答应过客户端「这是事件流」，就不能中途改回 JSON —— 用 SSE 发
          // response.failed（Codex 认这个事件并会把它转成可读的 API 错误）。
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
            'X-Accel-Buffering': 'no',
            ...SECURITY_HEADERS,
          });
          /*
           * `error.code` 走统一分类映射；`error.headers` 里放 retry-after /
           * x-should-retry：Codex 的 `parse_failed_response` 从 error.headers
           * 取 retry-after。队列的等待来自上游 data.retry_after（缺省 5s），
           * quota/context/account 等确定性拒绝用 0 + x-should-retry=false。
           */
          const retryAfterSec = errorHeaders['retry-after']
            || up.headers?.['retry-after']
            || (Number(up.status) === 429 && errorCode === 'rate_limit_exceeded' ? '1' : null);
          const failed = JSON.stringify({
            type: 'response.failed',
            response: {
              id: responsesId('resp'),
              object: 'response',
              status: 'failed',
              model,
              headers: { 'openai-model': model },
              output: [],
              usage: null,
              error: {
                code: errorCode,
                message,
                ...(retryAfterSec || errorHeaders['x-should-retry']
                  ? {
                    headers: {
                      ...(retryAfterSec ? { 'retry-after': String(retryAfterSec) } : {}),
                      ...(errorHeaders['x-should-retry']
                        ? { 'x-should-retry': errorHeaders['x-should-retry'] }
                        : {}),
                    },
                  }
                  : {}),
              },
            },
          });
          res.write(`event: response.failed\ndata: ${failed}\n\n`);
          return res.end();
        }

        if (wantStream) {
          res.__overheadMs = Math.max(0, upstreamStartedAt - startedAt);
          const wantsReasoning = process.env.WORKBUDDY_FORWARD_REASONING === '1' && (
            /codex/i.test(String(req.headers['user-agent'] || ''))
            || req.headers['x-workbuddy-forward-reasoning'] === '1'
            || (Array.isArray(body.include) && body.include.some((v) => /reasoning/i.test(String(v))))
            || (body.reasoning && typeof body.reasoning === 'object'
              && (body.reasoning.summary != null || body.reasoning.generate_summary != null))
          );
          if (process.env.WORKBUDDY_FORWARD_REASONING === '1' && !wantsReasoning) {
            log('responses: reasoning summary suppressed for non-Codex client');
          }
          const r = await relayResponsesStream(up, res, model, routes, {
            forwardReasoning: wantsReasoning,
            bridgedToolNames: responsesToolNames,
            // 必须用 Responses 形状的估算：Anthropic 那个只读 system/messages，
            // 在 Responses 请求上恒得 1（详见 estimateResponsesTokens）
            estInputTokens: estimateResponsesTokens(body),
          });
          if (r.streamError && !ac.signal.aborted) {
            recordRequest({ model, stream: true, ms: Date.now() - startedAt, ok: false, status: 0, code: null, error: r.streamError.message, ...fallbackInfo });
          } else {
            recordRequest({ model, stream: true, ok: true, ms: Date.now() - startedAt, ...usageOf(r.usage), ...fallbackInfo });
          }
          return;
        }

        const aggregated = await aggregateStream(up);
        res.__overheadMs = Math.max(0, upstreamStartedAt - startedAt);
        // 同另两条路径：上游 200 但解析不出任何 SSE 块 = 失败，不是「空回答」；
        // 解析出了块但流在半路干净地断了（`completed === false`）同样是失败。
        if (!aggregated.parsed || aggregated.completed === false) {
          const reason = !aggregated.parsed
            ? 'upstream returned 200 but no parseable SSE data'
            : 'upstream stream ended before completion (no finish_reason / usage / [DONE])';
          recordRequest({
            model,
            stream: false,
            ms: Date.now() - startedAt,
            ok: false,
            status: up.status,
            code: null,
            error: reason,
            ...fallbackInfo,
          });
          return json(res, 502, {
            error: { type: 'upstream_error', message: `workbuddy-bridge: ${reason}` },
          });
        }
        recordRequest({
          model,
          stream: false,
          ok: true,
          ms: Date.now() - startedAt,
          overheadMs: Math.max(0, upstreamStartedAt - startedAt),
          ...usageOf(aggregated.usage),
          ...fallbackInfo,
        });
        return json(res, 200, openAIToResponsesResponse(aggregated, model, routes, estimateResponsesTokens(body), responsesToolNames));
      } catch (e) {
        if (handleUpstreamTimeout(res, 'responses', e)) {
          recordRequest({
            model, stream: wantStream, ms: Date.now() - startedAt, ok: false,
            status: 504, code: null, error: e.message,
          });
          return;
        }
        if (e?.code === 'RATE_LIMITED') {
          const retryAfter = Math.max(1, Math.ceil((e.retryAfterMs || 1000) / 1000));
          recordRequest({ model, stream: wantStream, ms: Date.now() - startedAt, ok: false, status: 429, code: null, error: `rate_limited (retry in ${retryAfter}s)` });
          /*
           * 流式请求不能中途改回 JSON —— 客户端（Codex）的解析器只认 SSE。
           * 统一发 `response.failed`，并把 `retry-after` 放进 `error.headers`，
           * 让 Codex 命中 `RateLimitExceeded` 并按官方节奏自动退避
           * （codex-rs/codex-api/src/sse/responses_error.rs:31-35）。
           */
          if (wantStream) {
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
              ...SECURITY_HEADERS,
            });
            const failed = JSON.stringify({
              type: 'response.failed',
              response: {
                id: responsesId('resp'),
                object: 'response',
                status: 'failed',
                model,
                headers: { 'openai-model': model },
                output: [],
                usage: null,
                error: {
                  code: 'rate_limit_exceeded',
                  message: e.message,
                  headers: { 'retry-after': String(retryAfter) },
                },
              },
            });
            res.write(`event: response.failed\ndata: ${failed}\n\n`);
            return res.end();
          }
          return json(res, 429, { error: { type: 'rate_limit_error', code: 'rate_limit_exceeded', message: e.message } }, { 'Retry-After': String(retryAfter) });
        }
        if (e?.code === 'RATE_LIMIT_ABORTED') {
          return; // 客户端等待时断开：无上游副作用，不记账
        }
        recordRequest({ model, stream: wantStream, ms: Date.now() - startedAt, ok: false, status: 0, code: null, error: e.message });
        throw e;
      }
    }

    // ── 上游没有的能力：明确 501，不做假的 ────────────────────────────────
    // 上游 30 个模型全是对话类，**没有任何 embedding 模型**。这里若返回一堆
    // 无意义的向量，客户端的知识库会"看起来建成了、实际全是噪声"，用户要等
    // 检索结果离谱时才发现。宁可现在就讲清楚。
    if (url.pathname === '/v1/embeddings' && req.method === 'POST') {
      return json(res, 501, {
        error: {
          message: 'workbuddy-bridge: /v1/embeddings is not available — the upstream gateway serves chat models only '
            + '(its catalog contains no embedding model). Clients that need embeddings for a knowledge base / RAG '
            + 'should configure a separate embedding provider.',
          type: 'not_implemented',
        },
      });
    }

    if (url.pathname === '/' ) {
      return json(res, 200, {
        service: 'workbuddy-bridge',
        usage: 'POST /v1/chat/completions · POST /v1/messages (Anthropic) · POST /v1/responses (Codex) · POST /v1/videos · GET /v1/videos/{id} · POST /v1/images · POST /v1/images/edits · GET /v1/images/{id} · GET /v1/models · GET /v1/usage · GET /v1/requests · GET /v1/quota · GET /v1/checkin · POST /v1/auth/device (device-code login) · GET /v1/auth/credentials · GET /v1/auth/source · GET /health',
        featured: FEATURED.map((m) => m.id),
      });
    }
    return json(res, 404, { error: { message: `no route for ${req.method} ${url.pathname}` } });
  } catch (e) {
    log('handler error', e.stack || e.message);
    if (res.destroyed || res.writableEnded) return; // 对端已断开：写不出去
    if (!res.headersSent) return json(res, 500, { error: { message: e.message } });
    try { res.end(); } catch {}
  }
}

// ── Preflight (--check): report prerequisites without starting the server ──
if (process.argv.includes('--check')) {
  const lines = [];
  const major = Number(process.versions.node.split('.')[0]);
  lines.push(`node            ${process.version}${major >= 18 ? '' : '  [FAIL] Node 18+ required'}`);
  lines.push(`auth file       ${AUTH_PATH}`);
  let authOk = false;
  let checkRegion = '';
  lines.push(`credential store ${credentialStoreMode()}`
    + `${credentialStoreMode() === 'memory' ? ' (not persisted)' : ` @ ${CREDENTIAL_DIR}`}`
    + `${credentialStoreFallback ? `  [degraded: ${credentialStoreFallback}]` : ''}`);
  try {
    const a = await resolveAuth();
    authOk = true;
    lines.push(`credential      ${a.source}${a.uid ? ` (${a.uid})` : ''}${a.region ? ` · ${a.region}` : ''}`);
    lines.push(`account         ${a.userId || a.uid || '(no sub claim)'}`);
    lines.push(`endpoint        ${a.endpoint}`);
    lines.push(`token expires   ${new Date(a.expiresAt).toISOString()}${a.expiresAt < Date.now() ? '  (expired: the bridge refreshes on first request)' : ''}`);
    checkRegion = upstreamRegion(a);
  } catch (e) {
    lines.push(`auth            [FAIL] ${e.message}`);
  }
  lines.push(`client exe      ${atRestUsedExe || (await resolveWorkBuddyExe()) || '未找到（若只用插件登录，此行可忽略）'}`);
  // 精选列表按区域过滤 —— 日志里列一个当前区域**不提供**的模型，会让人以为
  // "桥明明认识它、为什么 /v1/models 里没有"（诊断日志的可信度就靠这点）
  lines.push(`models          ${FEATURED.filter((m) => featuredAllowedIn(m, checkRegion)).map((m) => m.id).join(', ')}`);
  lines.push(`video           POST /v1/videos (Miora ${VIDEO_BASE_OVERRIDE || 'public.miora.qq.com'})`);
  lines.push(`image           POST /v1/images · POST /v1/images/edits (Miora ${VIDEO_BASE_OVERRIDE || 'public.miora.qq.com'})`);
  console.log(lines.join('\n'));
  process.exit(authOk || API_KEY ? 0 : 1);
}

server.listen(PORT, HOST, async () => {
  /*
   * 先打印监听地址与登录文件路径，**再**尝试读凭据。
   *
   * 读凭据要跑客户端进程取 AtRest 密钥，在慢盘 / 高负载 / 客户端刚升级时
   * 可能卡住好几秒。原顺序把这行日志压在它后面，于是启动日志看起来像
   * "桥没起来"，验收脚本也会误判成启动失败（实测：并行跑整套测试时
   * 10 秒等不到这一行）。这两行是纯本地信息，先说出来不需要任何代价。
   */
  console.log(`workbuddy-bridge listening on http://${HOST}:${PORT}/v1`);
  /*
   * 局域网模式：把手机该填的地址直接打出来。
   *
   * 用户不必自己去 ipconfig 里找网卡 IP —— 那一步最容易填错（VPN / 虚拟网卡
   * 一堆地址，选错了手机连不上）。
   */
  if (LAN_MODE) {
    const addrs = lanAddresses();
    if (!addrs.length) {
      console.log('LAN mode: no non-loopback IPv4 address found (network down?)');
    } else {
      for (const a of addrs) {
        console.log('手机/平板  → http://' + a.address + ':' + PORT + '/v1' + '   [' + a.name + ']');
      }
      console.log('客户端填:');
        console.log('  base URL : http://' + addrs[0].address + ':' + PORT + '/v1');
        console.log('  api key  : ' + LOCAL_TOKEN);
      console.log('提示：手机需与本机在同一 Wi-Fi；令牌就是上面这串。');
    }
  }
  console.log(`auth file  : ${AUTH_PATH}`);
  /*
   * 读回上次落盘的限流 / 触顶状态（见 loadRateState 的注释）。
   *
   * 放在 listen 回调里、且在服务真正被请求之前：此时 RUNTIME_DATA_DIR 已确定，
   * 而还没有任何请求会读这些表。读失败一律当空状态 —— 它是缓存，不是真相源。
   */
  loadRateState();
  loadAccountHealth();
  startPoolRefreshTimer();
  // 设备令牌后台预热：首请求前尽量就绪（失败会按退避重试，不阻塞启动/请求）。
  deviceTokenProvider.warmUp();
  // 启动即扫描存档 + 监听登录目录变化：客户端换号会原地覆盖同名登录文件，
  // 必须赶在覆盖之前把旧账号的原始字节留下来。
  startLoginArchiveGuard();
  // 只报**已经定位过**的 exe：这里不触发探测。探测要起 PowerShell（数秒），
  // 启动日志不该为一行诊断信息付这个代价；真正需要时 atRestKey 会异步定位。
  console.log(`client exe : ${atRestUsedExe || wbExeCache || '未定位（首次读取桌面凭据时再探测）'}`);
  let who = '(no desktop session read)';
  let region = '';
  try {
    const a = await resolveAuth();
    region = upstreamRegion(a);
    who = `${a.userId || a.uid} @ ${a.endpoint} (${a.source})`;
    sessionPresence.onSession(a);
  } catch (e) { who = `ERROR: ${e.message}`; }
  console.log(`auth       : ${API_KEY ? 'API key (CODEBUDDY_API_KEY)' : `desktop session ${who}`}`);
  // 同上：精选列表按区域过滤（国际版别在日志里列 v4-pro —— 那个区域不提供它）
  console.log(`models     : ${FEATURED.filter((m) => featuredAllowedIn(m, region)).map((m) => m.id).join(', ')}  (all models: /v1/models?all=1)`);
  console.log(`video      : POST /v1/videos (Miora ${VIDEO_BASE_OVERRIDE || 'public.miora.qq.com'})`);
  console.log(`image      : POST /v1/images · POST /v1/images/edits (Miora ${VIDEO_BASE_OVERRIDE || 'public.miora.qq.com'})`);
  /*
   * 只在**开了**的时候说一句：默认行为（丢弃思维链）不需要每次都提醒，
   * 但既然有人开了这个开关，就要让他一眼看到"确实生效了"——
   * 否则他会去猜"是不是没读到我设的环境变量"。
   */
  if (process.env.WORKBUDDY_FORWARD_REASONING === '1') {
    console.log('reasoning  : forwarded as a `reasoning` output item (WORKBUDDY_FORWARD_REASONING=1)');
  }
  console.log(`keep-alive : ${KEEPALIVE_MS > 0 ? `${Math.round(KEEPALIVE_MS / 1000)}s idle pool` : 'off'}`);
  /*
   * 未显式配置令牌时把自动生成的值打印出来。
   *
   * 只打印「本次生成的」：用户自己配了 `WORKBUDDY_LOCAL_TOKEN` 就不需要看这段，
   * 也不该把用户的口令回显到日志里（日志可能被随手贴出去）。
   * 前缀写成 `WORKBUDDY_LOCAL_TOKEN=` 是刻意的 —— 用户可以直接整行复制进 .env。
   */
  if (!EXPLICIT_LOCAL_TOKEN) {
    console.log(`token      : 未配置 WORKBUDDY_LOCAL_TOKEN，已自动生成（重启会变）：`);
    console.log(`             WORKBUDDY_LOCAL_TOKEN=${LOCAL_TOKEN}`);
    console.log(`             要固定它，请把上面这行写进 .env；客户端就用这个值。`);
  }

  // ── 连接预热：listen 后立刻向上游开一条 TLS 连接放进池子 ─────────────────
  // 首次对话请求就免去 DNS + TCP + TLS 握手（实测 ~150ms）。只预热、不发请求体；
  // 失败完全无害 —— Agent 会在真正请求时重连。
  try {
    const endpoint = API_KEY ? (EXPLICIT_ENDPOINT || CN_PRIMARY_ENDPOINT) : pickUpstream(JSON.parse(readFileSync(AUTH_PATH, 'utf8'))?.auth?.domain || '');
    const url = new URL(endpoint);
    const req = (url.protocol === 'https:' ? httpsRequest : httpRequest)({
      hostname: url.hostname,
      port: url.port || (url.protocol === 'https:' ? 443 : 80),
      path: '/',
      method: 'GET',
      agent: agentFor(url.protocol),
      timeout: 8000,
    });
    // 拿到响应就算预热完成（连接已进池）；上游 4xx/5xx 都无所谓，我们要的只是连接
    req.on('response', (res) => { res.resume(); log(`warmed upstream connection to ${url.hostname}`); });
    req.on('error', () => {});   // 预热失败不吵不闹
    req.on('timeout', () => req.destroy());
    req.end();
  } catch { /* 登录文件读不出来等：真正请求时自会报错 */ }

  // ── 每日自动签到的定时器 ─────────────────────────────────────────────
  // 必须由**常驻的那一方**负责：桥会在后台一直活着，控制台不会。
  // 详见 startAutoCheckinTimer 的注释（实测：桥跑了一整天、零模型请求，
  // 结果一次签到都没发生）。
  startAutoCheckinTimer();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    sessionPresence.stop();
    deviceTokenProvider.stop();
    stopLoginArchiveGuard();
    console.log('\nworkbuddy-bridge stopped');
    process.exit(0);
  });
}
