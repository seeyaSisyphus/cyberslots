import { useCallback, useEffect, useMemo, useRef, useState, type ComponentPropsWithoutRef } from 'react';
import type { ExtraProps } from 'react-markdown';
import hljs from 'highlight.js';
import { ChevronDown, ChevronRight, MessageSquarePlus } from 'lucide-react';
import { computeStickyChain, VS_FIND_ICON_PATHS } from './cmFindPanel';
import { LANG_BY_EXT } from '@shared/highlightLangs';
import type { LineDiff } from '@shared/diffRows';
import type { CodeSelection } from '@shared/types';
import type { GitBaseContent } from '@shared/ipc';
import { resolveMdLinkHref } from '@shared/localLinks';
import { sessionRootsOf } from '@shared/sessionRoots';
import { useChatStore } from '../../store/chatStore';
import { useT, type MsgKey, type TParams } from '../../i18n';
import { BrandSpinner } from '../brand';
import { IconButton } from '../IconButton';
import MdLink from '../MdLink';
import { MdRender } from '../MdRender';
import { MdPreviewImg } from './MdPreviewImg';
import { Tip } from '../Tip';
import {
  buildPreviewFoldRanges,
  HLJS_PREVIEW_MAX_CHARS,
  HLJS_PREVIEW_MAX_LINES,
  injectIndentGuides,
  markFindInHtml,
  plainHtmlWithFind,
  type PreviewFindMatch,
  probeStartLine,
  PV_OVERSCAN,
  PV_ROW_H,
  PV_TOP_PAD,
  PV_VIRTUAL_MIN_ROWS,
  splitHighlightLines,
} from './filePreviewCodeMirror';

/** 与 cmFindPanel 同款 SVG 图标（路径从 cmFindPanel 导出，编辑/预览像素一致）。 */
function VsFindGlyph({ path, size = 14 }: { path: string; size?: number }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: path }}
    />
  );
}

/** 预览态文件内搜索条 — 与编辑态 cmFindPanel 同一套 .cm-vsf-* 样式，
 *  浮动于内容区右上角；仅去掉替换行，查找/全词/正则/计数/导航均一致。 */
export function PreviewFindBar({
  query,
  caseSensitive,
  wholeWord,
  regexp,
  valid,
  total,
  capped,
  activeIndex,
  onQuery,
  onToggleCase,
  onToggleWord,
  onToggleRegex,
  onPrev,
  onNext,
  onClose,
  focusNonce,
}: {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
  valid: boolean;
  total: number;
  capped: boolean;
  activeIndex: number;
  onQuery: (q: string) => void;
  onToggleCase: () => void;
  onToggleWord: () => void;
  onToggleRegex: () => void;
  onPrev: () => void;
  onNext: () => void;
  onClose: () => void;
  focusNonce: number;
}): JSX.Element {
  const t = useT();
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (focusNonce <= 0) return;
    inputRef.current?.focus();
    inputRef.current?.select();
  }, [focusNonce]);
  const noResults = query !== '' && valid && total === 0;
  const count = !query || !valid ? '' : noResults ? t('fpFindNoResults') : `${activeIndex + 1} of ${total}${capped ? '+' : ''}`;
  return (
    <div data-preview-find="" className="cm-vsfind">
      <div className="cm-vsf-body">
        <div className="cm-vsf-row">
          <div className="cm-vsf-inputbox">
            <input
              ref={inputRef}
              value={query}
              onChange={(e) => onQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  if (e.shiftKey) onPrev();
                  else onNext();
                } else if (e.key === 'Escape') {
                  e.preventDefault();
                  onClose();
                } else if (e.key === 'F3') {
                  e.preventDefault();
                  if (e.shiftKey) onPrev();
                  else onNext();
                } else if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && e.key.toLowerCase() === 'f') {
                  e.preventDefault();
                  onClose();
                }
              }}
              placeholder={t('fpFindPlaceholder')}
              aria-label={t('fpFindPlaceholder')}
              spellCheck={false}
              className={`cm-vsf-input${noResults ? ' cm-vsf-no-match' : ''}`}
            />
            <IconButton
              onClick={onToggleCase}
              bare
              label={t('fpFindMatchCase')}
              className={`cm-vsf-toggle${caseSensitive ? ' active' : ''}`}
            >
              Aa
            </IconButton>
            <IconButton
              onClick={onToggleWord}
              bare
              label={t('fpFindWholeWord')}
              className={`cm-vsf-toggle${wholeWord ? ' active' : ''}`}
            >
              ab
            </IconButton>
            <IconButton
              onClick={onToggleRegex}
              bare
              label={t('fpFindRegexp')}
              className={`cm-vsf-toggle${regexp ? ' active' : ''}`}
            >
              .*
            </IconButton>
          </div>
          <span className={`cm-vsf-count${noResults ? ' cm-vsf-no-results' : ''}`}>{count}</span>
          <IconButton
            onClick={onPrev}
            bare
            label={t('fpFindPrevious')}
            className="cm-vsf-icon-btn"
          >
            <VsFindGlyph path={VS_FIND_ICON_PATHS.arrowUp} />
          </IconButton>
          <IconButton
            onClick={onNext}
            bare
            label={t('fpFindNext')}
            className="cm-vsf-icon-btn"
          >
            <VsFindGlyph path={VS_FIND_ICON_PATHS.arrowDown} />
          </IconButton>
          <IconButton
            onClick={onClose}
            bare
            label={t('close')}
            className="cm-vsf-icon-btn cm-vsf-close"
          >
            <VsFindGlyph path={VS_FIND_ICON_PATHS.close} />
          </IconButton>
        </div>
      </div>
    </div>
  );
}

