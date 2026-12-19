import React, { useCallback, useEffect, useState } from 'react';
import { ArrowDownToLine, BellRing, CheckCircle2, ExternalLink, GitCommitHorizontal, Loader2, X } from 'lucide-react';
import { api } from '../lib/api';
import { useI18n } from '../lib/i18n';
import {
  UPSTREAM_NOTIFY_EVENT,
  applyUpstreamUpdate,
  formatUpstreamDate,
  getUpstreamNotify,
  type UpstreamStatus,
} from '../lib/upstream';

const SESSION_KEY = 'wb-upstream-dismissed-sha';

function readDismissed(): string {
  try {
    return sessionStorage.getItem(SESSION_KEY) || '';
  } catch {
    return '';
  }
}

function writeDismissed(sha: string): void {
  try {
    sessionStorage.setItem(SESSION_KEY, sha);
  } catch {
    /* 存储不可用时忽略 */
  }
}

/**
 * 上游新提交提醒弹窗（React 版，替换 PR #38 的独立 upstream-modal.js）。
 *
 * 为什么改成 React：独立脚本自带一套写死的深色/橙色样式，和现在控制台的主题令牌、
 * 浅色/深色/强调色、中英双语都对不上；挪进 React 后直接复用 Dialog 的遮罩与
 * .wb-popover 卡片风格，并且能在「设置」里用开关控制要不要提醒。
 *
 * 行为：
 *   - 设置里「发现新提交时弹窗提醒」关闭后不轮询、不弹（托盘「检测更新」不受影响）；
 *   - 打开 2.5 秒后查一次，之后每 60 秒复查；同一会话点过「稍后再说 / 查看提交」的
 *     同一 sha 不再弹；
 *   - 「一键更新」在服务端后台 git 快进拉取并自动重启控制台，成功后刷新页面；
 *     不再是只能跳 GitHub。
 */
