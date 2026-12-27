/**
 * 桥的生命周期与 HTTP 客户端 —— 插件宿主端的底座。
 *
 * 设计约束（与项目 README 的「保留独立桥进程」一致）：
 *   1. 桥仍是**独立进程**，插件只负责「复用已在跑的 / 没跑就拉起 / 需要时停掉」。
 *   2. 因此控制台、`bridge\start-bridge.cmd`、其它 OpenAI 客户端都不受影响：
 *      它们看到的是同一个 127.0.0.1:8790。
 *   3. 桥的 stdout/stderr 重定向到 `bridge/bridge.log`，与控制台的日志面板同源。
 *
 * 本模块不 import 任何 dsh API，可被单元测试独立驱动。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, openSync, closeSync, readSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve as resolvePath, sep } from 'node:path';
import { LOG_MAX_BYTES as BRIDGE_LOG_MAX_BYTES, rotateLogIfNeeded } from '../vendor/lib/log-rotate.mjs';
import { resolveStableNode } from '../vendor/lib/node-runtime.mjs';

/** 默认的桥脚本相对项目根的位置。 */
export const BRIDGE_SCRIPT_REL = join('bridge', 'workbuddy-bridge.mjs');

/**
 * 桥源码的内容指纹（与桥 `/health.build` 同一算法）。
 *
 * 升级只换磁盘脚本，不会杀已经在跑的后台桥进程。没有这道比对，用户升级后
 * 会继续被**旧代码**服务：目录/思考档位/换号跟随全是旧的，而版本号看起来
 * 已经是最新（issue #5 的六档位、issue #6 的换号失效都是这个形态）。
 */
export function bridgeBuildHash(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 16);
  } catch {
    return '';
  }
}

/*
 * 桥日志滚动上限与控制台同一口径，实现集中在 vendor/lib/log-rotate.mjs。
 * 这里保留具名导出，调用点与 log-rotation.test.mjs 不需要改。
 */
export { BRIDGE_LOG_MAX_BYTES, rotateLogIfNeeded };
/** 默认的桥日志相对项目根的位置（与控制台共用）。 */
export const BRIDGE_LOG_REL = join('bridge', 'bridge.log');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 拼鉴权头。桥侧 LOCAL_TOKEN 为空时不发头（等价于关闭本地令牌）。 */
export function authHeaders(token) {
  return token ? { authorization: `Bearer ${token}` } : {};
}

/**
 * 一个桥进程的 HTTP 客户端。
 *
 * 所有方法都显式接收 `signal`，并保证超时——控制台曾经的坑是「/health 等上游
 * 导致 4 秒探测超时被误判为桥未运行」，这里的默认超时同样取短值。
 */
export class BridgeClient {
  /**
   * @param {{ baseUrl: string, token?: string, timeoutMs?: number }} options
   */
  constructor({ baseUrl, token = '', timeoutMs = 8000 }) {
    this.baseUrl = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.timeoutMs = timeoutMs;
  }

  get url() {
    return this.baseUrl;
  }

