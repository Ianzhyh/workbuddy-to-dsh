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
| 6 | P2 | 更新失败路径审计补测：模拟 apply 中途失败、回滚失败、下载校验失败 | 现有测试有中途回滚；需确认回滚失败会如实报告且不静默丢备份 | 仅补测试/小修 | 跑 `plugin-update.test.mjs`、`self-update.test.mjs` | 待做 |
| 7 | P2 | 历史覆盖清单逐条核验（换号/积分/取钥/app exe/versions/GBK/回滚），补缺的测试 | 防「测试名有、行为漏」；已有覆盖在基线节列明，剩余缺口待逐条核对 | 低 | 每条给测试断言位置与失败注入验证 | 待做 |
| 8 | P2 | anti-slop：删可证明的死代码/清理旧文档与重复注释，列出仍可见的改进（最后不写代码） | 保持一致性与可维护性 | 只删有引用证据的死代码 | 全测试 + `vendor:check` + 搜索无引用 | 待做 |

## 3. 验收记录（逐项追加）

- （待每项完成后追加：命令、真实输出、前后数字、commit sha）
