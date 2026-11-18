import { describe, expect, it } from 'vitest';
import { mergeRemoteRuntimeView } from './remoteRuntimePatch';

interface MockRuntimeView {
  status: string;
  goal?: { objective: string } | null;
  retry?: { attempt: number } | null;
  towerSnapshot?: { inboxCount: number } | null;
  backgroundTasks?: { tasks: string[] } | null;
}

describe('mergeRemoteRuntimeView', () => {
  it('deletes null-encoded optional fields on partial merge while preserving goal: null', () => {
    const prev: MockRuntimeView = {
      status: 'running',
      goal: { objective: 'finish' },
      retry: { attempt: 1 },
      towerSnapshot: { inboxCount: 2 },
      backgroundTasks: { tasks: ['bg-1'] },
    };

    const next = mergeRemoteRuntimeView(
      prev,
      {
        retry: null,
        towerSnapshot: null,
        goal: null,
      },
      true,
    );

    expect(next.status).toBe('running');
    expect('retry' in next).toBe(false);
    expect('towerSnapshot' in next).toBe(false);
    expect('goal' in next).toBe(true);
    expect(next.goal).toBeNull();
    // Omitted field on partial push retains previous snapshot; explicit empty array still differs from undefined.
    expect(next.backgroundTasks).toEqual({ tasks: ['bg-1'] });
  });

  it('replaces whole view on partial=false while stripping non-goal null placeholders', () => {
    const prev: MockRuntimeView = {
      status: 'running',
      retry: { attempt: 2 },
      backgroundTasks: { tasks: ['stale'] },
    };

    const next = mergeRemoteRuntimeView(
      prev,
      { status: 'idle', goal: null, retry: null },
      false,
    );

    expect(next).toEqual({ status: 'idle', goal: null });
    expect('retry' in next).toBe(false);
    expect('backgroundTasks' in next).toBe(false);
  });
});
