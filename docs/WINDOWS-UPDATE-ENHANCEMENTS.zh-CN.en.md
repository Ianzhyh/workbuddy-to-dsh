# Windows 托盘「一键更新」增强 / Windows Tray One-Click Update Enhancements

> 一组零依赖、可选启用的 Windows 增强：网页/托盘「检测更新」升级为「立即更新」，
> 带可视化进度窗口，更新后自动重启控制台、桥与托盘，并确认更新基准，避免重复误报。
>
> A zero-dependency, opt-in set of Windows enhancements: the web/tray "check for updates"
> is upgraded to "update now", with a visible progress window. After updating, the console,
> bridge and tray are restarted automatically, and the update baseline is acknowledged so
> the same update is not reported repeatedly.

---

## 一、改动文件 / Files changed

### 新增文件 / New files (3)

| 文件 File | 作用 Purpose |
|---|---|
| `tools/apply-update.mjs` | 自更新引擎：下载上游 tarball → 覆盖 → 幂等重注入本地补丁 → 停服 → 重启服务与托盘 → 健康探测 → 确认基准 → 写完成状态。<br>Self-update engine: download upstream tarball → overlay → idempotently re-inject local patches → stop services → restart console/bridge/tray → health probe → acknowledge baseline → write completion state. |
| `tools/apply-update-helper.mjs` | 覆盖逻辑与 10 项幂等补丁（含 `--check` 自检）。每次覆盖后无条件重注入，防止本地定制被上游文件冲掉。<br>Overlay logic and 10 idempotent patches (with a `--check` self-report). Re-injected unconditionally after every overlay so local customizations survive upstream file replacement. |
| `tools/update-progress.ps1` | WinForms 进度窗口，轮询状态文件实时显示阶段与百分比。<br>WinForms progress window that polls a state file to show the live stage and percentage. |

### 修改文件 / Modified files (7)

| 文件 File | 改动 Change |
|---|---|
| `dashboard/server.mjs` | 新增 `POST /api/upstream-commits/apply`（带面板门禁），先回 200 再延迟 detached 启动更新引擎，避免浏览器在关服时卡住。<br>Add `POST /api/upstream-commits/apply` (panel-gated): respond 200 first, then launch the update engine detached after a short delay so the browser does not hang while services restart. |
| `dashboard/public/index.html` | 末尾加 `<script src="/upstream-modal.js" defer>`——上游文件存在但原本未被引用，弹窗此前根本不会加载。<br>Append `<script src="/upstream-modal.js" defer>` — the upstream file existed but was never referenced, so the modal never loaded. |
| `dashboard/public/upstream-modal.js` | 弹窗加「立即更新」按钮 → 二次确认 → POST apply 端点。<br>Add an "Update now" button to the modal → confirmation → POST to the apply endpoint. |
| `dashboard/upstream-watch.mjs` | 上游提交检测弃用 curl，改 Node `https.get` + 3 次重试；后台 detached 进程里 curl 会间歇 exit 5。<br>Replace curl with Node `https.get` + 3 retries for upstream commit checks; curl intermittently exits 5 in detached background processes. |
| `tools/tray-actions.mjs` | 新增 `apply-update` 动作；check-update 输出改 ASCII-safe JSON（避免 PowerShell GBK 解码破坏中文）；超时 30s → 45s。<br>Add `apply-update` action; make check-update emit ASCII-safe JSON (PowerShell GBK decoding corrupted Chinese); raise timeout 30s → 45s. |
| `tools/tray-manager.ps1` | ① 新增 `Invoke-NodeClean`：所有 6 处 node 调用前剥离会话注入的 `NODE_OPTIONS` 与代理变量，调用后恢复，stderr 写入 trace；② 更新确认框由「打开提交页」改为「立即更新 / 稍后更新」。<br>(1) Add `Invoke-NodeClean`: all 6 node calls strip session-injected `NODE_OPTIONS` and proxy vars, restore them afterwards, and log stderr to trace. (2) Change the update prompt from "open commit page" to "update now / later". |
| `tools/launch-detached.mjs` | 启动控制台/桥时剥离全部代理变量（含 `CODEBUDDY_SERVICE_PROXY_URL`），失效的会话代理会让桥内 curl exit 5。<br>Strip all proxy variables (including `CODEBUDDY_SERVICE_PROXY_URL`) when launching the console/bridge; a stale session proxy makes the bridge's internal curl exit 5. |

