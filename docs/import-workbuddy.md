# 导入其它 AI 工具的对话

把本机 **WorkBuddy（国内）、WorkBuddyAI（国际版）、Qoder、Codex** 的历史对话搬进 dsh，
让它们在 dsh 的会话列表里直接可见、可继续。

只导**对话内容**（提问、回答、思考过程、工具调用），不含项目代码、依赖和运行环境。

> 已知问题与改进项见 [import-review-2026-12-18.md](./import-review-2026-12-18.md)（2026-12-18 全面审查问题清单）；
> 导入器模块拆分方案与验收记录见 [import-split-plan-2026-12-18.md](./import-split-plan-2026-12-18.md)（`workbuddy-import.mjs` 为公共门面，实现在 `dsh-plugin/lib/import/*.mjs`）；
> T-09 异步化方案与验收记录见 [import-async-plan-2026-12-18.md](./import-async-plan-2026-12-18.md)（盘点走 worker，导入链路异步且会话间让出事件循环）。

---

## 支持的客户端

| clientId | 客户端 | 会话目录 | 解析器 |
|---|---|---|---|
| `workbuddy` | WorkBuddy（国内） | `~/.workbuddy/projects/<项目>/<sessionId>.jsonl` | workbuddy |
| `workbuddy-ai` | WorkBuddyAI（国际版） | `~/.workbuddy-ai/projects/<项目>/<sessionId>.jsonl` | workbuddy |
| `qoder` | Qoder | `~/.qoder/projects/<项目>/<sessionId>.jsonl` | qoder |
| `codex` | Codex | `~/.codex/sessions/<年>/<月>/<日>/rollout-….jsonl` | codex |

WorkBuddy 系还会读 `~/.workbuddy/workbuddy.db`（或 `.workbuddy-ai/` 下的）`sessions` 表补
`cwd` / 标题 / `user_id`（账号维度；Qoder / Codex 没有账号概念，显示「本机数据」）。

---

## 四种用法

### 1. 网页控制台（独立「对话导入」导航项）

搜索（标题 / 项目 / 账号 / 昵称）、按「客户端 → 账号 → 项目 → 会话」三级折叠、
逐条勾选或按账号 / 客户端 / 全部导入、覆盖开关、**失败明细**、**整理重复目录**。

### 2. dsh 插件面板「导入」页签

同一份数据与操作（与网页控制台共用后端逻辑）。

### 3. 对话里让模型做（`workbuddy_import` 工具）

| 动作 | 说明 |
|---|---|
| `action=list` | 盘点：多少个会话、多少条消息、落在哪些工作目录、哪些已导入 |
| `action=import` | 执行导入（默认跳过已存在的；`dryRun=true` 只统计不落盘） |
| `action=merge` | 合并重复的会话目录（同 cwd 不同编码写法），先 `dryRun` 预览 |

参数：`keys`（`clientId:sessionId` 复合键，存在时优先且唯一生效，空数组 = 不导任何会话）、
`sessionIds`（兼容旧调用，仅按 id）、`clientId`、`userId`、`cwd`、`force`、`minMsgs`、`dryRun`。

### 4. 命令行（仅 WorkBuddy，旧脚本）

```bash
# 只盘点，不写盘（默认行为）
npm run import:workbuddy

# 只导某个项目
npm run import:workbuddy -- --project "workbuddy-to-dsh"
# 或（同义参数）：--cwd "workbuddy-to-dsh"

# 只导指定会话
npm run import:workbuddy -- --ids 5e0098a9...,141b9680...

# 真正写入
npm run import:workbuddy:write

# 覆盖已存在的
npm run import:workbuddy:write -- --force

# 输出每个会话的转换明细
npm run import:workbuddy -- --report ./import-report.json

# 从备份恢复（路径来自 result.items[].backup 或 ~/.dsh/import-backups/...）
npm run import:workbuddy -- --restore-backup "<backup-file>"

# 查看全部参数（--project 与 --cwd 同义）
npm run import:workbuddy -- --help
```

