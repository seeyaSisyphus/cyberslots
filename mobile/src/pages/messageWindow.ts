/**
 * messageWindow — 会话消息渐进式加载的纯状态机。
 *
 * 服务端 session.getMessages 返回 oldest → newest 的有序数组；手机端维护一个
 * 以「全局下标」标定的已加载窗口 { start, items }。窗口可能从中间开始（首屏
 * 只取尾部最后一轮问答）；尾部刷新时若一轮新增消息超过刷新窗，中间会留下一个
 * 未加载缺口（gap），由同一套「往更早加载」管线优先回填，回填完再继续向前翻。
 */

import type { RemoteMessage } from '../rpc/protocol';
import type { RenderItemOf } from '@shared/turnFold';

export interface MessageWindow {
  sessionId: string;
  /** 服务端当前消息总数（每次 RPC 都会回传，以最新一次为准）。 */
  total: number;
  /** items[0]（第一个已加载前缀段）在服务端数组中的全局下标。 */
  start: number;
  /** 已加载消息，按 oldest → newest 排列。有 gap 时 = prefix + tail 两段。 */
  items: RemoteMessage[];
  /** 未加载缺口：全局下标 [gap.start, gap.end)。缺省 = 窗口内部无缺口。 */
  gap?: { start: number; end: number };
}

export function emptyWindow(sessionId: string): MessageWindow {
  return { sessionId, total: 0, start: 0, items: [] };
}

/** 用一次尾部拉取结果构造首屏窗口。 */
export function windowFromTail(sessionId: string, total: number, tail: RemoteMessage[]): MessageWindow {
  if (total <= 0 || tail.length === 0) return { sessionId, total, start: 0, items: [] };
  return {
    sessionId,
    total,
    start: Math.max(0, total - tail.length),
    items: tail,
  };
}

/** 是否还有更早内容可加载（含窗口内部缺口）。 */
export function hasOlderMessages(w: MessageWindow): boolean {
  return w.start > 0 || w.gap != null;
}

/**
 * 把最新尾部窗口合并进现有窗口：
 * - 保留 tail 覆盖范围之前的旧前缀（用户已经翻上来的历史不被首屏尾部冲掉）；
 * - tail 覆盖范围内以服务端最新投影为准（流式落盘 / 状态收敛 / undo 截断）；
 * - 旧前缀末尾与 tail 起点之间若出现空洞（一轮新增 > 刷新窗），记录为 gap，
 *   交给 loadOlder 优先回填，绝不静默丢掉已加载历史，也不制造下标错位。
 */
export function mergeTailWindow(window: MessageWindow, total: number, tail: RemoteMessage[]): MessageWindow {
  if (total <= 0) return { sessionId: window.sessionId, total: 0, start: 0, items: [] };
  if (tail.length === 0) return { ...window, total };
  if (tail.length > total) tail = tail.slice(tail.length - total);
  const tailStart = Math.max(0, total - tail.length);
  // 旧窗口可能已带 gap：真正连续的前缀只到 gap.start；gap 之后的旧 tail 被新 tail 覆盖。
  const contiguousPrefixLen = window.gap
    ? Math.max(0, Math.min(window.items.length, window.gap.start - window.start))
    : window.items.length;
  // 旧前缀 = 连续前缀里全局下标 < tailStart 的部分（不可能与 tail 重叠）。
  const keepCount = Math.min(contiguousPrefixLen, Math.max(0, tailStart - window.start));
  const prefix = window.items.slice(0, keepCount);
  const have = new Set(prefix.map((m) => m.id));
  const tailUnique = tail.filter((m) => !have.has(m.id));
  const prefixEnd = keepCount > 0 ? window.start + keepCount : tailStart;
  const gap = prefixEnd < tailStart ? { start: prefixEnd, end: tailStart } : undefined;
  return {
    sessionId: window.sessionId,
    total,
    start: prefix.length > 0 ? window.start : tailStart,
    items: [...prefix, ...tailUnique],
    ...(gap ? { gap } : {}),
  };
}

/**
 * 把紧邻窗口上方的一批更早消息前插（仅用于无 gap 的连续窗口）。
 * 调用方保证 fetchedStart + olderItems 长度恰好等于 window.start。
 */
export function mergeOlderWindow(
  window: MessageWindow,
  fetchedStart: number,
  olderItems: RemoteMessage[],
  total: number,
): MessageWindow {
  if (olderItems.length === 0) return { ...window, total };
  const have = new Set(window.items.map((m) => m.id));
  const add = olderItems.filter((m) => !have.has(m.id));
  if (add.length === 0) return { ...window, total };
  const start = window.start - add.length;
  if (start < 0) return { ...window, total };
  return {
    sessionId: window.sessionId,
    total,
    start,
    items: [...add, ...window.items],
  };
}

/**
 * 回填窗口内部缺口的一页：把 [fetchedStart, gap.end) 的消息插到 prefix 与 tail
 * 之间。fetchedStart == gap.start 时缺口填平；否则缺口终点左移。
 */
export function mergeGapWindow(
  window: MessageWindow,
  fetchedStart: number,
  gapItems: RemoteMessage[],
  total: number,
): MessageWindow {
  const gap = window.gap;
  if (!gap || gapItems.length === 0) return { ...window, total };
  const prefixLen = Math.max(0, Math.min(window.items.length, gap.start - window.start));
  const have = new Set(window.items.map((m) => m.id));
  const add = gapItems.filter((m) => !have.has(m.id));
  if (add.length === 0) return { ...window, total };
  const nextItems = [...window.items.slice(0, prefixLen), ...add, ...window.items.slice(prefixLen)];
  const nextGapEnd = Math.max(gap.start, fetchedStart);
  return {
    sessionId: window.sessionId,
    total,
    start: window.start,
    items: nextItems,
    ...(gap.start < nextGapEnd ? { gap: { start: gap.start, end: nextGapEnd } } : {}),
  };
}

/** 渲染项稳定 key（与 SessionPage 渲染 key 保持同一套规则）。 */
export function renderItemKey(it: RenderItemOf<RemoteMessage>): string {
  if (it.type === 'worked') return `worked-${it.key}`;
  if (it.type === 'tools') return it.id;
  return it.msg.id;
}

/** 渲染项覆盖的消息 id（用于在折叠后的列表里定位「缺口右侧」锚点）。 */
export function renderItemMessageIds(it: RenderItemOf<RemoteMessage>): string[] {
  if (it.type === 'msg') return [it.msg.id];
  if (it.type === 'tools') return it.entries.map((e) => e.id);
  return it.items.flatMap((x) => renderItemMessageIds(x));
}

/** 渲染项头部消息 id（用于标记「新前插内容」的入场动画范围）。 */
export function renderItemHeadId(it: RenderItemOf<RemoteMessage>): string | undefined {
  if (it.type === 'msg') return it.msg.id;
  if (it.type === 'tools') return it.entries[0]?.id;
  return it.items[0] ? renderItemHeadId(it.items[0]) : undefined;
}
