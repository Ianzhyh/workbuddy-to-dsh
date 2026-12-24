/**
 * dsh-go 原生插件适配器（protocol v1）。
 *
 * 与桌面 DSH Web 的 `client.js` 互不冲突：
 *   - 宿主插件顶层 `inject` **不**包含 `dshGo`；
 *   - 这里只通过 `ctx.inject(['dshGo'], ...)` 注册原生插槽；
 *   - 在没有 dsh-go 桥接的桌面宿主上回调不会执行，零额外开销；
 *   - 在 dsh-go（Android / SSH）上直接用声明式 JSON 渲染原生状态条与 4 个面板，
 *     免去 WebView 网页岛（~200 MB 级）开销。
 *
 * 安全与隐私约束：
 *   - 视图与数据推送**绝不包含**令牌、密钥、Cookie 或完整凭据；
 *   - 设备码授权在移动端传 `open: false`（不调用 PRoot 内的 `xdg-open`），
 *     改为在面板里露出同步 `link` 按钮，交由 App 原生系统浏览器打开并确认域名；
 *   - 慢操作一律走 `pending` 延后效果（只返回 `patch` / `copy` / `toast` / `insert`）；
 *   - 所有定时轮询使用 `unref()`，并在取消订阅时立即停止且不再 `emit`。
 */

import { humanDuration } from './models.mjs';

const STRIP_POLL_MS = 15_000;
const PANEL_POLL_MS = 20_000;
const STRIP_MAX_CHARS = 24;
const MAX_MODEL_ROWS = 36;
const MAX_PACKAGE_ROWS = 8;
const MAX_POOL_ROWS = 8;
const MAX_LIMIT_ROWS = 8;

const POOL_MODES = ['off', 'failover', 'dispatch'];
const REGIONS = ['cn', 'global'];

