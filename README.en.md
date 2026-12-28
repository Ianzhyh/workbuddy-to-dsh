<h1 align="center">WorkBuddy Local API Bridge</h1>

<p align="center">
  <a href="https://www.dsh.so/artifact/workbuddy-to-dsh/?ref=badge"><img height="20" src="https://cdn.dsh.so/badge/workbuddy-to-dsh.svg" alt="dsh.so risk: low"></a>
  <a href="https://www.dsh.so/artifact/workbuddy-to-dsh/?ref=badge-install"><img height="20" src="https://cdn.dsh.so/badge/install/workbuddy-to-dsh@0.2.1-rc.3.svg" alt="dsh.so install verified (L5) on dsh 0.2.1-rc.3"></a>
  <a href="https://dshfind.com/en/plugins/Ianzhyh/workbuddy-to-dsh?ref=badge"><img height="20" src="https://dshfind.com/api/badge/Ianzhyh/workbuddy-to-dsh?lang=en" alt="dshfind listing"></a>
  <br>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/releases"><img height="20" src="https://img.shields.io/github/release/Ianzhyh/workbuddy-to-dsh?style=flat" alt="GitHub release"></a>
  <a href="https://www.npmjs.com/package/workbuddy-to-dsh"><img height="20" src="https://img.shields.io/npm/v/workbuddy-to-dsh?style=flat&amp;logo=npm&amp;logoColor=white" alt="npm version"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/stargazers"><img height="20" src="https://img.shields.io/github/stars/Ianzhyh/workbuddy-to-dsh?style=flat&amp;logo=github" alt="GitHub stars"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/forks"><img height="20" src="https://img.shields.io/github/forks/Ianzhyh/workbuddy-to-dsh?style=flat&amp;logo=github" alt="GitHub forks"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/LICENSE"><img height="20" src="https://img.shields.io/github/license/Ianzhyh/workbuddy-to-dsh?style=flat" alt="MIT license"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/package.json"><img height="20" src="https://img.shields.io/badge/node-%3E%3D18-339933?style=flat&amp;logo=node.js&amp;logoColor=white" alt="Node.js 18+"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.en.md#quick-start"><img height="20" src="https://img.shields.io/badge/Windows-verified-0078D6?style=flat&amp;logo=windows&amp;logoColor=white" alt="Windows verified"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.en.md#quick-start"><img height="20" src="https://img.shields.io/badge/macOS%20%2F%20Linux-CI%20parity%20(PRs%20welcome)-555555?style=flat&amp;logo=apple&amp;logoColor=white" alt="macOS and Linux parity"></a>
  <br>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.en.md"><img height="20" src="https://img.shields.io/badge/OpenAI-compatible-412991?style=flat&amp;logo=openai&amp;logoColor=white" alt="OpenAI compatible"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.en.md"><img height="20" src="https://img.shields.io/badge/Anthropic-compatible-D97757?style=flat" alt="Anthropic compatible"></a>
  <a href="https://github.com/Ianzhyh/workbuddy-to-dsh/blob/main/README.en.md"><img height="20" src="https://img.shields.io/badge/Responses%20API-compatible-10A37F?style=flat" alt="Responses API compatible"></a>
</p>

Expose WorkBuddy's model capabilities (DeepSeek / GLM / Kimi / MiniMax …) through a
local bridge as **OpenAI-compatible**, **Anthropic-compatible** and **OpenAI Responses**
APIs — so **Claude Code**, **Codex**, **opencode**, **Pi coding agent**, **Cursor**, **Trae**,
**Cherry Studio**, **NextChat**, **LobeChat**, **Open WebUI** or any client with a
custom Base URL can use them directly.

Two credential sources: the **WorkBuddy desktop app** you are already logged in to, or
**"Plugin sign-in" inside the dsh plugin** — **the desktop app is optional**; a one-time
browser authorization is enough (credentials are kept encrypted by the plugin).

Also included: a redesigned web console (status / start-stop / account & plugin sign-in /
usage analytics / model health probe & speed test / diagnostics / chat playground /
one-click client setup, with a built-in `⌘K` command palette, a **comfort reading mode**,
a long-page **contents jump menu**, and `Alt+1–7` tab shortcuts) — **bilingual (Chinese /
English, switchable in the top-right corner, remembered locally)** with system light/dark
theme following and 5 accent presets — plus an optional **DeepSeek Harness (dsh)
native plugin**.

