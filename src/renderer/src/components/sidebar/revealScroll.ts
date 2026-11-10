/**
 * 侧栏会话定位滚动 — **只滚侧栏列表自身**，不碰任何祖先或隐藏滚动容器。
 *
 * 背景（2026-11-10 用户实测）：从总控台点击会话后，侧栏定位出现两种错位：
 *   ① 目标行贴在列表底边 —— `scrollIntoView({ block: 'nearest' })` 的语义是
 *      「最小滚动」，目标在视口下方时只会把它的底边对齐到视口底边，上下都没有
 *      上下文；目标在上方时同理贴顶（还会被吸顶分组头盖住）。
 *   ② 目标行在折叠分组里时，列表本身纹丝不动 —— `.group-collapse-inner` 原先的
 *      `overflow: hidden` 同样是可编程滚动容器，`scrollIntoView` 会去滚这个
 *      0 高度的隐藏容器（scrollTop 不可见），列表不滚；分组展开后目标仍在视口外。
 *      （CSS 已同步改为 `overflow: clip`，但定位仍不能再用 scrollIntoView。）
 *
 * 因此这里改为：测出目标行在列表内容坐标系中的位置 → 居中 → 夹紧到可滚动范围
 * → 直接写列表的 scrollTop。折叠动画 / 分页放大 / 排序重排期间先等布局稳定，
 * 滚动后再留一个短校正窗口，布局把目标顶走时补一次滚动。用户一旦主动滚轮 /
 * 点按 / 键盘，立刻放弃校正，绝不和用户抢滚动位置。
 */

import { rlog } from '../../log/logger';

/** 目标行上下至少保留的上下文（px）：约一行 + 吸顶分组头高度。 */
export const REVEAL_CONTEXT_PX = 44;

/**
 * 「展开更多」分页被定位请求放大时，额外多渲染几行在目标行下方。
 * 只放大到 `idx + 1` 会让目标成为切片最后一行 —— 内容到此为止，居中永远被
 * 夹到列表底部（用户实测的「定位到底边」就是这么来的）。
 */
export const REVEAL_PAGE_CONTEXT_ROWS = 4;

/** 稳定判定：两次采样位置差小于该值（px）视为布局已停。 */
const SETTLE_EPSILON_PX = 0.5;
/** 布局稳定需要连续命中的采样次数。 */
const SETTLE_TICKS = 2;
/** 等待目标行出现 / 布局稳定的上限（ms）。 */
const SETTLE_TIMEOUT_MS = 1500;
/** 采样间隔（ms）。 */
const TICK_MS = 60;
/** 平滑滚动后第一次校正的等待（ms）——给 smooth 动画留出落定时间。 */
const SMOOTH_SETTLE_MS = 420;
/** 校正窗口内的采样间隔（ms）。 */
const CORRECTION_TICK_MS = 120;
/** 滚动后继续校正布局漂移的窗口（ms）。 */
const CORRECTION_WINDOW_MS = 900;
/** 最多补滚次数（避免与布局动画互相拉扯）。 */
const MAX_CORRECTIONS = 2;

export interface RevealRowMetrics {
  /** 行顶相对滚动内容顶部的偏移（px）。 */
  top: number;
  /** 行高（px）。 */
  height: number;
  /** 滚动容器可视高度（px）。 */
  viewportHeight: number;
  /** 当前滚动位置（px）。 */
  scrollTop: number;
  /** 滚动容器内容总高度（px）。 */
  scrollHeight: number;
}

/** 目标行是否已落在「上下都有上下文」的舒适区内。 */
export function isRowInRevealComfort(m: RevealRowMetrics): boolean {
  // jsdom / 容器尚未布局时没有可用的可视高度：此时不做判断，交给后续采样。
  if (m.viewportHeight <= 0) return true;
  const top = m.top - m.scrollTop;
  const bottom = top + m.height;
  return top >= REVEAL_CONTEXT_PX && bottom <= m.viewportHeight - REVEAL_CONTEXT_PX;
}

