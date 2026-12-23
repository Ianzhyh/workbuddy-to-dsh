// Complete TypeScript contracts matching dashboard/server.mjs and tools/dev/api-shape.json

export type Lang = 'zh' | 'en';
export type Theme = 'light' | 'dark';
export type AccentId = 'blue' | 'terracotta' | 'moss' | 'violet' | 'teal';
export type NavTab = 'all' | 'overview' | 'models' | 'playground' | 'clients' | 'import' | 'settings';

export interface BridgeAuth {
  source?: string;
  userId?: string;
  endpoint?: string;
  expiresAt?: string;
  expired?: boolean;
  changedAt?: string;
  enterpriseId?: string;
  tenantId?: string;
}

export interface AutoCheckinState {
  at?: number | string | null;
  result?: string;
  credit?: number;
}

export interface BridgeInfo {
  running: boolean;
  ok: boolean;
  host: string;
  port: number;
  endpoint: string;
  error: string | null;
  upstream: string;
  auth: BridgeAuth | null;
  credentialSource?: string;
  desktopUserId?: string;
  /** 桥生效账号是否与国际版桌面端当前登录一致（用于抑制 acct-mismatch 误报） */
  desktopMatch?: boolean;
  build?: string;
  expectedBuild?: string;
  staleBuild?: boolean;
  authFile?: string;
  selectedAuthFile?: string;
  pid: number | null;
  startedAt: string | null;
  uptimeMs: number | null;
  catalogSize: number | null;
  catalogAt: string | null;
  upstreamShape?: {
    droppedNonChat?: string[];
    officialPickerCount?: number;
    productModelCount?: number;
    [k: string]: unknown;
  } | null;
  autoCheckin?: AutoCheckinState | null;
  autoCheckinEnabled?: boolean;
  /** 账号池凭据后台续期状态（时间戳 / 计数 / 错误类型，不含凭据）。 */
  renewal?: {
    enabled?: boolean;
    lastTickAt?: number;
    lastAttemptAt?: number;
    lastSuccessAt?: number;
    nextAttemptAt?: number;
    failures?: number;
    lastErrorKind?: string;
    checked?: number;
    refreshed?: number;
    leadMs?: number;
    maxLeadMs?: number;
  } | null;
}

export interface QuotaPackage {
  name: string;
  remain: number;
  size: number;
  monthly?: boolean;
  expiresAt?: string;
}

export interface QuotaInfo {
  ok?: boolean;
  total: number;
  unlimited?: boolean;
  quotaAt?: number;
  packages?: QuotaPackage[];
  productCode?: string;
  account?: string;
  source?: string;
}

export interface CredentialActive {
  keyId?: string;
  envelopeKeyId?: string;
  keyIdMatches?: boolean;
  encrypted?: boolean;
  account?: string;
  userId?: string;
  alias?: string;
  /** 官方昵称（登录文件 account.nickname 解出的明文，如 `135****1275`）。 */
  nickname?: string;
  domain?: string;
  tokenLen?: number;
  expiresAt?: number;
  remainingMs?: number;
}

export interface CredentialsInfo {
  files: Array<{
    name: string;
    isActiveTarget?: boolean;
    account?: string;
    domain?: string;
    encrypted?: boolean;
    expiresAt?: number;
    modifiedAt?: number;
  }>;
  active: CredentialActive | null;
  error: string | null;
  authFile?: string;
}

export interface DshInfo {
  settingsExists: boolean;
  settingsHasRoute: boolean;
  patchHasRoute: boolean;
  routeLive: boolean;
  routeSource: string | null;
  routeMode?: string;
  nativeRoute?: boolean;
  hasBridgeKey: boolean;
  bundlesOk: boolean;
  bundles: unknown[];
  registeredModels: string[];
}

export interface PoolRuleEntry {
  tier: 'prefer' | 'auto' | 'backup' | 'exclude' | string;
  weight: number;
  reserve: number;
}

