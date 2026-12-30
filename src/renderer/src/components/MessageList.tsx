/**
 * MessageList — 消息流渲染层（ChatView / SideChatPanel 共用）：
 * 1. 一段连续的工具活动聚合成**一个**可折叠组（qoder 风格）：
 *    - 进行中按类别动词 "Running"（有命令）/ "Exploring"（无命令），展开活动窗；
 *    - 结束自动折叠成一行摘要：单类别保留具体动作短语（"Ran N commands" / "Read N files" /
 *      "Explored N searches" / …），多类别统一汇报动作总览 "Used N tools"；展开后
 *      第二行给出完整分类（commands · files read · searches · fetches · agent
 *      queries · other tools），其下才是原有导轨明细；
 *    - 同签名终态快照（ListAgents）相邻时收成一行 `×N`，展开可逐条查看。
 *    思考段并入组内渲染（Thought 行不切断分组）；产物卡（workflow/task/review/
 *    edit/monitor/compact/skillProposal）独立成卡并打断活动组。
 * 2. 流尾挂活动指示器：仅在静默空窗期（末尾没有任何可见进行态）
 *    显示旋转 ✻ + "Working"。思考/探索/编辑/命令/审批各块自带
 *    进行态标签，指示器不再重复同一个词（避免两行 Thinking 挨着）。
 */

import { memo, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { Telescope, TerminalSquare } from 'lucide-react';
import { isPinnableQuestion } from '@shared/questionPin';

import type { TurnUsageCost, UnifiedMessage } from '@shared/types';
import type { TurnMetrics } from '@shared/usageSummary';
import { toolGroupSummary } from '@shared/turnFold';
import { filterTurnPromptIds } from '@shared/turnChanges';
import {
  resolveWorkedExpansionId,
  useStreamExpansion,
  useThinkingOverrides,
} from '@shared-ui/hooks/useStreamExpansion';
import { useChatStore } from '../store/chatStore';
import { antigravityModelsForSession } from '../store/antigravityCatalogLoader';
import { scrollParentOf, useLatchedNearViewport } from '../hooks/useLatchedNearViewport';
import { hasActiveQuickZoom, noteQuickZoomRenderMetrics } from '../log/quickZoomPerf';
import { hasActiveSearchNavigation, noteSearchMountMetrics } from '../log/searchNavPerf';
import { perfNow } from '@shared/perfWindow';
import {
  createEmptyMessageListDerivedCache,
  deriveMessageListClosedTurnState,
  diffTurnCostRequests,
  type MessageListDerivedCache,
} from './messageListDerivedCache';
import {
  canEvictTailPinnedWindow,
  computeAnchorWindow,
  createInitialMountWindow,
  isPlaceholderOutsideRoot,
  nextMountStateAfterTailEvict,
  PROGRESSIVE_BATCH_SIZE,
  PROGRESSIVE_FAST_BATCH_SIZE,
  PROGRESSIVE_IDLE_TIMEOUT_MS,
  PROGRESSIVE_INITIAL_TAIL,
  PROGRESSIVE_PRELOAD_MARGIN,
  resolveEffectiveWindow,
  stepPrefixWindow,
  stepSuffixWindow,
  type MountWindowState,
} from './messageListMountWindow';
import {
  computeTailEvictProtectedMin,
  getSelectionProtectedItemRange,
  MeasuredHeightIndex,
  renderItemHeightKey,
} from './messageListHeightMap';
import MessageItem, { Collapsible, RowIconSlot, ShellCard, SnapshotRun, ThinkingBlock, ToolLine } from './MessageItem';
import { ACTIVITY_RAIL_AXIS_CLASS } from './RowIconSlot';
import ExecTranscriptModalHost from './ExecTranscriptModalHost';
import { ActivityGroupSummary } from './stream/ActivityGroupSummary';
import { ActivityPreview, ActivityWindow } from './stream/ActivityWindow';
import { ToolImages } from './stream/leaves/ToolImages';
import { ToolRow } from './stream/ToolRow';
import { useTurnChangedPromptIds } from '../hooks/useTurnChangedPromptIds';
import { SessionCwdContext, StreamFoldContext, StreamSessionIdContext, useFoldDefaults } from './stream/StreamFoldContext';
import {
  EngineLabelsContext,
  SessionEffortContext,
  SessionMetaContext,
  UserBubbleStatusContext,
} from './stream/MessageContexts';
import { WorkedRow } from './stream/WorkedRow';
import { WindowAnchorGuard } from './WindowAnchorGuard';
import { BrandSpinner } from './brand';
import {
  collapseSnapshotRuns,
  shouldShowWorkingTail,
  type CollapsedRow,
  type GroupEntryOf,
  type RenderItemOf,
} from '@shared/turnFold';
import { renderItemEqual, renderItemIds } from '@shared/streamItems';
import {
  buildRenderItemsIncremental,
  createStreamItemsIncrementalCache,
  type StreamItemsIncrementalCache,
} from '@shared/streamItemsIncremental';
import { isToolCallActive } from '@shared/toolCallActivity';
import { foldDefaults, resolveFoldProfile } from '@shared/transcriptFold';
import {
  activityCategoryOf,
  activityLeadKind,
  formatActivitySummary,
  hasActiveBackgroundWork,
  summarizeActivity,
  toolPresentationOf,
} from '@shared/toolPresentation';

// 流构建 / 回合折叠 / 活动判定 / 工具标签的唯一实现在 @shared/turnFold（双端共享，
// 由 scripts/check-reuse.mjs 守门）；这里按桌面消息类型落地泛型别名，组件壳留端内。
type ToolMsg = Extract<UnifiedMessage, { kind: 'tool_call' }>;
type ThinkMsg = Extract<UnifiedMessage, { kind: 'thinking' }>;
type GroupEntry = GroupEntryOf<UnifiedMessage>;
/** 折叠后的一行（同签名快照合并；`entries` 保留全部条目供 ×N 逐条展开）。 */
type ToolRowData = CollapsedRow<GroupEntry>;

type RenderItem = RenderItemOf<UnifiedMessage>;
function renderItemHeadId(item: RenderItem): string | undefined {
  return renderItemIds(item)[0];
}

const EMPTY_TURN_COSTS: Record<string, TurnUsageCost> = Object.freeze({});

function collectTurnEndIds(items: readonly RenderItem[], out: string[] = []): string[] {
  for (const it of items) {
    if (it.type === 'msg' && it.msg.kind === 'turn_end') out.push(it.msg.id);
    else if (it.type === 'worked') collectTurnEndIds(it.items, out);
  }
  return out;
}

function findLastPinnableIndex(items: readonly RenderItem[]): number {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const it = items[i]!;
    if (it.type === 'msg' && it.msg.kind === 'user' && isPinnableQuestion(it.msg)) {
      return i;
    }
  }
  return -1;
}

function computeInitialStart(items: readonly RenderItem[], lastPinnable: number): number {
  if (items.length <= PROGRESSIVE_INITIAL_TAIL) return 0;
  return lastPinnable >= 0
    ? Math.min(items.length - PROGRESSIVE_INITIAL_TAIL, lastPinnable)
    : items.length - PROGRESSIVE_INITIAL_TAIL;
}

