import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import {
  COMPOSER_EXPAND_EASE,
  computeCollapsedInputHeight,
  computeComposerExpandDurationMs,
  deriveComposerExpandPhase,
  isOverExpandLineThreshold,
  MOBILE_INPUT_THREE_LINE_HEIGHT,
  resolveExpandedCaret,
  type CaretRange,
  type ComposerExpandPhase,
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

  // 切会话或进入只读态时瞬时复位展开态与上一会话的落点记忆（不播收起动画）。
  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    if (slotRef.current) slotRef.current.dataset.composerInstant = '1';
    setExpanded(false);
    inputCaretRef.current = null;
  }, [sessionId]);

  const prevDisabledRef = useRef(disabled);
  useEffect(() => {
    if (disabled && !prevDisabledRef.current) {
      if (slotRef.current) slotRef.current.dataset.composerInstant = '1';
      setExpanded(false);
    }
    prevDisabledRef.current = disabled;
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
    const prevFlex = el.style.flex;
    const prevMinH = el.style.minHeight;
    const prevMaxH = el.style.maxHeight;
    el.style.flex = 'none';
    el.style.minHeight = '0px';
    el.style.maxHeight = 'none';
    el.style.height = 'auto';
    const rawScrollHeight = el.scrollHeight;
    el.style.flex = prevFlex;
    el.style.minHeight = prevMinH;
    el.style.maxHeight = prevMaxH;
    const nextHeight = computeCollapsedInputHeight(rawScrollHeight);
    el.style.height = `${nextHeight}px`;
    if (prevScrollTop > 0) {
      el.scrollTop = prevScrollTop;
    }
    setScrollOverThree(rawScrollHeight > MOBILE_INPUT_THREE_LINE_HEIGHT);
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

/**
 * 移动端输入框原地上浮与收起过渡状态机：
 * - 动画期间底边锁定 `bottom: 0`（紧贴软键盘/安全区），仅插值外层像素 `height` 与毛玻璃背景 `opacity`；
 * - 展开途中若软键盘瞬时弹出收缩父容器，`bottom: 0` 与 `max-h-full` 同帧跟手，ResizeObserver 同步重定向目标高度；
 * - 落定于 `expanded` 后清除内联 `height` 与 `transition`，交回纯 `inset-0`，软键盘开合保持 0ms 瞬移不变。
 */
export function useMobileComposerFloatMotion(
  expanded: boolean,
  slotRef: RefObject<HTMLDivElement>,
): {
  phase: ComposerExpandPhase;
  floating: boolean;
  backdropRef: RefObject<HTMLDivElement>;
} {
  const [visualPhase, setVisualPhase] = useState<ComposerExpandPhase>(() =>
    expanded ? 'expanded' : 'collapsed',
  );
  const backdropRef = useRef<HTMLDivElement>(null);
  const phase = deriveComposerExpandPhase(expanded, visualPhase);
  const prevPhaseRef = useRef<ComposerExpandPhase>(phase);

  useLayoutEffect(() => {
    const slotEl = slotRef.current;
    const backdropEl = backdropRef.current;
    const prevPhase = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    if (!slotEl) return;

    if (phase === 'collapsed' || phase === 'expanded') {
      delete slotEl.dataset.composerInstant;
      slotEl.style.transition = '';
      slotEl.style.height = '';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = phase === 'expanded' ? '1' : '0';
      }
      return;
    }

    const isExpanding = phase === 'expanding';
    if (slotEl.dataset.composerInstant === '1') {
      delete slotEl.dataset.composerInstant;
      slotEl.style.transition = '';
      slotEl.style.height = '';
      setVisualPhase(isExpanding ? 'expanded' : 'collapsed');
      return;
    }

    const measureNaturalHeight = (): number => {
      slotEl.dataset.composerMeasure = '1';
      slotEl.style.transition = 'none';
      slotEl.style.height = 'auto';
      const ta = slotEl.querySelector<HTMLTextAreaElement>('textarea');
      const hadInlineHeight = !!ta?.style.height;
      if (ta && !hadInlineHeight) {
        ta.style.height = 'auto';
        ta.style.height = `${computeCollapsedInputHeight(ta.scrollHeight)}px`;
      }
      const h = slotEl.getBoundingClientRect().height;
      if (ta && !hadInlineHeight) {
        ta.style.height = '';
      }
      delete slotEl.dataset.composerMeasure;
      return h;
    };

    const hostEl = slotEl.parentElement;
    const hostHeight = hostEl ? hostEl.clientHeight : 0;
    const fromHeight = isExpanding
      ? prevPhase === 'collapsing'
        ? slotEl.getBoundingClientRect().height
        : measureNaturalHeight()
      : prevPhase === 'expanded'
        ? hostHeight
        : slotEl.getBoundingClientRect().height;
    const toHeight = isExpanding ? hostHeight : measureNaturalHeight();
    const fromOpacity = isExpanding
      ? prevPhase === 'collapsing' && backdropEl
        ? getComputedStyle(backdropEl).opacity || '0'
        : '0'
      : prevPhase === 'expanding' && backdropEl
        ? getComputedStyle(backdropEl).opacity || '1'
        : '1';
    const toOpacity = isExpanding ? '1' : '0';

    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const durationMs = reduced ? 0 : computeComposerExpandDurationMs(toHeight - fromHeight, isExpanding);

    if (durationMs <= 0 || hostHeight <= 0) {
      slotEl.style.transition = '';
      slotEl.style.height = '';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = toOpacity;
      }
      setVisualPhase(isExpanding ? 'expanded' : 'collapsed');
      return;
    }

    setVisualPhase(phase);
    slotEl.style.transition = 'none';
    slotEl.style.height = `${fromHeight}px`;
    if (backdropEl) {
      backdropEl.style.transition = 'none';
      backdropEl.style.opacity = fromOpacity;
    }
    void slotEl.offsetHeight;

    slotEl.style.transition = `height ${durationMs}ms ${COMPOSER_EXPAND_EASE}`;
    slotEl.style.height = `${toHeight}px`;
    if (backdropEl) {
      backdropEl.style.transition = `opacity ${durationMs}ms ${COMPOSER_EXPAND_EASE}`;
      backdropEl.style.opacity = toOpacity;
    }

    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ro?.disconnect();
      slotEl.removeEventListener('transitionend', onEnd);
      slotEl.style.transition = '';
      slotEl.style.height = '';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = toOpacity;
      }
      setVisualPhase(isExpanding ? 'expanded' : 'collapsed');
    };
    const onEnd = (e: TransitionEvent): void => {
      if (e.target !== slotEl || e.propertyName !== 'height') return;
      settle();
    };
    slotEl.addEventListener('transitionend', onEnd);
    const timer = setTimeout(settle, durationMs + 60);
    const ro =
      isExpanding && hostEl && typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            const nextH = hostEl.clientHeight;
            if (nextH > 0) slotEl.style.height = `${nextH}px`;
          })
        : null;
    ro?.observe(hostEl!);

    return () => {
      settled = true;
      clearTimeout(timer);
      ro?.disconnect();
      slotEl.removeEventListener('transitionend', onEnd);
    };
  }, [phase, slotRef]);

  return {
    phase,
    floating: phase !== 'collapsed',
    backdropRef,
  };
}