- **重启提示**：插件内原生写入路径 + 客户端 `sessions.refresh()` 后即可见（无需重启）；
  控制台/CLI 的手写回退路径仍提示「写完必须重启 dsh」才会在会话列表里看到。
- **盘点有缓存**：`listWorkBuddySessions` 按源文件 `mtime + size` 缓存摘要（标题/cwd/条数），
  本机 480 个文件 / 约 1 GB：首次约 8~10 秒，之后约 50 毫秒；源文件变化即失效。
  导入时仍重新解析目标文件本身（不信任缓存）。
- **异步盘点（不阻塞宿主）**：宿主路由/控制台/工具/CLI 使用 `listWorkBuddySessionsAsync`：
  缓存未命中的源文件由 worker 线程读取解析（`dsh-plugin/lib/import/parse-worker.mjs` + `worker-client.mjs`），
  缓存仍归主进程（`clearImportScanCache`/`pruneImportScanCache`/`importScanCacheSize` 语义不变）；
  支持 `onProgress({done,total,current})` 与 `AbortSignal`；worker 不可用/启动失败时本次扫描剩余文件
  自动退回进程内异步读 + 同一解析器（结果一致）。同步 `listWorkBuddySessions` 仍保留给 CLI/测试/兼容调用。
  本机实测冷扫描主线程最大间隔：同步 8503ms → 异步 95ms（Electron 打包 Node 24 下 109ms）。
- **异步导入与让出**：`importSessionsAsync`（手写回退）与 `importSessionsWithWriter`（原生/自定义 writer）
  共用异步循环：选择阶段异步扫描、材料异步读文件（`fs/promises`）、每个会话之间 `await setImmediate` 让出事件循环；
  结果字段/错误文案/备份/取消语义与同步 `importSessions` 保持一致（回归测试 deepEqual 守护）。
  单会话内部的 JSONL 解析与事件映射仍在主线程同步执行（最大单文件约 0.9s），会话之间可被调度。
- **前端超时**：导入页盘点 180 秒、执行导入 15 分钟（此前沿用默认 20 秒；
  批量导入会超过 20 秒，界面误报「导入失败」而服务端仍在写）。

---

## HTTP 接口与写入语义

- 插件路由：`GET/POST /workbuddy/import`；控制台：`GET/POST /api/import`。
  插件路由的 GET/POST 都要求 `x-workbuddy-panel: 1`（与同文件其它写路由同口径），POST 还要求
  `Content-Type: application/json`（否则 415）——导入、`force` 覆盖、`merge` 都是破坏性动作，不能靠简单请求触发。
- POST body 共用同一映射（`workbuddy-import.mjs` 的 `runImportRequest`）：
  `keys` / `sessionIds` / `clientId` / `userId` / `cwd` / `force` / `minMsgs` / `dryRun` / `action:'merge'`。
  响应含 `scanned/imported/skipped/failed/backups/repaired/truncated/msgs/items[]`（每项 `status`，失败带 `error`，
  已发生的覆盖备份带 `backup` / `backups`）与 `needRestart`。`merge` 额外返回 `moved/quarantined/removed/skipped`。
  - **并发与进度**：同一时刻只允许一个导入/整理任务，并发 POST 返回 409 `{ok:false,busy:true}`；
    `GET /workbuddy/import?progress=1` 返回 `{running,action,done,total,current,startedAt,finishedAt}` 进度快照，
    面板轮询显示 `done/total · 当前会话`；响应未正常结束时通过 `AbortSignal` 中止任务。
  - **批量覆盖确认**：面板勾选「覆盖」提交前会 `window.confirm` 显示将覆盖的会话数与续聊内容可能丢失的提示。
  - **资源上限**：单文本/推理/工具参数/工具结果块超过 262144 字符会截断并标 `…[已截断，原文 N 字符]`；
    单次最多处理 1000 条会话，超出部分不处理并在结果里报 `truncatedSessions`；`truncated` 为截断块总数。
  - **恢复备份**：`action:'restore-backup'`（body: `key` 或 `backupPath`）把最新备份或指定备份原子恢复到会话位置，
    只接受备份根目录内的路径；CLI 可用 `--restore-backup <路径>`。
  - **`DSH_HOME`**：会话根/备份根/默认 `dshHome` 均惰性读取 `DSH_HOME`（未设置才用 `~/.dsh`）。
