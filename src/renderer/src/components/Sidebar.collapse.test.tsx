// @vitest-environment jsdom
/**
 * 侧栏分组折叠可视化契约（用户实测痛点回归）：
 *   · 折叠态补齐「待处理警示点 / 未读金点 + 可见会话数胶囊」，展开即隐退；
 *   · 组名旁不再有易与「多目录数」混淆的常驻 `×N`；
 *   · 折叠组内含当前激活会话时组头挂 `bg-bg-active/55` 承接底色（防视觉失踪）；
 *   · 一级分类头整行可点收展 + 吸顶 + 「全部折叠 / 全部展开」微按钮（契约 356）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import Sidebar from './Sidebar';
import { DEFAULT_FILTER, useChatStore } from '../store/chatStore';
import { resetUiPreferenceStoreForTest } from '../store/uiPreferenceStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { pathKey } from '../workspaceContext';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const baseSession = (overrides: Partial<SessionMeta>): SessionMeta => ({
  id: 's-1',
  engine: 'kimi',
  title: '会话标题',
  createdAt: 300,
  updatedAt: 300,
  status: 'idle',
  cwd: '',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: false,
  ...overrides,
});

const workspace: WorkspaceInfo = {
  id: 'ws-1',
  name: 'workspace',
  // 两目录：组名旁绝不能再出现 ×2（目录明细交给组织头悬浮卡）。
  folders: ['D:\\repo\\alpha', 'D:\\repo\\beta'],
  createdAt: 100,
};

describe('侧栏分组折叠态摘要与承接底色', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    resetUiPreferenceStoreForTest();
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions: [
        baseSession({ id: 's-1', workspaceId: 'ws-1', chatMode: 'work', status: 'awaiting' }),
        baseSession({ id: 's-2', workspaceId: 'ws-1', chatMode: 'work', unread: true }),
        baseSession({ id: 's-3', workspaceId: 'ws-1', chatMode: 'work' }),
      ],
      activeSessionId: null,
      shellView: null,
      filter: DEFAULT_FILTER,
      collapsedWorkspaces: {},
      wsCollapsed: false,
      projCollapsed: false,
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [workspace],
      },
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  const mount = async (): Promise<void> => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });
  };

  /** 工作区组头（名字所在的按钮）与其外框行（含操作菜单 → className 带 group）。 */
  const workspaceHeader = (): { button: HTMLButtonElement; row: HTMLElement } => {
    const span = [...container.querySelectorAll('span')].find((s) => s.textContent === 'workspace');
    expect(span, '应渲染工作区名称').toBeTruthy();
    const button = span!.closest('button') as HTMLButtonElement;
    expect(button).toBeTruthy();
    const row = button.closest('div.group') as HTMLElement;
    expect(row).toBeTruthy();
    return { button, row };
  };

  it('展开态：不显示会话数胶囊，也没有 ×目录数 歧义标记', async () => {
    await mount();
    const { button } = workspaceHeader();
    expect(button.textContent).not.toContain('×');
    expect(button.querySelector('span.tabular-nums')).toBeNull();
  });

  it('折叠态：出现待处理警示点、未读金点与可见会话数胶囊；展开后隐退', async () => {
    await mount();
    const { button } = workspaceHeader();

    await act(async () => {
      button.click();
    });

    const collapsed = workspaceHeader().button;
    // 3 条可见会话 → 胶囊 3
    const capsule = collapsed.querySelector('span.tabular-nums');
    expect(capsule?.textContent).toBe('3');
    // 待处理（awaiting）警示点 + 未读金点
    expect(collapsed.querySelector('span.bg-warn')).not.toBeNull();
    expect(collapsed.querySelector('span.bg-accent')).not.toBeNull();
    // 组名切换为次级墨色（折叠态视觉降噪）
    const nameSpan = [...collapsed.querySelectorAll('span')].find((s) => s.textContent === 'workspace');
    expect(nameSpan!.className).toContain('text-ink-soft');

    await act(async () => {
      collapsed.click();
    });
    expect(workspaceHeader().button.querySelector('span.tabular-nums')).toBeNull();
  });

  it('折叠组内含当前激活会话：组头挂 bg-bg-active/55 承接底色', async () => {
    useChatStore.setState({ activeSessionId: 's-2' });
    await mount();
    const { button, row } = workspaceHeader();
    const collapsed = useChatStore.getState().collapsedWorkspaces['ws-1'];
    expect(collapsed).toBeFalsy();
    expect(row.className).not.toContain('bg-bg-active/55');

    await act(async () => {
      button.click();
    });

    const after = workspaceHeader();
    expect(after.row.className).toContain('bg-bg-active/55');
  });

  it('一级分类头：吸顶整行可点 + 「全部折叠 / 全部展开」微按钮直连 store', async () => {
    await mount();
    const label = [...container.querySelectorAll('span')].find((s) => s.textContent === 'Workspaces');
    expect(label).toBeTruthy();
    const head = label!.closest('div') as HTMLElement;
    const stickyRow = label!.closest('.sticky') as HTMLElement;
    expect(stickyRow, '一级分类头应吸顶').toBeTruthy();
    expect(stickyRow.className).toContain('top-0');
    expect(stickyRow.className).toContain('z-10');
    expect(head).toBeTruthy();

    // 整行标题区可点（不是只有 11px 箭头）：点文字即收展整组。
    const titleButton = label!.closest('button') as HTMLButtonElement;
    expect(titleButton).toBeTruthy();
    await act(async () => {
      titleButton.click();
    });
    expect(useChatStore.getState().wsCollapsed).toBe(true);
    expect(localStorage.getItem('cs.wsCollapsed')).toBe('1');
    await act(async () => {
      titleButton.click();
    });
    expect(useChatStore.getState().wsCollapsed).toBe(false);
    expect(localStorage.getItem('cs.wsCollapsed')).toBe('0');

    // 「全部折叠」微按钮 → 二级工作区全部折叠，图标/文案翻转为「全部展开」。
    const collapseAll = container.querySelector('[aria-label="全部折叠"]') as HTMLButtonElement;
    expect(collapseAll, '应存在全部折叠按钮').toBeTruthy();
    await act(async () => {
      collapseAll.click();
    });
    expect(useChatStore.getState().collapsedWorkspaces['ws-1']).toBe(true);
    expect(JSON.parse(localStorage.getItem('cs.collapsedWorkspaces') ?? '{}')['ws-1']).toBe(true);
    expect(container.querySelector('[aria-label="全部展开"]')).not.toBeNull();
  });

  it('侧栏折叠与分组折叠写入 UI 偏好中心真实 key', () => {
    localStorage.removeItem('cs.sidebarCollapsed');
    useChatStore.setState({ sidebarCollapsed: false, dockFocusBySession: {}, dockFocusSidebar: null });
    useChatStore.getState().toggleSidebar();
    expect(useChatStore.getState().sidebarCollapsed).toBe(true);
    expect(localStorage.getItem('cs.sidebarCollapsed')).toBe('1');

    useChatStore.getState().toggleWorkspaceCollapse('ws-9');
    expect(useChatStore.getState().collapsedWorkspaces['ws-9']).toBe(true);
    expect(JSON.parse(localStorage.getItem('cs.collapsedWorkspaces') ?? '{}')['ws-9']).toBe(true);

    useChatStore.getState().toggleProjectCollapse('proj-9');
    expect(useChatStore.getState().collapsedProjects['proj-9']).toBe(true);
    expect(JSON.parse(localStorage.getItem('cs.collapsedProjects') ?? '{}')['proj-9']).toBe(true);
  });
});