> **In one line**: WorkBuddy quota → local API → any AI client you like.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/console-hero-en-dark.png">
  <img src="docs/console-hero-en-light.png" width="100%"
       alt="The WorkBuddy Local API Bridge web console (English UI): left sidebar navigation and live bridge status card, top control bar, 3 primary telemetry cards and 5 summary cards (bridge process, credit balance, token TTL, available models, current account, dsh readiness, credential encryption, upstream endpoint), with equal-height Account and Plugin sign-in panels below">
</picture>

> 🌏 **English summary only.** The full documentation is in Chinese
> ([README.md](README.md), [docs/](docs/)); both cover the same system.
> The console itself has a complete English UI — the `EN` toggle sits next to the
> theme switch.

## For DSH users: one install, everything included

Use WorkBuddy models in **DeepSeek Harness (dsh)** and this repo gives you the complete
set: a **native dsh plugin + local API bridge + web console**. One command installs the
plugin; after restarting dsh, WorkBuddy models appear in the model picker — and everything
else lives in the same plugin: model management (enable / disable, health checks with cost
multipliers), account switching, credit & usage tracking with trends and CSV export,
per-request details (failures highlighted with upstream error codes), 8-point environment
diagnostics, multi-turn chat test, and automatic daily check-in. The bridge also speaks
OpenAI / Anthropic / Responses, so Claude Code, Codex, opencode, Cherry Studio and other
clients can connect directly.

```sh
# Recommended: install from npm (available since v1.29.0)
dsh plugin --profile desktop add workbuddy-to-dsh

# Or directly from GitHub
dsh plugin --profile desktop add github:Ianzhyh/workbuddy-to-dsh

# Mobile (dsh-go, native protocol v1 + embedded sidebar login + touch polish)
# Remove older Git-installed copy first when switching sources, then restart the engine in Settings → Engine:
(dsh plugin --profile web remove workbuddy-to-dsh || true) && dsh plugin --profile web add workbuddy-to-dsh
```

> Use **`workbuddy-to-dsh`** on npm (`dsh-plugin-workbuddy` on npm is occupied by an unrelated package).

> **Packed installs are recognised.** In the Electron build of DSH the core bundles
> (`@deepseek-ai/dsh-base`, `dsh-web-app`) live inside `resources\app.asar`, which plain
> `fs.existsSync` cannot see — older versions reported them as missing and told you to
> `pnpm add` them into the profile (which duplicates the bundled copy). The diagnostics
> now read the asar index header instead (temporarily lifting Electron's asar fs patch in
> the dsh host process, so the panel and the CLI see the same facts), label those bundles
> "built into the installation", and say "cannot confirm" instead of "missing" when the
> layout is unrecognised. The runtime location is also derived from `process.execPath`
> when dsh itself is the host (`<exe dir>/resources/runtime`).

**One-click ready:** install the plugin → open **Settings → WorkBuddy → Account → Sign in**
(the browser opens automatically) → pick a WorkBuddy model. No desktop app, API key,
Base URL, token, port or environment variable is required. If the desktop app is already
signed in, its login is reused and step 2 is unnecessary. The China / Global region is
pre-selected from the existing account or desktop domain, and the model picker refreshes
after sign-in, account switches or bridge restarts — no extra dsh restart.
Model names carry their credit multiplier (`DeepSeek-V4.1-Flash · ×0.11`; free models
are marked too). The chat header keeps a click-to-refresh credit pill (hover for today's
spend and the last call) and turns into a sign-in entry when an existing conversation
loses its credentials. An empty chat offers a one-click "Connect WorkBuddy" button, and
the latest turn shows its credit cost — matched against the turn's tokens and the local
request ledger when the host exposes them, otherwise a clearly-labelled estimate.

#### In the chat view

| Where | What you see | Notes |
|---|---|---|
| Model name | `DeepSeek-V4.1-Flash · ×0.11` / `· Free` | The multiplier comes from the model catalog; no need to open details |
| Chat header | `Credits 715` | Hover for package remaining, today's spend and the last call; turns amber at ≤30%, red at ≤10%; click to refresh. A failed read keeps the last balance with an error mark; with an existing conversation and no valid sign-in, this seat becomes the sign-in entry |
| End of the latest turn | `This turn: 0.03 credits` | Matched against the turn's tokens and the local request ledger when available; falls back to the latest completed request (marked `≈`, tooltip explains) on older hosts or when no match is provable |
| Empty chat | `Connect WorkBuddy` | Starts browser authorization without opening Settings; the model picker refreshes automatically |

