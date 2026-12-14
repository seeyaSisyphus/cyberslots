/**
 * QuestionPin — 移动端吸顶提问胶囊：
 * 当某条提问气泡完全滚出视口顶边缘后，顶部浮出一颗居中提问胶囊
 * （高通透毛玻璃、单行截断），点击胶囊只上报目标 id，滚动定位由 SessionPage 的定位事务统一负责；
 * 下一条提问滚近顶边缘时按 sticky 分组头手感把胶囊向上顶出，越过
 * 顶边缘后接棒换字，两者无缝衔接。
 * 纯只读浮动层 —— 不改消息流布局与数据。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RemoteMessage, RemoteTurnOutlineItem, RemoteTurnOutlineResult } from '../rpc/protocol';
import { formatPinnedQuestionDocuments, isPinnableQuestion } from '@shared/questionPin';
import { formatSelectionQueuePreview } from '@shared/selectionChips';
import { formatSessionLinkPlainText } from '@shared/sessionLinkChips';
import { useT } from '../i18n';
import { haptics } from '../services/haptics';
import { client } from '../store/remoteStore';

export interface QuestionPinProps {
  sessionId: string;
  scrollRef: React.RefObject<HTMLDivElement>;
  messages: RemoteMessage[];
  hidden?: boolean;
  /** 定位事务飞行中（SessionPage 下发的一次性展示态）。**只读展示开关**：
   *  true 期间不播入场动画、冻结上推位移，避免定位过程中胶囊因目标切换重挂重播
   *  造成的闪动。不写 scrollTop、不接管事务，也不影响上报的目标 id。 */
  jumping?: boolean;
  /** 局部窗口在全量历史中的起始下标（> windowMinStart 时上方仍有未加载历史，越过已加载提问顶线后回落回合目录）。 */
  windowStart?: number;
  /** 窗口允许追溯的最小全局下标（SideChat 分支传 forkSeedCount，种子前缀不算更早历史）。 */
  windowMinStart?: number;
  /** 局部窗口内部缺口（[windowGapStart, windowGapEnd) 未加载）；windowGapTailKey 为缺口右侧首项 key。 */
  windowGapStart?: number;
  windowGapEnd?: number;
  windowGapTailKey?: string;
  /** 会话总消息数（缩小或缺口越界时主动淘汰陈旧目录缓存）。 */
  windowTotal?: number;
  onJump: (msgId: string) => void;
}

interface OutlineCache {
  sessionId: string;
  totalMessages: number;
  items: RemoteTurnOutlineItem[];
}

