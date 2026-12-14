/**
 * scrollRestoreCore — 桌面端滚动恢复与异步扩展期重贴的纯核心原语（契约 202 / 契约 220）。
 *
 * 唯一真源同时服务：
 *  - `useScrollPositionRestore`（FilePreview / DiffView / SearchPanel / FileTree / ChangesList / PlanDocPanel 等）
 *  - `SettingsView`（按分类软保活滚动恢复）
 *  - `useStickToBottom`（共享双观察器绑定与值对账原语，消除各自复制 MO/RO）
 *
 * 硬规则：
 *  1. 同步初贴 + **双观察器**（`MutationObserver` ∪ `ResizeObserver`）驱动恢复窗，覆盖固定高度容器异步插入子节点仅触发 MO 不触发 RO 的场景（`docs/agents/ui.md:348`）；
 *  2. 不提前手工按写时 `maxScroll` 截断目标值：让浏览器钳位并读回实际落点 `lastWritten`，靠值对账区分「程序回贴」与「用户真实滚动」；
 *  3. 输入层（`wheel` / `pointerdown` / `touchstart` / 滚动快捷键）与非自身值变化立即中断并放弃待定恢复，绝不拽回用户；
 *  4. 受有界恢复窗约束，支持 `preempt()` 立即抢占让位，并通过 `attemptToken` 隔离过期异步提交；
 *  5. 深链平滑滚动提交只认「即时 rAF 落位」或「`scrollend` + 几何容差 `<= 2px`」，严禁用超时定时器假装已到达。
 */

export const DEFAULT_RESTORE_WINDOW_MS = 3000;
export const DEFAULT_DEEP_LINK_TOLERANCE_PX = 2;

const SCROLL_KEYS = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
  'Spacebar',
]);

export type RestoreSettledReason = 'reached' | 'window-expired' | 'aborted' | 'preempted';

export interface ScrollRestoreTarget {
  top?: number | null;
  left?: number | null;
}

export interface PixelScrollRestoreOptions {
  /** 最长等待异步布局撑开的窗口（毫秒），默认 3000ms。 */
  windowMs?: number;
  /** 值对账容差（px），默认 0.5（吸收亚像素 DPR 舍入，同时立即识别用户挪动）。 */
  tolerancePx?: number;
  /** 恢复周期终结回调（reached / window-expired / aborted / preempted）。 */
  onSettled?: (reason: RestoreSettledReason, token: number) => void;
}

export interface PixelScrollRestoreController {
  /** 同步写入目标（不提前手工 clamp）并启动有界重贴窗口，返回本次 attemptToken。 */
  start: (el: HTMLElement, target: ScrollRestoreTarget, opts?: PixelScrollRestoreOptions) => number;
  /** 由 ResizeObserver / MutationObserver tick 调用：仍与上次程序落点对齐时继续重贴。 */
  reapply: (el: HTMLElement) => boolean;
  /** 在 scroll 事件中裁决本次滚动是否只是自身程序化回贴，或用户真实介入。 */
  handleScroll: (el: HTMLElement, tolerancePx?: number) => 'programmatic' | 'user';
  /** 主动中断本次恢复（用户输入 / 外部抢占）。 */
  abort: (reason?: 'aborted' | 'preempted') => void;
  /** 更高优先级动作（用户交互 / 深链）抢占时调用。 */
  preempt: () => void;
  /** 清除程序写入游标（切走或全量重置时调用）。 */
  clearLastWritten: () => void;
  isActive: () => boolean;
  getAttemptToken: () => number;
  /** 释放挂起定时器，卸载时调用（不触发额外 DOM 写）。 */
  dispose: () => void;
}

/** 值对账：判断当前实际滚动值是否仍与本控制器最近一次程序化写入的落点一致。 */
export function isProgrammaticScrollReconciled(
  actual: number,
  lastWritten: number | null,
  tolerancePx = 0.5,
): boolean {
  if (lastWritten === null) return false;
  return Math.abs(actual - lastWritten) <= tolerancePx;
}

/** 同时挂载 `ResizeObserver`（观测容器及可选内容节点）与 `MutationObserver`（子树与文本变化）。 */
export function attachContentObservers(
  el: HTMLElement,
  onTick: () => void,
  contentEl?: HTMLElement | null,
): () => void {
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(onTick) : null;
  ro?.observe(el);
  if (contentEl && contentEl !== el) ro?.observe(contentEl);

  const target = contentEl ?? el;
  const mo = typeof MutationObserver === 'function' ? new MutationObserver(onTick) : null;
  mo?.observe(target, { childList: true, subtree: true, characterData: true });

  return () => {
    ro?.disconnect();
    mo?.disconnect();
  };
}

