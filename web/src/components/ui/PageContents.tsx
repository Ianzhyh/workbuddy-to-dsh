import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, List } from 'lucide-react';
import { useConsole } from '../../context/ConsoleContext';
import { useI18n } from '../../lib/i18n';

export interface PageSection {
  id: string;
  zh: string;
  en: string;
}

/**
 * 「全部面板」长页的分节目录。id 与各面板根元素一一对应，
 * 顺序与 App.tsx 中实际渲染顺序保持一致。
 */
export const PAGE_SECTIONS: PageSection[] = [
  { id: 'cards', zh: '概览指标', en: 'Overview' },
  { id: 'sec-quota', zh: '积分来源', en: 'Credit sources' },
  { id: 'sec-accounts', zh: '账号', en: 'Accounts' },
  { id: 'sec-limits', zh: '用量上限', en: 'Usage limits' },
  { id: 'sec-usage', zh: '用量统计', en: 'Usage & analytics' },
  { id: 'sec-checkin', zh: '每日签到', en: 'Check-in' },
  { id: 'sec-requests', zh: '最近请求', en: 'Recent requests' },
  { id: 'sec-models', zh: '可用模型', en: 'Available models' },
  { id: 'sec-clients', zh: '客户端接入', en: 'Client setup' },
  { id: 'sec-import', zh: '对话导入', en: 'Import chats' },
  { id: 'sec-chat', zh: '对话测试', en: 'Chat playground' },
  { id: 'sec-diagnostics', zh: '环境诊断', en: 'Diagnostics' },
  { id: 'sec-settings', zh: '设置', en: 'Settings' },
];

let activeScrollRaf = 0;

/** Smoothly jump to a section with natural 240ms cubic-out deceleration (respects reduced motion). */
export function scrollToPageSection(id: string): void {
  const el = document.getElementById(id);
  if (!el) return;
  if (activeScrollRaf) {
    window.cancelAnimationFrame(activeScrollRaf);
    activeScrollRaf = 0;
  }
  const marginTop = parseFloat(getComputedStyle(el).scrollMarginTop || '72') || 72;
  const targetY = Math.max(0, el.getBoundingClientRect().top + window.scrollY - marginTop);
  const startY = window.scrollY;
  const delta = targetY - startY;
  if (Math.abs(delta) < 2 || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
    window.scrollTo(0, targetY);
    return;
  }
  const duration = 240;
  const t0 = performance.now();
  const tick = (now: number) => {
    const p = Math.min(1, (now - t0) / duration);
    const eased = 1 - Math.pow(1 - p, 3);
    window.scrollTo(0, startY + delta * eased);
    if (p < 1) {
      activeScrollRaf = window.requestAnimationFrame(tick);
    } else {
      activeScrollRaf = 0;
    }
  };
  activeScrollRaf = window.requestAnimationFrame(tick);
}

