/**
 * QuestionPin — 滚动时把「当前提问」钉在消息区顶部（截图同款交互）：
 * 当某条提问气泡完全滚出视口上缘后，顶部浮出一颗右对齐的提问胶囊
 * （与用户气泡同色系，单行摘要），点击平滑回跳到该提问；下一条提问
 * 滚近顶缘时按 sticky 分组头手感把胶囊顶出去，越过顶缘后接棒换字，
 * 两者永不重叠。纯只读浮层——不改消息流布局与数据，
 * offsetTop 测量方式与 TurnRail 一致（scroller 为 relative 定位父）。
 */

import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { getMessageArrayTransition } from '@shared/messageArrayTransition';
import { formatPinnedQuestionDocuments, formatPinnedQuestionSelections, isPinnableQuestion } from '@shared/questionPin';
import { escapeCssAttrValue } from '@shared/turnOutline';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import type { UnifiedMessage } from '@shared/types';

import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { resolveChatColumnLayout, resolveScrollerGutters, type ChatColumnMode } from './chatColumnLayout';
import { useConversationSurfaceState } from './stream/ConversationColumnShell';
import { SURFACE_PROFILES } from './stream/conversationSurface';
import { uploadedDocumentNames } from './UserDocumentChips';

const RESIZE_THROTTLE_MS = 200;
/** 可见提问气泡底缘离开视口顶缘的判定容差（px）：
 *  实测可见气泡本体 [data-user-bubble]（排除其下常驻占位的 22px 透明 hover 操作行与标志徽章）后，
 *  bottom <= scrollTop + 1 既避免气泡仍在视口内（>=2px）时提前重复浮出胶囊，
 *  也兜住 125%/150%/175% DPI 亚像素取整残差，确保气泡刚离开视窗即刻浮现、零死区。 */
const EXIT_TOLERANCE_PX = 1;
/** 滚动帧边界复核判定偏移漂移的最小阈值（px）。 */
const BOUNDARY_DRIFT_EPS_PX = 0.5;

interface QuestionOffsetEntry {
  id: string;
  text: string;
  msgNode: HTMLElement;
  bubbleEl: HTMLElement | null;
  offsetTop: number;
  offsetHeight: number;
}

function offsetTopRelativeToScroller(scroller: HTMLElement, el: HTMLElement): number {
  let top = el.offsetTop;
  let parent = el.offsetParent;
  while (parent instanceof HTMLElement && parent !== scroller && scroller.contains(parent)) {
    top += parent.offsetTop + parent.clientTop;
    parent = parent.offsetParent;
  }
  if (parent instanceof HTMLElement && parent !== scroller && parent === scroller.offsetParent) {
    top -= scroller.offsetTop + scroller.clientTop;
  }
  return top;
}

interface ScrollerMeasureContext {
  useRect: boolean;
  srTop: number;
  invScale: number;
  scrollTop: number;
  clientTop: number;
}

function snapshotScroller(scroller: HTMLElement): ScrollerMeasureContext {
  const sr = scroller.getBoundingClientRect();
  if (scroller.clientHeight > 0 && sr.height > 0) {
    // 仅当存在真实缩放（与整数 offsetHeight 差值 > 1px）时才启用 scaleY 归一：
    // 常态无缩放时 offsetHeight 的 ±0.5px 整数取整误差若参与相除，会按 scrollTop 放大数十像素。
    const rawScaleY =
      scroller.offsetHeight > 0 && Math.abs(sr.height - scroller.offsetHeight) > 1
        ? sr.height / scroller.offsetHeight
        : 1;
    if (rawScaleY > 0.1) {
      return {
        useRect: true,
        srTop: sr.top,
        invScale: 1 / rawScaleY,
        scrollTop: scroller.scrollTop,
        clientTop: scroller.clientTop,
      };
    }
  }
  return {
    useRect: false,
    srTop: 0,
    invScale: 1,
    scrollTop: scroller.scrollTop,
    clientTop: scroller.clientTop,
  };
}

/** 测量单条提问气泡相对滚动容器内容顶缘的几何区间（top / height）。
 *  真实浏览器下优先测可见气泡本体 [data-user-bubble] 的实时盒模型（排除其下 22px 透明操作行与
 *  标志徽章，并按真实 scaleY 归一以免疫 modal-scale-in 等缩放过渡）；jsdom 零排版单测回退 offsetTop/offsetHeight。 */
