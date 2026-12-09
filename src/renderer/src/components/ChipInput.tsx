/**
 * ChipInput — contenteditable 输入框，支持行内「文件引用胶囊」。
 *
 * 为什么不用 <textarea>：需求是「输入框里显示成彩色 chip，但 Ctrl+C /
 * 发送时序列化为纯文本 `文件名(路径)`」。textarea 是纯文本控件无法内嵌
 * 带样式的节点，故用 contenteditable + 自定义序列化/复制拦截。
 *
 * 设计约束（保持与 Composer 现有 text 字符串模型兼容）：
 * - value 是「排除胶囊后的纯文本」；选区胶囊由 Composer 的 selections
 *   store 单独跟踪，文件/文件夹胶囊由 onFileChipsChange 回报给父组件、
 *   同步进 attachments —— 发送/排队/草稿/回退都以附件列表为准，避免
 *   chip 被序列化跳过而丢失。
 * - chip 只由 insertSelectionChip / insertAnnotationChip / insertFileChip 以命令式插入，绝不从
 *   字符串反解析回 chip —— value 外部变更（清空 / 普通回填）只作纯文本
 *   渲染，并把当前存活的文件胶囊重新插回末尾（不丢失文件引用）；回退/
 *   队列编辑这类需要还原发送前位置的场景走 setSegments 原位重建。
 * - onCopy 拦截：按选区片段序列化为 `名(路径)` 写入剪贴板 text/plain；
 *   同时附带 text/html 副本（胶囊节点带 data-chip 数据集），粘贴回输入框
 *   时据此把胶囊结构化还原（纯文本里「正文与文件名」无边界，无法可靠回解）。
 * - onPaste 图片交父组件处理；含 data-chip 的应用内 HTML → 还原胶囊；
 *   「复制提问」容器（data-cyberslots-copy，带图 + 胶囊 + 选区快照）→
 *   图片转附件 + 快照回注册 + 文本/胶囊一并还原；其余强制纯文本粘贴（去格式）。
 */

import { forwardRef, useEffect, useImperativeHandle, useRef } from 'react';
import type { AnnotationSelection, ChatSelection } from '@shared/types';
import {
  formatSessionLinkChipScopeTag,
  type SessionLinkDraftItem,
  type SessionLinkReadScope,
} from '@shared/sessionLink';
import { makeSessionLinkMarker, SESSION_LINK_MODE_SVG_ELEMENTS } from '@shared/sessionLinkChips';

import { dataUrlToBlob, type ChipSegment, type ChipDraftSnapshot } from '../chipMarkers';
import { translate } from '../i18n';
import { buildBrandLogoNode } from './fileBrandLogos';

export interface ChipInputHandle {
  focus(): void;
  /** 聚焦并恢复光标落点：优先保留框内实时选区，否则恢复最近一次用户落点，从未落点则落到文末（契约 172）。 */
  focusRestoringCaret(): void;
  /** 收缩态下内容真实高度是否超过给定像素阈值（用于判定软折行快捷放大入口）。 */
  isScrollOverflowing(thresholdPx: number): boolean;
  /** 在当前光标处插入代码选区引用胶囊（显示 `文件名 #L起-止`，序列化为 `名#L…(路径)`）。 */
  insertSelectionChip(sel: { id: string; fileName: string; rangeLabel: string; path: string }): void;
    /** 在当前光标处插入页面批注引用胶囊（🔖 前缀 + i18n 名称，序列化为 `名称(url)`）。 */
    insertAnnotationChip(sel: AnnotationSelection, name: string): void;
  /** 在当前光标处插入文件/文件夹引用胶囊（显示文件名，序列化为 `名(路径)`）。
   *  silent=true 时不触发 emit（恢复草稿/回退时用，父组件已同步 attachments）。 */
  insertFileChip(name: string, path: string, dir?: boolean, silent?: boolean): void;
  /** 按「魔法贴标记切分」结果整体还原输入框内容（回退/队列编辑回填用）：
   *  文本与胶囊按 segment 顺序重建，文件/选区胶囊位置与发送前一致；
   *  完成后 emit 一次，父组件的 value / attachments / selections 同步为还原态。 */
  setSegments(segments: ChipSegment[], preserveWhitespace?: boolean): void;
  getDraftSnapshot(): ChipDraftSnapshot;
  /** 整体替换为纯文本并把光标移到末尾（斜线命令菜单插入触发词）。 */
  setPlainText(v: string): void;
  /** 就地剥离开头匹配已派发文本的前导纯文本节点，不动任何选区/文件/对话胶囊 DOM。 */
  trimLeadingPlainText(prefix: string): boolean;
  /** 静默/同步清理指定已提交的 DOM 胶囊（链接 / 文件 / 选区），保留其余并发编辑胶囊。 */
  removeSubmittedChips(
    filter: {
      linkIds?: ReadonlySet<string>;
      filePaths?: ReadonlySet<string>;
      selectionIds?: ReadonlySet<string>;
    },
    silent?: boolean,
  ): boolean;
  /** 在当前光标或记忆落点（无落点则在文末）插入文本，供 shortcuts 打字即聚焦使用。 */
  insertTextAtCaret(s: string): void;
  /** 将光标恢复到「排除胶囊文本」坐标系下的指定文本偏移并聚焦（跨宿主交接用）。 */
  restoreCaretAtOffset(offset: number): void;
  /** 光标（实时选区，退化到记忆的最后落点）在「排除胶囊文本」的纯文本坐标系
   *  中的偏移 —— 与父组件 value / getSerializedText 同一坐标系，供「放大输入框」
   *  把落点带过去；框内既无实时选区又无记忆落点 → null。纯读取，不动用户选区。 */
  caretTextOffset(): number | null;
  /** @ 补全上下文：当前光标所在文本节点里，距光标最近的未闭合 @query；
   *  query 不含 @（可为空串）。无选区/无文本节点/光标前无 @ 返回 null。 */
  atMentionQuery(): { query: string } | null;
  /** 把光标前的 @query 整体替换为纯文本（目录候选用于继续深入路径）。 */
  completeAtMentionText(replacement: string): boolean;
  /** 把光标前的 @query 替换为文件/文件夹引用胶囊（文件候选）。 */
  completeAtMentionFile(name: string, path: string, dir?: boolean): boolean;
  /** @@ 对话补全上下文：距光标最近的未闭合 @@query（优先于单 @）。 */
  atSessionQuery(): { query: string } | null;
  /** 把光标前的 @@query 替换为对话引用/委派胶囊。 */
  completeAtMentionSession(item: SessionLinkDraftItem): boolean;
  /** 在当前光标处插入对话引用/委派胶囊（拖拽 / 看板联动插入用）。 */
  insertSessionLinkChip(item: SessionLinkDraftItem, silent?: boolean): void;
  /** 就地同步更新已有对话胶囊 DOM（读/派切换等）。 */
  updateSessionLinkChip(item: SessionLinkDraftItem, silent?: boolean): void;
  /** 从 DOM 移除指定 id 的对话胶囊（silent=true 时不触发 emit，供 store 同步防回删）。 */
  removeSessionLinkChip(linkId: string, silent?: boolean): void;
  /** 含胶囊的完整序列化文本（chip → `名(路径)`）——发送时取此值作 msg.text，
   *  供 UserBubble 按 `name(path)` 解析回行内 chip 渲染。 */
  getSerializedText(): string;
}

