# 对话导入功能审查问题清单

- 日期：2026-12-18
- 范围：插件导入器与路由链路（`dsh-plugin/lib/workbuddy-import.mjs`、`native-import.mjs`、`client-parsers.mjs`、`routes.mjs`、`index.js`、`client.js`）、控制台与 CLI 入口（`dashboard/server.mjs`、`tools/dev/workbuddy-import.mjs`）、相关测试与文档。
- 基线：工作区当前代码（含 2026-12-18 已落盘但未提交的原生写入、step 编号修复、遗留目录识别、前端刷新等改动）。12-17 审计报告中的 v4 格式问题不在本清单重复列入。
- 方法：逐段代码审读；对照 DSH 0.3.0-rc.2 包内官方导入插件 `@deepseek-ai/dsh-deepseek-chat-import` 与 GitHub `double-coding-lab/dsh-session-import`；用打包版 DSH 的真实 `JsonlSessionPersistence`、`SessionStore` 做隔离探针（见附录）。
- 状态：**IMP-01 ~ IMP-20 全部已修复（2026-12-18）**；IMP-09 的异步化专项见 `docs/import-async-plan-2026-12-18.md`，IMP-14 单文件拆分见 `docs/import-split-plan-2026-12-18.md`。
- 严重度：
  - **高**：会导致导入失败、数据损坏或丢失、或引入不安全权限默认值；发布前应修。
  - **中**：行为不一致、边界场景失效、性能/资源风险或明显解析丢失；建议下一轮处理。
  - **低**：可维护性、健壮性与文档一致性问题。

## 总览

| ID | 严重度 | 问题 | 主要位置 |
|---|---|---|---|
| IMP-01 | 高 | 未配对工具调用/结果使整条会话导入失败；手写路径无校验会写坏日志 | `workbuddy-import.mjs` `toDshEvents` |
| IMP-02 | 高 | 固定写入 `danger-full-access` + `approval/policy: never` | `workbuddy-import.mjs:430-432` |
| IMP-03 | 高 | `force` 覆盖先删后建、不可回滚、不查活跃会话、多目录只备份一份 | `native-import.mjs:219-320` |
| IMP-04 | 高 | 「整理重复目录」移动/重命名但不改 header，合并后原生 `list()` 判损坏 | `workbuddy-import.mjs:1300-1385` |
| IMP-05 | 高 | `/workbuddy/import` 缺 `x-workbuddy-panel` 守卫与 Content-Type 校验 | `routes.mjs:1125-1194` |
| IMP-06 | 中 | 控制台/CLI 手写路径不做校验、挂载、预热，与插件原生路径不一致 | `dashboard/server.mjs:2050-2067`、`tools/dev/workbuddy-import.mjs` |
| IMP-07 | 中 | `DSH_HOME` 不一致：扫描/备份写死 `~/.dsh`，原生写入用 `DSH_HOME` | `workbuddy-import.mjs:42-43`、`native-import.mjs:32-33` |
| IMP-08 | 中 | 无单飞锁/取消/进度；前端 15 分钟盲等；force 批量无确认 | `routes.mjs`、`client.js:3818-3819` |
| IMP-09 | 中 | 无资源上限；全量同步解析阻塞宿主主线程 | `workbuddy-import.mjs` 扫描与解析 |
| IMP-10 | 中 | 解析保真缺失：Qoder thinking/分支、Codex freeform 工具、`isError` | `client-parsers.mjs`、`workbuddy-import.mjs:572` |
| IMP-11 | 中 | `engines` 声明 Node ≥18，但静态导入 zstd（需 ≥22.15） | `package.json`、`workbuddy-import.mjs:37` |
| IMP-12 | 低 | `runImportRequest` 按入参同步返回或返回 Promise | `workbuddy-import.mjs` |
| IMP-13 | 低 | 两条写入路径逻辑重复并已出现漂移 | `workbuddy-import.mjs` |
| IMP-14 | 低 | 单文件 1450 行，扫描/映射/zstd/备份/合并/HTTP 映射混杂 | `workbuddy-import.mjs` |
| IMP-15 | 低 | `readZstdFrames` 靠 magic 扫描分帧，可能误切帧 | `workbuddy-import.mjs:690-709` |
| IMP-16 | 低 | 扫描缓存无界，不清理已删除/改名的源文件 | `workbuddy-import.mjs:775-800` |
| IMP-17 | 低 | 标题回退可能取到注入文本；时区硬编码 | `workbuddy-import.mjs:500`、`toDshEvents` 标题段 |
| IMP-18 | 低 | 每会话仅一份滚动 `.bak`，无恢复入口 | `backupSessionFile` |
| IMP-19 | 低 | 文档 `--cwd` 与 CLI `--project` 不一致；审计报告未入库 | `docs/import-workbuddy.md:53`、`tools/dev/workbuddy-import.mjs:51` |
| IMP-20 | 低 | 多个关键路径无测试覆盖 | `dsh-plugin/tests/` |

