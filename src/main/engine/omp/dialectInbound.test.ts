/**
 * dialectInbound · 巨型诊断字段裁剪（2026-12-14 omp details.trace 风暴事故）。
 *
 * 钉住两条红线：
 *   1. 超过 16KiB 的 `details.trace` 必须换成摘要 —— 它在本仓库无功能消费方，却随进度/终态
 *      帧透传到工具卡、消息库与跨端推送（实测单帧 2.9MB）；
 *   2. 功能字段一个都不许误伤 —— `details.async`（后台任务）、`details.resolvedPath`
 *      （文件 locations）、正文文本与小 trace 原样保留。
 */
import { describe, expect, it } from 'vitest';

import { decodeOmpInboundFrame } from './dialectInbound';
import { stripOversizedToolDiagnostics } from './toolResult';

interface TestEnvelope {
  content: { type: string; text: string }[];
  details: Record<string, unknown>;
}

function envelope(tracePadBytes: number): TestEnvelope {
  return {
    content: [{ type: 'text', text: 'syntax ok' }],
    details: {
      async: { state: 'running', jobId: 'bg_1', type: 'bash' },
      resolvedPath: '/tmp/a.ts',
      trace: { v: 1, seq: 16961, units: [{ at: 0 }, { at: 1 }], pad: 'x'.repeat(tracePadBytes) },
    },
  };
}

describe('stripOversizedToolDiagnostics · 纯函数', () => {
  it('超大 trace 换摘要：体量与事件数留痕，功能字段不动，入参不被改写', () => {
    const input = envelope(20_000);
    const output = stripOversizedToolDiagnostics(input);
    expect(output).not.toBe(input);
    const trace = output.details.trace as Record<string, unknown>;
    expect(trace.omitted).toBe(true);
    expect(trace.bytes).toBeGreaterThan(16 * 1024);
    expect(trace.events).toBe(2);
    expect(output.details.async).toEqual({ state: 'running', jobId: 'bg_1', type: 'bash' });
    expect(output.details.resolvedPath).toBe('/tmp/a.ts');
    expect(output.content[0]!.text).toBe('syntax ok');
    // 原信封仍是完整 trace（rawFrame / 飞行记录器取证不受影响）
    expect((input.details.trace as Record<string, unknown>).omitted).toBeUndefined();
  });

  it('小 trace / 无 trace / 无 details：返回原对象（常规命令零行为变化、零拷贝）', () => {
    const small = envelope(100);
    expect(stripOversizedToolDiagnostics(small)).toBe(small);
    const noTrace = { content: [], details: { async: { state: 'done' } } };
    expect(stripOversizedToolDiagnostics(noTrace)).toBe(noTrace);
    const noDetails = { content: [] };
    expect(stripOversizedToolDiagnostics(noDetails)).toBe(noDetails);
    expect(stripOversizedToolDiagnostics('plain text')).toBe('plain text');
    expect(stripOversizedToolDiagnostics(undefined)).toBeUndefined();
  });
});

describe('decodeOmpInboundFrame · 进度/终态帧裁剪', () => {
  it('tool_execution_update：透传的 partialResult 已裁剪，正文文本保留', () => {
    const { event } = decodeOmpInboundFrame({
      type: 'tool_execution_update',
      toolCallId: 'call_1',
      toolName: 'bash',
      partialResult: envelope(20_000),
    });
    if (event.kind !== 'tool_execution_update') throw new Error(`unexpected kind ${event.kind}`);
    expect(event.text).toBe('syntax ok');
    const details = (event.partialResult as TestEnvelope).details;
    expect((details.trace as Record<string, unknown>).omitted).toBe(true);
    expect(details.async).toMatchObject({ jobId: 'bg_1' });
  });

  it('tool_execution_end：result 已裁剪，后台 detached 判定与文件 locations 不受影响', () => {
    const raw = {
      type: 'tool_execution_end',
      toolCallId: 'call_2',
      toolName: 'edit',
      result: envelope(20_000),
    };
    const { event } = decodeOmpInboundFrame(raw);
    if (event.kind !== 'tool_execution_end') throw new Error(`unexpected kind ${event.kind}`);
    expect(event.text).toBe('syntax ok');
    expect(event.detached).toBe(true); // details.async.state === 'running' 仍然可读
    expect(event.locations).toEqual(['/tmp/a.ts']); // details.resolvedPath 仍然可读
    expect(((event.result as TestEnvelope).details.trace as Record<string, unknown>).omitted).toBe(true);
    expect(event.rawFrame).toBe(raw); // 原始帧引用保留，取证链路不变
  });
});
