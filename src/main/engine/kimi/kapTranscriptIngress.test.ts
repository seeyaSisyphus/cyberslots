import { describe, expect, it } from 'vitest';

import {
  buildKapInternalEvent,
  engineTurnOrdinal,
  goalToLegacySnapshot,
  KapTranscriptIngress,
  mergeGoal,
  type KapAgentState,
  type KapApplyResult,
  type KapAuditSummary,
  type KapFrameState,
  type KapStepEntry,
  type KapTranscriptIngressDeps,
  type KapTurnEntry,
  type StepUsage,
  type TranscriptFrame,
  type TranscriptInteraction,
  type TranscriptMarker,
  type TranscriptMeta,
  type TranscriptOp,
  type TranscriptOpsFrame,
  type TranscriptPrompt,
  type TranscriptResetFrame,
  type TranscriptSnapshot,
  type TranscriptStep,
  type TranscriptTask,
  type TranscriptTodo,
  type TranscriptTurn,
} from './kapTranscriptIngress';

// ---------------------------------------------------------------------------
// Fake store 与真实 KapTranscriptStore 的公开面 parity（spec §4.1）：
// applyReset / applyOps / stateOf / watermarkOf / watermarks / resetAll / removeAgent。
// 状态机按 spec 的 op 语义实现；它只服务 ingress 的出口断言，不替代 store 自身单测。
// ---------------------------------------------------------------------------

interface FakeAgent {
  agentId: string;
  seeded: boolean;
  watermark: number;
  lastSeen: number;
  gapStreak: number;
  turns: Map<string, KapTurnEntry>;
  steps: Map<string, KapStepEntry>;
  frames: Map<string, KapFrameState>;
  tasks: Map<string, TranscriptTask>;
  prompts: Map<string, TranscriptPrompt>;
  interactions: Map<string, TranscriptInteraction>;
  attachments: Map<string, Record<string, unknown>>;
  todos: Map<string, TranscriptTodo>;
  markers: Map<string, TranscriptMarker>;
  taskRefs: Map<string, Record<string, unknown>>;
  meta: TranscriptMeta;
  phase?: unknown;
  activity?: 'idle' | 'turn' | 'disposing' | 'unknown';
}

const TERMINAL_TURN = new Set<TranscriptTurn['state']>(['completed', 'failed', 'cancelled']);
const TERMINAL_TASK = new Set<TranscriptTask['state']>([
  'completed',
  'failed',
  'timed_out',
  'killed',
  'lost',
]);

function emptyAgent(agentId: string): FakeAgent {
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
  };
}

/** spec §4.5 的 appendAtOffset 原文实现。 */
function appendAtOffset(
  prev: string,
  offset: number,
  chunk: string,
): { ok: true; next: string; appended: string } | { ok: false; gap: { expected: number; got: number } } {
  if (offset > prev.length) return { ok: false, gap: { expected: prev.length, got: offset } };
  const overlap = Math.min(prev.length - offset, chunk.length);
  if (prev.slice(offset, offset + overlap) !== chunk.slice(0, overlap)) {
    return { ok: false, gap: { expected: prev.length, got: offset } };
  }
  if (prev.slice(offset, offset + chunk.length) === chunk) {
    return { ok: true, next: prev, appended: '' };
  }
  return { ok: true, next: prev.slice(0, offset) + chunk, appended: chunk.slice(overlap) };
}

function mergeMeta(prev: TranscriptMeta, patch: Record<string, unknown>): TranscriptMeta {
  const next: TranscriptMeta = { ...prev };
  if ('goal' in patch) {
    next.goal = patch.goal === null ? undefined : (patch.goal as TranscriptMeta['goal']);
  }
  const modes = patch.modes;
  if (modes !== null && typeof modes === 'object' && !Array.isArray(modes)) {
    const raw = modes as Record<string, unknown>;
    const merged = { ...(prev.modes ?? {}) };
    if ('plan' in raw) {
      if (raw.plan === null) delete merged.plan;
      else merged.plan = raw.plan;
    }
    if ('swarm' in raw) {
      if (raw.swarm === null) delete merged.swarm;
      else merged.swarm = raw.swarm;
    }
    if ('tower' in raw) {
      if (raw.tower === null) delete merged.tower;
      else merged.tower = raw.tower;
    }
    next.modes = merged;
  }
  const agent = patch.agent;
  if (agent !== null && typeof agent === 'object' && !Array.isArray(agent)) {
    next.agent = { ...(prev.agent ?? {}), ...(agent as Record<string, unknown>) };
  }
  if ('activity' in patch) next.activity = patch.activity as TranscriptMeta['activity'];
  return next;
}

class FakeTranscriptStore {
  private readonly agents = new Map<string, FakeAgent>();

  applyReset(agentId: string, snapshot: TranscriptSnapshot, seq: number): KapApplyResult {
    const state = emptyAgent(agentId);
    state.seeded = true;
    state.watermark = Number.isFinite(seq) ? seq : 0;
    state.lastSeen = Math.max(state.lastSeen, state.watermark);
    state.meta = { ...(snapshot.meta ?? {}) };
    state.activity = snapshot.meta?.activity;
    for (const task of snapshot.tasks ?? []) state.tasks.set(task.taskId, task);
    for (const prompt of snapshot.prompts ?? []) state.prompts.set(prompt.promptId, prompt);
    for (const interaction of snapshot.interactions ?? []) {
      state.interactions.set(interaction.interactionId ?? interaction.id ?? '', interaction);
    }
    for (const todo of snapshot.todos ?? []) {
      state.todos.set(todo.todoId ?? `todo-${state.todos.size}`, todo);
    }
    for (const marker of snapshot.markers ?? []) state.markers.set(marker.markerId, marker);
    for (const taskRef of snapshot.taskRefs ?? []) {
      state.taskRefs.set(taskRef.refId ?? taskRef.taskId ?? '', taskRef as unknown as Record<string, unknown>);
    }
    this.agents.set(agentId, state);
    return { applied: 1, changed: new Set(['reset']) };
  }

  applyOps(agentId: string, ops: TranscriptOp[], seq: number): KapApplyResult {
    let state = this.ensure(agentId);
    const changed = new Set<string>();
    let gap: { expected: number; got: number } | undefined;
    let resetInOps: TranscriptSnapshot | undefined;
    if (Number.isFinite(seq)) {
      if (seq <= state.watermark) return { applied: 0, changed };
      if (seq > state.watermark + 1) {
        gap = { expected: state.watermark + 1, got: seq };
        state.gapStreak += 1;
      } else {
        state.gapStreak = 0;
      }
      state.watermark = seq;
      state.lastSeen = Math.max(state.lastSeen, seq);
    }
    let applied = 0;
    for (const op of ops) {
      const result = this.applyOne(state, op);
      if (result === 'reset') {
        const snapshot = (op.snapshot ?? {}) as TranscriptSnapshot;
        resetInOps = snapshot;
        const reset = this.applyReset(agentId, snapshot, Number.isFinite(seq) ? seq : state.watermark);
        state = this.ensure(agentId);
        resetInOps = snapshot;
        changed.add('reset');
        applied += reset.applied;
        continue;
      }
      if (result) {
        changed.add(result);
        applied += 1;
      }
    }
    return { applied, ...(gap === undefined ? {} : { gap }), ...(resetInOps ? { resetInOps } : {}), changed };
  }

