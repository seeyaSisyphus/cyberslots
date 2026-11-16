import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent, ResolvedSubagentDef } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { ClaudeAgentInit } from './claudeAgentInit';

function setup(defs: ResolvedSubagentDef[] = []) {
  const events: EngineEvent[] = [];
  const kernel = new TurnLifecycleKernel({
    sessionId: 'sess-1',
    engine: 'claude',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/proj', cleanTitle: 'execute-only' },
  });
  const sent: Record<string, unknown>[] = [];
  const init = new ClaudeAgentInit(
    {
      ingest: (f) => kernel.ingest(f),
      toolCards: kernel.toolCards,
      hasChild: () => true,
      send: (obj) => {
        sent.push(obj);
        return true;
      },
      getCwd: () => '/tmp/proj',
      getCliEntry: () => undefined,
      getMode: () => 'default',
      getPlan: () => false,
      getPendingModePushCount: () => 0,
      getTurnId: () => 1,
      emitSubagentsUpdate: (patch) => events.push({ type: 'subagents.update', ...patch }),
    },
    { subagentRoles: defs },
  );
  return { init, events, sent };
}

describe('ClaudeAgentInit', () => {
  it('stages subagent updates, sends initialize, and clears ack timer on success response', () => {
    vi.useFakeTimers();
    try {
      const def: ResolvedSubagentDef = {
        slug: 'explorer',
        description: 'Explore code',
        prompt: 'Search carefully',
        model: 'haiku',
        tools: ['Read', 'Grep'],
      };
      const { init, events, sent } = setup([def]);
      expect(init.hasPendingAgentRestart()).toBe(false);

      init.syncAgentsInit();
      expect(sent).toHaveLength(1);
      const reqId = String(sent[0]!.request_id);
      expect(reqId.startsWith('agents-init-')).toBe(true);

      expect(init.handleAgentsInitResponse(reqId, { subtype: 'success' })).toBe(true);
      expect(events).toContainEqual({ type: 'subagents.update', applied: true, key: init.appliedAgentsKey!, degraded: false });

      // Timeout must not emit degraded=true after ACK arrived.
      vi.advanceTimersByTime(6000);
      expect(events.filter((e) => e.type === 'subagents.update')).toHaveLength(1);

      init.setSubagentModels([{ ...def, model: 'opus' }]);
      expect(init.hasPendingAgentRestart()).toBe(true);
      expect(events.some((e) => e.type === 'subagents.update' && e.applied === false)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports failed/invalid MCP servers once per generation', () => {
    const { init, events } = setup();
    init.reportMcpStatus([{ name: 'bad', status: 'failed' }], [{ name: 'broken' }]);
    init.reportMcpStatus([{ name: 'bad', status: 'failed' }], []);
    const errs = events.filter((e) => e.type === 'error');
    expect(errs).toHaveLength(1);
    expect((errs[0] as { message: string }).message).toContain('bad');
  });
});
