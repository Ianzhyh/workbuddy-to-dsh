# 性能剖析与优化记录（2026-12-19）

> 口径：**同机、同数据、改动前后实测**；真实本机数据 = 4 个客户端约 1.3 GB 会话源（491 个文件 / 489 条会话）。
> 所有基线探针与原始输出留在 `.tmp-perf-20261219/`（不入库）。

## 1. 剖析范围与基线热点

| 热点 | 基线实测 | 耗时来源 |
|---|---|---|
| `selfUpdateCapability()` | 中位 **39.42 ms/次**（36–44 ms） | 每次同步 `spawnSync('git', ['--version'])` |
| `GET /api/upstream-commits` | 中位 **50 ms** | 上述探测 + 读状态 |
| `GET /api/upstream-commits/update/status` | 中位 **56.5 ms** | 同上 |
| `GET /api/overview` | 中位 **33.9 ms**，响应 **1,440,770 B** | `quota.history` 占 1,423,175 B（763 条）；整包 `JSON.stringify` 5.69 ms |
| 桥 `GET /v1/quota`（6.5 MB / 4000 行历史） | 中位 **75.03 ms** | 每请求重读+逐行 `JSON.parse` 约 14–26 ms；响应 3.25 MB 序列化/传输占余下大头 |
| 对话导入热扫描 `listWorkBuddySessionsAsync` | 143–151 ms（中位 **145.2 ms**） | `scanExistingSessionFiles` 串行 sync readdir 实测 65 ms；两库 sqlite 整表查询 25 ms；逐行 `existsSync(targetFile)` 13 ms；目录枚举 ~18 ms；串行 stat 19 ms |
| 对话导入冷扫描 | 7.8–11.5 s | 1.3 GB JSONL 读+解析（未改） |
| 控制台 `/api/checkin/accounts` | 726 ms | 上游逐账号网络请求（未改） |
| 桥 `/v1/usage` | 5.9 ms | 账本 2000 行聚合（未改） |

## 2. 已落地的优化

### 2.1 `selfUpdateCapability`：缓存 `git --version` 探测（`lib/self-update.mjs`）

- 仅缓存**默认 `spawnSync` 路径**的「本机 git 可用」布尔值；`.git` 目录存在性仍每次现查（一次 stat）。
- 注入 `run` 的路径绝不走缓存（测试靠注入假 git 验「git 不可用」分支）。
- 效果：函数级 **39.42 ms → 0.01 ms（≈3900×）**；等价路由桩（同样的 `upstreamStatus() + selfUpdateCapability()` + JSON 响应）20 次 HTTP 中位 **1.46 ms**（p90 5.56 ms，HTTP/fetch 固定底噪主导），对比改动前实测接口 50 ms。

### 2.2 桥积分历史解析缓存（`bridge/workbuddy-bridge.mjs`）

- `readQuotaHistory(days)` 拆出 `readQuotaHistoryRows(file)`：按「文件路径 + 字节数 + mtimeMs」指纹缓存已解析行；外部改写 / 追加 / 截断 / 删除后指纹变化即重读（缺失时同时清缓存）。
- 契约不变：`/v1/quota` 仍返回完整最近 7 天快照历史（`docs/openapi.yaml` 口径）。
- 效果：真实账本（3313 行 / 2.66 MB）函数级取数 **19.97 → 0.301 ms（≈66×）**；4000 行基准下 `/v1/quota` 中位 **75.03 → 49.27 ms**（余下主要是 3.25 MB 响应的序列化/传输，属契约内固定成本）。

### 2.3 `/api/overview` 裁剪积分历史（`dashboard/server.mjs`）

- 新增 `quotaForOverview(quota)`：`quota.history` 超过 2 条时只保留**首尾两条**（任何算「余额变化 = 最早 − 最新」的消费方仍成立）；不修改入参、≤2 条原样返回。
- 依据：控制台前端 (`web/`) 不消费 `quota.history`；插件面板的账实核对走自己的 `/workbuddy/quota`（桥 `/v1/quota`，仍是完整历史）。
- 效果（真实响应代入）：**1,440,770 B → 21,804 B（≈66× 更小）**；整包 `JSON.stringify` **5.69 ms → 0.09–0.21 ms**。

