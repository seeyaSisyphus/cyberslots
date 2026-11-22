/**
 * KapTranscriptStore — KAP Conversation v1（kimi-code 2.7.2 / KAP 1.0）逐 agent 实体存储。
 *
 * 与上游 `packages/kap-server/src/protocol/conversation.ts` 精确对齐：
 * - 以 `turn_id` 为 turn 主键、`item_id` 为 item 主键，保留 `ordinal` 顺序；
 * - 无 seq/watermark 游标，重连由服务端推送最新 `turns` 页自洽取代；
 * - 任务台账保留 `TASK_RANK` 终态单调保护（不降级）。
 * - 零 electron / 零 IO。
 */

import type {
  ConversationItem,
  ConversationRetryState,
  ConversationStepSummary,
  ConversationToolCallItem,
  ConversationTurn,
  ConversationTurnHeader,
  KapAgentFeedFrame,
  KapGoalFeedState,
  TranscriptTask,
  TranscriptTaskState,
} from './kapTranscriptTypes';

export interface KapStoredTurn {
  header: ConversationTurnHeader;
  openerPromptIds: string[];
  items: Map<string, ConversationItem>;
  itemOrder: string[];
  localTurn?: number;
}

export interface KapConvAgentState {
  agentId: string;
  seeded: boolean;
  seedMaxOrdinal: number;
  hasMore: boolean;
  turns: Map<string, KapStoredTurn>;
  tasks: Map<string, TranscriptTask>;
  agentFeed?: KapAgentFeedFrame;
  goal?: KapGoalFeedState | null;
  todoKey?: string;
}

export interface KapTurnsPageApplyResult {
  wasSeeded: boolean;
  removedTurns: KapStoredTurn[];
  turns: KapStoredTurn[];
}

export interface KapTranscriptStoreLike {
  reset(): void;
  stateOf(agentId: string): Readonly<KapConvAgentState> | undefined;
  allAgents(): string[];
  turnOrdinal(agentId: string, turnId: string): number | undefined;
  applyTurnsPage(agentId: string, turns: ConversationTurn[], hasMore: boolean): KapTurnsPageApplyResult;
  applyTurnHeader(agentId: string, header: ConversationTurnHeader): KapStoredTurn;
  applyTurnUpdated(
    agentId: string,
    turnId: string,
    step?: ConversationStepSummary,
    retry?: ConversationRetryState,
    hasRetryKey?: boolean,
  ): KapStoredTurn | undefined;
  applyItem(agentId: string, turnId: string, item: ConversationItem): KapStoredTurn | undefined;
  applyItemUpdated(
    agentId: string,
    turnId: string,
    itemId: string,
    set: Partial<Omit<ConversationToolCallItem, 'type' | 'item_id'>>,
  ): ConversationToolCallItem | undefined;
  applyItemDelta(
    agentId: string,
    turnId: string,
    itemId: string,
    field: 'text' | 'input_text' | 'output',
    delta: string,
  ): { item: ConversationItem } | undefined;
  applyItemRemoved(agentId: string, turnId: string, itemId: string): boolean;
  applyTurnsRemoved(agentId: string, turnIds: readonly string[]): KapStoredTurn[];
  applyAgentFeed(agentId: string, frame: KapAgentFeedFrame): { prev?: KapAgentFeedFrame; next: KapAgentFeedFrame };
  localTurn(agentId: string, wireTurnId: string): number | undefined;
  setLocalTurn(agentId: string, wireTurnId: string, localTurn: number): void;
}

const TASK_RANK: Record<TranscriptTaskState, number> = {
  running: 0,
  completed: 1,
  failed: 1,
  killed: 1,
  timed_out: 1,
  lost: 1,
};

function mergeSteps(
  existing: readonly ConversationStepSummary[],
  incoming: readonly ConversationStepSummary[],
): ConversationStepSummary[] {
  const byIndex = new Map<number, ConversationStepSummary>();
  for (const s of existing) byIndex.set(s.index, s);
  for (const s of incoming) byIndex.set(s.index, { ...s });
  return [...byIndex.values()].sort((a, b) => a.index - b.index);
}

function buildStoredTurn(turn: ConversationTurn, prevLocalTurn?: number): KapStoredTurn {
  const items = new Map<string, ConversationItem>();
  const itemOrder: string[] = [];
  const openerPromptIds: string[] = [];
  for (const rawItem of turn.items) {
    const item = { ...rawItem };
    items.set(item.item_id, item);
    itemOrder.push(item.item_id);
    if (item.type === 'user_message' && item.placement === 'opener' && Array.isArray(item.prompt_ids)) {
      openerPromptIds.push(...item.prompt_ids);
    }
  }
  return {
    header: {
      turn_id: turn.turn_id,
      ordinal: turn.ordinal,
      kind: turn.kind,
      status: turn.status,
      ...(turn.outcome === undefined ? {} : { outcome: turn.outcome }),
      ...(turn.end_reason === undefined ? {} : { end_reason: turn.end_reason }),
      ...(turn.error === undefined ? {} : { error: turn.error }),
      ...(turn.retry === undefined ? {} : { retry: turn.retry }),
      ...(turn.turn_number === undefined ? {} : { turn_number: turn.turn_number }),
      started_at: turn.started_at,
      ...(turn.ended_at === undefined ? {} : { ended_at: turn.ended_at }),
      ...(turn.duration_ms === undefined ? {} : { duration_ms: turn.duration_ms }),
      ...(turn.usage === undefined ? {} : { usage: turn.usage }),
      steps: Array.isArray(turn.steps) ? turn.steps.map((s) => ({ ...s })) : [],
    },
    openerPromptIds,
    items,
    itemOrder,
    ...(prevLocalTurn === undefined ? {} : { localTurn: prevLocalTurn }),
  };
}

