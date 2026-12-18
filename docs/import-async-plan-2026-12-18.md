# T-09：对话导入异步化专项方案（2026-12-18）

> 对应审查清单 IMP-09（无资源上限与同步阻塞）与待办清单 T-09。资源上限/截断已完成；本专项完成「全量同步扫描异步化」与导入链路异步化。

## 1. 拆分目标

1. **冷盘点不再阻塞宿主事件循环**：`listWorkBuddySessions` 的读文件 + JSONL 解析（实测本机 480 个源会话 / ~1 GB：读 ~4.3s + 解析 ~6.3s，最大单文件 155 MB 解析 ~0.87s）移出主线程，由常驻 `worker_threads` 执行；宿主路由/控制台/工具在扫描期间仍可及时响应定时器与其它请求。
2. **异步 API 与同步 API 结果逐项一致**：新增 `listWorkBuddySessionsAsync` / `importSessionsAsync`，字段、排序、过滤、`exists` 判定、缓存语义、截断/修复计数、失败消息与现有同步函数完全一致；同步函数保持可用（CLI / 测试 / 旧调用方兼容）。
3. **扫描缓存语义不变**：缓存仍归主进程所有（mtime+size 失效、LRU 4000、`clearImportScanCache`/`pruneImportScanCache`/`importScanCacheSize` 直接可用），worker 无状态，只负责「读 + 解析并返回摘要」。
4. **导入链路不在会话之间独占事件循环**：批量导入在选择阶段走异步扫描；每个会话以异步读文件准备材料、会话之间显式让出事件循环；取消检查仍在会话边界生效。
5. **可退化、可诊断**：worker 不可用（旧环境 / 打包限制 / 启动失败）时自动退回进程内异步扫描（异步读文件 + 同一解析器），结果不变；提供状态查询与测试注入点；worker 空闲时 `unref`，不阻止进程退出。
6. **分发链路同步**：新模块进入 `lib/import/`（vendor 整目录同步）；门面新增 2 个公共导出；结构守卫、现有测试与 `release:check` 全绿。

**非目标**：不改解析/修复/合并/备份算法与事件结构；不把事件映射替成另一套实现；不新增默认超时；不改变同步 API 的签名与返回值；不处理 T-14 之外的重构。

## 2. 现状与约束

| 项目 | 实测/现状 | 约束 |
|---|---|---|
| 冷扫描（同步） | 480 会话 / ~1 GB：读 4.3s + 解析 6.3s，事件循环整段阻塞（心跳 0 次，最大间隔 ~8s） | 需要 off-thread；解析 CPU 是大头，仅改异步 I/O 不够 |
| 单文件最大 | codex 155 MB 耗时 ~0.9s；多个 workbuddy 20~30 MB 约 150~290 ms | 同步回退须避免每次阻塞整个扫描；worker 失败后同次扫描改用本地回退 |
| 导入准备 | 读+解析同上；事件映射总计仅 ~0.3s（单会话最大 ~83 ms）；事件体积经裁剪远小于源文件 | 材料准备保留在主线程逐会话异步读+解析，会话间 `yield`；不引入大对象 IPC 传输 |
| 运行宿主 | DSH 桌面端 Electron 主进程（Node 24 / Electron 44）；插件以 `link:E:/workbuddy-to-dsh/dsh-plugin` 真实路径加载 | `worker_threads` 由 DSH 自身包（如 `dsh-session-persistence-jsonl`、`dsh-plugin-market`）以 `new Worker(fileURLToPath(new URL('./worker.cjs', import.meta.url)))` 使用，有先例 |
| 缓存/测试 | 同步 API 被测试大量直接调用（30+ 处）；`import-modules.test.mjs` 守卫 45 个导出、12 个模块、分层与体量 | 保留同步 API；新增 2 个导出、2 个模块须同步更新结构守卫 |
| vendor | `dsh-plugin/lib/import` 整目录已登记 | 新文件自动随 `vendor.mjs` 同步 |

## 3. 设计

### 3.1 模块与职责（在 T-14 拆分基础上新增 2 个模块）