describe('顶栏状态显性化（契约 314 高度与节奏不动）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions: [],
      activeSessionId: null,
      homeView: 'new-session',
      shellView: null,
      // hideEmptyGroups=false：清除临时筛选时不得误清长期视图偏好。
      filter: { ...DEFAULT_FILTER, hideEmptyGroups: false, unreadOnly: true },
      settings: { ...useChatStore.getState().settings!, language: 'zh', workspaces: [] },
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  const mount = async (): Promise<void> => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });
  };

  it('临时筛选生效时 Sessions 行出现「已筛选 ×」胶囊，点击只清临时筛选、保留 hideEmptyGroups', async () => {
    await mount();
    const chip = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('已筛选'));
    expect(chip, '应出现筛选胶囊').toBeTruthy();

    await act(async () => {
      chip!.click();
    });
    const filter = useChatStore.getState().filter;
    expect(filter.unreadOnly).toBe(false);
    expect(filter.status).toBe('all');
    expect(filter.pendingMergeOnly).toBe(false);
    // 长期视图偏好不被误清。
    expect(filter.hideEmptyGroups).toBe(false);
    // 胶囊随筛选复位而隐退。
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('已筛选'))).toBe(false);
  });

  it('总控台视图处于打开态时，总控台入口图标保持中性、不高亮', async () => {
    useChatStore.setState({ homeView: 'dashboard', activeSessionId: null });
    await mount();
    const dashboardBtn = [...container.querySelectorAll('button')].find((b) =>
      b.querySelector('svg.lucide-layout-dashboard'),
    );
    expect(dashboardBtn, '应存在总控台按钮').toBeTruthy();
    expect(dashboardBtn!.className).not.toContain('bg-bg-active');
  });
});

