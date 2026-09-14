/**
 * screencastBinary — 画面观测帧的二进制线格式（去 base64 税：线上字节省 ~25%，
 * 手机端免 base64 解码可直接 Blob 上屏）。
 *
 * 布局：
 *   [0]      0xCB magic（与 JSON 帧首字节 '{' 区分）
 *   [1]      版本 0x01
 *   [2..3]   headerLen（uint16 LE）—— 头部 JSON 字节数
 *   [4..4+N) 头部 JSON（ScreencastBinaryHeader；relay 只读 conn 字段做路由，其余不透解）
 *   [4+N..]  JPEG 原始字节
 *
 * 兼容：按订阅协商（screencast.subscribe params.binary=true）——支持二进制的 conn
 * 走本格式，未声明的 conn 保持 JSON base64（screencast.frame 事件），新旧混跑不炸。
 *
 * 【分工与「为何不合并」（梯队 1 验证闸实测结论：非同构）】
 * 本文件是**生产端 + 线格式语义解码**：
 *  - encodeScreencastBinary / screencastHeaderFromFrame = 唯一编码器（Node Buffer，主进程 remoteService 发送用）；
 *  - decodeScreencastBinary = 线格式语义校验口径（单测/relay 语义）：零拷贝 subarray、宽松校验
 *    （只认 sessionId/frameId）、头部原样返回（含 relay 路由字段 conn）。
 * 手机端 mobile/src/rpc/screencastBinary.ts 是**消费端解析器**，刻意不合并 —— 输出契约与入参类型都不同：
 *  投影成 UI 帧模型（metadata 重组、width/height 兜底 0）、JPEG 独立拷贝（Blob 上屏不持 socket 视图）、
 *  丢弃 conn、严格校验 timestamp/kind、入参 ArrayBuffer；强行合并任一端都会改变另一端的可观测行为。
 * 但两端必须遵守同一条线格式：契约由 test/screencastBinary.wire-format.test.ts 对拍钉死，勿单端漂移。
 */

import type { RemoteScreencastFrame, RemoteScreencastKind } from './remote';

export const SCREENCAST_BINARY_MAGIC = 0xcb;
export const SCREENCAST_BINARY_VERSION = 0x01;

/** 二进制帧头部（metadata 拍平进头部；relay 路由只依赖 conn）。 */
export interface ScreencastBinaryHeader {
  /** relay 单播路由键（relay 视角的原始 connId）；缺省 = relay 广播。 */
  conn?: string;
  sessionId: string;
  frameId: number;
  timestamp: number;
  kind: RemoteScreencastKind;
  width: number;
  height: number;
  title?: string;
  url?: string;
  deviceWidth?: number;
  deviceHeight?: number;
  screenWidth?: number;
  screenHeight?: number;
}

/** 帧事件 → 二进制头部（metadata 拍平；conn 由发送方按目标 conn 填）。 */
export function screencastHeaderFromFrame(frame: RemoteScreencastFrame, conn?: string): ScreencastBinaryHeader {
  const m = frame.metadata ?? {};
  return {
    ...(conn !== undefined ? { conn } : {}),
    sessionId: frame.sessionId,
    frameId: frame.frameId,
    timestamp: frame.timestamp,
    kind: frame.kind,
    width: frame.width,
    height: frame.height,
    ...(m.title ? { title: m.title } : {}),
    ...(m.url ? { url: m.url } : {}),
    ...(m.deviceWidth ? { deviceWidth: m.deviceWidth } : {}),
    ...(m.deviceHeight ? { deviceHeight: m.deviceHeight } : {}),
    ...(m.screenWidth ? { screenWidth: m.screenWidth } : {}),
    ...(m.screenHeight ? { screenHeight: m.screenHeight } : {}),
  };
}

/** 编码：头部 JSON + JPEG 拼成单个 Buffer（一次拷贝，零分段发送）。 */
export function encodeScreencastBinary(header: ScreencastBinaryHeader, jpeg: Buffer): Buffer {
  const head = Buffer.from(JSON.stringify(header), 'utf8');
  if (head.length > 0xffff) throw new Error('screencast binary header too large');
  const out = Buffer.allocUnsafe(4 + head.length + jpeg.length);
  out[0] = SCREENCAST_BINARY_MAGIC;
  out[1] = SCREENCAST_BINARY_VERSION;
  out.writeUInt16LE(head.length, 2);
  head.copy(out, 4);
  jpeg.copy(out, 4 + head.length);
  return out;
}

/** 解码（测试与 relay 语义校验用；relay.js 内联同款逻辑，勿漂移）。 */
export function decodeScreencastBinary(buf: Buffer): { header: ScreencastBinaryHeader; jpeg: Buffer } | null {
  if (buf.length < 4 || buf[0] !== SCREENCAST_BINARY_MAGIC || buf[1] !== SCREENCAST_BINARY_VERSION) return null;
  const hlen = buf.readUInt16LE(2);
  if (4 + hlen > buf.length) return null;
  try {
    const header = JSON.parse(buf.subarray(4, 4 + hlen).toString('utf8')) as ScreencastBinaryHeader;
    if (typeof header.sessionId !== 'string' || typeof header.frameId !== 'number') return null;
    return { header, jpeg: buf.subarray(4 + hlen) };
  } catch {
    return null;
  }
}
