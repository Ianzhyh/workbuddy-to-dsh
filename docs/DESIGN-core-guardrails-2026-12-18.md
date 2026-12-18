# 核心护栏设计：换号边界、能力授权、无回写续期

> 2026-12-18 · 面向 `workbuddy-to-dsh`（桥 + dsh 插件）的可直接落地方案。
> 三项设计的共同原则：默认保守、花费可控、登录文件只读、状态可诊断。

---

## 设计一：成本安全换号（收紧 `pool failover`）

### 问题
`bridge/workbuddy-bridge.mjs` 当前把 `server`、`network` 也列为可换号失败（`worth` 数组）。这两类可能已经到达模型并产生扣费，换号重试会重复消耗积分；同时循环上限为 8 跳，单次请求的账号池磨损面偏大。

### 目标
- 只在**上游明确证明本次请求未被处理、未扣费**时换号。
- 可能已扣费的失败一律原样返回，不重试、不换号。
- 保留既有账号健康、同区约束、冷却与已有退避，不引入新状态库。

### 决策矩阵（唯一判定表）

| `kind`（现有分类） | 请求内换号 | 健康记录 | 说明 |
|---|---:|---|---|
| `rate_limit`（429 / 6004 / soft_rate） | 是 | `rate-limited`，按上游 `retryAtMs` | 429 前置拒绝，未进入推理 |
| `quota`（402 / 14018） | 是 | `out-of-credit`（结论性） | 额度耗尽，未生成 |
| `session_dead` / `credential-rejected`（业务 JSON 12153、`Offline user session not found`、refresh 401/403） | 是 | `credential-rejected`，记 `issuedAt` | 鉴权层拒绝 |
| `account_restricted`（11140） | 是 | `account-restricted` | 账号级风控 |
| `gateway_auth`（网关 HTML 401/403） | **否** | `gateway-auth`（瞬时，60s 冷却） | 可能是边缘跳拒绝，不证明账号坏 |
| `channel_reject`（11128 家族） | **否** | 不记 | 由现有渠道救援阶梯在同账号内处理 |
| `model_busy`（14003） | **否** | `model-busy`（2 分钟，按模型） | 模型级问题，换号无效 |
| `queue`（6020 / 6021 / 6022） | **否** | 不记 | 队列按模型/平台，换号仍在同一队列 |
| `client`（400 参数/上下文错误） | **否** | 不记 | 客户端问题 |
| `server`（5xx 或未识别 5xx 信封） | **否** | `unavailable`（瞬时 60s，仅影响后续独立请求） | **可能已计费** |
| `network`（status 0、超时、连接重置） | **否** | `unavailable`（瞬时 60s） | **可能已计费** |

### 实现约定（改 `callUpstreamWithChannelFallback`）
1. 将 `const worth = [...]` 替换为具名常量：
   `const SWITCH_WORTHY = new Set(['rate_limit', 'quota', 'session_dead', 'credential_rejected', 'account_restricted']);`
   （`classifyUpstreamFailure` 的实际 kind 名以现网为准，若 401 归为 `auth`，先映射成 `session_dead` / `credential_rejected` 再判断，不要放宽集合。）
2. 换号上限改为可配置：`WORKBUDDY_FAILOVER_MAX_HOPS`，默认 `2`（最多 3 次尝试），范围 `0..4`。
   - 同步 `config.mjs` 的 `numEnv` 与桥内联副本、`lib/config-schema.mjs`、相关测试。
3. 现有 `tried` 集合、同区过滤、候选 `usable/available/authInvalid/health.excludedBy/hidden/过期` 约束不变；`WORKBUDDY_FAILOVER_GAP_MS` 默认 400ms 保留。
4. 健康记录只写一次：在判定 `kind` 后写；不得把 `server`/`network` 覆盖到已有的结论性记录（沿用 `recordAccountHealth` 的「瞬时不得覆盖结论」规则）。
5. 响应头（可选但建议）：仅在发生换号时加 `x-workbuddy-failover: <attempts>`，不暴露账号 id、uid 或错误正文。
6. 日志：保留 `pool failover retry/done`，但 `kind` 禁止包含上游响应正文。