---

## 高严重度

### IMP-01 未配对工具调用/结果使整条会话导入失败（已修复 2026-12-18）

- **位置**：`dsh-plugin/lib/workbuddy-import.mjs` 的 `toDshEvents`（约 505–585 行）。
- **证据**：
  - 真机探针（附录 A）用打包版真实持久层导入两个夹具：
    - 调用无结果：`imported:0, failed:1`，`回读校验失败：… step/end leaves unresolved tool call c1`
    - 结果无调用：`imported:0, failed:1`，`回读校验失败：… tool/result gone has no advertised tool lifecycle`
  - 本机全量源会话统计：480 条中 **54 条（11.3%）** 存在未配对或重复的 `callId`（被中断的会话、rewind 后常见）。
  - 现有逻辑把 `tool_call` 折入 `assistant/message` 的 `tool-call` 块并另发 `tool/call`，`tool_result` 直接发 `tool/result`；未做配对修复，只在原生路径依赖写后回读校验兜底。
- **影响**：
  - 原生路径下整条会话导入失败并回滚；最需要导入的「被中断过的会话」反而导不进。
  - 手写回退路径（控制台/CLI）不做回读校验，会把违规日志当成功写入，用户点开才报错。
- **建议**：
  1. 在 `toDshEvents` 之前增加配对修复：丢弃无对应调用的 `tool_result`、为无结果的 `tool_call` 补一条确定性错误结果、重复 `callId` 去重，并保证 assistant 正文 `tool-call` 块、`tool/call`、`tool/result` 在同一 step 内一致。
  2. 写入前用 DSH 同规则校验（原生路径先校验再 `create`；手写路径至少跑同一校验器），把「修复/忽略条数」通过 `repair` 字段返回并在面板提示。
- **验收**：上述两个夹具导入成功且原生 `openRead` 通过；`item` 返回修复计数；新增单测与真机探针用例。
- **修复（2026-12-18）**：
  - 新增 `repairToolPairing()` 与 `toDshEventsWithReport()`：孤立结果丢弃；只在同一 turn 段内、按出现顺序配对；重复 `callId` 的后续调用改名为 `<id>__dupN`；仍无结果的调用在同一 step 补 `isError: true` 占位结果（`sourceEventSeqs` 指向对应 `tool/call`）。转换后用内置 `assertToolLifecycles()` 做写入前自检，手写路径也不会把违规日志当成功写出。
  - 结果与 item 返回 `repaired` / `repair: { orphanResults, syntheticResults, duplicateCalls }`，面板结果行显示「已修复 N 处工具配对」。
  - 验证：真机探针两个夹具由 `failed:1` 变为 `imported:1, failed:0`；本机 480 条源会话全量 dry-run 为 468 条可转换、**0 失败**，52 条会话共修复 463 处；新增单测、流程与原生假服务用例全过。

### IMP-02 固定写入完全权限事件（已修复 2026-12-18）

- **位置**：`dsh-plugin/lib/workbuddy-import.mjs:430-432`。
- **证据**：`toDshEvents` 开头固定 push `permission/preset: danger-full-access`、`sandbox/mode: danger-full-access`、`approval/policy: never`。DSH `dsh-permission-presets` 的 `applyPermissionEvent` 会把这三类事件折叠为会话当前权限状态；官方导入器不写这些事件。
- **影响**：导入的历史会话在 DSH 里继续对话时，可能以「完全访问、无需审批」执行工具，用户并不知情。属于不安全的默认值。（基于包内实现审读，未做真实续聊调用验证。）
- **建议**：删除这三条事件，让 DSH 按当前用户设置投影默认值；若产品上确需固定，至少改为 `approval/policy: ask` + 默认 sandbox，并在文档中说明。
- **验收**：导入日志不含上述事件；新导入会话续聊时的权限以 DSH 当前设置为准。
- **修复（2026-12-18）**：从 `toDshEvents` / `buildDshEvents` 删除 `permission/preset`、`sandbox/mode`、`approval/policy` 三次写入；事件示例文档与单测同步更新（断言导入日志不含这三类事件、`turn/start` 成为首事件）。真机持久层导入回读通过。

### IMP-03 `force` 覆盖不可回滚且存在活跃会话/多备份缺口（已修复 2026-12-18）

