/**
 * usePlanAnnotation — 手机端「计划批注」交互的唯一实现（ApprovalCard / PlanDocCard 共用）。
 *
 * 为什么抽成 hook：同一套「选中文字 → 选区旁弹输入框 → 高亮 + 序号徽章 → 编辑/删除 →
 * 底部自由附言 → 组装重审 prompt」在手机端有两个宿主（计划评审审批卡、消息流内
 * 计划正文卡）。第三份拷贝必然漂移（check-reuse 的 R1 精神），故单点持有。
 *
 * 与桌面 PlanDocPanel 同源：模型/定位/清单组装全部来自 \`@shared/planAnnotation\`。
 *
 * 缓存 key 由调用方给（**必须含稳定消息 id**，不能用 body 文本：同会话两张同文卡
 * 会共用条目、流式文本换代会把旧批注写进新 key —— 见 keyOf 参数说明）。
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import {
  annotationCache,
  findTextRange,
  type PlanAnnotation,
  type PlanAnnotationHighlight,
  type PlanAnnotationPopup,
} from '@shared/planAnnotation';

export interface PlanAnnotationController {
  annotations: PlanAnnotation[];
  setAnnotations: (next: PlanAnnotation[]) => void;
  /** 选区/编辑弹窗状态（null = 关闭）。 */
  popup: PlanAnnotationPopup | null;
  setPopup: (next: PlanAnnotationPopup | null) => void;
  /** 弹窗输入值。 */
  inputValue: string;
  setInputValue: (v: string) => void;
  /** 底部默认展开的自由附言。 */
  footInput: string;
  setFootInput: (v: string) => void;
  highlights: PlanAnnotationHighlight[];
  /** 正文滚动容器（高亮/弹窗定位的坐标系）。 */
  scrollBodyRef: React.RefObject<HTMLDivElement>;
  popupInputRef: React.RefObject<HTMLTextAreaElement>;
  /** 挂到正文容器：mouseup / touchend 触发选区识别。 */
  handleBodySelect: () => void;
  saveAnnotation: () => void;
  removeAnnotation: (id: string) => void;
  openEditPopup: (id: string) => void;
  /** 阻止徽章点击后系统合成的 selection 事件再次触发弹窗。 */
  suppressNextSelect: React.MutableRefObject<boolean>;
}

/**
 * @param cacheKey 批注缓存键。**必须含稳定消息 id**（如 \`\${sessionId}\\0\${msgId}\`），
 *   不要用 body 文本 —— 同会话两张同文卡会共用条目；流式换代会把旧批注写进新键。
 * @param body 计划正文（高亮重算的依赖；变化即重算）。
 */
