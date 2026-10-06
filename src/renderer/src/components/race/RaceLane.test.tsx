// @vitest-environment jsdom
/**
 * RaceLane 泳道内容区布局与底部留白测试：
 * - 验证消息内容容器挂载 pb-6（24px 底部呼吸留白，对齐 ChatView 主对话口径，消除紧贴底边）
 * - 验证内容正常渲染
 */

import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import RaceLane from './RaceLane';
import { useChatStore } from '../../store/chatStore';

const roots: Root[] = [];

describe('RaceLane · 泳道内容区底部留白', () => {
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

  it('内部消息容器挂载 pb-6 底部留白，消除底边内容贴死缺陷', async () => {
    useChatStore.setState({
      sessions: [
        {
          id: 'sess-builder',
          engine: 'dsh',
          title: '执行者',
          cwd: 'C:/work',
          chatMode: 'work',
          modelId: 'deepseek-v4.1-flash',
          permissionMode: 'default',
          planMode: false,
          status: 'running',
          createdAt: 1,
          updatedAt: 1,
          pinned: false,
        },
      ],
      ui: {
        'sess-builder': {
          hydrated: true,
          messages: [
            { kind: 'user', id: 'm1', turnId: 1, text: '最终方案实施要求', createdAt: 10 },
            { kind: 'text', id: 'm2', turnId: 1, text: '开始执行改动', streaming: false, createdAt: 20 },
          ],
          models: { current: 'deepseek-v4.1-flash', available: ['deepseek-v4.1-flash'] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
    });

    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="DeepSeek · flash"
          sessionId="sess-builder"
          running={true}
          fill
        />,
      );
    });

    // 验证内部滚动区与消息内容容器
    const scrollContainer = container.querySelector('.overflow-y-auto');
    expect(scrollContainer).not.toBeNull();

    // 内部消息容器必须挂载 pb-6，消除贴死底边框缺陷
    const contentBox = scrollContainer?.querySelector('.flex.min-w-0.flex-col');
    expect(contentBox, '找不到内部消息容器').not.toBeNull();
    expect(contentBox?.className).toContain('pb-6');
    expect(contentBox?.className).toContain('pt-3');
    expect(contentBox?.className).toContain('px-3');
  });

  it('hideHeader 与 borderless 模式：隐藏内置标题栏且消除小方盒边框（契约 2）', async () => {
    const root = createRoot(container);
    roots.push(root);

    await act(async () => {
      root.render(
        <RaceLane
          title="执行者"
          subtitle="DeepSeek · flash"
          sessionId="sess-builder"
          running={true}
          fill
          hideHeader
          borderless
        />,
      );
    });

    // 内置标题栏不渲染（无标题与副标题）
    expect(container.textContent).not.toContain('DeepSeek · flash');

    // 滚动容器不带嵌套边框和背景面板
    const scrollContainer = container.querySelector('.overflow-y-auto');
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer?.className).not.toContain('border-line');
    expect(scrollContainer?.className).not.toContain('bg-bg-panel');

    // 内部消息容器仍保持 pb-6 底部留白
    const contentBox = scrollContainer?.querySelector('.flex.min-w-0.flex-col');
    expect(contentBox?.className).toContain('pb-6');
    expect(contentBox?.className).toContain('px-0');
  });
});
