/**
 * RelayLeg.sendRaw 背压保护单元测试：
 *  1) bufferedAmount 正常时（<= RAW_EVENT_HIGH_WATER_BYTES），单向通知与 RPC 应答均正常发送；
 *  2) 中等积压（> 4MiB）丢弃非 relay 单向推送事件（保控制面 RPC 应答/管理帧不断）；
 *  3) 极端积压（> 32MiB）触发硬保护：拒发并主动 terminate 断开重建。
 */
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import {
  RAW_CRITICAL_HIGH_WATER_BYTES,
  RAW_EVENT_HIGH_WATER_BYTES,
  RelayLeg,
} from './relayLeg';
import { REMOTE_EVENT_CONTRACTS } from '@shared/remoteEventContracts';

function makeLegWithStubWs(bufferedAmount: number) {
  const leg = new RelayLeg('ws://127.0.0.1:0/ws', 'r0', {
    resolveAuth: () => ({ hostId: 'h1', secret: 's1' }),
    alive: () => true,
    onMessage: () => undefined,
    onOpen: () => undefined,
    onClose: () => undefined,
    onState: () => undefined,
  });
  const send = vi.fn();
  const terminate = vi.fn();
  const ws = {
    readyState: WebSocket.OPEN as number,
    bufferedAmount,
    send,
    terminate,
  };
  (leg as unknown as { ws: unknown }).ws = ws;
  return { leg, ws, send, terminate };
}

describe('RelayLeg.sendRaw backpressure', () => {
  it('正常水位下允许单向事件与 RPC 应答发送', () => {
    const { leg, send } = makeLegWithStubWs(0);
    expect(
      leg.sendRaw({ v: 1, conn: 'c1', rpc: { jsonrpc: '2.0', method: 'session.taskProgress', params: {} } }),
    ).toBe(true);
    expect(leg.sendRaw({ v: 1, conn: 'c1', rpc: { jsonrpc: '2.0', id: 7, result: { ok: true } } })).toBe(true);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('超过 RAW_EVENT_HIGH_WATER_BYTES 时只丢弃可覆盖遥测推送，append-only terminal.data 与关键状态/RPC/管理帧保持放行', () => {
    const { leg, send, terminate } = makeLegWithStubWs(RAW_EVENT_HIGH_WATER_BYTES + 1);
    const metricsDrop = leg.sendRaw({
      v: 1,
      conn: 'c1',
      rpc: { jsonrpc: '2.0', method: 'device.metrics', params: {} },
    });
    expect(metricsDrop).toBe(false);
    expect(send).not.toHaveBeenCalled();

    const termOk = leg.sendRaw({
      v: 1,
      conn: 'c1',
      rpc: { jsonrpc: '2.0', method: 'terminal.data', params: { data: 'abc' } },
    });
    const taskOk = leg.sendRaw({
      v: 1,
      conn: 'c1',
      rpc: { jsonrpc: '2.0', method: 'session.taskProgress', params: {} },
    });
    const turnEndedOk = leg.sendRaw({
      v: 1,
      conn: 'c1',
      rpc: { jsonrpc: '2.0', method: 'session.turnEnded', params: {} },
    });
    const rpcOk = leg.sendRaw({ v: 1, conn: 'c1', rpc: { jsonrpc: '2.0', id: 8, result: {} } });
    const reqOk = leg.sendRaw({ v: 1, conn: 'c1', rpc: { jsonrpc: '2.0', id: 9, method: 'ping' } });
    const ctrlOk = leg.sendRaw({
      v: 1,
      relay: true,
      rpc: { jsonrpc: '2.0', method: 'relay.closeClient', params: { conn: 'c1' } },
    });
    expect(termOk).toBe(true);
    expect(taskOk).toBe(true);
    expect(turnEndedOk).toBe(true);
    expect(rpcOk).toBe(true);
    expect(reqOk).toBe(true);
    expect(ctrlOk).toBe(true);
    expect(send).toHaveBeenCalledTimes(6);
    expect(terminate).not.toHaveBeenCalled();
  });

  it('全注册表背压声明与高水位实测行为一致', () => {
    for (const [method, contract] of Object.entries(REMOTE_EVENT_CONTRACTS)) {
      const { leg, send } = makeLegWithStubWs(RAW_EVENT_HIGH_WATER_BYTES + 1);
      const sent = leg.sendRaw({ v: 1, conn: 'c1', rpc: { jsonrpc: '2.0', method, params: {} } });
      const shouldShed = contract.backpressure === 'shed-ephemeral' || contract.backpressure === 'drop-frame';
      expect(sent, `${method} (${contract.backpressure})`).toBe(!shouldShed);
      expect(send.mock.calls).toHaveLength(shouldShed ? 0 : 1);
    }
  });

  it('超过 RAW_CRITICAL_HIGH_WATER_BYTES 时拒发所有帧并 terminate 断开防 OOM', () => {
    const { leg, send, terminate } = makeLegWithStubWs(RAW_CRITICAL_HIGH_WATER_BYTES + 1);
    const ok = leg.sendRaw({ v: 1, conn: 'c1', rpc: { jsonrpc: '2.0', id: 9, result: {} } });
    expect(ok).toBe(false);
    expect(send).not.toHaveBeenCalled();
    expect(terminate).toHaveBeenCalledTimes(1);
  });

  it('非 OPEN 状态或 send/JSON.stringify 抛错均返回 false 且不外抛', () => {
    const { leg, ws, send } = makeLegWithStubWs(0);
    ws.readyState = WebSocket.CONNECTING;
    expect(leg.sendRaw({ v: 1, conn: 'c1', rpc: { jsonrpc: '2.0', id: 1, result: {} } })).toBe(false);
    expect(send).not.toHaveBeenCalled();

    ws.readyState = WebSocket.OPEN;
    send.mockImplementationOnce(() => {
      throw new Error('socket write failed');
    });
    expect(leg.sendRaw({ v: 1, conn: 'c1', rpc: { jsonrpc: '2.0', id: 2, result: {} } })).toBe(false);

    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(leg.sendRaw({ v: 1, conn: 'c1', rpc: { jsonrpc: '2.0', id: 3, result: circular } })).toBe(false);
  });
});
