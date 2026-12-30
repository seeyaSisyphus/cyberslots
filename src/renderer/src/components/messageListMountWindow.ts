/**
 * messageListMountWindow — MessageList 双向渐进挂载与搜索锚点窗口纯计算模块。
 *
 * 解决问题：
 *   旧实现在搜索命中（searchHighlight）命中老消息时直接将挂载起点置 0，导致 4000+ 条
 *   历史一次性同步挂载并引发 2s+ 渲染长任务。改为「锚点周边窗口挂载 [start, end) +
 *   上下双占位按需补挂」：首次定位仅挂锚点前后各 20 条（~41 项），消费 searchHighlight 后
 *   维持窗口不弹回，向上/向下滚动按批扩展，点击「回到底部」一键切回尾部 40 项。
 */

export const PROGRESSIVE_INITIAL_TAIL = 40;
export const PROGRESSIVE_BATCH_SIZE = 12;
/** 占位已直接露出在可视区内（如拖滚动条到顶 / 按 Home / 超短尾批不够一屏）时的加速批大小。 */
export const PROGRESSIVE_FAST_BATCH_SIZE = 32;
/** 双向有界 DOM 窗口回收目标容量与滞回触发上限（防来回滚动在边界抖动震荡，同时保证 10k 历史往返滚动 DOM 恒有界）。 */
export const PROGRESSIVE_MAX_MOUNTED = 96;
export const PROGRESSIVE_EVICT_TRIGGER = 112;
/** 搜索/跳转锚点窗口：目标前后各预留的项数（总窗约 41 项，与常规尾挂体量一致）。 */
export const PROGRESSIVE_ANCHOR_BEFORE = 20;
export const PROGRESSIVE_ANCHOR_AFTER = 20;
/** 锚点贴近首/尾边缘时的吸附阈值：余量 ≤ 12 项直接贴边，避免制造极短无意义占位。 */
export const PROGRESSIVE_EDGE_SNAP = 12;
/** 仅在离底上滑接近占位时按需扩展：静止停在底部时不空跑后台批次。 */
export const PROGRESSIVE_PRELOAD_MARGIN = '600px 0px';
/** 用户主动逼近占位触发懒加载时的 idle 截止窗口（ms）。 */
export const PROGRESSIVE_IDLE_TIMEOUT_MS = 180;
export const PROGRESSIVE_PLACEHOLDER_ITEM_PX = 64;
export const PROGRESSIVE_PLACEHOLDER_MAX_PX = 4800;
export const DIRECT_OVERSHOOT_EPS_PX = 1;

export interface MountWindowState {
  sessionId: string;
  hydrated: boolean;
  seeded: boolean;
  /** 已挂载区间的起始下标（含）。 */
  start: number;
  /** 已挂载区间的结束下标（不含）；`null` 表示贴合 `items.length`（常规尾挂态）。 */
  end: number | null;
}

export interface EffectiveWindowInput {
  progressiveMount: boolean;
  sessionId: string;
  hydrated: boolean;
  itemsLength: number;
  targetStart: number;
  lastPinnable: number;
  hasRestoreRatio: boolean;
  /** 锚点滚动恢复目标项下标（优先级低于搜索高亮，高于旧比例全挂回落），打开局部 41 项锚点窗而非全挂。 */
  restoreAnchorIndex?: number;
  highlightIndex: number;
  mountState: MountWindowState;
}

export interface EffectiveWindowResult {
  start: number;
  /** 归一化后的闭开区间上界，恒落在 `[start, itemsLength]`。 */
  end: number;
  /** `true` 表示已贴合队列尾部（无需底部占位）。 */
  endPinned: boolean;
  isMountReset: boolean;
  /** 当前窗口是否处于锚点局部窗口态（或本次因锚点定位触发）。 */
  anchored: boolean;
  /** 本次渲染是否因运行时 `highlightIndex` 落在当前已挂窗口外而重定位。 */
  recentered: boolean;
}

