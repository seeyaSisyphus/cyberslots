/**
 * FilePreview — read/edit a workspace file. Markdown opens in rendered
 * preview by default (spec F6); code shows with highlight.js syntax
 * colors + line numbers. Edit mode is a plain editor with save.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { rehypeCodeContext } from '../../rehypeCodeContext';
import hljs from 'highlight.js';
import CodeMirror from '@uiw/react-codemirror';
import { languages } from '@codemirror/language-data';
import { foldable, foldEffect, foldService, foldedRanges, HighlightStyle, LanguageDescription, syntaxHighlighting, unfoldEffect, type LanguageSupport } from '@codemirror/language';
import { Compartment, RangeSet, RangeSetBuilder, StateEffect, StateField, type EditorState, type Text } from '@codemirror/state';
import { vsFindSearch } from './cmFindPanel';
import { Decoration, EditorView, GutterMarker, ViewPlugin, highlightTrailingWhitespace, keymap, lineNumberMarkers, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { ChevronDown, ChevronRight, Code2, Eye, ExternalLink, FolderGit2, FolderOpen, MessageSquarePlus, Monitor, Pencil, Save, WrapText, X } from 'lucide-react';

import type { GitBaseContent } from '@shared/ipc';
import { useChatStore } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { FileLabel } from '../changedFilePath';
import { useT } from '../../i18n';
import { useEscClose } from '../../hooks/useEscClose';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { computeLineDiff, EMPTY_LINE_DIFF, type LineDiff } from './diffRows';
import MdLink from '../MdLink';

import type { OpenTarget } from '@shared/ipc';

/** ext → highlight.js language id（常见别名修正） */
const LANG_BY_EXT: Record<string, string> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  py: 'python',
  rs: 'rust',
  rb: 'ruby',
  kt: 'kotlin',
  yml: 'yaml',
  ps1: 'powershell',
  sh: 'bash',
  toml: 'ini',
  vue: 'xml',
  html: 'xml',
  htm: 'xml',
  svg: 'xml',
};

/** git 状态徽标配色（与文件树 GIT_COLORS 同语义）：新增绿 / 修改琥珀 / 删除红 / 重命名蓝。 */
const GIT_BADGE_CLS: Record<string, string> = {
  M: 'bg-warn/15 text-warn',
  A: 'bg-ok/15 text-ok',
  U: 'bg-ok/15 text-ok',
  D: 'bg-err/15 text-err',
  R: 'bg-info/15 text-info',
};

/** 可直接 <img> 渲染的图片扩展名 — 命中即走 data URL 预览，不读文本。 */
const IMG_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'avif', 'svg']);

const EMPTY_STICKY: Array<{ ln: number; text: string }> = [];

/** Sticky scroll 父链（VS Code indentation 模型同款语义）：从首个可见行向上找
 *  「缩进严格更小」的非空行递归成链（最多 max 级）。基线取首个可见行自身缩进，
 *  因此已经 dedent 结束的块不会被误收进链。上扫预算兜底超深嵌套文件。 */
function computeStickyChain(doc: Text, firstVisible: number, max = 3): Array<{ ln: number; text: string }> {
  const indentOf = (ln: number): number | null => {
    const s = doc.line(ln).text;
    if (!s.trim()) return null; // 空行不做锚点
    return (/^[ \t]*/.exec(s)?.[0] ?? '').replace(/\t/g, '  ').length;
  };
  const chain: Array<{ ln: number; text: string }> = [];
  let cur = indentOf(firstVisible) ?? Number.POSITIVE_INFINITY;
  let budget = 2000;
  for (let ln = firstVisible - 1; ln >= 1 && chain.length < max && budget-- > 0; ln--) {
    const ind = indentOf(ln);
    if (ind === null || ind >= cur) continue;
    chain.unshift({ ln, text: doc.line(ln).text });
    cur = ind;
    if (ind === 0) break;
  }
  return chain;
}

interface Props {
  path: string;
  root: string;
  /** 多根 workspace：header 目录前缀补 root 名（与 ChangesList 同口径）。 */
  showRootName?: boolean;
  /** 所属会话 —— 「添加到对话」把选区卡片投递到该会话的输入框。 */
  sessionId: string;
  /** 变化时重新读盘刷新（AI 编辑/回退后实时同步）。 */
  reloadKey?: string;
  /** 打开时滚动到的行号（AI 文件链接 path:line）；1-based，未提供不跳转。 */
  initialLine?: number;
  onClose: () => void;
}

type Mode = 'preview' | 'source' | 'edit';

/** 编辑模式 CodeMirror 主题：底色交给容器，行号/光标/选区跟随主题变量，
 *  token 色取 --code-*（与预览模式 .hljs 同一色板）。 */
