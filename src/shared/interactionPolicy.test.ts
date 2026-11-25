import { describe, expect, it } from 'vitest';

import {
  CANCELLED_INTERACTION_OPTION_ID,
  interactionPersistenceOf,
  isBlockingInteraction,
  isDuplicateInteractionSurface,
  keepsAdapterResident,
  survivesAppRestart,
  survivesTurnEnd,
} from './interactionPolicy';
import { readInteractionResolution, withInteractionResolution } from './interactionResolution';

describe('CANCELLED_INTERACTION_OPTION_ID', () => {
  it('是用户主动空答与生命周期取消共用的唯一哨兵（生产只许引用常量）', () => {
    expect(CANCELLED_INTERACTION_OPTION_ID).toBe('__cancelled__');
  });
});

describe('isBlockingInteraction', () => {
  it('默认阻塞，显式 blocking=true 也保持阻塞', () => {
    expect(isBlockingInteraction({})).toBe(true);
    expect(isBlockingInteraction({ blocking: true })).toBe(true);
    expect(isBlockingInteraction({ background: false })).toBe(true);
  });

  it('background=true 恒不阻塞，即使同时声明 blocking=true（旧字段兼容优先）', () => {
    expect(isBlockingInteraction({ background: true })).toBe(false);
    expect(isBlockingInteraction({ background: true, blocking: true })).toBe(false);
  });

  it('blocking=false 不阻塞', () => {
    expect(isBlockingInteraction({ blocking: false })).toBe(false);
    expect(isBlockingInteraction({ blocking: false, background: false })).toBe(false);
  });

  it('空值不阻塞', () => {
    expect(isBlockingInteraction(undefined)).toBe(false);
    expect(isBlockingInteraction(null)).toBe(false);
  });
});

describe('interactionPersistenceOf', () => {
  it('缺省映射：前台 turn，后台/非阻塞 session', () => {
    expect(interactionPersistenceOf({})).toBe('turn');
    expect(interactionPersistenceOf({ blocking: true })).toBe('turn');
    expect(interactionPersistenceOf({ background: true })).toBe('session');
    expect(interactionPersistenceOf({ blocking: false })).toBe('session');
  });

  it('显式 persistence 优先，不被 background/blocking 覆盖', () => {
    expect(interactionPersistenceOf({ persistence: 'session' })).toBe('session');
    expect(interactionPersistenceOf({ persistence: 'turn', background: true })).toBe('turn');
    expect(interactionPersistenceOf({ persistence: 'turn', blocking: false })).toBe('turn');
    expect(interactionPersistenceOf({ persistence: 'session', blocking: true })).toBe('session');
  });
});

describe('survivesTurnEnd', () => {
  const end = { stopReason: 'end_turn' } as const;

  it('非中止收尾只有会话级交互存活', () => {
    expect(survivesTurnEnd({}, end)).toBe(false);
    expect(survivesTurnEnd({ background: true }, end)).toBe(true);
    expect(survivesTurnEnd({ blocking: false }, end)).toBe(true);
    expect(survivesTurnEnd({ persistence: 'session' }, end)).toBe(true);
    expect(survivesTurnEnd({ persistence: 'turn', background: true }, end)).toBe(false);
    expect(survivesTurnEnd({ background: true }, { stopReason: 'background' })).toBe(true);
  });

  it('显式 userStopped / contextLost / dispose 全部 false', () => {
    expect(survivesTurnEnd({ background: true }, { ...end, userStopped: true })).toBe(false);
    expect(survivesTurnEnd({ persistence: 'session' }, { ...end, contextLost: true })).toBe(false);
    expect(survivesTurnEnd({ background: true }, { ...end, dispose: true })).toBe(false);
  });

  it('中止 stopReason 全部 false（与 buildFoldCtx 的 aborted 同口径）', () => {
    for (const stopReason of ['error', 'cancelled', 'canceled', 'interrupted', 'aborted', 'max_tokens']) {
      expect(survivesTurnEnd({ background: true }, { stopReason })).toBe(false);
      expect(survivesTurnEnd({ persistence: 'session' }, { stopReason })).toBe(false);
    }
    expect(survivesTurnEnd({ background: true }, {})).toBe(false);
    expect(survivesTurnEnd({ background: true }, undefined)).toBe(false);
  });

  it('空交互 false', () => {
    expect(survivesTurnEnd(undefined, end)).toBe(false);
    expect(survivesTurnEnd(null, end)).toBe(false);
  });
});