/** 计算包含目标 `highlightIndex` 的局部锚点窗口 `[start, end)`（`end === null` 代表贴尾）。 */
export function computeAnchorWindow(
  itemsLength: number,
  highlightIndex: number,
  targetStart: number,
): { start: number; end: number | null } {
  if (itemsLength <= PROGRESSIVE_INITIAL_TAIL || highlightIndex < 0 || highlightIndex >= itemsLength) {
    return { start: 0, end: null };
  }
  const safeTargetStart = Math.max(0, Math.min(targetStart, itemsLength));
  if (highlightIndex >= safeTargetStart) {
    let start = Math.min(safeTargetStart, Math.max(0, highlightIndex - PROGRESSIVE_ANCHOR_BEFORE));
    if (start <= PROGRESSIVE_EDGE_SNAP) start = 0;
    return { start, end: null };
  }
  let start = Math.max(0, highlightIndex - PROGRESSIVE_ANCHOR_BEFORE);
  let end = Math.min(
    itemsLength,
    Math.max(highlightIndex + PROGRESSIVE_ANCHOR_AFTER + 1, start + PROGRESSIVE_INITIAL_TAIL),
  );
  if (end >= itemsLength - PROGRESSIVE_EDGE_SNAP) {
    end = itemsLength;
    start = Math.min(start, Math.max(0, itemsLength - PROGRESSIVE_INITIAL_TAIL));
  }
  if (start <= PROGRESSIVE_EDGE_SNAP) {
    start = 0;
    end = Math.min(itemsLength, Math.max(end, PROGRESSIVE_INITIAL_TAIL));
    if (end >= itemsLength - PROGRESSIVE_EDGE_SNAP) {
      end = itemsLength;
    }
  }
  return { start, end: end >= itemsLength ? null : end };
}

/** 构造会话初始 `mountState`。 */
export function createInitialMountWindow(opts: {
  progressiveMount: boolean;
  sessionId: string;
  hydrated: boolean;
  itemsLength: number;
  targetStart: number;
  hasRestoreRatio: boolean;
  restoreAnchorIndex?: number;
  highlightIndex: number;
}): MountWindowState {
  const {
    progressiveMount,
    sessionId,
    hydrated,
    itemsLength,
    targetStart,
    hasRestoreRatio,
    restoreAnchorIndex = -1,
    highlightIndex,
  } = opts;
  const seeded = itemsLength > 0;
  if (!progressiveMount || itemsLength <= PROGRESSIVE_INITIAL_TAIL) {
    return { sessionId, hydrated, seeded, start: 0, end: null };
  }
  if (highlightIndex >= 0) {
    const win = computeAnchorWindow(itemsLength, highlightIndex, targetStart);
    return { sessionId, hydrated, seeded, start: win.start, end: win.end };
  }
  if (restoreAnchorIndex >= 0) {
    const win = computeAnchorWindow(itemsLength, restoreAnchorIndex, targetStart);
    return { sessionId, hydrated, seeded, start: win.start, end: win.end };
  }
  if (hasRestoreRatio) {
    return { sessionId, hydrated, seeded, start: 0, end: null };
  }
  return { sessionId, hydrated, seeded, start: targetStart, end: null };
}

/** 根据当前状态与目标锚点派生本帧生效的挂载窗口 `[start, end)`。 */
export function resolveEffectiveWindow(input: EffectiveWindowInput): EffectiveWindowResult {
  const {
    progressiveMount,
    sessionId,
    hydrated,
    itemsLength,
    targetStart,
    lastPinnable,
    hasRestoreRatio,
    restoreAnchorIndex = -1,
    highlightIndex,
    mountState,
  } = input;

  if (!progressiveMount) {
    return { start: 0, end: itemsLength, endPinned: true, isMountReset: false, anchored: false, recentered: false };
  }

  const isMountReset =
    mountState.sessionId !== sessionId ||
    (!mountState.hydrated && hydrated) ||
    (!mountState.seeded && hydrated && itemsLength > PROGRESSIVE_INITIAL_TAIL);

  if (itemsLength <= PROGRESSIVE_INITIAL_TAIL) {
    return { start: 0, end: itemsLength, endPinned: true, isMountReset, anchored: false, recentered: false };
  }

  if (isMountReset) {
    if (highlightIndex >= 0) {
      const win = computeAnchorWindow(itemsLength, highlightIndex, targetStart);
      return {
        start: win.start,
        end: win.end ?? itemsLength,
        endPinned: win.end === null,
        isMountReset: true,
        anchored: true,
        recentered: false,
      };
    }
    if (restoreAnchorIndex >= 0) {
      const win = computeAnchorWindow(itemsLength, restoreAnchorIndex, targetStart);
      return {
        start: win.start,
        end: win.end ?? itemsLength,
        endPinned: win.end === null,
        isMountReset: true,
        anchored: true,
        recentered: false,
      };
    }
    if (hasRestoreRatio) {
      return { start: 0, end: itemsLength, endPinned: true, isMountReset: true, anchored: false, recentered: false };
    }
    return {
      start: targetStart,
      end: itemsLength,
      endPinned: true,
      isMountReset: true,
      anchored: false,
      recentered: false,
    };
  }

  const curEndPinned = mountState.end === null || mountState.end >= itemsLength;
  const curEnd = curEndPinned ? itemsLength : Math.max(1, Math.min(mountState.end!, itemsLength));
  const curStart =
    mountState.start <= 0
      ? 0
      : mountState.start >= curEnd
        ? curEndPinned
          ? Math.max(0, Math.min(targetStart, curEnd - 1))
          : Math.max(0, curEnd - PROGRESSIVE_INITIAL_TAIL)
        : curEndPinned && lastPinnable >= 0
          ? Math.min(mountState.start, lastPinnable)
          : Math.min(mountState.start, curEnd - 1);

  if (highlightIndex >= 0 && highlightIndex < itemsLength) {
    if (highlightIndex >= curStart && highlightIndex < curEnd) {
      return {
        start: curStart,
        end: curEnd,
        endPinned: curEndPinned,
        isMountReset: false,
        anchored: !curEndPinned || curStart > 0,
        recentered: false,
      };
    }
    const win = computeAnchorWindow(itemsLength, highlightIndex, targetStart);
    if (curEndPinned && win.end === null) {
      return {
        start: Math.min(curStart, win.start),
        end: itemsLength,
        endPinned: true,
        isMountReset: false,
        anchored: true,
        recentered: true,
      };
    }
    return {
      start: win.start,
      end: win.end ?? itemsLength,
      endPinned: win.end === null,
      isMountReset: false,
      anchored: true,
      recentered: true,
    };
  }

  return {
    start: curStart,
    end: curEnd,
    endPinned: curEndPinned,
    isMountReset: false,
    anchored: !curEndPinned,
    recentered: false,
  };
}

