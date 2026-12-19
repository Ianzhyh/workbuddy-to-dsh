/**
 * 账号列表的 Pointer Events 拖拽排序（与 dsh 插件面板同一套交互）：
 * 1:1 跟手、占位符 + FLIP、120ms 速度采样 + 0.998 动量投影、
 * k=320/c=36 弹簧回位、列表边界 rubber-band、Esc/pointercancel 回退。
 * 原生 HTML5 DnD 已移除；键盘仍走「上移/下移」按钮。
 */

export type AccountPlaceHandler = (file: string, target: string, before: boolean) => void;

interface DragState {
  pointerId: number;
  grip: HTMLElement;
  row: HTMLElement;
  file: string;
  rect: DOMRect;
  offset: number;
  offsetInList: number;
  startY: number;
  lastY: number;
  currentY: number;
  velocity: number;
  samples: Array<{ y: number; t: number }>;
  started: boolean;
  ending: boolean;
  finalized: boolean;
  placeholder: HTMLDivElement | null;
  originalIndex: number;
  springRaf: number;
  springTimer: number | null;
  listRelative: boolean;
}

type FlipRow = HTMLElement & { __wbFlip?: Animation };

export function wireAccountPointerDrag(el: HTMLElement, onPlace: AccountPlaceHandler): () => void {
  let drag: DragState | null = null;
  const reducedMotion = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

  const rowsAll = () => [...el.querySelectorAll<HTMLElement>('.wb-account')];
  const accountRows = () => [...el.querySelectorAll<HTMLElement>('.wb-account[data-account]')];

  const captureRects = () => {
    const m = new Map<HTMLElement, DOMRect>();
    rowsAll().forEach((r) => {
      if (!drag || r !== drag.row) m.set(r, r.getBoundingClientRect());
    });
    return m;
  };

  const flipRows = (before: Map<HTMLElement, DOMRect>) => {
    if (reducedMotion()) return;
    rowsAll().forEach((row) => {
      if (!drag || row === drag.row) return;
      const old = before.get(row);
      if (!old) return;
      const box = row.getBoundingClientRect();
      const dy = old.top - box.top;
      if (Math.abs(dy) < 1) return;
      const rowFlip = row as FlipRow;
      rowFlip.__wbFlip?.cancel();
      if (typeof row.animate !== 'function') return;
      const anim = row.animate(
        [{ transform: `translateY(${dy}px)` }, { transform: 'translateY(0)' }],
        { duration: 220, easing: 'cubic-bezier(0.16, 1, 0.3, 1)' },
      );
      rowFlip.__wbFlip = anim;
      anim.finished.catch(() => {}).finally(() => {
        if (rowFlip.__wbFlip === anim) rowFlip.__wbFlip = undefined;
      });
    });
  };

  const nextAccount = (dir: 'next' | 'prev') => {
    if (!drag || !drag.placeholder) return null;
    let n: Element | null = dir === 'next'
      ? drag.placeholder.nextElementSibling
      : drag.placeholder.previousElementSibling;
    while (n && !(n.classList.contains('wb-account') && (n as HTMLElement).dataset.account && n !== drag.row)) {
      n = dir === 'next' ? n.nextElementSibling : n.previousElementSibling;
    }
    return n as HTMLElement | null;
  };

  const movePlaceholder = (target: HTMLElement, where: 'before' | 'after') => {
    if (!drag || !drag.placeholder) return;
    const before = captureRects();
    if (where === 'after') target.after(drag.placeholder);
    else target.before(drag.placeholder);
    flipRows(before);
  };

  const movePlaceholderToIndex = (idx: number) => {
    if (!drag || !drag.placeholder) return;
    const list = accountRows().filter((r) => r !== drag?.row);
    const before = captureRects();
    const ph = drag.placeholder;
    if (idx < list.length) list[idx].before(ph);
    else if (list.length) list[list.length - 1].after(ph);
    flipRows(before);
  };

  const rubber = (over: number, dim: number) => (over * dim * 0.55) / (dim + 0.55 * Math.abs(over));
  const projection = (v: number, d = 0.998) => (v / 1000) * d / (1 - d);

  const track = (y: number) => {
    if (!drag || !drag.started || drag.ending) return;
    const list = el.getBoundingClientRect();
    const anchor = list.top + drag.offsetInList - el.scrollTop;
    const min = list.top - anchor;
    const max = list.bottom - drag.rect.height - anchor;
    let want = y - drag.offset - anchor;
    if (want < min) want = min - rubber(min - want, list.height);
    else if (want > max) want = max + rubber(want - max, list.height);
    drag.currentY = want;
    drag.row.style.transform = `translateY(${want}px)`;
    const n = nextAccount('next');
    if (n) {
      const r = n.getBoundingClientRect();
      if (y > r.top + r.height / 2 + 8) {
        movePlaceholder(n, 'after');
        return;
      }
    }
    const p = nextAccount('prev');
    if (p) {
      const r = p.getBoundingClientRect();
      if (y < r.top + r.height / 2 - 8) movePlaceholder(p, 'before');
    }
  };

  const onMove = (ev: PointerEvent) => {
    if (!drag || drag.ending || ev.pointerId !== drag.pointerId) return;
    if (ev.pointerType === 'mouse' && ev.buttons === 0) {
      cleanup();
      return;
    }
    if (!drag.row.isConnected || (drag.placeholder && !drag.placeholder.isConnected)) {
      cleanup();
      return;
    }
    const y = ev.clientY;
    if (!drag.started) {
      if (Math.abs(y - drag.startY) < 4) return;
      drag.started = true;
      const rect = drag.row.getBoundingClientRect();
      drag.rect = rect;
      drag.offset = y - rect.top;
      if (getComputedStyle(el).position === 'static') {
        el.style.position = 'relative';
        drag.listRelative = true;
      }
      const listRect = el.getBoundingClientRect();
      drag.offsetInList = rect.top - listRect.top + el.scrollTop;
      const ph = document.createElement('div');
      ph.className = 'wb-account-placeholder';
      ph.style.height = `${rect.height}px`;
      // 列表用 flex gap 排距：占位符无需再补 margin（保留 0 以兼容旧样式）
      ph.style.marginBottom = getComputedStyle(drag.row).marginBottom;
      drag.row.parentNode?.insertBefore(ph, drag.row);
      drag.placeholder = ph;
      drag.row.classList.add('wb-account-pointer-drag');
      drag.row.style.top = `${drag.offsetInList}px`;
      drag.row.style.left = `${rect.left - listRect.left}px`;
      drag.row.style.width = `${rect.width}px`;
      drag.row.style.height = `${rect.height}px`;
      drag.row.style.marginBottom = '0px';
    }
    const now = performance.now();
    drag.samples.push({ y, t: now });
    while (drag.samples.length > 2 && now - drag.samples[0].t > 120) drag.samples.shift();
    const a = drag.samples[0];
    const b = drag.samples[drag.samples.length - 1];
    drag.velocity = b.t > a.t ? ((b.y - a.y) / (b.t - a.t)) * 1000 : 0;
    drag.lastY = y;
    track(y);
  };

  const onUp = (ev: PointerEvent) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    finish(false);
  };
  const onCancel = (ev: PointerEvent) => {
    if (!drag || ev.pointerId !== drag.pointerId) return;
    finish(true);
  };
  const onBlur = () => {
    if (drag) cleanup();
  };
  const onScroll = () => {
    if (drag && drag.started && !drag.ending) track(drag.lastY);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === 'Escape' && drag) {
      e.preventDefault();
      finish(true);
    }
  };

  function cleanup() {
    const d = drag;
    if (!d) return;
    if (d.springRaf) cancelAnimationFrame(d.springRaf);
    if (d.springTimer) clearTimeout(d.springTimer);
    try {
      d.grip.releasePointerCapture(d.pointerId);
    } catch { /* 已经释放 */ }
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onCancel);
    window.removeEventListener('blur', onBlur);
    window.removeEventListener('scroll', onScroll, true);
    document.removeEventListener('scroll', onScroll, true);
    document.removeEventListener('keydown', onKey, true);
    if (d.placeholder) d.placeholder.remove();
    d.row.classList.remove('wb-account-pointer-drag');
    (['position', 'top', 'left', 'width', 'height', 'marginBottom', 'transform', 'zIndex', 'willChange', 'cursor'] as const)
      .forEach((p) => { d.row.style[p] = ''; });
    if (d.listRelative) el.style.position = '';
    drag = null;
  }

  function springRow(rowEl: HTMLElement, from: number, to: number, v0: number, done: () => void) {
    let x = from;
    let v = Math.max(-2000, Math.min(2000, v0));
    let last = performance.now();
    let ended = false;
    let timer: number | null = null;
    const settle = () => {
      if (ended) return;
      ended = true;
      if (timer) clearTimeout(timer);
      rowEl.style.transform = `translateY(${to}px)`;
      done();
    };
    const step = (now: number) => {
      const dt = Math.min(32, Math.max(1, now - last)) / 1000;
      last = now;
      const a = -320 * (x - to) - 36 * v;
      v += a * dt;
      x += v * dt;
      rowEl.style.transform = `translateY(${x}px)`;
      if (Math.abs(v) < 8 && Math.abs(x - to) < 0.5) {
        settle();
        return;
      }
      if (drag) drag.springRaf = requestAnimationFrame(step);
    };
    timer = window.setTimeout(settle, 800);
    if (drag) {
      drag.springTimer = timer;
      drag.springRaf = requestAnimationFrame(step);
    }
  }

  const finalize = (canceled: boolean, idx: number) => {
    if (!drag || drag.finalized) return;
    drag.finalized = true;
    const listAccounts = accountRows().filter((r) => r !== drag?.row);
    const target = idx < listAccounts.length ? listAccounts[idx] : listAccounts[listAccounts.length - 1];
    const targetName = target ? target.dataset.account || '' : '';
    const before = idx < listAccounts.length;
    const d = drag;
    const parent = d.placeholder && d.placeholder.parentNode;
    if (parent && d.row.isConnected) parent.insertBefore(d.row, d.placeholder as Node);
    if (d.placeholder) d.placeholder.remove();
    cleanup();
    if (parent && d.row.isConnected && !canceled && targetName && idx !== d.originalIndex) {
      onPlace(d.file, targetName, before);
    }
  };

  const finish = (canceled: boolean) => {
    if (!drag || drag.ending) return;
    if (!drag.row.isConnected || (drag.started && (!drag.placeholder || !drag.placeholder.isConnected))) {
      cleanup();
      return;
    }
    drag.ending = true;
    if (!drag.started) {
      cleanup();
      return;
    }
    const list = el.getBoundingClientRect();
    const projected = Math.max(list.top, Math.min(list.bottom, drag.lastY + projection(drag.velocity)));
    const listAccounts = accountRows().filter((r) => r !== drag?.row);
    let idx = listAccounts.findIndex((r) => {
      const b = r.getBoundingClientRect();
      return projected < b.top + b.height / 2;
    });
    if (idx < 0) idx = listAccounts.length;
    if (canceled) idx = drag.originalIndex;
    movePlaceholderToIndex(idx);
    if (!drag || !drag.placeholder || !drag.placeholder.isConnected) {
      cleanup();
      return;
    }
    const anchor = list.top + drag.offsetInList - el.scrollTop;
    const targetY = drag.placeholder.getBoundingClientRect().top - anchor;
    const done = () => finalize(canceled, idx);
    if (reducedMotion()) {
      drag.row.style.transform = `translateY(${targetY}px)`;
      done();
      return;
    }
    springRow(drag.row, drag.currentY, targetY, drag.velocity, done);
  };

  const disposers: Array<() => void> = [];
  for (const grip of el.querySelectorAll<HTMLElement>('.wb-grip[data-account]')) {
    const row = grip.closest<HTMLElement>('.wb-account');
    if (!row || !row.dataset.account) continue;
    const onDown = (ev: PointerEvent) => {
      if (ev.button !== 0 || drag) return;
      const rect = row.getBoundingClientRect();
      drag = {
        pointerId: ev.pointerId,
        grip,
        row,
        file: row.dataset.account || '',
        rect,
        offset: ev.clientY - rect.top,
        offsetInList: rect.top - el.getBoundingClientRect().top + el.scrollTop,
        startY: ev.clientY,
        lastY: ev.clientY,
        currentY: 0,
        velocity: 0,
        samples: [],
        started: false,
        ending: false,
        finalized: false,
        placeholder: null,
        originalIndex: accountRows().indexOf(row),
        springRaf: 0,
        springTimer: null,
        listRelative: false,
      };
      try {
        grip.setPointerCapture(ev.pointerId);
      } catch { /* 退化到 window 监听 */ }
      ev.preventDefault();
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      window.addEventListener('blur', onBlur);
      window.addEventListener('scroll', onScroll, true);
      document.addEventListener('scroll', onScroll, true);
      document.addEventListener('keydown', onKey, true);
    };
    grip.addEventListener('pointerdown', onDown);
    disposers.push(() => {
      grip.removeEventListener('pointerdown', onDown);
      if (drag && drag.grip === grip) cleanup();
    });
  }
  return () => {
    for (const dispose of disposers) dispose();
  };
}
