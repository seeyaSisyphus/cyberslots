// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorktreeMergePrecheck, WorktreeMergePrecheckEntry } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { TopRails } from './Composer';

const WT = {
  branch: 'cs/task-1',
  entries: [
    {
      sourceRepo: 'C:\\proj',
      repoRoot: 'C:\\proj',
      branch: 'cs/task-1',
      path: 'C:\\wt\\task-1',
      managed: true,
      baseCommit: 'abc',
      baseBranch: 'main',
    },
  ],
};

const wtSession = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's-wt',
  engine: 'kimi',
  title: '隔离会话',
  cwd: 'C:\\wt\\task-1',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  worktree: WT,
  ...overrides,
});

const entry = (over: Partial<WorktreeMergePrecheckEntry> = {}): WorktreeMergePrecheckEntry => ({
  sourceRepo: 'C:\\proj',
  branch: 'cs/task-1',
  path: 'C:\\wt\\task-1',
  baseBranch: 'main',
  baseBranchFallback: false,
  baseMissing: false,
  branchSwitched: false,
  checkoutMissing: false,
  mergeInProgress: false,
  unresolvedFiles: [],
  dirtyFiles: [],
  commitsAhead: 2,
  baseMoved: false,
  behind: 0,
  conflictFiles: [],
  baseCheckedOutAt: 'C:\\proj',
  ...over,
});

const precheckOf = (entries: WorktreeMergePrecheckEntry[]): WorktreeMergePrecheck => ({
  entries,
  dirty: entries.some((e) => e.dirtyFiles.length > 0),
  mergeable: entries.some((e) => e.commitsAhead > 0 && !e.baseMissing && !e.branchSwitched && !e.checkoutMissing),
  nothingToMerge: entries.every((e) => e.commitsAhead === 0),
});

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(sessionId = 's-wt'): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <TopRails
        sessionId={sessionId}
        onEditGoal={() => {}}
        onEditItem={() => {}}
        onViewSelection={() => {}}
      />,
    );
  });
  await act(async () => {});
  return container;
}

const mockPrecheck = vi.fn();

beforeEach(() => {
  mockPrecheck.mockReset();
  useChatStore.setState({
    sessions: [wtSession()],
    activeSessionId: 's-wt',
    queues: {},
    goals: {},
    dismissedChanges: {},
  });
  window.cyberslots = {
    ...window.cyberslots,
    worktreeMergePrecheck: mockPrecheck,
    sessionChangesList: vi.fn().mockResolvedValue([]),
  };
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('TopRails 顺序：worktree 的 rail 永远在最顶上', () => {
  it('当存在合流条与等待发送队列时，WorktreeMergeBar 永远是容器中的第一个子元素', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 2 })]));
    useChatStore.setState({
      queues: {
        's-wt': [{ id: 'q1', text: 'queued item' }],
      },
    });

    const container = await mount();
    const railsContainer = container.querySelector('.rounded-t-xl');
    expect(railsContainer).not.toBeNull();
    const children = railsContainer!.children;
    expect(children.length).toBeGreaterThanOrEqual(2);

    // 第一个子节点必须是 WorktreeMergeBar
    expect(children[0]?.textContent).toContain('隔离区有 2 个提交待合流');
    // 第二个子节点是队列
    expect(children[1]?.textContent).toContain('等待发送');
  });
});
