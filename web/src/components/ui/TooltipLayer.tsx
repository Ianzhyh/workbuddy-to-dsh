import React, { useEffect, useRef, useState } from 'react';

type TipState = { visible: boolean; text: string; x: number; y: number };

/**
 * 自绘提示气泡（替换系统原生 `title` 提示框，见 dashboard/README.md「自绘控件」）。
 *
 * 浏览器没有禁用原生 title 的开关，所以只能悬停时把 title 摘下存进内存、离开时装回：
 * - 原生提示框永远不弹；
 * - 非悬停时刻读到的 title 仍是原值（自动化用例与 i18n 依赖）；
 * - 只在悬停时摘，键盘聚焦时保留可访问描述。
 */
export const TooltipLayer: React.FC = () => {
  const [tip, setTip] = useState<TipState>({ visible: false, text: '', x: 0, y: 0 });
  const activeRef = useRef<{ el: Element; title: string } | null>(null);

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
      setTip((t) => (t.visible ? { ...t, visible: false } : t));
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
        setTip((t) => (t.visible ? { ...t, visible: false } : t));
        return;
      }
      const title = owner.getAttribute('title') || '';
      if (!title.trim()) return;
      owner.removeAttribute('title');
      activeRef.current = { el: owner, title };
      const rect = owner.getBoundingClientRect();
      const gap = 8;
      const x = Math.min(Math.max(rect.left + rect.width / 2, 120), window.innerWidth - 120);
      const placeBelow = rect.bottom + gap + 60 <= window.innerHeight;
      const y = placeBelow ? rect.bottom + gap : Math.max(gap, rect.top - 44);
      setTip({ visible: true, text: title, x, y });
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
    window.addEventListener('blur', hide);
    return () => {
      document.removeEventListener('mouseover', onOver, true);
      document.removeEventListener('mouseout', onOut, true);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('blur', hide);
      restore();
    };
  }, []);

  return (
    <div
      id="tip"
      className="wb-tip"
      role="tooltip"
      hidden={!tip.visible}
      style={{ left: `${tip.x}px`, top: `${tip.y}px` }}
    >
      {tip.text}
    </div>
  );
};