`×0.11` is a **credit multiplier**, not a CNY price; free models are labelled as such.

## ⚠️ Read this first (disclaimer & boundaries)

- **Unofficial path.** This relies on WorkBuddy's undocumented upstream protocol and
  credential formats (plugin sign-in does **not** need the desktop app, but still uses
  an unofficial device-code flow). The upstream may change protocols or tighten risk
  control at any time (it already happened) — **no availability or compatibility guarantee**.
- **Personal local accounts only.** It drives only the desktop or browser-authorized
  accounts on **your own machine** (supports optional local collaborative quota
  sharing & failover across your own same-region accounts). **Strictly do not** use it
  to harvest third-party accounts, relay traffic publicly, proxy for others, or build
  any resale/hosting service.
- **Check WorkBuddy's Terms of Service** before use; if they disallow this, don't use it.
- **No warranty.** Provided "as is" under MIT. Use a real API contract for anything
  long-term or commercial.
- Sharing the repo link, writing tutorials and sending PRs are welcome. **Do not**
  repackage it for sale, bundle it with payment, or collect anyone's credentials in
  its name.

## How it differs from similar tools

- **Opposite direction to claude-code-router (CCR)**: CCR injects other providers'
  APIs *into* Claude Code; this project exports *from* WorkBuddy to standard APIs.
  Complementary, not competing.
- **vs public WorkBuddy2API relays**: this project stays strictly
  **local-only (`127.0.0.1`) · no plaintext credentials on disk · zero runtime
  dependencies · self-contained** (desktop keys fetched on demand; browser OAuth
  tokens protected via Windows DPAPI, macOS Keychain, or Linux Secret Service +
  AES-GCM). Collaborative multi-account quota sharing is supported strictly for your
  own local accounts — zero public proxying or commercial resale.

## Quick start

> **macOS & Linux PRs are very welcome!** The maintainer's daily driver is Windows, so
> macOS (`启动.command`, LaunchAgent, Keychain, optional SwiftBar) and Linux
> (`./启动.sh`, `systemd --user` / XDG autostart, Secret Service) parity was designed
> carefully and verified in CI, but has **not** been tested long-term on physical Mac or
> Linux hardware by the author. PRs and feedback on real Mac/Linux UX are welcome!

1. `git clone https://github.com/Ianzhyh/workbuddy-to-dsh && cd workbuddy-to-dsh`
2. Start bridge + console in one step (no `npm install` needed):
   - **Windows**: double-click `启动.cmd` — locates Node.js, launches bridge + console silently with tray icon & opens `http://127.0.0.1:8792`.
   - **macOS**: double-click `启动.command` (or `bash scripts/start.sh`); optional menu bar integration via `tools/swiftbar/workbuddy-bridge.5s.sh`.
   - **Linux**: run `./启动.sh` (or `bash scripts/start.sh`).

   On Windows, 
   in the background with a system tray icon**, and opens `http://127.0.0.1:8792` in
   your browser. The launcher window closes itself; the console + tray keep running.
   The tray icon may sit under the `^` hidden-icons area — double-click it to open the
   console, right-click for live log / check for updates / update now / start at login /
   restart or stop services. The **Settings** tab in the console also has switches for
   update popups and start-at-login, plus a one-click background update (git fetch +
   fast-forward, auto-restart; never jumps to GitHub). Before updating you get a preview
   of the incoming commits and diff stat, live stage/progress feedback, an update history,
   a manual "Roll back to previous version" action, and automatic rollback if the new
   console fails to start. (Console/tray updates track commits on `main` for source
   checkouts; the plugin panel's **Update** tab checks GitHub **Releases** instead —
   current plugin version vs the latest release tag, and updates in place with one
   click: it downloads and verifies the release package (or the tag source archive for
   `github:` bundle installs), backs up the files it replaces, atomically writes the new
   ones while keeping `.env` / `.state.json` / logs / the usage ledger, and shows
   download speed plus a staged progress bar; failures roll back automatically, and the
   update history keeps a manual "Roll back" action. Source checkouts fast-forward `main`
   via git. Restart dsh afterwards to load the new plugin host code; the old manual
   upgrade commands stay under "Manual upgrade (fallback)".)