function MessageList({
  sessionId,
  messages,
  fetchTurnCosts = true,
  disableTranscriptHost = false,
  progressiveMount = false,
  perfSurface,
  atBottom = false,
  hasRestoreRatio = false,
  restoreAnchorId,
  ensureMountedRef,
  jumpToTailRef,
  onMountedBatch,
  onHiddenSuffixChange,
  scrollRef,
  contentRef,
  onAfterWindowShift,
  allowTurnChanges = false,
}: {
  sessionId: string;
  messages: UnifiedMessage[];
  fetchTurnCosts?: boolean;
  disableTranscriptHost?: boolean;
  progressiveMount?: boolean;
  /** 仅由 Quick Zoom 宿主显式透传，确保后台 2 轮实况卡与放大窗共用同一 sessionId 时互不串扰埋点。 */
  perfSurface?: 'mission-zoom';
  /** 宿主当前是否贴底跟随：贴底态屏蔽离屏预载区触发（防止超短尾批在 1080p/1440p 首屏即落入预载区引发抖动）；
   *  仅当占位直接露出视口内或用户离底上滑时才启动前插。 */
  atBottom?: boolean;
  hasRestoreRatio?: boolean;
  /** 锚点滚动恢复目标消息 id：首帧仅挂该锚点前后 41 项窗口，替代旧比例恢复的全量首屏挂载。 */
  restoreAnchorId?: string;
  ensureMountedRef?: MutableRefObject<((targetMessageId?: string) => void) | null>;
  /** 处于搜索锚点局部窗口（尾部未挂全）时，点击「回到底部」一键切回尾部 40 项，避免逐批挂载数千条。返回是否发生瞬移。 */
  jumpToTailRef?: MutableRefObject<(() => boolean) | null>;
  onMountedBatch?: (meta?: { done: boolean; kind?: 'prefix' | 'suffix' | 'recenter' | 'tail' }) => void;
  /** 通知宿主当前是否存在未挂载的尾部历史（锚点局部窗口态），用于保活「回到底部」按钮并抑制底部占位误触发贴底。 */
  onHiddenSuffixChange?: (hidden: boolean) => void;
  /** 宿主滚动容器与内容容器引用：供内嵌 WindowAnchorGuard 在同帧 DOM 提交前抓拍锚点并同步补偿顶部前插/回收位移。 */
  scrollRef?: RefObject<HTMLDivElement>;
  contentRef?: RefObject<HTMLDivElement>;
  onAfterWindowShift?: (wasNotScrollable: boolean) => void;
  allowTurnChanges?: boolean;
}): JSX.Element {
  // 订阅原始值字段而非 sessionMeta 整对象：sessions 列表克隆刷新时不击穿 MessageList / TurnStats memo。
  const status = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.status);
  const sessionCwd = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.cwd);
  const sessionEngine = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.engine);
  const sessionModelId = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.modelId);
  const sessionCodexProviderId = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.codexProviderId);
  const sessionAgySlot = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.antigravityAccountSlot);
  const archived = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.archived === true);
  const sessionCreatedAt = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.createdAt);
  const sessionModels = useChatStore((s) => s.ui[sessionId]?.models);
  const agySlotModels = useChatStore((s) => antigravityModelsForSession(s, sessionAgySlot));
  const sessionEffort = useChatStore((s) => s.efforts[sessionId]);
  const sessionThinking = useChatStore((s) => s.ui[sessionId]?.thinking);
  const codexCatalog = useChatStore((s) => s.codexCatalog);
  const codexDefaultEffort = useChatStore((s) => s.codexDefaultEffort);
  const opencodeCatalog = useChatStore((s) => s.opencodeCatalog);
  const ompCatalog = useChatStore((s) => s.ompCatalog);
  const dshCatalog = useChatStore((s) => s.dshCatalog);
  const piModels = useChatStore((s) => s.piModels);
  const antigravityModels = useChatStore((s) => s.antigravityModels);
  const kimiModels = useChatStore((s) => s.kimiModels);
  const claudeModelLabels = useChatStore((s) => s.claudeModelLabels);
  const claudeCliPath = useChatStore((s) => s.settings?.claudeCliPath);
  const dshCliPath = useChatStore((s) => s.settings?.dshCliPath);
  const piCliPath = useChatStore((s) => s.settings?.piCliPath);
  const antigravityCliPath = useChatStore((s) => s.settings?.antigravityCliPath);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  // 启动期已发送（prompt 在途等引擎就绪）也算进行态 — 否则用户发完
  // 首条消息到回合真正开始的 1~5s 窗口内界面像死机。
  const sending = useChatStore((s) => !!s.sending[sessionId]);
  const undoing = useChatStore((s) => !!s.undoing[sessionId]);
  const bgPending = useChatStore((s) => s.ui[sessionId]?.bgPending);
  const bgTaskActive = useChatStore((s) => hasActiveBackgroundWork(undefined, s.ui[sessionId]?.backgroundTasks?.tasks));
  const bgActive = hasActiveBackgroundWork(bgPending) || bgTaskActive;
  const goalActive = useChatStore((s) => s.goals[sessionId]?.status === 'active');
  const retryState = useChatStore((s) => s.turnRetry[sessionId]);
  const retryPending = !!retryState && retryState.phase !== 'exhausted';
  const searchHighlight = useChatStore((s) => s.searchHighlight);
  const highlightId = searchHighlight?.sessionId === sessionId ? searchHighlight.messageId : undefined;
  const highlightNonce = searchHighlight?.sessionId === sessionId ? searchHighlight.nonce : undefined;
  const trackMountPerf = highlightId != null || hasActiveSearchNavigation(sessionId);
  const trackQuickZoomPerf = perfSurface === 'mission-zoom' && hasActiveQuickZoom(sessionId);
  const renderStartedAt = trackMountPerf || trackQuickZoomPerf ? perfNow() : 0;
  // 主进程侧投递在途（cron/赛马等来源无 sending）：引擎启动/落库期同样算进行态。
  const dispatching = useChatStore((s) => !!s.dispatching[sessionId]);
  // 宿主回合**真实在途**（活动组流尾驻留的唯一宿主信号）：冷启动 starting、
  // 发送前 sending、投递期 dispatching 与 idle/closed/error 都不算 —— 否则历史
  // 缺 turn_end 的会话会被误判成仍在跑。
  const turnActive = status === 'running' || status === 'awaiting';
  // 闭合回合派生表（费用请求 / 回合结论 / 单回合指标 / 切引擎前错误）共用流式尾增快路径缓存：
  // 进行中回合 60Hz 尾部 delta 更新时零全表重扫、零对象分配，且 ref 回写放在提交后 useLayoutEffect（契约 856）。
  const closedTurnCacheRef = useRef<MessageListDerivedCache>(createEmptyMessageListDerivedCache());
  const closedTurnDerived = useMemo(
    () =>
      deriveMessageListClosedTurnState(
        messages,
        fetchTurnCosts,
        closedTurnCacheRef.current,
        allowTurnChanges,
        sessionCreatedAt,
      ),
    [messages, fetchTurnCosts, allowTurnChanges, sessionCreatedAt],
  );
  useLayoutEffect(() => {
    closedTurnCacheRef.current = closedTurnDerived;
  }, [closedTurnDerived]);
  const turnCostRequests = closedTurnDerived.turnCostState.requests;
  const cnyRate = useChatStore((s) => s.settings?.cnyRate ?? 7.2);
  const userPricing = useChatStore((s) => s.settings?.userPricing);
  const pricingExcluded = useChatStore((s) => s.settings?.pricingExcluded);
  const [turnCosts, setTurnCosts] = useState<Record<string, TurnUsageCost>>(EMPTY_TURN_COSTS);
  const turnCostSigsRef = useRef<Map<string, string>>(new Map());
  const turnCostGenRef = useRef<{
    sessionId: string;
    cnyRate: number;
    userPricing: typeof userPricing;
    pricingExcluded: typeof pricingExcluded;
  } | null>(null);
  const turnCostReqSeqRef = useRef(0);
  const pendingReplaceAllTurnCostsRef = useRef(false);
  useEffect(() => {
    let alive = true;
    const prevGen = turnCostGenRef.current;
    const pricingChanged =
      !prevGen ||
      prevGen.sessionId !== sessionId ||
      prevGen.cnyRate !== cnyRate ||
      prevGen.userPricing !== userPricing ||
      prevGen.pricingExcluded !== pricingExcluded;
    if (pricingChanged) {
      turnCostGenRef.current = { sessionId, cnyRate, userPricing, pricingExcluded };
      turnCostSigsRef.current.clear();
      pendingReplaceAllTurnCostsRef.current = true;
      // 同步清空旧会话/旧汇率价格，防 IPC 被抢占或失败时旧价残留在新会话/新汇率下。
      setTurnCosts((prev) => (Object.keys(prev).length === 0 ? prev : EMPTY_TURN_COSTS));
    }
    if (!fetchTurnCosts || turnCostRequests.length === 0) {
      turnCostReqSeqRef.current += 1;
      turnCostSigsRef.current.clear();
      pendingReplaceAllTurnCostsRef.current = false;
      setTurnCosts((prev) => (Object.keys(prev).length === 0 ? prev : EMPTY_TURN_COSTS));
      return () => {
        alive = false;
      };
    }
    const { pending, pendingSigs, removedIds } = diffTurnCostRequests(turnCostRequests, turnCostSigsRef.current);
    if (removedIds.length > 0) {
      for (const id of removedIds) turnCostSigsRef.current.delete(id);
      setTurnCosts((prev) => {
        let changed = false;
        const next: Record<string, TurnUsageCost> = {};
        for (const [k, v] of Object.entries(prev)) {
          if (removedIds.includes(k)) {
            changed = true;
          } else {
            next[k] = v;
          }
        }
        return changed ? (Object.keys(next).length === 0 ? EMPTY_TURN_COSTS : next) : prev;
      });
    }
    if (pending.length === 0) {
      return () => {
        alive = false;
      };
    }
    const seq = (turnCostReqSeqRef.current += 1);
    const replaceAll = pricingChanged || pendingReplaceAllTurnCostsRef.current;
    void window.cyberslots
      .turnUsageCosts(sessionId, pending)
      .then((list) => {
        if (!alive || seq !== turnCostReqSeqRef.current) return;
        const curGen = turnCostGenRef.current;
        if (
          !curGen ||
          curGen.sessionId !== sessionId ||
          curGen.cnyRate !== cnyRate ||
          curGen.userPricing !== userPricing ||
          curGen.pricingExcluded !== pricingExcluded
        ) {
          return;
        }
        pendingReplaceAllTurnCostsRef.current = false;
        const byId = new Map<string, TurnUsageCost>();
        for (const item of list) byId.set(item.messageId, item);
        for (const [msgId, sig] of pendingSigs) {
          turnCostSigsRef.current.set(msgId, sig);
        }
        setTurnCosts((prev) => {
          const next: Record<string, TurnUsageCost> = replaceAll ? {} : { ...prev };
          for (const [msgId] of pendingSigs) {
            const item = byId.get(msgId);
            if (item) next[msgId] = item;
            else delete next[msgId];
          }
          return Object.keys(next).length === 0 ? EMPTY_TURN_COSTS : next;
        });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [sessionId, turnCostRequests, cnyRate, userPricing, pricingExcluded, fetchTurnCosts]);

  // 流式热路径：buildStream 增量构树只在 messages 引用变化（尾替换/边界折叠）时重算。
  const taskRunSettled =
    status !== undefined &&
    status !== 'starting' &&
    status !== 'running' &&
    status !== 'awaiting' &&
    !sending &&
    !dispatching &&
    !bgActive;
  const streamCacheRef = useRef<StreamItemsIncrementalCache<UnifiedMessage>>(
    createStreamItemsIncrementalCache<UnifiedMessage>(),
  );
  const streamResult = useMemo(
    () =>
      buildRenderItemsIncremental(
        messages,
        { taskRunSettled, goalActive, retryPending, turnActive },
        streamCacheRef.current,
      ),
    [messages, taskRunSettled, goalActive, retryPending, turnActive],
  );
  useLayoutEffect(() => {
    streamCacheRef.current = streamResult.nextCache;
  }, [streamResult]);
  const items = streamResult.items;
  const turnConclusions = closedTurnDerived.turnConclusions;
  const rawTurnPromptIds = closedTurnDerived.rawTurnPromptIds;
  const changedPromptIds = useTurnChangedPromptIds(sessionId, allowTurnChanges);
  const turnPromptIds = useMemo(() => {
    if (!rawTurnPromptIds || changedPromptIds.size === 0) return undefined;
    const filtered = filterTurnPromptIds(rawTurnPromptIds, changedPromptIds);
    return filtered.size > 0 ? filtered : undefined;
  }, [rawTurnPromptIds, changedPromptIds]);
  const preSwitchErrorIds = closedTurnDerived.preSwitchErrorIds;
  const turnMetrics = closedTurnDerived.turnMetrics;
  // 「详细过程（CLI 风格）」折叠默认值：按本会话当前引擎 × 桌面设置 × Ctrl+O 覆盖解析。
  const verboseTranscript = useChatStore((s) => s.settings?.verboseTranscript);
  const foldOverride = useChatStore((s) => s.foldProfileOverride[sessionId]);
  const fold = useMemo(
    () => foldDefaults(resolveFoldProfile(verboseTranscript, sessionEngine, foldOverride), 'desktop'),
    [verboseTranscript, sessionEngine, foldOverride],
  );
  const metaCtxValue = useMemo(
    () => ({
      provided: true,
      sessionId,
      engine: sessionEngine,
      modelId: sessionModelId,
      codexProviderId: sessionCodexProviderId,
      antigravityAccountSlot: sessionAgySlot,
      models: sessionModels,
      agySlotModels,
    }),
    [sessionId, sessionEngine, sessionModelId, sessionCodexProviderId, sessionAgySlot, sessionModels, agySlotModels],
  );
  const cliPaths = useMemo(
    () => ({ claudeCliPath, dshCliPath, piCliPath, antigravityCliPath }),
    [claudeCliPath, dshCliPath, piCliPath, antigravityCliPath],
  );
  const labelsCtxValue = useMemo(
    () => ({
      provided: true,
      codexCatalog,
      codexDefaultEffort,
      opencodeCatalog,
      ompCatalog,
      dshCatalog,
      piModels,
      antigravityModels,
      kimiModels,
      claudeModelLabels,
      cliPaths,
      lang,
    }),
    [
      codexCatalog,
      codexDefaultEffort,
      opencodeCatalog,
      ompCatalog,
      dshCatalog,
      piModels,
      antigravityModels,
      kimiModels,
      claudeModelLabels,
      cliPaths,
      lang,
    ],
  );
  const effortCtxValue = useMemo(
    () => ({ provided: true, sessionId, effort: sessionEffort, thinking: sessionThinking }),
    [sessionId, sessionEffort, sessionThinking],
  );
  const bubbleStatusCtxValue = useMemo(
    () => ({ provided: true, sessionId, status, archived, sending, dispatching, undoing }),
    [sessionId, status, archived, sending, dispatching, undoing],
  );
  const hydrated = useChatStore((s) => s.ui[sessionId]?.hydrated === true);
  const highlightIndex = useMemo(
    () =>
      highlightId == null
        ? -1
        : items.findIndex((it) => renderItemIds(it).includes(highlightId)),
    [highlightId, items],
  );
  const restoreAnchorIndex = useMemo(
    () =>
      restoreAnchorId == null
        ? -1
        : items.findIndex((it) => renderItemIds(it).includes(restoreAnchorId)),
    [restoreAnchorId, items],
  );
  const lastPinnable = useMemo(
    () => (progressiveMount ? findLastPinnableIndex(items) : -1),
    [progressiveMount, items],
  );
  const targetStart = useMemo(
    () => (progressiveMount ? computeInitialStart(items, lastPinnable) : 0),
    [progressiveMount, items, lastPinnable],
  );
  const [mountState, setMountState] = useState<MountWindowState>(() =>
    createInitialMountWindow({
      progressiveMount,
      sessionId,
      hydrated,
      itemsLength: items.length,
      targetStart,
      hasRestoreRatio,
      restoreAnchorIndex,
      highlightIndex,
    }),
  );
  const seeded = mountState.sessionId === sessionId ? mountState.seeded || items.length > 0 : items.length > 0;
  const effectiveWindow = resolveEffectiveWindow({
    progressiveMount,
    sessionId,
    hydrated,
    itemsLength: items.length,
    targetStart,
    lastPinnable,
    hasRestoreRatio,
    restoreAnchorIndex,
    highlightIndex,
    mountState,
  });
  const effectiveStart = effectiveWindow.start;
  const effectiveEnd = effectiveWindow.end;
  const effectiveEndState: number | null = effectiveWindow.endPinned ? null : effectiveEnd;

  const [windowEpoch, setWindowEpoch] = useState(0);
  const heightIndexRef = useRef<{ sessionId: string; index: MeasuredHeightIndex }>({
    sessionId,
    index: new MeasuredHeightIndex(),
  });
  if (heightIndexRef.current.sessionId !== sessionId) {
    heightIndexRef.current = { sessionId, index: new MeasuredHeightIndex() };
  }

  useLayoutEffect(() => {
    setMountState((prev) => {
      const nextSeeded = prev.sessionId === sessionId ? prev.seeded || items.length > 0 : items.length > 0;
      if (effectiveWindow.isMountReset || effectiveWindow.recentered) {
        return prev.sessionId === sessionId &&
          prev.hydrated === hydrated &&
          prev.seeded === nextSeeded &&
          prev.start === effectiveStart &&
          prev.end === effectiveEndState
          ? prev
          : { sessionId, hydrated, seeded: nextSeeded, start: effectiveStart, end: effectiveEndState };
      }
      if (
        prev.sessionId === sessionId &&
        prev.hydrated === hydrated &&
        prev.seeded === nextSeeded &&
        prev.start === effectiveStart &&
        prev.end === effectiveEndState
      ) {
        return prev;
      }
      return { sessionId, hydrated, seeded: nextSeeded, start: effectiveStart, end: effectiveEndState };
    });
    if (effectiveWindow.recentered) {
      setWindowEpoch((e) => e + 1);
    }
  }, [
    sessionId,
    hydrated,
    seeded,
    items.length,
    effectiveStart,
    effectiveEndState,
    effectiveWindow.isMountReset,
    effectiveWindow.recentered,
  ]);

  const onMountedBatchRef = useRef(onMountedBatch);
  onMountedBatchRef.current = onMountedBatch;
  const lastCommittedWindowRef = useRef<{ sessionId: string; start: number; end: number; endPinned: boolean }>({
    sessionId,
    start: effectiveStart,
    end: effectiveEnd,
    endPinned: effectiveWindow.endPinned,
  });

  useLayoutEffect(() => {
    const prev = lastCommittedWindowRef.current;
    lastCommittedWindowRef.current = {
      sessionId,
      start: effectiveStart,
      end: effectiveEnd,
      endPinned: effectiveWindow.endPinned,
    };
    if (!effectiveWindow.isMountReset && prev.sessionId === sessionId) {
      const kind = effectiveWindow.recentered
        ? 'recenter'
        : effectiveStart < prev.start
          ? 'prefix'
          : !prev.endPinned && effectiveEnd > prev.end
            ? 'suffix'
            : undefined;
      if (kind) {
        const done =
          kind === 'prefix'
            ? effectiveStart === 0
            : kind === 'suffix'
              ? effectiveEnd >= items.length
              : true;
        onMountedBatchRef.current?.({
          done,
          kind,
        });
      }
    }
  }, [sessionId, effectiveStart, effectiveEnd, effectiveWindow.endPinned, effectiveWindow.isMountReset, effectiveWindow.recentered, items.length]);

  useLayoutEffect(() => {
    if (!trackMountPerf) return;
    if (items.length === 0 && !hydrated) return;
    noteSearchMountMetrics({
      sessionId,
      totalItems: items.length,
      mountedItems: Math.max(0, effectiveEnd - effectiveStart),
      windowStart: effectiveStart,
      windowEnd: effectiveEnd,
      anchored: effectiveWindow.anchored,
      mountMs: perfNow() - renderStartedAt,
      hasHighlight: highlightIndex >= 0,
      hydrated,
      highlightNonce,
    });
  }, [trackMountPerf, sessionId, hydrated, items.length, effectiveStart, effectiveEnd, effectiveWindow.anchored, highlightIndex, highlightNonce]);

  useLayoutEffect(() => {
    if (!trackQuickZoomPerf) return;
    noteQuickZoomRenderMetrics({
      sessionId,
      totalItems: items.length,
      mountedItems: Math.max(0, effectiveEnd - effectiveStart),
      progressiveMount,
      renderMs: perfNow() - renderStartedAt,
      hydrated,
    });
  }, [trackQuickZoomPerf, sessionId, messages, items.length, effectiveStart, effectiveEnd, progressiveMount, hydrated]);

  const itemsRef = useRef(items);
  itemsRef.current = items;
  // 程序化跳转（TurnRail / QuestionPin / jumpToTail）重锚定窗口时：
  // 1) 同帧跳过 WindowAnchorGuard 反向滚动补偿；
  // 2) 短暂暂停首尾占位自动扩/回收（~600ms），避免平滑滚动途中 bottomDirect 触发顶部回收把目标回合卸载。
  const manualRecenterRef = useRef(false);
  const jumpSettlingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [jumpSettling, setJumpSettling] = useState(false);
  const beginProgrammaticJumpSettle = useCallback(() => {
    if (jumpSettlingTimerRef.current) clearTimeout(jumpSettlingTimerRef.current);
    setJumpSettling(true);
    jumpSettlingTimerRef.current = setTimeout(() => {
      jumpSettlingTimerRef.current = null;
      setJumpSettling(false);
    }, 600);
  }, []);
  useEffect(() => {
    setJumpSettling(false);
    if (jumpSettlingTimerRef.current) {
      clearTimeout(jumpSettlingTimerRef.current);
      jumpSettlingTimerRef.current = null;
    }
    return () => {
      if (jumpSettlingTimerRef.current) {
        clearTimeout(jumpSettlingTimerRef.current);
        jumpSettlingTimerRef.current = null;
      }
    };
  }, [sessionId]);
  useLayoutEffect(() => {
    manualRecenterRef.current = false;
  });
  useEffect(() => {
    if (!ensureMountedRef) return;
    const ensure = (targetMessageId?: string): void => {
      manualRecenterRef.current = true;
      let windowChanged = false;
      flushSync(() => {
        if (targetMessageId) {
          const curItems = itemsRef.current;
          const idx = curItems.findIndex((it) => renderItemIds(it).includes(targetMessageId));
          if (idx >= 0) {
            const win = computeAnchorWindow(curItems.length, idx, targetStartRef.current);
            setMountState((prev) => {
              const curEnd = prev.end === null ? curItems.length : prev.end;
              if (prev.sessionId === sessionId && prev.hydrated === hydrated && idx >= prev.start && idx < curEnd) {
                return prev;
              }
              windowChanged = true;
              return { sessionId, hydrated, seeded: true, start: win.start, end: win.end };
            });
            setWindowEpoch((e) => e + 1);
            if (windowChanged) {
              setPlaceholderVisibility({ sessionId, hydrated, near: false, direct: false });
              setBottomVisibility({ sessionId, hydrated, near: false, direct: false });
            }
            return;
          }
        }
        setMountState((prev) => {
          if (
            prev.start === 0 &&
            prev.end === null &&
            prev.sessionId === sessionId &&
            prev.hydrated === hydrated &&
            prev.seeded
          ) {
            return prev;
          }
          windowChanged = true;
          return { sessionId, hydrated, seeded: true, start: 0, end: null };
        });
      });
      if (windowChanged) beginProgrammaticJumpSettle();
    };
    ensureMountedRef.current = ensure;
    return () => {
      if (ensureMountedRef.current === ensure) ensureMountedRef.current = null;
    };
  }, [ensureMountedRef, sessionId, hydrated, beginProgrammaticJumpSettle]);

  const targetStartRef = useRef(targetStart);
  targetStartRef.current = targetStart;
  useEffect(() => {
    if (!jumpToTailRef) return;
    const jumpToTail = (): boolean => {
      // 若尚有未消费的 searchHighlight，必须先清掉，否则 resolveEffectiveWindow 会把窗口重新拉回锚点。
      if (useChatStore.getState().searchHighlight?.sessionId === sessionId) {
        useChatStore.setState({ searchHighlight: null });
      }
      let teleported = false;
      manualRecenterRef.current = true;
      flushSync(() => {
        setMountState((prev) => {
          if (prev.sessionId !== sessionId || prev.end === null) return prev;
          teleported = true;
          return {
            sessionId,
            hydrated,
            seeded: true,
            start: targetStartRef.current,
            end: null,
          };
        });
        if (teleported) {
          setWindowEpoch((e) => e + 1);
          setPlaceholderVisibility({ sessionId, hydrated, near: false, direct: false });
          setBottomVisibility({ sessionId, hydrated, near: false, direct: false });
        }
      });
      if (teleported) beginProgrammaticJumpSettle();
      return teleported;
    };
    jumpToTailRef.current = jumpToTail;
    return () => {
      if (jumpToTailRef.current === jumpToTail) jumpToTailRef.current = null;
    };
  }, [jumpToTailRef, sessionId, hydrated, beginProgrammaticJumpSettle]);

  const placeholderRef = useRef<HTMLDivElement | null>(null);
  const bottomPlaceholderRef = useRef<HTMLDivElement | null>(null);
  const hasIO = typeof IntersectionObserver !== 'undefined';
  const [placeholderVisibility, setPlaceholderVisibility] = useState<{
    sessionId: string;
    hydrated: boolean;
    near: boolean;
    direct: boolean;
  }>({ sessionId, hydrated, near: false, direct: false });
  const [bottomVisibility, setBottomVisibility] = useState<{
    sessionId: string;
    hydrated: boolean;
    near: boolean;
    direct: boolean;
  }>({ sessionId, hydrated, near: false, direct: false });
  const highlightLocating = highlightId != null && highlightIndex >= 0;
  const placeholderNear = !hasIO
    ? true
    : placeholderVisibility.sessionId === sessionId &&
      placeholderVisibility.hydrated === hydrated &&
      placeholderVisibility.near;
  const placeholderDirect =
    hasIO &&
    placeholderVisibility.sessionId === sessionId &&
    placeholderVisibility.hydrated === hydrated &&
    placeholderVisibility.direct;
  const hasHiddenPrefix = effectiveStart > 0;
  const hasHiddenSuffix = effectiveEnd < items.length;
  const onHiddenSuffixChangeRef = useRef(onHiddenSuffixChange);
  onHiddenSuffixChangeRef.current = onHiddenSuffixChange;
  useLayoutEffect(() => {
    onHiddenSuffixChangeRef.current?.(hasHiddenSuffix);
  }, [hasHiddenSuffix]);
  const pausePlaceholders = highlightLocating || jumpSettling;
  const shouldLoadPrefix =
    !pausePlaceholders && (!hasIO ? true : placeholderDirect || (placeholderNear && (!atBottom || hasHiddenSuffix)));
  const bottomNear = !hasIO
    ? true
    : bottomVisibility.sessionId === sessionId &&
      bottomVisibility.hydrated === hydrated &&
      bottomVisibility.near;
  const bottomDirect =
    hasIO &&
    bottomVisibility.sessionId === sessionId &&
    bottomVisibility.hydrated === hydrated &&
    bottomVisibility.direct;
  const shouldLoadSuffix = !pausePlaceholders && hasHiddenSuffix && (!hasIO ? true : bottomDirect || bottomNear);

  useEffect(() => {
    // 切换会话 / 水合状态 / 前缀显隐变化时无条件清零旧可见性，防快速 A→B→A 切回时旧 direct:true 残留误触发首帧 rAF 补挂。
    setPlaceholderVisibility((prev) =>
      !prev.near && !prev.direct && prev.sessionId === sessionId && prev.hydrated === hydrated
        ? prev
        : { sessionId, hydrated, near: false, direct: false },
    );
    if (!progressiveMount || !hasHiddenPrefix || !hasIO) return;
    const el = placeholderRef.current;
    if (!el) return;
    const root = scrollParentOf(el);
    // 拆成两个独立 IntersectionObserver（600px 离屏预载边界 + 0px 真实视口边界）：
    // 单 observer 在 [-600px, 0) 与 [0, rootHeight] 之间穿越真实视口边沿时不跨越任何 threshold，不会重发回调。
    const nearIo = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (!latest) return;
        const nextNear = latest.isIntersecting;
        setPlaceholderVisibility((prev) => {
          const base =
            prev.sessionId === sessionId && prev.hydrated === hydrated
              ? prev
              : { sessionId, hydrated, near: false, direct: false };
          return base.near === nextNear ? prev : { ...base, near: nextNear };
        });
      },
      { root, rootMargin: PROGRESSIVE_PRELOAD_MARGIN },
    );
    const directIo = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (!latest) return;
        const nextDirect = latest.isIntersecting && (latest.boundingClientRect?.height ?? 0) > 0;
        setPlaceholderVisibility((prev) => {
          const base =
            prev.sessionId === sessionId && prev.hydrated === hydrated
              ? prev
              : { sessionId, hydrated, near: false, direct: false };
          return base.direct === nextDirect ? prev : { ...base, direct: nextDirect };
        });
      },
      { root, rootMargin: '0px' },
    );
    nearIo.observe(el);
    directIo.observe(el);
    return () => {
      nearIo.disconnect();
      directIo.disconnect();
    };
  }, [progressiveMount, sessionId, hydrated, hasHiddenPrefix, hasIO, windowEpoch]);

  useEffect(() => {
    setBottomVisibility((prev) =>
      !prev.near && !prev.direct && prev.sessionId === sessionId && prev.hydrated === hydrated
        ? prev
        : { sessionId, hydrated, near: false, direct: false },
    );
    if (!progressiveMount || !hasHiddenSuffix || !hasIO) return;
    const el = bottomPlaceholderRef.current;
    if (!el) return;
    const root = scrollParentOf(el);
    const nearIo = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (!latest) return;
        const nextNear = latest.isIntersecting;
        setBottomVisibility((prev) => {
          const base =
            prev.sessionId === sessionId && prev.hydrated === hydrated
              ? prev
              : { sessionId, hydrated, near: false, direct: false };
          return base.near === nextNear ? prev : { ...base, near: nextNear };
        });
      },
      { root, rootMargin: PROGRESSIVE_PRELOAD_MARGIN },
    );
    const directIo = new IntersectionObserver(
      (entries) => {
        const latest = entries[entries.length - 1];
        if (!latest) return;
        const nextDirect = latest.isIntersecting && (latest.boundingClientRect?.height ?? 0) > 0;
        setBottomVisibility((prev) => {
          const base =
            prev.sessionId === sessionId && prev.hydrated === hydrated
              ? prev
              : { sessionId, hydrated, near: false, direct: false };
          return base.direct === nextDirect ? prev : { ...base, direct: nextDirect };
        });
      },
      { root, rootMargin: '0px' },
    );
    nearIo.observe(el);
    directIo.observe(el);
    return () => {
      nearIo.disconnect();
      directIo.disconnect();
    };
  }, [progressiveMount, sessionId, hydrated, hasHiddenSuffix, hasIO, windowEpoch]);

  useEffect(() => {
    if (!progressiveMount || effectiveStart <= 0 || !shouldLoadPrefix) return;
    let idleHandle: number | undefined;
    let rafHandle: number | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const hasIdle = typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function';
    const hasRaf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function';
    const batchSize = placeholderDirect ? PROGRESSIVE_FAST_BATCH_SIZE : PROGRESSIVE_BATCH_SIZE;

    const step = (): void => {
      const el = placeholderRef.current;
      const scroller = el ? scrollParentOf(el) : null;
      if (placeholderDirect && el && isPlaceholderOutsideRoot(el, scroller)) return;
      const selRange = getSelectionProtectedItemRange(scroller, effectiveStart, effectiveEnd - effectiveStart);
      const protectedMax = Math.max(selRange?.max ?? -1, highlightIndex);
      startTransition(() => {
        setMountState((prev) => {
          if (prev.sessionId !== sessionId || prev.hydrated !== hydrated) return prev;
          const nextWin = stepPrefixWindow(
            Math.min(prev.start, effectiveStart),
            prev.end,
            items.length,
            batchSize,
            { protectedMax, keepTail: atBottom },
          );
          if (nextWin.start === prev.start && nextWin.end === prev.end) return prev;
          return { ...prev, start: nextWin.start, end: nextWin.end };
        });
      });
    };

    if (placeholderDirect && hasRaf) {
      rafHandle = window.requestAnimationFrame(step);
    } else if (hasIdle) {
      idleHandle = window.requestIdleCallback(step, { timeout: PROGRESSIVE_IDLE_TIMEOUT_MS });
    } else {
      fallbackTimer = setTimeout(step, 16);
    }

    return () => {
      if (rafHandle !== undefined && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafHandle);
      }
      if (idleHandle !== undefined && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleHandle);
      }
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
    };
  }, [progressiveMount, sessionId, hydrated, effectiveStart, effectiveEnd, items.length, atBottom, highlightIndex, shouldLoadPrefix, placeholderDirect]);

  useEffect(() => {
    if (!progressiveMount || !shouldLoadSuffix || effectiveEnd >= items.length) return;
    let idleHandle: number | undefined;
    let rafHandle: number | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    const hasIdle = typeof window !== 'undefined' && typeof window.requestIdleCallback === 'function';
    const hasRaf = typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function';
    const batchSize = bottomDirect ? PROGRESSIVE_FAST_BATCH_SIZE : PROGRESSIVE_BATCH_SIZE;

    const step = (): void => {
      const el = bottomPlaceholderRef.current;
      const scroller = el ? scrollParentOf(el) : null;
      if (bottomDirect && el && isPlaceholderOutsideRoot(el, scroller)) return;
      const selRange = getSelectionProtectedItemRange(scroller, effectiveStart, effectiveEnd - effectiveStart);
      const protectedMin =
        selRange && highlightIndex >= 0
          ? Math.min(selRange.min, highlightIndex)
          : selRange
            ? selRange.min
            : highlightIndex >= 0
              ? highlightIndex
              : undefined;
      startTransition(() => {
        setMountState((prev) => {
          if (prev.sessionId !== sessionId || prev.hydrated !== hydrated || prev.end === null) return prev;
          const nextWin = stepSuffixWindow(
            prev.start,
            Math.max(prev.end, effectiveEnd),
            items.length,
            batchSize,
            { protectedMin },
          );
          if (nextWin.start === prev.start && nextWin.end === prev.end) return prev;
          return { ...prev, start: nextWin.start, end: nextWin.end };
        });
      });
    };

    if (bottomDirect && hasRaf) {
      rafHandle = window.requestAnimationFrame(step);
    } else if (hasIdle) {
      idleHandle = window.requestIdleCallback(step, { timeout: PROGRESSIVE_IDLE_TIMEOUT_MS });
    } else {
      fallbackTimer = setTimeout(step, 16);
    }

    return () => {
      if (rafHandle !== undefined && typeof window !== 'undefined' && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(rafHandle);
      }
      if (idleHandle !== undefined && typeof window !== 'undefined' && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleHandle);
      }
      if (fallbackTimer !== undefined) clearTimeout(fallbackTimer);
    };
  }, [progressiveMount, sessionId, hydrated, effectiveStart, effectiveEnd, items.length, highlightIndex, shouldLoadSuffix, bottomDirect]);

  // 尾挂态实时追加有界顶部回收：当常规直播/多轮流式输出使尾挂区间超过 PROGRESSIVE_EVICT_TRIGGER (112) 时，
  // 推进 start 向 items.length - PROGRESSIVE_MAX_MOUNTED (96) 回收，受选区/高亮与非贴底视口首项保护，
  // 并由同帧 WindowAnchorGuard 补偿 scrollTop；比例恢复全挂期间不回收（否则首帧落点失真）。
  useEffect(() => {
    if (
      !canEvictTailPinnedWindow({
        progressiveMount,
        hydrated,
        jumpSettling,
        shouldLoadPrefix,
        endPinned: effectiveWindow.endPinned,
        itemsLength: items.length,
        effectiveStart,
        hasRestoreRatio,
      })
    ) {
      return;
    }
    const protectedMin = computeTailEvictProtectedMin({
      scroller: scrollRef?.current ?? null,
      content: contentRef?.current ?? null,
      effectiveStart,
      effectiveEnd,
      atBottom,
      highlightIndex,
    });
    startTransition(() => {
      setMountState((prev) =>
        nextMountStateAfterTailEvict(prev, {
          sessionId,
          hydrated,
          effectiveStart,
          itemsLength: items.length,
          protectedMin,
        }),
      );
    });
  }, [
    progressiveMount,
    hydrated,
    jumpSettling,
    shouldLoadPrefix,
    effectiveWindow.endPinned,
    effectiveStart,
    effectiveEnd,
    items.length,
    atBottom,
    highlightIndex,
    hasRestoreRatio,
    sessionId,
    scrollRef,
    contentRef,
  ]);

  const visibleItems =
    effectiveStart > 0 || effectiveEnd < items.length ? items.slice(effectiveStart, effectiveEnd) : items;

  // 每次可见窗口提交后记录顶层已挂项真实高度（零额外 DOM 节点，带滞回避免震荡）。
  useLayoutEffect(() => {
    if (!progressiveMount || visibleItems.length === 0) return;
    const anchor = placeholderRef.current ?? bottomPlaceholderRef.current;
    const parent = anchor?.parentElement;
    if (!parent) return;
    const heightIndex = heightIndexRef.current.index;
    let itemCursor = 0;
    const children = parent.children;
    for (let i = 0; i < children.length && itemCursor < visibleItems.length; i += 1) {
      const child = children[i] as HTMLElement;
      if (!child.hasAttribute('data-msg-id') && !child.hasAttribute('data-worked-group') && !child.hasAttribute('data-tool-group')) {
        continue;
      }
      const h = child.offsetHeight;
      if (h > 0) {
        heightIndex.record(renderItemHeightKey(visibleItems[itemCursor]!), h);
      }
      itemCursor += 1;
    }
  }, [progressiveMount, sessionId, effectiveStart, effectiveEnd, visibleItems]);

  const topPlaceholderHeight =
    effectiveStart > 0 ? heightIndexRef.current.index.estimateRangePx(items, 0, effectiveStart) : 0;
  const bottomPlaceholderHeight =
    hasHiddenSuffix ? heightIndexRef.current.index.estimateRangePx(items, effectiveEnd, items.length) : 0;

  // 零新增 DOM 包裹层（WindowAnchorGuard 直接返回 children，保护 prependScrollAnchor 直接子项与 offsetTop 基准）。
  const listContent = (
    <>
      {effectiveStart > 0 && (
        <div
          ref={placeholderRef}
          data-progressive-placeholder="top"
          aria-hidden="true"
          style={{ height: topPlaceholderHeight, overflowAnchor: 'none' }}
        />
      )}
      {visibleItems.map((it) =>
                it.type === 'msg' ? (
                  <div key={it.msg.id} data-msg-id={it.msg.id}>
                    <MessageItem
                      msg={it.msg}
                      sessionId={sessionId}
                      conclusionText={it.msg.kind === 'turn_end' ? (turnConclusions.get(it.msg.id) ?? '') : undefined}
                      turnCost={it.msg.kind === 'turn_end' ? turnCosts[it.msg.id] : undefined}
                      turnMetrics={it.msg.kind === 'turn_end' ? turnMetrics.get(it.msg.id) : undefined}
                      promptMessageId={it.msg.kind === 'turn_end' ? turnPromptIds?.get(it.msg.id) : undefined}
                      historicalPreSwitch={it.msg.kind === 'error' && preSwitchErrorIds.has(it.msg.id) ? true : undefined}
                    />
                  </div>
                ) : it.type === 'tools' ? (
                  <div
                    key={it.id}
                    data-tool-group=""
                    data-msg-id={it.entries[0]!.id}
                    data-message-ids={it.entries.map((e) => e.id).join(' ')}
                  >
                    <ToolGroupMemo
                      sessionId={sessionId}
                      groupId={it.id}
                      entries={it.entries}
                      holdOpen={it.holdOpen}
                      awaiting={status === 'awaiting'}
                      bgActive={bgActive}
                      highlightId={highlightId}
                      highlightNonce={highlightNonce}
                    />
                  </div>
                ) : (
                  <div
                    key={`worked-${it.key}`}
                    data-msg-id={renderItemHeadId(it)}
                    data-message-ids={renderItemIds(it).join(' ')}
                    data-worked-group=""
                  >
                    <WorkedForMemo
                      workedKey={it.key}
                      anchorId={it.anchorId}
                      durationMs={it.durationMs}
                      stageCount={it.stageCount}
                      items={it.items}
                      sessionId={sessionId}
                      turnConclusions={turnConclusions}
                      turnCosts={turnCosts}
                      turnMetrics={turnMetrics}
                      turnPromptIds={turnPromptIds}
                      highlightId={highlightId}
                      highlightNonce={highlightNonce}
                    />
                  </div>
                ),
              )}
              {hasHiddenSuffix && (
                <div
                  ref={bottomPlaceholderRef}
                  data-progressive-placeholder="bottom"
                  aria-hidden="true"
                  style={{ height: bottomPlaceholderHeight, overflowAnchor: 'none' }}
                />
              )}
              {(status === 'running' || status === 'awaiting' || sending || dispatching) && shouldShowWorkingTail(messages, { turnActive }) && <ActivityIndicator />}
              {!disableTranscriptHost && <ExecTranscriptModalHost sessionId={sessionId} messages={messages} />}
    </>
  );

  return (
    <SessionMetaContext.Provider value={metaCtxValue}>
      <EngineLabelsContext.Provider value={labelsCtxValue}>
        <SessionEffortContext.Provider value={effortCtxValue}>
          <UserBubbleStatusContext.Provider value={bubbleStatusCtxValue}>
            <StreamSessionIdContext.Provider value={sessionId}>
            <SessionCwdContext.Provider value={sessionCwd}>
            <StreamFoldContext.Provider value={fold}>
              {progressiveMount && scrollRef && contentRef ? (
                <WindowAnchorGuard
                  enabled={progressiveMount}
                  sessionId={sessionId}
                  windowStart={effectiveStart}
                  skipCompensation={effectiveWindow.isMountReset || effectiveWindow.recentered || manualRecenterRef.current}
                  atBottom={atBottom}
                  scrollRef={scrollRef}
                  contentRef={contentRef}
                  onAfterShift={onAfterWindowShift}
                >
                  {listContent}
                </WindowAnchorGuard>
              ) : (
                listContent
              )}
            </StreamFoldContext.Provider>
            </SessionCwdContext.Provider>
            </StreamSessionIdContext.Provider>
          </UserBubbleStatusContext.Provider>
        </SessionEffortContext.Provider>
      </EngineLabelsContext.Provider>
    </SessionMetaContext.Provider>
  );
}

