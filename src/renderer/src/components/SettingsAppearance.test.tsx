// @vitest-environment jsdom
/**
 * 外观设置页（SettingsAppearance）与设置页分类拆页回归测试：
 * - 验证「外观」页包含对话区宽度卡 + 5 项迁入的视觉/布局设置，且「通用」页不再重复挂载；
 * - 验证「详细过程（CLI 风格）」与「输入框功能区设置」只挂在「外观」页（「通用」页不再出现）；
 * - 拖拽滑块实时写 `:root` CSS 变量与 `data-chat-wide`，松手才 commit；
 * - 4 个预设刻度直达并落盘，双击滑块复位默认 768px；
 * - 窄窗口（mainArea < target + 48）显示当前窗口生效上限提示与轨道上限刻度，但不覆盖用户偏好。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import { applyChatContentWidthCss } from '../lib/chatWidthCss';
import SettingsView from './SettingsView';

let container: HTMLDivElement;
let root: Root;

function setRangeValue(input: HTMLInputElement, value: number): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  act(() => {
    setter?.call(input, String(value));
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function makeSettings(extra: Record<string, unknown> = {}): never {
  return {
    language: 'zh',
    themeMode: 'dark',
    engineOrder: ['codex'],
    engineDefaults: {},
    engineTurnTimeoutMin: 0,
    errorRetry: { enabled: false, maxAttempts: 3, maxDelayMs: 60_000 },
    codeCollapseThreshold: 20,
    panelDefaultWidth: 800,
    treeMiniWidth: 240,
    logRetentionDays: 14,
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
    ...extra,
  } as never;
}

function navButton(label: string): HTMLButtonElement {
  const btn = Array.from(container.querySelectorAll('aside button')).find((b) =>
    (b.textContent ?? '').includes(label),
  );
  if (!btn) throw new Error(`未找到导航按钮：${label}`);
  return btn as HTMLButtonElement;
}

beforeEach(() => {
  applyChatContentWidthCss(undefined);
  Object.defineProperty(window, 'innerWidth', { value: 1920, configurable: true, writable: true });
  useSidebarLayoutStore.setState({ sidebarWidth: 256 });
  window.cyberslots = new Proxy(
    {
      appLoginItemGet: () => Promise.resolve({ supported: false, enabled: false }),
      appContextMenuGet: () => Promise.resolve({ supported: false, enabled: false }),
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
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  applyChatContentWidthCss(undefined);
  vi.restoreAllMocks();
});

describe('SettingsAppearance 与外观页拆分', () => {
  it('外观页收纳对话区宽度与 5 项视觉/布局设置，通用页不再重复出现', async () => {
    useChatStore.setState({
      settings: makeSettings(),
      shellView: { kind: 'settings' },
      sidebarCollapsed: false,
      refreshEngineConfigs: (() => Promise.resolve()) as never,
    });

    await act(async () => {
      root.render(<SettingsView />);
    });

    const generalText = container.querySelector('.mx-auto')?.textContent ?? '';
    expect(generalText).not.toContain('对话区宽度');
    expect(generalText).not.toContain('界面缩放');
    expect(generalText).not.toContain('右侧面板默认宽度');
    expect(generalText).not.toContain('详细过程');
    expect(generalText).not.toContain('输入框功能区设置');

    await act(async () => {
      navButton('外观').click();
    });

    expect(container.querySelector('h1')?.textContent).toBe('外观');
    const appearanceText = container.querySelector('.mx-auto')?.textContent ?? '';
    expect(appearanceText).toContain('对话区宽度');
    expect(appearanceText).toContain('主题');
    expect(appearanceText).not.toContain('明暗模式');
    expect(appearanceText).toContain('界面缩放');
    expect(appearanceText).toContain('右侧面板默认宽度');
    expect(appearanceText).toContain('文件树收起宽度');
    expect(appearanceText).toContain('代码折叠行数');
    expect(appearanceText).toContain('详细过程（CLI 风格）');
    expect(appearanceText).toContain('输入框功能区设置');
    expect(appearanceText).toContain('输入框显示 Provider 名');
    expect(appearanceText).toContain('显示自定义站点地址（Host）');
    // 用户拍板：「详细过程（CLI 风格）」排在「外观」页最后一个区块（在输入框功能区之后）
    const sectionTexts = Array.from(container.querySelectorAll('section[data-settings-section]')).map(
      (el) => el.textContent ?? '',
    );
    expect(sectionTexts.at(-1)).toContain('详细过程（CLI 风格）');
    expect(sectionTexts.findIndex((t) => t.includes('输入框功能区设置'))).toBeLessThan(
      sectionTexts.findIndex((t) => t.includes('详细过程（CLI 风格）')),
    );
    const rows = Array.from(container.querySelectorAll('[data-settings-row]')).map(
      (el) => el.textContent ?? '',
    );
    expect(rows[0]).toContain('主题');
    expect(rows[0]).not.toContain('明暗模式');
  });

  it('滑块拖拽即时更新 CSS 变量并在 pointerUp 提交；预设点直达；双击复位 default 768', async () => {
    const saveSettings = vi.fn(async (patch: Record<string, unknown>) => {
      const next = makeSettings({ ...useChatStore.getState().settings, ...patch });
      useChatStore.setState({ settings: next });
      return next;
    });
    useChatStore.setState({
      settings: makeSettings(),
      shellView: { kind: 'settings' },
      sidebarCollapsed: false,
      saveSettings: saveSettings as never,
      refreshEngineConfigs: (() => Promise.resolve()) as never,
    });

    await act(async () => {
      root.render(<SettingsView />);
    });
    await act(async () => {
      navButton('外观').click();
    });

    const slider = container.querySelector<HTMLInputElement>('[data-chat-width-slider]')!;
    expect(slider.min).toBe('768');
    expect(slider.max).toBe('1152');
    expect(slider.step).toBe('16');

    setRangeValue(slider, 960);
    expect(document.documentElement.style.getPropertyValue('--chat-col-max-w')).toBe('960px');
    expect(document.documentElement.dataset.chatWide).toBe('1');
    expect(saveSettings).not.toHaveBeenCalled();

    await act(async () => {
      slider.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }));
    });
    expect(saveSettings).toHaveBeenCalledWith({ chatContentWidth: 960 });

    const preset1024 = container.querySelector<HTMLButtonElement>('[data-chat-width-preset="1024"]')!;
    expect(preset1024.getAttribute('aria-pressed')).toBe('false');
    expect(preset1024.style.left).toMatch(/^calc\(8px \+ 0\.6666\d* \* \(100% - 16px\)\)$/);
    await act(async () => {
      preset1024.click();
    });
    expect(saveSettings).toHaveBeenLastCalledWith({ chatContentWidth: 1024 });
    expect(document.documentElement.style.getPropertyValue('--chat-col-max-w')).toBe('1024px');
    expect(preset1024.getAttribute('aria-pressed')).toBe('true');
    expect(slider.getAttribute('aria-valuetext')).toContain('66');

    const resetBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('恢复默认'),
    )!;
    expect(resetBtn.disabled).toBe(false);
    await act(async () => {
      resetBtn.click();
    });
    expect(saveSettings).toHaveBeenLastCalledWith({ chatContentWidth: undefined });
    expect(resetBtn.disabled).toBe(true);

    // 再次拖拽并用 pointerCancel 收尾，确保脏值被提交
    setRangeValue(slider, 880);
    await act(async () => {
      slider.dispatchEvent(new Event('pointercancel', { bubbles: true }));
    });
    expect(saveSettings).toHaveBeenLastCalledWith({ chatContentWidth: 880 });

    await act(async () => {
      slider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    expect(saveSettings).toHaveBeenLastCalledWith({ chatContentWidth: undefined });
    expect(document.documentElement.style.getPropertyValue('--chat-col-max-w')).toBe('768px');
    expect(document.documentElement.dataset.chatWide).toBeUndefined();
  });

  it('窄窗口扣除 48px 右侧 rail 后计算上限并显示提示；768 临界不闪假上限刻度；缩放变更自动重读视口', async () => {
    Object.defineProperty(window, 'innerWidth', { value: 1228, configurable: true, writable: true });
    const saveSettings = vi.fn();
    useChatStore.setState({
      settings: makeSettings({ chatContentWidth: 1152, zoomFactor: 1 }),
      shellView: { kind: 'settings' },
      sidebarCollapsed: false,
      saveSettings: saveSettings as never,
      refreshEngineConfigs: (() => Promise.resolve()) as never,
    });

    await act(async () => {
      root.render(<SettingsView />);
    });
    await act(async () => {
      navButton('外观').click();
    });

    // 1228 - 256(侧栏) - 48(右侧常驻 rail) - 48(px-6×2) = 876
    const capMarker = container.querySelector<HTMLElement>('[data-chat-width-cap-marker]');
    expect(capMarker).not.toBeNull();
    expect(capMarker!.style.left).toBe('calc(8px + 0.28125 * (100% - 16px))');
    const status = container.querySelector('[data-chat-width-status]')?.textContent ?? '';
    expect(status).toContain('1152');
    expect(status).toContain('876');
    expect(status).toContain('收起侧栏可更宽');
    expect(container.querySelector('[data-chat-width-value]')?.textContent).toBe('1152 px');
    expect(saveSettings).not.toHaveBeenCalled();

    // 收起侧栏：无「收起侧栏可更宽」后缀，且 1228 - 48 - 48 = 1132 < 1152
    await act(async () => {
      useChatStore.setState({ sidebarCollapsed: true });
    });
    const collapsedStatus = container.querySelector('[data-chat-width-status]')?.textContent ?? '';
    expect(collapsedStatus).toContain('1132');
    expect(collapsedStatus).not.toContain('收起侧栏可更宽');

    // 缩放变化（无 resize 事件）：主动重读 window.innerWidth
    Object.defineProperty(window, 'innerWidth', { value: 1600, configurable: true, writable: true });
    await act(async () => {
      useChatStore.setState({
        settings: makeSettings({ chatContentWidth: 1152, zoomFactor: 0.9 }),
      });
    });
    expect(container.querySelector('[data-chat-width-cap-marker]')).toBeNull();

    // windowMaxW === 768（1120 - 256 - 48 - 48 = 768）且未钳制时：不渲染起点假警告刻度
    Object.defineProperty(window, 'innerWidth', { value: 1120, configurable: true, writable: true });
    await act(async () => {
      useChatStore.setState({
        sidebarCollapsed: false,
        settings: makeSettings({ chatContentWidth: 768, zoomFactor: 1 }),
      });
    });
    expect(container.querySelector('[data-chat-width-cap-marker]')).toBeNull();
  });

  it('卸载时冲刷未提交的拖拽脏值，且英文文案无内部术语', async () => {
    const saveSettings = vi.fn();
    useChatStore.setState({
      settings: makeSettings({ language: 'en' }),
      shellView: { kind: 'settings' },
      sidebarCollapsed: false,
      saveSettings: saveSettings as never,
      refreshEngineConfigs: (() => Promise.resolve()) as never,
    });

    await act(async () => {
      root.render(<SettingsView />);
    });
    await act(async () => {
      navButton('Appearance').click();
    });

    const status = container.querySelector('[data-chat-width-status]')?.textContent ?? '';
    expect(status).toContain('full-width chars/line');
    expect(status).not.toContain('tangent');

    const slider = container.querySelector<HTMLInputElement>('[data-chat-width-slider]')!;
    setRangeValue(slider, 1008);
    expect(saveSettings).not.toHaveBeenCalled();
    await act(async () => root.unmount());
    expect(saveSettings).toHaveBeenCalledWith({ chatContentWidth: 1008 });
    root = createRoot(container);
  });
});
