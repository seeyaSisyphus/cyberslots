// @vitest-environment jsdom
/**
 * SettingsView × 输入框分类集成契约：
 * 1. 左侧导航出现「输入框」，点击后渲染设备 / 引擎 / 动作位置；
 * 2. 在真实 SettingsView → SettingsComposer → chatStore.saveSettings 链路上，
 *    改动一行会让内层 window.cyberslots.settingsSet 收到 composerLayout 稀疏 patch。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import SettingsView from './SettingsView';

const roots: Root[] = [];

function baseSettings(): never {
  return {
    language: 'zh',
    themeMode: 'dark',
    engineOrder: ['codex'],
    engineAvailability: null,
    pricing: { currency: 'usd', usdCnyRate: 7.2, sources: [] },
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
  } as never;
}

function mount(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => root.render(<SettingsView />));
  return { container, root };
}

function navButton(container: HTMLElement, label: string): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll<HTMLButtonElement>('aside button')).find(
    (b) => (b.textContent ?? '').trim() === label,
  );
  if (!button) throw new Error(`nav button not found: ${label}`);
  return button;
}

function rowByText(container: HTMLElement, text: string): HTMLElement {
  const row = Array.from(container.querySelectorAll<HTMLElement>('[data-settings-row]')).find((el) =>
    (el.textContent ?? '').includes(text),
  );
  if (!row) throw new Error(`settings row not found: ${text}`);
  return row;
}

function clickSegment(row: HTMLElement, label: string): void {
  const button = Array.from(row.querySelectorAll<HTMLButtonElement>('button')).find((b) =>
    (b.textContent ?? '').includes(label),
  );
  if (!button) throw new Error(`segment not found: ${label}`);
  act(() => button.click());
}

let settingsSet: ReturnType<typeof vi.fn>;

beforeEach(() => {
  document.body.innerHTML = '';
  const settings = baseSettings();
  settingsSet = vi.fn(async () => settings);
  Reflect.set(
    window,
    'cyberslots',
    new Proxy(
      {
        appLoginItemGet: () => Promise.resolve({ supported: false, enabled: false }),
        appContextMenuGet: () => Promise.resolve({ supported: false, enabled: false }),
        settingsSet,
      },
      {
        get: (target, key) => (key in target ? Reflect.get(target, key) : () => Promise.resolve(undefined)),
      },
    ),
  );
  useChatStore.setState({
    settings,
    settingsOpen: true,
    sessions: [],
    activeSessionId: null,
  } as never);
});

afterEach(() => {
  for (const root of roots.splice(0)) {
    act(() => root.unmount());
  }
  document.body.innerHTML = '';
  useChatStore.setState({ settingsOpen: false, settings: null });
});

describe('SettingsView · 输入框分类', () => {
  it('左侧「输入框」分类可进入，并出现设备 / 引擎 / 动作位置', () => {
    const { container } = mount();

    act(() => navButton(container, '输入框').click());

    expect(container.textContent).toContain('设备与引擎');
    expect(container.textContent).toContain('设备');
    expect(container.textContent).toContain('引擎');
    expect(container.textContent).toContain('动作位置');
    expect(container.textContent).toContain('电脑端');
    expect(container.textContent).toContain('手机端');
  });

  it('改动一行后最内层 settingsSet 收到 composerLayout patch', async () => {
    const { container } = mount();
    act(() => navButton(container, '输入框').click());
    settingsSet.mockClear();

    await act(async () => {
      clickSegment(rowByText(container, 'Goal'), '加号');
      await Promise.resolve();
    });

    expect(settingsSet).toHaveBeenCalledWith({
      composerLayout: { desktop: { codex: { goal: 'menu' } } },
    });
  });
});
