import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS } from '../plugins';
import { ShadowDualRunComparator, canonicalFrameToEngineEvent, resolveProtocolProfile } from './index';
import { SubagentCardKernelController } from './subagentCardKernel';

const ALL_ENGINE_IDS = Object.keys(ENGINE_PLUGINS) as EngineId[];

describe('SubagentCardKernel (K7) shadow dual-run parity', () => {
  it('matches legacy tool.upsert(task) lifecycle across all 8 engine profiles with 0 mismatches', () => {
    for (const id of ALL_ENGINE_IDS) {
      let clock = 20_000;
      const profile = resolveProtocolProfile(ENGINE_PLUGINS[id].protocolProfile).subagentCard;
      const supportsCards = profile.supportsCards !== false;
      const comparator = new ShadowDualRunComparator({
        sessionId: `shadow-k7-${id}`,
        engine: id,
        kernel: 'subagentCard',
        now: () => clock,
      });

      const ctrl = new SubagentCardKernelController(
        profile,
        (frame) => {
          if (frame.kind === 'tool.upsert') {
            comparator.recordKernel(canonicalFrameToEngineEvent(frame));
          }
        },
        { clock: { now: () => clock } },
      );

      ctrl.submit({
        kind: 'subagent.signal',
        phase: 'opened',
        toolCallId: `${id}-task-1`,
        turnId: 1,
        title: 'Research task',
        toolName: 'Agent',
      });
      if (supportsCards) {
        comparator.recordLegacy({
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: `${id}-task-1`,
          toolName: 'Agent',
          toolKind: 'task',
          status: 'in_progress',
        } as EngineEvent);
      }

      clock += 200;
      ctrl.submit({
        kind: 'subagent.signal',
        phase: 'settled',
        toolCallId: `${id}-task-1`,
        status: 'completed',
        summary: 'Finished',
      });
      if (profile.closeDebounceMs > 0) {
        clock += profile.closeDebounceMs;
        ctrl.submit({ kind: 'subagent.control', op: 'flush-due' });
      }
      if (supportsCards) {
        comparator.recordLegacy({
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: `${id}-task-1`,
          toolName: 'Agent',
          toolKind: 'task',
          status: 'completed',
        } as EngineEvent);
      }

      const summary = comparator.summary();
      expect(summary.mismatched).toBe(0);
      expect(summary.pendingLegacy).toBe(0);
      expect(summary.pendingKernel).toBe(0);
      expect(summary.matched).toBe(supportsCards ? 2 : 0);
    }
  });

  it('matches legacy cancel-all interruption emissions with 0 shadow mismatches', () => {
    let clock = 30_000;
    const comparator = new ShadowDualRunComparator({
      sessionId: 'shadow-k7-cancel',
      kernel: 'subagentCard',
      now: () => clock,
    });
    const ctrl = new SubagentCardKernelController(
      { cardMode: 'patch', closeDebounceMs: 0, splitCardsSupported: false, emitCancelOnInterrupt: true },
      (frame) => {
        if (frame.kind === 'tool.upsert') {
          comparator.recordKernel(canonicalFrameToEngineEvent(frame));
        }
      },
      { clock: { now: () => clock } },
    );

    ctrl.submit({ kind: 'subagent.signal', phase: 'opened', toolCallId: 'sub-live', turnId: 1 });
    comparator.recordLegacy({ type: 'tool.upsert', turnId: 1, toolCallId: 'sub-live', toolKind: 'task', status: 'in_progress' });

    ctrl.submit({ kind: 'subagent.control', op: 'cancel-all', turnId: 1, cancelText: 'Interrupted' });
    comparator.recordLegacy({ type: 'tool.upsert', turnId: 1, toolCallId: 'sub-live', toolKind: 'task', status: 'canceled' });

    const summary = comparator.summary();
    expect(summary.mismatched).toBe(0);
    expect(summary.pendingLegacy).toBe(0);
    expect(summary.pendingKernel).toBe(0);
    expect(summary.matched).toBe(2);
  });
});
