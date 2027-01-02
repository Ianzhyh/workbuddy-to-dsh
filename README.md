<h1 align="center">WorkBuddy 本地 API 桥</h1>

<p align="center">
  <a href="https://www.dsh.so/artifact/workbuddy-to-dsh/?ref=badge"><img height="20" src="https://cdn.dsh.so/badge/workbuddy-to-dsh.svg" alt="dsh.so risk: low"></a>
  <a href="https://www.dsh.so/artifact/workbuddy-to-dsh/?ref=badge-install"><img height="20" src="https://cdn.dsh.so/badge/install/workbuddy-to-dsh@0.2.1-rc.3.svg" alt="dsh.so install verified (L5) on dsh 0.2.1-rc.3"></a>
  <a href="https://dshfind.com/zh/plugins/Ianzhyh/workbuddy-to-dsh?ref=badge"><img height="20" src="https://dshfind.com/api/badge/Ianzhyh/workbuddy-to-dsh?lang=zh" alt="dshfind listing"></a>
  <br>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/releases"><img height="20" src="https://img.shields.io/github/release/Ianzhyh/workbuddy-to-dsh?style=flat" alt="GitHub release"></a>
  <a href="https://www.npmjs.com/package/workbuddy-to-dsh"><img height="20" src="https://img.shields.io/npm/v/workbuddy-to-dsh?style=flat&amp;logo=npm&amp;logoColor=white" alt="npm version"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/stargazers"><img height="20" src="https://img.shields.io/github/stars/Ianzhyh/workbuddy-to-dsh?style=flat&amp;logo=github" alt="GitHub stars"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/forks"><img height="20" src="https://img.shields.io/github/forks/Ianzhyh/workbuddy-to-dsh?style=flat&amp;logo=github" alt="GitHub forks"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/LICENSE"><img height="20" src="https://img.shields.io/github/license/Ianzhyh/workbuddy-to-dsh?style=flat" alt="MIT license"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/package.json"><img height="20" src="https://img.shields.io/badge/node-%3E%3D18-339933?style=flat&amp;logo=node.js&amp;logoColor=white" alt="Node.js 18+"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.md#%E5%89%8D%E7%BD%AE%E6%9D%A1%E4%BB%B6"><img height="20" src="https://img.shields.io/badge/Windows-verified-0078D6?style=flat&amp;logo=windows&amp;logoColor=white" alt="Windows verified"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.md#%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B"><img height="20" src="https://img.shields.io/badge/macOS%20%2F%20Linux-CI%20parity%20(PRs%20welcome)-555555?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS and Linux parity"></a>
  <br>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.md#%E6%8E%A5%E5%85%A5%E4%BD%A0%E7%9A%84%E5%AE%A2%E6%88%B7%E7%AB%AF"><img height="20" src="https://img.shields.io/badge/OpenAI-compatible-412991?style=flat&amp;logo=openai&amp;logoColor=white" alt="OpenAI compatible"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.md#%E6%8E%A5%E5%85%A5%E4%BD%A0%E7%9A%84%E5%AE%A2%E6%88%B7%E7%AB%AF"><img height="20" src="https://img.shields.io/badge/Anthropic-compatible-D97757?style=flat" alt="Anthropic compatible"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.md#%E6%8E%A5%E5%85%A5%E4%BD%A0%E7%9A%84%E5%AE%A2%E6%88%B7%E7%AB%AF"><img height="20" src="https://img.shields.io/badge/Responses%20API-compatible-10A37F?style=flat" alt="Responses API compatible"></a>
</p>