/**
 * memo：ChatView 的 meta/usage/草稿等更新不一定改变 messages；长历史下
 * 避免父级无关重渲染触发 MessageList 整树协调。foldMessage 的尾替换保证
 * 非尾部消息对象引用不变，内部 MessageItemMemo 仍可继续命中。
 */
export default memo(MessageList);

/** 懒挂载占位的估算高度（每项 / 上限）：只影响挂载前的滚动条比例，挂载后由真实内容
 *  接管；上方占位挂载时的高度差由 Chromium 滚动锚定（桌面滚动区未禁 overflow-anchor）补偿。 */
const WORKED_PLACEHOLDER_ITEM_PX = 64;
const WORKED_PLACEHOLDER_MAX_PX = 3000;

/** 已结束回合的过程总折叠行：一行 “Worked for Xm Xs”，点开还原现有
 *  分组明细（Thought / Read / Ran 等分组摘要两级折叠都保留）。样式对齐 ToolSummary。 */
function WorkedFor({
  workedKey,
  anchorId,
  durationMs,
  stageCount,
  items,
  sessionId,
  turnConclusions,
  turnCosts,
  turnMetrics,
  turnPromptIds,
  highlightId,
  highlightNonce,
}: {
  workedKey: string;
  anchorId?: string;
  durationMs?: number;
  stageCount?: number;
  items: RenderItem[];
  sessionId: string;
  turnConclusions?: Map<string, string>;
  turnCosts?: Record<string, TurnUsageCost>;
  turnMetrics?: Map<string, TurnMetrics>;
  turnPromptIds?: Map<string, string>;
  highlightId?: string;
  highlightNonce?: number;
}): JSX.Element {
  // 「默认值 + 用户覆盖」：标准档折叠；详细过程档默认展开，用户点过的永远听用户的
  // （搜索定位/高亮命中以局部瞬态展开，不写穿跨会话缓存，守住契约 725 与 746）；跨会话保留现场。
  const { workedOpen } = useFoldDefaults();
  const lastItemId = useMemo(() => {
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const ids = renderItemIds(items[i]!);
      if (ids.length > 0) return ids[ids.length - 1];
    }
    return undefined;
  }, [items]);
  const expansionItemId = resolveWorkedExpansionId(workedKey, stageCount, lastItemId, anchorId);
  const [userOpen, setUserOpen] = useStreamExpansion(sessionId, 'worked', expansionItemId);
  const containsHighlight = highlightId != null && items.some((it) => renderItemIds(it).includes(highlightId));
  const baseOpen = userOpen ?? workedOpen;
  const identity = `${sessionId}\u0000${expansionItemId ?? ''}`;
  const [locateOpen, setLocateOpen] = useState(() => containsHighlight && !baseOpen);
  // 详细过程档下定位离屏 WorkedFor 时，200ms 后 ChatView 消费 searchHighlight 置 null；
  // 仅锁存「已因定位挂载过真实正文」（不改 open、不写缓存），防止平滑滚动未达前被卸载回占位块（契约 725）。
  const [highlightMounted, setHighlightMounted] = useState(containsHighlight);
  const locateSig = containsHighlight ? `${highlightId}:${highlightNonce ?? ''}` : null;
  const locateGuardRef = useRef<{ identity: string; sig: string | null }>({
    identity,
    sig: containsHighlight ? locateSig : null,
  });
  useLayoutEffect(() => {
    const prev = locateGuardRef.current;
    if (prev.identity !== identity) {
      locateGuardRef.current = {
        identity,
        sig: containsHighlight ? locateSig : null,
      };
      setLocateOpen(containsHighlight && !baseOpen);
      setHighlightMounted(containsHighlight);
      return;
    }
    if (containsHighlight) setHighlightMounted(true);
    if (baseOpen) setLocateOpen(false);
    if (!containsHighlight) {
      locateGuardRef.current.sig = null;
      return;
    }
    if (locateSig === prev.sig) return;
    locateGuardRef.current.sig = locateSig;
    if (!baseOpen) setLocateOpen(true);
  }, [identity, containsHighlight, locateSig, baseOpen]);
  const open = locateOpen || baseOpen;
  const handleOpenChange = useCallback(
    (next: boolean) => {
      // 合上标准档下由搜索定位临时展开且用户从未写过缓存的折叠项：只清局部瞬态，
      // 不往全局缓存写 false（防止后续切详细过程档被误锁折叠，守住契约 746）。
      if (!next && locateOpen && userOpen === null && !workedOpen) {
        setLocateOpen(false);
        return;
      }
      setLocateOpen(false);
      setUserOpen(next);
    },
    [locateOpen, userOpen, workedOpen, setUserOpen],
  );
  // 长会话性能：仅「详细过程档的默认展开」（用户没点过、从未命中定位）走懒挂载 ——
  // 先放定高占位，接近可视区才挂真实明细，挂上即锁存不再卸载。用户手动展开、
  // 搜索定位、标准档均立即挂载，行为不变。
  const deferBody = userOpen === null && !locateOpen && !highlightMounted && workedOpen && !containsHighlight;
  const [nearRef, near] = useLatchedNearViewport(deferBody);
  const showBody = !deferBody || near;
  return (
    <WorkedRow
      durationMs={durationMs}
      stageCount={stageCount}
      open={open}
      onOpenChange={handleOpenChange}
      contentClassName="mt-2 flex flex-col gap-3"
      collapsible={(o, body) => <Collapsible open={o}>{body}</Collapsible>}
    >
      {!showBody ? (
        <div
          ref={nearRef}
          aria-hidden
          data-worked-placeholder=""
          style={{ height: Math.min(items.length * WORKED_PLACEHOLDER_ITEM_PX, WORKED_PLACEHOLDER_MAX_PX) }}
        />
      ) : items.map((it) =>
        it.type === 'worked' ? (
          // 终态任务链的外层 Worked for：展开后原样复现阶段内的内层
          // Worked for（每个阶段自己仍可独立展开），不新造阶段组件。
          <div key={it.key} data-worked-group="" data-message-ids={renderItemIds(it).join(' ')}>
            <WorkedForMemo
              workedKey={it.key}
              anchorId={it.anchorId}
              durationMs={it.durationMs}
              stageCount={it.stageCount}
              items={it.items}
              sessionId={sessionId}
              turnConclusions={turnConclusions}
              turnCosts={turnCosts}
              turnMetrics={turnMetrics}
              turnPromptIds={turnPromptIds}
              highlightId={highlightId}
              highlightNonce={highlightNonce}
            />
          </div>
        ) : it.type === 'msg' ? (
          <div key={it.msg.id} data-msg-id={it.msg.id}>
            <MessageItem
              msg={it.msg}
              sessionId={sessionId}
              conclusionText={it.msg.kind === 'turn_end' ? turnConclusions?.get(it.msg.id) : undefined}
              turnCost={it.msg.kind === 'turn_end' ? turnCosts?.[it.msg.id] : undefined}
              turnMetrics={it.msg.kind === 'turn_end' ? turnMetrics?.get(it.msg.id) : undefined}
              promptMessageId={it.msg.kind === 'turn_end' ? turnPromptIds?.get(it.msg.id) : undefined}
            />
          </div>
        ) : (
          <div
            key={it.id}
            data-tool-group=""
            data-msg-id={it.entries[0]!.id}
            data-message-ids={it.entries.map((e) => e.id).join(' ')}
          >
            <ToolGroupMemo sessionId={sessionId} groupId={it.id} entries={it.entries} highlightId={highlightId} highlightNonce={highlightNonce} />
          </div>
        ),
      )}
    </WorkedRow>
  );
}

