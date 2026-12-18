/**
 * WorkBuddy → dsh 对话导入（插件内置能力）—— 公共入口 / 兼容门面
 *
 * ## 为什么要有这个
 *
 * WorkBuddy 的对话存在 `~/.workbuddy/projects/<项目>/<sessionId>.jsonl`，
 * dsh 存在 `~/.dsh/sessions/<projectDir>/<encodeSegment(id)>/session.v4.jsonl.zstd`。
 * 两边格式完全不同，官方也没有互通入口 —— 用户换工具时历史对话只能烂在原地。
 *
 * ## 两个格式的真实差异（都是实测出来的，不是猜的）
 *
 * WorkBuddy 每行一个对象，`type` 是：
 *   message             {role, content:[{type:"input_text"|"output_text"|"image_blob_ref",text}]}
 *   reasoning           {text}                      ← 独立行，要挂回最近的 assistant
 *   function_call       {callId, name, arguments}
 *   function_call_result{callId, output}
 *   ai-title            {aiTitle}                   ← 字段名是 aiTitle，不是 title
 *   custom-title        {customTitle}               ← 同上，且优先级更高
 *
 * dsh 的 `session.v4.jsonl.zstd` 是**多帧 zstd**：首帧 `{"type":"session","version":4,...}`，
 * 之后每个事件一帧，`seq` 从 0 连续递增。事件种类：
 *   turn/start → step/start → user/message → assistant/message
 *   → tool/call → tool/result → step/end → turn/end → session/title
 *
 * 不再写 permission/preset、sandbox/mode、approval/policy：官方导入器不写这些事件，
 * 权限应沿用 DSH 当前用户设置，不能把历史会话（续聊时）固定成「完全访问、无需审批」。
 *
 * ## 多帧这个坑
 *
 * 用一次性 `zstdCompressSync` 压整个 jsonl 的话，dsh 只能读到第一帧 ——
 * 解出来只有 0.2 KB / 1 行（我排查了很久）。必须**每个事件压一帧**。
 * 反过来读的时候也要逐帧解，`zstdDecompressSync` 只解第一帧。
 *
 * ## 模块布局（T-14 拆分）
 *
 * 本文件只保留**公共 API 门面**（显式重导出，不写逻辑）；实现按职责拆在 `./import/`：
 *   paths.mjs      DSH 路径解析与 cwd/目录键编码
 *   limits.mjs     资源上限常量与文本截断
 *   zstd.mjs       zstd 多帧读写（惰性加载）
 *   sources.mjs    客户端数据源清单与探测
 *   readers.mjs    WorkBuddy jsonl 读取与按类型解析器调度
 *   events.mjs     工具配对修复、DSH v4 事件构建与生命周期自检
 *   workspace.mjs  workspace.json 文件回退挂载
 *   backup.mjs     会话文件枚举、覆盖前备份/轮转/恢复、索引备份
 *   scan.mjs       会话索引、扫描缓存、盘点与分组
 *   merge.mjs      重复项目目录归并
 *   import-run.mjs 筛选/材料准备/手写与 writer 两条导入循环
 *   request.mjs    插件与控制台共用的 HTTP 请求映射
 *
 * 设计约束：子模块只单向依赖更底层模块，不得反向 import 本文件；内部符号不经本门面暴露。
 * 详见 docs/import-split-plan-2026-12-18.md。
 */

export {
  WB_PROJECTS,
  WB_DB,
  resolveDshHome,
  dshSessionsDir,
  dshBackupDir,
  DSH_SESSIONS,
  DSH_BACKUP_DIR,
  isAbsoluteCwd,
  normalizeCwdForDsh,
  encodeSegment,
  canonicalSessionId,
  mangleCwd,
  sameSessionDir,
} from './import/paths.mjs';

export { MAX_TEXT_CHARS, MAX_IMPORT_SESSIONS } from './import/limits.mjs';

export { writeZstdFrames, splitZstdFrames, readZstdFrames } from './import/zstd.mjs';

export { CLIENT_SOURCES, detectClients } from './import/sources.mjs';

export { textOf, cwdFromProjectDir, readWorkBuddySession } from './import/readers.mjs';

export { repairToolPairing, toDshEventsWithReport, toDshEvents } from './import/events.mjs';

export { attachSessionToWorkspaceFileSync } from './import/workspace.mjs';

export {
  sessionFilesInDir,
  collectSessionDirs,
  listSessionBackups,
  restoreLatestBackup,
  restoreBackupFile,
  BACKUP_ARCHIVE_LIMIT,
  backupSessionFile,
  backupSessionIndex,
} from './import/backup.mjs';

export {
  readSessionIndex,
  clearImportScanCache,
  pruneImportScanCache,
  importScanCacheSize,
  listWorkBuddySessions,
  listWorkBuddySessionsAsync,
  groupByClientAndUser,
} from './import/scan.mjs';

export { mergeDuplicateSessionDirs } from './import/merge.mjs';

export { importSessions, importSessionsAsync, importSessionsWithWriter } from './import/import-run.mjs';

export { runImportRequest } from './import/request.mjs';
