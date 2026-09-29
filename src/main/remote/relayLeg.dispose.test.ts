/**
 * RelayLeg.dispose —— 拆除期不得让 ws 的握手中止错误逃逸成 uncaught。
 *
 * 线上实证（2026-09-23 23:18:23 / 23:36:41 两次 app.error「uncaught exception」，
 * 栈顶就是 RelayLeg.dispose → ws.close）：socket 仍在 CONNECTING 时 `close()` 走
 * `abortHandshake` → `process.nextTick(emitErrorAndClose)` → `emit('error')`；而
 * EventEmitter 上**没有任何 error 监听器时 emit('error') 直接抛**。dispose 的
 * `removeAllListeners()` 恰好把 connect() 里挂的 error 监听摘掉了 —— 于是
 * 「拆除一条还没握上手的腿」= 一个未捕获异常（进程级错误上报，且这条腿的拆除
 * 上下文已丢，排查时看不出是谁干的）。
 *
 * 为什么用真 ws + 本地黑洞服务：要复现的正是 ws 的内部语义（abortHandshake 的
 * nextTick error）。假 ws 只能验证「我加了个监听器」这个实现细节，验证不了
 * 「它真的拦住了」。本地 net 服务接受 TCP 但永不完成 WS 握手 → readyState 恒为
 * CONNECTING，与线上「relay 不可达 / TLS 挂住」同形态，且不依赖外网。
 *
 * 本文件刻意使用**真实** socket 与调度（不装假定时器）：被测语义就是内核握手
 * 时序；但**不使用任何时长等待** —— 同步点全部落在真实事件（服务端 connection）
 * 与调度屏障（setImmediate）上，故既确定又零固定延迟。
 */
import { once } from 'node:events';
import { createServer, type Server, type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { RelayLeg, type RelayLegCallbacks } from './relayLeg';

interface Blackhole {
  server: Server;
  port: number;
  sockets: Set<Socket>;
  /** 服务端已接受 TCP 连接：此刻对端的 ws `_req` 必然已就位（见文件头注释）。 */
  accepted: Promise<void>;
}

/** 接受 TCP 连接但永不回应 WS 握手：对端 readyState 恒定 CONNECTING。 */
function blackhole(): Promise<Blackhole> {
  const sockets = new Set<Socket>();
  const accepted = Promise.withResolvers<void>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    accepted.resolve();
  });
  const listening = Promise.withResolvers<number>();
  server.listen(0, '127.0.0.1', () => {
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    listening.resolve(address.port);
  });
  return listening.promise.then((port) => ({ server, port, sockets, accepted: accepted.promise }));
}

const opened: Blackhole[] = [];
const closed: Array<Server> = [];
/** 已握手用例的 WS 服务端（afterEach 统一关，避免句柄泄漏挂住进程）。 */
const servers: WebSocketServer[] = [];

function makeLeg(port: number, tag = 'r0', onOpen: () => void = () => undefined): RelayLeg {
  const cb: RelayLegCallbacks = {
    resolveAuth: () => ({ hostId: 'b1ee489f-60a4-4670-82ef-2f341d21f032', secret: 'test-secret' }),
    alive: () => true,
    onMessage: () => undefined,
    onOpen,
    onClose: () => undefined,
    onState: () => undefined,
  };
  return new RelayLeg(`ws://127.0.0.1:${port}/ws`, tag, cb);
}

async function blackholeFor(): Promise<Blackhole> {
  const hole = await blackhole();
  opened.push(hole);
  closed.push(hole.server);
  return hole;
}

/** 调度屏障（非时长等待）：drain nextTick 与 microtask，让 nextTick 里的 emit 落地。 */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

afterEach(() => {
  for (const hole of opened.splice(0)) for (const socket of hole.sockets) socket.destroy();
  for (const server of closed.splice(0)) server.close();
  for (const wss of servers.splice(0)) {
    for (const client of wss.clients) client.terminate();
    wss.close();
  }
});

describe('RelayLeg.dispose', () => {
  it('拆除 CONNECTING 中的腿不产生 uncaught 异常', async () => {
    const hole = await blackholeFor();
    const escaped: Error[] = [];
    const onUncaught = (err: Error): void => {
      escaped.push(err);
    };
    process.on('uncaughtException', onUncaught);
    try {
      const leg = makeLeg(hole.port);
      leg.connect();
      await hole.accepted;
      expect(leg.connected).toBe(false); // 确认仍停在 CONNECTING（没握上手）
      leg.dispose();
      await settle();
      expect(escaped.map((err) => err.message)).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });

  it('拆除已握手的腿：不产生 uncaught，且底层连接真的断开', async () => {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    servers.push(wss);
    await once(wss, 'listening');
    const address = wss.address();
    if (address === null || typeof address === 'string') throw new Error('no port');

    const escaped: Error[] = [];
    const onUncaught = (err: Error): void => {
      escaped.push(err);
    };
    process.on('uncaughtException', onUncaught);
    try {
      const openedLeg = Promise.withResolvers<void>();
      const leg = makeLeg(address.port, 'r2', openedLeg.resolve);
      leg.connect();
      const [peer] = await once(wss, 'connection');
      await openedLeg.promise; // 真实 open 信号（onOpen 里 connected=true 同帧）
      expect(leg.connected).toBe(true);
      leg.dispose();
      // 真断开（而非只是把引用扔掉留个半开 socket）：服务端必须观察到关闭。
      // 这条断言就是「dispose 忘了 ws.close()」的判别点 —— 那种改动下它会挂到
      // 测试超时（不设固定等待：靠事件本身收口）。
      await once(peer, 'close');
      await settle();
      expect(escaped.map((err) => err.message)).toEqual([]);
    } finally {
      process.off('uncaughtException', onUncaught);
    }
  });
});