| 模块 | 职责 | 依赖 |
|---|---|---|
| `lib/import/parse-worker.mjs`（新增） | worker 入口：接收 `parse-summary` 任务，调用 `parseByKind(kind, file)` 返回 `{title,cwd,count}`；单文件异常返回 `{summary:null}`，不使 worker 退出 | `readers` |
| `lib/import/worker-client.mjs`（新增） | 主进程 worker 客户端：懒加载单例 Worker（`fileURLToPath(new URL('./parse-worker.mjs', import.meta.url))`、`execArgv: []`）；请求 id 关联；`ref/unref` 生命周期（有在途请求 ref，空闲 unref）；每请求 `AbortSignal`；worker error/exit 拒绝在途请求并标记不可用；`getScanWorkerStatus()`、`resetScanWorker()`、测试注入工厂 | 仅 `node:*` |
| `lib/import/readers.mjs`（改） | 抽出 `parseRawByKind(kind, raw)` 与 `parseWorkBuddyRaw(raw)`；`parseByKind`/`readWorkBuddySession` 复用之，保持原结果 | `client-parsers.mjs` |
| `lib/import/scan.mjs`（改） | 抽出共享 `planScan` / `buildScanRow` / 缓存写入与淘汰；同步 `listWorkBuddySessions` 与新增异步 `listWorkBuddySessionsAsync` 共用计划与行构造；异步路径对缓存未命中文件调用 worker 取摘要，worker 失败退回进程内异步读 + `parseRawByKind`；支持 `onProgress` 与 `signal` | `paths` `readers` `sources` `worker-client` |
| `lib/import/import-run.mjs`（改） | 抽出 `buildImportMaterial`；新增异步筛选 `selectImportListAsync` / `selectLimitedImportListAsync`、异步材料准备（`fs/promises.readFile` + `parseRawByKind`）、`importSessionsAsync`（经 `importSessionsWithWriter` + 手写 writer 复用同一循环）；循环每会话 `await` 让出事件循环 | `scan` `readers` `events` `zstd` `backup` `workspace` `paths` `limits` |
| `lib/import/request.mjs`（改） | 导入请求统一走异步筛选/异步手写导入；writer 分支走已异步化的 `importSessionsWithWriter` | `import-run` `backup` `merge` |
| `lib/workbuddy-import.mjs`（门面） | 新增公共导出 `listWorkBuddySessionsAsync`、`importSessionsAsync`（共 47 个） | 上述模块 |

### 3.2 Worker 协议与生命周期

```
主线程 → worker: { id, job: 'parse-summary', payload: { kind, file } }
worker → 主线程: { id, ok: true, result: { summary: {title,cwd,count} | null } }
             或 { id, ok: false, error: string }   // 仅协议级错误；文件解析错误在 result.summary=null
```

- **无状态**：缓存只在主进程 `IMPORT_SCAN_CACHE`；worker 不保存跨请求状态（除模块代码）。
- **单例复用**：首次异步扫描懒启动，后续复用；`pending === 0` 时 `unref()`，不阻止测试/CLI 退出；有请求时 `ref()`。
- **取消**：请求可带 `AbortSignal`；中止时立即以 AbortError 拒绝并从 pending 移除（worker 内正在解析的单文件无法抢占中断，完成后丢弃结果）；扫描循环在文件间响应 signal 提前结束。不设默认超时。
- **失败降级**：构造失败 / 运行期 `error` / 非法退出 → 拒绝在途请求并记录 `disabledReason`，本次扫描剩余文件改走进程内异步回退（`fsp.readFile` + `parseRawByKind`），后续请求快速走回退（不会每个文件反复拉起失败 worker）；`resetScanWorker()` 可重新启用。
- **测试注入**：`setScanWorkerFactory(fn)` 仅用于模拟启动失败；默认使用真实 Worker。

### 3.3 同步/异步一致性与缓存

