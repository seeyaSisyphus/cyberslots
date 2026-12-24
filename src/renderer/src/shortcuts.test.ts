// @vitest-environment jsdom
// 需要 jsdom：shortcuts 的依赖链（chatStore → logger.ts 等）模块级访问 window。

import { act, createElement, Fragment, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';

import {
  resetPlanWorktreeIsolateCacheForTest,
  usePlanWorktreeIsolate,
  type UsePlanWorktreeIsolateResult,
} from './hooks/usePlanWorktreeIsolate';
import { DEFAULT_FILTER, useChatStore } from './store/chatStore';
import { useRaceStore } from './store/raceStore';
import { useSidebarLayoutStore } from './store/sidebarLayoutStore';
import type { RaceGroup } from '@shared/race';
import { makeTestRaceViewModel } from '../../../test/raceViewModelFixture';
import { installGlobalShortcuts, orderedSessionIds, registerComposerHandler } from './shortcuts';
import { useEscClose } from './hooks/useEscClose';
import PopoverSurface from './components/PopoverSurface';
import DialogFrame from './components/DialogFrame';
import LayerRoot from './layers/LayerRoot';
import { reset as resetLayerStore } from './layers/layerStore';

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
        activeSessionId: prev.activeSessionId,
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
        shellView: null,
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
        shellView: prev.shellView,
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
        activeSessionId: prev.activeSessionId,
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

      // 超出默认上限的未读会话直接可见并进入快捷键导航序列
      useChatStore.setState({
        sessions: many.map((m, i) => (i === 9 ? { ...m, unread: true } : m)),
      });
      expect(orderedSessionIds()).toEqual([...many.slice(0, 7).map((m) => m.id), 'm9']);
      // 选中后即使已标已读，当前活动会话仍留在导航序列；切走后才退出
      useChatStore.setState({ sessions: many, activeSessionId: 'm9' });
      expect(orderedSessionIds()).toEqual([...many.slice(0, 7).map((m) => m.id), 'm9']);
      useChatStore.setState({ activeSessionId: 'm0' });
      expect(orderedSessionIds()).toEqual(many.slice(0, 7).map((m) => m.id));

      useSidebarLayoutStore.setState({ groupVisibleLimits: { 'ws:ws-many': 12 } });
      expect(orderedSessionIds()).toEqual(many.map((m) => m.id));
    } finally {
      useSidebarLayoutStore.setState({ groupVisibleLimits: {}, collapsedBranches: new Set() });
      useChatStore.setState({
        sessions: prev.sessions,
        activeSessionId: prev.activeSessionId,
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
        activeSessionId: prev.activeSessionId,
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

describe('快捷键数字审批应答 · planWorktreeIsolate 在途锁定', () => {
  it('planWt.busy 期间按 1 不调用 sessionAnswerPermission 也不路由进输入框（事件被 preventDefault）', async () => {
    const prevChat = useChatStore.getState();
    const prevRace = useRaceStore.getState();
    const prevCyberslots = window.cyberslots;
    resetPlanWorktreeIsolateCacheForTest();

    let resolveImpl!: (v: unknown) => void;
    const implPromise = new Promise((res) => {
      resolveImpl = res;
    });
    const answerSpy = vi.fn(async () => undefined);
    const precheckSpy = vi.fn(async () => ({
      eligible: true,
      changedCount: 0,
      nonGitFolders: [],
      baseBranches: ['main'],
      sourceDirtyCount: 0,
    }));
    const implSpy = vi.fn(() => implPromise);
    window.cyberslots = {
      ...(window.cyberslots ?? {}),
      sessionAnswerPermission: answerSpy,
      worktreeIsolatePrecheck: precheckSpy,
      worktreeImplementPlanInWorktree: implSpy,
      sessionMarkRead: vi.fn(async () => undefined),
      sessionMessagesGet: vi.fn(async () => []),
      sessionWarmUp: vi.fn(async () => undefined),
    } as typeof window.cyberslots;

    const sid = 's-plan-busy-key';
    useRaceStore.setState({ activeRaceId: null });
    useChatStore.setState({
      sessions: [meta(sid, { chatMode: 'work', cwd: '/repo', status: 'awaiting', planMode: true })],
      ui: {
        [sid]: {
          messages: [
            {
              id: 'perm-1',
              kind: 'permission',
              createdAt: 1,
              turnId: 1,
              requestId: 'req-plan-1',
              title: 'ExitPlanMode',
              planReview: true,
              options: [{ optionId: 'allow', name: '批准并实施', kind: 'allow_once' }],
            },
          ],
          models: { current: 'gpt-5', available: [] },
          modes: { current: 'default', available: ['default'], planMode: true },
          commands: [],
        },
      },
      activeSessionId: sid,
      snoozedDecisions: {},
      shellView: null,
      sidebarSearchOpen: false,
    });

    const insertSpy = vi.fn();
    const focusSpy = vi.fn();
    const unregisterComposer = registerComposerHandler({ focus: focusSpy, insertText: insertSpy });

    let latest!: UsePlanWorktreeIsolateResult;
    function PlanWtProbe(): null {
      const res = usePlanWorktreeIsolate({ sessionId: sid, enabled: true, planRequestId: 'req-plan-1' });
      useEffect(() => {
        latest = res;
      });
      return null;
    }

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const uninstall = installGlobalShortcuts();

    try {
      await act(async () => {
        root.render(createElement(PlanWtProbe));
      });
      await act(async () => {
        for (let i = 0; i < 6; i++) await Promise.resolve();
      });
      expect(latest.eligible).toBe(true);

      let runPromise!: Promise<void>;
      await act(async () => {
        runPromise = latest.implementInWorktree();
      });
      expect(latest.busy).toBe(true);

      const ev = new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true });
      window.dispatchEvent(ev);

      expect(ev.defaultPrevented).toBe(true);
      expect(answerSpy).not.toHaveBeenCalled();
      expect(insertSpy).not.toHaveBeenCalled();

      await act(async () => {
        resolveImpl({
          meta: meta('s-plan-wt-new', { chatMode: 'work', cwd: '/wt/plan' }),
          warnings: [],
          stage: 'dispatched',
        });
        await runPromise;
      });
      expect(latest.busy).toBe(false);

      // 隔离完成后若切回存在待审批的原会话，数字键恢复正常应答
      useChatStore.setState({ activeSessionId: sid });
      const evAfter = new KeyboardEvent('keydown', { key: '1', bubbles: true, cancelable: true });
      window.dispatchEvent(evAfter);
      expect(evAfter.defaultPrevented).toBe(true);
      expect(answerSpy).toHaveBeenCalledTimes(1);
      expect(answerSpy).toHaveBeenCalledWith({
        sessionId: sid,
        requestId: 'req-plan-1',
        optionId: 'allow',
        note: undefined,
      });
    } finally {
      uninstall();
      unregisterComposer();
      await act(async () => {
        root.unmount();
      });
      host.remove();
      resetPlanWorktreeIsolateCacheForTest();
      window.cyberslots = prevCyberslots;
      useChatStore.setState(prevChat);
      useRaceStore.setState(prevRace);
    }
  });

  it('macOS 下 Cmd+L 聚焦输入框；可编辑区内的 Ctrl+K Emacs 键不被当成取消回答吞掉', () => {
    const prevCyberslots = window.cyberslots;
    const prevChat = useChatStore.getState();
    const cancelSpy = vi.fn();
    const focusSpy = vi.fn();
    const unregisterComposer = registerComposerHandler({ focus: focusSpy, insertText: vi.fn() });
    window.cyberslots = { ...(prevCyberslots ?? {}), platform: 'darwin' } as typeof window.cyberslots;
    useChatStore.setState({
      sessions: [meta('s-mac', { status: 'running' })],
      activeSessionId: 's-mac',
      cancel: cancelSpy as never,
      cancelling: {},
      sending: {},
      shellView: null,
      sidebarSearchOpen: false,
    });
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    const uninstall = installGlobalShortcuts();
    try {
      const emacsCtrlK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
      input.dispatchEvent(emacsCtrlK);
      expect(emacsCtrlK.defaultPrevented).toBe(false);
      expect(cancelSpy).not.toHaveBeenCalled();

      const cmdL = new KeyboardEvent('keydown', { key: 'l', metaKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(cmdL);
      expect(cmdL.defaultPrevented).toBe(true);
      expect(focusSpy).toHaveBeenCalledTimes(1);
    } finally {
      uninstall();
      unregisterComposer();
      input.remove();
      window.cyberslots = prevCyberslots;
      useChatStore.setState(prevChat);
    }
  });
});

describe('快捷键 Ctrl/Cmd+; · 打开提示词选择器', () => {
  function setupPromptShortcut(platform: 'linux' | 'darwin' = 'linux') {
    const prevCyberslots = window.cyberslots;
    const prevChat = useChatStore.getState();
    const prevRace = useRaceStore.getState();
    window.cyberslots = { ...(prevCyberslots ?? {}), platform } as typeof window.cyberslots;
    useChatStore.setState({
      sessions: [meta('s-prompt-shortcut')],
      activeSessionId: 's-prompt-shortcut',
      shellView: null,
      onboardingOpen: false,
      sidebarSearchOpen: false,
      missionZoomSessionId: null,
    });
    useRaceStore.setState({ activeRaceId: null, setupOpen: false, tuneOpen: false });

    const openPrompts = vi.fn(() => true);
    const insertText = vi.fn();
    const unregister = registerComposerHandler({ focus: vi.fn(), insertText, openPrompts });
    const composer = document.createElement('div');
    composer.dataset.composerInput = '';
    const input = document.createElement('textarea');
    composer.appendChild(input);
    const outside = document.createElement('textarea');
    const terminal = document.createElement('div');
    terminal.className = 'xterm';
    const codeMirror = document.createElement('div');
    codeMirror.className = 'cm-editor';
    document.body.append(composer, outside, terminal, codeMirror);
    const uninstall = installGlobalShortcuts();

    return {
      openPrompts,
      insertText,
      input,
      outside,
      terminal,
      codeMirror,
      cleanup: () => {
        uninstall();
        unregister();
        composer.remove();
        outside.remove();
        terminal.remove();
        codeMirror.remove();
        window.cyberslots = prevCyberslots;
        useChatStore.setState(prevChat);
        useRaceStore.setState(prevRace);
      },
    };
  }

  it('Ctrl+; 仅在输入框内唤起，并屏蔽重复、IME、其他编辑区与覆盖层', () => {
    const ctx = setupPromptShortcut();
    try {
      const dispatch = (target: Element, init: KeyboardEventInit = {}) => {
        const event = new KeyboardEvent('keydown', {
          key: ';',
          ctrlKey: true,
          bubbles: true,
          cancelable: true,
          ...init,
        });
        target.dispatchEvent(event);
        return event;
      };

      const openedEvent = dispatch(ctx.input);
      expect(openedEvent.defaultPrevented).toBe(true);
      expect(ctx.openPrompts).toHaveBeenCalledTimes(1);
      expect(ctx.insertText).not.toHaveBeenCalled();

      dispatch(ctx.input, { repeat: true });
      dispatch(ctx.input, { isComposing: true });
      dispatch(ctx.outside);
      dispatch(ctx.terminal);
      dispatch(ctx.codeMirror);
      expect(ctx.openPrompts).toHaveBeenCalledTimes(1);

      useChatStore.setState({ shellView: { kind: 'settings' } });
      dispatch(ctx.input);
      expect(ctx.openPrompts).toHaveBeenCalledTimes(1);

      useChatStore.setState({ shellView: null });
      ctx.openPrompts.mockReturnValue(false);
      const lockedEvent = new KeyboardEvent('keydown', {
        key: ';', ctrlKey: true, bubbles: true, cancelable: true,
      });
      ctx.input.dispatchEvent(lockedEvent);
      expect(ctx.openPrompts).toHaveBeenCalledTimes(2);
      expect(lockedEvent.defaultPrevented).toBe(false);
    } finally {
      ctx.cleanup();
    }
  });

  it('macOS 使用 Cmd+;，不把输入框内的 Ctrl+; 当成提示词快捷键', () => {
    const ctx = setupPromptShortcut('darwin');
    try {
      const cmdEvent = new KeyboardEvent('keydown', {
        key: ';', metaKey: true, bubbles: true, cancelable: true,
      });
      ctx.input.dispatchEvent(cmdEvent);
      expect(cmdEvent.defaultPrevented).toBe(true);
      expect(ctx.openPrompts).toHaveBeenCalledTimes(1);

      const ctrlEvent = new KeyboardEvent('keydown', {
        key: ';', ctrlKey: true, bubbles: true, cancelable: true,
      });
      ctx.input.dispatchEvent(ctrlEvent);
      expect(ctrlEvent.defaultPrevented).toBe(false);
      expect(ctx.openPrompts).toHaveBeenCalledTimes(1);
    } finally {
      ctx.cleanup();
    }
  });
});

describe('快捷键 Ctrl/Cmd+O · 详细过程（CLI 风格）临时切换', () => {
  const TOGGLE_SID = 's-verbose';

  it('Ctrl+O 切换当前活动会话；输入框内也生效并 preventDefault（不插入字符）', () => {
    const prev = useChatStore.getState();
    const toggleSpy = vi.fn(() => 'verbose' as const);
    useChatStore.setState({
      sessions: [meta(TOGGLE_SID)],
      activeSessionId: TOGGLE_SID,
      shellView: null,
      sidebarSearchOpen: false,
      toggleFoldProfile: toggleSpy as never,
    });
    const input = document.createElement('textarea');
    document.body.appendChild(input);
    const uninstall = installGlobalShortcuts();
    try {
      const ev = new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true });
      input.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(true);
      expect(toggleSpy).toHaveBeenCalledWith(TOGGLE_SID);
    } finally {
      uninstall();
      input.remove();
      useChatStore.setState(prev);
    }
  });

  it('终端 / CodeMirror / store 级覆盖层打开时不生效', () => {
    const prev = useChatStore.getState();
    const toggleSpy = vi.fn(() => 'verbose' as const);
    useChatStore.setState({
      sessions: [meta(TOGGLE_SID)],
      activeSessionId: TOGGLE_SID,
      shellView: null,
      sidebarSearchOpen: false,
      toggleFoldProfile: toggleSpy as never,
    });
    const terminal = document.createElement('div');
    terminal.className = 'xterm';
    document.body.appendChild(terminal);
    const cm = document.createElement('div');
    cm.className = 'cm-editor';
    document.body.appendChild(cm);
    const uninstall = installGlobalShortcuts();
    try {
      for (const host of [terminal, cm]) {
        const ev = new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true });
        host.dispatchEvent(ev);
        expect(ev.defaultPrevented).toBe(false);
      }
      expect(toggleSpy).not.toHaveBeenCalled();

      // store 级覆盖层（设置页等弹窗）打开时让位。
      useChatStore.setState({ shellView: { kind: 'settings' } });
      const overlayEv = new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(overlayEv);
      expect(overlayEv.defaultPrevented).toBe(false);
      expect(toggleSpy).not.toHaveBeenCalled();
    } finally {
      uninstall();
      terminal.remove();
      cm.remove();
      useChatStore.setState(prev);
    }
  });
});