- **插件内（dsh 宿主里）走原生服务写入**（`native-import.mjs`，对齐官方
  `dsh-deepseek-chat-import` 与社区 `double-coding-lab/dsh-session-import` 的做法）：
  1. `sessionPersistence.create(header)` → `handle.append(events)` → `flush()` → `close()`，
     日志由 DSH 自己生成与校验，不再手写 `session.v4.jsonl.zstd`（免疫格式随版本漂移）；
  2. 立刻 `open(id, 'read')` **回读校验**，读回事件数不足记该项失败；
  3. 预热投影缓存 `sessionProjectionCache`（`warm` / `sessions.prepare`+`cache.write` / `coldSnapshot`），
     否则冷侧边栏里导入的会话标题是「未命名」；
  4. 通过 `workspaceRegistry` 把会话 `attachSession` 到 cwd 对应的**工作区**（没有则按 cwd 新建；
     服务不可用才回退直接改 `~/.dsh/storages/workspace.json`）——DSH 侧边栏按工作区注册表分组，
     只写日志文件不挂工作区不会出现在任何项目下；
  5. 前端导入成功后调用宿主 `sessions.refresh()`，一般**不需要重启 dsh**（`needRestart:false`）。
  服务不可用（独立控制台、CLI、旧宿主）时自动回退到下面的手写文件路径（`needRestart:true`）：
  手写路径同样做工具配对修复/截断统计，写入成功后通过 `storages/workspace.json` 文件回退挂入工作区
  （item 带 `native:false`、`attached`、`workspacePath?`/`attachReason?`）；但它无法预热投影缓存，
  仍需重启 DSH 才能在侧边栏看到标题与列表更新。
- **原子写**（手写回退路径）：会话文件先写同目录临时文件再 `rename`；失败时旧文件保持不变、临时文件清理。
- **已存在判定（与 DSH 一致）**：DSH 的会话 id 全局唯一（`findLog(id)` 遍历所有项目目录找
  `encodeSegment(id)` 目录）。盘点的 `exists` 因此扫描 `~/.dsh/sessions/*/<id段>/session*.jsonl*`，
  不是只查按 cwd 算出的规范路径：
  - 旧导入器写在历史目录键（如 `--E-饥饿鲨--`，规范键是 `--E-~9965~997F~9CA8--`）下的同 id
    会话同样算「已导入」，未勾选「覆盖」时跳过（不再报 `session "…" already exists`）；
  - 勾选「覆盖」时先拒绝**活跃会话**（`sessions.get(id)` / `agents.get(id)` 有值：正在打开/运行），再对**所有**
    同 id 的会话目录逐份备份（含多个遗留目录键），然后暂存旧目录再走原生服务重建到规范路径；
    写入/回读失败会把暂存的旧目录移回原位（错误信息带「旧会话已恢复」与备份路径），成功后才会删除旧目录；
  - 不同客户端出现同一 sessionId 时不能各导一份：同 id 已被占用，第二份会被跳过（否则 DSH 会判
    `duplicate JSONL session id`）。
- **覆盖前备份**：`force` 覆盖已存在会话前，把每个同 id 目录里的会话日志滚动备份到
  `~/.dsh/import-backups/<cwd编码>/session-<id>/session.v4.jsonl.zstd.bak`（每个目录保留一份 `.bak`；
  多份时 item 带 `backups[]`）。旧的 `.bak` 会轮转为 `.bak.<时间戳>` 归档，每个会话保留最近 5 份归档
  （`BACKUP_ARCHIVE_LIMIT`），可用 `action:'restore-backup'` 或 `listSessionBackups()` 查看/恢复。备份失败则该项记失败、不触碰目标；
  失败时已生成的备份路径仍通过 item 的 `backup`/`backups` 与 `error` 返回。
  手写回退路径同样先备份全部同 id 目录、写入成功后才清理遗留目录。