  async #fetch(pathname, { method = 'GET', body, signal, timeoutMs } = {}) {
    const ac = new AbortController();
    // 显式传 0 表示「不设超时」（chat 的流式响应不能有整体超时），
    // 注意不能用 `??`：0 是合法值，会被 ?? 保留下来变成「立刻超时」。
    const budget = timeoutMs ?? this.timeoutMs;
    /*
     * ⚠️ 超时与调用方取消**必须活到响应体读完为止**，不能在拿到响应头时就摘掉。
     *
     * `fetch()` 一旦 resolve，AbortSignal 依然控制着**响应体流**的读取 —— 取消
     * 一个正在流式返回的请求，靠的正是这个 signal。原先 `finally` 在 fetch 解决
     * 的瞬间就 `removeEventListener` 并清掉定时器，于是：
     *
     *   - 调用方 abort（dsh 里点「停止」/ 上层取消）**再也传不进那个流**；
     *   - 本机继续把上游整段回答读完，只为了把结果丢掉 —— 白烧额度与并发。
     *
     * 实测（假上游 100 帧 × 60ms，400ms 处 abort）：
     *   现状        → read 循环 5 秒仍未结束，abort 后上游又写了 93 帧，且跑完了整条流
     *   保留监听    → read 2ms 结束，上游残余 0 帧，socket 5ms 内关闭
     *
     * 真实链路实测（真实桥 + 真实上游，1.5s 处 abort）：abort 后生成器**又跑了
     * 9477ms**、期间仍收到 4447 字，最后以 `max-tokens` 收尾（把「用户取消」
     * 报成了「输出超限」）。
     *
     * 所以清理动作挂到**响应体结束**（正常读完 / 被取消 / 出错）上，而不是挂在
     * 「拿到响应头」上。用一个把 `pull`/`cancel` 都接住的 `ReadableStream` 包一层，
     * 三种出口都能清理，且背压语义不变。
     */
    const cleanup = [];
    const runCleanup = () => { while (cleanup.length) { try { cleanup.pop()(); } catch { /* 忽略 */ } } };
    const onAbort = () => ac.abort(signal?.reason);
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
      cleanup.push(() => signal.removeEventListener('abort', onAbort));
      // 进来时就已经取消：让 fetch 走正常的 abort 失败路径，不静默改成别的语义
      if (signal.aborted) ac.abort(signal.reason);
    }
    if (budget > 0) {
      const timer = setTimeout(() => ac.abort(new Error('timeout')), budget);
      cleanup.push(() => clearTimeout(timer));
    }

    let res;
    try {
      res = await fetch(`${this.baseUrl}${pathname}`, {
        method,
        headers: {
          ...authHeaders(this.token),
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: ac.signal,
      });
    } catch (error) {
      runCleanup(); // 连响应头都没拿到：立刻释放监听与定时器
      throw error;
    }

    // 204/205/304 按规范必须无体，`new Response(stream)` 会直接抛；无体响应没有
    // 「读完」这个时机，当场清理即可。
    if (!res.body || res.status === 204 || res.status === 205 || res.status === 304) {
      runCleanup();
      return res;
    }

    /*
     * 重新包一个 Response，让 `.body` / `.text()` / `.json()` 全部走被追踪的流。
     * 只改 `res.body` 不行：`.text()` 读的是 Response 内部的原始流，包装会失效。
     *
     * 三种出口都要清理，缺一个就会漏掉监听或定时器：
     *   ① 读完（done）—— 正常路径；
     *   ② 读出错 —— 上游被掐断 / 调用方 abort / 超时；
     *   ③ cancel —— 消费方主动放弃（例如 adapter 提前退出循环后 reader.cancel()）。
     * 只用 `pipeThrough(new TransformStream({flush,cancel}))` 会漏掉 ②：
     * 源流 error 时 flush 不触发，abort 监听与超时定时器就留在那里了。
     */
    const reader = res.body.getReader();
    try {
      const tracked = new ReadableStream({
        async pull(controller) {
          try {
            const { done, value } = await reader.read();
            if (done) { runCleanup(); controller.close(); return; }
            controller.enqueue(value);
          } catch (error) {
            runCleanup();
            controller.error(error);
          }
        },
        cancel(reason) {
          runCleanup();
          return reader.cancel(reason).catch(() => {});
        },
      });
      return new Response(tracked, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    } catch (error) {
      // 构造 Response 失败（响应状态不合规范等）：源流与监听一并收掉，别泄漏
      runCleanup();
      await reader.cancel(error).catch(() => {});
      throw error;
    }
  }

  async #json(pathname, options) {
    const res = await this.#fetch(pathname, options);
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
    if (!res.ok) {
      const message = parsed?.error?.message || parsed?.msg || parsed?.message || text || `HTTP ${res.status}`;
      const error = new Error(String(message).slice(0, 400));
      error.status = res.status;
      error.payload = parsed;
      // 429 的 Retry-After 在头里，不解析出来工具只能干说“稍后”。
      const retryAfter = Number(res.headers.get('retry-after'));
      if (Number.isFinite(retryAfter) && retryAfter > 0) error.retryAfter = retryAfter;
      throw error;
    }
    return parsed;
  }

  /** `GET /health`。桥未运行时抛错（调用方用 {@link probe} 判活在）。 */
  health(signal) {
    return this.#json('/health', { signal, timeoutMs: 4000 });
  }

  /** `GET /v1/identity`：极轻的「现在是谁」，用于账号切换即时刷新（不抓目录）。 */
  accountIdentity(signal) {
    return this.#json('/v1/identity', { signal, timeoutMs: 4000 });
  }

  /** `GET /`：仅用于确认端口上跑的确实是 workbuddy-bridge。 */
  identity(signal) {
    return this.#json('/', { signal, timeoutMs: 4000 });
  }

  /**
   * `GET /v1/models`。
   * @param {{ all?: boolean, refresh?: boolean, signal?: AbortSignal }} [options]
   */
  models({ all = true, refresh = false, signal } = {}) {
    const qs = new URLSearchParams();
    if (all) qs.set('all', '1');
    if (refresh) qs.set('refresh', '1');
    const suffix = qs.toString() ? `?${qs}` : '';
    return this.#json(`/v1/models${suffix}`, { signal, timeoutMs: refresh ? 60000 : 15000 });
  }

  usage({ days = 7, hours = false, signal } = {}) {
    return this.#json(`/v1/usage?days=${days}${hours ? '&hours=1' : ''}`, { signal });
  }

  /**
   * 输出速度测速（tokens/second）。
   *
   * 这是**唯一一个会花积分**的读接口：每次约 0.01-0.15 积分（三次测量）。
   * 所以它必须由用户显式点名模型触发，绝不在任何轮询路径上自动跑。
   *
   * 超时给 150 秒：三次测量串行 + 每次可能的长首字节；压太紧会让用户看到
   * "测速失败"而不是一个（慢的）真实数字。
   */
  tps(model, { refresh = false, signal } = {}) {
    if (!model) return Promise.reject(new Error('tps: model is required'));
    const qs = new URLSearchParams({ model: String(model) });
    if (refresh) qs.set('refresh', '1');
    return this.#json(`/v1/tps?${qs}`, { signal, timeoutMs: 150_000 });
  }

  clearUsage(signal) {
    return this.#json('/v1/usage', { method: 'DELETE', signal });
  }

  requests({ limit = 50, signal } = {}) {
    return this.#json(`/v1/requests?limit=${limit}`, { signal });
  }

  /**
   * 每个账号一份余额（面板的「账号旁显示余额」用）。
   *
   * 一次请求拿全部：面板自己循环调 /v1/quota 会有 N 轮往返，
   * 而且"哪个失败了"的口径会和桥不一致。
   */
  quotaAll({ refresh = false, signal } = {}) {
    return this.#json(`/v1/quota/all${refresh ? '?refresh=1' : ''}`, { signal, timeoutMs: 60_000 });
  }

  /** 读取桥侧多号协同池实时配置与活跃并发/派发计数。 */
  poolConfig(signal) {
    return this.#json('/v1/pool/config', { signal, timeoutMs: 5000 });
  }

  /** 热更新桥侧多号协同池配置（无需重启桥）。 */
  setPoolConfig(body, signal) {
    return this.#json('/v1/pool/config', { method: 'POST', body: body || {}, signal, timeoutMs: 5000 });
  }

  quota(signal) {
    return this.#json('/v1/quota', { signal, timeoutMs: 20000 });
  }

  checkin({ claim = false, signal } = {}) {
    return this.#json('/v1/checkin', { method: claim ? 'POST' : 'GET', signal, timeoutMs: 20000 });
  }

  /** 本机所有已登录账号的签到状态（只读；桥侧逐个查上游，慢一点但不多）。 */
  checkinAccounts({ signal } = {}) {
    return this.#json('/v1/checkin/accounts', { signal, timeoutMs: 60000 });
  }

  /**
   * 本机账号的 uid → 昵称（**纯本地**，不解上游）。
   *
   * 与 `checkinAccounts` 的区别：那个为了拿签到状态会逐个打上游，十几秒；
   * 这个只读登录文件并用桥的密钥解开 AtRest 信封，几十毫秒。
   * 面板要"显示账号名"这种场景用这个。
   */
  accountNames({ signal } = {}) {
    return this.#json('/v1/accounts/names', { signal, timeoutMs: 10000 });
  }

  /** 多账号一次性领取（逐个串行，四个账号约十几秒 —— 超时给足）。 */
  checkinAll({ signal } = {}) {
    return this.#json('/v1/checkin/all', { method: 'POST', signal, timeoutMs: 120000 });
  }

  /**
   * `POST /v1/web_search`：WorkBuddy 原生网页搜索（不走 DeepSeek）。
   *
   * @param {{ query: string, maxResults?: number, allowedDomains?: string[], freshness?: string, signal?: AbortSignal }} options
   */
  webSearch({ query, maxResults = 5, allowedDomains, freshness, signal } = {}) {
    const body = { query, max_results: maxResults };
    if (Array.isArray(allowedDomains) && allowedDomains.length) body.allowed_domains = allowedDomains;
    if (freshness) body.freshness = freshness;
    return this.#json('/v1/web_search', {
      method: 'POST',
      body,
      signal,
      // 搜索上游本身是模型侧检索，20s 内没回基本就是网关卡住；给足但不无限等。
      timeoutMs: 45_000,
    });
  }

  /**
   * `POST /v1/videos`：提交 Miora 视频任务（异步，成功即计费）。
   *
   * 超时只覆盖“提交并拿到任务 id”这一段；生成本身不在这里等。
   */
  videoSubmit({ prompt, mode, firstFrame, lastFrame, references, duration, resolution, aspectRatio, signal } = {}) {
    const body = {};
    if (typeof prompt === 'string' && prompt.trim()) body.prompt = prompt.trim();
    if (mode) body.mode = mode;
    if (firstFrame) body.first_frame = firstFrame;
    if (lastFrame) body.last_frame = lastFrame;
    if (Array.isArray(references) && references.length) body.references = references;
    if (duration !== undefined) body.duration = duration;
    if (resolution) body.resolution = resolution;
    if (aspectRatio) body.aspect_ratio = aspectRatio;
    return this.#json('/v1/videos', {
      method: 'POST',
      body,
      signal,
      // 桥侧提交超时 390s（与官方客户端一致）；工具侧略长，避免客户端先放弃。
      timeoutMs: 400_000,
    });
  }

  /** `GET /v1/videos/{id}`：查询任务状态；completed 时带 `output.url(s)`。
   *
   * `waitMs > 0` 让桥代客户端轮询（桥侧上限 60 秒），工具不必自己 sleep。
   */
  videoStatus(id, { waitMs = 0, signal } = {}) {
    return this.#mediaStatus('/v1/videos', id, { waitMs, signal });
  }

  /**
   * `POST /v1/images`（文生图）或 `/v1/images/edits`（图生图，带 images 时）。
   * 与视频一样是异步任务：成功返回任务 id，之后用 imageStatus 查询。
   */
  imageSubmit({ prompt, images, size, quality, mode, signal } = {}) {
    const body = {};
    if (typeof prompt === 'string' && prompt.trim()) body.prompt = prompt.trim();
    if (mode) body.mode = mode;
    if (Array.isArray(images) && images.length) body.images = images;
    if (size) body.size = size;
    if (quality) body.quality = quality;
    const path = mode === 'edit' ? '/v1/images/edits' : '/v1/images';
    return this.#json(path, {
      method: 'POST',
      body,
      signal,
      // 与视频一致：桥侧提交超时 390s，客户端略长。
      timeoutMs: 400_000,
    });
  }

  /** `GET /v1/images/{id}`：查询图片任务；completed 时带 `output.url(s)`。 */
  imageStatus(id, { waitMs = 0, signal } = {}) {
    return this.#mediaStatus('/v1/images', id, { waitMs, signal });
  }

  /** 视频 / 图片共用的查询：`wait` 秒数夹在 0–60，客户端超时必须比桥晚放弃。 */
  #mediaStatus(basePath, id, { waitMs = 0, signal } = {}) {
    const waitSeconds = Math.min(Math.max(Math.ceil(waitMs / 1000), 0), 60);
    const suffix = waitSeconds > 0 ? `?wait=${waitSeconds}` : '';
    return this.#json(`${basePath}/${encodeURIComponent(id)}${suffix}`, {
      signal,
      timeoutMs: waitSeconds > 0 ? 95_000 : 45_000,
    });
  }

  // ── 插件登录（第二条凭据来源）─────────────────────────────────────────
  /** 凭据来源状态（桌面端/插件、存储模式、生效来源）—— 不含任何令牌。 */
  authSource(signal) {
    return this.#json('/v1/auth/source', { signal, timeoutMs: 8000 });
  }

  /** 插件凭据清单 —— 不含任何令牌。 */
  authCredentials(signal) {
    return this.#json('/v1/auth/credentials', { signal, timeoutMs: 8000 });
  }

  deviceLoginStart({ region = 'cn', open = false } = {}, signal) {
    return this.#json('/v1/auth/device', { method: 'POST', body: { region, open: open === true }, signal, timeoutMs: 30000 });
  }

  deviceLoginPoll(state, signal) {
    return this.#json(`/v1/auth/device?state=${encodeURIComponent(state)}`, { signal, timeoutMs: 30000 });
  }

  deviceLoginCancel(state, signal) {
    return this.#json(`/v1/auth/device?state=${encodeURIComponent(state)}`, { method: 'DELETE', signal, timeoutMs: 8000 });
  }

  authSetActive(uid, signal) {
    return this.#json('/v1/auth/active', { method: 'POST', body: { uid }, signal, timeoutMs: 8000 });
  }

  authLogout(uid, signal) {
    return this.#json(`/v1/auth/credentials?uid=${encodeURIComponent(uid)}`, { method: 'DELETE', signal, timeoutMs: 15000 });
  }

  setAuthSource(source, signal) {
    return this.#json('/v1/auth/source', { method: 'POST', body: { source }, signal, timeoutMs: 8000 });
  }

  /** `POST /v1/chat/completions`，返回原始 Response（SSE 或 JSON）。 */
  chat(payload, { signal } = {}) {
    return this.#fetch('/v1/chat/completions', { method: 'POST', body: payload, signal, timeoutMs: 0 });
  }
}

