/**
 * StreamViewport — 桌面四类统一对话列（main / sidechat / mission-zoom / mission-card）
 * 的唯一流式消息视口与浮层装配壳。
 *
 * 采用受控契约：各宿主仍各自持有数据切片（如 SideChatPanel 的 forkSeedCount、
 * LiveSessionCard 的 sliceRecentTurns）与 `useStickToBottom` 实例；本组件只按
 * `SURFACE_PROFILES[surface]` 单一真源统一装配：
 *  - 滚动容器（含 `[data-chat-scroll]` 仅 main 独享、tabIndex、overscroll-contain、scrollerGutter）；
 *  - 同轴内容列（`layout.contentColumn` + `profile.contentContainerClass`）；
 *  - 列内浮层（`TurnRail` / `QuestionPin` / `BackToBottom` / `PermissionSheet`）。
 */

import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode, type UIEventHandler } from 'react';

import type { UnifiedMessage } from '@shared/types';
import type { StickToBottomApi } from '../../hooks/useStickToBottom';
import { useT } from '../../i18n';
import { BackToBottom } from '../BackToBottom';
import { resolveChatColumnLayout, resolveScrollerGutters } from '../chatColumnLayout';
import MessageList from '../MessageList';
import PermissionSheet from '../PermissionSheet';
import QuestionPin from '../QuestionPin';
import TurnRail from '../TurnRail';
import { ConversationColumnShell, useOptionalConversationSurface } from './ConversationColumnShell';
import { SURFACE_PROFILES, type UnifiedConversationSurface } from './conversationSurface';

/** 渐进挂载期间向 TurnRail / QuestionPin 广播重测版本的最小节流间隔（ms）；末批（done）立即冲刷。 */
const MOUNTED_BATCH_VERSION_THROTTLE_MS = 250;

export interface StreamViewportProps {
  /** 可选显式宿主身份；当位于 <ConversationColumnShell> 内时自动继承，若同时传入则必须一致。 */
  surface?: UnifiedConversationSurface;
  sessionId: string;
  messages: UnifiedMessage[];
  /** 受控滚动句柄：各宿主按自身历史/可见切片与缓存策略拥有 useStickToBottom 实例。 */
  stick: Pick<StickToBottomApi, 'scrollRef' | 'contentRef' | 'atBottom' | 'onScroll' | 'scrollToBottom' | 'interrupt'> &
    Partial<Pick<StickToBottomApi, 'jumpToTop' | 'acknowledgePrependScroll'>>;
  hasRestoreRatio?: boolean;
  /** 锚点滚动恢复目标消息 id（优先于 hasRestoreRatio，首帧仅挂局部锚点窗口）。 */
  restoreAnchorId?: string;
  onScroll?: UIEventHandler<HTMLDivElement>;
  onBeforeJump?: () => void;
  scrollerStyle?: CSSProperties;
  /** 是否挂载 MessageList（默认 messages.length > 0；ChatView 传入 hydrated || messages.length > 0）。 */
  showList?: boolean;
  fetchTurnCosts?: boolean;
  disableTranscriptHost?: boolean;
  allowTurnChanges?: boolean;
  prependBefore?: ReactNode;
  emptyContent?: ReactNode;
  wrapList?: (list: ReactNode) => ReactNode;
  footerOverlay?: ReactNode;
  /** 实况卡被 Quick Zoom 遮盖时临时压掉卡片内 PermissionSheet，避免双份交互卡抢夺焦点。 */
  suppressPermissionSheet?: boolean;
  /** Quick Zoom 离场动画期保持挂载（保留用户输入草稿），仅以 hidden + inert 立即退场。 */
  hidePermissionSheet?: boolean;
  permissionFallbackMessages?: readonly UnifiedMessage[];
}

