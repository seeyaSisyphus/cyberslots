import { describe, expect, it } from 'vitest';
import {
  buildCheckpointSig,
  deleteTurnSlot,
  getTurnSlot,
  InFlightTurnTracker,
  listTurnSlots,
  pruneTurnSlotsBeforeEpoch,
  sameCheckpointSig,
  upsertTurnSlot,
} from './inFlightTurnTracker';

describe('InFlightTurnTracker', () => {
  it('supports overlapping turns in the same session without clobbering or deleting sibling slot', () => {
    const tracker = new InFlightTurnTracker();
    tracker.upsertSlot('s1', { turnId: 10, rawTurnId: 1, adapterEpoch: 1, engine: 'kimi', model: 'm1' });
    tracker.upsertSlot('s1', { turnId: 11, rawTurnId: 2, adapterEpoch: 1, engine: 'kimi', model: 'm2' });

    expect(tracker.size).toBe(2);
    expect(tracker.slotsFor('s1').map((s) => s.turnId)).toEqual([10, 11]);
    expect(tracker.get('s1')?.turnId).toBe(11);
    expect(tracker.getSlot('s1', 10)?.rawTurnId).toBe(1);
    expect(tracker.getSlot('s1', 11)?.rawTurnId).toBe(2);

    // turn 10 先结束：只移除槽 10，不得把仍在跑的槽 11 删空
    expect(tracker.deleteSlot('s1', 10)).toBe(true);
    expect(tracker.has('s1')).toBe(true);
    expect(tracker.slotsFor('s1').map((s) => s.turnId)).toEqual([11]);
    expect(tracker.get('s1')?.turnId).toBe(11);

    // 遍历整个 tracker 时，多槽都会被枚举
    tracker.upsertSlot('s2', { turnId: 3, rawTurnId: 3, adapterEpoch: 0, engine: 'codex', model: 'c' });
    expect([...tracker].map(([sid, slot]) => `${sid}:${slot.turnId}`)).toEqual(['s1:11', 's2:3']);

    expect(tracker.deleteSlot('s1', 11)).toBe(true);
    expect(tracker.has('s1')).toBe(false);
    expect(tracker.size).toBe(1);
  });

  it('prunes slots from retired adapter epochs without touching current epoch slots', () => {
    const tracker = new InFlightTurnTracker();
    tracker.upsertSlot('s1', { turnId: 1, rawTurnId: 1, adapterEpoch: 0, engine: 'kimi', model: 'm' });
    tracker.upsertSlot('s1', { turnId: 2, rawTurnId: 1, adapterEpoch: 1, engine: 'kimi', model: 'm' });
    tracker.prunePriorEpochs('s1', 1);

    expect(tracker.slotsFor('s1').map((s) => s.turnId)).toEqual([2]);
    expect(tracker.getSlot('s1', 1)).toBeUndefined();
    expect(tracker.getSlot('s1', 2)?.adapterEpoch).toBe(1);
  });

  it('store helpers stay backward-compatible with plain single-slot Map test doubles', () => {
    const mapStore = new Map<string, { turnId: number; engine: 'dsh'; model: string; adapterEpoch?: number }>();
    upsertTurnSlot(mapStore, 's1', { turnId: 5, engine: 'dsh', model: 'm', adapterEpoch: 0 });
    expect(getTurnSlot(mapStore, 's1', 5)?.turnId).toBe(5);
    expect(getTurnSlot(mapStore, 's1', 6)).toBeUndefined();
    expect(listTurnSlots(mapStore, 's1')).toHaveLength(1);
    expect(deleteTurnSlot(mapStore, 's1', 6)).toBe(false);
    expect(mapStore.has('s1')).toBe(true);
    pruneTurnSlotsBeforeEpoch(mapStore, 's1', 1);
    expect(mapStore.has('s1')).toBe(false);
  });

  it('store helpers exercise InFlightTurnTracker multi-slot branches & checkpoint sig comparison', () => {
    const tracker = new InFlightTurnTracker();
    upsertTurnSlot(tracker, 's1', { turnId: 1, rawTurnId: 1, engine: 'codex', model: 'm', adapterEpoch: 0 });
    upsertTurnSlot(tracker, 's1', { turnId: 2, rawTurnId: 2, engine: 'codex', model: 'm', adapterEpoch: 1 });
    expect(getTurnSlot(tracker, 's1', 1)?.adapterEpoch).toBe(0);
    expect(listTurnSlots(tracker, 's1').map((s) => s.turnId)).toEqual([1, 2]);
    pruneTurnSlotsBeforeEpoch(tracker, 's1', 1);
    expect(listTurnSlots(tracker, 's1').map((s) => s.turnId)).toEqual([2]);
    expect(deleteTurnSlot(tracker, 's1', 2)).toBe(true);
    expect(tracker.has('s1')).toBe(false);

    const a = buildCheckpointSig({
      apiCalls: 1,
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 10,
      contextUsed: 500,
      mainGenMs: 200,
      subagentGenMs: 100,
      untimedOutputTokens: 5,
      toolCalls: 2,
      byModel: [{ model: 'm', inputTokens: 100, outputTokens: 20, cachedInputTokens: 10, calls: 1 }],
    });
    const b = buildCheckpointSig({
      apiCalls: 1,
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 10,
      contextUsed: 500,
      mainGenMs: 200,
      subagentGenMs: 100,
      untimedOutputTokens: 5,
      toolCalls: 2,
      byModel: [{ model: 'm', inputTokens: 100, outputTokens: 20, cachedInputTokens: 10, calls: 1 }],
    });
    expect(sameCheckpointSig(undefined, a)).toBe(false);
    expect(sameCheckpointSig(a, b)).toBe(true);
    expect(sameCheckpointSig(a, { ...b, genMs: 350 })).toBe(false);
    expect(sameCheckpointSig(a, { ...b, untimedOutputTokens: 10 })).toBe(false);
    expect(sameCheckpointSig(a, { ...b, toolCalls: 3 })).toBe(false);
  });
});
