/**
 * CodeViewer  移动端只读源码视图：语法高亮 + 行号 + git gutter。
 *
 * 简化自桌面 NumberedSource：不做折叠/搜索，但保留大文件保护
 * 超过 VIRTUAL_MIN_ROWS 行启用固定行高虚拟窗口，横向滚动宽度由全文件最大
 * 视觉列数预先确定（避免屏外长行导致滚动条比例漂移）。
 *
 * 选区「添加到对话」气泡：选中一段文本后在选区旁弹出本程序自己的小批注
 * 气泡（与系统原生复制菜单并存）；点击把「选中文本快照 + 行号」交给上层
 * （FilePreviewView 组装 <selection> 引用块进输入框草稿）。定位走
 * portal 到 body 的 fixed 层，避开 Sheet 遮罩的 backdrop-filter 包含块。
 */

import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MessageSquarePlus } from 'lucide-react';

import type { LineDiff } from '@shared/diffRows';
import { buildHighlightedSource, gutterKind, visualCols } from './sourcePreview';
import { translate } from '../../i18n';

const ROW_H = 20;
const OVERSCAN = 30;
const VIRTUAL_MIN_ROWS = 800;
const MAX_WIDTH_COLS = 20_000;

/** 气泡出现前对 selectionchange 的防抖（拖动手柄期间连续触发）。 */
const SELECTION_EVAL_DELAY_MS = 200;

export interface CodeViewerSelection {
  text: string;
  startLine: number | null;
  endLine: number | null;
}

interface SelectionBubble extends CodeViewerSelection {
  /** 视口坐标锚点（选区首/末片段的中轴）。 */
  x: number;
  y: number;
  /** true = 气泡在选区下方（默认，避开系统原生选区菜单）；false = 上方。 */
  below: boolean;
}

