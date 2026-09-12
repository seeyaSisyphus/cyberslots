/**
 * @vitest-environment jsdom
 *
 * SessionPage 隔离 worktree 合流入口：
 *  - 头部徽标：session.worktreeBranch 存在时标题右侧出现图标徽标（分支名进 aria-label，
 *    不渲染文本），点按打开合流抽屉（发起 worktree.mergePrecheck）；
 *  - rails 行条：有未合流提交时输入框上方出现「隔离区有 N 个提交待合流」，点按开抽屉。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import type * as RpcClientModule from '../rpc/client';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;
Element.prototype.scrollIntoView = vi.fn();

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof RpcClientModule>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import SessionPage from './SessionPage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary, WorktreeMergePrecheckRpcResult } from '../rpc/protocol';

function seed(id: string, extra?: Partial<SessionSummary>): void {
  useRemoteStore.setState({
    sessions: [
      {
        id,
        engine: 'kimi',
        title: '隔离会话',
        updatedAt: 2000,
        ...extra,
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    runtimeBySession: {
      [id]: {
        models: { current: 'kimi-k1', available: ['kimi-k1'] },
        modes: { current: 'default', available: ['default'], planMode: false },
      } as unknown as SessionRuntimeView,
    },
  });
}

/** 两个提交待合流的 precheck 响应（merge 态）。 */
const MERGEABLE_PRECHECK: WorktreeMergePrecheckRpcResult = {
  lastRef: true,
  precheck: {
    dirty: false,
    mergeable: true,
    nothingToMerge: false,
    entries: [
      {
        sourceRepo: 'D:\\repo\\alpha',
        branch: 'cs/0907-a1b2',
        path: 'C:\\Users\\x\\AppData\\Roaming\\CyberSlots\\worktrees\\e4d32c21\\cs-0907-a1b2',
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
        conflictFiles: null,
        baseCheckedOutAt: 'D:\\repo\\alpha',
      },
    ],
  },
};