describe('macOS 修饰键文案与链接放大语义', () => {
  it('formatShortcutText 在 darwin 下把 Alt/Ctrl+Shift/Ctrl 转为 ⌥/⌘⇧/⌘，非 darwin 保持原样', async () => {
    const { formatShortcutText, isExpandLinkModifiers } = await import('./shortcuts');
    const hintZh = '输入 URL 开始预览；终端链接 Alt+点击 在此打开，Ctrl+Shift+点击 打开并放大';
    const hintEn = 'Enter a URL to preview; Alt+click a terminal link to open here, Ctrl+Shift+click to open expanded';
    expect(formatShortcutText(hintZh, false)).toBe(hintZh);
    expect(formatShortcutText(hintZh, true)).toBe(
      '输入 URL 开始预览；终端链接 ⌥+点击 在此打开，⌘⇧+点击 打开并放大',
    );
    expect(formatShortcutText(hintEn, true)).toBe(
      'Enter a URL to preview; ⌥+click a terminal link to open here, ⌘⇧+click to open expanded',
    );
    expect(formatShortcutText('搜索 (Ctrl+Shift+F)', true)).toBe('搜索 (⌘⇧F)');
    expect(formatShortcutText('自动换行 (Alt+Z)', true)).toBe('自动换行 (⌥Z)');
    expect(formatShortcutText('Alt+点击 / Ctrl+点击：用系统默认浏览器打开', true)).toBe(
      '⌥+点击 / ⌘+点击：用系统默认浏览器打开',
    );
    expect(formatShortcutText('发送 (Ctrl+Enter)', true)).toBe('发送 (⌘+Enter)');
    expect(formatShortcutText('Ctrl/Cmd+O 切换', true)).toBe('Ctrl/Cmd+O 切换');

    // darwin 下支持 Cmd+Shift+Click 与 Ctrl+Shift+Click，普通 Cmd+Click 仍走系统浏览器
    expect(isExpandLinkModifiers({ altKey: false, ctrlKey: false, metaKey: true, shiftKey: true }, true)).toBe(true);
    expect(isExpandLinkModifiers({ altKey: false, ctrlKey: true, metaKey: false, shiftKey: true }, true)).toBe(true);
    expect(isExpandLinkModifiers({ altKey: false, ctrlKey: false, metaKey: true, shiftKey: false }, true)).toBe(false);
    expect(isExpandLinkModifiers({ altKey: false, ctrlKey: false, metaKey: true, shiftKey: true }, false)).toBe(false);
    expect(isExpandLinkModifiers({ altKey: false, ctrlKey: true, metaKey: false, shiftKey: true }, false)).toBe(true);
  });
});