const WorkedForMemo = memo(WorkedFor, (prev, next) => {
  if (
    prev.workedKey !== next.workedKey ||
    prev.anchorId !== next.anchorId ||
    prev.durationMs !== next.durationMs ||
    prev.stageCount !== next.stageCount ||
    prev.sessionId !== next.sessionId ||
    prev.highlightId !== next.highlightId ||
    prev.highlightNonce !== next.highlightNonce ||
    prev.items.length !== next.items.length
  ) {
    return false;
  }
  for (let i = 0; i < prev.items.length; i += 1) {
    if (!renderItemEqual(prev.items[i]!, next.items[i]!)) return false;
  }
  const turnEndIds = collectTurnEndIds(next.items);
  for (const id of turnEndIds) {
    if (prev.turnConclusions?.get(id) !== next.turnConclusions?.get(id)) return false;
    if (prev.turnCosts?.[id] !== next.turnCosts?.[id]) return false;
    if (prev.turnMetrics?.get(id) !== next.turnMetrics?.get(id)) return false;
    if (prev.turnPromptIds?.get(id) !== next.turnPromptIds?.get(id)) return false;
  }
  return true;
});

// -------------------------------------------------------------- tool group

/** 工具活动组 —— 活动窗方案：
 *  进行中 = 状态行 + 1px 扫描线 + 历史视窗（按可见行数 20/40/60px 渐进，
 *  3 行封顶；新行从底部推入、旧行上移到顶部被渐隐遮罩吞掉）。工具间隙由
 *  `holdOpen` 驻留（连续工具续写同组），正文/产物卡/回合收尾到达时只做一次
 *  220ms 阻尼收拢并退回单行摘要，点击可展开完整历史（含输出/diff 入口）。
 *  3 行后高度恒定不随步数增长，同一活动组不再反复收放。
 *
 *  分类 / 入组 / 摘要 / 快照签名全部读 @shared/toolPresentation 与
 *  @shared/turnFold，端内只做呈现映射（契约 202/431）。 */