const CM_THEME = EditorView.theme({
  '&': { height: '100%', fontSize: '12px', backgroundColor: 'transparent', color: 'var(--ink)' },
  '.cm-scroller': { fontFamily: 'Iosevka, "Cascadia Code", Consolas, monospace', lineHeight: '20px' },
  // 上下 padding 与预览态 <pre class="py-2"> (8px) 对齐，水平 padding 与预览态 <div class="px-3"> (12px) 对齐。
  // 编辑态若 padding 大于预览态，切到编辑模式后内容会向右下「挪」一点，跟预览态对不齐。
  '.cm-content': { padding: '8px 0', caretColor: 'var(--ink)' },
  '.cm-line': { padding: '0 12px' },
  '.cm-gutters': { backgroundColor: 'transparent', borderRight: 'none', color: 'var(--ink-faint)' },
  // 行号列：每行由 LineGutterMarker 渲染「行号 + 14px 图标槽」，flex 居右，
  // padding/gap 与预览态 NumberedSource 的 px-2（左右 8px）+ w-3.5 图标槽完全一致，
  // 切换编辑/预览模式行号列宽度恒定不跳动。minWidth 兜底 1-2 位数。
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '30px', padding: '0 8px', display: 'flex', alignItems: 'center', justifyContent: 'flex-end' },
  '.cm-line-gutter-inner': { display: 'flex', alignItems: 'center', justifyContent: 'flex-end' },
  '.cm-line-gutter-num': { fontVariantNumeric: 'tabular-nums', whiteSpace: 'pre' },
  '.cm-foldSlot': { display: 'flex', alignItems: 'center', justifyContent: 'center', width: '14px', flexShrink: '0' },
  // 选区：隐藏 CM 默认的字符级矩形层，改用行级装饰（SELECTION_LINE_HIGHLIGHT）。
  // 必须匹配 CM 基础主题 `.cm-scroller .cm-selectionLayer` 的选择器深度，
  // 否则基础主题特异性更高会覆盖。用 background 短属性覆盖基础主题的 background。
  '&.cm-focused .cm-scroller .cm-selectionLayer .cm-selectionBackground': { background: 'transparent' },
  '& .cm-scroller .cm-selectionLayer .cm-selectionBackground': { background: 'transparent' },
  // brand-hi 18%：暗色 #f6e2a4 → 淡雅奶金；浅色 #c99d3f → 柔暖金。
  '.cm-selected-line': { backgroundColor: 'color-mix(in srgb, var(--brand-hi) 18%, transparent)' },
  // 光标所在行（非选区）— 极淡中性提亮，不与选区混淆。
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--ink) 5%, transparent)' },
  '.cm-cursor, .cm-dropCursor': { borderLeftColor: 'var(--ink)' },
  '&.cm-focused': { outline: 'none' },
  // ── 搜索 / 替换面板（VS Code 风格浮动面板）──
  // cm-panels 容器脱离文档流，面板绝对定位浮于编辑器右上角
  '.cm-panels': {
    backgroundColor: 'transparent',
    border: 'none',
  },
  '.cm-panels-top': {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    zIndex: '30',
    pointerEvents: 'none',
  },
  // 浮动面板主容器
  '.cm-panel.cm-vsfind': {
    pointerEvents: 'auto',
    position: 'absolute',
    top: '6px',
    right: '14px',
    display: 'flex',
    gap: '2px',
    alignItems: 'flex-start',
    backgroundColor: 'var(--bg-panel)',
    border: '1px solid var(--line)',
    borderRadius: '6px',
    boxShadow: '0 4px 16px rgb(0 0 0 / 16%)',
    padding: '4px 4px 4px 2px',
    fontSize: '12px',
    color: 'var(--ink)',
  },
  // 展开/折叠替换行的 chevron
  '.cm-vsf-expand': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '18px',
    height: '24px',
    padding: 0,
    margin: 0,
    border: 'none',
    background: 'none',
    color: 'var(--ink-faint)',
    cursor: 'pointer',
    borderRadius: '3px',
    flexShrink: '0',
    '&:hover': { color: 'var(--ink)', backgroundColor: 'var(--bg-hover)' },
  },
  '.cm-vsf-body': {
    display: 'flex',
    flexDirection: 'column',
    gap: '4px',
  },
  '.cm-vsf-row': {
    display: 'flex',
    alignItems: 'center',
    gap: '4px',
  },
  // 输入框 + 内嵌 toggle 容器
  '.cm-vsf-inputbox': {
    display: 'flex',
    alignItems: 'center',
    border: '1px solid var(--line)',
    borderRadius: '4px',
    backgroundColor: 'var(--bg-input)',
    padding: '1px 2px',
    gap: '1px',
    minWidth: '180px',
    '&:focus-within': { borderColor: 'var(--accent)' },
  },
  '.cm-vsf-input': {
    flex: '1',
    minWidth: '60px',
    border: 'none',
    outline: 'none',
    backgroundColor: 'transparent',
    color: 'var(--ink)',
    padding: '2px 4px',
    fontSize: '12px',
    fontFamily: 'inherit',
    lineHeight: '20px',
  },
  // 无匹配时输入框红色边框
  '.cm-vsf-inputbox:has(.cm-vsf-no-match)': {
    borderColor: 'var(--err)',
  },
  // 内嵌 toggle 按钮 (Aa / ab / .*)
  '.cm-vsf-toggle': {
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '22px',
    height: '20px',
    padding: '0 3px',
    border: '1px solid transparent',
    borderRadius: '3px',
    background: 'none',
    color: 'var(--ink-faint)',
    fontSize: '11px',
    fontFamily: 'Iosevka, "Cascadia Code", Consolas, monospace',
    fontWeight: '600',
    cursor: 'pointer',
    lineHeight: '1',
    '&:hover': {
      color: 'var(--ink-soft)',
      backgroundColor: 'var(--bg-hover)',
    },
    '&.active': {
      color: 'var(--accent)',
      backgroundColor: 'color-mix(in srgb, var(--accent) 14%, transparent)',
      borderColor: 'color-mix(in srgb, var(--accent) 35%, transparent)',
    },
  },
  // 匹配计数
  '.cm-vsf-count': {
    fontSize: '11px',
    color: 'var(--ink-faint)',
    whiteSpace: 'nowrap',
    minWidth: '50px',
    textAlign: 'center',
    userSelect: 'none',
  },
  '.cm-vsf-no-results': {
    color: 'var(--err)',
  },
  // 图标按钮 (↑ ↓ × replace replace-all)
  '.cm-vsf-icon-btn': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '22px',
    height: '22px',
    padding: 0,
    border: 'none',
    borderRadius: '3px',
    background: 'none',
    color: 'var(--ink-soft)',
    cursor: 'pointer',
    '&:hover': {
      backgroundColor: 'var(--bg-hover)',
      color: 'var(--ink)',
    },
  },
  '.cm-vsf-close:hover': {
    backgroundColor: 'color-mix(in srgb, var(--err) 18%, transparent)',
    color: 'var(--err)',
  },
  // 替换行
  '.cm-vsf-replace-row': {
    paddingTop: '0',
  },
  // ── 保留 cm-textfield / cm-button 供其他 CM 面板使用 ──
  '.cm-textfield': {
    backgroundColor: 'var(--bg)',
    color: 'var(--ink)',
    border: '1px solid var(--line)',
    borderRadius: '4px',
    padding: '2px 6px',
    fontSize: '12px',
    outline: 'none',
  },
  '.cm-textfield:focus': { borderColor: 'var(--accent)' },
  '.cm-button': {
    backgroundColor: 'var(--accent-soft)',
    color: 'var(--accent)',
    border: '1px solid color-mix(in srgb, var(--accent) 35%, transparent)',
    borderRadius: '4px',
    padding: '2px 8px',
    fontSize: '11px',
    fontWeight: '500',
    cursor: 'pointer',
  },
  '.cm-button:hover': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 12%, var(--accent-soft))',
    borderColor: 'color-mix(in srgb, var(--accent) 55%, transparent)',
    color: 'var(--accent)',
  },
  // ── 自动补全 / 工具提示 ──
  '.cm-tooltip': {
    backgroundColor: 'var(--bg-input)',
    color: 'var(--ink)',
    border: '1px solid var(--line)',
    borderRadius: '8px',
    boxShadow: '0 8px 24px rgb(0 0 0 / 14%)',
    overflow: 'hidden',
  },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { backgroundColor: 'var(--accent-soft)', color: 'var(--ink)' },
  '.cm-completionDetail': { color: 'var(--ink-faint)', marginLeft: '6px', fontSize: '10.5px' },
  '.cm-tooltip.cm-tooltip-autocomplete > ul': { fontFamily: 'Iosevka, "Cascadia Code", Consolas, monospace', fontSize: '12px', maxHeight: '220px' },
  // ── 代码折叠（foldGutter 扩展已移除，折叠图标合并到行号列，详见 LineGutterMarker） ──
  '.cm-foldMarker': { display: 'flex', alignItems: 'center', justifyContent: 'center', width: '14px', height: '20px', cursor: 'pointer', borderRadius: '3px', color: 'var(--ink-faint)', '&:hover': { color: 'var(--ink)', backgroundColor: 'var(--bg-hover)' } },
  '.cm-foldPlaceholder': {
    backgroundColor: 'var(--bg-active)',
    color: 'var(--ink-soft)',
    border: '1px solid var(--line)',
    borderRadius: '3px',
    margin: '0 2px',
  },
  // ── 匹配高亮（搜索命中 / 选中词 / 括号）──
  '.cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 26%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)',
  },
  '.cm-searchMatch-selected': { backgroundColor: 'var(--selection-bg)' },
  '.cm-selectionMatch': { backgroundColor: 'color-mix(in srgb, var(--accent) 20%, transparent)' },
  '.cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 16%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--accent) 45%, transparent)',
  },
  '.cm-trailingSpace': { backgroundColor: 'color-mix(in srgb, var(--err) 22%, transparent)' },
});

/** token 色映射 — 与 index.css 的 .hljs 规则逐类对应。 */
const CM_HIGHLIGHT = HighlightStyle.define([
  { tag: tags.comment, color: 'var(--ink-faint)', fontStyle: 'italic' },
  {
    tag: [tags.keyword, tags.moduleKeyword, tags.controlKeyword, tags.operatorKeyword, tags.definitionKeyword, tags.modifier],
    color: 'var(--code-keyword)',
  },
  {
    tag: [tags.string, tags.special(tags.string), tags.regexp, tags.inserted, tags.attributeName, tags.attributeValue],
    color: 'var(--code-string)',
  },
  { tag: [tags.number, tags.bool, tags.atom, tags.typeName, tags.link], color: 'var(--code-number)' },
  {
    tag: [tags.function(tags.variableName), tags.function(tags.propertyName), tags.className, tags.name, tags.labelName, tags.definition(tags.variableName)],
    color: 'var(--code-title)',
  },
  {
    tag: [tags.variableName, tags.propertyName, tags.definition(tags.propertyName), tags.standard(tags.variableName), tags.self],
    color: 'var(--code-attr)',
  },
  { tag: tags.deleted, color: 'var(--err)' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strong, fontWeight: '600' },
]);

/** 稳定的 basicSetup 配置：对象引用必须恒定，否则 @uiw/react-codemirror 每次渲染
 *  都会重建整套扩展（折叠状态/选区装饰被无谓重置）。 */
const CM_BASIC_SETUP = {
  lineNumbers: true,
  // fold 图标已合并进行号列（LineGutterMarker，见 FOLD_CLICK / foldedLinesField），不再有独立折叠列。
  foldGutter: false,
  highlightActiveLineGutter: true,
  highlightActiveLine: true,
  highlightSelectionMatches: true,
  autocompletion: true,
  closeBrackets: true,
  bracketMatching: true,
  rectangularSelection: true,
  searchKeymap: true,
  completionKeymap: true,
  foldKeymap: true,
} as const;


/** 行首缩进数（tab 按 1 计）。 */
const countIndent = (s: string): number => {
  const m = /^\s*/.exec(s);
  return m ? m[0].length : 0;
};

/** 预览模式缩进基准线：给 HTML 行段的行首空白注入 guide span。
 *  每 tabSize（2）个空格处插 `<span class="pv-indent-guide">` 包裹该位置的空格，
 *  CSS 给该 span border-left 画竖线。仅操作行首连续空白，不影响 hljs token。
 *  tabSize=2 与编辑模式默认值一致。 */
