// @vitest-environment jsdom
/**
 * SettingsView 顶部轴线对齐回归测试：
 * 验证所有设置项菜单标题（h1）与左侧返回行（aside 顶部返回按钮）保持统一的顶部内边距（pt-2.5）
 * 与标准行高（leading-7），消除原 py-8 导致的右侧标题下沉 22px 错位。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useChatStore } from '../store/chatStore';
import SettingsView from './SettingsView';

let container: HTMLDivElement;
let root: Root;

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

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);

  useChatStore.setState({
    settings: baseSettings(),
    shellView: { kind: 'settings' },
  });

  window.cyberslots = new Proxy(
    {
      appLoginItemGet: () => Promise.resolve({ supported: false, enabled: false }),
      appContextMenuGet: () => Promise.resolve({ supported: false, enabled: false }),
    } as unknown as typeof window.cyberslots,
    {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string, unknown>)[prop as string];
        if (typeof prop === 'string' && !prop.startsWith('__')) return () => Promise.resolve(undefined);
        return Reflect.get(target, prop);
      },
    },
  );
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useChatStore.setState({
    shellView: null,
    settings: null,
  });
});

describe('SettingsView 顶部轴线对齐', () => {
  it('左侧返回按钮所在顶栏容器为 pt-2.5，右侧内容区容器为 pt-[17px] 精确光学校正对齐', () => {
    act(() => root.render(<SettingsView />));

    const asideTop = container.querySelector('aside > div');
    expect(asideTop, '未找到 aside 顶栏').toBeTruthy();
    expect(asideTop!.className).toContain('pt-2.5');

    const title = container.querySelector<HTMLHeadingElement>('h1[data-settings-title]');
    expect(title, '未找到设置主标题').toBeTruthy();
    expect(title!.className).toContain('leading-7');

    const contentContainer = title!.parentElement;
    expect(contentContainer, '未找到内容区外层容器').toBeTruthy();
    expect(contentContainer!.className).toContain('pt-[17px]');
    expect(contentContainer!.className).not.toContain('py-8');
  });

  it('切换设置项分类后，标题始终挂载在 pt-[17px] 容器内保持轴线稳定', () => {
    act(() => root.render(<SettingsView />));

    const shortcutBtn = Array.from(container.querySelectorAll('aside button')).find(
      (b) => b.textContent?.includes('快捷键'),
    );
    expect(shortcutBtn, '未找到快捷键导航项').toBeTruthy();
    act(() => (shortcutBtn as HTMLButtonElement).click());

    const title = container.querySelector<HTMLHeadingElement>('h1[data-settings-title]');
    expect(title, '未找到切换后的主标题').toBeTruthy();
    expect(title!.textContent).toBe('快捷键');
    expect(title!.parentElement?.className).toContain('pt-[17px]');
  });

  it('侧栏搜索框放大镜图标左偏移为 left-1（size=15），与导航首列图标纵向轴线（X=23.5px）对齐，输入框左内边距为 pl-[29px] 与导航文本同线', () => {
    act(() => root.render(<SettingsView />));

    const searchInput = container.querySelector<HTMLInputElement>('aside input');
    expect(searchInput, '未找到 aside 搜索输入框').toBeTruthy();
    expect(searchInput!.className).toContain('pl-[29px]');
    expect(searchInput!.className).not.toContain('pl-8');

    const searchIcon = searchInput!.parentElement?.querySelector('svg');
    expect(searchIcon, '未找到搜索图标').toBeTruthy();
    expect(searchIcon!.getAttribute('width')).toBe('15');
    expect(searchIcon!.getAttribute('height')).toBe('15');
    expect(searchIcon!.className.baseVal || searchIcon!.getAttribute('class')).toContain('left-1');
    expect(searchIcon!.className.baseVal || searchIcon!.getAttribute('class')).not.toContain('left-2.5');
  });
});