3. Open the **Client setup** tab for one-click client configuration or Base URL & token:
   - OpenAI-compatible: `http://127.0.0.1:8790/v1`
   - Anthropic: `http://127.0.0.1:8790` (no `/v1`)
   - API key: the random local token shown in the console's **Client setup** tab
     (also stored in `<WORKBUDDY_DATA_DIR>/bridge-token`, default
     `%USERPROFILE%\.workbuddy-bridge\bridge-token`; or set `WORKBUDDY_LOCAL_TOKEN`)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/clients-panel-en-dark.png">
  <img src="docs/clients-panel-en-light.png" width="100%"
       alt="The web console Client setup view (English UI): one-click auto-backup config writer for Codex, Claude Code and opencode on top, followed by the expandable Manual setup drawer with three copyable endpoints, segmented client switcher and ready-to-copy snippets">
</picture>

No WorkBuddy desktop app? Install the dsh plugin, open its **Account** tab and use
**Plugin sign-in** — no desktop download is required.

DeepSeek Harness users: in dsh open **Settings → Plugins → Add plugin** and enter
`github:Ianzhyh/workbuddy-to-dsh` (or run
`dsh plugin add github:Ianzhyh/workbuddy-to-dsh`), then register models in the plugin's
settings page. The npm name `workbuddy-to-dsh` is prepared for publishing; once published
you can enter that bare name instead. (The npm name `dsh-plugin-workbuddy` belongs to
another author — don't use it.) That page is **bilingual** —
the `EN` / `中` toggle in its top-right corner switches all nine tabs
(upstream data such as model descriptions and chat content is left as-is):

<img src="docs/plugin-panel-en.png" width="100%"
     alt="The plugin settings page in English: Overview / Account / Usage / Requests / Check-in / Diagnose / Model / Chat test / Log tabs, with the overview showing Credit balance, Web search, Needs your attention, Status and Actions">

The plugin also puts a dedicated **Web search** card at the top of the overview. Its
readiness reflects the actual configuration, bridge availability and token match — not
just whether settings were written. **Search is connected automatically by default**
once the plugin starts and the bridge is ready (issue #7). An explicit user choice of
`baseURL` / API key / `searchProvider` is never overwritten; a changed bridge port or
rotated local token is repaired on startup. **Restore previous config** reverts the
change and turns automatic setup off, so it will not reconnect on the next start;
`WORKBUDDY_AUTO_WEB_SEARCH=0` disables it from the beginning. When dsh search is not
connected, the card and the **Needs your attention** list still show a reminder with a
one-click **Connect search** button. The bridge token is stored under a dedicated
credential reference (never overwriting `DEEPSEEK_API_KEY`), and setup self-tests
through dsh's own web service; the card keeps the last test time/source count and
offers **Test again**. If dsh's built-in search still fails (for example, an invalid
DeepSeek key), the `workbuddy_web_search` tool can search through the bridge directly
without relying on dsh's search configuration. Search then uses WorkBuddy quota
instead of the DeepSeek wallet.

## Highlights

- **Zero runtime dependencies** — the bridge is a self-contained Node script
  (`bridge/workbuddy-bridge.mjs` plus a tiny promotion-schedule helper).
- **Collaborative multi-account quota sharing** — when multiple same-region local
  accounts are present, collaborative `dispatch` balances healthy concurrent calls,
  keeps per-conversation sticky affinity for upstream prefix cache, prioritizes credits
  expiring within 3 days, fails over transparently on 429/6004/out-of-credit, and
  supports live per-account pause/join without restarting the bridge.
- **No plaintext credentials on disk** — desktop AtRest keys are fetched via
  `ELECTRON_RUN_AS_NODE` on demand; plugin-sign-in credentials are stored as
  AES-GCM envelopes protected by Windows DPAPI, macOS Keychain, Linux Secret Service,
  or a `0600` file key. Plaintext tokens stay in memory only.
- **Native web search, automatic by default** — dsh search can run through WorkBuddy
  instead of the DeepSeek wallet; the plugin stores the bridge token in a separate
  credential reference, self-tests the full chain, respects explicit user settings,
  and exposes `workbuddy_web_search` as a fallback that bypasses dsh search config.
- **Video & image generation APIs** — text-to-video, first/last-frame and
  reference-image videos via `/v1/videos`, plus text-to-image and image editing via
  `/v1/images` and `/v1/images/edits` (async `202` submit, or `200` + `sync: true`
  when the upstream completes inline; `GET .../{id}` query with optional `?wait=N`,
  `/content` redirect). The temporary key stays in memory; only a
  401 triggers one key refresh, and 429/5xx are never retried automatically to avoid
  double billing. dsh agents can call `workbuddy_generate_video`,
  `workbuddy_video_status`, `workbuddy_generate_image` and `workbuddy_image_status`
  directly. See [`docs/VIDEO-GENERATION.md`](docs/VIDEO-GENERATION.md) and
  [`docs/IMAGE-GENERATION.md`](docs/IMAGE-GENERATION.md).
- **Time-aware promotions** — nightly free/discount windows are evaluated from the
  upstream `schedule` (timezone, daily windows, validity dates), so rates switch at
  23:00/08:00 instead of staying static; expired campaigns disappear everywhere.
- **Three protocols**, streaming, tool calls, multi-turn tool results.
  Codex speaks the OpenAI **Responses** protocol, which is *not* chat/completions —
  the bridge contains a real conversion layer (`/v1/responses`), so there is no
  extra routing process to install. Note that `wire_api = "chat"` was **removed
  upstream**; `"responses"` is the only value Codex still accepts.
- **One-click setup** — the console detects installed clients (Codex / Claude Code /
  opencode / Pi) and writes the Base URL and token straight into their config files:
  only its own keys are touched, the original file is backed up first, undo is
  one click, and it then verifies end-to-end with the token it just wrote.
  Same thing from the terminal: `npm run connect status | apply <client> | verify <client> | undo <client>`.
- **Ops features**: local rate limiting (opt-in), per-request overhead header,
  in-flight request visibility, `count_tokens`, client credential layering
  (per-key accounting / revocation / rate-limit buckets), local usage ledger.
- **Refined, honest web console** — rebuilt with React 19 + TypeScript + Vite into
  zero-dependency offline static files (`dashboard/public/`), featuring sidebar
  navigation, `⌘K` command palette, interactive usage analytics (dual-series trend chart,
  token composition donut, health & efficiency bar, per-model credit ranking),
  general-client `/v1/models` scope & speed probes, diagnostics that distinguish "model
  thinking" from "actually stuck", and honest 501 responses for unsupported capabilities.
- **Bilingual console & adaptive themes** — complete Chinese / English UI, switchable
  in-page without reload, automatic system light/dark mode following, and 5 accent
  presets; all choices are remembered locally.

## Configuration

Everything is optional; see [.env.example](.env.example) (Chinese comments).
Key knobs: `WORKBUDDY_PORT` / `WORKBUDDY_LOCAL_TOKEN` / `WORKBUDDY_ANTHROPIC_MODEL`
/ `WORKBUDDY_RATE_LIMIT_*` / `WORKBUDDY_CLIENT_KEYS` / `WORKBUDDY_CLIENT_*` etc.

## Documentation (Chinese)

- [Architecture](docs/ARCHITECTURE.md) · [Configuration](docs/CONFIGURATION.md)
- [Troubleshooting](docs/TROUBLESHOOTING.md) · [Security](docs/SECURITY.md)
- [OpenAPI](docs/openapi.yaml) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md)

