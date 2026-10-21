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

    // 应该平铺显示工具名称（Antigravity 已全面移除；终端为本轮新增的第四项）
    expect(dom.textContent).toContain('VS Code');
    expect(dom.textContent).toContain('文件管理器');
    expect(dom.textContent).toContain('Git Bash');
    expect(dom.textContent).toContain('终端');
    expect(dom.textContent).not.toContain('Antigravity');
    // 彩色品牌图标（统一真源 openTargetIcons）：必须是官方彩色图形，
    // 而不是 lucide 单色线稿 —— 锁死「两处菜单图标各长一副样子」的回归。
    expect(dom.querySelector('path[fill="#007ACC"]')).not.toBeNull(); // VS Code 蓝领结
    expect(dom.querySelector('path[fill="#FF8080"]')).not.toBeNull(); // Git for Windows 顶红象限
    expect(dom.querySelector('path[fill="#80B3FF"]')).not.toBeNull(); // 左蓝象限
    expect(dom.querySelector('path[fill="#8DD35F"]')).not.toBeNull(); // 右绿象限
    expect(dom.querySelector('path[fill="#FFE680"]')).not.toBeNull(); // 底黄象限
    expect(dom.querySelector('path[fill="#3F3F3F"]')).not.toBeNull(); // Windows Terminal 深灰机身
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

    // 每个项目行应有横向图标操作按钮（4 个可用工具 × 3 个项目 = 12 个图标按钮）
    const allButtons = Array.from(dom.querySelectorAll('button'));
    expect(allButtons.length).toBe(12);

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

  it('第四项 Terminal：点击触发 openIn(wt, 目标目录)', async () => {
    const onPick = vi.fn();
    const dom = await mount(<OpenInList folders={['D:/work/ws-a']} onPick={onPick} />);

    const termBtn = Array.from(dom.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('终端'),
    );
    expect(termBtn).toBeDefined();

    await act(async () => {
      termBtn?.click();
    });

    expect(mockOpenIn).toHaveBeenCalledWith('wt', 'D:/work/ws-a');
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

    // 系统自带的 explorer（文件管理器）与 wt（终端）保留，每个项目 2 个按钮，共 4 个
    const allButtons = Array.from(dom.querySelectorAll('button'));
    expect(allButtons.length).toBe(4);

    const labels = allButtons.map((b) => b.getAttribute('aria-label') ?? '');
    expect(labels.filter((l) => l.includes('文件管理器')).length).toBe(2);
    expect(labels.filter((l) => l.includes('终端')).length).toBe(2);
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

    const popover = document.querySelector('.pop-in');
    expect(popover).not.toBeNull();
    // 多目录时展示标题「用外部程序打开」且应用 min-w-[320px] 宽幅容器
    expect(popover?.textContent).toContain('用外部程序打开');
    expect(popover?.className).toContain('min-w-[320px]');

    // 按 Esc 键关闭
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });

    expect(document.querySelector('.pop-in')).toBeNull();
  });
});