export function usePlanAnnotation(cacheKey: string, body: string): PlanAnnotationController {
  /** 空键/禁用键（宿主未提供 sessionId 或未启用批注）：不读不写缓存。
   *  防两件事：① 无 Provider 宿主用 ``\0msgId`` 跨会话串批注；② 非计划评审卡
   *  也往模块级 annotationCache 写空数组条目（永不回收的缓慢泄漏）。 */
  const cacheEnabled = Boolean(cacheKey) && !cacheKey.startsWith('\0');
  const [annotations, setAnnotationsState] = useState<PlanAnnotation[]>(() =>
    cacheEnabled ? annotationCache.get(cacheKey) ?? [] : [],
  );
  const [popup, setPopup] = useState<PlanAnnotationPopup | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [footInput, setFootInput] = useState('');
  const [highlights, setHighlights] = useState<PlanAnnotationHighlight[]>([]);
  const [resizeTick, setResizeTick] = useState(0);
  const scrollBodyRef = useRef<HTMLDivElement>(null);
  const popupInputRef = useRef<HTMLTextAreaElement>(null);
  const suppressNextSelect = useRef(false);

  // 缓存同步：key 变化先读新键再回写（顺序反了会把旧批注写进新键 —— 见 PlanDocPanel
  // 同款事故）。用 ref 记「上次写过的 key」区分「key 变了」与「批注变了」。
  const lastKeyRef = useRef(cacheKey);
  /** 同步镜像：openEditPopup 需要「当前」批注/高亮，而 setState 回调里读不到彼此。 */
  const annotationsRef = useRef(annotations);
  const highlightsRef = useRef(highlights);
  annotationsRef.current = annotations;
  highlightsRef.current = highlights;
  useEffect(() => {
    if (!cacheEnabled) return;
    if (lastKeyRef.current !== cacheKey) {
      lastKeyRef.current = cacheKey;
      setAnnotationsState(annotationCache.get(cacheKey) ?? []);
      setPopup(null);
      setFootInput('');
      return;
    }
    // 空批注不落缓存（delete 掉可能存在的旧条目），避免模块级 Map 无界增长。
    if (annotations.length === 0) annotationCache.delete(cacheKey);
    else annotationCache.set(cacheKey, annotations);
  }, [cacheKey, annotations, cacheEnabled]);

  // 弹窗出现时自动聚焦，编辑已有批注时光标移到末尾。
  useEffect(() => {
    if (!popup) return;
    const timer = setTimeout(() => {
      const el = popupInputRef.current;
      if (!el) return;
      el.focus();
      if (popup.editingId && el.value) el.setSelectionRange(el.value.length, el.value.length);
    }, 0);
    return () => clearTimeout(timer);
  }, [popup]);

  // 容器尺寸变化 → 触发高亮重算（懒挂：无批注时不建 observer，避免 N 张卡的
  // 空转渲染 —— 计划卡在长会话里可累积多张）。
  // 容器尺寸变化 → 触发高亮重算。
  // 依赖含 annotations.length>0（懒挂：零批注不建 observer，避免 N 张卡空转）
  // 与 cacheKey（宿主/卡切换时容器可能重挂 —— 只在 length>0 上挂会在
  // 「body 由空变非空」这类条件渲染里永久缺席 observer）。
  useEffect(() => {
    const el = scrollBodyRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(() => setResizeTick((c) => c + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, [annotations.length > 0, cacheKey]);

  // 点击弹窗外部关闭。
  useEffect(() => {
    if (!popup) return;
    const handler = (e: Event) => {
      if ((e.target as HTMLElement).closest?.('[data-annotation-popup]')) return;
      setPopup(null);
    };
    const id = setTimeout(() => {
      document.addEventListener('mousedown', handler);
      document.addEventListener('touchstart', handler);
    }, 80);
    return () => {
      clearTimeout(id);
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('touchstart', handler);
    };
  }, [popup]);

  // 选中文字 → 选区旁弹批注输入框（桌面同款 mouseup 触发；触屏 touchend 兜底）。
  // 触屏 selection 在 touchend 后才落定，统一延后一个 tick 再读取。
  const handleBodySelect = useCallback((): void => {
    if (suppressNextSelect.current) { suppressNextSelect.current = false; return; }
    window.setTimeout(() => {
      if (popup) return;
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) return;
      const selectedText = sel.toString().trim();
      const container = scrollBodyRef.current;
      if (!selectedText || !container) return;
      const range = sel.getRangeAt(0);
      if (!container.contains(range.commonAncestorContainer)) return;
      const rect = range.getBoundingClientRect();
      const cRect = container.getBoundingClientRect();
      const maxLeft = Math.max(8, cRect.width - 300);
      setPopup({
        top: rect.bottom - cRect.top + container.scrollTop + 6,
        left: Math.max(8, Math.min(rect.left - cRect.left, maxLeft)),
        selectedText,
      });
      setInputValue('');
    }, 0);
  }, [popup]);

  // 高亮矩形重算（锚定批注 only；自由附言无定位不画高亮）。
  useLayoutEffect(() => {
    const container = scrollBodyRef.current;
    if (!container || annotations.length === 0) {
      // 仅在确有高亮时清一次，避免零批注卡每次 RO tick 都产生新数组引用。
      setHighlights((prev) => (prev.length === 0 ? prev : []));
      return;
    }
    const cRect = container.getBoundingClientRect();
    const results: PlanAnnotationHighlight[] = [];
    for (const ann of annotations) {
      if (!ann.selectedText) continue;
      const range = findTextRange(container, ann.selectedText);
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
      results.push({ id: ann.id, rects, iconTop: first.top + (first.height - 20) / 2, iconRight: 6 });
    }
    // 同值跳过：RO tick 高频触发时避免无意义的新数组 + 重渲染。
    setHighlights((prev) => {
      if (prev.length === results.length) {
        let same = true;
        for (let i = 0; i < results.length; i += 1) {
          const a = prev[i]!;
          const b = results[i]!;
          if (a.id !== b.id || a.rects.length !== b.rects.length) { same = false; break; }
          for (let k = 0; k < a.rects.length; k += 1) {
            const ra = a.rects[k]!;
            const rb = b.rects[k]!;
            if (ra.top !== rb.top || ra.left !== rb.left || ra.width !== rb.width || ra.height !== rb.height) { same = false; break; }
          }
          if (!same) break;
        }
        if (same) return prev;
      }
      return results;
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [annotations, body, resizeTick]);

  const saveAnnotation = useCallback((): void => {
    if (!popup || !inputValue.trim()) return;
    const comment = inputValue.trim();
    setAnnotationsState((prev) =>
      popup.editingId
        ? prev.map((a) => (a.id === popup.editingId ? { ...a, comment } : a))
        : [...prev, { id: crypto.randomUUID(), selectedText: popup.selectedText, comment }],
    );
    setPopup(null);
    setInputValue('');
    window.getSelection()?.removeAllRanges();
  }, [popup, inputValue]);

  const removeAnnotation = useCallback((id: string): void => {
    setAnnotationsState((prev) => prev.filter((a) => a.id !== id));
    setPopup((prev) => (prev?.editingId === id ? null : prev));
  }, []);

  const openEditPopup = useCallback((id: string): void => {
    const container = scrollBodyRef.current;
    const ann = annotationsRef.current.find((a) => a.id === id);
    if (!ann || !container) return;
    const hi = highlightsRef.current.find((h) => h.id === id);
    const cRect = container.getBoundingClientRect();
    let top: number;
    let left: number;
    if (hi && hi.rects.length > 0) {
      const firstRect = hi.rects[0]!;
      top = firstRect.top + firstRect.height + 4;
      left = Math.max(8, Math.min(firstRect.left, cRect.width - 290));
    } else {
      top = container.scrollTop + 8;
      left = 8;
    }
    setPopup({ top, left, selectedText: ann.selectedText, editingId: id });
    setInputValue(ann.comment);
    suppressNextSelect.current = true;
  }, []);

  const setAnnotations = useCallback((next: PlanAnnotation[]): void => {
    setAnnotationsState(next);
  }, []);

  return {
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
    popupInputRef,
    handleBodySelect,
    saveAnnotation,
    removeAnnotation,
    openEditPopup,
    suppressNextSelect,
  };
}
