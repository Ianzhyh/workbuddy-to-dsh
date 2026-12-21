import React, { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, ChevronDown, ChevronUp, Coins, RefreshCw } from 'lucide-react';
import { useConsole } from '../../context/ConsoleContext';
import {
  fmtClock,
  fmtQuotaDay,
  fmtQuotaRelative,
  groupQuotaPackages,
  lsGet,
  lsSet,
  quotaDaysUntil,
  quotaExpiringInfo,
  quotaPct,
  quotaQty,
  quotaTone,
} from '../../lib/api';
import type { QuotaBatch, QuotaPackageGroup } from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import type { QuotaPackage } from '../../types/api';
import { Collapse } from '../ui/Collapse';
import { scrollToPageSection } from '../ui/PageContents';
import { EmptyState, Panel, SkeletonBlock } from '../ui/Panel';

function toneFillColor(tone: 'bad' | 'warn' | 'ok' | 'empty'): string {
  if (tone === 'ok') return 'var(--ok-dot)';
  if (tone === 'warn') return 'var(--warn-dot)';
  if (tone === 'bad') return 'var(--fail-dot)';
  return 'var(--faint)';
}

function expiryTextColor(days: number | null, remain: number): string {
  if (remain <= 0 || days === null) return 'var(--muted)';
  if (days <= 1) return 'var(--fail)';
  if (days <= 3) return 'var(--warn)';
  return 'var(--muted)';
}

export interface QuotaPackageGroupListProps {
  packages: QuotaPackage[];
  compact?: boolean;
  emptyText?: string;
}

/**
 * Reusable grouped credit-package breakdown (shared by Overview QuotaBreakdownPanel and per-account rows).
 */
