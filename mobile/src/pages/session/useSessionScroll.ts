import { useEffect, useLayoutEffect, useState, type Dispatch, type SetStateAction, type WheelEvent } from 'react';
import type { RemoteMessage } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';
import { canApplyOlderSlice, type MessageWindow } from '../messageWindow';
import {
  applyHoldViewAnchor,
  applyPrependCompensation,
  capturePrependSnapshot,
  isPrependScrollBusy,
  itemTopInContent as measureItemTopInContent,
  olderPrefetchThresholdPx,
  sampleViewAnchorsNow,
  shiftViewAnchorsByScroll,
  waitForPrependIdle,
} from '../prependAnchor';
import { BOTTOM_EDGE_PX, saveScrollPos, scrollCache } from './sessionScrollHelpers';
import type { SessionSharedRefs } from './sessionSharedRefs';

export interface UseSessionScrollParams {
  sessionId: string;
  messages: RemoteMessage[];
  hasMessages: boolean;
  listLoaded: boolean;
  sessionReady: boolean;
  refs: SessionSharedRefs;
  loadOlder: (opts?: { auto?: boolean; manual?: boolean; trigger?: 'scroll' | 'program' }) => Promise<void>;
  clearOlderAutoRetry: () => void;
}

export interface UseSessionScrollResult {
  atBottom: boolean;
  setAtBottom: Dispatch<SetStateAction<boolean>>;
  hasScrolledTop: boolean;
  setHasScrolledTop: Dispatch<SetStateAction<boolean>>;
  onListUserIntent: () => void;
  onListWheel: (e: WheelEvent<HTMLDivElement>) => void;
  onListScroll: () => void;
  scrollToBottom: () => void;
}

