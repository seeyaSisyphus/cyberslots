import { useEffect, useLayoutEffect, useRef, useState } from 'react';

import { attachContentObservers, isProgrammaticScrollReconciled } from './scrollRestoreCore';

/**
 * 列表流自动贴底 —— **桌面端唯一实现**（对话区 ChatView / 侧分支 SideChatPanel /
 * 赛马泳道 RaceLane / 子代理过程流 SubagentTranscript / 右侧动作面板
 * BrowserPanel · ComputerPanel 全部复用本件）。
 *
 * ## 为什么不能只靠「距底 < 80px」判定
 *
 * 贴底跟随的老实现是：items 变化或内容高度变化（ResizeObserver）时，只要
 * stickToBottom 为真就 scrollTop = scrollHeight；而 stickToBottom 只由 onScroll
 * 的「距底 < 80px」读数维护。这在流式输出期有一个**必现的竞争**：
 *
 * 1. 用户滚轮上滑 → 输入事件交给合成器，滚动**先**在合成器线程生效；
 * 2. 同一帧里内容又长高了 → ResizeObserver 回调先到主线程，此刻主线程读到的
 *    scrollTop 还没跟上用户这次滚动 → 读数仍「距底 0px」；
 * 3. 于是 scrollTop = scrollHeight 把用户刚滚出来的位置**抹掉**（钉回底部）；
 * 4. 用户这次滚动的 scroll 事件随后才投递，读到的又是被抹平后的贴底位置 →
 *    near=true → 跟随状态被「确认」保留。
 *
 * 表现就是「上滑之后 AI 一继续输出又被拽回底部」，且越流越粘。移动端在 4.182
 * （AGENTS.md 契约 118）已用「两级打断信号 + 回滚复挂门禁」解决同一类问题；
 * 本件把该契约落到桌面端，并补上桌面特有的**位置归属校验**。
 *
 * ## 三道闸（缺一即复发）
 *
 * 1. **输入层立即打断**（wheel / 触摸拖动；拖滚动条与键盘翻页不经此处，由第 2 道
 *    与 onScroll 的真实位移兜住）：滚轮上滚在**滚动生效之前**就把粘性打断
 *    （interrupt）置位，不给 ResizeObserver 抢在中间帧钉底的机会。方向判定只看
 *    输入设备自身的位移，不看 scrollTop —— 后者会被钉底篡改（移动端探针实测结论）。
 * 2. **位置归属校验**（writeBottom 前的最后一道）：只有「视口仍在**我们**上次
 *    留下的位置」时才允许写。用户挪过（哪怕只是一帧前的合成器滚动）就一律不写。
 *    这是纯位置事实，与事件投递时序无关 —— 事件早到晚到都不会误钉。
 * 3. **粘性打断 + 复挂门禁**：打断一旦置位，near=true 的读数**不得**单凭自己
 *    恢复跟随（惯性残帧 / 程序化补偿都会伪装成贴底）；必须满足「用户明确向下
 *    回滚且真实到底缘」或点击「回到底部」才复位。
 *
 * ## 用法
 *
 *     const stick = useStickToBottom(messages, sessionId, {
 *       restoreRatio: () => cachedRatio,        // 可选：切范围恢复比例位置（null = 贴底）
 *       onPersist: (el, atBottom) => save(el),  // 可选：滚动位置记忆
 *       initialPosition: 'top',                 // 可选：复位到顶部且不自动跟随（子代理转录）
 *     });
 *     <div ref={stick.scrollRef} onScroll={stick.onScroll}>
 *       <div ref={stick.contentRef}>{rows}</div>
 *     </div>
 *     {!stick.atBottom && <button onClick={stick.scrollToBottom}>…</button>}
 */

/** 距底 < 80px 视为「贴底」—— 跟随态判定口径。 */
export const STICK_NEAR_BOTTOM_PX = 80;
/** 距底 < 12px 视为「真正到底缘」—— 清除粘性打断、恢复跟随的严格口径（同移动端）。 */
export const STICK_AT_EDGE_PX = 12;
/** 向下累计位移达到该值才算「用户明确向下回滚」（慢拖单帧只有 0~1px，逐帧取阈值过不了）。 */
const DOWNWARD_INTENT_PX = 4;

/** 嵌套滚动容器边界容差：兼容 125%~175% DPR 下 scrollHeight/clientHeight 取整与小数 scrollTop 误差。 */
const NESTED_TOP_EPS_PX = 0.5;
const NESTED_EDGE_PX = 1.5;

/** 外层 useStickToBottom 注册的「内层程序化写 scrollTop」通知回调，避免 3→4 行等未触发 scroll 的跳变导致冷启动漏判或写底被误吞。 */
const baselineObservers = new WeakMap<HTMLElement, (node: HTMLElement, top: number) => void>();

function notifyAncestorScrollBaselines(el: HTMLElement, top: number): void {
  let parent = el.parentElement;
  while (parent) {
    baselineObservers.get(parent)?.(el, top);
    parent = parent.parentElement;
  }
}