### 2.4 导入热扫描并发化（`dsh-plugin/lib/import/scan.mjs`，597 行，仍 ≤600 上限）

- `readSessionIndex`：按「主库 + `-wal`」指纹缓存 sqlite 索引（返回 Map 副本；库变化即重读）。
- `buildScanRow`：去掉逐行 `existsSync(targetFile)`（`scanExistingSessionFiles` 已按 idSegment 目录收齐全部会话文件，等价）。
- 异步路径 `planScanAsync`：目录枚举（`scanExistingSessionFilesAsync` / `collectEntriesAsync`）改用 `fsp.readdir` 并发（`Promise.all`，保持原顺序）；`listWorkBuddySessionsAsync` 每批 16 个文件并发 prefetch stat，再按原顺序串行处理（进度、缓存 LRU、worker 调用顺序不变）；同步 API 保持原同步实现与结果。
- 效果：真实数据热扫描 **145.2 → 39.2 ms（≈3.7×）**，后续重复 33.8–35.2 ms；热扫描期间 10 ms 心跳最大间隔 10 ms（改动前同步阻塞分项合计 ~103 ms）；sync/async 结果 `deepEqual`；与改动前快照逐项比对 488/489 完全一致，唯一差异是**当前这条对话自身的源文件**被实时追加（msgs 193→263、size 变）。

### 2.5 测试与同步

- 新增：`bridge/quota-history-cache.test.mjs`（外部改写/删除/重建缓存失效）、`dsh-plugin/tests/overview-quota.test.mjs`、`dsh-plugin/tests/import-index-cache.test.mjs`；`lib/self-update.test.mjs` 增缓存与注入不走缓存的用例。
- `node dsh-plugin/scripts/vendor.mjs` 已同步 4 个镜像文件（`dashboard/server.mjs`、`bridge/workbuddy-bridge.mjs`、`lib/self-update.mjs`、`dsh-plugin/lib/import/scan.mjs`）。

### 2.6 算法复杂度优化（第二轮，2026-12-19）

针对第一轮只做缓存/异步、未触及的 O(n²) 与线性查找热路径：

| 位置 | 旧算法 | 新算法 | 同机实测（旧 → 新） |
|---|---|---|---|
| `events.mjs` `repairToolPairing` 重复 callId 分配 | 每个重复 id 从 `__dup1` 重新线性试探 → O(k²) | 按 base 记 `dupNext` 游标，只前进 → O(k) | K=1000 **29.3 → 0.8 ms（34.8×）**；K=4000 **506.8 → 3.3 ms（152.8×）**；K=12000 **5270.3 → 13.4 ms（394.1×）** |
| 桥 `repairToolHistory` 工具结果配对 | 每条 `role:'tool'` 在 pending 上 `findIndex` → O(K²) | `origId → 队列 + 游标` Map，O(1) 取下一未完成项 → O(K) | 桥请求 `X-WorkBuddy-Overhead-Ms` 中位：K=2000 **19 → 7 ms（2.7×）**；K=5000 **51 → 11 ms（4.6×）**；总耗时 K=5000 **85.4 → 39.8 ms** |
| 桥 `createBridgedToolNameRestorer` 流式名字前缀判定 | 每个分片 `keys.some(k => k.startsWith(acc))` → O(分片 × K) | 懒排序 + 二分下界 + `startsWith` → O(分片 × log K)；不分片响应零开销 | 20 个调用逐字符分片：K=500 总耗时 **87.5 → 37.4 ms（2.3×）**；K=2000 **159.5 → 48.5 ms（3.3×）**；还原 20/20、无别名泄漏 |
| 桥 `modelVisionSupport` | 每次请求 `catalog.find` + `FEATURED.find` 线性扫 | 目录按数组引用建 id→模型 Map（刷新重建，首次命中语义不变）+ `FEATURED_BY_ID` 静态 Map → O(1) | 每请求少扫 ~38 项（微秒级；无独立端到端信号） |
| 桥限流窗口裁剪 | `while (recent[0] <= cutoff) recent.shift()` → O(n²) | 一次扫描找到丢弃数量 + 单次 `splice(0, drop)` → O(n) | 语义等价（窗口 RPC 限流测试覆盖） |
| 桥 `estimateTokens` | `for (const ch of s)` 迭代器 + `codePointAt` | `charCodeAt` 下标循环（代理对仍按 1 个宽字符、孤立代理等价） | 150 万字符微基准 **7.75 → 1.95 ms（3.97×）**；`count_tokens` 2 MB HTTP 端到端被 JSON 解析/HTTP 掩盖（~38 vs ~39 ms，无明显变化，如实记录） |