/** 目标行居中时的 scrollTop（夹在可滚动范围内；列表首尾自然贴边）。 */
export function revealScrollTop(m: RevealRowMetrics): number {
  const max = Math.max(0, m.scrollHeight - m.viewportHeight);
  const centered = m.top - (m.viewportHeight - m.height) / 2;
  return Math.min(Math.max(0, centered), max);
}

/** 读目标行在滚动容器内容坐标系中的几何（不依赖 offsetParent 链）。 */
export function measureRevealRow(
  scroller: HTMLElement,
  row: HTMLElement,
): { top: number; height: number } {
  const s = scroller.getBoundingClientRect();
  const r = row.getBoundingClientRect();
  return { top: r.top - s.top + scroller.scrollTop, height: r.height };
}

export function readRevealMetrics(scroller: HTMLElement, row: HTMLElement): RevealRowMetrics {
  const { top, height } = measureRevealRow(scroller, row);
  return {
    top,
    height,
    viewportHeight: scroller.clientHeight,
    scrollTop: scroller.scrollTop,
    scrollHeight: scroller.scrollHeight,
  };
}

/**
 * 目标不在舒适区时滚到居中位置；返回是否真的发起了滚动。
 *
 * 用 `scrollTo` 而不是 `scrollIntoView`：后者会连带滚动所有可滚祖先（包括
 * 折叠组的 `overflow: hidden` 内层与主视图的 overflow-clip 容器），本项目
 * 已有同类事故与统一口径（`Select.tsx` / `RightDock.tsx` 均手写只滚自身）。
 */
export function scrollRowIntoComfort(
  scroller: HTMLElement,
  row: HTMLElement,
  behavior: ScrollBehavior = 'smooth',
): boolean {
  const m = readRevealMetrics(scroller, row);
  if (isRowInRevealComfort(m)) return false;
  const top = revealScrollTop(m);
  // 已到可滚动极限（列表首尾）：再写也是同一个位置，直接收手。
  if (Math.abs(top - scroller.scrollTop) < 1) return false;
  scroller.scrollTo({ top, behavior });
  return true;
}

/** 按 `data-session-id` 找行；不用 CSS.escape（jsdom 无 CSS 全局，且 id 可能带引号）。 */
function findSessionRow(scroller: HTMLElement, sessionId: string): HTMLElement | null {
  for (const row of scroller.querySelectorAll<HTMLElement>('[data-session-id]')) {
    if (row.dataset.sessionId === sessionId) return row;
  }
  return null;
}

export interface RevealSidebarSessionOptions {
  /** 侧栏列表滚动容器（延迟取，兼容 ref 尚未挂载 / 重挂）。 */
  getScroller: () => HTMLElement | null;
  sessionId: string;
}

/**
 * 启动一次侧栏定位。返回取消函数（组件卸载 / 新定位请求时调用）。
 *
 * 时序：60ms 采样一次目标行的内容坐标；连续两次不变才认为布局稳定（分组展开
 * 动画、分页放大、排序重排都会让坐标持续变化）。稳定后若目标已在舒适区就不滚
 * （避免「本来就在眼前却被强行甩到中间」）；否则居中滚动，并在随后 900ms 内
 * 继续采样，布局把目标顶走时补滚（最多 2 次）。
 */
