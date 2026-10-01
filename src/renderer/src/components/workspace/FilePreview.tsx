/**
 * FilePreview — read/edit a workspace file. Markdown opens in rendered
 * preview by default (spec F6); code shows with highlight.js syntax
 * colors + line numbers. Edit mode is a plain editor with save.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import hljs from 'highlight.js';
import CodeMirror from '@uiw/react-codemirror';
import { languages } from '@codemirror/language-data';
import { codeFolding, foldable, foldEffect, foldService, foldedRanges, HighlightStyle, LanguageDescription, syntaxHighlighting, unfoldEffect, type LanguageSupport } from '@codemirror/language';
import { closeSearchPanel, openSearchPanel, searchPanelOpen } from '@codemirror/search';
import { Compartment, RangeSet, RangeSetBuilder, StateEffect, StateField, type EditorState, type Text as CmText } from '@codemirror/state';
import { VS_FIND_ICON_PATHS, vsFindSearch } from './cmFindPanel';
import { Decoration, EditorView, GutterMarker, ViewPlugin, highlightTrailingWhitespace, keymap, lineNumberMarkers, lineNumbers, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { tags } from '@lezer/highlight';
import { ChevronDown, ChevronRight, Code2, Eye, ExternalLink, MessageSquarePlus, Pencil, Save, WrapText, X } from 'lucide-react';

import { LANG_BY_EXT } from '@shared/highlightLangs';
import type { CodeSelection } from '@shared/types';
import type { GitBaseContent } from '@shared/ipc';
import { useChatStore, pathKeyEq, type FilePreviewViewState } from '../../store/chatStore';
import { BrandSpinner } from '../brand';
import { FileLabel } from '../changedFilePath';
import { translate, useT, type MsgKey, type TParams } from '../../i18n';
import { useEscClose } from '../../hooks/useEscClose';
import { copyText } from '../../lib/clipboard';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { anyOverlayOpen } from '../../shortcuts';
import { computeLineDiff, DIFF_MAX_LINES, EMPTY_LINE_DIFF, type LineDiff } from '@shared/diffRows';
import { escapeHtml } from '@shared/text';
import {
  fileUrlFromPath,
  isBrowserDocumentPath,
  isBuiltinBrowserDocumentPath,
} from '@shared/localLinks';
import MdLink from '../MdLink';
import { MdRender } from '../MdRender';
import { Tip } from '../Tip';
// 「用外部程序打开」图标与目标清单真源（与 rail / 侧栏菜单共用同一份，
// 此前这里用 lucide 单色线稿、Git Bash 用通用 Git 红标，与另一处菜单两副样子）。
import { OPEN_TARGETS } from '../openTargetIcons';

import { IconButton } from '../IconButton';

// 扩展名 → highlight.js 语言的表已下沉 @shared/highlightLangs（与手机端同一份）。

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

/**
 * 外部改盘监视的订阅登记表（模块级单例）。
 *
 * 为什么不是每个 FilePreview 各调一次 `fsWatch`：该通道是**覆盖式**语义
 * （主进程按 webContents 归属整批替换订阅集），而多个会话/多份 ChatView 可能
 * 同时挂载各自的 FilePreview —— 各自覆盖式声明会互相把对方的订阅挤掉，表现为
 * 「只有最后打开的那个文件能实时刷新」。这里在渲染层先归并成全集再声明一次。
 */
const watchRegistry = new Map<string, number>();
let watchPushTimer: ReturnType<typeof setTimeout> | null = null;

/** 归并后的订阅集推给主进程（微任务级合并：同一拍内多个实例挂载/卸载只发一次）。 */
function flushWatchRegistry(): void {
  watchPushTimer = null;
  // 老版本 preload / 测试桩可能没有这个通道：缺了就静默降级为「无实时刷新」，
  // 绝不能因为一个可选增强把预览整个打挂（手动切文件重开仍然照常工作）。
  void window.cyberslots.fsWatch?.([...watchRegistry.keys()]);
}

function retainWatch(path: string): void {
  watchRegistry.set(path, (watchRegistry.get(path) ?? 0) + 1);
  if (watchPushTimer) clearTimeout(watchPushTimer);
  watchPushTimer = setTimeout(flushWatchRegistry, 0);
}

function releaseWatch(path: string): void {
  const n = watchRegistry.get(path);
  if (n === undefined) return;
  if (n > 1) watchRegistry.set(path, n - 1);
  else watchRegistry.delete(path);
  if (watchPushTimer) clearTimeout(watchPushTimer);
  watchPushTimer = setTimeout(flushWatchRegistry, 0);
}

/** 大文件预览 highlight.js 全量高亮的上限。视口虚拟化已解决 DOM 渲染开销，
 *  唯一成本是 hljs 的一次性解析——512KB JSON 约 2-3s，可接受（useMemo）。
 *  这是纯性能闸门（与后端预览读上限无关）：超过该规模的文件仍整篇可读、可虚拟滚动，
 *  只是不做整篇高亮，逐行走纯文本行渲染。 */
const HLJS_PREVIEW_MAX_CHARS = 600_000;
const HLJS_PREVIEW_MAX_LINES = 20_000;
const PREVIEW_FOLD_MAX_LINES = 6000;
/** NumberedSource 固定行高（leading-5）与上下 padding（py-2）。 */
const PV_ROW_H = 20;
const PV_TOP_PAD = 8;
const PV_OVERSCAN = 40;
/** 行数超过该阈值才启用视口窗口化；小文件保持全量渲染，不扰动既有
 *  划选投递/折叠交互（只对大文件走 VS Code 式虚拟滚动）。 */
const PV_VIRTUAL_MIN_ROWS = 400;
/** 预览搜索匹配上限：够导航用即可，避免 query 很短时把 50 万字符文件
 *  的所有命中都物化成对象拖垮渲染。 */
const PREVIEW_FIND_MAX = 5000;

type PreviewFindMatch = { line: number; start: number; end: number; index: number };
interface PreviewFindData {
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regexp: boolean;
  valid: boolean;
  matches: PreviewFindMatch[];
  capped: boolean;
}
const EMPTY_PREVIEW_FIND: PreviewFindData = {
  query: '',
  caseSensitive: false,
  wholeWord: false,
  regexp: false,
  valid: true,
  matches: [],
  capped: false,
};

/** Sticky scroll 父链（VS Code indentation 模型同款语义）：从首个可见行向上找
 *  「缩进严格更小」的非空行递归成链。基线取首个可见行自身缩进，
 *  因此已经 dedent 结束的块不会被误收进链。链超 max 时保留【最外层】max 级
 *  （VS Code 候选按外→内收集、收满即停 = 保外层），不是最内层。上扫预算兜底超深嵌套文件。
 *  doc 支持两种载体：编辑态传 CM Text，预览态传按行切好的 string[]（NumberedSource）。 */
function computeStickyChain(doc: CmText | readonly string[], firstVisible: number, max = 3): Array<{ ln: number; text: string }> {
  const lineText = (ln: number): string => (Array.isArray(doc) ? (doc[ln - 1] ?? '') : (doc as CmText).line(ln).text);
  const indentOf = (ln: number): number | null => {
    const s = lineText(ln);
    if (!s.trim()) return null; // 空行不做锚点
    return (/^[ \t]*/.exec(s)?.[0] ?? '').replace(/\t/g, '  ').length;
  };
  const chain: Array<{ ln: number; text: string }> = [];
  let cur = indentOf(firstVisible) ?? Number.POSITIVE_INFINITY;
  let budget = 2000;
  for (let ln = firstVisible - 1; ln >= 1 && budget-- > 0; ln--) {
    const ind = indentOf(ln);
    if (ind === null || ind >= cur) continue;
    chain.unshift({ ln, text: lineText(ln) });
    cur = ind;
    if (ind === 0) break;
  }
  // chain[0] = 最外层（unshift 累积），截断方向与 VS Code 一致：保外不保内。
  return chain.slice(0, max);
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
  /** initialLine 的重触发信号（工作区搜索点击命中行）：同行重复点击也要重新跳转，
   *  nonce 变化即新请求；reload 同步时 nonce 不变，不重复拉回旧行。 */
  initialLineNonce?: number;
  /** 所在 WorkspacePanel 被其他 tab 隐藏时保持挂载；隐藏时关闭浮层/搜索并停用快捷键。 */
  hidden?: boolean;
  onClose: () => void;
}