export interface PoolPriorityEntry {
  uid?: string;
  rank: number | null;
  reason?: string;
  label?: string;
  tier?: string;
  weight?: number;
  reserve?: number;
  belowReserve?: boolean;
  remain?: number;
  allocatable?: number;
  capacity?: number;
  sharePct?: number;
  capPct?: number;
  expiringRemain?: number;
  earliestExpiry?: number;
  daysLeft?: number | null;
}

export interface PoolExpiringItem {
  uid: string;
  label?: string;
  name?: string;
  remain: number;
  expiresAt?: string;
  ms?: number;
  daysLeft?: number;
}

export interface PoolSummary {
  mode?: 'off' | 'failover' | 'dispatch' | string;
  strategy?: 'smart' | 'manual' | string;
  autoSwitchAfter?: number;
  pooledCount?: number;
  totalAccountsInPool?: number;
  pooledTotal?: number | null;
  pooledRemain?: number | null;
  pooledAllocatable?: number | null;
  pooledReserved?: number | null;
  pooledCapacity?: number | null;
  pooledPct?: number;
  allocatablePct?: number;
  reservedPct?: number;
  unlimited?: boolean;
  expiringTotal?: number;
  expiringPct?: number;
  expiringAccountsCount?: number;
  expiringItems?: PoolExpiringItem[];
  nextDispatchUid?: string;
  nextDispatchLabel?: string;
  nextDispatchReason?: string;
  nextDispatchExpiring?: number;
  nextDispatchDaysLeft?: number | null;
  queuePreview?: PoolPriorityEntry[];
  priorityByUid?: Record<string, PoolPriorityEntry>;
  rules?: Record<string, PoolRuleEntry>;
  activeUids?: string[];
  excludedUids?: string[];
  activeRegion?: string;
  live?: boolean;
}

export interface OverviewResponse {
  bridge: BridgeInfo;
  console: {
    version: string;
    build?: string;
    pid?: number;
    node: string;
  };
  credentials: CredentialsInfo;
  quota: QuotaInfo | null;
  dsh: DshInfo;
  pool?: PoolSummary;
  error?: string;
}

export interface IdentityResponse {
  ok: boolean;
  pid?: number | null;
  build?: string;
  auth?: BridgeAuth | null;
  desktopUserId?: string;
  error?: string;
}

export interface ModelItem {
  id: string;
  name?: string;
  vendor?: string;
  owned_by?: string;
  context_window?: number;
  context_window_auto?: number;
  context_window_default?: number;
  context_window_max?: number;
  context_window_options?: number[];
  max_output_tokens?: number;
  max_output_tokens_effective?: number;
  credits?: number;
  free?: boolean;
  badge?: string;
  promotion_active?: boolean;
  promotion_text?: string;
  promotion_until?: string;
  promotion_factor?: number;
  supports_images?: boolean;
  supports_reasoning?: boolean;
  reasoning_efforts?: string[];
  default_reasoning_effort?: string;
  default_temperature?: number;
  only_reasoning?: boolean;
  official?: boolean;
  tags?: string[];
  description_zh?: string;
  description_en?: string;
  busy_level?: string | null;
  busy?: string | { level?: string; status?: string; label?: string } | null;
  busyLevel?: string;
}

export interface ModelsDefaultInfo {
  ok?: boolean;
  mode: 'curated' | 'all' | 'ids' | string;
  ids?: string[];
  source?: string;
  env?: string;
  saved?: { mode?: string; ids?: string[] } | null;
  file?: string;
  total?: number;
  count?: number;
  invalid?: string;
}

export interface ModelBudgetParams {
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: string;
}

export interface ModelPrefs {
  contextWindowByModel: Record<string, number>;
  paramsByModel: Record<string, ModelBudgetParams>;
}