## Community & feedback

- **Setup help / troubleshooting:** [Discussions · Q&A](https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/new?category=q-a) — attach a redacted diagnostic bundle (`node tools\doctor.mjs --bundle`).
- **Feature ideas:** [Discussions · Ideas](https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/new?category=ideas)
- **Setups / workflows:** [Discussions · Show and tell](https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/new?category=show-and-tell)
- **Maintainer announcements:** [Discussions · Announcements](https://github.com/Ianzhyh/workbuddy-to-dsh/discussions/categories/announcements)
- **Confirmed bugs:** [open an issue](https://github.com/Ianzhyh/workbuddy-to-dsh/issues/new?template=bug.yml). Usage questions belong in Q&A.

> Never post tokens, `Authorization` headers, login files, account UIDs, or full conversations in public discussions or issues. Security reports: see [`SECURITY.md`](.github/SECURITY.md).

## Contributors

Many of the fixes in this project came from users who did not just report symptoms but traced them to specific lines of code. Code contributions (merged PRs) and problem reports are listed separately below — both matter, in different ways.

<!-- AUTO-CONTRIBUTORS:START -->
<table>
  <tr>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/Ianzhyh" title="Ianzhyh: Creator &amp; maintainer (bridge, AtRest decryption, Web Console, DSH plugin, collaborative pool)">
        <img src="https://github.com/Ianzhyh.png?size=96&amp;s=96" width="54" height="54" alt="@Ianzhyh" style="border-radius: 50%;" /><br />
        <sub><b>@Ianzhyh</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/BOIEN227" title="BOIEN227: PR #38 / #40: Windows system tray, silent launcher, autostart, and update notifications">
        <img src="https://github.com/BOIEN227.png?size=96&amp;s=96" width="54" height="54" alt="@BOIEN227" style="border-radius: 50%;" /><br />
        <sub><b>@BOIEN227</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/CherishLJ" title="CherishLJ: PR #22 / #23: Enterprise/edu account quota endpoint support and hardening">
        <img src="https://github.com/CherishLJ.png?size=96&amp;s=96" width="54" height="54" alt="@CherishLJ" style="border-radius: 50%;" /><br />
        <sub><b>@CherishLJ</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/fanyinghao" title="fanyinghao: PR #31: Reversible aliasing for &gt;64-char MCP tool names across all three APIs">
        <img src="https://github.com/fanyinghao.png?size=96&amp;s=96" width="54" height="54" alt="@fanyinghao" style="border-radius: 50%;" /><br />
        <sub><b>@fanyinghao</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/lenychang520" title="lenychang520: PR #2: Add `imageRequestPricing` / `imageRequestTarget`, fix compact crash">
        <img src="https://github.com/lenychang520.png?size=96&amp;s=96" width="54" height="54" alt="@lenychang520" style="border-radius: 50%;" /><br />
        <sub><b>@lenychang520</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/liugangnhm" title="liugangnhm: PR #19 (via PR #20): Claude Code `[1m]` suffix and 1M context beta header">
        <img src="https://github.com/liugangnhm.png?size=96&amp;s=96" width="54" height="54" alt="@liugangnhm" style="border-radius: 50%;" /><br />
        <sub><b>@liugangnhm</b></sub>
      </a>
    </td>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/secretZZy" title="secretZZy: PR #29: README punctuation cleanup">
        <img src="https://github.com/secretZZy.png?size=96&amp;s=96" width="54" height="54" alt="@secretZZy" style="border-radius: 50%;" /><br />
        <sub><b>@secretZZy</b></sub>
      </a>
    </td>
  </tr>
  <tr>
    <td align="center" valign="top" width="120">
      <a href="https://github.com/sti-233" title="sti-233: PR #41: Detect WorkBuddy 5.12.3+ `WorkBuddy-app.exe` and `versions/` layout for AtRest key extraction">
        <img src="https://github.com/sti-233.png?size=96&amp;s=96" width="54" height="54" alt="@sti-233" style="border-radius: 50%;" /><br />
        <sub><b>@sti-233</b></sub>
      </a>
    </td>
  </tr>
</table>

> Synced automatically from GitHub contributors by [`.github/workflows/contributors.yml`](.github/workflows/contributors.yml) (`node tools/sync-contributors.mjs`).

| Contributor | Contribution |
|---|---|
| [@Ianzhyh](https://github.com/Ianzhyh) | Creator & maintainer (bridge, AtRest decryption, Web Console, DSH plugin, collaborative pool) |
| [@BOIEN227](https://github.com/BOIEN227) | PR #38 / #40: Windows system tray, silent launcher, autostart, and update notifications |
| [@CherishLJ](https://github.com/CherishLJ) | PR #22 / #23: Enterprise/edu account quota endpoint support and hardening |
| [@fanyinghao](https://github.com/fanyinghao) | PR #31: Reversible aliasing for >64-char MCP tool names across all three APIs |
| [@lenychang520](https://github.com/lenychang520) | PR #2: Add `imageRequestPricing` / `imageRequestTarget`, fix compact crash |
| [@liugangnhm](https://github.com/liugangnhm) | PR #19 (via PR #20): Claude Code `[1m]` suffix and 1M context beta header |
| [@secretZZy](https://github.com/secretZZy) | PR #29: README punctuation cleanup |
| [@sti-233](https://github.com/sti-233) | PR #41: Detect WorkBuddy 5.12.3+ `WorkBuddy-app.exe` and `versions/` layout for AtRest key extraction |
<!-- AUTO-CONTRIBUTORS:END -->

- [Problem reports & approaches (Chinese table)](README.md#问题定位与思路)

If you contributed and are missing above, your commit email is probably not linked to your GitHub account — open an issue and we will add you.

## License

MIT — see [LICENSE](LICENSE).
