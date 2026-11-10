// @vitest-environment jsdom
/**
 * 齿轮菜单二级子菜单（语言 / 主题）的 airspace 收口回归（契约 445 / 259）：
 *   · 子菜单必须是独立的 `PopoverSurface`（body portal 的 `[data-airspace-popover]`
 *     宿主），不得再是主菜单内部的 `absolute left-full` 浮层 —— 否则其伸进右侧
 *     原生 `WebContentsView` 区域时不会登记避让、被网页盖住；
 *   · 位置仍向右展开：语言与触发行顶边对齐（right-start），主题与底边对齐（right-end）。
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { GearMenu } from './Sidebar';
import { useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

/** 悬浮：按真实浏览器顺序派发 pointer + 兼容 mouse 两族事件（同一物理移动成对派发）。
 *  子菜单两侧统一用 pointer 事件（混用 mouse 会让「一步跨进浮层」被后到的
 *  mouseleave 判成已离开 —— 见 SidebarMenus 文件头）。 */
function hover(el: Element): void {
  el.dispatchEvent(new MouseEvent('pointerout', { bubbles: true, relatedTarget: document.body }));
  el.dispatchEvent(new MouseEvent('pointerover', { bubbles: true, relatedTarget: document.body }));
  el.dispatchEvent(new MouseEvent('mouseout', { bubbles: true, relatedTarget: document.body }));
  el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, relatedTarget: document.body }));
}

function mockRect(el: HTMLElement, top: number, bottom: number): void {
  el.getBoundingClientRect = () =>
    ({
      x: 200,
      y: top,
      top,
      bottom,
      left: 200,
      right: 380,
      width: 180,
      height: bottom - top,
      toJSON: () => ({}),
    }) as DOMRect;
}

const popovers = (): HTMLElement[] => Array.from(document.body.querySelectorAll<HTMLElement>('[data-airspace-popover]'));

describe('GearMenu 二级子菜单 airspace 收口', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({ collapsedBranches: new Set(), groupVisibleLimits: {} });
    useChatStore.setState({
      sessions: [],
      settings: { ...useChatStore.getState().settings!, language: 'zh', workspaces: [] },
    });
    return () => {
      if (root) {
        act(() => {
          root?.unmount();
        });
        root = null;
      }
      container.remove();
      document.body.innerHTML = '';
    };
  });

  const mount = async (): Promise<void> => {
    root = createRoot(container);
    await act(async () => {
      root!.render(<GearMenu />);
    });
  };

  const menuRow = (scope: ParentNode, label: string): HTMLButtonElement => {
    const row = [...scope.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
    expect(row, `应存在「${label}」行`).toBeTruthy();
    return row as HTMLButtonElement;
  };

  it('语言子菜单是独立 PopoverSurface：body 级 airspace 宿主 + 向右顶边对齐', async () => {
    await mount();
    await act(async () => {
      container.querySelector('button')!.click();
    });
    const main = popovers()[0]!;
    expect(main).toBeTruthy();

    const langRow = menuRow(main, '界面语言');
    mockRect(langRow, 100, 127);
    await act(async () => {
      hover(langRow);
    });

    const panels = popovers();
    expect(panels, '主菜单 + 子菜单各自是 PopoverSurface').toHaveLength(2);
    const sub = panels[1]!;
    // 子菜单 portal 到 body（不是主菜单的后代）—— airspace 按自身矩形独立判定。
    expect(main.contains(sub)).toBe(false);
    expect(sub.hasAttribute('data-airspace-popover')).toBe(true);
    // right-start：左缘贴触发行右缘 + 4，顶边对齐触发行顶边。
    expect(parseFloat(sub.style.left)).toBe(384);
    expect(parseFloat(sub.style.top)).toBe(100);
  });

  it('主题子菜单 right-end：底边对齐触发行底边', async () => {
    await mount();
    await act(async () => {
      container.querySelector('button')!.click();
    });
    const main = popovers()[0]!;

    const themeRow = menuRow(main, '主题');
    mockRect(themeRow, 150, 177);
    await act(async () => {
      hover(themeRow);
    });

    const panels = popovers();
    expect(panels).toHaveLength(2);
    const sub = panels[1]!;
    expect(main.contains(sub)).toBe(false);
    expect(parseFloat(sub.style.left)).toBe(384);
    // 视口高 768：bottom = 768 - 177 + 4 = 595
    expect(parseFloat(sub.style.bottom)).toBe(window.innerHeight - 177 + 4);
  });
});
