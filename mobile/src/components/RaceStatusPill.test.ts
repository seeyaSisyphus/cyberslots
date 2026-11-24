// @vitest-environment jsdom
/**
 * MobileRaceStatusPill 纯函数测试：
 * - 归属过滤/跳过 done/config/updatedAt 排序
 * - 色调与标题键优先级：role error > interrupted > decision/finalize > running
 * - 阶段角色集合与成员状态
 * - mobileRaceHintForSession：首页会话卡的赛马状态提示（running/awaiting/null）
 */

import { describe, expect, it } from 'vitest';

import type { RaceRole, RaceStage } from '@shared/race';
import { raceMemberStatus } from '@shared/raceMemberStatus';
import type { RaceViewModel } from '@shared/raceViewModel';
import {
  collectHostRaceActiveAt,
  indexRacesByHost,
  summarizeHostRaces,
} from '@shared/sessionActivity';
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '@test/raceViewModelFixture';
import {
  activeMobileRace,
  mobileRaceHintForSession,
  mobileRaceRolesForStage,
  mobileRaceTitleKey,
  mobileRaceTone,
  raceHostSignals,
  resolveVisibleMobileRace,
} from './RaceStatusPill';

function makeRace(
  overrides: TestRaceGroupOverrides = {},
  vmOverrides: Partial<RaceViewModel<string>> = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'r1',
      prompt: 'build a thing',
      stage: 'planning',
      repairRound: 0,
      roles: {
        racerA: { engine: 'codex' },
        racerB: { engine: 'kimi' },
        judge: { engine: 'codex' },
        builder: { engine: 'codex' },
        auditor: { engine: 'omp' },
      },
      sessions: { racerA: 'sA', racerB: 'sB' },
      artifacts: { planA: '1' },
      finalPlanVersion: 0,
      maxRepairRounds: 3,
      createdAt: 1,
      updatedAt: 2,
      ...overrides,
    },
    vmOverrides as Partial<RaceViewModel>,
    {
      includeBodies: false,
      sessionStatuses: { racerA: 'running', racerB: 'idle' },
      activities: { racerA: '⚙ glob', racerB: '方案起草中' },
      ...options,
    },
  );
}

describe('MobileRaceStatusPill · activeMobileRace', () => {
  it('宿主/角色会话归属 + updatedAt 排序 + 跳过 done/config', () => {
    const a = makeRace({ id: 'a', parentSessionId: 'host', updatedAt: 3 });
    const b = makeRace({ id: 'b', sessions: { racerA: 'role-session' }, updatedAt: 9 });
    const done = makeRace({ id: 'done', parentSessionId: 'host', stage: 'done', delivered: true, updatedAt: 99 });
    expect(activeMobileRace([a, b, done], 'host')?.id).toBe('a');
    expect(activeMobileRace([a, b], 'role-session')?.id).toBe('b');
    const newest = makeRace({ id: 'newest', parentSessionId: 'host', stage: 'building', updatedAt: 10 });
    expect(activeMobileRace([a, newest], 'host')?.id).toBe('newest');
    expect(activeMobileRace([done], 'host')).toBeUndefined();
    // 修复预算耗尽未交付（outcome=undelivered）→ 保留展示供人工放行
    const undelivered = makeRace({ id: 'bad', parentSessionId: 'host', stage: 'done', delivered: false, outcome: 'undelivered', updatedAt: 100 });
    expect(activeMobileRace([undelivered], 'host')?.id).toBe('bad');
    // 用户中止（aborted）同样 delivered=false，但不需要任何人工动作 → 不浮现
    const aborted = makeRace({ id: 'aborted', parentSessionId: 'host', stage: 'done', delivered: false, outcome: 'aborted', updatedAt: 101 });
    expect(activeMobileRace([aborted], 'host')).toBeUndefined();
    // 旧数据无 outcome：未交付且无「审计未通过 + 轮次用满」现场 → 回落 aborted
    const legacyAborted = makeRace({ id: 'legacy', parentSessionId: 'host', stage: 'done', delivered: false, updatedAt: 102 });
    expect(activeMobileRace([legacyAborted], 'host')).toBeUndefined();
  });
});

