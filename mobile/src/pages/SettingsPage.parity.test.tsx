/**
 * @vitest-environment jsdom
 *
 * 手机端设置跨端补齐回归（本次「手机端设置做全」新增项）：
 * - 通用：错误自动重试（无人值守跑任务）/ 费用显示币种与汇率；
 * - 权限：未信任目录自动信任；
 * - 上下文：代码折叠行数、HTML 实时预览两个开关；
 * - 工具：DSH 总开关与终端滚动历史开关已下架（引擎默认启用 / 终端回放恒开）。
 * 断言落在 settings.update 的实际 patch 上（这些字段必须真的发给桌面）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';


(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-09-10T00:00:00.000Z';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);
vi.mock('../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../components/PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../components/PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import { clearAntigravityPoolCache } from '@shared/antigravityPoolCache';
import SettingsPage from './SettingsPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

function baseSettings(): never {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['codex'],
    notifications: { taskComplete: true, question: true, error: true },
    vision: { enabled: false },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
    engineTurnTimeoutMin: 0,
    engineDefaults: {},
    displayCurrency: 'usd',
    cnyRate: 7.2,
    mobileTheme: 'dark',
    mobileLanguage: 'zh',
    codeCollapseThreshold: 20,
    htmlPreviewEnabled: true,
    htmlPreviewExternalResources: false,
    fullLoadRttMs: 200,
    errorRetry: { enabled: false, maxAttempts: 3 },
    workspaceAutoTrust: false,
    screencast: { browserEnabled: false, computerEnabled: false, inputEnabled: true, pinSet: false },
  } as never;
}

describe('SettingsPage 跨端设置补齐', () => {
  let host: HTMLDivElement;
  let root: Root;
  let callSpy: ReturnType<typeof vi.fn>;
  let updateSettings: ReturnType<typeof vi.fn>;

  const buttonsIn = (text: string): HTMLButtonElement[] =>
    Array.from(host.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === text);
  const toggleFor = (label: string): HTMLButtonElement | undefined =>
    Array.from(host.querySelectorAll<HTMLButtonElement>('button[aria-pressed]')).find((b) =>
      ((b.parentElement?.parentElement?.textContent ?? '') as string).includes(label),
    );
  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const openCategory = async (label: string): Promise<void> => {
    await act(async () => {
      root.render(<SettingsPage />);
    });
    await flush();
    await act(async () => {
      buttonsIn(label)[0]?.click();
    });
    await flush();
  };
  const click = async (el: Element | undefined): Promise<void> => {
    expect(el).toBeTruthy();
    await act(async () => {
      (el as HTMLElement).click();
    });
    await flush();
  };
  const setInput = async (el: HTMLInputElement | undefined, value: string): Promise<void> => {
    expect(el).toBeTruthy();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(el, value);
      el?.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  const blur = async (el: HTMLInputElement | undefined): Promise<void> => {
    await act(async () => {
      el?.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
      el?.blur();
    });
    await flush();
  };

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    localStorage.clear();
    updateSettings = vi.fn().mockResolvedValue(undefined);
    callSpy = client.call as unknown as ReturnType<typeof vi.fn>;
    callSpy.mockReset();
    callSpy.mockResolvedValue({});
    useRemoteStore.setState({
      connState: 'ready',
      settings: baseSettings(),
      updateSettings: updateSettings as never,
      deviceName: 'Mi14Ultra',
      deviceId: 'dev-1',
      relayUrl: 'wss://relay.example',
      relayCandidates: [],
      switchRelay: vi.fn(),
      hostId: 'host-1',
      hostInfo: { hostName: 'PC', appVersion: '0.1.0' } as never,
      showToast: vi.fn(),
      unpair: vi.fn(),
      refreshAll: vi.fn(),
    });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('通用：错误重试开关 + 费用显示币种/汇率都真的发出 patch', async () => {
    await openCategory('通用');
    await click(toggleFor('错误自动重试'));
    expect(updateSettings).toHaveBeenLastCalledWith({ errorRetry: { enabled: true, maxAttempts: 3 } });

    await click(buttonsIn('人民币 (¥)')[0]);
    expect(updateSettings).toHaveBeenLastCalledWith({ displayCurrency: 'cny' });

    // 汇率（小数）失焦提交
    const rateInput = Array.from(host.querySelectorAll('input')).find((i) =>
      ((i.parentElement?.parentElement?.textContent ?? '') as string).includes('美元汇率'),
    );
    await setInput(rateInput, '7.35');
    await blur(rateInput);
    const calls = updateSettings.mock.calls.map((c) => JSON.stringify(c[0]));
    expect(calls.some((c) => c.includes('"cnyRate":7.35'))).toBe(true);
  });

  it('权限：自动信任新目录开关发出 patch', async () => {
    await openCategory('权限');
    await click(toggleFor('自动信任新目录'));
    expect(updateSettings).toHaveBeenLastCalledWith({ workspaceAutoTrust: true });
  });

  it('上下文：代码折叠行数发出 patch', async () => {
    await openCategory('上下文');
    const collapseInput = host.querySelectorAll('input')[0];
    await setInput(collapseInput as HTMLInputElement, '40');
    await blur(collapseInput as HTMLInputElement);
    expect(updateSettings).toHaveBeenLastCalledWith({ codeCollapseThreshold: 40 });
  });

  it('HTML 预览：总开关与外部资源默认开关都真的发出 patch', async () => {
    await openCategory('上下文');
    // 默认开启：点一下就关闭
    await click(toggleFor('HTML 实时预览'));
    expect(updateSettings).toHaveBeenLastCalledWith({ htmlPreviewEnabled: false });
    // 默认阻止：点一下就允许
    await click(toggleFor('预览默认允许外部资源'));
    expect(updateSettings).toHaveBeenLastCalledWith({ htmlPreviewExternalResources: true });
  });

  it('工具：DSH 总开关与终端滚动历史开关均已下架', async () => {
    await openCategory('工具');
    // DSH 引擎默认启用；终端回放由后端内存回放无条件提供 —— 两者都不再有写入入口。
    expect(toggleFor('DSH')).toBeUndefined();
    expect(toggleFor('终端滚动历史')).toBeUndefined();
    // 同组真实工具开关仍在（防整组误删）
    expect(toggleFor('浏览器控制')).toBeDefined();
  });

  it('引擎 · Antigravity：非隔离平台隐藏自动切号并收敛为单账号，多账号平台保留开关与槽位', async () => {
    const winPool = {
      activeSlot: 1,
      queriedAt: 1,
      multiAccountSupported: false,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'win@example.com' },
        { slot: 2, isolated: true, configured: false, status: 'unverified' },
        { slot: 3, isolated: true, configured: false, status: 'unverified' },
        { slot: 4, isolated: true, configured: false, status: 'unverified' },
      ],
    };
    const linuxPool = {
      activeSlot: 1,
      queriedAt: 2,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'linux1@example.com' },
        { slot: 2, isolated: true, configured: false, status: 'auth-required' },
        { slot: 3, isolated: true, configured: false, status: 'auth-required' },
        { slot: 4, isolated: true, configured: false, status: 'auth-required' },
      ],
    };

    useRemoteStore.setState({ settings: { ...(baseSettings() as Record<string, unknown>), engineOrder: ['antigravity'] } as never });
    callSpy.mockImplementation(async (method) => (method === 'antigravity.accounts' ? winPool : {}));
    await openCategory('引擎');

    expect(toggleFor('额度耗尽自动切号')).toBeUndefined();
    expect(host.textContent).toContain('当前账号');
    expect(host.textContent).toContain('win@example.com');
    expect(host.textContent).not.toContain('未验证的独立账号');

    // 切为支持多账号的主机快照并点刷新，开关与多槽管理行显现且可写入。
    callSpy.mockImplementation(async (method) => (method === 'antigravity.accounts' ? linuxPool : {}));
    await click(host.querySelector<HTMLButtonElement>('button[aria-label="刷新账号状态"]') ?? undefined);
    expect(host.textContent).toContain('账号池管理');
    expect(host.textContent).toContain('#2');
    await click(toggleFor('额度耗尽自动切号'));
    expect(updateSettings).toHaveBeenLastCalledWith({ antigravityAutoSwitch: true });
  });

  it('引擎 · Antigravity：目录 RPC 失败时开关仍随多账号池显示；历史开启且加载中/切引擎后不闪现', async () => {
    const linuxPool = {
      activeSlot: 1,
      queriedAt: 2,
      multiAccountSupported: true,
      accounts: [
        { slot: 1, isolated: false, configured: true, status: 'ready', email: 'linux1@example.com' },
        { slot: 2, isolated: true, configured: false, status: 'auth-required' },
      ],
    };
    const winPool = {
      activeSlot: 1,
      queriedAt: 3,
      multiAccountSupported: false,
      accounts: [{ slot: 1, isolated: false, configured: true, status: 'ready', email: 'win@example.com' }],
    };
    let resolvePendingPool: ((value: unknown) => void) | undefined;

    useRemoteStore.setState({
      settings: { ...(baseSettings() as Record<string, unknown>), antigravityAutoSwitch: true, engineOrder: ['antigravity', 'codex'] } as never,
    });
    callSpy.mockImplementation(async (method) => {
      if (method === 'engine.settingsCatalog') throw new Error('catalog offline');
      if (method === 'antigravity.accounts') return linuxPool;
      return {};
    });

    await openCategory('引擎');
    expect(toggleFor('额度耗尽自动切号')?.getAttribute('aria-pressed')).toBe('true');

    // 切到 codex 再模拟切换宿主后切回 antigravity，加载未完成前应清零旧池状态且隐藏自动切号。
    await click(buttonsIn('Codex')[0]);
    clearAntigravityPoolCache(client.call);
    callSpy.mockImplementation((method) => {
      if (method === 'engine.settingsCatalog') return Promise.reject(new Error('catalog offline'));
      if (method === 'antigravity.accounts') return new Promise((resolve) => { resolvePendingPool = resolve; });
      return Promise.resolve({});
    });
    await click(buttonsIn('Antigravity')[0]);
    expect(toggleFor('额度耗尽自动切号')).toBeUndefined();

    // 若返回非隔离平台快照，即使历史开关为 true 也必须继续隐藏。
    await act(async () => {
      resolvePendingPool?.(winPool);
      await Promise.resolve();
    });
    await flush();
    expect(toggleFor('额度耗尽自动切号')).toBeUndefined();
  });

  it('通用 · 异常自动重试：开启后显示 429 限流处理策略并支持切换', async () => {
    await openCategory('通用');
    expect(buttonsIn('延后等待')).toHaveLength(0);
    expect(buttonsIn('不自动重试')).toHaveLength(0);

    useRemoteStore.setState({
      settings: {
        ...(baseSettings() as Record<string, unknown>),
        errorRetry: { enabled: true, maxAttempts: 3, rateLimitPolicy: 'delay' },
      } as never,
    });
    await openCategory('通用');
    expect(host.textContent).toContain('429 限流处理');
    const neverBtn = buttonsIn('不自动重试')[0];
    await click(neverBtn);
    expect(updateSettings).toHaveBeenLastCalledWith({
      errorRetry: { enabled: true, maxAttempts: 3, rateLimitPolicy: 'never' },
    });
  });
});
