/**
 * KAP transcript wire 类型与 op 联合。
 *
 * 与 `packages/transcript/src/contract/schema.ts` 对齐；本文件**只有类型**，
 * 编译后零运行时逻辑。字段名保持 wire 原样（snake_case 只出现在信封层），
 * 不在类型层做归一，避免与 ingress 的防御式解析形成第二套口径。
 */

/** 四桶 step 用量；同一 step 的后续值是**累计快照**，不是增量。 */
export interface StepUsage {
  inputOther: number;
  output: number;
  inputCacheRead: number;
  inputCacheCreation: number;
}

/** turn 级三桶只用于对账/显示，禁止当作回合账入账。 */
export interface TranscriptUsage {
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  cost?: number;
}

export interface TranscriptSkillActivation {
  skillName: string;
  skillArgs?: string;
}

export type TranscriptUserOrigin =
  | {
      kind: 'user';
      clientMetadata?: Record<string, unknown>[];
      skillActivations?: TranscriptSkillActivation[];
    }
  | {
      kind: 'skill_activation';
      trigger: 'user-slash';
      skillName: string;
      skillArgs?: string;
      clientMetadata?: Record<string, unknown>[];
    };

export type TranscriptTurnState = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
export type TranscriptStepState = 'running' | 'completed' | 'interrupted' | 'failed';

export type TranscriptTurnOrigin =
  | { kind: 'user'; payload?: unknown }
  | { kind: 'cron'; taskId?: string; payload?: unknown }
  | { kind: 'task'; taskId: string; payload?: unknown }
  | { kind: 'hook'; payload?: unknown }
  | { kind: 'compaction'; payload?: unknown }
  | { kind: 'side'; payload?: unknown }
  | { kind: 'other'; payload?: unknown };

export interface TranscriptStepRetry {
  failedAttempt: number;
  nextAttempt: number;
  maxAttempts: number;
  delayMs: number;
  errorName: string;
  errorMessage: string;
  statusCode?: number;
}

export interface TranscriptStepTiming {
  llmFirstTokenLatencyMs?: number;
  llmStreamDurationMs?: number;
  llmRequestBuildMs?: number;
  llmServerFirstTokenMs?: number;
  llmServerDecodeMs?: number;
  llmClientConsumeMs?: number;
  llmClientBlockedMs?: number;
}

export interface TranscriptToolProgress {
  kind: 'stdout' | 'stderr' | 'progress' | 'status' | 'custom';
  text?: string;
  percent?: number;
  customKind?: string;
  customData?: unknown;
}

export interface TranscriptAgentRef {
  agentId: string;
  role?: 'child' | 'member';
}

export interface TranscriptTextFrame {
  kind: 'text';
  frameId: string;
  text: string;
  /** wire 上有 role；缺失时按未知 fail-open（只有确知 user 才丢）。 */
  role?: 'assistant' | 'user';
  attachmentIds?: string[];
  taskId?: string;
  promptIds?: string[];
  origin?: TranscriptUserOrigin;
}

export interface TranscriptThinkingFrame {
  kind: 'thinking';
  frameId: string;
  text: string;
}

export interface TranscriptToolFrame {
  kind: 'tool';
  frameId: string;
  toolCallId: string;
  name: string;
  view?: string;
  state: 'running' | 'done' | 'error';
  input?: unknown;
  output?: unknown;
  display?: unknown;
  error?: string;
  inputText?: string;
  progress?: TranscriptToolProgress;
  taskId?: string;
  approvalId?: string;
  todoId?: string;
  agentRefs?: TranscriptAgentRef[];
}

export interface TranscriptNoticeFrame {
  kind: 'notice';
  frameId: string;
  level: 'error' | 'warning' | 'info';
  source?: string;
  message: string;
  detail?: unknown;
}

export type TranscriptFrame =
  | TranscriptTextFrame
  | TranscriptThinkingFrame
  | TranscriptToolFrame
  | TranscriptNoticeFrame;

export interface TranscriptStep {
  kind: 'step';
  stepId: string;
  turnId: string;
  ordinal: number;
  state: TranscriptStepState;
  frames: TranscriptFrame[];
  startedAt?: string;
  endedAt?: string;
  usage?: StepUsage;
  finishReason?: string;
  llmTiming?: TranscriptStepTiming;
  retry?: TranscriptStepRetry;
  endReason?: string;
  endMessage?: string;
}

