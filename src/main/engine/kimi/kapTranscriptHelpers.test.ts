import { describe, expect, it } from 'vitest';
import {
  collectTurnPromptIds,
  engineTurnOrdinal,
  goalToLegacySnapshot,
  isoMs,
  lastLine,
  mapTurnOutcomeToReason,
  mergeGoal,
  normalizeStepUsage,
  retryStepIdOf,
  safeJsonKey,
  stringifyFull,
  sumUsage,
  type KapStoredTurn,
} from './kapTranscriptHelpers';
import { extractKapToolArgs } from './kapTranscriptItemProjector';
import type { ConversationToolCallItem } from './kapTranscriptTypes';

describe('kapTranscriptHelpers', () => {
  it('normalizeStepUsage 兼容 camelCase 与 snake_case 并对负值钳零', () => {
    expect(normalizeStepUsage(null)).toBeUndefined();
    expect(
      normalizeStepUsage({
        input_other: 12,
        input_cache_read: -5,
        input_cache_creation: 3,
        output: 8,
      }),
    ).toEqual({
      inputOther: 12,
      inputCacheRead: 0,
      inputCacheCreation: 3,
      output: 8,
    });
    const camel = normalizeStepUsage({
      inputOther: 4,
      inputCacheRead: 5,
      inputCacheCreation: 6,
      output: 7,
    });
    expect(camel).toEqual({
      inputOther: 4,
      inputCacheRead: 5,
      inputCacheCreation: 6,
      output: 7,
    });
    expect(sumUsage(camel!)).toBe(22);
  });

  it('mergeGoal 与 goalToLegacySnapshot 保持累计时长与 null 清空语义', () => {
    expect(mergeGoal(null, { status: 'active' })).toBeNull();
    const created = mergeGoal(null, { objective: '  Fix A  ', status: 'active', budgetUsed: 50, budgetLimit: 500 });
    expect(created).toEqual({
      objective: 'Fix A',
      status: 'active',
      tokensUsed: 50,
      timeUsedSeconds: 0,
      tokenBudget: 500,
    });
    const withElapsed = { ...created!, timeUsedSeconds: 12.4 };
    const updated = mergeGoal(withElapsed, { status: 'paused', budgetUsed: 75 });
    expect(updated).toEqual({
      objective: 'Fix A',
      status: 'paused',
      tokensUsed: 75,
      timeUsedSeconds: 12.4,
      tokenBudget: 500,
    });
    expect(goalToLegacySnapshot(updated)).toEqual({
      objective: 'Fix A',
      status: 'paused',
      tokensUsed: 75,
      wallClockMs: 12400,
      budget: { tokenBudget: 500 },
    });
    expect(mergeGoal(updated, null)).toBeNull();
    expect(goalToLegacySnapshot(null)).toBeNull();
  });

  it('collectTurnPromptIds 去重收集 openerPromptIds 与 user_message prompt_ids', () => {
    const stored: KapStoredTurn = {
      header: {
        turn_id: 't1',
        ordinal: 1,
        kind: 'agent',
        status: 'ended',
        started_at: '2026-11-18T12:00:00.000Z',
        steps: [],
      },
      items: new Map([
        [
          'u1',
          {
            type: 'user_message',
            item_id: 'u1',
            placement: 'opener',
            prompt_ids: ['p1', 'p2', ''],
            origin: {},
            text: '',
            status: 'ended',
            created_at: '2026-11-18T12:00:00.000Z',
          },
        ],
        [
          'u2',
          {
            type: 'user_message',
            item_id: 'u2',
            placement: 'steer',
            prompt_ids: ['p2', 'p3'],
            origin: {},
            text: '',
            status: 'ended',
            created_at: '2026-11-18T12:00:00.000Z',
          },
        ],
      ]),
      itemOrder: ['u1', 'u2'],
      openerPromptIds: ['p0', 'p1'],
    };
    expect(collectTurnPromptIds(stored)).toEqual(['p0', 'p1', 'p2', 'p3']);
  });

  it('mapTurnOutcomeToReason / engineTurnOrdinal / 杂项纯函数覆盖全部出口', () => {
    expect(mapTurnOutcomeToReason('failed')).toBe('failed');
    expect(mapTurnOutcomeToReason('interrupted')).toBe('cancelled');
    expect(mapTurnOutcomeToReason('completed')).toBe('completed');
    expect(mapTurnOutcomeToReason(undefined)).toBe('completed');

    expect(engineTurnOrdinal('t9')).toBe(9);
    expect(engineTurnOrdinal('42')).toBe(42);
    const audits: string[] = [];
    const hashed = engineTurnOrdinal('nonstandard-id', (kind) => audits.push(kind));
    expect(hashed).toBeGreaterThan(0);
    expect(audits).toEqual(['turn-id-nonstandard']);

    expect(retryStepIdOf('t3')).toBe('t3:retry');
    expect(lastLine('a\r\nb\nc')).toBe('c');
    expect(isoMs(1234)).toBe(1234);
    expect(isoMs('2026-11-18T12:00:00.000Z')).toBe(Date.parse('2026-11-18T12:00:00.000Z'));
    expect(isoMs('invalid')).toBeUndefined();
    expect(stringifyFull(undefined)).toBeUndefined();
    expect(stringifyFull('raw')).toBe('raw');
    expect(stringifyFull({ ok: true })).toBe('{"ok":true}');
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(safeJsonKey(circular)).toBe('');
  });

  it('extractKapToolArgs 处理结构化 input、JSON input_text 与非 JSON 文本回退', () => {
    const base: Omit<ConversationToolCallItem, 'input' | 'input_text'> = {
      type: 'tool_call',
      item_id: 'tc1',
      name: 'Bash',
      status: 'running',
      started_at: '2026-11-18T12:00:00.000Z',
      created_at: '2026-11-18T12:00:00.000Z',
    };
    expect(extractKapToolArgs({ ...base, input: { cmd: 'ls' } })).toEqual({ args: { cmd: 'ls' } });
    expect(extractKapToolArgs({ ...base, input_text: '{"cmd":"pwd"}' })).toEqual({ args: { cmd: 'pwd' } });
    expect(extractKapToolArgs({ ...base, input_text: 'plain arg text' })).toEqual({
      description: 'plain arg text',
    });
    expect(extractKapToolArgs(base)).toEqual({});
  });
});