  private applyOne(state: FakeAgent, op: TranscriptOp): string | undefined {
    if (op.op === 'reset') return 'reset';
    switch (op.op) {
      case 'turn.upsert': {
        const turn = op.turn as TranscriptTurn | undefined;
        if (!turn) return undefined;
        const prev = state.turns.get(turn.turnId);
        if (prev && TERMINAL_TURN.has(prev.header.state) && !TERMINAL_TURN.has(turn.state)) return undefined;
        state.turns.set(turn.turnId, { header: { ...turn }, startedEmitted: false, endedEmitted: false });
        return `turn:${turn.turnId}`;
      }
      case 'step.upsert': {
        const step = op.step as TranscriptStep | undefined;
        if (!step) return undefined;
        state.steps.set(step.stepId, { header: { ...step } });
        return `step:${step.stepId}`;
      }
      case 'frame.upsert': {
        const frame = op.frame as TranscriptFrame | undefined;
        if (!frame) return undefined;
        const text = frame.kind === 'text' || frame.kind === 'thinking' ? (frame.text ?? '') : '';
        state.frames.set(frame.frameId, { frame: { ...frame }, committedText: text, emittedChars: 0 });
        return `frame:${frame.frameId}`;
      }
      case 'append': {
        const target = op.target as Record<string, unknown> | undefined;
        const offset = Number(op.offset ?? 0);
        const text = String(op.text ?? '');
        if (target?.type === 'frame') {
          const frameId = String(target.frameId ?? '');
          const frameState = state.frames.get(frameId);
          if (!frameState) return undefined;
          const result = appendAtOffset(frameState.committedText, offset, text);
          if (!result.ok) return undefined;
          if (result.appended === '' && result.next === frameState.committedText) return undefined;
          const nextFrame =
            frameState.frame.kind === 'text' || frameState.frame.kind === 'thinking'
              ? { ...frameState.frame, text: result.next }
              : frameState.frame;
          state.frames.set(frameId, { ...frameState, frame: nextFrame, committedText: result.next });
          return `frame:${frameId}`;
        }
        if (target?.type === 'task') {
          const taskId = String(target.taskId ?? '');
          const task = state.tasks.get(taskId);
          if (!task) return undefined;
          const prev = task.outputTail ?? '';
          const result = appendAtOffset(prev, offset, text);
          if (!result.ok) return undefined;
          state.tasks.set(taskId, { ...task, outputTail: result.next });
          return `task:${taskId}`;
        }
        return undefined;
      }
      case 'marker.upsert': {
        const marker = op.item as TranscriptMarker | undefined;
        if (!marker) return undefined;
        state.markers.set(marker.markerId, marker);
        return `marker:${marker.markerId}`;
      }
      case 'taskref.upsert': {
        const item = op.item as { refId?: string; taskId?: string } | undefined;
        const id = item?.refId ?? item?.taskId ?? '';
        state.taskRefs.set(id, (item ?? {}) as Record<string, unknown>);
        return `taskref:${id}`;
      }
      case 'task.upsert': {
        const task = op.task as TranscriptTask | undefined;
        if (!task) return undefined;
        const prev = state.tasks.get(task.taskId);
        if (prev && TERMINAL_TASK.has(prev.state) && !TERMINAL_TASK.has(task.state)) return undefined;
        state.tasks.set(task.taskId, { ...task });
        return `task:${task.taskId}`;
      }
      case 'interaction.upsert': {
        const interaction = op.interaction as TranscriptInteraction | undefined;
        if (!interaction) return undefined;
        const id = interaction.interactionId ?? interaction.id ?? '';
        state.interactions.set(id, { ...interaction });
        return `interaction:${id}`;
      }
      case 'attachment.upsert': {
        const attachment = op.attachment as Record<string, unknown> | undefined;
        const id = String(attachment?.attachmentId ?? attachment?.fileId ?? '');
        state.attachments.set(id, attachment ?? {});
        return `attachment:${id}`;
      }
      case 'todo.upsert': {
        const todo = op.todo as TranscriptTodo | undefined;
        if (!todo) return undefined;
        const id = todo.todoId ?? `todo-${state.todos.size}`;
        state.todos.set(id, { ...todo, todoId: id });
        return `todo:${id}`;
      }
      case 'prompt.upsert': {
        const prompt = op.prompt as TranscriptPrompt | undefined;
        if (!prompt) return undefined;
        state.prompts.set(prompt.promptId, { ...prompt });
        return `prompt:${prompt.promptId}`;
      }
      case 'meta.merge': {
        const meta = op.meta as Record<string, unknown> | undefined;
        if (!meta) return undefined;
        state.meta = mergeMeta(state.meta, meta);
        state.activity = state.meta.activity;
        state.phase = state.meta.agent?.phase;
        return 'meta';
      }
      case 'items.remove': {
        const ids = Array.isArray(op.ids) ? op.ids.map(String) : [];
        let last: string | undefined;
        for (const id of ids) {
          if (state.turns.delete(id)) last = `turn:${id}`;
          state.markers.delete(id);
          state.taskRefs.delete(id);
        }
        return last;
      }
      default:
        return undefined;
    }
  }

  stateOf(agentId: string): Readonly<KapAgentState> | undefined {
    return this.agents.get(agentId);
  }

  watermarkOf(agentId: string): number | undefined {
    return this.agents.get(agentId)?.watermark;
  }

  watermarks(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [agentId, state] of this.agents) out[agentId] = state.watermark;
    return out;
  }

  resetAll(): void {
    this.agents.clear();
  }

  removeAgent(agentId: string): void {
    this.agents.delete(agentId);
  }

  private ensure(agentId: string): FakeAgent {
    let state = this.agents.get(agentId);
    if (!state) {
      state = emptyAgent(agentId);
      this.agents.set(agentId, state);
    }
    return state;
  }
}

// ------------------------------------------------------------------ harness

interface Harness {
  ingress: KapTranscriptIngress;
  store: FakeTranscriptStore;
  events: Array<{ type: string; payload: Record<string, unknown> }>;
  notices: string[];
  audits: Array<{ kind: string; summary: KapAuditSummary }>;
  resolved: string[];
  resyncs: Array<{ agentId: string; reason: string }>;
  bindCalls: Array<{ agentId: string; wireTurnId: string; promptId?: string }>;
  setNow(value: number): void;
  eventTypes(): string[];
}

function makeHarness(options: { attachedAt?: number } = {}): Harness {
  const store = new FakeTranscriptStore();
  const events: Harness['events'] = [];
  const notices: string[] = [];
  const audits: Harness['audits'] = [];
  const resolved: string[] = [];
  const resyncs: Harness['resyncs'] = [];
  const bindCalls: Harness['bindCalls'] = [];
  const bindings = new Map<string, number>();
  let turnSeq = 0;
  let now = 10_000;
  const attachedAt = options.attachedAt ?? 1_000;
  const deps: KapTranscriptIngressDeps = {
    store,
    emit: (type, payload) => events.push({ type, payload }),
    notice: (text) => notices.push(text),
    audit: (kind, summary) => audits.push({ kind, summary }),
    sessionId: () => 'sess-1',
    resolveInteraction: (id) => resolved.push(id),
    log: { debug: () => undefined, info: () => undefined, warn: () => undefined },
    bindTranscriptTurn: (agentId, wireTurnId, promptId) => {
      bindCalls.push({ agentId, wireTurnId, ...(promptId ? { promptId } : {}) });
      const key = `${agentId}:${wireTurnId}`;
      const existing = bindings.get(key);
      if (existing !== undefined) return existing;
      turnSeq += 1;
      bindings.set(key, turnSeq);
      return turnSeq;
    },
    attachedAt: () => attachedAt,
    requestResync: (agentId, reason) => resyncs.push({ agentId, reason }),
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
    resolved,
    resyncs,
    bindCalls,
    setNow: (value) => {
      now = value;
    },
    eventTypes: () => events.map((event) => event.type),
  };
}

const resetFrame = (
  agentId: string,
  snapshot: TranscriptSnapshot,
  seq = 1,
  session = 'sess-1',
): TranscriptResetFrame => ({
  type: 'transcript.reset',
  session_id: session,
  payload: { type: 'transcript.reset', agent_id: agentId, snapshot, seq },
});

const opsFrame = (
  agentId: string,
  ops: TranscriptOp[],
  seq: number | undefined,
  session = 'sess-1',
): TranscriptOpsFrame => ({
  type: 'transcript.ops',
  session_id: session,
  payload: { type: 'transcript.ops', agent_id: agentId, ops, ...(seq === undefined ? {} : { seq }) },
});