interface Props {
  value: string;
  onChange: (v: string) => void;
  /** 同步缓存有序草稿；仅写父组件 ref，不触发受控 value 回写。 */
  onDraftSnapshot?: (snapshot: ChipDraftSnapshot) => void;
  onKeyDown?: (e: React.KeyboardEvent<HTMLDivElement>) => void;
  /** 处理粘贴的图片项；返回 true 表示已消费（阻止默认粘贴）。 */
  onImagePaste?: (items: DataTransferItem[]) => boolean;
  /** 编辑导致选区胶囊增减后回报当前存活的选区 id（Composer 据此同步删除 store 快照）。 */
  onSelChipsChange?: (ids: string[]) => void;
  /** 编辑导致文件/文件夹胶囊增减后回报当前存活清单（Composer 据此同步 attachments）。 */
  onFileChipsChange?: (refs: Array<{ name: string; path: string; dir: boolean }>) => void;
  /** 粘贴「复制提问」时携带的选区快照（跨会话还原：Composer 回注册目标 store）。 */
  onSelectionsPaste?: (sels: ChatSelection[]) => void;
  /** 全选（或输入框无文本只有图片）→ 复制/剪切：图片缩略图在 editable 之外，
   *  由本组件判定「全选」后交父组件异步写剪贴板（text/plain + text/html 可还原
   *  容器 + 单图原生位图）。text 为含胶囊的序列化文本，html 为选区克隆片段。 */
  onFullCopyCut?: (
    e: React.ClipboardEvent<HTMLDivElement>,
    opts: { text: string; html: string; selids: string[]; cut: boolean },
  ) => void;
  /** 点击选区胶囊时回调其 selId（Composer 据此展开快照预览）。 */
  onSelectionClick?: (selId: string) => void;
  /** 点击文件胶囊时回调其路径（Composer 据此在右侧 dock 打开预览；目录胶囊不触发）。 */
  onFileClick?: (path: string) => void;
  /** 编辑导致对话链接胶囊增减后回报当前存活的 linkId（Composer 据此同步 drafts）。 */
  onSessionLinksChange?: (ids: string[]) => void;
  /** 点击对话链接胶囊时回调其 linkId（Composer 据此在胶囊旁打开设置 Popover）。 */
  onSessionLinkClick?: (linkId: string) => void;
  /** 粘贴含 data-slid 的对话链接胶囊时，交由父级校验资格并回注册进 store；返回 null 时退化为纯文本。 */
  onSessionLinkPaste?: (pasted: {
    id: string;
    targetSessionId: string;
    targetTitle: string;
    mode: 'read' | 'dispatch';
  }) => SessionLinkDraftItem | null;
  placeholder?: string;
  className?: string;
  /** 只读态（已归档会话）：禁止编辑/粘贴/插入芯片，保留文本选择与复制。 */
  disabled?: boolean;
  /** 光标/选区在输入框内移动时通知上层同步 @@ / @ 补全上下文。 */
  onSelectionChange?: () => void;
}

/** DOM → 纯文本：chip → `名(路径)`，<br> → 换行，其余取文本。 */
function serialize(root: Node, includeChipText = true, segments?: ChipSegment[]): string {
  let out = '';
  for (const child of Array.from(root.childNodes)) {
    if (child.nodeType === Node.TEXT_NODE) {
      // emit 模式下 nbsp 折成单空格（chip 插的空位），保留其它字符原样。
      const t = child.textContent ?? '';
      if (t) segments?.push({ type: 'text', text: t });
      out += includeChipText ? t : t.replace(/\u00A0/g, ' ');
    } else if (child instanceof HTMLElement) {
      if (child.dataset.chip) {
        if (child.dataset.slid) {
          const id = child.dataset.slid;
          if (includeChipText) out += makeSessionLinkMarker(id);
          if (segments) {
            segments.push({
              type: 'sessionLink',
              id,
              targetSessionId: child.dataset.sltarget ?? '',
              title: child.dataset.name ?? child.dataset.sltarget ?? '',
              mode: child.dataset.slmode === 'dispatch' ? 'dispatch' : 'read',
            });
          }
          continue;
        }
        // chip 节点序列化为 `name(path)` 文本，UserBubble 据此解析回行内 chip 渲染。
        if (includeChipText) out += `${child.dataset.name}(${child.dataset.path})`;
        if (segments) {
          const name = child.dataset.name ?? '';
          const path = child.dataset.path ?? '';
          if (child.dataset.annid) {
            segments.push({ type: 'ann', id: child.dataset.annid, name, path });
          } else if (child.dataset.selid) {
            const rangeLabel = child.querySelector('.oc-sel-range')?.textContent ?? '';
            segments.push({ type: 'sel', id: child.dataset.selid, path, rangeLabel,
              name: rangeLabel && name.endsWith(rangeLabel) ? name.slice(0, -rangeLabel.length) : name });
          } else {
            segments.push({ type: 'file', name, path, dir: child.dataset.dir === '1' });
          }
        }
      } else if (child.tagName === 'BR') {
        out += '\n';
        segments?.push({ type: 'text', text: '\n' });
      } else if (child.tagName === 'DIV') {
        // Chromium 锅倒尔用 <div> 包住换行块。
        if (out && !out.endsWith('\n')) {
          out += '\n';
          segments?.push({ type: 'text', text: '\n' });
        }
        out += serialize(child, includeChipText, segments);
      } else {
        out += serialize(child, includeChipText, segments);
      }
    }
  }
  return out;
}

/** 是否选中了整个输入框内容（Ctrl+A 语义）。图片缩略图在 editable 之外的
 *  独立卡片行，无法被文本选择覆盖，故判定「全选」以把图片一并纳入复制/剪切。
 *
 *  不能直接比较 `el.textContent` 与 `sel.toString()`：
 *  1. `<br>` 与 `<div>` 换行在 `sel.toString()` 中产生 `\n`，在 `textContent` 中缺失；
 *  2. `.oc-file-chip` 带 `user-select: none`，真实 Chromium 的 `sel.toString()` 会跳过
 *     胶囊文字，而 `range.cloneContents()` 会完整保留胶囊节点。
 *
 *  统一用 `serialize(root, true)` 对 `el` 与选区克隆片段按同一口径归一化（换行 + 胶囊
 *  + nbsp 折叠成空格再 trim，容忍 Chromium 末尾哨兵 `<br>`/空 `<div>`）。 */
export function isFullSelection(el: HTMLElement, sel: Selection): boolean {
  if (sel.isCollapsed || sel.rangeCount === 0) return false;
  const range = sel.getRangeAt(0);
  if (!el.contains(range.commonAncestorContainer)) return false;
  const norm = (s: string): string => s.replace(/\u00A0/g, ' ').trim();
  const full = norm(serialize(el, true));
  if (!full) return false;
  const holder = document.createElement('div');
  holder.appendChild(range.cloneContents());
  return norm(serialize(holder, true)) === full;
}