/**
 * 桥进程管理器。
 *
 * 状态机很朴素，因为桥本身就是「无状态 + 幂等」的：
 *   probe() → 活 / 不活 / 令牌不匹配 / 端口被别的服务占用
 *   ensure() → 活就复用，不活就拉起并等就绪
 *   stop()   → 只停自己认识的那个 pid（/health 报出来的）
 */
export class BridgeSupervisor {
  /**
   * @param {object} options
   * @param {string} options.projectRoot 项目根目录（桥脚本与日志都相对它解析）
   * @param {string} [options.scriptPath] 桥脚本绝对路径
   * @param {string} [options.logPath] 桥日志绝对路径
   * @param {string} options.host
   * @param {number} options.port
   * @param {string} options.token
   * @param {boolean} options.autoStart 探测不活时是否自动拉起
   * @param {string} [options.nodePath] 启动桥用的 node（默认 process.execPath）
   * @param {Record<string,string|undefined>} [options.env] 追加/覆盖的环境变量
   * @param {(line: string) => void} [options.onLog]
   */
  constructor(options) {
    this.projectRoot = options.projectRoot;
    this.scriptPath = options.scriptPath || join(options.projectRoot, BRIDGE_SCRIPT_REL);
    this.logPath = options.logPath || join(options.projectRoot, BRIDGE_LOG_REL);
    this.host = options.host;
    this.port = options.port;
    this.token = options.token;
    /** 登录文件：来自 .env / 配置；多账号时必须显式指定，否则桥会自己探测。 */
    this.authFile = options.authFile || '';
    /**
     * 自动跟随桌面换号：`followAuthFile` 通常是 `'auto'`（由桥解析默认登录文件），
     * `followUid` 是钉住那一刻该文件里的账号。与控制台拉起桥时注入了同一组
     * 变量，两套启动路径的行为才不会漂移（issue #6）。
     */
    this.followAuthFile = options.followAuthFile || '';
    this.followUid = options.followUid || '';
    /** 自动签到开关（undefined = 用桥自己的默认值）。 */
    this.autoCheckin = options.autoCheckin;
    this.autoStart = options.autoStart;
    // 不能用 process.execPath：在 DSH Desktop 里它是宿主 exe，detached 的桥会锁死它、
    // 让桌面自更新装不进去。resolveStableNode 在 Electron 宿主下会换用真正的 Node。
    this.nodePath = options.nodePath || resolveStableNode();
    this.env = options.env || {};
    this.onLog = options.onLog || (() => {});

    this.client = new BridgeClient({
      baseUrl: `http://${this.host}:${this.port}`,
      token: this.token,
      timeoutMs: options.timeoutMs || 8000,
    });
    /** 本进程亲手拉起的桥 pid；用于「停止」与「重启」的归属判断。 */
    this.spawnedPid = null;
    this.lastStartError = null;
    this.lastStartAt = null;
    /** 正在进行的 ensure()，避免并发重复拉起。 */
    this.pendingEnsure = null;
    /**
     * 正在进行的 **restart** 任务（与 `pendingEnsure` 分开）。
     *
     * 并发 restart 必须合并成一次 —— 否则 N 个请求 = N 个真桥进程，
     * 前几个成了孤儿（实测 3 个）。见 {@link ensure} 的长注释。
     */
    this.pendingRestart = null;
  }