- **位置**：`dsh-plugin/lib/native-import.mjs:219-320`（writer 的 `exists && force` 分支及失败清理）。
- **证据**（代码审读）：
  - 顺序为：只对 `existingFile || targetFile` 做一次 `backupSessionFile` → 遍历 `sessionsDir/*/<encodeSegment(id)>` 全部 `rm` → `persistence.create`。
  - `create`/`append`/回读失败时只 `cleanupNewSession()` 删除本次新目录；**旧目录已被删除**，只剩 `.bak`；抛错信息不含备份路径，`backups` 计数也不含它。
  - 未检查会话是否正被 DSH 打开/续聊（未调用 `sessions`/`agents` 判断活跃）；多个同 id 目录中仅第一份被备份，其余直接删除。
- **影响**：
  - 写入失败即造成「旧会话消失、只剩备份文件」，UI 无法定位备份。
  - 覆盖正在使用的会话可能破坏当前对话；持久层 tracker 仍持有该 id 时 `create` 报 `already exists`，但旧文件此时已删。
  - 同 id 冲突目录（遗留目录键/跨客户端碰撞）可能无备份丢失。
- **建议**：
  1. `force` 前检查 live 状态（如 `sessions.get(id)` / `agents.get(id)`），活跃则拒绝或先按 DSH teardown 流程驱逐。
  2. 旧目录先 `rename` 到临时名（staging），新会话写入 + 回读全部通过后再删除；任一步失败则 `rename` 回来并恢复原状。
  3. 备份每一个将被删除的同 id 目录；多个目录内容哈希不同则拒绝 `force`；错误对象带上备份路径并计入 `backups`。
  4. UI 在 `force` 前明确提示将覆盖的会话数/预计体积及「续聊内容会被覆盖」。
- **验收**：模拟 `create` 失败后旧会话可正常列出且内容不变；重复目录场景所有旧目录都有备份；活跃会话被拒绝覆盖。
- **修复（2026-12-18）**：
  - `native-import.mjs` 写入前检查 `sessions.get(id)` / `agents.get(id)`，活跃则抛「拒绝覆盖」且不动文件；
  - 覆盖流程改为：对 `collectSessionDirs()` 找到的每个同 id 目录逐一 `backupSessionFile` → `rename` 到 `sessionsDir` 之外的暂存区 `.import-staging-<pid>-<rand>` → `persistence.create/append/flush` + 回读 → 成功后才删除暂存目录；`create` 失败或回读失败时清理新目录并把暂存目录移回原位，错误带「旧会话已恢复」、备份路径及 `error.backups`/`error.backup`；
  - 失败 item 与 `backups` 计数保留已生成的备份路径；手写回退路径同样备份全部同 id 目录、先写新文件成功后再清遗留目录；
  - 验证：新增单测（活跃拒绝、create/回读失败回滚且无暂存残留、双遗留目录备份 2 份）；真机探针 `native-legacy-force-probe.mjs`：force 后 `imported:1, backups:1, LEGACY_GONE:true, NATIVE_LIST current, OPENREAD 7`。

### IMP-04 「整理重复目录」制造 DSH 判为损坏的会话（已修复 2026-12-18）

- **位置**：`dsh-plugin/lib/workbuddy-import.mjs:1300-1385`（`mergeDuplicateSessionDirs`）；分组归一化在 `:1314`，冲突改名为 `${sid}-merged` 在 `:1359`。
- **证据**：
  - 真机探针（附录 A）：规范目录 `--E-~6D4B~8BD5--` 与字面历史目录 `--E-测试--` 各有一份 `session-s1` → 合并返回 `{groups:1, moved:0, renamed:1, removed:1}` → 随后原生 `list()` 抛：
    `corrupt session log "...\--E-~6D4B~8BD5--\session-s1-merged\session.v4.jsonl.zstd": header id "session-s1" and cwd identify "...\session-s1\session.v4.jsonl.zstd"`
  - 合并只做 `renameSync`，不重写 header 的 `id`/`cwd`；DSH 的 `assertStoredIdentity` 比对路径与 `(header.cwd, header.id)`；头对不上直接 `throw`，会拖垮整个会话列表。
  - 分组时 `.replace(/-+/g, '-')` 会折叠连续 `-`，而原生 `projectKey` 保留该区别，可能把不同项目目录误并成一组。
- **影响**：执行一次「整理重复目录」即可让被移动/改名的会话（甚至整个列表）不可读；`dry-run` 也不提示哪些会被判无效。
- **建议**：
  1. 合并必须同步重写 header，或先将冲突会话按 DSH 规则迁移并校验身份；否则下线该功能。
  2. 分组键与原生 `projectKey` 完全一致，不做 `-+` 折叠或额外小写化。
  3. 对每个待移动/重命名会话，按「目标路径 + header」预检身份，不成立则跳过并在 `dry-run` 标红。
  4. 增加「合并后用真实 `JsonlSessionPersistence.list()` 能读回」的测试。
