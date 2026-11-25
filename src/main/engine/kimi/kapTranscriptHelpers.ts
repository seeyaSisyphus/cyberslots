/**
 * kapTranscriptHelpers —— KAP transcript projection 的常量、类型、AgentProjection 状态工厂与纯工具函数。
 * 从 kapTranscriptIngressBase.ts 抽出（职责单一 + 纯计算与基类解耦）。
 */
import type { GoalInfo } from '@shared/types';
import { RetryKernelController, type RetryKernelProfile } from '../ir';

import type { KapAuditSummary, KapLeafLogger } from './kapCommon';
import { kapRecord } from './dialect/wireParse';
import type {
  KapConvAgentState,
  KapStoredTurn,
  KapTranscriptStoreLike,
} from './kapTranscriptStore';
import type {
  ConversationTurnHeader,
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
  /** 真实交互终态只由 interaction ending/POST/权威列表裁决；transcript 不再有收卡入口。 */
  noteDetachedQuestion?(toolCallId: string, interactionId?: string): void;
  /** 工具 failed/interrupted：请求一次权威 reconcile（宿主按交互/代次去重）。 */
  requestInteractionReconcile?(interactionId: string): void;
  log: KapLeafLogger;
  bindTranscriptTurn(
    agentId: string,
    wireTurnId: string,
    triggerPromptId?: string,
    turnOrdinal?: number,
  ): number;
  /** transcript `item.ended(user_message)` 是真实消费锚点；`prompt.steered` 仅表示受理。 */
  consumeSteerPrompt?(
    agentId: string,
    localTurn: number,
    promptIds: readonly string[],
    placement: 'opener' | 'steer',
  ): void;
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

export const DEFAULT_KIMI_RETRY_PROFILE: RetryKernelProfile = {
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

export function stringifyFull(value: unknown): string | undefined {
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

export function sumUsage(usage: StepUsage): number {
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

export function collectTurnPromptIds(stored: KapStoredTurn): string[] {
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

export function retryStepIdOf(turnId: string): string {
  return `${turnId}:retry`;
}

// ------------------------------------------------------------ ingress 状态

export interface StartedTurn {
  localTurn: number;
  promptId?: string;
  originKind: string;
  startedAt: number;
}

export interface SkeletonTurn {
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

export interface PendingSpawn {
  taskId: string;
  agentId: string;
  dueAt: number;
  task?: TranscriptTask;
}

export interface LostTask {
  agentId: string;
  title: string;
  detached: boolean;
  kind: string;
  dueAt: number;
}

export interface TaskProjection {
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

export interface BufferedEvent {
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

export function newProjection(retryKernel: RetryKernelController): AgentProjection {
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

export const ZERO_USAGE: StepUsage = {
  inputOther: 0,
  inputCacheRead: 0,
  inputCacheCreation: 0,
  output: 0,
};
