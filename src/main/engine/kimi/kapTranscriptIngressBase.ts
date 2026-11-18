/**
 * kapTranscriptIngressBase —— KAP Conversation v1 & feed frames（kimi-code 2.6.0+）
 * → 既有内部事件词汇的唯一翻译基类。
 *
 * 边界：
 *  · 只 `emit` 既有 onEvent 词汇，绝不发 EngineEvent、绝不 import electron / 渲染层；
 *  · 每个 agent 的权威实体状态在 `KapTranscriptStore`（`turns` / `tasks` / `agentFeed`），
 *    本层只维护「状态 → 事件」的单调投影水位与去重集；
 *  · `system` 回合（compaction / fork_boundary）不触发 `turn.started`/`turn.ended`；
 *  · `user_message(placement='steer')` 与主线 `turn.step.completed` 驱动 steer 边界。
 */
import type { GoalInfo } from '@shared/types';
import { RetryKernelController, type CanonicalFrame, type RetryKernelProfile } from '../ir';

import { type KapAuditSummary, type KapLeafLogger } from './kapCommon';
import { kapRecord, parseKapJsonValue } from './dialect/wireParse';
import { isKapToolInteractionResolved } from './kimiWireDecoder';
import type {
  KapConvAgentState,
  KapStoredTurn,
  KapTranscriptStoreLike,
} from './kapTranscriptStore';
import type {
  ConversationAgentRef,
  ConversationItem,
  ConversationNoticeFrame,
  ConversationRetryState,
  ConversationStepSummary,
  ConversationToolCallItem,
  ConversationTurn,
  ConversationTurnHeader,
  ConversationWsFrame,
  KapAgentFeedFrame,
  KapFeedFrame,
  KapGoalFeedFrame,
  KapTodoFeedFrame,
  StepUsage,
  TranscriptTask as CanonicalTask,
} from './kapTranscriptTypes';

export type Json = Record<string, unknown>;

export type {
  KapAuditSummary,
  KapConvAgentState,
  KapLeafLogger,
  KapStoredTurn,
  KapTranscriptStoreLike,
  StepUsage,
};

/** 对兼容夹具保留 `TranscriptAgentState` / `KapAgentState` / `TranscriptTask` 别名。 */
export type KapAgentState = KapConvAgentState;
export type TranscriptTask = Partial<Omit<CanonicalTask, 'taskId' | 'kind' | 'state'>> & {
  taskId: string;
  kind: CanonicalTask['kind'];
  state: CanonicalTask['state'];
};

export interface TranscriptRetry {
  failedAttempt?: number;
  nextAttempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  errorName?: string;
  errorMessage?: string;
  statusCode?: number;
}

export interface KapSubagentPolicyPort {
  mapTaskTerminal(
    state: TranscriptTask['state'],
  ): 'subagent.completed' | 'subagent.failed' | 'subagent.cancelled' | undefined;
  titleForSubagent?(input: {
    name?: string;
    description?: string;
    swarmIndex?: number;
    tower?: boolean;
  }): string;
}

export interface KapTranscriptIngressDeps {
  emit(type: string, payload: Record<string, unknown>): void;
  notice(text: string): void;
  audit(kind: string, summary: KapAuditSummary): void;
  sessionId(): string;
  resolveInteraction(interactionId: string): void;
  log: KapLeafLogger;
  bindTranscriptTurn(
    agentId: string,
    wireTurnId: string,
    triggerPromptId?: string,
    turnOrdinal?: number,
  ): number;
  attachedAt(): number;
  requestResync(agentId: string, reason: 'turns-failed' | 'resync'): void;
  store: KapTranscriptStoreLike;
  policy?: KapSubagentPolicyPort;
  l?: (zh: string, en: string) => string;
  now?: () => number;
  /** 新发现 live 子代理 agent_id 时通知宿主增量发 `subscribe`。 */
  onChildAgentDiscovered?(agentId: string): void;
  /** 本地前台回合判据：idle/reconnect 差分不得误收前台 active 回合。 */
  isForegroundTurn?(localTurn: number): boolean;
  retryProfile?: RetryKernelProfile;
}

const DEFAULT_KIMI_RETRY_PROFILE: RetryKernelProfile = {
  ownership: 'engine-frames',
  maxEngineAttempts: 5,
  supportsCancelRetry: false,
  retryableStopReasons: ['error'],
  emitsRetryFrames: true,
  noticeMode: 'first-per-chain',
  settleOpenOnTurnEnd: false,
  defaultMaxAttempts: 5,
};

// ------------------------------------------------------------------ 常量

export const MAIN_AGENT_ID = 'main';
export const SUBAGENT_SPAWN_GRACE_MS = 750;
export const IDLE_SETTLE_GRACE_MS = 2_000;
export const RESYNC_THROTTLE_MS = 30_000;
export const RESYNC_MAX_ATTEMPTS = 2;
export const BUFFER_MAX_ENTRIES = 2_000;
export const BUFFER_MAX_BYTES = 2 * 1024 * 1024;

export const TERMINAL_TASK_STATES = new Set<TranscriptTask['state']>([
  'completed',
  'failed',
  'timed_out',
  'killed',
  'lost',
]);

// --------------------------------------------------------------- 纯工具