export interface TranscriptTurn {
  kind: 'turn';
  turnId: string;
  triggerPromptId?: string;
  ordinal: number;
  state: TranscriptTurnState;
  origin: TranscriptTurnOrigin;
  prompt?: string;
  attachmentIds?: string[];
  steps: TranscriptStep[];
  startedAt?: string;
  endedAt?: string;
  usage?: TranscriptUsage;
  durationMs?: number;
  error?: string;
  wedged?: boolean;
}

export interface TranscriptMarker {
  kind: 'marker';
  markerId: string;
  marker: string;
  payload?: unknown;
  at?: string;
}

export interface TranscriptTaskRef {
  kind: 'taskref';
  refId: string;
  taskId: string;
  at?: string;
}

export type TranscriptItem = TranscriptTurn | TranscriptMarker | TranscriptTaskRef;

export type TranscriptTaskKind = 'shell' | 'subagent' | 'tool' | 'other';
export type TranscriptTaskState = 'running' | 'completed' | 'failed' | 'timed_out' | 'killed' | 'lost';

export interface TranscriptTask {
  taskId: string;
  kind: TranscriptTaskKind;
  state: TranscriptTaskState;
  /** 缺省时按任务类别容错：shell=false，其余=true（见 ingress 的账本登记条件）。 */
  detached: boolean;
  description?: string;
  agentId?: string;
  /** 扁平 task 帧的父工具调用（shell 的 rail link / subagent 的父卡绑定）。 */
  parentToolCallId?: string;
  /** 扁平 task 帧的 swarm 序号（仅展示与放置判定用，不参与身份/账本）。 */
  swarmIndex?: number;
  outputTail: string;
  startedAt?: string;
  endedAt?: string;
  resultSummary?: string;
  error?: string;
  stateReason?: string;
  usage?: StepUsage;
  model?: string;
  thinkingEffort?: string;
}

export type TranscriptInteractionKind = 'approval' | 'question';
export type TranscriptInteractionState =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'cancelled'
  | 'answered'
  | 'dismissed';

export interface TranscriptInteraction {
  interactionId: string;
  interactionKind: TranscriptInteractionKind;
  toolCallId?: string;
  state: TranscriptInteractionState;
  request?: unknown;
  response?: unknown;
}

export interface TranscriptAttachmentSource {
  kind: 'url' | 'file' | 'session_media';
  url?: string;
  fileId?: string;
}

export interface TranscriptAttachment {
  attachmentId: string;
  mediaType: string;
  name?: string;
  size?: number;
  source?: TranscriptAttachmentSource;
  placeholder?: string;
}

export interface TranscriptTodoItem {
  title: string;
  status: 'pending' | 'in_progress' | 'done';
}

export interface TranscriptTodo {
  todoId: string;
  items: TranscriptTodoItem[];
  updatedAt?: string;
}

export type TranscriptPromptStatus = 'running' | 'queued' | 'blocked' | 'completed' | 'failed' | 'aborted';

export interface TranscriptPrompt {
  promptId: string;
  status: TranscriptPromptStatus;
  userMessageId?: string;
  content?: unknown;
  clientMetadata?: Record<string, unknown>[];
  createdAt: string;
  finishedAt?: string;
  steeredAt?: string;
}

export interface TranscriptGoal {
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'complete';
  completionCriterion?: string;
  budgetUsed?: number;
  budgetLimit?: number;
}

export interface TranscriptModes {
  plan?: { reviewPath?: string; version?: number };
  swarm?: { trigger?: string };
  tower?: Record<string, unknown>;
}

export interface TranscriptModesMerge {
  plan?: { reviewPath?: string; version?: number } | null;
  swarm?: { trigger?: string } | null;
  tower?: Record<string, unknown> | null;
}

