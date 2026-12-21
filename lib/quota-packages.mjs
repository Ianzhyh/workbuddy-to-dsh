/**
 * 积分套餐分组、到期计算与格式化纯函数（无 IO，Node / 浏览器共用）。
 *
 * 与插件面板（`dsh-plugin/lib/client.js`）保持同一套聚合与排序口径：
 *   - 按 `name + monthly` 合并同名套餐；
 *   - 组内再按 `expiresAt` 合并同一到期批次，按最近到期日升序、剩余额度降序排列；
 *   - 组间按最近到期日升序（无到期日排最后）、剩余额度降序排列。
 */

const DAY_MS = 86_400_000;

/**
 * @typedef {object} QuotaPackageInput
 * @property {string} [name]
 * @property {number} [remain]
 * @property {number} [size]
 * @property {boolean} [monthly]
 * @property {string} [expiresAt]
 */

/**
 * @typedef {object} QuotaBatch
 * @property {string} expiresAt
 * @property {number} ms
 * @property {number} remain
 * @property {number} size
 * @property {number} count
 */

/**
 * @typedef {object} QuotaPackageGroup
 * @property {string} key
 * @property {string} name
 * @property {boolean} monthly
 * @property {number} remain
 * @property {number} size
 * @property {number} count
 * @property {QuotaBatch[]} expiries
 * @property {QuotaBatch | null} nearest
 */

/** 解析到期时间（兼容 ISO 与 `YYYY-MM-DD HH:mm:ss` 墙钟串）；无效返回 0。 */
export function parseQuotaExpiryMs(value) {
  if (!value) return 0;
  const text = String(value).trim();
  if (!text) return 0;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(text) ? text.replace(' ', 'T') : text;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : 0;
}

/** 取时间戳所在本地日历日的 00:00:00。 */
export function localDayStart(ms) {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

/** 按本地日历日计算距离到期的整天数（0 = 今天，1 = 明天，<0 = 已过期）。 */
export function quotaDaysUntil(ms, now = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  return Math.round((localDayStart(ms) - localDayStart(now)) / DAY_MS);
}

/** 积分格式：最多保留 3 位小数，去掉多余尾零；极小正值显示 `<0.001`。 */
export function quotaQty(n, en = false) {
  const value = Number(n);
  if (!Number.isFinite(value)) return '—';
  if (value > 0 && value < 0.001) return '<0.001';
  if (Number.isInteger(value)) return value.toLocaleString(en ? 'en-US' : 'zh-CN');
  const rounded = Math.round(value * 1000) / 1000;
  return Number.isInteger(rounded)
    ? rounded.toLocaleString(en ? 'en-US' : 'zh-CN')
    : String(rounded);
}

/** 格式化到期日（当年省去跨年年份 `MM-DD`，跨年带 `YYYY-MM-DD`）。 */
export function fmtQuotaDay(ms, now = Date.now()) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const d = new Date(ms);
  const md = `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return d.getFullYear() === new Date(now).getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

/** 格式化相对到期天数。 */
export function fmtQuotaRelative(days, en = false) {
  if (days === null || days === undefined || !Number.isFinite(days)) return '';
  if (days < 0) return en ? 'expired' : '已过期';
  if (days === 0) return en ? 'today' : '今天';
  if (days === 1) return en ? 'tomorrow' : '明天';
  return en ? `in ${days} days` : `${days} 天后`;
}

/** 剩余占比百分比（0..100）。 */
export function quotaPct(remain, size) {
  const r = Number(remain) || 0;
  const s = Number(size) || 0;
  if (!(s > 0)) return 0;
  return Math.max(0, Math.min(100, (r / s) * 100));
}

/** 剩余占比颜色档位：`<=10%` 告急、`<=30%` 偏低、其余正常。 */
export function quotaTone(remain, size) {
  const r = Number(remain) || 0;
  const s = Number(size) || 0;
  const ratio = s > 0 ? r / s : 1;
  return ratio <= 0.1 ? 'bad' : ratio <= 0.3 ? 'warn' : 'ok';
}

/**
 * 把原始套餐列表按 `(name, monthly)` 与到期批次聚合并排序。
 *
 * @param {QuotaPackageInput[] | null | undefined} packages
 * @returns {QuotaPackageGroup[]}
 */
export function groupQuotaPackages(packages) {
  if (!Array.isArray(packages) || !packages.length) return [];
  /** @type {Map<string, { key: string, name: string, monthly: boolean, remain: number, size: number, count: number, expiries: Map<string, QuotaBatch> }>} */
  const byName = new Map();
  for (const p of packages) {
    if (!p || typeof p !== 'object') continue;
    const name = String(p.name || '').trim() || '(未命名套餐)';
    const monthly = p.monthly === true;
    const key = `${name}\u0000${monthly ? 'm' : 'o'}`;
    const remain = Number(p.remain) || 0;
    const size = Number(p.size) || 0;
    const expiresAt = String(p.expiresAt || '');
    const ms = parseQuotaExpiryMs(expiresAt);
    let group = byName.get(key);
    if (!group) {
      group = { key, name, monthly, remain: 0, size: 0, count: 0, expiries: new Map() };
      byName.set(key, group);
    }
    group.remain += remain;
    group.size += size;
    group.count += 1;
    const prev = group.expiries.get(expiresAt);
    if (prev) {
      prev.remain += remain;
      prev.size += size;
      prev.count += 1;
    } else {
      group.expiries.set(expiresAt, { expiresAt, ms, remain, size, count: 1 });
    }
  }
  /** @type {QuotaPackageGroup[]} */
  const groups = [...byName.values()].map((group) => {
    const expiries = [...group.expiries.values()].sort((a, b) => {
      if (a.ms && b.ms) return a.ms - b.ms || b.remain - a.remain;
      if (a.ms) return -1;
      if (b.ms) return 1;
      return b.remain - a.remain;
    });
    const dated = expiries.filter((entry) => entry.ms > 0);
    return { ...group, expiries, nearest: dated[0] || null };
  });
  groups.sort((a, b) => {
    const am = a.nearest ? a.nearest.ms : Infinity;
    const bm = b.nearest ? b.nearest.ms : Infinity;
    if (am !== bm) return am - bm;
    return b.remain - a.remain;
  });
  return groups;
}
