/** @vitest-environment jsdom */
// 跨主进程 / renderer 的集成用例，放在 test/，避免生产 TS 工程互相引入平台依赖。
import { expect, it } from 'vitest';
import type { UnifiedMessage } from '../src/shared/types';
import { KimiAdapter } from '../src/main/engine/kimi/KimiAdapter';
import { foldMessage } from '../src/renderer/src/store/chatStore';
import { toRemoteMessages } from '../src/main/remote/settingsProjection';

it('Kimi ACP 派发经过归约与远端投影仍是带任务书的 task 卡', () => {
  let messages: UnifiedMessage[] = [];
  const adapter = new KimiAdapter({ cwd: '.' }, (event) => {
    messages = foldMessage(messages, event);
  });
  const internals = adapter as unknown as { onSessionUpdate(n: { update: Record<string, unknown> }): void };
  internals.onSessionUpdate({ update: { sessionUpdate: 'tool_call', toolCallId: 'agent-1', title: 'Agent', kind: 'other' } });
  internals.onSessionUpdate({ update: {
    sessionUpdate: 'tool_call_update', toolCallId: 'agent-1',
    rawInput: { prompt: '审计模块', description: '审计', subagent_type: 'explore' },
  } });
  internals.onSessionUpdate({ update: { sessionUpdate: 'tool_call_update', toolCallId: 'agent-1', status: 'completed' } });
  const remote = toRemoteMessages(messages).find((msg) => msg.kind === 'tool_call');
  expect(remote).toMatchObject({ kind: 'tool_call', toolKind: 'task', task: { taskPrompt: '审计模块', taskPromptTruncated: false } });

  internals.onSessionUpdate({ update: {
    sessionUpdate: 'tool_call', toolCallId: 'plain-1', title: 'Read', kind: 'read', rawInput: { prompt: '普通工具参数' },
  } });
  const plain = toRemoteMessages(messages).filter((msg) => msg.kind === 'tool_call').at(-1);
  expect(plain).toMatchObject({ toolKind: 'read' });
  expect(plain?.kind === 'tool_call' && plain.task).toBeUndefined();
});
