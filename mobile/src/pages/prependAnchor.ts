/**
 * prependAnchor — 移动端长对话按需前插的零跳变滚动锚定与惯性避让辅助模块。
 *
 * 解决两类画面位置跳变（`.session-scroll` 已声明 `overflow-anchor: none`）：
 *  1. **加载完成前用户正在滑动（触摸拖拽 / 离手惯性滚动）**：
 *     在手指触屏或中段惯性滚动飞行期间直接向顶部插入 DOM 并写 `scrollTop`，
 *     Chromium / WebKit 会强制同步主线程滚动偏移、当场掐断原生惯性并抹掉合成器线程
 *     尚未同步的用户位移。`isPrependScrollBusy` / `waitForPrependIdle` 将前插提交延后至
 *     手势释放且中段惯性停稳（已贴顶壁 ≤4px 或贴底缘时惯性已自然终止，零等待直落）。
 *  2. **边界回合补全导致首项折叠改座或整段归并（外层 Worked for 任务链收拢）**：
 *     单锚点一旦被并入 `worked-*` / `tools-*` 即退回 `scrollHeight` 差，造成数百至数千 px
 *     错补。`capturePrependSnapshot` 从视口最上方可见项起采集多候选锚点队列（首项若为
 *     边界折叠组/工具组自动顺延），`applyPrependCompensation` 按序锁定首个存活锚点同帧归位。
 */

/** 前插补偿候选锚点上限：覆盖边界回合多阶段过程块被外层 Worked for 一次性收拢的场景。 */
export const PREP_ANCHOR_MAX = 6;
/** 离底兜底视口锚点备选数量（契约 201）。 */
export const VIEW_ANCHOR_MAX = 4;
/** 距上次用户 scroll 事件多久内视为视口仍在运动中（契约 201）。 */
export const VIEW_ANCHOR_QUIET_MS = 160;
/** 运动中仅修正超过该阈值的真实布局位移（契约 201）。 */
export const VIEW_ANCHOR_MOVING_MIN_PX = 24;
/** 前插提交避让中段惯性滚动的静默窗口（ms）。 */
export const PREPEND_SCROLL_QUIET_MS = 120;

const PREPEND_POLL_MS = 32;
const PREPEND_TOUCH_MAX_WAIT_MS = 2_400;
const PREPEND_FLING_MAX_WAIT_MS = 720;
const BOUNDARY_GROUP_KEY_RE = /^(worked-|tools-)/;

export interface PrependAnchorEntry {
  key: string;
  /** viewport=false 时为内容坐标（itemTopInContent）；viewport=true 时为视口坐标（rect.top）。 */
  top: number;
}

export interface PrependAnchorSnapshot {
  anchors: PrependAnchorEntry[];
  viewport: boolean;
  fallbackHeight: number;
}

export interface ViewAnchorEntry {
  key: string;
  top: number;
}

export interface PrependIdleCheckOptions {
  getScroller: () => HTMLElement | null;
  isTouchActive: () => boolean;
  getLastUserScrollAt: () => number;
  shouldAbort: () => boolean;
  bottomEdgePx?: number;
}

/**
 * 收集滚动内容区顶层 `[data-item-key]` 渲染项节点。
 * 优先走直接子层（O(渲染项数)，跳过 Markdown/代码块/工具卡内部数万后代节点扫描），
 * 结构不匹配时回退 `querySelectorAll`。
 */
export function collectItemNodes(content: HTMLElement): HTMLElement[] {
  const topChildren = content.children;
  for (let i = 0; i < topChildren.length; i++) {
    const child = topChildren[i] as HTMLElement;
    if (child.dataset?.itemKey) {
      const out: HTMLElement[] = [];
      for (let j = i; j < topChildren.length; j++) {
        const c = topChildren[j] as HTMLElement;
        if (c.dataset?.itemKey) out.push(c);
      }
      return out;
    }
    const firstGrand = child.firstElementChild as HTMLElement | null;
    if (firstGrand?.dataset?.itemKey) {
      const grand = child.children;
      const out: HTMLElement[] = [];
      for (let j = 0; j < grand.length; j++) {
        const g = grand[j] as HTMLElement;
        if (g.dataset?.itemKey) out.push(g);
      }
      if (out.length > 0) return out;
    }
  }
  return Array.from(content.querySelectorAll<HTMLElement>('[data-item-key]'));
}

/** 内容坐标（相对滚动容器内容顶部，不受视口/软键盘高度变化影响）。 */
export function itemTopInContent(el: HTMLElement, item: HTMLElement): number {
  return item.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop;
}

