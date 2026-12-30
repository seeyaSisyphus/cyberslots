/**
 * messageWindow — 会话消息渐进式加载的纯状态机。
 *
 * 服务端 session.getMessages 返回 oldest → newest 的有序数组；手机端维护一个
 * 以「全局下标」标定的已加载窗口 { start, items }。窗口可能从中间开始（首屏
 * 只取尾部最后一轮问答）；尾部刷新时若一轮新增消息超过刷新窗，中间会留下一个
 * 未加载缺口（gap），由同一套「往更早加载」管线优先回填，回填完再继续向前翻。
 */

import type { RemoteMessage } from '../rpc/protocol';
import { MAX_TAIL_REFRESH_IDS, isMutableMessage } from '@shared/remoteMessageRefresh';
import { renderItemIds } from '@shared/streamItems';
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

/** 是否还有更早内容可加载（含窗口内部缺口；Sidechat 传 forkSeedCount 作 minStart 下界）。 */
export function hasOlderMessages(w: MessageWindow, minStart = 0): boolean {
  return w.start > minStart || (w.gap != null && w.gap.end > minStart);
}

/** 后台自动暖加载窗口上限（条）：首屏 80 条落定后，后台仅预热最近一段历史（约 2~3 屏）
 *  以兜住随手小幅上翻与提问胶囊回跳；数千条的超长对话在此封顶停手，更早历史严格按用户
 *  上滑近顶 / 点击「加载更早消息」/ 回合目录跳转按需拉取，杜绝后台连发数十次 RPC 与整表重排。 */
export const AUTO_WARM_WINDOW_MAX = 240;

/** 低延迟首屏「整段一次拉齐」的总消息数上限：仅短中会话走整段首屏，超长对话一律先秒开首屏尾窗。 */
export const FULL_LOAD_MAX_TOTAL = 300;

/** 后台自动暖加载是否仍需推进：仅在存在内部未回填缺口（gap）时补拉；无缺口停止后台预热。 */
export function shouldAutoWarmOlder(w: MessageWindow, _warmMax = AUTO_WARM_WINDOW_MAX): boolean {
  return w.gap != null;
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
  // 若旧前缀末尾在 tailStart 之前，说明两段之间存在未加载缺口。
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
  let gapEnd = tailStart;
  let mergedTail = tailUnique;
  // 若旧窗口已有 gap 且新尾比旧尾更窄（例如自适应页上限收缩或活跃回合尾部新增 1 条），
  // 当旧 tail 前段与新 tail 首条在全局下标上严丝合缝重叠时保留这段已加载旧 tail，
  // 避免每次活跃增量把 gap.end 往右推一格、既丢已加载消息又作废在途缺口分页。
  if (window.gap && keepCount > 0 && prefixEnd < tailStart && tailStart > window.gap.end && tail.length > 0) {
    const oldTail = window.items.slice(contiguousPrefixLen);
    const overlapIdx = oldTail.findIndex((m) => m.id === tail[0]!.id);
    if (overlapIdx > 0 && window.gap.end + overlapIdx === tailStart) {
      const preserved = oldTail.slice(0, overlapIdx).filter((m) => !have.has(m.id));
      if (preserved.length === overlapIdx) {
        const preservedIds = new Set(preserved.map((m) => m.id));
        mergedTail = [...preserved, ...tailUnique.filter((m) => !preservedIds.has(m.id))];
        gapEnd = window.gap.end;
      }
    }
  }
  const gap = prefixEnd < gapEnd ? { start: prefixEnd, end: gapEnd } : undefined;
  return {
    sessionId: window.sessionId,
    total,
    start: prefix.length > 0 ? window.start : tailStart,
    items: [...prefix, ...mergedTail],
    ...(gap ? { gap } : {}),
  };
}

/**
 * 收集窗口内仍处于可变/未定态的消息 ID（最多 `maxIds` 条），供尾窗刷新通过 `refreshIds`
 * 随同 1-RTT 响应对账，避免已被挤入 `prefix` 的子代理/后台命令/未答审批/计划卡永久停在旧态：
 *  - `minStart > 0`（Sidechat `forkSeedCount`）时先切片跳过不可见父会话种子，绝不拿冻结种子占配额；
 *  - 存在 `gap` 或传入 `tailHint` 时优先采集 `prefix` 段（防尾窗突发可变项挤光 32 条配额饿死前缀卡），
 *    再补采尾窗边界项（覆盖因服务端新追加消息刚被推入前缀的旧尾卡）。
 */
