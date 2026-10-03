/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { RemoteFsListing } from '@shared/remote';
import { FolderBrowserModal } from './FolderBrowserModal';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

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
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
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
    roots.push(root);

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
    roots.push(root);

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

    expect(onPick).toHaveBeenCalledWith(['C:\\Projects\\backend', 'C:\\Projects\\frontend']);
    expect(onClose).toHaveBeenCalled();
  });

  it('支持展开购物车抽屉查看与单项移除/清空', async () => {
    vi.mocked(window.cyberslots.fsBrowse).mockResolvedValue(cListing);

    const root = createRoot(host);
    roots.push(root);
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
    roots.push(root);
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

  it('multi=false 严格单选模式下隐藏 Checkbox 与购物车抽屉', async () => {
    vi.mocked(window.cyberslots.fsBrowse).mockResolvedValue(cListing);

    const onPick = vi.fn();
    const onClose = vi.fn();
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<FolderBrowserModal open={true} multi={false} onClose={onClose} onPick={onPick} />);
    });

    expect(document.body.textContent).toContain('frontend');

    // 不应存在任何勾选 Checkbox（aria-label 包含「勾选」）
    const checkBtns = Array.from(document.body.querySelectorAll('button')).filter((b) =>
      b.getAttribute('aria-label')?.includes('勾选'),
    );
    expect(checkBtns).toHaveLength(0);

    // 存在单选按钮「选择此文件夹」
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
  it('multi=false 模式下支持直接点击 Radio 单选子文件夹并确认，无需进入该文件夹', async () => {
    vi.mocked(window.cyberslots.fsBrowse).mockResolvedValue(cListing);

    const onPick = vi.fn();
    const onClose = vi.fn();
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<FolderBrowserModal open={true} multi={false} onClose={onClose} onPick={onPick} />);
    });

    // 找到 frontend 的单选 Radio 按钮（aria-label="选择 frontend"）
    const frontendRadio = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '选择 frontend',
    );
    expect(frontendRadio).toBeDefined();

    // 点击该 Radio 选中 frontend
    await act(async () => {
      frontendRadio?.click();
    });

    // 底部按钮文案变为「选择 "frontend"」
    expect(document.body.textContent).toContain('选择 "frontend"');
    expect(document.body.textContent).toContain('已选: frontend');

    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('选择 "frontend"'),
    );
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn?.click();
    });

    // 确认交付 frontend 路径，且关闭弹窗
    expect(onPick).toHaveBeenCalledWith(['C:\\Projects\\frontend']);
    expect(onClose).toHaveBeenCalled();
  });

  it('支持切换大图标视图与排序方式', async () => {
    vi.mocked(window.cyberslots.fsBrowse).mockResolvedValue(cListing);

    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<FolderBrowserModal open={true} onClose={vi.fn()} onPick={vi.fn()} />);
    });

    // 点击切换为大图标视图
    const viewToggleBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-label')?.includes('视图'),
    );
    expect(viewToggleBtn).toBeDefined();

    await act(async () => {
      viewToggleBtn?.click();
    });

    // 视图切换为 grid，内容区域包含 grid 类
    const gridContainer = document.body.querySelector('.grid.grid-cols-4');
    expect(gridContainer).not.toBeNull();

    // 打开排序菜单
    const sortBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.getAttribute('aria-label') === '排序方式',
    );
    expect(sortBtn).toBeDefined();

    await act(async () => {
      sortBtn?.click();
    });

    // 排序菜单弹出
    expect(document.body.textContent).toContain('名称 (Z 到 A)');

    // 点击「名称 (Z 到 A)」
    const zaBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('名称 (Z 到 A)'),
    );
    await act(async () => {
      zaBtn?.click();
    });

    // Z 到 A 排序后，shared 应该排在首位
    const dirCards = Array.from(document.body.querySelectorAll('.grid.grid-cols-4 > div'));
    expect(dirCards[0]?.textContent).toContain('shared');
  });
});
