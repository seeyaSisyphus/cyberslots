/**
 * @vitest-environment jsdom
 *
 * FolderBrowserModal 起始位置契约锚点（「起始位置」设置：主目录 ~ / 此电脑根层）：
 *  ① 首开不指定路径 —— fsBrowse 收到 undefined，起点由主进程按「起始位置」设置解析
 *     （主目录 ~ / 根层），渲染层不得自行指定；
 *  ② 「此电脑」按钮发 '' 哨兵 —— 显式回根层，不随「起始位置」设置漂移。
 * 两条互为对照：若按钮改回 load()（缺省），②会红；若首开改传具体路径，①会红。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteFsListing } from '@shared/remote';
import { FolderBrowserModal } from './FolderBrowserModal';

const roots: Root[] = [];

/** 主目录下的列表（非根层：atRoots=false，「此电脑」按钮可点）。 */
const HOME_LISTING: RemoteFsListing = {
  path: '/home/u',
  parent: '/home',
  dirs: [{ name: 'proj', path: '/home/u/proj' }],
};

describe('FolderBrowserModal 起始位置（缺省起点 / 显式回根层）', () => {
  let host: HTMLDivElement;
  let fsBrowse: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    fsBrowse = vi.fn().mockResolvedValue(HOME_LISTING);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      ...((window as unknown as { cyberslots?: object }).cyberslots ?? {}),
      fsBrowse,
    };
  });

  afterEach(() => {
    for (const root of roots.splice(0)) {
      act(() => {
        root.unmount();
      });
    }
    host.remove();
    document.body.innerHTML = '';
    localStorage.clear();
  });

  async function mount(): Promise<void> {
    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<FolderBrowserModal open onClose={vi.fn()} onPick={vi.fn()} />);
    });
  }

  it('首开不指定路径：fsBrowse 收到 undefined（起点交给主进程按「起始位置」设置解析）', async () => {
    await mount();

    expect(fsBrowse).toHaveBeenCalledTimes(1);
    expect(fsBrowse).toHaveBeenCalledWith(undefined);
  });

  it("「此电脑」按钮发 '' 哨兵：显式回根层，不随「起始位置」设置漂移", async () => {
    await mount();

    const rootsBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="此电脑（盘符列表）"]');
    expect(rootsBtn, '应有「此电脑」按钮').toBeTruthy();
    await act(async () => {
      rootsBtn!.click();
    });

    expect(fsBrowse).toHaveBeenLastCalledWith('');
  });

  it('遮罩层采用自适应毛玻璃 modal-backdrop 且不含 bg-black/ 硬编码深色', async () => {
    await mount();

    const overlay = document.body.querySelector('.fixed.inset-0');
    expect(overlay).not.toBeNull();
    expect(overlay?.className).toContain('modal-backdrop');
    expect(overlay?.className).not.toContain('bg-black/');
  });

  it('弹窗采用放大后的桌面尺寸（860x740 + max-w-[92vw]/max-h-[88vh]）及响应式多列网格', async () => {
    localStorage.setItem('cyberslots:folder-browser:view', 'grid');
    await mount();

    const dialog = document.body.querySelector<HTMLElement>('.rounded-2xl.border.border-line.bg-bg.shadow-2xl');
    expect(dialog, '应渲染弹窗主容器').toBeTruthy();
    const tokens = dialog!.className.split(/\s+/);
    expect(tokens).toContain('w-[860px]');
    expect(tokens).toContain('h-[740px]');
    expect(tokens).toContain('max-w-[92vw]');
    expect(tokens).toContain('max-h-[88vh]');

    const grid = dialog!.querySelector<HTMLElement>('.grid');
    expect(grid, '网格模式下应渲染网格容器').toBeTruthy();
    const gridTokens = grid!.className.split(/\s+/);
    expect(gridTokens).toContain('grid-cols-3');
    expect(gridTokens).toContain('sm:grid-cols-4');
    expect(gridTokens).toContain('md:grid-cols-5');
  });
});
