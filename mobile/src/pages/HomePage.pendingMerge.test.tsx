/**
 * @vitest-environment jsdom
 *
 * HomePage 首页筛选抽屉「仅看待合流」开关测试：
 *  - 默认关：列表不受 pendingMerge 影响，但挂载即默认拉取一次
 *    worktree.pendingSummary（分支图标默认高亮数据源；重挂与聚焦两处触发
 *    在途去重合并为单次 RPC）；
 *  - 打开开关 → 只留 ahead>0 / dirty / merging 的 worktree 会话（普通会话 /
 *    ahead=0 干净 / 无条目 worktree 会话一律滤掉）；抽屉重开重拉保新鲜；
 *  - 筛选图标 filterActive 高亮点随开关变化；
 *  - 开关状态存 remoteStore（内存级）：进会话页再回来（卸载重挂）开关与快照不丢，
 *    重挂即重拉一次保新鲜；
 *  - 旧桌面无此方法（-32601）静默：不弹 Toast，开关仍生效（按空快照过滤）。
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
// 独立 runner（不经根 vitest.config 的 setupFiles）时 act 同样需要该标志，幂等设置无害。
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof RpcClientModule>();
  const impl = (): Promise<Record<string, never>> => Promise.resolve({});
  class RpcClientMock {
    call = vi.fn(impl);
    onEvent(): () => void {
      return () => undefined;
    }
    onState(): () => void {
      return () => undefined;
    }
    onRefresh(): () => void {
      return () => undefined;
    }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import HomePage from './HomePage';
import { useRemoteStore, client } from '../store/remoteStore';
import { RpcError } from '../rpc/client';
import { useI18nStore } from '../i18n';
import type { SessionSummary, WorktreePendingSummary } from '../rpc/protocol';

const PROJECT = 'D:\\repo\\alpha';
const WT_CWD = 'C:\\Users\\x\\AppData\\Roaming\\CyberSlots\\worktrees\\e4d32c21\\cs-0906-abcc';

function makeSession(id: string, title: string, extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title,
    cwd: PROJECT,
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
    ...extra,
  } as SessionSummary;
}

/** 隔离 worktree 会话：cwd 为检出目录、worktreeSource 指回源项目（分组归源项目）。 */
function makeWorktree(id: string, title: string): SessionSummary {
  return makeSession(id, title, { cwd: WT_CWD, worktreeBranch: 'cs/0906-abcc', worktreeSource: PROJECT });
}

function seedSessions(): void {
  useRemoteStore.setState({
    sessions: [
      makeSession('s-plain', '普通会话'),
      makeWorktree('s-wt-pending', '待合流会话'),
      makeWorktree('s-wt-dirty', '未提交会话'),
      makeWorktree('s-wt-merging', '合并中会话'),
      makeWorktree('s-wt-clean', '干净隔离会话'),
      makeWorktree('s-wt-nodata', '无数据隔离会话'),
    ],
  });
}

const SUMMARY: WorktreePendingSummary = {
  's-wt-pending': { ahead: 2, merging: false, dirty: false },
  's-wt-dirty': { ahead: 0, merging: false, dirty: true },
  's-wt-merging': { ahead: 0, merging: true, dirty: false },
  's-wt-clean': { ahead: 0, merging: false, dirty: false },
  // s-wt-nodata 缺席 = 无数据（视为无待合流）
};