export interface ModelsResponse {
  models: ModelItem[];
  modelsDefault?: ModelsDefaultInfo | null;
  /** 按模型上下文 / 输出预算（与 dsh 插件面板同一份文件；缺省 = 自动最高） */
  modelPrefs?: ModelPrefs;
  staleMs?: number | null;
  error?: string;
}

export interface ProbeRecord {
  ok: boolean;
  ms?: number;
  at?: number;
  credit?: number | null;
  error?: string | null;
  inputTokens?: number | null;
  promptTokens?: number | null;
}

export interface ProbeResultsResponse {
  updatedAt?: number | null;
  results?: Record<string, ProbeRecord>;
  lastRun?: { scope?: string; count?: number; at?: number } | null;
}

export interface TpsSample {
  model: string;
  tokensPerSecond?: number;
  timeToFirstTokenMs?: number;
  samples?: number;
  complete?: boolean;
  reason?: string;
}

export interface TpsResponse {
  ok: boolean;
  cached?: boolean;
  sample?: TpsSample;
  error?: string;
}

export interface AccountEntry {
  name: string;
  /** 展示用文件名（重名登录文件时带「（目录）」，不含整条路径）。 */
  displayName?: string;
  /** 登录文件的原始文件名（不含目录）。 */
  fileName?: string;
  path?: string;
  active?: boolean;
  usable?: boolean;
  account?: string;
  domain?: string;
  encrypted?: boolean;
  expiresAt?: number;
  remainingMs?: number;
  modifiedAt?: number;
  userId?: string;
  /** 官方昵称（登录文件 account.nickname 解出的明文，如 `135****1275`）。 */
  nickname?: string;
  aliasKey?: string;
  alias?: string;
  hidden?: boolean;
  sameAccount?: number;
  balance?: number | null;
  balanceError?: string;
  quota?: { packages?: QuotaPackage[] };
  quotaPackages?: QuotaPackage[];
  /** 上游实测已拒绝这个登录（401 / 会话被撤销）。本地 remainingMs 仍可能为正。 */
  authInvalid?: boolean;
  upstreamError?: string;
  /** 桥的逐账号健康结论（对齐 dsh-connect-workbuddy）：outcome/excludedBy/冷却时刻/脱敏原因。 */
  health?: { outcome: string; excludedBy?: string | null; label?: string; retryAtMs?: number; modelId?: string; message?: string; source?: string; credSource?: string };
  available?: boolean;
  error?: string;
  /** 统一账号模型字段：桌面/插件合并与优先来源 */
  source?: 'desktop' | 'plugin' | string;
  hasDesktop?: boolean;
  hasPlugin?: boolean;
  pluginUid?: string;
  pluginRegion?: 'cn' | 'global' | string;
  pluginActive?: boolean;
  pluginExpired?: boolean;
  preferredSource?: 'desktop' | 'plugin' | string;
  effectiveSource?: 'desktop' | 'plugin' | string;
  desktopSelected?: boolean;
  desktopRevoked?: boolean;
  inPool?: boolean;
  poolExcluded?: boolean;
  poolTier?: 'prefer' | 'auto' | 'backup' | 'exclude' | string;
  poolWeight?: number;
  poolReserve?: number;
  poolInflight?: number;
  poolDispatches?: number;
  poolPriorityRank?: number | null;
  poolPriorityReason?: string;
  poolCapacity?: number | null;
  poolRemain?: number | null;
  poolAllocatable?: number | null;
  belowReserve?: boolean;
  expiringRemain?: number;
  expiringDays?: number | null;
}

export interface DesktopSafeSwitchEditionStatus {
  edition: 'cn' | 'global';
  label: string;
  labelEn: string;
  installed: boolean;
  hasActiveLogin: boolean;
  activePath: string;
  launcherExe: string;
  running: boolean;
  runningCount: number;
  account?: {
    uid?: string;
    uin?: string;
    domain?: string;
  };
}

