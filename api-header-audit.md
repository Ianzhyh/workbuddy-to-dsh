# `/api/*` 自定义头防护：调用方盘点与兼容性评估

日期：2026-12-20
范围：控制台 `dashboard/server.mjs` 的 `/api/*`；只评估，不改行为（按约定：证明不了兼容就不硬上）。

## 结论

**无法证明「所有 `/api/*` 都强制要 `x-workbuddy-panel: 1`」不破坏兼容**：

- 仓库内所有生产调用方里，还有 3 个内部/CLI 调用不带该头（见下表），可直接改；
- 但 `tools/dev` 里有 33 个脚本、9 个测试文件共 100+ 处调用不带该头，`dashboard/README.md` 还公开了 `curl http://127.0.0.1:8792/api/overview` 这类无头用法；
- 更关键的是**仓库外脚本/手工 curl 无法枚举**，强制全量加头属于破坏性接口变更，没有证据证明不会打断用户现有脚本。

因此本轮**不落地全局强制头**，只交盘点、残余风险演示和可选方案，等拍板。

## 现状闸门（已存在）

`dashboard/server.mjs:1989-2057` 一带：

1. `originAllowed` / `hostAllowed`：有 `Origin` 必须同源；无 `Origin` 放行（`<img>`/`<script>` 简单 GET 无 `Origin`）。
2. `Sec-Fetch-Site: cross-site` 请求若打到 `/api/*` → 403（上一轮新增）。
3. 写操作（非 GET/HEAD）全部要求 `x-workbuddy-panel: 1`。
4. `PANEL_ONLY_GET` 这些读接口要求该头：
   `/api/connect`、`/api/clients`、`/api/diagnose`、`/api/accounts`、`/api/account/archive`、`/api/account/safe-switch`、`/api/limits`、`/api/tps`、`/api/import`；
   以及 `/api/models?refresh=1`（会触上游重取）。

## 调用方盘点（静态扫描，2006 行命中逐条分类，证据为实际文件行）

### 1) 控制台前端 `web/src`（全部兼容）

- 统一入口 `web/src/lib/api.ts:26-29` 的 `api()` 和 `:65-68` 的 `connectRead()` 每个请求都注入 `x-workbuddy-panel: 1`。
- 仅有的两处直接 `fetch('/api/...')` 也显式带头：
  - `web/src/components/panels/ChatPlaygroundPanel.tsx:228-231`（`/api/chat`）
  - `web/src/components/panels/ModelsPanel.tsx:751-754`（`/api/probe`）
- 其余 `web/src` 命中（如 `ChatPlaygroundPanel.tsx:380`、`ConsoleContext.tsx:403/474`）都是拼路径后交给 `api()` 的调用，不是裸 `fetch`。

### 2) 插件 `dsh-plugin/lib`（1 处不兼容，需改）

- 带 `x-workbuddy-panel: 1`：
  - `dsh-plugin/lib/index.js:2915-2918` `GET /api/accounts`
  - `dsh-plugin/lib/index.js:3189-3192` `GET /api/accounts`
  - `dsh-plugin/lib/index.js:3236-3240` `POST /api/account/switch`
- **不带该头**：
  - `dsh-plugin/lib/console.mjs:196` `GET /api/version`（控制台 supervisor 取 build/pid；当前只有 `accept: application/json`）
  - 若全局强制，它会让 supervisor 版本探测失败，必须先补头。

### 3) 仓库脚本 / CLI（3 处不兼容，需改）

- 已带头：
  - `tools/tray-actions.mjs:111-114`（`/api/upstream-commits/check`，`x-workbuddy-panel: 1`）
  - `tools/tray-actions.mjs:139-142`（`/api/upstream-commits/update`）
  - `tools/tray-actions.mjs:170-175`（`/api/version`，`panelHeaders`）
  - `tools/tray-actions.mjs:232-233`（`POST /api/bridge/start`）
  - `tools/check-opencode-config.mjs:28,36`（`HEAD = { 'x-workbuddy-panel': '1' }`）
