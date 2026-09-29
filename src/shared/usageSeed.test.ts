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
});