function isNestedScrollEvent(
  target: EventTarget | null,
  boundary: HTMLDivElement,
  deltaY: number,
  knownScrollTop: WeakMap<HTMLElement, number>,
): boolean {
  let node = target instanceof Element ? target : null;
  while (node && node !== boundary) {
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node);
      if ((style.overflowY === 'auto' || style.overflowY === 'scroll') && node.scrollHeight > node.clientHeight + NESTED_EDGE_PX) {
        const prevTop = knownScrollTop.get(node);
        const currentTop = node.scrollTop;
        const canConsume =
          deltaY < 0
            ? currentTop > NESTED_TOP_EPS_PX
            : deltaY > 0
              ? currentTop + node.clientHeight < node.scrollHeight - NESTED_EDGE_PX
              : false;
        // Chromium passive wheel/touch 通常先在合成器改写内层 scrollTop 再派发主线程事件：
        // 若本次刚把内层推到边界（如 50→0），currentTop 已到边界但并未链式透传到外层，
        // 须对照上次已知基线识别「刚被内层消费」并同步基线，避免外层误断贴底或误置回底意图。
        // 已知固有局限（不采用 non-passive 监听以保合成器流畅）：若延迟派发前 scroll 已先落盘，
        // 或外部代码绕过 useStickToBottom 同步改写 inner.scrollTop 且未触发 scroll，单次事件仍可能误判，
        // 并在下一次滚动时自愈。
        const justConsumed =
          prevTop != null &&
          (deltaY < 0
            ? prevTop > NESTED_TOP_EPS_PX && currentTop < prevTop
            : deltaY > 0
              ? prevTop + node.clientHeight < node.scrollHeight - NESTED_EDGE_PX && currentTop > prevTop
              : false);
        if (justConsumed || canConsume || style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') {
          knownScrollTop.set(node, currentTop);
          return true;
        }
      }
    }
    node = node.parentElement;
  }
  return false;
}
/** 输入层打断的单次累计位移阈值（移动端同款 8px）。 */
const GESTURE_PX = 8;
/** resetKey 变化后的守卫窗口：列表重渲染期间 scrollHeight 分帧变化，程序化设
 *  scrollTop 触发的滚动事件可能在中间帧误判离底。 */
const SWITCH_GUARD_MS = 500;

export interface StickToBottomOptions {
  /**
   * resetKey（切会话 / 切显示范围）变化时的恢复策略：
   * 返回一个 0~1 的比例 → 恢复到该比例位置并保持离底态；返回 null/undefined → 贴底。
   * 桌面 ChatView 用它恢复「离开该会话时的滚动位置」；其余面板不用（恒贴底）。
   */
  restoreRatio?: () => number | null;
  /** 每次滚动/贴底后回调，供调用方持久化位置（LRU 缓存等）。 */
  onPersist?: (el: HTMLDivElement, atBottom: boolean) => void;
  /**
   * resetKey 复位时的初始位置（默认 `'bottom'`，既有调用方零变化）。
   * `'top'`：复位到内容顶部且**不进入贴底跟随**（不写底部、items 变化也不自动
   * 跟随），直到用户自己向下滚回底缘（onScroll near 复挂）或显式 `scrollToBottom()`。
   * 供子代理转录「任务书置顶、首屏先读派发内容」对齐移动端 StreamPane
   * （initialPosition='top'）语义；不置 interrupted —— 回底复挂走既有闸门。
   */
  initialPosition?: 'top' | 'bottom';
  /** 是否启用滚轮/触摸输入层打断（默认 true）。 */
  inputInterrupt?: boolean;
  /** 距底多少像素内视为跟随区；默认 80px，小视口可收紧避免整个滚动范围都被判作贴底。 */
  nearBottomPx?: number;
}

export interface StickToBottomApi {
  scrollRef: React.RefObject<HTMLDivElement>;
  contentRef: React.RefObject<HTMLDivElement>;
  /** 是否处于贴底跟随态（驱动「回到底部」按钮显隐）。 */
  atBottom: boolean;
  onScroll: () => void;
  /** 一键回到底部：先恢复跟随再平滑滚动（途中新内容由 ResizeObserver 接管）。 */
  scrollToBottom: () => void;
  /**
   * 外部程序化跳转（刻度条 / 吸顶提问胶囊）：同一次写入同步粘性打断与位置基准（契约 856）。
   */
  jumpToTop: (top: number, behavior?: ScrollBehavior) => void;
  /**
   * 外部程序化跳转（点刻度条 / 吸顶提问胶囊跳某条消息）前调用：置粘性打断并解除
   * 跟随，防止跳转落点被在途推流（drip + ResizeObserver）立刻拽回底部。
   */
  interrupt: () => void;
  /**
   * 顶部前插更早消息并补偿 scrollTop 后调用：同步内部位移基准与清空累计向下量，
   * 防止前插写入触发的 scroll 事件被误判为「用户向下回滚」。
   */
  acknowledgePrependScroll: (opts?: { wasNotScrollable?: boolean }) => void;
}

export interface ScrollPositionCache {
  /** 保存离开/滚动时的比例位置（LRU 淘汰）。 */
  save: (id: string, el: HTMLElement, atBottom: boolean) => void;
  /** 恢复快照：离开时在底部（或无快照）→ null（走贴底）；否则返回比例位置。 */
  restoreRatio: (id: string) => number | null;
  /** 删除指定条目（会话删除/对账清理用）。 */
  delete: (id: string) => void;
  /** 按前缀清理相关条目。 */
  deleteByPrefix: (prefix: string) => void;
  /** 列举当前缓存全部键（全量会话对账回收用）。 */
  keys: () => string[];
}

