import { describe, expect, it } from 'vitest';

import type { KapAuditSummary } from './kapCommon';
import {
  buildKapInternalEvent,
  engineTurnOrdinal,
  goalToLegacySnapshot,
  KapTranscriptIngress,
  mergeGoal,
  type KapTranscriptIngressDeps,
  type StepUsage,
  type TranscriptTask,
} from './kapTranscriptIngress';
import type {
  ConversationItem,
  ConversationRetryState,
  ConversationStepSummary,
  ConversationTurn,
  ConversationTurnHeader,
  ConversationWsFrame,
  KapAgentFeedFrame,
  KapGoalFeedFrame,
  KapTodoFeedFrame,
} from './kapTranscriptTypes';
import { KapTranscriptStore } from './kapTranscriptStore';

const NOW = '2026-11-16T00:00:00.000Z';

// ------------------------------------------------------------------ harness

interface Harness {
  ingress: KapTranscriptIngress;
  store: KapTranscriptStore;
  events: Array<{ type: string; payload: Record<string, unknown> }>;
  notices: string[];
  audits: Array<{ kind: string; summary: KapAuditSummary }>;
  reconcileRequests: string[];
  detached: Array<{ toolCallId: string; interactionId?: string }>;
  resyncs: Array<{ agentId: string; reason: string }>;
  discovered: string[];
  bindCalls: Array<{ agentId: string; wireTurnId: string; promptId?: string; turnOrdinal?: number }>;
  setNow(value: number): void;
  setForegroundTurn(localTurn?: number): void;
  eventTypes(): string[];
}

function makeHarness(options: { attachedAt?: number } = {}): Harness {
  const store = new KapTranscriptStore();
  const events: Harness['events'] = [];
  const notices: string[] = [];
  const audits: Harness['audits'] = [];
  const reconcileRequests: string[] = [];
  const detached: Harness['detached'] = [];
  const resyncs: Harness['resyncs'] = [];
  const discovered: string[] = [];
  const bindCalls: Harness['bindCalls'] = [];
  const bindings = new Map<string, number>();
  let turnSeq = 0;
  let now = 10_000;
  let foregroundLocalTurn: number | undefined;
  const attachedAt = options.attachedAt ?? 1_000;

  const deps: KapTranscriptIngressDeps = {
    store,
    emit: (type, payload) => events.push({ type, payload }),
    notice: (text) => notices.push(text),
    audit: (kind, summary) => audits.push({ kind, summary }),
    sessionId: () => 'sess-1',
    noteDetachedQuestion: (toolCallId, interactionId) => detached.push({ toolCallId, interactionId }),
    requestInteractionReconcile: (id) => reconcileRequests.push(id),
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    bindTranscriptTurn: (agentId, wireTurnId, promptId, turnOrdinal) => {
      bindCalls.push({
        agentId,
        wireTurnId,
        ...(promptId ? { promptId } : {}),
        ...(turnOrdinal !== undefined ? { turnOrdinal } : {}),
      });
      const key = `${agentId}:${wireTurnId}`;
      const existing = bindings.get(key);
      if (existing !== undefined) return existing;
      turnSeq += 1;
      bindings.set(key, turnSeq);
      return turnSeq;
    },
    attachedAt: () => attachedAt,
    requestResync: (agentId, reason) => resyncs.push({ agentId, reason }),
    onChildAgentDiscovered: (agentId) => discovered.push(agentId),
    isForegroundTurn: (localTurn) => foregroundLocalTurn === localTurn,
    now: () => now,
    l: (_zh, en) => en,
  };
  const ingress = new KapTranscriptIngress(deps);
  return {
    ingress,
    store,
    events,
    notices,
    audits,
    reconcileRequests,
    detached,
    resyncs,
    discovered,
    bindCalls,
    setNow: (value) => {
      now = value;
    },
    setForegroundTurn: (localTurn) => {
      foregroundLocalTurn = localTurn;
    },
    eventTypes: () => events.map((event) => event.type),
  };
}

// ------------------------------------------------------------------ builders

function convTurn(
  turnId = 't_1',
  ordinal = 1,
  over: Partial<ConversationTurn> = {},
): ConversationTurn {
  return {
    turn_id: turnId,
    ordinal,
    kind: 'agent',
    status: 'running',
    started_at: '1970-01-01T00:00:02.000Z',
    steps: [],
    items: [],
    ...over,
  };
}

function convHeader(
  turnId = 't_1',
  ordinal = 1,
  over: Partial<ConversationTurnHeader> = {},
): ConversationTurnHeader {
  return {
    turn_id: turnId,
    ordinal,
    kind: 'agent',
    status: 'running',
    started_at: '1970-01-01T00:00:02.000Z',
    steps: [],
    ...over,
  };
}

const turnsFrame = (
  agentId: string,
  turns: ConversationTurn[],
  hasMore = false,
  sessionId = 'sess-1',
): ConversationWsFrame => ({
  type: 'turns',
  session_id: sessionId,
  agent_id: agentId,
  event_created_at: NOW,
  turns,
  has_more: hasMore,
});

const turnFrame = (
  type: 'turn.started' | 'turn.ended',
  turn: ConversationTurnHeader,
  agentId = 'main',
  sessionId = 'sess-1',
): ConversationWsFrame => ({
  type,
  session_id: sessionId,
  agent_id: agentId,
  event_created_at: NOW,
  turn,
});

const turnUpdatedFrame = (
  turnId: string,
  opts: { step?: ConversationStepSummary; retry?: ConversationRetryState; agentId?: string } = {},
): ConversationWsFrame => ({
  type: 'turn.updated',
  session_id: 'sess-1',
  agent_id: opts.agentId ?? 'main',
  event_created_at: NOW,
  turn_id: turnId,
  ...(opts.step === undefined ? {} : { step: opts.step }),
  ...(opts.retry === undefined ? {} : { retry: opts.retry }),
});

