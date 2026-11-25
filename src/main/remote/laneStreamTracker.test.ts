import { describe, expect, it } from 'vitest';
import type { UnifiedMessage } from '@shared/types';
import {
  LaneStreamTracker,
  MAX_STREAM_ACCUMULATED_CHARS,
  buildTurnStreamBaseline,
  buildTurnThinkingBaseline,
  collectOpenTurnToolIds,
  findTrailingThinkingMessageId,
} from './laneStreamTracker';

let seq = 0;
const msg = <T extends UnifiedMessage>(partial: T): T => partial;

describe('LaneStreamTracker', () => {
  it('按连接隔离订阅、支持多连接共享同一泳道且返回归零孤儿会话列表', () => {
    const tracker = new LaneStreamTracker();
    expect(tracker.hasSubscribers('s-race-1')).toBe(false);

    expect(tracker.subscribe('r0:c1', 's-race-1')).toEqual([]);
    expect(tracker.subscribe('r0:c2', 's-race-1')).toEqual([]);
    expect(tracker.hasSubscribers('s-race-1')).toBe(true);
    expect(tracker.subscribersFor('s-race-1').sort()).toEqual(['r0:c1', 'r0:c2']);

    // 仍有 r0:c2 订阅，不归零
    expect(tracker.unsubscribe('r0:c1', 's-race-1')).toEqual([]);
    expect(tracker.subscribersFor('s-race-1')).toEqual(['r0:c2']);

    // 最后一个订阅者断开：返回归零孤儿 sessionId
    expect(tracker.clearConn('r0:c2')).toEqual(['s-race-1']);
    expect(tracker.hasSubscribers('s-race-1')).toBe(false);
    expect(tracker.subscribersFor('s-race-1')).toEqual([]);

    // clearAllConns 返回所有归零会话
    tracker.subscribe('r0:c1', 's-a');
    tracker.subscribe('r0:c2', 's-b');
    expect(tracker.clearAllConns().sort()).toEqual(['s-a', 's-b']);
  });

  it('dropSession 清除全部连接对该会话的订阅，单连接超上限按 LRU 淘汰并返回孤儿会话', () => {
    const tracker = new LaneStreamTracker();
    const evicted: string[] = [];
    for (let i = 0; i < 10; i += 1) {
      evicted.push(...tracker.subscribe('r0:c1', `s-${i}`));
    }
    expect(evicted).toEqual(['s-0', 's-1']);
    expect(tracker.hasSubscribers('s-0')).toBe(false);
    expect(tracker.hasSubscribers('s-1')).toBe(false);
    expect(tracker.hasSubscribers('s-9')).toBe(true);

    tracker.dropSession('s-9');
    expect(tracker.hasSubscribers('s-9')).toBe(false);
  });
});