  get baseUrl() {
    return this.client.url;
  }

  /**
   * 当前磁盘上桥脚本的指纹（带 stat 缓存：桥脚本几乎不变，不能每次 probe 都读 500KB）。
   * 文件不存在或读不出时返回空串 —— 此时**不做**构建比对，避免测试/未安装环境误重启。
   */
  expectedBuild() {
    try {
      const st = statSync(this.scriptPath);
      const cache = this.buildCache || (this.buildCache = { at: 0, mtimeMs: -1, size: -1, hash: '' });
      if (cache.mtimeMs === st.mtimeMs && cache.size === st.size) return cache.hash;
      const hash = bridgeBuildHash(this.scriptPath);
      Object.assign(cache, { mtimeMs: st.mtimeMs, size: st.size, hash });
      return hash;
    } catch {
      return '';
    }
  }

  /**
   * 端口上的桥与当前脚本是否同一构建。
   *
   * 旧桥没有 `/health.build` → 视为不一致（必须重启一次才能把新逻辑装进去）。
   * 本地脚本读不出（测试桩 / 脚本丢了）→ 无法判断，不触发重启。
   */
  buildDiff(health) {
    const expected = this.expectedBuild();
    if (!expected) return { expected: '', actual: String(health?.build || ''), stale: false };
    const actual = String(health?.build || '');
    return { expected, actual, stale: actual !== expected };
  }

  /**
   * 探测桥状态。**不抛错**——把失败翻译成状态。
   * @returns {Promise<{state: 'running'|'stopped'|'unauthenticated'|'degraded'|'unauthorized'|'foreign', health?: object, error?: string}>}
   */
  async probe(signal) {
    try {
      const health = await this.client.health(signal);
      if (!health || health.ok !== true || typeof health.pid !== 'number') {
        return { state: 'foreign', error: '端口上有一个 HTTP 服务，但它不是 workbuddy-bridge' };
      }
      const diff = this.buildDiff(health);
      return {
        state: 'running',
        health,
        bridgeBuild: diff.actual,
        expectedBuild: diff.expected,
        staleBuild: diff.stale,
      };
    } catch (error) {
      /*
       * 调用方主动取消不是"桥没运行"：把 AbortError 映射成 stopped 会让 stop()
       * 在 SIGTERM 后第一次探测就误报"已停止"，ensure() 也可能因此跳过 stop
       * 直接复用旧进程。单独给一个状态，让调用方如实中止。
       */
      if (signal?.aborted) return { state: 'aborted', error: 'probe aborted by caller' };
      if (error?.status === 401) {
        /*
         * 令牌不一致。最常见的原因是**升级**：插件与桥现在共用
         * `dsh-plugin/.bridge-token`，正常情况下自动一致；但如果用户曾手改
         * `.env` 里的 `WORKBUDDY_LOCAL_TOKEN`，或旧版本残留了不同的值，就会撞上。
         * 指到文件位置，让用户能自己核对 —— 只说"不一致"等于让人干瞪眼。
         */
        return {
          state: 'unauthorized',
          error: '端口上已有桥，但本地令牌与本插件配置不一致。'
            + '检查 .env 的 WORKBUDDY_LOCAL_TOKEN 是否与 dsh-plugin/.bridge-token 相同，'
            + '或删掉 .env 里那一行让它自动生成；改完重启桥。',
        };
      }
      /**
       * **桥活着但登录凭据读不出来**：`/health` 会回 503（body 里带 authFile 与原因）。
       * 这是最常见的真实故障（WorkBuddy 登录过期、登录文件被换掉），必须与
       * "端口上是别人的服务"区分开 —— 否则面板会让人去找一个不存在的端口冲突，
       * 而且 ensure() 会拒绝复用这个桥。凭 body 形状认领它。
       */
      const payload = error?.payload;
      const looksLikeOurBridge = payload && typeof payload === 'object'
        && payload.ok === false
        && (payload.authFile !== undefined || /login|sign in|credential|凭据|登录|token/i.test(String(payload.error || '')));
      if (looksLikeOurBridge) {
        /*
         * 「从来没登录过」与「登录坏了」要分开：前者是首次安装的正常状态，
         * 面板应该显示「未登录 + 去登录」，而不是吓人的红色「凭据异常」。
         * 桥的 503 body 带 credential 段，据此区分。
         */
        const cred = payload.credential;
        const noCredential = Boolean(cred)
          && cred.desktop?.available !== true
          && Number(cred.plugin?.count || 0) === 0;
        return {
          state: noCredential ? 'unauthenticated' : 'degraded',
          error: String(payload.error || error.message),
          authFile: payload.authFile,
          health: payload,
        };
      }
      if (error?.status) {
        return { state: 'foreign', error: `端口返回 HTTP ${error.status}，不是 workbuddy-bridge` };
      }
      return { state: 'stopped', error: String(error?.message || error) };
    }
  }