const WORDS = {
  zh: {
    creditsTitle: '余额与协同池',
    accountsTitle: '账号与登录',
    modelsTitle: '模型',
    statusTitle: '桥状态与诊断',
    balanceLabel: '积分余额',
    poolTotalLabel: '协同池可用',
    bridgeLabel: '本地桥',
    bridgeRunning: '运行中',
    bridgeStopped: '未运行',
    bridgeDegraded: '凭据异常',
    bridgeUnauth: '未登录',
    unlimited: '不限量',
    signInNeeded: 'WorkBuddy · 点按登录',
    stoppedStrip: 'WB 桥未运行',
    degradedStrip: 'WB 凭据异常',
    noData: '暂无数据',
    poolSection: '多号协同模式',
    poolOff: '关闭',
    poolFailover: '仅异常换号',
    poolDispatch: '多号协同',
    poolHint: '同区自有账号可协同共用额度；跨区严格隔离。',
    poolBarTitle: '协同池分配',
    packagesTitle: '积分包明细',
    expires: '到期',
    noPackages: '暂无活跃积分包',
    weekUsageTitle: '近 7 天用量',
    callsLabel: '调用次数',
    failedLabel: '失败次数',
    creditsSpentLabel: '消耗积分',
    tokensLabel: 'Tokens',
    refresh: '刷新',
    openAccounts: '账号与登录',
    copySummary: '复制摘要',
    copied: '已复制',
    currentAccount: '当前账号',
    credSource: '凭据来源',
    credStore: '存储方式',
    sourceAuto: '自动',
    sourceDesktop: '桌面端',
    sourcePlugin: '插件登录',
    sourceApiKey: 'API Key',
    loginTitle: '浏览器授权登录（无需桌面端）',
    regionLabel: '授权区域',
    regionCn: '国内版',
    regionGlobal: '国际版',
    startLogin: '生成授权链接',
    startingLogin: '正在生成授权链接',
    openAuth: '打开授权页',
    copyAuth: '复制授权链接',
    verifyLogin: '我已授权，检查结果',
    verifyingLogin: '正在检查授权状态',
    cancelLogin: '取消登录',
    loginPendingHint: '授权链接已就绪，请点「打开授权页」在系统浏览器完成登录，再回来点「我已授权」。',
    loginReady: '登录成功，已切换为新账号',
    loginStillPending: '尚未完成授权，请稍后再试',
    loginCancelled: '已取消本次登录',
    checkinTitle: '每日签到',
    checkinDone: '今日已签',
    checkinTodo: '今日未签',
    checkinStreak: '连续天数',
    checkinClaim: '今日签到',
    checkinClaiming: '正在领取签到',
    checkinAll: '全部账号签到',
    checkinAllWorking: '正在批量签到',
    pluginAccountsTitle: '已授权插件账号',
    activeBadge: '使用中',
    limitsTitle: '跨账号上限提示',
    noLimits: '当前没有触顶或风控记录',
    defaultModelLabel: '当前默认模型',
    catalogCountLabel: '可用模型',
    refreshModels: '刷新目录',
    refreshingModels: '正在刷新模型目录',
    modelsHint: '点按任意模型可设为 DSH 默认模型（显示倍率为积分倍率）。',
    modelFree: '免费',
    defaultSet: (m) => `已设为默认：${m}`,
    defaultUnavailable: '当前 DSH 版本不支持写默认模型',
    routeLabel: '模型路由',
    routeOk: '已注册',
    routeMissing: '未注册',
    searchLabel: '网页搜索',
    searchBridge: '已接 WorkBuddy',
    searchOfficial: 'DeepSeek 官方',
    searchExternal: '自定义端点',
    uptimeLabel: '运行时长',
    pidLabel: '进程 PID',
    versionLabel: '插件版本',
    bridgeUrlLabel: '桥地址',
    startBridge: '启动桥',
    startingBridge: '正在启动桥',
    restartBridge: '重启桥',
    restartingBridge: '正在重启桥',
    copyDiag: '复制诊断',
    mobileNote: '提示：系统托盘仅 Windows 提供；本机/移动宿主默认按需运行控制台，所有核心能力均可在原生面板操作。',
    poolSaved: '协同模式已更新',
    poolFailed: '更新协同模式失败',
    switchDone: '已切换插件账号',
    switchFailed: '切换账号失败',
    checkinOk: '签到请求已提交',
    checkinFailed: '签到失败',
    bridgeStarted: '桥已就绪',
    bridgeFailed: '桥操作失败',
    tierPrefer: '优先主力',
    tierAuto: '自动协同',
    tierBackup: '低优备用',
    tierExclude: '暂停参与',
    limitQuota: '额度上限',
    limitCredits: '积分不足',
    limitRestricted: '账号风控',
    limitRate: '瞬时限流',
    noAuthUrl: '没有可用的授权链接',
  },
  en: {
    creditsTitle: 'Credits & Pool',
    accountsTitle: 'Accounts',
    modelsTitle: 'Models',
    statusTitle: 'Bridge Status',
    balanceLabel: 'Credits',
    poolTotalLabel: 'Pool Available',
    bridgeLabel: 'Local Bridge',
    bridgeRunning: 'Running',
    bridgeStopped: 'Stopped',
    bridgeDegraded: 'Auth Error',
    bridgeUnauth: 'Signed Out',
    unlimited: 'Unlimited',
    signInNeeded: 'WorkBuddy · Sign in',
    stoppedStrip: 'WB bridge stopped',
    degradedStrip: 'WB auth error',
    noData: 'No data',
    poolSection: 'Multi-Account Pool Mode',
    poolOff: 'Off',
    poolFailover: 'Failover',
    poolDispatch: 'Pool Dispatch',
    poolHint: 'Same-region accounts share quota; CN and Global stay isolated.',
    poolBarTitle: 'Pool Allocation',
    packagesTitle: 'Credit Packages',
    expires: 'Exp',
    noPackages: 'No active credit packages',
    weekUsageTitle: 'Last 7 Days',
    callsLabel: 'Calls',
    failedLabel: 'Failed',
    creditsSpentLabel: 'Credits Used',
    tokensLabel: 'Tokens',
    refresh: 'Refresh',
    openAccounts: 'Accounts',
    copySummary: 'Copy Summary',
    copied: 'Copied',
    currentAccount: 'Active Account',
    credSource: 'Credential Source',
    credStore: 'Storage Mode',
    sourceAuto: 'Auto',
    sourceDesktop: 'Desktop',
    sourcePlugin: 'Plugin Login',
    sourceApiKey: 'API Key',
    loginTitle: 'Browser OAuth (No Desktop Needed)',
    regionLabel: 'Region',
    regionCn: 'CN',
    regionGlobal: 'Global',
    startLogin: 'Create Auth Link',
    startingLogin: 'Creating auth link',
    openAuth: 'Open Auth Page',
    copyAuth: 'Copy Auth Link',
    verifyLogin: 'Check Login Result',
    verifyingLogin: 'Checking authorization',
    cancelLogin: 'Cancel Login',
    loginPendingHint: 'Open the auth link in your system browser, finish signing in, then tap Check Login Result.',
    loginReady: 'Signed in and switched account',
    loginStillPending: 'Authorization not finished yet',
    loginCancelled: 'Sign-in cancelled',
    checkinTitle: 'Daily Check-in',
    checkinDone: 'Checked in',
    checkinTodo: 'Not checked in',
    checkinStreak: 'Streak',
    checkinClaim: 'Check In Today',
    checkinClaiming: 'Claiming check-in',
    checkinAll: 'Check In All',
    checkinAllWorking: 'Claiming all accounts',
    pluginAccountsTitle: 'Plugin Accounts',
    activeBadge: 'Active',
    limitsTitle: 'Account Limits',
    noLimits: 'No active quota or rate limits',
    defaultModelLabel: 'Default Model',
    catalogCountLabel: 'Models',
    refreshModels: 'Refresh Catalog',
    refreshingModels: 'Refreshing catalog',
    modelsHint: 'Tap a model to set it as your DSH default (cost shown as credit multiplier).',
    modelFree: 'Free',
    defaultSet: (m) => `Default: ${m}`,
    defaultUnavailable: 'This DSH version cannot update default model',
    routeLabel: 'Model Route',
    routeOk: 'Registered',
    routeMissing: 'Missing',
    searchLabel: 'Web Search',
    searchBridge: 'WorkBuddy Bridge',
    searchOfficial: 'DeepSeek Official',
    searchExternal: 'Custom Endpoint',
    uptimeLabel: 'Uptime',
    pidLabel: 'PID',
    versionLabel: 'Version',
    bridgeUrlLabel: 'Bridge URL',
    startBridge: 'Start Bridge',
    startingBridge: 'Starting bridge',
    restartBridge: 'Restart Bridge',
    restartingBridge: 'Restarting bridge',
    copyDiag: 'Copy Diagnostics',
    mobileNote: 'Note: System tray is Windows-only. The web console runs on demand; core controls live right here.',
    poolSaved: 'Pool mode updated',
    poolFailed: 'Failed to update pool mode',
    switchDone: 'Switched plugin account',
    switchFailed: 'Failed to switch account',
    checkinOk: 'Check-in submitted',
    checkinFailed: 'Check-in failed',
    bridgeStarted: 'Bridge is ready',
    bridgeFailed: 'Bridge action failed',
    tierPrefer: 'Prefer',
    tierAuto: 'Auto',
    tierBackup: 'Backup',
    tierExclude: 'Paused',
    limitQuota: 'Quota Limit',
    limitCredits: 'Low Credits',
    limitRestricted: 'Restricted',
    limitRate: 'Rate Limit',
    noAuthUrl: 'No pending auth link',
  },
};

function isEn(locale) {
  return typeof locale === 'string' && locale.toLowerCase().startsWith('en');
}

function words(locale) {
  return isEn(locale) ? WORDS.en : WORDS.zh;
}

function clip(text, max) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

function maskUid(uid) {
  const s = String(uid ?? '').trim();
  if (!s) return '—';
  return s.length <= 12 ? s : `${s.slice(0, 8)}…`;
}

function fmtNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  if (Math.abs(v) >= 1000) return Math.round(v).toLocaleString('en-US');
  return Number.isInteger(v) ? String(v) : v.toFixed(1).replace(/\.0$/, '');
}

function fmtCompactTokens(n) {
  const v = Number(n) || 0;
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1000) return `${(v / 1000).toFixed(1)}K`;
  return String(Math.round(v));
}

function fmtExpiry(raw) {
  if (!raw) return '';
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw));
  if (!Number.isFinite(ms) || ms <= 0) return String(raw).slice(0, 10);
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function safeHttpsUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 2048) return '';
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.toString() : '';
  } catch {
    return '';
  }
}

