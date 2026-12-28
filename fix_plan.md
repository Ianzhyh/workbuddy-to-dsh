# workbuddy-to-dsh 整体根治优化计划（2026-12-20）

> 工作方式：先证据后结论；一轮只做当前最高优先级的一件；改行为先 red/green；
> 每件跑测试 + 手动验证真实产物 + 更新本文件 + 单独 commit。
> 边界：不发版、不改版本号、不 push、不提交密钥、不新增依赖、保持零依赖与只监听
> 127.0.0.1、不改规则文档、不改用户配置格式；接口兼容变化先问。

## 0. 目标复述与最小根治方案

目标不是把某个微基准刷成 100x，而是把项目拉到「快得可解释、坏不了、可验证」：

1. **性能**：同一条件、同一脚本测启动 / 首 token / 流式转发 / 控制台加载；
   用实测找瓶颈，改掉真实浪费，保留改动前后数字与可信度说明。
2. **减法**：重复逻辑收敛成一份（quota 裁剪、响应封装等）；vendor 同步
   不能靠人记得做（已有 `lib/vendor-sync.test.mjs` + CI `vendor --check`，
   本轮补到构建入口）；死代码能证明无引用就删。
3. **回归/属性测试**：历史 bug（换号、积分、取钥、`WorkBuddy-app.exe`、
   `versions` 布局、GBK、更新回滚）逐条核对已有覆盖，缺的补用户可观察行为
   测试或属性测试，不写实现细节测试。
4. **账号池无感**：号挂自换（同请求透明换号 + 看门狗）、额度/积分耗尽躲开、
   凭据过期自续；用真桥 + 打桩上游 e2e 证明，不靠注释。
5. **更新不翻车**：自检/校验/原子覆盖/失败回滚已有实现，逐条核对失败路径并补
   测试；缺的补上。
6. **安全**：攻击者视角验证 loopback 绑定、Host/Origin/CSRF、面板头、路径穿越、
   命令参数注入、SSRF、令牌/凭据不进日志；能打穿的当场用隔离实例演示，修掉后
   用同一条攻击用例回归。

**最小根治方案（第一轮排序）**：先把测试基线变成真正可复现的绿灯（现在默认
`test:plugin` 就红），再落地可重复基准工具拿真实数字，然后按证据补最危险的
缺口（安全 CSRF 副作用、账号池/换号属性、去重、更新失败路径），最后 anti-slop。

## 1. 基线事实（2026-12-20 实测）

命令均在仓库根 `e:\workbuddy-to-dsh` 执行，Node 与依赖不变。

| 项目 | 结果 | 证据 |
|---|---|---|
| `npm run test:lib` | 371 pass / 0 fail / 12.4s | 本轮首次运行 |
| `npm run test:bridge` | 458 pass / 0 fail / 68.6s | 本轮首次运行 |
| `npm run test:plugin`（默认环境） | **453 pass / 1 fail / 9 skipped**：`换账号后积分/签到缓存必须作废…` 断言 `catalogCache.models.length === 0` 失败 | 本机 8790 有实时桥，`warmup` 打到真桥；测试未隔离端口 |
| `npm run test:plugin` + `WORKBUDDY_PORT=59999` | **1 fail**：`readProjectEnv…` 期望 8899 实得 59999 | `plugin.test.mjs:1036-1070` 未清宿主 `WORKBUDDY_PORT`；`apply` 行为正确（进程 env 优先） |
| 运行中桥 `/v1/quota`（7 天真实账本） | 546ms / 66,388 B（上游延迟主导；历史已瘦身） | 本轮 live probe；原 774 行完整 packages 时约 1.66MB |
| 插件 `/workbuddy/status` | 42,802 B（原 1,727,406 B，约 40x 缩小），首包 611ms（上游积分 roundtrip） | `.tmp-perf-20261219/plugin-load-probe.mjs` |
| 桥大账本合成基准（4000 行） | 10.2ms / 116,320 B（上一轮 49.27ms / 3,248,410 B） | `bridge-quota-bench.mjs` |
| 现有性能审计 | 历史数字见 `docs/perf-audit-2026-12-19.md`；本轮需重新测同条件改动前后 | 该文档部分「边界」已被上一轮改动推翻，需同步更新 |
| **本轮四项基线**（`node tools/dev/bench.mjs --runs 3`，隔离临时目录 + 打桩上游首块 150ms/间隔 30ms×5 块，Node 24.8.0） | 桥启动 **139ms**；首 token **173ms**（桥自身 TTFB overhead **6ms**）；流式转发尾部 **3ms**；控制台启动 **254ms**、文档 620KB **60ms**、首屏真实 API 并发批 **143ms**（最慢 `/api/accounts` 135ms、`/api/overview` 119ms） | `.tmp-bench/baseline-2026-12-20.json`；瓶颈在 Node/浏览器解析与上游 150ms 延迟，桥转发本身只剩个位数 ms；控制台首屏冷启动另有 ~100ms 首请求模块冷加载 |
| 换号 e2e | 429/6004、12153、HTML 401、11140、quota/all 等已有测试 | `bridge/pool-failover.test.mjs`、`lib/failover.test.mjs`、`lib/credential-health.test.mjs` |
| 历史 bug 测试（初核） | GBK 已有测试（`plugin.test.mjs:1440` 输出纯 ASCII JSON）；`WorkBuddy-app.exe`/`versions` 在 `lib/atrest.test.mjs`；更新失败回滚在 `dsh-plugin/tests/plugin-update.test.mjs`（中途出错自动回滚） | 需逐条确认断言强度，防「测试名有、行为漏」 |
| vendor 自动化 | `lib/vendor-sync.test.mjs:14` 已把 `vendor.mjs --check` 并入 `test:lib`；CI `release-check.yml` 首步也跑 `vendor --check` | 仍缺构建入口自动同步（`web:build` 不触发 vendor） |

### 已确认的既有防线（不是问题）

- 桥默认只绑 `127.0.0.1`（`bridge/workbuddy-bridge.mjs:620-621`），本地令牌永远非空
  （`:635-636`），常量时间比较（`:16415-16420`）；Origin 校验（`:16288-16305`）。
- 控制台 Origin/Host 校验 + 写操作面板头（`dashboard/server.mjs:1992-2053`）；
  静态文件路径穿越/ADS/`.bak` 与崩溃路径已有注释与测试（`security.test.mjs`）。
- `plugin-update.mjs` 有 tar 路径穿越拒绝、zip bomb 上限、包名/版本校验、manifest
  备份与中途失败自动回滚；`self-update.mjs` 有脏工作区/分叉拒绝与回滚。
- 换号 `SWITCH_WORTHY` 含 `quota`，`classifyUpstreamFailure` 已把 402 归入 quota
  （`bridge/workbuddy-bridge.mjs:9625-9647`），同请求换号只救未交付给客户端的失败
  （`:9694-9702`、`:9744-9750`），5xx/网络中断不换号避免重复计费。

## 2. 任务清单（按重要性；状态随进展更新）

| # | 优先级 | 事项 | 证据 / 预期收益 | 风险 | 验证方法 | 状态 |
|---|---|---|---|---|---|---|
| 1 | P0 | 修复 `test:plugin` 非 hermetic：隔离 `WORKBUDDY_PORT` 与实时桥 8790 | 默认环境 1 fail；隔离 env 又因 readProjectEnv 1 fail。修后 `npm run test:plugin` 无任何环境变量可稳定全绿 | 仅测试改动，零产品风险 | 不设 env 跑完整 plugin 测试；另起真实桥 8790 再跑一次仍绿 | ✅ 完成（454 pass / 0 fail / 9 skipped，默认环境与 `WORKBUDDY_PORT=59999` 均通过） |
| 2 | P0 | 新增 `tools/dev/bench.mjs`，同条件测启动/首 token/流式转发/控制台加载并记录改动前后数字 | 现在没有统一可复跑基准；Done 要求四项同条件实测 + 解释瓶颈 | 仅开发工具/临时进程，不碰生产数据 | 已跑 3 次：桥启动 139ms / 首 token 173ms（桥 TTFB 开销 6ms）/ 尾部转发 3ms / 控制台启动 254ms、文档 60ms、首屏 API 批 143ms；全程隔离 | ✅ 基线完成（末尾再跑一次同条件对比） |
| 3 | P1 | 安全：无 Origin 的跨站简单 GET 可触发 `/api/checkin*` 上游副作用；用 `Sec-Fetch-Site: cross-site` 闸门修复并演示 | 实测 live 控制台带 `Sec-Fetch-Site: cross-site`（无 Origin）访问 `/api/checkin` → 200（297B）、`/api/checkin/accounts` → 200（2393B）并打上游；修后 403 且静态首页仍 200，CLI 无该头不受影响 | 只挡 `/api/*` 的浏览器跨站请求；老浏览器无该头仍受 Origin/Host 保护 | 新用例先红（200 !== 403）→ 修后 `security.test.mjs` 4/4 绿；攻击同一条请求改后 403 | ✅ 完成 |
| 4 | P1 | 账号池属性/e2e 补强：402 同请求换号 e2e + `pickAccountFailoverTarget` 属性测试（不选自己/不选过期/不选隐藏/不跨区） | 现有 e2e 没直接测 402（`classifyUpstreamFailure` 已有 402→quota）；属性测试 400 组随机池固定种子证明无感换号 4 条不变量 | 不改行为（两条新测试直接绿，证明既有实现成立） | `lib/failover.test.mjs` 18/18、`pool-failover.test.mjs` 402 用例 1/1 通过 | ✅ 完成 |
| 5 | P1 | 去重 + vendor 自动化：quota 首尾裁剪提取一份共享函数；`web:build` / 构建脚本自动 `vendor` | `compactStatusQuota` 与 `quotaForOverview` 合并为 `dsh-plugin/lib/quota-view.mjs` 一份；`web:build` 构建后自动 `node dsh-plugin/scripts/vendor.mjs`（实测更新 1 个 vendor 文件） | 共享模块需随 vendor 清单同步（已加 ENTRIES）；打包清单检查通过 | `status-quota`/`overview-quota`/`security` 6/6；`vendor:check` 通过；`web:build` 实测自动同步 | ✅ 完成 |
| 6 | P2 | 更新失败路径审计补测：模拟 apply 中途失败、回滚失败、下载校验失败 | 实查：中途失败回滚（`plugin-update.test.mjs:261`）、历史回滚（`:186/:389/:483`）、self-update 脏工作区拒绝/快进/回滚（`self-update.test.mjs:95-177`）均已有断言；下载无 checksum/断点续传属新增能力，需改协议，按边界 Ask first 记入最终建议 | 本轮未改更新协议 | 跑全量 `test:plugin`/`test:lib` 全绿 | ✅ 审计完成（现有覆盖充分，无最小缺口可补） |
| 7 | P2 | 历史覆盖清单逐条核验（换号/积分/取钥/app exe/versions/GBK/回滚），补缺的测试 | 实查每条均有断言：换号 `failover.test.mjs`+`pool-failover.test.mjs`+`accountSwitch.test.mjs`；积分 `status-quota.test.mjs`/`overview-quota.test.mjs`/`quota-history-cache.test.mjs`+`plugin.test.mjs:393`；取钥 `atrest.test.mjs:86-350`；`WorkBuddy-app.exe`/versions `find-workbuddy.test.mjs:98-147/312-366`、`workbuddy-layout.test.mjs:43-75`；GBK `plugin.test.mjs:1440`；回滚 `plugin-update.test.mjs:186/261/389/483`、`self-update.test.mjs:95-177` | 不重复写已有测试；本轮新增 402 e2e + 随机池属性测试 | 全量 lib/plugin/bridge 跑完 | ✅ 完成 |
| 8 | P2 | anti-slop：删可证明死代码/清理重复注释，列出仍可见改进（最后不写代码） | 重复积分裁剪已并为一份；未发现可安全删除的大块死代码（无引用证据不删） | 低 | 全量测试 + `vendor:check` + bench after + `git status` | ✅ 完成（见验收记录） |

## 3. 验收记录（逐项追加）

- #1 测试可复现性：commit `8810351`；`node --test "dsh-plugin/tests/*.test.mjs"` 默认 env 与 `WORKBUDDY_PORT=59999` 均 454 pass / 0 fail / 9 skipped。
- #2 基准工具与基线：commit `53ec398`；基线 `(.tmp-bench/baseline-2026-12-20.json)`：桥启动 139ms、首 token 173ms（桥自身开销 6ms）、流式尾部 3ms、控制台启动 254ms、文档 60ms、首屏 API 批 143ms。
- #3 安全跨站简单 GET：commit `8280895`；修前 live 请求带 `Sec-Fetch-Site: cross-site` 访问 `/api/checkin` → 200（297B）、`/api/checkin/accounts` → 200（2393B），修后单测两个路径均 403、首页仍 200；`security.test.mjs` 4/4；vendor 已同步。
- #4 账号池 402 e2e + 属性测试：commit `aa01400`；`lib/failover.test.mjs` 18/18；`bridge/pool-failover.test.mjs` 新增用例 1/1（a1 402→a2 200，`x-workbuddy-failover: 2`，健康存储 a1 记 out-of-credit 且被排除）。
- #5 去重与 vendor 自动化：commit `(本次)`；新增 `dsh-plugin/lib/quota-view.mjs`，控制台 `quotaForOverview` 与插件 `/workbuddy/status` 共用 `compactQuotaHistory`；`web:build` 构建后自动 `node dsh-plugin/scripts/vendor.mjs`（实测本次更新 1 个文件）；`status-quota`/`overview-quota`/`security` 6/6；`vendor:check` 61 文件一致；`check-package-files` 71 本地文件/65 白名单通过。
- #6/#7 审计：现有回滚与历史 bug 测试逐一核对见上表；未发现需要改产品代码的最小缺口。
- 最终全量：`test:lib` 372 pass / 0 fail；`test:plugin` 454 pass / 0 fail / 9 skipped；`test:bridge` 459 pass / 0 fail；`vendor:check` 61 文件一致。
- Bench 改动前后（同条件：隔离 HOME/数据/凭据 + 本地 stub 上游，3 次取中位数；基线 `53ec398` 前，after `(.tmp-bench/after-2026-12-20.json)`）：

  | 指标 | 改动前 | 改动后 |
  |---|---|---|
  | 桥启动 | 139ms | 134ms |
  | 首 token（含上游 stub 150ms 首块） | 173ms | 175ms |
  | 桥自身 TTFB 开销（首 token − stub 首块） | 6ms | 6ms |
  | 流式转发尾部（发完 [DONE] 到客户端收完） | 3ms | 2ms |
  | 控制台冷启动可监听 | 254ms | 285ms |
  | 控制台文档加载 | 60ms | 45ms |
  | 首屏真实 API 并发批 | 143ms | 149ms |

  结论：这四项已在 Node 冷启动 + 本地 stub 人工延迟的地板附近；差值属于 ±20ms 级噪声，不宣称提速。可信度来自同一台机同脚本同 stub 同隔离目录、3 次中位数；真正的大头收益在本轮之前已落的积分历史瘦身（插件 status 1.73MB→42.8KB；`/v1/quota` 4000 行 49.27ms/3.25MB→10.2ms/116KB）与本轮安全/共享口径，不在上述 4 项里。
- 真实控制台已重启加载新代码（PID 45660）：`GET /` 200（619740B）；`GET /api/checkin` + `Sec-Fetch-Site: cross-site` 403；`GET /api/overview` 200（18500B）。
- 未提交/未纳入的临时证据：`.tmp-bench/*.json`（实测 JSON）与 `output/`（既有产物目录），未写入 git。

## 4. 第二轮开工复核（2026-12-20，如实记录）

- 全套测试复核：`test:lib` 372/0；`test:plugin` 454/0/9 skipped；`test:bridge` 459/0（与上一轮记录一致）。
- 抽查提交：`8810351`（测试隔离）、`53ec398`（bench）、`8280895`（Sec-Fetch-Site 闸门 + vendor 同步）、`aa01400`（402 e2e + 属性测试）、`8854c07`（共享 quota 裁剪 + web:build 自动 vendor）、`756e5c4`（验收记录）改动范围与说明一致，无夹带。
- 跨站 GET 亲手复核：上一轮记录的 PID 45660 已不存在（该轮结束后进程未持久），控制台先起不来；本轮重新启动真实控制台（PID 516）后实测：`GET /` 200（619740B），`/api/checkin`、`/api/checkin/accounts`、`/api/accounts` 带 `Sec-Fetch-Site: cross-site` 均 403，带外来 `Origin` 403，`/api/overview` 200（18498B）。结论与上一轮一致，差异仅在 live PID 不持久。
- 上一轮 #8 写「未发现可安全删除的大块死代码」但当时没有扫描工具/引用证据，属于**未经验证的判断**；本轮第 3 项用扫描工具补证据，最终以工具清单为准，不替上一轮圆。

## 5. 第二轮任务（硬骨头）

| # | 事项 | 证据 / 结果 | 状态 |
|---|---|---|---|
| 1 | 更新完整性：SHA256 sidecar 校验 + 半包拒绝 + 断点续传 | 先红后绿：篡改包/截断包/校验值不匹配/旧包无校验值/取校验值失败/匹配通过/parse/真实 curl 断点续传 + 半包拒绝共 20/20 通过；`release-update.test.mjs` 4/4；`test:plugin` 463 pass / 0 fail / 9 skipped；lint/type 通过。协议：Release 资产旁发布 `<asset>.sha256`（兼容裸哈希、`sha256sum` 双列、`sha256:<hex>`）；200 必须验、不匹配拒绝；404 视为旧包允许但 job.detail.checksumVerified=false + checksumNote 并在 UI 提示；其它状态/网络/格式错误拒绝；下载 Content-Length 不符拒绝；curl 临时中断自动 `-C -` 续传（本次只在单次更新内重试，不跨进程缓存半包）。 | ✅ 完成 |
| 2 | 更新健康回滚端到端 | 先红后绿：新测试 `dsh-plugin/tests/restart-console.test.mjs` 用真实 git 仓库 + 真实 `tools/restart-console.mjs` 子进程测两种失败（新版本 503 且占端口 / 拉起即崩溃）。复现真实 bug：503 场景新进程未停导致旧版本 EADDRINUSE，且等待 22s×2 超时。修 `restart-console.mjs`：失败后先停新进程再 `git reset --hard`，git reset 失败如实报 failed 不谎称回滚，错误文案改为「未能通过健康检查，已自动回滚到 x，旧版本已恢复运行」。修后 2/2 通过（各 ~3.1s）：HEAD 回到旧 sha、`/api/version` 200 version=1.0.0-old 且 pid 与历史一致、history status=rolled-back 含新旧 sha 与原因。 | ✅ 完成 |
| 3 | 死代码扫描工具与证据清单 | 新增零依赖 `tools/dev/dead-code.mjs`（npm run dead:code），一次扫描 519 个受控文件（排除 vendor/public/dist 与 4 个分析报告自身，防止报告列出候选后下一轮扫描自污染），输出 `dead-code-report.md` 带证据。当前候选：无引用文件 27、完全无引用导出 9、仅文件内使用导出 54、仅测试/文档引用导出 114、同名导出 80、跨文件完全相同函数体 38 组、完全相同文件 1 组（含 `bridge/busy.mjs` 与 `lib/busy.mjs` 多个函数完全相同、`dsh-plugin/lib/index.js:888` 与 `lib/env-file.mjs:33` 的 readProjectEnv 等）。已清除 2 个约定误报（eslint.config.js、vite-env.d.ts）并修掉报告自污染 bug（`deadFiles` 曾从 27 变 0）。**按约定不自动删，等用户确认后分批删并跑全套测试**。 | ⏳ 工具+清单完成，待确认删除 |
| 4 | rankPoolCandidates 属性测试（固定种子随机池） | 先红后绿：300 组随机池（必然混区）从规格独立断言健康优先、3 天临期优先/更早到期/数量多、余额高/不限量、凭据更晚过期、全键相同保持手动顺序、入参不被修改；红灯暴露 `rankPoolCandidates` 不接收区域参数、混区候选全部输出（round=0 实际含 cn+global，期望仅 cn）。修复：`rankPoolCandidates(candidates,{now,region})` 增加同区兜底过滤（兼容未知区域），桥调用处传 `region` 形成防御纵深；修后 `lib/failover.test.mjs` 19/19 通过，lint 通过；`lib/failover.mjs` 已同步 vendor。 | ✅ 完成 |
| 5 | /api/system/autostart 冷接口预热/缓存 | 同条件实测（fresh HOME、listen 后立刻请求，3 次中位数）：冷请求 **459ms → 12ms**（3 次 11/12/13ms），热请求 1ms（改动前 1ms）。改动：`lib/autostart.mjs` 新增 `reg.exe` 快速查询（完整 Run 键解析，非 UTF-8/格式陌生/被拦 → 回退 PowerShell；含中文路径不读乱码）；`dashboard/server.mjs` 预热从 setImmediate 提到 listen 前，缓存加载器改为 stale-while-revalidate（TTL 过期先回旧值后台刷新，POST 仍立即回写）。新增 `readAutostartAsync` 快速/回退与 `parseAutostartRegOutput` 测试（先红后绿，`lib/autostart.test.mjs` 7/7）；lint 通过；vendor 已同步。 | ✅ 完成 |
| 6 | `/api/*` 自定义头防护盘点/评估 | 已盘点控制台 13 文件 62 调、插件 2 文件 4 调、tools 根 4 文件 7 调、tools/dev 33 文件 92 调、测试 9 文件 25 调、docs 12 条：生产仅 3 处未带头（`dsh-plugin/lib/console.mjs:196`、`tools/restart-console.mjs:97`、`tools/tray-start.mjs:37`），但 dev/测试 100+ 处、README curl 示例及**仓库外未知脚本**无法证明兼容；实测现代跨站 403、旧浏览器形态无 `Sec-Fetch-Site` GET `/api/version` 200、`/api/checkin` 可达、curl `/api/overview` 200。结论：不能证明兼容 → **本轮不改行为**，输出 `api-header-audit.md` 盘点/威胁/方案 A/B/C 与代价，待拍板。 | ✅ 报告+方案完成（未改行为） |
| 7 | `.env` 配置注入风险面（只评估不改行为） | 已核对加载链路：根 `config.mjs:26-61` 自动加载根 `.env` 且不校验键名、写 `process.env`，`bridgeEnv():747-749` 把全部 env 透传桥子进程（`dashboard/server.mjs:516-519`）；插件 `readProjectEnv` 读探测 projectRoot `.env`，仅白名单+secret 注入（`dsh-plugin/lib/index.js:888-1230`）。盘点高风险覆盖：`WORKBUDDY_LAN/HOST/PORT`、`WORKBUDDY_LOCAL_TOKEN`、`WORKBUDDY_CREDENTIAL_*`/`CLIENT_KEYS`/`CODEBUDDY_API_KEY`、`AUTH_FILE/DATA_DIR` 等路径、`DSH_*`、`WORKBUDDY_APP_EXECUTABLE`、6 个上游 base、任意 `NODE_OPTIONS`/代理/TLS 键。输出 `env-injection-audit.md`：威胁 T1/T2/T3、7 种收紧选项及代价、推荐先 2+6 后 3/4；未改行为。 | ✅ 报告完成（未改行为，待拍板） |
| 8 | anti-slop 清理与最终回答 | 复核并修正 `api-header-audit.md` 统计口径（tools CLI 实际 5 带头/2 不带头；根 README 非 curl 示例）、修复死代码扫描器自污染（排除 4 个分析报告，恢复幂等）；最终全量测试：`test:lib` 375/0、`test:plugin` 466/0/9 skipped、`test:bridge` 459/0；`vendor:check` 61 文件一致；lint 通过；未改任何业务行为（仅工具/报告修正）。 | ✅ 完成（不改业务代码） |

