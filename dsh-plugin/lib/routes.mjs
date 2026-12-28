/**
 * 面板的 HTTP 数据面 —— 客户端半边（lib/client.js）通过同源 fetch 调它。
 *
 * 为什么走 webServer 路由而不是 RPC/typert：客户端半边只要求「读状态 + 触发
 * 启停」，用普通 HTTP 路由最简单、最好调试，也不必为它维护一套严格反射定义。
 *
 * 安全边界：
 *   - 路由挂在 dsh 自己的 Web 载体上（只监听回环地址）；
 *   - **写操作**额外要求 `x-workbuddy-panel: 1` 头：这会让跨站表单/简单请求
 *     直接打不进来（带自定义头会触发 CORS 预检，而预检不会被放行），
 *     等于用最小代价挡掉 CSRF；读操作只暴露非敏感元数据。
 */
import { writeFileSync } from 'node:fs';

import { cleanLegacyRoutes, detectLegacyRoutes } from './legacy.mjs';
import { toDirectory } from './models.mjs';
import { createConsoleApiHandler, CONSOLE_API_PREFIX } from './consoleApi.mjs';
import { detectClients, groupByClientAndUser, listWorkBuddySessionsAsync, runImportRequest } from './workbuddy-import.mjs';
import { readAccountNicknames } from './workbuddy-accounts.mjs';
import { checkReleaseUpdate } from './release-update.mjs';
import { compactQuotaHistory } from './quota-view.mjs';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, { ...JSON_HEADERS, 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

async function readJsonBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error('request body too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return {}; }
}

/**
 * 严格版 JSON 请求体读取（只给对话导入用）：非法 JSON 抛出而不是当成 `{}`。
 *
 * 旧实现把解析异常吞成空对象 —— 空 body = 默认全量导入（dryRun:false），
 * 一个截断/写错的 JSON 请求会直接触发真实的写盘、备份甚至 force 覆盖。
 */
async function readStrictJsonObjectBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) {
      const err = new Error('request body too large');
      err.code = 'BODY_TOO_LARGE';
      throw err;
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  let parsed;
  try {
    parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    const err = new Error('invalid JSON body');
    err.code = 'INVALID_JSON';
    throw err;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const err = new Error('body must be a JSON object');
    err.code = 'INVALID_JSON';
    throw err;
  }
  return parsed;
}

/** 校验"每模型默认参数"：只收认识且合法的字段，其余丢弃。 */
function sanitizeModelParams(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const out = {};
  if (typeof input.temperature === 'number' && Number.isFinite(input.temperature)
    && input.temperature >= 0 && input.temperature <= 2) out.temperature = input.temperature;
  if (Number.isInteger(input.maxTokens) && input.maxTokens > 0) out.maxTokens = input.maxTokens;
  if (typeof input.reasoningEffort === 'string' && input.reasoningEffort.trim()) out.reasoningEffort = input.reasoningEffort.trim();
  return Object.keys(out).length ? out : null;
}

/**
 * 上下文预算入参：0 / 空 = 清除覆盖（跟随官方默认），否则要求正整数。
 * 上下文的**上限收敛**仍由 adapter 按模型做（这里不拿目录值拒绝，
 * 否则和“先存意图、目录回来后自然生效”的既有语义冲突）。
 */
function readContextWindow(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 0 || raw === '0') return { value: 0 };
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0 || n > 10_000_000) {
    return { error: 'contextWindow 需要是正整数（tokens），或 0 表示跟随官方默认' };
  }
  return { value: n };
}

/**
 * @param {object} deps
 * @param {() => object} deps.snapshot 运行态快照
 * @param {() => object} deps.supervisor 桥管理器
 * @param {() => object} deps.consoleSupervisor 控制台管理器
 * @param {() => object} deps.client 桥客户端
 * @param {() => object} deps.adapter
 * @param {object} deps.paths { settingsPath, patchPath }
 * @param {string} deps.provider
 * @param {(line: string, detail?: unknown) => void} deps.log
 */
