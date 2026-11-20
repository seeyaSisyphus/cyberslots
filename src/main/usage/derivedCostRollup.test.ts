import { describe, expect, it, vi } from 'vitest';
import type { SessionUsageCost } from '@shared/types';
import { priceRowSegments } from '../engine/session/sessionUsageLedgerCoordinator';
import { SessionUsageRuntimeCoordinator } from '../engine/session/sessionUsageRuntimeCoordinator';
import type { FacetedEngineAdapter } from '../engine/EngineAdapter';
import type { UsageRow } from './usageLedger';
import { pricingTable } from './pricing';
import { rollupDerivedUsageCost, type DerivedUsageSnapshot } from './derivedCostRollup';

function emptyCost(): SessionUsageCost {
  return {
    costUsd: 0,
    costPartial: false,
    byModel: [],
    ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 },
    race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
  };
}

describe('rollupDerivedUsageCost', () => {
  it('propagates closed XAgent snapshot byModel segments without merging highspeed into standard k3.1-pro', () => {
    const table = pricingTable();
    const closedSnapshots: DerivedUsageSnapshot[] = [
      {
        derivedSessionId: 'child-1',
        model: 'kimi/k3.1-pro',
        engine: 'kimi',
        input: 2_000_000,
        output: 20_000,
        cached: 1_000_000,
        calls: 18,
        byModel: [
          {
            model: 'kimi/k3.1-pro',
            inputTokens: 1_000_000,
            outputTokens: 10_000,
            cachedInputTokens: 500_000,
            calls: 10,
          },
          {
            model: 'kimi/k3.1-pro-highspeed',
            inputTokens: 1_000_000,
            outputTokens: 10_000,
            cachedInputTokens: 500_000,
            calls: 8,
          },
        ],
        ts: 1_000,
      },
    ];

    const rolled = rollupDerivedUsageCost('parent-1', emptyCost(), [], closedSnapshots, {
      ownUsageCost: () => null,
      priceRow: (r) => priceRowSegments(r, 7.2, table),
      usageGroupingEnabled: true,
    });

    expect(rolled.byModel.map((m) => m.model).sort()).toEqual(['kimi/k3.1 pro', 'kimi/k3.1 pro highspeed']);
    expect(rolled.costUsd).toBeGreaterThan(0);
    const proRow = rolled.byModel.find((m) => m.model === 'kimi/k3.1 pro')!;
    const hiRow = rolled.byModel.find((m) => m.model === 'kimi/k3.1 pro highspeed')!;
    expect(hiRow.costUsd).toBeGreaterThan(proRow.costUsd);
  });

  it('deduplicates closed snapshot against live derived source using derivedSessionId', () => {
    const table = pricingTable();
    const rolled = rollupDerivedUsageCost(
      'parent-1',
      emptyCost(),
      [{ id: 'child-live', isRace: false }],
      [
        {
          derivedSessionId: 'child-live',
          model: 'kimi/k3.1-pro',
          engine: 'kimi',
          input: 1_000_000,
          output: 10_000,
          cached: 0,
          calls: 5,
          costUsd: 1,
          ts: 1_000,
        },
      ],
      {
        ownUsageCost: (id) =>
          id === 'child-live'
            ? {
                cost: {
                  ...emptyCost(),
                  costUsd: 2.5,
                  byModel: [{ model: 'kimi/k3.1 pro', costUsd: 2.5, input: 1_000_000, output: 10_000, cached: 0 }],
                },
                rows: { calls: 5, input: 1_000_000, output: 10_000, cached: 0 },
                genMs: 0,
                rateMs: 0,
                rateOutput: 0,
              }
            : null,
        priceRow: (r) => priceRowSegments(r, 7.2, table),
        usageGroupingEnabled: true,
      },
    );

    expect(rolled.costUsd).toBe(2.5);
    expect(rolled.byModel).toHaveLength(1);
  });

  it('keeps distinct retask snapshots for the same derived session', () => {
    const table = pricingTable();
    const snapshots: DerivedUsageSnapshot[] = [
      {
        derivedSessionId: 'child-shared',
        snapshotKey: 'xagent:task-1',
        model: 'custom-unpriced-z',
        engine: 'kimi',
        input: 100,
        output: 50,
        cached: 10,
        calls: 1,
        costUsd: 0.25,
        ts: 1_000,
      },
      {
        derivedSessionId: 'child-shared',
        snapshotKey: 'xagent:task-2',
        model: 'custom-unpriced-z',
        engine: 'kimi',
        input: 200,
        output: 100,
        cached: 20,
        calls: 2,
        costUsd: 0.5,
        ts: 2_000,
      },
    ];

    const rolled = rollupDerivedUsageCost('parent-1', emptyCost(), [], snapshots, {
      ownUsageCost: () => null,
      priceRow: (r) => priceRowSegments(r, 7.2, table),
      usageGroupingEnabled: true,
    });

    expect(rolled.ledger).toMatchObject({ calls: 3, input: 300, output: 150, cached: 30 });
    expect(rolled.costUsd).toBeCloseTo(0.75, 8);
  });

  it('counts handover history alongside the live current child, then preserves the same total after close', () => {
    const table = pricingTable();
    const snapshots: DerivedUsageSnapshot[] = [
      {
        snapshotKey: 'xagent:task-1:before-handover',
        model: 'custom-unpriced-z',
        engine: 'kimi',
        input: 100,
        output: 40,
        cached: 10,
        calls: 2,
        costUsd: 0.25,
        ts: 1_000,
      },
      {
        derivedSessionId: 'child-current',
        snapshotKey: 'xagent:task-1',
        model: 'custom-unpriced-z',
        engine: 'kimi',
        input: 20,
        output: 5,
        cached: 2,
        calls: 1,
        costUsd: 0.05,
        ts: 2_000,
      },
    ];
    const deps = {
      ownUsageCost: (id: string) => id === 'child-current'
        ? {
            cost: {
              ...emptyCost(),
              costUsd: 0.05,
              byModel: [{ model: 'custom-unpriced-z', costUsd: 0.05, input: 20, output: 5, cached: 2, unpriced: true }],
            },
            rows: { calls: 1, input: 20, output: 5, cached: 2 },
            genMs: 0,
            rateMs: 0,
            rateOutput: 0,
          }
        : null,
      priceRow: (r: UsageRow) => priceRowSegments(r, 7.2, table),
      usageGroupingEnabled: true,
    };

    const live = rollupDerivedUsageCost('parent-1', emptyCost(), [{ id: 'child-current', isRace: false }], snapshots, deps);
    const closed = rollupDerivedUsageCost('parent-1', emptyCost(), [], snapshots, deps);
    for (const rolled of [live, closed]) {
      expect(rolled.ledger).toMatchObject({ calls: 3, input: 120, output: 45, cached: 12 });
      expect(rolled.costUsd).toBeCloseTo(0.3, 8);
    }
  });
});