/** 创建桌面会话/分支滚动位置 LRU 缓存（ChatView 共用；SideChat 已迁入 Tier A 永不淘汰桶）。 */
export function createScrollPositionCache(maxEntries = 50): ScrollPositionCache {
  const cache = new Map<string, { ratio: number; wasAtBottom: boolean }>();
  return {
    save(id, el, atBottom) {
      const maxScroll = el.scrollHeight - el.clientHeight;
      const ratio = maxScroll > 0 ? Math.max(0, Math.min(1, el.scrollTop / maxScroll)) : 1;
      cache.delete(id);
      cache.set(id, { ratio, wasAtBottom: atBottom });
      if (cache.size > maxEntries) {
        const oldest = cache.keys().next().value!;
        cache.delete(oldest);
      }
    },
    restoreRatio(id) {
      const cached = cache.get(id);
      return cached && !cached.wasAtBottom ? cached.ratio : null;
    },
    delete(id) {
      cache.delete(id);
    },
    deleteByPrefix(prefix) {
      if (!prefix) return;
      for (const k of [...cache.keys()]) {
        if (k.startsWith(prefix)) cache.delete(k);
      }
    },
    keys() {
      return [...cache.keys()];
    },
  };
}

/** ChatView 会话级滚动缓存单一真源（供会话生命周期同步清理）。 */
export const chatViewScrollCache = createScrollPositionCache(50);

