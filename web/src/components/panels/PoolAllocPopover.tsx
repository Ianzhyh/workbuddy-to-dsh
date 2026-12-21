import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { RotateCcw, Shield, X } from 'lucide-react';
import { fmtNum } from '../../lib/api';
import { useI18n } from '../../lib/i18n';
import type { PoolSegmentColor } from '../../lib/poolPalette';

export interface PoolAllocPopoverProps {
  uid: string;
  label: string;
  color: PoolSegmentColor;
  anchorEl: HTMLElement | null;
  tier: 'prefer' | 'auto' | 'backup' | 'exclude';
  weight: number;
  reserve: number;
  remain: number | null;
  capacity: number | null;
  unlimited?: boolean;
  /** Other active accounts' total weight in the same tier (for instant live % preview while sliding) */
  peerWeightSum: number;
  activeCount: number;
  rank: number | null;
  expiringRemain?: number;
  busy?: boolean;
  onUpdate: (patch: { tier?: 'prefer' | 'auto' | 'backup' | 'exclude'; weight?: number; reserve?: number }) => Promise<void> | void;
  onClose: () => void;
}

const RESERVE_PRESETS = [0, 100, 300, 500];

export const PoolAllocPopover: React.FC<PoolAllocPopoverProps> = ({
  label,
  color,
  anchorEl,
  tier,
  weight,
  reserve,
  remain,
  capacity,
  unlimited,
  peerWeightSum,
  activeCount,
  rank,
  expiringRemain = 0,
  busy = false,
  onUpdate,
  onClose,
}) => {
  const { t } = useI18n();
  const popRef = useRef<HTMLDivElement | null>(null);
  const [localWeight, setLocalWeight] = useState(weight);
  const [reserveInput, setReserveInput] = useState(String(reserve || 0));
  const [pos, setPos] = useState<{ top: number; left: number; visible: boolean }>({
    top: -9999,
    left: -9999,
    visible: false,
  });

  useEffect(() => {
    setLocalWeight(weight);
  }, [weight]);

  useEffect(() => {
    setReserveInput(String(reserve || 0));
  }, [reserve]);

  const recalcPosition = useCallback(() => {
    if (!anchorEl || !anchorEl.isConnected) {
      onClose();
      return;
    }
    const rect = anchorEl.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // Close automatically if the user scrolls the anchor element out of the visible viewport
    if (rect.bottom < 48 || rect.top > vh - 24 || rect.right < 0 || rect.left > vw) {
      onClose();
      return;
    }
    const el = popRef.current;
    const popW = el?.offsetWidth || 344;
    const popH = el?.offsetHeight || 320;
    let top = rect.bottom + 8;
    if (top + popH > vh - 14 && rect.top - popH - 8 >= 12) {
      top = rect.top - popH - 8;
    } else if (top + popH > vh - 14) {
      top = Math.max(12, vh - popH - 14);
    }
    let left = rect.left + rect.width / 2 - popW / 2;
    left = Math.max(12, Math.min(left, vw - popW - 12));
    setPos({ top, left, visible: true });
  }, [anchorEl, onClose]);

  useLayoutEffect(() => {
    recalcPosition();
  }, [recalcPosition, tier, localWeight]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      if (!popRef.current) return;
      const target = e.target as Node;
      if (popRef.current.contains(target)) return;
      if (anchorEl && anchorEl.contains(target)) return;
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    const onScrollOrResize = () => recalcPosition();
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('scroll', onScrollOrResize, true);
    window.addEventListener('resize', onScrollOrResize);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('scroll', onScrollOrResize, true);
      window.removeEventListener('resize', onScrollOrResize);
    };
  }, [anchorEl, onClose, recalcPosition]);

  const tierOptions: Array<{
    value: 'prefer' | 'auto' | 'backup' | 'exclude';
    label: string;
    hint: string;
  }> = [
    {
      value: 'prefer',
      label: t('优先用', 'First'),
      hint: t('新对话优先消耗这个号；有多个「优先用」时按下方比例平分。', 'Drains this account first; splits among multiple First accounts by ratio below.'),
    },
    {
      value: 'auto',
      label: t('一起用', 'Share'),
      hint: t('和同区其他账号自动轮流分摊；谁有 3 天内快到期的积分会先花谁。', 'Shares new chats evenly across same-region accounts; drains <=3d expiring credits first.'),
    },
    {
      value: 'backup',
      label: t('仅备用', 'Backup'),
      hint: t('平时不动它；只有主力账号限流、报错或额度用光时才顶上。', 'Stands by idle until primary accounts hit rate limits or run out of credits.'),
    },
    {
      value: 'exclude',
      label: t('先不用', 'Pause'),
      hint: t('暂时移出多号共用，不分配新对话（账号登录凭据仍保留）。', 'Temporarily removed from pool dispatch; login credentials stay saved.'),
    },
  ];

  const activeHint = tierOptions.find((x) => x.value === tier)?.hint || '';
  const hasCustom = tier !== 'auto' || weight !== 1 || reserve > 0;
  const belowFloor = !unlimited && remain !== null && reserve > 0 && remain <= reserve;

  // Live estimated request share as user moves slider
  const totalLiveWeight = peerWeightSum + localWeight;
  const liveSharePct = tier === 'exclude' || tier === 'backup' || belowFloor
    ? 0
    : (totalLiveWeight > 0 ? Math.max(1, Math.round((localWeight / totalLiveWeight) * 100)) : 100);

  const commitWeight = (next: number) => {
    const clamped = Math.max(1, Math.min(5, Math.round(next)));
    setLocalWeight(clamped);
    if (clamped !== weight) {
      void onUpdate({ weight: clamped });
    }
  };

  const commitReserve = (raw: string | number) => {
    const parsed = Number(String(raw).trim());
    if (!Number.isFinite(parsed) || parsed < 0) return;
    const val = Math.round(parsed * 100) / 100;
    setReserveInput(String(val));
    if (val !== reserve) {
      void onUpdate({ reserve: val });
    }
  };

  const weightLabels = [
    t('1份', '1x'),
    t('2份', '2x'),
    t('3份', '3x'),
    t('4份', '4x'),
    t('5份', '5x'),
  ];

  return createPortal(
    <div
      ref={popRef}
      role="dialog"
      aria-label={t(`调整 ${label} 共用规则`, `Configure pool rules for ${label}`)}
      className="wb-pool-popover fixed z-[90] w-[348px] max-w-[calc(100vw-24px)] rounded-[14px] p-4 space-y-3.5"
      style={{
        top: pos.top,
        left: pos.left,
        opacity: pos.visible ? 1 : 0,
        background: 'var(--surface-elevated)',
        border: '1px solid var(--border)',
        boxShadow: 'var(--shadow-popover)',
      }}
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <span className="h-2.5 w-2.5 rounded-full shrink-0" style={{ background: color.hex }} />
            <span className="font-semibold text-[13.5px] truncate" data-i18n-skip="" style={{ color: 'var(--text)' }}>
              {label}
            </span>
            {rank !== null && tier !== 'exclude' && (
              <span className="wb-tag wb-tag-info">{t(`第 ${rank} 顺位`, `#${rank}`)}</span>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px]" style={{ color: 'var(--muted)' }}>
            {unlimited ? (
              <span>{t('余额不限量 ∞', 'Unlimited ∞')}</span>
            ) : remain !== null ? (
              <span className="mono">
                {t(`剩 ${fmtNum(remain)}`, `${fmtNum(remain)} left`)}
                {capacity && capacity > 0 ? ` / ${fmtNum(capacity)}` : ''}
              </span>
            ) : null}
            {liveSharePct > 0 && activeCount > 1 && (
              <span className="font-medium" style={{ color: color.text }}>
                · {t(`约承担 ${liveSharePct}% 对话`, `~${liveSharePct}% of chats`)}
              </span>
            )}
            {expiringRemain > 0 && (
              <span style={{ color: 'var(--warn)' }}>
                · {t(`临期 ${fmtNum(expiringRemain)}`, `${fmtNum(expiringRemain)} exp`)}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-1 shrink-0">
          {hasCustom && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onUpdate({ tier: 'auto', weight: 1, reserve: 0 })}
              className="p-1.5 rounded-lg transition-colors cursor-pointer"
              style={{ color: 'var(--muted)', background: 'var(--surface)' }}
              title={t('恢复此号默认设置', 'Reset this account')}
            >
              <RotateCcw className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg transition-colors cursor-pointer"
            style={{ color: 'var(--muted)', background: 'var(--surface)' }}
            aria-label={t('关闭', 'Close')}
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Section 1: Role / Tier */}
      <div className="space-y-1.5">
        <div className="text-[11.5px] font-medium" style={{ color: 'var(--text-secondary)' }}>
          {t('1. 这个号怎么用？', '1. How to use this account')}
        </div>
        <div className="grid grid-cols-4 gap-1 p-0.5 rounded-[10px]" style={{ background: 'var(--surface)', border: '1px solid var(--border-subtle)' }}>
          {tierOptions.map((opt) => {
            const active = tier === opt.value;
            return (
              <button
                key={opt.value}
                type="button"
                disabled={busy}
                onClick={() => void onUpdate({ tier: opt.value })}
                className="px-1.5 py-1.5 rounded-[8px] text-[11.5px] font-medium transition-all cursor-pointer truncate"
                style={{
                  background: active ? 'var(--surface-elevated)' : 'transparent',
                  color: active ? (opt.value === 'exclude' ? 'var(--muted)' : color.text) : 'var(--muted)',
                  boxShadow: active ? 'var(--shadow-xs)' : 'none',
                  border: active ? `1px solid ${opt.value === 'exclude' ? 'var(--border)' : color.border}` : '1px solid transparent',
                }}
              >
                {opt.label}
              </button>
            );
          })}
        </div>
        <div className="text-[11px] leading-relaxed" style={{ color: 'var(--muted)' }}>
          {activeHint}
        </div>
      </div>

      {/* Section 2: Dispatch Weight Slider */}
      {tier !== 'exclude' && tier !== 'backup' && (
        <div className="space-y-2 pt-2.5" style={{ borderTop: '1px solid var(--border-subtle)' }}>
          <div className="flex items-center justify-between gap-2 text-[11.5px]">
            <span className="font-medium" style={{ color: 'var(--text-secondary)' }}>
              {t('2. 承担多少新对话？', '2. Share of new chats')}
            </span>
            <span className="mono font-semibold" style={{ color: color.text }}>
              {activeCount > 1
                ? t(`${localWeight} 份（约 ${liveSharePct}%）`, `${localWeight}x (~${liveSharePct}%)`)
                : t(`${localWeight} 份`, `${localWeight}x`)}
            </span>
          </div>
          <input
            type="range"
            min={1}
            max={5}
            step={1}
            disabled={busy}
            value={localWeight}
            onChange={(e) => setLocalWeight(Number(e.target.value) || 1)}
            onPointerUp={(e) => commitWeight(Number((e.target as HTMLInputElement).value) || 1)}
            onKeyUp={(e) => commitWeight(Number((e.target as HTMLInputElement).value) || 1)}
            className="wb-pool-range w-full cursor-pointer"
            style={{ accentColor: color.hex }}
            aria-label={t('承担比例', 'Chat share weight')}
          />
          <div className="flex justify-between gap-1">
            {[1, 2, 3, 4, 5].map((w, idx) => (
              <button
                key={w}
                type="button"
                disabled={busy}
                onClick={() => commitWeight(w)}
                className="flex-1 py-0.5 rounded-md text-[10.5px] font-medium transition-colors cursor-pointer"
                style={{
                  background: localWeight === w ? color.soft : 'transparent',
                  color: localWeight === w ? color.text : 'var(--faint)',
                  border: `1px solid ${localWeight === w ? color.border : 'transparent'}`,
                }}
              >
                {weightLabels[idx]}
              </button>
            ))}
          </div>
          <div className="text-[10.5px]" style={{ color: 'var(--faint)' }}>
            {t('数值越大，分摊给这个号的新对话次数越多（例：2 份对 1 份 = 约 2:1 分配）。', 'Higher value sends proportionally more new chats to this account (e.g. 2x vs 1x ≈ 2:1).')}
          </div>
        </div>
      )}

      {/* Section 3: Reserve Floor */}
      {tier !== 'exclude' && (
        <div className="space-y-2 pt-2.5" style={{ borderTop: '1px solid var(--border-subtle)' }}>
          <div className="flex items-center justify-between text-[11.5px]">
            <span className="inline-flex items-center gap-1 font-medium" style={{ color: 'var(--text-secondary)' }}>
              <Shield className="h-3 w-3" />
              {t('3. 留多少积分防误花？', '3. Protected credit reserve')}
            </span>
          </div>
          <div className="text-[10.5px]" style={{ color: 'var(--faint)' }}>
            {t('剩余积分降到这个数字及以下时，自动停用此号，把剩余额度留作应急。', 'Automatically pauses this account once its remaining credits drop to or below this floor.')}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            {RESERVE_PRESETS.map((preset) => {
              const active = reserve === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  disabled={busy}
                  onClick={() => commitReserve(preset)}
                  className="px-2 py-1 rounded-md text-[11px] font-medium transition-colors cursor-pointer"
                  style={{
                    background: active ? (preset > 0 ? 'var(--warn-soft)' : 'var(--surface)') : 'transparent',
                    color: active ? (preset > 0 ? 'var(--warn)' : 'var(--text)') : 'var(--muted)',
                    border: `1px solid ${active ? (preset > 0 ? 'var(--warn-border)' : 'var(--border)') : 'var(--border-subtle)'}`,
                  }}
                >
                  {preset === 0 ? t('全部可用', 'All (0)') : t(`留 ${preset}`, `${preset}`)}
                </button>
              );
            })}
            <form
              className="flex items-center gap-1 ml-auto"
              onSubmit={(e) => {
                e.preventDefault();
                commitReserve(reserveInput);
              }}
            >
              <input
                type="number"
                min={0}
                step="any"
                disabled={busy}
                value={reserveInput}
                onChange={(e) => setReserveInput(e.target.value)}
                className="w-16 rounded-md px-2 py-1 text-[11px] mono outline-none"
                style={{
                  background: 'var(--surface)',
                  color: 'var(--text)',
                  border: '1px solid var(--border)',
                }}
                aria-label={t('自定义留底积分', 'Custom reserve floor')}
              />
              <button
                type="submit"
                disabled={busy || Number(reserveInput) === reserve}
                className="wb-btn wb-btn-sm disabled:opacity-40"
              >
                {t('应用', 'Set')}
              </button>
            </form>
          </div>
          {belowFloor && (
            <div className="text-[11px] font-medium" style={{ color: 'var(--warn)' }}>
              {t('当前余额已达保留底线，已自动停用此号分流。', 'Balance reached reserve floor; dispatch paused for this account.')}
            </div>
          )}
        </div>
      )}
    </div>,
    document.body,
  );
};