- **验收**：上述探针合并后 `list()` 正常返回；冲突会话要么被重写为合法日志，要么被跳过并提示。
- **修复（2026-12-18）**：
  - 分组键与 `sameSessionDir()` 去掉 `-+` 折叠（保留原生 `projectKey` 的字面连字符区别）；目标目录优先选对会话 `header.cwd` 是规范编码的目录（`mangleCwd(cwd)`）。
  - 移动前读取会话头校验 `encodeSegment(header.id) === 目录名` 且目标目录匹配 `mangleCwd(header.cwd)`，否则记为 `skip-invalid` 并保留现场；
  - 同 id 冲突不再改名 `<id>-merged`，改为把重复副本整目录隔离到 `~/.dsh/import-backups/merge/<时间戳>/<源目录>/<id>`（结果字段 `quarantined`，`to` 指向隔离目录），随后删除确实搬空的源目录；
  - 真机探针 `review-merge-probe.mjs`：同 id 场景 `quarantined:1` 后 `list()` 只返回 `session-s1` 不再抛错；不同 id 场景 `moved:1` 后 `list()` 正常返回两条；新增单测覆盖移动、隔离、跳过不匹配会话与 dry-run。

### IMP-05 导入路由缺少面板头守卫与请求体校验（已修复 2026-12-18）

- **位置**：`dsh-plugin/lib/routes.mjs:1125-1194`（`/workbuddy/import` GET/POST）。
- **证据**：
  - 同文件 22 处写路由均检查 `guard(req)`（`x-workbuddy-panel === '1'`，`:102`），控制台写接口也有同类守卫；唯独该路由 GET/POST 都未调用。
  - `:1128` 注释写「只读保护靠 `readOnly()`」，但 handler 内没有 `readOnly(req,res)` 调用（全文件 grep 仅此一处注释）。
  - `readJsonBody`（`:29`）不校验 `Content-Type`，上限 64KB；`text/plain` 简单请求也会被解析。
- **影响**：
  - 同机任意网页可发出简单请求触发导入、`force` 覆盖、`merge` 删目录（目前仅依赖 DSH WebServer 自身的鉴权层）。
  - GET 暴露全部会话标题、`cwd`、`uid`，并触发全量盘点（冷启动约 10 秒）。
  - 与模块自身注释声明的「写操作强制自定义头挡 CSRF」相违背。
- **建议**：POST 强制 `guard(req)`；GET 同样加 `guard`（或按敏感度改为只在面板内使用并加头）；校验 `Content-Type: application/json`；补充无头 403 / 有头 200 的路由测试。
- **验收**：`import-routes.test.mjs` 覆盖无头 GET/POST 403、带头 200、错误 Content-Type 415。
- **修复（2026-12-18）**：`/workbuddy/import` handler 最前面统一 `guard(req)`（GET/POST 无 `x-workbuddy-panel: 1` 均 403）；POST 校验 `Content-Type` 以 `application/json` 开头，否则 415；路由注释改为真实行为。新增路由测试断言无头 GET/POST 403、`text/plain` 415，且被拒请求不会调用 `importRequest`。

---

## 中严重度

### IMP-06 控制台与 CLI 走未校验的手写路径

- **位置**：`dashboard/server.mjs:2050-2067`（`POST /api/import` 同步调用 `runImportRequest(body)`）；`tools/dev/workbuddy-import.mjs`（调用 `importSessions`）；`dsh-plugin/lib/workbuddy-import.mjs` 的 `importSessions` / `importSessionsWithWriter`。
- **证据**：无 writer 时不挂工作区、不预热投影缓存、不做 DSH 回读校验；与插件内原生路径返回结构与行为不一致（`native` 字段、进度、错误语义不同）。
- **影响**：控制台/CLI 导入后会话进「未分组/未命名/需重启」，且 IMP-01 的违规日志会被静默写成坏文件。
- **建议**：抽取共享的「校验 + 修复 + 结果提示」层；控制台/CLI 至少执行与原生路径相同的结构校验与修复，并在结果中明确提示「未挂载工作区、需重启」；能拿到 DSH 服务时优先走原生 API。文档标清两套入口差异。
- **验收**：控制台导入非法夹具被拒绝或修复；返回结果包含未挂载/需重启的明确字段。

### IMP-07 `DSH_HOME` 不一致

- **位置**：`workbuddy-import.mjs:42-43`（`DSH_SESSIONS`、`DSH_BACKUP_DIR` 固定 `homedir()/.dsh`）；`native-import.mjs:32-33`（`dshHome()` 尊重 `DSH_HOME`）；持久层写入的是 `DSH_HOME/sessions`。
- **影响**：设置自定义 `DSH_HOME` 后，`exists` 判定失效（重报 `already exists`）、`force` 清理错目录、备份落到错误位置、面板扫描为空。
- **建议**：会话根与备份根统一由 `DSH_HOME` 惰性解析（或从 persistence 实例取 root），插件/控制台/CLI 共用同一函数；`DSH_SESSIONS` 常量改为函数或注入参数。
- **验收**：临时 `DSH_HOME` 下单测覆盖盘点、`exists`、备份、`force`。