export interface DesktopSafeSwitchStatusResponse {
  ok: boolean;
  editions?: {
    cn?: DesktopSafeSwitchEditionStatus;
    global?: DesktopSafeSwitchEditionStatus;
  };
  platform?: string;
  error?: string;
}

export interface DesktopSafeSwitchResult {
  ok: boolean;
  edition?: 'cn' | 'global';
  label?: string;
  activePath?: string;
  snapshotName?: string;
  snapshotPath?: string;
  closedCount?: number;
  relaunched?: boolean;
  launchExe?: string;
  launchError?: string;
  note?: string;
  code?: string;
  runningCount?: number;
  error?: string;
}

export interface QuotaByUidEntry {
  total: number | null;
  unlimited?: boolean;
  packages: QuotaPackage[];
  error?: string;
}

export interface AccountsResponse {
  dir?: string;
  active?: string;
  desktopAuth?: string;
  desktopUid?: string;
  accounts: AccountEntry[];
  quotaByUid?: Record<string, QuotaByUidEntry>;
  archivedAccounts?: ArchivedAccountRow[];
  archive?: { ok: boolean; dir?: string; lastSweepAt?: string; count?: number; error?: string };
  pool?: PoolSummary;
  error?: string;
  keyError?: string | null;
}

export interface PluginCredential {
  uid: string;
  nickname?: string;
  region?: 'cn' | 'global' | string;
  enterpriseId?: string;
  active?: boolean;
  expiresAt?: number | string;
  remainingMs?: number;
  expired?: boolean;
}

export interface PluginLoginResponse {
  ok: boolean;
  configured?: 'auto' | 'desktop' | 'plugin' | string;
  configuredSource?: string;
  envPinned?: boolean;
  effective?: { source?: string; uid?: string } | null;
  desktop?: { available?: boolean } | null;
  plugin?: { error?: string | null } | null;
  credentials: PluginCredential[];
  sameAccount?: boolean;
  failover?: string;
  storeMode?: 'dpapi' | 'keychain' | 'secret-service' | 'file' | 'memory' | string;
  fallbackReason?: string | null;
  loginRegion?: 'cn' | 'global' | string;
  error?: string;
}

export interface ArchivedAccountRow {
  key: string;
  uid?: string;
  uin?: string;
  domain?: string;
  nickname?: string;
  account?: string;
  userId?: string;
  aliasKey?: string;
  alias?: string;
  lastSeenAt?: string;
  latest?: string;
  count?: number;
  restoredAt?: string;
  rebuiltAt?: string;
  expiresAt?: number;
  expired?: boolean;
  verified?: boolean;
  archivedOnly?: boolean;
}

export interface AccountArchiveEntry {
  key: string;
  uid?: string;
  uin?: string;
  domain?: string;
  nickname?: string;
  lastSeenAt?: string;
  latest?: string;
  count?: number;
  restoredAt?: string;
  rebuiltAt?: string;
  expiresAt?: number;
  expired?: boolean;
  verified?: boolean;
}

export interface AccountArchiveResponse {
  ok: boolean;
  dir?: string;
  lastSweepAt?: string;
  scanned?: number;
  stored?: number;
  degraded?: number;
  ms?: number;
  accounts?: AccountArchiveEntry[];
  error?: string;
}

export interface AutoSwitchResponse {
  ok: boolean;
  after: number;
  mode?: 'off' | 'failover' | 'dispatch' | string;
  strategy?: 'smart' | 'manual' | string;
  rules?: Record<string, PoolRuleEntry>;
  excludedUids?: string[];
  poolCount?: number;
  envKey?: string;
  saved?: boolean;
  error?: string;
}

export interface LimitItem {
  kind: 'quota' | 'credits' | 'account_restricted' | 'rate_limit' | string;
  model: string;
  count?: number;
  lastAt?: string;
  resetAt?: string;
  resetAtSource?: string;
  uid?: string;
  accountLabel?: string;
  isCurrent?: boolean;
}

