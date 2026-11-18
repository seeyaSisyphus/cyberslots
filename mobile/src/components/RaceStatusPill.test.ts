// @vitest-environment jsdom
/**
 * MobileRaceStatusPill 纯函数测试：
 * - 归属过滤/跳过 done/config/updatedAt 排序
 * - 色调与标题键优先级：role error > interrupted > decision/finalize > running
 * - 阶段角色集合与成员状态
 * - mobileRaceHintForSession：首页会话卡的赛马状态提示（running/awaiting/null）
 */

import { describe, expect, it } from 'vitest';

import { raceNoticeSignature } from '@shared/raceNotice';
import type { RemoteRaceGroup, RemoteRaceRole, RemoteRaceStage } from '../rpc/protocol';
import {
  activeMobileRace,
  mobileMemberStatus,
  mobileRaceHintForSession,
  mobileRaceRolesForStage,
  mobileRaceTitleKey,
  mobileRaceTone,
  raceHostSignals,
  resolveVisibleMobileRace,
} from './RaceStatusPill';

function makeRace(overrides: Partial<RemoteRaceGroup> = {}): RemoteRaceGroup {
  return {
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
    roleViews: {
      racerA: { active: true, finished: false, status: 'running', activity: '⚙ glob' },
      racerB: { active: true, finished: false, status: 'idle', activity: '方案起草中' },
    },
    artifacts: { planA: true },
    finalPlanVersion: 0,
    hasFinalPlan: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 2,
    ...overrides,
  };
}

describe('MobileRaceStatusPill · activeMobileRace', () => {
  it('宿主/角色会话归属 + updatedAt 排序 + 跳过 done/config', () => {
    const a = makeRace({ id: 'a', parentSessionId: 'host', updatedAt: 3 });
    const b = makeRace({ id: 'b', sessions: { racerA: 'role-session' }, updatedAt: 9 });
    const done = makeRace({ id: 'done', parentSessionId: 'host', stage: 'done', updatedAt: 99 });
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
    const race = makeRace({ roleViews: { racerA: { active: true, finished: false, status: 'error' } } });
    expect(mobileRaceTone(race)).toBe('error');
    expect(mobileRaceTitleKey(race)).toBe('racePillError');
  });

  it('interrupted / awaitingDecision / awaitingFinalize → attention', () => {
    expect(mobileRaceTone(makeRace({ interrupted: true }))).toBe('attention');
    expect(mobileRaceTitleKey(makeRace({ interrupted: true }))).toBe('racePillInterrupted');
    expect(mobileRaceTone(makeRace({ stage: 'judging', awaitingDecision: true }))).toBe('attention');
    expect(mobileRaceTitleKey(makeRace({ stage: 'judging', awaitingDecision: true }))).toBe('racePillDecision');
    expect(mobileRaceTone(makeRace({ stage: 'judging', hasFinalPlan: true, awaitingFinalize: true }))).toBe(
      'attention',
    );
    expect(mobileRaceTitleKey(makeRace({ stage: 'judging', hasFinalPlan: true, awaitingFinalize: true }))).toBe(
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
      audit: { passed: false, issues: ['x'], hasBody: false },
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
    ] as RemoteRaceRole[]);
  });

  it('成员状态：finished > waiting > running > stopped', () => {
    expect(mobileMemberStatus({ active: true, finished: true, status: 'idle' }, true)).toBe('finished');
    expect(mobileMemberStatus({ active: false, finished: false }, true)).toBe('waiting');
    expect(mobileMemberStatus(undefined, false)).toBe('waiting');
    expect(mobileMemberStatus({ active: true, finished: false, status: 'running' }, true)).toBe('running');
    expect(mobileMemberStatus({ active: true, finished: false, status: 'idle' }, true)).toBe('stopped');
  });

  it('初审降级（failed）→ stopped，优先于 !active / 无会话', () => {
    // failed 必须先于 !active 判：降级后 view.active=false，若先判 inactive 会
    // 显示成「等待中」，与桌面泳道/手机泳道的「已停止」相反。
    expect(mobileMemberStatus({ active: true, finished: false, failed: true, status: 'running' }, true)).toBe('stopped');
    expect(mobileMemberStatus({ active: false, finished: false, failed: true }, false)).toBe('stopped');
  });

  it('整场被打断（interrupted）：重启已关闭/空闲/未水合收敛为 stopped，本进程仍在飞的三态保持 running，已冲线/等待不被翻案', () => {
    // SessionManager 启动期会把历史会话统一重置为 closed（不会残留 running）；
    // 故 interrupted + closed/idle/undefined 必须收敛为 stopped，而本进程仍在跑的
    // running/starting/awaiting 则如实保留 running 以便用户点单角色停止。
    expect(mobileMemberStatus({ active: true, finished: false, status: 'closed' }, true, true)).toBe('stopped');
    expect(mobileMemberStatus({ active: true, finished: false, status: 'idle' }, true, true)).toBe('stopped');
    expect(mobileMemberStatus({ active: true, finished: false, status: undefined }, true, true)).toBe('stopped');
    expect(mobileMemberStatus({ active: true, finished: false, status: 'running' }, true, true)).toBe('running');
    expect(mobileMemberStatus({ active: true, finished: false, status: 'starting' }, true, true)).toBe('running');
    expect(mobileMemberStatus({ active: true, finished: false, status: 'awaiting' }, true, true)).toBe('running');
    // 判定顺序不变：finished / waiting 先于忙碌判定。
    expect(mobileMemberStatus({ active: true, finished: true, status: 'running' }, true, true)).toBe('finished');
    expect(mobileMemberStatus({ active: false, finished: false, status: 'running' }, true, true)).toBe('waiting');
    // 未打断时 running 照旧（第三参缺省 = 不改变旧行为）。
    expect(mobileMemberStatus({ active: true, finished: false, status: 'running' }, true)).toBe('running');
    expect(mobileMemberStatus({ active: true, finished: false, status: 'running' }, true, false)).toBe('running');
  });

  it('★ 后台挂起等 drain（idle + backgroundPending=true）→ 保持 running，不误报「已停止」', () => {
    expect(mobileMemberStatus({ active: true, finished: false, status: 'idle', backgroundPending: true }, true)).toBe('running');
    // error / closed / interrupted / finished / !active 优先级高于后台挂起。
    expect(mobileMemberStatus({ active: true, finished: false, status: 'error', backgroundPending: true }, true)).toBe('stopped');
    expect(mobileMemberStatus({ active: true, finished: false, status: 'closed', backgroundPending: true }, true)).toBe('stopped');
    expect(mobileMemberStatus({ active: true, finished: false, status: 'idle', backgroundPending: true }, true, true)).toBe('stopped');
    expect(mobileMemberStatus({ active: true, finished: true, status: 'idle', backgroundPending: true }, true)).toBe('finished');
    expect(mobileMemberStatus({ active: false, finished: false, status: 'idle', backgroundPending: true }, true)).toBe('waiting');
  });
});