### 配置与兼容
- `WORKBUDDY_FAILOVER_MAX_HOPS`：`number`，`min 0 max 4`，fallback `2`，写入 `CONFIG_SCHEMA`。
- 旧行为（5xx/网络也换号）直接取消，不保留开关；在 CHANGELOG 明确「可能已扣费的 5xx/网络不再自动换号」。
- 媒体工具（图片/视频）：若现有逻辑对 5xx / 超时重试，也按同一矩阵收敛；仅在 429、额度耗尽、确定未建任务时换号/重试。

### 验收用例（写入 `bridge/pool-failover.test.mjs`，删除/改写旧期望）
1. 429 → 换号成功：日志含一次 `pool failover retry`，最终 200，响应头 `x-workbuddy-failover: 2`。
2. 500（带/不带 JSON 信封）→ **不换号**：候选账号未收到请求，响应为原 5xx。
3. 首字节后网络断开 / status 0 → **不换号**，单次尝试。
4. 网关 HTML 401 → **不换号**，账号健康为 `gateway-auth` 而非 `credential-rejected`。
5. 11128 → 不换号，走现有救援阶梯。
6. `MAX_HOPS=0` 时即使 429 也只发 1 次请求。
7. 两账号 429 → 11128：`attemptCount` 如实为 2，无循环。
8. 回归：原有换号成功路径的 `failover.attempts`、日志与响应的非 2xx 体保持原样。

---

## 设计二：三层能力授权与按需注册

### 问题
`dsh-plugin/lib/index.js` 目前以 `config.tools` 一个布尔值统管全部工具注册，其中包括会真实扣积分的图片/视频工具与消耗搜索额度的 `workbuddy_web_search`。用户开启工具总闸不等于同意模型自主花钱。

### 目标
- 把「供应商启用」「工具总闸」「花费型能力授权」拆成三层，互相不可替代。
- 未授权的能力**不注册**，而不是注册后拒绝。
- 升级不附赠花钱能力：旧配置 `tools: true` 不自动开启任何花费型能力。

### 三层模型
| 层 | 字段 | 默认 | 语义 |
|---|---|---|---|
| L1 宿主工具总闸 | `tools.enabled`（兼容现有 `config.tools`） | 现有默认不变 | 是否向 DSH 注册工具 |
| L2 能力授权 | `tools.capabilities.<cap>.enabled` | 全部 `false` | 是否允许注册该类工具 |
| L3 运行时条件 | 账号/区域/服务 | — | 已注册但未登录时返回 `NOT_LOGGED_IN`，不发请求 |

首期只收编三类花费型能力：
- `mediaImage` → `workbuddy_generate_image`、`workbuddy_image_status`
- `mediaVideo` → `workbuddy_generate_video`、`workbuddy_video_status`
- `webSearch` → `workbuddy_web_search`

只读/诊断类工具（status、models、usage、bridge）不新增 L2 键，继续受 L1 约束。

### 配置形状
```jsonc
{
  "tools": {
    "enabled": true,
    "capabilities": {
      "mediaImage": { "enabled": false },
      "mediaVideo": { "enabled": false },
      "webSearch":  { "enabled": false }
    }
  }
}
```
- 缺失 `capabilities`、能力键缺失、值为 `false` 或非布尔真值（`"yes"`、`1`）一律读成关闭；仅 `enabled === true` 为开启。
- 三个键按区域无关处理：任一区域已登录即可（工具内部沿用现有区域判定）；不要在配置层复制 region 矩阵。

### 注册与运行规则
1. 启动（apply）时计算注册集合：`registered = master && cap.enabled`。
   - 关闭的能力完全不调用 `tools.register`；其工具名不得出现在宿主工具清单中。
