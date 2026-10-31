import { describe, expect, it } from 'vitest';

import type {
  StepUsage,
  TranscriptFrame,
  TranscriptInteraction,
  TranscriptMeta,
  TranscriptOp,
  TranscriptSnapshot,
  TranscriptTask,
  TranscriptTextFrame,
  TranscriptToolFrame,
  TranscriptTurn,
} from './kapTranscriptTypes';
import {
  appendAtOffset,
  KapTranscriptStore,
  MAX_TRANSCRIPT_OPS,
  MAX_TRANSCRIPT_OP_TEXT,
  type KapApplyResult,
} from './kapTranscriptStore';

const usage = (inputOther = 0, output = 0, inputCacheRead = 0, inputCacheCreation = 0): StepUsage => ({
  inputOther,
  output,
  inputCacheRead,
  inputCacheCreation,
});

function snapshot(over: Partial<TranscriptSnapshot> = {}): TranscriptSnapshot {
  return {
    items: [],
    tasks: [],
    interactions: [],
    attachments: [],
    todos: [],
    prompts: [],
    meta: { activity: 'idle' },
    ...over,
  };
}

function textFrame(text: string, role: TranscriptTextFrame['role'] = 'assistant', frameId = 'f1'): TranscriptTextFrame {
  return { kind: 'text', frameId, text, role };
}

function turn(turnId = 't1', state: TranscriptTurn['state'] = 'running', origin: TranscriptTurn['origin'] = { kind: 'user' }): TranscriptTurn {
  return { kind: 'turn', turnId, ordinal: Number(turnId.slice(1)) || 0, state, origin, steps: [] };
}

function frameOp(frame: TranscriptFrame, turnId = 't1', stepId = 't1.1'): TranscriptOp {
  return { op: 'frame.upsert', turnId, stepId, frame };
}

function appendOp(offset: number, text: string, turnId = 't1', stepId = 't1.1', frameId = 'f1'): TranscriptOp {
  return { op: 'append', target: { type: 'frame', turnId, stepId, frameId }, offset, text };
}

function task(over: Partial<TranscriptTask> = {}): TranscriptTask {
  return {
    taskId: 'task1',
    kind: 'subagent',
    state: 'running',
    detached: false,
    outputTail: '',
    ...over,
  };
}

function interaction(over: Partial<TranscriptInteraction> = {}): TranscriptInteraction {
  return {
    interactionId: 'int1',
    interactionKind: 'approval',
    state: 'pending',
    ...over,
  };
}

function apply(store: KapTranscriptStore, ops: TranscriptOp[], seq: number, agentId = 'main'): KapApplyResult {
  return store.applyOps(agentId, ops, seq);
}

function frameOf(store: KapTranscriptStore, frameId = 'f1') {
  return store.stateOf('main')?.frames.get(frameId);
}

