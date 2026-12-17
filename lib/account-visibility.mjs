/**
 * 账号「隐藏」的匹配与自动放回规则 —— **纯函数，无 IO**。
 *
 * ## 为什么单独抽一层
 *
 * 1. `.state.json` 的 `hiddenAccounts` 是历史遗留的字符串表：
 *    - 早期版本按**完整路径**记过 `workbuddy-desktop.info`（新旧目录同名）；
 *    - 后来按**登录文件名**记；
 *    - 某版 `/api/account/hidden` 又把列表里的展示名
 *      `workbuddy-desktop.info（.workbuddy\auth）` 写了进去。
 *    而 `listAccountFiles()` 的 `entry.name` 现在是展示名，直接 `hidden.has(entry.name)`
 *    会让旧记录全部对不上 —— 最典型的事故是：当前生效账号明明已经恢复可用，
 *    却因为旧目录里几份同账号的旧快照被按文件名隐藏，整行仍被折叠成「已隐藏」。
 *
 * 2. 用户要求「账号有用了就不要隐藏」。但「隐藏」按钮本身仍然要保留：
 *    主动隐藏一个**正在可用**的账号不能被下一次轮询立刻放出来。
 *    所以隐藏时在 `hiddenAccountMeta` 里记下「当时是否可用」：
 *      - `usable:true`（手动隐藏可用账号）→ 只要它仍然可用，就保持隐藏；
 *        一旦失效（过期 / 上游 401）标记成 `usable:false`，此后恢复可用时自动放回；
 *      - `usable:false` / 旧版本遗留（没有 meta）→ 一旦重新可用（生效中，或上游
 *        校验成功）就自动放回。
 *
 * 3. 上游校验（`/v1/quota/all` 的账号行）是主要证据：
 *    本地能解开令牌不代表上游认它（实测有账号本地 `usable:true`、配额请求 401）。
 *    有上游行时以「无 error 且拿到数值余额」为准；没有上游行（桥没跑 / 单测）
 *    时只在明确是「曾失效后恢复」(`usable:false`) 的情况下按本地「解的开 + 未过期」
 *    放回，遗留的未知状态保守地不自动放回。
 */

/** 路径/文件名/展示名统一成同一把匹配键（大小写不敏感，斜杠统一）。 */
export function normalizeHiddenKey(value) {
  return String(value ?? '').trim().replace(/\\/gu, '/').toLowerCase();
}

function baseNameOf(normalized) {
  const i = normalized.lastIndexOf('/');
  return i >= 0 ? normalized.slice(i + 1) : normalized;
}

/**
 * 这条隐藏记录是否命中该登录文件条目。
 *
 * 三种历史写法分开匹配，不能把「完整路径」退化成 basename 去碰瓷：
 *   - 带分隔符的完整路径 → 只与 `entry.path` 精确比较；
 *   - 带目录后缀的展示名 → 只与 `entry.name`（展示名）比较；
 *   - 裸文件名 → 与 `entry.fileName`（或 path 的 basename）比较（老版本按文件名记账）。
 */
export function hiddenTokenMatchesEntry(token, entry) {
  const t = normalizeHiddenKey(token);
  if (!t || !entry || typeof entry !== 'object') return false;
  const path = normalizeHiddenKey(entry.path);
  const fileName = normalizeHiddenKey(entry.fileName) || (path ? baseNameOf(path) : '');
  const display = normalizeHiddenKey(entry.name);
  if (t === path || t === display) return true;
  if (!t.includes('/')) return t === fileName;
  return false;
}

/** 该条目是否被隐藏清单里任意一条记录命中。 */
export function isEntryHidden(entry, hiddenTokens) {
  const list = hiddenTokens instanceof Set ? [...hiddenTokens] : (Array.isArray(hiddenTokens) ? hiddenTokens : []);
  return list.some((t) => hiddenTokenMatchesEntry(t, entry));
}

