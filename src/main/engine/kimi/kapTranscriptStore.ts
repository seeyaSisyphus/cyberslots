/**
 * KAP per-agent transcript 权威状态机。
 *
 * 只做状态归约，不 emit、不 import electron：`applyOps` 返回 `changed` 键集合，
 * ingress 据此读 store 发内部事件。三条协议事实决定本文件形状：
 * 1. `payload.seq` 是**逐 agent** journal seq；重复批次整批丢，跳号仍应用但标 gap。
 * 2. `frame.upsert` 的 text/thinking 是**全量**，`append` 是 UTF-16 offset 增量；
 *    同一 frame 的 `committedText/emittedChars` 必须单点维护，否则全量与增量会
 *    互相污染（双倍正文 / 丢尾）。
 * 3. `transcript.reset` 的 `snapshot.items` 恒为空（tailTurns=0）；即便未来非空也
 *    只播种、绝不回放成 turn/text/tool。
 */

import { stringifyOutputFull } from './kapCommon';
import type {
  StepUsage,
  TranscriptAttachment,
  TranscriptFrame,
  TranscriptInteraction,
  TranscriptInteractionState,
  TranscriptMarker,
  TranscriptMeta,
  TranscriptMetaMerge,
  TranscriptOp,
  TranscriptPhase,
  TranscriptPrompt,
  TranscriptPromptStatus,
  TranscriptSnapshot,
  TranscriptStep,
  TranscriptStepState,
  TranscriptTask,
  TranscriptTaskRef,
  TranscriptTaskState,
  TranscriptTodo,
  TranscriptTurn,
  TranscriptTurnState,
  TranscriptActivity,
} from './kapTranscriptTypes';

export const MAX_TRANSCRIPT_OPS = 512;
export const MAX_TRANSCRIPT_OP_TEXT = 8 * 1024 * 1024;

const TURN_RANK: Readonly<Record<TranscriptTurnState, number>> = {
  queued: 0,
  running: 1,
  completed: 2,
  failed: 2,
  cancelled: 2,
};
const STEP_RANK: Readonly<Record<TranscriptStepState, number>> = {
  running: 0,
  completed: 1,
  interrupted: 1,
  failed: 1,
};
const TASK_RANK: Readonly<Record<TranscriptTaskState, number>> = {
  running: 0,
  completed: 1,
  failed: 1,
  timed_out: 1,
  killed: 1,
  lost: 1,
};
const INTERACTION_RANK: Readonly<Record<TranscriptInteractionState, number>> = {
  pending: 0,
  approved: 1,
  rejected: 1,
  cancelled: 1,
  answered: 1,
  dismissed: 1,
};
const PROMPT_RANK: Readonly<Record<TranscriptPromptStatus, number>> = {
  running: 0,
  queued: 0,
  blocked: 0,
  completed: 1,
  failed: 1,
  aborted: 1,
};

export interface KapFrameState {
  frame: TranscriptFrame;
  committedText: string;
  emittedChars: number;
  role?: 'assistant' | 'user';
  toolStarted: boolean;
  toolTerminal: boolean;
  lastProgressLine?: string;
  lastOutput?: string;
}

export interface KapTurnState {
  header: TranscriptTurn;
  localTurn?: number;
  startedEmitted: boolean;
  endedEmitted: boolean;
}

export interface KapStepState {
  header: TranscriptStep;
  usageSeen?: StepUsage;
  usageEmitted?: boolean;
  retrySeen?: string;
  /** 最近一次 op 相对前值的四桶增量；首次为全量，重复/回退时为零。 */
  lastUsageDelta?: StepUsage;
}

export interface KapAgentState {
  agentId: string;
  seeded: boolean;
  watermark: number;
  lastSeen: number;
  gapStreak: number;
  turns: Map<string, KapTurnState>;
  steps: Map<string, KapStepState>;
  frames: Map<string, KapFrameState>;
  tasks: Map<string, TranscriptTask>;
  prompts: Map<string, TranscriptPrompt>;
  interactions: Map<string, TranscriptInteraction>;
  attachments: Map<string, TranscriptAttachment>;
  todos: Map<string, TranscriptTodo>;
  markers: Map<string, TranscriptMarker>;
  taskRefs: Map<string, TranscriptTaskRef>;
  meta: TranscriptMeta;
  phase?: TranscriptPhase;
  activity: TranscriptActivity;
  localTurnByWire: Map<string, number>;
}

export interface KapApplyGap {
  expected: number;
  got: number;
}