### 第 1 项验收记录（2026-12-20）
- 实现：`dsh-plugin/lib/release-update.mjs`（`parseReleaseFeed.checksumUrl`、`parseChecksumFile`、`fetchReleaseChecksum`）；`dsh-plugin/lib/plugin-update.mjs`（`checksumUrl` 目标、下载完整性、SHA 校验、结果/历史字段、`downloadWithCurl` 重试与 `-C -` 续传）；`dsh-plugin/lib/client.js`（旧包未校验提示 + 历史行标记）。
- 红测证据：实现前 `SHA256 校验`/`downloadWithCurl` 用例失败（篡改包/不匹配包此前 `done` 且装上；截断包报错不含校验信息；无校验提示 `undefined`；校验值抛错仍 `done`）。
- 绿测证据：`node --test dsh-plugin/tests/plugin-update.test.mjs` 20/20；`node --test dsh-plugin/tests/release-update.test.mjs` 4/4；断点续传实测本地 HTTP 服务首次只发 1024B 后断连，第二次 GET `Range: bytes=1024-` 返回 206，最终 8192B 逐字节一致。
- 发布侧说明：仓库没有自动发布 workflow，Release 由人工 `gh release create` 上传；发版时须同时上传 `<asset>.sha256` sidecar。客户端在缺失时按旧包处理并明确提示，不阻断更新。
- 第 2 项验收补充：红灯证据——503 场景子进程 ETIMEDOUT（默认 22s 健康等待 + 回滚也失败），旧文案只有 8 位 sha 且写「启动失败」；绿测 2/2，历史文件/日志/真实 HTTP 服务/git HEAD 四项全部核对；`--health-timeout-ms`/`--rollback-timeout-ms` 为内部可调参数（默认仍 22000/18000，不影响产品行为）。
- 第 3 项验收：`npx eslint tools/dev/dead-code.mjs` 无输出；`node tools/dev/dead-code.mjs --out dead-code-report.md` 生成 339 行证据报告（汇总见上表）。报告已声明限制：文本/标识符级扫描，动态拼接/反射/外部运行时消费可能误报，仅作人工确认候选。工具与本报告提交；未删除任何代码。

## 6. 第三轮任务（用户拍板后的执行记录）

开工复核（2026-12-20）：`test:lib` 375/0；`test:plugin` 466/0/9 skipped；`test:bridge` 459/0；与上一轮记录一致。
观察到两次 bridge 套件偶发失败（与本次删除无因果）：①并行跑三套测试时 `bridge/account-archive.test.mjs:863` 旧账号存档字节不一致，单跑通过；②`bridge/credential-recover.test.mjs:152` 一次 `EADDRINUSE 127.0.0.1:27798`（`reserveBridgePort` 并发/端口回收竞争疑似），单独重跑与整套重跑均通过。先如实记录，最终收尾前再复核是否可稳定复现。

| # | 事项 | 证据 / 结果 | 状态 |
|---|---|---|---|
| 1a | 删完全重复实现：`lib/busy.mjs`（与 `bridge/busy.mjs` 逐字节相同，336 行；唯一引用是测试导入）与 `dsh-plugin/lib/index.js` 内联 `readProjectEnv`（与 `lib/env-file.mjs` 同实现，53 行含陈旧注释），改走共享一份 | 证据：两份 busy SHA256 均为 `4D4DFD…D90A6`；`git grep` 仅测试 `bridge/busy.test.mjs:30` 引用 `lib/busy.mjs`，生产只 `workbuddy-bridge.mjs:48` 引 `./busy.mjs`；`readProjectEnv` 共享实现在 `dsh-plugin/vendor/lib/env-file.mjs:33`，插件通过 `../vendor/lib/env-file.mjs` 导入。共删 **726 行**（`lib/busy.mjs` 336 + `dsh-plugin/vendor/lib/busy.mjs` 336 + `index.js` 53 − 3 行新增）。测试：`bridge/busy.test.mjs` 13/13；`test:lib` 375/0、`test:plugin` 466/0/9 skipped、`test:bridge` 459/0；`vendor:check` 60 文件一致；eslint 通过。用户确认过的删除，单独 commit。 | ✅ 完成 |
| 1b | 死代码扫描器增强：allowlist + 动态 import 解析，再复扫（114 个仅测试/文档引用暂不动） | 增强：①模板字符串动态 `import(\`../x.mjs?t=${...}\`)` 按静态前缀解析；②识别目录扫描 + spawn 的测试发现（`tools/dev/run-ui-tests.mjs` 动态发现含 `'./ui-harness.mjs'` 的 `test-*.mjs`）；③`--allowlist`（默认 `tools/dev/dead-code-allowlist.json`），命中项在报告第 8 节列出来源/原因，过期条目标 stale；allowlist 文件本身排除在扫描外。**复核发现上一轮 27 个"无引用文件"里有 9 个其实是 `npm run test:ui` 动态发现的真实测试**（test-active-requests / test-harness-isolation / test-plugin-accounts / test-r11-checkin-ui / test-r2-catalog / test-r4-chat / test-r6-detail / test-r7-safety / test-r8-details），不删；`tools/dev/bench.mjs` 是四项基准复测脚本，进 allowlist 保留。新增回归 `lib/dead-code.test.mjs`（临时 git 仓库跑真实扫描器：模板 import、目录发现+内容标记、allowlist 命中与 stale），`test:lib` **376 pass / 0 fail**；eslint 通过。复扫候选：无引用文件 **17**（原 27 − 9 动态发现 − 1 allowlist）、完全无引用导出 9、仅文件内使用 57、仅测试/文档引用 115。 | ✅ 完成 |
| 1c | 删除无引用文件（原 27 个 − 9 个动态发现的真实测试 − 1 个 allowlist 保留 = 17 个） | 删除 17 个候选 + 4 个级联文件（`tools/dev/codex-mcp-tools-probe/` 其余文件只被 `probe.mjs` 引用，删后失去引用），共 **21 文件 / -3124 行**：`tools/cua-bridge.mjs`、`tools/dev/audit-ux.mjs`、`codex-mcp-tools-probe/`（5 个）、7 个 `probe-*`/`shot-*` 探针、5 个手工集成脚本（test-auto-checkin / test-bridge-catalog / test-bridge-usage / test-no-redundant-checkin / test-probe-lastrun / test-r11-checkin-console / test-sync）。证据：扫描器无相对 import / 模板 import / 路径提及 / 目录发现，且不在 `package.json#files`（check:pack 通过）；这些文件最后改动均为 2026-10，无任何 npm script/测试入口引用。9 个真实 UI 测试不删；删除后复扫 `deadFiles=0`。测试：`test:lib` 376/0、`test:plugin` 466/0/9 skipped、`test:bridge` 459/0；`check:pack` 通过。 | ✅ 完成 |
| 1d | 删除 9 个完全无引用导出 | 删除：`MAX_IMAGE_WAIT_MS`（连带 miora-image 不再用的 `MAX_MEDIA_WAIT_MS` 导入）、`summarizeProbeResults`/`probeRowsFor`（连带 consoleApi 不再用的 `toDirectory` 导入）、`scanCacheFile`、`SEARCH_SWITCH_TARGET_BRIDGE`/`SEARCH_SWITCH_TARGET_DEEPSEEK` + `switchWorkBuddyWebSearchToBridge` 包装、`attachNicknames`、`fileSize`。证据：`git grep -w` 全仓库仅命中声明行；删后死代码扫描 `unusedExports=0`（`deadFiles=0`）。vendor 已同步（4 文件）。测试：定向 144/0；`test:lib` 376/0、`test:plugin` 466/0/9 skipped、`test:bridge` 459/0（重跑通过）；`vendor:check`/`check:pack` 通过；eslint 通过。 | ✅ 完成 |
| 2 | `/api/*` 方案 B：浏览器形态请求强制自定义头 | 先红后绿：`security.test.mjs` 新增旧浏览器形态用例（Mozilla UA + 外站 Referer、无 Sec-Fetch-Site/Origin/面板头）→ 改前 `/api/overview` 返回 200 断言 403 失败。实现 `browserShapedRequest()`（Mozilla UA / Referer / Origin / Sec-Fetch-Site|Dest|User / sec-ch-ua；**不把 `sec-fetch-mode` 当浏览器特征**——实测 Node fetch 默认就发 `sec-fetch-mode: cors` + `user-agent: node`，否则会误伤插件与脚本），`/api/*` 浏览器形态一律要求 `x-workbuddy-panel: 1`。真实隔离控制台实测：旧浏览器形态 `/api/version`、`/api/overview`、`/api/checkin` 均 **403**；仅 Referer 的 `/api/overview` **403**；带面板头（浏览器形态）`/api/version`、`/api/overview` 均 **200**；curl UA 的 `/api/overview`、`/api/version` 与 Node fetch `/api/version` 均 **200**；插件 `ConsoleSupervisor.fetchVersion()` 返回 `ok pid=…`；无头浏览器载入真实控制台发出 **21 个 /api 请求，403=0**（200/401 为正常业务响应）。`vendor` 已同步（`dashboard/server.mjs`）。测试：`security.test.mjs` 1/1；`test:lib` 376/0、`test:plugin` 466/0/9 skipped、`test:bridge` 459/0（重跑通过，另记一次 `bridge.test.mjs:1824` 偶发 `fetch failed`，单跑通过）。 | ✅ 完成 |
| 3 | `.env` 收紧（选项 2+6）+ 修注释优先级问题 | 先红后绿：新增 `config.test.mjs` 恶意 `.env` 测试与 `plugin.test.mjs` 用例（改前分别因 `envSafetyReport` 不存在、`.env` 本地令牌未被拒绝而红）。实现：`lib/env-file.mjs` 增 `ENV_ONLY_KEYS`（59 个：`NODE_OPTIONS/PATH/代理/TLS/系统路径`、`WORKBUDDY_HOST/LAN`、令牌/凭据/密钥、数据/账号/dsh 路径、`WORKBUDDY_APP_EXECUTABLE`、上游 base/endpoint 等）与 `readEnvFile`/`readProjectEnvReport`/`formatRejectedEnvWarning`/`formatEnvSourceReport`；`.env` 同名敏感键不写入 `process.env`、不进入插件 `projectEnv`，只认真实进程环境变量；`updateProjectEnv` 拒绝写入敏感键。`config.mjs` 导出 `envSafetyReport()`（被拒警告 + 敏感键来源，只列键名不列值），控制台/`bridge/launch.mjs` 启动时打印，插件 `apply()` 经 `ctx.logger.warn/info` 同样输出。修正 `dsh-plugin/lib/index.js` 注释：明确当前与 `collectBridge*Env` 都是 `env[key] ?? projectEnv[key]`（进程环境 > .env），并说明敏感键已从 `.env` 拒绝。`.env.example` 同步标注敏感键只能用真实环境变量。实测（临时隔离仓库）：`.env` 写 `NODE_OPTIONS/HTTP_PROXY/NODE_TLS_REJECT_UNAUTHORIZED/WORKBUDDY_BILLING_BASE/WORKBUDDY_HOST/WORKBUDDY_LAN/WORKBUDDY_LOCAL_TOKEN/WORKBUDDY_CREDENTIAL_KEY` → 全部未进入进程环境，普通 `WORKBUDDY_PORT=8951`/`DASHBOARD_PORT=8952` 仍生效，真实 env 的 `WORKBUDDY_BILLING_BASE=https://real.example` 保留；警告与来源报告只含键名/来源、不含任何值。**真实仓库 `.env` 现有 `WORKBUDDY_LAN`、`WORKBUDDY_LOCAL_TOKEN` 会被告警并忽略（迁移到系统环境变量即可），未改动用户 `.env` 文件**。测试：新增/更新用例通过；`test:lib` 377/0、`test:plugin` 466/0/9 skipped、`test:bridge` 459/0（重跑通过，另记 `bridge-promotions.test.mjs` 启动超时偶发 1 次，单跑/重跑通过）；vendor 同步；eslint 通过。 | ✅ 完成 |
| 4 | 发版辅助：生成/校验 `<asset>.sha256` 工具与测试（不发版） | 新增 `tools/dev/release-checksum.mjs`（零依赖；复用客户端 `release-update.mjs` 的 `parseChecksumFile` 保证格式同一份）：`generate [asset…]` 生成 `<asset>.sha256`（`<hex>  <basename>`），`verify [asset…]` 校验且缺 sidecar 直接非零报错，无参数一键按 `dsh-plugin/package.json` 版本推导默认 tgz 并生成+校验。`package.json` 增 `release:checksum` / `release:checksum:verify`，并让 `pack:plugin` 打包后自动生成+校验 sidecar；`tools/dev/verify-release.mjs` 增加已发布 Release 的 sidecar 硬性校验（缺失/格式错/与产物不一致均失败）。测试 `lib/release-checksum.test.mjs` 2/2：生成 sidecar 可被客户端解析、篡改报 `SHA256 不匹配`、缺 sidecar 报错、默认资产一键流程与缺 tgz 报错。`test:lib` **379 pass / 0 fail**；`vendor:check`、`check:pack`、`check:types`、eslint 通过。**未执行 npm pack / npm publish / gh release**，未改版本号、未发版。 | ✅ 完成 |
| 5 | `/api/checkin` GET 改显式刷新才触上游 | 先红后绿：新增真进程集成测试 `dsh-plugin/tests/checkin-cache.test.mjs`（打桩 bridge 统计 `/v1/checkin` 命中）。改前实测普通 `GET /api/checkin` 即触上游（`checkinGet=1`，断言 `1 !== 0` 红）；改后实现服务端 `checkinCache`（内存，记录 `uid`）：普通 GET 只读缓存并叠加本地签到设置/`/health` 的 autoCheckin（不打上游），已做则返回 `cached:true, cacheAt`；无缓存/账号切换返回 `cacheMiss:true`；`GET /api/checkin?refresh=1` 与 `POST /api/checkin` 才打上游，`POST` 成功同步更新缓存；`/api/checkin/all` 成功后作废该缓存。前端（`ConsoleContext.tsx` / `CheckinPanel.tsx` / `AccountsPanel.tsx` / `types/api.ts`）：普通加载先读缓存，命中 `cacheMiss` 才显式补一次 `refresh=1`（冷启动/切号）；用户刷新全部、桥自动签到变化、切号后、全部领取后走显式 `refresh=1`；POST 签到/自动开关后走普通 GET 读缓存/本地覆盖。实测通过：冷缓存普通 GET `checkinGet=0`；显式 refresh → 1；随后普通 GET 仍 1 且 `cached:true`；POST 签到 `postHits=1`、随后普通 GET 仍 `checkinGet=1` 且返回已签到；改本地自动开关后普通 GET 仍 0 上游且 `checkin.auto=false`；再次显式 refresh 才到 2。`npm run web:build` 成功（tsc + vite，619.93 kB）并自动同步 vendor。测试：`test:lib` 379/0、`test:plugin` 467 pass / 0 fail / 9 skipped、`test:bridge` 459/0；`check:types`/`vendor:check`/`check:pack` 通过。 | ✅ 完成 |
| 6 | 插件 status 首次 ~600ms 冷启动预热 + 前后实测 | 定位：冷 quotaCache 时 `snapshot()` 会同步 `await client.quota()`（上游/桥往返约 600ms）。实现：①`refreshQuotaInBackground()` 返回在途 promise 便于复用；②自动启动桥就绪后调用 `prewarmStatusQuota(result.health)` 后台预热积分（失败只吞掉，不阻塞/不拖垮启动）；③`snapshot()` 冷缓存改为「触发后台刷新 + 最多有界等待 `COLD_QUOTA_WAIT_MS=80ms`」，上游慢时先返回空积分、后台继续填充；账号切换（`staleQuota`）与显式 `?quota=1` 仍同步等新值。新增测试 `冷启动 status：首次快照不等待慢积分上游；后台预热复用且失败不拖垮`：首次快照 <400ms 且后台去重只打 1 次 quota，放行后下一次快照拿到积分且不再重复请求，quota 抛错时快照仍快速返回并报 `quotaError`；通过。**同条件基准**（`node .tmp-bench/plugin-status-bench.mjs`，3 次取中位数；独立子进程 import+apply 后立即 status，打桩 bridge quota 延迟 600ms、catalog warmup 30ms；before 文件 `.tmp-bench/plugin-status-before-2026-12-20.json`，after `.tmp-bench/plugin-status-after-2026-12-20.json`）：

  | 指标 | 改前 | 改后 |
  |---|---|---|
  | 首次 status | 669.9ms（含积分） | **163.2ms**（不含积分，后台继续预热） |
  | 紧接着第二次 status | 28.1ms | 121.1ms（仍在等 80ms 上限 + 在途预热） |
  | 再等 700ms 后 status | 31.9ms | 31.5ms（积分已到） |

  代价如实说明：首次快照不再同步等慢上游，所以「首屏就带积分」变为「首次快响应、后台预热完成后（下一次轮询）带积分」；换账号/显式刷新仍同步保证积分属于新账号。vendor 已同步。测试：`test:lib` 379/0、`test:plugin` 468 pass / 0 fail / 9 skipped、`test:bridge` 459/0；eslint 通过。 | ✅ 完成 |
