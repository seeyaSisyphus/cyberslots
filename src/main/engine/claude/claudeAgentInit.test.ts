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
      emitFrame: (f) => kernel.applyIntent(f),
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

      expect(init.handleAgentsInitResponse(reqId, 'success')).toBe(true);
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
    init.reportMcpStatus(['bad'], ['broken']);
    init.reportMcpStatus(['bad'], []);
    const errs = events.filter((e) => e.type === 'error');
    expect(errs).toHaveLength(1);
    expect((errs[0] as { message: string }).message).toContain('bad');
  });

  it('P1-2: clearing last role after active defs clears pending on restart; reverting before prompt emits reverted', () => {
    const def: ResolvedSubagentDef = {
      slug: 'explorer',
      description: 'Explore code',
      prompt: 'Search carefully',
      model: 'sonnet',
    };
    const { init, events, sent } = setup([def]);
    init.syncAgentsInit();
    const req1 = String(sent[0]!.request_id);
    expect(init.handleAgentsInitResponse(req1, 'success')).toBe(true);
    events.length = 0;

    // 1. 删除最后一条角色 -> pending，然后重启后无 --agents 应发出 applied:true, degraded:false 清除挂起
    init.setSubagentModels([]);
    expect(init.hasPendingAgentRestart()).toBe(true);
    expect(events.some((e) => e.type === 'subagents.update' && e.applied === false)).toBe(true);
    events.length = 0;
    init.syncAgentsInit();
    expect(sent).toHaveLength(1); // 不发送 initialize
    expect(init.hasPendingAgentRestart()).toBe(false);
    expect(events.some((e) => e.type === 'subagents.update' && e.applied === true && e.degraded === false)).toBe(true);

    // 2. 从当前已生效 config([]) 改到新角色，未发送前改回 [] -> 发 reverted:true
    events.length = 0;
    init.setSubagentModels([def]);
    const stagedKey = init.pendingAgentsKey!;
    expect(events.at(-1)).toEqual({ type: 'subagents.update', applied: false, key: stagedKey });
    init.setSubagentModels([]);
    expect(init.hasPendingAgentRestart()).toBe(false);
    expect(events.at(-1)).toEqual({ type: 'subagents.update', applied: true, key: stagedKey, reverted: true });
  });

  it('P1-3: late initialize ACK for K1 carries K1 key after K2 is staged', () => {
    const def: ResolvedSubagentDef = {
      slug: 'explorer',
      description: 'Explore code',
      prompt: 'Search carefully',
      model: 'sonnet',
    };
    const { init, events, sent } = setup([def]);
    init.syncAgentsInit();
    const key1 = init.appliedAgentsKey!;
    const req1 = String(sent[0]!.request_id);
    events.length = 0;

    init.setSubagentModels([{ ...def, model: 'opus' }]);
    const key2 = init.pendingAgentsKey!;
    expect(key2).not.toBe(key1);
    expect(events.at(-1)).toEqual({ type: 'subagents.update', applied: false, key: key2 });

    expect(init.handleAgentsInitResponse(req1, 'success')).toBe(true);
    expect(events.at(-1)).toEqual({ type: 'subagents.update', applied: true, key: key1, degraded: false });
    expect(init.hasPendingAgentRestart()).toBe(true);
  });
});
