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

import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Telescope, TerminalSquare } from 'lucide-react';

import type { TurnUsageCost, TurnUsageCostRequest, UnifiedMessage } from '@shared/types';
import { toolGroupSummary } from '@shared/turnFold';
import { summarizeTurnMetrics, type TurnMetrics } from '@shared/usageSummary';
import { useChatStore } from '../store/chatStore';
import { antigravityModelsForSession } from '../store/antigravityCatalogLoader';
import { useLatchedNearViewport } from '../hooks/useLatchedNearViewport';
import MessageItem, { Collapsible, RowIconSlot, ShellCard, SnapshotRun, ThinkingBlock, ToolLine } from './MessageItem';
import { ACTIVITY_RAIL_AXIS_CLASS } from './RowIconSlot';
import ExecTranscriptModalHost from './ExecTranscriptModalHost';
import { ActivityGroupSummary } from './stream/ActivityGroupSummary';
import { ActivityPreview, ActivityWindow } from './stream/ActivityWindow';
import { ToolImages } from './stream/leaves/ToolImages';
import { ToolRow } from './stream/ToolRow';
import { StreamFoldContext, useFoldDefaults } from './stream/StreamFoldContext';
import {
  EngineLabelsContext,
  SessionEffortContext,
  SessionMetaContext,
  UserBubbleStatusContext,
} from './stream/MessageContexts';
import { WorkedRow } from './stream/WorkedRow';
import { BrandSpinner } from './brand';
import { buildTurnConclusions } from './turnConclusion';
import {
  collapseSnapshotRuns,
  shouldShowWorkingTail,
  type CollapsedRow,
  type GroupEntryOf,
  type RenderItemOf,
} from '@shared/turnFold';
import { collectPreSwitchErrorIds } from '@shared/engineSwitch';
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

function turnMetricsEqual(a: TurnMetrics, b: TurnMetrics): boolean {
  return (
    a.calls === b.calls &&
    a.estimatedCalls === b.estimatedCalls &&
    a.llmMs === b.llmMs &&
    a.toolCalls === b.toolCalls &&
    a.toolMs === b.toolMs &&
    a.wallMs === b.wallMs
  );
}

const EMPTY_TURN_ENDS: UnifiedMessage[] = [];
const EMPTY_TURN_COST_REQUESTS: TurnUsageCostRequest[] = [];
const EMPTY_TURN_COST_STATE = { turnEnds: EMPTY_TURN_ENDS, requests: EMPTY_TURN_COST_REQUESTS };
const EMPTY_TURN_COSTS: Record<string, TurnUsageCost> = Object.freeze({});

function collectTurnEndIds(items: readonly RenderItem[], out: string[] = []): string[] {
  for (const it of items) {
    if (it.type === 'msg' && it.msg.kind === 'turn_end') out.push(it.msg.id);
    else if (it.type === 'worked') collectTurnEndIds(it.items, out);
  }
  return out;
}

