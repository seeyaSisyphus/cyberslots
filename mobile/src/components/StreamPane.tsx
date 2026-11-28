import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type MutableRefObject,
  type ReactNode,
} from 'react';
import type { RemoteMessage } from '../rpc/protocol';
import { renderItemHeadId } from '../pages/messageWindow';
import {
  applyPrependCompensation,
  capturePrependSnapshot,
  isPrependScrollBusy,
  olderPrefetchThresholdPx,
  waitForPrependIdle,
} from '../pages/prependAnchor';
import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';
import { BackToBottom } from './BackToBottom';
import { renderItemKey, StreamRenderCtxContext, type buildRenderItems, type StreamRenderContext } from './streamContext';
import { RenderItemNode } from './StreamItems';

/** 距底 < 48px 视为「贴底」——跟随态判定口径。 */
const NEAR_BOTTOM_PX = 48;
/** 输入层打断的单次累计位移阈值（同 SessionPage 的 8px）。 */
const GESTURE_PX = 8;

export interface StreamPanePrependHandle {
  /** 在状态提交前捕获当前 DOM 锚点（与 SideChatOverlay / SessionPage 同构）。 */
  capture: (opts?: { viewport?: boolean; preservePin?: boolean }) => void;
  /** 等触摸/惯性停稳再前插，避免抢断手势造成视口跃迁。 */
  waitForIdle: (shouldAbort: () => boolean) => Promise<boolean>;
}