- **整理重复目录**（`action:'merge'`）：分组键不折叠连续 `-`（与原生 `projectKey` 一致）；目标目录优先选对
  会话 `header.cwd` 是规范编码的那个（`mangleCwd(cwd)`），其次会话最多。移动前校验 `encodeSegment(header.id)`
  等于目录名且目标目录匹配 `header.cwd`，不满足的跳过并报 `skip-invalid`；目标已有同 id 会话时**不再改名**
  （改名会让 `header.id` 与路径不符、被 DSH 判损坏），而是把重复副本整目录移到
  `~/.dsh/import-backups/merge/<时间戳>/<源目录>/<id>` 隔离保存（`quarantined` 计数，可从磁盘恢复）。
  只删除实际搬空的源目录；`dryRun` 报告 `moved/quarantined/removed/skipped`。

---

## 数据从哪来、到哪去

| | WorkBuddy | dsh |
|---|---|---|
| 对话 | `~/.workbuddy/projects/<项目>/<sessionId>.jsonl` | `~/.dsh/sessions/<cwd编码>/<sessionId>/session.v4.jsonl.zstd` |
| 会话元数据 | `~/.workbuddy/workbuddy.db` 的 `sessions` 表（cwd / title） | 会话文件首帧 |

---

## 两边的格式差异（实现细节）

### WorkBuddy：单层 JSONL

每行一个对象，`type` 有这些：

```jsonc
{"type":"message","role":"user","content":[{"type":"input_text","text":"…"}]}
{"type":"message","role":"assistant","content":[{"type":"output_text","text":"…"}]}
{"type":"reasoning","content":[{"type":"text","text":"…"}]}       // 独立行
{"type":"function_call","callId":"…","name":"…","arguments":"…"}
{"type":"function_call_result","callId":"…","output":"…"}
{"type":"ai-title","aiTitle":"…"}          // 字段名是 aiTitle
{"type":"custom-title","customTitle":"…"}  // 字段名是 customTitle，优先级更高
```

### dsh：多帧 zstd 的事件流

文件放在 `~/.dsh/sessions/<projectDir(cwd)>/<encodeSegment(header.id)>/session.v4.jsonl.zstd`。
首帧是会话头，之后导入器**每个事件压一帧**，`seq` 从 0 连续递增。第一帧恰好是一行头与换行；当前原生后端实际分帧读取，并不要求整文件只有一帧。
磁盘首帧带 `type: "session"`；内存事件与 `validateSessionLog()` 接收的事件没有头，`seq` 从 0 开始。

```jsonc
// 有合法绝对 cwd 才展示 cwd；没有 cwd 就省略 cwd 字段并落到 _no-cwd/。
{"type":"session","version":4,"id":"session-…","createdAt":…,"cwd":"E:\\Demo","isSeeded":false,"delegationDepth":0,"agentPreset":"standard"}
{"type":"turn/start","seq":0,"time":…,"data":{"turn":1}}
{"type":"step/start","seq":1,"time":…,"data":{"turn":1,"step":1}}
{"type":"system/message","seq":2,"time":…,"data":{"turn":1,"step":1,"message":{"id":"import-…-system-head","role":"system","source":{"kind":"system-prompt"},"content":[]}},"surfaceOp":"append"}
{"type":"user/message","seq":3,"time":…,"data":{"id":"…","role":"user","source":{"kind":"user",…},"content":[{"type":"text","text":"…"}]},"surfaceOp":"append"}
{"type":"assistant/message","seq":4,"time":…,"data":{"turn":1,"step":1,"stream":[],"message":{"id":"…","role":"assistant","source":{"kind":"model","provider":"workbuddy","model":"workbuddy-imported"},"content":[{"type":"text","text":"…"},{"type":"tool-call","id":"c1","name":"tool","arguments":"{}"}]}},"surfaceOp":"append"}
{"type":"tool/call","seq":5,"time":…,"data":{"turn":1,"step":1,"callId":"c1","name":"tool","arguments":"{}"}}
{"type":"tool/result","seq":6,"time":…,"data":{"turn":1,"step":1,"message":{"id":"…","role":"tool","source":{"kind":"tool","callId":"c1"},"toolCallId":"c1","isError":false,"content":[{"type":"text","text":"…"}]}},"surfaceOp":"append","sourceEventSeqs":[5]}
{"type":"step/end","seq":7,"time":…,"data":{"turn":1,"step":1}}
{"type":"turn/end","seq":8,"time":…,"data":{"turn":1,"reason":{"kind":"completed"}}}
{"type":"session/title","seq":9,"time":…,"data":{"title":"…","messageSeqs":[3],"source":{"kind":"fallback"}}}
```