### IMP-08 无并发控制、取消与进度

- **位置**：`routes.mjs:1180-1194`；`client.js:3818-3819`（`IMPORT_SCAN_TIMEOUT_MS = 180_000`、`IMPORT_RUN_TIMEOUT_MS = 15 * 60_000`）；导入面板。
- **证据**：路由直接 `await importRequest(body)`，无全局 busy 槽位、无按会话锁；`req.on('close')` 未接入 `AbortController`（`importSessionsWithWriter` 支持 `signal` 但路由不传）；前端等待期间只有「导入中…」，批量 `force` 无二次确认（一键「全部导入」可能重写约 1 GB 日志）；`readJsonBody` 固定 64KB 且超限无友好错误。
- **影响**：两个窗口、超时重试或控制台与插件同时导入会交错；`force` 的清理可能删掉另一方刚写入的目录；用户无法中止错误的全量 `force`。
- **建议**：
  1. 服务端加全局单导入槽位（占用时返回 `busy`）与每会话互斥；`req.on('close')` → `AbortController` 传给 writer。
  2. 改为「提交任务 → 轮询或 NDJSON 推送进度（当前会话 / done / total）」；支持取消。
  3. `force` 批量操作必须确认，并展示覆盖条数与预计字节；超时/上限可配置。
- **验收**：并发请求第二个返回 `busy`；断开连接后写入停止并清理半成品；面板显示进度并可取消。

### IMP-09 无资源上限与同步阻塞（已修复 2026-12-18）

- **位置**：`workbuddy-import.mjs` 的 `listWorkBuddySessions` / `parseByKind`（`readFileSync` 整文件读入）与事件构建。
- **证据**：本机约 480 条源会话、合计约 1 GB；单会话最大约 8763 条事件；冷盘点实测约 10 秒、缓存命中约 52 ms；没有最大会话数、单会话大小、单块文本长度上限；超大工具输出会原样进入导入日志。
- **影响**：首次盘点阻塞 DSH 宿主事件循环约 10 秒；批量导入大文本块导致日志膨胀，续聊时把超大上下文发给模型。
- **建议**：盘点/解析改异步分片（必要时 worker），首次可流式返回；批量导入在会话之间 `yield`；为单文本块（如 262144 字符，参考社区实现）、单会话事件数、总会话数/总字节设置上限并截断（保留头尾 + 截断标记）；上限可配置并写入结果。
- **验收**：冷盘点期间宿主仍能响应；超限夹具按上限截断且结果可观测。
- **修复（2026-12-18，T-09）**：文本/参数/结果按 `MAX_TEXT_CHARS=262144` 截断计数、单次导入上限 1000 条（`truncatedSessions`）已有；本次完成全量扫描异步化：新增 off-thread 扫描 worker（`parse-worker.mjs` + `worker-client.mjs`，单例/取消/降级）与 `listWorkBuddySessionsAsync`（缓存仍归主进程，结果与同步 deepEqual，进度/取消/失败回退）；导入链路新增 `selectImportListAsync`/异步材料读取/`importSessionsAsync`（经 writer 循环复用），每会话间 `yield`；路由 GET、控制台、工具与 CLI 全部切换异步 API。实测本机 480 会话：同步阻塞最大间隔 8503ms → 异步 95ms（Electron 打包 Node 24.22 下 109ms），结果 480 条 deepEqual；`test:plugin` 433 项 / 424 通过 / 0 失败 / 9 跳过，`release:check` 全绿。

### IMP-10 解析保真缺失

- **位置**：`dsh-plugin/lib/client-parsers.mjs`（Qoder `parseQoderSession`、Codex `parseCodexSession`）；`workbuddy-import.mjs:572`（`isError: false` 硬编码）。
- **证据**：
  - Qoder：`contentToText` 不识别 `thinking` 块（reasoning 丢失）；解析按文件顺序线性追加所有 `user`/`assistant`，完全忽略 `active-leaf`/父子分支，rewind 后废弃分支会被拼进同一会话，造成重复/错序。
  - Codex：只处理 `function_call` / `local_shell_call` / `function_call_output`；忽略 `custom_tool_call` / `custom_tool_call_output`（新版 freeform 工具调用整段丢失）与 `compacted`。
  - 三端均丢弃 `tool_result` 的 `is_error`，导入后统一写 `isError: false`。
