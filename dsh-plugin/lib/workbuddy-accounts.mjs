/**
 * 从 WorkBuddy 登录文件读账号昵称。
 *
 * 登录文件结构（实测）：
 *   {
 *     auth:     { accessToken, refreshToken, domain, ... },
 *     account:  { uid, nickname, avatarUrl, uin, phoneNumber, ... },   ← 昵称在这
 *     accounts: { "0": {...} },
 *     allAccounts: { "0": {...} }
 *   }
 *
 * 为什么要读它：`workbuddy.db` 的 sessions 表只有 `user_id`（UUID），
 * 没有昵称 —— 面板上显示 `账号 1df8ca6b` 用户根本认不出是哪个号。
 *
 * 目录里有多份 .info（历史快照 + 当前登录），所以要把**所有**文件都扫一遍，
 * 按 uid 建索引，取最新的昵称。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** 登录目录（多个 WorkBuddy 版本共用）。 */
const AUTH_DIRS = [
  join(homedir(), 'AppData', 'Local', 'CodeBuddyExtension', 'Data', 'Public', 'auth'),
  join(homedir(), '.workbuddy', 'auth'),
  join(homedir(), '.workbuddy-ai', 'auth'),
];

/**
 * 取一个「可能是字符串、也可能是加密信封」的字段的明文。
 *
 * WorkBuddy 会把部分账号字段封成 `{$wbEncrypted:1, envelope:"…"}`（AtRest 加密），
 * 我们这边没有密钥解不开。此时只能退回 uid 短码 —— 但**不能显示 [object Object]**。
 *
 * @param {unknown} v
 * @returns {string}
 */
function plainText(v) {
  if (typeof v === 'string') {
    /* 形如 `176****0068` 的打码昵称也算有效 */
    return v.trim();
  }
  if (typeof v === 'number') return String(v);
  /* 加密信封 / 其它结构化值：没有明文可用 */
  return '';
}

/**
 * 收集所有登录文件里的 `uid → nickname`。
 *
 * **要扫整个目录的所有 .info**，不能只读当前那个 —— 实测 4 个账号只有 1 个
 * 在当期文件里，其余在历史快照（同一个目录，不同时间戳的文件名）。
 *
 * 注意：这里只能拿到**明文**昵称。加密的那些（实测 3/4 是加密的）要靠桥
 * 的 `/v1/accounts/names` 解开；本模块是桥不可用时的兜底。
 *
 * @returns {Map<string, string>}
 */
export function readAccountNicknames() {
  const out = new Map();
  for (const dir of AUTH_DIRS) {
    if (!existsSync(dir)) continue;
    let files;
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.info') && !f.includes('.observation.'));
    } catch {
      continue;
    }
    for (const f of files) {
      let j;
      try {
        j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      } catch {
        continue; // 加密的 / 坏文件
      }
      /* account 是当前账号；allAccounts 里可能还有别的 */
      const candidates = [j?.account, ...Object.values(j?.allAccounts || {})];
      for (const a of candidates) {
        if (!a) continue;
        const uid = plainText(a.uid) || plainText(a.userId) || plainText(a.uin);
        /* nickname 可能是明文，也可能被 AtRest 封成对象（实测 3/4 个账号如此） */
        const nick = plainText(a.nickname) || plainText(a.nickName) || plainText(a.name);
        if (uid && nick && !out.has(uid)) out.set(uid, nick);
      }
    }
  }
  return out;
}

/**
 * 把昵称挂到会话列表上。
 *
 * @param {Array<object>} list listWorkBuddySessions 的结果
 * @returns {Array<object>} 每项多一个 `nickname` 字段
 */
export function attachNicknames(list) {
  const names = readAccountNicknames();
  return list.map((s) => ({ ...s, nickname: names.get(s.userId) || '' }));
}