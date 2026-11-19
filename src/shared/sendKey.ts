export type SendKeyMode = 'enter' | 'ctrl-enter';

export interface SendKeyEventLike {
  readonly key: string;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly isComposing?: boolean;
  readonly nativeEvent?: { readonly isComposing?: boolean };
}

/**
 * 判断一次按键事件是否应触发「发送」：
 * - IME 组词阶段（`isComposing`）恒不触发；
 * - `'ctrl-enter'` 模式：仅 `Ctrl+Enter` 或 `Meta/Cmd+Enter` 触发；
 * - `'enter'`（默认）模式：仅裸 `Enter`（无 `Shift`/`Ctrl`/`Meta` 修饰）触发。
 */
export function shouldTriggerSendKey(e: SendKeyEventLike, mode: SendKeyMode | string = 'enter'): boolean {
  const composing = e.nativeEvent?.isComposing ?? e.isComposing ?? false;
  if (e.key !== 'Enter' || composing) return false;
  if (mode === 'ctrl-enter') return !!(e.ctrlKey || e.metaKey);
  return !e.shiftKey && !e.ctrlKey && !e.metaKey;
}