function liveTurn(wireTurnId = 't1', extra: Partial<TranscriptTurn> = {}): TranscriptTurn {
  return {
    kind: 'turn',
    turnId: wireTurnId,
    ordinal: 1,
    state: 'running',
    origin: { kind: 'user' },
    startedAt: 2_000,
    ...extra,
  };
}

function stepOf(stepId = 't1.1', extra: Partial<TranscriptStep> = {}): TranscriptStep {
  return {
    kind: 'step',
    stepId,
    turnId: stepId.slice(0, stepId.lastIndexOf('.')),
    state: 'running',
    ...extra,
  };
}

function textFrame(frameId = 't1.1.f1', text = 'Hello', extra: Partial<TranscriptFrame> = {}): TranscriptFrame {
  return { kind: 'text', frameId, role: 'assistant', text, ...extra };
}

function toolFrame(
  toolCallId = 'tc-1',
  extra: Partial<TranscriptFrame> = {},
): TranscriptFrame {
  return {
    kind: 'tool',
    frameId: `t1.1.${toolCallId}`,
    toolCallId,
    name: 'Bash',
    state: 'running',
    input: { command: 'ls' },
    ...extra,
  };
}

const turnOp = (turn: TranscriptTurn): TranscriptOp => ({ op: 'turn.upsert', turn });
const stepOp = (step: TranscriptStep): TranscriptOp => ({ op: 'step.upsert', step });
const frameOp = (frame: TranscriptFrame): TranscriptOp => ({ op: 'frame.upsert', frame });
const markerOp = (marker: TranscriptMarker): TranscriptOp => ({ op: 'marker.upsert', item: marker });
const taskOp = (task: TranscriptTask): TranscriptOp => ({ op: 'task.upsert', task });
const usage = (inputOther: number, inputCacheRead: number, inputCacheCreation: number, output: number): StepUsage => ({
  inputOther,
  inputCacheRead,
  inputCacheCreation,
  output,
});

// -------------------------------------------------------------------- tests

describe('KapTranscriptIngress reset / ops 门禁', () => {
  it('session 不匹配的 reset/ops 直接丢弃（不写 store、不发事件）', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1, 'other-session'));
    expect(h.store.stateOf('main')).toBeUndefined();
    expect(h.events).toEqual([]);
    expect(h.audits.some((a) => a.kind === 'transcript-session-mismatch')).toBe(true);

    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn())], 1, 'other-session'));
    expect(h.store.stateOf('main')).toBeUndefined();
    expect(h.events).toEqual([]);
  });

  it('ops 内的 reset 同样只播种：不把旧在途 turn 误收尾、不回放历史', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1')), stepOp(stepOf())], 2));
    const before = h.events.length;
    h.ingress.onOps(
      opsFrame('main', [{ op: 'reset', snapshot: { meta: { activity: 'idle' }, items: [textFrame('t9.1.f1', '旧正文')] } }], 3),
    );
    expect(h.events.length).toBe(before);
    expect(h.store.stateOf('main')?.turns.size).toBe(0);
  });

  it('reset 只播种，不回放 snapshot.items 的 turn/text/tool', () => {
    const h = makeHarness();
    h.ingress.onReset(
      resetFrame('main', {
        items: [
          {
            kind: 'turn',
            turnId: 't9',
            steps: [
              {
                kind: 'step',
                stepId: 't9.1',
                turnId: 't9',
                frames: [textFrame('t9.1.f1', '历史正文'), toolFrame('tc-old')],
              },
            ],
          },
        ],
        meta: { activity: 'idle' },
      }),
    );
    expect(h.events).toEqual([]);
    expect(h.ingress.hasSeen('main')).toBe(true);
  });

  it('子代理空 reset 不污染主账本（modes/goal/todos/task 保持）', () => {
    const h = makeHarness();
    h.ingress.onReset(
      resetFrame(
        'main',
        {
          meta: { activity: 'idle', modes: { plan: {} }, goal: { objective: '目标', status: 'active' } },
          todos: [{ todoId: 'td1', items: [{ title: '步骤一', status: 'in_progress' }] }],
        },
        2,
      ),
    );
    const before = h.events.length;
    const mainWatermark = h.store.stateOf('main')?.watermark;

    h.ingress.onReset(resetFrame('sa-empty', { meta: { activity: 'idle' } }, 7));
    expect(h.events.length).toBe(before);
    expect(h.store.stateOf('main')?.watermark).toBe(mainWatermark);
    expect(h.store.stateOf('main')?.meta.goal?.objective).toBe('目标');
    expect(h.store.stateOf('main')?.meta.modes?.plan).toEqual({});
  });
});

describe('KapTranscriptIngress 正文 / append / usage', () => {
  it('role=user 文本不进正文；assistant 与 thinking 正常下发', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(
      opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2),
    );
    h.ingress.onOps(opsFrame('main', [frameOp(textFrame('t1.1.f1', '用户心跳', { role: 'user' }))], 3));
    h.ingress.onOps(opsFrame('main', [frameOp(textFrame('t1.1.f2', '回答', { role: 'assistant' }))], 4));
    h.ingress.onOps(opsFrame('main', [frameOp(textFrame('t1.1.f3', '思考', { kind: 'thinking' }))], 5));

    expect(h.events.filter((e) => e.type === 'assistant.delta').map((e) => e.payload.delta)).toEqual(['回答']);
    expect(h.events.filter((e) => e.type === 'thinking.delta').map((e) => e.payload.delta)).toEqual(['思考']);
  });

  it('append offset 去重：增量只发一次；全量 frame 到达只补未发后缀；缩短不回退', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    h.ingress.onOps(opsFrame('main', [frameOp(textFrame('t1.1.f1', 'Hello'))], 3));
    h.ingress.onOps(
      opsFrame('main', [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 't1.1.f1' }, offset: 5, text: ' world' }], 4),
    );
    // 同 offset/同内容重复应用：幂等
    h.ingress.onOps(
      opsFrame('main', [{ op: 'append', target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 't1.1.f1' }, offset: 5, text: ' world' }], 5),
    );
    // step 结束时的全量 frame（append 之后再到达）只补 '!'
    h.ingress.onOps(opsFrame('main', [frameOp(textFrame('t1.1.f1', 'Hello world!'))], 6));
    // 缩短：不撤回已显示正文、不重发
    h.ingress.onOps(opsFrame('main', [frameOp(textFrame('t1.1.f1', 'Hello'))], 7));

    const deltas = h.events.filter((e) => e.type === 'assistant.delta').map((e) => e.payload.delta);
    expect(deltas.join('')).toBe('Hello world!');
    expect(deltas).toEqual(['Hello', ' world', '!']);
  });

  it('连续 append gap 触发 resync，gap 的 chunk 不发出', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    h.ingress.onOps(opsFrame('main', [frameOp(textFrame('t1.1.f1', 'abc'))], 3));
    const gap = (offset: number, text: string): TranscriptOp => ({
      op: 'append',
      target: { type: 'frame', turnId: 't1', stepId: 't1.1', frameId: 't1.1.f1' },
      offset,
      text,
    });
    h.ingress.onOps(opsFrame('main', [gap(99, 'X')], 4));
    expect(h.resyncs).toEqual([]);
    h.ingress.onOps(opsFrame('main', [gap(99, 'Y')], 5));
    expect(h.resyncs).toEqual([{ agentId: 'main', reason: 'seq-gap' }]);
    expect(h.events.filter((e) => e.type === 'assistant.delta').map((e) => e.payload.delta)).toEqual(['abc']);
  });

  it('step usage 是累计值：首次 calls=1，后续只发四桶 delta，turn/meta usage 不入账', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf('t1.1', { usage: usage(10, 2, 1, 5) }))], 2));
    // 重复同累计值：不得重复入账
    h.ingress.onOps(opsFrame('main', [stepOp(stepOf('t1.1', { usage: usage(10, 2, 1, 5) }))], 3));
    // 增长：只发 delta
    h.ingress.onOps(opsFrame('main', [stepOp(stepOf('t1.1', { usage: usage(12, 2, 1, 9) }))], 4));
    // turn.usage / meta.agent.usage 只是对账/显示，不能进口账
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          turnOp(liveTurn('t1', { usage: { inputTokens: 999, outputTokens: 999, cachedTokens: 999 } })),
          { op: 'meta.merge', meta: { agent: { usage: { total: usage(999, 999, 999, 999) } } } },
        ],
        5,
      ),
    );

    const steps = h.events.filter((e) => e.type === 'turn.step.completed').map((e) => e.payload);
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({ calls: 1, usage: usage(10, 2, 1, 5) });
    expect(steps[1]).toMatchObject({ calls: 0, usage: usage(2, 0, 0, 4) });
  });
});

