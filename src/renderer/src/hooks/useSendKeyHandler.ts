import { useCallback, type KeyboardEvent } from 'react';

import { shouldTriggerSendKey, type SendKeyMode } from '@shared/sendKey';

export interface UseSendKeyHandlerOptions {
  /** 发送快捷键模式（`'enter'` 或 `'ctrl-enter'`）；默认 `'enter'`。 */
  mode?: SendKeyMode | string;
  /** 命中发送组合键时的回调。 */
  onSend: () => void;
  /** 禁用发送与 Esc 处理（如只读/发送中）；默认 false。 */
  disabled?: boolean;
  /** 是否在命中发送 / Esc 时调用 `preventDefault()`；默认 true。 */
  preventDefault?: boolean;
  /** 可选 Esc 回调（组词阶段自动忽略）。 */
  onEscape?: () => void;
}

/**
 * 桌面输入框统一的 Enter / Ctrl+Enter / Esc 键盘发送处理器（自动防护 IME `isComposing`）。
 */
export function useSendKeyHandler<T extends HTMLElement = HTMLElement>({
  mode = 'enter',
  onSend,
  disabled = false,
  preventDefault = true,
  onEscape,
}: UseSendKeyHandlerOptions): (e: KeyboardEvent<T>) => void {
  return useCallback(
    (e: KeyboardEvent<T>) => {
      if (disabled || e.nativeEvent?.isComposing) return;
      if (e.key === 'Escape' && onEscape) {
        if (preventDefault) e.preventDefault();
        onEscape();
        return;
      }
      if (!shouldTriggerSendKey(e, mode)) return;
      if (preventDefault) e.preventDefault();
      onSend();
    },
    [mode, onSend, disabled, preventDefault, onEscape],
  );
}
