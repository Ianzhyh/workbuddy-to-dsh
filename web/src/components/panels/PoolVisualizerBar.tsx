import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { fmtNum } from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import { buildUidColorMap, computePoolVisualSegments, type PoolVisualSegment } from '../../lib/poolPalette';
import type { PoolSummary } from '../../types/api';

export interface PoolVisualizerBarProps {
  pool: PoolSummary;
  variant?: 'hero' | 'accounts';
  hoveredUid?: string | null;
  onHoverUid?: (uid: string | null) => void;
  onSelectUid?: (uid: string, anchorEl: HTMLElement) => void;
}

export const PoolVisualizerBar: React.FC<PoolVisualizerBarProps> = ({
  pool,
  variant = 'accounts',
  hoveredUid: controlledHover,
  onHoverUid,
  onSelectUid,
}) => {
  const { t } = useI18n();
  const [viewMode, setViewMode] = useState<'capacity' | 'share'>('capacity');
  const [localHoverUid, setLocalHoverUid] = useState<string | null>(null);
  const [hoverAnchor, setHoverAnchor] = useState<{ rect: DOMRect; clientX: number } | null>(null);
  const [tipPos, setTipPos] = useState<{ top: number; left: number; visible: boolean }>({
    top: -9999,
    left: -9999,
    visible: false,
  });
  const tipRef = useRef<HTMLDivElement | null>(null);
  const activeHoverRef = useRef<string | null>(null);

  const activeHover = controlledHover !== undefined ? controlledHover : localHoverUid;
  activeHoverRef.current = activeHover;

  const setHover = useCallback((uid: string | null) => {
    setLocalHoverUid(uid);
    if (!uid) {
      setHoverAnchor(null);
      setTipPos((p) => (p.visible ? { ...p, visible: false } : p));
    }
    onHoverUid?.(uid);
  }, [onHoverUid]);

  const colorMap = useMemo(() => buildUidColorMap(pool), [pool]);
  const segments = useMemo(
    () => computePoolVisualSegments(pool, variant === 'hero' ? 'capacity' : viewMode, colorMap),
    [pool, variant, viewMode, colorMap],
  );
  const hoveredSeg = useMemo(
    () => segments.find((s) => s.uid === activeHover) || null,
    [segments, activeHover],
  );

  const resPct = variant === 'hero' || viewMode === 'capacity'
    ? Math.max(0, Math.min(100, Number(pool?.reservedPct) || 0))
    : 0;
  const barHeight = variant === 'hero' ? 'h-[8px]' : 'h-[11px]';

  const handleMouseMoveSeg = (e: React.MouseEvent<HTMLButtonElement>, seg: PoolVisualSegment) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setHoverAnchor({ rect, clientX: e.clientX });
    if (activeHover !== seg.uid) setHover(seg.uid);
  };

  const handleFocusSeg = (e: React.FocusEvent<HTMLButtonElement>, seg: PoolVisualSegment) => {
    const rect = e.currentTarget.getBoundingClientRect();
    setHoverAnchor({ rect, clientX: rect.left + rect.width / 2 });
    if (activeHover !== seg.uid) setHover(seg.uid);
  };

  useLayoutEffect(() => {
    if (!hoveredSeg || !hoverAnchor) {
      setTipPos((p) => (p.visible ? { ...p, visible: false } : p));
      return;
    }
    const el = tipRef.current;
    const tipW = el?.offsetWidth || 180;
    const tipH = el?.offsetHeight || 48;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const gap = 10;
    const rawX = hoverAnchor.clientX;
    const left = Math.max(12, Math.min(rawX - tipW / 2, vw - tipW - 12));
    // Prefer above; flip below if top would collide with sticky header (~60px) or viewport top.
    let top = hoverAnchor.rect.top - tipH - gap;
    if (top < 64 && hoverAnchor.rect.bottom + gap + tipH <= vh - 12) {
      top = hoverAnchor.rect.bottom + gap;
    } else if (top < 12) {
      top = Math.max(12, Math.min(vh - tipH - 12, hoverAnchor.rect.bottom + gap));
    }
    setTipPos({ top, left, visible: true });
  }, [hoveredSeg, hoverAnchor]);

  useEffect(() => {
    const dismiss = () => {
      if (activeHoverRef.current || hoverAnchor) {
        setHover(null);
      }
    };
    window.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    window.addEventListener('blur', dismiss);
    return () => {
      window.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
      window.removeEventListener('blur', dismiss);
    };
  }, [hoverAnchor, setHover]);

  return (
    <div className={variant === 'hero' ? 'relative flex-1 min-w-[160px]' : 'space-y-2.5'}>
      {variant === 'accounts' && (
        <div className="space-y-1.5">
          <div className="text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
            {t(
              '把同区多个账号的积分合起来用：新对话自动分摊给不同账号，3 天内快到期的积分会优先花掉；点下面任意色块或账号胶囊可自定义谁先用、留多少底。',
              'Pools credits across same-region accounts: spreads new chats automatically, drains <=3d expiring packs first; click any segment or pill to customize.',
            )}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-semibold tabular-nums" style={{ color: 'var(--text)' }}>
                {pool.unlimited
                  ? t(`池可分配：${pool.pooledCount} 号 · ∞`, `Pool: ${pool.pooledCount} · ∞`)
                  : viewMode === 'capacity'
                    ? t(
                        `可用总池 ${fmtNum(pool.pooledAllocatable ?? pool.pooledRemain ?? 0)} / ${fmtNum(pool.pooledCapacity ?? pool.pooledRemain ?? 0)}（${pool.allocatablePct ?? pool.pooledPct ?? 0}%）`,
                        `${fmtNum(pool.pooledAllocatable ?? pool.pooledRemain ?? 0)} / ${fmtNum(pool.pooledCapacity ?? pool.pooledRemain ?? 0)} (${pool.allocatablePct ?? pool.pooledPct ?? 0}%)`,
                      )
                    : t(
                        `新对话分配比例（${segments.length} 个共用账号）`,
                        `New chat split (${segments.length} active accounts)`,
                      )}
              </span>
              {Number(pool.pooledReserved || 0) > 0 && viewMode === 'capacity' && (
                <span
                  className="wb-tag"
                  title={t('各号保留底线总和，余量跌破后自动停用该号', 'Total protected reserve floor')}
                >
                  {t(`已保留 ${fmtNum(pool.pooledReserved)}`, `Reserved ${fmtNum(pool.pooledReserved)}`)}
                </span>
              )}
              {Number(pool.expiringTotal || 0) > 0 && (
                <span className="wb-tag wb-tag-warn">
                  {t(`快到期先花 ${fmtNum(pool.expiringTotal)}`, `${fmtNum(pool.expiringTotal)} expiring`)}
                </span>
              )}
            </div>

            <div
              className="inline-flex rounded-[8px] p-0.5 text-[11px]"
              style={{ background: 'var(--surface)', border: '1px solid var(--border-subtle)' }}
            >
              <button
                type="button"
                onClick={() => setViewMode('capacity')}
                className="px-2 py-0.5 rounded-[6px] font-medium transition-colors cursor-pointer"
                style={{
                  background: viewMode === 'capacity' ? 'var(--surface-elevated)' : 'transparent',
                  color: viewMode === 'capacity' ? 'var(--text)' : 'var(--muted)',
                  boxShadow: viewMode === 'capacity' ? 'var(--shadow-xs)' : 'none',
                }}
              >
                {t('各号余量', 'Balances')}
              </button>
              <button
                type="button"
                onClick={() => setViewMode('share')}
                className="px-2 py-0.5 rounded-[6px] font-medium transition-colors cursor-pointer"
                style={{
                  background: viewMode === 'share' ? 'var(--surface-elevated)' : 'transparent',
                  color: viewMode === 'share' ? 'var(--text)' : 'var(--muted)',
                  boxShadow: viewMode === 'share' ? 'var(--shadow-xs)' : 'none',
                }}
              >
                {t('分配比例', 'Split %')}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Multi-Account Segmented Track + Portal Floating Tooltip (never clipped by .wb-kpi overflow or stacking contexts) */}
      <div className="relative">
        {hoveredSeg && tipPos.top > -500 && createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            className="pointer-events-none fixed z-[95] whitespace-nowrap rounded-[10px] px-2.5 py-1.5 text-[11px] leading-snug"
            style={{
              top: `${tipPos.top}px`,
              left: `${tipPos.left}px`,
              opacity: tipPos.visible ? 1 : 0,
              background: 'var(--surface-elevated)',
              border: `1px solid ${hoveredSeg.color.border}`,
              boxShadow: 'var(--shadow-popover)',
              color: 'var(--text)',
            }}
          >
            <div className="flex items-center gap-1.5 font-semibold">
              <span className="h-2 w-2 rounded-full shrink-0" style={{ background: hoveredSeg.color.hex }} />
              {hoveredSeg.rank !== null && <span className="mono opacity-75">#{hoveredSeg.rank}</span>}
              <span data-i18n-skip="">{hoveredSeg.label}</span>
              {hoveredSeg.sharePct > 0 && (
                <span className="mono" style={{ color: hoveredSeg.color.text }}>
                  ~{hoveredSeg.sharePct}%
                </span>
              )}
            </div>
            <div className="mt-0.5 flex items-center gap-2 mono text-[10.5px]" style={{ color: 'var(--muted)' }}>
              <span>
                {pool.unlimited
                  ? '∞'
                  : `${fmtNum(hoveredSeg.allocatable)} / ${fmtNum(hoveredSeg.capacity || hoveredSeg.remain)}`}
              </span>
              {hoveredSeg.weight > 1 && <span>×{hoveredSeg.weight}</span>}
              {hoveredSeg.expiringRemain > 0 && (
                <span style={{ color: 'var(--warn)' }}>
                  {t(`临期 ${fmtNum(hoveredSeg.expiringRemain)}`, `${fmtNum(hoveredSeg.expiringRemain)} exp`)}
                </span>
              )}
              {hoveredSeg.reserve > 0 && (
                <span>{t(`留底 ${fmtNum(hoveredSeg.reserve)}`, `res ${fmtNum(hoveredSeg.reserve)}`)}</span>
              )}
            </div>
          </div>,
          document.body,
        )}

        <div
          className={`${barHeight} w-full overflow-hidden rounded-full flex gap-[1.5px] p-[1px]`}
          style={{ background: 'var(--surface-muted)' }}
          onMouseLeave={() => setHover(null)}
        >
          {segments.map((seg, i) => {
            const isHovered = activeHover === seg.uid;
            const dimmed = Boolean(activeHover) && !isHovered;
            return (
              <button
                key={seg.uid}
                type="button"
                onMouseEnter={(e) => handleMouseMoveSeg(e, seg)}
                onMouseMove={(e) => handleMouseMoveSeg(e, seg)}
                onFocus={(e) => handleFocusSeg(e, seg)}
                onBlur={() => setHover(null)}
                onClick={(e) => onSelectUid?.(seg.uid, e.currentTarget)}
                className={`wb-pool-seg h-full cursor-pointer ${seg.expiringRemain > 0 ? 'is-expiring' : ''} ${isHovered ? 'is-hovered' : ''}`}
                style={{
                  width: `${seg.widthPct}%`,
                  backgroundColor: seg.color.hex,
                  opacity: dimmed ? 0.36 : 1,
                  borderTopLeftRadius: i === 0 ? '999px' : '3px',
                  borderBottomLeftRadius: i === 0 ? '999px' : '3px',
                  borderTopRightRadius: i === segments.length - 1 && resPct === 0 ? '999px' : '3px',
                  borderBottomRightRadius: i === segments.length - 1 && resPct === 0 ? '999px' : '3px',
                }}
                aria-label={`${seg.label} ${seg.capPct}%`}
              />
            );
          })}
          {resPct > 0 && (
            <div
              className="wb-pool-hatched h-full rounded-r-full shrink-0"
              style={{ width: `${resPct}%` }}
              title={t(`手动保留底线：${fmtNum(pool.pooledReserved || 0)} 积分`, `Protected reserve: ${fmtNum(pool.pooledReserved || 0)}`)}
            />
          )}
        </div>
      </div>

      {/* Accounts Variant: Clickable Queue Legend (replaces cluttered text tags) */}
      {variant === 'accounts' && segments.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          {segments.map((seg) => {
            const active = activeHover === seg.uid;
            return (
              <button
                key={seg.uid}
                type="button"
                onMouseEnter={() => setHover(seg.uid)}
                onMouseLeave={() => setHover(null)}
                onClick={(e) => onSelectUid?.(seg.uid, e.currentTarget)}
                className="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11px] font-medium transition-all cursor-pointer"
                style={{
                  background: active ? seg.color.soft : 'var(--surface)',
                  border: `1px solid ${active ? seg.color.border : 'var(--border-subtle)'}`,
                  color: active ? 'var(--text)' : 'var(--text-secondary)',
                }}
              >
                <span className="h-2 w-2 rounded-full shrink-0" style={{ background: seg.color.hex }} />
                {seg.rank !== null && (
                  <span className="mono text-[10px]" style={{ color: 'var(--faint)' }}>#{seg.rank}</span>
                )}
                <span className="max-w-[115px] truncate" data-i18n-skip="">{seg.label}</span>
                <span className="mono text-[10.5px]" style={{ color: seg.color.text }}>
                  {viewMode === 'share'
                    ? (seg.sharePct > 0 ? `${seg.sharePct}%` : t('备用', 'backup'))
                    : (pool.unlimited ? '∞' : `${seg.capPct}%`)}
                </span>
                {seg.expiringRemain > 0 && (
                  <span
                    className="h-1.5 w-1.5 rounded-full shrink-0"
                    style={{ background: 'var(--warn-dot)' }}
                    title={t(`临期优先 ${fmtNum(seg.expiringRemain)}`, `${fmtNum(seg.expiringRemain)} exp`)}
                  />
                )}
              </button>
            );
          })}
          {onSelectUid && (
            <span className="text-[10.5px] ml-auto" style={{ color: 'var(--faint)' }}>
              {t('点击任意账号调顺序与留底', 'Click any account to configure')}
            </span>
          )}
        </div>
      )}
    </div>
  );
};