/** 按文件名派生品牌 logo（.vue/.tsx 等）注入胶囊首格，并挂 oc-logo 类关掉
 *  默认 ::before 的 `</>` 前缀；未命中不动。logo 盒几何复用文件夹胶囊的
 *  实测口径（见 index.css `.oc-file-chip .oc-chip-logo`）。 */
function applyBrandLogo(chip: HTMLElement, name: string): void {
  const logo = buildBrandLogoNode(name);
  if (!logo) return;
  chip.classList.add('oc-logo');
  chip.insertBefore(logo, chip.firstChild);
}

/** 创建文件/文件夹引用胶囊（与 insertFileChip 同款 DOM 契约）。 */
function createFileChipElement(name: string, path: string, dir?: boolean): HTMLElement {
  const chip = document.createElement('span');
  chip.dataset.chip = '1';
  chip.dataset.filepath = path;
  chip.dataset.name = name;
  chip.dataset.path = path;
  if (dir) chip.dataset.dir = '1';
  chip.contentEditable = 'false';
  chip.className = 'oc-file-chip';
  // 文件胶囊可点击 → 右侧 dock 文件预览（与气泡 FileChip 同链路，非 work 会话静默无动作）；目录胶囊保持纯展示。
  if (!dir) {
    applyBrandLogo(chip, name);
    chip.classList.add('cursor-pointer');
    chip.title = `${path}${translate('chipPreviewHint')}`;
  } else {
    chip.title = path;
  }
  chip.appendChild(document.createTextNode(name));
  return chip;
}

/** 创建选区引用胶囊（与 insertSelectionChip 同款 DOM 契约）。 */
function createSelectionChipElement(id: string, name: string, rangeLabel: string, path: string): HTMLElement {
  const chip = document.createElement('span');
  chip.dataset.chip = '1';
  chip.dataset.name = `${name}${rangeLabel}`;
  chip.dataset.path = path;
  chip.dataset.selid = id;
  chip.contentEditable = 'false';
  chip.className = 'oc-file-chip oc-sel-chip cursor-pointer';
  chip.title = `${path} ${rangeLabel}${translate('chipSnapshotHint')}`;
  // 选区引用的也是文件——品牌 logo 与文件胶囊同源（按路径 basename 派生，
  // 未命中保持默认 `</>`）。
  applyBrandLogo(chip, path.split(/[\\/]/).pop() ?? path);
  const nameEl = document.createElement('span');
  nameEl.textContent = name;
  const rangeEl = document.createElement('span');
  rangeEl.className = 'oc-sel-range';
  rangeEl.textContent = rangeLabel;
  chip.append(nameEl, rangeEl);
  return chip;
}

/** 创建页面批注引用胶囊（与 insertAnnotationChip 同款 DOM 契约）。 */
function createAnnotationChipElement(id: string, name: string, path: string): HTMLElement {
  const chip = document.createElement('span');
  chip.dataset.chip = '1';
  chip.dataset.name = name;
  chip.dataset.path = path;
  chip.dataset.annid = id;
  chip.contentEditable = 'false';
  chip.className = 'oc-file-chip oc-ann-chip cursor-pointer';
  chip.title = `${name} — ${path}`;
  const iconEl = document.createElement('span');
  iconEl.textContent = '🔖';
  const nameEl = document.createElement('span');
  nameEl.textContent = name;
  chip.append(iconEl, document.createTextNode('\u00A0'), nameEl);
  return chip;
}

function createSessionLinkIconElement(mode: 'read' | 'dispatch'): HTMLElement {
  const NS = 'http://www.w3.org/2000/svg';
  const iconEl = document.createElement('span');
  iconEl.className = 'oc-sl-icon';
  iconEl.setAttribute('aria-hidden', 'true');
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  for (const spec of SESSION_LINK_MODE_SVG_ELEMENTS[mode]) {
    const child = document.createElementNS(NS, spec.tag);
    for (const [k, v] of Object.entries(spec.attrs)) child.setAttribute(k, v);
    svg.appendChild(child);
  }
  iconEl.appendChild(svg);
  return iconEl;
}

type SessionLinkChipRenderItem = {
  id: string;
  targetSessionId: string;
  targetTitle?: string;
  mode: 'read' | 'dispatch';
  readScope?: SessionLinkReadScope;
  turnIds?: string[];
  turnIndices?: number[];
  includeSourceContext?: boolean;
  scopeTag?: string;
};

function computeSessionLinkChipScopeTag(item: SessionLinkChipRenderItem): string {
  if (typeof item.scopeTag === 'string') return item.scopeTag;
  if (!item.readScope) return '';
  return (
    formatSessionLinkChipScopeTag(
      {
        mode: item.mode,
        readScope: item.readScope,
        turnIds: item.turnIds,
        turnIndices: item.turnIndices,
        includeSourceContext: item.includeSourceContext,
      },
      {
        lastTurn: translate('sessionLinkScopeShortLastTurn'),
        recent3: translate('sessionLinkScopeShortRecent3'),
        recent6: translate('sessionLinkScopeShortRecent6'),
        full: translate('sessionLinkScopeShortFull'),
        turns: translate('sessionLinkScopeShortTurns'),
        sourcePrefix: translate('sessionLinkChipSourcePrefix'),
      },
    ) ?? ''
  );
}

function renderSessionLinkChipContents(chip: HTMLElement, item: SessionLinkChipRenderItem): boolean {
  const title = item.targetTitle || item.targetSessionId;
  const scopeTag = computeSessionLinkChipScopeTag(item);
  if (
    chip.dataset.slid === item.id &&
    chip.dataset.sltarget === item.targetSessionId &&
    chip.dataset.slmode === item.mode &&
    chip.dataset.name === title &&
    (chip.dataset.slscope ?? '') === scopeTag &&
    chip.childElementCount > 0
  ) {
    return false;
  }
  chip.dataset.chip = '1';
  chip.dataset.slid = item.id;
  chip.dataset.linkId = item.id;
  chip.dataset.sltarget = item.targetSessionId;
  chip.dataset.slmode = item.mode;
  chip.dataset.slscope = scopeTag;
  chip.dataset.name = title;
  chip.dataset.path = item.targetSessionId;
  chip.contentEditable = 'false';
  chip.removeAttribute('title');
  chip.className = `oc-file-chip oc-sl-chip cursor-pointer ${item.mode === 'dispatch' ? 'oc-sl-dispatch' : 'oc-sl-read'}`;
  chip.textContent = '';
  const iconEl = createSessionLinkIconElement(item.mode);
  const nameEl = document.createElement('span');
  nameEl.textContent = title;
  chip.append(iconEl, nameEl);
  if (scopeTag) {
    const scopeEl = document.createElement('span');
    scopeEl.className = 'oc-sl-scope';
    scopeEl.textContent = scopeTag;
    chip.append(scopeEl);
  }
  return true;
}

