/**
 * kapTranscriptIngress —— KAP transcript（v2）→ 既有内部事件词汇的唯一翻译层。
 *
 * 边界（spec §4.2/§7.3）：
 *  · 只 `emit` 既有 onEvent 词汇，绝不发 EngineEvent、绝不 import electron / 渲染层；
 *  · 每个 agent 的权威实体状态在 `KapTranscriptStore`，本层只负责「状态 → 事件」与
 *    「已下发多少」的投影去重（append offset / frame 全文 / step 累计 usage 都靠它防重）；
 *  · 子代理过程流按 `agent_id` 路由，spawn 前/历史补种期进入有界缓冲，绝不让 live 先于历史；
 *  · `interaction.upsert` 只收卡（resolveInteraction），pending 出卡只归扁平 interaction 帧。
 */
import type { GoalInfo } from '@shared/types';

export type Json = Record<string, unknown>;

import { asRecord, type KapAuditSummary, type KapLeafLogger } from './kapCommon';
import type {
  StepUsage,
  TranscriptAgentStatus as CanonicalAgentStatus,
  TranscriptAttachment as CanonicalAttachment,
  TranscriptMarker as CanonicalMarker,
  TranscriptTaskRef as CanonicalTaskRef,
  TranscriptTodo as CanonicalTodo,
  TranscriptGoal as CanonicalGoal,
  TranscriptInteraction as CanonicalInteraction,
  TranscriptMeta as CanonicalMeta,
  TranscriptNoticeFrame as CanonicalNoticeFrame,
  TranscriptPrompt as CanonicalPrompt,
  TranscriptSnapshot as CanonicalSnapshot,
  TranscriptStep as CanonicalStep,
  TranscriptTask as CanonicalTask,
  TranscriptTextFrame as CanonicalTextFrame,
  TranscriptThinkingFrame as CanonicalThinkingFrame,
  TranscriptToolFrame as CanonicalToolFrame,
  TranscriptTurn as CanonicalTurn,
} from './kapTranscriptTypes';

export type { KapAuditSummary, KapLeafLogger, StepUsage };

// 公开 DTO 全部从 canonical wire 类型派生：wire 允许缺字段（防御式解析），
// 因此用 Partial + 必填判别键，避免第二套字段清单。内部投影仍按同一字段读取。

type FrameFields = Partial<Omit<CanonicalTextFrame, 'kind'>> &
  Partial<Omit<CanonicalThinkingFrame, 'kind'>> &
  Partial<Omit<CanonicalToolFrame, 'kind'>> &
  Partial<Omit<CanonicalNoticeFrame, 'kind'>>;

export type TranscriptFrame = FrameFields & {
  kind: 'text' | 'thinking' | 'tool' | 'notice';
  frameId: string;
};

export type TranscriptTurn = Partial<Omit<CanonicalTurn, 'startedAt' | 'endedAt' | 'kind'>> & {
  kind?: 'turn';
  turnId: string;
  state: CanonicalTurn['state'];
  startedAt?: string | number;
  endedAt?: string | number;
};

export type TranscriptStep = Partial<Omit<CanonicalStep, 'kind' | 'usage' | 'retry'>> & {
  kind?: 'step';
  stepId: string;
  turnId: string;
  state: CanonicalStep['state'];
  usage?: Partial<StepUsage>;
  retry?: TranscriptRetry;
};

export type TranscriptTask = Partial<Omit<CanonicalTask, 'taskId' | 'kind' | 'state'>> & {
  taskId: string;
  kind: CanonicalTask['kind'];
  state: CanonicalTask['state'];
};

export type TranscriptPrompt = Partial<Omit<CanonicalPrompt, 'promptId' | 'status'>> & {
  promptId: string;
  status?: string;
  /** 真实 wire 无该键；兼容旧 REST/测试形状。 */
  turnId?: string | number;
};

export type TranscriptInteraction = Partial<Omit<CanonicalInteraction, 'interactionId'>> & {
  interactionId?: string;
  id?: string;
  kind?: 'approval' | 'question';
  status?: string;
};

export type TranscriptMeta = {
  goal?: Partial<CanonicalGoal> | null;
  modes?: { plan?: unknown; swarm?: unknown; tower?: unknown };
  agent?: Partial<Omit<CanonicalAgentStatus, 'phase'>> & { phase?: unknown };
  activity?: CanonicalMeta['activity'];
};

export type TranscriptSnapshot = Partial<
  Omit<CanonicalSnapshot, 'items' | 'tasks' | 'interactions' | 'attachments' | 'todos' | 'prompts' | 'meta'>
> & {
  items?: unknown[];
  tasks?: TranscriptTask[];
  interactions?: TranscriptInteraction[];
  attachments?: TranscriptAttachment[];
  todos?: TranscriptTodo[];
  prompts?: TranscriptPrompt[];
  markers?: TranscriptMarker[];
  taskRefs?: TranscriptTaskRef[];
  meta?: TranscriptMeta;
  has_more_older?: boolean;
};

export type TranscriptOp = { op: string } & Record<string, unknown>;

export type TranscriptTodo = Partial<CanonicalTodo>;
export type TranscriptMarker = Partial<CanonicalMarker> & { markerId: string; marker: string };
export type TranscriptTaskRef = Partial<CanonicalTaskRef>;
export type TranscriptAttachment = Partial<CanonicalAttachment>;

export interface TranscriptRetry {
  failedAttempt?: number;
  nextAttempt?: number;
  maxAttempts?: number;
  delayMs?: number;
  errorName?: string;
  errorMessage?: string;
  statusCode?: number;
}

export interface TranscriptResetPayload {
  type?: string;
  agent_id?: string;
  agentId?: string;
  snapshot?: TranscriptSnapshot;
  has_more_older?: boolean;
  hasMoreOlder?: boolean;
  seq?: number;
}

export interface TranscriptOpsPayload {
  type?: string;
  agent_id?: string;
  agentId?: string;
  ops?: TranscriptOp[];
  seq?: number;
}

export interface TranscriptResetFrame {
  type?: 'transcript.reset';
  session_id?: string;
  sessionId?: string;
  payload: TranscriptResetPayload;
}

export interface TranscriptOpsFrame {
  type?: 'transcript.ops';
  session_id?: string;
  sessionId?: string;
  payload: TranscriptOpsPayload;
}

// ------------------------------------------------------------- store 端口
// 与 spec §4.1 的公开面一致；`seq` 传 NaN 表示 payload.seq 缺失 —— store 仍应逐条
// 应用 op，但不得推进 watermark / 触发 gap（§4.11）。

export interface KapFrameState {
  frame: TranscriptFrame;
  committedText: string;
  emittedChars?: number;
  role?: 'assistant' | 'user';
  toolStarted?: boolean;
  toolTerminal?: boolean;
  lastProgressLine?: string;
  lastOutput?: string;
}

export interface KapTurnEntry {
  header: TranscriptTurn;
  localTurn?: number;
  startedEmitted?: boolean;
  endedEmitted?: boolean;
}

