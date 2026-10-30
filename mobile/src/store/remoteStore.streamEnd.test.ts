/**
 * @vitest-environment jsdom
 *
 * 回合收尾流式交接回归（「正文消失回工具页 → 完整结尾再出现」修复）：
 * - session.turnEnded / session.updated(idle) 不再删除 stream 条目，只标 ended；
 * - dispatching 照旧清除（忙碌态不自愈回退）；
 * - invalidate 计数照常递增（三段式 refetch 触发源不变）；
 * - 新回合流式按 turnId 换代清理旧条目。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { useRemoteStore } from './remoteStore';

const handle = (method: string, params: Record<string, unknown>): void =>
  useRemoteStore.getState().handleEvent(method, params);

describe('remoteStore 回合收尾流式交接', () => {
  beforeEach(() => {
    useRemoteStore.setState({
      sessions: [],
      streamBySession: {},
      dispatching: {},
      messagesInvalidated: {},
    });
  });

  it('turnEnded 保留 stream 条目并标 ended（不删除），dispatching 清除，invalidate 递增', () => {
    handle('session.dispatching', { sessionId: 's1', active: true });
    handle('session.stream', { sessionId: 's1', turnId: 1, append: '最终正文' });
    handle('session.turnEnded', { sessionId: 's1', turnId: 1 });

    const st = useRemoteStore.getState();
    expect(st.streamBySession.s1).toEqual({ turnId: 1, text: '最终正文', ended: true });
    expect(st.dispatching.s1).toBeUndefined();
    expect(st.messagesInvalidated.s1).toBe(1);
  });

  it('session.updated 回到 idle 同样只标 ended（自愈语义不退化）', () => {
    handle('session.stream', { sessionId: 's1', turnId: 1, append: '被打断的正文' });
    handle('session.updated', { id: 's1', status: 'idle', title: 't', updatedAt: 1 });

    const st = useRemoteStore.getState();
    expect(st.streamBySession.s1).toEqual({ turnId: 1, text: '被打断的正文', ended: true });
  });

  it('无 stream 条目时 turnEnded/updated 不产生条目', () => {
    handle('session.turnEnded', { sessionId: 's1', turnId: 1 });
    handle('session.updated', { id: 's1', status: 'idle', title: 't', updatedAt: 1 });
    expect(useRemoteStore.getState().streamBySession.s1).toBeUndefined();
  });

  it('新回合流式按 turnId 换代（旧 ended 条目不残留）', () => {
    handle('session.stream', { sessionId: 's1', turnId: 1, append: '旧回合' });
    handle('session.turnEnded', { sessionId: 's1', turnId: 1 });
    handle('session.stream', { sessionId: 's1', turnId: 2, append: '新回合' });

    expect(useRemoteStore.getState().streamBySession.s1).toEqual({ turnId: 2, text: '新回合' });
  });

  it('普通 invalidate 保留 ended stream，undo invalidate 只清目标会话', () => {
    handle('session.stream', { sessionId: 's1', turnId: 1, append: '待回退的回答' });
    handle('session.stream', { sessionId: 's2', turnId: 1, append: '另一会话的回答' });
    handle('session.turnEnded', { sessionId: 's1', turnId: 1 });
    handle('session.turnEnded', { sessionId: 's2', turnId: 1 });

    handle('session.invalidate', { sessionId: 's1' });
    expect(useRemoteStore.getState().streamBySession.s1).toEqual({ turnId: 1, text: '待回退的回答', ended: true });

    handle('session.invalidate', { sessionId: 's1', reason: 'undo' });
    const st = useRemoteStore.getState();
    expect(st.streamBySession.s1).toBeUndefined();
    expect(st.streamBySession.s2).toEqual({ turnId: 1, text: '另一会话的回答', ended: true });
    expect(st.messagesInvalidated.s1).toBe(3);
  });
});