describe('HomePage 首页「仅看待合流」筛选', () => {
  let host: HTMLDivElement;
  let summaryError: Error | null;
  let pendingCalls: unknown[];

  beforeEach(() => {
    summaryError = null;
    pendingCalls = [];
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') return [];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [];
      if (method === 'worktree.pendingSummary') {
        pendingCalls.push(method);
        if (summaryError) throw summaryError;
        return SUMMARY;
      }
      return {};
    });
    localStorage.clear();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'ready',
      sessions: [],
      approvals: [],
      notifications: [],
      crons: [],
      races: [],
      toast: null,
      sessionsLoaded: true,
      pendingMergeOnly: false,
      pendingMerge: null,
      refreshAll: vi.fn().mockResolvedValue(true),
      refreshSessions: vi.fn().mockResolvedValue(undefined),
      refreshRaces: vi.fn().mockResolvedValue(undefined),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  async function renderHome(): Promise<ReturnType<typeof createRoot>> {
    const root = createRoot(host);
    await act(async () => {
      root.render(<HomePage />);
    });
    return root;
  }

  async function click(el: Element | null): Promise<void> {
    expect(el).not.toBeNull();
    await act(async () => {
      el!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  }

  function filterButton(): HTMLButtonElement | null {
    return host.querySelector('button[aria-label="排序与视图"]');
  }

  function pendingToggle(): HTMLButtonElement | null {
    return [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('仅看待合流')) ?? null;
  }

  /** 筛选图标右上角的高亮小圆点（filterActive 时渲染）。 */
  function filterActiveDot(): boolean {
    const btn = filterButton();
    return !!btn && [...btn.querySelectorAll('span')].some((s) => s.className.includes('rounded-full'));
  }

  it('默认关闭：列表不受筛选影响，但挂载即默认拉取一次（分支图标高亮数据源）', async () => {
    seedSessions();
    const root = await renderHome();

    expect(host.textContent).toContain('普通会话');
    expect(host.textContent).toContain('待合流会话');
    expect(host.textContent).toContain('合并中会话');
    expect(host.textContent).toContain('干净隔离会话');
    expect(host.textContent).toContain('无数据隔离会话');
    // 挂载首拉：重挂 effect 与聚焦 effect 同帧连发，在途去重合并为单次 RPC
    expect(pendingCalls.length).toBe(1);
    // 快照入 store —— 分支图标默认高亮的数据源
    expect(useRemoteStore.getState().pendingMerge).toEqual(SUMMARY);
    expect(filterActiveDot()).toBe(false);

    await act(async () => root.unmount());
  });

  it('打开「仅看待合流」：拉取 pendingSummary，仅 ahead>0 / merging 的 worktree 会话保留；抽屉重开重拉', async () => {
    seedSessions();
    const root = await renderHome();

    await click(filterButton());
    expect(pendingToggle()).not.toBeNull();
    expect(pendingCalls.length).toBe(1); // 挂载首拉一次；仅开抽屉、未碰开关不新增

    await click(pendingToggle());
    expect(pendingCalls.length).toBe(2);
    expect(host.textContent).toContain('待合流会话');
    expect(host.textContent).toContain('合并中会话');
    expect(host.textContent).not.toContain('普通会话');
    expect(host.textContent).not.toContain('干净隔离会话');
    expect(host.textContent).not.toContain('无数据隔离会话');

    // 开关保持开启 → 关掉抽屉再打开重拉保新鲜（覆盖外部提交场景）
    await click(filterButton());
    await click(filterButton());
    expect(pendingCalls.length).toBe(3);

    await act(async () => root.unmount());
  });

  it('筛选图标高亮（filterActive）随开关变化；关掉后列表恢复全量', async () => {
    seedSessions();
    const root = await renderHome();
    expect(filterActiveDot()).toBe(false);

    await click(filterButton());
    await click(pendingToggle());
    expect(filterActiveDot()).toBe(true);

    await click(pendingToggle()); // 关掉开关
    expect(filterActiveDot()).toBe(false);
    expect(host.textContent).toContain('普通会话');
    expect(host.textContent).toContain('干净隔离会话');

    await act(async () => root.unmount());
  });

  it('旧桌面无此方法（-32601）：静默不弹 Toast，开关仍生效（按空快照过滤）', async () => {
    summaryError = new RpcError(-32601, 'method not found');
    seedSessions();
    const root = await renderHome();

    await click(filterButton());
    await click(pendingToggle());
    expect(pendingCalls.length).toBe(2); // 挂载首拉 + 开关开启

    expect(useRemoteStore.getState().toast).toBeNull();
    expect(filterActiveDot()).toBe(true);
    // pendingMerge 仍为 null → 视为无待合流，普通会话与全部 worktree 会话都滤掉
    expect(host.textContent).not.toContain('普通会话');
    expect(host.textContent).not.toContain('待合流会话');

    await act(async () => root.unmount());
  });

  it('进出会话页（卸载重挂）：开关与快照不丢，重挂即重拉保新鲜', async () => {
    seedSessions();
    let root = await renderHome();

    await click(filterButton());
    await click(pendingToggle());
    expect(pendingCalls.length).toBe(2); // 挂载首拉 + 开关开启
    expect(host.textContent).toContain('待合流会话');
    expect(host.textContent).not.toContain('普通会话');

    // 进会话页 → 首页卸载（开关在 remoteStore，不随组件销毁）
    await act(async () => root.unmount());

    // 回首页（重挂）：开关仍在 → 仍按快照过滤；重挂触发一次重拉
    root = await renderHome();
    expect(host.textContent).toContain('待合流会话');
    expect(host.textContent).toContain('合并中会话');
    expect(host.textContent).not.toContain('普通会话');
    expect(host.textContent).not.toContain('干净隔离会话');
    expect(filterActiveDot()).toBe(true);
    expect(pendingCalls.length).toBe(3); // 重挂重拉一次

    await act(async () => root.unmount());
    useRemoteStore.setState({ pendingMergeOnly: false, pendingMerge: null });
  });
});
