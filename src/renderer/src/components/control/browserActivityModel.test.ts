// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BrowserPanelState, BrowserSessionActivity } from '@shared/types';
import { useChatStore } from '../../store/chatStore';
import { useRaceStore } from '../../store/raceStore';
import {
  deriveBrowserBadgeSignal,
  formatUrlHost,
  isBrowserSubsession,
  partitionBrowserSessions,
  resolveSessionDisplayName,
} from './browserActivityModel';
import { navigateToBrowserSession } from './browserActivityNavigate';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSession(
  sessionId: string,
  order: number,
  state: BrowserSessionActivity['state'],
): BrowserSessionActivity {
  return {
    sessionId,
    order,
    state,
    tabCount: 1,
    tabs: [],
    recentActions: [],
    canReveal: true,
  };
}

describe('browserActivityModel', () => {
  it('保持纯视图模块零 store/Dock 依赖（避免展示组件拖入重型模块图）', () => {
    const src = readFileSync(join(process.cwd(), 'src/renderer/src/components/control/browserActivityModel.ts'), 'utf8');
    expect(src).not.toMatch(/useChatStore|useRaceStore|RightDock/);
  });

  it('deriveBrowserBadgeSignal 按 服务异常 > 待确认 > 会话异常 > 执行中 > 就绪 > 关闭 优先级收口且不重复计数', () => {
    const base: BrowserPanelState = { status: 'running', actions: [] };
    expect(deriveBrowserBadgeSignal(base)).toMatchObject({ tone: 'ready', sessionCount: 0 });

    const withMixed: BrowserPanelState = {
      status: 'running',
      acting: true,
      actions: [],
      sessions: [
        makeSession('s1', 1, 'acting'),
        makeSession('s2', 2, 'awaiting'),
        makeSession('s3', 3, 'idle'),
      ],
    };
    expect(deriveBrowserBadgeSignal(withMixed)).toEqual({
      tone: 'awaiting',
      sessionCount: 3,
      awaitingCount: 1,
      actingCount: 1,
      errorCount: 0,
    });

    // 服务报错压过 awaiting；awaiting 优先于旧会话 error；纯会话 error 不显示假绿 ready
    expect(deriveBrowserBadgeSignal({ ...withMixed, status: 'error' }).tone).toBe('error');
    expect(
      deriveBrowserBadgeSignal({
        status: 'running',
        actions: [],
        sessions: [makeSession('s1', 1, 'error'), makeSession('s2', 2, 'idle')],
      }).tone,
    ).toBe('error');
    expect(
      deriveBrowserBadgeSignal({
        status: 'running',
        actions: [],
        sessions: [makeSession('s1', 1, 'error'), makeSession('s2', 2, 'awaiting')],
      }).tone,
    ).toBe('awaiting');
    expect(deriveBrowserBadgeSignal({ status: 'off', actions: [] }).tone).toBe('off');
    expect(deriveBrowserBadgeSignal({ status: 'starting', actions: [] }).tone).toBe('busy');
    expect(deriveBrowserBadgeSignal({ status: 'running', acting: true, actions: [] }).tone).toBe('busy');
    // 只有 acting 时为 busy
    expect(deriveBrowserBadgeSignal({ status: 'running', actions: [], sessions: [makeSession('s1', 1, 'acting')] }).tone).toBe('busy');
  });

  it('partitionBrowserSessions 按优先级分桶、桶内按 order 稳定防跳动，并在超量时自动折收空闲会话', () => {
    const input = [
      makeSession('s-idle-2', 5, 'idle'),
      makeSession('s-act-2', 4, 'acting'),
      makeSession('s-await', 6, 'awaiting'),
      makeSession('s-act-1', 1, 'acting'),
      makeSession('s-err', 3, 'error'),
      makeSession('s-idle-1', 2, 'idle'),
      makeSession('s-idle-3', 7, 'idle'),
    ];
    const { primary, collapsedIdle } = partitionBrowserSessions(input);
    expect(primary.map((s) => s.sessionId)).toEqual([
      's-await',
      's-err',
      's-act-1',
      's-act-2',
    ]);
    expect(collapsedIdle.map((s) => s.sessionId)).toEqual([
      's-idle-1',
      's-idle-2',
      's-idle-3',
    ]);

    // 边界：总计 6 条不折收；7 条但空闲仅 1 条也不折收
    const sixIdle = Array.from({ length: 6 }, (_, idx) => makeSession(`six-${idx}`, idx + 1, 'idle'));
    expect(partitionBrowserSessions(sixIdle).collapsedIdle).toHaveLength(0);
    const oneIdleAmongSeven = [
      ...Array.from({ length: 6 }, (_, idx) => makeSession(`a-${idx}`, idx + 1, 'acting')),
      makeSession('only-idle', 7, 'idle'),
    ];
    expect(partitionBrowserSessions(oneIdleAmongSeven).collapsedIdle).toHaveLength(0);

    // 全部空闲且超 6 条时保留前 3 条在主列表
    const allIdle = Array.from({ length: 8 }, (_, idx) => makeSession(`i-${idx}`, idx + 1, 'idle'));
    const allIdleSplit = partitionBrowserSessions(allIdle);
    expect(allIdleSplit.primary).toHaveLength(3);
    expect(allIdleSplit.collapsedIdle).toHaveLength(5);
  });

  it('formatUrlHost 与 resolveSessionDisplayName 格式与回退', () => {
    const labels = { blankPage: '新标签页', localFile: '本地页面' };
    expect(formatUrlHost('https://app.example.com:8443/a/b?x=1', labels)).toBe('app.example.com:8443');
    expect(formatUrlHost('about:blank', labels)).toBe('新标签页');
    expect(formatUrlHost('file:///tmp/demo.html', labels)).toBe('本地页面');
    expect(formatUrlHost('not-a-valid-url', labels)).toBe('not-a-valid-url');
    expect(formatUrlHost(undefined, labels)).toBeUndefined();

    expect(resolveSessionDisplayName([{ id: 'abcdef1234', title: '测试页' }], 'abcdef1234')).toBe('测试页');
    expect(resolveSessionDisplayName([], 'abcdef1234')).toBe('abcdef12');
    expect(
      resolveSessionDisplayName([{ id: 'p-1', title: '父对话' }], 'child-xagent-9', {
        hostSessionId: 'p-1',
        hostLabel: 'Codex · reviewer',
      }),
    ).toBe('父对话 · Codex · reviewer');
    expect(
      resolveSessionDisplayName([{ id: 'p-1', title: '父对话' }], 'child-xagent-9', {
        hostSessionId: 'p-1',
      }),
    ).toBe('父对话');
    expect(
      resolveSessionDisplayName([], 'child-xagent-9', {
        hostSessionId: 'parent123456',
        hostLabel: 'Claude',
      }),
    ).toBe('parent12 · Claude');
    expect(resolveSessionDisplayName([], undefined)).toBeUndefined();

    expect(isBrowserSubsession(undefined)).toBe(false);
    expect(isBrowserSubsession({ sidechat: false })).toBe(false);
    expect(isBrowserSubsession({ sidechat: true })).toBe(true);
    expect(isBrowserSubsession({ raceId: 'race-1' })).toBe(true);
  });
});