/** 二分定位首个 `bottom > line` 的可见项下标（单调性不成立时自动线性回退）。 */
function findFirstVisibleIndex(nodes: readonly HTMLElement[], line: number): number {
  if (nodes.length === 0) return -1;
  let lo = 0;
  let hi = nodes.length - 1;
  let hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (nodes[mid]!.getBoundingClientRect().bottom > line) {
      hit = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  if (hit < 0 || nodes[hit]!.getBoundingClientRect().bottom <= line) {
    hit = -1;
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i]!.getBoundingClientRect().bottom > line) {
        hit = i;
        break;
      }
    }
  }
  return hit;
}

/**
 * 在提交窗口变更前最后一刻采集前插锚点快照：
 *  - 普通前插：从视口内最上方可见渲染项起采集最多 `PREP_ANCHOR_MAX` 个候选内容坐标，
 *    若命中窗口首条 `worked-*` / `tools-*`（补全边界回合时会改座或换 key）自动顺延一项；
 *  - gap 回填：从 `preferredKey` 起采集候选视口坐标。
 */
export function capturePrependSnapshot(
  el: HTMLElement | null,
  content: HTMLElement | null,
  opts: { preferredKey?: string | null; viewport?: boolean } = {},
): PrependAnchorSnapshot | null {
  if (!el || !content) return null;
  const viewport = opts.viewport === true;
  const fallbackHeight = el.scrollHeight;
  const nodes = collectItemNodes(content);
  if (nodes.length === 0) {
    return { anchors: [], viewport, fallbackHeight };
  }
  const elTop = el.getBoundingClientRect().top;
  const scrollTop = el.scrollTop;

  let startIdx = -1;
  if (opts.preferredKey) {
    for (let i = 0; i < nodes.length; i++) {
      if (nodes[i]!.dataset.itemKey === opts.preferredKey) {
        startIdx = i;
        break;
      }
    }
  } else {
    startIdx = findFirstVisibleIndex(nodes, elTop + 1);
    if (startIdx === 0 && nodes.length > 1 && BOUNDARY_GROUP_KEY_RE.test(nodes[0]!.dataset.itemKey ?? '')) {
      startIdx = 1;
    }
  }

  const anchors: PrependAnchorEntry[] = [];
  if (startIdx >= 0) {
    for (let i = startIdx; i < nodes.length && anchors.length < PREP_ANCHOR_MAX; i++) {
      const node = nodes[i]!;
      const key = node.dataset.itemKey;
      if (!key) continue;
      // 非首项候选照常纳入；仅窗口最首条折叠组/工具组可能因前插改座产生欠补。
      if (i === 0 && nodes.length > 1 && !opts.preferredKey && BOUNDARY_GROUP_KEY_RE.test(key)) continue;
      const rectTop = node.getBoundingClientRect().top;
      anchors.push({ key, top: viewport ? rectTop : rectTop - elTop + scrollTop });
    }
  }
  return { anchors, viewport, fallbackHeight };
}

/**
 * 前插提交后的同帧零位移补偿（`useLayoutEffect` 内调用）：
 * 按候选顺序取首个仍在 DOM 中的锚点归位；全部因折叠消失时回退 `scrollHeight` 差。
 * 亚像素差（`< 0.5px`）零写入，避免 Chromium 下 `scrollTop += 0` 腰斩在途平滑滚动。
 */
export function applyPrependCompensation(
  el: HTMLElement,
  content: HTMLElement,
  snap: PrependAnchorSnapshot | null,
): { handled: boolean; appliedDelta: number } {
  if (!snap) return { handled: false, appliedDelta: 0 };
  const writeDelta = (delta: number): number => {
    if (!Number.isFinite(delta) || Math.abs(delta) < 0.5) return 0;
    const prev = el.scrollTop;
    el.scrollTop = prev + delta;
    return el.scrollTop - prev;
  };

  if (snap.anchors.length > 0) {
    const nodes = collectItemNodes(content);
    const byKey = new Map<string, HTMLElement>();
    for (const n of nodes) {
      const k = n.dataset.itemKey;
      if (k) byKey.set(k, n);
    }
    const elTop = el.getBoundingClientRect().top;
    const scrollTop = el.scrollTop;
    for (const a of snap.anchors) {
      const node = byKey.get(a.key);
      if (!node) continue;
      const nextTop = snap.viewport
        ? node.getBoundingClientRect().top
        : node.getBoundingClientRect().top - elTop + scrollTop;
      return { handled: true, appliedDelta: writeDelta(nextTop - a.top) };
    }
    return { handled: true, appliedDelta: writeDelta(el.scrollHeight - snap.fallbackHeight) };
  }

  if (!snap.viewport) {
    return { handled: true, appliedDelta: writeDelta(el.scrollHeight - snap.fallbackHeight) };
  }
  return { handled: false, appliedDelta: 0 };
}