/** 创建对话引用/委派胶囊（零原生 title 属性；Anchor 通过 `data-link-id`）。 */
function createSessionLinkChipElement(item: SessionLinkChipRenderItem): HTMLElement {
  const chip = document.createElement('span');
  renderSessionLinkChipContents(chip, item);
  return chip;
}

/** 提取 `@` 或 `@@` 未闭合触发词；单 `@` 主动避让 `@@` 避免冲突。 */
function findAtTriggerQuery(data: string, offset: number, trigger: '@' | '@@'): { start: number; query: string } | null {
  if (trigger === '@@') {
    const start = offset >= 2 ? data.lastIndexOf('@@', offset - 2) : -1;
    if (start < 0) return null;
    const query = data.slice(start + 2, offset);
    if (/[\s]/.test(query)) return null;
    return { start, query };
  }
  const start = offset >= 1 ? data.lastIndexOf('@', offset - 1) : -1;
  if (start < 0) return null;
  if (start > 0 && data[start - 1] === '@') return null;
  if (data[start + 1] === '@') return null;
  const query = data.slice(start + 1, offset);
  if (/[\s]/.test(query)) return null;
  return { start, query };
}

/**
 * 把纯文本落进 contenteditable 的当前插入点。
 *
 * 为什么不再一律用 `execCommand('insertText')`：Chromium 对每个 `\n` 都要新建一个
 * 块级元素并重排，耗时随行数**超线性**（2026-09-29 真实 Chromium 实测：1.0k 行
 * 1.6s、2.0k 行 6.3s、4.0k 行 26.9s、13.6k 行 317s —— 每翻倍约 ×4，即 O(n²)），
 * 粘贴大段代码/日志会整窗假死约 14s。它还**不忠实**：行首空格被改写成 nbsp、
 * 末尾凭空多出一个换行（16 例语料中 5 例与剪贴板原文不符，见
 * `probes/_chip-paste/`）。
 *
 * 走 `insertHTML` 则快 100~2000 倍、逐字节保真，**且同样进原生撤销栈**
 * （实测撤销可把整段粘贴与之前的输入分离）。代价是需自行把文本转义成 HTML
 * 并按行拼 `<br>`（输入框是 `white-space: pre-wrap`，`<br>` 即换行）。
 *
 * 空串必须短路：`insertHTML('')` 会插入一个多余换行（实测），`insertText('')`
 * 才是无操作。无换行的短文本仍走原生通道，行为与历史完全一致。
 *
 * 导出供单测锁「通道选择与载荷形状」（同 `isFullSelection` 的惯例）。
 */
export function insertPlainText(text: string): void {
  if (!text) return;
  if (text.indexOf('\n') < 0) {
    document.execCommand('insertText', false, text);
    return;
  }
  const html = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'))
    .join('<br>');
  if (!document.execCommand('insertHTML', false, html)) {
    // 命令不可用（异常环境）→ 退回原生通道，宁可慢也不丢内容。
    document.execCommand('insertText', false, text);
  }
}

