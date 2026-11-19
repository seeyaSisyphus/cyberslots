// @vitest-environment jsdom
// 需要 jsdom：shortcuts 的依赖链（chatStore → logger.ts 等）模块级访问 window。

import { describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { DEFAULT_FILTER, useChatStore } from './store/chatStore';
import { useRaceStore } from './store/raceStore';
import { useSidebarLayoutStore } from './store/sidebarLayoutStore';
import type { RaceGroup } from '@shared/race';
import { makeTestRaceViewModel } from '../../../test/raceViewModelFixture';
import { installGlobalShortcuts, orderedSessionIds } from './shortcuts';

const meta = (id: string, patch: Partial<SessionMeta> = {}): SessionMeta => ({
  id,
  engine: 'kimi',
  title: `t-${id}`,
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...patch,
});

describe('快捷键会话导航 · 序列只含侧栏成员', () => {
  it('Alt+↑/↓ 与 Alt+N 不跳进 sidechat 分支与赛马角色会话（侧栏不可见成员不入序列）', () => {
    const prev = useChatStore.getState();
    try {
      useChatStore.setState({
        sessions: [
          meta('a', { updatedAt: 3 }),
          meta('sc', { sidechat: true, updatedAt: 2 }),
          meta('rc', { raceId: 'r1', updatedAt: 1 }),
          meta('arch', { archived: true, updatedAt: 4 }),
        ],
        filter: DEFAULT_FILTER,
        worktreePending: {},
      });
      expect(orderedSessionIds()).toEqual(['a']);
    } finally {
      useChatStore.setState({ sessions: prev.sessions, filter: prev.filter, worktreePending: prev.worktreePending });
    }
  });

  it('家族冒泡排序与侧栏同源：不可见 sidechat 子孙的活动把父会话顶到最前', () => {
    const prev = useChatStore.getState();
    try {
      useChatStore.setState({
        sessions: [
          meta('p', { updatedAt: 10 }),
          meta('c', { updatedAt: 50 }),
          meta('sc', { parentId: 'p', sidechat: true, updatedAt: 90 }),
        ],
        filter: DEFAULT_FILTER,
        worktreePending: {},
      });
      expect(orderedSessionIds()).toEqual(['p', 'c']);
    } finally {
      useChatStore.setState({ sessions: prev.sessions, filter: prev.filter, worktreePending: prev.worktreePending });
    }
  });

  it('进行中优先（status 排序）下导航序列与侧栏视觉排序严格同源（含赛马/bgPending/sending 与项目冒泡）', () => {
    const prevChat = useChatStore.getState();
    const prevRace = useRaceStore.getState();
    try {
      useChatStore.setState({
        sessions: [
          meta('idle-new', { cwd: 'D:\\p-idle', chatMode: 'work', status: 'idle', updatedAt: 9000 }),
          meta('race-host', { cwd: 'D:\\p-race', chatMode: 'work', status: 'idle', updatedAt: 100 }),
          meta('bg-proj', { cwd: 'D:\\p-bg', chatMode: 'work', status: 'idle', updatedAt: 500 }),
          meta('chat-idle', { status: 'idle', updatedAt: 8000 }),
          meta('chat-sending', { status: 'idle', updatedAt: 10 }),
        ],
        sending: { 'chat-sending': true },
        dispatching: {},
        ui: { 'bg-proj': { bgPending: { alive: 1, pending: 0 } } } as never,
        filter: { ...DEFAULT_FILTER, sort: 'status' },
        worktreePending: {},
      });
      useRaceStore.setState({
        races: {
          r1: makeTestRaceViewModel({ id: 'r1', parentSessionId: 'race-host', stage: 'judging', updatedAt: 200 } as Partial<RaceGroup>),
        },
      });
      // Projects 组：p-bg(bgRunning=0) > p-race(judging awaiting=1) > p-idle(idle=3)
      // Chats 组：chat-sending(sending=0) > chat-idle(idle=3)
      expect(orderedSessionIds()).toEqual(['bg-proj', 'race-host', 'idle-new', 'chat-sending', 'chat-idle']);
    } finally {
      useChatStore.setState({
        sessions: prevChat.sessions,
        sending: prevChat.sending,
        dispatching: prevChat.dispatching,
        ui: prevChat.ui,
        filter: prevChat.filter,
        worktreePending: prevChat.worktreePending,
      });
      useRaceStore.setState({ races: prevRace.races });
    }
  });
});

describe('快捷键 Alt+W / Alt+P · 二级工作区与项目全量展开折叠', () => {
  it('Alt+W 智能翻转所有二级工作区折叠状态，且展开时联动展开一级大分类', () => {
    const ws1 = { id: 'ws-1', name: 'W1', folders: [], createdAt: 100 };
    const ws2 = { id: 'ws-2', name: 'W2', folders: [], createdAt: 200 };
    const prev = useChatStore.getState();

    useChatStore.setState({
      settings: { ...prev.settings!, workspaces: [ws1, ws2] },
      collapsedWorkspaces: {},
      wsCollapsed: true, // 假设一级之前被折叠
    });

    const uninstall = installGlobalShortcuts();
    try {
      // 初始：全部未折叠（all expanded）
      // 按 Alt+W -> 应当全部折叠
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', altKey: true, bubbles: true }));
      const s1 = useChatStore.getState();
      expect(s1.collapsedWorkspaces['ws-1']).toBe(true);
      expect(s1.collapsedWorkspaces['ws-2']).toBe(true);

      // 再次按 Alt+W -> 应当全部展开，且自动确保一级大分类 wsCollapsed 也变为 false（展开）
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'W', altKey: true, bubbles: true }));
      const s2 = useChatStore.getState();
      expect(s2.collapsedWorkspaces['ws-1']).toBe(false);
      expect(s2.collapsedWorkspaces['ws-2']).toBe(false);
      expect(s2.wsCollapsed).toBe(false);
    } finally {
      uninstall();
      useChatStore.setState(prev);
    }
  });

  it('Alt+P 智能翻转所有二级项目折叠状态，且展开时联动展开一级大分类', () => {
    const prev = useChatStore.getState();
    useChatStore.setState({
      settings: { ...prev.settings!, workspaces: [] },
      sessions: [
        meta('s1', { cwd: 'D:\\proj\\alpha', chatMode: 'work' }),
        meta('s2', { cwd: 'D:\\proj\\beta', chatMode: 'work' }),
      ],
      collapsedProjects: {},
      projCollapsed: true,
    });

    const uninstall = installGlobalShortcuts();
    try {
      // 初始：全部展开 -> 按 Alt+P 全部折叠
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', altKey: true, bubbles: true }));
      const s1 = useChatStore.getState();
      const pAlpha = 'd:/proj/alpha';
      const pBeta = 'd:/proj/beta';
      expect(s1.collapsedProjects[pAlpha]).toBe(true);
      expect(s1.collapsedProjects[pBeta]).toBe(true);

      // 再次按 Alt+P -> 全部展开，且 projCollapsed 变为 false
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p', altKey: true, bubbles: true }));
      const s2 = useChatStore.getState();
      expect(s2.collapsedProjects[pAlpha]).toBe(false);
      expect(s2.collapsedProjects[pBeta]).toBe(false);
      expect(s2.projCollapsed).toBe(false);
    } finally {
      uninstall();
      useChatStore.setState(prev);
    }
  });
});

