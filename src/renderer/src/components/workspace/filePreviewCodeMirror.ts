import { foldable, foldEffect, foldService, foldedRanges, HighlightStyle, unfoldEffect } from '@codemirror/language';
import { RangeSet, RangeSetBuilder, StateField, type EditorState, type Text as CmText } from '@codemirror/state';
import { Decoration, EditorView, GutterMarker, lineNumbers, ViewPlugin, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { DIFF_MAX_LINES, type LineDiff } from '@shared/diffRows';
import { escapeHtml } from '@shared/text';
import { translate } from '../../i18n';

/** 大文件预览 highlight.js 全量高亮的上限。视口虚拟化已解决 DOM 渲染开销，
 *  唯一成本是 hljs 的一次性解析——512KB JSON 约 2-3s，可接受（useMemo）。
 *  这是纯性能闸门（与后端预览读上限无关）：超过该规模的文件仍整篇可读、可虚拟滚动，
 *  只是不做整篇高亮，逐行走纯文本行渲染。 */
export const HLJS_PREVIEW_MAX_CHARS = 600_000;
export const HLJS_PREVIEW_MAX_LINES = 20_000;
export const PREVIEW_FOLD_MAX_LINES = 6000;
/** NumberedSource 固定行高（leading-5）与上下 padding（py-2）。 */
export const PV_ROW_H = 20;
export const PV_TOP_PAD = 8;
export const PV_OVERSCAN = 40;
/** 行数超过该阈值才启用视口窗口化；小文件保持全量渲染，不扰动既有
 *  划选投递/折叠交互（只对大文件走 VS Code 式虚拟滚动）。 */
export const PV_VIRTUAL_MIN_ROWS = 400;
/** 预览搜索匹配上限：够导航用即可，避免 query 很短时把 50 万字符文件
 *  的所有命中都物化成对象拖垮渲染。 */
export const PREVIEW_FIND_MAX = 5000;

export type PreviewFindMatch = { line: number; start: number; end: number; index: number };

export interface PreviewFindData {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
  valid: boolean;
  matches: PreviewFindMatch[];
  capped: boolean;
}

export const EMPTY_PREVIEW_FIND: PreviewFindData = {
  query: '',
  caseSensitive: false,
  wholeWord: false,
  regexp: false,
  valid: true,
  matches: [],
  capped: false,
};

/** 编辑模式 CodeMirror 主题：底色交给容器，行号/光标/选区跟随主题变量，
 *  token 色取 --code-*（与预览模式 .hljs 同一色板）。 */
export const CM_THEME = EditorView.theme({
  '&': { height: '100%', fontSize: '13px', backgroundColor: 'transparent', color: 'var(--ink)' },
  '.cm-scroller': { fontFamily: 'Iosevka, "Cascadia Code", Consolas, monospace', lineHeight: '20px' },
  // 上下 padding 与预览态 <pre class="py-2"> (8px) 对齐，水平 padding 与预览态 <div class="px-3"> (12px) 对齐。
  // 编辑态若 padding 大于预览态，切到编辑模式后内容会向右下「挪」一点，跟预览态对不齐。
  '.cm-content': { padding: '8px 0', caretColor: 'var(--ink)' },
  '.cm-line': { padding: '0 12px' },
  // gutter 底色必须不透明：横向滚动时 .cm-gutters 是 sticky 钉在左侧（zIndex 200），
  // 透明背景会让代码内容滑到行号列底下透出来（行号与代码重叠）。用 bg-input 与容器同色。
  '.cm-gutters': { backgroundColor: 'var(--bg-input)', borderRight: 'none', color: 'var(--ink-faint)' },
  // 行号列：每行由 LineGutterMarker 渲染「行号 + 14px 图标槽」，flex 居右，
  // padding/gap 与预览态 NumberedSource 的 px-2（左右 8px）+ w-3.5 图标槽完全一致，
  // 切换编辑/预览模式行号列宽度恒定不跳动。minWidth 兜底 1-2 位数。
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '30px', padding: '0 8px', display: 'flex', alignItems: 'center', justifyContent: 'flex-end' },
  '.cm-line-gutter-inner': { display: 'flex', alignItems: 'center', justifyContent: 'flex-end' },
  '.cm-line-gutter-num': { fontVariantNumeric: 'tabular-nums', whiteSpace: 'pre' },
  '.cm-foldSlot': { display: 'flex', alignItems: 'center', justifyContent: 'center', width: '18px', flexShrink: '0' },
  // 选区：隐藏 CM 默认的字符级矩形层，改用 mark 装饰（SELECTION_LINE_HIGHLIGHT）。
  // 必须匹配 CM 基础主题 `.cm-scroller .cm-selectionLayer` 的选择器深度，
  // 否则基础主题特异性更高会覆盖。用 background 短属性覆盖基础主题的 background。
  '&.cm-focused .cm-scroller .cm-selectionLayer .cm-selectionBackground': { background: 'transparent' },
  '& .cm-scroller .cm-selectionLayer .cm-selectionBackground': { background: 'transparent' },
  // brand-hi 18%：mark 装饰按字符级精确区间覆盖（首行从 range.from 起、末行到 range.to 止），
  // 拖选行内一段时只高亮选中段而非整行；去行末空白，背景宽度 = 选中内容宽度。
  '.cm-selected-mark': { backgroundColor: 'color-mix(in srgb, var(--brand-hi) 18%, transparent)' },
  // 当光标行落在选区内时，左侧 inset 阴影标明光标位置；与选区背景叠加可见。
  '.cm-cursor-in-selection': { boxShadow: 'inset 2px 0 0 color-mix(in srgb, var(--brand-hi) 70%, transparent)' },
  // 光标所在行（非选区）— 暖调中性提亮，bg-hover 比容器 bg-input 亮一级，
  // 深浅主题自动切换（暗=#2c2a27，亮=#f4f0e1），不用 alpha 混合避免 CM 底色渗透。
  '.cm-activeLine': { backgroundColor: 'var(--bg-hover)' },
  // 当前行行号：背景用 bg-active（比正文当前行的 bg-hover 再强一档：
  // 深色里更亮、浅色里更深），让「行号块」作为当前行锚点更明确，文字提为 ink。
  // 这里不能写 &.cm-light / &.cm-dark —— CM 根节点上的明暗类名是 baseTheme
  // 生成的私有 scope class，不是字面量 cm-light/cm-dark；此前该选择器从未命中，
  // 一直漏出 CM light 基底的浅蓝 #e2f2ff（深浅主题因此同色）。
  // 用 & 生成 .cm-editor 前置 + 行号列路径（3 个 class）压过 CM 基底的 2 个 class，
  // 颜色走 CSS 变量，data-mode 切换时深浅色自动跟随。
  // 验证方法：进入文件编辑态后，DevTools 检查 .cm-activeLineGutter 的 computed
  // background 应为 var(--bg-active) 而非 #e2f2ff / #222227；切浅/深主题应分别看到
  // #dad2c0 / #363330（而不是两边都是同一个浅蓝）。
  '& .cm-lineNumbers .cm-activeLineGutter': {
    backgroundColor: 'var(--bg-active)',
    color: 'var(--ink)',
  },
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
  '.cm-foldMarker': {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '18px',
    height: '20px',
    cursor: 'pointer',
    borderRadius: '3px',
    color: 'var(--ink-faint)',
    position: 'relative',
    // 热区向左扩到整个行号列、上下各溢出 2px——11px 箭头本身太小不好点。
    '&::before': { content: '""', position: 'absolute', left: '-26px', right: '-2px', top: '-2px', bottom: '-2px' },
    '&:hover': { color: 'var(--ink)', backgroundColor: 'var(--bg-hover)' },
  },
  // 编辑态折叠占位胶囊（FOLD_PILL_CONFIG 渲染）：与预览态「⋯ N」同款，点击展开。
  '.cm-foldPlaceholder': {
    display: 'inline-flex',
    alignItems: 'center',
    gap: '2px',
    fontFamily: 'Iosevka, "Cascadia Code", Consolas, monospace',
    fontSize: '11px',
    lineHeight: '16px',
    color: 'var(--ink-faint)',
    backgroundColor: 'transparent',
    border: 'none',
    borderRadius: '4px',
    margin: '0 4px',
    padding: '0 5px',
    cursor: 'pointer',
    verticalAlign: 'baseline',
    position: 'relative',
    '&::before': { content: '""', position: 'absolute', inset: '-3px -2px' },
    '&:hover': { color: 'var(--ink)', backgroundColor: 'var(--bg-hover)' },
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
export const CM_HIGHLIGHT = HighlightStyle.define([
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
export const CM_BASIC_SETUP = {
  // lineNumbers 由下方 FOLD_GUTTER 独家提供（带 fold 点击 handler 的 lineNumbers 配置），
  // basicSetup 的同选项关掉，避免两套 gutter 合并出意外行为。
  lineNumbers: false,
  // fold 图标已合并进行号列（LineGutterMarker，见 FOLD_GUTTER / foldedLinesField），不再有独立折叠列。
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
export function injectIndentGuides(html: string, raw: string): string {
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
 *  函数、类、if、对象、def 等；无块起始符时退回缩进启发式 —— 编辑态 FOLD_HEURISTIC
 *  用的是同一套规则，两模式折叠点一致。 */
export function buildPreviewFoldRanges(lines: string[]): Array<{ start: number; end: number }> {
  if (lines.length > PREVIEW_FOLD_MAX_LINES) return []; // 超大文件先纯文本上屏，不花数百 ms 扫折叠点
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

/** 括号深度归零匹配第 openIdx(0-based) 行尾开出的 `{(` 对应的闭合行；不闭合返回 -1。
 *  与 VS Code（jsonc-parser Scanner / bracket folding）同口径：字符串与注释内的
 *  括号不参与配对 —— 否则 JSON 长字符串值里正文出现的 `{`/`}` 会把深度提前打穿，
 *  折叠范围被截断（cc-switch-model-catalog.json 第 3 行只折到第 5 行的根因）。
 *  行访问抽象成 read(i)，预览态（行数组）与编辑态（CM Text 惰性取行）共用一套扫描。 */
function scanClosingBrace(read: (i: number) => string, lineCount: number, openIdx: number): number {
  const OPEN = '{([';
  const CLOSE = '})]';
  let depth = 1;
  let inStr: string | null = null; // 当前所处引号（" ' `），字符串内括号一律跳过
  let blockComment = false;
  // 从 header 行尾那个开括号之后起扫：行内更早的成对括号（如 `function f() {`
  // 的 `()`）不算深度，否则会把深度提前归零、误判闭合就在本行。
  const head = read(openIdx);
  let begin = head.length;
  for (let i = head.length - 1; i >= 0; i--) {
    if (OPEN.includes(head[i]!)) {
      begin = i + 1;
      break;
    }
  }
  for (let n = openIdx; n < lineCount; n++) {
    const text = read(n);
    for (let i = n === openIdx ? begin : 0; i < text.length; i++) {
      const c = text[i]!;
      if (inStr) {
        if (c === '\\') i++; // 转义：跳过下一字符（\" 不算闭引号）
        else if (c === inStr) inStr = null;
      } else if (blockComment) {
        if (c === '*' && text[i + 1] === '/') {
          blockComment = false;
          i++;
        }
      } else if (c === '"' || c === "'" || c === '`') {
        inStr = c;
      } else if (c === '/' && text[i + 1] === '/') {
        break; // 行注释：本行剩余字符不参与配对
      } else if (c === '/' && text[i + 1] === '*') {
        blockComment = true;
        i++;
      } else if (OPEN.includes(c)) {
        depth++;
      } else if (CLOSE.includes(c)) {
        depth--;
        if (depth === 0) return n;
      }
    }
  }
  return -1;
}

function findClosingBrace(lines: string[], openIdx: number): number {
  return scanClosingBrace((i) => lines[i]!, lines.length, openIdx);
}

/** 编辑态版：doc 行号 1-based（scanClosingBrace 收发都是 0-based，这里出入各偏移 1），
 *  惰性行访问不复制整份文档。 */
function findClosingBraceInDoc(doc: CmText, openLn: number): number {
  return scanClosingBrace((i) => doc.line(i + 1).text, doc.lines, openLn - 1) + 1;
}

/** 把整块 highlight.js 输出切分为「每行一段、标签自平衡」的 HTML 行段：
 *  行末补全所有尚开着的标签、行首重新打开同一组标签，让跨行 token
 *  （多行字符串 / 块注释）的颜色在每一行内都连续、每行 DOM 又独立可折叠。 */
export function splitHighlightLines(html: string): string[] {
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

/** 数行数：只扫换行字节，不 split 出整个字符串数组。编辑大文件时 draft
 *  每次击键都变，split 会反复分配 1.4 万行的数组。 */
export function countTextLines(s: string): number {
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

/** 收集预览搜索命中。普通/大小写/全词走线性 indexOf（大文件每键 ~10ms）；
 *  正则直接跑在原始字符串上，偏移与 NumberedSource 的行文本严格一致。
 *  行号由预计算的换行偏移二分得到；超过 PREVIEW_FIND_MAX 后封顶。 */
export function collectPreviewFind(
  text: string,
  lineStarts: number[],
  query: string,
  caseSensitive: boolean,
  wholeWord: boolean,
  regexp: boolean,
): PreviewFindData {
  const empty = { query, caseSensitive, wholeWord, regexp, valid: true, matches: [] as PreviewFindMatch[], capped: false };
  if (!query) return empty;
  const lineAt = (offset: number): number => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
  const push = (matches: PreviewFindMatch[], from: number, to: number): void => {
    const line = lineAt(from);
    const lineStart = lineStarts[line - 1]!;
    matches.push({ line, start: from - lineStart, end: to - lineStart, index: matches.length });
  };
  const wordAt = (i: number): boolean => i >= 0 && i < text.length && /[\p{L}\p{N}_]/u.test(text[i]!);

  if (regexp) {
    let re: RegExp;
    try {
      re = new RegExp(query, caseSensitive ? 'g' : 'gi');
    } catch {
      return { ...empty, valid: false };
    }
    const matches: PreviewFindMatch[] = [];
    let capped = false;
    let zeroSkips = 0;
    for (;;) {
      const m = re.exec(text);
      if (!m) break;
      if (matches.length >= PREVIEW_FIND_MAX || zeroSkips >= PREVIEW_FIND_MAX) {
        capped = true;
        break;
      }
      if (m[0].length === 0) {
        zeroSkips++;
        re.lastIndex++; // 零宽命中推进游标，不显示
        continue;
      }
      const from = m.index;
      const to = from + m[0].length;
      if (!wholeWord || (!wordAt(from - 1) && !wordAt(to))) push(matches, from, to);
    }
    return { query, caseSensitive, wholeWord, regexp, valid: true, matches, capped };
  }

  const needle = query.replace(/\\([nrt\\])/g, (_, ch: string) => (ch === 'n' ? '\n' : ch === 'r' ? '\r' : ch === 't' ? '\t' : '\\'));
  const hay = caseSensitive ? text : text.toLowerCase();
  const find = caseSensitive ? needle : needle.toLowerCase();
  const matches: PreviewFindMatch[] = [];
  let from = 0;
  let capped = false;
  while (matches.length < PREVIEW_FIND_MAX) {
    const idx = hay.indexOf(find, from);
    if (idx < 0) break;
    if (!wholeWord || (!wordAt(idx - 1) && !wordAt(idx + needle.length))) push(matches, idx, idx + needle.length);
    from = idx + needle.length;
    if (from > text.length) break;
  }
  capped = from <= text.length && hay.indexOf(find, from) >= 0;
  return { query, caseSensitive, wholeWord, regexp, valid: true, matches, capped };
}

/** 纯文本行 + 搜索命中标记。 */
export function plainHtmlWithFind(raw: string, ranges: PreviewFindMatch[] | undefined, activeIndex: number): string {
  if (!ranges || ranges.length === 0) return escapeHtml(raw);
  let out = '';
  let pos = 0;
  for (const r of ranges) {
    const s = Math.max(0, Math.min(r.start, raw.length));
    const e = Math.max(s, Math.min(r.end, raw.length));
    if (e <= s) continue;
    if (s > pos) out += escapeHtml(raw.slice(pos, s));
    out += `<mark class="pv-find-match${r.index === activeIndex ? ' pv-find-match-current' : ''}">${escapeHtml(raw.slice(s, e))}</mark>`;
    pos = e;
  }
  return out + escapeHtml(raw.slice(pos));
}

/** 在 highlight.js 行段 HTML 上打搜索命中标记：用 template + TreeWalker 定位
 *  文本节点，逐节点切分重建，因此标记不会切断 hljs token span、也不碰实体。 */
export function markFindInHtml(html: string, raw: string, ranges: PreviewFindMatch[] | undefined, activeIndex: number): string {
  if (!ranges || ranges.length === 0) return html;
  const tpl = document.createElement('template');
  tpl.innerHTML = html;
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  // hljs 的 HTML 文本内容必须与 raw 完全一致，否则偏移不可信，退回无标记 HTML。
  const total = nodes.reduce((n, node) => n + node.nodeValue!.length, 0);
  if (total !== raw.length) return html;

  let base = 0;
  for (const node of nodes) {
    const value = node.nodeValue!;
    const localRanges = ranges
      .filter((r) => r.end > base && r.start < base + value.length)
      .map((r) => ({ ...r, s: Math.max(0, r.start - base), e: Math.min(value.length, r.end - base) }));
    if (localRanges.length === 0) {
      base += value.length;
      continue;
    }
    const frag = document.createDocumentFragment();
    let pos = 0;
    for (const r of localRanges) {
      if (r.e <= pos) continue;
      if (r.s > pos) frag.append(document.createTextNode(value.slice(pos, r.s)));
      const mark = document.createElement('mark');
      mark.className = `pv-find-match${r.index === activeIndex ? ' pv-find-match-current' : ''}`;
      mark.textContent = value.slice(r.s, r.e);
      frag.append(mark);
      pos = r.e;
    }
    if (pos < value.length) frag.append(document.createTextNode(value.slice(pos)));
    node.parentNode?.replaceChild(frag, node);
    base += value.length;
  }
  return tpl.innerHTML;
}

/** DOM 行数近似：代码区起点到指定位置之间的块级换行计数（选区跨折叠块时兜底）。 */
export function probeStartLine(pre: HTMLElement, node: Node, offset: number): number {
  const probe = document.createRange();
  probe.selectNodeContents(pre);
  probe.setEnd(node, offset);
  return Math.max(1, probe.toString().split('\n').length);
}

/** 编辑态折叠点 —— 与预览态 buildPreviewFoldRanges 完全同口径的启发式，保证两模式
 *  「能折的行」一致（旧 INDENT_FOLD 只认缩进>0，顶层 `{`/冒号块在编辑态没箭头、
 *  预览态却有 —— 用户可见的不一致）：
 *  1. 行尾 `{`/`(`/`[`（任意缩进，含顶层）：括号深度配对定位闭合行；范围取
 *     头部行尾 → 闭合行前一行的行尾，头部代码与 `}` 收尾行都保持可见、只藏中间体。
 *     旧实现 from=行首，foldState 的 replace 装饰会把整个头部行换成胶囊
 *     （_badge-align.cjs 的 rects 行折后「rects 就没了」的根因）。
 *  2. 行尾 `:` 冒号分块（python/yaml/toml 等，顶层也能折）：缩进法。
 *  3. 其余缩进 > 0 的行退回「子行缩进更深」缩进法。
 *  4. 都不命中返回 null，落到语法树折叠兜底（JS 块注释 / markdown 列表等）。
 *  结果按 doc 版本缓存（CM Text 不可变，WeakMap 以 doc 为 key）：buildLineMarkers
 *  每次重建都对每行调 foldable()，无缓存时中等文件每敲一键都要重扫全部括号。 */
const foldRangeCache = new WeakMap<CmText, Map<number, { from: number; to: number } | null>>();

function heuristicFoldRange(state: EditorState, lineStart: number): { from: number; to: number } | null {
  const line = state.doc.lineAt(lineStart);
  let memo = foldRangeCache.get(state.doc);
  if (!memo) {
    memo = new Map();
    foldRangeCache.set(state.doc, memo);
  }
  const hit = memo.get(line.number);
  if (memo.has(line.number)) return hit ?? null;
  const compute = (): { from: number; to: number } | null => {
    const trimmed = line.text.trim();
    if (!trimmed) return null;
    const indent = countIndent(line.text);
    if (/[\{([]$/.test(trimmed)) {
      // 至少藏一行才值得折（`{}` 空块落回缩进法后自然返回 null），与预览 `end > i` 同判。
      // 终点取闭合行【前一行】行尾：CM 多行 inline replace 会把范围后的文本并进同一
      // 视觉行，收在闭合行首会把 `}` 拼到头部胶囊后面；收到前一行行尾则闭合行独立成行，
      // 与预览态「隐藏 header+1..闭合行-1、闭合行保留」完全同观感。
      const close = findClosingBraceInDoc(state.doc, line.number);
      if (close > line.number + 1) return { from: line.to, to: state.doc.line(close - 1).to };
    } else if (!/:$/.test(trimmed) && indent === 0) {
      return null;
    }
    // 冒号分块 / 括号未闭合兜底：藏到首个缩进 <= 本行的非空行之前（空行跟随归入）。
    let endLn = line.number;
    for (let n = line.number + 1; n <= state.doc.lines; n++) {
      const next = state.doc.line(n);
      if (!next.text.trim()) {
        endLn = n;
        continue;
      }
      if (countIndent(next.text) > indent) {
        endLn = n;
        continue;
      }
      break;
    }
    return endLn > line.number ? { from: line.to, to: state.doc.line(endLn).to } : null;
  };
  const range = compute();
  memo.set(line.number, range);
  return range;
}

export const FOLD_HEURISTIC = foldService.of((state, lineStart) => heuristicFoldRange(state, lineStart));

/** fold marker 点击处理：走 lineNumbers(config) 的 gutter domEventHandlers 通道 ——
 *  handler 直接绑定在 gutter DOM 上，且回调第二参就是点击行 line: BlockInfo
 *  （line.from 即可拿到行号，无需 DOM 反查）。不能用 EditorView.domEventHandlers：
 *  那套 handler 绑在 contentDOM 上，而 gutter 挂在 scrollDOM（contentDOM 之外），
 *  gutter 上的 mousedown 根本冒泡不到它 —— 旧实现因此从未生效过（此前用 DOM 序号
 *  反推行号还被 gutter 内隐藏 spacer 顶偏，双保险地错）。 */
export const FOLD_GUTTER = lineNumbers({
  domEventHandlers: {
    mousedown(view, line, event) {
      const target = event.target as HTMLElement | null;
      if (!target?.closest('.cm-foldMarker')) return false;
      const docLine = view.state.doc.lineAt(line.from);
      // foldedRanges 返回所有 fold 的 hidden 段（不含 header）。line.to 落在
      // fold 区间内 = 该行后续被隐藏（已折叠）→ unfold；否则 foldable() 试折叠。
      const set = foldedRanges(view.state);
      let cur: { from: number; to: number } | null = null;
      set.between(docLine.to, docLine.to, (from, to) => {
        cur = { from, to };
        return false;
      });
      if (cur) view.dispatch({ effects: unfoldEffect.of(cur) });
      else {
        const r = foldable(view.state, docLine.from, docLine.to);
        if (r) view.dispatch({ effects: foldEffect.of(r) });
      }
      return true; // 返回 true → CM 自动 preventDefault
    },
  },
});

/** 编辑态折叠占位胶囊：与预览态同款「▸ ⋯ N」可点胶囊。preparePlaceholder 在折叠
 *  生效那一刻算好隐藏行数存进 widget，placeholderDOM 拿它渲染；onclick 由 CM 注入，
 *  调用即展开该折叠（unfoldEffect），无需自己反查范围。 */
export const FOLD_PILL_CONFIG = {
  preparePlaceholder: (state: EditorState, range: { from: number; to: number }): number => {
    // N = 被 replace 范围【完全】吞掉的整行数（与预览态「⋯ N」同口径）。
    // 不用 lineAt 推头/尾行号：位置恰压在行界时 lineAt 归属有歧义（归后一行），
    // 会差 1。逐行判「整行都落在 [from,to] 内」与边界表示法无关，精确。
    let hidden = 0;
    for (let ln = state.doc.lineAt(range.from).number; ln <= state.doc.lines; ln++) {
      const l = state.doc.line(ln);
      if (l.from >= range.from && l.to <= range.to) hidden++;
      else if (l.from > range.to) break; // 已扫过整个范围
    }
    return hidden;
  },
  placeholderDOM: (_view: EditorView, onclick: (e: Event) => void, hiddenLines: number): HTMLElement => {
    const btn = document.createElement('button');
    btn.className = 'cm-foldPlaceholder';
    btn.setAttribute('aria-label', translate('fpExpandRegion'));
    btn.innerHTML =
      '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>' +
      `<span class="tabular-nums">⋯ ${hiddenLines}</span>`;
    btn.onclick = onclick;
    return btn;
  },
};

/** 选区字符级高亮 + 光标在选区内的边框指示器。
 *  - selMarkDeco：mark 装饰，只覆盖实际选中的字符区间（对齐 VSCode
 *    selections.ts 的逐行 visibleRange 渲染：首行从 range.from 起、末行到 range.to 止，
 *    中间行整行内容；均去行末空白），拖选行内一段时不再整行变色。
 *  - selCursorLineDeco：line 装饰，当光标行落在选区内时加左侧 inset 边框，让光标行可区分。
 *  两类装饰同在一个 plugin 里，按 CM 要求同一 position 先添 line deco 再添 mark deco。 */
const selMarkDeco = Decoration.mark({ class: 'cm-selected-mark' });
const selCursorLineDeco = Decoration.line({ class: 'cm-cursor-in-selection' });

/** 由选区计算字符级高亮装饰集合（纯函数，供单测）：
 *  首行 [max(行首, range.from), 内容末尾]，中间行整行内容，末行 [行首, min(内容末尾, range.to)]，
 *  区间为空（如选区止于换行符后的下一行行首、或纯空白段）则该行不出 mark；
 *  光标所在选中行额外生成 line deco。同一行被多个 range 触及时首个生效。 */
export function buildSelectionHighlight(state: EditorState): DecorationSet {
  const headLine = state.doc.lineAt(state.selection.main.head).number;
  // 收集所有选中行，去重后按行号升序排列（多光标可能乱序）。
  const seenLines = new Set<number>();
  type LI = { ln: number; from: number; start: number; end: number; isCursor: boolean };
  const lineInfos: LI[] = [];
  for (const range of state.selection.ranges) {
    if (range.empty) continue;
    const sl = state.doc.lineAt(range.from).number;
    const el = state.doc.lineAt(range.to).number;
    for (let n = sl; n <= el; n++) {
      if (seenLines.has(n)) continue;
      seenLines.add(n);
      const line = state.doc.line(n);
      // 去掉行末空白：mark 背景只覆盖有效字符区域，不延伸到行末空白列。
      let ce = line.text.length;
      while (ce > 0 && (line.text[ce - 1] === ' ' || line.text[ce - 1] === '\t')) ce--;
      // 字符级精确边界：首行从 range.from 起、末行到 range.to 止。
      const start = n === sl ? Math.max(line.from, range.from) : line.from;
      let end = line.from + ce;
      if (n === el) end = Math.min(end, range.to);
      lineInfos.push({ ln: n, from: line.from, start, end, isCursor: n === headLine });
    }
  }
  lineInfos.sort((a, b) => a.ln - b.ln);
  const builder = new RangeSetBuilder<Decoration>();
  for (const li of lineInfos) {
    // CM 要求：同一 pos 先添 line deco，再添 mark deco。
    if (li.isCursor) builder.add(li.from, li.from, selCursorLineDeco);
    if (li.end > li.start) builder.add(li.start, li.end, selMarkDeco);
  }
  return builder.finish();
}

export const SELECTION_LINE_HIGHLIGHT = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = buildSelectionHighlight(view.state);
    }
    update(vu: ViewUpdate) {
      if (vu.selectionSet || vu.docChanged) this.decorations = buildSelectionHighlight(vu.view.state);
    }
  },
  { decorations: (v) => v.decorations },
);

/** 缩进基准线（VS Code Indentation Guides）：每个缩进层级在行首画 1px 竖线。
 *  扫描可见行首空白，每 tabSize（默认 2）个空格/1 个 tab 生成一个 mark 装饰。
 *  仅在行首空白区域内画线，代码字符区不介入。 */
export const INDENT_GUIDES = ViewPlugin.fromClass(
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
          // 可视区边界会把超长行从中间切开（range.from 落在行内）：
          // 只在行首处处理，否则会用整行缩进在切开位置再画一遍基准线，
          // 标记位置错乱 + 与下一行的标记乱序，RangeSetBuilder 直接抛
          // 「Ranges must be added sorted」→ 插件崩溃（长行 JSON/压缩 JS 必现，
          // 表现为编辑态缩进基准线消失、后续 update 全被污染）。
          if (pos === line.from) {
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
export const foldedLinesField = StateField.define<ReadonlySet<number>>({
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
 *  foldable(state, from, to) 先查 foldService（FOLD_HEURISTIC，预览同口径启发式）、
 *  再落语法树折叠兜底；foldedLinesField 拿当前已折叠的 header 行号集合，
 *  二者一起决定 fold marker 状态。 */
export function buildLineMarkers(
  state: EditorState,
  d: LineDiff,
): { deco: DecorationSet; markers: RangeSet<GutterMarker> } {
  const decoFold = Decoration.line({ class: 'cm-folded-line' });
  const deco = new RangeSetBuilder<Decoration>();
  const markers = new RangeSetBuilder<GutterMarker>();
  // 超大文档不逐行造 gutter marker：CM 的 lineNumber gutter 对缺 marker 的行
  // 会回退画默认行号，因此返回空集 = 自动降级为按视口渲染行号。否则 1.4 万行
  // 的 package-lock 每敲一键都要重建 1.4 万个 GutterMarker + 调用同样多次
  // foldable()，编辑/保存都会卡成秒级。取舍：超大文件暂不显示 gutter 折叠箭头，
  // 键盘 foldKeymap 仍可用（computeLineDiff 对 >3000 行也早已返回空 diff）。
  if (state.doc.lines > DIFF_MAX_LINES) return { deco: Decoration.none, markers: RangeSet.empty };
  const folded = state.field(foldedLinesField);
  for (let ln = 1; ln <= state.doc.lines; ln++) {
    const line = state.doc.line(ln);
    const kind = d.rows.get(ln) ?? (d.dels.has(ln) ? 'del' : null);
    const diffClass =
      kind === 'add' ? 'cm-diff-gutter-add' : kind === 'mod' ? 'cm-diff-gutter-mod' : kind === 'del' ? 'cm-diff-gutter-del' : null;
    const fold = foldable(state, line.from, line.to);
    if (folded.has(ln)) deco.add(line.from, line.from, decoFold);
    // 折叠头判定：范围起点落在本行内（启发式 from=头部行尾、语法 foldInside from=`{`
    // 之后 —— 都是行中某处，不能要求 === line.from，否则一个箭头都画不出来）。
    const canFold = fold !== null && fold.from >= line.from && fold.from <= line.to;
    markers.add(line.from, line.from, new LineGutterMarker(ln, diffClass, canFold ? folded.has(ln) : null));
  }
  return { deco: deco.finish(), markers: markers.finish() };
}
