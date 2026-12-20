# 死代码候选清单（自动扫描，供人工确认）

生成时间：2026-12-20T02:22:06.430Z
扫描范围：514 个受版本控制文件（排除 dsh-plugin/vendor/、dashboard/public/、web/dist/、web/node_modules/、node_modules/、.git/）；代码文件 377 个。

> 限制：文本/标识符级扫描。动态字符串拼接、反射调用、外部运行时按约定消费（非包入口）可能误报。
> 程序不会自动删除任何东西；请按分节确认后再分批删。

## 汇总

- deadFiles: 17
- unusedExports: 9
- internalOnlyExports: 57
- testOrDocOnlyExports: 115
- duplicateExportNames: 64
- duplicateFunctionGroups: 26
- duplicateFileGroups: 0
- allowlistedFiles: 1
- allowlistedExports: 0
- staleAllowlistEntries: 0

## 1. 无引用文件候选

- `tools/cua-bridge.mjs`（539 行 / 17569 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/audit-ux.mjs`（229 行 / 11937 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/codex-mcp-tools-probe/probe.mjs`（427 行 / 24481 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/probe-arrow-shot.mjs`（53 行 / 2211 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/probe-codex-standalone-websearch.mjs`（98 行 / 4228 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/probe-extra-test.mjs`（53 行 / 2086 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/probe-overflow.mjs`（71 行 / 3143 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/probe-sub-clamp.mjs`（96 行 / 4417 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/probe-token-perm.mjs`（39 行 / 1668 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/shot-bridge-down.mjs`（79 行 / 4361 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/test-auto-checkin.mjs`（150 行 / 6759 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/test-bridge-catalog.mjs`（202 行 / 8202 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/test-bridge-usage.mjs`（304 行 / 14172 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/test-no-redundant-checkin.mjs`（141 行 / 5530 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/test-probe-lastrun.mjs`（184 行 / 7470 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/test-r11-checkin-console.mjs`（257 行 / 10927 B）— 无相对 import、无路径提及、非入口/脚本/测试
- `tools/dev/test-sync.mjs`（44 行 / 1717 B）— 无相对 import、无路径提及、非入口/脚本/测试

## 2. 完全无引用导出

- `bridge/miora-image.mjs:37` `MAX_IMAGE_WAIT_MS`（decl）— 声明外 0 次引用
- `dsh-plugin/lib/consoleApi.mjs:187` `summarizeProbeResults`（decl）— 声明外 0 次引用
- `dsh-plugin/lib/consoleApi.mjs:198` `probeRowsFor`（decl）— 声明外 0 次引用
- `dsh-plugin/lib/import/scan-cache.mjs:29` `scanCacheFile`（decl）— 声明外 0 次引用
- `dsh-plugin/lib/web-search-config.mjs:37` `SEARCH_SWITCH_TARGET_BRIDGE`（decl）— 声明外 0 次引用
- `dsh-plugin/lib/web-search-config.mjs:38` `SEARCH_SWITCH_TARGET_DEEPSEEK`（decl）— 声明外 0 次引用
- `dsh-plugin/lib/web-search-config.mjs:586` `switchWorkBuddyWebSearchToBridge`（decl）— 声明外 0 次引用
- `dsh-plugin/lib/workbuddy-accounts.mjs:96` `attachNicknames`（decl）— 声明外 0 次引用
- `lib/client-connect.mjs:2570` `fileSize`（decl）— 声明外 0 次引用

## 3. 仅文件内使用的导出（可去掉 export 关键字，不能直接删实现）

- `bridge/busy.mjs:38` `BUSY_LEVELS` — 同文件引用 1 次（same: L118），无外部引用
- `bridge/busy.mjs:51` `BUSY_BATCH_SIZE` — 同文件引用 2 次（same: L150, L152），无外部引用
- `bridge/busy.mjs:197` `busySymbol` — 同文件引用 1 次（same: L222），无外部引用
- `bridge/miora-image.mjs:32` `IMAGE_GENERATE_PATH` — 同文件引用 1 次（same: L192），无外部引用
- `bridge/miora-image.mjs:33` `IMAGE_EDIT_PATH` — 同文件引用 1 次（same: L192），无外部引用
- `bridge/miora-image.mjs:34` `IMAGE_QUERY_PATH` — 同文件引用 1 次（same: L254），无外部引用
- `bridge/miora-media-core.mjs:30` `DEFAULT_INPUT_MAX_BYTES` — 同文件引用 1 次（same: L508），无外部引用
- `bridge/miora-media-core.mjs:35` `QUERY_TIMEOUT_MS` — 同文件引用 1 次（same: L848），无外部引用
- `bridge/miora-media-core.mjs:414` `publicHttpsUrl` — 同文件引用 4 次（same: L165, L362, L421），无外部引用
- `bridge/miora-media-core.mjs:471` `inlineInputBudgetBytes` — 同文件引用 1 次（same: L489），无外部引用
- `bridge/miora-media-core.mjs:477` `inlineInputBytes` — 同文件引用 1 次（same: L488），无外部引用
- `bridge/miora-video.mjs:30` `VIDEO_SUBMIT_PATH` — 同文件引用 1 次（same: L276），无外部引用
- `bridge/miora-video.mjs:31` `VIDEO_QUERY_PATH` — 同文件引用 1 次（same: L329），无外部引用
- `config.mjs:133` `resolveDshRuntime` — 同文件引用 2 次（same: L138, L704），无外部引用
- `config.mjs:138` `dshDesktopVersion` — 同文件引用 1 次（same: L705），无外部引用
- `dsh-plugin/lib/adapter.mjs:44` `EFFORT_NAMES` — 同文件引用 2 次（same: L53, L1288），无外部引用
- `dsh-plugin/lib/adapter.mjs:95` `ERROR_HINTS` — 同文件引用 3 次（same: L168, L1319, L1393），无外部引用
- `dsh-plugin/lib/adapter.mjs:607` `toWireTools` — 同文件引用 1 次（same: L1343），无外部引用
- `dsh-plugin/lib/bridge.mjs:42` `BRIDGE_LOG_REL` — 同文件引用 1 次（same: L441），无外部引用
- `dsh-plugin/lib/bridge.mjs:47` `authHeaders` — 同文件引用 1 次（same: L117），无外部引用
- `dsh-plugin/lib/console.mjs:43` `CONSOLE_SCRIPT_REL` — 同文件引用 3 次（same: L57, L147, L170），无外部引用
- `dsh-plugin/lib/console.mjs:45` `CONSOLE_LOG_REL` — 同文件引用 1 次（same: L148），无外部引用
- `dsh-plugin/lib/media-file.mjs:35` `DEFAULT_DOWNLOAD_TIMEOUT_MS` — 同文件引用 1 次（same: L273），无外部引用
- `dsh-plugin/lib/models.mjs:60` `effectiveContextWindow` — 同文件引用 3 次（same: L77, L158, L285），无外部引用
- `dsh-plugin/lib/models.mjs:75` `describeModel` — 同文件引用 2 次（same: L185, L186），无外部引用
- `dsh-plugin/lib/models.mjs:133` `modelBusyLabel` — 同文件引用 1 次（same: L176），无外部引用
- `dsh-plugin/lib/native-import.mjs:141` `warmProjectionCache` — 同文件引用 1 次（same: L366），无外部引用
- `dsh-plugin/lib/native-import.mjs:192` `createNativeWriter` — 同文件引用 1 次（same: L402），无外部引用
- `dsh-plugin/lib/plugin-update.mjs:51` `defaultUpdateStateDir` — 同文件引用 1 次（same: L506），无外部引用
- `dsh-plugin/lib/release-update.mjs:167` `fetchReleaseFeed` — 同文件引用 1 次（same: L224），无外部引用
- `dsh-plugin/lib/web-search-config.mjs:13` `WEB_SEARCH_ENTRY_ID` — 同文件引用 12 次（same: L92, L147, L162），无外部引用
- `dsh-plugin/lib/web-search-config.mjs:14` `WEB_ENTRY_ID` — 同文件引用 10 次（same: L80, L148, L163），无外部引用
- `lib/autostart.mjs:18` `AUTOSTART_RUN_KEY` — 同文件引用 3 次（same: L40, L45, L50），无外部引用
- `lib/client-connect.mjs:250` `clientPathSource` — 同文件引用 2 次（same: L1623, L1649），无外部引用
- `lib/client-connect.mjs:262` `clientInstalled` — 同文件引用 2 次（same: L1600, L1648），无外部引用
- `lib/client-connect.mjs:703` `readModelContextOverride` — 同文件引用 1 次（same: L741），无外部引用
- `lib/client-connect.mjs:713` `readModelOutputOverride` — 同文件引用 1 次（same: L777），无外部引用
- `lib/client-connect.mjs:735` `claudeContextWindow` — 同文件引用 2 次（same: L757, L1952），无外部引用
- `lib/client-connect.mjs:771` `claudeOutputWindow` — 同文件引用 1 次（same: L787），无外部引用
- `lib/client-connect.mjs:1680` `readCatalogCache` — 同文件引用 1 次（same: L1795），无外部引用
- `lib/client-connect.mjs:1900` `resolveModelSelection` — 同文件引用 2 次（same: L1307, L1926），无外部引用
- `lib/diagnostics.mjs:34` `decodeJwtClaims` — 同文件引用 2 次（same: L608, L1430），无外部引用
- `lib/diagnostics.mjs:737` `isFreshAuthEntry` — 同文件引用 4 次（same: L804, L805, L860），无外部引用
- `lib/dsh.mjs:47` `patchEntryDisabled` — 同文件引用 1 次（same: L82），无外部引用
- `lib/dsh.mjs:716` `mergeSettings` — 同文件引用 1 次（same: L840），无外部引用
- `lib/find-dsh.mjs:153` `scanForDshRuntime` — 同文件引用 1 次（same: L284），无外部引用
- `lib/find-dsh.mjs:283` `dshRuntimeCandidates` — 同文件引用 1 次（same: L295），无外部引用
- `tools/dev/api-shape.mjs:36` `CAPTURED_ROUTES` — 同文件引用 2 次（same: L138, L317），无外部引用
- `tools/dev/api-shape.mjs:105` `captureRoute` — 同文件引用 1 次（same: L140），无外部引用
- `tools/dev/api-shape.mjs:135` `captureAll` — 同文件引用 2 次（same: L305, L315），无外部引用
- `tools/dev/api-shape.mjs:228` `validateBody` — 同文件引用 2 次（same: L285, L293），无外部引用
- `tools/dev/bridge-ports.mjs:122` `isPortFree` — 同文件引用 1 次（same: L110），无外部引用
- `tools/dev/codex-mcp-tools-probe/mcp-core.mjs:12` `TOOLS` — 同文件引用 1 次（same: L46），无外部引用
- `tools/dev/contrast-scan.mjs:46` `CONTROL_SELECTOR` — 同文件引用 1 次（same: L60），无外部引用
- `tools/dev/fixtures.mjs:203` `overviewFixture` — 同文件引用 1 次（same: L831），无外部引用
- `tools/dev/ui-harness.mjs:290` `fetchStubSource` — 同文件引用 1 次（same: L696），无外部引用
- `web/src/lib/upstream.ts:4` `UPSTREAM_NOTIFY_KEY` — 同文件引用 3 次（same: L9, L17, L41），无外部引用

## 4. 仅测试/仅文档引用的导出

- [仅测试引用] `bridge/busy.mjs:117` `normalizeBusyLevel` — same: L136; test: bridge/busy.test.mjs:35, bridge/busy.test.mjs:36, bridge/busy.test.mjs:39, bridge/busy.test.mjs:41
- [仅测试引用] `bridge/busy.mjs:130` `parseBusyLevels` — same: L322; test: bridge/busy.test.mjs:46, bridge/busy.test.mjs:59, bridge/busy.test.mjs:60
- [仅测试引用] `bridge/busy.mjs:150` `batchModelIds` — same: L286; test: bridge/busy.test.mjs:66, bridge/busy.test.mjs:74, bridge/busy.test.mjs:76, bridge/busy.test.mjs:77
- [仅测试引用] `bridge/busy.mjs:220` `busyDisplaySuffix` — test: bridge/busy.test.mjs:95, bridge/busy.test.mjs:96, bridge/busy.test.mjs:97, bridge/busy.test.mjs:98
- [仅测试引用] `bridge/busy.mjs:247` `attachBusyLevels` — test: bridge/busy.test.mjs:109, bridge/busy.test.mjs:112
- [仅测试引用] `bridge/miora-image.mjs:117` `buildImageSubmitBody` — same: L187; test: bridge/miora-image.test.mjs:9, bridge/miora-image.test.mjs:63, bridge/miora-image.test.mjs:77, bridge/miora-image.test.mjs:90, bridge/miora-image.test.mjs:97
- [仅测试引用] `bridge/miora-media-core.mjs:109` `normalizeMediaStatus` — same: L139, L143, L149; test: bridge/miora-video.test.mjs:623
- [仅测试引用] `bridge/miora-video.mjs:165` `buildVideoSubmitBody` — same: L269; test: bridge/miora-video.test.mjs:9, bridge/miora-video.test.mjs:34, bridge/miora-video.test.mjs:50, bridge/miora-video.test.mjs:62, bridge/miora-video.test.mjs:68
- [仅测试引用] `bridge/miora-video.mjs:342` `normalizeVideoStatus` — same: L345; test: bridge/miora-video.test.mjs:10, bridge/miora-video.test.mjs:112, bridge/miora-video.test.mjs:113, bridge/miora-video.test.mjs:114, bridge/miora-video.test.mjs:115
- [仅测试引用] `bridge/miora-video.mjs:342` `resetTempKeyCache` — same: L346; test: bridge/miora-image.test.mjs:14, bridge/miora-image.test.mjs:38, bridge/miora-image.test.mjs:51, bridge/miora-video.test.mjs:12, bridge/miora-video.test.mjs:31
- [仅测试引用] `bridge/promotions.mjs:29` `parseClockMinutes` — same: L93, L94; test: bridge/promotions.test.mjs:10, bridge/promotions.test.mjs:30, bridge/promotions.test.mjs:31, bridge/promotions.test.mjs:32, bridge/promotions.test.mjs:33
- [仅测试引用] `bridge/promotions.mjs:42` `minutesInTimeZone` — same: L91; test: bridge/promotions.test.mjs:8, bridge/promotions.test.mjs:40, bridge/promotions.test.mjs:41
- [仅测试引用] `bridge/promotions.mjs:75` `isPromotionActive` — same: L221; test: bridge/promotions.test.mjs:7, bridge/promotions.test.mjs:46, bridge/promotions.test.mjs:47, bridge/promotions.test.mjs:48, bridge/promotions.test.mjs:49
- [仅测试引用] `bridge/promotions.mjs:151` `normalizePromotion` — same: L195; test: bridge/promotions.test.mjs:9, bridge/promotions.test.mjs:16, bridge/promotions.test.mjs:60, bridge/promotions.test.mjs:66, bridge/promotions.test.mjs:78
- [仅测试引用] `bridge/promotions.mjs:219` `selectPromotion` — same: L266; test: bridge/promotions.test.mjs:12, bridge/promotions.test.mjs:221
- [仅测试引用] `dashboard/upstream-watch.mjs:72` `parseCommitFeed` — same: L141; test: lib/upstream-watch.test.mjs:7, lib/upstream-watch.test.mjs:35, lib/upstream-watch.test.mjs:36, lib/upstream-watch.test.mjs:43, lib/upstream-watch.test.mjs:47
- [仅测试引用] `dashboard/upstream-watch.mjs:103` `selectNewCommits` — same: L171; test: lib/upstream-watch.test.mjs:7, lib/upstream-watch.test.mjs:46, lib/upstream-watch.test.mjs:48, lib/upstream-watch.test.mjs:51, lib/upstream-watch.test.mjs:54
- [仅测试引用] `dsh-plugin/lib/adapter.mjs:119` `errorHint` — same: L1416; test: dsh-plugin/tests/adapter.test.mjs:15, dsh-plugin/tests/adapter.test.mjs:1276, dsh-plugin/tests/adapter.test.mjs:1285, dsh-plugin/tests/adapter.test.mjs:1290, dsh-plugin/tests/adapter.test.mjs:1292
- [仅测试引用] `dsh-plugin/lib/adapter.mjs:172` `classifyError` — same: L770, L1411; test: dsh-plugin/tests/adapter.test.mjs:15, dsh-plugin/tests/adapter.test.mjs:572, dsh-plugin/tests/adapter.test.mjs:1274
- [仅测试引用] `dsh-plugin/lib/bridge.mjs:28` `bridgeBuildHash` — same: L494; test: dsh-plugin/tests/plugin.test.mjs:20, dsh-plugin/tests/plugin.test.mjs:742, dsh-plugin/tests/plugin.test.mjs:796, dsh-plugin/tests/plugin.test.mjs:1928, dsh-plugin/tests/plugin.test.mjs:1930
- [仅测试引用] `dsh-plugin/lib/bridge.mjs:40` `BRIDGE_LOG_MAX_BYTES` — same: L16; test: dsh-plugin/tests/log-rotation.test.mjs:13, dsh-plugin/tests/log-rotation.test.mjs:19, dsh-plugin/tests/log-rotation.test.mjs:24, dsh-plugin/tests/log-rotation.test.mjs:45, dsh-plugin/tests/log-rotation.test.mjs:47
- [仅测试引用] `dsh-plugin/lib/console.mjs:41` `CONSOLE_READ_CAP` — same: L243, L255; test: dsh-plugin/tests/plugin.test.mjs:1354, dsh-plugin/tests/plugin.test.mjs:1360, dsh-plugin/tests/plugin.test.mjs:1375, dsh-plugin/tests/plugin.test.mjs:1387, dsh-plugin/tests/plugin.test.mjs:1388
- [仅测试引用] `dsh-plugin/lib/console.mjs:53` `consoleBuildHash` — same: L179; test: dsh-plugin/tests/plugin.test.mjs:1292, dsh-plugin/tests/plugin.test.mjs:1299
- [仅测试引用] `dsh-plugin/lib/import/scan-cache.mjs:58` `persistScanCache` — same: L81; test: dsh-plugin/tests/import-scan-cache.test.mjs:22
- [仅测试引用] `dsh-plugin/lib/legacy.mjs:45` `locateProviderBlock` — same: L135, L173; test: dsh-plugin/tests/plugin.test.mjs:14, dsh-plugin/tests/plugin.test.mjs:279, dsh-plugin/tests/plugin.test.mjs:280, dsh-plugin/tests/plugin.test.mjs:298, dsh-plugin/tests/plugin.test.mjs:300
- [仅测试引用] `dsh-plugin/lib/legacy.mjs:167` `detectInFile` — same: L189, L235; test: dsh-plugin/tests/plugin.test.mjs:14, dsh-plugin/tests/plugin.test.mjs:346
- [仅测试引用] `dsh-plugin/lib/media-file.mjs:34` `DEFAULT_MAX_DOWNLOAD_BYTES` — same: L272; test: dsh-plugin/tests/media-file.test.mjs:15, dsh-plugin/tests/media-file.test.mjs:148, dsh-plugin/tests/media-file.test.mjs:475
- [仅测试引用] `dsh-plugin/lib/media-file.mjs:66` `sniffExtension` — same: L237; test: dsh-plugin/tests/media-file.test.mjs:22, dsh-plugin/tests/media-file.test.mjs:340, dsh-plugin/tests/media-file.test.mjs:342, dsh-plugin/tests/media-file.test.mjs:343, dsh-plugin/tests/media-file.test.mjs:344
- [仅测试引用] `dsh-plugin/lib/media-file.mjs:92` `safeIdFragment` — same: L125; test: dsh-plugin/tests/media-file.test.mjs:20, dsh-plugin/tests/media-file.test.mjs:40, dsh-plugin/tests/media-file.test.mjs:41, dsh-plugin/tests/media-file.test.mjs:42, dsh-plugin/tests/media-file.test.mjs:43
- [仅测试引用] `dsh-plugin/lib/media-file.mjs:101` `pickExtension` — same: L125; test: dsh-plugin/tests/media-file.test.mjs:18, dsh-plugin/tests/media-file.test.mjs:51, dsh-plugin/tests/media-file.test.mjs:52, dsh-plugin/tests/media-file.test.mjs:53, dsh-plugin/tests/media-file.test.mjs:54
- [仅测试引用] `dsh-plugin/lib/media-file.mjs:119` `mediaFileName` — same: L283; test: dsh-plugin/tests/media-file.test.mjs:17, dsh-plugin/tests/media-file.test.mjs:30, dsh-plugin/tests/media-file.test.mjs:34, dsh-plugin/tests/media-file.test.mjs:44, dsh-plugin/tests/media-file.test.mjs:230
- [仅测试引用] `dsh-plugin/lib/media-file.mjs:135` `resolveTargetPath` — same: L284; test: dsh-plugin/tests/media-file.test.mjs:19, dsh-plugin/tests/media-file.test.mjs:64, dsh-plugin/tests/media-file.test.mjs:70, dsh-plugin/tests/media-file.test.mjs:75, dsh-plugin/tests/media-file.test.mjs:81
- [仅测试引用] `dsh-plugin/lib/model-prefs-sync.mjs:25` `stableJson` — same: L27, L28, L33; test: dsh-plugin/tests/model-prefs-sync.test.mjs:7, dsh-plugin/tests/model-prefs-sync.test.mjs:64
- [仅测试引用] `dsh-plugin/lib/model-prefs-sync.mjs:32` `sameModelMap` — same: L71, L72; test: dsh-plugin/tests/model-prefs-sync.test.mjs:7, dsh-plugin/tests/model-prefs-sync.test.mjs:60, dsh-plugin/tests/model-prefs-sync.test.mjs:61, dsh-plugin/tests/model-prefs-sync.test.mjs:62, dsh-plugin/tests/model-prefs-sync.test.mjs:63
- [仅测试引用] `dsh-plugin/lib/plugin-update.mjs:65` `detectInstallLayout` — same: L521, L728, L855; test: dsh-plugin/tests/plugin-update.test.mjs:16, dsh-plugin/tests/plugin-update.test.mjs:105, dsh-plugin/tests/plugin-update.test.mjs:110, dsh-plugin/tests/plugin-update.test.mjs:120, dsh-plugin/tests/plugin-update.test.mjs:130
- [仅测试引用] `dsh-plugin/lib/plugin-update.mjs:111` `releaseDownloadTarget` — same: L637; test: dsh-plugin/tests/plugin-update.test.mjs:22, dsh-plugin/tests/plugin-update.test.mjs:135, dsh-plugin/tests/plugin-update.test.mjs:137, dsh-plugin/tests/plugin-update.test.mjs:139, dsh-plugin/tests/plugin-update.test.mjs:141
- [仅测试引用] `dsh-plugin/lib/plugin-update.mjs:219` `extractPackageEntries` — same: L695; test: dsh-plugin/tests/plugin-update.test.mjs:18, dsh-plugin/tests/plugin-update.test.mjs:144, dsh-plugin/tests/plugin-update.test.mjs:146, dsh-plugin/tests/plugin-update.test.mjs:155, dsh-plugin/tests/plugin-update.test.mjs:168
- [仅测试引用] `dsh-plugin/lib/plugin-update.mjs:259` `validatePackageEntries` — same: L696; test: dsh-plugin/tests/plugin-update.test.mjs:24, dsh-plugin/tests/plugin-update.test.mjs:144, dsh-plugin/tests/plugin-update.test.mjs:148, dsh-plugin/tests/plugin-update.test.mjs:149, dsh-plugin/tests/plugin-update.test.mjs:150
- [仅测试引用] `dsh-plugin/lib/plugin-update.mjs:282` `downloadWithCurl` — same: L499, L511; test: dsh-plugin/tests/plugin-update.test.mjs:17, dsh-plugin/tests/plugin-update.test.mjs:649, dsh-plugin/tests/plugin-update.test.mjs:680, dsh-plugin/tests/plugin-update.test.mjs:687, dsh-plugin/tests/plugin-update.test.mjs:705
- [仅测试引用] `dsh-plugin/lib/plugin-update.mjs:416` `prepareApply` — same: L707; test: dsh-plugin/tests/plugin-update.test.mjs:20, dsh-plugin/tests/plugin-update.test.mjs:723
- [仅测试引用] `dsh-plugin/lib/plugin-update.mjs:451` `applyEntries` — same: L712; test: dsh-plugin/tests/plugin-update.test.mjs:14, dsh-plugin/tests/plugin-update.test.mjs:710, dsh-plugin/tests/plugin-update.test.mjs:725
- [仅测试引用] `dsh-plugin/lib/plugin-update.mjs:467` `rollbackManifest` — same: L738, L843; test: dsh-plugin/tests/plugin-update.test.mjs:23, dsh-plugin/tests/plugin-update.test.mjs:710, dsh-plugin/tests/plugin-update.test.mjs:728
- [仅测试引用] `dsh-plugin/lib/release-update.mjs:47` `compareVersions` — same: L77; test: dsh-plugin/tests/plugin.test.mjs:1502, dsh-plugin/tests/plugin.test.mjs:1513, dsh-plugin/tests/plugin.test.mjs:1514, dsh-plugin/tests/release-update.test.mjs:4, dsh-plugin/tests/release-update.test.mjs:18
- [仅测试引用] `dsh-plugin/lib/release-update.mjs:61` `parseReleaseFeed` — same: L234; test: dsh-plugin/tests/plugin.test.mjs:1502, dsh-plugin/tests/plugin.test.mjs:1506, dsh-plugin/tests/release-update.test.mjs:4, dsh-plugin/tests/release-update.test.mjs:25, dsh-plugin/tests/release-update.test.mjs:26
- [仅测试引用] `dsh-plugin/lib/release-update.mjs:213` `resetReleaseCache` — test: dsh-plugin/tests/release-update.test.mjs:4, dsh-plugin/tests/release-update.test.mjs:45, dsh-plugin/tests/release-update.test.mjs:70
- [仅测试引用] `dsh-plugin/lib/web-search-config.mjs:15` `SEARCH_KEY_REF` — same: L63, L85, L97; test: dsh-plugin/tests/web-search-auto-apply.test.mjs:19, dsh-plugin/tests/web-search-auto-apply.test.mjs:208, dsh-plugin/tests/web-search-auto-apply.test.mjs:210, dsh-plugin/tests/web-search-auto-apply.test.mjs:238, dsh-plugin/tests/web-search-auto-apply.test.mjs:303
- [仅测试引用] `dsh-plugin/lib/web-search-config.mjs:32` `SEARCH_CHANNEL_DEEPSEEK` — same: L785; test: dsh-plugin/tests/web-search-switch.test.mjs:35, dsh-plugin/tests/web-search-switch.test.mjs:111, dsh-plugin/tests/web-search-switch.test.mjs:119
- [仅测试引用] `dsh-plugin/lib/web-search-config.mjs:33` `SEARCH_CHANNEL_EXTERNAL` — same: L767, L778; test: dsh-plugin/tests/web-search-switch.test.mjs:36, dsh-plugin/tests/web-search-switch.test.mjs:127, dsh-plugin/tests/web-search-switch.test.mjs:136, dsh-plugin/tests/web-search-switch.test.mjs:416
- [仅测试引用] `dsh-plugin/lib/web-search-config.mjs:34` `SEARCH_CHANNEL_UNKNOWN` — same: L746; test: dsh-plugin/tests/web-search-switch.test.mjs:37, dsh-plugin/tests/web-search-switch.test.mjs:141
- [仅测试引用] `dsh-plugin/lib/web-search-config.mjs:248` `isBridgeSearchEndpoint` — same: L276, L301, L497; test: dsh-plugin/tests/web-search-auto.test.mjs:6, dsh-plugin/tests/web-search-auto.test.mjs:17, dsh-plugin/tests/web-search-auto.test.mjs:18, dsh-plugin/tests/web-search-auto.test.mjs:19, dsh-plugin/tests/web-search-auto.test.mjs:21
- [仅测试引用] `dsh-plugin/lib/web-search-config.mjs:437` `readWebSearchUserLayers` — same: L668; test: dsh-plugin/tests/web-search-auto.test.mjs:9, dsh-plugin/tests/web-search-auto.test.mjs:212, dsh-plugin/tests/web-search-auto.test.mjs:213, dsh-plugin/tests/web-search-auto.test.mjs:214, dsh-plugin/tests/web-search-config.test.mjs:12
- [仅测试引用] `lib/account-health.mjs:16` `MODEL_BUSY_COOLDOWN_MS` — same: L100, L161, L176; test: lib/account-health.test.mjs:9, lib/account-health.test.mjs:36, lib/account-health.test.mjs:64, lib/account-health.test.mjs:65
- [仅测试引用] `lib/account-health.mjs:17` `TRANSPORT_COOLDOWN_MS` — same: L108, L109, L111; test: lib/account-health.test.mjs:9, lib/account-health.test.mjs:66, lib/account-health.test.mjs:67, lib/account-health.test.mjs:68, lib/account-health.test.mjs:69
- [仅测试引用] `lib/account-health.mjs:19` `CONCLUSIVE` — same: L140, L142, L173; test: lib/account-health.test.mjs:9, lib/account-health.test.mjs:135, lib/account-health.test.mjs:137
- [仅测试引用] `lib/account-health.mjs:20` `TRANSIENT` — same: L140, L142; test: lib/account-health.test.mjs:9, lib/account-health.test.mjs:136
- [仅测试引用] `lib/account-visibility.mjs:73` `upstreamAuthError` — same: L127, L208; test: lib/account-visibility.test.mjs:10, lib/account-visibility.test.mjs:150, lib/account-visibility.test.mjs:151, lib/account-visibility.test.mjs:152, lib/account-visibility.test.mjs:153
- [仅测试引用] `lib/atrest.mjs:99` `deriveAtRestKey` — same: L153, L280, L314; test: lib/atrest.test.mjs:12, lib/atrest.test.mjs:23, lib/atrest.test.mjs:97, lib/atrest.test.mjs:99, lib/atrest.test.mjs:161
- [仅测试引用] `lib/atrest.mjs:157` `sealEncryptedField` — same: L159; test: lib/atrest.test.mjs:29, lib/atrest.test.mjs:246, lib/atrest.test.mjs:254, lib/atrest.test.mjs:256, lib/atrest.test.mjs:263
- [仅测试引用] `lib/atrest.mjs:342` `resetKeyPayloadCache` — test: lib/atrest.test.mjs:176, lib/atrest.test.mjs:236
- [仅测试引用] `lib/autostart.mjs:19` `AUTOSTART_VALUE_NAME` — same: L40, L40, L45; test: lib/autostart.test.mjs:3, lib/autostart.test.mjs:32, lib/autostart.test.mjs:95, lib/autostart.test.mjs:100
- [仅测试引用] `lib/autostart.mjs:24` `autostartCommand` — same: L184; test: lib/autostart.test.mjs:3, lib/autostart.test.mjs:7, lib/autostart.test.mjs:8, lib/autostart.test.mjs:52, lib/autostart.test.mjs:53
- [仅测试引用] `lib/autostart.mjs:114` `parseAutostartRegOutput` — same: L148; test: lib/autostart.test.mjs:3, lib/autostart.test.mjs:90, lib/autostart.test.mjs:92, lib/autostart.test.mjs:99, lib/autostart.test.mjs:100
- [仅测试引用] `lib/client-connect.mjs:462` `tomlTopLevel` — same: L590, L630; test: lib/client-connect.test.mjs:37, lib/client-connect.test.mjs:412, lib/client-connect.test.mjs:429, lib/client-connect.test.mjs:440
- [仅测试引用] `lib/client-connect.mjs:521` `tomlUpsertSection` — same: L612, L634; test: lib/client-connect.test.mjs:37, lib/client-connect.test.mjs:470
- [仅测试引用] `lib/client-connect.mjs:541` `tomlRemoveSection` — same: L633; test: lib/client-connect.test.mjs:37, lib/client-connect.test.mjs:479
- [仅测试引用] `lib/client-connect.mjs:1645` `listClients` — test: lib/client-connect.test.mjs:40
- [仅测试引用] `lib/client-connect.mjs:1675` `catalogCachePath` — same: L1681, L1688; test: lib/client-connect.test.mjs:41, lib/client-connect.test.mjs:2128
- [仅测试引用] `lib/client-connect.mjs:1857` `defaultModelFor` — same: L1927; test: lib/client-connect.test.mjs:38, lib/client-connect.test.mjs:1080, lib/client-connect.test.mjs:1082, lib/client-connect.test.mjs:1083, lib/client-connect.test.mjs:1084
- [仅测试引用] `lib/client-connect.mjs:2661` `clientMode` — same: L1594, L2364, L2385; test: lib/client-connect.test.mjs:42, lib/client-connect.test.mjs:1918, lib/client-connect.test.mjs:1922, lib/client-connect.test.mjs:1931, lib/client-connect.test.mjs:1949
- [仅测试引用] `lib/client-connect.mjs:2697` `currentModelFor` — same: L2232, L2730; test: lib/client-connect.test.mjs:39, lib/client-connect.test.mjs:1117, lib/client-connect.test.mjs:1126, lib/client-connect.test.mjs:1127, lib/client-connect.test.mjs:1129
- [仅测试引用] `lib/client-connect.mjs:2743` `currentModelsFor` — same: L2778; test: lib/client-connect.test.mjs:39, lib/client-connect.test.mjs:2243, lib/client-connect.test.mjs:2250, lib/client-connect.test.mjs:2261, lib/client-connect.test.mjs:2262
- [仅测试引用] `lib/desktop-safe-switch.mjs:68` `normalizeEdition` — same: L77, L139, L158; test: lib/desktop-safe-switch.test.mjs:11, lib/desktop-safe-switch.test.mjs:25, lib/desktop-safe-switch.test.mjs:26, lib/desktop-safe-switch.test.mjs:27, lib/desktop-safe-switch.test.mjs:28
- [仅测试引用] `lib/desktop-safe-switch.mjs:76` `resolveEditionActiveAuthFile` — same: L320, L320, L390; test: lib/desktop-safe-switch.test.mjs:49, lib/desktop-safe-switch.test.mjs:91, lib/desktop-safe-switch.test.mjs:126, lib/desktop-safe-switch.test.mjs:146
- [仅测试引用] `lib/desktop-safe-switch.mjs:138` `resolveEditionLauncherExe` — same: L321, L321, L391; test: lib/desktop-safe-switch.test.mjs:50, lib/desktop-safe-switch.test.mjs:92, lib/desktop-safe-switch.test.mjs:127
- [仅测试引用] `lib/desktop-safe-switch.mjs:205` `findRunningEditionProcesses` — same: L239, L239, L319; test: lib/desktop-safe-switch.test.mjs:51, lib/desktop-safe-switch.test.mjs:93, lib/desktop-safe-switch.test.mjs:128
- [仅测试引用] `lib/desktop-safe-switch.mjs:238` `stopEditionProcesses` — same: L444, L444, L595; test: lib/desktop-safe-switch.test.mjs:94
- [仅测试引用] `lib/desktop-safe-switch.mjs:311` `buildSavedSnapshotName` — same: L478, L596; test: lib/desktop-safe-switch.test.mjs:12, lib/desktop-safe-switch.test.mjs:25, lib/desktop-safe-switch.test.mjs:33
- [仅测试引用] `lib/diagnostics.mjs:278` `PROBE_INPUT_TOKEN_CHOICES` — same: L309, L310; test: lib/probe-volume.test.mjs:27, lib/probe-volume.test.mjs:44, lib/probe-volume.test.mjs:50, lib/probe-volume.test.mjs:52, lib/probe-volume.test.mjs:58
- [仅测试引用] `lib/diagnostics.mjs:287` `DEFAULT_PROBE_INPUT_TOKENS` — same: L308, L410; test: lib/probe-volume.test.mjs:28, lib/probe-volume.test.mjs:36, lib/probe-volume.test.mjs:37, lib/probe-volume.test.mjs:38, lib/probe-volume.test.mjs:39
- [仅测试引用] `lib/diagnostics.mjs:339` `estimateProbeCredits` — same: L276; test: lib/probe-volume.test.mjs:31, lib/probe-volume.test.mjs:95, lib/probe-volume.test.mjs:96, lib/probe-volume.test.mjs:97, lib/probe-volume.test.mjs:98
- [仅测试引用] `lib/diagnostics.mjs:1506` `describeClientInstall` — same: L1550; test: lib/diagnostics.install.test.mjs:14, lib/diagnostics.install.test.mjs:21, lib/diagnostics.install.test.mjs:24, lib/diagnostics.install.test.mjs:33, lib/diagnostics.install.test.mjs:45
- [仅测试引用] `lib/dsh.mjs:26` `isOptionalBundle` — same: L332; test: lib/dsh.test.mjs:21, lib/dsh.test.mjs:49, lib/dsh.test.mjs:50
- [仅测试引用] `lib/dsh.mjs:679` `buildSettings` — same: L711, L718, L719; test: dsh-plugin/tests/security.test.mjs:87, dsh-plugin/tests/security.test.mjs:88, dsh-plugin/tests/security.test.mjs:90
- [仅测试引用] `lib/failover.mjs:42` `accountRegionOf` — same: L86, L87, L202; test: lib/account-health.test.mjs:10, lib/account-health.test.mjs:169, lib/account-health.test.mjs:170, lib/account-health.test.mjs:171, lib/account-health.test.mjs:172
- [仅测试引用] `lib/failover.mjs:117` `CREDITS_EXPIRING_MS` — same: L155; test: lib/expiring.test.mjs:18, lib/expiring.test.mjs:73
- [仅测试引用] `lib/failover.mjs:469` `isAccountAuthInvalid` — test: lib/credential-health.test.mjs:20, lib/credential-health.test.mjs:133, lib/credential-health.test.mjs:134, lib/credential-health.test.mjs:135, lib/credential-health.test.mjs:136
- [仅测试引用] `lib/find-dsh.mjs:31` `looksLikeDshRuntime` — same: L21, L64, L99; test: lib/find-dsh.test.mjs:18, lib/find-dsh.test.mjs:57, lib/find-dsh.test.mjs:58, lib/find-dsh.test.mjs:59, lib/find-dsh.test.mjs:60
- [仅测试引用] `lib/find-dsh.mjs:57` `dshRuntimeFromExecPath` — same: L169; test: lib/find-dsh.test.mjs:15, lib/find-dsh.test.mjs:143, lib/find-dsh.test.mjs:153, lib/find-dsh.test.mjs:159, lib/find-dsh.test.mjs:160
- [仅测试引用] `lib/find-dsh.mjs:164` `staticDshRuntimeCandidates` — same: L284; test: lib/find-dsh.test.mjs:19, lib/find-dsh.test.mjs:128
- [仅测试引用] `lib/find-dsh.mjs:229` `extractDshRuntimeFromSignals` — same: L277; test: lib/find-dsh.test.mjs:16, lib/find-dsh.test.mjs:76, lib/find-dsh.test.mjs:94, lib/find-dsh.test.mjs:115, lib/find-dsh.test.mjs:117
- [仅测试引用] `lib/find-dsh.mjs:256` `probeDshFromSystemSignals` — same: L296; test: lib/find-dsh.test.mjs:88
- [仅测试引用] `lib/find-workbuddy.mjs:396` `macAppExeCandidates` — same: L281, L470; test: lib/find-workbuddy.test.mjs:20, lib/find-workbuddy.test.mjs:225
- [仅测试引用] `lib/find-workbuddy.mjs:409` `macAppDirs` — same: L281; test: lib/find-workbuddy.test.mjs:19, lib/find-workbuddy.test.mjs:224
- [仅测试引用] `lib/limits.mjs:31` `LIMIT_HISTORY_MAX_AGE_MS` — same: L199; test: lib/limits.test.mjs:35, lib/limits.test.mjs:146
- [仅测试引用] `lib/limits.mjs:37` `withinResetRange` — same: L71, L77; test: lib/limits.test.mjs:34, lib/limits.test.mjs:236
- [仅测试引用] `lib/limits.mjs:83` `limitHistoryKey` — same: L183, L222, L293; test: lib/limits.test.mjs:30, lib/limits.test.mjs:116, lib/limits.test.mjs:135, lib/limits.test.mjs:141, lib/limits.test.mjs:144
- [仅测试引用] `lib/limits.mjs:88` `isLimitExpired` — same: L134, L197, L221; test: lib/limits.test.mjs:31, lib/limits.test.mjs:297, lib/limits.test.mjs:298, lib/limits.test.mjs:299, lib/limits.test.mjs:300
- [仅测试引用] `lib/model-prefs.mjs:183` `normalizeContextWindowInput` — same: L215; test: lib/model-prefs.test.mjs:10, lib/model-prefs.test.mjs:87, lib/model-prefs.test.mjs:89, lib/model-prefs.test.mjs:90
- [仅测试引用] `lib/model-prefs.mjs:193` `normalizeMaxTokensInput` — same: L220; test: lib/model-prefs.test.mjs:10, lib/model-prefs.test.mjs:88
- [仅测试引用] `lib/tps.mjs:32` `MIN_GENERATION_MS` — same: L65, L66; test: lib/tps.test.mjs:11, lib/tps.test.mjs:50, lib/tps.test.mjs:52, lib/tps.test.mjs:56, lib/tps.test.mjs:113
- [仅测试引用] `lib/tps.mjs:120` `tpsProbeable` — test: lib/tps.test.mjs:10, lib/tps.test.mjs:103, lib/tps.test.mjs:104, lib/tps.test.mjs:106, lib/tps.test.mjs:107
- [仅测试引用] `tools/dev/bridge-ports.mjs:62` `pickBridgePort` — same: L6, L7, L80; test: bridge/account-archive.test.mjs:35, bridge/account-auto-restore-crossdir.test.mjs:22, bridge/bridge-anthropic-model.test.mjs:27, bridge/bridge-anthropic.test.mjs:35, bridge/bridge-cors.test.mjs:32
- [仅测试引用] `tools/dev/bridge-ports.mjs:105` `reserveBridgePort` — same: L86; test: bridge/account-archive.test.mjs:35, bridge/account-archive.test.mjs:140, bridge/account-auto-restore-crossdir.test.mjs:22, bridge/account-auto-restore-crossdir.test.mjs:65, bridge/bridge-anthropic-model.test.mjs:27
- [仅测试引用] `tools/dev/bridge-ports.mjs:145` `isPortInUseError` — same: L211; test: bridge/account-archive.test.mjs:35, bridge/account-archive.test.mjs:203, bridge/account-auto-restore-crossdir.test.mjs:22, bridge/bridge-credentials.test.mjs:20, bridge/bridge-credentials.test.mjs:166
- [仅测试引用] `tools/dev/bridge-ports.mjs:195` `withBridgePortRetry` — same: L98, L168; test: bridge/bridge-startup.test.mjs:512, bridge/bridge-startup.test.mjs:516, bridge/bridge-startup.test.mjs:527
- [仅测试引用] `tools/dev/fixtures.mjs:33` `NOW` — same: L67, L69, L79; test: bridge/account-auto-restore.test.mjs:9, bridge/account-auto-restore.test.mjs:14, bridge/account-auto-restore.test.mjs:22, bridge/account-auto-restore.test.mjs:28, bridge/account-auto-restore.test.mjs:36
- [仅文档提及] `bridge/miora-media-core.mjs:168` `collectOutputUrls` — same: L228; doc: docs/VIDEO-GENERATION.md:204
- [仅文档提及] `dsh-plugin/lib/client-parsers.mjs:15` `contentToText` — same: L156, L162, L173; doc: docs/import-remediation-todo-2026-12-18.md:69, docs/import-review-2026-12-18.md:174
- [仅文档提及] `dsh-plugin/lib/import/import-run.mjs:74` `selectImportList` — same: L93; doc: docs/import-async-plan-2026-12-18.md:65, docs/import-remediation-todo-2026-12-18.md:60, docs/import-split-plan-2026-12-18.md:49, docs/import-split-plan-2026-12-18.md:75
- [仅文档提及] `dsh-plugin/lib/import/readers.mjs:96` `parseWorkBuddyRaw` — same: L21, L86; doc: CHANGELOG.md:125, docs/import-async-plan-2026-12-18.md:35, docs/import-async-plan-2026-12-18.md:85, docs/import-async-plan-2026-12-18.md:125
- [仅文档提及] `dsh-plugin/lib/models.mjs:101` `modelCostLabel` — same: L82, L169; doc: CHANGELOG.md:2034
- [仅文档提及] `dsh-plugin/lib/native-import.mjs:80` `attachSessionToWorkspaceFile` — doc: docs/import-remediation-todo-2026-12-18.md:33
- [仅文档提及] `lib/atrest.mjs:190` `fetchKeyPayload` — same: L279, L300; doc: docs/SECURITY-AUDIT-2026-10-09.md:499
- [仅文档提及] `lib/desktop-safe-switch.mjs:157` `resolveEditionLauncherExeAsync` — same: L391; doc: docs/perf-audit-2026-12-19.md:189
- [仅文档提及] `tools/dev/fixtures.mjs:637` `probeResultsFixture` — same: L883; doc: CHANGELOG.md:5988, CHANGELOG.md:6061, CONTRIBUTING.md:111, docs/ARCHITECTURE.md:588

## 5. 同名导出（可能重复实现）

- `accountRegionOf`：`lib/account-health.mjs:65`、`lib/failover.mjs:42`
- `attachSessionToWorkspaceFileSync`：`dsh-plugin/lib/import/workspace.mjs:27`、`dsh-plugin/lib/workbuddy-import.mjs:80`
- `BACKUP_ARCHIVE_LIMIT`：`dsh-plugin/lib/import/backup.mjs:135`、`dsh-plugin/lib/workbuddy-import.mjs:82`
- `backupSessionFile`：`dsh-plugin/lib/import/backup.mjs:216`、`dsh-plugin/lib/workbuddy-import.mjs:82`
- `backupSessionIndex`：`dsh-plugin/lib/import/backup.mjs:242`、`dsh-plugin/lib/workbuddy-import.mjs:82`
- `canonicalSessionId`：`dsh-plugin/lib/import/paths.mjs:107`、`dsh-plugin/lib/workbuddy-import.mjs:54`、`tools/dev/workbuddy-import.mjs:26`
- `clearImportScanCache`：`dsh-plugin/lib/import/scan.mjs:99`、`dsh-plugin/lib/workbuddy-import.mjs:93`
- `CLIENT_SOURCES`：`dsh-plugin/lib/import/sources.mjs:24`、`dsh-plugin/lib/workbuddy-import.mjs:74`、`tools/dev/workbuddy-import.mjs:26`
- `collectSessionDirs`：`dsh-plugin/lib/import/backup.mjs:33`、`dsh-plugin/lib/workbuddy-import.mjs:82`
- `cwdFromProjectDir`：`dsh-plugin/lib/import/readers.mjs:68`、`dsh-plugin/lib/workbuddy-import.mjs:76`
- `DEFAULT_MIORA_BASE`：`bridge/miora-media-core.mjs:22`、`bridge/miora-video.mjs:342`
- `detectClients`：`dsh-plugin/lib/import/sources.mjs:60`、`dsh-plugin/lib/workbuddy-import.mjs:74`
- `DSH_BACKUP_DIR`：`dsh-plugin/lib/import/paths.mjs:32`、`dsh-plugin/lib/workbuddy-import.mjs:54`
- `DSH_SESSIONS`：`dsh-plugin/lib/import/paths.mjs:30`、`dsh-plugin/lib/workbuddy-import.mjs:54`
- `dshBackupDir`：`dsh-plugin/lib/import/paths.mjs:26`、`dsh-plugin/lib/workbuddy-import.mjs:54`
- `dshSessionsDir`：`dsh-plugin/lib/import/paths.mjs:23`、`dsh-plugin/lib/workbuddy-import.mjs:54`
- `encodeSegment`：`dsh-plugin/lib/import/paths.mjs:85`、`dsh-plugin/lib/workbuddy-import.mjs:54`、`tools/dev/workbuddy-import.mjs:26`
- `groupByClientAndUser`：`dsh-plugin/lib/import/scan.mjs:536`、`dsh-plugin/lib/workbuddy-import.mjs:93`
- `humanDuration`：`dsh-plugin/lib/models.mjs:346`、`lib/diagnostics.mjs:62`
- `importScanCacheSize`：`dsh-plugin/lib/import/scan.mjs:116`、`dsh-plugin/lib/workbuddy-import.mjs:93`
- `importSessions`：`dsh-plugin/lib/import/import-run.mjs:211`、`dsh-plugin/lib/workbuddy-import.mjs:105`
- `importSessionsAsync`：`dsh-plugin/lib/import/import-run.mjs:383`、`dsh-plugin/lib/workbuddy-import.mjs:105`
- `importSessionsWithWriter`：`dsh-plugin/lib/import/import-run.mjs:405`、`dsh-plugin/lib/workbuddy-import.mjs:105`
- `isAbsoluteCwd`：`dsh-plugin/lib/import/paths.mjs:53`、`dsh-plugin/lib/workbuddy-import.mjs:54`
- `listSessionBackups`：`dsh-plugin/lib/import/backup.mjs:94`、`dsh-plugin/lib/workbuddy-import.mjs:82`
- `listWorkBuddySessions`：`dsh-plugin/lib/import/scan.mjs:465`、`dsh-plugin/lib/workbuddy-import.mjs:93`
- `listWorkBuddySessionsAsync`：`dsh-plugin/lib/import/scan.mjs:492`、`dsh-plugin/lib/workbuddy-import.mjs:93`
- `loadShape`：`tools/dev/api-shape.mjs:162`、`tools/dev/fixtures.mjs:889`
- `mangleCwd`：`dsh-plugin/lib/import/paths.mjs:120`、`dsh-plugin/lib/workbuddy-import.mjs:54`、`tools/dev/workbuddy-import.mjs:26`
- `MAX_IMPORT_SESSIONS`：`dsh-plugin/lib/import/limits.mjs:8`、`dsh-plugin/lib/workbuddy-import.mjs:70`
- `MAX_TEXT_CHARS`：`dsh-plugin/lib/import/limits.mjs:6`、`dsh-plugin/lib/workbuddy-import.mjs:70`
- `mergeDuplicateSessionDirs`：`dsh-plugin/lib/import/merge.mjs:97`、`dsh-plugin/lib/workbuddy-import.mjs:103`
- `MioraVideoError`：`bridge/miora-media-core.mjs:74`、`bridge/miora-video.mjs:342`
- `normalizeCwdForDsh`：`dsh-plugin/lib/import/paths.mjs:65`、`dsh-plugin/lib/workbuddy-import.mjs:54`、`tools/dev/workbuddy-import.mjs:26`
- `normalizeVideoStatus`：`bridge/miora-media-core.mjs:139`、`bridge/miora-video.mjs:342`
- `parseChecksumFile`：`dsh-plugin/lib/plugin-update.mjs:38`、`dsh-plugin/lib/release-update.mjs:102`
- `parseResetFromText`：`dsh-plugin/lib/index.js:341`、`lib/limits.mjs:58`
- `pickAccountFailoverTarget`：`dashboard/server.mjs:1245`、`dsh-plugin/lib/index.js:698`、`lib/failover.mjs:66`
- `pruneImportScanCache`：`dsh-plugin/lib/import/scan.mjs:103`、`dsh-plugin/lib/workbuddy-import.mjs:93`
- `readModelPrefs`：`dsh-plugin/lib/index.js:242`、`lib/model-prefs.mjs:128`
- `readModelPrefsFrom`：`dsh-plugin/lib/index.js:165`、`lib/model-prefs.mjs:108`
- `readProjectEnv`：`dsh-plugin/lib/index.js:43`、`lib/env-file.mjs:33`
- `readSessionIndex`：`dsh-plugin/lib/import/scan.mjs:53`、`dsh-plugin/lib/workbuddy-import.mjs:93`
- `readWorkBuddySession`：`dsh-plugin/lib/import/readers.mjs:85`、`dsh-plugin/lib/workbuddy-import.mjs:76`、`tools/dev/workbuddy-import.mjs:29`
- `readZstdFrames`：`dsh-plugin/lib/import/zstd.mjs:143`、`dsh-plugin/lib/workbuddy-import.mjs:72`
- `repairToolPairing`：`dsh-plugin/lib/import/events.mjs:29`、`dsh-plugin/lib/workbuddy-import.mjs:78`
- `resetTempKeyCache`：`bridge/miora-media-core.mjs:723`、`bridge/miora-video.mjs:342`
- `resolveDshHome`：`dsh-plugin/lib/import/paths.mjs:20`、`dsh-plugin/lib/workbuddy-import.mjs:54`
- `resolveImageInput`：`bridge/miora-media-core.mjs:506`、`bridge/miora-video.mjs:342`
- `restoreBackupFile`：`dsh-plugin/lib/import/backup.mjs:120`、`dsh-plugin/lib/workbuddy-import.mjs:82`
- `restoreLatestBackup`：`dsh-plugin/lib/import/backup.mjs:113`、`dsh-plugin/lib/workbuddy-import.mjs:82`
- `rotateLogIfNeeded`：`dsh-plugin/lib/bridge.mjs:40`、`lib/log-rotate.mjs:30`
- `runImportRequest`：`dsh-plugin/lib/import/request.mjs:22`、`dsh-plugin/lib/workbuddy-import.mjs:107`
- `sameSessionDir`：`dsh-plugin/lib/import/paths.mjs:154`、`dsh-plugin/lib/workbuddy-import.mjs:54`
- `sessionFilesInDir`：`dsh-plugin/lib/import/backup.mjs:15`、`dsh-plugin/lib/workbuddy-import.mjs:82`
- `splitZstdFrames`：`dsh-plugin/lib/import/zstd.mjs:77`、`dsh-plugin/lib/workbuddy-import.mjs:72`
- `textOf`：`dsh-plugin/lib/import/readers.mjs:38`、`dsh-plugin/lib/workbuddy-import.mjs:76`
- `toDshEvents`：`dsh-plugin/lib/import/events.mjs:174`、`dsh-plugin/lib/workbuddy-import.mjs:78`、`tools/dev/workbuddy-import.mjs:37`
- `toDshEventsWithReport`：`dsh-plugin/lib/import/events.mjs:150`、`dsh-plugin/lib/workbuddy-import.mjs:78`
- `WB_DB`：`dsh-plugin/lib/import/paths.mjs:14`、`dsh-plugin/lib/workbuddy-import.mjs:54`
- `WB_PROJECTS`：`dsh-plugin/lib/import/paths.mjs:13`、`dsh-plugin/lib/workbuddy-import.mjs:54`
- `writeModelPrefs`：`dsh-plugin/lib/index.js:247`、`lib/model-prefs.mjs:178`
- `writeModelPrefsTo`：`dsh-plugin/lib/index.js:200`、`lib/model-prefs.mjs:140`
- `writeZstdFrames`：`dsh-plugin/lib/import/zstd.mjs:45`、`dsh-plugin/lib/workbuddy-import.mjs:72`、`tools/dev/workbuddy-import.mjs:26`

## 6. 规范化后完全相同的函数体（跨文件）

- (~13 行，hash a8bcecb460bee4a8)：`tools/dev/test-console-ui.mjs:40` `findChrome`、`tools/dev/ui-harness.mjs:50` `findChrome`
- (~12 行，hash 3c6f487c7b23c769)：`lib/find-dsh.mjs:104` `windowsDrives`、`lib/find-workbuddy.mjs:256` `windowsDrives`
- (~11 行，hash ac7d960f98d0df12)：`bridge/workbuddy-bridge.mjs:1437` `wbListDirs`、`lib/find-dsh.mjs:82` `listDirs`、`lib/find-workbuddy.mjs:232` `listDirs`
- (~10 行，hash 5795f0df899ab71f)：`dashboard/upstream-watch.mjs:60` `decodeXml`、`dsh-plugin/lib/release-update.mjs:22` `decodeXml`
- (~10 行，hash c70eb50748731074)：`dsh-plugin/scripts/verify-standalone.mjs:56` `copyTree`、`tools/backup.mjs:42` `copyTree`
- (~9 行，hash 00e46783fb9b2d13)：`tools/dev/probe-codex-ctxlen-mapping.mjs:17` `readBridgeToken`、`tools/dev/probe-codex-standalone-websearch.mjs:45` `readBridgeToken`
- (~9 行，hash 48c73d6af96a9bbe)：`tools/dev/probe-codex-image-crash-repro.mjs:19` `readBridgeToken`、`tools/dev/probe-codex-responses-image.mjs:25` `readBridgeToken`、`tools/dev/probe-codex-tool-image-cost.mjs:25` `readBridgeToken`
- (~9 行，hash 4c8906e345833d4a)：`web/src/context/ConsoleContext.tsx:144` `withViewTransition`、`web/src/lib/i18n.tsx:102` `withViewTransition`
- (~7 行，hash 462b0b750c571405)：`bridge/workbuddy-bridge.mjs:3689` `archiveFileHash`、`dsh-plugin/lib/bridge.mjs:28` `bridgeBuildHash`
- (~7 行，hash 0c1b6e9c587bcb8e)：`dsh-plugin/lib/import/scan.mjs:171` `abortReason`、`dsh-plugin/lib/import/worker-client.mjs:27` `abortError`
- (~6 行，hash 3c45ddd7d56754ba)：`tools/dev/test-probe-lastrun.mjs:28` `restore`、`tools/dev/test-r11-checkin-console.mjs:28` `restore`
- (~5 行，hash de137d4f6818c340)：`tools/dev/probe-bridge-edges.mjs:86` `cleanup`、`tools/dev/test-auto-checkin.mjs:99` `cleanup`
- (~5 行，hash 269ffa4c24458c5b)：`tools/dev/test-auto-checkin.mjs:35` `send`、`tools/dev/test-no-redundant-checkin.mjs:40` `send`
- (~5 行，hash 925d365355ec009c)：`tools/dev/test-bridge-catalog.mjs:77` `cleanup`、`tools/dev/test-bridge-checkin.mjs:66` `cleanup`、`tools/dev/test-bridge-usage.mjs:55` `cleanup`
- (~4 行，hash 8ee387ee9586599d)：`bridge/workbuddy-bridge.mjs:1936` `wbPowershellPath`、`lib/desktop-safe-switch.mjs:62` `powershellExe`、`lib/find-dsh.mjs:197` `powershellPath`、`lib/find-workbuddy.mjs:554` `powershellPath`
- (~4 行，hash 4ed7b60e8d8b3f4b)：`dsh-plugin/lib/client.js:4193` `localDayStart`、`web/src/lib/api.ts:288` `localDayStart`
- (~4 行，hash 0f161a5a5de56f1d)：`dsh-plugin/scripts/verify-github-install.mjs:35` `check`、`dsh-plugin/scripts/verify-standalone.mjs:31` `check`
- (~4 行，hash eac6fff79cc8ef80)：`tools/dev/bench-overhead.mjs:41` `median`、`tools/dev/bench.mjs:256` `median`
- (~4 行，hash 27ba401fac258aa7)：`tools/dev/test-clients-panel.mjs:20` `eq`、`tools/dev/test-connect-panel.mjs:28` `eq`
- (~4 行，hash a2431a192aee12e0)：`tools/dev/test-console-ui.mjs:119` `on`、`tools/dev/ui-harness.mjs:215` `on`
- (~3 行，hash 0349d86fc332193d)：`tools/dev/contrast-scan.mjs:50` `parse`、`tools/dev/test-solid-contrast.mjs:47` `parse`、`tools/dev/test-status-not-color-only.mjs:55` `parse`
- (~2 行，hash 1ca94b70957ce8f5)：`tools/dev/contrast-scan.mjs:53` `lum`、`tools/dev/test-solid-contrast.mjs:50` `lum`、`tools/dev/test-status-not-color-only.mjs:58` `lum`
- (~2 行，hash 834e0c6ed47979b9)：`tools/dev/contrast-scan.mjs:55` `ratio`、`tools/dev/test-solid-contrast.mjs:52` `ratio`、`tools/dev/test-status-not-color-only.mjs:60` `ratio`
- (~1 行，hash d6615c7e6fa8e6ef)：`tools/dev/audit-clients-panel.mjs:35` `f`、`tools/dev/test-clients-panel.mjs:47` `f`
- (~1 行，hash b3cf478e636eb9b5)：`tools/dev/test-bridge-checkin.mjs:43` `send`、`tools/dev/test-r11-checkin-console.mjs:52` `send`
- (~1 行，hash 575b6b48a3500fd8)：`tools/dev/test-r11-checkin-ui.mjs:61` `setFix`、`tools/dev/test-r3-alerts.mjs:74` `setFix`

## 7. 内容完全相同的文件

（无）

## 8. allowlist 命中（来源：tools/dev/dead-code-allowlist.json）

- [file] `tools/dev/bench.mjs` — 四项基准复测脚本（fix_plan.md 验收用，人工运行 node tools/dev/bench.mjs）；不参与运行时分发
