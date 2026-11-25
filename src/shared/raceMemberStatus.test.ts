/**
 * raceMemberStatus 单测：双端成员态判定的顺序与优先级。
 *
 * 重点锁死两处历史分叉：
 * - `failed`（AI 初审降级）必须先于 `!active` 判 → 停止态而非等待态；
 * - 整场 `interrupted` 时，已在飞（starting/running/awaiting）仍按运行中处理，其余收敛为停止态。
 */

import { describe, expect, it } from 'vitest';

import {
  RACE_MEMBER_BUSY_STATUSES,
  isRaceRoleBackgroundPending,
  isRaceRoleLiveBusy,
  isRaceSessionBusy,
  raceMemberStatus,
  type RaceMemberStatusInput,
} from './raceMemberStatus';

/** 默认值 = 「本环节在跑、会话存在且引擎在飞」。 */
function input(overrides: Partial<RaceMemberStatusInput> = {}): RaceMemberStatusInput {
  return {
    finished: false,
    active: true,
    hasSession: true,
    status: 'running',
    ...overrides,
  };
}

describe('raceMemberStatus · 四态全分支', () => {
  it('产物已落盘 → finished（优先于 failed / 打断 / 忙）', () => {
    expect(raceMemberStatus(input({ finished: true }))).toBe('finished');
    expect(raceMemberStatus(input({ finished: true, failed: true }))).toBe('finished');
    expect(raceMemberStatus(input({ finished: true, interrupted: true }))).toBe('finished');
    expect(raceMemberStatus(input({ finished: true, active: false, hasSession: false }))).toBe('finished');
  });

  it('非本环节角色 → waiting（即使会话存在且引擎在飞）', () => {
    expect(raceMemberStatus(input({ active: false }))).toBe('waiting');
    expect(raceMemberStatus(input({ active: false, interrupted: true }))).toBe('waiting');
  });

  it('本环节角色但会话未创建 → waiting（还没轮到它上场）', () => {
    expect(raceMemberStatus(input({ hasSession: false }))).toBe('waiting');
    expect(raceMemberStatus(input({ hasSession: false, status: 'idle' }))).toBe('waiting');
  });

  it('会话存在但引擎空闲 → stopped', () => {
    expect(raceMemberStatus(input({ status: 'idle' }))).toBe('stopped');
    expect(raceMemberStatus(input({ status: 'error' }))).toBe('stopped');
    expect(raceMemberStatus(input({ status: 'closed' }))).toBe('stopped');
  });

  it('忙（starting/running/awaiting）→ running', () => {
    expect(raceMemberStatus(input({ status: 'starting' }))).toBe('running');
    expect(raceMemberStatus(input({ status: 'running' }))).toBe('running');
    expect(raceMemberStatus(input({ status: 'awaiting' }))).toBe('running');
  });
});

describe('raceMemberStatus · failed（AI 初审降级）', () => {
  it('failed 优先于 !active / !hasSession：显示停止而非等待', () => {
    // 初审降级后 raceRoleActive 已判 false；若先判 inactive 会被显示成「等待中」，
    // 与泳道 RacePitWall 的「已停止」相反（桌面历史缺口）。
    expect(raceMemberStatus(input({ failed: true, active: false }))).toBe('stopped');
    expect(raceMemberStatus(input({ failed: true, hasSession: false }))).toBe('stopped');
    expect(raceMemberStatus(input({ failed: true, status: 'idle' }))).toBe('stopped');
  });

  it('failed 不覆盖 finished（有产物仍算冲线）', () => {
    expect(raceMemberStatus(input({ failed: true, finished: true }))).toBe('finished');
  });
});

describe('raceMemberStatus · interrupted（重启打断 vs 本进程真正在飞）', () => {
  it('真实忙态（starting/running/awaiting）即使带 interrupted 也保持 running（应用重启会把历史置 closed，不会留三态）', () => {
    expect(raceMemberStatus(input({ interrupted: true, status: 'starting' }))).toBe('running');
    expect(raceMemberStatus(input({ interrupted: true, status: 'running' }))).toBe('running');
    expect(raceMemberStatus(input({ interrupted: true, status: 'awaiting' }))).toBe('running');
    expect(isRaceRoleLiveBusy('running', false, true)).toBe(true);
    expect(isRaceRoleLiveBusy('awaiting', false, true)).toBe(true);
  });

  it('打断态下的非运行/未水合/后台残余一律收敛为 stopped', () => {
    expect(raceMemberStatus(input({ interrupted: true, status: undefined }))).toBe('stopped');
    expect(raceMemberStatus(input({ interrupted: true, status: 'closed' }))).toBe('stopped');
    expect(raceMemberStatus(input({ interrupted: true, status: 'idle' }))).toBe('stopped');
    expect(raceMemberStatus(input({ interrupted: true, status: 'error' }))).toBe('stopped');
    expect(raceMemberStatus(input({ interrupted: true, status: 'idle', backgroundPending: true }))).toBe('stopped');
    expect(isRaceRoleLiveBusy(undefined, false, true)).toBe(false);
    expect(isRaceRoleLiveBusy('idle', true, true)).toBe(false);
  });

  it('打断不影响更靠前的 finished / waiting 分支', () => {
    expect(raceMemberStatus(input({ interrupted: true, finished: true }))).toBe('finished');
    expect(raceMemberStatus(input({ interrupted: true, active: false }))).toBe('waiting');
  });
});

