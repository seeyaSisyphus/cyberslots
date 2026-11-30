import { describe, expect, it } from 'vitest';

import {
  claimBoundarySteerOwners,
  decideSteerEchoPlacement,
  decideSteerOnTurnEnd,
  findSteerMorphologyAnomalies,
  isAbortingTurnStopReason,
  shouldHoldAutoDispatchOnTurnEnd,
  shouldSettleSteeredCommandOnTurnEnd,
  type SteerPolicy,
} from './steerPolicy';

const inTurn: SteerPolicy = { ackMode: 'confirmable', turnTopology: 'in-turn' };
const hybrid: SteerPolicy = { ackMode: 'confirmable', turnTopology: 'hybrid', handoffTimeoutMs: 4_000 };
const splitting: SteerPolicy = { ackMode: 'confirmable', turnTopology: 'turn-splitting', handoffTimeoutMs: 4_000 };
const boundary: SteerPolicy = { ackMode: 'boundary-emulated', turnTopology: 'in-turn' };
const pending = { messageId: 'm1' };

describe('steerPolicy 回合末二维裁决', () => {
  it.each([
    ['end_turn', undefined, false],
    ['background', undefined, false],
    ['max_tokens', undefined, false],
    ['length', undefined, false],
    ['cancelled', undefined, true],
    ['interrupted', undefined, true],
    ['aborted', undefined, true],
    ['error', undefined, true],
    ['end_turn', true, true],
    [undefined, undefined, true],
  ])('isAbortingTurnStopReason(%s, %s) => %s', (reason, stopped, expected) => {
    expect(isAbortingTurnStopReason(reason, stopped)).toBe(expected);
  });

  it('in-turn 确认型在自然结束与中止都于 turn.ended 前取消未消费项', () => {
    expect(decideSteerOnTurnEnd(inTurn, pending, 'end_turn')).toEqual({ action: 'cancel', reason: 'engine' });
    expect(decideSteerOnTurnEnd(inTurn, pending, 'error')).toEqual({ action: 'cancel', reason: 'engine' });
  });

  it.each([hybrid, splitting])('切回合画像在非中止结束进入有界交接，在中止时立即取消', (policy) => {
    expect(decideSteerOnTurnEnd(policy, pending, 'end_turn')).toEqual({ action: 'split-handoff' });
    expect(decideSteerOnTurnEnd(policy, pending, 'background')).toEqual({ action: 'split-handoff' });
    expect(decideSteerOnTurnEnd(policy, pending, 'cancelled')).toEqual({ action: 'cancel', reason: 'engine' });
  });

  it('边界模拟型只在自然结束且无新输出时落到 turn_end 后，中止与错误一律取消不回显', () => {
    expect(decideSteerOnTurnEnd(boundary, pending, 'end_turn')).toEqual({
      action: 'boundary-after-turn-end',
      bindNextTurnOwner: true,
    });
    expect(decideSteerOnTurnEnd(boundary, { ...pending, hasNewOutput: true }, 'end_turn')).toEqual({ action: 'none' });
    expect(decideSteerOnTurnEnd(boundary, pending, 'error')).toEqual({
      action: 'cancel',
      reason: 'engine',
    });
    expect(decideSteerOnTurnEnd(boundary, pending, 'cancelled')).toEqual({
      action: 'cancel',
      reason: 'engine',
    });
    expect(decideSteerOnTurnEnd(boundary, pending, 'end_turn', true)).toEqual({
      action: 'cancel',
      reason: 'engine',
    });
  });
});

