import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import { buildTurnConclusions, getTurnConclusion } from './turnConclusion';

let nextId = 0;

function text(turnId: number, body: string, planDoc = false): Extract<UnifiedMessage, { kind: 'text' }> {
  return {
    kind: 'text',
    id: `m${nextId++}`,
    turnId,
    text: body,
    streaming: false,
    createdAt: nextId,
    planDoc,
  };
}

function thinking(turnId: number): UnifiedMessage {
  return {
    kind: 'thinking',
    id: `m${nextId++}`,
    turnId,
    text: 'internal reasoning',
    streaming: false,
    createdAt: nextId,
  };
}

function tool(turnId: number, toolName = 'grep'): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: `m${nextId++}`,
    turnId,
    toolCallId: `t${nextId}`,
    title: toolName,
    toolKind: 'search',
    toolName,
    status: 'completed',
    createdAt: nextId,
  };
}

function turnEnd(turnId: number): Extract<UnifiedMessage, { kind: 'turn_end' }> {
  return {
    kind: 'turn_end',
    id: `end-${nextId++}`,
    turnId,
    stopReason: 'end_turn',
    createdAt: nextId,
  };
}

describe('buildTurnConclusions（Worked for 外最终结论提取）', () => {
  it('只取最后一个过程块之后的 trailing text，丢弃折叠区内的中间陈述', () => {
    const messages = [
      text(1, '中间陈述'),
      thinking(1),
      tool(1),
      text(1, '最终结论'),
      turnEnd(1),
    ];
    const end = messages[4] as Extract<UnifiedMessage, { kind: 'turn_end' }>;
    expect(getTurnConclusion(messages, end)).toBe('最终结论');
  });

  it('没有过程块时，该回合所有正文都是可见结论', () => {
    const messages = [text(1, '第一段结论'), text(1, '第二段结论'), turnEnd(1)];
    const end = messages[2] as Extract<UnifiedMessage, { kind: 'turn_end' }>;
    expect(getTurnConclusion(messages, end)).toBe('第一段结论\n\n第二段结论');
  });

  it('过程块之后没有 trailing text 时返回空字符串', () => {
    const messages = [text(1, '只有过程陈述'), tool(1), turnEnd(1)];
    const end = messages[2] as Extract<UnifiedMessage, { kind: 'turn_end' }>;
    expect(getTurnConclusion(messages, end)).toBe('');
  });

  it('turnId 重用时按“代”隔离，不混入上一代结论', () => {
    const end0 = turnEnd(1);
    const messages = [
      text(1, '上一代中间陈述'),
      tool(1),
      end0,
      text(1, '本代中间陈述'),
      tool(1),
      text(1, '本代最终结论'),
      turnEnd(1),
    ];
    const end1 = messages[6] as Extract<UnifiedMessage, { kind: 'turn_end' }>;
    expect(getTurnConclusion(messages, end0)).toBe('');
    expect(getTurnConclusion(messages, end1)).toBe('本代最终结论');
  });

  it('todo 工具不算过程分界，计划文档和空正文不进入最终结论', () => {
    const messages = [
      text(1, '开头陈述'),
      tool(1, 'todo_write'),
      text(1, '计划内容', true),
      text(1, '   '),
      text(1, '可见结论'),
      turnEnd(1),
    ];
    const end = messages[5] as Extract<UnifiedMessage, { kind: 'turn_end' }>;
    expect(getTurnConclusion(messages, end)).toBe('开头陈述\n\n可见结论');
    expect(buildTurnConclusions(messages).get(end.id)).toBe('开头陈述\n\n可见结论');
  });

  it('带 continuedAfterStop 的完整方案 + todo_reminder 清理 + 补充说明，合并两段可见结论', () => {
    const fullPlan: UnifiedMessage = {
      ...text(1, '完整方案正文'),
      continuedAfterStop: 'todo_reminder',
    };
    const messages = [
      tool(1, 'bash'),
      fullPlan,
      thinking(1),
      tool(1, 'todo'),
      text(1, '补充说明'),
      turnEnd(1),
    ];
    const end = messages[5] as Extract<UnifiedMessage, { kind: 'turn_end' }>;
    expect(getTurnConclusion(messages, end)).toBe('完整方案正文\n\n补充说明');
  });
});