const PV_TAB = 2;
function injectIndentGuides(html: string, raw: string): string {
  // 计算原始行首空白列数
  let col = 0;
  let i = 0;
  while (i < raw.length && (raw[i] === ' ' || raw[i] === '\t')) {
    col += raw[i] === '\t' ? PV_TAB - (col % PV_TAB) : 1;
    i++;
  }
  if (i === raw.length || col < PV_TAB) return html; // 空行或缩进不足一级
  // 在 HTML 中定位行首空白（跳过 HTML 标签）
  let hi = 0;
  let cc = 0;
  const guides = Math.floor(col / PV_TAB);
  let result = '';
  let guidesDone = 0;
  while (hi < html.length && cc < col) {
    if (html[hi] === '<') {
      // 跳过 HTML 标签
      const end = html.indexOf('>', hi);
      if (end < 0) break;
      result += html.slice(hi, end + 1);
      hi = end + 1;
      continue;
    }
    const ch = html[hi]!;
    const w = ch === '\t' ? PV_TAB - (cc % PV_TAB) : 1;
    // 在每个 tab stop 边界处注入 guide
    if (guidesDone < guides && cc + w > guidesDone * PV_TAB && cc <= guidesDone * PV_TAB) {
      result += '<span class="pv-indent-guide">' + ch + '</span>';
      guidesDone++;
    } else {
      result += ch;
    }
    cc += w;
    hi++;
  }
  return result + html.slice(hi);
}

/** 只读预览的折叠点（1-based {start,end}，end 为隐藏范围的最后一行）：
 *  块起始行（`xxx {` / `(` / `[` / 冒号分块如 Python `def f():`）优先 → 可折叠顶层的
 *  函数、类、if、对象、def 等；无块起始符时退回缩进启发式（与编辑模式 INDENT_FOLD 同口径）。 */
function buildPreviewFoldRanges(lines: string[]): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  const n = lines.length;
  // 隐藏 header 行之后的空白/更缩进行，直到首个缩进 <= header 的非空行。
  const indentEnd = (i: number): number => {
    const indent = countIndent(lines[i]!);
    let e = i;
    for (let r = i + 1; r < n; r++) {
      if (lines[r]!.trim() === '') {
        e = r;
        continue;
      }
      if (countIndent(lines[r]!) > indent) {
        e = r;
        continue;
      }
      break;
    }
    return e;
  };
  for (let i = 0; i < n; i++) {
    const trimmed = lines[i]!.trim();
    if (!trimmed) continue;
    let end = -1;
    if (/[\{([]$/.test(trimmed)) {
      // 花括号/括号块：括号深度归零定位闭合行；不闭合退化用缩进法。
      const close = findClosingBrace(lines, i);
      end = close > i ? close - 1 : indentEnd(i);
    } else if (/:$/.test(trimmed)) {
      // 冒号分块（python/yaml/toml 等）：顶层也能折叠。
      end = indentEnd(i);
    } else if (countIndent(lines[i]!) > 0) {
      end = indentEnd(i);
    }
    if (end > i) ranges.push({ start: i + 1, end: end + 1 });
  }
  return ranges;
}

/** 括号深度归零匹配 line[openIdx] 行尾开出的 `{(` 对应的闭合行；不闭合返回 -1。 */
function findClosingBrace(lines: string[], openIdx: number): number {
  let depth = 1;
  for (let n = openIdx + 1; n < lines.length; n++) {
    for (const ch of lines[n]!) {
      if (ch === '{' || ch === '(' || ch === '[') depth++;
      else if (ch === '}' || ch === ')' || ch === ']') {
        depth--;
        if (depth === 0) return n;
      }
    }
  }
  return -1;
}

/** 把整块 highlight.js 输出切分为「每行一段、标签自平衡」的 HTML 行段：
 *  行末补全所有尚开着的标签、行首重新打开同一组标签，让跨行 token
 *  （多行字符串 / 块注释）的颜色在每一行内都连续、每行 DOM 又独立可折叠。 */
function splitHighlightLines(html: string): string[] {
  const out: string[] = [];
  const stack: Array<{ name: string; raw: string }> = [];
  let cur = '';
  const closeAll = (): string => {
    let s = '';
    for (let k = stack.length - 1; k >= 0; k--) s += `</${stack[k]!.name}>`;
    return s;
  };
  const reopen = (): string => {
    let s = '';
    for (let k = 0; k < stack.length; k++) s += stack[k]!.raw;
    return s;
  };
  // 换行必须作为独立 segment 匹配（\n+）：旧正则 [^\n<]+ 不含换行，
  // 两文本段间的换行落入 exec 间隙被跳过 → 行数被吞、高亮全塌成一行。
  const segRe = /<\/?[^\n<>]+>|\n+|[^\n<]+/g;
  let m: RegExpExecArray | null;
  while ((m = segRe.exec(html)) !== null) {
    const seg = m[0];
    if (seg[0] === '<') {
      if (seg[1] === '/') {
        stack.pop();
        cur += seg;
      } else {
        stack.push({ name: /^<\/?([^\s/>]+)/.exec(seg)?.[1] ?? '', raw: seg });
        cur += seg;
      }
    } else {
      const parts = seg.split('\n');
      cur += parts[0]!;
      for (let k = 1; k < parts.length; k++) {
        out.push(cur + closeAll());
        cur = reopen() + parts[k]!;
      }
    }
  }
  // 无条件 push：文件以 \n 结尾时 cur 为空串，也要保留以与 text.split('\n') 行数对齐。
  out.push(cur + closeAll());
  return out;
}

/** DOM 行数近似：代码区起点到指定位置之间的块级换行计数（选区跨折叠块时兜底）。 */
function probeStartLine(pre: HTMLElement, node: Node, offset: number): number {
  const probe = document.createRange();
  probe.selectNodeContents(pre);
  probe.setEnd(node, offset);
  return Math.max(1, probe.toString().split('\n').length);
}

/** 缩进折叠兜底：语法树无可折叠节点（纯文本 / 未知扩展名 / 语法折叠失效）时，
 *  按「子行缩进更深」折叠，让任意文本文件都有折叠能力。 */
const INDENT_FOLD = foldService.of((state, lineStart) => {
  const line = state.doc.lineAt(lineStart);
  const indent = countIndent(line.text);
  if (indent === 0 || line.length === 0) return null;
  let end = line.to;
  for (let n = line.number + 1; n <= state.doc.lines; n++) {
    const next = state.doc.line(n);
    if (next.length === 0) {
      end = next.to;
      continue;
    }
    if (countIndent(next.text) > indent) {
      end = next.to;
      continue;
    }
    break;
  }
  return end > line.to ? { from: lineStart, to: end } : null;
});

/** fold marker 点击处理：行号 gutter 的 .cm-foldMarker mousedown 时按已折叠/可折叠
 *  判定派 unfoldEffect / foldEffect（自动开关）。用 EditorView.domEventHandlers 拿到
 *  view 引用；通过 gutterElement index 反查 lineNo，避免 marker 自己持 view ref。 */
const FOLD_CLICK = EditorView.domEventHandlers({
  mousedown(e, view) {
    const target = e.target as HTMLElement;
    if (!target.closest('.cm-foldMarker')) return;
    const gutterEl = target.closest('.cm-lineNumbers .cm-gutterElement') as HTMLElement | null;
    if (!gutterEl) return;
    const all = Array.from(view.dom.querySelectorAll('.cm-lineNumbers .cm-gutterElement'));
    const idx = all.indexOf(gutterEl);
    if (idx < 0) return;
    const lineNo = idx + 1;
    if (lineNo > view.state.doc.lines) return;
    const line = view.state.doc.line(lineNo);
    e.preventDefault();
    // foldedRanges 返回所有 fold 的 hidden 段（不含 header），是 DecorationSet。
    // 用 line.to 查 fold：line.to 落在 fold 区间内表示该行后续被隐藏（即已折叠）；
    // 否则未折叠，dispatch foldEffect.of(foldable(...)) 折叠。
    const set = foldedRanges(view.state);
    let cur: { from: number; to: number } | null = null;
    set.between(line.to, line.to, (from, to) => {
      cur = { from, to };
      return false;
    });
    if (cur) view.dispatch({ effects: unfoldEffect.of(cur) });
    else {
      const r = foldable(view.state, line.from, line.to);
      if (r) view.dispatch({ effects: foldEffect.of(r) });
    }
  },
});

/** 选中行高亮：给选区覆盖的每一行加 .cm-selected-line 行级装饰，
 *  背景色由 CM_THEME 的 `.cm-selected-line` 控制，
 *  宽度自然等于 `.cm-line` 内容宽度（替代 CM 默认的字符级矩形层）。 */
const selLineDeco = Decoration.line({ class: 'cm-selected-line' });
const SELECTION_LINE_HIGHLIGHT = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(vu: ViewUpdate) {
      if (vu.selectionSet || vu.docChanged) this.decorations = this.build(vu.view);
    }
    build(view: EditorView): DecorationSet {
      const { state } = view;
      const builder = new RangeSetBuilder<Decoration>();
      const seen = new Set<number>();
      for (const range of state.selection.ranges) {
        if (range.empty) continue; // 光标无选区时不高亮
        const startLine = state.doc.lineAt(range.from).number;
        const endLine = state.doc.lineAt(range.to).number;
        for (let n = startLine; n <= endLine; n++) {
          if (seen.has(n)) continue;
          seen.add(n);
          const line = state.doc.line(n);
          builder.add(line.from, line.from, selLineDeco);
        }
      }
      return builder.finish();
    }
  },
  { decorations: (v) => v.decorations },
);

