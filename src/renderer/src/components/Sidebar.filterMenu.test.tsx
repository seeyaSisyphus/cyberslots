// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { FilterMenu } from './Sidebar';
import { DEFAULT_FILTER, useChatStore } from '../store/chatStore';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('FilterMenu 筛选菜单浮层规范与交互测试', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useChatStore.setState({ filter: DEFAULT_FILTER });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    container.remove();
    document.body.innerHTML = '';
  });

  it('点击筛选按钮：弹层通过 createPortal 渲染到 document.body，且使用 fixed 定位与右锚定', async () => {
    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(<FilterMenu />);
    });

    const trigger = container.querySelector('button');
    expect(trigger).not.toBeNull();

    // 初始菜单未打开
    expect(document.body.querySelector('.w-52')).toBeNull();

    // 点击打开
    await act(async () => {
      trigger!.click();
    });

    // 弹层必须直接挂在 document.body（通过 portal），绝不在 container 内部
    const menuInContainer = container.querySelector('.w-52');
    expect(menuInContainer).toBeNull();

    const menuInBody = document.body.querySelector('.w-52') as HTMLDivElement | null;
    expect(menuInBody).not.toBeNull();
    expect(menuInBody!.style.position).toBe('fixed');
    expect(menuInBody!.style.zIndex).toBe('50');

    // 验证包含核心筛选项
    expect(menuInBody!.textContent).toContain('更新时间');
    expect(menuInBody!.textContent).toContain('创建时间');
    expect(menuInBody!.textContent).toContain('运行中');
    expect(menuInBody!.textContent).toContain('隐藏无对话的工作区与项目');
    expect(menuInBody!.textContent).toContain('重置');

    // 默认开启；点击后关闭，且落盘为显式 '0'
    const hideEmpty = Array.from(menuInBody!.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('隐藏无对话的工作区与项目'),
    );
    expect(hideEmpty).toBeDefined();
    expect(useChatStore.getState().filter.hideEmptyGroups).toBe(true);
    await act(async () => {
      hideEmpty!.click();
    });
    expect(useChatStore.getState().filter.hideEmptyGroups).toBe(false);
    expect(localStorage.getItem('cs.sidebar.hideEmptyGroups')).toBe('0');

    // 点击重置应恢复 DEFAULT_FILTER
    const resetBtn = Array.from(menuInBody!.querySelectorAll('button')).find((b) => b.textContent?.includes('重置'));
    expect(resetBtn).toBeDefined();

    await act(async () => {
      resetBtn!.click();
    });

    expect(useChatStore.getState().filter).toEqual(DEFAULT_FILTER);
  });
});
