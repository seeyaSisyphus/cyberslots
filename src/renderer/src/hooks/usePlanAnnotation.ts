/**
 * usePlanAnnotation — 桌面端「计划批注」DOM 选区、高亮测量与弹窗监听 Hook
 * （`PlanDocPanel` 与 `PermissionSheet` 共用）。
 *
 * 状态机、缓存切换守卫与增删逻辑委托 `@shared-ui/hooks/usePlanAnnotationState`
 * 保持与手机端 100% 同源；此处仅负责桌面 DOM 坐标系、ResizeObserver、外部点击与 Esc。
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  findTextRange,
  type PlanAnnotation,
  type PlanAnnotationHighlight,
  type PlanAnnotationPopup,
} from '@shared/planAnnotation';
import { usePlanAnnotationState } from '@shared-ui/hooks/usePlanAnnotationState';

export interface UseDesktopPlanAnnotationOptions {
  readonly cacheKey: string;
  readonly body: string | undefined;
  /** 面板显式宽度（如 PlanDocPanel `width` prop）；缺省按测量容器宽度限制弹窗右边界。 */
  readonly panelWidth?: number;
  /** 可选外部定位容器（如 PlanDocPanel 的 `aside` `panelRef`）；缺省定位在 `scrollBodyRef` 内容坐标系内。 */
  readonly useOuterContainer?: boolean;
  /** 选中文字后是否延后 0ms 读取 selection（PermissionSheet 需要，PlanDocPanel 可同步读取）。 */
  readonly delaySelectionMs?: number | null;
  /** 弹窗最小安全右边距（默认 280）。 */
  readonly popupRightInset?: number;
  readonly getInitialFootInput?: (cacheKey: string) => string;
  readonly getInitialPopupDraft?: (cacheKey: string) => { popup: PlanAnnotationPopup; inputValue: string } | null;
  readonly onFootInputChange?: (cacheKey: string, value: string) => void;
  readonly onPopupDraftChange?: (cacheKey: string, popup: PlanAnnotationPopup | null, inputValue: string) => void;
  readonly buildNewAnnotationMeta?: (selectedText: string) => Partial<PlanAnnotation>;
}

const createUuid = (): string => crypto.randomUUID();

