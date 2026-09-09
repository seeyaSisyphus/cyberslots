/**
 * screencastBinary — 画面观测二进制帧的移动端解码器（桌面正源 src/shared/
 * screencastBinary.ts 的镜像，改动必须双端同步）。
 *
 * 线格式：[0xCB][0x01][u16le headerLen][头部 JSON][JPEG 字节]。
 * 头部字段与 RemoteScreencastFrame 对齐（metadata 拍平）；conn 是 relay 路由字段，
 * 移动端忽略。本模块只做纯解析（可单测）；Blob URL 创建与回收由调用方负责。
 */

import type { RemoteScreencastFrame, RemoteScreencastKind } from './protocol';

export const SCREENCAST_BINARY_MAGIC = 0xcb;
export const SCREENCAST_BINARY_VERSION = 0x01;

/** 解析二进制帧：成功返回 frame（data 暂空、jpeg 原始字节独立拷贝），非法返回 null。 */
export function parseScreencastBinary(buf: ArrayBuffer): { frame: Omit<RemoteScreencastFrame, 'data'>; jpeg: Uint8Array<ArrayBuffer> } | null {
  if (buf.byteLength < 4) return null;
  const dv = new DataView(buf);
  if (dv.getUint8(0) !== SCREENCAST_BINARY_MAGIC || dv.getUint8(1) !== SCREENCAST_BINARY_VERSION) return null;
  const hlen = dv.getUint16(2, true);
  if (4 + hlen > buf.byteLength) return null;
  let h: Record<string, unknown>;
  try {
    h = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 4, hlen))) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (typeof h.sessionId !== 'string' || typeof h.frameId !== 'number' || typeof h.timestamp !== 'number') return null;
  if (h.kind !== 'browser' && h.kind !== 'computer') return null;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
  const num = (v: unknown): number | undefined => (typeof v === 'number' && v > 0 ? v : undefined);
  return {
    frame: {
      sessionId: h.sessionId,
      frameId: h.frameId,
      timestamp: h.timestamp,
      kind: h.kind as RemoteScreencastKind,
      width: typeof h.width === 'number' ? h.width : 0,
      height: typeof h.height === 'number' ? h.height : 0,
      metadata: {
        ...(str(h.title) ? { title: str(h.title) } : {}),
        ...(str(h.url) ? { url: str(h.url) } : {}),
        ...(num(h.deviceWidth) ? { deviceWidth: num(h.deviceWidth) } : {}),
        ...(num(h.deviceHeight) ? { deviceHeight: num(h.deviceHeight) } : {}),
        ...(num(h.screenWidth) ? { screenWidth: num(h.screenWidth) } : {}),
        ...(num(h.screenHeight) ? { screenHeight: num(h.screenHeight) } : {}),
      },
    },
    jpeg: new Uint8Array(buf.slice(4 + hlen)),
  };
}
