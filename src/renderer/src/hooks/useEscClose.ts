import { useEffect, useRef } from 'react';

import { latestLayerEscapeOrder } from '../layers/useLayerEscape';
import {
  isLatestLegacyEscape,
  registerLegacyEscapeEntry,
} from '../layers/escapeOrder';

/**
 * useEscClose — Escape 关闭弹层（裸 popover / 覆盖层通用）。
 * onClose 走 ref 跟随最新渲染，不进 effect 依赖：调用方传内联箭头
 * 也不会每拍重订阅。open=false 时不注册监听。
 *
 * 与 layer 栈的关系（契约 445 / MF-3）：
 * - 迁移后的浮层由 useLayerEscape 按 topmost 分发；
 * - 未迁移的 legacy 浮层（WebPermission / WebSendConfirm / SelectionViewer /
 *   RaceSetup 等）仍走本 hook。它们没有 onEscape，不在 layer entry 表里，
 *   旧实现「只要 layer 栈非空就无条件让位」会让叠在 W 层之上的对话框丢 Esc、
 *   背景层反被关闭。
 * - 现在按挂载序号比较：本浮层比整个 layer 栈更晚挂载 → 它在上层，消费 Esc；
 *   否则让位给 layer dispatcher。多个 legacy 同时打开时只有最上层消费。
 * - 没有 layer 时保持旧行为（所有打开的 legacy handler 各自关闭）。
 */
export function useEscClose(open: boolean, onClose: () => void): void {
  const ref = useRef(onClose);
  ref.current = onClose;
  useEffect(() => {
    if (!open) return;
    const entry = registerLegacyEscapeEntry(() => ref.current());
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      const layerTop = latestLayerEscapeOrder();
      if (layerTop === null) {
        // 无 layer：保持历史语义（不抢其它 legacy 的关闭）。
        ref.current();
        return;
      }
      // layer 更晚挂载 = 在本次浮层之上，让位给全局 dispatcher。
      if (layerTop > entry.order) return;
      // 本浮层在 layer 之上：只允许最上层 legacy 消费，避免一次关多个。
      if (!isLatestLegacyEscape(entry.order)) return;
      ref.current();
      e.preventDefault();
      e.stopImmediatePropagation();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      entry.unregister();
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
}
