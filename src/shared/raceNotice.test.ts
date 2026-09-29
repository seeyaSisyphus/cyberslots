/**
 * raceNotice 单测（共享真源 src/shared/raceNotice.ts，手机端首页赛马提示条消费）。
 *
 * 钉三件**可见性契约**（而非实现细节）：
 *  1. 签名 = 「这一条通知」的身份：同一赛马同一状态恒等；
 *  2. 状态真变化（阶段流转 / 打断标记翻转 / 错误内容变化 / updatedAt 推进 =
 *     重试后再次失败）必须换签名 —— 否则用户的关闭记忆会把第二次通知一起吞掉；
 *  3. resolveVisibleRaceNotice 的三分支：无赛马 → null；签名一致 → 隐藏；
 *     签名不同 → 照常展示。
 */

import { describe, expect, it } from 'vitest';

import type { RaceNoticeLike } from './raceNotice';
import { raceNoticeSignature, resolveVisibleRaceNotice } from './raceNotice';

function race(overrides: Partial<RaceNoticeLike> = {}): RaceNoticeLike {
  return {
    id: 'race-1',
    stage: 'auditing',
    interrupted: false,
    delivered: undefined,
    error: undefined,
    updatedAt: 1000,
    ...overrides,
  };
}

describe('raceNoticeSignature', () => {
  it('同一赛马同一状态 = 同一签名（关闭后保持隐藏）', () => {
    expect(raceNoticeSignature(race())).toBe(raceNoticeSignature(race()));
  });

  it('换代（换 id）→ 新签名', () => {
    expect(raceNoticeSignature(race())).not.toBe(raceNoticeSignature(race({ id: 'race-2' })));
  });

  it('阶段流转 → 新签名', () => {
    expect(raceNoticeSignature(race())).not.toBe(raceNoticeSignature(race({ stage: 'building' })));
  });

  it('updatedAt 推进（重试后再次失败）→ 新签名，第二次通知不得被旧关闭记忆吞掉', () => {
    const failed = race({ stage: 'done', delivered: false, error: 'boom', updatedAt: 2000 });
    const failedAgain = race({ stage: 'done', delivered: false, error: 'boom', updatedAt: 3000 });
    expect(raceNoticeSignature(failed)).not.toBe(raceNoticeSignature(failedAgain));
  });

  it('打断标记 / 未交付标记 / 错误内容变化 → 各自换签名', () => {
    const base = race();
    expect(raceNoticeSignature(base)).not.toBe(raceNoticeSignature(race({ interrupted: true })));
    expect(raceNoticeSignature(base)).not.toBe(raceNoticeSignature(race({ delivered: false })));
    expect(raceNoticeSignature(base)).not.toBe(raceNoticeSignature(race({ error: 'x' })));
  });

  it('错误内容相同但 updatedAt 未变 → 签名恒定（同一状态不重复打扰）', () => {
    const a = race({ stage: 'done', delivered: false, error: 'x', updatedAt: 5000 });
    const b = race({ stage: 'done', delivered: false, error: 'x', updatedAt: 5000 });
    expect(raceNoticeSignature(a)).toBe(raceNoticeSignature(b));
  });
});

describe('resolveVisibleRaceNotice', () => {
  it('无赛马 → null', () => {
    expect(resolveVisibleRaceNotice(undefined, undefined)).toBeNull();
    expect(resolveVisibleRaceNotice(null, 'anything')).toBeNull();
  });

  it('未关闭 → 原样返回赛马（泛型保真）', () => {
    const r = race();
    expect(resolveVisibleRaceNotice(r, undefined)).toBe(r);
    expect(resolveVisibleRaceNotice(r, 'stale-signature')).toBe(r);
  });

  it('关闭签名与当前一致 → 隐藏（null）', () => {
    const r = race();
    expect(resolveVisibleRaceNotice(r, raceNoticeSignature(r))).toBeNull();
  });

  it('关闭后状态真变化 → 重新浮现', () => {
    const dismissed = raceNoticeSignature(race());
    const updated = race({ updatedAt: 9999 });
    expect(resolveVisibleRaceNotice(updated, dismissed)).toBe(updated);
  });
});