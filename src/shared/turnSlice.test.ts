import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from './types';
import { buildStream, foldFinishedTurns } from './turnFold';
import { sliceRecentTurns } from './turnSlice';

let seq = 0;
const nextId = (prefix: string): string => `${prefix}-${++seq}`;

function userMsg(turnId: number, text = 'hello', extra?: Partial<Extract<UnifiedMessage, { kind: 'user' }>>): UnifiedMessage {
  return {
    kind: 'user',
    id: nextId('u'),
    turnId,
    text,
    createdAt: seq * 10,
    ...extra,
  };
}

function textMsg(turnId: number, text = 'reply'): UnifiedMessage {
  return {
    kind: 'text',
    id: nextId('txt'),
    turnId,
    text,
    streaming: false,
    createdAt: seq * 10,
  };
}

function toolMsg(turnId: number, toolName = 'read'): UnifiedMessage {
  return {
    kind: 'tool_call',
    id: nextId('tc'),
    turnId,
    toolCallId: nextId('call'),
    title: toolName,
    toolKind: 'read',
    toolName,
    status: 'completed',
    createdAt: seq * 10,
  };
}

function turnEndMsg(turnId: number, stopReason = 'end_turn'): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: nextId('end'),
    turnId,
    stopReason,
    createdAt: seq * 10,
  };
}

function permissionMsg(turnId: number, answeredOptionId?: string): UnifiedMessage {
  return {
    kind: 'permission',
    id: nextId('perm'),
    turnId,
    requestId: nextId('req'),
    title: 'Allow bash?',
    options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }],
    answeredOptionId,
    createdAt: seq * 10,
  };
}

function askUserMsg(turnId: number, answeredOptionId?: string): UnifiedMessage {
  return {
    kind: 'ask_user',
    id: nextId('ask'),
    turnId,
    requestId: nextId('qreq'),
    question: 'Which approach?',
    options: [{ optionId: 'a', name: 'Option A', kind: 'allow_once' }],
    answeredOptionId,
    createdAt: seq * 10,
  };
}

