// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import Sidebar from './Sidebar';
import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useXAgentStore } from '../store/xagentStore';
import type { SessionMeta, WorkspaceInfo } from '@shared/types';
import { activityRace } from '../../../../test/sessionActivityHookFixture';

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
  cwd: 'D:\\repo\\alpha',
  chatMode: 'work',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: false,
  ...overrides,
});

describe('Sidebar 桌面端折叠态左侧图标天体星轨 (PlanetOrbit)', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useRaceStore.setState({ races: {} });
    useXAgentStore.setState({ parentSignals: {} });
    useChatStore.setState({
      sessions: [],
      sending: {},
      dispatching: {},
      ui: {},
      archivedOpen: false,
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [],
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

  const renderSidebar = async (): Promise<void> => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<Sidebar />);
    });
  };

  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el, '待点击元素应存在').toBeTruthy();
    await act(async () => {
      (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  it('工作区折叠态：空闲时不挂星轨；有会话处于 running 时挂载 PlanetOrbit 星轨并点亮 text-accent', async () => {
    const ws: WorkspaceInfo = {
      id: 'ws-demo',
      name: 'workspace',
      folders: ['D:\\repo\\alpha', 'D:\\repo\\beta'],
      createdAt: 100,
    };

    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        workspaces: [ws],
      },
      sessions: [baseSession({ id: 's-1', workspaceId: 'ws-demo', status: 'running' })],
    });

    await renderSidebar();

    // 找到工作区按钮（名字为 workspace）
    const wsBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('workspace'));
    expect(wsBtn, '应渲染工作区按钮').toBeTruthy();

    // 初始状态为展开态，组头不挂星轨
    expect(wsBtn!.querySelector('.engine-orbit-ring')).toBeNull();

    // 点击折叠
    await click(wsBtn);

    // 折叠且有任务在跑：左侧图标挂载微缩 PlanetOrbit 星轨
    const orbit = wsBtn!.querySelector('.engine-orbit-ring');
    expect(orbit, '折叠且在跑时应挂载星轨').toBeTruthy();
    const circle = wsBtn!.querySelector('circle[stroke="var(--accent)"]');
    expect(circle, '应包含引力虚线圆').toBeTruthy();

    // 图标带有 text-accent
    const icon = wsBtn!.querySelector('svg.text-accent');
    expect(icon).toBeTruthy();

    // 再次点击展开：星轨静默收回
    await click(wsBtn);
    expect(wsBtn!.querySelector('.engine-orbit-ring')).toBeNull();
  });

  it('工作区折叠态：会话处于 dispatching 投递在途时同样激活星轨', async () => {
    const ws: WorkspaceInfo = {
      id: 'ws-demo',
      name: 'workspace',
      folders: ['D:\\repo\\alpha'],
      createdAt: 100,
    };

    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        workspaces: [ws],
      },
      sessions: [baseSession({ id: 's-1', workspaceId: 'ws-demo', status: 'idle' })],
      dispatching: { 's-1': true },
    });

    await renderSidebar();

    const wsBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('workspace'));
    expect(wsBtn).toBeTruthy();

    // 折叠
    await click(wsBtn);

    // 投递在途触发星轨
    expect(wsBtn!.querySelector('.engine-orbit-ring')).toBeTruthy();
  });

  it('项目组折叠态：空闲时不挂星轨；有会话在跑时左侧 Folder 挂载 PlanetOrbit 星轨', async () => {
    useChatStore.setState({
      sessions: [baseSession({ id: 's-1', cwd: 'D:\\projects\\alpha', workspaceId: undefined, status: 'running' })],
    });

    await renderSidebar();

    // 找到项目按钮
    const projBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('alpha'));
    expect(projBtn, '应渲染项目组按钮').toBeTruthy();

    // 初始展开态：无星轨
    expect(projBtn!.querySelector('.engine-orbit-ring')).toBeNull();

    // 点击折叠
    await click(projBtn);

    // 折叠在跑：挂载星轨
    expect(projBtn!.querySelector('.engine-orbit-ring')).toBeTruthy();

    // 展开：收回星轨
    await click(projBtn);
    expect(projBtn!.querySelector('.engine-orbit-ring')).toBeNull();
  });

  it('工作区折叠态：宿主赛马 running 激活星轨；awaiting/interrupted 不激活（独立相位）', async () => {
    const ws: WorkspaceInfo = {
      id: 'ws-race',
      name: 'race-workspace',
      folders: ['D:\\repo\\race'],
      createdAt: 100,
    };
    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        workspaces: [ws],
      },
      sessions: [baseSession({ id: 'host', workspaceId: 'ws-race', status: 'idle' })],
    });

    useRaceStore.setState({
      races: { rp: activityRace({ id: 'rp', host: 'host', stage: 'planning', updatedAt: 100 }) },
    });
    await renderSidebar();
    const wsBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('race-workspace'));
    expect(wsBtn).toBeTruthy();
    await click(wsBtn);
    expect(wsBtn!.querySelector('.engine-orbit-ring'), '赛马 running 折叠应挂星轨').toBeTruthy();
    await click(wsBtn);

    // awaitingDecision：等待人工，不亮运行星轨
    useRaceStore.setState({
      races: {
        ra: activityRace({
          id: 'ra',
          host: 'host',
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 200,
        }),
      },
    });
    await act(async () => {});
    await click(wsBtn);
    expect(wsBtn!.querySelector('.engine-orbit-ring'), '赛马 awaiting 不应亮运行星轨').toBeNull();
    expect(wsBtn!.querySelector('.bg-warn'), '赛马 awaiting 应显示折叠组警示点').not.toBeNull();
    await click(wsBtn);

    // interrupted：独立打断相位，同样不亮运行星轨
    useRaceStore.setState({
      races: {
        ri: activityRace({ id: 'ri', host: 'host', stage: 'building', interrupted: true, updatedAt: 300 }),
      },
    });
    await act(async () => {});
    await click(wsBtn);
    expect(wsBtn!.querySelector('.engine-orbit-ring'), '赛马 interrupted 不应亮运行星轨').toBeNull();
    expect(wsBtn!.querySelector('.bg-warn'), '赛马 interrupted 应显示折叠组警示点').not.toBeNull();
  });

  it('工作区图标跨端同构：展开与折叠态均恒定为 Layers 图标（不退化为普通 FolderOpen 丢失身份）', async () => {
    const ws: WorkspaceInfo = {
      id: 'ws-demo',
      name: 'workspace',
      folders: ['D:\\repo\\alpha'],
      createdAt: 100,
    };

    useChatStore.setState({
      settings: {
        ...useChatStore.getState().settings!,
        workspaces: [ws],
      },
      sessions: [baseSession({ id: 's-1', workspaceId: 'ws-demo' })],
    });

    await renderSidebar();

    const wsBtn = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('workspace'));
    expect(wsBtn).toBeTruthy();

    // 展开态：图标是 Layers 且绝不包含 FolderOpen / Folder
    expect(wsBtn!.querySelector('svg.lucide-layers'), '展开态应保持 Layers 图标').toBeTruthy();
    expect(wsBtn!.querySelector('svg.lucide-folder-open'), '展开态不应退化为 FolderOpen').toBeNull();

    // 点击折叠
    await click(wsBtn);

    // 折叠态：依然是 Layers 图标，不退化为 FolderGit2 或普通 Folder
    expect(wsBtn!.querySelector('svg.lucide-layers'), '折叠态应保持 Layers 图标').toBeTruthy();
    expect(wsBtn!.querySelector('svg.lucide-folder-git-2')).toBeNull();
  });
});