- `planScan`（目录枚举、客户端过滤、sqlite 索引读取、已有同 id 会话目录扫描）同步执行（仅为目录元数据，实测毫秒级），产出 `tasks`；同步/异步共用。
- `buildScanRow` 统一行构造（字段、`exists`、`existingFile`、`size`、`targetFile`、`src`）；排序统一 `b.msgs - a.msgs`（稳定排序）。
- 缓存：`getSummarySync` / `getSummaryAsync` 共用 `cacheStore(file, stat, summary)`（mtime+size 命中刷新 LRU、上限 4000 淘汰最旧、stat 失败删除旧项）；异步路径用 `fsp.stat` 获取 mtime/size，删除/失效语义与同步一致。统计类接口 `clearImportScanCache/pruneImportScanCache/importScanCacheSize` 不变。
- 异步签名：`listWorkBuddySessionsAsync(scanOpts = {}, { signal, onProgress, useWorker = true } = {})`；`onProgress({ done, total, current })` 在每个候选文件处理完后回调（异常吞掉），不传则零开销。
- 取消语义：直接调用异步扫描 API 时，signal 中止抛出 AbortError（`error.name = 'AbortError'`）；导入管线保持原语义（会话边界把剩余会话记为 `导入已取消`），不因扫描取消改变已有结果形状。

### 3.4 导入链路异步化

- `selectImportListAsync` 与 `selectImportList` 共用过滤谓词（keys/sessionIds/cwd）。
- `importSessionsWithWriter`：选择改为 `await selectLimitedImportListAsync`；材料改为 `await prepareImportMaterialAsync`（`fsp.readFile` + `parseRawByKind` + 同一 `buildImportMaterial`）；循环每会话开始 `await yieldToEventLoop()`；其它字段/计数/错误包装/进度/取消/备份/清理/挂载行为不变。
- `importSessionsAsync(opts)`：内部构造手写 writer（`native:false`、备份全部同 id 目录、`writeZstdFrames([header, ...events])`、成功后清理同 id 遗留目录、`workspace.json` 回退挂载），交给 `importSessionsWithWriter` 执行，复用同一异步循环；与同步 `importSessions` 的结果结构、字段与错误文案一致（新增深等回归测试守护）。
- `runImportRequest`：writer 分支仍调用 `importSessionsWithWriter`；无 writer 分支改 `await importSessionsAsync(request)`；`restore-backup` 的会话查找改 `await selectImportListAsync`；`merge` 保持同步（目录操作小）。

### 3.5 调用方切换

| 调用方 | 改动 |
|---|---|
| `dsh-plugin/lib/routes.mjs` | 依赖注入新增 `listSessions = listWorkBuddySessionsAsync`；GET `/workbuddy/import` `await listSessions(opts, { signal })` 并在响应未结束时 `res.on('close')` 触发 abort（响应已结束时忽略）；POST 经 `importRequest` 已异步 |
| `dashboard/server.mjs` | GET `/api/import` 改 `await listWorkBuddySessionsAsync()`；POST `/api/import` 已 `await runImportRequest` |
| `dsh-plugin/lib/tools.mjs` | `workbuddy_import` 的 `list` → `await listWorkBuddySessionsAsync`，`import` → `await importSessionsAsync`（execute 本为 async） |
| `tools/dev/workbuddy-import.mjs` | CLI `main` 改 `await listWorkBuddySessionsAsync` / `await importSessionsAsync` |
| `dsh-plugin/lib/native-import.mjs` | 无直接调用扫描；经 `runNativeImportRequest → runImportRequest` 自动获得异步链路 |

## 4. 任务拆解与实施顺序

| 步骤 | 内容 | 产物 |
|---|---|---|
| S1 | 记录同步冷扫描基线（事件循环阻塞/耗时/列表快照） | `.tmp-import-audit/scan-lag-probe.mjs`、基线 JSON |
| S2 | `readers` 抽 `parseRawByKind` / `parseWorkBuddyRaw`；保持 `parseByKind`/`readWorkBuddySession` 语义 | readers 改动 |
| S3 | 新增 `parse-worker.mjs`、`worker-client.mjs`（生命周期/取消/降级/状态） | worker 两模块 |
| S4 | `scan` 重构共享 plan/row/cache + `listWorkBuddySessionsAsync`（进度/取消/回退） | 异步扫描 API |
| S5 | `import-run` 异步筛选/材料/`importSessionsAsync` + `request` 切换；门面补导出 | 异步导入链路 |
| S6 | 切换 routes / dashboard / tools / CLI；更新路由测试注入 | 调用方 |
| S7 | 结构守卫更新 + 新增 `import-async.test.mjs`；同步 vendor；跑全部测试 | 测试 |
| S8 | 真实数据/Electron-as-node 响应性实测、真机探针、`release:check`；文档/待办/CHANGELOG/记忆 | 验证与文档 |

