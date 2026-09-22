// @vitest-environment jsdom
/**
 * ChatView 右侧快捷 rail 展开按钮四向间距与分割线像素对齐契约测试：
 * 1. rail 外层容器定宽 w-12 (48px)，给 32px 按钮留出左右各 8px 舒适间距；
 * 2. 顶部面板控制区定高 h-12 (48px)，居中展开按钮（上下各 8px），四向间距严格恒定为 8px；
 * 3. 展开按钮下方分割线绝对锚定在 bottom-0 (y=48px)，与 RightDock 的 h-12 Tab 栏 border-b 像素级对齐；
 * 4. 下方快捷按钮列表容器带 py-2，首个按钮距上方分割线保持 8px 呼吸间隙。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ChatView from './ChatView';

const roots: Root[] = [];

describe('ChatView 右侧快捷 rail 展开按钮与分割线对齐契约', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
  });

  it('右侧 rail 宽度为 w-12，顶部展开按钮槽位为 h-12 且分割线位于 bottom-0 对齐右侧面板底边', async () => {
    const sessionId = 'test-session-rail-align';
    window.cyberslots = {
      ...window.cyberslots,
      sessionChangesList: vi.fn().mockResolvedValue([]),
      sessionWarmUp: vi.fn().mockResolvedValue(undefined),
      sessionUsageCost: vi.fn().mockResolvedValue(null),
      sessionSetRightPanel: vi.fn().mockResolvedValue(undefined),
    } as unknown as typeof window.cyberslots;

    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'Rail Alignment Test',
          cwd: 'D:\\test',
          chatMode: 'work',
          engine: 'codex',
          status: 'idle',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
      rightPanels: { [sessionId]: { open: true, activeTab: 'files' } },
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<ChatView sessionId={sessionId} />);
    });

    // 1. 查找右侧快捷图标 rail 外层容器
    const railContainer = host.querySelector('.w-12');
    expect(railContainer).not.toBeNull();
    expect(railContainer?.className).toContain('w-12');
    expect(railContainer?.className).not.toContain('w-11');

    // 2. 顶部面板控制区：必须为 h-12 (48px) 与 w-full (48px)，给 32px 展开按钮提供 4 向各 8px 恒定留白
    const headerSlot = railContainer?.firstElementChild as HTMLElement | null;
    expect(headerSlot).not.toBeNull();
    expect(headerSlot?.className).toContain('h-12');
    expect(headerSlot?.className).toContain('items-center');
    expect(headerSlot?.className).toContain('justify-center');

    // 内部包含展开按钮
    const expandBtn = headerSlot?.querySelector('button');
    expect(expandBtn).not.toBeNull();
    expect(expandBtn?.className).toContain('h-8');
    expect(expandBtn?.className).toContain('w-8');

    // 3. 第一条分割线：必须绝对定位在 bottom-0 (y=48px) 且水平居中，与 RightDock 的 h-12 tab 栏 border-b 像素级对齐
    const divider = headerSlot?.querySelector('.bg-line');
    expect(divider).not.toBeNull();
    expect(divider?.className).toContain('absolute');
    expect(divider?.className).toContain('bottom-0');
    expect(divider?.className).toContain('inset-x-0');
    expect(divider?.className).toContain('mx-auto');
    expect(divider?.className).toContain('h-px');
    expect(divider?.className).toContain('w-5');

    // 4. 下方快捷按钮列表容器：必须为 py-2，首个按钮距分割线保持 8px 间距
    const listContainer = railContainer?.children[1] as HTMLElement | null;
    expect(listContainer).not.toBeNull();
    expect(listContainer?.className).toContain('py-2');
    expect(listContainer?.className).toContain('gap-1');
  });
});