  /** 桥是否活着（不自动拉起）。 */
  async isRunning(signal) {
    return (await this.probe(signal)).state === 'running';
  }

  /**
   * 保证桥可用：活着就复用，否则按配置拉起并等待就绪。
   *
   * ## 并发 restart 必须**合并**，不能"等它结束再开一个"（实测缺陷，2026-11-06）
   *
   * 原先是：
   *
   *     if (!restart) return this.pendingEnsure;
   *     await this.pendingEnsure.catch(() => {});
   *     return this.ensure({ restart: true, ... });   // ← 递归开一个新的
   *
   * 于是 N 个并发 `ensure({restart:true})` = N 次 stop+start，每次 start 都
   * `spawn` 一个 detached 进程：前一个刚起来、后一个又把它停掉再起。
   * 实测（`.tmp-audit2/t8-restart-storm-real.mjs`，真进程）：
   *
   *   并发 3 次 ensure({restart:true}) → 被拉起的桥进程数 = **3**，
   *   三个调用都报 ok:true，但只有最后那个 pid 在服务，前两个成了孤儿。
   *
   * 现在用一个**独立的 restart 队列**：并发请求共享同一个 restart 任务。
   * 语义仍然是「这之后桥上跑的是新配置」，但只停/起一次。
   */
  async ensure({ restart = false, signal, readyTimeoutMs = 30000, authFile, manual = false } = {}) {
    if (restart) {
      /*
       * 串行化 restart：后到的调用者**合并**到在途的那一次，而不是再排一次。
       *
       * 为什么合并是安全的：restart 的语义是「保证桥上跑的是当前配置」——
       * 一次成功的 restart 之后，后面排队者的目标已经达成，不需要再来一次。
       * （若期间配置真的又变了，调用方会带新的 authFile 再调一次，那时
       *   pendingRestart 已经是 null，会正常开新一轮。）
       */
      if (this.pendingRestart) return this.pendingRestart;
      /*
       * 若有非 restart 的 ensure 在途，等它结束（它可能正在开始一个进程）。
       * 这里的 `await` 不需要额外守卫：waiters 共享的是同一个 pendingRestart，
       * 不会因此多开一个进程。
       */
      const prior = this.pendingEnsure;
      const run = (async () => {
        if (prior) await prior.catch(() => {});
        return this.#ensure({ restart: true, signal, readyTimeoutMs, authFile, manual });
      })();
      this.pendingRestart = run.finally(() => {
        if (this.pendingRestart === run) this.pendingRestart = null;
      });
      return this.pendingRestart;
    }
    if (this.pendingEnsure) return this.pendingEnsure;
    /*
     * 有 restart 在途时先等它结束再决定要不要拉起（A8）：
     * 旧实现两条队列互不等待 —— restart 的 stop() 轮询窗口里并发来的 ensure
     * 会看到 stopped 而抢先 start，restart 便永远等不到 stopped，最后误报失败
     * （极端时序下两路同时 start 撞 EADDRINUSE）。
     */
    const priorRestart = this.pendingRestart;
    if (priorRestart) {
      this.pendingEnsure = priorRestart.catch(() => {})
        .then(() => this.#ensure({ restart: false, signal, readyTimeoutMs, authFile, manual }))
        .finally(() => { this.pendingEnsure = null; });
      return this.pendingEnsure;
    }
    this.pendingEnsure = this.#ensure({ restart: false, signal, readyTimeoutMs, authFile, manual })
      .finally(() => { this.pendingEnsure = null; });
    return this.pendingEnsure;
  }

  async #ensure({ restart, signal, readyTimeoutMs, authFile, manual = false }) {
    let status = await this.probe(signal);
    if (status.state === 'aborted') {
      return { ok: false, started: false, reused: false, state: 'aborted', error: status.error };
    }
    let restartReason = '';
    if (status.state === 'running' && !restart) {
      /*
       * 复用前先核对两件事 —— 任何一件不成立都必须重启，否则用户升级后
       * 会继续被旧进程服务：
       *   1. 构建指纹：端口上的是不是当前磁盘脚本（旧桥没有 build 字段）；
       *   2. 登录文件：端口上的桥是不是按我们想要的账号启动的。
       */
      const diff = this.buildDiff(status.health);
      if (diff.stale) {
        restartReason = `bridge build changed (${diff.actual || 'unknown'} -> ${diff.expected})`;
      }
      const desiredAuth = authFile || this.authFile;
      if (!restartReason && desiredAuth) {
        const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
        const want = norm(desiredAuth);
        const seen = [norm(status.health?.authFile), norm(status.health?.authFilePinned)];
        if (!seen.includes(want)) {
          restartReason = `bridge auth file changed (${desiredAuth})`;
        }
      }
      if (!restartReason) {
        return { ok: true, started: false, reused: true, state: 'running', health: status.health };
      }
      this.onLog(restartReason + '; restarting bridge');
    }
    if (status.state === 'unauthorized' || status.state === 'foreign') {
      // 端口被别人占着：不抢，如实报错（抢端口比报错危险得多）
      return { ok: false, started: false, reused: false, state: status.state, error: status.error };
    }
    if (status.state === 'degraded' || status.state === 'unauthenticated') {
      // 桥在跑，但登录凭据读不出来 / 还没登录：**复用**它并把原因带上去，
      // 绝不因为"健康检查不绿"就再拉一个（会撞端口，而且用户重新登录后同一个进程就能恢复）。
      /*
       * 但升级后必须例外：端口上的进程如果还是旧脚本，用户重新登录后仍是旧
       * 逻辑。先看构建指纹；旧进程有 pid 才停，停不掉就如实报错。
       */
      const diff = this.buildDiff(status.health);
      if (diff.stale) {
        this.onLog(`bridge build changed while degraded (${diff.actual || 'unknown'} -> ${diff.expected}); restarting bridge`);
        const stopped = await this.stop(signal);
        if (!stopped.ok) {
          return {
            ok: false,
            started: false,
            reused: true,
            state: status.state,
            staleBuild: true,
            error: `${status.error || 'bridge is not ready'}；旧构建进程无法重启：${stopped.error}`,
          };
        }
        // 旧进程已停：继续走下面的 start()，用当前脚本重新拉起
      } else {
        return { ok: false, started: false, reused: true, state: status.state, error: status.error, health: status.health };
      }
    }
    if (status.state === 'running' && (restart || restartReason)) {
      const stopped = await this.stop(signal);
      if (!stopped.ok) return { ok: false, started: false, reused: false, state: 'running', error: stopped.error };
    }

    /*
     * ## `autoStart: false` 必须真的拦住 spawn（实测缺陷，2026-11-06）
     *
     * `this.autoStart = options.autoStart` 在构造函数里赋了值，但**全文件没有任何
     * 读取点** —— 也就是说这个配置从来没生效过（实测 `.tmp-audit2/t5` B 段：
     * `autoStart=false` 调 ensure() → `{"ok":true,"started":true}`，start 调用 1 次）。
     *
     * 这里补上唯一的读取点：「要 spawn 了」的那一刻。停桥/复用都不受影响 ——
     * 用户关掉的是"自动起"，不是"自动停"。
     */
    if (this.autoStart === false && !manual) {
      return {
        ok: false,
        started: false,
        reused: false,
        state: status.state || 'stopped',
        error: 'autoStart 已关闭：不会自动拉起桥进程。请手动启动桥，或把 autoStart 设回 true。',
      };
    }

    const start = await this.start({ signal, authFile });
    if (!start.ok) return { ok: false, started: false, reused: false, state: 'stopped', error: start.error };

    const deadline = Date.now() + readyTimeoutMs;
    let lastError = start.error || '';
    while (Date.now() < deadline) {
      if (signal?.aborted) return { ok: false, started: true, reused: false, state: 'starting', error: 'aborted' };
      await sleep(250);
      status = await this.probe(signal);
      if (status.state === 'aborted') {
        return { ok: false, started: true, reused: false, state: 'aborted', error: status.error };
      }
      if (status.state === 'running') {
        return { ok: true, started: true, reused: false, state: 'running', health: status.health };
      }
      if (status.state === 'unauthorized' || status.state === 'foreign') {
        return { ok: false, started: true, reused: false, state: status.state, error: status.error };
      }
      /*
       * 桥已经起来了，只是还没有凭据：这是首次安装的正常状态，必须立刻返回，
       * 不能让首次启动白等 readyTimeoutMs（默认 30 秒）才弹出登录引导。
       */
      if (status.state === 'unauthenticated' || status.state === 'degraded') {
        return { ok: false, started: true, reused: false, state: status.state, error: status.error, health: status.health };
      }
      lastError = status.error || lastError;
    }
    return {
      ok: false,
      started: true,
      reused: false,
      state: 'starting',
      error: `桥已拉起但在 ${Math.round(readyTimeoutMs / 1000)} 秒内没有就绪：${lastError}`,
    };
  }