/** 按 tab 展开后的视觉列数（tabSize=8，与浏览器默认 / VS Code 一致）。
 *  虚拟化时用 ch 近似撑出整份文档的最大行宽，避免只渲染可视行导致横向滚动条宽度漂移。 */
function visualCols(line: string): number {
  const TAB_SIZE = 8;
  let col = 0;
  for (const ch of line) {
    if (ch === '\t') col = (Math.floor(col / TAB_SIZE) + 1) * TAB_SIZE;
    else col += 1;
  }
  return col;
}

/** Markdown 渲染预览的选区「添加到对话」包装层。
 *  复用与 NumberedSource 相同的 evalSelection 逻辑：
 *  - 把 DOM 选区钳制到渲染区内，换算为源文本行号（indexOf 反查）。
 *  - 弹出「添加到对话」按钮（与源码视图同款外观）。 */
const EMPTY_ROOTS: readonly string[] = [];

export function MdSelectionArea({
  text,
  path,
  fileName,
  ext,
  sessionId,
  linkSessionId,
  readOnly = false,
  addSelection,
  t,
}: {
  text: string;
  path: string;
  fileName: string;
  ext: string;
  sessionId: string;
  linkSessionId?: string;
  readOnly?: boolean;
  addSelection: (sessionId: string, sel: CodeSelection) => void;
  t: (key: MsgKey, params?: TParams) => string;
}): JSX.Element {
  const effectiveLinkSessionId = linkSessionId ?? sessionId;
  const sessionMeta = useChatStore((s) => s.sessions.find((m) => m.id === effectiveLinkSessionId));
  const allowedRoots = useMemo(() => (sessionMeta ? sessionRootsOf(sessionMeta) : EMPTY_ROOTS), [sessionMeta]);
  const renderLink = useCallback(
    (props: ComponentPropsWithoutRef<'a'> & ExtraProps) => (
      <MdLink
        {...props}
        href={resolveMdLinkHref(path, props.href, readOnly)}
        sessionId={effectiveLinkSessionId}
      />
    ),
    [path, readOnly, effectiveLinkSessionId],
  );
  const renderImg = useCallback(
    (props: ComponentPropsWithoutRef<'img'> & ExtraProps) => (
      <MdPreviewImg
        {...props}
        docPath={path}
        sessionId={effectiveLinkSessionId}
        allowedRoots={allowedRoots}
      />
    ),
    [path, effectiveLinkSessionId, allowedRoots],
  );
  const rootRef = useRef<HTMLDivElement>(null);
  const [selBtn, setSelBtn] = useState<{ top: number; left: number; startLine: number; endLine: number; text: string } | null>(null);

  const evalSelection = (): void => {
    const root = rootRef.current;
    const sel = window.getSelection();
    if (!root || !sel || sel.isCollapsed || sel.rangeCount === 0) { setSelBtn(null); return; }
    const range = sel.getRangeAt(0);
    if (!range.intersectsNode(root)) { setSelBtn(null); return; }
    const r = range.cloneRange();
    if (!root.contains(r.startContainer)) r.setStart(root, 0);
    if (!root.contains(r.endContainer)) r.setEnd(root, root.childNodes.length);
    const snapshot = r.toString().replace(/\r\n/g, '\n').replace(/\n+$/, '');
    if (!snapshot.trim()) { setSelBtn(null); return; }
    const srcIdx = text.indexOf(snapshot);
    const startLine = srcIdx >= 0 ? text.slice(0, srcIdx).split('\n').length : 1;
    const endLine = startLine + snapshot.split('\n').length - 1;
    const rects = r.getClientRects();
    if (rects.length === 0) { setSelBtn(null); return; }
    const last = rects[rects.length - 1]!;
    const rootRect = root.getBoundingClientRect();
    setSelBtn({
      top: last.bottom - rootRect.top + 6,
      left: Math.min(last.right - rootRect.left, rootRect.width - 160),
      startLine,
      endLine,
      text: snapshot,
    });
  };

  useEffect(() => {
    const onSelChange = (): void => {
      const sel = window.getSelection();
      if (!rootRef.current || !sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.getRangeAt(0).intersectsNode(rootRef.current)) setSelBtn(null);
    };
    document.addEventListener('selectionchange', onSelChange);
    return () => document.removeEventListener('selectionchange', onSelChange);
  }, []);

  useEffect(() => { setSelBtn(null); }, [text]);

  return (
    <div
      ref={rootRef}
      className="relative"
      onMouseUp={evalSelection}
      onKeyUp={(e) => { if (e.shiftKey) evalSelection(); }}
    >
      <MdRender
        text={text}
        allowRawHtml
        className="md-body px-4 py-3"
        sessionId={effectiveLinkSessionId}
        a={renderLink}
        img={renderImg}
      />
      {selBtn && (
        <button
          style={{ top: selBtn.top, left: selBtn.left }}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => {
            addSelection(sessionId, {
              id: crypto.randomUUID(),
              path,
              fileName,
              ext,
              startLine: selBtn.startLine,
              endLine: selBtn.endLine,
              text: selBtn.text,
            });
            window.getSelection()?.removeAllRanges();
            setSelBtn(null);
          }}
          className="absolute z-20 flex animate-[sel-pop_.14s_ease-out] items-center gap-1.5 rounded-full bg-accent py-1 pl-2.5 pr-1.5 text-[11px] font-medium text-white shadow-lg shadow-accent/25 transition hover:brightness-110 active:scale-95"
        >
          <MessageSquarePlus size={12} />
          {t('addToChat')}
          <span className="rounded-full bg-white/20 px-1.5 font-mono text-[10px] leading-4 tabular-nums">
            {selBtn.startLine === selBtn.endLine ? `L${selBtn.startLine}` : `L${selBtn.startLine}-${selBtn.endLine}`}
          </span>
        </button>
      )}
    </div>
  );
}