这是**导入器产出的示例布局**，不是对所有原生会话可接受写法的穷举。空 `stream: []` 表示没有可重放的模型增量流，历史正文仍保存在 `message.content`，不是一个已结束的真实 provider 流。

**受保护的系统头（2026-12-27，DSH 0.4）**：首轮 step 内、第一条 `user/message` 之前必须写一个空 `system/message` 占住 surface 第 0 位。DSH 0.4 的会话格式校验规定：只要日志后续出现 `system/message`，首个 surface 节点必须是 `system/message`；导入历史从 `user/message` 开始，不占位时用户续聊后 DSH 追加的系统提示词会落在历史之后，重新载入报 `system/message requires a protected first surface head`（实测）。`source` 只写 `{kind:"system-prompt"}`（不带 `sections`），照官方 `dsh-deepseek-chat-import` 的做法：系统提示词投影把它视为需要重建，续聊时用真实系统提示词替换这个占位节点，而不是把提示词追加到历史之后。
`assistant/message.source` 是历史归属标记，不注册 provider；导入器**不写**待生效的 `model/selection`，由继续对话时的当前模型选项决定实际路由。`provider: "workbuddy"` 是 dsh 路由名，与进程内缓存/对象上的桥服务名 `workbuddy-bridge` 不是同一字段层。
`assistant/message` 内声明的每个 tool-call 都必须有同 step 的 `tool/call` 与 `tool/result`；旧实现在三处独立发射且没有把 tool-call 放进 assistant 正文，会被工具生命周期校验拒绝。独立 assistant 消息之间共享同 turn/step；工具结果之后的新回答另发一个 `assistant/message`。

**工具配对修复（2026-12-18）**：源会话被中断或 rewind 后常见「调用没有结果 / 结果没有调用 / 重复 callId / 结果跨 turn」。导入前会按顺序修复并统计：孤立结果丢弃；同一 turn 段内、出现在它之前的未配对调用才与结果配对；重复 `callId` 的后续调用改名为 `<id>__dupN`；仍无结果的调用在同一 step 内补一条 `isError: true` 的占位结果（`sourceEventSeqs` 指向对应 `tool/call`）。转换后再跑一遍本地生命周期自检，不通过直接报错，手写路径也不会把违规日志当成功写出。返回值里 `repaired` 为总修复数，每个 item 带 `repair: { orphanResults, syntheticResults, duplicateCalls }`，面板结果行会显示「已修复 N 处工具配对」。

**不写权限事件**：导入日志不包含 `permission/preset`、`sandbox/mode`、`approval/policy`。官方导入器也不写这三条；历史会话在 DSH 里续聊时沿用用户当前的权限/审批设置，不再被固定成 `danger-full-access` + `approval/policy: never`。

**解析保真（2026-12-18）**：
- Qoder：有 `active-leaf` 时按最后一个叶节点沿 `parentUuid` 回溯重建**活动分支**（避免把 rewind 前的废弃分支拼进同一会话；无叶节点回退线性顺序）；`thinking` 块写入 assistant 的 `reasoning`；`tool_result.is_error` 保留为 `isError`。
- Codex：保留 freeform 工具的 `custom_tool_call` / `custom_tool_call_output`；`reasoning` 摘要映射为 `reasoning`；顶层 `compacted` 只在 `payload.message` 非空时写入一条 `[上下文压缩摘要]`（不重复导入 `replacement_history`）；`is_error` 同样保留。
- WorkBuddy：`function_call_result` 的 `isError`/`is_error` 保留。
- 标题回退会跳过明显的注入/中断标记文本（`A goal has been set…`、`<system-reminder>`、`[Request interrupted by user]` 等），引用实际选中那条用户消息的 seq；`clientTimeZone` 取本机时区（失败回退 `Asia/Shanghai`）。

