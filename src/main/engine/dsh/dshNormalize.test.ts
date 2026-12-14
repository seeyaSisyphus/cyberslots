import { describe, expect, it } from 'vitest';
import {
  assistantChunkKeyOf,
  jobSettlementStatus,
  normalizeEventsItem,
  normalizeFollowItem,
  parseContextPressure,
  parseProjectionsResult,
  subagentSettlementStatus,
} from './dshNormalize';

describe('dshNormalize', () => {
  it('normalizeEventsItem 识别 ready / commandsChange / pluginsChange / waterfall / ignore / unknown', () => {
    expect(
      normalizeEventsItem({ type: 'ready', clientId: 'c-1', host: { home: '/home/u' } }),
    ).toEqual({ kind: 'ready', clientId: 'c-1', home: '/home/u' });
    expect(normalizeEventsItem({ type: 'emit', event: 'commands/change' })).toEqual({
      kind: 'commandsChange',
    });
    expect(
      normalizeEventsItem({ type: 'emit', event: 'plugin-manager/changed', args: [{ reason: 'install' }] }),
    ).toEqual({ kind: 'pluginsChange', reason: 'install' });
    expect(normalizeEventsItem({ type: 'emit', event: 'api-session/status' })).toBeNull();
    expect(
      normalizeEventsItem({
        type: 'waterfall',
        event: 'approval/request',
        eventId: 'ev-1',
        agentId: 'sess-1',
        request: { toolName: 'bash', callId: 'c1', reason: 'run' },
      }),
    ).toEqual({
      kind: 'approvalRequested',
      sessionId: 'sess-1',
      eventId: 'ev-1',
      toolName: 'bash',
      callId: 'c1',
      reason: 'run',
    });
    expect(
      normalizeEventsItem({
        type: 'waterfall',
        event: 'user-questions/request',
        eventId: 'ev-2',
        agentId: 'sess-1',
        request: { questions: [{ id: 'q1', question: 'Confirm?', options: [{ label: 'Yes' }] }] },
      }),
    ).toMatchObject({ kind: 'questionRequested', sessionId: 'sess-1', eventId: 'ev-2' });
  });

  it('normalizeFollowItem 处理 assistant-stream 去重键、goal 投影与 toolResult 图片校验', () => {
    const chunkEvt = normalizeFollowItem('sess-1', {
      type: 'assistant-stream',
      frame: {
        type: 'chunk',
        attemptId: 'att-1',
        revision: 2,
        index: 5,
        time: 1000,
        chunk: { type: 'text-delta', text: 'hello' },
      },
    });
    expect(chunkEvt).toEqual({ kind: 'textDelta', sessionId: 'sess-1', text: 'hello', attemptId: 'att-1' });
    expect(chunkEvt ? assistantChunkKeyOf(chunkEvt) : undefined).toBe('att-1\u00002\u00005\u00001000');

    const snap = normalizeFollowItem('sess-1', {
      type: 'snapshot',
      cursor: 12,
      records: [],
      projections: {
        values: {
          goal: { goal: { objective: 'ship', phase: 'paused', maxGoalRounds: 5 }, roundsStarted: 2 },
          plan: { active: true },
          todos: [{ content: 'step 1', status: 'in_progress' }, { content: '   ', status: 'pending' }],
          contextPressure: { projectedTokens: 4000, contextWindow: 128000 },
        },
      },
    });
    expect(snap).toMatchObject({
      kind: 'followSnapshot',
      cursor: 12,
      goalProjection: { objective: 'ship', status: 'paused', roundsStarted: 2, maxGoalRounds: 5 },
      planProjection: { active: true },
      todosProjection: [{ content: 'step 1', status: 'in_progress' }],
      contextPressure: { used: 4000, size: 128000 },
    });

    const toolRes = normalizeFollowItem('sess-1', {
      type: 'event',
      event: {
        type: 'tool/result',
        seq: 7,
        data: {
          message: {
            toolCallId: 'tc-1',
            content: [
              { type: 'text', text: 'ok' },
              {
                type: 'image',
                attachment: { attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 100, width: 10, height: 10 },
              },
              { type: 'image', attachment: { attachmentId: 'bad', mediaType: 'image/bmp', bytes: 1, width: 1, height: 1 } },
            ],
          },
        },
      },
    });
    expect(toolRes).toMatchObject({
      kind: 'toolResult',
      callId: 'tc-1',
      text: 'ok',
      images: [{ attachmentId: 'sha256:abc', mediaType: 'image/png', bytes: 100, width: 10, height: 10 }],
      droppedImages: [{ reason: 'malformed' }],
    });
  });

  it('subagentSettlementStatus / jobSettlementStatus / parseProjectionsResult / parseContextPressure', () => {
    expect(subagentSettlementStatus('Background subagent a finished and will do no further work unless you send it more.')).toBe('completed');
    expect(subagentSettlementStatus('Background subagent a finished. It cannot receive follow-up messages.')).toBe('completed');
    expect(subagentSettlementStatus('Background subagent a was stopped before it finished.')).toBe('canceled');
    expect(subagentSettlementStatus('Background subagent a ran out of room before it finished.')).toBe('failed');
    expect(subagentSettlementStatus('unknown prose')).toBe('unknown');

    expect(jobSettlementStatus('job [status: completed, ms: 12]')).toBe('completed');
    expect(parseProjectionsResult({ kind: 'sequenced', values: { ok: 1 } })).toEqual({ kind: 'sequenced', values: { ok: 1 } });
    expect(parseContextPressure({ pressureTokens: 1200, contextWindow: 64000 })).toEqual({ used: 1200, size: 64000 });
  });

  it('0.3.0-rc.1 新增的 action-cards/decision 与 workspace-root/change 在目录中归为 ignored（返回 null 而非 unknown）', () => {
    expect(
      normalizeFollowItem('sess-1', {
        type: 'event',
        event: { type: 'action-cards/decision', seq: 8, data: {} },
      }),
    ).toBeNull();
    expect(
      normalizeFollowItem('sess-1', {
        type: 'event',
        event: { type: 'workspace-root/change', seq: 9, data: {} },
      }),
    ).toBeNull();
  });
});
