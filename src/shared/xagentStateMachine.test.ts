import { describe, expect, it } from 'vitest';
import {
  canResumeXAgentTask,
  checkCanSendToXAgentTask,
  isXAgentActiveStatus,
  isXAgentTerminalStatus,
  mapTurnStopReasonToXAgentStatus,
  transitionXAgentStatus,
} from './xagentStateMachine';

describe('xagentStateMachine', () => {
  it('enforces valid lifecycle DAG and rejects exits from terminal states', () => {
    expect(transitionXAgentStatus('spawning', 'running')).toBe('running');
    expect(transitionXAgentStatus('running', 'awaiting_approval')).toBe('awaiting_approval');
    expect(transitionXAgentStatus('awaiting_approval', 'running')).toBe('running');
    expect(transitionXAgentStatus('running', 'completed')).toBe('completed');
    expect(() => transitionXAgentStatus('completed', 'running')).toThrow();
    expect(() => transitionXAgentStatus('failed', 'completed')).toThrow();
    expect(isXAgentTerminalStatus('timed_out')).toBe(true);
    expect(isXAgentActiveStatus('awaiting_approval')).toBe(true);
  });

  it('allows resume only for restart interruptions with a child or prompt checkpoint', () => {
    const interrupted = {
      status: 'failed',
      closeReason: 'failed',
      interruptedByRestart: true,
      childSessionId: 'child-1',
    } as const;
    expect(canResumeXAgentTask(interrupted)).toBe(true);
    expect(canResumeXAgentTask({ ...interrupted, childSessionId: undefined })).toBe(false);
    expect(canResumeXAgentTask({ ...interrupted, childSessionId: undefined, initialPrompt: 'task' })).toBe(true);
    expect(canResumeXAgentTask({ ...interrupted, interruptedByRestart: undefined })).toBe(false);
    expect(canResumeXAgentTask({ ...interrupted, parentClosedAt: 1 })).toBe(false);
    expect(canResumeXAgentTask({ ...interrupted, supersededByTaskId: 'xa-new' })).toBe(false);
    expect(canResumeXAgentTask({ ...interrupted, status: 'cancelled', closeReason: 'cancelled' })).toBe(false);
    expect(canResumeXAgentTask({ ...interrupted, status: 'completed', closeReason: 'normal' })).toBe(false);
  });

  it('maps turn stop reasons and send preconditions deterministically', () => {
    expect(mapTurnStopReasonToXAgentStatus('end_turn')).toEqual({ status: 'completed', closeReason: 'normal' });
    expect(mapTurnStopReasonToXAgentStatus('error')).toEqual({ status: 'failed', closeReason: 'failed' });
    expect(mapTurnStopReasonToXAgentStatus('cancelled')).toEqual({ status: 'cancelled', closeReason: 'cancelled' });
    expect(mapTurnStopReasonToXAgentStatus('end_turn', { timedOut: true })).toEqual({ status: 'timed_out', closeReason: 'timed_out' });
    expect(mapTurnStopReasonToXAgentStatus('end_turn', { parentClosed: true })).toEqual({ status: 'cancelled', closeReason: 'parent_closed' });

    expect(checkCanSendToXAgentTask('running')).toEqual({ ok: true });
    expect(checkCanSendToXAgentTask('spawning')).toMatchObject({ ok: false, code: 'task_spawning' });
    expect(checkCanSendToXAgentTask('awaiting_approval')).toMatchObject({ ok: false, code: 'task_awaiting_approval' });
    expect(checkCanSendToXAgentTask('completed')).toMatchObject({ ok: false, code: 'task_terminal' });
  });
});
