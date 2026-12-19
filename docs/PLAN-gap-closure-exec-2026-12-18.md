# 差距收敛执行计划：B1 批次（P0-1 换号收敛 + P0-2 积分兜底）

> 2026-12-18 · 上游依据：`docs/PLAN-gap-closure-2026-12-18.md`、`docs/DESIGN-core-guardrails-2026-12-18.md`。
> 本文件只排「现在就能动手的」：把 P0 拆成带文件 / 行号 / 用例 / 验收命令的步骤；后续批次只给入口，开工前另出细案。
> **状态（2026-12-18 晚）：B1（P0-1 + P0-2）已实现并通过 `npm run release:check`**（lib 329/329、bridge 449/449、plugin 424 pass / 0 fail / 9 skipped）。B2 起仍为待办。
> **状态（2026-12-19）：B3 的桥侧三项（P1-1 / P1-2 / P3-1）已实现**：`rankPoolCandidates` 候选排序 + 内存余额快照、`WORKBUDDY_RENEW_LEAD_MS` / `WORKBUDDY_RENEW_MAX_LEAD_MS` 与 `/health.renewal`、`X-WorkBuddy-11128-Clue` 零隐私线索；`release:check` 全绿（lib 349 / bridge 455 / plugin 460 项 451 过 9 skip）。B2 的实测、B4（P2-1 / P2-2 / P3-3）仍待办。
> 原计划行号以 2026-12-18 的 `bridge/workbuddy-bridge.mjs`（18727 行）为准。

## 0. 批次与出口条件

| 批次 | 条目 | 前置 | 出口条件 |
|---|---|---|---|
| **B1（现在做）** | P0-1、P0-2 | 无 | 相关测试绿 + `npm run vendor && npm run release:check` 绿 + CHANGELOG 记一条 |
| B2（先测后做） | P0-3、P3-2 | 企业账号 / 可用额度 | 实测结论写进 `docs/`，成立才排期 |
| B3 | P1-1、P1-2、P1-3 | B1 合并 | 见 §4 入口 |
| B4 | P2-1、P2-2、P3-1、P3-3 | 无（P2-1/P2-2 需控制台 + 面板两边同步） | 见 §4 入口 |
| 只评估 | P2-3、P2-4、P2-5 | 产品确认范围 | 一页可行性结论，不改代码 |

每批通用红线：

- 桥 `bridge/workbuddy-bridge.mjs` **单文件自包含**，不 import `config.mjs`；新增 `numEnv()` 同步三处：`config.mjs`（`config.bridge` + `bridgeEnv()` 注入）、`lib/config-schema.mjs`、桥内 `numEnv(...)`。
- 改桥后必须 `npm run vendor`（`dsh-plugin/vendor/bridge/` 有副本，`vendor:check` 会拦）。
- 登录文件只读；令牌、uid 全量、上游错误正文不进日志 / 响应头。

## 1. B1-A｜P0-1 换号只救「确定未扣费」的失败

### 1.1 现状核对（已逐条看过代码）

- 入口：`callUpstreamWithChannelFallback`（`bridge/workbuddy-bridge.mjs:9115`）。
- 循环：`for (let hop = 0; hop < 8; hop += 1)`（L9167）—— `hop` 是**换号次数**，不是总尝试数。
- 可换号集合：`const worth = ['rate_limit','quota','session_dead','account_restricted','server','network'].includes(kind)`（L9183）。
- kind 归一（L9173-9175）：`status === 0 → 'network'`；网关边缘 401/403 → `'gateway_auth'`；`kind === 'auth'` 也被改写成 `'gateway_auth'`；非网关 403 是 `'account'`。
- `classifyUpstreamFailure`（L9001）**不产出** `credential_rejected`：12153 / Offline user session → `session_dead`（L9028-9030）；`credential-rejected` 只是 `outcomeFromKind` 里的健康结论（`lib/account-health.mjs:106-107`）。
- 健康写入在 worth 判断**之前**（L9179-9182）：不换号仍会记失败；`mergeProbe` 保证瞬时失败不覆盖结论性记录（`lib/account-health.mjs` 的 `mergeProbe`）。
- 结果元数据：`attempt.failover = { from, attempts, failures }`（L9208）；目前没有换号响应头。
- 与设计文档的出入：设计矩阵写 `network → unavailable（60s）`，现网 `outcomeFromKind('network')` 是 `failed`（60s）、`outcomeFromKind('server')` 是 `unavailable` 但冷却 `COOLDOWN_UNKNOWN_MS` = **30 分钟**（`lib/account-health.mjs:15,110-111`）。B1 **不改映射**（见 §1.5 边界）。

