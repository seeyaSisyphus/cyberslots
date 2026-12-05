/**
 * KAP wire 类型（KAP 1.0 / kimi-code 2.7.2）。
 *
 * 本文件**只有类型**，编译后零运行时逻辑。字段名保持 wire 原样（snake_case），
 * 不在类型层做归一，避免与 ingress 的防御式解析形成第二套口径。
 * 2.5 transcript 信封（`transcript.ops` / `transcript.reset`）与旧 `Transcript*`
 * 模型已随最低版本抬到 2.7.2 删除。
 */

/** 四桶 step 用量；同一 step 的后续值是**累计快照**，不是增量。 */
export interface StepUsage {
  inputOther: number;
  output: number;
  inputCacheRead: number;
  inputCacheCreation: number;
}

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


export type ConversationStatus = 'running' | 'ended';
export type ConversationOutcome = 'completed' | 'interrupted' | 'failed';
export type ConversationTurnEndReason =
  | 'user_cancelled'
  | 'aborted'
  | 'max_steps'
  | 'error'
  | 'filtered'
  | 'blocked';

export interface ConversationUsage {
  input_other: number;
  output: number;
  input_cache_read: number;
  input_cache_creation: number;
}

export interface ConversationStepSummary {
  index: number;
  outcome: ConversationOutcome;
  started_at: string;
  ended_at?: string;
  finish_reason?: string;
  usage?: ConversationUsage;
}

export interface ConversationErrorInfo {
  code: string;
  message: string;
  name?: string;
  status_code?: number;
  request_id?: string;
  retryable?: boolean;
}

export interface ConversationRetryState {
  attempt: number;
  next_attempt: number;
  max_attempts: number;
  delay_ms: number;
  error: {
    name: string;
    message: string;
    status_code?: number;
  };
}

export interface ConversationAgentRef {
  agent_id: string;
  role: 'child' | 'member';
  swarm_index?: number;
  task_id?: string;
}

export type ConversationToolStage = 'input' | 'awaiting_approval' | 'executing';

interface ConversationItemBase {
  item_id: string;
  step_index?: number;
  status: ConversationStatus;
  outcome?: ConversationOutcome;
  created_at: string;
}

export interface ConversationUserMessageItem extends ConversationItemBase {
  type: 'user_message';
  prompt_ids: string[];
  placement: 'opener' | 'steer';
  origin: Record<string, unknown>;
  text: string;
  attachments?: unknown[];
  skills?: unknown[];
  metadata?: Record<string, unknown>;
}

export interface ConversationAssistantMessageItem extends ConversationItemBase {
  type: 'assistant_message';
  text: string;
}

export interface ConversationReasoningItem extends ConversationItemBase {
  type: 'reasoning';
  text: string;
  started_at: string;
  duration_ms?: number;
}

export interface ConversationToolCallItem extends ConversationItemBase {
  type: 'tool_call';
  name: string;
  stage?: ConversationToolStage;
  input?: unknown;
  input_text?: string;
  display?: unknown;
  output?: string;
  media?: unknown[];
  error?: string;
  note?: string;
  fields?: Record<string, unknown>;
  task_id?: string;
  interaction_id?: string;
  agent_refs?: ConversationAgentRef[];
  started_at: string;
  ended_at?: string;
}

export interface ConversationNotificationItem extends ConversationItemBase {
  type: 'notification';
  notification_id: string;
  title: string;
  body: string;
  severity: 'info' | 'warning' | 'error';
  notification_type: string;
  source: { kind: string; id: string };
  task_id?: string;
  agent_id?: string;
  output?: { file?: string; preview?: string; bytes?: number; truncated?: boolean };
  answer?: { answers: Record<string, string | true>; note?: string };
}

export interface ConversationCompactionItem extends ConversationItemBase {
  type: 'system';
  kind: 'compaction';
  trigger: 'manual' | 'auto';
  instruction?: string;
  tokens_before?: number;
  tokens_after?: number;
  compacted_count?: number;
  summary?: string;
  /** 2.9.0 起压缩失败（`full_compaction.cancel` 带 error）会在 item 上带失败原因。 */
  error?: ConversationErrorInfo;
}

export interface ConversationForkBoundaryItem extends ConversationItemBase {
  type: 'system';
  kind: 'fork_boundary';
  source: 'btw' | 'fork';
  forked_from: { agent_id: string };
}

export type ConversationItem =
  | ConversationUserMessageItem
  | ConversationAssistantMessageItem
  | ConversationReasoningItem
  | ConversationToolCallItem
  | ConversationNotificationItem
  | ConversationCompactionItem
  | ConversationForkBoundaryItem;