export interface KapApplyResult {
  applied: number;
  gap?: KapApplyGap;
  resetInOps?: TranscriptSnapshot;
  changed: ReadonlySet<string>;
}

interface FrameOwner {
  turnId: string;
  stepId: string;
}

function emptyResult(): KapApplyResult {
  return { applied: 0, changed: new Set() };
}

function normalizeAgentId(agentId: string): string | undefined {
  return typeof agentId === 'string' && agentId.trim().length > 0 ? agentId : undefined;
}

function normalizeSeq(seq: number): number | undefined {
  return typeof seq === 'number' && Number.isFinite(seq) && seq >= 0 ? Math.floor(seq) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isTerminalTurn(state: TranscriptTurnState): boolean {
  return TURN_RANK[state] === 2;
}

function wireTurnOrdinal(turnId: string): number {
  const match = /^t(\d+)$/.exec(turnId);
  return match ? Number(match[1]) : 0;
}

function stepOrdinal(stepId: string): number {
  const index = stepId.lastIndexOf('.');
  const value = index < 0 ? Number(stepId) : Number(stepId.slice(index + 1));
  return Number.isFinite(value) ? value : 0;
}

function emptyState(agentId: string): KapAgentState {
  return {
    agentId,
    seeded: false,
    watermark: 0,
    lastSeen: 0,
    gapStreak: 0,
    turns: new Map(),
    steps: new Map(),
    frames: new Map(),
    tasks: new Map(),
    prompts: new Map(),
    interactions: new Map(),
    attachments: new Map(),
    todos: new Map(),
    markers: new Map(),
    taskRefs: new Map(),
    meta: {},
    activity: 'unknown',
    localTurnByWire: new Map(),
  };
}

function normalizeTask(task: TranscriptTask): TranscriptTask {
  return {
    ...task,
    detached: typeof task.detached === 'boolean' ? task.detached : task.kind !== 'shell',
    outputTail: typeof task.outputTail === 'string' ? task.outputTail : '',
  };
}

function list<T>(value: T[] | undefined): T[] {
  return Array.isArray(value) ? value : [];
}

function seedSnapshot(state: KapAgentState, snapshot: TranscriptSnapshot): void {
  for (const task of list(snapshot.tasks)) {
    if (isRecord(task) && typeof task.taskId === 'string') state.tasks.set(task.taskId, normalizeTask(task));
  }
  for (const interaction of list(snapshot.interactions)) {
    if (isRecord(interaction) && typeof interaction.interactionId === 'string') {
      state.interactions.set(interaction.interactionId, interaction);
    }
  }
  for (const attachment of list(snapshot.attachments)) {
    if (isRecord(attachment) && typeof attachment.attachmentId === 'string') {
      state.attachments.set(attachment.attachmentId, attachment);
    }
  }
  for (const todo of list(snapshot.todos)) {
    if (isRecord(todo) && typeof todo.todoId === 'string') state.todos.set(todo.todoId, todo);
  }
  for (const prompt of list(snapshot.prompts)) {
    if (isRecord(prompt) && typeof prompt.promptId === 'string') state.prompts.set(prompt.promptId, prompt);
  }
  for (const item of list(snapshot.items)) {
    if (!isRecord(item)) continue;
    if (item.kind === 'marker' && typeof item.markerId === 'string') state.markers.set(item.markerId, item);
    if (item.kind === 'taskref' && typeof item.refId === 'string') state.taskRefs.set(item.refId, item);
  }
  state.meta = snapshot.meta ?? {};
  state.activity = state.meta.activity ?? 'unknown';
  state.phase = state.meta.agent?.phase;
}

function changedKeysForSnapshot(snapshot: TranscriptSnapshot): Set<string> {
  const keys = new Set(['reset', 'meta']);
  for (const task of list(snapshot.tasks)) if (task?.taskId) keys.add(`task:${task.taskId}`);
  for (const item of list(snapshot.interactions)) if (item?.interactionId) keys.add(`interaction:${item.interactionId}`);
  for (const item of list(snapshot.attachments)) if (item?.attachmentId) keys.add(`attachment:${item.attachmentId}`);
  for (const item of list(snapshot.todos)) if (item?.todoId) keys.add(`todo:${item.todoId}`);
  for (const item of list(snapshot.prompts)) if (item?.promptId) keys.add(`prompt:${item.promptId}`);
  for (const item of list(snapshot.items)) {
    if (!isRecord(item)) continue;
    if (item.kind === 'marker' && typeof item.markerId === 'string') keys.add(`marker:${item.markerId}`);
    if (item.kind === 'taskref' && typeof item.refId === 'string') keys.add(`taskref:${item.refId}`);
  }
  return keys;
}

/** 同 step 的 usage 是累计值；回退时只取正增量（绝不把整份再计一次）。 */
function usageDelta(current: StepUsage, previous: StepUsage): StepUsage {
  return {
    inputOther: Math.max(0, current.inputOther - previous.inputOther),
    output: Math.max(0, current.output - previous.output),
    inputCacheRead: Math.max(0, current.inputCacheRead - previous.inputCacheRead),
    inputCacheCreation: Math.max(0, current.inputCacheCreation - previous.inputCacheCreation),
  };
}

/** `offset` 是 JS UTF-16 code unit；越界或重叠不一致都返回 gap，不能应用。 */
export function appendAtOffset(
  previous: string,
  offset: number,
  chunk: string,
): { ok: true; next: string; appended: string } | { ok: false; gap: KapApplyGap } {
  if (!Number.isInteger(offset) || offset < 0 || offset > previous.length) {
    return { ok: false, gap: { expected: previous.length, got: offset } };
  }
  const overlap = Math.min(previous.length - offset, chunk.length);
  if (previous.slice(offset, offset + overlap) !== chunk.slice(0, overlap)) {
    return { ok: false, gap: { expected: previous.length, got: offset } };
  }
  if (previous.slice(offset, offset + chunk.length) === chunk) {
    return { ok: true, next: previous, appended: '' };
  }
  return { ok: true, next: previous.slice(0, offset) + chunk, appended: chunk.slice(overlap) };
}

function lastLine(text: string | undefined): string | undefined {
  if (typeof text !== 'string') return undefined;
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line !== undefined && line.trim().length > 0) return line;
  }
  return undefined;
}

