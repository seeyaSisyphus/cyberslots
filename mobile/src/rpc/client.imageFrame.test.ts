/**
 * @vitest-environment jsdom
 *
 * 完整帧安全闸回归（2026-10 图片配额改造）：
 * 文本护栏最坏 ~24MiB + 图片 7MiB 仍可能拼出越过 relay ⇄ host 32MiB 解压后硬闸的整帧，
 * 撞闸不是干净报错而是 ws 1009 断连。故 client.call 必须在 ws.send 之前按**真实
 * JSON UTF-8 字节数**拒绝。本用例锁住「拒绝发生在 send 之前」与错误签名。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MOBILE_FRAME_MAX_BYTES } from '@shared/mobileImagePolicy';
import { RpcClient, RpcError } from './client';

class FakeWS {
  static instances: FakeWS[] = [];
  static OPEN = 1;
  readyState = 1;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
  onclose: ((ev: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(readonly url: string) {
    FakeWS.instances.push(this);
  }
  send(data: string): void {
    this.sent.push(String(data));
  }
  close(): void {}
}

const live = (): FakeWS => FakeWS.instances[FakeWS.instances.length - 1]!;

function makeClient(): RpcClient {
  const client = new RpcClient();
  client.configure('wss://relay.example.com/ws', 'b1ee489f-60a4-4670-82ef-2f341d21f032', 'device-token-1', 'device-1');
  client.connect();
  return client;
}

beforeEach(() => {
  FakeWS.instances = [];
  vi.stubGlobal('WebSocket', FakeWS);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('RpcClient 完整帧安全闸', () => {
  it('★ 超过安全线的整帧在 ws.send 之前被拒绝（不产生 1009 断连）', async () => {
    const client = makeClient();
    const ws = live();
    const huge = 'A'.repeat(MOBILE_FRAME_MAX_BYTES + 1024);

    const pending = client.call('session.send', { sessionId: 's1', text: 'hi', attachments: [{ mime: 'image/jpeg', dataBase64: huge }] }, 5_000);
    await expect(pending).rejects.toBeInstanceOf(RpcError);
    await pending.catch((err: unknown) => {
      expect(err).toBeInstanceOf(RpcError);
      expect((err as RpcError).code).toBe(-32602);
      expect((err as RpcError).message).toBe('frame_too_large');
    });
    // 关键：越闸帧一个字节都没发出去
    expect(ws.sent.filter((raw) => raw.includes('session.send')).length).toBe(0);
  });

  it('正常体量的帧照常发出（守卫不误伤）', async () => {
    const client = makeClient();
    const ws = live();
    void client.call('device.ping', { at: 1 }, 5_000).catch(() => undefined);
    expect(ws.sent.some((raw) => raw.includes('device.ping'))).toBe(true);
  });
});
