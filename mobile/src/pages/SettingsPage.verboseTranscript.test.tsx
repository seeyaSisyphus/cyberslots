/**
 * @vitest-environment jsdom
 *
 * SettingsPage ·「详细过程（CLI 风格）」手机端独立开关卡（随桌面同步挂在「外观」分类）：
 * ① 桌面投影 `mobileVerboseTranscript` 缺省（undefined = 旧桌面）时**整卡不渲染**；
 * ② 有字段时渲染「总开关 + 逐引擎」，显示「已开启 N/M」；
 * ③ 写入走 `settings.update` 的 `mobileVerboseTranscript`（整表按引擎浅覆盖），
 *    绝不写桌面的 `verboseTranscript`；
 * ④ 整行可点（不是只有右侧 Toggle 能点）。
 */

import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import SettingsPage, { resetSettingsBrowseStateForTest } from './SettingsPage';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);
vi.mock('../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../components/PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../components/PushDeviceManager', () => ({ PushDeviceManager: () => null }));

function baseSettings(verbose?: Record<string, boolean>): never {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['kimi', 'codex'],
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
    ...(verbose !== undefined ? { mobileVerboseTranscript: verbose } : {}),
  } as never;
}

describe('SettingsPage · 详细过程（CLI 风格）手机端开关', () => {
  let host: HTMLDivElement;
  let root: Root;
  let updateSettings: ReturnType<typeof vi.fn>;

  const flush = async (): Promise<void> => {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  };
  const click = async (el: Element | null | undefined): Promise<void> => {
    expect(el).toBeTruthy();
    await act(async () => {
      (el as HTMLElement).click();
    });
    await flush();
  };
  /** 切到指定一级分类（与桌面同步：详细过程卡挂在「外观」）。 */
  const openCategory = async (label: string): Promise<void> => {
    const tab = [...host.querySelectorAll<HTMLButtonElement>('.no-scrollbar button')].find(
      (b) => (b.textContent ?? '').trim() === label,
    );
    await click(tab);
  };
  /** 默认落在「外观」分类（该卡已从「通用」移出）。 */
  const mountPage = async (): Promise<void> => {
    await act(async () => {
      root.render(<SettingsPage />);
    });
    await flush();
    await openCategory('外观');
  };
  const rowOf = (label: string): HTMLElement | undefined =>
    [...host.querySelectorAll<HTMLElement>('[role="button"]')].find(
      (el) => el.querySelector('[data-settings-row], div') !== null && (el.textContent ?? '').includes(label),
    );

  beforeEach(() => {
    resetSettingsBrowseStateForTest();
    useI18nStore.setState({ locale: 'zh' });
    localStorage.clear();
    updateSettings = vi.fn().mockResolvedValue(undefined);
    const callSpy = client.call as unknown as ReturnType<typeof vi.fn>;
    callSpy.mockReset();
    callSpy.mockImplementation(async () => ({}));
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
    // 必须 unmount：挂载态下清空 document.body 会让 vitest 记 unhandled error。
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('桌面投影缺字段（旧桌面）→ 整卡不渲染', async () => {
    await mountPage();
    expect(host.textContent).not.toContain('详细过程（CLI 风格）');
  });

  it('「通用」分类不再承载该卡（已移入「外观」）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ kimi: true }) });
    await act(async () => {
      root.render(<SettingsPage />);
    });
    await flush();
    expect(host.textContent).not.toContain('详细过程（CLI 风格）');
    await openCategory('外观');
    expect(host.textContent).toContain('详细过程（CLI 风格）');
  });

  it('「外观」分类内该卡排在「输入框功能区设置」之后（页末）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ kimi: true }) });
    await mountPage();
    const text = host.textContent ?? '';
    const composerAt = text.indexOf('输入框功能区设置');
    const verboseAt = text.indexOf('详细过程（CLI 风格）');
    expect(composerAt).toBeGreaterThanOrEqual(0);
    expect(verboseAt).toBeGreaterThan(composerAt);
  });

  it('有字段 → 渲染总开关 + 逐引擎，并显示「已开启 N/M」', async () => {
    useRemoteStore.setState({ settings: baseSettings({ kimi: true }) });
    await mountPage();
    expect(host.textContent).toContain('详细过程（CLI 风格）');
    expect(host.textContent).toContain('全部引擎');
    expect(host.textContent).toContain('已开启 1/2');
    expect(host.textContent).toContain('Kimi');
    expect(host.textContent).toContain('Codex');
  });

  it('整行可点：点引擎行发出 mobileVerboseTranscript 补丁（不写桌面字段）', async () => {
    useRemoteStore.setState({ settings: baseSettings({}) });
    await mountPage();
    await click(rowOf('Codex'));
    expect(updateSettings).toHaveBeenCalledTimes(1);
    expect(updateSettings.mock.calls[0]![0]).toEqual({ mobileVerboseTranscript: { codex: true } });
  });

  it('总开关：部分开启时点一下全部打开（所有引擎 true）', async () => {
    useRemoteStore.setState({ settings: baseSettings({ kimi: true }) });
    await mountPage();
    await click(rowOf('全部引擎'));
    const patch = updateSettings.mock.calls[0]![0] as { mobileVerboseTranscript: Record<string, boolean> };
    expect(patch.mobileVerboseTranscript).toEqual({ kimi: true, codex: true });
  });
});