/** 从选区端点向上找最近的预览行元素（data-ln），返回其 1-based 行号；
 *  找不到（选区不在代码行内 / 停在 spacer）返回 null。 */
function previewLineOf(pre: HTMLElement, node: Node | null): number | null {
  let el: Element | null = node instanceof Element ? node : (node?.parentElement ?? null);
  while (el && el !== pre && !el.hasAttribute('data-ln')) el = el.parentElement;
  return el && el !== pre ? Number(el.getAttribute('data-ln')) : null;
}

/** 带行号的代码视图 — highlight.js 整块着色后按行切分（跨行 token 颜色连续），
 *  gutter 悬停出折叠箭头（花括号/缩进块），行号列与代码共享行高，滚动同步。 */
export function NumberedSource({
  text,
  ext,
  path,
  fileName,
  sessionId,
  lineDiff,
  scrollRef,
  findMatches,
  findActiveIndex,
  findActiveLine,
  initialFolds,
  contentSig,
  onFoldsChange,
}: {
  text: string;
  ext: string;
  path: string;
  fileName: string;
  sessionId: string;
  lineDiff: LineDiff;
  /** 外层唯一滚动容器（FilePreview 的 contentScrollRef）——NumberedSource
   *  自己只渲染可视窗口，高度靠上下 spacer 撑足；垂直/水平滚动都由外层承担，
   *  行号列 sticky left，横向滚动条因此能像 VS Code 一样停在预览区底部。 */
  scrollRef: { current: HTMLDivElement | null };
  findMatches: PreviewFindMatch[];
  findActiveIndex: number;
  findActiveLine: number | null;
  initialFolds?: readonly number[];
  contentSig?: string | null;
  onFoldsChange?: (folds: number[]) => void;
}): JSX.Element {
  const t = useT();
  const addSelection = useChatStore((s) => s.addSelection);
  const lines = useMemo(() => text.split('\n'), [text]);
  const rootRef = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLDivElement>(null);
  /** 非 null = 选区浮动按钮（位置 + 已解析的行号/文本快照）。 */
  const [selBtn, setSelBtn] = useState<{ top: number; left: number; startLine: number; endLine: number; text: string } | null>(null);
  /** 已折叠的块头行号集合（1-based）；同内容重挂恢复，内容真正变化时清零。 */
  const [folds, setFolds] = useState<ReadonlySet<number>>(() => new Set(initialFolds ?? []));
  const onFoldsChangeRef = useRef(onFoldsChange);
  onFoldsChangeRef.current = onFoldsChange;
  /** 视口虚拟化状态：行高/上下 padding 恒定，可以直接按 scrollTop 换算首行。 */
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(600);
  // Sticky scroll 附属：横向滚动偏移（文本反向平移）、滚动容器/行号列宽度（吸附条尺寸与对齐）。
  const [scrollLeft, setScrollLeft] = useState(0);
  const [viewportW, setViewportW] = useState(800);
  const [gutterW, setGutterW] = useState(40);
  const gutterRef = useRef<HTMLDivElement | null>(null);
  const toggleFold = (ln: number): void =>
    setFolds((prev) => {
      const next = new Set(prev);
      if (next.has(ln)) next.delete(ln);
      else next.add(ln);
      onFoldsChangeRef.current?.([...next]);
      return next;
    });

  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onScroll = (): void => {
      setScrollTop(scroller.scrollTop);
      // 取整：亚像素 scrollLeft 每帧都变，不取整会多渲染。
      const x = Math.floor(scroller.scrollLeft);
      setScrollLeft((prev) => (prev === x ? prev : x));
    };
    const ro = new ResizeObserver(() => {
      setViewportH(scroller.clientHeight);
      setViewportW(scroller.clientWidth);
    });
    const roGutter = new ResizeObserver(() => setGutterW(gutterRef.current?.offsetWidth ?? 40));
    onScroll();
    ro.observe(scroller);
    if (gutterRef.current) roGutter.observe(gutterRef.current);
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      ro.disconnect();
      roGutter.disconnect();
    };
  }, [scrollRef, lines.length]);

  // 折叠点 + 行段渲染源：整块高亮后按行切分（跨行 token 颜色连续），
  // 切分结果与源行数不一致时退回纯文本（保证行号/行段一一对应不错位）。
  // 大文件跳过 hljs：全量高亮 50 万字符的 package-lock 单次就要 ~1s，
  // VS Code 对这类文件同样是先纯文本上屏，语法着色异步/按需补。
  const highlighted = useMemo<{ rows: string[]; ok: boolean }>(() => {
    if (text.length > HLJS_PREVIEW_MAX_CHARS || lines.length > HLJS_PREVIEW_MAX_LINES) return { rows: lines, ok: false };
    const lang = LANG_BY_EXT[ext] ?? ext;
    let out: string[] | undefined;
    try {
      if (lang && hljs.getLanguage(lang)) out = splitHighlightLines(hljs.highlight(text, { language: lang }).value);
      // 未知扩展名：仅对小文件自动探测，大文件直接纯文本（autoDetect 很贵）。
      else if (text.length < 60_000) out = splitHighlightLines(hljs.highlightAuto(text).value);
    } catch {
      /* fall through to plain text */
    }
    if (out && out.length === lines.length) return { rows: out, ok: true };
    return { rows: lines, ok: false };
  }, [text, ext, lines]);

  const foldRanges = useMemo(() => buildPreviewFoldRanges(lines), [lines]);
  const foldEndBy = useMemo(() => {
    const m = new Map<number, number>();
    for (const r of foldRanges) m.set(r.start, r.end);
    return m;
  }, [foldRanges]);
  const foldable = useMemo(() => new Set(foldRanges.map((r) => r.start)), [foldRanges]);
  // 可见行序列：折叠的块头行替换成一行「隐藏 N 行」占位，块内其余行跳过。
  const rows = useMemo(() => {
    const out: Array<{ kind: 'line' | 'fold'; n: number; hidden: number }> = [];
    let i = 1;
    while (i <= lines.length) {
      const end = foldEndBy.get(i);
      if (end !== undefined && folds.has(i)) {
        out.push({ kind: 'fold', n: i, hidden: end - i });
        i = end + 1;
      } else {
        out.push({ kind: 'line', n: i, hidden: 0 });
        i += 1;
      }
    }
    return out;
  }, [lines.length, foldEndBy, folds]);

  /** 每行命中范围（按全局 match index 排序），只在可视行上打 <mark>。 */
  const findByLine = useMemo(() => {
    const m = new Map<number, PreviewFindMatch[]>();
    for (const match of findMatches) {
      const arr = m.get(match.line);
      if (arr) arr.push(match);
      else m.set(match.line, [match]);
    }
    return m;
  }, [findMatches]);

  // 搜索跳转到某行时，自动展开包含该行的折叠块，保证命中可见。
  useEffect(() => {
    if (!findActiveLine) return;
    setFolds((prev) => {
      let next: Set<number> | null = null;
      for (const start of prev) {
        const end = foldEndBy.get(start);
        if (end !== undefined && start <= findActiveLine && findActiveLine <= end) {
          if (!next) next = new Set(prev);
          next.delete(start);
        }
      }
      if (next) onFoldsChangeRef.current?.([...next]);
      return next ?? prev;
    });
  }, [findActiveLine, foldEndBy]);

  // 文件内容真正发生变化时清掉旧选区与折叠态；同内容（如重挂或带 initialFolds 恢复）不误删。
  const prevSigRef = useRef<string>(contentSig ?? text);
  const prevIdentityRef = useRef<string>(`${sessionId}\0${path}`);
  useEffect(() => {
    setSelBtn(null);
    const id = `${sessionId}\0${path}`;
    const nextSig = contentSig ?? text;
    if (prevIdentityRef.current !== id) {
      prevIdentityRef.current = id;
      prevSigRef.current = nextSig;
      setFolds(new Set(initialFolds ?? []));
      return;
    }
    if (prevSigRef.current !== nextSig) {
      prevSigRef.current = nextSig;
      setFolds(new Set());
      onFoldsChangeRef.current?.([]);
    }
  }, [sessionId, path, text, contentSig, initialFolds]);

  /** 把 DOM 选区钳制到 <pre> 内，换算成 1-based 行号 + 文本快照并定位浮动按钮。 */
  const evalSelection = (): void => {
    const pre = preRef.current;
    const root = rootRef.current;
    const sel = window.getSelection();
    if (!pre || !root || !sel || sel.isCollapsed || sel.rangeCount === 0) {
      setSelBtn(null);
      return;
    }
    const range = sel.getRangeAt(0);
    if (!range.intersectsNode(pre)) {
      setSelBtn(null);
      return;
    }
    // 选区可能拖出代码区（截断提示条等）：首尾钳到 pre 内。
    const r = range.cloneRange();
    if (!pre.contains(r.startContainer)) r.setStart(pre, 0);
    if (!pre.contains(r.endContainer)) r.setEnd(pre, pre.childNodes.length);
    // 快照与行号永远自洽：截掉末尾多选的换行，终点行号由快照推出。
    const snapshot = r.toString().replace(/\r\n/g, '\n').replace(/\n+$/, '');
    if (!snapshot.trim()) {
      setSelBtn(null);
      return;
    }
    // 起始行号：优先按快照在原文中的位置反推（折叠后 DOM 行数会漂移）。
    // 跨折叠块的选区快照含隐藏缺口、不再是原文连续子串——此时按行元素
    // data-ln 锚点取**原文整行段**（含被折叠隐藏的行；VS Code 同语义：
    // 折叠纯视觉，选区/复制都按全文算）。
    const srcIdx = text.indexOf(snapshot);
    let startLine: number;
    let snapText = snapshot;
    if (srcIdx >= 0) {
      startLine = text.slice(0, srcIdx).split('\n').length;
    } else {
      const sLn = previewLineOf(pre, r.startContainer);
      const eLn = previewLineOf(pre, r.endContainer);
      if (sLn != null && eLn != null && eLn >= sLn) {
        startLine = sLn;
        snapText = lines.slice(sLn - 1, eLn).join('\n');
      } else {
        startLine = probeStartLine(pre, r.startContainer, r.startOffset);
      }
    }
    const endLine = startLine + snapText.split('\n').length - 1;
    // 按钮定位到选区末端右下角（相对 root，随内容一起滚动）。
    const rects = r.getClientRects();
    if (rects.length === 0) {
      setSelBtn(null);
      return;
    }
    const last = rects[rects.length - 1]!;
    const rootRect = root.getBoundingClientRect();
    setSelBtn({
      top: last.bottom - rootRect.top + 6,
      left: Math.max(8, Math.min(last.right - rootRect.left, rootRect.width - 150)),
      startLine,
      endLine,
      text: snapText,
    });
  };

  // 选区在代码区外折叠/转移时收起按钮（点击空白、选到别的面板等）。
  useEffect(() => {
    const onSelChange = (): void => {
      const pre = preRef.current;
      const sel = window.getSelection();
      if (!pre || !sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.getRangeAt(0).intersectsNode(pre)) setSelBtn(null);
    };
    document.addEventListener('selectionchange', onSelChange);
    return () => document.removeEventListener('selectionchange', onSelChange);
  }, []);

  const addToChat = (): void => {
    if (!selBtn) return;
    addSelection(sessionId, {
      id: crypto.randomUUID(),
      path,
      fileName,
      ext,
      startLine: selBtn.startLine,
      endLine: selBtn.endLine,
      text: selBtn.text,
    });
    window.getSelection()?.removeAllRanges();
    setSelBtn(null);
  };

  // 可视窗口 [firstRow, lastRow)。上下 spacer 撑足总高度，外层滚动条比例不变。
  const virtual = rows.length > PV_VIRTUAL_MIN_ROWS;
  // 虚拟化时 DOM 里只有可视行，w-max 会漏掉屏外长行——按全部可见行的最大
  // 视觉列数给代码列一个 ch 宽度，横向滚动条比例才能稳定（VS Code 同款）。
  const maxLineCols = useMemo(() => {
    if (!virtual) return 0;
    let max = 0;
    for (const r of rows) {
      // 折叠行渲染的是块头原文 + 行尾「⋯ N」胶囊（~6 视觉列），一并计入列宽，
      // 否则虚拟化下横向滚动宽度不含长块头、滚动比例失真。
      const len = visualCols(lines[r.n - 1] ?? '') + (r.kind === 'fold' ? 6 : 0);
      if (len > max) max = len;
    }
    return max;
  }, [virtual, rows, lines]);
  const firstRow = virtual
    ? Math.min(rows.length, Math.max(0, Math.floor((scrollTop - PV_TOP_PAD) / PV_ROW_H) - PV_OVERSCAN))
    : 0;
  const lastRow = virtual
    ? Math.max(firstRow, Math.min(rows.length, Math.ceil((scrollTop + (viewportH || 600) - PV_TOP_PAD) / PV_ROW_H) + PV_OVERSCAN))
    : rows.length;
  const slice = rows.slice(firstRow, lastRow);
  const topSpacer = firstRow * PV_ROW_H;
  const bottomSpacer = Math.max(0, (rows.length - lastRow) * PV_ROW_H);

  // Sticky scroll（预览态）：首可视行的缩进父链。锚点取 slice[0] 的行号——
  // rows 已含折叠收缩，滚动位置 → 可视行的换算天然精确。
  const anchorLn = slice[0]?.n ?? 1;
  const stickyChain = useMemo(() => computeStickyChain(lines, anchorLn), [lines, anchorLn]);
  // 复制兜底（VS Code 同语义：折叠纯视觉，跨折叠块复制拿到完整内容）。
  // 仅当选区确实跨过「正折叠着」的块头时才拦截重写剪贴板——普通跨行选区
  // 保持浏览器默认行为，部分行选择的保真度不变。
  const handleCopy = (e: React.ClipboardEvent<HTMLDivElement>): void => {
    const pre = preRef.current;
    const sel = window.getSelection();
    if (!pre || !sel || sel.isCollapsed || sel.rangeCount === 0) return;
    const range = sel.getRangeAt(0);
    if (!range.intersectsNode(pre)) return;
    const sLn = previewLineOf(pre, range.startContainer);
    const eLn = previewLineOf(pre, range.endContainer);
    if (sLn == null || eLn == null || eLn < sLn) return;
    const spansFolded = rows.some((rr) => rr.kind === 'fold' && rr.n >= sLn && rr.n <= eLn);
    if (!spansFolded) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', lines.slice(sLn - 1, eLn).join('\n'));
  };

  return (
    <div
      ref={rootRef}
      className="relative flex w-max min-w-full font-mono text-[13px] leading-5"
      onMouseUp={evalSelection}
      onCopy={handleCopy}
      onKeyUp={(e) => {
        // 键盘 Shift+方向键选择也能触发。
        if (e.shiftKey) evalSelection();
      }}
    >
      <div ref={gutterRef} className="pv-gutter-col sticky left-0 z-10 shrink-0 select-none bg-bg pb-2 pt-2 text-right text-ink-faint">
        {topSpacer > 0 && <div style={{ height: topSpacer }} />}
        {slice.map((r) => {
          if (r.kind === 'fold') {
            return (
              <div key={`f${r.n}`} className="pv-fold-line-bg group relative px-2">
                <Tip content={t('fpExpandRegion')}>
                  <button
                    onClick={() => toggleFold(r.n)}
                    className="flex w-full items-center justify-end leading-5 text-ink-faint transition hover:text-ink"
                  >
                    <span className="text-ink-faint/70 tabular-nums">{r.n}</span>
                    <span className="flex w-3.5 shrink-0 items-center justify-center">
                      <ChevronRight size={11} />
                    </span>
                  </button>
                </Tip>
              </div>
            );
          }
          const kind = lineDiff.rows.get(r.n) ?? (lineDiff.dels.has(r.n) ? 'del' : null);
          const isHeader = foldable.has(r.n);
          return (
            <div
              key={r.n}
              className={`group relative px-2 ${kind === 'add' ? 'pv-diff-gutter-add' : kind === 'mod' ? 'pv-diff-gutter-mod' : kind === 'del' ? 'pv-diff-gutter-del' : ''}`}
            >
              <span className="flex items-center justify-end leading-5">
                <span className="tabular-nums">{r.n}</span>
                <span className="flex w-3.5 shrink-0 items-center justify-center">
                  {isHeader && (
                    <Tip content={t('fpFoldRegion')}>
                      <button
                        onClick={() => toggleFold(r.n)}
                        className="pv-fold-btn relative flex h-5 w-3.5 items-center justify-center rounded text-ink-faint/70 transition after:absolute after:-inset-y-1 after:-left-7 after:-right-1 after:content-[''] hover:bg-bg-hover hover:text-ink"
                      >
                        <ChevronDown size={11} />
                      </button>
                    </Tip>
                  )}
                </span>
              </span>
            </div>
          );
        })}
        {bottomSpacer > 0 && <div style={{ height: bottomSpacer }} />}
      </div>
      <div
        ref={preRef}
        // data-pv-code：FilePreview 的 Ctrl+A 全选定位代码列（排除行号列/胶囊按钮）；
        // data-pv-virtual：虚拟化时 DOM 只有可视窗口，全选退化为「直复制全文 + 提示」。
        data-pv-code=""
        {...(virtual ? { 'data-pv-virtual': '' } : {})}
        className="hljs grow bg-transparent px-3 pb-2 pt-2"
        style={virtual ? { minWidth: `calc(${Math.max(maxLineCols, 1)}ch + 24px)` } : undefined}
      >
        {topSpacer > 0 && <div style={{ height: topSpacer }} />}
        {slice.map((r) => {
          if (r.kind === 'fold') {
            // VS Code 同款：折叠不吞块头——头行原文照常上屏（高亮/搜索标记/diff 底色
            // 与普通行同一管线），行尾缀一枚「⋯ N」展开胶囊替代被隐藏的块体，
            // 折叠后对象/函数名仍可读。
            const raw = lines[r.n - 1]!;
            const ranges = findByLine.get(r.n);
            let html: string;
            if (highlighted.ok) {
              html = injectIndentGuides(highlighted.rows[r.n - 1]!, raw);
              if (ranges) html = markFindInHtml(html, raw, ranges, findActiveIndex);
            } else {
              html = plainHtmlWithFind(raw, ranges, findActiveIndex);
            }
            return (
              <div key={`fc${r.n}`} data-ln={r.n} className="pv-fold-line-bg flex min-h-5 items-baseline whitespace-pre">
                <span dangerouslySetInnerHTML={{ __html: html }} />
                <Tip content={t('fpExpandRegion')}>
                  <button
                    onClick={() => toggleFold(r.n)}
                    className="relative ml-1 flex shrink-0 select-none items-center gap-0.5 self-center rounded px-1.5 font-mono text-[11px] leading-5 text-ink-faint transition after:absolute after:-inset-y-1 after:-inset-x-0.5 after:content-[''] hover:bg-bg-hover hover:text-ink"
                  >
                    <ChevronRight size={10} className="shrink-0" />
                    <span className="tabular-nums">⋯ {r.hidden}</span>
                  </button>
                </Tip>
              </div>
            );
          }
          const raw = lines[r.n - 1]!;
          const ranges = findByLine.get(r.n);
          let html: string;
          if (highlighted.ok) {
            html = injectIndentGuides(highlighted.rows[r.n - 1]!, raw);
            if (ranges) html = markFindInHtml(html, raw, ranges, findActiveIndex);
          } else {
            html = plainHtmlWithFind(raw, ranges, findActiveIndex);
          }
          return <div key={r.n} data-ln={r.n} className="min-h-5 whitespace-pre" dangerouslySetInnerHTML={{ __html: html }} />;
        })}
        {bottomSpacer > 0 && <div style={{ height: bottomSpacer }} />}
      </div>
      {/* Sticky scroll（预览态，VS Code 同款语义）：首可视行的缩进父链吸附顶部，
          点击行跳转。第三个 flex 项 sticky top-0 + h-0 钉在外层滚动容器视口顶、
          不占布局；宽度取滚动容器 clientWidth（覆盖行号列+代码区），文本
          translateX(-scrollLeft) 与横向滚动同步，paddingLeft 对齐代码区左缘。 */}
      {stickyChain.length > 0 && (
        <div className="sticky top-0 z-20 h-0 self-start" style={{ width: viewportW }}>
          <div data-sticky-bar="" className="absolute inset-x-0 top-0 overflow-hidden border-b border-line/70 bg-bg-input">
            {stickyChain.map((s) => (
              <Tip key={s.ln} content={`L${s.ln}`}>
                <button
                  onClick={() => {
                    const el = scrollRef.current;
                    if (el) el.scrollTo({ top: Math.max(0, (s.ln - 1) * PV_ROW_H + PV_TOP_PAD - el.clientHeight / 2), behavior: 'smooth' });
                  }}
                  className="block h-5 w-full overflow-hidden text-left font-mono text-[13px] leading-5 text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
                >
                  <span className="inline-block whitespace-pre" style={{ paddingLeft: gutterW + 12, transform: `translateX(${-scrollLeft}px)` }}>
                    {s.text}
                  </span>
                </button>
              </Tip>
            ))}
          </div>
        </div>
      )}
      {selBtn && (
        <button
          style={{ top: selBtn.top, left: selBtn.left }}
          // mousedown 阻止默认：保住 DOM 选区，click 才能拿到完整快照。
          onMouseDown={(e) => e.preventDefault()}
          onClick={addToChat}
          className="absolute z-20 flex animate-[sel-pop_.14s_ease-out] items-center gap-1.5 rounded-full bg-accent py-1 pl-2.5 pr-1.5 text-[11px] font-medium text-white shadow-lg shadow-accent/25 transition hover:brightness-110 active:scale-95"
        >
          <MessageSquarePlus size={12} />
          {t('addToChat')}
          {/* 选区行号徽标 — 投递前就能确认范围 */}
          <span className="rounded-full bg-white/20 px-1.5 font-mono text-[10px] leading-4 tabular-nums">
            {selBtn.startLine === selBtn.endLine ? `L${selBtn.startLine}` : `L${selBtn.startLine}-${selBtn.endLine}`}
          </span>
        </button>
      )}
    </div>
  );
}

