// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { showToast, useToastStore } from '../store/toastStore';
import Toast from './Toast';

describe('Toast 组件', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    useToastStore.setState({ active: null });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
    useToastStore.setState({ active: null });
  });

  it('active 为空时不渲染任何 DOM', () => {
    act(() => {
      root.render(<Toast />);
    });
    expect(container.textContent).toBe('');
  });

  it('showToast 触发后上屏渲染消息正文', () => {
    act(() => {
      root.render(<Toast />);
    });
    act(() => {
      showToast({ message: '在工作区内找不到文件：~/.config/test.json', kind: 'warn' });
    });
    expect(container.textContent).toContain('在工作区内找不到文件：~/.config/test.json');
  });

  it('点击 Toast 卡片可提前关闭', () => {
    act(() => {
      root.render(<Toast />);
    });
    act(() => {
      showToast('可点击关闭的提示');
    });
    const card = container.querySelector('[role="status"] > div') as HTMLElement;
    expect(card).not.toBeNull();
    act(() => {
      card.click();
    });
    expect(useToastStore.getState().active).toBeNull();
  });

  it('时间到达后自动 dismiss 收起', () => {
    act(() => {
      root.render(<Toast />);
    });
    act(() => {
      showToast({ message: '3秒后自动消失', duration: 3000 });
    });
    expect(useToastStore.getState().active).not.toBeNull();

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(useToastStore.getState().active).toBeNull();
  });

  // 2026-10-01 真浏览器探针（scripts/_toast-probe.cjs）逮到的实缺陷：基类写死
  // `pointer-events-auto`、离场态再叠 `pointer-events-none`，两条同权重规则由
  // 样式表顺序决定胜负 —— 离场动画期间药丸仍可点（吞掉下层点击）。jsdom 无样式
  // 计算，只能钉住「两条类不可共存」这一契约。
  it('离场态不得与 pointer-events-auto 共存（探针逮到的点击穿透缺陷）', () => {
    act(() => {
      root.render(<Toast />);
    });
    act(() => {
      showToast({ message: '离场态检查' });
    });
    const visible = container.querySelector('[role="status"] > div') as HTMLElement;
    expect(visible.className).toContain('pointer-events-auto');
    expect(visible.className).not.toContain('pointer-events-none');

    act(() => {
      visible.click();
    });
    // 离场动画期间仍挂在 DOM 上（useMenuAnimation 的 leaving 窗口）—— 必须**无条件**断言，
    // 包 if 会让「离场节点不存在」与「离场节点正确」不可区分，核心契约静默失守。
    const leaving = container.querySelector('[role="status"] > div') as HTMLElement | null;
    expect(leaving, '点击后应进入离场态（节点仍在，播放 pop-out）').not.toBeNull();
    expect(leaving!.className).toContain('pointer-events-none');
    expect(leaving!.className).not.toContain('pointer-events-auto');
  });

  it('loading 类型渲染 BrandSpinner 与流光文字，不自动超时消失且可被新 Toast 替换', () => {
    act(() => {
      root.render(<Toast />);
    });
    act(() => {
      showToast({ message: '正在切换账号 3…', kind: 'loading' });
    });

    const card = container.querySelector('[role="status"] > div') as HTMLElement | null;
    expect(card).not.toBeNull();
    expect(card!.querySelector('.brand-sparkle')).not.toBeNull();
    const shimmer = card!.querySelector('.activity-text') as HTMLElement | null;
    expect(shimmer).not.toBeNull();
    expect(shimmer!.dataset.text).toBe('正在切换账号 3…');
    expect(useToastStore.getState().active?.duration).toBe(0);

    // 长耗时期间不自动消失
    act(() => {
      vi.advanceTimersByTime(10000);
    });
    expect(useToastStore.getState().active?.message).toBe('正在切换账号 3…');

    // 完成后被新提示替换并按常规时间收起
    act(() => {
      showToast({ message: '已将本对话切换到账号 3', kind: 'info' });
    });
    expect(card!.querySelector('.brand-sparkle')).toBeNull();
    expect(container.textContent).toContain('已将本对话切换到账号 3');

    act(() => {
      vi.advanceTimersByTime(3000);
    });
    expect(useToastStore.getState().active).toBeNull();
  });
});