describe('MobileRaceStatusPill · tone / title', () => {
  it('角色 status=error 优先级最高', () => {
    const race = makeRace({}, {}, { sessionStatuses: { racerA: 'error' } });
    expect(mobileRaceTone(race)).toBe('error');
    expect(mobileRaceTitleKey(race)).toBe('racePillError');
  });

  it('interrupted / awaitingDecision / awaitingFinalize → attention', () => {
    expect(mobileRaceTone(makeRace({ interrupted: true }))).toBe('attention');
    expect(mobileRaceTitleKey(makeRace({ interrupted: true }))).toBe('racePillInterrupted');
    expect(mobileRaceTone(makeRace({ stage: 'judging' }))).toBe('attention');
    expect(mobileRaceTitleKey(makeRace({ stage: 'judging' }))).toBe('racePillDecision');
    expect(mobileRaceTone(makeRace({ stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: 'plan' }))).toBe(
      'attention',
    );
    expect(mobileRaceTitleKey(makeRace({ stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: 'plan' }))).toBe(
      'racePillFinalize',
    );
  });

  it('普通运行态', () => {
    const race = makeRace();
    expect(mobileRaceTone(race)).toBe('running');
    expect(mobileRaceTitleKey(race)).toBe('racePillRunning');
  });
  it('修复预算耗尽未交付（outcome=undelivered）→ error + racePillUndelivered', () => {
    const race = makeRace({ stage: 'done', delivered: false, outcome: 'undelivered' });
    expect(mobileRaceTone(race)).toBe('error');
    expect(mobileRaceTitleKey(race)).toBe('racePillUndelivered');
  });
  it('用户中止（outcome=aborted）→ done 档，不误报「需要处理」', () => {
    // 语义变更（2026-09-26）：旧实现用裸 `!delivered` 把「中止」与「预算耗尽」
    // 混为一谈，中止的场次也会提示「需要处理」而点进去没有动作。
    const race = makeRace({ stage: 'done', delivered: false, outcome: 'aborted' });
    expect(mobileRaceTone(race)).toBe('done');
    expect(mobileRaceTitleKey(race)).toBe('racePillDone');
  });
  it('旧数据回落：审计未通过 + 轮次用满 → undelivered（跨版本中继兼容）', () => {
    const race = makeRace({
      stage: 'done',
      delivered: false,
      audit: { passed: false, issues: ['x'] },
      repairRound: 3,
      maxRepairRounds: 3,
    });
    expect(mobileRaceTone(race)).toBe('error');
    expect(mobileRaceTitleKey(race)).toBe('racePillUndelivered');
  });
  it('delivered=true (正常完成交付) → done (不挂载小圆点)', () => {
    const race = makeRace({ stage: 'done', delivered: true });
    expect(mobileRaceTone(race)).toBe('done');
    expect(mobileRaceTitleKey(race)).toBe('racePillDone');
  });
});