describe('快捷键 Alt 导航 · 与侧栏真实渲染树序同源', () => {
  it('Pinned → Workspaces → Projects → Chats（组内走分支序），折叠态整段让位', () => {
    const prev = useChatStore.getState();
    const ws = { id: 'ws-1', name: 'W', folders: ['D:\\w'], createdAt: 10 };
    try {
      useChatStore.setState({
        sessions: [
          meta('chat', { updatedAt: 1 }),
          meta('proj', { cwd: 'D:\\proj\\one', chatMode: 'work', updatedAt: 2 }),
          meta('ws-sess', { workspaceId: 'ws-1', chatMode: 'work', updatedAt: 3 }),
          meta('pin', { pinned: true, updatedAt: 4 }),
        ],
        settings: { ...prev.settings!, workspaces: [ws] },
        filter: DEFAULT_FILTER,
        worktreePending: {},
        wsCollapsed: false,
        projCollapsed: false,
        collapsedWorkspaces: {},
        collapsedProjects: {},
      });
      // 旧实现按「单层时间排序」会给 ['pin'?] 之外的跨组乱序；现在严格按渲染树序。
      expect(orderedSessionIds()).toEqual(['pin', 'ws-sess', 'proj', 'chat']);

      // 一级 Workspaces 折叠 → 组内会话退出导航序列（与眼睛看到的顺序一致）。
      useChatStore.setState({ wsCollapsed: true });
      expect(orderedSessionIds()).toEqual(['pin', 'proj', 'chat']);

      // 二级工作区折叠同理。
      useChatStore.setState({ wsCollapsed: false, collapsedWorkspaces: { 'ws-1': true } });
      expect(orderedSessionIds()).toEqual(['pin', 'proj', 'chat']);
    } finally {
      useChatStore.setState({
        sessions: prev.sessions,
        settings: prev.settings,
        filter: prev.filter,
        worktreePending: prev.worktreePending,
        wsCollapsed: prev.wsCollapsed,
        projCollapsed: prev.projCollapsed,
        collapsedWorkspaces: prev.collapsedWorkspaces,
        collapsedProjects: prev.collapsedProjects,
      });
    }
  });
});

