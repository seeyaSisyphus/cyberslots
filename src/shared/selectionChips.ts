/**
 * selectionChips — 选区/批注魔法贴的判定、标签与标记构建唯一真源（纯函数，零平台依赖）。
 *
 * 三类选区（代码选区 / 终端选区 / 页面批注）在消息正文中以 `名+副标签(出处)` 字面量
 * 存在（桌面 ChipInput 序列化格式），selections 结构随消息另存；渲染端按已知
 * selections 把标记原位切回胶囊。本模块供：
 *  - 桌面渲染层（chipMarkers.splitChipMarkers 的 sel/ann 标记构建、SelectionViewerModal）；
 *  - 主进程远程投影（settingsProjection：marker 预计算给手机端做切分锚点）；
 *  - 手机端（气泡胶囊渲染与快照查看）。
 * 严禁在任一端再抄一份判定/标签/标记逻辑（跨端共享纯逻辑单实现契约）。
 */

import type { AnnotationSelection, ChatSelection, CodeSelection, TerminalSelection } from './types';

/** 单个选区注入内容的字符上限（Claude Code maxSelectionLength 同款）。 */
export const MAX_SELECTION_CHARS = 2000;

/** 终端选区判别：没有文件路径/行号，用 termId 字段区分。 */
export function isTerminalSelection(sel: ChatSelection): sel is TerminalSelection {
  return 'termId' in sel;
}
/** 文件选区判别：携带 path + 行号范围（终端/批注选区都没有 startLine）。 */
export function isCodeSelection(sel: ChatSelection): sel is CodeSelection {
  return 'path' in sel && 'startLine' in sel;
}
/** 浏览器批注引用判别：kind 字段唯一标识（发送时走附件+定位信息序列化）。 */
export function isAnnotationSelection(sel: ChatSelection): sel is AnnotationSelection {
  return 'kind' in sel && sel.kind === 'annotation';
}

/** 卡片上的行号标签：单行 `#L460`，跨行 `#L460-467`。 */
export function selectionRangeLabel(sel: Pick<CodeSelection, 'startLine' | 'endLine'>): string {
  return sel.endLine > sel.startLine ? `#L${sel.startLine}-${sel.endLine}` : `#L${sel.startLine}`;
}

/** 选区覆盖的行数（终端选区按快照换行数计）。 */
export function selectionLineCount(sel: ChatSelection): number {
  if (isTerminalSelection(sel)) {
    const lines = sel.text.replace(/\r\n/g, '\n').replace(/\n+$/, '').split('\n');
    return lines.length || 1;
  }
  if (isAnnotationSelection(sel)) return 1;
  return sel.endLine - sel.startLine + 1;
}

/** 选区/批注标记构建所需的两条 i18n 文案（各端字典自行提供，参数化注入）。 */
export type SelectionChipLabelT = (key: 'selLineCount' | 'annChipLabel', params: Record<string, string | number>) => string;

/** 选区胶囊的结构化视图（气泡渲染与服务端投影共用形状）。 */
export interface SelectionChipRef {
  id: string;
  kind: 'code' | 'terminal' | 'annotation';
  /** 序列化进正文的完整标记字面量（切分锚点；与桌面 ChipInput 逐字节一致）。 */
  marker: string;
  /** 胶囊主标签（文件名 / 终端名 / 批注文案）。 */
  name: string;
  /** 胶囊副标签（`#L1-10` / `N 行`，终端款前导空格已并入）；批注无。 */
  rangeLabel?: string;
  /** 出处：code=文件绝对路径；terminal=cwd；annotation=页面 url。 */
  path: string;
}

/**
 * 构建选区/批注的魔法贴标记与胶囊视图：
 *  - 代码选区：`fileName#L起-止(path)`
 *  - 终端选区：`fileName N 行(cwd)`（N 行经 selectionLineCount 由快照算出）
 *  - 页面批注：`批注文案(url)`（文案由 t('annChipLabel') 给出，含 instruction）
 * 与桌面 chipMarkers.splitChipMarkers 的 sel/ann 标记构建逐字节一致。
 */
export function selectionChipMarker(sel: ChatSelection, t: SelectionChipLabelT): SelectionChipRef {
  if (isAnnotationSelection(sel)) {
    const name = t('annChipLabel', { text: sel.instruction });
    return { id: sel.id, kind: 'annotation', marker: `${name}(${sel.url})`, name, path: sel.url };
  }
  if (isTerminalSelection(sel)) {
    const rangeLabel = ` ${t('selLineCount', { n: selectionLineCount(sel) })}`;
    return { id: sel.id, kind: 'terminal', marker: `${sel.fileName}${rangeLabel}(${sel.cwd})`, name: sel.fileName, rangeLabel, path: sel.cwd };
  }
  const rangeLabel = selectionRangeLabel(sel);
  return { id: sel.id, kind: 'code', marker: `${sel.fileName}${rangeLabel}(${sel.path})`, name: sel.fileName, rangeLabel, path: sel.path };
}

/** 浏览器批注序列化：请求/定位/组件上下文结构化注入，截图附件走 attachments 通道。
 *  桌面发送序列化与快照查看复制、手机端批注查看共用同一格式。 */
export function serializeAnnotationSelection(sel: AnnotationSelection): string {
  const lines = ['<browser-annotation>', `Request: ${sel.instruction}`];
  if (sel.selector) lines.push(`Target: ${sel.selector}`);
  if (sel.componentPath) lines.push(`Component: ${sel.componentPath}`);
  if (sel.componentSource) lines.push(`Source: ${sel.componentSource}`);
  lines.push(`Page: ${sel.url}`);
  if (sel.box) {
    lines.push(`Box: ${Math.round(sel.box.x)},${Math.round(sel.box.y)} ${Math.round(sel.box.width)}×${Math.round(sel.box.height)} (CSS px)`);
  }
  lines.push('</browser-annotation>');
  return lines.join('\n');
}