function MessageList({
  sessionId,
  messages,
  fetchTurnCosts = true,
  disableTranscriptHost = false,
}: {
  sessionId: string;
  messages: UnifiedMessage[];
  fetchTurnCosts?: boolean;
  disableTranscriptHost?: boolean;
}): JSX.Element {
  // 订阅原始值字段而非 sessionMeta 整对象：sessions 列表克隆刷新时不击穿 MessageList / TurnStats memo。
  const status = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.status);
  const sessionEngine = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.engine);
  const sessionModelId = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.modelId);
  const sessionCodexProviderId = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.codexProviderId);
  const sessionAgySlot = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.antigravityAccountSlot);
  const archived = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.archived === true);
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
  // 主进程侧投递在途（cron/赛马等来源无 sending）：引擎启动/落库期同样算进行态。
  const dispatching = useChatStore((s) => !!s.dispatching[sessionId]);
  // 宿主回合**真实在途**（活动组流尾驻留的唯一宿主信号）：冷启动 starting、
  // 发送前 sending、投递期 dispatching 与 idle/closed/error 都不算 —— 否则历史
  // 缺 turn_end 的会话会被误判成仍在跑。
  const turnActive = status === 'running' || status === 'awaiting';
  // 单条回答费用：仅当 turn_end 引用集合真变化时重建请求数组；
  // 删掉 JSON.stringify 版本串，直接以稳定引用 turnCostRequests 作依赖，
  // 且 ref 快照仅在提交后 useLayoutEffect 回写（满足契约 856 + 流式零 IPC / 零 stringify）。
  const prevTurnCostRef = useRef<{
    turnEnds: UnifiedMessage[];
    requests: TurnUsageCostRequest[];
  }>(EMPTY_TURN_COST_STATE);
  const turnCostState = useMemo(() => {
    if (!fetchTurnCosts) return EMPTY_TURN_COST_STATE;
    const turnEnds: UnifiedMessage[] = [];
    for (const m of messages) {
      if (m.kind === 'turn_end') turnEnds.push(m);
    }
    const prev = prevTurnCostRef.current;
    if (
      prev.turnEnds.length === turnEnds.length &&
      prev.turnEnds.every((m, idx) => m === turnEnds[idx])
    ) {
      return prev;
    }
    const requests: TurnUsageCostRequest[] = turnEnds.map((m) => {
      const te = m as Extract<UnifiedMessage, { kind: 'turn_end' }>;
      return {
        messageId: te.id,
        createdAt: te.createdAt,
        usage: te.usage,
        modelId: te.modelId,
        resolvedModel: te.resolvedModel,
      };
    });
    return { turnEnds, requests };
  }, [messages, fetchTurnCosts]);
  useLayoutEffect(() => {
    prevTurnCostRef.current = turnCostState;
  }, [turnCostState]);
  const turnCostRequests = turnCostState.requests;
  const userPricing = useChatStore((s) => s.settings?.userPricing);
  const pricingExcluded = useChatStore((s) => s.settings?.pricingExcluded);
  const [turnCosts, setTurnCosts] = useState<Record<string, TurnUsageCost>>(EMPTY_TURN_COSTS);
  useEffect(() => {
    let alive = true;
    if (!fetchTurnCosts || turnCostRequests.length === 0) {
      setTurnCosts((prev) => (Object.keys(prev).length === 0 ? prev : EMPTY_TURN_COSTS));
      return () => {
        alive = false;
      };
    }
    void window.cyberslots
      .turnUsageCosts(sessionId, turnCostRequests)
      .then((list) => {
        if (!alive) return;
        const next: Record<string, TurnUsageCost> = {};
        for (const item of list) next[item.messageId] = item;
        setTurnCosts(next);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [sessionId, turnCostRequests, userPricing, pricingExcluded, fetchTurnCosts]);

  // 流式热路径：buildStream / 回合折叠 / 结论提取 / 活动判定都是 O(n)
  // 遍历，只在 messages 引用变化（尾替换/边界折叠）时重算；否则每次无关
  // store 更新（usage/models/草稿等）都会整段重扫长历史。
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
  const turnConclusions = useMemo(() => buildTurnConclusions(messages), [messages]);
  const preSwitchErrorIds = useMemo(() => collectPreSwitchErrorIds(messages), [messages]);
  // 单回合过程指标：逐 id 值相等复用旧对象引用，ref 回写移至提交后 useLayoutEffect（契约 856）。
  const prevTurnMetricsRef = useRef<Map<string, TurnMetrics>>(new Map());
  const turnMetrics = useMemo(() => {
    const raw = summarizeTurnMetrics(messages);
    const prev = prevTurnMetricsRef.current;
    const stabilized = new Map<string, TurnMetrics>();
    let allSame = raw.size === prev.size;
    for (const [id, metrics] of raw) {
      const old = prev.get(id);
      if (old && turnMetricsEqual(old, metrics)) {
        stabilized.set(id, old);
      } else {
        allSame = false;
        stabilized.set(id, metrics);
      }
    }
    return allSame ? prev : stabilized;
  }, [messages]);
  useLayoutEffect(() => {
    prevTurnMetricsRef.current = turnMetrics;
  }, [turnMetrics]);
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
  // 零新增 DOM 包裹层（保护 prependScrollAnchor 直接子项、RaceLane/StreamViewport gap 与 offsetTop 基准）。
  return (
    <SessionMetaContext.Provider value={metaCtxValue}>
      <EngineLabelsContext.Provider value={labelsCtxValue}>
        <SessionEffortContext.Provider value={effortCtxValue}>
          <UserBubbleStatusContext.Provider value={bubbleStatusCtxValue}>
            <StreamFoldContext.Provider value={fold}>
              {items.map((it) =>
                it.type === 'msg' ? (
                  <div key={it.msg.id} data-msg-id={it.msg.id}>
                    <MessageItem
                      msg={it.msg}
                      sessionId={sessionId}
                      conclusionText={it.msg.kind === 'turn_end' ? (turnConclusions.get(it.msg.id) ?? '') : undefined}
                      turnCost={it.msg.kind === 'turn_end' ? turnCosts[it.msg.id] : undefined}
                      turnMetrics={it.msg.kind === 'turn_end' ? turnMetrics.get(it.msg.id) : undefined}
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
                      durationMs={it.durationMs}
                      stageCount={it.stageCount}
                      items={it.items}
                      sessionId={sessionId}
                      turnConclusions={turnConclusions}
                      turnCosts={turnCosts}
                      turnMetrics={turnMetrics}
                      highlightId={highlightId}
                      highlightNonce={highlightNonce}
                    />
                  </div>
                ),
              )}
              {(status === 'running' || status === 'awaiting' || sending || dispatching) && shouldShowWorkingTail(messages, { turnActive }) && <ActivityIndicator />}
              {!disableTranscriptHost && <ExecTranscriptModalHost sessionId={sessionId} messages={messages} />}
            </StreamFoldContext.Provider>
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
  durationMs,
  stageCount,
  items,
  sessionId,
  turnConclusions,
  turnCosts,
  turnMetrics,
  highlightId,
  highlightNonce,
}: {
  durationMs?: number;
  stageCount?: number;
  items: RenderItem[];
  sessionId: string;
  turnConclusions?: Map<string, string>;
  turnCosts?: Record<string, TurnUsageCost>;
  turnMetrics?: Map<string, TurnMetrics>;
  highlightId?: string;
  highlightNonce?: number;
}): JSX.Element {
  // 「默认值 + 用户覆盖」：标准档折叠；详细过程档默认展开，用户点过的永远听用户的
  // （搜索定位/高亮命中仍会把节点设为展开，逻辑不变，契约 725）。
  const { workedOpen } = useFoldDefaults();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const open = userOpen ?? workedOpen;
  const containsHighlight = highlightId != null && items.some((it) => renderItemIds(it).includes(highlightId));
  useEffect(() => {
    if (containsHighlight) setUserOpen(true);
  }, [containsHighlight, highlightNonce]);
  // 长会话性能：仅「详细过程档的默认展开」（用户没点过、不含搜索命中）走懒挂载 ——
  // 先放定高占位，接近可视区才挂真实明细，挂上即锁存不再卸载。用户手动展开、
  // 搜索定位、标准档均立即挂载，行为不变。
  const deferBody = userOpen === null && workedOpen && !containsHighlight;
  const [nearRef, near] = useLatchedNearViewport(deferBody);
  const showBody = !deferBody || near;
  return (
    <WorkedRow
      durationMs={durationMs}
      stageCount={stageCount}
      open={open}
      onOpenChange={setUserOpen}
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
              durationMs={it.durationMs}
              stageCount={it.stageCount}
              items={it.items}
              sessionId={sessionId}
              turnConclusions={turnConclusions}
              turnCosts={turnCosts}
              turnMetrics={turnMetrics}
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
            />
          </div>
        ) : (
          <div
            key={it.id}
            data-tool-group=""
            data-msg-id={it.entries[0]!.id}
            data-message-ids={it.entries.map((e) => e.id).join(' ')}
          >
            <ToolGroupMemo entries={it.entries} highlightId={highlightId} highlightNonce={highlightNonce} />
          </div>
        ),
      )}
    </WorkedRow>
  );
}