describe('快捷键 F2 · 选中会话原位重命名信号', () => {
  it('F2 广播 sidebarRenameRequest（不切走会话）；无选中会话时静默', () => {
    const prev = useChatStore.getState();
    const uninstall = installGlobalShortcuts();
    try {
      useChatStore.setState({
        sessions: [meta('a')],
        activeSessionId: 'a',
        settingsOpen: false,
        usageOpen: false,
        cronOpen: false,
        archivedOpen: false,
        sidebarSearchOpen: false,
      });
      useSidebarLayoutStore.setState({ sidebarRenameRequest: null });
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
      expect(useSidebarLayoutStore.getState().sidebarRenameRequest).toMatchObject({ sessionId: 'a' });
      expect(useChatStore.getState().activeSessionId).toBe('a');

      // 无选中会话：不产生请求（nonce 保持不变）。
      const nonce = useSidebarLayoutStore.getState().sidebarRenameRequest!.nonce;
      useChatStore.setState({ activeSessionId: null });
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'F2', bubbles: true }));
      expect(useSidebarLayoutStore.getState().sidebarRenameRequest!.nonce).toBe(nonce);
    } finally {
      uninstall();
      useChatStore.setState({
        sessions: prev.sessions,
        activeSessionId: prev.activeSessionId,
        settings: prev.settings,
        settingsOpen: prev.settingsOpen,
        usageOpen: prev.usageOpen,
        cronOpen: prev.cronOpen,
        archivedOpen: prev.archivedOpen,
        sidebarSearchOpen: prev.sidebarSearchOpen,
      });
    }
  });
});