/** 右侧变更概览条（VS Code overview ruler 语义，按三面同源设计）：
 *  整文档按行号比例映射到可见高度；相邻同类变更行合并成连续竖条——
 *  新增绿 / 修改琥珀 / 删除红短杠（对应 VS Code 的 Added/Changed/Removed lines）。
 *  竖条可点击跳转到对应行；容器 pointer-events-none，不挡底层滚动条。 */
export function DiffOverview({ lineDiff, total, onJump }: { lineDiff: LineDiff; total: number; onJump: (line: number) => void }): JSX.Element {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [height, setHeight] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setHeight(el.clientHeight));
    ro.observe(el);
    setHeight(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  /** 相邻同类变更行合并为一根竖条；删除行单独成短杠（后渲染，叠在同位置条之上）。 */
  const marks = useMemo(() => {
    const bars: Array<{ from: number; to: number; kind: 'add' | 'mod' | 'del' }> = [];
    const sorted = [...lineDiff.rows.entries()].sort((a, b) => a[0] - b[0]);
    for (const [ln, kind] of sorted) {
      const last = bars[bars.length - 1];
      if (last && last.kind === kind && last.to === ln - 1) last.to = ln;
      else bars.push({ from: ln, to: ln, kind });
    }
    for (const ln of lineDiff.dels) bars.push({ from: ln, to: ln, kind: 'del' });
    return bars;
  }, [lineDiff]);

  // step 封顶 20px/行（= 编辑器行高）：文档不足一屏时退化为 1:1 映射（minimap 语义），
  // 否则 1~2 行的小文件里一行修改会被等比放大成半屏/全屏长的条。
  const step = height > 0 && total > 0 ? Math.min(height / total, 20) : 0;
  const KIND_LABEL = { add: t('fpDiffAdd'), mod: t('fpDiffMod'), del: t('fpDiffDel') } as const;
  // 扩大横向（16px，右缘让开 4px 纵向滚动条）与纵向（≥16px，底缘让开横向滚动条命中区）点击热区；
  // 视觉色条保持 3px 居中置于内部 z-10 层（按钮自身不建 stacking context），邻近条热区不抢可见色条点击。
  const HIT_MIN_H = 16;
  const HIT_TOP_CUSHION = 6;

  return (
    // 下缘让开加宽后的横向滚动条命中区（否则最后几像素的竖条被条带盖住、
    // 既看不全也点不到）。高度取「真正可见的代码区」，比例映射也更准。
    <div
      ref={ref}
      data-diff-overview=""
      className="pointer-events-none absolute right-2 top-2 z-10 w-[3px]"
      style={{ bottom: 'calc(var(--code-scrollbar-hit, 12px) + 2px)' }}
    >
      {step > 0 &&
        marks.map((m, i) => {
          const barH = Math.max(m.kind === 'del' ? 2 : 3, (m.to - m.from + 1) * step);
          const barTop = Math.min((m.from - 1) * step, Math.max(0, height - barH));
          const hitH = Math.max(barH, HIT_MIN_H);
          const hitTop = Math.max(-HIT_TOP_CUSHION, Math.min(barTop - (hitH - barH) / 2, Math.max(0, height - hitH)));
          const innerTop = barTop - hitTop;
          const label = `${KIND_LABEL[m.kind]} · L${m.from}${m.to > m.from ? `-${m.to}` : ''}`;
          return (
            <Tip key={i} content={label}>
              <button
                type="button"
                aria-label={label}
                onClick={() => onJump(m.from)}
                className="group pointer-events-auto absolute -right-1 w-4 cursor-pointer"
                style={{ top: hitTop, height: hitH }}
              >
                <span
                  aria-hidden
                  className={`absolute right-1 z-10 w-[3px] rounded-sm opacity-60 transition-opacity group-hover:opacity-100 ${
                    m.kind === 'add' ? 'bg-ok' : m.kind === 'mod' ? 'bg-warn' : 'bg-err'
                  }`}
                  style={{ top: innerTop, height: barH }}
                />
              </button>
            </Tip>
          );
        })}
    </div>
  );
}

