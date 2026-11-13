/**
 * opencodeTap 单测 —— SSE 事件流接运行期采集。
 * 关键：事件 type 必须保留（排障要看事件种类），data 里的正文交给 recorder 脱敏。
 */
import { describe, expect, it, vi } from 'vitest';

import { createOpencodeRuntimeTap } from './opencodeTap';
import { RuntimeWireRecorder } from './recorder';

describe('createOpencodeRuntimeTap', () => {
  it('SSE 事件记成 ws:in，type 原样、data 原样交出（脱敏在 recorder 层）', () => {
    const record = vi.fn();
    const tap = createOpencodeRuntimeTap({ record });
    tap.onSseTap({ type: 'message_update', data: { text: '敏感正文', seq: 3 } });
    tap.onSseTap({ type: 'session.idle', data: {} });
    expect(record).toHaveBeenNthCalledWith(1, 'ws', 'in', {
      type: 'message_update',
      data: { text: '敏感正文', seq: 3 },
    });
    expect(record).toHaveBeenNthCalledWith(2, 'ws', 'in', { type: 'session.idle', data: {} });
  });

  it('★ 与真实 RuntimeWireRecorder 组合后：type 保留、text 变占位、数字保留', () => {
    const recorder = new RuntimeWireRecorder({ engine: 'opencode' });
    const tap = createOpencodeRuntimeTap(recorder);
    tap.onSseTap({ type: 'message_update', data: { text: 'secret body ' + 'x'.repeat(38), seq: 7 } });
    const frames = recorder.snapshot();
    expect(frames).toHaveLength(1);
    expect(frames[0]?.channel).toBe('ws');
    expect(frames[0]?.direction).toBe('in');
    expect(frames[0]?.payload).toEqual({
      type: 'message_update',
      data: { text: '<text:length=50>', seq: 7 },
    });
  });

  it('采集器抛错时隔离失败，不中断 SSE 回调', () => {
    const tap = createOpencodeRuntimeTap({
      record: () => {
        throw new Error('disk full');
      },
    });
    expect(() => tap.onSseTap({ type: 'session.idle', data: {} })).not.toThrow();
  });
});
