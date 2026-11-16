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
      ingest: (f) => kernel.ingest(f),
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
    runtime.handleModeResponse(reqId, { subtype: 'error', error: 'policy denied' });
    expect(runtime.mode).toBe('default');
    expect(events.some((e) => e.type === 'system.notice' && e.text.includes('policy denied'))).toBe(true);

    runtime.pullContextUsageOnResume();
    const ctxReqId = String(sent.at(-1)?.request_id ?? '');
    runtime.handleContextUsageResponse(ctxReqId, {
      subtype: 'success',
      response: { totalTokens: 12000, maxTokens: 200000 },
    });
    expect(runtime.lastContextSize).toBe(200000);
    expect(events.at(-1)).toEqual({ type: 'usage.update', used: 12000, size: 200000 });
  });

  it('tracks active_goal authoritative snapshots, pause escalation, and delayed /goal clear', () => {
    const { runtime, events, sent, getInterrupts } = setup();
    runtime.handleActiveGoal({
      type: 'active_goal',
      value: { condition: 'fix bugs', iterations: 2, last_reason: 'tests failing' },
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
    expect(runtime.isStaleInternalCommandResult({ type: 'result', num_turns: 0, usage: { input_tokens: 0, output_tokens: 0 } })).toBe(true);
    expect(runtime.isStaleInternalCommandResult({ type: 'result', num_turns: 1, usage: { input_tokens: 5 } })).toBe(false);
  });
});
