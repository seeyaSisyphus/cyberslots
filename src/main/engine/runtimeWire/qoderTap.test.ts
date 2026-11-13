/**
 * qoderTap 单测 —— 运行期 wire 采集的通道包装（ACP stdio JSON-RPC）。
 *
 * 关键点：ACP 的回执**不走 onMessage**（transport 内部 take(id) 直接 resolve），
 * 所以必须在 `request` 边界补记 `{method, result}`；入站通知仍走 onMessage。
 */
import { describe, expect, it, vi } from 'vitest';

import type { QoderChannel, QoderTransportOptions } from '../qoder/QoderTransport';
import type { JsonRpcMessage } from '../qoder/qoderProtocol';
import { createQoderRuntimeTap } from './qoderTap';

const opts = (onMessage: (msg: JsonRpcMessage) => void): QoderTransportOptions => ({
  command: 'qodercli',
  args: [],
  cwd: '.',
  onMessage,
  onExit: () => undefined,
});

function fakeChannel(over: Partial<QoderChannel> = {}): QoderChannel {
  return {
    pid: undefined,
    request: async () => ({ ok: true }),
    notify: () => undefined,
    respond: () => undefined,
    respondError: () => undefined,
    dispose: async () => undefined,
    ...over,
  };
}

describe('createQoderRuntimeTap', () => {
  it('★ 出站 request/notify/respond/respondError + 入站 onMessage + 请求回执都落帧', async () => {
    const record = vi.fn();
    const sent = { notify: [] as unknown[], respond: [] as unknown[], respondError: [] as unknown[] };
    const channel = fakeChannel({
      request: async (method: string) => ({ ok: true, method }),
      notify: (method: string, params: unknown) => {
        sent.notify.push([method, params]);
      },
      respond: (id: unknown, result: unknown) => {
        sent.respond.push([id, result]);
      },
      respondError: (id: unknown, code: unknown, message: unknown) => {
        sent.respondError.push([id, code, message]);
      },
    });
    let capturedOnMessage: ((message: JsonRpcMessage) => void) | undefined;
    const create = (options: QoderTransportOptions): QoderChannel => {
      capturedOnMessage = options.onMessage;
      return channel;
    };
    const onMessage = vi.fn();
    const tap = createQoderRuntimeTap({ record }, create);
    const tapped = tap(opts(onMessage));

    const notification: JsonRpcMessage = { jsonrpc: '2.0', method: 'session/update', params: {} };
    capturedOnMessage?.(notification);
    expect(record).toHaveBeenCalledWith('rpc', 'in', { jsonrpc: '2.0', method: 'session/update', params: {} });
    expect(onMessage).toHaveBeenCalledTimes(1);

    await expect(tapped.request('session/prompt', { text: 'hi' })).resolves.toEqual({
      ok: true,
      method: 'session/prompt',
    });
    expect(record).toHaveBeenCalledWith('rpc', 'out', { method: 'session/prompt', params: { text: 'hi' } });
    expect(record).toHaveBeenCalledWith('rpc', 'in', {
      method: 'session/prompt',
      result: { ok: true, method: 'session/prompt' },
    });

    tapped.notify('session/cancel', {});
    tapped.respond(7, { outcome: { outcome: 'selected' } });
    tapped.respondError(8, -32600, 'bad');
    expect(record).toHaveBeenCalledWith('rpc', 'out', { method: 'session/cancel', params: {} });
    expect(record).toHaveBeenCalledWith('rpc', 'out', { id: 7, result: { outcome: { outcome: 'selected' } } });
    expect(record).toHaveBeenCalledWith('rpc', 'out', { id: 8, error: { code: -32600, message: 'bad' } });
    expect(sent.notify).toHaveLength(1);
    expect(sent.respond).toHaveLength(1);
    expect(sent.respondError).toHaveLength(1);
  });

  it('request 失败：记 error 帧后原样抛出', async () => {
    const record = vi.fn();
    const create = (): QoderChannel =>
      fakeChannel({
        request: async () => {
          throw Object.assign(new Error('nope'), { code: -32000 });
        },
      });
    const tap = createQoderRuntimeTap({ record }, create);
    const tapped = tap(opts(vi.fn()));
    await expect(tapped.request('session/load', {})).rejects.toThrow('nope');
    expect(record).toHaveBeenCalledWith('rpc', 'in', {
      method: 'session/load',
      error: { code: -32000, message: 'nope' },
    });
  });

  it('采集器抛错时隔离失败，不阻断消息转发与出站调用', async () => {
    const onMessage = vi.fn();
    let capturedOnMessage: ((message: JsonRpcMessage) => void) | undefined;
    const tap = createQoderRuntimeTap(
      {
        record: () => {
          throw new Error('recorder exploded');
        },
      },
      (options) => {
        capturedOnMessage = options.onMessage;
        return fakeChannel({ request: async () => ({ ok: true }) });
      },
    );
    const tapped = tap(opts(onMessage));
    const inbound: JsonRpcMessage = { jsonrpc: '2.0', method: 'session/update', params: {} };
    capturedOnMessage?.(inbound);
    expect(onMessage).toHaveBeenCalledWith(inbound);
    await expect(tapped.request('session/prompt', {})).resolves.toEqual({ ok: true });
    expect(() => tapped.notify('session/cancel', {})).not.toThrow();
    expect(() => tapped.respond(1, {})).not.toThrow();
    expect(() => tapped.respondError(2, -1, 'e')).not.toThrow();
  });
});