export const QuotaPackageGroupList: React.FC<QuotaPackageGroupListProps> = ({
  packages,
  compact = false,
  emptyText,
}) => {
  const { en, t, tu } = useI18n();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const groups = useMemo(() => groupQuotaPackages(packages), [packages]);

  const formatExpiryWords = (ms: number, monthly: boolean): { text: string; days: number | null } => {
    const dayStr = fmtQuotaDay(ms);
    const days = quotaDaysUntil(ms);
    const rel = fmtQuotaRelative(days, en);
    if (dayStr && rel) {
      return {
        text: `${monthly ? t('月度 · ', 'Monthly · ') : ''}${t(`到期 ${dayStr} (${rel})`, `Exp ${dayStr} (${rel})`)}`,
        days,
      };
    }
    if (dayStr) {
      return {
        text: `${monthly ? t('月度 · ', 'Monthly · ') : ''}${t(`到期 ${dayStr}`, `Exp ${dayStr}`)}`,
        days,
      };
    }
    return {
      text: monthly ? t('月度周期重置', 'Monthly cycle') : t('无到期信息', 'No expiry info'),
      days: null,
    };
  };

  if (groups.length === 0) {
    return (
      <div className="text-[12px] py-1" style={{ color: 'var(--muted)' }}>
        {emptyText || t('当前无拆分套餐明细', 'No package breakdown available')}
      </div>
    );
  }

  const toggleGroup = (key: string) => {
    setExpanded((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const renderGroupCard = (g: QuotaPackageGroup) => {
    const pct = Math.round(quotaPct(g.remain, g.size));
    const tone = g.remain <= 0 ? 'empty' : quotaTone(g.remain, g.size);
    const isMulti = g.count > 1;
    const isOpen = !!expanded[g.key];
    const nearestMs = g.nearest?.ms || 0;
    const days = quotaDaysUntil(nearestMs);
    const expColor = expiryTextColor(days, g.remain);
    const expiringInGroup = g.monthly
      ? 0
      : g.expiries.reduce((sum, b) => {
          if (b.remain <= 0) return sum;
          const bd = quotaDaysUntil(b.ms);
          return bd !== null && bd >= 0 && bd <= 3 ? sum + b.remain : sum;
        }, 0);

    let metaText = '';
    if (isMulti) {
      const dayStr = fmtQuotaDay(nearestMs);
      const rel = fmtQuotaRelative(days, en);
      const nextPart = dayStr
        ? (rel
          ? t(`最近到期 ${dayStr} (${rel})`, `Next exp ${dayStr} (${rel})`)
          : t(`最近到期 ${dayStr}`, `Next exp ${dayStr}`))
        : t('无到期信息', 'No expiry info');
      metaText = `${g.monthly ? `${t('月度', 'Monthly')} · ` : ''}${t(`${g.count} 笔`, `${g.count} batches`)} · ${nextPart}`;
      if (expiringInGroup > 0) {
        metaText += t(` · ${quotaQty(expiringInGroup, en)} 分 3 日内到期`, ` · ${quotaQty(expiringInGroup, en)} exp <=3d`);
      }
    } else {
      metaText = formatExpiryWords(nearestMs, g.monthly).text;
    }

    return (
      <div
        key={g.key}
        data-testid="quota-group"
        className={compact ? 'rounded-lg px-3 py-2' : 'rounded-xl px-3.5 py-3'}
        style={{
          background: compact ? 'var(--surface)' : 'var(--surface-subtle)',
          border: '1px solid var(--border)',
        }}
      >
        <div className="flex items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span
              className={compact ? 'text-[12.5px] font-medium' : 'text-[13px] font-semibold'}
              style={{ color: g.remain <= 0 ? 'var(--muted)' : 'var(--text)' }}
            >
              {tu(g.name) || t('积分包', 'Credit pack')}
            </span>
            {isMulti && (
              <span className="wb-tag mono" style={{ height: 18, fontSize: 10.5 }}>
                ×{g.count}
              </span>
            )}
            {g.monthly && g.remain > 0 && (
              <span className="wb-tag wb-tag-info" style={{ height: 18, fontSize: 10.5 }}>
                {t('月度', 'Monthly')}
              </span>
            )}
            {!g.monthly && g.remain > 0 && expiringInGroup > 0 && (
              <span
                className="wb-tag wb-tag-warn"
                style={{ height: 18, fontSize: 10.5 }}
                title={t('该批次将于 3 天内到期，开启多号协同时优先消耗', 'Expires within 3 days — prioritized for draining first when collaborative pool is enabled')}
              >
                {t('优先消耗', 'Priority drain')}
              </span>
            )}
          </div>
          <span
            className="mono tabular-nums text-[12px] font-semibold shrink-0"
            style={{ color: g.remain <= 0 ? 'var(--muted)' : 'var(--text)' }}
          >
            {quotaQty(g.remain, en)} / {quotaQty(g.size, en)}
          </span>
        </div>

        <div
          className="h-1.5 w-full rounded-full overflow-hidden mt-2"
          style={{ background: compact ? 'var(--surface-subtle)' : 'var(--surface-muted)' }}
        >
          <div
            className="h-full rounded-full transition-[width] duration-300"
            style={{
              width: `${pct}%`,
              background: toneFillColor(tone),
            }}
          />
        </div>

        <div className="flex items-center justify-between gap-2 mt-1.5 min-h-[20px]">
          <div className="flex items-center gap-1.5 min-w-0 text-[11.5px]" style={{ color: expColor }}>
            <span
              className="inline-block h-1.5 w-1.5 rounded-full shrink-0"
              style={{ background: toneFillColor(tone) }}
            />
            <span className="truncate">{metaText}</span>
          </div>
          {isMulti && (
            <button
              type="button"
              data-testid="quota-toggle-batches"
              onClick={() => toggleGroup(g.key)}
              aria-expanded={isOpen}
              className="wb-btn wb-btn-sm wb-btn-ghost shrink-0"
              style={{ height: 22, padding: '0 8px', fontSize: 11 }}
            >
              {isOpen ? t('收起 ▴', 'Hide ▴') : t('查看全部 ▾', 'Show all ▾')}
            </button>
          )}
        </div>

        {isMulti && (
          <Collapse open={isOpen} unmountOnExit>
            <div
              data-testid="quota-batch-list"
              className="mt-2 pt-2 flex flex-col gap-1.5 border-t"
              style={{ borderColor: 'var(--border-subtle)' }}
            >
              {g.expiries.map((b: QuotaBatch, idx: number) => {
                const bTone = b.remain <= 0 ? 'empty' : quotaTone(b.remain, b.size);
                const bExp = formatExpiryWords(b.ms, g.monthly);
                const bColor = expiryTextColor(bExp.days, b.remain);
                return (
                  <div
                    key={`${g.key}:${idx}`}
                    className="flex items-center justify-between gap-2 text-[11.5px] px-2 py-1 rounded-md"
                    style={{ background: compact ? 'var(--surface-subtle)' : 'var(--surface)' }}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span
                        className="inline-block h-1.5 w-1.5 rounded-full shrink-0"
                        style={{ background: toneFillColor(bTone) }}
                      />
                      <span className="mono text-[10.5px]" style={{ color: 'var(--faint)' }}>
                        #{idx + 1}
                      </span>
                      {b.count > 1 && (
                        <span className="mono text-[10.5px]" style={{ color: 'var(--muted)' }}>
                          ×{b.count}
                        </span>
                      )}
                      <span className="truncate" style={{ color: bColor }}>
                        {bExp.text}
                      </span>
                    </div>
                    <span
                      className="mono tabular-nums shrink-0"
                      style={{ color: b.remain <= 0 ? 'var(--muted)' : 'var(--text-secondary)' }}
                    >
                      {quotaQty(b.remain, en)} / {quotaQty(b.size, en)}
                    </span>
                  </div>
                );
              })}
            </div>
          </Collapse>
        )}
      </div>
    );
  };

  return (
    <div
      data-testid="quota-groups"
      className={
        compact || groups.length === 1
          ? 'grid grid-cols-1 gap-2'
          : 'grid grid-cols-1 lg:grid-cols-2 gap-3'
      }
    >
      {groups.map(renderGroupCard)}
    </div>
  );
};

export const QuotaBreakdownPanel: React.FC = () => {
  const {
    overview,
    overviewStamp,
    quotaRefreshing,
    quotaExpandTick,
    refreshQuota,
  } = useConsole();
  const { en, t } = useI18n();
  const [open, setOpen] = useState<boolean>(() => lsGet('wb.quotaOpen') !== '0');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (quotaExpandTick > 0) setOpen(true);
  }, [quotaExpandTick]);

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const b = overview?.bridge;
  const q = overview?.quota || null;
  const unlimited = q?.unlimited === true || (q != null && Number(q.total) < 0);
  const pkgs = useMemo(() => (Array.isArray(q?.packages) ? q.packages : []), [q?.packages]);
  const groups = useMemo(() => groupQuotaPackages(pkgs), [pkgs]);
  const expiring = useMemo(() => quotaExpiringInfo(q, 7, nowMs), [q, nowMs]);

  const activeUid = String(b?.auth?.userId || '');
  const ownerNote = (() => {
    if (!q?.account) return '';
    const shortId = q.account.length > 8 ? `${q.account.slice(0, 8)}…` : q.account;
    if (activeUid && q.account === activeUid) {
      return t(`归属账号 ${shortId}（与桥一致）`, `Account ${shortId} (matches bridge)`);
    }
    return t(`归属账号 ${shortId}`, `Account ${shortId}`);
  })();

  const updatedAge = (() => {
    if (!q?.quotaAt) return '';
    const diff = Math.max(0, nowMs - q.quotaAt);
    if (diff < 60_000) return t('刚刚', 'just now');
    if (diff < 3_600_000) return t(`${Math.floor(diff / 60_000)} 分钟前`, `${Math.floor(diff / 60_000)}m ago`);
    return fmtClock(q.quotaAt);
  })();

  const subtitle = (() => {
    if (!overview) return t('正在读取积分来源…', 'Loading credit sources…');
    if (!q) return t('暂未取得积分明细，请确认桥已启动后点击刷新', 'No credit data yet; ensure the bridge is running and click Refresh');
    if (unlimited) {
      return [t('不限量权益账号', 'Unlimited credit account'), ownerNote].filter(Boolean).join(' · ');
    }
    const base = groups.length
      ? (pkgs.length > groups.length
        ? t(`${groups.length} 组套餐（共 ${pkgs.length} 笔）`, `${groups.length} groups (${pkgs.length} batches)`)
        : t(`${groups.length} 组套餐`, `${groups.length} package groups`))
      : t('无套餐拆分条目', 'No itemized packages');
    return [
      base,
      updatedAge ? t(`更新于 ${updatedAge}`, `updated ${updatedAge}`) : '',
      ownerNote,
    ]
      .filter(Boolean)
      .join(' · ');
  })();

  const toggleOpen = () => {
    setOpen((prev) => {
      const next = !prev;
      lsSet('wb.quotaOpen', next ? '1' : '0');
      return next;
    });
  };

  return (
    <Panel
      id="sec-quota"
      section="quota"
      icon={<Coins className="h-4 w-4" />}
      title={t('积分来源与套餐明细', 'Credit Sources & Packages')}
      subtitle={subtitle}
      helpText={t(
        '按套餐名称聚合同类权益并按最近到期时间排序；同一名称有多笔到期时可展开查看每笔余额与截止日，与插件面板口径完全一致。',
        'Groups packages by name and sorts by nearest expiry. Expand multi-batch groups to inspect individual expiries — matching the DSH plugin card.',
      )}
      stamp={overviewStamp || undefined}
      actions={
        <>
          {q && (
            <span className="wb-tag wb-tag-warn mono tabular-nums">
              <Coins className="h-3 w-3" />
              {unlimited ? '∞' : quotaQty(Number(q.total) || 0, en)}
            </span>
          )}
          <button
            type="button"
            data-testid="quota-refresh-btn"
            disabled={!b?.running || quotaRefreshing}
            onClick={() => void refreshQuota()}
            className="wb-btn wb-btn-sm"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${quotaRefreshing ? 'animate-spin' : ''}`} />
            {quotaRefreshing ? t('刷新中…', 'Refreshing…') : t('刷新积分', 'Refresh')}
          </button>
          <button
            type="button"
            onClick={() => scrollToPageSection('sec-usage')}
            className="wb-btn wb-btn-sm wb-btn-ghost"
          >
            {t('看用量', 'Usage')}
          </button>
          <button
            type="button"
            data-testid="quota-panel-toggle"
            onClick={toggleOpen}
            aria-expanded={open}
            aria-label={open ? t('收起明细', 'Collapse breakdown') : t('展开明细', 'Expand breakdown')}
            className="wb-btn wb-btn-sm wb-btn-ghost"
          >
            {open ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
            {open ? t('收起', 'Hide') : t('展开', 'Show')}
          </button>
        </>
      }
    >
      <Collapse open={open} unmountOnExit={false}>
        {!overview ? (
          <SkeletonBlock lines={3} />
        ) : !q ? (
          <EmptyState
            title={t('尚未取得积分余额', 'No credit info yet')}
            description={t('桥启动并完成一次凭据检查后会自动拉取各套餐余额；也可点击右上角「刷新积分」。', 'Credit packages populate once the bridge starts, or click Refresh above.')}
          />
        ) : unlimited ? (
          <div
            className="rounded-xl px-4 py-3 text-[12.5px]"
            style={{ background: 'var(--surface-subtle)', border: '1px solid var(--border)', color: 'var(--text-secondary)' }}
          >
            {t('当前账号为不限量权益，无配额包上限限制。', 'This account has an unlimited credit plan with no fixed package cap.')}
          </div>
        ) : (
          <div className="flex flex-col gap-3">
            {expiring && (
              <div
                data-testid="quota-expiring-banner"
                className="flex items-center gap-2 rounded-xl px-3.5 py-2.5 text-[12px]"
                style={{
                  background: expiring.days <= 1 ? 'var(--fail-soft)' : 'var(--warn-soft)',
                  border: `1px solid ${expiring.days <= 1 ? 'var(--fail-border)' : 'var(--warn-border)'}`,
                  color: expiring.days <= 1 ? 'var(--fail)' : 'var(--warn)',
                }}
              >
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  {expiring.days === 0
                    ? t(
                        `临期提醒：${quotaQty(expiring.remain, en)} 积分将在今天（${expiring.dateStr}）过期，请优先使用。`,
                        `Expiring soon: ${quotaQty(expiring.remain, en)} credits expire today (${expiring.dateStr}). Use them first.`,
                      )
                    : expiring.days === 1
                      ? t(
                          `临期提醒：${quotaQty(expiring.remain, en)} 积分将在明天（${expiring.dateStr}）过期，请优先使用。`,
                          `Expiring soon: ${quotaQty(expiring.remain, en)} credits expire tomorrow (${expiring.dateStr}).`,
                        )
                      : t(
                          `临期提醒：${quotaQty(expiring.remain, en)} 积分将在 ${expiring.days} 天后（${expiring.dateStr}）过期，请优先使用。`,
                          `Expiring soon: ${quotaQty(expiring.remain, en)} credits expire in ${expiring.days}d (${expiring.dateStr}).`,
                        )}
                </span>
              </div>
            )}
            <QuotaPackageGroupList packages={pkgs} />
          </div>
        )}
      </Collapse>
    </Panel>
  );
};
