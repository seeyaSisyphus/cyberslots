import { describe, expect, it, vi } from 'vitest';

import { SettledTools } from '../toolCard';
import { TurnUsageAccumulator } from '../turnUsage';
import { OmpSubagentBatch } from './ompSubagentBatch';

function makeBatch() {
  const settledTools = new SettledTools();
  const emitted: Array<{ cardId: string; status?: string; text?: string }> = [];
  const emittedFrames: Array<{ kind: string; turnId?: number; durationMs?: number }> = [];
  const turnUsage = new TurnUsageAccumulator({
    emit: (frame) => {
      if (frame.kind === 'usage.subagent-duration') emittedFrames.push(frame);
    },
  });
  const batch = new OmpSubagentBatch({
    settledTools,
    turnUsage,
    getTurnId: () => 1,
    getActiveTurnId: () => 1,
    isSessionSettled: () => false,
    emitSubagentStream: vi.fn(),
    emitSubagentCard: (view, extra) => emitted.push({ cardId: view.cardId, status: extra.status, text: view.resultText ?? extra.text }),
  });
  return { batch, emitted, emittedFrames, settledTools, turnUsage };
}

describe('OmpSubagentBatch', () => {
  it('flags concurrent duplicate engine ids as ambiguous and refuses id-only lookup', () => {
    const { batch } = makeBatch();
    const v0 = batch.ensureSplitView('call_1', 0, { id: 'Worker' });
    const v1 = batch.ensureSplitView('call_1', 1, { id: 'Worker' });
    expect(v0.cardId).toBe('subagent-card:call_1:0');
    expect(v1.cardId).toBe('subagent-card:call_1:1');
    expect(batch.ambiguousIds.has('Worker')).toBe(true);
    expect(batch.findViewByEngineId('Worker')).toBeUndefined();
  });

  it('rejects stale envelopes from an earlier run after slot rebuild', () => {
    const { batch, emitted } = makeBatch();
    const v = batch.ensureSplitView('call_2', 0, { id: 'SubA' });
    const oldStart = Date.now() - 20_000;
    v.startedAt = oldStart;
    v.stats = { totalDurationMs: 5_000 };
    v.terminated = true;
    batch.rebuildView(v);
    expect(batch.applySubagentResult(v, 'OLD', { receivedAt: oldStart + 1000, durationMs: 5000 })).toBe(false);
    expect(v.resultText).toBeUndefined();

    expect(batch.applySubagentResult(v, 'FRESH', { receivedAt: Date.now() + 100, durationMs: 50 })).toBe(true);
    expect(emitted.at(-1)).toMatchObject({ cardId: v.cardId, status: 'completed', text: 'FRESH' });
  });

  it('keeps human-readable title once resolved and never lets id frames overwrite it', () => {
    const { batch } = makeBatch();
    const v = batch.ensureSplitView('call_3', 0, { id: 'ReviewBackend-2' });

    batch.fillSplitViewFromPayload(v, { id: 'ReviewBackend-2', status: 'started' });
    expect(v.title).toBe('ReviewBackend-2');

    batch.fillSplitViewFromPayload(v, {
      assignment: '# 你的审核切片：后端 app-api\n更多内容',
      progress: { id: 'ReviewBackend-2' },
    });
    expect(v.title).toBe('# 你的审核切片：后端 app-api');

    batch.fillSplitViewFromPayload(v, { id: 'ReviewBackend-2', status: 'running' });
    expect(v.title).toBe('# 你的审核切片：后端 app-api');

    batch.fillSplitViewFromPayload(v, {
      assignment: '# 另一段新任务描述',
      progress: { id: 'ReviewBackend-2' },
    });
    expect(v.title).toBe('# 你的审核切片：后端 app-api');
  });

  it('releases terminated subagent transcripts and settled views on onSessionSettled()', () => {
    const { batch } = makeBatch();
    const settled = batch.ensureSplitView('call_settled', 0, { id: 'SubDone' });
    settled.stream.pushText('large transcript chunk');
    batch.applySubagentResult(settled, 'FINAL_RESULT', { status: 'completed', receivedAt: Date.now() + 10, durationMs: 5 });

    const terminatedUnsettled = batch.ensureSplitView('call_term', 0, { id: 'SubTerm' });
    terminatedUnsettled.stream.pushText('another large transcript chunk');
    terminatedUnsettled.terminated = true;
    terminatedUnsettled.taskPrompt = 'very long prompt';
    terminatedUnsettled.resultText = 'partial text';

    const active = batch.ensureSplitView('call_active', 0, { id: 'SubActive' });
    active.stream.pushText('still running');

    batch.onSessionSettled();

    expect(batch.subagents.has(settled.viewKey)).toBe(false);
    expect(batch.idIndex.has('SubDone')).toBe(false);
    expect(settled.stream.transcript).toEqual([]);

    expect(batch.subagents.has(terminatedUnsettled.viewKey)).toBe(true);
    expect(terminatedUnsettled.stream.transcript).toEqual([]);
    expect(terminatedUnsettled.taskPrompt).toBeUndefined();
    expect(terminatedUnsettled.resultText).toBeUndefined();

    expect(batch.subagents.has(active.viewKey)).toBe(true);
    expect(active.stream.transcript.length).toBeGreaterThan(0);
  });

  it('routes subagent samples + duration atomically via addSubagentBatch to open turn vs background', () => {
    const { batch, emittedFrames, turnUsage } = makeBatch();
    turnUsage.openTurn(1);

    vi.spyOn(batch.subagentUsage, 'harvestByTurn').mockReturnValueOnce([
      {
        turnId: 1,
        samples: [
          { model: 'anthropic/claude-haiku', breakdown: { inputTokens: 80, outputTokens: 20, cachedInputTokens: 0 }, calls: 1 },
        ],
        durationMs: 1_200,
      },
      {
        turnId: 99,
        samples: [
          { model: 'anthropic/claude-haiku', breakdown: { inputTokens: 30, outputTokens: 10, cachedInputTokens: 0 }, calls: 1 },
        ],
        durationMs: 400,
      },
    ]);

    batch.harvestSubagentUsage();

    expect(emittedFrames).toEqual([{ kind: 'usage.subagent-duration', turnId: 1, durationMs: 1_200 }]);
    expect(turnUsage.finishTurn(1)).toMatchObject({
      inputTokens: 80,
      outputTokens: 20,
      subagentGenMs: 1_200,
      genMs: 1_200,
    });
    expect(turnUsage.takeBackground()).toMatchObject({
      inputTokens: 30,
      outputTokens: 10,
      genMs: 400,
    });
  });

  it('routes subagent batch with undefined ownerTurn into background pool instead of root slot', () => {
    const emittedFrames: Array<{ kind: string; turnId?: number; durationMs?: number }> = [];
    const settledTools = new SettledTools();
    const turnUsage = new TurnUsageAccumulator({
      emit: (frame) => {
        if (frame.kind === 'usage.subagent-duration') emittedFrames.push(frame);
      },
    });
    const batch = new OmpSubagentBatch({
      settledTools,
      turnUsage,
      getTurnId: () => 0,
      getActiveTurnId: () => undefined,
      isSessionSettled: () => true,
      emitSubagentStream: vi.fn(),
      emitSubagentCard: vi.fn(),
    });
    vi.spyOn(batch.subagentUsage, 'harvestByTurn').mockReturnValueOnce([
      {
        turnId: undefined,
        samples: [{ model: 'anthropic/claude-haiku', breakdown: { inputTokens: 60, outputTokens: 25, cachedInputTokens: 0 }, calls: 1 }],
        durationMs: 750,
      },
    ]);
    batch.harvestSubagentUsage();
    expect(emittedFrames).toEqual([]);
    expect(turnUsage.takeBackground()).toMatchObject({
      inputTokens: 60,
      outputTokens: 25,
      genMs: 750,
    });
  });
});
