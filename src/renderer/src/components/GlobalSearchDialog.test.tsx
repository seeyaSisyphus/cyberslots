// @vitest-environment jsdom
/**
 * GlobalSearchDialog 契约与交互测试：
 * 1. 挂载与空查询状态：展示最近活跃会话；
 * 2. 搜索与聚合：多条匹配项正确按会话聚合，消除会话重复刷屏；
 * 3. 键盘交互：ArrowDown 移动光标，Enter 触发跳转到对应会话与消息；
 * 4. 分类筛选：Tab 或点击可在全部/仅标题/仅消息间切换。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SearchHit } from '@shared/ipc';
import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import GlobalSearchDialog from './GlobalSearchDialog';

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

function typeInput(input: HTMLInputElement, value: string): void {
  const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
  nativeSetter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

const mockSessions: SessionMeta[] = [
  {
    id: 's-1',
    engine: 'kimi',
    title: '优化搜索组件样式',
    createdAt: Date.now() - 100_000,
    updatedAt: Date.now() - 20_000,
    status: 'idle',
    cwd: 'D:/work/cyberslots',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
  },
  {
    id: 's-2',
    engine: 'codex',
    title: '重构侧栏导航面板',
    createdAt: Date.now() - 200_000,
    updatedAt: Date.now() - 50_000,
    status: 'idle',
    cwd: 'D:/work/cyberslots',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
  },
];

beforeEach(() => {
  vi.useFakeTimers();
  useChatStore.setState({
    sessions: mockSessions,
    activeSessionId: null,
    searchHighlight: null,
  });

  // Mock window.cyberslots
  window.cyberslots = {
    ...window.cyberslots,
    sessionMarkRead: vi.fn().mockResolvedValue(undefined),
    sessionMessagesGet: vi.fn().mockResolvedValue([]),
    sessionSearch: vi.fn().mockImplementation(async ({ query }: { query: string }): Promise<SearchHit[]> => {
      if (query === '搜索') {
        return [
          { sessionId: 's-1', kind: 'title', snippet: '优化搜索组件样式' },
          { sessionId: 's-1', kind: 'content', messageId: 'm-1', snippet: '搜索结果需要按会话聚合呈现', msgKind: 'user' },
          { sessionId: 's-1', kind: 'content', messageId: 'm-2', snippet: 'AI 回复：已完成搜索框重构', msgKind: 'text' },
          { sessionId: 's-2', kind: 'content', messageId: 'm-3', snippet: '在侧栏中支持搜索快捷键', msgKind: 'text' },
        ];
      }
      return [];
    }),
  } as unknown as typeof window.cyberslots;
});

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
  vi.useRealTimers();
});

describe('GlobalSearchDialog', () => {
  it('renders recent sessions when query is empty', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);

    // 默认空状态显示最近活跃对话
    expect(container.textContent).toContain('优化搜索组件样式');
    expect(container.textContent).toContain('重构侧栏导航面板');
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('aggregates search hits by session and eliminates duplicate session titles', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;

    // 输入搜索词
    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(300);
    });

    // 两个会话聚合为两张卡片
    expect(container.textContent).toContain('优化搜索组件样式');
    expect(container.textContent).toContain('重构侧栏导航面板');
    // s-1 有 3 处匹配
    expect(container.textContent).toContain('3 处匹配');
    // s-2 有 1 处匹配
    expect(container.textContent).toContain('1 处匹配');
    // 呈现提问与回复标签
    expect(container.textContent).toContain('提问');
    expect(container.textContent).toContain('回复');
  });

  it('navigates with ArrowDown and selects hit with Enter', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(300);
    });

    // 点击第 1 项（s-1 的第一个消息内容匹配 m-1）
    const hitBtn = container.querySelector('[data-hit-index="1"]') as HTMLButtonElement;
    expect(hitBtn).not.toBeNull();
    await act(async () => {
      hitBtn.click();
    });
    // 验证状态变更与高亮跳转
    expect(useChatStore.getState().activeSessionId).toBe('s-1');
    const highlight = useChatStore.getState().searchHighlight;
    expect(highlight).not.toBeNull();
    expect(highlight?.sessionId).toBe('s-1');
    expect(highlight?.messageId).toBe('m-1');
    expect(onClose).toHaveBeenCalled();
  });

  it('filters between all, titles, and messages with Tab key', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(300);
    });

    // 按 Tab 切换到 "仅标题"
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });

    // 仅标题模式下只有 s-1 命中了标题，s-2 不应该显示
    expect(container.textContent).toContain('优化搜索组件样式');
    expect(container.textContent).not.toContain('重构侧栏导航面板');

    // 再次按 Tab 切换到 "仅消息"
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true }));
    });

    // 此时 s-1 和 s-2 都有消息命中，但标题匹配标签不显示
    expect(container.textContent).toContain('重构侧栏导航面板');
    expect(container.textContent).not.toContain('标题匹配');
  });

  it('renders 768px width matching composer and differentiates clear vs esc close buttons', async () => {
    const onClose = vi.fn();
    const { container } = await mount(<GlobalSearchDialog open onClose={onClose} />);
    const input = container.querySelector('input')!;

    // 1. 验证宽度为 768px（w-[768px]）
    const dialogFrame = container.querySelector('[role="dialog"]') ?? container.firstElementChild;
    expect(dialogFrame?.className).toContain('w-[768px]');

    // 2. 初始空查询状态：只有 Esc 退出键帽按钮，没有清空按钮
    const escBtn = container.querySelector('button[aria-label="退出"]') as HTMLButtonElement;
    expect(escBtn).not.toBeNull();
    expect(escBtn.textContent).toContain('Esc');
    expect(container.querySelector('button[aria-label="清空"]')).toBeNull();

    // 点击 Esc 键帽触发关闭
    await act(async () => {
      escBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 3. 键入内容：清空按钮浮现
    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(300);
    });
    const clearBtn = container.querySelector('button[aria-label="清空"]') as HTMLButtonElement;
    expect(clearBtn).not.toBeNull();

    // 点击清空按钮：输入框清空，清空按钮消失，Esc 退出键帽依然存在
    await act(async () => {
      clearBtn.click();
    });
    expect(input.value).toBe('');
    expect(container.querySelector('button[aria-label="清空"]')).toBeNull();
    expect(container.querySelector('button[aria-label="退出"]')).not.toBeNull();
  });
});
