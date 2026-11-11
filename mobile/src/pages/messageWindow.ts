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

/** 后台自动暖加载窗口上限（条）：首屏 80 条落定后，后台仅预热最近一段历史（约 2~3 屏）
 *  以兜住随手小幅上翻与提问胶囊回跳；数千条的超长对话在此封顶停手，更早历史严格按用户
 *  上滑近顶 / 点击「加载更早消息」/ 回合目录跳转按需拉取，杜绝后台连发数十次 RPC 与整表重排。 */
export const AUTO_WARM_WINDOW_MAX = 240;

/** 低延迟首屏「整段一次拉齐」的总消息数上限：仅短中会话走整段首屏，超长对话一律先秒开首屏尾窗。 */
export const FULL_LOAD_MAX_TOTAL = 300;

/** 后台自动暖加载是否仍需推进：存在内部未回填缺口（gap）必补，否则仅在未达暖窗口上限时继续。 */
export function shouldAutoWarmOlder(w: MessageWindow, warmMax = AUTO_WARM_WINDOW_MAX): boolean {
  if (w.gap != null) return true;
  return w.start > 0 && w.items.length < warmMax;
}

/** 比较两次窗口快照的边界形状是否一致（用于在途分页回包前校验窗口未被尾部刷新改写）。 */
export function sameWindowShape(a: MessageWindow, b: MessageWindow): boolean {
  return (
    a.start === b.start &&
    a.total === b.total &&
    (a.gap?.start ?? -1) === (b.gap?.start ?? -1) &&
    (a.gap?.end ?? -1) === (b.gap?.end ?? -1)
  );
}

/** 赛马摘录需要的宿主历史窗口（消息 / 覆盖完整性 / 缺口下标）。 */
export function raceSeedHistory(w?: MessageWindow): { messages: RemoteMessage[]; incomplete: boolean; gapIndex?: number } {
  return {
    messages: w?.items ?? [],
    incomplete: w ? hasOlderMessages(w) : false,
    gapIndex: w?.gap?.start === undefined ? undefined : w.gap.start - w.start,
  };
}


/** 「向更早加载」一页要用的**锚点**：紧随本页之后那条**已知**消息的 id。
 *
 *  锚点用于校验取回的一页没有被服务端的前插顶偏（活跃回合里 messageFold 会把迟到
 *  正文 splice 到未应答提问卡之前，更早的下标会整体右移而 total 同时变大 ——
 *  offset 本身看不出来）。锚点的位置必须恰好等于「本页起始下标 + 本页条数」：
 *
 *  - 无缺口：本页取到 `window.start` 为止，锚点 = 窗口首条（全局 `start`）。
 *  - 有缺口：本页取到 `gap.end` 为止（缺口后那条已加载），锚点 = **tail 段首条**。
 *    注意它在数组里的下标是 `gap.start - window.start`，不是 `gap.end - window.start`：
 *    缺口只记了 [gap.start, gap.end) 这段**没加载**，数组布局是
 *    `[prefix(start..gap.start), tail(gap.end..)]`，tail 首条紧跟 prefix 之后
 *    （见 mergeGapWindow 的 prefixLen / mergeTailWindow 的 items 拼接）。
 *    写成 `gap.end - start` 会指到 tail 段里错位的一条（gap 小于 tail 长度时），
 *    锚点便永远对不上 —— 表现为「加载更早消息」对该缺口永久失效 + 900ms 重试空转。 */
export function olderPageAnchorId(w: MessageWindow): string | undefined {
  if (w.gap) return w.items[w.gap.start - w.start]?.id;
  return w.items[0]?.id;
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
