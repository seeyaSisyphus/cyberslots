// @vitest-environment jsdom
/**
 * 会话行就地操作闭环回归：
 *   · 右键上下文菜单四项（置顶 / 重命名 / 锁定 / 归档），不增加行内常驻元素；
 *   · F2 / 菜单「重命名」→ 标题原位切换为紧凑输入框，Enter 落盘、Esc 还原、空值不落库；
 *   · 展示层标题路径降噪：`xxx.md(C:\Users\…)` 在侧栏只显示文件名（原始标题仍在输入框）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import Sidebar from './Sidebar';
import { useChatStore } from '../store/chatStore';
import { useSidebarLayoutStore } from '../store/sidebarLayoutStore';
import type { SessionMeta } from '@shared/types';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const RAW_TITLE = 'chat-at-skills.md(C:\\Users\\me\\chat-at-skills.md)';
const CLEAN_TITLE = 'chat-at-skills.md';

const session = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's-1',
  engine: 'kimi',
  title: RAW_TITLE,
  createdAt: 300,
  updatedAt: 300,
  status: 'idle',
  cwd: '',
  chatMode: 'chat',
  modelId: 'default',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  archived: false,
  ...overrides,
});

describe('会话行右键菜单 / F2 原位重命名 / 标题路径降噪', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({
      sidebarRenameRequest: null,
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions: [session()],
      activeSessionId: null,
      archivedOpen: false,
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
      root!.render(<Sidebar />);
    });
  };

  const rowCard = (): HTMLElement => {
    const card = container.querySelector('[data-session-id="s-1"] .cursor-pointer') as HTMLElement | null;
    expect(card).toBeTruthy();
    return card!;
  };

  const openContextMenu = async (): Promise<HTMLElement> => {
    await act(async () => {
      rowCard().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 40, clientY: 60 }));
    });
    const menu = document.body.querySelector('[data-airspace-popover]') as HTMLElement | null;
    expect(menu, '右键应弹出 PopoverSurface 菜单').toBeTruthy();
    return menu!;
  };

  const menuButton = (menu: HTMLElement, label: string): HTMLButtonElement => {
    const btn = [...menu.querySelectorAll('button')].find((b) => b.textContent?.includes(label));
    expect(btn, `菜单应包含「${label}」`).toBeTruthy();
    return btn as HTMLButtonElement;
  };

  const setInputValue = (input: HTMLInputElement, value: string): void => {
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    expect(setter).toBeTruthy();
    setter!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  };

  it('侧栏行只显示去噪后的标题（原始标题不进 DOM 文本）', async () => {
    await mount();
    const card = rowCard();
    expect(card.textContent).toContain(CLEAN_TITLE);
    expect(card.textContent).not.toContain('C:\\Users');
  });

  it('右键菜单提供置顶 / 重命名 / 锁定 / 归档四项，点置顶走 store 的 pinSession', async () => {
    const pinSession = vi.fn(async () => {});
    const archiveSession = vi.fn(async () => {});
    useChatStore.setState({ pinSession, archiveSession });
    await mount();

    const menu = await openContextMenu();
    expect(menu.textContent).toContain('置顶对话');
    expect(menu.textContent).toContain('重命名会话');
    expect(menu.textContent).toContain('锁定对话');
    expect(menu.textContent).toContain('归档对话');

    await act(async () => {
      menuButton(menu, '置顶对话').click();
    });
    expect(pinSession).toHaveBeenCalledWith('s-1', true);
    // 点完即收起
    expect(document.body.querySelector('[data-airspace-popover]')).toBeNull();
  });

  it('菜单「重命名」→ 原位输入框（默认值 = 原始完整标题），Enter 落盘 renameSession', async () => {
    const renameSession = vi.fn(async () => {});
    useChatStore.setState({ renameSession });
    await mount();

    const menu = await openContextMenu();
    await act(async () => {
      menuButton(menu, '重命名会话').click();
    });

    const input = rowCard().querySelector('input') as HTMLInputElement | null;
    expect(input, '标题应原位切换为输入框').toBeTruthy();
    // 展示层降噪不影响编辑原值：输入框里仍是完整原始标题。
    expect(input!.value).toBe(RAW_TITLE);

    await act(async () => {
      setInputValue(input!, '  新标题  ');
    });
    await act(async () => {
      input!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    expect(renameSession).toHaveBeenCalledWith('s-1', '新标题');
    expect(rowCard().querySelector('input')).toBeNull();
  });

  it('Esc 取消：输入框消失且不落库；空值 Enter 同样不落库', async () => {
    const renameSession = vi.fn(async () => {});
    useChatStore.setState({ renameSession });
    await mount();

    let menu = await openContextMenu();
    await act(async () => {
      menuButton(menu, '重命名会话').click();
    });
    let input = rowCard().querySelector('input') as HTMLInputElement;
    await act(async () => {
      setInputValue(input, '不要了');
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(rowCard().querySelector('input')).toBeNull();
    expect(renameSession).not.toHaveBeenCalled();

    menu = await openContextMenu();
    await act(async () => {
      menuButton(menu, '重命名会话').click();
    });
    input = rowCard().querySelector('input') as HTMLInputElement;
    await act(async () => {
      setInputValue(input, '   ');
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(renameSession).not.toHaveBeenCalled();
  });

  it('F2 信号（store.sidebarRenameRequest）驱动选中行进入原位编辑', async () => {
    await mount();
    expect(rowCard().querySelector('input')).toBeNull();

    await act(async () => {
      useSidebarLayoutStore.getState().requestSidebarRename('s-1');
    });

    const input = rowCard().querySelector('input') as HTMLInputElement | null;
    expect(input).toBeTruthy();
    expect(input!.value).toBe(RAW_TITLE);
  });
});

describe('右键菜单锚定 / 防遮挡 / Esc / 目标行高亮', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useSidebarLayoutStore.setState({
      sidebarRenameRequest: null,
      pinnedCollapsed: false,
      chatsCollapsed: false,
      collapsedBranches: new Set(),
      groupVisibleLimits: {},
    });
    useChatStore.setState({
      sessions: [session()],
      activeSessionId: null,
      archivedOpen: false,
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
      root!.render(<Sidebar />);
    });
  };

  const card = (): HTMLElement => container.querySelector('[data-session-id="s-1"] .cursor-pointer') as HTMLElement;

  const mockRect = (el: HTMLElement, top: number, bottom: number): void => {
    vi.spyOn(el, 'getBoundingClientRect').mockReturnValue({
      x: 40,
      y: top,
      top,
      bottom,
      left: 40,
      right: 280,
      width: 240,
      height: bottom - top,
      toJSON: () => ({}),
    } as DOMRect);
  };

  const openMenu = async (): Promise<HTMLElement> => {
    await act(async () => {
      card().dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 120, clientY: 115 }));
    });
    const menu = document.body.querySelector('[data-airspace-popover]') as HTMLElement | null;
    expect(menu).toBeTruthy();
    return menu!;
  };

  it('向下展开锚在目标行底边下方 4px，绝不覆盖目标行（不跟随指针）', async () => {
    await mount();
    mockRect(card(), 100, 130);
    const menu = await openMenu();
    // 行底 130 + 4 = 134；指针在 115 也不会让菜单从指针处压住行体。
    expect(parseFloat(menu.style.top)).toBe(134);
    expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(130);
    expect(parseFloat(menu.style.left)).toBe(40);
    // 打开期目标行保持完整高亮暴露。
    expect(card().className).toContain('bg-bg-hover');
  });

  it('下方可用高度不足 430px 且上方更宽裕时自动向上翻转（底部锚在行顶边上方 4px）', async () => {
    await mount();
    mockRect(card(), 700, 730);
    const menu = await openMenu();
    // 视口 768：下方 = 768 - 8 - (730 + 4) = 26 < 430，上方 688 更宽裕 → Flip-Up。
    expect(menu.style.top).toBe('');
    expect(parseFloat(menu.style.bottom)).toBe(768 - 700 + 4);
  });

  it('Esc 关闭右键菜单（原语不抢键盘，由调用方接管）', async () => {
    await mount();
    mockRect(card(), 100, 130);
    await openMenu();
    expect(document.body.querySelector('[data-airspace-popover]')).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    expect(document.body.querySelector('[data-airspace-popover]')).toBeNull();
  });
});
