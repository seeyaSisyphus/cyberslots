/**
 * screencastBinary 线格式锁定：encode/decode 往返保真（含 metadata 拍平/还原字段）、
 * magic/版本/截断头/坏 JSON 全部判非法、headerFromFrame 只带有值字段。
 */
import { describe, expect, it } from 'vitest';

import {
  decodeScreencastBinary,
  encodeScreencastBinary,
  screencastHeaderFromFrame,
  SCREENCAST_BINARY_MAGIC,
  SCREENCAST_BINARY_VERSION,
} from './screencastBinary';
import type { RemoteScreencastFrame } from './remote';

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

describe('screencastBinary', () => {
  it('encode → decode 往返保真（含 conn 与 metadata 拍平字段）', () => {
    const jpeg = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 0xff, 0xd9]);
    const buf = encodeScreencastBinary(screencastHeaderFromFrame(FRAME, 'conn-9'), jpeg);
    expect(buf[0]).toBe(SCREENCAST_BINARY_MAGIC);
    expect(buf[1]).toBe(SCREENCAST_BINARY_VERSION);
    const out = decodeScreencastBinary(buf)!;
    expect(out.header).toMatchObject({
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
    });
    expect(Buffer.compare(out.jpeg, jpeg)).toBe(0);
  });

  it('headerFromFrame：无 metadata/conn 时不带空字段', () => {
    const h = screencastHeaderFromFrame({ ...FRAME, metadata: undefined });
    expect(h.conn).toBeUndefined();
    expect(h.title).toBeUndefined();
    expect(h.deviceWidth).toBeUndefined();
    expect(h.screenWidth).toBeUndefined();
  });

  it('非法输入全判 null：短帧/坏 magic/坏版本/截断头/坏 JSON', () => {
    const good = encodeScreencastBinary(screencastHeaderFromFrame(FRAME), Buffer.from([1, 2, 3]));
    expect(decodeScreencastBinary(good.subarray(0, 3))).toBeNull();
    const badMagic = Buffer.from(good);
    badMagic[0] = 0x7b;
    expect(decodeScreencastBinary(badMagic)).toBeNull();
    const badVer = Buffer.from(good);
    badVer[1] = 0x02;
    expect(decodeScreencastBinary(badVer)).toBeNull();
    expect(decodeScreencastBinary(good.subarray(0, 6))).toBeNull(); // 头长声明越界
    const badJson = Buffer.from(good);
    badJson[4] = 0xff;
    expect(decodeScreencastBinary(badJson)).toBeNull();
  });
});
