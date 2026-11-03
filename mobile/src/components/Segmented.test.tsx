/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Segmented } from './Segmented';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

describe('Segmented 移动端分段选择器', () => {
  const options = [
    { id: 'all', label: '全部' },
    { id: 'title', label: '仅标题' },
    { id: 'msg', label: '仅消息' },
  ];

  it('size="sm" 遵守严格同心圆角（外层 rounded-xl，内层 rounded-[10px]，严禁 rounded-full）', async () => {
    const onChange = vi.fn();
    const { container } = await mount(
      <Segmented value="all" options={options} onChange={onChange} size="sm" />,
    );

    const track = container.firstElementChild as HTMLElement;
    expect(track.className).toContain('rounded-xl');
    expect(track.className).not.toContain('rounded-full');

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(3);
    buttons.forEach((btn: HTMLButtonElement) => {
      expect(btn.className).toContain('rounded-[10px]');
      expect(btn.className).not.toContain('rounded-full');
    });
  });

  it('size="md" 遵守大卡片同心圆角（外层 rounded-2xl，内层 rounded-xl，严禁 rounded-full）', async () => {
    const onChange = vi.fn();
    const { container } = await mount(
      <Segmented value="title" options={options} onChange={onChange} size="md" />,
    );

    const track = container.firstElementChild as HTMLElement;
    expect(track.className).toContain('rounded-2xl');
    expect(track.className).not.toContain('rounded-full');

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(3);
    buttons.forEach((btn: HTMLButtonElement) => {
      expect(btn.className).toContain('rounded-xl');
      expect(btn.className).not.toContain('rounded-full');
    });
  });

  it('点击选项触发 onChange 回调', async () => {
    const onChange = vi.fn();
    const { container } = await mount(
      <Segmented value="all" options={options} onChange={onChange} />,
    );

    const titleBtn = Array.from(container.querySelectorAll('button')).find((b: HTMLButtonElement) =>
      b.textContent?.includes('仅标题'),
    );
    expect(titleBtn).toBeDefined();
    await act(async () => {
      titleBtn!.click();
    });
    expect(onChange).toHaveBeenCalledWith('title');
  });

  it('variant="accent" 采用柔金底色滑块与金色高亮文字，去除外凸白色投影', async () => {
    const onChange = vi.fn();
    const { container } = await mount(
      <Segmented value="all" options={options} onChange={onChange} variant="accent" />,
    );

    const allBtn = Array.from(container.querySelectorAll('button')).find((b: HTMLButtonElement) =>
      b.textContent?.includes('全部'),
    );
    expect(allBtn?.className).toContain('text-accent');
    expect(allBtn?.className).not.toContain('text-ink');
    // 选中项在 accent 变体下走 semibold
    expect(allBtn?.className).toContain('font-semibold');
    // 未选中项必须保持 font-medium —— 2026-10-01 回归：曾把基线 font-medium 挪进
    // 三元分支，非选中项字重静默掉回 400（全消费方视觉回退）。
    const inactiveBtn = Array.from(container.querySelectorAll('button')).find((b: HTMLButtonElement) =>
      b.textContent?.includes('仅标题'),
    );
    expect(inactiveBtn?.className).toContain('font-medium');
    expect(inactiveBtn?.className).not.toContain('font-semibold');

    const pill = container.querySelector('.pointer-events-none') as HTMLElement;
    expect(pill).toBeDefined();
    expect(pill.className).not.toContain('bg-bg');
    expect(pill.style.boxShadow).toBe('none');
    expect(pill.style.background).toBe('var(--accent-soft)');
  });

  it('fullWidth 开启时轨道满宽 flex w-full，各选项按钮 flex-1 等分居中且携带 aria-pressed', async () => {
    const onChange = vi.fn();
    const { container } = await mount(
      <Segmented value="title" options={options} onChange={onChange} fullWidth />,
    );

    const track = container.firstElementChild as HTMLElement;
    expect(track.className).toContain('flex');
    expect(track.className).toContain('w-full');
    expect(track.className).not.toContain('inline-flex');

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons.map((b) => b.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'false']);
    buttons.forEach((btn) => {
      expect(btn.className).toContain('flex-1');
      expect(btn.className).toContain('justify-center');
    });
  });

  it('dense 收敛横向内边距与字号（动作面板单行紧凑档）', async () => {
    const { container } = await mount(
      <Segmented value="all" options={options} onChange={vi.fn()} dense />,
    );

    const buttons = Array.from(container.querySelectorAll('button'));
    expect(buttons).toHaveLength(3);
    buttons.forEach((btn: HTMLButtonElement) => {
      expect(btn.className.split(' ')).toContain('px-1');
      expect(btn.className).toContain('text-[11px]');
      expect(btn.className).toContain('gap-1');
    });
  });
});
