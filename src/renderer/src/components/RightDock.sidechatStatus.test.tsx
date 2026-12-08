// @vitest-environment jsdom
/**
 * RightDock · Sidechat 分支 Tab 状态指示测试：
 *  - 运行中 tab 切为 BrandSpinner；
 *  - 待确认 tab 切为脉冲黄色 CircleHelp；
 *  - 报错 tab 切为红色 CircleAlert；
 *  - 非当前激活且未读的 sidechat tab 挂金色圆点（bg-accent），切过去激活后隐退。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AppSettings, SessionMeta } from '@shared/types';
import RightDock from './RightDock';
import { useChatStore } from '../store/chatStore';
import { useRightDockLayoutStore } from '../store/rightDockLayoutStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';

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
    title: id,
    cwd: '/tmp/ws',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...over,
  };
}

describe('RightDock · Sidechat Tab 状态指示', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  let origCyberslots: typeof window.cyberslots;

  beforeEach(() => {
    origCyberslots = window.cyberslots;
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionChangesList: vi.fn(async () => []),
      fsList: vi.fn(async () => []),
      fsGitStatus: vi.fn(async () => ({ modified: [], untracked: [], ignored: [] })),
      sessionMarkRead: vi.fn(async () => undefined),
    };
    useRightDockLayoutStore.setState({ sessionWidths: {} });
    useSidebarLayoutStore.setState({ sidebarWidth: 256 });
    useChatStore.setState({
      sessions: [
        makeMeta('p1'),
        makeMeta('b-run', { parentId: 'p1', sidechat: true, status: 'running' }),
        makeMeta('b-await', { parentId: 'p1', sidechat: true, status: 'awaiting' }),
        makeMeta('b-err', { parentId: 'p1', sidechat: true, status: 'error' }),
        makeMeta('b-unread', { parentId: 'p1', sidechat: true, status: 'idle', unread: true }),
      ],
      activeSessionId: 'p1',
      sidechats: { p1: ['b-run', 'b-await', 'b-err', 'b-unread'] },
      rightPanels: { p1: { open: true, activeTab: 'files' } },
      sending: {},
      dispatching: {},
      undoing: {},
      ui: {},
      settings: {
        language: 'zh',
        engineOrder: ['codex'],
        workspaces: [],
        browser: { tabLimit: 8 },
        browserUse: { enabled: false },
        computerUse: false,
        panelDefaultWidth: 800,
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
    (window as unknown as { cyberslots: unknown }).cyberslots = origCyberslots;
  });

  function tabButton(label: string): HTMLButtonElement {
    const btn = [...host.querySelectorAll('button')].find((b) =>
      [...b.querySelectorAll('span')].some((s) => s.textContent === label),
    );
    expect(btn, `缺少 tab ${label}`).toBeTruthy();
    return btn as HTMLButtonElement;
  }

  it('各状态分支 tab 呈现对应图标与未读金点，真实点击 unread tab 经 setRightPanel 清已读并令金点隐退', async () => {
    const parentMeta = makeMeta('p1');
    function Harness(): JSX.Element {
      const activeTab = useChatStore((s) => s.rightPanels.p1?.activeTab ?? 'files');
      return (
        <RightDock
          sessionId="p1"
          meta={parentMeta}
          activeTab={activeTab}
          terms={[]}
          sidechatIds={['b-run', 'b-await', 'b-err', 'b-unread']}
          creating={false}
          onSelectTab={(tab) => useChatStore.getState().setRightPanel('p1', { activeTab: tab, open: true })}
          onCloseTab={vi.fn()}
          onAddTerminal={vi.fn()}
          onAddSidechat={vi.fn()}
        />
      );
    }
    root = createRoot(host);
    await act(async () => {
      root!.render(<Harness />);
    });

    expect(tabButton('Sidechat 1').querySelector('.brand-sparkle')).not.toBeNull();
    expect(tabButton('Sidechat 2').querySelector('svg.lucide-circle-help')).not.toBeNull();
    expect(tabButton('Sidechat 3').querySelector('svg.lucide-circle-alert')).not.toBeNull();
    const unreadTab = tabButton('Sidechat 4');
    expect(unreadTab.querySelector('svg.lucide-messages-square')).not.toBeNull();
    expect(unreadTab.querySelector('span.bg-accent')).not.toBeNull();

    // 真实点击切换到 Sidechat 4：走 onSelectTab -> setRightPanel -> syncVisibleSidechatRead
    await act(async () => {
      unreadTab.click();
    });
    expect(window.cyberslots.sessionMarkRead).toHaveBeenCalledWith('b-unread');
    expect(useChatStore.getState().rightPanels.p1?.activeTab).toBe('side:b-unread');
    expect(useChatStore.getState().sessions.find((m) => m.id === 'b-unread')?.unread).toBe(false);
    expect(tabButton('Sidechat 4').querySelector('span.bg-accent')).toBeNull();
  });
});
