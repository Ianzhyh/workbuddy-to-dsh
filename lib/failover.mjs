/**
 * 账号限流自动切号的共享判定 —— **纯函数，无 IO**。
 *
 * 为什么单独抽一层：Web 控制台（`dashboard/server.mjs`）与 dsh 插件
 * （`dsh-plugin/lib/index.js`）各写过一份「挑下一个账号 + 判断要不要切」的
 * 副本，规则已经漂移过：插件那份不校验凭据来源，插件登录的账号被 429 时
 * 也会去切桌面账号（切了也不生效，还把钱包换走）。
 *
 * 现在两边都从这里取判定；插件分发时用 `vendor/lib/failover.mjs` 的副本
 * （见 `dsh-plugin/scripts/vendor.mjs`）。
 */

/**
 * 这个登录文件条目是否**已知过期**。
 *
 * `usable` 只说明凭据解得开（本机密钥对得上），并不代表令牌还有效：客户端换号
 * 留下的旧快照可以解密但早已过期。自动切号把桥切到这种快照上，桥一启动就拿
 * 过期令牌打上游，等于把本来还能用别的号的桥弄停 —— 候选必须把它排掉。
 *
 * 判据优先用 `listAccountFiles()` 现算的 `remainingMs`；老调用方只带
 * `expiresAt` 时与 `now` 比较。两者都没有 = 不知道，不当作过期（兼容老夹具）。
 *
 * @param {any} entry
 * @param {number} [now]
 * @returns {boolean}
 */