export interface KapStepEntry {
  header: TranscriptStep;
  usageSeen?: Partial<StepUsage>;
  usageEmitted?: boolean;
  retrySeen?: string;
}

export interface KapAgentState {
  agentId: string;
  seeded: boolean;
  watermark: number;
  lastSeen: number;
  gapStreak?: number;
  turns: ReadonlyMap<string, KapTurnEntry>;
  steps: ReadonlyMap<string, KapStepEntry>;
  frames: ReadonlyMap<string, KapFrameState>;
  tasks: ReadonlyMap<string, TranscriptTask>;
  prompts: ReadonlyMap<string, TranscriptPrompt>;
  interactions: ReadonlyMap<string, TranscriptInteraction>;
  attachments?: ReadonlyMap<string, TranscriptAttachment>;
  todos: ReadonlyMap<string, TranscriptTodo>;
  markers: ReadonlyMap<string, TranscriptMarker>;
  taskRefs?: ReadonlyMap<string, TranscriptTaskRef>;
  meta: TranscriptMeta;
  phase?: unknown;
  activity?: 'idle' | 'turn' | 'disposing' | 'unknown';
}

export interface KapApplyResult {
  applied: number;
  gap?: { expected: number; got: number };
  resetInOps?: TranscriptSnapshot;
  changed: ReadonlySet<string>;
}

export interface KapTranscriptStoreLike {
  applyReset(agentId: string, snapshot: unknown, seq: number): KapApplyResult;
  applyOps(agentId: string, ops: unknown[], seq: number): KapApplyResult;
  stateOf(agentId: string): Readonly<KapAgentState> | undefined;
  watermarkOf(agentId: string): number | undefined;
  watermarks(): Record<string, number>;
  resetAll(): void;
  removeAgent(agentId: string): void;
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
  bindTranscriptTurn(agentId: string, wireTurnId: string, triggerPromptId?: string): number;
  attachedAt(): number;
  requestResync(agentId: string, reason: 'seq-gap' | 'catchup-incomplete'): void;
  /** 真实装配传 `new KapTranscriptStore()`；测试传同公开面的 fake。 */
  store: KapTranscriptStoreLike;
  /** 依赖模块落盘前的注入点；缺省只对 task 终态做协议直映射。 */
  policy?: KapSubagentPolicyPort;
  /** 可选本地化钩子（缺省中文），与适配器 L() 同形。 */
  l?: (zh: string, en: string) => string;
  /** 可选时钟（缺省 Date.now）；测试注入以验证 30s/2s 窗口。 */
  now?: () => number;
  /** 可选：reset 快照对账宿主本地 pending 卡（扁平 interaction 帧建立）。 */
  syncLocalInteractions?(agentId: string, presentIds: string[]): void;
  /** 可选：本地前台回合判据（reset 差分不得误收 active 回合）。 */
  isForegroundTurn?(localTurn: number): boolean;
}

// ------------------------------------------------------------------ 常量

export const MAIN_AGENT_ID = 'main';
export const SUBAGENT_SPAWN_GRACE_MS = 750;
export const IDLE_SETTLE_GRACE_MS = 2_000;
export const RESYNC_THROTTLE_MS = 30_000;
export const RESYNC_MAX_ATTEMPTS = 2;
export const BUFFER_MAX_ENTRIES = 2_000;
export const BUFFER_MAX_BYTES = 2 * 1024 * 1024;

export const KNOWN_MARKERS = new Set([
  'compaction',
  'notice',
  'goal',
  'plan.revision',
  'skill',
  'cron.fired',
  'hook',
  'undo',
  'interruption',
]);

const TERMINAL_TURN_STATES = new Set<TranscriptTurn['state']>(['completed', 'failed', 'cancelled']);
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

/** wire 的 startedAt/endedAt 是 ISO 字符串；数字仅作旧测试锚点兼容。 */
export function isoMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : undefined;
  }
  return undefined;
}

