import type { UnifiedMessage } from '@shared/types';

const PREPEND_ANCHOR_MAX = 6;

export interface PrependAnchorCandidate {
  ids: string[];
  top: number;
}

export interface PrependSnapshot {
  anchors: PrependAnchorCandidate[];
  fallbackHeight: number;
  wasNotScrollable: boolean;
}

export interface PrependApplyResult {
  applied: boolean;
  wasNotScrollable: boolean;
}

/** 判定下一帧消息序列是否相对上一帧在头部前插了更早内容。 */
export function isPrependedMessages(
  prev: readonly UnifiedMessage[],
  next: readonly UnifiedMessage[],
): boolean {
  if (prev.length === 0 || next.length <= prev.length) return false;
  const prevHeadId = prev[0]!.id;
  if (next[0]!.id === prevHeadId) return false;
  for (let i = 1; i < next.length; i += 1) {
    if (next[i]!.id === prevHeadId) return true;
  }
  return false;
}

/** 查找最近的可纵向滚动祖先容器，用于判断无滚动条短卡滚轮上滚是否会外溢滚动外层看板。 */
export function findScrollableAncestor(el: HTMLElement | null): HTMLElement | null {
  if (!el || typeof getComputedStyle !== 'function') return null;
  for (let p = el.parentElement; p; p = p.parentElement) {
    const oy = getComputedStyle(p).overflowY;
    if ((oy === 'auto' || oy === 'scroll' || oy === 'overlay') && p.scrollHeight > p.clientHeight + 1) {
      return p;
    }
  }
  return null;
}

function collectTopMessageRows(content: HTMLElement): HTMLElement[] {
  const out: HTMLElement[] = [];
  const children = content.children;
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i] as HTMLElement;
    if (child.dataset?.msgId) {
      out.push(child);
    }
  }
  return out;
}

function rowIdsOf(row: HTMLElement): string[] {
  const raw = row.dataset.messageIds || row.dataset.msgId;
  if (!raw) return [];
  const out: string[] = [];
  for (const part of raw.split(/\s+/)) {
    if (part) out.push(part);
  }
  return out;
}

function isBoundaryGroupRow(row: HTMLElement): boolean {
  return row.hasAttribute('data-worked-group') || row.hasAttribute('data-tool-group');
}

/** 在前插提交 DOM 前捕获视口内最上方消息行作为锚点候选。 */
export function capturePrependSnapshot(
  el: HTMLElement | null,
  content: HTMLElement | null,
): PrependSnapshot | null {
  if (!el || !content) return null;
  const fallbackHeight = el.scrollHeight;
  const wasNotScrollable = el.scrollHeight <= el.clientHeight + 1;
  const rows = collectTopMessageRows(content);
  if (rows.length === 0) {
    return { anchors: [], fallbackHeight, wasNotScrollable };
  }

  const elTop = el.getBoundingClientRect().top;
  let startIdx = -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i]!.getBoundingClientRect().bottom > elTop + 1) {
      startIdx = i;
      break;
    }
  }
  if (startIdx === 0 && rows.length > 1 && isBoundaryGroupRow(rows[0]!)) {
    startIdx = 1;
  }

  const anchors: PrependAnchorCandidate[] = [];
  if (startIdx >= 0) {
    for (let i = startIdx; i < rows.length && anchors.length < PREPEND_ANCHOR_MAX; i += 1) {
      const row = rows[i]!;
      if (i === 0 && rows.length > 1 && isBoundaryGroupRow(row)) continue;
      const ids = rowIdsOf(row);
      if (ids.length === 0) continue;
      anchors.push({ ids, top: row.getBoundingClientRect().top });
    }
  }
  return { anchors, fallbackHeight, wasNotScrollable };
}

/** 在 DOM 更新提交后按首个仍存活的锚点行同帧归位，无匹配时回退总高度差。 */
export function applyPrependSnapshot(
  el: HTMLElement | null,
  content: HTMLElement | null,
  snap: PrependSnapshot | null,
): PrependApplyResult {
  if (!el || !content || !snap) return { applied: false, wasNotScrollable: false };
  const rows = collectTopMessageRows(content);
  const byMsgId = new Map<string, HTMLElement>();
  for (const row of rows) {
    for (const id of rowIdsOf(row)) {
      if (!byMsgId.has(id)) byMsgId.set(id, row);
    }
  }

  let delta: number | null = null;
  for (const anchor of snap.anchors) {
    let matched: HTMLElement | undefined;
    for (const id of anchor.ids) {
      matched = byMsgId.get(id);
      if (matched) break;
    }
    if (matched) {
      delta = matched.getBoundingClientRect().top - anchor.top;
      break;
    }
  }

  if (delta == null) {
    delta = el.scrollHeight - snap.fallbackHeight;
  }

  if (Number.isFinite(delta) && Math.abs(delta) >= 0.5) {
    el.scrollTop = el.scrollTop + delta;
  }
  return { applied: true, wasNotScrollable: snap.wasNotScrollable };
}
