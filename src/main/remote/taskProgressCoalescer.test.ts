/**
 * TaskProgressCoalescer — 紧凑指纹与防大串二次拷贝单元测试：
 *  1) 未变更条目不重复进入增量 delta，就地修改（text / output / locations / diff / patch / additions / deletions）准确触发增量；
 *  2) null 与 undefined 在可选文本字段上与投影口径等价；
 *  3) `entryFingerprint` 固定为短指纹字符串，不缓存整段大正文（即使单条含 MB 级正文）。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import type { EngineEventEnvelope, SubagentTranscriptEntry, UnifiedMessage } from '@shared/types';
import type { RemoteTaskProgressEvent } from '@shared/remote';
import { entryFingerprint, TaskProgressCoalescer } from './taskProgressCoalescer';

function taskEnvelope(transcript: SubagentTranscriptEntry[], status: 'in_progress' | 'completed' = 'in_progress'): EngineEventEnvelope {
  const msg: Extract<UnifiedMessage, { kind: 'tool_call' }> = {
    kind: 'tool_call',
    id: 'msg-1',
    turnId: 1,
    toolCallId: 'tc-1',
    toolName: 'Agent',
    toolKind: 'task',
    title: 'Explore',
    status,
    createdAt: 1,
    content: {
      subagent: { transcriptIds: ['sub-1'] },
      progress: { line: 'working', transcript },
    },
  };
  return {
    sessionId: 's1',
    ts: 100,
    event: { type: 'tool.upsert', turnId: 1, toolCallId: 'tc-1', status },
    ops: [{ op: 'put', id: msg.id, afterId: null, msg }],
  };
}

describe('TaskProgressCoalescer compact fingerprint', () => {
  it('entryFingerprint 固定长度，不保留大正文，且能分辨各字段细微变化', () => {
    const bigText = 'X'.repeat(512 * 1024);
    const e1: SubagentTranscriptEntry = { seq: 1, kind: 'tool_result', output: bigText, ok: true, ts: 1 };
    const fp1 = entryFingerprint(e1);
    expect(fp1.length).toBeLessThan(80);

    // 末尾仅修改 1 个字符也要改变指纹
    const e2: SubagentTranscriptEntry = { ...e1, output: `${bigText.slice(0, -1)}Y` };
    expect(entryFingerprint(e2)).not.toBe(fp1);

    // locations / diff / patch / additions / deletions / toolCallId / ts 任意变更即不同
    const baseEdit: SubagentTranscriptEntry = { seq: 2, kind: 'tool_call', toolName: 'edit', toolCallId: 'tc-a', text: 'edit a.ts', ts: 2 };
    const baseFp = entryFingerprint(baseEdit);
    expect(entryFingerprint({ ...baseEdit, locations: ['a.ts'] })).not.toBe(baseFp);
    expect(entryFingerprint({ ...baseEdit, diff: { path: 'a.ts', oldText: '1', newText: '2' } })).not.toBe(baseFp);
    expect(entryFingerprint({ ...baseEdit, patch: '@@' })).not.toBe(baseFp);
    expect(entryFingerprint({ ...baseEdit, additions: 3 })).not.toBe(baseFp);
    expect(entryFingerprint({ ...baseEdit, deletions: 1 })).not.toBe(baseFp);
    expect(entryFingerprint({ ...baseEdit, toolCallId: 'tc-b' })).not.toBe(baseFp);
    expect(entryFingerprint({ ...baseEdit, ts: 99 })).not.toBe(baseFp);
  });

  it('同 seq 仅 toolCallId 或 ts 变更也能进入 delta 推送', () => {
    const pushes: RemoteTaskProgressEvent[] = [];
    vi.useFakeTimers();
    try {
      const coalescer = new TaskProgressCoalescer({
        pushInvalidate: vi.fn(),
        pushTaskProgress: (p) => pushes.push(p),
      });
      const e1: SubagentTranscriptEntry = { seq: 1, kind: 'tool_call', toolName: 'Read', toolCallId: 'c1', text: 'Read', ts: 10 };
      coalescer.noteToolUpsert(taskEnvelope([e1]), 'tc-1');
      vi.advanceTimersByTime(250);
      expect(pushes).toHaveLength(1);

      coalescer.noteToolUpsert(taskEnvelope([{ ...e1, toolCallId: 'c1-v2', ts: 20 }]), 'tc-1');
      vi.advanceTimersByTime(250);
      expect(pushes).toHaveLength(2);
      expect(pushes[1]!.transcript).toHaveLength(1);
      expect(pushes[1]!.transcript![0]).toMatchObject({ seq: 1, toolCallId: 'c1-v2', ts: 20 });
      coalescer.dropSession('s1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('pushTaskProgress 返回 false 时保留 pending 并在下次周期重试，不提前写 sentByCard', () => {
    const pushes: RemoteTaskProgressEvent[] = [];
    let allowSend = false;
    vi.useFakeTimers();
    try {
      const coalescer = new TaskProgressCoalescer({
        pushInvalidate: vi.fn(),
        pushTaskProgress: (p) => {
          if (!allowSend) return false;
          pushes.push(p);
          return true;
        },
      });
      const entry: SubagentTranscriptEntry = { seq: 1, kind: 'text', text: 'done', ts: 1 };
      coalescer.noteToolUpsert(taskEnvelope([entry], 'completed'), 'tc-1');
      expect(pushes).toHaveLength(0);

      // 下一拍仍然阻断
      vi.advanceTimersByTime(250);
      expect(pushes).toHaveLength(0);

      // 通路恢复后重试发出并携带完整的 seq=1
      allowSend = true;
      vi.advanceTimersByTime(250);
      expect(pushes).toHaveLength(1);
      expect(pushes[0]!.transcript?.map((e) => e.seq)).toEqual([1]);
      coalescer.dropSession('s1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('pushInvalidate 返回 false 时按 ACTIVITY_MIN_INTERVAL_MS 退避重试，绝不 0ms 自旋', () => {
    let allow = false;
    const calls: string[] = [];
    vi.useFakeTimers();
    try {
      const coalescer = new TaskProgressCoalescer({
        pushInvalidate: (sid) => {
          calls.push(sid);
          return allow;
        },
        pushTaskProgress: vi.fn(),
      });
      coalescer.noteActivityInvalidate('s1');
      // 首次 last=0 立即（0ms）触发第 1 次失败并记录本次时间戳
      vi.advanceTimersByTime(50);
      expect(calls).toHaveLength(1);

      // 接下来 500ms 内不得 0ms 自旋重触发，需等满下一个 1500ms 周期
      vi.advanceTimersByTime(500);
      expect(calls).toHaveLength(1);

      allow = true;
      vi.advanceTimersByTime(1_100);
      expect(calls).toHaveLength(2);
      coalescer.dropSession('s1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('只把变化的 seq 送入 delta，未变化大条目零重复发送', () => {
    const pushes: RemoteTaskProgressEvent[] = [];

    const hugeEntry: SubagentTranscriptEntry = {
      seq: 1,
      kind: 'tool_result',
      output: 'A'.repeat(200_000),
      ok: true,
      ts: 1,
    };
    const completedEnv = taskEnvelope([
      { ...hugeEntry },
      { seq: 2, kind: 'text', text: 'final answer', ts: 2 },
    ], 'completed');

    vi.useFakeTimers();
    try {
      const coalescer = new TaskProgressCoalescer({
        pushInvalidate: vi.fn(),
        pushTaskProgress: (p) => pushes.push(p),
      });
      coalescer.noteToolUpsert(taskEnvelope([hugeEntry]), 'tc-1');
      vi.advanceTimersByTime(250);
      expect(pushes).toHaveLength(1);
      expect(pushes[0]!.transcript?.map((e) => e.seq)).toEqual([1]);

      coalescer.noteToolUpsert(completedEnv, 'tc-1');
      expect(pushes).toHaveLength(2);
      expect(pushes[1]!.transcript?.map((e) => e.seq)).toEqual([2]);
      coalescer.dropSession('s1');
    } finally {
      vi.useRealTimers();
    }
  });
});
