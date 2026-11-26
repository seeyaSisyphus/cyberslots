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
    if (!alreadyFocused && slotRef.current) {
      slotRef.current.dataset.composerKbWake = '1';
    }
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
 * - 周边内容（topRails、消息流）原位不动、零卸载，上浮卡片纯靠层叠覆盖下方内容；
 * - 首帧在 `useLayoutEffect` 锁定起始像素高度，经双 `requestAnimationFrame` 待首帧提交合成层后再推向目标高度；
 * - 从失焦态（如 `＋ -> 放大输入框`）展开唤醒软键盘导致宿主高度骤缩时，底边 0ms 瞬时贴合键盘顶缘，并从键盘上方收缩高度重新平滑上浮至顶栏；
 * - 落定于 `expanded` 或 `collapsed` 后清除内联 `height` 与 `transition`，软键盘开合保持 0ms 瞬移不变。
 */
export function useMobileComposerFloatMotion(
  expanded: boolean,
  slotRef: RefObject<HTMLDivElement>,
  outerRef: RefObject<HTMLDivElement>,
): {
  phase: ComposerExpandPhase;
  floating: boolean;
  backdropRef: RefObject<HTMLDivElement>;
  placeholderRef: RefObject<HTMLDivElement>;
} {
  const [visualPhase, setVisualPhase] = useState<ComposerExpandPhase>(() =>
    expanded ? 'expanded' : 'collapsed',
  );
  const backdropRef = useRef<HTMLDivElement>(null);
  const placeholderRef = useRef<HTMLDivElement>(null);
  const phase = deriveComposerExpandPhase(expanded, visualPhase);
  const prevPhaseRef = useRef<ComposerExpandPhase>(phase);

  useLayoutEffect(() => {
    const slotEl = slotRef.current;
    const backdropEl = backdropRef.current;
    const prevPhase = prevPhaseRef.current;
    prevPhaseRef.current = phase;
    if (!slotEl) return;

    if (phase === 'collapsed') {
      delete slotEl.dataset.composerInstant;
      slotEl.style.transition = '';
      slotEl.style.height = '';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = '0';
      }
      return;
    }
    if (phase === 'expanded') {
      delete slotEl.dataset.composerInstant;
      slotEl.style.transition = '';
      // 展开落定态必须绑定自适应 100% 宿主高度而非固定像素值：
      // 手机端软键盘收起/弹起导致宿主容器高度翻倍或收缩时，0ms 瞬时撑满全屏，绝不残留半屏定高。
      slotEl.style.height = '100%';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = '1';
      }
      return;
    }

    const isExpanding = phase === 'expanding';
    const kbWake = isExpanding && slotEl.dataset.composerKbWake === '1';
    delete slotEl.dataset.composerKbWake;
    if (slotEl.dataset.composerInstant === '1') {
      delete slotEl.dataset.composerInstant;
      slotEl.style.transition = '';
      slotEl.style.height = isExpanding ? '100%' : '';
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

    const hostEl = outerRef.current?.parentElement ?? slotEl.parentElement;
    const hostHeight = hostEl ? hostEl.clientHeight : 0;
    const currentRectH = slotEl.getBoundingClientRect().height;
    const naturalH = measureNaturalHeight();
    const slotPadTop = Number.parseFloat(getComputedStyle(slotEl).paddingTop) || 0;
    const fromHeight = isExpanding
      ? prevPhase === 'collapsing'
        ? currentRectH
        : naturalH
      : prevPhase === 'expanded'
        ? hostHeight
        : currentRectH;
    const toHeight = isExpanding ? hostHeight : naturalH;
    if (placeholderRef.current && naturalH > 0) {
      // outerRef 已自带 pt-1，floating 态下 slotEl 同样带有 pt-1；
      // 占位块高度扣除 slotEl 自身顶部内边距，确保收起卸载占位块时 outerRef 高度残差严格为 0px。
      placeholderRef.current.style.height = `${Math.max(0, naturalH - slotPadTop)}px`;
    }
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
      slotEl.style.height = isExpanding ? '100%' : '';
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

    let settled = false;
    let settledTargetH = toHeight;
    let rafA: number | undefined;
    let rafB: number | undefined;
    let timer: number | undefined;
    let kbFallbackTimer: number | undefined;
    let lastHostH = hostHeight;

    const settle = (): void => {
      if (settled) return;
      settled = true;
      if (rafA !== undefined) cancelAnimationFrame(rafA);
      if (rafB !== undefined) cancelAnimationFrame(rafB);
      clearTimeout(timer);
      clearTimeout(kbFallbackTimer);
      ro?.disconnect();
      slotEl.removeEventListener('transitionend', onEnd);
      slotEl.style.transition = '';
      // 展开落定切换为 100% 跟随宿主高度（软键盘收起/弹起时 0ms 瞬时贴合全屏，不卡在半屏像素高度）；
      // 收起落定瞬间维持目标像素高度（settledTargetH），严禁在 React 提交 phase='collapsed' 移除 floating 前抢先清空 height=''，
      // 待上方 phase==='collapsed' 的 useLayoutEffect 在移除 floating 的同一帧原子清空 height=''。
      slotEl.style.height = isExpanding ? '100%' : `${settledTargetH}px`;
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

    const coarsePointer =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(pointer: coarse)').matches;

    rafA = requestAnimationFrame(() => {
      rafA = undefined;
      rafB = requestAnimationFrame(() => {
        rafB = undefined;
        if (settled) return;
        const liveHostH = hostEl ? hostEl.clientHeight : hostHeight;
        if (liveHostH > 0) lastHostH = liveHostH;
        // 从失焦态（如 ＋ -> 放大输入框）展开即将唤醒软键盘时，首段目标先按键盘弹起后的预估高度推进，
        // 待软键盘瞬移到位后由 ResizeObserver 无缝衔接精确高度（若连接外接键盘未弹软键盘，130ms 后平滑升满全屏），
        // 既杜绝被晚到的软键盘顶边截断吃掉动画，又消除先冲高再回弹的二次抖动。
        const liveTargetH = isExpanding
          ? kbWake && coarsePointer && liveHostH > fromHeight + 160
            ? Math.max(fromHeight + 80, Math.round(liveHostH * 0.56))
            : liveHostH > 0
              ? liveHostH
              : toHeight
          : toHeight;
        settledTargetH = liveTargetH;
        const liveDur = computeComposerExpandDurationMs(liveTargetH - fromHeight, isExpanding) || durationMs;
        slotEl.style.transition = `height ${liveDur}ms ${COMPOSER_EXPAND_EASE}`;
        slotEl.style.height = `${liveTargetH}px`;
        if (backdropEl) {
          backdropEl.style.transition = `opacity ${liveDur}ms ${COMPOSER_EXPAND_EASE}`;
          backdropEl.style.opacity = toOpacity;
        }
        timer = window.setTimeout(settle, liveDur + 80);
        if (kbWake && coarsePointer && hostEl) {
          kbFallbackTimer = window.setTimeout(() => {
            if (settled) return;
            const curHostH = hostEl.clientHeight;
            if (curHostH > 0 && curHostH >= lastHostH - 20) {
              settledTargetH = curHostH;
              slotEl.style.height = `${curHostH}px`;
              clearTimeout(timer);
              timer = window.setTimeout(settle, liveDur + 80);
            }
          }, 130);
        }
      });
    });

    const ro =
      isExpanding && hostEl && typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (rafA !== undefined || rafB !== undefined || settled) return;
            const nextH = hostEl.clientHeight;
            if (nextH <= 0 || nextH === lastHostH) return;
            lastHostH = nextH;
            settledTargetH = nextH;
            clearTimeout(kbFallbackTimer);
            const curCardH = slotEl.getBoundingClientRect().height;
            // 若软键盘瞬时弹出时卡片高度尚未超过新顶缘，直接平滑收敛到 nextH；
            // 若极端慢内核下已越过 nextH，回退至键盘上方起点平滑上浮，保证展开过程肉眼可见。
            if (curCardH >= nextH - 12 && nextH > fromHeight + 24) {
              clearTimeout(timer);
              slotEl.style.transition = 'none';
              slotEl.style.height = `${fromHeight}px`;
              void slotEl.offsetHeight;
              const nextDur = computeComposerExpandDurationMs(nextH - fromHeight, true) || durationMs;
              slotEl.style.transition = `height ${nextDur}ms ${COMPOSER_EXPAND_EASE}`;
              slotEl.style.height = `${nextH}px`;
              timer = window.setTimeout(settle, nextDur + 80);
              return;
            }
            slotEl.style.height = `${nextH}px`;
            clearTimeout(timer);
            timer = window.setTimeout(settle, durationMs + 80);
          })
        : null;
    ro?.observe(hostEl!);

    return () => {
      settled = true;
      if (rafA !== undefined) cancelAnimationFrame(rafA);
      if (rafB !== undefined) cancelAnimationFrame(rafB);
      clearTimeout(timer);
      clearTimeout(kbFallbackTimer);
      ro?.disconnect();
      slotEl.removeEventListener('transitionend', onEnd);
    };
  }, [phase, slotRef, outerRef]);

  return {
    phase,
    floating: phase !== 'collapsed',
    backdropRef,
    placeholderRef,
  };
}