| 7 | 断点续传跨进程评估/实现 | 评估结论：可做，已实现。原实现每次更新用随机 `mkdtempSync(tmpRoot,'dl-')` 且 finally 无条件删除，进程中断后半包必丢；只有同一次任务内重试能 `-C -`。改动：① `downloadCacheDir(tmpRoot,{url,version,assetName})` 由 SHA256(URL+版本+资产名) 前 24 位生成确定目录 `stateDir/tmp/downloads/<hash>/`，跨进程同目标同路径、不同 URL/版本隔离，目录内写 `meta.json`；② `downloadWithCurl(..., {resumeExisting:true})` 对已有半包**首次 GET 就带 `Range`**，已有文件等于 HEAD `Content-Length` 直接复用不发 GET，超过则视为脏缓存丢弃，服务端 416 / curl exit 33 删半包从头下；③ 更新安装成功、长度不符、SHA256 获取/格式失败、哈希不匹配、解包/白名单校验失败均立即删除缓存（坏包不复用），仅下载中断保留半包待续传；④ `pruneDownloadCache()` 下载前清理超过 7 天（`DOWNLOAD_CACHE_TTL_MS`）目录、旧式 `dl-*` 遗留目录，并按数量只保留最新 5 个（当前目录永不删）。测试先红后绿新增 4 条：`resumeExisting` 首次 Range + 完整缓存不发 GET；两段式跨实例/跨进程续传（同路径只补后半、成功后清理、不同 URL/版本目录不同）；SHA256 失败后缓存目录立即删除且下一次 `existsSync(dest)===false` 不复用；清理策略（过期/旧式/超量淘汰/保留当前）。`plugin-update.test.mjs` 24/24；`test:plugin` 472 pass / 0 fail / 9 skipped；eslint 通过。 | ✅ 完成 |
| 8 | 收尾：全套测试 + 四项基准复测 + anti-slop + 改进清单/发版自评 | **全套测试（最终）**：`test:lib` **379 pass / 0 fail**；`test:plugin` **472 pass / 0 fail / 9 skipped**；`test:bridge` **459 pass / 0 fail**；`npm run lint`、`vendor:check`、`check:pack`、`check:types`、`verify:standalone`（独立分发包演练全部通过）、`verify:github`（github 直装 + tgz 两种形态全部通过）均通过。**四项基准复测**（`node tools/dev/bench.mjs --runs 3 --out .tmp-bench/round3-after-2026-12-20.json`，与 `.tmp-bench/round2-after-2026-12-20.json` 同条件）：

  | 指标 | 上一轮复测 | 本轮复测 | 变化 |
  |---|---|---|---|
  | 桥启动 | 121ms | 127ms | +6ms |
  | 首 token | 173ms | 174ms | +1ms |
  | 桥 TTFB 开销 | 6ms | 6ms | 0 |
  | 流尾部转发 | 2ms | 3ms | +1ms |
  | 控制台启动 | 255ms | 266ms | +11ms |
  | 控制台文档 | 20ms | 25ms | +5ms |
  | 首屏 API 并发批 | 158ms | 163ms | +5ms |

  波动均 ≤11ms，处于同机单次运行噪声范围，未见退化。**anti-slop**：复核新改动无占位符/TODO/调试残留/冲突标记（`git diff --check` 干净）；修正 `dsh-plugin/lib/index.js` 冷积分分支缩进并去掉恒真 `coldQuota && warm` 判断（纯格式/化简，行为不变）；重跑 `dead:code` 更新 `dead-code-report.md`：`deadFiles=0`、`unusedExports=0`、`duplicateFileGroups=0`、allowlist 仅 `tools/dev/bench.mjs` 且无 stale；仅测试/文档引用导出 120 个（原 114 + 本轮新增 6 个）、仅文件内使用导出 64 个、跨文件重复函数组 20 组，均无“可证明完全没人用”的删除目标，按用户要求本轮不动；未新增依赖、未改版本号、未发版、未 push。 | ✅ 完成 |

## 7. 第四轮任务（发版前收尾，用户拍板后的执行记录）

| # | 事项 | 证据 / 结果 | 状态 |
|---|---|---|---|
| 1 | `.env` 策略修正（分类拒绝 + 敏感用户配置允许并警告来源 + 迁移命令） | **分类依据（写进 `lib/env-file.mjs` 注释与 `.env.example`）**：判据不是“敏感程度”，而是「能否执行代码/加载任意模块/劫持流量与信任链」。<br>① **仍拒绝来自 `.env`（`ENV_ONLY_KEYS`，28 个）**：<br>· 进程运行时/模块解析/系统路径：`NODE_OPTIONS`、`NODE_PATH`、`ELECTRON_RUN_AS_NODE`、`PATH`、`HOME`、`USERPROFILE`、`APPDATA`、`LOCALAPPDATA`（可加载任意模块/改写配置来源）；<br>· 可执行文件/安装根：`WORKBUDDY_APP_EXECUTABLE`、`WORKBUDDY_EXE_CANDIDATES`、`WORKBUDDY_ROOT`、`DSH_NODE_EXECUTABLE`、`DSH_RUNTIME`（可让程序启动/加载别的代码）；<br>· 代理/TLS：`HTTP_PROXY`、`HTTPS_PROXY`、`ALL_PROXY`、`NO_PROXY`、`NODE_TLS_REJECT_UNAUTHORIZED`、`NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`、`SSL_CERT_DIR`（可劫持/降级出站流量）；<br>· 上游地址覆盖：`WORKBUDDY_BILLING_BASE`、`WORKBUDDY_SEARCH_BASE`、`WORKBUDDY_MIORA_BASE`、`WORKBUDDY_LOGIN_BASE`、`WORKBUDDY_LOGIN_ORIGIN`、`CODEBUDDY_ENDPOINT`、`WORKBUDDY_BRIDGE_URL`（把带凭据/登录态的请求改发到其它主机）。<br>② **允许来自 `.env` 但启动时警告来源（`DOTENV_SENSITIVE_KEYS`，31 个）**：监听地址/局域网/本地令牌（`WORKBUDDY_HOST`/`WORKBUDDY_LAN`/`WORKBUDDY_LOCAL_TOKEN`）、凭据/密钥/存储选择（`WORKBUDDY_CREDENTIAL_KEY`、`WORKBUDDY_CLIENT_KEYS`、`CODEBUDDY_API_KEY` 等）、账号/数据/缓存/dsh 配置路径（`WORKBUDDY_AUTH_FILE`、`WORKBUDDY_DATA_DIR`、`DSH_HOME` 等）、客户端缓存/产物目录（`WORKBUDDY_EXE_HITS_CACHE`、`WORKBUDDY_ARTIFACT_DIR`）。它们不能直接执行任意代码或改写出站目标/信任链，属于产品文档化的用户配置；但 `.env` 是明文文件、可能被共享，因此启动警告 + 来源报告标注 `.env（敏感配置，已生效，进程环境变量优先）`，真实环境变量同名优先。<br>③ **迁移路径**：`formatRejectedEnvWarning()` 对每个被拒绝键给出可照做的迁移命令（PowerShell 当前会话 `$env:KEY='<值>'`、永久 `[Environment]::SetEnvironmentVariable('KEY','<值>','User')`、bash `export KEY='<值>'`，并提示删除 `.env` 对应行），绝不打印值。<br>**先红后绿**：改前新增/改写两个用例失败——`config.test.mjs` 的 `.env 分类` 在 `WORKBUDDY_LAN` 处红（`null !== '1'`），`plugin.test.mjs` 的 `readProjectEnv/apply` 在 `parsed.WORKBUDDY_LAN` 处红（`undefined !== '1'`）；实现后两用例均绿。验证：`.env` 塞 `NODE_OPTIONS/HTTP_PROXY/NODE_TLS_REJECT_UNAUTHORIZED/WORKBUDDY_BILLING_BASE/WORKBUDDY_SEARCH_BASE/WORKBUDDY_APP_EXECUTABLE` 均被拒绝且不出现在进程/桥子进程环境；`.env` 写 `WORKBUDDY_LAN=1` → `config.bridge.host=0.0.0.0`、插件桥子进程 `WORKBUDDY_HOST=0.0.0.0`、控制台同样收到 LAN；`.env` 写 `WORKBUDDY_LOCAL_TOKEN`/`WORKBUDDY_CREDENTIAL_KEY`/`WORKBUDDY_AUTH_FILE`/`WORKBUDDY_DATA_DIR` 生效但插件不写入 dsh 的 `process.env`；真实 env 的 `WORKBUDDY_BILLING_BASE=https://real.example` 仍优先。真实仓库 `.env` 复查（只输出键名）：`WORKBUDDY_LAN`、`WORKBUDDY_LOCAL_TOKEN` 现识别为「来自 .env（已生效）」，无拒绝键。`formatRejectedEnvWarning` 演示输出包含每个键的迁移命令且不含任何值。**本轮不再要求用户迁移这两个键**（旧警告的“已忽略”已修正）。<br>测试：`test:lib` 379/0、`test:plugin` 472/0/9 skipped、`test:bridge` 459/0；vendor 已同步（3 文件）；eslint 通过。 | ✅ 完成 |
| 2 | `verify-release` 向后兼容：老版本缺 `.sha256` 警告通过，新版本缺 `.sha256` 报错 | 真实发布情况：`gh release list` 显示最新已发布为 **v1.26.1（2026-12-19，只有 tgz，无 sidecar）**；SHA256 校验功能提交 `6faa15c` 在 2026-12-20，晚于 v1.26.1 → 事实边界 `CHECKSUM_REQUIRED_AFTER = '1.26.1'`（新增 `tools/dev/release-policy.mjs`，语义化版本比较；无法解析版本按新版本从严）。改动 `tools/dev/verify-release.mjs`：①`download()` 区分“明确不存在”（HTTP 404 / gh `no assets match` / not found → `err.notFound=true`）与网络故障；②sidecar 块：404 时调 `decideMissingSidecar(version, sidecarName)`，`<=1.26.1` 打印警告不增加失败数，`>1.26.1` 失败；sidecar 存在但格式错/哈希不匹配、或网络失败无法读取一律失败（不把网络错误当老版本放行）。**真实资产验证**：`node tools/dev/verify-release.mjs v1.26.1` 输出 `⚠ Release v1.26.1 属于老版本（<= v1.26.1），没有 dsh-plugin-workbuddy-1.26.1.tgz.sha256：按历史兼容仅警告放行`；其余 `README/client.js/vendor/* 与仓库不一致` 属预期（仓库 HEAD 已领先 v1.26.1），sidecar 不再卡住。单测先红后绿：新增 `verify-release 策略：老版本（<= 1.26.1）缺 sidecar 警告通过，新版本（> 1.26.1）缺 sidecar 必须报错`（覆盖 1.24.9/1.26.0/1.26.1 与 1.26.2/1.27.0/1.100.0/2.0.0/非法版本），改前模块不存在红，现通过；`test:lib` 380/0；eslint 通过。 | ✅ 完成 |
| 3 | 发版全链路本地隔离演练 + 脚本化检查（缺 sidecar 打包直接失败） | 新增/改造脚本：<br>① `tools/dev/pack-release.mjs` + `npm run pack:plugin` 改走它：同步 vendor → 真实 `npm pack` → `generateChecksum()` 生成 `<asset>.sha256` → `assertPackSidecar()` 强制检查 sidecar 存在且哈希一致（缺 sidecar 直接抛错、退出码非零）；保留 `release:checksum` 独立工具；<br>② `tools/dev/release-drill.mjs` + `npm run release:drill`（已接入 `release:check` 末尾）：全程在 `mkdtempSync('wb-release-drill-')` 隔离目录跑 7 步并逐步打印真实输出，结束清理（失败时保留沙箱）；<br>③ 新增单测 `打包门禁：缺 sidecar 时直接失败；生成后校验通过`（`test:lib` **381/0**，eslint 通过）。<br>**本次真实演练输出**（`npm run release:drill`，完整日志 `.tmp-bench/release-drill-2026-12-20.log`）：<br>1) 真实打包：`dsh-plugin-workbuddy-1.26.1.tgz`（**1,536,610 bytes / 103 files**），sidecar 生成并门禁校验通过（sha256 `dd622e8a…a3cb`）；负向门禁：去掉 sidecar 后 `缺少校验值文件：… —— 打包流程必须生成 sidecar，拒绝完成`；<br>2) 本地 HTTP 服务（127.0.0.1 随机端口）模拟 Release 下载，真实收到 `GET sidecar`、`HEAD tgz`、`GET tgz`；<br>3) 客户端同款 `fetchReleaseChecksum()` 从本地服务取 sidecar 校验一致；<br>4) 用真实 tgz 解包改造成旧版 `1.25.0` 安装目录（保留运行期 `.env`），`createPluginUpdater` 默认真实 `downloadWithCurl`/`fetchReleaseChecksum` 完成 `1.25.0 → 1.26.1`：`status=done`、`checksumVerified=true`、README 与产物一致、`.env` 保留、下载缓存清理为 0；<br>5) 健康检查：启动安装目录自带的 `vendor/bridge/workbuddy-bridge.mjs`（随机端口），`/health` 按假登录文件如实返回 `503`（`no local login credential`）；运行安装目录自带 `scripts/preflight.mjs --json`，`projectRoot` 定位到 `<install>/vendor`，`桥脚本:ok 控制台脚本:ok`；<br>6) 模拟升级失败回滚：合成 `1.26.2` 包（改 README + 最后追加 `zz-blocker/child.js`，在安装目录用同名文件 `zz-blocker` 阻塞目录创建），真实下载/校验后 apply 中途 `EEXIST` 失败：`status=failed`、`rolledBack=true`，`package.json`/README 恢复 `1.26.1`、新增文件清理、运行期 `.env` 保留；<br>7) 请求记录确认成功升级与失败升级都真实走 HTTP（含 sidecar 请求）。<br>人工记忆步骤已脚本化：打包产物+sidecar 生成/门禁在 `pack:plugin`；整个发版链路在 `release:check` 的 `release:drill`；发布后校验由 `verify-release`（含老/新版本策略）负责。 | ✅ 完成 |
| 4 | bridge 测试并行 10 次复现与隔离修复（随机端口、独立临时目录、确定性数据） | **复现（修复前，同一命令 `node --test bridge/*.test.mjs` 并行 10 份）**：**10/10 次有失败，共 34 个失败用例**（原始日志 `.tmp-bench/bridge-par-before/run-1..10.log`），主要是：① Windows 清理/收尸竞争：桥子进程未彻底退出时 `EPERM: operation not permitted, rmdir`、恢复文件还没写完/被占用时 `EBUSY`、偶发 `spawn EPERM`；② 端口与启动竞争：固定/随机区间端口撞车 `EADDRINUSE`、测试就绪条件把兜底目录误判为已就绪、启动超时；③ 真实桥竞态（测试并行后暴露）：`archiveOneLoginFile` 先算哈希后 copy、`sweepLoginArchive` 先解析出 uid 再异步等待后 copy，客户端原地覆盖文件时会把新/坏字节存到旧账号快照（表现为“旧账号存档字节不一致”和“坏 JSON 自动恢复后仍 503”）；④ 测试里残留 `console.log` 在极限并行下干扰 `node --test` 自身输出流（`Unable to deserialize cloned data`）。<br>**修复**：<br>· 新增 `tools/dev/test-cleanup.mjs`：`stopChild`（Windows `taskkill /PID /T /F` 等退出）、`removeDir`（EPERM/EBUSY/ENOTEMPTY 重试）、`readFileStable`（EBUSY 重试）、`cleanInheritedBridgeEnv`（清掉宿主 `WORKBUDDY_*`/`CODEBUDDY_*`/`DSH_*`、代理/TLS/NODE_* 环境，避免测试继承真实登录/上游覆盖）；<br>· `tools/dev/bridge-ports.mjs`：跨进程端口租约（`tmpdir()/workbuddy-test-port-leases/<port>.lock`，`wx` 原子创建、记录 pid/时间、死进程或超 10 分钟视为过期、退出释放），所有 bridge 测试改用 `reserveBridgePort()`/随机系统端口；<br>· 各 bridge 测试：独立 `mkdtemp` 临时目录 + 清理重试；登录/凭据/用量/健康/存档/DSH 目录与上游 base 隔离到临时目录/桩；`lan-mode`/`credential-recover` 启动加瞬时错误（spawn EPERM/提前退出/端口占用/`fetch failed`）有限重试；`bridge.test.mjs` 默认清单就绪条件改为校验具体模型 ID；`account-archive` 在启动扫描完整收尾（`lastSweepAt` 非空）后才写坏文件；删除 6 处调试 `console.log`。测试输入全部固定（`randomBytes` 仅作加密密钥，不影响断言结果）；<br>· 修真实桥竞态：`archiveOneLoginFile(entry, rawBytes)` 对同一份字节只读一次并同时用于哈希与写盘；`readStoredAuth`/`sweepLoginArchive` 把已解析的原始字节传给存档，避免“身份与落盘内容错配”；vendor 已同步。<br>**修后验证**：同一命令并行 10 份原始日志 `.tmp-bench/bridge-par-after3/run-1..10.log`：<br>`run1 tests=459 pass=459 fail=0`、`run2 459/459/0`、`run3 459/459/0`、`run4 459/459/0`、`run5 459/459/0`、`run6 459/459/0`、`run7 459/459/0`、`run8 459/459/0`、`run9 459/459/0`、`run10 459/459/0`（10/10 全绿、stderr 均 0 字节）。顺序 `npm run test:bridge`：**459/459 通过、0 失败**；`npm run lint` 通过；`npm run vendor:check` 通过。 | ✅ 完成 |
| 5 | 控制台页面正文为空：复现、定位与修复 | **复现**：先跑 `.tmp-bench/check-console-ui-header.mjs` 得到 `fetch /api/* total=21, 403=0` 但 `body text sample` 为空；用 `.tmp-bench/repro-console-blank.mjs` 启动真实控制台（隔离 home，沿用当前环境连接）采集 DOM/截图/控制台异常：修复前 `bodyTextLen=0`、`rootChildCount=0`、`rootHtmlLen=0`、`rootRect.h=0`，标题为 `⚠ 桥有响应但异常 · WorkBuddy 本地 API 桥`，页面抛 `Uncaught Error: Minified React error #31 ... object with keys {message,type,code}`；截图 `.tmp-bench/console-blank.png` 为纯深色空白。**定位（真实 bug，不是检查方式问题）**：本机存在令牌不一致的在跑桥时，`/api/checkin/accounts` 与 `/api/checkin?refresh=1` 透传桥 401 JSON `{error:{message,type,code}}`；`web/src/lib/api.ts` 的 `api()` 原样展开响应，`error` 保持对象；`CheckinPanel.tsx` 直接 `{checkinAccounts.error || ...}` 作为 React 子节点渲染 → React #31 卸载整棵 `#root`，控制台白屏（`innerText` 为空是真实白屏表现）。<br>**修复**：在 `web/src/lib/api.ts` 新增 `normalizeApiError()`，API 边界把对象错误转为可读字符串（优先 `message`，否则 JSON 字符串），`api()` 与 `connectRead()` 均归一化；`npm run web:build` 重新构建并同步 vendor。**先红后绿**：新增回归 `tools/dev/test-api-error-object.mjs`（桩 `/api/checkin/accounts` 401 返回对象错误），修复前等待 `#acctCheckinBox` 错误文本 8s 超时失败；修复后通过：`✓ 控制台正文正常渲染（5163 字符，root 子节点 1）`、`✓ 未出现 React #31`、`✓ 对象错误被转成可读字符串显示在签到面板`。真实进程复测：`bodyTextLen=4662`、`rootChildCount=2`、无 Uncaught 异常，截图 `.tmp-bench/console-after.png` 显示完整控制台；`npm run check:types`、`vendor:check` 通过。 | ✅ 完成 |
| 6 | 插件 status 首屏积分：持久化上次积分缓存、首屏显示并标注时间、预热完成后自动补刷 | **实现**（`dsh-plugin/lib/index.js`）：<br>① 新增 `quotaCachePath()`（`runtimeDataDir()/quota-cache.json`）、`readPersistedQuotaCache()`、`writePersistedQuotaCache()`（同目录临时文件 + `renameSync` 原子替换，失败吞掉不影响主流程）、`clearPersistedQuotaCache()`；只存 `{version,at,value,account}`（积分展示值与取得时刻/账号，不含令牌）；<br>② `apply` 初始化 `quotaCache` 时从磁盘读回并标 `persisted:true`；`snapshot()` 对 `persisted` 缓存走 stale-while-revalidate：首屏立即返回缓存值与原 `quotaAt`，同时启动 `refreshQuotaInBackground()`（与 `prewarmStatusQuota` 共用同一在途去重），成功后更新 `quotaCache` 并原子写回，`quotaAt` 更新；面板既有 8 秒轮询下一次快照自动拿到新值；`?quota=1` 仍强制同步取新值；<br>③ 保护：坏缓存 JSON 当不存在；账号不匹配的持久化缓存不在首屏显示（首次识别桥账号时即作废并删盘，`staleQuota` 路径仍同步取新账号）；桥换号、`invalidateUpstreamCaches()`、同步取分发现账号错位时清理磁盘缓存；刷新失败保留旧值与旧时间戳（不伪装成新时间）。<br>**先红后绿**：新增 `dsh-plugin/tests/plugin.test.mjs` 用例「积分缓存持久化：重启后首屏先显示上次缓存并标注时间，后台预热完成后自动补刷」——修复前在“积分缓存必须落盘到数据目录”处红；修复后绿（首屏 `<300ms` 返回旧值 111 且 `quotaAt` 保留，后台预热释放后下一次快照自动变 222、`quotaAt` 更新、磁盘写回 222；坏 JSON 正常重新取分 333；旧账号缓存不显示给新账号 B，直接取到 444）。`npm run test:plugin`：**473 通过、0 失败、9 跳过**。<br>**实测首屏带积分耗时**（`.tmp-bench/plugin-status-persist-bench.mjs`，隔离 home，先 seed 落盘，再 3 次新子进程 warm 启动，quota 上游延迟 600ms；结果 `.tmp-bench/plugin-status-persist-after-2026-12-20.json`）：samples `firstMs=73.7 / 52 / 77.9`，中位 **73.7ms**，三次首屏均 `firstQuota=true`、`firstTotal=1234`，并带上次 `firstQuotaAt`；等 700ms 后第二次快照中位 31.2ms、`quotaUpdated=true`（已补刷新值）。对比历史基线首次含积分 669.9ms。 | ✅ 完成 |
| 7 | 跨进程续传文件锁 + 定期清理（并发先红后绿） | **实现**（`dsh-plugin/lib/plugin-update.mjs`）：<br>① 新增 `acquireDownloadLock(cacheDir, {timeoutMs, pollMs})`：锁文件 `${cacheDir}.lock` 用 `openSync(...,'wx')` 原子创建，内容 `{pid,at,token}`；持有方在 `runPackageUpdate` 整个缓存生命周期（创建/清理 meta、下载、校验、安装、成功或失败清理缓存）持有锁，`finally` 中按 token 校验后释放；等待方每 75ms 轮询，遇到死 pid（`process.kill(pid,0)` 不存在）/锁龄超 15 分钟/损坏且过期锁立即回收；等待超过 10 分钟明确报“另一个更新进程正在下载同一版本，等待超时（请稍后重试）”而不是并发写；<br>② `pruneDownloadCache` 跳过仍被有效锁保护的目录（含旧式 `dl-*`），避免周期清理删掉另一个进程正在续传的缓存；<br>③ `createPluginUpdater` 启用周期清理定时器（默认 6 小时，`unref` 不拖住进程退出；测试可用 `cleanupIntervalMs` 调节，`stopCleanup()` 清理），不再只依赖“开始更新时顺手扫”。<br>**先红后绿**：新增 3 个用例——①「跨进程续传文件锁：两个进程同时下同一 URL/版本不会并发写坏缓存」：子进程各用独立插件目录、共享 stateDir，经本地 HTTP 服务（128KB 不可压缩载荷、确定性种子、分块慢发）同时更新同一 URL/版本；修复前 **`maxActiveGets=2`** 失败，修复后 **`maxActiveGets=1、totalGets=2`**、两进程均 `status=done` 且安装 `2.0.0` 字节一致、无 `.lock` 残留；②「跨进程下载锁：死进程遗留锁可回收，活锁未释放时超时报错而不是并发写」通过；③「断点续传缓存清理：周期性自动触发，不依赖开始更新；不删其它进程正在锁定的目录」修复前 3s 等待后过期目录仍在（红），修复后过期/旧式遗留目录被删、有效锁目录保留（绿）。<br>验证：`npm run test:plugin` **476 通过、0 失败、9 跳过**；eslint 通过；零新增依赖。 | ✅ 完成 |

