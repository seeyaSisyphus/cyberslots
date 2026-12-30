import type { EngineId, GoalInfo, PermissionMode, RaceResultPayload, SessionMeta, SlashCommandInfo, UnifiedMessage } from '@shared/types';
import type { GoalClock } from '@shared/goalDuration';
import type { RetryChain } from '../lifecycle/retryChain';
import type { TurnOutputDurationTracker } from '../outputDuration';
import type { RuntimeWireRecorder } from '../runtimeWire/recorder';
import { InFlightTurnTracker } from './inFlightTurnTracker';
import type { EngineHandoverReceipt, LiveSession, TurnErrorEntry } from './sessionTypes';

/** 回合在跑/待审批期间暂存的赛马完结被动结果卡载荷（按 raceId 合并，在回合边界紧随 turn_end 落盘）。 */
export interface PendingRaceDoneEntry {
  raceId: string;
  prompt: string;
  delivery: Omit<RaceResultPayload, 'raceId' | 'prompt'>;
  lang?: 'zh' | 'en';
  /** 持久化成功后再回调盖章 `deliveredReceiptKey`。 */
  onPersisted?: () => void;
}

/** Tier 2 顺风车消费在途结算台账（独立于 seedPreserve/seedErroredTurns，覆盖全部失败/中止终态）。 */
export interface RaceHandoffTurnSettlementEntry {
  handoffRefs: Array<{
    raceId: string;
    handoffId: string;
    revision: number;
  }>;
  commandId?: string;
  userMessageId?: string;
}

export interface BgNoticeEntry {
  names: string[];
  count: number;
  timer: ReturnType<typeof setTimeout>;
}

export interface RuntimeSnapEntry {
  models?: { current: string; available: string[] };
  thinking?: { current: string; available: string[]; model?: string };
  modes?: { current: PermissionMode; available: PermissionMode[]; planMode: boolean };
  commands?: SlashCommandInfo[];
}

