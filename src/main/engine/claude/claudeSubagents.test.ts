import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { ClaudeSubagents } from './claudeSubagents';

function setup() {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'sess-1',
    engine: 'claude',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
  });
  const finishTurn = vi.fn();
  let lastActivityAt = 0;
  const subagents = new ClaudeSubagents({
    toolCards: kernel.toolCards,
    getSessionId: () => 'sess-1',
    getTurnId: () => 2,
    isDisposed: () => false,
    isTurnActive: () => true,
    hasInFlightForegroundWork: () => false,
    getLastActivityAt: () => lastActivityAt,
    getLastUsage: () => undefined,
    tryHandleMonitorNotification: () => false,
    cancelOpenMonitorCards: () => {},
    countAliveMonitors: () => 0,
    emitBackgroundStatus: (status) => events.push({ type: 'background.status', ...status }),
    finishTurn,
  });
  return { subagents, events, finishTurn, setLastActivityAt: (t: number) => { lastActivityAt = t; } };
}

describe('ClaudeSubagents', () => {
  it('sniffs background tasks, merges held usage, and settles subagent card on task_notification', () => {
    const { subagents, events } = setup();
    subagents.subagentCard('tu-1');
    subagents.sniffBackgroundToolUse('tu-1', 'Agent', { run_in_background: true }, 'Audit logs');
    expect(subagents.hasBackgroundPending()).toBe(true);

    subagents.asyncTaskIds.add('tu-1');
    subagents.taskIdToToolUse.set('task-1', 'tu-1');
    subagents.accumulateHeldResult({ inputTokens: 100, outputTokens: 20, apiCalls: 1 }, 500);

    subagents.handleTaskNotification({
      subtype: 'task_notification',
      taskId: 'task-1',
      status: 'completed',
      summary: 'Found 2 issues',
      totalTokens: 120,
      toolUses: 3,
      durationMs: 450,
    });
    const settled = events.find((e) => e.type === 'tool.upsert' && e.toolCallId === 'tu-1' && e.status === 'completed');
    expect(settled).toBeDefined();
    expect(subagents.closedSubagentToolUses.get('tu-1')?.stats).toEqual({
      totalTokens: 120,
      totalToolUseCount: 3,
      totalDurationMs: 450,
    });
    expect(subagents.bg.pending).toBe(1);

    const merged = subagents.mergeHeldUsage({ inputTokens: 10, outputTokens: 5, apiCalls: 1 }, 200);
    expect(merged.durationMs).toBe(700);
    expect(merged.usage?.apiCalls).toBe(2);
  });

  it('triggers agent settle fallback after silent idle window when turnHeld', () => {
    vi.useFakeTimers();
    try {
      const { subagents, finishTurn, setLastActivityAt } = setup();
      setLastActivityAt(Date.now());
      subagents.turnHeld = true;
      subagents.armAgentSettleFallback();
      vi.advanceTimersByTime(15_000);
      expect(finishTurn).toHaveBeenCalledWith('end_turn', undefined, undefined, undefined);
    } finally {
      vi.useRealTimers();
    }
  });
});
