# DSH 对话导入失败：0.3.0-rc.2 实证报告

日期：2026-12-17。目标安装：`E:\harness\resources\app.asar\dsh\node_modules\@deepseek-ai\`。实测安装包版本是 **`@deepseek-ai/dsh` / `dsh-session` / `dsh-session-persistence-jsonl` 的 `0.3.0-rc.2`**，界面称 DSH 0.3.0。以下「必须」「会抛」均指本机这一构建的实际行为，不推及未来版本。

## 结论

**「导入器写出的 v4 日志不合规，故不可见」方向正确；「五处都导致 Sidebar 直接跳过」「目录扫描被空 cwd 提前筛掉」不准确。**

本机实际链路是：原生日志后端读取第一帧，格式目录将其判为 `malformed` → `list()` 静默忽略。直接调用 `JsonlSessionPersistence` 的原生日志 `list()` 得到 0 条，`open()` 报 `SessionPersistenceNotFoundError`。但 `list()` **只读第一帧**，不验正文。另外，真实旧日志是 **2026-12-06 04:34:43 UTC** 落盘的；当前工作区 1.25.0 包内的导入器（不含本次改动的路径）与 12-06 旧日志的第一帧完全同形。今天在编辑中的导入器已经改了一部分，不能把它与旧日志混为一谈。

| 用户判断 | 实证结论 | 准确层级 |
|---|---|---|
| 1. `cwd: ""` 最致命，列表静默略过 | **成立，主因** | 目录 `readHeader` 返回 `malformed`，`readListedHeader` 将其当 `undefined`。不是 `value.cwd === ''` 的一个过滤 `if`；`isHeaderLine` 先拒绝，v4 codec 解包时还给出 `format v2 header cwd must be absolute` |
| 2. header 裸 id 与目录 `session-<id>` 不符，`assertStoredIdentity` 拒绝 | **字段不一致成立；「必静默不见」不成立** | `assertStoredIdentity` 存在，实际抛 `corrupt session log ... header id "abc" and cwd identify ...`，原生 `list()` 直接报错；`stat()` 可按精确 id 搜索另一条路径并报 identity mismatch。不是统一静默丢弃，也不强制所有原生 id 都有 `session-` |
| 3. `mangleCwd` 不等于 `projectKey`，中文/特殊字符及无 cwd 必撞 identity | **成立，有条件的第二主因** | 有绝对 cwd 但目录键不匹配：原生 `list()` 抛 identity 错。无 cwd 只要**省略 cwd 并写 `_no-cwd/`**即可。Windows 小写盘符/正斜杠在 DSH 路径函数下不会自动大小写归一，不能将此写入原生 `projectKey` 的规则 |
| 4. 缺少 `stream`，且 assistant/tool 少 id/isError | **混写了会抛与可选字段** | 当前后端缺 `assistant.message.id/role/source`、tool 嵌套 `message.id` 会拒；只缺 `stream` 时原生 `openRead` 最终在 `validateSessionLog` 抛 `invalid settlement fields`。`stream: []` 在本次原生读回通过。`tool/result.message.isError` **可省略**，只在出现时须 boolean。漏掉的与生命周期有关的问题不止这些，见下 |
| 5. `turn/end` 缺 `reason`、`model/selection` 形态不对，必被 v4 拒绝 | **部分不成立，需降级为契约/投影问题** | 0.3.0-rc.2 的 `validateSessionLog` 和 `SessionDataService.openRead` 没有把缺 `reason` 或 `{model}` selection 当致命错误；旧 selection 在 `modelSelection.wire.viewSchema` 会报缺 `next.provider`。`reason` 是类型声明必填，本构建运行时未查。补全其它字段后，删除 `reason` 或 `model/selection` 都能原生读取 |
| 同步压缩、未扫描、277 缓存中无它 | **缓存计数正确；归因要分层** | 旧文件实际 14 个 zstd 帧，首帧可独立解码且就是旧 header；不是「全压成一帧读不到」。277 个 JSON 缓存都正常解析、都有 `record.identity`；确实没有该 id 的精确缓存文件。缓存未命中本身不能单独证明文件不可打开；正文有另外的真实错误 |

## 1. 原生 list() 实际如何决定「看得见」

`JsonlSessionPersistence` 的 `list()`（打包 `dsh-session-persistence-jsonl/lib/index.js:2715`）调用 `listArtifacts`（`:3202`），后者对发现的日志调用 `readListedHeader`（`:3262`）→ `readGenerationHeader`（`:3271`）。该路径从首帧读取第一行（`readZstdLine`），解析后 `sessionFormatCatalog.readHeader(value)`（`:3289`）。若 `malformed`，`:3301` 直接 `return undefined`；若格式可用，接着用 `currentHeader` 转成当前逻辑 header，再 `assertStoredIdentity(path, sourceVersion, header, expectedId, signal)`（`:3303`）。

- **cwd 空字符串**：新旧 v4 经格式目录的解码在 header 的形状校验阶段就返回 `malformed`。直接用 `validateSessionLog(header, events)` 传对象，才进入 `dsh-session/src/validation.ts:15–39` 的 `validateSessionHeader`，命中 `:36–38` 的 `session header cwd must be an absolute path, got ""`。
- **`assertStoredIdentity`**（打包 jsonl `:3587–3596`）不比「目录名字是否带 `session-`」，它比**从实际路径和 `(header.cwd, header.id)` 推导出的规范生成路径是否同一个文件**。`sessionDir(root,cwd,id)=projectDir(root,cwd)/encodeSegment(id)`，`id` 一般带 `session-`，但裸 UUID 同样合法。身份错直接 `throw Error`，不是返回 `undefined`。
- **`readHeader` 的严格性与持久层不同**：`assertReleasedV4Header`（`dsh-session-format-v3-to-v4/src/validation.ts:19–42`）不接收物理行的 `type:"session"` 字段；不能用它直接检验磁盘第一行原对象。应通过 `catalog.readHeader()` 或原生 `list()`。`restoreReleasedV4Artifact` 同样吃逻辑头，不是替代原生打开的入口。
- **只开 `open(id,'read')` 还不是完整 `Session` 恢复**：后端 `handle.read()` 先验证物理行与存储消息（`decodeStoredLog`、`validateStoredEvents`）；消费者 `PersistedSessionDataService.openRead`（打包 `dsh-session-data-persisted/lib/index.js:158–181`）再执行 `checkSessionLog` + `validateSessionLog`（`:175`），把正文、结算形状、surface 等拒绝包装成 `HarnessError [SESSION_DATA_CORRUPT]`。原生 `dsh-session-query` 的读取路径也会调用 `validateSessionLog`（打包 `:1137`）。后端 `verifyCurrentGeneration` 更额外重放嵌入流以核对 `content`/`usage`（jsonl `:1844–1845`、`:1853`），不是普通列表或读回的入口。

## 2. 本机真实样本：原始字节与隔离读回

目标文件相对 `~/.dsh/sessions/`：`--C-Users-Ian-WorkBuddy--\session-5e0098a9782649c1957740d58f1b0613\session.v4.jsonl.zstd`。

- 大小 **2519 字节**，SHA-256 `95c609562ef0805165bcc91f0b1a94315543f68a91cc1a752e944f5512e457ba`，mtime **2026-12-06T04:34:43.7770837Z**；逐帧解出 14 个 JSON 记录，帧起始字节偏移 `0,146,246,345,432,530,608,691,941,1281,1686,2203,2285,2362`，无 BOM；zstd 魔数 `28 B5 2F FD` 在开头，首帧可以独立解码为一条完整头行。不是「v4 实际读到了 zstd 以外的内容」也不是无帧。
- 实际首帧：`{"type":"session","version":4,"id":"5e0098a9782649c1957740d58f1b0613","createdAt":1775903624324,"cwd":"","isSeeded":false,"delegationDepth":0,"agentPreset":"standard"}`。裸原 UUID、空 cwd，**这两个问题在旧样本同一帧上叠加**。
- `seq 7 assistant/message.data` 仅 `{turn:1, step:1, message:{role:"assistant", content:[普通 text 块，提及正在创建 todo 列表]}}`，无消息 id/source/stream，也无工具调用正文块。`seq 8 tool/call` 是 `todo_write:0`；`seq 9 tool/result.data.message` 没有 id/isError，首层也无 `surfaceOp`；`seq 11 turn/end.data` 仅 `{turn:1}`；`seq 3 model/selection.data` 仅 `{model:"workbuddy-imported"}`。`seq 13 session/title` 正常存在。**并非无对话可导，而是 header 与完整事件的同步 schema 违约。**
- 旧导入器的 `1.25.0` tgz 内代码与工作区修改前未动的 `dsh-plugin/vendor/dsh-plugin/lib/workbuddy-import.mjs` 同形，**SHA-256 均为 `BD18D3D98A3AA46CD1339240F35E58B36E6B4A71E95065C2754F7F9BFFDCCA87`**：`lib/workbuddy-import.mjs:328` 写 `cwd:''`，`:336` 写裸 model，`:353` 写无 reason 的 turn/end。今天第一次读取到的 `dsh-plugin/lib/workbuddy-import.mjs` 已是**另一份未提交的修补草稿**：它已有 `stream:[]`、assistant id/source、reason、规范编码，但同时把 `canonicalSessionId` 强制成目录和 header 都加 `session-`，还伪造 `model/selection: {provider:"workbuddy",model:"workbuddy-imported"}`。后续工作是在这份草稿上收口，而不是声称工作区原来的已发布代码 100% 无改动。
- 将原始字节复制到 **仅用于本探针的临时 sessions 根**，用打包版真实 `JsonlSessionPersistence` 的 `list()`：返回 `[]`；`stat(裸id)` 返回 `undefined`；`open(裸id,'read')` 抛 `SessionPersistenceNotFoundError`。这证明当前打包后端的表现，不证明正在运行的 Desktop UI 已实时重新扫描。
- 故意只保留旧正文，另造一个「合法 header（绝对 cwd、带前缀 id）、合法目录但事件仍有缺陷」的隔离样本：原生 `list()` **能列出它**，`openRead` 真实抛 `stored log is corrupt: SessionFormatError: format v4 tool/result at seq 9 requires a first-class message with a string id`。直接把原始对象送 `validateSessionLog` 则在更早阶段抛 `seed assistant/message at index 7 lacks an identified message`。因此「能列出」不等于「能打开」，也不适合只报一个最早的 schema 错误。后续 `native-openread.mjs` 用完整原生 `PersistedSessionDataService.openRead` 也确认：后端读时先拒 tool 消息 id，再进入结算/surface 层拒缺流或 surface；这不表示 `validateSessionLog` 不验 assistant 缺流（单独检查仍拒 `invalid settlement fields`）。
- 用 WorkBuddy 源文件经修复版导入器输出到另一个临时 sessions 根：原生日志后端的 `list()` 发现 **`session-5e0098a9782649c1957740d58f1b0613`、cwd `C:\Users\Ian\WorkBuddy`、`formatStatus:"current"`**；`open(...).read()` 返回 12 个冻结事件（文件 13 行 = 1 header + 12 events）；`validateSessionLog` 返回 OK。历史正文、reasoning、tool-call、call/result 配对保留，无 `model/selection`。独立使用原生 `PersistedSessionDataService.openRead` 对受控长样本恢复，得到 `persistedEventCount=13`，同样通过。**只验证了存储/读取层，不声称实测 UI 点开或继续调用了真实模型。**

原机目标文件未被覆盖、移动或替换；探测全部写临时根。原始 SHA-256 和 mtime 完成后相同。没有杀掉或重启正在运行的 Desktop。

## 3. 身份和目录键：不要泛化前缀与大小写

原生 `projectKey(cwd)`（`dsh-session-persistence-jsonl/src/format.ts:228–247`）是可直接理解的算法：逐 UTF-16 码元，把 `/`、`\`、`:` 连续段压成一个 `-`；其余 `[A-Za-z0-9._-]` 保留（**波浪号 `~` 不安全，要转 `~007E`**）；其它 Unicode 码元转四位大写 hex 前缀 `~XXXX`。开头 `-` 被去掉，最多 251 码元后包 `--`。这会把**原有连续 `-` 保留**，与旧工具的 `.replace(/-+/g,'-')` 有差别。路径含义已丢失，不能反解恢复 cwd。`projectDir(root,cwd)` 只对 `undefined` 选择 `_no-cwd`（`format.ts:257–260`），所以空字符串既不能作为合法的 `.cwd`，导入器也必须把无 cwd 表达成「省略字段」+ `_no-cwd`，而不是写成 `null`、`undefined`（JSON 中无该键）之外的字符串猜测。

原生样本与本机真实目录键：`--D-~957F~5F81~8DEF~7EBF~56FE--`（长征路线图）；`--D-AI~0020City--`；`--E-u~6821~56EDai--`；`--E-~5B66~4E60~901A--`（学习通）。原生 `projectKey("D:\\AI (x)")` 为 `--D-AI~0020~0028x~0029--`；原生 `projectKey("D:\\目录\\~tilde")` 为 `--D-~76EE~5F55-~007Etilde--`；`projectKey("E:\\")` 为 `--E---`，本机没有额外 `--` 合并成空格或其他装饰。本机还有字面量 `--E-饥饿鲨--` 旧遗留目录，不能拿一个历史遗留目录反证当前 `projectKey` 保留非 ASCII。

`encodeSegment`（`format.ts:202–216`）允许 `[A-Za-z0-9._-]` 码元，转义 `~` 及其它码元；单独的 `.`、`..` 必须整体转 `~002E` / `~002E~002E`；空串不能编码（抛 `cannot encode an empty path segment`）。原生 ID `session-` 不是编码时自动加上的必填前缀：隔离复制本机真实的裸 UUID 原生日志 `--D-java--\fca44f77-3267-4856-b70b-87d3008cd978\session.v4.jsonl.zstd`（61846 字节、header id 同目录裸 UUID），原生 `list()` 和完整 `read()`（53 事件）均通过；某真实 v0 文件内有裸 UUID 也要按版本解码，不能从名字反推当前身份。**修复版保留导入器『新增带 session-』的命名约定，但严格让 `header.id` 与 `encodeSegment(header.id)` 一致；不再把前缀称为原生的硬规则。**

受控原生后端矩阵（隔离临时根、真实类；非只做对象字段比较）：

| 实际路径相对临时根 | header.cwd / header.id | 实际 `list()` | `openRead` 或关键解释 |
|---|---|---|---|
| `--E-Demo--/session-a/session.v4.jsonl.zstd` | `E:\Demo` / `session-a` | 列出 1 条 | 正常；对照 |
| `--E-Demo--/session-a/...` | `""` / `session-a` | `[]` | `stat` 不存在；直接 `validateSessionLog` 才给 cwd 错 |
| `--unknown--/session-a/...` | `E:\Demo` / `session-a` | 抛 identity 错 | 可据此反算期望的 `--E-Demo--/session-a/...` |
| `--E-Demo--/session-abc/...` | `E:\Demo` / `abc` | 抛 identity 错 | 期望 `abc`；`stat('session-abc')` 还报 requested id mismatch |
| `--E-Demo--/abc/...` | `E:\Demo` / `session-abc` | 抛 identity 错 | `stat` 可能找不到，故不能仅靠 stat |
| `--E-路径~0020图--/session-中文/...` | `E:\路径 图` / `session-中文` | 抛 identity 错 | 错在键和 id 段，期望原生编码 |
| `--D-~8DEF~5F84~0020~56FE--/session-~4E2D~6587/...` | `D:\路径 图` / `session-中文` | 正常列出 1 条 | 符合原生 codec |
| `_no-cwd/session-a/...` | **省略** / `session-a` | 正常列出 1 条，cwd 省略 | 完整读取通过 |
| `--unknown--/session-a/...` | **省略** / `session-a` | 抛 identity 错 | 期望 `_no-cwd/session-a/...` |

## 4. 事件、结算流、工具生命周期：逐项真实报错

被检验的样本是**已完成 header/路径修正**的受控日志；每次只破坏一个字段。下表「native openRead」是 `PersistedSessionDataService.openRead`，它先调用日志后端的 `open`/`read`，再调用完整 `validateSessionLog`；短报错去掉临时根路径。

| 单字段处理 | 原生 `SessionDataService.openRead` 结果 / 来源 |
|---|---|
| 修复版本全部合规 | **通过**，13 条持久事件；合规带 `provider+model` 的 selection 也能通过，14 条 |
| assistant `stream` 缺失或 `null` | `HarnessError [SESSION_DATA_CORRUPT]: seed assistant/message at index 6 has invalid settlement fields`（`:175` 的 `validateSessionLog`；`assertAssistantSettlementShape` 要求 `Array.isArray(stream)`） |
| assistant `message.id` 缺失 | 后端先拒 `stored session ... failed validation: Error: session event at seq 6 lacks an identified message` |
| assistant `message.source` 缺失 | 后端行准入拒 `SessionFormatError: format v4 message requires a producer-owned source kind` |
| assistant `source.provider` 缺失 | `validateStoredEvents` 拒 `message must have model source`（来源 `kind:"model"` 还需非空 `provider/model`） |
| tool/result `message.id` 缺失 | 后端行准入拒 `format v4 tool/result at seq 8 requires a first-class message with a string id`；这比只读校验更早 |
| tool/result **整个 `isError` 键删除** | **仍通过**；`isError` 非必填，非布尔值如 `"false"` 才会被拒 |
| tool/result 首层缺 `surfaceOp` | `SessionFormatError: tool/result surfaceOp requires an object` |
| turn/end `reason` 缺失，或塞 `{complete:true}` | **仍通过**，与强类型声明不一致，不能声称已在 0.3.0-rc.2 验证它「必抛」 |
| `model/selection: {provider:"workbuddy",model:"workbuddy-imported"}` | 原生 `openRead` 通过；只是结构上合规，**不代表确认注册了模型路由** |
| `model/selection: {model:"workbuddy-imported"}`（旧形状） | 原生 `openRead` 仍通过，但 `modelSelectionProjectionDefinition.wire.viewSchema` 校验抛 `ZodError: path ["next","provider"] expected string, received undefined` |
| 完全不写 `model/selection` | 原生读回及原生 `modelSelection` 投影均通过；投影 `next:null`，交给 DSH 实际会话选项解析，而非伪造路由 |

补充的旧正文错误：把工具调用从 assistant `content` 省掉时，原生完整读拒 `tool/call c1 has no advertised tool lifecycle`。`assistant/message` 与 `tool/call`、`tool/result` 必须在一个 step 里由同一 `callId` 配对；assistant 正文也必须有对应 `tool-call` 块（`{type:"tool-call",id,name,arguments}`，`arguments` 是字符串）。同一 tool-call id 不能重复声明，`isError:true` 才可以有额外 `error` 对象。对原始坏日志先只修 `stream` 仍会被真实 `tool/call todo_write:0 has no advertised tool lifecycle` 拒；`tool/result` 没 `surfaceOp` 是另一层真实错误。类型 `ToolResultMessage.isError?:boolean` 见 `dsh-llm/src/message.ts:198–205`；工具生命周期检查见 `dsh-session-format-v3-to-v4/src/relationships.ts:159–190`。`assistant/message` 没有必填的真实 `stream` 语义可直接凭空还原：`stream:[]` 的语义是「没有要重建的增量流」，历史正文保留在 `message.content`。`source:{kind:"model",provider:"workbuddy",model:"workbuddy-imported"}` 是历史消息归属占位，必须与真实待生效路由区分，后者不应伪造。

`turn/end` 的 `reason` 在 `dsh-session/src/types.ts:201–233,298` 被声明为必填的 `TurnEndReason`，且 `completed/aborted/blocked/error/...` 是枚举形状。`validateSessionLog` 主要走事件包络、LLM 消息/结算、surface；v4 `relationships` 对 `turn/end` 检查开着的 turn 编号及 step 已关，未检查 `reason`。`PersistedSessionDataService.openRead` 与 `modelSelectionProjectionDefinition.wire.viewSchema` 的边界不同（`dsh-session-projection/lib/index.js:397–419`；`dsh-agent/lib/index.js:130–165`）。导入器正常收尾继续输出 `{kind:"completed"}`；不写会伪造的下一次模型选择。删掉 reason 的真实 `openRead` 成功并不等于文本格式规范或其它消费者永不检查 `reason`。

## 5. 缓存 277：正确的计数，错误的推断

`~/.dsh/storages/session_projcache/sessions/` 当前有 **277 个文件、277 个均成功 JSON.parse、277 个都有 `record.identity` 与 `record.rows`**。`<sessionId>.json` 与 `session-<id>.json` 两种精确文件名都不存在。对整个 JSON 文本做子串搜索会命中 **`session-8da54440-c764-47f9-a544-828db455c976.json` 的 `record.rows.titleInput.val.first.text`**：那是**本次对话的标题文本**引用了待查 id，不是那个 5e… 会话的缓存记录。只报 `Select-String` 文件命中而没看位置，会误认作有缓存。

277 是**投影缓存文件数**，不是本机原生会话总数。独立遍历 `~/.dsh/sessions/` 得 45 个一级项目目录、281 个二级子目录；里面混有原生 `session-*`、裸 UUID、`worker-*`，也有 `session.jsonl.zstd` 旧版本。因此不要把「磁盘会话数」也说成 277。缺精确那份 projcache 是真实的；**能否列出/打开仍取决于原日志和后端，缓存 miss 只是独立现象，不能单凭它证明根因或排除其他同类坏文件。**

## 6. 修复范围与回归证据

修复落在 [导入器](../dsh-plugin/lib/workbuddy-import.mjs)，分发快照 [plugin vendor](../dsh-plugin/vendor/dsh-plugin/lib/workbuddy-import.mjs) 同步，命令行 [旧入口](../tools/dev/workbuddy-import.mjs) 改为复用同一导入器（仅保留 WorkBuddy scope 与旧的 dry-run/--write、--force、过滤、报告开关）。既有账户/配置两个未提交测试修改不是本任务所做，未动、未提交、未打 tag/push。

- 有合法绝对 cwd：写归一化真实绝对路径；无 cwd：header **无该键**。Windows 盘符统一大写与去尾斜杠是导入器的规范化，不冒充原生 `projectKey` 的内部逻辑。
- `mangleCwd`、`encodeSegment`（包含 `.`、`..`、空串拒绝）、`canonicalSessionId` 分开；仅在生成器入口使用导入前缀，不让 `toDshEvents` 偷改已给定的身份。
- assistant 消息包含明确模型来源和唯一 id、`stream:[]`。同一组的连续 tool_call 折入对应 assistant 的 content，再发射同 step 的 call/result，result 加 `surfaceOp:"append"` 与前向 `sourceEventSeqs:[callSeq]`。工具有布尔 `isError:false`，不再把旧工具偶然的 `args:"{}"` 当嵌套字符串传下去。同一工具链结束后的新 assistant 是独立消息，不丢文本、不重复沿用相同消息 id。`turn/end` 写 `{turn,reason:{kind:"completed"}}`。不写 `model/selection`。
- 按原生 `encodeSegment` 语义单独保留 `.`、`..` 和空串处理；此边界是同步源码与行为的比对，不声称已单独实跑全部畸形路径的端到端导入。本机现有路径键及编码对照已经原生实测。
- 新增回归覆盖字段、Unicode/空格/波浪号 encode、无 cwd、迟到 assistant、嵌套工具回放与原生 list/read；守护测试以隔离 sessions 根调用打包 Electron 中嵌的真实 DSH。原生校验器仅在测试里作为黑盒；生产 importer 不写死本机的 app.asar 路径、不依赖非便携运行时。

### 已实际执行的验证

- `node --test dsh-plugin/tests/workbuddy-import.test.mjs dsh-plugin/tests/workbuddy-import-flow.test.mjs dsh-plugin/tests/import-routes.test.mjs`（启用本机 `DSH_NODE_EXECUTABLE`/`DSH_INSTALL_DIR`/`DSH_HOME`）：**37/37 通过，0 失败，0 skipped**。跨运行时的原生测试对含 Unicode、空格、括号、波浪号的 cwd、真实嵌套工具和 `_no-cwd` 都实际接受；裸 UUID 原生样本只复制到临时根做只读检查。没有本机原生安装时这项交叉测试按条件 skip，纯导入器测试照跑。
- 原生 `PersistedSessionDataService.openRead` 对本次长样本（5 条源消息，含 reasoning、tool-call、tool-result、后续最终回答）及变异矩阵已实际执行。正常结果 `ACCEPTED, persisted events 13`；关键错误和正确的「可选字段」对照已列于上面。
- 从 `~/.workbuddy/projects/c-Users-Ian-WorkBuddy-.../5e0098a....jsonl` 选择该真实来源，`importSessions({keys:['workbuddy:5e0098a9782649c1957740d58f1b0613'], …临时sessionsDir})` 输出：`scanned=1, imported=1, failed=0, msgs=4, events=13`；原生 `list()` 的 id/cwd、原生 `read()` 12 事件、`validateSessionLog OK` 已见上节。原始真实坏文件仍保留 2519 字节未改，真实源这次导入的目标在系统临时目录，不是 `~/.dsh`。
- `npm run vendor:check` 通过（39 个分发快照文件同步），`npm run check:types` 退出 0；导入器/测试/旧 CLI 的定向 `npx eslint` 退出 0；`git diff --check` 退出 0。未执行整套无关 UI/账号测试，未新建安装包、未替运行中的 Desktop 安装新插件。

## 7. 重放与排障入口

原始复现可从 [隔离基线探针](../.tmp-import-audit/real-baseline.mjs)、[身份/字段矩阵](../.tmp-import-audit/matrix.mjs)、[原生服务读回矩阵](../.tmp-import-audit/native-openread.mjs)、[真实源往返](../.tmp-import-audit/real-source-roundtrip.mjs) 读起。`.tmp-*` 是本仓库忽略的研究目录，随工作树保留，不属于分发物。其中 `matrix.mjs` 与 `real-baseline.mjs` 的某些「合法 header / candidate」样本是**历史隔离夹具**：有意保留非法 turn、缺少 call 块等旧形状来展示各层错误，不是修复版的可接受输出。当前修复版的验收以原生测试、`native-openread.mjs` 和真实源往返为准。

```powershell
# 本机桌面随包运行时当 Node 用，测试代码只写临时 sessions 根。
$env:ELECTRON_RUN_AS_NODE = '1'
& 'E:\harness\DeepSeek Harness.exe' '.tmp-import-audit/native-openread.mjs'
& 'E:\harness\DeepSeek Harness.exe' '.tmp-import-audit/matrix.mjs'
& 'E:\harness\DeepSeek Harness.exe' '.tmp-import-audit/real-source-roundtrip.mjs'

# 纯 Node 执行回归，显式给本机安装与数据位置；不要打印 .credentials。
$env:DSH_NODE_EXECUTABLE = 'E:\harness\DeepSeek Harness.exe'
$env:DSH_INSTALL_DIR = 'E:\harness\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh'
$env:DSH_HOME = "$env:USERPROFILE\.dsh"
node --test dsh-plugin/tests/workbuddy-import.test.mjs dsh-plugin/tests/workbuddy-import-flow.test.mjs dsh-plugin/tests/import-routes.test.mjs
```

**已经落盘的坏会话不会自己变好。** 确认停止服务并另作备份后，可只对已核对的原来源用 `npm run import:workbuddy:write -- --ids 5e0098a9782649c1957740d58f1b0613 --force` 生成新文件，再重启并打开原会话确认；不要批量无条件覆盖整个 `~/.dsh/sessions`。该 `--force` 命令本次未对真实根执行。对真实 Desktop GUI 的点击、模型继续生成与实际导入后磁盘可见性，需在重新安装/更新插件并重启后实测，本报告不把存储/服务层验证写成端到端 UI 验证。