describe('MobileRaceStatusPill · roles & member status', () => {
  it('各阶段角色集合', () => {
    expect(mobileRaceRolesForStage(makeRace(), 'planning')).toEqual(['racerA', 'racerB']);
    expect(mobileRaceRolesForStage(makeRace({ stage: 'judging' }), 'judging')).toEqual(['judge']);
    expect(mobileRaceRolesForStage(makeRace({ stage: 'building' }), 'building')).toEqual(['builder']);
    expect(mobileRaceRolesForStage(makeRace({ stage: 'done' }), 'done')).toEqual([
      'racerA',
      'racerB',
      'judge',
      'builder',
      'auditor',
    ] as RaceRole[]);
  });

  it('成员状态：finished > waiting > running > stopped', () => {
    expect(raceMemberStatus({ active: true, finished: true, hasSession: true, status: 'idle' })).toBe('finished');
    expect(raceMemberStatus({ active: false, finished: false, hasSession: true })).toBe('waiting');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: false })).toBe('waiting');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'running' })).toBe('running');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'idle' })).toBe('stopped');
  });

  it('初审降级（failed）→ stopped，优先于 !active / 无会话', () => {
    // failed 必须先于 !active 判：降级后 view.active=false，若先判 inactive 会
    // 显示成「等待中」，与桌面泳道/手机泳道的「已停止」相反。
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, failed: true, status: 'running' })).toBe('stopped');
    expect(raceMemberStatus({ active: false, finished: false, hasSession: false, failed: true })).toBe('stopped');
  });

  it('整场被打断（interrupted）：重启已关闭/空闲/未水合收敛为 stopped，本进程仍在飞的三态保持 running，已冲线/等待不被翻案', () => {
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'closed', interrupted: true })).toBe('stopped');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'idle', interrupted: true })).toBe('stopped');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: undefined, interrupted: true })).toBe('stopped');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'running', interrupted: true })).toBe('running');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'starting', interrupted: true })).toBe('running');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'awaiting', interrupted: true })).toBe('running');
    // 判定顺序不变：finished / waiting 先于忙碌判定。
    expect(raceMemberStatus({ active: true, finished: true, hasSession: true, status: 'running', interrupted: true })).toBe('finished');
    expect(raceMemberStatus({ active: false, finished: false, hasSession: true, status: 'running', interrupted: true })).toBe('waiting');
    // 未打断时 running 照旧（第三参缺省 = 不改变旧行为）。
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'running' })).toBe('running');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'running', interrupted: false })).toBe('running');
  });

  it('★ 后台挂起等 drain（idle + backgroundPending=true）→ 保持 running，不误报「已停止」', () => {
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'idle', backgroundPending: true })).toBe('running');
    // error / closed / interrupted / finished / !active 优先级高于后台挂起。
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'error', backgroundPending: true })).toBe('stopped');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'closed', backgroundPending: true })).toBe('stopped');
    expect(raceMemberStatus({ active: true, finished: false, hasSession: true, status: 'idle', backgroundPending: true, interrupted: true })).toBe('stopped');
    expect(raceMemberStatus({ active: true, finished: true, hasSession: true, status: 'idle', backgroundPending: true })).toBe('finished');
    expect(raceMemberStatus({ active: false, finished: false, hasSession: true, status: 'idle', backgroundPending: true })).toBe('waiting');
  });
});

describe('MobileRaceStatusPill · mobileRaceHintForSession（首页卡片状态）', () => {
  it('宿主赛马进行中 → running；待决策/待定稿 → awaiting 优先', () => {
    const race = makeRace({ parentSessionId: 'host' });
    expect(mobileRaceHintForSession([race], 'host')).toBe('running');
    expect(
      mobileRaceHintForSession([race, makeRace({ id: 'r2', parentSessionId: 'host', stage: 'judging' })], 'host'),
    ).toBe('awaiting');
    expect(
      mobileRaceHintForSession([makeRace({ parentSessionId: 'host', stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: 'plan' })], 'host'),
    ).toBe('awaiting');
  });

  it('同宿主 awaiting+running：hint=awaiting，但共享聚合 hasRunning/isRunning 不丢', () => {
    const awaiting = makeRace({ id: 'ra', parentSessionId: 'host', stage: 'judging' });
    const running = makeRace({ id: 'rr', parentSessionId: 'host', stage: 'building' });
    const list = [awaiting, running];
    expect(mobileRaceHintForSession(list, 'host')).toBe('awaiting');
    const summary = summarizeHostRaces(indexRacesByHost(list).get('host'));
    expect(summary.phase).toBe('awaiting');
    expect(summary.hasAwaiting).toBe(true);
    expect(summary.hasRunning).toBe(true);
    expect(summary.active).toBe(true);
  });

  it('done/config/interrupted/非宿主 → null；空列表安全', () => {
    expect(mobileRaceHintForSession([makeRace({ parentSessionId: 'host', stage: 'done' })], 'host')).toBeNull();
    expect(mobileRaceHintForSession([makeRace({ parentSessionId: 'host', stage: 'config' as RaceStage })], 'host')).toBeNull();
    expect(mobileRaceHintForSession([makeRace({ parentSessionId: 'host', interrupted: true })], 'host')).toBeNull();
    expect(mobileRaceHintForSession([makeRace({ parentSessionId: 'other' })], 'host')).toBeNull();
    expect(mobileRaceHintForSession(undefined, 'host')).toBeNull();
  });
});