function ToolGroup({
  sessionId,
  groupId,
  entries,
  holdOpen = false,
  awaiting = false,
  bgActive = false,
  highlightId,
  highlightNonce,
}: {
  sessionId: string;
  groupId: string;
  entries: GroupEntry[];
  holdOpen?: boolean;
  awaiting?: boolean;
  bgActive?: boolean;
  highlightId?: string;
  highlightNonce?: number;
}): JSX.Element {
  const tools = entries.filter((e): e is ToolMsg => e.kind === 'tool_call');
  const active = entries.some((e) =>
    e.kind === 'tool_call' ? isToolCallActive(e) : e.streaming,
  );
  // 活动窗展开条件 = 组内有真实在途条目 **或** 该组仍驻留在流尾（holdOpen）。
  // 后者跨越工具间隙保持展开，连续工具直接续写同一组；永久后继到达时由
  // 共享投影撤销 holdOpen，这里只观察到 true→false 的单次收拢。
  const windowOpen = active || holdOpen;

  // 活动窗 ↔ 完成摘要按 windowOpen 条件渲染会卸载/重挂载子树，切会话或折入 Worked for
  // 也会重挂载组件。展开偏好（含活动窗「展开全部」与思考展开）由跨卸载共享缓存按
  // `(sessionId, groupId/thinkingId)` 持有：边界切换与会话切换都不吞用户选择。
  const { toolSummaryOpen, settleCollapse } = useFoldDefaults();
  // 「默认值 + 用户覆盖」：null = 没点过（跟随档位），true/false = 用户显式选择。
  const [summaryUserOpen, setSummaryUserOpen] = useStreamExpansion(sessionId, 'group', groupId);
  const thinkingIds = useMemo(
    () => entries.filter((e): e is ThinkMsg => e.kind === 'thinking').map((e) => e.id),
    [entries],
  );
  const [thinkOverrides, setThinkOverride] = useThinkingOverrides(sessionId, thinkingIds);
  const hasExpandedThinking = thinkingIds.some((id) => thinkOverrides[id] === true);
  // 仅展开过组内思考（未点 showAll）时，封口首帧即以展开态挂载 Collapsible（零 0fr 闪烁），
  // 且后台封口/直接折入 Worked for 后重挂也能承接；手动收起（summaryUserOpen === false）优先。
  const baseSummaryOpen = summaryUserOpen ?? (hasExpandedThinking ? true : toolSummaryOpen);
  const containsHighlight = highlightId != null && entries.some((e) => e.id === highlightId);
  const groupIdentity = `${sessionId}\u0000${groupId}`;
  const [locateOpen, setLocateOpen] = useState(() => containsHighlight && !windowOpen && !baseSummaryOpen);
  const locateSig = containsHighlight && !windowOpen ? `${highlightId}:${highlightNonce ?? ''}` : null;
  const locateGuardRef = useRef<{ identity: string; sig: string | null }>({
    identity: groupIdentity,
    sig: containsHighlight && !windowOpen ? locateSig : null,
  });
  // 运行期 true→false 的单次阻尼收拢：顶栏立即换成可交互摘要，旧预览窗
  // 220ms 收起后卸载。冷启动/历史首屏（prev=false）不播动画。
  const [collapsing, setCollapsing] = useState(false);

  useLayoutEffect(() => {
    const prev = locateGuardRef.current;
    if (prev.identity !== groupIdentity) {
      locateGuardRef.current = {
        identity: groupIdentity,
        sig: containsHighlight && !windowOpen ? locateSig : null,
      };
      setLocateOpen(containsHighlight && !windowOpen && !baseSummaryOpen);
      return;
    }
    if (baseSummaryOpen) setLocateOpen(false);
    if (!containsHighlight || windowOpen) {
      locateGuardRef.current.sig = null;
      return;
    }
    if (locateSig === prev.sig) return;
    locateGuardRef.current.sig = locateSig;
    setCollapsing(false);
    if (!baseSummaryOpen) setLocateOpen(true);
  }, [groupIdentity, containsHighlight, windowOpen, locateSig, baseSummaryOpen]);

  // 组从展开收拢为摘要的那一刻，若用户已点击展开活动窗全部步骤、或正展开着任意一条思考，
  // 直接落定到打开摘要，让正在阅读的内容连续可见（不播放自动收拢、不先闪一帧折叠）。
  // 同时绑定 `(sessionId, groupId)` 身份，防止复用组件实例切换会话时串态误播收拢动画。
  const prevWindowOpen = useRef<{ identity: string; open: boolean }>({
    identity: groupIdentity,
    open: windowOpen,
  });
  useLayoutEffect(() => {
    const prev = prevWindowOpen.current;
    const sameIdentity = prev.identity === groupIdentity;
    const wasOpen = sameIdentity && prev.open;
    prevWindowOpen.current = { identity: groupIdentity, open: windowOpen };
    if (!sameIdentity) {
      setCollapsing(false);
    }
    // 标准档下非活动窗且组内仍有用户展开的思考：锁存 group=true（随后合上思考不致整组坍塌）。
    if (!windowOpen && !toolSummaryOpen && summaryUserOpen === null && hasExpandedThinking) {
      setSummaryUserOpen(true);
    }
    if (!wasOpen || windowOpen) return;
    // 实际封口态保持展开（含用户展开活动窗、组内有展开思考且未被显式收起、详细档默认展开）或命中定位高亮：直接落定，不播自动收拢。
    if (baseSummaryOpen || containsHighlight) {
      if (containsHighlight && !baseSummaryOpen) setLocateOpen(true);
      return;
    }
    // 详细过程档：不播 220ms 阻尼收拢，摘要按默认值落定展开（不出现 DampedCollapse）；
    // 已显式收起过的摘要仍听用户的（`summaryUserOpen === false` 落到这里也只是不播动画）。
    if (!settleCollapse) return;
    setCollapsing(true);
  }, [groupIdentity, windowOpen, toolSummaryOpen, summaryUserOpen, hasExpandedThinking, baseSummaryOpen, containsHighlight, settleCollapse, setSummaryUserOpen]);
  useEffect(() => {
    if (!collapsing) return;
    const id = setTimeout(() => setCollapsing(false), 220);
    return () => clearTimeout(id);
  }, [collapsing]);

  const summaryOpen = locateOpen || baseSummaryOpen;
  // 活动窗收起回 3 行滚动态等价于「撤销全展回到默认（null）」，不误锁后续切详细过程档（契约 746）。
  const handleShowAllChange = useCallback(
    (open: boolean) => {
      setSummaryUserOpen(open ? true : null);
    },
    [setSummaryUserOpen],
  );
  const handleSummaryOpenChange = useCallback(
    (next: boolean) => {
      if (!next && locateOpen && summaryUserOpen === null && !toolSummaryOpen && !hasExpandedThinking) {
        setLocateOpen(false);
        return;
      }
      setLocateOpen(false);
      if (next) setCollapsing(false);
      setSummaryUserOpen(next);
    },
    [locateOpen, summaryUserOpen, toolSummaryOpen, hasExpandedThinking, setSummaryUserOpen],
  );
  // 若该组此前在完成态被手动合上（summaryUserOpen === false），后续迟到流式重开活动窗时，
  // 用户在窗内主动展开思考必须覆盖旧的 false，否则封口瞬间正在阅读的思考正文会突然被折没。
  const handleWindowThinkOverride = useCallback(
    (id: string, open: boolean) => {
      if (open && summaryUserOpen === false) {
        setSummaryUserOpen(null);
      }
      setThinkOverride(id, open);
    },
    [summaryUserOpen, setSummaryUserOpen, setThinkOverride],
  );

  // 引擎对这批工具调用的一行摘要（claude tool_use_summary）：折叠/进行中都显示，
  // 取组内最后一个非空 groupSummary（按 id 归组，不受到达顺序影响）。
  const groupSummary = toolGroupSummary(entries);

  // **先折叠、后开窗**：签名计算（含 parseAgentRoster）只在 entries 引用变化时跑一次，
  // ActivityWindow 的 1s 计时重渲染只消费 rows（契约 315）。活动窗与摘要展开区
  // 都按「行」切窗，窗口边界不会把同一个 run 切成两行。
  const { counts, rows } = useMemo(
    () => ({ counts: summarizeActivity(entries), rows: collapseSnapshotRuns(entries) }),
    [entries],
  );
  const lead = activityLeadKind(counts);

  // 进行中 / 流尾驻留 → 活动窗（不可折叠；1~3 行渐进增高，3 行后恒定）。
  if (windowOpen) {
    return (
      <ActivityWindow
        rows={rows}
        counts={counts}
        entries={entries}
        groupSummary={groupSummary}
        awaiting={awaiting}
        bgActive={bgActive}
        showAll={summaryUserOpen === true}
        onShowAllChange={handleShowAllChange}
        thinkOverrides={thinkOverrides}
        onThinkOverride={handleWindowThinkOverride}
        renderImages={(e) => <ToolImages images={e.content?.images} />}
      />
    );
  }

  // 完成态优先「纯快照单行组」：工具侧只剩一行且被折叠（repeat > 1）→ 不套组摘要，
  // 组行本身就是 `Listed … ×N`（thinking 行照常逐条渲染）。
  const toolRows = rows.filter((r) => r.entries[0]!.kind === 'tool_call');
  if (!collapsing && toolRows.length === 1 && toolRows[0]!.repeat > 1) {
    return (
      <CollapsedRows
        rows={rows}
        thinkOverrides={thinkOverrides}
        onThinkOverride={setThinkOverride}
        highlightId={highlightId}
        highlightNonce={highlightNonce}
      />
    );
  }

  // 单条 line 工具的行组（agent / other）：不套 `1 agent query` 摘要，直接出行 ——
  // 紧邻思考之后的 ListAgents / MCP 仍带计数与行内语义。shell 单条与 read/search/fetch
  // 单条继续走 ToolSummary（`Ran 1 command` / `Read 1 file` / `Explored 1 search`），
  // 单类别保留具体动作短语。
  if (!collapsing && counts.total === 1 && tools[0]) {
    const only = tools[0];
    const category = activityCategoryOf(only);
    if (toolPresentationOf(only) === 'line' && (category === 'agent' || category === 'other')) {
      return (
        <CollapsedRows
          rows={rows}
          thinkOverrides={thinkOverrides}
          onThinkOverride={setThinkOverride}
          highlightId={highlightId}
          highlightNonce={highlightNonce}
        />
      );
    }
  }

  // 其余（含收拢过渡期）→ 保持 Fragment + ToolSummary 同一树位，避免 collapsing true→false
  // 从 Fragment 切裸 ToolSummary 引起整树卸载重挂载（保留展开态与 search-flash）。
  return (
    <>
      <ToolSummary
        lead={lead}
        summary={formatActivitySummary(counts)}
        breakdown={formatActivitySummary(counts, 'expanded')}
        groupSummary={groupSummary}
        failed={counts.failed}
        rows={rows}
        open={summaryOpen}
        onOpenChange={handleSummaryOpenChange}
        thinkOverrides={thinkOverrides}
        onThinkOverride={setThinkOverride}
        highlightId={highlightId}
        highlightNonce={highlightNonce}
      />
      {collapsing && (
        <DampedCollapse>
          <ActivityPreview
            rows={rows}
            entries={entries}
            scanning={false}
            thinkOverrides={thinkOverrides}
            onThinkOverride={setThinkOverride}
            renderImages={(e) => <ToolImages images={e.content?.images} />}
          />
        </DampedCollapse>
      )}
    </>
  );
}

