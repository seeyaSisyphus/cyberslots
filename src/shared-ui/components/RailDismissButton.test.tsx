// @vitest-environment jsdom
/**
 * RailDismissButton / RailHideIcon DOM 契约：
 * - 隐藏动作的图形恒为 EyeOff（绝不出现 X —— X 只属于弹窗关闭）；
 * - 结构锚点 `data-rail-dismiss` / `data-rail-hide-icon` 恒在（守卫与测试共用）；
 * - aria-label 由调用方注入且成为唯一可访问名；
 * - ref 与事件属性必须透传（桌面 Tip 依赖 cloneElement 注入 ref/指针事件）。
 */
import { act, createRef, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, expect, it, vi } from 'vitest';

import { RailDismissButton, RailHideIcon } from './RailDismissButton';

async function mount(node: ReactNode): Promise<{ host: HTMLDivElement; root: Root }> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(node);
  });
  return { host, root };
}

async function unmount({ host, root }: { host: HTMLDivElement; root: Root }): Promise<void> {
  await act(async () => root.unmount());
  host.remove();
}

describe('RailDismissButton', () => {
  it('隐藏按钮恒为 EyeOff，绝不出现 X', async () => {
    const mounted = await mount(<RailDismissButton label="隐藏这条行条" onClick={() => {}} />);
    try {
      const button = mounted.host.querySelector('[data-rail-dismiss]');
      expect(button).not.toBeNull();
      expect(button?.getAttribute('aria-label')).toBe('隐藏这条行条');
      expect(button?.querySelector('[data-rail-hide-icon]')).not.toBeNull();
      expect(button?.querySelector('.lucide-eye-off')).not.toBeNull();
      expect(button?.querySelector('.lucide-x')).toBeNull();
    } finally {
      await unmount(mounted);
    }
  });

  it('透传 ref、事件、disabled 与追加类名（Tip 的 cloneElement 依赖）', async () => {
    const ref = createRef<HTMLButtonElement>();
    const onClick = vi.fn();
    const mounted = await mount(
      <RailDismissButton
        ref={ref}
        label="隐藏"
        onClick={onClick}
        disabled
        className="absolute right-1 opacity-0"
      />,
    );
    try {
      const button = mounted.host.querySelector('[data-rail-dismiss]') as HTMLButtonElement;
      expect(ref.current).toBe(button);
      expect(button.disabled).toBe(true);
      expect(button.type).toBe('button');
      expect(button.className).toContain('absolute');
      expect(button.className).toContain('right-1');
      expect(button.className).toContain('h-6');
      expect(button.className).toContain('w-6');
    } finally {
      await unmount(mounted);
    }
  });

  it('点击触发调用方回调', async () => {
    const onClick = vi.fn();
    const mounted = await mount(<RailDismissButton label="隐藏" onClick={onClick} />);
    try {
      const button = mounted.host.querySelector('[data-rail-dismiss]') as HTMLButtonElement;
      await act(async () => {
        button.click();
      });
      expect(onClick).toHaveBeenCalledTimes(1);
    } finally {
      await unmount(mounted);
    }
  });

  it('支持通过 sizeClassName 覆盖按钮尺寸（如桌面滑出槽用 h-5 w-5）', async () => {
    const mounted = await mount(<RailDismissButton label="隐藏" sizeClassName="h-5 w-5" onClick={() => {}} />);
    try {
      const button = mounted.host.querySelector('[data-rail-dismiss]') as HTMLButtonElement;
      expect(button.className).toContain('h-5');
      expect(button.className).toContain('w-5');
      expect(button.className).not.toContain('h-6');
      expect(button.className).not.toContain('w-6');
    } finally {
      await unmount(mounted);
    }
  });

  it('RailHideIcon 是 aria-hidden 的装饰图标（名称只由按钮承载）', async () => {
    const mounted = await mount(<RailHideIcon size={11} />);
    try {
      const svg = mounted.host.querySelector('[data-rail-hide-icon]');
      expect(svg).not.toBeNull();
      expect(svg?.getAttribute('aria-hidden')).toBe('true');
      expect(svg?.getAttribute('width')).toBe('11');
    } finally {
      await unmount(mounted);
    }
  });
});