describe('一级「全部折叠 / 全部展开」判据与 store 动作同源（混合态）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions: [
        baseSession({ id: 'a1', workspaceId: 'ws-a', chatMode: 'work' }),
        baseSession({ id: 'b1', workspaceId: 'ws-b', chatMode: 'work' }),
      ],
      activeSessionId: null,
      shellView: null,
      filter: DEFAULT_FILTER,
      collapsedWorkspaces: { 'ws-a': true },
      wsCollapsed: false,
      projCollapsed: false,
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [
          { id: 'ws-a', name: 'ws-a', folders: ['D:\\a'], createdAt: 2 },
          { id: 'ws-b', name: 'ws-b', folders: ['D:\\b'], createdAt: 1 },
        ],
      },
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  it('部分折叠（混合态）时按钮显示「全部展开」，点击即展开全部（与 store 决策一致）', async () => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });

    const btn = container.querySelector('[aria-label="全部展开"]') as HTMLButtonElement | null;
    expect(btn, '混合态应显示「全部展开」（store 决策：非全展开 → 展开全部）').toBeTruthy();

    await act(async () => {
      btn!.click();
    });
    const collapsed = useChatStore.getState().collapsedWorkspaces;
    expect(collapsed['ws-a']).toBe(false);
    expect(collapsed['ws-b']).toBe(false);
    expect(container.querySelector('[aria-label="全部折叠"]')).not.toBeNull();
  });
});

describe('一级 Pinned / Chats 折叠直连 store（导航可见性同源）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions: [
        baseSession({ id: 'pin-1', title: '置顶会话', pinned: true }),
        baseSession({ id: 'chat-1', title: '普通会话' }),
      ],
      activeSessionId: null,
      shellView: null,
      filter: DEFAULT_FILTER,
      collapsedWorkspaces: {},
      wsCollapsed: false,
      projCollapsed: false,
      settings: { ...useChatStore.getState().settings!, language: 'zh', workspaces: [] },
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  it('点「置顶对话」标题折叠：本地渲染与 layout store 同步收展', async () => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });

    const headerBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('置顶对话') && b.closest('.sticky'));
    expect(headerBtn).toBeTruthy();
    expect(container.querySelector('[data-session-id="pin-1"]')).not.toBeNull();

    // 折叠是 CSS 收起（CollapsibleGroup 保持挂载），断言同源状态 + 折叠容器类。
    const panel = headerBtn!.closest('.sticky')!.nextElementSibling as HTMLElement;
    expect(panel.className).toContain('expanded');

    await act(async () => {
      headerBtn!.click();
    });
    expect(useSidebarLayoutStore.getState().pinnedCollapsed).toBe(true);
    expect(panel.className).not.toContain('expanded');

    await act(async () => {
      headerBtn!.click();
    });
    expect(useSidebarLayoutStore.getState().pinnedCollapsed).toBe(false);
    expect(panel.className).toContain('expanded');
  });

  it('点「Chats」标题折叠：本地渲染与 layout store 同步收展', async () => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });

    const headerBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Chats') && b.closest('.sticky'));
    expect(headerBtn).toBeTruthy();
    expect(container.querySelector('[data-session-id="chat-1"]'), '折叠前普通会话应可见').not.toBeNull();

    const panel = headerBtn!.closest('.sticky')!.nextElementSibling as HTMLElement;
    await act(async () => {
      headerBtn!.click();
    });
    expect(useSidebarLayoutStore.getState().chatsCollapsed).toBe(true);
    expect(panel.className).not.toContain('expanded');
  });
});