describe('raceMemberStatus · status 缺省', () => {
  it('status 缺省（会话表尚未收录）按忙处理，防闪「已停止」', () => {
    expect(raceMemberStatus(input({ status: undefined }))).toBe('running');
  });
});

describe('raceMemberStatus · RACE_MEMBER_BUSY_STATUSES', () => {
  it('只含 starting / running / awaiting 三值', () => {
    expect([...RACE_MEMBER_BUSY_STATUSES].sort()).toEqual(['awaiting', 'running', 'starting']);
    expect(RACE_MEMBER_BUSY_STATUSES.has('idle')).toBe(false);
    expect(RACE_MEMBER_BUSY_STATUSES.has('error')).toBe(false);
    expect(RACE_MEMBER_BUSY_STATUSES.has('closed')).toBe(false);
  });
});

describe('raceMemberStatus · backgroundPending / isRaceSessionBusy / isRaceRoleBackgroundPending', () => {
  it('idle 且 backgroundPending=true → running，不误报「已停止」', () => {
    expect(raceMemberStatus(input({ status: 'idle', backgroundPending: true }))).toBe('running');
  });

  it('error / closed 即使带 backgroundPending=true 仍按 stopped 收场', () => {
    expect(raceMemberStatus(input({ status: 'error', backgroundPending: true }))).toBe('stopped');
    expect(raceMemberStatus(input({ status: 'closed', backgroundPending: true }))).toBe('stopped');
  });

  it('finished / failed / interrupted / !active 优先级高于 backgroundPending', () => {
    expect(raceMemberStatus(input({ finished: true, status: 'idle', backgroundPending: true }))).toBe('finished');
    expect(raceMemberStatus(input({ failed: true, status: 'idle', backgroundPending: true }))).toBe('stopped');
    expect(raceMemberStatus(input({ interrupted: true, status: 'idle', backgroundPending: true }))).toBe('stopped');
    expect(raceMemberStatus(input({ active: false, status: 'idle', backgroundPending: true }))).toBe('waiting');
  });

  it('isRaceSessionBusy 判据：undefined/忙状态为真，idle 仅在 backgroundPending 为真时保持忙碌', () => {
    expect(isRaceSessionBusy(undefined)).toBe(true);
    expect(isRaceSessionBusy('running')).toBe(true);
    expect(isRaceSessionBusy('idle')).toBe(false);
    expect(isRaceSessionBusy('idle', true)).toBe(true);
    expect(isRaceSessionBusy('error', true)).toBe(false);
    expect(isRaceSessionBusy('closed', true)).toBe(false);
  });

  it('isRaceRoleBackgroundPending 综合 bgDrainSessions 与实时后台计数/台账', () => {
    expect(isRaceRoleBackgroundPending(undefined, ['s1'], { alive: 1, pending: 0 })).toBe(false);
    expect(isRaceRoleBackgroundPending('s1', ['s1'])).toBe(true);
    expect(isRaceRoleBackgroundPending('s1', ['s2'], { alive: 1, pending: 0 })).toBe(true);
    expect(isRaceRoleBackgroundPending('s1', undefined, { alive: 0, pending: 1 })).toBe(true);
    expect(isRaceRoleBackgroundPending('s1', undefined, undefined, [{ status: 'running' }])).toBe(true);
    expect(isRaceRoleBackgroundPending('s1', undefined, { alive: 0, pending: 0 }, [{ status: 'completed' }])).toBe(false);
  });
});

describe('raceMemberStatus · preparing（阶段内前置准备窗口）', () => {
  it('非打断态下 idle + preparing=true → waiting，不因复用上轮 idle 会话误闪「已停止」', () => {
    expect(raceMemberStatus(input({ status: 'idle', preparing: true }))).toBe('waiting');
  });

  it('打断态或真实在飞回合的优先级高于 preparing', () => {
    expect(raceMemberStatus(input({ interrupted: true, status: 'idle', preparing: true }))).toBe('stopped');
    expect(raceMemberStatus(input({ status: 'running', preparing: true }))).toBe('running');
  });
});

describe('raceMemberStatus · settling（回合结算持有期）', () => {
  it('idle + settling=true → running，且优先级高于 preparing', () => {
    expect(raceMemberStatus(input({ status: 'idle', settling: true }))).toBe('running');
    expect(raceMemberStatus(input({ status: 'idle', settling: true, preparing: true }))).toBe('running');
  });

  it('settling 不覆盖 finished / failed / !active / !hasSession / interrupted / error / closed', () => {
    expect(raceMemberStatus(input({ finished: true, status: 'idle', settling: true }))).toBe('finished');
    expect(raceMemberStatus(input({ failed: true, status: 'idle', settling: true }))).toBe('stopped');
    expect(raceMemberStatus(input({ active: false, status: 'idle', settling: true }))).toBe('waiting');
    expect(raceMemberStatus(input({ hasSession: false, status: 'idle', settling: true }))).toBe('waiting');
    expect(raceMemberStatus(input({ interrupted: true, status: 'idle', settling: true }))).toBe('stopped');
    expect(raceMemberStatus(input({ status: 'error', settling: true }))).toBe('stopped');
    expect(raceMemberStatus(input({ status: 'closed', settling: true }))).toBe('stopped');
  });
});
