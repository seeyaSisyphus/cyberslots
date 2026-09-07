// @vitest-environment jsdom
/**
 * WorktreeMergePanel 契约测试（git 是唯一状态机，面板按 precheck 数据驱动）：
 * 1. 可合流无冲突：摘要行「N 个提交 → base」+ [合并回 main] → apply readyToFinalize
 *    直通 finalize（cleanup/returnToSource 同真）→ 成功态（✓ + 新基线 tip 短哈希 +
 *    「已回到主目录」文案）；
 * 2. 预演有冲突：[让 AI 解决冲突并合并] → apply conflicted → 冲突解决 prompt 作为
 *    普通用户消息发到本会话（sendPromptTo）→ dispatch 成功即关面板（回对话流看
 *    AI 工作，MergeBar busy 态接管反馈）；dispatch 同步段失败（已归档）→ 留在面板
 *    显示错误；
 * 3. 非末引用（fork/换引擎分支共享检出）+ nothingToMerge：清理按钮禁用（cleanup
 *    会被主进程拒，渲染层提前禁用）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  WorktreeMergeApplyResult,
  WorktreeMergeFinalizeResult,
  WorktreeMergePrecheck,
  WorktreeMergePrecheckEntry,
} from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import WorktreeMergePanel from './WorktreeMergePanel';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<WorktreeMergePanel />);
  });
  // 打开即 precheck 的 IPC promise 链在同一 act 作用域内 flush 掉，避免 act 警告。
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

function findButton(container: HTMLDivElement, text: string): HTMLButtonElement {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  if (!btn) throw new Error(`button not found: ${text}\nbody: ${document.body.textContent}`);
  return btn as HTMLButtonElement;
}

const mockPrecheck = vi.fn();
const mockApply = vi.fn();
const mockAbort = vi.fn();
const mockFinalize = vi.fn();
const mockSend = vi.fn(async (_sessionId: string, _text: string) => {});

beforeEach(() => {
  mockPrecheck.mockReset();
  mockApply.mockReset();
  mockAbort.mockReset();
  mockFinalize.mockReset();
  mockSend.mockClear();
  useChatStore.setState({
    sessions: [wtSession()],
    activeSessionId: 's-wt',
    worktreeMergeSessionId: 's-wt',
    sendPromptTo: mockSend,
  });
  window.cyberslots = {
    ...window.cyberslots,
    worktreeMergePrecheck: mockPrecheck,
    worktreeMergeApply: mockApply,
    worktreeMergeAbort: mockAbort,
    worktreeMergeFinalize: mockFinalize,
  };
});

afterEach(async () => {
  useChatStore.setState({ worktreeMergeSessionId: null });
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('WorktreeMergePanel', () => {
  it('无冲突可合流：合并按钮直通 finalize 并展示成功态', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry()]));
    mockApply.mockResolvedValue({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'ready' }],
      conflicted: false,
      readyToFinalize: true,
    } satisfies WorktreeMergeApplyResult);
    mockFinalize.mockResolvedValue({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'done', baseTip: 'deadbeefcafe' }],
      ok: true,
      returned: true,
    } satisfies WorktreeMergeFinalizeResult);

    await mount();
    expect(document.body.textContent).toContain('2 个提交 → main');

    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '合并回 main').click();
    });

    expect(mockApply).toHaveBeenCalledWith('s-wt');
    expect(mockFinalize).toHaveBeenCalledWith({ sessionId: 's-wt', cleanup: true, returnToSource: true });
    expect(document.body.textContent).toContain('deadbeef');
    expect(document.body.textContent).toContain('已合并回源仓库');
  });

  it('预演有冲突：AI 解决入口派发冲突 prompt 后即关面板', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ baseMoved: true, behind: 3, conflictFiles: ['src/a.ts'] })]));
    mockApply.mockResolvedValue({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'conflicted', conflictFiles: ['src/a.ts'] }],
      conflicted: true,
      readyToFinalize: false,
    } satisfies WorktreeMergeApplyResult);

    await mount();
    expect(document.body.textContent).toContain('基线已前进 3 个提交');

    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '让 AI 解决冲突并合并').click();
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    const [sid, text] = mockSend.mock.calls[0]!;
    expect(sid).toBe('s-wt');
    expect(text).toContain('src/a.ts');
    expect(text).toContain('git commit --no-edit');
    expect(text).toContain('main');
    // dispatch 成功即关面板：反馈移交对话内 MergeBar 的 busy 态。
    expect(useChatStore.getState().worktreeMergeSessionId).toBeNull();
  });

  it('dispatch 同步段失败（已归档）：留在面板内显示错误', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ baseMoved: true, behind: 1, conflictFiles: ['src/a.ts'] })]));
    mockApply.mockResolvedValue({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'conflicted', conflictFiles: ['src/a.ts'] }],
      conflicted: true,
      readyToFinalize: false,
    } satisfies WorktreeMergeApplyResult);
    // sendPromptTo 同步段抛错 = promise 创建时已 rejected（如会话已归档）。
    mockSend.mockRejectedValueOnce(new Error('已归档不能继续输入'));

    await mount();
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '让 AI 解决冲突并合并').click();
    });

    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().worktreeMergeSessionId).toBe('s-wt');
    expect(document.body.textContent).toContain('已归档不能继续输入');
  });

  it('非末引用 + 无新增提交：清理按钮禁用', async () => {
    useChatStore.setState({
      sessions: [
        wtSession(),
        wtSession({ id: 's-fork', title: 'fork 分支' }), // 同 path 共享检出
      ],
    });
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 0, conflictFiles: null })]));

    await mount();
    expect(document.body.textContent).toContain('分支无新增提交');
    expect(findButton(document.body as unknown as HTMLDivElement, '清理隔离区并回到主目录').disabled).toBe(true);
    expect(mockFinalize).not.toHaveBeenCalled();
  });
});