describe('survivesAppRestart', () => {
  it('restart / handover 无论前台后台一律 false', () => {
    expect(survivesAppRestart({ background: true }, { mode: 'restart' })).toBe(false);
    expect(survivesAppRestart({ persistence: 'session' }, { mode: 'handover' })).toBe(false);
    expect(
      survivesAppRestart(
        { persistence: 'session' },
        { mode: 'restart', adapterAlive: true, serverPendingVerified: true },
      ),
    ).toBe(false);
    expect(
      survivesAppRestart(
        { persistence: 'session' },
        { mode: 'handover', adapterAlive: true, serverPendingVerified: true },
      ),
    ).toBe(false);
  });

  it('live 模式必须同时具备活适配器与服务端 pending 核验', () => {
    expect(survivesAppRestart({ persistence: 'session' }, { mode: 'live' })).toBe(false);
    expect(survivesAppRestart({ persistence: 'session' }, { mode: 'live', adapterAlive: true })).toBe(false);
    expect(
      survivesAppRestart({ persistence: 'session' }, { mode: 'live', serverPendingVerified: true }),
    ).toBe(false);
    expect(
      survivesAppRestart(
        { persistence: 'session' },
        { mode: 'live', adapterAlive: true, serverPendingVerified: true },
      ),
    ).toBe(true);
  });

  it('live 核验通过也只有会话级交互存活', () => {
    const ctx = { mode: 'live', adapterAlive: true, serverPendingVerified: true } as const;
    expect(survivesAppRestart({}, ctx)).toBe(false);
    expect(survivesAppRestart({ background: true }, ctx)).toBe(true);
    expect(survivesAppRestart({ blocking: false }, ctx)).toBe(true);
  });

  it('空上下文 / 空交互 false', () => {
    expect(survivesAppRestart({ persistence: 'session' }, undefined)).toBe(false);
    expect(survivesAppRestart(undefined, { mode: 'live' })).toBe(false);
  });
});

describe('keepsAdapterResident', () => {
  it('任何仍 open 的交互（前台或后台）都让适配器常驻', () => {
    expect(keepsAdapterResident([{}])).toBe(true);
    expect(keepsAdapterResident([{ background: true }])).toBe(true);
    expect(keepsAdapterResident([{ blocking: false, persistence: 'session' }])).toBe(true);
    expect(keepsAdapterResident([{ answeredOptionId: 'allow' }, { background: true }])).toBe(true);
  });

  it('已答 / 已 settle 不算，空列表不算', () => {
    expect(keepsAdapterResident([])).toBe(false);
    expect(keepsAdapterResident(undefined)).toBe(false);
    expect(keepsAdapterResident([{ answeredOptionId: 'allow' }])).toBe(false);
    expect(keepsAdapterResident([{ resolvedAt: 1 }])).toBe(false);
    expect(keepsAdapterResident([{ settled: true }])).toBe(false);
    expect(keepsAdapterResident([{ background: true, answeredOptionId: '__cancelled__' }])).toBe(false);
  });
});

describe('isDuplicateInteractionSurface', () => {
  it('同 requestId 的重放与原位升级都是同一 surface', () => {
    expect(isDuplicateInteractionSurface({ requestId: 'q1' }, { requestId: 'q1' })).toBe(true);
    expect(
      isDuplicateInteractionSurface(
        { requestId: 'q1', blocking: true },
        { requestId: 'q1', blocking: false, background: true },
      ),
    ).toBe(true);
    expect(
      isDuplicateInteractionSurface(
        { requestId: 'q1', background: true },
        { requestId: 'q1', persistence: 'session' },
      ),
    ).toBe(true);
  });

  it('已答旧卡重放仍是 duplicate（通知/远程去重不能重复弹卡）', () => {
    expect(
      isDuplicateInteractionSurface(
        { requestId: 'q1', answeredOptionId: 'allow', resolvedAt: 10 },
        { requestId: 'q1' },
      ),
    ).toBe(true);
  });

  it('显式 reopen 的已答旧卡是新一代 surface，普通重放仍去重', () => {
    const answered = { requestId: 'q1', answeredOptionId: 'allow', resolvedAt: 10 };
    expect(isDuplicateInteractionSurface(answered, { requestId: 'q1', reopen: true })).toBe(false);
    expect(isDuplicateInteractionSurface(answered, { requestId: 'q1', reopen: false })).toBe(true);
    expect(isDuplicateInteractionSurface(answered, { requestId: 'q1' })).toBe(true);
  });

  it('不同 requestId 不是同一 surface', () => {
    expect(isDuplicateInteractionSurface({ requestId: 'q1' }, { requestId: 'q2' })).toBe(false);
  });

  it('空 existing / 空 incoming / 缺 requestId 一律 false', () => {
    expect(isDuplicateInteractionSurface(undefined, { requestId: 'q1' })).toBe(false);
    expect(isDuplicateInteractionSurface(null, { requestId: 'q1' })).toBe(false);
    expect(isDuplicateInteractionSurface({ requestId: 'q1' }, undefined)).toBe(false);
    expect(isDuplicateInteractionSurface({}, { requestId: 'q1' })).toBe(false);
    expect(isDuplicateInteractionSurface({ requestId: 'q1' }, {})).toBe(false);
  });
});

describe('interactionResolution 收口来源元数据', () => {
  it('with/read 按对象身份记录，序列化与浅拷贝都不携带', () => {
    const frame = withInteractionResolution({ kind: 'permission.resolved', requestId: 'q1' }, 'navigation');
    expect(readInteractionResolution(frame)).toBe('navigation');
    expect(JSON.stringify(frame)).toBe('{"kind":"permission.resolved","requestId":"q1"}');
    expect(readInteractionResolution({ ...frame })).toBeUndefined();
    expect(readInteractionResolution(undefined)).toBeUndefined();
    expect(readInteractionResolution(null)).toBeUndefined();
  });
});