function measureQuestionBounds(
  scroller: HTMLElement,
  msgNode: HTMLElement,
  bubbleEl?: HTMLElement | null,
  ctx?: ScrollerMeasureContext,
): { top: number; height: number } {
  const bubble =
    bubbleEl === undefined
      ? msgNode.querySelector<HTMLElement>('[data-user-bubble]')
      : bubbleEl && bubbleEl.isConnected
        ? bubbleEl
        : null;
  const snap = ctx ?? snapshotScroller(scroller);
  if (snap.useRect) {
    const bubbleRect = bubble ? bubble.getBoundingClientRect() : null;
    const targetRect =
      bubbleRect && bubbleRect.height > 0 ? bubbleRect : msgNode.getBoundingClientRect();
    if (targetRect.height > 0) {
      return {
        top: (targetRect.top - snap.srTop) * snap.invScale - snap.clientTop + snap.scrollTop,
        height: targetRect.height * snap.invScale,
      };
    }
  }
  const target =
    bubble && (bubble.offsetTop !== 0 || bubble.offsetHeight !== 0) ? bubble : msgNode;
  return {
    top: offsetTopRelativeToScroller(scroller, target),
    height: target.offsetHeight,
  };
}

function findPinnedIndex(table: readonly QuestionOffsetEntry[], line: number): number {
  let lo = 0;
  let hi = table.length - 1;
  let idx = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const entry = table[mid]!;
    if (entry.offsetTop + entry.offsetHeight <= line) {
      idx = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return idx;
}

function QuestionPin({
  sessionId,
  scrollRef,
  messages: messagesProp,
  columnLayout: columnLayoutProp,
  onBeforeJump,
  onJumpToTop,
  onEnsureMessageMounted,
  mountedBatchVersion,
}: {
  sessionId: string;
  scrollRef: React.RefObject<HTMLDivElement>;
  /** 可选显式消息源（供 SideChatPanel 传入跳过 forkSeedCount 且含 pending 的可见切片）。 */
  messages?: readonly UnifiedMessage[];
  /** 列宽几何宿主（缺省时自动读取 ConversationColumnShell；独立单测无壳时回落 chat）。 */
  columnLayout?: ChatColumnMode;
  /** 跳转前回调：置粘性打断，防止落点被在途推流（drip + ResizeObserver）拽回底部。 */
  onBeforeJump?: () => void;
  /** 可选统一滚动端口（收口到 useStickToBottom.jumpToTop，遵守契约 856）。 */
  onJumpToTop?: (top: number, behavior?: ScrollBehavior) => void;
  /** 渐进挂载宿主：按目标消息 id 打开有界锚点窗口（不触发全量挂载）。 */
  onEnsureMessageMounted?: (targetMessageId?: string) => void;
  /** 渐进挂载分批推进版本号：推进时重建偏移表。 */
  mountedBatchVersion?: number;
}): JSX.Element | null {
  const t = useT();
  const { surface, isPortalReset } = useConversationSurfaceState();
  if (isPortalReset && !columnLayoutProp) {
    throw new Error(
      'QuestionPin cannot read an inherited surface across a portal boundary; wrap this portal subtree in <ConversationColumnShell>',
    );
  }
  const columnLayout: ChatColumnMode =
    columnLayoutProp ?? (surface ? SURFACE_PROFILES[surface].columnMode : 'chat');
  // 与 StreamViewport 滚动容器同源派生（缺 surface 的独立单测 / 显式 columnLayout 场景回落 false = 现状）。
  const hoverExpand = surface ? SURFACE_PROFILES[surface].scrollerHoverExpand : false;
  const storeMessages = useChatStore((s) => (messagesProp ? undefined : s.ui[sessionId]?.messages));
  const messages = messagesProp ?? storeMessages;
  const [pinned, setPinned] = useState<{ sessionId: string; id: string; text: string } | null>(null);
  // 下一条提问逼近顶缘时把胶囊往上推出去的位移（≤0，sticky 分组头手感）。
  const [push, setPush] = useState(0);
  // 滚动条占宽 — 浮层盖在含滚动条的全宽上，而消息列在客户区内居中；
  // 右缘扣掉它才能和气泡同轴。
  const [sbw, setSbw] = useState(0);
  const pinRef = useRef<HTMLButtonElement>(null);

  // 判据（含「纯图片提问也算一问」「赛马结果不算提问」）唯一真源是 @shared/questionPin；
  // 仅当可钉住用户提问的 (id, text) 列表真正变化时才换数组引用，避免流式 assistant delta
  // 每 16ms 触发 useEffect 同步 querySelector + offsetTop 强制回流。
  const docFallbackLabel = t('pinnedQuestionDocument');
  const imageFallbackLabel = t('pinnedQuestionImage');
  const offsetTableRef = useRef<QuestionOffsetEntry[]>([]);
  const unmeasuredCountRef = useRef(0);
  const cachedMetricsRef = useRef<{ pinH: number; sbw: number; clientWidth: number }>({
    pinH: 32,
    sbw: 0,
    clientWidth: 0,
  });
  const lastResizeEventAtRef = useRef(-Infinity);
  const lastResizeRebuildAtRef = useRef(-Infinity);
  const resizeBurstUntilRef = useRef(-Infinity);
  const prevMessagesRef = useRef<readonly UnifiedMessage[] | undefined>(undefined);
  const prevUserMsgsRef = useRef<Array<Extract<UnifiedMessage, { kind: 'user' }>>>([]);
  const userMsgs = useMemo(() => {
    const prevMsgs = prevMessagesRef.current;
    const prev = prevUserMsgsRef.current;
    // O(1) 快路径：仅非 user 尾部消息经 ops 更新（60Hz 助手流式 delta）时跳过全数组 filter。
    if (prevMsgs && messages) {
      const transition = getMessageArrayTransition(prevMsgs, messages);
      if (transition && transition.kind === 'tail' && !transition.touchedKinds.has('user')) {
        return prev;
      }
    }
    const next = (messages ?? []).filter(
      (m): m is Extract<UnifiedMessage, { kind: 'user' }> => isPinnableQuestion(m),
    );
    if (
      prev.length === next.length &&
      prev.every(
        (p, idx) =>
          p.id === next[idx]!.id &&
          p.text === next[idx]!.text &&
          p.attachments === next[idx]!.attachments &&
          p.selections === next[idx]!.selections &&
          p.sessionLinks === next[idx]!.sessionLinks,
      )
    ) {
      return prev;
    }
    return next;
  }, [messages]);
  // 契约 856：跨渲染快照仅在提交后的 useLayoutEffect 同步（严禁 render/useMemo 期写 ref）。
  useLayoutEffect(() => {
    prevMessagesRef.current = messages;
    prevUserMsgsRef.current = userMsgs;
  }, [messages, userMsgs]);

  // 200ms 节流重建偏移表 + 缓存 pinH/sbw（单次 querySelectorAll first-write-wins 建表，替代 O(T) 逐轮 querySelector）。
  // 未排版（0×0）节点不入有序二分表，保证单调性且不污染上推位移，仅计入 unmeasuredCountRef 供惰性补建。
  const rebuildTable = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller) {
      offsetTableRef.current = [];
      unmeasuredCountRef.current = 0;
      return;
    }
    const firstNodeById = new Map<string, HTMLElement>();
    const nodes = scroller.querySelectorAll('[data-msg-id]');
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!(node instanceof HTMLElement)) continue;
      const id = node.getAttribute('data-msg-id');
      if (id && !firstNodeById.has(id)) firstNodeById.set(id, node);
    }
    const snap = snapshotScroller(scroller);
    const table: QuestionOffsetEntry[] = [];
    let unmeasuredCount = 0;
    for (const m of userMsgs) {
      const node = firstNodeById.get(m.id);
      if (!node) continue;
      const bubbleEl = node.querySelector<HTMLElement>('[data-user-bubble]');
      const { top, height } = measureQuestionBounds(scroller, node, bubbleEl, snap);
      if (top === 0 && height === 0) {
        unmeasuredCount += 1;
        continue;
      }
      const label = formatSessionLinkPlainText(m.text, m.sessionLinks).replace(/\s+/g, ' ').trim();
      const docLabel = formatPinnedQuestionDocuments(
        uploadedDocumentNames(m.attachments),
        undefined,
        docFallbackLabel,
      );
      table.push({
        id: m.id,
        text:
          label ||
          formatPinnedQuestionSelections(m.selections) ||
          formatPinnedQuestionSelections(m.selectionSummaries) ||
          (typeof m.pinLabel === 'string' ? m.pinLabel.replace(/\s+/g, ' ').trim() : '') ||
          docLabel ||
          imageFallbackLabel,
        msgNode: node,
        bubbleEl,
        offsetTop: top,
        offsetHeight: height,
      });
    }
    offsetTableRef.current = table;
    unmeasuredCountRef.current = unmeasuredCount;
    const pinH = pinRef.current?.offsetHeight ?? cachedMetricsRef.current.pinH;
    const nextSbw = scroller.offsetWidth - scroller.clientWidth;
    cachedMetricsRef.current = {
      pinH: pinH > 0 ? pinH : 32,
      sbw: nextSbw,
      clientWidth: scroller.clientWidth,
    };
    setSbw((prev) => (prev === nextSbw ? prev : nextSbw));
  }, [userMsgs, scrollRef, docFallbackLabel, imageFallbackLabel]);

  const zeroRebuildCountRef = useRef(0);

  // rAF 滚动帧二分查偏移表；非高频 ResizeObserver 突发期复核边界 1~2 个缓存节点的实时几何
  // （零 querySelector；常态稳态无写操作时不触发强制回流；60Hz 流式突发期完全跳过 DOM 测量），
  // 根除折叠/图片加载/min-h-full 等导致的陈旧偏移漂移。
  const updateFromTable = useCallback((skipBoundaryVerify = false) => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let table = offsetTableRef.current;
    // 首帧未排完版（或 jsdom 挂载后才注入 offsetTop/offsetHeight）时惰性补建；隐藏容器连续 2 帧全 0 熔断防空扫。
    // skipBoundaryVerify 为真（刚由 update() 同步 rebuildTable 完毕）时跳过，避免同帧二次空扫。
    if (
      !skipBoundaryVerify &&
      table.length === 0 &&
      unmeasuredCountRef.current > 0 &&
      zeroRebuildCountRef.current < 2
    ) {
      zeroRebuildCountRef.current += 1;
      rebuildTable();
      table = offsetTableRef.current;
      if (table.length > 0) {
        zeroRebuildCountRef.current = 0;
      }
    }
    // 挂载首帧 / 隐藏容器 / jsdom 尚未注入布局时无已测条目：不得误判为已滚出顶缘闪出幽灵胶囊。
    if (table.length === 0) {
      setPinned(null);
      setPush(0);
      return;
    }
    const line = scroller.scrollTop + EXIT_TOLERANCE_PX;
    let idx = findPinnedIndex(table, line);

    const inResizeBurst = performance.now() < resizeBurstUntilRef.current;
    if (!skipBoundaryVerify && !inResizeBurst) {
      const checkCur = idx >= 0 ? table[idx] : undefined;
      const checkNext = table[idx + 1];
      const isDisconnected = (e: QuestionOffsetEntry | undefined): boolean =>
        e != null && (!e.msgNode.isConnected || (e.bubbleEl !== null && !e.bubbleEl.isConnected));
      if (isDisconnected(checkCur) || isDisconnected(checkNext)) {
        rebuildTable();
        table = offsetTableRef.current;
        if (table.length === 0) {
          setPinned(null);
          setPush(0);
          return;
        }
        lastResizeRebuildAtRef.current = performance.now();
        idx = findPinnedIndex(table, line);
      } else {
        const snap = snapshotScroller(scroller);
        const widthChanged = scroller.clientWidth !== cachedMetricsRef.current.clientWidth;
        const entryDrifted = (e: QuestionOffsetEntry | undefined): boolean => {
          if (!e) return false;
          const live = measureQuestionBounds(scroller, e.msgNode, e.bubbleEl, snap);
          return (
            Math.abs(live.top - e.offsetTop) > BOUNDARY_DRIFT_EPS_PX ||
            Math.abs(live.height - e.offsetHeight) > BOUNDARY_DRIFT_EPS_PX
          );
        };
        if (widthChanged || entryDrifted(checkCur) || entryDrifted(checkNext)) {
          let needsFullRebuild = unmeasuredCountRef.current > 0;
          if (!needsFullRebuild) {
            for (let i = 0; i < table.length; i += 1) {
              const e = table[i]!;
              if (!e.msgNode.isConnected || (e.bubbleEl !== null && !e.bubbleEl.isConnected)) {
                needsFullRebuild = true;
                break;
              }
              const live = measureQuestionBounds(scroller, e.msgNode, e.bubbleEl, snap);
              if (live.top === 0 && live.height === 0) {
                needsFullRebuild = true;
                break;
              }
              e.offsetTop = live.top;
              e.offsetHeight = live.height;
            }
          }
          if (needsFullRebuild) {
            rebuildTable();
            table = offsetTableRef.current;
          } else {
            const nextSbw = scroller.offsetWidth - scroller.clientWidth;
            cachedMetricsRef.current.sbw = nextSbw;
            cachedMetricsRef.current.clientWidth = scroller.clientWidth;
            setSbw((prev) => (prev === nextSbw ? prev : nextSbw));
          }
          if (table.length === 0) {
            setPinned(null);
            setPush(0);
            return;
          }
          lastResizeRebuildAtRef.current = performance.now();
          idx = findPinnedIndex(table, line);
        }
      }
    }

    const cur = idx >= 0 ? { sessionId, id: table[idx]!.id, text: table[idx]!.text } : null;
    const nextEntry = table[idx + 1];
    const nextTop = nextEntry ? nextEntry.offsetTop - scroller.scrollTop : undefined;
    setPinned((prev) =>
      prev?.sessionId === cur?.sessionId && prev?.id === cur?.id && prev?.text === cur?.text ? prev : cur,
    );
    const pinH = cachedMetricsRef.current.pinH;
    const rawPush = cur && nextTop != null ? Math.round(nextTop - (8 + pinH + 6)) : 0;
    // 完全推出顶缘（mt-2 8px + 胶囊高 + shadow-md 余量 12px）后钳位，防高气泡继续滚动时每 1px 无效重渲染；
    // rawPush < 0 同时规避 Math.round(-0.4) === -0 触发 transform: translateY(-0px) 进合成层发虚。
    const maxPush = -(8 + pinH + 12);
    setPush(rawPush < 0 ? Math.max(maxPush, rawPush) : 0);
  }, [scrollRef, rebuildTable, sessionId]);

  const update = useCallback(() => {
    zeroRebuildCountRef.current = 0;
    rebuildTable();
    updateFromTable(true);
  }, [rebuildTable, updateFromTable]);

  const updateRef = useRef(update);
  updateRef.current = update;
  const updateFromTableRef = useRef(updateFromTable);
  updateFromTableRef.current = updateFromTable;

  // 滚动（rAF 查表 + 非突发期边界复核）+ 内容/视口尺寸变化（leading+trailing 200ms 节流重建，
  // 且滚动帧绝不取消已到期的重建请求）+ 换会话强制重建。
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let raf = 0;
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    let needsRebuild = false;
    let resizeRebuildDue = false;
    lastResizeEventAtRef.current = -Infinity;
    lastResizeRebuildAtRef.current = -Infinity;
    resizeBurstUntilRef.current = -Infinity;

    const flushRaf = (): void => {
      raf = 0;
      if (needsRebuild) {
        const fromResize = resizeRebuildDue;
        needsRebuild = false;
        resizeRebuildDue = false;
        if (fromResize) lastResizeRebuildAtRef.current = performance.now();
        updateRef.current();
      } else {
        updateFromTableRef.current();
      }
    };

    const scheduleRaf = (rebuild: boolean, fromResize = false): void => {
      if (rebuild) needsRebuild = true;
      if (fromResize) resizeRebuildDue = true;
      if (raf !== 0) return;
      raf = requestAnimationFrame(flushRaf);
    };

    const runScroll = (): void => {
      scheduleRaf(false);
    };

    const runResize = (): void => {
      const now = performance.now();
      const sinceLastResize = now - lastResizeEventAtRef.current;
      lastResizeEventAtRef.current = now;
      if (sinceLastResize >= 0 && sinceLastResize < RESIZE_THROTTLE_MS) {
        resizeBurstUntilRef.current = now + RESIZE_THROTTLE_MS;
      }
      const elapsed = now - lastResizeRebuildAtRef.current;
      if (elapsed < 0 || elapsed >= RESIZE_THROTTLE_MS) {
        if (resizeTimer !== undefined) {
          clearTimeout(resizeTimer);
          resizeTimer = undefined;
        }
        scheduleRaf(true, true);
        return;
      }
      if (resizeTimer !== undefined) return;
      resizeTimer = setTimeout(() => {
        resizeTimer = undefined;
        scheduleRaf(true, true);
      }, RESIZE_THROTTLE_MS - elapsed);
    };

    scroller.addEventListener('scroll', runScroll, { passive: true });
    const content = scroller.firstElementChild;
    const ro = new ResizeObserver(runResize);
    if (content) ro.observe(content);
    ro.observe(scroller);
    return () => {
      scroller.removeEventListener('scroll', runScroll);
      ro.disconnect();
      cancelAnimationFrame(raf);
      if (resizeTimer !== undefined) clearTimeout(resizeTimer);
    };
  }, [scrollRef, sessionId]);

  // 挂载 / 换会话 / 消息增删 / 切语言时立即重建偏移表并重算，不等下一次滚动（单一入口防挂载双扫）。
  // 节流时间戳与突发期窗口由上方 [scrollRef, sessionId] effect 独占维护，避免消息更新打断在途流式突发保护。
  useEffect(() => {
    updateRef.current();
  }, [scrollRef, sessionId, userMsgs, docFallbackLabel, imageFallbackLabel, mountedBatchVersion]);

  // 胶囊挂载/换文案后刷新 cachedMetricsRef.pinH（不阻塞滚动热路径）。
  useLayoutEffect(() => {
    const h = pinRef.current?.offsetHeight;
    if (h && h > 0) cachedMetricsRef.current.pinH = h;
  }, [pinned?.sessionId, pinned?.id, pinned?.text]);

  if (!pinned || pinned.sessionId !== sessionId) return null;

  const jump = (): void => {
    // 先打断跟随再按目标 id 挂有界锚点窗口（flushSync）：不触发全挂且避免跟随态跳顶闪烁。
    onBeforeJump?.();
    onEnsureMessageMounted?.(pinned.id);
    const scroller = scrollRef.current;
    const node = scroller?.querySelector(`[data-msg-id="${escapeCssAttrValue(pinned.id)}"]`);
    if (scroller && node instanceof HTMLElement) {
      const { top: nodeTop } = measureQuestionBounds(scroller, node);
      const top = Math.max(0, nodeTop - 14);
      if (onJumpToTop) {
        onJumpToTop(top, 'smooth');
      } else {
        scroller.scrollTo({ top, behavior: 'smooth' });
      }
    }
  };

  const layout = resolveChatColumnLayout(columnLayout);
  const scrollOverlayGutter = resolveScrollerGutters(columnLayout, hoverExpand).scrollOverlayGutter;

  return (
    // 与消息列同轴：外层 scrollOverlayGutter + right: sbw 与 scrollRef 客户区包络完全同构，
    // 内层 contentColumn 与 contentRef 完全同构，宽/窄列及 Quick Zoom 下胶囊右缘均严格对齐用户气泡右缘。
    // overflow-hidden 裁掉上推时露出顶缘的部分（推出 = 滑出视口）。
    <div data-question-pin="" style={{ right: sbw }} className={`pointer-events-none absolute left-0 top-0 z-10 flex justify-center overflow-hidden ${scrollOverlayGutter}`}>
      {/* push===0（常态钉住）不输出 transform——常驻 transform 会让胶囊进合成层、
          文字丢 LCD 亚像素抗锯齿发虚（dpr=1）；上推接棒是瞬态，push 已预先取整与钳位。 */}
      <div
        className={`flex justify-end ${layout.contentColumn}`}
        style={push < 0 ? { transform: `translateY(${push}px)` } : undefined}
      >
        <button
          key={pinned.id}
          ref={pinRef}
          onClick={jump}
          title={t('pinnedQuestionJump')}
          // 被上推时关掉入场动画（question-pin）——接棒时 key 变化会重播
          // 「从上滑入」，与正在进行的推出位移叠加会闪跳。
          className={`${push === 0 ? 'question-pin ' : ''}pointer-events-auto mt-2 max-w-[80%] truncate rounded-full border border-line bg-bg-active px-4 py-1.5 text-left text-[12.5px] text-ink-soft shadow-md transition-colors hover:text-ink`}
        >
          {pinned.text}
        </button>
      </div>
    </div>
  );
}

export default memo(QuestionPin);
