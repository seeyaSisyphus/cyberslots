import { describe, expect, it } from 'vitest';

import type { EngineId, UnifiedMessage } from '@shared/types';

import { OmpToolPlaceholderFilter, reconcileOmpToolPlaceholderHistory } from './toolPlaceholder';

const makeFilter = () => new OmpToolPlaceholderFilter({ emit: () => undefined, accumulateText: () => undefined });

const text = (id: string, messageId: string | undefined, value = '.', turnId = 1): UnifiedMessage => ({
  kind: 'text',
  id,
  turnId,
  text: value,
  streaming: false,
  createdAt: 1,
  ...(messageId ? { messageId } : {}),
});

const thinking = (id: string, messageId: string, value = '.'): UnifiedMessage => ({
  ...(text(id, messageId, value) as Extract<UnifiedMessage, { kind: 'text' }>),
  kind: 'thinking',
});

const tool = (id = 'call-1', turnId = 1): UnifiedMessage => ({
  kind: 'tool_call',
  id,
  turnId,
  toolCallId: id,
  title: 'read',
  toolKind: 'read',
  status: 'completed',
  createdAt: 2,
});

const turnEnd = (engine: EngineId = 'omp', turnId = 1): UnifiedMessage => ({
  kind: 'turn_end',
  id: `end-${engine}-${turnId}`,
  turnId,
  engine,
  stopReason: 'end_turn',
  createdAt: 3,
});

describe('OmpToolPlaceholderFilter — 流式工具占位点', () => {
  it('实测形态：text/thinking 都只有单点，message_end 带 toolCall → 全丢弃', () => {
    const filter = makeFilter();
    expect(filter.read('thinking_delta', 'msg-9', '.')).toEqual([]);
    expect(filter.read('text_delta', 'msg-9', '.')).toEqual([]);
    expect(filter.finishMessage(true)).toEqual([]);
  });

  it('message_end 缺失时，工具开始事件也能丢弃待定占位点', () => {
    const filter = makeFilter();
    expect(filter.read('text_delta', 'msg-7', '.')).toEqual([]);
    filter.discardPending();
    expect(filter.flush()).toEqual([]);
  });

  it('普通句末点作为独立 delta 到达也原样保留', () => {
    const filter = makeFilter();
    expect(filter.read('text_delta', 'msg-1', '已完成')).toEqual([{ channel: 'text', messageId: 'msg-1', text: '已完成' }]);
    expect(filter.read('text_delta', 'msg-1', '.')).toEqual([{ channel: 'text', messageId: 'msg-1', text: '.' }]);
    expect(filter.finishMessage(false)).toEqual([]);
  });

  it('首 delta 是点但后续还有正文 → 拼接放行，不误删省略号或小数', () => {
    const filter = makeFilter();
    expect(filter.read('text_delta', 'msg-2', '.')).toEqual([]);
    expect(filter.read('text_delta', 'msg-2', '.')).toEqual([{ channel: 'text', messageId: 'msg-2', text: '..' }]);
    expect(filter.read('text_delta', 'msg-2', '.')).toEqual([{ channel: 'text', messageId: 'msg-2', text: '.' }]);
    expect(filter.finishMessage(false)).toEqual([]);
  });

  it('整条消息确实只回答一个点且无工具 → finish 时补发，不丢正常回答', () => {
    const filter = makeFilter();
    expect(filter.read('text_delta', 'msg-3', '.')).toEqual([]);
    expect(filter.finishMessage(false)).toEqual([{ channel: 'text', messageId: 'msg-3', text: '.' }]);
  });

  it('换 messageId 时按原顺序冲刷旧消息，新消息不受影响', () => {
    const filter = makeFilter();
    filter.read('thinking_delta', 'msg-old', '.');
    filter.read('text_delta', 'msg-old', '.');
    expect(filter.read('text_delta', 'msg-new', '正文')).toEqual([
      { channel: 'thinking', messageId: 'msg-old', text: '.' },
      { channel: 'text', messageId: 'msg-old', text: '.' },
      { channel: 'text', messageId: 'msg-new', text: '正文' },
    ]);
  });

  it('缺 messageId 完全旁路，即使随后出现工具也不猜删', () => {
    const filter = makeFilter();
    expect(filter.read('text_delta', undefined, '.')).toEqual([{ channel: 'text', text: '.' }]);
    expect(filter.finishMessage(true)).toEqual([]);
  });
});

describe('reconcileOmpToolPlaceholderHistory — 历史自愈', () => {
  it('同一消息的思考点 + 正文点紧接工具卡 → 两条都移除', () => {
    const rows = [thinking('think-1', 'msg-9'), text('text-1', 'msg-9'), tool(), text('answer', 'msg-10', '结论'), turnEnd()];
    expect(reconcileOmpToolPlaceholderHistory(rows).map((m) => m.id)).toEqual(['call-1', 'answer', 'end-omp-1']);
  });

  it('正常思考不妨碍识别正文占位点：只删正文点，思考原文保留', () => {
    const rows = [thinking('think-body', 'msg-29', '继续审查'), text('text-dot', 'msg-29'), tool(), turnEnd()];
    expect(reconcileOmpToolPlaceholderHistory(rows).map((m) => m.id)).toEqual(['think-body', 'call-1', 'end-omp-1']);
  });

  it('末尾待定单点尚无工具证据 → 保留', () => {
    const rows = [text('dot', 'msg-128'), turnEnd()];
    expect(reconcileOmpToolPlaceholderHistory(rows)).toBe(rows);
  });

  it('同一消息已有正常正文时，其后的点不按占位处理', () => {
    const rows = [text('body', 'msg-1', '先说明'), text('dot', 'msg-1'), tool(), turnEnd()];
    expect(reconcileOmpToolPlaceholderHistory(rows)).toBe(rows);
  });

  it('缺 messageId 或工具跨回合时不删', () => {
    const withoutId = [text('dot', undefined), tool(), turnEnd()];
    expect(reconcileOmpToolPlaceholderHistory(withoutId)).toBe(withoutId);
    const otherTurn = [text('dot', 'msg-1', '.', 1), tool('call-2', 2), turnEnd('omp', 1), turnEnd('omp', 2)];
    expect(reconcileOmpToolPlaceholderHistory(otherTurn)).toBe(otherTurn);
  });

  it('混合引擎会话按回合标记定点：OMP 点删除，codex 同形内容保留', () => {
    const rows = [
      text('omp-dot', 'msg-1', '.', 1),
      tool('call-1', 1),
      turnEnd('omp', 1),
      text('codex-dot', 'msg-2', '.', 2),
      tool('call-2', 2),
      turnEnd('codex', 2),
    ];
    expect(reconcileOmpToolPlaceholderHistory(rows).map((m) => m.id)).toEqual([
      'call-1',
      'end-omp-1',
      'codex-dot',
      'call-2',
      'end-codex-2',
    ]);
  });

  it('收敛幂等，且不改变无关消息身份', () => {
    const rows = [text('dot', 'msg-1'), tool(), text('answer', 'msg-2', '正常.'), turnEnd()];
    const once = reconcileOmpToolPlaceholderHistory(rows);
    expect(reconcileOmpToolPlaceholderHistory(once)).toBe(once);
    expect(once[1]).toBe(rows[2]);
  });
});