describe('KapTranscriptStore reset：只播种、不回放', () => {
  it('reset 的 items 即使包含 turn/text/tool 也不产生 turn/frame/step 状态或回放键', () => {
    const store = new KapTranscriptStore();
    const textTurn: TranscriptTurn = {
      ...turn('t0', 'completed'),
      steps: [
        {
          kind: 'step',
          stepId: 't0.1',
          turnId: 't0',
          ordinal: 1,
          state: 'completed',
          frames: [textFrame('历史正文'), { kind: 'tool', frameId: 'f1', toolCallId: 'tc1', name: 'Bash', state: 'done' }],
        },
      ],
    };
    const result = store.applyReset(
      'main',
      snapshot({
        items: [
          textTurn,
          { kind: 'marker', markerId: 'm1', marker: 'notice', payload: { message: 'hi' } },
          { kind: 'taskref', refId: 'ref-task1', taskId: 'task1' },
        ],
        tasks: [task({ detached: true })],
      }),
      7,
    );
    expect([...result.changed].some((key) => /^(turn|step|frame):/.test(key))).toBe(false);
    const state = store.stateOf('main');
    expect(state?.turns.size).toBe(0);
    expect(state?.steps.size).toBe(0);
    expect(state?.frames.size).toBe(0);
    expect(state?.markers.has('m1')).toBe(true);
    expect(state?.taskRefs.has('ref-task1')).toBe(true);
    expect(state?.tasks.has('task1')).toBe(true);
    expect(state?.seeded).toBe(true);
    expect(state?.watermark).toBe(7);
  });

  it('reset 的 meta 是权威全量：activity/agent.phase 播种，watermark 落在该 agent', () => {
    const store = new KapTranscriptStore();
    const meta: TranscriptMeta = {
      activity: 'turn',
      goal: { objective: '发货', status: 'active', budgetUsed: 2 },
      agent: { model: 'kimi-k2', phase: { kind: 'running', turnId: 3, step: 1, stepId: 't3.1', since: 100 } },
    };
    store.applyReset('main', snapshot({ meta }), 4);
    const state = store.stateOf('main');
    expect(state?.activity).toBe('turn');
    expect(state?.phase?.kind).toBe('running');
    expect(state?.meta.goal?.objective).toBe('发货');
    expect(store.watermarkOf('main')).toBe(4);
  });

  it('ops 内的 reset 同样只播种：不回放 items，也不保留 wire→local 映射', () => {
    const store = new KapTranscriptStore();
    store.bindLocalTurn('main', 't0', 7);
    const snapshotWithItem = snapshot({
      items: [
        {
          ...turn('t0', 'completed'),
          steps: [{ kind: 'step', stepId: 't0.1', turnId: 't0', ordinal: 1, state: 'completed', frames: [textFrame('旧正文')] }],
        },
      ],
    });
    const result = apply(store, [{ op: 'reset', agentId: 'main', snapshot: snapshotWithItem }], 3);
    expect(result.applied).toBe(1);
    expect(result.resetInOps).toBe(snapshotWithItem);
    expect([...result.changed].some((key) => /^(turn|step|frame):/.test(key))).toBe(false);
    expect(store.stateOf('main')?.turns.size).toBe(0);
    expect(store.stateOf('main')?.frames.size).toBe(0);
    expect(store.localTurnOf('main', 't0')).toBeUndefined();
    expect(store.watermarkOf('main')).toBe(3);
  });
});

describe('KapTranscriptStore per-agent 隔离', () => {
  it('child reset/ops 不污染 main，removeAgent 只删目标 agent', () => {
    const store = new KapTranscriptStore();
    store.applyReset('main', snapshot({ tasks: [task({ taskId: 'main-task' })] }), 5);
    store.applyReset('child', snapshot({ tasks: [task({ taskId: 'child-task' })] }), 2);
    apply(store, [{ op: 'turn.upsert', turn: turn('t1') }], 3, 'child');
    expect(store.stateOf('main')?.turns.size).toBe(0);
    expect(store.stateOf('child')?.turns.size).toBe(1);
    expect(store.watermarkOf('main')).toBe(5);
    expect(store.watermarkOf('child')).toBe(3);
    expect(store.watermarks()).toEqual({ main: 5, child: 3 });

    store.removeAgent('child');
    expect(store.stateOf('child')).toBeUndefined();
    expect(store.watermarkOf('child')).toBeUndefined();
    expect(store.stateOf('main')?.tasks.has('main-task')).toBe(true);
    store.resetAll();
    expect(store.stateOf('main')).toBeUndefined();
    expect(store.watermarks()).toEqual({});
  });
});

