import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, PlanEntry } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { TurnUsageAccumulator } from '../turnUsage';
import { ClaudeAgentInit } from './claudeAgentInit';
import { ClaudeMessageRouter } from './claudeMessageRouter';
import { ClaudeSubagents } from './claudeSubagents';
import { ClaudeWorkflows } from './claudeWorkflows';
import { decodeClaudeInboundObject } from './claudeWireDecoder';

function decodeKind<K extends 'stream_event' | 'assistant' | 'user' | 'tool_progress' | 'tool_use_summary'>(
  kind: K,
  raw: Record<string, unknown>,
) {
  const out = decodeClaudeInboundObject(raw).event;
  if (out.kind !== kind) throw new Error(`expected ${kind}, got ${out.kind}`);
  return out as Extract<typeof out, { kind: K }>;
}
function setup() {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'sess-1',
    engine: 'claude',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
  });
  const emitFrame = (f: Parameters<typeof kernel.applyIntent>[0]) => kernel.applyIntent(f);
  const toolCards = kernel.toolCards;
  let lastApiInput = 0;
  const agentInit = new ClaudeAgentInit(
    {
      emitFrame,
      toolCards,
      hasChild: () => false,
      send: () => true,
      getCwd: () => '/tmp/proj',
      getCliEntry: () => undefined,
      getMode: () => 'default',
      getPlan: () => false,
      getPendingModePushCount: () => 0,
      getTurnId: () => 1,
      emitSubagentsUpdate: vi.fn(),
    },
    {},
  );
  const workflows = new ClaudeWorkflows({
    toolCards,
    backgroundUsage: new TurnUsageAccumulator(),
    getCwd: () => '/tmp/proj',
    getTurnId: () => 1,
    registerBackground: () => true,
    settleBackground: vi.fn(),
    revokeBackground: vi.fn(),
    isBackgroundAlive: () => true,
    onMonitorSettled: vi.fn(),
    addBackgroundDurationMs: vi.fn(),
  });
  const subagents = new ClaudeSubagents({
    toolCards,
    getSessionId: () => 'sess-1',
    getTurnId: () => 1,
    isDisposed: () => false,
    isTurnActive: () => true,
    hasInFlightForegroundWork: () => false,
    getLastActivityAt: () => Date.now(),
    getLastUsage: () => undefined,
    tryHandleMonitorNotification: (ev) => workflows.tryHandleMonitorNotification(ev),
    cancelOpenMonitorCards: (cb) => workflows.cancelOpenMonitorCards(cb),
    countAliveMonitors: () => workflows.countAliveMonitors(),
    emitBackgroundStatus: (s) => events.push({ type: 'background.status', ...s }),
    finishTurn: vi.fn(),
  });
  const router = new ClaudeMessageRouter({
    emitFrame,
    toolCards,
    subagents,
    workflows,
    agentInit,
    getCwd: () => '/tmp/proj',
    getTurnId: () => 1,
    isInternalCommandDone: () => false,
    updateLastApiInputTokens: (t) => {
      lastApiInput = t;
    },
    emitPlanUpdate: (turnId: number, entries: PlanEntry[]) => events.push({ type: 'plan.update', turnId, entries }),
  });
  return { router, events, subagents, getLastApiInput: () => lastApiInput };
}

describe('ClaudeMessageRouter', () => {
  it('routes stream deltas, assistant tool_use, tool_progress, summary, and tool_result', () => {
    const { router, events, getLastApiInput } = setup();
    router.handleStreamEvent(
      decodeKind('stream_event', { type: 'stream_event', event: { type: 'message_start', message: { usage: { input_tokens: 1500, cache_read_input_tokens: 200 } } } }),
    );
    expect(getLastApiInput()).toBe(1700);

    router.handleStreamEvent(
      decodeKind('stream_event', { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hello' } } }),
    );
    expect(events.some((e) => e.type === 'text.delta' && e.text === 'hello')).toBe(true);

    router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: {
          id: 'msg-1',
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100, output_tokens: 20 },
          content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'README.md' } }],
        },
      }),
    );
    expect(router.toolCallSeen.has('tool-1')).toBe(true);

    router.handleToolProgress(decodeKind('tool_progress', { type: 'tool_progress', tool_use_id: 'tool-1', elapsed_time_seconds: 3 }));
    router.handleToolUseSummary(decodeKind('tool_use_summary', { type: 'tool_use_summary', summary: 'Read docs', preceding_tool_use_ids: ['tool-1'] }));
    router.handleMessage(
      decodeKind('user', {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok', is_error: false }] },
      }),
    );
    expect(router.toolCallSeen.has('tool-1')).toBe(false);
    expect(events.filter((e) => e.type === 'tool.upsert').at(-1)).toMatchObject({ toolCallId: 'tool-1', status: 'completed' });
  });

  it('aggregates TaskCreate/TaskUpdate into ordered plan.update events', () => {
    const { router, events } = setup();
    router.handleMessage(
      decodeKind('assistant', {
        type: 'assistant',
        message: { content: [{ type: 'tool_use', id: 'tc-1', name: 'TaskCreate', input: { subject: 'Write tests' } }] },
      }),
    );
    router.handleMessage(
      decodeKind('user', {
        type: 'user',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tc-1', content: 'Task #1 created successfully' }] },
      }),
    );
    const planEv = events.filter((e) => e.type === 'plan.update').at(-1);
    expect(planEv && 'entries' in planEv ? planEv.entries : []).toEqual([{ content: 'Write tests', status: 'pending' }]);
  });
});
