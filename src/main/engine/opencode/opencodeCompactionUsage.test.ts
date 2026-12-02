import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { DEFAULT_OPENCODE_FALLBACK_PROFILE } from '../plugins/opencode.plugin';
import { OpencodeCompactionUsage } from './opencodeCompactionUsage';

function makeHarness(opts: {
  turnActive?: boolean;
  api?: (path: string) => Promise<{ ok: boolean; status: number; json: unknown }>;
} = {}) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'opencode-usage-test',
    engine: 'opencode',
    emit: (ev) => events.push(ev),
    toolCardOptions: {
      cleanTitle: 'never',
      settledGuard: true,
    },
  });

  const usage = new OpencodeCompactionUsage({
    getSessionId: () => 'sess_u',
    getTurnId: () => 1,
    getModelId: () => 'openai/gpt-5',
    isTurnActive: () => opts.turnActive ?? true,
    isDisposed: () => false,
    getContextWindow: () => 200_000,
    usageProfile: DEFAULT_OPENCODE_FALLBACK_PROFILE.usage,
    kernelSink: kernel,
    toolCards: kernel.toolCards,
    emitUsageUpdate: (u) => kernel.ingest({ kind: 'usage.update', ...u }),
    api: async (path) => {
      if (opts.api) return opts.api(path);
      return { ok: true, status: 200, json: { data: [] } };
    },
  });

  return { events, usage };
}

describe('OpencodeCompactionUsage', () => {
  it('prefers step.ended over cumulative fallback, computes diff when no step arrived, and flushes background usage', () => {
    const h = makeHarness();

    // Turn 1: cumulative baseline recorded only, no step.ended -> skipped safely without baseline
    h.usage.onTurnStart();
    h.usage.onUsageUpdated({ input: 500, output: 100, reasoning: 0, cacheRead: 200, cacheWrite: 0 });
    expect(h.usage.snapshotInFlightUsage()).toBeNull();
    expect(h.usage.finishTurnUsage()).toBeUndefined();
    h.usage.resetAfterTurnEnd();

    // Turn 2: baseline exists (500/100/200), interrupted before step.ended -> diff 300/50/100
    h.usage.onTurnStart();
    h.usage.onUsageUpdated({ input: 800, output: 150, reasoning: 0, cacheRead: 300, cacheWrite: 0 });
    const inFlight = h.usage.snapshotInFlightUsage();
    expect(inFlight).toMatchObject({ inputTokens: 400, cachedInputTokens: 100, outputTokens: 50 });

    const done = h.usage.finishTurnUsage();
    expect(done).toMatchObject({ inputTokens: 400, cachedInputTokens: 100, outputTokens: 50 });
    h.usage.resetAfterTurnEnd();

    // Background carryover pool + one-shot take
    h.usage.addChildBackgroundUsage(
      { input: 20, cacheRead: 5, cacheWrite: 0, output: 10 },
      { calls: 1, model: 'openai/gpt-5', timing: { genMs: 1200 } },
    );
    expect(h.usage.takeBackgroundUsage()).toMatchObject({ inputTokens: 25, outputTokens: 10, genMs: 1200 });
    expect(h.usage.takeBackgroundUsage()).toBeUndefined();
  });

  it('aborts stale resume backfill when stepSeq advances and renders before -> ? compaction card', async () => {
    let resolveMsg!: (v: { ok: boolean; status: number; json: unknown }) => void;
    const h = makeHarness({
      api: () =>
        new Promise((resolve) => {
          resolveMsg = resolve;
        }),
    });

    const p = h.usage.backfillContextUsage();
    h.usage.onStepEnded({ input: 10_000, output: 200, reasoning: 0, cacheRead: 0, cacheWrite: 0 }, 0.12);
    resolveMsg({
      ok: true,
      status: 200,
      json: { data: [{ type: 'assistant', tokens: { input: 500, output: 50, reasoning: 0, cache: { read: 0, write: 0 } } }] },
    });
    await p;

    // Fresh contextUsed from step.ended must NOT be overwritten by stale backfill
    expect(h.usage.contextUsed()).toBe(10_200);

    // Compaction reuses started card if already opened, then clears stale lastStepTokens on end
    h.usage.openCompactionCard();
    h.usage.onCompactionStarted();
    h.usage.finishCompaction(true);
    const settled = h.events.filter((e) => e.type === 'tool.upsert').at(-1);
    expect(settled).toMatchObject({
      type: 'tool.upsert',
      status: 'completed',
      toolKind: 'compact',
    });
    if (settled?.type === 'tool.upsert') {
      expect(settled.content?.text).toContain('10200');
      expect(settled.content?.text).toContain('→ ?');
    }
  });

  it('snapshotInFlightUsage preserves child timing, byModel, and toolCalls during cumulative fallback', () => {
    const h = makeHarness();
    h.usage.onTurnStart();
    h.usage.onUsageUpdated({ input: 500, output: 100, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
    h.usage.resetAfterTurnEnd();

    h.usage.onTurnStart();
    h.usage.onUsageUpdated({ input: 800, output: 160, reasoning: 0, cacheRead: 0, cacheWrite: 0 });
    h.usage.turnUsage.addSubagentRaw(
      { input: 40, cacheRead: 0, cacheWrite: 0, output: 20 },
      { calls: 1, model: 'anthropic/claude-haiku', toolCalls: 2, timing: { genMs: 1_500 }, turnId: 1 },
    );
    const snap = h.usage.snapshotInFlightUsage();
    expect(snap).toMatchObject({
      inputTokens: 340,
      outputTokens: 80,
      subagentGenMs: 1_500,
      toolCalls: 2,
      untimedOutputTokens: 60,
    });
    expect(snap?.byModel?.some((m) => m.model === 'anthropic/claude-haiku')).toBe(true);
  });
});