describe('SessionUsageRuntimeCoordinator.snapshotSessionUsage', () => {
  it('overlays fresher live inFlight usage over duplicate checkpoint rows and picks latest stripped resolvedModel', () => {
    const adapter = {
      snapshotInFlightUsage: () => ({
        inputTokens: 500_000,
        outputTokens: 5_000,
        cachedInputTokens: 200_000,
        apiCalls: 7,
        contextUsed: 44_000,
      }),
    } as unknown as FacetedEngineAdapter;

    const sessionId = 'child-direct';
    const coordinator = new SessionUsageRuntimeCoordinator({
      sessions: new Map([
        [
          sessionId,
          {
            meta: {
              id: sessionId,
              engine: 'kimi',
              chatMode: 'work',
              modelId: 'kimi/k3.1-pro',
              cwd: '/tmp',
              permissionMode: 'yolo',
              planMode: false,
              status: 'running',
              createdAt: 100,
              updatedAt: 200,
              pinned: false,
              title: 'child',
              derivedKind: 'xagent',
              parentId: 'parent-1',
            },
            adapter,
          } as never,
        ],
      ]),
      settings: { get: () => ({ cnyRate: 7.2, usageGrouping: { enabled: true }, notifications: { taskComplete: false, question: false, error: false } }) },
      usageRollbackLedger: { entries: () => [] },
      usageCheckpointLedger: {
        entries: () => [
          {
            sessionId,
            engine: 'kimi',
            rows: [
              // Stale turn 2 duplicates that must be replaced as a group when live turn 2 is higher
              { ts: 1_000, turnId: 2, calls: 2, input: 100_000, output: 1_000, cached: 0, model: 'kimi-k3.1-pro', display: 'kimi/k3.1-pro[1M]' },
              { ts: 1_500, turnId: 2, calls: 3, input: 200_000, output: 2_000, cached: 0, model: 'kimi-k3.1-pro', display: 'kimi/k3.1-pro[1M]' },
            ],
          },
        ],
        append: vi.fn(),
        removeTurns: vi.fn(),
      },
      resolveModelContextWindow: vi.fn(),
      turnOpen: new Set(),
      turnOutputDuration: new Map(),
      turnIdBase: new Map(),
      maxSessionTurnId: new Map(),
      bgFlushTs: new Map(),
      deferredCompletion: new Set(),
      deferredRealizeTimers: new Map(),
      lastUsageSnapshot: new Map(),
      usageSeedCache: new Map(),
      inFlightTurn: new Map([[sessionId, { turnId: 2, engine: 'kimi', model: 'kimi/k3.1-pro-highspeed[1M]' }]]),
      policyOf: () => ({} as never),
      messageRevisionStamp: () => undefined,
      getMessages: () => [],
      knownContextWindowFor: () => undefined,
      persistMetas: vi.fn(),
      forward: vi.fn(),
      raceRoleSessionsOf: () => [],
      usageRows: () => [
        {
          ts: 500,
          turnId: 1,
          calls: 2,
          input: 100_000,
          output: 1_000,
          cached: 10_000,
          model: 'kimi-k3.1-pro',
          display: 'kimi/k3.1-pro[1M]',
        } satisfies UsageRow,
      ],
      repairLedgerRows: (_sid, _eng, rows) => [...rows],
      authoritativeRowsFor: () => [],
      notifyTaskComplete: vi.fn(),
      flushBackgroundUsage: vi.fn(),
      tagsUsageRepairedOnWrite: () => false,
      ownUsageCost: () => null,
    });

    const snap = coordinator.snapshotSessionUsage(sessionId);
    expect(snap).toBeDefined();
    expect(snap!.usage).toEqual({
      inputTokens: 600_000,
      outputTokens: 6_000,
      cachedInputTokens: 210_000,
      apiCalls: 9,
      contextUsed: 44_000,
      byModel: [
        { model: 'kimi/k3.1-pro', inputTokens: 100_000, outputTokens: 1_000, cachedInputTokens: 10_000, calls: 2 },
        { model: 'kimi/k3.1-pro-highspeed', inputTokens: 500_000, outputTokens: 5_000, cachedInputTokens: 200_000, calls: 7 },
      ],
    });
    expect(snap!.resolvedModel).toBe('kimi/k3.1-pro-highspeed');
    expect(snap!.costUsd).toBeGreaterThan(0);
  });
});

