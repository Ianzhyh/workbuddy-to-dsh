/**
 * 账号健康与出池规则（纯函数，无 IO）。
 *
 * 对齐 dsh-connect-workbuddy 的证据化做法：
 *   - 只有结论性的失败才让账号长期出池：业务 JSON `12153 / Offline user session not found`、
 *     或刷新跳 401/403 / `invalid_grant / session revoked` → `credential-rejected`；
 *     账号级 11140 风控 → `account-restricted`；积分耗尽（402/14018，无重置时刻）→ `out-of-credit`。
 *   - 网关边缘的 HTML 401/403（APISIX/openresty/Authorization Required）是 `gateway-auth`：
 *     只是瞬时失败，有冷却自动回池，不判吊销（实测同一 token 可被网关某一跳拒绝而其它跳正常）。
 *   - 瞬时失败（限流 429/6004、模型繁忙 14003、网络/5xx）按上游给的 `retryAtMs`
 *     或本地冷却（30 分钟；模型繁忙 2 分钟；传输失败 60 秒）自动回池。
 *   - 瞬时失败不得覆盖结论性失败；积分耗尽只被「正余额 / 手动测试成功 / 凭据更换」清除，
 *     时间流逝与月度刷新时刻都不解除。
 */
export const COOLDOWN_UNKNOWN_MS = 30 * 60_000;
export const MODEL_BUSY_COOLDOWN_MS = 2 * 60_000;
export const TRANSPORT_COOLDOWN_MS = 60_000;

export const CONCLUSIVE = new Set(['credential-rejected', 'account-restricted', 'out-of-credit']);
export const TRANSIENT = new Set(['rate-limited', 'model-busy', 'gateway-auth', 'unavailable', 'failed']);

/** 账号 key：`<region>:<uid>`。region 取 'cn' | 'global'。 */
export function accountHealthKey(region, uid) {
  const r = String(region || '').toLowerCase() === 'global' || String(region || '').toLowerCase() === 'intl' ? 'global' : 'cn';
  return `${r}:${String(uid || '').trim()}`;
}

export function normalizeHealthEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const outcome = String(entry.outcome || '');
  if (!outcome) return null;
  const atMs = Number(entry.atMs) || 0;
  if (!atMs) return null;
  return {
    outcome,
    atMs,
    ...(Number(entry.retryAtMs) > 0 ? { retryAtMs: Number(entry.retryAtMs) } : {}),
    ...(entry.modelId ? { modelId: String(entry.modelId).slice(0, 80) } : {}),
    ...(entry.message ? { message: String(entry.message).slice(0, 240) } : {}),
    ...(entry.source ? { source: String(entry.source) } : {}),
    ...(entry.credSource ? { credSource: String(entry.credSource) } : {}),
    ...(entry.region ? { region: String(entry.region) } : {}),
    ...(entry.accountName ? { accountName: String(entry.accountName).slice(0, 80) } : {}),
    // 做出这次结论时所用凭据的签发时刻（毫秒）。之后若读到**更晚签发**的凭据，
    // 说明用户重新登录过 / 客户端续期过，旧的「登录已失效」结论必须作废。
    ...(Number(entry.issuedAt) > 0 ? { issuedAt: Number(entry.issuedAt) } : {}),
  };
}

/**
 * 凭据是否比做出结论时用的那份更新（更晚签发）。
 * 只用于结论性 `credential-rejected`：重新登录/续期后的新令牌不该继续背着旧红标。
 * 同一账号的多份旧快照签发时间都早于失败时刻 → 不会被误清。
 */
export function shouldClearHealthForNewCredential(entry, credIssuedAt) {
  const e = normalizeHealthEntry(entry);
  if (!e || e.outcome !== 'credential-rejected') return false;
  const issued = Number(credIssuedAt) || 0;
  if (!(issued > 0)) return false;
  const baseline = Number(e.issuedAt) > 0 ? Number(e.issuedAt) : Number(e.atMs) || 0;
  return issued > baseline;
}

/** 账号所属区域：按登录域名判定（与桥 regionOfDomain 同口径）。 */
export function accountRegionOf(account) {
  const d = String(account?.domain || '').toLowerCase();
  return /workbuddy\.ai|workbuddy\.cc|codebuddy\.ai/.test(d) ? 'global' : 'cn';
}

export function normalizeHealthStore(raw) {
  const accounts = {};
  const src = raw && typeof raw === 'object' && raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : {};
  for (const [k, v] of Object.entries(src)) {
    const e = normalizeHealthEntry(v);
    if (e && typeof k === 'string' && k) accounts[k] = e;
  }
  return { v: 1, accounts };
}