**等价性证据**
- `repairToolPairing`（旧/新模块直接对比）：重复 id、已占用 `__dupN`、空 id、user 边界 4 类输入输出 `msgs/stats/syntheticCallIds` 完全一致；随机大 K 输出一致。
- 桥（备份旧桥 vs 新桥同一请求）：**80/80 条随机工具历史**的上游出站 body 逐字节一致；**25/25 条随机流式工具名分片**的客户端 SSE 响应逐字节一致。
- 新增测试：`dsh-plugin/tests/import-pairing.test.mjs`（3 例）；`bridge/bridge.test.mjs` 增「同 assistant 重复 callId 队列配对」「OpenAI 流式长工具名逐段还原」2 例。
- `test:bridge` 全量 **454/454** 通过；`test:lib` **346/346**；`test:plugin` 459 项 448 过 / 9 skip / 2 个既有环境相关失败（同 §3 说明）；`vendor/` 已重新同步（新增 `events.mjs`、`bridge` 镜像更新）。

### 2.7 第三轮：剩余热点与左右互搏清理（2026-12-19）

**最大发现：余额差采样（`withCreditDelta`）每请求白付 2 次账务接口往返**

- 现状：每个对话请求（chat / messages / responses）都同步先读一次余额、结束后再读一次（每次 `fetchQuota` 实际打 2 个账单端点 → 每请求 4 次 HTTP）。真实账本 1739 条成功记录：上游直接回报 credit 1662 条，余额差兜底仅 **9 条**，无 credit 68 条（66 条是 web-search、仅 2 条是聊天模型）。即 99.5% 的请求白付两次账务往返，且前采样阻塞发往上游、后采样阻塞首字节。
- 改法（按模型自适应，保留精确兜底机制）：
  - `unknown`：每个模型本进程首次出现采样一次（保留首次兜底 + 观察）；
  - 成功响应上游回报 credit → `credit`：后续请求**零采样**；
  - 成功响应缺 credit → `sample` 窗口 5 次：窗口内继续原「独占窗口前后采样」逻辑，再次缺失续满，连续 5 次回报 credit 后回 `credit`。
- 实测（`round2-bench.mjs`，billing 桩每次延迟 150ms，上游 usage 回报 credit，连续 4 次对话）：

| | 每请求耗时 (ms) | 4 次合计 | 账务调用数 |
|---|---:|---:|---:|
| 旧（两次独立复跑） | 662.6/656.3/647.9/646.4；667.9/633/639.7/647.5 | 2613.2 / 2588.1 ms | 16 |
| 新（两次独立复跑） | 666.5/9.1/6.4/6.9；680.8/8.8/5.6/5.4 | **688.9 / 700.6 ms** | **4**（仅首次） |

  后续请求 **~650 ms → ~7 ms（约 90×）**；余额差语义不变（缺 credit 时仍写 `creditSource:'balance-delta'`，已有 `bridge/credit-sampling.test.mjs` 2 例钉住）。

**其余热点**

