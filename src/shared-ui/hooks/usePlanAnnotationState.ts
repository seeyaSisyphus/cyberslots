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
}

export interface PlanAnnotationStateResult {
  readonly cacheEnabled: boolean;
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
}: UsePlanAnnotationStateOptions): PlanAnnotationStateResult {
  const cacheEnabled = Boolean(cacheKey) && !cacheKey.startsWith('\0');
  const [annotations, setAnnotations] = useState<PlanAnnotation[]>(() =>
    cacheEnabled ? (annotationCache.get(cacheKey) ?? []) : [],
  );
  const [popup, setPopup] = useState<PlanAnnotationPopup | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [footInput, setFootInput] = useState('');

  const lastKeyRef = useRef(cacheKey);
  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;
  const suppressNextSelect = useRef(false);

  // key 变化：先读新键（顺序反了会把旧批注写进新键）；空批注从缓存 delete 防无界增长。
  useEffect(() => {
    if (!cacheEnabled) return;
    if (lastKeyRef.current !== cacheKey) {
      lastKeyRef.current = cacheKey;
      setAnnotations(annotationCache.get(cacheKey) ?? []);
      setPopup(null);
      setFootInput('');
      return;
    }
    if (annotations.length === 0) annotationCache.delete(cacheKey);
    else annotationCache.set(cacheKey, annotations);
  }, [cacheKey, annotations, cacheEnabled]);

  const saveAnnotation = useCallback(
    (onAfterSave?: () => void): boolean => {
      if (!popup || !inputValue.trim()) return false;
      const comment = inputValue.trim();
      setAnnotations((prev) =>
        popup.editingId
          ? prev.map((a) => (a.id === popup.editingId ? { ...a, comment } : a))
          : [...prev, { id: createId(), selectedText: popup.selectedText, comment }],
      );
      setPopup(null);
      setInputValue('');
      onAfterSave?.();
      return true;
    },
    [popup, inputValue, createId],
  );

  const removeAnnotation = useCallback((id: string): void => {
    setAnnotations((prev) => prev.filter((a) => a.id !== id));
    setPopup((prev) => (prev?.editingId === id ? null : prev));
  }, []);

  return {
    cacheEnabled,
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
