// @vitest-environment jsdom
/**
 * chatStore subagent card content merge：
 *   - task 卡终态 text 覆盖不得清掉 progress.tail
 *   - 后续 progress 追加去重上限 40
 *   - 普通工具卡保持整体替换语义
 */
import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import { foldMessage } from './chatStore';

function taskMsg(content: Extract<UnifiedMessage, { kind: 'tool_call' }>['content']): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: 'm1',
    turnId: 1,
    toolCallId: 'task-1',
    title: 'subagent',
    toolKind: 'task',
    status: 'in_progress',
    content,
    createdAt: 1,
  };
}

describe('foldMessage subagent progress merge', () => {
  it('终态 text 覆盖保留 progress（修复收卡清空 bug）', () => {
    const base = taskMsg({ progress: { line: 'running', tail: ['a', 'b'] } });
    const next = foldMessage([base], { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', status: 'completed', content: { text: 'done' } });
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.text).toBe('done');
    expect(msg.content?.progress?.tail).toEqual(['a', 'b']);
  });

  it('progress 增量追加并去重，上限 40', () => {
    const tail = Array.from({ length: 39 }, (_, i) => `l${i}`);
    const base = taskMsg({ progress: { line: tail[38]!, tail } });
    const next = foldMessage([base], { type: 'tool.upsert', turnId: 1, toolCallId: 'task-1', content: { progress: { line: 'l39', tail: ['l38', 'l39', 'l40'] } } });
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.progress?.tail).toHaveLength(40);
    expect(msg.content?.progress?.tail?.[39]).toBe('l40');
    expect(msg.content?.progress?.tail?.filter((l) => l === 'l38')).toHaveLength(1);
  });

  it('普通工具卡无 progress 时保持整体替换', () => {
    const base: UnifiedMessage = {
      kind: 'tool_call',
      id: 'm2',
      turnId: 1,
      toolCallId: 'bash-1',
      title: 'bash',
      toolKind: 'execute',
      status: 'in_progress',
      content: { text: 'old' },
      createdAt: 1,
    };
    const next = foldMessage([base], { type: 'tool.upsert', turnId: 1, toolCallId: 'bash-1', status: 'completed', content: { text: 'new' } });
    const msg = next[0] as Extract<UnifiedMessage, { kind: 'tool_call' }>;
    expect(msg.content?.text).toBe('new');
  });
});