- **影响**：思考过程丢失、分支会话内容重复错序、freeform 工具调用缺失、错误工具结果被当成功展示。
- **建议**：Qoder 按 active leaf 剪枝并映射 `thinking` → reasoning；Codex 补 `custom_tool_call(_output)` 与 `compacted`；在消息模型保留 `isError` 并写入 `tool/result.message.isError`。可参考官方与社区实现的现成映射。
- **验收**：为三端各加夹具（含分支 Qoder、含 freeform 的 Codex、含 `is_error` 的结果），断言导入后事件序列。

### IMP-11 Node 版本声明与实际运行要求不符

- **位置**：`package.json`、`dsh-plugin/package.json`（`"engines": {"node": ">=18"}`，README 也写 Node 18+）；`workbuddy-import.mjs:37` 静态 `import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'`；`dashboard/server.mjs:80` 静态导入该模块。
- **证据**：`zlib.zstdCompressSync` / `zstdDecompressSync` 自 Node 22.15 起提供（本机验证于 24.x）；Node 18/20 静态 import 会在模块加载期报 `does not provide an export named 'zstdCompressSync'`（静态推断，未在 Node 18 实跑）。
- **影响**：DSH 桌面自带 Node 24 不受影响；但按 README 用 Node 18/20 启动控制台/CLI 会直接崩溃。
- **建议**：将 `engines` 与 README 改为 `>=22.15`（或延迟加载 zstd，仅在导入功能实际使用时给出可读的降级错误）。
- **验收**：CI 声明版本与文档一致；低版本给出明确错误而非模块加载崩溃。

---

## 低严重度 / 可维护性

### IMP-12 API 同步/Promise 混用

- **位置**：`workbuddy-import.mjs` 的 `runImportRequest`（有 writer 时返回 Promise，否则同步返回对象）及 `routes.mjs` 的调用方。
- **影响**：调用方容易漏 `await`，导致把 Promise 当结果序列化或错误分支失效。
- **建议**：统一为 `async`，调用方全部 `await`；测试覆盖两种分支。

### IMP-13 两条写入路径重复并漂移

- **位置**：`importSessions` 与 `importSessionsWithWriter`（`workbuddy-import.mjs`）。
- **证据**：校验、遗留目录清理（手写路径只处理目标/单一目录）、备份计数时机与失败语义已经不一致。
- **建议**：抽出「准备目标 + 清理/备份 + 校验 + 结果汇总」共享层，只保留 `write` 策略钩子（原生 writer / 手写 writer），避免后续修复只改一边。

### IMP-14 单文件过大、职责混杂（已修复 2026-12-18）

- **位置**：`workbuddy-import.mjs` 1450 行。
- **证据**：同时包含源会话扫描、WorkBuddy 解析、v4 事件映射、zstd 分帧编解码、备份、目录合并、HTTP 请求映射与幂等决策。
- **建议**：按职责拆分（如 `scan.mjs` / `events.mjs` / `zstd.mjs` / `merge.mjs` / `request.mjs`），公共出口保持兼容；注意 `package.json files` 与 vendor 同步规则。
- **修复（2026-12-18，T-14）**：`workbuddy-import.mjs`（2316 行）改为 106 行兼容门面（45 个公共导出逐项不变），实现拆入 `dsh-plugin/lib/import/` 下 12 个职责模块（最大 453 行）：`paths`/`limits`/`zstd`/`sources`/`readers`/`events`/`workspace`/`backup`/`scan`/`merge`/`import-run`/`request`；依赖单向无环、子模块不得反向 import 门面。`vendor.mjs` 增加 `dsh-plugin/lib/import` 条目并同步快照；新增 `dsh-plugin/tests/import-modules.test.mjs` 守卫导出契约/分层/体量。验证：60 个函数逐字比对零改动、真实 DSH 环境流程测试 12/12、真机探针与真实数据 dry-run 结果一致、`release:check` 全绿。详见 `docs/import-split-plan-2026-12-18.md`。

### IMP-15 `readZstdFrames` 按 magic 扫描分帧

- **位置**：`workbuddy-import.mjs:690-709`。
- **证据**：通过查找 `28 B5 2F FD` 切帧并逐帧 `zstdDecompressSync`；压缩载荷中偶然出现该四字节会误切帧，可能静默跳过或抛错。
- **影响**：当前仅用于测试/诊断；若用于生产读回会引入小概率误判。
- **建议**：改用按 zstd 帧头/块结构解析长度（或直接依赖持久层读回），避免 magic 扫描。

### IMP-16 扫描缓存无界

- **位置**：`workbuddy-import.mjs:775-800`（`IMPORT_SCAN_CACHE`）。
- **证据**：只增不减，源文件删除/改名后旧条目永不清理。
- **建议**：加容量上限/LRU，定期按 `mtime` 或目录遍历清理失效键；面板刷新时可触发裁剪。

### IMP-17 标题回退与时区细节

