import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Coins,
  Copy,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  GripVertical,
  KeyRound,
  LogOut,
  RefreshCw,
  RotateCcw,
  Shield,
  Users,
  Zap,
} from 'lucide-react';
import { useConsole } from '../../context/ConsoleContext';
import { api, copyToClipboard, fmtDateTime, fmtDuration, fmtNum } from '../../lib/api';
import { wireAccountPointerDrag } from '../../lib/accountDrag';
import { useI18n } from '../../lib/i18n';
import type {
  AccountArchiveEntry,
  AccountArchiveResponse,
  AccountEntry,
  DesktopSafeSwitchResult,
  DesktopSafeSwitchStatusResponse,
  PluginCredential,
} from '../../types/api';
import { useDialog } from '../ui/Dialog';
import { Collapse } from '../ui/Collapse';
import { EmptyState, Panel, SkeletonBlock } from '../ui/Panel';
import { SegmentedControl } from '../ui/SegmentedControl';
import { Select } from '../ui/Select';
import { Switch } from '../ui/Switch';

const AUTO_SWITCH_OPTS = [0, 3, 5, 10];

export const AccountsPanel: React.FC = () => {
  const {
    overview,
    accounts,
    accountsStamp,
    autoSwitch,
    pluginLogin,
    probeRunning,
    loadAccounts,
    loadAutoSwitch,
    loadPluginLogin,
    loadOverview,
    loadDiag,
    loadCheckin,
    loadModels,
    resetProbeState,
    setMsg,
  } = useConsole();
  const { en, t } = useI18n();
  const { confirm, prompt, confirmDangerous } = useDialog();

  const [showHidden, setShowHidden] = useState(false);
  const [acctBusy, setAcctBusy] = useState(false);
  const [autoSwitchBusy, setAutoSwitchBusy] = useState(false);
  const [listEpoch, setListEpoch] = useState(0);
  const listRef = useRef<HTMLDivElement | null>(null);
  const placeRef = useRef<(file: string, target: string, before: boolean) => void>(() => {});

  // Plugin browser OAuth device flow
  const [loginRegion, setLoginRegion] = useState<'cn' | 'global'>('cn');
  const [regionTouched, setRegionTouched] = useState(false);
  const [startingLogin, setStartingLogin] = useState(false);
  const [pendingAuth, setPendingAuth] = useState<{ state: string; url: string; error?: string } | null>(null);
  const [checkingAuth, setCheckingAuth] = useState(false);
  const pollTimerRef = useRef<number | null>(null);

  // Account Snapshot Archive drawer
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveItems, setArchiveItems] = useState<AccountArchiveEntry[] | null>(null);
  const [archiveError, setArchiveError] = useState('');

  // Desktop Safe-Switch (preserve server session instead of calling client logout)
  const [safeSwitchStatus, setSafeSwitchStatus] = useState<DesktopSafeSwitchStatusResponse | null>(null);
  const [safeEdition, setSafeEdition] = useState<'cn' | 'global'>('cn');
  const [safeEditionTouched, setSafeEditionTouched] = useState(false);
  const [safeSwitchLoading, setSafeSwitchLoading] = useState(false);
  const [safeSwitchBusy, setSafeSwitchBusy] = useState(false);

  const loadSafeSwitch = async () => {
    setSafeSwitchLoading(true);
    try {
      const r = await api<DesktopSafeSwitchStatusResponse>('/api/account/safe-switch');
      if (r && typeof r === 'object') {
        setSafeSwitchStatus(r);
        if (!safeEditionTouched && r.editions) {
          if (r.editions.cn?.hasActiveLogin) setSafeEdition('cn');
          else if (r.editions.global?.hasActiveLogin) setSafeEdition('global');
        }
      }
    } catch {
      // Ignore probe error on non-desktop / unsupported environments
    } finally {
      setSafeSwitchLoading(false);
    }
  };

  useEffect(() => {
    void loadSafeSwitch();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!regionTouched && pluginLogin?.loginRegion) {
      setLoginRegion(pluginLogin.loginRegion === 'global' ? 'global' : 'cn');
    }
  }, [pluginLogin?.loginRegion, regionTouched]);

  // Deduplicate desktop accounts by aliasKey/account/userId/name
  const desktopRows = useMemo<AccountEntry[]>(() => {
    const raw = accounts?.accounts || [];
    const seen = new Map<string, AccountEntry>();
    const order: string[] = [];
    for (const a of raw) {
      const k = String(a.aliasKey || a.account || a.userId || a.name);
      if (!seen.has(k)) {
        seen.set(k, a);
        order.push(k);
      } else {
        const cur = seen.get(k)!;
        const score = (x: AccountEntry) => (x.active ? 4 : 0) + (x.usable ? 2 : 0);
        if (score(a) > score(cur) || (score(a) === score(cur) && (a.modifiedAt || 0) > (cur.modifiedAt || 0))) {
          seen.set(k, a);
        }
      }
    }
    return order.map((k) => seen.get(k)!);
  }, [accounts?.accounts]);

  const pluginCreds = pluginLogin?.credentials || [];
  const pluginByUid = useMemo(() => {
    const m = new Map<string, PluginCredential>();
    for (const c of pluginCreds) m.set(String(c.uid), c);
    return m;
  }, [pluginCreds]);

  const desktopUids = useMemo(() => new Set(desktopRows.map((a) => String(a.userId || '')).filter(Boolean)), [desktopRows]);
  const pluginOnlyCreds = useMemo(() => pluginCreds.filter((c) => !desktopUids.has(String(c.uid))), [desktopUids, pluginCreds]);

  const hiddenCount = desktopRows.filter((a) => a.hidden).length;
  const visibleDesktop = showHidden ? desktopRows : desktopRows.filter((a) => !a.hidden);
  const archivedRows = useMemo(
    () => (accounts?.archivedAccounts || []).filter((row) => !(row.uid && desktopUids.has(String(row.uid)))),
    [accounts?.archivedAccounts, desktopUids],
  );
  const activeSource = pluginLogin?.effective?.source || overview?.bridge?.auth?.source || 'desktop';
  const envLockedDesktop = pluginLogin?.envPinned === true && pluginLogin?.configured === 'desktop';
  /*
   * 账号列表中「人看的名字」：自定义别名 > 官方昵称（服务端已从登录文件的
   * `account.nickname` 解开 AtRest 信封）> 仍没有才退回文件显示名。
   * 登录编号（uin）/ 文件名 / 域名字段是元信息，不拿来当标题。
   */
  const titleOf = (a: AccountEntry) => a.alias || a.nickname || a.displayName || a.fileName || a.name;

  // Auto-switch handler (fixes legacy missing handler & missing panel header!)
  const handleAutoSwitch = async (after: number) => {
    setAutoSwitchBusy(true);
    try {
      const r = await api<{ ok?: boolean; after?: number; error?: string }>('/api/auto-switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ after }),
      });
      if (r.ok) {
        setMsg(
          after > 0
            ? t(`已开启自动换号（${after} 次）`, `Auto account switching enabled (${after}x)`)
            : t('已关闭自动换号', 'Automatic account switching disabled'),
          'good',
        );
        await loadAutoSwitch();
      } else {
        setMsg(t('保存失败：', 'Save failed: ') + (r.error || ''), 'err');
      }
    } finally {
      setAutoSwitchBusy(false);
    }
  };

  const handleRename = async (a: AccountEntry) => {
    const val = await prompt(
      t('给这个账号起个名字（留空 = 恢复默认显示）', 'Name this account (leave empty to reset)'),
      a.alias || '',
      { maxLength: 24, placeholder: t('例如：工作号 / 个人号', 'e.g. work / personal'), okText: t('保存', 'Save') },
    );
    if (val === null) return;
    const r = await api<{ ok?: boolean; alias?: string; error?: string }>('/api/account/alias', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: a.name, alias: val }),
    });
    if (r.ok) {
      setMsg(r.alias ? t('账号名字已保存', 'Account name saved') : t('已恢复默认显示', 'Reset to the default label'), 'good');
      await Promise.all([loadAccounts(), loadOverview()]);
    } else {
      setMsg(t('改名失败：', 'Rename failed: ') + (r.error || ''), 'err');
    }
  };

  const commitOrder = async (newVisibleNames: string[]) => {
    const visibleSet = new Set(newVisibleNames);
    const fullOrder = [...newVisibleNames, ...desktopRows.filter((a) => !visibleSet.has(a.name)).map((a) => a.name)];
    const r = await api<{ ok?: boolean; error?: string }>('/api/account/order', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ order: fullOrder }),
    });
    if (r.ok) {
      await loadAccounts();
      return true;
    }
    setMsg(t('排序保存失败：', 'Failed to save order: ') + (r.error || ''), 'err');
    // 指针拖拽已直接改过 DOM 顺序：保存失败时重挂列表，让 React 用旧顺序重建，
    // 避免视觉顺序与状态不一致（下一次轮询/操作又把行挪回去）。
    setListEpoch((n) => n + 1);
    void loadAccounts();
    return false;
  };

  const visibleOrderKey = visibleDesktop.map((a) => a.name).join('\u0001');
  placeRef.current = (file, target, before) => {
    const names = visibleDesktop.map((a) => a.name);
    const from = names.indexOf(file);
    if (from < 0) return;
    const [moved] = names.splice(from, 1);
    if (target) {
      const to = names.indexOf(target);
      if (to >= 0) names.splice(before ? to : to + 1, 0, moved);
      else names.push(moved);
    } else {
      names.push(moved);
    }
    void commitOrder(names);
  };

  useEffect(() => {
    const el = listRef.current;
    if (!el) return undefined;
    return wireAccountPointerDrag(el, (file, target, before) => placeRef.current(file, target, before));
    // visibleOrderKey 只在顺序/可见集合变化时改变：普通余额轮询不会打断正在进行的拖拽
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleOrderKey, listEpoch, accounts === null]);

  const handleMove = async (idx: number, dir: -1 | 1) => {
    const target = idx + dir;
    if (target < 0 || target >= visibleDesktop.length) return;
    const names = visibleDesktop.map((a) => a.name);
    [names[idx], names[target]] = [names[target], names[idx]];
    await commitOrder(names);
  };

  const handleToggleHidden = async (a: AccountEntry, hidden: boolean) => {
    const r = await api<{ ok?: boolean; error?: string }>('/api/account/hidden', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ file: a.name, hidden }),
    });
    if (r.ok) {
      setMsg(
        hidden
          ? t('已隐藏（登录目录里的文件没动，勾「显示已隐藏」可恢复）', 'Hidden (login files untouched; tick "Show hidden" to restore)')
          : t('已恢复显示', 'Shown again'),
        'good',
      );
      await loadAccounts();
    } else {
      setMsg(t('操作失败：', 'Action failed: ') + (r.error || ''), 'err');
    }
  };

  const handleSwitchAccount = async (a: AccountEntry, opts?: { forceDesktop?: boolean }) => {
    const forceDesktop = opts?.forceDesktop === true;
    const isPluginOnly = a.source === 'plugin' || a.hasDesktop === false || a.name.startsWith('plugin:');
    const pluginFor = a.userId ? pluginByUid.get(String(a.userId)) : undefined;
    const pluginHealthy = Boolean((a.hasPlugin && !a.pluginExpired) || (pluginFor && !pluginFor.expired));
    const willHotSwitch = !forceDesktop && (isPluginOnly || a.preferredSource === 'plugin' || (pluginHealthy && !envLockedDesktop));

    const isSelectedDesktopOnly = !willHotSwitch && Boolean(a.desktopSelected ?? a.active) && activeSource === 'plugin';
    if (isSelectedDesktopOnly) {
      await handleSourceChange('desktop');
      return;
    }

    if (!willHotSwitch) {
      const extra = [
        t('切换会自动重启桥，并清空上一个账号的体检结论（结论只对被测时的账号成立）。', 'Switching restarts the bridge and clears previous probe results.'),
        ...(probeRunning ? [t('体检进行中，停止桥会中断本轮体检。', 'A model probe is running and will be interrupted.')] : []),
      ];
      const ok = await confirmDangerous(t(`确定切换到账号 ${titleOf(a)}？`, `Switch bridge to account ${titleOf(a)}?`), extra);
      if (!ok) return;
    }

    setAcctBusy(true);
    setMsg(
      willHotSwitch
        ? t(`正在热切换到 ${titleOf(a)}…`, `Hot-switching to ${titleOf(a)}…`)
        : t('正在切换账号，桥会重启，请稍候…', 'Switching account — the bridge will restart, please wait…'),
    );
    try {
      const r = await api<{ switched?: boolean; hotSwitched?: boolean; restarted?: boolean; error?: string }>('/api/account/switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ file: a.name, ...(forceDesktop ? { forceDesktop: true } : {}) }),
        timeoutMs: 35_000,
      });
      if (r.switched) {
        resetProbeState();
        setMsg(
          r.hotSwitched || r.restarted === false
            ? t(`已热切换到 ${titleOf(a)}（无需重启桥）`, `Hot-switched to ${titleOf(a)} (no bridge restart)`)
            : t(`已切换到 ${titleOf(a)}`, `Switched to ${titleOf(a)}`),
          'good',
        );
      } else {
        setMsg(t('切换失败：', 'Switch failed: ') + (r.error || t('未知错误', 'unknown error')), 'err');
      }
      await Promise.all([loadPluginLogin(), loadAccounts(), loadOverview(), loadDiag(), loadCheckin({ refresh: true }), loadModels()]);
    } finally {
      setAcctBusy(false);
    }
  };

  const handleUsePluginCred = async (uid: string) => {
    setAcctBusy(true);
    try {
      const r = await api<{ ok?: boolean; error?: string }>('/api/login/active', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ uid }),
      });
      if (!r.ok) {
        setMsg(t('切换失败：', 'Switch failed: ') + (r.error || ''), 'err');
        return;
      }
      await api('/api/login/source', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ source: 'plugin' }),
      });
      setMsg(t('已切换到这个账号的插件凭据。', "Switched to this account's plugin credential."), 'good');
      await Promise.all([loadPluginLogin(), loadAccounts(), loadModels(), loadOverview()]);
    } finally {
      setAcctBusy(false);
    }
  };

  const handleLogoutPlugin = async (uid: string) => {
    const ok = await confirm(t('确定清除这个插件账号的凭据？不会注销上游账号。', 'Remove this plugin account credential? This does not sign out the upstream account.'), { danger: true });
    if (!ok) return;
    const r = await api<{ ok?: boolean; error?: string }>('/api/login/logout', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uid }),
    });
    if (r.ok) {
      setMsg(t('已清除插件凭据。', 'Plugin credential removed.'), 'good');
      await Promise.all([loadPluginLogin(), loadAccounts(), loadModels(), loadOverview()]);
    } else {
      setMsg(t('退出失败：', 'Sign-out failed: ') + (r.error || ''), 'err');
    }
  };

  const handleSourceChange = async (source: string) => {
    const r = await api<{ ok?: boolean; error?: string }>('/api/login/source', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ source }),
    });
    if (r.ok) {
      setMsg(t('凭据来源已切换。', 'Credential source switched.'), 'good');
      await Promise.all([loadPluginLogin(), loadModels(), loadAccounts(), loadOverview()]);
    } else {
      setMsg(t('切换失败：', 'Switch failed: ') + (r.error || ''), 'err');
    }
  };

  // Device OAuth polling
  const stopPoll = () => {
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  };

  useEffect(() => () => stopPoll(), []);

  const pollDeviceOnce = async (stateId: string) => {
    setCheckingAuth(true);
    try {
      const r = await api<{ status?: string; effectiveSource?: string; error?: string }>('/api/login/poll', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: stateId }),
      });
      if (r.status === 'ready') {
        stopPoll();
        setPendingAuth(null);
        setMsg(
          r.effectiveSource === 'plugin'
            ? t('登录成功，当前使用插件账号。', 'Signed in; the plugin account is in use.')
            : t('登录成功；当前凭据来源未切换（被环境变量锁定），插件账号尚未生效。', 'Signed in, but the credential source is pinned by an environment variable.'),
          'good',
        );
        await Promise.all([loadPluginLogin(), loadAccounts(), loadModels(), loadOverview()]);
      } else if (r.status !== 'pending') {
        stopPoll();
        setPendingAuth((prev) => (prev && prev.state === stateId ? { ...prev, error: r.error || t('登录未完成', 'Sign-in not completed') } : prev));
      }
    } finally {
      setCheckingAuth(false);
    }
  };

  const handleStartLogin = async (overrideRegion?: 'cn' | 'global') => {
    const targetRegion = overrideRegion || loginRegion;
    if (overrideRegion) {
      setRegionTouched(true);
      setLoginRegion(overrideRegion);
    }
    setStartingLogin(true);
    try {
      const r = await api<{ ok?: boolean; state?: string; url?: string; error?: string }>('/api/login/start', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ region: targetRegion, open: true }),
      });
      if (r.ok && r.state && r.url) {
        setPendingAuth({ state: r.state, url: r.url });
        setMsg(t('已生成授权链接：请在浏览器打开并完成登录。', 'Authorization link created; open it in your browser to finish signing in.'), 'good');
        stopPoll();
        const st = r.state;
        pollTimerRef.current = window.setInterval(() => void pollDeviceOnce(st), 3500);
      } else {
        setMsg(t('发起登录失败：', 'Could not start sign-in: ') + (r.error || ''), 'err');
      }
    } finally {
      setStartingLogin(false);
    }
  };

  const handleCancelLogin = async () => {
    stopPoll();
    const st = pendingAuth?.state;
    setPendingAuth(null);
    if (st) {
      await api('/api/login/cancel', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ state: st }),
      });
    }
    setMsg(t('已取消本次登录。', 'Sign-in cancelled.'));
  };

  // Account Archive / Recovery
  const loadArchive = async () => {
    setArchiveBusy(true);
    setArchiveError('');
    try {
      const r = await api<AccountArchiveResponse>('/api/account/archive');
      const list = r.accounts || [];
      setArchiveItems(Array.isArray(list) ? list : []);
      if (r.ok === false) setArchiveError(r.error || t('存档读取失败', 'Failed to read archive'));
    } catch (e) {
      setArchiveError(String((e as Error)?.message || e));
      setArchiveItems([]);
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleSweepArchive = async () => {
    setArchiveBusy(true);
    try {
      const r = await api<AccountArchiveResponse>('/api/account/archive', { method: 'POST' });
      if (r.ok) {
        setMsg(
          t('已扫描并保存本机账号快照。', 'Scanned and archived local account snapshots.')
            + (r.degraded
              ? t(` 其中 ${r.degraded} 份无法解密校验，仅备份原始文件。`, ` ${r.degraded} could not be decrypted and were backed up as raw files.`)
              : ''),
          'good',
        );
        await Promise.all([loadArchive(), loadAccounts()]);
      } else {
        setMsg(t('存档失败：', 'Archive failed: ') + (r.error || ''), 'err');
      }
    } finally {
      setArchiveBusy(false);
    }
  };

  const restoreArchived = async (key: string, latest: string | undefined, label: string) => {
    const ok = await confirm(t(
      `将归档快照 ${label} 恢复到登录目录？（只写新快照，不覆盖客户端当前登录文件）`,
      `Restore archived snapshot ${label} to the login directory? (New snapshot only; the active login file is untouched.)`,
    ));
    if (!ok) return;
    setArchiveBusy(true);
    try {
      const r = await api<{ ok?: boolean; error?: string }>('/api/account/restore', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key, ...(latest ? { file: latest } : {}) }),
      });
      if (r.ok) {
        setMsg(t('快照已恢复到登录目录。', 'Snapshot restored to login directory.'), 'good');
        await Promise.all([loadAccounts(), loadOverview(), archiveOpen ? loadArchive() : Promise.resolve()]);
      } else {
        setMsg(t('恢复失败：', 'Restore failed: ') + (r.error || ''), 'err');
      }
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleRebuildFromPlugin = async () => {
    const ok = await confirm(t('从插件凭据反向重建桌面登录快照？', 'Rebuild desktop login snapshot from plugin credentials?'));
    if (!ok) return;
    setArchiveBusy(true);
    try {
      const r = await api<{ ok?: boolean; error?: string }>('/api/account/rebuild', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      });
      if (r.ok) {
        setMsg(t('已根据插件凭据重建快照。', 'Rebuilt snapshot from plugin credentials.'), 'good');
        await Promise.all([loadAccounts(), loadOverview()]);
      } else {
        setMsg(t('重建失败：', 'Rebuild failed: ') + (r.error || ''), 'err');
      }
    } finally {
      setArchiveBusy(false);
    }
  };

  const handleSafeSwitch = async () => {
    const info = safeSwitchStatus?.editions?.[safeEdition];
    const edLabel = safeEdition === 'global' ? t('国际版 (WorkBuddy AI)', 'Global (WorkBuddy AI)') : t('国内版 (WorkBuddy)', 'China (WorkBuddy)');
    const extra = [
      t(
        `先将 ${edLabel} 当前活动登录文件备份为同目录独立快照并同步归档。`,
        `Back up the active ${edLabel} login file to a timestamped snapshot and update archive.`,
      ),
      info?.running
        ? t(
          `关闭当前运行中的 ${edLabel} 客户端进程（${info.runningCount} 个进程，不影响另一版本）。`,
          `Close running ${edLabel} processes (${info.runningCount} running; the other edition is untouched).`,
        )
        : t(
          `该版本客户端当前未运行；如有残留进程会安全关闭。`,
          `This edition is not currently running; any lingering processes will be closed safely.`,
        ),
      t(
        '移除活动登录文件并重新打开客户端进入登录页——全程不调用客户端退出登录接口，旧账号的服务端会话继续有效。',
        'Remove the active login file and relaunch directly to the sign-in screen without calling logout, keeping the previous server session valid.',
      ),
    ];
    const ok = await confirmDangerous(
      t(`准备对 ${edLabel} 执行免吊销换号？`, `Prepare safe account switch for ${edLabel}?`),
      extra,
    );
    if (!ok) return;
    setSafeSwitchBusy(true);
    setMsg(t(`正在为 ${edLabel} 备份并准备换号…`, `Backing up and preparing safe switch for ${edLabel}…`));
    try {
      const r = await api<DesktopSafeSwitchResult>('/api/account/safe-switch', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ edition: safeEdition, closeClient: true, relaunchClient: true }),
        timeoutMs: 35_000,
      });
      if (r.ok) {
        setMsg(
          r.note || t(
            `已备份为 ${r.snapshotName || '快照'} 并准备好登录新账号（原账号未被吊销）。`,
            `Saved snapshot ${r.snapshotName || ''} and prepared sign-in without revoking the previous session.`,
          ),
          'good',
        );
        await Promise.all([
          loadAccounts(),
          loadOverview(),
          loadSafeSwitch(),
          archiveOpen ? loadArchive() : Promise.resolve(),
        ]);
      } else {
        setMsg(t('准备换号失败：', 'Safe switch failed: ') + (r.error || t('未知错误', 'unknown error')), 'err');
        await loadSafeSwitch();
      }
    } finally {
      setSafeSwitchBusy(false);
    }
  };

  const currentAfter = autoSwitch?.after ?? 0;

  return (
    <div id="sec-accounts" data-section="overview" className="grid grid-cols-1 xl:grid-cols-12 gap-5 items-stretch">
      {/* Left 7 cols: Accounts & Auto-Switch */}
      <Panel
        className="xl:col-span-7"
        title={t('账号', 'Account')}
        subtitle={t('切换当前服务账号、排序、别名与自动换号策略', 'Switch active account, reorder, alias, and auto-failover policy')}
        helpText={t(
          '登录目录快照与插件独立凭据统一展示并自动按账号合并。拥有健康插件凭据的账号支持直接热切换（无需重启桥），桌面客户端退出登录不会吊销独立插件会话。隐藏只记在本地 .state.json 中，绝不删改登录目录文件。',
          'Desktop snapshots and independent plugin OAuth credentials are merged by account. Accounts with a healthy plugin credential hot-switch without restarting the bridge and survive desktop logout. Hiding only updates .state.json and never deletes login files.',
        )}
        icon={<Users className="h-4 w-4" />}
        stamp={accountsStamp ? t(`更新于 ${accountsStamp}`, `Updated ${accountsStamp}`) : undefined}
        stampId="accountsStamp"
        actions={
          <div className="flex items-center gap-2.5">
            <Switch
              id="acctShowHidden"
              checked={showHidden}
              onChange={setShowHidden}
              label={t('显示已隐藏', 'Show hidden')}
              badge={hiddenCount > 0 ? <span id="acctHiddenCount" className="wb-tag">{hiddenCount}</span> : undefined}
            />
            <button
              type="button"
              onClick={() => {
                const next = !archiveOpen;
                setArchiveOpen(next);
                if (next && archiveItems === null) void loadArchive();
              }}
              className="wb-btn wb-btn-sm"
            >
              <Archive className="h-3.5 w-3.5" />
              {t('快照存档', 'Snapshots')}
            </button>
          </div>
        }
      >
        {/* Auto-Switch Strip */}
        <div
          id="autoSwitchBox"
          className="wb-inset mb-4 p-3.5 flex flex-wrap items-center justify-between gap-3"
        >
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Zap className="h-3.5 w-3.5" style={{ color: 'var(--muted)' }} />
              <span className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
                {t('自动换号', 'Auto account switching')}
              </span>
              <span id="autoSwitchState" className={`wb-tag ${currentAfter > 0 ? 'wb-tag-ok' : ''}`}>
                {currentAfter > 0 ? t(`已开启（${currentAfter} 次）`, `On (${currentAfter}x)`) : t('已关闭', 'Off')}
              </span>
            </div>
            <p className="mt-1 text-[11.5px]" style={{ color: 'var(--muted)' }}>
              {t(
                '同一模型 10 分钟内限流达阈值后自动切号；额度用尽与风控一次即切。',
                'Auto-switches after hitting 429 threshold within 10m; quota & risk rejections switch immediately.',
              )}
            </p>
          </div>
          <SegmentedControl
            value={String(currentAfter)}
            ariaLabel={t('自动换号阈值', 'Auto account switching threshold')}
            onChange={(v) => void handleAutoSwitch(Number(v) || 0)}
            options={AUTO_SWITCH_OPTS.map((val) => ({
              value: String(val),
              label: val === 0 ? t('关闭', 'Off') : t(`${val} 次`, `${val}x`),
              disabled: autoSwitchBusy,
              dataAttr: { 'data-autoswitch': String(val) },
              buttonClassName: currentAfter === val ? 'on' : '',
            }))}
          />
        </div>

        {/* Account Source Note */}
        {activeSource === 'plugin' && (
          <div
            id="accountSourceNote"
            className="mb-3 rounded-lg px-3 py-2 text-[12px]"
            style={{ background: 'var(--info-soft)', border: '1px solid var(--info-border)', color: 'var(--info)' }}
          >
            {pluginLogin?.sameAccount
              ? t('当前实际使用插件账号，且与桌面端选中的是同一账号；两条凭据互通。', 'Currently using plugin sign-in on the same account as desktop; credentials are interchangeable.')
              : t('当前实际使用插件账号；桌面端账号若与插件端同账号，会在该行显示「双凭据」。', 'Currently using the plugin account; matching desktop rows show "Dual credentials".')}
          </div>
        )}

        {/* Account List（flex + gap 让拖拽占位符与行共用同一套间距） */}
        <div id="accountList" key={listEpoch} ref={listRef} className="flex flex-col gap-2.5">
          {!accounts ? (
            <SkeletonBlock lines={3} />
          ) : visibleDesktop.length === 0 && pluginOnlyCreds.length === 0 && archivedRows.length === 0 ? (
            <EmptyState
              icon={<Users className="h-5 w-5" />}
              title={
                hiddenCount > 0
                  ? t('全部账号都被隐藏了 —— 勾选上方「显示已隐藏」可以恢复。', 'All accounts are hidden — tick "Show hidden" above to restore them.')
                  : t('未找到账号快照。', 'No account snapshot found.')
              }
            />
          ) : (
            <>
              {visibleDesktop.map((a, idx) => {
                const isPluginOnly = a.source === 'plugin' || a.hasDesktop === false || a.name.startsWith('plugin:');
                const pluginFor = a.userId ? pluginByUid.get(String(a.userId)) : undefined;
                const hasDual = !isPluginOnly && (a.hasPlugin === true || Boolean(pluginFor));
                const pluginHealthy = Boolean((a.hasPlugin && !a.pluginExpired) || (pluginFor && !pluginFor.expired));
                const hasMergedMeta = typeof a.desktopSelected === 'boolean';
                const isEffective = hasMergedMeta
                  ? Boolean(a.active)
                  : ((Boolean(pluginFor?.active) && activeSource === 'plugin') || (Boolean(a.active) && activeSource !== 'plugin'));
                const isDesktopSelectedNotInUse = !isEffective && !isPluginOnly
                  && Boolean(hasMergedMeta ? a.desktopSelected : a.active);
                const willHotSwitch = isPluginOnly || a.preferredSource === 'plugin' || (pluginHealthy && !envLockedDesktop);
                const accountRegion: 'cn' | 'global' = (a.pluginRegion === 'global' || /workbuddy\.ai/i.test(a.domain || '')) ? 'global' : 'cn';
                const title = titleOf(a);
                return (
                  <div
                    key={a.name}
                    data-account={a.name}
                    className="wb-account group rounded-[12px] p-3.5 transition-all"
                    style={{
                      background: isEffective ? 'var(--surface-elevated)' : 'var(--surface-tint)',
                      border: `1px solid ${isEffective ? 'var(--primary-border)' : 'var(--border-subtle)'}`,
                      boxShadow: isEffective ? 'var(--shadow-xs), var(--specular)' : 'none',
                      opacity: a.hidden ? 0.65 : 1,
                    }}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2.5">
                      <div className="flex items-start gap-2 min-w-0 flex-1">
                        <span
                          title={t('拖动排序', 'Drag to reorder')}
                          aria-label={t('拖动排序', 'Drag to reorder')}
                          role="button"
                          tabIndex={-1}
                          draggable={false}
                          data-account={a.name}
                          className="wb-grip mt-0.5 opacity-45 group-hover:opacity-90"
                          style={{ color: 'var(--muted)' }}
                        >
                          <GripVertical className="h-4 w-4" />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-[13.5px] truncate" data-i18n-skip="" style={{ color: 'var(--text)' }}>
                              {title}
                            </span>
                            {isEffective ? (
                              <span className="wb-tag wb-tag-ok">{t('使用中', 'In use')}</span>
                            ) : isDesktopSelectedNotInUse ? (
                              <span className="wb-tag wb-tag-warn">{t('已选（未生效）', 'Selected (not in use)')}</span>
                            ) : null}
                            <span
                              className={`wb-tag ${a.usable ? 'wb-tag-ok' : 'wb-tag-fail'}`}
                              title={a.error || ''}
                            >
                              {a.usable ? t('可用', 'Available') : t('不可用', 'Unavailable')}
                            </span>
                            {a.health && a.health.excludedBy && !a.authInvalid && (
                              <span
                                className="wb-tag wb-tag-warn"
                                title={a.health.message || ''}
                              >
                                {a.health.label || a.health.outcome}
                              </span>
                            )}
                            {a.authInvalid && (
                              <span
                                className="wb-tag wb-tag-fail"
                                title={a.error || ''}
                              >
                                {t('登录已失效（需重新登录）', 'Session rejected — sign in again')}
                              </span>
                            )}
                            {a.desktopRevoked && hasDual && (
                              <span
                                className="wb-tag wb-tag-warn"
                                title={t(
                                  '桌面客户端退出登录吊销了桌面会话，但同账号独立插件凭据仍健康可用，已自动优先走插件会话。',
                                  'Desktop sign-out revoked the desktop session, while the independent plugin OAuth session stays healthy and active.',
                                )}
                              >
                                {t('桌面已吊销（走独立凭据）', 'Desktop revoked (using OAuth)')}
                              </span>
                            )}
                            {isPluginOnly && <span className="wb-tag wb-tag-info">{t('插件', 'Plugin')}</span>}
                            {hasDual && <span className="wb-tag wb-tag-info">{t('双凭据（独立会话）', 'Dual credentials (independent)')}</span>}
                            {a.hidden && <span className="wb-tag">{t('已隐藏', 'Hidden')}</span>}
                            {a.balance !== undefined && (
                              <span
                                className="acct-balance wb-tag wb-tag-warn"
                                title={a.balanceError || t('账号积分余额', 'Account credit balance')}
                              >
                                <Coins className="h-3 w-3" />
                                {typeof a.balance === 'number' ? fmtNum(a.balance) : '—'}
                              </span>
                            )}
                          </div>
                          <div className="mt-1 text-[11.5px] mono break-words" style={{ color: 'var(--muted)' }}>
                            {[
                              /*
                               * 标题已用昵称/别名时，这里第二行才放身份编号（uin）与文件名，
                               * 方便对照；没有昵称时标题退回文件显示名，不再重复整条路径。
                               */
                              (a.alias || a.nickname) && (a.account || a.name) ? (a.account || a.name) : '',
                              a.domain || '',
                              a.remainingMs != null
                                ? (a.authInvalid
                                  ? `${t('本地凭据剩余', 'Local TTL')} ${fmtDuration(a.remainingMs, en)} · ${a.error || t('上游已拒绝登录，需重新登录该账号', 'Upstream rejected this login — sign in again for this account')}`
                                  : `${t('剩余', 'TTL')} ${fmtDuration(a.remainingMs, en)}`)
                                : '',
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                          {hasDual && pluginFor && (
                            <div className="mt-1 text-[11.5px]" style={{ color: 'var(--info)' }}>
                              {t('独立插件凭据 · ', 'Independent plugin OAuth · ')}
                              {pluginFor.nickname || pluginFor.uid.slice(0, 8)}
                              {pluginHealthy ? t(' · 客户端退出不影响此会话', ' · survives desktop sign-out') : t(' · 已过期', ' · expired')}
                            </div>
                          )}
                          {!isPluginOnly && !hasDual && a.authInvalid && (
                            <div className="mt-1 text-[11.5px]" style={{ color: 'var(--warn)' }}>
                              {t(
                                '桌面端点击「退出登录」会由客户端主动吊销服务端会话；点右侧「独立授权」获取独立插件凭据，或使用下方「桌面免吊销换号」。',
                                'Clicking Sign Out in WorkBuddy revokes the server session; click "Add OAuth" for an independent session, or use Safe Desktop Switch below.',
                              )}
                            </div>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-1 shrink-0">
                        {!isEffective && (
                          <button
                            type="button"
                            disabled={acctBusy || !a.usable}
                            onClick={() => void handleSwitchAccount(a)}
                            title={
                              willHotSwitch
                                ? t('通过独立插件凭据热切换，无需重启桥', 'Hot-switch via independent plugin OAuth without restarting the bridge')
                                : ''
                            }
                            className="wb-btn wb-btn-primary wb-btn-sm"
                          >
                            {isDesktopSelectedNotInUse && !willHotSwitch
                              ? t('改用桌面端', 'Use desktop')
                              : willHotSwitch
                                ? t('热切换', 'Hot-switch')
                                : t('切换', 'Switch')}
                          </button>
                        )}
                        {hasDual && pluginFor && !(pluginFor.active && activeSource === 'plugin') && (
                          <button
                            type="button"
                            disabled={acctBusy}
                            onClick={() => void handleUsePluginCred(pluginFor.uid)}
                            className="wb-btn wb-btn-sm"
                          >
                            {t('用插件凭据', 'Use plugin')}
                          </button>
                        )}
                        {!isPluginOnly && !hasDual && (
                          <button
                            type="button"
                            disabled={startingLogin}
                            onClick={() => void handleStartLogin(accountRegion)}
                            title={t(
                              '为该账号添加独立浏览器 OAuth 会话，之后客户端退出登录不会导致桥断线',
                              'Add an independent browser OAuth session so desktop sign-out never revokes bridge access',
                            )}
                            className="wb-btn wb-btn-sm"
                          >
                            <KeyRound className="h-3.5 w-3.5" />
                            {t('独立授权', 'Add OAuth')}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => void handleRename(a)}
                          title={t('改名', 'Rename')}
                          aria-label={t('改名', 'Rename')}
                          className="wb-btn wb-btn-ghost wb-btn-sm px-1.5"
                        >
                          <Edit3 className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => void handleMove(idx, -1)}
                          title={t('上移', 'Move up')}
                          aria-label={t('上移', 'Move up')}
                          className="wb-btn wb-btn-ghost wb-btn-sm px-1.5"
                        >
                          <ArrowUp className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === visibleDesktop.length - 1}
                          onClick={() => void handleMove(idx, 1)}
                          title={t('下移', 'Move down')}
                          aria-label={t('下移', 'Move down')}
                          className="wb-btn wb-btn-ghost wb-btn-sm px-1.5"
                        >
                          <ArrowDown className="h-3.5 w-3.5" />
                        </button>
                        {!isEffective && !a.active && (
                          <button
                            type="button"
                            onClick={() => void handleToggleHidden(a, !a.hidden)}
                            title={a.hidden ? t('恢复', 'Restore') : t('隐藏', 'Hide')}
                            aria-label={a.hidden ? t('恢复', 'Restore') : t('隐藏', 'Hide')}
                            className="wb-btn wb-btn-ghost wb-btn-sm px-1.5"
                          >
                            {a.hidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                          </button>
                        )}
                        {isPluginOnly && a.userId && (
                          <button
                            type="button"
                            onClick={() => void handleLogoutPlugin(a.userId!)}
                            title={t('退出并清除插件凭据', 'Sign out & remove plugin credential')}
                            aria-label={t(`退出 ${title}`, `Sign out ${title}`)}
                            className="wb-btn wb-btn-ghost wb-btn-sm px-1.5"
                            style={{ color: 'var(--fail)' }}
                          >
                            <LogOut className="h-3.5 w-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}

              {/* Plugin-only accounts */}
              {pluginOnlyCreds.map((c) => {
                const eff = c.active && activeSource === 'plugin';
                return (
                  <div
                    key={c.uid}
                    className="rounded-xl p-3.5 flex flex-wrap items-center justify-between gap-2.5"
                    style={{
                      background: eff ? 'var(--primary-soft)' : 'var(--surface-subtle)',
                      border: `1px solid ${eff ? 'var(--primary-border)' : 'var(--border)'}`,
                    }}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-semibold text-[13.5px]" data-i18n-skip="" style={{ color: 'var(--text)' }}>
                          {c.nickname || `UID ${c.uid.slice(0, 8)}…`}
                        </span>
                        <span className="wb-tag wb-tag-info">{t('插件', 'Plugin')}</span>
                        <span className={`wb-tag ${eff ? 'wb-tag-ok' : ''}`}>
                          {eff ? t('使用中', 'In use') : t('未使用', 'Not in use')}
                        </span>
                        {c.enterpriseId && <span className="wb-tag wb-tag-promo">{t('企业版', 'Enterprise')}</span>}
                      </div>
                      <div className="mt-1 text-[11.5px] mono" style={{ color: 'var(--muted)' }}>
                        {[
                          c.region === 'global' ? t('国际版', 'Global') : t('国内版', 'China'),
                          `UID ${c.uid.slice(0, 8)}…`,
                          c.remainingMs != null ? `${t('剩余', 'TTL')} ${fmtDuration(c.remainingMs, en)}` : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {!eff && (
                        <button
                          type="button"
                          disabled={acctBusy}
                          onClick={() => void handleUsePluginCred(c.uid)}
                          className="wb-btn wb-btn-primary wb-btn-sm"
                        >
                          {t('使用', 'Use')}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => void handleLogoutPlugin(c.uid)}
                        className="wb-btn wb-btn-danger wb-btn-sm"
                      >
                        <LogOut className="h-3.5 w-3.5" />
                        {t('退出', 'Sign out')}
                      </button>
                    </div>
                  </div>
                );
              })}

              {/* Archived-only accounts: no live .info in login dir, but still in bridge archive */}
              {archivedRows.length > 0 && (
                <div className="pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                    <span className="text-[12px] font-semibold" style={{ color: 'var(--muted)' }}>
                      {t('已归档（不在登录目录）', 'Archived (not in login directory)')} · {archivedRows.length}
                    </span>
                    <span className="text-[11px]" style={{ color: 'var(--muted)' }}>
                      {t('恢复只写新快照，不覆盖客户端当前登录文件。', 'Restore writes a new snapshot and never overwrites the active login file.')}
                    </span>
                  </div>
                  {archivedRows.map((row) => {
                    const label = row.alias || row.nickname || row.account || row.uid || row.key;
                    return (
                      <div
                        key={`arch:${row.key}`}
                        className="rounded-xl p-3.5 mb-2 flex flex-wrap items-center justify-between gap-2.5"
                        style={{ background: 'var(--surface-subtle)', border: '1px dashed var(--border)' }}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-[13.5px] truncate" data-i18n-skip="" style={{ color: 'var(--text)' }}>
                              {label}
                            </span>
                            <span className="wb-tag">{t('已归档', 'Archived')}</span>
                            {row.expired && (
                              <span className="wb-tag wb-tag-warn" title={t('上次记录的令牌到期时间已过', 'Last seen token expiry is in the past')}>
                                {t('已过期', 'Expired')}
                              </span>
                            )}
                            {row.verified === false && (
                              <span className="wb-tag wb-tag-fail" title={t('当前无法解密校验，仅备份了原始文件', 'Could not decrypt to verify; raw file backed up only')}>
                                {t('未验证', 'Unverified')}
                              </span>
                            )}
                            {row.uid && pluginByUid.has(String(row.uid)) && (
                              <span className="wb-tag wb-tag-info">{t('有插件凭据', 'Plugin credential')}</span>
                            )}
                          </div>
                          <div className="mt-1 text-[11.5px] mono break-words" style={{ color: 'var(--muted)' }}>
                            {[
                              row.account || '',
                              row.domain || '',
                              row.lastSeenAt ? t(`上次见到 ${fmtDateTime(row.lastSeenAt)}`, `Last seen ${fmtDateTime(row.lastSeenAt)}`) : '',
                              row.count ? t(`${row.count} 份存档`, `${row.count} snapshots`) : '',
                            ].filter(Boolean).join(' · ')}
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={archiveBusy}
                            onClick={() => void restoreArchived(row.key, row.latest, label)}
                            className="wb-btn wb-btn-sm"
                          >
                            <RotateCcw className="h-3.5 w-3.5" />
                            {t('恢复', 'Restore')}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </>
          )}
        </div>

        {/* Desktop Safe-Switch Card (preserve previous desktop session without calling logout) */}
        <div id="desktopSafeSwitchBox" className="wb-inset mt-4 p-3.5 space-y-2.5">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <Shield className="h-3.5 w-3.5" style={{ color: 'var(--info)' }} />
                <span className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
                  {t('桌面免吊销换号', 'Safe Desktop Account Switch')}
                </span>
                <span className="wb-tag wb-tag-info">{t('不触发服务端吊销', 'Preserves server session')}</span>
              </div>
              <p className="mt-1 text-[11.5px]" style={{ color: 'var(--muted)' }}>
                {t(
                  'WorkBuddy 桌面端点击「退出登录」会主动向服务端吊销旧会话。这里会先备份当前登录快照、关闭对应版本客户端、移除活动登录文件并重开进入登录页，让旧号继续可用。',
                  'Clicking Sign Out in WorkBuddy revokes the server session. This backs up the active login snapshot, closes that edition, clears the active file, and relaunches directly to sign-in so the previous account remains usable.',
                )}
              </p>
            </div>
            <button
              type="button"
              disabled={safeSwitchLoading || safeSwitchBusy}
              onClick={() => void loadSafeSwitch()}
              title={t('重新检测客户端状态', 'Re-check desktop client status')}
              className="wb-btn wb-btn-ghost wb-btn-sm px-2"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${safeSwitchLoading ? 'animate-spin' : ''}`} />
            </button>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                value={safeEdition}
                ariaLabel={t('选择桌面端版本', 'Select desktop edition')}
                onChange={(v) => {
                  setSafeEditionTouched(true);
                  setSafeEdition(v === 'global' ? 'global' : 'cn');
                }}
                options={[
                  {
                    value: 'cn',
                    label: t('国内版 (CN)', 'China (CN)'),
                    disabled: safeSwitchBusy,
                  },
                  {
                    value: 'global',
                    label: t('国际版 (AI)', 'Global (AI)'),
                    disabled: safeSwitchBusy,
                  },
                ]}
              />
              {(() => {
                const ed = safeSwitchStatus?.editions?.[safeEdition];
                if (!ed) return null;
                return (
                  <span className={`wb-tag ${ed.hasActiveLogin ? 'wb-tag-ok' : ''}`}>
                    {ed.hasActiveLogin
                      ? (ed.running
                        ? t(`已登录 · 运行中 (${ed.runningCount})`, `Signed in · running (${ed.runningCount})`)
                        : t('已登录 · 未运行', 'Signed in · stopped'))
                      : t('当前无活动登录', 'No active login')}
                  </span>
                );
              })()}
            </div>
            <button
              type="button"
              disabled={safeSwitchBusy || !(safeSwitchStatus?.editions?.[safeEdition]?.hasActiveLogin)}
              onClick={() => void handleSafeSwitch()}
              className="wb-btn wb-btn-sm"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {safeSwitchBusy
                ? t('正在准备换号…', 'Preparing switch…')
                : t('准备免吊销换号', 'Prepare safe switch')}
            </button>
          </div>
        </div>

        {/* Smoothly Collapsible Account Snapshot Archive & Recovery */}
        <Collapse open={archiveOpen} unmountOnExit>
          <div className="wb-inset mt-4 p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <div className="text-[13px] font-semibold" style={{ color: 'var(--text)' }}>
                  {t('账号快照存档与恢复', 'Account Snapshot Archive & Recovery')}
                </div>
                <div className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
                  {t('客户端换号覆盖登录文件后，可从存档或插件凭据找回账号，无需重新登录。', 'Recover overwritten desktop accounts from archived snapshots or plugin credentials.')}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button type="button" disabled={archiveBusy} onClick={() => void handleSweepArchive()} className="wb-btn wb-btn-sm">
                  <RefreshCw className={`h-3.5 w-3.5 ${archiveBusy ? 'animate-spin' : ''}`} />
                  {t('立即存档', 'Archive now')}
                </button>
                <button type="button" disabled={archiveBusy} onClick={() => void handleRebuildFromPlugin()} className="wb-btn wb-btn-sm">
                  <RotateCcw className="h-3.5 w-3.5" />
                  {t('从插件重建', 'Rebuild from plugin')}
                </button>
              </div>
            </div>
            {archiveItems === null ? (
              <SkeletonBlock lines={2} />
            ) : archiveError ? (
              <div className="text-[12px] py-2" style={{ color: 'var(--danger, #c0392b)' }}>
                {t('存档读取失败：', 'Archive read failed: ')}{archiveError}
              </div>
            ) : archiveItems.length === 0 ? (
              <div className="text-[12px] py-2" style={{ color: 'var(--muted)' }}>
                {t('暂无已存档快照，点击「立即存档」可保存当前登录目录快照。', 'No archived snapshots yet. Click "Archive now" to snapshot current login files.')}
              </div>
            ) : (
              <div className="space-y-1.5">
                {archiveItems.map((entry) => {
                  const label = entry.nickname || entry.uin || entry.uid || entry.key;
                  return (
                    <div
                      key={entry.key + (entry.latest || '')}
                      className="flex flex-wrap items-center justify-between gap-2 rounded-lg px-3 py-2 text-[12px]"
                      style={{ background: 'var(--surface)', border: '1px solid var(--border-subtle)' }}
                    >
                      <div className="min-w-0">
                        <span className="font-semibold mono" data-i18n-skip="">{label}</span>
                        {entry.expired && (
                          <span className="wb-tag wb-tag-warn ml-1.5">{t('已过期', 'Expired')}</span>
                        )}
                        {entry.verified === false && (
                          <span className="wb-tag wb-tag-fail ml-1.5" title={t('当前无法解密校验，仅备份了原始文件', 'Could not decrypt to verify; raw file backed up only')}>
                            {t('未验证', 'Unverified')}
                          </span>
                        )}
                        <span className="ml-2" style={{ color: 'var(--muted)' }}>
                          {[
                            entry.domain,
                            entry.lastSeenAt ? fmtDateTime(entry.lastSeenAt) : '',
                            entry.count ? t(`${entry.count} 份`, `${entry.count} files`) : '',
                          ].filter(Boolean).join(' · ')}
                        </span>
                      </div>
                      <button
                        type="button"
                        disabled={archiveBusy}
                        onClick={() => void restoreArchived(entry.key, entry.latest, label)}
                        className="wb-btn wb-btn-sm"
                      >
                        {t('恢复', 'Restore')}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </Collapse>
      </Panel>

      {/* Right 5 cols: Plugin Browser Login (Equal-Height Grouped Settings Layout) */}
      <Panel
        className="xl:col-span-5"
        title={t('插件登录', 'Plugin sign-in')}
        subtitle={t('浏览器直连授权，不依赖桌面端，可随时切换凭据来源', 'Browser OAuth sign-in without desktop app; switch credential source anytime')}
        icon={<KeyRound className="h-4 w-4" />}
      >
        <div id="pluginLoginBody" className="flex-1 flex flex-col gap-3.5">
          {!pluginLogin ? (
            <SkeletonBlock lines={4} />
          ) : !pluginLogin.ok ? (
            <div className="wb-inset px-3.5 py-3 text-[12.5px]" style={{ color: 'var(--muted)' }}>
              {t('桥未运行，无法读取凭据来源。', 'Bridge is not running; cannot read credential sources.')}
            </div>
          ) : (
            <>
              {/* 1. Grouped Credential Routing & Security Table */}
              <div className="wb-inset overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2.5">
                  <label htmlFor="pluginLoginSource" className="text-[12.5px] font-medium" style={{ color: 'var(--text)' }}>
                    {t('凭据来源', 'Credential source')}
                  </label>
                  {pluginLogin.envPinned ? (
                    <span className="wb-tag wb-tag-warn">
                      {pluginLogin.configured || 'auto'} {t('（由环境变量锁定）', '(pinned by env)')}
                    </span>
                  ) : (
                    <Select
                      id="pluginLoginSource"
                      title={t('凭据来源', 'Credential source')}
                      value={pluginLogin.configured || 'auto'}
                      onChange={(v) => void handleSourceChange(v)}
                      options={[
                        {
                          value: 'auto',
                          label: pluginLogin.desktop?.available
                            ? t('自动（同号独立凭据优先）', 'Auto (independent OAuth first)')
                            : t('自动', 'Auto'),
                        },
                        ...(pluginLogin.desktop?.available || pluginLogin.configured === 'desktop'
                          ? [{ value: 'desktop', label: t('仅桌面端', 'Desktop only') }]
                          : []),
                        { value: 'plugin', label: t('仅插件登录', 'Plugin sign-in only') },
                      ]}
                      menuMinWidth={176}
                    />
                  )}
                </div>

                <div
                  className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-[12px]"
                  style={{ borderTop: '1px solid var(--border-subtle)' }}
                >
                  <span style={{ color: 'var(--muted)' }}>{t('当前实际使用', 'Effective source')}</span>
                  <span className="inline-flex items-center gap-1.5 font-semibold" style={{ color: 'var(--text)' }}>
                    <span
                      className="h-1.5 w-1.5 rounded-full"
                      style={{ background: pluginLogin.effective?.source === 'plugin' ? 'var(--info-dot)' : 'var(--ok-dot)' }}
                    />
                    {pluginLogin.effective?.source === 'plugin' ? t('插件登录', 'Plugin sign-in') : t('桌面端', 'Desktop')}
                  </span>
                </div>

                <div
                  className="flex items-center justify-between gap-2 px-3.5 py-2.5 text-[12px]"
                  style={{ borderTop: '1px solid var(--border-subtle)' }}
                >
                  <span style={{ color: 'var(--muted)' }}>{t('凭据存储', 'Credential store')}</span>
                  <span className="inline-flex items-center gap-1.5 font-medium" style={{ color: 'var(--text-secondary)' }}>
                    <Shield className="h-3.5 w-3.5" style={{ color: pluginLogin.storeMode === 'dpapi' ? 'var(--ok-dot)' : 'var(--warn-dot)' }} />
                    {pluginLogin.storeMode === 'dpapi'
                      ? t('DPAPI 本机加密', 'DPAPI encrypted')
                      : t('仅内存保存', 'Memory only')}
                  </span>
                </div>
              </div>

              {pluginLogin.fallbackReason && (
                <div className="rounded-xl px-3.5 py-2.5 text-[12px]" style={{ background: 'var(--warn-soft)', border: '1px solid var(--warn-border)', color: 'var(--warn)' }}>
                  {t('凭据加密存储不可用，本次登录只保存在内存：', 'Encrypted credential storage unavailable; kept in memory only: ')}
                  {pluginLogin.fallbackReason}
                </div>
              )}
              {pluginLogin.plugin?.error && (
                <div className="rounded-xl px-3.5 py-2.5 text-[12px]" style={{ background: 'var(--fail-soft)', border: '1px solid var(--fail-border)', color: 'var(--fail)' }}>
                  {t('插件凭据读取失败：', 'Could not read plugin credential: ')}
                  {pluginLogin.plugin.error}
                </div>
              )}
              {pluginLogin.configured === 'desktop' && !pluginLogin.desktop?.available && (
                <div className="rounded-xl px-3.5 py-2.5 text-[12px]" style={{ background: 'var(--warn-soft)', border: '1px solid var(--warn-border)', color: 'var(--warn)' }}>
                  {t('桌面端登录态当前不可用；请选择「自动」或改用插件登录。', 'Desktop login unavailable right now. Choose "Auto" or use plugin sign-in.')}
                </div>
              )}

              {/* 2. Browser OAuth Authorization Card */}
              <div className="wb-inset p-3.5 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[12.5px] font-semibold" style={{ color: 'var(--text)' }}>
                      {t('新增浏览器授权', 'Add via browser OAuth')}
                    </div>
                    <div className="text-[11.5px] mt-0.5" style={{ color: 'var(--muted)' }}>
                      {t('选择账号区域并打开浏览器完成一次性授权', 'Pick region and authorize in your browser')}
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Select
                    id="pluginLoginRegion"
                    title={t('登录区域', 'Sign-in region')}
                    value={loginRegion}
                    onChange={(v) => {
                      setRegionTouched(true);
                      setLoginRegion(v === 'global' ? 'global' : 'cn');
                    }}
                    options={[
                      { value: 'cn', label: t('国内版', 'China') },
                      { value: 'global', label: t('国际版', 'Global') },
                    ]}
                    menuMinWidth={128}
                  />
                  <button
                    type="button"
                    disabled={startingLogin}
                    onClick={() => void handleStartLogin()}
                    className="wb-btn wb-btn-accent wb-btn-sm flex-1 min-w-[120px]"
                  >
                    <ExternalLink className="h-3.5 w-3.5" />
                    {startingLogin ? t('正在创建…', 'Creating…') : t('开始登录', 'Sign in')}
                  </button>
                </div>

                {/* Smoothly Collapsible Pending Device Flow Box */}
                <Collapse open={Boolean(pendingAuth)} unmountOnExit>
                  {pendingAuth && (
                    <div
                      className="mt-1 rounded-xl p-3 space-y-2.5"
                      style={{ background: 'var(--surface)', border: '1px solid var(--primary-border)' }}
                    >
                      <div className="text-[12px] font-medium" style={{ color: 'var(--text)' }}>
                        {t('请在浏览器打开并完成授权（约 10 分钟内有效），本页每 3.5 秒自动检查一次。', 'Open the link below in your browser to authorize (valid ~10m). Checking every 3.5s.')}
                      </div>
                      <a
                        href={pendingAuth.url}
                        target="_blank"
                        rel="noreferrer"
                        className="block mono text-[11px] break-all underline"
                        style={{ color: 'var(--primary-text)' }}
                      >
                        {pendingAuth.url}
                      </a>
                      {pendingAuth.error && (
                        <div className="text-[12px] font-medium" style={{ color: 'var(--fail)' }}>
                          {t('登录未完成：', 'Sign-in not completed: ')}{pendingAuth.error}
                        </div>
                      )}
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={async () => {
                            const ok = await copyToClipboard(pendingAuth.url);
                            if (ok) setMsg(t('授权链接已复制', 'Authorization link copied'), 'good');
                          }}
                          className="wb-btn wb-btn-sm"
                        >
                          <Copy className="h-3.5 w-3.5" />
                          {t('复制链接', 'Copy link')}
                        </button>
                        <button
                          type="button"
                          disabled={checkingAuth}
                          onClick={() => void pollDeviceOnce(pendingAuth.state)}
                          className="wb-btn wb-btn-primary wb-btn-sm"
                        >
                          {checkingAuth ? t('检查中…', 'Checking…') : t('我已完成授权', 'I have authorized')}
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleCancelLogin()}
                          className="wb-btn wb-btn-ghost wb-btn-sm"
                        >
                          {t('取消', 'Cancel')}
                        </button>
                      </div>
                    </div>
                  )}
                </Collapse>
              </div>

              {/* 3. Authorized Plugin Credentials Roster (fills panel with real actionable value!) */}
              <div className="space-y-2">
                <div className="flex items-center justify-between px-0.5">
                  <span className="text-[11.5px] font-semibold uppercase tracking-wider" style={{ color: 'var(--faint)' }}>
                    {t('已授权插件凭据', 'Authorized plugin credentials')}
                  </span>
                  <span className="mono text-[11px]" style={{ color: 'var(--faint)' }}>
                    {pluginCreds.length}
                  </span>
                </div>

                {pluginCreds.length === 0 ? (
                  <div className="wb-inset px-3.5 py-3 text-[12px]" style={{ color: 'var(--muted)' }}>
                    {t('暂无已保存的插件凭据。点击上方「开始登录」即可通过浏览器添加。', 'No saved plugin credentials yet. Click "Sign in" above to add one.')}
                  </div>
                ) : (
                  <div className="wb-inset overflow-hidden">
                    {pluginCreds.map((c, idx) => {
                      const eff = c.active && activeSource === 'plugin';
                      const name = c.nickname || `UID ${c.uid.slice(0, 8)}…`;
                      return (
                        <div
                          key={c.uid}
                          className="relative px-3.5 py-2.5 flex items-center justify-between gap-2.5"
                          style={{
                            background: eff ? 'var(--surface-elevated)' : 'transparent',
                          }}
                        >
                          {idx > 0 && (
                            <span
                              aria-hidden="true"
                              className="pointer-events-none absolute left-3.5 right-3.5 top-0 h-px"
                              style={{ background: 'var(--border)' }}
                            />
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span
                                className="h-1.5 w-1.5 rounded-full shrink-0"
                                style={{ background: eff ? 'var(--ok-dot)' : c.expired ? 'var(--fail-dot)' : 'var(--faint)' }}
                              />
                              <span className="text-[12.5px] font-semibold truncate" data-i18n-skip="" style={{ color: 'var(--text)' }}>
                                {name}
                              </span>
                              <span className="wb-tag">{c.region === 'global' ? t('国际版', 'Global') : t('国内版', 'China')}</span>
                              {eff && <span className="wb-tag wb-tag-ok">{t('生效中', 'Active')}</span>}
                            </div>
                            <div className="mt-0.5 mono text-[11px] truncate" style={{ color: 'var(--faint)' }}>
                              UID {c.uid.slice(0, 8)}…
                              {c.remainingMs != null ? ` · ${t('剩余', 'TTL')} ${fmtDuration(c.remainingMs, en)}` : ''}
                            </div>
                          </div>
                          <div className="flex items-center gap-1 shrink-0">
                            {!eff && (
                              <button
                                type="button"
                                disabled={acctBusy}
                                onClick={() => void handleUsePluginCred(c.uid)}
                                className="wb-btn wb-btn-sm"
                              >
                                {t('使用', 'Use')}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => void handleLogoutPlugin(c.uid)}
                              title={t('退出并清除凭据', 'Sign out & remove credential')}
                              aria-label={t(`退出 ${name}`, `Sign out ${name}`)}
                              className="wb-btn wb-btn-ghost wb-btn-sm px-2"
                              style={{ color: 'var(--fail)' }}
                            >
                              <LogOut className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </Panel>
    </div>
  );
};
