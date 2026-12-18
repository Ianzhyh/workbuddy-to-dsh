import { useCallback, useRef } from 'react';

/**
 * Callback ref that attaches native `input` and `change` listeners directly to
 * an input/select/textarea as soon as it mounts (even inside conditional branches).
 * Keeps React state synchronized when external scripts or autofill mutate
 * `.value` / `.checked` directly and dispatch non-bubbling DOM events.
 */
export function useNativeInputSync<T extends HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(
  onSync: (el: T) => void,
) {
  const cbRef = useRef(onSync);
  cbRef.current = onSync;
  const cleanupRef = useRef<(() => void) | null>(null);

  return useCallback((el: T | null) => {
    if (cleanupRef.current) {
      cleanupRef.current();
      cleanupRef.current = null;
    }
    if (!el) return;
    const handler = (e: Event) => {
      /*
       * 冒泡事件（真实用户点击/键盘、以及测试里模拟的 `new Event('change', {bubbles:true})`）
       * React 自己的 onChange 已经会回调；这里再调一次就是同一操作双发（Switch 会一次
       * 发 2~3 个 POST）。这个钩子只需兜住 React 监听不到的**非冒泡**事件 —— 外部脚本
       * 直接改 `.value` / `.checked` 后手动 dispatch 的那种。
       */
      if (e.bubbles) return;
      cbRef.current(el);
    };
    el.addEventListener('change', handler);
    el.addEventListener('input', handler);
    cleanupRef.current = () => {
      el.removeEventListener('change', handler);
      el.removeEventListener('input', handler);
    };
  }, []);
}