- **不带该头**：
  - `tools/restart-console.mjs:97` `GET /api/version`（健康探活）
  - `tools/tray-start.mjs:37` `GET /api/version`（启动探活）
  - `dsh-plugin/lib/console.mjs:196`（同上，归在插件）

### 4) 开发脚本与测试（不兼容面最大，机械但量大）

按 `fetch()/api()` 调用行统计（同一文件窗口 ±7 行找 `x-workbuddy-panel`/`PANEL`/`panelHeaders`）：

| 分组 | 涉及文件 | 调用行 | 带头 | 不带头 |
|---|---:|---:|---:|---:|
| `tools/dev` 脚本 | 33 | 92 | 5 | 87 |
| 测试文件（root/bridge/dsh-plugin tests） | 9 | 25 | 3 | 22 |
| `tools` 根 CLI | 4 | 7 | 5 | 2（`restart-console.mjs`、`tray-start.mjs`；`check-opencode-config.mjs:28,36` 的 `HEAD` 常量在扫描窗口外，手工核对带头） |
| `dsh-plugin/lib` 生产插件 | 2 | 4 | 3 | 1（`console.mjs:196`） |
| `web/src` | 13 | 62 | 62（含 3 处被静态扫描误计的 `api()` 路径拼接，实际仍走带头的 `api()`） | 0 真实 |

`tools/dev` 是本地验收/调试脚本（`tools/dev/test-*.mjs`、`shot-*.mjs` 等），被 `npm run` 或人工调起；如果只改代码不改它们，CI/本地验收会有大量 403，必须一起迁移。

### 5) 文档与仓库外调用方（不可证明）

- `dashboard/README.md:815`：`curl http://127.0.0.1:8792/api/overview`（无头，今天可用；若强制则断）
- `dashboard/README.md:816`：`curl http://127.0.0.1:8792/api/clients`（无头，**今天其实已经 403**，文档本身已过时，说明文档/外部脚本与闸门状态并不同步）
- `dashboard/README.md:817`：POST 示例已带 `-H "x-workbuddy-panel: 1"`
- `docs/TROUBLESHOOTING.md:1212`、`docs/SECURITY.md:126`：`/api/connect` 示例已带头。
- 根 `README.md:815-816` 是 Discussions 链接，不是 curl 示例（静态扫描曾误归到根 README，已手工核对更正）；`docs/CLIENT-CONNECT-AUDIT.md:108,118` 是记录旧漏洞的审计文本，不是现行使用说明。
- 仓库外：用户/第三方脚本、书签、监控、旧版插件/旧控制台组合无法枚举，**无法证明兼容**。

## 残余风险演示（真实控制台隔离进程，2026-12-20）

| 请求形态 | 结果 |
|---|---|
| 现代浏览器跨站 `GET /api/checkin`（`Sec-Fetch-Site: cross-site`） | 403（98B） |
| 旧浏览器形态 `GET /api/version`（`User-Agent: Mozilla/5.0` + 外站 `Referer`，无 `Sec-Fetch-Site`/`Origin`） | **200（108B）** |
| 旧浏览器形态 `GET /api/checkin`（同上） | **401/可达（1401B，打到上游桥）** |
| curl 无头 `GET /api/overview` | 200（1410B） |

含义：现代浏览器已被 `Sec-Fetch-Site` 挡住；但**不支持/不带 `Sec-Fetch-Site` 的老浏览器**仍能用 `<img>`/`<script>` 发跨站简单 GET，命中不需要面板头的读接口（`/api/overview`、`/api/version`、`/api/checkin` 等）。响应读不到（无 CORS），但若 GET 有上游/本地副作用，就会浪费额度或触发动作。写接口与敏感读已由 `x-workbuddy-panel` 挡住，这是当前边界。

## 可选方案与代价（建议拍板后再动手）

### 方案 A：全量 `/api/*` 强制 `x-workbuddy-panel: 1`（最彻底、破坏性最大）

