import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { decodeCodexInboundNotification } from './dialect';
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
    emitFrame: (frame) => kernel.applyIntent(frame),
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

    const collabOut = decodeCodexInboundNotification(
      'item/completed',
      {
        item: {
          id: 'collab-1',
          type: 'collabToolCall',
          tool: 'spawn_agent',
          status: 'inProgress',
          prompt: 'Inspect parser edge cases',
          receiverThreadIds: ['sub-1'],
          model: 'gpt-5-mini',
        },
      },
      { turnId: 2 },
    );
    if (collabOut.notification.kind === 'item' && collabOut.notification.item?.kind === 'collabToolCall') {
      subagents.handleCollabToolCall(collabOut.notification.item);
    }

    expect(events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'subagent:sub-1')).toBe(true);

    for (const [method, params] of [
      [
        'thread/tokenUsage/updated',
        {
          threadId: 'sub-1',
          tokenUsage: {
            last: { inputTokens: 80, cachedInputTokens: 10, outputTokens: 20 },
            total: { inputTokens: 80, cachedInputTokens: 10, outputTokens: 20 },
          },
        },
      ],
      ['item/completed', { threadId: 'sub-1', item: { type: 'agentMessage', text: 'All good.' } }],
      ['turn/completed', { threadId: 'sub-1', turn: { status: 'completed' } }],
    ] as const) {
      const decoded = decodeCodexInboundNotification(method, params, { turnId: 2, parentThreadId: 'main-thread' });
      if (decoded.notification.kind === 'subagent') {
        subagents.onSubagentEvent(decoded.notification.threadId, decoded.notification.event);
      }
    }
    const merged = subagents.mergeSubagentUsage({
      inputTokens: 100,
      cachedInputTokens: 0,
      outputTokens: 30,
      totalTokens: 130,
      mainGenMs: 900,
      genMs: 900,
    });
    expect(merged).toMatchObject({
      inputTokens: 180,
      cachedInputTokens: 10,
      outputTokens: 50,
      totalTokens: 230,
      mainGenMs: 900,
      genMs: 900,
      untimedOutputTokens: 20,
      untimedSubagentOutputTokens: 20,
    });
    subagents.dispose();
  });

  it('tracks guardian threads and v1 subagent activity paths', () => {
    const { host, events } = createHost();
    const subagents = new CodexSubagents(host);

    const guardOut = decodeCodexInboundNotification(
      'thread/started',
      { threadId: 'guard-1', thread: { source: { subAgent: { other: 'guardian' } } } },
      { turnId: 2, parentThreadId: 'main-thread' },
    );
    if (guardOut.notification.kind === 'subagent') {
      subagents.onSubagentEvent(guardOut.notification.threadId, guardOut.notification.event);
    }
    expect(subagents.hasGuardianThread('guard-1')).toBe(true);
    expect(subagents.hasGuardianThread('other')).toBe(false);

    const actOut = decodeCodexInboundNotification(
      'item/started',
      { item: { id: 'act-1', type: 'subAgentActivity', agentThreadId: 'sub-2', kind: 'started', agentPath: '/root/worker_2' } },
      { turnId: 2 },
    );
    if (actOut.notification.kind === 'item' && actOut.notification.item?.kind === 'subAgentActivity') {
      subagents.handleSubAgentActivity(actOut.notification.item, 2);
    }
    expect(events.some((e) => e.type === 'tool.upsert' && e.toolCallId === 'subagent:sub-2')).toBe(true);
  });

  it('accumulates streaming text.delta via lazy fallbackChunks and resolves closing summary verbatim', () => {
    const { host, events } = createHost();
    const subagents = new CodexSubagents(host, { reviewer: 'gpt-5-mini' });
    const collab = decodeCodexInboundNotification(
      'item/completed',
      {
        item: {
          id: 'collab-lazy',
          type: 'collabToolCall',
          tool: 'spawn_agent',
          status: 'inProgress',
          prompt: 'Check memory safety',
          receiverThreadIds: ['sub-lazy'],
          model: 'gpt-5-mini',
        },
      },
      { turnId: 2 },
    );
    if (collab.notification.kind === 'item' && collab.notification.item?.kind === 'collabToolCall') {
      subagents.handleCollabToolCall(collab.notification.item);
    }

    const body = `HEAD-${'x'.repeat(20_000)}\nTAIL-LINE`;
    for (const chunk of [body.slice(0, 8_000), body.slice(8_000)]) {
      subagents.onSubagentEvent('sub-lazy', { kind: 'text.delta', delta: chunk });
    }
    subagents.onSubagentEvent('sub-lazy', { kind: 'thinking.delta', delta: 'thinking line\nfinal think' });
    subagents.onSubagentEvent('sub-lazy', { kind: 'turn.completed', status: 'completed' });

    const closed = events.find(
      (e): e is Extract<EngineEvent, { type: 'tool.upsert' }> =>
        e.type === 'tool.upsert' && e.toolCallId === 'subagent:sub-lazy' && e.status === 'completed',
    );
    expect(closed?.content?.text).toBe(body);
    subagents.dispose();
  });
});