describe('KapTranscriptIngress turn / prompt / cold start', () => {
  it('turn.started / turn.ended / prompt.completed 每个 turn/prompt 只一次', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1', { triggerPromptId: 'p1' })), stepOp(stepOf())], 2));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1', { triggerPromptId: 'p1' }))], 3));
    h.ingress.onOps(
      opsFrame('main', [turnOp(liveTurn('t1', { state: 'completed', endedAt: 2_500, triggerPromptId: 'p1' }))], 4),
    );
    h.ingress.onOps(
      opsFrame('main', [turnOp(liveTurn('t1', { state: 'completed', endedAt: 2_500, triggerPromptId: 'p1' }))], 5),
    );

    const starts = h.events.filter((e) => e.type === 'turn.started');
    const ends = h.events.filter((e) => e.type === 'turn.ended');
    const prompts = h.events.filter((e) => e.type === 'prompt.completed');
    expect(starts).toHaveLength(1);
    expect(starts[0]?.payload).toMatchObject({ agentId: 'main', turnId: 1, localTurn: 1, promptId: 'p1' });
    expect(ends).toHaveLength(1);
    expect(ends[0]?.payload).toMatchObject({ agentId: 'main', turnId: 1, localTurn: 1, reason: 'completed' });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.payload).toMatchObject({ promptId: 'p1', reason: 'completed' });
  });

  it('冷启动 running turn：reset 不发 turn.started；首个 live frame 才发且只发一次', () => {
    const h = makeHarness();
    h.ingress.onReset(
      resetFrame(
        'main',
        { meta: { activity: 'turn', agent: { phase: { kind: 'running', turnId: 7, since: 900 } } } },
        5,
      ),
    );
    expect(h.events.filter((e) => e.type === 'turn.started')).toEqual([]);
    expect(h.bindCalls).toEqual([{ agentId: 'main', wireTurnId: 't7' }]);

    h.ingress.onOps(opsFrame('main', [stepOp(stepOf('t7.1'))], 6));
    h.ingress.onOps(opsFrame('main', [frameOp(textFrame('t7.1.f1', '冷启动正文'))], 7));
    h.ingress.onOps(opsFrame('main', [frameOp(textFrame('t7.1.f2', '第二帧'))], 8));

    const starts = h.events.filter((e) => e.type === 'turn.started');
    expect(starts).toHaveLength(1);
    expect(starts[0]?.payload).toMatchObject({ turnId: 7, localTurn: 1 });
    expect(h.events.filter((e) => e.type === 'assistant.delta').map((e) => e.payload.delta)).toEqual([
      '冷启动正文',
      '第二帧',
    ]);
  });

  it('冷启动终态历史回合不回放 turn/text/step usage；triggerPromptId 只补 prompt 事件', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          turnOp(liveTurn('t3', { state: 'completed', triggerPromptId: 'p-old', startedAt: 100, endedAt: 200 })),
          stepOp(stepOf('t3.1', { state: 'completed', usage: usage(50, 0, 0, 50) })),
          frameOp(textFrame('t3.1.f1', '历史回答')),
        ],
        2,
      ),
    );
    expect(h.events.filter((e) => e.type === 'turn.started')).toHaveLength(0);
    expect(h.events.filter((e) => e.type === 'turn.ended')).toHaveLength(0);
    expect(h.events.filter((e) => e.type === 'assistant.delta')).toHaveLength(0);
    expect(h.events.filter((e) => e.type === 'turn.step.completed')).toHaveLength(0);
    expect(h.events.filter((e) => e.type === 'prompt.completed')).toHaveLength(1);
  });

  it('items.remove 删掉在途 turn 时补一次 turn.ended(cancelled)', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1')), stepOp(stepOf())], 2));
    h.ingress.onOps(opsFrame('main', [{ op: 'items.remove', ids: ['t1'] }], 3));
    const ends = h.events.filter((e) => e.type === 'turn.ended');
    expect(ends).toHaveLength(1);
    expect(ends[0]?.payload).toMatchObject({ turnId: 1, reason: 'cancelled' });
  });
});

