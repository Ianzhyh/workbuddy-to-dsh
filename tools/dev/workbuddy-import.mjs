/**
 * WorkBuddy → DSH 的旧命令行入口（npm run import:workbuddy[:write]）。
 *
 * 不再保存第二套 v4 编码器 / header 生成器：解析、ID、目录键、事件 schema、
 * 多帧压缩、原子写与覆盖前备份全部复用插件 GUI 用的同一份实现。
 * 保留原命令行开关（默认 dry-run，只有 --write 才写盘）与只导 WorkBuddy 的范围。
 * 导出旧函数名供已有脚本迁移；toDshEvents 的输出 ID 统一带 session- 前缀。
 */
import { existsSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  CLIENT_SOURCES,
  canonicalSessionId,
  encodeSegment,
  importSessionsAsync,
  listWorkBuddySessionsAsync,
  mangleCwd,
  normalizeCwdForDsh,
  readWorkBuddySession as readSession,
  runImportRequest,
  toDshEvents as buildEvents,
  writeZstdFrames,
} from '../../dsh-plugin/lib/workbuddy-import.mjs';

export { CLIENT_SOURCES, canonicalSessionId, encodeSegment, mangleCwd, normalizeCwdForDsh, writeZstdFrames };

/** 读取 WorkBuddy 单会话；cwd 只取确定的来源与已验证的目录，不凭空伪造盘符。 */
export function readWorkBuddySession(file) {
  return readSession(file);
}

/**
 * 兼容旧调用 `toDshEvents(session, id, createdAt)`。
 * session 现在可以带 cwd；裸 id 在这里规范为导入器约定的 session-<id>。
 */
export function toDshEvents(session, sessionId, createdAt) {
  const { title = '', cwd = '', msgs = [] } = session || {};
  return buildEvents({ title, cwd: normalizeCwdForDsh(cwd), msgs }, canonicalSessionId(sessionId), createdAt);
}

function printHelp() {
  console.log(`用法：npm run import:workbuddy -- [选项]

选项：
  --write                 真正落盘（默认 dry-run 只统计）
  --force                 覆盖已存在会话（覆盖前备份全部同 id 目录）
  --project <关键词>      按项目目录名过滤（--cwd 为同义参数）
  --cwd <关键词>          --project 的别名
  --ids <id1,id2>        只导入指定 sessionId
  --limit <N>            最多处理 N 条
  --min-msgs <N>         少于 N 条消息的会话不列（默认 1）
  --report <文件>        输出 JSON 明细
  --restore-backup <路径> 把指定备份文件恢复到对应会话位置
  --help                 显示本帮助`);
}

async function main() {
  const argv = process.argv.slice(2);
  const flag = (name) => argv.includes(name);
  const opt = (name, dflt) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
  };
  if (flag('--help') || flag('-h')) {
    printHelp();
    return;
  }
  const RESTORE = opt('--restore-backup', '');
  if (RESTORE) {
    const restored = await runImportRequest({ action: 'restore-backup', backupPath: RESTORE });
    if (restored.ok) {
      console.log(`已从备份恢复：${restored.backup} → ${restored.target}`);
      console.log('需重启 DSH 后生效。');
    } else {
      console.error(`恢复失败：${restored.error || '未知错误'}`);
      process.exitCode = 1;
    }
    return;
  }
  const DRY = !flag('--write');
  const FORCE = flag('--force');
  /* `--limit 0` 必须是 0 条，不能因为 `Number('0') || Infinity` 变成全量导入 */
  const limitNum = Number(opt('--limit', 'Infinity'));
  const LIMIT = Number.isFinite(limitNum) ? limitNum : Infinity;
  const PROJECT_FILTER = opt('--project', '') || opt('--cwd', '');
  const ONLY_IDS = new Set(opt('--ids', '').split(',').map((s) => s.trim()).filter(Boolean));
  const MIN_MSGS = Number(opt('--min-msgs', '1'));
  const REPORT = opt('--report', '');
  const source = CLIENT_SOURCES.find((c) => c.id === 'workbuddy');

  if (!source || !existsSync(source.projects)) {
    console.error(`找不到 WorkBuddy 数据目录：${source?.projects || CLIENT_SOURCES[0].projects}`);
    process.exitCode = 1;
    return;
  }

  const candidates = (await listWorkBuddySessionsAsync({
    clientId: source.id,
    sources: [source],
    minMsgs: Number.isFinite(MIN_MSGS) ? MIN_MSGS : 1,
  })).filter((s) => {
    if (PROJECT_FILTER && !s.project.includes(PROJECT_FILTER)) return false;
    if (ONLY_IDS.size && !ONLY_IDS.has(s.sessionId) && !ONLY_IDS.has(canonicalSessionId(s.sessionId))) return false;
    return true;
  });
  const selected = Number.isFinite(LIMIT) ? candidates.slice(0, Math.max(0, Math.trunc(LIMIT))) : candidates;
  const keys = selected.map((s) => s.key);
  const result = await importSessionsAsync({
    keys, clientId: source.id, sources: [source], force: FORCE, dryRun: DRY,
    minMsgs: Number.isFinite(MIN_MSGS) ? MIN_MSGS : 1,
  });
  const done = result.items.filter((i) => i.status === 'imported' || i.status === 'convertible');
  const failed = result.items.filter((i) => i.status === 'failed');
  const report = result.items.map((i) => {
    if (i.status === 'failed') return { src: i.src, error: i.error };
    if (i.status === 'skipped') return { sessionId: i.sessionId, title: i.title, status: i.status, src: i.src };
    return {
      sessionId: i.sessionId, title: i.title, cwd: normalizeCwdForDsh(i.cwd) || undefined,
      msgs: i.msgs, events: i.events, target: i.targetFile, status: i.status,
    };
  });
  const msgTotal = done.reduce((n, i) => n + i.msgs, 0);

  console.log(`\n${DRY ? '[DRY-RUN]' : '[WRITE]'}`);
  console.log(`  扫描会话 : ${result.scanned}`);
  console.log(`  可导入   : ${done.length}`);
  console.log(`  跳过     : ${result.skipped}`);
  console.log(`  消息总数 : ${msgTotal}`);
  if (!DRY) console.log(`  已写入   : ${result.imported}`);
  const top = [...done].sort((a, b) => b.msgs - a.msgs).slice(0, 10);
  if (top.length) {
    console.log('\n  最大的 10 个：');
    for (const r of top) {
      console.log(`    ${String(r.msgs).padStart(5)} 条  ${(r.title || '(无标题)').slice(0, 40)}`);
    }
  }
  if (failed.length) {
    console.log(`\n  失败 ${failed.length} 个：`);
    for (const e of failed.slice(0, 5)) console.log(`    ${basename(e.src)}: ${e.error}`);
  }
  if (REPORT) {
    writeFileSync(REPORT, JSON.stringify(report, null, 2), 'utf8');
    console.log(`\n  明细已写入 ${REPORT}`);
  }
  if (DRY) console.log('\n  这是 dry-run；加 --write 才真正落盘。');
  if (failed.length) process.exitCode = 1;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