describe('KapTranscriptStore seq 连续性', () => {
  it('重复批次整批丢弃；连续推进；跳号返回 gap 且仍应用；缺失 seq 不推进 watermark', () => {
    const store = new KapTranscriptStore();
    store.applyReset('main', snapshot(), 5);

    const duplicate = apply(store, [{ op: 'meta.merge', meta: { activity: 'turn' } }], 5);
    expect(duplicate.applied).toBe(0);
    expect(duplicate.changed.size).toBe(0);
    expect(store.stateOf('main')?.activity).toBe('idle');

    const continuous = apply(store, [{ op: 'meta.merge', meta: { activity: 'turn' } }], 6);
    expect(continuous.applied).toBe(1);
    expect(continuous.gap).toBeUndefined();
    expect(store.watermarkOf('main')).toBe(6);
    expect(store.stateOf('main')?.gapStreak).toBe(0);

    const gap = apply(store, [{ op: 'meta.merge', meta: { activity: 'disposing' } }], 9);
    expect(gap.gap).toEqual({ expected: 7, got: 9 });
    expect(gap.applied).toBe(1);
    expect(store.watermarkOf('main')).toBe(6);
    expect(store.stateOf('main')?.lastSeen).toBe(9);
    expect(store.stateOf('main')?.gapStreak).toBe(1);
    expect(store.stateOf('main')?.activity).toBe('disposing');

    const missing = store.applyOps('main', [{ op: 'meta.merge', meta: { activity: 'idle' } }], Number.NaN);
    expect(missing.applied).toBe(1);
    expect(store.watermarkOf('main')).toBe(6);
    expect(store.stateOf('main')?.activity).toBe('idle');

    // catch-up 从 watermark+1 逐批回放后，水位重新连续推进。
    apply(store, [{ op: 'meta.merge', meta: { activity: 'turn' } }], 7);
    apply(store, [{ op: 'meta.merge', meta: { activity: 'turn' } }], 8);
    apply(store, [{ op: 'meta.merge', meta: { activity: 'turn' } }], 9);
    expect(store.watermarkOf('main')).toBe(9);
    expect(store.stateOf('main')?.gapStreak).toBe(0);
  });

  it('超过 512 个 op 或单个 op 文本超过 8MiB 时整批丢弃且不推进 watermark', () => {
    const store = new KapTranscriptStore();
    store.applyReset('main', snapshot(), 1);
    const tooMany: TranscriptOp[] = Array.from({ length: MAX_TRANSCRIPT_OPS + 1 }, () => ({
      op: 'meta.merge',
      meta: { activity: 'turn' },
    }));
    expect(apply(store, tooMany, 2)).toMatchObject({ applied: 0, changed: expect.any(Set) });
    expect(store.watermarkOf('main')).toBe(1);

    const huge = store.applyOps('main', [frameOp(textFrame('x'.repeat(MAX_TRANSCRIPT_OP_TEXT + 1)))], 2);
    expect(huge.applied).toBe(0);
    expect(store.stateOf('main')?.frames.size).toBe(0);
    expect(store.watermarkOf('main')).toBe(1);
  });

  it('单个 op 解析失败只跳过该 op，后续 op 继续应用', () => {
    const store = new KapTranscriptStore();
    const result = store.applyOps(
      'main',
      [
        { op: 'turn.upsert', turn: { kind: 'turn' } } as unknown as TranscriptOp,
        { op: 'bogus.op' } as unknown as TranscriptOp,
        { op: 'turn.upsert', turn: turn('t1') },
        { op: 'meta.merge', meta: { activity: 'turn' } },
      ],
      1,
    );
    expect(result.applied).toBe(2);
    expect(result.changed.has('turn:t1')).toBe(true);
    expect(store.stateOf('main')?.turns.has('t1')).toBe(true);
    expect(store.stateOf('main')?.activity).toBe('turn');
  });
});

describe('KapTranscriptStore 正文 append 与全量 diff', () => {
  it('append 按 UTF-16 offset 拼接；重复内容幂等；越界/重叠不一致为 gap 不应用', () => {
    const store = new KapTranscriptStore();
    apply(store, [frameOp(textFrame('你好'))], 1);
    expect(frameOf(store)?.committedText).toBe('你好');
    expect(frameOf(store)?.emittedChars).toBe(2);

    apply(store, [appendOp(2, '世界')], 2);
    expect(frameOf(store)?.committedText).toBe('你好世界');
    expect(frameOf(store)?.emittedChars).toBe(4);

    const idempotent = apply(store, [appendOp(2, '世界')], 3);
    expect(idempotent.changed.size).toBe(0);
    expect(frameOf(store)?.committedText).toBe('你好世界');

    const gap = apply(store, [appendOp(10, 'X')], 4);
    expect(gap.changed.size).toBe(0);
    expect(frameOf(store)?.committedText).toBe('你好世界');

    const overlapGap = apply(store, [appendOp(1, 'X世界!')], 5);
    expect(overlapGap.changed.size).toBe(0);
    expect(frameOf(store)?.committedText).toBe('你好世界');
  });

  it('全量 frame.upsert 以权威全文更新；缩短/非前缀重写不回退 UI 水位', () => {
    const store = new KapTranscriptStore();
    apply(store, [frameOp(textFrame('Hello'))], 1);
    apply(store, [frameOp(textFrame('Hello world'))], 2);
    expect(frameOf(store)?.committedText).toBe('Hello world');
    expect(frameOf(store)?.emittedChars).toBe(11);
    apply(store, [frameOp(textFrame('Hello world!!'))], 3);
    expect(frameOf(store)?.emittedChars).toBe(13);

    apply(store, [frameOp(textFrame('Hello'))], 4);
    expect(frameOf(store)?.committedText).toBe('Hello');
    expect(frameOf(store)?.emittedChars).toBe(5);

    apply(store, [frameOp(textFrame('Hola'))], 5);
    expect(frameOf(store)?.committedText).toBe('Hola');
    expect(frameOf(store)?.emittedChars).toBe(4);

    apply(store, [frameOp(textFrame('Hola!!'))], 6);
    expect(frameOf(store)?.committedText).toBe('Hola!!');
    expect(frameOf(store)?.emittedChars).toBe(6);
  });

  it('role=user 的 text 只存不发口径（emittedChars 全量消费）；thinking 正常保存', () => {
    const store = new KapTranscriptStore();
    apply(store, [frameOp(textFrame('这是注入的用户文本', 'user', 'fu'))], 1);
    expect(frameOf(store, 'fu')?.committedText).toBe('这是注入的用户文本');
    expect(frameOf(store, 'fu')?.emittedChars).toBe(9);
    expect(frameOf(store, 'fu')?.role).toBe('user');

    apply(store, [frameOp({ kind: 'thinking', frameId: 'ft', text: '思考' })], 2);
    expect(frameOf(store, 'ft')?.committedText).toBe('思考');
    expect(frameOf(store, 'ft')?.emittedChars).toBe(2);
    expect(frameOf(store, 'ft')?.role).toBeUndefined();
  });

  it('appendAtOffset 直接覆盖幂等/越界/重叠不一致三种边界', () => {
    expect(appendAtOffset('abc', 1, 'bc')).toEqual({ ok: true, next: 'abc', appended: '' });
    expect(appendAtOffset('abc', 4, 'x')).toEqual({ ok: false, gap: { expected: 3, got: 4 } });
    expect(appendAtOffset('abc', 1, 'bX')).toEqual({ ok: false, gap: { expected: 3, got: 1 } });
  });
});