describe('快捷键 Alt 导航 · 折叠/分页/分支折叠的会话不可达（可见性同源）', () => {
  it('一级 Pinned / Chats 折叠后不进入序列；再展开恢复', () => {
    const prev = useChatStore.getState();
    try {
      useChatStore.setState({
        sessions: [meta('pin', { pinned: true, updatedAt: 9 }), meta('chat', { updatedAt: 8 })],
        settings: { ...prev.settings!, workspaces: [] },
        filter: DEFAULT_FILTER,
        worktreePending: {},
        wsCollapsed: false,
        projCollapsed: false,
        collapsedWorkspaces: {},
        collapsedProjects: {},
      });
      useSidebarLayoutStore.setState({ pinnedCollapsed: false, chatsCollapsed: false, collapsedBranches: new Set(), groupVisibleLimits: {} });
      expect(orderedSessionIds()).toEqual(['pin', 'chat']);

      useSidebarLayoutStore.setState({ pinnedCollapsed: true });
      expect(orderedSessionIds()).toEqual(['chat']);

      useSidebarLayoutStore.setState({ pinnedCollapsed: false, chatsCollapsed: true });
      expect(orderedSessionIds()).toEqual(['pin']);
    } finally {
      useSidebarLayoutStore.setState({ pinnedCollapsed: false, chatsCollapsed: false, collapsedBranches: new Set(), groupVisibleLimits: {} });
      useChatStore.setState({
        sessions: prev.sessions,
        settings: prev.settings,
        filter: prev.filter,
        worktreePending: prev.worktreePending,
        wsCollapsed: prev.wsCollapsed,
        projCollapsed: prev.projCollapsed,
        collapsedWorkspaces: prev.collapsedWorkspaces,
        collapsedProjects: prev.collapsedProjects,
      });
    }
  });

  it('组内「展开更多」分页遮住的会话不进入序列；放大上限后才可达', () => {
    const prev = useChatStore.getState();
    const w = { id: 'ws-many', name: 'Many', folders: ['D:\\many'], createdAt: 10 };
    const many = Array.from({ length: 12 }, (_, i) =>
      meta(`m${i}`, { workspaceId: 'ws-many', chatMode: 'work', updatedAt: 1000 - i, createdAt: i }),
    );
    try {
      useChatStore.setState({
        sessions: many,
        settings: { ...prev.settings!, workspaces: [w] },
        filter: DEFAULT_FILTER,
        worktreePending: {},
        wsCollapsed: false,
        projCollapsed: false,
        collapsedWorkspaces: {},
        collapsedProjects: {},
      });
      useSidebarLayoutStore.setState({ pinnedCollapsed: false, chatsCollapsed: false, collapsedBranches: new Set(), groupVisibleLimits: {} });
      expect(orderedSessionIds()).toEqual(many.slice(0, 7).map((m) => m.id));

      useSidebarLayoutStore.setState({ groupVisibleLimits: { 'ws:ws-many': 12 } });
      expect(orderedSessionIds()).toEqual(many.map((m) => m.id));
    } finally {
      useSidebarLayoutStore.setState({ groupVisibleLimits: {}, collapsedBranches: new Set() });
      useChatStore.setState({
        sessions: prev.sessions,
        settings: prev.settings,
        filter: prev.filter,
        worktreePending: prev.worktreePending,
        wsCollapsed: prev.wsCollapsed,
        projCollapsed: prev.projCollapsed,
        collapsedWorkspaces: prev.collapsedWorkspaces,
        collapsedProjects: prev.collapsedProjects,
      });
    }
  });

  it('嵌套分支折叠后后代不进入序列', () => {
    const prev = useChatStore.getState();
    try {
      useChatStore.setState({
        sessions: [
          meta('p', { updatedAt: 20 }),
          meta('c', { parentId: 'p', updatedAt: 10 }),
        ],
        settings: { ...prev.settings!, workspaces: [] },
        filter: DEFAULT_FILTER,
        worktreePending: {},
        wsCollapsed: false,
        projCollapsed: false,
        collapsedWorkspaces: {},
        collapsedProjects: {},
      });
      useSidebarLayoutStore.setState({ pinnedCollapsed: false, chatsCollapsed: false, collapsedBranches: new Set(), groupVisibleLimits: {} });
      expect(orderedSessionIds()).toEqual(['p', 'c']);

      useSidebarLayoutStore.setState({ collapsedBranches: new Set(['p']) });
      expect(orderedSessionIds()).toEqual(['p']);
    } finally {
      useSidebarLayoutStore.setState({ collapsedBranches: new Set(), groupVisibleLimits: {} });
      useChatStore.setState({
        sessions: prev.sessions,
        settings: prev.settings,
        filter: prev.filter,
        worktreePending: prev.worktreePending,
        wsCollapsed: prev.wsCollapsed,
        projCollapsed: prev.projCollapsed,
        collapsedWorkspaces: prev.collapsedWorkspaces,
        collapsedProjects: prev.collapsedProjects,
      });
    }
  });
});
