import { EventEmitter } from 'node:events';

import { describe, expect, it } from 'vitest';

import { RuntimeWireRecorder } from './recorder';
import { extractWireSessionId, routeWireFrameBySession } from './sessionRoute';
import { attachDshWireTap } from '../dsh/DshServerHost';

function recorder(sessionId: string): RuntimeWireRecorder {
  const rec = new RuntimeWireRecorder({ engine: 'dsh', maxFrames: 20, now: () => 0 });
  // 采集器的键由调用方（SessionManager 台账）持有；这里只关心帧落进哪一个。
  rec.record('ws', 'in', { boot: sessionId });
  return rec;
}

describe('extractWireSessionId', () => {
  it('从 dsh 事件瀑布帧的深层 args 里挖出 sessionId', () => {
    const frame = {
      type: 'item',
      streamId: 'events',
      value: { type: 'emit', event: 'api-session/added', args: [{ sessionId: 'wire-abc', cwd: '/tmp' }] },
    };
    expect(extractWireSessionId(frame)).toBe('wire-abc');
  });

  it('兼容 session_id 蛇形键；空串不算', () => {
    expect(extractWireSessionId({ payload: { session_id: 's-1' } })).toBe('s-1');
    expect(extractWireSessionId({ payload: { session_id: '' } })).toBeUndefined();
  });

  it('挖不到返回 undefined；深度有界防环', () => {
    expect(extractWireSessionId({ type: 'ready' })).toBeUndefined();
    const deep: Record<string, unknown> = {};
    let node = deep;
    for (let i = 0; i < 12; i += 1) {
      const next: Record<string, unknown> = {};
      node.child = next;
      node = next;
    }
    node.sessionId = 'too-deep';
    expect(extractWireSessionId(deep)).toBeUndefined();
    // 同一帧里浅层有 id 时仍能挖到（深度上限只挡“太深”的噪声，不挡正常帧）。
    expect(extractWireSessionId({ ...deep, sessionId: 'shallow' })).toBe('shallow');
  });
});

describe('routeWireFrameBySession', () => {
  it('按 sessionId 投递到对应采集器（两会话并发不串帧）', () => {
    const a = recorder('a');
    const b = recorder('b');
    const recorders = new Map([
      ['a', a],
      ['b', b],
    ]);
    const beforeA = a.size;
    const beforeB = b.size;

    expect(routeWireFrameBySession(recorders, 'in', { value: { args: [{ sessionId: 'a' }] } })).toBe(true);
    expect(routeWireFrameBySession(recorders, 'in', { value: { args: [{ sessionId: 'b' }] } })).toBe(true);

    expect(a.size).toBe(beforeA + 1);
    expect(b.size).toBe(beforeB + 1);
    expect(a.snapshot().at(-1)!.payload.value).toEqual({ args: [{ sessionId: 'a' }] });
    expect(b.snapshot().at(-1)!.payload.value).toEqual({ args: [{ sessionId: 'b' }] });
  });

  it('没有 sessionId / 没有该会话采集器 → 丢弃（绝不塞进别的会话）', () => {
    const a = recorder('a');
    const recorders = new Map([['a', a]]);
    const before = a.size;

    expect(routeWireFrameBySession(recorders, 'in', { type: 'ready' })).toBe(false);
    expect(routeWireFrameBySession(recorders, 'in', { value: { args: [{ sessionId: 'ghost' }] } })).toBe(false);
    expect(routeWireFrameBySession(recorders, 'out', null)).toBe(false);
    expect(a.size).toBe(before);
  });

  it('非对象帧不算（数组/标量不进缓冲）', () => {
    const recorders = new Map([['a', recorder('a')]]);
    expect(routeWireFrameBySession(recorders, 'in', [1, 2])).toBe(false);
  });
});

describe('attachDshWireTap', () => {
  class FakeSocket extends EventEmitter {
    readonly sent: string[] = [];
    send(data: unknown): void {
      this.sent.push(String(data));
    }
  }

  it('出入站都记（已 parse 的对象），原 send 与其它监听器行为不变', () => {
    const socket = new FakeSocket();
    const out: unknown[] = [];
    const inbound: unknown[] = [];
    attachDshWireTap(socket, { onOutbound: (f) => out.push(f), onInbound: (f) => inbound.push(f) });

    const delivered: unknown[] = [];
    socket.on('message', (data: unknown) => delivered.push(data));

    socket.send(JSON.stringify({ type: 'open', streamId: '$events' }));
    socket.emit('message', Buffer.from(JSON.stringify({ type: 'item', value: { args: [{ sessionId: 's1' }] } })));

    expect(socket.sent).toHaveLength(1);
    expect(delivered).toHaveLength(1);
    expect(out).toEqual([{ type: 'open', streamId: '$events' }]);
    expect(inbound).toEqual([{ type: 'item', value: { args: [{ sessionId: 's1' }] } }]);
  });

  it('坏帧/抛错的 tap 不影响收发', () => {
    const socket = new FakeSocket();
    attachDshWireTap(socket, {
      onOutbound: () => {
        throw new Error('tap exploded');
      },
    });
    expect(() => socket.send(JSON.stringify({ type: 'x' }))).not.toThrow();
    expect(() => socket.emit('message', 'not json')).not.toThrow();
    expect(socket.sent).toHaveLength(1);
  });
});
