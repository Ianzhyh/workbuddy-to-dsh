# T-14：`workbuddy-import.mjs` 单文件拆分方案（2026-12-18）

> 对应审查清单 `docs/import-review-2026-12-18.md` 的维护性项（IMP-13/IMP-14 同类问题）与待办清单 T-14。
> 状态：方案与实施结果均记录在本文件；完成后待办清单 T-14 标记为已完成。

## 1. 拆分目标

**目标**

1. **按职责拆分为单一职责模块**：把「路径与目录键编码、资源上限、zstd 读写、客户端源与解析器调度、事件映射、工作区文件挂载、备份与恢复、扫描与盘点、重复目录合并、导入执行、HTTP 请求映射」从 `workbuddy-import.mjs`（2316 行）中拆出，每个模块只承担一类职责。
2. **公共 API 与行为 100% 不变**：`dsh-plugin/lib/workbuddy-import.mjs` 保留为**兼容门面**，路径不变，拆分前导出的 45 个符号（名称与类型）全部原样重导出；所有现有调用方（`native-import.mjs`、`routes.mjs`、`tools.mjs`、`dashboard/server.mjs`、`tools/dev/workbuddy-import.mjs`、测试）无需改动。
3. **依赖单向、无环、可独立维护**：子模块只依赖更底层的子模块与 Node 内置模块；禁止子模块反向 import 门面；公共面（门面）与内部面（子模块导出）分离。
4. **分发链路同步**：`vendor` 快照、根包/插件包清单、独立分发与 GitHub 直装演练全部保持通过。

**非目标（明确不做，避免无关改动）**

- 不改任何导入/解析/修复/合并/备份算法、错误文案、默认值、事件结构或性能特征；
- 不拆 `client-parsers.mjs`、`native-import.mjs`、`client.js`、`routes.mjs`；
- 不处理 T-09 遗留的「全量同步扫描异步化」；
- 不做与拆分无关的重命名、格式化或注释清理（原注释随代码原样搬移）。

## 2. 现状与约束

| 项目 | 现状 | 对拆分的约束 |
|---|---|---|
| 主文件 | `dsh-plugin/lib/workbuddy-import.mjs`，2316 行 / ~94 KB，45 个导出 | 拆后保留为门面，导出集合必须逐项一致 |
| 调用方 | `native-import.mjs`、`routes.mjs`、`tools.mjs`、`dashboard/server.mjs`、`tools/dev/workbuddy-import.mjs` 均 `import ... from './workbuddy-import.mjs'` | 不改调用方；门面必须是唯一公共入口 |
| 测试加载方式 | 3 个测试文件用 `import('.../workbuddy-import.mjs?t=...')` 动态加载；`workbuddy-import.test.mjs` 有 1 处读取源文件断言 zstd 惰性加载 | 门面重导出后动态加载仍可用；静态断言改为扫描门面 + 子模块目录 |
| vendor | `dsh-plugin/scripts/vendor.mjs` 的 `ENTRIES` 只按单文件拷贝 `workbuddy-import.mjs` / `workbuddy-accounts.mjs` / `client-parsers.mjs` | 新增 `dsh-plugin/lib/import` 目录条目，并重新生成 `vendor/` |
| 打包清单 | 根包 `files` 含 `dsh-plugin/lib`；插件包 `files` 含 `lib`；`check:pack` 递归遍历入口 import | 新文件位于 `dsh-plugin/lib/import/` 自动被覆盖，但需通过 `check:pack` 实证 |
| 参考脚本 | `verify:standalone` 拷贝 `lib` 整个目录；`verify:github` 按列表检查运行时文件 | 只增文件不改清单结构，保持兼容 |

## 3. 模块边界与依赖关系

新增目录：`dsh-plugin/lib/import/`（12 个模块），`workbuddy-import.mjs` 仅作门面。

