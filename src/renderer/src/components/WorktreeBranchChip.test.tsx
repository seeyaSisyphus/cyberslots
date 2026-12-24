// @vitest-environment jsdom
/**
 * WorktreeBranchChip 待处理高亮测试（手机端头部徽标同口径）：
 * 1. 有待提交改动（dirty-only）→ 金色（text-accent）——汇总表没有 dirty，必须独立探测；
 * 2. 有提交待合流（ahead>0）→ 金色；
 * 3. 合并冲突中（MERGE_HEAD）→ 琥珀（text-warn）；
 * 4. 干净 → 中性（无高亮）；
 * 5. 回合收尾（busy → idle）自动重拉 precheck；
 * 6. 程序化提交（worktreeDirtyNonce 翻转）自动重拉。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorktreeMergePrecheck, WorktreeMergePrecheckEntry } from '@shared/ipc';
import type { SessionMeta, SessionWorktree } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { resetWorktreeMergePrecheckCacheForTest } from '../hooks/useWorktreeMergePrecheck';
import WorktreeBranchChip from './WorktreeBranchChip';
import WorktreeMergeBar, { useWorktreeMergeBarState } from './WorktreeMergeBar';

const WT: SessionWorktree = {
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
  commitsAhead: 0,
  baseMoved: false,
  behind: 0,
  conflictFiles: [],
  baseCheckedOutAt: 'C:\\proj',
  ...over,
});

const precheckOf = (entries: WorktreeMergePrecheckEntry[]): WorktreeMergePrecheck => ({
  entries,
  dirty: entries.some((e) => e.dirtyFiles.length > 0),
  mergeable: entries.some((e) => e.commitsAhead > 0),
  nothingToMerge: entries.every((e) => e.commitsAhead === 0),
});

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
const mockPrecheck = vi.fn();

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<WorktreeBranchChip sessionId="s-wt" worktree={WT} />);
  });
  await act(async () => {});
  return container;
}

const chipButton = (c: HTMLDivElement): HTMLButtonElement => c.querySelector('button[aria-label]')!;

beforeEach(() => {
  mockPrecheck.mockReset();
  resetWorktreeMergePrecheckCacheForTest();
  useChatStore.setState({ sessions: [wtSession()], worktreeDirtyNonce: 0 });
  window.cyberslots = {
    ...window.cyberslots,
    worktreeCurrentBranch: vi.fn(async () => 'cs/task-1'),
    worktreeMergePrecheck: mockPrecheck,
  };
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('WorktreeBranchChip 待处理高亮', () => {
  it('有待提交改动（dirty-only）→ 金色', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ dirtyFiles: ['a.ts'] })]));
    const c = await mount();
    expect(chipButton(c).className).toContain('text-accent');
    expect(chipButton(c).className).not.toContain('text-warn');
  });

  it('有提交待合流（ahead>0）→ 金色', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 2 })]));
    const c = await mount();
    expect(chipButton(c).className).toContain('text-accent');
  });

  it('合并冲突中 → 琥珀', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ mergeInProgress: true, commitsAhead: 2 })]));
    const c = await mount();
    expect(chipButton(c).className).toContain('text-warn');
  });

  it('干净 → 中性无高亮', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry()]));
    const c = await mount();
    expect(chipButton(c).className).not.toContain('text-accent');
    expect(chipButton(c).className).not.toContain('text-warn');
  });

  it('precheck 失败 → 中性兜底不炸', async () => {
    mockPrecheck.mockRejectedValue(new Error('ipc down'));
    const c = await mount();
    expect(chipButton(c).className).not.toContain('text-accent');
  });

  it('回合收尾（busy → idle）自动重拉 precheck', async () => {
    useChatStore.setState({ sessions: [wtSession({ status: 'running' })] });
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 1 })]));
    await mount();
    expect(mockPrecheck).toHaveBeenCalledTimes(1);

    await act(async () => {
      useChatStore.setState({ sessions: [wtSession({ status: 'idle' })] });
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
  });

  it('程序化提交（nonce 翻转）自动重拉 precheck', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 1 })]));
    await mount();
    expect(mockPrecheck).toHaveBeenCalledTimes(1);

    await act(async () => {
      useChatStore.setState({ worktreeDirtyNonce: 1 });
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
  });

  it('与 WorktreeMergeBar 同会话共挂时：挂载、busy→idle 与 nonce 翻转均只发 1 次 IPC', async () => {
    function Both(): JSX.Element {
      const bar = useWorktreeMergeBarState('s-wt');
      return (
        <>
          <WorktreeBranchChip sessionId="s-wt" worktree={WT} />
          {bar ? <WorktreeMergeBar sessionId="s-wt" state={bar} /> : null}
        </>
      );
    }

    useChatStore.setState({ sessions: [wtSession({ status: 'running' })], worktreeDirtyNonce: 0 });
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 2 })]));
    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<Both />);
    });
    await act(async () => {});
    expect(mockPrecheck).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('隔离区有 2 个提交待合流');
    expect(chipButton(container).className).toContain('text-accent');

    await act(async () => {
      useChatStore.setState({ sessions: [wtSession({ status: 'idle' })] });
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);

    await act(async () => {
      useChatStore.setState({ worktreeDirtyNonce: 1 });
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(3);
  });

  it('刷新失败后忽略陈旧缓存数据，待处理/冲突高亮回退中性', async () => {
    mockPrecheck
      .mockResolvedValueOnce(precheckOf([entry({ mergeInProgress: true, commitsAhead: 2 })]))
      .mockRejectedValueOnce(new Error('ipc down'));

    const c = await mount();
    expect(chipButton(c).className).toContain('text-warn');

    await act(async () => {
      useChatStore.setState({ worktreeDirtyNonce: 1 });
    });
    expect(chipButton(c).className).not.toContain('text-warn');
    expect(chipButton(c).className).not.toContain('text-accent');
  });
});