function entryFresh(entry, now) {
  const remaining = Number(entry?.remainingMs);
  if (Number.isFinite(remaining)) return remaining > 0;
  const expiresAt = Number(entry?.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt > now;
}

/** 上游错误里哪些明确说明「这个账号现在用不了」（401 未授权 / 令牌过期）。 */
export function upstreamAuthError(row) {
  if (!row || !row.error) return false;
  return /HTTP\s*401|\b401\b|unauthor|invalid[^a-z]*(token|credential)|token[^a-z]*(expired|invalid)|expired/i.test(String(row.error));
}

/**
 * 把上游实测结果落到账号列表上（在 `listAccounts()` 之后调用）。
 *
 * ## 为什么需要这一层
 *
 * `listAccountFiles()` 的 `usable` 只表示「本机解得开信封 + JWT 的 exp 还没到」。
 * 但 JWT 的 exp 只是签发时写的寿命，**不代表上游还认它**：账号在别处被登出、
 * 会话被服务端撤销（实测 `/billing/...` 与 `/v3/config` 均回 401，refresh 回
 * `12153 invalid_grant: session revoked`）时，本地文件看起来仍然「剩余约 27 天」。
 *
 * 之前界面只凭 `usable` 给绿标「可用 / 使用中」，于是把一个上游已拒绝的号
 * 显示得好好的，自动换号还会把它当候选切过去，随后请求全部 401。
 *
 * 这里用 `/v1/quota/all` 的逐账号实测行做裁决：
 *   - 行里是明确的鉴权失败（401 / token 过期 / unauthorized）→ 该账号不可用：
 *     `usable=false`、`authInvalid=true`、`error` 写明原因（上游 401，需要重新登录该账号）；
 *   - 其它错误（超时 / 网关 5xx / 余额接口偶发）→ 不算账号失效，只挂 `upstreamWarning`；
 *   - 该行成功（有数值余额或无 error）→ `authInvalid=false`，不改本地 usable。
 *
 * 直接原地修改数组里的账号对象并返回该数组（调用方随后发响应 / 交给自己选号函数）。
 *
 * @param {any[]} accounts `listAccounts().accounts` 或 `listAccountFiles().accounts`
 * @param {Array<{uid?:string, total?:number|null, error?:string}>|null} rows `/v1/quota/all` 的 accounts
 * @returns {any[]}
 */
export function annotateAccountUpstreamHealth(accounts, rows) {
  if (!Array.isArray(accounts)) return accounts;
  if (!Array.isArray(rows)) return accounts;
  /*
   * 对齐 dsh-connect-workbuddy 的证据规则（issue #305/#316）：
   * /v1/quota/all 的 HTTP 401 可能是网关边缘拒绝（HTML 页面），**不证明登录会话被吊销**；
   * 同一 token 可能被某条路径拒绝而其它路径正常。所以这里只记录余额读取失败的事实
   * （balanceError 由调用方填），不再据此把账号 usable 置 false / authInvalid=true。
   * 结论性吊销（业务 JSON 12153 / 刷新跳 401/403 / invalid_grant）由桥的逐账号健康存储
   * (lib/account-health.mjs) 给出，经 annotateAccountsHealth 附到账号上。
   */
  const byUid = new Map();
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const uid = String(r.uid ?? '').trim();
    if (uid && !byUid.has(uid)) byUid.set(uid, r);
  }
  for (const a of accounts) {
    if (!a || typeof a !== 'object') continue;
    const id = String(a.userId || a.account || '').trim();
    const row = id ? byUid.get(id) : null;
    if (!row) continue;
    if (row.error) {
      a.upstreamWarning = String(row.error).slice(0, 160);
      if (upstreamAuthError(row)) a.balanceError = `余额读取 401（未证实吊销）：${String(row.error).slice(0, 80)}`;
    } else {
      delete a.upstreamWarning;
    }
  }
  return accounts;
}

/**
 * 计算一次「隐藏清单对该重新可见」的计划。
 *
 * @param {object} input
 * @param {any[]} input.files `listAccountFiles().accounts`（未折叠的全部登录文件）
 * @param {any[]} input.accounts `listAccounts().accounts`（每账号一行的代表行）
 * @param {string[]} input.hidden `.state.json` 里的 hiddenAccounts 原表
 * @param {Record<string, {usable?: boolean, at?: number}>} [input.meta] hiddenAccountMeta
 * @param {Array<{uid?: string, aliasKey?: string, key?: string, account?: string, name?: string, total?: number|null, error?: string, unlimited?: boolean}>|null} [input.upstream]
 *   `/v1/quota/all` 的 accounts 行；null/未提供 = 没有上游证据
 * @param {Record<string, {usable?: boolean, at?: number}>} [input.readMeta]
 *   磁盘上实际保存的隐藏旁注（用于判断「有没有变化、要不要写盘」；缺省用 meta）
 * @param {number} [input.now]
 * @returns {{hidden: string[], meta: Record<string, any>, remove: string[], revealed: Array<{key: string, reason: string, tokens: string[]}>, markedDead: string[], changed: boolean}}
 */