| 模块 | 职责 | 导出（★ = 门面重导出；其余仅内部可见） | 依赖的内部模块 |
|---|---|---|---|
| `paths.mjs` | `DSH_HOME` 惰性解析、会话/备份根、WorkBuddy 路径；cwd/目录键编码与比较 | ★ `WB_PROJECTS` `WB_DB` `resolveDshHome` `dshSessionsDir` `dshBackupDir` `DSH_SESSIONS` `DSH_BACKUP_DIR` `isAbsoluteCwd` `normalizeCwdForDsh` `encodeSegment` `canonicalSessionId` `mangleCwd` `sameSessionDir` | 无 |
| `limits.mjs` | 资源上限常量与文本截断 | ★ `MAX_TEXT_CHARS` `MAX_IMPORT_SESSIONS`；内部 `clipText` | 无 |
| `zstd.mjs` | zstd 惰性加载、多帧写、按帧结构切分与逐帧读 | ★ `writeZstdFrames` `splitZstdFrames` `readZstdFrames` | 无 |
| `sources.mjs` | 客户端数据源清单与探测 | ★ `CLIENT_SOURCES` `detectClients` | 无 |
| `readers.mjs` | WorkBuddy jsonl 解析、项目目录反解；按客户端类型调度解析器 | ★ `textOf` `cwdFromProjectDir` `readWorkBuddySession`；内部 `parseByKind` | `client-parsers.mjs` |
| `events.mjs` | 工具配对修复、DSH v4 事件构建、写入前生命周期自检 | ★ `repairToolPairing` `toDshEventsWithReport` `toDshEvents` | `limits` `paths` |
| `workspace.mjs` | `workspace.json` 文件回退挂载 | ★ `attachSessionToWorkspaceFileSync` | `paths` |
| `backup.mjs` | 会话日志文件枚举、同 id 目录收集、覆盖前备份与轮转、备份列表与恢复、会话索引导出 | ★ `sessionFilesInDir` `collectSessionDirs` `listSessionBackups` `restoreLatestBackup` `restoreBackupFile` `BACKUP_ARCHIVE_LIMIT` `backupSessionFile` `backupSessionIndex` | `paths` |
| `scan.mjs` | sqlite 会话索引只读、扫描摘要缓存（LRU）、全量会话盘点、按客户端×账号分组 | ★ `readSessionIndex` `clearImportScanCache` `pruneImportScanCache` `importScanCacheSize` `listWorkBuddySessions` `groupByClientAndUser` | `paths` `readers` `sources` |
| `merge.mjs` | 重复项目目录归并、身份校验、冲突副本隔离 | ★ `mergeDuplicateSessionDirs` | `paths` `backup` `zstd` |
| `import-run.mjs` | 会话筛选与限额、单会话材料准备、手写/异步 writer 两条导入循环 | ★ `importSessions` `importSessionsWithWriter`；内部 `selectImportList` | `paths` `limits` `readers` `events` `zstd` `backup` `workspace` `scan` |
| `request.mjs` | 两条 HTTP 路由共用的请求体映射（import / merge / restore-backup） | ★ `runImportRequest` | `import-run` `merge` `backup` |
| `workbuddy-import.mjs`（门面） | 只做显式 `export { ... } from './import/*.mjs'`，保持公共导出契约 | 45 个符号（与拆分前一致） | 上述 12 个模块 |

**依赖方向（单向下沉，无环）**

```
paths   limits   zstd   sources          ← 叶子层（仅 Node 内置模块）
  ↑        ↑       ↑       ↑
  ├────────┼───────┼───────┴── readers ──→ client-parsers.mjs
  ├────────┴───────┼── events
  ├────────────────┼── workspace
  ├────────────────┼── backup
  ├────────────────┴── merge ←── zstd / backup
  └── scan ←── readers / sources / paths
           ↓
        import-run ←── paths / limits / readers / events / zstd / backup / workspace / scan
           ↓
        request ←── import-run / merge / backup
           ↓
   workbuddy-import.mjs（门面，仅重导出）
```

**关键不变量**

- 子模块**不得** import `../workbuddy-import.mjs`（防循环依赖，由新增结构测试守卫）。
- 内部符号（`clipText`、`parseByKind`、`assertToolLifecycles`、`buildDshEvents`、`selectImportList`、`sameWorkspacePath`、`normPath`、`backupPathsFor`、`scanSummaryOf` 等）只从所属子模块导出给同级模块，**不**经门面暴露。
- 代码逐段原样搬移，仅调整 `export` 关键字与 import 语句。

## 4. 任务拆解与实施安排

| 步骤 | 内容 | 产物 | 回滚点 |
|---|---|---|---|
| S1 | 记录基线：备份原文件；真实数据 dry-run 计数；确认测试基线 | `.backup/import-split-<ts>/`、基线 JSON | — |
| S2 | 建 `dsh-plugin/lib/import/*.mjs`：按第 3 节边界逐段搬移原文件代码，补内部 import 与必要 `export` | 12 个子模块 | 原文件未动，可随时重来 |
| S3 | 重写 `workbuddy-import.mjs` 为显式重导出门面；`node --check` 逐个校验 | 兼容门面 | 从备份恢复原文件 |
| S4 | 同步 `vendor.mjs`（新增 `dsh-plugin/lib/import` 条目）并重生 `vendor/`；更新 zstd 静态断言；新增结构测试 `import-modules.test.mjs` | vendor 快照、结构测试 | `git checkout --` 对应文件 |
| S5 | 跑导入相关测试、真实 DSH 环境流程测试、真实数据 dry-run 对比基线、真机探针；再跑 `npm run release:check` | 验证记录 | 回退本次全部改动 |
| S6 | 更新待办清单（T-14）、CHANGELOG、本文件「实施结果」与记忆日志 | 文档 | — |

