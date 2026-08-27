/**
 * CodeViewer  移动端只读源码视图：语法高亮 + 行号 + git gutter。
 *
 * 简化自桌面 NumberedSource：不做折叠/搜索/选区投递，但保留大文件保护
 * 超过 VIRTUAL_MIN_ROWS 行启用固定行高虚拟窗口，横向滚动宽度由全文件最大
 * 视觉列数预先确定（避免屏外长行导致滚动条比例漂移）。
 */

import { useLayoutEffect, useMemo, useRef, useState } from 'react';

import type { LineDiff } from './diffRows';
import { buildHighlightedSource, gutterKind, visualCols } from './sourcePreview';

const ROW_H = 20;
const OVERSCAN = 30;
const VIRTUAL_MIN_ROWS = 800;
const MAX_WIDTH_COLS = 20_000;

export function CodeViewer({ text, ext, lineDiff }: { text: string; ext: string; lineDiff: LineDiff }): JSX.Element {
  const source = useMemo(() => buildHighlightedSource(text, ext), [text, ext]);
  const { lines, html } = source;
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(600);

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
        空文件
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
    </div>
  );
}
