/**
 * dsh protocol 单测 —— 0.1.3-alpha.1 起的 wire 面：
 *  - follow 开流带 assistantStream:true（实时增量开关）；
 *  - assistant-stream 帧归一化：text/reasoning 携 attemptId、usage 复用计量面、
 *    block 边界与 start/end 静默；
 *  - 快照 assistantStream 基线展开（紧凑 text-chunks/reasoning-chunks/raw chunk）；
 *  - assistant/message settlement 归一化（正文/思考全文 + usage）、attempt 静默；
 *  - commands/execute 第三参 = submittedAttachments（旧名 images 已被取代）。
 * 纯函数直测，不起进程、不打桩。
 */

import { describe, expect, it } from 'vitest';

import { commandsExecuteArgs, followOpenPayload, normalizeEventsItem, normalizeFollowItem } from './protocol';

/** 构造一帧 assistant-stream（默认 chunk 形）。 */
function chunkFrame(chunk: unknown): Record<string, unknown> {
  return { type: 'assistant-stream', frame: { type: 'chunk', attemptId: 'a1', revision: 2, index: 0, time: 1, chunk } };
}

describe('dsh protocol（0.1.3+ wire 面）', () => {
  it('权限目录变更静默：固定权限选项不消费宿主目录', () => {
    expect(normalizeEventsItem({ type: 'emit', event: 'permission-presets/catalog-changed', args: [] })).toBeNull();
  });

  it('模型目录信号仍触发刷新，未知权限事件仍记账', () => {
    for (const event of ['llm/adapters-updated', 'settings/document-updated']) {
      expect(normalizeEventsItem({ type: 'emit', event, args: [] })).toEqual({ kind: 'catalogSignal', event });
    }
    const frame = { type: 'emit', event: 'permission-presets/future-event', args: [] };
    expect(normalizeEventsItem(frame)).toEqual({ kind: 'unknown', frameType: `emit:${frame.event}`, raw: frame });
  });

  it('★ 0.1.7 的插件管理族静默（不登记会持续刷 unknown 审计噪音）', () => {
    // 这三条是 0.1.7 起新增进转发白名单的（packages/api/remotes/src/remote-events.ts）。
    // 本程序不装/不管插件、不自建镜像 → 必须静默，否则 compatAudit 会被噪音灌满，
    // 真正的协议漂移反而看不见。
    for (const event of ['plugin-manager/changed', 'plugin-manager/install-log', 'plugin-manager/install-state']) {
      expect(normalizeEventsItem({ type: 'emit', event, args: [] })).toBeNull();
    }
    // 反向：**未知**的 plugin-manager 子事件仍必须记账（静默表是白名单不是前缀匹配）。
    const frame = { type: 'emit', event: 'plugin-manager/future-event', args: [] };
    expect(normalizeEventsItem(frame)).toEqual({ kind: 'unknown', frameType: `emit:${frame.event}`, raw: frame });
  });

  it('follow 开流带 assistantStream:true', () => {
    expect(followOpenPayload('ses1')).toEqual({
      args: { request: { address: { kind: 'session', sessionId: 'ses1' }, assistantStream: true } },
    });
  });

  it('commands/execute 第三参 = submittedAttachments（旧名 images 会被 exact-keys 拒绝）', () => {
    expect(commandsExecuteArgs('ses1', '/permission workspace-write')).toEqual({
      agentId: 'ses1',
      line: '/permission workspace-write',
      submittedAttachments: [],
    });
  });

  it('assistant-stream chunk：text/reasoning 携 attemptId，usage 走计量面', () => {
    expect(normalizeFollowItem('ses1', chunkFrame({ type: 'text-delta', index: 0, text: 'hi' })))
      .toEqual({ kind: 'textDelta', sessionId: 'ses1', text: 'hi', attemptId: 'a1' });
    expect(normalizeFollowItem('ses1', chunkFrame({ type: 'reasoning-delta', index: 0, text: 'why' })))
      .toEqual({ kind: 'thinkingDelta', sessionId: 'ses1', text: 'why', attemptId: 'a1' });
    expect(normalizeFollowItem('ses1', chunkFrame({ type: 'usage', usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 3 } })))
      .toEqual({ kind: 'usage', sessionId: 'ses1', usage: { input: 10, output: 2, cacheRead: 3, cacheWrite: 0, reasoning: 0 } });
    expect(normalizeFollowItem('ses1', chunkFrame({ type: 'block-start', index: 0, blockType: 'text' }))).toBeNull();
  });

  it('assistant-stream start/end 静默（台账由首帧增量与 settlement 自愈）', () => {
    for (const type of ['start', 'end']) {
      expect(normalizeFollowItem('ses1', { type: 'assistant-stream', frame: { type, attemptId: 'a1', revision: 1, index: 0 } })).toBeNull();
    }
  });

  it('快照 assistantStream 基线展开为累积全文', () => {
    const value = {
      type: 'snapshot',
      cursor: 7,
      records: [],
      projections: { values: {} },
      assistantStream: {
        revision: 4,
        activeAttempt: {
          attemptId: 'a1',
          startedAfterSeq: 3,
          turn: 1,
          step: 1,
          nextIndex: 3,
          stream: [
            { type: 'text-chunks', time0: 1, index: 0, dt: [1], texts: ['He', 'llo'] },
            { type: 'chunk', time: 3, chunk: { type: 'text-delta', index: 0, text: '!' } },
            { type: 'reasoning-chunks', time0: 4, index: 1, dt: [], texts: ['think'] },
            { type: 'tool-call-chunks', time0: 5, index: 2, dt: [], id: 'c1', args: ['{}'] },
          ],
        },
      },
    };
    const evt = normalizeFollowItem('ses1', value);
    expect(evt).toMatchObject({ kind: 'followSnapshot', cursor: 7 });
    expect((evt as { events: unknown[] }).events).toContainEqual({
      kind: 'assistantBaseline', sessionId: 'ses1', attemptId: 'a1', text: 'Hello!', thinking: 'think',
    });
  });

  it('快照无 assistantStream = 无基线事件', () => {
    const evt = normalizeFollowItem('ses1', { type: 'snapshot', cursor: 1, records: [], projections: { values: {} } });
    expect((evt as { events: unknown[] }).events).toEqual([]);
  });

  it('assistant/message settlement：正文/思考全文 + usage；attempt 静默', () => {
    const settled = normalizeFollowItem('ses1', {
      type: 'event',
      event: {
        type: 'assistant/message',
        seq: 9,
        time: 1,
        data: {
          turn: 1,
          step: 2,
          message: { role: 'assistant', content: [{ type: 'text', text: 'done' }, { type: 'reasoning', text: 'r' }] },
          usage: { inputTokens: 5, outputTokens: 1 },
        },
      },
    });
    expect(settled).toEqual({
      kind: 'assistantSettled',
      sessionId: 'ses1',
      turn: 1,
      step: 2,
      text: 'done',
      thinking: 'r',
      usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
      seq: 9,
    });
    expect(normalizeFollowItem('ses1', {
      type: 'event',
      event: { type: 'assistant/attempt', seq: 10, time: 2, data: { turn: 1, step: 2, stream: [] } },
    })).toBeNull();
  });

  it('未知事件仍走 unknown 记账', () => {
    expect(normalizeFollowItem('ses1', { type: 'event', event: { type: 'future/thing', seq: 11, time: 3, data: {} } }))
      .toMatchObject({ kind: 'unknown', frameType: 'event:future/thing' });
  });
});