export function useDesktopPlanAnnotation({
  cacheKey,
  body,
  panelWidth,
  useOuterContainer = false,
  delaySelectionMs = null,
  popupRightInset = 280,
  getInitialFootInput,
  getInitialPopupDraft,
  onFootInputChange,
  onPopupDraftChange,
  buildNewAnnotationMeta,
}: UseDesktopPlanAnnotationOptions) {
  const state = usePlanAnnotationState({
    cacheKey,
    createId: createUuid,
    getInitialFootInput,
    getInitialPopupDraft,
    onFootInputChange,
    onPopupDraftChange,
    buildNewAnnotationMeta,
  });
  const {
    isKeySynced,
    annotations,
    setAnnotations,
    popup,
    setPopup,
    inputValue,
    setInputValue,
    footInput,
    setFootInput,
    annotationsRef,
    suppressNextSelect,
    saveAnnotation: saveState,
    removeAnnotation,
  } = state;

  const [highlights, setHighlights] = useState<PlanAnnotationHighlight[]>([]);
  const [resizeTick, setResizeTick] = useState(0);
  const scrollBodyRef = useRef<HTMLDivElement>(null);
  const outerContainerRef = useRef<HTMLElement>(null);
  const popupInputRef = useRef<HTMLTextAreaElement>(null);
  /** 仅用户划词选区或点击编辑时聚焦弹窗输入框；恢复旧 popupDraft 时不抢焦点。 */
  const userOpenedPopupRef = useRef(false);

  // 弹窗由用户交互触发出现时自动聚焦输入框，编辑已有批注时光标置尾。
  useEffect(() => {
    if (!popup) return;
    if (!userOpenedPopupRef.current) return;
    userOpenedPopupRef.current = false;
    const timer = setTimeout(() => {
      const el = popupInputRef.current;
      if (!el) return;
      el.focus();
      if (popup.editingId && el.value) {
        el.setSelectionRange(el.value.length, el.value.length);
      }
    }, 0);
    return () => clearTimeout(timer);
  }, [popup]);

  // 正文容器尺寸变化 → 触发高亮重算。
  useEffect(() => {
    const el = scrollBodyRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(() => setResizeTick((c) => c + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, [annotations.length > 0, cacheKey]);

  // 点击弹窗外部关闭 + Escape 关闭。
  useEffect(() => {
    if (!popup) return;
    const handler = (e: MouseEvent) => {
      if ((e.target as HTMLElement).closest?.('[data-annotation-popup]')) return;
      setPopup(null);
    };
    const id = setTimeout(() => document.addEventListener('mousedown', handler), 80);
    return () => {
      clearTimeout(id);
      document.removeEventListener('mousedown', handler);
    };
  }, [popup, setPopup]);

  useEffect(() => {
    if (!popup) return;
    const handler = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPopup(null);
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, [popup, setPopup]);

  // 高亮矩形重算。
  useLayoutEffect(() => {
    const container = scrollBodyRef.current;
    if (!container || annotations.length === 0) {
      setHighlights((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const cRect = container.getBoundingClientRect();
    const results: PlanAnnotationHighlight[] = [];
    for (const ann of annotations) {
      if (!ann.selectedText || ann.status === 'stale') continue;
      const range = findTextRange(container, ann.selectedText, ann.contextPrefix, ann.contextSuffix);
      if (!range) continue;
      const clientRects = range.getClientRects();
      const rects: PlanAnnotationHighlight['rects'] = [];
      for (let i = 0; i < clientRects.length; i++) {
        const r = clientRects[i]!;
        rects.push({
          top: r.top - cRect.top + container.scrollTop,
          left: r.left - cRect.left,
          width: r.width,
          height: r.height,
        });
      }
      if (rects.length === 0) continue;
      const first = rects[0]!;
      results.push({
        id: ann.id,
        rects,
        iconTop: first.top + (first.height - 20) / 2,
        iconRight: 6,
      });
    }
    setHighlights(results);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotations, body, resizeTick]);

  const readSelectionPopup = useCallback((): void => {
    if (popup) return;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const selectedText = sel.toString().trim();
    const scrollEl = scrollBodyRef.current;
    if (!selectedText || !scrollEl) return;
    const range = sel.getRangeAt(0);
    if (!scrollEl.contains(range.commonAncestorContainer)) return;
    const rect = range.getBoundingClientRect();
    if (useOuterContainer) {
      const panelEl = outerContainerRef.current;
      if (!panelEl) return;
      const panelRect = panelEl.getBoundingClientRect();
      userOpenedPopupRef.current = true;
      setPopup({
        top: rect.bottom - panelRect.top + 6,
        left: Math.max(8, Math.min(rect.left - panelRect.left, panelRect.width - popupRightInset)),
        selectedText,
      });
    } else {
      const cRect = scrollEl.getBoundingClientRect();
      userOpenedPopupRef.current = true;
      setPopup({
        top: rect.bottom - cRect.top + scrollEl.scrollTop + 6,
        left: Math.max(8, Math.min(rect.left - cRect.left, Math.max(8, cRect.width - popupRightInset))),
        selectedText,
      });
    }
    setInputValue('');
  }, [popup, useOuterContainer, popupRightInset, setPopup, setInputValue]);

  const handleBodyMouseUp = useCallback((): void => {
    if (suppressNextSelect.current) {
      suppressNextSelect.current = false;
      return;
    }
    if (delaySelectionMs !== null) {
      window.setTimeout(readSelectionPopup, delaySelectionMs);
      return;
    }
    readSelectionPopup();
  }, [suppressNextSelect, delaySelectionMs, readSelectionPopup]);

  const saveAnnotation = useCallback((): void => {
    saveState(() => window.getSelection()?.removeAllRanges());
  }, [saveState]);

  const openEditPopup = useCallback(
    (id: string): void => {
      const ann = annotationsRef.current.find((a) => a.id === id);
      if (!ann) return;
      const scrollEl = scrollBodyRef.current;
      const hi = highlights.find((h) => h.id === id);
      if (useOuterContainer) {
        const panelEl = outerContainerRef.current;
        if (!panelEl) return;
        const panelRect = panelEl.getBoundingClientRect();
        let top: number;
        let left: number;
        if (hi && hi.rects.length > 0 && scrollEl) {
          const scrollRect = scrollEl.getBoundingClientRect();
          const firstRect = hi.rects[0]!;
          const viewTop = firstRect.top - scrollEl.scrollTop + scrollRect.top - panelRect.top;
          top = viewTop + (firstRect.height ?? 0) + 4;
          left = Math.max(8, firstRect.left);
        } else {
          top = 60;
          left = 8;
        }
        const maxLeft = (panelWidth ?? panelRect.width) - popupRightInset;
        userOpenedPopupRef.current = true;
        setPopup({
          top,
          left: Math.min(left, maxLeft),
          selectedText: ann.selectedText,
          editingId: id,
        });
      } else if (hi) {
        userOpenedPopupRef.current = true;
        setPopup({
          top: hi.iconTop + 24,
          left: Math.max(8, hi.rects[0]?.left ?? 8),
          selectedText: ann.selectedText,
          editingId: id,
        });
      }
      setInputValue(ann.comment);
      suppressNextSelect.current = true;
    },
    [
      annotationsRef,
      highlights,
      useOuterContainer,
      panelWidth,
      popupRightInset,
      setPopup,
      setInputValue,
      suppressNextSelect,
    ],
  );

  return {
    isKeySynced,
    annotations,
    setAnnotations,
    popup,
    setPopup,
    inputValue,
    setInputValue,
    footInput,
    setFootInput,
    highlights,
    scrollBodyRef,
    outerContainerRef,
    popupInputRef,
    suppressNextSelect,
    handleBodyMouseUp,
    saveAnnotation,
    removeAnnotation,
    openEditPopup,
  };
}
