import { describe, expect, it } from 'vitest';

import type { BackgroundTaskSnapshot } from './backgroundTask';
import type { SessionMeta } from './types';
import { applyRuntimeFoldPatch, foldSessionRuntime, type SessionRuntimeFoldState } from './sessionRuntimeFold';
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
    };
    const renamed = foldSessionRuntime(initial, { type: 'session.meta', patch: { modelId: 'b' } });
    expect(renamed.state.models?.current).toBe('b');

    const switched = foldSessionRuntime(renamed.state, { type: 'session.meta', patch: { engine: 'pi' } });
    expect(switched.state.models).toBeUndefined();
    expect(switched.state.thinking).toBeUndefined();
    expect(switched.state.modes).toBeUndefined();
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
      }),
    );
    expect(viewUninitialized.backgroundTasks).toBeUndefined();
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
    expect(viewEmptyLedger.models.pending).toBeUndefined();
    // Stale model-scoped thinking invalidated cleanly, replaced by catalog fallback.
    expect(viewEmptyLedger.thinking).toEqual({ current: 'low', available: ['low', 'medium'] });
  });
});