export function useSessionScroll({
  sessionId,
  messages,
  hasMessages,
  listLoaded,
  sessionReady,
  refs,
  loadOlder,
  clearOlderAutoRetry,
}: UseSessionScrollParams): UseSessionScrollResult {
  const {
    listRef,
    contentRef,
    sessionGenRef,
    activeSessionIdRef,
    windowRef,
    tailLoadedRef,
    loadingOlderRef,
    olderFailStreakRef,
    prependSnapRef,
    windowCommitPinRef,
    touchActiveRef,
    touchStartTopRef,
    touchEpochRef,
    touchStartNearBottomRef,
    touchPrependShiftRef,
    stickToBottomRef,
    switchGuardRef,
    lastScrollTopRef,
    lastScrollHeightRef,
    lastViewportHeightRef,
    programmaticScrollTopRef,
    restoreWrittenTopRef,
    nearSettleTimerRef,
    nearSettleTopRef,
    nearSettleHeightRef,
    downwardAccumRef,
    upwardGestureRef,
    userInterruptRef,
    downwardIntentRef,
    restoredRef,
    viewAnchorRef,
    viewAnchorRafRef,
    lastScrollAtRef,
    jumpLockRef,
    cancelJumpRef,
    scrollCallbacksRef,
    jumpCallbacksRef,
  } = refs;

  const [atBottom, setAtBottom] = useState(true);
  const [hasScrolledTop, setHasScrolledTop] = useState(false);

  /** 内容坐标（相对滚动内容顶部，不受视口/键盘高度变化影响）。 */
  const itemTopInContent = (item: HTMLElement): number | null => {
    const el = listRef.current;
    return el ? measureItemTopInContent(el, item) : null;
  };
  void itemTopInContent;

  /** 是否真实贴近底部（自动跟随只应在真实贴底时写 scrollTop）。 */
  const isNearBottom = (el: HTMLElement, threshold = 80): boolean =>
    el.scrollHeight - el.scrollTop - el.clientHeight < threshold;

  /** 是否真正贴到底部边缘：用于决定「回到底部」按钮显隐，比 80px 的跟随阈值严格。 */
  const isAtBottomEdge = (el: HTMLElement): boolean => isNearBottom(el, BOTTOM_EDGE_PX);

  /** 只有跟随意图与提交前真实贴底同时成立才允许钉底；定位事务与上滑手势一律让位。 */
  const shouldPinWindowCommit = (): boolean => {
    const el = listRef.current;
    return (
      !!el &&
      !jumpLockRef.current.active &&
      stickToBottomRef.current &&
      !userInterruptRef.current &&
      !upwardGestureRef.current &&
      isNearBottom(el)
    );
  };

  /** 记录前插锚点：
   *  - 普通前插：取**视口内最上方可见渲染项**的内容坐标（用户正在看的那条；
   *    窗口首条的 worked/tools 组在前插补全其边界回合时会改座/换 key —— 它的位移
   *    小于视口内容的真实位移，锚它实测欠补数千 px、视口被甩向历史方向）；
   *  - gap 回填：取「缺口右侧第一条可见渲染项」的视口坐标（插入点在它上方）。 */
  const capturePrependAnchor = (preferredKey?: string | null, viewport = false): void => {
    prependSnapRef.current = capturePrependSnapshot(listRef.current, contentRef.current, {
      preferredKey,
      viewport,
    });
  };

  const sampleViewAnchor = (): void => {
    if (viewAnchorRafRef.current) return;
    viewAnchorRafRef.current = requestAnimationFrame(() => {
      viewAnchorRafRef.current = 0;
      viewAnchorRef.current = sampleViewAnchorsNow(listRef.current, contentRef.current);
    });
  };

  /** 记录一次程序化 scrollTop 补偿写入：同步推进滚动/触摸基线并刷新视口锚点，
   *  防止紧随其后的异步 scroll 事件与同帧 ResizeObserver 误判为用户下滚或陈旧锚点回拽。 */
  const noteProgrammaticScroll = (el: HTMLElement, appliedDelta: number, refreshViewAnchors = true): void => {
    if (Math.abs(appliedDelta) >= 0.5) {
      programmaticScrollTopRef.current = el.scrollTop;
      touchPrependShiftRef.current += appliedDelta;
    }
    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = el.scrollHeight;
    if (refreshViewAnchors && contentRef.current) {
      if (viewAnchorRafRef.current) {
        cancelAnimationFrame(viewAnchorRafRef.current);
        viewAnchorRafRef.current = 0;
      }
      viewAnchorRef.current = sampleViewAnchorsNow(el, contentRef.current);
    }
  };

  const holdViewAnchor = (el: HTMLElement): void => {
    const applied = applyHoldViewAnchor(el, contentRef.current, viewAnchorRef.current, lastScrollAtRef.current);
    if (applied !== 0) noteProgrammaticScroll(el, applied, true);
  };

  /** 触摸拖拽 / 中段惯性中先不提交前插；停稳后重新采样锚点，避免掐断原生滚动。 */
  const waitForScrollIdleBeforePrepend = async (
    opGen: number,
    snap: MessageWindow,
    fetchStart: number,
    slice: readonly RemoteMessage[],
    resolvedStart?: number,
  ): Promise<boolean> => {
    if (jumpLockRef.current.active) return true;
    const opts = {
      getScroller: () => listRef.current,
      isTouchActive: () => touchActiveRef.current,
      getLastUserScrollAt: () => lastScrollAtRef.current,
      shouldAbort: () =>
        opGen !== sessionGenRef.current ||
        jumpLockRef.current.active ||
        windowRef.current.sessionId !== sessionId ||
        !canApplyOlderSlice(windowRef.current, snap, fetchStart, slice, resolvedStart),
      bottomEdgePx: BOTTOM_EDGE_PX,
    };
    return !isPrependScrollBusy(opts) || waitForPrependIdle(opts);
  };

  const resetOnSwitch = (): void => {
    // 视口锚点属于旧会话：不清就是跨会话脏锚点（worked/tools 组 key 由 turnId 派生，
    // 任意两个多回合会话都会撞名），首次 RO 时可能用旧会话的视口坐标拽动新会话视口。
    viewAnchorRef.current = [];
    lastScrollAtRef.current = 0;
    if (viewAnchorRafRef.current) cancelAnimationFrame(viewAnchorRafRef.current);
    viewAnchorRafRef.current = 0;
    touchActiveRef.current = false;
    touchEpochRef.current += 1;
    touchStartTopRef.current = null;
    touchPrependShiftRef.current = 0;
    touchStartNearBottomRef.current = false;
    lastScrollTopRef.current = null;
    lastScrollHeightRef.current = null;
    programmaticScrollTopRef.current = null;
    restoreWrittenTopRef.current = null;
    if (nearSettleTimerRef.current) clearTimeout(nearSettleTimerRef.current);
    nearSettleTimerRef.current = null;
    nearSettleTopRef.current = null;
    nearSettleHeightRef.current = null;
    downwardAccumRef.current = 0;
    restoredRef.current = false;
    stickToBottomRef.current = true;
    userInterruptRef.current = false;
    upwardGestureRef.current = false;
    downwardIntentRef.current = false;
    setAtBottom(true);
    setHasScrolledTop(false);
  };

  scrollCallbacksRef.current = {
    shouldPinWindowCommit,
    capturePrependAnchor,
    waitForScrollIdleBeforePrepend,
    sampleViewAnchor,
    resetOnSwitch,
  };

  /** 前插后的锚点零位移补偿（**锁内锁外唯一实现**）：优先把锚点项钉回原坐标
   *  （普通前插用内容坐标、gap 回填用视口坐标），锚点因折叠/合并消失时退回
   *  scrollHeight 差。返回 true = 已处理（无需再退回别的口径）。
   *
   *  锁内也要用它：不可避免的前插（事务自救页 / 用户手动页 —— auto 在途批已在
   *  提交期被闸门弃置）若不补偿，内容插入那一刻目标与视口被一起下推，事务只能靠
   *  重定向去追，追不上就退化成瞬时吸附 —— 正是「一股上滑、一股下拉」的拉扯。
   *  补偿与内容插入同处一个 layout pass，中间态不绘制。
   *
   *  **零位移时不写**：`el.scrollTop += 0` 在 Chromium 下同样是一次 scrollTop 赋值，
   *  会取消在途 smooth scroll（补偿没动视口，却把定位动画打死了）。亚像素差同理。 */
  // 前插后保持视口停在原消息上：多候选锚点补偿 + 同步刷新滚动/触摸/视口锚点基线。
  useLayoutEffect(() => {
    const snap = prependSnapRef.current;
    const pinToBottom = windowCommitPinRef.current;
    prependSnapRef.current = null;
    windowCommitPinRef.current = false;
    const el = listRef.current;
    const content = contentRef.current;
    if (jumpLockRef.current.active) {
      if (el && content) {
        const { appliedDelta } = applyPrependCompensation(el, content, snap);
        if (appliedDelta !== 0) noteProgrammaticScroll(el, appliedDelta, false);
      }
      jumpCallbacksRef.current.assertJumpPosition();
      return;
    }
    if (!el || !content) return;
    if (pinToBottom && !touchActiveRef.current && !userInterruptRef.current && !upwardGestureRef.current) {
      const prev = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      noteProgrammaticScroll(el, el.scrollTop - prev, false);
      return;
    }
    const { handled, appliedDelta } = applyPrependCompensation(el, content, snap);
    if (handled) noteProgrammaticScroll(el, appliedDelta, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages]);

  // ── 切会话恢复滚动位置（同桌面 ChatView）──
  // 手机消息是异步拉的：挂载时列表还是空的，等本会话首批消息进入 DOM 后在
  // paint 前就应用缓存位置（useLayoutEffect），避免低延迟整段加载时先画一帧
  // 「底部正文」再跳回上次的「工具调用区域」。之前贴底 → 贴底 + 短守卫兜渲染
  // 延迟；之前离底 → 按比例恢复，500ms 后二次校准（水合分帧导致 scrollHeight
  // 变化）。
  useLayoutEffect(() => {
    if (restoredRef.current || !hasMessages) return;
    const el = listRef.current;
    if (!el) return; // 列表还没挂载（F5 直达 / 会话列表未就绪）：等 listLoaded/session 变化后再恢复
    restoredRef.current = true;
    const cached = scrollCache.get(sessionId);
    if (cached && !cached.wasAtBottom) {
      stickToBottomRef.current = false;
      setAtBottom(false);
      switchGuardRef.current = true;
      const prev = el.scrollTop;
      el.scrollTop = cached.ratio * (el.scrollHeight - el.clientHeight);
      restoreWrittenTopRef.current = el.scrollTop;
      if (Math.abs(el.scrollTop - prev) >= 0.5) programmaticScrollTopRef.current = el.scrollTop;
      const ratio = cached.ratio;
      const timer = setTimeout(() => {
        const wasGuarded = switchGuardRef.current;
        switchGuardRef.current = false;
        const written = restoreWrittenTopRef.current;
        restoreWrittenTopRef.current = null;
        const el2 = listRef.current;
        // 500ms 内用户若有过任何触控/滚轮/主动上下滑，立即放弃二次校准，杜绝把滚动中的画面拽回旧比例。
        if (
          wasGuarded &&
          el2 &&
          !stickToBottomRef.current &&
          !touchActiveRef.current &&
          !userInterruptRef.current &&
          !downwardIntentRef.current &&
          (written == null || Math.abs(el2.scrollTop - written) <= 2)
        ) {
          const prev2 = el2.scrollTop;
          el2.scrollTop = ratio * (el2.scrollHeight - el2.clientHeight);
          if (Math.abs(el2.scrollTop - prev2) >= 0.5) programmaticScrollTopRef.current = el2.scrollTop;
        }
      }, 500);
      return () => clearTimeout(timer);
    }
    // 加载窗口内已在向上翻（手势可能压在 loading→首屏的 DOM 替换上被 touchcancel
    // 吞掉后续位移）：尊重打断意图——首屏不钉底、不挂守卫，视口留在窗口顶部锚定，
    // 「回到底部」钮给出明确回程。
    if (userInterruptRef.current) {
      stickToBottomRef.current = false;
      setAtBottom(false);
      return;
    }
    const highlight = useRemoteStore.getState().searchHighlight;
    if (highlight?.sessionId === sessionId && highlight?.messageId) {
      stickToBottomRef.current = false;
      userInterruptRef.current = true;
      switchGuardRef.current = false;
      setAtBottom(false);
      return;
    }
    // 无缓存 / 之前贴底 —— 贴底
    stickToBottomRef.current = true;
    setAtBottom(true);
    switchGuardRef.current = true;
    if (!touchActiveRef.current && !userInterruptRef.current) {
      const prev = el.scrollTop;
      el.scrollTop = el.scrollHeight;
      if (Math.abs(el.scrollTop - prev) >= 0.5) programmaticScrollTopRef.current = el.scrollTop;
      if (el.scrollTop > 2) setHasScrolledTop(true);
    }
    const timer = setTimeout(() => {
      const wasGuarded = switchGuardRef.current;
      switchGuardRef.current = false;
      const el2 = listRef.current;
      if (wasGuarded && el2 && stickToBottomRef.current && !touchActiveRef.current && !userInterruptRef.current) {
        const prev2 = el2.scrollTop;
        el2.scrollTop = el2.scrollHeight;
        if (Math.abs(el2.scrollTop - prev2) >= 0.5) programmaticScrollTopRef.current = el2.scrollTop;
      }
    }, 500);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasMessages, sessionId, listLoaded, sessionReady]);

  // 用户手指落屏/滚轮 = 后续滚动是真实用户意图：立即解除 switchGuard，让
  // onScroll 正常判定离底。否则进长对话立刻上划会被守卫吞掉（stickToBottom
  // 滞留 true），恢复定时器 + 渐进前插贴底会把视口反复拉回底部（画面闪动）。
  // 程序化恢复滚动（scrollTop 赋值）不会触发 pointer/wheel，解除是安全的。
  const onListUserIntent = (): void => {
    switchGuardRef.current = false;
    if (jumpLockRef.current.active) cancelJumpRef.current('user-intent');
  };

  /** 记录一次「向上翻」打断：置两级标志；内容已可滚动时立即解除贴底。
   *  内容尚未上屏/不满一屏时只记意图，供首屏钉底决策。 */
  const applyUpwardInterrupt = (): void => {
    userInterruptRef.current = true;
    upwardGestureRef.current = true;
    downwardIntentRef.current = false;
    switchGuardRef.current = false;
    const el = listRef.current;
    if (!el || el.scrollHeight <= el.clientHeight + 1) return;
    if (stickToBottomRef.current) {
      stickToBottomRef.current = false;
      setAtBottom(false);
    }
  };

  /** 用户已真实滚回底部：清除粘性打断并恢复贴底态（手势层也可直接调用，
   *  避免慢速拖动时 scroll 事件步进太小、onScroll 的方向判断迟迟不成立）。 */
  const markAtBottom = (el: HTMLElement): void => {
    if (!tailLoadedRef.current || el.scrollHeight <= el.clientHeight + 1 || !isAtBottomEdge(el)) return;
    userInterruptRef.current = false;
    downwardIntentRef.current = false;
    upwardGestureRef.current = false;
    stickToBottomRef.current = true;
    setAtBottom(true);
    saveScrollPos(sessionId, el, true);
  };

  useEffect(() => {
    let start: { x: number; y: number } | null = null;
    let lastX: number | null = null;
    let lastY: number | null = null;
    let touchDyAccum = 0;
    /** 本手势是否越过点按容差（相对起点 8px）：越过即为拖动，结束后走惯性宽限。 */
    let movedBeyondTap = false;
    const finishTouch = (e: TouchEvent): void => {
      const el = listRef.current;
      const wasActive = touchActiveRef.current;
      if (!wasActive) {
        start = null;
        return;
      }
      const startedAt = touchStartTopRef.current;
      const startedNearBottom = touchStartNearBottomRef.current;
      const epoch = ++touchEpochRef.current;
      touchStartTopRef.current = null;
      touchStartNearBottomRef.current = false;
      // 即使 touchmove 被原生滚动/touchcancel 吞掉，也依据手势起点/终点的
      // 坐标差与 scrollTop 净变化补判方向（后者只在触摸期间抑制了自动钉底
      // 时可信，因此上面的 RO/layoutEffect 都已禁止触摸中写 scrollTop）。
      let tapped = false;
      if (start) {
        const t = e.changedTouches[0] ?? e.touches[0];
        if (t) {
          const dy = t.clientY - start.y;
          const dx = t.clientX - start.x;
          const dominant = Math.abs(dy) > Math.abs(dx);
          tapped = e.type === 'touchend' && !movedBeyondTap && Math.abs(dx) <= 8 && Math.abs(dy) <= 8;
          if (dy > 8 && dominant) {
            applyUpwardInterrupt();
          } else if (dy < -8 && dominant) {
            downwardIntentRef.current = true;
            upwardGestureRef.current = false;
            if (el) markAtBottom(el);
          }
        }
      }
      if (el && startedAt != null) {
        const scrollDelta = el.scrollTop - touchPrependShiftRef.current - startedAt;
        if (scrollDelta < -4) {
          applyUpwardInterrupt();
        } else if (scrollDelta > 4) {
          downwardIntentRef.current = true;
          upwardGestureRef.current = false;
          markAtBottom(el);
        }
      }
      start = null;
      upwardGestureRef.current = false; // 手势结束；粘性打断保留（惯性/后续钉底仍尊重）
      // 点按（tap）不是滚动手势：零位移就没有惯性，下面的 80ms 宽限只服务拖动 / 甩动。
      // 点按后紧跟的 click 常就地展开卡片（子代理 / 工具卡 / Thinking / Workflow ……）：
      // 宽限期内 touchActive 仍为 true，RO 钉底被整段拒写 —— 展开过渡的头 80ms 把底部
      // 内容顶出视口、定时器到点再一把拉回，就是「先下坠再上浮」的闪动（契约 467）。
      // 故点按同步释放触摸态并补齐按压期的流式漂移，随后 click 引起的任何高度变化都由
      // RO 在同一帧钉底：滚动容器是唯一写入方，卡片不写滚动位置。
      if (tapped && el && startedAt != null && Math.abs(el.scrollTop - touchPrependShiftRef.current - startedAt) <= 1) {
        touchActiveRef.current = false;
        if (stickToBottomRef.current && !userInterruptRef.current && startedNearBottom) {
          el.scrollTop = el.scrollHeight;
        }
        return;
      }
      // iOS/Android 可能先派 touchend、后落 final scrollTop/momentum。这里先保持
      // touchActive=true 一小段时间，继续禁止 RO/layoutEffect 钉底；等原生滚动
      // 走一拍后再补判 scrollTop 净变化。无向上打断且起点本来贴底才补钉底。
      window.setTimeout(() => {
        if (activeSessionIdRef.current !== sessionId || touchEpochRef.current !== epoch) return;
        const el2 = listRef.current;
        touchActiveRef.current = false;
        if (!el2) return;
        if (startedAt != null) {
          const lateDelta = el2.scrollTop - touchPrependShiftRef.current - startedAt;
          // 迟到的 scrollTop 下降不可判为「用户上滑」：点击 Thinking 折叠、
          // 内容高度动画收缩都会让 scrollTop 在 touchend 之后变小，若在这里
          // applyUpwardInterrupt 会把列表错误锁成离底态。真正的向上滚动由
          // touchmove/onScroll 负责；这里只处理明确的向下回底。
          if (lateDelta > 4) {
            downwardIntentRef.current = true;
            upwardGestureRef.current = false;
            markAtBottom(el2);
          }
        }
        if (stickToBottomRef.current && !userInterruptRef.current && startedNearBottom) {
          el2.scrollTop = el2.scrollHeight;
        }
      }, 80);
    };
    const onTouchStart = (e: TouchEvent): void => {
      const el = listRef.current;
      const t = e.touches[0];
      // 列表未挂载（!listLoaded / !session 整页加载态早退，listRef=null）：仍记手势
      // 起点——否则加载窗口内的上滑对打断机制完全不可见，首屏钉底 + 恢复定时器 +
      // RO 会在内容落地后把视口拉回底部（entry 探针实测：全程手势零记录、钉死底部）。
      // 没有可滚列表时不挂 touchActive（没什么可抑制），只攒位移供 onTouchMove 判方向；
      // applyUpwardInterrupt 本身处理 !el（只置标志位），首屏钉底决策会查这些标志。
      if (t && !el) {
        start = { x: t.clientX, y: t.clientY };
        lastX = t.clientX;
        lastY = t.clientY;
        touchDyAccum = 0;
        movedBeyondTap = false;
        touchEpochRef.current += 1;
        touchActiveRef.current = false;
        touchStartTopRef.current = null;
        touchPrependShiftRef.current = 0;
        touchStartNearBottomRef.current = false;
        return;
      }
      if (!t || !el || !el.contains(e.target as Node)) {
        start = null;
        lastX = null;
        lastY = null;
        touchDyAccum = 0;
        movedBeyondTap = false;
        touchEpochRef.current += 1;
        touchActiveRef.current = false;
        touchStartTopRef.current = null;
        touchPrependShiftRef.current = 0;
        touchStartNearBottomRef.current = false;
        return;
      }
      start = { x: t.clientX, y: t.clientY };
      lastX = t.clientX;
      lastY = t.clientY;
      touchDyAccum = 0;
      movedBeyondTap = false;
      touchEpochRef.current += 1;
      touchActiveRef.current = true;
      touchStartTopRef.current = el.scrollTop;
      touchPrependShiftRef.current = 0;
      touchStartNearBottomRef.current = isNearBottom(el);
      upwardGestureRef.current = false;
      downwardIntentRef.current = false; // 新手势重新判定方向
      switchGuardRef.current = false;
    };
    const onTouchMove = (e: TouchEvent): void => {
      if (!start || lastX == null || lastY == null) return;
      // 真实拖动（起点在列表内）立即交还滚动权：胶囊点按不产生 touchmove，
      // 命中即用户意图，继续让位会把手指下方的内容持续拉回落点。
      if (jumpLockRef.current.active) cancelJumpRef.current('user-intent');
      const t = e.touches[0];
      if (!t) return;
      if (start && (Math.abs(t.clientX - start.x) > 8 || Math.abs(t.clientY - start.y) > 8)) movedBeyondTap = true;
      const frameDx = t.clientX - lastX;
      const frameDy = t.clientY - lastY;
      lastX = t.clientX;
      lastY = t.clientY;
      if (Math.abs(frameDy) <= Math.abs(frameDx)) return;
      if (frameDy > 0) {
        if (touchDyAccum < 0) touchDyAccum = 0;
        touchDyAccum += frameDy;
        if (touchDyAccum > 8) {
          applyUpwardInterrupt();
          touchDyAccum = 0;
        }
      } else if (frameDy < 0) {
        if (touchDyAccum > 0) touchDyAccum = 0;
        touchDyAccum += frameDy;
        if (touchDyAccum < -8) {
          downwardIntentRef.current = true;
          upwardGestureRef.current = false;
          const el = listRef.current;
          if (el) markAtBottom(el);
          touchDyAccum = 0;
        }
      }
    };
    const onTouchEnd = (e: TouchEvent): void => finishTouch(e);
    window.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
    window.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
    window.addEventListener('touchend', onTouchEnd, { capture: true });
    window.addEventListener('touchcancel', onTouchEnd, { capture: true });
    return () => {
      window.removeEventListener('touchstart', onTouchStart, { capture: true });
      window.removeEventListener('touchmove', onTouchMove, { capture: true });
      window.removeEventListener('touchend', onTouchEnd, { capture: true });
      window.removeEventListener('touchcancel', onTouchEnd, { capture: true });
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);

  const onListWheel = (e: WheelEvent<HTMLDivElement>): void => {
    if (jumpLockRef.current.active) cancelJumpRef.current('user-intent');
    if (e.deltaY < 0) applyUpwardInterrupt();
    else {
      downwardIntentRef.current = true;
      upwardGestureRef.current = false;
      switchGuardRef.current = false;
    }
  };

  const maybeLoadOlderFromScroll = (el: HTMLElement, isProgrammatic: boolean, step: number, triggerPx: number): void => {
    if (el.scrollTop >= Math.max(80, triggerPx)) {
      if (!loadingOlderRef.current && olderFailStreakRef.current > 0) clearOlderAutoRetry();
      return;
    }
    if (el.scrollTop >= triggerPx) return;
    // 连败期滞留顶部时只允许「明确主动上滑」（且冷却已过）触发，防止程序化位置修正/微颤把按钮反复拉回加载态。
    if (olderFailStreakRef.current > 0 && (isProgrammatic || step >= -2)) return;
    void loadOlder({ trigger: 'scroll' });
  };

  // onScroll：实时更新贴底态并保存位置快照（同桌面：不在 effect 里存——
  // effect 执行时 DOM 已换内容，读到的是垃圾值）。switchGuard 期间只允许
  // near→true（贴底成功），不允许误判 false。接近顶部时向上翻页加载更早消息。
  const onListScroll = (): void => {
    const el = listRef.current;
    if (!el) return;
    const prevTop = lastScrollTopRef.current;
    const step = prevTop == null ? 0 : el.scrollTop - prevTop;
    const prevHeight = lastScrollHeightRef.current;
    const heightNow = el.scrollHeight;
    const viewportResized = lastViewportHeightRef.current != null && lastViewportHeightRef.current !== el.clientHeight;
    const contentShrunk = prevHeight != null && heightNow < prevHeight - 1;
    const near = isNearBottom(el);
    const isProgrammatic =
      programmaticScrollTopRef.current != null && Math.abs(el.scrollTop - programmaticScrollTopRef.current) < 1;
    if (isProgrammatic) {
      programmaticScrollTopRef.current = null;
    } else {
      lastScrollAtRef.current = performance.now();
    }
    // 「收缩钳位」签名：内容变矮 → scrollTop 顶过新的 maxScroll → 浏览器把 scrollTop
    // 钳到内容末尾并派发本次 scroll。这不是用户滚动，**任何复挂贴底的判据都不得采信**：
    // 落点在内容尾部附近时（点胶囊跳最后一轮提问即此形态）必现。
    const clampedByShrink = contentShrunk && step < -1 && near;
    if (!clampedByShrink) {
      // 纯滚动步进时同步平移视口锚点，消除 rAF 采样 1 帧滞后在快速惯性滚动下的误回拽。
      if (!isProgrammatic && prevTop != null && prevHeight != null && Math.abs(heightNow - prevHeight) <= 1 && step !== 0) {
        shiftViewAnchorsByScroll(viewAnchorRef.current, step);
      }
      sampleViewAnchor(); // 离底兜底锚点跟着视口走（rAF 节流刷新候选）
    }
    if (jumpLockRef.current.active) {
      lastScrollTopRef.current = el.scrollTop;
      lastScrollHeightRef.current = el.scrollHeight;
      return;
    }
    const scrolled = el.scrollTop > 2;
    setHasScrolledTop((prev) => (prev !== scrolled ? scrolled : prev));
    lastScrollTopRef.current = el.scrollTop;
    lastScrollHeightRef.current = heightNow;
    lastViewportHeightRef.current = el.clientHeight;
    // rail 展开/收起会改变可见底部。浏览器锚定位移不产生输入信号，
    // 跟随态必须补到 rail 上方；用户已上翻时则保留阅读位置。
    if (
      viewportResized &&
      stickToBottomRef.current &&
      !userInterruptRef.current &&
      !upwardGestureRef.current &&
      !touchActiveRef.current
    ) {
      el.scrollTop = el.scrollHeight;
      lastScrollTopRef.current = el.scrollTop;
      setAtBottom(true);
      saveScrollPos(sessionId, el, true);
      return;
    }
    if (!isProgrammatic && !switchGuardRef.current && step < -2 && !contentShrunk && !near && !viewportResized) {
      // scrollTop 真实向历史方向移动，且不是折叠动画等高度收缩造成的钳制：
      // 即使 touchstart 在应用挂载前/被吞掉，也按实际滚动方向解除贴底。
      userInterruptRef.current = true;
      upwardGestureRef.current = false;
      downwardIntentRef.current = false;
      if (stickToBottomRef.current) {
        stickToBottomRef.current = false;
        setAtBottom(false);
      }
    }
    if (!isProgrammatic) {
      if (step < -1) downwardAccumRef.current = 0;
      else if (step > 0) downwardAccumRef.current += step;
    }
    const movedTowardBottom = !isProgrammatic && downwardAccumRef.current >= 4;
    const triggerPx = isProgrammatic ? 80 : olderPrefetchThresholdPx(el, step);
    const atEdge = isAtBottomEdge(el);
    if (!near) {
      if (nearSettleTimerRef.current) clearTimeout(nearSettleTimerRef.current);
      nearSettleTimerRef.current = null;
      nearSettleTopRef.current = null;
      nearSettleHeightRef.current = null;
    }
    if (!near && switchGuardRef.current) return;
    // near=true 两种不可信情形，禁止复挂贴底： 向上手势进行中（钉底落位伪装成
    // 回滚到底）； 用户打断跟随以来未明确向下回滚（惯性残帧/前插补偿把 scrollTop
    // 推近底部而非用户意愿）。两者都保持离底、按钮可见。
    if (near && (upwardGestureRef.current || (userInterruptRef.current && !downwardIntentRef.current))) {
      // 只要 scrollTop 真实累计回到底部边缘，即使 upwardGesture 还挂着（手指未松开、
      // touchmove 未及时翻转标志），也立即清除打断  这是「按住不放滑回底」的关键。
      if (atEdge && movedTowardBottom) {
        userInterruptRef.current = false;
        downwardIntentRef.current = false;
        upwardGestureRef.current = false;
      } else {
        stickToBottomRef.current = false;
        setAtBottom(false);
        saveScrollPos(sessionId, el, false);
        maybeLoadOlderFromScroll(el, isProgrammatic, step, triggerPx);
        // 慢拖贴底可能既不产生 touchmove 方向信号，scroll 步进也太小。
        // 给一个 120ms 静止确认窗口：如果确实停在底部边缘且没有重新上滑，就补判回底。
        if (!upwardGestureRef.current && !clampedByShrink && touchActiveRef.current) {
          nearSettleTopRef.current = el.scrollTop;
          nearSettleHeightRef.current = el.scrollHeight;
          if (nearSettleTimerRef.current) clearTimeout(nearSettleTimerRef.current);
          nearSettleTimerRef.current = setTimeout(() => {
            nearSettleTimerRef.current = null;
            const el2 = listRef.current;
            if (!el2 || upwardGestureRef.current) return;
            const heightHeld =
              nearSettleHeightRef.current == null || el2.scrollHeight >= nearSettleHeightRef.current - 1;
            if (
              heightHeld &&
              isAtBottomEdge(el2) &&
              (nearSettleTopRef.current == null || el2.scrollTop >= nearSettleTopRef.current - 2)
            ) {
              markAtBottom(el2);
            }
            nearSettleTopRef.current = null;
            nearSettleHeightRef.current = null;
          }, 120);
        }
        return;
      }
    }
    if (nearSettleTimerRef.current) clearTimeout(nearSettleTimerRef.current);
    nearSettleTimerRef.current = null;
    nearSettleTopRef.current = null;
    nearSettleHeightRef.current = null;
    // 收缩钳位事件：到底缘是浏览器钳制的产物，不是用户回底。**仅在非跟随态**（跳转/打断后）
    // 拒收，绝不收养为贴底跟随、也不清粘性打断。
    if (clampedByShrink && !stickToBottomRef.current) {
      if (viewAnchorRafRef.current) {
        cancelAnimationFrame(viewAnchorRafRef.current);
        viewAnchorRafRef.current = 0;
      }
      stickToBottomRef.current = false;
      setAtBottom(false);
      saveScrollPos(sessionId, el, false);
      maybeLoadOlderFromScroll(el, isProgrammatic, step, triggerPx);
      return;
    }
    stickToBottomRef.current = near;
    if (atEdge) {
      userInterruptRef.current = false; // 真实回到底部边缘 = 恢复跟随，清除粘性打断
      downwardIntentRef.current = false;
    }
    setAtBottom(atEdge);
    saveScrollPos(sessionId, el, atEdge);
    maybeLoadOlderFromScroll(el, isProgrammatic, step, triggerPx);
  };

  /** 「回到底部」：先恢复贴底跟随再平滑滚动（途中新内容由 ResizeObserver 接管）。 */
  const scrollToBottom = (): void => {
    // 回到底部是显式回程：先释放定位事务（'scroll-bottom' 不写离底落点），再恢复跟随。
    if (jumpLockRef.current.active) cancelJumpRef.current('scroll-bottom');
    const el = listRef.current;
    if (!el) return;
    stickToBottomRef.current = true;
    userInterruptRef.current = false;
    upwardGestureRef.current = false;
    downwardIntentRef.current = false;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
  };

  // ResizeObserver 追高（同桌面）：贴底期间内容/视口任何高度变化（新消息、
  // 流式增长、图片加载、键盘顶起视口）都逐帧贴底，离底则完全不干预。
  // 注意依赖可渲染状态：sessionsLoaded/session 就绪前列表未挂载（refs 为
  // null），就绪后必须重挂观察器 —— 只依赖 sessionId 会错过这次重挂。
  const canRenderList = listLoaded && sessionReady;
  useEffect(() => {
    if (!canRenderList) return;
    const el = listRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const ro = new ResizeObserver(() => {
      if (jumpLockRef.current.active) {
        // 定位事务独占滚动写入权：贴底分支与视口锚定全部让位，改为把落点拉回目标
        //（内容高度变化正是「动画被腰斩 / 落点被挪走」的来源）。
        jumpCallbacksRef.current.assertJumpPosition();
        return;
      }
      const viewportResized = lastViewportHeightRef.current != null && lastViewportHeightRef.current !== el.clientHeight;
      lastViewportHeightRef.current = el.clientHeight;
      if (
        stickToBottomRef.current &&
        !userInterruptRef.current &&
        !upwardGestureRef.current &&
        !touchActiveRef.current
      ) {
        el.scrollTop = el.scrollHeight;
        // RO 主动贴底时同步回写按钮态：Thinking 等折叠动画逐帧收缩时，
        // onScroll 可能错过最后一帧，避免已贴底却残留「回到底部」按钮。
        setAtBottom(true);
      } else if (el.scrollHeight - el.clientHeight <= 0) {
        // 内容不满一屏：离底态失去意义，就地复位贴底（同桌面 ChatView）。
        stickToBottomRef.current = true;
        setAtBottom(true);
      } else if (!viewportResized && !stickToBottomRef.current && !touchActiveRef.current && !upwardGestureRef.current) {
        // 离底兜底：内容高度迟滞变化（提交之后才定稿的收口/回包/动画）不得甩动视口。
        // 纯视口变化已由浏览器完成排版，不能把内容当锚点再补偿一次。
        holdViewAnchor(el);
      }
    });
    ro.observe(content);
    ro.observe(el);
    return () => ro.disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canRenderList, sessionId]);

  return {
    atBottom,
    setAtBottom,
    hasScrolledTop,
    setHasScrolledTop,
    onListUserIntent,
    onListWheel,
    onListScroll,
    scrollToBottom,
  };
}