### 1.2 改动

1. **上限可配**（L9167 循环前）：
   ```js
   const maxHops = numEnv('WORKBUDDY_FAILOVER_MAX_HOPS', 2, { min: 0, max: 4, integer: true });
   for (let hop = 0; hop < maxHops; hop += 1) { ... }
   ```
   - `maxHops = 0` → 只发 1 次请求；默认 2 → 最多 3 次尝试（首次 + 2 次换号），与设计一致。
   - 400ms 换号间隔（`WORKBUDDY_FAILOVER_GAP_MS`，L9195）保留不动。
2. **收敛可换号集合**（L9183）：模块常量区（或函数顶部）定义
   ```js
   // 只救「上游明确证明未处理、未扣费」的失败：限流 / 额度耗尽 / 会话失效 / 账号风控。
   // 5xx 与网络中断可能已计费，换号会重复扣费 → 不换。gateway_auth / account / channel /
   // model_busy / queue / client 换号无效 → 不换。
   const SWITCH_WORTHY = new Set(['rate_limit', 'quota', 'session_dead', 'account_restricted']);
   ```
   判定处改 `if (!SWITCH_WORTHY.has(kind)) break;`。
   - 不要为「对齐设计文档」硬加 `credential_rejected`：现网无此 kind，加了是死代码；在注释里写明「若未来 classify 产出再补」。
3. **改注释**（L9147-9153 的块注释）：删掉「最终 5xx/网络失败」，改成新口径，否则注释与代码相反。
4. **换号响应头**（设计建议项，做）：三个协议出口 `if (attempt.fallback) res.setHeader(CHANNEL_FALLBACK_HEADER, ...)` 旁（L17405 / L18060 / L18351）各加一行：
   ```js
   if (attempt.failover && attempt.failover.attempts > 1) res.setHeader('X-WorkBuddy-Failover', String(attempt.failover.attempts));
   ```
   - `attempts = tried.size` 含首次，只有真换过号才 > 1；只写次数，不写账号 / uid / 正文。
5. **日志**：现有 `pool failover retry` / `pool failover done`（L9199、L9209）只打 kind / status / uid 前 8 位，无正文，保持；新路径不新增正文输出。

### 1.3 配置同步（缺一不可）

| 文件 | 改什么 |
|---|---|
| `bridge/workbuddy-bridge.mjs` | 上面的 `numEnv('WORKBUDDY_FAILOVER_MAX_HOPS', 2, { min: 0, max: 4, integer: true })`（桥自包含，读 `process.env`） |
| `config.mjs` | `config.bridge` 加 `failoverMaxHops: numEnv('WORKBUDDY_FAILOVER_MAX_HOPS', 2, { min: 0, max: 4, integer: true })`；`bridgeEnv()` 加 `WORKBUDDY_FAILOVER_MAX_HOPS: String(config.bridge.failoverMaxHops)`（`.env` 已由 `loadDotEnv` 灌进 `process.env`，此处显式覆盖保证控制台 / `bridge/launch.mjs` 起的桥一致） |
| `lib/config-schema.mjs` | `CONFIG_SCHEMA` 加 `WORKBUDDY_FAILOVER_MAX_HOPS: { kind: 'number', min: 0, max: 4, integer: true, fallback: 2, note: '单请求最多换号次数' }`（顺带补上一直没登记的 `WORKBUDDY_FAILOVER_GAP_MS`：`{ kind: 'number', min: 0, max: 10000, integer: true, fallback: 400, note: '换号间隔' }`） |
| `lib/config.test.mjs` | `FIELDS` 加 `failoverMaxHops: 'config.bridge.failoverMaxHops'`；非法值表加 `['WORKBUDDY_FAILOVER_MAX_HOPS', 'failoverMaxHops', 2]`；越界（`'9'`、`'-1'`）回退 2 一条 |
| `dsh-plugin/vendor/bridge/workbuddy-bridge.mjs` | `npm run vendor` 生成，不手改 |