/** 字符串偏移拼接（仅供兼容性辅助与测试复用）。 */
export function appendAtOffset(
  current: string,
  offset: number,
  text: string,
): { ok: true; next: string; appended: string } | { ok: false; gap: { expected: number; got: number } } {
  const len = current.length;
  if (offset > len || offset < 0) return { ok: false, gap: { expected: len, got: offset } };
  if (offset === len) return { ok: true, next: current + text, appended: text };
  const overlapEnd = Math.min(len, offset + text.length);
  const existing = current.slice(offset, overlapEnd);
  const incomingPrefix = text.slice(0, overlapEnd - offset);
  if (existing !== incomingPrefix) return { ok: false, gap: { expected: len, got: offset } };
  const appended = text.slice(overlapEnd - offset);
  return { ok: true, next: current + appended, appended };
}

export class KapTranscriptStore implements KapTranscriptStoreLike {
  private readonly agents = new Map<string, KapConvAgentState>();

  reset(): void {
    this.agents.clear();
  }

  stateOf(agentId: string): Readonly<KapConvAgentState> | undefined {
    return this.agents.get(agentId);
  }

  allAgents(): string[] {
    return [...this.agents.keys()];
  }

  turnOrdinal(agentId: string, turnId: string): number | undefined {
    return this.agents.get(agentId)?.turns.get(turnId)?.header.ordinal;
  }

  localTurn(agentId: string, wireTurnId: string): number | undefined {
    return this.agents.get(agentId)?.turns.get(wireTurnId)?.localTurn;
  }

  setLocalTurn(agentId: string, wireTurnId: string, localTurn: number): void {
    const turn = this.agents.get(agentId)?.turns.get(wireTurnId);
    if (turn) turn.localTurn = localTurn;
  }

  applyTurnsPage(agentId: string, turns: ConversationTurn[], hasMore: boolean): KapTurnsPageApplyResult {
    const state = this.ensureAgent(agentId);
    const wasSeeded = state.seeded;
    const sorted = [...turns].sort((a, b) => a.ordinal - b.ordinal);
    const incomingIds = new Set(sorted.map((t) => t.turn_id));
    const minOrdinal = sorted.length > 0 ? sorted[0]!.ordinal : Infinity;

    const removedTurns: KapStoredTurn[] = [];
    for (const [turnId, prev] of [...state.turns]) {
      if (incomingIds.has(turnId)) continue;
      if (!hasMore || prev.header.ordinal >= minOrdinal) {
        removedTurns.push(prev);
        state.turns.delete(turnId);
      }
    }

    const storedTurns: KapStoredTurn[] = [];
    for (const raw of sorted) {
      const prev = state.turns.get(raw.turn_id);
      const next = buildStoredTurn(raw, prev?.localTurn);
      state.turns.set(raw.turn_id, next);
      storedTurns.push(next);
    }

    if (!wasSeeded) {
      state.seeded = true;
      state.hasMore = hasMore;
      let maxEnded = -1;
      for (const turn of sorted) {
        if (turn.status === 'ended' && turn.ordinal > maxEnded) maxEnded = turn.ordinal;
      }
      state.seedMaxOrdinal = maxEnded;
    }
    return { wasSeeded, removedTurns, turns: storedTurns };
  }

  applyTurnHeader(agentId: string, header: ConversationTurnHeader): KapStoredTurn {
    const state = this.ensureAgent(agentId);
    const existing = state.turns.get(header.turn_id);
    if (existing) {
      existing.header = {
        ...header,
        steps: mergeSteps(existing.header.steps, Array.isArray(header.steps) ? header.steps : []),
      };
      return existing;
    }
    const created: KapStoredTurn = {
      header: {
        ...header,
        steps: Array.isArray(header.steps) ? header.steps.map((s) => ({ ...s })) : [],
      },
      openerPromptIds: [],
      items: new Map(),
      itemOrder: [],
    };
    state.turns.set(header.turn_id, created);
    return created;
  }

