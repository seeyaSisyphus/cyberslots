import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import {
  COMPOSER_EXPAND_EASE,
  computeComposerExpandDurationMs,
  deriveComposerExpandPhase,
  DESKTOP_INPUT_OVERFLOW_HEIGHT,
  isOverExpandLineThreshold,
  type ComposerExpandPhase,
} from '@shared/composerExpand';
import { latestLegacyEscapeOrder } from '../layers/escapeOrder';
import { useLayerEscape } from '../layers/useLayerEscape';
import { useOverlayHostStore } from '../store/overlayHostStore';

export interface UseComposerExpandOptions {
  sessionId: string;
  text: string;
  disabled?: boolean;
  /** 会话进入待审批态（上升沿）时自动收起原地上浮框，确保上方 PermissionSheet 即时可见。 */
  awaitingApproval?: boolean;
  /** 测量收缩态编辑宿主是否已发生纵向软折行超阈值。 */
  readScrollOverflow?: () => boolean;
  /** 从菜单触发展开后恢复编辑宿主焦点与落点。 */
  onFocusEditor?: () => void;
}

export interface ComposerExpandController {
  expanded: boolean;
  /** 收缩态外框实测高度（上浮期间用于底部等高占位，保证消息滚动区 0px 跳变）。 */
  collapsedHeight: number;
  /** 是否满足右上角快捷收放钮显现条件（已放大 或 内容超过 3 行）。 */
  showCornerToggle: boolean;
  slotRef: RefObject<HTMLDivElement>;
  expand: () => void;
  collapse: () => void;
  toggle: () => void;
  /** 编辑框内按 Esc 时是否允许直接收起（上层存在灯箱或下拉浮层时让位）。 */
  canEscapeCollapse: () => boolean;
}

const DEFAULT_SLOT_HEIGHT = 104;

/**
 * useComposerExpand — 桌面端 Composer「原地上浮放大」高内聚状态机。
 *
 * 职责单一：管理单实例上浮态、底部等高占位测量、超出 3 行检测、待审批上升沿让位，
 * 以及与全局 LayerEscape / Dropdown 栈的 Esc 优先级协同。
 */
export function useComposerExpand({
  sessionId,
  text,
  disabled = false,
  awaitingApproval = false,
  readScrollOverflow,
  onFocusEditor,
}: UseComposerExpandOptions): ComposerExpandController {
  const [expanded, setExpanded] = useState(false);
  const [collapsedHeight, setCollapsedHeight] = useState(DEFAULT_SLOT_HEIGHT);
  const [scrollOverflow, setScrollOverflow] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);
  const focusOnNextExpandRef = useRef(false);

  const focusEditorRef = useRef(onFocusEditor);
  focusEditorRef.current = onFocusEditor;
  const readOverflowRef = useRef(readScrollOverflow);
  readOverflowRef.current = readScrollOverflow;

  // 切会话或进入已归档只读态时复位上浮态。
  const prevSessionIdRef = useRef(sessionId);
  useEffect(() => {
    if (prevSessionIdRef.current === sessionId) return;
    prevSessionIdRef.current = sessionId;
    if (slotRef.current) slotRef.current.dataset.composerInstant = '1';
    setExpanded(false);
  }, [sessionId]);

  const prevDisabledRef = useRef(disabled);
  useEffect(() => {
    if (disabled && !prevDisabledRef.current) {
      if (slotRef.current) slotRef.current.dataset.composerInstant = '1';
      setExpanded(false);
    }
    prevDisabledRef.current = disabled;
  }, [disabled]);

  // 新的工具审批/提问到达（上升沿）自动收起，避免遮挡上方内联 PermissionSheet。
  const prevAwaitingRef = useRef(awaitingApproval);
  useEffect(() => {
    if (awaitingApproval && !prevAwaitingRef.current) {
      setExpanded(false);
    }
    prevAwaitingRef.current = awaitingApproval;
  }, [awaitingApproval]);

  // 收缩态下实时更新软折行超阈值信号；上浮/收起动画期与展开态冻结测量，避免打断高度插值。
  useLayoutEffect(() => {
    if (expanded) return;
    const slotEl = slotRef.current;
    if (slotEl?.dataset.composerFloating === '1') {
      const syncOnCollapsed = (): void => {
        setScrollOverflow(readOverflowRef.current?.() ?? false);
      };
      slotEl.addEventListener('composer-collapsed', syncOnCollapsed, { once: true });
      return () => slotEl.removeEventListener('composer-collapsed', syncOnCollapsed);
    }
    const over = readOverflowRef.current?.() ?? false;
    setScrollOverflow(over);
  }, [text, expanded]);

  // 从菜单展开后在同一提交布局阶段恢复 ChipInput 焦点与落点（契约 172）。
  useLayoutEffect(() => {
    if (!expanded || !focusOnNextExpandRef.current) return;
    focusOnNextExpandRef.current = false;
    focusEditorRef.current?.();
  }, [expanded]);

  const collapse = useCallback((): void => {
    setExpanded(false);
  }, []);

  const expand = useCallback((): void => {
    if (disabled) return;
    const h = slotRef.current?.offsetHeight;
    if (h && h > 0) setCollapsedHeight(h);
    focusOnNextExpandRef.current = true;
    setExpanded(true);
  }, [disabled]);

  const toggle = useCallback((): void => {
    if (expanded) collapse();
    else expand();
  }, [expanded, collapse, expand]);

  // 焦点不在编辑框内时由全局 LayerEscape 按列内层序收起（低于灯箱 z-50 与更晚打开的下拉菜单）。
  useLayerEscape(expanded, collapse, {
    scope: 'column',
    priority: 30,
  });
  const canEscapeCollapse = useCallback((): boolean => {
    if (!expanded) return false;
    // 灯箱 / 确认弹窗（LayerSurface）或下拉菜单（Dropdown useEscClose）在上方打开时让位。
    if (useOverlayHostStore.getState().activeCount > 0) return false;
    if (latestLegacyEscapeOrder() !== null) return false;
    return true;
  }, [expanded]);

  const showCornerToggle = expanded || isOverExpandLineThreshold(text, scrollOverflow);

  return {
    expanded,
    collapsedHeight,
    showCornerToggle,
    slotRef,
    expand,
    collapse,
    toggle,
    canEscapeCollapse,
  };
}

