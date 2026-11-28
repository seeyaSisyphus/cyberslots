/**
 * @vitest-environment jsdom
 *
 * SessionTitleMenu 隔离 Worktree 入口单测：
 *  - 普通 work 非隔离活跃会话：在「工作区与目录」正下方渲染入口；
 *  - 隔离会话（worktreeBranch 非空）、chat 会话、归档会话均隐藏入口；
 *  - 预检中 / 预检不可用态：按钮 disabled + opacity-50，主文案下显示单行截断原因副文案；
 *  - 可用态点击：触发 haptics.impact('light') 与 onOpenWorktreeIsolate。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeIsolatePrecheck } from '@shared/worktreeIsolate';

import { SessionTitleMenu, type SessionTitleMenuProps } from './SessionTitleMenu';
import type { SessionSummary } from '../rpc/protocol';
import { useI18nStore } from '../i18n';
import { haptics } from '../services/haptics';

function makeSession(patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-menu-1',
    engine: 'codex',
    title: '菜单测试会话',
    cwd: '/repo/demo',
    status: 'idle',
    chatMode: 'work',
    updatedAt: 1_700_000_000_000,
    ...patch,
  } as SessionSummary;
}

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

describe('SessionTitleMenu · 隔离 Worktree 入口', () => {
  let host: HTMLDivElement;
  let root: Root | null;
  let impactSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    impactSpy = vi.spyOn(haptics, 'impact').mockImplementation(() => true);
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      await act(async () => {
        r.unmount();
      });
    }
    host.remove();
    vi.restoreAllMocks();
  });

  function baseProps(over: Partial<SessionTitleMenuProps> = {}): SessionTitleMenuProps {
    return {
      open: true,
      onClose: vi.fn(),
      getAnchorStyle: () => ({ position: 'fixed', top: 48, left: 12 }),
      session: makeSession(),
      archivedView: false,
      liveCapable: false,
      forking: false,
      showTurnOutline: false,
      onRename: vi.fn(),
      onOpenWorkspace: vi.fn(),
      onOpenFiles: vi.fn(),
      onOpenTerm: vi.fn(),
      onOpenLive: vi.fn(),
      onTogglePin: vi.fn(),
      onToggleLock: vi.fn(),
      onOpenSidechat: vi.fn(),
      onForkChat: vi.fn(),
      onArchive: vi.fn(),
      onCreateCron: vi.fn(),
      onViewCron: vi.fn(),
      onOpenTurnOutline: vi.fn(),
      onOpenExport: vi.fn(),
      onOpenUsage: vi.fn(),
      ...over,
    };
  }

  async function renderMenu(over: Partial<SessionTitleMenuProps> = {}): Promise<SessionTitleMenuProps> {
    const props = baseProps(over);
    root = createRoot(host);
    await act(async () => {
      root!.render(<SessionTitleMenu {...props} />);
    });
    return props;
  }

  it('普通 work 非隔离活跃会话在「工作区与目录」正下方显示入口，并支持点击触发', async () => {
    const onOpenWorktreeIsolate = vi.fn();
    await renderMenu({
      worktreeIsolatePrecheck: makePrecheck({ eligible: true }),
      onOpenWorktreeIsolate,
    });

    const buttons = Array.from(host.querySelectorAll('button'));
    const wsIdx = buttons.findIndex((b) => b.textContent?.includes('工作区与目录'));
    const isolateIdx = buttons.findIndex((b) => b.textContent?.includes('在隔离 Worktree 中继续'));
    expect(wsIdx).toBeGreaterThanOrEqual(0);
    expect(isolateIdx).toBe(wsIdx + 1);

    const btn = buttons[isolateIdx]!;
    expect(btn.disabled).toBe(false);
    expect(btn.className).toContain('flex');
    expect(btn.className).toContain('w-full');

    await act(async () => {
      btn.click();
    });
    expect(impactSpy).toHaveBeenCalledWith('light');
    expect(onOpenWorktreeIsolate).toHaveBeenCalledTimes(1);
  });

  it('隔离会话、chat 会话、归档视图均隐藏入口', async () => {
    await renderMenu({ session: makeSession({ worktreeBranch: 'cs/feat' }) });
    expect(host.textContent).not.toContain('在隔离 Worktree 中继续');

    await act(async () => {
      root!.render(<SessionTitleMenu {...baseProps({ session: makeSession({ chatMode: 'chat' }) })} />);
    });
    expect(host.textContent).not.toContain('在隔离 Worktree 中继续');

    await act(async () => {
      root!.render(<SessionTitleMenu {...baseProps({ archivedView: true })} />);
    });
    expect(host.textContent).not.toContain('在隔离 Worktree 中继续');
  });

  it('预检中展示 BrandSpinner 与检查中副文案并禁用；不可用展示原因副文案并禁用', async () => {
    const onOpenWorktreeIsolate = vi.fn();
    await renderMenu({
      worktreeIsolateChecking: true,
      onOpenWorktreeIsolate,
    });

    const checkingBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('在隔离 Worktree 中继续'),
    )!;
    expect(checkingBtn.disabled).toBe(true);
    expect(checkingBtn.className).toContain('opacity-50');
    expect(checkingBtn.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    expect(checkingBtn.textContent).toContain('正在检查隔离条件…');

    await act(async () => {
      root!.render(
        <SessionTitleMenu
          {...baseProps({
            worktreeIsolateChecking: false,
            worktreeIsolatePrecheck: makePrecheck({
              eligible: false,
              reason: 'has-changes',
              changedCount: 4,
            }),
            onOpenWorktreeIsolate,
          })}
        />,
      );
    });

    const disabledBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('在隔离 Worktree 中继续'),
    )!;
    expect(disabledBtn.disabled).toBe(true);
    expect(disabledBtn.className).toContain('opacity-50');
    expect(disabledBtn.className).toContain('disabled:active:scale-100');
    expect(disabledBtn.className).toContain('disabled:active:bg-transparent');
    expect(disabledBtn.textContent).toContain('本会话有 4 个未提交的文件改动');

    const reasonEl = Array.from(disabledBtn.querySelectorAll('span')).find(
      (el) => el.children.length === 0 && el.textContent?.includes('本会话有 4 个未提交的文件改动'),
    );
    expect(reasonEl?.className).toContain('line-clamp-2');
    expect(reasonEl?.className).toContain('leading-snug');
    expect(reasonEl?.className).not.toContain('truncate');

    await act(async () => {
      disabledBtn.click();
    });
    expect(onOpenWorktreeIsolate).not.toHaveBeenCalled();
  });
});