export function createRouteTable(deps) {
  const {
    snapshot, supervisor, consoleSupervisor, client, adapter, paths, provider, log,
    onUpstreamMutation = () => {}, onWritePrefs = () => {}, notifyAdaptersUpdated = () => false,
    syncBridgeAccountConfig = () => {},
    enableWebSearch = async () => { throw new Error('web search configuration is unavailable'); },
    verifyWebSearch = async () => { throw new Error('web search verification is unavailable'); },
    revertWebSearch = async () => { throw new Error('web search restore is unavailable'); },
    disableWebSearch = async () => { throw new Error('web search switching is unavailable'); },
    /*
   * 自动换号（账号触顶/限流后切到另一个号）。
   *
   * 读写都交给插件侧：那里既知道 .env 在哪，也能立刻改当前进程的配置。
   * 路由层不该重复实现这套逻辑。
   */
  getAutoSwitch = () => ({ after: 0, envKey: '', envFile: '' }),
  setAutoSwitch = async () => { throw new Error('auto-switch editing is unavailable'); },
  getPoolConfig = async () => ({ ok: true, after: 0, mode: 'off', strategy: 'smart', rules: {}, excludedUids: [], pool: null }),
  setPoolConfig = async () => { throw new Error('pool configuration editing is unavailable'); },
  /** 对话导入请求入口（`/workbuddy/import` POST；测试可注入）。 */
  importRequest = runImportRequest,
  /** 会话盘点（GET `/workbuddy/import`；默认走 off-thread 异步扫描，测试可注入）。 */
  listSessions = listWorkBuddySessionsAsync,
  /** 插件端 Release 更新检查（测试可注入；默认按 GitHub Releases 判断）。 */
  releaseUpdate = checkReleaseUpdate,
  /** 当前插件版本（package.json version；由 index.js 传入）。 */
  pluginVersion = '',
  /** 插件自更新引擎（createPluginUpdater；测试可注入）。 */
  pluginUpdate = null,
  readDefaultModel = () => null,
    saveDefaultModel = async () => { throw new Error('default model editing is unavailable'); },
    /** 用量上限快照：哪个账号的哪个模型触顶了（见 /workbuddy/limits）。 */
    limitsSnapshot = async () => ({ limiting: [], accounts: [], at: null }),
  } = deps;

  /** 写操作的准入检查。 */
  const guard = (req) => req.headers['x-workbuddy-panel'] === '1';

  /*
   * 导入单飞槽位与进度：同一时刻只允许一个导入/整理任务；连接断开时中止；
   * 前端轮询 GET /workbuddy/import?progress=1 读取这里的进度快照。
   */
  let importBusy = false;
  let importProgress = { running: false, action: '', done: 0, total: 0, current: '', startedAt: 0, finishedAt: 0 };

  /**
   * 日志行脱敏 —— 令牌可能就写在日志里。
   *
   * 桥在未显式配置令牌时会把 `WORKBUDDY_LOCAL_TOKEN=<值>` 打进启动 banner，
   * 而 stdout 就是 `bridge.log`。面板确实需要看日志，但**不需要看凭据本身**；
   * 把它回给前端等于凭据多了一份可被读取的副本（浏览器扩展、截图、报错上报）。
   *
   * 只处理**三种确定是凭据**的形态，其余一律不动 —— 过度脱敏会让日志失去排查价值。
   * 与桥侧 `redactSecrets()` 同一套判据（那边管 JSON 错误体，这边管纯文本日志行）。
   */
  const redactLogLines = (payload) => {
    if (!payload || !Array.isArray(payload.lines)) return payload;
    const scrub = (line) => String(line)
      // WORKBUDDY_LOCAL_TOKEN=abc / --token abc / "token": "abc"
      .replace(/\b(WORKBUDDY_LOCAL_TOKEN|WORKBUDDY_CREDENTIAL_KEY|token|api[_-]?key|secret|password)(\s*[:=]\s*)(["']?)[^\s"',}]{8,}\3/gi,
        (_m, key, sep, quote) => `${key}${sep}${quote}<redacted>${quote}`)
      // Authorization: Bearer xxx
      .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 <redacted>')
      // 裸 JWT
      .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<redacted-jwt>');
    return { ...payload, lines: payload.lines.map(scrub) };
  };

  /**
   * 凭据/账号变了：目录属于旧账号，必须重取，并通知 dsh 的模型选择器。
   * dsh 不轮询目录，只认 `llm/adapters-updated`；只 invalidate 不通知的话，
   * 用户登录成功、模型其实已经可用，选择器里却还是旧清单（看起来像没登录）。
   */
  const refreshModelCatalog = () => {
    adapter.invalidate();
    const task = typeof adapter.warmup === 'function' ? adapter.warmup() : Promise.resolve();
    Promise.resolve(task).then(
      () => notifyAdaptersUpdated(),
      () => notifyAdaptersUpdated(),
    );
  };

  /**
   * 只读路由的方法守门：只允许 GET/HEAD。
   * 目前非 GET 走进去也只是"当成读"（没有副作用），但显式拒绝更严谨 ——
   * 免得将来有人在某个读分支里加写逻辑，而代理/表单又恰好能打到它。
   */
  const readOnly = (req, res) => {
    if (req.method === 'GET' || req.method === 'HEAD') return false;
    sendJson(res, 405, { ok: false, error: `${req.method} not allowed on a read-only route` });
    return true;
  };

  return [
    {
      kind: 'exact',
      path: '/workbuddy/status',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        try {
          // ?quota=1：**强制**重读积分（平时 120 秒缓存；面板上的"刷新"按钮要立刻看到新值）
          const url = new URL(req.url, 'http://127.0.0.1');
          const forceQuota = url.searchParams.get('quota') === '1';
          const snap = await snapshot({ quota: forceQuota });
          sendJson(res, 200, { ok: true, ...snap, quota: compactQuotaHistory(snap.quota) });
        } catch (error) {
          log('panel status failed', error);
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/update/release',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          const force = url.searchParams.get('force') === '1';
          const result = await releaseUpdate({ currentVersion: pluginVersion, force });
          sendJson(res, 200, result);
        } catch (error) {
          sendJson(res, 200, {
            ok: false,
            currentVersion: pluginVersion,
            latest: null,
            hasUpdate: false,
            error: String(error?.message || error),
          });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/update/status',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        if (!pluginUpdate || typeof pluginUpdate.status !== 'function') {
          return sendJson(res, 200, { ok: false, error: '更新服务不可用' });
        }
        try {
          sendJson(res, 200, pluginUpdate.status());
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/update/apply',
      async handler(req, res) {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: `${req.method} not allowed` });
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        if (!pluginUpdate || typeof pluginUpdate.startUpdate !== 'function') {
          return sendJson(res, 503, { ok: false, error: '更新服务不可用' });
        }
        try {
          const result = pluginUpdate.startUpdate();
          sendJson(res, result.ok ? 200 : 409, result);
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/update/rollback',
      async handler(req, res) {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: `${req.method} not allowed` });
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        if (!pluginUpdate || typeof pluginUpdate.startRollback !== 'function') {
          return sendJson(res, 503, { ok: false, error: '更新服务不可用' });
        }
        try {
          const body = await readJsonBody(req).catch(() => ({}));
          const result = pluginUpdate.startRollback(typeof body?.id === 'string' ? body.id : '');
          sendJson(res, result.ok ? 200 : 409, result);
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/identity',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        try {
          const identity = await client.accountIdentity(AbortSignal.timeout(4000));
          sendJson(res, 200, { ok: true, ...identity });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/web-search/enable',
      async handler(req, res) {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: `${req.method} not allowed` });
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const result = await enableWebSearch();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          log('panel web-search configure failed', error);
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      // 只跑自检、不改配置：状态卡上的「重新检测」用它，避免为了看一眼结果
      // 重新写入 settings/credentials。真实搜索会消耗一次额度，因此仍要求面板头。
      kind: 'exact',
      path: '/workbuddy/web-search/verify',
      async handler(req, res) {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: `${req.method} not allowed` });
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const result = await verifyWebSearch();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          log('panel web-search verify failed', error);
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      /*
       * 把网页搜索**手动切回 DeepSeek 官方**（issue #33）。
       *
       * 与 `/web-search/enable` 对称：那条是"切到 WorkBuddy"，这条是"切回去"。
       * 分开成两条路由而不是给 enable 加个 mode 参数：这两个动作的**失败语义**
       * 完全不同（切到桥要先有桥；切回官方根本不需要桥），塞进一个 handler 只会
       * 让错误文案互相干扰。
       *
       * `confirmExternal` 走 body：端点若是用户自己配的第三方地址，宿主不会
       * 静默抹掉，先回 `needsConfirm` 让面板二次确认。
       */
      kind: 'exact',
      path: '/workbuddy/web-search/disable',
      async handler(req, res) {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: `${req.method} not allowed` });
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req).catch(() => ({}));
          const result = await disableWebSearch({ confirmExternal: body?.confirmExternal === true });
          // needsConfirm 也是 200：这不是错误，是一次"等你确认"的正常往返。
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          log('panel web-search switch-to-deepseek failed', error);
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      // 恢复一键接入前的 dsh 搜索配置。只改 dsh settings/独立凭据引用，
      // 不碰 WorkBuddy 客户端文件；仍要求面板头，避免跨站触发配置回滚。
      kind: 'exact',
      path: '/workbuddy/web-search/revert',
      async handler(req, res) {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: `${req.method} not allowed` });
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const result = await revertWebSearch();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          log('panel web-search restore failed', error);
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      // 积分专用：GET 读缓存，POST 强制刷新（要面板头，避免跨站触发上游调用）
      kind: 'exact',
      path: '/workbuddy/quota',
      async handler(req, res) {
        try {
          if (req.method === 'POST') {
            if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
            const snap = await snapshot({ quota: true });
            return sendJson(res, 200, {
              ok: snap.quota?.ok !== false,
              quota: snap.quota,
              quotaError: snap.quotaError,
              at: snap.quotaAt,
              refreshed: true,
              /*
               * 桥状态随积分一起返回：桥掉登录态时 quota 可能还是上一个账号的
               * 缓存，光看 `ok/quotaError` 分辨不出来。客户端据此决定要不要
               * 把胶囊换成登录入口，不必再单独轮询 /workbuddy/status。
               */
              bridgeState: snap.bridge?.state || '',
              bridgeAccount: snap.bridgeAccount || null,
              quotaAccount: snap.quotaAccount || null,
            });
          }
          if (readOnly(req, res)) return;
          const snap = await snapshot({});
          sendJson(res, 200, {
            ok: snap.quota?.ok !== false,
            quota: snap.quota,
            quotaError: snap.quotaError,
            at: snap.quotaAt,
            bridgeState: snap.bridge?.state || '',
            bridgeAccount: snap.bridgeAccount || null,
            quotaAccount: snap.quotaAccount || null,
          });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      // 插件登录状态：来源 + 凭据清单。桥是唯一事实来源；这里只做展示。
      // 响应里**永远不含** access / refresh token（桥侧已经保证，这里也不二次加工）。
      kind: 'exact',
      path: '/workbuddy/login',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        try {
          const [source, creds] = await Promise.all([client.authSource(), client.authCredentials()]);
          sendJson(res, 200, {
            ok: true,
            ...source,
            configuredSource: creds.configuredSource,
            credentials: Array.isArray(creds.credentials) ? creds.credentials : [],
          });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error), credentials: [] });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/login/start',
      async handler(req, res) {
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req);
          const started = await client.deviceLoginStart({
            region: body?.region === 'global' ? 'global' : 'cn',
            open: body?.open === true,
          });
          sendJson(res, 200, { ok: true, ...started });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/login/poll',
      async handler(req, res) {
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req);
          if (!body?.state) return sendJson(res, 400, { ok: false, error: 'state is required' });
          const result = await client.deviceLoginPoll(String(body.state));
          if (result?.status === 'ready') {
            // 账号换了：模型目录与余额/签到缓存都属于上一个账号
            refreshModelCatalog();
            onUpstreamMutation();
          }
          sendJson(res, 200, result);
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/login/cancel',
      async handler(req, res) {
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req);
          const result = await client.deviceLoginCancel(String(body?.state || ''));
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/login/active',
      async handler(req, res) {
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req);
          if (!body?.uid) return sendJson(res, 400, { ok: false, error: 'uid is required' });
          const result = await client.authSetActive(String(body.uid));
          refreshModelCatalog();
          onUpstreamMutation();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/login/logout',
      async handler(req, res) {
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req);
          if (!body?.uid) return sendJson(res, 400, { ok: false, error: 'uid is required' });
          const result = await client.authLogout(String(body.uid));
          refreshModelCatalog();
          onUpstreamMutation();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/login/source',
      async handler(req, res) {
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req);
          const result = await client.setAuthSource(String(body?.source || 'auto'));
          refreshModelCatalog();
          onUpstreamMutation();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      /*
       * dsh 的默认模型（`agent-default-model` 条目）：新会话没有显式选择时用它。
       *
       * GET  → 当前默认（provider / model / reasoningEffort），外加一份"该模型是否
       *        还在当前目录里"的判断 —— 右栏的模型页要能如实说"默认的这个已经不在
       *        目录里了"，而不是显示一个选不中的名字。
       * POST → 写回同一条配置（走 configEditor，与设置页写的是同一处），并广播
       *        adapters-updated：dsh 不轮询，只认这个事件。
       */
      kind: 'exact',
      path: '/workbuddy/default-model',
      async handler(req, res) {
        try {
          if (req.method === 'POST') {
            if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
            const body = await readJsonBody(req);
            const model = typeof body?.model === 'string' ? body.model.trim() : '';
            if (!model) return sendJson(res, 400, { ok: false, error: 'model is required' });
            const providerId = typeof body?.provider === 'string' && body.provider.trim()
              ? body.provider.trim()
              : provider;
            const existing = readDefaultModel() || {};
            const next = { provider: providerId, model };
            // 思考档位跟着一起存：只改模型会把用户上次选的档位留在旧模型上。
            const effort = typeof body?.reasoningEffort === 'string'
              ? body.reasoningEffort.trim()
              : (typeof existing.reasoningEffort === 'string' ? existing.reasoningEffort : '');
            if (effort) next.reasoningEffort = effort;
            await saveDefaultModel(next);
            const applied = notifyAdaptersUpdated();
            log(`default model -> ${providerId}/${model}${effort ? ` (${effort})` : ''}`);
            return sendJson(res, 200, { ok: true, ...next, applied, saved: true });
          }
          if (readOnly(req, res)) return;
          const current = readDefaultModel();
          // 目录里的 id 集合用来判断"默认模型是否还选得中"；目录读失败不算失败。
          /*
           * `routable` 是**三态**，不是布尔：
           *   true  —— 这个默认模型还在当前目录里，选得中；
           *   false —— 服务给了默认模型，但它已经不在目录里（页面要提示重选）；
           *   null  —— 无从判断（没有默认模型服务，或目录读失败）—— 页面只提示，
           *           不能把"读不到"说成"这个模型不存在"。
           */
          let routable = null;
          let catalogError = '';
          try {
            const catalog = await adapter.catalog({});
            const ids = new Set(toDirectory(catalog).map((m) => m.id));
            const sameProvider = !current?.provider || current.provider === provider;
            if (current && current.model) routable = sameProvider && ids.has(current.model);
          } catch (error) {
            catalogError = String(error?.message || error);
          }
          sendJson(res, 200, {
            ok: true,
            provider: current?.provider || '',
            model: current?.model || '',
            reasoningEffort: current?.reasoningEffort || '',
            routable,
            catalogError,
          });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/quota-all',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          const refresh = url.searchParams.get('refresh') === '1';
          /*
           * 转发桥的 /v1/quota/all：一次拿每个账号的余额。
           *
           * 面板自己循环调 /v1/quota 的话，N 个账号就 N 轮请求，而且
           * 「哪个失败了」的口径会和桥不一致。
           */
          const result = await client.quotaAll({ refresh, signal: AbortSignal.timeout(60_000) });
          return sendJson(res, 200, result);
        } catch (error) {
          log('panel quota-all failed', error);
          return sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
      {
        kind: 'exact',
      path: '/workbuddy/auto-switch',
      async handler(req, res) {
        if (req.method === 'GET') {
          if (readOnly(req, res)) return;
          try {
            return sendJson(res, 200, { ok: true, ...getAutoSwitch() });
          } catch (error) {
            log('panel auto-switch read failed', error);
            return sendJson(res, 200, { ok: false, error: String(error?.message || error) });
          }
        }
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req);
          if (!body || typeof body !== 'object') {
            return sendJson(res, 400, { ok: false, error: 'invalid body' });
          }
          /*
           * `after` 是阈值：同一账号同一模型在 10 分钟内被上游 429 这么多次就换号。
           * `0` = 关。账号用量上限（6004/14018）与风控（11140）是账号级，
           * 一次即换，不受这个阈值影响。
           */
          const raw = Number(body.after);
          const after = Number.isFinite(raw) && raw > 0 ? Math.min(50, Math.floor(raw)) : 0;
          const result = await setAutoSwitch(after);
          return sendJson(res, 200, { ok: true, after, ...result });
        } catch (error) {
          log('panel auto-switch write failed', error);
          return sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/pool/config',
      async handler(req, res) {
        if (req.method === 'GET') {
          if (readOnly(req, res)) return;
          try {
            // ?refresh=1：强制重读各号余额（对话页胶囊点击刷新时用），默认走桥缓存；
            // ?brief=1：非多号协同时不拉各号余额（常驻轮询用）
            const url = new URL(req.url, 'http://127.0.0.1');
            const refresh = url.searchParams.get('refresh') === '1';
            const brief = url.searchParams.get('brief') === '1';
            const data = await getPoolConfig({ refresh, brief });
            return sendJson(res, 200, { ok: true, ...data });
          } catch (error) {
            log('panel pool-config read failed', error);
            return sendJson(res, 200, { ok: false, error: String(error?.message || error) });
          }
        }
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'GET or POST only' });
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req);
          if (!body || typeof body !== 'object') {
            return sendJson(res, 400, { ok: false, error: 'invalid body' });
          }
          const result = await setPoolConfig(body);
          return sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          log('panel pool-config write failed', error);
          return sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
      {
      kind: 'exact',
      path: '/workbuddy/tps',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          const model = String(url.searchParams.get('model') || '').trim();
          if (!model) return sendJson(res, 400, { ok: false, error: 'model is required' });
          const refresh = url.searchParams.get('refresh') === '1';
          /*
           * 直接转发桥的结果：测速是**要花积分**的动作，插件侧不能再算一遍，
           * 否则同一个模型会出现两个不同的数字。
           *
           * 超时给到 150 秒：三次测量 + 每次可能的长首字节，压得太紧会让用户
           * 看到"测速失败"而不是一个（慢的）数字。
           */
          const result = await client.tps(model, { refresh, signal: AbortSignal.timeout(150_000) });
          return sendJson(res, 200, result);
        } catch (error) {
          log('panel tps failed', error);
          return sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/models',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          const refresh = url.searchParams.get('refresh') === '1';
          const catalog = await adapter.catalog({ refresh });
          // 返回**归一化后**的目录（contextWindow/maxTokens/images/free…），
          // 不退上游原始字段名（context_window/max_output_tokens）：
          // 面板与其它消费者只认一种形状，免得两处各说一套。
          // contextWindow 是实际生效值（该模型的面板预算优先，按模型上限收敛）。
          sendJson(res, 200, {
            ok: true,
            models: toDirectory(catalog, {
              contextWindows: typeof adapter.contextWindowsSnapshot === 'function'
                ? adapter.contextWindowsSnapshot()
                : {},
            }),
            at: adapter.catalogCache.at,
            error: adapter.catalogError || '',
            // staleMs>0 = 这次强制刷新失败、退回旧缓存：面板要能如实说"你看到的是旧目录"
            refreshed: adapter.lastRefresh?.refresh === true,
            staleMs: Number(adapter.lastRefresh?.staleMs) || 0,
          });
        } catch (error) {
          sendJson(res, 200, { ok: false, models: [], error: String(error?.message || error) });
        }
      },
    },
    {
      // 模型显示偏好：GET 读当前生效清单，POST 写并即时生效（无需重启）。
      // 读：任何 GET 都行（非敏感）；写：要面板头（挡跨站，与其它写路由一致）。
      // 注意这里**没有**碰 .state.json —— 那份文件是控制台的单写者领地，
      // 偏好存在插件自己的 .model-prefs.json（见 index.js 里的说明）。
      kind: 'exact',
      path: '/workbuddy/model-visibility',
      async handler(req, res) {
        try {
          if (req.method === 'POST') {
            if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
            const body = await readJsonBody(req);
            const current = (typeof deps.readPrefs === 'function' ? deps.readPrefs() : null)
              || { visible: null, hideAll: false, contextWindowByModel: {}, paramsByModel: {} };
            /*
             * 面板的「上下文窗口（Token）」表单：输入 + 输出一次提交。
             *
             * 必须排在两个单字段分支**前面**：旧实现的单字段分支各自只看一个
             * 字段，组合请求会落进 params 分支、把 contextWindow 静默吞掉。
             * 这里一次落盘、一次广播，避免“输入存了、输出没存”的半套状态。
             */
            if (typeof body?.model === 'string'
              && Object.prototype.hasOwnProperty.call(body, 'contextWindow')
              && Object.prototype.hasOwnProperty.call(body, 'params')) {
              const model = body.model;
              const parsed = readContextWindow(body.contextWindow);
              if (parsed.error) return sendJson(res, 400, { ok: false, error: parsed.error });
              const cleaned = body.params === null ? null : sanitizeModelParams(body.params);
              /*
               * 输入/输出共享窗口只做建议，不在服务端硬拒绝：官方模型本身
               * 就可能给“默认输入 300K + 输出上限 384K”的组合。是否可用
               * 以上游实际限制为准，面板会提示但不阻断。
               */
              const contextWindowByModel = { ...(current.contextWindowByModel || {}) };
              if (parsed.value > 0) contextWindowByModel[model] = parsed.value;
              else delete contextWindowByModel[model];
              const paramsByModel = { ...(current.paramsByModel || {}) };
              if (cleaned) paramsByModel[model] = cleaned;
              else delete paramsByModel[model];
              // 先落盘再应用：写失败时不要留下“内存里已生效、重启后又变回去”的状态。
              onWritePrefs({
                visible: current.visible,
                hideAll: current.hideAll === true,
                includeUnofficial: current.includeUnofficial === true,
                contextWindowByModel,
                paramsByModel,
              });
              if (typeof adapter.setContextWindows === 'function') adapter.setContextWindows(contextWindowByModel);
              if (typeof adapter.setModelParams === 'function') adapter.setModelParams(paramsByModel);
              // 预算参与 dsh 的容量解析，参数参与 resolveModel；一次广播让两者都重算。
              const applied = notifyAdaptersUpdated();
              return sendJson(res, 200, {
                ok: true,
                model,
                contextWindow: parsed.value,
                params: paramsByModel[model] || null,
                contextWindowByModel,
                paramsByModel,
                applied,
              });
            }
            /*
             * 每模型上下文预算：面板详情里每个模型有自己的输入/输出。
             * 它和"显示哪些模型"、每模型默认参数都正交；单字段分支保留给
             * 旧客户端 / 脚本，新面板走上面的组合分支。
             * `contextWindow: 0` = 清除该模型的覆盖，回到官方默认/桥目录值。
             */
            if (typeof body?.model === 'string'
              && Object.prototype.hasOwnProperty.call(body, 'contextWindow')
              && !Object.prototype.hasOwnProperty.call(body, 'params')) {
              const model = body.model;
              const parsed = readContextWindow(body.contextWindow);
              if (parsed.error) return sendJson(res, 400, { ok: false, error: parsed.error });
              const value = parsed.value;
              const contextWindowByModel = { ...(current.contextWindowByModel || {}) };
              if (value > 0) contextWindowByModel[model] = value;
              else delete contextWindowByModel[model];
              // 先落盘再应用：写失败时不要留下“内存里已生效、重启后又变回去”的状态。
              onWritePrefs({
                visible: current.visible,
                hideAll: current.hideAll === true,
                includeUnofficial: current.includeUnofficial === true,
                contextWindowByModel,
                paramsByModel: current.paramsByModel || {},
              });
              if (typeof adapter.setContextWindows === 'function') adapter.setContextWindows(contextWindowByModel);
              // 预算只影响元数据，不换目录，但仍要广播：dsh 用它重新解析
              // 每个模型的容量（token meter 的占用分母）。
              const applied = notifyAdaptersUpdated();
              return sendJson(res, 200, { ok: true, model, contextWindow: value, contextWindowByModel, applied });
            }
            /*
             * 每模型默认参数：与"显示哪些"分开保存（同一份 prefs 文件的不同字段）。
             * `params: null` = 清除该模型的默认参数；其余字段做白名单校验。
             */
            if (typeof body?.model === 'string' && Object.prototype.hasOwnProperty.call(body, 'params')) {
              const model = body.model;
              const paramsByModel = { ...(current.paramsByModel || {}) };
              const cleaned = body.params === null ? null : sanitizeModelParams(body.params);
              if (cleaned) paramsByModel[model] = cleaned;
              else delete paramsByModel[model];
              // 先落盘再应用：写失败时不要留下“内存里已生效、重启后又变回去”的状态。
              onWritePrefs({
                visible: current.visible,
                hideAll: current.hideAll === true,
                includeUnofficial: current.includeUnofficial === true,
                contextWindowByModel: current.contextWindowByModel || {},
                paramsByModel,
              });
              if (typeof adapter.setModelParams === 'function') adapter.setModelParams(paramsByModel);
              return sendJson(res, 200, {
                ok: true, model, params: paramsByModel[model] || null, paramsByModel,
                contextWindowByModel: current.contextWindowByModel || {},
              });
            }
            /*
             * 「显示官方目录外的模型」：与 visible/hideAll 正交。
             * 官方列表（official=true）之外的老型号/未开通线路默认不进 dsh
             * 选择器；打开这个开关后按 visible 的规则一并显示。
             *
             * 只有**单独**提交这个开关时才走捷径。面板保存会同时带
             * `visible`/`unset`/`hideAll` —— 旧实现先命中这里就直接返回，
             * 把用户的勾选整批丢掉（实测：保存后面板读回空数组）。
             */
            const hasVisibilityIntent = Object.prototype.hasOwnProperty.call(body, 'visible')
              || Object.prototype.hasOwnProperty.call(body, 'unset')
              || Object.prototype.hasOwnProperty.call(body, 'hideAll');
            if (typeof body?.includeUnofficial === 'boolean' && !hasVisibilityIntent) {
              const includeUnofficial = body.includeUnofficial;
              adapter.setFilter({
                allow: current.visible === null ? undefined : (current.visible || []),
                hideAll: current.hideAll === true,
                includeUnofficial,
              });
              onWritePrefs({
                visible: current.visible,
                hideAll: current.hideAll === true,
                includeUnofficial,
                contextWindowByModel: current.contextWindowByModel || {},
                paramsByModel: current.paramsByModel || {},
              });
              const applied = notifyAdaptersUpdated();
              return sendJson(res, 200, {
                ok: true, includeUnofficial,
                contextWindowByModel: current.contextWindowByModel || {},
                applied,
              });
            }
            /*
             * 三种显示意图，必须分开建模（旧实现只认 `visible` 数组）：
             *   - unset（恢复全部）：回到配置的 allow/deny（每模型参数保留）；
             *   - hideAll（全不选）：一个都不显示 —— `visible: []` 单独存在时
             *     不能当成"没设置"，否则 dsh 里反而全部还在；
             *   - 勾选清单：只显示这些。
             */
            const wantsUnset = body?.unset === true || body?.visible === null;
            const includeUnofficial = typeof body?.includeUnofficial === 'boolean'
              ? body.includeUnofficial
              : current.includeUnofficial === true;
            if (wantsUnset) {
              // 只重置"哪些模型显示"，不重置"是否包含官方目录外"
              adapter.resetFilter();
              adapter.setFilter({ includeUnofficial });
              onWritePrefs({
                visible: null,
                hideAll: false,
                includeUnofficial,
                contextWindowByModel: current.contextWindowByModel || {},
                paramsByModel: current.paramsByModel || {},
              });
              const applied = notifyAdaptersUpdated();
              return sendJson(res, 200, {
                ok: true, unset: true, visible: null, hideAll: false, includeUnofficial,
                contextWindowByModel: current.contextWindowByModel || {},
                count: 0, applied,
              });
            }
            /*
             * 空/截断的请求体不能落到「visible=[] → hideAll=true」：以前一次
             * 没带字段的 POST 就会把 dsh 选择器清空（还广播 adapters-updated），
             * 而接口自己回 200。这里要求明确的显示意图。
             */
            if (!hasVisibilityIntent) {
              return sendJson(res, 400, {
                ok: false,
                error: 'visible / unset / hideAll 至少需要一个（空请求不会改动显示偏好）',
              });
            }
            const visible = Array.isArray(body?.visible) ? body.visible.map(String).filter(Boolean) : [];
            const hideAll = body?.hideAll === true || visible.length === 0;
            // 目录里不存在的 id 也照存：上游目录可能暂时没抓到，用户勾选的意图优先，
            // 目录恢复后自然重新生效。
            adapter.setFilter({ allow: visible, hideAll, includeUnofficial });
            onWritePrefs({
              visible,
              hideAll,
              includeUnofficial,
              contextWindowByModel: current.contextWindowByModel || {},
              paramsByModel: current.paramsByModel || {},
            });
            // 广播 llm/adapters-updated：dsh 的模型选择器**不轮询**目录，只认这个
            // 事件。不广播的话 filter 虽已生效，但 UI 会一直显示旧清单。
            const applied = notifyAdaptersUpdated();
            return sendJson(res, 200, {
              ok: true,
              unset: false,
              visible,
              hideAll,
              includeUnofficial,
              contextWindowByModel: current.contextWindowByModel || {},
              count: hideAll ? 0 : visible.length,
              applied,
            });
          }
          if (readOnly(req, res)) return;
          const current2 = typeof deps.readPrefs === 'function' ? deps.readPrefs() : null;
          const filter = typeof adapter.filterSnapshot === 'function'
            ? adapter.filterSnapshot()
            : { allow: [], deny: [], hideAll: false };
          sendJson(res, 200, {
            ok: true,
            // `unset` 与 `visible: []` 是两种状态：前者=跟随配置（全显示），
            // 后者=用户点过"全不选"（全隐藏）。只有每模型参数、没有显示偏好时
            // visible 也是 null（显示跟随配置）。
            unset: !current2 || current2.visible === null,
            visible: current2 ? current2.visible : null,
            hideAll: current2 ? current2.hideAll === true : false,
            /** 是否把官方目录外的模型也放进 dsh 选择器 */
            includeUnofficial: current2 ? current2.includeUnofficial === true : false,
            /**
             * 每模型上下文预算（`{ [modelId]: tokens }`；缺条目 = 跟随官方默认）。
             * 实际生效值按各模型上限收敛，见 /workbuddy/models 的 contextWindow。
             */
            contextWindowByModel: typeof adapter.contextWindowsSnapshot === 'function'
              ? adapter.contextWindowsSnapshot()
              : (current2?.contextWindowByModel || {}),
            /** 每模型默认参数（面板详情里编辑） */
            paramsByModel: typeof adapter.modelParamsSnapshot === 'function'
              ? adapter.modelParamsSnapshot()
              : (current2?.paramsByModel || {}),
            /** 配置里 modelDeny 排除的模型：面板据此标出来，避免"勾了也不出现"的疑惑 */
            deny: filter.deny || [],
            at: adapter.catalogCache.at,
          });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/usage',
      async handler(req, res) {
        try {
          if (req.method === 'DELETE') {
            if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
            // 账本由桥维护（内存副本 + 文件），必须让桥自己清 —— 与控制器同一条路径
            await client.clearUsage();
            return sendJson(res, 200, { ok: true, cleared: true });
          }
          const url = new URL(req.url, 'http://127.0.0.1');
          const days = Math.min(Math.max(Number(url.searchParams.get('days')) || 7, 1), 90);
          const hours = url.searchParams.get('hours') === '1';
          sendJson(res, 200, { ok: true, ...(await client.usage({ days, hours })) });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/requests',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        try {
          const url = new URL(req.url, 'http://127.0.0.1');
          const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 500);
          sendJson(res, 200, { ok: true, ...(await client.requests({ limit })) });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      /*
       * 用量上限（哪个账号的哪个模型触顶了）。
       *
       * 数据源是桥的 `/health.rateLimit` —— 它按「账号 + 模型」统计最近 10 分钟
       * 最终返回给客户端的 429 / 额度上限，是**唯一**知道"这个号这个模型满没满"
       * 的地方。之前它只被自动切号用，面板上一个字都看不到，用户只能靠
       * "请求突然全红"猜。
       *
       * 返回三种状态，别把它们混成一句"失败"：
       *   quota              账号级额度上限（6004 / 14018）—— 换模型才有用
       *   account_restricted 账号被风控（11140）—— 重新登录无效，只能换号
       *   rate_limit         瞬时限流（14003 / 429）—— 等一下就好
       *
       * 读操作：只暴露账号 id / 昵称（都不是密钥），不返回 token。
       */
      kind: 'exact',
      path: '/workbuddy/limits',
      async handler(req, res) {
        if (readOnly(req, res)) return;
        try {
          sendJson(res, 200, { ok: true, ...(await limitsSnapshot()) });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/log',
      async handler(req, res) {
        try {
          if (req.method === 'DELETE') {
            if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
            // 桥持有 bridge.log 的追加 fd：截断后它从新文件末尾继续（O_APPEND），与控制器一致
            try {
              writeFileSync(supervisor.logPath, '');
              return sendJson(res, 200, { ok: true, cleared: true });
            } catch (error) {
              return sendJson(res, 500, { ok: false, cleared: false, error: String(error?.message || error) });
            }
          }
          /*
           * ## GET 也必须要求面板头（实测缺陷，2026-11-06）
           *
           * 原先这里只给 DELETE 加了 `guard`，GET 什么都没有 —— 而同文件所有写路由
           * 都要 `x-workbuddy-panel: 1`、所有读路由都走 `readOnly()`。这一条两样都缺。
           *
           * 后果不是"多读了点日志"：桥在**未显式配置令牌**时会把
           * `WORKBUDDY_LOCAL_TOKEN=<值>` 打到 stdout（见 workbuddy-bridge.mjs 的启动
           * banner），而 stdout 正是 `bridge.log`。于是同机任何进程、以及**任意网页**
           * （`fetch('http://127.0.0.1:PORT/workbuddy/log')` 是简单请求，不触发 CORS
           * 预检）都能直接读到明文令牌，拿到它就能调用桥、白嫖账号额度。
           *
           * 实测（`.tmp-audit2/t9b`）：无头 GET → 200，body 里直接是
           * `WORKBUDDY_LOCAL_TOKEN=SECRET-TOKEN-FROM-LOG-...`。
           *
           * 现在：非面板调用一律 403，与 DELETE 同口径。
           */
          if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
          const url = new URL(req.url, 'http://127.0.0.1');
          const lines = Math.min(Math.max(Number(url.searchParams.get('lines')) || 200, 1), 2000);
          sendJson(res, 200, {
            ok: true,
            ...redactLogLines(supervisor.readLog({ lines })),
          });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/checkin',
      async handler(req, res) {
        try {
          // GET = 读状态；POST?claim=1 = 领取（写，需要面板头）；其它方法拒绝
          if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'POST') {
            return sendJson(res, 405, { ok: false, error: `${req.method} not allowed` });
          }
          const url = new URL(req.url, 'http://127.0.0.1');
          const claim = req.method === 'POST' && url.searchParams.get('claim') === '1';
          if (claim && !guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
          const result = await client.checkin({ claim });
          // 领取成功 = 上游余额变了：作废插件侧积分/签到缓存（下一次快照重取新值），
          // 否则面板最长 120 秒还显示领取前的余额
          if (claim && result?.ok !== false) onUpstreamMutation();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/checkin/accounts',
      async handler(req, res) {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          return sendJson(res, 405, { ok: false, error: `${req.method} not allowed` });
        }
        try {
          const result = await client.checkinAccounts();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/checkin/all',
      async handler(req, res) {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        // 会往每个账号各发一次领取请求：必须带面板头，避免被同机页面顺手触发
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const result = await client.checkinAll();
          if (result?.ok !== false) onUpstreamMutation();
          sendJson(res, 200, { ok: true, ...result });
        } catch (error) {
          sendJson(res, 200, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/bridge',
      async handler(req, res) {
        if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'POST only' });
        if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
        try {
          const body = await readJsonBody(req);
          const action = String(body?.action || 'status');
          if (action === 'start') {
            syncBridgeAccountConfig();
            // 用户显式点「启动桥」：即使 autoStart=false 也允许（manual）
            const result = await supervisor.ensure({ manual: true });
            refreshModelCatalog();
            onUpstreamMutation();
            return sendJson(res, 200, { ok: result.ok, action, result });
          }
          if (action === 'stop') {
            const result = await supervisor.stop();
            adapter.invalidate();
            onUpstreamMutation();
            return sendJson(res, 200, { ok: result.ok, action, result });
          }
          if (action === 'restart') {
            syncBridgeAccountConfig();
            const result = await supervisor.ensure({ restart: true, manual: true });
            refreshModelCatalog();
            onUpstreamMutation();
            return sendJson(res, 200, { ok: result.ok, action, result });
          }
          const probe = await supervisor.probe();
          return sendJson(res, 200, { ok: true, action: 'status', result: probe });
        } catch (error) {
          log('panel bridge action failed', error);
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/console',
      async handler(req, res) {
        try {
          if (req.method !== 'POST') {
            if (readOnly(req, res)) return;
            const probe = await consoleSupervisor.probe({ cached: false });
            return sendJson(res, 200, { ok: true, url: consoleSupervisor.url, state: probe.state, error: probe.error || '', managed: consoleSupervisor.spawnedPid !== null });
          }
          if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
          const body = await readJsonBody(req);
          const action = String(body?.action || 'start');
          if (action === 'stop') {
            const result = await consoleSupervisor.stop();
            return sendJson(res, 200, { ok: result.ok, action, url: consoleSupervisor.url, result });
          }
          const withTray = body?.tray === true || action === 'start-tray';
          const result = await consoleSupervisor.ensure({});
          const tray = withTray && result.ok && typeof consoleSupervisor.launchTray === 'function'
            ? consoleSupervisor.launchTray()
            : (withTray ? { ok: false, skipped: true, reason: 'unavailable' } : undefined);
          /*
           * 用户点了「启动控制台」→ 就绪后**直接用系统浏览器打开**。
           *
           * 不再依赖控制台自己的 DASHBOARD_OPEN_BROWSER（插件拉起它时恒为 0）：
           * 那是进程级开关，一旦为 1，dsh 后台自动拉起、闲置退出后重新拉起都会
           * 弹窗。这里按"这一次点击"打开一次，语义才对。打不开浏览器不影响服务
           * 本身，所以把结果如实带回，面板据此提示"请手动打开"。
           *
           * `typeof` 守卫是必要的：装配测试的桩 supervisor 不一定实现它，
           * 缺一个可选能力不该让「启动控制台」整条链路 500。
           */
          const opened = result.ok && typeof consoleSupervisor.openInBrowser === 'function'
            ? consoleSupervisor.openInBrowser()
            : { ok: false, error: 'openInBrowser unavailable' };
          return sendJson(res, 200, {
            ok: result.ok,
            action: withTray ? 'start-tray' : 'start',
            url: consoleSupervisor.url,
            opened: opened.ok === true,
            ...(tray !== undefined ? { tray } : {}),
            ...(opened.ok === false && opened.error && typeof consoleSupervisor.openInBrowser === 'function'
              ? { openError: opened.error }
              : {}),
            result,
          });
        } catch (error) {
          log('panel console action failed', error);
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    {
      kind: 'exact',
      path: '/workbuddy/migrate',
      async handler(req, res) {
        try {
          if (req.method === 'POST') {
            if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
            const body = await readJsonBody(req);
            const dryRun = body?.dryRun === true;
            const result = cleanLegacyRoutes({ settingsPath: paths.settingsPath, patchPath: paths.patchPath, provider, dryRun });
            log(`legacy cleanup ${dryRun ? '(dry-run) ' : ''}changed=${result.changed}`);
            return sendJson(res, 200, { ok: true, ...result });
          }
          if (readOnly(req, res)) return;
          const detected = detectLegacyRoutes({ settingsPath: paths.settingsPath, patchPath: paths.patchPath, provider });
          sendJson(res, 200, { ok: true, ...detected });
        } catch (error) {
          sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
    // 控制台域的功能（账号 / 诊断 / 体检 / 对话测试 / 自动签到开关）原样透传，
    // 白名单见 consoleApi.mjs —— 单写者，两边状态才不会各说一套。
    {
      kind: 'prefix',
      path: CONSOLE_API_PREFIX,
      handler: createConsoleApiHandler({
        consoleSupervisor,
        log,
        onUpstreamMutation,
        onAccountSwitch: refreshModelCatalog,
      }),
    },

    /*
     * WorkBuddy 对话导入。
     *
     * GET  /workbuddy/import           盘点（标题 / 消息数 / cwd / 是否已导入）
     * POST /workbuddy/import           执行导入，body: {sessionIds?, cwd?, force?, dryRun?}
     *
     * 该路由可触发导入、force 覆盖与 merge 删除/隔离目录，必须与同文件其他写路由
     * 同口径：GET/POST 都要求面板头 `x-workbuddy-panel: 1`（挡同机网页的简单请求），
     * POST 还要求 `Content-Type: application/json`。
     */
    {
      kind: 'exact',
      path: '/workbuddy/import',
      async handler(req, res) {
        try {
          if (!guard(req)) return sendJson(res, 403, { ok: false, error: 'missing x-workbuddy-panel header' });
          if (req.method === 'GET') {
            const url = new URL(req.url, 'http://127.0.0.1');
            if (url.searchParams.get('progress') === '1') {
              return sendJson(res, 200, { ok: true, progress: importProgress });
            }
            const clientId = url.searchParams.get('client') || '';
            /* 盘点在 worker 中解析；客户端断开时通过 AbortSignal 提前结束（响应已发完则忽略）。 */
            const scanController = new AbortController();
            const onScanClose = () => { if (!res.writableEnded) scanController.abort(); };
            if (typeof res.on === 'function') res.on('close', onScanClose);
            let list;
            try {
              list = await listSessions(
                { clientId: clientId || undefined },
                { signal: scanController.signal },
              );
            } catch (error) {
              if (scanController.signal.aborted) return;
              throw error;
            } finally {
              if (typeof res.off === 'function') res.off('close', onScanClose);
              else if (typeof res.removeListener === 'function') res.removeListener('close', onScanClose);
            }
            if (res.writableEnded) return;

            /*
             * 账号昵称从**桥**取，不从登录文件直接读。
             *
             * 原因：登录文件里 4 个账号有 3 个的 nickname 被 AtRest 加密成
             * `{$wbEncrypted:1, envelope:"…"}`，我们这边没密钥解不开 ——
             * 直接读会得到 [object Object]（实测踩过）。桥有密钥。
             *
             * 用 `/v1/accounts/names` 而不是 `/v1/checkin/accounts`：
             * 后者会逐个打上游拿签到状态，十几秒还可能超时；这里只需要昵称。
             *
             * 桥没跑或读失败时不阻塞：退回登录文件里的明文（通常只有 1 个），
             * 再退回 uid 短码。
             */
            let nicknames = new Map();
            try {
              const names = await client.accountNames();
              for (const [uid, nick] of Object.entries(names?.names || {})) {
                const v = String(nick || '').trim();
                if (uid && v) nicknames.set(String(uid), v);
              }
            } catch {
              /* 桥没跑：走下面兜底 */
            }
            if (!nicknames.size) nicknames = readAccountNicknames();

            const clients = groupByClientAndUser(list, nicknames);
            /* 也把本机装了但还不支持的客户端报出来（Qoder / Codex），
               免得用户以为"没检测到" */
            const detected = detectClients();
            return sendJson(res, 200, {
              ok: true,
              total: list.length,
              imported: list.filter((s) => s.exists).length,
              clients,
              detected,
            });
          }

          if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: 'method not allowed' });

          const contentType = String(req.headers['content-type'] || '').toLowerCase();
          if (!contentType.startsWith('application/json')) {
            return sendJson(res, 415, { ok: false, error: 'content-type must be application/json' });
          }
          if (importBusy) {
            return sendJson(res, 409, { ok: false, busy: true, error: '已有导入任务在运行，请稍后再试' });
          }
          /*
           * 先占锁、再 await 读体：旧实现的检查在 await 之前、置位在 await 之后，
           * 两个并发 POST 都能穿过检查，各自跑一遍 importRequest（force 清理会互删目录）。
           * 读体失败/非法 JSON 也必须释放锁，且不能把非法请求当空 body 触发全量导入。
           */
          importBusy = true;
          let body;
          try {
            body = await readStrictJsonObjectBody(req);
          } catch (error) {
            importBusy = false;
            importProgress = { ...importProgress, running: false, finishedAt: Date.now(), current: '' };
            const status = error?.code === 'BODY_TOO_LARGE' ? 413 : 400;
            return sendJson(res, status, { ok: false, error: String(error?.message || error) });
          }

          /*
           * 统一走 workbuddy-import.mjs 的 runImportRequest：
           *   · action === 'merge'：合并重复的会话目录（同一 cwd 的不同编码写法）
           *   · 默认 import：映射 keys / sessionIds / clientId / userId / cwd / force / minMsgs / dryRun
           *
           * 之前这里手工拼 importSessions 参数，**漏了 clientId / userId** ——
           * 面板「导入此账号 / 导入此客户端」于是会变成全量导入。集中到共享入口
           * 后两条 HTTP 路由（插件 + 控制台）不会再各写一份而漂移。
           */
          const controller = new AbortController();
          importProgress = {
            running: true,
            action: String(body?.action || 'import'),
            done: 0,
            total: 0,
            current: '',
            startedAt: Date.now(),
            finishedAt: 0,
          };
          let disconnected = false;
          const onClose = () => {
            if (!res.writableEnded) {
              disconnected = true;
              controller.abort();
            }
          };
          if (typeof res.on === 'function') res.on('close', onClose);
          try {
            const payload = await importRequest(body, {
              signal: controller.signal,
              onProgress: (p) => {
                if (p && typeof p === 'object') {
                  importProgress = {
                    ...importProgress,
                    done: Number(p.done) || 0,
                    total: Number(p.total) || 0,
                    current: String(p.item?.title || p.item?.sessionId || ''),
                  };
                }
              },
            });
            log(`对话导入 ${body?.dryRun ? '(dry-run) ' : ''}${payload.action || 'import'} 导入 ${payload.imported ?? 0} / 跳过 ${payload.skipped ?? 0} / 失败 ${payload.failed ?? 0}`);
            if (disconnected) return;
            return sendJson(res, 200, payload);
          } finally {
            importBusy = false;
            importProgress = { ...importProgress, running: false, finishedAt: Date.now(), current: '' };
            if (typeof res.off === 'function') res.off('close', onClose);
            else if (typeof res.removeListener === 'function') res.removeListener('close', onClose);
          }
        } catch (error) {
          log('对话导入失败', error);
          return sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      },
    },
  ];
}

/**
 * 把路由表挂到 dsh 的 Web 载体上。
 * @param {object} target 要么是 webServer 服务本身，要么是一个能 `get('webServer')` 的 ctx
 * @returns {() => void} 幂等 disposer
 */
export function mountRoutes(target, routes, log = () => {}) {
  const webServer = typeof target?.register === 'function' ? target : target?.get?.('webServer');
  if (!webServer) {
    log('webServer 服务不可用，面板数据面未挂载（GUI 面板会显示离线）');
    return () => {};
  }
  const disposers = [];
  for (const route of routes) {
    try {
      disposers.push(webServer.register({ kind: route.kind, path: route.path, handler: route.handler }));
    } catch (error) {
      log(`挂载路由 ${route.path} 失败`, error);
    }
  }
  log(`已挂载 ${disposers.length}/${routes.length} 条面板路由`);
  return () => { for (const dispose of disposers.splice(0)) { try { dispose(); } catch { /* 忽略 */ } } };
}