/** 编辑状态栏：光标行/列、选区字符数、语言、git 状态、编码（VS Code 底栏风格）。 */
export function EditorStatusBar({
  stat,
  ext,
  gitBase,
  className,
}: {
  stat: { line: number; col: number; selLen: number };
  ext: string;
  gitBase: GitBaseContent | null;
  /** 外层定位（如绝对定位浮底）需要追加的 class，base className 必须保留以维持 flex 布局。 */
  className?: string;
}): JSX.Element {
  const t = useT();
  const gitCls =
    gitBase?.status === 'M'
      ? 'text-warn'
      : gitBase?.status === 'A' || gitBase?.status === 'U'
        ? 'text-ok'
        : gitBase?.status === 'D'
          ? 'text-err'
          : 'text-info';
  return (
    <div className={`flex items-center gap-3 border-t border-line bg-bg-panel px-3 py-[3px] font-mono text-[10.5px] text-ink-faint ${className ?? ''}`}>
      <span className="tabular-nums">{t('fpLnCol', { ln: stat.line, col: stat.col })}</span>
      {stat.selLen > 0 && <span className="tabular-nums">{t('fpSelected', { n: stat.selLen })}</span>}
      <span className="ml-auto">{ext ? ext.toUpperCase() : t('fpPlainText')}</span>
      {gitBase?.status && <span className={`font-bold ${gitCls}`}>{gitBase.status}</span>}
      <span>UTF-8</span>
    </div>
  );
}