const itemFrame = (
  type: 'item.started' | 'item.ended',
  turnId: string,
  item: ConversationItem,
  agentId = 'main',
): ConversationWsFrame => ({
  type,
  session_id: 'sess-1',
  agent_id: agentId,
  event_created_at: NOW,
  turn_id: turnId,
  item,
});

const deltaFrame = (
  turnId: string,
  itemId: string,
  delta: string,
  field: 'text' | 'input_text' | 'output' = 'text',
  agentId = 'main',
): ConversationWsFrame => ({
  type: 'item.delta',
  session_id: 'sess-1',
  agent_id: agentId,
  event_created_at: NOW,
  turn_id: turnId,
  item_id: itemId,
  field,
  delta,
});

const agentFeed = (
  over: Partial<KapAgentFeedFrame> = {},
  agentId = 'main',
  sessionId = 'sess-1',
): KapAgentFeedFrame => ({
  type: 'agent',
  session_id: sessionId,
  agent_id: agentId,
  event_created_at: NOW,
  status: 'idle',
  compacting: false,
  plan_mode: false,
  swarm_mode: false,
  tower_mode: false,
  ...over,
});

const goalFeed = (
  goal?: KapGoalFeedFrame['goal'],
  agentId = 'main',
): KapGoalFeedFrame => ({
  type: 'goal',
  session_id: 'sess-1',
  agent_id: agentId,
  event_created_at: NOW,
  ...(goal === undefined ? {} : { goal }),
});

const todoFeed = (
  items: KapTodoFeedFrame['items'],
  agentId = 'main',
): KapTodoFeedFrame => ({
  type: 'todo',
  session_id: 'sess-1',
  agent_id: agentId,
  event_created_at: NOW,
  items,
});

function assistantItem(id = 'a1', text = 'Hello', status: 'running' | 'ended' = 'running'): ConversationItem {
  return { type: 'assistant_message', item_id: id, status, created_at: NOW, text };
}

function reasoningItem(id = 'r1', text = 'Thinking', status: 'running' | 'ended' = 'running'): ConversationItem {
  return { type: 'reasoning', item_id: id, status, created_at: NOW, started_at: NOW, text };
}

function toolItem(
  id = 'tc1',
  over: Partial<Extract<ConversationItem, { type: 'tool_call' }>> = {},
): Extract<ConversationItem, { type: 'tool_call' }> {
  return {
    type: 'tool_call',
    item_id: id,
    status: 'running',
    created_at: NOW,
    name: 'Bash',
    input: { command: 'ls' },
    started_at: NOW,
    ...over,
  };
}

function userItem(
  id = 'u1',
  placement: 'opener' | 'steer',
  promptIds: string[] = ['p1'],
): Extract<ConversationItem, { type: 'user_message' }> {
  return {
    type: 'user_message',
    item_id: id,
    status: 'ended',
    created_at: NOW,
    prompt_ids: promptIds,
    placement,
    origin: { kind: 'user' },
    text: 'prompt text',
    attachments: [],
    skills: [],
  };
}

function taskEntity(over: Partial<TranscriptTask> = {}): TranscriptTask {
  return {
    taskId: 'task-1',
    kind: 'subagent',
    state: 'running',
    detached: false,
    outputTail: '',
    ...over,
  };
}

const usage = (inputOther: number, inputCacheRead: number, inputCacheCreation: number, output: number): StepUsage => ({
  inputOther,
  inputCacheRead,
  inputCacheCreation,
  output,
});

// -------------------------------------------------------------------- tests

describe('KapTranscriptIngress 门禁与冷启动播种', () => {
  it('session 不匹配的 conversation / feed 帧直接丢弃（不写 store、不发事件）', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnsFrame('main', [convTurn('t_0', 0)], false, 'other-sess'));
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1), 'main', 'other-sess'));
    h.ingress.onAgentFeedFrame(agentFeed({ model: 'x' }, 'main', 'other-sess'));
    expect(h.store.allAgents()).toEqual([]);
    expect(h.events).toEqual([]);
  });

  it('冷启动 turns 页终态历史回合不回放正文/工具，仅对 opener prompt_ids 补发 prompt 终态', () => {
    const h = makeHarness({ attachedAt: 10_000 });
    h.ingress.onConversationFrame(
      turnsFrame('main', [
        convTurn('t_0', 0, {
          status: 'ended',
          outcome: 'completed',
          started_at: '1970-01-01T00:00:01.000Z',
          ended_at: '1970-01-01T00:00:05.000Z',
          items: [
            userItem('u0', 'opener', ['p-old']),
            assistantItem('a0', '历史答复', 'ended'),
            toolItem('tc0', { status: 'ended', outcome: 'completed', output: 'done' }),
          ],
          steps: [
            {
              index: 1,
              outcome: 'completed',
              started_at: NOW,
              usage: { input_other: 100, output: 10, input_cache_read: 0, input_cache_creation: 0 },
            },
          ],
        }),
      ]),
    );
    expect(h.eventTypes()).toEqual(['prompt.completed']);
    expect(h.events[0]?.payload).toEqual({ promptId: 'p-old', reason: 'completed' });
  });

  it('冷启动早于 attachedAt 的 running turn 先挂 skeleton，首个 live 帧才触发 turn.started 且只发一次', () => {
    const h = makeHarness({ attachedAt: 5_000 });
    h.ingress.onConversationFrame(
      turnsFrame('main', [
        convTurn('t_cold', 2, {
          status: 'running',
          started_at: '1970-01-01T00:00:02.000Z',
          items: [assistantItem('a1', '之前')],
        }),
      ]),
    );
    expect(h.eventTypes()).toEqual([]);

    h.ingress.onConversationFrame(deltaFrame('t_cold', 'a1', '之后', 'text'));
    expect(h.eventTypes()).toEqual(['turn.started', 'assistant.delta']);
    expect(h.events[1]?.payload.delta).toBe('之后');

    h.ingress.onConversationFrame(deltaFrame('t_cold', 'a1', '！', 'text'));
    expect(h.events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
  });

  it('turns.removed / 重同步缺失回合删掉在途 turn 时补发一次 turn.ended(cancelled)', () => {
    const h = makeHarness({ attachedAt: 1_000 });
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame({
      type: 'turns.removed',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      turn_ids: ['t_1'],
    });
    expect(h.eventTypes()).toEqual(['turn.started', 'turn.ended']);
    expect(h.events[1]?.payload).toMatchObject({ reason: 'cancelled' });
  });

  it('子代理 turns 不污染主代理 projection（modes/goal/todo/bind）', () => {
    const h = makeHarness({ attachedAt: 1_000 });
    h.ingress.onAgentFeedFrame(todoFeed([{ title: '主任务', status: 'in_progress' }], 'main'));
    h.ingress.onConversationFrame(turnsFrame('child-1', [convTurn('tc_0', 0, { status: 'ended' })]));
    h.ingress.onAgentFeedFrame(agentFeed({ model: 'child-m', plan_mode: true }, 'child-1'));
    expect(h.events.filter((e) => e.type === 'agent.status.updated')).toEqual([]);
  });
});

