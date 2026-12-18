# 导入功能待办清单（2026-12-18 续）

> 依据 `docs/import-review-2026-12-18.md` 中尚未关闭的 IMP-06 ~ IMP-20 梳理。IMP-01 ~ IMP-05 已于 2026-12-18 修复。
> 状态口径：待处理 / 进行中 / 已完成 / 部分完成 / 暂缓（附原因）。

## 总览

| 编号 | 优先级 | 事项 | 状态 |
|---|---|---|---|
| T-06 | 中 | 控制台 / CLI 手写路径与插件原生路径行为不一致 | 已完成 |
| T-07 | 中 | `DSH_HOME` 不一致（扫描 / 备份写死 `~/.dsh`） | 已完成 |
| T-08 | 中 | 无单飞锁 / 取消 / 进度；批量 `force` 无确认 | 已完成 |
| T-09 | 中 | 无资源上限与全量同步扫描阻塞 | 已完成 |
| T-10 | 中 | 解析保真缺失（Qoder 分支/thinking、Codex freeform、isError） | 已完成 |
| T-11 | 中 | `engines >=18` 与 zstd 静态导入（需 ≥22.15）冲突 | 已完成 |
| T-12 | 低 | `runImportRequest` 同步 / Promise 混用 | 已完成 |
| T-13 | 低 | 两条写入路径逻辑重复并漂移 | 已完成 |
| T-14 | 低 | `workbuddy-import.mjs` 单文件 1500+ 行 | 已完成 |
| T-15 | 低 | `readZstdFrames` 按 magic 扫描分帧可能误切 | 已完成 |
| T-16 | 低 | 扫描缓存无界 | 已完成 |
| T-17 | 低 | 标题回退可能取注入文本；时区硬编码 | 已完成 |
| T-18 | 低 | 备份仅一份滚动 `.bak`，无恢复入口 | 已完成 |
| T-19 | 低 | CLI / 文档参数漂移（`--cwd` vs `--project`） | 已完成 |
| T-20 | 低 | 上述修复的回归测试缺口 | 已完成 |

---

## T-06 控制台 / CLI 手写路径一致性

- **问题描述**：`importSessions`（控制台 `/api/import` 与 CLI 使用）不挂工作区、不预热投影缓存、不返回 `attached/attachReason`；插件路径与手写路径结果结构不一致。
- **影响范围**：独立控制台、`tools/dev/workbuddy-import.mjs`、无 DSH 服务宿主下的回退路径。
- **优先级**：中。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs`（`importSessions`、`runImportRequest`）、`dsh-plugin/lib/native-import.mjs`（`attachSessionToWorkspaceFile`）、`dashboard/server.mjs:2050-2067`、`tools/dev/workbuddy-import.mjs`、`dsh-plugin/lib/client.js`（导入结果提示）。
- **完成标准**：手写路径写入成功后通过 `workspace.json` 文件回退把会话挂入对应工作区（无注册表/无 cwd 时给出 `attachReason`）；每项返回 `native:false`、`attached`、`workspacePath?`/`attachReason?`；结果与文档明确提示「投影缓存未预热，需重启 DSH」；`runImportRequest` 同步/异步统一；有单测覆盖。
- **当前状态**：已完成（手写路径回退挂载 workspace.json，item 带 native/attached；面板/文档提示需重启）。

## T-07 `DSH_HOME` 统一

- **问题描述**：`workbuddy-import.mjs` 的 `DSH_SESSIONS` / `DSH_BACKUP_DIR` 固定为 `~/.dsh/...`，而 `native-import.mjs` 的 `dshHome()` 尊重 `DSH_HOME`；设置自定义 `DSH_HOME` 后盘点、`exists`、备份、`force`、merge 全部错位。
- **影响范围**：设置 `DSH_HOME` 的用户、测试注入、CLI/控制台/插件全路径。
- **优先级**：中。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs:42-45, 869, 1058, 1295, 1404, 1507-1510, 1597`、`native-import.mjs:31-34`、`dsh-plugin/lib/routes.mjs`（GET 盘点）、`dashboard/server.mjs`、`tools/dev/workbuddy-import.mjs`。
- **完成标准**：新增 `dshHomeDir()/dshSessionsDir()/dshBackupDir()` 惰性读取 `DSH_HOME`，所有内部默认值与调用点统一使用；保留旧常量导出兼容；新增临时 `DSH_HOME` 测试覆盖盘点、`exists`、备份、merge。
- **当前状态**：已完成（`resolveDshHome/dshSessionsDir/dshBackupDir` 惰性解析 `DSH_HOME`，内部默认与测试已切）。