export function IconBtn({
  title,
  onClick,
  disabled,
  accent,
  children,
  'data-action': dataAction,
}: {
  title: string;
  onClick: () => void;
  /** 禁用态：灰化 + 不响应（用于「无改动时保存按钮置灰」）。 */
  disabled?: boolean;
  /** 高亮态：accent 色（用于「有未保存改动」的保存按钮）。 */
  accent?: boolean;
  children: React.ReactNode;
  /** 探针/测试定位锚点（编辑按钮）。 */
  'data-action'?: string;
}): JSX.Element {
  return (
    <Tip content={title}>
      <button
        onClick={onClick}
        disabled={disabled}
        data-action={dataAction}
        className={`shrink-0 rounded-md p-1 ${
          disabled
            ? 'cursor-default text-ink-faint/40'
            : accent
              ? 'text-accent hover:bg-bg-hover'
              : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
        }`}
      >
        {children}
      </button>
    </Tip>
  );
}

/** 文件预览 HTML 沙箱：与代码块预览共用 cs-preview:// 管道（响应头 CSP
 *  default-src 'none' / 外部资源默认全禁 / iframe 无 allow-same-origin）。
 *  普通点击的 HTML 文件走这里；要跑脚本/DevTools/批注请用 Alt+点击。 */
function createHtmlPreviewId(): string {
  try {
    const uuid = globalThis.crypto?.randomUUID?.();
    if (uuid) return uuid;
  } catch {
    /* 无 crypto.randomUUID 的环境走随机兜底 */
  }
  return 'p-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

function readFilePreviewTheme(): { mode: 'dark' | 'light'; background?: string; foreground?: string } {
  const root = document.documentElement;
  const mode: 'dark' | 'light' = root.dataset.mode === 'dark' ? 'dark' : 'light';
  let background: string | undefined;
  let foreground: string | undefined;
  try {
    const style = getComputedStyle(root);
    background = style.getPropertyValue('--bg').trim() || undefined;
    foreground = style.getPropertyValue('--ink').trim() || undefined;
  } catch {
    /* 极端环境下不传色，主进程按 mode 回落缺省 */
  }
  return { mode, background, foreground };
}

export function SandboxedHtmlPreview({
  text,
  path,
  initialScrollTop = 0,
  initialDocRevision = 0,
  onSaveScrollTop,
  onDocRevisionChange,
}: {
  text: string;
  path: string;
  initialScrollTop?: number;
  initialDocRevision?: number;
  onSaveScrollTop?: (scrollTop: number) => void;
  onDocRevisionChange?: (rev: number) => void;
}): JSX.Element {
  const t = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const idRef = useRef<string | null>(null);
  if (idRef.current === null) idRef.current = createHtmlPreviewId();
  const revisionRef = useRef(initialDocRevision);
  const restoredForUrlRef = useRef<string | null>(null);
  const saveScrollRef = useRef(onSaveScrollTop);
  saveScrollRef.current = onSaveScrollTop;
  const revChangeRef = useRef(onDocRevisionChange);
  revChangeRef.current = onDocRevisionChange;
  const desiredScrollRef = useRef(initialScrollTop);
  desiredScrollRef.current = initialScrollTop;

  useEffect(() => {
    const onMsg = (e: MessageEvent): void => {
      const win = iframeRef.current?.contentWindow;
      if (!win || e.source !== win) return;
      const data = e.data as { source?: string; type?: string; scrollTop?: number } | null;
      if (!data || data.source !== 'cs-preview') return;
      if (data.type === 'scroll' && typeof data.scrollTop === 'number') {
        saveScrollRef.current?.(Math.max(0, data.scrollTop));
      } else if ((data.type === 'ready' || data.type === 'height') && url && restoredForUrlRef.current !== url) {
        if (desiredScrollRef.current > 0) {
          try {
            win.postMessage({ source: 'cs-preview', type: 'restore-scroll', scrollTop: desiredScrollRef.current }, '*');
          } catch {
            /* ignore */
          }
        }
        if (data.type === 'height') restoredForUrlRef.current = url;
      }
    };
    window.addEventListener('message', onMsg);
    return () => window.removeEventListener('message', onMsg);
  }, [url]);

  useEffect(() => {
    const id = idRef.current;
    if (!id) return;
    const publish = window.cyberslots.htmlPreviewPublish;
    if (typeof publish !== 'function') {
      setError(t('htmlPreviewUnsupported'));
      return;
    }
    const revision = ++revisionRef.current;
    revChangeRef.current?.(revision);
    restoredForUrlRef.current = null;
    setUrl(null);
    setError(null);
    void publish({
      id,
      raw: text,
      lang: 'html',
      streaming: false,
      revision,
      policy: { scripts: 'block', external: 'block' },
      theme: readFilePreviewTheme(),
    })
      .then((res) => {
        if (revision !== revisionRef.current) return;
        if (res.ok) setUrl(res.url);
        else setError(res.error === 'too-large' ? t('htmlPreviewTooLarge') : t('htmlPreviewFailed'));
      })
      .catch(() => {
        if (revision === revisionRef.current) setError(t('htmlPreviewFailed'));
      });
  }, [text]);
  useEffect(() => () => {
    const id = idRef.current;
    const release = window.cyberslots.htmlPreviewRelease;
    if (id && typeof release === 'function') void release.call(window.cyberslots, id).catch(() => undefined);
  }, []);

  if (error) return <div className="p-4 text-ui text-ink-faint">{error}</div>;
  if (!url) {
    return (
      <div className="flex h-full items-center justify-center gap-2 p-4 text-ui text-ink-faint">
        <BrandSpinner size={12} color="var(--accent)" /> {t('loading')}
      </div>
    );
  }
  return (
    <iframe
      ref={iframeRef}
      title={path}
      src={url}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      onLoad={() => {
        if (desiredScrollRef.current > 0) {
          try {
            iframeRef.current?.contentWindow?.postMessage(
              { source: 'cs-preview', type: 'restore-scroll', scrollTop: desiredScrollRef.current },
              '*',
            );
          } catch {
            /* ignore */
          }
        }
      }}
      className="h-full w-full border-0 bg-white"
    />
  );
}
