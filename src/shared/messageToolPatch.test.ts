import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from './types';
import {
  applyToolCallPatch,
  diffToolCall,
  planEntriesEqual,
  shallowObjectEqual,
  stringArrayEqual,
  valuesEqual,
  type ToolCallMessage,
} from './messageToolPatch';

function tool(over: Partial<ToolCallMessage> = {}): ToolCallMessage {
  return {
    kind: 'tool_call',
    id: 'm1',
    turnId: 1,
    toolCallId: 'tc1',
    title: 'Read',
    toolKind: 'read',
    status: 'in_progress',
    createdAt: 1,
    content: { progress: { line: 'a' } },
    ...over,
  };
}

describe('messageToolPatch · 等价判据', () => {
  it('valuesEqual：原始值、数组、对象、undefined 缺键与深度上限', () => {
    expect(valuesEqual(1, 1)).toBe(true);
    expect(valuesEqual(1, '1')).toBe(false);
    expect(valuesEqual(null, null)).toBe(true);
    expect(valuesEqual(null, {})).toBe(false);
    expect(valuesEqual([1, 2], [1, 2])).toBe(true);
    expect(valuesEqual([1, 2], [1, 3])).toBe(false);
    expect(valuesEqual([1], [1, 2])).toBe(false);
    expect(valuesEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(valuesEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);
    expect(valuesEqual({ a: { b: { c: 1 } } }, { a: { b: { c: 1 } } })).toBe(true);

    let deepA: Record<string, unknown> = { v: 1 };
    let deepB: Record<string, unknown> = { v: 1 };
    for (let i = 0; i < 7; i++) {
      deepA = { child: deepA };
      deepB = { child: deepB };
    }
    expect(valuesEqual(deepA, deepB)).toBe(false);
  });

  it('shallowObjectEqual / stringArrayEqual / planEntriesEqual', () => {
    expect(shallowObjectEqual(1, 1)).toBe(true);
    expect(shallowObjectEqual(null, {})).toBe(false);
    expect(shallowObjectEqual({ a: 1 }, { a: 1 })).toBe(true);
    expect(shallowObjectEqual({ a: {} }, { a: {} })).toBe(false);
    expect(shallowObjectEqual({ a: 1, b: undefined }, { a: 1 })).toBe(true);
    expect(shallowObjectEqual({ a: 1 }, { a: 1, b: 2 })).toBe(false);

    const arr = ['a'];
    expect(stringArrayEqual(arr, arr)).toBe(true);
    expect(stringArrayEqual(undefined, undefined)).toBe(true);
    expect(stringArrayEqual(undefined, [])).toBe(false);
    expect(stringArrayEqual(['a'], ['a'])).toBe(true);
    expect(stringArrayEqual(['a'], ['a', 'b'])).toBe(false);
    expect(stringArrayEqual(['a'], ['b'])).toBe(false);

    const plan = [{ content: 'x', status: 'pending', priority: 'high' }] as never;
    expect(planEntriesEqual(plan, plan)).toBe(true);
    expect(planEntriesEqual(plan, [{ content: 'x', status: 'pending', priority: 'high' }] as never)).toBe(true);
    expect(planEntriesEqual(plan, [] as never)).toBe(false);
    expect(
      planEntriesEqual(plan, [{ content: 'y', status: 'pending', priority: 'high' }] as never),
    ).toBe(false);
    expect(
      planEntriesEqual(plan, [{ content: 'x', status: 'done', priority: 'high' }] as never),
    ).toBe(false);
    expect(
      planEntriesEqual(plan, [{ content: 'x', status: 'pending', priority: 'low' }] as never),
    ).toBe(false);
  });
});

describe('messageToolPatch · diff 与 apply', () => {
  it('diffToolCall：非 tool / 缺 content / 无增量字段 / 标识变化 / 未知键变化均回退 undefined', () => {
    expect(diffToolCall({ kind: 'plan' } as UnifiedMessage, tool())).toBeUndefined();
    expect(diffToolCall(tool(), { kind: 'plan' } as UnifiedMessage)).toBeUndefined();
    expect(diffToolCall(tool({ content: undefined }), tool())).toBeUndefined();
    expect(
      diffToolCall(
        tool({ content: { text: 'a' } }),
        tool({ content: { text: 'b' } }),
      ),
    ).toBeUndefined();
    expect(diffToolCall(tool(), tool({ id: 'm2' }))).toBeUndefined();
    expect(diffToolCall(tool(), tool({ turnId: 2 }))).toBeUndefined();
    expect(diffToolCall(tool(), tool({ toolCallId: 'tc2' }))).toBeUndefined();
    expect(diffToolCall(tool(), tool({ createdAt: 2 }))).toBeUndefined();
    expect(
      diffToolCall(
        { ...tool(), extra: 1 } as ToolCallMessage,
        { ...tool(), extra: 2 } as ToolCallMessage,
      ),
    ).toBeUndefined();
  });

  it('diffToolCall：顶层字段与 content 的 set/unset', () => {
    const base = tool({ toolName: 'read', locations: ['/a'], durationMs: 10, content: { text: 'old', exitCode: 1, progress: { line: 'a' } } });
    const next = tool({ title: 'Write', toolKind: 'edit', status: 'completed', toolName: undefined, locations: undefined, durationMs: undefined, content: { text: 'new', progress: { line: 'a' } } });
    const patch = diffToolCall(base, next)!;
    expect(patch).toMatchObject({
      title: 'Write',
      toolKind: 'edit',
      status: 'completed',
      unsetFields: ['toolName', 'locations', 'durationMs'],
      contentSet: { text: 'new' },
      contentUnset: ['exitCode'],
    });
    const applied = applyToolCallPatch(base, patch, true);
    expect(applied).toEqual(next);
  });

  it('diffToolCall：progress unset / replace / 增量与 apply 还原', () => {
    const withProgress = tool({ content: { text: 't', progress: { line: 'a', tail: ['x', 'y'], events: [{ kind: 'text', title: 'e1', ts: 1 }, { kind: 'text', title: 'e2', ts: 2 }], transcript: [{ seq: 1, kind: 'text', text: 'a', ts: 1 }, { seq: 2, kind: 'text', text: 'b', ts: 2 }], transcriptRef: 'r', transcriptCount: 2 } } });

    const unsetPatch = diffToolCall(withProgress, tool({ content: { text: 't' } }))!;
    expect(unsetPatch.unsetProgress).toBe(true);
    expect(applyToolCallPatch(withProgress, unsetPatch, true)).toEqual(tool({ content: { text: 't' } }));

    const replacePatch = diffToolCall(tool({ content: { text: 't' } }), withProgress)!;
    expect(replacePatch.replaceProgress).toEqual(withProgress.content?.progress);
    expect(applyToolCallPatch(tool({ content: { text: 't' } }), replacePatch, true)).toEqual(withProgress);

    const next = tool({
      content: {
        text: 't',
        progress: {
          line: 'b',
          activity: { alive: true } as never,
          tail: ['y', 'z'],
          events: [{ kind: 'text', title: 'e2', ts: 2 }, { kind: 'text', title: 'e3', ts: 3 }],
          transcript: [{ seq: 1, kind: 'text', text: 'ab', ts: 1 }, { seq: 2, kind: 'text', text: 'b', ts: 2 }, { seq: 3, kind: 'text', text: 'c', ts: 3 }],
          transcriptRef: 'r2',
          transcriptCount: 3,
        },
      },
    });
    const patch = diffToolCall(withProgress, next)!;
    expect(patch.progress).toBeDefined();
    expect(patch.progress?.line).toBe('b');
    expect(patch.progress?.tailDrop).toBe(1);
    expect(patch.progress?.tailAppend).toEqual(['z']);
    expect(patch.progress?.eventsDrop).toBe(1);
    expect(patch.progress?.eventsAppend).toHaveLength(1);
    expect(patch.progress?.transcriptAppend?.[0]).toMatchObject({ seq: 1, field: 'text', delta: 'b' });
    expect(patch.progress?.transcriptUpsert?.[0]).toMatchObject({ seq: 3 });
    expect(patch.progress?.transcriptRef).toBe('r2');
    expect(patch.progress?.transcriptCount).toBe(3);
    expect(applyToolCallPatch(withProgress, patch, true)).toEqual(next);
  });

  it('applyToolCallPatch：unset progress 字段、contentUnset 与 strict 校验', () => {
    const base = tool({
      content: {
        text: 't',
        progress: { line: 'a', activity: { alive: true } as never, tail: ['x'], events: [], transcript: [{ seq: 1, kind: 'text', text: 'a', ts: 1 }], transcriptRef: 'r', transcriptCount: 1 },
      },
    });
    const applied = applyToolCallPatch(
      base,
      {
        contentUnset: ['text'],
        progress: {
          unsetLine: true,
          unsetActivity: true,
          unsetTail: true,
          unsetEvents: true,
          unsetTranscript: true,
          unsetTranscriptRef: true,
          unsetTranscriptCount: true,
        },
      },
      true,
    );
    expect(applied.content).toEqual({ progress: {} });

    expect(() =>
      applyToolCallPatch(base, { progress: { transcriptAppend: [{ seq: 9, field: 'text', delta: 'x' }] } }, true),
    ).toThrow(/not found/);
    expect(() =>
      applyToolCallPatch(base, { progress: { transcriptAppend: [{ seq: 1, field: 'output', delta: 'x' }] } }, true),
    ).toThrow(/not string/);
    expect(
      applyToolCallPatch(base, { progress: { transcriptAppend: [{ seq: 9, field: 'text', delta: 'x' }] } }, false),
    ).toEqual(base);
  });
});