describe('buildTurnStreamBaseline / buildTurnThinkingBaseline', () => {
  it('活跃未结束回合重建多段正文（\\n\\n 拼接）、跳过 planDoc，并准确标记 sawDivider / toolIds / messageId', () => {
    const thinkId = `h${++seq}`;
    const messages: UnifiedMessage[] = [
      msg({ kind: 'user', id: `u${++seq}`, turnId: 1, text: 'q', createdAt: 1 }),
      msg({ kind: 'text', id: `t${++seq}`, turnId: 1, text: '旧回合', streaming: false, createdAt: 2 }),
      msg({ kind: 'turn_end', id: `e${++seq}`, turnId: 1, stopReason: 'end_turn', createdAt: 3 }),
      msg({ kind: 'user', id: `u${++seq}`, turnId: 2, text: 'q2', createdAt: 4 }),
      msg({ kind: 'text', id: `t${++seq}`, turnId: 2, text: '计划卡', planDoc: true, streaming: false, createdAt: 5 }),
      msg({ kind: 'text', id: `t${++seq}`, turnId: 2, text: '第一段', streaming: false, createdAt: 6 }),
      msg({ kind: 'tool_call', id: `k${++seq}`, turnId: 2, toolCallId: 'tc-1', title: 'Bash', toolKind: 'execute', status: 'completed', createdAt: 7 }),
      msg({ kind: 'text', id: `t${++seq}`, turnId: 2, text: '第二段前半', streaming: true, createdAt: 8 }),
      msg({ kind: 'thinking', id: thinkId, turnId: 2, text: '思考中...', streaming: true, createdAt: 9 }),
    ];

    const base = buildTurnStreamBaseline(messages);
    expect(base).not.toBeNull();
    expect(base!.turnId).toBe(2);
    expect(base!.text).toBe('第一段\n\n第二段前半');
    expect(base!.sawDivider).toBe(true);
    expect(base!.toolIds.has('tc-1')).toBe(true);

    const think = buildTurnThinkingBaseline(messages);
    expect(think).toEqual({ turnId: 2, text: '思考中...', messageId: thinkId });
    expect(findTrailingThinkingMessageId(messages, 2)).toBe(thinkId);
  });

  it('跳过 turnId < 0 哨兵消息（system/error），支持 turnId === 0，且识别 plan/user 分隔符与无正文前工具', () => {
    const messages: UnifiedMessage[] = [
      msg({ kind: 'user', id: 'u0', turnId: 0, text: 'q0', createdAt: 1 }),
      msg({ kind: 'text', id: 't0', turnId: 0, text: '正文一', streaming: false, createdAt: 2 }),
      msg({ kind: 'system', id: 'sys-1', turnId: -1, text: '系统提示', createdAt: 3 }),
      msg({ kind: 'plan', id: 'p0', turnId: 0, entries: [], createdAt: 4 }),
      msg({ kind: 'error', id: 'err-1', turnId: -1, message: '瞬时告警', createdAt: 5 }),
    ];
    const base = buildTurnStreamBaseline(messages);
    expect(base).toMatchObject({ turnId: 0, text: '正文一', sawDivider: true });

    // 尚无正文但已有工具：collectOpenTurnToolIds 保留已有 toolCallId
    const preText: UnifiedMessage[] = [
      msg({ kind: 'user', id: 'u1', turnId: 3, text: 'q3', createdAt: 10 }),
      msg({ kind: 'tool_call', id: 'k1', turnId: 3, toolCallId: 'tc-pre', title: 'Read', toolKind: 'read', status: 'in_progress', createdAt: 11 }),
      msg({ kind: 'thinking', id: 'th-3', turnId: 3, text: '读完再想', streaming: true, createdAt: 12 }),
    ];
    expect(buildTurnStreamBaseline(preText)).toBeNull();
    const tools = collectOpenTurnToolIds(preText);
    expect(tools?.turnId).toBe(3);
    expect(tools?.toolIds.has('tc-pre')).toBe(true);
    expect(findTrailingThinkingMessageId(preText, 3)).toBe('th-3');
  });

  it('已结束回合或尾部思考已非流式时返回 null', () => {
    const closed: UnifiedMessage[] = [
      msg({ kind: 'user', id: `u${++seq}`, turnId: 1, text: 'q', createdAt: 1 }),
      msg({ kind: 'text', id: `t${++seq}`, turnId: 1, text: '完结', streaming: false, createdAt: 2 }),
      msg({ kind: 'turn_end', id: `e${++seq}`, turnId: 1, stopReason: 'end_turn', createdAt: 3 }),
    ];
    expect(buildTurnStreamBaseline(closed)).toBeNull();
    expect(buildTurnThinkingBaseline(closed)).toBeNull();

    const finishedThink: UnifiedMessage[] = [
      msg({ kind: 'user', id: `u${++seq}`, turnId: 2, text: 'q', createdAt: 1 }),
      msg({ kind: 'thinking', id: `h${++seq}`, turnId: 2, text: '想完了', streaming: false, createdAt: 2 }),
    ];
    expect(buildTurnThinkingBaseline(finishedThink)).toBeNull();
  });

  it('超长活跃流超过上限时保守返回 null（回退常规落盘对齐）', () => {
    const huge: UnifiedMessage[] = [
      msg({ kind: 'text', id: `t${++seq}`, turnId: 1, text: 'x'.repeat(MAX_STREAM_ACCUMULATED_CHARS + 1), streaming: true, createdAt: 1 }),
    ];
    expect(buildTurnStreamBaseline(huge)).toBeNull();
  });
});