2. 开关变更后不热改注册表：设置面板保存后显示「需重启 DSH 生效」；状态接口返回 `reloadRequired: true`。
3. 已注册但当前未登录/区域不支持：工具被调用时返回结构化错误（`NOT_LOGGED_IN` / `CAPABILITY_UNAVAILABLE`），不发起上游请求。
4. 工具执行前的参数校验保持在注册后的 handler 中（如现有 `first_frame` / `size` 严格校验），错误不触发账号冷却。
5. 面板「能力」区块新增三枚开关，文案必须写明「开启后模型可在你未逐次确认的情况下消耗积分/搜索额度」，并显示当前 `enabled / registered / reloadRequired` 三元状态。

### 迁移
- 已有 profile 的 `tools` 布尔保持兼容；读取时迁移成 `{ enabled: <原值>, capabilities: 全部 false }`，不落盘也可。
- 新装默认：L1 开启（沿用现有默认）；L2 全关。
- 验收必须包含「升级路径」：旧配置 `tools: true` 启动后，注册清单中不得出现 image/video/web_search 工具。

### 验收用例
1. 空配置启动：`workbuddy_generate_image` 等 5 个花费型工具均未注册；`workbuddy_status` 等只读工具注册。
2. `tools.capabilities.mediaImage.enabled=true` 启动：仅注册图片一对工具；调用一次会发上游请求（用 stub 断言）。
3. `mediaImage.enabled=false` 但旧宿主缓存仍调用：返回 unknown/未注册错误，0 次上游请求。
4. 值写成 `"true"` / `1` / `{}`：均视为关闭。
5. 开启后保存：状态返回 `reloadRequired: true`，重启前工具清单不变，重启后出现。
6. 已开启但无账号：工具存在，调用返回 `NOT_LOGGED_IN`，且未发出任何网络请求。
7. 关闭 `tools.enabled`：全部工具均不注册（含只读）。

---

## 设计三：无回写后台续期（Credential Renewal Daemon）

> 修订（2026-12-18）：本仓库**已有**后台续期 —— `maintainPoolCredentialsOnce` / `startPoolRefreshTimer`（仅在开启池换号时运行，60 秒心跳，提前量 `min(10 分钟, 寿命×25%)`，结果写入自有保险箱，不回写登录文件）。因此本设计的落点应改为「续期参数可配 + 状态可观测 + 单飞与退避补齐」，而不是新建续期任务。最新差距与排期见 `docs/PLAN-gap-closure-2026-12-18.md` 的 P1-2。

### 问题
现有续期只在请求路径遇到 `expiresAt - REFRESH_SKEW_MS` 时触发（`REFRESH_SKEW_MS = 5 分钟`）。长期闲置的账号可能等到下次使用才刷新，此时 refresh token 可能已被别的客户端轮换；失败后表现为突然掉线，用户无从预判。

### 目标
- 在凭据到期前按「剩余寿命比例」提前续期，降低静默死号。
- 续期结果只留内存，**绝不回写** WorkBuddy 登录文件（保持 AtRest 信封与只读红线）。
- 任何失败都退避且有上限，单账号并发单飞。
- 默认安全：`WORKBUDDY_AUTO_RENEW=off`（需显式开启；上线稳定后再评估改默认）。

### 参数
- 模式：`WORKBUDDY_AUTO_RENEW = off | on`，默认 `off`；`on` 时只处理当前账号 + 已开启自动换号时的池候选（同区、最多 8 个）。
- 提前量：`lead = min(WORKBUDDY_RENEW_MAX_LEAD_MS (默认 5 天), lifetime × 0.25)`，其中 `lifetime = max(expiresAt - issuedAt, 0)`；`issuedAt` 取 `lastRefreshTime`，缺失时取 JWT `iat`，仍未知则回退现有 `REFRESH_SKEW_MS`。
- 最小提前量的下限不另设；`lifetime` 很小时 25% 自然更小；仅当 `lifetime <= 0` 或数据缺失才用 5 分钟兜底。
- 心跳：每 30 分钟 + 抖动 0–5 分钟；启动后 60 秒首跑。同一账号的 `nextAttemptAt` 未到则跳过。
- 并发：`Map<accountKey, Promise<boolean>>` 单飞；若该账号有在途聊天请求（复用现有活动请求计数）则推迟到下一轮。
- 退避：失败 30m → 1h → 2h → 4h → 8h 上限 12h；成功或检测到更新 `issuedAt` 时清零。
- 失败处理：
  - refresh 401/403 或 `invalid_grant` → 记结论性 `credential-rejected`（带 `issuedAt`），不再自动重试，等新凭据或手动测试；
  - 网络/5xx → 只记退避，不改结论性健康记录；
  - 成功 → 写内存凭据缓存（与现有 `memoryAuth` / 续期缓存同路径），更新 `renewState.lastSuccessAt`。

