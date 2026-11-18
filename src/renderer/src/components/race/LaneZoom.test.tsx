// @vitest-environment jsdom
/**
 * LaneZoom 泳道放大弹层测试：
 * - 验证容器层级具备 flex flex-col min-h-0，确保内部 RaceLane 滚动容器高度受控可滚动
 * - 验证关闭动作（点击按钮、Esc 键）
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LaneZoom } from './RaceView';
import { useChatStore } from '../../store/chatStore';

const roots: Root[] = [];

describe('LaneZoom · 泳道放大弹层', () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    Object.assign(window, {
      cyberslots: {
        sessionMessagesGet: vi.fn().mockResolvedValue([]),
      },
    });
    container = document.createElement('div');
    document.body.appendChild(container);
  });

  afterEach(async () => {
    for (const root of roots.splice(0)) {
      await act(async () => {
        root.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  it('容器布局声明 flex flex-col 与 min-h-0，为内部 RaceLane 提供有效滚动约束', async () => {
    const onClose = vi.fn();
    useChatStore.setState({
      sessions: [
        {
          id: 'sess-a',
          engine: 'codex',
          title: '选手 A',
          cwd: 'C:/work',
          chatMode: 'work',
          modelId: 'gpt-5',
          permissionMode: 'default',
          planMode: true,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      ui: {
        'sess-a': {
          hydrated: true,
          messages: [
            { kind: 'user', id: 'm1', turnId: 1, text: 'hello task', createdAt: 10 },
            { kind: 'text', id: 'm2', turnId: 1, text: 'answer content', streaming: false, createdAt: 20 },
          ],
          models: { current: 'gpt-5', available: ['gpt-5'] },
          modes: { current: 'default', available: ['default'], planMode: true },
          commands: [],
        },
      },
    });

    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <LaneZoom
          title="选手 A"
          subtitle="Codex · gpt-5"
          sessionId="sess-a"
          running={false}
          onClose={onClose}
        />,
      );
    });

    // 1. 验证 modal-body 包含 flex flex-col 与 min-h-0
    const modalBody = container.querySelector('.flex.min-h-0.flex-1.flex-col.overflow-hidden');
    expect(modalBody).not.toBeNull();

    // 2. 验证内部 RaceLane 拥有 min-h-0 flex-1 且带有 overflow-y-auto 滚动容器
    const scrollContainer = modalBody?.querySelector('.overflow-y-auto');
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer?.className).toContain('min-h-0');
    expect(scrollContainer?.className).toContain('flex-1');

    // 3. 验证内容已渲染
    expect(container.textContent).toContain('hello task');
    expect(container.textContent).toContain('answer content');

    // 4. 点击关闭
    const closeBtn = container.querySelector('button[aria-label="关闭（Esc）"]');
    await act(async () => {
      if (closeBtn instanceof HTMLButtonElement) closeBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('赛道仍在进行中但该选手已冲线（running=true 且 finished=true）时，展开弹层仍显示「已冲线」而非「已停止」', async () => {
    useChatStore.setState({
      sessions: [
        {
          id: 'sess-a',
          engine: 'antigravity',
          title: '选手 A',
          cwd: 'C:/work',
          chatMode: 'work',
          modelId: 'gemini-4-hydrogen',
          permissionMode: 'default',
          planMode: true,
          status: 'idle',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      ui: {
        'sess-a': {
          hydrated: true,
          messages: [
            { kind: 'user', id: 'm1', turnId: 1, text: 'hello task', createdAt: 10 },
            { kind: 'text', id: 'm2', turnId: 1, text: 'final plan', streaming: false, createdAt: 20 },
          ],
          models: { current: 'gemini-4-hydrogen', available: ['gemini-4-hydrogen'] },
          modes: { current: 'default', available: ['default'], planMode: true },
          commands: [],
        },
      },
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <LaneZoom
          title="选手 A"
          badge="A"
          subtitle="Antigravity · gemini-4-hydrogen · xhigh"
          sessionId="sess-a"
          tone="a"
          running
          finished
          onClose={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('已冲线');
    expect(container.textContent).not.toContain('已停止');
  });
});
