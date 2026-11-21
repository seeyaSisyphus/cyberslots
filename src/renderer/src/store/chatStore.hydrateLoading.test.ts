// @vitest-environment jsdom
/**
 * 回归验证：会话历史水合的状态机守卫。
 * - 并发非 force 调用复用同一在途 IPC，不重复拉取；
 * - force 重试可覆盖未决请求并拒绝迟到旧响应回写；
 * - 会话已删除时丢弃迟到返回；
 * - IPC 失败时不误标 hydrated: true，而是记录 hydrateError 并在重试成功后清除恢复。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore } from './chatStore';

function deferred<T>() {
  let resolve!: (val: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const makeMeta = (id: string, status: SessionMeta['status'] = 'idle'): SessionMeta => ({
  id,
  engine: 'dsh',
  title: id,
  cwd: '/tmp/test',
  chatMode: 'work',
  modelId: 'm',
  permissionMode: 'default',
  planMode: false,
  status,
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const userMsg = (id: string, text: string): UnifiedMessage => ({
  kind: 'user',
  id,
  turnId: 1,
  text,
  createdAt: 1,
});

describe('chatStore hydrateSession loading & recovery state', () => {
  beforeEach(() => {
    useChatStore.setState({
      sessions: [],
      ui: {},
      activeSessionId: null,
      settings: { language: 'zh' } as never,
      efforts: {},
      queues: {},
      sending: {},
      dispatching: {},
      cancelling: {},
      undoing: {},
      drafts: {},
      draftAttachments: {},
    });
  });

  it('deduplicates concurrent non-force calls while sessionMessagesGet is in flight', async () => {
    const sid = 's-dedup';
    const d = deferred<UnifiedMessage[]>();
    const sessionMessagesGet = vi.fn().mockReturnValue(d.promise);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessagesGet,
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
    };
    useChatStore.setState({ sessions: [makeMeta(sid)] });

    useChatStore.getState().hydrateSession(sid);
    useChatStore.getState().hydrateSession(sid);

    expect(sessionMessagesGet).toHaveBeenCalledTimes(1);
    expect(useChatStore.getState().ui[sid]?.hydrated).toBeFalsy();

    d.resolve([userMsg('m1', 'hello')]);
    await vi.waitFor(() => {
      expect(useChatStore.getState().ui[sid]?.hydrated).toBe(true);
    });
    expect(useChatStore.getState().ui[sid]?.messages).toHaveLength(1);
  });

  it('ignores stale earlier response when superseded by force: true', async () => {
    const sid = 's-force-seq';
    const slowOld = deferred<UnifiedMessage[]>();
    const fastNew = deferred<UnifiedMessage[]>();
    const sessionMessagesGet = vi
      .fn()
      .mockReturnValueOnce(slowOld.promise)
      .mockReturnValueOnce(fastNew.promise);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessagesGet,
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
    };
    useChatStore.setState({ sessions: [makeMeta(sid)] });

    useChatStore.getState().hydrateSession(sid);
    useChatStore.getState().hydrateSession(sid, { force: true });
    expect(sessionMessagesGet).toHaveBeenCalledTimes(2);

    fastNew.resolve([userMsg('m-new', 'fresh history')]);
    await vi.waitFor(() => {
      expect(useChatStore.getState().ui[sid]?.hydrated).toBe(true);
    });
    expect(useChatStore.getState().ui[sid]?.messages.map((m) => m.id)).toEqual(['m-new']);

    // Stale first response arrives later — must NOT clobber newer hydrated state.
    slowOld.resolve([userMsg('m-stale', 'stale history')]);
    await Promise.resolve();
    await Promise.resolve();
    expect(useChatStore.getState().ui[sid]?.messages.map((m) => m.id)).toEqual(['m-new']);
  });

  it('discards late resolution if the session was removed before completion', async () => {
    const sid = 's-deleted';
    const d = deferred<UnifiedMessage[]>();
    const sessionMessagesGet = vi.fn().mockReturnValue(d.promise);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessagesGet,
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
    };
    useChatStore.setState({ sessions: [makeMeta(sid)] });

    useChatStore.getState().hydrateSession(sid);
    useChatStore.setState({ sessions: [], ui: {} });

    d.resolve([userMsg('m-ghost', 'ghost')]);
    await Promise.resolve();
    await Promise.resolve();
    expect(useChatStore.getState().ui[sid]).toBeUndefined();
  });

  it('records hydrateError without marking hydrated on failure and clears it on retry', async () => {
    const sid = 's-error';
    const failDeferred = deferred<UnifiedMessage[]>();
    const okDeferred = deferred<UnifiedMessage[]>();
    const sessionMessagesGet = vi
      .fn()
      .mockReturnValueOnce(failDeferred.promise)
      .mockReturnValueOnce(okDeferred.promise);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      sessionMessagesGet,
      sessionShadowRefusal: vi.fn().mockResolvedValue(null),
    };
    useChatStore.setState({ sessions: [makeMeta(sid)] });

    useChatStore.getState().hydrateSession(sid);
    failDeferred.reject(new Error('disk read error'));

    await vi.waitFor(() => {
      expect(useChatStore.getState().ui[sid]?.hydrateError).toContain('disk read error');
    });
    expect(useChatStore.getState().ui[sid]?.hydrated).toBeFalsy();

    // Retry (even without force) must clear hydrateError immediately and recover on resolution.
    useChatStore.getState().hydrateSession(sid);
    expect(useChatStore.getState().ui[sid]?.hydrateError).toBeUndefined();
    expect(sessionMessagesGet).toHaveBeenCalledTimes(2);

    okDeferred.resolve([userMsg('m-ok', 'recovered')]);
    await vi.waitFor(() => {
      expect(useChatStore.getState().ui[sid]?.hydrated).toBe(true);
    });
    expect(useChatStore.getState().ui[sid]?.hydrateError).toBeUndefined();
    expect(useChatStore.getState().ui[sid]?.messages.map((m) => m.id)).toEqual(['m-ok']);
  });
});