export function isAccountExpired(entry, now = Date.now()) {
  if (!entry || typeof entry !== 'object') return false;
  const remaining = typeof entry.remainingMs === 'number'
    ? entry.remainingMs
    : (typeof entry.remainingMs === 'string' && entry.remainingMs.trim() !== '' ? Number(entry.remainingMs) : NaN);
  if (Number.isFinite(remaining)) return remaining <= 0;
  const expiresAt = Number(entry.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > 0 && expiresAt <= now;
}

/**
 * 账号所属区域（国内版 / 国际版）：按登录域名判定，与桥 `regionOfDomain` 同口径。
 * 自动切号只在**同区**之间进行：国内版网关对国际版令牌必然 401，切过去只会把桥弄停。
 * 没有域名信息时返回空串（未知，不做跨区拦截，兼容老夹具）。
 */
export function accountRegionOf(entry) {
  const d = String(entry?.domain || '').toLowerCase();
  if (d) return /workbuddy\.ai|workbuddy\.cc|codebuddy\.ai/.test(d) ? 'global' : 'cn';
  const r = String(entry?.region || entry?.pluginRegion || '').toLowerCase();
  if (r === 'global' || r === 'intl') return 'global';
  if (r === 'cn') return 'cn';
  return '';
}

/**
 * 从控制台账号列表挑下一个可切换账号。
 *
 * 跳过不可用 / 隐藏 / 当前账号 / 已过期；按列表顺序循环。
 *
 * 定位「当前账号」时 **`currentUid` 优先**：它来自桥的 `/health.auth.userId`，
 * 是**真正在服务**的那个账号；`active` 只是控制台 `.state.json` 里的钉住项，
 * 桌面端换号或桥跟随到别的文件后可能与实际服务账号不一致 —— 以它为准会
 * 挑到「自己」，切完等于没切。
 *
 * @param {any[]} accounts 控制台 `/api/accounts` 的账号列表
 * @param {string} [currentUid] 桥当前登录账号的 userId
 * @param {{ now?: number }} [options]
 * @returns {any|null} 目标账号；没有可切换项时为 null
 */
export function pickAccountFailoverTarget(accounts, currentUid = '', { now = Date.now() } = {}) {
  const all = Array.isArray(accounts) ? accounts : [];
  let usable = all
    .filter((a) => a && a.usable === true && a.available !== false && a.authInvalid !== true && !a.health?.excludedBy && a.hidden !== true && !isAccountExpired(a, now));
  /*
   * 这里不能再要求 `usable.length >= 2`：当前账号刚触发限流/额度/401 时往往已被
   * 判出池（excludedBy / authInvalid），双账号场景下只剩 1 个健康候选 —— 旧门禁
   * 会直接返回 null，看门狗报「没有其它可用账号」，自动换号在最常见的触发时刻失效。
   * 是否「只有当前账号自己」由下面的 isCurrent 循环判定（找不到别的就返回 null）。
   */
  const uid = currentUid === undefined || currentUid === null ? '' : String(currentUid);
  const idOf = (a) => String(a.userId ?? a.account ?? '');
  let current = uid ? usable.find((a) => idOf(a) === uid) : null;
  if (!current) current = usable.find((a) => a.active === true) || null;
  // 同区约束：知道当前账号的区域时，只从同区候选里挑（绝不把国内版切到国际版或反过来）。
  // 当前账号可能已被判出池（不在 usable 里），区域要从完整列表按 uid 找，否则会退化成「无约束」。
  const ref = (uid ? all.find((a) => a && idOf(a) === uid) : null)
    || current
    || all.find((a) => a && a.active === true)
    || null;
  const curRegion = ref ? accountRegionOf(ref) : '';
  if (curRegion) usable = usable.filter((a) => { const r = accountRegionOf(a); return !r || r === curRegion; });
  if (!current || !usable.includes(current)) {
    current = (uid ? usable.find((a) => idOf(a) === uid) : null) || usable.find((a) => a.active === true) || null;
  }
  /*
   * 「当前账号」按**账号身份**判定，不只是文件名：同一账号常有几份登录快照
   * （桌面端换号会留 `.info` 快照），切过去还是同一个钱包 —— 限流不会因此
   * 缓解，反而白停一次桥。所以同 `userId` / 同 `account` 的候选一并跳过。
   */
  const isCurrent = (a) => {
    if (!current) return false;
    if (a.name === current.name) return true;
    if (uid && idOf(a) === uid) return true;
    return Boolean(current.account) && String(a.account || '') === String(current.account);
  };
  const start = current ? usable.indexOf(current) : -1;
  for (let i = 1; i <= usable.length; i += 1) {
    const cand = usable[(start + i + usable.length) % usable.length];
    if (!isCurrent(cand)) return cand;
  }
  return null;
}

/**
 * 积分包的「临期」门槛：3 天内到期。
 *
 * 为什么是 3 天：上游的积分包有效期从几天到几个月不等（实测一个账号上同时挂着
 * 15 个「运营裂变包」，从 11-17 到 11-30 陆续到期）。留 3 天是给人「还能改主意」
 * 的余地 —— 更短就来不及用完，更长会让「临期」这个信号失去紧迫感。
 */
export const CREDITS_EXPIRING_MS = 3 * 24 * 3_600_000;

/**
 * 一个账号的「临期积分」概况。
 *
 * 输入是桥 `/v1/quota` 的 `packages[]`，每项形如
 * `{name, remain, size, monthly, expiresAt}`；`expiresAt` 是**墙钟字符串**
 * （`2026-11-17 16:44:30`，无时区），解析失败即视为「没有到期时间」。
 *
 * ⚠️ 三条口径必须钉住，否则会把用户的钱算错：
 *   1. **`remain` 才是能花的量**，不是 `size`。用 `size` 会把已花掉的算成还能花。
 *   2. **`monthly: true` 的包不参与临期**：月包是「本周期剩余」，月底归零但不
 *      叫"过期作废"（下个周期会重新给）。把它算进临期会让每个账号永远临期。
 *   3. **已过期的不计**：那部分本来就没了，算进「临期积分」会让排序去追一笔
 *      已经不存在的钱。
 *
 * @param {any[]} packages `/v1/quota` 的 `packages`
 * @param {number} [now]
 * @returns {{ expiring: number, earliestExpiry: number, total: number, known: boolean }}
 *   `known: false` 表示这份数据里没有任何可用的到期信息（不是"零积分"）
 */
export function expiringCredits(packages, now = Date.now()) {
  const list = Array.isArray(packages) ? packages : [];
  let expiring = 0;
  let earliestExpiry = 0;
  let total = 0;
  let sawExpiry = false;
  for (const p of list) {
    if (!p || typeof p !== 'object') continue;
    const remain = Number(p.remain);
    if (!Number.isFinite(remain) || remain <= 0) continue;
    total += remain;
    // 月包不算临期：它的归零是周期性的，不是"这笔钱会消失"
    if (p.monthly === true) continue;
    const at = Date.parse(String(p.expiresAt || '').replace(' ', 'T'));
    if (!Number.isFinite(at)) continue;
    sawExpiry = true;
    if (at <= now) continue;                       // 已经过期：那部分没了
    if (at - now > CREDITS_EXPIRING_MS) continue;  // 还早，不算临期
    expiring += remain;
    // 先到期的优先：记最早的那个时刻
    if (earliestExpiry === 0 || at < earliestExpiry) earliestExpiry = at;
  }
  return { expiring, earliestExpiry, total, known: sawExpiry };
}

/**
 * 按**优先级**挑一个账号（开启账号池时的语义）。
 *
 * 与 {@link pickAccountFailoverTarget} 的区别是**语义**不是实现：
 *   - 那个是「当前这个账号不能用了，换谁」，所以按列表顺序轮转，目标是**换掉**；
 *   - 这个是「这些账号里谁最该被用」，所以要排序。
 *
 * ## 排序规则（与 dsh-connect-workbuddy 实测出的顺序一致，理由见每条）
 *
 * 1. **可用优先** —— 被判为不可用的排最后，不参与选择。
 * 2. **快过期的积分先花** —— 积分用不掉就作废，所以有临期积分的账号排前面；
 *    两个都临期时，**临期积分多的优先**（同样是花钱，先把确定会损失的花掉）。
 *    ⚠️ 这条必须排在第 3 条**之前**。若按「积分总量」优先，总量几乎从不相等，
 *    「临期优先」就永远不生效 —— 那是死代码，实测过一个账号有 196 分当天作废，
 *    只因比别的账号少约 1200 分就永远排最后。
 *    代价也要说清：临期 1 分的账号会排到余额 5 万的账号前面。这不是缺陷 ——
 *    那 1 分确定会损失，而 5 万下一轮还在；真跑不完一个请求时由换号逻辑接手。
 * 3. **积分高者优先** —— 只在有**新鲜读数**（{@link expiringCredits} 的 `known`）
 *    时才参与；没读数的账号不因此被排到最后（宁可不知道，也不能把好账号埋掉）。
 * 4. **凭据更晚过期的优先**。
 * 5. 按账号 id 收尾，保证是**全序**、可复现，不因账号表顺序抖动而改变。
 *
 * @param {any[]} accounts 每项含 `name/usable/hidden/userId/account/expiresAt/quota`
 *   （`quota` = 该账号的 `/v1/quota` 结果，可选；没有就不参与积分排序）
 * @param {{ now?: number, excludeUid?: string }} [options]
 * @returns {any|null} 排在最前的可用账号；没有可用项时返回 null
 */
export function rankAccounts(accounts, { now = Date.now(), excludeUid = '' } = {}) {
  let list = (Array.isArray(accounts) ? accounts : []).filter((a) => {
    if (!a || a.usable !== true || a.available === false || a.authInvalid === true || a.health?.excludedBy || a.hidden === true) return false;
    if (isAccountExpired(a, now)) return false;
    if (excludeUid && String(a.userId ?? a.account ?? '') === String(excludeUid)) return false;
    return true;
  });
  {
    // 同区约束：优先按 excludeUid 找当前号；没给时按 active 标记找。找不到（或未知区域）则不拦。
    const all = Array.isArray(accounts) ? accounts : [];
    const cur = (excludeUid ? all.find((a) => a && String(a.userId ?? a.account ?? '') === String(excludeUid)) : null)
      || all.find((a) => a && a.active === true) || null;
    const curRegion = cur ? accountRegionOf(cur) : '';
    if (curRegion) list = list.filter((a) => { const r = accountRegionOf(a); return !r || r === curRegion; });
  }
  if (!list.length) return null;

  /** 预计算每个账号的排序键，避免比较函数里反复解析时间。 */
  const keyed = list.map((a) => {
    const q = a.quota && typeof a.quota === 'object' ? a.quota : null;
    const credits = q ? expiringCredits(q.packages, now) : { expiring: 0, earliestExpiry: 0, total: 0, known: false };
    return {
      account: a,
      expiring: credits.expiring,
      earliestExpiry: credits.earliestExpiry || Infinity,
      creditsKnown: credits.known,
      total: credits.total,
      expiresAt: Number(a.expiresAt) || 0,
      id: String(a.userId ?? a.account ?? a.name ?? ''),
    };
  });

  keyed.sort((x, y) => {
    // ① 临期积分：越多越优先（0 的排后面）
    if (x.expiring !== y.expiring) return y.expiring - x.expiring;
    // ② 都临期时，先到期的优先
    if (x.expiring > 0 && x.earliestExpiry !== y.earliestExpiry) {
      return x.earliestExpiry - y.earliestExpiry;
    }
    // ③ 积分总量高的优先 —— 只比"双方都有读数"的那部分，
    //    一边有读数一边没有时不比（见函数注释第 3 条）
    if (x.creditsKnown && y.creditsKnown && x.total !== y.total) return y.total - x.total;
    // ④ 凭据更晚过期的优先
    if (x.expiresAt !== y.expiresAt) return y.expiresAt - x.expiresAt;
    // ⑤ 全序收尾：保证顺序可复现
    return x.id < y.id ? -1 : (x.id > y.id ? 1 : 0);
  });

  return keyed[0].account;
}

/**
 * 账号池候选排序（桥在开启池换号时用，差距收敛 P1-1）。
 *
 * 与 {@link rankAccounts} 的区别：这里的输入是**已经完成准入过滤**的池候选
 * （桥内已按同区、未出池、未过期筛过），只需要决定「先试谁」；余额快照来自
 * `/v1/quota` 与 `/v1/quota/all` 的内存缓存，没有快照的账号不因此被排到最后。
 *
 * 排序键（从左到右，前一项分不出胜负才看下一项）：
 *   1. 健康结论为 ok / 无记录优先于其它未出池记录；
 *   2. 3 天内临期积分：有临期的优先；都临期时更早到期的优先，再比临期数量（多者优先）；
 *   3. 总余额：**双方都有读数时**余额高者优先（`total < 0` 视为不限量；没读数不参与比较，
 *      也不因此被排到最后）；
 *   4. 凭据更晚过期优先；
 *   5. 原始顺序（手动顺序），保证可复现。
 *
 * 跨区隔离也在这里兜底（防御纵深）：调用方桥已按 c.region 过滤过，但传入
 * `region` 时本函数会再按候选凭据/顶层 region/domain 过滤一次，绝不让国际版
 * 候选进入国内版选择（或反过来）；未知区域不拦（兼容老夹具）。
 *
 * @param {any[]} candidates 每项 `{ uid?, expiresAt?, health?, quota?, c? }`；`c` 为桥内层凭据
 * @param {{ now?: number, region?: string }} [options]
 * @returns {any[]} 新数组（不修改入参）
 */
export function rankPoolCandidates(candidates, { now = Date.now(), region = '' } = {}) {
  const wantRegion = String(region || '').toLowerCase() === 'intl' ? 'global' : String(region || '').toLowerCase();
  const list = (Array.isArray(candidates) ? candidates : []).filter((cand) => {
    if (!wantRegion) return true;
    const inner = cand && cand.c && typeof cand.c === 'object' ? cand.c : null;
    const r = accountRegionOf(cand) || (inner ? accountRegionOf(inner) : '');
    return !r || r === wantRegion;
  });
  const keyed = list.map((cand, index) => {
    const inner = cand && cand.c && typeof cand.c === 'object' ? cand.c : (cand || {});
    const q = cand && cand.quota && typeof cand.quota === 'object' ? cand.quota : null;
    const credits = q ? expiringCredits(q.packages, now) : { expiring: 0, earliestExpiry: 0, total: 0, known: false };
    const rawTotal = q ? Number(q.total) : NaN;
    const unlimited = Number.isFinite(rawTotal) && rawTotal < 0;
    const totalKnown = Boolean(q) && (unlimited || Number.isFinite(rawTotal));
    const outcome = String(cand?.health?.outcome || '');
    return {
      cand,
      index,
      healthy: !outcome || outcome === 'ok',
      expiring: Number(credits.expiring) || 0,
      earliestExpiry: Number(credits.earliestExpiry) || Infinity,
      totalKnown,
      total: unlimited ? Infinity : (Number.isFinite(rawTotal) ? rawTotal : 0),
      expiresAt: Number(cand?.expiresAt ?? inner.expiresAt) || 0,
    };
  });
  keyed.sort((x, y) => {
    if (x.healthy !== y.healthy) return x.healthy ? -1 : 1;
    const xExp = x.expiring > 0;
    const yExp = y.expiring > 0;
    if (xExp !== yExp) return xExp ? -1 : 1;
    if (xExp && yExp) {
      if (x.earliestExpiry !== y.earliestExpiry) return x.earliestExpiry - y.earliestExpiry;
      if (x.expiring !== y.expiring) return y.expiring - x.expiring;
    }
    if (x.totalKnown && y.totalKnown && x.total !== y.total) return y.total - x.total;
    if (x.expiresAt !== y.expiresAt) return y.expiresAt - x.expiresAt;
    return x.index - y.index;
  });
  return keyed.map((x) => x.cand);
}

/**
 * 切号时挑目标 —— **带降级**的入口，切号路径应当调它而不是 {@link rankAccounts}。
 *
 * ## 为什么不能直接用 rankAccounts
 *
 * `rankAccounts` 只在"有积分读数"时才能算临期。而账号的积分必须**逐个起桥去问**
 * （`/v1/quota` 走的是当前登录凭据），N 个账号就是 N 次停/起桥 ——
 * 这个代价远超"省下几笔临期积分"，而且切号本身就在故障路径上，不能更慢。
 *
 * 现实里只有**正在服务的那个账号**有新鲜读数。所以这里的策略是：
 *
 *   1. 若池里有账号带着**临期积分**读数（`quota.packages` 有 3 天内到期的非月包），
 *      按 `rankAccounts` 选它 —— 这是"钱要过期了，先花"的收益；
 *   2. 否则退回 {@link pickAccountFailoverTarget}（列表轮转）。
 *      **不**因为"没有读数"就把某个账号排到最后：那会让刚发现的账号永远轮不到。
 *
 * 这样既拿到主要收益（临期积分不会烂掉），又保持既有切号语义完全不变 ——
 * 降级路径与改动前的行为**逐字等价**，有测试钉住。
 *
 * @param {any[]} accounts
 * @param {string} [currentUid]
 * @param {{ now?: number }} [options]
 * @returns {any|null}
 */
export function pickFailoverTarget(accounts, currentUid = '', { now = Date.now() } = {}) {
  const list = Array.isArray(accounts) ? accounts : [];
  const uid = currentUid === undefined || currentUid === null ? '' : String(currentUid);
  /*
   * 有没有**任何**账号带可用的临期读数？
   * 注意判据是 `expiring > 0` 而不是 `known`：`known` 只表示"有到期时间字段"，
   * 而绝大多数账号的积分都在 3 天窗口之外 —— 那样每条路径都会进排序分支，
   * 等于放弃了"和改动前逐字等价"这个保证。
   */
  // 同区约束同样适用于「临期积分优先」分支：否则国际版一个临期包就会让 hasExpiring=true，
  // 把国内当前号的切换引到国际版（2026-12-17 17:57 实际事故）。
  const ref = (uid ? list.find((a) => a && String(a.userId ?? a.account ?? '') === uid) : null)
    || list.find((a) => a && a.active === true) || null;
  const curRegion = ref ? accountRegionOf(ref) : '';
  const hasExpiring = list.some((a) => {
    if (!a || a.usable !== true || a.available === false || a.authInvalid === true || a.health?.excludedBy || a.hidden === true) return false;
    if (isAccountExpired(a, now)) return false;
    if (curRegion) { const r = accountRegionOf(a); if (r && r !== curRegion) return false; }
    if (!a.quota || !Array.isArray(a.quota.packages)) return false;
    return expiringCredits(a.quota.packages, now).expiring > 0;
  });
  if (hasExpiring) {
    /*
     * 当前账号不能当目标：`uid` 为空时（桥没报 userId）先前只传空 excludeUid，
     * rankAccounts 不会排除 active 当前号；若当前号正好带临期积分，会被排序
     * 排到第一并「切给自己」。这里用 ref 的身份补上排除，并在返回前再按
     * name/userId/account 兜底比对一次（与 pickAccountFailoverTarget 同口径）。
     */
    const refId = ref ? String(ref.userId ?? ref.account ?? '') : '';
    const best = rankAccounts(list, { now, excludeUid: uid || refId });
    const sameAsRef = (a) => {
      if (!a || !ref) return false;
      if (a.name && ref.name && a.name === ref.name) return true;
      const aId = String(a.userId ?? a.account ?? '');
      const rId = String(ref.userId ?? ref.account ?? '');
      if (aId && rId && aId === rId) return true;
      return Boolean(a.account && ref.account && String(a.account) === String(ref.account));
    };
    if (best && !sameAsRef(best)) return best;
  }
  return pickAccountFailoverTarget(list, uid, { now });
}

/**
 * 桥的 `/health` 是否已经达到「该自动切号」的门槛。
 *
 * 返回命中的限流摘要（`{count, model, lastAt}`），不需要切号时返回 null。
 *
 * 三条门槛缺一不可：
 *   1. 阈值显式开启（> 0）—— 默认关，切号会换钱包；
 *   2. **凭据来源必须是 desktop** —— 插件 / api-key 来源下切桌面账号不会生效，
 *      只会在用户不知情时把钱包换掉；
 *   3. 同一账号同一模型在统计窗口内的 429 次数达到阈值。
 *
 * @param {any} health 桥 `/health` 响应体（不是 `{running, body}` 包装）
 * @param {number} after 阈值（N 次 429）
 */
export function failoverSignal(health, after) {
  const threshold = Math.max(0, Math.floor(Number(after) || 0));
  if (!threshold) return null;
  if (!health || typeof health !== 'object' || health.ok === false) return null;
  // 桌面与插件 OAuth 来源都纳入统一账号池和自动换号；仅 api-key 不参与切号。
  if (health.auth?.source !== 'desktop' && health.auth?.source !== 'plugin') return null;
  const limit = health.rateLimit;
  /*
   * 账号级额度上限（6004 / 14018）**一次就切**，不等 N 次。
   *
   * 同类项目的共同结论：6004 的重置在数小时后，把重试/计数预算花在一个
   * 不可能在窗口内恢复的账号上没有意义。`after > 0` 已经是用户显式开启
   * 自动切号（默认 0 = 关），所以这里不需要再要一个开关；瞬时的 14003/429
   * 仍走下面的 N 次阈值，避免偶发限流就换钱包。
   */
  const quota = limit?.quota;
  if (quota && Number(quota.count) >= 1) {
    return {
      count: Number(quota.count),
      model: typeof quota.model === 'string' ? quota.model : '',
      lastAt: typeof quota.lastAt === 'string' ? quota.lastAt : '',
      resetAt: typeof quota.resetAt === 'string' ? quota.resetAt : '',
      reason: 'quota',
    };
  }
  /*
   * 上游 401（登录失效 / 会话被撤销）—— **一次就切**，且不受 rateLimit 计数影响。
   *
   * 与 6004（额度上限）同理：这种状态重试同一凭据永远 401，等时间也不会好，
   * 只有换一个账号才能继续服务。之前这里没有这个信号：桥把 401 归为 auth
   * 后只记进账本，`/health` 的 rateLimit 里没有它，自动切号看门狗便无动于衷，
   * 用户只能看着「使用中」的账号反复报「API 钥匙无效」（实测 2026-12-17 13:19）。
   *
   * 只在 `auth.source === 'desktop'` 时生效（上面已判）——插件来源下切桌面
   * 账号不会生效，只会在用户不知情时把钱包换掉。
   * `credentialInvalid` 由桥的 `/health` 给出：`{ model?, lastAt?, count? }`，
   * 同一账号切换后由 `rateLimitSummary` 按身份隔离，旧账号的记录不会误伤新号。
   */
  const invalid = limit?.credentialInvalid;
  if (invalid && typeof invalid === 'object') {
    return {
      count: 1,
      model: typeof invalid.model === 'string' ? invalid.model : '',
      lastAt: typeof invalid.lastAt === 'string' ? invalid.lastAt : '',
      resetAt: '',
      reason: 'credential_invalid',
    };
  }
  /*
   * 11140「账号存在异常行为」是账号级风控：重新登录/刷新 token 都无效，换号
   * 才是出路（与内容审核的 11140 分开，后者不会进这个字段）。同样一次即切。
   */
  const restricted = limit?.accountRestricted;
  if (restricted && typeof restricted === 'object') {
    return {
      count: 1,
      model: typeof restricted.model === 'string' ? restricted.model : '',
      lastAt: typeof restricted.lastAt === 'string' ? restricted.lastAt : '',
      resetAt: typeof restricted.resetAt === 'string' ? restricted.resetAt : '',
      reason: 'account_restricted',
    };
  }
  const count = Number(limit?.count);
  if (!Number.isFinite(count) || count < threshold) return null;
  return {
    count,
    model: typeof limit?.model === 'string' ? limit.model : '',
    lastAt: typeof limit?.lastAt === 'string' ? limit.lastAt : '',
    reason: 'rate_limit',
  };
}

/**
 * 「这个账号已被上游拒绝登录」的判定 —— 给界面上的一句人话与恢复动作。
 *
 * 注意：`authInvalid` 是上游实测的结果（401 / token 过期 / unauthorized），
 * 不是本地文件过期；本地文件看起来「还剩很多天」时它同样可能是 true。
 *
 * @param {any} account
 * @returns {boolean}
 */
export function isAccountAuthInvalid(account) {
  return Boolean(account && typeof account === 'object' && account.authInvalid === true);
}

/**
 * 多号协同共享池的初始调度挑选（纯函数，不改入参，无 IO）。
 *
 * 支持「智能协同（smart）」与「手动分配（manual）」两档策略，并遵循逐账号手工规则
 * `{ tier: 'prefer' | 'auto' | 'backup' | 'exclude', weight: 1..10, reserve: >=0 }`：
 *   1. 排除 `excludedUids`、`tier === 'exclude'`、不可用、跨区以及余额已达/低于 `reserve` 底线的账号；
 *   2. 同层级（`prefer` 0 → `auto` 1 → `backup` 2）内按并发、临期优先级（`smart`）、
 *      平滑权重比（`dispatches / weight`）、可分配余额进行排序；
 *   3. 当前会话若有健康、未达底线且未超并发的 `stickyUid` 且无更高优先级（如 `prefer` / 临期）插队，保留原号以护住前缀缓存。
 */
export function selectCollaborativeAccount(candidates, {
  now = Date.now(),
  region = '',
  primaryUid = '',
  stickyUid = '',
  inflightByUid = null,
  dispatchCountByUid = null,
  lastDispatchedByUid = null,
  excludedUids = null,
  poolRules = null,
  strategy = 'smart',
  stickyMaxInflight = 2,
} = {}) {
  const excludedSet = excludedUids instanceof Set
    ? excludedUids
    : new Set(Array.isArray(excludedUids) ? excludedUids.map(String) : []);
  const wantRegion = String(region || '').toLowerCase() === 'intl' ? 'global' : String(region || '').toLowerCase();
  const modeStrategy = String(strategy || '').trim().toLowerCase() === 'manual' ? 'manual' : 'smart';
  const readMetric = (store, uid) => {
    if (!store || !uid) return 0;
    const v = store instanceof Map ? store.get(uid) : store[uid];
    return Number.isFinite(Number(v)) ? Number(v) : 0;
  };
  const ruleOf = (uid) => {
    const r = poolRules && uid ? (poolRules instanceof Map ? poolRules.get(uid) : poolRules[uid]) : null;
    const t = String(r?.tier || (excludedSet.has(uid) ? 'exclude' : 'auto')).toLowerCase();
    const tier = (t === 'prefer' || t === 'auto' || t === 'backup' || t === 'exclude') ? t : 'auto';
    const w = Number(r?.weight);
    const weight = Number.isFinite(w) && w >= 1 ? Math.min(10, Math.round(w)) : 1;
    const res = Number(r?.reserve);
    const reserve = Number.isFinite(res) && res > 0 ? res : 0;
    return { tier, weight, reserve };
  };
  const tierOrder = (tier) => (tier === 'prefer' ? 0 : (tier === 'backup' ? 2 : 1));

  const filtered = (Array.isArray(candidates) ? candidates : []).filter((cand) => {
    if (!cand) return false;
    const inner = cand.c && typeof cand.c === 'object' ? cand.c : cand;
    const uid = String(cand.uid || inner?.userId || inner?.uid || '');
    if (uid && excludedSet.has(uid)) return false;
    if (uid && ruleOf(uid).tier === 'exclude') return false;
    const q = cand.quota && typeof cand.quota === 'object' ? cand.quota : null;
    if (uid && q) {
      const rule = ruleOf(uid);
      const rawTotal = Number(q.total);
      if (rule.reserve > 0 && Number.isFinite(rawTotal) && rawTotal >= 0 && rawTotal <= rule.reserve) {
        return false;
      }
    }
    if (!wantRegion) return true;
    const r = accountRegionOf(cand) || accountRegionOf(inner);
    return !r || r === wantRegion;
  });
  if (!filtered.length) return { selected: null, ordered: [], reason: 'empty' };

  const keyed = filtered.map((cand, index) => {
    const inner = cand.c && typeof cand.c === 'object' ? cand.c : cand;
    const uid = String(cand.uid || inner?.userId || inner?.uid || '');
    const rule = ruleOf(uid);
    const q = cand.quota && typeof cand.quota === 'object' ? cand.quota : null;
    const pkgs = q ? (Array.isArray(q.packageList) ? q.packageList : q.packages) : [];
    const credits = q ? expiringCredits(pkgs, now) : { expiring: 0, earliestExpiry: 0, total: 0, known: false };
    const rawTotal = q ? Number(q.total) : NaN;
    const unlimited = Number.isFinite(rawTotal) && rawTotal < 0;
    const totalKnown = Boolean(q) && (unlimited || Number.isFinite(rawTotal));
    const allocatable = unlimited
      ? Infinity
      : (Number.isFinite(rawTotal) ? Math.max(0, rawTotal - rule.reserve) : 0);
    const outcome = String(cand?.health?.outcome || '');
    return {
      cand,
      uid,
      index,
      tierRank: tierOrder(rule.tier),
      weight: rule.weight,
      reserve: rule.reserve,
      healthy: !outcome || outcome === 'ok',
      inFlight: readMetric(inflightByUid, uid),
      expiring: Number(credits.expiring) || 0,
      earliestExpiry: Number(credits.earliestExpiry) || Infinity,
      totalKnown,
      total: unlimited ? Infinity : (Number.isFinite(rawTotal) ? rawTotal : 0),
      allocatable,
      dispatches: readMetric(dispatchCountByUid, uid),
      weightedLoad: readMetric(dispatchCountByUid, uid) / rule.weight,
      lastAt: readMetric(lastDispatchedByUid, uid),
      isPrimary: Boolean(primaryUid) && uid === String(primaryUid),
      expiresAt: Number(cand?.expiresAt ?? inner?.expiresAt) || 0,
    };
  });

  keyed.sort((x, y) => {
    if (x.healthy !== y.healthy) return x.healthy ? -1 : 1;
    // 手动层级优先：prefer(0) -> auto(1) -> backup(2)
    if (x.tierRank !== y.tierRank) return x.tierRank - y.tierRank;
    if (x.inFlight !== y.inFlight) return x.inFlight - y.inFlight;
    if (modeStrategy !== 'manual') {
      const xExp = x.expiring > 0;
      const yExp = y.expiring > 0;
      if (xExp !== yExp) return xExp ? -1 : 1;
      if (xExp && yExp) {
        if (x.earliestExpiry !== y.earliestExpiry) return x.earliestExpiry - y.earliestExpiry;
        if (x.expiring !== y.expiring) return y.expiring - x.expiring;
      }
    }
    // 平滑权重比例分流：dispatches / weight 小者先接下一笔
    if (Math.abs(x.weightedLoad - y.weightedLoad) > 1e-6) return x.weightedLoad - y.weightedLoad;
    if (x.weight !== y.weight) return y.weight - x.weight;
    if (x.lastAt !== y.lastAt) return x.lastAt - y.lastAt;
    if (x.totalKnown && y.totalKnown && x.allocatable !== y.allocatable) return y.allocatable - x.allocatable;
    if (x.isPrimary !== y.isPrimary) return x.isPrimary ? -1 : 1;
    if (x.expiresAt !== y.expiresAt) return y.expiresAt - x.expiresAt;
    return x.index - y.index;
  });

  const ordered = keyed.map((k) => k.cand);
  const top = keyed[0];
  if (stickyUid) {
    const stickyEntry = keyed.find((k) => k.uid === String(stickyUid));
    const maxCap = Math.max(1, Number(stickyMaxInflight) || 2);
    // 手动将另一账号设为 prefer / 或有未占用临期号时不让 auto 粘性无限抢占
    const blockedByHigherTier = stickyEntry && top && top.tierRank < stickyEntry.tierRank;
    if (stickyEntry && stickyEntry.healthy && stickyEntry.inFlight < maxCap && !blockedByHigherTier) {
      const rest = ordered.filter((c) => {
        const inner = c.c && typeof c.c === 'object' ? c.c : c;
        return String(c.uid || inner?.userId || inner?.uid || '') !== String(stickyUid);
      });
      return { selected: stickyEntry.cand, ordered: [stickyEntry.cand, ...rest], reason: 'sticky' };
    }
  }
  return { selected: ordered[0], ordered, reason: 'dispatch' };
}

/**
 * 汇总多号协同池的「总容量 / 可分配额度 / 手动留底」与「优先消耗顺位队列」（与 {@link selectCollaborativeAccount} 同源排序）。
 */
export function describePoolPlan(rows, {
  now = Date.now(),
  activeRegion = '',
  primaryUid = '',
  excludedUids = null,
  poolRules = null,
  strategy = 'smart',
  accountHealth = null,
  inflightByUid = null,
  dispatchCountByUid = null,
  lastDispatchedByUid = null,
  aliases = null,
} = {}) {
  const excludedSet = excludedUids instanceof Set
    ? excludedUids
    : new Set(Array.isArray(excludedUids) ? excludedUids.map(String) : []);
  const wantRegion = String(activeRegion || '').toLowerCase() === 'intl'
    ? 'global'
    : String(activeRegion || '').toLowerCase();
  const modeStrategy = String(strategy || '').trim().toLowerCase() === 'manual' ? 'manual' : 'smart';
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
  const ruleOf = (uid) => {
    const r = poolRules && uid ? (poolRules instanceof Map ? poolRules.get(uid) : poolRules[uid]) : null;
    const t = String(r?.tier || (excludedSet.has(uid) ? 'exclude' : 'auto')).toLowerCase();
    const tier = (t === 'prefer' || t === 'auto' || t === 'backup' || t === 'exclude') ? t : 'auto';
    const w = Number(r?.weight);
    const weight = Number.isFinite(w) && w >= 1 ? Math.min(10, Math.round(w)) : 1;
    const res = Number(r?.reserve);
    const reserve = Number.isFinite(res) && res > 0 ? res : 0;
    return { tier, weight, reserve };
  };

  const eligible = [];
  const metaByUid = new Map();
  const expiringItems = [];
  let rawPooledRemainSum = 0;
  let rawPooledCapSum = 0;
  let pooledReservedSum = 0;

  for (const r of (Array.isArray(rows) ? rows : [])) {
    if (!r || typeof r !== 'object' || r.error) continue;
    const uid = String(r.uid || r.userId || '').trim();
    if (!uid) continue;
    const rule = ruleOf(uid);
    if (excludedSet.has(uid) || rule.tier === 'exclude') continue;
    const reg = accountRegionOf(r) || (r.region === 'global' ? 'global' : (r.region === 'cn' ? 'cn' : ''));
    if (wantRegion && reg && reg !== wantRegion) continue;
    const hk = `${reg || 'cn'}:${uid}`;
    const health = r.health || (accountHealth && accountHealth[hk]) || null;
    if (health && (health.outcome === 'credential-rejected' || health.outcome === 'out-of-credit' || health.outcome === 'account-restricted')) continue;

    // `/v1/quota/all` 把数组放在 `packageList`（`packages` 是个数整数），必须兼容这两种形态！
    const pkgs = Array.isArray(r.packageList)
      ? r.packageList
      : (Array.isArray(r.packages)
        ? r.packages
        : (Array.isArray(r.quota?.packages)
          ? r.quota.packages
          : (Array.isArray(r.quotaPackages) ? r.quotaPackages : [])));
    const quota = r.quota && typeof r.quota === 'object'
      ? { ...r.quota, packages: pkgs }
      : { total: r.total, unlimited: r.unlimited, packages: pkgs };

    const unlimited = quota.unlimited === true || Number(quota.total) < 0;
    const rawRemain = Number(quota.total);
    const remain = unlimited ? -1 : (Number.isFinite(rawRemain) && rawRemain > 0 ? rawRemain : 0);

    let pkgCap = 0;
    let sawSize = false;
    const label = (aliases && aliases[uid]) || r.alias || r.nickname || r.account || `uid ${uid.slice(0, 8)}`;

    for (const p of pkgs) {
      if (!p || typeof p !== 'object') continue;
      const pRemain = Number(p.remain);
      const pSize = Number(p.size);
      const at = Date.parse(String(p.expiresAt || '').replace(' ', 'T'));
      const expired = Number.isFinite(at) && at <= now;
      if (!expired && Number.isFinite(pSize) && pSize > 0) {
        pkgCap += pSize;
        sawSize = true;
      }
      if (!expired && p.monthly !== true && Number.isFinite(pRemain) && pRemain > 0
        && Number.isFinite(at) && at - now <= CREDITS_EXPIRING_MS) {
        expiringItems.push({
          uid,
          label,
          name: String(p.name || ''),
          remain: round2(pRemain),
          expiresAt: String(p.expiresAt || ''),
          ms: at,
          daysLeft: Math.max(0, Math.floor((at - now) / 86_400_000)),
        });
      }
    }

    const capacity = unlimited ? -1 : (sawSize ? Math.max(remain, pkgCap) : remain);
    const allocatable = unlimited ? -1 : Math.max(0, remain - rule.reserve);
    const reservedActual = unlimited ? 0 : Math.min(remain, rule.reserve);
    const belowReserve = !unlimited && rule.reserve > 0 && remain <= rule.reserve;
    const credits = expiringCredits(pkgs, now);
    const daysLeft = credits.earliestExpiry > now
      ? Math.max(0, Math.floor((credits.earliestExpiry - now) / 86_400_000))
      : null;

    if (!unlimited) {
      rawPooledRemainSum += remain;
      rawPooledCapSum += capacity;
      pooledReservedSum += reservedActual;
    }

    const meta = {
      uid,
      label,
      region: reg || 'cn',
      tier: rule.tier,
      weight: rule.weight,
      reserve: rule.reserve,
      belowReserve,
      unlimited,
      remain: unlimited ? -1 : round2(remain),
      allocatable: unlimited ? -1 : round2(allocatable),
      capacity: unlimited ? -1 : round2(capacity),
      expiringRemain: round2(credits.expiring),
      earliestExpiry: credits.earliestExpiry || 0,
      daysLeft,
    };
    metaByUid.set(uid, meta);
    if (!belowReserve) {
      eligible.push({ uid, region: reg || wantRegion || 'cn', expiresAt: r.expiresAt, health, quota });
    }
  }

  const ordered = selectCollaborativeAccount(eligible, {
    now,
    region: wantRegion,
    primaryUid,
    inflightByUid,
    dispatchCountByUid,
    lastDispatchedByUid,
    excludedUids: excludedSet,
    poolRules,
    strategy: modeStrategy,
  }).ordered || [];

  const readCount = (store, uid) => {
    if (!store || !uid) return 0;
    const v = store instanceof Map ? store.get(uid) : store[uid];
    return Number.isFinite(Number(v)) ? Number(v) : 0;
  };

  let expiringTotalSum = 0;
  let expiringAccountsCount = 0;
  let hasUnlimited = false;
  const priorityByUid = {};
  const queuePreview = [];

  for (const m of metaByUid.values()) {
    if (m.unlimited) hasUnlimited = true;
    if (m.expiringRemain > 0 && !m.belowReserve) {
      expiringTotalSum += m.expiringRemain;
      expiringAccountsCount += 1;
    }
  }

  const hasPrefer = ordered.some((cand) => metaByUid.get(String(cand.uid))?.tier === 'prefer');
  const activeTier = hasPrefer ? 'prefer' : 'auto';
  const activeTierList = ordered
    .map((cand) => metaByUid.get(String(cand.uid)))
    .filter((m) => m && m.tier === activeTier);
  const weightSum = activeTierList.reduce((acc, m) => acc + Math.max(1, Number(m.weight) || 1), 0);
  const allocatableSum = ordered.reduce((acc, cand) => {
    const m = metaByUid.get(String(cand.uid));
    return acc + (m && m.allocatable > 0 ? m.allocatable : 0);
  }, 0);

  let shareAssigned = 0;
  let shareCount = 0;
  ordered.forEach((cand, idx) => {
    const uid = String(cand.uid);
    const meta = metaByUid.get(uid);
    if (!meta) return;
    const inf = readCount(inflightByUid, uid);
    const disp = readCount(dispatchCountByUid, uid);
    const reason = meta.tier === 'prefer'
      ? 'prefer'
      : meta.tier === 'backup'
        ? 'backup'
        : (modeStrategy !== 'manual' && meta.expiringRemain > 0)
          ? 'expiring'
          : meta.weight > 1
            ? 'weighted'
            : inf > 0
              ? 'low-inflight'
              : disp > 0
                ? 'load-balance'
                : (primaryUid && uid === String(primaryUid))
                  ? 'primary'
                  : 'high-balance';
    let sharePct = 0;
    if (weightSum > 0 && meta.tier === activeTier) {
      shareCount += 1;
      if (shareCount === activeTierList.length) {
        sharePct = Math.max(0, 100 - shareAssigned);
      } else {
        sharePct = Math.max(1, Math.round((Math.max(1, meta.weight) / weightSum) * 100));
        shareAssigned += sharePct;
      }
    }
    const capPct = allocatableSum > 0 && meta.allocatable > 0
      ? Math.max(0, Math.round((meta.allocatable / allocatableSum) * 100))
      : (meta.unlimited ? Math.round(100 / Math.max(1, ordered.length)) : 0);
    const entry = {
      uid,
      rank: idx + 1,
      reason,
      label: meta.label,
      tier: meta.tier,
      weight: meta.weight,
      reserve: meta.reserve,
      belowReserve: false,
      remain: meta.remain,
      allocatable: meta.allocatable,
      capacity: meta.capacity,
      sharePct,
      capPct,
      expiringRemain: meta.expiringRemain,
      earliestExpiry: meta.earliestExpiry,
      daysLeft: meta.daysLeft,
    };
    priorityByUid[uid] = entry;
    queuePreview.push(entry);
  });

  // 低于留底线而被保护的账号也回填 meta，方便界面明确标「已达留底线」
  for (const meta of metaByUid.values()) {
    if (priorityByUid[meta.uid]) continue;
    priorityByUid[meta.uid] = {
      uid: meta.uid,
      rank: null,
      reason: 'below-reserve',
      label: meta.label,
      tier: meta.tier,
      weight: meta.weight,
      reserve: meta.reserve,
      belowReserve: true,
      remain: meta.remain,
      allocatable: meta.allocatable,
      capacity: meta.capacity,
      sharePct: 0,
      capPct: 0,
      expiringRemain: meta.expiringRemain,
      earliestExpiry: meta.earliestExpiry,
      daysLeft: meta.daysLeft,
    };
  }

  expiringItems.sort((a, b) => a.ms - b.ms || b.remain - a.remain);

  const pooledCount = ordered.length;
  const totalAccountsInPool = metaByUid.size;
  const pooledRemain = hasUnlimited ? -1 : round2(rawPooledRemainSum);
  const pooledReserved = hasUnlimited ? 0 : round2(pooledReservedSum);
  const pooledAllocatable = hasUnlimited ? -1 : round2(Math.max(0, rawPooledRemainSum - pooledReservedSum));
  const pooledCapacity = hasUnlimited ? -1 : round2(rawPooledCapSum);
  const pooledPct = hasUnlimited
    ? 100
    : (pooledCapacity > 0 ? Math.max(0, Math.min(100, Math.round((rawPooledRemainSum / pooledCapacity) * 100))) : 0);
  const allocatablePct = hasUnlimited
    ? 100
    : (pooledCapacity > 0 ? Math.max(0, Math.min(100, Math.round((Math.max(0, rawPooledRemainSum - pooledReservedSum) / pooledCapacity) * 100))) : 0);
  const reservedPct = !hasUnlimited && pooledCapacity > 0 && pooledReservedSum > 0
    ? Math.max(1, Math.min(pooledPct, Math.round((pooledReservedSum / pooledCapacity) * 100)))
    : 0;
  const expiringTotal = round2(expiringTotalSum);
  const expiringPct = !hasUnlimited && pooledCapacity > 0 && expiringTotal > 0
    ? Math.max(1, Math.min(allocatablePct || 100, Math.round((expiringTotal / pooledCapacity) * 100)))
    : 0;
  const top = queuePreview[0] || null;

  return {
    strategy: modeStrategy,
    pooledCount,
    totalAccountsInPool,
    pooledTotal: pooledRemain,
    pooledRemain,
    pooledAllocatable,
    pooledReserved,
    pooledCapacity,
    pooledPct,
    allocatablePct,
    reservedPct,
    unlimited: hasUnlimited,
    expiringTotal,
    expiringPct,
    expiringAccountsCount,
    expiringItems: expiringItems.slice(0, 6),
    nextDispatchUid: top?.uid || '',
    nextDispatchLabel: top?.label || '',
    nextDispatchReason: top?.reason || '',
    nextDispatchExpiring: top?.expiringRemain || 0,
    nextDispatchDaysLeft: top?.daysLeft ?? null,
    nextDispatchNearestMs: top?.earliestExpiry || 0,
    queuePreview: queuePreview.slice(0, 8),
    priorityByUid,
  };
}
