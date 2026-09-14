/**
 * @vitest-environment jsdom
 *
 * 手机端用户消息 sentAsGoal 位置与内容测试：
 * 验证 sentAsGoal 位于消息气泡底下（与桌面端同构），包含 Target 图标与国际化文案，
 * 且未设置 sentAsGoal 时不渲染。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it } from 'vitest';

import { MessageBubble } from './MessageBubble';
import { useI18nStore } from '../i18n';
import type { RemoteMessage } from '../rpc/protocol';

describe('MessageBubble sentAsGoal 位置与渲染测试', () => {
  it('sentAsGoal: true 时在消息气泡底下渲染 Target 图标与已作为 Goal 发送', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const goalMsg: RemoteMessage = {
      kind: 'user',
      id: 'msg-goal-1',
      turnId: 1,
      text: '测试目标模式提交',
      createdAt: Date.now(),
      sentAsGoal: true,
    };

    await act(async () => {
      root.render(<MessageBubble msg={goalMsg} />);
    });

    // 查找包含正文的气泡卡片
    const bubble = Array.from(host.querySelectorAll('div')).find(
      (el) => el.textContent?.includes('测试目标模式提交') && el.style.background === 'var(--bg-hover)',
    );
    expect(bubble).toBeTruthy();

    // 气泡内部不包含 sentAsGoal 文案
    expect(bubble?.textContent).not.toContain('已作为 Goal 发送');
    expect(bubble?.textContent).not.toContain('Sent as goal');

    // sentAsGoal 指示条位于气泡下方（气泡兄弟节点）
    const indicator = host.querySelector('.text-ink-faint') as HTMLElement;
    expect(indicator).toBeTruthy();
    expect(indicator.textContent).toContain('已作为 Goal 发送');
    expect(indicator.className).toContain('mt-1');
    expect(indicator.className).toContain('justify-end');

    // 包含 Target 图标（lucide-target svg）
    const icon = indicator.querySelector('svg');
    expect(icon).toBeTruthy();
    await act(async () => {
      useI18nStore.setState({ locale: 'en' });
    });
    expect(indicator.textContent).toContain('Sent as goal');

    root.unmount();
    host.remove();
  });

  it('sentAsGoal 为 undefined 或 false 时不渲染指示条', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const normalMsg: RemoteMessage = {
      kind: 'user',
      id: 'msg-normal-1',
      turnId: 1,
      text: '普通提问消息',
      createdAt: Date.now(),
    };

    await act(async () => {
      root.render(<MessageBubble msg={normalMsg} />);
    });

    expect(host.textContent).not.toContain('已作为 Goal 发送');
    expect(host.textContent).not.toContain('Sent as goal');
    expect(host.querySelector('.lucide-target')).toBeNull();

    root.unmount();
    host.remove();
  });
});