## T-08 单飞锁 / 取消 / 进度 / force 确认

- **问题描述**：插件导入路由无全局并发锁、无请求断开取消、无进度；前端等待期间只有「导入中…」；批量 `force` 无二次确认。
- **影响范围**：插件「导入」页、`/workbuddy/import` 路由、原生 writer 的取消语义。
- **优先级**：中。
- **涉及文件/位置**：`dsh-plugin/lib/routes.mjs`（`/workbuddy/import` handler）、`dsh-plugin/lib/index.js:2861`（importRequest 注入）、`dsh-plugin/lib/native-import.mjs`、`dsh-plugin/lib/workbuddy-import.mjs`（`importSessions` / `importSessionsWithWriter`）、`dsh-plugin/lib/client.js:7704-7748`（handleImport）。
- **完成标准**：同一时刻只允许一个导入任务，第二次 POST 返回 409 `busy`；`res` 非正常关闭时 `AbortController` 中止任务；`GET /workbuddy/import?progress=1` 返回当前进度，前端轮询显示 `done/total`；`force` 提交前 `window.confirm` 展示覆盖风险；新增路由并发/进度/取消测试与静态检查。
- **当前状态**：已完成（单飞 409 busy、进度快照 GET ?progress=1、断开 AbortSignal、面板轮询与 force 确认）。

## T-09 资源上限与同步扫描

- **问题描述**：没有单文本块、单会话事件、单次导入条数上限，超长文本会原样进日志；冷盘点全量同步读取约 480 文件/1GB 阻塞宿主事件循环约 10 秒。
- **影响范围**：大工具输出会话、全量导入、首次打开导入页。
- **优先级**：中。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs`（`toDshEvents*`、`selectImportList`、`listWorkBuddySessions`、`parseByKind`）。
- **完成标准**：单文本/参数/结果块按 `MAX_TEXT_CHARS`（默认 262144）截断并计数返回（`truncated`）；单次导入会话数设上限（默认 1000）并在结果里报告 `truncatedSessions`；测试覆盖；异步化盘点若受限于现有同步 API 需单独标注并给出后续方案。
- **当前状态**：已完成（2026-12-18）。文本截断/会话数上限/缓存已有；异步化专项新增 off-thread 扫描 worker（`parse-worker.mjs` / `worker-client.mjs`）、`listWorkBuddySessionsAsync`（进度/取消/降级，缓存仍归主进程）、异步导入链路（`importSessionsAsync`、异步筛选/异步读材料、会话间 yield），路由/控制台/工具/CLI 全部切换；真实数据冷扫描主线程最大间隔 8503ms → 95ms，同步/异步结果 deepEqual（480 条）；详见 `docs/import-async-plan-2026-12-18.md`。

## T-10 解析保真

- **问题描述**：Qoder 丢弃 `thinking`，且不按 `active-leaf` 剪枝（把废弃分支线性拼进同一会话）；Codex 丢弃 `custom_tool_call` / `custom_tool_call_output`（freeform 工具整段丢失）与 `compacted`；三端均丢弃 `tool_result` 的 `is_error`（`tool/result` 固定写 `isError:false`）。
- **影响范围**：Qoder/Codex/WorkBuddy 源会话导入后的内容完整性。
- **优先级**：中。
- **涉及文件/位置**：`dsh-plugin/lib/client-parsers.mjs`（`parseQoderSession`、`parseCodexSession`、`contentToText`）、`dsh-plugin/lib/workbuddy-import.mjs`（`readWorkBuddySession`、`toDshEventsWithReport`、`buildDshEvents`）。
- **完成标准**：Qoder 有 `active-leaf` 时从最后一个叶节点沿 `parentUuid` 回溯重建活动分支（无叶节点回退线性）；`thinking` 块写入 `reasoning`；Codex 支持 `custom_tool_call(_output)` 与 `compacted`；三端保留 `isError` 到 `tool/result.message.isError`；新增夹具单测。
- **当前状态**：已完成（Qoder active-leaf 剪枝+thinking、Codex custom_tool_call/compacted、三端 isError）。

## T-11 Node 版本声明与 zstd 加载

- **问题描述**：`workbuddy-import.mjs` 顶层静态 `import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'`（Node ≥22.15），而两处 `engines` 与 README 写 Node ≥18；Node 18/20 加载控制台/插件即崩溃。
- **影响范围**：Node 18/20 用户、控制台启动、CLI、插件加载。
- **优先级**：中。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs:37`、`package.json`、`dsh-plugin/package.json`、`README.md`、`dashboard/server.mjs:80`。
- **完成标准**：改为惰性取 zstd，仅在真正写/读 zstd 时检查并抛出可读错误（注明需要 Node ≥22.15）；`node --check`/全部测试通过；README 补充说明。
- **当前状态**：已完成（zstd 惰性 require，Node 18/20 不再加载即崩；文档已注明导入需 22.15+）。

## T-12 `runImportRequest` 统一异步

- **问题描述**：有 writer 返回 Promise，无 writer 同步返回对象，调用方漏 `await` 会把 Promise 序列化。
- **影响范围**：`dsh-plugin/lib/routes.mjs`、`dashboard/server.mjs`、`native-import.mjs`、测试。
- **优先级**：低。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs:1775`、`dashboard/server.mjs:2050-2066`、`dsh-plugin/tests/workbuddy-import-flow.test.mjs`。
- **完成标准**：`runImportRequest` 始终 `async`；所有调用方 `await`；手写路径结果保持一致；测试更新通过。
- **当前状态**：已完成（`runImportRequest` 始终 async；控制台/测试调用方已 await）。

