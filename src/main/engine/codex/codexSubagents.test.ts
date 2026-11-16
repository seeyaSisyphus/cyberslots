import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { CodexSubagents, type CodexBgEmitPayload, type CodexSubagentsHost } from './codexSubagents';

function createHost(): {
  host: CodexSubagentsHost;
  events: EngineEvent[];
  bgStatuses: CodexBgEmitPayload[];
} {
  const events: EngineEvent[] = [];
  const bgStatuses: CodexBgEmitPayload[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'codex-subagents-test',
    engine: 'codex',
    emit: (ev) => events.push(ev),
    toolCardOptions: { getCwd: () => '/repo', cleanTitle: 'execute-only' },
  });
  const toolCards = kernel.toolCards;
  const host: CodexSubagentsHost = {
    ingest: (frame) => kernel.ingest(frame),
    toolCards,
    emitBackgroundStatus: (status) => bgStatuses.push(status),
    emitTaskCardOpen: (card) =>
      toolCards.emitOpen({
        turnId: card.turnId,
        toolCallId: card.toolCallId,
        mode: 'patch',
        title: card.title,
        toolName: 'subagent',
        toolKind: 'task',
        status: 'in_progress',
        content: card.content,
      }),
    captureTaskPrompt: () => undefined,
    getCwd: () => '/repo',
    getThreadId: () => 'main-thread',
    getTurnId: () => 2,
    getModelId: () => 'gpt-5',
    isDisposed: () => false,
    requireRpc: () => {
      throw new Error('rpc not expected');
    },
  };
  return { host, events, bgStatuses };
}

describe('CodexSubagents', () => {
  it('opens and closes subagent card from collab tool call and tracks child usage', () => {
    const { host, events } = createHost();
    const subagents = new CodexSubagents(host, { reviewer: 'gpt-5-mini' });

    subagents.handleCollabToolCall(
      {
        id: 'collab-1',
        tool: 'spawn_agent',
        status: 'inProgress',
        prompt: 'Inspect parser edge cases',
        receiverThreadIds: ['sub-1'],
        model: 'gpt-5-mini',
      },
      'collab-1',
      2,
    );

    expect(events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'subagent:sub-1')).toBe(true);

    subagents.onSubagentNotification('sub-1', 'thread/tokenUsage/updated', {
      threadId: 'sub-1',
      tokenUsage: {
        last: { inputTokens: 80, cachedInputTokens: 10, outputTokens: 20 },
        total: { inputTokens: 80, cachedInputTokens: 10, outputTokens: 20 },
      },
    });
    subagents.onSubagentNotification('sub-1', 'item/completed', {
      threadId: 'sub-1',
      item: { type: 'agentMessage', text: 'All good.' },
    });
    subagents.onSubagentNotification('sub-1', 'turn/completed', {
      threadId: 'sub-1',
      turn: { status: 'completed' },
    });

    const merged = subagents.mergeSubagentUsage({
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 30,
      totalTokens: 130,
    });
    expect(merged).toMatchObject({
      inputTokens: 180,
      cachedInputTokens: 10,
      outputTokens: 50,
      totalTokens: 230,
    });
    subagents.dispose();
  });

  it('tracks guardian threads and v1 subagent activity paths', () => {
    const { host, events } = createHost();
    const subagents = new CodexSubagents(host);

    subagents.onSubagentNotification('guard-1', 'thread/started', {
      thread: { source: { subAgent: { other: 'guardian' } } },
    });
    expect(subagents.hasGuardianThread('guard-1')).toBe(true);
    expect(subagents.hasGuardianThread('other')).toBe(false);

    subagents.handleSubAgentActivity(
      { agentThreadId: 'sub-2', kind: 'started', agentPath: '/root/worker_2' },
      2,
    );
    expect(events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'subagent:sub-2')).toBe(true);
    subagents.dispose();
  });
});
