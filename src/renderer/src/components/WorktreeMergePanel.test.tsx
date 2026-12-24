// @vitest-environment jsdom
/**
 * WorktreeMergePanel 契约测试（git 是唯一状态机，面板按 precheck 数据驱动）：
 * 1. 可合流无冲突：摘要行「N 个提交 → base」+ [合并回 main] → apply readyToFinalize
 *    直通 finalize（cleanup/returnToSource 同真）→ 成功态（✓ + 新基线 tip 短哈希 +
 *    「已回到主目录」文案）；成功态定格 600ms 后自动关闭面板并由全局 Toast 承接结果
 *    （与移动端同口径，不需要二次点击「完成」）；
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
import { useToastStore } from '../store/toastStore';
import {
  refreshWorktreeMergePrecheck,
  resetWorktreeMergePrecheckCacheForTest,
  worktreeMergePrecheckQuery,
} from '../hooks/useWorktreeMergePrecheck';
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
const mockMergeDispatch = vi.fn();
const mockSend = vi.fn(async (_sessionId: string, _text: string) => {});

beforeEach(() => {
  mockPrecheck.mockReset();
  resetWorktreeMergePrecheckCacheForTest();
  mockApply.mockReset();
  mockAbort.mockReset();
  mockFinalize.mockReset();
  mockMergeDispatch.mockReset();
  mockMergeDispatch.mockResolvedValue({ delivered: true });
  mockSend.mockClear();
  useChatStore.setState({
    sessions: [wtSession()],
    activeSessionId: 's-wt',
    worktreeMergeSessionId: 's-wt',
    worktreeMergeActionError: {},
    worktreeDirtyNonce: 0,
    sendPromptTo: mockSend,
  });
  window.cyberslots = {
    ...window.cyberslots,
    worktreeMergePrecheck: mockPrecheck,
    worktreeMergeApply: mockApply,
    worktreeMergeAbort: mockAbort,
    worktreeMergeFinalize: mockFinalize,
    worktreeMergeDispatch: mockMergeDispatch,
  };
});

afterEach(async () => {
  useChatStore.setState({ worktreeMergeSessionId: null });
  useToastStore.getState().dismiss();
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('WorktreeMergePanel', () => {
  it('dirty 文件很多：清单容器内可滚动且全量渲染（不再截断成 … +N）', async () => {
    const files = Array.from(
      { length: 34 },
      (_, i) => `src/file-${String(i + 1).padStart(2, '0')}.ts`,
    );
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 0, dirtyFiles: files })]));
    await mount();

    const list = document.querySelector('[data-testid="worktree-file-list"]');
    expect(list).not.toBeNull();
    expect(list!.className).toContain('overflow-y-auto');
    expect(document.body.textContent).toContain('file-21.ts');
    expect(document.body.textContent).toContain('file-34.ts');
    expect(document.body.textContent).not.toContain('… +');
  });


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

  it('合流成功：定格 600ms 后自动关闭面板，结果文案改由全局 Toast 承接（不再要求二次点「完成」）', async () => {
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
    // 只接管合流后的定格倒计时（IPC 的 Promise 链仍走真实微任务）。
    vi.useFakeTimers();
    try {
      await act(async () => {
        findButton(document.body as unknown as HTMLDivElement, '合并回 main').click();
      });

      // 定格期内：成功态仍可见，面板尚未关闭。
      expect(document.body.textContent).toContain('deadbeef');
      expect(useChatStore.getState().worktreeMergeSessionId).toBe('s-wt');

      await act(async () => {
        vi.advanceTimersByTime(600);
      });

      expect(useChatStore.getState().worktreeMergeSessionId).toBeNull();
      const toast = useToastStore.getState().active;
      expect(toast?.kind).toBe('success');
      expect(toast?.message).toContain('已合并回源仓库');
    } finally {
      vi.useRealTimers();
    }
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

    expect(mockMergeDispatch).toHaveBeenCalledTimes(1);
    expect(mockMergeDispatch).toHaveBeenCalledWith({ sessionId: 's-wt', kind: 'conflict' });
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
    // worktreeMergeDispatch 同步段抛错 = 如会话已归档，留在面板内显示错误。
    mockMergeDispatch.mockRejectedValueOnce(new Error('已归档不能继续输入'));

    await mount();
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '让 AI 解决冲突并合并').click();
    });

    expect(mockMergeDispatch).toHaveBeenCalledTimes(1);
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

  it('dirty 态双路径：标题默认空（立即提交禁用）→ 带入对话标题 → 立即提交走程序化 IPC 并重拉', async () => {
    const mockQuickCommit = vi.fn(async () => ({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'done' as const, hash: 'abc1234' }],
      ok: true,
    }));
    window.cyberslots = { ...window.cyberslots, worktreeQuickCommit: mockQuickCommit };
    // 脏仓 precheck；提交后重拉返回干净态
    mockPrecheck
      .mockResolvedValueOnce(precheckOf([entry({ dirtyFiles: ['a.ts'], commitsAhead: 0 })]))
      .mockResolvedValue(precheckOf([entry({ commitsAhead: 1 })]));

    await mount();
    const quickBtn = findButton(document.body as unknown as HTMLDivElement, '立即提交');
    expect(quickBtn.disabled).toBe(true); // 空标题禁用

    const input = document.body.querySelector('input')!;
    expect(input.placeholder).toContain('提交标题');
    // 带入对话标题
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '带入对话标题').click();
    });
    expect((document.body.querySelector('input') as HTMLInputElement).value).toBe('隔离会话');

    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '立即提交').click();
    });
    expect(mockQuickCommit).toHaveBeenCalledWith({ sessionId: 's-wt', title: '隔离会话' });
    // 成功后输入框清空 + 重拉 precheck（第二次返回干净态 → 转 merge 视图）
    expect((document.body.querySelector('input') as HTMLInputElement | null)?.value ?? '').toBe('');
    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    // 完成反馈横幅（标题 + 短哈希）+ 视图流转后提交钮消失（不可重复提交）
    expect(document.body.textContent).toContain('已提交「隔离会话」');
    expect(document.body.textContent).toContain('abc1234');
    expect(document.body.textContent).toContain('合并回');
    expect([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('立即提交'))).toBeUndefined();
    expect(mockSend).not.toHaveBeenCalled(); // 程序化路径不经引擎
    expect(mockMergeDispatch).not.toHaveBeenCalled();
  });

  it('dirty 立即提交零产出（noop）：显式中性提示，不再只有按钮置灰', async () => {
    const mockQuickCommit = vi.fn(async () => ({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'noop' as const }],
      ok: true,
    }));
    window.cyberslots = { ...window.cyberslots, worktreeQuickCommit: mockQuickCommit };
    // 重拉仍是脏态（打开面板时的脏是陈旧数据）→ 视图不流转，noop 横幅是唯一反馈
    mockPrecheck.mockResolvedValue(precheckOf([entry({ dirtyFiles: ['a.ts'], commitsAhead: 0 })]));

    await mount();
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '带入对话标题').click();
    });
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '立即提交').click();
    });

    expect(mockQuickCommit).toHaveBeenCalledWith({ sessionId: 's-wt', title: '隔离会话' });
    expect(document.body.textContent).toContain('没有需要提交的改动');
    expect(document.body.textContent).not.toContain('已提交「');
    expect((document.body.querySelector('input') as HTMLInputElement | null)?.value ?? '').toBe('');
  });

  it('apply 行级冲突失败上常驻卡：precheck 成功不清卡（闪失根治），机器前缀剥成徽标，「知道了」可清', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry()]));
    mockApply.mockResolvedValue({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'error', error: 'WORKTREE_MERGE_FAILED: 源目录的未提交改动与本次合流在同一文件行级冲突，合流未执行、一切已恢复原状。请在源目录提交或 stash 这些改动后重试：\nsrc/main/config/settings.ts\nsrc/shared/types.ts' }],
      conflicted: false,
      readyToFinalize: false,
    } satisfies WorktreeMergeApplyResult);

    await mount();
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '合并回 main').click();
    });

    // 失败后 precheck 已重跑成功（旧实现「闪失」的触发条件），常驻卡仍在
    expect(mockPrecheck.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(document.body.textContent).toContain('上次合流动作未执行');
    expect(document.body.textContent).toContain('源目录的未提交改动与本次合流在同一文件行级冲突');
    expect(document.body.textContent).not.toContain('WORKTREE_MERGE_FAILED:');
    expect(useChatStore.getState().worktreeMergeActionError['s-wt']?.msg).toContain('行级冲突');

    // 文件清单**逐行渲染**（不再被 HTML 折叠成一行 + break-all 从中间截断）
    const list = document.querySelector('[data-testid="worktree-file-list"]');
    expect(list).not.toBeNull();
    expect(list!.querySelectorAll('div').length).toBe(2);
    expect(list!.textContent).toContain('src/main/config/settings.ts');
    expect(list!.textContent).toContain('src/shared/types.ts');

    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '知道了').click();
    });
    expect(document.body.textContent).not.toContain('上次合流动作未执行');
    expect(useChatStore.getState().worktreeMergeActionError['s-wt']).toBeUndefined();
  });

  it('面板重开常驻卡仍在（store 键控恢复），「重试」清卡并重新预检', async () => {
    useChatStore.getState().setWorktreeMergeActionError('s-wt', 'WORKTREE_MERGE_FAILED: 上次失败的现场记录');
    mockPrecheck.mockResolvedValue(precheckOf([entry()]));

    await mount();
    expect(document.body.textContent).toContain('上次合流动作未执行');
    expect(document.body.textContent).toContain('上次失败的现场记录');

    const before = mockPrecheck.mock.calls.length;
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '重试').click();
    });
    expect(document.body.textContent).not.toContain('上次合流动作未执行');
    expect(mockPrecheck.mock.calls.length).toBeGreaterThan(before);
  });

  it('提交成功但合流被源目录脏重叠阻断（blocked 视图）：成功横幅仍展示', async () => {
    const mockQuickCommit = vi.fn(async () => ({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'done' as const, hash: 'abc1234' }],
      ok: true,
    }));
    window.cyberslots = { ...window.cyberslots, worktreeQuickCommit: mockQuickCommit };
    mockPrecheck
      .mockResolvedValueOnce(precheckOf([entry({ dirtyFiles: ['a.ts'], commitsAhead: 0 })]))
      .mockResolvedValue(precheckOf([entry({ commitsAhead: 1, baseDirtyFiles: ['a.ts'] })]));

    await mount();
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '带入对话标题').click();
    });
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '立即提交').click();
    });

    expect(document.body.textContent).toContain('已提交「隔离会话」');
    expect(document.body.textContent).toContain('abc1234');
  });

  it('纯修改型源目录脏重叠（baseAutoStashFiles）：如实披露且视图不阻断（merge 态可发起）', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ commitsAhead: 2, baseAutoStashFiles: ['a.ts', 'b.ts'] })]));
    await mount();

    // 披露文案 + 文件清单呈现；不进 blocked 视图，主按钮可发起合流。
    expect(document.body.textContent).toContain('自动临时收起');
    expect(document.body.textContent).toContain('a.ts');
    expect(document.body.textContent).toContain('b.ts');
    expect(document.body.textContent).not.toContain('请先在源目录提交或 stash');
    expect(findButton(document.body as unknown as HTMLDivElement, '合并回 main').disabled).toBe(false);
  });

  it('dirty 提交标题输入框一键清空：hover 或 focus 且有内容时浮现，点击清空并保留 focus', async () => {
    mockPrecheck.mockResolvedValue(precheckOf([entry({ dirtyFiles: ['a.ts'], commitsAhead: 0 })]));
    await mount();

    const input = document.body.querySelector('input')!;
    const inputWrapper = input.parentElement!;
    // 初始标题为空：无清空按钮
    expect(document.body.querySelector('button[aria-label="清空标题"]')).toBeNull();

    // 填入标题
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '带入对话标题').click();
    });
    expect(input.value).toBe('隔离会话');

    // 初始状态下（无 hover 且无 focus）：清空按钮不展示
    expect(document.body.querySelector('button[aria-label="清空标题"]')).toBeNull();

    // 鼠标悬停进入输入框容器：清空按钮浮现
    await act(async () => {
      inputWrapper.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
      inputWrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
    });
    expect(document.body.querySelector('button[aria-label="清空标题"]')).not.toBeNull();

    // 鼠标移出：清空按钮隐退
    await act(async () => {
      inputWrapper.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
    });
    expect(document.body.querySelector('button[aria-label="清空标题"]')).toBeNull();
    // 输入框获得 focus：清空按钮浮现
    await act(async () => {
      input.focus();
    });
    const clearBtn = document.body.querySelector('button[aria-label="清空标题"]') as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();

    // 点击清空按钮：标题清空且按钮隐退
    await act(async () => {
      clearBtn.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      clearBtn.click();
    });
    expect(input.value).toBe('');
    expect(document.body.querySelector('button[aria-label="清空标题"]')).toBeNull();
  });

  it('returnTrimsContext：仅勾选回主目录且为真时显示静默副文案，取消勾选即隐藏', async () => {
    mockPrecheck.mockResolvedValue({ ...precheckOf([entry()]), returnTrimsContext: true });
    await mount();
    expect(document.body.textContent).toContain('回到主目录需重建引擎会话并精简早期工具输出');

    const checkbox = document.body.querySelector('button[role="checkbox"]') as HTMLButtonElement;
    await act(async () => {
      checkbox.click();
    });
    expect(document.body.textContent).not.toContain('回到主目录需重建引擎会话并精简早期工具输出');
  });

  it('nothing 清理回主目录路径同样展示 returnTrimsContext 提示', async () => {
    mockPrecheck.mockResolvedValue({
      ...precheckOf([entry({ commitsAhead: 0 })]),
      mergeable: false,
      nothingToMerge: true,
      returnTrimsContext: true,
    });
    await mount();
    expect(document.body.textContent).toContain('回到主目录需重建引擎会话并精简早期工具输出');
  });

  it('重开面板立即显示上次共享缓存快照，后台强制刷新完成后无缝更新', async () => {
    worktreeMergePrecheckQuery.seed('s-wt', precheckOf([entry({ commitsAhead: 4 })]));
    let resolveFresh!: (v: WorktreeMergePrecheck) => void;
    mockPrecheck.mockReturnValueOnce(new Promise<WorktreeMergePrecheck>((r) => { resolveFresh = r; }));

    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<WorktreeMergePanel />);
    });

    expect(document.body.textContent).toContain('4 个提交 → main');
    expect(findButton(container, '合并回 main').disabled).toBe(true);

    await act(async () => {
      resolveFresh(precheckOf([entry({ commitsAhead: 7 })]));
    });
    expect(document.body.textContent).toContain('7 个提交 → main');
    expect(findButton(container, '合并回 main').disabled).toBe(false);
  });

  it('写操作后 invalidate 作废写前在途请求，迟到的脏快照不会覆盖提交后结果', async () => {
    const mockQuickCommit = vi.fn(async () => ({
      entries: [{ sourceRepo: 'C:\\proj', branch: 'cs/task-1', status: 'done' as const, hash: 'abc1234' }],
      ok: true,
    }));
    window.cyberslots = { ...window.cyberslots, worktreeQuickCommit: mockQuickCommit };

    let resolvePreWrite!: (v: WorktreeMergePrecheck) => void;
    mockPrecheck
      .mockResolvedValueOnce(precheckOf([entry({ dirtyFiles: ['a.ts'], commitsAhead: 0 })]))
      .mockReturnValueOnce(new Promise<WorktreeMergePrecheck>((r) => { resolvePreWrite = r; }))
      .mockResolvedValueOnce(precheckOf([entry({ commitsAhead: 1 })]));

    await mount();
    // 模拟提交前已发出但未返回的在途预检请求
    const stalePromise = refreshWorktreeMergePrecheck('s-wt', { force: true });

    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '带入对话标题').click();
    });
    await act(async () => {
      findButton(document.body as unknown as HTMLDivElement, '立即提交').click();
    });

    expect(document.body.textContent).toContain('1 个提交 → main');

    await act(async () => {
      resolvePreWrite(precheckOf([entry({ dirtyFiles: ['stale-prewrite.ts'], commitsAhead: 0 })]));
      await stalePromise;
    });

    expect(document.body.textContent).toContain('1 个提交 → main');
    expect(document.body.textContent).not.toContain('stale-prewrite.ts');
    expect(worktreeMergePrecheckQuery.peek('s-wt').data?.entries[0]?.commitsAhead).toBe(1);
  });

  it('重开时强制刷新失败：不再用陈旧缓存驱动 merge/dirty 可操作按钮或派发', async () => {
    worktreeMergePrecheckQuery.seed('s-wt', precheckOf([entry({ dirtyFiles: ['stale.ts'], commitsAhead: 2 })]));
    let rejectFresh!: (err: unknown) => void;
    mockPrecheck.mockReturnValueOnce(new Promise<WorktreeMergePrecheck>((_res, rej) => { rejectFresh = rej; }));

    const container = document.createElement('div');
    document.body.appendChild(container);
    containers.push(container);
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<WorktreeMergePanel />);
    });

    // 刷新在途中：缓存预览可见，但动作按钮保持禁用。
    expect(findButton(container, '立即提交').disabled).toBe(true);
    expect(findButton(container, '让 AI 提交').disabled).toBe(true);

    await act(async () => {
      rejectFresh(new Error('precheck offline'));
    });

    // 刷新失败后：显示错误与可点重试钮，陈旧 dirty/merge 操作按钮被撤下且不派发。
    expect(document.body.textContent).toContain('precheck offline');
    expect([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('立即提交'))).toBeUndefined();
    expect([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('让 AI 提交'))).toBeUndefined();
    expect([...document.querySelectorAll('button')].find((b) => b.textContent?.includes('合并回'))).toBeUndefined();
    expect(findButton(container, '重试').disabled).toBe(false);
    expect(mockApply).not.toHaveBeenCalled();
    expect(mockMergeDispatch).not.toHaveBeenCalled();
  });

  it('已有 controllerData 后二次刷新失败：动作按钮保持禁用，错误条重试仍可点', async () => {
    mockPrecheck
      .mockResolvedValueOnce(precheckOf([entry({ commitsAhead: 2 })]))
      .mockRejectedValueOnce(new Error('refresh failed'));

    await mount();
    expect(findButton(document.body as unknown as HTMLDivElement, '合并回 main').disabled).toBe(false);

    // 触发 busy → idle 二次刷新并失败
    await act(async () => {
      useChatStore.setState({ sessions: [wtSession({ status: 'running' })] });
    });
    await act(async () => {
      useChatStore.setState({ sessions: [wtSession({ status: 'idle' })] });
    });

    expect(document.body.textContent).toContain('refresh failed');
    expect(findButton(document.body as unknown as HTMLDivElement, '合并回 main').disabled).toBe(true);
    expect(findButton(document.body as unknown as HTMLDivElement, '重试').disabled).toBe(false);
  });
});