describe('KapTranscriptStore step usage 差分', () => {
  it('首个 usage（含全零）记全量；累计值只记增量；重复为 0；回退不双计', () => {
    const store = new KapTranscriptStore();
    const step = (stepId: string, u: StepUsage): TranscriptOp => ({
      op: 'step.upsert',
      turnId: 't1',
      step: { kind: 'step', stepId, turnId: 't1', ordinal: 1, state: 'running', frames: [], usage: u },
    });
    apply(store, [step('t1.1', usage(10, 1, 2, 3))], 1);
    let entry = store.stateOf('main')?.steps.get('t1.1');
    expect(entry?.lastUsageDelta).toEqual(usage(10, 1, 2, 3));
    expect(entry?.usageEmitted).toBe(true);

    apply(store, [step('t1.1', usage(10, 1, 2, 3))], 2);
    entry = store.stateOf('main')?.steps.get('t1.1');
    expect(entry?.lastUsageDelta).toEqual(usage());

    apply(store, [step('t1.1', usage(15, 2, 2, 3))], 3);
    entry = store.stateOf('main')?.steps.get('t1.1');
    expect(entry?.lastUsageDelta).toEqual(usage(5, 1, 0, 0));

    apply(store, [step('t1.1', usage(3, 0, 0, 0))], 4);
    entry = store.stateOf('main')?.steps.get('t1.1');
    expect(entry?.lastUsageDelta).toEqual(usage());

    apply(store, [step('t1.2', usage())], 5);
    entry = store.stateOf('main')?.steps.get('t1.2');
    expect(entry?.lastUsageDelta).toEqual(usage());
    expect(entry?.usageEmitted).toBe(true);
  });

  it('retry 内容不变时 retrySeen 稳定，变化时更新', () => {
    const store = new KapTranscriptStore();
    const retry = { failedAttempt: 1, nextAttempt: 2, maxAttempts: 3, delayMs: 100, errorName: 'E', errorMessage: 'boom' };
    const op = (r: typeof retry): TranscriptOp => ({
      op: 'step.upsert',
      turnId: 't1',
      step: { kind: 'step', stepId: 't1.1', turnId: 't1', ordinal: 1, state: 'running', frames: [], retry: r },
    });
    apply(store, [op(retry)], 1);
    const first = store.stateOf('main')?.steps.get('t1.1')?.retrySeen;
    apply(store, [op({ ...retry, delayMs: 200 })], 2);
    expect(store.stateOf('main')?.steps.get('t1.1')?.retrySeen).not.toBe(first);
  });
});

