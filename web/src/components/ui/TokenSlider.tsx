import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface TokenSliderProps {
  /** 可选档位（正整数，内部会去重排序；当前值不在档位里时会补进去） */
  steps: number[];
  /** 当前生效值（tokens） */
  value: number;
  /** 数值展示格式（如 1M / 300K） */
  format: (n: number) => string;
  /** 拖动过程中档位变化（用于即时预览 / 本地乐观状态） */
  onChange: (value: number) => void;
  /** 松手 / 键盘确认：提交保存（不传则等同 onChange 后立即保存由父级处理） */
  onCommit?: (value: number) => void;
  /** 无障碍名称 */
  ariaLabel: string;
  disabled?: boolean;
}

/* ── Codex 风格滑块：蓝色→紫→深紫渐变、高档位星尘 / 星云叠加、白色圆钮 ──
 * 参考已开源的 Codex-style 滑块实现（蓝紫渐变 + 高能量星场 + 档位吸附）：
 *   - 拖动时圆钮与填充跟手连续移动；松手后弹回最近档位（80ms 过渡）
 *   - 位置超过 1/3 后能量从 0 升到 1：叠加紫色星云，星尘数量从 0 增到 26 颗
 *   - 拉满时星场最密、渐变最紫（就是「拉满时的动画」）
 */
const MAX_STARS = 26;
const STAR_TRAVEL = -420;
const TRACK_HEIGHT = 28;
const INSET = TRACK_HEIGHT / 2;

const BLUE: [number, number, number] = [77, 147, 248];
const VIOLET: [number, number, number] = [147, 51, 234];
const DEEP: [number, number, number] = [76, 29, 149];

const clamp01 = (v: number) => Math.min(Math.max(v, 0), 1);
const mixRgb = (from: number[], to: number[], ratio: number) => from.map((c, i) => Math.round(c + (to[i] - c) * ratio));
const rgbStr = (c: number[]) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;

/** 填充渐变右端颜色：0–1/3 蓝、1/3–2/3 蓝→紫、2/3–1 紫→深紫。 */
function fillEndColor(pct: number): string {
  if (pct <= 1 / 3) return rgbStr(BLUE);
  if (pct <= 2 / 3) return rgbStr(mixRgb(BLUE, VIOLET, (pct - 1 / 3) * 3));
  return rgbStr(mixRgb(VIOLET, DEEP, (pct - 2 / 3) * 3));
}

/** 星云 / 星尘强度：1/3 之前为 0，之后线性升到 1（拉满 = 1）。 */
function energyAt(pct: number): number {
  return clamp01((pct - 1 / 3) / (2 / 3));
}

function hash01(seed: number): number {
  const v = Math.sin(seed * 12.9898) * 43758.5453;
  return v - Math.floor(v);
}

const STAR_SPECS = Array.from({ length: MAX_STARS }, (_, index) => {
  const height = hash01(index + 1);
  const phase = hash01(index + 977);
  return {
    top: 10 + height * 78,
    size: 1 + Math.round(phase * 2),
    opacity: 0.35 + phase * 0.55,
    duration: 2.6 + height * 3.4,
    delay: -phase * 6,
  };
});

/** 拇指圆心 / 档位圆点在轨道里的位置：按 28px 圆钮的行程换算（百分比 + px 加法）。 */
function edgeOf(fraction: number): string {
  return `calc(${fraction * 100}% + ${(0.5 - fraction) * TRACK_HEIGHT}px)`;
}

/**
 * 胶囊滑块（Codex 风格）。
 * 上方只显示当前数值本身（如 `1M`），不放提示文案。
 */