export interface LimitsResponse {
  ok: boolean;
  at?: string;
  account?: string;
  accountLabel?: string;
  expiredCount?: number;
  accountCount?: number;
  limiting: LimitItem[];
  error?: string;
}

export interface UsageModelRow {
  model: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  ms: number;
  credit: number;
  creditCalls: number;
  upstreamCreditCalls?: number;
  deltaCreditCalls?: number;
  cacheKnownPromptTokens?: number;
  cacheHitRate?: number | null;
}

export interface UsageBucket {
  day?: string;
  /** 小时桶键（`YYYY-MM-DD HH`，本地时区）——桥 `/v1/usage?hours=1` 的字段名 */
  key?: string;
  hour?: string;
  label?: string;
  calls: number;
  promptTokens: number;
  completionTokens: number;
  credit: number;
  creditCalls: number;
  searches?: number;
  searchFailed?: number;
  videos?: number;
  videoFailed?: number;
  byModel?: UsageModelRow[];
}

export interface UsageData {
  ok?: boolean;
  windowDays?: number;
  total: {
    calls: number;
    promptTokens: number;
    completionTokens: number;
    ms: number;
    credit: number;
    creditCalls: number;
    upstreamCredit?: number;
    upstreamCreditCalls?: number;
    deltaCredit?: number;
    deltaCreditCalls?: number;
    failed: number;
    localAuthFailed?: number;
    probeCalls?: number;
    probeCredit?: number;
    cacheHitRate?: number | null;
    cacheKnownCalls?: number;
    cacheKnownPromptTokens?: number;
    cachedTokens?: number;
    cacheMissTokens?: number;
    balanceReconcile?: {
      accounts: number;
      snapshots: number;
      startTotal: number;
      endTotal: number;
      netSpent: number;
    };
    searches?: number;
    searchFailed?: number;
    videos?: number;
    videoFailed?: number;
    videoCredit?: number;
    videoCreditKnown?: number;
    images?: number;
    imageFailed?: number;
    imageCredit?: number;
    imageCreditKnown?: number;
  };
  models: UsageModelRow[];
  days: UsageBucket[];
  hours?: UsageBucket[];
  failures?: unknown[];
  failureByModel?: unknown[];
}

export interface UsageResponse {
  usage: UsageData | null;
  error?: string;
}

export interface CheckinResponse {
  ok?: boolean;
  already?: boolean;
  credit?: number;
  message?: string;
  error?: string;
  /** 普通 GET 命中服务端缓存；POST / ?refresh=1 为 false；无缓存时为 cacheMiss */
  cached?: boolean;
  cacheAt?: number;
  cacheMiss?: boolean;
  status?: {
    active?: boolean;
    todayCheckedIn?: boolean;
    streakDays?: number;
    dailyCredit?: number;
    todayCredit?: number;
    isStreakDay?: boolean;
    nextStreakDay?: number;
    streakBonusDays?: number;
    streakBonusCredit?: number;
  } | null;
  checkin?: {
    auto?: boolean;
    lastAt?: number | null;
    lastResult?: string | null;
    lastError?: string | null;
    lastSource?: string | null;
  };
}

export interface CheckinAccountRow {
  userId?: string;
  nickname?: string;
  uin?: string;
  region?: string;
  domain?: string;
  authFile?: string;
  current?: boolean;
  expired?: boolean;
  expiresAt?: number;
  noActivity?: boolean;
  error?: string;
  status?: {
    active?: boolean;
    todayCheckedIn?: boolean;
    streakDays?: number;
    todayCredit?: number;
  };
}

export interface CheckinAccountsResponse {
  ok: boolean;
  claim?: boolean;
  totals?: {
    accounts: number;
    claimed: number;
    already: number;
    failed: number;
    skipped: number;
    credit: number;
  };
  accounts: CheckinAccountRow[];
  error?: string;
}

