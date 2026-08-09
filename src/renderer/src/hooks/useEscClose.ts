import { useEffect, useRef } from 'react';

/**
 * useEscClose — Escape 关闭弹层（裸 popover / 覆盖层通用）。
 * onClose 走 ref 跟随最新渲染，不进 effect 依赖：调用方传内联箭头
 * 也不会每拍重订阅。open=false 时不注册监听。
 */
export function useEscClose(open: boolean, onClose: () => void): void {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') ref.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
}
