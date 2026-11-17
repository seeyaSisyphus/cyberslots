import { describe, expect, it } from 'vitest';

import type {
  ConversationItem,
  ConversationRetryState,
  ConversationStepSummary,
  ConversationTurn,
  ConversationTurnHeader,
  KapAgentFeedFrame,
  TranscriptTask,
} from './kapTranscriptTypes';
import { appendAtOffset, KapTranscriptStore } from './kapTranscriptStore';

const NOW = '2026-11-16T00:00:00.000Z';

function convTurn(
  turnId: string,
  ordinal: number,
  over: Partial<ConversationTurn> = {},
): ConversationTurn {
  return {
    turn_id: turnId,
    ordinal,
    kind: 'agent',
    status: 'running',
    started_at: NOW,
    steps: [],
    items: [],
    ...over,
  };
}

function convHeader(
  turnId: string,
  ordinal: number,
  over: Partial<ConversationTurnHeader> = {},
): ConversationTurnHeader {
  return {
    turn_id: turnId,
    ordinal,
    kind: 'agent',
    status: 'running',
    started_at: NOW,
    steps: [],
    ...over,
  };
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

describe('KapTranscriptStore (Conversation v1) applyTurnsPage', () => {
  it('按 ordinal 排序入库，首次播种记录 seedMaxOrdinal 并提取 opener prompt_ids', () => {
    const store = new KapTranscriptStore();
    const userItem: ConversationItem = {
      type: 'user_message',
      item_id: 'u1',
      status: 'ended',
      outcome: 'completed',
      created_at: NOW,
      prompt_ids: ['p-1', 'p-2'],
      placement: 'opener',
      origin: { kind: 'user' },
      text: 'hi',
      attachments: [],
      skills: [],
    };
    const res = store.applyTurnsPage(
      'main',
      [
        convTurn('t_live', 2, { status: 'running' }),
        convTurn('t_0', 0, { status: 'ended', outcome: 'completed', items: [userItem] }),
        convTurn('t_1', 1, { status: 'ended', outcome: 'completed' }),
      ],
      true,
    );

    expect(res.wasSeeded).toBe(false);
    expect(res.removedTurns).toEqual([]);
    expect(res.turns.map((t) => t.header.turn_id)).toEqual(['t_0', 't_1', 't_live']);
    expect(res.turns[0]?.openerPromptIds).toEqual(['p-1', 'p-2']);

    const state = store.stateOf('main');
    expect(state?.seeded).toBe(true);
    expect(state?.hasMore).toBe(true);
    expect(state?.seedMaxOrdinal).toBe(1);
    expect(store.turnOrdinal('main', 't_live')).toBe(2);
  });

  it('重同步 applyTurnsPage：清理被 undo/裁掉的回合，同时保留 localTurn 并按 hasMore 保护更早页', () => {
    const store = new KapTranscriptStore();
    store.applyTurnsPage(
      'main',
      [
        convTurn('t_0', 0, { status: 'ended' }),
        convTurn('t_1', 1, { status: 'ended' }),
        convTurn('t_2', 2, { status: 'ended' }),
      ],
      false,
    );
    store.setLocalTurn('main', 't_1', 42);

    // hasMore=true，当前页只覆盖 ordinal>=1（t_0 在更早分页里不该被删；t_2 被 undo 缺席应被删）
    const res = store.applyTurnsPage('main', [convTurn('t_1', 1, { status: 'ended' })], true);
    expect(res.wasSeeded).toBe(true);
    expect(res.removedTurns.map((t) => t.header.turn_id)).toEqual(['t_2']);
    expect(store.localTurn('main', 't_1')).toBe(42);
    expect(store.stateOf('main')?.turns.has('t_0')).toBe(true);
    expect(store.stateOf('main')?.turns.has('t_2')).toBe(false);

    // hasMore=false 且空页时，清空当前仍存的回合
    const res2 = store.applyTurnsPage('main', [], false);
    expect(res2.removedTurns.map((t) => t.header.turn_id)).toEqual(['t_0', 't_1']);
    expect(store.stateOf('main')?.turns.size).toBe(0);
  });
});

describe('KapTranscriptStore per-agent 隔离', () => {
  it('child 状态不污染 main，allAgents / reset 全清', () => {
    const store = new KapTranscriptStore();
    store.applyTurnsPage('main', [convTurn('tm', 0)], false);
    store.applyTurnsPage('child', [convTurn('tc', 0)], false);
    expect(store.allAgents().sort()).toEqual(['child', 'main']);
    expect(store.stateOf('main')?.turns.has('tc')).toBe(false);
    expect(store.stateOf('child')?.turns.has('tc')).toBe(true);

    store.reset();
    expect(store.allAgents()).toEqual([]);
    expect(store.stateOf('main')).toBeUndefined();
  });
});

describe('KapTranscriptStore turn/item 增量更新与删除', () => {
  it('applyTurnHeader 合并 steps；applyTurnUpdated 更新 step 并清 retry', () => {
    const store = new KapTranscriptStore();
    const step1: ConversationStepSummary = { index: 1, outcome: 'completed', started_at: NOW };
    store.applyTurnHeader('main', convHeader('t_1', 1, { steps: [step1] }));

    const retry: ConversationRetryState = {
      attempt: 1,
      next_attempt: 2,
      max_attempts: 3,
      delay_ms: 500,
      error: { name: 'RateLimit', message: 'slow down', status_code: 429 },
    };
    const withRetry = store.applyTurnUpdated('main', 't_1', undefined, retry, true);
    expect(withRetry?.header.retry).toEqual(retry);

    const step2: ConversationStepSummary = {
      index: 2,
      outcome: 'completed',
      started_at: NOW,
      usage: { input_other: 10, output: 5, input_cache_read: 2, input_cache_creation: 1 },
    };
    const cleared = store.applyTurnUpdated('main', 't_1', step2, undefined, false);
    expect(cleared?.header.retry).toBeUndefined();
    expect(cleared?.header.steps.map((s) => s.index)).toEqual([1, 2]);
  });

  it('applyItem / applyItemDelta / applyItemUpdated / applyItemRemoved / applyTurnsRemoved', () => {
    const store = new KapTranscriptStore();
    store.applyTurnHeader('main', convHeader('t_1', 1));

    const textItem: ConversationItem = {
      type: 'assistant_message',
      item_id: 'a1',
      status: 'running',
      created_at: NOW,
      text: '你好',
    };
    const toolItem: ConversationItem = {
      type: 'tool_call',
      item_id: 'tc1',
      status: 'running',
      created_at: NOW,
      name: 'Bash',
      started_at: NOW,
      input_text: '{"cmd":',
    };
    store.applyItem('main', 't_1', textItem);
    store.applyItem('main', 't_1', toolItem);

    const dText = store.applyItemDelta('main', 't_1', 'a1', 'text', '世界');
    expect(dText?.item.type === 'assistant_message' && dText.item.text).toBe('你好世界');

    const dIn = store.applyItemDelta('main', 't_1', 'tc1', 'input_text', '"ls"}');
    const dOut = store.applyItemDelta('main', 't_1', 'tc1', 'output', 'ok\n');
    expect(dIn?.item.type === 'tool_call' && dIn.item.input_text).toBe('{"cmd":"ls"}');
    expect(dOut?.item.type === 'tool_call' && dOut.item.output).toBe('ok\n');

    const updated = store.applyItemUpdated('main', 't_1', 'tc1', {
      status: 'ended',
      outcome: 'completed',
      output: 'ok\ndone',
    });
    expect(updated?.status).toBe('ended');
    expect(updated?.output).toBe('ok\ndone');

    expect(store.applyItemRemoved('main', 't_1', 'a1')).toBe(true);
    expect(store.applyItemRemoved('main', 't_1', 'missing')).toBe(false);
    expect(store.stateOf('main')?.turns.get('t_1')?.itemOrder).toEqual(['tc1']);

    const removedTurns = store.applyTurnsRemoved('main', ['t_1', 'nonexistent']);
    expect(removedTurns).toHaveLength(1);
    expect(store.stateOf('main')?.turns.size).toBe(0);
  });
});

describe('KapTranscriptStore feed / task rank / appendAtOffset', () => {
  it('applyAgentFeed 返回 prev/next 供差分对比', () => {
    const store = new KapTranscriptStore();
    const f1: KapAgentFeedFrame = {
      type: 'agent',
      session_id: 's1',
      agent_id: 'main',
      event_created_at: NOW,
      status: 'idle',
      compacting: false,
      model: 'm1',
      plan_mode: false,
      swarm_mode: false,
      tower_mode: false,
    };
    const r1 = store.applyAgentFeed('main', f1);
    expect(r1.prev).toBeUndefined();
    expect(r1.next.model).toBe('m1');

    const r2 = store.applyAgentFeed('main', { ...f1, status: 'running', model: 'm2' });
    expect(r2.prev?.model).toBe('m1');
    expect(r2.next.model).toBe('m2');
  });

  it('task running→completed 只结算一次；迟到 running/第二终态都不回退', () => {
    const store = new KapTranscriptStore();
    store.upsertTask('main', task());
    store.upsertTask('main', task({ state: 'completed', resultSummary: 'ok' }));
    expect(store.stateOf('main')?.tasks.get('task1')?.state).toBe('completed');

    store.upsertTask('main', task({ state: 'running' }));
    expect(store.stateOf('main')?.tasks.get('task1')?.state).toBe('completed');

    store.upsertTask('main', task({ state: 'failed', error: 'boom' }));
    expect(store.stateOf('main')?.tasks.get('task1')?.state).toBe('completed');
  });

  it('appendAtOffset 覆盖正常拼接、幂等、越界与重叠冲突边界', () => {
    expect(appendAtOffset('abc', 3, 'd')).toEqual({ ok: true, next: 'abcd', appended: 'd' });
    expect(appendAtOffset('abc', 1, 'bc')).toEqual({ ok: true, next: 'abc', appended: '' });
    expect(appendAtOffset('abc', 4, 'x')).toEqual({ ok: false, gap: { expected: 3, got: 4 } });
    expect(appendAtOffset('abc', 1, 'bX')).toEqual({ ok: false, gap: { expected: 3, got: 1 } });
  });
});
