// @vitest-environment jsdom
/**
 * App 顶部 Toast 布局回归测试：
 * - 长文案（如赛马隐藏提示）与「撤销」按钮共存时，按钮必须 shrink-0 + whitespace-nowrap 绝不换行；
 * - 文本列挂 min-w-0 左对齐吸收折行；卡片使用 rounded-[20px] + py-2 pl-4 pr-2 防止多行圆角挤压，
 *   并与左侧内容保持垂直居中对齐；无按钮态对称 pl-4 pr-4。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

Object.assign(globalThis, { __BUILD_AT__: '2026-09-01T00:00:00.000Z' });

import App from './App';
import { useI18nStore } from './i18n';
import { useRemoteStore } from './store/remoteStore';

describe('App · 顶部 Toast 布局与撤销按钮防换行', () => {
  let container: HTMLDivElement;
  let root: Root;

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
      toast: null,
    });
    location.hash = '#home';
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
    document.body.innerHTML = '';
    useRemoteStore.setState({ toast: null });
    vi.restoreAllMocks();
  });

  it('带「撤销」的长文案 Toast：按钮禁折行且禁压缩，容器垂直居中并与左侧对称留白', async () => {
    const onAction = vi.fn();
    useRemoteStore.setState({
      toast: {
        message: '赛马条已隐藏，有新进展时会自动出现，也可从 + 菜单进入',
        actionLabel: '撤销',
        onAction,
      },
    });

    await act(async () => {
      root.render(<App />);
    });

    const card = container.querySelector('[data-mobile-toast="1"]') as HTMLDivElement | null;
    expect(card).not.toBeNull();
    expect(card!.className).toContain('items-center');
    expect(card!.className).toContain('rounded-[20px]');
    expect(card!.className).toContain('py-2');
    expect(card!.className).toContain('pl-4');
    expect(card!.className).toContain('pr-2');
    expect(card!.className).not.toContain('rounded-full');

    const msgSpan = card!.querySelector('span');
    expect(msgSpan).not.toBeNull();
    expect(msgSpan!.className).toContain('min-w-0');
    expect(msgSpan!.className).toContain('text-left');

    const undoBtn = card!.querySelector('button') as HTMLButtonElement | null;
    expect(undoBtn).not.toBeNull();
    expect(undoBtn!.textContent).toBe('撤销');
    expect(undoBtn!.className).toContain('shrink-0');
    expect(undoBtn!.className).toContain('whitespace-nowrap');
    expect(undoBtn!.className).toContain('inline-flex');
    expect(undoBtn!.className).toContain('items-center');

    await act(async () => {
      undoBtn!.click();
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(useRemoteStore.getState().toast).toBeNull();
  });

  it('无操作按钮的 Toast：左右对称内边距（pl-4 pr-4），无额外按钮', async () => {
    useRemoteStore.setState({
      toast: { message: '已复制' },
    });

    await act(async () => {
      root.render(<App />);
    });

    const card = container.querySelector('[data-mobile-toast="1"]') as HTMLDivElement | null;
    expect(card).not.toBeNull();
    expect(card!.className).toContain('pl-4');
    expect(card!.className).toContain('pr-4');
    expect(card!.querySelector('button')).toBeNull();
  });

  it('loading 态 Toast 渲染 BrandSpinner 与流光文字，且不自动超时收起直到被替换', async () => {
    vi.useFakeTimers();
    await act(async () => {
      root.render(<App />);
    });

    act(() => {
      useRemoteStore.getState().showToast('正在切换账号 3…', { loading: true, duration: 0 });
    });

    const card = container.querySelector('[data-mobile-toast="1"]') as HTMLDivElement | null;
    expect(card).not.toBeNull();
    expect(card!.querySelector('svg[aria-label="loading"]')).not.toBeNull();
    const shimmer = card!.querySelector('.activity-text') as HTMLElement | null;
    expect(shimmer).not.toBeNull();
    expect(shimmer!.dataset.text).toBe('正在切换账号 3…');

    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(useRemoteStore.getState().toast?.message).toBe('正在切换账号 3…');

    act(() => {
      useRemoteStore.getState().showToast('已将本对话切换到账号 3');
    });
    expect(useRemoteStore.getState().toast?.loading).toBeUndefined();
    expect(card!.querySelector('svg[aria-label="loading"]')).toBeNull();

    act(() => {
      vi.advanceTimersByTime(2500);
    });
    expect(useRemoteStore.getState().toast).toBeNull();
    vi.useRealTimers();
  });
});
