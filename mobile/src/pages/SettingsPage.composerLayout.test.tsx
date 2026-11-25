/**
 * @vitest-environment jsdom
 *
 * SettingsPage「输入框」分类：
 * - 单项写入只补 mobile[kimi][action]，不覆盖其他引擎/设备档案；
 * - 从电脑复制、恢复此引擎默认、激活快捷图标开关都发对应补丁；
 * - 旧宿主 composerLayout=undefined 只读升级提示，不拿默认覆盖；
 * - applyPublicSettingsPatch 对 composerLayout 走共享 merge。
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as unknown as { __BUILD_AT__: string }).__BUILD_AT__ = '2026-11-23T00:00:00.000Z';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal<typeof import('../rpc/client')>()),
);
vi.mock('../hooks/useAutoUpdate', () => ({ useAutoUpdate: () => ({ checking: false, checkNow: vi.fn() }) }));
vi.mock('../components/PushSettings', () => ({ PushSettings: () => null }));
vi.mock('../components/PushDeviceManager', () => ({ PushDeviceManager: () => null }));

import { buildComposerDeviceCopyPatch, type ComposerLayout } from '@shared/composerLayout';

import SettingsPage, { applyPublicSettingsPatch, resetSettingsBrowseStateForTest } from './SettingsPage';
import { useI18nStore } from '../i18n';
import type { PublicSettings } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { readMobileComposerLayout } from './session/useSessionComposerLayout';

function baseSettings(composerLayout?: ComposerLayout): PublicSettings {
  return {
    themeMode: 'dark',
    language: 'zh',
    closeBehavior: 'tray',
    defaultPermissionMode: 'default',
    defaultPlanMode: false,
    engineOrder: ['kimi', 'codex'],
    workspaces: [],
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
    ...(composerLayout !== undefined ? { composerLayout } : {}),
  } as unknown as PublicSettings;
}

describe('applyPublicSettingsPatch · composerLayout 增量合并', () => {
  it('单项补丁只改移动设备档案，桌面端保持原样', () => {
    const layout: ComposerLayout = {
      desktop: { placements: { goal: 'menu' } },
      mobile: { placements: { plan: 'inline', goal: 'inline' } },
      mobileActiveShortcuts: false,
    };
    const next = applyPublicSettingsPatch(baseSettings(layout), {
      composerLayout: { mobile: { placements: { files: 'inline' } } },
    });
    expect(readMobileComposerLayout(next)).toEqual({
      desktop: { placements: { goal: 'menu' } },
      mobile: {
        placements: { plan: 'inline', goal: 'inline', files: 'inline' },
      },
      mobileActiveShortcuts: false,
    });
  });

  it('null 清除指定动作或整端覆盖，不影响 mobileActiveShortcuts 与桌面端', () => {
    const layout: ComposerLayout = {
      desktop: { placements: { goal: 'menu' } },
      mobile: { placements: { plan: 'inline', files: 'inline' } },
      mobileActiveShortcuts: false,
    };
    const clearedAction = applyPublicSettingsPatch(baseSettings(layout), {
      composerLayout: { mobile: { placements: { files: null } } },
    });
    expect(readMobileComposerLayout(clearedAction)).toEqual({
      desktop: { placements: { goal: 'menu' } },
      mobile: { placements: { plan: 'inline' } },
      mobileActiveShortcuts: false,
    });

    const resetMobile = applyPublicSettingsPatch(baseSettings(layout), {
      composerLayout: { mobile: null },
    });
    expect(readMobileComposerLayout(resetMobile)).toEqual({
      desktop: { placements: { goal: 'menu' } },
      mobileActiveShortcuts: false,
    });
  });
});

const roots: Root[] = [];

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

function buttonsIn(host: ParentNode, text: string): HTMLButtonElement[] {
  return Array.from(host.querySelectorAll('button')).filter((b) => (b.textContent ?? '').trim() === text);
}

function rowFor(host: HTMLElement, label: string): HTMLElement | null {
  const labelNode = Array.from(host.querySelectorAll('div')).find(
    (d) => d.children.length === 0 && (d.textContent ?? '').trim() === label,
  );
  return labelNode?.closest<HTMLElement>('div.flex.flex-wrap') ?? null;
}

async function toggleInRow(host: HTMLElement, label: string, option: string): Promise<void> {
  const row = rowFor(host, label);
  expect(row, `未找到「${label}」行`).toBeTruthy();
  const btn = buttonsIn(row!, option)[0];
  expect(btn, `「${label}」行缺少「${option}」选项`).toBeTruthy();
  await act(async () => {
    btn!.click();
  });
  await flush();
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  localStorage.clear();
  resetSettingsBrowseStateForTest();
  useRemoteStore.setState({
    connState: 'ready',
    settings: baseSettings({ mobile: { placements: { goal: 'inline' } } }),
    updateSettings: vi.fn().mockResolvedValue(undefined) as never,
    deviceName: 'phone',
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
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = '';
  vi.clearAllMocks();
});

async function renderPage(settings: PublicSettings): Promise<HTMLDivElement> {
  useRemoteStore.setState({ settings });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => root.render(<SettingsPage />));
  await flush();
  return host;
}

describe('SettingsPage · 通用内联输入框功能区设置', () => {
  it('不再单独出现「输入框」分类，通用页直接呈现「输入框功能区设置」且无引擎下拉框', async () => {
    const host = await renderPage(baseSettings({}));
    const catTabs = Array.from(host.querySelectorAll('.no-scrollbar button')).map((b) =>
      (b.textContent ?? '').trim(),
    );
    expect(catTabs).not.toContain('输入框');
    expect(host.textContent).toContain('输入框功能区设置');
    expect(host.textContent).not.toContain('选择引擎');
    expect(rowFor(host, 'Swarm')?.textContent).toContain('仅 Kimi Code / Antigravity');
  });

  it('单项 Segmented 写入发 mobile.placements 补丁，上移按钮发 mobile.order 补丁', async () => {
    const host = await renderPage(baseSettings({ mobile: { placements: { goal: 'inline' } } }));
    await toggleInRow(host, '文件', '输入框');

    const updateSettings = useRemoteStore.getState().updateSettings as unknown as ReturnType<typeof vi.fn>;
    expect(updateSettings).toHaveBeenLastCalledWith({
      composerLayout: { mobile: { placements: { files: 'inline' } } },
    });
    expect(readMobileComposerLayout(useRemoteStore.getState().settings)).toEqual({
      mobile: { placements: { goal: 'inline', files: 'inline' } },
    });

    const moveUp = host.querySelector<HTMLButtonElement>('button[aria-label="上移 Swarm"]');
    expect(moveUp).toBeTruthy();
    await act(async () => {
      moveUp!.click();
    });
    await flush();
    expect(updateSettings).toHaveBeenLastCalledWith({
      composerLayout: {
        mobile: {
          order: [
            'race',
            'xagent',
            'files',
            'photos',
            'voice',
            'expand',
            'permission',
            'plan',
            'swarm',
            'goal',
            'tower',
          ],
        },
      },
    });
  });

  it('从电脑复制与恢复默认都发结构化补丁', async () => {
    const layout: ComposerLayout = { mobile: { placements: { files: 'inline' } } };
    const host = await renderPage(baseSettings(layout));

    await act(async () => {
      buttonsIn(host, '从电脑复制')[0]?.click();
    });
    await flush();
    const updateSettings = useRemoteStore.getState().updateSettings as unknown as ReturnType<typeof vi.fn>;
    expect(updateSettings).toHaveBeenLastCalledWith({
      composerLayout: buildComposerDeviceCopyPatch(layout, 'desktop', 'mobile'),
    });

    await act(async () => {
      buttonsIn(host, '恢复默认')[0]?.click();
    });
    await flush();
    expect(updateSettings).toHaveBeenLastCalledWith({
      composerLayout: { mobile: null },
    });
  });

  it('激活快捷图标开关写入 mobileActiveShortcuts，不覆盖设备档案', async () => {
    const layout: ComposerLayout = { mobile: { placements: { goal: 'inline' } }, mobileActiveShortcuts: false };
    const host = await renderPage(baseSettings(layout));

    const row = rowFor(host, '激活模式显示快捷图标');
    expect(row).toBeTruthy();
    const toggle = row!.querySelector<HTMLButtonElement>('button[aria-pressed]');
    expect(toggle?.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      toggle!.click();
    });
    await flush();

    const updateSettings = useRemoteStore.getState().updateSettings as unknown as ReturnType<typeof vi.fn>;
    expect(updateSettings).toHaveBeenLastCalledWith({ composerLayout: { mobileActiveShortcuts: true } });
    expect(readMobileComposerLayout(useRemoteStore.getState().settings)).toEqual({
      mobile: { placements: { goal: 'inline' } },
      mobileActiveShortcuts: true,
    });
  });

  it('旧宿主 undefined 只读升级提示，不渲染编辑控件', async () => {
    const host = await renderPage(baseSettings());
    expect(host.textContent).toContain('桌面端版本过旧');
    expect(buttonsIn(host, '从电脑复制')).toHaveLength(0);
    expect(buttonsIn(host, '恢复默认')).toHaveLength(0);
    expect(rowFor(host, '文件')).toBeNull();
  });

  it('新宿主空档案 {} 可编辑且显示含 Swarm 在内的动作与 347px 预览', async () => {
    const host = await renderPage(baseSettings({}));
    for (const label of ['文件', '照片', '语音输入', '长文展开', 'Swarm']) {
      expect(rowFor(host, label), `缺少「${label}」行`).toBeTruthy();
    }
    expect(host.querySelector('[data-composer-preview]')?.textContent).toContain('手机端典型宽度（347px）');
    expect(buttonsIn(host, '从电脑复制')).toHaveLength(1);
  });
});
