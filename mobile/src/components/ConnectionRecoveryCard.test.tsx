/**
 * @vitest-environment jsdom
 *
 * T3 — 恢复卡表现层 / 首页内联状态 / 深链覆盖层（方案 §7.2 T3-1..T3-10）。
 *
 * 每个用例注释写明「改坏什么会红」；断言只钉用户可见行为（文案、按钮、portal、
 * 几何、timer 清理），不钉内部实现。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  ConnectionRecoveryCard,
  ConnectRecoveryOverlay,
  HomeConnectState,
  SYNC_STALL_DEADLINE_MS,
} from './ConnectionRecoveryCard';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const roots: Root[] = [];

/** 模块加载时的原始 action（用例会临时替换成 mock，收尾必须还原）。 */
const ORIGINAL_ACTIONS = {
  retryConnection: useRemoteStore.getState().retryConnection,
  retrySync: useRemoteStore.getState().retrySync,
  unpair: useRemoteStore.getState().unpair,
};

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

function buttonByText(scope: ParentNode, text: string): HTMLButtonElement | undefined {
  return Array.from(scope.querySelectorAll('button')).find((b) => b.textContent?.trim() === text);
}

describe('ConnectionRecoveryCard / HomeConnectState / ConnectRecoveryOverlay', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      connState: 'connecting',
      connRecovery: 'waiting',
      connRecoveryReason: null,
      connDownSince: null,
      connReadyAt: null,
      sessionsLoaded: false,
      relayUrl: 'wss://relay.example/ws',
      relayCandidates: [],
      retryConnection: vi.fn(),
      retrySync: vi.fn(),
      unpair: vi.fn(),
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
    vi.useRealTimers();
  });

  it('T3-1 等待态：BrandHero + i18n 等待文案，无恢复卡/无按钮', async () => {
    // 改坏：等待态直接渲染恢复卡 / 写死中文 → 下面文案与「无按钮」断言红。
    const { container } = await mount(<HomeConnectState />);
    expect(container.querySelector('svg')).toBeTruthy();
    expect(container.textContent).toContain('正在连接桌面…');
    expect(container.querySelector('[data-testid="connection-recovery-card"]')).toBeNull();
    expect(container.querySelectorAll('button')).toHaveLength(0);

    await act(async () => {
      useRemoteStore.setState({ connState: 'ready', connReadyAt: Date.now() });
    });
    expect(container.textContent).toContain('正在同步会话…');
    expect(container.querySelector('[data-testid="connection-recovery-card"]')).toBeNull();
  });

  it('T3-2 connect 卡：标题 + reason 文案 + 重试/切换/重配对三动作（reason 四值映射）', async () => {
    // 改坏：少一个动作 / reason 映射错 / 复用同义新键 → 红。
    const onRetry = vi.fn();
    const onSwitch = vi.fn();
    const onRepair = vi.fn();
    const { container, root } = await mount(
      <ConnectionRecoveryCard
        variant="connect"
        reason="host-offline"
        canSwitch
        onRetry={onRetry}
        onSwitch={onSwitch}
        onRepair={onRepair}
      />,
    );
    expect(container.textContent).toContain('无法连接桌面');
    expect(container.textContent).toContain('中继可达，但桌面未上线');
    expect(buttonByText(container, '重试')).toBeTruthy();
    expect(buttonByText(container, '切换服务器')).toBeTruthy();
    expect(buttonByText(container, '重新配对')).toBeTruthy();

    for (const [reason, hint] of [
      ['capacity', '服务器连接数已满，请稍后重试'],
      ['unreachable', '网络或中继不可达，请检查网络后重试'],
      ['timeout', '网络或中继不可达，请检查网络后重试'],
      [null, '网络或中继不可达，请检查网络后重试'],
    ] as const) {
      await act(async () => {
        root.render(
          <ConnectionRecoveryCard
            variant="connect"
            reason={reason}
            canSwitch
            onRetry={onRetry}
            onSwitch={onSwitch}
            onRepair={onRepair}
          />,
        );
      });
      expect(container.textContent, `reason=${String(reason)} 的文案映射`).toContain(hint);
    }

    await act(async () => {
      buttonByText(container, '重试')!.click();
      buttonByText(container, '切换服务器')!.click();
      buttonByText(container, '重新配对')!.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onSwitch).toHaveBeenCalledTimes(1);
    expect(onRepair).toHaveBeenCalledTimes(1);
  });

  it('T3-3 候选≤1：切换服务器禁用并显示「没有其他可用服务器」', async () => {
    // 改坏：无条件可点 / 文案不切换 → 红。
    useRemoteStore.setState({
      connState: 'disconnected',
      connRecovery: 'failed',
      connRecoveryReason: 'unreachable',
      relayUrl: 'wss://relay.example/ws',
      relayCandidates: [],
    });
    const { container } = await mount(<HomeConnectState />);
    const noCandidates = buttonByText(container, '没有其他可用服务器') as HTMLButtonElement;
    expect(noCandidates).toBeTruthy();
    expect(noCandidates.disabled).toBe(true);

    await act(async () => {
      useRemoteStore.setState({
        relayCandidates: ['wss://relay.example/ws', 'wss://192.168.1.9:9190'],
      });
    });
    const switchBtn = buttonByText(container, '切换服务器') as HTMLButtonElement;
    expect(switchBtn).toBeTruthy();
    expect(switchBtn.disabled).toBe(false);
  });

  it('T3-4 重新配对：应用内 ConfirmDialog portal 到 body，确认后 unpair + #pair（零 window.confirm）', async () => {
    // 改坏：ConfirmDialog 去 portal / 改 window.confirm / 确认后不跳配对 → 三条断言分别红。
    const unpair = vi.fn();
    useRemoteStore.setState({
      connState: 'disconnected',
      connRecovery: 'failed',
      connRecoveryReason: 'unreachable',
      unpair,
    });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    const { container } = await mount(<HomeConnectState />);

    await act(async () => {
      buttonByText(container, '重新配对')!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).toBeTruthy();
    expect(dialog!.parentElement).toBe(document.body);
    expect(confirmSpy).not.toHaveBeenCalled();

    await act(async () => {
      buttonByText(dialog!, '解除配对')!.click();
    });
    expect(unpair).toHaveBeenCalledTimes(1);
    expect(location.hash).toBe('#pair');
  });

  it('T3-5 sync 卡：ready+未加载+锚点 8s → sync 标题，只有「重新同步」', async () => {
    // 改坏：混用 connect 卡（多出重试/切换/重配对）/ 不按锚点派生 → 红。
    useRemoteStore.setState({
      connState: 'ready',
      connRecovery: 'idle',
      connReadyAt: Date.now() - SYNC_STALL_DEADLINE_MS - 1,
    });
    const { container } = await mount(<HomeConnectState />);
    expect(container.textContent).toContain('会话列表未同步');
    expect(container.textContent).toContain('已连接桌面，但列表还没拿到');
    expect(buttonByText(container, '重新同步')).toBeTruthy();
    expect(buttonByText(container, '重试')).toBeUndefined();
    expect(buttonByText(container, '切换服务器')).toBeUndefined();
    expect(buttonByText(container, '重新配对')).toBeUndefined();
  });

  it('T3-6 sync 重试：点「重新同步」调用 retrySync，锚点重置后卡回等待态', async () => {
    // 改坏：漏接 retrySync / 不重置锚点 → 调用断言或「卡消失」断言红。
    const retrySync = vi.fn(() => {
      useRemoteStore.setState({ connReadyAt: Date.now() });
    });
    useRemoteStore.setState({
      connState: 'ready',
      connRecovery: 'idle',
      connReadyAt: Date.now() - SYNC_STALL_DEADLINE_MS - 1,
      retrySync,
    });
    const { container } = await mount(<HomeConnectState />);
    await act(async () => {
      buttonByText(container, '重新同步')!.click();
    });
    expect(retrySync).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('正在同步会话…');
    expect(container.querySelector('[data-testid="connection-recovery-card"]')).toBeNull();
  });

  it('T3-7 几何：内联卡 maxHeight 含 60vh 且非 fixed；内嵌滚动容器挂 scroll-quiet；深链 overlay 为 fixed 覆盖层', async () => {
    // 改坏：删 maxHeight / 内联卡改 position:fixed / overlay 不是 fixed / 漏 scroll-quiet → 红。
    useRemoteStore.setState({ connState: 'disconnected', connRecovery: 'failed' });
    const { container } = await mount(<HomeConnectState />);
    const card = container.querySelector('[data-testid="connection-recovery-card"]') as HTMLElement;
    expect(card).toBeTruthy();
    expect(card.style.maxHeight).toContain('60vh');
    expect(card.style.position).not.toBe('fixed');
    // 契约 357：卡片自己是内嵌滚动容器（overflowY:auto），必须显式选边静默滚动条，
    // 不能吃全局 12% 墨色常驻滑块（触屏无 hover，不会淡出）。
    expect(card.style.overflowY).toBe('auto');
    expect(card.className).toContain('scroll-quiet');

    await mount(<ConnectRecoveryOverlay />);
    const overlay = document.body.querySelector('[data-testid="connection-recovery-overlay"]') as HTMLElement;
    expect(overlay).toBeTruthy();
    expect(overlay.className).toContain('fixed');
    expect(overlay.className).toContain('z-40');
  });

  it('T3-8 overlay：failed 时 portal 到 body，waiting 时返回 null', async () => {
    // 改坏：无条件渲染 / 不 portal（内嵌页面）→ 红。
    useRemoteStore.setState({ connState: 'disconnected', connRecovery: 'failed' });
    await mount(<ConnectRecoveryOverlay />);
    const overlay = document.body.querySelector('[data-testid="connection-recovery-overlay"]') as HTMLElement;
    expect(overlay).toBeTruthy();
    expect(overlay.parentElement).toBe(document.body);

    await act(async () => {
      useRemoteStore.setState({ connRecovery: 'waiting' });
    });
    expect(document.body.querySelector('[data-testid="connection-recovery-overlay"]')).toBeNull();
  });

  it('T3-9 i18n en：恢复卡全英文、无中文残留', async () => {
    // 改坏：硬编码中文 → 中文残留断言红。
    useI18nStore.setState({ locale: 'en' });
    useRemoteStore.setState({
      connState: 'disconnected',
      connRecovery: 'failed',
      connRecoveryReason: 'host-offline',
      relayUrl: 'wss://relay.example/ws',
      relayCandidates: ['wss://relay.example/ws', 'wss://192.168.1.9:9190'],
    });
    const { container } = await mount(<HomeConnectState />);
    expect(container.textContent).toContain("Can't reach the desktop");
    expect(container.textContent).toContain('The relay is reachable, but the desktop is offline');
    expect(container.textContent).toContain('Retry');
    expect(container.textContent).toContain('Switch server');
    expect(container.textContent).toContain('Re-pair');
    expect(container.textContent).not.toMatch(/[\u4e00-\u9fff]/);
  });

  it('T3-11 深链覆盖层：已同步过（sessionsLoaded=true）时绝不出卡，冷启动未同步仍出卡', async () => {
    // 改坏：只按 connRecovery==='failed' 判定 → 已加载的会话/归档页被整页盖住（B2/B5 红）。
    // 方案 §2.7 不变式：sessionsLoaded===true 时永不出卡（主界面壳子照常可用）。
    useRemoteStore.setState({
      connState: 'reconnecting',
      connRecovery: 'failed',
      sessionsLoaded: true,
    });
    await mount(<ConnectRecoveryOverlay />);
    expect(
      document.body.querySelector('[data-testid="connection-recovery-overlay"]'),
      '已加载内容不得被覆盖层盖住（离线可读 + 本机队列输入）',
    ).toBeNull();

    await act(async () => {
      useRemoteStore.setState({ sessionsLoaded: false });
    });
    expect(
      document.body.querySelector('[data-testid="connection-recovery-overlay"]'),
      '冷启动深链（尚未同步）仍必须出卡',
    ).toBeTruthy();
  });

  it('T3-10 卸载清 timer：sync 锚点 timer 随组件卸载归零', async () => {
    // 改坏：删 effect 的 clearTimeout → 卸载后 timer 仍挂（红）。
    vi.useFakeTimers();
    useRemoteStore.setState({
      connState: 'ready',
      connRecovery: 'idle',
      connReadyAt: Date.now(),
    });
    const { root } = await mount(<HomeConnectState />);
    expect(vi.getTimerCount()).toBeGreaterThanOrEqual(1);
    const idx = roots.indexOf(root);
    if (idx >= 0) roots.splice(idx, 1);
    act(() => {
      root.unmount();
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});