describe('navigateToBrowserSession', () => {
  beforeEach(() => {
    useChatStore.setState({
      activeSessionId: 'home',
      homeView: 'dashboard',
      rightPanels: {},
      sidechats: {},
      ui: {},
      sessions: [
        { id: 'home', title: '首页' } as never,
        { id: 'normal-arch', title: '已归档对话', archived: true } as never,
        { id: 'parent-arch', title: '已归档宿主', archived: true } as never,
        { id: 'side-1', title: '分支', sidechat: true, parentId: 'home' } as never,
        { id: 'side-arch-parent', title: '归档父下分支', sidechat: true, parentId: 'parent-arch' } as never,
        { id: 'side-orphan', title: '孤儿分支', sidechat: true, parentId: 'missing' } as never,
        { id: 'racer-1', title: '选手', raceId: 'race-1' } as never,
        { id: 'racer-arch-parent', title: '归档宿主选手', raceId: 'race-arch' } as never,
        { id: 'racer-missing-race', title: '失联赛马', raceId: 'missing-race' } as never,
        { id: 'racer-missing-parent', title: '孤儿赛马', raceId: 'race-orphan' } as never,
      ],
      selectSession: vi.fn((id: string) => useChatStore.setState({ activeSessionId: id })),
      requestSidebarReveal: vi.fn(),
      closeNavigationOverlays: vi.fn(),
      hydrateSession: vi.fn(),
      archiveSession: vi.fn(async (sid: string, archived: boolean) => {
        useChatStore.setState((s) => ({
          sessions: s.sessions.map((m) => (m.id === sid ? { ...m, archived } : m)),
        }));
      }),
      setRightPanel: vi.fn((sid: string, patch: { activeTab?: string; open?: boolean }) =>
        useChatStore.setState((s) => ({
          rightPanels: { ...s.rightPanels, [sid]: { activeTab: patch.activeTab ?? 'web', open: patch.open ?? true } },
        })),
      ),
    } as never);
    useRaceStore.setState({
      activeRaceId: 'old-race',
      races: {
        'race-1': { id: 'race-1', parentSessionId: 'home' } as never,
        'race-arch': { id: 'race-arch', parentSessionId: 'parent-arch' } as never,
        'race-orphan': { id: 'race-orphan', parentSessionId: 'missing-host' } as never,
      },
      openRace: vi.fn((rid: string) => useRaceStore.setState({ activeRaceId: rid })),
      closeRace: vi.fn(() => useRaceStore.setState({ activeRaceId: null })),
    });
  });

  it('sidechat 补齐 sidechats 映射与水合并打开 side: 面板；赛马进宿主赛马视图；所有 fail-closed 分支零副作用', async () => {
    const sideRes = await navigateToBrowserSession('side-1');
    expect(sideRes).toEqual({ opened: true, mode: 'sidechat', activeSessionId: 'home' });
    expect(useChatStore.getState().activeSessionId).toBe('home');
    expect(useChatStore.getState().sidechats.home).toEqual(['side-1']);
    expect(useChatStore.getState().hydrateSession).toHaveBeenCalledWith('side-1');
    expect(useChatStore.getState().rightPanels.home).toEqual({ activeTab: 'side:side-1', open: true });
    expect(useRaceStore.getState().activeRaceId).toBeNull();

    // 重新复位为有活动赛马 & homeView='dashboard' 的现场，验证 fail-closed 零副作用
    useChatStore.setState({ homeView: 'dashboard', activeSessionId: 'home', rightPanels: { home: { activeTab: 'files', open: false } } });
    useRaceStore.setState({ activeRaceId: 'old-race' });
    vi.mocked(useChatStore.getState().closeNavigationOverlays).mockClear();
    vi.mocked(useChatStore.getState().selectSession).mockClear();
    vi.mocked(useRaceStore.getState().closeRace).mockClear();

    await expect(navigateToBrowserSession('side-orphan')).resolves.toEqual({ opened: false, mode: 'sidechat' });
    await expect(navigateToBrowserSession('unknown-target')).resolves.toEqual({ opened: false, mode: 'chat' });
    await expect(navigateToBrowserSession('racer-missing-race')).resolves.toEqual({ opened: false, mode: 'race' });
    await expect(navigateToBrowserSession('racer-missing-parent')).resolves.toEqual({ opened: false, mode: 'race' });

    expect(useChatStore.getState().activeSessionId).toBe('home');
    expect(useChatStore.getState().homeView).toBe('dashboard');
    expect(useRaceStore.getState().activeRaceId).toBe('old-race');
    expect(useChatStore.getState().rightPanels.home).toEqual({ activeTab: 'files', open: false });
    expect(useChatStore.getState().closeNavigationOverlays).not.toHaveBeenCalled();
    expect(useChatStore.getState().selectSession).not.toHaveBeenCalled();
    expect(useRaceStore.getState().closeRace).not.toHaveBeenCalled();

    // 赛马子会话：切宿主会话 + 打开对应赛马全屏
    const raceRes = await navigateToBrowserSession('racer-1');
    expect(raceRes).toEqual({ opened: true, mode: 'race', activeSessionId: 'home' });
    expect(useChatStore.getState().activeSessionId).toBe('home');
    expect(useRaceStore.getState().activeRaceId).toBe('race-1');
  });

  it('已归档会话等待解档完成后才切换与定位，解档失败时 fail-closed 且不切入只读会话', async () => {
    const slowUnarchive = deferred<void>();
    const archiveSpy = vi.fn(async (sid: string, archived: boolean) => {
      await slowUnarchive.promise;
      useChatStore.setState((s) => ({
        sessions: s.sessions.map((m) => (m.id === sid ? { ...m, archived } : m)),
      }));
    });
    useChatStore.setState({ archiveSession: archiveSpy } as never);

    const pending = navigateToBrowserSession('normal-arch');
    expect(archiveSpy).toHaveBeenCalledWith('normal-arch', false);
    // 解档未完成前严禁提前切换/定位/关闭当前视图
    expect(useChatStore.getState().selectSession).not.toHaveBeenCalled();
    expect(useChatStore.getState().requestSidebarReveal).not.toHaveBeenCalled();
    expect(useChatStore.getState().closeNavigationOverlays).not.toHaveBeenCalled();

    slowUnarchive.resolve(undefined);
    await expect(pending).resolves.toEqual({ opened: true, mode: 'chat', activeSessionId: 'normal-arch' });
    expect(useChatStore.getState().selectSession).toHaveBeenCalledWith('normal-arch', { restoreRace: false });
    expect(useChatStore.getState().requestSidebarReveal).toHaveBeenCalledWith('normal-arch');

    // 解档失败（异常或 resolve 后仍处于 archived=true）：返回 opened:false 且不切到归档会话
    useChatStore.setState((s) => ({
      activeSessionId: 'home',
      homeView: 'dashboard',
      sessions: s.sessions.map((m) => (m.id === 'normal-arch' ? { ...m, archived: true } : m)),
      archiveSession: vi.fn(async () => {
        throw new Error('unarchive failed');
      }),
    }) as never);
    vi.mocked(useChatStore.getState().selectSession).mockClear();
    await expect(navigateToBrowserSession('normal-arch')).resolves.toEqual({ opened: false, mode: 'chat' });
    expect(useChatStore.getState().activeSessionId).toBe('home');
    expect(useChatStore.getState().homeView).toBe('dashboard');
    expect(useChatStore.getState().selectSession).not.toHaveBeenCalled();

    // 静默未解档（resolve 但仍 archived:true）也必须 fail-closed
    useChatStore.setState({ archiveSession: vi.fn(async () => undefined) } as never);
    await expect(navigateToBrowserSession('normal-arch')).resolves.toEqual({ opened: false, mode: 'chat' });
    expect(useChatStore.getState().selectSession).not.toHaveBeenCalled();
  });

  it('未进列表的隐藏会话 fail-closed、sidechats 去重，且已归档 sidechat/race 父会话等待解档并 fail-closed', async () => {
    // 1. 按主进程 sessionList 契约，xagent 等内部派生会话不出现在渲染器 sessions，跳转需零副作用 fail-closed
    useChatStore.setState({ homeView: 'dashboard', activeSessionId: 'home' });
    vi.mocked(useChatStore.getState().selectSession).mockClear();
    await expect(navigateToBrowserSession('unlisted-xagent-id')).resolves.toEqual({ opened: false, mode: 'chat' });
    expect(useChatStore.getState().selectSession).not.toHaveBeenCalled();
    expect(useChatStore.getState().homeView).toBe('dashboard');

    // 2. sidechats[parent] 已存在时不得重复插入
    useChatStore.setState({ sidechats: { home: ['side-1'] } });
    await navigateToBrowserSession('side-1');
    expect(useChatStore.getState().sidechats.home).toEqual(['side-1']);

    // 3. sidechat 父会话已归档：先解档再挂载 side:；若父仍归档则 fail-closed
    const slowSideParent = deferred<void>();
    useChatStore.setState({
      activeSessionId: 'home',
      homeView: 'dashboard',
      archiveSession: vi.fn(async (sid: string, archived: boolean) => {
        await slowSideParent.promise;
        useChatStore.setState((s) => ({
          sessions: s.sessions.map((m) => (m.id === sid ? { ...m, archived } : m)),
        }));
      }),
    } as never);
    vi.mocked(useChatStore.getState().selectSession).mockClear();
    const pendingSide = navigateToBrowserSession('side-arch-parent');
    expect(useChatStore.getState().selectSession).not.toHaveBeenCalled();
    slowSideParent.resolve(undefined);
    await expect(pendingSide).resolves.toEqual({ opened: true, mode: 'sidechat', activeSessionId: 'parent-arch' });
    expect(useChatStore.getState().rightPanels['parent-arch']?.activeTab).toBe('side:side-arch-parent');

    // 4. race 宿主已归档：解档失败 / 静默未解档均 fail-closed 且不打开赛马全屏
    useChatStore.setState((s) => ({
      activeSessionId: 'home',
      sessions: s.sessions.map((m) => (m.id === 'parent-arch' ? { ...m, archived: true } : m)),
      archiveSession: vi.fn(async () => undefined),
    }) as never);
    useRaceStore.setState({ activeRaceId: null });
    vi.mocked(useChatStore.getState().selectSession).mockClear();
    vi.mocked(useRaceStore.getState().openRace).mockClear();
    await expect(navigateToBrowserSession('racer-arch-parent')).resolves.toEqual({ opened: false, mode: 'race' });
    expect(useChatStore.getState().selectSession).not.toHaveBeenCalled();
    expect(useRaceStore.getState().openRace).not.toHaveBeenCalled();

    // race 宿主解档成功后切回宿主并打开赛马全屏
    useChatStore.setState({
      archiveSession: vi.fn(async (sid: string, archived: boolean) => {
        useChatStore.setState((s) => ({
          sessions: s.sessions.map((m) => (m.id === sid ? { ...m, archived } : m)),
        }));
      }),
    } as never);
    await expect(navigateToBrowserSession('racer-arch-parent')).resolves.toEqual({
      opened: true,
      mode: 'race',
      activeSessionId: 'parent-arch',
    });
    expect(useChatStore.getState().selectSession).toHaveBeenCalledWith('parent-arch', { restoreRace: false });
    expect(useRaceStore.getState().activeRaceId).toBe('race-arch');
  });
});
