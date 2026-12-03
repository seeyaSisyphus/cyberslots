/**
 * @vitest-environment jsdom
 *
 * HomePage 项目与工作区分组折叠态星轨动效回归：
 *  - 组内会话空闲时：折叠态下左侧图标不挂载星轨；
 *  - 组内有会话处于 running / 投递在途 dispatching / 赛马在跑时：折叠态下左侧图标挂载微缩 PlanetOrbit 星轨动效并点亮金色；
 *  - 展开态（expanded）：静默收起星轨，避免和卡片内部动效重复；
 *  - 会话运行结束（status 变回 idle）：星轨自动退场。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import HomePage, { clearCreateCacheForTest } from './HomePage';
import { useRemoteStore, client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { PublicSettings, SessionSummary } from '../rpc/protocol';
import { makeTestRaceViewModel, toTestRemoteRaceGroup } from '@test/raceViewModelFixture';

const WS = { id: 'ws-demo', name: 'workspace', folderCount: 2 };

function makeSettings(): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['kimi'],
    workspaces: [WS],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 0,
    engineDefaults: {},
  } as unknown as PublicSettings;
}

function makeSession(id: string, title: string, cwd: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    engine: 'kimi',
    title,
    cwd,
    status: 'idle',
    chatMode: 'work',
    modelId: 'k1',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now(),
    ...overrides,
  } as SessionSummary;
}

describe('HomePage 折叠组左侧图标天体星轨动效 (PlanetOrbit)', () => {
  let host: HTMLDivElement;
  let root: Root | null;

  const headerByLabel = (label: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`button[title="${label}"]`);

  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el, '待点击元素应存在').toBeTruthy();
    await act(async () => {
      (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    useI18nStore.setState({ locale: 'zh' });
    clearCreateCacheForTest();
    useRemoteStore.setState({
      sessions: [],
      archivedSessions: [],
      approvals: [],
      crons: [],
      races: [],
      raceViewModels: {},
      dispatching: {},
      settings: makeSettings(),
      sessionsLoaded: true,
      connState: 'ready',
      pendingMerge: {},
      activeSwipeId: null,
      locallyRead: {},
      digests: {},
    });
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [WS];
      if (method === 'worktree.pendingSummary') return {};
      if (method === 'race.list') {
        const vms = Object.values(useRemoteStore.getState().raceViewModels ?? {});
        return vms.length > 0 ? vms.map(toTestRemoteRaceGroup) : (useRemoteStore.getState().races ?? []);
      }
      return {};
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.restoreAllMocks();
  });

  const render = async (): Promise<void> => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<HomePage />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('空闲状态下折叠：左侧图标不挂载星轨动效', async () => {
    useRemoteStore.setState({
      sessions: [makeSession('s1', '任务一', 'D:\\projects\\alpha')],
    });
    await render();

    const header = headerByLabel('alpha');
    expect(header).toBeTruthy();

    // 默认初始可能是展开态，点击切换为折叠态
    await click(header);
    expect(header!.getAttribute('aria-label')).toBe('展开');

    // 折叠且空闲时，左侧图标内不应有 .engine-orbit-ring，且颜色保持 inherit（不亮金色）
    const orbit = header!.querySelector('.engine-orbit-ring');
    expect(orbit).toBeNull();
    const iconSlot = header!.querySelector('span.relative');
    expect(iconSlot?.getAttribute('style')).toContain('color: inherit');
  });

  it('工作区在空闲状态下折叠：左侧图标同样保持中性色（不亮黄色）', async () => {
    useRemoteStore.setState({
      sessions: [makeSession('s1', '任务一', 'D:\\projects\\alpha', { workspaceId: WS.id })],
    });
    await render();

    const header = headerByLabel('workspace');
    expect(header).toBeTruthy();
    await click(header);
    expect(header!.getAttribute('aria-label')).toBe('展开');

    const iconSlot = header!.querySelector('span.relative');
    expect(iconSlot?.getAttribute('style')).toContain('color: inherit');
  });

  it('项目组展开/折叠开合状态机：折叠态呈现 folder，展开态呈现 folderOpen', async () => {
    useRemoteStore.setState({
      sessions: [makeSession('s1', '任务一', 'D:\\projects\\alpha')],
    });
    await render();

    const header = headerByLabel('alpha');
    expect(header).toBeTruthy();

    // 初始状态为展开态，左侧图标呈现 folderOpen 开盖
    const openPath = header!.querySelector('svg path[d*="m6 14"]');
    expect(openPath, '展开态应呈现 folderOpen 开盖文件夹').toBeTruthy();

    // 点击折叠
    await click(header);
    expect(header!.getAttribute('aria-label')).toBe('展开');

    // 折叠态呈现 folder 合上
    const closedPath = header!.querySelector('svg path[d*="M20 20"]');
    expect(closedPath, '折叠态应呈现 folder 合上文件夹').toBeTruthy();
  });

  it('折叠态下组内有会话处于 running：左侧图标挂载 PlanetOrbit 星轨并点亮金色', async () => {
    useRemoteStore.setState({
      sessions: [
        makeSession('s1', '任务一', 'D:\\projects\\alpha', { status: 'running' }),
      ],
    });
    await render();

    const header = headerByLabel('alpha');
    expect(header).toBeTruthy();

    // 点击折叠
    await click(header);
    expect(header!.getAttribute('aria-label')).toBe('展开');

    // 折叠且有任务在跑：左侧图标内出现顺时针公转星轨与引力虚线圆
    const orbitRing = header!.querySelector('.engine-orbit-ring');
    expect(orbitRing, '折叠且在跑时应挂载星轨').toBeTruthy();
    const circle = header!.querySelector('circle[stroke="var(--accent)"]');
    expect(circle, '应包含引力虚线圆').toBeTruthy();

    // 图标容器点亮为 var(--accent)
    const iconSlot = orbitRing!.closest('span');
    expect(iconSlot?.style.color).toBe('var(--accent)');
  });

  it('折叠态下组内会话处于投递在途（dispatching）：左侧图标同样激活星轨', async () => {
    useRemoteStore.setState({
      sessions: [
        makeSession('s1', '任务一', 'D:\\projects\\alpha', { status: 'idle' }),
      ],
      dispatching: { s1: true },
    });
    await render();

    const header = headerByLabel('alpha');
    expect(header).toBeTruthy();

    // 点击折叠
    await click(header);
    expect(header!.getAttribute('aria-label')).toBe('展开');

    // dispatching 投递在途被视为执行中，星轨出现
    const orbitRing = header!.querySelector('.engine-orbit-ring');
    expect(orbitRing).toBeTruthy();
  });

  it('折叠态下组内会话有赛马在跑：左侧图标同样激活星轨', async () => {
    const race = makeTestRaceViewModel(
      {
        id: 'race-1',
        parentSessionId: 's1',
        stage: 'planning',
        updatedAt: Date.now(),
      },
      {},
      { includeBodies: false },
    );

    useRemoteStore.setState({
      sessions: [
        makeSession('s1', '任务一', 'D:\\projects\\alpha', { status: 'idle' }),
      ],
      raceViewModels: { [race.id]: race },
    });
    await render();

    const header = headerByLabel('alpha');
    expect(header).toBeTruthy();

    // 点击折叠
    await click(header);
    expect(header!.getAttribute('aria-label')).toBe('展开');

    // 赛马在跑被视为执行中，星轨出现
    const orbitRing = header!.querySelector('.engine-orbit-ring');
    expect(orbitRing).toBeTruthy();
  });

  it('展开态（expanded）：组内即使有任务在跑，组头图标也静默收起星轨（避免与内部卡片重复）', async () => {
    useRemoteStore.setState({
      sessions: [
        makeSession('s1', '任务一', 'D:\\projects\\alpha', { status: 'running' }),
      ],
    });
    await render();

    const header = headerByLabel('alpha');
    expect(header).toBeTruthy();

    // 初始默认是展开态
    expect(header!.getAttribute('aria-label')).toBe('收起');

    // 展开态下，组头不挂星轨
    const orbitRing = header!.querySelector('.engine-orbit-ring');
    expect(orbitRing).toBeNull();
  });

  it('任务结束从 running 变回 idle：星轨自动退场消失', async () => {
    useRemoteStore.setState({
      sessions: [
        makeSession('s1', '任务一', 'D:\\projects\\alpha', { status: 'running' }),
      ],
    });
    await render();

    const header = headerByLabel('alpha');
    await click(header);
    expect(header!.getAttribute('aria-label')).toBe('展开');

    // 此时有星轨
    expect(header!.querySelector('.engine-orbit-ring')).toBeTruthy();

    // 模拟回合结束：status 变回 idle
    await act(async () => {
      useRemoteStore.setState({
        sessions: [
          makeSession('s1', '任务一', 'D:\\projects\\alpha', { status: 'idle' }),
        ],
      });
    });

    // 星轨应自动消失
    expect(header!.querySelector('.engine-orbit-ring')).toBeNull();
  });
});

describe('HomePage 折叠组右侧未读金点与卡片口径一致', () => {
  let host: HTMLDivElement;
  let root: Root | null;

  const headerByLabel = (label: string): HTMLButtonElement | null =>
    host.querySelector<HTMLButtonElement>(`button[title="${label}"]`);

  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el, '待点击元素应存在').toBeTruthy();
    await act(async () => {
      (el as HTMLElement).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  };

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = null;
    useI18nStore.setState({ locale: 'zh' });
    clearCreateCacheForTest();
    useRemoteStore.setState({
      sessions: [],
      archivedSessions: [],
      approvals: [],
      crons: [],
      races: [],
      raceViewModels: {},
      dispatching: {},
      digests: {},
      locallyRead: {},
      settings: makeSettings(),
      sessionsLoaded: true,
      connState: 'ready',
      pendingMerge: {},
      activeSwipeId: null,
    });
    vi.spyOn(client, 'call').mockImplementation(async (method: string): Promise<unknown> => {
      if (method === 'engine.listAvailable') return [{ id: 'kimi', label: 'Kimi', available: true }];
      if (method === 'project.list') return [];
      if (method === 'workspace.list') return [WS];
      if (method === 'worktree.pendingSummary') return {};
      if (method === 'race.list') return [];
      return {};
    });
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    host.remove();
    vi.restoreAllMocks();
  });

  const render = async (): Promise<void> => {
    root = createRoot(host);
    await act(async () => {
      root!.render(<HomePage />);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };

  it('在跑/后台/投递/赛马/starting 会话即使残留 unread=true，折叠后组头也不亮未读金点', async () => {
    useRemoteStore.setState({
      sessions: [
        makeSession('s-run', '运行中带残留未读', 'D:\\projects\\alpha', { status: 'running', unread: true }),
        makeSession('s-bg', '后台带残留未读', 'D:\\projects\\alpha', { status: 'idle', unread: true }),
        makeSession('s-start', '启动中带残留未读', 'D:\\projects\\alpha', { status: 'starting', unread: true }),
      ],
      digests: { 's-bg': { id: 's-bg', bg: { alive: 1, pending: 0 } } },
    });
    await render();

    const header = headerByLabel('alpha');
    await click(header);
    expect(header!.getAttribute('aria-label')).toBe('展开');
    // 运行星轨照常点亮，但右侧不得出现未读金点或警示点
    expect(header!.querySelector('.engine-orbit-ring')).not.toBeNull();
    expect(header!.querySelector('span.bg-accent')).toBeNull();
    expect(header!.querySelector('span.bg-warn')).toBeNull();
  });

  it('awaiting / error / interrupted 即使携带 unread=true，折叠后只亮警示点而不亮未读金点', async () => {
    useRemoteStore.setState({
      sessions: [
        makeSession('s-err', '错误带未读', 'D:\\projects\\alpha', { status: 'error', unread: true }),
      ],
    });
    await render();

    const header = headerByLabel('alpha');
    await click(header);
    expect(header!.querySelector('span.bg-warn')).not.toBeNull();
    expect(header!.querySelector('span.bg-accent')).toBeNull();
  });

  it('仅空闲且未被 locallyRead 覆盖的 unread=true 会话，折叠后亮未读金点；本地已读后消退', async () => {
    const ts = 5000;
    useRemoteStore.setState({
      sessions: [makeSession('s-idle', '空闲未读', 'D:\\projects\\alpha', { status: 'idle', unread: true, updatedAt: ts })],
    });
    await render();

    const header = headerByLabel('alpha');
    await click(header);
    expect(header!.querySelector('span.bg-accent')).not.toBeNull();

    await act(async () => {
      useRemoteStore.setState({ locallyRead: { 's-idle': ts } });
    });
    expect(header!.querySelector('span.bg-accent')).toBeNull();
  });
});
