import { describe, expect, it } from 'vitest';

import type { UnifiedMessage } from './types';
import { usageSeedFromMessages } from './usageSeed';

function turnEnd(contextUsed: number | undefined, turnId = 1): UnifiedMessage {
  return {
    kind: 'turn_end',
    id: `te-${turnId}-${contextUsed ?? 'x'}`,
    turnId,
    stopReason: 'end_turn',
    usage: contextUsed === undefined ? undefined : { contextUsed },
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
});