export interface RequestEntry {
  t: number;
  model: string;
  stream?: boolean;
  ok: boolean;
  ms: number;
  ttfbMs?: number;
  bridgeOverheadMs?: number;
  promptTokens?: number;
  completionTokens?: number;
  cachedTokens?: number;
  uncachedTokens?: number;
  credit?: number | null;
  status?: number;
  code?: string | number | null;
  error?: string | null;
  failureClass?: string | null;
  probe?: boolean;
  localAuth?: boolean;
  creditSource?: string;
  uid?: string;
}

export interface ActiveRequestEntry {
  id?: string;
  model: string;
  stream?: boolean;
  startedAt?: number;
  runningMs?: number;
}

export interface RequestsResponse {
  requests: RequestEntry[];
  active?: ActiveRequestEntry[];
  activeAlertMs?: number;
  error?: string;
}

export interface DiagnoseItem {
  id: string;
  label: string;
  status: 'ok' | 'warn' | 'fail';
  detail: string;
  hint?: string;
}

export interface DiagnoseResponse {
  items: DiagnoseItem[];
  summary?: { fail: number; warn: number; ok: number };
  error?: string;
}

export interface ClientsResponse {
  running: boolean;
  host: string;
  port: number;
  baseUrlOpenAI: string;
  baseUrlAnthropic: string;
  token: string;
  anthropicModel: string;
  anthropicFastModel: string;
  responsesModel: string;
  responsesFastModel: string;
  models: string[];
  modelDetails: Array<{
    id: string;
    name: string;
    context: number;
    contextMax?: number;
    maxOutput: number;
    supportsReasoning?: boolean;
    supportsImages?: boolean;
  }>;
  error?: string;
}

export interface ConnectChange {
  path: string;
  kind?: string;
  from: unknown;
  to: unknown;
}

export interface ConnectProfileInfo {
  id: string;
  label: string;
  path: string;
  exists: boolean;
  applied: boolean;
  changed: boolean;
  canSwitchBack: boolean;
  error: string | null;
  catalogSkipped: string | null;
  launch: string;
  appSupported: boolean;
}

export interface ConnectClientPlan {
  id: string;
  label: string;
  e2e?: boolean;
  installed?: boolean;
  exists?: boolean;
  path: string;
  pathSource?: { source?: string; envName?: string } | null;
  changed?: boolean;
  applied?: boolean;
  appliedAt?: string | null;
  reformats?: boolean;
  /** 原文件是带注释的 JSONC：写入后注释不会保留 */
  commentsDropped?: boolean;
  mode?: 'bridge' | 'native' | string;
  recordedMode?: string | null;
  canSwitchBack?: boolean;
  effectiveModel?: string | null;
  effectiveModels?: string[];
  models?: string[];
  changes?: ConnectChange[];
  preview?: string;
  error?: string | null;
  catalog?: {
    path?: string;
    name?: string;
    added?: string[];
    kept?: number;
    from?: string;
  } | null;
  catalogSkipped?: string | null;
  profile?: ConnectProfileInfo | null;
}

export interface ConnectResponse {
  clients: ConnectClientPlan[];
  token: string;
  baseUrlOpenAI: string;
  baseUrlAnthropic: string;
  model: string;
  modelOptions: Array<{ id: string; name?: string }>;
  catalogStale?: boolean;
  catalogAt?: string | null;
  running: boolean;
  bridge?: { up?: boolean; authRejected?: boolean };
  backupDir?: string;
  error?: string;
}

export interface ConnectVerifyResult {
  ok: boolean;
  /** 后端 verifyWritten / verifyAgainstBridge 失败时返回 `{ok:false, reason}` */
  written?: { ok: boolean; reason?: string; issues?: string[]; detail?: string };
  auth?: { ok: boolean; reason?: string; status?: number; error?: string; detail?: string } | null;
  error?: string;
}

export interface LogResponse {
  lines: string[];
  total?: number;
  file?: string;
  error?: string;
}