/** 计算占位块高度（上下对称封顶 4800px）。 */
export function placeholderHeightPx(hiddenCount: number): number {
  if (hiddenCount <= 0) return 0;
  return Math.min(hiddenCount * PROGRESSIVE_PLACEHOLDER_ITEM_PX, PROGRESSIVE_PLACEHOLDER_MAX_PX);
}

/** 向上扩展前缀批次并执行有界底部回收（受滞回阈值、选区保护与高亮保护约束）。 */
export function stepPrefixWindow(
  curStart: number,
  curEndState: number | null,
  itemsLength: number,
  batchSize: number,
  opts?: { protectedMax?: number; keepTail?: boolean },
): { start: number; end: number | null; evictedBottom: boolean } {
  const nextStart = Math.max(0, curStart - batchSize);
  const curEnd = curEndState === null ? itemsLength : Math.min(itemsLength, curEndState);
  let nextEnd = curEnd;
  let evictedBottom = false;
  if (!opts?.keepTail && nextEnd - nextStart > PROGRESSIVE_EVICT_TRIGGER) {
    const floorEnd = Math.max(
      nextStart + PROGRESSIVE_MAX_MOUNTED,
      opts?.protectedMax != null && opts.protectedMax >= 0 ? opts.protectedMax + 1 : 0,
    );
    const trimmed = Math.min(itemsLength, floorEnd);
    if (trimmed < nextEnd && itemsLength - trimmed > PROGRESSIVE_EDGE_SNAP) {
      nextEnd = trimmed;
      evictedBottom = true;
    }
  }
  return {
    start: nextStart,
    end: nextEnd >= itemsLength ? null : nextEnd,
    evictedBottom,
  };
}

/** 向下扩展后缀批次并执行有界顶部回收（受滞回阈值、选区保护与高亮保护约束）。 */
export function stepSuffixWindow(
  curStart: number,
  curEndState: number | null,
  itemsLength: number,
  batchSize: number,
  opts?: { protectedMin?: number },
): { start: number; end: number | null; evictedTop: boolean } {
  if (curEndState === null) {
    return { start: curStart, end: null, evictedTop: false };
  }
  const rawNextEnd = curEndState + batchSize;
  const nextEnd = rawNextEnd >= itemsLength - PROGRESSIVE_EDGE_SNAP ? itemsLength : Math.min(itemsLength, rawNextEnd);
  let nextStart = curStart;
  let evictedTop = false;
  if (nextEnd - nextStart > PROGRESSIVE_EVICT_TRIGGER) {
    let candidateStart = Math.max(0, nextEnd - PROGRESSIVE_MAX_MOUNTED);
    if (opts?.protectedMin != null && opts.protectedMin >= 0) {
      candidateStart = Math.min(candidateStart, opts.protectedMin);
    }
    if (candidateStart > nextStart && candidateStart > PROGRESSIVE_EDGE_SNAP) {
      nextStart = candidateStart;
      evictedTop = true;
    }
  }
  return {
    start: nextStart,
    end: nextEnd >= itemsLength ? null : nextEnd,
    evictedTop,
  };
}

