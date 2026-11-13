/**
 * antigravityTurnFinish 单测 —— 收尾顺序编排（P3 第十七刀）。
 *
 * 顺序契约：
 *   cancelPending → emitUsageUpdate → [error] → turn.ended → session.status(idle)
 * 且 idle 是最后一帧；无错时不出现 error。
 */
import { describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

import { finishAntigravityTurn } from './antigravityTurnFinish';

function makeDeps(log: string[], events: EngineEvent[]) {
  return {
    cancelPending: vi.fn(() => log.push('cancelPending')),
    emitUsageUpdate: vi.fn(() => log.push('usage.update')),
    emit: vi.fn((event: EngineEvent) => {
      log.push(event.type);
      events.push(event);
    }),
  };
}

describe('finishAntigravityTurn', () => {
  it('★ 有错时的精确顺序：cancel → usage → error → turn.ended → idle', () => {
    const log: string[] = [];
    const events: EngineEvent[] = [];
    finishAntigravityTurn(
      {
        turnId: 7,
        stopReason: 'error',
        selfResumed: false,
        error: { message: 'boom', code: 'antigravity-x', transient: true },
      },
      makeDeps(log, events),
    );
    expect(log).toEqual(['cancelPending', 'usage.update', 'error', 'turn.ended', 'session.status']);
    expect(events.at(-1)).toMatchObject({ type: 'session.status', status: 'idle' });
    expect(events.find((e) => e.type === 'error')).toMatchObject({ code: 'antigravity-x', transient: true });
  });

  it('无错时没有 error 帧；用量/终态顺序不变', () => {
    const log: string[] = [];
    const events: EngineEvent[] = [];
    finishAntigravityTurn(
      { turnId: 8, stopReason: 'end_turn', selfResumed: false },
      makeDeps(log, events),
    );
    expect(log).toEqual(['cancelPending', 'usage.update', 'turn.ended', 'session.status']);
    expect(events.some((event) => event.type === 'error')).toBe(false);
  });

  it('★ idle 必须是最后一帧（之后再有帧 = 二次收尾）', () => {
    const log: string[] = [];
    const events: EngineEvent[] = [];
    finishAntigravityTurn(
      { turnId: 9, stopReason: 'background', selfResumed: true },
      makeDeps(log, events),
    );
    expect(events.at(-1)).toMatchObject({ type: 'session.status', status: 'idle' });
    expect(events.filter((event) => event.type === 'session.status')).toHaveLength(1);
  });

  it('状态清理回调只各调用一次（重复收尾不得重复广播）', () => {
    const log: string[] = [];
    const events: EngineEvent[] = [];
    const deps = makeDeps(log, events);
    finishAntigravityTurn({ turnId: 10, stopReason: 'end_turn', selfResumed: false }, deps);
    expect(deps.cancelPending).toHaveBeenCalledTimes(1);
    expect(deps.emitUsageUpdate).toHaveBeenCalledTimes(1);
  });
});
