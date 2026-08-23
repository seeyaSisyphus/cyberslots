import { describe, expect, it } from 'vitest';
import { extractStreamDelta, extractStreamUsage, readChatCompletionStream } from './stream';

/** 把若干 SSE 文本块编成 ReadableStream（每块一个 chunk，模拟分帧到达）。 */
function sseStream(chunks: string[]): ReadableStream<Uint8Array> {
  const enc = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(enc.encode(c));
      controller.close();
    },
  });
}

const frame = (content: string): string => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

describe('extractStreamDelta', () => {
  it('提取 delta.content；role 帧 / [DONE] 前置 / 非法 JSON / usage 帧均返回空串', () => {
    expect(extractStreamDelta(JSON.stringify({ choices: [{ delta: { content: '你好' } }] }))).toBe('你好');
    expect(extractStreamDelta(JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] }))).toBe('');
    expect(extractStreamDelta(JSON.stringify({ choices: [{ index: 0, finish_reason: 'stop' }], usage: { total_tokens: 9 } }))).toBe('');
    expect(extractStreamDelta('not json')).toBe('');
    expect(extractStreamDelta(JSON.stringify({}))).toBe('');
    expect(extractStreamDelta(JSON.stringify({ choices: [] }))).toBe('');
  });
});

describe('readChatCompletionStream', () => {
  it('逐段累积并回调完整快照；返回全文', async () => {
    const deltas: string[] = [];
    const { text } = await readChatCompletionStream(
      sseStream([frame('一只'), frame('猫'), frame('。'), 'data: [DONE]\n\n']),
      (acc) => deltas.push(acc),
    );
    expect(text).toBe('一只猫。');
    expect(deltas).toEqual(['一只', '一只猫', '一只猫。']);
  });

  it('跨 chunk 拆分的行正确拼接（SSE 帧被 TCP 分片）', async () => {
    const full = frame(' hello ') + frame(' world');
    const half = Math.floor(full.length / 2);
    const deltas: string[] = [];
    const { text } = await readChatCompletionStream(
      sseStream([full.slice(0, half), full.slice(half), 'data: [DONE]\n\n']),
      (acc) => deltas.push(acc),
    );
    expect(text).toBe(' hello  world');
    expect(deltas).toEqual([' hello ', ' hello  world']);
  });

  it('\\r\\n 行尾与非 data 行（注释/事件行）被忽略', async () => {
    const deltas: string[] = [];
    const { text } = await readChatCompletionStream(
      sseStream([': ping\r\n\r\n', frame('A').replace(/\n/g, '\r\n'), 'event: message\r\n', frame('B').replace(/\n/g, '\r\n'), 'data: [DONE]\r\n\r\n']),
      (acc) => deltas.push(acc),
    );
    expect(text).toBe('AB');
    expect(deltas).toEqual(['A', 'AB']);
  });

  it('末帧无换行的残行在流结束时冲刷', async () => {
    const deltas: string[] = [];
    // 最后一帧不带 \n 且没有 [DONE]
    const { text } = await readChatCompletionStream(sseStream([frame('尾帧')]), (acc) => deltas.push(acc));
    expect(text).toBe('尾帧');
    expect(deltas).toEqual(['尾帧']);
  });

  it('空流返回空串且不回调、无 usage', async () => {
    const deltas: string[] = [];
    const { text, usage } = await readChatCompletionStream(sseStream(['data: [DONE]\n\n']), (acc) => deltas.push(acc));
    expect(text).toBe('');
    expect(usage).toBeUndefined();
    expect(deltas).toEqual([]);
  });
});

describe('extractStreamUsage', () => {
  it('提取顶层 usage 计量；非法 JSON / 无 usage / 空 usage 返回 undefined', () => {
    expect(extractStreamUsage(JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } })))
      .toEqual({ prompt_tokens: 10, completion_tokens: 3 });
    expect(extractStreamUsage(JSON.stringify({ usage: { prompt_tokens: 8, prompt_tokens_details: { cached_tokens: 5 } } })))
      .toEqual({ prompt_tokens: 8, prompt_tokens_details: { cached_tokens: 5 } });
    expect(extractStreamUsage('not json')).toBeUndefined();
    expect(extractStreamUsage(JSON.stringify({ choices: [{ delta: { content: 'x' } }] }))).toBeUndefined();
    expect(extractStreamUsage(JSON.stringify({ usage: null }))).toBeUndefined();
  });
});

describe('readChatCompletionStream 捕获 usage 帧', () => {
  it('末帧 usage 被带出且不影响正文累积', async () => {
    const usageFrame = `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 20, completion_tokens: 4 } })}\n\n`;
    const { text, usage } = await readChatCompletionStream(
      sseStream([frame('你好'), usageFrame, 'data: [DONE]\n\n']),
      () => undefined,
    );
    expect(text).toBe('你好');
    expect(usage).toEqual({ prompt_tokens: 20, completion_tokens: 4 });
  });
});
