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
      messageStampForRemote: () => undefined,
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