function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

function taskEquals(a: TranscriptTask, b: TranscriptTask): boolean {
  return (
    a.kind === b.kind &&
    a.state === b.state &&
    a.detached === b.detached &&
    a.description === b.description &&
    a.agentId === b.agentId &&
    a.outputTail === b.outputTail &&
    a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt &&
    a.resultSummary === b.resultSummary &&
    a.error === b.error &&
    a.stateReason === b.stateReason &&
    a.usage === b.usage
  );
}

function exceedsTextLimit(value: unknown, limit: number): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === 'string') {
      if (current.length > limit) return true;
      continue;
    }
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    if (isRecord(current)) for (const item of Object.values(current)) stack.push(item);
  }
  return false;
}

const TURN_STATES = new Set(Object.keys(TURN_RANK));
const STEP_STATES = new Set(Object.keys(STEP_RANK));
const TASK_STATES = new Set(Object.keys(TASK_RANK));
const TASK_KINDS = new Set(['shell', 'subagent', 'tool', 'other']);
const INTERACTION_STATES = new Set(Object.keys(INTERACTION_RANK));
const INTERACTION_KINDS = new Set(['approval', 'question']);
const PROMPT_STATES = new Set(Object.keys(PROMPT_RANK));
const FRAME_KINDS = new Set(['text', 'thinking', 'tool', 'notice']);
/** 只做浅层形状校验：任一 op 解析失败应跳过，不应让整批 throw。 */
function knownOp(op: unknown): op is TranscriptOp {
  if (!isRecord(op) || typeof op.op !== 'string') return false;
  switch (op.op) {
    case 'reset':
      return (
        typeof op.agentId === 'string' &&
        isRecord(op.snapshot) &&
        Array.isArray(op.snapshot.items) &&
        Array.isArray(op.snapshot.tasks) &&
        isRecord(op.snapshot.meta)
      );
    case 'turn.upsert':
      return (
        isRecord(op.turn) &&
        typeof op.turn.turnId === 'string' &&
        typeof op.turn.state === 'string' &&
        TURN_STATES.has(op.turn.state) &&
        isRecord(op.turn.origin) &&
        typeof op.turn.origin.kind === 'string'
      );
    case 'step.upsert':
      return (
        typeof op.turnId === 'string' &&
        isRecord(op.step) &&
        typeof op.step.stepId === 'string' &&
        typeof op.step.state === 'string' &&
        STEP_STATES.has(op.step.state)
      );
    case 'frame.upsert': {
      if (
        typeof op.turnId !== 'string' ||
        typeof op.stepId !== 'string' ||
        !isRecord(op.frame) ||
        typeof op.frame.frameId !== 'string' ||
        typeof op.frame.kind !== 'string' ||
        !FRAME_KINDS.has(op.frame.kind)
      ) {
        return false;
      }
      if (op.frame.kind === 'text' || op.frame.kind === 'thinking') return typeof op.frame.text === 'string';
      if (op.frame.kind === 'tool') return typeof op.frame.toolCallId === 'string' && typeof op.frame.state === 'string';
      return typeof op.frame.message === 'string';
    }
    case 'append': {
      const target = op.target;
      if (!isRecord(target) || typeof op.text !== 'string') return false;
      if (typeof op.offset !== 'number' || !Number.isInteger(op.offset) || op.offset < 0) return false;
      if (target.type === 'frame') {
        return typeof target.turnId === 'string' && typeof target.stepId === 'string' && typeof target.frameId === 'string';
      }
      return target.type === 'task' && typeof target.taskId === 'string';
    }
    case 'marker.upsert':
      return isRecord(op.item) && typeof op.item.markerId === 'string' && typeof op.item.marker === 'string';
    case 'taskref.upsert':
      return isRecord(op.item) && typeof op.item.refId === 'string' && typeof op.item.taskId === 'string';
    case 'task.upsert':
      return (
        isRecord(op.task) &&
        typeof op.task.taskId === 'string' &&
        typeof op.task.kind === 'string' &&
        TASK_KINDS.has(op.task.kind) &&
        typeof op.task.state === 'string' &&
        TASK_STATES.has(op.task.state)
      );
    case 'interaction.upsert':
      return (
        isRecord(op.interaction) &&
        typeof op.interaction.interactionId === 'string' &&
        typeof op.interaction.interactionKind === 'string' &&
        INTERACTION_KINDS.has(op.interaction.interactionKind) &&
        typeof op.interaction.state === 'string' &&
        INTERACTION_STATES.has(op.interaction.state)
      );
    case 'attachment.upsert':
      return isRecord(op.attachment) && typeof op.attachment.attachmentId === 'string';
    case 'todo.upsert':
      return isRecord(op.todo) && typeof op.todo.todoId === 'string' && Array.isArray(op.todo.items);
    case 'prompt.upsert':
      return (
        isRecord(op.prompt) &&
        typeof op.prompt.promptId === 'string' &&
        typeof op.prompt.status === 'string' &&
        PROMPT_STATES.has(op.prompt.status)
      );
    case 'meta.merge':
      return (
        isRecord(op.meta) &&
        (op.meta.modes === undefined || op.meta.modes === null || isRecord(op.meta.modes)) &&
        (op.meta.agent === undefined || isRecord(op.meta.agent)) &&
        (op.meta.goal === undefined || op.meta.goal === null || isRecord(op.meta.goal))
      );
    case 'items.remove':
      return Array.isArray(op.ids) && op.ids.every((id) => typeof id === 'string');
    default:
      return false;
  }
}