function finiteOrUndefined(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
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

export function normalizeStepUsage(value: unknown): StepUsage | undefined {
  const raw = asRecord(value);
  if (!raw) return undefined;
  return {
    inputOther: Math.max(0, numOf(raw.inputOther) ?? 0),
    inputCacheRead: Math.max(0, numOf(raw.inputCacheRead) ?? 0),
    inputCacheCreation: Math.max(0, numOf(raw.inputCacheCreation) ?? 0),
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

/** `/^t(\d+)$/` → 数字；纯数字 → Number；其它 → FNV-1a 31 位正整数（可见且稳定）。 */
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

/**
 * `meta.goal` 与 marker goal 共用的合并：objective 变才重置计量；同 objective 下
 * 缺失的 tokens/time/budget 一律保留（`timeUsedSeconds` 只能由 `/goal` 的 wallClockMs 更新）。
 */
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
    // wallClockMs 不来自 meta.goal：同 objective 的合并绝不把已计时清零。
    timeUsedSeconds: prev.timeUsedSeconds,
  };
}

/** 转回既有 `emitGoal` 读取的 raw 形（wallClockMs 是秒 → 毫秒的唯一出口）。 */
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

export type KapRetryPhase = 'scheduled' | 'started' | 'recovered' | 'exhausted' | 'cancelled';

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

export interface RetryChain {
  retryId: string;
  stepId: string;
  wireTurnId: string;
  attempt: number;
  maxAttempts?: number;
  delayMs?: number;
  message?: string;
  source?: 'client' | 'engine' | 'provider';
  phase: KapRetryPhase;
  emitted: Set<KapRetryPhase>;
}

interface BufferedEvent {
  type: string;
  payload: Record<string, unknown>;
  bytes: number;
}

/** 子代理视图生命周期按 **child agentId** 记账（task 实体在父 agent 的 store 里）。 */
export interface SubagentViewState {
  spawned: boolean;
  terminal: boolean;
  historyLoading: boolean;
  buffer: BufferedEvent[];
  bufferBytes: number;
  overflowAudited: boolean;
  /** 子代理自身 `meta.agent.model`（或 task.model）—— 开卡前先到则随 spawned 带出，开卡后到则补发更新。 */
  model?: string;
}

export interface AgentProjection {
  startedTurns: Map<string, StartedTurn>;
  endedTurns: Set<string>;
  skeleton?: SkeletonTurn;
  stepUsage: Map<string, StepUsage>;
  stepStates: Map<string, string>;
  frameEmitted: Map<string, string>;
  frameLastText: Map<string, string>;
  toolOpened: Set<string>;
  /** 已收到正式 started 的结构化入参（input/display）并补全卡片的调用。 */
  toolEnriched: Set<string>;
  toolClosed: Set<string>;
  toolProgress: Map<string, string>;
  promptTerminal: Set<string>;
  markerSeen: Set<string>;
  todoKey?: string;
  todoCardId?: string;
  todoCardTurn?: string;
  goal?: GoalInfo | null;
  goalKey?: string;
  modes?: { plan: boolean; swarm: boolean; tower: boolean };
  model?: string;
  permission?: string;
  context?: { used?: number; size?: number };
  phaseKey?: string;
  lastPhaseKind?: string;
  retries: Map<string, RetryChain>;
  retryByStep: Map<string, string>;
  retryNotices: Set<string>;
  turnErrors: Set<string>;
  recentErrors: Set<string>;
  interactions: Map<string, string>;
  resolvedInteractions: Set<string>;
  parentRefs: Map<string, ParentRef>;
  tasks: Map<string, TaskProjection>;
  registered: Set<string>;
  pendingSpawns: Map<string, PendingSpawn>;
  lostTasks: Map<string, LostTask>;
  /** reset 前本地非用户 live turn：2s 内无对应 transcript 实体则收尾（B7）。 */
  resetSettles: Map<string, { localTurn: number; originKind: string; dueAt: number }>;
  resetCompactionDue?: number;
  idleGraceAt?: number;
  appendGapStreak: number;
  compactionTurns: Set<string>;
  compactionActive: boolean;
}

function newProjection(): AgentProjection {
  return {
    startedTurns: new Map(),
    endedTurns: new Set(),
    stepUsage: new Map(),
    stepStates: new Map(),
    frameEmitted: new Map(),
    frameLastText: new Map(),
    toolOpened: new Set(),
    toolEnriched: new Set(),
    toolClosed: new Set(),
    toolProgress: new Map(),
    promptTerminal: new Set(),
    markerSeen: new Set(),
    retries: new Map(),
    retryByStep: new Map(),
    retryNotices: new Set(),
    turnErrors: new Set(),
    recentErrors: new Set(),
    interactions: new Map(),
    resolvedInteractions: new Set(),
    parentRefs: new Map(),
    tasks: new Map(),
    registered: new Set(),
    pendingSpawns: new Map(),
    lostTasks: new Map(),
    resetSettles: new Map(),
    appendGapStreak: 0,
    compactionTurns: new Set(),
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

// ---------------------------------------------------------------- 主体

export abstract class KapTranscriptIngressBase {
  protected readonly agents = new Map<string, AgentProjection>();
  protected readonly subagents = new Map<string, SubagentViewState>();
  protected readonly seenAgents = new Set<string>();
  protected readonly resyncAt = new Map<string, number>();
  protected readonly resyncAttempts = new Map<string, number>();
  protected readonly resyncStopped = new Set<string>();
  protected readonly nonstandardTurnIds = new Set<string>();
  protected readonly unknownMarkerKinds = new Set<string>();
  protected disposed = false;
  protected subscribedAt = 0;

  constructor(protected readonly deps: KapTranscriptIngressDeps) {}

  // ---- task/subagent hooks（由 kapTranscriptIngressTasks 实现；状态只此一份）
  protected abstract seed(agentId: string, snapshot: TranscriptSnapshot): void;
  protected abstract processMarker(agentId: string, marker: TranscriptMarker): void;
  protected abstract processPrompt(agentId: string, prompt: TranscriptPrompt): void;
  /** `state` 缺席 = 扁平 task 帧（wire 上无 transcript op 包装，store 里没有该实体）。 */
  protected abstract processTask(
    agentId: string,
    state: Readonly<KapAgentState> | undefined,
    task: TranscriptTask,
  ): void;
  protected abstract processTodo(
    agentId: string,
    state: Readonly<KapAgentState>,
    todo: TranscriptTodo,
  ): void;
  protected abstract processInteraction(
    agentId: string,
    interaction: TranscriptInteraction,
  ): void;
  protected abstract handleRemoved(
    agentId: string,
    state: Readonly<KapAgentState>,
    beforeTurns: Set<string>,
  ): void;
  protected abstract handleNotice(
    agentId: string,
    level: 'error' | 'warning' | 'info',
    message: string,
    event: Json | undefined,
  ): void;
  protected abstract route(
    agentId: string,
    type: string,
    payload: Record<string, unknown>,
  ): void;
  protected abstract observePhaseRetry(
    agentId: string,
    proj: AgentProjection,
    phase: Json | undefined,
  ): void;
  protected abstract scheduleRetry(
    agentId: string,
    proj: AgentProjection,
    input: RetryScheduleInput,
  ): void;
  protected abstract startRetry(agentId: string, proj: AgentProjection, stepId: string): void;
  protected abstract recoverRetry(agentId: string, proj: AgentProjection, stepId: string): void;
  protected abstract recoverRetries(agentId: string, wireTurnId: string): void;
  /** 回合被中止 / 消失 / 投影重建时的重试链结清出口。**必须与 `recoverRetries` 成对**：
   *  只管 `completed` 会让退避窗口点停止后的条目永远停在 waiting，队列被扣死。
   *  `wireTurnId` 缺省 = 该 agent 全部未终结链。 */
  protected abstract cancelRetries(agentId: string, wireTurnId?: string): void;
  protected abstract phaseRetryOwnsStep(proj: AgentProjection, stepId: string): boolean;
  protected abstract emitPromptTerminal(
    agentId: string,
    promptId: string,
    status: string,
    source: 'prompt' | 'turn',
  ): void;
  protected abstract emitTurnError(
    agentId: string,
    wireTurnId: string,
    turn: TranscriptTurn,
  ): void;
  protected abstract exhaustRetries(agentId: string, wireTurnId: string): void;
  protected abstract emitSubagentTerminal(
    agentId: string,
    taskId: string,
    taskAgentId: string,
    state: TranscriptTask['state'],
    extra: KapSubagentTerminalExtra,
  ): void;
  protected abstract settleIdleTurns(agentId: string): void;
  protected abstract flushPendingSpawns(now: number, forceDue: boolean): void;

  onReset(frame: TranscriptResetFrame): void {
    if (this.disposed) return;
    const payload = frame.payload;
    if (!this.sessionMatches(frame.session_id ?? frame.sessionId)) {
      this.audit('transcript-session-mismatch', { kind: 'reset' });
      return;
    }
    const agentId = idOf(payload.agent_id ?? payload.agentId);
    if (!agentId) {
      this.audit('transcript-agent-missing', { kind: 'reset' });
      return;
    }
    const seq = finiteOrUndefined(payload.seq);
    if (seq === undefined) this.audit('transcript-seq-missing', { agentId, kind: 'reset' });
    // reset 清「wire → local」与逐帧下发水位；实体级去重表保留（task/prompt/interaction 对账需要）。
    // 同代重连的 reset 常发生在**本端回合仍在跑**时：快照 meta 仍声明同一 running turn
    // 就不能把它的投影水位清零，否则随后重放的 full frame 会二次发正文、二次开工具卡。
    const preservedTurn = this.liveTurnDeclaredBySnapshot(agentId, payload.snapshot);
    this.noteResetLive(agentId);
    this.resetWireProjection(agentId, preservedTurn);
    this.deps.store.applyReset(agentId, payload.snapshot ?? ({} as TranscriptSnapshot), seq ?? 0);
    this.seenAgents.add(agentId);
    this.seed(agentId, payload.snapshot ?? ({} as TranscriptSnapshot));
    this.claimResetSettles(agentId);
    this.deps.log.debug('kap transcript reset', {
      agentId,
      count: Array.isArray(payload.snapshot?.items) ? payload.snapshot.items.length : 0,
    });
  }

  onOps(frame: TranscriptOpsFrame): void {
    if (this.disposed) return;
    const payload = frame.payload;
    if (!this.sessionMatches(frame.session_id ?? frame.sessionId)) {
      this.audit('transcript-session-mismatch', { kind: 'ops' });
      return;
    }
    const agentId = idOf(payload.agent_id ?? payload.agentId);
    if (!agentId) {
      this.audit('transcript-agent-missing', { kind: 'ops' });
      return;
    }
    const ops = Array.isArray(payload.ops) ? payload.ops : [];
    const seq = finiteOrUndefined(payload.seq);
    if (seq === undefined) this.audit('transcript-seq-missing', { agentId, kind: 'ops' });
    this.seenAgents.add(agentId);
    const beforeTurns = new Set(this.turnIds(this.deps.store.stateOf(agentId)));
    this.observeAppendGaps(agentId, ops);
    const result = this.deps.store.applyOps(agentId, ops, seq ?? Number.NaN);
    if (result.gap) {
      this.audit('transcript-seq-gap', {
        agentId,
        expected: result.gap.expected,
        got: result.gap.got,
        count: 1,
      });
      this.requestResync(agentId, 'seq-gap');
    } else if (seq !== undefined && result.applied > 0) {
      this.resyncAttempts.delete(agentId);
    }
    if (result.resetInOps) {
      this.resetWireProjection(agentId, this.liveTurnDeclaredBySnapshot(agentId, result.resetInOps));
      this.seed(agentId, result.resetInOps);
    }
    this.project(agentId, result, result.resetInOps ? new Set<string>() : beforeTurns);
  }

  watermarkFor(agentId: string): number | undefined {
    return this.deps.store.watermarkOf(agentId);
  }

  /** 已知 agent（watermark 或本地投影任一存在）；resync 按 agent 恢复用。 */
  knownAgents(): string[] {
    return [...new Set([...Object.keys(this.deps.store.watermarks()), ...this.agents.keys()])];
  }

  watermarks(): Record<string, number> {
    const raw = this.deps.store.watermarks();
    const out: Record<string, number> = {};
    for (const [agentId, watermark] of Object.entries(raw)) {
      const state = this.deps.store.stateOf(agentId);
      const clamped = Math.min(watermark, state?.lastSeen ?? watermark);
      if (Number.isFinite(clamped) && clamped > 0) out[agentId] = clamped;
    }
    return out;
  }

  onSubscribed(): void {
    if (this.disposed) return;
    this.subscribedAt = this.deps.attachedAt();
    this.resyncAt.clear();
    this.resyncAttempts.clear();
    this.resyncStopped.clear();
    this.deps.log.debug('kap transcript subscribed', { count: Object.keys(this.watermarks()).length });
  }

  onTick(now: number): void {
    if (this.disposed) return;
    this.flushPendingSpawns(now, false);
    for (const [agentId, proj] of this.agents) {
      for (const [wireTurnId, settle] of [...proj.resetSettles]) {
        if (settle.dueAt > now) continue;
        proj.resetSettles.delete(wireTurnId);
        if (proj.startedTurns.has(wireTurnId)) continue;
        this.emit('turn.ended', {
          agentId,
          turnId: this.ordinal(agentId, wireTurnId),
          localTurn: settle.localTurn,
          reason: settle.originKind === 'compaction' ? 'cancelled' : 'background',
          ...(settle.originKind === 'compaction' ? { backgroundKind: 'compact' } : {}),
        });
      }
      if (proj.resetCompactionDue !== undefined && proj.resetCompactionDue <= now) {
        proj.resetCompactionDue = undefined;
        proj.compactionActive = false;
        this.emit('compaction.cancelled', { cause: 'transcript-reset' });
      }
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
    // 整树重建前同样结清：此后没有回合能结清它们。emit 自带 disposed 守卫。
    for (const agentId of [...this.agents.keys()]) this.cancelRetries(agentId);
    this.agents.clear();
    this.subagents.clear();
    this.seenAgents.clear();
    this.resyncAt.clear();
    this.resyncAttempts.clear();
    this.resyncStopped.clear();
    this.nonstandardTurnIds.clear();
    this.unknownMarkerKinds.clear();
    this.subscribedAt = 0;
    this.deps.store.resetAll();
  }

  dispose(): void {
    if (this.disposed) return;
    // 先结清重试链：cancelRetries 走 emit，必须在 disposed=true 之前发，
    // 否则取消事件会被 emit 的销毁守卫吞掉，prompt 收尾少一条结算。
    this.resetAll();
    this.disposed = true;
  }

  hasSeen(agentId: string): boolean {
    return this.seenAgents.has(agentId) || this.deps.store.stateOf(agentId) !== undefined;
  }

  // ---------------------------------------------------------------- 投影

  protected project(agentId: string, result: KapApplyResult, beforeTurns: Set<string>): void {
    const state = this.deps.store.stateOf(agentId);
    if (!state) return;
    const changed = this.parseChanged(result.changed);
    const scoped = <T>(
      kind: string,
      map: ReadonlyMap<string, T> | undefined,
      idOfEntry: (value: T) => string | undefined,
    ): T[] => {
      if (!map) return [];
      if (!changed) return [...map.values()];
      const ids = changed.get(kind);
      if (!ids) return [];
      const out: T[] = [];
      for (const id of ids) {
        const direct = map.get(id);
        if (direct !== undefined) {
          out.push(direct);
          continue;
        }
        for (const value of map.values()) {
          if (idOfEntry(value) === id) out.push(value);
        }
      }
      return out;
    };

    for (const entry of state.turns.values()) this.beginTurn(agentId, entry);
    this.projectMeta(agentId, state);
    for (const entry of scoped('step', state.steps, (v) => v.header.stepId)) {
      this.processStep(agentId, state, entry);
    }
    for (const entry of scoped('frame', state.frames, (v) => v.frame.frameId)) {
      this.processFrame(agentId, state, entry);
    }
    for (const marker of scoped('marker', state.markers, (v) => v.markerId)) {
      this.processMarker(agentId, marker);
    }
    for (const prompt of scoped('prompt', state.prompts, (v) => v.promptId)) {
      this.processPrompt(agentId, prompt);
    }
    for (const task of scoped('task', state.tasks, (v) => v.taskId)) {
      this.processTask(agentId, state, task);
    }
    for (const todo of scoped('todo', state.todos, (v) => v.todoId)) {
      this.processTodo(agentId, state, todo);
    }
    for (const interaction of scoped('interaction', state.interactions, (v) =>
      idOf(v.interactionId) ?? idOf(asRecord(v)?.id),
    )) {
      this.processInteraction(agentId, interaction);
    }
    for (const entry of state.turns.values()) this.endTurn(agentId, entry);
    this.handleRemoved(agentId, state, beforeTurns);
  }

  /** reset 前快照本地非用户 live（bg/cron/task/compaction），2s 后差分收尾。 */
  protected noteResetLive(agentId: string): void {
    const proj = this.projection(agentId);
    for (const [wireTurnId, turn] of proj.startedTurns) {
      if (this.deps.isForegroundTurn?.(turn.localTurn) === true) continue;
      proj.resetSettles.set(wireTurnId, {
        localTurn: turn.localTurn,
        originKind: turn.originKind,
        dueAt: this.now() + IDLE_SETTLE_GRACE_MS,
      });
    }
    if (proj.compactionActive) proj.resetCompactionDue = this.now() + IDLE_SETTLE_GRACE_MS;
  }

  /** reset 快照里仍有同一 running turn → 该实体仍活着，撤销差分收尾。 */
  protected claimResetSettles(agentId: string): void {
    const state = this.deps.store.stateOf(agentId);
    const proj = this.projection(agentId);
    if (!state) return;
    for (const [wireTurnId] of proj.resetSettles) {
      for (const entry of state.turns.values()) {
        if (entry.header.turnId === wireTurnId && entry.header.state === 'running') {
          proj.resetSettles.delete(wireTurnId);
          break;
        }
      }
    }
    // 快照重新播种了 compaction 状态 → 该压缩仍活着，撤销 2s 取消。
    if (proj.compactionActive) proj.resetCompactionDue = undefined;
  }

  /**
   * reset 快照声明的**同一条仍在跑**的 turn（没有则 undefined）。
   *
   * 只用于同代重连：本端 projection 已 started、快照 meta 的 activity/phase 仍指同一
   * wire turn 时保留该回合的投影水位（已发正文/已开工具/已结算 usage）。冷启动时
   * `startedTurns` 为空，天然返回 undefined，行为与既有「reset 只播种」一致。
   */
  protected liveTurnDeclaredBySnapshot(agentId: string, snapshot: unknown): string | undefined {
    if (agentId !== MAIN_AGENT_ID) return undefined;
    const meta = asRecord(asRecord(snapshot)?.meta);
    const phase = asRecord(asRecord(meta?.agent)?.phase);
    const kind = strOf(phase?.kind);
    const activity = strOf(meta?.activity);
    const running =
      activity === 'turn' ||
      kind === 'running' ||
      kind === 'tool_call' ||
      kind === 'retrying' ||
      kind === 'awaiting_approval';
    if (!running) return undefined;
    const turnId = idOf(phase?.turnId);
    if (!turnId) return undefined;
    const wireTurnId = turnId.startsWith('t') ? turnId : `t${turnId}`;
    return this.projection(agentId).startedTurns.has(wireTurnId) ? wireTurnId : undefined;
  }

  /**
   * 重建 wire → local 投影。
   *
   * `preservedTurn` = 同代重连仍在跑的回合：保留它的 `startedTurns` 与逐帧/工具水位，
   * 使 reset 后重放的 full frame 只补未发后缀、同一工具不二次开卡。其它回合与重试链
   * 一律照旧清空。
   */
  protected resetWireProjection(agentId: string, preservedTurn?: string): void {
    const proj = this.projection(agentId);
    // 重建前撤销并上报：静默清空会让条目停在 waiting 扣死队列，且断线窗口内若重试
    // 已结束，此后没有回合能结清它。
    this.cancelRetries(agentId);
    if (preservedTurn === undefined) {
      proj.startedTurns.clear();
    } else {
      for (const wireTurnId of [...proj.startedTurns.keys()]) {
        if (wireTurnId !== preservedTurn) proj.startedTurns.delete(wireTurnId);
      }
      proj.resetSettles.delete(preservedTurn);
    }
    proj.endedTurns.clear();
    proj.skeleton = undefined;
    if (preservedTurn === undefined) {
      proj.frameEmitted.clear();
      proj.frameLastText.clear();
      proj.stepStates.clear();
      proj.stepUsage.clear();
      proj.toolOpened.clear();
      proj.toolEnriched.clear();
      proj.toolClosed.clear();
      proj.toolProgress.clear();
    }
    proj.retries.clear();
    proj.retryByStep.clear();
    proj.compactionTurns.clear();
    proj.compactionActive = false;
    proj.idleGraceAt = undefined;
    proj.appendGapStreak = 0;
  }

  protected beginTurn(agentId: string, entry: KapTurnEntry): void {
    const header = entry.header;
    const wireTurnId = header.turnId;
    const originKind = header.origin?.kind ?? 'user';
    if (originKind === 'compaction') {
      this.projection(agentId).compactionTurns.add(wireTurnId);
      return;
    }
    if (header.state !== 'running') return;
    const proj = this.projection(agentId);
    const started = proj.startedTurns.get(wireTurnId);
    if (started) {
      const promptId = strOf(header.triggerPromptId);
      if (!started.promptId && promptId) {
        started.promptId = promptId;
        this.deps.bindTranscriptTurn(agentId, wireTurnId, promptId);
      }
      return;
    }
    // reset/冷启动已建 skeleton：turn.upsert 只播种状态，首个 live step/frame/append 才启动。
    if (proj.skeleton?.wireTurnId === wireTurnId) return;
    const startedAt = isoMs(header.startedAt);
    if (startedAt !== undefined && startedAt < this.deps.attachedAt() && !proj.skeleton) {
      // adopted external turn：先建 skeleton，首个 live step/frame/append 才发 turn.started。
      proj.skeleton = {
        wireTurnId,
        localTurn: this.deps.bindTranscriptTurn(agentId, wireTurnId, strOf(header.triggerPromptId)),
        promptId: strOf(header.triggerPromptId),
        originKind: 'background',
      };
      return;
    }
    this.ensureStarted(agentId, wireTurnId, strOf(header.triggerPromptId), originKind);
  }

  protected endTurn(agentId: string, entry: KapTurnEntry): void {
    const header = entry.header;
    const wireTurnId = header.turnId;
    if ((header.origin?.kind ?? 'user') === 'compaction') return;
    if (!TERMINAL_TURN_STATES.has(header.state)) return;
    const proj = this.projection(agentId);
    if (proj.endedTurns.has(wireTurnId)) return;
    const started = proj.startedTurns.get(wireTurnId);
    const skeleton = proj.skeleton?.wireTurnId === wireTurnId ? proj.skeleton : undefined;
    const promptId = strOf(header.triggerPromptId) ?? started?.promptId ?? skeleton?.promptId;
    if (agentId === MAIN_AGENT_ID) {
      // 终态三分解：completed 结清 / failed 耗尽 / cancelled 撤销，三条都必须落到渲染层。
      if (header.state === 'completed') this.recoverRetries(agentId, wireTurnId);
      else if (header.state === 'cancelled') this.cancelRetries(agentId, wireTurnId);
      // 耗尽必须在 turn.ended 之前（与 completed 同序）：渲染层在 turn.ended 当场定未读，
      // 晚到就修正不回来（彻底失败的回合被误判「自愈中」压灭未读）。
      else if (header.state === 'failed') this.exhaustRetries(agentId, wireTurnId);
      if (started) {
        const endedAtMs = isoMs(header.endedAt);
        const startedAtMs = isoMs(header.startedAt);
        const durationMs =
          numOf(header.durationMs) ??
          (endedAtMs !== undefined && startedAtMs !== undefined
            ? Math.max(0, endedAtMs - startedAtMs)
            : undefined);
        this.emit('turn.ended', {
          agentId,
          turnId: this.ordinal(agentId, wireTurnId),
          localTurn: started.localTurn,
          reason: header.state,
          ...(durationMs === undefined ? {} : { durationMs }),
          ...(header.error === undefined ? {} : { error: header.error }),
          ...(header.wedged === true ? { wedged: true } : {}),
        });
        if (header.wedged === true || header.error) this.emitTurnError(agentId, wireTurnId, header);
      }
      if (promptId) this.emitPromptTerminal(agentId, promptId, header.state, 'turn');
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
    const header = this.turnHeader(agentId, wireTurnId);
    if (header?.origin?.kind === 'compaction') {
      return proj.skeleton?.wireTurnId === wireTurnId
        ? proj.skeleton.localTurn
        : this.deps.bindTranscriptTurn(agentId, wireTurnId, promptId);
    }
    if (header && TERMINAL_TURN_STATES.has(header.state)) {
      // 冷启动/补拉历史里的终态回合只播种实体，绝不回放 turn/step/frame。
      return proj.skeleton?.wireTurnId === wireTurnId
        ? proj.skeleton.localTurn
        : this.deps.bindTranscriptTurn(agentId, wireTurnId, promptId);
    }
    const skeleton = proj.skeleton?.wireTurnId === wireTurnId ? proj.skeleton : undefined;
    const localTurn = skeleton
      ? skeleton.localTurn
      : this.deps.bindTranscriptTurn(agentId, wireTurnId, promptId);
    proj.resetSettles.delete(wireTurnId);
    proj.startedTurns.set(wireTurnId, {
      localTurn,
      promptId: promptId ?? skeleton?.promptId,
      originKind,
      startedAt: this.now(),
    });
    if (skeleton) proj.skeleton = undefined;
    if (agentId === MAIN_AGENT_ID) {
      this.emit('turn.started', {
        agentId,
        turnId: this.ordinal(agentId, wireTurnId),
        localTurn,
        ...(promptId ? { promptId } : {}),
      });
    }
    return localTurn;
  }

  /** 记子代理模型；已开卡则补发 `subagent.model.updated`（旧版引擎的 task/spawned 不带 model，
   *  只有子 agent 自己的 meta.agent.model 带）。未开卡的随后续 spawned 一并带出。 */
  protected noteSubagentModel(agentId: string, model: string | undefined): void {
    if (agentId === MAIN_AGENT_ID || model === undefined || model === '') return;
    const view = this.subagentView(agentId);
    if (view.model === model) return;
    view.model = model;
    if (!view.spawned || view.terminal) return;
    this.route(agentId, 'subagent.model.updated', { subagentId: agentId, model });
  }

  protected projectMeta(agentId: string, state: Readonly<KapAgentState>): void {
    if (agentId !== MAIN_AGENT_ID) {
      this.noteSubagentModel(agentId, strOf(asRecord(state.meta.agent)?.model));
      return;
    }
    const proj = this.projection(agentId);
    const meta = state.meta;
    this.projectGoal(agentId, proj, meta.goal);
    const modesRaw = asRecord(meta.modes);
    const nextModes = {
      plan: modesRaw?.plan !== undefined && modesRaw.plan !== null,
      swarm: modesRaw?.swarm !== undefined && modesRaw.swarm !== null,
      tower: modesRaw?.tower !== undefined && modesRaw.tower !== null,
    };
    const prevModes = proj.modes ?? { plan: false, swarm: false, tower: false };
    const status: Json = { agentId };
    if (nextModes.plan !== prevModes.plan) status.planMode = nextModes.plan;
    if (nextModes.swarm !== prevModes.swarm) status.swarmMode = nextModes.swarm;
    if (nextModes.tower !== prevModes.tower) status.towerMode = nextModes.tower;
    proj.modes = nextModes;
    const agentMeta = asRecord(meta.agent);
    if (agentMeta) {
      const model = strOf(agentMeta.model);
      if (model !== undefined && model !== '' && model !== proj.model) {
        proj.model = model;
        status.model = model;
      }
      const permission = strOf(agentMeta.permission);
      if (permission !== undefined && permission !== proj.permission) {
        proj.permission = permission;
        status.permission = permission;
      }
      const used = numOf(agentMeta.contextTokens);
      const size = numOf(agentMeta.maxContextTokens);
      if (used !== undefined || size !== undefined) {
        const nextCtx = { used: used ?? proj.context?.used, size: size ?? proj.context?.size };
        if (
          nextCtx.used !== proj.context?.used ||
          nextCtx.size !== proj.context?.size
        ) {
          proj.context = nextCtx;
          if (nextCtx.used !== undefined) status.contextTokens = nextCtx.used;
          if (nextCtx.size !== undefined) status.maxContextTokens = nextCtx.size;
        }
      }
      const phase = asRecord(agentMeta.phase);
      this.observePhaseRetry(agentId, proj, phase);
      const phaseKey = phase ? safeJsonKey(phase) : '';
      if (phaseKey !== proj.phaseKey) {
        proj.phaseKey = phaseKey;
        if (phase) status.phase = phase;
      }
    }
    if (Object.keys(status).length > 1) this.emit('agent.status.updated', status);
    const activity = state.activity ?? meta.activity;
    if (activity === 'turn') {
      proj.idleGraceAt = undefined;
    } else if (activity === 'idle') {
      const hasNonUserLive = [...proj.startedTurns.values()].some(
        (turn) => turn.originKind !== 'user',
      );
      if (hasNonUserLive) proj.idleGraceAt = this.now() + IDLE_SETTLE_GRACE_MS;
    }
  }

  protected projectGoal(
    agentId: string,
    proj: AgentProjection,
    rawGoal: TranscriptMeta['goal'],
  ): void {
    if (!rawGoal) {
      if (proj.goal !== undefined && proj.goal !== null) {
        proj.goal = null;
        proj.goalKey = 'null';
        this.emit('goal.updated', { snapshot: null });
      }
      return;
    }
    const goalRaw = asRecord(rawGoal);
    if (!goalRaw) return;
    const merged = mergeGoal(proj.goal ?? null, {
      objective: strOf(goalRaw.objective),
      status: strOf(goalRaw.status),
      budgetUsed: numOf(goalRaw.budgetUsed),
      budgetLimit: numOf(goalRaw.budgetLimit),
    });
    proj.goal = merged;
    this.emitGoalIfChanged(agentId, proj, merged);
  }

  protected emitGoalIfChanged(agentId: string, proj: AgentProjection, goal: GoalInfo | null): void {
    const snapshot = goalToLegacySnapshot(goal);
    const key = safeJsonKey(snapshot);
    if (key === proj.goalKey) return;
    proj.goalKey = key;
    this.emit('goal.updated', { snapshot });
  }

  protected processStep(agentId: string, state: Readonly<KapAgentState>, entry: KapStepEntry): void {
    const step = entry.header;
    const wireTurnId = step.turnId;
    if (this.isReplayTurn(agentId, state, wireTurnId)) return;
    const engineTurnId = this.ordinal(agentId, wireTurnId);
    if (!this.projection(agentId).compactionTurns.has(wireTurnId)) {
      this.ensureStarted(agentId, wireTurnId);
    }
    const usage = normalizeStepUsage(step.usage);
    if (usage) this.emitUsageDelta(agentId, engineTurnId, step.stepId, usage);
    const proj = this.projection(agentId);
    const prevState = proj.stepStates.get(step.stepId);
    proj.stepStates.set(step.stepId, step.state);
    if (step.retry && !this.phaseRetryOwnsStep(proj, step.stepId)) {
      this.scheduleRetry(agentId, proj, {
        stepId: step.stepId,
        wireTurnId,
        retry: step.retry,
      });
    }
    if (step.state === 'running' && prevState !== 'running') {
      this.startRetry(agentId, proj, step.stepId);
    }
    if (step.state === 'completed') {
      this.recoverRetry(agentId, proj, step.stepId);
    }
  }

  protected emitUsageDelta(
    agentId: string,
    engineTurnId: number,
    stepId: string,
    usage: StepUsage,
  ): void {
    const proj = this.projection(agentId);
    const prev = proj.stepUsage.get(stepId);
    if (!prev) {
      if (sumUsage(usage) === 0) return;
      proj.stepUsage.set(stepId, usage);
      this.route(agentId, 'turn.step.completed', {
        agentId,
        turnId: engineTurnId,
        usage: { ...usage },
        calls: 1,
      });
      return;
    }
    const delta: StepUsage = {
      inputOther: Math.max(0, usage.inputOther - prev.inputOther),
      inputCacheRead: Math.max(0, usage.inputCacheRead - prev.inputCacheRead),
      inputCacheCreation: Math.max(0, usage.inputCacheCreation - prev.inputCacheCreation),
      output: Math.max(0, usage.output - prev.output),
    };
    proj.stepUsage.set(stepId, {
      inputOther: Math.max(prev.inputOther, usage.inputOther),
      inputCacheRead: Math.max(prev.inputCacheRead, usage.inputCacheRead),
      inputCacheCreation: Math.max(prev.inputCacheCreation, usage.inputCacheCreation),
      output: Math.max(prev.output, usage.output),
    });
    if (sumUsage(delta) === 0) return;
    this.route(agentId, 'turn.step.completed', {
      agentId,
      turnId: engineTurnId,
      usage: delta,
      calls: 0,
    });
  }

  protected processFrame(
    agentId: string,
    state: Readonly<KapAgentState>,
    frameState: KapFrameState,
  ): void {
    const frame = frameState.frame;
    if (frame.kind === 'notice') {
      this.handleNotice(agentId, frame.level ?? 'info', frame.message ?? '', {
        source: frame.source,
      });
      return;
    }
    if (frame.kind === 'text' || frame.kind === 'thinking') {
      this.processTextFrame(agentId, frameState);
      return;
    }
    if (frame.kind !== 'tool') return;
    const toolCallId = idOf(frame.toolCallId);
    if (!toolCallId) return;
    // 终态已落账的 toolCallId 拒绝迟到中期帧：tool/result 先于 tool/call 的乱序
    // 不得把已完成的卡翻回 in_progress（否则回合结束时它仍挂在「进行中」）。
    const proj = this.projection(agentId);
    if (proj.toolClosed.has(toolCallId)) return;
    const stepId = this.resolveStepId(state, frame.frameId);
    const wireTurnId = stepId ? this.resolveTurnId(state, stepId) : undefined;
    if (wireTurnId && this.isReplayTurn(agentId, state, wireTurnId)) return;
    if (wireTurnId && !proj.compactionTurns.has(wireTurnId)) {
      this.ensureStarted(agentId, wireTurnId);
    }
    const engineTurnId = wireTurnId ? this.ordinal(agentId, wireTurnId) : 0;
    const display = asRecord(frame.display);
    const parentRefs = Array.isArray(frame.agentRefs) ? frame.agentRefs : [];
    if (parentRefs.length > 0) {
      for (let i = 0; i < parentRefs.length; i += 1) {
        const ref = parentRefs[i];
        const refAgentId = ref ? idOf(ref.agentId) : undefined;
        if (!ref || !refAgentId || proj.parentRefs.has(refAgentId)) continue;
        if (this.subagentView(refAgentId).spawned && this.hasSpawnedWithoutRef(refAgentId)) {
          this.audit('subagent-late-ref', { agentId: refAgentId });
        }
        proj.parentRefs.set(refAgentId, {
          parentToolCallId: toolCallId,
          role: ref.role === 'member' ? 'member' : 'child',
          parentAgentId: agentId,
          order: i,
          displayName: strOf(display?.agent_name),
        });
      }
      this.flushPendingSpawns(this.now(), false);
    }
    const name = strOf(frame.name) ?? '';
    const displayKind = strOf(display?.kind);
    if (name === 'TodoList' || displayKind === 'todo_list') return;
    const terminal = frame.state === 'done' || frame.state === 'error';
    const hasStructuredStart = frame.input != null || display !== undefined;
    // delta 可提前开占位卡；正式 started 抵达时允许按同一 id 补全一次 input/display。
    if (!terminal && (!proj.toolOpened.has(toolCallId) || (hasStructuredStart && !proj.toolEnriched.has(toolCallId)))) {
      proj.toolOpened.add(toolCallId);
      if (hasStructuredStart) proj.toolEnriched.add(toolCallId);
      const args = this.toolArgs(frame);
      this.route(agentId, 'tool.call.started', {
        agentId,
        turnId: engineTurnId,
        toolCallId,
        name,
        ...(args.args === undefined ? {} : { args: args.args }),
        ...(frame.display === undefined ? {} : { display: frame.display }),
        ...(args.description === undefined ? {} : { description: args.description }),
        ...(frame.taskId === undefined ? {} : { task_id: frame.taskId }),
      });
    }
    const progressLine = frame.progress?.text ? lastLine(frame.progress.text) : '';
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
      const output = stringifyFull(frame.output);
      this.route(agentId, 'tool.result', {
        agentId,
        turnId: engineTurnId,
        toolCallId,
        name,
        ...(output === undefined ? {} : { output }),
        isError: frame.state === 'error' || Boolean(frame.error),
        ...(frame.taskId === undefined ? {} : { task_id: frame.taskId }),
      });
    }
  }

  protected processTextFrame(agentId: string, frameState: KapFrameState): void {
    const frame = frameState.frame;
    if (frame.kind !== 'text' && frame.kind !== 'thinking') return;
    if (frame.kind === 'text' && frame.role === 'user') return;
    const committed = frameState.committedText ?? frame.text ?? '';
    if (committed === '') return;
    const state = this.deps.store.stateOf(agentId);
    const stepId = this.resolveStepId(state, frame.frameId);
    const wireTurnId = stepId ? this.resolveTurnId(state, stepId) : undefined;
    if (wireTurnId && this.isReplayTurn(agentId, state, wireTurnId)) return;
    const proj = this.projection(agentId);
    if (wireTurnId && !proj.compactionTurns.has(wireTurnId)) {
      this.ensureStarted(agentId, wireTurnId);
    }
    const emitted = proj.frameEmitted.get(frame.frameId) ?? '';
    if (committed === emitted) return;
    if (committed.startsWith(emitted)) {
      const delta = committed.slice(emitted.length);
      if (delta) {
        proj.frameEmitted.set(frame.frameId, committed);
        proj.frameLastText.set(frame.frameId, committed);
        this.route(agentId, frame.kind === 'thinking' ? 'thinking.delta' : 'assistant.delta', {
          agentId,
          delta,
        });
      }
      return;
    }
    if (emitted.startsWith(committed)) {
      proj.frameLastText.set(frame.frameId, committed);
      this.audit('transcript-frame-rewrite', {
        agentId,
        id: frame.frameId,
        expected: emitted.length,
        got: committed.length,
      });
      return;
    }
    const last = proj.frameLastText.get(frame.frameId);
    if (last !== committed) {
      proj.frameLastText.set(frame.frameId, committed);
      this.audit('transcript-frame-rewrite', {
        agentId,
        id: frame.frameId,
        expected: emitted.length,
        got: committed.length,
      });
    }
  }

  protected resolveStepId(state: Readonly<KapAgentState> | undefined, frameId: string): string | undefined {
    const tagged = /^(t[^.]+\.\d+)\./.exec(frameId);
    if (tagged) return tagged[1];
    if (!state) return undefined;
    for (const [stepId] of state.steps) {
      if (frameId.startsWith(`${stepId}.`)) return stepId;
    }
    return undefined;
  }

  protected resolveTurnId(
    state: Readonly<KapAgentState> | undefined,
    stepId: string,
  ): string | undefined {
    const step = state?.steps.get(stepId);
    if (step) return step.header.turnId;
    const dot = stepId.lastIndexOf('.');
    return dot > 0 ? stepId.slice(0, dot) : undefined;
  }

  protected isReplayTurn(
    agentId: string,
    state: Readonly<KapAgentState> | undefined,
    wireTurnId: string,
  ): boolean {
    if (!state) return false;
    const started = this.projection(agentId).startedTurns.has(wireTurnId);
    for (const entry of state.turns.values()) {
      if (entry.header.turnId !== wireTurnId) continue;
      return TERMINAL_TURN_STATES.has(entry.header.state) && !started;
    }
    return false;
  }

  // -------------------------------------------------------------- 位置解析

  protected turnHeader(agentId: string, wireTurnId: string): TranscriptTurn | undefined {
    const state = this.deps.store.stateOf(agentId);
    if (!state) return undefined;
    for (const entry of state.turns.values()) {
      if (entry.header.turnId === wireTurnId) return entry.header;
    }
    return undefined;
  }

  protected latestTurnWire(state: Readonly<KapAgentState>, proj: AgentProjection): string {
    let latest = proj.skeleton?.wireTurnId ?? '';
    for (const [wireTurnId, started] of proj.startedTurns) {
      if (started.localTurn >= (proj.startedTurns.get(latest)?.localTurn ?? -1)) latest = wireTurnId;
    }
    if (!latest) {
      for (const entry of state.turns.values()) {
        if (entry.header.state === 'running') return entry.header.turnId;
        latest = entry.header.turnId;
      }
    }
    return latest;
  }

  protected turnIds(state: Readonly<KapAgentState> | undefined): string[] {
    if (!state) return [];
    return [...state.turns.values()].map((entry) => entry.header.turnId);
  }

  protected ordinal(agentId: string, wireTurnId: string): number {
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

  protected toolArgs(frame: TranscriptFrame): { args?: unknown; description?: string } {
    if (frame.input !== undefined && frame.input !== null) return { args: frame.input };
    if (frame.inputText) {
      try {
        return { args: JSON.parse(frame.inputText) as unknown };
      } catch {
        return { description: frame.inputText };
      }
    }
    return {};
  }

  // -------------------------------------------------------------- 水位/重连

  protected observeAppendGaps(agentId: string, ops: TranscriptOp[]): void {
    const state = this.deps.store.stateOf(agentId);
    const proj = this.projection(agentId);
    const texts = new Map<string, string>();
    for (const op of ops) {
      if (op.op !== 'append') continue;
      const target = asRecord(op.target);
      if (strOf(target?.type) !== 'frame') continue;
      const frameId = idOf(target?.frameId);
      if (!frameId) continue;
      const prev = texts.get(frameId) ?? this.findFrame(state, frameId)?.committedText ?? '';
      const offset = numOf(op.offset);
      const text = strOf(op.text);
      if (offset === undefined || text === undefined) continue;
      if (offset > prev.length) {
        this.noteAppendGap(agentId, proj, prev.length, offset);
        continue;
      }
      const overlap = Math.min(prev.length - offset, text.length);
      if (prev.slice(offset, offset + overlap) !== text.slice(0, overlap)) {
        this.noteAppendGap(agentId, proj, prev.length, offset);
        continue;
      }
      proj.appendGapStreak = 0;
      texts.set(frameId, prev.slice(0, offset) + text);
    }
  }

  protected noteAppendGap(agentId: string, proj: AgentProjection, expected: number, got: number): void {
    proj.appendGapStreak += 1;
    this.audit('transcript-append-gap', { agentId, expected, got, count: proj.appendGapStreak });
    if (proj.appendGapStreak >= 2) {
      proj.appendGapStreak = 0;
      this.requestResync(agentId, 'seq-gap');
    }
  }

  protected requestResync(agentId: string, reason: 'seq-gap' | 'catchup-incomplete'): void {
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

  // ---------------------------------------------------------------- 小工具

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
      proj = newProjection();
      this.agents.set(agentId, proj);
    }
    return proj;
  }

  protected sessionMatches(sessionId: string | undefined): boolean {
    return sessionId !== undefined && sessionId === this.deps.sessionId();
  }

  protected parseChanged(changed: ReadonlySet<string>): Map<string, Set<string>> | null {
    if (changed.size === 0) return null;
    const out = new Map<string, Set<string>>();
    let recognized = 0;
    for (const token of changed) {
      if (token === 'meta' || token === 'reset') continue;
      const match = /^(turn|step|frame|task|prompt|interaction|todo|marker|taskref|attachment)[:./](.+)$/.exec(
        token,
      );
      if (!match) continue;
      recognized += 1;
      const kind = match[1] ?? '';
      const id = match[2] ?? '';
      const bucket = out.get(kind) ?? new Set<string>();
      bucket.add(id);
      out.set(kind, bucket);
    }
    // 依赖模块的 changed 键格式未在 spec 固定：无法识别时全量扫描，宁可慢不丢事件。
    return recognized === 0 ? null : out;
  }

  protected findFrame(
    state: Readonly<KapAgentState> | undefined,
    frameId: string,
  ): KapFrameState | undefined {
    if (!state) return undefined;
    const direct = state.frames.get(frameId);
    if (direct) return direct;
    for (const frame of state.frames.values()) {
      if (frame.frame.frameId === frameId) return frame;
    }
    return undefined;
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
