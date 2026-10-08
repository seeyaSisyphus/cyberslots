import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearWorkflowCardState,
  getWorkflowCardState,
  isWorkflowAgentOpen,
  isWorkflowPhaseOpen,
  setWorkflowAgentOpen,
  setWorkflowCardOpen,
  setWorkflowPhaseCollapsed,
  subscribeWorkflowCardState,
  workflowCardKey,
} from './workflowCardState';

afterEach(() => clearWorkflowCardState());

describe('workflow card expansion state', () => {
  it('uses stable identities, preserves user choices when a later phase/agent appears, and defaults new keys', () => {
    const key = workflowCardKey('session-a', 'message-a');
    const sameMessageOtherSession = workflowCardKey('session-b', 'message-a');
    expect(key).not.toBe(sameMessageOtherSession);

    setWorkflowCardOpen(key, false);
    setWorkflowPhaseCollapsed(key, 'Review', true);
    setWorkflowAgentOpen(key, 'agent-17', true);

    expect(getWorkflowCardState(key).open).toBe(false);
    expect(isWorkflowPhaseOpen(key, 'Review')).toBe(false);
    expect(isWorkflowAgentOpen(key, 'agent-17')).toBe(true);
    expect(isWorkflowPhaseOpen(key, 'Build')).toBe(true);
    expect(isWorkflowAgentOpen(key, 'agent-18')).toBe(false);
    expect(getWorkflowCardState(sameMessageOtherSession).open).toBe(true);

    setWorkflowPhaseCollapsed(key, 'Build', true);
    setWorkflowAgentOpen(key, 'agent-18', true);
    expect(isWorkflowPhaseOpen(key, 'Review')).toBe(false);
    expect(isWorkflowPhaseOpen(key, 'Build')).toBe(false);
    expect(isWorkflowAgentOpen(key, 'agent-17')).toBe(true);
    expect(isWorkflowAgentOpen(key, 'agent-18')).toBe(true);
  });

  it('notifies only that card, keeps snapshot identity until change, and releases listeners on unsubscribe', () => {
    const keyA = workflowCardKey('session', 'a');
    const keyB = workflowCardKey('session', 'b');
    const onA = vi.fn();
    const onB = vi.fn();
    const snapshot = getWorkflowCardState(keyA);
    const unsubscribe = subscribeWorkflowCardState(keyA, onA);
    subscribeWorkflowCardState(keyB, onB);

    expect(getWorkflowCardState(keyA)).toBe(snapshot);
    setWorkflowCardOpen(keyA, true);
    expect(onA).not.toHaveBeenCalled();
    setWorkflowCardOpen(keyA, false);
    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).not.toHaveBeenCalled();
    expect(getWorkflowCardState(keyA)).not.toBe(snapshot);

    unsubscribe();
    setWorkflowPhaseCollapsed(keyA, 'Review', true);
    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).not.toHaveBeenCalled();
  });

  it('evicts the least recently touched card past the cap and restores defaults for the evicted key', () => {
    setWorkflowCardOpen(workflowCardKey('session', 'first'), false);
    for (let i = 0; i < 500; i++) setWorkflowCardOpen(workflowCardKey('session', `filler-${i}`), false);
    expect(getWorkflowCardState(workflowCardKey('session', 'first')).open).toBe(true);
    expect(getWorkflowCardState(workflowCardKey('session', 'filler-499')).open).toBe(false);
    expect(isWorkflowPhaseOpen(workflowCardKey('session', 'first'), 'new phase')).toBe(true);
  });
});
