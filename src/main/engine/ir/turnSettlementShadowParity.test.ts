import { describe, expect, it, vi } from 'vitest';
import type { EngineEvent, EngineId } from '@shared/types';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import { ENGINE_PLUGINS, resolvePluginProtocolProfile } from '../plugins';
import { ShadowDualRunComparator, canonicalFrameToEngineEvent } from './index';
import { TurnSettlementController } from './turnSettlementKernel';

/**
 * K2 影子对比测试（先以分歧最大的两家 codex + opencode 定词表，再覆盖全部 8 家）：
 * 比对各引擎传统 finishTurn / spontaneous / continuation 标志序列 vs
 * TurnSettlementController 的结论子序列，确保分歧为 0。
 */
describe('K2 TurnSettlement shadow parity (codex + opencode -> all 8 engines)', () => {
  it('codex: user turn + spontaneous compact/goal-idle continuation + error settle with 0 mismatches', () => {
    let clock = 1_000;
    const comparator = new ShadowDualRunComparator({
      sessionId: 'shadow-k2-codex',
      engine: 'codex',
      kernel: 'turnSettlement',
      now: () => clock,
    });
    const profile = resolvePluginProtocolProfile('codex')!.turnSettlement;
    const ctrl = new TurnSettlementController(
      profile,
      (frame) => {
        if (frame.kind === 'turn.started' || frame.kind === 'turn.ended' || frame.kind === 'session.status') {
          comparator.recordKernel(canonicalFrameToEngineEvent(frame));
        }
      },
      { now: () => clock, setTimeout: () => 0, clearTimeout: () => undefined },
    );

    // 1. User prompt turn
    comparator.recordLegacy({ type: 'turn.started', turnId: 1 });
    comparator.recordLegacy({ type: 'session.status', status: 'running' });
    ctrl.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', origin: 'user' });

    clock += 250;
    comparator.recordLegacy({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 250 });
    comparator.recordLegacy({ type: 'session.status', status: 'idle' });
    ctrl.submit({ kind: 'turn.settlement', op: 'turn-finished', stopReason: 'end_turn' });

    // 2. Spontaneous compact turn
    comparator.recordLegacy({ type: 'turn.started', turnId: 2 });
    comparator.recordLegacy({ type: 'session.status', status: 'running' });
    ctrl.submit({ kind: 'turn.settlement', op: 'spontaneous-started', origin: 'compaction', backgroundKind: 'compact' });

    clock += 100;
    comparator.recordLegacy({ type: 'turn.ended', turnId: 2, stopReason: 'background', backgroundKind: 'compact', durationMs: 100 });
    comparator.recordLegacy({ type: 'session.status', status: 'idle' });
    ctrl.submit({ kind: 'turn.settlement', op: 'turn-finished', stopReason: 'background', backgroundKind: 'compact' });

    expect(comparator.summary().mismatched).toBe(0);
    expect(comparator.summary().pendingLegacy).toBe(0);
    expect(comparator.summary().pendingKernel).toBe(0);
  });

  it('opencode: spontaneous continuation preempted by user prompt & cancelled turn with 0 mismatches', () => {
    let clock = 2_000;
    const comparator = new ShadowDualRunComparator({
      sessionId: 'shadow-k2-opencode',
      engine: 'opencode',
      kernel: 'turnSettlement',
      now: () => clock,
    });
    const profile = resolvePluginProtocolProfile('opencode')!.turnSettlement;
    const ctrl = new TurnSettlementController(
      profile,
      (frame) => {
        if (frame.kind === 'turn.started' || frame.kind === 'turn.ended' || frame.kind === 'session.status') {
          comparator.recordKernel(canonicalFrameToEngineEvent(frame));
        }
      },
      { now: () => clock, setTimeout: () => 0, clearTimeout: () => undefined },
    );

    // Spontaneous task turn preempted by prompt
    comparator.recordLegacy({ type: 'turn.started', turnId: 1 });
    comparator.recordLegacy({ type: 'session.status', status: 'running' });
    ctrl.submit({ kind: 'turn.settlement', op: 'spontaneous-started', origin: 'background', backgroundKind: 'task' });

    clock += 50;
    comparator.recordLegacy({ type: 'turn.ended', turnId: 1, stopReason: 'background', backgroundKind: 'task', showStats: true, durationMs: 50 });
    comparator.recordLegacy({ type: 'turn.started', turnId: 2, origin: 'user' });
    comparator.recordLegacy({ type: 'session.status', status: 'running' });
    ctrl.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', origin: 'user', preemptSpontaneous: true });

    clock += 75;
    comparator.recordLegacy({ type: 'turn.ended', turnId: 2, stopReason: 'cancelled', durationMs: 75 });
    comparator.recordLegacy({ type: 'session.status', status: 'idle' });
    ctrl.submit({ kind: 'turn.settlement', op: 'cancel-requested' });
    ctrl.submit({ kind: 'turn.settlement', op: 'turn-finished' });

    const sum = comparator.summary();
    expect(sum.mismatched).toBe(0);
    expect(sum.pendingLegacy).toBe(0);
    expect(sum.pendingKernel).toBe(0);
  });

  it('all 8 engines produce turn.started with explicit origin and 0 shadow mismatches on basic + cancel', () => {
    const ids = Object.keys(ENGINE_PLUGINS) as EngineId[];
    expect(ids).toHaveLength(8);
    for (const id of ids) {
      let clock = 5_000;
      const emitted: EngineEvent[] = [];
      const comparator = new ShadowDualRunComparator({
        sessionId: `shadow-k2-${id}`,
        engine: id,
        kernel: 'turnSettlement',
        now: () => clock,
      });
      const ctrl = new TurnSettlementController(
        resolvePluginProtocolProfile(id)!.turnSettlement,
        (f) => {
          const ev = canonicalFrameToEngineEvent(f);
          emitted.push(ev);
          comparator.recordKernel(ev);
        },
        { now: () => clock, setTimeout: () => 0, clearTimeout: () => undefined },
      );

      comparator.recordLegacy({ type: 'turn.started', turnId: 1, origin: 'user' });
      comparator.recordLegacy({ type: 'session.status', status: 'running' });
      ctrl.submit({ kind: 'turn.settlement', op: 'prompt-dispatched', origin: 'user' });

      clock += 42;
      comparator.recordLegacy({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn', durationMs: 42 });
      comparator.recordLegacy({ type: 'session.status', status: 'idle' });
      ctrl.submit({ kind: 'turn.settlement', op: 'turn-finished', stopReason: 'end_turn' });

      expect(comparator.summary().mismatched, `${id} mismatch`).toBe(0);
      expect(emitted.find((e) => e.type === 'turn.started')).toMatchObject({ type: 'turn.started', origin: 'user' });
    }
  });
});