function sourceText(source, w) {
  if (source === 'desktop') return w.sourceDesktop;
  if (source === 'plugin') return w.sourcePlugin;
  if (source === 'api-key') return w.sourceApiKey;
  if (source === 'auto') return w.sourceAuto;
  return source || '—';
}

function bridgeText(state, w) {
  if (state === 'running') return w.bridgeRunning;
  if (state === 'unauthenticated') return w.bridgeUnauth;
  if (state === 'degraded') return w.bridgeDegraded;
  return w.bridgeStopped;
}

function quotaSummary(quota, w) {
  if (!quota || quota.ok === false) return { text: '—', tone: 'muted', numeric: null };
  if (quota.unlimited === true || (typeof quota.total === 'number' && quota.total < 0)) {
    return { text: w.unlimited, tone: 'good', numeric: null };
  }
  if (typeof quota.total === 'number' && Number.isFinite(quota.total)) {
    const tone = quota.total <= 50 ? 'bad' : (quota.total <= 200 ? 'warn' : 'good');
    return { text: fmtNum(quota.total), tone, numeric: quota.total };
  }
  return { text: '—', tone: 'muted', numeric: null };
}

function limitKindText(kind, w) {
  if (kind === 'credits') return w.limitCredits;
  if (kind === 'account_restricted') return w.limitRestricted;
  if (kind === 'rate_limit') return w.limitRate;
  return w.limitQuota;
}

function tierText(tier, w) {
  if (tier === 'prefer') return w.tierPrefer;
  if (tier === 'backup') return w.tierBackup;
  if (tier === 'exclude') return w.tierExclude;
  return w.tierAuto;
}

/** 构造状态条文本与色调（严格 ≤ 24 字）。 */
export function buildStripData({ snap, pool, locale }) {
  const w = words(locale);
  const bState = snap?.bridge?.state || 'stopped';
  if (bState === 'unauthenticated') {
    return { text: clip(w.signInNeeded, STRIP_MAX_CHARS), icon: 'account', tone: 'warn' };
  }
  if (bState === 'degraded') {
    return { text: clip(w.degradedStrip, STRIP_MAX_CHARS), icon: 'warning', tone: 'bad' };
  }
  if (bState !== 'running') {
    return { text: clip(w.stoppedStrip, STRIP_MAX_CHARS), icon: 'server', tone: 'muted' };
  }
  const q = quotaSummary(snap?.quota, w);
  const poolCount = Number(pool?.pool?.pooledCount || pool?.pool?.queuePreview?.length || 0);
  const poolOn = pool?.mode === 'dispatch';
  const text = isEn(locale)
    ? (poolOn ? (poolCount >= 2 ? `WB ${q.text} · Pool ${poolCount}` : `WB ${q.text} · Pool`) : `WB ${q.text} cr`)
    : (poolOn ? (poolCount >= 2 ? `WB ${q.text} · 协同${poolCount}号` : `WB ${q.text} · 协同`) : `WB 积分 ${q.text}`);
  return { text: clip(text, STRIP_MAX_CHARS), icon: 'coin', tone: q.tone };
}

/** 构造脱敏状态摘要（剪贴板用，绝不含令牌）。 */
export function buildStatusSummary(snap, pool, locale) {
  const w = words(locale);
  const q = quotaSummary(snap?.quota, w);
  const lines = [
    `WorkBuddy (${snap?.runtime?.version || '—'})`,
    `${w.bridgeLabel}: ${bridgeText(snap?.bridge?.state, w)}`,
    `${w.currentAccount}: ${maskUid(snap?.bridgeAccount)}`,
    `${w.credSource}: ${sourceText(snap?.bridge?.health?.credential?.source, w)}`,
    `${w.balanceLabel}: ${q.text}`,
    `${w.catalogCountLabel}: ${Array.isArray(snap?.directory) ? snap.directory.length : 0}`,
    `${w.routeLabel}: ${snap?.route?.registered ? `${w.routeOk} (${snap.route.provider})` : w.routeMissing}`,
    `${w.poolSection}: ${pool?.mode || 'off'}`,
  ];
  return lines.join('\n');
}

// ── 视图定义（声明式，配合 data 推送） ──────────────────────────────────────

export function creditsPanelView(_scope, caps) {
  const w = words(caps?.locale);
  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.balanceLabel, value: { $: 'data.balance' }, caption: { $: 'data.bridgeState' } },
          { type: 'metric', label: w.poolTotalLabel, value: { $: 'data.poolTotal' }, caption: { $: 'data.poolCaption' } },
        ],
      },
      { type: 'text', text: w.poolSection, tone: 'muted' },
      {
        type: 'options',
        id: 'pool-mode',
        selected: { $: 'data.poolMode' },
        options: [
          { value: 'off', label: w.poolOff },
          { value: 'failover', label: w.poolFailover },
          { value: 'dispatch', label: w.poolDispatch },
        ],
      },
      { type: 'text', text: w.poolHint, tone: 'muted' },
      { type: 'text', text: w.poolBarTitle, tone: 'muted' },
      { type: 'list', items: { $: 'data.poolAccounts' } },
      { type: 'text', text: w.packagesTitle, tone: 'muted' },
      { type: 'list', items: { $: 'data.packages' } },
      { type: 'text', text: w.weekUsageTitle, tone: 'muted' },
      {
        type: 'keyValue',
        items: [
          [w.callsLabel, { $: 'data.usage.calls' }],
          [w.failedLabel, { $: 'data.usage.failed' }],
          [w.creditsSpentLabel, { $: 'data.usage.credit' }],
          [w.tokensLabel, { $: 'data.usage.tokens' }],
        ],
      },
      {
        type: 'chart',
        kind: 'bar',
        categories: { $: 'data.week.labels' },
        series: [{ name: 'credits', values: { $: 'data.week.values' } }],
        caption: w.weekUsageTitle,
      },
      {
        type: 'actions',
        items: [
          { label: w.refresh, icon: 'refresh', action: 'refresh' },
          { label: w.openAccounts, icon: 'account', action: 'open-accounts' },
          { label: w.copySummary, icon: 'copy', action: 'copy-summary' },
        ],
      },
    ],
  };
}