## 5. 验证方式

1. **静态检查**：`node --check` 全部门面与子模块；`npx eslint` 覆盖新增文件（`no-undef` 可捕获漏 import）；`npm run check:types` 与 `release:check`。
2. **结构测试（新增 `dsh-plugin/tests/import-modules.test.mjs`）**：
   - 门面导出名集合与拆分前 45 项白名单完全一致，且类型（函数/常量）正确；
   - 子模块相对 import 全部解析到真实文件，`lib/import/` 依赖图为 DAG，且无子模块反向依赖门面；
   - 门面 + 子模块均不含静态 zstd 导入，且确实存在惰性 require；
   - 体量守卫：门面 ≤ 120 行，任一子模块 ≤ 600 行（防止重新长回单体）。
3. **行为回归**：
   - `workbuddy-import.test.mjs`、`workbuddy-import-flow.test.mjs`、`native-import.test.mjs`、`import-routes.test.mjs` 全过；
   - 带真实 DSH 环境变量运行 `workbuddy-import-flow.test.mjs`（原生持久层回读）；
   - 真实数据全量 dry-run 关键计数与拆分前基线逐项一致（`listed/scanned/imported/skipped/failed/repaired/truncated/msgs/items`）；
   - 真机探针 `review-merge-probe.mjs`、`review-orphan-tools-probe.mjs` 复跑通过。
4. **分发链路**：`npm run release:check` 全绿，其中包含 `vendor:check`、`check:pack`、`lint`、`test:lib`、`test:bridge`、`test:plugin`、`verify:standalone`、`verify:github`。

## 6. 验收标准

- [x] `workbuddy-import.mjs` 导出集合与拆分前完全一致（45 个，名称/类型无增删）。
- [x] 12 个职责模块落在 `dsh-plugin/lib/import/`，依赖单向无环，无子模块导入门面。
- [x] 体量：门面 106 行 ≤ 120；最大子模块 `events.mjs` 453 行 ≤ 600。
- [x] 逻辑零改动：搬移后的 60 个函数与原文件对应段落逐字一致（仅 `export` 关键字与 import 差异）。
- [x] 所有现有导入测试与新增结构测试通过；真实数据 dry-run 与基线计数一致。
- [x] `vendor:check`、`check:pack`、`lint`、`test:lib/bridge/plugin`、`verify:standalone`、`verify:github` 全部通过；`vendor/` 已同步。
- [x] 文档、待办清单、CHANGELOG、记忆日志更新；无与拆分无关的代码改动。

## 7. 实施结果

**执行时间**：2026-12-18 18:12 起。**备份**：`.backup/import-split-20261218-181242/`（原 `workbuddy-import.mjs`、`native-import.mjs`、`vendor.mjs`、测试、待办与 CHANGELOG）。

### 7.1 产物与体量

| 文件 | 行数 | 职责 |
|---|---:|---|
| `dsh-plugin/lib/workbuddy-import.mjs`（门面） | 106 | 公共 API 显式重导出 + 模块布局说明 |
| `lib/import/limits.mjs` | 16 | 资源上限 / 文本截断 |
| `lib/import/sources.mjs` | 71 | 客户端数据源清单与探测 |
| `lib/import/workspace.mjs` | 79 | `workspace.json` 文件回退挂载 |
| `lib/import/request.mjs` | 112 | 两条 HTTP 路由共用的请求映射 |
| `lib/import/readers.mjs` | 148 | WorkBuddy jsonl 读取 + 解析器调度 |
| `lib/import/paths.mjs` | 161 | DSH 路径解析 + cwd/目录键编码 |
| `lib/import/zstd.mjs` | 166 | zstd 多帧读写（惰性加载） |
| `lib/import/backup.mjs` | 202 | 会话文件枚举、备份/轮转/恢复、索引备份 |
| `lib/import/merge.mjs` | 245 | 重复项目目录归并 |
| `lib/import/scan.mjs` | 360 | 会话索引、扫描缓存、盘点与分组 |
| `lib/import/import-run.mjs` | 370 | 筛选/材料准备/手写与 writer 两条导入循环 |
| `lib/import/events.mjs` | 453 | 工具配对修复、DSH v4 事件构建与生命周期自检 |