const ToolGroupMemo = memo(ToolGroup, (prev, next) => {
  if (
    prev.sessionId !== next.sessionId ||
    prev.groupId !== next.groupId ||
    Boolean(prev.holdOpen) !== Boolean(next.holdOpen) ||
    Boolean(prev.awaiting) !== Boolean(next.awaiting) ||
    Boolean(prev.bgActive) !== Boolean(next.bgActive) ||
    prev.highlightId !== next.highlightId ||
    prev.highlightNonce !== next.highlightNonce ||
    prev.entries.length !== next.entries.length
  ) {
    return false;
  }
  for (let i = 0; i < prev.entries.length; i += 1) {
    if (prev.entries[i] !== next.entries[i]) return false;
  }
  return true;
});

/** 完成态无组摘要时的逐行视图（纯快照单行组 / 单条 line 工具）：思考与明细原样落地。 */
function CollapsedRows({
  rows,
  thinkOverrides,
  onThinkOverride,
  highlightId,
  highlightNonce,
}: {
  rows: ToolRowData[];
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
  highlightId?: string;
  highlightNonce?: number;
}): JSX.Element {
  return (
    <div className="text-ui flex flex-col gap-0.5">
      {rows.map((row) => (
        <CollapsedRow
          key={row.entries[0]!.id}
          row={row}
          thinkOverrides={thinkOverrides}
          onThinkOverride={onThinkOverride}
          highlightId={highlightId}
          highlightNonce={highlightNonce}
        />
      ))}
    </div>
  );
}