describe('KapTranscriptStore task / interaction / prompt 终态 rank', () => {
  it('task running→completed 只结算一次；迟到 running/第二终态都不回退', () => {
    const store = new KapTranscriptStore();
    const running = apply(store, [{ op: 'task.upsert', task: task() }], 1);
    expect(running.changed.has('task:task1')).toBe(true);
    const duplicate = apply(store, [{ op: 'task.upsert', task: task() }], 2);
    expect(duplicate.changed.size).toBe(0);

    apply(store, [{ op: 'task.upsert', task: task({ state: 'completed', resultSummary: 'ok' }) }], 3);
    expect(store.stateOf('main')?.tasks.get('task1')?.state).toBe('completed');

    const lateRunning = apply(store, [{ op: 'task.upsert', task: task() }], 4);
    expect(lateRunning.changed.size).toBe(0);
    expect(store.stateOf('main')?.tasks.get('task1')?.state).toBe('completed');

    const lateFailed = apply(store, [{ op: 'task.upsert', task: task({ state: 'failed', error: 'boom' }) }], 5);
    expect(lateFailed.changed.size).toBe(0);
    expect(store.stateOf('main')?.tasks.get('task1')?.state).toBe('completed');
  });

  it('interaction pending→approved 只终态一次；迟到 pending 不重开', () => {
    const store = new KapTranscriptStore();
    const pending = apply(store, [{ op: 'interaction.upsert', interaction: interaction() }], 1);
    expect(pending.changed.has('interaction:int1')).toBe(true);
    const duplicate = apply(store, [{ op: 'interaction.upsert', interaction: interaction() }], 2);
    expect(duplicate.changed.size).toBe(0);

    apply(store, [{ op: 'interaction.upsert', interaction: interaction({ state: 'approved' }) }], 3);
    expect(store.stateOf('main')?.interactions.get('int1')?.state).toBe('approved');
    const latePending = apply(store, [{ op: 'interaction.upsert', interaction: interaction() }], 4);
    expect(latePending.changed.size).toBe(0);
    expect(store.stateOf('main')?.interactions.get('int1')?.state).toBe('approved');
  });

  it('prompt running→completed 一次；迟到 running 忽略；todo 空数组可清空', () => {
    const store = new KapTranscriptStore();
    const prompt = (status: 'running' | 'completed' | 'aborted') => ({
      op: 'prompt.upsert' as const,
      prompt: { promptId: 'p1', status, createdAt: '2026-01-01T00:00:00Z' },
    });
    apply(store, [prompt('running')], 1);
    apply(store, [prompt('completed')], 2);
    expect(store.stateOf('main')?.prompts.get('p1')?.status).toBe('completed');
    const late = apply(store, [prompt('aborted')], 3);
    expect(late.changed.size).toBe(0);
    expect(store.stateOf('main')?.prompts.get('p1')?.status).toBe('completed');

    apply(store, [{ op: 'todo.upsert', todo: { todoId: 'td1', items: [{ title: 'a', status: 'done' }] } }], 4);
    apply(store, [{ op: 'todo.upsert', todo: { todoId: 'td1', items: [] } }], 5);
    expect(store.stateOf('main')?.todos.get('td1')?.items).toEqual([]);
  });
});

describe('KapTranscriptStore tool frame 状态', () => {
  const tool = (over: Partial<TranscriptToolFrame> = {}): TranscriptToolFrame => ({
    kind: 'tool',
    frameId: 'f1',
    toolCallId: 'tc1',
    name: 'Bash',
    state: 'running',
    ...over,
  });

  it('首见开卡；progress 只保留末行；done 收卡；迟到 running 不回退', () => {
    const store = new KapTranscriptStore();
    apply(store, [frameOp(tool())], 1);
    expect(frameOf(store)?.toolStarted).toBe(true);
    expect(frameOf(store)?.toolTerminal).toBe(false);

    apply(store, [frameOp(tool({ progress: { kind: 'stdout', text: 'line1\nline2' } }))], 2);
    expect(frameOf(store)?.lastProgressLine).toBe('line2');

    apply(store, [frameOp(tool({ state: 'done', output: { ok: true }, progress: { kind: 'stdout', text: 'line1\nline2\n' } }))], 3);
    expect(frameOf(store)?.lastOutput).toBe('{"ok":true}');
    expect(frameOf(store)?.toolTerminal).toBe(true);

    const lateRunning = apply(store, [frameOp(tool())], 4);
    expect(lateRunning.changed.size).toBe(0);
    expect(frameOf(store)?.toolTerminal).toBe(true);
  });

  it('首见即 done 也标记开卡+收卡，避免结果帧无卡可收', () => {
    const store = new KapTranscriptStore();
    apply(store, [frameOp(tool({ state: 'done', output: 'ok' }))], 1);
    expect(frameOf(store)?.toolStarted).toBe(true);
    expect(frameOf(store)?.toolTerminal).toBe(true);
  });
});