export function revealSidebarSession(opts: RevealSidebarSessionOptions): () => void {
  const startedAt = Date.now();
  let cancelled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let scroller: HTMLElement | null = null;
  let lastTop: number | null = null;
  let lastScrollHeight: number | null = null;
  let stableTicks = 0;
  let scrolled = false;
  let corrections = 0;
  let lastScrollTop: number | null = null;

  const cleanup = (): void => {
    if (cancelled) return;
    cancelled = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    if (scroller) {
      scroller.removeEventListener('wheel', onUserInput);
      scroller.removeEventListener('pointerdown', onUserInput);
      scroller.removeEventListener('touchstart', onUserInput);
      scroller.removeEventListener('keydown', onUserInput);
    }
  };

  /** 用户主动操作滚动区：立即放弃校正（含在途平滑滚动的后续补滚）。 */
  function onUserInput(): void {
    cleanup();
  }

  const schedule = (ms: number): void => {
    if (cancelled) return;
    timer = setTimeout(tick, ms);
  };

  const tick = (): void => {
    timer = undefined;
    if (cancelled) return;
    const elapsed = Date.now() - startedAt;

    if (!scroller) {
      scroller = opts.getScroller();
      if (!scroller) {
        if (elapsed < SETTLE_TIMEOUT_MS) schedule(TICK_MS);
        else cleanup();
        return;
      }
      scroller.addEventListener('wheel', onUserInput, { passive: true });
      scroller.addEventListener('pointerdown', onUserInput, { passive: true });
      scroller.addEventListener('touchstart', onUserInput, { passive: true });
      scroller.addEventListener('keydown', onUserInput);
    }

    const row = findSessionRow(scroller, opts.sessionId);
    if (!row) {
      // 分页切片 / 折叠分支展开后才会挂载：在超时前持续重试。
      if (elapsed < SETTLE_TIMEOUT_MS) schedule(TICK_MS);
      else {
        rlog.debug('ui.sidebar', 'reveal row not found', { sessionId: opts.sessionId, elapsed });
        cleanup();
      }
      return;
    }

    const metrics = readRevealMetrics(scroller, row);

    if (!scrolled) {
      // 行坐标与内容总高都要稳定：折叠组展开时行坐标可能不动（行在 0 高度内层里
      // 仍按正常偏移布局），但 scrollHeight 在持续增长 —— 此时滚会被 maxScroll
      // 夹到列表底部，等展开完再滚才能一次居中。
      const topStable = lastTop !== null && Math.abs(metrics.top - lastTop) < SETTLE_EPSILON_PX;
      const heightStable =
        lastScrollHeight !== null && Math.abs(scroller.scrollHeight - lastScrollHeight) < 1;
      if (topStable && heightStable) stableTicks += 1;
      else stableTicks = 0;
      lastTop = metrics.top;
      lastScrollHeight = scroller.scrollHeight;

      if (stableTicks < SETTLE_TICKS && elapsed < SETTLE_TIMEOUT_MS) {
        schedule(TICK_MS);
        return;
      }

      if (!scrollRowIntoComfort(scroller, row, 'smooth')) {
        // 已在舒适区，或已到滚动极限：无需后续校正。
        cleanup();
        return;
      }
      rlog.debug('ui.sidebar', 'reveal scroll', {
        sessionId: opts.sessionId,
        rowTop: metrics.top,
        rowHeight: metrics.height,
        viewportHeight: metrics.viewportHeight,
        scrollTop: metrics.scrollTop,
        scrollHeight: metrics.scrollHeight,
      });
      scrolled = true;
      lastScrollTop = scroller.scrollTop;
      schedule(SMOOTH_SETTLE_MS);
      return;
    }

    // 校正窗口：折叠展开 / 分页重排 / 排序变化可能把目标顶走。
    if (elapsed > SETTLE_TIMEOUT_MS + CORRECTION_WINDOW_MS || corrections >= MAX_CORRECTIONS) {
      cleanup();
      return;
    }
    // 平滑滚动还在途中：先让动画跑完，别用即时落点把它打断（长距离 smooth 可 >420ms）。
    if (lastScrollTop !== null && Math.abs(scroller.scrollTop - lastScrollTop) > 0.5) {
      lastScrollTop = scroller.scrollTop;
      schedule(CORRECTION_TICK_MS);
      return;
    }
    lastScrollTop = scroller.scrollTop;
    if (!isRowInRevealComfort(metrics)) {
      // 补滚用即时落点：在途 smooth 动画未结束时也能一次收口。
      if (scrollRowIntoComfort(scroller, row, 'auto')) corrections += 1;
    }
    schedule(CORRECTION_TICK_MS);
  };

  schedule(TICK_MS);
  return cleanup;
}
