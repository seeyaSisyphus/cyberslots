/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { SessionCard } from './SessionCard';
import type { SessionSummary } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

const callSpy = vi.spyOn(client, 'call');

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 's-card-int',
    title: '测试中断卡行内恢复',
    engine: 'codex',
    status: 'idle',
    interrupted: { at: 777 },
    cwd: '/repo',
    updatedAt: Date.now(),
    chatMode: 'work',
    modelId: 'gpt-5',
    permissionMode: 'auto',
    planMode: false,
    pinned: false,
    ...overrides,
  } as SessionSummary;
}

describe('SessionCard 标题行内联继续按钮', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      activeSwipeId: null,
      sessions: [makeSession()],
      digests: {},
      races: [],
      dispatching: {},
      toast: null,
      refreshSessions: vi.fn().mockResolvedValue(undefined),
    });
    callSpy.mockReset();
    callSpy.mockResolvedValue({ accepted: true, messageId: 'm1' });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    vi.restoreAllMocks();
  });

  it('空闲+被重启打断时显示 role="button" 恢复按钮且静态零 spinner；点按不打开会话', async () => {
    const onOpen = vi.fn();
    act(() => root.render(<SessionCard session={makeSession()} onOpen={onOpen} depth={0} isBranch={false} />));

    const inlineResume = host.querySelector('span[role="button"][aria-label="继续处理"]') as HTMLElement | null;
    expect(inlineResume).not.toBeNull();
    // 静止态无 BrandSpinner
    expect(host.querySelector('svg[aria-label="loading"]')).toBeNull();

    await act(async () => {
      inlineResume?.click();
      await Promise.resolve();
    });
    expect(onOpen).not.toHaveBeenCalled();
    expect(callSpy).toHaveBeenCalledWith(
      'session.resumeInterrupted',
      expect.objectContaining({ sessionId: 's-card-int' }),
    );
  });

  it.each(['running', 'starting'] as const)('处于 %s 时隐藏标题行恢复按钮', (status) => {
    act(() =>
      root.render(<SessionCard session={makeSession({ status })} onOpen={vi.fn()} depth={0} isBranch={false} />),
    );
    expect(host.querySelector('span[role="button"][aria-label="继续处理"]')).toBeNull();
  });
});