export function strOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function idOf(value: unknown): string | undefined {
  if (typeof value === 'string' && value !== '') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

export function numOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function isoMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

export function lastLine(text: string): string {
  const parts = text.split(/\r?\n/);
  return parts[parts.length - 1] ?? text;
}

function stringifyFull(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function safeJsonKey(value: unknown): string {
  try {
    return JSON.stringify(value) ?? '';
  } catch {
    return '';
  }
}

/** 兼容 camelCase（内部/2.5）与 snake_case（2.6 Conversation v1）。 */
export function normalizeStepUsage(value: unknown): StepUsage | undefined {
  const raw = kapRecord(value);
  if (!raw) return undefined;
  return {
    inputOther: Math.max(0, numOf(raw.inputOther ?? raw.input_other) ?? 0),
    inputCacheRead: Math.max(0, numOf(raw.inputCacheRead ?? raw.input_cache_read) ?? 0),
    inputCacheCreation: Math.max(0, numOf(raw.inputCacheCreation ?? raw.input_cache_creation) ?? 0),
    output: Math.max(0, numOf(raw.output) ?? 0),
  };
}

function sumUsage(usage: StepUsage): number {
  return usage.inputOther + usage.inputCacheRead + usage.inputCacheCreation + usage.output;
}

function normalizeGoalStatus(value: unknown, fallback: GoalInfo['status']): GoalInfo['status'] {
  switch (value) {
    case 'active':
    case 'paused':
    case 'blocked':
    case 'usageLimited':
    case 'budgetLimited':
    case 'complete':
      return value;
    default:
      return fallback;
  }
}

/** `/^t(\d+)$/` → 数字；纯数字 → Number；其它 → FNV-1a 31 位正整数。 */
export function engineTurnOrdinal(
  wireTurnId: string,
  audit?: (kind: string, summary: KapAuditSummary) => void,
): number {
  const tagged = /^t(\d+)$/.exec(wireTurnId);
  if (tagged) return Number(tagged[1] ?? 0);
  if (/^\d+$/.test(wireTurnId)) return Number(wireTurnId);
  let hash = 0x811c9dc5;
  for (let i = 0; i < wireTurnId.length; i += 1) {
    hash ^= wireTurnId.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  const positive = (hash & 0x7fffffff) || 1;
  audit?.('turn-id-nonstandard', { id: wireTurnId });
  return positive;
}

export interface MergeGoalInput {
  objective?: string;
  status?: string;
  budgetUsed?: number;
  budgetLimit?: number;
}

/** `goal` 增量合并：objective 变才重置计量；同 objective 保留未报字段与已计时长。 */
export function mergeGoal(
  prev: GoalInfo | null,
  patch: MergeGoalInput | null | undefined,
): GoalInfo | null {
  if (patch === null) return null;
  if (patch === undefined) return prev;
  const objective = typeof patch.objective === 'string' ? patch.objective.trim() : undefined;
  const prevObjective = prev?.objective.trim() ?? '';
  const isNewObjective = objective !== undefined && objective !== '' && objective !== prevObjective;
  if (!prev && !isNewObjective) return prev;
  if (isNewObjective || !prev) {
    if (!objective) return prev;
    return {
      objective,
      status: normalizeGoalStatus(patch.status, 'active'),
      tokensUsed: Math.max(0, numOf(patch.budgetUsed) ?? 0),
      timeUsedSeconds: 0,
      ...(numOf(patch.budgetLimit) === undefined ? {} : { tokenBudget: numOf(patch.budgetLimit) }),
    };
  }
  return {
    ...prev,
    status: normalizeGoalStatus(patch.status, prev.status),
    tokensUsed:
      numOf(patch.budgetUsed) === undefined ? prev.tokensUsed : Math.max(0, numOf(patch.budgetUsed) ?? 0),
    ...(numOf(patch.budgetLimit) === undefined ? {} : { tokenBudget: numOf(patch.budgetLimit) }),
    timeUsedSeconds: prev.timeUsedSeconds,
  };
}

export function goalToLegacySnapshot(goal: GoalInfo | null): Record<string, unknown> | null {
  if (!goal) return null;
  return {
    objective: goal.objective,
    status: goal.status,
    tokensUsed: goal.tokensUsed,
    wallClockMs: Math.max(0, Math.round(goal.timeUsedSeconds * 1000)),
    budget: { tokenBudget: goal.tokenBudget },
  };
}

export type KapRetryPhase = 'waiting' | 'active' | 'recovered' | 'exhausted' | 'cancelled';

export function mapTurnOutcomeToReason(
  outcome: ConversationTurnHeader['outcome'],
): 'completed' | 'cancelled' | 'failed' {
  if (outcome === 'failed') return 'failed';
  if (outcome === 'interrupted') return 'cancelled';
  return 'completed';
}

function collectTurnPromptIds(stored: KapStoredTurn): string[] {
  const ids = new Set<string>(stored.openerPromptIds);
  for (const item of stored.items.values()) {
    if (item.type === 'user_message' && Array.isArray(item.prompt_ids)) {
      for (const pid of item.prompt_ids) {
        if (typeof pid === 'string' && pid) ids.add(pid);
      }
    }
  }
  return [...ids];
}

function retryStepIdOf(turnId: string): string {
  return `${turnId}:retry`;
}

// ------------------------------------------------------------ ingress 状态

interface StartedTurn {
  localTurn: number;
  promptId?: string;
  originKind: string;
  startedAt: number;
}

interface SkeletonTurn {
  wireTurnId: string;
  localTurn: number;
  promptId?: string;
  originKind: string;
}

export interface ParentRef {
  parentToolCallId: string;
  role: 'child' | 'member';
  parentAgentId: string;
  order: number;
  displayName?: string;
}

interface PendingSpawn {
  taskId: string;
  agentId: string;
  dueAt: number;
  task?: TranscriptTask;
}

interface LostTask {
  agentId: string;
  title: string;
  detached: boolean;
  kind: string;
  dueAt: number;
}

interface TaskProjection {
  state: TranscriptTask['state'];
  stateReason?: string;
  spawned: boolean;
  spawnedWithoutRef: boolean;
  registered: boolean;
  title: string;
  detached: boolean;
  kind: string;
  agentId: string;
}

interface BufferedEvent {
  type: string;
  payload: Record<string, unknown>;
  bytes: number;
}

export interface SubagentViewState {
  spawned: boolean;
  terminal: boolean;
  historyLoading: boolean;
  buffer: BufferedEvent[];
  bufferBytes: number;
  overflowAudited: boolean;
  model?: string;
}

export interface AgentProjection {
  startedTurns: Map<string, StartedTurn>;
  endedTurns: Set<string>;
  skeleton?: SkeletonTurn;
  stepUsage: Map<string, StepUsage>;
  frameEmitted: Map<string, string>;
  frameLastText: Map<string, string>;
  toolOpened: Set<string>;
  toolEnriched: Set<string>;
  toolClosed: Set<string>;
  toolProgress: Map<string, string>;
  promptTerminal: Set<string>;
  steerSeen: Set<string>;
  todoKey?: string;
  todoCardId?: string;
  todoCardTurn?: string;
  goal?: GoalInfo | null;
  goalKey?: string;
  modes?: { plan: boolean; swarm: boolean; tower: boolean };
  model?: string;
  permission?: string;
  retryKernel: RetryKernelController;
  turnErrors: Set<string>;
  recentErrors: Set<string>;
  resolvedInteractions: Set<string>;
  parentRefs: Map<string, ParentRef>;
  tasks: Map<string, TaskProjection>;
  registered: Set<string>;
  pendingSpawns: Map<string, PendingSpawn>;
  lostTasks: Map<string, LostTask>;
  idleGraceAt?: number;
  compactionTurns: Set<string>;
  compactionCompletedIds: Set<string>;
  compactionActive: boolean;
}

function newProjection(retryKernel: RetryKernelController): AgentProjection {
  return {
    startedTurns: new Map(),
    endedTurns: new Set(),
    stepUsage: new Map(),
    frameEmitted: new Map(),
    frameLastText: new Map(),
    toolOpened: new Set(),
    toolEnriched: new Set(),
    toolClosed: new Set(),
    toolProgress: new Map(),
    promptTerminal: new Set(),
    steerSeen: new Set(),
    retryKernel,
    turnErrors: new Set(),
    recentErrors: new Set(),
    resolvedInteractions: new Set(),
    parentRefs: new Map(),
    tasks: new Map(),
    registered: new Set(),
    pendingSpawns: new Map(),
    lostTasks: new Map(),
    compactionTurns: new Set(),
    compactionCompletedIds: new Set(),
    compactionActive: false,
  };
}

export const DEFAULT_TERMINAL_EVENT: Record<
  TranscriptTask['state'],
  'subagent.completed' | 'subagent.failed' | 'subagent.cancelled' | undefined
> = {
  running: undefined,
  completed: 'subagent.completed',
  failed: 'subagent.failed',
  timed_out: 'subagent.failed',
  killed: 'subagent.cancelled',
  lost: 'subagent.failed',
};

export interface RetryScheduleInput {
  stepId: string;
  wireTurnId: string;
  retry: TranscriptRetry;
  since?: number;
}

export interface KapSubagentTerminalExtra {
  title: string;
  detached: boolean;
  kind: string;
  resultSummary?: string;
  error?: string;
  usage?: Partial<StepUsage>;
  model?: string;
}

const ZERO_USAGE: StepUsage = {
  inputOther: 0,
  inputCacheRead: 0,
  inputCacheCreation: 0,
  output: 0,
};

// ---------------------------------------------------------------- 主体

export abstract class KapTranscriptIngressBase {
  protected readonly agents = new Map<string, AgentProjection>();
  protected readonly subagents = new Map<string, SubagentViewState>();
  protected readonly seenAgents = new Set<string>();
  protected readonly resyncAt = new Map<string, number>();
  protected readonly resyncAttempts = new Map<string, number>();
  protected readonly resyncStopped = new Set<string>();
  protected readonly nonstandardTurnIds = new Set<string>();
  protected disposed = false;
  protected subscribedAt = 0;

  constructor(protected readonly deps: KapTranscriptIngressDeps) {}

  // ---- task/subagent hooks（由 kapTranscriptIngressTasks 实现）
  protected abstract processTodo(
    agentId: string,
    state: Readonly<KapConvAgentState> | undefined,
    items: ReadonlyArray<{ title?: string; content?: string; status?: string }>,
  ): void;
  protected abstract resolveInteractionOnce(agentId: string, interactionId: string): void;
  protected abstract handleRemovedTurns(agentId: string, removedTurns: KapStoredTurn[]): void;
  protected abstract handleNotice(
    agentId: string,
    level: 'error' | 'warning' | 'info',
    message: string,
    event: Json | undefined,
  ): void;
  protected abstract route(agentId: string, type: string, payload: Record<string, unknown>): void;
  protected abstract scheduleRetry(agentId: string, proj: AgentProjection, input: RetryScheduleInput): void;
  protected abstract startRetry(agentId: string, proj: AgentProjection, stepId: string): void;
  protected abstract recoverRetry(agentId: string, proj: AgentProjection, stepId: string): void;
  protected abstract recoverRetries(agentId: string, wireTurnId: string): void;
  protected abstract cancelRetries(agentId: string, wireTurnId?: string): void;
  protected abstract exhaustRetries(agentId: string, wireTurnId: string): void;
  protected abstract emitPromptTerminal(
    agentId: string,
    promptId: string,
    status: string,
    source: 'prompt' | 'turn',
  ): void;
  protected abstract emitTurnError(agentId: string, wireTurnId: string, turn: ConversationTurnHeader): void;
  protected abstract emitSubagentTerminal(
    agentId: string,
    taskId: string,
    taskAgentId: string,
    state: TranscriptTask['state'],
    extra: KapSubagentTerminalExtra,
  ): void;
  protected abstract settleIdleTurns(agentId: string): void;
  protected abstract hasNonUserLiveTurn(agentId: string): boolean;
  protected abstract flushPendingSpawns(now: number, forceDue: boolean): void;

  // ---------------------------------------------------------------- Conversation v1 入口

  onConversationFrame(frame: ConversationWsFrame): void {
    if (this.disposed) return;
    if (!this.sessionMatches(frame.session_id)) {
      this.audit('transcript-session-mismatch', { kind: frame.type });
      return;
    }
    const agentId = idOf(frame.agent_id);
    if (!agentId) {
      this.audit('transcript-agent-missing', { kind: frame.type });
      return;
    }
    this.seenAgents.add(agentId);
    switch (frame.type) {
      case 'turns':
        this.applyTurnsPage(agentId, Array.isArray(frame.turns) ? frame.turns : [], frame.has_more === true);
        return;
      case 'turns.removed':
        this.onTurnsRemoved(agentId, Array.isArray(frame.turn_ids) ? frame.turn_ids : []);
        return;
      case 'turns.failed':
        this.audit('turns-failed', { agentId, code: String(frame.code), id: frame.msg });
        this.requestResync(agentId, 'turns-failed');
        return;
      case 'turn.started':
        this.onTurnStarted(agentId, frame.turn);
        return;
      case 'turn.ended':
        this.onTurnEnded(agentId, frame.turn);
        return;
      case 'turn.updated':
        this.onTurnUpdated(agentId, frame.turn_id, frame.step, frame.retry, 'retry' in frame, frame.event_created_at);
        return;
      case 'item.started':
      case 'item.ended':
        this.onItem(agentId, frame.turn_id, frame.item);
        return;
      case 'item.updated':
        this.onItemUpdated(agentId, frame.turn_id, frame.item_id, frame.set);
        return;
      case 'item.delta':
        this.onItemDelta(agentId, frame.turn_id, frame.item_id, frame.field, frame.delta);
        return;
      case 'item.removed':
        this.deps.store.applyItemRemoved(agentId, frame.turn_id, frame.item_id);
        return;
      case 'notice':
        this.onNoticeFrame(agentId, frame);
        return;
    }
  }

  onAgentFeedFrame(frame: KapFeedFrame): void {
    if (this.disposed) return;
    if (!this.sessionMatches(frame.session_id)) {
      this.audit('transcript-session-mismatch', { kind: frame.type });
      return;
    }
    const agentId = idOf(frame.agent_id);
    if (!agentId) {
      this.audit('transcript-agent-missing', { kind: frame.type });
      return;
    }
    this.seenAgents.add(agentId);
    switch (frame.type) {
      case 'agent':
        this.projectAgentFeed(agentId, frame);
        return;
      case 'goal':
        this.projectGoalFeed(agentId, frame);
        return;
      case 'todo':
        this.projectTodoFeed(agentId, frame);
        return;
      case 'usage':
        // 上下文水位由 adapter 的 onUsageFrame 专责归一（保留 branchSeedTokens 防清零逻辑）。
        return;
    }
  }

  /** WS `turns` 帧与 REST `/turns` 回补共用同一归一化与幂等投影入口。 */
  applyTurnsPage(agentId: string, turns: ConversationTurn[], _hasMore: boolean): void {
    if (this.disposed) return;
    this.seenAgents.add(agentId);
    const res = this.deps.store.applyTurnsPage(agentId, turns, _hasMore);
    this.resyncAttempts.delete(agentId);
    if (res.removedTurns.length > 0) this.handleRemovedTurns(agentId, res.removedTurns);
    const proj = this.projection(agentId);
    const state = this.deps.store.stateOf(agentId);
    for (const stored of res.turns) {
      this.projectTurnFromPage(agentId, proj, state, stored, res.wasSeeded);
    }
    this.deps.log.debug('kap turns page applied', {
      agentId,
      count: res.turns.length,
      phase: res.wasSeeded ? 'live' : 'seed',
    });
  }

  turnFloorFor(agentId: string): number | undefined {
    const s = this.deps.store.stateOf(agentId);
    return s && s.seedMaxOrdinal >= 0 ? s.seedMaxOrdinal : undefined;
  }

  knownAgents(): string[] {
    return [...new Set([...this.deps.store.allAgents(), ...this.agents.keys()])];
  }

  onSubscribed(): void {
    if (this.disposed) return;
    this.subscribedAt = this.deps.attachedAt();
    this.resyncAt.clear();
    this.resyncAttempts.clear();
    this.resyncStopped.clear();
    this.deps.log.debug('kap transcript subscribed', { count: this.knownAgents().length });
  }

  onTick(now: number): void {
    if (this.disposed) return;
    this.flushPendingSpawns(now, false);
    for (const [agentId, proj] of this.agents) {
      for (const [taskId, lost] of [...proj.lostTasks]) {
        if (lost.dueAt > now) continue;
        proj.lostTasks.delete(taskId);
        const registered = proj.tasks.get(taskId)?.registered === true;
        if (lost.kind === 'subagent' && this.subagentView(lost.agentId).spawned) {
          this.emitSubagentTerminal(agentId, taskId, lost.agentId, 'lost', {
            title: lost.title,
            detached: lost.detached,
            kind: lost.kind,
          });
        }
        if (registered) {
          proj.registered.delete(taskId);
          this.emit('background.task.terminated', {
            info: {
              taskId,
              kind: lost.kind === 'subagent' ? 'agent' : lost.kind,
              agentId: lost.agentId,
              description: lost.title,
              detached: lost.detached,
              status: 'lost',
            },
          });
        }
        const prevTask = proj.tasks.get(taskId);
        if (prevTask) proj.tasks.set(taskId, { ...prevTask, state: 'lost', registered: false });
      }
      if (proj.idleGraceAt !== undefined && proj.idleGraceAt <= now) {
        proj.idleGraceAt = undefined;
        this.settleIdleTurns(agentId);
      }
    }
  }

  resetAll(): void {
    for (const agentId of [...this.agents.keys()]) this.cancelRetries(agentId);
    this.agents.clear();
    this.subagents.clear();
    this.seenAgents.clear();
    this.resyncAt.clear();
    this.resyncAttempts.clear();
    this.resyncStopped.clear();
    this.nonstandardTurnIds.clear();
    this.subscribedAt = 0;
    this.deps.store.reset();
  }

  dispose(): void {
    if (this.disposed) return;
    this.resetAll();
    this.disposed = true;
  }

  hasSeen(agentId: string): boolean {
    return this.seenAgents.has(agentId) || this.deps.store.stateOf(agentId) !== undefined;
  }

  // ---------------------------------------------------------------- 单帧处理

  protected onTurnStarted(agentId: string, header: ConversationTurnHeader): void {
    const stored = this.deps.store.applyTurnHeader(agentId, header);
    if (header.kind === 'system') {
      this.projection(agentId).compactionTurns.add(header.turn_id);
      return;
    }
    if (header.status !== 'running') return;
    this.beginTurnStored(agentId, stored);
  }

  protected onTurnEnded(agentId: string, header: ConversationTurnHeader): void {
    const stored = this.deps.store.applyTurnHeader(agentId, header);
    if (header.kind === 'system') {
      this.projection(agentId).compactionTurns.add(header.turn_id);
      return;
    }
    this.endTurnStored(agentId, stored);
  }

  protected onTurnUpdated(
    agentId: string,
    turnId: string,
    step: ConversationStepSummary | undefined,
    retry: ConversationRetryState | undefined,
    hasRetryKey: boolean,
    eventCreatedAt?: string,
  ): void {
    const stored = this.deps.store.applyTurnUpdated(agentId, turnId, step, retry, hasRetryKey);
    if (!stored || stored.header.kind === 'system') return;
    const state = this.deps.store.stateOf(agentId);
    if (this.isReplayTurn(agentId, state, turnId)) return;
    this.ensureStarted(agentId, turnId);
    const proj = this.projection(agentId);
    const rStepId = retryStepIdOf(turnId);
    if (retry) {
      this.scheduleRetry(agentId, proj, {
        stepId: rStepId,
        wireTurnId: turnId,
        retry: {
          failedAttempt: retry.attempt,
          nextAttempt: retry.next_attempt,
          maxAttempts: retry.max_attempts,
          delayMs: retry.delay_ms,
          errorName: retry.error.name,
          errorMessage: retry.error.message,
          statusCode: retry.error.status_code,
        },
        since: isoMs(eventCreatedAt),
      });
    } else if (proj.retryKernel.getByStep(rStepId)) {
      this.startRetry(agentId, proj, rStepId);
    }
    if (step) {
      this.emitStepUsage(agentId, proj, turnId, step);
      if (step.outcome === 'completed' && proj.retryKernel.getByStep(rStepId)) {
        this.recoverRetry(agentId, proj, rStepId);
      }
    }
  }

  protected onItem(agentId: string, turnId: string, item: ConversationItem): void {
    const stored = this.deps.store.applyItem(agentId, turnId, item);
    if (!stored) return;
    const proj = this.projection(agentId);
    const state = this.deps.store.stateOf(agentId);
    this.projectItem(agentId, proj, state, stored, item);
  }

  protected onItemUpdated(
    agentId: string,
    turnId: string,
    itemId: string,
    set: Partial<Omit<ConversationToolCallItem, 'type' | 'item_id'>>,
  ): void {
    const updated = this.deps.store.applyItemUpdated(agentId, turnId, itemId, set);
    const state = this.deps.store.stateOf(agentId);
    const stored = state?.turns.get(turnId);
    if (!updated || !stored) return;
    this.projectItem(agentId, this.projection(agentId), state, stored, updated);
  }

  protected onItemDelta(
    agentId: string,
    turnId: string,
    itemId: string,
    field: 'text' | 'input_text' | 'output',
    delta: string,
  ): void {
    if (!delta) return;
    const applied = this.deps.store.applyItemDelta(agentId, turnId, itemId, field, delta);
    const state = this.deps.store.stateOf(agentId);
    const stored = state?.turns.get(turnId);
    if (!applied || !stored) return;
    this.projectItem(agentId, this.projection(agentId), state, stored, applied.item);
  }

  protected onTurnsRemoved(agentId: string, turnIds: readonly string[]): void {
    const removed = this.deps.store.applyTurnsRemoved(agentId, turnIds);
    if (removed.length > 0) this.handleRemovedTurns(agentId, removed);
  }

  protected onNoticeFrame(agentId: string, frame: ConversationNoticeFrame): void {
    const proj = this.projection(agentId);
    if (agentId === MAIN_AGENT_ID && frame.code === 'compaction.cancelled') {
      proj.compactionActive = false;
      this.emit('compaction.cancelled', {});
      return;
    }
    if (agentId === MAIN_AGENT_ID && frame.code === 'compaction.blocked') {
      proj.compactionActive = false;
      this.emit('compaction.blocked', {});
      return;
    }
    const message =
      frame.detail && frame.title && frame.detail !== frame.title
        ? `${frame.title}: ${frame.detail}`
        : frame.title || frame.detail || '';
    this.handleNotice(agentId, frame.level, message, {
      ...(frame.code === undefined ? {} : { code: frame.code }),
    });
  }

  // ---------------------------------------------------------------- `turns` 整页投影

  protected projectTurnFromPage(
    agentId: string,
    proj: AgentProjection,
    state: Readonly<KapConvAgentState> | undefined,
    stored: KapStoredTurn,
    wasSeeded: boolean,
  ): void {
    const turnId = stored.header.turn_id;
    const liveTurnOrReconnect = stored.header.status === 'running' || wasSeeded;
    this.scanToolMetadata(agentId, stored, liveTurnOrReconnect);

    if (stored.header.kind === 'system') {
      proj.compactionTurns.add(turnId);
      for (const itemId of stored.itemOrder) {
        const item = stored.items.get(itemId);
        if (!item) continue;
        if (!wasSeeded) {
          if (item.type === 'system' && item.kind === 'compaction' && item.status === 'ended') {
            proj.compactionCompletedIds.add(item.item_id);
          }
        } else {
          this.projectSystemItem(agentId, proj, item);
        }
      }
      return;
    }

    if (!wasSeeded) {
      this.seedColdTurn(agentId, proj, stored);
      return;
    }

    const tracked = proj.startedTurns.has(turnId) || proj.skeleton?.wireTurnId === turnId;
    if (stored.header.status === 'ended' && !tracked) {
      this.seedColdTurn(agentId, proj, stored);
      return;
    }
    if (!tracked && stored.header.status === 'running') this.beginTurnStored(agentId, stored);
    this.projectTurnSteps(agentId, proj, stored);
    for (const itemId of stored.itemOrder) {
      const item = stored.items.get(itemId);
      if (item) this.projectItem(agentId, proj, state, stored, item);
    }
    if (stored.header.status === 'ended') this.endTurnStored(agentId, stored);
  }

  private seedColdTurn(agentId: string, proj: AgentProjection, stored: KapStoredTurn): void {
    const turnId = stored.header.turn_id;
    const startedAt = isoMs(stored.header.started_at);
    const endedAt = isoMs(stored.header.ended_at);
    if (stored.header.status === 'ended') {
      proj.endedTurns.add(turnId);
      this.seedTurnItemsSilent(proj, stored);
      // 本会话期间刚结束的短子代理：WS 订阅首帧即 ended 时仍须补记 token 用量。
      const liveChildAfterAttach =
        agentId !== MAIN_AGENT_ID &&
        ((endedAt !== undefined && endedAt >= this.deps.attachedAt()) ||
          (startedAt !== undefined && startedAt >= this.deps.attachedAt()));
      if (liveChildAfterAttach) this.projectTurnSteps(agentId, proj, stored);
      else this.seedTurnStepsSilent(proj, stored);
      for (const pid of collectTurnPromptIds(stored)) {
        this.emitPromptTerminal(agentId, pid, mapTurnOutcomeToReason(stored.header.outcome), 'turn');
      }
      return;
    }
    // cold running turn：若早于 attachedAt 或尚无助手输出，先悬停 skeleton，待首个 live 帧触发 turn.started。
    const hasAssistantWork =
      stored.itemOrder.some((id) => stored.items.get(id)?.type !== 'user_message') ||
      stored.header.steps.length > 0;
    const beforeAttach = startedAt !== undefined && startedAt < this.deps.attachedAt();
    if (beforeAttach || !hasAssistantWork || agentId !== MAIN_AGENT_ID) {
      if (!proj.startedTurns.has(turnId) && !proj.skeleton) {
        proj.skeleton = {
          wireTurnId: turnId,
          localTurn: this.deps.bindTranscriptTurn(
            agentId,
            turnId,
            stored.openerPromptIds[0],
            stored.header.ordinal,
          ),
          ...(stored.openerPromptIds[0] === undefined ? {} : { promptId: stored.openerPromptIds[0] }),
          originKind: beforeAttach ? 'background' : 'user',
        };
      }
      this.seedTurnItemsSilent(proj, stored);
      const liveChild =
        agentId !== MAIN_AGENT_ID && (startedAt === undefined || startedAt >= this.deps.attachedAt());
      if (liveChild) this.projectTurnSteps(agentId, proj, stored);
      else this.seedTurnStepsSilent(proj, stored);
      return;
    }
    this.beginTurnStored(agentId, stored);
    this.projectTurnSteps(agentId, proj, stored);
    const state = this.deps.store.stateOf(agentId);
    for (const itemId of stored.itemOrder) {
      const item = stored.items.get(itemId);
      if (item) this.projectItem(agentId, proj, state, stored, item);
    }
  }

  private seedTurnItemsSilent(proj: AgentProjection, stored: KapStoredTurn): void {
    for (const itemId of stored.itemOrder) {
      const item = stored.items.get(itemId);
      if (!item) continue;
      if (item.type === 'assistant_message' || item.type === 'reasoning') {
        if (item.text) {
          proj.frameEmitted.set(item.item_id, item.text);
          proj.frameLastText.set(item.item_id, item.text);
        }
      } else if (item.type === 'tool_call') {
        proj.toolOpened.add(item.item_id);
        if (item.input != null || item.display !== undefined) proj.toolEnriched.add(item.item_id);
        if (item.status === 'ended') proj.toolClosed.add(item.item_id);
      } else if (item.type === 'user_message' && item.placement === 'steer') {
        proj.steerSeen.add(item.item_id);
      } else if (item.type === 'system' && item.kind === 'compaction' && item.status === 'ended') {
        proj.compactionCompletedIds.add(item.item_id);
      }
    }
  }

  private seedTurnStepsSilent(proj: AgentProjection, stored: KapStoredTurn): void {
    for (const step of stored.header.steps) {
      const usage = normalizeStepUsage(step.usage);
      if (!usage) continue;
      proj.stepUsage.set(`${stored.header.turn_id}:step:${step.index}`, usage);
    }
  }

  private scanToolMetadata(agentId: string, stored: KapStoredTurn, discoverChild: boolean): void {
    for (const itemId of stored.itemOrder) {
      const item = stored.items.get(itemId);
      if (!item || item.type !== 'tool_call') continue;
      if (Array.isArray(item.agent_refs) && item.agent_refs.length > 0) {
        this.recordToolAgentRefs(agentId, item.item_id, item.agent_refs, kapRecord(item.display), discoverChild);
      }
      if (item.interaction_id && isKapToolInteractionResolved(item)) {
        this.resolveInteractionOnce(agentId, item.interaction_id);
      }
    }
  }

  // ---------------------------------------------------------------- 回合 / step / item 投影

  protected beginTurnStored(agentId: string, stored: KapStoredTurn): void {
    const header = stored.header;
    const wireTurnId = header.turn_id;
    if (header.kind === 'system') {
      this.projection(agentId).compactionTurns.add(wireTurnId);
      return;
    }
    if (header.status !== 'running') return;
    const proj = this.projection(agentId);
    const promptId = stored.openerPromptIds[0];
    const started = proj.startedTurns.get(wireTurnId);
    if (started) {
      if (!started.promptId && promptId) {
        started.promptId = promptId;
        this.deps.bindTranscriptTurn(agentId, wireTurnId, promptId, header.ordinal);
      }
      return;
    }
    if (proj.skeleton?.wireTurnId === wireTurnId) return;
    const startedAt = isoMs(header.started_at);
    if (startedAt !== undefined && startedAt < this.deps.attachedAt() && !proj.skeleton) {
      proj.skeleton = {
        wireTurnId,
        localTurn: this.deps.bindTranscriptTurn(agentId, wireTurnId, promptId, header.ordinal),
        ...(promptId === undefined ? {} : { promptId }),
        originKind: 'background',
      };
      return;
    }
    this.ensureStarted(agentId, wireTurnId, promptId, 'user');
  }

  protected endTurnStored(agentId: string, stored: KapStoredTurn): void {
    const header = stored.header;
    const wireTurnId = header.turn_id;
    if (header.kind === 'system' || header.status !== 'ended') return;
    const proj = this.projection(agentId);
    if (proj.endedTurns.has(wireTurnId)) return;
    const started = proj.startedTurns.get(wireTurnId);
    const skeleton = proj.skeleton?.wireTurnId === wireTurnId ? proj.skeleton : undefined;
    const reason = mapTurnOutcomeToReason(header.outcome);
    if (agentId === MAIN_AGENT_ID) {
      if (reason === 'completed') this.recoverRetries(agentId, wireTurnId);
      else if (reason === 'cancelled') this.cancelRetries(agentId, wireTurnId);
      else this.exhaustRetries(agentId, wireTurnId);
      if (started) {
        const endedAtMs = isoMs(header.ended_at);
        const startedAtMs = isoMs(header.started_at);
        const durationMs =
          numOf(header.duration_ms) ??
          (endedAtMs !== undefined && startedAtMs !== undefined
            ? Math.max(0, endedAtMs - startedAtMs)
            : undefined);
        this.emit('turn.ended', {
          agentId,
          turnId: this.ordinal(agentId, wireTurnId),
          localTurn: started.localTurn,
          reason,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(header.error?.message === undefined ? {} : { error: header.error.message }),
        });
        if (header.error || header.end_reason === 'filtered' || header.end_reason === 'blocked') {
          this.emitTurnError(agentId, wireTurnId, header);
        }
      }
      for (const pid of collectTurnPromptIds(stored)) {
        this.emitPromptTerminal(agentId, pid, reason, 'turn');
      }
    }
    proj.endedTurns.add(wireTurnId);
    proj.startedTurns.delete(wireTurnId);
    if (skeleton) proj.skeleton = undefined;
  }

  protected ensureStarted(
    agentId: string,
    wireTurnId: string,
    promptId?: string,
    originKind = 'user',
  ): number {
    const proj = this.projection(agentId);
    const existing = proj.startedTurns.get(wireTurnId);
    if (existing) return existing.localTurn;
    const stored = this.deps.store.stateOf(agentId)?.turns.get(wireTurnId);
    const header = stored?.header;
    const turnOrdinal = header?.ordinal;
    const resolvedPromptId = promptId ?? stored?.openerPromptIds[0];
    if (header?.kind === 'system') {
      return proj.skeleton?.wireTurnId === wireTurnId
        ? proj.skeleton.localTurn
        : this.deps.bindTranscriptTurn(agentId, wireTurnId, resolvedPromptId, turnOrdinal);
    }
    if (header && header.status === 'ended') {
      return proj.skeleton?.wireTurnId === wireTurnId
        ? proj.skeleton.localTurn
        : this.deps.bindTranscriptTurn(agentId, wireTurnId, resolvedPromptId, turnOrdinal);
    }
    const skeleton = proj.skeleton?.wireTurnId === wireTurnId ? proj.skeleton : undefined;
    const localTurn = skeleton
      ? skeleton.localTurn
      : this.deps.bindTranscriptTurn(agentId, wireTurnId, resolvedPromptId, turnOrdinal);
    proj.startedTurns.set(wireTurnId, {
      localTurn,
      promptId: resolvedPromptId ?? skeleton?.promptId,
      originKind,
      startedAt: this.now(),
    });
    if (skeleton) proj.skeleton = undefined;
    if (agentId === MAIN_AGENT_ID) {
      this.emit('turn.started', {
        agentId,
        turnId: this.ordinal(agentId, wireTurnId),
        localTurn,
        ...(resolvedPromptId ? { promptId: resolvedPromptId } : {}),
      });
    }
    return localTurn;
  }

  protected projectTurnSteps(agentId: string, proj: AgentProjection, stored: KapStoredTurn): void {
    for (const step of stored.header.steps) {
      this.emitStepUsage(agentId, proj, stored.header.turn_id, step);
    }
  }

  protected emitStepUsage(
    agentId: string,
    proj: AgentProjection,
    turnId: string,
    step: ConversationStepSummary,
  ): void {
    const usage = normalizeStepUsage(step.usage) ?? ZERO_USAGE;
    const stepKey = `${turnId}:step:${step.index}`;
    const prev = proj.stepUsage.get(stepKey);
    const engineTurnId = this.ordinal(agentId, turnId);
    if (!prev) {
      const total = sumUsage(usage);
      if (total === 0) {
        // main 仍需通知 step 级 steer 边界；calls:0 避免计入空 usage。
        if (agentId === MAIN_AGENT_ID) {
          proj.stepUsage.set(stepKey, usage);
          this.route(agentId, 'turn.step.completed', { agentId, turnId: engineTurnId, usage: ZERO_USAGE, calls: 0 });
        }
        return;
      }
      proj.stepUsage.set(stepKey, usage);
      this.route(agentId, 'turn.step.completed', { agentId, turnId: engineTurnId, usage: { ...usage }, calls: 1 });
      return;
    }
    const delta: StepUsage = {
      inputOther: Math.max(0, usage.inputOther - prev.inputOther),
      inputCacheRead: Math.max(0, usage.inputCacheRead - prev.inputCacheRead),
      inputCacheCreation: Math.max(0, usage.inputCacheCreation - prev.inputCacheCreation),
      output: Math.max(0, usage.output - prev.output),
    };
    proj.stepUsage.set(stepKey, {
      inputOther: Math.max(prev.inputOther, usage.inputOther),
      inputCacheRead: Math.max(prev.inputCacheRead, usage.inputCacheRead),
      inputCacheCreation: Math.max(prev.inputCacheCreation, usage.inputCacheCreation),
      output: Math.max(prev.output, usage.output),
    });
    if (sumUsage(delta) === 0) return;
    this.route(agentId, 'turn.step.completed', { agentId, turnId: engineTurnId, usage: delta, calls: 0 });
  }

  protected projectItem(
    agentId: string,
    proj: AgentProjection,
    state: Readonly<KapConvAgentState> | undefined,
    stored: KapStoredTurn,
    item: ConversationItem,
  ): void {
    const turnId = stored.header.turn_id;
    if (item.type === 'system') {
      this.projectSystemItem(agentId, proj, item);
      return;
    }
    if (stored.header.kind === 'system' || this.isReplayTurn(agentId, state, turnId)) return;

    if (item.type === 'user_message') {
      this.projectUserItem(agentId, proj, stored, item);
      return;
    }
    if (item.type === 'notification') return;

    this.ensureStarted(agentId, turnId);
    const rStepId = retryStepIdOf(turnId);
    if (proj.retryKernel.getByStep(rStepId)) this.startRetry(agentId, proj, rStepId);

    if (item.type === 'assistant_message' || item.type === 'reasoning') {
      this.projectTextItem(agentId, turnId, proj, item);
      return;
    }
    if (item.type === 'tool_call') {
      this.projectToolCallItem(agentId, proj, turnId, item);
    }
  }

  private projectUserItem(
    agentId: string,
    proj: AgentProjection,
    stored: KapStoredTurn,
    item: Extract<ConversationItem, { type: 'user_message' }>,
  ): void {
    if (item.placement === 'opener') {
      const started = proj.startedTurns.get(stored.header.turn_id);
      const originKind = strOf(kapRecord(item.origin)?.kind);
      if (started && originKind) started.originKind = originKind;
      if (Array.isArray(item.prompt_ids) && item.prompt_ids[0] && started && !started.promptId) {
        started.promptId = item.prompt_ids[0];
        this.deps.bindTranscriptTurn(agentId, stored.header.turn_id, item.prompt_ids[0], stored.header.ordinal);
      }
      return;
    }
    if (item.placement === 'steer' && agentId === MAIN_AGENT_ID && !proj.steerSeen.has(item.item_id)) {
      proj.steerSeen.add(item.item_id);
      this.ensureStarted(agentId, stored.header.turn_id);
      this.emit('prompt.steered', {
        agentId,
        itemId: item.item_id,
        promptIds: item.prompt_ids,
      });
    }
  }

  private projectSystemItem(agentId: string, proj: AgentProjection, item: ConversationItem): void {
    if (item.type !== 'system' || item.kind !== 'compaction' || agentId !== MAIN_AGENT_ID) return;
    if (item.status === 'running') {
      if (!proj.compactionActive && !this.hasLiveTurn(agentId)) {
        proj.compactionActive = true;
        this.emit('compaction.started', {});
      }
      return;
    }
    proj.compactionActive = false;
    if (proj.compactionCompletedIds.has(item.item_id)) return;
    proj.compactionCompletedIds.add(item.item_id);
    this.emit('compaction.completed', {
      result: {
        tokensBefore: numOf(item.tokens_before) ?? 0,
        tokensAfter: numOf(item.tokens_after) ?? 0,
      },
    });
  }

  private projectTextItem(
    agentId: string,
    turnId: string,
    proj: AgentProjection,
    item: Extract<ConversationItem, { type: 'assistant_message' | 'reasoning' }>,
  ): void {
    const committed = item.text ?? '';
    if (committed === '') return;
    const emitted = proj.frameEmitted.get(item.item_id) ?? '';
    if (committed === emitted) return;
    if (committed.startsWith(emitted)) {
      const delta = committed.slice(emitted.length);
      if (delta) {
        proj.frameEmitted.set(item.item_id, committed);
        proj.frameLastText.set(item.item_id, committed);
        this.route(agentId, item.type === 'reasoning' ? 'thinking.delta' : 'assistant.delta', {
          agentId,
          turnId: this.ordinal(agentId, turnId),
          delta,
        });
      }
      return;
    }
    if (emitted.startsWith(committed) || proj.frameLastText.get(item.item_id) !== committed) {
      proj.frameLastText.set(item.item_id, committed);
      this.audit('transcript-frame-rewrite', {
        agentId,
        id: item.item_id,
        expected: emitted.length,
        got: committed.length,
      });
    }
  }

  private projectToolCallItem(
    agentId: string,
    proj: AgentProjection,
    turnId: string,
    item: ConversationToolCallItem,
  ): void {
    const toolCallId = item.item_id;
    if (!toolCallId || proj.toolClosed.has(toolCallId)) return;
    const display = kapRecord(item.display);
    const displayKind = strOf(display?.kind);
    if (item.name === 'TodoList' || displayKind === 'todo_list') return;

    if (item.interaction_id && isKapToolInteractionResolved(item)) {
      this.resolveInteractionOnce(agentId, item.interaction_id);
    }
    const hadRefs = Array.isArray(item.agent_refs) && item.agent_refs.length > 0;
    if (hadRefs) this.recordToolAgentRefs(agentId, toolCallId, item.agent_refs!, display, true);

    const engineTurnId = this.ordinal(agentId, turnId);
    const terminal = item.status === 'ended';
    const hasStructuredStart = item.input != null || display !== undefined;
    if (
      (!terminal || hasStructuredStart) &&
      (!proj.toolOpened.has(toolCallId) || (hasStructuredStart && !proj.toolEnriched.has(toolCallId)))
    ) {
      proj.toolOpened.add(toolCallId);
      if (hasStructuredStart) proj.toolEnriched.add(toolCallId);
      const args = this.toolArgs(item);
      this.route(agentId, 'tool.call.started', {
        agentId,
        turnId: engineTurnId,
        toolCallId,
        name: item.name,
        ...(args.args === undefined ? {} : { args: args.args }),
        ...(item.display === undefined ? {} : { display: item.display }),
        ...(args.description === undefined ? {} : { description: args.description }),
        ...(item.task_id === undefined ? {} : { task_id: item.task_id }),
      });
    }
    if (hadRefs) this.flushPendingSpawns(this.now(), false);

    const rawProgress =
      strOf(item.note) ??
      strOf(kapRecord(item.fields)?.progress) ??
      strOf(kapRecord(item.fields)?.text) ??
      (!terminal ? strOf(item.output) : undefined);
    const progressLine = rawProgress ? lastLine(rawProgress) : '';
    if (progressLine && proj.toolProgress.get(toolCallId) !== progressLine) {
      proj.toolProgress.set(toolCallId, progressLine);
      this.route(agentId, 'tool.progress', {
        agentId,
        turnId: engineTurnId,
        toolCallId,
        update: { text: progressLine },
      });
    }
    if (terminal && !proj.toolClosed.has(toolCallId)) {
      proj.toolClosed.add(toolCallId);
      const output = stringifyFull(item.output ?? item.error);
      this.route(agentId, 'tool.result', {
        agentId,
        turnId: engineTurnId,
        toolCallId,
        name: item.name,
        ...(output === undefined ? {} : { output }),
        isError: item.outcome === 'failed' || item.outcome === 'interrupted' || Boolean(item.error),
        ...(item.task_id === undefined ? {} : { task_id: item.task_id }),
      });
    }
  }

  private recordToolAgentRefs(
    agentId: string,
    toolCallId: string,
    refs: readonly ConversationAgentRef[],
    display: Json | undefined,
    discoverChild: boolean,
  ): void {
    const proj = this.projection(agentId);
    for (let i = 0; i < refs.length; i += 1) {
      const ref = refs[i];
      const refAgentId = ref ? idOf(ref.agent_id) : undefined;
      if (!ref || !refAgentId) continue;
      if (discoverChild) this.deps.onChildAgentDiscovered?.(refAgentId);
      if (proj.parentRefs.has(refAgentId)) continue;
      if (this.subagentView(refAgentId).spawned && this.hasSpawnedWithoutRef(refAgentId)) {
        this.audit('subagent-late-ref', { agentId: refAgentId });
      }
      proj.parentRefs.set(refAgentId, {
        parentToolCallId: toolCallId,
        role: ref.role === 'member' ? 'member' : 'child',
        parentAgentId: agentId,
        order: ref.swarm_index ?? i,
        displayName: strOf(display?.agent_name),
      });
    }
  }

  // ---------------------------------------------------------------- Feed 投影

  private projectAgentFeed(agentId: string, frame: KapAgentFeedFrame): void {
    const { next } = this.deps.store.applyAgentFeed(agentId, frame);
    if (agentId !== MAIN_AGENT_ID) {
      this.noteSubagentModel(agentId, next.model);
      return;
    }
    const proj = this.projection(agentId);
    const nextModes = {
      plan: next.plan_mode === true,
      swarm: next.swarm_mode === true,
      tower: next.tower_mode === true,
    };
    const prevModes = proj.modes ?? { plan: false, swarm: false, tower: false };
    const status: Json = { agentId };
    if (nextModes.plan !== prevModes.plan) status.planMode = nextModes.plan;
    if (nextModes.swarm !== prevModes.swarm) status.swarmMode = nextModes.swarm;
    if (nextModes.tower !== prevModes.tower) status.towerMode = nextModes.tower;
    proj.modes = nextModes;
    if (next.model && next.model !== proj.model) {
      proj.model = next.model;
      status.model = next.model;
    }
    if (next.permission_mode && next.permission_mode !== proj.permission) {
      proj.permission = next.permission_mode;
      status.permission = next.permission_mode;
    }
    if (Object.keys(status).length > 1) this.emit('agent.status.updated', status);

    if (next.compacting && !proj.compactionActive) {
      if (!this.hasLiveTurn(agentId)) {
        proj.compactionActive = true;
        this.emit('compaction.started', {});
      }
    } else if (!next.compacting && proj.compactionActive) {
      proj.compactionActive = false;
    }

    if (next.status === 'running') {
      proj.idleGraceAt = undefined;
    } else if (next.status === 'idle') {
      if (this.hasNonUserLiveTurn(agentId)) proj.idleGraceAt = this.now() + IDLE_SETTLE_GRACE_MS;
    }
  }

  private projectGoalFeed(agentId: string, frame: KapGoalFeedFrame): void {
    if (agentId !== MAIN_AGENT_ID) return;
    const proj = this.projection(agentId);
    if (!frame.goal) {
      if (proj.goal !== undefined && proj.goal !== null) {
        proj.goal = null;
        proj.goalKey = 'null';
        this.emit('goal.updated', { snapshot: null });
      }
      return;
    }
    const merged = mergeGoal(proj.goal ?? null, {
      objective: frame.goal.objective,
      status: frame.goal.status,
      budgetUsed: frame.goal.tokens_used,
    });
    if (merged && numOf(frame.goal.wall_clock_ms) !== undefined) {
      merged.timeUsedSeconds = Math.max(0, Math.round(frame.goal.wall_clock_ms / 1000));
    }
    proj.goal = merged;
    this.emitGoalIfChanged(proj, merged);
  }

  private projectTodoFeed(agentId: string, frame: KapTodoFeedFrame): void {
    const items = Array.isArray(frame.items) ? frame.items : [];
    this.processTodo(agentId, this.deps.store.stateOf(agentId), items);
  }

  protected emitGoalIfChanged(proj: AgentProjection, goal: GoalInfo | null): void {
    const snapshot = goalToLegacySnapshot(goal);
    const key = safeJsonKey(snapshot);
    if (key === proj.goalKey) return;
    proj.goalKey = key;
    this.emit('goal.updated', { snapshot });
  }

  // -------------------------------------------------------------- 位置/辅助

  protected noteSubagentModel(agentId: string, model: string | undefined): void {
    if (agentId === MAIN_AGENT_ID || model === undefined || model === '') return;
    const view = this.subagentView(agentId);
    if (view.model === model) return;
    view.model = model;
    if (!view.spawned || view.terminal) return;
    this.route(agentId, 'subagent.model.updated', { subagentId: agentId, model });
  }

  protected isReplayTurn(
    agentId: string,
    state: Readonly<KapConvAgentState> | undefined,
    wireTurnId: string,
  ): boolean {
    if (!state) return false;
    const turn = state.turns.get(wireTurnId);
    if (!turn || turn.header.status !== 'ended') return false;
    const proj = this.projection(agentId);
    return !proj.startedTurns.has(wireTurnId);
  }

  protected latestTurnWire(state: Readonly<KapConvAgentState> | undefined, proj: AgentProjection): string {
    let latest = proj.skeleton?.wireTurnId ?? '';
    for (const [wireTurnId, started] of proj.startedTurns) {
      if (started.localTurn >= (proj.startedTurns.get(latest)?.localTurn ?? -1)) latest = wireTurnId;
    }
    if (!latest && state) {
      for (const entry of state.turns.values()) {
        if (entry.header.status === 'running') return entry.header.turn_id;
        latest = entry.header.turn_id;
      }
    }
    return latest;
  }

  public ordinal(agentId: string, wireTurnId: string): number {
    const fromStore = this.deps.store.turnOrdinal(agentId, wireTurnId);
    if (fromStore !== undefined && Number.isFinite(fromStore)) return fromStore;
    const first = !this.nonstandardTurnIds.has(wireTurnId);
    if (first) this.nonstandardTurnIds.add(wireTurnId);
    return engineTurnOrdinal(
      wireTurnId,
      first ? (kind, summary) => this.audit(kind, { agentId, ...summary }) : undefined,
    );
  }

  protected hasLiveTurn(agentId: string): boolean {
    const proj = this.projection(agentId);
    return proj.startedTurns.size > 0 || proj.skeleton !== undefined;
  }

  protected toolArgs(item: ConversationToolCallItem): { args?: unknown; description?: string } {
    if (item.input !== undefined && item.input !== null) return { args: item.input };
    if (item.input_text) {
      try {
        return { args: parseKapJsonValue(item.input_text) };
      } catch {
        return { description: item.input_text };
      }
    }
    return {};
  }

  protected requestResync(agentId: string, reason: 'turns-failed' | 'resync'): void {
    if (this.resyncStopped.has(agentId)) return;
    const now = this.now();
    const last = this.resyncAt.get(agentId);
    if (last !== undefined && now - last < RESYNC_THROTTLE_MS) return;
    const attempts = (this.resyncAttempts.get(agentId) ?? 0) + 1;
    if (attempts > RESYNC_MAX_ATTEMPTS) {
      this.resyncStopped.add(agentId);
      this.audit('transcript-resync-exhausted', { agentId, count: attempts });
      this.deps.notice(
        this.l(
          '转录同步连续失败，已停止自动重试（重连后恢复）',
          'Transcript catch-up failed twice; automatic resync stopped until reconnect',
        ),
      );
      return;
    }
    this.resyncAttempts.set(agentId, attempts);
    this.resyncAt.set(agentId, now);
    this.audit('transcript-resync', { agentId, count: attempts });
    this.deps.requestResync(agentId, reason);
  }

  protected hasSpawnedWithoutRef(agentId: string): boolean {
    for (const proj of this.agents.values()) {
      for (const task of proj.tasks.values()) {
        if (task.agentId === agentId && task.spawnedWithoutRef) return true;
      }
    }
    return false;
  }

  protected subagentView(agentId: string): SubagentViewState {
    let view = this.subagents.get(agentId);
    if (!view) {
      view = {
        spawned: false,
        terminal: false,
        historyLoading: false,
        buffer: [],
        bufferBytes: 0,
        overflowAudited: false,
      };
      this.subagents.set(agentId, view);
    }
    return view;
  }

  protected projection(agentId: string): AgentProjection {
    let proj = this.agents.get(agentId);
    if (!proj) {
      const retryKernel = new RetryKernelController(
        this.deps.retryProfile ?? DEFAULT_KIMI_RETRY_PROFILE,
        (frame) => this.handleRetryKernelFrame(frame),
        { clock: { now: () => this.now() } },
      );
      proj = newProjection(retryKernel);
      this.agents.set(agentId, proj);
    }
    return proj;
  }

  protected abstract handleRetryKernelFrame(frame: CanonicalFrame): void;

  protected sessionMatches(sessionId: string | undefined): boolean {
    return sessionId !== undefined && sessionId === this.deps.sessionId();
  }

  protected emit(type: string, payload: Record<string, unknown>): void {
    if (this.disposed) return;
    this.deps.emit(type, payload);
  }

  protected audit(kind: string, summary: KapAuditSummary): void {
    this.deps.audit(kind, summary);
  }

  protected l(zh: string, en: string): string {
    return this.deps.l ? this.deps.l(zh, en) : zh;
  }

  protected now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }
}