export interface ConversationTurnHeader {
  turn_id: string;
  ordinal: number;
  kind: 'agent' | 'system';
  status: ConversationStatus;
  outcome?: ConversationOutcome;
  end_reason?: ConversationTurnEndReason;
  continuation?: 'turn' | 'background' | 'none';
  error?: ConversationErrorInfo;
  retry?: ConversationRetryState;
  turn_number?: number;
  started_at: string;
  ended_at?: string;
  duration_ms?: number;
  usage?: ConversationUsage;
  steps: ConversationStepSummary[];
}

export interface ConversationTurn extends ConversationTurnHeader {
  items: ConversationItem[];
}

export interface ConversationTurnsPage {
  turns: ConversationTurn[];
  has_more: boolean;
}

interface ConversationFrameCommon {
  session_id: string;
  agent_id: string;
  event_created_at: string;
}

export interface ConversationTurnsFrame extends ConversationFrameCommon, ConversationTurnsPage {
  type: 'turns';
}

export interface ConversationTurnFrame extends ConversationFrameCommon {
  type: 'turn.started' | 'turn.ended';
  turn: ConversationTurnHeader;
}

export interface ConversationTurnUpdatedFrame extends ConversationFrameCommon {
  type: 'turn.updated';
  turn_id: string;
  step?: ConversationStepSummary;
  retry?: ConversationRetryState;
}

export interface ConversationItemFrame extends ConversationFrameCommon {
  type: 'item.started' | 'item.ended';
  turn_id: string;
  item: ConversationItem;
}

export interface ConversationItemUpdatedFrame extends ConversationFrameCommon {
  type: 'item.updated';
  turn_id: string;
  item_id: string;
  set: Partial<Omit<ConversationToolCallItem, 'type' | 'item_id'>>;
}

export interface ConversationItemDeltaFrame extends ConversationFrameCommon {
  type: 'item.delta';
  turn_id: string;
  item_id: string;
  field: 'text' | 'input_text' | 'output';
  delta: string;
}

export interface ConversationItemRemovedFrame extends ConversationFrameCommon {
  type: 'item.removed';
  turn_id: string;
  item_id: string;
}

export interface ConversationTurnsRemovedFrame extends ConversationFrameCommon {
  type: 'turns.removed';
  turn_ids: string[];
}

export interface ConversationTurnsFailedFrame extends ConversationFrameCommon {
  type: 'turns.failed';
  code: number;
  msg: string;
}

export interface ConversationNoticeFrame extends ConversationFrameCommon {
  type: 'notice';
  level: 'info' | 'warning' | 'error';
  title: string;
  detail?: string;
  code?: string;
}

export type ConversationWsFrame =
  | ConversationTurnsFrame
  | ConversationTurnFrame
  | ConversationTurnUpdatedFrame
  | ConversationItemFrame
  | ConversationItemUpdatedFrame
  | ConversationItemDeltaFrame
  | ConversationItemRemovedFrame
  | ConversationTurnsRemovedFrame
  | ConversationTurnsFailedFrame
  | ConversationNoticeFrame;

export interface KapAgentFeedFrame extends ConversationFrameCommon {
  type: 'agent';
  status: 'idle' | 'running' | 'ended';
  compacting: boolean;
  model?: string;
  thinking?: string;
  permission_mode?: 'manual' | 'yolo' | 'auto';
  plan_mode: boolean;
  swarm_mode: boolean;
  tower_mode: boolean;
}

/** WS `context` 帧（KAP 1.0 用它替代 2.5/2.6 的扁平 `usage` 帧）。 */
export interface KapContextFeedFrame extends ConversationFrameCommon {
  type: 'context';
  context_tokens: number;
  max_context_tokens?: number;
}

export interface KapGoalFeedState {
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'complete';
  completion_criterion?: string;
  turns_used: number;
  tokens_used: number;
  wall_clock_ms: number;
}

export interface KapGoalFeedFrame extends ConversationFrameCommon {
  type: 'goal';
  goal?: KapGoalFeedState;
}

export interface KapTodoFeedFrame extends ConversationFrameCommon {
  type: 'todo';
  items: Array<{ title: string; status: 'pending' | 'in_progress' | 'done' }>;
}

export interface KapControlResponseFrame {
  type: 'response';
  request_id: string;
  code: number;
  msg?: string;
  task?: Record<string, unknown>;
}

export type KapFeedFrame =
  | KapAgentFeedFrame
  | KapContextFeedFrame
  | KapGoalFeedFrame
  | KapTodoFeedFrame;
