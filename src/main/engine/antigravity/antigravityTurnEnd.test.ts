/**
 * antigravityTurnEnd 单测 —— 回合终态事件载荷（P3 第十六刀）。
 *
 * 钉住消费侧真正依赖的形状：
 *   · 有错才有 error 事件，`code` 缺省回落 message；
 *   · 自起接续回合只在 `background` 收尾时带 `backgroundKind:'task'`；
 *   · 配额错误同时透传到 error 与 turn.ended；
 *   · usage 只在真有值时出现（不伪造）；durationMs / resolvedModel 无值时键值为 undefined。
 */
import { describe, expect, it } from 'vitest';

import type { UsageInfo } from '@shared/types';

import { buildAntigravityTurnEnd, prepareAntigravityTurnEndMeta } from './antigravityTurnEnd';

const usage: UsageInfo = { inputTokens: 10, outputTokens: 5, totalTokens: 15 };

describe('buildAntigravityTurnEnd', () => {
  it('正常结束：无 error 帧，turn.ended 带用量/模型/时长', () => {
    const { errorFrame, turnEndedFrame } = buildAntigravityTurnEnd({
      turnId: 3,
      stopReason: 'end_turn',
      selfResumed: false,
      usage,
      durationMs: 1200,
      resolvedModel: 'gemini-4-argon',
    });
    expect(errorFrame).toBeUndefined();
    expect(turnEndedFrame).toMatchObject({
      kind: 'turn.ended',
      turnId: 3,
      stopReason: 'end_turn',
      usage,
      durationMs: 1200,
      resolvedModel: 'gemini-4-argon',
    });
  });

  it('有错：error 帧 code 回落 message；transient/quota 原样透传', () => {
    const { errorFrame, turnEndedFrame } = buildAntigravityTurnEnd({
      turnId: 4,
      stopReason: 'error',
      selfResumed: false,
      error: { message: 'quota exceeded', quotaExhausted: true },
      durationMs: 0,
    });
    expect(errorFrame).toEqual({
      kind: 'error',
      turnId: 4,
      source: 'provider',
      message: 'quota exceeded',
      code: 'quota exceeded',
      quotaExhausted: true,
    });
    // 配额透传到 turn.ended，供恢复器串行切号。
    expect(turnEndedFrame.quotaExhausted).toBe(true);
    // durationMs 0（未起表）写成 undefined（键在、值不伪造）；无 usage 则整键不出现。
    expect(turnEndedFrame.durationMs).toBeUndefined();
    expect('usage' in turnEndedFrame).toBe(false);
  });

  it('★ 自起接续回合：background 收尾带 backgroundKind=task，backgroundPending 按剩余活性', () => {
    const bg = buildAntigravityTurnEnd({ turnId: 5, stopReason: 'background', selfResumed: true });
    expect(bg.turnEndedFrame).toMatchObject({ backgroundKind: 'task', backgroundPending: false });
    // 自起但正常结束 → 不带 backgroundKind（不是后台续跑）。
    const normal = buildAntigravityTurnEnd({ turnId: 5, stopReason: 'end_turn', selfResumed: true });
    expect('backgroundKind' in normal.turnEndedFrame).toBe(false);
    // 非自起即使 stopReason=background 也不带（用户回合的 background 语义不同）。
    const userBg = buildAntigravityTurnEnd({ turnId: 5, stopReason: 'background', selfResumed: false });
    expect('backgroundKind' in userBg.turnEndedFrame).toBe(false);
  });

  it('后台活性透传：普通回合带 backgroundPending，自起回合有其他子代理时不提前清零', () => {
    const normal = buildAntigravityTurnEnd({ turnId: 7, stopReason: 'end_turn', selfResumed: false, backgroundPending: true });
    expect(normal.turnEndedFrame.backgroundPending).toBe(true);
    expect('backgroundKind' in normal.turnEndedFrame).toBe(false);
    const stillPending = buildAntigravityTurnEnd({ turnId: 8, stopReason: 'background', selfResumed: true, backgroundPending: true });
    expect(stillPending.turnEndedFrame).toMatchObject({ backgroundKind: 'task', backgroundPending: true });
  });

  it('transient 只在显式给出时出现（false 也要保留，供重试策略读）', () => {
    const { errorFrame } = buildAntigravityTurnEnd({
      turnId: 6,
      stopReason: 'error',
      selfResumed: false,
      error: { message: 'boom', code: 'antigravity-x', transient: false },
    });
    expect(errorFrame).toMatchObject({ code: 'antigravity-x', transient: false });
  });

  it('契约 575：仅当后台/错误回合产出可见输出时才透传 showStats=true', () => {
    expect(
      prepareAntigravityTurnEndMeta({
        selfResumed: true,
        stopReason: 'background',
        hasVisibleOutput: true,
        backgroundPending: false,
        resolvedModel: 'gemini-4-argon',
      }).showStats,
    ).toBe(true);
    expect(
      prepareAntigravityTurnEndMeta({
        selfResumed: true,
        stopReason: 'background',
        hasVisibleOutput: false,
        backgroundPending: false,
      }).showStats,
    ).toBeUndefined();
    expect(
      prepareAntigravityTurnEndMeta({
        selfResumed: false,
        stopReason: 'error',
        hasVisibleOutput: true,
        backgroundPending: false,
      }).showStats,
    ).toBe(true);
    expect(
      prepareAntigravityTurnEndMeta({
        selfResumed: false,
        stopReason: 'end_turn',
        hasVisibleOutput: true,
        backgroundPending: false,
      }).showStats,
    ).toBeUndefined();

    const { turnEndedFrame } = buildAntigravityTurnEnd({
      turnId: 9,
      stopReason: 'background',
      selfResumed: true,
      usage,
      showStats: true,
    });
    expect(turnEndedFrame.showStats).toBe(true);
  });
});