export class KapTranscriptStore {
  private readonly agents = new Map<string, KapAgentState>();
  private readonly frameOwners = new Map<string, Map<string, FrameOwner>>();

  applyReset(agentId: string, snapshot: TranscriptSnapshot, seq: number): KapApplyResult {
    const id = normalizeAgentId(agentId);
    if (!id) return emptyResult();
    const previous = this.agents.get(id);
    const next = emptyState(id);
    const validSeq = normalizeSeq(seq);
    next.seeded = true;
    next.watermark = validSeq ?? previous?.watermark ?? 0;
    next.lastSeen = Math.max(previous?.lastSeen ?? 0, validSeq ?? 0);
    seedSnapshot(next, snapshot);
    this.agents.set(id, next);
    this.frameOwners.delete(id);
    return { applied: 0, changed: changedKeysForSnapshot(snapshot) };
  }

  applyOps(agentId: string, ops: TranscriptOp[], seq: number): KapApplyResult {
    const id = normalizeAgentId(agentId);
    if (!id || !Array.isArray(ops)) return emptyResult();
    if (ops.length > MAX_TRANSCRIPT_OPS) return emptyResult();
    if (exceedsTextLimit(ops, MAX_TRANSCRIPT_OP_TEXT)) return emptyResult();

    let state = this.agents.get(id);
    if (!state) {
      state = emptyState(id);
      this.agents.set(id, state);
    }

    const validSeq = normalizeSeq(seq);
    if (validSeq !== undefined) {
      state.lastSeen = Math.max(state.lastSeen, validSeq);
      if (validSeq <= state.watermark) return emptyResult();
    }

    let gap: KapApplyGap | undefined;
    if (validSeq !== undefined && validSeq > state.watermark + 1) {
      gap = { expected: state.watermark + 1, got: validSeq };
      state.gapStreak += 1;
    } else if (validSeq !== undefined) {
      state.gapStreak = 0;
    }

    const changed = new Set<string>();
    let applied = 0;
    let resetInOps: TranscriptSnapshot | undefined;
    for (const raw of ops) {
      const candidate: unknown = raw;
      // 未知 op 与解析失败都只跳过该条；绝不把原始帧带出 store。
      if (!isRecord(candidate) || typeof candidate.op !== 'string' || !knownOp(candidate)) continue;
      this.applyOne(id, state, candidate, changed);
      state = this.agents.get(id) ?? state;
      if (candidate.op === 'reset') resetInOps = candidate.snapshot;
      applied += 1;
    }
    if (validSeq !== undefined) {
      state.lastSeen = Math.max(state.lastSeen, validSeq);
      // 跳号批次只应用、不推进 watermark；reset 快照可自愈，才允许以本批 seq 重建水位。
      if (!gap || resetInOps) state.watermark = validSeq;
      if (resetInOps) state.gapStreak = 0;
    }
    const result: KapApplyResult = { applied, changed };
    if (gap) result.gap = gap;
    if (resetInOps) result.resetInOps = resetInOps;
    return result;
  }