### 1.4 测试（`bridge/pool-failover.test.mjs`）

现有 8 条用例只覆盖 429→成功、网关 401 不换、12153 换号，**没有任何用例断言 5xx / 网络会换号** → 不会出现「旧期望要改写」，只需新增：

1. **5xx 不换号**：`behaviors = { a1: '500', a2: 'ok' }`（桩已支持 `beh === '500'`，L68）→ 响应非 200、`chatSeen` 只有 `a1` 一次、无 `x-workbuddy-failover` 头。
2. **网络断开不换号**：给桩加 `beh === 'destroy'`（`req.socket.destroy()` 或首字节前 `res.destroy()`）→ 只有 1 次尝试、非 200。
3. **429 换号头**：在第一条 429 用例追加 `assert.equal(r.headers.get('x-workbuddy-failover'), '2')`。
4. **`MAX_HOPS=0`**：`a1=429-6004, a2=ok` + env `WORKBUDDY_FAILOVER_MAX_HOPS: '0'` → 仍只 1 次上游请求、非 200。
5. **`MAX_HOPS=1` 钉住「hops 不是 attempts」**：`a1=429-6004, a2=429-6004` + env `'1'` → 共 2 次尝试（不试第三号）。
6. **环境清理**：`isolatedEnv` 的 delete 列表（L121-128）补 `WORKBUDDY_FAILOVER_MAX_HOPS`。
7. 既有 12153 / 网关 401 / 插件来源换号用例保持原断言通过。

### 1.5 验收与边界

- 验收：`node --test bridge/pool-failover.test.mjs`、`node --test bridge/bridge.test.mjs`、`npm run test:lib`、`npm run check:types`、`npm run lint` 全绿；`npm run vendor && npm run release:check` 绿。
- CHANGELOG「未发布」段加一行：**可能已扣费的 5xx / 网络失败不再自动换号；换号上限默认 2 跳，可用 `WORKBUDDY_FAILOVER_MAX_HOPS`（0–4）调整。**
- 边界（不要顺手做）：
  - 不改 `outcomeFromKind`（`server → unavailable(30min)`、`network → failed(60s)` 保持；要改成设计文档的 60s 会影响 `noteFailureStats` 等其它调用方，另开一条）。
  - 不动 11128 救援阶梯（`rescueChannel11128`，L9238）；不改 `pickNextPoolAuth` 的同区过滤。
  - 媒体工具（`bridge-image.test.mjs` / `bridge-video.test.mjs`）的 5xx 重试另开一条，先读现有期望再定。
  - 不提供「恢复旧行为」的环境变量开关（计划原文明确：旧行为直接取消）。

## 2. B1-B｜P0-2 积分 `resource_points` 兜底

### 2.1 现状

- `fetchQuota`（L14999）的 `isCreditUnit`（L15078-15081）：`CapacityUnit` / `OriginUnit` 都缺失时 `!unit` 为真 → 按积分处理。
- 有单位但非 credits/credit（如 `point`）→ 进 `nonCreditPackages`（L15116-15119），不计 `total` / `packages`。
- 现有用例：`bridge/bridge.test.mjs:1964`「/v1/quota：资源点包(point)不计入积分余额（issue #37）」及 :2064 附近的本地求和用例。

### 2.2 改动

`isCreditUnit` 改三态（`bridge/workbuddy-bridge.mjs:15078`）：

```js
const isCreditUnit = (a) => {
  const unit = String(a?.CapacityUnit ?? a?.OriginUnit ?? '').trim().toLowerCase();
  if (unit) return unit === 'credits' || unit === 'credit';
  // 单位缺失时用子产品码兜底排除资源点；两字段都缺仍按积分（旧兼容）。
  const sub = String(a?.SubProductCode ?? a?.subProductCode ?? '').trim().toLowerCase();
  if (sub === 'resource_points') return false;
  return true;
};
```

- 开工前先抓一份真实 `get-user-resource` 响应核对字段拼写（`SubProductCode` 还是别的嵌套位置）；`/v1/quota` 的 `nonCreditPackages[].unit` 可用来对照。
- `entry.unit` 的兜底（L15114 `unit: unit || 'credits'`）要一起改：被 SubProductCode 排除的包单位本来是空的，写成 `'credits'` 自相矛盾 → 改成 `unit || sub || 'credits'`（或按实测字段名）。

