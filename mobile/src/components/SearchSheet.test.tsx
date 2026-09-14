/**
 * @vitest-environment jsdom
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SearchHit, SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { SearchSheet } from './SearchSheet';
import { useI18nStore } from '../i18n';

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

const mockSessions: SessionSummary[] = [
  {
    id: 's-mobile-1',
    engine: 'kimi',
    title: '移动端搜索体验升级',
    cwd: '/work/cyberslots',
    status: 'idle',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now() - 30_000,
  },
  {
    id: 's-mobile-2',
    engine: 'codex',
    title: '重构通知中心气泡',
    cwd: '/work/cyberslots',
    status: 'idle',
    chatMode: 'work',
    modelId: 'default',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: Date.now() - 60_000,
  },
];

beforeEach(() => {
  vi.useFakeTimers();
  useI18nStore.setState({ locale: 'zh' });
  useRemoteStore.setState({
    sessions: mockSessions,
    archivedSessions: [],
    connState: 'ready',
  });

  vi.spyOn(client, 'call').mockImplementation(async (method: string, params?: unknown): Promise<unknown> => {
    if (method === 'session.search') {
      const p = params as { query: string };
      if (p?.query === '搜索') {
        const hits: SearchHit[] = [
          { sessionId: 's-mobile-1', kind: 'title', snippet: '移动端搜索体验升级' },
          { sessionId: 's-mobile-1', kind: 'content', messageId: 'm-1', snippet: '移动端需要无硬线设计', msgKind: 'user' },
          { sessionId: 's-mobile-2', kind: 'content', messageId: 'm-2', snippet: '通知弹窗与搜索联动', msgKind: 'text' },
        ];
        return hits;
      }
    }
    return [];
  });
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

describe('SearchSheet 移动端全局搜索抽屉', () => {
  it('空查询状态展示最近活跃会话', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );

    expect(container.textContent).toContain('移动端搜索体验升级');
    expect(container.textContent).toContain('重构通知中心气泡');
    expect(container.querySelector('input')).not.toBeNull();
  });

  it('输入关键词触发 RPC session.search 并按会话聚合渲染', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(300);
    });

    // 验证调用了 RPC session.search
    expect(client.call).toHaveBeenCalledWith('session.search', { query: '搜索', limit: 50 });

    // s-mobile-1 有 2 处匹配
    expect(container.textContent).toContain('2 处匹配');
    // s-mobile-2 有 1 处匹配
    expect(container.textContent).toContain('1 处匹配');
    // 角色胶囊
    expect(container.textContent).toContain('提问');
    expect(container.textContent).toContain('回复');
  });

  it('点击命中条目触发 onSelectSession 并关闭抽屉', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(300);
    });

    // 点击 s-mobile-1 会话的卡片或子项
    const itemBtn = container.querySelector('button[type="button"]') as HTMLButtonElement;
    expect(itemBtn).not.toBeNull();

    // 找到包含内容摘要的按钮并点击
    const contentBtns = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('移动端需要无硬线设计'),
    );
    expect(contentBtns.length).toBeGreaterThan(0);

    await act(async () => {
      contentBtns[0]!.click();
    });

    expect(onSelect).toHaveBeenCalledWith('s-mobile-1', 'm-1');
    expect(onClose).toHaveBeenCalled();
  });

  it('点击聚合会话头时携带首个正文命中 messageId 直达对应消息', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(300);
    });

    // 会话头是结果卡内可点击的标题行（cursor-pointer），不是正文命中按钮。
    const header = Array.from(container.querySelectorAll('div')).find(
      (d) => d.className.includes('cursor-pointer') && d.textContent?.includes('移动端搜索体验升级'),
    );
    expect(header).toBeTruthy();

    await act(async () => {
      header!.click();
    });

    expect(onSelect).toHaveBeenCalledWith('s-mobile-1', 'm-1');
    expect(onClose).toHaveBeenCalled();
  });


  it('点击过滤标签可以在全部/仅标题/仅消息之间切换', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(300);
    });

    // 找到 "仅标题" 按钮并点击
    const titleFilterBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('仅标题'),
    );
    expect(titleFilterBtn).not.toBeUndefined();

    await act(async () => {
      titleFilterBtn!.click();
    });

    // 仅标题模式下只有 s-mobile-1 命中了标题，s-mobile-2 应当被过滤隐藏
    expect(container.textContent).toContain('移动端搜索体验升级');
    expect(container.textContent).not.toContain('重构通知中心气泡');

    // 找到 "仅消息" 按钮并点击
    const msgFilterBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('仅消息'),
    );
    expect(msgFilterBtn).not.toBeUndefined();

    await act(async () => {
      msgFilterBtn!.click();
    });

    // 此时两个会话都有消息命中，但标题匹配标签不显示
    expect(container.textContent).toContain('重构通知中心气泡');
    expect(container.textContent).not.toContain('标题匹配');
  });

  it('archivedOnly 模式使用归档会话并携带 sessionIds 限定搜索范围', async () => {
    useRemoteStore.setState({ sessions: [], archivedSessions: mockSessions });
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} archivedOnly />,
    );
    const input = container.querySelector('input')!;

    await act(async () => {
      typeInput(input, '搜索');
      await vi.advanceTimersByTimeAsync(300);
    });

    expect(client.call).toHaveBeenCalledWith('session.search', {
      query: '搜索',
      limit: 100,
      sessionIds: ['s-mobile-1', 's-mobile-2'],
    });
    // 空输入态最近列表与结果卡片都来自归档投影。
    expect(container.textContent).toContain('移动端搜索体验升级');
    expect(container.textContent).toContain('重构通知中心气泡');
  });

  it('过滤标签与计数字标严格遵循圆角规范（rounded-xl 与 rounded-md，严禁 rounded-full）', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();
    const { container } = await mount(
      <SearchSheet open onClose={onClose} onSelectSession={onSelect} />,
    );
    const filterBtns = Array.from(container.querySelectorAll('button')).filter((b) =>
      ['全部', '仅标题', '仅消息'].some((t) => b.textContent?.includes(t)),
    );
    expect(filterBtns).toHaveLength(3);
    filterBtns.forEach((btn) => {
      expect(btn.className).toContain('rounded-xl');
      expect(btn.className).not.toContain('rounded-full');
    });
  });

  it('相对时间跟随 locale：zh 显示「刚刚」、en 显示 now（原硬编码中文的 i18n 修正）', async () => {
    const onClose = vi.fn();
    const onSelect = vi.fn();

    useI18nStore.setState({ locale: 'zh' });
    const zh = await mount(<SearchSheet open onClose={onClose} onSelectSession={onSelect} />);
    expect(zh.container.textContent).toContain('刚刚');

    await act(async () => {
      useI18nStore.setState({ locale: 'en' });
    });
    const en = await mount(<SearchSheet open onClose={onClose} onSelectSession={onSelect} />);
    expect(en.container.textContent).toContain('now');
    expect(en.container.textContent).not.toContain('刚刚');
  });
});