export function accountsPanelView(_scope, caps) {
  const w = words(caps?.locale);
  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    children: [
      {
        type: 'keyValue',
        items: [
          [w.currentAccount, { $: 'data.account' }],
          [w.credSource, { $: 'data.source' }],
          [w.credStore, { $: 'data.store' }],
          [w.bridgeLabel, { $: 'data.bridgeState' }],
        ],
      },
      { type: 'text', text: w.loginTitle, tone: 'muted' },
      {
        type: 'options',
        id: 'login-region',
        selected: { $: 'data.region' },
        options: [
          { value: 'cn', label: w.regionCn },
          { value: 'global', label: w.regionGlobal },
        ],
      },
      { type: 'callout', tone: 'info', text: { $: 'data.loginHint' } },
      {
        type: 'actions',
        items: [
          { label: w.startLogin, icon: 'link', action: 'start-login' },
          { label: w.openAuth, icon: 'external', action: 'open-auth' },
          { label: w.verifyLogin, icon: 'check', action: 'poll-login' },
          { label: w.cancelLogin, icon: 'stop', action: 'cancel-login' },
        ],
      },
      { type: 'text', text: w.checkinTitle, tone: 'muted' },
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.checkinTitle, value: { $: 'data.checkinState' } },
          { type: 'metric', label: w.checkinStreak, value: { $: 'data.checkinStreak' } },
        ],
      },
      {
        type: 'actions',
        items: [
          { label: w.checkinClaim, icon: 'calendar', action: 'checkin-claim' },
          { label: w.checkinAll, icon: 'done', action: 'checkin-all' },
        ],
      },
      { type: 'text', text: w.pluginAccountsTitle, tone: 'muted' },
      { type: 'list', items: { $: 'data.pluginAccounts' } },
      { type: 'text', text: w.limitsTitle, tone: 'muted' },
      { type: 'list', items: { $: 'data.limits' } },
    ],
  };
}

export function modelsPanelView(_scope, caps) {
  const w = words(caps?.locale);
  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.catalogCountLabel, value: { $: 'data.count' } },
          { type: 'metric', label: w.defaultModelLabel, value: { $: 'data.defaultModel' } },
        ],
      },
      { type: 'text', text: w.modelsHint, tone: 'muted' },
      { type: 'list', items: { $: 'data.models' } },
      {
        type: 'actions',
        items: [
          { label: w.refreshModels, icon: 'refresh', action: 'refresh-models' },
        ],
      },
    ],
  };
}

export function statusPanelView(_scope, caps) {
  const w = words(caps?.locale);
  return {
    v: 2,
    accent: 'app',
    type: 'stack',
    children: [
      {
        type: 'row',
        children: [
          { type: 'metric', label: w.bridgeLabel, value: { $: 'data.bridgeState' } },
          { type: 'metric', label: w.routeLabel, value: { $: 'data.routeState' } },
        ],
      },
      {
        type: 'keyValue',
        items: [
          [w.versionLabel, { $: 'data.version' }],
          [w.pidLabel, { $: 'data.pid' }],
          [w.uptimeLabel, { $: 'data.uptime' }],
          [w.bridgeUrlLabel, { $: 'data.bridgeUrl' }],
          [w.catalogCountLabel, { $: 'data.catalogCount' }],
          [w.searchLabel, { $: 'data.webSearch' }],
          [w.credSource, { $: 'data.credSource' }],
          [w.credStore, { $: 'data.credStore' }],
        ],
      },
      { type: 'callout', tone: 'info', text: w.mobileNote },
      {
        type: 'actions',
        items: [
          { label: w.startBridge, icon: 'play', action: 'start-bridge' },
          { label: w.restartBridge, icon: 'restart', action: 'restart-bridge' },
          { label: w.refresh, icon: 'refresh', action: 'refresh' },
          { label: w.copyDiag, icon: 'copy', action: 'copy-diag' },
        ],
      },
    ],
  };
}

// ── 数据聚合（全脱敏，严守 32 KiB 预算） ────────────────────────────────────

function buildCreditsData({ snap, pool, usage, locale }) {
  const w = words(locale);
  const q = quotaSummary(snap?.quota, w);
  const poolObj = pool?.pool || {};
  const poolEntries = Array.isArray(poolObj.queuePreview)
    ? poolObj.queuePreview
    : [];
  const pooledCount = Number(poolObj.pooledCount || poolEntries.length || 0);
  const poolTotal = poolObj.unlimited === true
    ? w.unlimited
    : (typeof poolObj.pooledAllocatable === 'number' && pooledCount > 0
      ? fmtNum(poolObj.pooledAllocatable)
      : (typeof poolObj.pooledRemain === 'number' && pooledCount > 0 ? fmtNum(poolObj.pooledRemain) : q.text));
  const poolCaption = pool?.mode === 'dispatch'
    ? (isEn(locale) ? `Active pool · ${pooledCount}` : `协同中 · ${pooledCount} 号`)
    : (pool?.mode === 'failover' ? w.poolFailover : w.poolOff);

  const poolAccounts = poolEntries.slice(0, MAX_POOL_ROWS).map((a) => {
    const share = typeof a.sharePct === 'number' && a.sharePct > 0
      ? `${Math.round(a.sharePct)}%`
      : '';
    const remain = a.remain === -1
      ? w.unlimited
      : (typeof a.remain === 'number' ? fmtNum(a.remain) : '—');
    const title = clip(a.label || maskUid(a.uid), 32);
    const subBits = [tierText(a.tier, w)];
    if (a.rank) subBits.unshift(`#${a.rank}`);
    if (typeof a.weight === 'number' && a.weight > 1) subBits.push(`×${a.weight}`);
    if (typeof a.reserve === 'number' && a.reserve > 0) subBits.push(`${isEn(locale) ? 'Res' : '留底'} ${fmtNum(a.reserve)}`);
    if (a.expiringRemain > 0) subBits.push(`${isEn(locale) ? 'Exp' : '临期'} ${fmtNum(a.expiringRemain)}`);
    return {
      title,
      subtitle: subBits.join(' · '),
      trailing: share ? `${remain} (${share})` : remain,
      icon: 'account',
      tone: a.belowReserve === true ? 'warn' : (a.tier === 'prefer' ? 'good' : 'info'),
    };
  });

  const packages = Array.isArray(snap?.quota?.packages)
    ? snap.quota.packages.slice(0, MAX_PACKAGE_ROWS).map((p) => {
      const exp = fmtExpiry(p.expiresAt || p.expireAt || p.endTime);
      return {
        title: clip(p.name || (isEn(locale) ? 'Package' : '积分包'), 36),
        subtitle: exp ? `${w.expires} ${exp}` : undefined,
        trailing: `${fmtNum(p.remain)} / ${fmtNum(p.size)}`,
        icon: 'coin',
        tone: (Number(p.size) > 0 && Number(p.remain) / Number(p.size) <= 0.15) ? 'warn' : 'info',
      };
    })
    : [];

  const total = usage?.total || {};
  const days = Array.isArray(usage?.days) ? usage.days.slice(-7) : [];
  const weekLabels = days.map((d) => String(d.day || d.date || '').slice(-5) || '—');
  const weekValues = days.map((d) => {
    const c = Number(d.credit);
    return Number.isFinite(c) ? Number(c.toFixed(2)) : 0;
  });

  return {
    balance: q.text,
    bridgeState: bridgeText(snap?.bridge?.state, w),
    poolTotal,
    poolCaption,
    poolMode: POOL_MODES.includes(pool?.mode) ? pool.mode : 'off',
    poolAccounts: poolAccounts.length ? poolAccounts : [{ title: w.noData, icon: 'group', tone: 'muted' }],
    packages: packages.length ? packages : [{ title: w.noPackages, icon: 'coin', tone: 'muted' }],
    usage: {
      calls: String(Number(total.calls) || 0),
      failed: String(Number(total.failed) || 0),
      credit: typeof total.credit === 'number' ? total.credit.toFixed(2) : '0',
      tokens: fmtCompactTokens((Number(total.promptTokens) || 0) + (Number(total.completionTokens) || 0)),
    },
    week: {
      labels: weekLabels.length ? weekLabels : ['—'],
      values: weekValues.length ? weekValues : [0],
    },
  };
}