/** 立即采样视口顶部附近的渲染项及其视口坐标（供 rAF 采样与前插补偿后同步刷新共用）。 */
export function sampleViewAnchorsNow(el: HTMLElement | null, content: HTMLElement | null): ViewAnchorEntry[] {
  if (!el || !content) return [];
  const nodes = collectItemNodes(content);
  if (nodes.length === 0) return [];
  const hit = findFirstVisibleIndex(nodes, el.getBoundingClientRect().top + 1);
  if (hit < 0) return [];
  const out: ViewAnchorEntry[] = [];
  for (let i = hit; i < nodes.length && out.length < VIEW_ANCHOR_MAX; i++) {
    const node = nodes[i]!;
    const key = node.dataset.itemKey;
    if (key) out.push({ key, top: node.getBoundingClientRect().top });
  }
  return out;
}

/**
 * 纯滚动步进时 O(1) 同步平移视口锚点坐标（不读 DOM、零重排）：
 * 消除 `sampleViewAnchor` 的 1 帧 rAF 滞后在快速惯性滚动（≥24px/帧）下被 `holdViewAnchor`
 * 误判成布局跳变而把用户视口往回拽的缺陷。
 */
export function shiftViewAnchorsByScroll(anchors: ViewAnchorEntry[], step: number): void {
  if (!step || anchors.length === 0) return;
  for (let i = 0; i < anchors.length; i++) {
    anchors[i]!.top -= step;
  }
}

/** 离底迟滞布局高度变化的视口坐标兜底归位（契约 201）；返回实际写入的 scrollTop 增量。 */
export function applyHoldViewAnchor(
  el: HTMLElement,
  content: HTMLElement | null,
  anchors: readonly ViewAnchorEntry[],
  lastUserScrollAt: number,
): number {
  if (anchors.length === 0 || !content) return 0;
  const nodes = collectItemNodes(content);
  const byKey = new Map<string, HTMLElement>();
  for (const n of nodes) {
    const k = n.dataset.itemKey;
    if (k) byKey.set(k, n);
  }
  let delta: number | null = null;
  for (const a of anchors) {
    const node = byKey.get(a.key);
    if (!node) continue;
    delta = node.getBoundingClientRect().top - a.top;
    break;
  }
  if (delta == null || Math.abs(delta) < 1) return 0;
  const moving = lastUserScrollAt > 0 && performance.now() - lastUserScrollAt < VIEW_ANCHOR_QUIET_MS;
  if (moving && Math.abs(delta) < VIEW_ANCHOR_MOVING_MIN_PX) return 0;
  const prev = el.scrollTop;
  el.scrollTop = prev + delta;
  return el.scrollTop - prev;
}

/** 上滑按需加载触发阈值：主动向历史方向滚动时按视口高度提前预取，避免撞顶停顿。 */
export function olderPrefetchThresholdPx(el: HTMLElement, step: number): number {
  if (step < -2) {
    return Math.max(80, Math.min(220, Math.floor(el.clientHeight * 0.3)));
  }
  return 80;
}

/** 当前是否处于「手指触屏拖拽」或「中段惯性滚动飞行中」，前插应暂缓落地以免打断手势。 */
export function isPrependScrollBusy(opts: PrependIdleCheckOptions): boolean {
  const el = opts.getScroller();
  if (!el) return false;
  if (opts.isTouchActive()) return true;
  const lastAt = opts.getLastUserScrollAt();
  if (!(lastAt > 0) || performance.now() - lastAt >= PREPEND_SCROLL_QUIET_MS) return false;
  const edge = opts.bottomEdgePx ?? 12;
  const atTopWall = el.scrollTop <= 4;
  const atBottomWall = el.scrollHeight - el.scrollTop - el.clientHeight < edge;
  return !atTopWall && !atBottomWall;
}

/** 等待触摸释放与中段惯性停稳；返回 false 表示会话已切换或窗口已变更需放弃本批。 */
export async function waitForPrependIdle(opts: PrependIdleCheckOptions): Promise<boolean> {
  const startedAt = performance.now();
  let releasedAt: number | null = opts.isTouchActive() ? null : startedAt;
  while (!opts.shouldAbort() && isPrependScrollBusy(opts)) {
    const now = performance.now();
    if (opts.isTouchActive()) {
      releasedAt = null;
      if (now - startedAt >= PREPEND_TOUCH_MAX_WAIT_MS) break;
    } else {
      if (releasedAt == null) releasedAt = now;
      if (now - releasedAt >= PREPEND_FLING_MAX_WAIT_MS) break;
    }
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, PREPEND_POLL_MS);
    await promise;
  }
  return !opts.shouldAbort();
}
