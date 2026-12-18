/**
 * 重复项目目录归并：按归一化目录键分组、身份校验后移动会话目录，
 * 同 id 冲突副本隔离到 `import-backups/merge/`，只删除实际搬空的源目录。
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { dshSessionsDir, encodeSegment, mangleCwd } from './paths.mjs';
import { sessionFilesInDir } from './backup.mjs';
import { readZstdFrames } from './zstd.mjs';

/** 会话目录名归一化 key（展开 ~XXXX、去首尾 --、小写；不折叠连续 `-`）。 */
function sessionDirKey(dir) {
  return String(dir || '')
    .replace(/^--|--$/g, '')
    .replace(/~([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .toLowerCase();
}

/** 目录名与规范编码是否字面一致（仅大小写不敏感）：DSH 身份校验按精确路径比较，
    字面中文/空格目录与 `~XXXX` 转义目录虽然语义同路径，但不能作为移动目标。 */
function sameDirNameExact(a, b) {
  return String(a || '').toLowerCase() === String(b || '').toLowerCase();
}

/** 读会话日志文件的 header（第一行）；损坏/非 zstd 返回 null。 */
function readSessionHeaderFromFile(file) {
  try {
    if (/\.jsonl$/i.test(file)) {
      const first = readFileSync(file, 'utf8').split('\n').find((line) => line.trim());
      const header = first ? JSON.parse(first) : null;
      if (header && header.type === 'session' && typeof header.id === 'string' && header.id) return header;
      return null;
    }
    const rows = readZstdFrames(file);
    const header = rows[0];
    if (header && header.type === 'session' && typeof header.id === 'string' && header.id) return header;
  } catch { /* 损坏或非 zstd 会话 */ }
  return null;
}

/** 列出项目目录下的会话子目录，并读取每个会话的 header 供身份校验。 */
function listSessionSubdirs(projectDir) {
  let subs = [];
  try {
    subs = readdirSync(projectDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const sub of subs) {
    if (!sub.isDirectory()) continue;
    const dir = join(projectDir, sub.name);
    const files = sessionFilesInDir(dir);
    /*
     * 选最高版本日志（v4 优先，压缩与非压缩都认）：sessionFilesInDir 返回的是**绝对路径**，
     * 旧实现拿 `^session\.v4\.jsonl\.zstd$` 直接匹配绝对路径永远不命中，退化成 readdir
     * 顺序的 files[0]（通常先取到旧代日志）；纯 jsonl 会话也会因读不了 header 被跳过。
     */
    const file = files.find((f) => /^session\.v4\.jsonl\.zstd$/i.test(basename(f)))
      || files.find((f) => /^session\.v4\.jsonl$/i.test(basename(f)))
      || files.find((f) => /^session\.v4\./i.test(basename(f)))
      || files[0] || '';
    out.push({ sid: sub.name, dir, file, header: file ? readSessionHeaderFromFile(file) : null });
  }
  return out;
}

/**
 * 把 dsh 里指向同一真实路径的多个目录**合并成一个**。
 *
 * ## 为什么会有重复
 *
 * dsh 的目录名是 cwd 的编码。同一个路径的不同写法会产生不同目录名：
 * 历史遗留目录可能用字面中文（`--E-测试--`），当前 DSH 编码是转义（`--E-~6D4B~8BD5--`）；
 * 旧版小写盘符也产生过 `--e-...--`。这些目录名归一化后相同。
 *
 * ## 合并策略（2026-12-18 重写，修复身份校验损坏）
 *
 * DSH 用 `assertStoredIdentity` 校验「实际路径 == projectDir(header.cwd) / encodeSegment(header.id)」，
 * 头对不上会**抛错并拖垮整个会话列表**。旧实现只 `renameSync` 目录、冲突时改名 `<id>-merged`
 * 却不改 header，合并后会被判损坏。现在的约束：
 *   · 分组键不折叠连续 `-`（原生 projectKey 保留字面连字符，`E:\a--b` 与 `E:\a-b` 不能误并）；
 *   · 目标目录优先选**对其中会话是规范路径**的那个（`dir === mangleCwd(header.cwd)`），其次会话最多；
 *   · 移动前读 header 校验：目录名必须是 `encodeSegment(header.id)`，且目标目录必须匹配
 *     `mangleCwd(header.cwd)`；不满足就跳过并在报告里写明原因（不破坏现场）；
 *   · 目标已存在同 id 会话时不再改名：把重复副本移到 `import-backups/merge/<时间戳>/<源目录>/<id>`
 *     （隔离备份，可从磁盘恢复），既解除 DSH 的重复 id 冲突，又不丢数据；
 *   · 只有在**实际搬空**源目录后才删除空壳；不递归删非空目录。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.dryRun] 只报告不实际移动
 * @param {string} [opts.sessionsDir]
 * @param {string} [opts.backupDir] 重复副本隔离根目录（默认 `<sessionsDir>/../import-backups`）
 * @returns {{groups: Array<object>, moved: number, renamed: number, quarantined: number, removed: number, skipped: number}}
 */
export function mergeDuplicateSessionDirs({ dryRun = true, sessionsDir = dshSessionsDir(), backupDir } = {}) {
  const result = { groups: [], moved: 0, renamed: 0, quarantined: 0, removed: 0, skipped: 0 };
  if (!existsSync(sessionsDir)) return result;

  const dirs = readdirSync(sessionsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);

  /* 按归一化 key 分组（与 sameSessionDir 同判据，不折叠连续 '-'） */
  const byKey = new Map();
  for (const d of dirs) {
    const norm = sessionDirKey(d);
    if (!byKey.has(norm)) byKey.set(norm, []);
    byKey.get(norm).push(d);
  }

  const backupRoot = backupDir || join(dirname(sessionsDir), 'import-backups');
  const mergeRunDir = join(backupRoot, 'merge', `${new Date().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`);

  for (const [key, group] of byKey) {
    if (group.length < 2) continue;

    const withSessions = group.map((name) => ({
      name,
      sessions: listSessionSubdirs(join(sessionsDir, name)),
    }));
    /* 组内所有会话 header.cwd 对应的规范目录名：优先选其中之一当目标，
       即使它当前是空目录（这样可以把字面历史目录里的合法会话搬回规范目录）。 */
    const desiredDirs = new Set();
    for (const item of withSessions) {
      for (const session of item.sessions) {
        if (!session.header || !session.header.cwd) continue;
        try {
          const canon = mangleCwd(session.header.cwd);
          if (canon && canon !== '_no-cwd') desiredDirs.add(canon.toLowerCase());
        } catch { /* 非法 cwd：不参与目标选择 */ }
      }
    }
    const stats = withSessions.map(({ name, sessions }) => ({
      name,
      sessions,
      count: sessions.length,
      canonical: sessions.filter((s) => s.header && sameDirNameExact(name, mangleCwd(s.header.cwd))).length,
      targetCandidate: desiredDirs.has(String(name).toLowerCase()),
    })).sort((a, b) => {
      if (a.targetCandidate !== b.targetCandidate) return a.targetCandidate ? -1 : 1;
      if (a.canonical !== b.canonical) return b.canonical - a.canonical;
      return b.count - a.count;
    });

    const target = stats[0];
    const sources = stats.slice(1);
    const groupReport = {
      key,
      target: target.name,
      targetSessions: target.count,
      sources: [],
      dryRun,
    };

    for (const src of sources) {
      if (!src.count) {
        /* 空壳：仅当确实没有其它文件时才删（或 dry-run 只报告） */
        let entries = [];
        try { entries = readdirSync(join(sessionsDir, src.name)); } catch { entries = ['?']; }
        if (!entries.length) {
          groupReport.sources.push({ name: src.name, sessions: 0, action: 'remove-empty' });
          if (dryRun) {
            result.removed += 1;
          } else {
            try { rmSync(join(sessionsDir, src.name), { recursive: true, force: true }); result.removed += 1; } catch { /* 忽略 */ }
          }
        } else {
          groupReport.sources.push({ name: src.name, sessions: 0, action: 'skip-nonempty' });
          result.skipped += 1;
        }
        continue;
      }

      for (const session of src.sessions) {
        const report = { name: src.name, session: session.sid };
        const header = session.header;
        if (!header) {
          report.action = 'skip-invalid';
          report.reason = '无法读取会话头（损坏或格式不符）';
          result.skipped += 1;
          groupReport.sources.push(report);
          continue;
        }
        let expectedName = '';
        try { expectedName = encodeSegment(header.id); } catch { expectedName = ''; }
        if (!expectedName || expectedName !== session.sid) {
          report.action = 'skip-invalid';
          report.reason = `目录名与会话头 id 不符（header.id=${header.id}）`;
          result.skipped += 1;
          groupReport.sources.push(report);
          continue;
        }
        if (!sameDirNameExact(target.name, mangleCwd(header.cwd))) {
          report.action = 'skip-invalid';
          report.reason = `目标目录 ${target.name} 不是 header.cwd 的规范键`;
          result.skipped += 1;
          groupReport.sources.push(report);
          continue;
        }

        const destDir = join(sessionsDir, target.name, session.sid);
        if (existsSync(destDir)) {
          /* 同 id 冲突：不能原地改名（header.id 不改会坏；改 header 又要重写压缩日志）。
             整目录移到 import-backups 隔离保存，解除重复 id 且不丢数据。 */
          if (dryRun) {
            report.action = 'quarantine';
            report.to = join('import-backups', 'merge', '<run>', src.name, session.sid);
            result.quarantined += 1;
          } else {
            const quarantineDir = join(mergeRunDir, src.name, session.sid);
            try {
              mkdirSync(dirname(quarantineDir), { recursive: true });
              renameSync(session.dir, quarantineDir);
              report.action = 'quarantine';
              report.to = quarantineDir;
              result.quarantined += 1;
            } catch (error) {
              report.action = 'skip-error';
              report.reason = String(error?.message || error);
              result.skipped += 1;
            }
          }
        } else if (dryRun) {
          report.action = 'move';
          result.moved += 1;
        } else {
          try {
            mkdirSync(join(sessionsDir, target.name), { recursive: true });
            renameSync(session.dir, destDir);
            report.action = 'move';
            result.moved += 1;
          } catch (error) {
            report.action = 'skip-error';
            report.reason = String(error?.message || error);
            result.skipped += 1;
          }
        }
        groupReport.sources.push(report);
      }

      /* 只有实际搬空的源目录才删；还有任何残余文件（含跳过的会话）就保留。 */
      if (!dryRun) {
        try {
          const left = readdirSync(join(sessionsDir, src.name));
          if (!left.length) {
            rmSync(join(sessionsDir, src.name), { recursive: true, force: true });
            result.removed += 1;
          }
        } catch { /* 忽略 */ }
      }
    }

    result.groups.push(groupReport);
  }

  return result;
}