describe('KapTranscriptIngress goal / retry / compaction / notice', () => {
  it('mergeGoal 保留 wallClockMs；objective 变才重置计量；null 清空', () => {
    const first = mergeGoal(null, { objective: 'A', status: 'active', budgetUsed: 100, budgetLimit: 1000 });
    expect(first).toMatchObject({ objective: 'A', tokensUsed: 100, timeUsedSeconds: 0, tokenBudget: 1000 });
    const withTime: NonNullable<typeof first> = { ...first!, timeUsedSeconds: 42 };
    const same = mergeGoal(withTime, { status: 'paused' });
    expect(same).toMatchObject({ objective: 'A', status: 'paused', tokensUsed: 100, timeUsedSeconds: 42, tokenBudget: 1000 });
    expect(mergeGoal(withTime, undefined)).toBe(withTime);
    expect(mergeGoal(withTime, null)).toBeNull();
    expect(goalToLegacySnapshot(same)).toEqual({
      objective: 'A',
      status: 'paused',
      tokensUsed: 100,
      wallClockMs: 42_000,
      budget: { tokenBudget: 1000 },
    });
  });

  it('meta.goal → goal.updated raw 形保留 wallClockMs；marker goal 同口径；null 清空', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(
      opsFrame('main', [{ op: 'meta.merge', meta: { goal: { objective: 'A', status: 'active', budgetUsed: 100, budgetLimit: 1000 } } }], 2),
    );
    h.ingress.onOps(
      opsFrame('main', [{ op: 'meta.merge', meta: { goal: { objective: 'A', status: 'active' } } }], 3),
    );
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          markerOp({
            kind: 'marker',
            markerId: 'm-goal',
            marker: 'goal',
            payload: {
              snapshot: { objective: 'A', status: 'active', tokensUsed: 100, wallClockMs: 42_000, budget: { tokenBudget: 1000 } },
            },
          }),
        ],
        4,
      ),
    );
    h.ingress.onOps(opsFrame('main', [{ op: 'meta.merge', meta: { goal: null } }], 5));

    const goals = h.events.filter((e) => e.type === 'goal.updated').map((e) => e.payload.snapshot);
    expect(goals).toHaveLength(3);
    expect(goals[0]).toMatchObject({ objective: 'A', tokensUsed: 100, wallClockMs: 0 });
    expect(goals[1]).toMatchObject({ objective: 'A', tokensUsed: 100, wallClockMs: 42_000 });
    expect(goals[2]).toBeNull();
  });

  it('meta.phase.retrying 可见：scheduled → started → recovered；字段不足补 notice', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1'))], 2));
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          {
            op: 'meta.merge',
            meta: {
              agent: {
                phase: {
                  kind: 'retrying',
                  turnId: 1,
                  stepId: 't1.1',
                  failedAttempt: 0,
                  nextAttempt: 1,
                  maxAttempts: 3,
                  delayMs: 500,
                  errorName: 'rate_limit',
                  since: 10_000,
                },
              },
            },
          },
        ],
        3,
      ),
    );
    h.ingress.onOps(opsFrame('main', [stepOp(stepOf('t1.1'))], 4));
    h.ingress.onOps(opsFrame('main', [stepOp(stepOf('t1.1', { state: 'completed' }))], 5));

    const retries = h.events.filter((e) => e.type === 'turn.retry').map((e) => e.payload);
    expect(retries.map((r) => r.phase)).toEqual(['scheduled', 'started', 'recovered']);
    expect(retries[0]).toMatchObject({ turnId: 1, retryId: 'main:t1.1:0', attempt: 1, maxAttempts: 3 });
    expect(buildKapInternalEvent('turn.retry', retries[0]!)).toMatchObject({
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'main:t1.1:0',
    });
    expect(buildKapInternalEvent('turn.retry', retries[2]!)).toMatchObject({ type: 'turn.retry.recovered' });
    expect(buildKapInternalEvent('permission.resolved', { requestId: 'i1' })).toEqual({
      type: 'permission.resolved',
      requestId: 'i1',
    });
  });

  it('成功回合收尾必须结清仍在 waiting 的 retry（无需再等 step.completed）', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1'))], 2));
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          {
            op: 'meta.merge',
            meta: {
              agent: {
                phase: {
                  kind: 'retrying',
                  turnId: 1,
                  stepId: 't1.1',
                  failedAttempt: 0,
                  nextAttempt: 1,
                  maxAttempts: 3,
                  delayMs: 500,
                  errorName: 'rate_limit',
                  since: 10_000,
                },
              },
            },
          },
        ],
        3,
      ),
    );
    h.ingress.onOps(
      opsFrame('main', [turnOp(liveTurn('t1', { state: 'completed', endedAt: 2_500, triggerPromptId: 'p1' }))], 4),
    );

    const retries = h.events.filter((e) => e.type === 'turn.retry').map((e) => e.payload);
    expect(retries.map((r) => r.phase)).toEqual(['scheduled', 'recovered']);
    const recoveredAt = h.events.findIndex((e) => e.type === 'turn.retry' && e.payload.phase === 'recovered');
    const endedAt = h.events.findIndex((e) => e.type === 'turn.ended');
    expect(recoveredAt).toBeLessThan(endedAt);
  });

  it('无关回合收尾不得结清其它回合的重试链（wireTurnId 隔离）', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1')), turnOp(liveTurn('t2'))], 2));
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          {
            op: 'meta.merge',
            meta: {
              agent: {
                phase: {
                  kind: 'retrying',
                  turnId: 1,
                  stepId: 't1.1',
                  failedAttempt: 0,
                  nextAttempt: 1,
                  maxAttempts: 3,
                  delayMs: 500,
                  errorName: 'rate_limit',
                  since: 10_000,
                },
              },
            },
          },
        ],
        3,
      ),
    );
    // t2 先完成：t1 的链必须原样留在 waiting（隔离靠 wireTurnId，不靠任何猜测）
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t2', { state: 'completed', endedAt: 2_500 }))], 4));
    expect(h.events.filter((e) => e.type === 'turn.retry' && e.payload.phase === 'recovered')).toHaveLength(0);
    // t1 随后完成：只结清自己那一条
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1', { state: 'completed', endedAt: 3_000 }))], 5));
    expect(h.events.filter((e) => e.type === 'turn.retry' && e.payload.phase === 'recovered')).toHaveLength(1);
  });

  it('同回合多条重试链只上报一条 recovered（陈旧链静默置态，防渲染层重复派发队列）', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1'))], 2));
    // 同一 step 连续两次重试调度：第一次的链被第二次取代，两条都留在 `retries` 里。
    for (const [seq, failedAttempt, nextAttempt] of [
      [3, 0, 1],
      [4, 1, 2],
    ] as const) {
      h.ingress.onOps(
        opsFrame(
          'main',
          [
            {
              op: 'meta.merge',
              meta: {
                agent: {
                  phase: {
                    kind: 'retrying',
                    turnId: 1,
                    stepId: 't1.1',
                    failedAttempt,
                    nextAttempt,
                    maxAttempts: 3,
                    delayMs: 500,
                    errorName: 'rate_limit',
                    since: 10_000,
                  },
                },
              },
            },
          ],
          seq,
        ),
      );
    }
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1', { state: 'completed', endedAt: 2_500 }))], 5));

    const phases = h.events.filter((e) => e.type === 'turn.retry').map((e) => e.payload.phase);
    expect(phases.filter((p) => p === 'scheduled')).toHaveLength(2);
    // 关键断言：收尾只发一条 recovered。多条会让渲染层在 500ms 出队窗口内连摘多条排队消息。
    expect(phases.filter((p) => p === 'recovered')).toHaveLength(1);
  });

  it('回合被中止（cancelled）必须撤销等待中的重试链并上报 cancelled，而非 recovered', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1'))], 2));
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          {
            op: 'meta.merge',
            meta: {
              agent: {
                phase: {
                  kind: 'retrying',
                  turnId: 1,
                  stepId: 't1.1',
                  failedAttempt: 0,
                  nextAttempt: 1,
                  maxAttempts: 3,
                  delayMs: 500,
                  errorName: 'rate_limit',
                  since: 10_000,
                },
              },
            },
          },
        ],
        3,
      ),
    );
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1', { state: 'cancelled', endedAt: 2_500 }))], 4));

    const retries = h.events.filter((e) => e.type === 'turn.retry').map((e) => e.payload);
    expect(retries.map((r) => r.phase)).toEqual(['scheduled', 'cancelled']);
    // 中止不是自愈：必须物化成 turn.retry.cancelled，不能复用 recovered（错误卡会误报「已自动恢复」）
    expect(buildKapInternalEvent('turn.retry', retries[1]!)).toMatchObject({ type: 'turn.retry.cancelled' });
    const cancelledAt = h.events.findIndex((e) => e.type === 'turn.retry' && e.payload.phase === 'cancelled');
    const endedAt = h.events.findIndex((e) => e.type === 'turn.ended');
    expect(cancelledAt).toBeLessThan(endedAt);
  });

  it('step.retry 路径也可见；turn failed 映射 exhausted', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1'))], 2));
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          stepOp(
            stepOf('t1.1', {
              retry: { failedAttempt: 2, nextAttempt: 3, maxAttempts: 3, delayMs: 100, errorName: 'provider.timeout' },
            }),
          ),
        ],
        3,
      ),
    );
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1', { state: 'failed', error: 'boom' }))], 4));
    const phases = h.events.filter((e) => e.type === 'turn.retry').map((e) => e.payload.phase);
    expect(phases).toContain('scheduled');
    expect(phases).toContain('exhausted');
  });

  it('compaction 四阶段；active 内 started 不合成新回合；compaction origin turn 不发 start', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [markerOp({ kind: 'marker', markerId: 'c1', marker: 'compaction', payload: { phase: 'started' } })], 2));
    h.ingress.onOps(
      opsFrame(
        'main',
        [markerOp({ kind: 'marker', markerId: 'c2', marker: 'compaction', payload: { phase: 'completed', result: { tokensBefore: 900, tokensAfter: 300 } } })],
        3,
      ),
    );
    h.ingress.onOps(opsFrame('main', [markerOp({ kind: 'marker', markerId: 'c3', marker: 'compaction', payload: { phase: 'blocked' } })], 4));
    h.ingress.onOps(opsFrame('main', [markerOp({ kind: 'marker', markerId: 'c4', marker: 'compaction', payload: { phase: 'cancelled' } })], 5));

    expect(h.eventTypes().filter((t) => t.startsWith('compaction.'))).toEqual([
      'compaction.started',
      'compaction.completed',
      'compaction.blocked',
      'compaction.cancelled',
    ]);
    const completed = h.events.find((e) => e.type === 'compaction.completed');
    expect(completed?.payload).toEqual({ result: { tokensBefore: 900, tokensAfter: 300 } });

    // 有 active 回合：started 不重复合成
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t9'))], 6));
    const before = h.events.length;
    h.ingress.onOps(opsFrame('main', [markerOp({ kind: 'marker', markerId: 'c5', marker: 'compaction', payload: { phase: 'started' } })], 7));
    expect(h.events.length).toBe(before);

    // compaction origin 的 turn.upsert 不占 turn.started
    const beforeOrigin = h.events.filter((e) => e.type === 'turn.started').length;
    h.ingress.onOps(
      opsFrame('main', [turnOp(liveTurn('t10', { origin: { kind: 'compaction' } }))], 8),
    );
    expect(h.events.filter((e) => e.type === 'turn.started')).toHaveLength(beforeOrigin);
  });

  it('notice/error：code 取自 event.code；transient 来自 retryable/整码枚举；warning 走 notice；info 忽略', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          markerOp({
            kind: 'marker',
            markerId: 'n1',
            marker: 'notice',
            payload: { level: 'error', message: 'rate limited', event: { code: 'provider.rate_limit' } },
          }),
        ],
        2,
      ),
    );
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          markerOp({
            kind: 'marker',
            markerId: 'n2',
            marker: 'notice',
            payload: { level: 'error', message: 'policy blocked', event: { code: 'policyCapacityUnavailable', retryable: false } },
          }),
        ],
        3,
      ),
    );
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          markerOp({ kind: 'marker', markerId: 'n3', marker: 'notice', payload: { level: 'warning', message: '注意' } }),
          markerOp({ kind: 'marker', markerId: 'n4', marker: 'notice', payload: { level: 'info', message: '忽略' } }),
        ],
        4,
      ),
    );

    const errors = h.events.filter((e) => e.type === 'error').map((e) => e.payload);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toMatchObject({ code: 'provider.rate_limit', source: 'provider', retryable: true });
    expect(errors[1]).toMatchObject({ code: 'policyCapacityUnavailable', source: 'engine', retryable: false });
    expect(h.notices).toEqual(['注意']);
    expect(h.audits.some((a) => a.kind === 'unknown-error-code' && a.summary.code === 'policyCapacityUnavailable')).toBe(true);
  });
});

