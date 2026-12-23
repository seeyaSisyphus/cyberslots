// @vitest-environment jsdom
/**
 * WorktreeMigrateDialog 与 chatStore.adoptBranchedSession 回归测试：
 * - 无旧版「携带未提交改动」勾选框
 * - 展示基分支与 sourceDirtyCount / rehomeTrimsContext 提示
 * - 非法分支名实时拦截（零 IPC）
 * - 服务端 WORKTREE_BRANCH_EXISTS 行内错误保留输入，编辑后清除
 * - 创建成功后调用 adoptBranchedSession + onClose + showToast
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import type { WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';
import { setI18nLang } from '../i18nLang';
import { useChatStore } from '../store/chatStore';
import { useToastStore } from '../store/toastStore';
import WorktreeMigrateDialog from './WorktreeMigrateDialog';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

function makePrecheck(patch: Partial<WorktreeIsolatePrecheck> = {}): WorktreeIsolatePrecheck {
  return {
    eligible: true,
    changedCount: 0,
    nonGitFolders: [],
    baseBranches: ['main'],
    sourceDirtyCount: 0,
    ...patch,
  };
}

function makeBranchedMeta(overrides: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 's-branched-1',
    engine: 'codex',
    title: '新隔离会话',
    cwd: '/wt/feat-new',
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'default',
    planMode: false,
    effort: 'high',
    status: 'idle',
    createdAt: 100,
    updatedAt: 200,
    pinned: false,
    worktree: {
      branch: 'feat/new',
      entries: [
        {
          sourceRepo: '/repo',
          repoRoot: '/repo',
          branch: 'feat/new',
          path: '/wt/feat-new',
          managed: true,
          baseCommit: 'abc',
          baseBranch: 'main',
        },
      ],
    },
    ...overrides,
  };
}

function getBranchInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[type="text"]');
  if (!input) throw new Error('branch input not found');
  return input;
}

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  setter.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

function findButton(text: string): HTMLButtonElement {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text));
  if (!btn) throw new Error(`button not found: ${text}`);
  return btn as HTMLButtonElement;
}

const mockPrecheck = vi.fn();
const mockBranchToWorktree = vi.fn();
const mockAdopt = vi.fn();
const mockOnClose = vi.fn();
const originalAdopt = useChatStore.getState().adoptBranchedSession;

async function mountDialog(initialPrecheck?: WorktreeIsolatePrecheck | null): Promise<void> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <WorktreeMigrateDialog
        sessionId="s-src"
        open={true}
        onClose={mockOnClose}
        initialPrecheck={initialPrecheck}
      />,
    );
  });
  await act(async () => {});
}

beforeEach(() => {
  setI18nLang('zh');
  useToastStore.getState().dismiss();
  mockPrecheck.mockReset();
  mockBranchToWorktree.mockReset();
  mockAdopt.mockReset();
  mockOnClose.mockReset();
  useChatStore.setState({
    adoptBranchedSession: mockAdopt,
  });
  window.cyberslots = {
    ...window.cyberslots,
    worktreeIsolatePrecheck: mockPrecheck,
    worktreeBranchToWorktree: mockBranchToWorktree,
    sessionMarkRead: vi.fn(async () => undefined),
    sessionMessagesGet: vi.fn(async () => []),
    sessionWarmUp: vi.fn(async () => undefined),
  };
});

afterEach(async () => {
  for (const r of roots.splice(0)) {
    await act(async () => r.unmount());
  }
  for (const c of containers.splice(0)) c.remove();
  useToastStore.getState().dismiss();
  useChatStore.setState({ adoptBranchedSession: originalAdopt, sessions: [], activeSessionId: null });
  vi.restoreAllMocks();
});

describe('WorktreeMigrateDialog', () => {
  it('移除携带改动勾选框，并展示基分支、sourceDirtyCount、externalChangedCount 与上下文精简提示', async () => {
    mockPrecheck.mockResolvedValue(
      makePrecheck({
        baseBranches: ['release/v2'],
        sourceDirtyCount: 3,
        externalChangedCount: 3,
        rehomeTrimsContext: true,
      }),
    );

    await mountDialog();

    expect(document.querySelector('[role="checkbox"]')).toBeNull();
    expect(document.body.textContent).not.toContain('携带源目录未提交改动');
    expect(document.body.textContent).toContain('release/v2');
    expect(document.body.textContent).toContain('3 处未提交改动，不会带入隔离区');
    expect(document.body.textContent).toContain('本会话另有 3 个工作区外文件改动，不受隔离区影响。');
    expect(document.body.textContent).toContain('摘要窗口交接上下文');
  });

  it('externalChangedCount 为 0 或省略时不渲染工作区外提示', async () => {
    mockPrecheck.mockResolvedValue(makePrecheck({ externalChangedCount: 0 }));
    await mountDialog();
    expect(document.body.textContent).not.toContain('工作区外文件改动');
  });

  it('非法分支名实时拦截并禁用提交按钮，合法后解除', async () => {
    mockPrecheck.mockResolvedValue(makePrecheck());
    await mountDialog();

    const input = getBranchInput();
    expect(input).toBeTruthy();

    await act(async () => {
      setInputValue(input, 'bad branch');
    });

    expect(document.body.textContent).toContain('分支名不能包含空白字符');
    const submitBtn = findButton('创建并切换');
    expect(submitBtn.disabled).toBe(true);

    await act(async () => {
      submitBtn.click();
    });
    expect(mockBranchToWorktree).not.toHaveBeenCalled();

    await act(async () => {
      setInputValue(input, 'feat/valid');
    });
    expect(document.body.textContent).not.toContain('分支名不能包含空白字符');
    expect(findButton('创建并切换').disabled).toBe(false);
  });

  it('服务端返回 WORKTREE_BRANCH_EXISTS 时行内报错且保留用户输入，修改输入后清除错误', async () => {
    mockPrecheck.mockResolvedValue(makePrecheck());
    mockBranchToWorktree.mockRejectedValueOnce(
      new Error("Error invoking remote method 'worktree:branch-to-worktree': Error: WORKTREE_BRANCH_EXISTS: feat/taken"),
    );
    await mountDialog();

    const input = getBranchInput();
    await act(async () => {
      setInputValue(input, 'feat/taken');
    });
    await act(async () => {
      findButton('创建并切换').click();
    });

    expect(mockBranchToWorktree).toHaveBeenCalledWith({ sessionId: 's-src', branchName: 'feat/taken' });
    expect(input.value).toBe('feat/taken');
    expect(document.body.textContent).toContain('分支「feat/taken」已存在，请换一个名称');
    expect(mockOnClose).not.toHaveBeenCalled();

    await act(async () => {
      setInputValue(input, 'feat/fresh');
    });
    expect(document.body.textContent).not.toContain('分支「feat/taken」已存在');
  });

  it('提交成功后调用 adoptBranchedSession、onClose 并弹出成功 Toast', async () => {
    const meta = makeBranchedMeta();
    mockPrecheck.mockResolvedValue(makePrecheck());
    mockBranchToWorktree.mockResolvedValueOnce({ meta, warnings: [] });
    await mountDialog();

    const input = getBranchInput();
    await act(async () => {
      setInputValue(input, 'feat/new');
    });
    await act(async () => {
      findButton('创建并切换').click();
    });

    expect(mockAdopt).toHaveBeenCalledWith(meta);
    expect(mockOnClose).toHaveBeenCalledTimes(1);
    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('success');
    expect(toast?.message).toContain('feat/new');
  });

  it('precheckError 直接展示错误并配重试按钮（不误套创建失败），点击重试可恢复', async () => {
    mockPrecheck
      .mockRejectedValueOnce(new Error('Error: git status probe timeout'))
      .mockResolvedValueOnce(makePrecheck({ baseBranches: ['main', 'dev'] }));

    await mountDialog();

    expect(document.body.textContent).toContain('git status probe timeout');
    expect(document.body.textContent).not.toContain('创建隔离会话失败');

    const retryBtn = findButton('重试');
    await act(async () => {
      retryBtn.click();
    });
    await act(async () => {});

    expect(mockPrecheck).toHaveBeenCalledTimes(2);
    expect(document.body.textContent).not.toContain('git status probe timeout');
    expect(document.body.textContent).toContain('main / dev');
  });

  it('warnings 非空时弹出 warn Toast 并携带告警摘要；ineligible 时禁用输入框', async () => {
    const meta = makeBranchedMeta();
    mockPrecheck.mockResolvedValue(makePrecheck());
    mockBranchToWorktree.mockResolvedValueOnce({
      meta,
      warnings: ['嵌套 git 仓库内容未包含在隔离检出中'],
    });
    await mountDialog();

    await act(async () => {
      findButton('创建并切换').click();
    });
    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('warn');
    expect(toast?.duration).toBeGreaterThanOrEqual(5000);
    expect(toast?.message).toContain('嵌套 git 仓库内容未包含在隔离检出中');

    // ineligible 场景禁用输入框
    mockPrecheck.mockResolvedValueOnce(
      makePrecheck({ eligible: false, reason: 'has-changes', changedCount: 2 }),
    );
    await mountDialog();
    const inputs = [...document.querySelectorAll<HTMLInputElement>('input[type="text"]')];
    expect(inputs[inputs.length - 1]?.disabled).toBe(true);
  });

  it('loadingPrecheck 期间输入框不被禁用且自动聚焦；带 initialPrecheck 刷新时主钮显式展示 checking', async () => {
    let resolvePrecheck!: (v: WorktreeIsolatePrecheck) => void;
    mockPrecheck.mockReturnValueOnce(
      new Promise<WorktreeIsolatePrecheck>((res) => {
        resolvePrecheck = res;
      }),
    );
    await mountDialog(makePrecheck({ baseBranches: ['main'] }));

    const input = getBranchInput();
    expect(input.disabled).toBe(false);
    expect(document.activeElement).toBe(input);
    const checkingBtn = findButton('正在检查隔离条件…');
    expect(checkingBtn.disabled).toBe(true);

    await act(async () => {
      resolvePrecheck(makePrecheck({ baseBranches: ['main'] }));
      await Promise.resolve();
    });
    expect(findButton('创建并切换').disabled).toBe(false);
  });

  it('WORKTREE_INVALID_BRANCH 命中错误码展示精准 i18n 文案，未知细节兜底通用 invalid 文案', async () => {
    mockPrecheck.mockResolvedValue(makePrecheck());
    mockBranchToWorktree
      .mockRejectedValueOnce(new Error('WORKTREE_INVALID_BRANCH: double-dot'))
      .mockRejectedValueOnce(new Error('WORKTREE_INVALID_BRANCH: unknown server rule'));
    await mountDialog();

    const input = getBranchInput();
    await act(async () => {
      setInputValue(input, 'feat/a');
    });
    await act(async () => {
      findButton('创建并切换').click();
    });
    expect(document.body.textContent).toContain('分支名不能包含 ..');

    await act(async () => {
      setInputValue(input, 'feat/b');
    });
    await act(async () => {
      findButton('创建并切换').click();
    });
    expect(document.body.textContent).toContain('分支名不符合 Git 规范');
  });

  it('chatStore.adoptBranchedSession 置顶去重会话、初始化 ui/effort、选中并触发侧栏定位，switchTo=false 不抢焦点', () => {
    useChatStore.setState({
      adoptBranchedSession: originalAdopt,
      sessions: [
        {
          id: 's-old',
          engine: 'codex',
          title: '旧会话',
          cwd: '/repo',
          chatMode: 'work',
          modelId: 'gpt-5',
          permissionMode: 'default',
          planMode: false,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      ui: {},
      efforts: {},
      activeSessionId: 's-old',
      sidebarReveal: null,
    });

    const meta = makeBranchedMeta({ id: 's-new-wt', effort: 'medium' });
    useChatStore.getState().adoptBranchedSession(meta);

    let state = useChatStore.getState();
    expect(state.sessions.map((s) => s.id)).toEqual(['s-new-wt', 's-old']);
    expect(state.ui['s-new-wt']?.modes.current).toBe('default');
    expect(state.efforts['s-new-wt']).toBe('medium');
    expect(state.activeSessionId).toBe('s-new-wt');
    expect(state.sidebarReveal?.sessionId).toBe('s-new-wt');

    // switchTo=false 只入库不切换 activeSessionId 与 sidebarReveal
    useChatStore.setState({ activeSessionId: 's-old', sidebarReveal: null });
    const bgMeta = makeBranchedMeta({ id: 's-bg-wt', effort: 'low' });
    useChatStore.getState().adoptBranchedSession(bgMeta, { switchTo: false });

    state = useChatStore.getState();
    expect(state.sessions[0]?.id).toBe('s-bg-wt');
    expect(state.ui['s-bg-wt']?.modes.current).toBe('default');
    expect(state.efforts['s-bg-wt']).toBe('low');
    expect(state.activeSessionId).toBe('s-old');
    expect(state.sidebarReveal).toBeNull();
  });

  it('v3.1：multiRootBlockKind=source-dirty 展示精确计数、隐藏矛盾提示并配重试按钮；session-changed 无重试按钮', async () => {
    mockPrecheck
      .mockResolvedValueOnce(
        makePrecheck({
          eligible: false,
          reason: 'multi-root-unverifiable',
          multiRootBlockKind: 'source-dirty',
          changedCount: 4,
          sourceDirtyCount: 4,
          externalChangedCount: 2,
          rootCount: 2,
        }),
      )
      .mockResolvedValueOnce(
        makePrecheck({
          eligible: false,
          reason: 'multi-root-unverifiable',
          multiRootBlockKind: 'session-changed',
          changedCount: 1,
          sourceDirtyCount: 0,
          rootCount: 2,
        }),
      );

    await mountDialog();
    expect(document.body.textContent).toContain('多目录工作区源目录当前有 4 处未提交改动');
    expect(document.body.textContent).not.toContain('不会带入隔离区');
    expect(document.body.textContent).not.toContain('工作区外文件改动');
    const retryBtn = findButton('重试');
    expect(retryBtn.disabled).toBe(false);
    expect(retryBtn.className).not.toContain('border-warn/30');

    await act(async () => {
      retryBtn.click();
    });
    await act(async () => {});

    expect(document.body.textContent).toContain('本多目录对话已有工作区内文件改动记录');
    expect(
      [...document.querySelectorAll('button')].find((b) => b.textContent?.includes('重试')),
    ).toBeUndefined();
  });

  it('v3.1：submitResidues 单次渲染残留清理提示且不泄漏 [WORKTREE_RESIDUES] 标记', async () => {
    mockPrecheck
      .mockResolvedValueOnce(makePrecheck())
      .mockResolvedValueOnce(makePrecheck());
    mockBranchToWorktree.mockRejectedValueOnce(
      new Error(
        'WORKTREE_SOURCE_DIRTY: /repo-b (1)\n[WORKTREE_RESIDUES]\n/wt/a (feat/x) [remove-checkout]',
      ),
    );
    await mountDialog();
    await act(async () => {
      findButton('创建并切换').click();
    });
    await act(async () => {});

    const text = document.body.textContent ?? '';
    expect(text).toContain('源目录在创建期间出现未提交改动或分支漂移（/repo-b (1)）');
    expect(text).toContain('设置 → Worktree 隔离');
    expect(text).toContain('/wt/a (feat/x) [remove-checkout]');
    expect(text).not.toContain('[WORKTREE_RESIDUES]');
    expect(text.split('/wt/a')).toHaveLength(2);

    // R2 Minor #1：编辑分支名清除 submitError 后，残留提示仍必须保持可见。
    await act(async () => {
      setInputValue(getBranchInput(), 'feat/retry-after-residue');
    });
    const afterEditText = document.body.textContent ?? '';
    expect(afterEditText).not.toContain('创建隔离会话失败');
    expect(afterEditText).toContain('设置 → Worktree 隔离');
    expect(afterEditText).toContain('/wt/a (feat/x) [remove-checkout]');
  });
});
