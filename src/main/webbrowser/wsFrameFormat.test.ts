/**
 * wsFrameFormat 契约（调试抽屉 WS「流」tab 的正文格式）：
 *   1. 帧类型是可读标签（Text / Binary / Ping / Pong / Close / Continuation），不是 opcode 数字；
 *   2. 二进制载荷按 **解码后字节数** 报大小并标注 `(base64)`（base64 文本长度是 4/3 倍，按它报会虚高）；
 *   3. Close 帧解出状态码 + 原因，不倾倒 base64；载荷不足 2 字节时只报 Close；
 *   4. 空载荷不补空行（Ping 常态）；未识别 opcode 回退 `opcode=N`；
 *   5. 关闭行与帧错误行是独立一行，关闭行报存活时长。
 */
import { describe, expect, it } from 'vitest';

import { decodeCloseFrame, wsClosedText, wsFrameErrorText, wsFrameText } from './wsFrameFormat';

/** 文本帧载荷 */
const text = 'hello';
/** 1200 字节二进制载荷（base64 文本长度 1600 —— 断言必须按解码后算） */
const bin1200 = Buffer.alloc(1200, 7).toString('base64');
/** Close 帧载荷：状态码 1000 + 原因 */
const closeNormal = Buffer.concat([Buffer.from([0x03, 0xe8]), Buffer.from('normal closure')]).toString('base64');
/** Close 帧载荷：只有状态码 1006 */
const closeNoReason = Buffer.from([0x03, 0xee]).toString('base64');

describe('wsFrameText', () => {
  it('文本帧：Text 标签 + 载荷另起一行；大小按 UTF-8 字节数（中文不虚低）', () => {
    expect(wsFrameText('sent', 1, text)).toBe('[sent] Text 5 B\nhello');
    expect(wsFrameText('sent', 1, '你好')).toBe('[sent] Text 6 B\n你好'); // UTF-16 length 是 2
    expect(wsFrameText('received', 1, '')).toBe('[received] Text'); // 空载荷不补空行
  });

  it('二进制帧：Binary 标签 + 解码后字节数 + (base64) 标注', () => {
    const line = wsFrameText('received', 2, bin1200);
    expect(line.split('\n')[0]).toBe('[received] Binary 1.2 KB (base64)');
    expect(line.split('\n')[1]).toBe(bin1200);
    // base64 文本长度 1600 ≠ 载荷字节数 1200（旧口径就是按文本长度报的）
    expect(bin1200.length).toBe(1600);
  });

  it('Ping / Pong / Continuation：标签可读，空载荷单行', () => {
    expect(wsFrameText('sent', 9, '')).toBe('[sent] Ping');
    expect(wsFrameText('received', 10, '')).toBe('[received] Pong');
    expect(wsFrameText('sent', 0, 'frag')).toBe('[sent] Continuation 4 B\nfrag');
    expect(wsFrameText('sent', 9, bin1200)).toBe(`[sent] Ping 1.2 KB (base64)\n${bin1200}`);
  });

  it('Close 帧：解出状态码与原因，不倾倒 base64', () => {
    expect(wsFrameText('received', 8, closeNormal)).toBe('[received] Close code=1000 normal closure');
    expect(wsFrameText('sent', 8, closeNoReason)).toBe('[sent] Close code=1006');
    expect(wsFrameText('received', 8, '')).toBe('[received] Close'); // 无载荷（如 1005）
  });

  it('未识别 opcode 回退 opcode=N；opcode 缺失报 frame', () => {
    expect(wsFrameText('sent', 3, 'abcdef')).toBe('[sent] opcode=3 6 B\nabcdef');
    expect(wsFrameText('sent', undefined, '')).toBe('[sent] frame');
  });
});

describe('decodeCloseFrame', () => {
  it('状态码按大端读，原因按 UTF-8 解', () => {
    expect(decodeCloseFrame(closeNormal)).toEqual({ code: 1000, reason: 'normal closure' });
    expect(decodeCloseFrame('')).toBeNull();
    expect(decodeCloseFrame(Buffer.from([0x03]).toString('base64'))).toBeNull(); // 只有 1 字节
  });
});

describe('关闭行与帧错误行', () => {
  it('关闭行报存活时长（整秒不补 .0）', () => {
    expect(wsClosedText(12_340)).toBe('[closed] connection closed after 12.3s');
    expect(wsClosedText(5000)).toBe('[closed] connection closed after 5s');
    expect(wsClosedText(-1)).toBe('[closed] connection closed after 0s');
  });

  it('帧错误行带原因，缺失时 unknown', () => {
    expect(wsFrameErrorText('Invalid frame header')).toBe('[frame error] Invalid frame header');
    expect(wsFrameErrorText(undefined)).toBe('[frame error] unknown');
  });
});