describe('MobileRaceStatusPill · raceHostSignals（首页排序信号）', () => {
  it('宿主信号：hint 与 mobileRaceHintForSession 同口径，activeAt 取名下赛马最大值', () => {
    const running = makeRace({ id: 'r1', parentSessionId: 'host', updatedAt: 300 }, { activeAt: 900 });
    const other = makeRace({ id: 'r2', parentSessionId: 'host', updatedAt: 500 });
    const signals = raceHostSignals([running, other]);
    expect(signals.get('host')?.hint).toBe('running');
    // activeAt 缺省回落 updatedAt（旧桌面不下发 activeAt 的兼容路径）
    expect(signals.get('host')?.activeAt).toBe(900);
    // 与共享 activeAt 提取器逐值等价（同一真源，不再各写一套）。
    expect(signals.get('host')?.activeAt).toBe(collectHostRaceActiveAt([running, other]).get('host'));

    const deciding = makeRace({ parentSessionId: 'host', stage: 'judging' });
    expect(raceHostSignals([deciding]).get('host')?.hint).toBe('awaiting');
  });

  it('无宿主赛马 / 空载荷 → 空表（不产生幽灵节点）', () => {
    expect(raceHostSignals(undefined).size).toBe(0);
    expect(raceHostSignals([]).size).toBe(0);
    expect(raceHostSignals([makeRace({ parentSessionId: 'host', stage: 'done' })]).get('host')?.hint).toBeNull();
  });
});

describe('MobileRaceStatusPill · resolveVisibleMobileRace（会话隐藏与复活）', () => {
  it('未隐藏/空串/旧签名时返回当前赛马；签名一致时隐藏（null）；进展或换代后自动重现', () => {
    const r1 = makeRace({ id: 'r1', parentSessionId: 'host', stage: 'planning', updatedAt: 100 });
    expect(resolveVisibleMobileRace([r1], 'host', undefined)?.id).toBe('r1');
    expect(resolveVisibleMobileRace([r1], 'host', '')?.id).toBe('r1');
    expect(resolveVisibleMobileRace([r1], 'host', 'stale-sig')?.id).toBe('r1');

    const sig1 = r1.noticeSignature;
    expect(resolveVisibleMobileRace([r1], 'host', sig1)).toBeNull();

    // 阶段推进 / updatedAt 推进 → 新签名 → 重新浮现
    const advanced = makeRace({ id: 'r1', parentSessionId: 'host', stage: 'judging', updatedAt: 200 });
    expect(resolveVisibleMobileRace([advanced], 'host', sig1)?.id).toBe('r1');

    // 完赛带最终方案也可隐藏并在新赛马开跑时重现
    const donePlan = makeRace({ id: 'r1', parentSessionId: 'host', stage: 'done', delivered: true, finalPlan: 'plan', finalPlanVersion: 1, updatedAt: 300 });
    const doneSig = donePlan.noticeSignature;
    expect(resolveVisibleMobileRace([donePlan], 'host', doneSig)).toBeNull();

    const r2 = makeRace({ id: 'r2', parentSessionId: 'host', stage: 'planning', updatedAt: 400 });
    expect(resolveVisibleMobileRace([donePlan, r2], 'host', doneSig)?.id).toBe('r2');
  });
});