---

## 二、修复的 Bug / Bugs fixed

1. **检测更新假阳性 / False-positive update check**：更新成功后不确认基准，`hasUpdate` 永远为 true，表现为「反复提示有更新但点了没反应」。引擎现在在成功后先刷新检测再写基准。<br>After a successful update the baseline was never acknowledged, so `hasUpdate` stayed true forever ("keeps prompting to update but nothing happens"). The engine now refreshes the check and writes the baseline on success.
2. **托盘检测更新失败 / Tray check-update failure**：托盘长期驻留进程继承了会话注入的 `NODE_OPTIONS`，指向客户端升级后已删除的版本化 shim，spawn 的 node 启动即失败、stdout 为空；原代码 `2>$null` 又吞掉 stderr。现在统一走 `Invoke-NodeClean` 并把 stderr 写入 trace。<br>The long-lived tray process inherited a session-injected `NODE_OPTIONS` pointing to a versioned shim deleted after a client upgrade; spawned node failed at startup with empty stdout, and `2>$null` swallowed stderr. All calls now go through `Invoke-NodeClean` and stderr is traced.
3. **中文 JSON 乱码 / Chinese JSON mojibake**：PowerShell 5.1 按 GBK 解码 node 的 UTF-8 stdout，破坏 JSON。check-update 改为把非 ASCII 转成 `\uXXXX`。<br>PowerShell 5.1 decoded node's UTF-8 stdout as GBK, corrupting JSON. check-update now escapes non-ASCII as `\uXXXX`.
4. **弹窗从未加载 / Modal never loaded**：上游 `index.html` 不引用 `upstream-modal.js`。补上 script 标签。<br>Upstream `index.html` never referenced `upstream-modal.js`. The script tag is added.
5. **覆盖冲掉定制 / Overlay wiped customizations**：自更新覆盖上游文件时会冲掉本地改动。10 项补丁在每次覆盖后幂等重注入，并纳入 `--check`。<br>The self-update overlay replaced upstream files and wiped local changes. 10 patches are re-injected idempotently after every overlay and covered by `--check`.

---

## 三、向后兼容 / Backward compatibility

- 全部为可选增强：不点「立即更新」时，行为与上游完全一致。<br>All enhancements are opt-in: without clicking "Update now", behavior is identical to upstream.
- 对上游已有文件的改动仅为追加路由/脚本引用/最小替换，不改动既有返回结构。<br>Changes to existing upstream files are limited to added routes, script references and minimal replacements; no existing response structures are changed.
- 自更新引擎为本地新增文件，上游无对应文件，不与现有文件冲突。<br>The self-update engine consists of new local files with no upstream counterparts, so there is no file conflict.

## 四、自检 / Verification

```bash
node --check dashboard/server.mjs
node --check dashboard/upstream-watch.mjs
node --check tools/tray-actions.mjs
node --check tools/apply-update.mjs
node --check tools/apply-update-helper.mjs
node tools/apply-update-helper.mjs --check   # 10 项补丁应全为 true / all 10 patches should be true
# PowerShell: ParseFile tools/tray-manager.ps1 应零错误且保留 UTF-8 BOM
#            tools/update-progress.ps1 应零错误
```

> 本说明由本地定制版整理，仅反映功能意图，不代表上游维护者已接受。<br>
> This document describes the local customizations only; it does not imply upstream maintainer acceptance.

---

This PR was prepared and submitted with the help of an AI assistant. Please review carefully.
