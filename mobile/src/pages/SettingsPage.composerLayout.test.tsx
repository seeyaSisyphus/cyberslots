/**
 * @vitest-environment jsdom
 *
 * SettingsPage「输入框功能区设置」（Mobile Option B WYSIWYG）：
 * - 不再单独存在「输入框」一级分类；无「从电脑复制」按钮、无常规动作 inline 投放选项；
 * - 全项在「+ 菜单」内按新默认序呈现，支持 ↑/↓ 与拖拽重排、写 mobile.order；
 * - 只有「放大输入框」支持「自动 / 仅加号」，不展示不可配置的浏览器/电脑控制项；
 * - 语音麦克风仅随 settings.stt.enabled 只读镜像显隐；
 * - 旧宿主 composerLayout=undefined 只读升级提示，不拿默认覆盖。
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

import { type ComposerLayout } from '@shared/composerLayout';

import SettingsPage, { applyPublicSettingsPatch, resetSettingsBrowseStateForTest } from './SettingsPage';
import { useI18nStore } from '../i18n';
import type { PublicSettings } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';
import { readMobileComposerLayout } from './session/useSessionComposerLayout';

function baseSettings(composerLayout?: ComposerLayout, sttEnabled = false): PublicSettings {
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
    stt: { enabled: sttEnabled, provider: 'tencent-asr', languageCodes: [], customVocabulary: [] },
    ...(composerLayout !== undefined ? { composerLayout } : {}),
  } as unknown as PublicSettings;
}

describe('applyPublicSettingsPatch · composerLayout Option B 增量合并', () => {
  it('单项补丁只改移动设备档案，桌面端保持原样且忽略非法 mobile inline', () => {
    const layout: ComposerLayout = {
      desktop: { placements: { goal: 'menu' } },
      mobile: { placements: { expand: 'menu' } },
      mobileActiveShortcuts: false,
    };
    const next = applyPublicSettingsPatch(baseSettings(layout), {
      composerLayout: { mobile: { placements: { files: 'inline', expand: 'auto' } } },
    });
    expect(readMobileComposerLayout(next)).toEqual({
      desktop: { placements: { goal: 'menu' } },
      mobileActiveShortcuts: false,
    });
  });

  it('null 清除指定动作或整端覆盖，不影响 mobileActiveShortcuts 与桌面端', () => {
    const layout: ComposerLayout = {
      desktop: { placements: { goal: 'menu' } },
      mobile: { placements: { expand: 'menu' }, order: ['swarm', 'photos', 'files', 'expand', 'permission', 'plan', 'prompts', 'goal', 'tower', 'race', 'xagent', 'sessionLink'] },
      mobileActiveShortcuts: false,
    };
    const clearedAction = applyPublicSettingsPatch(baseSettings(layout), {
      composerLayout: { mobile: { placements: { expand: null } } },
    });
    expect(readMobileComposerLayout(clearedAction)).toEqual({
      desktop: { placements: { goal: 'menu' } },
      mobile: { order: ['swarm', 'photos', 'files', 'expand', 'permission', 'plan', 'prompts', 'goal', 'tower', 'race', 'xagent', 'sessionLink'] },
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

function rowFor(host: HTMLElement, actionId: string): HTMLElement | null {
  return host.querySelector<HTMLElement>(`[data-composer-action-row="${actionId}"]`);
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  localStorage.clear();
  resetSettingsBrowseStateForTest();
  useRemoteStore.setState({
    connState: 'ready',
    settings: baseSettings({ mobile: { placements: { expand: 'menu' } } }),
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
  // 与桌面同步：「输入框功能区设置」已从「通用」移入「外观」分类。
  const appearanceTab = [...host.querySelectorAll<HTMLButtonElement>('.no-scrollbar button')].find(
    (b) => (b.textContent ?? '').trim() === '外观',
  );
  expect(appearanceTab).toBeTruthy();
  await act(async () => appearanceTab!.click());
  await flush();
  return host;
}

describe('SettingsPage · 外观内联 Option B WYSIWYG 功能区设置', () => {
  it('不再单独出现「输入框」分类，外观页呈现展开 + 菜单、不含固定控制项且无从电脑复制', async () => {
    const host = await renderPage(baseSettings({}, true));
    const catTabs = Array.from(host.querySelectorAll('.no-scrollbar button')).map((b) =>
      (b.textContent ?? '').trim(),
    );
    expect(catTabs).not.toContain('输入框');
    expect(catTabs).toContain('外观');
    expect(host.textContent).toContain('输入框功能区设置');
    expect(host.textContent).not.toContain('选择引擎');
    expect(host.textContent).not.toContain('从电脑复制');
    expect(host.querySelector('[data-composer-zone="inline"]')).toBeNull();
    expect(rowFor(host, 'swarm')?.textContent).toContain('仅 Kimi Code / Antigravity');
    expect(rowFor(host, 'expand')?.textContent).toContain('放大输入框');
    expect(rowFor(host, 'expand')?.textContent).toContain('自动：平时在加号菜单');
    expect(host.querySelector('[data-composer-fixed-item]')).toBeNull();
    expect(host.textContent).not.toContain('浏览器控制');
    expect(host.textContent).not.toContain('电脑控制');
    expect(host.querySelector('[data-composer-preview-voice="on"]')).toBeTruthy();
  });

  it('放大输入框可切自动/仅加号，上移发 mobile.order 补丁，恢复默认发 mobile null', async () => {
    const host = await renderPage(baseSettings({}));
    const expandRow = rowFor(host, 'expand')!;
    const menuOnlyBtn = buttonsIn(expandRow, '仅加号')[0]!;
    await act(async () => {
      menuOnlyBtn.click();
    });
    await flush();

    const updateSettings = useRemoteStore.getState().updateSettings as unknown as ReturnType<typeof vi.fn>;
    expect(updateSettings).toHaveBeenLastCalledWith({
      composerLayout: { mobile: { placements: { expand: 'menu' } } },
    });

    const moveUp = host.querySelector<HTMLButtonElement>('button[aria-label="上移 Swarm"]')!;
    await act(async () => {
      moveUp.click();
    });
    await flush();
    expect(updateSettings).toHaveBeenLastCalledWith({
      composerLayout: {
        mobile: {
          order: [
            'photos',
            'files',
            'expand',
            'permission',
            'plan',
            'prompts',
            'swarm',
            'goal',
            'tower',
            'race',
            'xagent',
            'sessionLink',
          ],
        },
      },
    });

    await act(async () => {
      buttonsIn(host, '恢复默认')[0]?.click();
    });
    await flush();
    expect(updateSettings).toHaveBeenLastCalledWith({
      composerLayout: { mobile: null },
    });
  });

  it('激活快捷图标开关与模拟输入框同卡并显式展示副标说明，语音关闭时预览隐藏麦克风', async () => {
    const layout: ComposerLayout = { mobile: { placements: { expand: 'menu' } }, mobileActiveShortcuts: false };
    const host = await renderPage(baseSettings(layout, false));

    const previewStage = host.querySelector<HTMLElement>('[data-composer-preview="mobile"]')!;
    const previewComposerCard = host.querySelector<HTMLElement>('[data-composer-preview-composer="1"]')!;
    expect(previewStage.style.maxWidth).toBe('');
    expect(previewStage.contains(previewComposerCard)).toBe(true);
    expect(host.querySelector('[data-composer-preview-voice="on"]')).toBeNull();

    const labelEl = Array.from(host.querySelectorAll('div')).find(
      (d) => d.children.length === 0 && (d.textContent ?? '').trim() === '激活模式显示快捷图标',
    )!;
    const toggle = labelEl.closest<HTMLElement>('div.flex.flex-wrap')!.querySelector<HTMLButtonElement>('button[aria-pressed]')!;
    expect(previewComposerCard.contains(toggle)).toBe(true);
    expect(previewComposerCard.textContent).toContain('开启后，计划、目标、Swarm、Tower、赛马、跨引擎子代理与关联对话在激活时额外出现在输入框内');
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      toggle.click();
    });
    await flush();

    const updateSettings = useRemoteStore.getState().updateSettings as unknown as ReturnType<typeof vi.fn>;
    expect(updateSettings).toHaveBeenLastCalledWith({ composerLayout: { mobileActiveShortcuts: true } });
    expect(readMobileComposerLayout(useRemoteStore.getState().settings)).toEqual({
      mobile: { placements: { expand: 'menu' } },
      mobileActiveShortcuts: true,
    });
    const shortcutsPill = host.querySelector<HTMLElement>('[data-composer-preview-shortcuts="on"]')!;
    expect(shortcutsPill.className).toContain('min-w-0');
    expect(shortcutsPill.className).toContain('overflow-hidden');
    expect(shortcutsPill.firstElementChild?.className).toContain('px-3');
  });

  it('旧宿主 undefined 只读升级提示，不渲染编辑控件', async () => {
    const host = await renderPage(baseSettings());
    expect(host.textContent).toContain('桌面端版本过旧');
    expect(buttonsIn(host, '恢复默认')).toHaveLength(0);
    expect(rowFor(host, 'files')).toBeNull();
  });

  it('拖拽把手支持 pointer 重排写回 mobile.order，卸载后自动清理 window 监听', async () => {
    const host = await renderPage(baseSettings({}));
    const menuZone = host.querySelector<HTMLElement>('[data-composer-zone="menu"]')!;
    const rows = Array.from(menuZone.querySelectorAll<HTMLElement>('[data-composer-zone-item]'));
    rows.forEach((row, i) => {
      row.getBoundingClientRect = () =>
        ({ top: i * 40, left: 0, width: 320, height: 40, bottom: (i + 1) * 40, right: 320, x: 0, y: i * 40, toJSON: () => ({}) }) as DOMRect;
    });

    const grip = host.querySelector<HTMLButtonElement>('button[aria-label="拖拽排序 文件"]')!;
    const makePointer = (type: string, clientY: number): Event => {
      const Ctor = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
      const ev = new Ctor(type, { bubbles: true, cancelable: true, clientX: 20, clientY });
      Reflect.set(ev, 'pointerId', 7);
      Reflect.set(ev, 'pointerType', 'touch');
      Reflect.set(ev, 'button', 0);
      return ev;
    };

    await act(async () => {
      grip.dispatchEvent(makePointer('pointerdown', 60));
    });
    await act(async () => {
      window.dispatchEvent(makePointer('pointermove', 140));
    });
    await act(async () => {
      window.dispatchEvent(makePointer('pointerup', 140));
    });
    await flush();

    const updateSettings = useRemoteStore.getState().updateSettings as unknown as ReturnType<typeof vi.fn>;
    expect(updateSettings).toHaveBeenCalledTimes(1);
    const patch = updateSettings.mock.calls[0]?.[0] as { composerLayout?: ComposerLayout };
    expect(patch.composerLayout?.mobile?.order?.indexOf('files')).toBe(3);

    // 未放手前卸载组件 → 清理 window 监听，后续 move/up 不应再提交任何更新
    updateSettings.mockClear();
    await act(async () => {
      grip.dispatchEvent(makePointer('pointerdown', 60));
    });
    for (const root of roots.splice(0)) act(() => root.unmount());
    await act(async () => {
      window.dispatchEvent(makePointer('pointermove', 180));
      window.dispatchEvent(makePointer('pointerup', 180));
    });
    expect(updateSettings).not.toHaveBeenCalled();
  });

  it('★ 输入框显示 Provider 名三态下拉与显示自定义站点地址（Host）开关写回 mobile，且 applyPublicSettingsPatch 正确处理往返', async () => {
    const host = await renderPage(baseSettings({}));
    expect(host.querySelector('[data-composer-preview-composer="1"]')?.textContent).toContain('Claude/Sonnet');
    const modeTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.includes('仅多 Provider（默认）'),
    )!;
    expect(modeTrigger).toBeTruthy();

    await act(async () => {
      modeTrigger.click();
    });
    await flush();
    const alwaysOpt = Array.from(document.body.querySelectorAll<HTMLButtonElement>('button')).find(
      (b) => b.textContent?.trim() === '一律显示',
    )!;
    await act(async () => {
      alwaysOpt.click();
    });
    await flush();

    const updateSettings = useRemoteStore.getState().updateSettings as unknown as ReturnType<typeof vi.fn>;
    expect(updateSettings).toHaveBeenLastCalledWith({
      composerLayout: { mobile: { showModelProvider: true, showSingleProvider: true } },
    });

    const hostToggle = host.querySelector<HTMLButtonElement>('button[aria-label="显示自定义站点地址（Host）"]')!;
    expect(host.querySelector('[data-composer-preview-host]')).toBeNull();
    expect(hostToggle.getAttribute('aria-pressed')).toBe('false');
    await act(async () => {
      hostToggle.click();
    });
    await flush();
    expect(updateSettings).toHaveBeenLastCalledWith({
      composerLayout: { mobile: { showProviderHost: true } },
    });

    // always + showProviderHost=true 在手机端预览卡片同样联动展示
    const alwaysHost = await renderPage(
      baseSettings({ mobile: { showSingleProvider: true, showProviderHost: true } }),
    );
    expect(alwaysHost.querySelector('[data-composer-preview-composer="1"]')?.textContent).toContain('Anthropic/Sonnet');
    expect(alwaysHost.querySelector('[data-composer-preview-host]')?.textContent).toContain('relay.example.com');

    const off = applyPublicSettingsPatch(baseSettings({}), {
      composerLayout: { mobile: { showModelProvider: false } },
    });
    expect(off.composerLayout?.mobile?.showModelProvider).toBe(false);

    const onAgain = applyPublicSettingsPatch(off, {
      composerLayout: { mobile: { showModelProvider: true } },
    });
    expect(onAgain.composerLayout?.mobile?.showModelProvider).toBeUndefined();

    const reset = applyPublicSettingsPatch(off, {
      composerLayout: { mobile: null },
    });
    expect(reset.composerLayout?.mobile).toBeUndefined();
  });
});