> 🌏 English summary: [README.en.md](README.en.md)
> 🧭 **快速导航**：[快速开始（Win / macOS / Linux）](#快速开始) · [手机端 dsh-go](#在-dsh-里直接装) · [多号协同共用额度](#多号协同共用额度) · [接入客户端](#接入你的客户端) · [DSH 插件](#作为-deepseek-harness-插件使用) · [控制台](#控制台) · [配置与目录](#配置) · [致谢](#致谢)

把本机 **WorkBuddy** 的模型能力（DeepSeek / GLM / Kimi / MiniMax 等），
经一个本地桥变成本机的 **OpenAI 兼容**、**Anthropic 兼容**与 **OpenAI Responses**
三套接口 —— **Claude Code**、**Codex**、**opencode**、**Pi coding agent**、**Cursor**、**Trae**、
**Cherry Studio**、**NextChat**、**LobeChat**、**Open WebUI** 等任何支持自定义
Base URL 的客户端都能直连。

凭据有两种来源：已登录的 **WorkBuddy 桌面端**，或者 **控制台 / dsh 插件里的「插件登录」**——
**没装过桌面端也能用**，只需在浏览器完成一次授权（凭据由本机加密保管：Windows DPAPI / macOS 钥匙串 Keychain / Linux Secret Service / `0600` 文件密钥）。支持同区自有账号**多号协同共用额度与异常换号**。

另附一个网页控制台（状态 / 启停 / 账号与插件登录 / 用量分析 / 模型体检与测速 / 诊断 / 对话测试 / 客户端一键接入，内置 `⌘K` 命令面板、**舒适阅读模式**、长页**页面目录**与 `Alt+1–7` 切页快捷键），
**中 / 英双语**（右上角切换，选择记在本机），支持深浅色自动跟随系统与 5 套强调色，
以及一个可选的 **DeepSeek Harness（dsh）原生插件**（见下方说明）。

> **一句话**：WorkBuddy 的模型额度 → 本地 API → 你惯用的任意 AI 客户端。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/console-hero-dark.png">
  <img src="docs/console-hero-light.png" width="100%"
       alt="WorkBuddy 本地 API 桥网页控制台：左侧导航与运行状态栏、顶部快捷控制区，主界面展示 3 张核心遥测卡与 5 张状态摘要卡（桥进程、积分余额、令牌剩余、可用模型、当前账号、DSH 配置、凭据加密、上游端点），下方并排呈现等高的账号管理与插件登录面板">
</picture>


**关键词**（便于检索，按关心的问题分组）：

| 你在找什么 | 相关词 |
|---|---|
| 把 WorkBuddy 用起来 | WorkBuddy · WorkBuddy 本地 API · WorkBuddy 模型桥 · WorkBuddy 中转 · WorkBuddy 插件 |
| 接某个客户端 | **WorkBuddy 接入 Claude Code** · **WorkBuddy 接入 Codex** · **WorkBuddy 接入 Pi** · WorkBuddy OpenAI 兼容 API · WorkBuddy Anthropic Messages 兼容 · WorkBuddy Responses 兼容 · Claude Code 自定义 API · opencode / Pi coding agent / Cursor / Trae / Cherry Studio / NextChat / LobeChat / ChatBox / Open WebUI 接入 |
| 接 DeepSeek Harness | DeepSeek Harness 插件 · **在 DSH 里用 WorkBuddy** · WorkBuddy 接入 dsh · dsh workbuddy · dsh 模型路由 · provider workbuddy |
| 技术特性 | openai-compatible · anthropic-compatible · llm proxy · local model bridge · 零依赖 Node.js · 仅监听 127.0.0.1 · 本机凭据自用 |

### DeepSeek Harness 用户：一个插件装下全部能力

在 **DeepSeek Harness（dsh）** 里用上 WorkBuddy 的模型，本仓库提供的是
**原生 dsh 插件 + 本地 API 桥 + 可视化控制台**的完整组合 —— 装完模型直接出现在
dsh 的模型选择器里，日常需要的接入、管理、监控、运维能力也全在同一个插件内。

#### 一键即用：装完插件，三步开始对话

| 步骤 | 操作 | 需要配置 |
|---|---|---|
| 1 | 安装插件（dsh「添加插件」填 `workbuddy-to-dsh` / GitHub 地址 / tgz） | **无** |
| 2 | 设置 → WorkBuddy → 「账号」→「开始登录」（授权页自动打开） | **无** |
| 3 | 浏览器授权完成，回模型选择器选一个模型 | **无** |

- **没装桌面端也能用**：插件内设备码登录，不下载、不安装 WorkBuddy 客户端。
- **装了桌面端更省事**：已登录的账号自动复用，第 2 步都可以跳过。
- **不填任何东西**：不需要 API Key、Base URL、令牌、端口或环境变量；桥由插件自动拉起，控制台在第一次打开数据页时按需拉起。
- **国内 / 国际版自动预选**：登录区域跟随现有账号或桌面端域名，不用每次手动切。
- **模型选择器即时刷新**：登录、切号、重启桥后自动广播目录更新，不需要重启 dsh。
- **聊天页闭环**：未登录时空会话里直接「连接 WorkBuddy」；已有对话遇到凭据失效时，顶部胶囊位会变成登录入口。对话页顶部常驻「积分 N」（悬停看套餐余量 / 今日已用 / 最近一次，点一下刷新）；每轮回复末尾显示本轮积分（优先按本轮 tokens 与本地账本核对）。7 天内有积分到期时，胶囊会变黄（≤1 天变红），悬停可看到期明细；概览积分卡也会出现可关闭的到期提醒。
- **限流看得见**：账号页显示当前账号的额度上限/账号风控（带恢复时刻）；模型页给被限流/繁忙/排队的模型加标记；请求页可「仅看需要处理」，失败悬停直接给下一步建议。
- **模型名自带倍率**：选择器/聊天顶部直接显示 `DeepSeek-V4.1-Flash · ×0.11`，免费模型标「免费」，不用再翻模型详情。
- **凭据不裸奔**：DPAPI / 文件密钥 + AES-GCM 加密保存；同一账号的桌面/插件双凭据自动合并，401/403 自动接管。

<img src="docs/plugin-panel-first-run-login.png" width="100%"
     alt="首次安装的 dsh「账号」页：插件登录卡直接排在账号列表前面，区域已自动预选，点「开始登录」即可在浏览器授权">

#### 聊天页里，常用的都在手边

| 位置 | 显示 | 说明 |
|---|---|---|
| **模型名** | `DeepSeek-V4.1-Flash · ×0.11` / `· 免费` | 倍率来自模型目录，选模型时就能看到；不用点进详情 |
| **对话页顶部** | `积分 715` | 悬停看套餐余量 / 今日已用 / 最近一次调用 / **7 天内到期的积分**；余量 ≤30% 变黄、≤10% 变红，到期 ≤7 天也会变黄（≤1 天变红）；点一下强制刷新。读取失败时保留上次余额并标红；已有对话但未登录/凭据异常时，这里直接变成登录入口 |
| **每轮回复末尾** | `本轮 0.03 积分` | 优先用宿主给出的本轮 tokens 与本地请求账本核对，拿到实际扣费；旧宿主或核对不上时退回「最近一次已完成请求」估算并标 `≈`（悬停有说明） |
| **空会话欢迎区** | `连接 WorkBuddy` | 未登录时直接发起浏览器授权，不用先进设置页；成功后模型选择器自动刷新 |

> `×0.11` 是**积分消耗倍率**，不是人民币单价；免费模型直接标「免费」。
> 积分胶囊、登录入口、每轮成本都在 dsh 对话页；完整用量曲线、请求明细和 CSV 仍在设置页的「用量 / 请求」里。

能力清单：

| 能力 | 说明 |
|---|---|
| 零配置接入 | 不需要 API Key、不需要手填端点 —— 桌面端已登录就直接复用；**没装桌面端**可在插件里完成一次浏览器授权，凭据由插件 DPAPI / 文件密钥 + AES-GCM 加密保管 |
| 原生模型路由 | 运行时注册 `provider: workbuddy`，**不写任何配置文件**；上游加减模型自动跟随 |
| 模型管理 | 勾选启用 / 禁用、同步到 dsh、**体检**（可用性 · 消耗倍率 · 实测成本）、详情与 CSV 导出 |
| 账号切换 | 登录目录下多个账号一键切换（自动重启桥、清缓存）；**同一账号的多份登录快照自动合并成一行**（不会再看到两个一样的账号），可给账号起自定义名字便于区分 |
| 积分与用量 | 积分余额；1 / 7 / 30 天趋势（次数 / tokens / 积分）、积分排行、CSV 导出；**积分到期前 7 天在顶部告警条提醒**（可忽略一次，新到期包会再提醒）；**没有用量时给空态而不是一屏 0 图**；视频/图片单列提交次数与**消耗积分（提交前后余额差估算）**；企业/教育号自动走企业配额，不限量显示 `∞` |
| 缓存与成本 | 同一会话自动补稳定的 `conversation_id`（header + body），让上游前缀缓存真正命中；用量页与请求明细显示**上游回报的缓存命中率/命中 tokens**（没回报显示「—」，不写 0）；「账实差额」对比余额变化与本地账本，差额注明可能来自客户端内使用/估算 |
| 失败归因 | 失败统一分到 channel / account / auth / rate_limit / quota / tool_history / stream / upstream / request；请求页显示归因，概览对账号/通道/额度问题提示“不要连续重试” |
| 请求明细 | 逐条记录（模型 / 耗时 / token / 积分 / 结果），失败标红、上游错误码一键复制 |
| 环境诊断 | 逐项检查按优先级排序（红色项不解决，模型就不会出现）；含**客户端安装布局体检**（两个 WorkBuddy 客户端被装进同一目录会被点名并给出修法）；另有 CLI 自检 `doctor.mjs` |
| 对话测试 | 多轮流式对话，按轮次显示 token / 扣分 / 耗时，附桥日志 |
| 每日签到 | 自动签到（不开控制台也会签）+ 手动领取 |
| 同时服务其它客户端 | 桥讲 OpenAI / Anthropic / Responses 三套协议 —— Claude Code、Codex、opencode、Cherry Studio 等直接接入 |
| 视频生成（本地 API） | 文生视频 / 首尾帧 / 参考图三种模式，异步提交 + 查询（可长轮询，上游同步完成时 200 直接返回）+ 下载跳转；走 WorkBuddy 账号积分，详见 [`docs/VIDEO-GENERATION.md`](docs/VIDEO-GENERATION.md) |
| 图片生成（本地 API） | 文生图 / 图生图两种模式，异步提交 + 查询（可长轮询，上游同步完成时 200 直接返回产物/失败原因）+ 下载跳转；**另提供标准 `POST /v1/images/generations`**（URL/b64_json、同步等待/202 降级），Cherry Studio / Open WebUI 等可直接用；与视频共用临时 key 与错误契约，详见 [`docs/IMAGE-GENERATION.md`](docs/IMAGE-GENERATION.md) |
| 中英双语 | 控制台与 dsh 设置页（9 个标签页）全部双语，右上角 `EN` / `中` 切换 |

#### 在 dsh 里直接装

设置 → 插件 → 添加插件，直接填 npm 包名（推荐，v1.29.0 起已正式发布到 npm）：

```text
workbuddy-to-dsh
```

也可以走命令行（安装路线、验收清单与故障排查见 [docs/INSTALL.md](docs/INSTALL.md)）：

```sh
# 推荐：npm 直装（1.31.1 起支持 dsh 0.4，官方源已发布）
dsh plugin --profile desktop add workbuddy-to-dsh

# 备用：GitHub 直装（无需经过 npm）
dsh plugin --profile desktop add github:Ianzhyh/workbuddy-to-dsh
```

**手机端 `dsh-go`（原生适配协议 v1 + 侧栏内嵌登录 + 移动端触控优化）**：

- 在 `dsh-go`「插件」页添加 **`workbuddy-to-dsh`**（从旧 GitHub 源切换时建议先移除旧版），或在内置「终端」执行：
  ```sh
  (dsh plugin --profile web remove workbuddy-to-dsh || true) && dsh plugin --profile web add workbuddy-to-dsh
  # 下载慢可走国内镜像：
  npm_config_registry=https://registry.npmmirror.com/ dsh plugin --profile web add workbuddy-to-dsh
  ```
- **装完一定要在「引擎」页重启引擎**以加载新模块；详见 [dsh-plugin/README.md — dsh-go 原生客户端适配](dsh-plugin/README.md#dsh-go-原生客户端适配)。

> npm 上 `dsh-plugin-workbuddy` 已被他人占用（非本项目），**请务必填根包名 `workbuddy-to-dsh`**。

装完**重启一次 dsh**，模型选择器里直接多出 WorkBuddy。

> **插件登录需要 v1.8.0 或更高版本**。从 dsh 市场安装时请确认上架版本；
> 旧版（≤1.7.0）仍要求 WorkBuddy 桌面端登录态。

> ### ⚠️ 请先读这一段（免责与边界）
>
> **这是一个自托管的开源工具：欢迎自用、欢迎分享源码，但它是非官方路径，风险自担。**
>
> - **非官方路径。** 它依赖 WorkBuddy 未公开的上游协议与登录凭据格式（**插件登录
>   不需要桌面端**，但同样走非官方设备码接口）。上游随时可能改动协议或收紧风控
>   （已经发生过——见[故障排查](docs/TROUBLESHOOTING.md)里的真实案例），**可用性
>   无任何保证**，且**不承诺任何兼容性**。把它当作「随时可能需要更新甚至失效的
>   互操作性实现」，而不是稳定服务。
> - **只驱动你自己的本机账号（支持本机自有账号协同）。** 它只使用**你自己机器上已登录或明确授权**的自有账号；开启「多号协同 / 自动换号」时仅在你本机同区自有账号间按并发与临期优先分流或容错切换，**严禁**用于汇聚第三方账号、公网池化中转、代他人调用或任何形式的转售 / 托管服务（多号协同与换号的风险与合规由使用者自行承担）。
> - **请确认你符合 WorkBuddy 的服务条款。** 使用前请自行阅读并确认；若条款不允许，
>   请不要使用本项目。
> - **无担保。** 按 MIT 许可"按现状"提供。作者不对账号风控、额度异常或任何损失负责。
>   若你需要长期稳定、可商用的模型接入，**请申请官方 API**。
> - **自担风险的分享是欢迎的**：转发仓库链接、写教程、提 PR 都可以；但请**不要**
>   打包转售、绑定付费，或以本项目名义收集任何人的凭据。
>
> 兼容性分档见 [`docs/COMPATIBILITY.md`](docs/COMPATIBILITY.md)；上游失效/项目停更时
> 怎么退回官方客户端、数据在哪，见 [`docs/SUNSET.md`](docs/SUNSET.md)。安全报告方式见
> [`.github/SECURITY.md`](.github/SECURITY.md)。

### 这个项目与同类工具的关系

- **方向与 [claude-code-router](https://github.com/musistudio/claude-code-router) 相反**：
  CCR 把别家的 API **注入** Claude Code；本项目把 Claude Code 等**发给 WorkBuddy 的
  模型额度导出**成标准 API——两者互补而非竞争。
- **与公共 WorkBuddy2API 中转服务的差异**：本项目刻意保持
  **本机自用 · 不落明文凭据 · 零运行时依赖 · 自包含**（桌面凭据现取现解；
  插件登录凭据由 Windows DPAPI / macOS Keychain / Linux Secret Service + AES-GCM
  加密保存）；支持用户在本机将自己的多个同区自有账号协同共享额度或异常切号，但坚决不做
  公网中转、第三方托管或批量转售。
- 上游协议是**未公开接口**：所有同类项目都在同一片雷区里，失效与修复是常态。
  本项目的对策是[把排查写清楚](docs/TROUBLESHOOTING.md)（症状、证据、处置），
  而不是承诺稳定。
> - 详细的风险与边界见 [注意事项](#注意事项) 与 [docs/SECURITY.md](docs/SECURITY.md)。

**本仓库还提供一个 DeepSeek Harness 原生插件**（[`dsh-plugin/`](dsh-plugin/README.md)）：
装进 dsh 后，模型选择器里直接多出 provider `WorkBuddy`，设置里多一页 9 个标签页的数据面板；
插件自带桥与控制台，拷一个文件夹就能用。**它是可选的** —— 不用 dsh 的话，
前面说的本地 API 照常可用，只是没有那个原生集成。

只在本机回环地址上工作，不对外暴露，不内置任何密钥。

```sh
# ── 第 1 步：跑起来（所有用法都需要，与 dsh 无关）──────────────────────
git clone https://github.com/Ianzhyh/workbuddy-to-dsh.git
cd workbuddy-to-dsh
# Windows：双击 启动.cmd —— 桥和控制台都会自动起来，不需要 npm install
# macOS / Linux：bash scripts/start.sh

# 或者只要桥、不开控制台：
bridge\start-bridge.cmd        # Windows
bash bridge/start-bridge.sh    # macOS / Linux
```

跑起来后，去控制台「客户端接入」页签拿 Base URL 与令牌填进你的客户端
（见 [接入你的客户端](#接入你的客户端)）。**到这里就已经能用了。**

```sh
# ── 第 2 步（可选）：再装进 DeepSeek Harness ──────────────────────────
# 只有用 dsh 的人需要。三种方式装的是同一个插件，任选一种。

# 方式一：一条命令直装（npm 或 GitHub，仓库根已声明 dsh.bundle）
dsh plugin --profile desktop add workbuddy-to-dsh
# 或从 GitHub 直装：
dsh plugin --profile desktop add github:Ianzhyh/workbuddy-to-dsh

# 方式二：release 附件（tgz 安装包，无构建、无需 allowBuilds 授权）
#   从 GitHub Releases 下载 dsh-plugin-workbuddy-<版本>.tgz 后：
dsh plugin --profile desktop add ./dsh-plugin-workbuddy-1.31.3.tgz

# 方式三：从源码（插件在 dsh-plugin/ 子目录，接第 1 步的 git clone）
dsh plugin --profile desktop add workbuddy-to-dsh/dsh-plugin
# 装完重启一次 dsh；之后：设置 → WorkBuddy
```

> 三种方式装的是**同一个插件**。方式一/二由 npm 装仓库根包（Loader 行 name =
> `workbuddy-to-dsh`，对应根目录的 cordis.patch.yml）；方式三按子目录安装
> （name = `dsh-plugin-workbuddy`，对应 dsh-plugin/cordis.patch.yml）。
> 两份 patch 除 name 外完全一致，改动时需同步。

> 插件是**自带一切**的独立包（`npm run vendor` 生成的 `vendor/` 里含桥与控制台），
> 可以直接把 `dsh-plugin/` 文件夹拷给别人，对方不需要本仓库。
> 安装路线、验收清单与九条故障排查见 [docs/INSTALL.md](docs/INSTALL.md)。

---

## 它解决什么问题

WorkBuddy 的上游后端本身就讲 OpenAI 协议，官方只是没有开放公开入口，鉴权依赖桌面端
的登录会话。所以就协议层面而言，只需要一个薄薄的转发层。

真正的工程难点在于**从 WorkBuddy 5.6.0 起，官方开启了 AtRest 加密**：登录文件里的
`accessToken` / `refreshToken` 从明文 JWT 变成了 AES-256-GCM 信封，而解密密钥不落盘、
只存在于客户端进程内。这让所有在进程外读取该文件的既有工具全部失效。

本项目的做法是**请客户端自己完成解密**：以 `ELECTRON_RUN_AS_NODE=1` 运行
`WorkBuddy.exe`，调用它自己的原生绑定 `loggerGet()`，由客户端交出它本来就在用的
那把密钥。**没有任何密钥被写进代码或磁盘，登录文件也始终只读。**

没装桌面端时走另一条路：插件的「插件登录」用设备码在浏览器完成授权，桥直接使用
插件自己保管的凭据（Windows 用 DPAPI、其他平台用文件密钥保护密钥，AES-GCM 信封；不依赖桌面端进程）。

> 这里刻意不做「破解」：不逆向密钥派生、不硬编码密钥、不改写登录文件。
> 密钥始终由客户端进程提供，本项目只是把它的结果用起来 —— 这也是它能长期跟上
> 客户端版本变化的原因。实现细节见 [`lib/atrest.mjs`](lib/atrest.mjs)。

---

## 前置条件

| 条件 | 说明 |
|---|---|
| Node.js | **18 或更高**（开发验证于 22.22.2）。无 npm 依赖，无需 `npm install`。对话导入的会话日志读写依赖 `node:zlib` 的 zstd，需 **Node.js 22.15+**；低版本仅该功能给出明确错误，其它功能可用 |
| WorkBuddy 桌面端 | **已安装且已登录**，进程可用（模型由它铸造的令牌驱动）；**或者**不装桌面端，用 dsh 插件里的「插件登录」完成一次浏览器授权（凭据由插件加密保管，见 [dsh-plugin/README](dsh-plugin/README.md)） |
| DeepSeek Harness | 可选。只有要接入 dsh 时才需要；桥本身对任意 OpenAI 客户端都可用 |
| 操作系统 | **Windows**（主力环境完整验证）；**macOS / Linux** 已实现路径探测、钥匙串/密钥环、开机自启、菜单栏托盘与启动脚本并通过 GitHub CI 矩阵测试（macOS 关键路径已于 2027-01 在 Intel 真机验证，见下；Linux 仍以 CI 矩阵为准，**欢迎提交 PR 协助打磨体验**） |

> **复用桌面端登录态：Windows 完整验证，macOS 已实机跑通**：解密的密钥**不在本包里**，每次由
> WorkBuddy 客户端自己的 Electron 原生绑定现取。这条路在 Windows 上长期验证；2027-01 在
> **Intel Mac 真机（WorkBuddy 5.13.2）** 实测 `ELECTRON_RUN_AS_NODE` 取钥与信封解密可用
> （候选探测命中 `Contents/MacOS/Electron`，accessToken / refreshToken 均按 keyId 匹配解密成功），
> Turing 设备 SDK 亦在 darwin-x64 加载成功。其余平台请使用「插件登录」完成浏览器授权，
> 凭据由本机加密落盘保管。
>
> **插件登录不依赖这个二进制**。Windows 用 DPAPI 加密落盘；macOS / Linux 默认用
> 文件密钥 + AES-GCM 落盘（桥重启、更新插件都不需要重登）。容器部署请把
> `WORKBUDDY_CREDENTIAL_DIR` 挂到持久卷，并建议设置 `WORKBUDDY_CREDENTIAL_KEY`
> （密钥不落盘）。这条路径尚未实机验证，要试请按实验对待。

> 桥只驱动**本机已登录**的账号，不绕过任何鉴权，也不提供任何绕过方式。

---

## 快速开始

**三平台一步启动（零 `npm install`）：**

| 平台 | 启动入口 | 开机自启 & 凭据保护 |
|---|---|---|
| **Windows** | 双击根目录 `启动.cmd` | 静默后台启动控制台 + 系统托盘 · HKCU Run 注册表 · DPAPI 加密 |
| **macOS** | 双击根目录 `启动.command`（或 `bash scripts/start.sh`） | 静默后台启动控制台 + **原生菜单栏托盘**（`tools/tray-macos.swift`，`launch-tray.mjs` 按需 swiftc 编译） · `LaunchAgent`（`~/Library/LaunchAgents/io.workbuddy.bridge.plist`） · 钥匙串 Keychain · 无 swiftc 时可选 SwiftBar（`tools/swiftbar/workbuddy-bridge.5s.sh`） |
| **Linux** | 运行根目录 `./启动.sh`（或 `bash scripts/start.sh`） | `systemd --user` + XDG `.desktop` · `secret-tool` Secret Service / `0600` 密钥文件 |

> **实机说明（诚挚欢迎 PR）：** 维护者主力环境为 Windows，macOS 与 Linux 的启动器、LaunchAgent / systemd、Keychain / Secret Service 及客户端探测已对齐并在 CI 矩阵通过测试，但**尚未在作者真机上长测**。（2027-01 更新：Intel Mac 真机已验证桌面凭据复用、Turing SDK 加载、LaunchAgent 与原生菜单栏托盘，见 CHANGELOG。）如果你在 macOS / Linux 使用时发现更顺手的细节，**非常欢迎直接提 Pull Request**！

> **首次使用**：桥起来之后，去「客户端接入」页签拿到 Base URL 与令牌（或直接使用「一键接入」）填进你的客户端即可
> —— 见下方[接入你的客户端](#接入你的客户端)。
> 若用 DeepSeek Harness，建议直接安装原生插件（见上方一键命令），在 dsh 设置页的 WorkBuddy 分区中直接管理模型。

三个"不需要"：

- **不需要 `npm install`** —— 本项目零依赖
- **不需要改配置** —— 所有项都有合理默认值，`.env` 是可选的
- **不需要手工启动桥** —— 控制台会自动启动它（并复用已在运行的实例）

> 停止服务：托盘右键 →「服务状态 → 停止服务」，或「退出托盘（服务继续运行）」。想在前台看实时输出可运行 `node dashboard/server.mjs`（Ctrl+C 退出）。

不想开控制台也可以（用的是同一套配置）：

```sh
# 只起桥：
bridge\start-bridge.cmd        # Windows
bash bridge/start-bridge.sh    # macOS / Linux

# 命令行自检 / 备份：
node tools/doctor.mjs
node tools/backup.mjs          # --restore <目录> --yes 恢复
```

### 多号协同共用额度

当你在本机登录了多个**同区域**自有账号（桌面快照或插件浏览器 OAuth 均可），可以不再受限于单一账号配额：

- **开启方式**：在控制台 **「账号」→「多号协同与自动换号」** 开启阈值或切到 **「多号协同」**（也可以配置 `WORKBUDDY_POOL_MODE=dispatch`）；
- **核心调度策略**：
  1. **同会话粘性亲和（保留 KV 前缀缓存）**：同一对话连续请求优先走同一健康账号；
  2. **并发分流与临期优先**：多会话/高并发自动分散给空闲健康账号；有 **3 天内到期积分** 的账号自动优先消耗；
  3. **透明异常接管**：单账号 429 / 6004 / 余额耗尽时同请求无缝切到下一个健康账号（严格同区隔离：`cn` 与 `global` 互不混用）；
  4. **单号精细可控**：任意账号卡片都可实时点 **「暂停入池 / 恢复入池」**，无需重启桥，Hero 2 卡片会同步显示 `协同池 X 号 · 合计 Y 积分`。

---

### Windows 托盘与跨平台更新入口

`启动.cmd` 已经把「启动」和「托盘」合并成一个入口，不需要记任何命令：

- 双击 `启动.cmd`：后台静默起控制台 + 托盘（不留黑窗口），并自动打开控制台（`http://127.0.0.1:8792/`）；重复双击不会叠加服务或托盘图标
- 托盘图标可能在任务栏右下角「^」隐藏区里，启动时会弹一条气泡提示告诉你去哪找
- **双击图标** = 打开控制台；**右键图标**：打开控制台 / 查看实时日志 / 检测更新 / 服务状态（重启、停止）/ **开机自动启动：已开启 ✓ / 未开启** / 退出托盘（服务继续运行）
- 开机自启动也可以到控制台左下角 **「设置」** 页签里开关（与托盘菜单同一条注册表值；只写当前用户，不需要管理员）
- 上游更新：控制台「发现新的提交」弹窗 / 「设置」页 / 托盘「检测更新」/ `check-updates.cmd` 共用同一份基准（`dashboard/.upstream-state.json`），首次运行只记基准不打扰，出现新提交才提示
  - 「设置」页可开关「发现新提交时弹窗提醒」；弹窗和设置页都支持 **一键更新**（后台 `git fetch` + 快进合并，自动重启控制台与桥并刷新页面，不跳转 GitHub）；预览发现本地有未提交改动或本地提交分叉时，按钮会变成「保留本地修改并更新」（经确认后先 `git stash` 暂存改动、把上游提交 `merge` 进本地分支保留本地提交，更新后恢复暂存；发生冲突会取消并完整恢复原样）
  - 更新前会先**预览**本次将带来的提交列表与改动规模；更新过程有阶段与进度条（检查工作区 → 拉取 → 合并 → 重启桥 → 重启控制台）；完成后写入「更新记录」
  - 新版本控制台启动失败会自动**回退**到更新前的版本并拉起旧版；「设置」页的更新记录里也可以手动「回滚到上一版本」（工作区有未提交改动时拒绝）
  - **两条更新口径**：控制台弹窗 / 托盘 / 设置页看的是仓库 `main` 最新提交，一键更新针对源码检出目录（`git fetch` + 快进）；**插件面板的「更新」页按 GitHub Releases 检查插件新版本**（当前插件版本 vs 最新 Release `vX.Y.Z`），并支持**面板内一键更新**：自动下载并校验更新包（Release tgz；`github:` 根包安装取对应 tag 的源码归档）→ 备份将被替换的文件 → 原子写入（保留 `.env` / `.state.json` / 日志与用量账本），带下载速度与阶段进度条；中途失败自动回滚，更新记录里可手动「回滚」到上一版本；源码检出（`link:` / git 仓库）则走 `git fetch main` 快进；写完后重启 dsh 加载新的插件宿主代码（旧的手动升级命令折叠在「手动升级（备用）」里）

> 日志：`dashboard/server.log`、`dashboard/server.err.log`、`dashboard/tray.log`、`dashboard/tray.trace.log`。

### 把安装交给 Agent

不想照着文档一步步来？把下面这段话**整段粘给任意 AI Agent**（WorkBuddy 对话、
Claude Code、opencode…），它会替你完成判定 → 安装 → 验证，出错时自己查排错文档：

```text
请帮我在本机安装并验证 workbuddy-to-dsh（WorkBuddy 本地 API 桥）。步骤：

1. 环境判定：确认 Node.js 18+（node -v）。凭据二选一：WorkBuddy 桌面端已安装并
   登录过（Windows 下检查 %LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\ 里
   是否有 .info 登录文件）；或者没装桌面端，稍后在 dsh 插件里用「插件登录」。
2. 获取代码：git clone https://github.com/Ianzhyh/workbuddy-to-dsh 并进入目录。
   本项目零依赖，不需要 npm install。
3. 启动：Windows 双击根目录的 启动.cmd（或 node dashboard/server.mjs）——它会自动
   启动桥并打开控制台（http://127.0.0.1:8792）。
4. 验证：运行 node tools/doctor.mjs 自检全部通过；再请求模型目录（令牌见下）：
   curl -H "Authorization: Bearer <本地令牌>" http://127.0.0.1:8790/v1/models
   确认返回模型列表。
5. 若我是 DeepSeek Harness 用户：改用 dsh plugin add github:Ianzhyh/workbuddy-to-dsh
   直装插件，然后在 dsh 设置页的 WorkBuddy 分区完成模型注册并重启 dsh；
   没有桌面端就在「账号」页点「开始登录」，完成浏览器授权。
6. 遇到问题先读 docs/TROUBLESHOOTING.md，按里面的处置试过再带报错来问我。
全程只允许 127.0.0.1 本机回环，不要尝试改绑 0.0.0.0 或暴露到局域网。
```

---

## 接入你的客户端

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/clients-panel-dark.png">
  <img src="docs/clients-panel-light.png" width="100%"
       alt="控制台的「客户端接入」面板：上方为 Codex / Claude Code / opencode 一键接入与备份撤销区，下方展开「手动接入」后展示三套协议的 Base URL 与本地令牌、滑动分段客户端选择器（opencode / Claude Code / Codex / 图形表单 / 其它客户端）以及可逐项复制的配置片段">
</picture>

桥同时讲**三套协议**，填哪个地址取决于客户端讲哪套：

| 协议 | Base URL | API Key |
|---|---|---|
| OpenAI 兼容 | `http://127.0.0.1:8790/v1` | 本地令牌（见下方说明） |
| Anthropic Messages | `http://127.0.0.1:8790`（**不带 `/v1`**） | 同上 |
| OpenAI Responses（Codex） | `http://127.0.0.1:8790/v1` | 同上（写在 `~/.codex/config.toml` 的 `experimental_bearer_token`） |

> **Codex 为什么不能只改 Base URL？** 它说的是 **Responses 协议**，而桥的 `/v1` 那套
> 是 chat/completions；两者的事件流与请求体都不同，所以桥里做了一层真正的协议转换
> （CC Switch 靠一个本地路由进程做的事，这里内置了，不用再装中间人）。
> 注意网上仍在流传 `wire_api = "chat"`，**上游已经把它移除**，照抄会直接报错 ——
> `"responses"` 是现在唯一还能用的值。

**不想手抄配置？控制台面板最上面有「一键接入」**：它检测本机装了哪些客户端
（Codex / Claude Code / opencode / Pi），把 Base URL 与令牌**直接写进**它们的配置文件 ——
只动它自己的键（cc-switch 写过的节一字不动）、写入前整份备份、支持一键撤销、
写完拿配置里的令牌真打一次桥验证。不想开控制台也可以用命令行：

```cmd
npm run connect status          :: 各客户端的状态与将要改动什么
npm run connect apply codex     :: 写入（codex / claude / opencode / pi）
npm run connect apply codex --models glm-5.3,kimi-k3-1   :: 一次接多个模型
npm run connect verify codex    :: 静态读回 + 端到端验证
npm run connect undo codex      :: 撤销
```

**多模型**：勾选几个就接几个，其中一个作为主模型（客户端打开时用的那个）。
改完勾选要**点一次「重新写入」**才会进客户端（勾选只改面板状态，不碰你的配置文件）；
写完之后那行显示的个数会跟着**真正写进去的那批**走，两边不一致时不会互相遮掩。
四个客户端的机制不同，写进去的形状也不同 —— 但都是客户端**自己认**的写法：

| 客户端 | 写什么 | 在客户端里怎么切 |
|---|---|---|
| opencode | provider 下的**模型表**（`models`） | TUI 里直接选 |
| Claude Code | **`modelPicker`** 列出勾选的模型（**只有一个也写**，替换掉内置列表） | `/model` 选择器 |
| Codex | **模型目录文件**（`model_catalog_json`） | `-m <模型>` 或模型选择器 |
| Pi coding agent | `models.json` 的 `providers.workbuddy.models`（不动 `settings.json`，不替你改默认模型） | `/model` 或 `--model workbuddy/<id>` |

> Codex 的目录是**合并**的：`model_catalog_json` 已经指向别人的目录时（cc-switch 就是
> 常见的一种），原条目一条不动，只补桥这边缺的；撤销连那份文件一起还原。
> 本机找不到可用的目录模板时**不生成**，界面会直说"只能接一个模型"，不硬编造。

> **opencode 的配置文件名**：官方同时认 `opencode.json` 与 `opencode.jsonc`
> （JSON with Comments）。我们**挑你已有的那个改** —— 你那份叫 `.jsonc` 就改 `.jsonc`，
> 不会在旁边多造一个 `.json`（按文档优先级那会盖住你自己的文件，把你写在里面的
> 设置顶掉）。两个都在时用 `.json`。
> 注意：JSON 这条路写入会**重排成 2 空格缩进**，`.jsonc` 里的注释会一并丢掉
> （写入前整份备份、可撤销，界面也会提示"该文件会被重新排版"）。

**不改我的配置（Codex 的 profile 通道）**：如果你不想让接入动到 `~/.codex/config.toml`，
可以用 profile 这条**零写入**的路 —— 它只写 `$CODEX_HOME/workbuddy.config.toml`，
你原来的配置**一个字节都不动**：

```cmd
npm run connect profile codex            :: 只写 profile 文件，基础配置不动
codex -p workbuddy                       :: 用这个 profile 启动 Codex
npm run connect undo codex-profile       :: 不想要了就删掉（基础配置始终没被碰过）
```

面板里等价的操作：Codex 那一行 →「详情」→ **不改我的配置（可选）** →「写入 profile 文件」。

依据是 Codex 自己的 `-p/--profile`（`codex --help`：*Layer `$CODEX_HOME/<name>.config.toml`
on top of the base user config*）。因为基础配置没被碰过，这条路**不需要**备份/撤销/
权限收紧那一整套安全网 —— 它是"便捷性与安全性同时更好"的那一档。

> ⚠️ **桌面应用不接受命令行开关**（`-p` / `-c` 都是 CLI 的参数），所以这条通道只对命令行生效。
> 用桌面应用的话仍然走上面那条"写基础配置"的路。界面与命令行都会把这条限制写出来。

**随时切回客户端自己的模型**：面板里每个客户端的「详情」里有一个**模式**区块，
在「走桥」与「客户端自己的模型」之间来回切（命令行：
`npm run connect native codex` / `npm run connect bridge codex`）。

切回原始模型会按记录把配置**逐键还原成接入之前的样子**（连注释与空行都在），
`model_catalog_json` 一并还原 —— 客户端打开时用的就是它自己原来那个模型，
模型选择器里也是它自己的清单。我们那份模型目录文件留在磁盘上但不被引用，
随时能一键切回来。切回原始模型**不需要桥在跑**（它只动配置文件），
所以"桥挂了、我又不想用桥了"这种时候照样能用。

> 它与「撤销接入」的分工：**撤销是拆掉**（记录归档、我们建的目录文件删掉，
> 再想用桥得重新接入一遍），**切模式是换挡**（记录与目录都留着）。
> 一个客户端能同时被接入多次、来回切多少次，"撤销"还原的始终是最初那一份配置。

**这块面板的纪律**（都是"界面不说假话"的具体做法，踩过坑才有的）：

- **读不到状态就说读不到**：接口 404 / 超时 / 返回形状不对时给出原因 + 「重试」，
  绝不挂着一句「正在读取接入状态…」永远转圈（实测踩过：控制台进程还在跑改动前的
  旧代码，`/api/connect` 回 404，面板从头到尾一个字都没渲染出来）；
- **「已接入」不是一个文件的存在性**：配置被手改过、桥换过端口/令牌，标签会变成
  「已接入，需重新写入」；反过来，你自己照片段抄进去的配置会被认成
  「已接入（非本控制台写入）」。已接入的行可以随时点**「验证接入」**——
  静态读回 + 拿配置里的令牌真打一次桥，失败结论直接落在标签上
  （「已接入，验证未通过」）；
- **「桥没起」与「桥在跑但不认这把令牌」分开说**：前者去点「启动桥服务」，
  后者去点「重启桥」。混成一句时用户会按错的按钮，然后卡住
- **写进去几个就显示几个**：面板上的「N 个模型」不许自己念自己那份勾选状态。
  写入成功后以服务端回报的**实际集合**为准（实测踩过：请求里漏发了勾选的那批模型，
  服务端于是把旧的又写了一遍，界面却一直显示用户勾的 5 个 —— 面板永远停在
  「需重新写入」，而用户没有任何办法看出差异，重启客户端多少次都一样）
- **"还没写入的勾选"要留住**：勾好但没点写入时刷新页面，不该回到配置文件里那批。
  选择存在浏览器本地（只存模型 id，不存任何凭据），刷新后恢复，并且真的发给服务端
  —— 只在界面上显示没用，预览与写入都得按它算
  （见 [TROUBLESHOOTING](docs/TROUBLESHOOTING.md)）；
- **布局按"一年看几次"排序**：主路径只有三行客户端（状态 · 名称 · 路径 · 操作），
  说明、三个接入值、各家配置片段、兼容性清单都收进折叠区 ——
  自己抄配置那条路照样完整，只是不再天天占着屏幕。

> 标了「本机未实测」的客户端：写入逻辑有往返单测，但本机没装它，
> 所以「它是否认这份配置」没法替你保证 —— 其余客户端仍走复制片段。

**指定接入模型**：一键接入默认为每个客户端写入桥对应的默认模型（Codex / Claude Code 用
`glm-5.3`，opencode / Pi 用精选集首个）。控制台面板里每个客户端都带一个「接入模型」下拉，写入前
可直接改；命令行用 `--model`：

```cmd
node tools\connect.mjs apply codex --model glm-5.3
```

所选模型会写进各客户端配置（Codex `config.toml` 的 `model`、opencode 的 `model`、Claude Code 的
`env.ANTHROPIC_MODEL`、Pi `models.json` 的 `providers.workbuddy.models` 列表），桥收到后精确命中目录即原样使用 —— 选什么就跑什么。写入前会校验该 id
在当前目录里，避免写错导致桥静默回退到别的模型。

> **本地令牌从哪来？** 首次启动时随机生成，控制台的「客户端接入」面板里直接显示并
> 可一键复制（页面上的值就是准的，不用去翻文件）。需要手动读时它在
> `<WORKBUDDY_DATA_DIR>/bridge-token`（默认 `%USERPROFILE%\.workbuddy-bridge\bridge-token`）；
> 也可在 `.env` 里用 `WORKBUDDY_LOCAL_TOKEN=` 显式指定。

控制台的「客户端接入」页签里有每个客户端的完整配置片段，点一下即可复制。

**兼容性分三档，如实标注、不夸大：**

| 客户端 | 协议 | 状态 |
|---|---|---|
| opencode | OpenAI | ✅ 已实测 —— 用其底层 AI SDK（`@ai-sdk/openai-compatible`）跑通生成 / 工具调用 / 流式。**接入**那一步：本机装的是桌面版（无头驱动不了），所以配置的**合法性**用官方 schema 验（`npm run check:opencode`，当前 16 个键全过），"桌面版真的读进去并调通"仍需人工点一次 |
| Claude Code | Anthropic | ✅ 已实测 —— 流式事件序列、`tool_use`、多轮 `tool_result` 往返均正确 |
| Codex | Responses | ⚪ 未在 Codex 内实跑 —— 但协议层是照 Codex 的**解析器源码**逐条对齐的（SSE 事件顺序、工具名分片重组、usage 三总数），并有单测覆盖 |
| Pi coding agent | OpenAI | ⚪ 未在 Pi 内实跑 —— `models.json` 按官方 `ModelsConfigSchema` 对齐（含思考档位映射），有临时目录往返单测覆盖；**一键接入**那一步已支持，但"客户端实际读进去"仍需人工确认 |
| Cursor / Trae | OpenAI | ⚪ 协议兼容，未在客户端内实测（Agent 模式依赖的工具调用桥侧可用） |
| Cherry Studio / NextChat / LobeChat / ChatBox / Open WebUI | OpenAI | ⚪ 协议兼容，未在客户端内实测 |

> 「协议兼容」= 这些客户端只用 `/v1/models` 与 `/v1/chat/completions` 两个端点，
> 桥侧已验证；但**没有真的装一遍跑通**，所以不写成「支持」。

**Claude Code 的模型名会被映射。** 它发的是 `claude-sonnet-4-…`，上游没有这些 id，
桥会映射到真实模型（默认 `glm-5.3`）。想指定就用 `WORKBUDDY_ANTHROPIC_MODEL=<上游真实模型 id>`；
走「一键接入」时会把你选的模型直接写进 `settings.json` 的 `env.ANTHROPIC_MODEL`，无需再设环境变量。
**你显式指定的模型名不会被悄悄换成别的模型**：上游目录里没有这个名字就直接报 404
（`WORKBUDDY_SKIP_MODEL_PREFLIGHT=1` 可放行给上游裁决）。

**Claude Code 的上下文窗口怎么开。** 它对**不认识的模型 id** 一律按 200K 假设窗口
（它不读 `/v1/models`），所以「一键接入」会额外写一行
`env.CLAUDE_CODE_MAX_CONTEXT_TOKENS=<该模型的上限>`（v2.1.193+ 认这个变量）；
dsh 面板里按模型设的上下文窗口也会落到这一行。多模型接入时取所选模型的**最小**上限
（`/model` 切到小窗口模型后不会虚报）；**目录冷启动、上限未知时不写**这一行 ——
写任何数字都是猜。老版本 Claude Code 认不了这个变量，
可以给模型名加 `[1m]` 后缀（桥会剥掉后缀再匹配）。

**已知限制：知识库 / RAG 用不了。** 上游只提供对话模型，没有任何 embedding 模型，
`POST /v1/embeddings` 会明确返回 **501**。需要 RAG 的客户端请另配一个 embedding
提供方——桥不做「假的向量」，那会让知识库看起来建成了、实际全是噪声。

---

## 作为 DeepSeek Harness 插件使用

<img src="docs/plugin-panel.png" width="100%"
     alt="装进 DeepSeek Harness 后的设置页：左侧是 dsh 自己的设置导航，右侧 WorkBuddy 一栏有概览 / 账号 / 用量 / 请求 / 签到 / 诊断 / 模型 / 对话测试 / 日志 九个标签页，概览页显示积分余额、网页搜索接入状态、需要你动手的事项、桥状态与操作按钮">

本仓库同时提供 **DeepSeek Harness 原生插件**（[`dsh-plugin/`](dsh-plugin/README.md)）。
**插件和「桥 + 网页控制台」是一套东西的两个前端，不是二选一** ——
用不用 dsh 都能用这个项目，只是装了插件多一层原生集成：

> **插件当引擎，控制台的全部功能搬进 dsh 设置页 —— 两个前端、一个后端。**

设置页右上角有 **`EN` / `中` 语言开关**，9 个标签页的界面文案全部双语
（与控制台同一套词条思路；上游数据保持原样不翻）：

<img src="docs/plugin-panel-en.png" width="100%"
     alt="同一个设置页切到英文：Overview / Account / Usage / Requests / Check-in / Diagnose / Model / Chat test / Log 九个标签页，概览页显示 Credit balance、Web search、Needs your attention、Status 与 Actions">
> 插件在 dsh 里注册原生模型路由、把**桥和控制台都管起来**（已在跑就复用，没跑就拉起）；
> **设置 → WorkBuddy** 里有 9 个标签页：概览 / 账号 / 用量 / 请求 / 签到 / 诊断 / 模型 / 对话测试 / 日志，
> 与控制台网页共享同一个桥、同一份 `.state.json`（账号切换等写操作由插件透传给控制台执行，
> 保证只有它写），在任意一边改，另一边同步变化。**按模型编辑输入/输出 Token 是插件面板
> 额外提供的能力**，控制台网页只读展示；原控制台照常可用。
>
> **资源占用**：桥常驻约 130MB。控制台另占约 80MB，但**默认不随 dsh 启动**：
> 第一次打开面板的数据页或执行 `workbuddy console` 时按需拉起，闲置 10 分钟自动
> 退出（页面打开期间会被轮询保活）。想常驻：`consoleAutoStart: true`；想让按需
> 拉起的实例不自动回收：`consoleIdleExitMs: 0`。

| | 装插件后 | 不装插件 |
|---|---|---|
| 模型注册 | 运行时注册 provider `workbuddy`，**不写任何配置文件** | 控制台写 `settings.yaml` + profile patch |
| 模型增删 | 动态跟随上游目录，改完即生效 | 需要重新勾选并保存 |
| 上下文 / 输出 | **dsh 模型详情顶部 与 控制台「可用模型 → 详情」都可编辑**（同一份偏好、所有客户端共用）：输入/输出并排滑块 + 数值框，自动 = 最高（模型上限 / 官方输出上限），改完自动保存 | 控制台「可用模型 → 详情」按模型编辑；`.env` 的 `WORKBUDDY_CONTEXT_WINDOW` 仅作全局默认覆盖 |
| 活动倍率 | 解析上游 `schedule`：夜间免费（hy4）23:00–08:00 自动显示免费/0，夜间折扣（glm）显示折后倍率，过期活动自动隐藏；插件登录来源会额外用桌面身份补抓促销规则（模型清单仍用插件身份，不丢 v2 独有模型）；dsh/面板/控制台同源 | 静态倍率，需自己看公告 |
| 桥的启停 | 插件自动复用/拉起 | 控制台按钮，或 `启动.cmd` |
| 数据界面 | **dsh 设置页（9 个标签页）** + 控制台网页，两边同步 | 只有控制台网页 |
| 网页搜索 | **两种通道可手动切换**（WorkBuddy 本地桥 / DeepSeek 官方搜索）；默认启动后自动接入桥，令牌写独立引用，不覆盖 DeepSeek key | 需手动改 dsh 的 `web-search-deepseek` 配置 |
| agent 侧 | 10 个工具（含 `workbuddy_web_search` 原生搜索兜底、`workbuddy_generate_video` / `workbuddy_video_status` 视频生成与查询、`workbuddy_generate_image` / `workbuddy_image_status` 图片生成与查询）+ `/workbuddy` 命令 | 无 |

概览**最上方**的「网页搜索」独立卡片先回答**当前走哪条通道**（WorkBuddy 本地桥 /
DeepSeek 官方搜索 / 自定义端点 / 读不到配置），再按「配置 + 桥存活 + 令牌匹配」给出
就绪状态。插件启动、桥就绪后**默认自动接入**（issue #7）：用户显式配过 `baseURL` /
key / `searchProvider` 就完全不碰；桥换了端口或本地令牌轮换会自动自愈。

**切换通道是双向的、并且尊重你的选择**（issue #33）：卡片上有「切到 WorkBuddy 搜索」
与「切到 DeepSeek 官方搜索」两条命令。切到官方只摘掉插件写的桥地址与独立凭据引用
（`maxUses` 之类调参保留、`DEEPSEEK_API_KEY` 不动）；端点若是你自己配的第三方地址，
会先要一次确认再动。切换后自动接入**不会**再把它接回桥，也不会把"你选了别的通道"
显示成待办 —— 只有「走桥却没接好」才报警。也可以用 `WORKBUDDY_AUTO_WEB_SEARCH=0`
永久关闭自动接入。接入后插件会把桥令牌写进独立凭据引用、用 dsh 自己的 web 服务真搜
一次做自检，并保留最近一次的时间/来源数。

即使 dsh 内置搜索仍指向 DeepSeek（或 key 失效），agent 还可以用
`workbuddy_web_search` 工具直接走桥的 WorkBuddy 原生搜索，不依赖 dsh 的搜索配置。
视频同理：dsh 里可以直接让 agent 调用 `workbuddy_generate_video` 提交（文生视频 /
首尾帧 / 参考图），再用 `workbuddy_video_status` 查询；提交是计费动作，工具文案会明确
提醒不要重复提交。详见
[`dsh-plugin/README.md`](dsh-plugin/README.md#让-dsh-的网页搜索走-workbuddy不消耗-deepseek-钱包)。

```sh
dsh plugin --profile desktop add <本仓库路径>/dsh-plugin
```

装完**重启一次 dsh**（插件模块与客户端引导行只在启动时组装）。
两种方式可以共存：控制台照旧能开，桥是同一个进程；但**不要同时保留旧的手写
`llm-pi-ai.providers.workbuddy` 路由**——插件首次加载会自动把它清掉（先备份）。

> **诊断怎么认「打包安装」**：Electron 形态的 DSH 把 `@deepseek-ai/dsh-base` /
> `dsh-web-app` 这类**随安装提供**的 bundle 打进 `resources\app.asar`，普通 node
> 的 `existsSync` 穿不透归档 —— 旧版因此把它们报成「缺失」，还建议你去 profile 里
> `pnpm add`（那会与自带的那份形成双实例与代次冲突）。现在会读 asar 的索引头
> 确认（零依赖、只读几十字节；在 dsh 宿主进程里会临时关掉 Electron 的 asar fs
> 补丁，所以面板与命令行看到的是同一份事实），detail 里注明「N 个随安装提供」；
> 布局实在认不出来时只说「无法确认」，不报红。详见
> [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md#打包安装的-dshprofile-bundles-误报缺失)。

### 上下文窗口（Token）

<img src="docs/plugin-panel-models-detail.png" width="100%"
     alt="模型详情顶部：上下文窗口（Token）输入/输出两行，每行滑块与数值框；下方是采样参数、保存状态与模型元数据">

模型 → 详情顶部就是这张表单：

- **输入 / 输出并排**：输入 = dsh 上下文预算，输出 = 发给上游的 `max_tokens`；
  两行都是「滑块粗选 + 数值框精确」，支持 `128K` / `1M` / `131072`，留空 = 自动。
- **改完自动保存**：滑块松开、输入框失焦或回车即落盘；temperature / 思考强度
  仍点「保存修改」一起提交。
- **下一轮请求生效**：保存后下一次请求会按新预算解析（同一会话也生效）；
  用量弹层的分母可能还停留在上一轮，发一条消息即可刷新；切换模型后按
  该模型自己的预算解析。面板状态显示「当前配置」。
- **不会被官方默认误判**：模型自己的「默认输入 300K + 输出上限 384K」是合法
  组合；输入/输出共享窗口只做非阻断提示，模型上限/下限仍硬校验。
- **精确回填**：`131072` 不会显示成 `128K` 后再存成 `128000`；输出上限同时
  显示精确 tokens。
- 覆盖值会标「自定义」，可用「已自定义（N）」筛选；偏好写入
  `<DSH_HOME>/workbuddy-model-prefs.json`，旧的插件目录文件在启动时自动迁移。

细节、配置项与验证记录见 [`dsh-plugin/README.md`](dsh-plugin/README.md)。

---

## 控制台

打开 <http://127.0.0.1:8792> 后：

| 区域 | 能做什么 |
|---|---|
| 侧栏与命令面板 | 左侧固定工作区导航（全部面板 / 概览与用量 / 可用模型 / 对话测试与诊断 / 客户端接入）与底部常驻桥状态卡；内置 **`⌘K` / `Ctrl+K` 命令面板**，键盘快速跳转面板、触发启停/诊断或切换中英文与主题；顶部栏提供深浅色切换（默认跟随系统）与 5 套强调色 |
| 顶部提示条 | 只显示**需要处理**的事：桥不可用 > 令牌临期 > 新失败 > 未签到；桥不可用不可关闭，其余可一键折叠关闭。标签页标题同步反映状态（含「新失败 N」） |
| 操作条 | 启动桥、重启桥、停止桥、重新诊断、复制桥地址（供其它 OpenAI 客户端填 Base URL）、**复制诊断报告**；危险动作都有二次确认（会提示将打断几条请求）；「刷新」一次覆盖全部面板 |
| 遥测状态卡 | 3 张核心大卡（**桥进程** PID / 运行时长 / 目录模型数、**积分余额**与进度条、**令牌剩余有效期**）+ 5 张摘要卡（可用模型、当前账号、dsh 就绪度、凭据加密方式、上游端点） |
| 账号与插件登录 | 左右等高并排布局：左侧管理全部账号（自动合并同一账号的多份快照、别名、拖拽/上下排序、隐藏、**自动换号**滑动阈值切换与快照存档，不动登录目录文件）；右侧采用分组设置视图管理凭据来源、DPAPI / 文件密钥加密状态、浏览器一键授权与已授权插件凭据切换/登出 |
| 用量分析 | 支持 `24H / 1D / 7D / 30D / 12W` 时间窗与「调用 / Tokens / 积分」滑动分段切换；**双曲线趋势图**（当期曲线 + 累计虚线，悬停随光标展示模型拆解浮层）、**Token 构成环形图**（直显缓存命中省流比例）、**请求健康度与单次均耗条**、**按模型积分排行**与点击联动筛选明细表；支持导出 CSV 与清空账本 |
| 最近请求 | 逐条请求明细（时间 / 模型 / 流式与否 / 耗时 / token / 积分 / 结果），**失败标红**并显示上游错误码，**点失败标签可一键复制错误详情**，悬停还能看**建议动作**（换模型/换账号/等重置/压缩上下文等）；支持**模型筛选** +「仅看失败」+「仅看需要处理」+ 40 / 100 / 200 条叠加，可**暂停自动刷新**、**导出当前筛选的 CSV**；只含元数据，不含对话内容 |
| 每日签到 | 查看今日签到状态与连续天数，一键领取；**每日自动签到**默认开启（桥自带定时器，**不开控制台、不调模型也会签**；签完即停，不做多余的检测），失败会留痕、可关闭；下方另附跨账号签到汇总与一键全部领取 |
| 环境诊断 | 逐项检查，**按优先级排序**——红色项不解决，模型就不会出现；含客户端安装布局体检（国内版 + 国际版被装进同一目录会被点名并给出修法） |
| 可用模型 | 面向通用客户端的模型目录工作台：支持按状态筛选、隐藏未列出模型、按倍率排序、配置 **`/v1/models` 客户端默认拉取范围**（精选 / 勾选 / 全部）、批量可用性体检（可选探针体积与积分预估）、单模型手动**测速**（`tok/s` + 首字节延迟）、模型详情弹窗（ⓘ）与 CSV 导出（dsh 侧模型管理请直接在 dsh 插件设置页完成） |
| 对话测试 | **多轮对话**（带上下文）、按轮次分段、显示本轮 token / 扣分 / 耗时、回答可复制；支持 `max_tokens` / `temperature` / 思考强度采样参数与流式中断；底部可平滑展开桥实时日志抽屉（支持关键字过滤 / 只看错误 / 只看本次启动 / 清空） |
| 客户端接入 | 上方「一键接入」自动检测 Codex / Claude Code / opencode / Pi 并安全写入配置（写入前整份备份、可撤销、可一键切回原生模型）；下方平滑展开「手动接入」提供三套协议地址与本地令牌（点击即复制）、滑动分段客户端配置片段、逐字段表单指引与如实兼容性分档 |

每个数据面板的表头都显示「数据更新于 HH:MM:SS」，页面上出现的结论都能对得上时间。
所有图表均为**零依赖内联 SVG**，控制台前端源码位于 [`web/`](web/)（React 19 + TypeScript + Vite 6），编译后直接输出离线双文件到 `dashboard/public/`，**日常运行无需 `npm install`**。

控制台的所有接口见 [`dashboard/README.md`](dashboard/README.md#api)。

---

## 工作原理

桥同时讲**两套协议**，因为客户端说的是两套：

```
OpenAI 系客户端（opencode / Cursor / Trae / Cherry Studio …）
   │  POST /v1/chat/completions
   │
Claude Code
   │  POST /v1/messages            ← Anthropic Messages 协议
   ▼
bridge/workbuddy-bridge.mjs
   │  1. 注入鉴权头（桌面凭据现取现解；插件凭据解密后仅驻内存）
   │  2. 保证流式（上游不接受非流式请求）
   │  3. 请求体归一化（developer → system、tool_choice 对象 → 字符串）
   │  4. Anthropic ↔ OpenAI 双向翻译（仅 /v1/messages 这条路径）
   ▼
copilot.tencent.com/v2/chat/completions   ← 上游只说 OpenAI 协议，且只支持流式
```

**OpenAI 那条路径基本不做协议翻译**——上游本来就说 OpenAI 协议，桥只做上面 1–3
三件适配。**Anthropic 那条必须翻译**：Claude Code 的请求结构、响应结构、流式事件
格式都与 OpenAI 不同，光把 Base URL 指过来会直接 404。

两条路径最终汇到上游同一个端点，所以**用量、积分、账本、控制台是统一的**。

网页搜索另走 WorkBuddy 的原生 `POST /agenttool/v1/search`：桥暴露
`POST /v1/web_search`，并在 `/v1/messages` 识别 `web_search_20250305`。dsh 的
Web search provider 把接口地址指到桥后，搜索走 WorkBuddy 账号、**不消耗 DeepSeek
钱包**。插件启动后**默认自动接入**（用户显式配置过搜索后端则不动；可 `恢复接入前配置`
或 `WORKBUDDY_AUTO_WEB_SEARCH=0` 关闭），桥令牌写进独立凭据引用、不覆盖
`DEEPSEEK_API_KEY`，写完还会用 dsh 自己的 web 服务真搜一次做自检；自动失败的兜底是
`workbuddy_web_search` 工具（直接打桥，不依赖 dsh 搜索配置）。配置与验证提示词见
[`dsh-plugin/README.md`](dsh-plugin/README.md#让-dsh-的网页搜索走-workbuddy不消耗-deepseek-钱包)。

上游比 OpenAI 规范更严的地方（`developer` 角色、`tool_choice` 只认字符串、首条必须
是 `system`）都在同一次归一化里处理；缺的能力（embedding）明确返回 501 而不是伪造。
详见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

视频生成另走 WorkBuddy 的 Miora 产品网关：桥暴露 `POST /v1/videos`、
`GET /v1/videos/{id}` 与 `GET /v1/videos/{id}/content`，支持**文生视频、首尾帧、
参考图**三种模式。图片同源：`POST /v1/images`、`POST /v1/images/edits`、
`GET /v1/images/{id}`、`GET /v1/images/{id}/content`，支持**文生图 / 图生图**。
两类通常是异步任务（`202` + 轮询查询，可加 `?wait=N` 让桥代等）；上游有时同步跑完，
此时返回 `200` + `sync: true`，产物/失败原因就在提交响应里（图片实测常见），不要再按
id 查询。提交成功即按账号积分计费；临时 key 只驻内存，401 才换 key 重试一次，
429/5xx 不自动重提以免重复扣费。
媒体接口只接受本地管理令牌（普通 client key 仅聊天）；配置、参数、计费边界与实测
结论见 [`docs/VIDEO-GENERATION.md`](docs/VIDEO-GENERATION.md) 与
[`docs/IMAGE-GENERATION.md`](docs/IMAGE-GENERATION.md)。

---

## 配置

所有配置项都有合理默认值；完整清单（含中文说明）见 [.env.example](.env.example)。
机器可读的接口描述见 [docs/openapi.yaml](docs/openapi.yaml)（OpenAPI 3.1）。

统一配置真源是 [`config.mjs`](config.mjs)，优先级：
**进程环境变量 > `.env` > 内置默认值**。

```cmd
copy .env.example .env
```

常用项：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `WORKBUDDY_PORT` | `8790` | 桥监听端口 |
| `WORKBUDDY_LOCAL_TOKEN` | 首次启动随机生成 | 本地回环令牌，仅防同机误用，**不是**上游凭据。生成值落在 `<WORKBUDDY_DATA_DIR>/bridge-token`（默认 `%USERPROFILE%\.workbuddy-bridge\bridge-token`） |
| `WORKBUDDY_DATA_DIR` | `%USERPROFILE%\.workbuddy-bridge` | 运行期数据目录：state / 用量账本 / 本地令牌。**不要在安装目录里找它们**——换 tgz / 重装会丢 |
| `DASHBOARD_PORT` | `8792` | 控制台端口 |
| `WORKBUDDY_APP_EXECUTABLE` | 自动探测 | WorkBuddy 客户端路径 |
| `WORKBUDDY_IDENTITY` | `auto` | 出站客户端身份。默认按本机桌面端自动探测版本并伪装官方 5.13.2 桌面形状（目录与聊天都用 `WorkBuddy/<app> … CLI/<cli>` 三段式 UA + `X-Client-*` / `X-Root-Request-ID` / `traceparent`）；`legacy` = 退回旧的 VSCode 形状（上游收紧时的逃生门） |
| `WORKBUDDY_APP_VERSION` / `WORKBUDDY_CLI_VERSION` | 自动探测 | 手动覆盖桌面端 / 内置 CLI 版本（探测不到或做 A/B 时用） |
| `WORKBUDDY_DEVICE_TOKEN` / `WORKBUDDY_TURING_SDK_DIR` | 自动 / 自动发现 | CN 5.13.2+ 设备校验：自动从本机 WorkBuddy 的 `native/turing-sdk` 以子进程取 `X-Device-Token`（约 5 分钟后台刷新，token 只留内存）；设为 `off` 可关闭，`*_SDK_DIR` 可显式指定 SDK 目录（仅真实环境变量） |
| `WORKBUDDY_DEVICE_TOKEN_FILE` | 不设置 | 改从外部文件读设备令牌（裸 token 或 `{"token":"..."}`）；找不到本机 SDK 时的替代来源 |
| `WORKBUDDY_POOL_MODE` | 开启换号时默认 `dispatch` | 账号调度策略：`dispatch`（多号协同分流） / `failover`（仅异常换号） / `off`（关闭）；可在控制台实时切换 |
| `WORKBUDDY_POOL_EXCLUDE_UIDS` | 空 | 逗号分隔的 UID 列表：不参与自动调度，可在控制台一键暂停/恢复入池 |
| `WORKBUDDY_AUTH_FILE` | 自动定位 | 登录文件；未开启多号协同且只钉某一个桌面文件时使用 |
| `WORKBUDDY_CONTEXT_WINDOW` | 官方默认（多为 `300000`） | dsh 的上下文容量按模型解析。**推荐在插件「模型 → 详情 → 上下文窗口（Token）」里按模型单独调**（输入/输出改完自动保存；保存后下一轮请求按新预算解析，用量分母可能显示上一轮，发一条消息刷新；切换模型用该模型自己的预算）；本变量作为面板「自动」时的桥端默认值，也供不使用面板的其它 OpenAI 客户端使用，可钉到 `600000` / `1000000`（不超过模型上限） |
| `WORKBUDDY_ANTHROPIC_MODEL` | `glm-5.3` | Claude Code 的模型名映射到哪个真实模型（也可直接填上游真实 id） |
| `WORKBUDDY_ANTHROPIC_FAST_MODEL` | `glm-5.3-flash` | Claude Code 后台任务（标题生成、文件摘要）用的小快模型 |

完整列表见 [`.env.example`](.env.example) 与 [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md)。

> 改端口后需同步：控制台会按新配置启动桥，无需手工对齐。

### Docker（容器形态）

适合 **API key 网关模式**（`CODEBUDDY_API_KEY` 由外部注入）。桌面凭据模式需要
本机的 WorkBuddy.exe 取 AtRest 密钥，容器里没有——那种用法保持「本机 + 启动.cmd」：

```bash
docker build -t workbuddy-bridge .
docker run -d -p 8790:8790 -p 8792:8792 \
  -e CODEBUDDY_API_KEY=<key> \
  -e WORKBUDDY_LOCAL_TOKEN=<一串随机值> \
  -v workbuddy-data:/data \
  workbuddy-bridge
```

> 容器里没有桌面端可供读取，**必须显式给 `WORKBUDDY_LOCAL_TOKEN`**；不给时
> healthcheck 会如实判 unhealthy（不再用空 Bearer 假装健康）。`/data` 卷保存
> 账本与令牌，重建容器不丢。

非 root 用户运行，带 `/health` 健康检查。

---

## 目录结构

```
启动.cmd                   Windows 一键启动（静默后台 + 托盘 + 自动打开控制台）
启动.command               macOS 一键启动（后台控制台与桥 + 自动打开浏览器）
启动.sh                    Linux / macOS 终端一键启动入口
check-updates.cmd          Windows 手动检测上游更新
check-updates.command      macOS 手动检测上游更新
check-updates.sh           Linux / macOS 检测上游更新
config.mjs                 统一配置（唯一真源）
.env.example               配置样例
bridge/
  workbuddy-bridge.mjs     桥本体（AtRest 解密 + 请求体归一化 + Anthropic 兼容层）
  launch.mjs               按统一配置独立启动桥
  start-bridge.cmd         Windows 独立启动入口
  start-bridge.sh          macOS / Linux 独立启动入口
dsh-plugin/                DeepSeek Harness 原生插件（宿主端 + dsh 设置页）
  lib/index.js            插件入口：桥/控制台生命周期、原生模型路由、工具、命令
  lib/adapter.mjs         dsh 词汇 ↔ OpenAI 词汇（SSE → StreamChunk）
  lib/console.mjs         控制台进程管理（识别 / 复用 / 拉起）
  lib/consoleApi.mjs      控制台 API 白名单透传（设置页与控制台同步的关键）
  lib/client.js           客户端半边：dsh 设置里的 9 标签页（控制台全部功能）
  README.md               插件文档（安装、配置、验证记录）
dashboard/
  server.mjs               控制台后端（仅绑 127.0.0.1）
  public/index.html        控制台离线静态入口（由 web/ 构建产出）
  public/style.css         控制台样式表（由 web/ 构建产出）
web/                       控制台前端源码（React 19 + TypeScript + Vite 6，运行项目无需安装）
lib/
  atrest.mjs               AtRest 密钥获取与信封解密
  autostart.mjs            跨平台开机自启动（Win HKCU / macOS LaunchAgent / Linux systemd & XDG）
  failover.mjs             多号协同调度与异常切号策略（会话亲和 / 并发 / 临期积分优先）
  self-update.mjs          一键更新（git fetch + fast-forward，拒绝覆盖本地改动/分叉）
  config-schema.mjs        数值 / 枚举配置的取值校验（诊断页「配置取值」）
  diagnostics.mjs          环境诊断（页面与 CLI 共用；含客户端安装布局体检）
  dsh.mjs                  dsh 配置读取与模型注册写入
tools/
  doctor.mjs               命令行自检（doctor --json 可选）
  backup.mjs               运行期数据备份 / 恢复（含 SHA-256 清单）
  verify-atrest.mjs        凭据解密自检
  tray-start.mjs           托盘模式一键启动（启动.cmd 调用）
  restart-console.mjs      一键更新后重启控制台（等旧进程退出再拉起新进程）
  tray-manager.ps1         Windows 托盘图标与右键菜单（PowerShell 5.1）
  tray-actions.mjs         托盘动作（打开控制台 / 实时日志 / 检测更新）
  launch-detached.mjs      静默后台启动控制台（无黑窗）
  launch-tray.mjs          启动托盘宿主
  autostart.mjs            开机自启入口（登录时静默起控制台 + 托盘）
  check-upstream.mjs       上游更新检查 CLI（check-updates.* 调用）
  sync-contributors.mjs    自动同步 GitHub 贡献者墙与表格到中/英文 README
  swiftbar/                macOS SwiftBar 菜单栏状态脚本（workbuddy-bridge.5s.sh）
  dev/                     开发期探查脚本，日常无需使用
scripts/
  start.sh                 一键启动（macOS / Linux；仅源码自建，凭据解密未实测）
docs/                      架构、配置、排错、安全、接入链路审计、界面规范
```

---

## 注意事项

**务必了解的风险与边界**（定位与合规声明见文档最前面的 [⚠️ 请先读这一段](#️-请先读这一段)）：

1. **非官方路径。** 上游随时可能修改协议或封禁该方式，可用性无保证。团队或商用场景应申请官方 API 访问权限。
2. **不要绑 `0.0.0.0`。** 那等于把订阅额度暴露给整个局域网。项目全程只绑 `127.0.0.1`，请勿修改。
3. **登录文件只读。** 桥不会写回登录文件——这是有意为之，写入明文会破坏客户端的加密凭据存储。令牌刷新结果只留在桥的内存里。
4. **不落明文凭据。** 项目不内置、不记录任何令牌明文；桌面源每次请求现取现解，插件源用 DPAPI / 文件密钥 + AES-GCM 加密保存（密钥不可用时仅内存）。诊断只读取长度、账号与有效期。
5. **令牌有效期约 45 天。** 桌面端会自行续期；桥每次请求都重新读取并解密登录文件，因此只要客户端在正常使用就无需额外维护。插件登录的令牌会由桥在后台刷新并加密回写。
6. **额度归属登录账号。** 桥只转发登录账号的请求，消耗的是该账号自身的配额；控制台的「对话测试」也会消耗少量额度。
7. **合规。** 使用前请确认符合 WorkBuddy 的服务条款。详见 [`docs/SECURITY.md`](docs/SECURITY.md)。
8. **计费口径请自行核对。** 桥不引入任何新的计费——经桥的调用与在客户端里直接使用消耗的是同一份账号额度；但两种路径**是否按同一口径计入**取决于上游策略。建议连续几天对比控制台「用量统计」的积分合计与客户端内的用量页：量级与趋势应一致，出现系统性偏差就停止使用并排查（桥只在本地记账，不上报任何数据）。

---

## 社区与反馈

- **使用求助 / 报错提问**：[Discussions · Q&A](https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/new?category=q-a)
  —— 先搜一下已有讨论；提问时附上脱敏诊断包（`node tools\doctor.mjs --bundle`）。
- **功能建议**：[Discussions · Ideas](https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/new?category=ideas)
- **接入案例 / 工作流分享**：[Discussions · Show and tell](https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/new?category=show-and-tell)
- **维护者公告**：[Discussions · Announcements](https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/categories/announcements)
- **确定是 bug**：[开 issue](https://github.com/Ianzhyh/workbuddy-to-dsh/issues/new?template=bug.yml)；产品使用问题请优先走上面的 Q&A，issue 区留给可复现的缺陷。

> 不要在公开讨论或 issue 里贴令牌、`Authorization` 头、登录文件、账号 UID 或完整对话内容。安全问题请按 [`SECURITY.md`](.github/SECURITY.md) 私下报告。

---

## 致谢

这一版的很多修正来自使用者的真实反馈 —— 他们不只报现象，还把根因定位到具体代码行。
**代码贡献者**（有已合并 PR）与**问题定位者**（issue 里给出可复现步骤与根因）分开列，
因为两者对项目的价值不同、但同样关键。

### 代码贡献（已合并 PR）

<!-- AUTO-CONTRIBUTORS:START -->
<table>
  <tr>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/Ianzhyh" title="Ianzhyh: 项目作者与维护者（协议转换、AtRest 桥、控制台、DSH 插件与多号协同池）">
        <img src="https://github.com/Ianzhyh.png?size=96&amp;s=96" width="54" height="54" alt="@Ianzhyh" style="border-radius: 50%;" /><br />
        <sub><b>@Ianzhyh</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/BOIEN227" title="BOIEN227: PR #38 / #40：Windows 系统托盘、静默后台启动、开机自启与上游更新提醒设计">
        <img src="https://github.com/BOIEN227.png?size=96&amp;s=96" width="54" height="54" alt="@BOIEN227" style="border-radius: 50%;" /><br />
        <sub><b>@BOIEN227</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/CherishLJ" title="CherishLJ: PR #22 / #23：企业/教育账号配额接口对齐与链路加固（+406/−17）">
        <img src="https://github.com/CherishLJ.png?size=96&amp;s=96" width="54" height="54" alt="@CherishLJ" style="border-radius: 50%;" /><br />
        <sub><b>@CherishLJ</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/lenychang520" title="lenychang520: PR #2：补齐 `imageRequestPricing` / `imageRequestTarget`，修复 compact 崩溃（+175/−2）">
        <img src="https://github.com/lenychang520.png?size=96&amp;s=96" width="54" height="54" alt="@lenychang520" style="border-radius: 50%;" /><br />
        <sub><b>@lenychang520</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/fanyinghao" title="fanyinghao: PR #31：超过 64 字符的 MCP 工具名跨三协议可逆别名映射（+416/−56）">
        <img src="https://github.com/fanyinghao.png?size=96&amp;s=96" width="54" height="54" alt="@fanyinghao" style="border-radius: 50%;" /><br />
        <sub><b>@fanyinghao</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/liugangnhm" title="liugangnhm: PR #19（经 PR #20 并入）：Claude Code 的 `[1m]` 后缀与 1M beta 头">
        <img src="https://github.com/liugangnhm.png?size=96&amp;s=96" width="54" height="54" alt="@liugangnhm" style="border-radius: 50%;" /><br />
        <sub><b>@liugangnhm</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/secretZZy" title="secretZZy: PR #29：README 标点与排版清理">
        <img src="https://github.com/secretZZy.png?size=96&amp;s=96" width="54" height="54" alt="@secretZZy" style="border-radius: 50%;" /><br />
        <sub><b>@secretZZy</b></sub>
      </a>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/sti-233" title="sti-233: PR #41：识别 WorkBuddy 5.12.3+ `WorkBuddy-app.exe` 与 `versions/` 布局修复 AtRest 密钥获取">
        <img src="https://github.com/sti-233.png?size=96&amp;s=96" width="54" height="54" alt="@sti-233" style="border-radius: 50%;" /><br />
        <sub><b>@sti-233</b></sub>
      </a>
    </td>
  </tr>
</table>

> 由 [`.github/workflows/contributors.yml`](.github/workflows/contributors.yml) 与 [`tools/sync-contributors.mjs`](tools/sync-contributors.mjs) 根据 GitHub 仓库真实提交记录自动更新。

| 贡献者 | 并入内容 |
|---|---|
| [@Ianzhyh](https://github.com/Ianzhyh) | 项目作者与维护者（协议转换、AtRest 桥、控制台、DSH 插件与多号协同池） |
| [@BOIEN227](https://github.com/BOIEN227) | PR #38 / #40：Windows 系统托盘、静默后台启动、开机自启与上游更新提醒设计 |
| [@CherishLJ](https://github.com/CherishLJ) | PR #22 / #23：企业/教育账号配额接口对齐与链路加固（+406/−17） |
| [@lenychang520](https://github.com/lenychang520) | PR #2：补齐 `imageRequestPricing` / `imageRequestTarget`，修复 compact 崩溃（+175/−2） |
| [@fanyinghao](https://github.com/fanyinghao) | PR #31：超过 64 字符的 MCP 工具名跨三协议可逆别名映射（+416/−56） |
| [@liugangnhm](https://github.com/liugangnhm) | PR #19（经 PR #20 并入）：Claude Code 的 `[1m]` 后缀与 1M beta 头 |
| [@secretZZy](https://github.com/secretZZy) | PR #29：README 标点与排版清理 |
| [@sti-233](https://github.com/sti-233) | PR #41：识别 WorkBuddy 5.12.3+ `WorkBuddy-app.exe` 与 `versions/` 布局修复 AtRest 密钥获取 |
<!-- AUTO-CONTRIBUTORS:END -->

### 问题定位与思路

| 贡献者 | 贡献 |
|---|---|
| [@JokesLin](https://github.com/JokesLin) | macOS 上 `CFBundleExecutable` 探测失效（#13）；控制台常驻内存与发布包体积（#14）；**自动签到的多账号缺陷与搜索通道误报（#32 / #33）** —— 两条都给出了具体代码线索，不是只报现象 |
| [@liugangnhm](https://github.com/liugangnhm) | Claude Code 直连的模型名误路由与 200K 上下文（#18） |
| [@William-0406](https://github.com/William-0406) | DSH system 的 `@` 路径说明触发 11128 降级的定位与最小改写（#25） |
| [@OxOld](https://github.com/OxOld) | 打包安装的 DSH 上 `profile bundles` 误报核心 bundle 缺失 —— 定位到 asar 内路径与悬空 junction 两层成因，并给出分档修法（#26） |
| [@wflc](https://github.com/wflc) | Docker / NAS 部署下插件登录凭据每次都要重登（#16） |
| [@GodGavin](https://github.com/GodGavin) | 限流后自动切换账号（#17） |

> 上方代码贡献区由 GitHub Actions 自动同步仓库真实提交者；问题定位、方案建议与复现同学单独记录在「问题定位与思路」表中。若你贡献过代码但未出现，多半是提交邮箱未绑定 GitHub 账号，随时告诉我或提 issue 补充。

---

## 故障排查

| 现象 | 常见原因 |
|---|---|
| 模型没出现在 dsh 里 | 桥没启动 / 路由未生效 / profile bundle 缺失 |
| 诊断里 `profile bundles` 报缺失，但 DSH 明明能正常用 | 打包安装（Electron）的 DSH 把核心 bundle 放在 `resources\app.asar` **里面**，普通 node 进程看不见。新版会读 asar 索引确认（宿主进程里会临时关掉 asar fs 补丁），并在 detail 里注明「N 个随安装提供」；旧版（≤1.22.4 的部分场景）会误报。**不要**照旧版提示往 profile 里 `pnpm add @deepseek-ai/dsh-*` —— 那会与安装自带的那份形成双实例与代次冲突 |
| `settings.yaml` 不见了 | **正常**——DSH Desktop 0.2.0 已把它导入 profile 的 patch 层并归档为 `.imported` |
| `401 Authorization Required` | 令牌失效（重新登录）或凭据未解开 |
| `key fetch failed` | 客户端未找到或取不到密钥——自动探测覆盖 默认位置 / 磁盘扫描 / 进程与注册表，换目录重装后无需配置；看启动日志的 `client exe` 一行确认实际定位结果 |
| `envelope belongs to key ...` | 登录文件由另一个 build 写入（如国际版客户端），或装了多套客户端 |
| `spawnSync ... EBUSY` | 同步子进程调用没设置 `stdio: ['ignore','pipe','pipe']` |
| 选了错的账号 | 登录目录里有多个 `.info`，需显式指定 `WORKBUDDY_AUTH_FILE` |
| 页面显示「桥未运行」但进程还在 | 旧版本的 `/health` 会等上游目录抓取，冷缓存时超过控制台的 4 秒探测超时；新版已改为只读缓存 + 后台刷新 |
| 某个模型调不通 | 看控制台的「最近请求」——失败行标红并带上游错误码（如 `11102` 模型不可用、`11128` 请求结构不被认可），比翻原始日志快 |

> 「可用模型」上方若出现黄色提示条，说明有模型**已注册进 dsh 但已不在上游目录里**
> ——它们会留在 dsh 的模型列表里但调用必然失败，点提示条里的「清理并保存」一步清掉（自动备份），
> 「全选 / 加选免费」也会自动跳过体检结论为「不可用」的模型。

**先跑诊断，缺失项与修法会直接列出来：**

```cmd
node tools\doctor.mjs
node tools\doctor.mjs --bundle   :: 可分享的诊断包（版本/路径/PID/端口/vendor 指纹/最近失败，脱敏）
node tools\backup.mjs --out D:\wb-backup   :: 备份运行期数据（换机 / 重装前）
node tools\backup.mjs --restore D:\wb-backup --yes   :: 恢复（先停桥与控制台）
```

完整排查表见 [`docs/TROUBLESHOOTING.md`](docs/TROUBLESHOOTING.md)。

---

## 许可

MIT。本项目派生自若干公开项目，完整的来源与改动说明见 [`NOTICE.md`](NOTICE.md)。

与腾讯、WorkBuddy、CodeBuddy、DeepSeek 均无关联，未获其背书或支持。
