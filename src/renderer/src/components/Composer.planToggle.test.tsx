// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useChatStore } from '../store/chatStore';
import { PlanToggle } from './Composer';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

function mount(ui: JSX.Element): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(ui);
  });
  return { container, root };
}

describe('PlanToggle', () => {
  beforeEach(() => {
    useChatStore.setState({
      settings: { language: 'zh' } as never,
    });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('未激活态 (isPlan=false)：呈现纯图标按钮，不显示 Plan 文本', () => {
    const onToggle = vi.fn();
    const { container } = mount(
      <PlanToggle isPlan={false} onToggle={onToggle} planSupported={true} />,
    );

    const button = container.querySelector('button');
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe('');
    expect(button?.className).toContain('text-ink-faint');
    expect(button?.className).not.toContain('bg-accent-soft');

    // 点击触发 onToggle
    act(() => {
      button?.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('激活态 (isPlan=true)：呈现金色高亮底衬，保持纯图标不带文字', () => {
    const onToggle = vi.fn();
    const { container } = mount(
      <PlanToggle isPlan={true} onToggle={onToggle} planSupported={true} />,
    );

    const button = container.querySelector('button');
    expect(button).not.toBeNull();
    expect(button?.textContent).toBe('');
    expect(button?.className).toContain('bg-accent-soft');
    expect(button?.className).toContain('text-accent');

    // 点击触发 onToggle 退出
    act(() => {
      button?.click();
    });
    expect(onToggle).toHaveBeenCalledTimes(1);
  });

  it('不支持引擎 (planSupported=false)：禁用按钮且置灰', () => {
    const onToggle = vi.fn();
    const { container } = mount(
      <PlanToggle isPlan={false} onToggle={onToggle} planSupported={false} />,
    );

    const button = container.querySelector('button');
    expect(button).not.toBeNull();
    expect(button?.disabled).toBe(true);
    expect(button?.className).toContain('cursor-not-allowed');

    act(() => {
      button?.click();
    });
    expect(onToggle).not.toHaveBeenCalled();
  });
});