### 2.3 测试与验收

在 `bridge/bridge.test.mjs` 的 issue #37 用例里补三个形态（或旁边新增一条，同样起桥 + 打桩上游）：

1. 单位缺失 + `SubProductCode: 'resource_points'` → 进 `nonCreditPackages`、不进 `total`、`unit` 不为 `'credits'`；
2. `CapacityUnit: 'point'`（无子产品码）→ 旧行为排除；
3. 两字段全缺 → 仍按 credits 计入。

验收：`node --test bridge/bridge.test.mjs` 绿；`npm run vendor && npm run release:check` 绿。

## 3. B2｜先验证再排期（不写代码）

- **P0-3 企业目录身份头**：⚠️ 计划原文的证据与代码现状不符 —— 目录请求走 `buildCatalogHeaders(auth)`（L6308）：桌面分支落 `buildHeaders`（L6258-6266），已带 `X-User-Id`（`claims.sub`，L2590）与 `X-Enterprise-Id`（`claims.enterprise_id`，L2591）；插件分支（L6297-6300）也带 `X-User-Id` / `X-Enterprise-Id`（或 `X-No-*`）。→ 先实测（企业账号对比官方客户端名册行数）；若仍缺行，根因大概率不是「没带头」，要在实测里换方向查（`X-No-*` 头、`/v2/enterprises/personal/models` 对部分账号单独 401 的既有注释 L13461、企业端点）。
- **P3-2 prompt cache 中途 system 追加**：按计划原文的实测协议（同一形状两次请求对比 usage 缓存字段）跑一次，需要可控额度账号；不成立就关掉。

## 4. B3 / B4｜后续批次的落点（开工前另出细案）

- **P1-1 账号池排序**：`pickNextPoolAuth`（L7823）现按候选顺序取第一个可用；新增纯函数 `rankPool(candidates, health, now)` 放 `lib/`（假时钟可测），排序键按计划原文；`pool-failover.test.mjs` 加 4 账号排序用例。依赖 B1 合并。
- **P1-2 续期参数与可观测**：`maintainPoolCredentialsOnce` / `startPoolRefreshTimer`（L7906-7928，提前量 `min(10 分钟, 寿命×25%)`，60s 心跳，`WORKBUDDY_ACCOUNT_VAULT_REFRESH=0` 可关）；按设计三加 `WORKBUDDY_RENEW_LEAD_MS` / `WORKBUDDY_RENEW_MAX_LEAD_MS` 与 `/health.renewal`；「默认提前量是否提到 5 天」先实测 refresh token 是否轮换再定。
- **P1-3 有效期展示**：先核对 `dsh-plugin/lib/client.js` 账号行有没有 `expiresAt` 倒计时；缺则按「控制台 + 面板两边同步」补齐（i18n、截图、两边用例）。
- **P2-1 三层能力授权**：`dsh-plugin/lib/index.js:2164` 的 `if (config.tools)` 改为按能力集合注册；5 个花费型工具：`workbuddy_generate_image`（L916）/ `workbuddy_image_status`（L1035）/ `workbuddy_generate_video`（L683）/ `workbuddy_video_status`（L820）与 `workbuddy_web_search`（L627），均在 `dsh-plugin/lib/tools.mjs`；验收 7 条见设计二。**面板与控制台两边同步**。
- **P2-2 逐模型开关**：先核对 `/v1/models` 是否透出 `can_disable_thinking` / `supports_images`；面板模型行加三项。
- **P3-1 11128 线索 / P3-3 说明书按需加载**：独立小项，随时可插。
- **P2-3 / P2-4 / P2-5**：只做可行性评估，不改代码。

## 5. 风险与回退

- P0-1 唯一行为变化：5xx / 网络不再换号后，原本靠换号「碰运气」成功的请求会直接失败 —— 这是设计目标（不重复扣费），CHANGELOG 写明。
- 配置写错（如 `WORKBUDDY_FAILOVER_MAX_HOPS=99`）→ `numEnv` 越界回退 2，不截断。
- 回退：单提交回滚，`vendor` 快照随源码一起回滚。
