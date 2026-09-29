// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import OpenInRail, { OpenInList } from './OpenInRail';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(ui: JSX.Element): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return container;
}

const mockOpenIn = vi.fn();

beforeEach(() => {
  mockOpenIn.mockReset();
  window.cyberslots = {
    ...window.cyberslots,
    openIn: mockOpenIn,
  } as unknown as typeof window.cyberslots;

  useChatStore.setState({
    openerAvailability: {
      vscode: true,
      cursor: false,
      antigravity: true,
      gitbash: true,
    },
  });
});

afterEach(async () => {
  for (const root of roots) {
    await act(async () => {
      root.unmount();
    });
  }
  roots.length = 0;
  for (const c of containers) {
    c.remove();
  }
  containers.length = 0;
});

describe('OpenInList & OpenInRail', () => {
  it('单目录模式：平铺展示可用工具名称，点击触发 openIn', async () => {
    const onPick = vi.fn();
    const dom = await mount(<OpenInList folders={['D:/project/app']} onPick={onPick} />);

    // 应该平铺显示工具名称（已全面移除 Antigravity，只保留标准三大开发者工具）
    expect(dom.textContent).toContain('VS Code');
    expect(dom.textContent).toContain('文件管理器');
    expect(dom.textContent).toContain('Git Bash');
    expect(dom.textContent).not.toContain('Antigravity');
    // 点击 VS Code
    const vsCodeBtn = Array.from(dom.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('VS Code'),
    );
    expect(vsCodeBtn).toBeDefined();

    await act(async () => {
      vsCodeBtn?.click();
    });

    expect(mockOpenIn).toHaveBeenCalledWith('vscode', 'D:/project/app');
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('多目录模式：按项目分组展示醒目项目名与横向工具操作栏', async () => {
    const folders = ['D:/work/ws-a', 'D:/work/ws-b', 'D:/work/demo-web'];
    const onPick = vi.fn();
    const dom = await mount(<OpenInList folders={folders} onPick={onPick} />);

    // 项目名应醒目展示（不应是一大堆纵向重复文本）
    expect(dom.textContent).toContain('ws-a');
    expect(dom.textContent).toContain('ws-b');
    expect(dom.textContent).toContain('demo-web');

    // 外部程序打开时不展示 Active 徽标，保持界面纯净
    expect(dom.textContent).not.toContain('Active');

    // 每个项目行应有横向图标操作按钮（3 个可用工具 × 3 个项目 = 9 个图标按钮）
    const allButtons = Array.from(dom.querySelectorAll('button'));
    expect(allButtons.length).toBe(9);

    // 点击第二个项目的 Git Bash 按钮
    const gitBashBtn = allButtons.find((b) =>
      b.getAttribute('aria-label')?.includes('Git Bash - ws-b'),
    );
    expect(gitBashBtn).toBeDefined();

    await act(async () => {
      gitBashBtn?.click();
    });

    expect(mockOpenIn).toHaveBeenCalledWith('gitbash', 'D:/work/ws-b');
    expect(onPick).toHaveBeenCalledTimes(1);
  });

  it('可用性过滤：当某工具未探测到安装时，自动隐藏该图标按钮', async () => {
    useChatStore.setState({
      openerAvailability: {
        vscode: false,
        cursor: false,
        antigravity: false,
        gitbash: false,
      },
    });

    const folders = ['D:/work/ws-a', 'D:/work/ws-b'];
    const dom = await mount(<OpenInList folders={folders} />);

    // 只有系统自带的 explorer（文件管理器）保留，每个项目 1 个按钮，共 2 个
    const allButtons = Array.from(dom.querySelectorAll('button'));
    expect(allButtons.length).toBe(2);

    const btn = allButtons[0];
    expect(btn?.getAttribute('aria-label')).toContain('文件管理器');
  });

  it('OpenInRail：点击展开菜单，多目录时展示带标题和宽幅容器，按 Esc 关闭', async () => {
    const folders = ['D:/work/ws-a', 'D:/work/demo-web'];
    const dom = await mount(<OpenInRail folders={folders} />);

    const triggerBtn = dom.querySelector('button');
    expect(triggerBtn).toBeDefined();

    // 初始浮层未打开
    expect(dom.querySelector('.pop-in')).toBeNull();

    // 点击打开
    await act(async () => {
      triggerBtn?.click();
    });

    const popover = dom.querySelector('.pop-in');
    expect(popover).not.toBeNull();
    // 多目录时展示标题「用外部程序打开」且应用 min-w-[320px] 宽幅容器
    expect(popover?.textContent).toContain('用外部程序打开');
    expect(popover?.className).toContain('min-w-[320px]');

    // 按 Esc 键关闭
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(dom.querySelector('.pop-in')).toBeNull();
  });
});
