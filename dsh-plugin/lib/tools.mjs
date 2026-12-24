/**
 * 模型可见的工具 —— 让 agent 自己能问「桥怎么样 / 有哪些模型 / 花了多少」。
 *
 * ToolDefinition 契约（dsh tools 服务）：
 *   { name, description, parameters, output: { schema, render(args, value) }, execute(args, exec) }
 * 工具返回值必须是 JsonValue；模型看到的内容由 `output.render` 产出。
 * 这里统一用「返回格式化好的字符串 + render 成文本块」，好读也好测。
 */
import { humanDuration } from './models.mjs';
import { formatBytes, saveMediaFile } from './media-file.mjs';
import { basename, isAbsolute, join } from 'node:path';
import {
  WB_PROJECTS,
  importSessionsAsync,
  listWorkBuddySessionsAsync,
  mergeDuplicateSessionDirs,
} from './workbuddy-import.mjs';

import {
  toolCard,
  statusCardView,
  usageCardView,
  checkinCardView,
  modelsCardView,
  webSearchCardView,
} from './dsh-go-cards.mjs';

/** 把一次调用包装成 TextBlock 数组。 */
const asText = (value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }];

/** 统一构造一个「返回文本报告」的工具；可选附带 dsh-go 原生工具卡（presentationMeta）。 */
function textTool({ name, description, parameters, execute, timeoutMs, presentationMeta }) {
  return {
    name,
    description,
    parameters,
    output: {
      schema: { type: 'string' },
      render: (_args, value) => asText(value),
      ...(presentationMeta ? { presentationMeta } : {}),
    },
    execute,
    ...(timeoutMs ? { timeoutMs } : {}),
  };
}

const fmtTokens = (n) => (Number(n) >= 1000 ? `${(Number(n) / 1000).toFixed(1)}k` : String(Number(n) || 0));

/**
 * 模型给「图片输入」时可能出现的几种形状。
 *
 * 这是踩过的真实体验问题：工具层原先用
 *   `typeof item === 'string' && item.trim()`
 * 过滤参考图/首帧，非字符串**静默丢弃**。于是模型把首帧写成
 * `{ "path": "C:/x.png" }` 或 `{ "url": "https://…" }`（这在多模态协议里很常见）
 * 时，图片被悄悄扔掉 → 模式退化成文生视频 / 文生图 → **照常计费，但图根本没带上**。
 * 桥侧那条「未知字段一律 400」的防线拦不住这种情况，因为到达桥时字段已经是空数组了。
 *
 * 所以工具层现在负责**认形状**：认得出来的就取出字符串（含常见的 `path`/`url`/
 * `file_key`/`base64` 包装），认不出来的直接拒绝调用 —— 宁可让模型重发一次参数，
 * 也不能让它以为图带上了。
 *
 * @param {unknown} value
 * @param {string} field 用于错误文案的字段名
 * @returns {string} 归一化后的图片输入
 */
function imageInputString(value, field) {
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) throw new Error(`${field} 是空字符串；要么给一个有效的图片来源，要么不要传这个参数。`);
    return text;
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const key of ['path', 'file', 'url', 'file_key', 'fileKey', 'base64', 'data']) {
      const inner = value[key];
      if (typeof inner === 'string' && inner.trim()) {
        const text = inner.trim();
        // base64/data 裸串补成 data URI，否则桥会把它当成「相对路径」拒掉。
        // 但 `data` 这个键也可能是 URL/fileKey（多模态协议里两种写法都见过），
        // 只有既不像 URI 也不像 fileKey 时才按 base64 处理。
        const looksLikeRef = /^data:/i.test(text)
          || /^https?:\/\//i.test(text)
          || /^(?:bga|file)\//.test(text);
        if ((key === 'base64' || key === 'data') && !looksLikeRef) {
          const mime = typeof value.mime_type === 'string'
            ? value.mime_type
            : (typeof value.mimeType === 'string' ? value.mimeType : 'image/png');
          return `data:${mime};base64,${text}`;
        }
        return text;
      }
    }
    throw new Error(`${field} 是一个对象，但没有 path/url/file_key/base64/data 字段；`
      + '请直接传字符串（本地绝对路径 / 公网 https URL / data URI / miora fileKey）。');
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    throw new Error(`${field} 必须是字符串，收到的是 ${typeof value}。`);
  }
  throw new Error(`${field} 的取值无法识别；请传字符串（本地绝对路径 / 公网 https URL / data URI / miora fileKey）。`);
}

/**
 * 归一化 `images[]`（图生图）。
 *
 * 与 `imageInputString` 同一动机：任何一项认不出来都让整次调用失败，
 * 不留下「看起来成功、其实少带了图」的提交。
 */
function imageInputList(value, field) {
  if (value === undefined || value === null) return [];
  const list = Array.isArray(value) ? value : [value];
  const out = [];
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index];
    if (item === undefined || item === null) continue;
    if (typeof item === 'string' && !item.trim()) continue; // 空串按「没给」处理（模型常填 ""）
    out.push(imageInputString(item, `${field}[${index}]`));
  }
  return out;
}

/**
 * 产物默认落盘目录：`<工作区>/workbuddy-artifacts/`。
 *
 * 为什么不用系统 Downloads：present 只接受 Session 文件系统可访问的普通文件，
 * 工作区内的路径最稳妥；用户也能在文件管理器里直接找到。
 */
/**
 * 产物默认落盘目录（相对 Session 工作目录）。
 *
 * `dsh-tool-present` 的文档明确：相对路径按 Session 工作目录解析。工具执行上下文
 * 拿不到工作区绝对路径（`exec` 只有 `signal`），用 `process.cwd()` 猜又会指错地方
 * —— dsh 的 cwd 不一定等于用户工作区。所以下载时按 cwd 解析成绝对路径，
 * 而 present 提示里给这个相对路径。
 */
const ARTIFACT_DIR = 'workbuddy-artifacts';

/**
 * 产物落盘目录的**唯一决策点**。
 *
 * 默认 `<cwd>/workbuddy-artifacts/`；`WORKBUDDY_ARTIFACT_DIR` 给一个绝对路径可覆盖。
 * 加这个开关的直接原因：合约测试跑 status 工具时没传 save_to，于是真把假产物
 * （8 字节的 `00 01 02 …`）写进了用户工作区的 `workbuddy-artifacts/` —— 测试污染
 * 真实目录，用户看到一堆打不开的「视频」。测试现在注入临时目录，用户也多了个
 * 「产物别放代码仓库里」的出口。
 *
 * @returns {{ dir: string, relativeToWorkspace: boolean }}
 */
function resolveArtifactDir() {
  const override = String(process.env.WORKBUDDY_ARTIFACT_DIR || '').trim();
  if (override && isAbsolute(override)) return { dir: override, relativeToWorkspace: false };
  return { dir: join(process.cwd(), ARTIFACT_DIR), relativeToWorkspace: true };
}

/** 反引号：拼代码块用，避免在模板字符串里转义。 */
const Q = String.fromCharCode(96);

/**
 * 产物交付文案（视频 / 图片共用）。
 *
 * **一律落盘**（issue #35）：dsh 只能通过 present 展示本地文件，签名 URL 会过期、
 * 也不是普通文件。用户传了 save_to 就用它，没传就落到 <工作区>/workbuddy-artifacts/。
 *
 * 落盘后直接在文案里给出 present 调用示例 —— 模型看到就会调，产物才会显示在对话里。
 * 下载失败不抛错：产物已经生成、钱已经花了，不能因为存不下来就让这次查询看起来失败。
 *
 * @param {{ urls: string[], kind: 'video'|'image', id: string, saveTo?: unknown,
 *   mimeType?: string, signal?: AbortSignal, workdir?: string }} input
 */