export function collectMutableWindowIds(
  w: MessageWindow,
  overlayActiveIds?: ReadonlySet<string>,
  maxIds = MAX_TAIL_REFRESH_IDS,
  opts?: { minStart?: number; tailHint?: number },
): string[] {
  if (w.items.length === 0 || maxIds <= 0) return [];
  const minStart = opts?.minStart ?? 0;
  const scanItems = minStart > 0 ? sliceMessagesAfterSeed(w, minStart) : w.items;
  if (scanItems.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const collectRange = (fromInclusive: number, toInclusive: number): void => {
    for (let i = fromInclusive; i >= toInclusive && out.length < maxIds; i -= 1) {
      const m = scanItems[i]!;
      if (!m.id || seen.has(m.id)) continue;
      if (isMutableMessage(m) || overlayActiveIds?.has(m.id)) {
        seen.add(m.id);
        out.push(m.id);
      }
    }
  };
  let prefixEnd = scanItems.length;
  if (w.gap && minStart <= w.gap.start) {
    const rawPrefixLen = Math.max(0, Math.min(w.items.length, w.gap.start - w.start));
    const skipped = minStart > 0 ? Math.max(0, minStart - w.start) : 0;
    prefixEnd = Math.max(0, Math.min(scanItems.length, rawPrefixLen - skipped));
  } else if (opts?.tailHint && opts.tailHint > 0 && scanItems.length > opts.tailHint) {
    prefixEnd = scanItems.length - opts.tailHint;
  }
  if (prefixEnd < scanItems.length) {
    collectRange(prefixEnd - 1, 0);
    collectRange(scanItems.length - 1, prefixEnd);
  } else {
    collectRange(scanItems.length - 1, 0);
  }
  return out;
}

/**
 * 按 `id` 原地替换窗口中已存在的消息（绝不改动 `start` / `total` / `gap` / 长度 / 顺序）。
 * 无任何命中时原引用返回，避免触发多余重渲染。
 */
export function patchWindowMessages(
  window: MessageWindow,
  updates: readonly RemoteMessage[],
): MessageWindow {
  if (updates.length === 0 || window.items.length === 0) return window;
  const byId = new Map<string, RemoteMessage>();
  for (let i = 0; i < updates.length; i += 1) {
    const u = updates[i]!;
    if (u?.id) byId.set(u.id, u);
  }
  if (byId.size === 0) return window;
  let changed = false;
  const nextItems = window.items.map((m) => {
    const replacement = byId.get(m.id);
    if (!replacement || replacement === m) return m;
    changed = true;
    return replacement;
  });
  return changed ? { ...window, items: nextItems } : window;
}

/** 合并尾窗并原地回写窗外定向刷新项（`SessionPage` / `SideChatOverlay` / `RaceLaneSheet` 同源入口）。 */
export function mergeTailWithRefreshed(
  window: MessageWindow,
  total: number,
  tail: RemoteMessage[],
  refreshed?: readonly RemoteMessage[],
): MessageWindow {
  const merged = mergeTailWindow(window, total, tail);
  return refreshed?.length ? patchWindowMessages(merged, refreshed) : merged;
}

/** 分支对话（SideChat）渲染切片：跳过 `forkSeedCount` 个父会话种子条，兼容跨越种子边界的 gap。 */
export function sliceMessagesAfterSeed(w: MessageWindow, seed: number): RemoteMessage[] {
  if (seed <= 0) return w.items;
  if (!w.gap || seed <= w.gap.start) {
    const offset = Math.max(0, seed - w.start);
    return offset > 0 ? w.items.slice(offset) : w.items;
  }
  const prefixLen = Math.max(0, w.gap.start - w.start);
  const postSeedSkip = Math.max(0, seed - w.gap.end);
  const offset = prefixLen + postSeedSkip;
  return offset > 0 ? w.items.slice(offset) : w.items;
}

/** 夹紧带回的 `beforeId` 分页：服务端按游标翻页若越过 `minStart`（如分支 `forkSeedCount`），只保留 `>= minStart` 段。 */
export function clampOlderPageToMinStart<
  T extends { items: RemoteMessage[]; start?: number; total?: number },
>(page: T, minStart: number): T {
  if (minStart <= 0 || typeof page.start !== 'number' || page.start >= minStart) return page;
  const clampedStart = Math.min(minStart, page.start + page.items.length);
  const drop = clampedStart - page.start;
  return {
    ...page,
    items: drop > 0 ? page.items.slice(drop) : [],
    start: clampedStart,
  };
}

/**
 * 把紧邻窗口上方的一批更早消息前插（支持保留下方的既有 gap）。
 * 调用方保证 fetchedStart + olderItems 长度恰好等于 window.start。
 */
export function mergeOlderWindow(
  window: MessageWindow,
  fetchedStart: number,
  olderItems: RemoteMessage[],
  total: number,
  resolvedStart?: number,
  minStart = 0,
): MessageWindow {
  const have = new Set(window.items.map((m) => m.id));
  const add = olderItems.filter((m) => !have.has(m.id));
  if (add.length === 0) {
    const atFloor = resolvedStart != null && resolvedStart >= 0 && resolvedStart <= minStart;
    if (atFloor && window.start > resolvedStart) {
      const delta = resolvedStart - window.start;
      return {
        sessionId: window.sessionId,
        total,
        start: resolvedStart,
        items: window.items,
        ...(window.gap
          ? { gap: { start: Math.max(0, window.gap.start + delta), end: Math.max(0, window.gap.end + delta) } }
          : {}),
      };
    }
    return { ...window, total };
  }
  const start = resolvedStart != null ? Math.max(0, resolvedStart) : window.start - add.length;
  if (start < 0) return { ...window, total };
  const delta = resolvedStart != null ? start + add.length - window.start : 0;
  const nextGap = window.gap
    ? { start: Math.max(start, window.gap.start + delta), end: Math.max(start, window.gap.end + delta) }
    : undefined;
  return {
    sessionId: window.sessionId,
    total,
    start,
    items: [...add, ...window.items],
    ...(nextGap && nextGap.start < nextGap.end ? { gap: nextGap } : {}),
  };
}

function closeOrShrinkGap(
  window: MessageWindow,
  gap: { start: number; end: number },
  total: number,
  resolvedStart: number | undefined,
  minStart: number,
): MessageWindow {
  if (resolvedStart != null && resolvedStart <= gap.start) {
    return { sessionId: window.sessionId, total, start: window.start, items: window.items };
  }
  if (resolvedStart != null && minStart > 0 && resolvedStart <= Math.max(gap.start, minStart) && resolvedStart < gap.end) {
    const nextGapEnd = Math.max(gap.start, resolvedStart);
    return {
      sessionId: window.sessionId,
      total,
      start: window.start,
      items: window.items,
      ...(gap.start < nextGapEnd ? { gap: { start: gap.start, end: nextGapEnd } } : {}),
    };
  }
  return { ...window, total };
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
  resolvedStart?: number,
  minStart = 0,
): MessageWindow {
  const gap = window.gap;
  if (!gap) return { ...window, total };
  const effStart = resolvedStart ?? fetchedStart;
  if (gapItems.length === 0) {
    return closeOrShrinkGap(window, gap, total, resolvedStart, minStart);
  }
  const prefixLen = Math.max(0, Math.min(window.items.length, gap.start - window.start));
  const have = new Set(window.items.map((m) => m.id));
  const add = gapItems.filter((m) => !have.has(m.id));
  if (add.length === 0) {
    return closeOrShrinkGap(window, gap, total, resolvedStart, minStart);
  }
  const nextItems = [...window.items.slice(0, prefixLen), ...add, ...window.items.slice(prefixLen)];
  const nextGapEnd = Math.max(gap.start, effStart);
  return {
    sessionId: window.sessionId,
    total,
    start: window.start,
    items: nextItems,
    ...(gap.start < nextGapEnd ? { gap: { start: gap.start, end: nextGapEnd } } : {}),
  };
}

export type OlderSliceApplyResult = { next: MessageWindow; added: RemoteMessage[] } | 'satisfied' | null;

function mergedOlderTotal(cur: MessageWindow, snap: MessageWindow, pageTotal?: number, resolvedStart?: number): number {
  if (pageTotal == null) return cur.total;
  if (resolvedStart != null && cur.total === snap.total) return pageTotal;
  // 在途期间若被 undo 截断（cur.total < snap.total），保留截断后的总条数。
  if (cur.total < snap.total) return cur.total;
  return Math.max(cur.total, pageTotal);
}

/**
 * 把一页在途向更早拉取/缺口回填的结果合入最新窗口 `cur`。
 *
 * 与 `sameWindowShape` 要求 `cur.total === snap.total` 不同：当活跃回合的 `refetch` 在途推进了
 * 尾部（`total` 增长、尾端形成缺口或尾部向更早扩展）但本段历史的锚点/区间仍与 `cur` 对齐时，
 * 照常合入本页（或识别已被 `refetch` 覆盖返回 `'satisfied'`），避免有效分页被静默丢弃。
 */
export function applyOlderSlice(
  cur: MessageWindow,
  snap: MessageWindow,
  fetchStart: number,
  slice: readonly RemoteMessage[],
  pageTotal?: number,
  resolvedStart?: number,
  minStart = 0,
): OlderSliceApplyResult {
  if (cur.sessionId !== snap.sessionId) return null;
  const total = mergedOlderTotal(cur, snap, pageTotal, resolvedStart);

  if (snap.gap) {
    const snapGap = snap.gap;
    if (!cur.gap) {
      return cur.total >= snap.total && cur.start <= snap.start ? 'satisfied' : null;
    }
    const snapAnchorId = olderPageAnchorId(snap);
    const curAnchorId = olderPageAnchorId(cur);
    if (slice.length === 0) {
      const gapAtFloor =
        resolvedStart != null && (resolvedStart <= cur.gap.start || (minStart > 0 && resolvedStart <= minStart));
      if (
        gapAtFloor &&
        cur.start === snap.start &&
        cur.gap.start === snapGap.start &&
        cur.gap.end <= snapGap.end &&
        (snapAnchorId == null || curAnchorId === snapAnchorId)
      ) {
        return { next: mergeGapWindow(cur, fetchStart, [], total, resolvedStart, minStart), added: [] };
      }
      return sameWindowShape(cur, snap) ? 'satisfied' : null;
    }
    if (cur.start !== snap.start || cur.gap.start !== snapGap.start) return null;
    if (cur.gap.end > snapGap.end) return null;

    if (!curAnchorId) return null;

    if (cur.gap.end === snapGap.end) {
      if (snapAnchorId != null && curAnchorId !== snapAnchorId) return null;
      const have = new Set(cur.items.map((m) => m.id));
      const added = slice.filter((m) => !have.has(m.id));
      if (added.length === 0) {
        const next = mergeGapWindow(cur, fetchStart, [], total, resolvedStart, minStart);
        return next.gap !== cur.gap || total !== cur.total ? { next, added: [] } : 'satisfied';
      }
      return { next: mergeGapWindow(cur, fetchStart, slice as RemoteMessage[], total, resolvedStart, minStart), added };
    }

    // refetch 往左多覆盖了一段尾部（cur.gap.end < snapGap.end）：
    const baseStart = resolvedStart ?? fetchStart;
    if (cur.gap.end <= baseStart) return 'satisfied';
    const cut = cur.gap.end - baseStart;
    if (cut <= 0 || cut >= slice.length || slice[cut]?.id !== curAnchorId) return null;
    const sub = slice.slice(0, cut);
    const have = new Set(cur.items.map((m) => m.id));
    const added = sub.filter((m) => !have.has(m.id));
    if (added.length === 0) {
      return total !== cur.total ? { next: { ...cur, total }, added: [] } : 'satisfied';
    }
    return { next: mergeGapWindow(cur, baseStart, sub, total, resolvedStart, minStart), added };
  }

  if (slice.length === 0) {
    const atFloor = resolvedStart != null && resolvedStart >= 0 && resolvedStart <= minStart;
    if (atFloor && cur.start === snap.start && cur.start > resolvedStart && cur.items[0]?.id === snap.items[0]?.id) {
      return { next: mergeOlderWindow(cur, fetchStart, [], total, resolvedStart, minStart), added: [] };
    }
    return sameWindowShape(cur, snap) ? 'satisfied' : null;
  }
  const snapAnchorId = snap.items[0]?.id;
  if (!snapAnchorId) {
    if (!sameWindowShape(cur, snap)) return null;
    const have = new Set(cur.items.map((m) => m.id));
    const added = slice.filter((m) => !have.has(m.id));
    if (added.length === 0) return 'satisfied';
    return { next: mergeOlderWindow(cur, fetchStart, slice as RemoteMessage[], total, resolvedStart, minStart), added };
  }

  if (cur.start === snap.start) {
    if (cur.items[0]?.id !== snapAnchorId) return null;
    if (cur.gap && cur.gap.start <= cur.start) return null;
    const beforeLen = cur.items.length;
    const next = mergeOlderWindow(cur, fetchStart, slice as RemoteMessage[], total, resolvedStart, minStart);
    const addedCount = next.items.length - beforeLen;
    if (addedCount <= 0) return next.start !== cur.start || total !== cur.total ? { next, added: [] } : 'satisfied';
    return { next, added: next.items.slice(0, addedCount) };
  }

  if (cur.start < snap.start) {
    const baseStart = resolvedStart ?? fetchStart;
    if (cur.start <= baseStart) return 'satisfied';
    if (cur.gap && cur.gap.start <= cur.start) return null;
    const cut = cur.start - baseStart;
    const curHeadId = cur.items[0]?.id;
    if (!curHeadId || cut <= 0 || cut >= slice.length || slice[cut]?.id !== curHeadId) return null;
    const sub = slice.slice(0, cut);
    const beforeLen = cur.items.length;
    const next = mergeOlderWindow(cur, baseStart, sub, total, resolvedStart, minStart);
    const addedCount = next.items.length - beforeLen;
    if (addedCount <= 0) return next.start !== cur.start || total !== cur.total ? { next, added: [] } : 'satisfied';
    return { next, added: next.items.slice(0, addedCount) };
  }

  return null;
}

/** 判定当前窗口 `cur` 是否仍与已取回的分页/区间切片兼容（供滚动停稳等待闸门使用）。 */
export function canApplyOlderSlice(
  cur: MessageWindow,
  snap: MessageWindow,
  fetchStart: number,
  slice: readonly RemoteMessage[],
  resolvedStart?: number,
): boolean {
  return applyOlderSlice(cur, snap, fetchStart, slice, undefined, resolvedStart) !== null;
}

/** 渲染项稳定 key（与 SessionPage 渲染 key 保持同一套规则）。 */
export function renderItemKey(it: RenderItemOf<RemoteMessage>): string {
  if (it.type === 'worked') return `worked-${it.key}`;
  if (it.type === 'tools') return it.id;
  return it.msg.id;
}

/** 渲染项覆盖的消息 id（与 @shared/streamItems 同源；用于在折叠后的列表里定位锚点）。 */
export function renderItemMessageIds(it: RenderItemOf<RemoteMessage>): string[] {
  return renderItemIds(it);
}

/** 渲染项头部消息 id（用于标记「新前插内容」的入场动画范围）。 */
export function renderItemHeadId(it: RenderItemOf<RemoteMessage>): string | undefined {
  if (it.type === 'msg') return it.msg.id;
  if (it.type === 'tools') return it.entries[0]?.id;
  return it.items[0] ? renderItemHeadId(it.items[0]) : undefined;
}

/** 计算窗口内部缺口右侧第一条可见渲染项的 itemKey（供前插零位移补偿与 QuestionPin 共用）。 */
export function findGapAnchorKey(items: readonly RenderItemOf<RemoteMessage>[], w: MessageWindow): string | null {
  const gap = w.gap;
  if (!gap) return null;
  const tailStart = Math.max(0, gap.start - w.start);
  const tailIds = new Set<string>();
  for (let i = tailStart; i < w.items.length; i++) {
    tailIds.add(w.items[i]!.id);
  }
  for (const it of items) {
    const headId = renderItemHeadId(it);
    if (headId && tailIds.has(headId)) return renderItemKey(it);
  }
  return null;
}

export const OLDER_RACE_MAX_RETRIES = 2;
export const OLDER_FAIL_AUTO_MAX = 3;
export const OLDER_ERROR_DELAY_MS = 900;
export const OLDER_RETRY_MAX_BACKOFF_MS = 8_000;
/** 手动点击 / 顶壁续载若整页均被顶层折叠组（Worked for / ActivityGroup）吞没导致可见项 0 增长，
 *  自动继续向前翻页直至露出至少一条新顶层可见项或抵达起点（有界上限防病态死循环）。 */
export const OLDER_VISIBLE_STEP_MAX = 12;
/** 提问胶囊 / 回合目录跨长历史跳转时单次提交合并的最大分页数（减少中间态全树重排）。 */
export const JUMP_OLDER_BATCH_PAGES = 4;
/** 跳转补页偶发失败（限流 / 抖动 / 短页）时的线性退避基数（ms）。 */
export const JUMP_OLDER_RETRY_BASE_MS = 250;
export type OlderSliceCommitOutcome = 'applied' | 'satisfied' | 'gated' | 'race';
export type JumpOlderPagingOutcome = 'hit' | 'cancelled' | 'exhausted' | 'failed';

export type OlderFailRefs = {
  failStreakRef: { current: number };
  cooldownUntilRef: { current: number };
};

/** 清空向更早拉取的连续失败计数与滚动冷却期（切换会话 / 手动点击 / 成功提交后调用）。 */
export function resetOlderFailure(refs: OlderFailRefs): void {
  refs.cooldownUntilRef.current = 0;
  refs.failStreakRef.current = 0;
}

/** 计算滚动触发冷却退避时长（指数退避，上限 8s）。 */
export function nextOlderCooldownBackoffMs(failStreak: number, baseDelayMs = OLDER_ERROR_DELAY_MS): number {
  return Math.min(OLDER_RETRY_MAX_BACKOFF_MS, baseDelayMs * Math.pow(2, Math.min(3, Math.max(0, failStreak - 1))));
}

/** 计算后台暖加载失败重试延时（指数退避，上限 8s）。 */
export function nextOlderWarmRetryDelayMs(failStreak: number, baseDelayMs = OLDER_ERROR_DELAY_MS): number {
  return Math.min(OLDER_RETRY_MAX_BACKOFF_MS, baseDelayMs * Math.pow(2, Math.min(2, Math.max(0, failStreak - 1))));
}

/** 记录一次向更早拉取失败并设置冷却截止时间戳。 */
export function recordOlderFailure(
  refs: OlderFailRefs,
  baseDelayMs = OLDER_ERROR_DELAY_MS,
  nowMs = performance.now(),
): number {
  refs.failStreakRef.current += 1;
  const backoffMs = nextOlderCooldownBackoffMs(refs.failStreakRef.current, baseDelayMs);
  refs.cooldownUntilRef.current = nowMs + backoffMs;
  return backoffMs;
}

export type CommitOlderSliceParams = {
  enqueueWindowUpdate: (updater: (cur: MessageWindow) => MessageWindow | null) => Promise<unknown>;
  snap: MessageWindow;
  fetchStart: number;
  items: readonly RemoteMessage[];
  pageTotal?: number;
  resolvedStart?: number;
  minStart?: number;
  sessionId: string;
  auto?: boolean;
  /** 是否在定位事务锁期内闸停本次提交（默认与 auto 同值；被动滚动预取可在已加载目标飞行中显式开启）。 */
  gateDuringJump?: boolean;
  isJumpLocked?: () => boolean;
  onJumpLockedPending?: () => void;
  beforeApply: () => void;
};

/** 通过队列化窗口更新原子提交一页更早消息或识别已被 refetch 覆盖。 */
export async function commitOlderSlice(
  params: CommitOlderSliceParams,
): Promise<{ outcome: OlderSliceCommitOutcome; added: RemoteMessage[] }> {
  const auto = params.auto === true;
  const gateDuringJump = params.gateDuringJump ?? auto;
  const box: { outcome: OlderSliceCommitOutcome; added: RemoteMessage[] } = {
    outcome: 'race',
    added: [],
  };
  await params.enqueueWindowUpdate((cur) => {
    if (cur.sessionId !== params.sessionId) return null;
    if (gateDuringJump && params.isJumpLocked?.()) {
      params.onJumpLockedPending?.();
      box.outcome = 'gated';
      return null;
    }
    if (auto && !shouldAutoWarmOlder(cur)) {
      box.outcome = 'gated';
      return null;
    }
    const res = applyOlderSlice(
      cur,
      params.snap,
      params.fetchStart,
      params.items,
      params.pageTotal,
      params.resolvedStart,
      params.minStart ?? 0,
    );
    if (!res) {
      box.outcome = 'race';
      return null;
    }
    if (res === 'satisfied') {
      box.outcome = 'satisfied';
      return null;
    }
    box.outcome = 'applied';
    box.added = res.added;
    params.beforeApply();
    return res.next;
  });
  return box;
}

export type FinishOlderLoadParams = {
  isOpActive: () => boolean;
  setLoading: (loading: boolean) => void;
  clearAutoTimer: () => void;
  failed: boolean;
  loadedAny: boolean;
  failRefs: OlderFailRefs;
  getWindow: () => MessageWindow;
  sessionId: string;
  isVisible: () => boolean;
  auto: boolean;
  autoNextDelayMs: number;
  autoErrorDelayMs: number;
  queueAutoLoad: (delayMs: number) => void;
  onSingleScrollRetry?: (w: MessageWindow) => void;
};

/** 收尾一次向更早拉取周期：复位 loading、记录退避，并按当前窗口决策后续自动调度。 */
export function finishOlderLoadCycle(p: FinishOlderLoadParams): void {
  if (!p.isOpActive()) return;
  p.setLoading(false);
  p.clearAutoTimer();
  const didFail = p.failed && !p.loadedAny;
  if (didFail) recordOlderFailure(p.failRefs, p.autoErrorDelayMs);
  const w = p.getWindow();
  if (w.sessionId !== p.sessionId || !p.isVisible()) return;
  if (shouldAutoWarmOlder(w)) {
    if (!didFail || p.failRefs.failStreakRef.current <= OLDER_FAIL_AUTO_MAX) {
      p.queueAutoLoad(
        didFail ? nextOlderWarmRetryDelayMs(p.failRefs.failStreakRef.current, p.autoErrorDelayMs) : p.autoNextDelayMs,
      );
    }
    return;
  }
  if (!p.auto && didFail && p.failRefs.failStreakRef.current === 1 && hasOlderMessages(w)) {
    p.onSingleScrollRetry?.(w);
  }
}

export type SessionOlderPageLoadParams = {
  opts: { auto?: boolean; manual?: boolean; trigger?: 'scroll' | 'program' };
  sessionId: string;
  /** 向上翻页下界（分支会话传 forkSeedCount，默认 0）。 */
  minStart?: number;
  isOpActive: () => boolean;
  getWindow: () => MessageWindow;
  isLoading: () => boolean;
  startLoading: () => void;
  setLoading: (loading: boolean) => void;
  clearAutoTimer: () => void;
  failRefs: OlderFailRefs;
  isJumpLocked: () => boolean;
  onJumpLockedPending: () => void;
  /** 目标已在当前 DOM 飞行中时为 true，用于闸停在途被动滚动预取（trigger==='scroll' && !manual），不拦未加载补页与自救页。 */
  isJumpScrollPrefetchLocked?: () => boolean;
  /** 被动滚动预取被定位事务闸停时的记录回调（缺省回退 onJumpLockedPending）。 */
  onJumpScrollPrefetchPending?: () => void;
  getPageLimit: () => number;
  fetchPage: (
    fetchStart: number,
    limit: number,
    anchorId: string | undefined,
    expectedTotal: number,
  ) => Promise<{ items: RemoteMessage[]; total?: number; start?: number; anchorMissing?: boolean } | null>;
  onFetched: (items: RemoteMessage[]) => void;
  onAnchorMissing?: () => Promise<boolean>;
  /** 计算当前窗口渲染出的顶层可见项数量：用于检测整页前插被顶层折叠组吞没的「画面零变化」状态。 */
  getVisibleItemCount?: (w: MessageWindow) => number;
  /** 非手动触发时是否同样要求推进到可见项增长（例如列表在顶壁不足一屏被折叠组挡住）。 */
  shouldEnsureVisibleProgress?: () => boolean;
  waitForIdle: (snap: MessageWindow, fetchStart: number, items: readonly RemoteMessage[], resolvedStart?: number) => Promise<boolean>;
  enqueueWindowUpdate: (updater: (cur: MessageWindow) => MessageWindow | null) => Promise<unknown>;
  beforeApply: (hasGap: boolean) => void;
  onAppliedItems: (added: RemoteMessage[]) => void;
  isVisible: () => boolean;
  autoNextDelayMs: number;
  autoErrorDelayMs: number;
  queueAutoLoad: (delayMs: number) => void;
  onSingleScrollRetry: () => void;
};

/** 执行一轮向上翻页/缺口回填（含兼容抢跑有限重抓、滚动停稳等待与退避收尾）。 */
export async function runSessionOlderPageLoad(p: SessionOlderPageLoadParams): Promise<void> {
  const auto = p.opts.auto === true;
  const manual = p.opts.manual === true;
  const minStart = p.minStart ?? 0;
  const isScrollPrefetch = p.opts.trigger === 'scroll' && !manual;
  const isGatedByJump = (): boolean =>
    (auto && p.isJumpLocked()) || (isScrollPrefetch && (p.isJumpScrollPrefetchLocked?.() ?? false));
  const markJumpPending = (): void => {
    if (isScrollPrefetch && p.onJumpScrollPrefetchPending) p.onJumpScrollPrefetchPending();
    else p.onJumpLockedPending();
  };
  if (manual) resetOlderFailure(p.failRefs);
  const initialSnap = p.getWindow();
  if (p.isLoading() || initialSnap.sessionId !== p.sessionId || !hasOlderMessages(initialSnap, minStart)) return;
  if (auto && !shouldAutoWarmOlder(initialSnap)) return;
  if (isGatedByJump()) {
    markJumpPending();
    return;
  }
  if (isScrollPrefetch && p.isJumpLocked()) return;
  if (
    p.opts.trigger === 'scroll' &&
    !manual &&
    !p.isJumpLocked() &&
    performance.now() < p.failRefs.cooldownUntilRef.current
  ) {
    return;
  }
  p.clearAutoTimer();
  p.startLoading();
  let failed = false;
  let loadedAny = false;
  const ensureVisible = manual || (p.shouldEnsureVisibleProgress?.() ?? false);
  const baselineVisible = ensureVisible && p.getVisibleItemCount ? p.getVisibleItemCount(initialSnap) : -1;
  const allAdded: RemoteMessage[] = [];
  try {
    let visibleSteps = 0;
    while (visibleSteps < OLDER_VISIBLE_STEP_MAX) {
      let stepDone = false;
      let stepAdvanced = false;
      for (let raceAttempt = 0; raceAttempt <= OLDER_RACE_MAX_RETRIES; raceAttempt++) {
        const snap = p.getWindow();
        if (!p.isOpActive() || snap.sessionId !== p.sessionId || !hasOlderMessages(snap, minStart)) {
          stepDone = true;
          break;
        }
        if (auto && !shouldAutoWarmOlder(snap)) {
          stepDone = true;
          break;
        }
        if (isGatedByJump()) {
          markJumpPending();
          stepDone = true;
          break;
        }
        const chunk = p.getPageLimit();
        const gap = snap.gap != null && snap.gap.end > minStart ? snap.gap : undefined;
        const fetchStart = gap ? Math.max(minStart, gap.start, gap.end - chunk) : Math.max(minStart, snap.start - chunk);
        const limit = gap ? gap.end - fetchStart : snap.start - fetchStart;
        if (limit <= 0) {
          stepDone = true;
          break;
        }
        const rawPage = await p.fetchPage(fetchStart, limit, olderPageAnchorId(snap), snap.total);
        if (!p.isOpActive()) return;
        if (isGatedByJump()) {
          markJumpPending();
          stepDone = true;
          break;
        }
        if (rawPage?.anchorMissing) {
          const resynced = await p.onAnchorMissing?.();
          if (!p.isOpActive()) return;
          if (resynced) {
            loadedAny = true;
            if (raceAttempt < OLDER_RACE_MAX_RETRIES && hasOlderMessages(p.getWindow(), minStart)) continue;
            stepDone = true;
            break;
          }
          failed = true;
          stepDone = true;
          break;
        }
        if (!rawPage) {
          failed = true;
          stepDone = true;
          break;
        }
        const page = minStart > 0 ? clampOlderPageToMinStart(rawPage, minStart) : rawPage;
        if (page.items.length > 0) p.onFetched(page.items);
        if (!(await p.waitForIdle(snap, fetchStart, page.items, page.start))) {
          if (!p.isOpActive() || p.getWindow().sessionId !== p.sessionId) return;
          if (isGatedByJump()) {
            markJumpPending();
            stepDone = true;
            break;
          }
          if (raceAttempt < OLDER_RACE_MAX_RETRIES && hasOlderMessages(p.getWindow(), minStart)) continue;
          failed = true;
          stepDone = true;
          break;
        }
        const commit = await commitOlderSlice({
          enqueueWindowUpdate: p.enqueueWindowUpdate,
          snap,
          fetchStart,
          items: page.items,
          pageTotal: page.total,
          resolvedStart: page.start,
          minStart,
          sessionId: p.sessionId,
          auto,
          gateDuringJump: auto || isScrollPrefetch,
          isJumpLocked: isGatedByJump,
          onJumpLockedPending: markJumpPending,
          beforeApply: () => p.beforeApply(!!gap),
        });
        if (commit.outcome === 'applied') {
          resetOlderFailure(p.failRefs);
          loadedAny = true;
          stepAdvanced = true;
          if (commit.added.length > 0) allAdded.push(...commit.added);
          break;
        }
        if (commit.outcome === 'satisfied') {
          resetOlderFailure(p.failRefs);
          loadedAny = true;
          stepDone = true;
          break;
        }
        if (commit.outcome === 'gated') {
          stepDone = true;
          break;
        }
        if (raceAttempt < OLDER_RACE_MAX_RETRIES && hasOlderMessages(p.getWindow(), minStart)) continue;
        failed = true;
        stepDone = true;
        break;
      }
      if (allAdded.length > 0 && (!ensureVisible || stepDone || !stepAdvanced)) break;
      if (stepDone || !stepAdvanced) break;
      visibleSteps += 1;
      if (!ensureVisible || baselineVisible < 0 || !p.getVisibleItemCount) break;
      const curWin = p.getWindow();
      if (!hasOlderMessages(curWin, minStart) || p.getVisibleItemCount(curWin) > baselineVisible) break;
    }
    if (allAdded.length > 0) p.onAppliedItems(allAdded);
  } catch {
    failed = true;
  } finally {
    finishOlderLoadCycle({
      isOpActive: p.isOpActive,
      setLoading: p.setLoading,
      clearAutoTimer: p.clearAutoTimer,
      failed,
      loadedAny,
      failRefs: p.failRefs,
      getWindow: p.getWindow,
      sessionId: p.sessionId,
      isVisible: p.isVisible,
      auto,
      autoNextDelayMs: p.autoNextDelayMs,
      autoErrorDelayMs: p.autoErrorDelayMs,
      queueAutoLoad: p.queueAutoLoad,
      onSingleScrollRetry: p.onSingleScrollRetry,
    });
  }
}

export type SessionOlderRangeLoadParams = {
  auto: boolean;
  sessionId: string;
  fullLoadMaxTotal: number;
  fullLoadPage: number;
  isOpActive: () => boolean;
  getWindow: () => MessageWindow;
  isLoading: () => boolean;
  startLoading: () => void;
  setLoading: (loading: boolean) => void;
  clearAutoTimer: () => void;
  failRefs: OlderFailRefs;
  isJumpLocked: () => boolean;
  onJumpLockedPending: () => void;
  fetchRange: (
    start: number,
    total: number,
    shouldCancel: () => boolean,
    anchorId: string | undefined,
  ) => Promise<{ items: RemoteMessage[]; total?: number; start?: number } | null>;
  waitForIdle: (snap: MessageWindow, fetchStart: number, items: readonly RemoteMessage[], resolvedStart?: number) => Promise<boolean>;
  enqueueWindowUpdate: (updater: (cur: MessageWindow) => MessageWindow | null) => Promise<unknown>;
  beforeApply: () => void;
  onAppliedRange: () => void;
  isVisible: () => boolean;
  autoNextDelayMs: number;
  autoErrorDelayMs: number;
  queueAutoLoad: (delayMs: number) => void;
};

/** 执行首屏后的整段前缀补全（有缺口或超大对话自动退回有界分页）。 */
export async function runSessionOlderRangeLoad(p: SessionOlderRangeLoadParams): Promise<void> {
  const snap = p.getWindow();
  if (p.isLoading() || snap.sessionId !== p.sessionId || !hasOlderMessages(snap)) return;
  if (p.auto && !shouldAutoWarmOlder(snap)) return;
  if (snap.gap || (p.auto ? snap.total > p.fullLoadMaxTotal : snap.start > p.fullLoadPage * 6)) {
    p.queueAutoLoad(0);
    return;
  }
  p.clearAutoTimer();
  p.startLoading();
  let failed = false;
  let loadedAny = false;
  try {
    const range = await p.fetchRange(
      snap.start,
      snap.total,
      () => !p.isOpActive() || (p.auto && !shouldAutoWarmOlder(p.getWindow())),
      snap.items[0]?.id,
    );
    if (!range) {
      failed = true;
      return;
    }
    if (!(await p.waitForIdle(snap, 0, range.items, range.start))) {
      // 定位事务抢占了空闲等待：这是被抢占而非失败，记 pending 交给跳转结束后恢复，
      // 不进入失败退避（否则一次跳转就会把后台/手动加载打进冷却）。
      if (p.isJumpLocked()) {
        p.onJumpLockedPending();
        return;
      }
      failed = p.isOpActive() && p.getWindow().sessionId === p.sessionId;
      return;
    }
    const commit = await commitOlderSlice({
      enqueueWindowUpdate: p.enqueueWindowUpdate,
      snap,
      fetchStart: 0,
      items: range.items,
      pageTotal: range.total,
      resolvedStart: range.start,
      sessionId: p.sessionId,
      auto: p.auto,
      isJumpLocked: p.isJumpLocked,
      onJumpLockedPending: p.onJumpLockedPending,
      beforeApply: p.beforeApply,
    });
    if (commit.outcome === 'applied' || commit.outcome === 'satisfied') {
      resetOlderFailure(p.failRefs);
      loadedAny = true;
      if (commit.outcome === 'applied') p.onAppliedRange();
    } else if (commit.outcome === 'race') {
      failed = true;
    }
  } catch {
    failed = true;
  } finally {
    finishOlderLoadCycle({
      isOpActive: p.isOpActive,
      setLoading: p.setLoading,
      clearAutoTimer: p.clearAutoTimer,
      failed,
      loadedAny,
      failRefs: p.failRefs,
      getWindow: p.getWindow,
      sessionId: p.sessionId,
      isVisible: p.isVisible,
      auto: p.auto,
      autoNextDelayMs: p.autoNextDelayMs,
      autoErrorDelayMs: p.autoErrorDelayMs,
      queueAutoLoad: p.queueAutoLoad,
    });
  }
}

export type JumpOlderPagingParams = {
  sessionId: string;
  targetMessageId: string;
  minStart?: number;
  keepPaging: () => boolean;
  getWindow: () => MessageWindow;
  getPageLimit: () => number;
  fetchPage: (
    fetchStart: number,
    limit: number,
    anchorId: string | undefined,
    expectedTotal: number,
  ) => Promise<{ items: RemoteMessage[]; total?: number; start?: number; anchorMissing?: boolean } | null>;
  onFetched: (items: RemoteMessage[]) => void;
  onAnchorMissing?: () => Promise<boolean>;
  enqueueWindowUpdate: (updater: (cur: MessageWindow) => MessageWindow | null) => Promise<unknown>;
  beforeApply: (hasGap: boolean) => void;
  /** 单页拉取偶发失败时的退避基数（ms，默认 JUMP_OLDER_RETRY_BASE_MS；0 表示无等待）。 */
  retryDelayMs?: number;
};

/**
 * 提问胶囊 / 回合目录跳转的跨历史批量补页器：
 *  - 支持数千条超长回合（不再受 200 小页硬截断限制）；
 *  - 在内存中攒批（最多 JUMP_OLDER_BATCH_PAGES 页，命中目标消息立即收批）后再原子提交，
 *    避免每拉一小页就触发一次全量消息折叠与整树重排导致主线程卡顿与定位超时；
 *  - 单页 RPC 抛错或返回空页时保留本批已成功前序页先行提交并按有限退避重试，不再静默
 *    抛断或白丢已拉历史。
 */
export async function runJumpOlderPaging(p: JumpOlderPagingParams): Promise<JumpOlderPagingOutcome> {
  const minStart = p.minStart ?? 0;
  const retryDelayMs = p.retryDelayMs ?? JUMP_OLDER_RETRY_BASE_MS;
  const waitRetry = async (attempt: number): Promise<void> => {
    const delay = retryDelayMs * Math.max(1, attempt);
    if (delay <= 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
  };
  let stalls = 0;
  let safetyPages = 0;
  const maxPages = Math.max(256, Math.ceil((p.getWindow().total || 1000) + 16));
  while (p.keepPaging() && hasOlderMessages(p.getWindow(), minStart) && safetyPages < maxPages) {
    const snap = p.getWindow();
    if (snap.sessionId !== p.sessionId) return 'cancelled';
    const gap = snap.gap != null && snap.gap.end > minStart ? snap.gap : undefined;
    let cursor = gap ? gap.end : snap.start;
    const floor = gap ? Math.max(minStart, gap.start) : minStart;
    let anchor = olderPageAnchorId(snap);
    let latestTotal = snap.total;
    let resolvedStart: number | undefined;
    const batch: RemoteMessage[] = [];
    let hitTarget = false;
    let anchorMissing = false;
    let fetchFailed = false;

    for (let b = 0; b < JUMP_OLDER_BATCH_PAGES && cursor > floor && p.keepPaging(); b++) {
      const chunk = p.getPageLimit();
      const fetchStart = Math.max(floor, cursor - chunk);
      const limit = cursor - fetchStart;
      if (limit <= 0) break;
      let page: { items: RemoteMessage[]; total?: number; start?: number; anchorMissing?: boolean } | null = null;
      try {
        page = await p.fetchPage(fetchStart, limit, anchor, latestTotal);
      } catch {
        fetchFailed = true;
        break;
      }
      safetyPages += 1;
      if (!p.keepPaging()) return 'cancelled';
      if (page?.anchorMissing) {
        anchorMissing = true;
        break;
      }
      if (!page) {
        fetchFailed = true;
        break;
      }
      if (typeof page.total === 'number') latestTotal = page.total;
      const clamped = clampOlderPageToMinStart(page, minStart);
      if (clamped.items.length === 0) {
        if (clamped.start != null && clamped.start <= minStart) {
          resolvedStart = clamped.start;
          cursor = clamped.start;
        }
        break;
      }
      p.onFetched(clamped.items);
      batch.splice(0, 0, ...clamped.items);
      anchor = clamped.items[0]!.id;
      cursor = typeof clamped.start === 'number' ? clamped.start : cursor - clamped.items.length;
      if (typeof clamped.start === 'number') resolvedStart = clamped.start;
      if (clamped.items.some((m) => m.id === p.targetMessageId)) {
        hitTarget = true;
        break;
      }
    }

    if (!p.keepPaging()) return 'cancelled';
    if (anchorMissing) {
      let ok = false;
      try {
        ok = Boolean(await p.onAnchorMissing?.());
      } catch {
        ok = false;
      }
      if (!p.keepPaging()) return 'cancelled';
      stalls = ok ? 0 : stalls + 1;
      if (stalls >= 3) return 'failed';
      if (!ok) await waitRetry(stalls);
      continue;
    }
    if (batch.length === 0 && (resolvedStart == null || resolvedStart > minStart)) {
      stalls += 1;
      if (stalls >= 3) return 'failed';
      await waitRetry(stalls);
      continue;
    }
    const prevStart = p.getWindow().start;
    const prevGapEnd = p.getWindow().gap?.end ?? -1;
    const commit = await commitOlderSlice({
      enqueueWindowUpdate: p.enqueueWindowUpdate,
      snap,
      fetchStart: cursor,
      items: batch,
      pageTotal: latestTotal,
      resolvedStart,
      minStart,
      sessionId: p.sessionId,
      auto: false,
      beforeApply: () => p.beforeApply(!!gap),
    });
    if (commit.outcome === 'applied' || commit.outcome === 'satisfied') {
      const w = p.getWindow();
      const moved = w.start !== prevStart || (w.gap?.end ?? -1) !== prevGapEnd;
      if (hitTarget) return 'hit';
      stalls = moved ? 0 : stalls + 1;
      if (stalls >= 3) return 'failed';
      if (fetchFailed || !moved) await waitRetry(Math.max(1, stalls));
      continue;
    }
    stalls += 1;
    if (stalls >= 3) return 'failed';
    await waitRetry(stalls);
  }
  if (p.getWindow().items.some((m) => m.id === p.targetMessageId)) return 'hit';
  if (!p.keepPaging()) return 'cancelled';
  return hasOlderMessages(p.getWindow(), minStart) ? 'failed' : 'exhausted';
}

export type InitialSessionItemsParams = {
  lowLatency: boolean;
  firstPaintTail: number;
  firstPaintBackfillMax: number;
  fullLoadMaxTotal: number;
  fullLoadPage: number;
  isAborted: () => boolean;
  hasVisibleActivity: (items: RemoteMessage[]) => boolean;
  loadTail: (limit: number) => Promise<{ total?: number; items?: RemoteMessage[] } | null | undefined>;
  fetchRange: (
    start: number,
    total: number,
    shouldCancel: () => boolean,
    anchorId: string | undefined,
  ) => Promise<{ items: RemoteMessage[] } | null>;
  getBackfillCount: (remaining: number) => number;
  fetchPage: (
    start: number,
    count: number,
    anchorId: string | undefined,
    total: number,
  ) => Promise<{ items: RemoteMessage[]; total?: number; start?: number; anchorMissing?: boolean } | null>;
  onFetched: (items: RemoteMessage[]) => void;
};

/**
 * 渐进式首屏取数：
 *  - 超长会话（> fullLoadMaxTotal）即便尾窗含 turn_end 也严格受 firstPaintBackfillMax 与
 *    AUTO_WARM_WINDOW_MAX 双重封顶，杜绝单轮上千条工具调用把首屏串行堵在空白加载态；
 *  - 向前补页一旦遇到锚点漂移/瞬时失败立即 break 保留已拿到的尾窗直出首屏，绝不丢弃重等 2.5s。
 */
export async function loadInitialSessionItems(
  p: InitialSessionItemsParams,
): Promise<{ items: RemoteMessage[]; totalNow: number } | null> {
  const r = await p.loadTail(p.firstPaintTail);
  if (p.isAborted()) return null;
  let items = Array.isArray(r?.items) ? r.items : [];
  let totalNow = typeof r?.total === 'number' ? r.total : items.length;

  if (p.lowLatency && items.length < totalNow && totalNow <= p.fullLoadMaxTotal) {
    const range = await p.fetchRange(
      Math.max(0, totalNow - items.length),
      totalNow,
      p.isAborted,
      items[0]?.id,
    );
    if (p.isAborted()) return null;
    if (range) {
      items = [...range.items, ...items];
    }
  }

  const allowFullTurnBackfill =
    totalNow <= p.fullLoadMaxTotal &&
    (items.some((m) => m.kind === 'turn_end') || !p.hasVisibleActivity(items));
  let backfills = 0;
  let cursor = Math.max(0, totalNow - items.length);
  while (
    items.length > 0 &&
    cursor > 0 &&
    !items.some((m) => m.kind === 'user') &&
    (allowFullTurnBackfill || (backfills < p.firstPaintBackfillMax && items.length < AUTO_WARM_WINDOW_MAX))
  ) {
    const count = p.getBackfillCount(cursor);
    if (count <= 0) break;
    let page: { items: RemoteMessage[]; total?: number; start?: number; anchorMissing?: boolean } | null = null;
    try {
      page = await p.fetchPage(cursor - count, count, items[0]!.id, totalNow);
    } catch {
      break;
    }
    if (p.isAborted()) return null;
    if (!page || page.anchorMissing || page.items.length === 0) break;
    if (typeof page.total === 'number' && page.total > totalNow) totalNow = page.total;
    p.onFetched(page.items);
    items = [...page.items, ...items];
    cursor = typeof page.start === 'number' ? page.start : Math.max(0, cursor - page.items.length);
    backfills += 1;
  }
  return p.isAborted() ? null : { items, totalNow };
}