export function planAccountVisibility(input = /** @type {any} */ ({})) {
  const { files = [], accounts = [], hidden = [], meta = {}, upstream = null, readMeta = null, now = Date.now() } = input || {};
  const hiddenList = (Array.isArray(hidden) ? hidden : []).filter((t) => typeof t === 'string' && t.trim());
  const nextMeta = {};
  for (const [k, v] of Object.entries(meta && typeof meta === 'object' ? meta : {})) {
    if (!v || typeof v !== 'object') continue;
    nextMeta[normalizeHiddenKey(k)] = { usable: v.usable === true, at: Number(v.at) || 0 };
  }
  const remove = new Set();
  const revealed = [];
  const markedDead = [];
  if (!hiddenList.length) return { hidden: [], meta: {}, remove: [], revealed, markedDead, changed: false };

  const rawFiles = Array.isArray(files) ? files.filter((f) => f && typeof f === 'object') : [];
  const reps = Array.isArray(accounts) ? accounts.filter((a) => a && typeof a === 'object') : [];
  const groups = new Map();
  const groupKeyOf = (e) => String(e.aliasKey || e.account || e.userId || e.name || '');
  for (const f of rawFiles) {
    const key = groupKeyOf(f);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  for (const rep of reps) {
    const key = groupKeyOf(rep);
    if (!groups.has(key)) groups.set(key, [rep]);
  }
  const repByKey = new Map(reps.map((r) => [groupKeyOf(r), r]));
  const hasUpstream = Array.isArray(upstream);
  const rows = hasUpstream ? (upstream || []).filter((r) => r && typeof r === 'object' && (r.uid || r.aliasKey || r.key)) : [];
  const quotaByKey = new Map();
  for (const r of rows) {
    for (const k of [r.aliasKey, r.key, r.uid, r.account, r.name]) {
      const key = String(k ?? '').trim();
      if (key && !quotaByKey.has(key)) quotaByKey.set(key, r);
    }
  }

  let changed = false;
  for (const [key, members] of groups) {
    const rep = repByKey.get(key) || members[0];
    const tokens = hiddenList.filter((t) => !remove.has(t) && members.some((m) => hiddenTokenMatchesEntry(t, m)));
    if (!tokens.length) continue;
    const active = members.some((m) => m.active === true) || rep.active === true;
    const localFresh = members.some((m) => m.usable === true && entryFresh(m, now));
    let upstreamOk = false;
    let upstreamDead = false;
    let sawUpstream = false;
    let groupRow = quotaByKey.get(key);
    if (!groupRow) {
      for (const m of members) {
        const hit = quotaByKey.get(String(m.userId || '')) || quotaByKey.get(String(m.uid || ''));
        if (hit) { groupRow = hit; break; }
      }
    }
    if (groupRow) {
      sawUpstream = true;
      if (!groupRow.error && (typeof groupRow.total === 'number' || groupRow.unlimited === true)) upstreamOk = true;
      // 只有明确的鉴权失败（401 / token 失效）才算「这个号死了」；网络抖动/超时不算。
      if (groupRow.error && upstreamAuthError(groupRow)) upstreamDead = true;
    }

    for (const token of tokens) {
      if (remove.has(token)) continue;
      const mk = normalizeHiddenKey(token);
      const state = nextMeta[mk] || null;
      const manualHidden = state?.usable === true;

      if (active) {
        remove.add(token);
        delete nextMeta[mk];
        revealed.push({ key, reason: 'active', tokens: [token] });
        changed = true;
        continue;
      }

      if (manualHidden) {
        // 手动隐藏的可用账号：保持隐藏；只有被证明失效时才改记「失效」，等它恢复可用再自动放回。
        const provenDead = sawUpstream ? (upstreamDead || !localFresh) : !localFresh;
        if (provenDead) {
          nextMeta[mk] = { usable: false, at: now };
          markedDead.push(token);
          changed = true;
        }
        continue;
      }

      // 旧版本遗留（无 meta）或隐藏时本来就不可用 → 出现可用证据就自动放回。
      const evidenceUsable = upstreamOk || (!sawUpstream && localFresh);
      if (evidenceUsable) {
        remove.add(token);
        delete nextMeta[mk];
        revealed.push({ key, reason: upstreamOk ? 'upstream-verified' : 'usable-again', tokens: [token] });
        changed = true;
      }
    }
  }
  // 只保留仍在隐藏表里的 meta 键（手工恢复/删除过的残留一并清掉）。
  const remaining = hiddenList.filter((t) => !remove.has(t));
  const liveKeys = new Set(remaining.map((t) => normalizeHiddenKey(t)));
  for (const k of Object.keys(nextMeta)) if (!liveKeys.has(k)) delete nextMeta[k];
  const persisted = readMeta && typeof readMeta === 'object' ? normalizeMeta(readMeta) : normalizeMeta(meta);
  const metaChanged = JSON.stringify(nextMeta) !== JSON.stringify(persisted);
  return {
    hidden: remaining,
    meta: nextMeta,
    remove: [...remove],
    revealed,
    markedDead,
    changed: changed || remaining.length !== hiddenList.length || metaChanged,
  };
}

function normalizeMeta(meta) {
  const out = {};
  for (const [k, v] of Object.entries(meta && typeof meta === 'object' ? meta : {})) {
    if (!v || typeof v !== 'object') continue;
    out[normalizeHiddenKey(k)] = { usable: v.usable === true, at: Number(v.at) || 0 };
  }
  return out;
}