## 8. 第四轮收尾与「可以发版了吗」自评（2026-12-20）

### 全套验证（最终实测）

- `npm run test:lib`：**381 通过 / 0 失败**
- `npm run test:plugin`：**476 通过 / 0 失败 / 9 跳过**
- `npm run test:bridge`：**459 通过 / 0 失败**（另：并行 10 份原始日志 `.tmp-bench/bridge-par-after3/run-1..10.log`，10/10 次均 `tests=459 pass=459 fail=0`，stderr 均 0 字节）
- `npm run lint`、`npm run vendor:check`、`npm run check:pack`、`npm run check:types`：通过
- `npm run verify:standalone`、`npm run verify:github`、`npm run release:drill`：本轮全部改动后复跑全部通过（日志 `.tmp-bench/release-drill-final-2026-12-20.log`；含真实打包 sidecar 门禁、本地模拟下载校验安装、健康检查、1.26.2 模拟失败自动回滚）
- 首屏积分基准（`.tmp-bench/plugin-status-persist-after-2026-12-20.json`）：持久化缓存重启后首屏带积分中位 **73.7ms**（samples 73.7 / 52 / 77.9ms），首屏均带旧值与旧 `quotaAt`；后台补刷后第二次快照中位 31.2ms 且值已更新
- 四项基准复测（`node tools/dev/bench.mjs --runs 3 --out .tmp-bench/round4-after-2026-12-20.json`，无并发负载下复跑两次取最终文件）：

  | 指标 | 上一轮复测（round3） | 本轮复测（round4） | 变化 |
  |---|---|---|---|
  | 桥启动 | 127ms | 157ms | +30ms |
  | 首 token | 174ms | 174ms | 0 |
  | 桥 TTFB 开销 | 6ms | 7ms | +1ms |
  | 流尾部转发 | 3ms | 3ms | 0 |
  | 控制台启动 | 266ms | 330ms | +64ms |
  | 控制台文档 | 25ms | 39ms | +14ms |
  | 首屏 API 并发批 | 163ms | 210ms | +47ms |

  如实记录：本轮两次独立干净复测的启动/文档类指标都高于上一轮（桥启动 157/161ms、控制台启动 330/339ms、首屏并发批 181/210ms），首 token 与流式转发持平；本轮改动只涉及存档快照字节捕获、错误归一化、缓存落盘/锁等，未定位到与启动热路径的因果，按同机环境波动对待但不掩盖差异。
- anti-slop：`dead:code` 摘要 `deadFiles=0`、`unusedExports=0`、`staleAllowlistEntries=0`；去掉 `normalizeApiError` 不必要的 `export`；`git diff --check` 干净；无新增 TODO/调试残留/冲突标记；未新增依赖、未改版本号、规则文档与用户 `.env` 未改、未 push、未发版。

### 还差什么 / 风险（只陈述，不替决定）

1. **真实发布链路尚未执行**：按规矩没有改版本号、没有 push/tag、没有 `gh release`/`npm publish`。`verify-release` 对“新版本缺 sidecar 必须报错”的路径目前由单测、本地演练与对真实已发布老资产 `v1.26.1` 验证；真正发布新 tag 后仍需对线上资产跑一次 `node tools/dev/verify-release.mjs <新tag>` 做发布后确认。
2. **旧 `.env` 迁移成本**：已有用户的 `.env` 若含 `NODE_OPTIONS`、代理/TLS、上游覆盖等危险键，现在会被拒绝并打印迁移命令（需用户自行改到进程/系统环境变量）；`WORKBUDDY_LAN`、`WORKBUDDY_LOCAL_TOKEN` 等允许来自 `.env` 但启动会明确警告来源，且 `.env` 是明文文件，接受与否需要用户知情。
3. **首屏积分缓存语义**：重启后首屏先显示上次落盘积分与旧时间戳，后台预热/补刷完成前可能短暂看到旧值；当前未给持久化文件设置最长展示期（靠时间戳标注）；界面依赖既有 8 秒轮询在下一周期拿到补刷结果，不是服务端推送；`quota-cache.json` 位于数据目录，含积分展示值与账号 id、不含令牌；写盘失败会静默退回内存缓存。
4. **跨进程下载锁边界**：锁对同一 `stateDir` 下同 URL/版本缓存生效；不同 `stateDir` 不共享缓存因此也不冲突。锁回收依赖 pid 存活判断 + 15 分钟锁龄上限；Windows 极端 pid 复用时，遗留锁可能让等待方最多等 10 分钟后明确超时失败（不会并发写坏）；周期清理默认 6 小时，`unref` 不阻止进程退出，但插件卸载路径目前没有显式调用 `stopCleanup()`（进程退出会回收）。
5. **验证环境边界**：bridge 10 次并行、回归测试与基准均在本机 Windows 实测；CI 因未 push 未验证。相关回归仅跑了新增 `test-api-error-object.mjs` 与 `api-error` 过滤用例；全量 `test:ui`/`panel:check` 未在本轮复跑，且既有 `tools/dev/test-r11-checkin-ui.mjs` 在本轮基线即存在与本次无关的旧断言漂移（`loadCheckin` 未定义/文案精确匹配差异），未纳入本轮改动。
6. 工作区原有未跟踪目录 `output/dsh-connect-stats/`、`output/tray-preview/` 本轮未改动、未提交；真实机上正在运行的用户服务（8790/8792）未被停止。

## 9. 第五轮：冻结前验收（2026-12-20）

### 1. 性能回归定性（判定标准在运行前写死）

- 对比对象：**A = 上一轮末尾 commit `aea0779`**，**B = 当前 HEAD `4e2f6b8`**；两边都从 `git archive` 导出到 `.tmp-bench/ab-A`、`.tmp-bench/ab-B` 的隔离目录，使用**同一份 `tools/dev/bench.mjs`**（已确认两 commit 间该文件无差异），每边每轮 `--runs 1`，按 `A,B,A,B,...` 交错各 **7 次**（共 14 次），每次内部仍使用 bench 自己的隔离临时 home/随机端口/打桩上游。
- 判定指标：`bridge_startup_ms`、`console_startup_ms`、`console_first_batch_ms`（重点复核）；`first_token_ms`、`stream_forward_tail_ms`、`bridge_ttfb_overhead_ms`、`console_doc_ms` 作为对照一并记录。
- 统计口径：每组 7 个样本，中位数取排序后第 4 个；离散度同时报告 min–max、**IQR（Q1–Q3，线性插值分位数：位置 `(n-1)*p`）**、MAD（中位数绝对偏差）；判据只看中位数与 IQR。
- **真回归判据（先写死）**：`|median_B - median_A| / median_A > 10%` **且** 两组的 IQR 区间 `[Q1,Q3]` **完全不重叠**（`Q3_B < Q1_A` 或 `Q3_A < Q1_B`）。两条同时满足才判“真回归”，否则判“噪声/环境波动”，不挑最好的一次充数。
- 若判真回归：用 `git bisect run` 或逐 commit 交错复测定位到具体改动并修复，修后同法复测；若判噪声：报告完整 14 个原始样本与统计量证明。

**执行结果（`.tmp-bench/ab-round4-2026-12-20.json`，顺序 `ABABABABABABAB`，每边 7 个样本）**

- 机器负载/环境：运行前 `cpu_load=16`（20 核）、空闲内存 2473MB；运行后 `cpu_load=46`、空闲内存 2559MB；固定运行着用户服务 PID 12952（8792 控制台）与 PID 46428（8790 桥），另有 8 个 node、11 个 chrome、11 个 msedge、6 个 msedgewebview2 等其他进程。全程未停止任何服务，未并发跑测试。
- 说明：两边均为 `git archive` 导出的隔离快照（不含仓库根 `.env`），因此绝对启动耗时低于上一轮在仓库目录内测得的 266/330ms；这是“快照 vs 仓库环境”的差异，不是 commit 差异。A/B 同条件对比有效。

| 指标（ms） | A `aea0779` 中位数 [Q1–Q3]（min–max，MAD） | B `4e2f6b8` 中位数 [Q1–Q3]（min–max，MAD） | 中位数差 | IQR 不重叠？ | 判定 |
|---|---|---|---|---|---|
| 桥启动 `bridge_startup_ms` | 119 [117–125.5]（113–132，6） | 120 [116.5–128]（112–129，8） | +0.8% | 否 | 噪声 |
| 首 token `first_token_ms` | 172 [171–172.5]（170–175，1） | 172 [171.5–172.5]（171–175，1） | 0% | 否 | 噪声（对照） |
| 桥 TTFB 开销 `bridge_ttfb_overhead_ms` | 5 [4–5.5]（4–7，1） | 5 [4–5.5]（4–7，1） | 0% | 否 | 噪声（对照） |
| 流尾部 `stream_forward_tail_ms` | 2 [2–3.5]（2–4，0） | 3 [2.5–3]（2–8，0） | +50%（基数 2ms） | 否 | 噪声（对照） |
| 控制台启动 `console_startup_ms` | 158 [156.5–158.5]（151–166，1） | 158 [156–161]（139–169，2） | 0% | 否 | 噪声 |
| 控制台文档 `console_doc_ms` | 27 [25.5–29.5]（24–40，2） | 30 [29–35.5]（29–44，1） | +11.1% | 否（29 > 29.5 不成立） | 噪声（对照） |
| 首屏并发批 `console_first_batch_ms` | 188 [180.5–194]（172–199，8） | 194 [178.5–197.5]（162–210，4） | +3.2% | 否 | 噪声 |

- 14 个原始样本（顺序 A1,B1,…,A7,B7）：
  - A: bridge `132,119,118,116,113,126,125`；console `151,159,156,166,158,158,157`；batch `196,178,172,199,192,188,183`；token `172,173,170,175,172,170,172`；tail `2,3,2,2,4,4,2`
  - B: bridge `112,120,128,129,119,128,114`；console `158,160,156,162,169,156,139`；batch `210,198,190,194,197,162,167`；token `175,171,173,172,171,172,172`；tail `2,8,2,3,3,3,3`
- **结论**：7 项指标全部不满足“中位数差 >10% 且 IQR 不重叠”，重点复核的桥启动（+0.8%）、控制台启动（0%）、首屏并发批（+3.2%）中位数差异都远小于噪声/环境波动；上一轮记录到的 127→157、266→330、163→210 无法在当前 HEAD 对上一轮末尾 commit 的同条件交错 A/B 中复现，**判定为环境/负载噪声，不是代码回归**；不触发 bisect 或修复，首 token/流尾对照同样持平。 | ✅ 完成 |

### 2. UI 全量验收（test:ui / panel:check / 关键页截图）

- **test:ui 全套（`npm run test:ui`，日志 `.tmp-bench/ui-full-round5.log`）**：**通过 14 / 42，失败 28**（exit 1）。失败清单：
  `test-accent-icons, test-accent-schemes, test-account-alias, test-account-order, test-action-recovery, test-active-requests, test-card-motion, test-chat-params, test-clients-panel, test-connect-panel, test-data-typography, test-model-picker-catalog, test-plugin-accounts, test-r1-linkage, test-r10-charts, test-r11-checkin-ui, test-r2-catalog, test-r3-alerts, test-r4-chat, test-r5-observability, test-r6-detail, test-r7-safety, test-r8-details, test-r9-scope, test-text-spacing, test-transitions, test-trend-week, test-ui-kit`。
- **panel:check 全套（`npm run panel:check`，日志 `.tmp-bench/panel-check-round5.log`）**：**exit 0，全部通过**（10 个带 `✔` 的验收段：面板渲染/拖拽/i18n/粘性页签/轨道过滤/余额徽标/测速/自动换号/窄宽布局/归档账号）。
- **失败归因（证据）**：控制台在 `b0e0561`（2026-11-28，`refactor(dashboard): redesign web console with React 19, layered surfaces and smooth motion`）替换了旧 `dashboard/public/index.html` 的手写 DOM/全局函数，改成 React 构建产物；但 `tools/dev/test-*.mjs` 这批改版前的旧用例没有同步更新（多数最后改动仍是 `d892fa2` 2026-10-08 或更早）。当前 React DOM 使用 `.wb-account` / `data-account`、`#cards` 等新结构，且不再暴露 `loadCheckin/loadOverview/renderChat/chatRounds/probeCtrl/loadAccounts` 等全局函数；旧用例因此超时/页面求值异常（例如 `test-account-order` 等 `#accountList .acct` 不存在、`test-r3-alerts` 调 `loadOverview` 未定义、旧选择器 `.card/.stamp/.valuerow-v/.badge/.filterchip` 匹配 0 个等）。这是**改版遗留的测试过期**，不是本轮改动导致；CI `.github/workflows/release-check.yml` 也只跑 `panel:i18n/panel:shot/panel:drag`（均包含在 panel:check 内），未跑旧 `test:ui`。
- **`test-r11-checkin-ui` 漂移专项判定：测试过期，不是行为 bug**：
  1. **规格已变**：`55e8a94 refactor: 签到改为「直接签、签完即停」，删掉控制台那条每小时检测` 后，当前 `dashboard/server.mjs` 第 863–894 行注释与实现明确“控制台不再自己定时签到，只剩①桥自己的定时器②有人调模型时顺带补签”，`/health.autoCheckin` 合并展示；当前 `CheckinPanel.tsx:222-224` 说明为“由桥定时自动执行；切换后桥侧需重启桥生效（这里不自动重启）”。旧用例期望“桥在跑：每天首次模型请求时自动签；控制台开着：启动时与每小时检查一次”属于**旧行为规格**，不是当前行为漏写。
  2. **格式/实现被改版替换**：`b0e0561` 后已签文案从 `今日已签到 · 自动（HH:MM）` 变为 `今日已签到 · 自动 (HH:MM)`（空格/半角括号差异，语义不变）；测试最后修改在 `d892fa2`（2026-10-08），早于上述两次变更；同时 React 版不再有全局 `loadCheckin()`，旧用例 `reloadData()` 直接抛 `ReferenceError: loadCheckin is not defined`。
  3. 当前代码逐项核对（`CheckinPanel.tsx:139-231`）：默认开启、开关写入 `/api/checkin/settings`、桥侧需重启说明、“上次尝试”追溯、已签/未签/读取失败/无活动分支、手动签到按钮都在；旧用例前半段对默认勾选/重启提示/上次尝试/已签不重复提醒的断言实际已通过。**结论：不直接修改旧断言凑绿，保留原文件并如实记录为过期测试；旧 `test:ui` 的 28 项红是冻结前已知测试债。**
- **关键页截图验收（新验收脚本 `.tmp-bench/accept-ui-round5.mjs`，报告 `.tmp-bench/ui-acceptance-round5.json`）**：4 关键页（总览 overview / 账号 accounts / 设置 settings / 签到 checkin）× 4 状态（正常 normal / 上游错误 upstream-error＝API 502 结构化错误 / 空数据 empty / 上游不可达 unreachable＝`/api/*` fetch reject）共 **16 项全部通过**；每项均满足 `bodyTextLen ≥ 484`、`#root` 子节点 ≥1、截图 >90KB，且 `pageErrors=0`、`consoleErrors=0`，**无白屏、浏览器 console 零报错**。
  - 截图文件（均在 `.tmp-bench/`）：`ui-round5-{overview,accounts,settings,checkin}-{normal,upstream-error,empty,unreachable}.png`，共 16 张。
  - 重点引用：正常总览 `ui-round5-overview-normal.png`（KPI/账号/套餐/积分等完整渲染）、上游错误账号页 `ui-round5-accounts-upstream-error.png`（账号空态“未找到账号快照” + 用量上限红条“上游返回 HTTP 502…”）、正常设置页 `ui-round5-settings-normal.png`（上游更新/开机自启动两块）、上游不可达签到页 `ui-round5-checkin-unreachable.png`（签到与账号签到均显示 `Failed to fetch`，页面完整无白屏）。
  - 结论：当前 React 控制台四关键页在正常与三类异常态下渲染健康；旧 `test:ui` 28 项失败属于改版后未迁移的历史测试债，未发现新的页面崩溃/白屏 bug。 | ⚠️ 部分完成（panel:check 全绿/截图 16/16；旧 test:ui 14/42，28 项过期测试债如实记录） |

### 3. 9 个 skipped 审计与处理

用 `node --test --test-reporter=tap dsh-plugin/tests/*.test.mjs` 列名，9 个 skip 全部来自两处：

| 来源 | 数量 | 原因/触发条件 | 审计结论与处理 |
|---|---|---|---|
| `dsh-plugin/tests/limit-anchors.test.mjs` | 8（client bundle 导出 1 + 锚点算法 5 + 倒计时文案 2） | 旧 `loadExports()` 直接 `require('../lib/client.js')`；该文件是 dsh 懒加载 CJS bundle，加载时必须先有 `window.__ModuleLoader__.load`，于是抛 `Cannot read properties of undefined (reading 'load')`，`T = test.skip` 把整组静默跳过 | **不是合理外部依赖，属于能修没修，且真的藏了漂移**。改为按真实宿主约定：vm 沙箱提供 `window.__ModuleLoader__` 捕获 factory，再用最小 React 桩取 `module.exports`；取消跳过后立刻暴露 5 个旧断言过期（旧测试仍用已删除的锚点 Map API `{raw,at,now,anchors}`；`fmtCountdown` 早已改为“2 分钟内显示秒”），对应当前规格 `c4f9392`（README 535 行明确“倒计时就是恢复时间−现在，锚点算法已删除”）与 `client.js:3752` 现状，已把 8 条用例改写为当前接口/文案规格（不掩盖旧接口），全部真实执行通过。 |
| `dsh-plugin/tests/workbuddy-import-flow.test.mjs`（`importSessions：真实布局…可被 DSH 原生后端发现并完整读回`） | 1 | 需要本机安装 DSH：环境变量 `DSH_NODE_EXECUTABLE`（Electron 可执行文件，且 `ELECTRON_RUN_AS_NODE=1`）+ `DSH_INSTALL_DIR`（其 `@deepseek-ai/dsh-session-persistence-jsonl/lib/index.js` 或 `app.asar` 存在）；当前机器未设置这两个变量，条件不满足主动 `t.skip` | **合理的外部条件跳过**，缺的是本机 DSH 应用安装与上述两个环境变量；同文件其余纯导入器用例全部运行通过，未把失败藏成 skip。 |

- 审计后 `npm run test:plugin`：**484 通过 / 0 失败 / 1 跳过**（总 485；原先 476 通过 / 0 失败 / 9 跳过）。`restart-console.test.mjs` 两条端到端回滚用例在 git 可用时正常执行，不在 skip 里。
- 额外发现并记录：这 8 条被 skip 的用例此前若真跑会红，但红因是**测试过期**（锚点 Map 接口删除、倒计时改秒级），不是产品回归；已按当前 README/源码规格更新。 | ✅ 完成 |

### 4. 积分缓存收尾（24 小时时限 + 相对时间 + 卸载 stopCleanup）

