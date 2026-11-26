import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { sessionPolicyFor } from '@shared/sessionPolicy';
import { createTestLiveSession } from '../../../../test/helpers/engineCompatibility/adapterTestSeams';
import { setUserPricing } from '../../usage/pricing';
import type { UsageLedgerEntry, UsageRow } from '../../usage/usageLedger';
import { SessionUsageRuntimeCoordinator, type UsageRuntimeHost } from './sessionUsageRuntimeCoordinator';

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'race-role-1',
    engine: 'claude',
    title: 'Race Role',
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'claude-sonnet-4-5',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    ...over,
  };
}

function makeHarness() {
  const meta = makeMeta();
  let stamp: string | undefined = 'd2000:4096';
  let cnyRate = 7.2;
  let usageGroupingEnabled = false;
  let liveRows: UsageRow[] = [
    {
      ts: 2000,
      turnId: 1,
      calls: 2,
      input: 10_000,
      output: 2_000,
      cached: 1_000,
      model: 'claude-sonnet-4-5',
      display: 'claude-sonnet-4-5',
      engine: 'claude',
    },
  ];
  let rollbackEntries: UsageLedgerEntry[] = [];
  let checkpointEntries: UsageLedgerEntry[] = [];
  const messages: UnifiedMessage[] = [
    {
      id: 'te-1',
      kind: 'turn_end',
      turnId: 1,
      createdAt: 2000,
      durationMs: 3200,
      usage: { inputTokens: 10_000, outputTokens: 2_000, cachedInputTokens: 1_000, apiCalls: 2 },
    } as UnifiedMessage,
  ];
  const getMessages = vi.fn(() => messages);
  const usageRows = vi.fn(() => liveRows);

  const host: UsageRuntimeHost = {
    sessions: new Map([[meta.id, createTestLiveSession(meta)]]),
    settings: {
      get: () => ({
        cnyRate,
        usageGrouping: { enabled: usageGroupingEnabled },
        notifications: { taskComplete: false, question: false, error: false },
      }),
    },
    usageRollbackLedger: { entries: () => rollbackEntries },
    usageCheckpointLedger: {
      entries: () => checkpointEntries,
      append: vi.fn(async () => undefined),
      removeTurns: vi.fn(async () => undefined),
    },
    resolveModelContextWindow: vi.fn(async () => undefined),
    turnOpen: new Set(),
    turnOutputDuration: new Map(),
    turnIdBase: new Map(),
    maxSessionTurnId: new Map(),
    bgFlushTs: new Map(),
    deferredCompletion: new Set(),
    deferredRealizeTimers: new Map(),
    lastUsageSnapshot: new Map(),
    usageSeedCache: new Map(),
    inFlightTurn: new Map(),
    policyOf: (m) => ({ ...sessionPolicyFor(m), usageRollupExcluded: false }),
    messageRevisionStamp: () => stamp,
    getMessages,
    knownContextWindowFor: () => undefined,
    persistMetas: () => undefined,
    forward: () => undefined,
    raceRoleSessionsOf: () => [],
    usageRows,
    repairLedgerRows: (_sid, _eng, rows) => [...rows],
    authoritativeRowsFor: () => [],
    notifyTaskComplete: () => undefined,
    flushBackgroundUsage: () => undefined,
    tagsUsageRepairedOnWrite: () => false,
    ownUsageCost: (id) => coordinator.ownUsageCost(id),
  };

  const coordinator = new SessionUsageRuntimeCoordinator(host);
  return {
    coordinator,
    host,
    meta,
    getMessages,
    usageRows,
    setStamp: (next: string | undefined) => {
      stamp = next;
    },
    setCnyRate: (next: number) => {
      cnyRate = next;
    },
    setUsageGroupingEnabled: (next: boolean) => {
      usageGroupingEnabled = next;
    },
    setLiveRows: (next: UsageRow[]) => {
      liveRows = next;
    },
    setRollbackEntries: (next: UsageLedgerEntry[]) => {
      rollbackEntries = next;
    },
    setCheckpointEntries: (next: UsageLedgerEntry[]) => {
      checkpointEntries = next;
    },
  };
}