| 位置 | 问题（含左右互搏） | 改法 | 实测 |
|---|---|---|---|
| 桥 `/v1/usage` | 每轮询 `readUsageRows` 重新 `JSON.parse` 2000 行 + 重算聚合（~5.4–8.9ms/次） | `usageRowsCache` 随镜像变化失效 + `usageSummaryCache` 按「代数+days+hours+桶锚点」命中 | 连续 8 次轮询中位 **5.39–8.86 → 0.73–1.16 ms（约 7×）** |
| 桥 `normalizePayload` | 连续三次 `.map` 整份复制 messages（去 reasoning / developer→system / 审核模板），最后「无变化」时把这些新数组全丢掉返回原对象 | 单趟遍历 + 写时复制（只在命中时克隆单个消息） | 普通 120 条历史：前置开销 **2–3 → 0–2 ms**，总耗时约 6.6–10.7 → 4.0–6.4 ms |
| 桥 `repairToolHistory` | 每次请求把所有 assistant 的 `tool_calls` 与消息都克隆一遍，`changed=false` 时又丢弃 | 先探测本组是否需要改名，全合法时零克隆；仅改名项才复制 | 与上面普通历史开销一起下降 |
| 桥 `applyBridgedToolNames` / `...ToOpenAIPayload` | 即使工具名全合法也复制 tools 数组，并把 messages 与每个 `tool_calls` 数组全量 map 一遍 | 写时复制：无改名零分配；有改名才切片拷贝 | 普通请求减少多份随历史增长的数组分配 |
| 桥 `messageText` | filter+map+join 三次遍历 | 单趟循环收集 | 微优化 |
| `dsh-plugin/lib/adapter.mjs` | `catalog.find` 线性扫模型（resolveModel 与组装请求各一次） | `WeakMap<models, Map<id,model>>`（目录换新数组自动失效） | O(N) → O(1) |
| 控制台静态文件 | 每次刷新 `readFileSync` 首页 ~570KB + UTF-8 解码 + 替换构建指纹 | `readStaticCached` 按 mtimeMs+size（index 另按构建指纹）缓存 Buffer | 首页重复请求免读盘/解码 |
| `lib/dsh.mjs` `readDshStatus` | `/api/overview` 每 20s 读 4 文件 + 逐 bundle 探测 node_modules/asar（实测中位 1.7ms） | 按全部输入路径 + 每文件/目录 `lstat`（size+mtimeMs）+ 每个声明 bundle 安装路径指纹缓存；返回浅拷贝 | 中位 **1.7 → 0.6–0.8 ms**（首次冷 109ms 不变） |
| `lib/diagnostics.mjs` `fileBuildHash` | `/api/overview` 每轮重读并 sha256 约 900KB 桥脚本（~0.5ms） | 按 path + size + mtimeMs 缓存哈希 | 中位 **~0.5 → 0.006 ms**（首次 1.0ms） |

**验证**
- 旧桥 vs 新桥随机等价：80/80 历史出站 body、25/25 流式分片 SSE 逐字节一致（本轮改动后复跑）。过程中随机校验发现并修掉了一个新引入的边界：同一 assistant 内重复 `callId` 的快速探测漏算组内重复（原实现会改名，懒惰克隆误判为无需改名）——已补 `seenInCalls` 并复跑通过；新增测试覆盖。
- 新增 `bridge/credit-sampling.test.mjs`（2 例：回报 credit 后停止采样；缺 credit 时回到窗口并用余额差记账）。
- `test:bridge` **454/454**；`test:plugin` 459 项 448 过 / 9 skip / 2 个既有环境相关失败（同 §3）；`test:lib` 346/346；`vendor:check`、`check:pack`、`check:types`、`lint` 通过；`vendor/` 已同步。

## 3. 验证结果

- `npm run release:check`：
  - `vendor:check`、`check:pack`、`check:types`、`lint` 全过；
  - `test:lib` **346/346**；
  - `test:bridge` **454/454**（第一轮 450 → 第二轮新增 2 个算法回归用例 → 第三轮新增 `credit-sampling` 2 例）；
  - `test:plugin` 459 项：448 过 / 9 skip / **2 个环境相关失败**（工作区自身 `.env` 与宿主环境变量所致，与本轮改动无关）：
    - `换账号后积分/签到缓存必须作废`：本机有运行中的桥（8790）且工作区有 `.env` 令牌，测试未打桩的 `warmup()` 拉到 38 个真实模型；在**干净 HEAD 工作树 + 同一 diff** 下通过；
    - `readProjectEnv 解析 .env`：宿主 `WORKBUDDY_APP_VERSION=5.13.2` 覆盖了测试临时 `.env` 的 `5.8.3`；`env -u WORKBUDDY_APP_VERSION` 下通过。
- `npm run verify:standalone`、`npm run verify:github`：全部通过。
- 备份：`.backup/perf-20261219/`（改动前 5 个文件）。

### 3.1 证据清单（原始产物可直接复跑/核对）