- **24 小时最长时限（后端 `dsh-plugin/lib/index.js`）**：新增 `QUOTA_DISPLAY_MAX_AGE_MS = 24 * 60 * 60 * 1000`。`snapshot()` 在使用 `quotaCache` 前先检查：有值且 `at` 非法或 `Date.now() - at > 24h` 时清空 `quotaCache` 并调用 `clearPersistedQuotaCache()` 删除磁盘文件，因此超过 24 小时的旧积分不再返回（`quota: null`、`quotaAt: null`），随后走冷缓存路径后台重取；24 小时内（如 3 小时前）仍先返回旧值与原 `quotaAt`，并由后台补刷更新。
- **相对时间与加载中（插件面板 `dsh-plugin/lib/client.js`）**：新增并导出 `fmtQuotaAge(ts, en)`（`刚刚 / N 分钟前 / N 小时前 / N 天前`，英文 `just now / Nm ago / Nh ago / Nd ago`）；`QuotaCard` 对旧宿主兜底：`quotaAt` 超过 24 小时时忽略 `status.quota`；无积分且无错误/未登录时显示 `积分加载中…`（大数字显示 `…`），套餐行把 `更新于 HH:MM` 改为相对时间（如 `更新于 3 小时前`，英文 `updated 3h ago`）；翻译表补 `'积分加载中…': 'Loading credits…'`。
- **卸载路径显式停定时器**：`dsh-plugin/lib/index.js` 在 `createPluginUpdater(...)` 后注册 `ctx.effect(() => () => { pluginUpdate.stopCleanup?.(); }, 'workbuddy.plugin-update-cleanup')`；卸载时显式清理周期清理定时器。
- **先红后绿**：
  - 新增 `plugin.test.mjs` 用例「积分缓存 24 小时最长时限…」：改前首屏返回旧值 111 红；改后绿（25 小时旧缓存首屏 `<300ms` 返回 `quota:null/quotaAt:null` 且磁盘文件被删、后台重取后第二次快照 222；3 小时前缓存首屏返回 333 + 原 `quotaAt`、补刷后自动变 444）。
  - 新增 `plugin.test.mjs` 用例「插件卸载路径显式注册并调用 plugin-update 定时清理 disposer」：改前找不到 `workbuddy.plugin-update-cleanup` disposer 红；改后绿（注册存在、调用幂等不抛错）。
  - 新增 `plugin-update.test.mjs` 用例「周期清理定时器可由 stopCleanup 停掉：插件卸载后不再触发清理」：25ms 周期先成功清理过期目录，`stopCleanup()` 后再造过期目录等待 150ms（≥6 个周期）仍在，证明定时器已清掉、不再触发清理。
  - `limit-anchors.test.mjs` 增加 `fmtQuotaAge` 中英相对时间断言。
- 验证：`npm run test:plugin` **488 通过 / 0 失败 / 1 跳过**（总 489）；`npm run panel:i18n` 全部通过；eslint 通过。 | ✅ 完成 |

### 5. 跨进程下载锁 pid 复用防护（启动标识 + 心跳）

- **锁文件字段（`dsh-plugin/lib/plugin-update.mjs`）**：由 `{pid, at, token}` 升级为 `{pid, startedAt, heartbeatAt, at, token}`：`pid` 持有者进程号；`startedAt = Math.round(Date.now() - process.uptime()*1000)` 本进程启动标识（模块加载时固定）；`heartbeatAt` 心跳时间；保留 `at` 兼容旧锁文件解析；`token` 每次获取随机。
- **持有者判定（不只看 pid 是否存在）**：`lockRecord()` 在以下任一情况判失效并回收：① `heartbeatAt`（旧锁回退 `at`）超过 **60 秒**未更新；② pid 不存在；③ pid 与当前进程相同但 `startedAt` 与当前进程启动标识不同（同 pid 新旧进程/启动标识不匹配）。清理逻辑 `isDownloadCacheLocked()` 共用同一判定，心跳过期的锁不再保护缓存目录。
- **心跳刷新**：持锁期间每 **15 秒**刷新一次心跳（`heartbeatMs` 可测试覆盖；定时器 `unref` 不拖住进程）；刷新前先校验锁内 token 仍是自己的，若锁已被回收换主则停止心跳、绝不覆盖别人的锁；`release()` 先停心跳再按 token 校验删除。
- **测试（`dsh-plugin/tests/plugin-update.test.mjs`）**：新增「跨进程下载锁：pid 存活但心跳过期（pid 被复用）可回收且更新不写坏缓存；持有中心跳持续刷新」：
  1. 预置 `pid=process.pid`（活进程）、`startedAt` 为旧启动标识、`heartbeatAt=now-61s` 的锁；`acquireDownloadLock` 在 `<250ms` 内回收成功；校验新锁含 `pid/startedAt/heartbeatAt/token`；等待 90ms（heartbeatMs=30）后 `heartbeatAt` 增大；正常持有期间第二个等待者在 80ms 超时被拒（仍串行）；
  2. 在真实更新器目标缓存目录预置同款“活 pid + 过期心跳”旧锁，运行 `createPluginUpdater` 完成 1.0.0→2.0.0 更新：`status=done`、安装内容一致、无 `.lock` 残留（证明能回收且不写坏缓存）；
  3. 既有「跨进程续传文件锁」仍通过：`maxActiveGets=1、totalGets=2` 不退化；「死进程遗留锁可回收」也通过。
- 验证：`npm run test:plugin` **489 通过 / 0 失败 / 1 跳过**（总 490）；eslint 通过；零新增依赖。 | ✅ 完成 |

### 6. `.env` 只读迁移自检（doctor --env）

- **实现**：`lib/env-file.mjs` 新增 `checkProjectEnv(projectRoot)`：复用 `readProjectEnvReport` 与 `formatRejectedEnvWarning`，只返回 `{ ok, clean, file, exists, rejected, warning }`，只含被拒绝键名与迁移命令、**不包含任何值**。`tools/doctor.mjs` 新增 `--env`（兼容 `--env-check` / `--env-only`）模式，在 `diagnose()` 之前直接返回，不连桥、不读凭据、不改文件；支持 `--root <dir>` 指定要检查的项目根（默认仓库根）与 `--json`；人类可读输出逐键列出迁移命令（PowerShell 当前会话 / `[Environment]::SetEnvironmentVariable(...,'User')` / bash export），干净时明确打印「干净：.env 中没有会被拒绝的危险键」；退出码 **0=干净、1=有会被拒绝的危险键**。
- **先红后绿**：新增 `lib/env-doctor.test.mjs` 3 个用例——改前 `node tools/doctor.mjs --env` 被当作普通 doctor 跑完整诊断并连了真实桥，红；改后绿：
  1. 无危险键（含允许来自 `.env` 的 `WORKBUDDY_LAN` / `WORKBUDDY_LOCAL_TOKEN`）→ JSON `ok:true, clean:true, rejected:[]`、人类输出含「干净」、退出码 0、输出不含令牌值、`.env` 字节未变；
  2. 危险键 `NODE_OPTIONS` / `HTTP_PROXY` / `WORKBUDDY_BILLING_BASE`（同时混有允许的 `WORKBUDDY_LAN`）→ JSON/人类输出列出这三个键及各自迁移命令、`WORKBUDDY_LAN` 不在拒绝清单、退出码 1、所有值（`--require...` / `http://user:pass@...` / `https://evil-billing...` / `1`）都不出现在输出中、`.env` 字节未变；
  3. 没有 `.env` 文件 → 明确报干净、退出码 0、JSON `exists:false`。
- **真实仓库自检**：`node tools/doctor.mjs --env` 对当前 `.env` 输出「干净：.env 中没有会被拒绝的危险键（值不会显示，也不会改文件）。」退出码 0。
- 验证：`npm run test:lib` **384 通过 / 0 失败**（新增 3 条）；`vendor:check` 通过（`lib/env-file.mjs` 已同步 vendor）；eslint 通过。 | ✅ 完成 |

### 7. 冻结清单（只写清单，本轮不执行其中任何发版动作）

#### 7.1 自 `v1.26.1` 以来的规模

- 基准：`v1.26.1` = commit `149c6c8`（annotated tag 对象 `475598c`，2026-12-19 13:15:42 +0800）。
- `git rev-list --count v1.26.1..HEAD`：**48 个提交**（截至本节写入时的 HEAD `75d8747`；包含本次冻结验收的 7 个提交；不含本节自身提交）。
- `git diff --shortstat v1.26.1..HEAD`：**188 files changed, 17257 insertions(+), 6005 deletions(-)**（含本轮新增测试、文档、截图与 `fix_plan.md`；实际发版前以当时 `git diff --shortstat v1.26.1..HEAD` 复核为准）。

#### 7.2 面向用户的更新说明草稿（按用户能感知的变化分组，非内部术语版）

> **更新亮点（v1.26.1 之后）**
>
> **更安全、配置更透明**
> - `.env` 中会执行代码或劫持网络流量的配置项（如 `NODE_OPTIONS`、代理/TLS、上游地址覆盖）不再生效，启动时会指出涉及哪些键并给出迁移到系统环境变量的命令（不显示具体值）；`WORKBUDDY_LAN`、本地令牌等正常配置仍可从 `.env` 生效，但会明确提醒来源。
> - 新增只读自检：`node tools/doctor.mjs --env` 可随时检查 `.env` 是否有会被拒绝的项及迁移命令，无危险项时明确提示“干净”，不改文件、不显示值。
> - 阻止浏览器跨站页面借用本地控制台接口触发上游操作；控制台遇到上游/桥返回错误对象时不再整页白屏，而是显示可读错误。
>
> **更新与发布更稳**
> - 插件更新下载支持断点续传与按 URL/版本隔离缓存，坏包不再被复用；两个更新进程同时下载同一版本会串行等待，不会互相踩坏文件；过期的下载缓存会定期清理。
> - 更新安装带 SHA256 校验与失败自动回滚（旧版 1.26.1 缺少校验文件时按历史兼容警告放行；后续版本缺校验文件会直接拒绝）。
> - 发布产物新增 `.sha256` 校验文件，打包阶段强制校验；发布后可用 `verify-release` 一键核对线上资产。
>
> **面板与积分体验**
> - 面板首屏积分先用上次缓存值并标注“几分钟前/几小时前”，后台自动补刷；超过 24 小时的旧积分不再显示旧数字，改为“加载中”；切换账号不会显示上一账号的积分。
> - 积分卡与右栏的限流倒计时更直观（2 分钟内按秒显示、到点自动消失）；签到说明与触发路径、每日自动签到状态如实展示；普通刷新签到不再反复打上游，只有显式刷新/手动签到才请求最新状态。
> - 模型上下文/输出预算可共享设置，多个页面/账号体验更一致；对话导入、账号排序/隐藏/别名、健康检查与自动切号等交互细节补齐。
>
> **启动与加载更快**
> - 桥/控制台/导入/模型页多项冷启动与重复读取优化；插件冷启动积分改为后台预热，首屏不再等慢上游；`/api/checkin` 普通读取走缓存减少上游调用。
>
> **兼容性修复**
> - 识别新版 WorkBuddy 的 `WorkBuddy-app.exe` 与 `versions` 目录布局，修复密钥获取失败；账号归档/恢复与凭据续期在换号、文件被改写时更稳。

#### 7.3 发版时要执行的确切命令序列（在仓库根 `e:\workbuddy-to-dsh`，PowerShell）

> 说明：把 `<X.Y.Z>` 换成要发布的版本号（如 `1.26.2` 或 `1.27.0`，由发布者决定）；本轮不改版本号、不执行。`test:ui` 当前有 28 项改版前过期用例（见第 2 节），发版前必须由维护者决定修复/迁移或明确豁免，不能假装全绿。

```powershell
# 1) 冻结门禁（必须全绿；release:check 已含 vendor:check/check:pack/check:types/lint/三套测试/verify:standalone/verify:github/release:drill）
npm run release:check
npm run panel:check
node --test lib/env-doctor.test.mjs
node tools/doctor.mjs --env
# 旧 test:ui 仅在 28 项过期测试债处理完后才可要求 exit 0；当前为 14/42，勿把失败当通过
# npm run test:ui

# 2) 版本与文档落盘（5 处版本号 + CHANGELOG [Unreleased] 转版本条目；UI 变更重出截图）
#    5 处：package.json、dsh-plugin/package.json、docs/openapi.yaml(info.version)、
#         README.md 的 tgz 文件名、package-lock.json 的 version 与 packages[""].version
#    以及 CHANGELOG.md；截图：docs/screenshot*.png / docs/plugin-panel*.png / docs/review-rail/*.png
git status --short
git diff --check
git add package.json dsh-plugin/package.json docs/openapi.yaml README.md package-lock.json CHANGELOG.md docs/
git commit -m "release: v<X.Y.Z>"

# 3) 真实打包（同步 vendor → npm pack → 生成 .sha256 → 门禁校验；缺 sidecar 自动失败）
npm run pack:plugin
# 产物：dsh-plugin/dsh-plugin-workbuddy-<X.Y.Z>.tgz 与同名 .tgz.sha256
Get-FileHash "dsh-plugin/dsh-plugin-workbuddy-<X.Y.Z>.tgz" -Algorithm SHA256

# 4) 打 tag、推送并创建 GitHub Release（同时上传 tgz 与 sidecar 两个资产）
git tag v<X.Y.Z>
git push origin main
git push origin v<X.Y.Z>
gh release create v<X.Y.Z> "dsh-plugin/dsh-plugin-workbuddy-<X.Y.Z>.tgz" "dsh-plugin/dsh-plugin-workbuddy-<X.Y.Z>.tgz.sha256" --repo Ianzhyh/workbuddy-to-dsh --title "v<X.Y.Z>" --notes-file ".tmp-release-notes-v<X.Y.Z>.md"
# 若还要发 npm 根包（仅维护者决定时执行；内部会先跑 release:check）：
# npm run publish:npm
```

#### 7.4 发布后对线上资产跑 verify-release 的步骤

```powershell
# 先确认 GitHub Release 不是 draft/prerelease（verify-release 会先读 isDraft/isPrerelease）
gh release view v<X.Y.Z> --repo Ianzhyh/workbuddy-to-dsh --json tagName,isDraft,isPrerelease,assets

# 本机有中间证书时带上合并 CA（与 git push 同一份）；强制重下加 --refresh
$env:NODE_EXTRA_CA_CERTS = 'E:/tmp/combined-ca.pem'
node tools/dev/verify-release.mjs v<X.Y.Z> --refresh
# 或 npm run verify:release -- v<X.Y.Z> --refresh
```

- 必须验证通过的内容：Release 存在且非 draft/prerelease、资产 `dsh-plugin-workbuddy-<X.Y.Z>.tgz` 与 `.sha256` 都能下载、sidecar 哈希与下载的 tgz 一致（新版本 >1.26.1 缺 sidecar 会报错，不会按老版本放行）、包内 README/client.js/vendor 与仓库当前版本逐字节一致（若预期不一致说明 tag 打错或仓库没推送干净，应停下排查）。
- 同时建议循环验证最近两个 minor 版本：`node tools/dev/verify-release.mjs v<上一个版本>`（老版本缺 sidecar 只警告，其余仍按 fail-closed）。

#### 7.5 出问题时的回滚路径

1. **还没推送/只打了 tag 但发现门禁失败**：本地 `git tag -d v<X.Y.Z>`，修复后重新跑 7.3；未推送前不要推。
2. **GitHub Release 已创建但发现严重问题（阻断更新渠道）**：保留旧版 `v1.26.1` Release 资产不动；把有问题的 Release 下架或删除并清理 tag，使 `releases/latest` 回到上一个可用版本（仅维护者确认后执行）：
   ```powershell
   gh release edit v<X.Y.Z> --repo Ianzhyh/workbuddy-to-dsh --draft
   # 或彻底删除（会同时删远端 tag，本地 tag 另行删除）：
   # gh release delete v<X.Y.Z> --repo Ianzhyh/workbuddy-to-dsh --cleanup-tag --yes
   # git tag -d v<X.Y.Z>
   ```
3. **已经安装新版本的客户端**：
   - 插件更新安装失败会自动回滚（`rollbackManifest`，历史记录如实写 `rolled-back`）；手动回滚走 dsh「WorkBuddy 面板 → 更新记录 → 回滚到上一版本」（备份在 `<WORKBUDDY_DATA_DIR>/plugin-updates/backups/<jobId>/manifest.json`，成功更新后也保留可手动回滚记录；版本不匹配/工作区有未提交改动会被拒绝，不会硬回滚）。
   - 若插件已经无法加载：从 GitHub Release 下载上一个可用 `dsh-plugin-workbuddy-1.26.1.tgz`（`gh release download v1.26.1 --repo Ianzhyh/workbuddy-to-dsh --pattern "dsh-plugin-workbuddy-1.26.1.tgz"`）重新安装，或让用户安装 `v1.26.1` 标签的 GitHub 直装。
   - 控制台/源码自更新失败：设置页「更新记录 → 回滚到上一版本」或 `tools/restart-console.mjs` 的回滚路径；不要在有本地未提交改动时强制回滚。
4. **npm 根包已发布且有问题**：优先 `npm deprecate workbuddy-to-dsh@<X.Y.Z> "<原因>"` 提示用户回退；必要时按 npm 政策在 72 小时内 `npm unpublish workbuddy-to-dsh@<X.Y.Z> --force`（仅维护者决定执行），并把 GitHub Release 回退到上一个可用版本。
5. **数据/配置回滚**：本轮未改用户 `.env`、凭据与状态格式；如新版本首次启动触发 `.env` 拒绝键警告，按 `node tools/doctor.mjs --env` 给出的迁移命令把值搬到系统环境变量即可，无需回滚数据文件。

**冻结状态声明（待最终验证后复核）**：当前 HEAD 版本号仍为 `1.26.1`，未 push/未发版；冻结所需代码、sidecar 门禁、离线/在线校验策略、doctor 自检、测试与自评记录已具备；唯一公开未闭合的已知测试债是旧 `test:ui` 28 项（改版前 DOM/全局函数过期，详见第 2 节）。 | ✅ 清单完成（未执行） |

### 8. 最终验证数字与冻结自评（2026-12-20）

#### 8.1 最终验证

| 检查 | 结果 |
|---|---|
| 开工基线（本轮修改前单独顺序跑） | `test:lib` 381/0；`test:plugin` 476 通过 / 0 失败 / 9 跳过；`test:bridge` 459/0（注：首次三套并行时 `consoleLifecycle` 因临时目录 EPERM 闪失败 1 次，单独重跑与基线一致） |
| `npm run test:lib`（最终） | **384 通过 / 0 失败 / 0 跳过**（+3 条 doctor --env 测试） |
| `npm run test:plugin`（最终） | **489 通过 / 0 失败 / 1 跳过**（总 490；新增 24h/卸载/心跳/stopCleanup/相对时间等用例，解除 8 个无效 skip） |
| `npm run test:bridge`（最终） | **459 通过 / 0 失败 / 0 跳过**（耗时 112s） |
| `npm run lint` | 通过（exit 0） |
| `npm run vendor:check` | 通过（60 文件一致，2756 KB） |
| `npm run check:pack` | 通过（入口 4，递归检查 71 个本地文件，白名单 65 条） |
| `npm run check:types` | 通过（exit 0） |
| `npm run verify:standalone` | 通过（exit 0，日志 `.tmp-bench/final-standalone.log`：独立分发包演练全部通过） |
| `npm run verify:github` | 通过（exit 0，日志 `.tmp-bench/final-github.log`：github 直装 + tgz 两种形态全部通过） |
| `npm run release:drill` | 通过（exit 0，日志 `.tmp-bench/final-release-drill.log`：真实打包 sidecar 门禁、本地下载校验安装健康检查、1.26.2 失败自动回滚全部通过） |
| `npm run panel:check` | 通过（exit 0，日志 `.tmp-bench/final-panel-check.log`；顺带把面板/轨道截图刷新到 `docs/plugin-panel*.png`、`docs/review-rail/*.png` 共 14 张，仅截图产物更新） |
| `npm run test:ui` | **exit 1，通过 14 / 42，失败 28**（日志 `.tmp-bench/final-test-ui.log`，与第 2 节基线完全同一批 28 个改版前过期用例，无新增失败；未通过项见 8.2） |
| `node tools/doctor.mjs --env`（真实 `.env`） | 干净，exit 0，不打印值、不改文件 |
| 基准 A/B（`aea0779` vs `4e2f6b8`，7+7 次交错） | 7 项指标全部判定为噪声（详见第 1 节，原始样本 `.tmp-bench/ab-round4-2026-12-20.json`） |
| 关键页截图验收 | 4 页 × 4 态 16/16 通过，无白屏、page/console 错误均为 0（详见第 2 节，`.tmp-bench/ui-round5-*.png`、`ui-acceptance-round5.json`） |
| anti-slop | `dead:code`：`deadFiles=0`、`unusedExports=0`、`staleAllowlistEntries=0`（internalOnlyExports 64 / testOrDocOnlyExports 125 为既有候选，无新增可证明死代码，日志 `.tmp-bench/final-dead-code.log`）；`git diff --check` 干净；无新增 TODO/调试残留/冲突标记；未新增依赖；未改版本号（1.26.1）、未 push/发版、未改规则文档与用户 `.env`；工作区原有未跟踪目录 `output/dsh-connect-stats/`、`output/tray-preview/` 未动；用户服务 8790/8792 未被停止。 |