/** 缩进基准线（VS Code Indentation Guides）：每个缩进层级在行首画 1px 竖线。
 *  扫描可见行首空白，每 tabSize（默认 2）个空格/1 个 tab 生成一个 mark 装饰。
 *  仅在行首空白区域内画线，代码字符区不介入。 */
const INDENT_GUIDES = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = this.build(view);
    }
    update(vu: ViewUpdate) {
      if (vu.docChanged || vu.viewportChanged) this.decorations = this.build(vu.view);
    }
    build(view: EditorView): DecorationSet {
      const builder = new RangeSetBuilder<Decoration>();
      const tabSize = view.state.tabSize;
      for (const { from, to } of view.visibleRanges) {
        let pos = from;
        while (pos <= to) {
          const line = view.state.doc.lineAt(pos);
          const text = line.text;
          // 计算行首空白列数（tab 按 tabSize 展开）
          let col = 0;
          let i = 0;
          while (i < text.length && (text[i] === ' ' || text[i] === '\t')) {
            col += text[i] === '\t' ? tabSize - (col % tabSize) : 1;
            i++;
          }
          // 非空行才画基准线（空行不画，与 VS Code 一致）
          if (i < text.length && col >= tabSize) {
            const guides = Math.floor(col / tabSize);
            // 从行首逐级标记：每个 tab stop 对应一个字符宽 mark
            let ci = 0;
            let cc = 0;
            for (let g = 0; g < guides && ci < i; g++) {
              const guideStart = line.from + ci;
              // 跳到下一个 tab stop
              const target = (g + 1) * tabSize;
              while (ci < i && cc < target) {
                cc += text[ci] === '\t' ? tabSize - (cc % tabSize) : 1;
                ci++;
              }
              // mark 宽 1 字符（只需要 border-left）
              if (guideStart < line.from + ci) {
                builder.add(guideStart, guideStart + 1, Decoration.mark({ class: 'cm-indent-guide' }));
              }
            }
          }
          pos = line.to + 1;
        }
      }
      return builder.finish();
    }
  },
  { decorations: (v) => v.decorations },
);

/** 跟踪当前已折叠的 header 行号集合（1-based）。foldEffect 增、unfoldEffect 删；
 *  docChanged 复位（保守，doc 变化后行号可能错位）。marker build 阶段读这个 field
 *  决定 fold 图标是 chevron-down 还是 chevron-right。 */
const foldedLinesField = StateField.define<ReadonlySet<number>>({
  create: () => new Set<number>(),
  update(value, tr) {
    if (tr.docChanged) return new Set<number>();
    let next: Set<number> | null = null;
    for (const e of tr.effects) {
      if (e.is(foldEffect)) {
        if (!next) next = new Set(value);
        next.add(tr.state.doc.lineAt(e.value.from).number);
      } else if (e.is(unfoldEffect)) {
        if (!next) next = new Set(value);
        next.delete(tr.state.doc.lineAt(e.value.from).number);
      }
    }
    return next ?? value;
  },
});

/** 行号 gutter marker — 每行都注入：渲染「行号 + 14px 图标槽」。
 *  elementClass 返回 diff 色条类（inset box-shadow 画色条不占布局）；
 *  可折叠行在图标槽内放 chevron（folded=null 时槽为空占位，保证行号列宽恒定）。
 *  同一行只能挂一个 gutter marker，所以行号/diff/fold 三态合并到这里。 */
class LineGutterMarker extends GutterMarker {
  constructor(public readonly lineNo: number, public readonly diffClass: string | null, public readonly folded: boolean | null) {
    super();
    this.elementClass = diffClass ?? 'cm-line-gutter-row';
  }
  override toDOM(): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-line-gutter-inner';
    const num = document.createElement('span');
    num.className = 'cm-line-gutter-num';
    num.textContent = String(this.lineNo);
    span.appendChild(num);
    const slot = document.createElement('span');
    slot.className = 'cm-foldSlot';
    if (this.folded !== null) {
      const fold = document.createElement('span');
      fold.className = 'cm-foldMarker' + (this.folded ? ' cm-fold-folded' : '');
      fold.title = this.folded ? 'Unfold line' : 'Fold line';
      const path = this.folded ? 'm9 18 6-6-6-6' : 'm6 9 6 6 6-6';
      fold.innerHTML =
        '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="' +
        path +
        '"/></svg>';
      slot.appendChild(fold);
    }
    span.appendChild(slot);
    return span;
  }
  override eq(other: GutterMarker): boolean {
    return other instanceof LineGutterMarker && other.lineNo === this.lineNo && other.diffClass === this.diffClass && other.folded === this.folded;
  }
}

/** 整段：行号表 → 装饰（背景高亮 add/mod）+ gutter 标记（diff 标识 + fold 图标）。
 *  foldable(state, from, to) 查 foldService（已注册的 INDENT_FOLD）拿 fold 范围；
 *  foldedLinesField 拿当前已折叠的 header 行号集合，二者一起决定 fold marker 状态。 */
function buildLineMarkers(
  state: EditorState,
  d: LineDiff,
): { deco: DecorationSet; markers: RangeSet<GutterMarker> } {
  const decoAdd = Decoration.line({ class: 'cm-diff-line-add' });
  const decoMod = Decoration.line({ class: 'cm-diff-line-mod' });
  const deco = new RangeSetBuilder<Decoration>();
  const markers = new RangeSetBuilder<GutterMarker>();
  const folded = state.field(foldedLinesField);
  for (let ln = 1; ln <= state.doc.lines; ln++) {
    const line = state.doc.line(ln);
    const kind = d.rows.get(ln) ?? (d.dels.has(ln) ? 'del' : null);
    const diffClass =
      kind === 'add' ? 'cm-diff-gutter-add' : kind === 'mod' ? 'cm-diff-gutter-mod' : kind === 'del' ? 'cm-diff-gutter-del' : null;
    if (kind === 'add') deco.add(line.from, line.from, decoAdd);
    else if (kind === 'mod') deco.add(line.from, line.from, decoMod);
    const fold = foldable(state, line.from, line.to);
    const canFold = fold !== null && fold.from === line.from;
    markers.add(line.from, line.from, new LineGutterMarker(ln, diffClass, canFold ? folded.has(ln) : null));
  }
  return { deco: deco.finish(), markers: markers.finish() };
}

