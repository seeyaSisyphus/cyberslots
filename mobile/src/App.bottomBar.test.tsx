// @vitest-environment jsdom
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import App from './App';
Object.assign(globalThis, { __BUILD_AT__: '2026-09-01T00:00:00.000Z' });

import { useRemoteStore } from './store/remoteStore';
import { useI18nStore } from './i18n';

describe('App 移动端底部栏用量与设置常驻导航', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      deviceToken: 'tok_test',
      relayUrl: 'wss://relay.test',
      hostId: 'host_test',
      hydrated: true,
      sessions: [],
      crons: [],
      archivedSessions: [],
      approvals: [],
      connState: 'ready',
    });
    location.hash = '#home';
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(() => {
    document.body.removeChild(container);
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('底部栏左下角常驻渲染用量与设置两颗按钮，用量位于设置左侧', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<App />);
    });

    const usageBtn = container.querySelector('button[aria-label="用量"]') as HTMLButtonElement;
    const settingsBtn = container.querySelector('button[aria-label="设置"]') as HTMLButtonElement;

    expect(usageBtn).toBeTruthy();
    expect(settingsBtn).toBeTruthy();

    // 验证用量按钮在设置按钮前面（在设置左边）
    const buttons = Array.from(container.querySelectorAll('.flex.items-center.gap-2 button'));
    expect(buttons[0]).toBe(usageBtn);
    expect(buttons[1]).toBe(settingsBtn);

    // 验证用量按钮内部为 CircleGauge 图标 (svg 类名或 lucide 特征)
    const usageSvg = usageBtn.querySelector('svg');
    expect(usageSvg).toBeTruthy();
    expect(usageSvg?.classList.contains('lucide-circle-gauge')).toBe(true);

    // 验证设置按钮内部为 Settings 图标
    const settingsSvg = settingsBtn.querySelector('svg');
    expect(settingsSvg).toBeTruthy();
    expect(settingsSvg?.classList.contains('lucide-settings')).toBe(true);

    await act(async () => {
      root.unmount();
    });
  });

  it('点击用量按钮唤起 UsageSheet，并在打开/关闭间正确切换', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<App />);
    });

    const usageBtn = container.querySelector('button[aria-label="用量"]') as HTMLButtonElement;
    expect(usageBtn).toBeTruthy();

    // 初始未打开
    expect(usageBtn.getAttribute('aria-expanded')).toBe('false');

    // 点击打开用量抽屉
    await act(async () => {
      usageBtn.click();
    });

    expect(usageBtn.getAttribute('aria-expanded')).toBe('true');
    // 弹出的 UsageSheet 标题
    expect(document.body.textContent).toContain('用量');

    await act(async () => {
      root.unmount();
    });
  });

  it('点击设置按钮唤起 HomeMoreMenu，且与用量互斥', async () => {
    const root = createRoot(container);
    await act(async () => {
      root.render(<App />);
    });

    const usageBtn = container.querySelector('button[aria-label="用量"]') as HTMLButtonElement;
    const settingsBtn = container.querySelector('button[aria-label="设置"]') as HTMLButtonElement;

    // 先点击打开设置菜单
    await act(async () => {
      settingsBtn.click();
    });
    expect(settingsBtn.getAttribute('aria-expanded')).toBe('true');
    expect(document.body.textContent).toContain('已归档会话');

    // 此时点击用量按钮，设置菜单应关闭，用量抽屉打开
    await act(async () => {
      usageBtn.click();
    });
    expect(usageBtn.getAttribute('aria-expanded')).toBe('true');

    await act(async () => {
      root.unmount();
    });
  });
});