/** 是否网关边缘 HTML 401/403（不判吊销）。 */
export function isGatewayEdgeAuth(status, text) {
  if (status !== 401 && status !== 403) return false;
  const s = String(text || '').toLowerCase();
  return /openresty|apisix|authorization required|<html|<\/html>|<head>/.test(s);
}

/**
 * 桥的失败分类(`kind`) → 健康 outcome。
 * `kind` 可以来自 classifyUpstreamFailure 或刷新跳结论。
 * 返回 null 表示这次失败不归咎于账号、不写健康记录。
 */
/**
 * @param {string} kind
 * @param {{ verdict?: any, now?: number, model?: string }} [opts]
 */
export function outcomeFromKind(kind, opts = {}) {
  const { verdict = null, now = Date.now() } = opts || {};
  switch (kind) {
    case 'rate_limit': return { outcome: 'rate-limited', retryAtMs: verdict?.resetAt ? Number(verdict.resetAt) : now + COOLDOWN_UNKNOWN_MS };
    case 'model_busy': return { outcome: 'model-busy', retryAtMs: now + MODEL_BUSY_COOLDOWN_MS };
    case 'quota':
      if (verdict?.noResetTime) return { outcome: 'out-of-credit' };
      return { outcome: 'rate-limited', ...(verdict?.resetAt ? { retryAtMs: Number(verdict.resetAt) } : { retryAtMs: now + COOLDOWN_UNKNOWN_MS }) };
    case 'session_dead':
    case 'credential_revoked': return { outcome: 'credential-rejected' };
    case 'account_restricted': return { outcome: 'account-restricted' };
    case 'gateway_auth':
    case 'auth': return { outcome: 'gateway-auth', retryAtMs: now + TRANSPORT_COOLDOWN_MS };
    case 'unavailable': return { outcome: 'unavailable', retryAtMs: now + TRANSPORT_COOLDOWN_MS };
    case 'server': return { outcome: 'unavailable', retryAtMs: now + COOLDOWN_UNKNOWN_MS };
    case 'network': return { outcome: 'failed', retryAtMs: now + TRANSPORT_COOLDOWN_MS };
    // 不归咎于账号：请求/内容/模型/队列/取消
    case 'client':
    case 'parameter':
    case 'policy_blocked':
    case 'context_overflow':
    case 'channel':
    case 'queue':
    case 'model_not_found':
    case 'model_quota':
    case 'model_dead':
      return null;
    default:
      return null;
  }
}

/**
 * 合并一次新的测量。规则：
 *   - `ok` / 显式 `reset:true`：任何结论都被覆盖（手动测试成功/凭据更换/正余额到账）。
 *   - 瞬时失败不得覆盖仍有效的结论性失败（credential-rejected / account-restricted / out-of-credit）。
 *   - 其余按时间新者胜（同刻结论性优先）。
 */
export function mergeProbe(existing, update) {
  const e = normalizeHealthEntry(existing);
  const u = normalizeHealthEntry(update);
  if (!u) return e || undefined;
  if (!e) return u;
  if (u.outcome === 'ok') return Number(u.atMs) >= Number(e.atMs) ? u : e;
  if (TRANSIENT.has(u.outcome) && CONCLUSIVE.has(e.outcome)) return e;
  if (Number(u.atMs) < Number(e.atMs)) return e;
  if (Number(u.atMs) === Number(e.atMs) && TRANSIENT.has(u.outcome) && CONCLUSIVE.has(e.outcome)) return e;
  return u;
}

/** 该健康记录当前是否让账号出池；返回原因或 undefined。 */
export function exclusionOf(entry, now = Date.now()) {
  const e = normalizeHealthEntry(entry);
  if (!e) return undefined;
  switch (e.outcome) {
    case 'ok': return undefined;
    case 'credential-rejected':
    case 'account-restricted':
    case 'out-of-credit':
      return e.outcome;
    case 'rate-limited':
    case 'model-busy':
    case 'gateway-auth':
    case 'unavailable':
    case 'failed': {
      const until = Number(e.retryAtMs) || (e.atMs + (e.outcome === 'model-busy' ? MODEL_BUSY_COOLDOWN_MS : e.outcome === 'gateway-auth' || e.outcome === 'failed' ? TRANSPORT_COOLDOWN_MS : COOLDOWN_UNKNOWN_MS));
      return now >= until ? undefined : e.outcome;
    }
    default:
      return 'unavailable';
  }
}

