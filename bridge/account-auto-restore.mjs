/**
 * 自动恢复已归档的登录快照 —— 桥里的「凭证消失自动恢复」决策部分。
 *
 * 背景：桥启动时会把登录目录里的 .info 自动存档（account-archive/<uid>/<hash>.info）。
 * 之后如果登录目录里的文件被误删 / 被换号覆盖 / 被写到一半损坏，原来那个号就消失了。
 * 这里定义「什么时候该自动放回、放哪一份、放哪去」：
 *
 *   1. 触发点：存档守卫每轮扫描（启动 / 目录变化 / 轮询）之后，以及读取当前生效登录文件
 *      失败时（文件被删 / 读不出）。
 *   2. 候选：存档里 verified:true、有 .info、未过期（expiresAt 为 0 视为未知 = 不拦）。
 *   3. 只恢复「缺失」的账号：登录目录里已经存在同 uid 的可用 .info 就不动它；
 *      只放回缺失的那几个号，每个号只放最新一份（meta.latest），写回时用新文件名，
 *      绝不覆盖活动登录文件。
 *   4. 防抖：同一进程短时间内反复触发（目录监听抖动 / 多请求并发），同一账号只恢复一次；
 *      自动恢复出来的快照如果又被删，冷却期内不重复恢复（避免和外部删除程序打架）。
 *   5. 不恢复：用户显式关闭了自动存档（WORKBUDDY_ACCOUNT_ARCHIVE=0 / 临时目录夹具），
 *      或账号已过期，或存档本身是降级存档（verified:false，解不开，放回去也没用）。
 *
 * 纯函数部分不碰文件系统，方便单测；桥里只做 IO 与调用。
 */

/** 默认冷却：同一个账号被自动恢复后多久内不再重复恢复（毫秒）。 */
export const AUTO_RESTORE_COOLDOWN_MS = 10 * 60_000;

/**
 * 找出「存档里有、但登录目录里已没有可用登录文件」的账号。
 *
 * @param {object} input
 * @param {Array<{key:string, uid?:string, uin?:string, nickname?:string, expiresAt?:number, expired?:boolean, verified?:boolean, latest?:string, count?:number}>} input.archived
 *   `listArchivedAccounts()` 的结果
 * @param {Array<{path:string, userId?:string, account?:string, usable?:boolean, encrypted?:boolean}>} input.present
 *   当前登录目录里所有能解开 / 可读的登录文件条目（至少带 userId / usable）
 * @param {Record<string, number>} [input.recent] 最近自动恢复记录：key → 时间戳（毫秒）
 * @param {Set<string>|string[]} [input.revokedUids] 已知桌面会话被服务端吊销（credential-rejected）的 uid/key，跳过避免反复恢复死号
 * @param {Set<string>|string[]} [input.pluginUids] 已拥有健康插件 OAuth 凭据的 uid/key，无需再把桌面旧快照拷回登录目录
 * @param {number} [input.now]
 * @param {number} [input.cooldownMs]
 * @returns {Array<{key:string, uid:string, uin:string, latest:string, reason:string}>} 需要自动恢复的账号（按 key 去重）
 */
export function pickAutoRestoreTargets(input) {
  const {
    archived = [], present = [], recent = {}, revokedUids = null, pluginUids = null, now = Date.now(), cooldownMs = AUTO_RESTORE_COOLDOWN_MS,
  } = input || /** @type {any} */ ({});
  const toSet = (v) => {
    const s = new Set();
    if (!v) return s;
    for (const item of v instanceof Set ? v : (Array.isArray(v) ? v : [])) {
      const t = String(item || '').trim();
      if (t) s.add(t);
    }
    return s;
  };
  const revokedSet = toSet(revokedUids);
  const pluginSet = toSet(pluginUids);
  const presentUids = new Set();
  for (const e of Array.isArray(present) ? present : []) {
    if (!e || e.usable === false) continue;
    const ids = [e.userId, e.account, /** @type {any} */ (e).uin].map((v) => String(v || '').trim()).filter(Boolean);
    for (const id of ids) presentUids.add(id);
  }
  const targets = [];
  const seen = new Set();
  for (const row of Array.isArray(archived) ? archived : []) {
    if (!row || typeof row !== 'object') continue;
    const key = String(row.key || '').trim();
    if (!key || seen.has(key)) continue;
    if (row.verified === false) continue; // 降级存档：解不开，恢复也没用
    if (!row.latest) continue;
    if (row.expired === true) continue;
    const expiresAt = Number(row.expiresAt) || 0;
    if (expiresAt > 0 && expiresAt <= now) continue;
    const uid = String(row.uid || '').trim();
    const uin = String(row.uin || '').trim();
    if (!uid && !uin) continue;
    // 已被服务端确认吊销的桌面会话（如桌面点退出登录触发 12153）→ 放回也是 401 死号，不再徒劳恢复
    if (revokedSet.has(key) || (uid && revokedSet.has(uid))) continue;
    // 同账号已经拥有健康的独立插件 OAuth 凭据 → 不受桌面删文件影响，无需再往登录目录写桌面副本
    if (pluginSet.has(key) || (uid && pluginSet.has(uid))) continue;
    // 登录目录里已经有这个号（同一 uid 或同一 uin 能解开）→ 它没有消失，不需要恢复
    const alreadyPresent = (uid && presentUids.has(uid)) || (uin && presentUids.has(uin));
    if (alreadyPresent) continue;
    // 最近刚自动恢复过（可能又被删了）→ 冷却期内不重复写
    const last = Number(recent[key]) || 0;
    if (last > 0 && now - last < cooldownMs && now >= last) continue;
    seen.add(key);
    targets.push({ key, uid, uin, latest: String(row.latest), reason: 'archived-only' });
  }
  return targets;
}

/**
 * 自动恢复完成后，决定桥接下来该读哪个登陆文件。
 *
 * 只有「桥当前钉住 / 正在读的文件」属于刚自动恢复的账号时，才把读取目标切到新快照
 * （应用旧路径已不存在 / 不可读的情况；文件还在时不动，避免打断用户正在用的活文件）。
 * 如果恢复的是别的账号（不是桥当前账号），就不切 —— 自动恢复只是把账号找回来显示，
 * 不擅自改变当前正在服务的钱包。
 *
 * @param {object} input
 * @param {Array<{key:string, path:string, uid:string}>} input.restored 本次自动恢复出的快照
 * @param {string} input.currentPath 桥当前读取的登录文件路径
 * @param {string} input.currentUid 桥当前读取的登录文件对应的 uid（读不出给空）
 * @param {boolean} input.currentUsable 当前读取路径此刻是否还能正常解开
 * @returns {{path:string, uid:string}|null} 需要切换时返回新快照
 */
export function chooseAuthPathAfterAutoRestore(input) {
  const { restored = [], currentPath = '', currentUid = '', currentUsable = false } = input || /** @type {any} */ ({});
  if (!Array.isArray(restored) || !restored.length) return null;
  const cur = String(currentPath || '').trim();
  const curUid = String(currentUid || '').trim();
  for (const r of restored) {
    if (!r || !r.path) continue;
    const sameUid = curUid && String(r.uid || '') === curUid;
    if (currentUsable && sameUid) continue; // 当前文件还好着：别抢
    if (!currentUsable && (!curUid || sameUid)) return { path: r.path, uid: String(r.uid || '') };
    if (!cur && !curUid) return { path: r.path, uid: String(r.uid || '') };
  }
  return null;
}