/** 挂载用户输入立即中断监听（滚轮 / 指针按下 / 触摸 / 滚动按键），被动监听零阻塞。 */
export function attachUserScrollAbortListeners(el: HTMLElement, onAbort: () => void): () => void {
  const onPointerOrWheel = (): void => onAbort();
  const onKeyDown = (e: KeyboardEvent): void => {
    if (SCROLL_KEYS.has(e.key)) onAbort();
  };
  el.addEventListener('wheel', onPointerOrWheel, { passive: true });
  el.addEventListener('pointerdown', onPointerOrWheel, { passive: true });
  el.addEventListener('touchstart', onPointerOrWheel, { passive: true });
  el.addEventListener('keydown', onKeyDown, { passive: true });
  return () => {
    el.removeEventListener('wheel', onPointerOrWheel);
    el.removeEventListener('pointerdown', onPointerOrWheel);
    el.removeEventListener('touchstart', onPointerOrWheel);
    el.removeEventListener('keydown', onKeyDown);
  };
}

function finiteOrNull(v: number | null | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : null;
}

export function createPixelScrollRestoreController(): PixelScrollRestoreController {
  let targetTop: number | null = null;
  let targetLeft: number | null = null;
  let lastWrittenTop: number | null = null;
  let lastWrittenLeft: number | null = null;
  let active = false;
  let attemptToken = 0;
  let tolerance = 0.5;
  let windowTimer: ReturnType<typeof setTimeout> | null = null;
  let settledCb: ((reason: RestoreSettledReason, token: number) => void) | undefined;

  const clearTimer = (): void => {
    if (windowTimer !== null) {
      clearTimeout(windowTimer);
      windowTimer = null;
    }
  };

  const settle = (reason: RestoreSettledReason, clearCursors: boolean, reportedToken = attemptToken): void => {
    const wasActive = active;
    const cb = settledCb;
    active = false;
    clearTimer();
    settledCb = undefined;
    if (clearCursors) {
      targetTop = null;
      targetLeft = null;
      lastWrittenTop = null;
      lastWrittenLeft = null;
    }
    if (wasActive && cb) cb(reason, reportedToken);
  };

  const writeTargets = (el: HTMLElement): { topReached: boolean; leftReached: boolean } => {
    if (targetTop !== null) {
      if (Math.abs(el.scrollTop - targetTop) > tolerance) {
        el.scrollTop = targetTop;
      }
      lastWrittenTop = el.scrollTop;
    }
    if (targetLeft !== null) {
      if (Math.abs(el.scrollLeft - targetLeft) > tolerance) {
        el.scrollLeft = targetLeft;
      }
      lastWrittenLeft = el.scrollLeft;
    }
    const topReached = targetTop === null || Math.abs(el.scrollTop - targetTop) <= tolerance;
    const leftReached = targetLeft === null || Math.abs(el.scrollLeft - targetLeft) <= tolerance;
    return { topReached, leftReached };
  };

  return {
    start(el, target, opts) {
      clearTimer();
      attemptToken += 1;
      const token = attemptToken;
      tolerance = opts?.tolerancePx ?? 0.5;
      targetTop = finiteOrNull(target.top);
      targetLeft = finiteOrNull(target.left);
      lastWrittenTop = null;
      lastWrittenLeft = null;
      settledCb = opts?.onSettled;

      if (targetTop === null && targetLeft === null) {
        active = false;
        return token;
      }

      active = true;
      const { topReached, leftReached } = writeTargets(el);
      if (topReached && leftReached) {
        settle('reached', false);
        return token;
      }

      const windowMs = opts?.windowMs ?? DEFAULT_RESTORE_WINDOW_MS;
      if (windowMs > 0) {
        windowTimer = setTimeout(() => {
          if (!active || attemptToken !== token) return;
          settle('window-expired', false);
        }, windowMs);
      }
      return token;
    },

    reapply(el) {
      if (!active) return false;
      // 检查是否已在其它异步途径被用户/外力挪离我们上次写入的落点
      if (targetTop !== null && !isProgrammaticScrollReconciled(el.scrollTop, lastWrittenTop, tolerance)) {
        settle('aborted', true);
        return false;
      }
      if (targetLeft !== null && !isProgrammaticScrollReconciled(el.scrollLeft, lastWrittenLeft, tolerance)) {
        settle('aborted', true);
        return false;
      }
      const { topReached, leftReached } = writeTargets(el);
      if (topReached && leftReached) {
        settle('reached', false);
      }
      return active;
    },

    handleScroll(el, overrideTol) {
      const tol = overrideTol ?? tolerance;
      const tracksTop = lastWrittenTop !== null;
      const tracksLeft = lastWrittenLeft !== null;
      if (!tracksTop && !tracksLeft) return 'user';

      const topMatches = !tracksTop || isProgrammaticScrollReconciled(el.scrollTop, lastWrittenTop, tol);
      const leftMatches = !tracksLeft || isProgrammaticScrollReconciled(el.scrollLeft, lastWrittenLeft, tol);
      if (topMatches && leftMatches) {
        return 'programmatic';
      }
      settle('aborted', true);
      return 'user';
    },

    abort(reason = 'aborted') {
      const settledToken = attemptToken;
      attemptToken += 1;
      if (active) {
        settle(reason, true, settledToken);
      } else {
        targetTop = null;
        targetLeft = null;
        lastWrittenTop = null;
        lastWrittenLeft = null;
        settledCb = undefined;
      }
    },

    preempt() {
      const settledToken = attemptToken;
      attemptToken += 1;
      if (active) {
        settle('preempted', true, settledToken);
      } else {
        targetTop = null;
        targetLeft = null;
        lastWrittenTop = null;
        lastWrittenLeft = null;
        settledCb = undefined;
      }
    },

    clearLastWritten() {
      targetTop = null;
      targetLeft = null;
      lastWrittenTop = null;
      lastWrittenLeft = null;
    },

    isActive() {
      return active;
    },

    getAttemptToken() {
      return attemptToken;
    },

    dispose() {
      attemptToken += 1;
      active = false;
      clearTimer();
      settledCb = undefined;
      targetTop = null;
      targetLeft = null;
      lastWrittenTop = null;
      lastWrittenLeft = null;
    },
  };
}

