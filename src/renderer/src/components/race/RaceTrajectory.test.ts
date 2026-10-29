// @vitest-environment jsdom
/**
 * RaceTrajectory 纯函数测试：
 * - 消息流 → 事件流（user/text/thinking/tool/system/turn_end）
 * - turn_end 的 usage/duration 进入检视器数据
 * - tool 事件标题优先 engine 原始工具名，detail 带路径/耗时
 * - 空流 / undefined 返回空
 */

import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { buildRaceTrajectory } from './RaceTrajectory';

function msg(overrides: Partial<UnifiedMessage>): UnifiedMessage {
  return overrides as UnifiedMessage;
}

describe('RaceTrajectory · buildRaceTrajectory', () => {
  it('按 createdAt 顺序保留六类事件', () => {
    const events = buildRaceTrajectory([
      msg({ kind: 'user', id: 'u1', turnId: 1, text: '读一下订单模块', createdAt: 1 }),
      msg({ kind: 'thinking', id: 't1', turnId: 1, text: '先看目录', streaming: false, createdAt: 2 }),
      msg({ kind: 'tool_call', id: 'c1', turnId: 1, toolCallId: 'x', title: 'Bash', toolName: 'glob', toolKind: 'search', status: 'completed', createdAt: 3 }),
      msg({ kind: 'text', id: 'a1', turnId: 1, text: '读完了', streaming: false, createdAt: 4 }),
      msg({ kind: 'system', id: 's1', turnId: 1, text: 'plan mode on', createdAt: 5 }),
      msg({ kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'completed', durationMs: 3000, apiDurationMs: 2400, usage: { inputTokens: 10, outputTokens: 20, cachedInputTokens: 3 }, createdAt: 6 }),
    ]);
    expect(events.map((e) => e.kind)).toEqual(['user', 'thinking', 'tool', 'text', 'system', 'turn_end']);
    expect(events[2]!.title).toBe('glob');
    expect(events[5]!.durationMs).toBe(3000);
    expect(events[5]!.inputTokens).toBe(10);
    expect(events[5]!.outputTokens).toBe(20);
    expect(events[5]!.cachedTokens).toBe(3);
    expect(events[5]!.apiDurationMs).toBe(2400);
  });

  it('tool 事件 title 缺省回退 ACP 展示名；detail 汇总位置与耗时', () => {
    const events = buildRaceTrajectory([
      msg({
        kind: 'tool_call',
        id: 'c1',
        turnId: 1,
        toolCallId: 'x',
        title: 'Read file',
        toolKind: 'read',
        status: 'completed',
        locations: ['src/a.ts'],
        durationMs: 45,
        createdAt: 1,
      }),
    ]);
    expect(events[0]!.title).toBe('Read file');
    expect(events[0]!.detail).toContain('src/a.ts');
    expect(events[0]!.detail).toContain('45ms');
  });

  it('forkSeedCount 之前的宿主历史不进入轨迹与用量检视', () => {
    const events = buildRaceTrajectory([
      msg({ kind: 'user', id: 'host', turnId: 1, text: 'HOST_MUST_HIDE', createdAt: 1 }),
      msg({ kind: 'turn_end', id: 'host-end', turnId: 1, stopReason: 'end_turn', usage: { inputTokens: 999, outputTokens: 999 }, createdAt: 2 }),
      msg({ kind: 'user', id: 'task', turnId: 2, text: '真实任务', createdAt: 3 }),
    ], 2);
    expect(events.map((event) => event.id)).toEqual(['task']);
    expect(events[0]?.inputTokens).toBeUndefined();
  });

  it('忽略 turn_end 之外不关心的消息；空流/undefined 返回空数组', () => {
    expect(buildRaceTrajectory(undefined)).toEqual([]);
    expect(buildRaceTrajectory([])).toEqual([]);
    expect(
      buildRaceTrajectory([
        msg({ kind: 'permission', id: 'p1', turnId: 1, requestId: 'r', title: 'ask', options: [], createdAt: 1 }),
      ]),
    ).toEqual([]);
  });
});
