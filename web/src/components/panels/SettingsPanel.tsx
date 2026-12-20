import React, { useCallback, useEffect, useState } from 'react';
import {
  ArrowDownToLine,
  BellRing,
  CheckCircle2,
  ExternalLink,
  GitCommitHorizontal,
  History,
  Loader2,
  Power,
  RefreshCw,
  RotateCcw,
  Settings,
} from 'lucide-react';
import { useConsole } from '../../context/ConsoleContext';
import { api } from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import {
  UPDATE_STAGE_LABELS,
  UPSTREAM_COMMIT_LIMIT,
  applyUpstreamRollback,
  applyUpstreamUpdate,
  fetchUpdateStatus,
  fetchUpstreamPreview,
  formatUpstreamDate,
  getUpstreamNotify,
  previewCommitsAsUpstream,
  setUpstreamNotify,
  syncUpstreamNotifyFromServer,
  type UpdateHistoryEntry,
  type UpdateJob,
  type UpstreamPreview,
  type UpstreamStatus,
} from '../../lib/upstream';
import { useDialog } from '../ui/Dialog';
import { Panel } from '../ui/Panel';
import { Switch } from '../ui/Switch';

interface AutostartState {
  supported: boolean;
  enabled: boolean;
  loading: boolean;
  busy: boolean;
}

/**
 * 设置板块：
 *   - 上游更新：是否弹窗提醒（默认开）、立即检查、查看提交、一键后台更新；
 *   - Windows 托盘与开机自启动：开关直接读写 HKCU Run（与托盘右键菜单同一值）。
 */