describe('KapTranscriptIngress tool / meta / background 出口', () => {
  it('tool frame：首见开卡一次、progress 末行、done/error 收卡一次、对象 output 全文', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    h.ingress.onOps(
      opsFrame('main', [frameOp(toolFrame('tc-1', { display: { kind: 'command', command: 'ls -la' } }))], 3),
    );
    h.ingress.onOps(
      opsFrame('main', [frameOp(toolFrame('tc-1', { state: 'running', progress: { kind: 'stdout', text: 'line1\nline2' } }))], 4),
    );
    h.ingress.onOps(
      opsFrame('main', [frameOp(toolFrame('tc-1', { state: 'done', output: { ok: true, count: 2 } }))], 5),
    );
    h.ingress.onOps(
      opsFrame('main', [frameOp(toolFrame('tc-1', { state: 'done', output: { ok: true, count: 2 } }))], 6),
    );
    h.ingress.onOps(
      opsFrame('main', [frameOp(toolFrame('tc-2', { state: 'error', error: 'boom' }))], 7),
    );

    const starts = h.events.filter((e) => e.type === 'tool.call.started');
    expect(starts).toHaveLength(1);
    expect(starts[0]?.payload).toMatchObject({ toolCallId: 'tc-1', name: 'Bash', args: { command: 'ls' } });
    const progress = h.events.filter((e) => e.type === 'tool.progress');
    expect(progress).toHaveLength(1);
    expect(progress[0]?.payload).toMatchObject({ toolCallId: 'tc-1', update: { text: 'line2' } });
    const results = h.events.filter((e) => e.type === 'tool.result');
    expect(results).toHaveLength(2);
    expect(results[0]?.payload).toMatchObject({ toolCallId: 'tc-1', output: '{"ok":true,"count":2}', isError: false });
    expect(results[1]?.payload).toMatchObject({ toolCallId: 'tc-2', isError: true });
    expect('output' in (results[1]?.payload ?? {})).toBe(false);
  });

  it.each([
    {
      name: 'Edit',
      args: { path: '/tmp/a.ts', old_string: 'a', new_string: 'b' },
      display: { kind: 'file_io', operation: 'edit', path: '/tmp/a.ts', before: 'a', after: 'b' },
    },
    {
      name: 'Agent',
      args: { description: '调查', prompt: '读代码', subagent_type: 'explore' },
      display: { kind: 'agent_call', agent_name: 'explore', prompt: '读代码' },
    },
  ])('tool.call.delta 先到：正式 started 必须补全 $name 的结构化开卡，后续帧不得重复开卡', ({ name, args, display }) => {
    const h = makeHarness();
    const toolCallId = `tc-delta-${name}`;
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    const inputText = JSON.stringify(args);
    h.ingress.onOps(
      opsFrame('main', [frameOp(toolFrame(toolCallId, { name, input: undefined, inputText }))], 3),
    );
    h.ingress.onOps(
      opsFrame('main', [frameOp(toolFrame(toolCallId, { name, input: args, inputText, display }))], 4),
    );
    h.ingress.onOps(
      opsFrame(
        'main',
        [frameOp(toolFrame(toolCallId, { name, input: args, inputText, display, progress: { kind: 'stdout', text: 'next' } }))],
        5,
      ),
    );

    const starts = h.events.filter((e) => e.type === 'tool.call.started');
    expect(starts).toHaveLength(2);
    expect(starts[0]?.payload).toMatchObject({ toolCallId, name });
    expect(starts[0]?.payload.display).toBeUndefined();
    expect(starts[1]?.payload).toMatchObject({ toolCallId, name, args, display });
  });

  it('TodoList 工具帧被抑制（只由 todo.upsert 出计划）', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    h.ingress.onOps(
      opsFrame('main', [frameOp(toolFrame('tc-todo', { name: 'TodoList', input: { todos: [{ title: 'A', status: 'done' }] } }))], 3),
    );
    expect(h.events.filter((e) => e.type === 'tool.call.started')).toHaveLength(0);
  });

  it('meta.merge：modes/permission/model/context 只对 main 发 agent.status.updated；null = 退出', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          {
            op: 'meta.merge',
            meta: {
              modes: { plan: {}, swarm: {}, tower: {} },
              agent: { model: 'k2', permission: 'auto', contextTokens: 10, maxContextTokens: 100 },
            },
          },
        ],
        2,
      ),
    );
    const statuses = h.events.filter((e) => e.type === 'agent.status.updated').map((e) => e.payload);
    expect(statuses).toHaveLength(1);
    expect(statuses[0]).toMatchObject({
      agentId: 'main',
      planMode: true,
      swarmMode: true,
      towerMode: true,
      model: 'k2',
      permission: 'auto',
      contextTokens: 10,
      maxContextTokens: 100,
    });

    h.ingress.onOps(opsFrame('main', [{ op: 'meta.merge', meta: { modes: { plan: null } } }], 3));
    const last = h.events.filter((e) => e.type === 'agent.status.updated').at(-1)?.payload;
    expect(last).toEqual({ agentId: 'main', planMode: false });

    const before = h.events.length;
    h.ingress.onOps(opsFrame('sa1', [{ op: 'meta.merge', meta: { agent: { model: 'child-model' } } }], 2));
    expect(h.events.length).toBe(before);
  });

  it('detached shell 进后台账本；task.outputTail 映射到对应工具卡的 progress', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    h.ingress.onOps(opsFrame('main', [frameOp(toolFrame('tc-sh', { name: 'Bash', taskId: 'sh1' }))], 3));
    h.ingress.onOps(
      opsFrame(
        'main',
        [taskOp({ taskId: 'sh1', kind: 'shell', state: 'running', detached: true, description: '跑脚本' })],
        4,
      ),
    );
    h.ingress.onOps(
      opsFrame('main', [{ op: 'append', target: { type: 'task', taskId: 'sh1' }, offset: 0, text: 'one\ntwo' }], 5),
    );
    const started = h.events.find((e) => e.type === 'background.task.started');
    expect(started?.payload).toMatchObject({ info: { taskId: 'sh1', kind: 'shell', description: '跑脚本' } });
    const progress = h.events.filter((e) => e.type === 'tool.progress');
    expect(progress.at(-1)?.payload).toMatchObject({ toolCallId: 'tc-sh', update: { text: 'two' } });

    h.ingress.onOps(
      opsFrame('main', [taskOp({ taskId: 'sh1', kind: 'shell', state: 'completed', detached: true, description: '跑脚本' })], 6),
    );
    expect(h.events.filter((e) => e.type === 'background.task.terminated')).toHaveLength(1);
    h.ingress.onOps(
      opsFrame('main', [taskOp({ taskId: 'sh1', kind: 'shell', state: 'completed', detached: true, description: '跑脚本' })], 7),
    );
    expect(h.events.filter((e) => e.type === 'background.task.terminated')).toHaveLength(1);
  });

  it('冷启动 terminal task 没有既有视图：不重放子代理卡', () => {
    const h = makeHarness();
    h.ingress.onReset(
      resetFrame(
        'main',
        {
          meta: { activity: 'idle' },
          tasks: [{ taskId: 'old', kind: 'subagent', state: 'completed', agentId: 'old-agent', description: '历史' }],
        },
        1,
      ),
    );
    expect(h.events.filter((e) => e.type.startsWith('subagent.'))).toHaveLength(0);
  });

  it('activity idle 后 2s 宽限收尾背景 turn（onTick）', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(
      opsFrame('main', [turnOp(liveTurn('t1', { origin: { kind: 'cron' } })), stepOp(stepOf())], 2),
    );
    expect(h.events.filter((e) => e.type === 'turn.started')).toHaveLength(1);
    h.ingress.onOps(opsFrame('main', [{ op: 'meta.merge', meta: { activity: 'idle' } }], 3));
    h.ingress.onTick(11_999);
    expect(h.events.filter((e) => e.type === 'turn.ended')).toHaveLength(0);
    h.ingress.onTick(12_000);
    const end = h.events.find((e) => e.type === 'turn.ended');
    expect(end?.payload).toMatchObject({ turnId: 1, reason: 'background' });
  });

  it('turn.error / wedged：可见 error 且不伪造 completed', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1')), stepOp(stepOf())], 2));
    h.ingress.onOps(
      opsFrame('main', [turnOp(liveTurn('t1', { state: 'failed', wedged: true, error: 'model crashed' }))], 3),
    );
    const error = h.events.find((e) => e.type === 'error');
    expect(error?.payload).toMatchObject({ code: 'turn-wedged', source: 'engine', message: 'model crashed' });
    const end = h.events.find((e) => e.type === 'turn.ended');
    expect(end?.payload).toMatchObject({ reason: 'failed' });
  });
});