## 5. 验证方式

1. **静态**：`node --check`、eslint（`no-undef`/未使用）、`check:types`、`check:pack`、`vendor:check`。
2. **功能一致性（新增 `dsh-plugin/tests/import-async.test.mjs`）**
   - 同一夹具（workbuddy/qoder/codex 多客户端、过滤、minMsgs、历史遗留目录）下 `listWorkBuddySessionsAsync` 与 `listWorkBuddySessions` 结果 `deepEqual`；同步/异步缓存条数一致；二次扫描命中缓存、源文件变更后失效、`clear/prune/size` 生效。
   - `importSessionsAsync` 与 `importSessions` 在 dryRun / 写入 / force 备份场景结果 `deepEqual`，落盘文件一致；`runImportRequest` 两条分支结果保持既有断言。
   - worker 状态：真实 worker 路径 `jobsDone` 增加；`useWorker:false` 与「注入 worker 工厂抛错」均得到与同步一致的结果并记录降级。
   - 进度回调 `done/total` 递增且最终 `done===total`；预先中止的 `AbortSignal` 使扫描立即拒绝并带 `AbortError`；中止后 worker 可继续服务下一次扫描。
   - **响应性**：生成较大夹具（数十 MB JSONL）在异步扫描期间运行 10ms 心跳定时器，断言心跳多次触发（同步实现会 0 次）；同时验证异步导入在会话间让出事件循环（定时器在导入期间触发）。
   - 路由 GET `/workbuddy/import` 200 走注入异步 `listSessions`，断开时 signal 被 abort；验证 URL `?progress=1` 等既有行为。
3. **真实数据（只读）**：同一探针 `scan-lag-probe.mjs` 对比 `sync` 与 `async` 的耗时、最大事件循环间隔、心跳次数；异步列表与基线快照逐项比对（唯一允许漂移来自当前对话自身源文件追加，按 mtime 核实）。
4. **真实运行时**：`ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe"` 下跑异步扫描，验证 Electron 打包 Node 中 `worker_threads` 从插件真实路径加载成功且主线程心跳正常。
5. **回归**：`npm run test:plugin`、带真实 DSH 环境的 `workbuddy-import-flow.test.mjs`、合并/孤立工具/遗留目录真机探针、`npm run release:check` 全绿（含 `verify:standalone` / `verify:github`）。
6. **结构守卫**：更新 `import-modules.test.mjs` 为 47 个导出、14 个模块与更新后的分层表；保持门面 ≤120 行、单模块 ≤600 行。

## 6. 验收标准

- [x] 冷盘点期间主线程事件循环持续可响应（真实数据最大间隔 8503ms → 95ms；夹具心跳测试通过）。
- [x] `listWorkBuddySessionsAsync` 与同步 `listWorkBuddySessions` 在夹具上 `deepEqual`，真实数据 480 条快照 `deepEqual`。
- [x] `importSessionsAsync` 与 `importSessions` 结果一致；`runImportRequest` / 路由 / 控制台 / 工具 / CLI 全部走异步盘点；批量导入每会话间让出事件循环。
- [x] worker 取消、启动失败降级、进程退出不被空闲 worker 阻塞均有测试或实测证据；缓存语义/统计接口不变。
- [x] 公共导出门面保持兼容并新增 2 个异步导出；结构守卫、原有全部测试与 `release:check` 全绿；`vendor/` 已同步。
- [x] 文档、待办、审查清单、CHANGELOG、记忆同步；无无关改动。

## 7. 实施结果

**执行时间**：2026-12-18 18:59 起。**备份**：`.backup/import-async-20261218-185935/`（按原目录结构保存 14 个待改文件）。

### 7.1 改动清单