export function StreamViewport({
  surface: surfaceProp,
  sessionId,
  messages,
  stick,
  hasRestoreRatio = false,
  restoreAnchorId,
  onScroll,
  onBeforeJump,
  scrollerStyle,
  showList,
  fetchTurnCosts = true,
  disableTranscriptHost = false,
  allowTurnChanges = false,
  prependBefore,
  emptyContent,
  wrapList,
  footerOverlay,
  suppressPermissionSheet = false,
  hidePermissionSheet = false,
  permissionFallbackMessages,
}: StreamViewportProps): JSX.Element {
  const t = useT();
  const contextSurface = useOptionalConversationSurface();
  const stickInterruptRef = useRef(stick.interrupt);
  stickInterruptRef.current = stick.interrupt;
  const stickJumpRef = useRef(stick.jumpToTop);
  stickJumpRef.current = stick.jumpToTop;
  const ensureMountedRef = useRef<((targetMessageId?: string) => void) | null>(null);
  const jumpToTailRef = useRef<(() => boolean) | null>(null);
  const [mountedBatchVersion, setMountedBatchVersion] = useState(0);
  const [hasHiddenSuffix, setHasHiddenSuffix] = useState(false);
  const hasHiddenSuffixRef = useRef(false);
  hasHiddenSuffixRef.current = hasHiddenSuffix;
  const stickAckRef = useRef(stick.acknowledgePrependScroll);
  stickAckRef.current = stick.acknowledgePrependScroll;
  const stickScrollToBottomRef = useRef(stick.scrollToBottom);
  stickScrollToBottomRef.current = stick.scrollToBottom;
  const handleEnsureMessageMounted = useCallback((targetMessageId?: string) => {
    ensureMountedRef.current?.(targetMessageId);
  }, []);
  const handleAfterWindowShift = useCallback((wasNotScrollable: boolean) => {
    stickAckRef.current?.({ wasNotScrollable });
  }, []);
  const handleHiddenSuffixChange = useCallback((hidden: boolean) => {
    hasHiddenSuffixRef.current = hidden;
    setHasHiddenSuffix(hidden);
  }, []);
  const handleBackToBottom = useCallback(() => {
    const teleported = jumpToTailRef.current?.() === true;
    if (teleported) {
      // 从搜索锚点窗口瞬移回尾部 40 项时同步置底，避免 smooth 跨过新建的 4800px 顶部占位触发 directIo 风暴并中途停滞。
      const el = stick.scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    }
    stickScrollToBottomRef.current();
  }, [stick.scrollRef]);
  const lastBatchVersionAtRef = useRef(Number.NEGATIVE_INFINITY);
  const trailingBatchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    setHasHiddenSuffix(false);
    hasHiddenSuffixRef.current = false;
    lastBatchVersionAtRef.current = Number.NEGATIVE_INFINITY;
    if (trailingBatchTimerRef.current !== null) {
      clearTimeout(trailingBatchTimerRef.current);
      trailingBatchTimerRef.current = null;
    }
    return () => {
      if (trailingBatchTimerRef.current !== null) {
        clearTimeout(trailingBatchTimerRef.current);
        trailingBatchTimerRef.current = null;
      }
    };
  }, [sessionId]);
  const handleMountedBatch = useCallback((meta?: { done: boolean; kind?: 'prefix' | 'suffix' | 'recenter' | 'tail' }) => {
    const done = meta?.done === true;
    const kind = meta?.kind ?? 'prefix';
    const now = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
    if (done) {
      if (trailingBatchTimerRef.current !== null) {
        clearTimeout(trailingBatchTimerRef.current);
        trailingBatchTimerRef.current = null;
      }
      lastBatchVersionAtRef.current = Number.NEGATIVE_INFINITY;
      setMountedBatchVersion((v) => v + 1);
    } else {
      const elapsed = now - lastBatchVersionAtRef.current;
      if (elapsed >= MOUNTED_BATCH_VERSION_THROTTLE_MS) {
        if (trailingBatchTimerRef.current !== null) {
          clearTimeout(trailingBatchTimerRef.current);
          trailingBatchTimerRef.current = null;
        }
        lastBatchVersionAtRef.current = now;
        setMountedBatchVersion((v) => v + 1);
      } else if (trailingBatchTimerRef.current === null) {
        // 尾沿补发：按需挂载中途停在 done:false 时，确保被节流的最近一批也能更新 TurnRail / QuestionPin 偏移。
        trailingBatchTimerRef.current = setTimeout(() => {
          trailingBatchTimerRef.current = null;
          lastBatchVersionAtRef.current =
            typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : Date.now();
          setMountedBatchVersion((v) => v + 1);
        }, Math.max(0, MOUNTED_BATCH_VERSION_THROTTLE_MS - elapsed));
      }
    }
    // 仅常规前缀补挂且尾部贴底时允许 snapToBottomIfFollowing；锚点重定位与后缀补挂严禁拽底（防锁死在 4800px 底部占位）。
    if (kind === 'prefix') {
      stickAckRef.current?.({ snapToBottomIfFollowing: !hasHiddenSuffixRef.current });
    }
  }, []);
  const fallbackBeforeJump = useCallback(() => stickInterruptRef.current(), []);
  // TurnRail / QuestionPin 均已在 jump() 顶部、onEnsureMessageMounted 之前调用 onBeforeJump={resolvedBeforeJump}，
  // 此处仅执行滚动动作，避免双击前导中断回调。
  const handleJumpToTop = useCallback((top: number, behavior?: ScrollBehavior) => {
    if (stickJumpRef.current) {
      stickJumpRef.current(top, behavior);
    } else {
      stick.scrollRef.current?.scrollTo({ top: Math.max(0, top), behavior: behavior ?? 'smooth' });
    }
  }, [stick.scrollRef]);

  if (surfaceProp && contextSurface && surfaceProp !== contextSurface) {
    throw new Error(
      `StreamViewport surface "${surfaceProp}" does not match enclosing ConversationColumnShell "${contextSurface}"`,
    );
  }
  const surface = surfaceProp ?? contextSurface;
  if (!surface) {
    throw new Error('StreamViewport requires a surface prop or an enclosing <ConversationColumnShell>');
  }

  const profile = SURFACE_PROFILES[surface];
  const layout = resolveChatColumnLayout(profile.columnMode);
  const resolvedBeforeJump = onBeforeJump ?? fallbackBeforeJump;
  const effectiveShowList = showList ?? messages.length > 0;
  const showPermission = profile.permissionSheet.enabled && !suppressPermissionSheet;

  const scrollerClass = [
    profile.scrollerQuiet ? 'scroll-quiet' : '',
    profile.scrollerHoverExpand ? 'mc-scroll' : '',
    'relative h-full overflow-x-hidden overflow-y-auto',
    profile.scrollerTabIndex
      ? profile.scrollerFocusVisibleRing
        ? 'outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-accent/50'
        : 'outline-none'
      : '',
    resolveScrollerGutters(profile.columnMode, profile.scrollerHoverExpand).scrollerGutter,
    profile.overscrollContain ? 'overscroll-contain' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const messageListNode = effectiveShowList ? (
    <MessageList
      sessionId={sessionId}
      messages={messages}
      fetchTurnCosts={fetchTurnCosts}
      disableTranscriptHost={disableTranscriptHost}
      progressiveMount={profile.progressiveMount.enabled}
      perfSurface={surface === 'mission-zoom' ? 'mission-zoom' : undefined}
      atBottom={stick.atBottom}
      hasRestoreRatio={hasRestoreRatio}
      restoreAnchorId={restoreAnchorId}
      ensureMountedRef={ensureMountedRef}
      jumpToTailRef={jumpToTailRef}
      onMountedBatch={handleMountedBatch}
      onHiddenSuffixChange={handleHiddenSuffixChange}
      scrollRef={profile.progressiveMount.enabled && surface !== 'mission-card' ? stick.scrollRef : undefined}
      contentRef={profile.progressiveMount.enabled && surface !== 'mission-card' ? stick.contentRef : undefined}
      onAfterWindowShift={profile.progressiveMount.enabled && surface !== 'mission-card' ? handleAfterWindowShift : undefined}
      allowTurnChanges={allowTurnChanges}
    />
  ) : null;

  const viewportNodes = (
    <>
      <div
        className={`relative min-h-0 flex-1${
          showPermission && !hidePermissionSheet && profile.permissionHostMode === 'mission-card' ? ' min-h-[72px]' : ''
        }`}
      >
        <div
          ref={stick.scrollRef}
          onScroll={onScroll ?? stick.onScroll}
          tabIndex={profile.scrollerTabIndex ? 0 : undefined}
          role={profile.scrollerTabIndex ? 'region' : undefined}
          aria-label={profile.scrollerTabIndex ? t('dbgStream') : undefined}
          data-chat-scroll={profile.dataChatScroll ? sessionId : undefined}
          data-stream-surface={surface}
          style={scrollerStyle}
          className={scrollerClass}
        >
          <div
            ref={stick.contentRef}
            className={`isolate ${layout.contentColumn} ${profile.contentContainerClass}`}
          >
            {prependBefore}
            {messages.length === 0 ? emptyContent : null}
            {messageListNode ? (wrapList ? wrapList(messageListNode) : messageListNode) : null}
          </div>
        </div>
        {profile.turnRail.enabled && (
          <TurnRail
            sessionId={sessionId}
            messages={messages}
            scrollRef={stick.scrollRef}
            compactHit={profile.turnRail.compactHit}
            onBeforeJump={resolvedBeforeJump}
            onJumpToTop={handleJumpToTop}
            onEnsureMessageMounted={handleEnsureMessageMounted}
            mountedBatchVersion={mountedBatchVersion}
          />
        )}
        {profile.questionPin.enabled && (
          <QuestionPin
            sessionId={sessionId}
            messages={messages}
            scrollRef={stick.scrollRef}
            onBeforeJump={resolvedBeforeJump}
            onJumpToTop={handleJumpToTop}
            onEnsureMessageMounted={handleEnsureMessageMounted}
            mountedBatchVersion={mountedBatchVersion}
          />
        )}
        {profile.backToBottom.enabled && (
          <BackToBottom show={messages.length > 0 && (!stick.atBottom || hasHiddenSuffix)} onClick={handleBackToBottom} />
        )}
        {footerOverlay}
      </div>

      {showPermission && (
        <PermissionSheet sessionId={sessionId} fallbackMessages={permissionFallbackMessages} hidden={hidePermissionSheet} />
      )}
    </>
  );

  // 独立单测（如仅挂载 <SessionStreamBody> 而未包裹宿主级 <ConversationColumnShell>）时，
  // 自动为内部 TurnRail/QuestionPin/PermissionSheet 补齐统一宿主上下文。
  if (contextSurface === surface) {
    return viewportNodes;
  }
  return <ConversationColumnShell surface={surface}>{viewportNodes}</ConversationColumnShell>;
}

export default StreamViewport;