describe('sliceRecentTurns', () => {
  it('空数组或无需裁剪时原样返回输入数组引用', () => {
    const empty: UnifiedMessage[] = [];
    const emptyRes = sliceRecentTurns(empty, 2);
    expect(emptyRes.messages).toBe(empty);
    expect(emptyRes.omittedCount).toBe(0);
    expect(emptyRes.omittedTurns).toBe(0);

    const twoTurns = [
      userMsg(1),
      textMsg(1),
      turnEndMsg(1),
      userMsg(2),
      textMsg(2),
      turnEndMsg(2),
    ];
    const exactRes = sliceRecentTurns(twoTurns, 2);
    expect(exactRes.messages).toBe(twoTurns);
    expect(exactRes.omittedCount).toBe(0);
    expect(exactRes.omittedTurns).toBe(0);

    const oneTurnMoreCap = sliceRecentTurns(twoTurns, 5);
    expect(oneTurnMoreCap.messages).toBe(twoTurns);
    expect(oneTurnMoreCap.omittedCount).toBe(0);
    expect(oneTurnMoreCap.omittedTurns).toBe(0);
  });

  it('maxTurns <= 0 / NaN / Infinity 时保留全量且原样返回引用', () => {
    const msgs = [
      userMsg(1),
      textMsg(1),
      turnEndMsg(1),
      userMsg(2),
      textMsg(2),
      turnEndMsg(2),
      userMsg(3),
      textMsg(3),
      turnEndMsg(3),
    ];
    for (const cap of [0, -1, -Infinity, Number.NaN, Infinity]) {
      const res = sliceRecentTurns(msgs, cap);
      expect(res.messages).toBe(msgs);
      expect(res.omittedCount).toBe(0);
      expect(res.omittedTurns).toBe(0);
    }
  });

  it('只按闭合的 turn_end 边界切片，并把末尾未闭合消息算作当前进行中回合', () => {
    const t1 = [userMsg(1), textMsg(1), turnEndMsg(1)];
    const t2 = [userMsg(2), toolMsg(2), textMsg(2), turnEndMsg(2)];
    const t3 = [userMsg(3), textMsg(3), turnEndMsg(3)];
    const active = [userMsg(4), toolMsg(4)];

    // 4 个回合（3 闭合 + 1 进行中），取最近 2 个 → 留 t3 + active，省掉 t1 + t2
    const all = [...t1, ...t2, ...t3, ...active];
    const res = sliceRecentTurns(all, 2);
    expect(res.messages).toEqual([...t3, ...active]);
    expect(res.omittedCount).toBe(t1.length + t2.length);
    expect(res.omittedTurns).toBe(2);

    // 默认 maxTurns=2 与显式传 2 一致
    expect(sliceRecentTurns(all)).toEqual(res);

    // maxTurns=1 且末尾在进行中 → 只留 active，省掉 3 个已闭合回合
    const onlyActive = sliceRecentTurns(all, 1);
    expect(onlyActive.messages).toEqual(active);
    expect(onlyActive.omittedCount).toBe(t1.length + t2.length + t3.length);
    expect(onlyActive.omittedTurns).toBe(3);
  });

  it('关键约束：绝不在 turn_end 内的 mid-turn user（steer 回显 / goal 改写）处切分', () => {
    const t1 = [userMsg(1, 't1'), textMsg(1, 'r1'), turnEndMsg(1)];
    const t2Head = userMsg(2, 't2 start');
    const t2Tool1 = toolMsg(2, 'read');
    const t2Steer = userMsg(2, 'steer mid-turn', { steer: true });
    const t2Tool2 = toolMsg(2, 'grep');
    const t2GoalEdit = userMsg(2, 'goal live edit', { sentAsGoal: true });
    const t2Tail = textMsg(2, 'final t2');
    const t2End = turnEndMsg(2);
    const t2 = [t2Head, t2Tool1, t2Steer, t2Tool2, t2GoalEdit, t2Tail, t2End];
    const t3 = [userMsg(3, 't3'), textMsg(3, 'r3'), turnEndMsg(3)];

    // 若误按 user 切，t2 会被拆成 3 段，maxTurns=2 会丢失 t2Head/t2Tool1/t2Steer！
    const all = [...t1, ...t2, ...t3];
    const res = sliceRecentTurns(all, 2);
    expect(res.messages).toEqual([...t2, ...t3]);
    expect(res.omittedCount).toBe(t1.length);
    expect(res.omittedTurns).toBe(1);

    // 验证保留完整回合后，turnFold 的 Worked for 与流结构与单看 t2+t3 完全一致
    const foldedSliced = foldFinishedTurns(buildStream(res.messages), res.messages);
    const foldedExpected = foldFinishedTurns(buildStream([...t2, ...t3]), [...t2, ...t3]);
    expect(foldedSliced).toEqual(foldedExpected);

    // 单个未闭合回合内含多条 steer user 消息时，maxTurns=1 也不得切片
    const singleOpen = [t2Head, t2Tool1, t2Steer, t2Tool2];
    const singleRes = sliceRecentTurns(singleOpen, 1);
    expect(singleRes.messages).toBe(singleOpen);
    expect(singleRes.omittedCount).toBe(0);
    expect(singleRes.omittedTurns).toBe(0);
  });

  it('安全约束：切点前存在未作答 permission 时回拉到该回合起点（若最早在首回合则保持原引用）', () => {
    const t0 = [userMsg(1), permissionMsg(1, undefined), textMsg(1), turnEndMsg(1)];
    const t1 = [userMsg(2), textMsg(2), turnEndMsg(2)];
    const t2 = [userMsg(3), textMsg(3), turnEndMsg(3)];
    const t3 = [userMsg(4), textMsg(4), turnEndMsg(4)];

    const allFrom0 = [...t0, ...t1, ...t2, ...t3];
    const res0 = sliceRecentTurns(allFrom0, 2);
    expect(res0.messages).toBe(allFrom0);
    expect(res0.omittedCount).toBe(0);
    expect(res0.omittedTurns).toBe(0);

    // 若未作答 ask_user 落在 t1（中间回合），且前面还有已结束的 t0，只省掉 t0
    const t0Clean = [userMsg(10), textMsg(10), turnEndMsg(10)];
    const t1WithAsk = [
      userMsg(11),
      toolMsg(11, 'read'),
      userMsg(11, 'steer before ask', { steer: true }),
      askUserMsg(11, undefined),
      turnEndMsg(11),
    ];
    const allFrom1 = [...t0Clean, ...t1WithAsk, ...t2, ...t3];
    const res1 = sliceRecentTurns(allFrom1, 2);
    expect(res1.messages).toEqual([...t1WithAsk, ...t2, ...t3]);
    expect(res1.omittedCount).toBe(t0Clean.length);
    expect(res1.omittedTurns).toBe(1);
  });

  it('切点前有多个未作答请求时，回拉到最早一条所在回合的起点', () => {
    const t0 = [userMsg(1), textMsg(1), turnEndMsg(1)];
    const t1 = [userMsg(2), askUserMsg(2, undefined), turnEndMsg(2)];
    const t2 = [userMsg(3), permissionMsg(3, undefined), turnEndMsg(3)];
    const t3 = [userMsg(4), textMsg(4), turnEndMsg(4)];

    const all = [...t0, ...t1, ...t2, ...t3];
    const res = sliceRecentTurns(all, 1);
    expect(res.messages).toEqual([...t1, ...t2, ...t3]);
    expect(res.omittedCount).toBe(t0.length);
    expect(res.omittedTurns).toBe(1);
  });

  it('已作答或已取消（answeredOptionId !== undefined）的请求不阻止切片', () => {
    const t0 = [userMsg(1), permissionMsg(1, 'allow_once'), askUserMsg(1, '__cancelled__'), turnEndMsg(1)];
    const t1 = [userMsg(2), permissionMsg(2, ''), turnEndMsg(2)];
    const t2 = [userMsg(3), textMsg(3), turnEndMsg(3)];

    const all = [...t0, ...t1, ...t2];
    const res = sliceRecentTurns(all, 1);
    expect(res.messages).toEqual(t2);
    expect(res.omittedCount).toBe(t0.length + t1.length);
    expect(res.omittedTurns).toBe(2);
  });

  it('未作答请求本身就在保留窗口内时正常按 maxTurns 切片', () => {
    const t0 = [userMsg(1), textMsg(1), turnEndMsg(1)];
    const t1 = [userMsg(2), textMsg(2), turnEndMsg(2)];
    const t2 = [userMsg(3), permissionMsg(3, undefined)];

    const all = [...t0, ...t1, ...t2];
    const res = sliceRecentTurns(all, 2);
    expect(res.messages).toEqual([...t1, ...t2]);
    expect(res.omittedCount).toBe(t0.length);
    expect(res.omittedTurns).toBe(1);
  });

  it('相邻/末尾重复 turn_end 孤立段不占用保留回合额度，不裁丢最后一个完整回合（O2）', () => {
    const t1 = [userMsg(1, 'first'), textMsg(1, 'r1'), turnEndMsg(1)];
    const t2 = [userMsg(2, 'second'), textMsg(2, 'r2'), turnEndMsg(2)];
    const dupEnd = turnEndMsg(2, 'end_turn');

    // 末尾多出重复 turn_end 时，maxTurns=1 仍保留 t2（连同末尾重复 turn_end），仅省略 t1
    const withTrailingDup = [...t1, ...t2, dupEnd];
    const resTrailing = sliceRecentTurns(withTrailingDup, 1);
    expect(resTrailing.messages).toEqual([...t2, dupEnd]);
    expect(resTrailing.omittedCount).toBe(t1.length);
    expect(resTrailing.omittedTurns).toBe(1);

    // 中间多出相邻 turn_end 且首部有孤立 turn_end 时，只按实际内容回合计数
    const orphanLead = turnEndMsg(0, 'end_turn');
    const midDup = turnEndMsg(1, 'end_turn');
    const t3 = [userMsg(3, 'third'), textMsg(3, 'r3'), turnEndMsg(3)];
    const withMidAndLead = [orphanLead, ...t1, midDup, ...t2, ...t3];
    const resMid = sliceRecentTurns(withMidAndLead, 2);
    expect(resMid.messages).toEqual([...t2, ...t3]);
    expect(resMid.omittedCount).toBe(1 + t1.length + 1);
    expect(resMid.omittedTurns).toBe(1);

    // 仅 1 个内容回合 + 前导孤立 turn_end 时，maxTurns=1 无真实回合可省 → 原样返回引用
    const oneTurnWithOrphanLead = [orphanLead, ...t1];
    const resSingle = sliceRecentTurns(oneTurnWithOrphanLead, 1);
    expect(resSingle.messages).toBe(oneTurnWithOrphanLead);
    expect(resSingle.omittedCount).toBe(0);
    expect(resSingle.omittedTurns).toBe(0);
  });
});