- **位置**：`workbuddy-import.mjs:500`（`clientTimeZone: 'Asia/Shanghai'`）与 `toDshEvents` 标题回退段。
- **证据**：无标题时取第一条 `kind === 'user'` 的消息；Qoder 的 user 行可能混入注入文本（如 `A goal has been set…`），可能被当成标题；时区硬编码为中国时区。
- **建议**：标题回退过滤明显的注入/系统文本并优先取用户真实输入；时区从本机设置或配置读取。

### IMP-18 备份仅一份且无恢复入口

- **位置**：`backupSessionFile`（`workbuddy-import.mjs:668` 起）。
- **证据**：每会话滚动覆盖同一份 `.bak`；面板/路由没有「从备份恢复」能力。
- **建议**：保留带时间戳的多版本（或可配置保留数），提供恢复 API/UI 或在结果中给出可点击的备份路径。

### IMP-19 文档与 CLI 参数漂移、审计文档未入库

- **位置**：`docs/import-workbuddy.md:53` 写 `npm run import:workbuddy -- --cwd "E:/workbuddy-to-dsh"`；`tools/dev/workbuddy-import.mjs:51` 实际解析 `--project`，`--cwd` 被静默忽略（会导入全部会话）。`docs/import-dsh-0.3.0-audit.md` 尚未纳入 git。
- **建议**：统一参数名（或同时支持并提示废弃）；补 `--help` 列出参数；把审计报告与本清单纳入版本库并互链。

### IMP-20 测试缺口

- **现状**：`test:plugin` 覆盖了原生写入顺序、回读、预热、工作区挂载/回退、遗留目录 `force`、多轮 step、扫描缓存、合并 dry-run 等。
- **未覆盖**：
  - 路由 `guard` / `Content-Type` / 无头 403；
  - `force` 失败回滚、活跃会话拒绝、多目录全量备份；
  - 未配对工具调用的修复与手写路径校验；
  - merge 后的 DSH 身份校验（真实持久层 `list()`）；
  - `DSH_HOME` 覆盖；
  - 并发 `busy` / 取消 / 进度；
  - Node < 22.15 的降级行为。
- **建议**：按 IMP 编号逐项补回归用例；涉及真机行为的用「真机探针 + 单测夹具」双层覆盖。

---

## 建议修复顺序

1. **IMP-01**（配对修复 + 双路径写入前校验）——直接恢复 11% 本机会话的可导入性，并堵住手写路径坏日志。
2. **IMP-02**（去掉危险权限三事件）——改动小、消除安全默认值风险。
3. **IMP-03**（`force` 先迁移后删除、失败回滚、live 检查、全量备份）。
4. **IMP-04**（修复或下线「整理重复目录」）。
5. **IMP-05 + IMP-08**（路由守卫、单飞锁、abort、进度与 force 确认）。
6. **IMP-06 + IMP-07 + IMP-11 + IMP-19**（入口一致、`DSH_HOME` 统一、版本声明、文档）。
7. **IMP-09 + IMP-10 + IMP-12~18 + IMP-20**（资源上限、解析保真、结构与测试补齐）。

---

## 附录 A：审查探针与复跑命令

探针位于 `.tmp-import-audit/`（未纳入仓库），需打包版 DSH 环境：

```bash
export ELECTRON_RUN_AS_NODE=1
export DSH_INSTALL_DIR='E:\harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh'
"E:/harness/DeepSeek Harness.exe" .tmp-import-audit/review-orphan-tools-probe.mjs
"E:/harness/DeepSeek Harness.exe" .tmp-import-audit/review-merge-probe.mjs
```

- `review-orphan-tools-probe.mjs`：在临时会话根构造「调用无结果」「结果无调用」两个 WorkBuddy 夹具，调用 `runNativeImportRequest`，观察回读校验错误（IMP-01）。
- `review-merge-probe.mjs`：在临时会话根构造规范 Unicode 目录键 `--E-~6D4B~8BD5--` 与字面目录 `--E-测试--` 各一份同 id 会话，执行 `mergeDuplicateSessionDirs({dryRun:false})`，再用独立 Context 的 `JsonlSessionPersistence.list()` 读回（IMP-04）。
- 真实数据统计（IMP-01 的 54/480）用只读脚本扫描 4 个客户端的源文件并统计未配对/重复 `callId`，未触碰用户会话目录。

## 附录 B：审查边界

- IMP-02 的权限影响基于 DSH 包内 `dsh-permission-presets` 的实现审读，未做真实续聊调用；IMP-03 的活跃会话冲突、IMP-11 的 Node 18 崩溃为代码/静态推断，未在本机实跑对应版本。
- 已确认正常、不在本清单重复的项目：原生写入顺序与回读校验、工作区挂载及 `workspace.json` 回退、多轮 `step` 每 turn 从 1 编号、遗留目录存在性识别与 `force` 备份重建、侧边栏刷新重试、列表 `mtime+size` 缓存命中。

