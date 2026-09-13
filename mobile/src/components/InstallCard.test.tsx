/**
 * @vitest-environment jsdom
 *
 * 移动端「安装到桌面」卡片测试：
 * 1. 独立窗口（已安装）→ 只显示已安装态，不给安装按钮；
 * 2. 拿不到 beforeinstallprompt → 给手动引导，绝不放死按钮；
 * 3. 拿到 beforeinstallprompt → 出现一键安装按钮，点击立即触发系统安装提示并回 toast。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { InstallCard } from './InstallCard';
import { __resetInstallForTest, initInstallPrompt } from '../install';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

function renderCard(): { host: HTMLElement; root: Root } {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  return { host, root };
}

function stubStandalone(): () => void {
  const original = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query === '(display-mode: standalone)',
    media: query,
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  return () => {
    window.matchMedia = original;
  };
}

describe('InstallCard 安装到桌面卡片', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ toast: null });
    document.body.innerHTML = '';
    __resetInstallForTest();
    initInstallPrompt();
  });

  it('独立窗口运行时显示已安装态且不出现安装按钮', async () => {
    const restore = stubStandalone();
    try {
      const { host, root } = renderCard();
      await act(async () => {
        root.render(<InstallCard />);
      });
      expect(host.textContent).toContain('已安装');
      expect(host.textContent).toContain('当前已在独立窗口运行');
      expect(host.querySelector('button')).toBeNull();
      act(() => root.unmount());
    } finally {
      restore();
    }
  });

  it('没有安装事件时给手动引导，不渲染死按钮', async () => {
    const { host, root } = renderCard();
    await act(async () => {
      root.render(<InstallCard />);
    });
    expect(host.textContent).toContain('需手动安装');
    expect(host.textContent).toContain('安装应用');
    expect(host.querySelector('button')).toBeNull();
    act(() => root.unmount());
  });

  it('拿到 beforeinstallprompt 后点按钮即触发系统安装流程并回 toast', async () => {
    const { host, root } = renderCard();
    await act(async () => {
      root.render(<InstallCard />);
    });

    const prompt = vi.fn(async () => {});
    await act(async () => {
      const event = new Event('beforeinstallprompt');
      Object.assign(event, { prompt, userChoice: Promise.resolve({ outcome: 'accepted', platform: 'web' }) });
      window.dispatchEvent(event);
    });

    const button = host.querySelector('button');
    expect(button).not.toBeNull();
    expect(host.textContent).toContain('可安装');

    await act(async () => {
      button?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(useRemoteStore.getState().toast?.message).toBe('已提交系统安装流程，完成后可从桌面图标打开');
    act(() => root.unmount());
  });
});