export default function FilePreview({ path, root, showRootName, sessionId, reloadKey, initialLine, onClose }: Props): JSX.Element {
  const t = useT();
  const [text, setText] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [truncated, setTruncated] = useState(false);
  const [ext, setExt] = useState('');
  const [mode, setMode] = useState<Mode>('preview');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** 编辑模式语法高亮语言（按文件名异步匹配，未命中则纯文本）。 */
  const [editLang, setEditLang] = useState<LanguageSupport | null>(null);
  /** git 基准（HEAD 内容 + 文件状态）；null = 未拉取/非 git。 */
  const [gitBase, setGitBase] = useState<GitBaseContent | null>(null);
  /** 状态栏：光标行/列 + 选区字符数。 */
  const [stat, setStat] = useState({ line: 1, col: 1, selLen: 0 });
  /** 非 null = 编辑中未保存，但 AI 已改磁盘 — 存磁盘新内容供冲突提示。 */
  const [conflict, setConflict] = useState<string | null>(null);
  /** 未保存确认弹窗：'close' = 关文件 / 'exit' = 退出编辑，null = 不弹。 */
  const [unsavedAsk, setUnsavedAsk] = useState<'close' | 'exit' | null>(null);
  /** 图片文件的 data URL（非 null 即图片预览态）。 */
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  /** 二进制文件标记（含读不出 data URL 的图片）— 只给提示，不预览不编辑。 */
  const [binary, setBinary] = useState(false);
  /** 大文件进入编辑态时读全量中（pencil 按钮转圈）。 */
  const [loadingFull, setLoadingFull] = useState(false);
  /** 已读全量的大文件：reload 同步也要读全量，避免被截断文本顶掉。 */
  const fullLoadedRef = useRef(false);
  /** 非文本文件（图片/二进制）：reload 同步跳过（不能当文本读盘）。 */
  const nonTextRef = useRef(false);

  const isMd = ext === 'md' || ext === 'markdown';
  const fileName = useMemo(() => path.split(/[\\/]/).pop() ?? path, [path]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  // 始终持有最新标记表：CodeMirror StateField 的 create/update 从 ref 读取，
  // 避免扩展重建与 React 渲染的时序竞态。
  // 行级变更标记：随 git 基准 / 草稿实时重算（未保存编辑也参与，效果同 VS Code）。
  // 非 git、无变更（status 空）或二进制（base null 且非新增）→ 无标记。
  const lineDiff = useMemo(() => {
    if (!gitBase || !gitBase.status) return EMPTY_LINE_DIFF;
    if (gitBase.base == null && gitBase.status !== 'U' && gitBase.status !== 'A') return EMPTY_LINE_DIFF;
    return computeLineDiff(gitBase.base, draft);
  }, [gitBase, draft]);
  const lineDiffRef = useRef(lineDiff);
  lineDiffRef.current = lineDiff;

  // 拉取 git 基准：切文件时清零旧标记，到达后按当前草稿重算。
  useEffect(() => {
    let alive = true;
    setGitBase(null);
    lineDiffRef.current = EMPTY_LINE_DIFF;
    void window.cyberslots.gitBaseContent(root, path).then((g) => {
      if (!alive) return;
      setGitBase(g);
      // 标记表由 useMemo 随 gitBase 重算；这里只需刷新 ref 供编辑器 reconfig。
      lineDiffRef.current = computeLineDiff(g.base, draftRef.current);
    });
    return () => {
      alive = false;
    };
  }, [root, path]);

  // 编辑语言按扩展名匹配（language-data 内含 js/ts/py/rs/yaml/html/md 等），
  // 首次进入编辑时短暂异步加载，之后复用。
  useEffect(() => {
    let alive = true;
    setEditLang(null);
    const desc = LanguageDescription.matchFilename(languages, fileName);
    if (!desc) return () => { alive = false; };
    void desc.load().then((ls) => {
      if (alive) setEditLang(ls);
    });
    return () => { alive = false; };
  }, [fileName]);

  useEffect(() => {
    setText(null);
    setError(null);
    setConflict(null);
    setImageUrl(null);
    setBinary(false);
    setLoadingFull(false);
    fullLoadedRef.current = false;
    nonTextRef.current = false;
    const e = path.split(/[.]/).pop()?.toLowerCase() ?? '';
    // 图片：走 data URL 直接渲染；读不出来（非真图片/损坏）落回二进制提示。
    if (IMG_EXTS.has(e)) {
      nonTextRef.current = true;
      setExt(e);
      setMode('preview');
      window.cyberslots
        .attachmentDataUrl(path)
        .then((url) => (url ? setImageUrl(url) : setBinary(true)))
        .catch(() => setBinary(true));
      return;
    }
    window.cyberslots
      .fsRead(path)
      .then((f) => {
        // 二进制探测：首 8KB 含 NUL 即判二进制（UTF-16 文本也会命中——
        // 本就按 UTF-8 读，与其乱码不如明示不可编辑）。
        if (f.text.slice(0, 8192).includes('\0')) {
          nonTextRef.current = true;
          setBinary(true);
          setTruncated(f.truncated);
          setExt(f.ext);
          setMode('source');
          return;
        }
        setText(f.text);
        setDraft(f.text);
        setTruncated(f.truncated);
        setExt(f.ext);
        setMode(f.ext === 'md' || f.ext === 'markdown' ? 'preview' : 'source');
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }, [path]);

  // AI 改动/回退后重新读盘 — 实时同步预览。编辑模式不覆盖未保存草稿；
  // 首渲染跳过（交由上面的 [path] 效果加载）。
  const firstRef = useRef(true);
  useEffect(() => {
    if (reloadKey === undefined) return;
    if (firstRef.current) {
      firstRef.current = false;
      return;
    }
    if (nonTextRef.current) return; // 图片/二进制不当文本重读
    window.cyberslots
      .fsRead(path, fullLoadedRef.current)
      .then((f) => {
        // 编辑模式且有未保存改动：磁盘也变了 → 冲突，不覆盖草稿，弹提示条。
        if (mode === 'edit' && draft !== text) {
          if (f.text !== text) setConflict(f.text);
          return;
        }
        setText(f.text);
        setDraft(f.text);
        setTruncated(f.truncated);
        setExt(f.ext);
      })
      .catch(() => undefined); // 文件可能被回退删除：保留现有内容
  }, [reloadKey]);

  /** 有未保存改动（草稿 ≠ 最近一次读盘/保存的内容）。字符串比较先比长度，开销可忽略。 */
  const dirty = text !== null && draft !== text;

  /** 保存；无改动时短路不写盘。返回是否成功（供「保存并关闭」决定是否真的关）。 */
  const save = useCallback(async (): Promise<boolean> => {
    if (draft === text) return true;
    setSaving(true);
    setError(null);
    try {
      await window.cyberslots.fsWrite(path, draft, root);
      setText(draft);
      setConflict(null);
      setMode(isMd ? 'preview' : 'source');
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setSaving(false);
    }
  }, [draft, isMd, path, root, text]);

  // keymap 引用最新 save，但不随每次输入重建扩展（避免编辑器频繁重配置）。
  const saveRef = useRef(save);
  useEffect(() => { saveRef.current = save; }, [save]);

  /** 进入编辑：截断预览的大文件先读全量——截断草稿一旦保存会半个文件覆盖整个文件。 */
  const enterEdit = useCallback(async (): Promise<void> => {
    if (!truncated || fullLoadedRef.current) {
      setMode('edit');
      return;
    }
    setLoadingFull(true);
    try {
      const f = await window.cyberslots.fsRead(path, true);
      fullLoadedRef.current = true;
      setText(f.text);
      setDraft(f.text);
      setTruncated(false);
      setMode('edit');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingFull(false);
    }
  }, [truncated, path]);

  /** 退出编辑回查看态；有未保存改动先弹确认（保存并退出 / 放弃修改 / 取消）。 */
  const exitEdit = useCallback((): void => {
    if (!dirty) {
      setMode(isMd ? 'preview' : 'source');
      return;
    }
    setUnsavedAsk('exit');
  }, [dirty, isMd]);

  /** 自动换行（Alt+Z）：走 Compartment 显式 reconfig，不进 editExtensions
   *  依赖——整套扩展重建会抖掉折叠状态。 */
  const [wrap, setWrap] = useState(false);
  const wrapCompartment = useMemo(() => new Compartment(), []);
  const toggleWrap = useCallback((): void => setWrap((w) => !w), []);
  useEffect(() => {
    editorViewRef.current?.dispatch({ effects: wrapCompartment.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [wrap, wrapCompartment]);

  /** Sticky scroll 吸附行（缩进父链，最多 3 行）+ 横向滚动同步 + gutter 宽度对齐。 */
  const [sticky, setSticky] = useState<Array<{ ln: number; text: string }>>(EMPTY_STICKY);
  const [stickyX, setStickyX] = useState(0);
  const [stickyPad, setStickyPad] = useState(12);
  const stickyKeyRef = useRef('');
  const updateSticky = useCallback((view: EditorView): void => {
    const firstLn = view.state.doc.lineAt(view.lineBlockAtHeight(view.scrollDOM.scrollTop + 1).from).number;
    const chain = computeStickyChain(view.state.doc, firstLn);
    const key = chain.length === 0 ? '' : chain.map((c) => c.ln).join(',');
    if (key !== stickyKeyRef.current) {
      stickyKeyRef.current = key;
      setSticky(chain);
    }
    const x = Math.round(view.scrollDOM.scrollLeft);
    setStickyX((prev) => (prev === x ? prev : x));
    // 对齐代码区左缘 = gutter 宽 + cm-line 水平 padding（12px），与编辑器主题同步。
    const pad = Math.round(view.scrollDOM.querySelector('.cm-gutters')?.getBoundingClientRect().width ?? 0) + 12;
    setStickyPad((prev) => (prev === pad ? prev : pad));
  }, []);

  // git 行级标记：StateField 固定配置 + 显式 StateEffect 重建。
  // 关键：不能只靠 docChanged 时才更新 —— git 基准到达 / 切文件时文档没变，
  // 旧装饰（空或上一个文件的）会一直挂着，表现为「要真的改一次才出标记」。
  // 这里由下面的 effect 派发 diffRebuild，让字段用最新行号表整体重建。
  const diffRebuild = useMemo(() => StateEffect.define<LineDiff>(), []);
  const diffField = useMemo(
    () =>
      StateField.define<{ deco: DecorationSet; markers: RangeSet<GutterMarker> }>({
        create: (state) => buildLineMarkers(state, lineDiffRef.current),
        // 重建触发条件：diffRebuild（新行号表） / docChanged（foldable/folded 重算） /
        // foldEffect|unfoldEffect（chevron down/right 翻转）。RangeSet 本身不响应 fold 状态变化，
        // 必须显式 rebuild，否则用户折/展后图标不会更新。
        update: (v, tr) => {
          for (const e of tr.effects) {
            if (e.is(diffRebuild)) return buildLineMarkers(tr.state, e.value);
          }
          if (tr.docChanged) return buildLineMarkers(tr.state, lineDiffRef.current);
          if (tr.effects.some((e) => e.is(foldEffect) || e.is(unfoldEffect))) {
            return buildLineMarkers(tr.state, lineDiffRef.current);
          }
          return v;
        },
        provide: (f) => [
          EditorView.decorations.from(f, (v) => v.deco),
          lineNumberMarkers.from(f, (v) => v.markers),
        ],
      }),
    [diffRebuild],
  );
  const diffCompartment = useMemo(() => new Compartment(), []);
  const editorViewRef = useRef<EditorView | null>(null);
  const updateStat = useCallback((view: EditorView): void => {
    const sel = view.state.selection.main;
    const line = view.state.doc.lineAt(sel.head);
    setStat({ line: line.number, col: sel.head - line.from + 1, selLen: Math.abs(sel.to - sel.from) });
  }, []);
  useEffect(
    () => () => {
      editorViewRef.current = null;
    },
    [],
  );

  /** 源码/预览态的滚动容器（编辑态由 CodeMirror 内部自滚动）。 */
  const contentScrollRef = useRef<HTMLDivElement | null>(null);
  /** 当前文档行数（编辑中随草稿实时变），供 DiffOverview 比例映射。 */
  const totalLines = useMemo(() => Math.max(1, draft.split('\n').length), [draft]);
  const showDiffOverview =
    text !== null && (lineDiff.rows.size > 0 || lineDiff.dels.size > 0) && !(isMd && mode === 'preview');
  /** 点击概览条竖条跳转：编辑态走 CodeMirror scrollIntoView；源码态按行高比例滚。 */
  const jumpToLine = useCallback(
    (line: number): void => {
      if (mode === 'edit') {
        const view = editorViewRef.current;
        if (!view) return;
        const ln = Math.max(1, Math.min(view.state.doc.lines, Math.round(line)));
        view.dispatch({ effects: EditorView.scrollIntoView(view.state.doc.line(ln).from, { y: 'center' }) });
        return;
      }
      const el = contentScrollRef.current;
      if (!el) return;
      // 源码视图行高恒 20px（leading-5）+ 上 padding 8px；折叠会引入少量偏差，可接受。
      el.scrollTo({ top: Math.max(0, (line - 1) * 20 + 8 - el.clientHeight / 2), behavior: 'smooth' });
    },
    [mode],
  );

  /** initialLine 只消费一次：reload 同步不应再次把用户拉回旧行。 */
  const initialLineHandledRef = useRef(false);
  useEffect(() => {
    if (!initialLine || text === null || initialLineHandledRef.current) return;
    initialLineHandledRef.current = true;
    const timer = setTimeout(() => jumpToLine(initialLine), 80);
    return () => clearTimeout(timer);
  }, [initialLine, text, jumpToLine]);

  const editExtensions = useMemo(
    () => [
      CM_THEME,
      INDENT_FOLD,
      FOLD_CLICK,
      vsFindSearch(),
      SELECTION_LINE_HIGHLIGHT,
      INDENT_GUIDES,
      syntaxHighlighting(CM_HIGHLIGHT),
      highlightTrailingWhitespace(),
      keymap.of([
        { key: 'Mod-s', run: () => { void saveRef.current(); return true; } },
        { key: 'Alt-z', run: () => { toggleWrap(); return true; } },
      ]),
      wrapCompartment.of([]),
      foldedLinesField,
      diffCompartment.of(diffField),
      ...(editLang ? [editLang] : []),
    ],
    [editLang, diffCompartment, diffField, wrapCompartment, toggleWrap],
  );

  // 标记表变化（git 基准到达 / 每次编辑）→ 派发重建 effect，让新行号表生效。
  useEffect(() => {
    const view = editorViewRef.current;
    if (!view || !gitBase?.status) return;
    view.dispatch({ effects: diffRebuild.of(lineDiff) });
  }, [diffRebuild, gitBase, lineDiff]);

  // 稳定回调：@uiw/react-codemirror 的 reconfigure 依赖这些 prop 的引用，
  // 每次渲染传新函数会触发整套扩展重建（折叠状态被抖掉）。
  const handleChange = useCallback((v: string) => setDraft(v), []);
  const handleUpdate = useCallback(
    (vu: ViewUpdate) => {
      if (vu.selectionSet || vu.docChanged) updateStat(vu.view);
      // sticky scroll：滚动（视口变化）/ 几何变化 / 编辑后重算父链。
      if (vu.viewportChanged || vu.docChanged || vu.geometryChanged) updateSticky(vu.view);
    },
    [updateStat, updateSticky],
  );
  const handleCreate = useCallback(
    (view: EditorView) => {
      editorViewRef.current = view;
      updateStat(view);
      updateSticky(view);
      // 进入编辑态时往往 gitBase 还没到达（异步），上面 [gitBase, lineDiff] 那个 effect
      // 当时 editorView 还是 null 早 return 了；这里 editorView 已 ready，
      // 一旦 gitBase 就绪就立刻派一次 diffRebuild，避免「git 标识必须改一行才出来」。
      const g = lineDiffRef.current.rows.size > 0 || lineDiffRef.current.dels.size > 0;
      if (g) view.dispatch({ effects: diffRebuild.of(lineDiffRef.current) });
    },
    [updateStat, updateSticky, diffRebuild],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-1 px-3 pb-1 pt-2">
        {/* 文件名恒完整从左起：截断只发生在弱化目录前缀（与 ChangesList 同组件同口径） */}
        <span className="min-w-0 flex-1 font-mono text-[11.5px] text-ink-soft">
          <FileLabel path={path} name={fileName} root={root} showRootName={showRootName} />
        </span>
        {gitBase?.status && (
          <span className={`shrink-0 rounded px-1.5 py-[1px] font-mono text-[10px] font-bold ${GIT_BADGE_CLS[gitBase.status] ?? 'text-ink-faint'}`}>
            {gitBase.status}
          </span>
        )}
        {isMd && mode !== 'edit' && !imageUrl && !binary && (
          <IconBtn title={mode === 'preview' ? t('fpViewSource') : t('fpPreview')} onClick={() => setMode(mode === 'preview' ? 'source' : 'preview')}>
            {mode === 'preview' ? <Code2 size={13} /> : <Eye size={13} />}
          </IconBtn>
        )}
        {!imageUrl && !binary &&
          (mode !== 'edit' ? (
            <IconBtn title={t('fpEdit')} onClick={() => void enterEdit()}>
              {loadingFull ? <BrandSpinner size={13} /> : <Pencil size={13} />}
            </IconBtn>
          ) : (
            <>
              <IconBtn title={t('fpWordWrap')} onClick={toggleWrap} accent={wrap}>
                <WrapText size={13} />
              </IconBtn>
              <IconBtn
                title={saving ? t('fpSaving') : dirty ? t('fpSave') : t('fpNoChanges')}
                onClick={() => void save()}
                disabled={saving || !dirty}
                accent={dirty && !saving}
              >
                {saving ? <BrandSpinner size={13} /> : <Save size={13} />}
              </IconBtn>
              <IconBtn title={t('fpExitEdit')} onClick={exitEdit}>
                <Eye size={13} />
              </IconBtn>
            </>
          ))}
        <OpenInMenu path={path} />
        <IconBtn title={t('close')} onClick={() => (dirty ? setUnsavedAsk('close') : onClose())}>
          <X size={13} />
        </IconBtn>
      </div>

      {truncated && <div className="bg-warn/10 px-2 py-1 text-[11px] text-warn">{t('fpTooLarge')}</div>}
      {error && <div className="bg-err/10 px-2 py-1 text-[11px] text-err">{error}</div>}
      {conflict !== null && (
        <div className="flex items-center gap-2 bg-warn/10 px-2 py-1.5 text-[11px] text-warn">
          <span className="min-w-0 flex-1">{t('fpConflict')}</span>
          <button
            onClick={() => {
              setText(conflict);
              setDraft(conflict);
              setConflict(null);
            }}
            className="shrink-0 rounded-md bg-warn/20 px-2 py-0.5 font-medium hover:bg-warn/30"
          >
            {t('fpLoadAiVersion')}
          </button>
          <button onClick={() => setConflict(null)} className="shrink-0 rounded-md px-2 py-0.5 hover:bg-bg-hover">
            {t('fpKeepMine')}
          </button>
        </div>
      )}

      {/* 外层不滚动：给 DiffOverview 一个「视口等高」的定位锚（VS Code overview ruler
          语义——整文档按行号比例映射到可见高度）；内层才是唯一滚动容器。 */}
      <div className="relative min-h-0 flex-1">
        <div ref={contentScrollRef} className="h-full overflow-auto">
          {imageUrl ? (
            <div className="flex h-full items-center justify-center p-4">
              <img src={imageUrl} alt={fileName} className="max-h-full max-w-full object-contain" />
            </div>
          ) : binary ? (
            <div className="p-4 text-ui text-ink-faint">{t('fpBinary')}</div>
          ) : text === null && !error ? (
            <div className="flex items-center gap-2 p-4 text-ui text-ink-faint">
              <BrandSpinner size={12} /> {t('loading')}
            </div>
          ) : mode === 'edit' ? (
            <div className="flex h-full min-h-0 flex-col">
              <div className="relative min-h-0 flex-1">
                <CodeMirror
                  value={draft}
                  onChange={handleChange}
                  extensions={editExtensions}
                  height="100%"
                  theme="none"
                  className="h-full bg-bg-input"
                  onCreateEditor={handleCreate}
                  onUpdate={handleUpdate}
                  basicSetup={CM_BASIC_SETUP}
                />
                {/* Sticky scroll：缩进父链吸附在顶部（VS Code 同款语义），点击行跳转；
                    横向 transform 与编辑器 scrollLeft 同步，paddingLeft 对齐代码区左缘。 */}
                {sticky.length > 0 && (
                  <div className="absolute left-0 right-0 top-0 z-10 overflow-hidden border-b border-line/70 bg-bg-input/95 backdrop-blur-sm">
                    {sticky.map((s) => (
                      <button
                        key={s.ln}
                        title={`L${s.ln}`}
                        onClick={() => jumpToLine(s.ln)}
                        className="block h-5 w-full overflow-hidden text-left font-mono text-[12px] leading-5 text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
                      >
                        <span className="inline-block whitespace-pre" style={{ paddingLeft: stickyPad, transform: `translateX(${-stickyX}px)` }}>
                          {s.text}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
                {/* 状态栏浮在内容底部（不占 flex 高度），与预览态内容区上下沿对齐，
                    避免切换 mode 后内容相对位置跳动。 */}
                <EditorStatusBar className="absolute bottom-0 left-0 right-0 z-10 border-t border-line/70 bg-bg-panel/85 backdrop-blur-sm" stat={stat} ext={ext} gitBase={gitBase} />
              </div>
            </div>
          ) : isMd && mode === 'preview' ? (
            <div className="md-body px-4 py-3">
              <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[rehypeCodeContext]} components={{ a: MdLink }}>{text ?? ''}</ReactMarkdown>
            </div>
          ) : (
            <NumberedSource text={text ?? ''} ext={ext} path={path} fileName={fileName} sessionId={sessionId} lineDiff={lineDiff} />
          )}
        </div>
        {showDiffOverview && <DiffOverview lineDiff={lineDiff} total={totalLines} onJump={jumpToLine} />}
      </div>

      <UnsavedChangesDialog
        variant={unsavedAsk ?? 'close'}
        open={unsavedAsk !== null}
        fileName={fileName}
        saving={saving}
        onCancel={() => setUnsavedAsk(null)}
        onDiscard={() => {
          const v = unsavedAsk;
          setUnsavedAsk(null);
          if (v === 'close') {
            onClose();
          } else {
            setDraft(text ?? ''); // 放弃修改：草稿回滚到已存内容
            setMode(isMd ? 'preview' : 'source');
          }
        }}
        onSaveConfirm={() => {
          const v = unsavedAsk;
          void save().then((ok) => {
            if (!ok) {
              setUnsavedAsk(null); // 保存失败：关弹窗露出编辑器顶部的错误条，草稿保留
              return;
            }
            if (v === 'close') onClose();
            else setUnsavedAsk(null); // exit：save 成功已自行切回查看态
          });
        }}
      />
    </div>
  );
}

/** 带行号的代码视图 — highlight.js 整块着色后按行切分（跨行 token 颜色连续），
 *  gutter 悬停出折叠箭头（花括号/缩进块），行号列与代码共享行高，滚动同步。 */
function NumberedSource({
  text,
  ext,
  path,
  fileName,
  sessionId,
  lineDiff,
}: {
  text: string;
  ext: string;
  path: string;
  fileName: string;
  sessionId: string;
  lineDiff: LineDiff;
}): JSX.Element {
  const t = useT();
  const addSelection = useChatStore((s) => s.addSelection);
  const lines = useMemo(() => text.split('\n'), [text]);
  const rootRef = useRef<HTMLDivElement>(null);
  const preRef = useRef<HTMLDivElement>(null);
  /** 非 null = 选区浮动按钮（位置 + 已解析的行号/文本快照）。 */
  const [selBtn, setSelBtn] = useState<{ top: number; left: number; startLine: number; endLine: number; text: string } | null>(null);
  /** 已折叠的块头行号集合（1-based）。 */
  const [folds, setFolds] = useState<ReadonlySet<number>>(new Set());
  const toggleFold = (ln: number): void =>
    setFolds((prev) => {
      const next = new Set(prev);
      if (next.has(ln)) next.delete(ln);
      else next.add(ln);
      return next;
    });

  // 折叠点 + 行段渲染源：整块高亮后按行切分（跨行 token 颜色连续），
  // 切分结果与源行数不一致时退回纯文本（保证行号/行段一一对应不错位）。
  const highlighted = useMemo<{ rows: string[]; ok: boolean }>(() => {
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

  // 文件内容刷新（AI 改动/切文件）后旧选区快照与折叠态作废 → 复位。
  useEffect(() => {
    setSelBtn(null);
    setFolds(new Set());
  }, [text]);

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
    // 起始行号：优先按快照在原文中的位置反推（折叠后 DOM 行数会漂移），
    // 快照必为原文连续子串；跨折叠区块等极端情况退回 DOM 行数（近似）。
    const srcIdx = text.indexOf(snapshot);
    const startLine = srcIdx >= 0 ? text.slice(0, srcIdx).split('\n').length : probeStartLine(pre, r.startContainer, r.startOffset);
    const endLine = startLine + snapshot.split('\n').length - 1;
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
      text: snapshot,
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

  return (
    <div
      ref={rootRef}
      className="relative flex font-mono text-[12px] leading-5"
      onMouseUp={evalSelection}
      onKeyUp={(e) => {
        // 键盘 Shift+方向键选择也能触发。
        if (e.shiftKey) evalSelection();
      }}
    >
      <div className="select-none py-2 text-right text-ink-faint/70">
        {rows.map((r) => {
          if (r.kind === 'fold') {
            return (
              <div key={`f${r.n}`} className="group relative px-2">
                <button
                  title={t('fpExpandRegion')}
                  onClick={() => toggleFold(r.n)}
                  className="flex w-full items-center justify-end leading-5 text-ink-faint transition hover:text-ink"
                >
                  <span className="text-ink-faint/70 tabular-nums">{r.n}</span>
                  <span className="flex w-3.5 shrink-0 items-center justify-center">
                    <ChevronRight size={11} />
                  </span>
                </button>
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
                    <button
                      title={t('fpFoldRegion')}
                      onClick={() => toggleFold(r.n)}
                      className="pv-fold-btn flex h-5 w-3.5 items-center justify-center rounded text-ink-faint/70 transition hover:bg-bg-hover hover:text-ink"
                    >
                      <ChevronDown size={11} />
                    </button>
                  )}
                </span>
              </span>
            </div>
          );
        })}
      </div>
      <div ref={preRef} className="hljs min-w-0 flex-1 overflow-x-auto bg-transparent px-3 py-2">
        {rows.map((r) => {
          if (r.kind === 'fold') {
            return (
              <button
                key={`fc${r.n}`}
                title={t('fpExpandRegion')}
                onClick={() => toggleFold(r.n)}
                className="flex h-5 items-center gap-1 pr-2 font-mono text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <ChevronRight size={10} className="shrink-0" />
                <span>⋯ {r.hidden}</span>
              </button>
            );
          }
          const kind = lineDiff.rows.get(r.n) ?? (lineDiff.dels.has(r.n) ? 'del' : null);
          const bgCls = kind === 'add' ? 'pv-diff-line-add' : kind === 'mod' ? 'pv-diff-line-mod' : '';
          const raw = lines[r.n - 1]!;
          return highlighted.ok ? (
            <div key={r.n} className={`min-h-5 whitespace-pre ${bgCls}`} dangerouslySetInnerHTML={{ __html: injectIndentGuides(highlighted.rows[r.n - 1]!, raw) }} />
          ) : (
            <div key={r.n} className={`min-h-5 whitespace-pre ${bgCls}`} dangerouslySetInnerHTML={{ __html: injectIndentGuides(raw, raw) }} />
          );
        })}
      </div>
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

const OPEN_TARGETS = [
  { id: 'vscode' as const, labelKey: null, label: 'VS Code', icon: Code2 },
  { id: 'explorer' as const, labelKey: 'fileManager' as const, label: '', icon: FolderOpen },
  { id: 'gitbash' as const, labelKey: null, label: 'Git Bash', icon: FolderGit2 },
  { id: 'wt' as const, labelKey: null, label: 'Terminal', icon: Monitor },
] satisfies Array<{ id: OpenTarget; labelKey: 'fileManager' | null; label: string; icon: typeof Code2 }>;

function OpenInMenu({ path }: { path: string }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  return (
    <div className="relative">
      <IconBtn title={t('railOpenIn')} onClick={() => setOpen(!open)}>
        <ExternalLink size={13} />
      </IconBtn>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-7 z-20 min-w-36 rounded-lg border border-line bg-bg-input py-1 shadow-lg">
            {OPEN_TARGETS.map((tg) => (
              <button
                key={tg.id}
                onClick={() => {
                  setOpen(false);
                  void window.cyberslots.openIn(tg.id, path);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <tg.icon size={16} className="text-ink-softer" />
                {tg.labelKey ? t(tg.labelKey) : tg.label}
              </button>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** 右侧变更概览条（VS Code overview ruler 语义，按三面同源设计）：
 *  整文档按行号比例映射到可见高度；相邻同类变更行合并成连续竖条——
 *  新增绿 / 修改琥珀 / 删除红短杠（对应 VS Code 的 Added/Changed/Removed lines）。
 *  竖条可点击跳转到对应行；容器 pointer-events-none，不挡底层滚动条。 */
function DiffOverview({ lineDiff, total, onJump }: { lineDiff: LineDiff; total: number; onJump: (line: number) => void }): JSX.Element {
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

  const step = height > 0 && total > 0 ? height / total : 0;
  const KIND_LABEL = { add: t('fpDiffAdd'), mod: t('fpDiffMod'), del: t('fpDiffDel') } as const;

  return (
    <div ref={ref} className="pointer-events-none absolute bottom-2 right-2 top-2 z-10 w-[3px]">
      {step > 0 &&
        marks.map((m, i) => {
          const h = Math.max(m.kind === 'del' ? 2 : 3, (m.to - m.from + 1) * step);
          const top = Math.min((m.from - 1) * step, Math.max(0, height - h));
          return (
            <button
              key={i}
              title={`${KIND_LABEL[m.kind]} · L${m.from}${m.to > m.from ? `-${m.to}` : ''}`}
              onClick={() => onJump(m.from)}
              className={`pointer-events-auto absolute right-0 w-full cursor-pointer rounded-sm opacity-60 transition-opacity hover:opacity-100 ${
                m.kind === 'add' ? 'bg-ok' : m.kind === 'mod' ? 'bg-warn' : 'bg-err'
              }`}
              style={{ top, height: h }}
            />
          );
        })}
    </div>
  );
}

/** 编辑状态栏：光标行/列、选区字符数、语言、git 状态、编码（VS Code 底栏风格）。 */
function EditorStatusBar({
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
    <div className={`flex items-center gap-3 border-t border-line bg-bg-panel/40 px-3 py-[3px] font-mono text-[10.5px] text-ink-faint ${className ?? ''}`}>
      <span className="tabular-nums">{t('fpLnCol', { ln: stat.line, col: stat.col })}</span>
      {stat.selLen > 0 && <span className="tabular-nums">{t('fpSelected', { n: stat.selLen })}</span>}
      <span className="ml-auto">{ext ? ext.toUpperCase() : t('fpPlainText')}</span>
      {gitBase?.status && <span className={`font-bold ${gitCls}`}>{gitBase.status}</span>}
      <span>UTF-8</span>
    </div>
  );
}

/** 未保存确认弹窗：保存并{关闭|退出编辑} / {直接关闭|放弃修改} / 取消。
 *  variant 区分「关文件」与「退出编辑」两个场景，仅文案与确认后的动作不同。
 *  保存中禁用所有按钮，防重复点击；保存失败不关文件（错误条已在编辑器顶部展示）。 */
function UnsavedChangesDialog({
  variant,
  open,
  fileName,
  saving,
  onCancel,
  onDiscard,
  onSaveConfirm,
}: {
  variant: 'close' | 'exit';
  open: boolean;
  fileName: string;
  saving: boolean;
  onCancel: () => void;
  onDiscard: () => void;
  onSaveConfirm: () => void;
}): JSX.Element | null {
  const t = useT();
  useEscClose(open, onCancel);
  const { mounted, stage } = useOverlayTransition(open, MODAL_DURATION);
  if (!mounted) return null;

  return createPortal(
    <div
      className={`fixed inset-0 z-40 flex items-center justify-center bg-black/30 ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}
      onClick={onCancel}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-[320px] rounded-2xl border border-line bg-bg px-5 pb-4 pt-4 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="text-sm font-semibold">{t('fpUnsavedTitle')}</div>
        <div className="mt-2 text-[12px] leading-5 text-ink-soft">
          {t(variant === 'close' ? 'fpUnsavedHint' : 'fpUnsavedExitHint', { name: fileName })}
        </div>
        <div className="mt-4 flex items-center justify-end gap-2">
          <button onClick={onCancel} disabled={saving} className="rounded-lg px-3 py-1.5 text-ui text-ink-soft hover:bg-bg-hover disabled:opacity-40">
            {t('cancel')}
          </button>
          <button onClick={onDiscard} disabled={saving} className="rounded-lg px-3 py-1.5 text-ui text-err hover:bg-err/10 disabled:opacity-40">
            {t(variant === 'close' ? 'fpDiscardClose' : 'fpDiscardExit')}
          </button>
          <button
            onClick={onSaveConfirm}
            disabled={saving}
            className="flex items-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
          >
            {saving && <BrandSpinner size={12} />}
            {saving ? t('fpSaving') : t(variant === 'close' ? 'fpSaveClose' : 'fpSaveExit')}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

function IconBtn({
  title,
  onClick,
  disabled,
  accent,
  children,
}: {
  title: string;
  onClick: () => void;
  /** 禁用态：灰化 + 不响应（用于「无改动时保存按钮置灰」）。 */
  disabled?: boolean;
  /** 高亮态：accent 色（用于「有未保存改动」的保存按钮）。 */
  accent?: boolean;
  children: React.ReactNode;
}): JSX.Element {
  return (
    <button
      title={title}
      onClick={onClick}
      disabled={disabled}
      className={`rounded-md p-1 ${
        disabled
          ? 'cursor-default text-ink-faint/40'
          : accent
            ? 'text-accent hover:bg-bg-hover'
            : 'text-ink-faint hover:bg-bg-hover hover:text-ink'
      }`}
    >
      {children}
    </button>
  );
}