---

## 五个踩过的坑（改代码前先读）

### 1. 必须多帧，不能压成一个帧

用一次 `zstdCompressSync` 压整个 JSONL，dsh **只读到第一帧** —— 解出来是 0.2 KB / 1 行，会话看起来是空的。必须每个事件压一帧。

读回来时同理：`zstdDecompressSync` 也只解第一帧，要按 magic（`28 B5 2F FD`）手动切帧。

### 2. 标题字段是 `aiTitle` / `customTitle`

写成 `r.title` 拿到的永远是空 —— 74 个会话标题全丢。

### 3. 项目目录名反解 cwd 不可靠

目录名把 `\` 和原本的 `-` **都压成了 `-`**，信息已丢失：

```
e-Qoder-to-dsh              → E:\Qoder\to\dsh            （真实是 E:\Qoder-to-dsh）
e-macOS-Web-Desktop         → E:\macOS\Web\Desktop       （真实是 E:\macOS-Web-Desktop）
e-Godot Game-logic's-world  → E:\Godot Game\logic's\world
```

24 个项目目录名反解后指向不存在的路径。**只在反解出的目录真实存在时才采信**，否则留空 —— 错的分组比没有分组更糟。

cwd 的真源是 `workbuddy.db` 的 `sessions` 表（以及来源日志明确记录的绝对 cwd）。109 个会话里 75 个有值，且大多目录真实存在。
**不要为找不到 cwd 的会话发明 `C:\` 或其他目录**：省略 header.cwd，并写进 `_no-cwd/`。

### 4. cwd 过滤要归一化斜杠

DB 里正反斜杠混用（45 个正斜杠 / 30 个反斜杠）。直接 `===` 会比不上，必须先统一成 `/` 再比。

### 5. `turn` / `step` 必须成对，且 `step` 在每个 `turn` 内从 1 重新编号

`turn/start` 与 `turn/end`、`step/start` 与 `step/end` 数量必须相等，否则 dsh 载入时认为日志残缺。每条用户消息开一个新 turn；assistant 与 tool 事件落在同一个 step 里。

**`step` 不能跨 turn 全局递增**：DSH 的 v4 relationships 校验（`assertReleasedV4Relationships`）在
`turn/start` 时把 `nextStep` 重置为 1，随后第一个 `step/start` 必须是 `step: 1`。旧实现用全局
step 计数，单轮会话能过，多轮会话原生读回直接报
`step/start does not match the open turn and next step`（2026-12-18 实测：导入 3 条多轮会话时
写入后回读校验失败，文件已落盘但没挂工作区，侧边栏出现「未分组 / 未命名 / 历史加载失败」的坏会话）。
原生写入路径在读回校验失败时会删掉本次新建的会话目录，避免留下打不开的坏会话。

### 5.1 标题回退

源会话没有标题（`aiTitle` / `customTitle` / DB 都为空）时，用**第一条用户消息**生成 fallback 标题
（折叠空白、截到 80 UTF-8 字节内，`source:{kind:"fallback"}`，`messageSeqs:[首条 user 的 seq]`），
否则导入后侧边栏全是「未命名」。没有用户消息的会话不写 `session/title`（DSH 只允许 user 设置的
标题使用空 `messageSeqs`）。

---

### 6. 2026-12-17 核对的 DSH 0.3.0-rc.2 契约

本机打包版本为 `0.3.0-rc.2`（对外称 0.3.0）。实跑原生日志后端与服务读取路径后，修改导入器必须区分：

| 项目 | 原生实际行为 | 导入器的修法 |
|---|---|---|
| `cwd: ""` | 当前格式编解码先判 `malformed`，`list()` 静默略过；直接构造 header 的 `validateSessionLog` 才抛 `session header cwd must be an absolute path, got ""` | 有绝对路径就写该路径；没有 cwd 省略字段并写 `_no-cwd/` |
| 磁盘身份 | `assertStoredIdentity` 比较真实文件与 `header.id` 推导路径；不一致时 `list()` **抛错**，并非统一静默丢弃 | 真实文件路径必须是 `sessionDir(root, header.cwd, header.id)`；ID 与目录同为带前缀或同为裸 UUID 均可 |
| `projectKey(cwd)` | 安全码元保留 `[A-Za-z0-9._-]`（`~` 也转义成 `~XXXX`），路径分隔符连续段折成单个 `-`；原有连续 `-` 不合并 | `mangleCwd` 对有效路径使用同一字符编码；Windows 盘符大写与尾部斜杠归一化由导入器先做，`_no-cwd` 只看是否缺 cwd，不靠猜目录恢复 |
| `assistant/message` | 当前后端的行准入先要完整消息 `id`、`role`、`source`；带 `stream` 缺失或非数组时，进入原生 `SessionDataService.openRead` 的 `validateSessionLog` 抛 `invalid settlement fields` | 写源、唯一 id、`stream: []` 与 `content`；模型来源里的 provider/model 必须是非空字符串 |
| 工具生命周期 | `tool/result` 首层 `message.id` 缺失会被后端先拒；`isError` 是可选布尔字段。assistant 声明的 tool-call 与同 step 的 `tool/call`、`tool/result` 必须一致 | 合并连续工具调用到其 assistant 正文，再发对应的 call/result 与 `surfaceOp: "append"`，不能在工具结果后重复发送同一条 assistant |
| `turn/end.reason` / `model/selection` | 0.3.0-rc.2 的 `validateSessionLog`、持久层完整读取没有强校验 `turn/end.reason` 的必填/枚举；旧 `model/selection: {model}` 也可被原生 `openRead` 接收，但模型选择投影按 wire schema 检查会报缺 `next.provider`。`model/selection` 可省略 | 正常收尾仍写 `{kind:"completed"}`；历史来源保留在 assistant message.source，不伪造会变成下一次待生效选择的未注册模型 |

不要把这些边界混成一个「任何错误都会静默丢列表」的说法：坏的 `cwd` 与路径身份失败真实存在，但第一层拒绝不同；只修头能列表不代表正文能打开。回归时应同时测 `list()`、`openRead()`、`validateSessionLog()`，再加模型选择投影 schema；不要只测 `readZstdFrames` 返回帧数或自写字段断言。

---

## 安全措施

- **默认 dry-run**：不加 `--write` 只统计，不写盘
- **不覆盖已存在的会话**：除非显式 `--force`（覆盖前逐目录备份并支持失败回滚）
- **`workbuddy.db` 只读打开**（`readOnly: true`），不会碰 WorkBuddy 的数据
- **活跃会话不被覆盖**：插件内 `force` 会先查 `sessions.get(id)` / `agents.get(id)`；运行中的 dsh 仍建议在导入大量会话后刷新/重启以重读索引

---

## 已知限制

- Node.js 18/20 可使用桥与控制台其它功能；**对话导入的 zstd 日志读写需要 Node.js ≥ 22.15**（低版本仅导入时报可读错误，不再启动即崩）
- 图片只保留 `[图片]` 占位 —— blob 存在 WorkBuddy 自己的 `blobs/` 里，没有一起搬
- 盘点/解析仍是同步读全量源文件（首次约 10 秒，480 文件 / 1GB；第二次起命中 LRU 摘要缓存约 50ms），超大库的异步化/分片扫描尚未实现
- 导入的会话在 dsh 0.4 里可正常查看、`@` 引用并继续对话（首轮已写受保护系统头，续聊后重载不会损坏）；旧版本导入、已在 0.4 续聊过并报「历史加载失败」的会话不会自动改写，需在导入页勾选「覆盖」从原来源重新导入（旧文件会先备份）
- 导入不写 `model/selection`；`assistant/message.source` 的 `workbuddy-imported` 只代表历史来源，不是当前注册的模型路由
- 新导入器不自动改写旧版已落盘的坏日志；需先备份，再用修复后的 `--force` 从原来源重新导入，或在隔离副本上迁移并验证；不要直接把原始坏文件改名当作已修复