type Mode = 'preview' | 'source' | 'edit';

/** 编辑模式 CodeMirror 主题：底色交给容器，行号/光标/选区跟随主题变量，
 *  token 色取 --code-*（与预览模式 .hljs 同一色板）。 */
const CM_THEME = EditorView.theme({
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
 *  函数、类、if、对象、def 等；无块起始符时退回缩进启发式 —— 编辑态 FOLD_HEURISTIC
 *  用的是同一套规则，两模式折叠点一致。 */
function buildPreviewFoldRanges(lines: string[]): Array<{ start: number; end: number }> {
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

/** 数行数：只扫换行字节，不 split 出整个字符串数组。编辑大文件时 draft
 *  每次击键都变，split 会反复分配 1.4 万行的数组。 */
function countTextLines(s: string): number {
  let n = 1;
  for (let i = 0; i < s.length; i++) if (s.charCodeAt(i) === 10) n++;
  return n;
}

/** 收集预览搜索命中。普通/大小写/全词走线性 indexOf（大文件每键 ~10ms）；
 *  正则直接跑在原始字符串上，偏移与 NumberedSource 的行文本严格一致。
 *  行号由预计算的换行偏移二分得到；超过 PREVIEW_FIND_MAX 后封顶。 */
function collectPreviewFind(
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
function plainHtmlWithFind(raw: string, ranges: PreviewFindMatch[] | undefined, activeIndex: number): string {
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
function markFindInHtml(html: string, raw: string, ranges: PreviewFindMatch[] | undefined, activeIndex: number): string {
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
function probeStartLine(pre: HTMLElement, node: Node, offset: number): number {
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

const FOLD_HEURISTIC = foldService.of((state, lineStart) => heuristicFoldRange(state, lineStart));

/** fold marker 点击处理：走 lineNumbers(config) 的 gutter domEventHandlers 通道 ——
 *  handler 直接绑定在 gutter DOM 上，且回调第二参就是点击行 line: BlockInfo
 *  （line.from 即可拿到行号，无需 DOM 反查）。不能用 EditorView.domEventHandlers：
 *  那套 handler 绑在 contentDOM 上，而 gutter 挂在 scrollDOM（contentDOM 之外），
 *  gutter 上的 mousedown 根本冒泡不到它 —— 旧实现因此从未生效过（此前用 DOM 序号
 *  反推行号还被 gutter 内隐藏 spacer 顶偏，双保险地错）。 */
const FOLD_GUTTER = lineNumbers({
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
const FOLD_PILL_CONFIG = {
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

const SELECTION_LINE_HIGHLIGHT = ViewPlugin.fromClass(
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
 *  foldable(state, from, to) 先查 foldService（FOLD_HEURISTIC，预览同口径启发式）、
 *  再落语法树折叠兜底；foldedLinesField 拿当前已折叠的 header 行号集合，
 *  二者一起决定 fold marker 状态。 */
function buildLineMarkers(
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

export default function FilePreview({ path, root, showRootName, sessionId, reloadKey, initialLine, initialLineNonce, hidden = false, onClose }: Props): JSX.Element {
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
  /** 当前 state 已经归属的 path；防止切文件那一帧把上一文件的草稿写进新 path。 */
  const loadedPathRef = useRef<string | null>(null);
  /** 非文本文件（图片/二进制）：reload 同步跳过（不能当文本读盘）。 */
  const nonTextRef = useRef(false);
  /** 外部改盘信号（主进程 fs:file-changed 推送）：递增即重取 git 基准 + 重读正文。
   *  与 reloadKey 分开是因为语义不同 —— reloadKey 是「AI 正在改」，本信号是
   *  「盘上已经不是我们看到的那份」，两者都要刷新但触发源与节流口径无关。 */
  const [externalNonce, setExternalNonce] = useState(0);
  /** 磁盘上的文件已不存在（orphan 态）。与 dirty **正交**：删除是外部事件而非
   *  本地编辑，故不置 dirty；内容一律保留（VS Code TextFileEditorModel 同语义）。
   *  不持久化——切会话/折叠 dock 重挂载后由 [path] 读盘失败 + 存在性探针自愈。 */
  const [deleted, setDeleted] = useState(false);

  /** 预览态（源码/纯文本视图）文件内搜索。编辑态仍走 CodeMirror search panel。 */
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState('');
  const [findCase, setFindCase] = useState(false);
  const [findWord, setFindWord] = useState(false);
  const [findRegex, setFindRegex] = useState(false);
  const [findIndex, setFindIndex] = useState(0);
  /** 每次 Ctrl+F 递增：让已打开的搜索条重新 focus+select 输入框。 */
  const [findFocusNonce, setFindFocusNonce] = useState(0);
  /** 换行偏移只在搜索面板打开后构建，平时大文件预览零额外开销。 */
  const findLineStarts = useMemo(() => {
    const starts: number[] = [0];
    if (text !== null && findOpen) {
      for (let i = 0; i < text.length; i++) {
        if (text.charCodeAt(i) === 10) starts.push(i + 1);
      }
    }
    return starts;
  }, [text, findOpen]);
  const findData = useMemo(
    () =>
      text === null || !findOpen
        ? EMPTY_PREVIEW_FIND
        : collectPreviewFind(text, findLineStarts, findQuery, findCase, findWord, findRegex),
    [text, findOpen, findLineStarts, findQuery, findCase, findWord, findRegex],
  );
  const activeFind = findData.matches[findIndex] ?? null;
  useEffect(() => {
    if (findIndex > 0 && findIndex >= findData.matches.length) setFindIndex(Math.max(0, findData.matches.length - 1));
  }, [findIndex, findData.matches.length]);

  const isMd = ext === 'md' || ext === 'markdown';
  const isHtml = ext === 'html' || ext === 'htm';
  const canPreview = isMd || isHtml;
  const fileName = useMemo(() => path.split(/[\\/]/).pop() ?? path, [path]);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const textRef = useRef(text);
  textRef.current = text;
  /** 最新 mode：reloadFromDisk 由长驻订阅（外部变更推送）触发，
   *  闭包里捕获的 mode 会是挂载期快照，必须走 ref 读当前值。 */
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const sessionPathRef = useRef({ sessionId, path });
  sessionPathRef.current = { sessionId, path };
  /** onClose 的稳定引用：探针回调（异步，可能晚于一次渲染）里要用最新回调。 */
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  // 始终持有最新标记表：CodeMirror StateField 的 create/update 从 ref 读取，
  // 避免扩展重建与 React 渲染的时序竞态。
  // 行级变更标记：随 git 基准 / 草稿实时重算（未保存编辑也参与，效果同 VS Code）。
  // 非 git、无变更（status 空）或新增/未跟踪文件（base null，VS Code 同款：
  // 没有「旧版本」就不做行级对比，不给整文件绿底）→ 无标记。
  const lineDiff = useMemo(() => {
    if (!gitBase || !gitBase.status || gitBase.base == null) return EMPTY_LINE_DIFF;
    return computeLineDiff(gitBase.base, draft);
  }, [gitBase, draft]);
  const lineDiffRef = useRef(lineDiff);
  lineDiffRef.current = lineDiff;

  // 拉取 git 基准：切文件时清零旧标记，到达后按当前草稿重算。
  //
  // 为什么依赖 externalNonce：git 基准（HEAD 内容 + 文件级状态码）是**磁盘事实**，
  // 不只是「打开那一刻的事实」——后台引擎把干净文件改成 M、或把 M 的文件提交掉，
  // 状态码与基准都会变。此前这里只依赖 [root, path]，于是外部改盘后 gutter 与
  // 状态徽标长期陈旧，必须关掉文件重开才对（用户实测复现）。对齐 VS Code：
  // quick diff 在「工作树变化」事件上重算（quickDiffModel.ts 的
  // `provider.onDidChangeResources → triggerDiff`），而不是只算一次。
  const gitBasePathRef = useRef<string | null>(null);
  useEffect(() => {
    let alive = true;
    // 只在**换文件**时清零：外部改盘的刷新必须保留旧标记直到新基准到达，
    // 否则每次保存都会看到 gutter 色条闪一下再回来。
    if (gitBasePathRef.current !== path) {
      gitBasePathRef.current = path;
      setGitBase(null);
      lineDiffRef.current = EMPTY_LINE_DIFF;
    }
    void window.cyberslots.gitBaseContent(root, path).then((g) => {
      if (!alive) return;
      setGitBase(g);
      // 标记表由 useMemo 随 gitBase 重算；这里只需刷新 ref 供编辑器 reconfig。
      lineDiffRef.current = computeLineDiff(g.base, draftRef.current);
    });
    return () => {
      alive = false;
    };
  }, [root, path, externalNonce]);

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
    let alive = true;
    const persisted: FilePreviewViewState | undefined =
      useChatStore.getState().filePreviewViews[sessionId]?.[path];
    const restoreDirty =
      persisted?.draft !== undefined &&
      persisted.baseline !== undefined &&
      persisted.draft !== persisted.baseline;

    // 任何一次 path 变更都先作废旧快照归属，待新文件内容真正读回后再恢复写入。
    loadedPathRef.current = null;
    setError(null);
    setConflict(null);
    setImageUrl(null);
    setBinary(false);
    setDeleted(false); // 切文件：orphan 态归属旧文件，随新文件读盘重新判定。
    setLoadingFull(false);
    setFindOpen(false);
    setFindQuery('');
    setFindCase(false);
    setFindWord(false);
    setFindRegex(false);
    setFindIndex(0);
    fullLoadedRef.current = persisted?.full === true;
    nonTextRef.current = false;
    const e = path.split(/[.]/).pop()?.toLowerCase() ?? '';
    const fallbackMode = e === 'md' || e === 'markdown' || e === 'html' || e === 'htm' ? 'preview' : 'source';
    // 图片：走 data URL 直接渲染；读不出来（非真图片/损坏）落回二进制提示。
    if (IMG_EXTS.has(e)) {
      nonTextRef.current = true;
      setExt(e);
      setMode('preview');
      window.cyberslots
        .attachmentDataUrl(path)
        .then((url) => {
          if (!alive) return;
          if (url) setImageUrl(url);
          else setBinary(true);
        })
        .catch(() => {
          // 图片读不出：可能是「不是真图片」，也可能是已被删除。探针确认后
          // 干净则关闭、有改动则进 orphan 态（图片无草稿，实际走关闭分支）。
          if (!alive) return;
          void confirmGone().then((gone) => { if (gone && alive) handleConfirmedGone(); else if (alive) setBinary(true); });
        });
      return () => {
        alive = false;
      };
    }
    if (restoreDirty && persisted) {
      // 切会话/折叠 dock 后重挂载：先用快照恢复编辑视图（草稿 + 磁盘基线），
      // 不让异步读盘把未保存内容顶掉；读盘后仅做冲突检测。
      setText(persisted.baseline ?? '');
      setDraft(persisted.draft ?? '');
      setMode('edit');
      setTruncated(false);
      setExt(e);
      loadedPathRef.current = path;
    } else {
      setText(null);
      setDraft('');
      setTruncated(false);
      setExt(e);
      setMode(persisted?.mode ?? fallbackMode);
    }
    window.cyberslots
      .fsRead(path, fullLoadedRef.current)
      .then((f) => {
        if (!alive) return;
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
        if (restoreDirty) {
          setExt(f.ext);
          setTruncated(f.truncated);
          // 离开期间磁盘被外部修改：保留草稿并提示冲突，由用户选择保留哪版。
          if (f.text !== (persisted?.baseline ?? '')) setConflict(f.text);
          return;
        }
        loadedPathRef.current = path;
        setText(f.text);
        setDraft(f.text);
        setTruncated(f.truncated);
        setExt(f.ext);
        setMode(persisted?.mode ?? fallbackMode);
      })
      .catch((e) => {
        if (!alive) return;
        // 读盘失败：先探针确认是否已被删除（重挂载时文件可能已消失）。
        // 确认删除 → 有未保存改动则 orphan（restoreDirty 分支已恢复草稿）、
        // 干净则关闭；未确认（权限/占用）→ 维持原错误条。
        void confirmGone().then((gone) => {
          if (!alive) return;
          if (gone) handleConfirmedGone();
          else setError(e instanceof Error ? e.message : String(e));
        });
      });
    return () => {
      alive = false;
    };
  }, [path, sessionId]);

  // 把当前已加载文件的干净视图快照写入 chatStore。loadedPathRef 兜住 path 切换帧：
  // 那一帧 path 已变但 text/draft 还属于上一个文件，不能张冠李戴。
  // dirty 快照由 handleChange 在击键时同步写（最新击键不丢），这里只负责模式/读盘状态。
  useEffect(() => {
    if (text === null || imageUrl || binary || loadedPathRef.current !== path) return;
    if (draft !== text) return;
    useChatStore.getState().setFilePreviewView(sessionId, path, {
      mode,
      ...(fullLoadedRef.current ? { full: true } : {}),
    });
  }, [sessionId, path, mode, draft, text, imageUrl, binary]);

  /** 有未保存改动（草稿 ≠ 最近一次读盘/保存的内容）。字符串比较先比长度，开销可忽略。 */
  const dirty = text !== null && draft !== text;

  /** 显式关闭文件：同步摘掉快照，避免丢弃/保存并关闭后旧草稿又复活。 */
  const clearPersistedView = useCallback(() => {
    useChatStore.getState().setFilePreviewView(sessionId, path, undefined);
  }, [sessionId, path]);

  /** 保存；无改动时短路不写盘。返回是否成功（供「保存并关闭」决定是否真的关）。 */
  const save = useCallback(async (): Promise<boolean> => {
    if (draft === text) return true;
    // 保存后切回查看态，先记录编辑态纵向滚动位置供还原。
    const sd = editorViewRef.current?.scrollDOM;
    previewScrollSaveRef.current = sd?.scrollTop ?? 0;
    setError(null);
    try {
      await window.cyberslots.fsWrite(path, draft, root);
      setText(draft);
      setConflict(null);
      // 保存到已删除路径 = 重新创建文件（主进程 writeFileChecked 无 ENOENT 分支，
      // 静默重建；与 VS Code 同款语义）→ 退出 orphan 态。
      setDeleted(false);
      setMode(canPreview ? 'preview' : 'source');
      // 先同步清掉 dirty 快照，再让 React 状态落地；即使保存后立刻切会话，
      // 回来也不会把已保存内容误当未保存草稿恢复。
      useChatStore.getState().setFilePreviewView(sessionId, path, {
        mode: canPreview ? 'preview' : 'source',
        ...(fullLoadedRef.current ? { full: true } : {}),
      });
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setSaving(false);
    }
  }, [draft, canPreview, path, root, sessionId, text]);

  // keymap 引用最新 save，但不随每次输入重建扩展（避免编辑器频繁重配置）。
  const saveRef = useRef(save);
  useEffect(() => { saveRef.current = save; }, [save]);

  /** 读盘/保存失败后的失效判定：**只认「确定不存在」**，不匹配错误字符串
   *  （本地化 + Electron 包装后不可靠，且权限/占用/网络盘瞬断与真删除同形）。
   *  与 VS Code 同款二次确认（延迟 + 复探）：首次 false 后再等一拍复探，
   *  并顺带确认所属 root 是否仍在——root 也没了视为网络盘掉线，不得据此关预览。
   *  返回 true = 确认已被删除（调用方方可进 orphan / 关闭）。 */
  const confirmGone = useCallback(async (): Promise<boolean> => {
    const startPath = sessionPathRef.current.path;
    const startSession = sessionPathRef.current.sessionId;
    const probe = async (p: string): Promise<boolean | null> => {
      try {
        return (await window.cyberslots.fsExists(p)) === false;
      } catch {
        return null; // 探测本身失败（权限/网络）→ 无法确认，不当作已删除。
      }
    };
    if ((await probe(path)) !== true) return false;
    await new Promise((r) => setTimeout(r, 150));
    if ((await probe(path)) !== true) return false;
    // 在途期间用户可能已切到别的文件：本结果属于旧文件，绝不能作用到新文件上
    // （否则会把刚打开的文件误关 / 误挂 orphan 横幅）。
    if (sessionPathRef.current.path !== startPath || sessionPathRef.current.sessionId !== startSession) return false;
    // root 也消失 → 大概率网络盘掉线而非单文件被删；保守起见不动。
    const rootGone = await probe(root);
    return rootGone !== true;
  }, [path, root]);

  /** 探测确认已删除后的统一收尾：有未保存改动 → 进 orphan 态保留内容；
   *  干净 → 清快照并关闭（VS Code「应用内/确认删除即关闭」语义）。 */
  const handleConfirmedGone = useCallback((): void => {
    if (draftRef.current !== null && textRef.current !== null && draftRef.current !== textRef.current) {
      setDeleted(true);
      setError(null);
      return;
    }
    useChatStore.getState().setFilePreviewView(sessionId, path, undefined);
    onCloseRef.current();
  }, [sessionId, path]);

  /** 重新读盘（AI 改动 / 回退 / 外部改盘共用）。编辑模式不覆盖未保存草稿；
   *  读盘失败走存在性探针，只对「确定不存在」收尾（干净关闭 / 脏进 orphan）。
   *
   *  一律走 ref 读最新值：本回调被多个 effect 触发（reloadKey、外部变更推送），
   *  闭包捕获的 mode/draft/text 在长驻订阅里会是挂载期的陈旧快照。 */
  const reloadFromDisk = useCallback((): void => {
    if (nonTextRef.current) return; // 图片/二进制不当文本重读
    const p = sessionPathRef.current.path;
    void window.cyberslots
      .fsRead(p, fullLoadedRef.current)
      .then((f) => {
        // 在途期间切了文件：本结果属于旧文件，绝不能灌进新文件视图。
        if (sessionPathRef.current.path !== p) return;
        // 读盘成功 = 文件确实还在 → 无条件解除 orphan（含下面提前 return 的脏编辑
        // 分支：否则 orphan 期间被外部重建时会留下「已删除」横幅 + 文件名划线）。
        setDeleted(false);
        // 编辑模式且有未保存改动：磁盘也变了 → 冲突，不覆盖草稿，弹提示条。
        if (modeRef.current === 'edit' && draftRef.current !== textRef.current) {
          if (f.text !== textRef.current) setConflict(f.text);
          return;
        }
        setText(f.text);
        setDraft(f.text);
        setTruncated(f.truncated);
        setExt(f.ext);
      })
      .catch(() => {
        // 读盘失败：可能是文件被删（应用内删除信号 / AI shell rm / 回退），
        // 也可能是权限/占用等暂时性错误。走存在性探针区分，只对「确定不存在」
        // 收尾——干净则关闭，有未保存改动则进 orphan 态保留内容。
        if (sessionPathRef.current.path !== p) return;
        void confirmGone().then((gone) => { if (gone) handleConfirmedGone(); });
      });
  }, [confirmGone, handleConfirmedGone]);
  /** 稳定引用：两个触发 effect（reloadKey / 外部推送）只按各自的 nonce 重跑。
   *  直接把 reloadFromDisk 放进依赖数组会让它在 path 变化时也换身份 ——
   *  切文件会连带多打一次 fsRead（[path] 主效果已经读过一次）。 */
  const reloadRef = useRef(reloadFromDisk);
  reloadRef.current = reloadFromDisk;

  // AI 改动/回退后重新读盘 — 实时同步预览。
  // 首渲染跳过（交由上面的 [path] 效果加载）。
  const firstRef = useRef(true);
  useEffect(() => {
    if (reloadKey === undefined) return;
    if (firstRef.current) {
      firstRef.current = false;
      return;
    }
    reloadRef.current();
  }, [reloadKey]);

  // 外部改盘 → 重读正文。git 基准由上面的 [externalNonce] 效果一并重取，
  // 两者同拍刷新，gutter 与正文不会互相错位。首渲染跳过（同上）。
  const externalFirstRef = useRef(true);
  useEffect(() => {
    if (externalFirstRef.current) {
      externalFirstRef.current = false;
      return;
    }
    reloadRef.current();
  }, [externalNonce]);

  // 订阅「本文件被外部改盘」：声明式登记（模块级归并，见 watchRegistry），
  // 主进程按父目录共享 watcher + stat 指纹确认 + 去抖后推 fs:file-changed。
  // 命中本文件即递增 externalNonce —— 该信号同时驱动 git 基准重取（gutter /
  // 状态徽标）与正文重读，因此后台引擎改完盘**不需要关掉文件重开**。
  //
  // 隐藏（非当前 tab）时照常订阅：切回 files tab 那一刻必须已是新内容，
  // 而不是先看到陈旧正文再等一次刷新。
  useEffect(() => {
    const abs = path;
    retainWatch(abs);
    // 同 flushWatchRegistry：通道缺失时降级为「无实时刷新」，不抛。
    const off = window.cyberslots.onFsFileChanged?.((paths) => {
      // 路径比较走 store 的大小写不敏感口径（Windows 盘符/大小写混用）。
      if (!paths.some((p) => pathKeyEq(p, abs))) return;
      setExternalNonce((n) => n + 1);
    });
    return () => {
      off?.();
      releaseWatch(abs);
    };
  }, [path]);

  // 外部删除感知（资源管理器/git 操作删；应用内删除走 fsEvents 信号，不经此）。
  // 与 FileTree 同款：窗口获得焦点 / 从后台切回时节流探测一次（2s）。
  // 此探针**不经 reloadKey**，只做存在性判定；与 reload 效果叠加时两者都只是
  // 幂等地设置 deleted，不产生重复读盘。
  const lastProbeRef = useRef(0);
  useEffect(() => {
    const probe = (): void => {
      const now = Date.now();
      if (now - lastProbeRef.current < 2000) return;
      lastProbeRef.current = now;
      void confirmGone().then((gone) => {
        if (gone) handleConfirmedGone();
        else if (deleted) {
          // 文件回来了（外部重建/撤销删除）→ 解除 orphan 并重读内容。
          // 有未保存改动时**不得**覆盖草稿：orphan 期间的编辑与重建后的磁盘内容
          // 是两版内容，按既有冲突语义交给用户二选一（同 reload 通道）。
          // 在途期间切了文件则整个放弃（否则旧文件内容会灌进新文件视图）。
          if (sessionPathRef.current.path !== path) return;
          setDeleted(false);
          void window.cyberslots
            .fsRead(path, fullLoadedRef.current)
            .then((f) => {
              if (sessionPathRef.current.path !== path) return;
              if (draftRef.current !== textRef.current) {
                if (f.text !== textRef.current) setConflict(f.text);
                return;
              }
              setText(f.text);
              setDraft(f.text);
              setTruncated(f.truncated);
              setExt(f.ext);
            })
            .catch(() => undefined);
        }
      });
    };
    const onVis = (): void => { if (document.visibilityState === 'visible') probe(); };
    window.addEventListener('focus', probe);
    document.addEventListener('visibilitychange', onVis);
    return () => {
      window.removeEventListener('focus', probe);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [confirmGone, handleConfirmedGone, deleted, path]);

  /** 预览搜索上/下一条。 */
  const goFind = useCallback((delta: 1 | -1): void => {
    setFindIndex((i) => {
      const n = findData.matches.length;
      return n === 0 ? 0 : (i + delta + n) % n;
    });
  }, [findData.matches.length]);

  /** 虚拟化大文件 Ctrl+A 直复制全文的完成提示（行数；null = 不显示）。 */
  const [copiedAllLines, setCopiedAllLines] = useState<number | null>(null);

  /** Ctrl+A 全选【文件内容】（而非整页 DOM）。编辑态转发给 CodeMirror（焦点不在编辑器时）；
   *  md 渲染预览选渲染区，源码视图选区钳在代码列（行号列 select-none 天然排除）。
   *  虚拟化大文件 DOM 只有可视窗口、做不出整文 DOM 选区 → 直接复制全文并给完成提示。 */
  const selectAllContent = useCallback((): void => {
    if (mode === 'edit') {
      const view = editorViewRef.current;
      if (!view) return;
      view.focus();
      view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
      return;
    }
    const zone = contentScrollRef.current?.querySelector<HTMLElement>(isMd && mode === 'preview' ? '.md-body' : '[data-pv-code]');
    if (!zone) return;
    if (zone.hasAttribute('data-pv-virtual')) {
      const full = textRef.current ?? '';
      window.getSelection()?.removeAllRanges();
      // 反馈不是「已复制」而是行数，所以直接用 copyText 的布尔结果驱动本地提示；
      // 失败时不再假装复制成功（旧写法 .then 只在成功时跑，但成功判定依赖 promise 成立而非写入成功）。
      void copyText(full).then((ok) => {
        if (!ok) return;
        setCopiedAllLines(countTextLines(full));
        setTimeout(() => setCopiedAllLines(null), 1600);
      });
      return;
    }
    window.getSelection()?.selectAllChildren(zone);
  }, [isMd, mode]);

  // 隐藏时收起浮层与文件内搜索：它们不能跟着挂载态泄漏到其他 tab；
  // 未保存草稿仍留在本组件状态中，切回后原样恢复。
  useEffect(() => {
    if (!hidden) return;
    setUnsavedAsk(null);
    setFindOpen(false);
  }, [hidden]);

  // 文件预览打开期间接管工作区面板内的 Ctrl+F / F3 / Esc：
  // 焦点在文件树行上（没有点进文件）也能打开/导航文件内搜索，而不是误开侧栏会话搜索。
  // App.tsx 的全局 Ctrl+F 看到 data-file-preview-ready 会让路，由这里兜底。
  // 隐藏期间不接管任何快捷键（终端/其他 tab 的 Ctrl+F 不受影响）。
  useEffect(() => {
    if (hidden) return;
    const onKey = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      if (target?.closest?.('.cm-editor') || target?.closest?.('input, textarea, [contenteditable="true"]') || target?.closest?.('.xterm')) return;
      if (e.defaultPrevented) return;

      const key = e.key.toLowerCase();
      if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && key === 'f') {
        if (mode !== 'edit' && (text === null || binary || imageUrl)) return;
        e.preventDefault();
        if (mode === 'edit') {
          const view = editorViewRef.current;
          if (view) {
            if (searchPanelOpen(view.state)) closeSearchPanel(view);
            else { view.focus(); openSearchPanel(view); }
          }
          return;
        }
        // md 渲染预览按行号搜索没有意义：切到源码视图再开搜索（与「查看源码」同一入口）。
        if (canPreview && mode === 'preview') setMode('source');
        if (findOpen) { setFindOpen(false); return; }
        setFindOpen(true);
        setFindFocusNonce((n) => n + 1);
        return;
      }
      // Ctrl+A：全选【文件内容】，不再让浏览器默认把整个页面（侧栏/文件树/头部）都选上。
      // 覆盖层（设置/定时任务等）打开时不抢键，让覆盖层保持原生全选。
      if (e.ctrlKey && !e.shiftKey && !e.altKey && !e.metaKey && key === 'a') {
        if (text === null || binary || imageUrl || anyOverlayOpen()) return;
        e.preventDefault();
        selectAllContent();
        return;
      }
      if (!findOpen) return;
      if (e.key === 'F3') {
        e.preventDefault();
        goFind(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        setFindOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [hidden, mode, canPreview, text, binary, imageUrl, findOpen, goFind, selectAllContent]);

  // 当前命中滚动到视口中线（源码视图行高恒定 20px）。折叠态由 NumberedSource
  // 收到 activeFind.line 后自动展开该行所在折叠块。
  useEffect(() => {
    if (!findOpen || !activeFind) return;
    const el = contentScrollRef.current;
    if (!el) return;
    el.scrollTo({
      top: Math.max(0, (activeFind.line - 1) * PV_ROW_H + PV_TOP_PAD - el.clientHeight / 2),
      behavior: 'smooth',
    });
  }, [findOpen, activeFind]);

  /** 进入编辑：截断预览的大文件先读全量——截断草稿一旦保存会半个文件覆盖整个文件。 */
  const enterEdit = useCallback(async (): Promise<void> => {
    setFindOpen(false);
    // 切换前保存预览态纵向滚动位置，进入编辑后在 handleCreate 里按像素还原。
    editScrollSaveRef.current = contentScrollRef.current?.scrollTop ?? 0;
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
    // 切换前保存编辑态纵向滚动位置，退出后在 useEffect 里还原 contentScrollRef。
    previewScrollSaveRef.current = editorViewRef.current?.scrollDOM?.scrollTop ?? 0;
    setEditSelBtn(null);
    if (!dirty) {
      setMode(canPreview ? 'preview' : 'source');
      return;
    }
    setUnsavedAsk('exit');
  }, [dirty, canPreview]);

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
    // lineBlockAtHeight 的 height 相对 documentTop（= contentDOM.top + paddingTop），
    // 首个可见像素的文档坐标 = scrollTop − paddingTop，不是 scrollTop 本身——
    // 不减会把首行取低一个 padding（8px ≈ 半行，近半数滚动位置取错基准行）。+1 落进行内。
    const firstLn = view.state.doc.lineAt(
      view.lineBlockAtHeight(Math.max(0, view.scrollDOM.scrollTop - view.documentPadding.top) + 1).from,
    ).number;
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

  /** sticky 兜底重算：CM6 的 ViewUpdate 只在 viewport 实际重算时才置 viewportChanged
   *  （上下各留 margin），margin 内的小步滚动不触发任何 flag → updateSticky 冻结，
   *  表现为「滚回顶部 sticky 条不消失」。直接监听 scrollDOM 的 scroll 事件补算
   *  （横向滚动也顺带同步 stickyX）。走 ViewPlugin 而非 handleCreate+卸载 effect：
   *  @uiw 复用同一 view 重配扩展时 plugin destroy/重建会自动换绑监听，无泄漏无重复；
   *  handleCreate 只在建 view 时跑一次，mode 切换不会重跑，清理时机对不上。 */
  const stickyScrollExt = useMemo(
    () =>
      ViewPlugin.fromClass(
        class {
          private handler: () => void;
          constructor(private view: EditorView) {
            this.handler = () => updateSticky(view);
            view.scrollDOM.addEventListener('scroll', this.handler, { passive: true });
          }
          destroy(): void {
            this.view.scrollDOM.removeEventListener('scroll', this.handler);
          }
        },
      ),
    [updateSticky],
  );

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
  /** 切换 preview↔edit 时保存滚动位置（仅纵向）：preview/source → editScrollSaveRef，edit → previewScrollSaveRef。
   *  横向滚动跨容器硬还原会破坏 CM6 布局（cm-gutters 透明背景下与 cm-content 重叠），按纵向一维即可。 */
  const editScrollSaveRef = useRef(0);
  const previewScrollSaveRef = useRef(0);
  /** 编辑态选区「添加到对话」浮动按钮位置与内容。 */
  const [editSelBtn, setEditSelBtn] = useState<{ top: number; left: number; startLine: number; endLine: number; text: string } | null>(null);
  const addSelection = useChatStore((s) => s.addSelection);
  /** 当前文档行数（编辑中随草稿实时变），供 DiffOverview 比例映射。 */
  const totalLines = useMemo(() => countTextLines(draft), [draft]);
  /** 代码视图（源码/编辑态）：横向滚动条需要加宽命中区（见 .pv-code-scroll）。
   *  Markdown/HTML 渲染预览是流式排版、不横向滚动，不加。 */
  const codeScroll = !(canPreview && mode === 'preview');
  const showDiffOverview =
    text !== null && (lineDiff.rows.size > 0 || lineDiff.dels.size > 0) && codeScroll;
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

  /** initialLine 消费去重键（path:line:nonce）：同文件不同行、同行重复点击
   *  都要重新跳转；reload 同步（text 变、key 不变）不重复拉回旧行。
   *  跳转后目标行脉冲高亮（search-flash）：虚拟滚动的行渲染有延迟，多时间点重试。 */
  const initialLineHandledRef = useRef('');
  useEffect(() => {
    if (!initialLine || text === null) return;
    const key = `${path}:${initialLine}:${initialLineNonce ?? 0}`;
    if (initialLineHandledRef.current === key) return;
    initialLineHandledRef.current = key;
    const flashRow = (): void => {
      const row = contentScrollRef.current?.querySelector<HTMLElement>(`[data-ln="${initialLine}"]`);
      if (!row || row.dataset.searchFlashed) return;
      row.dataset.searchFlashed = '1';
      row.classList.add('search-flash');
      setTimeout(() => {
        row.classList.remove('search-flash');
        delete row.dataset.searchFlashed;
      }, 2100);
    };
    const timers = [80, 400, 900, 1600].map((delay) => setTimeout(() => {
      if (delay === 80) jumpToLine(initialLine);
      flashRow();
    }, delay));
    return () => timers.forEach(clearTimeout);
  }, [initialLine, initialLineNonce, text, jumpToLine, path]);

  const editExtensions = useMemo(
    () => [
      CM_THEME,
      // codeFolding 提供 foldState（真正隐藏行 + 渲染折叠占位胶囊）。
      // foldEffect/unfoldEffect 只有在该 field 存在时才生效；foldKeymap 只是键绑定，
      // 不注册 foldState（本版 @uiw basicSetup 不含 codeFolding，验证过源码）。
      // FOLD_PILL_CONFIG：占位渲染成「▸ ⋯ N」胶囊，点击展开（默认只有一个孤零零的 …）。
      codeFolding(FOLD_PILL_CONFIG),
      FOLD_HEURISTIC,
      FOLD_GUTTER,
      vsFindSearch(),
      SELECTION_LINE_HIGHLIGHT,
      INDENT_GUIDES,
      syntaxHighlighting(CM_HIGHLIGHT),
      highlightTrailingWhitespace(),
      keymap.of([
        { key: 'Mod-f', run: (v) => { if (searchPanelOpen(v.state)) { closeSearchPanel(v); } else { openSearchPanel(v); } return true; } },
        { key: 'Mod-s', run: () => { void saveRef.current(); return true; } },
        { key: 'Alt-z', run: () => { toggleWrap(); return true; } },
      ]),
      wrapCompartment.of([]),
      foldedLinesField,
      diffCompartment.of(diffField),
      stickyScrollExt,
      ...(editLang ? [editLang] : []),
    ],
    [editLang, diffCompartment, diffField, wrapCompartment, toggleWrap, stickyScrollExt],
  );

  // 标记表变化（git 基准到达 / 每次编辑）→ 派发重建 effect，让新行号表生效。
  useEffect(() => {
    const view = editorViewRef.current;
    if (!view || !gitBase?.status) return;
    view.dispatch({ effects: diffRebuild.of(lineDiff) });
  }, [diffRebuild, gitBase, lineDiff]);

  // 稳定回调：@uiw/react-codemirror 的 reconfigure 依赖这些 prop 的引用，
  // 每次渲染传新函数会触发整套扩展重建（折叠状态被抖掉）。
  // 顺手同步写 chatStore：即使输入后立刻切会话/折叠 dock，最新一次击键
  // 也不会因 React effect 尚未提交而丢失。
  const handleChange = useCallback((v: string) => {
    setDraft(v);
    const { sessionId: sid, path: p } = sessionPathRef.current;
    if (loadedPathRef.current !== p || textRef.current === null) return;
    useChatStore.getState().setFilePreviewView(sid, p, {
      mode: 'edit',
      draft: v,
      baseline: textRef.current,
      ...(fullLoadedRef.current ? { full: true } : {}),
    });
  }, []);
  const handleUpdate = useCallback(
    (vu: ViewUpdate) => {
      if (vu.selectionSet || vu.docChanged) {
        updateStat(vu.view);
        // 编辑态选区「添加到对话」按钮：有非空选区时计算位置，无选区时收起。
        const sel = vu.view.state.selection.main;
        if (!sel.empty) {
          const coords = vu.view.coordsAtPos(sel.to);
          const scrollerRect = vu.view.scrollDOM.getBoundingClientRect();
          if (coords) {
            const fromLine = vu.view.state.doc.lineAt(sel.from).number;
            const toLine = vu.view.state.doc.lineAt(sel.to).number;
            const selText = vu.view.state.sliceDoc(sel.from, sel.to);
            setEditSelBtn({
              // coordsAtPos 返回 viewport 坐标，portal 用 position:fixed 直接使用。
              top: coords.bottom + 6,
              left: Math.min(coords.right, scrollerRect.right - 160),
              startLine: fromLine,
              endLine: toLine,
              text: selText,
            });
          }
        } else {
          setEditSelBtn(null);
        }
      }
      // 滚动（viewportChanged 无 selectionSet）时收起选区按钮，防止按钮位置错乱。
      if (vu.viewportChanged && !vu.selectionSet && !vu.docChanged) setEditSelBtn(null);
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
      // 还原从预览态切入编辑态前保存的纵向滚动位置（按像素直接设）。
      const saved = editScrollSaveRef.current;
      if (saved > 0) {
        requestAnimationFrame(() => { view.scrollDOM.scrollTop = saved; });
      }
    },
    [updateStat, updateSticky, diffRebuild],
  );
  // 从编辑态退出后（mode 变为 preview/source）还原到进编辑前的预览滚动位置。
  // 仅在真正离开 edit 时还原：preview↔source 切换共用同一滚动容器，DOM 天然
  // 保位，误还原会用陈旧快照覆盖当前位置。
  const prevModeRef = useRef(mode);
  useEffect(() => {
    const wasEdit = prevModeRef.current === 'edit';
    prevModeRef.current = mode;
    if (mode === 'edit' || !wasEdit) return;
    const saved = previewScrollSaveRef.current;
    if (saved <= 0) return;
    requestAnimationFrame(() => {
      if (contentScrollRef.current) contentScrollRef.current.scrollTop = saved;
    });
  }, [mode]);

  return (
    <div data-file-preview-ready={!hidden && !imageUrl && !binary ? '' : undefined} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex items-center gap-1 px-3 pb-1 pt-2">
        {/* 文件名恒完整从左起：截断只发生在弱化目录前缀（与 ChangesList 同组件同口径）。
            orphan（磁盘已删）→ 划线 + 降透明（VS Code strikethrough 同款语义）。 */}
        <span className={`min-w-0 flex-1 font-mono text-[12.5px] text-ink${deleted ? ' line-through opacity-60' : ''}`}>
          <FileLabel path={path} name={fileName} root={root} showRootName={showRootName} />
        </span>
        {gitBase?.status && (
          <span className={`shrink-0 rounded px-1.5 py-[1px] font-mono text-[10px] font-bold ${GIT_BADGE_CLS[gitBase.status] ?? 'text-ink-faint'}`}>
            {gitBase.status}
          </span>
        )}
        {canPreview && mode !== 'edit' && !imageUrl && !binary && (
          <IconBtn
            title={mode === 'preview' ? t('fpViewSource') : t('fpPreview')}
            onClick={() => {
              setFindOpen(false);
              setMode(mode === 'preview' ? 'source' : 'preview');
            }}
          >
            {mode === 'preview' ? <Code2 size={13} /> : <Eye size={13} />}
          </IconBtn>
        )}
        {!imageUrl && !binary &&
          (mode !== 'edit' ? (
            <IconBtn data-action="edit" title={t('fpEdit')} onClick={() => void enterEdit()}>
              {loadingFull ? <BrandSpinner size={13} color="var(--accent)" /> : <Pencil size={13} />}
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
                {saving ? <BrandSpinner size={13} color="var(--accent)" /> : <Save size={13} />}
              </IconBtn>
              <IconBtn title={t('fpExitEdit')} onClick={exitEdit}>
                <Eye size={13} />
              </IconBtn>
            </>
          ))}
        <OpenInMenu path={path} sessionId={sessionId} />
        <IconBtn
          title={t('close')}
          onClick={() => {
            if (dirty) setUnsavedAsk('close');
            else {
              clearPersistedView();
              onClose();
            }
          }}
        >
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

      {deleted && (
        <div className="flex items-center gap-2 bg-err/10 px-2 py-1.5 text-[11px] text-err">
          <span className="min-w-0 flex-1">{dirty ? t('fpDeletedDirty') : t('fpDeletedClean')}</span>
          {dirty ? (
            <>
              {/* 保存 = 重建文件（主进程 writeFileChecked 无 ENOENT 分支，静默重建；
                  与 VS Code「保存到已删路径即重建」同语义）。成功后 save() 内清 deleted。 */}
              <button
                onClick={() => void save()}
                disabled={saving}
                className="shrink-0 rounded-md bg-err/20 px-2 py-0.5 font-medium hover:bg-err/30 disabled:opacity-50"
              >
                {t('fpDeletedSave')}
              </button>
              <button
                onClick={() => {
                  clearPersistedView();
                  onClose();
                }}
                className="shrink-0 rounded-md px-2 py-0.5 hover:bg-bg-hover"
              >
                {t('fpDeletedDiscard')}
              </button>
            </>
          ) : (
            <button
              onClick={() => {
                clearPersistedView();
                onClose();
              }}
              className="shrink-0 rounded-md bg-err/20 px-2 py-0.5 font-medium hover:bg-err/30"
            >
              {t('close')}
            </button>
          )}
        </div>
      )}

      {/* 外层不滚动：给 DiffOverview 一个「视口等高」的定位锚（VS Code overview ruler
          语义——整文档按行号比例映射到可见高度）；内层才是唯一滚动容器。 */}
      <div className="relative min-h-0 flex-1">
        {/* 虚拟化大文件 Ctrl+A 无整文 DOM 选区，直复制全文后的完成提示（1.6s 自消）。 */}
        {copiedAllLines !== null && (
          <div className="pointer-events-none absolute left-1/2 top-2 z-40 -translate-x-1/2 animate-[sel-pop_.14s_ease-out] rounded-full bg-ink px-3 py-1 text-[11px] text-bg shadow-lg">
            {t('fpCopiedAll', { n: copiedAllLines })}
          </div>
        )}
        {findOpen && mode !== 'edit' && text !== null && !imageUrl && !binary && (
          <PreviewFindBar
            query={findQuery}
            caseSensitive={findCase}
            wholeWord={findWord}
            regexp={findRegex}
            valid={findData.valid}
            total={findData.matches.length}
            capped={findData.capped}
            activeIndex={findIndex}
            onQuery={(q) => {
              setFindQuery(q);
              setFindIndex(0);
            }}
            onToggleCase={() => {
              setFindCase((v) => !v);
              setFindIndex(0);
            }}
            onToggleWord={() => {
              setFindWord((v) => !v);
              setFindIndex(0);
            }}
            onToggleRegex={() => {
              setFindRegex((v) => !v);
              setFindIndex(0);
            }}
            onPrev={() => goFind(-1)}
            onNext={() => goFind(1)}
            onClose={() => setFindOpen(false)}
            focusNonce={findFocusNonce}
          />
        )}
        <div ref={contentScrollRef} className={`h-full overflow-auto${codeScroll ? ' pv-code-scroll' : ''}`}>
          {imageUrl ? (
            <div className="flex h-full items-center justify-center p-4">
              <img src={imageUrl} alt={fileName} className="max-h-full max-w-full object-contain" />
            </div>
          ) : binary ? (
            <div className="p-4 text-ui text-ink-faint">{t('fpBinary')}</div>
          ) : text === null && !error ? (
            <div className="flex items-center gap-2 p-4 text-ui text-ink-faint">
              <BrandSpinner size={12} color="var(--accent)" /> {t('loading')}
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
                  <div data-sticky-bar="" className="absolute left-0 right-0 top-0 z-10 overflow-hidden border-b border-line/70 bg-bg-input">
                    {sticky.map((s) => (
                      <Tip content={`L${s.ln}`}>
                        <button
                          key={s.ln}
                          onClick={() => jumpToLine(s.ln)}
                          className="block h-5 w-full overflow-hidden text-left font-mono text-[13px] leading-5 text-ink-faint transition-colors hover:bg-bg-hover hover:text-ink"
                        >
                          <span className="inline-block whitespace-pre" style={{ paddingLeft: stickyPad, transform: `translateX(${-stickyX}px)` }}>
                            {s.text}
                          </span>
                        </button>
                      </Tip>
                    ))}
                  </div>
                )}
                {/* 编辑态选区「添加到对话」浮动按钮：portal 到 body，position:fixed，
                    坐标直接用 coordsAtPos 的 viewport 坐标，不受父级 transform 干扰。 */}
                {editSelBtn && createPortal(
                  <button
                    style={{ position: 'fixed', top: editSelBtn.top, left: editSelBtn.left, zIndex: 9999 }}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      addSelection(sessionId, {
                        id: crypto.randomUUID(),
                        path,
                        fileName,
                        ext,
                        startLine: editSelBtn.startLine,
                        endLine: editSelBtn.endLine,
                        text: editSelBtn.text,
                      });
                      editorViewRef.current?.dispatch({
                        selection: { anchor: editorViewRef.current.state.selection.main.to },
                      });
                      setEditSelBtn(null);
                    }}
                    className="flex animate-[sel-pop_.14s_ease-out] items-center gap-1.5 rounded-full bg-accent py-1 pl-2.5 pr-1.5 text-[11px] font-medium text-white shadow-lg shadow-accent/25 transition hover:brightness-110 active:scale-95"
                  >
                    <MessageSquarePlus size={12} />
                    {t('addToChat')}
                    <span className="rounded-full bg-white/20 px-1.5 font-mono text-[10px] leading-4 tabular-nums">
                      {editSelBtn.startLine === editSelBtn.endLine ? `L${editSelBtn.startLine}` : `L${editSelBtn.startLine}-${editSelBtn.endLine}`}
                    </span>
                  </button>,
                  document.body,
                )}
              </div>
              {/* 状态栏：作为 flex-col 的独立行（不再 absolute），cm-scroller 横向滚动条不被覆盖。 */}
              <EditorStatusBar stat={stat} ext={ext} gitBase={gitBase} />
            </div>
          ) : isMd && mode === 'preview' ? (
            <MdSelectionArea
              text={text ?? ''}
              path={path}
              fileName={fileName}
              ext={ext}
              sessionId={sessionId}
              addSelection={addSelection}
              t={t}
            />
          ) : isHtml && mode === 'preview' ? (
            <SandboxedHtmlPreview text={text ?? ''} path={path} />
          ) : (
            <NumberedSource
              text={text ?? ''}
              ext={ext}
              path={path}
              fileName={fileName}
              sessionId={sessionId}
              lineDiff={lineDiff}
              scrollRef={contentScrollRef}
              findMatches={findOpen ? findData.matches : []}
              findActiveIndex={findOpen ? findIndex : -1}
              findActiveLine={findOpen ? (activeFind?.line ?? null) : null}
            />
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
          // 放弃修改切回查看态：同步记录编辑态纵向滚动位置供还原。
          previewScrollSaveRef.current = editorViewRef.current?.scrollDOM?.scrollTop ?? 0;
          setEditSelBtn(null);
          if (v === 'close') {
            clearPersistedView();
            onClose();
          } else {
            setDraft(text ?? ''); // 放弃修改：草稿回滚到已存内容
            setMode(canPreview ? 'preview' : 'source');
            // 同步清掉 dirty 快照，防止随后立即切会话又复活已放弃的草稿。
            useChatStore.getState().setFilePreviewView(sessionId, path, {
              mode: canPreview ? 'preview' : 'source',
              ...(fullLoadedRef.current ? { full: true } : {}),
            });
          }
        }}
        onSaveConfirm={() => {
          const v = unsavedAsk;
          void save().then((ok) => {
            if (!ok) {
              setUnsavedAsk(null); // 保存失败：关弹窗露出编辑器顶部的错误条，草稿保留
              return;
            }
            if (v === 'close') {
              clearPersistedView();
              onClose();
            } else {
              setUnsavedAsk(null); // exit：save 成功已自行切回查看态
            }
          });
        }}
      />
    </div>
  );
}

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
function PreviewFindBar({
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
            <IconButton  onClick={onToggleCase} bare
            label={t('fpFindMatchCase')} className={`cm-vsf-toggle${caseSensitive ? ' active' : ''}`}>
              Aa
            </IconButton>
            <IconButton  onClick={onToggleWord} bare
            label={t('fpFindWholeWord')} className={`cm-vsf-toggle${wholeWord ? ' active' : ''}`}>
              ab
            </IconButton>
            <IconButton  onClick={onToggleRegex} bare
            label={t('fpFindRegexp')} className={`cm-vsf-toggle${regexp ? ' active' : ''}`}>
              .*
            </IconButton>
          </div>
          <span className={`cm-vsf-count${noResults ? ' cm-vsf-no-results' : ''}`}>{count}</span>
          <IconButton  onClick={onPrev} bare
          label={t('fpFindPrevious')} className="cm-vsf-icon-btn">
            <VsFindGlyph path={VS_FIND_ICON_PATHS.arrowUp} />
          </IconButton>
          <IconButton  onClick={onNext} bare
          label={t('fpFindNext')} className="cm-vsf-icon-btn">
            <VsFindGlyph path={VS_FIND_ICON_PATHS.arrowDown} />
          </IconButton>
          <IconButton  onClick={onClose} bare
          label={t('close')} className="cm-vsf-icon-btn cm-vsf-close">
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
function MdSelectionArea({
  text,
  path,
  fileName,
  ext,
  sessionId,
  addSelection,
  t,
}: {
  text: string;
  path: string;
  fileName: string;
  ext: string;
  sessionId: string;
  addSelection: (sessionId: string, sel: CodeSelection) => void;
  t: (key: MsgKey, params?: TParams) => string;
}): JSX.Element {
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
        className="md-body px-4 py-3"
        sessionId={sessionId}
        a={(props) => <MdLink {...props} sessionId={sessionId} />}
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
function NumberedSource({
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
      return next ?? prev;
    });
  }, [findActiveLine, foldEndBy]);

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
      <div ref={gutterRef} className="pv-gutter-col sticky left-0 z-10 shrink-0 select-none bg-bg-panel pb-2 pt-2 text-right text-ink-faint">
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

function OpenInMenu({ path, sessionId }: { path: string; sessionId: string }): JSX.Element {
  const t = useT();
  const [open, setOpen] = useState(false);
  // 浏览器入口与聊天链接同一道闸（见 @shared/localLinks）：只有浏览器能渲染的类型才
  // 出现在菜单里 —— md / txt / 代码等在浏览器里只会显示原始文本，预览面板才是归宿；
  // PDF 内置浏览器不渲染（WCV 未启用 Chromium PDF 阅读器），只给系统浏览器。
  const builtinOk = isBuiltinBrowserDocumentPath(path);
  const browserOk = isBrowserDocumentPath(path);
  const openBrowser = (): void => {
    setOpen(false);
    if (builtinOk) void useChatStore.getState().webOpenInPanel(sessionId, fileUrlFromPath(path));
    else void window.cyberslots.openIn('browser', path);
  };
  return (
    <div className="relative">
      <IconBtn title={t('railOpenIn')} onClick={() => setOpen(!open)}>
        <ExternalLink size={13} />
      </IconBtn>
      {open && (
        <>
          <div className="fixed inset-0 z-10" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-7 z-20 min-w-36 rounded-lg border border-line bg-bg-input py-1 shadow-lg">
            {browserOk && (
              <button
                onClick={openBrowser}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <ExternalLink size={16} className="text-ink-softer" />
                {builtinOk ? t('railOpenInBuiltin') : t('railOpenInSystem')}
              </button>
            )}
            {OPEN_TARGETS.map((tg) => (
              <button
                key={tg.id}
                onClick={() => {
                  setOpen(false);
                  void window.cyberslots.openIn(tg.id, path);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-ui text-ink hover:bg-bg-hover"
              >
                <tg.icon size={16} />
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

  // step 封顶 20px/行（= 编辑器行高）：文档不足一屏时退化为 1:1 映射（minimap 语义），
  // 否则 1~2 行的小文件里一行修改会被等比放大成半屏/全屏长的条。
  const step = height > 0 && total > 0 ? Math.min(height / total, 20) : 0;
  const KIND_LABEL = { add: t('fpDiffAdd'), mod: t('fpDiffMod'), del: t('fpDiffDel') } as const;

  return (
    // 下缘让开加宽后的横向滚动条命中区（否则最后几像素的竖条被条带盖住、
    // 既看不全也点不到）。高度取「真正可见的代码区」，比例映射也更准。
    <div
      ref={ref}
      className="pointer-events-none absolute right-2 top-2 z-10 w-[3px]"
      style={{ bottom: 'calc(var(--code-scrollbar-hit, 12px) + 2px)' }}
    >
      {step > 0 &&
        marks.map((m, i) => {
          const h = Math.max(m.kind === 'del' ? 2 : 3, (m.to - m.from + 1) * step);
          const top = Math.min((m.from - 1) * step, Math.max(0, height - h));
          return (
            <Tip content={`${KIND_LABEL[m.kind]} · L${m.from}${m.to > m.from ? `-${m.to}` : ''}`}>
              <button
                key={i}
                onClick={() => onJump(m.from)}
                className={`pointer-events-auto absolute right-0 w-full cursor-pointer rounded-sm opacity-60 transition-opacity hover:opacity-100 ${
                  m.kind === 'add' ? 'bg-ok' : m.kind === 'mod' ? 'bg-warn' : 'bg-err'
                }`}
                style={{ top, height: h }}
              />
            </Tip>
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
    <div className={`flex items-center gap-3 border-t border-line bg-bg-panel px-3 py-[3px] font-mono text-[10.5px] text-ink-faint ${className ?? ''}`}>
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
        className={`w-[320px] rounded-modal border border-line bg-bg px-5 pb-4 pt-4 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="text-sm font-semibold">{t('fpUnsavedTitle')}</div>
        <div className="mt-2 text-[12px] leading-5 text-ink-soft">
          {t(variant === 'close' ? 'fpUnsavedHint' : 'fpUnsavedExitHint', { name: fileName })}
        </div>
        <div className="mt-4 flex items-center justify-end gap-2">
          <button onClick={onCancel} disabled={saving} className="rounded-full px-3.5 py-1.5 text-ui text-ink-soft hover:bg-bg-hover disabled:opacity-40">
            {t('cancel')}
          </button>
          <button onClick={onDiscard} disabled={saving} className="rounded-full px-3.5 py-1.5 text-ui text-err hover:bg-err/10 disabled:opacity-40">
            {t(variant === 'close' ? 'fpDiscardClose' : 'fpDiscardExit')}
          </button>
          <button
            onClick={onSaveConfirm}
            disabled={saving}
            className="flex items-center gap-1.5 rounded-full bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
          >
            {saving && <BrandSpinner size={12} color="#fff" />}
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

function SandboxedHtmlPreview({ text, path }: { text: string; path: string }): JSX.Element {
  const t = useT();
  const [url, setUrl] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const idRef = useRef<string | null>(null);
  if (idRef.current === null) idRef.current = createHtmlPreviewId();
  const revisionRef = useRef(0);
  useEffect(() => {
    const id = idRef.current;
    if (!id) return;
    const publish = window.cyberslots.htmlPreviewPublish;
    if (typeof publish !== 'function') {
      setError(t('htmlPreviewUnsupported'));
      return;
    }
    const revision = ++revisionRef.current;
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
      title={path}
      src={url}
      sandbox="allow-scripts"
      referrerPolicy="no-referrer"
      className="h-full w-full border-0 bg-white"
    />
  );
}