describe('快捷键与 legacy 菜单 / Popover 隔离（K2）', () => {
  it('Quick Zoom / 会话内打开 useEscClose 菜单或 PopoverSurface 时屏蔽 Ctrl+K / Ctrl+O', async () => {
    const prev = useChatStore.getState();
    const cancelSpy = vi.fn().mockResolvedValue(undefined);
    const toggleSpy = vi.fn(() => 'verbose' as const);
    resetLayerStore();
    useRaceStore.setState({ activeRaceId: null, setupOpen: false, tuneOpen: false });
    useChatStore.setState({
      sessions: [meta('s-zoom-k2', { status: 'running' })],
      activeSessionId: null,
      homeView: 'dashboard',
      missionZoomSessionId: 's-zoom-k2',
      shellView: null,
      sidebarSearchOpen: false,
      cancelling: {},
      sending: {},
      cancelSession: cancelSpy,
      toggleFoldProfile: toggleSpy as never,
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const focusSpy = vi.fn();
    const unregisterComposer = registerComposerHandler({ focus: focusSpy, insertText: vi.fn() });
    const uninstall = installGlobalShortcuts();

    function Harness({
      menu,
      pop,
      leaving = false,
      zoomOpen = true,
    }: {
      menu: boolean;
      pop: boolean;
      leaving?: boolean;
      zoomOpen?: boolean;
    }): JSX.Element {
      const btnRef = { current: host };
      useEscClose(menu, () => {});
      const popover = createElement(PopoverSurface, {
        open: pop,
        leaving,
        anchorRef: btnRef,
        source: 'test.k2',
        children: createElement('div', null, 'menu'),
      });
      return createElement(
        Fragment,
        null,
        createElement(LayerRoot, { scope: 'window' }),
        zoomOpen
          ? createElement(DialogFrame, {
              open: true,
              onClose: () => {},
              source: 'mission.quickZoom',
              ariaLabel: 'zoom',
              children: popover,
            })
          : popover,
      );
    }

    try {
      // 1. 仅 Quick Zoom 打开，无菜单/Popover：Ctrl+L / Ctrl+O / Ctrl+K 生效
      await act(async () => {
        root.render(createElement(Harness, { menu: false, pop: false }));
      });
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true }));
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(toggleSpy).toHaveBeenCalledTimes(1);

      // 2. Quick Zoom 内打开 useEscClose 菜单：屏蔽 Ctrl+L / Ctrl+K / Ctrl+O
      await act(async () => {
        root.render(createElement(Harness, { menu: true, pop: false }));
      });
      const evL1 = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true });
      const evK1 = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
      const evO1 = new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(evL1);
      window.dispatchEvent(evK1);
      window.dispatchEvent(evO1);
      expect(evL1.defaultPrevented).toBe(false);
      expect(evK1.defaultPrevented).toBe(false);
      expect(evO1.defaultPrevented).toBe(false);
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(toggleSpy).toHaveBeenCalledTimes(1);

      // 3. Quick Zoom 内打开 PopoverSurface：屏蔽 Ctrl+L / Ctrl+K / Ctrl+O
      await act(async () => {
        root.render(createElement(Harness, { menu: false, pop: true }));
      });
      const evL2 = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true });
      const evK2 = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
      const evO2 = new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(evL2);
      window.dispatchEvent(evK2);
      window.dispatchEvent(evO2);
      expect(evL2.defaultPrevented).toBe(false);
      expect(evK2.defaultPrevented).toBe(false);
      expect(evO2.defaultPrevented).toBe(false);
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(cancelSpy).not.toHaveBeenCalled();
      expect(toggleSpy).toHaveBeenCalledTimes(1);

      // 4. ChatView 场景（activeSessionId 非空，无 Quick Zoom）打开 useEscClose 菜单 / PopoverSurface 时同样屏蔽 Ctrl+L / Ctrl+O / Ctrl+K
      const cancelActiveSpy = vi.fn().mockResolvedValue(undefined);
      useChatStore.setState({
        sessions: [meta('s-chat-k2', { status: 'running' })],
        activeSessionId: 's-chat-k2',
        homeView: 'new-session',
        missionZoomSessionId: null,
        cancel: cancelActiveSpy,
      });

      await act(async () => {
        root.render(createElement(Harness, { menu: true, pop: false, zoomOpen: false }));
      });
      const chatMenuL = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true });
      const chatMenuO = new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true });
      const chatMenuK = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(chatMenuL);
      window.dispatchEvent(chatMenuO);
      window.dispatchEvent(chatMenuK);
      expect(chatMenuL.defaultPrevented).toBe(false);
      expect(chatMenuO.defaultPrevented).toBe(false);
      expect(chatMenuK.defaultPrevented).toBe(false);
      expect(focusSpy).toHaveBeenCalledTimes(1);
      expect(toggleSpy).toHaveBeenCalledTimes(1);
      expect(cancelActiveSpy).not.toHaveBeenCalled();

      await act(async () => {
        root.render(createElement(Harness, { menu: false, pop: true, zoomOpen: false }));
      });
      const chatPopL = new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(chatPopL);
      expect(chatPopL.defaultPrevented).toBe(false);
      expect(focusSpy).toHaveBeenCalledTimes(1);

      // 离场/关闭后恢复 Ctrl+L / Ctrl+O / Ctrl+K
      await act(async () => {
        root.render(createElement(Harness, { menu: false, pop: true, leaving: true, zoomOpen: false }));
      });
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true }));
      expect(focusSpy).toHaveBeenCalledTimes(2);
      await act(async () => {
        root.render(createElement(Harness, { menu: false, pop: false, zoomOpen: false }));
      });
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'l', ctrlKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, bubbles: true, cancelable: true }));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
      expect(focusSpy).toHaveBeenCalledTimes(3);
      expect(toggleSpy).toHaveBeenCalledTimes(2);
      expect(cancelActiveSpy).toHaveBeenCalledTimes(1);
    } finally {
      unregisterComposer();
      uninstall();
      await act(async () => {
        root.unmount();
      });
      host.remove();
      resetLayerStore();
      useChatStore.setState(prev);
    }
  });
});