export interface SessionStateBags {
  readonly sessions: Map<string, LiveSession>;
  /** forkToEngine 同键在途 promise —— 双击/超时重试只汇合到同一次切换。 */
  readonly forkEngineInflight: Map<string, Promise<SessionMeta>>;
  /** 切引擎交接的瞬时回执（键 = fork 产物会话 id；随种子消费/会话删除/退出清理）。 */
  readonly handoverReceipts: Map<string, EngineHandoverReceipt>;
  /** 运行期 wire 采集器（键 = sessionId）。 */
  readonly runtimeWireRecorders: Map<string, RuntimeWireRecorder>;
  /** 各会话活跃 goal 状态（goal.update 事件维护）。 */
  readonly goalStatus: Map<string, GoalInfo['status']>;
  /** 各会话 goal 的计时台账（活跃耗时，暂停/中断不计入）。 */
  readonly goalClocks: Map<string, GoalClock>;
  readonly goalDispatchInFlight: Set<string>;
  /** Goal 完成公告暂存（回合在跑时挂起，turn.ended 后补插）。 */
  readonly pendingGoalDoneMsg: Map<string, UnifiedMessage>;
  /** 赛马完结被动结果卡暂存（宿主运行/待审批时按 raceId 合并挂起，回合边界紧随 turn_end 落盘后再盖回执）。 */
  readonly pendingRaceDoneMsgs: Map<string, Map<string, PendingRaceDoneEntry>>;
  /** Exit ① 宿主接管原子单飞租约（sessionId → leaseToken，纯内存不落盘）。 */
  readonly hostHandoffLease: Map<string, string>;
  /** Tier 2 顺风车消费在途回合结算台账（独立于 seedPreserve/seedErroredTurns）。 */
  readonly raceHandoffTurnSettlement: Map<string, RaceHandoffTurnSettlementEntry>;
  /** 后台任务完成公告合并窗。 */
  readonly bgNoticeBuf: Map<string, BgNoticeEntry>;
  readonly closingSessions: Set<string>;
  readonly closingInFlight: Map<string, Promise<void>>;
  readonly recoveredChangeSessions: Set<string>;
  /** 主进程侧「当前回合助手正文」缓冲。 */
  readonly turnText: Map<string, string>;
  /** 分块累加缓冲：流式 delta 只追加分片，结算时再 join，避免 O(n²) 复制。 */
  readonly turnTextChunks: Map<string, string[]>;
  /** 流式末尾有界窗口：只用于提取 60 字实时摘要，避免每拍扫描/split 全文。 */
  readonly turnTextTail: Map<string, string>;
  /** 实时摘要算子按会话节流时间戳（150ms 窗口）。 */
  readonly liveSnippetAt: Map<string, number>;
  readonly turnOpen: Set<string>;
  /** 每会话 LLM 输出流耗时跟踪器。 */
  readonly turnOutputDuration: Map<string, TurnOutputDurationTracker>;
  /** 懒重置标记：新回合开始时不立刻清空上回合产物，等真正产出新内容再清。 */
  readonly turnFresh: Set<string>;
  /** 回合内「工具前正文」暂存。 */
  readonly turnFallback: Map<string, string>;
  /** 本回合计划文档全文（plan.document 通道，权威）。 */
  readonly turnPlanDoc: Map<string, string>;
  /** 会话实时运行摘要。 */
  readonly liveSnippets: Map<string, string>;
  /** 每会话在途的「回合末改动扫描」链。 */
  readonly scanSettle: Map<string, Promise<void>>;
  /** 当前适配器代的 turnId 偏移：会话全局回合号 = base + 适配器局部号。 */
  readonly turnIdBase: Map<string, number>;
  /** 本进程已发出的最大会话全局回合号。 */
  readonly maxSessionTurnId: Map<string, number>;
  /** 「未入账后台用量」冲账的单调时间戳水位。 */
  readonly bgFlushTs: Map<string, number>;
  /** 完成语义延迟登记。 */
  readonly deferredCompletion: Set<string>;
  /** 路径 B 的静默窗复核定时器。 */
  readonly deferredRealizeTimers: Map<string, ReturnType<typeof setTimeout>>;
  /** 显式 cancelSteer 在途去重台账。 */
  readonly steerCancelInFlight: Map<string, { forwarded: boolean; refs: number }>;
  /** 已被 undo 移除的提问 id。 */
  readonly retiredPromptMarks: Map<string, Set<string>>;
  /** 正在执行回退事务的会话。 */
  readonly undoingSessions: Set<string>;
  /** 远程控制 runtime 快照。 */
  readonly runtimeSnaps: Map<string, RuntimeSnapEntry>;
  /** modes.update 折叠前的 planMode 暂存。 */
  readonly foldPrevPlanMode: Map<string, boolean>;
  /** 在途兜底记账（多槽追踪）。 */
  readonly inFlightTurn: InFlightTurnTracker;
  /** 每会话最近一次 error 事件。 */
  readonly turnError: Map<string, TurnErrorEntry>;
  /** 每会话进行中的回合级自动重试链。 */
  readonly retryChains: Map<string, RetryChain>;
  /** 重试协调器自己发出的 prompt 标记。 */
  readonly retryPromptMarkers: Map<string, string>;
  /** 挂起后尚未死透的 dispose。 */
  readonly adapterDisposals: Map<string, Promise<void>>;
  /** 最近一次 usage.update 的 {used,size} 快照。 */
  readonly lastUsageSnapshot: Map<string, { used: number; size: number }>;
  /** usageSnapshotFor 的种子记忆化。 */
  readonly usageSeedCache: Map<string, { stamp: string; stampB?: string; used: number | undefined }>;
  /** 合流裁剪预检按消息版本记忆化。 */
  readonly rehomeTrimCache: Map<string, { signature: string; value: boolean }>;
  /** 本回合带着种子发出、尚未判定是否保留。 */
  readonly seedPreserve: Set<string>;
  /** 失败判定结果（供 promptInner 重播兜底）。 */
  readonly seedErroredTurns: Set<string>;
  /** 在途的补种 promise。 */
  readonly seedInflight: Map<string, Promise<unknown>>;
  readonly subagentApplyPending: Map<EngineId, Set<string>>;
  /** 适配器自管重启的子代理待生效会话（如 Claude `subagents.update(applied:false/true)`，不进挂起队列）。 */
  readonly adapterSubagentApplyPending: Map<EngineId, Set<string>>;
  /** 适配器自管子代理挂起键（`${engine}\0${sessionId}` -> 最新 pending key），拦截旧请求 ACK 误清。 */
  readonly adapterSubagentApplyKeys?: Map<string, string>;
  readonly sharedSubagentApplyPending: Set<EngineId>;
  readonly subagentEvidence: Map<EngineId, 'ack' | 'assumed'>;
  readonly dispatchingCount: Map<string, number>;
  readonly worktreeOpsBusy: Set<string>;
  readonly pendingDispatchAborts: Map<string, Set<AbortController>>;
  readonly pendingDispatchMeta: Map<AbortController, { userMessageId?: string; kind: 'prompt' | 'steer' | 'goal' }>;
  readonly userStopPending: Set<string>;
  readonly userStopPendingOpenTurn: Set<string>;
  readonly compactingSessions: Set<string>;
}

