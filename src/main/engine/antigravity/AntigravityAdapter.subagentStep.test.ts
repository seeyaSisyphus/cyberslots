/**
 * agy（antigravity headless）子代理卡：跟踪能力标记契约。
 *
 * agy 的异步委派协议面**没有逐子代理终态事件**（headless 不回传内部活动流，结果由主代理
 * 文本转述）—— 派发帧必须带 `bgTracking: 'detached'`，卡面才会如实渲染中性
 * 「已派发 · 不再跟踪」，而不是让用户以为「会等到结果」（判据见 @shared/taskExecBadge）。
 * 同时**刻意不打 background**：没有终态事件驱动的卡一旦被 turn.ended 兜底豁免，就会永远转圈
 *（该兜底收敛正是这类卡的收尾路径）。
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('./resolveAntigravity', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./resolveAntigravity')>();
  return { ...actual, agySupportsGoalCommand: () => true };
});

import type { EngineEvent } from '@shared/types';

import { AntigravityAdapter } from './AntigravityAdapter';

function makeAdapter(): { adapter: AntigravityAdapter; events: EngineEvent[] } {
  const events: EngineEvent[] = [];
  const adapter = new AntigravityAdapter({ cwd: process.cwd(), quietResumeFallback: true }, (e) => events.push(e));
  return { adapter, events };
}

describe('AntigravityAdapter 子代理卡跟踪能力标记', () => {
  it('派发帧带 bgTracking=detached；不带 background（无终态事件，兜底收尾才是它的收尾路径）', () => {
    const { adapter, events } = makeAdapter();
    const step = {
      step_index: 3,
      step_type: 'tool_use',
      subagent_info: { role: 'Explore', conversation_id: 'conv-1' },
      tool_info: { name: 'invoke_subagent', parameters: { task: '盘点 shared 层' } },
    };
    (adapter as unknown as { handleSubagentStep(step: Record<string, unknown>, turnId: number): void })
      .handleSubagentStep(step, 7);

    const upserts = events.filter((e): e is Extract<EngineEvent, { type: 'tool.upsert' }> => e.type === 'tool.upsert');
    const card = upserts.find((e) => e.toolKind === 'task');
    expect(card).toBeTruthy();
    expect(card?.content).toMatchObject({ receipt: true, bgTracking: 'detached' });
    expect(card?.content?.text).toBe('盘点 shared 层');
    expect(card?.content?.background).toBeUndefined();
  });
});
