/**
 * screencastBinary 移动端解码器锁定：线格式往返保真（metadata 拍平字段还原）、
 * kind/sessionId 缺失或非法判 null、短帧/坏 magic/坏版本/截断头全判 null。
 */
import { describe, expect, it } from 'vitest';

import { parseScreencastBinary, SCREENCAST_BINARY_MAGIC, SCREENCAST_BINARY_VERSION } from './screencastBinary';

function encode(header: Record<string, unknown>, jpeg: number[]): ArrayBuffer {
  const head = new TextEncoder().encode(JSON.stringify(header));
  const out = new ArrayBuffer(4 + head.length + jpeg.length);
  const u8 = new Uint8Array(out);
  const dv = new DataView(out);
  dv.setUint8(0, SCREENCAST_BINARY_MAGIC);
  dv.setUint8(1, SCREENCAST_BINARY_VERSION);
  dv.setUint16(2, head.length, true);
  u8.set(head, 4);
  u8.set(jpeg, 4 + head.length);
  return out;
}

const HEADER = {
  conn: 'conn-9',
  sessionId: 's1',
  frameId: 42,
  timestamp: 1788900000000,
  kind: 'browser',
  width: 1920,
  height: 1080,
  title: 'T',
  url: 'https://x.dev/a',
  deviceWidth: 1280,
  deviceHeight: 800,
};

describe('parseScreencastBinary', () => {
  it('完整帧解析：字段还原（metadata 重组）+ JPEG 字节原样', () => {
    const jpeg = [0xff, 0xd8, 0xff, 1, 2, 3, 0xff, 0xd9];
    const out = parseScreencastBinary(encode(HEADER, jpeg))!;
    expect(out.frame).toMatchObject({
      sessionId: 's1',
      frameId: 42,
      timestamp: 1788900000000,
      kind: 'browser',
      width: 1920,
      height: 1080,
      metadata: { title: 'T', url: 'https://x.dev/a', deviceWidth: 1280, deviceHeight: 800 },
    });
    expect([...out.jpeg]).toEqual(jpeg);
  });

  it('computer 帧 screenWidth/Height 还原；无 metadata 字段给空对象', () => {
    const out = parseScreencastBinary(encode({ sessionId: 's2', frameId: 1, timestamp: 2, kind: 'computer', width: 100, height: 50, screenWidth: 2560, screenHeight: 1440 }, [9]))!;
    expect(out.frame.metadata).toEqual({ screenWidth: 2560, screenHeight: 1440 });
    const bare = parseScreencastBinary(encode({ sessionId: 's2', frameId: 1, timestamp: 2, kind: 'computer', width: 1, height: 1 }, [9]))!;
    expect(bare.frame.metadata).toEqual({});
  });

  it('非法输入全判 null', () => {
    expect(parseScreencastBinary(new ArrayBuffer(3))).toBeNull();
    const badMagic = encode(HEADER, [1]);
    new DataView(badMagic).setUint8(0, 0x7b);
    expect(parseScreencastBinary(badMagic)).toBeNull();
    const badVer = encode(HEADER, [1]);
    new DataView(badVer).setUint8(1, 0x02);
    expect(parseScreencastBinary(badVer)).toBeNull();
    const truncated = encode(HEADER, [1]).slice(0, 6);
    expect(parseScreencastBinary(truncated)).toBeNull();
    expect(parseScreencastBinary(encode({ frameId: 1, timestamp: 2, kind: 'browser' }, [1]))).toBeNull();
    expect(parseScreencastBinary(encode({ sessionId: 's', frameId: 1, timestamp: 2, kind: 'tv' }, [1]))).toBeNull();
  });
});
