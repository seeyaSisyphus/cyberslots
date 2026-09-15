// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import Sidebar from './Sidebar';
import { useChatStore } from '../store/chatStore';
import type { SessionMeta } from '@shared/types';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

const baseSession = (overrides: Partial<SessionMeta>): SessionMeta => ({
  id: 's-1',
  engine: 'kimi',
  title: '会话标题',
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

describe('Sidebar 归档栏目入口展示契约', () => {
  let container: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    useChatStore.setState({
      sessions: [],
      archivedOpen: false,
      settings: {
        ...useChatStore.getState().settings!,
        language: 'zh',
        workspaces: [],
      },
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
  it('没有任何归档会话时，仍显示归档栏目入口（不显示数量角标）', async () => {
    useChatStore.setState({ sessions: [baseSession({ id: 's1', archived: false })] });
    root = createRoot(container);
    await act(async () => {
      root?.render(<Sidebar />);
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const archiveBtn = buttons.find((b) => b.textContent?.includes('已归档'));
    expect(archiveBtn).toBeDefined();

    // 此时数量为 0，不应渲染数字角标
    expect(archiveBtn!.querySelector('span.tabular-nums')).toBeNull();

    // 点击该入口应打开归档弹窗
    await act(async () => {
      archiveBtn!.click();
    });
    expect(useChatStore.getState().archivedOpen).toBe(true);
  });

  it('存在归档会话时，归档栏目显示数量角标', async () => {
    useChatStore.setState({
      sessions: [
        baseSession({ id: 's1', archived: false }),
        baseSession({ id: 's2', archived: true }),
        baseSession({ id: 's3', archived: true }),
      ],
    });
    root = createRoot(container);
    await act(async () => {
      root?.render(<Sidebar />);
    });

    const buttons = Array.from(container.querySelectorAll('button'));
    const archiveBtn = buttons.find((b) => b.textContent?.includes('已归档'));
    expect(archiveBtn).toBeDefined();

    const badge = archiveBtn!.querySelector('span.tabular-nums');
    expect(badge).not.toBeNull();
    expect(badge!.textContent).toBe('2');
  });
});
