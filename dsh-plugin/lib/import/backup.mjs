/**
 * 会话日志文件枚举、覆盖前备份/轮转、备份列表与恢复、会话索引备份。
 *
 * 备份写在会话根之外的 `import-backups/`（镜像会话目录结构），避免被合并目录扫描误认为项目目录。
 */
import { randomBytes } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { canonicalSessionId, dshSessionsDir, encodeSegment } from './paths.mjs';

/** 会话日志文件名判据（v4 及历史版本 / 压缩与非压缩）。 */
const SESSION_LOG_RE = /^session(\.v\d+)?\.jsonl(\.zstd)?$/;

/** 列出某会话目录里的会话日志文件（备份时一个都不能漏）。 */
export function sessionFilesInDir(dir) {
  try {
    return readdirSync(dir).filter((f) => SESSION_LOG_RE.test(f)).map((f) => join(dir, f));
  } catch {
    return [];
  }
}

/**
 * 收集所有同 id 的会话目录（含历史遗留项目目录键与重复副本）。
 * 判据对齐 DSH 的 `findLog(id)`：每个项目目录下名为 `encodeSegment(id)` 的目录。
 * force 覆盖时必须对**全部**目录备份/暂存/恢复，不能只处理规范路径或第一份。
 *
 * @param {string} sessionsDir
 * @param {string} sessionId
 * @param {Array<string>} [candidateFiles] 额外已知的 targetFile / existingFile
 * @returns {Array<string>}
 */
export function collectSessionDirs(sessionsDir, sessionId, candidateFiles = []) {
  /*
   * 按**物理目录**去重：Windows / macOS 上旧目录 `--e-demo--` 与规范路径 `--E-Demo--`
   * 可能是同一个目录，按字符串 Set 会加两次 → 原生 force 暂存时第二次 rename 报
   * ENOENT 整项失败、备份重复计数并触发无意义轮转。
   */
  const dirs = new Map(); // realpath（按平台折叠大小写）→ 首次见到的路径
  const foldCase = process.platform === 'win32' || process.platform === 'darwin';
  const keyOf = (dir) => {
    let key = dir;
    try { key = realpathSync.native ? realpathSync.native(dir) : realpathSync(dir); } catch { /* 不存在：用原路径 */ }
    return foldCase ? key.toLowerCase() : key;
  };
  const addDir = (dir) => {
    try {
      if (dir && existsSync(dir) && statSync(dir).isDirectory()) {
        const key = keyOf(dir);
        if (!dirs.has(key)) dirs.set(key, dir);
      }
    } catch { /* 单个目录不可读不影响其余 */ }
  };
  for (const candidate of candidateFiles) {
    if (candidate) addDir(dirname(String(candidate)));
  }
  let idDir;
  try {
    idDir = encodeSegment(String(sessionId || ''));
  } catch {
    return [...dirs.values()];
  }
  try {
    for (const proj of readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue;
      addDir(join(sessionsDir, proj.name, idDir));
    }
  } catch { /* 会话根不可读 */ }
  return [...dirs.values()];
}

/** 计算某会话的备份路径（最新 .bak 与归档列表），并做越界检查。 */
function backupPathsFor(targetFile, { sessionsDir = dshSessionsDir(), backupDir } = {}) {
  const root = backupDir || join(dirname(sessionsDir), 'import-backups');
  const rel = relative(sessionsDir, targetFile);
  if (!rel || rel.startsWith('..') || /^[a-zA-Z]:/.test(rel)) {
    throw new Error('备份路径越界：目标不在 dsh 会话目录内');
  }
  const bak = join(root, `${rel}.bak`);
  const dir = dirname(bak);
  const prefix = `${basename(bak)}.`;
  let archives = [];
  try {
    archives = readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && !f.includes('.tmp-'))
      .sort()
      .reverse()
      .map((f) => join(dir, f));
  } catch { /* 还没有备份目录 */ }
  return { root, rel, bak, archives };
}

/** 列出某会话的备份文件：最新的 `.bak` 在前，随后是较新的归档。 */
export function listSessionBackups(targetFile, opts = {}) {
  const { bak, archives } = backupPathsFor(targetFile, opts);
  return [bak, ...archives].filter((file) => existsSync(file));
}