- **新增** `dsh-plugin/lib/import/parse-worker.mjs`（worker 入口，`parse-summary` 任务：同步读文件 + `parseByKind`，单文件异常返回 `summary:null` 不退出）。
- **新增** `dsh-plugin/lib/import/worker-client.mjs`（单例 worker 客户端：懒启动、请求 id 关联、按需 ref/unref、每请求 `AbortSignal`、error/exit 标记不可用并拒绝在途请求、`getScanWorkerStatus` / `setScanWorkerFactory` / `resetScanWorker`）。
- **修改** `dsh-plugin/lib/import/readers.mjs`：抽出 `parseRawByKind(kind, raw, file?)` 与 `parseWorkBuddyRaw(raw, file?)`；`parseByKind` / `readWorkBuddySession` 复用同一实现（保留无 cwd 时按项目目录反解）。
- **修改** `dsh-plugin/lib/import/scan.mjs`（360 → 487 行）：抽出共享 `planScan` / `buildScanRow` / 缓存读写与 LRU 淘汰；新增 `listWorkBuddySessionsAsync(scanOpts, {signal, onProgress, useWorker})`；缓存仍归主进程，worker 失败时本次扫描剩余文件退回进程内异步读 + `parseRawByKind`；同步 `listWorkBuddySessions` 保持原语义。
- **修改** `dsh-plugin/lib/import/import-run.mjs`（370 → 482 行）：抽出 `buildImportListFilter` / `scanListOptsOf` / `buildImportMaterial`；新增 `selectImportListAsync` / `selectLimitedImportListAsync` / 异步材料准备（`fs/promises.readFile` + `parseRawByKind`）/ `importSessionsAsync`（经 `importSessionsWithWriter` + 手写 writer 复用同一循环）；`importSessionsWithWriter` 每会话 `await yieldToEventLoop()` 并异步读材料。
- **修改** `dsh-plugin/lib/import/request.mjs`：`restore-backup` 查找改异步筛选；无 writer 分支改 `await importSessionsAsync(request)`；writer 分支复用已异步化的 `importSessionsWithWriter`。
- **修改** `dsh-plugin/lib/workbuddy-import.mjs`：门面新增导出 `listWorkBuddySessionsAsync`、`importSessionsAsync`（共 47 个公共导出）。
- **修改调用方**：`routes.mjs`（注入 `listSessions = listWorkBuddySessionsAsync`，GET 等待异步扫描并在未结束响应收到 `close` 时 abort 扫描）；`dashboard/server.mjs`（GET `/api/import` 改 `await`）；`tools.mjs`（`list`/`import` 改异步 API）；`tools/dev/workbuddy-import.mjs`（list/import 改异步 API）。
- **新增** `dsh-plugin/tests/import-async.test.mjs`（8 例）；更新 `import-modules.test.mjs`（47 导出 / 14 模块 / 新分层）、`import-routes.test.mjs`（注入异步 listSessions、GET 200 分组、断开 abort 两例）。
- **vendor**：`lib/import` 整目录条目自动携带新模块；`vendor/` 已重生（55 文件 / 2424 KB，含 14 个 import 模块）。

### 7.2 验证记录