describe('一级组头 EnginePick 菜单打开期高亮锁定', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({ pinnedCollapsed: false, chatsCollapsed: false, collapsedBranches: new Set(), groupVisibleLimits: {} });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      worktreeInspect: vi.fn().mockResolvedValue({ available: false, nonGitFolders: [] }),
    };
    useChatStore.setState({
      sessions: [baseSession({ id: 'p1', cwd: 'D:\\proj\\demo', chatMode: 'work' })],
      activeSessionId: null,
      shellView: null,
      filter: DEFAULT_FILTER,
      collapsedWorkspaces: {},
      collapsedProjects: {},
      wsCollapsed: false,
      projCollapsed: false,
      settings: { ...useChatStore.getState().settings!, language: 'zh', workspaces: [] },
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  it('点 Projects 组头「+」打开引擎菜单：整行保持 bg-bg-hover、按钮常驻可见', async () => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });

    const projectsHead = [...container.querySelectorAll('.sticky')].find((el) => el.textContent?.includes('Projects'));
    expect(projectsHead).toBeTruthy();
    const plus = [...projectsHead!.querySelectorAll('button')].find((b) => b.querySelector('svg.lucide-plus'));
    expect(plus).toBeTruthy();

    await act(async () => {
      plus!.click();
    });

    expect(document.body.querySelector('[data-airspace-popover]')).not.toBeNull();
    const backdrop = projectsHead!.querySelector('div[aria-hidden="true"]') as HTMLElement;
    expect(backdrop.className).toContain('bg-bg-hover');
    expect(plus!.className).toContain('opacity-100');
    expect(plus!.className).toContain('text-ink');
  });
});