describe('KapTranscriptIngress 正文 / item.delta / step usage / user_message', () => {
  it('opener user_message 不进正文（但回补 promptId）；steer 发 prompt.steered；reasoning/assistant 区分下发', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(itemFrame('item.ended', 't_1', userItem('u-open', 'opener', ['prompt-42'])));
    h.ingress.onConversationFrame(itemFrame('item.ended', 't_1', userItem('u-steer', 'steer', ['prompt-43'])));
    h.ingress.onConversationFrame(itemFrame('item.started', 't_1', reasoningItem('r1', '想')));
    h.ingress.onConversationFrame(deltaFrame('t_1', 'r1', '清楚', 'text'));
    h.ingress.onConversationFrame(itemFrame('item.started', 't_1', assistantItem('a1', '你好')));
    h.ingress.onConversationFrame(deltaFrame('t_1', 'a1', '世界', 'text'));

    expect(h.bindCalls.some((b) => b.promptId === 'prompt-42')).toBe(true);
    expect(h.events.filter((e) => e.type === 'prompt.steered')).toHaveLength(1);
    expect(h.events.filter((e) => e.type === 'thinking.delta').map((e) => e.payload.delta)).toEqual(['想', '清楚']);
    expect(h.events.filter((e) => e.type === 'assistant.delta').map((e) => e.payload.delta)).toEqual(['你好', '世界']);
  });

  it('item.ended 幂等补发剩余后缀；缩短重写记 audit 不回退', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(itemFrame('item.started', 't_1', assistantItem('a1', 'Hello')));
    h.ingress.onConversationFrame(deltaFrame('t_1', 'a1', ' world', 'text'));
    h.ingress.onConversationFrame(itemFrame('item.ended', 't_1', assistantItem('a1', 'Hello world!', 'ended')));
    h.ingress.onConversationFrame(itemFrame('item.ended', 't_1', assistantItem('a1', 'Short', 'ended')));

    const deltas = h.events.filter((e) => e.type === 'assistant.delta').map((e) => e.payload.delta);
    expect(deltas).toEqual(['Hello', ' world', '!']);
    expect(h.audits.some((a) => a.kind === 'transcript-frame-rewrite')).toBe(true);
  });

  it('turn.updated 的 step usage 按四桶做累积差分（首次 calls=1，后续仅增量为 calls=0）', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_1', {
        step: {
          index: 1,
          outcome: 'completed',
          started_at: NOW,
          usage: { input_other: 100, input_cache_read: 50, input_cache_creation: 10, output: 20 },
        },
      }),
    );
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_1', {
        step: {
          index: 1,
          outcome: 'completed',
          started_at: NOW,
          usage: { input_other: 120, input_cache_read: 50, input_cache_creation: 15, output: 30 },
        },
      }),
    );
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_1', {
        step: {
          index: 1,
          outcome: 'completed',
          started_at: NOW,
          usage: { input_other: 120, input_cache_read: 50, input_cache_creation: 15, output: 30 },
        },
      }),
    );

    const steps = h.events.filter((e) => e.type === 'turn.step.completed');
    expect(steps).toHaveLength(2);
    expect(steps[0]?.payload).toMatchObject({ calls: 1, usage: usage(100, 50, 10, 20) });
    expect(steps[1]?.payload).toMatchObject({ calls: 0, usage: usage(20, 0, 5, 10) });
  });
});

