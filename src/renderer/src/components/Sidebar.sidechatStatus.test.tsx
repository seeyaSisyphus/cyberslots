// @vitest-environment jsdom
/**
 * 左侧菜单 Sidechat 状态与未读呈现测试：
 *  1. sidechat 运行中 / 待确认 / 报错 / 未读时，在宿主会话行尾展示对应指示并在标题旁按需显示 MessagesSquare 微标；
 *  2. sidechat 全空闲且已读时，标题旁不显示 MessagesSquare 微标；
 *  3. 宿主自身忙碌且 sidechat 未读时，标题旁仍保留微标；
 *  4. 方案 A 热区分离：点标题行进主对话不动右侧面板，点微标直达优先级最高分支并消未读；
 *  5. 折叠组头（CollapsedSummary / 星轨）、展开更多（ShowMoreToggle）与「仅未读 / 运行中」筛选同源联动；
 *  6. sidechat 运行中 / 待确认时拦截宿主归档，未挂载的重启遗留僵尸分支不触发状态与徽标。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import Sidebar from './Sidebar';
import { applyFilter } from './sidebar/sidebarModel';
import { DEFAULT_FILTER, useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { useToastStore } from '../store/toastStore';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

function makeMeta(id: string, over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine: 'codex',
    title: `会话 ${id}`,
    cwd: 'D:\\repo\\ws',
    chatMode: 'work',
    workspaceId: 'ws-1',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 100,
    updatedAt: 100,
    pinned: false,
    archived: false,
    ...over,
  };
}

const workspace: WorkspaceInfo = {
  id: 'ws-1',
  name: 'workspace',
  folders: ['D:\\repo\\ws'],
  createdAt: 100,
};

describe('Sidebar · Sidechat 状态/未读透出与方案 A 直达', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let origCyberslots: typeof window.cyberslots;
  let markReadMock: ReturnType<typeof vi.fn>;
  let setArchivedMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    origCyberslots = window.cyberslots;
    markReadMock = vi.fn().mockResolvedValue(undefined);
    setArchivedMock = vi.fn().mockResolvedValue(undefined);
    useToastStore.setState({ active: null });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMarkRead: markReadMock,
      sessionSetArchived: setArchivedMock,
      sessionMessagesGet: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
    };
    host = document.createElement('div');
    document.body.appendChild(host);
    useSidebarLayoutStore.setState({
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions: [],
      sidechats: {},
      rightPanels: {},
      activeSessionId: null,
      homeView: 'new-session',
      shellView: null,
      filter: DEFAULT_FILTER,
      collapsedWorkspaces: {},
      collapsedProjects: {},
      wsCollapsed: false,
      projCollapsed: false,
      sending: {},
      dispatching: {},
      undoing: {},
      ui: {},
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [workspace],
      },
    });
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    host.remove();
    document.body.innerHTML = '';
    (window as unknown as { cyberslots: unknown }).cyberslots = origCyberslots;
  });

  async function mountSidebar(): Promise<void> {
    root = createRoot(host);
    await act(async () => {
      root!.render(<Sidebar />);
    });
  }

  function rowOf(id: string): HTMLElement {
    const el = host.querySelector(`[data-session-id="${id}"]`) as HTMLElement | null;
    expect(el, `缺少会话行 ${id}`).toBeTruthy();
    return el!;
  }

  it('sidechat 空闲且已读时，标题旁不显示 MessagesSquare 微标', async () => {
    useChatStore.setState({
      sessions: [
        makeMeta('p1'),
        makeMeta('b1', { parentId: 'p1', sidechat: true, status: 'idle', unread: false }),
      ],
      sidechats: { p1: ['b1'] },
    });
    await mountSidebar();

    const row = rowOf('p1');
    expect(row.querySelector('svg.lucide-messages-square')).toBeNull();
    expect(row.querySelector('.bg-accent')).toBeNull();
  });

  it('sidechat 运行中 / 待确认 / 报错 / 未读时，宿主行尾与标题旁按需呈现且拦截运行/待确认归档', async () => {
    useChatStore.setState({
      sessions: [
        makeMeta('p-run'),
        makeMeta('b-run', { parentId: 'p-run', sidechat: true, status: 'running' }),
        makeMeta('p-await'),
        makeMeta('b-await', { parentId: 'p-await', sidechat: true, status: 'awaiting' }),
        makeMeta('p-err'),
        makeMeta('b-err', { parentId: 'p-err', sidechat: true, status: 'error' }),
        makeMeta('p-unread'),
        makeMeta('b-unread', { parentId: 'p-unread', sidechat: true, status: 'idle', unread: true }),
      ],
      sidechats: {
        'p-run': ['b-run'],
        'p-await': ['b-await'],
        'p-err': ['b-err'],
        'p-unread': ['b-unread'],
      },
    });
    await mountSidebar();

    // 运行中：行尾 BrandSpinner + 标题旁 accent 微标 + 归档禁用
    const runRow = rowOf('p-run');
    expect(runRow.querySelector('svg.lucide-messages-square')?.getAttribute('class')).toContain('text-accent');
    expect(runRow.querySelector('.brand-sparkle')).not.toBeNull();
    const runArchive = runRow.querySelector('svg.lucide-archive')?.closest('button') as HTMLButtonElement;
    expect(runArchive.disabled).toBe(true);

    // 待确认：行尾 CircleHelp + 标题旁 warn 微标 + 归档禁用
    const awaitRow = rowOf('p-await');
    expect(awaitRow.querySelector('svg.lucide-circle-help')).not.toBeNull();
    expect(awaitRow.querySelector('svg.lucide-messages-square')?.getAttribute('class')).toContain('text-warn');
    const awaitArchive = awaitRow.querySelector('svg.lucide-archive')?.closest('button') as HTMLButtonElement;
    expect(awaitArchive.disabled).toBe(true);

    // 报错：行尾 CircleAlert + 标题旁 err 微标
    const errRow = rowOf('p-err');
    expect(errRow.querySelector('svg.lucide-circle-alert')).not.toBeNull();
    expect(errRow.querySelector('svg.lucide-messages-square')?.getAttribute('class')).toContain('text-err');

    // 未读：行尾金点 + 标题旁带金点微标 + 归档可点
    const unreadRow = rowOf('p-unread');
    expect(unreadRow.querySelector('span.bg-accent')).not.toBeNull();
    expect(unreadRow.querySelector('svg.lucide-messages-square')).not.toBeNull();
    const unreadArchive = unreadRow.querySelector('svg.lucide-archive')?.closest('button') as HTMLButtonElement;
    expect(unreadArchive.disabled).toBe(false);
  });

  it('宿主自身在跑且 sidechat 未读时，标题旁仍显带点微标', async () => {
    useChatStore.setState({
      sessions: [
        makeMeta('p1', { status: 'running' }),
        makeMeta('b1', { parentId: 'p1', sidechat: true, status: 'idle', unread: true }),
      ],
      sidechats: { p1: ['b1'] },
    });
    await mountSidebar();

    const row = rowOf('p1');
    const badgeBtn = row.querySelector('svg.lucide-messages-square')?.closest('button') as HTMLButtonElement;
    expect(badgeBtn).toBeTruthy();
    expect(badgeBtn.querySelector('span.bg-accent')).not.toBeNull();
  });

  it('方案 A 交互：点标题只进主对话不改 rightPanels；点微标直达优先级最高分支并消未读', async () => {
    useChatStore.setState({
      sessions: [
        makeMeta('p1'),
        makeMeta('b-run', { parentId: 'p1', sidechat: true, status: 'running' }),
        makeMeta('b-unread', { parentId: 'p1', sidechat: true, status: 'idle', unread: true }),
      ],
      sidechats: { p1: ['b-run', 'b-unread'] },
      rightPanels: { p1: { open: true, activeTab: 'files' } },
      ui: { p1: { messages: [], models: { current: '', available: [] }, modes: { current: 'default', available: ['default'], planMode: false }, commands: [], hydrated: true } },
    });
    await mountSidebar();

    // 点行文字只进主对话，保持 rightPanels 停在 files
    const titleSpan = [...rowOf('p1').querySelectorAll('span')].find((s) => s.textContent === '会话 p1') as HTMLElement;
    expect(titleSpan).toBeTruthy();
    await act(async () => {
      titleSpan.click();
    });
    expect(useChatStore.getState().activeSessionId).toBe('p1');
    expect(useChatStore.getState().rightPanels.p1).toEqual({ open: true, activeTab: 'files' });

    // 点微标 → 切到优先级最高的未读分支 b-unread 并消未读
    const badgeBtn = rowOf('p1').querySelector('svg.lucide-messages-square')?.closest('button') as HTMLButtonElement;
    await act(async () => {
      badgeBtn.click();
    });
    expect(useChatStore.getState().rightPanels.p1).toEqual({ open: true, activeTab: 'side:b-unread' });
    expect(useChatStore.getState().sessions.find((m) => m.id === 'b-unread')?.unread).toBe(false);
    expect(markReadMock).toHaveBeenCalledWith('b-unread');
  });

  it('折叠工作区组头同步透出 sidechat 未读金点，且分页外含 sidechat 未读的宿主行直接豁免可见', async () => {
    const now = Date.now();
    const sessions = Array.from({ length: 9 }, (_, i) =>
      makeMeta(`p-${i}`, { updatedAt: now - i * 1000 }),
    );
    sessions.push(makeMeta('b-hidden', { parentId: 'p-8', sidechat: true, status: 'idle', unread: true }));
    useChatStore.setState({
      sessions,
      sidechats: { 'p-8': ['b-hidden'] },
    });
    await mountSidebar();

    // p-8（含未读 sidechat 分支）被豁免自动折叠，直接可见并带 sidechat 微标；
    // 仅已读空闲的 p-7 留在分页尾段，「展开剩余 1 条」无未读金点
    const hostRow = host.querySelector('[data-session-id="p-8"]');
    expect(hostRow).not.toBeNull();
    expect(hostRow!.querySelector('svg.lucide-messages-square')).not.toBeNull();
    expect(host.querySelector('[data-session-id="p-7"]')).toBeNull();
    const showMoreBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('展开剩余 1 条'));
    expect(showMoreBtn).toBeTruthy();
    expect(showMoreBtn!.querySelector('span.bg-accent')).toBeNull();

    // 折叠工作区组头必须亮未读金点
    const wsBtn = [...host.querySelectorAll('span')].find((s) => s.textContent === 'workspace')?.closest('button');
    await act(async () => {
      wsBtn!.click();
    });
    const collapsedBtn = [...host.querySelectorAll('span')].find((s) => s.textContent === 'workspace')?.closest('button');
    expect(collapsedBtn?.querySelector('span.bg-accent')).not.toBeNull();
  });

  it('未挂载的重启遗留僵尸 sidechat 不在左侧亮任何状态或微标，且「仅未读」按 sidechatUnread 放行', async () => {
    useChatStore.setState({
      sessions: [
        makeMeta('p-live'),
        makeMeta('b-live', { parentId: 'p-live', sidechat: true, status: 'idle', unread: true }),
        makeMeta('p-zombie'),
        makeMeta('b-zombie', { parentId: 'p-zombie', sidechat: true, status: 'idle', unread: true }),
      ],
      sidechats: { 'p-live': ['b-live'] },
    });
    await mountSidebar();

    expect(rowOf('p-live').querySelector('svg.lucide-messages-square')).not.toBeNull();
    expect(rowOf('p-zombie').querySelector('svg.lucide-messages-square')).toBeNull();
    expect(rowOf('p-zombie').querySelector('span.bg-accent')).toBeNull();

    // 「仅未读」筛选结合 sidechatUnread 仅保留 p-live
    const activities = new Map([
      [
        'p-live',
        {
          inFlight: false,
          conversationRunning: false,
          bgRunning: false,
          ownBlocking: false,
          isRunning: false,
          isAwaiting: false,
          isError: false,
          isInterrupted: false,
          displayPhase: 'idle' as const,
          source: null,
          rank: 3,
          raceActive: false,
          sidechatActive: false,
          sidechatUnread: true,
          archiveBlocked: false,
        },
      ],
    ]);
    const filtered = applyFilter(
      [makeMeta('p-live'), makeMeta('p-zombie')],
      { ...DEFAULT_FILTER, unreadOnly: true },
      {},
      undefined,
      undefined,
      { activities },
    );
    expect(filtered.map((s) => s.id)).toEqual(['p-live']);
  });

  it('多分支级联回退：点进高优先级未读分支并消账后，再次点击落入下一优先级分支，直到全空闲消失', async () => {
    useChatStore.setState({
      sessions: [
        makeMeta('p-multi'),
        makeMeta('b-run', { parentId: 'p-multi', sidechat: true, status: 'running' }),
        makeMeta('b-unread', { parentId: 'p-multi', sidechat: true, status: 'idle', unread: true }),
        makeMeta('b-unread-2', { parentId: 'p-multi', sidechat: true, status: 'idle', unread: true }),
      ],
      sidechats: { 'p-multi': ['b-run', 'b-unread', 'b-unread-2'] },
    });
    await mountSidebar();

    // 第 1 次点击徽标：unread 高于 running，先跳第一个未读 b-unread 并消未读
    const badge1 = rowOf('p-multi').querySelector('svg.lucide-messages-square')?.closest('button');
    await act(async () => {
      badge1!.click();
    });
    expect(useChatStore.getState().rightPanels['p-multi']?.activeTab).toBe('side:b-unread');
    expect(useChatStore.getState().sessions.find((m) => m.id === 'b-unread')?.unread).toBe(false);

    // 第 2 次点击徽标：b-unread 已清，只剩 b-unread-2 未读 + b-run 运行中 → 落到 b-unread-2
    const badge2 = rowOf('p-multi').querySelector('svg.lucide-messages-square')?.closest('button');
    await act(async () => {
      badge2!.click();
    });
    expect(useChatStore.getState().rightPanels['p-multi']?.activeTab).toBe('side:b-unread-2');

    // 第 3 次点击徽标：未读全清、只剩 b-run 运行中 → 落到 running 分支
    const badge3 = rowOf('p-multi').querySelector('svg.lucide-messages-square')?.closest('button');
    await act(async () => {
      badge3!.click();
    });
    expect(useChatStore.getState().rightPanels['p-multi']?.activeTab).toBe('side:b-run');

    // b-run 也结束后全空闲已读 → 徽标消失
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === 'b-run' ? { ...m, status: 'idle' } : m)),
      }));
    });
    expect(rowOf('p-multi').querySelector('svg.lucide-messages-square')).toBeNull();
  });

  it('单会话归档被主进程拒绝（如侧支压缩中）时捕获异常并弹出 warn Toast，不留未处理 rejection', async () => {
    setArchivedMock.mockRejectedValueOnce(
      new Error("Error invoking remote method 'session:setArchived': Error: 名下 Sidechat 分支进行中，结束后才能归档"),
    );
    useChatStore.setState({
      sessions: [
        makeMeta('p-ipc'),
        makeMeta('b-idle', { parentId: 'p-ipc', sidechat: true, status: 'idle' }),
      ],
      sidechats: { 'p-ipc': ['b-idle'] },
    });
    await mountSidebar();

    const archiveBtn = rowOf('p-ipc').querySelector('svg.lucide-archive')?.closest('button');
    expect(archiveBtn).toBeTruthy();
    expect(archiveBtn?.disabled).toBe(false);

    await act(async () => {
      archiveBtn!.click();
    });
    expect(rowOf('p-ipc').querySelector('svg.lucide-check')).not.toBeNull();
    await act(async () => {
      archiveBtn!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(setArchivedMock).toHaveBeenCalledWith('p-ipc', true);
    // 二段确认点完后必须退出确认态（恢复归档图标，不把状态点卡死在确认勾选态）
    expect(rowOf('p-ipc').querySelector('svg.lucide-check')).toBeNull();
    expect(rowOf('p-ipc').querySelector('svg.lucide-archive')).not.toBeNull();
    const toast = useToastStore.getState().active;
    expect(toast?.kind).toBe('warn');
    expect(toast?.message).toContain('名下 Sidechat 分支进行中，结束后才能归档');
  });
});