describe('KapTranscriptStore meta / marker / items.remove', () => {
  it('meta.merge 缺键 no-op、null 清空、agent 浅合并且 usage 整体替换', () => {
    const store = new KapTranscriptStore();
    store.applyReset(
      'main',
      snapshot({
        meta: {
          activity: 'idle',
          goal: { objective: '旧目标', status: 'active', budgetUsed: 3 },
          modes: { plan: { version: 1 }, swarm: { trigger: 'x' } },
          agent: { model: 'm1', usage: { total: usage(1, 1, 1, 1) } },
        },
      }),
      1,
    );
    apply(store, [{ op: 'meta.merge', meta: { activity: 'turn' } }], 2);
    let state = store.stateOf('main');
    expect(state?.meta.goal?.objective).toBe('旧目标');
    expect(state?.meta.modes?.plan?.version).toBe(1);
    expect(state?.meta.agent?.model).toBe('m1');

    apply(store, [{ op: 'meta.merge', meta: { goal: null, modes: { plan: null } } }], 3);
    state = store.stateOf('main');
    expect(state?.meta.goal).toBeUndefined();
    expect(state?.meta.modes?.plan).toBeUndefined();
    expect(state?.meta.modes?.swarm?.trigger).toBe('x');

    apply(store, [{ op: 'meta.merge', meta: { agent: { usage: { total: usage(9, 9, 9, 9) } } } }], 4);
    state = store.stateOf('main');
    expect(state?.meta.agent?.model).toBe('m1');
    expect(state?.meta.agent?.usage?.total).toEqual(usage(9, 9, 9, 9));
  });

  it('marker 幂等覆盖；items.remove 级联删除 turn 的 frame/step 与锚定 interaction', () => {
    const store = new KapTranscriptStore();
    store.applyReset('main', snapshot(), 1);
    const tool = { kind: 'tool' as const, frameId: 'f1', toolCallId: 'tc1', name: 'Bash', state: 'running' as const };
    apply(
      store,
      [
        { op: 'turn.upsert', turn: turn('t1') },
        frameOp(tool),
        { op: 'interaction.upsert', interaction: interaction({ toolCallId: 'tc1' }) },
        { op: 'marker.upsert', item: { kind: 'marker', markerId: 'm1', marker: 'notice', payload: { message: 'x' } } },
      ],
      2,
    );
    const markerAgain = apply(
      store,
      [{ op: 'marker.upsert', item: { kind: 'marker', markerId: 'm1', marker: 'notice', payload: { message: 'x' } } }],
      3,
    );
    expect(markerAgain.changed.size).toBe(0);

    const removed = apply(store, [{ op: 'items.remove', ids: ['t1', 'm1'] }], 4);
    expect(removed.changed.has('turn.live-removed')).toBe(true);
    const state = store.stateOf('main');
    expect(state?.turns.has('t1')).toBe(false);
    expect(state?.steps.size).toBe(0);
    expect(state?.frames.size).toBe(0);
    expect(state?.interactions.has('int1')).toBe(false);
    expect(state?.markers.has('m1')).toBe(false);
    expect(removed.changed.has('interaction:int1')).toBe(true);
  });
});

describe('KapTranscriptStore 本地 turn 映射与 ops 内 reset', () => {
  it('bindLocalTurn 在 turn 创建时继承；reset 清空 wire→local', () => {
    const store = new KapTranscriptStore();
    store.bindLocalTurn('main', 't1', 42);
    apply(store, [{ op: 'turn.upsert', turn: turn('t1') }], 1);
    expect(store.stateOf('main')?.turns.get('t1')?.localTurn).toBe(42);
    expect(store.localTurnOf('main', 't1')).toBe(42);

    const reset = apply(store, [{ op: 'reset', agentId: 'main', snapshot: snapshot() }], 2);
    expect(reset.resetInOps).toBeDefined();
    expect(store.stateOf('main')?.turns.has('t1')).toBe(false);
    expect(store.localTurnOf('main', 't1')).toBeUndefined();
    expect(store.watermarkOf('main')).toBe(2);
  });

  it('watermarks 只输出 >0 的 agent（seq 缺失时不制造 0 水位）', () => {
    const store = new KapTranscriptStore();
    store.applyOps('main', [{ op: 'meta.merge', meta: { activity: 'turn' } }], Number.NaN);
    expect(store.watermarks()).toEqual({});
    store.applyReset('child', snapshot(), 3);
    expect(store.watermarks()).toEqual({ child: 3 });
  });
});