/** 构造 SessionManager 全量运行时易变状态集合容器。 */
export function createSessionManagerState(
  runtimeWireRecorders: Map<string, RuntimeWireRecorder> = new Map(),
): SessionStateBags {
  return {
    sessions: new Map(),
    forkEngineInflight: new Map(),
    handoverReceipts: new Map(),
    runtimeWireRecorders,
    goalStatus: new Map(),
    goalClocks: new Map(),
    goalDispatchInFlight: new Set(),
    pendingGoalDoneMsg: new Map(),
    pendingRaceDoneMsgs: new Map(),
    hostHandoffLease: new Map(),
    raceHandoffTurnSettlement: new Map(),
    bgNoticeBuf: new Map(),
    closingSessions: new Set(),
    closingInFlight: new Map(),
    recoveredChangeSessions: new Set(),
    turnText: new Map(),
    turnTextChunks: new Map(),
    turnTextTail: new Map(),
    liveSnippetAt: new Map(),
    turnOpen: new Set(),
    turnOutputDuration: new Map(),
    turnFresh: new Set(),
    turnFallback: new Map(),
    turnPlanDoc: new Map(),
    liveSnippets: new Map(),
    scanSettle: new Map(),
    turnIdBase: new Map(),
    maxSessionTurnId: new Map(),
    bgFlushTs: new Map(),
    deferredCompletion: new Set(),
    deferredRealizeTimers: new Map(),
    steerCancelInFlight: new Map(),
    retiredPromptMarks: new Map(),
    undoingSessions: new Set(),
    runtimeSnaps: new Map(),
    foldPrevPlanMode: new Map(),
    inFlightTurn: new InFlightTurnTracker(),
    turnError: new Map(),
    retryChains: new Map(),
    retryPromptMarkers: new Map(),
    adapterDisposals: new Map(),
    lastUsageSnapshot: new Map(),
    usageSeedCache: new Map(),
    rehomeTrimCache: new Map(),
    seedPreserve: new Set(),
    seedErroredTurns: new Set(),
    seedInflight: new Map(),
    subagentApplyPending: new Map(),
    adapterSubagentApplyPending: new Map(),
    adapterSubagentApplyKeys: new Map(),
    sharedSubagentApplyPending: new Set(),
    subagentEvidence: new Map(),
    dispatchingCount: new Map(),
    worktreeOpsBusy: new Set(),
    pendingDispatchAborts: new Map(),
    pendingDispatchMeta: new Map(),
    userStopPending: new Set(),
    userStopPendingOpenTurn: new Set(),
    compactingSessions: new Set(),
  };
}