function escapeAttrValue(val: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(val)
    : val.replace(/["\\]/g, '\\$&');
}

function findMsgNode(scroller: HTMLElement, id: string): HTMLElement | null {
  if (!id) return null;
  const esc = escapeAttrValue(id);
  const node =
    scroller.querySelector(`[data-msg-id="${esc}"]`) ??
    scroller.querySelector(`[data-message-ids~="${esc}"]`);
  return node instanceof HTMLElement ? node : null;
}

function findAnchorNode(scroller: HTMLElement, key: string): HTMLElement | null {
  if (!key) return null;
  const esc = escapeAttrValue(key);
  const node =
    scroller.querySelector(`[data-item-key="${esc}"]`) ??
    scroller.querySelector(`[data-msg-id="${esc}"]`) ??
    scroller.querySelector(`[data-message-ids~="${esc}"]`);
  return node instanceof HTMLElement ? node : null;
}

/** 优先用实时盒模型测量相对滚动容器内容顶部的 y 坐标（规避 .view-enter transform 或父容器偏移造成 offsetTop 失准）；
 *  jsdom 零排版单测（clientHeight === 0 且 rect 全 0）回退 offsetTop。 */
function nodeTopInScroller(scroller: HTMLElement, node: HTMLElement): number {
  const sr = scroller.getBoundingClientRect();
  const nr = node.getBoundingClientRect();
  if (scroller.clientHeight > 0 && (sr.height > 0 || nr.height > 0 || nr.top !== 0 || sr.top !== 0)) {
    return nr.top - sr.top + scroller.scrollTop;
  }
  return node.offsetTop;
}

function nodeHeightOf(node: HTMLElement): number {
  const h = node.offsetHeight;
  return h > 0 ? h : node.getBoundingClientRect().height;
}

function formatOutlineLabel(item: RemoteTurnOutlineItem, imageLabel: string, docLabel: string): string {
  const text = (typeof item.question === 'string' ? item.question : '').replace(/\s+/g, ' ').trim();
  if (text) return text;
  const docText = formatPinnedQuestionDocuments(item.documentNames, item.documentCount, docLabel);
  if (docText) return docText;
  return imageLabel;
}

function findLastOutlineInRange(
  items: readonly RemoteTurnOutlineItem[],
  minIdx: number,
  maxExclusive: number,
): RemoteTurnOutlineItem | null {
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (it.msgIndex < maxExclusive && it.msgIndex >= minIdx) return it;
  }
  return null;
}

function resolvePinnedState(opts: {
  scroller: HTMLElement;
  userMsgs: readonly Extract<RemoteMessage, { kind: 'user' }>[];
  outlineItems: readonly RemoteTurnOutlineItem[] | null;
  windowStart: number;
  windowMinStart: number;
  windowGapStart?: number;
  windowGapEnd?: number;
  windowGapTailKey?: string;
  imageLabel: string;
  docLabel: string;
}): {
  pinned: { id: string; text: string } | null;
  nextTop: number | undefined;
  needsOutline: boolean;
} {
  const {
    scroller,
    userMsgs,
    outlineItems,
    windowStart,
    windowMinStart,
    windowGapStart,
    windowGapEnd,
    windowGapTailKey,
    imageLabel,
    docLabel,
  } = opts;
  const line = scroller.scrollTop + 4;
  let cur: { id: string; text: string } | null = null;
  let curNode: HTMLElement | null = null;
  let nextTop: number | undefined; // 下一条提问顶缘相对视口的 y (px)

  for (const m of userMsgs) {
    const node = findMsgNode(scroller, m.id);
    if (!node) continue;
    const nodeTop = nodeTopInScroller(scroller, node);
    const nodeHeight = nodeHeightOf(node);
    if (nodeTop + nodeHeight < line) {
      const expanded = formatSessionLinkPlainText(typeof m.text === 'string' ? m.text : '', m.sessionLinks);
      const clean = formatSelectionQueuePreview(expanded, m.selections);
      const label = clean.replace(/\s+/g, ' ').trim();
      const docText = formatPinnedQuestionDocuments(m.documentNames, m.documentCount, docLabel);
      cur = { id: m.id, text: label || docText || imageLabel };
      curNode = node;
    } else {
      nextTop = nodeTop - scroller.scrollTop;
      break;
    }
  }

  const effWindowGapStart = windowGapStart != null ? Math.max(windowGapStart, windowMinStart) : undefined;
  const hasGap = effWindowGapStart != null && windowGapEnd != null && windowGapEnd > effWindowGapStart;
  const tailNode = hasGap && windowGapTailKey ? findAnchorNode(scroller, windowGapTailKey) : null;
  const tailNodeTop = tailNode ? nodeTopInScroller(scroller, tailNode) : 0;
  const curNodeTop = curNode ? nodeTopInScroller(scroller, curNode) : 0;
  const inGapTail =
    hasGap &&
    tailNode != null &&
    tailNodeTop < line &&
    (curNode == null || curNodeTop < tailNodeTop);
  let minIdx = 0;
  let maxExclusive = 0;
  let needsOutline = false;
  if (inGapTail && windowGapEnd != null) {
    needsOutline = true;
    minIdx = cur != null && effWindowGapStart != null ? effWindowGapStart : windowMinStart;
    maxExclusive = windowGapEnd;
  } else if (cur == null && windowStart > windowMinStart) {
    needsOutline = true;
    minIdx = windowMinStart;
    maxExclusive = windowStart;
  }

  if (!needsOutline) return { pinned: cur, nextTop, needsOutline: false };

  // 顶部「↑ 上滑或点击加载更早消息」仍占着顶区时不叠放兜底胶囊，只先预取目录以便滑过即显。
  const loader = cur == null ? scroller.querySelector('.history-loader-in') : null;
  const loaderHeight = loader instanceof HTMLElement ? nodeHeightOf(loader) : 0;
  const blockedByLoader =
    loader instanceof HTMLElement &&
    loaderHeight > 0 &&
    nodeTopInScroller(scroller, loader) + loaderHeight - scroller.scrollTop > 8;
  if (blockedByLoader) return { pinned: null, nextTop, needsOutline: true };

  if (outlineItems && outlineItems.length > 0) {
    const hit = findLastOutlineInRange(outlineItems, minIdx, maxExclusive);
    if (hit) {
      return {
        pinned: { id: hit.id, text: formatOutlineLabel(hit, imageLabel, docLabel) },
        nextTop,
        needsOutline: true,
      };
    }
  }
  return { pinned: cur, nextTop, needsOutline: true };
}

export function QuestionPin({
  sessionId,
  scrollRef,
  messages,
  hidden,
  jumping,
  windowStart = 0,
  windowMinStart = 0,
  windowGapStart,
  windowGapEnd,
  windowGapTailKey,
  windowTotal = 0,
  onJump,
}: QuestionPinProps): JSX.Element | null {
  const t = useT();
  const [pinned, setPinned] = useState<{ id: string; text: string } | null>(null);
  // 下一条提问逼近顶边缘时把胶囊向上推出的位移（≤0，sticky 分组头手感）。
  const [push, setPush] = useState(0);
  const pinRef = useRef<HTMLButtonElement>(null);
  const [outline, setOutline] = useState<OutlineCache | null>(null);
  const [wantsOutline, setWantsOutline] = useState(false);
  const [outlineRetryTick, setOutlineRetryTick] = useState(0);
  const inFlightRef = useRef<string | null>(null);
  const doneSigRef = useRef<string | null>(null);
  const failAtRef = useRef<{ sig: string; at: number } | null>(null);
  const retryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(
    () => () => {
      if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    },
    [],
  );

  // 判据唯一真源 @shared/questionPin（含「纯图片提问也算一问」「赛马结果不算提问」）；
  // 类型收窄留在本端（两端消息类型不同）。
  const userMsgs = useMemo(
    () =>
      (messages ?? []).filter(
        (m): m is Extract<RemoteMessage, { kind: 'user' }> => isPinnableQuestion(m),
      ),
    [messages],
  );

  const hasOlder =
    windowStart > windowMinStart ||
    (windowGapStart != null && windowGapEnd != null && windowGapEnd > Math.max(windowGapStart, windowMinStart));
  const sessionOutline = outline?.sessionId === sessionId ? outline : null;
  const hiddenHistoryEnd = Math.max(windowStart, windowGapEnd ?? 0);
  const outlineStale =
    !sessionOutline ||
    (windowTotal > 0 && windowTotal < sessionOutline.totalMessages) ||
    hiddenHistoryEnd > sessionOutline.totalMessages;
  const fetchKey = `${sessionId}:${sessionOutline?.totalMessages ?? -1}:${hiddenHistoryEnd}`;

  useEffect(() => {
    doneSigRef.current = null;
    failAtRef.current = null;
  }, [sessionId]);
  useEffect(() => {
    if (!wantsOutline || !hasOlder || hidden || !outlineStale) return;
    if (inFlightRef.current === fetchKey || doneSigRef.current === fetchKey) return;
    if (failAtRef.current?.sig === fetchKey && Date.now() - failAtRef.current.at < 5000) return;
    let cancelled = false;
    inFlightRef.current = fetchKey;
    if (retryTimerRef.current) clearTimeout(retryTimerRef.current);
    retryTimerRef.current = null;
    void client
      .call<RemoteTurnOutlineResult>('session.getTurnOutline', { sessionId })
      .then((res) => {
        if (cancelled) return;
        inFlightRef.current = null;
        doneSigRef.current = fetchKey;
        failAtRef.current = null;
        const raw = Array.isArray(res?.items) ? res.items : [];
        const total = typeof res?.totalMessages === 'number' ? res.totalMessages : 0;
        setOutline({
          sessionId,
          totalMessages: total,
          items: [...raw].sort((a, b) => a.msgIndex - b.msgIndex),
        });
      })
      .catch(() => {
        if (cancelled) return;
        inFlightRef.current = null;
        failAtRef.current = { sig: fetchKey, at: Date.now() };
        retryTimerRef.current = setTimeout(() => {
          retryTimerRef.current = null;
          if (failAtRef.current?.sig === fetchKey) setOutlineRetryTick((tick) => tick + 1);
        }, 5000);
      });
    return () => {
      cancelled = true;
      if (inFlightRef.current === fetchKey) inFlightRef.current = null;
    };
  }, [sessionId, wantsOutline, hasOlder, hidden, outlineStale, fetchKey, outlineRetryTick]);

  // 当前钉住的提问 = 底缘已越过视口顶边缘的最后一条 user 消息（局部窗口缺前文时回落回合目录）；
  // 同时盯住下一条提问：它的顶缘进入胶囊区域时计算上推位移，避免重叠。
  const update = useCallback(() => {
    const scroller = scrollRef.current;
    if (!scroller || hidden) {
      setPinned(null);
      setPush(0);
      setWantsOutline(false);
      return;
    }
    const res = resolvePinnedState({
      scroller,
      userMsgs,
      outlineItems: sessionOutline?.items ?? null,
      windowStart,
      windowMinStart,
      windowGapStart,
      windowGapEnd,
      windowGapTailKey,
      imageLabel: t('pinnedQuestionImage'),
      docLabel: t('pinnedQuestionDocument'),
    });
    setWantsOutline((prev) => (prev === res.needsOutline ? prev : res.needsOutline));
    setPinned((prev) =>
      prev?.id === res.pinned?.id && prev?.text === res.pinned?.text ? prev : res.pinned,
    );
    const pinH = pinRef.current?.offsetHeight ?? 30;
    // 胶囊占据顶部 8px(pt-2) + 自身高度；下一条提问顶缘侵入该区域（含 6px 间隙）时按侵入量上推
    setPush(res.pinned && res.nextTop != null ? Math.min(0, res.nextTop - (8 + pinH + 6)) : 0);
  }, [
    userMsgs,
    scrollRef,
    hidden,
    t,
    sessionOutline,
    windowStart,
    windowMinStart,
    windowGapStart,
    windowGapEnd,
    windowGapTailKey,
  ]);

  const updateRef = useRef(update);
  updateRef.current = update;

  // 滚动（rAF 节流）+ 内容高度变化（流式/折叠）都重算钉住状态。
  useEffect(() => {
    const scroller = scrollRef.current;
    if (!scroller) return;
    let raf = 0;
    const run = (): void => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(() => updateRef.current());
    };
    run();
    // 滚动驱动：scroll 不冒泡，但在容器自身直接监听即可拿到每次滚动；passive 不阻塞惯性滚动。
    scroller.addEventListener('scroll', run, { passive: true });
    const content = scroller.firstElementChild;
    let ro: ResizeObserver | undefined;
    if (typeof ResizeObserver !== 'undefined' && content) {
      ro = new ResizeObserver(run);
      ro.observe(content);
    }
    return () => {
      scroller.removeEventListener('scroll', run);
      ro?.disconnect();
      cancelAnimationFrame(raf);
    };
  }, [scrollRef, sessionId]);

  // 消息增删、局部窗口边界/目录更新或隐藏状态翻转时立即重算
  useEffect(() => {
    updateRef.current();
  }, [update]);

  const jump = useCallback((): void => {
    if (!pinned) return;
    haptics.impact('light');
    onJump(pinned.id);
  }, [pinned, onJump]);

  // 飞行期冻结上推位移：进入 jumping 那一刻的取值，飞行期间不再随阈值抖动。
  // pinned 与目标 push 照常持续计算（下一段 effect 保证不陈旧），只是**不显示**中间态；
  // 释放后 shownPush 立刻回到最新 push（一次更新到位），ref 同步跟上供下次冻结取用。
  const frozenPushRef = useRef(0);
  useEffect(() => {
    if (!jumping) frozenPushRef.current = push;
  }, [jumping, push]);
  const shownPush = jumping ? frozenPushRef.current : push;

  if (!pinned || hidden) return null;

  return (
    <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex justify-end overflow-hidden pt-2 px-4">
      <div
        className="flex max-w-full justify-end"
        style={shownPush ? { transform: `translateY(${Math.round(shownPush)}px)` } : undefined}
      >
        <button
          key={pinned.id}
          ref={pinRef}
          type="button"
          onClick={jump}
          aria-label={t('pinnedQuestionJump')}
          title={t('pinnedQuestionJump')}
          // 飞行期不走入场动画路径：`key={pinned.id}` 会随目标切换重挂并重播
          // question-pin-in（胶囊自己在闪，与滚动无关的第二个闪动源）。
          className={`${!jumping && shownPush === 0 ? 'question-pin ' : ''}pointer-events-auto max-w-[80vw] truncate rounded-full px-3.5 py-1.5 text-left text-[12px] shadow-sm transition active:scale-95`}
          style={{
            background: 'color-mix(in srgb, var(--bg-hover) 90%, transparent)',
            backdropFilter: 'blur(16px)',
            WebkitBackdropFilter: 'blur(16px)',
            border: '1px solid color-mix(in srgb, var(--line) 65%, transparent)',
            color: 'var(--ink-soft)',
          }}
        >
          {pinned.text}
        </button>
      </div>
    </div>
  );
}