describe('steerPolicy 队列、因果与回显', () => {
  it('只有真实 split-handoff 才挂起自动派发，in-turn 与交接结束一律放行', () => {
    expect(shouldHoldAutoDispatchOnTurnEnd(hybrid, { active: true })).toBe(true);
    expect(shouldHoldAutoDispatchOnTurnEnd(hybrid, { active: false })).toBe(false);
    expect(shouldHoldAutoDispatchOnTurnEnd(inTurn, { active: true })).toBe(false);
    expect(shouldHoldAutoDispatchOnTurnEnd(boundary, { active: true })).toBe(false);
  });

  it('steered 命令在交接中不结清，异常/超时/in-turn 正常结清，主命令不受挂起影响', () => {
    const steered = { status: 'steered' } as const;
    expect(shouldSettleSteeredCommandOnTurnEnd(hybrid, steered, { stopReason: 'end_turn', handoffActive: true })).toBe(false);
    expect(shouldSettleSteeredCommandOnTurnEnd(hybrid, steered, { stopReason: 'end_turn', handoffActive: false })).toBe(true);
    expect(shouldSettleSteeredCommandOnTurnEnd(hybrid, steered, { stopReason: 'error', handoffActive: true })).toBe(true);
    expect(shouldSettleSteeredCommandOnTurnEnd(inTurn, steered, { stopReason: 'end_turn', handoffActive: true })).toBe(true);
    expect(shouldSettleSteeredCommandOnTurnEnd(inTurn, steered, { stopReason: 'end_turn', nextTurnClaimPending: true })).toBe(false);
    expect(shouldSettleSteeredCommandOnTurnEnd(boundary, steered, { stopReason: 'end_turn', nextTurnClaimPending: true })).toBe(false);
    expect(shouldSettleSteeredCommandOnTurnEnd(hybrid, steered, { stopReason: 'aborted', nextTurnClaimPending: true })).toBe(false);
    expect(shouldSettleSteeredCommandOnTurnEnd(hybrid, { status: 'bound' }, { stopReason: 'end_turn', handoffActive: true })).toBe(true);
  });

  it('协议证据永远优先于静态拓扑与边界猜测', () => {
    expect(decideSteerEchoPlacement({ ...pending, ackMode: 'confirmable', confirmedTurnId: 7 })).toEqual({
      action: 'echo-confirmed',
      turnId: 7,
    });
    expect(decideSteerEchoPlacement({ ...pending, ackMode: 'confirmable', activeTurnId: 3, turnEnded: true })).toEqual({ action: 'hold' });
  });

  it('边界回显支持工具终态后的同回合与无输出 turn_end 后两种位置', () => {
    expect(decideSteerEchoPlacement({ ...pending, ackMode: 'boundary-emulated', activeTurnId: 4, boundaryReady: true })).toEqual({
      action: 'echo-in-turn',
      turnId: 4,
    });
    expect(decideSteerEchoPlacement({ ...pending, ackMode: 'boundary-emulated', turnEnded: true, stopReason: 'end_turn' })).toEqual({
      action: 'echo-after-turn-end',
      turnId: 0,
      bindNextTurnOwner: true,
    });
    expect(decideSteerEchoPlacement({ ...pending, ackMode: 'boundary-emulated', turnEnded: true, stopReason: 'cancelled' })).toEqual({
      action: 'cancel',
      reason: 'engine',
    });
    expect(decideSteerEchoPlacement({ ...pending, ackMode: 'boundary-emulated', turnEnded: true, stopReason: 'error' })).toEqual({
      action: 'cancel',
      reason: 'engine',
    });
    expect(decideSteerEchoPlacement({ ...pending, ackMode: 'boundary-emulated', turnEnded: true, stopReason: 'end_turn', userStopped: true })).toEqual({
      action: 'cancel',
      reason: 'engine',
    });
    expect(decideSteerEchoPlacement({ ...pending, ackMode: 'boundary-emulated', turnEnded: true, stopReason: 'end_turn', hasNewOutput: true })).toEqual({
      action: 'hold',
    });
  });

  it('多条边界项按 FIFO 全部认领下一回合，已归属项不被旧回合抢走', () => {
    const result = claimBoundarySteerOwners([
      { messageId: 'a' },
      { messageId: 'b' },
      { messageId: 'old', activeTurnId: 1 },
    ], 2);
    expect(result.claimed.map((entry) => [entry.messageId, entry.activeTurnId])).toEqual([['a', 2], ['b', 2]]);
    expect(result.remaining.map((entry) => entry.messageId)).toEqual(['old']);
  });
});

describe('steerPolicy 流形态异常检测', () => {
  it('捕获孤儿回显、倒置 turn_end、background 误标和气泡贴在旧 turn_end 前', () => {
    const messages = [
      { id: 'u1', kind: 'user', turnId: 1 },
      { id: 'e2', kind: 'turn_end', turnId: 2, stopReason: 'background' },
      { id: 'u2', kind: 'user', turnId: 2 },
      { id: 'orphan', kind: 'user', turnId: 0 },
      { id: 'e1', kind: 'turn_end', turnId: 1, stopReason: 'end_turn' },
      { id: 'same', kind: 'user', turnId: 1 },
    ];
    expect(findSteerMorphologyAnomalies(messages).map((entry) => entry.code)).toEqual([
      'background-steer-continuation',
      'orphan-echo',
      'turn-end-order-inversion',
      'user-before-substantive-turn-end',
    ]);
  });

  it('合法的 split 与 in-turn 形态不产生异常', () => {
    expect(findSteerMorphologyAnomalies([
      { id: 'u1', kind: 'user', turnId: 1 },
      { id: 'e1', kind: 'turn_end', turnId: 1, stopReason: 'end_turn' },
      { id: 'u2', kind: 'user', turnId: 2 },
      { id: 't2', kind: 'text', turnId: 2 },
      { id: 'e2', kind: 'turn_end', turnId: 2, stopReason: 'end_turn' },
    ])).toEqual([]);
  });

  it('中止回合后有意留存的无归属边界 user(turnId<=0) 即使后续有新回合收尾也不误判 orphan-echo', () => {
    expect(findSteerMorphologyAnomalies([
      { id: 'u1', kind: 'user', turnId: 1 },
      { id: 'e1', kind: 'turn_end', turnId: 1, stopReason: 'error' },
      { id: 'u-abort', kind: 'user', turnId: 0 },
      { id: 'u2', kind: 'user', turnId: 2 },
      { id: 'e2', kind: 'turn_end', turnId: 2, stopReason: 'end_turn' },
    ])).toEqual([]);
  });

  it('契约504：cancelled/interrupted 中止后的同代迟到 user(turnId>0) 不误报，而 end_turn 后同回合必报', () => {
    expect(findSteerMorphologyAnomalies([
      { id: 'u1', kind: 'user', turnId: 1 },
      { id: 'e1', kind: 'turn_end', turnId: 1, stopReason: 'cancelled', userStopped: true },
      { id: 'u-late', kind: 'user', turnId: 1 },
    ])).toEqual([]);
    expect(findSteerMorphologyAnomalies([
      { id: 'u1', kind: 'user', turnId: 1 },
      { id: 'e1', kind: 'turn_end', turnId: 1, stopReason: 'interrupted' },
      { id: 'u-late', kind: 'user', turnId: 1 },
    ])).toEqual([]);
    expect(
      findSteerMorphologyAnomalies([
        { id: 'u1', kind: 'user', turnId: 1 },
        { id: 'e1', kind: 'turn_end', turnId: 1, stopReason: 'end_turn' },
        { id: 'u-bogus', kind: 'user', turnId: 1 },
      ]).map((entry) => entry.code),
    ).toEqual(['user-before-substantive-turn-end']);
  });
});