export function useStickToBottom<T>(
  items: readonly T[],
  resetKey: unknown,
  options: StickToBottomOptions = {},
): StickToBottomApi {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  /** 贴底跟随意图（唯一真源）。 */
  const stickToBottom = useRef(true);
  /** 粘性打断：手势/滚轮结束、touchcancel 后仍有效（移动端同款两级信号之一）。 */
  const interrupted = useRef(false);
  /** 本手势/本段滚轮进行中的向上打断（两级信号之二）。 */
  const upwardGesture = useRef(false);
  /** 打断后是否出现过「用户明确向下回滚」—— 复挂门禁的一半。 */
  const downwardIntent = useRef(false);
  /** 向下累计位移（慢拖单帧太小，按累计判方向）。 */
  const downwardAccum = useRef(0);
  /** switchGuard：程序化恢复滚动期间屏蔽 onScroll 对离底的误判。 */
  const switchGuard = useRef(false);
  /** 待定的比例恢复目标（契约 220：layout 首写 + observer 在窗口内持续重贴，用户滚动即取消）。 */
  const pendingRestoreRatio = useRef<number | null>(null);
  /** 待定比例恢复是否已在非零可滚高度上完成首次落位。 */
  const restoreResolved = useRef(false);
  /** 触发本次恢复时的 items 引用：已落位后若新消息到达（如流式输出），不再继续按比例下拉。 */
  const restoreItemsRef = useRef<readonly T[]>(items);
  /** 我们最后一次写入的 scrollTop（位置归属校验基准，见文件头第 2 道闸）。 */
  const lastWritten = useRef<number | null>(null);
  const prevScrollTop = useRef<number | null>(null);
  const prevScrollHeight = useRef<number | null>(null);
  /** 上次观察到的视口高度：区分 rail/Composer 缩放与真实内容滚动。 */
  const prevClientHeight = useRef<number | null>(null);
  /** 手指是否正按在滚动区上：按下期间禁止自动写 scrollTop。 */
  const touchActive = useRef(false);
  const nearSettleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 近底静止窗口调度时的内容高度：开火前若内容收缩过，说明这次「停在底缘」是
   *  高度回缩把 scrollTop 顶过 maxScroll、被浏览器钳到底的伪到底，不得复挂。 */
  const nearSettleHeight = useRef<number | null>(null);
  const switchGuardTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 本滚动容器私有的后代滚动基线缓存：按 resetKey 复位，跨 inputInterrupt/hasItems 重挂保留。 */
  const knownScrollTopRef = useRef<WeakMap<HTMLElement, number> | null>(null);
  if (!knownScrollTopRef.current) knownScrollTopRef.current = new WeakMap<HTMLElement, number>();
  /** 与 stickToBottom 同源的 state 镜像 — 仅用于「回到底部」按钮显隐（ref 不触发重渲染）。 */
  const [atBottom, setAtBottom] = useState(options.initialPosition !== 'top');

  // options 每次渲染都可能是新对象/新闭包：放进 ref，effect 依赖保持稳定。
  const opts = useRef(options);
  opts.current = options;
  const nearLimit = (el?: HTMLDivElement): number => {
    const configured = opts.current.nearBottomPx;
    const limit = Math.max(0, configured ?? STICK_NEAR_BOTTOM_PX);
    if (configured == null || !el || limit === 0) return limit;
    const scrollRange = Math.max(0, el.scrollHeight - el.clientHeight);
    return Math.max(1, Math.min(limit, scrollRange / 2));
  };
  const edgeLimit = (el?: HTMLDivElement): number => Math.min(STICK_AT_EDGE_PX, nearLimit(el));

  /** 写底部 —— **所有**自动贴底的唯一出口（第 2 道闸在此收口）。 */
  const writeBottom = (el: HTMLDivElement, force = false): void => {
    if (!force) {
      // 位置归属：视口已被挪走（用户滚动 / 别的程序化滚动）就不写，绝不抹掉用户位置。
      const w = lastWritten.current;
      if (w != null && Math.abs(el.scrollTop - w) > 1) return;
      if (touchActive.current) return;
    }
    el.scrollTop = el.scrollHeight;
    lastWritten.current = el.scrollTop;
    prevScrollTop.current = el.scrollTop;
    prevClientHeight.current = el.clientHeight;
    notifyAncestorScrollBaselines(el, el.scrollTop);
  };

  /** 是否可以自动跟随（三道闸的总判定）。 */
  const canFollow = (): boolean =>
    stickToBottom.current && !interrupted.current && !upwardGesture.current && !touchActive.current;

  /** 打断跟随（输入层立即调用）：置两级信号 + 立即解除贴底态。 */
  const applyInterrupt = (el: HTMLDivElement | null): void => {
    interrupted.current = true;
    upwardGesture.current = true;
    downwardIntent.current = false;
    downwardAccum.current = 0;
    switchGuard.current = false;
    pendingRestoreRatio.current = null;
    restoreResolved.current = false;
    if (stickToBottom.current) {
      stickToBottom.current = false;
      setAtBottom(false);
    }
    if (el) opts.current.onPersist?.(el, false);
  };

  /**
   * 契约 220 待定比例恢复：仅当视口仍在我们上次程序化留下的落点时才允许重贴；
   * 一旦用户（滚动条 / 键盘 / 代码）挪走 scrollTop，立即取消待定恢复，绝不回拽。
   */
  const reapplyRestore = (el: HTMLDivElement): void => {
    const targetRatio = pendingRestoreRatio.current;
    if (targetRatio == null || interrupted.current || stickToBottom.current) {
      pendingRestoreRatio.current = null;
      restoreResolved.current = false;
      return;
    }
    if (lastWritten.current != null && Math.abs(el.scrollTop - lastWritten.current) > 1) {
      pendingRestoreRatio.current = null;
      restoreResolved.current = false;
      switchGuard.current = false;
      return;
    }
    const maxScroll = el.scrollHeight - el.clientHeight;
    if (maxScroll <= 0) {
      lastWritten.current = el.scrollTop;
      prevScrollTop.current = el.scrollTop;
      return;
    }
    const target = targetRatio * maxScroll;
    if (Math.abs(el.scrollTop - target) > 1) {
      el.scrollTop = target;
      notifyAncestorScrollBaselines(el, el.scrollTop);
    }
    lastWritten.current = el.scrollTop;
    prevScrollTop.current = el.scrollTop;
    prevScrollHeight.current = el.scrollHeight;
    prevClientHeight.current = el.clientHeight;
    restoreResolved.current = true;
  };

  /** 用户真实回到底缘：清除粘性打断、恢复跟随，并把位置基准交还给用户当前所在。 */
  const markAtBottom = (el: HTMLDivElement): void => {
    if (el.scrollHeight - el.scrollTop - el.clientHeight >= edgeLimit(el)) return;
    interrupted.current = false;
    downwardIntent.current = false;
    upwardGesture.current = false;
    stickToBottom.current = true;
    downwardAccum.current = 0;
    lastWritten.current = el.scrollTop;
    setAtBottom(true);
    opts.current.onPersist?.(el, true);
  };

  // ── 闸 1：输入层立即打断（wheel / 触摸拖动）────────────────────────────
  // 滚轮上滚必须在滚动生效前就打断，否则 ResizeObserver 会抢在中间帧钉底。
  // 方向只看输入设备自身位移，不看 scrollTop（后者会被钉底篡改）。
  const hasItems = items.length > 0;
  useEffect(() => {
    if (options.inputInterrupt === false) return;
    const el = scrollRef.current;
    if (!el) return;
    let lastTouchY: number | null = null;
    let touchAccum = 0;
    let touchStartHeight = el.scrollHeight;
    const knownScrollTop = knownScrollTopRef.current!;
    const seedScrollBaseline = (node: HTMLElement): void => {
      if (node === el || knownScrollTop.has(node)) return;
      // 先判 overflowY 再读几何属性，避免光标扫过大量非可滚 inline/代码 token 时触发布局查询。
      const style = getComputedStyle(node);
      if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') return;
      if (node.scrollHeight <= node.clientHeight + NESTED_EDGE_PX) return;
      knownScrollTop.set(node, node.scrollTop);
    };
    const onDescendantScroll = (e: Event): void => {
      const target = e.target;
      if (target instanceof HTMLElement && target !== el) {
        knownScrollTop.set(target, target.scrollTop);
      }
    };
    // 冷启动补种：未触发过 scroll 的可滚后代（如终态 ThinkingRevealWindow 停在 0）
    // 在指针移入或触摸开始时先记基线，避免首滚直达边界时 prevTop 缺失。
    // （已知边界：指针已停在非溢出容器内、随后容器才长出溢出且未移出再移入时，
    // 以及父子同拍首次挂载且异步 scroll 尚未抵达时，仍可能退回单次误判并随即自愈。）
    const onDescendantPointerEnter = (e: Event): void => {
      const target = e.target;
      if (target instanceof HTMLElement) seedScrollBaseline(target);
    };
    const observerCallback = (node: HTMLElement, top: number): void => {
      knownScrollTop.set(node, top);
    };
    baselineObservers.set(el, observerCallback);
    const onWheel = (e: WheelEvent): void => {
      if (isNestedScrollEvent(e.target, el, e.deltaY, knownScrollTop)) return;
      // 内容不满一屏时无需打断贴底，避免鼠标在短卡内容区上滚外层容器时误挂回到底部钮与触发重渲染。
      if (el.scrollHeight <= el.clientHeight + 1) return;
      if (e.deltaY < 0) {
        applyInterrupt(el);
        upwardGesture.current = false; // 滚轮是一次性事件，无「手势结束」可等
      } else if (e.deltaY > 0) {
        downwardIntent.current = true;
        upwardGesture.current = false;
        downwardAccum.current = DOWNWARD_INTENT_PX;
      }
    };
    const onTouchStart = (e: TouchEvent): void => {
      const t = e.touches[0];
      if (!t || !el.contains(e.target as Node)) return;
      let node = e.target instanceof Element ? e.target : null;
      while (node && node !== el) {
        if (node instanceof HTMLElement) seedScrollBaseline(node);
        node = node.parentElement;
      }
      lastTouchY = t.clientY;
      touchAccum = 0;
      touchStartHeight = el.scrollHeight;
      touchActive.current = true;
      switchGuard.current = false;
      upwardGesture.current = false;
      downwardIntent.current = false; // 新手势重新判定方向
    };
    const onTouchMove = (e: TouchEvent): void => {
      if (lastTouchY == null) return;
      const t = e.touches[0];
      if (!t) return;
      const frameDy = t.clientY - lastTouchY;
      lastTouchY = t.clientY;
      if (isNestedScrollEvent(e.target, el, -frameDy, knownScrollTop)) return;
      if (frameDy > 0) {
        // 手指下滑 = 内容上翻 = 向历史方向（判定用相对手势起点的累计位移：
        // 慢速拖动单帧只有 1~3px，逐帧取阈值永远过不了）。
        if (touchAccum < 0) touchAccum = 0;
        touchAccum += frameDy;
        if (touchAccum > GESTURE_PX) {
          applyInterrupt(el);
          touchAccum = 0;
        }
      } else if (frameDy < 0) {
        if (touchAccum > 0) touchAccum = 0;
        touchAccum += frameDy;
        if (touchAccum < -GESTURE_PX) {
          downwardIntent.current = true;
          upwardGesture.current = false;
          touchAccum = 0;
          markAtBottom(el);
        }
      }
    };
    const onTouchEnd = (): void => {
      lastTouchY = null;
      touchAccum = 0;
      touchActive.current = false;
      upwardGesture.current = false; // 手势结束；粘性打断保留
      if (el.scrollHeight > touchStartHeight + 1 && canFollow()) writeBottom(el);
    };
    el.addEventListener('scroll', onDescendantScroll, { capture: true, passive: true });
    el.addEventListener('pointerenter', onDescendantPointerEnter, { capture: true, passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      if (baselineObservers.get(el) === observerCallback) baselineObservers.delete(el);
      el.removeEventListener('scroll', onDescendantScroll, { capture: true });
      el.removeEventListener('pointerenter', onDescendantPointerEnter, { capture: true });
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
    };
    // hasItems：滚动容器在空列表时可能不渲染（ref 为 null），从空变非空后需重挂。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [options.inputInterrupt, resetKey, hasItems]);

  // ── resetKey 变化：layout 同拍复位跟随态 / 恢复离底位置（契约 220 两段式第一步）──
  // 不重建 knownScrollTopRef：WeakMap 自动回收卸载节点，同批子级 useLayoutEffect 的写位通知
  // 早于父级执行，重建会误丢刚写入的子级基线。
  useLayoutEffect(() => {
    const el = scrollRef.current;
    interrupted.current = false;
    upwardGesture.current = false;
    downwardIntent.current = false;
    downwardAccum.current = 0;
    if (nearSettleTimer.current) {
      clearTimeout(nearSettleTimer.current);
      nearSettleTimer.current = null;
    }
    nearSettleHeight.current = null;
    switchGuard.current = true;
    restoreItemsRef.current = items;
    /** 初始置顶档（子代理转录任务书场景）：复位到顶部并保持离底 —— 不写底部、
     *  items 变化也不自动跟随，直到用户滚回底缘（onScroll 复挂）或显式
     *  scrollToBottom()；不置 interrupted，复挂走既有闸门语义（与移动端 StreamPane
     *  initialPosition='top' 同款）。默认 'bottom'，其余调用方零变化。 */
    const initialTop = opts.current.initialPosition === 'top';
    const ratio = opts.current.restoreRatio?.() ?? null;
    if (ratio != null) {
      pendingRestoreRatio.current = ratio;
      restoreResolved.current = false;
      stickToBottom.current = false;
      setAtBottom(false);
      if (el) {
        const maxScroll = el.scrollHeight - el.clientHeight;
        if (maxScroll > 0) {
          el.scrollTop = ratio * maxScroll;
          notifyAncestorScrollBaselines(el, el.scrollTop);
          lastWritten.current = el.scrollTop;
          prevScrollTop.current = el.scrollTop;
          prevScrollHeight.current = el.scrollHeight;
          prevClientHeight.current = el.clientHeight;
          restoreResolved.current = true;
        } else {
          lastWritten.current = el.scrollTop;
          prevScrollTop.current = el.scrollTop;
        }
      }
    } else if (initialTop) {
      pendingRestoreRatio.current = null;
      restoreResolved.current = false;
      stickToBottom.current = false;
      setAtBottom(false);
      if (el) {
        el.scrollTop = 0;
        notifyAncestorScrollBaselines(el, 0);
        lastWritten.current = 0;
        prevScrollTop.current = 0;
        prevScrollHeight.current = el.scrollHeight;
        prevClientHeight.current = el.clientHeight;
      }
    } else {
      pendingRestoreRatio.current = null;
      restoreResolved.current = false;
      stickToBottom.current = true;
      setAtBottom(true);
      if (el) writeBottom(el, true);
    }
    if (switchGuardTimer.current) clearTimeout(switchGuardTimer.current);
    switchGuardTimer.current = setTimeout(() => {
      switchGuardTimer.current = null;
      switchGuard.current = false;
      const el2 = scrollRef.current;
      if (!el2 || interrupted.current) {
        pendingRestoreRatio.current = null;
        restoreResolved.current = false;
        return;
      }
      if (pendingRestoreRatio.current != null && !stickToBottom.current) {
        // 兜底收口：在无 ResizeObserver/MutationObserver（如测试桩）或延迟布局场景下完成最后重贴。
        reapplyRestore(el2);
        pendingRestoreRatio.current = null;
        restoreResolved.current = false;
      } else if (stickToBottom.current) {
        // 非 force：若用户在恢复窗口内已通过滚动条/键盘挪离 lastWritten，绝不强拉回底。
        writeBottom(el2, false);
      }
    }, SWITCH_GUARD_MS);
    return () => {
      if (switchGuardTimer.current) {
        clearTimeout(switchGuardTimer.current);
        switchGuardTimer.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  // ── 数据变化时贴底跟随（items 为 store 推送的稳定引用，仅在真有新记录时变化）──
  useEffect(() => {
    const el = scrollRef.current;
    if (pendingRestoreRatio.current != null && restoreResolved.current && items !== restoreItemsRef.current) {
      pendingRestoreRatio.current = null;
      restoreResolved.current = false;
    }
    if (el && canFollow()) writeBottom(el);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);

  // ── 内容高度变化逐帧贴底 + 恢复窗内持续重贴（契约 220 两段式第二步）──────────
  // 同时监听滚动容器自身：上方兄弟元素显隐、Composer 高度变化会缩放视口，
  // 仅监听内容不够。空列表时滚动容器不渲染（ref 为 null），从空变非空后重挂。
  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    const handleObserverTick = (): void => {
      if (pendingRestoreRatio.current != null) {
        reapplyRestore(el);
        return;
      }
      const viewportResized = prevClientHeight.current != null && prevClientHeight.current > 0 && prevClientHeight.current !== el.clientHeight;
      if (viewportResized && canFollow()) {
        // scroll 可能先于本观察器到达：解除它造成的离底假象，再补到 rail 上方的底部。
        interrupted.current = false;
        stickToBottom.current = true;
        setAtBottom(true);
      }
      if (viewportResized) {
        if (canFollow()) {
          writeBottom(el, true);
        } else if (interrupted.current) {
          // 只有明确打断跟随后才消费视口缩放基准；不能用 jumpToTop 留下的
          // lastWritten 相等当作写底许可。比例恢复/初始置顶与 touchActive 都未
          // 打断，必须保留旧基准，让滞后的 onScroll 仍能识别 viewportResized。
          prevClientHeight.current = el.clientHeight;
        }
      } else if (canFollow()) {
        writeBottom(el);
      } else if (el.scrollHeight - el.clientHeight <= 0 && !switchGuard.current) {
        // 内容不满一屏（清空 / 切换范围后历史短于视口 / 折叠收起后收缩）：离底态
        // 失去意义 —— 置 scrollTop 不产生滚动事件、atBottom 永无机会纠正，一键贴底
        // 钮会悬在无可滚动的列表上且点了没反应；同步位置基准避免后续长高被旧 lastWritten 误拦截。
        stickToBottom.current = true;
        interrupted.current = false;
        lastWritten.current = el.scrollTop;
        prevScrollTop.current = el.scrollTop;
        setAtBottom(true);
      }
    };
    return attachContentObservers(el, handleObserverTick, content);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasItems]);

  const onScroll = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    if (pendingRestoreRatio.current != null) {
      if (isProgrammaticScrollReconciled(el.scrollTop, lastWritten.current, 1)) {
        // 这一拍是程序化回贴触发的异步 scroll：同步游标、跳过记账且不撤消待定窗口。
        prevScrollTop.current = el.scrollTop;
        prevScrollHeight.current = el.scrollHeight;
        prevClientHeight.current = el.clientHeight;
        return;
      }
      // 值对账不等：用户在恢复窗内自己滚了（滚动条/键盘/代码），立即撤销待定恢复并按新位置记账。
      pendingRestoreRatio.current = null;
      restoreResolved.current = false;
      switchGuard.current = false;
      lastWritten.current = null;
      interrupted.current = true;
      if (stickToBottom.current) {
        stickToBottom.current = false;
        setAtBottom(false);
      }
    }
    const prev = prevScrollTop.current;
    const step = prev == null ? 0 : el.scrollTop - prev;
    prevScrollTop.current = el.scrollTop;
    const prevHeight = prevScrollHeight.current;
    const heightNow = el.scrollHeight;
    prevScrollHeight.current = heightNow;
    const viewportResized = prevClientHeight.current != null && prevClientHeight.current > 0 && prevClientHeight.current !== el.clientHeight;
    if (prevClientHeight.current != null) prevClientHeight.current = el.clientHeight;
    // 高度收缩会把 scrollTop 钳下来（折叠动画 / 图片回包收口）—— 那不是用户上滑。
    const contentShrunk = prevHeight != null && heightNow < prevHeight - 1;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    const near = dist < nearLimit(el);
    const atEdge = dist < edgeLimit(el);
    // 「收缩钳位」签名：内容变矮 → scrollTop 顶过新的 maxScroll → 浏览器把 scrollTop
    // 钳到内容末尾并派发本次 scroll。这不是用户滚动，复挂贴底的判据一律不得采信
    //（跳转到内容尾部附近的目标时必现：落点被钳到底缘，随后被重新武装拽回底部）。
    const clampedByShrink = contentShrunk && step < -1 && near;

    // rail 展开等纯视口缩放会产生 scroll 事件，但没有用户滚动意图。
    // 浏览器锚定已改写位置，按新的可见区域直接补底。
    if (viewportResized && canFollow()) {
      writeBottom(el, true);
      return;
    }

    // 真实向历史方向位移（且非高度收缩钳制）→ 视为打断：兜住「事件监听没赶上」的
    // 通道（拖滚动条 / 键盘翻页 / 代码滚动），与闸 1 互补。
    const movedAwayFromWritten = lastWritten.current != null && Math.abs(el.scrollTop - lastWritten.current) > 1;
    if ((!switchGuard.current || movedAwayFromWritten) && step < -2 && !contentShrunk && !near && !viewportResized) {
      switchGuard.current = false;
      interrupted.current = true;
      upwardGesture.current = false;
      downwardIntent.current = false;
      if (stickToBottom.current) {
        stickToBottom.current = false;
        setAtBottom(false);
      }
    }
    if (step < -1) downwardAccum.current = 0;
    else if (step > 0) downwardAccum.current += step;

    if (!near) {
      if (nearSettleTimer.current) {
        clearTimeout(nearSettleTimer.current);
        nearSettleTimer.current = null;
      }
      nearSettleHeight.current = null;
    }
    if (!near && switchGuard.current) return;

    // 闸 3：near=true 的两种不可信情形 —— 向上手势进行中（钉底落位伪装成回滚到底）、
    // 打断后未明确向下回滚（惯性残帧 / 程序化补偿把 scrollTop 推近底部）。保持离底。
    if (near && (upwardGesture.current || (interrupted.current && !downwardIntent.current))) {
      if (atEdge && downwardAccum.current >= DOWNWARD_INTENT_PX) {
        // 按住不放滑回底 / 滚轮连续下滚到底：明确向下意图 + 真实到缘 → 复挂。
        markAtBottom(el);
      } else {
        stickToBottom.current = false;
        setAtBottom(false);
        opts.current.onPersist?.(el, false);
        // 慢拖贴底可能既不产生方向信号，scroll 步进也太小：给一个 120ms 静止
        // 确认窗口，确实停在底缘且没有重新上滑就补判回底。
        // **闸门**：收缩钳位事件不挂该窗口 —— 那是浏览器把 scrollTop 钳到底的伪到底，
        // 挂上就等于把跳转落点重新武装成贴底，下一次内容增长即被钉回底部。
        if (!upwardGesture.current && !clampedByShrink) {
          if (nearSettleTimer.current) clearTimeout(nearSettleTimer.current);
          const settleTop = el.scrollTop;
          const settleHeight = el.scrollHeight;
          nearSettleHeight.current = settleHeight;
          nearSettleTimer.current = setTimeout(() => {
            nearSettleTimer.current = null;
            const el2 = scrollRef.current;
            if (!el2 || upwardGesture.current) return;
            // 高度判据：调度与开火之间内容收缩过 ⇒ 这次「仍在底缘」是回缩把 scrollTop
            // 钳到底的结果，不是用户停在了底部。
            const heightHeld = nearSettleHeight.current == null || el2.scrollHeight >= nearSettleHeight.current - 1;
            const edge = el2.scrollHeight - el2.scrollTop - el2.clientHeight < edgeLimit(el2);
            nearSettleHeight.current = null;
            if (heightHeld && edge && el2.scrollTop >= settleTop - 2) markAtBottom(el2);
          }, 120);
        }
        return;
      }
    }
    if (nearSettleTimer.current) {
      clearTimeout(nearSettleTimer.current);
      nearSettleTimer.current = null;
    }
    nearSettleHeight.current = null;
    // 收缩钳位事件：到底缘是浏览器钳制的产物，不是用户回底。**仅在非跟随态**（跳转/打断后）
    // 拒收：不得收养为贴底跟随、不得清粘性打断，也**不得把钳位位置写进 lastWritten**
    //（第 2 道闸的位置归属校验会拿它当基准，随后放行钉底 —— 这正是闸 2 拦不住本链的原因）。
    // **跟随态必须放行**（落到下面的 `stickToBottom.current = near`）：跟随期间一次
    // 「提交后迟滞收缩」同样产生本签名，若在此无条件解除跟随，跟随会一直掉线。
    if (clampedByShrink && !stickToBottom.current) {
      stickToBottom.current = false;
      setAtBottom(false);
      opts.current.onPersist?.(el, false);
      return;
    }
    stickToBottom.current = near;
    if (near) {
      // 用户已真实回到跟随态（闸 3 已把「不可信的 near」过滤掉了，走到这里就是可信的）：
      //  - 位置基准交还给当前视口位置，否则第 2 道闸会一直拿「上滑前我们写的旧位置」
      //    比对，复挂后的贴底被永久拒写；
      //  - 粘性打断一并清除。**口径必须是 near 而非 atEdge**：滚轮一格约 100px，
      //    下滚后停在距底 12~80px 是常态；若只在 12px 内清除，用户会卡在
      //    「canFollow() 恒假（静默不跟随）但 atBottom=true（按钮也不显示）」的死区，
      //    而内容在视口下方增高不产生 scroll 事件，该状态无法自愈。
      //    （移动端 StreamPane 就是 near 口径清除。）
      lastWritten.current = el.scrollTop;
      interrupted.current = false;
      downwardIntent.current = false;
      downwardAccum.current = 0;
    }
    // 按钮态 = **是否仍在跟随**（near 口径，非 12px 的严格到缘口径）：一键贴底钮的
    // 语义是「恢复跟随」，跟随中就不该出现 —— 用 atEdge 会让视口距底 40px（仍在
    // 跟随）时冒出按钮，比修复前还退步。位置记忆同口径（wasAtBottom 决定切回时
    // 是恢复比例位置还是贴底）。
    setAtBottom(near);
    opts.current.onPersist?.(el, near);
  };

  const scrollToBottom = (): void => {
    const el = scrollRef.current;
    if (!el) return;
    // 恢复贴底跟随意图（平滑滚动途中新记录到达时由 ResizeObserver 接管）。
    // 已知边界（与修复前的各端实现同形，非本次引入）：平滑滚动是异步的，途中
    // scrollTop ≠ 目标值 → 位置归属校验会拒绝途中的自动写入；若滚动期间内容增高
    // 超过跟随阈值，落点会停在旧底部、跟随掉线（用户再滚一下即恢复）。要彻底消除
    // 需要引入「平滑滚动进行中」状态位，属独立改进，本次不动。
    pendingRestoreRatio.current = null;
    restoreResolved.current = false;
    switchGuard.current = false;
    stickToBottom.current = true;
    interrupted.current = false;
    upwardGesture.current = false;
    downwardIntent.current = false;
    downwardAccum.current = 0;
    setAtBottom(true);
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    lastWritten.current = el.scrollHeight - el.clientHeight;
    prevScrollTop.current = el.scrollTop;
  };

  /**
   * 外部程序化跳转（刻度条 / 吸顶提问胶囊 / 搜索定位）前调用。
   *
   * 刻意**只置粘性打断，不置 upwardGesture**：后者的语义是「手指/滚轮手势正在
   * 进行中」，而程序化跳转根本没有手势来收尾 —— 置上就再没有事件把它复位，
   * 会让 canFollow() 永久为假、并顺带废掉 onScroll 里那条 120ms 静止复挂窗口。
   * 移动端 SessionPage.handleJumpToQuestion 是同款口径（只置 userInterrupt）。
   */
  const interruptFn = (): void => {
    const el = scrollRef.current;
    pendingRestoreRatio.current = null;
    restoreResolved.current = false;
    switchGuard.current = false;
    interrupted.current = true;
    upwardGesture.current = false;
    downwardIntent.current = false;
    downwardAccum.current = 0;
    if (stickToBottom.current) {
      stickToBottom.current = false;
      setAtBottom(false);
    }
    if (el) opts.current.onPersist?.(el, false);
  };

  const acknowledgePrependScroll = (ackOpts?: { wasNotScrollable?: boolean }): void => {
    const el = scrollRef.current;
    if (!el) return;
    lastWritten.current = el.scrollTop;
    prevScrollTop.current = el.scrollTop;
    prevScrollHeight.current = el.scrollHeight;
    prevClientHeight.current = el.clientHeight;
    notifyAncestorScrollBaselines(el, el.scrollTop);
    downwardAccum.current = 0;
    downwardIntent.current = false;
    const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (ackOpts?.wasNotScrollable && dist < edgeLimit(el)) {
      interrupted.current = false;
      upwardGesture.current = false;
      stickToBottom.current = true;
      setAtBottom(true);
    }
  };

  const jumpToTop = (top: number, behavior: ScrollBehavior = 'smooth'): void => {
    const el = scrollRef.current;
    const clampedTop = Math.max(0, top);
    pendingRestoreRatio.current = null;
    restoreResolved.current = false;
    switchGuard.current = false;
    interrupted.current = true;
    upwardGesture.current = false;
    downwardIntent.current = false;
    downwardAccum.current = 0;
    stickToBottom.current = false;
    setAtBottom(false);
    if (!el) return;
    if (behavior === 'smooth' && typeof el.scrollTo === 'function') {
      el.scrollTo({ top: clampedTop, behavior: 'smooth' });
      lastWritten.current = clampedTop;
    } else {
      el.scrollTop = clampedTop;
      lastWritten.current = el.scrollTop;
      notifyAncestorScrollBaselines(el, el.scrollTop);
    }
    prevScrollTop.current = el.scrollTop;
    opts.current.onPersist?.(el, false);
  };

  return {
    scrollRef,
    contentRef,
    atBottom,
    onScroll,
    scrollToBottom,
    jumpToTop,
    interrupt: interruptFn,
    acknowledgePrependScroll,
  };
}