describe('KapTranscriptIngress goal / retry / compaction / notice', () => {
  it('mergeGoal objective 变才重置计量；projectGoalFeed 保留 wallClockMs；null 清空', () => {
    const a = mergeGoal(null, { objective: '修 bug', status: 'active', budgetUsed: 10 });
    expect(goalToLegacySnapshot(a)).toMatchObject({ objective: '修 bug', status: 'active', tokensUsed: 10 });
    const b = mergeGoal(a, { status: 'paused', budgetUsed: 25 });
    expect(b?.tokensUsed).toBe(25);
    const c = mergeGoal(b, { objective: '新目标', status: 'active' });
    expect(c?.tokensUsed).toBe(0);
    expect(mergeGoal(c, null)).toBeNull();
  });

  it('goal feed 去重并归一化 snake_case 字段，undefined goal 触发清空', () => {
    const h = makeHarness();
    h.ingress.onAgentFeedFrame(
      goalFeed({
        objective: '发布 v2',
        status: 'active',
        turns_used: 2,
        tokens_used: 350,
        wall_clock_ms: 12_000,
      }),
    );
    h.ingress.onAgentFeedFrame(
      goalFeed({
        objective: '发布 v2',
        status: 'active',
        turns_used: 2,
        tokens_used: 350,
        wall_clock_ms: 12_000,
      }),
    );
    h.ingress.onAgentFeedFrame(goalFeed(undefined));

    const goalEvents = h.events.filter((e) => e.type === 'goal.updated');
    expect(goalEvents).toHaveLength(2);
    expect(goalEvents[0]?.payload.snapshot).toMatchObject({
      objective: '发布 v2',
      status: 'active',
      tokensUsed: 350,
      wallClockMs: 12_000,
    });
    expect(goalEvents[1]?.payload.snapshot).toBeNull();
  });

  it('turn.updated retry 链：scheduled → started → recovered（或成功 turn.ended 收尾）', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_1', {
        retry: {
          attempt: 1,
          next_attempt: 2,
          max_attempts: 4,
          delay_ms: 1_500,
          error: { name: 'RateLimitError', message: '429 rate limit', status_code: 429 },
        },
      }),
    );
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_1', {
        step: { index: 1, outcome: 'completed', started_at: NOW },
      }),
    );

    const retries = h.events
      .filter((e) => e.type === 'turn.retry')
      .map((e) => e.payload.phase);
    expect(retries).toEqual(['scheduled', 'started', 'recovered']);
  });

  it('成功回合收尾结清仍在 waiting 的 retry；中止回合发 cancelled；失败回合发 exhausted', () => {
    const h = makeHarness();
    // 回合 1：succeeded with waiting retry
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_1', {
        retry: { attempt: 1, next_attempt: 2, max_attempts: 3, delay_ms: 500, error: { name: 'E', message: 'net' } },
      }),
    );
    h.ingress.onConversationFrame(
      turnFrame('turn.ended', convHeader('t_1', 1, { status: 'ended', outcome: 'completed' })),
    );

    // 回合 2：cancelled with waiting retry
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_2', 2)));
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_2', {
        retry: { attempt: 1, next_attempt: 2, max_attempts: 3, delay_ms: 500, error: { name: 'E', message: 'net' } },
      }),
    );
    h.ingress.onConversationFrame(
      turnFrame('turn.ended', convHeader('t_2', 2, { status: 'ended', outcome: 'interrupted' })),
    );

    // 回合 3：failed with waiting retry + error
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_3', 3)));
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_3', {
        retry: { attempt: 1, next_attempt: 2, max_attempts: 2, delay_ms: 500, error: { name: 'E', message: 'bad' } },
      }),
    );
    h.ingress.onConversationFrame(
      turnFrame(
        'turn.ended',
        convHeader('t_3', 3, {
          status: 'ended',
          outcome: 'failed',
          error: { code: 'provider.rate_limit', message: 'rate limited', retryable: true },
        }),
      ),
    );

    const phases = h.events.filter((e) => e.type === 'turn.retry').map((e) => e.payload.phase);
    expect(phases).toEqual(['scheduled', 'recovered', 'scheduled', 'cancelled', 'scheduled', 'exhausted']);
    expect(h.events.some((e) => e.type === 'error' && e.payload.code === 'provider.rate_limit' && e.payload.source === 'provider')).toBe(true);
  });

  it('compaction：agent.compacting 启动、system item 完成；notice cancelled/blocked 直投对应事件', () => {
    const h = makeHarness();
    h.ingress.onAgentFeedFrame(agentFeed({ compacting: true }));
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_sys', 1, { kind: 'system' })));
    h.ingress.onConversationFrame(
      itemFrame('item.ended', 't_sys', {
        type: 'system',
        item_id: 'cmp-1',
        kind: 'compaction',
        trigger: 'manual',
        status: 'ended',
        created_at: NOW,
        tokens_before: 1000,
        tokens_after: 400,
      }),
    );
    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'warning',
      title: 'compaction cancelled',
      code: 'compaction.cancelled',
    });
    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'warning',
      title: 'compaction blocked',
      code: 'compaction.blocked',
    });

    expect(h.eventTypes()).toEqual([
      'compaction.started',
      'compaction.completed',
      'compaction.cancelled',
      'compaction.blocked',
    ]);
    expect(h.events[1]?.payload.result).toEqual({ tokensBefore: 1000, tokensAfter: 400 });
  });

  it('compaction 失败 item（2.9.0 outcome=failed + error）只补投 cancelled，绝不投影成 completed', () => {
    const h = makeHarness();
    h.ingress.onAgentFeedFrame(agentFeed({ compacting: true }));
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_sys', 1, { kind: 'system' })));
    h.ingress.onConversationFrame(
      itemFrame('item.ended', 't_sys', {
        type: 'system',
        item_id: 'cmp-failed-1',
        kind: 'compaction',
        trigger: 'manual',
        status: 'ended',
        outcome: 'failed',
        created_at: NOW,
        error: { code: 'compaction.failed', message: 'provider rejected the summary request' },
      }),
    );

    expect(h.eventTypes()).toEqual(['compaction.started', 'compaction.cancelled']);
    expect(h.events.some((e) => e.type === 'compaction.completed')).toBe(false);
  });

  it('notice 分级：error 查 KAP_ERROR_META；warning 走 notice；info 忽略；子代理走 subagent.notice', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'error',
      title: 'Overloaded',
      detail: 'retry later',
      code: 'provider.overloaded',
    });
    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'warning',
      title: 'Heads up',
    });
    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'info',
      title: 'ignore me',
    });

    expect(h.events).toHaveLength(1);
    expect(h.events[0]?.payload).toMatchObject({
      code: 'provider.overloaded',
      source: 'provider',
      retryable: true,
    });
    expect(h.notices).toEqual(['Heads up']);

    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'warning',
      title: 'legacy-alias',
      code: 'model.not_configured',
    });
    expect(h.notices).toHaveLength(2);
    expect(h.notices[1]).toContain('legacy-alias');
  });
});