  applyTurnUpdated(
    agentId: string,
    turnId: string,
    step?: ConversationStepSummary,
    retry?: ConversationRetryState,
    hasRetryKey = retry !== undefined,
  ): KapStoredTurn | undefined {
    const turn = this.agents.get(agentId)?.turns.get(turnId);
    if (!turn) return undefined;
    if (step) {
      turn.header.steps = mergeSteps(turn.header.steps, [step]);
    }
    if (retry !== undefined) {
      turn.header.retry = retry;
    } else if (hasRetryKey) {
      delete turn.header.retry;
    } else {
      // Conversation v1 spec: `turn.updated` with retry omitted clears retry.
      delete turn.header.retry;
    }
    return turn;
  }

  applyItem(agentId: string, turnId: string, rawItem: ConversationItem): KapStoredTurn | undefined {
    const turn = this.agents.get(agentId)?.turns.get(turnId);
    if (!turn) return undefined;
    const item = { ...rawItem };
    if (!turn.items.has(item.item_id)) turn.itemOrder.push(item.item_id);
    turn.items.set(item.item_id, item);
    if (item.type === 'user_message' && item.placement === 'opener' && Array.isArray(item.prompt_ids)) {
      turn.openerPromptIds = [...item.prompt_ids];
    }
    return turn;
  }

  applyItemUpdated(
    agentId: string,
    turnId: string,
    itemId: string,
    set: Partial<Omit<ConversationToolCallItem, 'type' | 'item_id'>>,
  ): ConversationToolCallItem | undefined {
    const turn = this.agents.get(agentId)?.turns.get(turnId);
    const prev = turn?.items.get(itemId);
    if (!turn || !prev || prev.type !== 'tool_call') return undefined;
    const next: ConversationToolCallItem = { ...prev, ...set };
    turn.items.set(itemId, next);
    return next;
  }

  applyItemDelta(
    agentId: string,
    turnId: string,
    itemId: string,
    field: 'text' | 'input_text' | 'output',
    delta: string,
  ): { item: ConversationItem } | undefined {
    const turn = this.agents.get(agentId)?.turns.get(turnId);
    const item = turn?.items.get(itemId);
    if (!item) return undefined;
    if (field === 'text' && (item.type === 'assistant_message' || item.type === 'reasoning')) {
      const next = { ...item, text: item.text + delta };
      turn!.items.set(itemId, next);
      return { item: next };
    }
    if (item.type === 'tool_call') {
      if (field === 'input_text') {
        const next: ConversationToolCallItem = { ...item, input_text: (item.input_text ?? '') + delta };
        turn!.items.set(itemId, next);
        return { item: next };
      }
      if (field === 'output') {
        const next: ConversationToolCallItem = { ...item, output: (item.output ?? '') + delta };
        turn!.items.set(itemId, next);
        return { item: next };
      }
    }
    return undefined;
  }

  applyItemRemoved(agentId: string, turnId: string, itemId: string): boolean {
    const turn = this.agents.get(agentId)?.turns.get(turnId);
    if (!turn || !turn.items.has(itemId)) return false;
    turn.items.delete(itemId);
    const idx = turn.itemOrder.indexOf(itemId);
    if (idx >= 0) turn.itemOrder.splice(idx, 1);
    return true;
  }

  applyTurnsRemoved(agentId: string, turnIds: readonly string[]): KapStoredTurn[] {
    const state = this.agents.get(agentId);
    if (!state) return [];
    const removed: KapStoredTurn[] = [];
    for (const id of turnIds) {
      const turn = state.turns.get(id);
      if (turn) {
        removed.push(turn);
        state.turns.delete(id);
      }
    }
    return removed;
  }

  applyAgentFeed(agentId: string, frame: KapAgentFeedFrame): { prev?: KapAgentFeedFrame; next: KapAgentFeedFrame } {
    const state = this.ensureAgent(agentId);
    const prev = state.agentFeed;
    state.agentFeed = frame;
    return { prev, next: frame };
  }

  setTasks(agentId: string, tasks: TranscriptTask[]): void {
    const state = this.ensureAgent(agentId);
    state.tasks.clear();
    for (const raw of tasks) {
      const t = normalizeStoreTask(raw);
      state.tasks.set(t.taskId, t);
    }
  }

  upsertTask(agentId: string, raw: TranscriptTask): TranscriptTask {
    const state = this.ensureAgent(agentId);
    const task = normalizeStoreTask(raw);
    const prev = state.tasks.get(task.taskId);
    if (prev) {
      if (
        TASK_RANK[task.state] < TASK_RANK[prev.state] ||
        (TASK_RANK[prev.state] === 1 && TASK_RANK[task.state] === 1 && prev.state !== task.state)
      ) {
        return prev;
      }
    }
    state.tasks.set(task.taskId, task);
    return task;
  }

  private ensureAgent(agentId: string): KapConvAgentState {
    let state = this.agents.get(agentId);
    if (!state) {
      state = {
        agentId,
        seeded: false,
        seedMaxOrdinal: -1,
        hasMore: false,
        turns: new Map(),
        tasks: new Map(),
      };
      this.agents.set(agentId, state);
    }
    return state;
  }
}

function normalizeStoreTask(task: TranscriptTask): TranscriptTask {
  return {
    ...task,
    detached: task.detached === undefined ? task.kind !== 'shell' : task.detached === true,
  };
}