| 证据 | 位置 / 命令 | 原始结论 |
|---|---|---|
| 第三轮基准旧/新对照 | `.tmp-perf-20261219/round2-bench.mjs`、`round2-final.json`、`round2-before-after.json` | 见 §2.7（credit 2588→701ms / 16→4 调用；usage 5.39→0.73ms；plain ov 2–4→0–2ms） |
| 算法复杂度基准 | `.tmp-perf-20261219/algo-bench.mjs`、`algo-before.json`、`algo-after.json`（旧桥副本 `oldrepo/`） | repair K5000 开销 51→11ms；restore K2000 159→48ms；还原数 20/20 一致 |
| 重复 callId 微基准 | 旧/新 `events.mjs` 直接对比（`.tmp-perf-20261219/old-import/`） | K=1000/4000/12000：34.8× / 152.8× / 394.1×，输出逐项一致 |
| 旧/新桥随机等价 | `node .tmp-perf-20261219/equiv-algo.mjs` | `{"historyCompared":80,"historyMismatch":0,"sseCompared":25,"sseMismatch":0}` |
| 桥全量测试 | `.tmp-perf-20261219/test-bridge-round3b.log` | `# tests 454 / # pass 454 / # fail 0`，`EXIT=0` |
| 插件 / lib 测试 | `.tmp-perf-20261219/test-plugin-round3.log`、`npm run test:lib` | plugin 459 项 448 过 / 9 skip / 2 个既有环境失败；lib 346/346 |
| 静态门禁 | `npm run vendor:check && check:pack && check:types && lint` | 全过（vendor 58 文件一致） |
| 运行中进程是否已加载新代码 | 对比 `/health.build` 与磁盘 `fileBuildHash(bridge/workbuddy-bridge.mjs)` | 探针时 **不一致**：线上 8790 `a73bee32f30d4b20`（10:40:08Z 启动）vs 磁盘 `2c816fa91d3a5b42`（10:43:52Z 修改）；8792 控制台 05:44:51Z 启动 → **需重启桥/控制台后才生效** |

### 3.2 真实进程重启与复测（2026-12-19 19:27 CST）

- **最终运行进程**（`live-after.json` 的 `finalState`）：
  - 控制台 PID `46060`，`build=368e84071a3e8edb`（= 磁盘 `consoleBuild()`）
  - 桥 PID `22420`，`build=2c816fa91d3a5b42`（= 磁盘 `fileBuildHash(bridge/workbuddy-bridge.mjs)`）
- **真实重启链路**（`POST /api/bridge/restart`，带 `x-workbuddy-panel: 1`）：
  - 第一次 `41352 → 3260`（1216 ms）；第二次 `3260 → 22420`（1326 ms）；`wasRunning:true`、PID 确实变化、新构建匹配磁盘。
- **真实进程接口中位耗时**（最终进程，本机回环）：

| 接口 | 中位 | 首次 | 响应体积 |
|---|---:|---:|---:|
| 控制台 `/api/overview` | 16.46 ms | 11.08 ms | 22,203 B（`quota.history` 仅 2 条） |
| 控制台 `/api/upstream-commits` | 1.49 ms | 0.73 ms | 556 B |
| 桥 `/v1/usage?days=7` | 1.33 ms | 0.57 ms | 7,846 B |
| 桥 `/v1/usage?days=7&hours=1` | 1.06 ms | 0.54 ms | 11,039 B |
| 桥 `/v1/requests?limit=50` | 1.11 ms | 0.66 ms | 10,379 B |

- 对照：改动前运行中的旧控制台（05:44:51Z 启动）`/api/upstream-commits` 实测约 50 ms/次（每次 spawnSync `git`）；旧 `/api/overview` 约 1.44 MB；本次重启后均为上表数值。
- 桥 `/v1/quota?days=7`：600–673 ms/次、1,665,470 B、history 774 行（`snapshotIntervalMs:3600000`）——耗时主要由上游账单接口往返主导，历史行读取已走指纹缓存；完整历史契约未变。
- **环境注意**：从本会话工具进程拉起的控制台/桥会落到会话沙箱，调用结束后其 spawnSync 子进程（`netstat`/`taskkill`/`node`）退出码 5，表现为停桥报「端口 8790 上没有监听进程」、重启报「code 5」。这是会话沙箱限制，不是控制台/桥代码问题；在会话后台任务上下文运行或由托盘/用户会话拉起时一切正常（本表数据即如此测得）。最终控制台挂在本次后台任务上；若需脱离会话长期常驻，右键托盘「重启服务」或双击 `启动.cmd` 由托盘接管即可（会复用/重启桥并加载当前磁盘代码）。

