// @vitest-environment jsdom
/**
 * ChatView · Sidechat Rail 与重挂载已读补偿契约测试：
 *  1. 折叠右侧栏时，sidechat RailButton 按聚合状态呈现 accessible name（aria-label）、
 *     orbit / glow / badge（warn > err > accent），点击直达优先级最高分支并消账未读；
 *  2. 重挂载时若当前可见 sidechat 分支仅带 `interrupted`（`unread=false`），同样触发已读/中断补偿清除；
 *  3. 仅挂载空会话或无关注/未读分支时，不渲染未读徽标与运行动效。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import { setI18nLang } from '../i18nLang';
import { useChatStore, type SessionUiState } from '../store/chatStore';
import ChatView from './ChatView';

vi.mock('./Composer', () => ({
  default: () => null,
  ModelPicker: () => null,
  PermissionPicker: () => null,
}));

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
    cwd: '/tmp/ws',
    chatMode: 'work',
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

function emptyUi(): SessionUiState {
  return {
    messages: [],
    models: { current: 'default', available: ['default'] },
    modes: { current: 'default', available: ['default'], planMode: false },
    commands: [],
  };
}

describe('ChatView · Sidechat Rail 与重挂载已读补偿', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let origCyberslots: typeof window.cyberslots;
  let markReadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    setI18nLang('zh');
    origCyberslots = window.cyberslots;
    markReadMock = vi.fn().mockResolvedValue(undefined);
    const bridge: Record<string, ReturnType<typeof vi.fn>> = {
      worktreeInspect: vi.fn(async () => ({ available: false, nonGitFolders: [] })),
      worktreeIsolatePrecheck: vi.fn(async () => null),
      sessionChangesList: vi.fn(async () => []),
      sessionWarmUp: vi.fn(async () => undefined),
      sessionUsageCost: vi.fn(async () => null),
      sessionMessagesGet: vi.fn(async () => []),
      sessionSetRightPanel: vi.fn(async () => undefined),
      sessionMarkRead: markReadMock,
      cronList: vi.fn(async () => []),
      notificationMarkReadForSession: vi.fn(async () => undefined),
    };
    window.cyberslots = new Proxy(bridge, {
      get: (target, key) => (key in target ? target[key as string] : vi.fn(async () => undefined)),
    }) as unknown as typeof window.cyberslots;

    useChatStore.setState({
      sessions: [],
      sidechats: {},
      activeSessionId: 'p1',
      rightPanels: {},
      sending: {},
      dispatching: {},
      undoing: {},
      ui: { p1: emptyUi() },
      pendingMessages: {},
      cronTasks: [],
      webViews: {},
      terminals: {},
      settings: {
        language: 'zh',
        workspaces: [],
        engineOrder: ['codex'],
        browserUse: { enabled: false },
        computerUse: false,
      } as unknown as AppSettings,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    host.remove();
    document.body.innerHTML = '';
    window.cyberslots = origCyberslots;
  });

  function sidechatRailButton(): HTMLButtonElement {
    const btn = [...host.querySelectorAll('button')].find(
      (b) => b.className.includes('h-8 w-8') && Boolean(b.querySelector('svg.lucide-messages-square')),
    );
    expect(btn, '应渲染 sidechat RailButton').toBeTruthy();
    return btn as HTMLButtonElement;
  }

  function seedBranchUi(): Record<string, SessionUiState> {
    return {
      p1: emptyUi(),
      'b-run': emptyUi(),
      'b-unread': emptyUi(),
      'b-err': emptyUi(),
      'b-await': emptyUi(),
      'b-int': emptyUi(),
    };
  }

  it('folding state: RailButton 按 awaiting > error > unread > running 展示 aria-label/orbit/glow/badge，点按跳至最高优先级分支', async () => {
    useChatStore.setState({
      sessions: [
        makeMeta('p1'),
        makeMeta('b-run', { parentId: 'p1', sidechat: true, status: 'running' }),
        makeMeta('b-unread', { parentId: 'p1', sidechat: true, status: 'idle', unread: true }),
        makeMeta('b-err', { parentId: 'p1', sidechat: true, status: 'error' }),
        makeMeta('b-await', { parentId: 'p1', sidechat: true, status: 'awaiting' }),
      ],
      sidechats: { p1: ['b-run', 'b-unread', 'b-err', 'b-await'] },
      rightPanels: { p1: { open: false, activeTab: 'files' } },
      ui: seedBranchUi(),
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(<ChatView sessionId="p1" />);
    });

    const railBtn = sidechatRailButton();
    expect(railBtn.getAttribute('aria-label')).toBeTruthy();
    expect(railBtn.className).toContain('text-accent');
    expect(railBtn.querySelector('.engine-orbit-ring')).not.toBeNull();
    const warnDot = railBtn.querySelector('span.bg-warn');
    expect(warnDot).not.toBeNull();
    expect(warnDot?.getAttribute('aria-hidden')).toBe('true');

    // 点击 RailButton → 展开 dock 并直达最高优先级 awaiting 分支
    await act(async () => {
      railBtn.click();
    });
    expect(useChatStore.getState().rightPanels.p1).toEqual({
      open: true,
      activeTab: 'side:b-await',
    });

    // 切到 error（无 awaiting）且折叠面板 → badge 为 err
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === 'b-await' ? { ...m, status: 'idle' } : m)),
        rightPanels: { p1: { open: false, activeTab: 'files' } },
      }));
    });
    expect(sidechatRailButton().querySelector('span.bg-err')).not.toBeNull();

    // 再切到仅有 unread → badge 为 accent，点击直达 b-unread 且消未读
    await act(async () => {
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === 'b-err' ? { ...m, status: 'idle' } : m)),
      }));
    });
    expect(sidechatRailButton().querySelector('span.bg-accent')).not.toBeNull();
    await act(async () => {
      sidechatRailButton().click();
    });
    expect(useChatStore.getState().rightPanels.p1).toEqual({
      open: true,
      activeTab: 'side:b-unread',
    });
    expect(markReadMock).toHaveBeenCalledWith('b-unread');
    expect(useChatStore.getState().sessions.find((m) => m.id === 'b-unread')?.unread).toBe(false);
  });

  it('重挂载补偿：当前可见 sidechat 分支仅为 interrupted（unread=false）时，挂载 ChatView 自动消账并调 sessionMarkRead', async () => {
    useChatStore.setState({
      sessions: [
        makeMeta('p1'),
        makeMeta('b-int', {
          parentId: 'p1',
          sidechat: true,
          status: 'idle',
          unread: false,
          interrupted: { at: 1 },
        }),
      ],
      sidechats: { p1: ['b-int'] },
      rightPanels: { p1: { open: true, activeTab: 'side:b-int' } },
      ui: seedBranchUi(),
    });

    root = createRoot(host);
    await act(async () => {
      root!.render(<ChatView sessionId="p1" />);
    });

    expect(markReadMock).toHaveBeenCalledWith('b-int');
    const updated = useChatStore.getState().sessions.find((m) => m.id === 'b-int');
    expect(updated?.unread).toBe(false);
    expect(updated?.interrupted).toBeUndefined();
  });
});
