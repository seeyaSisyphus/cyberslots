import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';
import { TurnLifecycleKernel } from '../ir';
import { SettledTools } from '../toolCard';
import { OmpCompactCards } from './compactCard';
import { OmpRuntimeSync } from './ompRuntimeSync';

function setup() {
  const events: EngineEvent[] = [];
  const settled = new SettledTools();
  const kernel = new TurnLifecycleKernel({
    sessionId: 'rs-test',
    engine: 'omp',
    emit: (e) => events.push(e),
    toolCardOptions: { getCwd: () => '/tmp/project', settled },
  });
  const requestMock = vi.fn().mockImplementation(async (cmd: { type: string }) => {
    if (cmd.type === 'get_state') {
      return {
        success: true,
        data: {
          sessionFile: '/tmp/sess.jsonl',
          model: { provider: 'openai', id: 'gpt-5', contextWindow: 128000, thinking: { efforts: ['low', 'high'] } },
          todoPhases: [{ name: 'Phase 1', tasks: [{ content: 'Do task', status: 'in_progress' }] }],
        },
      };
    }
    if (cmd.type === 'get_session_stats') {
      return { success: true, data: { contextUsage: { tokens: 2048, contextWindow: 128000 } } };
    }
    if (cmd.type === 'get_available_commands') {
      return { success: true, data: { commands: [{ name: 'review', description: 'Review diff' }] } };
    }
    return { success: true, data: {} };
  });

  let sync!: OmpRuntimeSync;
  const transport = { request: requestMock };
  const compactCards = new OmpCompactCards({
    emitFrame: (frame) => kernel.applyIntent(frame),
    turnId: () => 1,
    windows: () => ({ engine: sync.engineContextWindow, fallback: sync.fallbackContextWindow }),
    refreshUsage: (ms) => sync.refreshContextUsage(undefined, ms),
  });

  sync = new OmpRuntimeSync({
    emitFrame: (f) => kernel.applyIntent(f),
    compactCards,
    getInitialModelId: () => 'openai/gpt-5',
    getResumeSessionIdOpt: () => undefined,
    isDisposed: () => false,
    getTransport: () => transport,
    requireTransport: () => transport,
    getActiveTurn: () => undefined,
    openTurn: () => 1,
    settleTurn: () => {},
    setEngineSessionId: () => {},
    requestQuiet: async (cmd) => {
      await requestMock(cmd);
    },
    emitError: (source, message, code) => events.push({ type: 'error', source, message, ...(code ? { code } : {}) }),
    emitPlanUpdate: (turnId, entries, sessionLevel) =>
      events.push({ type: 'plan.update', turnId, ...(sessionLevel ? { sessionLevel: true } : {}), entries }),
    emitUsageUpdate: (used, size, origin) =>
      events.push({ type: 'usage.update', used, size, ...(origin ? { origin } : {}) }),
    emitGoalUpdate: (goal) => events.push({ type: 'goal.update', goal }),
    emitThinkingUpdate: (current, available, model) =>
      events.push({ type: 'thinking.update', current, available, ...(model ? { model } : {}) }),
  });

  return { sync, events, requestMock };
}

describe('OmpRuntimeSync', () => {
  it('hydrates model info, plan todo seed, and context usage during handshake', async () => {
    const { sync, events } = setup();
    await sync.postSpawnHandshake();
    await sync.commandsReady;
    expect(sync.engineContextWindow).toBe(128000);
    expect(sync.modelEfforts).toEqual(['low', 'high']);
    expect(events.some((e) => e.type === 'plan.update' && e.sessionLevel === true)).toBe(true);
    expect(events.some((e) => e.type === 'commands.update')).toBe(true);

    const tokens = await sync.refreshContextUsage('model-switch');
    expect(tokens).toBe(2048);
    expect(events).toContainEqual({ type: 'usage.update', used: 2048, size: 128000, origin: 'model-switch' });
  });

  it('deduplicates repeated goal snapshots and updates thinking level', () => {
    const { sync, events } = setup();
    sync.emitGoal({ objective: 'ship', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 });
    sync.emitGoal({ objective: 'ship', status: 'active', tokensUsed: 10, timeUsedSeconds: 5 });
    expect(events.filter((e) => e.type === 'goal.update')).toHaveLength(1);

    sync.onThinkingLevelChanged({ type: 'thinking_level_changed', thinkingLevel: 'high' });
    expect(events).toContainEqual({
      type: 'thinking.update',
      current: 'high',
      available: [],
      model: 'openai/gpt-5',
    });
  });
});
