import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RpcClient } from '../rpc/client';
import type { RemoteMessage } from '../rpc/protocol';
import {
  acquireLaneSub,
  bumpRaceWindowEpoch,
  isLaneSubActive,
  isRaceTailInFlight,
  loadRaceMessagesAction,
  releaseLaneSub,
  type RaceMessageSliceState,
} from './raceMessageWindow';

function makeState(): {
  state: RaceMessageSliceState;
  get: () => RaceMessageSliceState;
  set: (
    partial:
      | Partial<RaceMessageSliceState>
      | ((s: RaceMessageSliceState) => Partial<RaceMessageSliceState> | RaceMessageSliceState),
  ) => void;
} {
  let state: RaceMessageSliceState = {
    races: [
      {
        id: 'r1',
        parentSessionId: 'p1',
        prompt: 'task',
        stage: 'planning',
        roles: { racerA: { engine: 'kimi', modelId: 'k2' } },
        sessions: { racerA: 'sess-race-a' },
        createdAt: 1,
        updatedAt: 2,
      } as unknown as RaceMessageSliceState['races'][number],
    ],
    raceMessages: {},
    raceMessageWindows: {},
    streamBySession: {},
    thinkingBySession: {},
  };
  const get = () => state;
  const set = (
    partial:
      | Partial<RaceMessageSliceState>
      | ((s: RaceMessageSliceState) => Partial<RaceMessageSliceState> | RaceMessageSliceState),
  ) => {
    const patch = typeof partial === 'function' ? partial(state) : partial;
    state = { ...state, ...patch };
  };
  return { get state() { return state; }, get, set };
}

const textMsg = (id: string, text: string): RemoteMessage => ({
  kind: 'text',
  id,
  turnId: 1,
  text,
  streaming: true,
  createdAt: 1000,
});

describe('raceMessageWindow · 乱序防护与活跃流基线种子化', () => {
  beforeEach(() => {
    bumpRaceWindowEpoch();
  });

  it('迟到的旧 race.messages 响应不得覆盖更新请求已落地的快照', async () => {
    const slow = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    const fast = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    let n = 0;
    const fakeClient = {
      call: vi.fn(() => {
        n += 1;
        return n === 1 ? slow.promise : fast.promise;
      }),
    } as unknown as RpcClient;

    const store = makeState();
    const p1 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(true);

    const p2 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    fast.resolve({ total: 2, items: [textMsg('m1', '旧'), textMsg('m2', '最新段落')] });
    await p2;
    expect(store.get().raceMessages['r1:racerA']?.map((m) => m.id)).toEqual(['m1', 'm2']);

    // 旧慢响应晚到：必须被丢弃，不能把 ['m1', 'm2'] 回滚成 ['m1']
    slow.resolve({ total: 1, items: [textMsg('m1', '旧')] });
    await p1;
    expect(store.get().raceMessages['r1:racerA']?.map((m) => m.id)).toEqual(['m1', 'm2']);
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(false);
  });

  it('race.messages 返回的活跃 stream / thinking 快照自动种子化到 store', async () => {
    const fakeClient = {
      call: vi.fn(async () => ({
        total: 1,
        items: [textMsg('m1', '已写')],
        stream: { turnId: 1, text: '已写更多' },
        thinking: { turnId: 1, text: '推理中' },
      })),
    } as unknown as RpcClient;

    const store = makeState();
    const ok = await loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(ok).toBe(true);
    expect(store.get().streamBySession?.['sess-race-a']).toEqual({ turnId: 1, text: '已写更多', floor: 4 });
    expect(store.get().thinkingBySession?.['sess-race-a']).toEqual({ turnId: 1, text: '推理中', floor: 3 });
  });

  it('已被更新请求取代的旧失败不返回 false，且 epoch 递增后旧请求收尾不破坏新代次在途计数', async () => {
    const p1Res = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    const p2Res = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    let n = 0;
    const fakeClient = {
      call: vi.fn(() => {
        n += 1;
        return n === 1 ? p1Res.promise : p2Res.promise;
      }),
    } as unknown as RpcClient;

    const store = makeState();
    const p1 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    const p2 = loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    p1Res.reject(new Error('timeout'));
    expect(await p1).toBe(true); // superseded，不向 UI 闪报错
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(true);

    p2Res.resolve({ total: 1, items: [textMsg('m2', 'ok')] });
    expect(await p2).toBe(true);
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(false);

    // 跨 epoch 保护：断连重置后发起新请求，旧代次延迟结束不得把新代次的 inFlight 减掉
    const oldRes = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    const newRes = Promise.withResolvers<{ total: number; items: RemoteMessage[] }>();
    n = 0;
    const fakeClient2 = {
      call: vi.fn(() => {
        n += 1;
        return n === 1 ? oldRes.promise : newRes.promise;
      }),
    } as unknown as RpcClient;

    const oldReq = loadRaceMessagesAction(fakeClient2, store.set, store.get, 'r1', 'racerA');
    bumpRaceWindowEpoch();
    const newReq = loadRaceMessagesAction(fakeClient2, store.set, store.get, 'r1', 'racerA');
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(true);

    oldRes.reject(new Error('stale'));
    expect(await oldReq).toBe(false);
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(true);

    newRes.resolve({ total: 1, items: [textMsg('m3', 'fresh')] });
    expect(await newReq).toBe(true);
    expect(isRaceTailInFlight('r1', 'racerA')).toBe(false);
  });

  it('race.messages 不再带 thinking 快照且消息已进入工具/正文时，自动收口陈旧 thinkingBySession', async () => {
    const toolMsg: RemoteMessage = {
      kind: 'tool_call',
      id: 'k1',
      turnId: 1,
      title: 'Bash',
      toolKind: 'execute',
      status: 'in_progress',
      createdAt: 1001,
    };
    const fakeClient = {
      call: vi.fn(async () => ({
        total: 1,
        items: [toolMsg],
      })),
    } as unknown as RpcClient;

    const store = makeState();
    store.set({ thinkingBySession: { 'sess-race-a': { turnId: 1, text: '先前思考' } } });
    await loadRaceMessagesAction(fakeClient, store.set, store.get, 'r1', 'racerA');
    expect(store.get().thinkingBySession?.['sess-race-a']).toEqual({ turnId: 1, text: '先前思考', ended: true });
  });

  it('activeLaneSubs 引用计数正确维护快关快开与 epoch 清理', () => {
    expect(isLaneSubActive('s1')).toBe(false);
    expect(acquireLaneSub('s1')).toBe(1);
    expect(acquireLaneSub('s1')).toBe(2);
    expect(isLaneSubActive('s1')).toBe(true);
    expect(releaseLaneSub('s1')).toBe(false);
    expect(isLaneSubActive('s1')).toBe(true);
    expect(releaseLaneSub('s1')).toBe(true);
    expect(isLaneSubActive('s1')).toBe(false);

    acquireLaneSub('s2');
    bumpRaceWindowEpoch();
    expect(isLaneSubActive('s2')).toBe(false);
  });
});