## T-13 写入路径去重

- **问题描述**：`importSessions` 与 `importSessionsWithWriter` 各写一套解析/映射/统计流程，已出现计数与备份语义差异。
- **影响范围**：`workbuddy-import.mjs`。
- **优先级**：低。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs`（两个导入函数）。
- **完成标准**：抽取共享的 `prepareImportMaterial`（解析/标准化 cwd/标题/事件/repair/截断统计），两个入口只保留落盘与结果汇总差异；测试全过。
- **当前状态**：已完成（抽取 `prepareImportMaterial`/`selectLimitedImportList`/`backupAllSameIdDirs`/`failedItem`）。

## T-14 单文件拆分

- **问题描述**：`workbuddy-import.mjs` 约 2300 行，混合扫描、解析器调度、事件映射、zstd、备份、合并、HTTP 映射。
- **影响范围**：可维护性。
- **优先级**：低。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs` → 拆为 `dsh-plugin/lib/import/*.mjs` + 兼容门面。
- **完成标准**：按职责拆分为独立小模块且 `vendor`/发包清单/全部测试通过。
- **当前状态**：已完成（2026-12-18）。`workbuddy-import.mjs`（2316 行 / 45 导出）拆为 106 行兼容门面 + `dsh-plugin/lib/import/` 下 12 个职责模块（最大 453 行）；导出集合逐项一致、60 个函数逐字保真、依赖单向无环；`vendor.mjs` 新增 `dsh-plugin/lib/import` 目录并同步快照；新增结构测试 `import-modules.test.mjs`；`release:check` 全绿（lib 328 / bridge 444 / plugin 423 项·414 通过·9 跳过）。完整方案、边界、验证与验收记录见 `docs/import-split-plan-2026-12-18.md`。

## T-15 zstd 分帧解析

- **问题描述**：`readZstdFrames` 用 magic 字节扫描切帧，压缩载荷中偶现 `28 B5 2F FD` 会误切并静默丢数据。
- **影响范围**：测试/诊断与 merge 读 header。
- **优先级**：低。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs:690-709`（现约 905-930）。
- **完成标准**：按 zstd 帧头/块长度解析标准帧并跳过 skippable frame，按帧边界解压；多帧往返与现有测试全过；新增 skippable/非 zstd 容错测试。
- **当前状态**：已完成（`splitZstdFrames` 按帧头/块长度解析，跳过 skippable frame；测试覆盖）。

## T-16 扫描缓存容量控制

- **问题描述**：`IMPORT_SCAN_CACHE` 只增不减，删除/改名的源文件永不清理。
- **影响范围**：长期运行内存占用。
- **优先级**：低。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs:775-800`。
- **完成标准**：缓存设容量上限（默认 4000）并做 LRU 淘汰；命中刷新顺序；可清理不存在的键；测试覆盖。
- **当前状态**：已完成（扫描缓存 4000 条 LRU + 命中刷新 + `pruneImportScanCache`）。

## T-17 标题回退与时区

