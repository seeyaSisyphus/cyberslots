/**
 * 四出口用量守恒与 XAgent 归并守恒集成测试（Contract 203 真执行校验）。
 *
 * 验证 `effectiveUsageCore` 对 `ownUsageCost`、`snapshotSessionUsage`、`usageStats`、
 * `turnUsageCosts` 四条读取出口的跨来源合并（live > rollback > checkpoint > inflight）、
 * 无 `turnId` 历史副本内容指纹（`usageRowFpVariants`）去重、幻影检查点剔除、
 * 以及 XAgent 子会话活态 -> 关闭快照（`snapshotSessionUsage` -> `rollupDerivedUsageCost`）
 * 的 token / 费用 / 生成时长 / 纯输出速率严格守恒。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { sessionPolicyFor } from '@shared/sessionPolicy';
import type { AppSettings, SessionMeta, UnifiedMessage } from '@shared/types';
import { SessionUsageLedgerCoordinator, type UsageLedgerHost } from '../engine/session/sessionUsageLedgerCoordinator';
import { SessionUsageRuntimeCoordinator, type UsageRuntimeHost } from '../engine/session/sessionUsageRuntimeCoordinator';
import type { LiveSession } from '../engine/session/sessionTypes';
import { collectEffectiveSessionRows, computePricedRowSegments } from './effectiveUsageCore';
import { pricingTable } from './pricing';
import type { UsageLedgerEntry, UsageRow } from './usageLedger';
import type { DerivedUsageSnapshot } from './derivedCostRollup';

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeTmpDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMeta(id: string, patch: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: `Conservation ${id}`,
    cwd: '',
    chatMode: 'chat',
    modelId: 'gpt-5.4',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 1000,
    pinned: false,
    ...patch,
  };
}

function makeSession(id: string, patch: Partial<SessionMeta> = {}): LiveSession {
  return {
    meta: makeMeta(id, patch),
    adapter: undefined,
    adapterEpoch: 0,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  };
}

type TestUsageSettings = Pick<AppSettings, 'cnyRate' | 'usageGrouping' | 'notifications'>;

function makeSettings(): TestUsageSettings {
  return {
    cnyRate: 7.2,
    usageGrouping: { enabled: false },
    notifications: { taskComplete: false, question: false, error: false },
  };
}

function createUsageHarness(init: {
  sessions: Map<string, LiveSession>;
  messages: Map<string, UnifiedMessage[]>;
  rollbackEntries: UsageLedgerEntry[];
  checkpointEntries: UsageLedgerEntry[];
  derivedSessionSources?: (sessionId: string) => Array<{ id: string; isRace: boolean }>;
  derivedClosedSnapshots?: (sessionId: string) => DerivedUsageSnapshot[];
}) {
  const dir = makeTmpDir('usage-conserve-');
  const settings = makeSettings();
  let ledgerCoord!: SessionUsageLedgerCoordinator;

  const ledgerHost: UsageLedgerHost = {
    sessions: init.sessions,
    messageStore: {
      evictIfIdle: () => true,
      isResident: (id) => init.messages.has(id),
      stamp: () => 'stamp-1',
      diskStamp: () => undefined,
      get: (id) => init.messages.get(id) ?? [],
      mutatedAtOfIfResident: () => 5000,
    },
    settings: { get: () => ({ cnyRate: settings.cnyRate, usageGrouping: settings.usageGrouping }) },
    userDataDir: dir,
    usageLedger: { entries: () => [] },
    usageRollbackLedger: { entries: () => init.rollbackEntries },
    usageCheckpointLedger: { entries: () => init.checkpointEntries },
    directUsage: { entries: () => [] },
    messagesFile: (id) => join(dir, 'messages', `${id}.json`),
    diskMtimeMs: () => 5000,
    tagsUsageRepairedOnWrite: () => false,
    usageRows: (id, m, e, c) => ledgerCoord.usageRows(id, m, e, c),
  };
  ledgerCoord = new SessionUsageLedgerCoordinator(ledgerHost);

  const runtimeHost: UsageRuntimeHost = {
    sessions: init.sessions,
    settings: {
      get: () => ({
        cnyRate: settings.cnyRate,
        usageGrouping: settings.usageGrouping,
        notifications: { taskComplete: false, question: false, error: false },
      }),
    },
    usageRollbackLedger: { entries: () => init.rollbackEntries },
    usageCheckpointLedger: {
      entries: () => init.checkpointEntries,
      append: async () => undefined,
      removeTurns: async () => undefined,
    },
    resolveModelContextWindow: async () => 200_000,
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
    policyOf: (meta) => sessionPolicyFor(meta),
    messageStampForRemote: () => undefined,
    getMessages: (id) => init.messages.get(id) ?? [],
    knownContextWindowFor: () => undefined,
    persistMetas: () => undefined,
    forward: () => undefined,
    raceRoleSessionsOf: () => [],
    derivedSessionSources: init.derivedSessionSources,
    derivedClosedSnapshots: init.derivedClosedSnapshots,
    usageRows: (id, m, e, c) => ledgerCoord.usageRows(id, m, e, c),
    repairLedgerRows: (id, e, rs) => ledgerCoord.repairLedgerRows(id, e, rs),
    authoritativeRowsFor: (id) => ledgerCoord.authoritativeRowsFor(id),
    notifyTaskComplete: () => undefined,
    flushBackgroundUsage: () => undefined,
    tagsUsageRepairedOnWrite: () => false,
    ownUsageCost: (id) => runtimeCoord.ownUsageCost(id),
  };
  const runtimeCoord = new SessionUsageRuntimeCoordinator(runtimeHost);

  return { ledgerCoord, runtimeCoord, settings };
}

describe('effectiveUsageCore & 4-Exit Conservation', () => {
  it('conserves tokens, calls, USD cost, and rate metrics across ownUsageCost / snapshotSessionUsage / usageStats / turnUsageCosts', () => {
    const legacyMsg = {
      id: 'm-legacy',
      kind: 'turn_end',
      turnId: undefined as unknown as number,
      stopReason: 'end_turn',
      modelId: 'gpt-5.4',
      engine: 'codex',
      createdAt: 1500,
      usage: {
        apiCalls: 1,
        inputTokens: 400,
        outputTokens: 50,
        cachedInputTokens: 100,
      },
    } satisfies UnifiedMessage;

    const turn1Msg: Extract<UnifiedMessage, { kind: 'turn_end' }> = {
      id: 'm1',
      kind: 'turn_end',
      turnId: 1,
      stopReason: 'end_turn',
      modelId: 'gpt-5.4',
      engine: 'codex',
      createdAt: 2000,
      apiDurationMs: 1200,
      outputDurationMs: 1200,
      subagentDurationMs: 400,
      usage: {
        apiCalls: 3,
        inputTokens: 1500,
        outputTokens: 250,
        cachedInputTokens: 300,
        byModel: [
          {
            model: 'gpt-5.4',
            inputTokens: 1000,
            outputTokens: 150,
            cachedInputTokens: 200,
            calls: 2,
          },
          {
            model: 'gpt-5.4-mini',
            inputTokens: 500,
            outputTokens: 100,
            cachedInputTokens: 100,
            calls: 1,
          },
        ],
      },
    };
    const turn2Msg: Extract<UnifiedMessage, { kind: 'turn_end' }> = {
      id: 'm2',
      kind: 'turn_end',
      turnId: 2,
      stopReason: 'end_turn',
      modelId: 'gpt-5.4',
      engine: 'codex',
      createdAt: 3000,
      apiDurationMs: 800,
      outputDurationMs: 800,
      usage: {
        apiCalls: 1,
        inputTokens: 800,
        outputTokens: 120,
        cachedInputTokens: 100,
      },
    };
    const liveMsgs: UnifiedMessage[] = [
      legacyMsg,
      { id: 'u1', kind: 'user', turnId: 1, text: 'q1', createdAt: 1900 },
      turn1Msg,
      { id: 'u2', kind: 'user', turnId: 2, text: 'q2', createdAt: 2900 },
      turn2Msg,
    ];

    const rollbackEntries: UsageLedgerEntry[] = [
      {
        sessionId: 's-main',
        engine: 'codex',
        rows: [
          {
            ts: 4000,
            turnId: 3,
            calls: 2,
            input: 600,
            output: 80,
            cached: 50,
            model: 'gpt-5.4-mini',
            display: 'gpt-5.4-mini',
            engine: 'codex',
            questionId: 'u3',
            questionTs: 3900,
            questions: 1,
            genMs: 350,
            outputDurationMs: 250,
          },
        ],
      },
    ];

    const checkpointEntries: UsageLedgerEntry[] = [
      {
        sessionId: 's-main',
        engine: 'codex',
        rows: [
          // Turn 4: real crash checkpoint (must be counted once)
          {
            ts: 5000,
            turnId: 4,
            calls: 1,
            input: 900,
            output: 90,
            cached: 200,
            model: 'gpt-5.4',
            display: 'gpt-5.4',
            engine: 'codex',
            questions: 0,
            genMs: 500,
            outputDurationMs: 300,
            checkpointSource: 'adapter',
          },
          // Turn 5: phantom duplicate of Turn 2's 5-tuple (must be dropped by dropPhantomCheckpointRows)
          {
            ts: 6000,
            turnId: 5,
            calls: 1,
            input: 800,
            output: 120,
            cached: 100,
            model: 'gpt-5.4',
            display: 'gpt-5.4',
            engine: 'codex',
            questions: 0,
            checkpointSource: 'inflight',
          },
          // Legacy no-turnId duplicate of legacyMsg (un-normalized input=300 matching 400-100 cached)
          {
            ts: 1500,
            calls: 1,
            input: 300,
            output: 50,
            cached: 100,
            model: 'gpt-5.4',
            display: 'gpt-5.4',
            engine: 'codex',
            questions: 0,
            checkpointSource: 'adapter',
          },
        ],
      },
    ];

    const { ledgerCoord, runtimeCoord } = createUsageHarness({
      sessions: new Map([['s-main', makeSession('s-main')]]),
      messages: new Map([['s-main', liveMsgs]]),
      rollbackEntries,
      checkpointEntries,
    });

    const own = runtimeCoord.ownUsageCost('s-main');
    const snap = runtimeCoord.snapshotSessionUsage('s-main');
    const stats = ledgerCoord.usageStats({ startTs: 0, endTs: 100_000 });
    const turnCosts = runtimeCoord.turnUsageCosts('s-main', [
      {
        messageId: 'm-legacy',
        createdAt: 1500,
        modelId: 'gpt-5.4',
        usage: legacyMsg.usage,
      },
      {
        messageId: 'm1',
        createdAt: 2000,
        modelId: 'gpt-5.4',
        usage: turn1Msg.usage,
      },
      {
        messageId: 'm2',
        createdAt: 3000,
        modelId: 'gpt-5.4',
        usage: turn2Msg.usage,
      },
    ]);

    expect(own).not.toBeNull();
    expect(snap).toBeDefined();

    // Expected conserved totals across Live (legacy + turn1 + turn2) + Rollback (turn3) + Checkpoint (turn4):
    // Turn 5 (phantom) and Legacy duplicate (ts 1500) must contribute 0.
    expect(own!.rows).toEqual({ calls: 8, input: 4200, output: 590, cached: 750 });
    expect(snap!.usage).toMatchObject({
      apiCalls: 8,
      inputTokens: 4200,
      outputTokens: 590,
      cachedInputTokens: 750,
    });
    expect(stats.totals).toMatchObject({
      requests: 8,
      inputTokens: 4200,
      outputTokens: 590,
      cachedTokens: 750,
    });

    // USD cost conservation across all exits:
    expect(own!.cost.costUsd).toBeGreaterThan(0);
    expect(own!.cost.costUsd).toBeCloseTo(snap!.costUsd!, 9);
    expect(own!.cost.costUsd).toBeCloseTo(stats.totals.costUsd, 9);

    // Live turn costs + ledger turn costs === full session USD cost:
    expect(turnCosts).toHaveLength(3);
    for (const tc of turnCosts) expect(tc.currency).toBe('usd');
    const liveUsdSum = turnCosts.reduce((s, tc) => s + tc.cost, 0);
    const tbl = pricingTable();
    const ledgerUsdSum = [...rollbackEntries[0]!.rows, checkpointEntries[0]!.rows[0]!].reduce(
      (sum, row) => sum + computePricedRowSegments(row, 7.2, tbl).reduce((acc, seg) => acc + seg.costUsd, 0),
      0,
    );
    expect(liveUsdSum + ledgerUsdSum).toBeCloseTo(own!.cost.costUsd, 9);

    // Generation duration & pure output rate metrics conservation:
    // live m1 (1200 api + 400 subagent) + live m2 (800 api) + rollback (350 gen / 250 outDur) + checkpoint (500 gen / 300 outDur)
    expect(own!.genMs).toBe(3250);
    expect(snap!.genMs).toBe(3250);
    expect(own!.rateMs).toBe(2950);
    expect(snap!.rateMs).toBe(2950);
    expect(own!.rateOutput).toBe(540);
    expect(snap!.rateOutput).toBe(540);
  });

  it('conserves parent XAgent rollup across live derived child -> closed DerivedUsageSnapshot', () => {
    const parentMsgs: UnifiedMessage[] = [
      { id: 'pu1', kind: 'user', turnId: 1, text: 'parent task', createdAt: 1000 },
      {
        id: 'pm1',
        kind: 'turn_end',
        turnId: 1,
        stopReason: 'end_turn',
        modelId: 'gpt-5.4',
        engine: 'codex',
        createdAt: 1500,
        outputDurationMs: 500,
        usage: { apiCalls: 1, inputTokens: 1000, outputTokens: 100, cachedInputTokens: 200 },
      },
    ];
    const childMsgs: UnifiedMessage[] = [
      { id: 'cu1', kind: 'user', turnId: 1, text: 'child task', createdAt: 2000 },
      {
        id: 'cm1',
        kind: 'turn_end',
        turnId: 1,
        stopReason: 'end_turn',
        modelId: 'gpt-5.4',
        engine: 'codex',
        createdAt: 2500,
        outputDurationMs: 600,
        subagentDurationMs: 200,
        usage: { apiCalls: 1, inputTokens: 2000, outputTokens: 200, cachedInputTokens: 400 },
      },
    ];
    const checkpointEntries: UsageLedgerEntry[] = [
      {
        sessionId: 's-child',
        engine: 'codex',
        rows: [
          {
            ts: 3000,
            turnId: 2,
            calls: 2,
            input: 1500,
            output: 150,
            cached: 100,
            model: 'gpt-5.4',
            display: 'gpt-5.4',
            engine: 'codex',
            questions: 0,
            genMs: 400,
            outputDurationMs: 300,
            byModel: [
              { model: 'gpt-5.4', inputTokens: 1000, outputTokens: 100, cachedInputTokens: 100, calls: 1 },
              { model: 'gpt-5.4-mini', inputTokens: 500, outputTokens: 50, cachedInputTokens: 0, calls: 1 },
            ],
            checkpointSource: 'adapter',
          },
        ],
      },
    ];

    const sessions = new Map<string, LiveSession>([
      ['s-parent', makeSession('s-parent')],
      ['s-child', makeSession('s-child')],
    ]);
    let childLive = true;
    const closedSnapshots: DerivedUsageSnapshot[] = [];

    const { runtimeCoord } = createUsageHarness({
      sessions,
      messages: new Map([
        ['s-parent', parentMsgs],
        ['s-child', childMsgs],
      ]),
      rollbackEntries: [],
      checkpointEntries,
      derivedSessionSources: (sid) => (sid === 's-parent' && childLive ? [{ id: 's-child', isRace: false }] : []),
      derivedClosedSnapshots: (sid) => (sid === 's-parent' ? closedSnapshots : []),
    });

    const liveRollup = runtimeCoord.sessionUsageCost('s-parent');

    // Snapshot & close child session (mirrors closeAndDeleteDerived pipeline):
    const snap = runtimeCoord.snapshotSessionUsage('s-child');
    expect(snap).toBeDefined();
    closedSnapshots.push({
      derivedSessionId: 's-child',
      model: snap!.resolvedModel,
      engine: 'codex',
      input: snap!.usage.inputTokens ?? 0,
      output: snap!.usage.outputTokens ?? 0,
      cached: snap!.usage.cachedInputTokens ?? 0,
      calls: snap!.usage.apiCalls,
      byModel: snap!.usage.byModel,
      costUsd: snap!.costUsd,
      genMs: snap!.genMs,
      rateMs: snap!.rateMs,
      rateOutput: snap!.rateOutput,
      ts: 3100,
    });
    childLive = false;
    sessions.delete('s-child');

    const closedRollup = runtimeCoord.sessionUsageCost('s-parent');

    expect(closedRollup.costUsd).toBeCloseTo(liveRollup.costUsd, 9);
    expect(closedRollup.ledger.calls).toBe(liveRollup.ledger.calls);
    expect(closedRollup.ledger.input).toBe(liveRollup.ledger.input);
    expect(closedRollup.ledger.output).toBe(liveRollup.ledger.output);
    expect(closedRollup.ledger.cached).toBe(liveRollup.ledger.cached);
    expect(closedRollup.ledger.genMs).toBe(liveRollup.ledger.genMs);
    expect(closedRollup.ledger.rateMs).toBe(liveRollup.ledger.rateMs);
    expect(closedRollup.ledger.rateOutput).toBe(liveRollup.ledger.rateOutput);
    expect(closedRollup.byModel.map((m) => ({ model: m.model, in: m.input, out: m.output, cached: m.cached }))).toEqual(
      liveRollup.byModel.map((m) => ({ model: m.model, in: m.input, out: m.output, cached: m.cached })),
    );
  });

  it('tracks per-row provenance and overlays monotonically higher inFlightRows without overriding live turns', () => {
    const live: UsageRow[] = [
      { ts: 1000, turnId: 1, calls: 1, input: 100, output: 20, cached: 0, model: 'gpt-5.4' },
    ];
    const checkpoint: UsageLedgerEntry[] = [
      {
        sessionId: 's1',
        engine: 'codex',
        rows: [
          { ts: 2000, turnId: 2, calls: 1, input: 300, output: 40, cached: 0, model: 'gpt-5.4', checkpointSource: 'adapter' },
          { ts: 3000, turnId: 3, calls: 1, input: 500, output: 60, cached: 0, model: 'gpt-5.4', checkpointSource: 'adapter' },
        ],
      },
    ];
    const inFlight: UsageRow[] = [
      // turn 1 is already live -> must NOT override live row
      { ts: 1500, turnId: 1, calls: 2, input: 999, output: 99, cached: 0, model: 'gpt-5.4', checkpointSource: 'inflight' },
      // turn 2 inflight >= checkpoint (450 > 340) -> replaces turn 2 checkpoint
      { ts: 2500, turnId: 2, calls: 1, input: 380, output: 70, cached: 0, model: 'gpt-5.4', checkpointSource: 'inflight' },
      // turn 3 inflight < checkpoint (200 < 560) -> keeps higher checkpoint
      { ts: 3500, turnId: 3, calls: 1, input: 150, output: 50, cached: 0, model: 'gpt-5.4', checkpointSource: 'inflight' },
    ];

    const res = collectEffectiveSessionRows({
      sessionId: 's1',
      liveRows: live,
      rollbackEntries: [],
      checkpointEntries: checkpoint,
      repairLedgerRows: (_sid, _eng, rows) => [...rows],
      authoritativeRowsFor: () => live,
      inFlightRows: inFlight,
    });

    expect(res.map((item) => ({ turnId: item.row.turnId, provenance: item.provenance, input: item.row.input }))).toEqual([
      { turnId: 1, provenance: 'live', input: 100 },
      { turnId: 3, provenance: 'checkpoint', input: 500 },
      { turnId: 2, provenance: 'inflight', input: 380 },
    ]);
  });
});