export function CodeViewer({
  text,
  ext,
  lineDiff,
  onAddSelection,
}: {
  text: string;
  ext: string;
  lineDiff: LineDiff;
  /** 选中一段文本后点气泡的回调（未传则整条选区链路关闭）。 */
  onAddSelection?: (sel: CodeViewerSelection) => void;
}): JSX.Element {
  const source = useMemo(() => buildHighlightedSource(text, ext), [text, ext]);
  const { lines, html } = source;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(600);

  // ------------------------------------------------ 选区「添加到对话」气泡
  const [bubble, setBubble] = useState<SelectionBubble | null>(null);
  const onAddSelectionRef = useRef(onAddSelection);
  onAddSelectionRef.current = onAddSelection;
  const evalTimerRef = useRef<number | undefined>(undefined);

  // 换文件/刷新内容时旧选区必然作废，直接收起气泡。
  useEffect(() => {
    setBubble(null);
  }, [text, ext]);

  useEffect(() => {
    const evaluate = (): void => {
      // 未接线（上层没传回调）时整条链路关闭，评估直接收起。
      if (!onAddSelectionRef.current) {
        setBubble(null);
        return;
      }
      const sel = window.getSelection();
      const rootEl = scrollerRef.current;
      if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !rootEl) {
        setBubble(null);
        return;
      }
      const range = sel.getRangeAt(0);
      if (!rootEl.contains(range.commonAncestorContainer)) {
        setBubble(null);
        return;
      }
      // range.toString 与单选区下 selection.toString 语义等价，且在 jsdom/
      // 老 WebView 上实现更完整。
      const selected = range.toString();
      if (!selected.trim()) {
        setBubble(null);
        return;
      }
      const rowLine = (node: Node | null): number | null => {
        const el = node instanceof Element ? node : (node?.parentElement ?? null);
        const v = el?.closest('[data-ln]')?.getAttribute('data-ln');
        return v ? Number(v) : null;
      };
      const a = rowLine(sel.anchorNode);
      const b = rowLine(sel.focusNode);
      const startLine = a != null && b != null ? Math.min(a, b) : ((a ?? b) ?? null);
      const endLine = a != null && b != null ? Math.max(a, b) : startLine;
      // 锚点矩形：跨屏长选区的整体 rect 会铺满视口，取首/末行片段更稳。
      const rects = range.getClientRects();
      const first = rects.length > 0 ? rects[0]! : range.getBoundingClientRect();
      const last = rects.length > 0 ? rects[rects.length - 1]! : first;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const x = Math.min(Math.max((first.left + first.right) / 2, 76), vw - 76);
      const below = last.bottom + 44 < vh;
      const y = below ? last.bottom + 8 : Math.max(first.top - 8, 44);
      setBubble({ x, y, below, text: selected, startLine, endLine });
    };
    const schedule = (): void => {
      window.clearTimeout(evalTimerRef.current);
      evalTimerRef.current = window.setTimeout(evaluate, SELECTION_EVAL_DELAY_MS);
    };
    document.addEventListener('selectionchange', schedule);
    // iOS 老内核 selectionchange 不可靠：触屏/鼠标抬起后补一次评估。
    const rootEl = scrollerRef.current;
    rootEl?.addEventListener('touchend', schedule);
    rootEl?.addEventListener('mouseup', schedule);
    return () => {
      document.removeEventListener('selectionchange', schedule);
      rootEl?.removeEventListener('touchend', schedule);
      rootEl?.removeEventListener('mouseup', schedule);
      window.clearTimeout(evalTimerRef.current);
    };
  }, []);

  // 气泡在屏期间任何滚动/缩放都会让锚点失效：直接收起（继续拖选区手柄会
  // 再触发 selectionchange 重现），不做跟手重定位。
  useEffect(() => {
    if (!bubble) return;
    const hide = (): void => setBubble(null);
    window.addEventListener('scroll', hide, { capture: true });
    window.addEventListener('resize', hide);
    return () => {
      window.removeEventListener('scroll', hide, { capture: true });
      window.removeEventListener('resize', hide);
    };
  }, [bubble]);

  const addSelection = (): void => {
    if (!bubble) return;
    const sel: CodeViewerSelection = { text: bubble.text, startLine: bubble.startLine, endLine: bubble.endLine };
    window.getSelection()?.removeAllRanges();
    setBubble(null);
    onAddSelectionRef.current?.(sel);
  };

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const onScroll = (): void => setScrollTop(Math.floor(el.scrollTop));
    const onResize = (): void => setViewportH(el.clientHeight || 600);
    onScroll();
    onResize();
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(onResize) : null;
    ro?.observe(el);
    return () => {
      el.removeEventListener('scroll', onScroll);
      ro?.disconnect();
    };
  }, [lines.length]);

  const virtual = lines.length > VIRTUAL_MIN_ROWS;
  const maxCols = useMemo(() => {
    let max = 0;
    for (const line of lines) {
      const c = visualCols(line);
      if (c > max) max = c;
      if (max >= MAX_WIDTH_COLS) break;
    }
    return Math.min(max, MAX_WIDTH_COLS);
  }, [lines]);

  const first = virtual ? Math.min(lines.length, Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN)) : 0;
  const last = virtual ? Math.min(lines.length, Math.ceil((scrollTop + (viewportH || 600)) / ROW_H) + OVERSCAN) : lines.length;

  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) {
    return (
      <div className="flex h-full items-center justify-center overflow-auto text-[12px]" style={{ color: 'var(--ink-faint)' }}>
        {translate('emptyFile')}
      </div>
    );
  }

  const renderRow = (index: number): JSX.Element => {
    const ln = index + 1;
    const kind = gutterKind(lineDiff, ln);
    return (
      <div key={ln} data-ln={ln} className="pv-row flex" style={{ height: ROW_H }}>
        <span className={`pv-gutter shrink-0 select-none pr-2 text-right font-mono text-[11px] leading-5 ${kind ? `pv-diff-gutter-${kind}` : ''}`}>
          {ln}
        </span>
        <span
          className="pv-code hljs block flex-1 whitespace-pre font-mono text-[11.5px] leading-5"
          style={{ minWidth: `${Math.max(8, maxCols + 4)}ch` }}
          dangerouslySetInnerHTML={{ __html: html[index] ?? '' }}
        />
      </div>
    );
  };

  return (
    <div ref={scrollerRef} className="pv-scroller h-full overflow-auto" style={{ background: 'var(--bg-panel)', overscrollBehavior: 'contain' }}>
      <div className="pb-2 pt-2">
        {virtual && <div style={{ height: first * ROW_H }} />}
        {Array.from({ length: last - first }, (_, i) => renderRow(first + i))}
        {virtual && <div style={{ height: Math.max(0, (lines.length - last) * ROW_H) }} />}
      </div>
      {/* 定位在外层（fixed + left/top + translate），动画类只挂内层 —— pop-in 的
          transform 动画会覆盖元素自身 transform，同层会让气泡飞回原点。 */}
      {bubble &&
        createPortal(
          <div
            className="fixed z-50"
            style={{ left: bubble.x, top: bubble.y, transform: bubble.below ? 'translate(-50%, 0)' : 'translate(-50%, -100%)' }}
          >
            <button
              onClick={addSelection}
              className="pop-in flex select-none items-center gap-1.5 whitespace-nowrap rounded-full px-3 py-1.5 text-[12px] font-medium shadow-lg transition active:scale-95"
              style={{ background: 'var(--ink)', color: 'var(--bg)' }}
            >
              <MessageSquarePlus size={13} className="shrink-0" />
              {translate('addToChat')}
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