#### 8.2 冻结自评（只回答三件事）

1. **还有什么没验证**
   - 真实发布链路完全未执行：未改版本号、未 push/tag、未创建 GitHub Release、未 npm publish，因此 `verify-release` 对“新发布版本（>1.26.1）必须有 sidecar”的实际线上资产验证尚未发生（目前只有单测、本地 `release:drill` 与真实老资产 `v1.26.1` 验证）。
   - 未 push 导致 GitHub Actions CI（Windows 主门禁 + ubuntu/macos 矩阵 + Docker build）未运行。
   - `test:ui` 未全绿：14/42 通过，28 项为 `b0e0561` React 改版后未迁移的旧 DOM/全局函数测试（含 r11，已逐条定性为测试过期而非行为 bug）；这些旧用例覆盖的其他页面/交互未全部按新 DOM 重新验证（仅以 4 关键页 × 4 态截图 + 新增回归补验）。
   - `workbuddy-import-flow` 中依赖真实 DSH 安装的原生后端交叉验证仍跳过（缺 `DSH_NODE_EXECUTABLE`、`DSH_INSTALL_DIR` 及 `ELECTRON_RUN_AS_NODE=1` 外部条件）；本地 mock/纯导入测试全通过。
   - 性能只做了上一轮末尾 commit 与当前 HEAD 的 A/B（判噪声）；未做长时间/其他机器的绝对性能承诺，也未对 A/B 隔离快照与仓库内 `.env` 环境导致绝对数差异做进一步归因（不影响 A/B 同条件结论）。

2. **风险在哪**
   - 最大风险是 `test:ui` 28 项过期测试债：它们不是“没功能”，而是旧测试测不到当前 React 控制台，意味着后续 UI 改动缺乏这 28 项旧覆盖，也可能让人误以为 UI 回归门禁全绿（实际 CI 并未运行 `test:ui`）。
   - 旧用户 `.env` 若含 `NODE_OPTIONS`/代理/TLS/上游覆盖等危险键会被静默拒绝并警告，需要用户按 `doctor --env` 的迁移命令搬到系统环境变量；`WORKBUDDY_LAN`/本地令牌等允许来自 `.env` 但明文存放并每次启动警告。
   - 积分缓存语义：24 小时内仍可能先显示旧值（带相对时间），后台补刷完成后下一轮轮询才更新；`quota-cache.json` 含积分值与账号 id（不含令牌）；超过 24 小时变成加载中并重新取分。
   - 跨进程下载锁依赖心跳（15s 刷新/60s 失效）与 pid 存活/启动标识判断；极端系统时钟跳变或长于 60s 的事件循环阻塞可能让其他进程误回收锁（最坏重新下载，不会并发写坏已完成的包，但可能重复工作）；仅对同 `stateDir` 同 URL/版本生效。
   - 发布仍是人工多步骤（5 处版本号 + CHANGELOG + 截图 + `pack:plugin` + tag/push + `gh release create` 上传 tgz 与 `.sha256`），漏传 sidecar 或旧 Release 被删会影响更新/回滚；回滚依赖保留上一版 GitHub Release 资产与插件自动/手动备份记录。
   - 旧 `docs/plugin-panel*.png` / `docs/review-rail/*.png` 截图由 `panel:check` 重新生成，本次已同步为当前渲染产物；仍存在“截图不在门禁、只靠手动刷新”的维护风险。

3. **冻结状态是否成立**
   - **按你给出的最终验证条件（所有列出的检查全部通过）严格判定：不成立**——唯一未通过项是 `test:ui`（14/42，28 项改版前过期测试债），其余测试、静态检查、安装/发版演练、doctor、关键页截图、A/B 定性、anti-slop 均通过。
   - **代码与交付物层面**：7 项冻结前收尾工作已逐项提交、证据落盘、工作区除既有未跟踪目录外干净，产品改动已完成且无已知新 bug；是否接受旧 `test:ui` 测试债并冻结发版，由你决定，我不替你决定。

## 10. 检测更新失败与结果提示消失修复（2026-12-20 追加）

- **复现**：本机 `github.com` 被 hosts 指向 `127.0.0.1`（Steam++ 加速器监听 443，当前不稳定），直接执行原检测命令等价请求 `curl.exe -fsSL --max-time 20 --ssl-no-revoke -H "User-Agent: workbuddy-dashboard-upstream-watch" https://github.com/Ianzhyh/workbuddy-to-dsh/commits/main.atom` 实测返回 `curl: (28) Operation timed out after 20008 milliseconds with 0 bytes received`（与用户截图一致）；同一网络下多次请求有时 6–11 秒成功、有时 502/超时。原实现只尝试一次 curl（20s），失败把原始 `curl exit 28...` 直接塞进托盘弹窗；同时托盘「正在检测更新/正在更新/后台更新已开始/更新完成」等提示是 `Show-Toast`（2.8 秒自动消失），网页设置页检查结果只走 `FloatingToast`（3.2 秒消失），用户看不到持久结果。
- **修复**：
  1. **`dashboard/upstream-watch.mjs`**：检测请求改为 curl 最多 2 次尝试（每次 `--max-time 12`，仅超时/连接类瞬时错误重试）；仍失败则用 `git ls-remote origin refs/heads/main` 兜底判断是否有新 sha（10s 超时，拿不到提交列表时给合成提交说明）；新增 `formatUpstreamFetchError()` 把 timeout/TLS/DNS/缺 curl 转成可读中文提示且不含原始 `curl exit ...`（原始错误仍写服务端日志），`isRetryableFetchError()` 与 `parseLsRemoteMain()` 纯函数可测。上游检查最长约 12×2+10=34s。
  2. **控制台设置页 `web/src/components/panels/SettingsPanel.tsx`**：`handleCheck` 超时 35s→45s；检查成功/失败都在页面内写入持久 `updateNote`（新增 `id="settingsUpdateNote"`，显示「检查完成：当前已是最新版本。」/「检查完成：发现上游新提交…」/「检查更新失败：…」），即使 3.2 秒轻提示消失，结果仍留在设置卡片里。
  3. **Windows 托盘 `tools/tray-manager.ps1`**：`WbToastForm`/`Show-Toast` 支持自定义停留时长；「正在检测更新」提示保持 45s、「正在更新」保持 60s，结果到达时 `Hide-Toast` 后弹持久 `Show-Dialog`；检测失败/更新失败弹窗按钮改为「重试 / 知道了」（点重试直接重新执行）；更新开始/完成/已是最新也改为持久弹窗，不再只闪 2.8s toast；检测子进程超时 50s→70s。`tools/tray-actions.mjs` check-update 的 fetch 超时 45s→55s。PowerShell 语法解析 0 错误。
- **先红后绿**：
  - `lib/upstream-watch.test.mjs` 新增 3 条（错误友好化不泄漏 `curl exit 28`、重试分类、ls-remote 解析）：实现前导入新函数即红；实现后通过（该文件 6/6）。
  - 新增 UI 回归 `tools/dev/test-settings-check-persistent.mjs`（设置页点击立即检查，等待 3.8 秒后持久提示仍在）：修复前 `等待超时：检查结果显示在持久提示区` 红；`npm run web:build` 后绿（输出 `✓ 3.8 秒后检查结果仍在页面保留：检查完成：当前已是最新版本。`、`✓ 页面无未捕获错误`）。
  - 实测 `node tools/check-upstream.mjs`：1 次请求成功（998ms，exit 2 提示发现 8 个上游新提交，中文说明正常）；网络不可用时超时提示已收敛为「检查更新超时：多次尝试仍连不上 GitHub…稍后重试；本地功能不受影响」。
- **验证**：`npm run test:lib` **387 通过 / 0 失败**；`npm run test:plugin` **489 通过 / 0 失败 / 1 跳过**；`npm run lint`、`vendor:check`、`check:types` 通过；`dashboard/public/index.html` 与 `dsh-plugin/vendor/dashboard/{public/index.html,upstream-watch.mjs}` 已同步。运行中的旧托盘/控制台进程需重启后才会加载本次修复（本轮未停止用户服务）。 | ✅ 完成 |

## 11. 上游新提交弹窗/设置页：显示真实差额与完整列表（超过上限截断）

- **问题复现**：截图弹窗只显示 1 条提交（`UpstreamUpdateModal` 只渲染 `info.commit`，完全没用 `/api/upstream-commits` 已返回的 `commits` 数组）；设置页 `SettingsPanel` 同样只映射/展示 `commit` 单条。另核对本机：`HEAD=8af0f7e`，`origin/main=d7194317`，`git merge-base --is-ancestor origin/main HEAD` 为真、`git rev-list --count HEAD..origin/main = 0`（本地 49 个提交领先，0 落后），但 `.upstream-state.json` 基准是旧的 `6b990e54`，导致仍误报 8 个「新提交」；`previewSelfUpdate` 对“本地领先”也返回 `upToDate:false` 且 `commits:[]`，所以预览不显示、只剩单条弹窗。
- **修复**：
  1. `lib/self-update.mjs` `previewSelfUpdate()`：本地 HEAD 已包含远端（相同或远端是 HEAD 祖先）→ `upToDate:true`、无落后提交；本地与上游分叉仍如实用 `HEAD..FETCH_HEAD` 列出上游领先提交与 `shortstat`，只把 `canFastForward` 标 false（不再因分叉把列表吞成空）。
  2. `web/src/lib/upstream.ts`：`UpstreamStatus` 增加 `commits` / `commitsTruncated`；新增 `UPSTREAM_COMMIT_LIMIT = 10` 与预览提交归一化函数。
  3. `UpstreamUpdateModal.tsx`：标题/正文显示「发现 N 个新提交」（上游只返回一页时显示「至少 N 个」）；逐条列出提交（最多 10 条，超出显示「仅显示最近 10 个，还有 X 个未显示（共 N 个）」）；若预览确认本地已包含上游最新提交，标题改为「已包含上游最新提交」、说明落后 0 个、不再展示一键更新，并自动 POST `/api/upstream-commits/ack` 推进检测基准（弹窗仍留在屏幕上等点「知道了」，不自动消失）。
  4. `SettingsPanel.tsx`：保存/展示 `commits` 与 `commitsTruncated`；状态卡明确显示「上游比本地多 N 个提交（落后 N 个）」（本地已包含时显示落后 0 个）并列出提交（同样上限 10 条，超出显示未显示数量与总差额）；检查成功的持久 `settingsUpdateNote` 在预览返回后更新为精确差额（不随 3.2s 轻提示消失）。
- **补充说明（“怎么没几秒就消失了”）**：上一轮 22:05 提交 `8af0f7e` 已把托盘进度/更新结果改为持久弹窗、设置页结果改为持久 `settingsUpdateNote`；但本机仍在运行 21:54 启动的旧控制台/托盘进程（`dashboard server.mjs` PID 17168、`tray-manager.ps1` PID 30644，早于修复提交），旧进程内存里仍是旧逻辑，需要重启后生效。本轮新弹窗/新结果本身都不自动关闭，只有点关闭/知道了/稍后再说才消失。
- **先红后绿**：
  - `lib/self-update.test.mjs` 新增「本地领先…分叉时仍列出上游领先提交」：改前 `upToDate` 为 false 红；改后 8/8 通过。
  - 新增 UI 回归 `tools/dev/test-upstream-commit-list.mjs`：改前等待“标题显示 12 个提交”超时红；改后全通过——标题 `发现 12 个新提交`、弹窗内 10 条 `data-upstream-commit`、提示 `还有 2 个未显示`、本地已包含时显示 `本地已包含上游最新提交` 且不误报、设置页显示 `12 个提交（落后 12 个）`。
  - `tools/dev/test-settings-check-persistent.mjs` 仍通过；`npm run web:build` 同步 `dashboard/public/index.html` 与 vendor。 | ✅ 完成 |

## 12. “profile bundles 缺失 3 个”红条：DSH Desktop 0.3 打包布局识别修复

- **这是什么/复现**：截图里诊断报 `profile bundles 9 个，缺失 3 个（其中 1 个是可选实验 bundle）· DSH 0.1.0-rc.6`，列了 `@deepseek-ai/dsh-desktop-host`、`@deepseek-ai/dsh-client-ui-connectors` 和实验包 `@deepseek-ai/dsh-experimental-plugin-market-bundle`。实际核对本机：
  - 真正的 DSH Desktop 是 `E:\harness`（`resources/app.asar` 根包 `@deepseek-ai/dsh-desktop` 版本 **0.3.0-rc.4**，内置 `dsh/package.json` 版本 **0.3.0-rc.4**），其 `resources/runtime` 在磁盘上是**空目录**，真正的运行时与 `app.asar` 里的 `dsh/node_modules/@deepseek-ai/` 下，逐项搜索确认 `dsh-desktop-host`、`dsh-client-ui-connectors`、`dsh-experimental-plugin-market-bundle` 都在（不是真缺）。
  - 旧便携安装 `C:\Users\Ian\DeepSeek-Harness\runtime` 是 0.1.0-rc.6；`lib/find-dsh.mjs` 的 `looksLikeDshRuntime()` 只认 `primary-runtime/runtime.json` 或 `runtime/node_modules/@deepseek-ai/dsh/package.json`，把 `E:\harness\resources\runtime`（空目录）判为假，于是回退选中了旧的 0.1.0-rc.6，诊断拿旧运行时对照新 profile 声明的 bundles，得出 3 个“缺失”误报（全绿应为 9/9）。
- **修复**：
  - `lib/find-dsh.mjs`：`looksLikeDshRuntime()` 增加 DSH Desktop 0.3+ 打包布局识别——若候选目录同级的 `resources/app.asar` 头部索引里有 `dsh/node_modules` 或 `dsh/package.json`，即判定为有效 runtime（只读 8+headerSize 字节索引头，带 mtime+size 缓存，不引入依赖，不解包）；新增导出 `readPackedDshVersion()` 从 `app.asar/dsh/package.json` 读版本。普通不含 dsh 的 Electron `app.asar` 不误判。
  - `config.mjs` `dshDesktopVersion()`：磁盘清单/独立包读不到时，回退读打包 asar 里的版本，避免继续显示旧的 0.1.0-rc.6。
- **先红后绿**：`lib/find-dsh.test.mjs` 新增「DSH Desktop 0.3 打包布局…」用例（构造空 `resources/runtime` + 含 `dsh/package.json`、`dsh/node_modules` 的最小 asar）——改前导入新函数/识别均失败红；改后 `lib/find-dsh.test.mjs` 7/7 通过（同时断言不含 dsh 的 app.asar 不认、版本读出 0.3.0-rc.4）。
- **本机复核**（`readDshStatus()` + `config.dsh`）：runtime 变为 `E:\harness\resources\runtime`，版本 `0.3.0-rc.4`，layout `packed`，9 个 bundle 全部 `installed:true`（`dsh-desktop-host` / `dsh-client-ui-connectors` / 实验市场包均从 `asar` 命中），`bundlesOk:true` —— 截图红条消除；不需要去 profile 里 `pnpm add`，也没有改动用户 DSH 安装。运行中的旧控制台进程（21:54 启动）需重启后才会用新探测逻辑。 | ✅ 完成 |

### 13. 复核：旧进程未重启导致的“仍消失/仍报错”

- 用户截图 1 的托盘弹窗文案「仅展示最近 5 个提交，共 8 个。……且在线网站与仓库独立迭代。」与截图 2 的「DSH 0.1.0-rc.6 / profile bundles 缺失 3 个」都属于修复前的旧进程输出：核对系统进程，托盘 `tray-manager.ps1` PID 30644 与控制台 `dashboard/server.mjs` PID 17168 的启动时间均为 **21:54**，早于修复提交 `8af0f7e`（22:05）、`ba5a50c`/`dde8c3a`（22:18–22:19）。旧进程不会热加载磁盘上的新脚本/新服务端代码，所以托盘仍跑旧的 3 秒提示逻辑、控制台仍用旧的 0.1.0-rc.6 探测结论。
- 新代码复核：
  - 直接执行新 `diagnose()`：`profile bundles` 为 `ok`，detail=`9 个，缺失 0 个（3 个随安装提供） · DSH 0.3.0-rc.4`，summary 为 `fail:0, warn:1, ok:11`（红条消失）。
  - 托盘提交列表上限由 5 条同步为 10 条（与网页弹窗一致；8 条会全部展示，超过 10 条才在脚注说明剩余数量）。
  - 需要用户在托盘右键「退出托盘」后重新双击 `启动.cmd`，并在托盘「服务状态 → 重启服务」或重启控制台，新逻辑才会生效；本轮不改动用户运行中的进程。 | ✅ 说明完成 |

### 14. 主动收尾：过期检测基准自动推进（避免托盘再次误报“发现 8 个新提交”）

- **主动发现的问题**：即使网页弹窗已能识别“本地已包含上游最新提交”并 ack，托盘「检测更新」直接走 `/api/upstream-commits/check`，只比较 Atom feed 与旧 `.upstream-state.json` 基准；本机 `HEAD` 已包含 `origin/main`（领先 49、落后 0），旧基准 `6b990e54` 会让新托盘仍然弹出“发现 8 个新提交”的假提醒。
- **修复**：`dashboard/upstream-watch.mjs` 新增 `localContainsCommit(root, sha)`（`git merge-base --is-ancestor <sha> HEAD`，5s 超时、非 git/无对象返回 false）；`runCheck()` 在发现基准 sha 变化但 `localContainsCommit(ROOT, 最新 sha)` 为真时，直接把 `.upstream-state.json` 基准推进到最新并清空 `hasUpdate/commits`，日志打印“本地已包含上游最新提交 …，自动推进检测基准”。真正落后或分叉时照旧报告新提交/列表。
- **先红后绿**：`lib/upstream-watch.test.mjs` 新增 `localContainsCommit` 用例（覆盖 true/不存在/非法 sha/git 抛错）；改前导入失败红，改后 `lib/upstream-watch.test.mjs` 7/7 通过；eslint 通过；vendor 已同步。 | ✅ 完成 |

## 15. 本地有改动/分叉时的「保留本地修改并更新」（2026-12-20 追加）

- **问题**：`runSelfUpdate` 默认只允许干净且可快进的工作区，本地自加提交或未提交修改时只能手动处理；用户问“桥本地加过自己的东西怎么更新”。
- **实现**：
  - `lib/self-update.mjs` `runSelfUpdate(root, { preserveLocal })`：默认行为不变（脏工作区/分叉继续拒绝，守住原有安全边界与测试）。`preserveLocal:true` 时：未提交的已跟踪改动合并前 `git stash push`，更新后 `git stash pop` 恢复；本地分叉用 `git merge --no-edit FETCH_HEAD` 保留本地提交历史；任一步冲突/失败 `git merge --abort` + `git reset --hard <更新前 HEAD>` 再恢复暂存，完整回到原样并返回含「冲突」的明确原因。返回 `preserved:{dirty,merged}`。
  - `dashboard/server.mjs` `/api/upstream-commits/update` 读取 JSON body `{preserveLocal}` 透传；`runUpdateJob` 把 `preserved` 写入任务状态。
  - `UpstreamUpdateModal.tsx` / `SettingsPanel.tsx`：预览 `dirty` 或 `canFastForward:false` 时按钮变「保留本地修改并更新」，点击先弹确认框说明暂存/合并/冲突自动恢复，确认后才发送 `preserveLocal:true`；干净快进仍是一键更新（`preserveLocal:false`，无确认框）。
- **先红后绿**：
  - `lib/self-update.test.mjs` 新增 5 条（脏改动保留、脏改动冲突恢复、分叉合并保留本地提交、分叉冲突恢复、提交+脏改动并存）：实现前 4 条失败（返回旧拒绝/未保留）；实现后该文件 13/13 通过。
  - 新增 UI 回归 `tools/dev/test-upstream-preserve-local.mjs`（弹窗/设置页 dirty、diverged、clean 三条路径 + 确认前后请求）：`npm run web:build` 后全通过（10 项）。
  - `npm run web:build` 同步 `dashboard/public/index.html` 与 `dsh-plugin/vendor`。 | ✅ 完成 |

## 16. Discussions #42：CN 账号很快 401/12153 吊销 —— Turing 设备令牌 + 官方 5.13.2 身份 + #515 刷新加固（2026-12-20 追加）

