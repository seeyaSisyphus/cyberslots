// @vitest-environment jsdom
/**
 * FileTree 右键菜单定位契约测试：
 * 1. 文件离底部较远（下方空间充裕）时，菜单正常向下展开（设置 top，无 bottom）；
 * 2. 文件离底部较近（下方空间不足以放下完整菜单）时，菜单向上翻转：
 *    菜单底部设置 bottom（vh - topAnchor + GAP），精准显示在文件上方，不遮盖源文件；
 * 3. 菜单具有受控的最大高度（maxHeight）防溢出视口。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import FileTree from './FileTree';
import { useChatStore } from '../../store/chatStore';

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

describe('FileTree context menu positioning', () => {
  beforeEach(() => {
    // 模拟 window.innerWidth / window.innerHeight
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1200 });
    Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: 900 });

    // Mock window.cyberslots API
    Object.assign(window, {
      cyberslots: {
        fsTree: vi.fn().mockResolvedValue([
          { name: 'top-file.ts', path: '/project/top-file.ts', dir: false },
          { name: 'bottom-file.ts', path: '/project/bottom-file.ts', dir: false },
        ]),
        fsGitStatus: vi.fn().mockResolvedValue({ status: {}, ignored: [] }),
        openIn: vi.fn(),
        fsDelete: vi.fn().mockResolvedValue(undefined),
      },
    });
  });

  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      await act(async () => {
        root?.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('向下展开：当文件离底部足够远时，菜单顶部显示在文件下方，不遮挡源文件', async () => {
    const { container } = await mount(
      <FileTree sessionId="s-test" roots={['/project']} activeRoot="/project" onOpenFile={() => {}} />,
    );

    // 等待文件节点渲染出来
    await act(async () => {
      await Promise.resolve();
    });

    const buttons = container.querySelectorAll('button');
    const topFileBtn = Array.from(buttons).find((b) => b.textContent?.includes('top-file.ts'));
    expect(topFileBtn).toBeTruthy();

    // 模拟目标文件位于顶部（rect.top = 100, rect.bottom = 124）
    vi.spyOn(topFileBtn!, 'getBoundingClientRect').mockReturnValue({
      top: 100,
      bottom: 124,
      left: 20,
      right: 200,
      width: 180,
      height: 24,
      x: 20,
      y: 100,
      toJSON: () => {},
    });

    await act(async () => {
      topFileBtn!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 50, clientY: 110 }),
      );
    });

    // 查找弹出的右键菜单容器（包含 min-w-52）
    const menuEl = document.querySelector('.min-w-52') as HTMLElement;
    expect(menuEl).toBeTruthy();
    // 向下展开：应该有 top，没有 bottom
    expect(menuEl.style.bottom).toBe('');
    // 顶部位置：rect.bottom + GAP = 124 + 4 = 128px
    expect(menuEl.style.top).toBe('128px');
    // 验证菜单顶部完全在目标文件下方（不遮盖源文件）：
    const menuTopY = parseFloat(menuEl.style.top);
    expect(menuTopY).toBeGreaterThan(124);
    expect(menuTopY - 124).toBe(4);

    // 验证第一项为「添加到对话」
    const firstBtn = menuEl.querySelector('button');
    expect(firstBtn?.textContent).toContain('添加到对话');
  });

  it('向上翻转：当文件离底部很近时，菜单底部显示在文件上方，不遮挡源文件', async () => {
    const { container } = await mount(
      <FileTree sessionId="s-test" roots={['/project']} activeRoot="/project" onOpenFile={() => {}} />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const buttons = container.querySelectorAll('button');
    const bottomFileBtn = Array.from(buttons).find((b) => b.textContent?.includes('bottom-file.ts'));
    expect(bottomFileBtn).toBeTruthy();

    // 模拟目标文件靠近底部（window.innerHeight = 900，rect.top = 800, rect.bottom = 824）
    // 下方可用空间为 900 - 824 - 8 = 68px，不足 430px
    vi.spyOn(bottomFileBtn!, 'getBoundingClientRect').mockReturnValue({
      top: 800,
      bottom: 824,
      left: 20,
      right: 200,
      width: 180,
      height: 24,
      x: 20,
      y: 800,
      toJSON: () => {},
    });

    await act(async () => {
      bottomFileBtn!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, clientX: 50, clientY: 810 }),
      );
    });

    const menuEl = document.querySelector('.min-w-52') as HTMLElement;
    expect(menuEl).toBeTruthy();

    // 验证向上翻转：应该设置 bottom，而不是 top
    expect(menuEl.style.top).toBe('');
    // bottom 计算公式：Math.max(8, 900 - 800 + 4) = 104px
    expect(menuEl.style.bottom).toBe('104px');

    // 验证菜单底部是否完全在文件上方（不遮挡源文件）：
    // 菜单的下边缘在视口中的 y 坐标 = 900 - 104 = 796px
    // 目标文件的顶边缘为 800px
    // 796px < 800px，菜单底边缘在目标文件顶边缘上方 4px！
    const menuBottomY = 900 - parseFloat(menuEl.style.bottom);
    expect(menuBottomY).toBeLessThan(800);
    expect(800 - menuBottomY).toBe(4);

    // 并且菜单设置了 maxHeight 防溢出视口
    expect(menuEl.style.maxHeight).toBeTruthy();
  });
});

describe('FileTree delete confirmation and error handling', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { writable: true, configurable: true, value: 1200 });
    Object.defineProperty(window, 'innerHeight', { writable: true, configurable: true, value: 900 });
    Object.assign(window, {
      cyberslots: {
        fsTree: vi.fn().mockResolvedValue([
          { name: 'locked-file.ts', path: '/project/locked-file.ts', dir: false },
        ]),
        fsGitStatus: vi.fn().mockResolvedValue({ status: {}, ignored: [] }),
        openIn: vi.fn(),
        fsDelete: vi.fn().mockResolvedValue(true),
      },
    });
  });

  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      await act(async () => {
        root?.unmount();
      });
    }
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('文件被占用无法删除时：弹窗内展示具体报错信息且弹窗不被直接关闭', async () => {
    const busyError = new Error('删除失败，文件或目录正被其他程序占用：locked-file.ts');
    window.cyberslots.fsDelete = vi.fn().mockRejectedValue(busyError);

    const { container } = await mount(
      <FileTree sessionId="s-test" roots={['/project']} activeRoot="/project" onOpenFile={() => {}} />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const fileBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('locked-file.ts'),
    );
    expect(fileBtn).toBeTruthy();

    // 触发右键菜单
    await act(async () => {
      fileBtn!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 50, clientY: 100 }));
    });

    // 找到删除菜单项并点击
    const menuEl = document.querySelector('.min-w-52') as HTMLElement;
    expect(menuEl).toBeTruthy();
    const deleteMenuItem = Array.from(menuEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('删除'),
    );
    expect(deleteMenuItem).toBeTruthy();

    await act(async () => {
      deleteMenuItem!.click();
    });

    // 删除弹窗出现
    const modalConfirmBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.classList.contains('bg-err') && b.textContent?.includes('删除'),
    );
    expect(modalConfirmBtn).toBeTruthy();

    // 点击删除确认按钮
    await act(async () => {
      modalConfirmBtn!.click();
    });

    // 弹窗依然存在（未被静默关闭），且展示了错误信息
    const modalAfterError = document.body.querySelector('.bg-err\\/10');
    expect(modalAfterError).toBeTruthy();
    expect(modalAfterError?.textContent).toContain('删除失败，文件或目录正被其他程序占用：locked-file.ts');

    // FileTree 顶部也呈现了该错误提示
    expect(container.textContent).toContain('删除失败，文件或目录正被其他程序占用：locked-file.ts');
  });

  it('删除成功时：正常刷新且调用 fsDelete', async () => {
    window.cyberslots.fsDelete = vi.fn().mockResolvedValue(true);

    const { container } = await mount(
      <FileTree sessionId="s-test" roots={['/project']} activeRoot="/project" onOpenFile={() => {}} />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const fileBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('locked-file.ts'),
    );
    expect(fileBtn).toBeTruthy();

    // 触发右键菜单
    await act(async () => {
      fileBtn!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 50, clientY: 100 }));
    });

    const menuEl = document.querySelector('.min-w-52') as HTMLElement;
    const deleteMenuItem = Array.from(menuEl.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('删除'),
    );
    await act(async () => {
      deleteMenuItem!.click();
    });

    const modalConfirmBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.classList.contains('bg-err') && b.textContent?.includes('删除'),
    );
    expect(modalConfirmBtn).toBeTruthy();

    await act(async () => {
      modalConfirmBtn!.click();
    });

    expect(window.cyberslots.fsDelete).toHaveBeenCalledWith('/project', '/project/locked-file.ts');

    // 删除必须发「文件已消失」信号：预览/编辑面板的刷新驱动（reloadKey = 工具调用数 |
    // 会话状态 | 变更 nonce）与右键删除无关，不发信号就会一直显示幽灵内容。
    const events = useChatStore.getState().consumeFsEvents('s-test');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'deleted', path: '/project/locked-file.ts', dir: false });
  });
});