describe('SessionUsageRuntimeCoordinator ownUsageCost caching', () => {
  afterEach(() => {
    setUserPricing([]);
  });

  it('reuses cached cost without re-reading messages on repeated calls and shields against caller mutation', () => {
    const h = makeHarness();
    const first = h.coordinator.ownUsageCost('race-role-1');
    expect(first).not.toBeNull();
    expect(h.getMessages).toHaveBeenCalledTimes(1);
    const initialCost = first!.cost.costUsd;
    expect(initialCost).toBeGreaterThan(0);

    // Simulate rollupDerivedUsageCost mutating returned object in-place.
    first!.cost.costUsd += 999;
    first!.cost.byModel.push({ model: 'injected', costUsd: 1, input: 1, output: 1, cached: 0 });
    first!.cost.race.sessions += 5;

    const second = h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(1);
    expect(second!.cost.costUsd).toBeCloseTo(initialCost, 12);
    expect(second!.cost.byModel.some((m) => m.model === 'injected')).toBe(false);
    expect(second!.cost.race.sessions).toBe(0);
  });

  it('invalidates cache when messageRevisionStamp, pricing table, cnyRate, or rollback ledger changes', () => {
    const h = makeHarness();
    const base = h.coordinator.ownUsageCost('race-role-1')!;
    expect(h.getMessages).toHaveBeenCalledTimes(1);

    // Pricing change invalidates cost cache while message timing summary stays cached on same stamp.
    setUserPricing([{ model: 'claude-sonnet-4.5', input: 100, output: 200, cacheRead: 10 }]);
    const repriced = h.coordinator.ownUsageCost('race-role-1')!;
    expect(repriced.cost.costUsd).not.toBeCloseTo(base.cost.costUsd, 6);
    expect(h.getMessages).toHaveBeenCalledTimes(1);

    // Stamp bump invalidates both cost and message timing summary cache.
    h.setStamp('d3000:8192');
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Rollback ledger change invalidates cost cache immediately.
    h.setRollbackEntries([
      {
        sessionId: 'race-role-1',
        engine: 'claude',
        rows: [
          {
            ts: 1500,
            turnId: 99,
            calls: 1,
            input: 5_000,
            output: 1_000,
            cached: 0,
            model: 'claude-sonnet-4-5',
            display: 'claude-sonnet-4-5',
            engine: 'claude',
          },
        ],
      },
    ]);
    const withRollback = h.coordinator.ownUsageCost('race-role-1')!;
    expect(withRollback.rows.calls).toBe(3);
  });

  it('bypasses cache safely when messageRevisionStamp returns undefined (minimal test stub)', () => {
    const h = makeHarness();
    h.setStamp(undefined);
    h.coordinator.ownUsageCost('race-role-1');
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);
  });

  it('dual-stamp cache hits across cold-disk <-> resident transitions, resists unrelated ledger writes, ignores transient getMessages errors, and invalidates on Claude alias changes', () => {
    const h = makeHarness();
    // 1) Simulate cold disk stamp before getMessages() -> resident 'r0' after getMessages().
    let resident = false;
    let throwOnce = true;
    h.getMessages.mockImplementation(() => {
      if (throwOnce) {
        throwOnce = false;
        throw new Error('EBUSY');
      }
      resident = true;
      return [
        {
          id: 'te-1',
          kind: 'turn_end',
          turnId: 1,
          createdAt: 2000,
          durationMs: 3200,
          usage: { inputTokens: 10_000, outputTokens: 2_000, cachedInputTokens: 1_000, apiCalls: 2 },
        } as UnifiedMessage,
      ];
    });
    h.host.messageRevisionStamp = () => (resident ? 'r0' : '1700000000:4096');

    // Transient EBUSY must NOT poison cache with genMs=0.
    const errored = h.coordinator.ownUsageCost('race-role-1')!;
    expect(errored.genMs).toBe(0);
    const loaded = h.coordinator.ownUsageCost('race-role-1')!;
    expect(loaded.genMs).toBeGreaterThan(0);
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Resident stamp ('r0') hits cache without re-reading messages.
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Evicted back to cold disk stamp ('1700000000:4096') STILL hits stampA without re-reading disk!
    resident = false;
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Unrelated session writing rollback & checkpoint ledgers must NOT bust race-role-1's cache.
    h.setRollbackEntries([{ sessionId: 'other-session', engine: 'claude', rows: [] }]);
    h.setCheckpointEntries([{ sessionId: 'other-session', engine: 'claude', rows: [] }]);
    h.coordinator.ownUsageCost('race-role-1');
    expect(h.getMessages).toHaveBeenCalledTimes(2);

    // Claude alias env change must invalidate cache for alias-backed rows.
    const prevEnv = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
    try {
      h.setLiveRows([
        {
          ts: 2000,
          turnId: 1,
          calls: 1,
          input: 10_000,
          output: 2_000,
          cached: 0,
          model: 'sonnet',
          display: 'sonnet',
          engine: 'claude',
        },
      ]);
      process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-haiku-4.5';
      const haikuCost = h.coordinator.ownUsageCost('race-role-1')!.cost.costUsd;
      process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = 'claude-sonnet-4.5';
      const sonnetCost = h.coordinator.ownUsageCost('race-role-1')!.cost.costUsd;
      expect(sonnetCost).not.toBeCloseTo(haikuCost, 6);
    } finally {
      if (prevEnv === undefined) delete process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
      else process.env.ANTHROPIC_DEFAULT_SONNET_MODEL = prevEnv;
    }
  });
});