- **问题（Discussions #42）**：Windows + CN 个人号 + WorkBuddy 5.13.2 + v1.26.1：重新登录后几十分钟/两分钟内即 401 → 刷新 12153 `invalid_grant: refresh token revoked`；用桌面凭据发一次 chat 后官方客户端也 session_expired 被踢；官方客户端单独使用正常。发帖人抓到官方 5.13.2 请求带约 1.3KB `x-device-token`（Turing SDK 生成，约 5 分钟刷新）与 3 段式 UA `WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0`。
- **定性（与 workbuddy-manager #515/#516 对照）**：症状与 #515 相同（12153 / RT 链作废），但不是 #515 的并发刷新撞一次性 RT：
  1. 本机 5.13.2 登录文件 `expiresAt - lastRefreshTime = 28 天`（#515/#516 也是 28 天），刚登录 2 分钟/几十分钟远未到 5 分钟刷新窗口，不会触发 refresh；桥 `refreshAuth` 本就有按来源+账号单飞，单账号默认未开账号池续期。
  2. #516 12-20 独立样本：CN `product=cli`（`X-IDE-Type: CLI` + `CLI/x CodeBuddy/x` UA）账号全被吊销，`workbuddy`/`vscode` 存活，重登回落 `workbuddy` 立即恢复。桥当时桌面 chat UA 正是旧 `CLI/<cli> CodeBuddy/<cli>`、插件 UA 写死 `WorkBuddy/5.5.6`、登录 UA `CLI/2.63.2 CodeBuddy/2.63.2`，且不带设备令牌 → 命中上游 12-20 前后的 CN 客户端形态/设备校验。
  3. 另核对官方 `app.asar`（5.13.2）：`main/turing-sdk.js` + `main/device-token.js` 证实 `X-Device-Token` 来自本机 `native/turing-sdk`，`cli/product.json` 的 `config.turingSdk.channelId=109144`，刷新间隔 5 分钟；本机实测真 SDK 可取到 1274~1278 字符 `v3:AAA…` token（约 1.2–2.3s）。
- **实现**：
  1. 新增 `bridge/turing-device.mjs` + `bridge/turing-device-worker.cjs`：自动发现本机 WorkBuddy 的 `native/turing-sdk`（显式 `WORKBUDDY_TURING_SDK_DIR` / 默认安装路径 / `versions\<ver>\resources\...` / Windows HKCU+HKLM 卸载注册表，校验 `turing_sdk.node` 与 `turing-sdk-variant.json` 匹配）；子进程隔离取 token（白名单环境变量、看门狗、单行 JSON、token 不放 stderr）；内存缓存 5 分钟后台刷新、30s→5min 退避、失败保留旧 token；支持 `WORKBUDDY_DEVICE_TOKEN_FILE` 外部文件源与 `WORKBUDDY_DEVICE_TOKEN=off` 关闭；`node --test` 上下文默认关闭（显式指定即启用）。
  2. 桥接入：`deviceTokenProvider` 启动预热；`buildHeaders`/`buildChatHeaders`/`buildCatalogHeaders`/`buildSearchHeaders`/`billingHeaders`/`loginJson`/刷新请求带 `X-Device-Token`；`upstreamRequest`/`fetchCatalog`/`searchUpstream`/`billingPost`/刷新/登录发送前 `ensureDeviceToken`（冷启动最多等 2.5s，超时不阻塞请求）；`/health`（仅本机管理钥匙）新增 `deviceToken` 状态（不含 token 原文）。
  3. 身份对齐官方 5.13.2：桌面/插件/登录 UA 统一 `WorkBuddy/<app> <WorkBuddy|WorkBuddy AI>/<app> CLI/<cli>`（跟随本机版本，`WORKBUDDY_LOGIN_UA` 仍可覆盖）；`X-Product: WorkBuddy`；新增 `X-Client-Product`/`X-Client-Platform`/`X-Client-Version`、`X-Agent-Intent: craft`、`X-Root-Request-ID`、`traceparent`；`Accept: application/json`；插件默认版本不再写死 5.5.x。
  4. #515 加固：刷新日志带 `rt_fp12`（refresh token sha256 前 12 位，不落明文）；桌面/插件/保险箱刷新遇结论性失败时回读登录文件/桥续期缓存/插件凭据库/保险箱，若另一进程已轮换出更新凭据则采纳重试；已 `credential-rejected` 的同一凭据不再反复打刷新端点；前台 `refreshAuth` 与保险箱 `refreshPoolCredential` 共用在飞结果（同 uid 不并发刷同一枚 RT）。
  5. `lib/env-file.mjs`：`WORKBUDDY_TURING_SDK_DIR` 列入仅真实环境变量（可加载原生模块，与可执行文件同级风险），`WORKBUDDY_DEVICE_TOKEN_FILE` 列为敏感配置（.env 可用但警告来源）；`.env.example` / `README.md` / `docs/CONFIGURATION.md` / `docs/TROUBLESHOOTING.md` 同步新增 #42 排障与配置说明；`package.json files` 加入两个新 bridge 文件。
- **先红后绿与实证**：
  - 新增 `bridge/turing-device.test.mjs` 9 条（注册表解析、versions 布局 + product.json channelId、显式目录/无效/缺失、variant 不匹配、token 文件、子进程单飞/缓存/刷新/失败保留、测试上下文默认关闭）：实现后 9/9 通过。
  - `bridge/bridge.test.mjs` 新增/更新：设备令牌进入 chat 请求头且 `/health` 不泄露 token；12153 回读登录文件采纳新凭据继续请求；刷新失败日志带 `rt_fp12` 且不含明文 refresh token；身份/插件 UA/`X-Product` 断言对齐新规格 → `npm run test:bridge` **470 通过 / 0 失败**（含新增 11 条）。
  - **真机实证（不碰真实账号）**：`.tmp-bench/verify-real-sdk-wire.mjs` 起隔离桥 + 假上游 + 假登录文件，开启真实自动发现：命中 `E:\App\WB\CN\versions\5.13.2\resources\app.asar.unpacked\native\turing-sdk`（variant=domestic, channelId=109144, productVersion=5.13.2），chat 请求头带 `x-device-token` 长度 **1274**、前缀 `v3:AAA`，UA=`WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0`，`x-root-request-id` 存在、`traceparent` 合法、`/health.deviceToken.available=true` 且无 token 原文。
  - **未验证的边界（如实说明）**：未用真实 CN 账号发 chat 验证上游是否接受（可能再次吊销真实会话，风险过高）；设备令牌缺失/失败只退回旧行为；官方抓包里的 `x-userinfo`/`x-stainless-*`/`baggage`/gzip 请求体/顶层 `verbosity` 等字段未猜填（发帖人实验显示补齐可见头与 gzip 仍被吊销，关键在设备令牌；其余字段待有真实抓包样本再补）。 | ⚠️ 代码与本地实证完成；待发布后由报告者在真实账号复测

- **自查补强（发现并修掉一个“以为修好了”的缺口）**：首次用不设 `WORKBUDDY_APP_VERSION`/`WORKBUDDY_CLI_VERSION` 的真实 SDK 隔离桥复测时，设备令牌正常（1274 字符 `v3:`），但 UA 仍是回退值 `WorkBuddy/5.9.3 … CLI/2.165.0`（因为明文登录文件不需要解 AtRest → 没触发 exe 版本探测）。已修：`turing-device.mjs` 从 SDK 同源的 `cli/product.json`（`genieVersion`）与 `cli/package.json`（`version`）读出 app/cli 版本，`onSdkDiscovered` 回调回填 `desktopIdentity`（显式 env 仍优先）；`bridge.test.mjs` 新增「未设版本 env 时从 Turing SDK 布局反推 5.13.2 / 2.185.0」用例；真机复测 UA 变为 `WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0`。
- **其他自查**：`refreshBusyLevels`、插件促销补抓 `/v3/config`、`fetchQuotaSummary`、`/v2/billing/meter/get-user-resource` 这些额外直连 `fetch` 也都补了 `ensureDeviceToken` + `X-Device-Token`；取 token 子进程只继承路径/系统/代理白名单环境变量（不把用户其它密钥交给厂商原生模块）；`lib/config-schema.mjs` 登记两个新数值配置以便诊断校验无效取值；`WORKBUDDY_TURING_SDK_DIR` 列入 `.env` 拒绝键，`WORKBUDDY_DEVICE_TOKEN_FILE` 列入敏感配置。 | ⚠️ 代码与本地实证完成；待发布后由报告者在真实账号复测

## 17. 旧 UI 测试债清偿（28 个改版前失败用例 → 当前 React 控制台）与迁移中修掉的真实产品缺陷（2026-12-20 追加）

- **背景**：控制台在 `b0e0561` 改为 React 19 后，`tools/dev/test-*.mjs` 里 28 个旧手写 DOM/旧全局函数/旧规格用例一直红着（旧 `test:ui` 14/42 通过）。本次分 5 组逐文件迁移到当前 React DOM 与当前规格；不 skip、不删断言、不用放宽断言换绿；发现真实产品缺陷则先保留失败断言、修产品后复测。另 2 个新增回归（`test-settings-check-persistent.mjs`、`test-upstream-commit-list.mjs`）+ 本次新增 `test-upstream-preserve-local.mjs` 使总数达 45 个。
- **迁移范围**：账号别名/排序/插件账号/操作恢复/详情（5）、r1 联动/r2 目录/r3 提醒/对话参数/r5 可观测/r6 详情（6）、客户端/一键接入/模型选择器/对话（4）、强调色图标/配色/卡片动效/过渡/控件套件（5）、r9 范围/r10 图表/周趋势/r11 签到/进行中请求/数据排版/文本间距/r7 安全/导出操作（8）。
- **迁移中暴露并修复的真实产品缺陷（均有测试断言钉住）**：
  1. **目录刷新失败误报成功**（`ModelsPanel.tsx`）：真实后端失败退回旧缓存时只带 `staleMs` 不带 `error`，页面却提示「上游模型目录已刷新。」；改为 `!d || d.error || d.staleMs != null` 均按失败提示原因与缓存时间，`ConsoleContext.loadModels` 在 `staleMs` 时同样保留旧列表/错误信息。
  2. **连点「刷新目录」并发 5 次请求**（`ModelsPanel.tsx`）：`refreshingCatalog` state 尚未重渲染时无效，加 `refreshCatalogInFlightRef` 同步抢占；5 连点只发 1 次。
  3. **模型详情点空白不关闭**（`ModelsPanel.tsx`）：React 版只迁了 Esc；补回 document click 监听（排除 `tr.detail-row` 与 `.infobtn`），恢复「Esc / 点空白 / 再点 ⓘ」三路关闭。
  4. **reduce 下整页交叉淡化被直接跳过**（`ConsoleContext.tsx` / `i18n.tsx` / `index.css`）：与 `docs/DESIGN_SYSTEM.md §6.9`「透明度不是 motion，保留并压到 120ms」相反。改为始终走 `startViewTransition`，CSS 普通 260ms、`prefers-reduced-motion` 下 120ms。
  5. **自绘提示气泡缺失**（`web/src/components/ui/TooltipLayer.tsx` / `App.tsx` / `index.css`）：README「自绘控件」要求的 `#tip` 圆角气泡与悬停摘 `title`、离开还原在 React 版完全没实现；新增全局 `TooltipLayer`（事件委托、只悬停摘 title 保留可访问描述、滚动/失焦收起、8px 圆角主题令牌样式）。
  6. **WCAG 文本间距下账号副信息被裁**（`AccountsPanel.tsx`）：`copilot.tencent.com · 剩余 …` 一行在舒适模式下 `truncate` 横向裁 9px；两处副信息行改为 `break-words` 自动换行，间距扫描全部通过。
  7. **模型面板丢失 dsh 写入入口**（`ModelsPanel.tsx`）：`POST /api/register` 与服务端逻辑仍在，但 React 面板没有「保存到 dsh 设置」「同步可用模型到 dsh」；恢复两个按钮（`#saveRegBtn`/`#syncUsableBtn`）、同步确认框（`useDialog().confirm`，写明替换勾选+自动备份）、S = 体检可用 ∩ 当前目录、空集合禁用+「先做一次体检」tooltip、写入后按 `routeSource` 提示「已写入 cordis.patch.yml，立即生效」或「DSH Desktop 0.2.0 下次启动导入 settings.yaml」。
  8. **一键接入/客户端面板 6 处**（`ClientsPanel.tsx` / `ConsoleContext.tsx`）：① 已加载后刷新失败不再静默——保留旧行同时显示错误块+重试，重试成功消失；② 404/超时错误改用 `t()` 且渲染时按当前语言重译（英文模式无残留中文）；③ `/api/connect/apply` 返回的 `models/model` 回写本地选择，面板以服务端真实写入集合为准；④ profile 写入沿用界面当前生效选择（`savedSel` 为空时取 `c.effectiveModels`）并带 `model+models`；⑤ 模式/撤销/写入结论改为 `{zh,en}` 键，切语言后重新翻译；⑥ 挂载时把 localStorage 恢复的勾选作为 `models.<client>` 查询串发给 `/api/connect`（首屏/刷新后预览与写入都按它算）。
  9. **复制反馈与可访问性**（`CopyButton.tsx` / `ConsoleContext.tsx` / `ClientsPanel.tsx` / `Panel.tsx`）：`CopyButton` 增加 `announce()` 写 `#liveRegion`（`announce` 对重复同文案用 U+200B 交替，保证连续复制同一项也产生新播报）；接入面板说明文字、备份目录、模型提示及 `Panel` 时间戳由 `--faint` 改 `--muted`，亮/暗主题对比度全部 ≥4.5:1；配置片段 `<pre>` 改 `whitespace-pre-wrap break-all`，320/390px 下无需横向滚动；`#clientsStamp` 等其余元素均达标。
- **验收**：完成上述修复后重点单测：`test-r2-catalog`、`test-r6-detail`、`test-transitions`、`test-ui-kit`、`test-text-spacing`、`test-r8-details`、`test-connect-panel`、`test-clients-panel` 逐项全部通过；全量 `npm run test:ui` 结果记录见第 18 节。 | ✅ 迁移与产品修复完成

## 18. 全量 test:ui 与 v1.27.0 发版验收（2026-12-20 追加）

- `npm run test:ui`：**45 / 45 全部通过**（含迁移的 28 个旧用例 + 3 个新增回归 + 原有通过项；单文件输出记于 `.tmp-bench/test-ui-final.log`）。
- 迁移中产品缺陷修复后重点回归逐项通过：`test-r2-catalog`、`test-r6-detail`、`test-transitions`、`test-ui-kit`、`test-text-spacing`、`test-r8-details`、`test-connect-panel`、`test-clients-panel`。
- 本轮第二次自查补强（#42）：真实 SDK 隔离桥复测发现未设版本 env 时 UA 回退 5.9.3；已通过 SDK 同源 `cli/product.json` + `cli/package.json` 反推 `desktopIdentity` 修复并加单测/集成测；`test:bridge` 471/471 通过；设备令牌子进程环境变量白名单收紧。
- **v1.27.0 发版门禁（2026-12-20）**：`npm run release:check` 全绿（含 vendor:check / check:pack / check:types / lint / test:lib 395 / test:bridge 471 / test:plugin 490 tests 489 pass 1 skip / verify:standalone / verify:github / release:drill）；`npm run panel:check` 通过并重出 docs 插件面板截图；`lib/env-doctor.test.mjs` 3/3 通过、`node tools/doctor.mjs --env` 显示 .env 干净；`npm run test:ui` 45/45 通过。

## 19. v1.27.0 发布与线上验证记录（2026-12-20 追加）

- 版本：`1.27.0`（5 处版本号 + CHANGELOG `[1.27.0] - 2026-12-20` + docs 截图经 `panel:check` 重出）；release commit `64ed266`。
- 打包：`npm run pack:plugin` → `dsh-plugin/dsh-plugin-workbuddy-1.27.0.tgz`（1562770 字节，105 文件），sidecar sha256 `be177b3460a26eb4015a293d7ecbece093fc977edf388f7592d573e22d3d3948`（与 `release:drill` 验过的哈希一致）。
- 发布：`git push origin main`（57 个本地提交，含此前冻结未推提交）、`git push origin v1.27.0`、`gh release create v1.27.0` 上传 tgz + sha256，Release 非 draft/prerelease：https://github.com/Ianzhyh/workbuddy-to-dsh/releases/tag/v1.27.0
- 线上验证：`node tools/dev/verify-release.mjs v1.27.0 --refresh` 通过——线上资产可下载、sidecar 与 tgz SHA256 一致、与本地打包逐字节一致、包内 105 文件关键 17 项齐全且 README/client.js/vendor 与仓库一致。
- 回复：已回复 Discussion #42（https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/42#discussioncomment-20570638），说明定性（非 #515 并发刷新，而是 CN 客户端形态/设备校验）、改动、本地实证（真机 SDK 1274 字符 `v3:` token + 官方 UA）、未用真实 CN 账号发 chat 的诚实边界，并请报告者升级后复测。

## 20. DSH 0.4.0-rc.1 适配与桌面自更新解锁（2026-12-27 追加）

- **问题**：DSH Desktop 提示「新版本 0.4.0-rc.1 已准备就绪」，点「安装并重启」多次后仍是 0.3.0-rc.4；同时插件需适配 0.4.0-rc.1。
- **根因（实证）**：
  - 已安装 `E:\harness\resources\app.asar` / 注册表为 0.3.0-rc.4；pending 安装包 sha512 与 update-info.json 一致且签名有效；`%TEMP%\ns*.tmp` 显示安装器在 15:16/15:18 实际运行过，但 `E:\harness` 文件时间未变（仍 12-17）。
  - 进程表发现残留桥进程 PID 32300（`"E:\harness\DeepSeek Harness.exe" E:\workbuddy-to-dsh\bridge\workbuddy-bridge.mjs`，11:27:49 启动，父进程已退出）持续占用宿主 exe；插件以 `process.execPath` + `ELECTRON_RUN_AS_NODE=1` detached 拉起桥/控制台，活过 DSH 重启，NSIS 安装器无法覆盖 `DeepSeek Harness.exe`。
  - DSH 0.4 app-boot 强制按 `engines.dsh` 校验（`semver.satisfies(..., { includePrerelease: true })`），原范围 `<0.4.0-0` 会把插件判为不兼容跳过。
- **改动**：
  1. `lib/node-runtime.mjs`：`resolveStableNode` 识别 Electron 宿主，优先 DSH 自带真实 Node（`resources/runtime/primary-runtime/dependencies/node/bin/node.exe` / `~/.dsh/dsh-runtimes/...`）→ PATH/系统 Node → 宿主 exe；`dsh-plugin/lib/bridge.mjs`、`console.mjs` 默认 `nodePath` 与 `launchTray` 改用之；根包 `files` 补 `dsh-plugin/vendor/lib/node-runtime.mjs`。
  2. `package.json` / `dsh-plugin/package.json`：`engines.dsh` 增加 `>=0.4.0-alpha.1 <0.5.0-0`；cordis peer 放宽 `>=4.0.4 <5.0.0`。
  3. `dsh-plugin/lib/import/workspace.mjs`：文件回退支持 workspace 存储域 v3（`environments` + `defaultEnvironmentId`、主目录匹配、单归属保护；v2 文件保持旧格式）。
  4. 桥 `normalizePayload` 把 `tool-addition` / `tool-removal` 等非 text/image 内容块转 text（commit b400582）。
  5. 新增/更新测试：`lib/node-runtime.test.mjs`（Electron 宿主解析 4 条）、`dsh-plugin/tests/native-import.test.mjs`（workspace v3 + 单归属）、`bridge/bridge.test.mjs`（tool-addition/removal）。
- **实证**：
  - 停止残留桥 PID 32300、关闭 DSH 后运行 pending 安装器（`--updated /S --force-run`，exit 0）：注册表 `DisplayVersion=0.4.0-rc.1`，`E:\harness\resources\app.asar` 内 `@deepseek-ai/dsh-desktop-runtime` 0.4.0-rc.1；DSH 重新启动（PID 35948，`--updated`）。
  - DSH 0.4 启动后插件正常加载：桥进程 PID 4528 为 `E:\harness\resources\runtime\primary-runtime\dependencies\node\bin\node.exe E:\workbuddy-to-dsh\bridge\workbuddy-bridge.mjs`（不再占用宿主 exe），监听 0.0.0.0:8790；bridge.log 显示设备令牌就绪、目录/积分正常（quota 610.94）。
  - 插件诊断（`readDshStatus()` + `find-dsh`）：runtime `E:\harness\resources\runtime`、packedVersion `0.4.0-rc.1`、layout `packed`、10 个 bundle 全部 installed、`bundlesOk:true`、`nativeRoute:true`。
  - 工具校验探针（DSH 0.4 `assertSupportedJsonSchema` + `projectToolSchema`）：11/11 通过。
  - 测试：`test:lib` 434/434、`test:plugin` 497 pass / 0 fail / 1 skipped、`test:bridge` 487/487；`vendor:check`、`check:pack`、`check:types`、`lint` 通过。
- **发版**：版本 1.30.0（5 处版本号 + CHANGELOG + README tgz 名），`npm run release:check` 全绿后 `pack:plugin`、tag、`gh release create`、`verify:release`，并在 GitHub Discussions 回复。
- **发布与线上验证（2026-12-27）**：
  - 推送 `main`（4 个提交：b400582、98355d2、59cdd90、cc3d1e8）与 tag `v1.30.0`。
  - GitHub Release 已发布：https://github.com/Ianzhyh/workbuddy-to-dsh/releases/tag/v1.30.0 （附 `dsh-plugin-workbuddy-1.30.0.tgz` 1,767,550 字节与 `.sha256`）。
  - `npm run verify:release` 全绿：产物与本地逐字节一致、sidecar SHA256 一致（f19a3e29aeb7f0e33184b9ee0f7bb4814f0947410662185f9f0752152f8f57c1）、包内 119 项文件、17 项关键文件与 14 项逐文件比对通过。
  - 已在 Discussion #50（对于 DeepSeek Harness 0.4.0-rc.1 版本适配）回帖说明适配内容与升级方式：https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/50#discussioncomment-20795682

