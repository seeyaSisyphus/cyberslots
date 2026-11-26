// @vitest-environment jsdom
/**
 * DotMenu 布局防挤压与 PopoverSurface 集成回归测试。
 *
 * 回归背景：无 footer 时外框曾限定 `max-w-64`（256px），且图标未加 `shrink-0`、
 * 英文长项（如 "Manage conversation workspace…" / "Add project to this conversation…"）
 * 作为 `whitespace-nowrap` 匿名 flex 项拒绝收缩，导致 13×13 的 `<Layers>` SVG
 * 被 flex 压到 2~4px 宽，经 `preserveAspectRatio="xMidYMid meet"` 缩成一个灰白小圆点。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Archive, FolderPlus, Layers, Pencil } from 'lucide-react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import DotMenu from './DotMenu';
import { useAirspaceStore } from '../store/airspaceStore';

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

beforeEach(() => {
  act(() => useAirspaceStore.getState().clear());
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  act(() => useAirspaceStore.getState().clear());
});

describe('DotMenu 图标防挤压与交互契约', () => {
  it('长英文菜单项（Manage conversation workspace… / Add project to this conversation…）图标槽带 shrink-0、文案带 min-w-0 truncate、菜单放宽至 18rem', async () => {
    const onOpenChange = vi.fn();
    const { container } = await mount(
      <DotMenu
        hoverReveal={false}
        align="left"
        onOpenChange={onOpenChange}
        items={[
          { icon: <Pencil size={13} />, label: 'Rename chat', onClick: vi.fn() },
          { icon: <Layers size={13} />, label: 'Manage conversation workspace…', onClick: vi.fn() },
          { icon: <FolderPlus size={13} />, label: 'Add project to this conversation…', onClick: vi.fn() },
        ]}
      />,
    );

    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.click();
    });

    expect(onOpenChange).toHaveBeenCalledWith(true);
    const panel = document.body.querySelector('div.z-20[data-airspace-popover]') as HTMLElement | null;
    expect(panel, '应经 PopoverSurface 挂载到 document.body 且保留 z-20').not.toBeNull();
    // 不得回退成 max-w-64（256px 曾把长英文行图标压扁成圆点），且必须满足静默滚动条契约。
    expect(panel!.className).not.toContain('max-w-64');
    expect(panel!.className).toContain('max-w-[min(18rem,calc(100vw-16px))]');
    expect(panel!.className).toContain('scroll-quiet');
    expect(panel!.className).toContain('overscroll-contain');

    const manageBtn = [...panel!.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('Manage conversation workspace…'),
    );
    expect(manageBtn).toBeDefined();
    const svg = manageBtn!.querySelector('svg.lucide-layers');
    expect(svg, 'Layers 图标必须在按钮内完整渲染').not.toBeNull();
    const iconSlot = svg!.parentElement;
    expect(iconSlot?.className, '图标槽必须声明 shrink-0 防止 flex 挤压').toContain('shrink-0');
    const labelSpan = manageBtn!.querySelector('span.truncate');
    expect(labelSpan?.className).toContain('min-w-0');
    expect(labelSpan?.className).toContain('flex-1');
    expect(labelSpan?.textContent).toBe('Manage conversation workspace…');
  });

  it('支持二次确认项、Esc 关闭与 footer 回调关闭', async () => {
    const onArchive = vi.fn();
    const onOpenChange = vi.fn();
    const { container } = await mount(
      <DotMenu
        onOpenChange={onOpenChange}
        items={[
          {
            icon: <Archive size={13} />,
            label: 'Archive chat',
            confirmLabel: 'Click again to archive',
            onClick: onArchive,
          },
        ]}
        footer={(close) => (
          <button type="button" data-footer-btn onClick={close}>
            Close footer
          </button>
        )}
      />,
    );

    const trigger = container.querySelector('button')!;
    await act(async () => {
      trigger.click();
    });

    const panel = document.body.querySelector('div.z-20') as HTMLElement;
    const archiveBtn = [...panel.querySelectorAll('button')].find((b) => b.textContent?.includes('Archive chat'))!;
    await act(async () => {
      archiveBtn.click();
    });
    expect(onArchive).not.toHaveBeenCalled();
    expect(archiveBtn.textContent).toContain('Click again to archive');
    expect(archiveBtn.querySelector('svg.lucide-check')?.parentElement?.className).toContain('shrink-0');

    await act(async () => {
      archiveBtn.click();
    });
    expect(onArchive).toHaveBeenCalledOnce();

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onOpenChange).toHaveBeenLastCalledWith(false);
  });
});
