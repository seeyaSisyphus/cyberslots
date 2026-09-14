/**
 * screencastBinary 双端线格式对拍（梯队 1「验证闸」的可执行落地）。
 *
 * 背景：桌面 src/shared/screencastBinary.ts 与 mobile/src/rpc/screencastBinary.ts 曾被视为
 * ���镜像」，实测判定为**非同构**（生产端 + 线格式语义解码 vs 消费端 UI 帧投影），故保留双份，
 * 各自头注释写明分工与不合并原因。本文件把两者共同遵守的**线格式契约**钉死：
 * 桌面编码（生产端唯一编码器）→ 手机端解码（消费端解析器）必须逐字段还原；
 * magic/版本/headerLen 字节序/头部 JSON 字段名任一漂移都在此失败，防「改一端漏一端」。
 */
import { describe, expect, it } from 'vitest';

import {
  decodeScreencastBinary,
  encodeScreencastBinary,
  screencastHeaderFromFrame,
  type ScreencastBinaryHeader,
} from '../src/shared/screencastBinary';
import type { RemoteScreencastFrame } from '../src/shared/remote';
import { parseScreencastBinary } from '../mobile/src/rpc/screencastBinary';

const FRAME: RemoteScreencastFrame = {
  sessionId: 's1',
  frameId: 42,
  timestamp: 1788900000000,
  kind: 'browser',
  data: '',
  width: 1920,
  height: 1080,
  metadata: { title: 'T', url: 'https://x.dev/a', deviceWidth: 1280, deviceHeight: 800 },
};

const JPEG = [0xff, 0xd8, 0xff, 0x01, 0x02, 0x03, 0xff, 0xd9];

/** Buffer → 独立 ArrayBuffer（等价 WebSocket 二进制消息的交付形态）。 */
function toArrayBuffer(buf: Buffer): ArrayBuffer {
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
}

/** 生产端编码：头部 → 线帧字节。 */
function encodeWire(header: ScreencastBinaryHeader, jpeg: number[] = JPEG): Buffer {
  return encodeScreencastBinary(header, Buffer.from(jpeg));
}

/** 消费端解析：线帧字节 → UI 帧模型（手机端入口口径）。 */
function parseEncoded(wire: Buffer) {
  return parseScreencastBinary(toArrayBuffer(wire));
}

/** 生产端编码 → 消费端解析（一条链路的完整对拍）。 */
function parseWire(header: ScreencastBinaryHeader, jpeg: number[] = JPEG) {
  return parseEncoded(encodeWire(header, jpeg));
}

describe('screencastBinary · 桌面编码 → 手机端解码对拍', () => {
  it('browser 帧：头部字段与 metadata 逐字段还原，JPEG 字节原样', () => {
    const parsed = parseEncoded(encodeWire(screencastHeaderFromFrame(FRAME, 'conn-9')));
    expect(parsed).not.toBeNull();
    expect(parsed!.frame).toEqual({
      sessionId: 's1',
      frameId: 42,
      timestamp: 1788900000000,
      kind: 'browser',
      width: 1920,
      height: 1080,
      metadata: { title: 'T', url: 'https://x.dev/a', deviceWidth: 1280, deviceHeight: 800 },
    });
    expect([...parsed!.jpeg]).toEqual(JPEG);
  });

  it('computer 帧：screenWidth/Height 走 metadata 还原，无 metadata 时空对象', () => {
    const frame: RemoteScreencastFrame = {
      ...FRAME,
      kind: 'computer',
      metadata: { screenWidth: 2560, screenHeight: 1440 },
    };
    expect(parseWire(screencastHeaderFromFrame(frame))!.frame.metadata).toEqual({
      screenWidth: 2560,
      screenHeight: 1440,
    });

    const bare = parseWire(screencastHeaderFromFrame({ ...FRAME, kind: 'computer', metadata: undefined }));
    expect(bare!.frame.metadata).toEqual({});
  });

  it('framing 层口径一致：短帧 / 坏 magic / 坏版本 / 截断头 / 坏 JSON 双端同判 null', () => {
    const wire = encodeWire(screencastHeaderFromFrame(FRAME));
    const bad = (mutate: (b: Buffer) => Buffer): void => {
      const b = mutate(Buffer.from(wire));
      expect(decodeScreencastBinary(b)).toBeNull();
      expect(parseEncoded(b)).toBeNull();
    };
    bad((b) => b.subarray(0, 3));
    bad((b) => {
      b[0] = 0x7b;
      return b;
    });
    bad((b) => {
      b[1] = 0x02;
      return b;
    });
    bad((b) => b.subarray(0, 6));
    bad((b) => {
      b[4] = 0xff;
      return b;
    });
  });
});

describe('screencastBinary · 语义差异是刻意的（保留双份的理由）', () => {
  it('生产端口径保留 relay 路由字段 conn，消费端投影不含该字段', () => {
    const wire = encodeWire(screencastHeaderFromFrame(FRAME, 'conn-9'));
    expect(decodeScreencastBinary(wire)!.header.conn).toBe('conn-9');
    expect(parseEncoded(wire)!.frame).not.toHaveProperty('conn');
  });

  it('生产端宽松校验（只认 sessionId/frameId），消费端严格拒绝缺 timestamp / 非法 kind', () => {
    const loose = { sessionId: 's1', frameId: 42 } as unknown as ScreencastBinaryHeader;
    expect(decodeScreencastBinary(encodeWire(loose))).not.toBeNull();
    expect(parseWire(loose)).toBeNull();

    const badKind = { sessionId: 's1', frameId: 42, timestamp: 1, kind: 'tv' } as unknown as ScreencastBinaryHeader;
    expect(decodeScreencastBinary(encodeWire(badKind))).not.toBeNull();
    expect(parseWire(badKind)).toBeNull();
  });

  it('消费端对缺失 width/height 兜底 0（生产端头部原样透传）', () => {
    const sparse = { sessionId: 's1', frameId: 7, timestamp: 5, kind: 'browser' } as unknown as ScreencastBinaryHeader;
    const parsed = parseWire(sparse);
    expect(parsed!.frame.width).toBe(0);
    expect(parsed!.frame.height).toBe(0);
    expect(decodeScreencastBinary(encodeWire(sparse))!.header.width).toBeUndefined();
  });
});
