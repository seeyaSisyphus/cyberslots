// @vitest-environment jsdom
/**
 * 设置 → 费率「自动合并模型」开关：位置、默认态、点击写入 patch。
 *
 * 开关是**全局语义**（不是视图筛选）：点击只提交 `usageGrouping`，不碰费率条目；
 * 默认关闭（老配置回填 false，见 settings.usageGrouping.test.ts）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import { useChatStore } from '../store/chatStore';
import SettingsView from './SettingsView';

let container: HTMLDivElement;
let root: Root;
let commitSpy: Mock<(patch: Record<string, unknown>) => void>;

function baseSettings(): never {
  return {
    language: 'zh',
    themeMode: 'dark',
    engineOrder: ['codex'],
    engineAvailability: null,
    displayCurrency: 'usd',
    cnyRate: 7.2,
    userPricing: [],
    pricingExcluded: [],
    engineDefaults: {},
    engineTurnTimeoutMin: 0,
    errorRetry: { enabled: false, maxAttempts: 3, maxDelayMin: 1 },
    collapseLines: 20,
    rightPanelWidth: 420,
    treeWidth: 240,
    logRetentionDays: 14,
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
    dshEnabled: false,
    usageGrouping: { enabled: false },
  } as never;
}

/** 打开设置页并切到「费率」，冲净 pricingTable 的 promise。 */
async function openPricing(): Promise<void> {
  act(() => root.render(<SettingsView />));
  act(() => useChatStore.setState({ settingsOpen: true }));
  const nav = Array.from(container.querySelectorAll('aside button')).find((b) =>
    (b.textContent ?? '').includes('费率'),
  );
  if (!nav) throw new Error('未找到「费率」导航按钮');
  act(() => (nav as HTMLButtonElement).click());
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  commitSpy = vi.fn();
  window.cyberslots = new Proxy(
    {
      pricingTable: () => Promise.resolve([]),
      holidayCalendarStatus: () => Promise.resolve(undefined),
      appLoginItemGet: () => Promise.resolve({ enabled: false }),
    } as unknown as typeof window.cyberslots,
    {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string, unknown>)[prop as string];
        if (typeof prop === 'string' && !prop.startsWith('__')) return () => Promise.resolve(undefined);
        return undefined;
      },
    },
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useChatStore.setState({
    settings: baseSettings(),
    settingsOpen: false,
    settingsFocusEngine: null,
    engineAvailability: null,
    compatAudit: null,
    saveSettings: ((patch: Record<string, unknown>) => {
      commitSpy(patch);
      return Promise.resolve();
    }) as never,
    refreshEngineConfigs: (() => Promise.resolve()) as never,
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('费率页「自动合并模型」开关', () => {
  it('渲染在费率区且默认关闭；点击提交 usageGrouping.enabled=true', async () => {
    await openPricing();
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="自动合并模型"]');
    expect(toggle).toBeTruthy();
    expect(container.textContent).toContain('同一渠道下的同一模型');
    expect(commitSpy).not.toHaveBeenCalled();
    act(() => toggle!.click());
    expect(commitSpy).toHaveBeenCalledWith({ usageGrouping: { enabled: true } });
  });

  it('已开启时开关呈选中态（aria-label 仍可定位）', async () => {
    useChatStore.setState({
      settings: { ...(baseSettings() as unknown as Record<string, unknown>), usageGrouping: { enabled: true } } as never,
    });
    await openPricing();
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="自动合并模型"]');
    expect(toggle).toBeTruthy();
    // Toggle 用 bg-accent 表达选中（无 aria-checked 约定，沿用既有组件语义）。
    expect(toggle!.className).toContain('bg-accent');
  });
});