function buildAccountsData({ snap, creds, limits, region, pendingLogin, locale }) {
  const w = words(locale);
  const cStatus = snap?.checkin?.status || {};
  const credList = Array.isArray(creds?.credentials) ? creds.credentials : [];
  const pluginAccounts = credList.slice(0, MAX_POOL_ROWS).map((c) => {
    const uid = String(c.uid || '');
    const title = clip(c.nickname || maskUid(uid), 32);
    const r = String(c.region || '').toUpperCase();
    return {
      title,
      subtitle: `${r || '—'}${c.active ? ` · ${w.activeBadge}` : ''}`,
      trailing: maskUid(uid),
      icon: c.active ? 'check' : 'account',
      tone: c.active ? 'good' : 'info',
      ...(uid && !c.active ? { action: { id: 'switch-plugin-acct', args: { uid } } } : {}),
    };
  });

  const limiting = Array.isArray(limits?.limiting) ? limits.limiting.slice(0, MAX_LIMIT_ROWS) : [];
  const limitItems = limiting.map((it) => ({
    title: clip(`${it.accountLabel || maskUid(it.uid)} · ${it.model || '—'}`, 48),
    subtitle: it.resetAt ? `${isEn(locale) ? 'Reset' : '恢复'} ${String(it.resetAt).slice(0, 16).replace('T', ' ')}` : undefined,
    trailing: limitKindText(it.kind, w),
    icon: 'warning',
    tone: it.kind === 'account_restricted' ? 'bad' : 'warn',
  }));

  const loginHint = pendingLogin?.url
    ? w.loginPendingHint
    : (isEn(locale)
      ? 'Sign in with WorkBuddy CN/Global via browser OAuth; tokens stay encrypted locally.'
      : '通过浏览器授权登录国内版或国际版，凭据加密保存在本机，无需安装桌面端。');

  return {
    account: maskUid(snap?.bridgeAccount),
    source: sourceText(snap?.bridge?.health?.credential?.source || creds?.configuredSource, w),
    store: String(snap?.bridge?.health?.credential?.storeMode || '—'),
    bridgeState: bridgeText(snap?.bridge?.state, w),
    region: REGIONS.includes(region) ? region : 'cn',
    loginHint,
    checkinState: cStatus.todayCheckedIn ? w.checkinDone : (snap?.bridge?.state === 'running' ? w.checkinTodo : '—'),
    checkinStreak: typeof cStatus.streakDays === 'number' ? String(cStatus.streakDays) : '—',
    pluginAccounts: pluginAccounts.length ? pluginAccounts : [{ title: w.noData, icon: 'account', tone: 'muted' }],
    limits: limitItems.length ? limitItems : [{ title: w.noLimits, icon: 'check', tone: 'good' }],
  };
}

function buildModelsData({ snap, defaultModel, locale }) {
  const w = words(locale);
  const dir = Array.isArray(snap?.directory) ? snap.directory : [];
  const curId = defaultModel?.provider === snap?.route?.provider ? defaultModel?.model : '';
  const items = dir.slice(0, MAX_MODEL_ROWS).map((m) => {
    const isCur = Boolean(curId && m.id === curId);
    const cost = m.free === true || m.credits === 0
      ? w.modelFree
      : (typeof m.credits === 'number' && Number.isFinite(m.credits) ? `×${m.credits}` : '—');
    const bits = [];
    if (m.contextWindow) bits.push(fmtCompactTokens(m.contextWindow));
    if (m.images) bits.push(isEn(locale) ? 'img' : '图');
    if (m.reasoning) bits.push(isEn(locale) ? 'reason' : '推理');
    if (m.promotionActive && m.badge) bits.push(String(m.badge));
    return {
      title: clip(m.name || m.id, 36),
      subtitle: bits.join(' · ') || m.id,
      trailing: isCur ? `★ ${cost}` : cost,
      icon: isCur ? 'check' : 'model',
      tone: isCur ? 'good' : (m.free ? 'info' : 'muted'),
      action: { id: 'set-default', args: { model: m.id } },
    };
  });
  return {
    count: String(dir.length),
    defaultModel: clip(defaultModel?.model || '—', 28),
    models: items.length ? items : [{ title: w.noData, icon: 'model', tone: 'muted' }],
  };
}

