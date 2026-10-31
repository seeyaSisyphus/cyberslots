import { describe, expect, it } from 'vitest';

import { decideSubagentPlacement, mapTaskTerminal, titleForSubagent, type KapSubagentPolicyInput } from './kapSubagentPolicy';

function input(over: Partial<KapSubagentPolicyInput> = {}): KapSubagentPolicyInput {
  return {
    agentId: 'child-1',
    subagentName: 'explore',
    description: '查找代码',
    taskDetached: false,
    parentToolCallId: 'tc-parent',
    parentFrameAgentId: 'main',
    swarmRole: 'child',
    parentCardTaken: false,
    knownParentTool: true,
    legacy: false,
    ...over,
  };
}

describe('kapSubagentPolicy 五类边界（唯一判定源）', () => {
  it('前台单个 child → merge-parent，title=name · description，runInBackground=false', () => {
    const result = decideSubagentPlacement(input());
    expect(result).toMatchObject({
      placement: 'merge-parent',
      toolCallId: 'tc-parent',
      parentToolCallId: 'tc-parent',
      runInBackground: false,
      reason: 'foreground-child',
      title: 'explore · 查找代码',
    });
    expect(result.profile).toBeUndefined();
  });

  it('后台 child（detached）仍归并，但 runInBackground=true', () => {
    const result = decideSubagentPlacement(input({ taskDetached: true }));
    expect(result).toMatchObject({
      placement: 'merge-parent',
      toolCallId: 'tc-parent',
      runInBackground: true,
      reason: 'background-child',
    });
  });

  it('swarm member 恒独立，即使父帧 main 且父卡未占；父 toolCallId 绝不下传', () => {
    const result = decideSubagentPlacement(input({ swarmRole: 'member', swarmIndex: 1 }));
    expect(result).toMatchObject({
      placement: 'independent',
      toolCallId: 'subagent:child-1',
      runInBackground: true,
      reason: 'swarm-member',
      title: '#02 explore · 查找代码',
    });
    expect(result.parentToolCallId).toBeUndefined();
  });

  it('嵌套（parentInMainTimeline=false）→ independent，parentToolCallId 不下传', () => {
    const result = decideSubagentPlacement(input({ parentFrameAgentId: undefined, parentInMainTimeline: false }));
    expect(result).toMatchObject({ placement: 'independent', reason: 'nested' });
  });

  it('嵌套（父帧在 child agent）→ independent，parentToolCallId 不下传', () => {
    const result = decideSubagentPlacement(input({ parentFrameAgentId: 'child-parent', swarmRole: 'child' }));
    expect(result).toMatchObject({
      placement: 'independent',
      toolCallId: 'subagent:child-1',
      reason: 'nested',
    });
    expect(result.parentToolCallId).toBeUndefined();
  });

  it('旧引擎无 parentToolCallId → independent(legacy-no-parent)；旧引擎有父调用保留 adopt', () => {
    const legacyNoParent = decideSubagentPlacement(
      input({ legacy: true, parentToolCallId: undefined, parentFrameAgentId: undefined, knownParentTool: false }),
    );
    expect(legacyNoParent).toMatchObject({
      placement: 'independent',
      toolCallId: 'subagent:child-1',
      reason: 'legacy-no-parent',
    });

    const legacyUnknown = decideSubagentPlacement(
      input({ legacy: true, parentFrameAgentId: undefined, knownParentTool: false }),
    );
    expect(legacyUnknown).toMatchObject({ placement: 'independent', reason: 'legacy-no-parent' });

    const legacyAdopt = decideSubagentPlacement(
      input({ legacy: true, parentFrameAgentId: undefined, taskDetached: true }),
    );
    expect(legacyAdopt).toMatchObject({
      placement: 'merge-parent',
      toolCallId: 'tc-parent',
      reason: 'background-child',
    });
  });

  it('同父第二子代理 parentCardTaken → independent(parent-taken)', () => {
    const result = decideSubagentPlacement(input({ parentCardTaken: true }));
    expect(result).toMatchObject({
      placement: 'independent',
      toolCallId: 'subagent:child-1',
      reason: 'parent-taken',
    });
    expect(result.parentToolCallId).toBeUndefined();
  });

  it('v2 无父 ref（parentToolCallId 缺失或 knownParentTool=false）→ independent(no-ref)', () => {
    expect(decideSubagentPlacement(input({ parentToolCallId: undefined, knownParentTool: false }))).toMatchObject({
      placement: 'independent',
      reason: 'no-ref',
    });
    expect(decideSubagentPlacement(input({ knownParentTool: false }))).toMatchObject({
      placement: 'independent',
      reason: 'no-ref',
    });
    // 迟到 ref 不会再归并：同样输入仍走 no-ref（调用方只 audit）。
    expect(decideSubagentPlacement(input({ parentToolCallId: 'late-tc', knownParentTool: false })).reason).toBe('no-ref');
    expect(
      decideSubagentPlacement(
        input({ parentToolCallId: undefined, parentFrameAgentId: undefined, parentInMainTimeline: false, knownParentTool: false }),
      ).reason,
    ).toBe('nested');
  });
});

describe('kapSubagentPolicy 标题 / tower profile / 无 name 降级', () => {
  it('tower-worker 原样返回 profile，标题本地化为塔任务并保留 description', () => {
    const result = decideSubagentPlacement(
      input({ subagentName: 'tower-worker', description: 'm1 worker: 标题', taskDetached: true }),
    );
    expect(result.profile).toBe('tower-worker');
    expect(result.title).toBe('塔任务 · m1 worker: 标题');
    expect(result.placement).toBe('merge-parent');
  });

  it('name 缺失用 description；两者都缺失用兜底文案，绝不显示裸 agentId', () => {
    expect(titleForSubagent({ description: '只给了描述' })).toBe('只给了描述');
    const fallback = titleForSubagent({});
    expect(fallback).toBe('子代理任务');
    expect(fallback.includes('child-1')).toBe(false);
    expect(titleForSubagent({ name: '', description: '' })).toBe('子代理任务');
  });

  it('swarmIndex 只做展示序号：0 → #01，未提供不补 #00', () => {
    expect(titleForSubagent({ name: 'explore', swarmIndex: 0 })).toBe('#01 explore');
    expect(titleForSubagent({ name: 'explore' })).toBe('explore');
  });
});

describe('kapSubagentPolicy task 终态映射', () => {
  it('completed→completed；failed/timed_out/lost→failed；killed→cancelled；running/未知→undefined', () => {
    expect(mapTaskTerminal('completed')).toBe('subagent.completed');
    expect(mapTaskTerminal('failed')).toBe('subagent.failed');
    expect(mapTaskTerminal('timed_out')).toBe('subagent.failed');
    expect(mapTaskTerminal('lost')).toBe('subagent.failed');
    expect(mapTaskTerminal('killed')).toBe('subagent.cancelled');
    expect(mapTaskTerminal('running')).toBeUndefined();
    expect(mapTaskTerminal('something-new' as never)).toBeUndefined();
  });
});
