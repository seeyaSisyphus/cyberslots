/**
 * piTap 单测 —— 运行期 wire 采集的通道包装。
 *
 * 三条不变量：
 *   · 入站帧先落 `rpc:in` 再转交适配器（适配器拿到的帧不变）；
 *   · 出站 `write`/`request` 先落 `rpc:out` 再转发，返回值/异常原样透传；
 *   · tap 自身不改变通道行为（未开启采集时 SessionManager 根本不注入它）。
 */
import { describe, expect, it, vi } from 'vitest';

import type { PiChannel, PiCommand, PiTransportOptions } from '../pi/PiTransport';
import { createPiRuntimeTap } from './piTap';

const frame = (type: string): PiCommand => ({ type });

interface FakePi {
  channel: PiChannel;
  written: unknown[];
  received: unknown[];
}

function makeFake(): FakePi {
  const written: unknown[] = [];
  const received: unknown[] = [];
  const channel: PiChannel = {
    write: (f) => {
      written.push(f);
    },
    request: async (command) => ({ type: 'response', command: String(command.type), success: true, data: { echoed: command } }),
    dispose: async () => undefined,
    exited: false,
    stderrTail: '',
    pid: undefined,
  };
  return { channel, written, received };
}

describe('createPiRuntimeTap', () => {
  it('★ 入站帧先落 rpc:in 再转交；出站 write/request 落 rpc:out', async () => {
    const record = vi.fn();
    const fake = makeFake();
    let capturedOnFrame: ((f: unknown) => void) | undefined;
    const create = (options: PiTransportOptions): PiChannel => {
      capturedOnFrame = options.onFrame as (f: unknown) => void;
      return fake.channel;
    };
    const tap = createPiRuntimeTap({ record }, create);
    const onFrame = vi.fn<(frame: unknown) => void>();
    const channel = tap({
      command: 'pi',
      args: [],
      cwd: '.',
      env: {},
      onFrame,
      onExit: () => undefined,
    });

    capturedOnFrame?.(frame('message_update'));
    expect(record).toHaveBeenCalledWith('rpc', 'in', { type: 'message_update' });
    expect(onFrame).toHaveBeenCalledTimes(1);

    channel.write(frame('prompt'));
    expect(fake.written).toHaveLength(1); // 原 write 仍被调用（只是外面包了一层记录）
    expect(record).toHaveBeenCalledWith('rpc', 'out', { type: 'prompt' });

    const res = await channel.request(frame('compact'));
    expect(record).toHaveBeenCalledWith('rpc', 'out', { type: 'compact' });
    expect(record).toHaveBeenCalledWith('rpc', 'in', expect.objectContaining({ type: 'response', command: 'compact', success: true }));
    expect(res).toMatchObject({ success: true });
  });

  it('request 的异常原样透传且回落失败 response 帧（采集不吞错）', async () => {
    const record = vi.fn();
    const create = (): PiChannel => ({
      write: () => undefined,
      request: async () => {
        throw new Error('boom');
      },
      dispose: async () => undefined,
      exited: false,
      stderrTail: '',
      pid: undefined,
    });
    const tap = createPiRuntimeTap({ record }, create);
    const channel = tap({
      command: 'pi',
      args: [],
      cwd: '.',
      env: {},
      onFrame: vi.fn(),
      onExit: () => undefined,
    });
    await expect(channel.request(frame('x'))).rejects.toThrow('boom');
    expect(record).toHaveBeenCalledWith('rpc', 'in', {
      type: 'response',
      command: 'x',
      success: false,
      error: 'boom',
    });
  });

  it('采集器抛错时隔离失败，不阻断入站/出站通道', async () => {
    const onFrame = vi.fn<(f: unknown) => void>();
    const fake = makeFake();
    let capturedOnFrame: ((f: unknown) => void) | undefined;
    const tap = createPiRuntimeTap(
      {
        record: () => {
          throw new Error('recorder failed');
        },
      },
      (options) => {
        capturedOnFrame = options.onFrame as (f: unknown) => void;
        return fake.channel;
      },
    );
    const channel = tap({ command: 'pi', args: [], cwd: '.', env: {}, onFrame, onExit: () => undefined });
    const inbound = { type: 'message_update' };
    capturedOnFrame?.(inbound);
    expect(onFrame).toHaveBeenCalledWith(inbound);
    channel.write(frame('prompt'));
    expect(fake.written).toHaveLength(1);
    await expect(channel.request(frame('compact'))).resolves.toMatchObject({ success: true });
  });
});