/**
 * 尾挂态（`end === null`）实时追加有界顶部回收：
 * 当流式输出持续追加使已挂区间 `itemsLength - curStart` 超过滞回触发上限 `PROGRESSIVE_EVICT_TRIGGER` (112) 时，
 * 将 `start` 向 `itemsLength - PROGRESSIVE_MAX_MOUNTED` (96) 推进（受选区/高亮/视口首项 `protectedMin` 保护），
 * 防止常规直播流式输出把 DOM 撑到 `40 + K` 无界增长。
 */
export function evictTailPinnedTop(
  curStart: number,
  curEndState: number | null,
  itemsLength: number,
  opts?: { protectedMin?: number },
): { start: number; end: null; evictedTop: boolean } {
  if (curEndState !== null || itemsLength - curStart <= PROGRESSIVE_EVICT_TRIGGER) {
    return { start: curStart, end: null, evictedTop: false };
  }
  let candidateStart = Math.max(0, itemsLength - PROGRESSIVE_MAX_MOUNTED);
  if (opts?.protectedMin != null && opts.protectedMin >= 0) {
    candidateStart = Math.min(candidateStart, opts.protectedMin);
  }
  if (candidateStart > curStart && candidateStart > PROGRESSIVE_EDGE_SNAP) {
    return { start: candidateStart, end: null, evictedTop: true };
  }
  return { start: curStart, end: null, evictedTop: false };
}

/** 尾挂态有界回收状态迁移器（收拢全部条件判断，保持 MessageList 分支零增长）。 */
export function nextMountStateAfterTailEvict(
  prev: MountWindowState,
  params: {
    sessionId: string;
    hydrated: boolean;
    effectiveStart: number;
    itemsLength: number;
    protectedMin?: number;
  },
): MountWindowState {
  if (prev.sessionId !== params.sessionId || prev.hydrated !== params.hydrated || prev.end !== null) {
    return prev;
  }
  const nextWin = evictTailPinnedTop(Math.max(prev.start, params.effectiveStart), prev.end, params.itemsLength, {
    protectedMin: params.protectedMin,
  });
  return nextWin.evictedTop && nextWin.start !== prev.start
    ? { ...prev, start: nextWin.start, end: null }
    : prev;
}

/** 判定当前渲染态是否满足尾挂态有界顶部回收触发前提。 */
export function canEvictTailPinnedWindow(params: {
  progressiveMount: boolean;
  hydrated: boolean;
  jumpSettling: boolean;
  shouldLoadPrefix: boolean;
  endPinned: boolean;
  itemsLength: number;
  effectiveStart: number;
  /** 比例恢复全挂态：首帧必须保留完整历史供 `useStickToBottom` 按比例定位，回收会把落点算歪。 */
  hasRestoreRatio: boolean;
}): boolean {
  return (
    params.progressiveMount &&
    params.hydrated &&
    !params.jumpSettling &&
    !params.shouldLoadPrefix &&
    params.endPinned &&
    !params.hasRestoreRatio &&
    params.itemsLength - params.effectiveStart > PROGRESSIVE_EVICT_TRIGGER
  );
}

/** 严格分离 + 1px 亚像素余量：判断占位元素是否已远离滚动容器视口外，供直露态 rAF 及时让出。 */
export function isPlaceholderOutsideRoot(el: HTMLElement | null, root: HTMLElement | null): boolean {
  if (!el) return false;
  const elRect = el.getBoundingClientRect();
  if (elRect.height <= 0) return false;
  const rootRect = root ? root.getBoundingClientRect() : null;
  const rootTop = rootRect ? rootRect.top : 0;
  const rootBottom = rootRect ? rootRect.bottom : (typeof window !== 'undefined' ? window.innerHeight : 0);
  const hasRootLayout = rootRect ? rootRect.height > 0 : rootBottom > 0;
  if (!hasRootLayout) return false;
  return elRect.bottom < rootTop - DIRECT_OVERSHOOT_EPS_PX || elRect.top > rootBottom + DIRECT_OVERSHOOT_EPS_PX;
}