describe('KapTranscriptIngress task / subagent / interaction / todo / prompt', () => {
  it('task.upsert 合成子代理生命周期；子代理过程流按 agentId 路由；空 reset 不污染主账本', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    h.ingress.onOps(
      opsFrame(
        'main',
        [
          frameOp(
            toolFrame('tc-parent', {
              name: 'Agent',
              display: { kind: 'agent_call', agent_name: 'explore' },
              agentRefs: [{ agentId: 'sa1', role: 'child' }],
            }),
          ),
        ],
        3,
      ),
    );
    h.ingress.onOps(
      opsFrame('main', [taskOp({ taskId: 'task-1', kind: 'subagent', state: 'running', agentId: 'sa1', detached: true, description: '查资料', model: 'k2' })], 4),
    );

    const spawned = h.events.find((e) => e.type === 'subagent.spawned');
    expect(spawned?.payload).toMatchObject({
      subagentId: 'sa1',
      subagentName: 'explore',
      description: '查资料',
      parentToolCallId: 'tc-parent',
      parentFrameAgentId: 'main',
      runInBackground: true,
      v2: true,
    });
    const bgStarted = h.events.find((e) => e.type === 'background.task.started');
    expect(bgStarted?.payload).toMatchObject({
      info: { taskId: 'task-1', kind: 'agent', agentId: 'sa1', subagentType: 'explore', parentToolCallId: 'tc-parent' },
    });

    // 历史补种期 live 先到：先缓冲，ready 后按序回放
    h.ingress.onOps(opsFrame('sa1', [turnOp(liveTurn('t1')), stepOp(stepOf('t1.1'))], 5));
    h.ingress.onOps(opsFrame('sa1', [frameOp(textFrame('t1.1.f1', '子代理正文'))], 6));
    expect(h.events.filter((e) => e.type === 'assistant.delta')).toHaveLength(0);
    h.ingress.markSubagentHistory('sa1', 'ready');
    const childDeltas = h.events.filter((e) => e.type === 'assistant.delta');
    expect(childDeltas).toHaveLength(1);
    expect(childDeltas[0]?.payload).toMatchObject({ agentId: 'sa1', delta: '子代理正文' });

    h.ingress.onOps(opsFrame('sa1', [stepOp(stepOf('t1.1', { usage: usage(3, 0, 0, 4) }))], 7));
    expect(h.events.find((e) => e.type === 'turn.step.completed')?.payload).toMatchObject({ agentId: 'sa1', calls: 1 });
    expect(h.events.filter((e) => e.type === 'turn.started')).toHaveLength(1); // 只有 main 的 t1

    h.ingress.onOps(
      opsFrame('main', [taskOp({ taskId: 'task-1', kind: 'subagent', state: 'completed', agentId: 'sa1', detached: true, description: '查资料', resultSummary: '查完了', usage: usage(3, 0, 0, 4) })], 8),
    );
    const done = h.events.find((e) => e.type === 'subagent.completed');
    expect(done?.payload).toMatchObject({ subagentId: 'sa1', resultSummary: '查完了', v2: true });
    expect(h.events.filter((e) => e.type === 'background.task.terminated')).toHaveLength(1);
    h.ingress.onOps(
      opsFrame('main', [taskOp({ taskId: 'task-1', kind: 'subagent', state: 'completed', agentId: 'sa1', detached: true, description: '查资料' })], 9),
    );
    expect(h.events.filter((e) => e.type === 'subagent.completed')).toHaveLength(1);

    // 空 reset 只清 child store
    const before = h.events.length;
    h.ingress.onReset(resetFrame('sa1', { meta: { activity: 'idle' } }, 10));
    expect(h.events.length).toBe(before);
    expect(h.store.stateOf('main')?.meta.goal).toBeUndefined();
    expect(h.store.stateOf('sa1')?.seeded).toBe(true);
  });

  it.each([
    { name: '开卡前子 agent meta 先到 → 随 spawned 带出', metaFirst: true },
    { name: '开卡后子 agent meta 才到 → 补发 subagent.model.updated', metaFirst: false },
  ])('旧版引擎 task/spawned 不带 model：子 agent 自身 meta.agent.model 补显 · $name', ({ metaFirst }) => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    h.ingress.onOps(
      opsFrame(
        'main',
        [frameOp(toolFrame('tc-parent', { name: 'Agent', display: { kind: 'agent_call', agent_name: 'plan' }, agentRefs: [{ agentId: 'sa1', role: 'child' }] }))],
        3,
      ),
    );
    const metaOps = opsFrame('sa1', [{ op: 'meta.merge', meta: { agent: { model: 'k3-pro' } } }], 2);
    if (metaFirst) h.ingress.onOps(metaOps);
    h.ingress.onOps(
      opsFrame('main', [taskOp({ taskId: 'task-1', kind: 'subagent', state: 'running', agentId: 'sa1', detached: true, description: '审核' })], 4),
    );
    if (!metaFirst) h.ingress.onOps(metaOps);
    h.ingress.markSubagentHistory('sa1', 'ready');

    const spawned = h.events.find((e) => e.type === 'subagent.spawned');
    const updates = h.events.filter((e) => e.type === 'subagent.model.updated');
    if (metaFirst) {
      expect(spawned?.payload).toMatchObject({ subagentId: 'sa1', model: 'k3-pro' });
      expect(updates).toHaveLength(0);
    } else {
      expect(spawned?.payload.model).toBeUndefined();
      expect(updates).toHaveLength(1);
      expect(updates[0]?.payload).toMatchObject({ subagentId: 'sa1', model: 'k3-pro' });
    }
    h.ingress.onOps(opsFrame('sa1', [{ op: 'meta.merge', meta: { agent: { model: 'k3-pro' } } }], 9));
    expect(h.events.filter((e) => e.type === 'subagent.model.updated')).toHaveLength(updates.length);
  });

  it('无父 ref 的子代理在 750ms 宽限后独立出卡；swarm 成员带展示序号', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    h.ingress.onOps(
      opsFrame('main', [taskOp({ taskId: 'task-noref', kind: 'subagent', state: 'running', agentId: 'sa-noref', detached: false, description: '独立' })], 3),
    );
    expect(h.events.filter((e) => e.type === 'subagent.spawned')).toHaveLength(0);
    h.ingress.onTick(10_750);
    const spawned = h.events.find((e) => e.type === 'subagent.spawned');
    expect(spawned?.payload).toMatchObject({ subagentId: 'sa-noref', runInBackground: false });
    expect(spawned?.payload.parentToolCallId).toBeUndefined();

    h.ingress.onOps(
      opsFrame('main', [frameOp(toolFrame('tc-swarm', { name: 'AgentSwarm', display: { kind: 'agent_call', agent_name: 'member' }, agentRefs: [{ agentId: 'sa-sw', role: 'member' }] }))], 4),
    );
    h.ingress.onOps(
      opsFrame('main', [taskOp({ taskId: 'task-sw', kind: 'subagent', state: 'running', agentId: 'sa-sw', detached: true, description: '成员' })], 5),
    );
    const swarm = h.events.filter((e) => e.type === 'subagent.spawned').at(-1);
    expect(swarm?.payload).toMatchObject({ subagentId: 'sa-sw', swarmIndex: 0, swarmRole: 'member' });
  });

  it('interaction.upsert 只收卡不出卡：pending 静默，ended 调 resolveInteraction 一次', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(
      opsFrame('main', [{ op: 'interaction.upsert', interaction: { kind: 'interaction', interactionId: 'i1', state: 'pending' } }], 2),
    );
    expect(h.events).toEqual([]);
    expect(h.resolved).toEqual([]);

    h.ingress.onOps(
      opsFrame('main', [{ op: 'interaction.upsert', interaction: { kind: 'interaction', interactionId: 'i1', state: 'ended' } }], 3),
    );
    expect(h.events).toEqual([]);
    expect(h.resolved).toEqual(['i1']);
    h.ingress.onOps(
      opsFrame('main', [{ op: 'interaction.upsert', interaction: { kind: 'interaction', interactionId: 'i1', state: 'ended' } }], 4),
    );
    expect(h.resolved).toEqual(['i1']);
  });

  it('todo.upsert 合成 TodoList tool 事件（空数组清空），同内容幂等', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn()), stepOp(stepOf())], 2));
    h.ingress.onOps(
      opsFrame('main', [{ op: 'todo.upsert', todo: { todoId: 'td1', items: [{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }] } }], 3),
    );
    const first = h.events.find((e) => e.type === 'tool.call.started');
    expect(first?.payload).toMatchObject({ name: 'TodoList' });
    expect((first?.payload.args as { todos: unknown[] }).todos).toEqual([
      { title: 'A', status: 'done' },
      { title: 'B', status: 'in_progress' },
    ]);
    h.ingress.onOps(
      opsFrame('main', [{ op: 'todo.upsert', todo: { todoId: 'td1', items: [{ title: 'A', status: 'done' }, { title: 'B', status: 'in_progress' }] } }], 4),
    );
    expect(h.events.filter((e) => e.type === 'tool.call.started')).toHaveLength(1);
    h.ingress.onOps(opsFrame('main', [{ op: 'todo.upsert', todo: { todoId: 'td1', items: [] } }], 5));
    expect(h.events.filter((e) => e.type === 'tool.call.started')).toHaveLength(2);
    expect((h.events.at(-1)?.payload.args as { todos: unknown[] }).todos).toEqual([]);
  });

  it('prompt 终态：completed/aborted 每 prompt 一次；running/child 不发', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }));
    h.ingress.onOps(opsFrame('main', [{ op: 'prompt.upsert', prompt: { promptId: 'p1', status: 'running' } }], 2));
    expect(h.events).toEqual([]);
    h.ingress.onOps(opsFrame('main', [{ op: 'prompt.upsert', prompt: { promptId: 'p1', status: 'completed' } }], 3));
    h.ingress.onOps(opsFrame('main', [{ op: 'prompt.upsert', prompt: { promptId: 'p1', status: 'completed' } }], 4));
    h.ingress.onOps(opsFrame('main', [{ op: 'prompt.upsert', prompt: { promptId: 'p2', status: 'aborted' } }], 5));
    h.ingress.onOps(opsFrame('sa1', [{ op: 'prompt.upsert', prompt: { promptId: 'p3', status: 'completed' } }], 6));
    expect(h.events.filter((e) => e.type === 'prompt.completed').map((e) => e.payload.promptId)).toEqual(['p1']);
    expect(h.events.filter((e) => e.type === 'prompt.aborted').map((e) => e.payload.promptId)).toEqual(['p2']);
  });
});