describe('全组按钮判据与 store 动作目标集合完全同源（隐藏组 / 归档空项目组）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  const mount = async (): Promise<void> => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });
  };

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({ pinnedCollapsed: false, chatsCollapsed: false, collapsedBranches: new Set(), groupVisibleLimits: {} });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  it('hideEmptyGroups 隐藏的已折叠工作区仍计入目标集合：文案「全部展开」，点击后两组都展开', async () => {
    useChatStore.setState({
      sessions: [baseSession({ id: 'a1', workspaceId: 'ws-a', chatMode: 'work' })],
      activeSessionId: null,
      shellView: null,
      filter: DEFAULT_FILTER, // hideEmptyGroups = true
      collapsedWorkspaces: { 'ws-b': true },
      wsCollapsed: false,
      projCollapsed: false,
      collapsedProjects: {},
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [
          { id: 'ws-a', name: 'visible-a', folders: ['D:\\a'], createdAt: 2 },
          { id: 'ws-b', name: 'hidden-empty-b', folders: ['D:\\b'], createdAt: 1 },
        ],
      },
    });
    await mount();

    // B 无会话被 hideEmptyGroups 隐藏，但仍是 store 动作的目标集合成员。
    expect(container.textContent).not.toContain('hidden-empty-b');
    const btn = container.querySelector('[aria-label="全部展开"]') as HTMLButtonElement | null;
    expect(btn, '隐藏的折叠组也必须反映在文案上（与动作目标集合同源）').toBeTruthy();

    await act(async () => {
      btn!.click();
    });
    const collapsed = useChatStore.getState().collapsedWorkspaces;
    expect(collapsed['ws-a']).toBe(false);
    expect(collapsed['ws-b']).toBe(false);
    expect(container.querySelector('[aria-label="全部折叠"]')).not.toBeNull();
  });

  it('归档空项目组不参与目标集合：其折叠态不影响按钮文案，动作也不改动它', async () => {
    const archivedKey = pathKey('D:\\old\\archived');
    const liveKey = pathKey('D:\\live\\active');
    useChatStore.setState({
      sessions: [
        baseSession({ id: 'live', cwd: 'D:\\live\\active', chatMode: 'work' }),
        baseSession({ id: 'old', cwd: 'D:\\old\\archived', chatMode: 'work', archived: true }),
      ],
      activeSessionId: null,
      shellView: null,
      filter: { ...DEFAULT_FILTER, hideEmptyGroups: false }, // 让归档空组常驻可见
      collapsedWorkspaces: {},
      wsCollapsed: false,
      projCollapsed: false,
      collapsedProjects: { [archivedKey]: true },
      settings: { ...useChatStore.getState().settings!, language: 'zh', workspaces: [] },
    });
    await mount();

    // 归档空组常驻渲染，但不在动作目标集合内 —— 文案只看活跃项目（全部展开）。
    expect(container.textContent).toContain('archived');
    expect(container.querySelector('[aria-label="全部折叠"]'), '活跃项目全展开 → 文案应为「全部折叠」').not.toBeNull();
    expect(container.querySelector('[aria-label="全部展开"]')).toBeNull();

    await act(async () => {
      container.querySelector('[aria-label="全部折叠"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const collapsed = useChatStore.getState().collapsedProjects;
    expect(collapsed[liveKey]).toBe(true);
    // 归档空组保持原折叠态（动作目标集合不含它）。
    expect(collapsed[archivedKey]).toBe(true);
    expect(container.querySelector('[aria-label="全部展开"]')).not.toBeNull();
  });
});

describe('目标集合与项目分组成员口径同源（race/sidechat/pinned 隐藏项目）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({ pinnedCollapsed: false, chatsCollapsed: false, collapsedBranches: new Set(), groupVisibleLimits: {} });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  it('仅含赛马角色 / sidechat / 置顶会话的隐藏项目不进入目标集合：文案与点击动作都只看活跃项目', async () => {
    const liveKey = pathKey('D:\\live\\active');
    const hiddenRace = pathKey('D:\\hidden\\zz-race-project');
    const hiddenSide = pathKey('D:\\hidden\\zz-side-project');
    const hiddenPin = pathKey('D:\\hidden\\zz-pin-project');
    useChatStore.setState({
      sessions: [
        baseSession({ id: 'live', cwd: 'D:\\live\\active', chatMode: 'work' }),
        // 非侧栏成员 / 置顶会话：项目组不渲染，也不能左右批量收展判据。
        baseSession({ id: 'race', cwd: 'D:\\hidden\\zz-race-project', chatMode: 'work', raceId: 'r1' }),
        baseSession({ id: 'side', cwd: 'D:\\hidden\\zz-side-project', chatMode: 'work', sidechat: true }),
        baseSession({ id: 'pin', cwd: 'D:\\hidden\\zz-pin-project', chatMode: 'work', pinned: true }),
      ],
      activeSessionId: null,
      shellView: null,
      filter: { ...DEFAULT_FILTER, hideEmptyGroups: false },
      collapsedWorkspaces: {},
      wsCollapsed: false,
      projCollapsed: false,
      collapsedProjects: { [hiddenRace]: true, [hiddenSide]: true, [hiddenPin]: true },
      settings: { ...useChatStore.getState().settings!, language: 'zh', workspaces: [] },
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });

    // 隐藏项目组根本不渲染（分组谓词排除非成员/置顶）。
    expect(container.textContent).not.toContain('zz-race-project');
    expect(container.textContent).not.toContain('zz-side-project');
    expect(container.textContent).not.toContain('zz-pin-project');

    // 活跃项目已展开 → 文案必须为「全部折叠」（隐藏项目的折叠态不参与判据）。
    expect(container.querySelector('[aria-label="全部折叠"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="全部展开"]')).toBeNull();

    await act(async () => {
      container.querySelector('[aria-label="全部折叠"]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const collapsed = useChatStore.getState().collapsedProjects;
    expect(collapsed[liveKey]).toBe(true);
    // 隐藏项目的折叠态原样保留（动作目标集合不含它们）。
    expect(collapsed[hiddenRace]).toBe(true);
    expect(collapsed[hiddenSide]).toBe(true);
    expect(collapsed[hiddenPin]).toBe(true);
    expect(container.querySelector('[aria-label="全部展开"]')).not.toBeNull();
  });
});

describe('折叠摘要未读口径与展开更多未读透出（契约 202）', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  it('running / starting / awaiting 即使残留 unread=true，折叠组头也不亮未读金点', async () => {
    useChatStore.setState({
      sessions: [
        baseSession({ id: 'r1', workspaceId: 'ws-1', chatMode: 'work', status: 'running', unread: true }),
        baseSession({ id: 'st1', workspaceId: 'ws-1', chatMode: 'work', status: 'starting', unread: true }),
        baseSession({ id: 'aw1', workspaceId: 'ws-1', chatMode: 'work', status: 'awaiting', unread: true }),
      ],
      activeSessionId: null,
      shellView: null,
      filter: DEFAULT_FILTER,
      collapsedWorkspaces: { 'ws-1': true },
      wsCollapsed: false,
      projCollapsed: false,
      settings: { ...useChatStore.getState().settings!, language: 'zh', workspaces: [workspace] },
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });

    const headerBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('workspace'));
    expect(headerBtn).toBeTruthy();
    expect(headerBtn!.querySelector('span.bg-warn')).not.toBeNull();
    expect(headerBtn!.querySelector('span.bg-accent')).toBeNull();
  });

  it('第 8 条及之后：真实未读与运行中对话不被自动折叠；手动折叠分支内的未读子会话在「展开更多」亮金点', async () => {
    const now = Date.now();
    useChatStore.setState({
      sessions: Array.from({ length: 10 }, (_, i) =>
        baseSession({
          id: `s-${i}`,
          workspaceId: 'ws-1',
          chatMode: 'work',
          status: i === 8 ? 'running' : i === 9 ? 'starting' : 'idle',
          unread: i === 7 || i === 9,
          updatedAt: now - i * 1000,
        }),
      ),
      activeSessionId: null,
      shellView: null,
      filter: { ...DEFAULT_FILTER, sort: 'updated' },
      collapsedWorkspaces: {},
      wsCollapsed: false,
      projCollapsed: false,
      settings: { ...useChatStore.getState().settings!, language: 'zh', workspaces: [workspace] },
    });

    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });

    // s-7（未读空闲）与 s-8（running）均直接保留；s-9（starting 残留 unread）仍折叠且无金点
    expect(container.querySelector('[data-session-id="s-7"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="s-8"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="s-9"]')).toBeNull();
    const showMoreBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('展开剩余 1 条'));
    expect(showMoreBtn).toBeTruthy();
    expect(showMoreBtn!.querySelector('span.bg-accent')).toBeNull();

    // s-7 标记已读后立即回落到折叠尾段
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((x) => (x.id === 's-7' ? { ...x, unread: false } : x)),
      }));
    });
    expect(container.querySelector('[data-session-id="s-7"]')).toBeNull();
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('展开剩余 2 条'))).toBe(true);

    // 全部剩余（s-7/s-8）均未读且用户未点过展开（limit=7）：不出现多余「收起」按钮
    await act(async () => {
      useChatStore.setState({
        sessions: Array.from({ length: 9 }, (_, i) =>
          baseSession({
            id: `u-${i}`,
            workspaceId: 'ws-1',
            chatMode: 'work',
            status: 'idle',
            unread: i >= 7,
            updatedAt: now - i * 1000,
          }),
        ),
      });
    });
    expect(container.querySelector('[data-session-id="u-8"]')).not.toBeNull();
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('展开') || b.textContent?.trim() === '收起')).toBe(false);

    // 超过默认上限且手动折叠的分支内含未读子会话：不拉起父行，在「展开剩余」按钮亮金点
    const branchSessions: SessionMeta[] = [
      ...Array.from({ length: 8 }, (_, i) =>
        baseSession({
          id: `b-${i}`,
          workspaceId: 'ws-1',
          chatMode: 'work',
          status: 'idle',
          updatedAt: now - i * 1000,
        }),
      ),
      baseSession({
        id: 'b-7-child',
        parentId: 'b-7',
        workspaceId: 'ws-1',
        chatMode: 'work',
        status: 'idle',
        unread: true,
        updatedAt: now - 9000,
      }),
    ];
    await act(async () => {
      useSidebarLayoutStore.setState({ collapsedBranches: new Set(['b-7']), groupVisibleLimits: {} });
      useChatStore.setState({ sessions: branchSessions });
    });
    expect(container.querySelector('[data-session-id="b-7"]')).toBeNull();
    // 与手机端同口径：折叠子行不计入「展开剩余」条数（仅计 b-7 一行），但未读金点仍亮
    const branchMore = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('展开剩余 1 条'));
    expect(branchMore).toBeTruthy();
    expect(branchMore!.querySelector('span.bg-accent')).not.toBeNull();

    // 幽灵按钮边界：7 个 root + 第 7 个 root 的折叠子行，无展开/收起按钮
    const ghostSessions: SessionMeta[] = [
      ...Array.from({ length: 7 }, (_, i) =>
        baseSession({ id: `g-${i}`, workspaceId: 'ws-1', chatMode: 'work', status: 'idle', updatedAt: now - i * 1000 }),
      ),
      baseSession({
        id: 'g-6-child',
        parentId: 'g-6',
        workspaceId: 'ws-1',
        chatMode: 'work',
        status: 'idle',
        unread: true,
        updatedAt: now - 9000,
      }),
    ];
    await act(async () => {
      useSidebarLayoutStore.setState({ collapsedBranches: new Set(['g-6']), groupVisibleLimits: {} });
      useChatStore.setState({ sessions: ghostSessions });
    });
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('展开') || b.textContent?.trim() === '收起')).toBe(false);
    // 被保留的折叠父行 g-6 必须仍带折叠箭头，点击后可展开 g-6-child
    const g6Chevron = container.querySelector('[data-session-id="g-6"] svg.lucide-chevron-right')?.closest('button');
    expect(g6Chevron).toBeTruthy();
    await act(async () => {
      g6Chevron!.click();
    });
    expect(container.querySelector('[data-session-id="g-6-child"]')).not.toBeNull();

    // P1 回归：7 个 root + 靠前 root（p-0）的折叠子行占原始预算导致 p-6 被隐藏，
    // 即使 expandableTotal === 7 也必须显示「展开剩余 1 条」，且展开后可对称「收起」
    const frontBranchSessions: SessionMeta[] = [
      ...Array.from({ length: 7 }, (_, i) =>
        baseSession({ id: `p-${i}`, workspaceId: 'ws-1', chatMode: 'work', status: 'idle', updatedAt: now - i * 1000 }),
      ),
      baseSession({
        id: 'p-0-child',
        parentId: 'p-0',
        workspaceId: 'ws-1',
        chatMode: 'work',
        status: 'idle',
        updatedAt: now - 500,
      }),
    ];
    await act(async () => {
      useSidebarLayoutStore.setState({ collapsedBranches: new Set(['p-0']), groupVisibleLimits: {} });
      useChatStore.setState({ sessions: frontBranchSessions, activeSessionId: null, sidebarReveal: null });
    });
    expect(container.querySelector('[data-session-id="p-6"]')).toBeNull();
    const frontMore = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('展开剩余 1 条'));
    expect(frontMore).toBeTruthy();
    await act(async () => {
      frontMore!.click();
    });
    expect(container.querySelector('[data-session-id="p-6"]')).not.toBeNull();
    const frontLess = [...container.querySelectorAll('button')].find((b) => b.textContent?.trim() === '收起');
    expect(frontLess).toBeTruthy();
    await act(async () => {
      frontLess!.click();
    });
    expect(container.querySelector('[data-session-id="p-6"]')).toBeNull();

    // P2 回归：分页外被豁免/保活的折叠父行仍保留折叠箭头，且点击可展开其子行
    const exemptCollapsedSessions: SessionMeta[] = [
      ...Array.from({ length: 8 }, (_, i) =>
        baseSession({
          id: `e-${i}`,
          workspaceId: 'ws-1',
          chatMode: 'work',
          status: 'idle',
          unread: i === 7,
          updatedAt: now - i * 1000,
        }),
      ),
      baseSession({
        id: 'e-7-child',
        parentId: 'e-7',
        workspaceId: 'ws-1',
        chatMode: 'work',
        status: 'idle',
        updatedAt: now - 9000,
      }),
    ];
    await act(async () => {
      useSidebarLayoutStore.setState({ collapsedBranches: new Set(['e-7']), groupVisibleLimits: {} });
      useChatStore.setState({ sessions: exemptCollapsedSessions, activeSessionId: null, sidebarReveal: null });
    });
    expect(container.querySelector('[data-session-id="e-7"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="e-7-child"]')).toBeNull();
    const e7Chevron = container.querySelector('[data-session-id="e-7"] svg.lucide-chevron-right')?.closest('button');
    expect(e7Chevron).toBeTruthy();
    // 展开前 e-0..e-7 全可见且 e-7-child 折叠在 e-7 下，无「展开剩余」按钮
    expect([...container.querySelectorAll('button')].some((b) => b.textContent?.includes('展开剩余'))).toBe(false);
    await act(async () => {
      e7Chevron!.click();
    });
    // 按编排行数限流：展开 e-7 后已读子行进入可展开队列（「展开剩余 1 条」），再点展开即可见
    expect(useSidebarLayoutStore.getState().collapsedBranches.has('e-7')).toBe(false);
    const eMore = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('展开剩余 1 条'));
    expect(eMore).toBeTruthy();
    await act(async () => {
      eMore!.click();
    });
    expect(container.querySelector('[data-session-id="e-7-child"]')).not.toBeNull();

    // 跳过空档台阶：20 条且索引 7..16 全未读 → 文案为「展开剩余 3 条」（不报「展开 10 条（剩余 3 条）」），一次点击全部露出
    const stepSkipSessions = Array.from({ length: 20 }, (_, i) =>
      baseSession({
        id: `k-${i}`,
        workspaceId: 'ws-1',
        chatMode: 'work',
        status: 'idle',
        unread: i >= 7 && i <= 16,
        updatedAt: now - i * 1000,
      }),
    );
    await act(async () => {
      useSidebarLayoutStore.setState({ collapsedBranches: new Set(), groupVisibleLimits: {} });
      useChatStore.setState({ sessions: stepSkipSessions, activeSessionId: null, sidebarReveal: null });
    });
    expect(container.querySelector('[data-session-id="k-16"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="k-17"]')).toBeNull();
    const skipBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('展开剩余 3 条'));
    expect(skipBtn).toBeTruthy();
    await act(async () => {
      skipBtn!.click();
    });
    expect(container.querySelector('[data-session-id="k-17"]')).not.toBeNull();
    expect(container.querySelector('[data-session-id="k-19"]')).not.toBeNull();

    // reveal 命中已豁免可见的未读行时不得放大 groupVisibleLimits；命中隐藏已读行时才放大
    await act(async () => {
      useSidebarLayoutStore.setState({ collapsedBranches: new Set(), groupVisibleLimits: {} });
      useChatStore.setState({
        sessions: Array.from({ length: 12 }, (_, i) =>
          baseSession({
            id: `v-${i}`,
            workspaceId: 'ws-1',
            chatMode: 'work',
            status: 'idle',
            unread: i === 8,
            updatedAt: now - i * 1000,
          }),
        ),
        activeSessionId: null,
        sidebarReveal: { sessionId: 'v-8', nonce: 1 },
      });
    });
    expect(useSidebarLayoutStore.getState().groupVisibleLimits['ws:ws-1']).toBeUndefined();
    await act(async () => {
      useChatStore.setState({ sidebarReveal: { sessionId: 'v-10', nonce: 2 } });
    });
    expect(useSidebarLayoutStore.getState().groupVisibleLimits['ws:ws-1']).toBeGreaterThan(7);

    // 点击/选中分页外的未读行后标已读，当前活动行仍保持可见；切走后才回落折叠尾段
    await act(async () => {
      useSidebarLayoutStore.setState({ collapsedBranches: new Set(), groupVisibleLimits: {} });
      useChatStore.setState({
        sessions: Array.from({ length: 10 }, (_, i) =>
          baseSession({
            id: `a-${i}`,
            workspaceId: 'ws-1',
            chatMode: 'work',
            status: 'idle',
            unread: i === 8,
            updatedAt: now - i * 1000,
          }),
        ),
        activeSessionId: 'a-8',
        sidebarReveal: null,
      });
    });
    expect(container.querySelector('[data-session-id="a-8"]')).not.toBeNull();
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((x) => (x.id === 'a-8' ? { ...x, unread: false } : x)),
      }));
    });
    expect(container.querySelector('[data-session-id="a-8"]')).not.toBeNull();
    await act(async () => {
      useChatStore.setState({ activeSessionId: 'a-0' });
    });
    expect(container.querySelector('[data-session-id="a-8"]')).toBeNull();
  });
});