const ChipInput = forwardRef<ChipInputHandle, Props>(function ChipInput(
  { value, onChange, onDraftSnapshot, onKeyDown, onImagePaste, onSelChipsChange, onFileChipsChange, onSelectionsPaste, onFullCopyCut, onSelectionClick, onFileClick, onSessionLinksChange, onSessionLinkClick, onSessionLinkPaste, placeholder, className, disabled, onSelectionChange },
  ref,
) {
  const elRef = useRef<HTMLDivElement>(null);
  const onSessionLinkPasteRef = useRef(onSessionLinkPaste);
  onSessionLinkPasteRef.current = onSessionLinkPaste;
  const onSelectionChangeRef = useRef(onSelectionChange);
  onSelectionChangeRef.current = onSelectionChange;

  const readDraftSnapshot = (): ChipDraftSnapshot => {
    const segments: ChipSegment[] = [];
    const text = elRef.current ? serialize(elRef.current, false, segments) : '';
    return { text, segments };
  };
  const captureDraft = (): void => { onDraftSnapshot?.(readDraftSnapshot()); };

  const syncEmpty = (): void => {
    const el = elRef.current;
    if (el) el.dataset.empty = el.textContent || el.querySelector('[data-chip]') ? 'false' : 'true';
  };

  /** 序列化 + 空态 + 选区胶囊存活名单一次性同步给父组件。
   *  onChange 拿到的 value 排除胶囊文本（chip 数据走 onFileChipsChange 独立通道），
   *  避免 value 混入 `name(path)` 导致草稿回填时与胶囊 DOM 双重显示。 */
  const emit = (): void => {
    const el = elRef.current;
    if (!el) return;
    const snapshot = readDraftSnapshot();
    onDraftSnapshot?.(snapshot);
    onChange(snapshot.text);
    syncEmpty();
    onSelChipsChange?.(
        Array.from(el.querySelectorAll<HTMLElement>('[data-selid],[data-annid]')).map(
          (n) => n.dataset.selid ?? n.dataset.annid ?? '',
        ),
      );
    onFileChipsChange?.(
      Array.from(el.querySelectorAll<HTMLElement>('[data-filepath]')).map((n) => ({
        name: n.dataset.name ?? '',
        path: n.dataset.path ?? '',
        dir: n.dataset.dir === '1',
      })),
    );
    onSessionLinksChange?.(
      Array.from(el.querySelectorAll<HTMLElement>('[data-slid]'))
        .map((n) => n.dataset.slid ?? '')
        .filter(Boolean),
    );
  };

  // 记住输入框内最后的光标位置：焦点移去文件预览等外部区域后，
  // 「添加到对话」仍能回插到原光标处（而非永远追加到末尾）。
  const lastRange = useRef<Range | null>(null);
  useEffect(() => {
    const remember = (): void => {
      const el = elRef.current;
      const sel = window.getSelection();
      if (el && sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) {
        lastRange.current = sel.getRangeAt(0).cloneRange();
        onSelectionChangeRef.current?.();
      }
    };
    document.addEventListener('selectionchange', remember);
    return () => document.removeEventListener('selectionchange', remember);
  }, []);

  /** 插入点：当前光标在框内 → 用之；否则用记忆的最后光标；再兑底末尾。 */
  const resolveInsertRange = (): Range => {
    const el = elRef.current!;
    const sel = window.getSelection();
    if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) return sel.getRangeAt(0);
    const saved = lastRange.current;
    if (saved && el.contains(saved.startContainer)) return saved.cloneRange();
    const range = document.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    return range;
  };

  /** 把胶囊插到插入点，光标落在胶囊后的空格之后。 */
  const insertChipNode = (chip: HTMLElement, silent = false): void => {
    const el = elRef.current;
    if (!el || disabled) return;
    // 先解析插入点再 focus — focus 可能把光标重置到开头。
    const range = resolveInsertRange();
    el.focus();
    range.deleteContents();
    const space = document.createTextNode('\u00A0');
    range.insertNode(space);
    range.insertNode(chip);
    range.setStartAfter(space);
    range.collapse(true);
    const sel = window.getSelection();
    sel?.removeAllRanges();
    sel?.addRange(range);
    lastRange.current = range.cloneRange();
    if (!silent) emit();
    else {
      syncEmpty();
      captureDraft();
    }
  };

  // 外部 value 变更（清空 / 回填）→ 纯文本渲染并把光标移到末尾；与当前
  // 序列化一致则不动，避免打字/插 chip 过程中被回写清掉光标。
  // 比较口径用 includeChipText=false——emit 不含胶囊文本，value 也不含，
  // 二者同口径比较才不会误触发重写。
  useEffect(() => {
    const el = elRef.current;
    if (!el) return;
    if (serialize(el, false) !== value) {
      // 文件胶囊是独立数据通道：先把存活清单暂存，回填正文后再插回末尾，
      // 避免回退/队列回填/切会话时把行内文件引用清掉。
      const chips = Array.from(el.querySelectorAll<HTMLElement>('[data-filepath]')).map((n) => ({
        name: n.dataset.name ?? '',
        path: n.dataset.path ?? '',
        dir: n.dataset.dir === '1',
      }));
      const slChips = Array.from(el.querySelectorAll<HTMLElement>('[data-slid]')).map((n) => ({
        id: n.dataset.slid ?? '',
        targetSessionId: n.dataset.sltarget ?? '',
        targetTitle: n.dataset.name ?? '',
        mode: (n.dataset.slmode === 'dispatch' ? 'dispatch' : 'read') as 'read' | 'dispatch',
        scopeTag: n.dataset.slscope ?? '',
      }));
      el.textContent = value;
      for (const c of chips) {
        const chip = createFileChipElement(c.name, c.path, c.dir || undefined);
        el.appendChild(chip);
        el.appendChild(document.createTextNode('\u00A0'));
      }
      for (const sc of slChips) {
        if (!sc.id) continue;
        el.appendChild(createSessionLinkChipElement(sc));
        el.appendChild(document.createTextNode('\u00A0'));
      }
      syncEmpty();
      captureDraft();
      // 光标归位只在「输入框自己（或当前没有别的可编辑控件）持有焦点」时做：
      // 侧栏重命名或搜索框等外部编辑控件正持有焦点时，绝不能把文档选区塞进本
      // contenteditable，否则 Chromium 会把选区所在的编辑宿主当作后续按键目标。
      const sel = window.getSelection();
      const active = document.activeElement;
      const otherEditableFocused =
        active instanceof HTMLElement &&
        active !== el &&
        (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable);
      if (otherEditableFocused) {
        if (sel && sel.rangeCount > 0 && el.contains(sel.anchorNode)) sel.removeAllRanges();
      } else {
        const range = document.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel?.removeAllRanges();
        sel?.addRange(range);
      }
    }
  }, [value]);

  const pruneDomChipNodes = (nodes: HTMLElement[], silent?: boolean): boolean => {
    if (!nodes.length) return false;
    for (const n of nodes) {
      const next = n.nextSibling;
      if (next && next.nodeType === Node.TEXT_NODE && next.textContent?.startsWith('\u00A0')) {
        if (next.textContent.length === 1) next.parentNode?.removeChild(next);
        else next.textContent = next.textContent.slice(1);
      }
      n.remove();
    }
    if (!silent) emit();
    else syncEmpty();
    return true;
  };

  useImperativeHandle(ref, () => ({
    focus: () => {
      if (disabled) return;
      elRef.current?.focus();
    },
    focusRestoringCaret: () => {
      const el = elRef.current;
      if (!el || disabled) return;
      const range = resolveInsertRange();
      el.focus();
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      lastRange.current = range.cloneRange();
    },
    isScrollOverflowing: (thresholdPx) => {
      const el = elRef.current;
      return !!el && el.scrollHeight > thresholdPx;
    },
    insertSelectionChip: ({ id, fileName, rangeLabel, path }) => {
      if (disabled) return;
      insertChipNode(createSelectionChipElement(id, fileName, rangeLabel, path));
    },
      insertAnnotationChip: (sel, name) => {
        if (disabled) return;
        insertChipNode(createAnnotationChipElement(sel.id, name, sel.url));
      },
    insertFileChip: (name, path, dir, silent) => {
      const el = elRef.current;
      if (!el || disabled) return;
      // 同路径允许多次插入：一条消息里可在不同位置引用同一文件/文件夹
      // （行内胶囊按 DOM 全量同步，序列化/切分按标记逐个命中，重复无副作用）。
      insertChipNode(createFileChipElement(name, path, dir), silent);
    },
    /** 整体按 segment 顺序还原。splitChipMarkers 的 text 段里保留了
     *  胶囊后的第一个空格（insertChipNode 插入的 nbsp 序列化产物），
     *  这里把它还原为 nbsp —— 既保住 `chip nbsp 正文` 的原始 DOM 结构，
     *  也让 `serialize(el, true)` 与回填文本逐字节一致（末尾 trim 除外的
     *  场景）。末尾胶囊补一个 nbsp，与手动插入后的待输入状态一致。 */
    getDraftSnapshot: readDraftSnapshot,
    setSegments: (segments, preserveWhitespace = false) => {
      const el = elRef.current;
      if (!el || disabled) return;
      const parts = segments.map((seg) => (seg.type === 'text' ? { ...seg } : seg));
      el.textContent = '';
      for (let i = 0; i < parts.length; i += 1) {
        const seg = parts[i]!;
        if (seg.type === 'text') {
          if (seg.text) el.appendChild(document.createTextNode(seg.text));
          continue;
        }
        const chip =
          seg.type === 'file'
            ? createFileChipElement(seg.name, seg.path, seg.dir)
            : seg.type === 'ann'
              ? createAnnotationChipElement(seg.id, seg.name, seg.path)
              : seg.type === 'sessionLink'
                ? createSessionLinkChipElement({
                    id: seg.id,
                    targetSessionId: seg.targetSessionId,
                    targetTitle: seg.title,
                    mode: seg.mode,
                  })
                : createSelectionChipElement(seg.id, seg.name, seg.rangeLabel, seg.path);
        el.appendChild(chip);
        if (preserveWhitespace) continue;
        const next = parts[i + 1];
        if (next?.type === 'text' && next.text && (next.text[0] === ' ' || next.text[0] === '\u00A0')) {
          el.appendChild(document.createTextNode('\u00A0'));
          next.text = next.text.slice(1);
        } else if (i === parts.length - 1) {
          el.appendChild(document.createTextNode('\u00A0'));
        }
      }
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel?.removeAllRanges();
      sel?.addRange(range);
      lastRange.current = range.cloneRange();
      emit();
    },
    setPlainText: (v) => {
      const el = elRef.current;
      if (!el || disabled) return;
      el.textContent = v;
      el.focus();
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      range.collapse(false);
      sel?.removeAllRanges();
      sel?.addRange(range);
      emit();
    },
    trimLeadingPlainText: (prefix) => {
      const el = elRef.current;
      const target = prefix.trim();
      if (!el || !target) return false;
      const textNodes: Text[] = [];
      const walk = (root: Node): void => {
        for (const child of Array.from(root.childNodes)) {
          if (child.nodeType === Node.TEXT_NODE) {
            textNodes.push(child as Text);
          } else if (child instanceof HTMLElement && child.dataset.chip === undefined) {
            walk(child);
          }
        }
      };
      walk(el);
      const joined = textNodes.map((n) => n.nodeValue ?? '').join('');
      const lead = joined.length - joined.trimStart().length;
      if (!joined.slice(lead).startsWith(target)) return false;
      let toConsume = lead + target.length;
      while (toConsume < joined.length && /[\s\u00A0]/.test(joined[toConsume]!)) {
        toConsume += 1;
      }
      for (const n of textNodes) {
        if (toConsume <= 0) break;
        const val = n.nodeValue ?? '';
        if (val.length <= toConsume) {
          toConsume -= val.length;
          n.parentNode?.removeChild(n);
        } else {
          n.nodeValue = val.slice(toConsume);
          toConsume = 0;
        }
      }
      emit();
      return true;
    },
    atMentionQuery: () => {
      const el = elRef.current;
      const sel = window.getSelection();
      if (disabled || !el || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return null;
      const node = sel.anchorNode;
      if (!node || node.nodeType !== Node.TEXT_NODE) return null;
      const data = node.textContent ?? '';
      const offset = Math.min(sel.anchorOffset, data.length);
      const hit = findAtTriggerQuery(data, offset, '@');
      return hit ? { query: hit.query } : null;
    },
    completeAtMentionText: (replacement) => {
      const el = elRef.current;
      const sel = window.getSelection();
      if (disabled || !el || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return false;
      const node = sel.anchorNode;
      if (!node || node.nodeType !== Node.TEXT_NODE) return false;
      const data = node.textContent ?? '';
      const offset = Math.min(sel.anchorOffset, data.length);
      const hit = findAtTriggerQuery(data, offset, '@');
      if (!hit) return false;
      const at = hit.start;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, offset);
      range.deleteContents();
      const inserted = document.createTextNode(replacement);
      range.insertNode(inserted);
      range.setStartAfter(inserted);
      range.collapse(true);
      el.focus();
      const nextSel = window.getSelection();
      nextSel?.removeAllRanges();
      nextSel?.addRange(range);
      lastRange.current = range.cloneRange();
      emit();
      return true;
    },
    completeAtMentionFile: (name, path, dir) => {
      const el = elRef.current;
      const sel = window.getSelection();
      if (disabled || !el || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return false;
      const node = sel.anchorNode;
      if (!node || node.nodeType !== Node.TEXT_NODE) return false;
      const data = node.textContent ?? '';
      const offset = Math.min(sel.anchorOffset, data.length);
      const hit = findAtTriggerQuery(data, offset, '@');
      if (!hit) return false;
      const at = hit.start;
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, offset);
      range.deleteContents();
      range.collapse(true);
      el.focus();
      const nextSel = window.getSelection();
      nextSel?.removeAllRanges();
      nextSel?.addRange(range);
      lastRange.current = range.cloneRange();
      insertChipNode(createFileChipElement(name, path, dir));
      return true;
    },
    atSessionQuery: () => {
      const el = elRef.current;
      const sel = window.getSelection();
      if (disabled || !el || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return null;
      const node = sel.anchorNode;
      if (!node || node.nodeType !== Node.TEXT_NODE) return null;
      const data = node.textContent ?? '';
      const offset = Math.min(sel.anchorOffset, data.length);
      const hit = findAtTriggerQuery(data, offset, '@@');
      return hit ? { query: hit.query } : null;
    },
    completeAtMentionSession: (item) => {
      const el = elRef.current;
      const sel = window.getSelection();
      if (disabled || !el || !sel || sel.rangeCount === 0 || !el.contains(sel.anchorNode)) return false;
      const node = sel.anchorNode;
      if (!node || node.nodeType !== Node.TEXT_NODE) return false;
      const data = node.textContent ?? '';
      const offset = Math.min(sel.anchorOffset, data.length);
      const hit = findAtTriggerQuery(data, offset, '@@');
      if (!hit) return false;
      const range = document.createRange();
      range.setStart(node, hit.start);
      range.setEnd(node, offset);
      range.deleteContents();
      range.collapse(true);
      el.focus();
      const nextSel = window.getSelection();
      nextSel?.removeAllRanges();
      nextSel?.addRange(range);
      lastRange.current = range.cloneRange();
      insertChipNode(createSessionLinkChipElement(item));
      return true;
    },
    insertSessionLinkChip: (item, silent) => {
      const el = elRef.current;
      if (!el || disabled) return;
      insertChipNode(createSessionLinkChipElement(item), silent);
    },
    updateSessionLinkChip: (item, silent) => {
      const el = elRef.current;
      if (!el) return;
      let changed = false;
      for (const n of Array.from(el.querySelectorAll<HTMLElement>('[data-slid]'))) {
        if (n.dataset.slid !== item.id) continue;
        if (renderSessionLinkChipContents(n, item)) changed = true;
      }
      if (changed && !silent) emit();
    },
    removeSessionLinkChip: (linkId, silent) => {
      const el = elRef.current;
      if (!el) return;
      const targets = Array.from(el.querySelectorAll<HTMLElement>('[data-slid]')).filter(
        (n) => n.dataset.slid === linkId,
      );
      pruneDomChipNodes(targets, silent);
    },
    removeSubmittedChips: ({ linkIds, filePaths, selectionIds }, silent) => {
      const el = elRef.current;
      if (!el) return false;
      const targets = Array.from(el.querySelectorAll<HTMLElement>('[data-chip]')).filter((n) => {
        if (n.dataset.slid && linkIds?.has(n.dataset.slid)) return true;
        if (n.dataset.filepath && filePaths?.has(n.dataset.filepath)) return true;
        const selKey = n.dataset.selid ?? n.dataset.annid;
        return Boolean(selKey && selectionIds?.has(selKey));
      });
      return pruneDomChipNodes(targets, silent);
    },
    insertTextAtCaret: (s) => {
      const el = elRef.current;
      if (!el || disabled) return;
      // 与 insertChipNode 同序：先解析插入点再 focus — focus 可能重置光标。
      const range = resolveInsertRange();
      el.focus();
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      document.execCommand('insertText', false, s);
      emit();
    },
    restoreCaretAtOffset: (targetOffset) => {
      const el = elRef.current;
      if (!el || disabled) return;
      let remaining = Math.max(0, targetOffset);
      let fallback: { node: Node; offset: number } = { node: el, offset: 0 };
      let hadOutput = false;

      const walk = (parent: Node): { node: Node; offset: number } | null => {
        const children = Array.from(parent.childNodes);
        for (let i = 0; i < children.length; i++) {
          const child = children[i]!;
          if (child.nodeType === Node.TEXT_NODE) {
            const len = child.textContent?.length ?? 0;
            if (remaining <= len) return { node: child, offset: remaining };
            remaining -= len;
            if (len > 0) hadOutput = true;
            fallback = { node: child, offset: len };
          } else if (child instanceof HTMLElement) {
            if (child.dataset.chip) {
              fallback = { node: parent, offset: i + 1 };
            } else if (child.tagName === 'BR') {
              if (remaining === 0) return { node: parent, offset: i };
              remaining = Math.max(0, remaining - 1);
              hadOutput = true;
              fallback = { node: parent, offset: i + 1 };
            } else {
              if (child.tagName === 'DIV' && hadOutput) {
                if (remaining === 0) return { node: parent, offset: i };
                remaining = Math.max(0, remaining - 1);
              }
              const hit = walk(child);
              if (hit) return hit;
            }
          }
        }
        return null;
      };

      const pos = walk(el) ?? fallback;
      const range = document.createRange();
      try {
        range.setStart(pos.node, pos.offset);
      } catch {
        range.selectNodeContents(el);
        range.collapse(false);
      }
      range.collapse(true);
      el.focus();
      const sel = window.getSelection();
      sel?.removeAllRanges();
      sel?.addRange(range);
      lastRange.current = range.cloneRange();
    },
    caretTextOffset: () => {
      const el = elRef.current;
      if (!el) return null;
      // 优先级：实时选区落在框内 → 用它；否则用记忆的最后落点（焦点移去
      // 外部区域后仍能取到）；两者都没有 = 无可用光标。
      const sel = window.getSelection();
      const live = sel && sel.rangeCount > 0 && el.contains(sel.anchorNode) ? sel.getRangeAt(0) : null;
      const saved = lastRange.current;
      const at = live ?? (saved && el.contains(saved.startContainer) ? saved : null);
      if (!at) return null;
      // 纯读取：把「el 起点 → 光标点」克隆进临时 div 再复用 serialize 口径
      // （逐字符自己累加会把 <br>/<div> 换行与胶囊文本算错）。
      const probe = document.createRange();
      probe.selectNodeContents(el);
      probe.setEnd(at.startContainer, at.startOffset);
      const holder = document.createElement('div');
      holder.appendChild(probe.cloneContents());
      return serialize(holder, false).length;
    },
    getSerializedText: () => serialize(elRef.current ?? document.createElement('div'), true),
  }));

  const onInput = (): void => {
    emit();
  };

  const onCopyCut = (e: React.ClipboardEvent<HTMLDivElement>): void => {
    const el = elRef.current;
    const sel = window.getSelection();
    if (!el || !sel || sel.rangeCount === 0) return;
    // 只读态允许复制，但禁止剪切（剪切会修改输入框 DOM）。
    if (disabled && e.type === 'cut') {
      e.preventDefault();
      return;
    }
    // 输入框无文本/胶囊内容（只有上方图片缩略图）时，Ctrl+A 选不中任何
    // 文本 —— 视作「全选」，让图片也随复制/剪切带走。有内容时按选区是否
    // 覆盖整个 editable 判定全选。两种情形都交父组件异步写剪贴板。
    const isEmpty = !el.querySelector('[data-chip]') && !(el.textContent ?? '').replace(/ /g, '').trim();
    if (isEmpty || (!sel.isCollapsed && isFullSelection(el, sel))) {
      if (onFullCopyCut) {
        const holder = document.createElement('div');
        holder.appendChild(sel.getRangeAt(0).cloneContents());
        const selids = Array.from(holder.querySelectorAll<HTMLElement>('[data-selid],[data-annid]')).map(
          (n) => n.dataset.selid ?? n.dataset.annid ?? '',
        );
        onFullCopyCut(e, { text: serialize(holder, true), html: holder.innerHTML, selids, cut: e.type === 'cut' });
      }
      // cut：文本/胶囊 DOM 由本组件同步删除；图片附件由父组件清空。
      if (e.type === 'cut') {
        if (!sel.isCollapsed) sel.getRangeAt(0).deleteContents();
        onInput();
      }
      return;
    }
    if (sel.isCollapsed) return;
    const frag = sel.getRangeAt(0).cloneContents();
    const holder = document.createElement('div');
    holder.appendChild(frag);
    e.clipboardData.setData('text/plain', serialize(holder, true));
    // 附带 HTML 副本（克隆片段自带 data-chip/data-path 等数据集）——粘贴回
    // 输入框时据此结构化还原胶囊；外部应用读到的仍是纯文本序列化。
    e.clipboardData.setData('text/html', holder.innerHTML);
    e.preventDefault();
    if (e.type === 'cut') {
      sel.getRangeAt(0).deleteContents();
      onInput();
    }
  };

  /** 剪贴板 HTML 里的胶囊节点 → 干净胶囊重建（只认白名单数据集，防外部 HTML 注入）。 */
  const restoreChip = (src: HTMLElement): void => {
    // 注意：此处的 putText 入参是**单个节点文本/换行**，且 walk 依赖
    // `insertText('\n')` 的软换行语义（`insertHTML('<br>')` 在已有内容后不产生换行，
    // 实测会吞掉行分隔）——故保持原生通道，不得改走 insertPlainText。
    const putText = (s: string): void => {
      document.execCommand('insertText', false, s);
    };
    const name = src.dataset.name ?? '';
    const path = src.dataset.path ?? '';
    if (!name || !path) {
      putText(src.textContent ?? '');
      return;
    }
    const slid = src.dataset.slid;
    const selid = src.dataset.selid;
    const annid = src.dataset.annid;
    if (slid && name) {
      const targetSessionId = src.dataset.sltarget ?? path;
      const pastedMode = src.dataset.slmode === 'dispatch' ? 'dispatch' : 'read';
      const resolved = onSessionLinkPasteRef.current?.({
        id: slid,
        targetSessionId,
        targetTitle: name,
        mode: pastedMode,
      });
      if (!resolved) {
        putText(name);
        return;
      }
      insertChipNode(createSessionLinkChipElement(resolved));
      return;
    }
    // 与 insertFileChip 同规则：同路径文件胶囊可重复（一条消息多处引用同一文件）。
    const chip = document.createElement('span');
    chip.dataset.chip = '1';
    chip.dataset.name = name;
    chip.dataset.path = path;
    chip.contentEditable = 'false';
    chip.title = src.title || path;
    if (annid) {
      chip.dataset.annid = annid;
      chip.className = 'oc-file-chip oc-ann-chip cursor-pointer';
      const iconEl = document.createElement('span');
      iconEl.textContent = '🔖';
      const nameEl = document.createElement('span');
      nameEl.textContent = name;
      chip.append(iconEl, document.createTextNode('\u00A0'), nameEl);
    } else if (selid) {
      chip.dataset.selid = selid;
      chip.className = 'oc-file-chip oc-sel-chip cursor-pointer';
      // 选区引用的也是文件——品牌 logo 与文件胶囊同源（按路径 basename 派生）。
      applyBrandLogo(chip, path.split(/[\\/]/).pop() ?? path);
      // dataset.name 是「文件名 + 范围标签」拼接，按源节点的范围子节点拆回。
      const rangeText = src.querySelector('.oc-sel-range')?.textContent ?? '';
      if (rangeText && name.endsWith(rangeText)) {
        const nameEl = document.createElement('span');
        nameEl.textContent = name.slice(0, name.length - rangeText.length);
        const rangeEl = document.createElement('span');
        rangeEl.className = 'oc-sel-range';
        rangeEl.textContent = rangeText;
        chip.append(nameEl, rangeEl);
      } else {
        chip.textContent = name;
      }
    } else {
      chip.dataset.filepath = path;
      if (src.dataset.dir === '1') chip.dataset.dir = '1';
      chip.className = src.dataset.dir === '1' ? 'oc-file-chip' : 'oc-file-chip cursor-pointer';
      if (!chip.dataset.dir) applyBrandLogo(chip, name);
      chip.appendChild(document.createTextNode(name));
    }
    insertChipNode(chip);
  };

  /** 应用内复制的 HTML 片段 → 逐节点还原：文本原样插入，data-chip 节点重建胶囊。 */
  const pasteHtmlFragment = (root: HTMLElement): void => {
    // Chromium 换行用 <div> 包块 / <br> 软换行，还原时补回 '\n'。
    let emitted = false;
    let lastChar = '';
    /** 换行哨兵 / 短串：必须走原生通道（见下）。 */
    const putRaw = (s: string): void => {
      if (!s) return;
      document.execCommand('insertText', false, s);
      emitted = true;
      lastChar = s.slice(-1);
    };
    /** 真实文本节点的内容 —— 可能是**整段正文**（「复制提问」把全文放进一个
     *  text node，`\n` 原样保留），故必须走批量通道，否则粘贴长回答仍会 O(n²)
     *  卡死（实测 3000 行 14.9s）。 */
    const putText = (s: string): void => {
      if (!s) return;
      insertPlainText(s);
      emitted = true;
      lastChar = s.slice(-1);
    };
    const walk = (node: Node): void => {
      if (node.nodeType === Node.TEXT_NODE) {
        putText(node.textContent ?? '');
        return;
      }
      if (!(node instanceof HTMLElement)) return;
      if (node.dataset.chip) {
        restoreChip(node);
        emitted = true;
        lastChar = '\u00A0';
        return;
      }
      if (node.tagName === 'BR') {
        putRaw('\n');
        return;
      }
      if (node.tagName === 'DIV' && emitted && lastChar !== '\n') putRaw('\n');
      for (const child of Array.from(node.childNodes)) walk(child);
    };
    for (const child of Array.from(root.childNodes)) walk(child);
  };

  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>): void => {
    if (disabled) {
      e.preventDefault();
      return;
    }
    const html = e.clipboardData.getData('text/html');
    // 应用内「复制提问」容器（data-cyberslots-copy：图片 + 胶囊 + 选区快照）
    // → 结构化还原：图片转附件、选区快照回注册、文本/胶囊走既有还原通道。
    // 必须先于「普通图片粘贴」判断——复制内容同时携带 text/html 与原生位图，
    // 若让 onImagePaste 先消费会把正文和其余图片一并丢掉。
    if (html.includes('data-cyberslots-copy')) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      const root = doc.querySelector<HTMLElement>('[data-cyberslots-copy]');
      if (root) {
        e.preventDefault();
        // 1) 选区快照回注册目标会话 store（胶囊可点可发送；重复内容 store 自去重）。
        const selsAttr = root.getAttribute('data-sels');
        if (selsAttr) {
          try {
            const sels = JSON.parse(selsAttr) as ChatSelection[];
            if (Array.isArray(sels) && sels.length) onSelectionsPaste?.(sels);
          } catch {
            // 损坏的快照 → 忽略，胶囊仍按纯引用还原。
          }
        }
        // 2) 图片 → 合成 DataTransferItem 交父组件（临时文件 + 缩略图，同普通粘贴链路）。
        const imgs = Array.from(root.querySelectorAll<HTMLImageElement>('img[data-copy-img]'));
        if (imgs.length) {
          const dt = new DataTransfer();
          for (const img of imgs) {
            const src = img.getAttribute('src') ?? '';
            if (!src.startsWith('data:image/')) continue;
            try {
              const blob = dataUrlToBlob(src);
              const ext = (blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
              dt.items.add(new File([blob], `pasted.${ext}`, { type: blob.type }));
            } catch {
              // 图片数据损坏 → 跳过该图。
            }
          }
          if (dt.items.length) onImagePaste?.(Array.from(dt.items));
        }
        // 3) 文本 + 胶囊（data-chip 节点）→ 既有还原通道；img 节点先摘除避免被吞。
        imgs.forEach((img) => img.remove());
        pasteHtmlFragment(root);
        onInput();
        return;
      }
    }
    // 图片交父组件（Composer 走临时文件 + 缩略图）。
    if (onImagePaste?.(Array.from(e.clipboardData.items))) {
      e.preventDefault();
      return;
    }
    // 应用内复制附带的 text/html 含 data-chip 胶囊节点 → 结构化还原。
    if (html.includes('data-chip')) {
      const doc = new DOMParser().parseFromString(html, 'text/html');
      if (doc.querySelector('[data-chip]')) {
        e.preventDefault();
        pasteHtmlFragment(doc.body);
        onInput();
        return;
      }
    }
    // 其余强制纯文本粘贴（避免 contenteditable 吞入富文本格式）。
    const text = e.clipboardData.getData('text/plain');
    e.preventDefault();
    insertPlainText(text);
    onInput();
  };
  const handleClick = (e: React.MouseEvent<HTMLDivElement>): void => {
    const slChip = (e.target as HTMLElement).closest<HTMLElement>('[data-slid]');
    const slId = slChip?.dataset.slid;
    if (slId && onSessionLinkClick) {
      e.stopPropagation();
      onSessionLinkClick(slId);
      return;
    }
    // 选区（selid）与页面批注（annid）胶囊共用点击查看通道。
    const chip = (e.target as HTMLElement).closest<HTMLElement>('[data-selid],[data-annid]');
    const chipId = chip?.dataset.selid ?? chip?.dataset.annid;
    if (chipId && onSelectionClick) {
      e.stopPropagation();
      onSelectionClick(chipId);
      return;
    }
    // 文件胶囊（filepath 标识，目录除外）点击 → 父组件打开文件预览。
    const fileChip = (e.target as HTMLElement).closest<HTMLElement>('[data-filepath]');
    const filePath = fileChip?.dataset.filepath;
    if (filePath && !fileChip?.dataset.dir && onFileClick) {
      e.stopPropagation();
      onFileClick(filePath);
    }
    };


  return (
    <div
      ref={elRef}
      role="textbox"
      aria-multiline="true"
      aria-disabled={disabled || undefined}
      contentEditable={!disabled}
      suppressContentEditableWarning
      data-composer-input=""
      data-empty="true"
      data-placeholder={placeholder}
      onInput={onInput}
      onKeyDown={onKeyDown}
      onPaste={onPaste}
      onCopy={onCopyCut}
      onCut={onCopyCut}
      onClick={handleClick}
      className={`oc-chip-input whitespace-pre-wrap break-words outline-none ${disabled ? 'cursor-not-allowed' : ''} ${className ?? ''}`}
    />
  );
});

export default ChipInput;
