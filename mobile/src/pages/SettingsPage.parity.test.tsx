/**
 * @vitest-environment jsdom
 *
 * 手机端设置跨端补齐回归（本次「手机端设置做全」新增项）：
 * - 通用：错误自动重试（无人值守跑任务）/ 费用显示币种与汇率；
 * - 权限：未信任目录自动信任；
 * - 上下文：代码折叠行数、满窗降切规则增删改、HTML 实时预览两个开关；
 * - 工具：终端滚动历史。
 * 断言落在 settings.update 的实际 patch 上（这些字段必须真的发给桌面）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-09-10T00:00:00.000Z';
Element.prototype.scrollTo = (): void => undefined;

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  class RpcClientMock {
    call = vi.fn(async () => ({}));
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});
vi.mock('../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../components/PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../components/PushDeviceManager', () => ({ PushDeviceManager: () => null }));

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
    kimiPreferKap: false,
    dshEnabled: false,
    autoCompactRatio: 80,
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
    terminalScrollback: false,
    contextFallbackRules: [],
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

  it('上下文：代码折叠行数 + 满窗降切规则新增', async () => {
    await openCategory('上下文');
    const collapseInput = host.querySelectorAll('input')[0];
    await setInput(collapseInput as HTMLInputElement, '40');
    await blur(collapseInput as HTMLInputElement);
    expect(updateSettings).toHaveBeenLastCalledWith({ codeCollapseThreshold: 40 });

    await click(buttonsIn('添加规则')[0]);
    const rowInputs = Array.from(host.querySelectorAll('input'));
    const [matchInput, toInput] = [rowInputs[rowInputs.length - 2], rowInputs[rowInputs.length - 1]];
    await setInput(matchInput as HTMLInputElement, 'k3 256k');
    await setInput(toInput as HTMLInputElement, 'k3');
    await blur(toInput as HTMLInputElement);
    const calls = updateSettings.mock.calls.map((c) => JSON.stringify(c[0]));
    expect(calls.some((c) => c.includes('"contextFallbackRules":[{"match":"k3 256k","to":"k3"}]'))).toBe(true);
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

  it('工具：终端滚动历史开关发出 patch', async () => {
    await openCategory('工具');
    await click(toggleFor('终端滚动历史'));
    expect(updateSettings).toHaveBeenLastCalledWith({ terminalScrollback: true });
  });
});