## 4. 已知边界 / 未做

- `/v1/quota` 响应仍携带完整 7 天历史（3.25 MB 级别）——契约如此，序列化/传输天花板未破；若要更快需产品侧同意裁剪。
- `/api/overview` 仍每 20 秒轮询，`credentialStatus()`（~9.5 ms）与 `readDshStatus()`（~2.9 ms）未做缓存（依赖多、账号显示正确性敏感）。
- 导入**冷扫描**仍 ~10 s（1.3 GB 读+解析），这是磁盘/CPU 下限；热扫描才受本轮优化影响。
- `/api/checkin/accounts` 的 726 ms 是上游网络串行，不在代码优化范围。

## 5. 复现命令

```bash
# 函数级前后对比（修改前记录在 baseline.json，修改后 after.json）
node --input-type=module -e "import {selfUpdateCapability} from './lib/self-update.mjs'; ..."

# 桥 /v1/quota 大历史基准（临时数据 + 本地上游桩，不耗积分）
node .tmp-perf-20261219/bridge-quota-bench.mjs 4000

# 新增回归测试
node --test bridge/quota-history-cache.test.mjs dsh-plugin/tests/overview-quota.test.mjs dsh-plugin/tests/import-index-cache.test.mjs lib/self-update.test.mjs
```

## 6. 控制台首屏加载专项（2026-12-19 19:31–19:55）

### 6.1 为什么「每次进控制台加载很久」

控制台在插件侧是**按需拉起 + 闲置退出**的，每次进控制台都可能是新进程；首屏请求分两批发出（先 7~9 个状态接口，再 `overview/models/accounts/checkin/...`），Chrome 对同一 host 只开 6 个连接，任何一个同步阻塞都会让整批排队。实测（无头 Chromium + CDP，热控制台）：

- `/api/account/safe-switch` 每次挂起 **~1000 ms**：`inspectDesktopEditions()` 里对两个版本各 `spawnSync(powershell)` 枚举进程（各 ~500ms），同步卡死控制台事件循环 1 秒（心跳探测实测阻塞 **1035ms**）。
- `/api/system/autostart` 每次挂起 **~353 ms**：`readAutostart()` `spawnSync(powershell)` 查注册表（第二次心跳阻塞 **284ms**）。
- `/api/import` 新进程冷扫描 4 个客户端约 1GB jsonl：**8.1~8.9 s**（「对话导入」区块骨架屏一直不消失；摘要缓存原先只在内存，闲置退出即丢）。
- `/api/accounts` 首次/过期后：等桥 `/v1/quota/all` 逐账号串行打上游 **~3.06 s**（60s 缓存过期后，控制台每次打开都会撞上）。
- `/api/checkin/accounts`：逐账号串行取签到状态 **~850 ms**。
- `/api/overview` 冷启动：等一次上游配额 **~600–900 ms**（`quotaCache` 为空时）。

### 6.2 改动

1. **桌面版本检测异步化** — `lib/desktop-safe-switch.mjs` 新增 `inspectDesktopEditionsAsync()`：两个版本共用**一次**异步 PowerShell 查询（`spawn`，不阻塞事件循环），输出与同步版逐字段一致；`resolveEditionLauncherExeAsync()` 改为先查便宜的本地候选，全部落空才走**异步**系统信号兜底（`probeSystemSignalsExeAsync`，同一脚本，`spawn` 不阻塞事件循环；原先无条件 `spawnSync`，冷启动实测 7.1s 并卡死事件循环）。`find-workbuddy.mjs` 把系统信号命中的 exe 路径落盘到 `~/.workbuddy-bridge/workbuddy-exe-hits.json`（载入时校验存在性），普通新进程不再重付 6~7s 探测：带磁盘命中时 `inspectDesktopEditionsAsync` 冷启动 **614 ms**（单次异步进程查询；过期缓存路径命中后 2–3 ms）。
2. **自启读取异步化** — `lib/autostart.mjs` 新增 `readAutostartAsync()`（`spawn` 收集 stdout，8s 超时）；`readAutostart()` 保留给单测/同步调用方。
3. **控制台首屏状态缓存与预热** — `dashboard/server.mjs`：`autostart` / `safe-switch` 走 30s TTL 的异步缓存加载器（`makeCachedLoader`：TTL 内命中直接返回；过期后等一次**异步**真实刷新，返回非陈旧状态；POST 成功立即回写/清空）；服务启动 + 桥 start/restart 成功后后台预热 `credentialStatus`、`bridgeQuota`、`/v1/quota/all`；`/api/checkin/accounts` 只读状态 15s 缓存（手动/批量签到成功后作废）。
4. **桥侧** — `bridge/workbuddy-bridge.mjs`：
   - `/v1/quota/all` 改为 stale-while-revalidate + 在途刷新去重：有旧缓存即立刻返回（带 `stale:true`）并后台刷新，保留健康结论清理逻辑；无缓存/`refresh=1` 仍同步取。
   - `handleCheckinAccounts` 的 GET（只读）按小并发（上限 4）并发取各账号状态、保持输出顺序；POST 领取（`/v1/checkin/all`）保持逐账号串行。
