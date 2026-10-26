/**
 * @vitest-environment jsdom
 *
 * T4 — HomePage 集成：首屏连接等待 / 8s 恢复卡 / sync 卡 / 滚动容器稳定 / 动作接线 /
 * i18n / auth 窗口零 session.list（方案 §7.2 T4-1..T4-9）。
 *
 * 每个用例注释写明「改坏什么会红」。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 与 HeaderRefresh 同款替身：HomePage 挂载会预取 engine/project/workspace 等列表，
// 真实 client 在未连接时会让用例变成「等超时」而不是断言。
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import HomePage from './HomePage';
import { __resetNavigateRefreshForTest, client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const callMock = vi.spyOn(client, 'call');
const roots: Root[] = [];

const ORIGINAL_ACTIONS = {
  retryConnection: useRemoteStore.getState().retryConnection,
  retrySync: useRemoteStore.getState().retrySync,
};

async function mount(): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<HomePage />);
  });
  // 把挂载期 effect 里的微任务（refreshAll 的逐请求结算等）跑完，避免跨用例串场。
  await act(async () => {
    await Promise.resolve();
  });
  return { container, root };
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === text);
}

describe('HomePage 中继故障恢复集成', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    __resetNavigateRefreshForTest();
    localStorage.clear();
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'connecting',
      connRecovery: 'waiting',
      connRecoveryReason: null,
      connDownSince: null,
      connReadyAt: null,
      sessionsLoaded: false,
      sessions: [],
      archivedSessions: [],
      approvals: [],
      notifications: [],
      crons: [],
      races: [],
      digests: {},
      queues: {},
      toast: null,
      relayUrl: 'wss://relay.example/ws',
      relayCandidates: [],
      retryConnection: vi.fn(),
      retrySync: vi.fn(),
    });
    window.history.replaceState(null, '', '/');
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
    useRemoteStore.setState(ORIGINAL_ACTIONS);
    vi.restoreAllMocks();
  });

  it('T4-1 等待态：BrandHero + i18n 等待文案，无恢复卡', async () => {
    // 改坏：忘换 HomeConnectState / 硬编码中文 → 文案或「无卡」断言红。
    const { container } = await mount();
    expect(container.textContent).toContain('正在连接桌面…');
    expect(container.querySelector('[data-testid="connection-recovery-card"]')).toBeNull();
    expect(container.querySelector('svg')).toBeTruthy();
  });

  it('T4-2 failed：渲染恢复卡、无等待文案，Header 刷新按钮仍在（壳子可用）', async () => {
    // 改坏：failed 仍停在 BrandHero / 把 Header 一起藏掉 → 红。
    useRemoteStore.setState({
      connState: 'disconnected',
      connRecovery: 'failed',
      connRecoveryReason: 'unreachable',
      connDownSince: Date.now() - 9_000,
    });
    const { container } = await mount();
    const card = container.querySelector('[data-testid="connection-recovery-card"]');
    expect(card).toBeTruthy();
    expect(card!.textContent).toContain('无法连接桌面');
    expect(container.textContent).not.toContain('正在连接桌面…');
    expect(container.querySelector('button[aria-label="刷新"]')).toBeTruthy();
  });

  it('T4-3 滚动容器：等待→失败切换前后同一 DOM 节点、class 不变、scrollTop 不丢', async () => {
    // 改坏：把恢复卡放到容器外（重挂容器）→ 节点身份或 class 断言红。
    const { container } = await mount();
    const scrollEl = container.querySelector('.view-enter') as HTMLDivElement;
    expect(scrollEl).toBeTruthy();
    const classBefore = scrollEl.className;
    scrollEl.scrollTop = 42;

    await act(async () => {
      useRemoteStore.setState({
        connState: 'disconnected',
        connRecovery: 'failed',
        connDownSince: Date.now() - 9_000,
      });
    });

    const after = container.querySelector('.view-enter') as HTMLDivElement;
    expect(after).toBe(scrollEl);
    expect(after.className).toBe(classBefore);
    expect(after.scrollTop).toBe(42);
  });

  it('T4-4 重试：点「重试」调用 retryConnection，卡片立刻回等待态', async () => {
    // 改坏：漏接 onRetry / 重试不重置相位 → 调用或「卡消失」断言红。
    const retryConnection = vi.fn(() => {
      useRemoteStore.setState({ connRecovery: 'waiting', connDownSince: Date.now() });
    });
    useRemoteStore.setState({
      connState: 'disconnected',
      connRecovery: 'failed',
      connDownSince: Date.now() - 9_000,
      retryConnection,
    });
    const { container } = await mount();
    await act(async () => {
      buttonByText(container, '重试')!.click();
    });
    expect(retryConnection).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="connection-recovery-card"]')).toBeNull();
    expect(container.textContent).toContain('正在连接桌面…');
  });

  it('T4-5 切换服务器：点「切换服务器」打开既有 ServerSelectSheet', async () => {
    // 改坏：漏接 onSwitch / 抽屉未挂载 → 「连接服务器」标题断言红。
    useRemoteStore.setState({
      connState: 'disconnected',
      connRecovery: 'failed',
      connDownSince: Date.now() - 9_000,
      relayUrl: 'wss://relay.example/ws',
      relayCandidates: ['wss://relay.example/ws', 'wss://192.168.1.9:9190'],
    });
    const { container } = await mount();
    await act(async () => {
      buttonByText(container, '切换服务器')!.click();
    });
    expect(document.body.textContent).toContain('连接服务器');
  });

  it('T4-6 sync：ready+未加载+锚点 8s → sync 卡；点「重新同步」回到等待态', async () => {
    // 改坏：不派生 sync 变体 / 漏接 retrySync → 红。
    const retrySync = vi.fn(() => {
      useRemoteStore.setState({ connReadyAt: Date.now() });
    });
    useRemoteStore.setState({
      connState: 'ready',
      connRecovery: 'idle',
      connReadyAt: Date.now() - 8_001,
      retrySync,
    });
    const { container } = await mount();
    expect(container.textContent).toContain('会话列表未同步');
    await act(async () => {
      buttonByText(container, '重新同步')!.click();
    });
    expect(retrySync).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="connection-recovery-card"]')).toBeNull();
    expect(container.textContent).toContain('正在同步会话…');
  });

  it('T4-7 正常态：sessionsLoaded=true 时即使残留 failed 也绝不渲染恢复卡', async () => {
    // 改坏：把卡挂到列表分支外/只按 connRecovery 判定 → 红。
    useRemoteStore.setState({
      connState: 'disconnected',
      connRecovery: 'failed',
      connDownSince: Date.now() - 9_000,
      sessionsLoaded: true,
      sessions: [],
    });
    const { container } = await mount();
    expect(container.querySelector('[data-testid="connection-recovery-card"]')).toBeNull();
    expect(container.textContent).not.toContain('无法连接桌面');
  });

  it('T4-8 i18n en：等待/卡片英文，无中文残留', async () => {
    // 改坏：硬编码中文 → 中文残留断言红。
    useI18nStore.setState({ locale: 'en' });
    useRemoteStore.setState({
      connState: 'disconnected',
      connRecovery: 'failed',
      connRecoveryReason: 'unreachable',
      connDownSince: Date.now() - 9_000,
    });
    const { container } = await mount();
    const card = container.querySelector('[data-testid="connection-recovery-card"]') as HTMLElement;
    expect(card.textContent).toContain("Can't reach the desktop");
    expect(card.textContent).toContain('Retry');
    expect(card.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('T4-9 auth 窗口：connState=authenticating 时挂载零 session.list（不把认证中的连接打掉）', async () => {
    // 改坏：删 refreshAllOnNavigate 的 auth 守卫 → 这里会看到 session.list（红）。
    useRemoteStore.setState({ connState: 'authenticating', connRecovery: 'waiting' });
    await mount();
    const sessionListCalls = callMock.mock.calls.filter(([method]) => method === 'session.list');
    expect(sessionListCalls).toHaveLength(0);
  });
});
