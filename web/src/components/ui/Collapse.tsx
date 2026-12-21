import React, { useEffect, useRef, useState } from 'react';

interface CollapseProps {
  open: boolean;
  /** Optional delay in ms before unmounting children after collapse (default 210ms). Set false to keep mounted. */
  unmountOnExit?: boolean;
  className?: string;
  children: React.ReactNode;
}

/**
 * Smooth height + opacity collapse/expand transition using CSS Grid
 * `grid-template-rows: 0fr <-> 1fr` interpolation with minimal rAF latency.
 */
export const Collapse: React.FC<CollapseProps> = ({
  open,
  unmountOnExit = false,
  className = '',
  children,
}) => {
  const [rendered, setRendered] = useState(open);
  const [expanded, setExpanded] = useState(open);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const wasRenderedRef = useRef(rendered);

  useEffect(() => {
    const wasRendered = wasRenderedRef.current;
    wasRenderedRef.current = rendered || open;
    if (open) {
      if (!rendered) setRendered(true);
      // Persistent DOM or already-mounted node transitions on the exact next frame without 2-frame stall.
      if (!unmountOnExit || wasRendered) {
        setExpanded(true);
        return undefined;
      }
      let raf2 = 0;
      const raf1 = requestAnimationFrame(() => {
        if (rootRef.current) {
          void rootRef.current.offsetHeight;
          setExpanded(true);
        } else {
          raf2 = requestAnimationFrame(() => setExpanded(true));
        }
      });
      return () => {
        cancelAnimationFrame(raf1);
        cancelAnimationFrame(raf2);
      };
    }
    setExpanded(false);
    if (!unmountOnExit) return undefined;
    const id = window.setTimeout(() => {
      wasRenderedRef.current = false;
      setRendered(false);
    }, 185);
    return () => clearTimeout(id);
  }, [open, rendered, unmountOnExit]);

  if (unmountOnExit && !rendered) return null;

  return (
    <div
      ref={rootRef}
      className={`wb-collapse ${expanded ? 'open' : ''} ${className}`}
      aria-hidden={!open}
    >
      <div className="wb-collapse-inner">
        {children}
      </div>
    </div>
  );
};