async function describeArtifacts({ urls, kind, id, saveTo, mimeType, signal }) {
  const noun = kind === 'image' ? '图片' : '视频';
  /*
   * 没给 save_to 也要落盘（issue #35）。
   *
   * 原因：dsh 只能通过 present 展示本地文件；签名 URL 既会过期、也不是"普通文件"。
   * 不落盘 = 用户永远看不到成品，只能自己复制链接去下载。
   */
  const explicit = typeof saveTo === "string" && saveTo.trim();
  /* 下载目标：绝对路径 —— 写文件需要真实路径；默认目录见 resolveArtifactDir() */
  const artifactTarget = resolveArtifactDir();
  const downloadDir = explicit || artifactTarget.dir;
  const presentBase = artifactTarget.relativeToWorkspace ? ARTIFACT_DIR : artifactTarget.dir;
  const saved = [];
  const failed = [];
  const saveBudgetMs = 120_000;
  const saveStartedAt = Date.now();
  for (const url of urls.slice(0, 4)) {
    if (signal?.aborted) { failed.push({ url, reason: "已取消，未继续下载" }); continue; }
    const remaining = saveBudgetMs - (Date.now() - saveStartedAt);
    if (remaining <= 0) {
      failed.push({ url, reason: "本次落盘的 120 秒预算已用完（产物较多/较大），可减少一次保存的产物再试" });
      continue;
    }
    try {
      const result = await saveMediaFile(
        { url, saveTo: downloadDir, id, kind, mimeType, index: saved.length },
        { timeoutMs: Math.min(120_000, remaining), signal },
      );
      saved.push(result);
    } catch (error) {
      failed.push({ url, reason: error?.message || String(error) });
    }
  }

  const lines = [];
  if (saved.length) {
    lines.push(noun + '已生成，并已保存到本地（不会过期）：');
    for (const item of saved) lines.push("- " + item.path + "（" + formatBytes(item.bytes) + "）");
    /*
     * 直接告诉模型去调 present —— 这是 dsh 把文件变成"对话里可见交付物"的唯一
     * 官方通道。不写这句，模型只会把路径当普通文本念一遍（issue #35）。
     *
     * **不要再读回产物确认内容/格式**：文件已经在本地了，`read_image` 之类的
     * 复核只会多一轮、多烧一次上下文，而且对交付没有任何改变。这一步曾经把
     * 「出图」拖成「出图 + 读图 + 改名 + 再读图」，用户看到的就是「思考流程很长」。
     */
    lines.push("");
    lines.push("**请立即调用 present 工具把它们展示给用户**（一次调用即可，不要先读回文件内容）：");
    lines.push(Q + Q + Q);
    /*
     * present 用**相对路径**（默认目录时）：它按 Session 工作目录解析，而
     * downloadDir 基于 process.cwd() —— 两者可能不同。相对路径 + 同名目录，
     * 两种解析都指得对。用户/测试给了绝对产物目录时没有可用的相对形态，
     * 直接给绝对路径。
     */
    lines.push('present({ files: ' + JSON.stringify(saved.map((item) => ({
      /*
       * 给了 save_to：present 必须指向**实际落盘路径**（item.path 是绝对路径）。
       * 旧实现不管 explicit，永远用默认产物目录拼路径 —— 文件其实存在 save_to 里，
       * present 却去 workbuddy-artifacts 找，成品在对话里显示不出来。
       */
      path: explicit ? item.path : join(presentBase, basename(item.path)),
      description: noun + '（WorkBuddy 生成）',
    }))) + ' })');
    lines.push(Q + Q + Q);
  }
  if (saved.length < urls.length) {
    lines.push(saved.length ? "另外 " + (urls.length - saved.length) + " 个产物未保存：" : noun + "已生成，但下载到本地失败：");
    for (const item of failed) lines.push("- " + item.reason);
    lines.push("以下签名 URL 仍可临时访问（有时效，请尽快处理）：");
    for (const url of urls) lines.push("- " + url);
  }
  return lines.join('\n');
}

/**
 * 媒体接口错误 → 模型能直接转述给用户的话。
 * 提交失败最怕 agent 自动重试：那可能重复计费，所以文案必须明确“不要重提”。
 */
function mediaFailureText(error, { action = 'submit', label = '视频' } = {}) {
  const status = Number(error?.status) || 0;
  const code = String(error?.payload?.error?.code || error?.code || '');
  const upstreamCode = error?.payload?.error?.upstream_code;
  const retryAfter = Number(error?.retryAfter) || 0;
  const retryHint = retryAfter > 0 ? `约 ${retryAfter} 秒后` : '稍后';
  const message = String(error?.message || error || '').slice(0, 300);
  const noun = label;
  const statusTool = noun === '图片' ? 'workbuddy_image_status' : 'workbuddy_video_status';
  const actionText = action === 'submit' ? '提交' : '查询';
  if (code.endsWith('_NO_OUTPUT')) {
    return `任务已标记完成，但上游这次没有返回可下载的产物地址。稍后再调用 ${statusTool} 查一次；`
      + '不要重新提交（会再扣一次积分）。';
  }
  if (code.endsWith('_KEY_RATE_LIMITED')) {
    return `申请临时 key 被 Miora 限流（${message || 'HTTP 429'}），生成任务尚未提交、不会计费。`
      + `${retryHint}直接重试即可，不需要查任务。`;
  }
  if (status === 413 || code.endsWith('_PAYLOAD_TOO_LARGE')) {
    return `${noun}请求体太大（图片 base64 内联会膨胀 1/3）：${message || 'HTTP 413'}。`
      + '改用 miora fileKey / 公网 https URL，或少带/压缩图片；不要原样重试。';
  }
  if (status === 409) {
    return '任务还没完成，所以没有可下载的产物。稍后再查一次；不要重新提交。';
  }
  if (status === 403) {
    if (code.endsWith('_LOCAL_TOKEN_REQUIRED') || /local token/i.test(message)) {
      return `${noun}接口只接受本地管理令牌（client key 仅聊天）。检查插件是否用 WORKBUDDY_LOCAL_TOKEN 连桥，或重启桥。`;
    }
    if (code.endsWith('_SCOPE_DENIED') || /scope|permission|not authorized/i.test(message)) {
      return `当前 WorkBuddy 账号没有${noun}生成权限（${message || '403'}）。换有权限的账号；不要重试。`;
    }
    return `${noun}请求被上游拒绝（${message || '403'}）。先确认账号权限与登录态，不要原样重试。`;
  }
  if (status === 401) {
    if (code.endsWith('_NO_CREDENTIAL')) {
      return `读不到 WorkBuddy 登录凭据：在 WorkBuddy 桌面端或插件里重新登录后重试。`;
    }
    return `${noun}请求失败：本地桥令牌或 WorkBuddy 登录态不可用。先确认桥在运行且已登录，再重试。`;
  }
  if (status === 429) {
    if (action === 'status') {
      return `${noun}查询被 Miora 限流：${message || 'HTTP 429'}。任务本身不受影响，`
        + `${retryHint}重试查询即可；不要重新提交。`;
    }
    return `${noun}提交被 Miora 限流：${message || 'HTTP 429'}。`
      + `任务可能已经创建：${retryHint}先调用 ${statusTool} 查已有任务，不要重复提交。`;
  }
  if (status === 400) {
    return `${noun}请求被拒绝${upstreamCode ? `（上游码 ${upstreamCode}）` : ''}：${message || '参数不合法'}。`
      + '按提示修改参数或内容，不要原样重试。';
  }
  if (status === 404) {
    return `没有找到这个${noun}任务：${message || 'unknown id'}。确认 id 来自${noun}提交工具的返回；`
      + '视频和图片的查询接口不互通（不要拿图片 id 查视频，反之亦然）；'
      + '如果中途切换过 WorkBuddy 账号，任务在提交时的账号下，切回原账号再查。';
  }
  if (/ECONNREFUSED|fetch failed|socket hang up/i.test(message)) {
    return `${noun}请求失败：本地桥未运行。先调用 workbuddy_bridge（action=start），再重试。`;
  }
  return `${noun}${actionText}失败：${message || '未知错误'}`
    + (action === 'submit'
      ? ' 如果这是超时/断线，任务可能已在上游创建：不要直接重提，先到 WorkBuddy 客户端确认本次任务。'
      : '');
}

/**
 * 状态查询的等待预算。
 *
 * 桥单次 `?wait` 上限 60 秒；视频实测 ~101 秒出片，一次 20 秒的查询通常不够。
 * 工具层把用户给的预算按 60 秒一段拆开（段间状态仍是 pending 就继续），
 * 默认 20 秒不变，最多 120 秒 —— 大多数视频能在一个工具调用里等到终态。
 */
const MAX_STATUS_WAIT_SECONDS = 120;
const STATUS_WAIT_CHUNK_SECONDS = 60;

function clampWaitSeconds(raw, fallback = 20) {
  // null / 空串在“模型没填”的语义下按默认值处理，不能因为 Number(null)=0
  // 变成立即返回（那会让“默认代等 20 秒”在模型传 null 时失效）。
  if (raw === undefined || raw === null || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), 0), MAX_STATUS_WAIT_SECONDS);
}

/**
 * 按用户预算查询状态；桥每段最多代等 60 秒。
 * 终态 / 预算用完就停止；每段使用固定的 chunk，不会无限追加。
 */
async function waitForMediaStatus(statusFn, id, waitSeconds, signal) {
  let remaining = waitSeconds;
  for (;;) {
    const chunk = Math.min(remaining, STATUS_WAIT_CHUNK_SECONDS);
    const media = await statusFn(id, { waitMs: chunk * 1000, signal });
    if (!media || media.status === 'completed' || media.status === 'failed' || media.status === 'cancelled') {
      return media;
    }
    if (remaining <= chunk) return media;
    remaining -= chunk;
  }
}

/**
 * 上游产物里的 miora fileKey。拿到它可以**直接**作为下一次图生图/图生视频的输入，
 * 不必再走 URL 下载 + base64 回传（更快，也不会被签名 URL 的时效卡住）。
 */
