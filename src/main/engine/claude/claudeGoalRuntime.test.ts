import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, GoalInfo } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { ClaudeGoalRuntime } from './claudeGoalRuntime';

function setup(overrides?: { resuming?: boolean; hasActivity?: boolean }) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'sess-1',
    engine: 'claude',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
  });
  const sent: Array<Record<string, unknown>> = [];
  let interruptCount = 0;
  let cancelCleared = 0;
  const runtime = new ClaudeGoalRuntime(
    {
      emitFrame: (f) => kernel.applyIntent(f),
      emitGoalUpdate: (goal: GoalInfo | null) => events.push({ type: 'goal.update', goal: goal ? { ...goal } : null }),
      emitUsageUpdate: (used, size) => events.push({ type: 'usage.update', used, size }),
      hasChild: () => true,
      send: (obj) => {
        sent.push(obj);
        return true;
      },
      sendInterrupt: () => {
        interruptCount += 1;
      },
      captureSession: vi.fn(),
      getTurnId: () => 2,
      isDisposed: () => false,
      isPromptActive: () => false,
      getResetPendingOldSessionId: () => undefined,
      isResumingSpawn: () => overrides?.resuming ?? false,
      hasCurrentTurnActivity: () => overrides?.hasActivity ?? false,
      clearCancelRequested: () => {
        cancelCleared += 1;
      },
    },
    { effort: undefined, mode: 'default', plan: false },
  );
  return {
    runtime,
    events,
    sent,
    getInterrupts: () => interruptCount,
    getCancelCleared: () => cancelCleared,
  };
}

describe('ClaudeGoalRuntime', () => {
  it('reverts permission mode on rejection and handles resume get_context_usage', async () => {
    const { runtime, events, sent } = setup({ resuming: true });
    await runtime.setMode('yolo');
    const reqId = String(sent.find((m) => m.type === 'control_request')?.request_id ?? '');
    runtime.handleModeResponse(reqId, 'error', 'policy denied');
    expect(runtime.mode).toBe('default');
    expect(events.some((e) => e.type === 'system.notice' && e.text.includes('policy denied'))).toBe(true);

    runtime.pullContextUsageOnResume();
    const ctxReqId = String(sent.at(-1)?.request_id ?? '');
    runtime.handleContextUsageResponse(ctxReqId, 'success', undefined, { totalTokens: 12000, maxTokens: 200000 });
    expect(runtime.lastContextSize).toBe(200000);
    expect(events.at(-1)).toEqual({ type: 'usage.update', used: 12000, size: 200000 });
  });

  it('tracks active_goal authoritative snapshots, pause escalation, and delayed /goal clear', () => {
    const { runtime, events, sent, getInterrupts } = setup();
    runtime.handleActiveGoal({
      kind: 'active_goal',
      hasValue: true,
      valueKind: 'object',
      condition: 'fix bugs',
      iterations: 2,
      lastReason: 'tests failing',
    });
    expect(runtime.goal).toMatchObject({ objective: 'fix bugs', status: 'active', roundsStarted: 2 });

    void runtime.controlGoal('pause');
    expect(runtime.goal?.status).toBe('paused');
    runtime.handleGoalContinuationInit();
    runtime.handleGoalContinuationInit();
    runtime.handleGoalContinuationInit();
    expect(getInterrupts()).toBe(3);
    expect(runtime.goal).toBeNull();
    expect(runtime.goalEscalationClear).toBe(true);

    runtime.onTurnFinished(false, 'end_turn');
    expect(sent.at(-1)).toMatchObject({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: '/goal clear' }] },
    });
    expect(events.some((e) => e.type === 'goal.update' && e.goal === null)).toBe(true);
  });

  it('applies compact tokens and identifies zero-activity stale internal results', () => {
    const { runtime, events } = setup({ hasActivity: false });
    runtime.setContextWindow(100000);
    runtime.applyCompactTokens(4200);
    expect(runtime.lastApiInputTokens).toBe(4200);
    expect(events.at(-1)).toEqual({ type: 'usage.update', used: 4200, size: 100000 });

    runtime.staleInternalResults.push(Date.now());
    expect(runtime.isStaleInternalCommandResult({ isError: false, numTurns: 0, hasUsage: false })).toBe(true);
    expect(runtime.isStaleInternalCommandResult({ isError: false, numTurns: 1, hasUsage: true })).toBe(false);
  });

  it('correlates internal /effort via uuid + command_lifecycle and rejects intervening results', async () => {
    const { runtime, sent } = setup();
    const effortP = runtime.applyEffort('max');
    const req = sent.at(-1);
    const uuid = String(req?.uuid ?? '');
    expect(uuid).toBeTruthy();
    expect(runtime.internalCommandMeta).toEqual({ command: 'effort', uuid, state: 'sent' });

    // Intervening "No response requested." is rejected even before queued lifecycle arrives.
    expect(
      runtime.matchesPendingInternalCommandResult({
        isError: false,
        hasUsage: false,
        numTurns: 0,
        resultText: 'No response requested.',
      }),
    ).toBe(false);

    // Queued lifecycle blocks any non-matching result until started.
    expect(runtime.handleInternalCommandLifecycle({ commandUuid: uuid, state: 'queued' })).toBe(true);
    expect(
      runtime.matchesPendingInternalCommandResult({
        isError: false,
        hasUsage: false,
        numTurns: 0,
        resultText: '',
      }),
    ).toBe(false);
    // Different local_command is rejected.
    expect(
      runtime.matchesPendingInternalCommandResult({
        isError: false,
        hasUsage: false,
        numTurns: 0,
        localCommand: 'compact',
        resultText: '',
      }),
    ).toBe(false);

    // Matching local_command:'effort' after started resolves cleanly.
    expect(runtime.handleInternalCommandLifecycle({ commandUuid: uuid, state: 'started' })).toBe(true);
    const effortEv = {
      isError: false,
      hasUsage: false,
      numTurns: 0,
      localCommand: 'effort',
      resultText: 'Set effort level to max',
    };
    expect(runtime.matchesPendingInternalCommandResult(effortEv)).toBe(true);
    runtime.consumePendingInternalCommandResult(effortEv);
    await effortP;
    expect(runtime.internalCommandDone).toBeUndefined();
    expect(runtime.internalCommandMeta).toBeUndefined();
  });

  it('sanitizes initial effort so invalid values never enter spawn args', () => {
    const kernel = new TurnLifecycleKernel({
      sessionId: 'sess-2',
      engine: 'claude',
      emit: () => {},
      toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
    });
    const host = {
      emitFrame: (f: Parameters<typeof kernel.applyIntent>[0]) => kernel.applyIntent(f),
      emitGoalUpdate: () => {},
      emitUsageUpdate: () => {},
      hasChild: () => false,
      send: () => true,
      sendInterrupt: () => {},
      captureSession: () => {},
      getTurnId: () => 0,
      isDisposed: () => false,
      isPromptActive: () => false,
      getResetPendingOldSessionId: () => undefined,
      isResumingSpawn: () => false,
      hasCurrentTurnActivity: () => false,
      clearCancelRequested: () => {},
    };
    const invalid = new ClaudeGoalRuntime(host, { effort: 'ultra', mode: 'default', plan: false });
    expect(invalid.effort).toBeUndefined();
    expect(invalid.appliedEffort).toBeUndefined();

    const valid = new ClaudeGoalRuntime(host, { effort: ' max ', mode: 'default', plan: false });
    expect(valid.effort).toBe('max');
    expect(valid.appliedEffort).toBe('max');
  });
});
