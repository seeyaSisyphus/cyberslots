import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';

import { DESKTOP_INPUT_OVERFLOW_HEIGHT, isOverExpandLineThreshold } from '@shared/composerExpand';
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
  useEffect(() => {
    setExpanded(false);
  }, [sessionId]);

  useEffect(() => {
    if (disabled) setExpanded(false);
  }, [disabled]);

  // 新的工具审批/提问到达（上升沿）自动收起，避免遮挡上方内联 PermissionSheet。
  const prevAwaitingRef = useRef(awaitingApproval);
  useEffect(() => {
    if (awaitingApproval && !prevAwaitingRef.current) {
      setExpanded(false);
    }
    prevAwaitingRef.current = awaitingApproval;
  }, [awaitingApproval]);

  // 收缩态下实时更新软折行超阈值信号；展开态下冻结测量（此时高度已被 flex-1 拉满）。
  useLayoutEffect(() => {
    if (expanded) return;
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

export { DESKTOP_INPUT_OVERFLOW_HEIGHT };
