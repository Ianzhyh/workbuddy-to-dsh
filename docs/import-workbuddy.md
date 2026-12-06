# 导入 WorkBuddy 的对话

把本机 WorkBuddy 的历史对话搬进 dsh，让它们在 dsh 的会话列表里直接可见、可继续。

只导**对话内容**（提问、回答、思考过程、工具调用），不含项目代码、依赖和运行环境。

---

## 三种用法

### 1. 对话里让模型做（最简单）

对模型说「把 WorkBuddy 的对话导进来」，模型会调用 `workbuddy_import` 工具：

| 动作 | 说明 |
|---|---|
| `action=list` | 盘点：多少个会话、多少条消息、落在哪些工作目录、哪些已导入 |
| `action=import` | 执行导入（默认跳过已存在的；`dryRun=true` 只统计不落盘） |

工具参数还支持 `cwd`（只导某个项目）、`sessionIds`（只导指定会话）、`force`（覆盖已存在的）。

### 2. 面板

「设置 → 账号」页底部有「导入 WorkBuddy 对话」卡片：点「查看」盘点，然后按工作目录逐个「导入」，或「全部导入」。

### 3. 命令行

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