describe('SessionPage 隔离 worktree 合流入口', () => {
  let host: HTMLDivElement;
  let mergePrecheckResult: WorktreeMergePrecheckRpcResult;

  beforeEach(() => {
    mergePrecheckResult = { precheck: null, lastRef: false };
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') {
        return { total: 0, items: [] };
      }
      if (method === 'session.getRuntime') {
        return {
          models: { current: 'kimi-k1', available: ['kimi-k1'] },
          modes: { current: 'default', available: ['default'], planMode: false },
        };
      }
      if (method === 'worktree.mergePrecheck') return mergePrecheckResult;
      return {};
    });
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it('worktreeBranch 存在：标题右侧显示图标徽标（分支名进 aria-label，不渲染文本）', async () => {
    seed('sess-wt-1', { worktreeBranch: 'cs/0906-ab12' });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-wt-1" />);
    });

    const badge = host.querySelector('button[aria-label^="隔离 worktree"]');
    expect(badge).not.toBeNull();
    expect(badge!.getAttribute('aria-label')).toContain('cs/0906-ab12');
    expect(badge!.textContent).not.toContain('cs/0906-ab12'); // 分支名默认不外显

    await act(async () => root.unmount());
  });

  it('普通会话（无 worktreeBranch）：不显示徽标', async () => {
    seed('sess-wt-2');
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-wt-2" />);
    });

    expect(host.querySelector('button[aria-label^="隔离 worktree"]')).toBeNull();

    await act(async () => root.unmount());
  });

  it('点按徽标打开合流抽屉：发起 worktree.mergePrecheck 且抽屉标题出现', async () => {
    seed('sess-wt-3', { worktreeBranch: 'cs/0906-ab12' });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-wt-3" />);
    });

    const badge = host.querySelector('button[aria-label^="隔离 worktree"]') as HTMLButtonElement | null;
    expect(badge).not.toBeNull();
    await act(async () => {
      badge!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(client.call).toHaveBeenCalledWith('worktree.mergePrecheck', { sessionId: 'sess-wt-3' });
    expect(host.textContent).toContain('隔离区合流');

    await act(async () => root.unmount());
  });

  it('有待合流提交：rails 行条出现，点按打开合流抽屉', async () => {
    mergePrecheckResult = MERGEABLE_PRECHECK;
    seed('sess-wt-4', { worktreeBranch: 'cs/0906-ab12' });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-wt-4" />);
    });

    const rail = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('隔离区有 2 个提交待合流')) ?? null;
    expect(rail).not.toBeNull();

    await act(async () => {
      rail!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.textContent).toContain('隔离区合流');
    // 抽屉打开后呈现 merge 态主按钮
    expect([...host.querySelectorAll('button')].some((b) => b.textContent?.includes('合并回主分支'))).toBe(true);

    await act(async () => root.unmount());
  });

  it('pendingMerge 快照有待合流：precheck 未回前徽标首帧即金色（无灰窗）', async () => {
    seed('sess-wt-5', { worktreeBranch: 'cs/0906-ab12' });
    useRemoteStore.setState({ pendingMerge: { 'sess-wt-5': { ahead: 2, merging: false, dirty: false } } });
    // precheck 永不返回：色调必须只靠快照驱动
    vi.mocked(client.call).mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'worktree.mergePrecheck') return new Promise(() => undefined);
      if (method === 'session.getMessages' || method === 'session.getMessagesTail') return { total: 0, items: [] };
      if (method === 'session.getRuntime') {
        return { models: { current: 'kimi-k1', available: ['kimi-k1'] }, modes: { current: 'default', available: ['default'], planMode: false } };
      }
      return {};
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-wt-5" />);
    });

    const badge = host.querySelector('button[aria-label^="隔离 worktree"]') as HTMLButtonElement | null;
    expect(badge).not.toBeNull();
    expect(badge!.style.color).toBe('var(--accent)');

    await act(async () => root.unmount());
  });

  it('precheck 回写快照：快照金色但 precheck 干净 → 徽标回落中性灰且快照被纠正', async () => {
    mergePrecheckResult = {
      lastRef: true,
      precheck: {
        dirty: false,
        mergeable: true,
        nothingToMerge: true,
        entries: [
          {
            sourceRepo: 'D:\\repo\\alpha',
            branch: 'cs/0906-ab12',
            path: 'C:\\wt',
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
            conflictFiles: null,
            baseCheckedOutAt: 'D:\\repo\\alpha',
          },
        ],
      },
    };
    seed('sess-wt-6', { worktreeBranch: 'cs/0906-ab12' });
    useRemoteStore.setState({ pendingMerge: { 'sess-wt-6': { ahead: 2, merging: false, dirty: true } } });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-wt-6" />);
    });

    const badge = host.querySelector('button[aria-label^="隔离 worktree"]') as HTMLButtonElement | null;
    expect(badge).not.toBeNull();
    // precheck 已返回干净态：徽标回落中性灰
    expect(badge!.style.color).toBe('var(--ink-soft)');
    // 共享快照被回写纠正（首页卡片/筛选同源受益）
    expect(useRemoteStore.getState().pendingMerge?.['sess-wt-6']).toEqual({ ahead: 0, merging: false, dirty: false });

    await act(async () => root.unmount());
  });

  it('合流行条右侧「合并」文本与 ChevronRight 图标在 h-5 w-5 定宽插槽内对齐', async () => {
    mergePrecheckResult = MERGEABLE_PRECHECK;
    seed('sess-wt-5', { worktreeBranch: 'cs/0906-ab12' });
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-wt-5" />);
    });

    const rail = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('隔离区有 2 个提交待合流')) ?? null;
    expect(rail).not.toBeNull();
    // 验证文本为「合并」，且右侧拥有 h-5 w-5 定宽插槽，内部渲染 ChevronRight svg
    expect(rail!.textContent).toContain('合并');
    const rightSlot = rail!.querySelector('.ml-auto span.h-5.w-5') as HTMLElement | null;
    expect(rightSlot).not.toBeNull();
    expect(rightSlot!.querySelector('svg')).not.toBeNull();

    // 切换英文模式验证 Merge 文案与插槽结构依然同构
    useI18nStore.setState({ locale: 'en' });
    await act(async () => {
      root.render(<SessionPage sessionId="sess-wt-5" />);
    });
    expect(rail!.textContent).toContain('Merge');
    const rightSlotEn = rail!.querySelector('.ml-auto span.h-5.w-5') as HTMLElement | null;
    expect(rightSlotEn).not.toBeNull();
    expect(rightSlotEn!.querySelector('svg')).not.toBeNull();

    await act(async () => root.unmount());
  });

  it('当同时存在合流行条与其他 rail 时，合流行条永远在最顶上（第 1 个子元素）', async () => {
    mergePrecheckResult = MERGEABLE_PRECHECK;
    seed('sess-wt-top', {
      worktreeBranch: 'cs/0906-ab12',
      cronRail: { from: 's-src', taskIds: ['t1'] },
    });
    useRemoteStore.setState({
      crons: [{ id: 't1', name: '定时构建', enabled: true, cron: '0 0 * * *', crons: ['0 0 * * *'], sessionId: 's-src', prompt: 'build', engine: 'kimi', cwd: 'C:/repo', createdAt: 1 } as never],
      queues: {
        'sess-wt-top': [{ id: 'q1', text: '排队消息', createdAt: 1 }],
      },
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionPage sessionId="sess-wt-top" />);
    });

    const railsContainer = host.querySelector('.rounded-t-xl');
    expect(railsContainer).not.toBeNull();
    const children = railsContainer!.children;
    expect(children.length).toBeGreaterThanOrEqual(2);

    // 第 1 个子元素必须是 worktree 合流行条（包含「隔离区有 2 个提交待合流」）
    expect(children[0].textContent).toContain('隔离区有 2 个提交待合流');

    await act(async () => root.unmount());
  });
});