/** 赛马与子代理共用的只读消息阅读区；数据获取和审批由调用方负责。 */
export function StreamPane({
  items, ctx, scrollKey, initialPosition = 'bottom', before, after, empty,
  className = 'min-h-0 flex-1', style,
  showBackToBottom = true,
  hasOlder = false,
  loadingOlder = false,
  onLoadOlder,
  prependHandleRef,
}: {
  items: ReturnType<typeof buildRenderItems<RemoteMessage>>;
  ctx: StreamRenderContext;
  scrollKey: string;
  initialPosition?: 'top' | 'bottom';
  before?: ReactNode;
  /** 流末尾附加块（随内容滚动，不占常驻空间）：子代理「结果摘要」等收尾段。 */
  after?: ReactNode;
  empty?: ReactNode;
  className?: string;
  style?: CSSProperties;
  /** 是否启用回到底部悬浮圆钮（默认 true；内嵌限高卡片传 false 避免双重悬浮按钮混淆）。 */
  showBackToBottom?: boolean;
  /** 窗口上方是否还有未加载的历史消息。 */
  hasOlder?: boolean;
  loadingOlder?: boolean;
  /** 上滑接近顶部或点击顶部入口时加载更早消息；返回 false 记入失败冷却。 */
  onLoadOlder?: (opts: { manual?: boolean; trigger?: 'scroll' }) => Promise<boolean | void> | void;
  prependHandleRef?: MutableRefObject<StreamPanePrependHandle | null>;
}): JSX.Element {
  const t = useT();
  const bodyRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pinRef = useRef(initialPosition === 'bottom');
  /** 粘性打断：手势/滚轮结束、touchcancel 后仍有效（同 SessionPage 两级信号）。 */
  const interruptedRef = useRef(false);
  /** 本手势/本段滚轮进行中的向上打断。 */
  const upwardRef = useRef(false);
  /** 打断后是否出现过「用户明确向下回滚」——复挂门禁的一半。 */
  const downwardRef = useRef(false);
  /** 我们最后一次写入的 scrollTop（位置归属校验基准，见下方 useLayoutEffect 注释）。 */
  const lastWrittenRef = useRef<number | null>(null);
  const lastScrollTopRef = useRef<number | null>(null);
  const programmaticTopRef = useRef<number | null>(null);
  const lastUserScrollAtRef = useRef(0);
  const touchActiveRef = useRef(false);
  const prependSnapRef = useRef<ReturnType<typeof capturePrependSnapshot>>(null);
  const prependPinRef = useRef(false);
  const olderFailStreakRef = useRef(0);
  const olderCooldownUntilRef = useRef(0);
  const olderTriggerLockRef = useRef(false);
  const hasOlderRef = useRef(hasOlder);
  hasOlderRef.current = hasOlder;
  const loadingOlderRef = useRef(loadingOlder);
  loadingOlderRef.current = loadingOlder;
  const onLoadOlderRef = useRef(onLoadOlder);
  onLoadOlderRef.current = onLoadOlder;
  const keyRef = useRef<string>();
  const [atBottom, setAtBottom] = useState(true);

  const clearOlderRetry = useCallback((): void => {
    olderFailStreakRef.current = 0;
    olderCooldownUntilRef.current = 0;
  }, []);

  const triggerOlder = useCallback((opts: { manual?: boolean; trigger?: 'scroll' }): void => {
    const fn = onLoadOlderRef.current;
    if (!fn || !hasOlderRef.current || loadingOlderRef.current || olderTriggerLockRef.current) return;
    const manual = opts.manual === true;
    if (manual) {
      clearOlderRetry();
    } else if (performance.now() < olderCooldownUntilRef.current) {
      return;
    }
    // 主动上滑或点按「加载更早消息」：立刻解除贴底，防止前插后下一次追高拉回底部。
    interruptedRef.current = true;
    pinRef.current = false;
    downwardRef.current = false;
    olderTriggerLockRef.current = true;
    void Promise.resolve(fn(opts))
      .then((ok) => {
        if (ok === false) {
          olderFailStreakRef.current += 1;
          olderCooldownUntilRef.current =
            performance.now() + Math.min(8_000, 900 * Math.pow(2, Math.min(3, olderFailStreakRef.current - 1)));
        } else {
          clearOlderRetry();
        }
      })
      .catch(() => {
        olderFailStreakRef.current += 1;
        olderCooldownUntilRef.current =
          performance.now() + Math.min(8_000, 900 * Math.pow(2, Math.min(3, olderFailStreakRef.current - 1)));
      })
      .finally(() => {
        olderTriggerLockRef.current = false;
      });
  }, [clearOlderRetry]);

  useEffect(() => {
    if (!prependHandleRef) return;
    prependHandleRef.current = {
      capture: (opts) => {
        const el = bodyRef.current;
        if (!el || !contentRef.current) return;
        prependSnapRef.current = capturePrependSnapshot(el, contentRef.current, { viewport: opts?.viewport === true });
        prependPinRef.current =
          opts?.preservePin === true &&
          pinRef.current &&
          !interruptedRef.current &&
          !upwardRef.current &&
          !touchActiveRef.current &&
          el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX;
      },
      waitForIdle: (shouldAbort) => {
        const opts = {
          getScroller: () => bodyRef.current,
          isTouchActive: () => touchActiveRef.current,
          getLastUserScrollAt: () => lastUserScrollAtRef.current,
          shouldAbort,
          bottomEdgePx: NEAR_BOTTOM_PX,
        };
        return !isPrependScrollBusy(opts) ? Promise.resolve(true) : waitForPrependIdle(opts);
      },
    };
    return () => {
      prependHandleRef.current = null;
    };
  }, [prependHandleRef]);

  /** 写底部 —— 所有自动贴底的唯一出口。 */
  const writeBottom = useCallback((el: HTMLDivElement, force = false): void => {
    if (!force) {
      // 位置归属：视口已被挪走（用户拖动/惯性）就不写，绝不抹掉用户位置。
      // 这是纯位置事实，与事件投递时序无关 —— 手指拖动期 React 重渲染不会误钉。
      const w = lastWrittenRef.current;
      if (w != null && Math.abs(el.scrollTop - w) > 1) return;
    }
    el.scrollTop = el.scrollHeight;
    lastWrittenRef.current = el.scrollTop;
  }, []);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (keyRef.current !== scrollKey) {
      // 换任务/换泳道：复位两级打断，按 initialPosition 落位。
      keyRef.current = scrollKey;
      interruptedRef.current = false;
      upwardRef.current = false;
      downwardRef.current = false;
      prependSnapRef.current = null;
      prependPinRef.current = false;
      programmaticTopRef.current = null;
      clearOlderRetry();
      pinRef.current = initialPosition === 'bottom';
      el.scrollTop = pinRef.current ? el.scrollHeight : 0;
      lastWrittenRef.current = el.scrollTop;
      lastScrollTopRef.current = el.scrollTop;
    } else {
      const snap = prependSnapRef.current;
      const commitPin = prependPinRef.current;
      prependSnapRef.current = null;
      prependPinRef.current = false;
      if (commitPin && !touchActiveRef.current && !interruptedRef.current && !upwardRef.current) {
        writeBottom(el, true);
        lastScrollTopRef.current = el.scrollTop;
      } else if (snap && contentRef.current) {
        const { appliedDelta } = applyPrependCompensation(el, contentRef.current, snap);
        if (Math.abs(appliedDelta) >= 0.5) programmaticTopRef.current = el.scrollTop;
        lastWrittenRef.current = el.scrollTop;
        lastScrollTopRef.current = el.scrollTop;
      } else if (pinRef.current && !interruptedRef.current && !upwardRef.current) {
        writeBottom(el);
        lastScrollTopRef.current = el.scrollTop;
      }
    }
    setAtBottom(el.scrollHeight - el.scrollTop - el.clientHeight < NEAR_BOTTOM_PX);
  }, [items, scrollKey, initialPosition, writeBottom, clearOlderRetry]);

  // 内容高度变化追高（同 SessionPage）：卡片就地展开 / 收起、图片回包、过渡动画逐帧
  // 撑高都不改 items，只靠上面的 layoutEffect 就要等下一帧流式数据才补底 —— 期间底部
  // 内容被顶出视口再一把拉回（契约 467）。RO 在布局后、绘制前回调，同帧钉底；写入仍走
  // writeBottom 的位置归属校验，用户拖动 / 惯性中的视口不会被抢。
  // 观察滚动区的**直接子节点**而不另包一层：空态（`h-full` 居中）依赖滚动区本身作
  // 百分比高度基准，包一层 auto 高的 div 会把它压扁。子节点增删（空态 ↔ 列表、
  // before/after 出现）由 MutationObserver 补挂观察。
  useEffect(() => {
    const el = bodyRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => {
      if (pinRef.current && !interruptedRef.current && !upwardRef.current) writeBottom(el);
    });
    for (const child of Array.from(el.children)) ro.observe(child);
    ro.observe(el);
    const mo = new MutationObserver((records) => {
      for (const r of records) {
        r.removedNodes.forEach((n) => { if (n instanceof Element) ro.unobserve(n); });
        r.addedNodes.forEach((n) => { if (n instanceof Element) ro.observe(n); });
      }
    });
    mo.observe(el, { childList: true });
    return () => {
      mo.disconnect();
      ro.disconnect();
    };
  }, [writeBottom]);

  // ── 输入层立即打断（wheel / 触摸拖动）────────────────────────────────
  // 流式期 drip 持续撑高内容，React 重渲染（items 变）会同步钉底；必须按输入设备
  // 自身的位移在手势层立即解除跟随 —— 判定不看 scrollTop（它会被钉底篡改）。
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    let lastTouchY: number | null = null;
    let accum = 0;
    const interrupt = (): void => {
      interruptedRef.current = true;
      upwardRef.current = true;
      downwardRef.current = false;
      if (pinRef.current) {
        pinRef.current = false;
        setAtBottom(false);
      }
    };
    const onWheel = (e: WheelEvent): void => {
      if (e.deltaY < 0) {
        interrupt();
        upwardRef.current = false; // 滚轮是一次性事件，无「手势结束」可等
        if (el.scrollTop <= 2 && (olderFailStreakRef.current === 0 || e.deltaY < -2)) {
          triggerOlder({ trigger: 'scroll' });
        }
      } else if (e.deltaY > 0) {
        downwardRef.current = true;
        upwardRef.current = false;
      }
    };
    const onTouchStart = (e: TouchEvent): void => {
      const t = e.touches[0];
      if (!t || !el.contains(e.target as Node)) return;
      touchActiveRef.current = true;
      lastTouchY = t.clientY;
      accum = 0;
      upwardRef.current = false;
      downwardRef.current = false; // 新手势重新判定方向
    };
    const onTouchMove = (e: TouchEvent): void => {
      if (lastTouchY == null) return;
      const t = e.touches[0];
      if (!t) return;
      const frameDy = t.clientY - lastTouchY;
      lastTouchY = t.clientY;
      if (frameDy > 0) {
        // 手指下滑 = 内容上翻（累计位移判定：慢拖单帧只有 1~3px）。
        if (accum < 0) accum = 0;
        accum += frameDy;
        if (accum > GESTURE_PX) {
          interrupt();
          accum = 0;
          if (el.scrollTop <= 2) triggerOlder({ trigger: 'scroll' });
        }
      } else if (frameDy < 0) {
        if (accum > 0) accum = 0;
        accum += frameDy;
        if (accum < -GESTURE_PX) {
          downwardRef.current = true;
          upwardRef.current = false;
          accum = 0;
        }
      }
    };
    const onTouchEnd = (): void => {
      touchActiveRef.current = false;
      lastTouchY = null;
      accum = 0;
      upwardRef.current = false; // 手势结束；粘性打断保留
    };
    el.addEventListener('wheel', onWheel, { passive: true });
    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: true });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
    };
  }, [scrollKey, triggerOlder]);

  return (
    <div className={`relative flex flex-col ${className}`} style={style}>
      <div
        ref={bodyRef}
        data-stream-pane
        className="scroll-quiet min-h-0 flex-1 overflow-y-auto overflow-x-hidden overscroll-contain px-4 py-3"
        style={{ overflowAnchor: 'none' }}
        onScroll={(e) => {
          const el = e.currentTarget;
          const prevTop = lastScrollTopRef.current;
          const step = prevTop == null ? 0 : el.scrollTop - prevTop;
          lastScrollTopRef.current = el.scrollTop;
          const isProgrammatic =
            programmaticTopRef.current != null && Math.abs(el.scrollTop - programmaticTopRef.current) < 1;
          if (isProgrammatic) {
            programmaticTopRef.current = null;
          } else {
            lastUserScrollAtRef.current = performance.now();
          }
          const triggerPx = isProgrammatic ? 80 : olderPrefetchThresholdPx(el, step);
          const checkOlderFromScroll = (): void => {
            if (!hasOlderRef.current || !onLoadOlderRef.current || loadingOlderRef.current) return;
            if (el.scrollTop >= Math.max(80, triggerPx)) {
              if (olderFailStreakRef.current > 0) clearOlderRetry();
              return;
            }
            if (el.scrollTop >= triggerPx) return;
            if (pinRef.current && !interruptedRef.current && !upwardRef.current && step >= 0) return;
            if (olderFailStreakRef.current > 0 && (isProgrammatic || step >= -2)) return;
            triggerOlder({ trigger: 'scroll' });
          };
          const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
          const bottom = dist < NEAR_BOTTOM_PX;
          // 位置事实驱动：到底即恢复跟随、离底即解除 —— 惯性滚动、拖滚动条、
          // wheel 一次到底等所有通道统一由 onScroll 收敛，无预判缺口。
          // 但 near=true 在两种情形下不可信：向上手势进行中（钉底落位伪装成回滚）、
          // 打断后未明确向下回滚（惯性残帧/程序化补偿把 scrollTop 推近底部）。
          if (bottom && (upwardRef.current || (interruptedRef.current && !downwardRef.current))) {
            pinRef.current = false;
            setAtBottom(false);
            checkOlderFromScroll();
            return;
          }
          pinRef.current = bottom;
          if (bottom) {
            // 真实回到跟随态：把位置基准交还给当前视口位置，否则位置归属校验
            // 会一直拿打断前的旧位置比对，复挂后的贴底被永久拒写。
            interruptedRef.current = false;
            downwardRef.current = false;
            lastWrittenRef.current = el.scrollTop;
          }
          // 按钮态 = 是否仍在跟随（48px 口径），与修复前一致：一键贴底钮的语义是
          // 「恢复跟随」，用 12px 的严格到缘口径会让距底 40px（仍在跟随）时冒出按钮。
          setAtBottom(bottom);
          checkOlderFromScroll();
        }}
      >
        <StreamRenderCtxContext.Provider value={null}>
          {before}
          {hasOlder && items.length > 0 && onLoadOlder && (
            <div className="mb-2 flex justify-center py-0.5">
              <button
                type="button"
                data-testid="stream-pane-load-older"
                disabled={loadingOlder}
                onClick={() => triggerOlder({ manual: true })}
                className="flex min-h-[26px] items-center gap-1.5 rounded-full px-3 py-1 text-[11px] leading-[16px]"
                style={{
                  color: loadingOlder ? 'var(--ink-soft)' : 'var(--ink-faint)',
                  background: 'var(--bg-panel)',
                  border: '1px solid var(--line)',
                }}
              >
                {loadingOlder ? (
                  <>
                    <BrandSpinner size={11} color="var(--accent)" /> {t('loadingOlder')}
                  </>
                ) : (
                  <span>↑ {t('loadOlderMessages')}</span>
                )}
              </button>
            </div>
          )}
          {items.length ? (
            <div key={scrollKey} ref={contentRef} className="space-y-2 text-[13px]" style={{ overflowWrap: 'anywhere' }}>
              {items.map((it) => {
                const key = renderItemKey(it);
                return (
                  <div key={key} data-msg-id={renderItemHeadId(it) ?? key} data-item-key={key}>
                    <RenderItemNode it={it} ctx={ctx} />
                  </div>
                );
              })}
            </div>
          ) : empty}
          {after}
        </StreamRenderCtxContext.Provider>
      </div>
      {showBackToBottom && (
        <BackToBottom show={!atBottom && items.length > 0} onClick={() => {
          const el = bodyRef.current;
          if (!el) return;
          pinRef.current = true;
          interruptedRef.current = false;
          upwardRef.current = false;
          downwardRef.current = false;
          el.scrollTop = el.scrollHeight;
          lastWrittenRef.current = el.scrollTop;
          setAtBottom(true);
        }} />
      )}
    </div>
  );
}
