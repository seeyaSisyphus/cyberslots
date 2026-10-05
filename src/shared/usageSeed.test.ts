import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from './types';
import {
  CONTEXT_USED_ABS_MAX,
  isImplausibleContextUsed,
  usageSeedFromMessages,
} from './usageSeed';

function turnEnd(contextUsed: number | undefined, turnId = 1, contextMax?: number): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: `te-${turnId}-${contextUsed ?? 'x'}`,
    turnId,
    stopReason: 'end_turn',
    usage: contextUsed === undefined ? undefined : { contextUsed, ...(contextMax != null ? { contextMax } : {}) },
    createdAt: turnId,
  };
}

function text(body: string, turnId = 1): UnifiedMessage {
  return { kind: 'text', id: `t-${turnId}-${body.length}`, turnId, text: body, streaming: false, createdAt: 0 };
}

describe('usageSeedFromMessages', () => {
  it('取最后一条带 contextUsed 的 turn_end', () => {
    const seed = usageSeedFromMessages([turnEnd(1000, 1), text('a'), turnEnd(45000, 2), text('b', 2)], 200000);
    expect(seed).toEqual({ used: 45000, size: 200000 });
  });

  it('尾部 turn_end 缺 contextUsed 时继续向前找', () => {
    const seed = usageSeedFromMessages([turnEnd(3000, 1), turnEnd(undefined, 2)], 128000);
    expect(seed).toEqual({ used: 3000, size: 128000 });
  });

  it('contextUsed 为 0 不算数（0 是缺省不是读数）', () => {
    expect(usageSeedFromMessages([turnEnd(5000, 1), turnEnd(0, 2)], 100000)).toEqual({ used: 5000, size: 100000 });
    expect(usageSeedFromMessages([turnEnd(0, 1)], 100000)).toBeNull();
  });

  it('无 turn_end / 空消息 → null', () => {
    expect(usageSeedFromMessages([], 100000)).toBeNull();
    expect(usageSeedFromMessages([text('only')], 100000)).toBeNull();
  });

  it('窗口未知时 size 落 0（由主进程窗口补齐管线接管）', () => {
    expect(usageSeedFromMessages([turnEnd(7000)], undefined)).toEqual({ used: 7000, size: 0 });
    expect(usageSeedFromMessages([turnEnd(7000)], 0)).toEqual({ used: 7000, size: 0 });
  });

  it('branchSeedTokens 存在时短路尾扫：用交接量当 used（切引擎分支，父读数不可信）', () => {
    // 切引擎分支的新会话消息库 = 父历史，尾扫会取到父的 contextUsed（旧引擎旧窗口的
    // 读数）。keep-prose 档裁过历史后它可能远大于新窗口 → 假超窗。故有 branchSeedTokens
    // 时必须短路，不看父历史。删掉短路分支（改回纯尾扫）此用例即红。
    const parentHistory = [turnEnd(900_000, 1), turnEnd(950_000, 2)];
    expect(usageSeedFromMessages(parentHistory, 200_000, 80_000)).toEqual({ used: 80_000, size: 200_000 });
  });

  it('branchSeedTokens 为 0/undefined 时回落尾扫（0 是缺省不是读数）', () => {
    expect(usageSeedFromMessages([turnEnd(45_000, 1)], 200_000, undefined)).toEqual({ used: 45_000, size: 200_000 });
    expect(usageSeedFromMessages([turnEnd(45_000, 1)], 200_000, 0)).toEqual({ used: 45_000, size: 200_000 });
  });

  it('branchSeedTokens 短路时窗口未知也返回（size 0，由窗口补齐管线接管）', () => {
    expect(usageSeedFromMessages([], undefined, 80_000)).toEqual({ used: 80_000, size: 0 });
  });

  it('★ 尾扫跳过回归期坏值（45M 绝不贴回环），取更早的合法行', () => {
    // 2026-10-03 事故：opencode 回归期把会话累计计费量写进 contextUsed。
    // 尾扫若不跳过，重启后环会显示 45M 假超窗。
    const msgs = [turnEnd(370_000, 1, 1_048_576), turnEnd(45_154_230, 2, 1_048_576)];
    expect(usageSeedFromMessages(msgs, 1_048_576)).toEqual({ used: 370_000, size: 1_048_576 });
  });

  it('★ 尾扫全是坏值 → null（宁缺勿谎报）', () => {
    const msgs = [turnEnd(16_966_773, 1, 1_048_576), turnEnd(45_154_230, 2, 1_048_576)];
    expect(usageSeedFromMessages(msgs, 1_048_576)).toBeNull();
  });
});

describe('isImplausibleContextUsed（上下文水位合法性判据）', () => {
  it('绝对值下限：≤3M 一律放行（合法上限实测 893k）', () => {
    expect(isImplausibleContextUsed(893_822)).toBe(false);
    expect(isImplausibleContextUsed(CONTEXT_USED_ABS_MAX)).toBe(false); // 恰好 3M 不判坏
    expect(isImplausibleContextUsed(CONTEXT_USED_ABS_MAX + 1)).toBe(true); // 无窗口时 >3M 即坏
  });

  it('双条件：有窗口时必须同时 >3M **且** >窗口×3（放行合法瞬态 1.42×）', () => {
    // 实测 omp 合法瞬态 283,753 / 200,000 = 1.42×，必须放行。
    expect(isImplausibleContextUsed(283_753, 200_000)).toBe(false);
    // 回归期坏值 16.9M / 1M = 16.9× → 判坏。
    expect(isImplausibleContextUsed(16_966_773, 1_048_576)).toBe(true);
    expect(isImplausibleContextUsed(45_154_230, 1_048_576)).toBe(true);
    // 恰好 3× 边界：不判坏（严格大于才判）。
    expect(isImplausibleContextUsed(3_300_000, 1_100_000)).toBe(false); // 3_300_000 = 1_100_000 × 3
    expect(isImplausibleContextUsed(3_300_001, 1_100_000)).toBe(true);
    // 有窗口但窗口为 0/非法 → 退回纯绝对值判据。
    expect(isImplausibleContextUsed(45_154_230, 0)).toBe(true);
    expect(isImplausibleContextUsed(45_154_230, undefined)).toBe(true);
  });

  it('缺失/非法值一律 false（不猜）', () => {
    expect(isImplausibleContextUsed(undefined)).toBe(false);
    expect(isImplausibleContextUsed(null)).toBe(false);
    expect(isImplausibleContextUsed(Number.NaN)).toBe(false);
    expect(isImplausibleContextUsed(Number.POSITIVE_INFINITY)).toBe(false);
    expect(isImplausibleContextUsed(0)).toBe(false);
    expect(isImplausibleContextUsed(-5)).toBe(false);
  });
});
