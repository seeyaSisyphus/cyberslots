import { describe, expect, it } from 'vitest';
import {
  computeLiveElapsedMs,
  deriveWorkflowCardViewModel,
  deriveWorkflowPhaseState,
  hasWorkflowMetaRow,
  shouldShowWorkflowSweep,
} from './workflowCardViewModel';

describe('workflowCardViewModel', () => {
  it('derives phase progress vs outcome and guards metaRow/sweep against empty settled cards', () => {
    const phase = {
      title: 'Build',
      agents: [
        { state: 'done' as const },
        { state: 'running' as const },
      ],
    };
    expect(deriveWorkflowPhaseState(phase, true)).toEqual({
      summary: {
        kind: 'progress',
        done: 1,
        total: 2,
      },
      totalAgents: 2,
      isPhaseRunning: true,
      isPhaseFailed: false,
      isPhaseDone: false,
      isPhaseEmpty: false,
    });

    const settledFailed = deriveWorkflowPhaseState(
      { agents: [{ state: 'done' }, { state: 'failed' }] },
      false,
    );
    expect(settledFailed.isPhaseFailed).toBe(true);
    expect(settledFailed.isPhaseDone).toBe(false);
    expect(deriveWorkflowPhaseState({ agents: [] }, false).isPhaseEmpty).toBe(true);

    const runningVm = deriveWorkflowCardViewModel({
      status: 'in_progress',
      active: true,
      open: false,
      cardState: { open: false, phaseCollapsed: {}, agentOpen: {}, reasonOpen: false },
      phases: [phase],
      description: '  desc  ',
      usage: { totalTokens: 0, toolUses: 0, durationMs: 0 },
      liveElapsedMs: 1200,
    });
    expect(runningVm.descText).toBe('desc');
    expect(runningVm.agentsDone).toBe(1);
    expect(runningVm.hasMetaRow).toBe(true);
    expect(runningVm.showSweep).toBe(true);
    expect(runningVm.failure.show).toBe(false);
    expect(runningVm.displayElapsedMs).toBe(1200);

    const settledVm = deriveWorkflowCardViewModel({
      status: 'completed',
      active: false,
      open: false,
      cardState: { open: false, phaseCollapsed: {}, agentOpen: {}, reasonOpen: false },
      phases: [],
      usage: { totalTokens: 10, toolUses: 1, durationMs: 4200 },
      liveElapsedMs: 3900,
    });
    expect(settledVm.displayElapsedMs).toBe(4200);

    expect(hasWorkflowMetaRow({ totalTokens: 0, toolUses: 0, durationMs: 0 }, 0)).toBe(false);
    expect(
      shouldShowWorkflowSweep({ active: false, open: true, phaseCount: 1, hasMetaRow: true }),
    ).toBe(false);
  });

  it('兜底 Workflow 的卡头色调降为中性', () => {
    const vm = deriveWorkflowCardViewModel({
      status: 'in_progress',
      active: false,
      fallbackSettled: true,
      open: false,
      cardState: { open: false, phaseCollapsed: {}, agentOpen: {}, reasonOpen: false },
      phases: [{ agents: [{ state: 'running' }] }],
      liveElapsedMs: 0,
    });
    expect(vm.statusTone).toBe('neutral');
    expect(vm.showSweep).toBe(false);
  });

  it('keeps monotonic live elapsed ms while active and preserves lastLiveMs after settle', () => {
    const live = computeLiveElapsedMs({
      active: true,
      engineDurationMs: 2000,
      nowTick: 5000,
      runBaseMs: 1000,
      lastLiveMs: 0,
    });
    expect(live).toBe(4000);

    const settled = computeLiveElapsedMs({
      active: false,
      engineDurationMs: 2500,
      nowTick: 9000,
      runBaseMs: 1000,
      lastLiveMs: live,
    });
    expect(settled).toBe(4000);
  });
});