## 第二批修复记录（2026-12-18，IMP-06 ~ IMP-20）

| 编号 | 处理结果 | 说明 |
|---|---|---|
| IMP-06 | 已修复 | 手写路径写入成功后通过 `storages/workspace.json` 回退挂工作区（item 带 `native:false`/`attached`/`workspacePath?`/`attachReason?`）；与原生路径共享 `prepareImportMaterial`（修复/自检/截断统计）；文档/面板明确需重启。 |
| IMP-07 | 已修复 | 新增 `resolveDshHome()/dshSessionsDir()/dshBackupDir()` 惰性读取 `DSH_HOME`，盘点/备份/merge/`backupSessionIndex`/native 默认值统一；新增临时 `DSH_HOME` 单测。 |
| IMP-08 | 已修复 | 路由新增单飞槽位（并发 409 busy）、`GET /workbuddy/import?progress=1` 进度快照、`res` 非正常关闭 `AbortController.abort()`；前端 800ms 轮询显示 `done/total · 当前会话` 并加 `force` 覆盖确认；`index.js` 透传 `onProgress/signal`。 |
| IMP-09 | 已修复 | 截断/会话上限已有；新增 off-thread 扫描 worker 与 `listWorkBuddySessionsAsync`（进度/取消/降级，缓存仍归主进程）、`importSessionsAsync` 与异步导入链路（会话间 yield）；路由/控制台/工具/CLI 全部切换；真实数据最大主线程间隔 8503ms→95ms，同步/异步结果 deepEqual；详见 `docs/import-async-plan-2026-12-18.md`。 |
| IMP-10 | 已修复 | Qoder 按最后一个 `active-leaf` 沿 `parentUuid` 剪枝活动分支、`thinking`→`reasoning`、`is_error`→`isError`；Codex 支持 `custom_tool_call(_output)`、`reasoning` 摘要、`compacted.message` 摘要、`is_error`；WorkBuddy `function_call_result` 保留 isError。 |
| IMP-11 | 已修复 | 改为惰性 `require('node:zlib')`，Node 18/20 仅导入读写时报可读错误（注明需 Node ≥22.15），不再顶层静态导入导致启动崩溃；README/插件 README 注明。 |
| IMP-12 | 已修复 | `runImportRequest` 改为始终 `async`；控制台 `/api/import` 与测试调用方全部 `await`。 |
| IMP-13 | 已修复 | 抽取 `prepareImportMaterial` / `selectLimitedImportList` / `backupAllSameIdDirs` / `failedItem` 等共享函数，两入口仅落盘/结果字段不同。 |
| IMP-14 | 已修复 | 单文件拆分（T-14）：`workbuddy-import.mjs` 改为 106 行兼容门面（45 个导出不变），实现拆入 `dsh-plugin/lib/import/` 12 个职责模块（最大 453 行）；`vendor.mjs` 增补 `dsh-plugin/lib/import` 并同步；新增 `import-modules.test.mjs` 守卫导出契约/无环分层/体量；60 个函数逐字保真，`release:check` 全绿。详见 `docs/import-split-plan-2026-12-18.md`。 |
| IMP-15 | 已修复 | 新增 `splitZstdFrames()` 按 zstd 帧头/块长度解析并跳过 skippable frame；`readZstdFrames` 不再 magic 扫描（新增测试）。 |
| IMP-16 | 已修复 | 扫描缓存上限 4000 条 + 命中刷新 LRU + 淘汰最旧；新增 `pruneImportScanCache()` 清理已删除源文件、`importScanCacheSize()` 测试观测。 |
| IMP-17 | 已修复 | 标题回退跳过 `A goal has been set…`/`<system-reminder>`/`[Request interrupted…]`/`[图片]` 等并引用实际选中消息 seq；`clientTimeZone` 取本机时区（兜底 `Asia/Shanghai`）。 |
| IMP-18 | 已修复 | `backupSessionFile` 将被覆盖的旧 `.bak` 轮转为 `.bak.<时间戳>`（保留最近 5 份）；新增 `listSessionBackups/restoreLatestBackup/restoreBackupFile` 与 `action:'restore-backup'`（按 `key` 或 `backupPath`，拒绝越界）；CLI `--restore-backup`；面板失败明细新增「恢复备份」。 |
| IMP-19 | 已修复 | CLI `--cwd` 与 `--project` 同义、新增 `--help` 与 `--restore-backup`；文档示例同步；审计/清单文档已落盘并随 2026-12-18 提交入库。 |
| IMP-20 | 已补齐 | 新增/更新单测覆盖 DSH_HOME、并发/进度/取消、截断/会话上限、解析夹具、惰性 zstd、异步 API、zstd 分帧、缓存清理、标题/时区、备份恢复、手写挂载、CLI 参数等。 |
