/**
 * DSH 目录位置与路径键编码（纯函数 + 惰性读取 DSH_HOME，无内部依赖）。
 *
 * 包含：
 *   · WorkBuddy 数据路径与 DSH 根/会话根/备份根解析（尊重进程环境变量 DSH_HOME）；
 *   · 跨平台绝对路径判断、cwd 归一化、目录名编码（mangleCwd / encodeSegment）、
 *     导入会话 ID 约定（canonicalSessionId）与历史重复目录判据（sameSessionDir）。
 */
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const WB_PROJECTS = join(homedir(), '.workbuddy', 'projects');
export const WB_DB = join(homedir(), '.workbuddy', 'workbuddy.db');

/**
 * DSH 根目录 / 会话根 / 备份根：惰性读取 `DSH_HOME`（与 native-import 的持久层一致）。
 * 不能再用模块加载时求值的常量，否则设置 `DSH_HOME` 后盘点/exists/备份/merge 会指向 ~/.dsh。
 */
export function resolveDshHome() {
  return process.env.DSH_HOME ? resolve(process.env.DSH_HOME) : join(homedir(), '.dsh');
}
export function dshSessionsDir() {
  return join(resolveDshHome(), 'sessions');
}
export function dshBackupDir() {
  return join(resolveDshHome(), 'import-backups');
}
/** @deprecated 仅为兼容旧导入方保留；内部一律用 dshSessionsDir()。 */
export const DSH_SESSIONS = join(homedir(), '.dsh', 'sessions');
/** @deprecated 仅为兼容旧导入方保留；内部一律用 dshBackupDir()。 */
export const DSH_BACKUP_DIR = join(homedir(), '.dsh', 'import-backups');

/* ────────────────────────── cwd 编码 ────────────────────────── */

/**
 * dsh 的 cwd 目录名编码。
 *
 * 实测真实目录名归纳出的规则：
 *   E:\workbuddy-to-dsh  → --E-workbuddy-to-dsh--
 *   D:\java              → --D-java--
 *   D:\AI City           → --D-AI~0020City--   （空格 → ~0020）
 *
 * 盘符冒号变 `-`、反斜杠变 `-`、连续 `-` 合并、两端各补 `--`。
 *
 * **盘符统一大写**：Windows 路径不区分大小写，`e:\x` 和 `E:\x` 是同一个目录。
 * 不统一的话会生成 `--e-x--` 和 `--E-x--` 两个目录 —— 实测踩过。
 *
 * @param {string} cwd
 * @returns {string}
 */
/** 是否为跨平台绝对路径（Windows 盘符 / UNC / POSIX 根）。 */
export function isAbsoluteCwd(cwd) {
  const raw = String(cwd || '').trim();
  /* 同时识别 Windows 绝对路径，导入器测试可在非 Windows 主机验证路径键。 */
  return /^[A-Za-z]:[\\/]|^\\\\|^\//.test(raw);
}

/**
 * 归一化 cwd，使写进 header.cwd 的值与 mangleCwd(cwd) 算出的目录名保持一致。
 *
 * - Windows 盘符统一大写、斜杠统一反斜杠，去掉末尾多余斜杠（根目录 E:\ 保留）；
 * - 非绝对路径或空串返回 ''（调用方必须在 header 省略 cwd 字段并写入 _no-cwd）。
 */
export function normalizeCwdForDsh(cwd) {
  const raw = String(cwd || '').trim();
  if (!raw || !isAbsoluteCwd(raw)) return '';
  if (/^[a-zA-Z]:[\\/]/.test(raw)) {
    let s = raw[0].toUpperCase() + raw.slice(1).replace(/\//g, '\\').replace(/\\+/g, '\\');
    if (s.length > 3) s = s.replace(/\\+$/, '');
    return s;
  }
  if (raw.startsWith('\\\\')) {
    return raw.replace(/\//g, '\\').replace(/\\+$/, '');
  }
  const posix = raw.replace(/\/+/g, '/');
  return posix.length > 1 ? posix.replace(/\/+$/, '') : posix;
}

/**
 * DSH 路径段编码（对齐 @deepseek-ai/dsh-session-persistence-jsonl 的 encodeSegment）：
 * 仅保留 [A-Za-z0-9._-]（不含 ~），其余字符一律转 ~XXXX（4 位大写 UTF-16 十六进制）。
 * 单独的 "." / ".." 必须整体转义，不能当作路径遍历保留；空段不能编码。
 */
export function encodeSegment(raw) {
  const s = String(raw ?? '');
  if (s.length === 0) throw new Error('cannot encode an empty path segment');
  if (s === '.') return '~002E';
  if (s === '..') return '~002E~002E';
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) out += ch;
    else out += '~' + code.toString(16).toUpperCase().padStart(4, '0');
  }
  return out;
}

/**
 * 为外部导入的新会话生成带 session- 前缀的 ID；磁盘段是该 ID 的 encodeSegment(id)。
 * DSH 只要求 header.id 能反算出实际存储路径，并不要求原生 ID 必须带此前缀：
 * 本机既有原生 v4 日志同时存在裸 UUID 与 session-<UUID>。
 * 这里统一加前缀是导入器的命名约定，避免来自不同外部文件的裸 ID 与原生日志撞名；
 * 不应拿这个函数去「规范化」一个已经从 DSH 读出来的原生 ID。
 */
export function canonicalSessionId(sessionId) {
  const raw = String(sessionId || '').trim();
  if (!raw) return `session-${randomBytes(8).toString('hex')}`;
  return raw.startsWith('session-') ? raw : `session-${raw}`;
}

/**
 * DSH 项目目录名编码（严格对齐 @deepseek-ai/dsh-session-persistence-jsonl 的 projectKey）：
 *   - 无 cwd / 非绝对路径 → _no-cwd（绝不用 --unknown--，且 header 必须省略 cwd）
 *   - / \ : 连续折成单个 -
 *   - 非 [A-Za-z0-9._-]（含空格、中文、~ 等）转成 ~XXXX（4 位大写 UTF-16 hex）
 *   - 截断至 251 字符，首尾包 --
 */
export function mangleCwd(cwd) {
  const raw = normalizeCwdForDsh(cwd);
  if (!raw) return '_no-cwd';
  let readable = '';
  let separatorRun = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const ch = String.fromCharCode(code);
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-';
      separatorRun = true;
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += '~' + code.toString(16).toUpperCase().padStart(4, '0');
      separatorRun = false;
    }
  }
  return `--${(readable.replace(/^-+/, '') || 'root').slice(0, 251)}--`;
}

/**
 * 两个 dsh 目录名是否指向**同一个真实路径**。
 *
 * 判据是「归一化后相等」：展开 `~NNNN` 转义、去首尾 `--`、大小写不敏感。
 * 注意**不能折叠连续的 `-`**：DSH 的 projectKey 会保留字面连字符
 * （`E:\a--b` 与 `E:\a-b` 是不同目录），折叠会把不同项目误并成一组。
 * 用于把历史遗留的重复目录（如字面中文 `--E-测试--` 与转义 `--E-~6D4B~8BD5--`）归到一组。
 *
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
export function sameSessionDir(a, b) {
  const norm = (x) => String(x || '')
    .replace(/^--|--$/g, '')
    /* ~0020 之类的转义还原成字符，便于和另一种写法比较 */
    .replace(/~([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .toLowerCase();
  return norm(a) === norm(b);
}