  /**
   * 拉起桥进程。日志重定向到 bridge.log（append），与控制台同源。
   * @param {{ signal?: AbortSignal, authFile?: string }} [options]
   */
  async start({ authFile } = {}) {
    if (!existsSync(this.scriptPath)) {
      return { ok: false, pid: null, error: `找不到桥脚本：${this.scriptPath}（用 projectRoot 配置指向 workbuddy-to-dsh 根目录）` };
    }
    const alive = await this.isRunning();
    if (alive) return { ok: true, pid: null, reused: true };

    let logFd = null;
    try {
      mkdirSync(dirname(this.logPath), { recursive: true });
      // 只在**本次真的要拉起新进程**时滚动：桥还活着时上面已经 return 了。
      const rotation = rotateLogIfNeeded(this.logPath);
      // 滚动失败不能吞掉：那意味着日志会无限增长（长期才看得出来）。走 onLog 留痕。
      if (rotation.error) this.onLog(`bridge log rotate failed: ${rotation.error}`);
      logFd = openSync(this.logPath, 'a');
    } catch { /* 日志打不开不该阻止桥启动 */ }

    const env = {
      ...process.env,
      WORKBUDDY_HOST: this.host,
      WORKBUDDY_PORT: String(this.port),
      WORKBUDDY_LOCAL_TOKEN: this.token,
      WORKBUDDY_LOG: '1',
      ...(authFile || this.authFile ? { WORKBUDDY_AUTH_FILE: authFile || this.authFile } : {}),
      ...(this.followAuthFile ? { WORKBUDDY_AUTH_FILE_FOLLOW: this.followAuthFile } : {}),
      ...(this.followUid ? { WORKBUDDY_AUTH_FOLLOW_UID: this.followUid } : {}),
      ...(this.autoCheckin === undefined ? {} : { WORKBUDDY_AUTO_CHECKIN: this.autoCheckin ? '1' : '0' }),
      ...this.env,
      // 放在 ...this.env 之后：绝不允许调用方 env 意外把 ELECTRON_RUN_AS_NODE 抹成 undefined/0（issue #45）。
      ELECTRON_RUN_AS_NODE: '1',
    };

    try {
      const child = spawn(this.nodePath, [this.scriptPath], {
        cwd: this.projectRoot,
        env,
        // detached：桥要活过 dsh 的重启，这与项目原有的「关掉控制台桥继续驻留」一致
        detached: true,
        stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
        windowsHide: true,
      });
      child.unref();
      /*
       * ⚠️ `error` 监听必须**在任何早退之前**挂上。
       *
       * `spawn` 失败时不抛异常，而是异步 emit `error`。如果先判断 `!child.pid`
       * 就直接 return，那个 `error` 事件**没有任何监听者** → 变成未捕获异常
       * （uncaughtException），在 dsh 宿主里可能直接带走进程。
       * 这正是本文件修「spawn 失败报 ok:true」时踩到的坑（用 `brokenSpawnError`
       * 判定顺序修掉）：先挂监听，再决定返回什么。
       */
      let brokenSpawnError = null;
      child.on('error', (error) => {
        brokenSpawnError = String(error?.message || error);
        this.lastStartError = brokenSpawnError;
        // pid 已经不可信了：清掉归属，避免后续 stop() 按这个 pid 去 kill 别人
        if (this.spawnedPid === child.pid) this.spawnedPid = null;
        this.onLog(`bridge spawn error: ${brokenSpawnError}`);
      });
      /*
       * `child.pid` 为空 = spawn 根本没成功（EMFILE / EACCES / nodePath 不存在等）。
       * Node 的 `spawn` 对多数失败**不抛异常**，而是把错误从 `error` 事件异步送来
       * —— 所以这里必须自己判：`pid` 有值才算拉起来了。
       *
       * 原先无论 `child.pid` 是什么都 `return { ok: true }`，于是 `ensure → routes →
       * 面板` 全都看到"成功"，实际没有任何进程。实测（`.tmp-audit2/t4`）：
       *   start() = {"ok":true,"pid":null}  而 lastStartError = "spawn ... ENOENT"
       */
      if (!child.pid) {
        this.spawnedPid = null;
        /*
         * `error` 事件可能比这里晚一拍。等一个宏任务，让 ENOENT 之类的失败
         * 有机会把原因填进 `brokenSpawnError` —— 否则用户只看到
         * "spawn 没有返回 pid"，而真正的原因（哪个路径不存在）在日志里。
         * 这只是**为了把原因带出去**，`pid` 为空本身已经足以判定失败。
         */
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        return {
          ok: false,
          pid: null,
          error: brokenSpawnError || 'spawn 没有返回 pid（桥进程没起来，原因见日志）',
        };
      }
      this.spawnedPid = child.pid;
      this.lastStartAt = Date.now();
      this.lastStartError = null;
      this.onLog(`bridge spawned pid=${child.pid} ${this.baseUrl}`);
      return { ok: true, pid: child.pid, reused: false };
    } catch (error) {
      this.lastStartError = String(error?.message || error);
      return { ok: false, pid: null, error: this.lastStartError };
    } finally {
      if (logFd !== null) { try { closeSync(logFd); } catch { /* 忽略 */ } }
    }
  }