原文件 2316 行 / 45 个导出 → 门面 106 行 + 12 个模块（最大 453 行），总行数 2489（含模块头与 import 调整）。

### 7.2 改动清单

- **新增** `dsh-plugin/lib/import/*.mjs`（12 个模块，见上表）。
- **重写** `dsh-plugin/lib/workbuddy-import.mjs` 为显式重导出门面（保留原文件头部格式说明并补充模块布局；公开导出 45 项与拆分前逐项一致，内部符号不经门面暴露）。
- **`dsh-plugin/scripts/vendor.mjs`**：`ENTRIES` 新增 `['dsh-plugin/lib/import', 'dsh-plugin/lib/import']`；重生成 `vendor/`（53 文件 / 2405 KB，含 `vendor/dsh-plugin/lib/import/` 下 12 个文件）。
- **`dsh-plugin/tests/workbuddy-import.test.mjs`**：zstd 惰性加载静态断言改为扫描门面 + 全部 `lib/import/*.mjs`，并断言恰有一处惰性 `requireCjs('node:zlib')`。
- **新增** `dsh-plugin/tests/import-modules.test.mjs`（4 例）：门面导出契约、模块布局与体量守卫、依赖无环/无反向依赖门面、分层单向约束。
- **未改动**：`native-import.mjs`、`routes.mjs`、`tools.mjs`、`dashboard/server.mjs`、`tools/dev/workbuddy-import.mjs` 及全部导入逻辑/算法/错误文案/默认值。

### 7.3 验证记录

| 验证项 | 结果 |
|---|---|
| `node --check` 全部门面与子模块 | 通过 |
| 导出集合比对（拆分前 grep 列表 vs 拆分后 `Object.keys`） | 45 = 45，`EXPORTS_IDENTICAL` |
| 逻辑保真脚本 `.tmp-import-audit/verify-split-parity.mjs` | `origFunctions:60, newFunctions:60, missing:0, changed:0, extra:0, constMissing:0, ok:true`；`CLIENT_SOURCES` 块 `diff` 一致 |
| ESLint（门面/子模块/调用方） | 通过 |
| 导入相关测试 5 个文件 | 72 项 / 71 通过 / 0 失败 / 1 跳过（原有跳过项） |
| 带真实 DSH 环境的 `workbuddy-import-flow.test.mjs` | 12/12 通过 |
| 真机探针 `review-merge-probe.mjs` | A（同 id）`quarantined:1 removed:1 list=["session-s1"]`；B（不同 id）`moved:1 removed:1 list=["session-a","session-b"]` |
| 真机探针 `review-orphan-tools-probe.mjs` | 两个夹具均 `imported:1, failed:0` |
| 真机探针 `native-legacy-force-probe.mjs` | `imported:1, failed:0, backups:1, LEGACY_GONE:true, NATIVE_LIST 1 current, OPENREAD persistedEventCount:7` |
| 真实数据全量 dry-run（拆分前基线 vs 拆分后） | `listed 480 / scanned 480 / imported 468 / skipped 12 / failed 0 / repaired 1802 / truncated 7 / items 480` 完全一致；`msgs` 99561 → 99618（+57）经文件 mtime 核实唯一变动源是本对话自身文件 `~/.workbuddy/projects/e-workbuddy-to-dsh/eae394f6-….jsonl` 在 18:15:29 被追加，非拆分引起 |
| `npm run release:check` | **退出码 0**：`vendor:check`（53 文件一致）、`check:pack`、`check:types`、`lint`、`test:lib` 328、`test:bridge` 444、`test:plugin` 423 项 / 414 通过 / 0 失败 / 9 跳过、`verify:standalone`、`verify:github` 全部通过 |

### 7.4 遗留与后续

- 本次拆分只做结构搬移，**未**处理 T-09 的「全量同步扫描异步化」（仍为后续专项）。
- 子模块缓存状态（扫描缓存、zstd 惰性句柄）现为模块级单例；测试动态加载门面时带 `?t=` 只重载门面层，子模块按 Node 模块缓存常驻 —— 与本项目测试用法兼容（各测试文件独立进程、缓存由显式 API 清理），已在结构测试与全量测试中验证。
- 本轮全部导入相关改动及 `docs/import-dsh-0.3.0-audit.md`、审查清单、待办清单、拆分方案、异步化方案已随 2026-12-18 提交一并入库。