describe('快捷键 F5 / Ctrl+R / Cmd+R · 内置浏览器刷新', () => {
  it('右侧「网页」面板展开且未弹出时，F5 / Shift+F5 / Ctrl+R / Ctrl+Shift+R 触发 webReload（含地址栏聚焦态）', () => {
    const prevCyberslots = window.cyberslots;
    const prevChat = useChatStore.getState();
    const prevRace = useRaceStore.getState();
    const sid = 's-web-f5';
    const webReloadSpy = vi.fn(async () => ({ ok: true, sessionId: sid }));
    window.cyberslots = {
      ...(prevCyberslots ?? {}),
      platform: 'linux',
      webReload: webReloadSpy,
    } as typeof window.cyberslots;

    resetLayerStore();
    useRaceStore.setState({ activeRaceId: null, setupOpen: false, tuneOpen: false });
    useChatStore.setState({
      sessions: [meta(sid)],
      activeSessionId: sid,
      rightPanels: { [sid]: { open: true, activeTab: 'web' } },
      webViews: { [sid]: { popped: false } as never },
      shellView: null,
      sidebarSearchOpen: false,
    });

    const addrInput = document.createElement('input');
    document.body.appendChild(addrInput);
    const uninstall = installGlobalShortcuts();
    try {
      const f5 = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
      addrInput.dispatchEvent(f5);
      expect(f5.defaultPrevented).toBe(true);
      expect(webReloadSpy).toHaveBeenLastCalledWith(sid, false);

      const shiftF5 = new KeyboardEvent('keydown', { key: 'F5', shiftKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(shiftF5);
      expect(shiftF5.defaultPrevented).toBe(true);
      expect(webReloadSpy).toHaveBeenLastCalledWith(sid, true);

      const ctrlR = new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, cancelable: true });
      addrInput.dispatchEvent(ctrlR);
      expect(ctrlR.defaultPrevented).toBe(true);
      expect(webReloadSpy).toHaveBeenLastCalledWith(sid, false);

      const ctrlShiftR = new KeyboardEvent('keydown', { key: 'R', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(ctrlShiftR);
      expect(ctrlShiftR.defaultPrevented).toBe(true);
      expect(webReloadSpy).toHaveBeenLastCalledWith(sid, true);

      // repeat 防连刷，但仍拦截默认刷新
      const countBefore = webReloadSpy.mock.calls.length;
      const repeatF5 = new KeyboardEvent('keydown', { key: 'F5', repeat: true, bubbles: true, cancelable: true });
      window.dispatchEvent(repeatF5);
      expect(repeatF5.defaultPrevented).toBe(true);
      expect(webReloadSpy).toHaveBeenCalledTimes(countBefore);
    } finally {
      uninstall();
      addrInput.remove();
      window.cyberslots = prevCyberslots;
      useChatStore.setState(prevChat);
      useRaceStore.setState(prevRace);
    }
  });

  it('macOS 支持 Cmd+R / Cmd+Shift+R；面板未开、非 web tab、已弹出、终端/编辑器或覆盖层打开时让位', () => {
    const prevCyberslots = window.cyberslots;
    const prevChat = useChatStore.getState();
    const prevRace = useRaceStore.getState();
    const sid = 's-web-mac';
    const webReloadSpy = vi.fn(async () => ({ ok: true, sessionId: sid }));
    window.cyberslots = {
      ...(prevCyberslots ?? {}),
      platform: 'darwin',
      webReload: webReloadSpy,
    } as typeof window.cyberslots;

    resetLayerStore();
    useRaceStore.setState({ activeRaceId: null, setupOpen: false, tuneOpen: false });
    useChatStore.setState({
      sessions: [meta(sid)],
      activeSessionId: sid,
      rightPanels: { [sid]: { open: true, activeTab: 'web' } },
      webViews: { [sid]: { popped: false } as never },
      shellView: null,
      sidebarSearchOpen: false,
    });

    const term = document.createElement('div');
    term.className = 'xterm';
    document.body.appendChild(term);
    const uninstall = installGlobalShortcuts();
    try {
      const cmdR = new KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(cmdR);
      expect(cmdR.defaultPrevented).toBe(true);
      expect(webReloadSpy).toHaveBeenLastCalledWith(sid, false);

      // 终端内让位
      const termF5 = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
      term.dispatchEvent(termF5);
      expect(termF5.defaultPrevented).toBe(false);

      // 弹出独立窗时不从主窗拦截
      useChatStore.setState({ webViews: { [sid]: { popped: true } as never } });
      const poppedF5 = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
      window.dispatchEvent(poppedF5);
      expect(poppedF5.defaultPrevented).toBe(false);

      // 非 web tab / 折叠时让位
      useChatStore.setState({
        webViews: { [sid]: { popped: false } as never },
        rightPanels: { [sid]: { open: true, activeTab: 'files' } },
      });
      const filesF5 = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
      window.dispatchEvent(filesF5);
      expect(filesF5.defaultPrevented).toBe(false);

      useChatStore.setState({ rightPanels: { [sid]: { open: false, activeTab: 'web' } } });
      const closedF5 = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
      window.dispatchEvent(closedF5);
      expect(closedF5.defaultPrevented).toBe(false);

      // 覆盖层打开时让位
      useChatStore.setState({
        rightPanels: { [sid]: { open: true, activeTab: 'web' } },
        shellView: { kind: 'settings' },
      });
      const overlayF5 = new KeyboardEvent('keydown', { key: 'F5', bubbles: true, cancelable: true });
      window.dispatchEvent(overlayF5);
      expect(overlayF5.defaultPrevented).toBe(false);
    } finally {
      uninstall();
      term.remove();
      window.cyberslots = prevCyberslots;
      useChatStore.setState(prevChat);
      useRaceStore.setState(prevRace);
    }
  });
});