describe('KapTranscriptIngress tool / agent feed / background / subagent / todo', () => {
  it('tool_call item：started 开卡、output delta 末行 progress、ended 收卡、TodoList 抑制', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(itemFrame('item.started', 't_1', toolItem('tc-1')));
    h.ingress.onConversationFrame(deltaFrame('t_1', 'tc-1', 'line1\nline2', 'output'));
    h.ingress.onConversationFrame(
      itemFrame('item.ended', 't_1', toolItem('tc-1', { status: 'ended', outcome: 'completed', output: 'final ok' })),
    );
    h.ingress.onConversationFrame(
      itemFrame('item.started', 't_1', toolItem('tc-todo', { name: 'TodoList', display: { kind: 'todo_list' } })),
    );

    expect(h.eventTypes()).toEqual(['turn.started', 'tool.call.started', 'tool.progress', 'tool.result']);
    expect(h.events[2]?.payload.update).toEqual({ text: 'line2' });
    expect(h.events[3]?.payload).toMatchObject({ toolCallId: 'tc-1', isError: false, output: 'final ok' });
  });

  it('tool_call 带 interaction_id 的 executing/ended 不再收卡；agent_refs 触发子代理增量订阅', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(
      itemFrame(
        'item.started',
        't_1',
        toolItem('tc-agent', {
          name: 'Agent',
          interaction_id: 'int-1',
          stage: 'executing',
          agent_refs: [{ agent_id: 'child-99', role: 'child' }],
          display: { kind: 'agent_call', agent_name: 'coder', prompt: 'go' },
        }),
      ),
    );
    h.ingress.onConversationFrame(
      itemFrame(
        'item.ended',
        't_1',
        toolItem('tc-agent', { name: 'Agent', status: 'ended', outcome: 'completed', interaction_id: 'int-1' }),
      ),
    );
    // 工具卡结束不是 interaction 终态：transcript 没有收卡入口（只认服务端 ending/POST/权威列表）。
    expect(h.reconcileRequests).toEqual([]);
    expect(h.discovered).toEqual(['child-99']);
  });

  it('AskUserQuestion 在 pending 期间 executing/正常 ended 均不收卡，也不请求对账', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(
      itemFrame(
        'item.started',
        't_1',
        toolItem('tc-ask', {
          name: 'AskUserQuestion',
          interaction_id: 'question_123',
          stage: 'executing',
          fields: { task: { kind: 'question', description: '选一项', questionCount: 1 } },
        }),
      ),
    );
    h.ingress.onConversationFrame(
      itemFrame(
        'item.ended',
        't_1',
        toolItem('tc-ask', {
          name: 'AskUserQuestion',
          status: 'ended',
          outcome: 'completed',
          interaction_id: 'question_123',
        }),
      ),
    );
    expect(h.reconcileRequests).toEqual([]);
    expect(h.detached).toEqual([]);
  });

  it('后台 detached AskUserQuestion 在 item.ended 时不得收卡或写 tombstone，只通知 noteDetachedQuestion', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(
      itemFrame(
        'item.started',
        't_1',
        toolItem('tc-ask-bg', {
          name: 'AskUserQuestion',
          interaction_id: 'question_bg1',
          stage: 'executing',
          input: { background: true, questions: [{ question: 'Allow?' }] },
        }),
      ),
    );
    h.ingress.onConversationFrame(
      itemFrame(
        'item.ended',
        't_1',
        toolItem('tc-ask-bg', {
          name: 'AskUserQuestion',
          status: 'ended',
          outcome: 'completed',
          interaction_id: 'question_bg1',
          task_id: 'askuserquestion-4i7qvw3n',
          output: 'task_id: askuserquestion-4i7qvw3n\nstatus: running\nnext_step: Continue your work.',
        }),
      ),
    );
    expect(h.reconcileRequests).toEqual([]);
    expect(h.detached).toEqual([
      { toolCallId: 'tc-ask-bg', interactionId: 'question_bg1' },
      { toolCallId: 'tc-ask-bg', interactionId: 'question_bg1' },
    ]);
  });

  it('工具 failed/interrupted 各触发一次权威对账；正常 ended 不触发', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame(
      itemFrame(
        'item.ended',
        't_1',
        toolItem('tc-fail', {
          name: 'Shell',
          status: 'ended',
          outcome: 'failed',
          interaction_id: 'approval_fail',
        }),
      ),
    );
    expect(h.reconcileRequests).toEqual(['approval_fail']);

    h.ingress.onConversationFrame(
      itemFrame(
        'item.ended',
        't_1',
        toolItem('tc-interrupt', {
          name: 'Shell',
          status: 'ended',
          outcome: 'interrupted',
          interaction_id: 'approval_interrupt',
        }),
      ),
    );
    expect(h.reconcileRequests).toEqual(['approval_fail', 'approval_interrupt']);

    h.ingress.onConversationFrame(
      itemFrame(
        'item.ended',
        't_1',
        toolItem('tc-ok', { name: 'Shell', status: 'ended', outcome: 'completed', interaction_id: 'approval_ok' }),
      ),
    );
    expect(h.reconcileRequests).toEqual(['approval_fail', 'approval_interrupt']);
  });

  it('agent feed 差分发射 agent.status.updated，并在非 user 活跃回合转 idle 2s 后自动收尾', () => {
    const h = makeHarness();
    h.ingress.onAgentFeedFrame(
      agentFeed({
        model: 'kimi-k2',
        permission_mode: 'yolo',
        plan_mode: true,
        swarm_mode: true,
        tower_mode: false,
      }),
    );
    h.ingress.onAgentFeedFrame(
      agentFeed({
        model: 'kimi-k2',
        permission_mode: 'yolo',
        plan_mode: false,
        swarm_mode: true,
        tower_mode: false,
      }),
    );
    const updates = h.events.filter((e) => e.type === 'agent.status.updated');
    expect(updates).toHaveLength(2);
    expect(updates[0]?.payload).toMatchObject({
      model: 'kimi-k2',
      permission: 'yolo',
      planMode: true,
      swarmMode: true,
    });
    expect(updates[1]?.payload).toEqual({ agentId: 'main', planMode: false });

    // 非 user 前台回合（origin=cron / background）转 idle 后 2s 宽限结清
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_bg', 2, { turn_number: 2 })));
    h.ingress.onConversationFrame(
      itemFrame('item.ended', 't_bg', {
        type: 'user_message',
        item_id: 'u_bg',
        status: 'ended',
        outcome: 'completed',
        created_at: NOW,
        prompt_ids: ['p_bg'],
        placement: 'opener',
        origin: { kind: 'cron', job_id: 'j1', schedule: '* * * * *', recurring: true, coalesced_count: 0, stale: false },
        text: 'tick',
        attachments: [],
        skills: [],
      }),
    );
    h.ingress.onAgentFeedFrame(agentFeed({ status: 'idle', model: 'kimi-k2', permission_mode: 'yolo' }));
    h.setNow(12_100);
    h.ingress.onTick(12_100);
    expect(h.events.some((e) => e.type === 'turn.ended' && e.payload.turnId === 2)).toBe(true);
  });

  it('notification 开头的后台续跑也按非 user 回合在 idle 宽限后收尾', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_notify', 2, { turn_number: 2 })));
    h.ingress.onConversationFrame(itemFrame('item.ended', 't_notify', {
      type: 'notification',
      item_id: 'task:bg-1:completed',
      notification_id: 'task:bg-1:completed',
      status: 'ended',
      outcome: 'completed',
      created_at: NOW,
      title: 'done',
      body: 'background task done',
      severity: 'info',
      notification_type: 'task.completed',
      source: { kind: 'background_task', id: 'bg-1' },
      task_id: 'bg-1',
    }));
    h.ingress.onConversationFrame(itemFrame('item.started', 't_notify', assistantItem('a-notify', 'continued')));
    h.ingress.onAgentFeedFrame(agentFeed({ status: 'idle' }));
    h.setNow(12_100);
    h.ingress.onTick(12_100);
    const started = h.events.find((e) => e.type === 'turn.started');
    expect(started).toBeDefined();
    expect(h.events.some((e) => e.type === 'turn.ended' && e.payload.localTurn === started?.payload.localTurn)).toBe(true);
  });

  it('task 帧合成子代理生命周期并按 agentId 路由缓冲过程流；history ready 后回放缓冲', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    // 缓冲早于 task 的子代理增量
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('ct_1', 0), 'sub-1'));
    h.ingress.onConversationFrame(itemFrame('item.started', 'ct_1', assistantItem('ca1', '过程流'), 'sub-1'));
    expect(h.events.some((e) => e.payload.agentId === 'sub-1')).toBe(false);

    h.ingress.applyTaskFrame(taskEntity({ taskId: 'tsk-1', agentId: 'sub-1', detached: false }));
    h.ingress.markSubagentHistory('sub-1', 'ready');

    expect(h.events.some((e) => e.type === 'subagent.spawned' && e.payload.subagentId === 'sub-1')).toBe(true);
    expect(h.events.some((e) => e.type === 'assistant.delta' && e.payload.agentId === 'sub-1' && e.payload.delta === '过程流')).toBe(true);
    expect(h.discovered).toContain('sub-1');
  });

  it('todo feed 转 TodoList tool 事件（幂等去重、空数组清空）', () => {
    const h = makeHarness();
    h.ingress.onAgentFeedFrame(todoFeed([{ title: '步骤1', status: 'pending' }]));
    h.ingress.onAgentFeedFrame(todoFeed([{ title: '步骤1', status: 'pending' }]));
    h.ingress.onAgentFeedFrame(todoFeed([]));
    const todos = h.events.filter((e) => e.type === 'tool.call.started');
    expect(todos).toHaveLength(2);
    expect(todos[0]?.payload.turnId).toBeUndefined();
    expect((todos[0]?.payload.args as { todos: unknown[] }).todos).toHaveLength(1);
    expect((todos[1]?.payload.args as { todos: unknown[] }).todos).toEqual([]);

    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onAgentFeedFrame(todoFeed([{ title: '步骤2', status: 'in_progress' }]));
    const withTurn = h.events.filter((e) => e.type === 'tool.call.started');
    expect(withTurn).toHaveLength(3);
    expect(withTurn[2]?.payload.turnId).toBe(1);
  });
});