export interface DeepLinkScrollCommitOptions {
  el: HTMLElement;
  targetTop: number;
  behavior?: ScrollBehavior;
  tolerancePx?: number;
  /** 额外外部取消判据（如会话已切走 / nonce 已变化）。 */
  isCancelled?: () => boolean;
  onCommit: () => void;
  onAbort?: () => void;
}

function clampScrollTop(el: HTMLElement, desiredTop: number): number {
  const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
  if (!Number.isFinite(desiredTop) || desiredTop <= 0) return 0;
  return maxScroll > 0 ? Math.min(desiredTop, maxScroll) : 0;
}

function supportsScrollEndEvent(el: HTMLElement): boolean {
  return 'onscrollend' in el || (typeof window !== 'undefined' && 'onscrollend' in window);
}

/**
 * 深链跳转「真实落地后才提交」协调器（契约 220 / StrictMode 安全）：
 * - 即时模式或已在容差范围内：写位后挂单帧 rAF，复核未卸载 + 几何容差 `<= 2px` 才提交；
 * - 平滑滚动模式：监听 `scrollend`（辅以用户输入立即中止）+ `<= 2px` 几何容差校验后提交；
 * - 返回清理函数，在卸载 / 切会话 / React StrictMode 首轮卸载时同步取消挂起回调，绝不提前提交也不靠超时假装完成。
 */
export function startDeepLinkScrollCommit({
  el,
  targetTop,
  behavior = 'smooth',
  tolerancePx = DEFAULT_DEEP_LINK_TOLERANCE_PX,
  isCancelled,
  onCommit,
  onAbort,
}: DeepLinkScrollCommitOptions): () => void {
  let disposed = false;
  let rafId = 0;
  let removeScrollEnd: (() => void) | null = null;
  let removeAbortListeners: (() => void) | null = null;

  const cleanup = (): void => {
    if (disposed) return;
    disposed = true;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = 0;
    }
    removeScrollEnd?.();
    removeScrollEnd = null;
    removeAbortListeners?.();
    removeAbortListeners = null;
  };

  const canCommitNow = (): boolean => {
    if (disposed || !el.isConnected || isCancelled?.()) return false;
    const expected = clampScrollTop(el, targetTop);
    return Math.abs(el.scrollTop - expected) <= tolerancePx;
  };

  const desired = clampScrollTop(el, targetTop);
  const alreadyThere = Math.abs(el.scrollTop - desired) <= tolerancePx;
  const useSmooth = behavior === 'smooth' && !alreadyThere && supportsScrollEndEvent(el);

  if (!useSmooth) {
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: behavior === 'smooth' ? targetTop : desired, behavior });
    }
    if (!alreadyThere) {
      el.scrollTop = desired;
    }
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      const ok = canCommitNow();
      cleanup();
      if (ok) onCommit();
      else onAbort?.();
    });
    return cleanup;
  }

  const onEnd = (): void => {
    const ok = canCommitNow();
    cleanup();
    if (ok) onCommit();
    else onAbort?.();
  };
  el.addEventListener('scrollend', onEnd, { once: true });
  removeScrollEnd = () => el.removeEventListener('scrollend', onEnd);
  removeAbortListeners = attachUserScrollAbortListeners(el, () => {
    cleanup();
    onAbort?.();
  });

  if (typeof el.scrollTo === 'function') {
    el.scrollTo({ top: desired, behavior: 'smooth' });
  } else {
    el.scrollTop = desired;
  }

  return cleanup;
}
