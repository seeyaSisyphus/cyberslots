import { describe, expect, it } from 'vitest';
import {
  normalizeSessionEvent,
  parseAgentPreset,
  parseGoalProjection,
  parsePlanProjection,
  parseTodosProjection,
} from './dshNormalizePayloads';

describe('dshNormalizePayloads', () => {
  it('normalizeSessionEvent 对畸形 payload 返回 unknown 而不静默吞帧', () => {
    expect(normalizeSessionEvent('s1', { type: 'todo/write', data: { todos: 'bad' } })).toMatchObject({
      kind: 'unknown',
      frameType: 'event:todo/write:bad-payload',
    });
    expect(normalizeSessionEvent('s1', { type: 'llm/retry', data: { retryId: 'r1' } })).toMatchObject({
      kind: 'unknown',
      frameType: 'event:llm/retry:bad-payload',
    });
    expect(normalizeSessionEvent('s1', { type: 'compaction/start', data: {} })).toMatchObject({
      kind: 'unknown',
      frameType: 'event:compaction/start:no-compactionId',
    });
  });

  it('parseTodosProjection / parsePlanProjection / parseGoalProjection / parseAgentPreset 校验权威投影形状', () => {
    expect(parseTodosProjection(null)).toBeNull();
    expect(
      parseTodosProjection([
        { content: '  ', status: 'pending' },
        { content: 'A', status: 'completed' },
        { content: 'B', status: 'weird' },
      ]),
    ).toEqual([
      { content: 'A', status: 'completed' },
      { content: 'B', status: 'pending' },
    ]);

    expect(parsePlanProjection('bad')).toBeNull();
    expect(parsePlanProjection({ active: true })).toEqual({ active: true });

    expect(parseGoalProjection(null)).toBeNull();
    expect(
      parseGoalProjection({
        goal: { objective: 'Ship', phase: 'paused', maxGoalRounds: 10 },
        roundsStarted: 3,
        createdAt: 100,
        updatedAt: 200,
      }),
    ).toEqual({
      objective: 'Ship',
      status: 'paused',
      tokensUsed: 0,
      timeUsedSeconds: 0,
      roundsStarted: 3,
      maxGoalRounds: 10,
      createdAtMs: 100,
      updatedAtMs: 200,
    });

    expect(parseAgentPreset('minimal')).toBe('minimal');
    expect(parseAgentPreset({ preset: 'standard' })).toBe('standard');
    expect(parseAgentPreset(null)).toBeUndefined();
  });
});
