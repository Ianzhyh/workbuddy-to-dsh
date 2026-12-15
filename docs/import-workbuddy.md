# 导入其它 AI 工具的对话

把本机 **WorkBuddy（国内）、WorkBuddyAI（国际版）、Qoder、Codex** 的历史对话搬进 dsh，
让它们在 dsh 的会话列表里直接可见、可继续。

只导**对话内容**（提问、回答、思考过程、工具调用），不含项目代码、依赖和运行环境。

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
npm run import:workbuddy -- --cwd "E:/workbuddy-to-dsh"

# 只导指定会话
npm run import:workbuddy -- --ids 5e0098a9...,141b9680...

# 真正写入
npm run import:workbuddy:write

# 覆盖已存在的
npm run import:workbuddy:write -- --force

# 输出每个会话的转换明细
npm run import:workbuddy -- --report ./import-report.json
```

**写完必须重启 dsh** 才能在会话列表里看到。

---

## HTTP 接口与写入语义

- 插件路由：`GET/POST /workbuddy/import`；控制台：`GET/POST /api/import`。
- POST body 共用同一映射（`workbuddy-import.mjs` 的 `runImportRequest`）：
  `keys` / `sessionIds` / `clientId` / `userId` / `cwd` / `force` / `minMsgs` / `dryRun` / `action:'merge'`。
  响应含 `scanned/imported/skipped/failed/backups/msgs/items[]`（每项 `status`，失败带 `error`）与 `needRestart`。
- **原子写**：会话文件先写同目录临时文件再 `rename`；失败时旧文件保持不变、临时文件清理。
- **覆盖前备份**：`force` 覆盖已存在会话前，把旧文件滚动备份到
  `~/.dsh/import-backups/<cwd编码>/session-<id>/session.v4.jsonl.zstd.bak`（每会话保留一份；
  备份失败则该项记失败、不覆盖目标）。
- **整理重复目录**（`action:'merge'`）：先 `dryRun` 预览再确认；选会话最多的目录为目标，
  冲突会话改名 `<id>-merged`，只删除挪空的源目录。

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

首帧是会话头，之后**每个事件一帧**，`seq` 从 0 连续递增：

```jsonc
{"type":"session","version":4,"id":"…","createdAt":…,"cwd":"","isSeeded":false,"delegationDepth":0,"agentPreset":"standard"}
{"type":"permission/preset","seq":0,"time":…,"data":{"preset":"danger-full-access"}}
{"type":"sandbox/mode","seq":1,…}
{"type":"approval/policy","seq":2,…}
{"type":"model/selection","seq":3,…}
{"type":"turn/start","seq":4,"data":{"turn":1}}
{"type":"step/start","seq":5,"data":{"turn":1,"step":1}}
{"type":"user/message","seq":6,"data":{"content":[…],"role":"user","id":"…"},"surfaceOp":"append"}
{"type":"assistant/message","seq":7,"data":{"turn":1,"step":1,"message":{"role":"assistant","content":[…]}},"surfaceOp":"append"}
{"type":"tool/call","seq":8,"data":{"turn":1,"step":1,"callId":"…","name":"…","arguments":"…"}}
{"type":"tool/result","seq":9,"data":{"turn":1,"step":1,"message":{"role":"tool","toolCallId":"…","content":[…]}}}
{"type":"step/end","seq":10,"data":{"turn":1,"step":1}}
{"type":"turn/end","seq":11,"data":{"turn":1}}
{"type":"session/title","seq":12,"data":{"title":"…","messageSeqs":[…],"source":{"kind":"fallback"}}}
```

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

cwd 的真源是 `workbuddy.db` 的 `sessions` 表：109 个会话里 75 个有值，且大多目录真实存在。

### 4. cwd 过滤要归一化斜杠

DB 里正反斜杠混用（45 个正斜杠 / 30 个反斜杠）。直接 `===` 会比不上，必须先统一成 `/` 再比。

### 5. `turn` / `step` 必须成对

`turn/start` 与 `turn/end`、`step/start` 与 `step/end` 数量必须相等，否则 dsh 载入时认为日志残缺。每条用户消息开一个新 turn；assistant 与 tool 事件落在同一个 step 里。

---

## 安全措施

- **默认 dry-run**：不加 `--write` 只统计，不写盘
- **不覆盖已存在的会话**：除非显式 `--force`
- **`workbuddy.db` 只读打开**（`readOnly: true`），不会碰 WorkBuddy 的数据
- **建议导入前关闭 dsh**：运行中的 dsh 会缓存会话索引，写入后需要重启才能看到

---

## 已知限制

- 图片只保留 `[图片]` 占位 —— blob 存在 WorkBuddy 自己的 `blobs/` 里，没有一起搬
- 导入的会话在 dsh 里是**只读历史**：可以查看、可以 `@` 引用，但不建议在原会话上继续追加（会和导入时的 seq 冲突）
- `model/selection` 写成 `workbuddy-imported`（占位值），不代表真实模型