describe('KapTranscriptIngress turns.failed / resync / 纯函数', () => {
  it('turns.failed 受 30s 节流，连续两次失败后停止自动 resync 并 notice，onSubscribed 复位', () => {
    const h = makeHarness();
    const failedFrame: ConversationWsFrame = {
      type: 'turns.failed',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      code: 50000,
      msg: 'err',
    };
    h.ingress.onConversationFrame(failedFrame);
    expect(h.resyncs).toEqual([{ agentId: 'main', reason: 'turns-failed' }]);

    // 30s 内节流
    h.setNow(20_000);
    h.ingress.onConversationFrame(failedFrame);
    expect(h.resyncs).toHaveLength(1);

    // 超过 30s 第 2 次触发
    h.setNow(41_000);
    h.ingress.onConversationFrame(failedFrame);
    expect(h.resyncs).toHaveLength(2);

    // 第 3 次超限停止并 notice
    h.setNow(72_000);
    h.ingress.onConversationFrame(failedFrame);
    expect(h.resyncs).toHaveLength(2);
    expect(h.notices).toHaveLength(1);

    h.ingress.onSubscribed();
    h.setNow(73_000);
    h.ingress.onConversationFrame(failedFrame);
    expect(h.resyncs).toHaveLength(3);
  });

  it('engineTurnOrdinal & buildKapInternalEvent：tN / 纯数字 / 非标准 FNV 稳定正整数', () => {
    const audits: string[] = [];
    expect(engineTurnOrdinal('t12')).toBe(12);
    expect(engineTurnOrdinal('12')).toBe(12);
    const h1 = engineTurnOrdinal('t_abc123', (k) => audits.push(k));
    expect(h1).toBe(engineTurnOrdinal('t_abc123'));
    expect(h1).toBeGreaterThan(0);
    expect(audits).toEqual(['turn-id-nonstandard']);

    expect(
      buildKapInternalEvent('permission.resolved', { requestId: 'r1', optionId: 'approve' }),
    ).toEqual({ type: 'permission.resolved', requestId: 'r1', optionId: 'approve' });
  });

  it('agentFeedOf 与 status=ended：保留 main/子 agent 状态并平滑收尾', () => {
    const h = makeHarness();
    h.ingress.onAgentFeedFrame({
      type: 'agent',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      status: 'running',
      compacting: false,
      model: 'deepseek/deepseek-flash',
      permission_mode: 'auto',
      plan_mode: true,
      swarm_mode: true,
      tower_mode: true,
    });
    expect(h.ingress.agentFeedOf('main')).toMatchObject({
      swarm_mode: true,
      tower_mode: true,
      model: 'deepseek/deepseek-flash',
    });

    const endedFrame: KapAgentFeedFrame = {
      type: 'agent',
      session_id: 'sess-1',
      agent_id: 'agent-0',
      event_created_at: NOW,
      status: 'ended',
      compacting: false,
      plan_mode: false,
      swarm_mode: false,
      tower_mode: false,
    };
    h.ingress.onAgentFeedFrame(endedFrame);
    expect(h.ingress.agentFeedOf('agent-0')?.status).toBe('ended');
    expect(h.events.some((e) => e.type === 'agent.status.updated')).toBe(true);
  });
});

