// @vitest-environment jsdom

import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import PermissionSheet from './PermissionSheet';

describe('PermissionSheet 容器 736px 同宽同轴对齐契约（对齐契约 80）', () => {
  it('模型提问卡展开时，内层容器必须携带 px-4，与 768px max-w-3xl 计算后收敛为 736px 与正文对齐', async () => {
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
    // 契约 80 同构：内层必须声明 px-4 将 768px 收敛为 736px 视觉切点
    expect(innerContainer?.className).toContain('px-4');

    await act(async () => root.unmount());
    host.remove();
  });

  it('收起状态只有待答横条 (pendingBar) 时，内层容器也必须携带 px-4 收敛为 736px', async () => {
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
    expect(innerContainer?.className).toContain('px-4');

    await act(async () => root.unmount());
    host.remove();
  });

  it('mission-card 宿主模式走紧凑同心圆角（px-1.5 + pb-1.5 + rounded-md + bg-bg-input + max-h-[256px]），展开与收起态均不套 736px 大列壳', async () => {
    const sessionId = 'test-session-permission-sheet-mission-card';
    const askMsg: UnifiedMessage = {
      id: 'ask-mc-1',
      kind: 'ask_user',
      createdAt: Date.now(),
      turnId: 1,
      requestId: 'req-ask-mc-1',
      question: '卡片内如何展示？',
      options: [
        { optionId: 'opt-1', name: '直接展开', kind: 'allow_once' },
        { optionId: 'opt-2', name: '取消', kind: 'reject_once' },
      ],
    };

    useChatStore.setState({
      sessions: [
        {
          id: sessionId,
          title: 'test-mc',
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
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<PermissionSheet sessionId={sessionId} hostMode="mission-card" />);
    });

    const sheet = host.querySelector<HTMLElement>('[data-permission-sheet="mission-card"]')!;
    expect(sheet).not.toBeNull();
    expect(sheet.className).toContain('px-1.5');
    expect(sheet.className).toContain('pb-1.5');
    expect(sheet.className).toContain('max-h-[256px]');
    expect(sheet.className).toContain('overflow-y-auto');
    expect(host.querySelector('.max-w-3xl')).toBeNull();
    const cardBox = sheet.querySelector<HTMLElement>('.sheet-in')!;
    expect(cardBox).not.toBeNull();
    expect(cardBox.className).toContain('rounded-md');
    expect(cardBox.className).toContain('bg-bg-input');

    // 收起为待批复条时同样保持 mission-card 同心几何
    await act(async () => {
      useChatStore.setState({
        snoozedDecisions: { [sessionId]: ['req-ask-mc-1'] },
      });
    });
    const snoozedSheet = host.querySelector<HTMLElement>('[data-permission-sheet="mission-card"]')!;
    expect(snoozedSheet).not.toBeNull();
    expect(host.querySelector('.max-w-3xl')).toBeNull();
    expect(snoozedSheet.querySelector('.rounded-md.bg-bg-input')).not.toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });
});
