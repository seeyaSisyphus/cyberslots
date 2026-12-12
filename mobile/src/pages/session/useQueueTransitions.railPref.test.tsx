// @vitest-environment jsdom
/**
 * useQueueTransitions · 队列行条展开偏好（用户可见回归）：
 * - 默认展开；
 * - 用户手动收起后，同一会话新增入队不得自动重开；
 * - A/B 会话各自记忆；重挂载保持用户选择。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { resetMobileInteractionStateForTest } from '../../store/interactionStateStore';
import type { QueuedMessage } from '../../store/remoteStore';
import { useSessionSharedRefs } from './sessionSharedRefs';
import { useQueueTransitions, type UseQueueTransitionsResult } from './useQueueTransitions';

let host: HTMLDivElement;
let root: Root;
let latest: UseQueueTransitionsResult | null = null;


function Probe({ sessionId, queue }: { sessionId: string; queue: QueuedMessage[] }): null {
  const refs = useSessionSharedRefs(sessionId);
  latest = useQueueTransitions({
    sessionId,
    queue,
    consumedQueuedList: undefined,
    dismissConsumedQueued: () => undefined,
    setPending: () => undefined,
    refs,
    syncState: 'idle',
  });
  return null;
}

function render(sessionId: string, queue: QueuedMessage[]): void {
  act(() => root.render(<Probe sessionId={sessionId} queue={queue} />));
}

beforeEach(() => {
  resetMobileInteractionStateForTest();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  latest = null;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  resetMobileInteractionStateForTest();
});

describe('useQueueTransitions · queue rail 展开偏好', () => {
  it('默认展开；手动收起后新增入队不重开，A/B 会话各自记忆且重挂载保持', () => {
    const a: QueuedMessage[] = [];
    render('session-a', a);
    expect(latest?.queueExpanded).toBe(true);

    act(() => latest?.setQueueExpanded(false));
    expect(latest?.queueExpanded).toBe(false);

    // 收起后同一会话新增（含 0 → N）仍保持收起。
    render('session-a', [{ id: 'q1', text: 'q1', createdAt: 1 }]);
    expect(latest?.queueExpanded).toBe(false);
    render('session-a', [{ id: 'q1', text: 'q1', createdAt: 1 }, { id: 'q2', text: 'q2', createdAt: 1 }]);
    expect(latest?.queueExpanded).toBe(false);

    // B 会话未手动操作 → 走默认展开，不受 A 的收起影响。
    render('session-b', [{ id: 'b1', text: 'b1', createdAt: 1 }]);
    expect(latest?.queueExpanded).toBe(true);

    // 回到 A 仍是用户收起的态。
    render('session-a', [{ id: 'q1', text: 'q1', createdAt: 1 }, { id: 'q2', text: 'q2', createdAt: 1 }]);
    expect(latest?.queueExpanded).toBe(false);

    // 重挂载同样保持。
    act(() => root.unmount());
    root = createRoot(host);
    render('session-a', [{ id: 'q1', text: 'q1', createdAt: 1 }]);
    expect(latest?.queueExpanded).toBe(false);

    // B 重挂载同样保持默认展开。
    act(() => root.unmount());
    root = createRoot(host);
    render('session-b', []);
    expect(latest?.queueExpanded).toBe(true);
  });
});
