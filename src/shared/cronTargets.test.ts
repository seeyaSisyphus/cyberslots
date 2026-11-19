import { describe, expect, it } from 'vitest';
import {
  computeRunningCronReconcileDiff,
  isSessionBoundToTask,
  splitBoundSessionIds,
  taskTargetIds,
} from './cronTargets';

describe('cronTargets', () => {
  it('merges sessionId and sessionIds preserving first target without duplicates', () => {
    expect(taskTargetIds({ sessionId: 's1', sessionIds: ['s1', 's2', '', 's3'] })).toEqual([
      's1',
      's2',
      's3',
    ]);
    expect(taskTargetIds({ sessionIds: ['s2'] })).toEqual(['s2']);
    expect(isSessionBoundToTask({ sessionId: 's1', sessionIds: ['s2', 's3'] }, 's2')).toBe(true);
    expect(isSessionBoundToTask({ sessionId: 's1', sessionIds: ['s2'] }, 's9')).toBe(false);
    expect(isSessionBoundToTask({ sessionId: 's1' }, undefined)).toBe(false);
  });

  it('splits canonical bound layout and computes running reconcile diff', () => {
    expect(splitBoundSessionIds(['a', 'b', 'a', 'c'])).toEqual({
      sessionId: 'a',
      sessionIds: ['b', 'c'],
    });
    expect(splitBoundSessionIds(['a'])).toEqual({
      sessionId: 'a',
      sessionIds: undefined,
    });
    expect(
      computeRunningCronReconcileDiff(
        { sessionId: 's1', sessionIds: ['s2'] },
        { sessionIds: ['s1', 's3', 's4'] },
        [
          { sessionId: 's1', status: 'done' },
          { sessionId: 's2', status: 'pending' },
          { sessionId: 's3', originSessionId: 's3', status: 'running' },
        ],
      ),
    ).toEqual({ added: 1, removed: 1 });
  });
});
