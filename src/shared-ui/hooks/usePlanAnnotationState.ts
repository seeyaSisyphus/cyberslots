/**
 * usePlanAnnotationState — 计划批注的跨端无头状态机（`PlanDocPanel` / `PermissionSheet` / 手机 `usePlanAnnotation` 同源）。
 *
 * 收口 `annotations`、`popup`、`inputValue`、`footInput`、`annotationCache` 读写切换守卫
 * （`lastKeyRef` 保证先加载新 key，绝不把上一个会话的批注写入目标会话缓存 —— 契约/回归锚点）
 * 以及新增 / 编辑 / 删除批注逻辑；DOM 选区测距与弹窗外点击监听由各端适配 Hook 持有。
 */

import { useCallback, useEffect, useRef, useState } from 'react';

import {
  annotationCache,
  type PlanAnnotation,
  type PlanAnnotationPopup,
} from '@shared/planAnnotation';

let fallbackSeq = 0;
function defaultCreateId(): string {
  fallbackSeq += 1;
  return `ann-${Date.now().toString(36)}-${fallbackSeq}`;
}

export interface UsePlanAnnotationStateOptions {
  readonly cacheKey: string;
  readonly createId?: () => string;
  readonly getInitialFootInput?: (cacheKey: string) => string;
  readonly getInitialPopupDraft?: (cacheKey: string) => { popup: PlanAnnotationPopup; inputValue: string } | null;
  readonly onFootInputChange?: (cacheKey: string, value: string) => void;
  readonly onPopupDraftChange?: (cacheKey: string, popup: PlanAnnotationPopup | null, inputValue: string) => void;
  readonly buildNewAnnotationMeta?: (selectedText: string) => Partial<PlanAnnotation>;
}

export interface PlanAnnotationStateResult {
  readonly cacheEnabled: boolean;
  readonly isKeySynced: boolean;
  readonly annotations: PlanAnnotation[];
  readonly setAnnotations: React.Dispatch<React.SetStateAction<PlanAnnotation[]>>;
  readonly popup: PlanAnnotationPopup | null;
  readonly setPopup: React.Dispatch<React.SetStateAction<PlanAnnotationPopup | null>>;
  readonly inputValue: string;
  readonly setInputValue: React.Dispatch<React.SetStateAction<string>>;
  readonly footInput: string;
  readonly setFootInput: React.Dispatch<React.SetStateAction<string>>;
  readonly annotationsRef: React.MutableRefObject<PlanAnnotation[]>;
  readonly suppressNextSelect: React.MutableRefObject<boolean>;
  readonly saveAnnotation: (onAfterSave?: () => void) => boolean;
  readonly removeAnnotation: (id: string) => void;
}