  /**
   * 停掉桥。
   *
   * ## 为什么必须先证明"这个 pid 真是我们的桥"（实测缺陷，2026-11-06）
   *
   * 原先只做两件事：`probe()` 认领了对面、取 `health.pid` 就 `process.kill`。
   * 而 `probe()` 认领一个服务只靠 **body 形状**（`payload.ok === false` +
   * `authFile`/`login` 字样），完全不看 build、不看令牌是否被对端校验过。
   * 于是端口上任何一个本地 HTTP 服务，只要回
   * `{"ok":true,"pid":N}` 或 `{ok:false, authFile:"x", pid:N}`，
   * 就能让插件 **SIGTERM 掉本机任意进程**（N 可以是任何 pid）。
   *
   * 实测（`.tmp-audit2/t2-kill-foreign-pid.mjs` / `t22-kill-via-503.mjs`）：
   * 假服务回 `{"ok":true,"pid":19280}`，19280 是个无关 node 进程 →
   * `stop()` 之后「无辜进程还活着？false」。更糟的是 `stop()` 同时**报失败**
   * （它靠"端口不再应答"判断成功），调用方以为没杀掉，进程其实已经死了。
   *
   * ## 现在的判据（必须有**正向证据**才 kill）
   *
   *   ① 这个 pid 是我们**亲手 spawn** 的（`spawnedPid`）→ 直接可信；
   *   ② 或者 `/health` 报的 `build` **非空且**等于当前磁盘脚本的指纹
   *      （`expectedBuild()`）—— 别人的服务不可能猜到我们的构建哈希；
   *   ③ 两者都不成立 → 拒绝，并把原因说清楚。
   *
   * 只走 ② 而不额外要求令牌，是因为「桥用旧令牌跑着」正是要能停的场景
   * （见 consoleStop.test.mjs 那条用例）；build 指纹已经足以区分"自家"与"别人"。
   */
  async stop(signal) {
    const status = await this.probe(signal);
    if (status.state === 'aborted') return { ok: false, stopped: false, error: status.error };
    if (status.state === 'stopped') return { ok: true, stopped: false, reason: 'bridge was not running' };
    /*
     * 未登录 / 凭据异常时桥仍然是我们的进程：503 body 现在带 pid 与 build。
     * foreign / unauthorized 没有可信 pid，直接拒绝。
     */
    const pid = status.health?.pid;
    if (!['running', 'degraded', 'unauthenticated'].includes(status.state) || !Number.isFinite(pid)) {
      return { ok: false, error: status.error || status.state };
    }
    const owned = this.ownsPid(pid, status.health);
    if (!owned.ok) return { ok: false, stopped: false, pid, error: owned.reason };
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      return { ok: false, error: `无法结束 pid ${pid}：${error.message}` };
    }
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await sleep(200);
      if (signal?.aborted) return { ok: false, stopped: false, error: 'stop aborted by caller' };
      const nowState = (await this.probe(signal)).state;
      if (nowState === 'aborted') return { ok: false, stopped: false, error: 'stop aborted by caller' };
      if (nowState === 'stopped') {
        if (this.spawnedPid === pid) this.spawnedPid = null;
        return { ok: true, stopped: true, pid };
      }
    }
    /*
     * SIGTERM 不生效时升级为强杀（见 forceKill 的注释：这是"插件里重启不了、
     * 控制台可以"的根因之一）。**仍先证明归属** —— 上面 ownsPid 已校验过。
     */
    const forced = await this.forceKill(pid, signal);
    if (forced.ok) {
      if (this.spawnedPid === pid) this.spawnedPid = null;
      return { ok: true, stopped: true, pid, forced: true };
    }
    return {
      ok: false,
      stopped: false,
      pid,
      error: `pid ${pid} 在 8 秒内没有退出，强杀也失败：${forced.error}`,
    };
  }

  /**
   * 强杀一个**已确认归属**的 pid，并等端口真正释放。
   *
   * 用户报「插件里重启不了、切到控制台就可以」的根因之一：Windows 上没有真正的
   * SIGTERM，POSIX 下 SIGTERM 又可以被忽略；旧实现等 8 秒就放弃并报错，而控制台
   * 的 stopBridgeAndWait 有 SIGKILL 兜底（dashboard/server.mjs），所以那边能成。
   *
   * @param {number} pid
   * @param {AbortSignal} [signal]
   * @returns {Promise<{ok: boolean, error?: string}>}
   */
  async forceKill(pid, signal) {
    try {
      if (process.platform === 'win32') {
        await new Promise((resolve) => {
          let settled = false;
          const done = () => { if (!settled) { settled = true; resolve(); } };
          try {
            const child = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
              stdio: ['ignore', 'ignore', 'ignore'],
              windowsHide: true,
            });
            child.on('error', done);
            child.on('exit', done);
            setTimeout(done, 5000).unref?.();
          } catch { done(); }
        });
      } else {
        try { process.kill(pid, 'SIGKILL'); } catch { /* 已经退出 */ }
      }
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      await sleep(200);
      if (signal?.aborted) return { ok: false, error: 'stop aborted by caller' };
      if ((await this.probe(signal)).state === 'stopped') return { ok: true };
    }
    return { ok: false, error: '强杀后端口仍被占用' };
  }

  /**
   * 这个 pid 是不是**我们的**桥进程？返回 `{ok, reason}`。
   *
   * ## 安全边界（这条不能放宽）
   *
   * 只有**能证明是 workbuddy-bridge**时才允许 kill。判据：
   *   a. 我们亲手 spawn 的 pid；或
   *   b. 它上报的 `build` **等于当前磁盘脚本**的指纹；或
   *   c. 它上报的 `build` 与磁盘脚本**不同**，但能证明"它跑的就是本项目的桥脚本"
   *      —— 通过 `/health.authFile` 指向本项目数据目录/登录目录，且 build 非空。
   *
   * 反过来：**形状像桥但 build 完全是另一个值**（例如 `deadbeefcafe`）的进程
   * 必须拒绝 —— 那是别人的服务在模仿这个形状（audit3 用例钉的就是这条：
   * "无关进程不能被杀"）。宁可让用户手动处理，也不能误杀。
   *
   * @param {number} pid
   * @param {object} [health] `/health`（或 503）的响应体
   */
  ownsPid(pid, health) {
    if (Number.isFinite(this.spawnedPid) && this.spawnedPid === pid) {
      return { ok: true, reason: '' };
    }
    const expected = this.expectedBuild();
    const actual = String(health?.build || '');
    if (expected && actual && actual === expected) return { ok: true, reason: '' };
    /*
     * 到这里说明：不是我们 spawn 的，且 build 与磁盘脚本不同（或读不出）。
     *
     * 「旧版桥」与「别人的服务」在这个位置长得一样 —— 只能用**更硬的证据**
     * 区分：它报的 `authFile` 必须落在本项目的数据目录里（`WORKBUDDY_DATA_DIR`
     * 或登录目录）。随机服务不会报出这个路径。
     *
     * 这也是用户报「插件里重启不了」的真实修复点：桥由控制台/启动.cmd 拉起、
     * 或磁盘脚本升级过后，`authFile` 仍然指向我们的目录 → 允许重启。
     */
    const reportedAuthFile = typeof health?.authFile === 'string' ? health.authFile : '';
    if (reportedAuthFile) {
      /*
       * 必须**先归一化**再比对：旧实现只替换斜杠 + startsWith，
       * `C:/proj/data/../../Windows/x.info` 这种带 `..` 的字符串照样以项目目录开头 ——
       * 一个回 503 且伪造 `authFile` 的无关服务就能通过归属校验，被这里 taskkill。
       * 大小写折叠只在 Windows / macOS（默认不区分大小写的文件系统）上做。
       */
      const foldCase = process.platform === 'win32' || process.platform === 'darwin';
      const norm = (p) => {
        const abs = resolvePath(String(p || ''));
        return foldCase ? abs.toLowerCase() : abs;
      };
      const reported = norm(reportedAuthFile);
      const ours = this.ownAuthDirs().map(norm).filter(Boolean);
      if (ours.some((dir) => reported === dir || reported.startsWith(dir + sep))) {
        return { ok: true, reason: '' };
      }
    }
    return {
      ok: false,
      reason: `端口上的进程（PID ${pid}）不是 workbuddy-bridge：`
        + `构建指纹 ${actual || '（未上报）'} 与当前脚本 ${expected || '（读不出）'} 不符，`
        + `且它的登录文件不在本项目目录内（${reportedAuthFile || '未上报'}）。`
        + '为避免误杀无关进程，已放弃结束它。请先确认该进程，或用控制台的「重启桥」。',
    };
  }

  /**
   * 本项目**可能**使用的登录/数据目录（用于 ownsPid 的归属判断）。
   *
   * 只取"我们自己配置过或默认会写"的目录，不能扫全盘 —— 判据越宽，
   * 误杀别人的风险越大。
   *
   * @returns {string[]}
   */
  ownAuthDirs() {
    const dirs = [];
    const push = (p) => { if (typeof p === 'string' && p) dirs.push(dirname(p)); };
    push(this.authFile);
    const env = this.env || {};
    push(env.WORKBUDDY_AUTH_FILE);
    if (env.WORKBUDDY_AUTH_DIR) dirs.push(env.WORKBUDDY_AUTH_DIR);
    if (env.WORKBUDDY_DATA_DIR) dirs.push(env.WORKBUDDY_DATA_DIR);
    // 项目根下的默认数据目录也算（config.mjs 的默认落点之一）
    if (this.projectRoot) dirs.push(join(this.projectRoot, '.workbuddy'));
    return dirs.filter(Boolean);
  }

  /**
   * 读取桥日志尾部（控制台「桥日志」面板读的是同一个文件）。
   * @param {{ lines?: number, maxBytes?: number }} [options]
   */
  readLog({ lines = 200, maxBytes = 512 * 1024 } = {}) {
    let fd = null;
    try {
      if (!existsSync(this.logPath)) return { path: this.logPath, lines: [], size: 0, mtime: null };
      const stat = statSync(this.logPath);
      // 只读尾部：bridge.log 是**无限增长**的（追加写），而设置页每 5 秒轮询一次。
      // 早先的实现先 readFileSync 整个文件再切片 —— 日志涨到几十 MB 后就是每次
      // 轮询都全量读一遍。这里用 fd 定位到 size - maxBytes 处读。
      const start = Math.max(0, stat.size - maxBytes);
      const length = stat.size - start;
      let text = '';
      if (length > 0) {
        fd = openSync(this.logPath, 'r');
        const buffer = Buffer.alloc(length);
        const read = readSync(fd, buffer, 0, length, start);
        text = buffer.subarray(0, read).toString('utf8');
        // 从中间开始时首行多半是被截断的半行，丢掉它
        if (start > 0) {
          const nl = text.indexOf('\n');
          text = nl >= 0 ? text.slice(nl + 1) : '';
        }
      }
      const all = text.split(/\r?\n/).filter((l) => l.length > 0);
      return {
        path: this.logPath,
        lines: all.slice(-lines),
        size: stat.size,
        mtime: stat.mtime.toISOString(),
      };
    } catch (error) {
      return { path: this.logPath, lines: [], size: 0, mtime: null, error: String(error?.message || error) };
    } finally {
      if (fd !== null) { try { closeSync(fd); } catch { /* 忽略 */ } }
    }
  }
}