describe('KapTranscriptIngress error ordering and notice deduplication', () => {
  it('failed turn.ended emits error before turn.ended, deduplicates trailing notice, and clears dedup on next turn', () => {
    const h = makeHarness();
    const quotaError = {
      code: 'provider.api_error',
      name: 'APIProviderQuotaExhaustedError',
      status_code: 429,
      retryable: false,
      message: "You've reached your monthly usage limit.",
    };

    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_3', 3)));
    h.ingress.onConversationFrame(
      turnFrame(
        'turn.ended',
        convHeader('t_3', 3, {
          status: 'ended',
          outcome: 'failed',
          error: quotaError,
        }),
      ),
    );

    const errIdx = h.events.findIndex((e) => e.type === 'error');
    const endedIdx = h.events.findIndex((e) => e.type === 'turn.ended');
    expect(errIdx).toBeGreaterThan(-1);
    expect(endedIdx).toBeGreaterThan(errIdx);
    expect(h.events[errIdx]?.payload).toMatchObject({
      turnId: 3,
      localTurn: 1,
      code: 'provider.api_error',
      status: 429,
      source: 'provider',
      quotaExhausted: true,
      retryable: false,
      message: "You've reached your monthly usage limit.",
    });
    expect(h.events[endedIdx]?.payload).toMatchObject({
      turnId: 3,
      reason: 'failed',
      quotaExhausted: true,
    });

    // Trailing upstream notice(level='error') for the same error must not emit a duplicate error event.
    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'error',
      code: 'provider.api_error',
      title: "You've reached your monthly usage limit.",
      detail: JSON.stringify({
        name: 'APIProviderQuotaExhaustedError',
        retryable: false,
        details: { statusCode: 429 },
      }),
    });
    expect(h.events.filter((e) => e.type === 'error')).toHaveLength(1);

    // Next turn failing with the same 429 error in the same live session must surface again.
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_4', 4)));
    h.ingress.onConversationFrame(
      turnFrame(
        'turn.ended',
        convHeader('t_4', 4, {
          status: 'ended',
          outcome: 'failed',
          error: quotaError,
        }),
      ),
    );
    expect(h.events.filter((e) => e.type === 'error')).toHaveLength(2);
    const secondErrIdx = h.events.map((e) => e.type).lastIndexOf('error');
    const secondEndedIdx = h.events.map((e) => e.type).lastIndexOf('turn.ended');
    expect(secondEndedIdx).toBeGreaterThan(secondErrIdx);
  });

  it('standalone notice(level=error) extracts upstream detail metadata and uses clean title', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'error',
      code: 'provider.api_error',
      title: "You've reached your monthly usage limit.",
      detail: JSON.stringify({
        name: 'APIProviderQuotaExhaustedError',
        retryable: false,
        details: { statusCode: 429 },
      }),
    });

    const errors = h.events.filter((e) => e.type === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0]?.payload).toMatchObject({
      code: 'provider.api_error',
      source: 'provider',
      quotaExhausted: true,
      retryable: false,
      status: 429,
      message: "You've reached your monthly usage limit.",
    });
  });

  it('skeleton 或缺失 turn.started 的实时失败回合仍先发 error 再发带 quotaExhausted 的 turn.ended；历史冷回合不补发 error', () => {
    // 1. user skeleton（尚未出助手正文即失败）
    const hSkel = makeHarness({ attachedAt: 1_000 });
    hSkel.ingress.onConversationFrame(
      turnsFrame('main', [
        convTurn('t_skel', 1, {
          status: 'running',
          started_at: NOW,
          items: [userItem('u-skel', 'opener', ['prompt-skel'])],
        }),
      ]),
    );
    expect(hSkel.eventTypes()).toEqual([]);

    hSkel.ingress.onConversationFrame(
      turnFrame(
        'turn.ended',
        convHeader('t_skel', 1, {
          status: 'ended',
          outcome: 'failed',
          started_at: NOW,
          ended_at: NOW,
          error: {
            code: 'provider.api_error',
            name: 'APIProviderQuotaExhaustedError',
            status_code: 429,
            retryable: false,
            message: "You've reached your monthly usage limit.",
          },
        }),
      ),
    );
    const skelErrIdx = hSkel.events.findIndex((e) => e.type === 'error');
    const skelEndedIdx = hSkel.events.findIndex((e) => e.type === 'turn.ended');
    expect(skelErrIdx).toBeGreaterThan(-1);
    expect(skelEndedIdx).toBeGreaterThan(skelErrIdx);
    expect(hSkel.events[skelEndedIdx]?.payload).toMatchObject({
      turnId: 1,
      quotaExhausted: true,
      reason: 'failed',
    });

    // 2. turn.started 丢帧，仅收到 post-attach turn.ended(failed)
    const hDrop = makeHarness({ attachedAt: 1_000 });
    hDrop.ingress.onConversationFrame(
      turnFrame(
        'turn.ended',
        convHeader('t_drop', 2, {
          status: 'ended',
          outcome: 'failed',
          started_at: NOW,
          ended_at: NOW,
          error: {
            code: 'provider.api_error',
            name: 'APIProviderQuotaExhaustedError',
            status_code: 429,
            retryable: false,
            message: 'Missing started turn quota error',
          },
        }),
      ),
    );
    expect(hDrop.eventTypes()).toEqual(['error', 'turn.ended']);
    expect(hDrop.events[1]?.payload).toMatchObject({ quotaExhausted: true });

    // 3. 历史冷启动已终态 failed 回合（started_at < attachedAt 且 ended_at < attachedAt）不回放 error/turn.ended
    const hCold = makeHarness({ attachedAt: 10_000 });
    hCold.ingress.onConversationFrame(
      turnsFrame('main', [
        convTurn('t_hist', 0, {
          status: 'ended',
          outcome: 'failed',
          started_at: '1970-01-01T00:00:01.000Z',
          ended_at: '1970-01-01T00:00:05.000Z',
          error: { code: 'provider.api_error', message: 'old error' },
          items: [userItem('u-old', 'opener', ['p-old'])],
        }),
      ]),
    );
    expect(hCold.eventTypes()).toEqual(['prompt.completed']);

    // 4. 跨 attach 窗口失败回合（started_at < attachedAt 但 ended_at >= attachedAt）须透出 error 与 turn.ended
    const hCrossAttach = makeHarness({ attachedAt: 10_000 });
    hCrossAttach.ingress.onConversationFrame(
      turnsFrame('main', [
        convTurn('t_cross', 1, {
          status: 'ended',
          outcome: 'failed',
          started_at: '1970-01-01T00:00:05.000Z',
          ended_at: '1970-01-01T00:00:12.000Z',
          error: {
            code: 'provider.api_error',
            name: 'APIProviderQuotaExhaustedError',
            status_code: 429,
            retryable: false,
            message: 'Cross-attach quota exhausted',
          },
          items: [userItem('u-cross', 'opener', ['p-cross'])],
        }),
      ]),
    );
    expect(hCrossAttach.eventTypes()).toEqual(['error', 'turn.ended', 'prompt.completed']);
    expect(hCrossAttach.events[0]?.payload).toMatchObject({
      quotaExhausted: true,
      status: 429,
      message: 'Cross-attach quota exhausted',
    });
    expect(hCrossAttach.events[1]?.payload).toMatchObject({
      reason: 'failed',
      quotaExhausted: true,
    });
  });

  it('先 notice 后 turn.ended 去重、未知 JSON detail 保持干净 title，且孤儿 startedTurns 不锁死下轮错误', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_1', 1)));
    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'error',
      code: 'provider.api_error',
      title: 'Quota exhausted clean title',
      detail: '{"extra":"opaque"}',
    });
    expect(h.events.find((e) => e.type === 'error')?.payload).toMatchObject({
      message: 'Quota exhausted clean title',
    });

    // 同回合随后随 turn.ended 到达也应命中去重
    h.ingress.onConversationFrame(
      turnFrame(
        'turn.ended',
        convHeader('t_1', 1, {
          status: 'ended',
          outcome: 'failed',
          error: { code: 'provider.api_error', message: 'Quota exhausted clean title' },
        }),
      ),
    );
    expect(h.events.filter((e) => e.type === 'error')).toHaveLength(1);

    // 即使存在未正常收尾的孤儿 startedTurns（t_orphan），且期间写过同名 error，后续新回合 t_next 仍清零去重缓存并透出错误
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_orphan', 2)));
    h.ingress.onConversationFrame({
      type: 'notice',
      session_id: 'sess-1',
      agent_id: 'main',
      event_created_at: NOW,
      level: 'error',
      code: 'provider.api_error',
      title: 'Quota exhausted clean title',
    });
    expect(h.events.filter((e) => e.type === 'error')).toHaveLength(2);

    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_next', 3)));
    h.ingress.onConversationFrame(
      turnFrame(
        'turn.ended',
        convHeader('t_next', 3, {
          status: 'ended',
          outcome: 'failed',
          error: { code: 'provider.api_error', message: 'Quota exhausted clean title' },
        }),
      ),
    );
    expect(h.events.filter((e) => e.type === 'error')).toHaveLength(3);
  });

  it('硬配额 retry 帧透传 turn.retry(scheduled) 交由集中总闸阻断、零公告且同回合去重', () => {
    const h = makeHarness();
    h.ingress.onConversationFrame(turnFrame('turn.started', convHeader('t_quota', 1)));
    const quotaMsg = '429 已达到 Token Plan 用量上限：请升级 Token Plan 套餐。';
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_quota', {
        retry: {
          attempt: 1,
          next_attempt: 2,
          max_attempts: 4,
          delay_ms: 1_000,
          error: { name: 'RateLimitError', message: quotaMsg, status_code: 429 },
        },
      }),
    );
    h.ingress.onConversationFrame(
      turnUpdatedFrame('t_quota', {
        retry: {
          attempt: 2,
          next_attempt: 3,
          max_attempts: 4,
          delay_ms: 2_000,
          error: { name: 'RateLimitError', message: quotaMsg, status_code: 429 },
        },
      }),
    );
    const scheduled = h.events.filter((e) => e.type === 'turn.retry' && e.payload.phase === 'scheduled');
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]?.payload).toMatchObject({ turnId: 1, message: quotaMsg });
    expect(h.events.filter((e) => e.type === 'notice')).toHaveLength(0);
  });
});
