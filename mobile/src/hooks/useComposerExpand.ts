import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import {
  computeCollapsedInputHeight,
  isOverExpandLineThreshold,
  MOBILE_INPUT_THREE_LINE_HEIGHT,
  resolveExpandedCaret,
  type CaretRange,
} from '@shared/composerExpand';
import { useBackIntercept } from './useBackIntercept';

export interface UseMobileComposerExpandOptions {
  sessionId: string;
  input: string;
  inputRef: RefObject<HTMLTextAreaElement>;
  disabled?: boolean;
}

export interface MobileComposerExpandController {
  expanded: boolean;
  /** 收缩态外层实测高度（上浮期间垫在原流位置，使消息滚动容器尺寸恒定零跳动）。 */
  collapsedSlotHeight: number;
  /** 是否超出 3 行（硬换行 >= 4 行或软折行 > 72px）。 */
  isOverThreeLines: boolean;
  slotRef: RefObject<HTMLDivElement>;
  /** 仅由用户主动交互（select/click/keyup/input）调用，记录最近落点。 */
  rememberInputCaret: (el: HTMLTextAreaElement) => void;
  expand: () => void;
  collapse: () => void;
  toggle: () => void;
}

const DEFAULT_MOBILE_SLOT_HEIGHT = 112;

/**
 * useComposerExpand — 移动端会话输入框「自适应撑高 + 光标记忆 + 原地上浮放大」高内聚状态机。
 *
 * 单实例复用同一个 `<textarea>`：
 * - 收缩态：按 `scrollHeight` 在 `52px ~ 82px` 动态撑高；
 * - 展开态：清除内联 `style.height`，交由 Flex 容器原地上浮铺满标题栏与软键盘避让区之间；
 * - 落点保真：内联按钮（`onPointerDown` 阻断失焦）保持软键盘与实时选区零闪烁；从 `＋` 菜单
 *   触发时恢复最近用户落点，从未落点则落到文末（契约 172）。
 */
export function useComposerExpand({
  sessionId,
  input,
  inputRef,
  disabled = false,
}: UseMobileComposerExpandOptions): MobileComposerExpandController {
  const [expanded, setExpanded] = useState(false);
  const [collapsedSlotHeight, setCollapsedSlotHeight] = useState(DEFAULT_MOBILE_SLOT_HEIGHT);
  const [scrollOverThree, setScrollOverThree] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);
  const inputCaretRef = useRef<CaretRange | null>(null);
  const pendingFocusHintRef = useRef<{ active: boolean; hint: CaretRange | null }>({
    active: false,
    hint: null,
  });

  // 切会话时复位展开态与上一会话的落点记忆。
  useEffect(() => {
    setExpanded(false);
    inputCaretRef.current = null;
  }, [sessionId]);

  useEffect(() => {
    if (disabled) setExpanded(false);
  }, [disabled]);

  const rememberInputCaret = useCallback((el: HTMLTextAreaElement): void => {
    const start = typeof el.selectionStart === 'number' ? el.selectionStart : 0;
    const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : start;
    inputCaretRef.current = { start, end };
  }, []);

  const adjustInputHeight = useCallback((): void => {
    const el = inputRef.current;
    if (!el) return;
    if (expanded) {
      // 原地上浮态由 CSS `min-h-0 flex-1` 撑满卡片剩余高度，必须移除内联像素高度锁。
      if (el.style.height) el.style.height = '';
      return;
    }
    const prevScrollTop = el.scrollTop;
    el.style.height = 'auto';
    const nextHeight = computeCollapsedInputHeight(el.scrollHeight);
    el.style.height = `${nextHeight}px`;
    if (prevScrollTop > 0) {
      el.scrollTop = prevScrollTop;
    }
    setScrollOverThree(el.scrollHeight > MOBILE_INPUT_THREE_LINE_HEIGHT);
  }, [expanded, inputRef]);

  useLayoutEffect(() => {
    adjustInputHeight();
  }, [input, adjustInputHeight]);

  useEffect(() => {
    window.addEventListener('resize', adjustInputHeight);
    return () => window.removeEventListener('resize', adjustInputHeight);
  }, [adjustInputHeight]);

  // 展开瞬间若编辑框未持有焦点（如从 ＋ 菜单点入），在同一提交布局阶段聚焦并恢复落点。
  useLayoutEffect(() => {
    if (!expanded || !pendingFocusHintRef.current.active) return;
    const { hint } = pendingFocusHintRef.current;
    pendingFocusHintRef.current = { active: false, hint: null };
    const el = inputRef.current;
    if (!el) return;
    if (document.activeElement !== el) {
      try {
        el.focus({ preventScroll: true });
      } catch {
        el.focus();
      }
    }
    const { start, end } = resolveExpandedCaret(el.value.length, hint);
    try {
      el.setSelectionRange(start, end);
    } catch {
      /* 极端内核不支持 setSelectionRange 时静默降级 */
    }
    inputCaretRef.current = { start, end };
  }, [expanded, inputRef]);

  const collapse = useCallback((): void => {
    setExpanded(false);
  }, []);

  const expand = useCallback((): void => {
    if (disabled) return;
    const h = slotRef.current?.offsetHeight;
    if (h && h > 0) setCollapsedSlotHeight(h);
    const el = inputRef.current;
    const alreadyFocused = !!el && document.activeElement === el;
    const live: CaretRange | null =
      alreadyFocused && typeof el.selectionStart === 'number'
        ? {
            start: el.selectionStart,
            end: typeof el.selectionEnd === 'number' ? el.selectionEnd : el.selectionStart,
          }
        : null;
    pendingFocusHintRef.current = {
      // 已聚焦且已有用户落点（如按住防失焦的内联放大钮）时直接保留实时选区；
      // 失焦状态（从 ＋ 菜单进入）或从未产生过用户落点的恢复草稿走统一落点归一。
      active: !alreadyFocused || inputCaretRef.current === null,
      hint: live ?? inputCaretRef.current,
    };
    setExpanded(true);
  }, [disabled, inputRef]);

  const toggle = useCallback((): void => {
    if (expanded) collapse();
    else expand();
  }, [expanded, collapse, expand]);

  // 系统返回键自包含拦截（契约 59）：左滑返回只收起原地上浮框，不退出当前会话。
  useBackIntercept(expanded, collapse, { modal: 'expanded-input' });

  const isOverThreeLines = isOverExpandLineThreshold(input, scrollOverThree);

  return {
    expanded,
    collapsedSlotHeight,
    isOverThreeLines,
    slotRef,
    rememberInputCaret,
    expand,
    collapse,
    toggle,
  };
}