5. **导入盘点摘要跨进程落盘** — 新增 `dsh-plugin/lib/import/scan-cache.mjs`（模块由 14→15 个，已同步 `import-modules.test.mjs` EXPECTED_MODULES/分层表）：摘要 `{title,cwd,count}` + mtime/size 落盘到 `~/.workbuddy-bridge/import-scan-cache.json`（原子临时文件替换、500ms 防抖、载入时丢弃不存在文件）；`scan.mjs` 首次盘点前载入、写入变更后落盘；文件变化仍按 mtime+size 重解析，未变直接命中。单测进程（`NODE_TEST_CONTEXT`）默认不读写用户缓存，可用 `WORKBUDDY_IMPORT_SCAN_CACHE=<path>|0` 覆盖。

### 6.3 实测结果（同机）

| 指标 | 改动前 | 改动后 | 对比 |
|---|---:|---:|---:|
| `/api/account/safe-switch` | 1060 / 998 / 1010 ms | 2 / 3 ms（缓存命中；过期后异步 ~550ms 且不阻塞） | **≈350–500×** |
| `/api/system/autostart` | 353 / 361 / 357 ms | 2–4 ms（缓存命中；过期后异步 ~350–450ms） | **≈100×** |
| `/api/accounts`（缓存过期冷取） | 3055 ms（#2 28ms） | 30 ms（预热/旧值即刻返回） | **≈100×** |
| `/api/import`（新进程首调） | 8128 ms（孤立冷扫 8905ms） | 204 ms（新进程；预热后 65–190ms；孤立 99ms） | **≈40–90×** |
| `/api/checkin/accounts`（首次/缓存） | 809 / 626 / 643 ms | 170–413 ms / 缓存 0.7–1.2 ms | **≈2–4× / 数百×** |
| 页面首批接口 TTFB | 1030–1583 ms（事件循环被 PowerShell 阻塞） | 2–20 ms（safe-switch/autostart/upstream…） | **≈100–500×** |
| 页面 `load` 事件 | 1.32–1.64 s | 0.08–0.29 s | **≈5–15×** |
| 可见骨架屏清空 | 2.08–2.60 s（热控制台）；闲置退出后冷进程 ≥8–10 s | 0.36–0.90 s（最终版 2 次：0.36 / 0.90 s；冷控制台+磁盘摘要） | 热 **≈4–5×** / 冷启动 **≈10–20×** |
| 事件循环阻塞（页面并发 ping） | 单次 1035 ms + 284 ms | 不再出现（首批接口 2–20ms 即回） | — |

仍未消除：`/api/checkin` 约 120–250ms（上游计费端点往返）、`/api/models`/`/api/diagnose` 各 30–60ms、`index.html` 583KB 解析（FCP ~100–250ms）。整页 300× 不成立（有解析/网络/上游往返下限）；但确实把页面级从「每次 2.5s / 偶发 8s+」压到「常规 0.5s 内、冷启动 ~0.8s」，瓶颈接口（自启/桌面检测/账号余额/导入盘点）分别实现 40–500×。证据：`.tmp-perf-20261219/console-load-after.json`（3 次 CDP 瀑布+骨架时间线）、`~/.workbuddy-bridge/import-scan-cache.json`（82KB, 491 项）、`~/.workbuddy-bridge/workbuddy-exe-hits.json`（CN/AI 两个 exe 路径）。
