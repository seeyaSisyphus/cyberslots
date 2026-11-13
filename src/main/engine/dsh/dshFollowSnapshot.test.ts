import { describe, expect, it } from 'vitest';
import { applyFollowSnapshot, type DshFollowSnapshotEvent, type DshFollowSnapshotHost } from './dshFollowSnapshot';
import type { DshNormalizedEvent } from './protocol';

function makeHarness() {
  const presets: Array<string | null> = [];
  const replayed: DshNormalizedEvent[] = [];
  const goals: Array<DshFollowSnapshotEvent['goalProjection']> = [];
  const plans: boolean[] = [];
  const todos: Array<Array<{ content: string; status: string }>> = [];
  const modelsAdopted: Array<{ provider?: string; model?: string }> = [];
  const pressure: Array<{ used: number; size: number }> = [];
  let emittedModels = 0;
  let refreshedCommands = 0;

  const host: DshFollowSnapshotHost = {
    syncAgentPreset: (p) => presets.push(p),
    replayEvent: (e) => replayed.push(e),
    applyGoalSnapshot: (g) => goals.push(g),
    applyPlanState: (a) => plans.push(a),
    emitTodos: (t) => todos.push(t),
    adoptSelection: (s) => modelsAdopted.push(s),
    emitModels: () => {
      emittedModels++;
    },
    applyContextPressure: (used, size) => pressure.push({ used, size }),
    refreshCommands: () => {
      refreshedCommands++;
    },
  };

  return {
    host,
    presets,
    replayed,
    goals,
    plans,
    todos,
    modelsAdopted,
    pressure,
    getEmittedModels: () => emittedModels,
    getRefreshedCommands: () => refreshedCommands,
  };
}

describe('dshFollowSnapshot', () => {
  it('首订恢复持久投影并过滤普通历史记录', () => {
    const h = makeHarness();
    const goal: NonNullable<DshFollowSnapshotEvent['goalProjection']> = {
      objective: 'test',
      status: 'active',
      tokensUsed: 10,
      timeUsedSeconds: 1,
      roundsStarted: 1,
      maxGoalRounds: 5,
    };
    const snap: DshFollowSnapshotEvent = {
      kind: 'followSnapshot',
      sessionId: 'ses-1',
      cursor: 12,
      agentPresetProjection: 'standard',
      goalProjection: goal,
      planProjection: { active: true },
      todosProjection: [{ content: 'step 1', status: 'in_progress' }],
      modelSelection: { provider: 'openai', model: 'gpt-5' },
      contextPressure: { used: 4200, size: 128000 },
      events: [
        { kind: 'textDelta', sessionId: 'ses-1', text: 'old text', seq: 2 },
        { kind: 'userMessage', sessionId: 'ses-1', messageId: 'm-1', goalRound: 2, text: 'hi', seq: 3 },
      ],
    };

    const nextSeq = applyFollowSnapshot(snap, -1, false, h.host);
    expect(nextSeq).toBe(12);
    expect(h.presets).toEqual(['standard']);
    expect(h.goals).toEqual([goal]);
    expect(h.plans).toEqual([true]);
    expect(h.todos).toEqual([[{ content: 'step 1', status: 'in_progress' }]]);
    // 只有带 goalRound 的 userMessage 被重放，历史 textDelta 被过滤
    expect(h.replayed).toHaveLength(1);
    expect(h.replayed[0]?.kind).toBe('userMessage');
    expect(h.modelsAdopted).toEqual([{ provider: 'openai', model: 'gpt-5' }]);
    expect(h.getEmittedModels()).toBe(1);
    expect(h.pressure).toEqual([{ used: 4200, size: 128000 }]);
    expect(h.getRefreshedCommands()).toBe(1);
  });

  it('首订缺投影时按窗口事件回退，null 投影不复活旧记录', () => {
    const h = makeHarness();
    const snap: DshFollowSnapshotEvent = {
      kind: 'followSnapshot',
      sessionId: 'ses-1',
      cursor: 5,
      planProjection: undefined,
      todosProjection: null,
      contextPressure: { used: 0, size: 128000 },
      events: [
        { kind: 'goalChange', sessionId: 'ses-1', operation: 'clear', goal: null },
        { kind: 'planMode', sessionId: 'ses-1', active: true, seq: 2 },
        { kind: 'todoWrite', sessionId: 'ses-1', todos: [{ content: 'stale', status: 'pending' }], seq: 3 },
      ],
    };

    const nextSeq = applyFollowSnapshot(snap, -1, true, h.host);
    expect(nextSeq).toBe(5);
    expect(h.replayed.map((e) => e.kind)).toEqual(['goalChange', 'planMode']);
    expect(h.todos).toEqual([]);
    expect(h.modelsAdopted).toEqual([]); // explicitModel=true 时不覆盖
    expect(h.pressure).toEqual([]); // used=0 不触发水位更新
    expect(h.getRefreshedCommands()).toBe(1);
  });

  it('重连（lastSeq >= 0）逐条重放窗口事件且不触发首订 refreshCommands', () => {
    const h = makeHarness();
    const snap: DshFollowSnapshotEvent = {
      kind: 'followSnapshot',
      sessionId: 'ses-1',
      cursor: 8,
      events: [
        { kind: 'textDelta', sessionId: 'ses-1', text: 'delta', seq: 11 },
      ],
    };

    const nextSeq = applyFollowSnapshot(snap, 10, false, h.host);
    expect(nextSeq).toBe(10); // cursor <= lastSeq 保持不倒退
    expect(h.replayed).toHaveLength(1);
    expect(h.getRefreshedCommands()).toBe(0);
  });
});