| 验证项 | 结果 |
|---|---|
| 真实数据同步冷扫描（`.tmp-import-audit/scan-lag-probe.mjs sync`） | 耗时 8502 ms，**主线程最大间隔 8503 ms，心跳 0 次**，480 条，cache 482 |
| 真实数据异步扫描（同一探针 `async`，本地 Node 22） | 耗时 8704 ms，**最大间隔 95 ms，心跳 572 次**，480 条，cache 482；与同步快照 **`deepEqual`（0 差异）** |
| Electron 打包 Node（`ELECTRON_RUN_AS_NODE=1 DeepSeek Harness.exe`，Node 24.22 / Electron 44） | 异步扫描耗时 6258 ms，**最大间隔 109 ms，心跳 416 次**；480 条 / cache 482；确认打包运行时 `worker_threads` 可从插件真实路径加载并解析 |
| 新增 `import-async.test.mjs`（8 例） | 全过：同步/异步扫描 `deepEqual` + 缓存条数 + 进度；缓存命中不调 worker/变更失效/prune；`useWorker:false` 与 worker 启动失败回退一致且可恢复；预中止/中途取消（取消后不再处理后续文件、worker 可复用）；30,000 行大文件解析期间心跳触发（≥2）；`importSessionsAsync` 与 `importSessions` 在 dryRun/写入/force 备份/预先取消下结果 normalize 后 `deepEqual` 且事件流一致；`runImportRequest` 无 writer 分支结构；异步导入期间定时器可触发 |
| 路由测试 | `import-routes.test.mjs` 5/5 通过（含 GET 200 注入异步 listSessions、断开触发扫描 AbortSignal 且不写已关闭响应） |
| 插件全量测试 | `test:plugin` **433 项 / 424 通过 / 0 失败 / 9 跳过**（原 423 + 新增 10） |
| 真实 DSH 环境流程测试 | `workbuddy-import-flow.test.mjs` **12/12** 通过 |
| 真机探针 | `review-merge-probe.mjs`（同 id/不同 id 两场景）、`review-orphan-tools-probe.mjs`（两夹具）、`native-legacy-force-probe.mjs`（`backups:1, LEGACY_GONE:true, NATIVE_LIST current, openRead 7`）均通过 |
| CLI 冒烟 | `--help` 正常；`--cwd WorkBuddy` dry-run：`扫描 16 / 可导入 15 / 跳过 1 / 消息 18469` |
| 结构守卫 | `import-modules.test.mjs` 4/4 通过（47 导出、14 模块、依赖无环、分层约束；门面 107 行 ≤120、最大模块 487 行 ≤600） |
| `npm run release:check` | **退出码 0**：`vendor:check`（55 文件一致）、`check:pack`、`check:types`、`lint`、`test:lib` 328、`test:bridge` 444、`test:plugin` 433/424/0/9、`verify:standalone`、`verify:github` 全过 |

### 7.3 关键设计落实与行为一致性

- **同步/异步结果一致**：共享 `planScan`（目录枚举/索引/既有目录扫描）、`buildScanRow`、缓存读写与淘汰；异步仅在「缓存未命中的文件由谁解析」上不同。夹具 `deepEqual` 与真实数据 480 条 `deepEqual` 双重验证。
- **缓存仍归主进程**：`clearImportScanCache` / `pruneImportScanCache` / `importScanCacheSize` 无需改造即可观测异步扫描；缓存命中路径不启动或调用 worker。
- **取消语义保持**：直接调用异步扫描 API 时 abort 抛出 `AbortError`（路由 GET 在连接断开时使用，并跳过对已关闭响应的写回）；导入管线不在扫描阶段传 signal，保持原「会话边界把剩余项记为失败『导入已取消』」的既有结果形状（由同步/异步预先取消 `deepEqual` 测试锁定）。
- **手写导入复用同一循环**：`importSessionsAsync` = `importSessionsWithWriter` + 手写 writer，保留备份/清理/回退挂载/错误包装/进度/取消语义；备份阶段失败不附带部分备份，与同步循环的 `failedItem` 形状一致（由 force/备份夹具测试守护）。
- **worker 降级**：构造失败/运行期 error/非预期退出会拒绝在途请求并置 `disabledReason`，同次扫描剩余文件改用进程内异步解析；`resetScanWorker()` 可恢复。空闲 worker 被 `unref()`，CLI/测试进程可正常退出（实测无挂起）。

### 7.4 遗留与边界

- **单会话材料解析仍在主线程**：导入循环内每个会话的 JSONL 解析与事件映射为同步执行（实测事件映射总计 ~0.3s，最大单文件 155MB 解析 ~0.9s），会话之间通过 `setImmediate` 让出；全量冷盘点已完全 off-thread。若需消除单会话阻塞窗口，可再将材料准备迁入 worker（需权衡事件对象结构化传输成本），属可选后续优化。
- **全量异步扫描墙钟时间**与同步相近（单 worker 顺序解析，本机 8.5s → 8.7s；Electron Node 24 下 6.3s），优化目标是主线程响应性而非总耗时；多 worker 并行会增加大文件内存峰值，未启用。
- 本轮及此前导入相关改动与全部文档已随 2026-12-18 本次提交一并纳入版本库。
