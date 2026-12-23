import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';

type TipState = { visible: boolean; text: string; anchorRect: DOMRect | null };

/**
 * 自绘提示气泡（替换系统原生 `title` 提示框，见 dashboard/README.md「自绘控件」）。
 *
 * 浏览器没有禁用原生 title 的开关，所以只能悬停时把 title 摘下存进内存、离开时装回：
 * - 原生提示框永远不弹；
 * - 非悬停时刻读到的 title 仍是原值（自动化用例与 i18n 依赖）；
 * - 只在悬停时摘，键盘聚焦时保留可访问描述。
 */
export const TooltipLayer: React.FC = () => {
  const [tip, setTip] = useState<TipState>({ visible: false, text: '', anchorRect: null });
  const [pos, setPos] = useState<{ x: number; y: number; ready: boolean }>({ x: -9999, y: -9999, ready: false });
  const tipRef = useRef<HTMLDivElement | null>(null);
  const activeRef = useRef<{ el: Element; title: string } | null>(null);

  useLayoutEffect(() => {
    if (!tip.visible || !tip.anchorRect) {
      setPos((p) => (p.ready ? { ...p, ready: false } : p));
      return;
    }
    const el = tipRef.current;
    const w = el?.offsetWidth || 200;
    const h = el?.offsetHeight || 36;
    const gap = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const rect = tip.anchorRect;
    const halfW = w / 2;
    const x = Math.max(halfW + gap, Math.min(rect.left + rect.width / 2, vw - halfW - gap));
    const placeBelow = rect.bottom + gap + h <= vh - gap;
    const y = placeBelow
      ? rect.bottom + gap
      : Math.max(gap, rect.top - gap - h);
    setPos({ x, y, ready: true });
  }, [tip]);

  useEffect(() => {
    const restore = () => {
      const cur = activeRef.current;
      if (cur) {
        if (cur.el.isConnected && !cur.el.hasAttribute('title')) cur.el.setAttribute('title', cur.title);
        activeRef.current = null;
      }
    };
    const hide = () => {
      restore();
      setTip((t) => (t.visible ? { ...t, visible: false, anchorRect: null } : t));
    };
    const onOver = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (!target) return;
      const owner = target.closest?.('[title]') || null;
      const cur = activeRef.current;
      if (cur) {
        if (owner === cur.el) return;
        // 移到另一个元素：先还原上一个，避免 title 永久丢失。
        restore();
      }
      if (!owner) {
        setTip((t) => (t.visible ? { ...t, visible: false, anchorRect: null } : t));
        return;
      }
      const title = owner.getAttribute('title') || '';
      if (!title.trim()) return;
      owner.removeAttribute('title');
      activeRef.current = { el: owner, title };
      setTip({ visible: true, text: title, anchorRect: owner.getBoundingClientRect() });
    };
    const onOut = (e: MouseEvent) => {
      const cur = activeRef.current;
      if (!cur) return;
      const to = e.relatedTarget as Node | null;
      if (to && cur.el.contains(to)) return;
      hide();
    };
    const onScroll = () => {
      if (!activeRef.current) return;
      hide();
    };
    document.addEventListener('mouseover', onOver, true);
    document.addEventListener('mouseout', onOut, true);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    window.addEventListener('blur', hide);
    return () => {
      document.removeEventListener('mouseover', onOver, true);
      document.removeEventListener('mouseout', onOut, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
      window.removeEventListener('blur', hide);
      restore();
    };
  }, []);

  return (
    <div
      ref={tipRef}
      id="tip"
      className="wb-tip"
      role="tooltip"
      hidden={!tip.visible}
      style={{
        left: `${pos.x}px`,
        top: `${pos.y}px`,
        opacity: pos.ready ? 1 : 0,
      }}
    >
      {tip.text}
    </div>
  );
};