describe('MobileRaceStatusPill · mobileRaceHintForSession（首页卡片状态）', () => {
  it('宿主赛马进行中 → running；待决策/待定稿 → awaiting 优先', () => {
    const race = makeRace({ parentSessionId: 'host' });
    expect(mobileRaceHintForSession([race], 'host')).toBe('running');
    expect(
      mobileRaceHintForSession([race, makeRace({ id: 'r2', parentSessionId: 'host', stage: 'judging', awaitingDecision: true })], 'host'),
    ).toBe('awaiting');
    expect(
      mobileRaceHintForSession([makeRace({ parentSessionId: 'host', stage: 'judging', hasFinalPlan: true, awaitingFinalize: true })], 'host'),
    ).toBe('awaiting');
  });

  it('done/config/interrupted/非宿主 → null；空列表安全', () => {
    expect(mobileRaceHintForSession([makeRace({ parentSessionId: 'host', stage: 'done' })], 'host')).toBeNull();
    expect(mobileRaceHintForSession([makeRace({ parentSessionId: 'host', stage: 'config' as RemoteRaceStage })], 'host')).toBeNull();
    expect(mobileRaceHintForSession([makeRace({ parentSessionId: 'host', interrupted: true })], 'host')).toBeNull();
    expect(mobileRaceHintForSession([makeRace({ parentSessionId: 'other' })], 'host')).toBeNull();
    expect(mobileRaceHintForSession(undefined, 'host')).toBeNull();
  });
});

describe('MobileRaceStatusPill · raceHostSignals（首页排序信号）', () => {
  it('宿主信号：hint 与 mobileRaceHintForSession 同口径，activeAt 取名下赛马最大值', () => {
    const running = makeRace({ id: 'r1', parentSessionId: 'host', updatedAt: 300, activeAt: 900 });
    const other = makeRace({ id: 'r2', parentSessionId: 'host', updatedAt: 500 });
    const signals = raceHostSignals([running, other]);
    expect(signals.get('host')?.hint).toBe('running');
    // activeAt 缺省回落 updatedAt（旧桌面不下发 activeAt 的兼容路径）
    expect(signals.get('host')?.activeAt).toBe(900);

    const deciding = makeRace({ parentSessionId: 'host', stage: 'judging', awaitingDecision: true });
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

    const sig1 = raceNoticeSignature(r1);
    expect(resolveVisibleMobileRace([r1], 'host', sig1)).toBeNull();

    // 阶段推进 / updatedAt 推进 → 新签名 → 重新浮现
    const advanced = { ...r1, stage: 'judging' as RemoteRaceStage, awaitingDecision: true, updatedAt: 200 };
    expect(resolveVisibleMobileRace([advanced], 'host', sig1)?.id).toBe('r1');

    // 完赛带最终方案也可隐藏并在新赛马开跑时重现
    const donePlan = makeRace({ id: 'r1', parentSessionId: 'host', stage: 'done', hasFinalPlan: true, finalPlanVersion: 1, updatedAt: 300 });
    const doneSig = raceNoticeSignature(donePlan);
    expect(resolveVisibleMobileRace([donePlan], 'host', doneSig)).toBeNull();

    const r2 = makeRace({ id: 'r2', parentSessionId: 'host', stage: 'planning', updatedAt: 400 });
    expect(resolveVisibleMobileRace([donePlan, r2], 'host', doneSig)?.id).toBe('r2');
  });
});
