/**
 * `agentStateOfToolStatus`（卡级 `ToolCallStatus` → 子代理状态词汇）单测。
 *
 * 覆盖两个出口：① 六个 `ToolCallStatus` 全部一一映射（`proposed` 按排队中呈现）；
 * ② 缺省 / 类型外的未知状态 → `undefined`（调用端据此不挂徽标，绝不猜状态）。
 * 任一分支被删掉或映射写错，本组用例立即变红。
 */
import { describe, expect, it } from 'vitest';

import { agentStateOfToolStatus } from './agentState';
import type { ToolCallStatus } from './types';

describe('agentStateOfToolStatus 卡级执行状态归一', () => {
  it('六个 ToolCallStatus 一一映射到 WorkflowAgentState', () => {
    expect(agentStateOfToolStatus('in_progress')).toBe('running');
    expect(agentStateOfToolStatus('pending')).toBe('queued');
    // 尚未获批 ≠ 在跑，也还不是终态：按「排队中」呈现（大窗徽标与卡头同词）。
    expect(agentStateOfToolStatus('proposed')).toBe('queued');
    expect(agentStateOfToolStatus('completed')).toBe('done');
    expect(agentStateOfToolStatus('failed')).toBe('failed');
    // 注意拼写：数据层是 `canceled`（单 l），展示词汇是 `cancelled`（双 l）。
    expect(agentStateOfToolStatus('canceled')).toBe('cancelled');
  });

  it('缺省 / 未知状态 → undefined（不猜状态，徽标不挂）', () => {
    expect(agentStateOfToolStatus(undefined)).toBeUndefined();
    // 数据层未来若新增状态，类型外取值也不得凭空造一个词（防「看着像权威」的误标）。
    expect(agentStateOfToolStatus('unknown' as ToolCallStatus)).toBeUndefined();
  });
});
