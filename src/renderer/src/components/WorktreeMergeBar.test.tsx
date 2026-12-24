// @vitest-environment jsdom
/**
 * WorktreeMergeBar 可见性推导测试（对话内合流条，precheck 数据驱动）：
 * 1. commitsAhead 合计 > 0 → 中性态「隔离区有 N 个提交待合流」+ 右侧合并钮；
 * 2. 任一条目 mergeInProgress → 琥珀态「冲突解决中…」；
 * 3. 两者都不满足 / precheck 失败 / 非 worktree 会话 → 不渲染；
 * 4. 会话 busy → 图标恒为 GitMerge，文案恒为合流状态（不再用「AI 正在处理…」顶替）；
 * 5. 点击条（含右侧钮）→ openWorktreeMerge(sessionId)；
 * 6. 回合收尾（busy → idle）自动重拉 precheck。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorktreeMergePrecheck, WorktreeMergePrecheckEntry } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { resetWorktreeMergePrecheckCacheForTest } from '../hooks/useWorktreeMergePrecheck';
import WorktreeMergeBar, { useWorktreeMergeBarState } from './WorktreeMergeBar';

/** TopRails 同款接法：hook 供状态（可见性判定），组件纯呈现。 */
function Harness({ sessionId }: { sessionId: string }): JSX.Element | null {
  const state = useWorktreeMergeBarState(sessionId);
  return state ? <WorktreeMergeBar sessionId={sessionId} state={state} /> : null;
}

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(sessionId = 's-wt'): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<Harness sessionId={sessionId} />);
  });
  // precheck 的 IPC promise 链在同一 act 作用域内 flush 掉，避免 act 警告。
  await act(async () => {});
  return container;
}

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

const mockPrecheck = vi.fn();

beforeEach(() => {
  mockPrecheck.mockReset();
  resetWorktreeMergePrecheckCacheForTest();
  useChatStore.setState({
    sessions: [wtSession()],
    activeSessionId: 's-wt',
    worktreeMergeSessionId: null,
    worktreeDirtyNonce: 0,
  });
  window.cyberslots = {
    ...window.cyberslots,
    worktreeMergePrecheck: mockPrecheck,
  };
});

afterEach(async () => {
  useChatStore.setState({ worktreeMergeSessionId: null });
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('WorktreeMergeBar', () => {
  it('有待合流提交：中性态文案 + 右侧合并钮，点击开合流面板', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 3 })]));
    const container = await mount();
    expect(container.textContent).toContain('隔离区有 3 个提交待合流');
    const mergeBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '合并回主分支');
    expect(mergeBtn).toBeTruthy();
    expect(container.querySelector('.text-warn')).toBeNull();

    await act(async () => {
      mergeBtn!.click();
    });
    expect(useChatStore.getState().worktreeMergeSessionId).toBe('s-wt');
  });

  it('合并进行中：琥珀态「冲突解决中…」优先于提交计数', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ mergeInProgress: true, commitsAhead: 2 })]));
    const container = await mount();
    expect(container.textContent).toContain('冲突解决中…');
    expect(container.textContent).not.toContain('待合流');
    expect(container.querySelector('.text-warn')).toBeTruthy();
  });

  it('无待合流提交且无进行中合并：不渲染', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 0 })]));
    const container = await mount();
    expect(container.innerHTML).toBe('');
  });

  it('precheck 失败：静默不渲染', async () => {
    mockPrecheck.mockRejectedValue(new Error('ipc down'));
    const container = await mount();
    expect(container.innerHTML).toBe('');
  });

  it('非 worktree 会话：不渲染（且不发 precheck）', async () => {
    useChatStore.setState({ sessions: [wtSession({ worktree: undefined })] });
    const container = await mount();
    expect(container.innerHTML).toBe('');
    expect(mockPrecheck).not.toHaveBeenCalled();
  });

  it('会话 busy：图标恒为 GitMerge，文案恒为合流状态（不用「AI 正在处理…」顶替）', async () => {
    useChatStore.setState({ sessions: [wtSession({ status: 'running' })] });
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 2 })]));
    const container = await mount();
    expect(container.querySelector('.brand-spinner, svg')).not.toBeNull();
    expect(container.textContent).not.toContain('AI 正在处理');
    expect(container.textContent).toContain('隔离区有 2 个提交待合流');
  });

  it('回合收尾（busy → idle）自动重拉 precheck；idle → running 不重拉', async () => {
    useChatStore.setState({ sessions: [wtSession({ status: 'running' })] });
    mockPrecheck.mockResolvedValue(precheckOf([entry()]));
    await mount();
    expect(mockPrecheck).toHaveBeenCalledTimes(1);

    await act(async () => {
      useChatStore.setState({ sessions: [wtSession({ status: 'idle' })] });
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);

    await act(async () => {
      useChatStore.setState({ sessions: [wtSession({ status: 'running' })] });
    });
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
  });

  it('后续刷新失败时忽略陈旧缓存数据并隐藏合流条', async () => {
    useChatStore.setState({ sessions: [wtSession({ status: 'running' })] });
    mockPrecheck
      .mockResolvedValueOnce(precheckOf([entry({ commitsAhead: 2 })]))
      .mockRejectedValueOnce(new Error('ipc down'));

    const container = await mount();
    expect(container.textContent).toContain('隔离区有 2 个提交待合流');

    await act(async () => {
      useChatStore.setState({ sessions: [wtSession({ status: 'idle' })] });
    });
    expect(container.innerHTML).toBe('');
  });
});
