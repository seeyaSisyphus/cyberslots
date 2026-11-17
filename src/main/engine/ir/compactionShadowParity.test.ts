import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import { ShadowDualRunComparator, canonicalFrameToEngineEvent, resolveProtocolProfile } from './index';
import { CompactionKernelController } from './compactionKernel';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];

describe('CompactionKernel (K4) shadow dual-run parity', () => {
  it('matches legacy compaction tool.upsert conclusions across all 8 engine profiles with 0 mismatches', () => {
    for (const id of ALL_ENGINE_IDS) {
      let clock = 2_000;
      const profile = resolveProtocolProfile(ENGINE_PLUGINS[id].protocolProfile).compaction;
      const comparator = new ShadowDualRunComparator({
        sessionId: `shadow-k4-${id}`,
        engine: id,
        kernel: 'compaction',
        now: () => clock,
      });

      const emitsCard = profile.emitsCard !== false;
      let seq = 0;
      const ctrl = new CompactionKernelController(
        profile,
        (frame) => {
          comparator.recordKernel(canonicalFrameToEngineEvent(frame));
        },
        {
          allocateCardId: (prefix) => {
            seq += 1;
            return `${prefix}-shadow-${seq}`;
          },
          clock: { now: () => clock },
        },
      );

      // Cycle 1: manual open -> completed
      const s1 = ctrl.submit({
        kind: 'compaction.signal',
        phase: 'started',
        turnId: 1,
        isAuto: false,
        tokensBefore: 180_000,
        contextMax: 200_000,
      });
      if (emitsCard) {
        const expectedId = 'compact-shadow-1';
        expect(s1.cardId).toBe(expectedId);
        comparator.recordLegacy({
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: expectedId,
          toolKind: 'compact',
          status: 'in_progress',
          title: 'compacting',
        } as EngineEvent);
      }

      clock += 300;
      ctrl.submit({
        kind: 'compaction.signal',
        phase: 'completed',
        turnId: 1,
        tokensBefore: 180_000,
        tokensAfter: 16_000,
        contextMax: 200_000,
      });
      if (emitsCard) {
        comparator.recordLegacy({
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 'compact-shadow-1',
          toolKind: 'compact',
          status: 'completed',
          title: 'compacted',
        } as EngineEvent);
      }

      // Cycle 2: open -> noop
      clock += 500;
      ctrl.submit({
        kind: 'compaction.signal',
        phase: 'started',
        turnId: 2,
        isAuto: false,
      });
      if (emitsCard) {
        comparator.recordLegacy({
          type: 'tool.upsert',
          turnId: 2,
          toolCallId: 'compact-shadow-2',
          toolKind: 'compact',
          status: 'in_progress',
          title: 'compacting',
        } as EngineEvent);
      }

      clock += 100;
      const noopRes = ctrl.submit({
        kind: 'compaction.signal',
        phase: 'noop',
        turnId: 2,
      });
      expect(noopRes.noopCanceled).toBe(profile.noopMeansCancel);
      if (emitsCard) {
        comparator.recordLegacy({
          type: 'tool.upsert',
          turnId: 2,
          toolCallId: 'compact-shadow-2',
          toolKind: 'compact',
          status: profile.noopMeansCancel ? 'canceled' : 'completed',
          title: 'noop',
        } as EngineEvent);
      }

      // Cycle 3: open -> turn-ended fallback
      clock += 400;
      ctrl.submit({
        kind: 'compaction.signal',
        phase: 'started',
        turnId: 3,
        isAuto: false,
      });
      if (emitsCard) {
        comparator.recordLegacy({
          type: 'tool.upsert',
          turnId: 3,
          toolCallId: 'compact-shadow-3',
          toolKind: 'compact',
          status: 'in_progress',
          title: 'compacting',
        } as EngineEvent);
      }

      clock += 100;
      ctrl.submit({
        kind: 'compaction.control',
        op: 'turn-ended',
        turnId: 3,
        turnStatus: 'completed',
      });
      if (emitsCard) {
        comparator.recordLegacy({
          type: 'tool.upsert',
          turnId: 3,
          toolCallId: 'compact-shadow-3',
          toolKind: 'compact',
          status: profile.noopMeansCancel ? 'canceled' : 'completed',
          title: 'fallback',
        } as EngineEvent);
      }

      const summary = comparator.summary();
      expect(summary.mismatched).toBe(0);
      expect(summary.pendingLegacy).toBe(0);
      expect(summary.pendingKernel).toBe(0);
      expect(summary.matched).toBe(emitsCard ? 6 : 0);
    }
  });

  it('preserves resetCompletionTarget and enrichTitleOnTokenDrop card continuity with 0 shadow mismatches', () => {
    let clock = 5_000;
    const comparator = new ShadowDualRunComparator({
      sessionId: 'shadow-k4-continuity',
      kernel: 'compaction',
      now: () => clock,
    });

    let seq = 0;
    const resetCtrl = new CompactionKernelController(
      {
        mode: 'rest-async',
        autoTriggersSpontaneousTurn: true,
        noopMeansCancel: true,
        requiresProjectionRefreshAfter: false,
        allowStandaloneCompleted: false,
      },
      (frame) => comparator.recordKernel(canonicalFrameToEngineEvent(frame)),
      {
        cardPrefix: 'kap-compact',
        allocateCardId: (prefix) => `${prefix}-${++seq}`,
        clock: { now: () => clock },
      },
    );

    resetCtrl.submit({ kind: 'compaction.signal', phase: 'started', turnId: 4 });
    resetCtrl.submit({ kind: 'compaction.signal', phase: 'canceled', turnId: 4, fromReset: true });
    expect(resetCtrl.hasResetCompletionTarget).toBe(true);
    resetCtrl.submit({
      kind: 'compaction.signal',
      phase: 'completed',
      tokensBefore: 827_000,
      tokensAfter: 49_600,
    });
    expect(resetCtrl.hasResetCompletionTarget).toBe(false);

    comparator.recordLegacy({
      type: 'tool.upsert',
      turnId: 4,
      toolCallId: 'kap-compact-1',
      toolKind: 'compact',
      status: 'in_progress',
    } as EngineEvent);
    comparator.recordLegacy({
      type: 'tool.upsert',
      turnId: 4,
      toolCallId: 'kap-compact-1',
      toolKind: 'compact',
      status: 'canceled',
    } as EngineEvent);
    comparator.recordLegacy({
      type: 'tool.upsert',
      turnId: 4,
      toolCallId: 'kap-compact-1',
      toolKind: 'compact',
      status: 'completed',
    } as EngineEvent);

    const enrichCtrl = new CompactionKernelController(
      {
        mode: 'control-rpc',
        autoTriggersSpontaneousTurn: false,
        noopMeansCancel: false,
        requiresProjectionRefreshAfter: false,
        openCardMode: 'snapshot',
        settleCardMode: 'patch',
        enrichTitleOnTokenDrop: true,
      },
      (frame) => comparator.recordKernel(canonicalFrameToEngineEvent(frame)),
      { clock: { now: () => clock } },
    );

    enrichCtrl.submit({
      kind: 'compaction.signal',
      phase: 'started',
      cardId: 'item-cmp-1',
      turnId: 9,
      tokensBefore: 900_000,
    });
    enrichCtrl.submit({
      kind: 'compaction.signal',
      phase: 'completed',
      cardId: 'item-cmp-1',
      turnId: 9,
    });
    const enriched = enrichCtrl.submit({
      kind: 'compaction.control',
      op: 'enrich-metrics',
      tokensAfter: 10_500,
      contextMax: 1_000_000,
    });
    expect(enriched.frames[0]?.title).toContain('900k');
    expect(enriched.frames[0]?.title).toContain('10.5k');

    comparator.recordLegacy({
      type: 'tool.upsert',
      turnId: 9,
      toolCallId: 'item-cmp-1',
      toolKind: 'compact',
      status: 'in_progress',
    } as EngineEvent);
    comparator.recordLegacy({
      type: 'tool.upsert',
      turnId: 9,
      toolCallId: 'item-cmp-1',
      toolKind: 'compact',
      status: 'completed',
    } as EngineEvent);
    comparator.recordLegacy({
      type: 'tool.upsert',
      turnId: 9,
      toolCallId: 'item-cmp-1',
      toolKind: 'compact',
      status: 'completed',
    } as EngineEvent);

    const summary = comparator.summary();
    expect(summary.mismatched).toBe(0);
    expect(summary.matched).toBe(6);
  });
});