- 改动：闸门改为所有 `/api/*`（或仅排除 `/api/version` 等探活 `/api/version`、`/api/identity`）都要头。
- 必须同步：
  - 3 个生产调用点：`dsh-plugin/lib/console.mjs:196`、`tools/restart-console.mjs:97`、`tools/tray-start.mjs:37`；
  - 33 个 `tools/dev` 脚本的 87 处 + 9 个测试文件的 22 处（机械替换，但要全量跑测试/面板验收）；
  - 文档 curl 示例（更新 `dashboard/README.md:815-817`，并补 `docs/TROUBLESHOOTING.md` 等）。
- 代价：仓库外 curl/旧脚本/旧插件全部 403；属于接口兼容变更，需要用户明确同意并写迁移提示/可能提供一次性兼容开关。
- 收益：不依赖 `Sec-Fetch-Site`，老浏览器 CSRF 面清零。

### 方案 B：只对“浏览器形态请求”强制头，保留 curl/脚本兼容（推荐候选）

- 闸门：`needsPanel` 增加条件——请求带 `Origin`/`Referer`/`Sec-Fetch-*` 或 `User-Agent` 以 `Mozilla/` 开头时，所有 `/api/*` 均须 `x-workbuddy-panel: 1`；无浏览器特征的 Node/curl 保持现状（除已有 PANEL_ONLY_GET/写接口）。
- 兼容性：控制台/插件/托盘/健康探活都不带浏览器 UA（插件 Node fetch 无 UA `Mozilla`；curl 为 `curl/...`），无需改动现有脚本；但若第三方脚本伪造 Mozilla UA（如浏览器扩展/某些 HTTP 库默认 UA）需补头，需在文档说明。
- 测试：补 403/200 对：真实浏览器 UA + 无头 403、旧浏览器形态 + 无头 403、curl/Node 探活仍 200；改动小、可逆。
- 代价：依赖 UA/Referer 特征，不是密码学边界（本地恶意进程仍可伪装头——本地进程本来就能读本机文件，不在 CSRF 威胁模型内）；攻击者页面用 `referrerpolicy=no-referrer` 仍带浏览器 UA，可拦。

### 方案 C：定向补齐高风险 GET（最小改动）

- 把有副作用/耗上游的 GET 加入 `PANEL_ONLY_GET`（例如 `/api/checkin`、`/api/checkin/accounts`、`/api/overview` 若确认会打上游），其余只读 GET 保持公开。
- 兼容性：只需确认这些路径仓库外脚本使用情况（README 只公开 `overview`，需同时修 README 示例）；代价是边界靠人工枚举，新加 GET 容易漏。
- 不解决 `/api/models` 以外所有新接口的默认防护问题。

## 建议

先选 **方案 B**（在现有 `Sec-Fetch-Site` 闸门之外补浏览器形态请求的强制头，不动 curl/CLI 兼容面；同时修掉 `dsh-plugin/lib/console.mjs` 等探活若将来升级全量头的历史负担）；若要求“任何 `/api/*` 无头一律拒”，则走 **方案 A** 并接受外部脚本破坏 + 全量迁移。两者都未在本轮硬上，等你拍板。

## 复现方法

- 静态盘点：对 `git ls-files` 中的 `.mjs/.js/.cjs/.ts/.tsx/.md`（排除 vendor/public/dist）逐行匹配 `/api/` 与 `fetch(`/`api()`/`curl`，窗口 ±7 行查 `x-workbuddy-panel`/`PANEL`/`panelHeaders`（本轮临时脚本在 `.tmp-bench/audit-api.mjs`，结果 `.tmp-bench/api-audit.json`）。
- 残余请求演示：`.tmp-bench/probe-api-residual.mjs`（隔离 HOME/数据目录 + 随机端口启动真实控制台，分别带 `Sec-Fetch-Site`、旧浏览器 UA+外站 Referer、curl UA 请求）。
