/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import type { RemoteFsListing } from '../rpc/protocol';
import { FolderBrowser } from './FolderBrowser';
import { client } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('FolderBrowser 手机端目录多选与购物车', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    // 组件文案已接入 i18n：jsdom 的 navigator.language 为 en-US，先钉住中文词典再断言中文文案。
    useI18nStore.setState({ locale: 'zh' });
    vi.restoreAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    host.remove();
    document.body.innerHTML = '';
  });

  const rootListing: RemoteFsListing = {
    path: '',
    parent: undefined,
    dirs: [
      { name: 'C:', path: 'C:\\' },
      { name: 'D:', path: 'D:\\' },
    ],
    truncated: false,
  };

  const cListing: RemoteFsListing = {
    path: 'C:\\Projects',
    parent: 'C:\\',
    dirs: [
      { name: 'frontend', path: 'C:\\Projects\\frontend' },
      { name: 'backend', path: 'C:\\Projects\\backend' },
      { name: 'shared', path: 'C:\\Projects\\shared' },
    ],
    truncated: false,
  };

  it('列表式渲染目录与圆点 Checkbox，默认显示单选兼容态', async () => {
    vi.spyOn(client, 'call').mockResolvedValue(cListing);

    const onPick = vi.fn();
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<FolderBrowser open={true} onClose={vi.fn()} onPick={onPick} />);
    });

    // 目录项以列表展示，包含 frontend, backend, shared
    expect(document.body.textContent).toContain('frontend');
    expect(document.body.textContent).toContain('backend');
    expect(document.body.textContent).toContain('shared');

    // 默认没有勾选任何项，底部显示「选择此文件夹」
    const pickCurrentBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('选择此文件夹'),
    );
    expect(pickCurrentBtn).toBeDefined();

    // 点击选择此文件夹
    await act(async () => {
      pickCurrentBtn?.click();
    });
    expect(onPick).toHaveBeenCalledWith('C:\\Projects', ['C:\\Projects']);
  });

  it('勾选圆点 Checkbox 进入购物车，并支持确认多选目录', async () => {
    vi.spyOn(client, 'call').mockResolvedValue(cListing);

    const onPick = vi.fn();
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<FolderBrowser open={true} onClose={vi.fn()} onPick={onPick} />);
    });

    // 找到勾选按钮（具有 aria-label="勾选 ..."）
    const checkBtns = Array.from(document.body.querySelectorAll('button')).filter((b) =>
      b.getAttribute('aria-label')?.startsWith('勾选'),
    );
    expect(checkBtns.length).toBe(3);

    // 勾选 frontend 和 backend
    await act(async () => {
      checkBtns[0]?.click();
    });
    await act(async () => {
      checkBtns[1]?.click();
    });

    // 底部显示「确认选择 (2)」
    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认选择 (2)'),
    );
    expect(confirmBtn).toBeDefined();

    // 点击确认选择
    await act(async () => {
      confirmBtn?.click();
    });

    expect(onPick).toHaveBeenCalledWith('C:\\Projects\\backend', [
      'C:\\Projects\\backend',
      'C:\\Projects\\frontend',
    ]);
  });

  it('跨目录浏览时购物车依然保留，回到已选目录保持勾选态', async () => {
    const callSpy = vi.spyOn(client, 'call').mockImplementation(async (_method, args) => {
      const p = typeof args === 'object' && args !== null && 'path' in args ? String((args as Record<string, unknown>).path) : undefined;
      if (p === 'C:\\Projects\\frontend') {
        return {
          path: 'C:\\Projects\\frontend',
          parent: 'C:\\Projects',
          dirs: [{ name: 'src', path: 'C:\\Projects\\frontend\\src' }],
          truncated: false,
        };
      }
      return cListing;
    });

    const onPick = vi.fn();
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<FolderBrowser open={true} onClose={vi.fn()} onPick={onPick} />);
    });

    // 勾选 backend
    const backendCheck = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '勾选 backend',
    );
    await act(async () => {
      backendCheck?.click();
    });

    // 点击 frontend 行下钻进入子目录
    const frontendRow = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('frontend') && !b.getAttribute('aria-label'),
    );
    await act(async () => {
      frontendRow?.click();
    });

    expect(callSpy).toHaveBeenCalledWith('fs.browse', { path: 'C:\\Projects\\frontend' });

    // 当前在 frontend 下，购物车中仍有 1 项（backend）
    expect(document.body.textContent).toContain('确认选择 (1)');

    // 勾选 src
    const srcCheck = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '勾选 src',
    );
    await act(async () => {
      srcCheck?.click();
    });

    expect(document.body.textContent).toContain('确认选择 (2)');

    // 确认选择时，包含了两个不同层级的目录
    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('确认选择 (2)'),
    );
    await act(async () => {
      confirmBtn?.click();
    });

    expect(onPick).toHaveBeenCalledWith('C:\\Projects\\backend', [
      'C:\\Projects\\backend',
      'C:\\Projects\\frontend\\src',
    ]);
  });

  it('支持展开购物车抽屉查看与单项移除/清空', async () => {
    vi.spyOn(client, 'call').mockResolvedValue(cListing);

    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<FolderBrowser open={true} onClose={vi.fn()} onPick={vi.fn()} />);
    });

    // 勾选 frontend 和 backend
    const checkBtns = Array.from(document.body.querySelectorAll('button')).filter((b) =>
      b.getAttribute('aria-label')?.startsWith('勾选'),
    );
    await act(async () => {
      checkBtns[0]?.click();
      checkBtns[1]?.click();
    });

    // 点击已选文件夹胶囊展开抽屉
    const cartPill = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已选文件夹'),
    );
    expect(cartPill).toBeDefined();
    await act(async () => {
      cartPill?.click();
    });

    // 展开后看到已选列表
    expect(document.body.textContent).toContain('已选文件夹 (2)');

    // 单项移除 frontend
    const removeFrontendBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.getAttribute('aria-label') === '移除 frontend',
    );
    expect(removeFrontendBtn).toBeDefined();
    await act(async () => {
      removeFrontendBtn?.click();
    });

    expect(document.body.textContent).toContain('已选文件夹 (1)');

    // 点击清空
    const clearBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '清空',
    );
    await act(async () => {
      clearBtn?.click();
    });
    // 购物车清空后，回到默认「选择此文件夹」态
    expect(document.body.textContent).toContain('选择此文件夹');
  });

  it('已选文件夹滚动区域挂载 no-scrollbar 类，且切换子目录时旧列表保持不卸载', async () => {
    let resolveLoad: ((val: RemoteFsListing) => void) | null = null;
    vi.spyOn(client, 'call').mockImplementation(async (_method, args) => {
      const p = typeof args === 'object' && args !== null && 'path' in args ? String((args as Record<string, unknown>).path) : undefined;
      if (p === 'C:\\Projects\\frontend') {
        return new Promise<RemoteFsListing>((resolve) => {
          resolveLoad = resolve;
        });
      }
      return cListing;
    });

    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<FolderBrowser open={true} onClose={vi.fn()} onPick={vi.fn()} />);
    });

    // 勾选一个目录打开购物车
    const checkBtn = document.body.querySelector('button[aria-label="勾选 frontend"]') as HTMLButtonElement;
    await act(async () => {
      checkBtn.click();
    });

    const cartPill = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('已选文件夹'),
    );
    await act(async () => {
      cartPill?.click();
    });

    // 验证已选列表容器挂载了 no-scrollbar 类名
    const cartListContainer = document.body.querySelector('.no-scrollbar');
    expect(cartListContainer).not.toBeNull();

    // 点击 frontend 行下钻（进入 pending 加载态）
    const frontendRow = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('frontend') && !b.getAttribute('aria-label'),
    );
    await act(async () => {
      frontendRow?.click();
    });

    // 此时在加载中，但旧列表项（frontend / backend / shared）依然留在 DOM 中（挂了 opacity-40），没有被暴力卸载！
    expect(document.body.textContent).toContain('frontend');
    expect(document.body.textContent).toContain('backend');
    expect(document.body.textContent).toContain('shared');

    // 完成加载
    await act(async () => {
      resolveLoad?.({
        path: 'C:\\Projects\\frontend',
        parent: 'C:\\Projects',
        dirs: [{ name: 'src', path: 'C:\\Projects\\frontend\\src' }],
        truncated: false,
      });
    });

    // 新内容就地替换出现
    expect(document.body.textContent).toContain('src');
  });

  it('multi=false 严格单选模式下隐藏 Checkbox 与购物车抽屉', async () => {
    vi.spyOn(client, 'call').mockResolvedValue(cListing);

    const onPick = vi.fn();
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<FolderBrowser open={true} multi={false} onClose={vi.fn()} onPick={onPick} />);
    });

    expect(document.body.textContent).toContain('frontend');

    // 不应存在任何勾选按钮（aria-label 包含「勾选」）
    const checkBtns = Array.from(document.body.querySelectorAll('button')).filter((b) =>
      b.getAttribute('aria-label')?.includes('勾选'),
    );
    expect(checkBtns).toHaveLength(0);

    // 默认显示单选按钮
    const pickCurrentBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('选择此文件夹'),
    );
    expect(pickCurrentBtn).toBeDefined();

    await act(async () => {
      pickCurrentBtn?.click();
    });

    expect(onPick).toHaveBeenCalledWith('C:\\Projects', ['C:\\Projects']);
  });
  it('multi=false 模式下支持直接点击 Radio 单选子文件夹并确认，无需进入该文件夹', async () => {
    vi.spyOn(client, 'call').mockResolvedValue(cListing);

    const onPick = vi.fn();
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<FolderBrowser open={true} multi={false} onClose={vi.fn()} onPick={onPick} />);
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

    // 底部路径胶囊变为已选状态，按钮文案变为「选择 "frontend"」
    expect(document.body.textContent).toContain('选择 "frontend"');
    expect(document.body.textContent).toContain('已选: frontend');

    const confirmBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('选择 "frontend"'),
    );
    expect(confirmBtn).toBeDefined();

    await act(async () => {
      confirmBtn?.click();
    });

    // 确认交付 frontend 路径
    expect(onPick).toHaveBeenCalledWith('C:\\Projects\\frontend', ['C:\\Projects\\frontend']);
  });

  it('支持切换大图标视图与排序方式，并记忆到 localStorage', async () => {
    vi.spyOn(client, 'call').mockResolvedValue(cListing);

    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<FolderBrowser open={true} onClose={vi.fn()} onPick={vi.fn()} />);
    });

    // 点击切换为大图标
    const viewToggleBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.getAttribute('title')?.includes('大图标') || b.getAttribute('title')?.includes('详细信息'),
    );
    expect(viewToggleBtn).toBeDefined();

    await act(async () => {
      viewToggleBtn?.click();
    });

    expect(localStorage.getItem('cyberslots:folder-browser:view')).toBe('grid');

    // 网格展示（优化后的 2 列自适应大卡片）
    expect(document.body.querySelector('.grid.grid-cols-2')).not.toBeNull();

    // 打开排序菜单
    const sortBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.getAttribute('title') === '排序方式',
    );
    expect(sortBtn).toBeDefined();

    await act(async () => {
      sortBtn?.click();
    });

    expect(document.body.textContent).toContain('名称 (Z 到 A)');

    const zaBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('名称 (Z 到 A)'),
    );
    await act(async () => {
      zaBtn?.click();
    });

    expect(localStorage.getItem('cyberslots:folder-browser:sort')).toBe('name-desc');
  });

  it('排序菜单为绝对定位 Popover，支持遮罩点击收起，且弹窗容器保持稳定高抽屉（h-[88vh]）', async () => {
    vi.spyOn(client, 'call').mockResolvedValue(cListing);

    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<FolderBrowser open={true} onClose={vi.fn()} onPick={vi.fn()} />);
    });

    // 弹窗卡片固定高度 88vh，防止内容少时塌缩露出底层一级弹窗 header
    const card = document.body.querySelector('.rounded-t-sheet') as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.className).toContain('h-[88vh]');
    // 位移由全屏轨道承担；卡片只保活，避免动画结束整片重光栅。
    expect(card.parentElement!.className).toContain('sheet-track');
    expect(card.parentElement!.className).toContain('sheet-dock-in');
    expect(card.className).toContain('sheet-layer');
    expect(card.style.height).toBe('88vh');

    // 打开排序方式
    const sortBtn = Array.from(document.body.querySelectorAll('button')).find((b) =>
      b.getAttribute('title') === '排序方式',
    );
    await act(async () => {
      sortBtn?.click();
    });

    // 排序菜单为 absolute 浮层
    const popover = document.body.querySelector('.absolute.right-0.top-full') as HTMLElement;
    expect(popover).not.toBeNull();
    expect(popover.textContent).toContain('排序方式');

    // 点击透明遮罩关闭 Popover
    const mask = document.body.querySelector('.fixed.inset-0.z-30') as HTMLElement;
    expect(mask).not.toBeNull();
    await act(async () => {
      mask.click();
    });

    expect(document.body.querySelector('.absolute.right-0.top-full')).toBeNull();
  });

  it("起始位置契约：首开缺省（{}）交桌面按设置解析；「此电脑」按钮显式发 path: ''", async () => {
    const callSpy = vi.spyOn(client, 'call').mockResolvedValue(cListing);

    const root = createRoot(host);
    roots.push(root);
    await act(async () => {
      root.render(<FolderBrowser open={true} onClose={vi.fn()} onPick={vi.fn()} />);
    });

    // 首开不指定路径：起点由桌面端按「起始位置」设置（主目录 ~ / 根层）解析
    expect(callSpy).toHaveBeenCalledWith('fs.browse', {});

    // 当前在子目录 → 「此电脑」按钮可点；点击后显式回根层（'' 哨兵，不随设置漂移）
    const rootsBtn = document.body.querySelector<HTMLButtonElement>('button[title="此电脑（盘符列表）"]');
    expect(rootsBtn, '应有「此电脑」按钮').toBeTruthy();
    await act(async () => {
      rootsBtn!.click();
    });

    expect(callSpy).toHaveBeenLastCalledWith('fs.browse', { path: '' });
  });
});
