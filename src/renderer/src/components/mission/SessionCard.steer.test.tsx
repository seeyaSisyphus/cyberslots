// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import type { SessionUiState } from '../../store/chatStore';
import { useChatStore } from '../../store/chatStore';
import SessionCard from './SessionCard';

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

const mockMeta = (overrides?: Partial<SessionMeta>): SessionMeta => ({
  id: 's-steer-1',
  engine: 'kimi',
  title: '测试追加指令会话',
  createdAt: 1000,
  updatedAt: 2000,
  status: 'running',
  cwd: '/mock/path',
  chatMode: 'work',
  modelId: 'kimi-k1.5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  ...overrides,
});

describe('SessionCard 追加指令空间利用率与悬浮胶囊交互契约', () => {
  beforeEach(() => {
    roots.length = 0;
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    document.body.innerHTML = '';
    // mock chatStore steerLive & window.cyberslots
    const originalSettings = useChatStore.getState().settings;
    useChatStore.setState({
      settings: originalSettings ? { ...originalSettings, language: 'zh' } : null,
      ui: {
        's-steer-1': {
          hydrated: true,
          messages: [],
        } as unknown as SessionUiState,
      },
      steerLive: vi.fn().mockResolvedValue('steered'),
    });
  });

  afterEach(async () => {
    for (const r of roots) {
      await act(async () => {
        r.unmount();
      });
    }
    roots.length = 0;
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('平时状态下底部没有占位的操作行，右上角呈现悬浮操作胶囊', async () => {
    const meta = mockMeta();
    const { container } = await mount(
      <SessionCard meta={meta} column="running" selected={false} hydrate={true} />
    );

    // 卡片为 relative 容器
    const card = container.querySelector('[data-mc-card="s-steer-1"]');
    expect(card).not.toBeNull();
    expect(card?.className).toContain('relative');

    // 右上角有绝对定位的悬浮胶囊，采用 gap-1 间距与 24px 按钮防误触；link 拖拽手柄收于胶囊首位与右侧按钮水平对齐、等距
    const capsule = card?.querySelector('.absolute.right-2\\.5.top-2\\.5');
    expect(capsule).not.toBeNull();
    expect(capsule?.className).toContain('gap-1');
    expect(capsule?.className).toContain('items-center');
    const capsuleButtons = Array.from(capsule!.querySelectorAll('button'));
    expect(capsuleButtons[0]?.hasAttribute('data-session-drag-handle')).toBe(true);
    expect(card?.querySelectorAll('[data-session-drag-handle]').length).toBe(1);
    for (const btn of capsuleButtons) {
      expect(btn.className).toContain('h-6');
      expect(btn.className).toContain('w-6');
    }

    // 默认没有输入框
    expect(container.querySelector('input')).toBeNull();
  });

  it('点击右上角追加指令按钮，底部展开迷你输入框', async () => {
    const meta = mockMeta();
    const { container } = await mount(
      <SessionCard meta={meta} column="running" selected={false} hydrate={true} />
    );

    // 点击右上角 MessageSquarePlus 按钮
    const steerBtn = container.querySelector('button[aria-label="追加指令"]') ??
      container.querySelector('.absolute button');
    expect(steerBtn).not.toBeNull();

    await act(async () => {
      steerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 展开了输入框
    const input = container.querySelector('input');
    expect(input).not.toBeNull();
    expect(input?.placeholder).toContain('追加指令');
  });

  it('键盘快捷键 mc:steer 触发时，该卡片原地展开追加指令输入框', async () => {
    const meta = mockMeta({ id: 's-steer-target' });
    useChatStore.setState((s) => ({
      ...s,
      ui: { ...s.ui, 's-steer-target': { hydrated: true, messages: [] } as unknown as SessionUiState },
    }));

    const { container } = await mount(
      <SessionCard meta={meta} column="running" selected={true} hydrate={true} />
    );

    expect(container.querySelector('input')).toBeNull();

    // 派发 mc:steer 自定义事件
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent('mc:steer', { detail: { sessionId: 's-steer-target' } })
      );
    });

    // 输入框自动展开
    const input = container.querySelector('input');
    expect(input).not.toBeNull();
  });

  it('输入指令按 Enter 提交后，自动收起输入框并调用 steerLive', async () => {
    const steerLiveMock = vi.fn().mockResolvedValue('steered');
    useChatStore.setState((s) => ({
      ...s,
      steerLive: steerLiveMock,
    }));

    const meta = mockMeta();
    const { container } = await mount(
      <SessionCard meta={meta} column="running" selected={false} hydrate={true} />
    );

    // 点击打开
    const steerBtn = container.querySelector('button[aria-label="追加指令"]');
    await act(async () => {
      steerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const input = container.querySelector('input')!;
    expect(input).not.toBeNull();

    // 输入文本并按 Enter 提交
    await act(async () => {
      typeInput(input, '请查看这个文件');
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });

    // 调用了 steerLive
    expect(steerLiveMock).toHaveBeenCalledWith('s-steer-1', '请查看这个文件');

    // 提交后输入框自动收起，卡片高度恢复紧凑
    expect(container.querySelector('input')).toBeNull();

    // 提示信息浮现
    expect(container.textContent).toContain('已注入运行中任务');
  });

  it('悬浮操作胶囊中止按钮具有明确的停止语义与红色提示，点击调用 cancelSession', async () => {
    const cancelSessionMock = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState((s) => ({
      ...s,
      cancelSession: cancelSessionMock,
    }));

    const meta = mockMeta({ status: 'running' });
    const { container } = await mount(
      <SessionCard meta={meta} column="running" selected={false} hydrate={true} />
    );

    // 胶囊内存在中止按钮
    const stopBtn = container.querySelector('button[aria-label="停止"]');
    expect(stopBtn).not.toBeNull();
    // 常态下保持胶囊统一的低调中性色，悬浮时点亮警示红
    expect(stopBtn?.className).toContain('text-ink-faint');
    expect(stopBtn?.className).toContain('hover:text-err');

    // 点击中止按钮
    await act(async () => {
      stopBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(cancelSessionMock).toHaveBeenCalledWith('s-steer-1', 'mission-card');
  });
});