export const TokenSlider: React.FC<TokenSliderProps> = ({
  steps, value, format, onChange, onCommit, ariaLabel, disabled,
}) => {
  const list = useMemo(() => {
    const vals = [...new Set(
      (Array.isArray(steps) ? steps : []).map(Number).filter((n) => Number.isFinite(n) && n > 0),
    )].sort((a, b) => a - b);
    if (value > 0 && !vals.includes(value)) vals.push(value);
    if (!vals.length) vals.push(Math.max(1, value || 1));
    return vals.sort((a, b) => a - b);
  }, [steps, value]);

  const index = useMemo(() => {
    let best = 0;
    let dist = Number.POSITIVE_INFINITY;
    for (let i = 0; i < list.length; i += 1) {
      const d = Math.abs(list[i] - value);
      if (d < dist) { dist = d; best = i; }
    }
    return best;
  }, [list, value]);

  const lastIndex = Math.max(0, list.length - 1);
  const maxIdx = Math.max(1, lastIndex);
  const [dragFraction, setDragFraction] = useState<number | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{ active: boolean; detach: (() => void) | null }>({ active: false, detach: null });
  const lastIndexRef = useRef(-1);
  const listRef = useRef(list);
  listRef.current = list;
  const maxIdxRef = useRef(maxIdx);
  maxIdxRef.current = maxIdx;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onCommitRef = useRef(onCommit);
  onCommitRef.current = onCommit;
  const valueRef = useRef(value);
  valueRef.current = value;

  const fractionAt = useCallback((clientX: number) => {
    const el = trackRef.current;
    if (!el) return 0;
    const rect = el.getBoundingClientRect();
    const span = Math.max(rect.width - INSET * 2, 1);
    return clamp01((clientX - rect.left - INSET) / span);
  }, []);

  const endDrag = useCallback((commit: boolean) => {
    const state = dragRef.current;
    if (!state.active) return;
    state.active = false;
    if (state.detach) { state.detach(); state.detach = null; }
    setDragFraction(null);
    if (commit) {
      const idx = lastIndexRef.current;
      const picked = idx >= 0 ? listRef.current[idx] : undefined;
      if (picked !== undefined) {
        if (onCommitRef.current) onCommitRef.current(picked);
        else if (picked !== valueRef.current) onChangeRef.current(picked);
      }
    }
  }, []);

  useEffect(() => () => endDrag(false), [endDrag]);

  const onPointerDown = (e: React.PointerEvent) => {
    if (disabled || e.button !== 0 || list.length <= 1) return;
    e.preventDefault();
    e.stopPropagation();
    if (dragRef.current.active) endDrag(false);
    lastIndexRef.current = -1;
    const update = (clientX: number) => {
      const fraction = fractionAt(clientX);
      setDragFraction(fraction);
      const idx = Math.min(maxIdxRef.current, Math.round(fraction * maxIdxRef.current));
      if (idx !== lastIndexRef.current) {
        lastIndexRef.current = idx;
        const next = listRef.current[idx];
        if (next !== undefined) onChangeRef.current(next);
      }
    };
    const move = (ev: PointerEvent) => {
      if (ev.buttons === 0) { endDrag(true); return; }
      update(ev.clientX);
    };
    const up = () => endDrag(true);
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
    window.addEventListener('blur', up);
    dragRef.current = {
      active: true,
      detach: () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        window.removeEventListener('pointercancel', up);
        window.removeEventListener('blur', up);
      },
    };
    update(e.clientX);
  };

  const stepBy = (delta: number | 'min' | 'max') => {
    if (disabled || list.length <= 1) return;
    let nextIdx = index;
    if (delta === 'min') nextIdx = 0;
    else if (delta === 'max') nextIdx = maxIdx;
    else nextIdx = Math.min(maxIdx, Math.max(0, index + delta));
    const next = list[nextIdx];
    if (next === undefined || next === value) return;
    onChange(next);
    if (onCommit) onCommit(next);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    let handled = true;
    if (e.key === 'ArrowRight' || e.key === 'ArrowUp') stepBy(1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') stepBy(-1);
    else if (e.key === 'Home') stepBy('min');
    else if (e.key === 'End') stepBy('max');
    else handled = false;
    if (handled) { e.preventDefault(); e.stopPropagation(); }
  };

  const dragging = dragFraction !== null;
  const fraction = dragging ? dragFraction : (list.length <= 1 ? 1 : index / lastIndex);
  const chosenIndex = dragging
    ? Math.min(lastIndex, Math.max(0, Math.round(fraction * lastIndex)))
    : index;
  const shownValue = list[Math.min(lastIndex, Math.max(0, chosenIndex))] ?? value;
  const energy = energyAt(fraction);
  const visibleStars = Math.round(MAX_STARS * energy);
  const endColor = fillEndColor(fraction);

  return (
    <div className="wb-token-slider" data-value={shownValue} data-dragging={dragging ? 'true' : 'false'}>
      <div className="wb-token-slider-readout mono" title={String(shownValue)}>
        {format(shownValue)}
      </div>
      <div
        className="wb-token-slider-rail"
        role="slider"
        tabIndex={disabled ? -1 : 0}
        aria-label={ariaLabel}
        aria-valuemin={list[0]}
        aria-valuemax={list[lastIndex]}
        aria-valuenow={value}
        aria-valuetext={format(shownValue)}
        aria-disabled={disabled ? 'true' : undefined}
        onKeyDown={onKeyDown}
      >
        <div
          className="wb-token-slider-track"
          ref={trackRef}
          onPointerDown={onPointerDown}
        >
          <div
            className="wb-token-slider-fill"
            style={{ width: edgeOf(fraction), ['--wb-fill-end' as string]: endColor }}
          >
            <div className="wb-token-slider-nova" style={{ opacity: energy }} />
            {visibleStars > 0 && (
              <div className="wb-token-slider-stars" style={{ ['--wb-star-travel' as string]: `${STAR_TRAVEL}px` }}>
                {STAR_SPECS.slice(0, visibleStars).map((star, i) => (
                  <span
                    key={i}
                    className="wb-token-slider-star"
                    style={{
                      top: `${star.top}%`,
                      width: `${star.size}px`,
                      height: `${star.size}px`,
                      opacity: star.opacity,
                      animationDuration: `${star.duration}s`,
                      animationDelay: `${star.delay}s`,
                    }}
                  />
                ))}
              </div>
            )}
          </div>
          {list.map((s, i) => (
            <span
              key={s}
              className={`wb-token-slider-dot${i <= chosenIndex ? ' is-in' : ''}`}
              style={{ left: edgeOf(list.length <= 1 ? 1 : i / lastIndex) }}
              title={format(s)}
            />
          ))}
        </div>
        <div
          className="wb-token-slider-knob"
          aria-hidden="true"
          style={{ left: edgeOf(fraction) }}
        />
      </div>
    </div>
  );
};
