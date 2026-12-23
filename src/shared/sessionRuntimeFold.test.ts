import { describe, expect, it } from 'vitest';

import type { BackgroundTaskSnapshot } from './backgroundTask';
import type { SessionMeta } from './types';
import {
  applyRuntimeFoldPatch,
  decodeRuntimeFoldWirePatch,
  encodeRuntimeFoldWirePatch,
  foldSessionRuntime,
  mergeSessionMetaPatch,
  preserveCodexMetaModelCurrent,
  type SessionRuntimeFoldState,
} from './sessionRuntimeFold';
import { selectRuntimeView, type SelectRuntimeViewCtx } from './sessionRuntimeSelect';

function baseMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's1',
    engine: 'kimi',
    title: 'Session 1',
    cwd: '/tmp/work',
    chatMode: 'work',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    ...over,
  };
}

function makeSelectCtx(over: Partial<SelectRuntimeViewCtx> = {}): SelectRuntimeViewCtx {
  return {
    meta: baseMeta(),
    hiddenSlugs: [],
    resolveThinkingFallback: () => undefined,
    ...over,
  };
}

describe('sessionRuntimeFold + sessionRuntimeSelect', () => {
  it('folds models, preserves non-empty available list & catalog, and respects planModeAllowed', () => {
    let fold: SessionRuntimeFoldState = {};
    const m1 = foldSessionRuntime(fold, {
      type: 'models.update',
      current: 'm1',
      available: ['m1', 'm2'],
      catalog: [{ model: 'm1', displayName: 'Model 1', efforts: ['low', 'high'] }],
    });
    expect(m1.changed).toBe(true);
    fold = m1.state;

    // Empty available list & catalog preserve previously folded lists.
    const m2 = foldSessionRuntime(fold, {
      type: 'models.update',
      current: 'm2',
      available: [],
    });
    expect(m2.state.models).toEqual({
      current: 'm2',
      available: ['m1', 'm2'],
      catalog: [{ model: 'm1', displayName: 'Model 1', efforts: ['low', 'high'] }],
    });

    const modes = foldSessionRuntime(
      m2.state,
      { type: 'modes.update', current: 'default', available: ['default', 'yolo'], planMode: true },
      { planModeAllowed: false },
    );
    expect(modes.state.modes?.planMode).toBe(false);
  });

  it('rejects out-of-order background.tasks snapshots while accepting newer (generation, revision)', () => {
    const snap2: BackgroundTaskSnapshot = {
      sessionId: 's1',
      generation: 2,
      revision: 3,
      structuralRevision: 1,
      activeCount: 0,
      updatedAt: 1000,
      tasks: [],
    };
    const r1 = foldSessionRuntime({}, { type: 'background.tasks', snapshot: snap2 });
    expect(r1.changed).toBe(true);

    const staleRev = foldSessionRuntime(r1.state, {
      type: 'background.tasks',
      snapshot: { ...snap2, revision: 2 },
    });
    expect(staleRev.changed).toBe(false);

    const staleGen = foldSessionRuntime(r1.state, {
      type: 'background.tasks',
      snapshot: { ...snap2, generation: 1, revision: 99 },
    });
    expect(staleGen.changed).toBe(false);
  });

  it('clears tower fields when active=false and clears goal when complete', () => {
    let fold: SessionRuntimeFoldState = {
      tower: true,
      towerRunning: 3,
      towerSnapshot: {
        status: 'ok',
        missions: [],
        roster: [],
        reviewGate: [],
        inboxCount: 0,
        findingsCount: 0,
        readAt: 100,
      },
    };
    const closed = foldSessionRuntime(fold, { type: 'tower.update', active: false });
    expect(closed.state.tower).toBe(false);
    expect(closed.state.towerSnapshot).toBeUndefined();
    expect(closed.state.towerRunning).toBe(0);
    // Applying emitted patch to fresh copy matches exact same semantics (key in patch -> delete on undefined).
    expect(applyRuntimeFoldPatch(fold, closed.patch!)).toEqual(closed.state);

    // Goal merge preserves fields on same objective and clears when complete.
    const g1 = foldSessionRuntime({}, {
      type: 'goal.update',
      goal: {
        objective: 'Build feature',
        status: 'active',
        tokensUsed: 10,
        timeUsedSeconds: 5,
        roundsStarted: 2,
        maxGoalRounds: 5,
      },
    });
    const g2 = foldSessionRuntime(g1.state, {
      type: 'goal.update',
      goal: {
        objective: 'Build feature',
        status: 'active',
        tokensUsed: 20,
        timeUsedSeconds: 8,
        roundsStarted: 3,
      },
    });
    expect(g2.state.goal?.maxGoalRounds).toBe(5);
    const gDone = foldSessionRuntime(g2.state, {
      type: 'goal.update',
      goal: {
        objective: 'Build feature',
        status: 'complete',
        tokensUsed: 25,
        timeUsedSeconds: 10,
      },
    });
    expect(gDone.state.goal).toBeNull();
  });

  it('clears models/thinking/modes on engine change and synchronizes modelId', () => {
    const initial: SessionRuntimeFoldState = {
      models: { current: 'a', available: ['a', 'b'] },
      thinking: { current: 'high', available: ['low', 'high'], model: 'a' },
      modes: { current: 'default', available: ['default'], planMode: false },
      swarmSnapshot: {
        status: 'ok',
        title: 'Old Swarm',
        headSeq: 2,
        postCount: 2,
        swarmDone: false,
        members: [],
        recentPosts: [],
        readAt: 100,
      },
    };
    const renamed = foldSessionRuntime(initial, { type: 'session.meta', patch: { modelId: 'b' } });
    expect(renamed.state.models?.current).toBe('b');

    const switched = foldSessionRuntime(renamed.state, { type: 'session.meta', patch: { engine: 'pi' } });
    expect(switched.state.models).toBeUndefined();
    expect(switched.state.thinking).toBeUndefined();
    expect(switched.state.modes).toBeUndefined();
    expect(switched.state.swarmSnapshot).toBeUndefined();

    const slotMigrated = foldSessionRuntime(renamed.state, { type: 'session.meta', patch: { antigravityAccountSlot: 2 } });
    expect(slotMigrated.state.swarmSnapshot).toBeUndefined();

    const providerSwitched = foldSessionRuntime(renamed.state, {
      type: 'session.meta',
      patch: { codexProviderId: 'deepseek', modelId: 'deepseek-chat' },
    });
    expect(providerSwitched.changed).toBe(true);
    expect(providerSwitched.state.models).toBeUndefined();
    expect(providerSwitched.state.thinking).toBeUndefined();
    expect(providerSwitched.state.modes).toEqual(renamed.state.modes);

    const scopedView = selectRuntimeView(
      providerSwitched.state,
      makeSelectCtx({
        meta: baseMeta({ engine: 'codex', modelId: 'deepseek-chat', codexProviderId: 'deepseek' }),
        providerScope: {
          kind: 'codex-provider',
          current: 'deepseek',
          currentLabel: 'DeepSeek',
          providers: [
            { id: 'custom', label: 'Custom', ready: true },
            { id: 'deepseek', label: 'DeepSeek', ready: true },
          ],
          effectiveMultiProvider: true,
        },
      }),
    );
    expect(scopedView.providerScope?.current).toBe('deepseek');
    expect(scopedView.providerScope?.effectiveMultiProvider).toBe(true);
    expect(scopedView.models.current).toBe('deepseek-chat');
  });

  it('distinguishes uninitialized backgroundTasks from authoritative empty snapshot and projects pending/thinking/clock', () => {
    // 1. No fold backgroundTasks + structuralRevision === 0 -> backgroundTasks remains undefined.
    const viewUninitialized = selectRuntimeView(
      {},
      makeSelectCtx({
        meta: baseMeta({ status: 'starting', effort: 'high' }),
        bgTasksSnap: {
          sessionId: 's1',
          generation: 1,
          revision: 0,
          structuralRevision: 0,
          activeCount: 0,
          updatedAt: 1000,
          tasks: [],
        },
        resolveThinkingFallback: () => ({ efforts: ['low', 'high'], defaultEffort: 'low' }),
        turnClock: { ms: 4200, id: 'turn-1' },
        swarmSnapshotFallback: {
          status: 'ok',
          title: 'Fallback Swarm',
          headSeq: 2,
          postCount: 2,
          swarmDone: false,
          members: [],
          recentPosts: [],
          readAt: 500,
        },
      }),
    );
    expect(viewUninitialized.backgroundTasks).toBeUndefined();
    expect(viewUninitialized.swarmSnapshot?.title).toBe('Fallback Swarm');
    const foldedSwarm = foldSessionRuntime({}, {
      type: 'swarm.snapshot',
      snapshot: {
        status: 'ok',
        title: 'Live Swarm',
        headSeq: 4,
        postCount: 4,
        swarmDone: true,
        members: [],
        recentPosts: [],
        readAt: 900,
      },
    });
    expect(foldedSwarm.changed).toBe(true);
    expect(selectRuntimeView(foldedSwarm.state, makeSelectCtx()).swarmSnapshot?.title).toBe('Live Swarm');
    expect(viewUninitialized.models.pending).toBe(true);
    expect(viewUninitialized.thinking).toEqual({ current: 'high', available: ['low', 'high'] });
    expect(viewUninitialized.turnElapsedMs).toBe(4200);
    expect(viewUninitialized.turnClockId).toBe('turn-1');

    // 2. structuralRevision > 0 -> projects authoritative [] (not undefined).
    const viewEmptyLedger = selectRuntimeView(
      {
        backgroundTasks: {
          sessionId: 's1',
          generation: 1,
          revision: 1,
          structuralRevision: 1,
          activeCount: 0,
          updatedAt: 2000,
          tasks: [],
        },
        thinking: { current: 'medium', available: ['medium'], model: 'other-model' },
      },
      makeSelectCtx({
        meta: baseMeta({ status: 'idle', modelId: 'kimi-k2' }),
        resolveThinkingFallback: () => ({ efforts: ['low', 'medium'], defaultEffort: 'low' }),
      }),
    );
    expect(viewEmptyLedger.backgroundTasks).toEqual([]);
    expect(viewEmptyLedger.swarmRunning).toBeUndefined();
    expect(viewEmptyLedger.models.pending).toBeUndefined();
    // Stale model-scoped thinking invalidated cleanly, replaced by catalog fallback.
    expect(viewEmptyLedger.thinking).toEqual({ current: 'low', available: ['low', 'medium'] });

    // 3. Running swarm-worker tasks populate swarmRunning while staying out of generic backgroundTasks.
    const viewWithSwarmWorkers = selectRuntimeView(
      {
        backgroundTasks: {
          sessionId: 's1',
          generation: 1,
          revision: 2,
          structuralRevision: 2,
          activeCount: 2,
          updatedAt: 3000,
          tasks: [
            {
              id: 'sw-1',
              engine: 'antigravity',
              kind: 'subagent',
              status: 'running',
              title: 'worker-ui',
              updatedAt: 3000,
              cancellable: false,
              tracking: 'live',
              source: 'engine',
              detail: { agentType: 'swarm-worker' },
            },
            {
              id: 'gen-1',
              engine: 'antigravity',
              kind: 'shell',
              status: 'running',
              title: 'dev-server',
              updatedAt: 3000,
              cancellable: true,
              tracking: 'live',
              source: 'engine',
            },
          ],
        },
      },
      makeSelectCtx({ meta: baseMeta({ engine: 'antigravity', status: 'running' }) }),
    );
    expect(viewWithSwarmWorkers.swarmRunning).toBe(1);
    expect(viewWithSwarmWorkers.backgroundTasks?.map((t) => t.id)).toEqual(['gen-1']);
  });

  it('survives JSON.stringify round-trip when clearing optional keys via encode/decodeRuntimeFoldWirePatch', () => {
    const initial: SessionRuntimeFoldState = {
      models: { current: 'm1', available: ['m1'] },
      thinking: { current: 'high', available: ['low', 'high'], model: 'm1' },
      tower: true,
      towerRunning: 2,
      towerSnapshot: {
        status: 'ok',
        missions: [],
        roster: [],
        reviewGate: [],
        inboxCount: 1,
        findingsCount: 0,
        readAt: 100,
      },
      retry: { retryId: 'r1', turnId: 1, attempt: 1, maxAttempts: 3, phase: 'waiting' },
      goal: { objective: 'ship', status: 'active', tokensUsed: 1, timeUsedSeconds: 1 },
    };

    const closedTower = foldSessionRuntime(initial, { type: 'tower.update', active: false });
    const cancelledRetry = foldSessionRuntime(closedTower.state, {
      type: 'turn.retry.cancelled',
      turnId: 1,
      retryId: 'r1',
    });
    const completedGoal = foldSessionRuntime(cancelledRetry.state, {
      type: 'goal.update',
      goal: { objective: 'ship', status: 'complete', tokensUsed: 2, timeUsedSeconds: 2 },
    });

    const combinedWire = encodeRuntimeFoldWirePatch({
      ...closedTower.patch,
      ...cancelledRetry.patch,
      ...completedGoal.patch,
    });
    const roundTripped = JSON.parse(JSON.stringify(combinedWire));
    const decoded = decodeRuntimeFoldWirePatch(roundTripped);
    const next = applyRuntimeFoldPatch(initial, decoded);

    expect('towerSnapshot' in next).toBe(false);
    expect('retry' in next).toBe(false);
    expect(next.tower).toBe(false);
    expect(next.goal).toBeNull();
  });

  it('guards subagents.update pendingKey against stale ACK and reverted pre-prompt edits', () => {
    const s1 = foldSessionRuntime({}, { type: 'subagents.update', applied: true, key: 'K1', degraded: false }).state;
    expect(s1.subagents).toEqual({ pendingKey: undefined, appliedKey: 'K1', degraded: undefined });

    const s2 = foldSessionRuntime(s1, { type: 'subagents.update', applied: false, key: 'K2' }).state;
    expect(s2.subagents?.pendingKey).toBe('K2');

    // Stale K1 ACK arriving while K2 is pending must preserve pendingKey='K2' and appliedKey='K1'.
    const staleAck = foldSessionRuntime(s2, { type: 'subagents.update', applied: true, key: 'K1', degraded: false }).state;
    expect(staleAck.subagents?.pendingKey).toBe('K2');
    expect(staleAck.subagents?.appliedKey).toBe('K1');

    // Empty string pendingKey ('') must also reject stale K1 ACK (avoid !prevKey falsy bug).
    const emptyPending = foldSessionRuntime(s1, { type: 'subagents.update', applied: false, key: '' }).state;
    const staleOverEmpty = foldSessionRuntime(emptyPending, { type: 'subagents.update', applied: true, key: 'K1' }).state;
    expect(staleOverEmpty.subagents?.pendingKey).toBe('');

    // Reverting K2 back to K1 before prompt clears pendingKey without overwriting appliedKey/degraded.
    const reverted = foldSessionRuntime(s2, { type: 'subagents.update', applied: true, key: 'K2', reverted: true }).state;
    expect(reverted.subagents?.pendingKey).toBeUndefined();
    expect(reverted.subagents?.appliedKey).toBe('K1');
    expect(reverted.subagents?.degraded).toBeUndefined();
  });

  it('projects models.providers from folded models.catalog (kimi live models.update) and covers current model', () => {
    const folded = foldSessionRuntime(
      {},
      {
        type: 'models.update',
        current: 'GLM 5.3',
        available: ['kimi/k3.1-pro'],
        catalog: [
          { model: 'GLM 5.3', provider: 'wb', displayName: 'GLM 5.3' },
          { model: 'kimi/k3.1-pro', provider: 'kimi', displayName: 'K3.1 Pro' },
        ],
      },
    ).state;

    const view = selectRuntimeView(
      folded,
      makeSelectCtx({
        meta: baseMeta({ engine: 'kimi', modelId: 'GLM 5.3' }),
        modelProviderNames: { wb: 'WorkBuddy' },
      }),
    );

    expect(view.models.providers).toEqual({
      'GLM 5.3': 'wb',
      'kimi/k3.1-pro': 'kimi',
    });
    expect(view.models.providerNames).toEqual({ wb: 'WorkBuddy' });
  });

  it('usage.update(origin=compaction-reset) 显式清空 fold.usage 并在已为空时保持无变更', () => {
    const filled = foldSessionRuntime({}, { type: 'usage.update', used: 2_806_979, size: 1_000_000 }).state;
    expect(filled.usage).toEqual({ used: 2_806_979, size: 1_000_000 });

    const reset = foldSessionRuntime(filled, { type: 'usage.update', used: 0, size: 0, origin: 'compaction-reset' });
    expect(reset.changed).toBe(true);
    expect(reset.state.usage).toBeUndefined();
    const wire = JSON.parse(JSON.stringify(encodeRuntimeFoldWirePatch(reset.patch!)));
    expect(applyRuntimeFoldPatch(filled, decodeRuntimeFoldWirePatch(wire)).usage).toBeUndefined();

    const noop = foldSessionRuntime(reset.state, { type: 'usage.update', used: 0, size: 0, origin: 'compaction-reset' });
    expect(noop.changed).toBe(false);
    expect(noop.state).toBe(reset.state);
  });

  it('antigravity 旧后缀当前模型命中 canonical 黑名单时仍保留在 available', () => {
    const fold = foldSessionRuntime({}, {
      type: 'models.update',
      current: 'gemini-3-flash',
      available: ['gemini-3-flash', 'gemini-3-pro'],
    }).state;
    const view = selectRuntimeView(fold, makeSelectCtx({
      meta: baseMeta({ engine: 'antigravity', modelId: 'gemini-3-flash-high' }),
      hiddenSlugs: ['gemini-3-flash'],
    }));
    expect(view.models?.current).toBe('gemini-3-flash');
    expect(view.models?.available).toEqual(['gemini-3-flash', 'gemini-3-pro']);
  });

  it('mergeSessionMetaPatch 清理空串/undefined 哨兵，preserveCodexMetaModelCurrent 仅对 codexProviderId+modelId 保留 current', () => {
    const prev = { engineSessionId: 'thr_1', engineSessionCwd: '/a', codexProviderId: 'custom', modelId: 'm1' };
    const cleared = mergeSessionMetaPatch(prev, {
      engineSessionId: '',
      engineSessionCwd: '',
      codexProviderId: undefined,
    });
    expect('engineSessionId' in cleared).toBe(false);
    expect('engineSessionCwd' in cleared).toBe(false);
    expect('codexProviderId' in cleared).toBe(false);

    expect(
      preserveCodexMetaModelCurrent(
        { current: '', available: [] },
        { type: 'session.meta', patch: { codexProviderId: 'deepseek', modelId: 'deepseek-chat' } },
      ),
    ).toEqual({ current: 'deepseek-chat', available: [] });

    expect(
      preserveCodexMetaModelCurrent(
        { current: '', available: [] },
        { type: 'session.meta', patch: { antigravityAccountSlot: 2, modelId: 'gemini' } },
      ),
    ).toEqual({ current: '', available: [] });
  });
});


describe('selectRuntimeView canonical hidden models', () => {
  it('filters a legacy Antigravity variant using the canonical catalog slug', () => {
    const view = selectRuntimeView(
      { models: { current: 'gemini-visible', available: ['gemini-4-argon', 'gemini-visible'] } },
      makeSelectCtx({
        meta: baseMeta({ engine: 'antigravity', modelId: 'gemini-visible' }),
        hiddenSlugs: ['gemini-4-argon-high'],
      }),
    );
    expect(view.models.available).toEqual(['gemini-visible']);
  });
});