function restoreTargetFromBackup(targetFile, backupFile) {
  mkdirSync(dirname(targetFile), { recursive: true });
  const tmp = `${targetFile}.restore-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    copyFileSync(backupFile, tmp);
    renameSync(tmp, targetFile);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* 无残留 */ }
    throw error;
  }
  return { target: targetFile, backup: backupFile };
}

/** 把某会话最新的备份恢复到它的当前存储位置。 */
export function restoreLatestBackup(targetFile, { sessionsDir = dshSessionsDir(), backupDir } = {}) {
  const backups = listSessionBackups(targetFile, { sessionsDir, backupDir });
  if (!backups.length) throw new Error('没有找到该会话的备份');
  return restoreTargetFromBackup(targetFile, backups[0]);
}

/** 按备份文件路径恢复：只接受备份根目录内的路径，目标由相对路径反推。 */
export function restoreBackupFile({ backupFile, sessionsDir = dshSessionsDir(), backupDir } = {}) {
  const root = resolve(backupDir || join(dirname(sessionsDir), 'import-backups'));
  const absBackup = resolve(String(backupFile || ''));
  const relToRoot = relative(root, absBackup);
  if (!relToRoot || relToRoot.startsWith('..') || /^[a-zA-Z]:/.test(relToRoot)) {
    throw new Error('备份路径不在备份根目录内');
  }
  if (!existsSync(absBackup)) throw new Error('备份文件不存在');
  const rel = relToRoot.replace(/\\/g, '/').replace(/\.bak(?:\..+)?$/, '');
  if (!rel || rel.split('/').includes('..')) throw new Error('无法从备份路径推导会话目标');
  const target = join(sessionsDir, rel);
  return restoreTargetFromBackup(target, absBackup);
}

/** 每个会话保留的历史备份归档份数（不含最新的 `.bak`）。 */
export const BACKUP_ARCHIVE_LIMIT = 5;

/**
 * 按会话 id 在备份根里找这份会话最新的备份（不依赖当前会话目录还在、路径没变）。
 *
 * 用于 force 覆盖**遗留项目目录**后的「按 key 恢复」：旧目录已被清理，按当前
 * 扫描出的 existingFile/targetFile（均为规范路径）反推备份会得到「没找到备份」；
 * 备份其实按原目录结构镜像在 `import-backups/<原项目目录>/<id片段>/<日志>.bak`。
 * 源会话本身被删掉时同样能靠它找回。
 *
 * @returns {{ targetFile: string, backupFile: string } | null}
 */
export function findLatestSessionBackup(sessionId, { sessionsDir = dshSessionsDir(), backupDir } = {}) {
  const root = resolve(backupDir || join(dirname(sessionsDir), 'import-backups'));
  let idSeg = '';
  try { idSeg = encodeSegment(canonicalSessionId(String(sessionId || ''))); } catch { return null; }
  if (!idSeg) return null;
  let projects = [];
  try {
    projects = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  } catch {
    return null;
  }
  let best = null;
  const consider = (targetFile, backupFile) => {
    let at = 0;
    try { at = statSync(backupFile).mtimeMs; } catch { return; }
    // `.bak` 是最新备份；归档也参与比较（时间戳更旧，自然排在后面）
    if (!best || at > best.at) best = { at, targetFile, backupFile };
  };
  for (const proj of projects) {
    const dir = join(root, proj.name, idSeg);
    for (const logPath of sessionFilesInDir(dir)) {
      const logName = basename(logPath);
      const targetFile = join(sessionsDir, proj.name, idSeg, logName);
      consider(targetFile, logPath);
      let archived = [];
      try {
        archived = readdirSync(dir)
          .filter((f) => f.startsWith(`${logName}.bak`))
          .map((f) => join(dir, f));
      } catch { /* 读不到目录 */ }
      for (const file of archived) consider(targetFile, file);
    }
  }
  return best ? { targetFile: best.targetFile, backupFile: best.backupFile } : null;
}

/** 把已有的 `.bak` 轮转为带时间戳的归档，并只保留最近 BACKUP_ARCHIVE_LIMIT 份。 */
function rotateExistingBackup(bak) {
  if (!existsSync(bak)) return;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  let archive = `${bak}.${stamp}`;
  let n = 1;
  while (existsSync(archive)) archive = `${bak}.${stamp}-${n++}`;
  renameSync(bak, archive);
  const dir = dirname(bak);
  const prefix = `${basename(bak)}.`;
  try {
    const archives = readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && !f.includes('.tmp-'))
      .sort();
    while (archives.length > BACKUP_ARCHIVE_LIMIT) {
      const oldest = archives.shift();
      try { rmSync(join(dir, oldest), { force: true }); } catch { /* 清理失败不影响本次备份 */ }
    }
  } catch { /* 归档清理失败不影响本次备份 */ }
}

/**
 * 覆盖前备份一份已有会话文件。
 *
 * 最新备份固定写 `~/.dsh/import-backups/<cwd编码>/session-<id>/session.v4.jsonl.zstd.bak`，
 * 旧的 `.bak` 轮转为 `.bak.<时间戳>` 归档（保留最近 5 份）。
 * 路径镜像 DSH 会话目录结构（一眼能对回原路径）。**不能放会话根内** ——
 * `mergeDuplicateSessionDirs` 会把那下面每个目录当成 cwd 目录来扫。
 *
 * @param {string} targetFile
 * @param {{sessionsDir?: string, backupDir?: string}} [opts]
 * @returns {string} 备份文件路径
 */
export function backupSessionFile(targetFile, { sessionsDir = dshSessionsDir(), backupDir } = {}) {
  const root = backupDir || join(dirname(sessionsDir), 'import-backups');
  const rel = relative(sessionsDir, targetFile);
  if (!rel || rel.startsWith('..') || /^[a-zA-Z]:/.test(rel)) {
    throw new Error('备份路径越界：目标不在 dsh 会话目录内');
  }
  const bak = join(root, `${rel}.bak`);
  mkdirSync(dirname(bak), { recursive: true });
  const tmp = `${bak}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    copyFileSync(targetFile, tmp);
    rotateExistingBackup(bak);
    renameSync(tmp, bak);
  } catch (error) {
    try { rmSync(tmp, { force: true }); } catch { /* 无残留 */ }
    throw error;
  }
  return bak;
}

/**
 * 把已有 dsh 会话索引导出成 JSON（导入前留个底，方便回滚）。
 *
 * @param {string} outFile
 * @returns {number} 备份的会话数
 */
export function backupSessionIndex(outFile) {
  const rows = [];
  const sessionsRoot = dshSessionsDir();
  if (existsSync(sessionsRoot)) {
    for (const proj of readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!proj.isDirectory()) continue;
      const pdir = join(sessionsRoot, proj.name);
      let sessions;
      try {
        sessions = readdirSync(pdir, { withFileTypes: true }).filter((d) => d.isDirectory());
      } catch {
        continue;
      }
      for (const s of sessions) {
        rows.push({ project: proj.name, session: s.name, path: join(pdir, s.name) });
      }
    }
  }
  writeFileSync(outFile, JSON.stringify({ at: Date.now(), count: rows.length, rows }, null, 2), 'utf8');
  return rows.length;
}