function buildStatusData({ snap, locale }) {
  const w = words(locale);
  const h = snap?.bridge?.health || null;
  const ws = snap?.webSearch;
  let search = '—';
  if (ws) {
    const ch = ws.channel || (ws.configured ? 'bridge' : 'deepseek-official');
    search = ch === 'bridge' ? w.searchBridge : (ch === 'external' ? w.searchExternal : w.searchOfficial);
  }
  return {
    bridgeState: bridgeText(snap?.bridge?.state, w),
    routeState: snap?.route?.registered ? `${w.routeOk}` : w.routeMissing,
    version: String(snap?.runtime?.version || '—'),
    pid: h?.pid ? String(h.pid) : '—',
    uptime: h?.uptimeMs ? humanDuration(h.uptimeMs) : '—',
    bridgeUrl: String(snap?.config?.bridgeUrl || '—'),
    catalogCount: String(Array.isArray(snap?.directory) ? snap.directory.length : 0),
    webSearch: search,
    credSource: sourceText(h?.credential?.source, w),
    credStore: String(h?.credential?.storeMode || '—'),
  };
}

// ── 周期订阅辅助 ─────────────────────────────────────────────────────────────

function startPoll(fn, intervalMs) {
  let stopped = false;
  let timer = null;
  const run = () => {
    if (stopped) return;
    Promise.resolve()
      .then(() => fn(() => stopped))
      .catch(() => {});
  };
  run();
  if (intervalMs > 0) {
    timer = setInterval(run, intervalMs);
    timer.unref?.();
  }
  return () => {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

/**
 * 向宿主 `ctx` 注册 dsh-go 原生适配器。
 * **必须**使用 `ctx.inject(['dshGo'], ...)`，禁止写 `'dshGo?'` 或放入顶层 `inject`。
 */
export function registerDshGo(ctx, deps) {
  if (!ctx || typeof ctx.inject !== 'function') return () => {};
  const {
    snapshot,
    supervisor,
    client,
    adapter,
    config,
    getPoolConfig,
    setPoolConfig,
    readLimits,
    readDefaultModel,
    saveDefaultModel,
    notifyAdaptersUpdated,
    invalidateUpstreamCaches,
    syncBridgeAccountConfig,
    refreshAfterBridgeChange,
    log = () => {},
  } = deps;

  let selectedRegion = config?.loginRegion === 'global' ? 'global' : 'cn';
  let pendingLogin = null;
  const stripRefreshers = new Set();
  const creditsRefreshers = new Set();
  const accountsRefreshers = new Set();
  const modelsRefreshers = new Set();
  const statusRefreshers = new Set();
  const ping = (set) => { for (const fn of set) { try { fn(); } catch { /* 单个订阅异常不影响其余 */ } } };

  const safeSnap = (signal) => snapshot({ signal }).catch(() => null);
  const safePool = () => (typeof getPoolConfig === 'function' ? getPoolConfig().catch(() => null) : Promise.resolve(null));
  const safeUsage = (signal) => client.usage({ days: 7, signal }).catch(() => null);
  const safeCreds = (signal) => client.authCredentials(signal).catch(() => null);
  const safeLimits = () => (typeof readLimits === 'function' ? readLimits().catch(() => null) : Promise.resolve(null));

  const pushCredits = async (emit, locale, isStopped) => {
    const [snap, pool, usage] = await Promise.all([safeSnap(), safePool(), safeUsage()]);
    if (isStopped()) return;
    emit(buildCreditsData({ snap, pool, usage, locale }));
  };

  const pushAccounts = async (emit, locale, isStopped) => {
    const [snap, creds, limits] = await Promise.all([safeSnap(), safeCreds(), safeLimits()]);
    if (isStopped()) return;
    emit(buildAccountsData({ snap, creds, limits, region: selectedRegion, pendingLogin, locale }));
  };

  const pushModels = async (emit, locale, isStopped) => {
    const snap = await safeSnap();
    if (isStopped()) return;
    emit(buildModelsData({ snap, defaultModel: readDefaultModel?.() || null, locale }));
  };

  const pushStatus = async (emit, locale, isStopped) => {
    const snap = await safeSnap();
    if (isStopped()) return;
    emit(buildStatusData({ snap, locale }));
  };

  return ctx.inject(['dshGo'], (dshGoCtx) => {
    const api = dshGoCtx?.dshGo ?? dshGoCtx?.get?.('dshGo');
    if (!api) return;

    api.strip('wb-strip', (_scope, emit, caps) => {
      const locale = caps?.locale;
      let alive = true;
      const run = async (isStopped) => {
        const probe = await supervisor.probe(AbortSignal.timeout(1000)).catch(() => ({ state: 'stopped' }));
        if (isStopped()) return;
        const pool = probe.state === 'running'
          ? await client.poolConfig?.(AbortSignal.timeout(1000)).catch(() => null)
          : null;
        if (isStopped()) return;
        const snap = {
          bridge: { state: probe.state, health: probe.health || null },
          quota: probe.state === 'running' ? await client.quota(AbortSignal.timeout(1200)).catch(() => null) : null,
        };
        if (isStopped()) return;
        emit(buildStripData({ snap, pool, locale }));
      };
      const stop = startPoll(run, STRIP_POLL_MS);
      const trigger = () => { if (alive) void run(() => !alive); };
      stripRefreshers.add(trigger);
      return () => { alive = false; stripRefreshers.delete(trigger); stop(); };
    });

    api.on('wb-status-copy', (_scope, event) => {
      const w = words(event?.locale);
      return {
        pending: { label: w.copySummary, timeoutMs: 8000 },
        result: async (signal) => {
          const [snap, pool] = await Promise.all([safeSnap(signal), safePool()]);
          return { copy: buildStatusSummary(snap, pool, event?.locale), toast: w.copied };
        },
      };
    });

    api.panel('wb-credits', {
      view: (scope, caps) => creditsPanelView(scope, caps),
      data: (_scope, emit, caps) => {
        let alive = true;
        const run = (isStopped) => pushCredits(emit, caps?.locale, isStopped);
        const stop = startPoll(run, PANEL_POLL_MS);
        const trigger = () => { if (alive) void run(() => !alive); };
        creditsRefreshers.add(trigger);
        return () => { alive = false; creditsRefreshers.delete(trigger); stop(); };
      },
      actions: {
        refresh: () => {
          ping(creditsRefreshers);
          ping(stripRefreshers);
          return { refresh: 'wb-credits' };
        },
        'open-accounts': () => ({ open: 'panel:wb-accounts' }),
        'copy-summary': (_scope, event) => {
          const w = words(event?.locale);
          return {
            pending: { label: w.copySummary, timeoutMs: 8000 },
            result: async (signal) => {
              const [snap, pool] = await Promise.all([safeSnap(signal), safePool()]);
              return { copy: buildStatusSummary(snap, pool, event?.locale), toast: w.copied };
            },
          };
        },
        'pool-mode': (_scope, event) => {
          const w = words(event?.locale);
          const mode = String(event?.value?.value || '').trim();
          if (!POOL_MODES.includes(mode)) return { toast: w.poolFailed };
          return {
            pending: { label: w.poolSection, timeoutMs: 12_000 },
            result: async (signal) => {
              try {
                await setPoolConfig?.({ mode });
                const [snap, pool, usage] = await Promise.all([safeSnap(signal), safePool(), safeUsage(signal)]);
                ping(stripRefreshers);
                return {
                  patch: buildCreditsData({ snap, pool, usage, locale: event?.locale }),
                  toast: w.poolSaved,
                };
              } catch (error) {
                log('dsh-go pool-mode failed', error);
                return { toast: w.poolFailed };
              }
            },
          };
        },
      },
    });

    api.panel('wb-accounts', {
      view: (scope, caps) => accountsPanelView(scope, caps),
      data: (_scope, emit, caps) => {
        let alive = true;
        const run = (isStopped) => pushAccounts(emit, caps?.locale, isStopped);
        const stop = startPoll(run, PANEL_POLL_MS);
        const trigger = () => { if (alive) void run(() => !alive); };
        accountsRefreshers.add(trigger);
        return () => { alive = false; accountsRefreshers.delete(trigger); stop(); };
      },
      actions: {
        'login-region': (_scope, event) => {
          const next = String(event?.value?.value || '').trim();
          if (REGIONS.includes(next)) selectedRegion = next;
          return { patch: { region: selectedRegion } };
        },
        'start-login': (_scope, event) => {
          const w = words(event?.locale);
          return {
            pending: { label: w.startingLogin, timeoutMs: 25_000 },
            result: async (signal) => {
              try {
                // 移动端禁止由 PRoot 调 xdg-open；改为返回 patch 后由用户点按同步 link 按钮打开系统浏览器。
                const started = await client.deviceLoginStart({ region: selectedRegion, open: false }, signal);
                const url = safeHttpsUrl(started?.url);
                if (!url || !started?.state) return { toast: w.noAuthUrl };
                pendingLogin = { state: String(started.state), url, region: selectedRegion, at: Date.now() };
                return {
                  patch: { loginHint: w.loginPendingHint },
                  copy: url,
                  toast: w.openAuth,
                };
              } catch (error) {
                log('dsh-go start-login failed', error);
                return { toast: w.noAuthUrl };
              }
            },
          };
        },
        'open-auth': (_scope, event) => {
          const w = words(event?.locale);
          const url = safeHttpsUrl(pendingLogin?.url);
          if (!url) return { toast: w.noAuthUrl };
          return { link: url };
        },
        'poll-login': (_scope, event) => {
          const w = words(event?.locale);
          if (!pendingLogin?.state) return { toast: w.noAuthUrl };
          const loginState = pendingLogin.state;
          return {
            pending: { label: w.verifyingLogin, timeoutMs: 25_000 },
            result: async (signal) => {
              try {
                const res = await client.deviceLoginPoll(loginState, signal);
                if (res?.status === 'ready') {
                  pendingLogin = null;
                  invalidateUpstreamCaches?.();
                  adapter?.invalidate?.();
                  Promise.resolve(adapter?.warmup?.()).then(() => notifyAdaptersUpdated?.(), () => notifyAdaptersUpdated?.());
                  ping(stripRefreshers);
                  ping(creditsRefreshers);
                  ping(modelsRefreshers);
                  const [snap, creds, limits] = await Promise.all([safeSnap(signal), safeCreds(signal), safeLimits()]);
                  return {
                    patch: buildAccountsData({ snap, creds, limits, region: selectedRegion, pendingLogin, locale: event?.locale }),
                    toast: w.loginReady,
                  };
                }
                return { toast: w.loginStillPending };
              } catch (error) {
                log('dsh-go poll-login failed', error);
                return { toast: w.loginStillPending };
              }
            },
          };
        },
        'cancel-login': (_scope, event) => {
          const w = words(event?.locale);
          const cur = pendingLogin;
          pendingLogin = null;
          if (cur?.state) client.deviceLoginCancel(cur.state, AbortSignal.timeout(4000)).catch(() => {});
          return {
            patch: { loginHint: isEn(event?.locale)
              ? 'Sign in with WorkBuddy CN/Global via browser OAuth; tokens stay encrypted locally.'
              : '通过浏览器授权登录国内版或国际版，凭据加密保存在本机，无需安装桌面端。' },
            toast: w.loginCancelled,
          };
        },
        'checkin-claim': (_scope, event) => {
          const w = words(event?.locale);
          return {
            pending: { label: w.checkinClaiming, timeoutMs: 25_000 },
            result: async (signal) => {
              try {
                await client.checkin({ claim: true, signal });
                invalidateUpstreamCaches?.();
                ping(stripRefreshers);
                ping(creditsRefreshers);
                const [snap, creds, limits] = await Promise.all([safeSnap(signal), safeCreds(signal), safeLimits()]);
                return {
                  patch: buildAccountsData({ snap, creds, limits, region: selectedRegion, pendingLogin, locale: event?.locale }),
                  toast: w.checkinOk,
                };
              } catch (error) {
                log('dsh-go checkin-claim failed', error);
                return { toast: w.checkinFailed };
              }
            },
          };
        },
        'checkin-all': (_scope, event) => {
          const w = words(event?.locale);
          return {
            pending: { label: w.checkinAllWorking, timeoutMs: 55_000 },
            result: async (signal) => {
              try {
                await client.checkinAll({ signal });
                invalidateUpstreamCaches?.();
                ping(stripRefreshers);
                ping(creditsRefreshers);
                const [snap, creds, limits] = await Promise.all([safeSnap(signal), safeCreds(signal), safeLimits()]);
                return {
                  patch: buildAccountsData({ snap, creds, limits, region: selectedRegion, pendingLogin, locale: event?.locale }),
                  toast: w.checkinOk,
                };
              } catch (error) {
                log('dsh-go checkin-all failed', error);
                return { toast: w.checkinFailed };
              }
            },
          };
        },
        'switch-plugin-acct': (_scope, event) => {
          const w = words(event?.locale);
          const uid = String(event?.value?.uid || '').trim();
          if (!uid) return { toast: w.switchFailed };
          return {
            pending: { label: w.currentAccount, timeoutMs: 15_000 },
            result: async (signal) => {
              try {
                await client.authSetActive(uid, signal);
                invalidateUpstreamCaches?.();
                adapter?.invalidate?.();
                Promise.resolve(adapter?.warmup?.()).then(() => notifyAdaptersUpdated?.(), () => notifyAdaptersUpdated?.());
                ping(stripRefreshers);
                ping(creditsRefreshers);
                ping(modelsRefreshers);
                const [snap, creds, limits] = await Promise.all([safeSnap(signal), safeCreds(signal), safeLimits()]);
                return {
                  patch: buildAccountsData({ snap, creds, limits, region: selectedRegion, pendingLogin, locale: event?.locale }),
                  toast: w.switchDone,
                };
              } catch (error) {
                log('dsh-go switch-plugin-acct failed', error);
                return { toast: w.switchFailed };
              }
            },
          };
        },
      },
    });

    api.panel('wb-models', {
      view: (scope, caps) => modelsPanelView(scope, caps),
      data: (_scope, emit, caps) => {
        let alive = true;
        const run = (isStopped) => pushModels(emit, caps?.locale, isStopped);
        const stop = startPoll(run, PANEL_POLL_MS);
        const trigger = () => { if (alive) void run(() => !alive); };
        modelsRefreshers.add(trigger);
        return () => { alive = false; modelsRefreshers.delete(trigger); stop(); };
      },
      actions: {
        'refresh-models': (_scope, event) => {
          const w = words(event?.locale);
          return {
            pending: { label: w.refreshingModels, timeoutMs: 30_000 },
            result: async (signal) => {
              await adapter?.catalog?.({ refresh: true }).catch(() => null);
              notifyAdaptersUpdated?.();
              const snap = await safeSnap(signal);
              return {
                patch: buildModelsData({ snap, defaultModel: readDefaultModel?.() || null, locale: event?.locale }),
                toast: w.refresh,
              };
            },
          };
        },
        'set-default': (_scope, event) => {
          const w = words(event?.locale);
          const model = String(event?.value?.model || '').trim();
          if (!model) return { toast: w.defaultUnavailable };
          return {
            pending: { label: w.defaultModelLabel, timeoutMs: 10_000 },
            result: async (signal) => {
              try {
                const snap = await safeSnap(signal);
                const provider = snap?.route?.provider || config?.provider || 'workbuddy';
                await saveDefaultModel?.({ provider, model });
                notifyAdaptersUpdated?.();
                return {
                  patch: buildModelsData({ snap, defaultModel: { provider, model }, locale: event?.locale }),
                  toast: clip(w.defaultSet(model), 40),
                };
              } catch (error) {
                log('dsh-go set-default failed', error);
                return { toast: w.defaultUnavailable };
              }
            },
          };
        },
      },
    });

    api.panel('wb-status', {
      view: (scope, caps) => statusPanelView(scope, caps),
      data: (_scope, emit, caps) => {
        let alive = true;
        const run = (isStopped) => pushStatus(emit, caps?.locale, isStopped);
        const stop = startPoll(run, PANEL_POLL_MS);
        const trigger = () => { if (alive) void run(() => !alive); };
        statusRefreshers.add(trigger);
        return () => { alive = false; statusRefreshers.delete(trigger); stop(); };
      },
      actions: {
        refresh: () => {
          ping(statusRefreshers);
          return { refresh: 'wb-status' };
        },
        'start-bridge': (_scope, event) => {
          const w = words(event?.locale);
          return {
            pending: { label: w.startingBridge, timeoutMs: 35_000 },
            result: async (signal) => {
              try {
                syncBridgeAccountConfig?.();
                const res = await supervisor.ensure({ signal, manual: true });
                refreshAfterBridgeChange?.({ warmup: res.ok });
                ping(stripRefreshers);
                ping(creditsRefreshers);
                const snap = await safeSnap(signal);
                return {
                  patch: buildStatusData({ snap, locale: event?.locale }),
                  toast: res.ok ? w.bridgeStarted : w.bridgeFailed,
                };
              } catch (error) {
                log('dsh-go start-bridge failed', error);
                return { toast: w.bridgeFailed };
              }
            },
          };
        },
        'restart-bridge': (_scope, event) => {
          const w = words(event?.locale);
          return {
            pending: { label: w.restartingBridge, timeoutMs: 35_000 },
            result: async (signal) => {
              try {
                syncBridgeAccountConfig?.();
                const res = await supervisor.ensure({ restart: true, signal, manual: true });
                refreshAfterBridgeChange?.({ warmup: res.ok });
                ping(stripRefreshers);
                ping(creditsRefreshers);
                const snap = await safeSnap(signal);
                return {
                  patch: buildStatusData({ snap, locale: event?.locale }),
                  toast: res.ok ? w.bridgeStarted : w.bridgeFailed,
                };
              } catch (error) {
                log('dsh-go restart-bridge failed', error);
                return { toast: w.bridgeFailed };
              }
            },
          };
        },
        'copy-diag': (_scope, event) => {
          const w = words(event?.locale);
          return {
            pending: { label: w.copyDiag, timeoutMs: 8000 },
            result: async (signal) => {
              const [snap, pool] = await Promise.all([safeSnap(signal), safePool()]);
              return { copy: buildStatusSummary(snap, pool, event?.locale), toast: w.copied };
            },
          };
        },
      },
    });

    log('已注册 dsh-go 原生适配器（strip + 4 panels + session action）');
  });
}