export const UpstreamUpdateModal: React.FC = () => {
  const { t, en } = useI18n();
  const [notify, setNotify] = useState(getUpstreamNotify);
  const [info, setInfo] = useState<UpstreamStatus | null>(null);
  const [updating, setUpdating] = useState(false);
  const [updateState, setUpdateState] = useState<{ tone: 'good' | 'err'; text: string } | null>(null);

  const check = useCallback(async () => {
    if (!getUpstreamNotify()) return;
    const r = await api<UpstreamStatus>('/api/upstream-commits', { timeoutMs: 5000 });
    if (!r._httpOk || !r.ok || !r.hasUpdate || !r.commit) return;
    const sha = r.commit.sha || '';
    if (!sha || readDismissed() === sha) return;
    setInfo({
      ok: true,
      hasUpdate: true,
      checkedAt: r.checkedAt || null,
      error: null,
      commit: r.commit,
      disclaimer: r.disclaimer || '',
      autoUpdate: r.autoUpdate,
    });
    setUpdateState(null);
  }, []);

  // 设置页开关变化 / 其它标签页改动 → 同步是否提醒
  useEffect(() => {
    const sync = () => setNotify(getUpstreamNotify());
    window.addEventListener(UPSTREAM_NOTIFY_EVENT, sync);
    window.addEventListener('storage', sync);
    return () => {
      window.removeEventListener(UPSTREAM_NOTIFY_EVENT, sync);
      window.removeEventListener('storage', sync);
    };
  }, []);

  useEffect(() => {
    if (!notify) {
      setInfo(null);
      return undefined;
    }
    const first = window.setTimeout(() => { void check(); }, 2500);
    const timer = window.setInterval(() => { void check(); }, 60_000);
    return () => {
      window.clearTimeout(first);
      window.clearInterval(timer);
    };
  }, [notify, check]);

  // Esc 关闭（更新进行中不允许误关）
  useEffect(() => {
    if (!info) return undefined;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !updating) {
        writeDismissed(info.commit?.sha || '');
        setInfo(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [info, updating]);

  if (!info?.commit) return null;
  const c = info.commit;
  const sha = (c.sha || '').slice(0, 8);
  const canUpdate = info.autoUpdate ? info.autoUpdate.supported !== false : false;

  const dismiss = () => {
    writeDismissed(c.sha || '');
    setInfo(null);
  };

  const openCommit = () => {
    writeDismissed(c.sha || '');
    if (c.url) window.open(c.url, '_blank', 'noopener,noreferrer');
    setInfo(null);
  };

  const doUpdate = async () => {
    setUpdating(true);
    setUpdateState(null);
    try {
      const r = await applyUpstreamUpdate();
      if (!r.ok) {
        setUpdateState({ tone: 'err', text: t(`更新失败：${r.error || '未知原因'}`, `Update failed: ${r.error || 'unknown error'}`) });
        return;
      }
      if (r.upToDate) {
        setUpdateState({ tone: 'good', text: t('已经是最新版本。', 'Already up to date.') });
        writeDismissed(c.sha || '');
        return;
      }
      const shortSha = (r.to || '').slice(0, 8);
      if (r.restarted) {
        setUpdateState({
          tone: 'good',
          text: t(`已更新到 ${shortSha}，控制台已重启，页面即将刷新…`, `Updated to ${shortSha}; console restarted, reloading…`),
        });
        window.setTimeout(() => { window.location.reload(); }, 1200);
      } else {
        setUpdateState({
          tone: 'good',
          text: t(`已更新到 ${shortSha}，但控制台重启超时，请手动刷新页面。`, `Updated to ${shortSha}, but console restart timed out; refresh the page manually.`),
        });
      }
    } finally {
      setUpdating(false);
    }
  };

  return (
    <div
      className="fixed inset-0 flex items-center justify-center p-4 wb-backdrop-in"
      role="dialog"
      aria-modal="true"
      aria-labelledby="wb-upstream-title"
      style={{
        zIndex: 'var(--z-modal)',
        background: 'rgba(0, 0, 0, 0.44)',
        backdropFilter: 'blur(8px)',
        WebkitBackdropFilter: 'blur(8px)',
      }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !updating) dismiss();
      }}
    >
      <div className="wb-popover w-full max-w-md rounded-2xl p-5 wb-modal-in">
        <div className="flex items-start gap-3">
          <div
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl"
            style={{ background: 'var(--primary-soft)', color: 'var(--primary-text)', border: '1px solid var(--primary-border)' }}
          >
            <BellRing className="h-4 w-4" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id="wb-upstream-title" className="text-[15px] font-semibold tracking-[-0.015em]" style={{ color: 'var(--text)' }}>
                {t('发现新的提交', 'New upstream commits')}
              </h2>
              <span
                className="rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                style={{ background: 'var(--primary-soft)', color: 'var(--primary-text)', border: '1px solid var(--primary-border)' }}
              >
                {t('非强制提醒', 'Optional notice')}
              </span>
            </div>
            <p className="mt-0.5 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
              {t('仓库 main 有新提交，可一键在后台更新并自动重启，也可以先看提交内容。', 'main has new commits. Update in the background with auto-restart, or review the commit first.')}
            </p>
          </div>
          <button
            type="button"
            aria-label={t('关闭', 'Close')}
            title={t('关闭', 'Close')}
            disabled={updating}
            onClick={dismiss}
            className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg transition-colors cursor-pointer disabled:opacity-40"
            style={{ color: 'var(--muted)' }}
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="wb-inset mt-4 rounded-xl p-3.5">
          <div className="mono flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px]" style={{ color: 'var(--muted)' }}>
            <GitCommitHorizontal className="h-3.5 w-3.5" />
            {sha && <span style={{ color: 'var(--text-secondary)' }}>{sha}</span>}
            {c.date && <span>{formatUpstreamDate(c.date, en)}</span>}
          </div>
          <div className="mt-1.5 break-words text-[13px] leading-relaxed" style={{ color: 'var(--text)' }}>
            {c.message}
          </div>
        </div>

        {info.disclaimer && (
          <div
            className="mt-3 rounded-xl px-3.5 py-2.5 text-[12px] leading-relaxed"
            style={{
              background: 'var(--primary-soft)',
              color: 'var(--text-secondary)',
            }}
          >
            {t(
              '仅反映仓库变化，不代表本地功能落后——本地版本含自定义修改，请按需更新。',
              'Reflects repository changes only; your local copy may include customizations — update at your discretion.',
            )}
          </div>
        )}

        {!canUpdate && info.autoUpdate?.reason && (
          <div className="mt-3 text-[12px] leading-snug" style={{ color: 'var(--muted)' }}>
            {t(`无法一键更新：${info.autoUpdate.reason}`, `Auto-update unavailable: ${info.autoUpdate.reason}`)}
          </div>
        )}

        {updateState && (
          <div
            className="mt-3 flex items-start gap-1.5 text-[12px] leading-snug"
            style={{ color: updateState.tone === 'err' ? 'var(--fail)' : 'var(--ok, var(--primary-text))' }}
          >
            {updateState.tone === 'good' && <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
            <span className="break-words">{updateState.text}</span>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-end gap-2">
          <button type="button" className="wb-btn wb-btn-ghost wb-btn-sm" disabled={updating} onClick={dismiss}>
            {t('稍后再说', 'Later')}
          </button>
          <button type="button" className="wb-btn wb-btn-sm" disabled={updating} onClick={openCommit}>
            <ExternalLink className="h-3.5 w-3.5" />
            {t('查看提交', 'View commit')}
          </button>
          <button
            type="button"
            className="wb-btn wb-btn-primary wb-btn-sm"
            disabled={updating || !canUpdate}
            title={!canUpdate ? info.autoUpdate?.reason : undefined}
            onClick={() => void doUpdate()}
          >
            {updating ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ArrowDownToLine className="h-3.5 w-3.5" />}
            {updating ? t('正在后台更新…', 'Updating…') : t('一键更新', 'Update now')}
          </button>
        </div>
        {updating && (
          <div className="mt-2 text-right text-[11.5px]" style={{ color: 'var(--muted)' }}>
            {t('正在后台拉取最新代码并重启服务，请稍候（不会关闭页面）。', 'Pulling the latest code in the background and restarting services…')}
          </div>
        )}
      </div>
    </div>
  );
};