## 21. DSH 0.4.0-rc.1 全适配审计（2026-12-27 追加，v1.30.0 之后）

- **背景**：v1.30.0 只修了阻断项（`engines.dsh`、Electron 宿主 Node 运行时、workspace v3、桥的 `tool-addition/removal` 内容块），不是全量适配。本轮按「导入 / 会话格式 / 适配器契约 / 工具与命令 / 路由 / 前端槽位 / 导入面板 / 网页搜索 / 模型显示与默认模型 / 图片附件 / 桥与控制台运行时」逐项在真实 DSH 0.4.0-rc.1 上核对。
- **审计环境**：npm 安装的 `@deepseek-ai/dsh@0.4.0-rc.1`（`.tmp-dsh-040/inst-rc1`）以隔离 `DSH_HOME` + `USERPROFILE` 起 web host（`--profile web --no-open --port 0`），插件目录 junction 到仓库 `dsh-plugin`；假桥 `fake-bridge.mjs` 提供 `/health`、`/v1/models`、`/v1/chat/completions`（SSE，含工具调用与账本）、`/v1/messages`（搜索）、`/v1/auth/*` 等；headless Chrome 走真实 UI。真实桌面 DSH 0.4（`E:\harness`）只做只读状态核对。
- **发现并修复 1：导入会话缺受保护系统头 → DSH 0.4 续聊后重载报损坏**
  - 复现：导入的会话在 DSH 0.4 UI 续聊一轮（触发 `system/message` 追加）后，重启 host 打开该会话报 `历史加载失败：stored session "session-…" is corrupt: SessionFormatError: system/message requires a protected first surface head`。
  - 根因：DSH 0.4 `dsh-session-format-v3-to-v4` 的 `foldSurface` / `assertReleasedV4Relationships` 规定「只要日志出现 `system/message`，首个 surface 节点必须是 `system/message`」；导入事件流首条 surface 事件是 `user/message`，Agent 续聊时把真实系统提示词作为 `system/message` 追加到历史之后 → 重载校验失败。0.3 时代导入文档已把「续聊」列为已知限制，0.4 起续聊是常规用法，必须修。
  - 修复：`dsh-plugin/lib/import/events.mjs` 在首轮 `step/start` 之后、第一条 surface 事件之前写一个空 `system/message`（`message.role='system'`、`source:{kind:'system-prompt'}`、`content:[]`、`surfaceOp:'append'`），照官方 `dsh-deepseek-chat-import` 的 `LogBuilder` 做法：不带 `sections` 让 `dsh-system-prompt` 投影把占位头视为「需要重建」，续聊时用真实系统提示词**替换**头节点，而不是追加到历史后；`assertToolLifecycles` 增加同规则自检。
  - 先红后绿：`dsh-plugin/tests/workbuddy-import.test.mjs` 新增「首轮写受保护 system/message 头」用例（首 surface 是 system/message、字段形状、只在 turn 1 写一次、空会话不写）；全量 `test:plugin` 498 pass / 1 skip / 0 fail。
  - 真实 0.4 实证：隔离 host 导入 `session-dsh04resume` → UI 续聊「续聊第一句」→ 假桥收到的请求角色序列 `["system","user","assistant","user",…]`（系统提示词在首位，由 `replace startSeq=2 endSeq=2` 替换占位头）→ 重启 host 重开该会话，导入问答与续聊问答全部正常显示，无 `历史加载失败`。`workbuddy-import-flow` 原生后端读回交叉验证在 0.4 包下 12/12 通过。
  - 旧数据：不自动改写用户会话日志；已在 0.4 续聊损坏的旧导入会话需在导入页勾选「覆盖」重新导入（先备份）。
- **发现并修复 2：每轮积分在 0.4 取不到 `legacy.turnTimings`，多请求回合退化成估算**
  - 根因：0.4 的 `ChatSnapshot` 不再提供 `legacy.turnTimings`，回合起止时间在 `timeline.turns` 的 `TurnLocation.start/end`（`turn/start`、`turn/end` 事件的 `time`，毫秒）；同时 `conversation.chat.turnTail` 传入的 `turn` 是 `TurnLocation` 对象。缺时间窗时 `pickTurnCost` 只能按「最近 10 分钟」筛选，工具调用等一轮多请求的合计对不上，退化成「按最近一次请求估算」。
  - 修复：`dsh-plugin/lib/client.js` 的 `ChatTurnCost` 保留旧 `legacy.turnTimings` 优先，缺失时从 `timeline.turns.get(turnId)` 取 `start?.time`/`end?.time` 组成时间窗；`turnId` 已兼容 `TurnLocation` 对象（`turn.turn`）。
  - 先红后绿：`dsh-plugin/tests/panel-render.mjs` 新增 DSH 0.4 形状快照用例（无 `legacy`、`timeline.turns` 给 TurnLocation、`turn` 传对象、账本混入 10 分钟内其它轮请求），改前会因时间窗缺失合计对不上而失败；改后通过（主场景「面板渲染验证通过」）。
  - 真实 0.4 实证：隔离 host 中工具调用回合（2 次请求 0.22+0.11）在 UI 显示「本轮 0.33 积分」（`data-exact=1`，title 含「按本轮 tokens 与本地账本核对」），单请求回合按时间窗核对。
- **其余核对通过项（均无改动）**：
  - 插件加载/原生路由/工具/命令：11 个工具出现在发给模型的 tools 列表并通过 0.4 `assertSupportedJsonSchema`+`projectToolSchema`；`workbuddy_status` 工具调用与结果回传闭环；`/workbuddy status` 命令菜单与执行正常。
  - 适配器契约：0.4 `LlmAdapter` 的 `providerInfo/providerRetryPolicy/imageRequestPricing/imageRequestTarget/listModels/resolveModel/prepareCall/stream` 全部匹配；模型选择器、推理等级（Low/Medium/High/Max，选 High 后桥收到 `reasoning_effort:"high"`）、默认模型读写（`agentDefaultModel.currentSelection/saveSelection`）、`emitAdaptersUpdated` 广播后模型清单即时刷新（隐藏 Stub Free → 选择器只剩 Stub Model；恢复后两者都回来）均实测通过。
  - 图片附件：0.4 上传路由 `/api/session/uploadFileBinary` 生成附件 → `attachments.readImage(ref)` 返回 `{ref,data}` → 适配器发出 `image_url: data:image/png;base64,…`（32×32 PNG 实测 198 字符），链路通过。
  - 网页搜索：`/workbuddy/web-search/enable` → 0.4 `web-search-deepseek` 通过 `deepseekAuth` 取 `WORKBUDDY_SEARCH_BRIDGE_KEY` 调桥 `/v1/messages` → `/workbuddy/web-search/verify` 返回 `verified:true, sourceCount:1` → `disable` 恢复官方并清理凭据，全通过。
  - 路由全集：status/identity/quota/quota-all/checkin/checkin-all/usage/requests/limits/models/model-visibility/default-model/web-search*/auto-switch/pool/log/migrate/login*/console/import/update-status/update-release 在 0.4 host 上全部 200 且业务 `ok:true`（`/workbuddy/tps` 无 `model` 参数按设计返回 400）。
  - 导入链路：原生写入（`sessionPersistence.create/append/flush/close` + 回读 + `sessionProjectionCache.write` + `workspaceRegistry.attachSession`）成功；设置页「导入」面板扫描、勾选、导入成功提示「已加入侧边栏」，关闭设置后新会话立即出现在侧栏（`sessions.refresh()` 生效）；不存在 cwd 的会话经文件回退写 v3 工作区，重启后工作区与会话均正常显示（展开工作区可见）。
  - 客户端槽位：设置页 WorkBuddy 分区与图标、右侧栏 WorkBuddy 页（模型/签到/账号/用量）、对话头部积分胶囊（未登录时让位给「连接 WorkBuddy」）、hero 登录入口、turnTail 每轮积分均正常渲染，无 console/page 错误。
  - 运行时与诊断：真实桌面 0.4 插件桥进程使用 DSH 自带 `node.exe`（不再占用宿主 exe），`readDshStatus()` 显示 runtime `E:\harness\resources\runtime`、packedVersion `0.4.0-rc.1`、10 bundles 全部 installed、`bundlesOk:true`；真实 profile 插件以 junction 指向仓库，`plugin-update` 识别为 `source` 模式。
- **环境说明**：`node dsh-plugin/tests/panel-render.mjs` 主场景（含新增 0.4 用例）通过；后续场景因本机系统进程 `AcPowerNotification.exe` 占用固定测试端口 8872 无法监听（环境冲突，与本改动无关）。

## 22. v1.30.1 发布与线上验证记录（2026-12-27 追加）

- 版本：`1.30.1`（5 处版本号 + CHANGELOG `[1.30.1] - 2026-12-27`）；提交：`f364b86`（导入系统头）、`3092a9b`（每轮积分时间窗）、`e6ceef7`（release）。
- 门禁：`npm run release:check` 全绿（vendor:check / check:pack / check:types / lint / test:lib / test:bridge / test:plugin 498 pass / 1 skip / 0 fail / verify:standalone / verify:github / release:drill）。
- 打包：`npm run pack:plugin` → `dsh-plugin/dsh-plugin-workbuddy-1.30.1.tgz`（1,768,378 字节，119 个文件），sidecar sha256 `2ca83cb11ae4fb575aa70a2f0ff2e4c14603374b54415a9f6e646ec5132ed28d`。
- 发布：推送 `main`（1b822bc..e6ceef7）与 tag `v1.30.1`；GitHub Release 已发布：https://github.com/Ianzhyh/workbuddy-to-dsh/releases/tag/v1.30.1
- 线上验证：`npm run verify:release` 通过——线上产物与本地逐字节一致、sidecar 与 tgz SHA256 一致、包内 119 项文件、17 项关键文件齐全、14 项逐文件比对通过。
- 回复：已在 Discussion #50 回帖说明 v1.30.0 只是阻断项适配、本轮全适配审计发现并修复的两处问题、已验证项与升级方式：https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/50#discussioncomment-20798680

## 23. 诊断误报修复：dsh profile 自动探测 + shortAuthDir 分隔符（issue #52，2026-12-28 追加）

- **问题（issue #52）**：`config.dsh.profileDir` 写死 `<DSH_HOME>/profiles/desktop`，用户把插件装在 `web` / `acp` 等 profile 时 `readDshStatus()` 只读 desktop，诊断误报 `dsh 模型路由` / `凭据引用` 失败、`profile bundles` 只统计 desktop 的 bundle；另 `shortAuthDir()` 写死反斜杠，macOS 显示成 `.workbuddy\auth`。
- **修复**：
  1. `config.mjs`：`dsh.profileDir` 支持 `DSH_PROFILE_DIR`（目录）> `DSH_PROFILE`（profile 名）> 自动探测（扫描 `<DSH_HOME>/profiles/*/package.json`，优先声明了 `dsh-plugin-workbuddy` / `workbuddy-to-dsh` 的 profile，desktop 优先、多命中按名称排序；无命中回退 desktop → 唯一 profile → desktop 默认）；新增 `config.dsh.profile` 返回当前选中名；保持 getter 惰性求值，import 后改 env 仍生效。
  2. `lib/dsh.mjs`：`readDshStatus()` 一次调用内固定 profile/profileDir，新增返回 `profile`、`profileDir` 字段；缓存指纹补 `profiles` 根目录与 DSH_PROFILE/DSH_PROFILE_DIR。
  3. `lib/diagnostics.mjs`：`shortAuthDir()` 改用 `path.sep` 拼接。
  4. 测试：`lib/config.test.mjs` 新增 5 组 profile 选择/覆盖/惰性用例；`lib/dsh.test.mjs` 新增 web profile 原生路由识别用例（复现 #52）；`lib/diagnostics.authfiles.test.mjs` 改用 `sep` 断言跨平台一致。
  5. 文档：`docs/CONFIGURATION.md` 补充 `DSH_PROFILE` / `DSH_PROFILE_DIR` 与 `config.dsh.profile`。
- **验证**：`node --test lib/config.test.mjs lib/dsh.test.mjs lib/diagnostics.authfiles.test.mjs` 51/51 通过。

## 24. 合并 PR #51（Pi 接入）与一轮优化（2026-12-28 追加）

- **合并 PR #51**：在 `feat/connect-pi` 提交（a368415）上验证 `lib/client-connect.test.mjs` 94/94、`vendor:check`、`check:types`、`lint` 通过后，本地 merge 到 main（merge commit `14a8164`），保留线性发布前的合并记录。
- **优化**：
  1. 把 dsh profile 自动探测抽到 `lib/find-dsh.mjs` 的 `detectDshProfile()`，`config.mjs` 与插件 `dsh-plugin/lib/index.js` 的 `resolveDshPaths()` 共用；插件端未设 `DSH_PROFILE*` 时也会选中实际装了插件的 profile，避免旧路由清理改错文件（同 issue #52 类问题）。
  2. 插件状态快照补 `dsh.profile`；`tools/doctor.mjs` 打印当前 profile 与目录（`--bundle` 同步带上）。
  3. 补齐 Pi 接入文档：README / README.en / docs/CONFIGURATION（一键接入清单、多模型表、环境变量覆盖 `PI_CODING_AGENT_DIR` / `WORKBUDDY_PI_MODELS`、兼容性如实标注 `e2e:false`）、`tools/connect.mjs` 用法注释。
  4. 新增插件端 profile 自动探测用例（`dsh-plugin/tests/plugin.test.mjs`）；验证：`lib/config.test.mjs` + `lib/dsh.test.mjs` + `lib/find-dsh.test.mjs` 54/54、`plugin.test.mjs` 59/59、`check:types`/`lint`/`vendor:check` 通过。

## 25. v1.31.0 发布与线上验证记录（2026-12-28 追加）

- 版本：`1.31.0`（5 处版本号 + CHANGELOG `[1.31.0] - 2026-12-28` + README tgz 名）；提交：`015cb01`（#52 修复）、`14a8164`（合并 PR #51）、`e162d1d`（profile 探测共享 / Pi 文档 / doctor）、`e8ad076`（release）、`f7647c1`（根包允许共享 find-dsh）。
- 门禁：`npm run release:check` 全绿（vendor:check / check:pack / check:types / lint / test:lib 444 / test:bridge 487 / test:plugin 499 pass + 1 skip / verify:standalone / verify:github / release:drill）；`verify:github` 增加 `dsh-plugin/vendor/lib/find-dsh.mjs` 白名单（插件宿主静态 import，根包形态必需）。
- 打包：`npm run pack:plugin` → `dsh-plugin/dsh-plugin-workbuddy-1.31.0.tgz`（1,771,299 字节，119 个文件），sidecar sha256 `bff51203b0f8ad4ff0601f561409ee34eb6236523b27f4f2a59da03083b4f0e6`。
- 发布：推送 `main`（edd92aa..f7647c1）与 tag `v1.31.0`；GitHub Release 已发布：https://github.com/Ianzhyh/workbuddy-to-dsh/releases/tag/v1.31.0 ；PR #51 状态 MERGED（mergeCommit 14a8164），issue #52 已评论并关闭（comment 8135437936）。
- 线上验证：`npm run verify:release` 通过——线上产物与本地逐字节一致、sidecar 与 tgz SHA256 一致、包内 119 项文件、17 项关键文件齐全、14 项逐文件比对通过。
- 回复：已在 Discussion #50 回帖说明 #52 修复、PR #51（Pi 接入）、文档补齐与升级方式：https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/50#discussioncomment-20814835

## 26. 基于 DSH 0.4 原生图片缩放（2026-12-28 追加）

- **核对结论**：
  1. 图片缩放可基于 DSH：0.4 的 `attachments.readImageRequest(ref, target)` 已统一负责缩放/转码/缓存；此前适配器 `imageRequestTarget` 原样透传且插件直接 `readImage(ref)`，长截图仍是原图直发，等于没用上 DSH 能力。
  2. 模型偏好不能全交给 DSH：`agentDefaultModel` 已承接默认模型/推理档位；但自定义适配器的每模型上下文窗口、输出上限、显示过滤仍由 `workbuddy-model-prefs.json` 提供，DSH 0.4 的模型配置只覆盖内置/`llm-pi-ai` provider，删除会丢功能，暂保留。
  3. 插件更新暂不能交给 DSH：`@deepseek-ai/dsh-plugin-manager` 的更新只支持 registry 包与 git 完整 commit 安装，不支持本项目 GitHub Release tgz + sidecar sha256 形态；自研更新器仍需保留，除非改分发渠道。
- **改动**：
  1. `dsh-plugin/lib/adapter.mjs`：新增 `imageRequestTargetFor()`，按 DSH 0.4 `llm-pi-ai` 自定义路由默认预算（maxPixels 2048×2048、单边 2000、单图 786432 字节）等比缩小宽高（不放大），`imageRequestTarget` 调用它。
  2. `dsh-plugin/lib/index.js`：`resolveImage` 优先 `attachments.readImageRequest(ref, target)`（同时带旧字段 `maxBytes` 兼容 0.2.1），旧版无该方法时退回 `readImage(ref)`；媒体类型优先取转码结果 `stored.mediaType`。
  3. 测试：`dsh-plugin/tests/adapter.test.mjs` 新增超长截图/大图/竖图缩放断言；`dsh-plugin/tests/plugin.test.mjs` 新增 `readImageRequest` 缩放转码链路用例（PNG→JPEG 媒体类型跟随）。
  4. 文档：`docs/dsh-llm-adapter-contract.md` 更新 `imageRequestTarget` 说明。
- **验证**：`node --test dsh-plugin/tests/adapter.test.mjs` 36/36、`node --test dsh-plugin/tests/plugin.test.mjs` 60/60 通过。

## 27. 升级后自动重启桥（2026-12-28 追加）

- **问题**：插件一键更新/回滚只写文件，运行中的桥仍是旧进程；本地独立启动的桥在 `git pull` / 覆盖更新后也不会自己重启，用户每次都要手动重启。
- **改动**：
  1. `dsh-plugin/lib/plugin-update.mjs`：`createPluginUpdater` 新增 `onApplied` 回调，在包更新/源码更新/回滚成功落盘后调用；回调抛错不让更新失败或触发自动回滚，结果写入 `job.detail.autoRestart`。
  2. `dsh-plugin/lib/index.js`：注入 `onApplied`，更新/回滚后自动 `supervisor.ensure({ restart: true })` 重启正在运行的桥（并清理 `state.bridgeAliveAt` 缓存），同时让正在运行且构建过期的控制台自动重启；桥原本未运行时不主动拉起。插件宿主侧新代码由 dsh 热重启加载。
  3. `bridge/launch.mjs`：独立启动器轮询桥脚本指纹（大小 + mtime + 内容哈希），检测到 `bridge/workbuddy-bridge.mjs` 更新后自动终止并拉起新进程；`WORKBUDDY_BRIDGE_WATCH_MS` 可调轮询间隔（默认 1500ms）。控制台/托盘的一键更新原本就会自动重启桥和控制台，保持不变。
  4. 测试：`dsh-plugin/tests/plugin-update.test.mjs` 覆盖更新/回滚调用 `onApplied` 与回调失败不推翻更新；手工演练 `bridge/launch.mjs` 检测脚本变化后子进程 PID 变化且日志出现自动重启。
- **验证**：`node --test dsh-plugin/tests/plugin-update.test.mjs` 30/30；`npm run release:check` 全绿（lib 444、bridge 487、plugin 502 pass + 1 skip，verify:standalone / verify:github / release:drill 通过）。

## 28. v1.31.1 / v1.31.2 发布、npm 修复与 dsh-go-market 投稿（2026-12-28 追加）

- **v1.31.1（npm 修复官方直装）**：npm 上最新长期停留在 1.29.0（`engines.dsh` 不含 0.4），DSH 0.4 官方「添加插件」会判不兼容；1.31.1 同步发布到 npm 官方源，`dsh plugin add workbuddy-to-dsh` 直接装到兼容 0.4 的版本。提交 `853879a`（图片缩放）、`9f179b8`（release）。
- **v1.31.2（升级后自动重启桥）**：提交 `4b3a28d`（插件 `onApplied` 钩子 + 本地 `bridge/launch.mjs` 脚本变更自动重启）、`30675dc`（release）；npm 已发布 1.31.2，GitHub Release 资产 1,773,368 字节，sidecar SHA256 `5a1134ac6cd190c0b210ea8fb7bd63f08e6b6e83d2f20db2341f03fa47576ba0`。
- **验证**：`npm run release:check` 全绿（lib 444、bridge 487、plugin 502 pass + 1 skip；verify:standalone / verify:github / release:drill 通过）；`npm run verify:release` 通过（线上产物逐字节一致、sidecar 一致、119 项文件）。
- **市场投稿**：fork `Ianzhyh/dsh-go-market`，分支 `add-workbuddy-to-dsh` 新增 `plugins/workbuddy-to-dsh.json`（`workbuddy-to-dsh@1.31.2`，category models，tags provider/quota/desktop/import）；本地 `node scripts/check.mjs plugins/workbuddy-to-dsh.json` 通过（无 denials，risk=medium，dshGo adapted native-slots/native-cards，ohos 静态扫描 partial）；PR：https://github.com/ccch1mneyyy/dsh-go-market/pull/985