export const SettingsPanel: React.FC = () => {
  const { t, en } = useI18n();
  const { setMsg } = useConsole();
  const { confirm } = useDialog();

  const [notify, setNotify] = useState(getUpstreamNotify);
  const [status, setStatus] = useState<UpstreamStatus | null>(null);
  const [statusLoading, setStatusLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [job, setJob] = useState<UpdateJob | null>(null);
  const [preview, setPreview] = useState<UpstreamPreview | null>(null);
  const [history, setHistory] = useState<UpdateHistoryEntry[]>([]);
  const [updateNote, setUpdateNote] = useState<{ tone: 'good' | 'err'; text: string } | null>(null);
  const [autostart, setAutostart] = useState<AutostartState>({ supported: true, enabled: false, loading: true, busy: false });

  const loadPreview = useCallback(async () => {
    try {
      const p = await fetchUpstreamPreview();
      setPreview(p);
      return p;
    } catch { /* 预览失败不影响检查/更新 */
      return null;
    }
  }, []);

  const loadUpdateState = useCallback(async () => {
    const st = await fetchUpdateStatus();
    if (st.ok) {
      setHistory(st.history);
      if (st.job && st.job.state === 'running') setJob(st.job);
    }
  }, []);

  const loadStatus = useCallback(async () => {
    const r = await api<UpstreamStatus>('/api/upstream-commits', { timeoutMs: 5000 });
    if (r._httpOk) {
      setStatus({
        ok: r.ok !== false,
        hasUpdate: r.hasUpdate === true,
        checkedAt: r.checkedAt || null,
        error: r.error || null,
        commit: r.commit || null,
        commits: Array.isArray(r.commits) ? r.commits : [],
        commitsTruncated: r.commitsTruncated === true,
        disclaimer: r.disclaimer || '',
        autoUpdate: r.autoUpdate,
      });
      if (r.hasUpdate) void loadPreview();
    }
    setStatusLoading(false);
  }, [loadPreview]);

  const loadAutostart = useCallback(async () => {
    const r = await api<{ ok?: boolean; supported?: boolean; enabled?: boolean }>('/api/system/autostart', { timeoutMs: 10_000 });
    setAutostart({
      supported: r._httpOk ? r.supported !== false : false,
      enabled: r._httpOk === true && r.enabled === true,
      loading: false,
      busy: false,
    });
  }, []);

  useEffect(() => {
    void loadStatus();
    void loadAutostart();
    void loadUpdateState();
    void syncUpstreamNotifyFromServer().then((v) => setNotify(v));
  }, [loadStatus, loadAutostart, loadUpdateState]);

  const toggleNotify = (next: boolean) => {
    setNotify(next);
    setUpstreamNotify(next);
    setMsg(
      next
        ? t('已开启上游更新提醒（发现新提交时弹窗）。', 'Upstream update reminders enabled.')
        : t('已关闭上游更新提醒（仍可在此处或托盘里手动检测更新）。', 'Upstream update reminders disabled (manual checks still available).'),
      'good',
    );
  };

  const handleCheck = async () => {
    setChecking(true);
    setUpdateNote(null);
    try {
      const r = await api<UpstreamStatus>('/api/upstream-commits/check', { method: 'POST', timeoutMs: 45_000 });
      if (r._httpOk && r.ok !== false) {
        setStatus({
          ok: true,
          hasUpdate: r.hasUpdate === true,
          checkedAt: r.checkedAt || null,
          error: null,
          commit: r.commit || null,
          commits: Array.isArray(r.commits) ? r.commits : [],
          commitsTruncated: r.commitsTruncated === true,
          disclaimer: r.disclaimer || '',
          autoUpdate: r.autoUpdate,
        });
        const rawCount = Array.isArray(r.commits) && r.commits.length ? r.commits.length : 1;
        const rawLabel = r.commitsTruncated ? `至少 ${rawCount}` : `${rawCount}`;
        const okText = r.hasUpdate
          ? t(`检查完成：上游比本地多 ${rawLabel} 个提交，可按需一键更新。`, `Check finished: upstream is ahead by ${r.commitsTruncated ? 'at least ' : ''}${rawCount} commit(s).`)
          : t('检查完成：当前已是最新版本。', 'Check finished: already up to date.');
        setMsg(
          r.hasUpdate
            ? t('发现上游新提交。', 'New upstream commit found.')
            : t('当前已是最新版本。', 'Already up to date.'),
          'good',
        );
        // 页面里保留一份持久结果，不随 3.2 秒的轻提示一起消失
        setUpdateNote({ tone: 'good', text: okText });
        if (r.hasUpdate) {
          // 预览拿到本地与上游的精确差异后再把持久结果改成更准确的数字
          void loadPreview().then((p) => {
            if (!p?.ok) return;
            if (p.upToDate) {
              setUpdateNote({ tone: 'good', text: t('检查完成：本地已包含上游最新提交（落后 0 个）。', 'Check finished: local already includes the latest upstream commits (0 behind).') });
            } else {
              const n = p.commits?.length || 0;
              setUpdateNote({ tone: 'good', text: t(`检查完成：上游比本地多 ${n} 个提交。`, `Check finished: upstream is ahead by ${n} commit(s).`) });
            }
          });
        } else {
          setPreview(null);
        }
      } else {
        const errText = t('检查更新失败：', 'Update check failed: ') + (r.error || '');
        setMsg(errText, 'err');
        setUpdateNote({ tone: 'err', text: errText });
      }
    } finally {
      setChecking(false);
    }
  };

  const handleUpdate = async (preserveLocal = false) => {
    setUpdating(true);
    setUpdateNote(null);
    setJob(null);
    try {
      const r = await applyUpstreamUpdate((j) => setJob(j), { preserveLocal });
      if (!r.ok) {
        setUpdateNote({ tone: 'err', text: t(`更新失败：${r.error || '未知原因'}`, `Update failed: ${r.error || 'unknown error'}`) });
        return;
      }
      if (r.upToDate) {
        setUpdateNote({ tone: 'good', text: t('已经是最新版本。', 'Already up to date.') });
        void loadStatus();
        return;
      }
      const shortSha = (r.to || '').slice(0, 8);
      const kept = Boolean(r.preserved && (r.preserved.dirty || r.preserved.merged));
      const keptZh = kept ? '（已保留本地修改）' : '';
      const keptEn = kept ? ' (local changes preserved)' : '';
      if (r.restarted) {
        setUpdateNote({
          tone: 'good',
          text: t(`已更新到 ${shortSha}${keptZh}，控制台已重启，页面即将刷新…`, `Updated to ${shortSha}${keptEn}; console restarted, reloading…`),
        });
        window.setTimeout(() => { window.location.reload(); }, 1200);
      } else {
        setUpdateNote({
          tone: 'good',
          text: t(`已更新到 ${shortSha}${keptZh}，但控制台重启超时，请手动刷新页面。`, `Updated to ${shortSha}${keptEn}, but console restart timed out; refresh manually.`),
        });
      }
    } finally {
      setUpdating(false);
      void loadUpdateState();
    }
  };

  /** 本地有未提交改动或本地提交：用户明确确认后才走「保留本地修改并更新」。 */
  const confirmPreserveUpdate = async () => {
    const ok = await confirm(
      t(
        '本地有未提交改动或本地提交。\n\n将先暂存未提交修改（更新后自动恢复），并把上游提交合并进本地分支（保留本地提交历史）；若与上游改动冲突会自动取消并恢复原样。继续？',
        'There are uncommitted changes or local commits.\n\nUncommitted edits are stashed and restored after updating, and upstream commits are merged into the local branch (local history kept). If they conflict, the update is cancelled and everything restored. Continue?',
      ),
      { okText: t('保留并更新', 'Keep & update') },
    );
    if (ok) await handleUpdate(true);
  };

  const handleRollback = async (sha: string) => {
    if (!sha) return;
    const ok = await confirm(
      t(`确定回滚到上一版本（${sha.slice(0, 8)}）？\n\n会恢复该版本的代码并自动重启控制台与桥；当前目录有未提交改动时会被拒绝。`,
        `Roll back to the previous version (${sha.slice(0, 8)})?\n\nThis restores that code and restarts the console + bridge; it will be refused if there are uncommitted changes.`),
      { danger: true, okText: t('回滚', 'Roll back') },
    );
    if (!ok) return;
    setUpdating(true);
    setUpdateNote(null);
    setJob(null);
    try {
      const r = await applyUpstreamRollback(sha, (j) => setJob(j));
      if (!r.ok) {
        setUpdateNote({ tone: 'err', text: t(`回滚失败：${r.error || '未知原因'}`, `Rollback failed: ${r.error || 'unknown error'}`) });
        return;
      }
      const shortSha = (r.to || sha).slice(0, 8);
      if (r.restarted) {
        setUpdateNote({
          tone: 'good',
          text: t(`已回滚到 ${shortSha}，控制台已重启，页面即将刷新…`, `Rolled back to ${shortSha}; console restarted, reloading…`),
        });
        window.setTimeout(() => { window.location.reload(); }, 1200);
      } else {
        setUpdateNote({
          tone: 'good',
          text: t(`已回滚到 ${shortSha}，但控制台重启超时，请手动刷新页面。`, `Rolled back to ${shortSha}, but console restart timed out; refresh manually.`),
        });
      }
    } finally {
      setUpdating(false);
      void loadUpdateState();
    }
  };

  const toggleAutostart = async (next: boolean) => {
    setAutostart((prev) => ({ ...prev, busy: true }));
    try {
      const r = await api<{ ok?: boolean; supported?: boolean; enabled?: boolean; error?: string }>('/api/system/autostart', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
        timeoutMs: 15_000,
      });
      if (r._httpOk && r.ok) {
        setAutostart({ supported: r.supported !== false, enabled: r.enabled === true, loading: false, busy: false });
        setMsg(
          r.enabled
            ? t('已开启开机自动启动：下次登录 Windows 会自动在后台启动控制台和托盘。', 'Start at login enabled: console + tray will start in the background next sign-in.')
            : t('已关闭开机自动启动。', 'Start at login disabled.'),
          'good',
        );
      } else {
        setAutostart((prev) => ({ ...prev, enabled: !next, busy: false }));
        setMsg(t('设置开机自启动失败：', 'Failed to update start-at-login: ') + (r.error || t('未知原因', 'unknown error')), 'err');
      }
    } finally {
      setAutostart((prev) => (prev.busy ? { ...prev, busy: false } : prev));
    }
  };

  const commit = status?.commit;
  const canUpdate = status?.autoUpdate ? status.autoUpdate.supported !== false : false;
  const autoUpdateReason = status?.autoUpdate?.reason || '';
  const lastHistory = history[0] || null;
  const localContainsUpstream = status?.hasUpdate === true && preview?.ok === true && preview.upToDate === true;
  const previewList = previewCommitsAsUpstream(preview);
  const usingPreview = !localContainsUpstream && previewList.length > 0;
  const statusCommits = status?.commits?.length ? status.commits : (status?.commit ? [status.commit] : []);
  const behindCommits = localContainsUpstream ? [] : (usingPreview ? previewList : statusCommits);
  const behindCount = behindCommits.length;
  const behindAtLeast = !localContainsUpstream && !usingPreview && status?.commitsTruncated === true;
  const behindCountZh = behindAtLeast ? `至少 ${behindCount}` : `${behindCount}`;
  const behindCountEn = behindAtLeast ? `at least ${behindCount}` : `${behindCount}`;
  const visibleBehind = behindCommits.slice(0, UPSTREAM_COMMIT_LIMIT);
  const hiddenBehind = Math.max(0, behindCount - visibleBehind.length);
  const canRollback = Boolean(
    lastHistory && lastHistory.status === 'ok' && lastHistory.action !== 'rollback' && lastHistory.from,
  );
  const needsPreserve = preview?.ok === true && preview.upToDate === false
    && (preview.dirty === true || preview.canFastForward === false);

  return (
    <div className="space-y-4">
      <Panel
        id="sec-settings"
        section="settings"
        title={t('上游更新', 'Upstream updates')}
        subtitle={t('检测仓库 main 的新提交；可以只弹窗提醒，也可以一键在后台更新', 'Watch main for new commits — notify or update in the background')}
        icon={<BellRing className="h-4 w-4" />}
      >
        <div className="space-y-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Switch
              id="upstreamNotifySwitch"
              checked={notify}
              onChange={toggleNotify}
              label={t('发现新提交时弹窗提醒', 'Show a popup when new commits arrive')}
              title={t('关闭后控制台不再弹出更新提醒（仍可在这里或托盘里手动检测）', 'When off, the console will not pop up update notices (manual checks still work).')}
            />
            <span className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
              {notify
                ? t('首次只记基准，之后有新提交才提醒', 'Baseline recorded on first run; notify only when new commits appear')
                : t('提醒已关闭', 'Reminders off')}
            </span>
          </div>

          <div className="wb-inset rounded-xl p-3.5">
            {statusLoading ? (
              <div className="text-[12px]" style={{ color: 'var(--muted)' }}>{t('正在读取更新状态…', 'Loading update status…')}</div>
            ) : commit ? (
              <>
                <div className="mono flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]" style={{ color: 'var(--muted)' }}>
                  <span style={{ color: 'var(--text-secondary)' }}>{(commit.sha || '').slice(0, 8)}</span>
                  {commit.date && <span>{formatUpstreamDate(commit.date, en)}</span>}
                  {localContainsUpstream ? (
                    <span>{t('本地已包含上游', 'Upstream included')}</span>
                  ) : status?.hasUpdate ? (
                    <span
                      className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                      style={{ background: 'var(--primary-soft)', color: 'var(--primary-text)', border: '1px solid var(--primary-border)' }}
                    >
                      {t('有新提交', 'Update available')}
                    </span>
                  ) : (
                    <span>{t('已是最新', 'Up to date')}</span>
                  )}
                </div>
                {status?.hasUpdate ? (
                  localContainsUpstream ? (
                    <div className="mt-1.5 break-words text-[13px] leading-relaxed" style={{ color: 'var(--text)' }}>
                      {t(
                        `本地已包含上游最新提交（落后 0 个）；上游最新 ${(commit.sha || '').slice(0, 8)}。`,
                        `Local already includes the latest upstream commit (0 behind): ${(commit.sha || '').slice(0, 8)}.`,
                      )}
                    </div>
                  ) : (
                    <>
                      <div className="mt-1.5 break-words text-[13px] font-medium leading-relaxed" style={{ color: 'var(--text)' }}>
                        {t(`上游比本地多 ${behindCountZh} 个提交（落后 ${behindCountZh} 个）`, `Upstream is ahead by ${behindCountEn} commit(s) (${behindCountEn} behind)`)}
                      </div>
                      {visibleBehind.length > 0 && (
                        <ul className="mt-2 space-y-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                          {visibleBehind.map((item) => {
                            const short = (item.sha || '').slice(0, 7);
                            const row = (
                              <>
                                <span className="mono shrink-0 text-[11px]" style={{ color: 'var(--primary-text)' }}>{short}</span>
                                {item.date && <span className="mono shrink-0 text-[10.5px]" style={{ color: 'var(--muted)' }}>{formatUpstreamDate(item.date, en) || item.date}</span>}
                                <span className="min-w-0 break-words">{item.message || '（无提交说明）'}</span>
                              </>
                            );
                            return (
                              <li key={item.sha || `${short}-${item.message}`} data-upstream-commit className="flex items-start gap-2 leading-snug">
                                {item.url ? (
                                  <a href={item.url} target="_blank" rel="noopener noreferrer" className="flex min-w-0 flex-1 items-start gap-2 hover:underline">{row}</a>
                                ) : (
                                  <div className="flex min-w-0 flex-1 items-start gap-2">{row}</div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      {hiddenBehind > 0 && (
                        <div className="mt-2 text-[11.5px]" style={{ color: 'var(--muted)' }}>
                          {t(
                            `仅显示最近 ${UPSTREAM_COMMIT_LIMIT} 个，还有 ${hiddenBehind} 个未显示（全部差 ${behindCountZh} 个）`,
                            `Showing latest ${UPSTREAM_COMMIT_LIMIT}; ${hiddenBehind} more not listed (${behindCountEn} behind total)`,
                          )}
                        </div>
                      )}
                      {behindAtLeast && hiddenBehind === 0 && (
                        <div className="mt-2 text-[11.5px]" style={{ color: 'var(--muted)' }}>
                          {t('上游只返回最近一页，可能还有更早的新提交。', 'Upstream only returns the latest page; older new commits may exist.')}
                        </div>
                      )}
                    </>
                  )
                ) : (
                  <div className="mt-1.5 break-words text-[13px] leading-relaxed" style={{ color: 'var(--text)' }}>
                    {commit.message}
                  </div>
                )}
                {status?.checkedAt && (
                  <div className="mt-1.5 text-[11px]" style={{ color: 'var(--faint)' }}>
                    {t(`上次检查：${formatUpstreamDate(status.checkedAt, false)}`, `Last checked: ${formatUpstreamDate(status.checkedAt, true)}`)}
                  </div>
                )}
              </>
            ) : (
              <div className="text-[12px]" style={{ color: 'var(--muted)' }}>
                {status?.error
                  ? t(`检查失败：${status.error}`, `Check failed: ${status.error}`)
                  : t('尚未检查过上游提交。', 'Not checked yet.')}
              </div>
            )}
          </div>

          {preview?.ok && !preview.upToDate && (preview.shortstat || preview.dirty || preview.canFastForward === false) && (
            <div className="wb-inset rounded-xl p-3">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px]" style={{ color: 'var(--text-secondary)' }}>
                <GitCommitHorizontal className="h-3.5 w-3.5" />
                <span className="font-medium">
                  {t(`本次将更新 ${preview.commits?.length || behindCount} 个提交`, `${preview.commits?.length || behindCount} commit(s) will be applied`)}
                </span>
                {preview.shortstat && <span style={{ color: 'var(--muted)' }}>{preview.shortstat}</span>}
                {preview.dirty && (
                  <span style={{ color: 'var(--warn)' }}>{t('本地有未提交改动（保留更新会先暂存、更新后恢复）', 'Uncommitted changes (kept: stashed and restored after updating)')}</span>
                )}
                {preview.canFastForward === false && (
                  <span style={{ color: 'var(--warn)' }}>{t('本地分支与上游分叉（保留更新会合并上游提交并保留本地提交）', 'Local branch diverged (kept: upstream merged in, local commits preserved)')}</span>
                )}
              </div>
            </div>
          )}

          {status?.autoUpdate && !status.autoUpdate.supported && (
            <div className="text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
              {t(`无法一键更新：${autoUpdateReason}`, `Auto-update unavailable: ${autoUpdateReason}`)}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            <button type="button" id="settingsCheckUpdateBtn" className="wb-btn wb-btn-sm" disabled={checking || updating} onClick={() => void handleCheck()}>
              {checking ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              {checking ? t('检查中…', 'Checking…') : t('立即检查', 'Check now')}
            </button>
            {commit?.url && (
              <button
                type="button"
                className="wb-btn wb-btn-sm"
                onClick={() => window.open(commit.url, '_blank', 'noopener,noreferrer')}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {t('查看提交', 'View commit')}
              </button>
            )}
            <button
              type="button"
              id="settingsUpdateNowBtn"
              className="wb-btn wb-btn-primary wb-btn-sm"
              disabled={updating || checking || !canUpdate}
              title={!canUpdate
                ? autoUpdateReason
                : needsPreserve
                  ? t('暂存本地未提交修改并合并上游提交（保留本地提交历史）；冲突会自动取消并恢复原样', 'Stash uncommitted edits and merge upstream commits (local history kept); conflicts cancel and restore automatically')
                  : t('在后台拉取最新代码并自动重启控制台与桥（不跳转 GitHub）', 'Pull the latest code in the background and restart console + bridge (no GitHub redirect)')}
              onClick={() => void (needsPreserve ? confirmPreserveUpdate() : handleUpdate(false))}
            >
              {updating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowDownToLine className="h-3.5 w-3.5" />}
              {updating
                ? t('正在后台更新…', 'Updating…')
                : needsPreserve
                  ? t('保留本地修改并更新', 'Keep local changes & update')
                  : t('一键更新', 'Update now')}
            </button>
          </div>

          {updateNote && (
            <div
              id="settingsUpdateNote"
              className="flex items-start gap-1.5 text-[12px] leading-snug"
              style={{ color: updateNote.tone === 'err' ? 'var(--fail)' : 'var(--primary-text)' }}
            >
              {updateNote.tone === 'good' && <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
              <span className="break-words">{updateNote.text}</span>
            </div>
          )}
          {updating && (
            <div>
              <div className="flex items-center justify-between text-[11.5px]" style={{ color: 'var(--muted)' }}>
                <span>
                  {t(
                    UPDATE_STAGE_LABELS[job?.stage || 'preflight']?.zh || '正在后台更新…',
                    UPDATE_STAGE_LABELS[job?.stage || 'preflight']?.en || 'Updating…',
                  )}
                </span>
                <span className="mono">{Math.max(0, Math.min(100, job?.progress ?? 5))}%</span>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full" style={{ background: 'var(--surface-muted)' }}>
                <div
                  className="h-full rounded-full transition-[width] duration-300"
                  style={{ width: `${Math.max(4, Math.min(100, job?.progress ?? 5))}%`, background: 'var(--primary)' }}
                />
              </div>
              <div className="mt-1.5 text-[11.5px]" style={{ color: 'var(--muted)' }}>
                {t('正在后台拉取最新代码并重启服务，请稍候（不会关闭页面）。', 'Pulling the latest code in the background and restarting services…')}
              </div>
            </div>
          )}

          {history.length > 0 && (
            <div className="wb-inset rounded-xl p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>
                  <History className="h-3.5 w-3.5" />
                  {t('更新记录', 'Update history')}
                </div>
                {canRollback && (
                  <button
                    type="button"
                    id="settingsRollbackBtn"
                    className="wb-btn wb-btn-sm"
                    disabled={updating || checking}
                    title={t('回滚到上一次更新前的版本并自动重启（工作区有未提交改动时会被拒绝）', 'Roll back to the version before the last update and restart (refused if there are uncommitted changes)')}
                    onClick={() => void handleRollback(lastHistory?.from || '')}
                  >
                    {updating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RotateCcw className="h-3.5 w-3.5" />}
                    {t(`回滚到 ${(lastHistory?.from || '').slice(0, 8)}`, `Roll back to ${(lastHistory?.from || '').slice(0, 8)}`)}
                  </button>
                )}
              </div>
              <ul className="mt-2 space-y-1.5 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                {history.slice(0, 4).map((entry, idx) => {
                  const statusZh = entry.status === 'ok' ? '已完成'
                    : entry.status === 'rolled-back' ? '已自动回退'
                      : entry.status === 'failed' ? '失败'
                        : '重启中';
                  const statusEn = entry.status === 'ok' ? 'done'
                    : entry.status === 'rolled-back' ? 'auto-rolled back'
                      : entry.status === 'failed' ? 'failed'
                        : 'restarting';
                  const tone = entry.status === 'ok' ? 'var(--primary-text)'
                    : entry.status === 'failed' ? 'var(--fail)'
                      : 'var(--muted)';
                  return (
                    <li key={`${entry.at}-${idx}`} className="flex flex-wrap items-center gap-x-2 gap-y-0.5 leading-snug">
                      <span className="mono text-[11px]" style={{ color: 'var(--faint)' }}>
                        {formatUpstreamDate(entry.at, en)}
                      </span>
                      <span className="mono text-[11px]">
                        {(entry.action === 'rollback' ? '↩ ' : '')}{(entry.from || '').slice(0, 7)}{entry.to && entry.to !== entry.from ? ` → ${entry.to.slice(0, 7)}` : ''}
                      </span>
                      <span style={{ color: tone }}>{t(statusZh, statusEn)}</span>
                      {entry.error && <span className="break-words" style={{ color: 'var(--fail)' }}>{entry.error}</span>}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
        </div>
      </Panel>

      <Panel
        section="settings"
        title={t('Windows 托盘与开机自启动', 'Windows tray & start at login')}
        subtitle={(
          <>
            {t('双击 ', 'Double-click ')}
            <code data-i18n-skip>启动.cmd</code>
            {t(' 以后台托盘模式运行；这里控制是否随 Windows 登录自动启动', ' runs in tray mode; control whether it starts automatically at sign-in')}
          </>
        )}
        icon={<Power className="h-4 w-4" />}
      >
        <div className="space-y-3">
          {autostart.loading ? (
            <div className="text-[12px]" style={{ color: 'var(--muted)' }}>{t('正在读取开机自启动状态…', 'Loading start-at-login status…')}</div>
          ) : !autostart.supported ? (
            <div className="text-[12px]" style={{ color: 'var(--muted)' }}>
              {t('仅 Windows 支持开机自启动与系统托盘。', 'Start at login and the system tray are Windows-only.')}
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Switch
                id="autostartSwitch"
                checked={autostart.enabled}
                disabled={autostart.busy}
                onChange={(next) => void toggleAutostart(next)}
                label={t('开机自动启动', 'Start at login')}
                title={t('登录 Windows 后自动在后台启动控制台和托盘（写入当前用户注册表，无需管理员）', 'Launch console + tray in the background at Windows sign-in (current-user registry, no admin needed)')}
              />
              <span className="text-[11.5px]" style={{ color: 'var(--muted)' }}>
                {autostart.busy
                  ? t('正在保存…', 'Saving…')
                  : autostart.enabled
                    ? t('已开启：登录后自动后台运行', 'On: starts in the background at sign-in')
                    : t('已关闭', 'Off')}
              </span>
            </div>
          )}

          <div className="wb-inset rounded-xl p-3.5 text-[12.5px] leading-relaxed space-y-1.5" style={{ color: 'var(--text-secondary)' }}>
            <div className="flex items-start gap-2">
              <Settings className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: 'var(--muted)' }} />
              <span>
                {t('双击根目录的 ', 'Double-click ')}
                <code data-i18n-skip>启动.cmd</code>
                {t(
                  ' 会在后台静默启动控制台和托盘，并自动打开控制台；托盘图标可能在任务栏右下角「^」隐藏区里。',
                  ' in the repo root: it starts the console + tray silently in the background and opens the console. The tray icon may live under the ^ hidden-icons area.',
                )}
              </span>
            </div>
            <div className="flex items-start gap-2">
              <Power className="mt-0.5 h-3.5 w-3.5 shrink-0" style={{ color: 'var(--muted)' }} />
              <span>
                {t(
                  '托盘图标：双击打开控制台；右键可查看实时日志、检测更新、开关开机自启动、重启或停止服务。这里和托盘菜单里的「开机自动启动」是同一个开关。',
                  'Tray icon: double-click opens the console; right-click offers live log, check for updates, start at login, restart or stop services. This switch and the tray menu share the same registry value.',
                )}
              </span>
            </div>
          </div>
        </div>
      </Panel>
    </div>
  );
};