export type TranscriptPhase =
  | { kind: 'idle' }
  | { kind: 'running'; turnId: number; step: number; stepId: string; since: number }
  | {
      kind: 'tool_call';
      turnId: number;
      step: number;
      toolCallId: string;
      name: string;
      since: number;
    }
  | {
      kind: 'retrying';
      turnId: number;
      step: number;
      stepId: string;
      failedAttempt: number;
      nextAttempt: number;
      maxAttempts: number;
      delayMs: number;
      errorName?: string;
      statusCode?: number;
      since: number;
    }
  | { kind: 'awaiting_approval'; turnId: number; step?: number; approval?: unknown; since: number }
  | {
      kind: 'interrupted';
      turnId: number;
      step?: number;
      reason: 'aborted' | 'max_steps' | 'error';
      message?: string;
      at: number;
    }
  | {
      kind: 'ended';
      turnId: number;
      reason: 'completed' | 'cancelled' | 'failed' | 'blocked';
      durationMs?: number;
      at: number;
    };

export interface TranscriptAgentUsage {
  byModel?: Record<string, StepUsage>;
  currentTurn?: StepUsage;
  total?: StepUsage;
}

export interface TranscriptAgentStatus {
  model?: string;
  thinkingEffort?: string;
  usage?: TranscriptAgentUsage;
  contextTokens?: number;
  maxContextTokens?: number;
  contextUsage?: number;
  permission?: 'manual' | 'yolo' | 'auto';
  phase?: TranscriptPhase;
}

export type TranscriptActivity = 'idle' | 'turn' | 'disposing' | 'unknown';

export interface TranscriptMeta {
  goal?: TranscriptGoal;
  modes?: TranscriptModes;
  activity?: TranscriptActivity;
  agent?: TranscriptAgentStatus;
}

/** `meta.merge` 的缺键/显式 null 语义与全量 snapshot meta 不同。 */
export interface TranscriptMetaMerge {
  goal?: TranscriptGoal | null;
  modes?: TranscriptModesMerge;
  activity?: TranscriptActivity;
  agent?: TranscriptAgentStatus;
}

export interface TranscriptSnapshot {
  items: TranscriptItem[];
  tasks: TranscriptTask[];
  interactions: TranscriptInteraction[];
  attachments: TranscriptAttachment[];
  todos: TranscriptTodo[];
  prompts: TranscriptPrompt[];
  meta: TranscriptMeta;
  hasMoreOlder?: boolean;
}

/** 只有 `agentId` 出现在 reset op 上；信封帧的 agent_id 在 payload 层。 */
export type TranscriptOp =
  | { op: 'reset'; agentId: string; snapshot: TranscriptSnapshot }
  | { op: 'turn.upsert'; turn: TranscriptTurn }
  | { op: 'step.upsert'; turnId: string; step: TranscriptStep }
  | { op: 'frame.upsert'; turnId: string; stepId: string; frame: TranscriptFrame }
  | {
      op: 'append';
      target:
        | { type: 'frame'; turnId: string; stepId: string; frameId: string }
        | { type: 'task'; taskId: string };
      offset: number;
      text: string;
    }
  | { op: 'marker.upsert'; item: TranscriptMarker; beforeTurn?: number }
  | { op: 'taskref.upsert'; item: TranscriptTaskRef; beforeTurn?: number }
  | { op: 'task.upsert'; task: TranscriptTask }
  | { op: 'interaction.upsert'; interaction: TranscriptInteraction }
  | { op: 'attachment.upsert'; attachment: TranscriptAttachment }
  | { op: 'todo.upsert'; todo: TranscriptTodo }
  | { op: 'prompt.upsert'; prompt: TranscriptPrompt }
  | { op: 'meta.merge'; meta: TranscriptMetaMerge }
  | { op: 'items.remove'; ids: string[] };

/** 2.5 transcript 信封：无顶层 seq/epoch/volatile；逐 agent seq 在 payload 内。 */
export interface TranscriptFrameEnvelope {
  type: 'transcript.reset' | 'transcript.ops';
  session_id: string;
  timestamp?: string;
}

export interface TranscriptResetFrame extends TranscriptFrameEnvelope {
  type: 'transcript.reset';
  payload: {
    type: 'transcript.reset';
    agent_id: string;
    snapshot: TranscriptSnapshot;
    has_more_older?: boolean;
    seq?: number;
  };
}

export interface TranscriptOpsFrame extends TranscriptFrameEnvelope {
  type: 'transcript.ops';
  payload: {
    type: 'transcript.ops';
    agent_id: string;
    ops: TranscriptOp[];
    seq?: number;
  };
}
