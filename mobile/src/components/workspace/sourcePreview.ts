/**
 * sourcePreview — 移动端只读代码预览的高亮/行号/git gutter 纯函数层。
 * 与桌面 FilePreview 的 NumberedSource 同口径：
 *  - highlight.js 整块高亮后按行切分（跨行 token 每行自平衡，行数不符回退纯文本）；
 *  - CRLF/CR/LF 行尾归一化在 diffRows.splitLines 内完成；
 *  - git gutter 的 add/mod/del 判定复用 diffRows.computeLineDiff。
 */

import hljs from 'highlight.js/lib/common';

import { computeLineDiff, DIFF_MAX_LINES, EMPTY_LINE_DIFF, type LineDiff } from './diffRows';

/** ext → highlight.js language id（与桌面 FilePreview LANG_BY_EXT 同表）。 */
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

/** 手机端比桌面更保守：超过该规模跳过 hljs（避免 512KB JSON 卡住主线程）。 */
export const MOBILE_HLJS_MAX_CHARS = 240_000;
export const MOBILE_HLJS_MAX_LINES = 8000;
const HLJS_AUTO_MAX_CHARS = 60_000;

export function escapeHtml(s: string): string {
  return s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : c === '>' ? '&gt;' : c));
}

/**
 * 把整块 highlight.js 输出切分为「每行一段、标签自平衡」的 HTML 行段：
 * 行末补全所有尚开着的标签、行首重新打开同一组标签。与桌面 FilePreview
 * splitHighlightLines 相同实现（换行必须作为独立 segment 匹配）。
 */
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
  // 文件以 \n 结尾时 cur 为空串也要 push，保证与 text.split('\n') 行数对齐。
  out.push(cur + closeAll());
  return out;
}

/** 视觉列数：tab 折 2 列；控制横向滚动宽度时避免把 tab 当成单字符。 */
export function visualCols(s: string): number {
  let col = 0;
  for (const c of s) {
    if (c === '\t') col += 2 - (col % 2);
    else col += 1;
  }
  return col;
}

export interface HighlightedSource {
  lines: string[];
  html: string[];
  highlighted: boolean;
}

/** 返回源行数组与逐行 HTML。未知语言只对小文件自动探测；任何异常/行数不符回退纯文本。 */
export function buildHighlightedSource(text: string, ext: string): HighlightedSource {
  const lines = text.split('\n');
  if (text.length > MOBILE_HLJS_MAX_CHARS || lines.length > MOBILE_HLJS_MAX_LINES) {
    return { lines, html: lines.map(escapeHtml), highlighted: false };
  }
  const lang = LANG_BY_EXT[ext] ?? ext;
  let out: string[] | undefined;
  try {
    if (lang && hljs.getLanguage(lang)) {
      out = splitHighlightLines(hljs.highlight(text, { language: lang }).value);
    } else if (text.length < HLJS_AUTO_MAX_CHARS) {
      out = splitHighlightLines(hljs.highlightAuto(text).value);
    }
  } catch {
    /* fall through */
  }
  if (out && out.length === lines.length) return { lines, html: out, highlighted: true };
  return { lines, html: lines.map(escapeHtml), highlighted: false };
}

export type PreviewLineKind = 'add' | 'mod' | 'del';

/** 单行 gutter 状态（源码预览与编辑态共用）。gitBase 缺状态/base 为空时
 *  返回空（与桌面口径一致：非 git 或新增/未跟踪文件不做逐行对比）。 */
export function previewLineDiff(gitBase: { base: string | null; status: string } | null, current: string): LineDiff {
  if (!gitBase || !gitBase.status || gitBase.base == null) return EMPTY_LINE_DIFF;
  if (current.length > MOBILE_HLJS_MAX_CHARS || current.split('\n').length > DIFF_MAX_LINES) return EMPTY_LINE_DIFF;
  return computeLineDiff(gitBase.base, current);
}

export function gutterKind(lineDiff: LineDiff, lineNo: number): PreviewLineKind | undefined {
  if (lineDiff.rows.has(lineNo)) return lineDiff.rows.get(lineNo) === 'mod' ? 'mod' : 'add';
  if (lineDiff.dels.has(lineNo)) return 'del';
  return undefined;
}

export function formatFileSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 二进制标记与行数保护共用：避免把超大文本整段塞进 computeLineDiff。 */
export function isProbablyBinary(text: string): boolean {
  return text.slice(0, 8192).includes('\0');
}
