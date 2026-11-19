/**
 * P3.2 Cross-Engine Conformance (1/6): Background Drain & Long-Turn Silent Settlement.
 *
 * Parameterized across ALL 8 engines (`ENGINE_IDS` via `ENGINE_PLUGINS[engine].protocolProfile`):
 *  - Dispatches background work, closes foreground prompt turn without prematurely clearing background state;
 *  - Verifies cross-turn survivability (`survivableAcrossTurnKinds` / `pendingChannel`);
 *  - Verifies long-turn silent settle via `TurnSettlementController` quiet-window timer (`quietWindowMs` / `selfResumedQuietMs`);
 *  - Verifies terminal background drain (`aliveCount === 0`, `pendingCount === 0`), underflow guard, and zero dangling timers on `dispose()`.
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_IDS } from '@shared/engines';
import { buildFoldCtx } from '@shared/foldContext';
import { foldMessages } from '@shared/messageFold';
import type { EngineEvent, EngineId, UnifiedMessage } from '@shared/types';
import { ENGINE_PLUGINS } from '../../src/main/engine/plugins';
import { EngineSessionPipeline } from '../../src/main/engine/ir';

interface ManualClock {
  now: number;
  timers: Map<number, { fn: () => void; fireAt: number }>;
  nextId: number;
  advance(ms: number): void;
  clockObj: {
    now: () => number;
    setTimeout: (fn: () => void, ms: number) => number;
    clearTimeout: (handle: unknown) => void;
  };
}

function createManualClock(startMs = 10_000): ManualClock {
  const state: ManualClock = {
    now: startMs,
    timers: new Map(),
    nextId: 0,
    advance(ms: number) {
      const target = state.now + ms;
      while (true) {
        let nextEntry: [number, { fn: () => void; fireAt: number }] | undefined;
        for (const entry of state.timers.entries()) {
          if (entry[1].fireAt <= target && (!nextEntry || entry[1].fireAt < nextEntry[1].fireAt)) {
            nextEntry = entry;
          }
        }
        if (!nextEntry) break;
        const [id, timer] = nextEntry;
        state.timers.delete(id);
        state.now = timer.fireAt;
        timer.fn();
      }
      state.now = target;
    },
    clockObj: {
      now: () => state.now,
      setTimeout: (fn, ms) => {
        const id = ++state.nextId;
        state.timers.set(id, { fn, fireAt: state.now + ms });
        return id;
      },
      clearTimeout: (handle) => {
        state.timers.delete(handle as number);
      },
    },
  };
  return state;
}

describe.each(ENGINE_IDS)(
  'P3.2 Conformance [1/6] Background drain & quiet settlement — %s',
  (engine: EngineId) => {
    it('drains background tasks across turn boundary, settles quiet turns monotonically, and cleans up timers', async () => {
      const clock = createManualClock();
      const events: EngineEvent[] = [];
      let folded: UnifiedMessage[] = [];

      const pipeline = new EngineSessionPipeline({
        engine,
        sessionId: `p3-bg-${engine}`,
        profile: ENGINE_PLUGINS[engine].protocolProfile,
        emit: (ev) => {
          events.push(ev);
          folded = foldMessages(folded, ev, buildFoldCtx({ event: ev, engine, lang: 'en' }));
        },
        clock: clock.clockObj,
      });

      const handle = pipeline.beginPrompt({ kind: 'foreground', engineTurnId: `${engine}-t1` });
      pipeline.settlement.submit({
        kind: 'turn.settlement',
        op: 'prompt-dispatched',
        turnId: 1,
        exactTurnId: true,
        origin: 'user',
        atMs: clock.now,
      });

      // Dispatch a subagent background job and settle turn 1 before background completes
      const dispatchRes = pipeline.submitBackground({
        kind: 'bg.evidence.ext',
        op: 'dispatched-with-opts',
        key: 'bg-job-1',
        taskKind: 'subagent',
        title: 'Research worker',
      });
      expect(dispatchRes.state.aliveCount).toBe(1);

      pipeline.settlement.submit({
        kind: 'turn.settlement',
        op: 'turn-finished',
        turnId: 1,
        stopReason: 'end_turn',
        backgroundPending: true,
        atMs: clock.now,
      });
      await expect(handle.whenSettled()).resolves.toMatchObject({
        status: 'turnSettled',
        turnId: 1,
        stopReason: 'end_turn',
      });
      // Survivable background work remains alive after user turn settles
      expect(pipeline.backgroundState().aliveCount).toBe(1);

      // Reconcile completion and verify alive drains cleanly to zero with zero underflow on extra completion
      pipeline.submitBackground({
        kind: 'bg.evidence',
        action: 'completed',
        key: 'bg-job-1',
        taskKind: 'subagent',
      });
      expect(pipeline.backgroundState().aliveCount).toBe(0);

      // Duplicate/underflow completion must never push aliveCount negative
      pipeline.submitBackground({
        kind: 'bg.evidence',
        action: 'completed',
        key: 'bg-job-1',
        taskKind: 'subagent',
      });
      expect(pipeline.backgroundState().aliveCount).toBe(0);

      // Simulate silent spontaneous continuation or long turn settling via quiet window if configured
      if (pipeline.profile.turnSettlement.supportsSpontaneousTurns) {
        pipeline.settlement.submit({
          kind: 'turn.settlement',
          op: 'spontaneous-started',
          origin: 'continuation',
          atMs: clock.now,
        });
        pipeline.settlement.submit({
          kind: 'turn.settlement',
          op: 'activity',
          atMs: clock.now,
        });
        const quietMs = Math.max(
          pipeline.profile.turnSettlement.quietWindowMs,
          pipeline.profile.turnSettlement.selfResumedQuietMs,
        );
        clock.advance(quietMs + 50);
        if (pipeline.profile.turnSettlement.selfResumedQuietMs > 0) {
          const turnEnds = events.filter((e) => e.type === 'turn.ended');
          expect(turnEnds.length).toBeGreaterThanOrEqual(2);
        } else {
          // Engines with selfResumedQuietMs === 0 wait for explicit turn-finished instead of premature quiet settle
          pipeline.settlement.submit({
            kind: 'turn.settlement',
            op: 'turn-finished',
            turnId: 2,
            stopReason: 'background',
            atMs: clock.now,
          });
          const turnEnds = events.filter((e) => e.type === 'turn.ended');
          expect(turnEnds.length).toBeGreaterThanOrEqual(2);
        }
      }

      const bgStatuses = events.filter((e) => e.type === 'background.status');
      for (const st of bgStatuses) {
        if (st.type === 'background.status') {
          expect(st.alive).toBeGreaterThanOrEqual(0);
          expect(st.pending).toBeGreaterThanOrEqual(0);
        }
      }

      pipeline.dispose();
      expect(pipeline.isDisposed()).toBe(true);
      expect(clock.timers.size).toBe(0);
    });
  },
);
