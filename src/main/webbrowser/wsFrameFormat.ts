/**
 * WebSocket / SSE 帧行的文本格式 —— 调试抽屉「流」tab 的正文（同时也是发给 agent 的
 * Network 报告正文），把 CDP 的原始字段译成人能读的一行。
 *
 * 口径对齐 Chrome DevTools Network → 该 WS 请求 → Messages/Frames 面板：
 *   - 帧类型用 Text / Binary / Ping / Pong / Close 标签，而不是 opcode 数字（1/2/8/9/10）；
 *   - 二进制载荷 CDP 给的是 base64（Binary / Ping / Pong），标注出来、不假装是原文，
 *     并且字节数按 base64 **解码后**算（base64 文本长度是 4/3 倍，按它报会虚高）；
 *   - Close 帧载荷是「2 字节大端状态码 + UTF-8 原因」，解码成 `code=1000 normal closure`；
 *   - 空载荷不补空行（Ping 通常无载荷）。
 * 纯函数模块：主进程采集侧只负责"拼一行塞进 body"，格式规则全在这里，便于单测锁行为。
 */

import { fmtBytes, fmtSeconds } from '../../shared/format';

/** opcode → 可读标签（未识别的回退 `opcode=N`）。 */
const WS_OPCODE_LABEL: Record<number, string> = {
  0: 'Continuation',
  1: 'Text',
  2: 'Binary',
  8: 'Close',
  9: 'Ping',
  10: 'Pong',
};

/** 载荷是二进制（CDP 以 base64 交付）的 opcode：Binary / Ping / Pong。 */
const WS_BINARY_OPCODES = new Set([2, 9, 10]);

/** Close 帧 opcode。 */
const WS_OPCODE_CLOSE = 8;

/** base64 文本 → 解码后的原始字节数（去 padding 后按 3/4 折算）。 */
function base64Bytes(b64: string): number {
  return Math.floor((b64.replace(/=+$/, '').length * 3) / 4);
}

/** Close 帧载荷解码：base64 → [2 字节大端状态码][UTF-8 原因]；不足 2 字节返回 null。 */
export function decodeCloseFrame(b64: string): { code: number; reason: string } | null {
  const buf = Buffer.from(b64 ?? '', 'base64');
  if (buf.length < 2) return null;
  return { code: buf.readUInt16BE(0), reason: buf.subarray(2).toString('utf8') };
}

/** 单帧 → 一行（载荷另起一行；空载荷不补空行）。 */
export function wsFrameText(dir: 'sent' | 'received', opcode: number | undefined, payloadData: string): string {
  const data = payloadData ?? '';
  const label = opcode === undefined ? 'frame' : (WS_OPCODE_LABEL[opcode] ?? `opcode=${opcode}`);
  const head = `[${dir}] ${label}`;
  // Close 帧：只呈现解码后的状态码与原因，不倾倒 base64 载荷。
  if (opcode === WS_OPCODE_CLOSE) {
    const close = decodeCloseFrame(data);
    if (!close) return head;
    return `${head} code=${close.code}${close.reason ? ` ${close.reason}` : ''}`;
  }
  if (!data) return head;
  // 文本帧按 **UTF-8 字节数** 报（`String.length` 是 UTF-16 码元数，"你好" 会虚低成 2B）；
  // 二进制帧按 base64 解码后的字节数报（base64 文本长度虚高 4/3）—— 两个分支都报真实字节数。
  const size = WS_BINARY_OPCODES.has(opcode ?? -1)
    ? `${fmtBytes(base64Bytes(data))} (base64)`
    : fmtBytes(Buffer.byteLength(data, 'utf8'));
  return `${head} ${size}\n${data}`;
}

/** 连接关闭行（`webSocketClosed` 只给 requestId/timestamp，关闭码在 Close 帧里，故这里只报存活时长）。 */
export function wsClosedText(aliveMs: number): string {
  return `[closed] connection closed after ${fmtSeconds(Math.max(0, aliveMs) / 1000)}s`;
}

/** 帧错误行（`webSocketFrameError`）。 */
export function wsFrameErrorText(errorMessage: string | undefined): string {
  return `[frame error] ${errorMessage || 'unknown'}`;
}