export const PageContents: React.FC = () => {
  const { activeTab } = useConsole();
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [menuRendered, setMenuRendered] = useState(false);
  const [menuClosing, setMenuClosing] = useState(false);
  const [activeId, setActiveId] = useState<string>(PAGE_SECTIONS[0].id);
  const wrapRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (open) {
      setMenuRendered(true);
      setMenuClosing(false);
      return undefined;
    }
    if (!menuRendered) return undefined;
    setMenuClosing(true);
    const id = window.setTimeout(() => {
      setMenuRendered(false);
      setMenuClosing(false);
    }, 150);
    return () => window.clearTimeout(id);
  }, [open, menuRendered]);

  const activeSection = useMemo(
    () => PAGE_SECTIONS.find((s) => s.id === activeId) || PAGE_SECTIONS[0],
    [activeId],
  );

  useEffect(() => {
    if (activeTab !== 'all') return undefined;
    // 用 IntersectionObserver 监听分节进入视口顶部区域，避免每次 scroll 帧循环调用 getBoundingClientRect() 触发强同步重排
    const intersecting = new Set<string>();
    const pickActive = () => {
      for (const s of PAGE_SECTIONS) {
        if (intersecting.has(s.id)) {
          setActiveId((prev) => (prev === s.id ? prev : s.id));
          return;
        }
      }
    };
    const obs = typeof IntersectionObserver === 'function'
      ? new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const id = entry.target.id;
              if (!id) continue;
              if (entry.isIntersecting) intersecting.add(id);
              else intersecting.delete(id);
            }
            pickActive();
          },
          { rootMargin: '-90px 0px -72% 0px', threshold: 0 },
        )
      : null;

    if (obs) {
      for (const s of PAGE_SECTIONS) {
        const el = document.getElementById(s.id);
        if (el) obs.observe(el);
      }
      return () => obs.disconnect();
    }

    let raf = 0;
    const compute = () => {
      raf = 0;
      let current = PAGE_SECTIONS[0].id;
      for (const s of PAGE_SECTIONS) {
        const el = document.getElementById(s.id);
        if (!el) continue;
        if (el.getBoundingClientRect().top <= 150) current = s.id;
        else break;
      }
      setActiveId((prev) => (prev === current ? prev : current));
    };
    const onScroll = () => {
      if (!raf) raf = window.requestAnimationFrame(compute);
    };
    compute();
    window.addEventListener('scroll', onScroll, { passive: true });
    window.addEventListener('resize', onScroll);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      window.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onScroll);
    };
  }, [activeTab]);

  useEffect(() => {
    if (!open) return undefined;
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const jump = useCallback((id: string) => {
    setOpen(false);
    setActiveId(id);
    // 等 popover 收起后再滚，避免焦点/布局抖动把目标位置顶偏
    window.setTimeout(() => scrollToPageSection(id), 0);
  }, []);

  if (activeTab !== 'all') return null;

  return (
    <div ref={wrapRef} className="relative shrink-0">
      <button
        type="button"
        id="pageContentsBtn"
        onClick={() => setOpen((v) => !v)}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={t('页面目录', 'Page contents')}
        title={t('跳到页面中的某个面板', 'Jump to a panel on this page')}
        className="wb-btn wb-btn-ghost wb-btn-sm min-w-0 max-w-[190px]"
        style={{ color: 'var(--text-secondary)' }}
      >
        <List className="h-3.5 w-3.5 shrink-0" />
        <span className="hidden sm:inline">{t('目录', 'Contents')}</span>
        <span
          className="hidden md:inline truncate text-[11px]"
          style={{ color: 'var(--faint)' }}
        >
          · {t(activeSection.zh, activeSection.en)}
        </span>
        <ChevronDown
          className={`h-3 w-3 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
          style={{ color: 'var(--faint)' }}
        />
      </button>

      {menuRendered && (
        <div
          id="pageContentsMenu"
          role="menu"
          aria-label={t('页面目录', 'Page contents')}
          className={`wb-popover absolute left-0 mt-1.5 w-60 max-h-[70vh] overflow-y-auto rounded-xl p-1.5 ${menuClosing ? 'wb-pop-out pointer-events-none' : 'wb-pop-in'}`}
          style={{ zIndex: 'var(--z-dropdown)' }}
        >
          <div
            className="px-2.5 pt-1.5 pb-2 text-[10.5px] font-semibold uppercase tracking-[0.07em]"
            style={{ color: 'var(--faint)' }}
          >
            {t('跳到面板', 'Jump to panel')}
          </div>
          <div className="space-y-0.5">
            {PAGE_SECTIONS.map((s, i) => {
              const selected = s.id === activeId;
              return (
                <button
                  key={s.id}
                  type="button"
                  role="menuitem"
                  data-toc-target={s.id}
                  onClick={() => jump(s.id)}
                  className="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] transition-colors cursor-pointer"
                  style={{
                    background: selected ? 'var(--primary-soft)' : 'transparent',
                    color: selected ? 'var(--primary-text)' : 'var(--text)',
                  }}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <span
                      className="mono w-4 shrink-0 text-right text-[10px]"
                      style={{ color: 'var(--faint)' }}
                    >
                      {String(i + 1).padStart(2, '0')}
                    </span>
                    <span className={`truncate ${selected ? 'font-semibold' : 'font-medium'}`}>
                      {t(s.zh, s.en)}
                    </span>
                  </span>
                  {selected && <Check className="h-3.5 w-3.5 shrink-0" />}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};