const WorkedForMemo = memo(WorkedFor, (prev, next) => {
  if (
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
  entries,
  holdOpen = false,
  awaiting = false,
  bgActive = false,
  highlightId,
  highlightNonce,
}: {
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

  // 活动窗 ↔ 完成摘要按 windowOpen 条件渲染会卸载/重挂载子树：用户手动展开的
  // 思考正文会在迟到的 thinking 流式开始→结束的往返切换中丢失。因此把两个
  // 视图的展开状态都提升到 ToolGroup 级，边界切换不再吞掉用户展开。
  // 用 Record 保存每条 thinking 的用户显式开合（默认态之外），天然支持
  // 多条思考同时展开 —— 点开历史思考不会挤掉正在流式自动展开的思考。
  // 折叠默认值（详细过程档：摘要默认展开、完成时不播收拢动画）。
  const { toolSummaryOpen, settleCollapse } = useFoldDefaults();
  // 「默认值 + 用户覆盖」：null = 没点过（跟随档位），true/false = 用户显式选择。
  const [summaryUserOpen, setSummaryUserOpen] = useState<boolean | null>(null);
  const summaryOpen = summaryUserOpen ?? toolSummaryOpen;
  const containsHighlight = highlightId != null && entries.some((e) => e.id === highlightId);
  useEffect(() => {
    if (containsHighlight && !windowOpen) {
      setSummaryUserOpen(true);
      setCollapsing(false);
    }
  }, [containsHighlight, windowOpen, highlightNonce]);
  const [thinkOverrides, setThinkOverrides] = useState<Record<string, boolean>>({});
  const setThinkOverride = (id: string, open: boolean): void => {
    setThinkOverrides((prev) => (prev[id] === open ? prev : { ...prev, [id]: open }));
  };
  // 运行期 true→false 的单次阻尼收拢：顶栏立即换成可交互摘要，旧预览窗
  // 220ms 收起后卸载。冷启动/历史首屏（prev=false）不播动画。
  const [collapsing, setCollapsing] = useState(false);

  // 组从展开收拢为摘要的那一刻，若用户正展开着任意一条思考，直接落定到
  // 打开摘要，让正在阅读的正文连续可见（不播放自动收拢、不先闪一帧折叠）。
  // useLayoutEffect 与本次渲染同帧修正。
  const prevWindowOpen = useRef(windowOpen);
  useLayoutEffect(() => {
    const wasOpen = prevWindowOpen.current;
    prevWindowOpen.current = windowOpen;
    if (!wasOpen || windowOpen) return;
    // 手动阅读现场（任一思考被手动展开 / 命中定位高亮）：直接落定，不播自动收拢。
    if (containsHighlight || Object.values(thinkOverrides).some(Boolean)) {
      setSummaryUserOpen(true);
      return;
    }
    // 用户此前已展开摘要：保持（不写覆盖、不播动画）。
    if (summaryUserOpen === true) return;
    // 详细过程档：不播 220ms 阻尼收拢，摘要按默认值落定展开（不出现 DampedCollapse）；
    // 已显式收起过的摘要仍听用户的（`summaryUserOpen === false` 落到这里也只是不播动画）。
    if (!settleCollapse) return;
    setCollapsing(true);
  }, [windowOpen]); // 只在开合翻转时判定；手动/命中状态取翻转当帧快照
  useEffect(() => {
    if (!collapsing) return;
    const id = setTimeout(() => setCollapsing(false), 220);
    return () => clearTimeout(id);
  }, [collapsing]);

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
        thinkOverrides={thinkOverrides}
        onThinkOverride={setThinkOverride}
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
        onOpenChange={setSummaryUserOpen}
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
