// @vitest-environment jsdom
/**
 * LaneZoom 泳道放大弹层测试：
 * - 验证容器层级具备 flex flex-col min-h-0，确保内部 RaceLane 滚动容器高度受控可滚动
 * - 验证已移除顶部重复 header 与轨迹页签，关闭按钮收归泳道头右上角且不重复渲染标题
 * - 验证关闭动作（点击关闭按钮、点击遮罩、Esc 键）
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

  it('无顶部重复 header 与轨迹页签，关闭钮收归泳道头，且容器保持 flex flex-col min-h-0', async () => {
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
          badge="A"
          subtitle="Codex · gpt-5"
          sessionId="sess-a"
          running={false}
          onClose={onClose}
        />,
      );
    });

    // 1. 弹层卡片直接包裹 body，不再渲染顶部独立的 border-b header 与「直播 / 轨迹」页签
    const modalCard = container.querySelector('.max-w-4xl');
    expect(modalCard).not.toBeNull();
    expect(modalCard?.children).toHaveLength(1);
    const modalBody = container.querySelector('.flex.min-h-0.flex-1.flex-col.overflow-hidden');
    expect(modalBody).not.toBeNull();
    expect(modalCard?.firstElementChild).toBe(modalBody);
    expect(container.textContent).not.toContain('轨迹');
    expect(container.textContent).not.toContain('直播');
    expect(container.textContent).not.toContain('Trajectory');
    expect(container.textContent).not.toContain('Live');
    // 标题只在 RaceLane 泳道头渲染一次，不重复出现
    expect(container.textContent?.match(/选手 A/g)).toHaveLength(1);

    // 2. 验证内部 RaceLane 拥有 min-h-0 flex-1 且带有 overflow-y-auto 滚动容器
    const scrollContainer = modalBody?.querySelector('.overflow-y-auto');
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer?.className).toContain('min-h-0');
    expect(scrollContainer?.className).toContain('flex-1');

    // 3. 验证内容已渲染
    expect(container.textContent).toContain('hello task');
    expect(container.textContent).toContain('answer content');

    // 4. 关闭按钮位于 RaceLane 头部右侧（正圆 h-7 w-7 rounded-full），点击触发关闭
    const closeBtn = container.querySelector('button[aria-label="关闭（Esc）"]');
    expect(closeBtn).not.toBeNull();
    expect(closeBtn?.className).toContain('rounded-full');
    expect(closeBtn?.closest('.flex.items-center.gap-2')?.textContent).toContain('已冲线');
    await act(async () => {
      if (closeBtn instanceof HTMLButtonElement) closeBtn.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('支持点遮罩与按 Esc 关闭，点弹层内区不误关', async () => {
    const onClose = vi.fn();
    useChatStore.setState({
      sessions: [],
      ui: {},
    });

    const root = createRoot(container);
    roots.push(root);
    await act(async () => {
      root.render(
        <LaneZoom
          title="执行者"
          badge="🔨"
          subtitle="Kimi Code · kimi/k3.1-pro · max"
          sessionId="sess-missing"
          running
          finished={false}
          onClose={onClose}
        />,
      );
    });

    const modalCard = container.querySelector('.max-w-4xl') as HTMLElement | null;
    const backdrop = container.querySelector('[data-airspace-safe="race-view-overlay"]') as HTMLElement | null;
    expect(modalCard).not.toBeNull();
    expect(backdrop).not.toBeNull();

    await act(async () => {
      modalCard!.click();
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      backdrop!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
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
