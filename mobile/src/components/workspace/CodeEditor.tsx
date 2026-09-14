/**
 * CodeEditor — 手机端文件编辑器：透明 textarea 叠在「行号 + git gutter + 语法高亮」底层上。
 *
 * 结构（react-simple-code-editor 同款叠层思路）：
 *  - textarea 是唯一滚动容器（overflow-auto），文字透明（color + -webkit-text-fill-color）
 *    只留光标（caretColor），原生选区/输入法/滚动行为全保留；
 *  - 底层 pre 渲染 hljs 高亮 HTML（超阈值退化为转义纯文本），与 textarea 同字体、
 *    同字号、同行高、同 tab-size；内容 = 草稿 + 末尾补 '\n'（pre 的尾换行不占行高，
 *    补一个才能让「末行是空行」的草稿与 textarea 逐行对齐）；
 *  - 行号列复用只读 CodeViewer 的 gutterKind / pv-diff-gutter-* 三色条（同桌面口径：
 *    add 绿 / mod 琥珀 / del 红，inset box-shadow 画色条不占布局宽度）；
 *  - 滚动同步 = textarea onScroll 里直接写 transform（translate(-x,-y)），不进 React
 *    状态；行号列反向 translateX 钉在左缘，且不透明底色盖住滑过的代码（桌面 sticky
 *    gutter 透明透出同款坑，勿改成透明）；
 *  - 行号列宽度用真实测量（useLayoutEffect 读 offsetWidth）回灌 textarea paddingLeft，
 *    两位数和五位数行号下代码起始 x 都严格一致（ch 估算在 11px/11.5px 两种字号间会漂移）；
 *  - 高亮阈值比只读预览更保守（60KB / 3000 行）：逐键整块 hljs 更大文件会卡输入。
 */

import { memo, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { EMPTY_LINE_DIFF, type LineDiff } from '@shared/diffRows';
import { buildHighlightedSource, gutterKind } from './sourcePreview';
import { escapeHtml } from '@shared/text';

const ROW_H = 20;
/** 逐键重高亮的输入可接受上限（只读预览是 240KB/8000 行，一次性渲染可以慢，打字不行）。 */
const EDIT_HL_MAX_CHARS = 60_000;
const EDIT_HL_MAX_LINES = 3000;

/** LineDiff 按内容相等比较：草稿逐键重算会产生新对象，但只有变更行集合真正变化
 *  时才值得重排行号列（保住「大文件逐键输入只动 pre/textarea」的性能约定）。 */
function sameLineDiff(a: LineDiff, b: LineDiff): boolean {
  if (a === b) return true;
  if (a.rows.size !== b.rows.size || a.dels.size !== b.dels.size) return false;
  for (const [ln, kind] of a.rows) if (b.rows.get(ln) !== kind) return false;
  for (const ln of a.dels) if (!b.dels.has(ln)) return false;
  return true;
}

/** 行号列（memo：行数不变且 diff 集合不变时跳过整列重渲染，大文件逐键输入只动 pre/textarea）。 */
const Gutter = memo(
  function Gutter({ count, lineDiff }: { count: number; lineDiff: LineDiff }): JSX.Element {
    const rows: JSX.Element[] = [];
    for (let i = 1; i <= count; i++) {
      const kind = gutterKind(lineDiff, i);
      rows.push(
        <div
          key={i}
          className={`pl-2 pr-2 text-right font-mono text-[11px]${kind ? ` pv-diff-gutter-${kind}` : ''}`}
          style={{ height: ROW_H, lineHeight: `${ROW_H}px`, color: 'var(--ink-faint)' }}
        >
          {i}
        </div>,
      );
    }
    return <>{rows}</>;
  },
  (prev, next) => prev.count === next.count && sameLineDiff(prev.lineDiff, next.lineDiff),
);

export function CodeEditor({
  draft,
  ext,
  lineDiff = EMPTY_LINE_DIFF,
  onChange,
}: {
  draft: string;
  ext: string;
  lineDiff?: LineDiff;
  onChange: (next: string) => void;
}): JSX.Element {
  const taRef = useRef<HTMLTextAreaElement | null>(null);
  const underlayRef = useRef<HTMLDivElement | null>(null);
  const gutterBoxRef = useRef<HTMLDivElement | null>(null);
  const [gutterW, setGutterW] = useState(44);

  const lineCount = useMemo(() => {
    let n = 1;
    for (let i = 0; i < draft.length; i++) if (draft.charCodeAt(i) === 10) n++;
    return n;
  }, [draft]);

  const html = useMemo(() => {
    if (draft.length > EDIT_HL_MAX_CHARS || lineCount > EDIT_HL_MAX_LINES) return `${escapeHtml(draft)}\n`;
    return `${buildHighlightedSource(draft, ext).html.join('\n')}\n`;
  }, [draft, ext, lineCount]);

  // 行号列实测宽度回灌 textarea 左 padding（数字位数变化时才重测）。
  const digits = String(lineCount).length;
  useLayoutEffect(() => {
    const el = gutterBoxRef.current;
    if (el) setGutterW(el.offsetWidth);
  }, [digits]);

  /** 滚动同步：底层随 textarea 反向平移；行号列二次反向平移钉在左缘。 */
  const syncScroll = (): void => {
    const ta = taRef.current;
    const u = underlayRef.current;
    const g = gutterBoxRef.current;
    if (!ta || !u) return;
    u.style.transform = `translate(${-ta.scrollLeft}px, ${-ta.scrollTop}px)`;
    if (g) g.style.transform = `translateX(${ta.scrollLeft}px)`;
  };

  return (
    <div className="relative h-full overflow-hidden" style={{ background: 'var(--bg-panel)' }}>
      {/* 高亮 + 行号底层（aria-hidden，纯视觉；文字真身在 textarea） */}
      <div ref={underlayRef} className="absolute left-0 top-0" aria-hidden>
        <div className="flex w-max items-start py-2">
          <div
            ref={gutterBoxRef}
            className="relative z-10 shrink-0 select-none"
            style={{ background: 'var(--bg-panel)' }}
          >
            {/* 行号行自带 pl-2：diff 色条画在 gutterBox 左缘，与 CodeViewer .pv-gutter
                的 inset box-shadow 位置一致；父容器不能再加 padding。 */}
            <Gutter count={lineCount} lineDiff={lineDiff} />
          </div>
          <pre
            className="hljs m-0 whitespace-pre pr-3 font-mono text-[11.5px]"
            style={{ lineHeight: `${ROW_H}px`, tabSize: 2, color: 'var(--ink)' }}
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      </div>
      <textarea
        ref={taRef}
        value={draft}
        onChange={(e) => onChange(e.target.value)}
        onScroll={syncScroll}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        wrap="off"
        className="absolute inset-0 h-full w-full resize-none overflow-auto whitespace-pre bg-transparent py-2 pr-3 font-mono text-[11.5px] outline-none"
        style={{
          lineHeight: `${ROW_H}px`,
          tabSize: 2,
          paddingLeft: gutterW,
          color: 'transparent',
          WebkitTextFillColor: 'transparent',
          caretColor: 'var(--ink)',
          overscrollBehavior: 'contain',
        }}
      />
    </div>
  );
}