/** 何时自动回池（毫秒时间戳）；结论性失败返回 Infinity。 */
export function recoversAtOf(entry, now = Date.now()) {
  const e = normalizeHealthEntry(entry);
  if (!e) return now;
  if (CONCLUSIVE.has(e.outcome)) return Infinity;
  if (e.outcome === 'ok') return now;
  if (Number(e.retryAtMs) > 0) return Number(e.retryAtMs);
  if (e.outcome === 'model-busy') return e.atMs + MODEL_BUSY_COOLDOWN_MS;
  if (e.outcome === 'gateway-auth' || e.outcome === 'failed') return e.atMs + TRANSPORT_COOLDOWN_MS;
  return e.atMs + COOLDOWN_UNKNOWN_MS;
}

/** 人话标签（界面与日志共用）。 */
export function healthOutcomeLabel(outcome, en = false) {
  const map = {
    'ok': ['可用', 'OK'],
    'rate-limited': ['暂时受限（限流/用量上限）', 'Temporarily limited'],
    'model-busy': ['模型繁忙（稍后自动恢复）', 'Model busy'],
    'out-of-credit': ['积分耗尽（等签到/充值或手动测试）', 'Out of credits'],
    'credential-rejected': ['登录已失效（需要重新登录）', 'Session rejected (re-login)'],
    'account-restricted': ['账号被上游限制使用', 'Account restricted'],
    'gateway-auth': ['网关边缘拒绝（临时）', 'Gateway edge rejection'],
    'unavailable': ['连不上上游 / 上游故障（稍后自动恢复）', 'Unavailable'],
    'failed': ['请求失败（未证实账号问题）', 'Failed'],
  };
  const hit = map[outcome];
  return hit ? (en ? hit[1] : hit[0]) : (en ? 'Unknown' : '未知');
}

/**
 * 给控制台/插件账号列表附上健康结论（原地）。
 * @param {any[]} accounts
 * @param {Record<string, any>} accountsHealth health store 的 accounts 字段
 * @param {number} now
 */
export function annotateAccountsHealth(accounts, accountsHealth, now = Date.now(), opts = {}) {
  if (!Array.isArray(accounts)) return accounts;
  const store = accountsHealth && typeof accountsHealth === 'object' ? accountsHealth : {};
  /** 本轮上游实测**成功读到余额**的 uid：这是「这份凭据上游还认」的直接证据，旧的吊销结论立即作废。 */
  const authed = opts && opts.authedUids instanceof Set ? opts.authedUids : null;
  /** 本轮上游实测读到**正余额**的 uid：旧的「积分耗尽」结论作废。 */
  const positive = opts && opts.positiveUids instanceof Set ? opts.positiveUids : null;
  for (const a of accounts) {
    if (!a || typeof a !== 'object') continue;
    const region = /workbuddy\.ai|workbuddy\.cc|codebuddy\.ai/i.test(String(a.domain || '')) ? 'global' : 'cn';
    const uid = String(a.userId || '').trim();
    const entry = uid ? normalizeHealthEntry(store[accountHealthKey(region, uid)]) : null;
    if (!entry) continue;
    if (entry.outcome === 'credential-rejected' && authed && authed.has(uid)) continue;
    // 桌面侧登出吊销（credSource === 'desktop'）只作废桌面会话，不把已拥有健康插件 OAuth 凭据的同一账号标死。
    if (entry.outcome === 'credential-rejected' && entry.credSource === 'desktop' && a.hasPlugin === true && a.preferredSource === 'plugin') {
      a.desktopRevoked = true;
      continue;
    }
    if (entry.outcome === 'out-of-credit' && positive && positive.has(uid)) continue;
    const excludedBy = exclusionOf(entry, now);
    a.health = { ...entry, excludedBy: excludedBy || null, label: healthOutcomeLabel(entry.outcome, false) };
    if (excludedBy) {
      a.available = false;
      if (excludedBy === 'credential-rejected') {
        a.authInvalid = true;
        a.origUsable = a.origUsable ?? (a.usable === true);
        a.usable = false;
        a.error = `登录会话已失效（${entry.message ? String(entry.message).slice(0, 120) : '上游确认 12153 / 刷新被拒'}）：需要重新登录该账号`;
      }
    } else if (a.authInvalid === true && entry.outcome === 'ok') {
      a.authInvalid = false;
    }
  }
  return accounts;
}
