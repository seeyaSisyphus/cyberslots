// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { FilterMenu } from './Sidebar';
import { DEFAULT_FILTER, useChatStore } from '../store/chatStore';
import { resetUiPreferenceStoreForTest } from '../store/uiPreferenceStore';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

describe('FilterMenu 筛选菜单浮层规范与交互测试', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    resetUiPreferenceStoreForTest();
    container = document.createElement('div');
    document.body.appendChild(container);
    useChatStore.setState({ filter: DEFAULT_FILTER });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    container.remove();
    document.body.innerHTML = '';
  });

  it('点击筛选按钮：弹层经 PopoverSurface 渲染到 document.body（airspace 宿主 + fixed + z-50 + 同心圆角）', async () => {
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
    // 迁移到 PopoverSurface 后（契约 445）：定位由原语统一承担 —— 面板带
    // data-airspace-popover 宿主标记与 fixed 类，不再写内联 position/zIndex；
    // 层叠仍由调用点显式透传（z-50 面板 / z-40 遮罩）。
    expect(menuInBody!.hasAttribute('data-airspace-popover')).toBe(true);
    expect(menuInBody!.className).toContain('fixed');
    expect(menuInBody!.className).toContain('z-50');
    // 契约 259：外框 18px 同心圆角 + p-1.5 内边距（内项 rounded-xl）。
    expect(menuInBody!.className).toContain('rounded-[18px]');
    expect(menuInBody!.className).toContain('p-1.5');

    // 验证包含核心筛选项
    expect(menuInBody!.textContent).toContain('更新时间');
    expect(menuInBody!.textContent).toContain('进行中优先');
    expect(menuInBody!.textContent).toContain('创建时间');
    expect(menuInBody!.textContent).toContain('运行中');
    expect(menuInBody!.textContent).toContain('隐藏无对话的工作区与项目');
    expect(menuInBody!.textContent).toContain('重置');

    // 「排序条件」项序 = 优先级：默认项「进行中优先」在第一位，其后才是更新时间/创建时间。
    const sortButtons = Array.from(menuInBody!.querySelectorAll('button')).filter((b) =>
      ['进行中优先', '更新时间', '创建时间'].some((label) => b.textContent?.trim() === label),
    );
    expect(sortButtons.map((b) => b.textContent?.trim())).toEqual(['进行中优先', '更新时间', '创建时间']);
    // 默认排序即「进行中优先」：该项已带勾选，筛选按钮不处于「已改过」的高亮态。
    const statusSortBtn = sortButtons[0]!;
    const updatedSortBtn = sortButtons[1]!;
    expect(useChatStore.getState().filter.sort).toBe('status');
    expect(statusSortBtn.querySelector('svg')).not.toBeNull();
    expect(trigger!.className).not.toContain('text-accent');

    // 切到「更新时间」后排序变化，触发按钮变高亮
    await act(async () => {
      updatedSortBtn.click();
    });
    expect(useChatStore.getState().filter.sort).toBe('updated');
    expect(trigger!.className).toContain('text-accent');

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
