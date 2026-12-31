// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionGitCommitPlan, SessionGitStatus } from '@shared/gitShip';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { resetSessionGitStatusCacheForTest } from '../../hooks/useSessionGitStatus';
import GitCommitDialog from './GitCommitDialog';

const makeSession = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's-dlg',
  engine: 'codex',
  title: 'Fix scroll layout',
  cwd: '/repo/a',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

const baseStatus: SessionGitStatus = {
  repos: [
    {
      checkoutKey: 'ck-a',
      repoLockKey: 'lk-a',
      checkoutTop: '/repo/a',
      repoRoot: '/repo/a',
      isLinkedWorktree: false,
      branch: 'feat/scroll',
      detached: false,
      unborn: false,
      hasLocalCommit: true,
      headSha: 'abc1234',
      hasUpstream: true,
      upstreamRemote: 'origin',
      upstreamBranch: 'feat/scroll',
      pushRemote: 'origin',
      pushBranch: 'feat/scroll',
      pushAhead: 1,
      pushBehind: 0,
      remotes: ['origin'],
      dirtyCount: 2,
    },
  ],
  nonGitRoots: [],
  probeFailures: [],
  activeCheckoutKey: 'ck-a',
  isWorktree: false,
};

const samplePlan: SessionGitCommitPlan = {
  isWorktree: false,
  probeFailures: [],
  repos: [
    {
      status: baseStatus.repos[0]!,
      exclusive: [
        {
          path: 'src/a.ts',
          absPath: '/repo/a/src/a.ts',
          netAction: 'M',
          signature: 'file:a',
          adds: 5,
          dels: 1,
        },
        {
          path: 'src/b.ts',
          absPath: '/repo/a/src/b.ts',
          netAction: 'A',
          signature: 'file:b',
          adds: 10,
          dels: 0,
        },
      ],
      sharedOrExternal: [],
      worktreeFiles: [],
      otherDirty: [],
      otherDirtyTotal: 0,
      otherDirtyTruncated: false,
      blocked: [],
    },
  ],
  nonGitFileCounts: { '/other/notes': 3 },
  shadowUnseenCount: 1,
};

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function renderDialog(): Promise<void> {
  const c = document.createElement('div');
  document.body.appendChild(c);
  containers.push(c);
  const r = createRoot(c);
  roots.push(r);
  await act(async () => {
    r.render(<GitCommitDialog />);
  });
  await act(async () => {});
  await act(async () => {});
}

beforeEach(() => {
  resetSessionGitStatusCacheForTest();
  useChatStore.setState({
    sessions: [makeSession()],
    activeSessionId: 's-dlg',
    gitCommitDialog: null,
    gitCommitBusy: false,
    gitPushError: {},
    changesRefreshTick: {},
    worktreeDirtyNonce: 0,
  });
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('GitCommitDialog 底部输入框固定布局', () => {
  it('commit 模式：文件变更区独立滚动，提交信息区固定在底部且位于 DialogFooter 上方无双线', async () => {
    window.cyberslots = {
      ...window.cyberslots,
      gitCommitPlan: vi.fn(async () => samplePlan),
      gitSessionStatus: vi.fn(async () => baseStatus),
    };
    useChatStore.setState({ gitCommitDialog: { sessionId: 's-dlg', mode: 'commit' } });
    await renderDialog();

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    const scrollBody = dialog.querySelector('[data-testid="git-commit-scroll-body"]') as HTMLElement;
    const pinnedMsg = dialog.querySelector('[data-testid="git-commit-message-pinned"]') as HTMLElement;
    const footer = dialog.querySelector('[data-dialog-footer]') as HTMLElement;

    expect(scrollBody).not.toBeNull();
    expect(pinnedMsg).not.toBeNull();
    expect(footer).not.toBeNull();

    // 文件列表与提示留在滚动区内，输入框在滚动区外固定
    expect(scrollBody.classList.contains('overflow-y-auto')).toBe(true);
    expect(scrollBody.classList.contains('min-h-0')).toBe(true);
    expect(scrollBody.classList.contains('flex-1')).toBe(true);
    expect(scrollBody.textContent).toContain('a.ts');
    expect(scrollBody.textContent).toContain('notes');
    expect(scrollBody.querySelector('textarea')).toBeNull();

    expect(scrollBody.contains(pinnedMsg)).toBe(false);
    expect(pinnedMsg.classList.contains('shrink-0')).toBe(true);
    expect(pinnedMsg.classList.contains('border-t')).toBe(true);
    expect(pinnedMsg.hasAttribute('data-scroll-divider')).toBe(true);
    expect(pinnedMsg.querySelector('textarea')).not.toBeNull();

    // 顺序：scrollBody → pinnedMsg → footer
    expect(scrollBody.nextElementSibling).toBe(pinnedMsg);
    expect(pinnedMsg.nextElementSibling).toBe(footer);

    // 固定输入框与按钮栏之间不再重复画 scrollDivider 硬线（公理 D3）
    expect(footer.hasAttribute('data-scroll-divider')).toBe(false);
    expect(footer.classList.contains('border-t')).toBe(false);
  });

  it('push 模式：不渲染底部固定提交输入框，DialogFooter 保留 scrollDivider 隔离滚动列表', async () => {
    window.cyberslots = {
      ...window.cyberslots,
      gitSessionStatus: vi.fn(async () => baseStatus),
      gitCommitPlan: vi.fn(async () => {
        throw new Error('must not call gitCommitPlan');
      }),
    };
    useChatStore.setState({ gitCommitDialog: { sessionId: 's-dlg', mode: 'push' } });
    await renderDialog();

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement;
    const pinnedMsg = dialog.querySelector('[data-testid="git-commit-message-pinned"]');
    const footer = dialog.querySelector('[data-dialog-footer]') as HTMLElement;

    expect(pinnedMsg).toBeNull();
    expect(footer.hasAttribute('data-scroll-divider')).toBe(true);
    expect(footer.classList.contains('border-t')).toBe(true);
  });

  it('带入对话标题：追加到已有提交信息，不清空用户已写内容', async () => {
    window.cyberslots = {
      ...window.cyberslots,
      gitCommitPlan: vi.fn(async () => samplePlan),
      gitSessionStatus: vi.fn(async () => baseStatus),
    };
    useChatStore.setState({ gitCommitDialog: { sessionId: 's-dlg', mode: 'commit' } });
    await renderDialog();

    const textarea = document.body.querySelector('[data-testid="git-commit-message-pinned"] textarea') as HTMLTextAreaElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(textarea, 'fix: existing');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const fillButton = Array.from(document.body.querySelectorAll('button')).find((button) =>
      button.textContent?.includes('带入对话标题'),
    );
    expect(fillButton).toBeTruthy();
    await act(async () => fillButton!.click());
    expect(textarea.value).toBe('fix: existing Fix scroll layout');

    // 连点幂等：已包含的标题片段不再重复追加
    await act(async () => fillButton!.click());
    expect(textarea.value).toBe('fix: existing Fix scroll layout');
  });
});