describe('derivedCostRollup Batch 1 invariants', () => {
  function blankCost(): SessionUsageCost {
    return {
      costUsd: 0,
      costPartial: false,
      byModel: [],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0, rateMs: 0, rateOutput: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0, rateMs: 0, rateOutput: 0 },
    };
  }

  it('conserves !isRace calls/input/output/cached/genMs/rateMs/rateOutput across live -> closed snapshot rollup', () => {
    const childId = 'child-xagent-1';
    const table = pricingTable();
    const childOwnPrice = priceRowSegments(
      { ts: 1000, model: 'kimi-k3', display: 'kimi-k3', engine: 'kimi', calls: 4, input: 100_000, output: 2_000, cached: 50_000 },
      7.2,
      table,
    );
    const childUsd = childOwnPrice.reduce((sum, seg) => sum + seg.costUsd, 0);
    const ownCost: SessionUsageCost = {
      costUsd: childUsd,
      costPartial: false,
      byModel: [{ model: 'kimi-k3', costUsd: childUsd, input: 100_000, output: 2_000, cached: 50_000 }],
      ledger: { calls: 0, input: 0, output: 0, cached: 0, genMs: 0, toolCalls: 0 },
      race: { sessions: 0, calls: 0, input: 0, output: 0, cached: 0, costUsd: 0, costPartial: false, genMs: 0 },
    };
    const liveOut = rollupDerivedUsageCost('parent-1', blankCost(), [{ id: childId, isRace: false }], [], {
      ownUsageCost: (id) =>
        id === childId
          ? { cost: ownCost, rows: { calls: 4, input: 100_000, output: 2_000, cached: 50_000 }, genMs: 8_000, rateMs: 6_000, rateOutput: 1_800 }
          : undefined,
      priceRow: (r) => priceRowSegments(r, 7.2, table),
      usageGroupingEnabled: false,
    });

    const closedSnap: DerivedUsageSnapshot = {
      derivedSessionId: childId,
      model: 'kimi-k3',
      engine: 'kimi',
      calls: 4,
      input: 100_000,
      output: 2_000,
      cached: 50_000,
      genMs: 8_000,
      rateMs: 6_000,
      rateOutput: 1_800,
      costUsd: childUsd,
      byModel: [{ model: 'kimi-k3', inputTokens: 100_000, outputTokens: 2_000, cachedInputTokens: 50_000, calls: 4 }],
      ts: 10_000,
    };
    const closedOut = rollupDerivedUsageCost('parent-1', blankCost(), [], [closedSnap], {
      ownUsageCost: () => undefined,
      priceRow: (r) => priceRowSegments(r, 7.2, table),
      usageGroupingEnabled: false,
    });

    expect(liveOut.costUsd).toBeCloseTo(closedOut.costUsd, 9);
    expect(liveOut.byModel.map((m) => ({ model: m.model.toLowerCase(), input: m.input, output: m.output, cached: m.cached }))).toEqual(
      closedOut.byModel.map((m) => ({ model: m.model.toLowerCase(), input: m.input, output: m.output, cached: m.cached })),
    );
    expect(liveOut.ledger.calls).toBe(closedOut.ledger.calls);
    expect(liveOut.ledger.input).toBe(closedOut.ledger.input);
    expect(liveOut.ledger.output).toBe(closedOut.ledger.output);
    expect(liveOut.ledger.cached).toBe(closedOut.ledger.cached);
    expect(liveOut.ledger.genMs).toBe(closedOut.ledger.genMs);
    expect(liveOut.ledger.rateMs).toBe(closedOut.ledger.rateMs);
    expect(liveOut.ledger.rateOutput).toBe(closedOut.ledger.rateOutput);
  });

  it('uses snapshot costUsd fallback for unpriced closed snapshot (bucketRows[0])', () => {
    const unpricedSnap: DerivedUsageSnapshot = {
      derivedSessionId: 'child-unpriced',
      model: 'custom-unpriced-z',
      engine: 'codex',
      calls: 2,
      input: 40_000,
      output: 1_000,
      cached: 0,
      costUsd: 1.75,
      ts: 12_000,
    };
    const rolled = rollupDerivedUsageCost('parent-1', blankCost(), [], [unpricedSnap], {
      ownUsageCost: () => undefined,
      priceRow: (r) => priceRowSegments(r, 7.2, pricingTable()),
      usageGroupingEnabled: false,
    });
    expect(rolled.costUsd).toBeCloseTo(1.75, 6);
    expect(rolled.byModel).toHaveLength(1);
    expect(rolled.byModel[0]!.model).toBe('custom-unpriced-z');
    expect(rolled.byModel[0]!.costUsd).toBeCloseTo(1.75, 6);
  });
});
