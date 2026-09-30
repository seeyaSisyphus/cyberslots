// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import PermissionSheet from './PermissionSheet';

describe('PermissionSheet 容器 720px 同宽同轴对齐契约（对齐契约 80）', () => {
  it('模型提问卡展开时，内层容器必须携带 px-6，与 768px max-w-3xl 计算后收敛为 720px 与正文对齐', async () => {
    const sessionId = 'test-session-permission-sheet-layout';
    const askMsg: UnifiedMessage = {
      id: 'ask-1',
      kind: 'ask_user',
      createdAt: Date.now(),
      turnId: 1,
      requestId: 'req-ask-1',
      question: '是否继续执行？',
      options: [
        { optionId: 'opt-1', name: '继续', kind: 'allow_once' },
        { optionId: 'opt-2', name: '取消', kind: 'reject_once' },
      ],
    };

    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test',
          cwd: 'D:\\test',
          chatMode: 'work',
          engine: 'claude',
          status: 'awaiting',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
      ui: {
        [sessionId]: {
          messages: [askMsg],
          models: { current: 'claude', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
      snoozedDecisions: {},
    });
    const host = document.createElement('div');
    const root = createRoot(host);

    await act(async () => {
      root.render(<PermissionSheet sessionId={sessionId} />);
    });

    // 查找到包含卡片的内层容器（mx-auto max-w-3xl）
    const innerContainer = host.querySelector('.max-w-3xl');
    expect(innerContainer).not.toBeNull();
    // 契约 80 同构：内层必须声明 px-6 将 768px 收敛为 720px，消除突出的 48px 错位
    expect(innerContainer?.className).toContain('px-6');

    await act(async () => root.unmount());
    host.remove();
  });

  it('收起状态只有待答横条 (pendingBar) 时，内层容器也必须携带 px-6 收敛为 720px', async () => {
    const sessionId = 'test-session-permission-sheet-snoozed-layout';
    const askMsg: UnifiedMessage = {
      id: 'ask-2',
      kind: 'ask_user',
      createdAt: Date.now(),
      turnId: 1,
      requestId: 'req-ask-2',
      question: '选择执行模式',
      options: [
        { optionId: 'opt-1', name: '模式A', kind: 'allow_once' },
      ],
    };

    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test',
          cwd: 'D:\\test',
          chatMode: 'work',
          engine: 'claude',
          status: 'awaiting',
          createdAt: Date.now(),
          updatedAt: Date.now(),
        } as unknown as SessionMeta,
      ],
      ui: {
        [sessionId]: {
          messages: [askMsg],
          models: { current: 'claude', available: [] },
          modes: { current: 'default', available: ['default'], planMode: false },
          commands: [],
        },
      },
      // 标记为 snoozed（收起到待答横条状态）
      snoozedDecisions: {
        [sessionId]: ['req-ask-2'],
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<PermissionSheet sessionId={sessionId} />);
    });

    const innerContainer = host.querySelector('.max-w-3xl');
    expect(innerContainer).not.toBeNull();
    expect(innerContainer?.className).toContain('px-6');

    await act(async () => root.unmount());
    host.remove();
  });
});