/** 一行折叠条目：思考 → ThinkingBlock；同签名快照（repeat>1）→ SnapshotRun；
 *  命令 → ShellCard；其余 → ToolLine。展开区与无摘要分支共用这一份映射。
 *  分派顺序在流内核 `stream/ToolRow`（与子代理转录同一份），本件只注入**受控**
 *  展开的思考块与工具呈现。 */
function CollapsedRow({
  row,
  thinkOverrides,
  onThinkOverride,
  highlightId,
  highlightNonce,
}: {
  row: ToolRowData;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
  highlightId?: string;
  highlightNonce?: number;
}): JSX.Element {
  // 思考块默认展开（详细过程档）；用户显式开合记录在 thinkOverrides，优先于默认值。
  const fold = useFoldDefaults();
  return (
    <div
      data-snapshot-group={row.repeat > 1 ? '' : undefined}
      data-msg-id={row.repeat > 1 ? undefined : row.entries[0]!.id}
      data-message-ids={row.repeat > 1 ? row.entries.map((e) => e.id).join(' ') : undefined}
    >
      <ToolRow<ThinkMsg, ToolMsg>
        row={row}
        renderThinking={(first) => (
          <ThinkingBlock
            text={first.text}
            streaming={first.streaming}
            createdAt={first.createdAt}
            durationMs={first.durationMs}
            expanded={thinkOverrides[first.id] ?? fold.thinkingOpen}
            onExpandedChange={(next) => onThinkOverride(first.id, next)}
          />
        )}
        renderSnapshot={(runs, repeat) => (
          <SnapshotRun entries={runs} repeat={repeat} highlightId={highlightId} highlightNonce={highlightNonce} />
        )}
        renderTool={(first) =>
          toolPresentationOf(first) === 'shell' ? <ShellCard msg={first} /> : <ToolLine msg={first} />
        }
      />
    </div>
  );
}