function mediaFileKeys(resultFiles) {
  if (!Array.isArray(resultFiles)) return [];
  const keys = [];
  for (const item of resultFiles) {
    const value = typeof item === 'string'
      ? item
      : (item?.fileKey || item?.file_key || item?.file?.fileKey || item?.file?.file_key);
    if (typeof value === 'string') {
      const key = value.trim();
      if (/^(?:bga|file)\//.test(key) && !keys.includes(key)) keys.push(key);
    }
  }
  return keys;
}

/**
 * 只有**图片**产物的 fileKey 能直接回流到 images[] / first_frame[]；
 * 视频产物的 fileKey 不是图片，别把它说成“可以当首帧”。
 */
function fileKeyLine(resultFiles, kind) {
  if (kind !== 'image') return '';
  const keys = mediaFileKeys(resultFiles);
  return keys.length ? `可复用的 miora fileKey（下次改图/图生视频直接作为输入，不用重新上传）：\n${keys.map((key) => `- ${key}`).join('\n')}` : '';
}

/** 上游的 mime 可能在顶层或 `{file:{…}}` 里；取第一个可用的。 */
function mediaMimeType(resultFiles) {
  if (!Array.isArray(resultFiles)) return '';
  for (const item of resultFiles) {
    const value = typeof item === 'string'
      ? ''
      : (item?.mimeType || item?.mime_type || item?.file?.mimeType || item?.file?.mime_type);
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

/**
 * 构造这套工具。
 *
 * @param {object} deps
 * @param {() => object} deps.snapshot 取运行态快照（桥状态 / 目录 / 配置）
 * @param {() => object} deps.supervisor 桥管理器
 * @param {() => object} deps.client 桥客户端
 * @param {() => object} deps.adapter 适配器（读目录缓存）
 * @param {(line: string) => void} deps.log
 */
export function createTools(deps) {
  const {
    snapshot, supervisor, consoleSupervisor, client, adapter,
    syncBridgeAccountConfig = () => {},
    onBridgeChanged = () => {},
    onUpstreamMutation = () => {},
  } = deps;

  const statusTool = textTool({
    name: 'workbuddy_status',
    presentationMeta: toolCard(statusCardView),
    description:
      '查看本机 WorkBuddy 中转的当前状态：本地桥是否在运行、登录账号与令牌剩余有效期、积分余额、可用模型数量、dsh 侧模型路由是否注册成功、控制台地址。'
      + '排查「WorkBuddy 模型不出现在模型选择器里」时先调用它。'
      + '需要看逐条请求、趋势图、CSV、账号切换这类明细时，把控制台地址给用户。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    async execute(_args, exec) {
      const state = await snapshot({ signal: exec?.signal });
      const lines = [];
      lines.push(`桥：${state.bridge.state === 'running' ? '运行中' : state.bridge.state === 'stopped' ? '未运行' : state.bridge.state}`);
      if (state.bridge.health) {
        const h = state.bridge.health;
        lines.push(`  地址：${state.config.bridgeUrl}/v1`);
        lines.push(`  PID：${h.pid}    已运行：${humanDuration(h.uptimeMs)}`);
        if (h.auth) {
          lines.push(`  账号：${h.auth.userId || '(未知)'}`);
          lines.push(`  令牌：${h.auth.expired ? '已过期（桥会在下次请求时续期）' : `剩余约 ${humanDuration(new Date(h.auth.expiresAt).getTime() - Date.now())}`}`);
        }
        lines.push(`  目录：${h.catalogSize ?? 0} 个模型${h.catalogAt ? `（更新于 ${h.catalogAt}）` : ''}`);
      } else if (state.bridge.error) {
        lines.push(`  说明：${state.bridge.error}`);
      }
      if (state.quota?.ok) {
        const q = state.quota;
        const bits = [];
        if (q.unlimited === true || (typeof q.total === 'number' && q.total < 0)) bits.push('总计 不限量');
        else if (typeof q.total === 'number') bits.push(`总计 ${q.total}`);
        for (const p of q.packages || []) bits.push(`${p.name} ${p.remain}/${p.size}`);
        if (bits.length) {
          // 归属核对：积分的账号与桥当前账号不一致时必须提醒（换号后缓存尚未换新），
          // 否则 agent 会把 A 账号的余额当成 B 账号的报给用户
          if (state.quotaAccount && state.bridgeAccount && state.quotaAccount !== state.bridgeAccount) {
            lines.push(`积分：⚠ 以下积分属于上一个账号（缓存 ${String(state.quotaAccount).slice(0, 8)}…，桥当前 ${String(state.bridgeAccount).slice(0, 8)}…），正在自动重读`);
          } else {
            lines.push(`积分：${bits.join('，')}${state.quotaAccount ? `（账号 ${String(state.quotaAccount).slice(0, 8)}…）` : ''}`);
          }
        }
      } else if (state.quotaError) {
        lines.push(`积分：读取失败（${state.quotaError}）`);
      }
      lines.push(`模型：dsh 侧路由 ${state.route.registered ? '已注册' : '未注册'}（provider=${state.config.provider}），桥目录 ${state.directory.length} 个可用模型`);
      if (state.route.error) lines.push(`  注册失败：${state.route.error}`);
      /*
       * 搜索接入状态要在状态工具里可见：用户报「搜不到 / 401」时，agent 先看这里
       * 就能分清是 dsh 内置搜索没接桥，还是桥本身没登录，而不是盲猜。
       *
       * 但**不能把用户的选择报成故障**（issue #33）：agent 会照这段文字去"修"，
       * 于是它会把用户特意切到的 DeepSeek 官方搜索又掰回桥。所以先按通道分流。
       */
      const ws = state.webSearch;
      if (ws) {
        const channel = typeof ws.channel === 'string'
          ? ws.channel
          : (ws.configured === true ? 'bridge' : 'deepseek-official');
        const autoNote = ws.auto?.status
          ? `；自动接入：${ws.auto.status}${ws.auto.reason ? `/${ws.auto.reason}` : ''}`
          : '';
        if (channel === 'bridge') {
          const ready = ws.ready === true || (ws.ready === undefined && ws.configured === true);
          lines.push(ready
            ? `网页搜索：已接入 WorkBuddy（dsh 内置搜索走桥${ws.lastVerifyFailed ? `；上次自检失败：${ws.lastVerifyError || '未知错误'}` : ''}）`
            : `网页搜索：走桥但还没接好（${ws.reason || 'unknown'}）${autoNote}`);
          if (!ready) {
            lines.push('  修法：插件概览的「网页搜索」卡点「切到 WorkBuddy 搜索」，或运行 /workbuddy websearch；');
            lines.push('  临时兜底：直接调用 `workbuddy_web_search` 工具，它不依赖 dsh 内置搜索配置。');
          }
        } else if (channel === 'unknown') {
          lines.push(`网页搜索：读不到 dsh 的搜索配置（${ws.reason || 'unknown'}）${autoNote}`);
          lines.push('  别猜：到插件「诊断」页看具体原因，不要直接重写搜索配置。');
        } else {
          /*
           * 官方 / 第三方通道：这是用户主动选的，**不要**报成问题，也不要给修法。
           * 只说清事实 + 一条兜底（我们自己的搜索工具随时可用）。
           */
          const where = channel === 'external'
            ? `自定义端点${ws.label ? `（${ws.label}）` : ''}`
            : 'DeepSeek 官方搜索';
          lines.push(`网页搜索：当前走 ${where}（不是本插件的桥，按用户选择保留）`);
          lines.push('  需要 WorkBuddy 额度时：插件概览点「切到 WorkBuddy 搜索」，或直接调用 `workbuddy_web_search` 工具。');
        }
      }
      const con = state.console || {};
      lines.push(`控制台：${con.state === 'running' ? `${con.url}（数据界面在这里：逐条请求 / 趋势图 / CSV / 账号切换 / 签到 / 诊断）` : `未运行${con.error ? `（${con.error}）` : ''}`}`);
      if (state.legacy?.found) lines.push(`注意：检测到旧的 llm-pi-ai workbuddy 路由（${state.legacy.files.join('、')}），与插件重复，建议清理。`);
      if (state.checkin?.status) {
        const c = state.checkin.status;
        lines.push(`签到：${c.todayCheckedIn ? '今日已签' : '今日未签'}${typeof c.streakDays === 'number' ? `，连续 ${c.streakDays} 天` : ''}`);
      }
      return lines.join('\n');
    },
  });

  const modelsTool = textTool({
    name: 'workbuddy_models',
    presentationMeta: toolCard(modelsCardView),
    description:
      '列出本机 WorkBuddy 中转当前可用的对话模型（本机已登录账号能真正调用的那些），含上下文长度、单次输出上限与消耗倍率。'
      + '需要给用户推荐模型、或确认某个模型 ID 是否可用时调用。',
    parameters: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'true 时强制重新向上游拉取目录（默认用缓存，约 1 分钟内有效）' },
        filter: { type: 'string', description: '可选的模型 ID 子串过滤，例如 "glm" 或 "deepseek"' },
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const refresh = args?.refresh === true;
      const needle = typeof args?.filter === 'string' ? args.filter.toLowerCase() : '';
      const catalog = await adapter.catalog({ refresh }).catch((error) => { throw new Error(`读取模型目录失败：${error?.message || error}`); });
      void exec;
      const list = catalog
        .filter((m) => m && typeof m.id === 'string')
        .filter((m) => !needle || m.id.toLowerCase().includes(needle) || String(m.name || '').toLowerCase().includes(needle));
      if (!list.length) return needle ? `没有匹配 "${needle}" 的模型。` : '桥没有返回任何可用模型（先确认桥在运行，且已在「账号」页完成桌面端或插件登录）。';
      const lines = [`共 ${list.length} 个可用模型：`];
      for (const m of list) {
        const bits = [];
        if (m.context_window) bits.push(`上下文 ${fmtTokens(m.context_window)}`);
        if (m.max_output_tokens) bits.push(`输出上限 ${fmtTokens(m.max_output_tokens)}`);
        if (typeof m.credits === 'number') bits.push(m.credits === 0 ? '免费' : `倍率 ${m.credits}`);
        if (m.supports_images) bits.push('支持图片');
        // 推理能力与实测档位：面板与 CSV 都有，工具原先没有 —— 同一份目录两处口径
        if (m.supports_reasoning) {
          const efforts = Array.isArray(m.reasoning_efforts) ? m.reasoning_efforts : null;
          bits.push(efforts === null
            ? '推理（档位未实测）'
            : (efforts.length ? `推理（${efforts.length} 档：${efforts.join('/')}）` : '推理（网关暂未接）'));
        }
        // 当前正在生效的促销（夜间免费 / 夜间折扣）：倍率已经是折后值，
        // 这行让 agent 能解释“为什么现在是免费/0.395”。
        if (m.promotion_active === true && m.badge) bits.push(`促销 ${m.badge}（进行中）`);
        // 上游的 vendor 是单字母内部代号（f/e），对用户没有意义，不显示
        lines.push(`- ${m.id}（${m.name || m.id}）：${bits.join('，')}`);
      }
      lines.push('', '在 dsh 里选择模型时，provider 选 “WorkBuddy” 即可看到这些模型。');
      return lines.join('\n');
    },
  });

  const usageTool = textTool({
    name: 'workbuddy_usage',
    presentationMeta: toolCard(usageCardView),
    description: '查看本机 WorkBuddy 中转的本地调用账本：最近若干天的调用次数、token 数、消耗积分与失败数，以及积分花在哪些模型上。',
    parameters: {
      type: 'object',
      properties: {
        days: { type: 'integer', description: '统计最近多少天，1–90，默认 7' },
      },
      additionalProperties: false,
    },
    async execute(args) {
      const days = Math.min(Math.max(Number(args?.days) || 7, 1), 90);
      const usage = await client.usage({ days });
      const total = usage?.total || {};
      const videos = Number(total.videos) || 0;
      const videoFailed = Number(total.videoFailed) || 0;
      const images = Number(total.images) || 0;
      const imageFailed = Number(total.imageFailed) || 0;
      const videoCredit = Number(total.videoCredit) || 0;
      const videoCreditKnown = Number(total.videoCreditKnown) || 0;
      const imageCredit = Number(total.imageCredit) || 0;
      const imageCreditKnown = Number(total.imageCreditKnown) || 0;
      const genBits = [];
      if (videos || videoFailed) {
        genBits.push(`视频提交 ${videos} 次${videoFailed ? `（失败 ${videoFailed}）` : ''}`
          + `${videoCreditKnown ? `，估算消耗 ${videoCredit.toFixed(2)} 积分` : ''}`);
      }
      if (images || imageFailed) {
        genBits.push(`图片提交 ${images} 次${imageFailed ? `（失败 ${imageFailed}）` : ''}`
          + `${imageCreditKnown ? `，估算消耗 ${imageCredit.toFixed(2)} 积分` : ''}`);
      }
      const videoText = genBits.length ? `，${genBits.join('，')}` : '';
      const lines = [`最近 ${days} 天：调用 ${total.calls || 0} 次，失败 ${total.failed || 0} 次${videoText}，`
        + `输入 ${fmtTokens(total.promptTokens)} / 输出 ${fmtTokens(total.completionTokens)} tokens，`
        + `消耗积分 ${typeof total.credit === 'number' ? total.credit.toFixed(2) : '0'}，平均耗时 ${total.calls ? Math.round((total.ms || 0) / total.calls) : 0} ms`];
      const models = (usage?.models || []).slice(0, 12);
      if (models.length) {
        lines.push('', '按模型：');
        for (const m of models) {
          lines.push(`- ${m.model}：${m.calls} 次，积分 ${typeof m.credit === 'number' ? m.credit.toFixed(2) : '0'}，tokens ${fmtTokens((m.promptTokens || 0) + (m.completionTokens || 0))}`);
        }
      }
      return lines.join('\n');
    },
  });

  const checkinTool = textTool({
    name: 'workbuddy_checkin',
    presentationMeta: toolCard(checkinCardView),
    description: '查看 WorkBuddy 每日签到状态与连续天数；claim=true 时立即领取当日签到积分。',
    parameters: {
      type: 'object',
      properties: {
        claim: { type: 'boolean', description: 'true = 立即领取今日签到（会消耗一次上游请求）' },
      },
      additionalProperties: false,
    },
    async execute(args, exec) {
      const claim = args?.claim === true;
      // 桥当前账号（用于归属标注）。**容错取**：快照失败不应炸掉签到主流程，
      // 那样归属提示最多缺席一行。
      const state = await snapshot({ signal: exec?.signal }).catch(() => ({}));
      // 桥凭据异常（degraded）时 checkin 接口会回 502 —— 把它转成可读的
      // 修法提示，而不是向 agent 抛裸异常（那只会显示一个无上下文的错误码）。
      let result;
      try {
        result = await client.checkin({ claim, signal: exec?.signal });
      } catch (error) {
        if (error?.status === 502 || /login|sign in|accessToken|凭据|登录/i.test(String(error?.message))) {
          return `签到不可用：读不出 WorkBuddy 登录凭据（${error.message || 'HTTP ' + error.status}）。\n修法：到插件「账号」页重新登录（桌面端或插件登录均可），然后重试。`;
        }
        if (error?.status === 401) {
          return '签到不可用：本地令牌与桥不一致（检查 .env 的 WORKBUDDY_LOCAL_TOKEN，或重启桥）。';
        }
        throw error;
      }
      const status = result?.status || {};
      const lines = [];
      if (claim) {
        if (result?.ok !== false) {
          lines.push('已尝试领取今日签到。');
          // 领取成功会改变积分/签到状态：与路由入口一样立刻作废插件侧缓存
          onUpstreamMutation();
        } else {
          lines.push(`签到失败：${result.error || '未知原因'}`);
        }
      }
      lines.push(`今日：${status.todayCheckedIn ? '已签到' : '未签到'}${typeof status.todayCredit === 'number' ? `（今日获得 ${status.todayCredit}）` : ''}`);
      if (typeof status.streakDays === 'number') lines.push(`连续签到：${status.streakDays} 天`);
      if (result?.auto) lines.push(`自动签到：${result.auto.auto ? '开启' : '关闭'}${result.auto.lastError ? `，上次失败：${result.auto.lastError}` : ''}`);
      // 归属标注：签到状态与积分一样是账号视角的数据 —— 与桥当前账号不一致时说明
      if (result?.account && state.bridgeAccount && result.account !== state.bridgeAccount) {
        lines.push(`⚠ 以上签到状态属于上一个账号（缓存 ${String(result.account).slice(0, 8)}…，桥当前 ${String(state.bridgeAccount).slice(0, 8)}…），正在自动重读`);
      }
      return lines.join('\n');
    },
  });

  /*
   * 兜底搜索工具（issue #7）。
   *
   * dsh 的内置网页搜索是**宿主配置**：它可能仍指向 DeepSeek、key 失效、或者
   * 被用户换成了别的后端。用户问的是「插件为什么不能像 WorkBuddy 一样搜」——
   * 除了自动把宿主配置接过来，还必须给 agent 一条不依赖宿主配置的路：
   * 直接打桥的 `/v1/web_search`，用 WorkBuddy 自己的搜索额度。
   */
  const webSearchTool = textTool({
    name: 'workbuddy_web_search',
    presentationMeta: toolCard(webSearchCardView),
    description:
      '用 WorkBuddy 原生网页搜索查资料（不经过 DeepSeek，不需要 DeepSeek key）。'
      + '当 dsh 内置网页搜索报错（例如 401 / api key invalid）、提示未接入，或你想确保搜索走 WorkBuddy 额度时，用这个工具兜底。'
      + '返回标题、链接与摘要；需要正文时再对结果 URL 做抓取。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词，至少 2 个字符' },
        max_results: { type: 'integer', minimum: 1, maximum: 10, description: '返回条数，默认 5' },
      },
      required: ['query'],
      additionalProperties: false,
    },
    timeoutMs: 60_000,
    async execute(args, exec) {
      const query = typeof args?.query === 'string' ? args.query.trim() : '';
      if (query.length < 2) throw new Error('query 至少需要 2 个字符');
      const rawMax = Number(args?.max_results);
      const maxResults = Number.isFinite(rawMax) ? Math.min(Math.max(Math.trunc(rawMax), 1), 10) : 5;
      let result;
      try {
        result = await client.webSearch({ query, maxResults, signal: exec?.signal });
      } catch (error) {
        if (error?.status === 401) {
          throw new Error('网页搜索失败：本地桥令牌与插件不一致。先重启桥；仍失败就检查 WORKBUDDY_LOCAL_TOKEN。', { cause: error });
        }
        if (error?.status === 429) {
          return `WorkBuddy 搜索被限流了（${error.message || 'HTTP 429'}）。等一会儿再试，或减少搜索次数。`;
        }
        if (/ECONNREFUSED|fetch failed|socket hang up/i.test(String(error?.message || ''))) {
          return '网页搜索失败：本地桥未运行。先调用 workbuddy_bridge（action=start），再重试。';
        }
        throw new Error(`网页搜索失败：${error?.message || error}`, { cause: error });
      }
      const results = Array.isArray(result?.results) ? result.results : [];
      if (!results.length) return `WorkBuddy 没有搜到与「${query}」相关的结果。换个关键词或英文关键词再试。`;
      const lines = [`WorkBuddy 网页搜索（${result.provider || 'workbuddy'}）：${results.length} 条`];
      results.forEach((item, index) => {
        lines.push(`${index + 1}. ${item.title || item.url}`);
        lines.push(`   ${item.url}`);
        if (item.snippet) lines.push(`   ${item.snippet}`);
      });
      return lines.join('\n');
    },
  });

  /*
   * 视频生成工具（Miora）。
   *
   * 视频是**高积分计费**能力，而且上游是异步任务：提交只返回任务 id，
   * 生成可能持续几分钟。所以拆成 submit / status 两个工具，避免一次工具调用
   * 阻塞十几分钟；同时用文案明确“同一需求不要重复提交”，防止 agent 自动重试
   * 造成重复扣费。
   */
  const videoSubmitTool = textTool({
    name: 'workbuddy_generate_video',
    description:
      '用 WorkBuddy 的 Miora 生成视频：支持文生视频、首帧（可选尾帧）生视频、参考图生视频。'
      + '这是高积分计费操作，**只在用户明确要求生成视频时调用**；同一需求只提交一次。'
      + '提交是异步的：本工具返回任务 id，之后用 workbuddy_video_status 查询；'
      + '不要因为等待时间长就重复提交（会重复扣费）。'
      + '图片输入（first_frame / last_frame / references[]）请**传字符串**：'
      + '本地绝对路径、公网 https URL、data URI 或 miora fileKey。'
      + '如果上游返回了 fileKey，后续图生视频优先复用它（不必重新上传）。'
      + '多张图以 base64 内联时合计受桥请求体限制（默认 32 MB）；超了会提示改用 fileKey/URL。'
      + '参数会严格校验：拼错的键（如 size / image）会直接返回 400，而不是被忽略后按文生视频计费。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '视频描述；文生视频/参考图必填，首尾帧模式可选（描述运动与镜头）' },
        mode: { type: 'string', enum: ['text', 'frame', 'reference'], description: '不传时按输入自动推断' },
        first_frame: {
          type: 'string',
          description: '起始帧（字符串）：绝对本地路径 / 公网 https URL / data URI / miora fileKey',
        },
        last_frame: { type: 'string', description: '结束帧（可选，字符串），格式同 first_frame' },
        references: {
          type: 'array',
          items: { type: 'string' },
          description: '参考图（字符串数组，一张或多张），格式同 first_frame',
        },
        duration: { type: 'integer', minimum: 1, description: '目标时长（正整数秒）。本次实测支持 4–15 秒，3 秒会被上游拒绝' },
        resolution: { type: 'string', description: '分辨率。本次实测支持 768P / 2K（大小写不敏感），720p 会被上游拒绝' },
        aspect_ratio: { type: 'string', description: '画幅，如 16:9 / 9:16 / 1:1' },
        save_to: {
          type: 'string',
          description: '可选：绝对路径（目录或完整文件名）。上游同步完成时直接落盘并返回文件路径；'
            + '异步任务仍用 workbuddy_video_status 的 save_to 下载',
        },
      },
      additionalProperties: false,
    },
    timeoutMs: 410_000,
    async execute(args, exec) {
      /*
       * 先把图片输入归一化。这一步**在调用桥之前**做，且失败就直接返回说明：
       * 原先用 `typeof === 'string'` 静默过滤，模型把 first_frame 写成
       * `{path: …}` 时图片被丢掉，请求退化成文生视频却照样计费。
       */
      let firstFrame;
      let lastFrame;
      let references;
      try {
        firstFrame = args?.first_frame === undefined || args.first_frame === null
          ? ''
          : imageInputString(args.first_frame, 'first_frame');
        lastFrame = args?.last_frame === undefined || args.last_frame === null
          ? ''
          : imageInputString(args.last_frame, 'last_frame');
        references = imageInputList(args?.references, 'references');
      } catch (error) {
        return `视频参数无法识别，没有提交（未计费）：${error.message}
修法：图片输入统一用字符串（本地绝对路径 / 公网 https URL / data URI / miora fileKey），然后原样重试本次提交。`;
      }
      if (args?.prompt !== undefined && args?.prompt !== null && typeof args.prompt !== 'string') {
        return '视频 prompt 必须是字符串；这次没有提交（未计费）。';
      }
      let video;
      try {
        video = await client.videoSubmit({
          prompt: typeof args?.prompt === 'string' ? args.prompt : '',
          // 显式给了但类型不对时**透传给桥**，让桥的严格校验报 400；
          // 这里如果按 typeof 过滤，会把“resolution: 1080”静默变成默认分辨率。
          mode: args?.mode ?? '',
          firstFrame,
          lastFrame,
          references,
          duration: args?.duration,
          resolution: args?.resolution ?? '',
          aspectRatio: args?.aspect_ratio ?? '',
          signal: exec?.signal,
        });
      } catch (error) {
        return mediaFailureText(error, { action: 'submit', label: '视频' });
      }
      const summary = `任务：${video.id}；状态：${video.status}（上游：${video.upstream_status || '-'}）；`
        + `模式：${video.mode || '-'}`
        + `${video.seconds ? `；时长：${video.seconds}s` : ''}`
        + `${video.resolution ? `；分辨率：${video.resolution}` : ''}`
        + `${video.aspect_ratio ? `；画幅：${video.aspect_ratio}` : ''}`
        + `${video.model ? `；模型：${video.model}` : ''}`;
      /*
       * 上游可能同步完成（mode=sync）：结果/失败原因就在这次响应里，按 id 再查
       * 只会得到 INVALID_TASK_ID_FOR_SYNC_MODE。这类终态必须在这里讲清楚，
       * 不能再说“已提交，稍后查询”。
       */
      if (video.status === 'completed') {
        const urls = Array.isArray(video.output?.urls) ? video.output.urls : [];
        const lines = [
          video.sync ? '视频已生成（上游同步返回完成）。' : '视频已生成（上游返回完成）。',
          summary,
          '本次提交按 WorkBuddy 账号积分计费（以余额为准）。',
        ];
        if (urls.length) {
          lines.push(await describeArtifacts({
            urls, kind: 'video', id: video.id, saveTo: args?.save_to, mimeType: mediaMimeType(video.result_files),
            signal: exec?.signal,
          }));
        } else if (video.sync) {
          lines.push('上游同步标记完成，但没有返回可下载的产物地址；这个任务按 id 查不到更多信息。'
            + '不要再按 id 重查；需要产物请向用户确认后重新生成（会再次计费）。');
        } else {
          lines.push('上游标记完成，但这次响应没有可下载的产物地址。稍后可用 workbuddy_video_status 再查一次（查询不计费）。');
        }
        lines.push('同一需求不要重复生成（会再次计费）。');
        return lines.join('\n');
      }
      if (video.status === 'failed' || video.status === 'cancelled') {
        const lines = [
          video.status === 'cancelled'
            ? (video.sync ? '视频任务已取消（上游同步返回）。' : '视频任务已取消。')
            : (video.sync ? '视频生成失败（上游同步返回失败）。' : '视频生成失败。'),
          summary,
          `原因：${video.error?.message || '上游未给失败原因'}`,
          '本次没有可交付产物。不要原样重提；先和用户确认是否调整参数/内容，再决定是否重新生成（会再次计费）。',
        ];
        return lines.join('\n');
      }
      const lines = [
        `已提交视频任务：${video.id}`,
        summary,
        '提交成功即按 WorkBuddy 账号积分计费。同一需求不要再提交一次。',
        `生成是异步的，稍后用 workbuddy_video_status 查询（id=${video.id}，可一次代等最多 120 秒）；completed 后把返回的 URL 交给用户。`,
      ];
      if (args?.save_to) {
        lines.push('本次 save_to 只对“提交时已同步完成”的产物生效；异步任务完成后再查状态时请再传一次 save_to。');
      }
      return lines.join('\n');
    },
  });

  const videoStatusTool = textTool({
    name: 'workbuddy_video_status',
    description:
      '查询 workbuddy_generate_video 提交的视频任务状态。'
      + '默认会在本工具里等待最多 20 秒、可用 wait_seconds 最高 120 秒（桥代轮询），通常能直接拿到 completed；'
      + 'queued/in_progress 时告诉用户还在生成，稍后再查，**不要重新提交**；'
      + 'completed 时返回有时效的下载 URL；failed/cancelled 时返回失败原因。'
      + '产物是**会过期**的签名 URL：要交付给用户时请传 save_to（绝对路径，目录或文件），'
      + '工具会把视频下载到本地并返回真实文件路径 —— 否则链接过期后只能重新生成（再扣一次积分）。'
      + '一次调用最多保存前 4 个产物，其余仍返回 URL。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '提交视频时返回的任务 id（upstreamTaskId）' },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: 120,
          description: '在本工具内等待多少秒再返回（0 = 立即返回；默认 20，最大 120；'
            + '内部按桥的 60 秒一段轮询，视频通常一次就能等到终态）',
        },
        save_to: {
          type: 'string',
          description: '可选：绝对路径（目录或完整文件名）。给定时把产物下载到本地并返回文件路径，'
            + '目录会自动创建；不给则默认保存到工作区的 workbuddy-artifacts/ 目录。',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    // 查询最多等 180 秒（60+60 两段 + 查询余量），落盘再预留 120 秒。
    timeoutMs: 330_000,
    async execute(args, exec) {
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (!id) throw new Error('id 不能为空：请传 workbuddy_generate_video 返回的任务 id');
      const waitSeconds = clampWaitSeconds(args?.wait_seconds);
      let video;
      try {
        video = await waitForMediaStatus(
          (taskId, options) => client.videoStatus(taskId, options),
          id,
          waitSeconds,
          exec?.signal,
        );
      } catch (error) {
        return mediaFailureText(error, { action: 'status', label: '视频' });
      }
      const lines = [
        `任务 ${id}：${video.status}（上游：${video.upstream_status || '-'}）`,
        `模式：${video.mode || '-'}${video.seconds ? `；时长：${video.seconds}s` : ''}`
          + `${video.resolution ? `；分辨率：${video.resolution}` : ''}`
          + `${video.aspect_ratio ? `；画幅：${video.aspect_ratio}` : ''}`,
      ];
      if (video.created_at) {
        lines.push(`提交时间：${new Date(video.created_at * 1000).toISOString()}`);
      }
      if (video.status === 'completed') {
        const urls = Array.isArray(video.output?.urls) ? video.output.urls : [];
        if (urls.length) {
          lines.push(await describeArtifacts({
            urls, kind: 'video', id, saveTo: args?.save_to, mimeType: mediaMimeType(video.result_files),
            signal: exec?.signal,
          }));
        } else if (video.sync) {
          lines.push('上游同步标记完成，但没有返回产物地址。同步任务按 id 查不到更多信息；'
            + '不要再重查，需要产物请向用户确认后重新生成（会再次计费）。');
        } else {
          lines.push('上游标记完成，但没有返回产物 URL。稍后再查一次，或到 WorkBuddy 客户端查看该任务。');
        }
      } else if (video.sync_result_unavailable
        || /INVALID_TASK_ID_FOR_SYNC_MODE/i.test(video.error?.message || '')) {
        lines.push('这次查询没有拿到结果：该任务在上游是**同步完成**的，结果只出现在提交响应里，'
          + '桥的短期缓存已不包含它（过期、重启，或当前不是提交时的账号）。'
          + '如果刚切换过账号，切回提交时的账号再查；不要把它当成普通失败反复重提，'
          + '需要产物时请向用户确认后重新生成（会再次计费）。');
      } else if (video.status === 'failed' || video.status === 'cancelled') {
        lines.push(video.status === 'cancelled'
          ? '任务已取消（不是生成失败）：没有产物。'
          : `任务未成功：${video.error?.message || '上游未给失败原因'}`);
        if (video.sync) lines.push('（该任务是上游同步完成的，结果来自提交缓存。）');
        lines.push('不要直接重复提交；先确认失败原因/用户意愿，必要时再生成。');
      } else {
        lines.push(waitSeconds > 0
          ? `仍在生成（本次最多等待约 ${waitSeconds} 秒）。稍后再调用本工具查询；不要重新提交，否则会重复计费。`
          : '仍在生成。稍后再调用本工具查询；不要重新提交，否则会重复计费。');
      }
      return lines.join('\n');
    },
  });

  /*
   * 图片生成工具（Miora）。
   *
   * 与视频同一套纪律：提交只拿任务 id、不阻塞等出图；文案明确高积分计费且
   * 禁止同一需求重复提交（会重复扣费）。
   */
  const imageSubmitTool = textTool({
    name: 'workbuddy_generate_image',
    description:
      '用 WorkBuddy 的 Miora 生成图片：只给 prompt 是文生图；同时给 images[] 就是图生图（按指令改图）。'
      + '这是高积分计费操作，**只在用户明确要求生成/修改图片时调用**；同一需求只提交一次。'
      + '提交是异步的：本工具返回任务 id，之后用 workbuddy_image_status 查询；'
      + '不要因为等待时间长就重复提交（会重复扣费）。'
      + '图片输入请**传字符串**：本地绝对路径、公网 https URL、data URI 或 miora fileKey。'
      + '如果上游返回了 fileKey，后续改图优先复用它（不必重新上传）。'
      + '多张图以 base64 内联时合计受桥请求体限制（默认 32 MB）；超了会提示改用 fileKey/URL。'
      + '参数会严格校验：拼错的键（如 aspect_ratio / width）会直接返回 400，而不是被忽略。',
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: '图片描述（文生图）或修改指令（图生图）。必填' },
        images: {
          type: 'array',
          items: { type: 'string' },
          description: '参考图字符串数组（给了就是图生图）：绝对本地路径 / 公网 https URL / data URI / miora fileKey，每张 ≤ 20 MB',
        },
        size: { type: 'string', description: '输出尺寸 WIDTHxHEIGHT，如 1024x1024；不传用模型默认' },
        quality: { type: 'string', description: '文生图的质量档（如 standard / hd），图生图忽略' },
        save_to: {
          type: 'string',
          description: '可选：绝对路径（目录或完整文件名）。上游同步完成时直接落盘并返回文件路径；'
            + '异步任务仍用 workbuddy_image_status 的 save_to 下载',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    timeoutMs: 410_000,
    async execute(args, exec) {
      /*
       * 与视频同一道防线：图片输入认不出来时**不要提交**。
       * 原先非字符串项被静默过滤，模型传 `images: [{url: …}]` 时会变成
       * `images: []` → 请求退化成文生图 → 图没带上但照常计费。
       */
      let images;
      try {
        images = imageInputList(args?.images, 'images');
      } catch (error) {
        return `图片参数无法识别，没有提交（未计费）：${error.message}
修法：images[] 每项都用字符串（本地绝对路径 / 公网 https URL / data URI / miora fileKey），然后原样重试本次提交。`;
      }
      if (args?.prompt !== undefined && args?.prompt !== null && typeof args.prompt !== 'string') {
        return '图片 prompt 必须是字符串；这次没有提交（未计费）。';
      }
      const mode = images.length ? 'edit' : 'generate';
      let image;
      try {
        image = await client.imageSubmit({
          prompt: typeof args?.prompt === 'string' ? args.prompt : '',
          images,
          // 同视频：类型不对的值交给桥报 400，不能静默忽略后按默认尺寸生成。
          size: args?.size ?? '',
          quality: args?.quality ?? '',
          mode,
          signal: exec?.signal,
        });
      } catch (error) {
        return mediaFailureText(error, { action: 'submit', label: '图片' });
      }
      const summary = `任务：${image.id}；状态：${image.status}（上游：${image.upstream_status || '-'}）；`
        + `模式：${image.mode || mode}`
        + `${image.size ? `；尺寸：${image.size}` : ''}${image.model ? `；模型：${image.model}` : ''}`;
      /*
       * 图片实测经常走 `mode:"sync"`：结果（或失败原因）就在这次提交响应里，
       * 按 id 再查只会得到 INVALID_TASK_ID_FOR_SYNC_MODE。终态必须当场讲清楚。
       */
      if (image.status === 'completed') {
        const urls = Array.isArray(image.output?.urls) ? image.output.urls : [];
        const lines = [
          image.sync ? '图片已生成（上游同步返回完成）。' : '图片已生成（上游返回完成）。',
          summary,
          '本次提交按 WorkBuddy 账号积分计费（以余额为准）。',
        ];
        if (urls.length) {
          lines.push(await describeArtifacts({
            urls, kind: 'image', id: image.id, saveTo: args?.save_to, mimeType: mediaMimeType(image.result_files),
            signal: exec?.signal,
          }));
        } else if (image.sync) {
          lines.push('上游同步标记完成，但没有返回可下载的产物地址；这个任务按 id 查不到更多信息。'
            + '不要再按 id 重查；需要产物请向用户确认后重新生成（会再次计费）。');
        } else {
          lines.push('上游标记完成，但这次响应没有可下载的产物地址。稍后可用 workbuddy_image_status 再查一次（查询不计费）。');
        }
        const keys = fileKeyLine(image.result_files, 'image');
        if (keys) lines.push(keys);
        lines.push('同一需求不要重复生成（会再次计费）。');
        return lines.join('\n');
      }
      if (image.status === 'failed' || image.status === 'cancelled') {
        const lines = [
          image.status === 'cancelled'
            ? (image.sync ? '图片任务已取消（上游同步返回）。' : '图片任务已取消。')
            : (image.sync ? '图片生成失败（上游同步返回失败）。' : '图片生成失败。'),
          summary,
          `原因：${image.error?.message || '上游未给失败原因'}`,
          '本次没有可交付产物。不要原样重提；先和用户确认是否调整提示词/参考图，再决定是否重新生成（会再次计费）。',
        ];
        const keys = fileKeyLine(image.result_files, 'image');
        if (keys) lines.push(keys);
        return lines.join('\n');
      }
      const lines = [
        `已提交图片任务：${image.id}`,
        summary,
        '提交成功即按 WorkBuddy 账号积分计费。同一需求不要再提交一次。',
        `生成是异步的，稍后用 workbuddy_image_status 查询（id=${image.id}，可一次代等最多 120 秒）；completed 后把返回的 URL 交给用户。`,
      ];
      if (args?.save_to) {
        lines.push('本次 save_to 只对“提交时已同步完成”的产物生效；异步任务完成后再查状态时请再传一次 save_to。');
      }
      return lines.join('\n');
    },
  });

  const imageStatusTool = textTool({
    name: 'workbuddy_image_status',
    description:
      '查询 workbuddy_generate_image 提交的图片任务状态。'
      + '默认会在本工具里等待最多 20 秒、可用 wait_seconds 最高 120 秒（桥代轮询），通常能直接拿到 completed；'
      + 'queued/in_progress 时告诉用户还在生成，稍后再查，**不要重新提交**；'
      + 'completed 时返回有时效的下载 URL；failed/cancelled 时返回失败原因。'
      + '产物是**会过期**的签名 URL：要交付给用户时请传 save_to（绝对路径，目录或文件），'
      + '工具会把图片下载到本地并返回真实文件路径 —— 否则链接过期后只能重新生成（再扣一次积分）。'
      + '一次调用最多保存前 4 个产物，其余仍返回 URL。',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: '提交图片时返回的任务 id（upstreamTaskId）' },
        wait_seconds: {
          type: 'integer',
          minimum: 0,
          maximum: 120,
          description: '在本工具内等待多少秒再返回（0 = 立即返回；默认 20，最大 120；'
            + '内部按桥的 60 秒一段轮询）',
        },
        save_to: {
          type: 'string',
          description: '可选：绝对路径（目录或完整文件名）。给定时把产物下载到本地并返回文件路径，'
            + '目录会自动创建；不给则默认保存到工作区的 workbuddy-artifacts/ 目录。',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
    // 查询最多等 180 秒（60+60 两段 + 查询余量），落盘再预留 120 秒。
    timeoutMs: 330_000,
    async execute(args, exec) {
      const id = typeof args?.id === 'string' ? args.id.trim() : '';
      if (!id) throw new Error('id 不能为空：请传 workbuddy_generate_image 返回的任务 id');
      const waitSeconds = clampWaitSeconds(args?.wait_seconds);
      let image;
      try {
        image = await waitForMediaStatus(
          (taskId, options) => client.imageStatus(taskId, options),
          id,
          waitSeconds,
          exec?.signal,
        );
      } catch (error) {
        return mediaFailureText(error, { action: 'status', label: '图片' });
      }
      const lines = [
        `任务 ${id}：${image.status}（上游：${image.upstream_status || '-'}）`,
        `模式：${image.mode || '-'}${image.size ? `；尺寸：${image.size}` : ''}`
          + `${image.quality ? `；质量：${image.quality}` : ''}`,
      ];
      if (image.created_at) lines.push(`提交时间：${new Date(image.created_at * 1000).toISOString()}`);
      if (image.status === 'completed') {
        const urls = Array.isArray(image.output?.urls) ? image.output.urls : [];
        if (urls.length) {
          lines.push(await describeArtifacts({
            urls, kind: 'image', id, saveTo: args?.save_to, mimeType: mediaMimeType(image.result_files),
            signal: exec?.signal,
          }));
        } else if (image.sync) {
          lines.push('上游同步标记完成，但没有返回产物地址。同步任务按 id 查不到更多信息；'
            + '不要再重查，需要产物请向用户确认后重新生成（会再次计费）。');
        } else {
          lines.push('上游标记完成，但没有返回产物 URL。稍后再查一次，或到 WorkBuddy 客户端查看该任务。');
        }
        const keys = fileKeyLine(image.result_files, 'image');
        if (keys) lines.push(keys);
      } else if (image.sync_result_unavailable
        || /INVALID_TASK_ID_FOR_SYNC_MODE/i.test(image.error?.message || '')) {
        lines.push('这次查询没有拿到结果：该任务在上游是**同步完成**的，结果只出现在提交响应里，'
          + '桥的短期缓存已不包含它（过期、重启，或当前不是提交时的账号）。'
          + '如果刚切换过账号，切回提交时的账号再查；不要把它当成普通失败反复重提，'
          + '需要产物时请向用户确认后重新生成（会再次计费）。');
      } else if (image.status === 'failed' || image.status === 'cancelled') {
        lines.push(image.status === 'cancelled'
          ? '任务已取消（不是生成失败）：没有产物。'
          : `任务未成功：${image.error?.message || '上游未给失败原因'}`);
        if (image.sync) lines.push('（该任务是上游同步完成的，结果来自提交缓存。）');
        lines.push('不要直接重复提交；先确认失败原因/用户意愿，必要时再生成。');
      } else {
        lines.push(waitSeconds > 0
          ? `仍在生成（本次最多等待约 ${waitSeconds} 秒）。稍后再调用本工具查询；不要重新提交，否则会重复计费。`
          : '仍在生成。稍后再调用本工具查询；不要重新提交，否则会重复计费。');
      }
      return lines.join('\n');
    },
  });

  const bridgeTool = textTool({
    name: 'workbuddy_bridge',
    description:
      '管理本机 WorkBuddy 的本地桥进程：status 查看、start 拉起（已运行则复用）、stop 停止、restart 重启。'
      + '模型报「本地桥不可用 / ECONNREFUSED」时用 restart。'
      + 'action=console 则确保数据控制台在运行并返回它的地址（看逐条请求 / 趋势图 / CSV 用那个页面）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'start', 'stop', 'restart', 'console'], description: '要执行的动作，默认 status' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    timeoutMs: 60_000,
    async execute(args, exec) {
      const action = String(args?.action || 'status');
      if (action === 'console') {
        const result = await consoleSupervisor.ensure({ signal: exec?.signal });
        if (!result.ok) return `控制台启动失败：${result.error}`;
        const probe = await consoleSupervisor.probe({ cached: false });
        return `控制台已就绪：${consoleSupervisor.url}${result.reused ? '（复用已在运行的实例）' : '（本次新拉起）'}\n状态：${probe.state}`
          + '\n逐条请求、趋势图、CSV 导出、账号切换、签到与诊断都在这个页面上。';
      }
      if (action === 'status') {
        const probe = await supervisor.probe(exec?.signal);
        if (probe.state === 'running') {
          return `桥运行中：pid ${probe.health.pid}，已运行 ${humanDuration(probe.health.uptimeMs)}，地址 ${supervisor.baseUrl}/v1`;
        }
        return `桥未运行（${probe.state}）：${probe.error || ''}`;
      }
      if (action === 'stop') {
        const result = await supervisor.stop(exec?.signal);
        onBridgeChanged({ warmup: false });
        return result.ok ? (result.stopped ? '已停止桥。' : '桥本来就没在运行。') : `停止失败：${result.error}`;
      }
      if (action === 'restart') {
        syncBridgeAccountConfig();
        // agent / 用户显式发起的启动/重启：即使 autoStart=false 也允许（manual）
        const result = await supervisor.ensure({ restart: true, signal: exec?.signal, manual: true });
        onBridgeChanged({ warmup: result.ok });
        return result.ok ? `桥已重启：pid ${result.health?.pid}，地址 ${supervisor.baseUrl}/v1` : `重启失败：${result.error}`;
      }
      syncBridgeAccountConfig();
      const result = await supervisor.ensure({ signal: exec?.signal, manual: true });
      onBridgeChanged({ warmup: result.ok });
      return result.ok
        ? `桥已就绪${result.reused ? '（复用已在运行的实例）' : '（新拉起）'}：pid ${result.health?.pid}，地址 ${supervisor.baseUrl}/v1`
        : `启动失败：${result.error}`;
    },
  });

  /**
   * WorkBuddy 对话导入。
   *
   * 为什么单独做一个工具：两边的会话格式完全不互通（WorkBuddy 是单层
   * `{type:"message",role,content[]}` 的 jsonl；dsh 是**多帧 zstd** 的
   * `session.v4.jsonl.zstd`，事件类型是 `user/message` / `assistant/message` /
   * `tool/call` 这一套）。转换逻辑在 `workbuddy-import.mjs` 里，这里只做入口。
   */
  const importTool = textTool({
    name: 'workbuddy_import',
    description:
      '把本机 WorkBuddy 的历史对话导入 dsh，让它们在 dsh 的会话列表里可见、可继续。'
      + 'action=list 先盘点（不写盘）：列出每个会话的标题 / 消息数 / 工作目录 / 是否已导入；'
      + 'action=import 执行导入（默认跳过已存在的；dryRun=true 只统计不落盘）。'
      + '导入的是对话内容，不含项目代码和运行环境。写完后需要重启 dsh 才能在会话列表里看到。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'import', 'merge'],
          description: 'list=只盘点不写盘；import=执行导入；merge=合并重复的会话目录。',
        },
        sessionIds: {
          type: 'array',
          items: { type: 'string' },
          description: '只处理这些会话 id（不传=全部）。跨客户端同 id 请改用 keys。',
        },
        keys: {
          type: 'array',
          items: { type: 'string' },
          description: '只处理这些会话，格式 "clientId:sessionId"（如 workbuddy:abc）。存在时优先于 sessionIds；空数组=不导任何会话。',
        },
        clientId: {
          type: 'string',
          description: '只处理这个客户端的会话（workbuddy / workbuddy-ai / qoder / codex）。',
        },
        userId: {
          type: 'string',
          description: '只处理这个账号（WorkBuddy 的 user_id）的会话。',
        },
        cwd: {
          type: 'string',
          description: '只处理这个工作目录下的会话（如 E:/workbuddy-to-dsh）。',
        },
        minMsgs: {
          type: 'number',
          description: '少于此消息数的会话忽略（默认 1，用于过滤空会话）。',
        },
        force: {
          type: 'boolean',
          description: '覆盖已存在的同名会话（默认 false）。',
        },
        dryRun: {
          type: 'boolean',
          description: 'import 时只统计不落盘（默认 false）。',
        },
      },
      required: ['action'],
      additionalProperties: false,
    },
    timeoutMs: 300_000,
    async execute(args) {
      const action = String(args?.action || 'list');
      const sessionIds = Array.isArray(args?.sessionIds) ? args.sessionIds.map(String) : undefined;
      const keys = Array.isArray(args?.keys) ? args.keys.map(String) : undefined;
      const cwd = args?.cwd ? String(args.cwd) : undefined;
      const minMsgs = Number.isFinite(Number(args?.minMsgs)) ? Number(args.minMsgs) : 1;

      if (action === 'list') {
        const list = await listWorkBuddySessionsAsync({ minMsgs });
        if (!list.length) {
          return '没有找到 WorkBuddy 会话。确认本机装过 WorkBuddy 并且有历史对话'
            + `（数据目录：${WB_PROJECTS}）。`;
        }
        const already = list.filter((x) => x.exists).length;
        const lines = [
          `共 ${list.length} 个会话，其中 ${already} 个已导入过，${list.length - already} 个可导入。`,
          '',
          '按工作目录分组：',
        ];
        const groups = new Map();
        for (const s of list) {
          const key = s.cwd || '(未知)';
          if (!groups.has(key)) groups.set(key, []);
          groups.get(key).push(s);
        }
        for (const [key, arr] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
          const total = arr.reduce((n, x) => n + x.msgs, 0);
          lines.push(`  ${key}  —— ${arr.length} 个会话 / ${total} 条消息`);
          for (const s of arr.slice(0, 3)) {
            lines.push(`      ${s.exists ? '[已导入] ' : ''}${(s.title || '(无标题)').slice(0, 50)}  (${s.msgs} 条)`);
          }
          if (arr.length > 3) lines.push(`      …还有 ${arr.length - 3} 个`);
        }
        lines.push('');
        lines.push('要导入的话用 action=import，可用 cwd 或 sessionIds 限定范围。');
        return lines.join('\n');
      }

      if (action === 'import') {
        const result = await importSessionsAsync({
          keys,
          sessionIds,
          clientId: args?.clientId ? String(args.clientId) : undefined,
          userId: args?.userId ? String(args.userId) : undefined,
          cwd,
          minMsgs,
          force: Boolean(args?.force),
          dryRun: Boolean(args?.dryRun),
        });
        const verb = args?.dryRun ? '可导入' : '已导入';
        const lines = [
          `${args?.dryRun ? '[试运行] ' : ''}扫描 ${result.scanned} 个会话：${verb} ${result.imported}，`
          + `跳过 ${result.skipped}（已存在），失败 ${result.failed}，共 ${result.msgs} 条消息。`,
        ];
        if (result.failed) {
          lines.push('');
          lines.push('失败的：');
          for (const it of result.items.filter((x) => x.status === 'failed').slice(0, 5)) {
            lines.push(`  ${it.sessionId}: ${it.error}`);
          }
        }
        if (!args?.dryRun && result.imported) {
          lines.push('');
          lines.push('**重启 dsh 之后**，这些会话才会出现在会话列表里。');
        }
        return lines.join('\n');
      }

      if (action === 'merge') {
        const result = mergeDuplicateSessionDirs({ dryRun: Boolean(args?.dryRun) });
        if (!result.groups.length) {
          return '没有发现重复的会话目录（每个工作目录只对应一个文件夹）。';
        }
        const lines = [
          `${args?.dryRun ? '[试运行] ' : ''}发现 ${result.groups.length} 组重复目录：`,
        ];
        for (const g of result.groups) {
          lines.push('');
          lines.push(`  保留：${g.target}（${g.targetSessions} 个会话）`);
          for (const s of g.sources) {
            /*
             * 按 merge.mjs 现在的 action 枚举渲染（旧代码只认 remove-empty 与已不存在的
             * rename，隔离/跳过全被显示成「移入」）：
             *   move / quarantine / skip-invalid / skip-error / skip-nonempty / remove-empty
             */
            let what;
            if (s.action === 'remove-empty') what = '空目录，删除';
            else if (s.action === 'skip-nonempty') what = '目录里还有其它文件，保留不动';
            else if (s.action === 'quarantine') what = `会话 ${s.session} 同 id 冲突，已隔离到 ${s.to}`;
            else if (s.action === 'skip-invalid' || s.action === 'skip-error') {
              what = `会话 ${s.session || '(整组)'} 已跳过（${s.reason || '不满足合并条件'}）`;
            } else if (s.action === 'move') what = `会话 ${s.session} 移入`;
            else what = `会话 ${s.session || '?'}（${s.action}）`;
            lines.push(`  合并：${s.name} → ${what}`);
          }
        }
        if (!args?.dryRun) {
          lines.push('');
          lines.push(
            `合计：移动 ${result.moved}，隔离 ${result.quarantined ?? 0}，跳过 ${result.skipped ?? 0}，`
            + `重命名 ${result.renamed ?? 0}，删除空目录 ${result.removed}。`,
          );
          lines.push('**重启 dsh 之后**会话列表才会更新。');
        }
        return lines.join('\n');
      }

      return `未知 action：${action}（支持 list / import / merge）`;
    },
  });

  return [
    statusTool, modelsTool, usageTool, checkinTool, webSearchTool,
    videoSubmitTool, videoStatusTool, imageSubmitTool, imageStatusTool, bridgeTool,
    importTool,
  ];
}