- **问题描述**：无标题会话取首条 user 文本作标题，可能取到 Qoder 注入文本（如 `A goal has been set…`）；`clientTimeZone` 硬编码 `Asia/Shanghai`。
- **影响范围**：导入后的侧边栏标题、user/message 来源元数据。
- **优先级**：低。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs`（标题回退段、`buildDshEvents` user/message）。
- **完成标准**：标题跳过明显的注入/中断标记文本并取下一个真实用户消息；时区从 `Intl.DateTimeFormat().resolvedOptions().timeZone` 读取（兜底 `Asia/Shanghai`）；新增测试。
- **当前状态**：已完成（标题跳过注入/中断标记并引用真实消息 seq；clientTimeZone 取本机时区）。

## T-18 备份多版本与恢复

- **问题描述**：`backupSessionFile` 每次覆盖同一份 `.bak`，没有恢复入口。
- **影响范围**：`force` 覆盖回滚与误操作恢复。
- **优先级**：低。
- **涉及文件/位置**：`dsh-plugin/lib/workbuddy-import.mjs`（`backupSessionFile`）、`dsh-plugin/lib/routes.mjs` / `dashboard/server.mjs` / CLI。
- **完成标准**：最新备份仍写 `.bak`（兼容旧测试），被覆盖的旧 `.bak` 轮转为带时间戳的归档（保留最近 N 份）；提供 `action:'restore-backup'`（按 key 或备份路径）把指定备份原子恢复到当前会话位置并拒绝越界路径；CLI 支持 `--restore-backup <path>`；测试覆盖。
- **当前状态**：已完成（`.bak` 轮转保留 5 份归档；`restore-backup` API/CLI；面板失败明细可恢复备份）。

## T-19 CLI / 文档参数一致

- **问题描述**：文档写 `--cwd`，CLI 实际只解析 `--project`，`--cwd` 被静默忽略导致全量导入；审计文档未纳入版本库。
- **影响范围**：`tools/dev/workbuddy-import.mjs`、`docs/import-workbuddy.md`。
- **优先级**：低。
- **涉及文件/位置**：`tools/dev/workbuddy-import.mjs:50-51`、`docs/import-workbuddy.md:53` 及 CLI 说明段。
- **完成标准**：`--project` 与 `--cwd` 作为同义参数（并打印提示/帮助）；新增 `--help` 列出全部参数；文档示例与实现一致；`docs/import-dsh-0.3.0-audit.md` 纳入版本库（git add）。
- **当前状态**：已完成（`--cwd` 与 `--project` 同义、`--help`、文档同步；审计文档已生成待随提交入库）。

## T-20 测试补齐

- **问题描述**：路由守卫、force 回滚（已完成）、新修项的回归用例缺少。
- **涉及文件/位置**：`dsh-plugin/tests/`。
- **完成标准**：为 T-06 ~ T-19 每项补单测（DSH_HOME、并发/进度/取消、截断、解析夹具、惰性 zstd、异步 API、帧解析、缓存、标题/时区、备份恢复、CLI 参数）；`npm run release:check` 全绿。
- **当前状态**：已完成（新增/更新导入测试 80+ 项）；`test:plugin` 419 项 / 410 通过 / 0 失败 / 9 跳过；带 DSH 环境 flow 12/12；`release:check` 全绿（lib 328 / bridge 444 / plugin 410 / 独立分发与 GitHub 直装演练通过）。

---

## 受阻 / 需确认事项（随处理更新）

- **T-09 异步盘点/解析（已完成，2026-12-18）**：全量扫描已移入 worker（Electron 打包 Node 24.22 下实测通过），导入循环异步读材料并在会话之间 `yield`；单会话内解析仍在主线程（最大单文件 ~0.9s，见方案「遗留与边界」），如需可再迁入 worker。
- **T-14 单文件拆分（已完成，2026-12-18）**：`workbuddy-import.mjs` 现为 106 行兼容门面（45 个导出不变），实现拆在 `dsh-plugin/lib/import/` 下 12 个模块（`paths`/`limits`/`zstd`/`sources`/`readers`/`events`/`workspace`/`backup`/`scan`/`merge`/`import-run`/`request`）；`vendor.mjs` 增加 `dsh-plugin/lib/import` 条目并同步快照；详见 `docs/import-split-plan-2026-12-18.md`。
- **审计/清单文档入库**：`docs/import-dsh-0.3.0-audit.md`、`docs/import-review-2026-12-18.md`、`docs/import-remediation-todo-2026-12-18.md`、`docs/import-split-plan-2026-12-18.md`、`docs/import-async-plan-2026-12-18.md` 已落盘并随 2026-12-18 提交入库（与本轮全部导入相关改动一并提交）。
- **真实续聊权限验证**：权限事件已移除并由 DSH 回读通过，但“续聊时按用户当前权限设置执行”未做真实模型调用验证（需用户手动在 DSH 里续聊确认）。
