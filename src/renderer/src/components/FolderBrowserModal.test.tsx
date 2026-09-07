/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { RemoteFsListing } from '@shared/remote';
import { FolderBrowserModal } from './FolderBrowserModal';

describe('FolderBrowserModal 桌面端自绘多选目录选择器', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.restoreAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);

    // Mock window.cyberslots.fsBrowse
    window.cyberslots = {
      ...window.cyberslots,
      fsBrowse: vi.fn(),
    } as unknown as typeof window.cyberslots;
  });

  afterEach(() => {
    host.remove();
    document.body.innerHTML = '';
  });

  const cListing: RemoteFsListing = {
    path: 'C:\\Projects',
    parent: 'C:\\',
    dirs: [
      { name: 'frontend', path: 'C:\\Projects\\frontend' },
      { name: 'backend', path: 'C:\\Projects\\backend' },
      { name: 'shared', path: 'C:\\Projects\\shared' },
    ],
  };

  it('列表式渲染目录与圆点 Checkbox，默认显示单选兼容态', async () => {
    vi.mocked(window.cyberslots.fsBrowse).mockResolvedValue(cListing);

    const onPick = vi.fn();
    const onClose = vi.fn();
    const root = createRoot(host);

    await act(async () => {
      root.render(<FolderBrowserModal open={true} onClose={onClose} onPick={onPick} />);
    });

    expect(document.body.textContent).toContain('frontend');
    expect(document.body.textContent).toContain('backend');
    expect(document.body.textContent).toContain('shared');

    // 默认显示单选按钮
    const pickBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('选择此文件夹'),
    );
    expect(pickBtn).toBeDefined();

    await act(async () => {
      pickBtn?.click();
    });

    expect(onPick).toHaveBeenCalledWith(['C:\\Projects']);
    expect(onClose).toHaveBeenCalled();
  });

  it('勾选圆点 Checkbox 进入购物车，支持确认多选', async () => {
    vi.mocked(window.cyberslots.fsBrowse).mockResolvedValue(cListing);

    const onPick = vi.fn();
    const onClose = vi.fn();
    const root = createRoot(host);

    await act(async () => {
      root.render(<FolderBrowserModal open={true} onClose={onClose} onPick={onPick} />);
    });

    // 勾选 frontend 和 backend
    const checkBtns = Array.from(document.body.querySelectorAll('button')).filter((b) =>
      b.getAttribute('aria-label')?.startsWith('勾选'),
    );
    expect(checkBtns.length).toBe(3);

    await act(async () => {
      checkBtns[0]?.click();
      checkBtns[1]?.click();
    });

    // 底部主按钮变成「确认选择 (2)」
    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认选择 (2)'),
    );
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn?.click();
    });

    expect(onPick).toHaveBeenCalledWith(['C:\\Projects\\frontend', 'C:\\Projects\\backend']);
    expect(onClose).toHaveBeenCalled();
  });

  it('支持展开购物车抽屉查看与单项移除/清空', async () => {
    vi.mocked(window.cyberslots.fsBrowse).mockResolvedValue(cListing);

    const root = createRoot(host);
    await act(async () => {
      root.render(<FolderBrowserModal open={true} onClose={vi.fn()} onPick={vi.fn()} />);
    });

    const checkBtns = Array.from(document.body.querySelectorAll('button')).filter((b) =>
      b.getAttribute('aria-label')?.startsWith('勾选'),
    );
    await act(async () => {
      checkBtns[0]?.click();
      checkBtns[1]?.click();
    });

    // 展开购物车
    const cartPill = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已选文件夹'),
    );
    expect(cartPill).toBeDefined();
    await act(async () => {
      cartPill?.click();
    });

    expect(document.body.textContent).toContain('已选文件夹 (2)');

    // 移除 1 项
    const removeBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '移除 frontend',
    );
    expect(removeBtn).toBeDefined();
    await act(async () => {
      removeBtn?.click();
    });

    expect(document.body.textContent).toContain('已选文件夹 (1)');

    // 清空
    const clearBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '清空',
    );
    await act(async () => {
      clearBtn?.click();
    });

    expect(document.body.textContent).toContain('选择此文件夹');
  });

  it('切换目录期间旧列表保留在 DOM 中，避免高度塌陷和闪烁', async () => {
    let resolvePending: ((val: RemoteFsListing) => void) | null = null;
    vi.mocked(window.cyberslots.fsBrowse).mockImplementation(async (p) => {
      if (p === 'C:\\Projects\\frontend') {
        return new Promise<RemoteFsListing>((resolve) => {
          resolvePending = resolve;
        });
      }
      return cListing;
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<FolderBrowserModal open={true} onClose={vi.fn()} onPick={vi.fn()} />);
    });

    // 点击 frontend 行下钻
    const frontendRow = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('frontend') && !b.getAttribute('aria-label'),
    );
    await act(async () => {
      frontendRow?.click();
    });

    // 加载中，旧列表仍在 DOM 中
    expect(document.body.textContent).toContain('frontend');
    expect(document.body.textContent).toContain('backend');
    expect(document.body.textContent).toContain('shared');

    // 数据到达后平滑替换
    await act(async () => {
      resolvePending?.({
        path: 'C:\\Projects\\frontend',
        parent: 'C:\\Projects',
        dirs: [{ name: 'src', path: 'C:\\Projects\\frontend\\src' }],
      });
    });

    expect(document.body.textContent).toContain('src');
  });
});