export function usePlanAnnotationState({
  cacheKey,
  createId = defaultCreateId,
  getInitialFootInput,
  getInitialPopupDraft,
  onFootInputChange,
  onPopupDraftChange,
  buildNewAnnotationMeta,
}: UsePlanAnnotationStateOptions): PlanAnnotationStateResult {
  const cacheEnabled = Boolean(cacheKey) && !cacheKey.startsWith('\0');
  const initialDraft = cacheEnabled ? (getInitialPopupDraft?.(cacheKey) ?? null) : null;
  const [annotationsState, setAnnotationsState] = useState<{ key: string; items: PlanAnnotation[] }>(() => ({
    key: cacheKey,
    items: cacheEnabled ? (annotationCache.get(cacheKey) ?? []) : [],
  }));
  const [popup, setPopupState] = useState<PlanAnnotationPopup | null>(initialDraft?.popup ?? null);
  const [inputValue, setInputValueState] = useState<string>(initialDraft?.inputValue ?? '');
  const [footInput, setFootInputState] = useState<string>(() =>
    cacheEnabled ? (getInitialFootInput?.(cacheKey) ?? '') : '',
  );

  const isKeySynced = !cacheEnabled || annotationsState.key === cacheKey;
  const annotations = isKeySynced
    ? annotationsState.items
    : (annotationCache.get(cacheKey) ?? []);

  const lastKeyRef = useRef(cacheKey);
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const popupRef = useRef(popup);
  popupRef.current = popup;
  const inputValueRef = useRef(inputValue);
  inputValueRef.current = inputValue;
  const suppressNextSelect = useRef(false);

  const callbacksRef = useRef({
    getInitialFootInput,
    getInitialPopupDraft,
    onFootInputChange,
    onPopupDraftChange,
    buildNewAnnotationMeta,
  });
  callbacksRef.current = {
    getInitialFootInput,
    getInitialPopupDraft,
    onFootInputChange,
    onPopupDraftChange,
    buildNewAnnotationMeta,
  };

  const setAnnotations: React.Dispatch<React.SetStateAction<PlanAnnotation[]>> = useCallback(
    (updater) => {
      setAnnotationsState((prev) => {
        const base =
          prev.key === cacheKey
            ? prev.items
            : cacheEnabled
              ? (annotationCache.get(cacheKey) ?? [])
              : [];
        const next = typeof updater === 'function' ? updater(base) : updater;
        return { key: cacheKey, items: next };
      });
    },
    [cacheKey, cacheEnabled],
  );

  // key 变化：先读新键（顺序反了会把旧批注写进新键）；空批注从缓存 delete 防无界增长。
  useEffect(() => {
    if (!cacheEnabled) return;
    if (lastKeyRef.current !== cacheKey) {
      lastKeyRef.current = cacheKey;
      const nextList = annotationCache.get(cacheKey) ?? [];
      annotationsRef.current = nextList;
      setAnnotationsState({ key: cacheKey, items: nextList });
      const nextDraft = callbacksRef.current.getInitialPopupDraft?.(cacheKey) ?? null;
      popupRef.current = nextDraft?.popup ?? null;
      inputValueRef.current = nextDraft?.inputValue ?? '';
      setPopupState(popupRef.current);
      setInputValueState(inputValueRef.current);
      const nextFoot = callbacksRef.current.getInitialFootInput?.(cacheKey) ?? '';
      setFootInputState(nextFoot);
      return;
    }
    if (annotationsState.key !== cacheKey) return;
    if (annotationsState.items.length === 0) annotationCache.delete(cacheKey);
    else annotationCache.set(cacheKey, annotationsState.items);
  }, [cacheKey, annotationsState, cacheEnabled]);

  const setPopup: React.Dispatch<React.SetStateAction<PlanAnnotationPopup | null>> = useCallback(
    (updater) => {
      setPopupState((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        popupRef.current = next;
        if (cacheEnabled && lastKeyRef.current === cacheKey) {
          callbacksRef.current.onPopupDraftChange?.(cacheKey, next, inputValueRef.current);
        }
        return next;
      });
    },
    [cacheKey, cacheEnabled],
  );

  const setInputValue: React.Dispatch<React.SetStateAction<string>> = useCallback(
    (updater) => {
      setInputValueState((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        inputValueRef.current = next;
        if (cacheEnabled && lastKeyRef.current === cacheKey) {
          callbacksRef.current.onPopupDraftChange?.(cacheKey, popupRef.current, next);
        }
        return next;
      });
    },
    [cacheKey, cacheEnabled],
  );

  const setFootInput: React.Dispatch<React.SetStateAction<string>> = useCallback(
    (updater) => {
      setFootInputState((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater;
        if (cacheEnabled && lastKeyRef.current === cacheKey) {
          callbacksRef.current.onFootInputChange?.(cacheKey, next);
        }
        return next;
      });
    },
    [cacheKey, cacheEnabled],
  );

  const saveAnnotation = useCallback(
    (onAfterSave?: () => void): boolean => {
      if (!popup || !inputValue.trim()) return false;
      const comment = inputValue.trim();
      const meta = popup.editingId
        ? undefined
        : callbacksRef.current.buildNewAnnotationMeta?.(popup.selectedText);
      setAnnotations((prev) =>
        popup.editingId
          ? prev.map((a) => (a.id === popup.editingId ? { ...a, comment } : a))
          : [...prev, { id: createId(), selectedText: popup.selectedText, comment, ...meta }],
      );
      popupRef.current = null;
      inputValueRef.current = '';
      setPopupState(null);
      setInputValueState('');
      if (cacheEnabled && lastKeyRef.current === cacheKey) {
        callbacksRef.current.onPopupDraftChange?.(cacheKey, null, '');
      }
      onAfterSave?.();
      return true;
    },
    [popup, inputValue, createId, cacheKey, cacheEnabled],
  );

  const removeAnnotation = useCallback(
    (id: string): void => {
      setAnnotations((prev) => prev.filter((a) => a.id !== id));
      setPopup((prev) => (prev?.editingId === id ? null : prev));
    },
    [setPopup],
  );

  return {
    cacheEnabled,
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
    saveAnnotation,
    removeAnnotation,
  };
}
