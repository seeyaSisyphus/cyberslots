/** @vitest-environment jsdom */
// 跨主进程 / renderer 的集成用例，放在 test/，避免生产 TS 工程互相引入平台依赖。
import { expect, it } from 'vitest';
import type { UnifiedMessage } from '../src/shared/types';
import { foldMessages as foldMessage } from '../src/shared/messageFold';
import { toRemoteMessages } from '../src/main/remote/settingsProjection';

/** 任务书（taskPrompt）从适配层事件 → foldMessage → 远端投影的端到端保真。
 *  原用例经已删除的 Kimi ACP 适配器驱动；此处改为直接喂工具卡事件 —— 被测的
 *  契约（归约与投影不丢 taskPrompt）与是哪个引擎产出无关。 */
it('派发任务书经过归约与远端投影仍是带任务书的 task 卡', () => {
  let messages: UnifiedMessage[] = [];
  const emit = (event: Parameters<typeof foldMessage>[1]): void => {
    messages = foldMessage(messages, event);
  };
  emit({ type: 'tool.upsert', turnId: 1, toolCallId: 'agent-1', title: '审计', toolKind: 'task' });
  emit({
    type: 'tool.upsert',
    turnId: 1,
    toolCallId: 'agent-1',
    content: { taskPrompt: '审计模块', taskPromptTruncated: false, subagent: { agentType: 'explore' } },
  });
  emit({ type: 'tool.upsert', turnId: 1, toolCallId: 'agent-1', status: 'completed' });

  const remote = toRemoteMessages(messages).find((msg) => msg.kind === 'tool_call');
  expect(remote).toMatchObject({
    kind: 'tool_call',
    toolKind: 'task',
    task: { taskPrompt: '审计模块', taskPromptTruncated: false },
  });

  emit({ type: 'tool.upsert', turnId: 1, toolCallId: 'plain-1', title: 'Read', toolKind: 'read' });
  const plain = toRemoteMessages(messages).filter((msg) => msg.kind === 'tool_call').at(-1);
  expect(plain).toMatchObject({ toolKind: 'read' });
  expect(plain?.kind === 'tool_call' && plain.task).toBeUndefined();
});
