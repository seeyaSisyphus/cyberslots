// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import SessionCard from './SessionCard';

const roots: Root[] = [];
const initialState = useChatStore.getState();

function mockMeta(id: string): SessionMeta {
  return {
    id,
    engine: 'kimi',
    title: '浏览器审批测试',
    createdAt: 1000,
    updatedAt: 2000,
    status: 'awaiting',
    cwd: '/ws',
    chatMode: 'work',
    modelId: 'kimi-k1.5',
    permissionMode: 'yolo',
    planMode: false,
    pinned: false,
  };
}

async function mountPendingCard(
  id: string,
  options: Extract<UnifiedMessage, { kind: 'permission' }>['options'],
): Promise<{ container: HTMLDivElement; buttons: HTMLButtonElement[] }> {
  const perm: UnifiedMessage = {
    kind: 'permission',
    id: `perm-${id}`,
    turnId: 1,
    requestId: `browser:${id}`,
    title: '[浏览器] 输入 #p (10 字符)',
    options,
    createdAt: 100,
  };
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    useChatStore.setState({
      ui: {
        [id]: {
          hydrated: true,
          messages: [perm],
          pendingRequest: perm,
        } as unknown as SessionUiState,
      },
    });
    root.render(<SessionCard meta={mockMeta(id)} column="inbox" selected={false} hydrate={false} />);
  });
  const pendingBox = container.querySelector('div.bg-warn\\/10')!;
  const buttons = Array.from(pendingBox.querySelectorAll('button'));
  return { container, buttons };
}

describe('SessionCard 待办审批按钮排序与配色层级', () => {
  beforeEach(() => {
    useChatStore.setState(initialState, true);
  });

  afterEach(() => {
    act(() => {
      while (roots.length > 0) roots.pop()?.unmount();
    });
    document.body.innerHTML = '';
  });

  it('4 项卡片：拒绝置末，主/域/全部/拒绝配色分层且无白底硬框，点击透传原 optionId', async () => {
    const answerSpy = vi.fn().mockResolvedValue(undefined);
    useChatStore.setState({ answerPermissionTo: answerSpy } as never);

    const { buttons } = await mountPendingCard('s-4', [
      { optionId: 'allow', name: '本次允许', kind: 'allow_once' },
      { optionId: 'allow_session', name: '本会话允许在 http://127.0.0.1:8941 输入敏感字段', kind: 'allow_always' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      { optionId: 'allow_session_all', name: '本会话允许全部', kind: 'allow_always' },
    ]);

    expect(buttons.map((b) => b.textContent)).toEqual([
      '本次允许',
      '本会话允许在 http://127.0.0.1:8941 输入敏感字段',
      '本会话允许全部',
      '拒绝',
    ]);
    expect(buttons[0]!.className).toContain('bg-accent');
    expect(buttons[0]!.className).toContain('text-white');
    expect(buttons[1]!.className).toContain('bg-accent/15');
    expect(buttons[1]!.className).toContain('text-ink');
    expect(buttons[2]!.className).toContain('bg-err/10');
    expect(buttons[2]!.className).toContain('text-err');
    expect(buttons[3]!.className).toContain('bg-ink/5');
    expect(buttons[3]!.className).not.toContain('bg-bg');
    expect(buttons[3]!.className).not.toContain('border-line');

    await act(async () => {
      buttons[2]!.click();
      buttons[3]!.click();
    });
    expect(answerSpy).toHaveBeenNthCalledWith(1, 's-4', 'browser:s-4', 'allow_session_all');
    expect(answerSpy).toHaveBeenNthCalledWith(2, 's-4', 'browser:s-4', 'reject');
  });

  it('3 项卡片（无 allow_session）：拒绝同样置末，不夹在两个允许按钮之间', async () => {
    const { buttons } = await mountPendingCard('s-3', [
      { optionId: 'allow', name: '本次允许', kind: 'allow_once' },
      { optionId: 'reject', name: '拒绝', kind: 'reject_once' },
      { optionId: 'allow_session_all', name: '本会话允许全部', kind: 'allow_always' },
    ]);
    expect(buttons.map((b) => b.textContent)).toEqual(['本次允许', '本会话允许全部', '拒绝']);
  });
});