describe('KapTranscriptIngress watermark / resync / 纯函数', () => {
  it('watermarks 只暴露 >0 且夹到 lastSeen；seq 缺失仍应用 op 但不推进 watermark', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1'))], 3));
    expect(h.ingress.watermarks()).toEqual({ main: 3 });
    expect(h.store.stateOf('main')?.watermark).toBe(3);

    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t2'))], undefined));
    expect(h.events.filter((e) => e.type === 'turn.started').map((e) => e.payload.turnId)).toEqual([1, 2]);
    expect(h.store.stateOf('main')?.watermark).toBe(3);
    expect(h.audits.some((a) => a.kind === 'transcript-seq-missing')).toBe(true);
  });

  it('seq gap 30s 限流；连续两次失败后停止自动 resync 并 notice', () => {
    const h = makeHarness();
    h.ingress.onReset(resetFrame('main', { meta: { activity: 'idle' } }, 1));
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t1'))], 4));
    expect(h.resyncs).toEqual([{ agentId: 'main', reason: 'seq-gap' }]);
    h.setNow(11_000);
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t2'))], 7));
    expect(h.resyncs).toHaveLength(1);
    h.setNow(41_000);
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t3'))], 10));
    expect(h.resyncs).toHaveLength(2);
    h.setNow(71_000);
    h.ingress.onOps(opsFrame('main', [turnOp(liveTurn('t4'))], 13));
    expect(h.resyncs).toHaveLength(2);
    expect(h.notices.length).toBeGreaterThan(0);
    expect(h.audits.some((a) => a.kind === 'transcript-resync-exhausted')).toBe(true);
  });

  it('engineTurnOrdinal：tN / 纯数字 / 非标准 FNV 稳定正整数', () => {
    expect(engineTurnOrdinal('t12')).toBe(12);
    expect(engineTurnOrdinal('12')).toBe(12);
    const audits: string[] = [];
    const bad = engineTurnOrdinal('weird-turn', (kind) => audits.push(kind));
    expect(bad).toBe(engineTurnOrdinal('weird-turn'));
    expect(Number.isSafeInteger(bad)).toBe(true);
    expect(bad).toBeGreaterThan(0);
    expect(bad).toBeLessThan(2 ** 31);
    expect(audits).toEqual(['turn-id-nonstandard']);
  });
});