/** 封口时的单次阻尼收拢：先以 1fr 挂载，下一帧切 0fr，220ms 同 house curve。
 *  只收 DOM 高度，不做底部垫高/scrollTop 补偿 —— 贴底仍由既有 ResizeObserver 承接。 */
function DampedCollapse({ children }: { children: ReactNode }): JSX.Element {
  const [open, setOpen] = useState(true);
  useEffect(() => {
    const raf = requestAnimationFrame(() => setOpen(false));
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div
      data-damped-collapse=""
      className="grid overflow-hidden"
      style={{
        gridTemplateRows: open ? '1fr' : '0fr',
        transition: 'grid-template-rows 220ms cubic-bezier(0.32, 0.72, 0, 1)',
      }}
    >
      <div className="min-h-0 overflow-hidden">{children}</div>
    </div>
  );
}

/** 完成态摘要行：图标 + 概览（折叠态短语 / 多类别调用数），点击展开完整历史。
 *  展开区顺序：共享分类明细（breakdown）→ 可选引擎摘要 → 原有导轨明细。
 *  导轨按「折叠后的行」渲染：思考 → ThinkingBlock、×N → SnapshotRun、
 *  命令 → ShellCard（含输出查看）、其余 → ToolLine。
 *
 *  摘要行 chrome 已收口到桌面流内核 `./stream/ActivityGroupSummary`（与子代理转录
 *  同一份）；本件只注入主对话侧的差异：shell/explore 图标、弱色 hover 提亮、
 *  `failed N` 计数、引擎摘要第二行、宽松导轨间距（转录侧是密集导轨 + 组内窗口化，
 *  两端口径刻意分叉，不在这里统一）。 */
function ToolSummary({
  lead,
  summary,
  breakdown,
  groupSummary,
  failed,
  rows,
  open,
  onOpenChange,
  thinkOverrides,
  onThinkOverride,
  highlightId,
  highlightNonce,
}: {
  /** 图标来源（activityLeadKind）：有命令 shell，否则 explore。 */
  lead: 'shell' | 'explore';
  summary: string;
  /** 展开态分类明细（共享 `formatActivitySummary(..., 'expanded')`）。 */
  breakdown: string;
  groupSummary?: string;
  failed: number;
  rows: ToolRowData[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  thinkOverrides: Record<string, boolean>;
  onThinkOverride: (id: string, open: boolean) => void;
  highlightId?: string;
  highlightNonce?: number;
}): JSX.Element {
  const Icon = lead === 'shell' ? TerminalSquare : Telescope;
  return (
    <ActivityGroupSummary
      icon={<Icon size={13} className="shrink-0 text-ink-faint transition group-hover:text-ink-soft" />}
      summary={summary}
      breakdown={breakdown}
      summaryClassName="text-ink-faint transition group-hover:text-ink-soft"
      failed={failed}
      groupSummary={groupSummary}
      railClassName={`${ACTIVITY_RAIL_AXIS_CLASS} mt-1.5 flex flex-col gap-1.5 border-line`}
      rows={rows}
      open={open}
      onOpenChange={onOpenChange}
      collapsible={(o, body) => <Collapsible open={o}>{body}</Collapsible>}
      renderRow={(row) => (
        <CollapsedRow
          row={row}
          thinkOverrides={thinkOverrides}
          onThinkOverride={onThinkOverride}
          highlightId={highlightId}
          highlightNonce={highlightNonce}
        />
      )}
    />
  );
}

// ------------------------------------------------------ activity indicator

/** 流末尾是否已有可见的进行态元素（自带 Thinking/Exploring/Generating/
 *  Running/Waiting 标签）— 有则指示器静默，避免同词重复。
 *  与渲染管线的两条同规约定（违反即「指示器静默但画面全空」）：
 *  ① todo 工具行不渲染（buildStream 同规）→ 不算可见活动；
 *  ② 已被 turn_end 封闭的「代」折进 Worked 行不可见（foldFinishedTurns
 *  同规；撞号存量数据里同号新一代位置更晚，不受 closedTurns 影响）。 */
function ActivityIndicator(): JSX.Element {
  return (
    <div className="flex items-baseline gap-2 text-ui">
      {/* 全局进行态指示 — 规范要求品牌 spinner，不用 lucide 图标旋转 */}
      <RowIconSlot className="self-center">
        <BrandSpinner size={14} className="shrink-0 text-accent" />
      </RowIconSlot>
      <span className="font-medium activity-text" data-text="Working">Working</span>
    </div>
  );
}