  stateOf(agentId: string): Readonly<KapAgentState> | undefined {
    return this.agents.get(agentId);
  }

  watermarkOf(agentId: string): number | undefined {
    return this.agents.get(agentId)?.watermark;
  }

  watermarks(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [agentId, state] of this.agents) if (state.watermark > 0) out[agentId] = state.watermark;
    return out;
  }

  bindLocalTurn(agentId: string, wireTurnId: string, localTurn: number): void {
    if (agentId.length === 0) return;
    let state = this.agents.get(agentId);
    if (!state) {
      state = emptyState(agentId);
      this.agents.set(agentId, state);
    }
    state.localTurnByWire.set(wireTurnId, localTurn);
    const turn = state.turns.get(wireTurnId);
    if (turn) turn.localTurn = localTurn;
  }

  localTurnOf(agentId: string, wireTurnId: string): number | undefined {
    return this.agents.get(agentId)?.localTurnByWire.get(wireTurnId);
  }

  resetAll(): void {
    this.agents.clear();
    this.frameOwners.clear();
  }

  removeAgent(agentId: string): void {
    this.agents.delete(agentId);
    this.frameOwners.delete(agentId);
  }

  private ownerMap(agentId: string): Map<string, FrameOwner> {
    let owners = this.frameOwners.get(agentId);
    if (!owners) {
      owners = new Map();
      this.frameOwners.set(agentId, owners);
    }
    return owners;
  }

  private applyOne(agentId: string, state: KapAgentState, op: TranscriptOp, changed: Set<string>): void {
    switch (op.op) {
      case 'reset': {
        const next = emptyState(agentId);
        next.seeded = true;
        next.watermark = state.watermark;
        next.lastSeen = state.lastSeen;
        seedSnapshot(next, op.snapshot);
        this.agents.set(agentId, next);
        this.frameOwners.delete(agentId);
        for (const key of changedKeysForSnapshot(op.snapshot)) changed.add(key);
        return;
      }
      case 'turn.upsert':
        this.applyTurn(state, op.turn, changed);
        return;
      case 'step.upsert':
        this.applyStep(state, op.turnId, op.step, changed);
        return;
      case 'frame.upsert':
        this.applyFrame(agentId, state, op.turnId, op.stepId, op.frame, changed);
        return;
      case 'append':
        this.applyAppend(agentId, state, op.target, op.offset, op.text, changed);
        return;
      case 'marker.upsert': {
        const previous = state.markers.get(op.item.markerId);
        if (
          previous &&
          previous.marker === op.item.marker &&
          previous.at === op.item.at &&
          sameJson(previous.payload, op.item.payload)
        ) {
          return;
        }
        state.markers.set(op.item.markerId, op.item);
        changed.add(`marker:${op.item.markerId}`);
        return;
      }
      case 'taskref.upsert': {
        const previous = state.taskRefs.get(op.item.refId);
        if (previous && sameJson(previous, op.item)) return;
        state.taskRefs.set(op.item.refId, op.item);
        changed.add(`taskref:${op.item.refId}`);
        return;
      }
      case 'task.upsert':
        this.applyTask(state, op.task, changed);
        return;
      case 'interaction.upsert':
        this.applyInteraction(state, op.interaction, changed);
        return;
      case 'attachment.upsert': {
        const previous = state.attachments.get(op.attachment.attachmentId);
        if (previous && sameJson(previous, op.attachment)) return;
        state.attachments.set(op.attachment.attachmentId, op.attachment);
        changed.add(`attachment:${op.attachment.attachmentId}`);
        return;
      }
      case 'todo.upsert': {
        const previous = state.todos.get(op.todo.todoId);
        if (previous && sameJson(previous, op.todo)) return;
        state.todos.set(op.todo.todoId, op.todo);
        changed.add(`todo:${op.todo.todoId}`);
        return;
      }
      case 'prompt.upsert':
        this.applyPrompt(state, op.prompt, changed);
        return;
      case 'meta.merge':
        this.applyMeta(state, op.meta, changed);
        return;
      case 'items.remove':
        this.applyItemsRemove(agentId, state, op.ids, changed);
        return;
    }
  }

  private ensureTurn(state: KapAgentState, turnId: string): KapTurnState {
    const existing = state.turns.get(turnId);
    if (existing) return existing;
    const header: TranscriptTurn = {
      kind: 'turn',
      turnId,
      ordinal: wireTurnOrdinal(turnId),
      state: 'running',
      origin: { kind: 'other' },
      steps: [],
    };
    const turn: KapTurnState = {
      header,
      localTurn: state.localTurnByWire.get(turnId),
      startedEmitted: false,
      endedEmitted: false,
    };
    state.turns.set(turnId, turn);
    return turn;
  }

  private ensureStep(state: KapAgentState, turnId: string, stepId: string): KapStepState {
    this.ensureTurn(state, turnId);
    const existing = state.steps.get(stepId);
    if (existing) return existing;
    const header: TranscriptStep = {
      kind: 'step',
      stepId,
      turnId,
      ordinal: stepOrdinal(stepId),
      state: 'running',
      frames: [],
    };
    const step: KapStepState = { header };
    state.steps.set(stepId, step);
    return step;
  }

  private applyTurn(state: KapAgentState, incoming: TranscriptTurn, changed: Set<string>): void {
    const existing = state.turns.get(incoming.turnId);
    const previousState = existing?.header.state;
    let nextState = incoming.state;
    if (
      existing &&
      (TURN_RANK[incoming.state] < TURN_RANK[existing.header.state] ||
        (TURN_RANK[existing.header.state] === 2 &&
          TURN_RANK[incoming.state] === 2 &&
          existing.header.state !== incoming.state))
    ) {
      nextState = existing.header.state;
    }
    const header: TranscriptTurn = { ...incoming, state: nextState, steps: existing?.header.steps ?? [] };
    const turn: KapTurnState =
      existing ?? {
        header,
        localTurn: state.localTurnByWire.get(incoming.turnId),
        startedEmitted: false,
        endedEmitted: false,
      };
    turn.header = header;
    if (!existing) {
      if (nextState === 'running' && header.origin.kind !== 'compaction') turn.startedEmitted = true;
    } else if (previousState !== nextState) {
      if (nextState === 'running' && !turn.startedEmitted && header.origin.kind !== 'compaction') {
        turn.startedEmitted = true;
      }
      if (isTerminalTurn(nextState) && !turn.endedEmitted && turn.startedEmitted) turn.endedEmitted = true;
    }
    state.turns.set(incoming.turnId, turn);
    changed.add(`turn:${incoming.turnId}`);
  }

  private applyStep(state: KapAgentState, turnId: string, incoming: TranscriptStep, changed: Set<string>): void {
    const step = this.ensureStep(state, turnId, incoming.stepId);
    const previousState = step.header.state;
    const nextState =
      STEP_RANK[incoming.state] < STEP_RANK[previousState] ? previousState : incoming.state;
    step.header = { ...incoming, turnId, state: nextState, frames: step.header.frames };
    const usage = incoming.usage;
    if (usage) {
      step.lastUsageDelta = step.usageSeen ? usageDelta(usage, step.usageSeen) : { ...usage };
      step.usageSeen = { ...usage };
      step.usageEmitted = true;
    }
    if (incoming.retry) {
      const key = `${incoming.retry.failedAttempt}:${incoming.retry.nextAttempt}:${incoming.retry.maxAttempts}:${incoming.retry.delayMs}:${incoming.retry.errorName}:${incoming.retry.statusCode ?? ''}`;
      if (step.retrySeen !== key) step.retrySeen = key;
    }
    changed.add(`step:${incoming.stepId}`);
  }

  private applyFrame(
    agentId: string,
    state: KapAgentState,
    turnId: string,
    stepId: string,
    incoming: TranscriptFrame,
    changed: Set<string>,
  ): void {
    this.ensureStep(state, turnId, stepId);
    const previous = state.frames.get(incoming.frameId);
    if (incoming.kind === 'text' || incoming.kind === 'thinking') {
      const role = incoming.kind === 'text' ? incoming.role : undefined;
      const committed = previous?.committedText ?? '';
      const emitted = previous?.emittedChars ?? 0;
      let nextCommitted = committed;
      let nextEmitted = emitted;
      if (incoming.text !== committed) {
        if (incoming.text.startsWith(committed)) {
          nextCommitted = incoming.text;
          nextEmitted = incoming.text.length;
        } else {
          nextCommitted = incoming.text;
          nextEmitted = role === 'user' ? incoming.text.length : Math.min(emitted, incoming.text.length);
        }
      }
      state.frames.set(incoming.frameId, {
        frame: incoming,
        committedText: nextCommitted,
        emittedChars: nextEmitted,
        role,
        toolStarted: previous?.toolStarted ?? false,
        toolTerminal: previous?.toolTerminal ?? false,
        lastProgressLine: previous?.lastProgressLine,
        lastOutput: previous?.lastOutput,
      });
    } else if (incoming.kind === 'tool') {
      if (previous?.toolTerminal && incoming.state === 'running') return;
      const toolCallId = incoming.toolCallId.length > 0 ? incoming.toolCallId : incoming.frameId;
      const terminal = incoming.state === 'done' || incoming.state === 'error';
      const wasTool = previous?.frame.kind === 'tool';
      const progressLine = lastLine(incoming.progress?.text);
      state.frames.set(incoming.frameId, {
        frame: { ...incoming, toolCallId },
        committedText: previous?.committedText ?? '',
        emittedChars: previous?.emittedChars ?? 0,
        role: previous?.role,
        toolStarted: !wasTool || previous.toolStarted,
        toolTerminal: (wasTool && previous.toolTerminal) || terminal,
        lastProgressLine: progressLine ?? previous?.lastProgressLine,
        lastOutput: incoming.output !== undefined ? stringifyOutputFull(incoming.output) : previous?.lastOutput,
      });
    } else {
      state.frames.set(incoming.frameId, {
        frame: incoming,
        committedText: previous?.committedText ?? '',
        emittedChars: previous?.emittedChars ?? 0,
        role: previous?.role,
        toolStarted: false,
        toolTerminal: false,
      });
    }
    this.ownerMap(agentId).set(incoming.frameId, { turnId, stepId });
    changed.add(`frame:${incoming.frameId}`);
  }

  private applyAppend(
    agentId: string,
    state: KapAgentState,
    target: Extract<TranscriptOp, { op: 'append' }>['target'],
    offset: number,
    text: string,
    changed: Set<string>,
  ): void {
    if (target.type === 'frame') {
      const owner = this.frameOwners.get(agentId)?.get(target.frameId);
      const frameState = state.frames.get(target.frameId);
      if (!owner || !frameState || (frameState.frame.kind !== 'text' && frameState.frame.kind !== 'thinking')) return;
      const result = appendAtOffset(frameState.committedText, offset, text);
      if (!result.ok || result.next === frameState.committedText) return;
      const frame: TranscriptFrame =
        frameState.frame.kind === 'text'
          ? { ...frameState.frame, text: result.next }
          : { ...frameState.frame, text: result.next };
      state.frames.set(target.frameId, {
        ...frameState,
        frame,
        committedText: result.next,
        emittedChars: result.next.length,
      });
      changed.add(`frame:${target.frameId}`);
      return;
    }
    const task = state.tasks.get(target.taskId);
    if (!task) return;
    const result = appendAtOffset(task.outputTail ?? '', offset, text);
    if (!result.ok || result.next === (task.outputTail ?? '')) return;
    state.tasks.set(target.taskId, { ...task, outputTail: result.next });
    changed.add(`task:${target.taskId}`);
  }

  private applyTask(state: KapAgentState, incoming: TranscriptTask, changed: Set<string>): void {
    const task = normalizeTask(incoming);
    const previous = state.tasks.get(task.taskId);
    if (previous) {
      if (
        TASK_RANK[task.state] < TASK_RANK[previous.state] ||
        (TASK_RANK[previous.state] === 1 && TASK_RANK[task.state] === 1 && previous.state !== task.state)
      ) {
        return;
      }
      if (taskEquals(previous, task)) return;
    }
    state.tasks.set(task.taskId, task);
    changed.add(`task:${task.taskId}`);
  }

  private applyInteraction(
    state: KapAgentState,
    incoming: TranscriptInteraction,
    changed: Set<string>,
  ): void {
    const previous = state.interactions.get(incoming.interactionId);
    if (previous) {
      if (
        INTERACTION_RANK[incoming.state] < INTERACTION_RANK[previous.state] ||
        (INTERACTION_RANK[previous.state] === 1 &&
          INTERACTION_RANK[incoming.state] === 1 &&
          previous.state !== incoming.state)
      ) {
        return;
      }
      if (
        previous.state === incoming.state &&
        previous.interactionKind === incoming.interactionKind &&
        sameJson(previous.request, incoming.request) &&
        sameJson(previous.response, incoming.response)
      ) {
        return;
      }
    }
    state.interactions.set(incoming.interactionId, incoming);
    changed.add(`interaction:${incoming.interactionId}`);
  }

  private applyPrompt(state: KapAgentState, incoming: TranscriptPrompt, changed: Set<string>): void {
    const previous = state.prompts.get(incoming.promptId);
    if (previous && sameJson(previous, incoming)) return;
    if (
      previous &&
      (PROMPT_RANK[incoming.status] < PROMPT_RANK[previous.status] ||
        (PROMPT_RANK[previous.status] === 1 &&
          PROMPT_RANK[incoming.status] === 1 &&
          previous.status !== incoming.status))
    ) {
      return;
    }
    state.prompts.set(incoming.promptId, incoming);
    changed.add(`prompt:${incoming.promptId}`);
  }

  private applyMeta(state: KapAgentState, incoming: TranscriptMetaMerge, changed: Set<string>): void {
    const previous = state.meta;
    let modes = previous.modes;
    if (incoming.modes !== undefined) {
      modes = {
        plan: incoming.modes.plan === null ? undefined : (incoming.modes.plan ?? previous.modes?.plan),
        swarm: incoming.modes.swarm === null ? undefined : (incoming.modes.swarm ?? previous.modes?.swarm),
        tower: incoming.modes.tower === null ? undefined : (incoming.modes.tower ?? previous.modes?.tower),
      };
      if (modes.plan === undefined && modes.swarm === undefined && modes.tower === undefined) modes = undefined;
    }
    const next: TranscriptMeta = {
      goal: incoming.goal === undefined ? previous.goal : incoming.goal === null ? undefined : incoming.goal,
      modes,
      activity: incoming.activity ?? previous.activity,
      agent: incoming.agent !== undefined ? { ...previous.agent, ...incoming.agent } : previous.agent,
    };
    if (sameJson(previous, next)) return;
    state.meta = next;
    if (next.activity !== undefined) state.activity = next.activity;
    if (next.agent?.phase !== undefined) state.phase = next.agent.phase;
    changed.add('meta');
  }

  private applyItemsRemove(
    agentId: string,
    state: KapAgentState,
    ids: readonly string[],
    changed: Set<string>,
  ): void {
    const drop = new Set(ids);
    const ownerMap = this.frameOwners.get(agentId);
    for (const [turnId, turn] of state.turns) {
      if (!drop.has(turnId)) continue;
      const toolCallIds = new Set<string>();
      if (ownerMap) {
        for (const [frameId, owner] of ownerMap) {
          if (owner.turnId !== turnId) continue;
          const frame = state.frames.get(frameId);
          if (frame?.frame.kind === 'tool') toolCallIds.add(frame.frame.toolCallId);
          state.frames.delete(frameId);
          ownerMap.delete(frameId);
        }
      }
      for (const [stepId, step] of state.steps) if (step.header.turnId === turnId) state.steps.delete(stepId);
      for (const [interactionId, interaction] of state.interactions) {
        if (interaction.toolCallId !== undefined && toolCallIds.has(interaction.toolCallId)) {
          state.interactions.delete(interactionId);
          changed.add(`interaction:${interactionId}`);
        }
      }
      state.turns.delete(turnId);
      state.localTurnByWire.delete(turnId);
      changed.add(`turn:${turnId}`);
      if (turn.header.state === 'running') changed.add('turn.live-removed');
    }
    for (const markerId of [...state.markers.keys()]) {
      if (drop.has(markerId)) {
        state.markers.delete(markerId);
        changed.add(`marker:${markerId}`);
      }
    }
    for (const refId of [...state.taskRefs.keys()]) {
      if (drop.has(refId)) {
        state.taskRefs.delete(refId);
        changed.add(`taskref:${refId}`);
      }
    }
  }
}