/** 桌面端上浮卡片相对会话列的上下内缩总和（top 8px + bottom 20px = 28px）。 */
const DESKTOP_FLOAT_INSET_Y = 28;
const DESKTOP_EXPANDED_CSS_HEIGHT = `calc(100% - ${DESKTOP_FLOAT_INSET_Y}px)`;

/**
 * 桌面端 Composer 原地上浮与收起高度插值状态机：
 * - 周边内容（TopRails、消息流）原位不动、零卸载，上浮卡片纯靠层叠覆盖下方内容；
 * - 首帧在 `useLayoutEffect` 锁定起始像素高度，经双 `requestAnimationFrame` 待首帧提交合成层后再挂 `transition` 推向目标高度，杜绝同帧切换 `position` 导致过渡被吞；
 * - 落定于 `expanded` 或 `collapsed` 后清除内联 `height` 与 `transition`，保证窗口与右侧面板缩放 0ms 瞬时跟随。
 */
export function useComposerFloatMotion(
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
      if (prevPhase !== 'collapsed') {
        slotEl.dispatchEvent(new Event('composer-collapsed'));
      }
      return;
    }
    if (phase === 'expanded') {
      delete slotEl.dataset.composerInstant;
      slotEl.style.transition = '';
      slotEl.style.height = DESKTOP_EXPANDED_CSS_HEIGHT;
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = '1';
      }
      return;
    }

    const isExpanding = phase === 'expanding';
    if (slotEl.dataset.composerInstant === '1') {
      delete slotEl.dataset.composerInstant;
      slotEl.style.transition = '';
      slotEl.style.height = isExpanding ? DESKTOP_EXPANDED_CSS_HEIGHT : '';
      setVisualPhase(isExpanding ? 'expanded' : 'collapsed');
      return;
    }

    const measureNaturalHeight = (): number => {
      slotEl.dataset.composerMeasure = '1';
      slotEl.style.transition = 'none';
      slotEl.style.height = 'auto';
      const h = slotEl.getBoundingClientRect().height;
      delete slotEl.dataset.composerMeasure;
      return h;
    };

    const hostEl = outerRef.current?.parentElement ?? slotEl.parentElement;
    const rawHostHeight = hostEl ? hostEl.clientHeight : 0;
    const expandedTargetH =
      rawHostHeight > DESKTOP_FLOAT_INSET_Y ? rawHostHeight - DESKTOP_FLOAT_INSET_Y : 0;
    const currentRectH = slotEl.getBoundingClientRect().height;
    const naturalH = measureNaturalHeight();
    const fromHeight = isExpanding
      ? prevPhase === 'collapsing'
        ? currentRectH
        : naturalH
      : prevPhase === 'expanded'
        ? expandedTargetH
        : currentRectH;
    const toHeight = isExpanding ? expandedTargetH : naturalH;
    if (placeholderRef.current && naturalH > 0) {
      placeholderRef.current.style.height = `${naturalH}px`;
    }

    const fromOpacity = isExpanding
      ? prevPhase === 'collapsing' && backdropEl
        ? getComputedStyle(backdropEl).opacity || '0'
        : '0'
      : prevPhase === 'expanding' && backdropEl
        ? getComputedStyle(backdropEl).opacity || '1'
        : '1';
    const toOpacity = isExpanding ? '1' : '0';

    // 优先遵循应用设置的动效包；仅当显式配置 off 时才短路过渡，防 Windows 媒体查询策略误杀。
    const isMotionOff =
      typeof document !== 'undefined' &&
      document.documentElement.dataset.motionPack === 'off';
    const durationMs = isMotionOff
      ? 0
      : computeComposerExpandDurationMs(toHeight - fromHeight, isExpanding);

    if (durationMs <= 0 || expandedTargetH <= 0) {
      slotEl.style.transition = '';
      slotEl.style.height = isExpanding ? DESKTOP_EXPANDED_CSS_HEIGHT : '';
      if (backdropEl) {
        backdropEl.style.transition = '';
        backdropEl.style.opacity = toOpacity;
      }
      setVisualPhase(isExpanding ? 'expanded' : 'collapsed');
      return;
    }

    setVisualPhase(phase);
    const ease = `var(--ease-spring, ${COMPOSER_EXPAND_EASE})`;
    // 1. 锁定起始像素高度，强制浏览器同步重排（Force Layout Flush）将首帧固化进渲染管线，
    // 彻底根除 Windows DWM 硬件加速合成器将高度初值与终值批量合并导致跳过动画的缺陷。
    slotEl.style.transition = 'none';
    slotEl.style.height = `${fromHeight}px`;
    if (backdropEl) {
      backdropEl.style.transition = 'none';
      backdropEl.style.opacity = fromOpacity;
    }
    void slotEl.offsetHeight;

    let settled = false;
    let settledTargetH = toHeight;
    let rafId: number | undefined;
    let timer: number | undefined;

    const settle = (): void => {
      if (settled) return;
      settled = true;
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      clearTimeout(timer);
      ro?.disconnect();
      slotEl.removeEventListener('transitionend', onEnd);
      slotEl.style.transition = '';
      // 展开落定切换为 calc(100% - 28px) 随窗口缩放 0ms 瞬时自适应，且收起点击瞬间不会坍塌；
      // 收起落定瞬间维持目标像素高度（settledTargetH），严禁在 React 异步提交 phase='collapsed' 移除 data-composer-floating='1' 之前抢先清空 height=''：
      // 否则在 transitionend/setTimeout 与 React MessageChannel 提交之间的渲染帧内，
      // 卡片仍带 data-composer-floating='1'（[data-composer-input] 为 flex:1; max-height:none; min-height:0），
      // 提前清空 height='' 会导致多行文本瞬间撑开至全高或单行文本瞬间塌缩，下一帧再弹回造成收起结束闪烁；
      // 待 React 同步提交 phase==='collapsed' 时，由上方 useLayoutEffect 在移除 floating 的同一帧原子清空 height=''。
      slotEl.style.height = isExpanding ? DESKTOP_EXPANDED_CSS_HEIGHT : `${settledTargetH}px`;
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

    // 2. 首帧确立后立即挂载阻尼缓动曲线并将高度推向目标值，启动平滑补间过渡。
    rafId = requestAnimationFrame(() => {
      rafId = undefined;
      if (settled) return;
      const liveHostH = hostEl ? hostEl.clientHeight : rawHostHeight;
      const liveTargetH = isExpanding
        ? Math.max(fromHeight, liveHostH - DESKTOP_FLOAT_INSET_Y)
        : toHeight;
      settledTargetH = liveTargetH;
      slotEl.style.transition = `height ${durationMs}ms ${ease}`;
      slotEl.style.height = `${liveTargetH}px`;
      if (backdropEl) {
        backdropEl.style.transition = `opacity ${durationMs}ms ${ease}`;
        backdropEl.style.opacity = toOpacity;
      }
      timer = window.setTimeout(settle, durationMs + 60);
    });

    const ro =
      isExpanding && hostEl && typeof ResizeObserver === 'function'
        ? new ResizeObserver(() => {
            if (rafId !== undefined || settled) return;
            const nextH = hostEl.clientHeight - DESKTOP_FLOAT_INSET_Y;
            if (nextH > 0) {
              settledTargetH = nextH;
              slotEl.style.height = `${nextH}px`;
            }
          })
        : null;
    ro?.observe(hostEl!);
    return () => {
      settled = true;
      if (rafId !== undefined) cancelAnimationFrame(rafId);
      clearTimeout(timer);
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

export { DESKTOP_INPUT_OVERFLOW_HEIGHT };