### 状态与可观测
- 仅内存结构（不新增磁盘文件、不落令牌）：
```ts
type RenewState = {
  lastTickAt: number;
  lastAttemptAt: number;
  lastSuccessAt: number;
  nextAttemptAt: number;
  failures: number;
  lastErrorKind: '' | 'network' | 'upstream' | 'invalid_grant';
};
```
- `/health`（或现有诊断端点）新增 `renewal: RenewState`，`doctor` 文本打印一行：`auto-renew: on · last ok 12:03 · next 14:00`；令牌、refresh token、账号名不出现。
- 日志只写 `auto-renew ok/skip/fail kind=... uidPrefix=...`，uid 只保留前 8 位或哈希前缀（与现有日志一致）。

### 与现有逻辑的关系
- 请求路径的按需刷新保持不变（到期或临近到期时仍即时刷新）；后台任务只是提前续期，二者共用单飞表，避免同时刷新。
- 取消/关闭：`WORKBUDDY_AUTO_RENEW=off` 时定时器不注册；运行中配置变更需重启桥（沿用现有 env 读取）。
- 不续期已过期的桌面文件（过期由现有请求路径处理并给出重登提示）；后台只处理「尚未过期但在提前量内」的凭据。
- 不回写任何登录文件；验收中用文件 hash + mtime 断言。

### 验收用例
1. `off` 模式：心跳不发起任何 refresh 请求。
2. 寿命 28 天：剩余 5 天内触发；剩余 6 天不触发。
3. 寿命 2 小时：剩余 30 分钟内触发；剩余 45 分钟不触发。
4. `issuedAt` 缺失且 `expiresAt` 存在：剩余 5 分钟内触发（回退 `REFRESH_SKEW_MS`）。
5. 单飞：到期瞬间并发调用 `ensureFreshAuth()` 与后台 tick，refresh 上游只收到 1 次请求。
6. 有在途请求时：本轮跳过，请求完成后下一轮执行。
7. 失败退避序列为 30m/1h/2h/4h/8h/12h 上限；成功清零。
8. `invalid_grant` → 健康记录 `credential-rejected`，`issuedAt` 写入；后续 tick 不再请求。
9. 续期成功后：`/health.renewal.lastSuccessAt` 更新；登录文件 mtime 与 sha256 均不变。
10. 关闭 `WORKBUDDY_AUTO_RENEW` 重启后：无定时器、无额外 refresh 调用。

---

## 落地顺序与验证

1. **设计一**（改动最小、风险最高优先）：改 `worth` 列表、加 `MAX_HOPS`、更新 `pool-failover.test.mjs` 与 `CONFIG_SCHEMA`；跑 `npm run release:check`。
2. **设计二**：先加配置解析与注册门（插件与测试），再改面板文案；跑 `test:plugin`、`check:types`、`vendor`（若动分发副本）。
3. **设计三**：在桥内新增独立 `lib/renewal.mjs`（纯调度 + 注入 refresh 函数，便于假时钟测试）与 `bridge/renewal.test.mjs`；接入 `start` 与 `/health`；最后跑 `release:check`。

三项均需遵守仓库既有红线：登录文件只读、令牌不落盘不进日志、新增 `numEnv()` 必须同步 `config.mjs` 与桥内联副本 + `config-schema.mjs`，新增桥模块必须同步 `vendor` 与打包清单。
