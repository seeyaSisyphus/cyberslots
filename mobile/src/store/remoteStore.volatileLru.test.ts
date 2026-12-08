// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import {
  pruneMobileVolatileSessions,
  resetMobileVolatileLruForTest,
  useRemoteStore,
} from './remoteStore';

type VolatileState = Parameters<typeof pruneMobileVolatileSessions>[0];

function stateFor(ids: string[]): VolatileState {
  return {
    digests: Object.fromEntries(ids.map((id) => [id, {} as never])),
    runtimeBySession: Object.fromEntries(ids.map((id) => [id, {} as never])),
    streamBySession: Object.fromEntries(ids.map((id) => [id, { turnId: 1, text: '', ended: true }])),
    thinkingBySession: Object.fromEntries(ids.map((id) => [id, { turnId: 1, text: '', ended: true }])),
    metaBySession: Object.fromEntries(ids.map((id) => [id, {} as never])),
    taskProgressByKey: Object.fromEntries(ids.map((id) => [`${id}\0m1`, {} as never])),
    dispatching: {},
    sessions: ids.map((id) => ({ id, status: 'idle' } as never)),
  };
}

afterEach(() => {
  resetMobileVolatileLruForTest();
  location.hash = '';
  useRemoteStore.setState({
    digests: {},
    runtimeBySession: {},
    streamBySession: {},
    thinkingBySession: {},
    metaBySession: {},
    taskProgressByKey: {},
    sessions: [],
  });
});

describe('mobile volatile session LRU', () => {
  it('evicts oldest idle sessions across all projections without clearing active or streaming sessions', () => {
    const ids = ['s0', 's1', 's2', 's3', 's4'];
    const state = stateFor(ids);
    state.streamBySession.s3 = { turnId: 1, text: 'live', ended: false };
    const touched = new Map(ids.map((id, index) => [id, index + 1]));
    const patch = pruneMobileVolatileSessions(state, 's4', touched, 3);

    expect(patch.digests).toBeUndefined();
    for (const removed of ['s0', 's1']) {
      expect(patch.runtimeBySession?.[removed]).toBeUndefined();
      expect(patch.streamBySession?.[removed]).toBeUndefined();
      expect(patch.thinkingBySession?.[removed]).toBeUndefined();
      expect(patch.metaBySession?.[removed]).toBeUndefined();
      expect(patch.taskProgressByKey?.[`${removed}\0m1`]).toBeUndefined();
    }
    expect(patch.streamBySession?.s2).toBeDefined();
    expect(patch.streamBySession?.s3?.text).toBe('live');
    expect(patch.runtimeBySession?.s4).toBeDefined();
    expect(touched.has('s0')).toBe(false);
    expect(touched.has('s1')).toBe(false);
  });

  it('keeps every projection when the session union is within budget', () => {
    const patch = pruneMobileVolatileSessions(stateFor(['s0', 's1']), 's1', new Map(), 2);
    expect(patch).toEqual({});
  });

  it('prunes through the real store subscription when writes exceed the default budget', () => {
    const ids = Array.from({ length: 34 }, (_, index) => `s${index}`);
    const fixture = stateFor(ids);
    fixture.streamBySession.s3 = { turnId: 1, text: 'live', ended: false };
    location.hash = '#session/s33';
    useRemoteStore.setState(fixture as never);
    const state = useRemoteStore.getState();
    expect(Object.keys(state.runtimeBySession).length).toBeLessThanOrEqual(32);
    expect(state.runtimeBySession.s33).toBeDefined();
    expect(state.runtimeBySession.s0).toBeUndefined();
    expect(state.runtimeBySession.s1).toBeUndefined();
    expect(state.digests.s0).toBeDefined();
    expect(state.digests.s1).toBeDefined();
    expect(state.streamBySession.s0).toBeUndefined();
    expect(state.streamBySession.s3?.text).toBe('live');
    expect(state.taskProgressByKey['s0\0m1']).toBeUndefined();
    expect(state.taskProgressByKey['s3\0m1']).toBeDefined();
  });

  it('keeps the newest digest cards instead of evicting them on every refresh', () => {
    const ids = Array.from({ length: 40 }, (_, index) => `s${index}`);
    const fixture = stateFor(ids);
    fixture.sessions = ids.map((id, index) => ({ id, status: 'idle', updatedAt: index + 1 } as never));
    useRemoteStore.setState(fixture as never);
    const state = useRemoteStore.getState();
    for (const id of ids.slice(-8)) expect(state.digests[id]).toBeDefined();
    expect(state.digests.s0).toBeDefined();
  });

  it('does not evict digests below their independent budget and clones only affected tables', () => {
    const state = stateFor(['s0', 's1', 's2', 's3']);
    const patch = pruneMobileVolatileSessions(state, null, new Map([['s0', 1], ['s1', 2], ['s2', 3], ['s3', 4]]), 2, 256);
    expect(patch.digests).toBeUndefined();
    expect(patch.runtimeBySession?.s0).toBeUndefined();
    expect(patch.runtimeBySession?.s1).toBeUndefined();

    const digestOnly = pruneMobileVolatileSessions(state, null, new Map([['s0', 1], ['s1', 2], ['s2', 3], ['s3', 4]]), 32, 2);
    expect(digestOnly.digests?.s0).toBeUndefined();
    expect(digestOnly.digests?.s1).toBeUndefined();
    expect(digestOnly.digests?.s2).toBeDefined();
  });

  it('does not overwrite a recent route touch with an old first-seen session timestamp', () => {
    const state = stateFor(['old-a', 'old-b', 'recent']);
    state.sessions = state.sessions.map((session) => ({ ...session, updatedAt: 1 }));
    const patch = pruneMobileVolatileSessions(state, null, new Map([['recent', Date.now()]]), 2);
    expect(patch.runtimeBySession?.recent).toBeDefined();
    expect(patch.runtimeBySession?.['old-a']).toBeUndefined();
  });

  it('clears prior-host access timestamps on unpair so first-seen sessions are not evicted as stale', () => {
    location.hash = '#session/shared';
    useRemoteStore.setState(stateFor(['shared']) as never);
    useRemoteStore.getState().unpair();

    const ids = [...Array.from({ length: 32 }, (_, index) => `s${index}`), 'shared'];
    const fixture = stateFor(ids);
    fixture.sessions = ids.map((id) => ({ id, status: 'idle', updatedAt: Date.now() + 1000 } as never));
    location.hash = '#session/s31';
    useRemoteStore.setState(fixture as never);
    expect(useRemoteStore.getState().runtimeBySession.shared).toBeDefined();
  });

  it('skips the internal prune setState entirely for unrelated updates and empty results', () => {
    useRemoteStore.setState(stateFor(['s0']) as never);
    let notifications = 0;
    const unsubscribe = useRemoteStore.subscribe(() => { notifications += 1; });
    useRemoteStore.setState({ toast: { message: 'unrelated' } });
    expect(notifications).toBe(1);
    useRemoteStore.setState({ dispatching: {} });
    expect(notifications).toBe(2);
    unsubscribe();
  });
});
