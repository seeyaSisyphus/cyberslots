// @vitest-environment jsdom
/**
 * RaceStatusPill 纯函数与 ViewModel 投影消费测试：
 * - 归属过滤（宿主会话 / 角色会话）、done/config 跳过、updatedAt 排序
 * - 色调/标题/操作键优先级：error > interrupted > 待决策/待定稿 > running
 * - 成员状态：由主进程 RaceViewModel.roleViews 投影（运行 / 冲线 / 等待 / 停止 / 后台挂起）
 */

import { describe, expect, it } from 'vitest';

import type { RaceViewModel } from '@shared/raceViewModel';
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '../../../../../test/raceViewModelFixture';

import {
  activeComposerRace,
  pillActionKeyForRace,
  pillShortActionKeyForRace,
  pillTitleKeyForRace,
  pillToneForRace,
  racesForComposer,
  getRaceArtifactEntries,
} from './RaceStatusPill';

function makeRace(
  overrides: TestRaceGroupOverrides = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel {
  return makeTestRaceViewModel(
    {
      sessions: { racerA: 'sA', racerB: 'sB' },
      createdAt: 1,
      updatedAt: 2,
      ...overrides,
    },
    {},
    options,
  );
}

describe('RaceStatusPill · 归属过滤', () => {
  it('宿主会话与任一角色会话都归属对应会话，按 updatedAt 降序', () => {
    const a = makeRace({ id: 'a', parentSessionId: 'host', updatedAt: 3 });
    const b = makeRace({ id: 'b', sessions: { racerA: 'role-session' }, updatedAt: 9 });
    expect(racesForComposer([a, b], 'host').map((r) => r.id)).toEqual(['a']);
    expect(racesForComposer([a, b], 'role-session').map((r) => r.id)).toEqual(['b']);
    const newest = makeRace({ id: 'newest', parentSessionId: 'host', updatedAt: 10 });
    expect(racesForComposer([a, newest], 'host').map((r) => r.id)).toEqual(['newest', 'a']);
  });

  it('activeComposerRace 跳过 done/config，返回最近未完成赛马', () => {
    const done = makeRace({ id: 'done', parentSessionId: 'host', stage: 'done', updatedAt: 99 });
    const config = makeRace({ id: 'config', parentSessionId: 'host', stage: 'config', updatedAt: 88 });
    const running = makeRace({ id: 'running', parentSessionId: 'host', stage: 'building', updatedAt: 77 });
    expect(activeComposerRace([done, config, running], 'host')?.id).toBe('running');
  });

  it('未完成优先；无未完成时回落到「需要人工处理的终态」（修复预算耗尽未交付）', () => {
    // 2026-09-26 语义变更：终态未交付此前从对话页彻底消失（桌面 pill 静默），
    // 而手机端同时提示「需要处理」—— 同一事实两端相反。现在桌面也浮现它。
    const undelivered = makeRace({
      id: 'undelivered',
      parentSessionId: 'host',
      stage: 'done',
      delivered: false,
      outcome: 'undelivered',
      updatedAt: 99,
    });
    expect(activeComposerRace([undelivered], 'host')?.id).toBe('undelivered');
    // 有未完成场次时仍以未完成为准（不抢现场）。
    const running = makeRace({ id: 'running', parentSessionId: 'host', stage: 'building', updatedAt: 50 });
    expect(activeComposerRace([undelivered, running], 'host')?.id).toBe('running');
  });

  it('用户中止（aborted）无方案终态不浮现；完赛且持有方案时保留供审阅与引用', () => {
    const aborted = makeRace({
      id: 'aborted',
      parentSessionId: 'host',
      stage: 'done',
      delivered: false,
      outcome: 'aborted',
      updatedAt: 99,
    });
    expect(activeComposerRace([aborted], 'host')).toBeUndefined();

    const deliveredWithPlan = makeRace({
      id: 'delivered',
      parentSessionId: 'host',
      stage: 'done',
      delivered: true,
      finalPlan: '# 最终方案',
      finalPlanVersion: 1,
      outcome: 'delivered',
      updatedAt: 98,
    });
    expect(activeComposerRace([aborted, deliveredWithPlan], 'host')?.id).toBe('delivered');
  });

  it('终态未交付的色调/标题/动作走「待处理 + 放行」档', () => {
    const r = makeRace({ stage: 'done', delivered: false, outcome: 'undelivered' });
    expect(pillToneForRace(r)).toBe('attention');
    expect(pillTitleKeyForRace(r)).toBe('raceStatusUndelivered');
    expect(pillActionKeyForRace(r)).toBe('raceStatusActionRelease');
    expect(pillShortActionKeyForRace(r)).toBe('raceStatusGoRelease');
  });

  it('完赛且正常交付走 done 档色调与轻量打开动作（无金色短按钮）', () => {
    const r = makeRace({ stage: 'done', delivered: true, finalPlan: '# 最终方案', finalPlanVersion: 1 });
    expect(pillToneForRace(r)).toBe('done');
    expect(pillTitleKeyForRace(r)).toBe('raceStatusDone');
    expect(pillActionKeyForRace(r)).toBe('raceStatusActionOpen');
    expect(pillShortActionKeyForRace(r)).toBeUndefined();
  });

  it('getRaceArtifactEntries 正确提取所有阶段产物', () => {
    const r = makeRace({
      finalPlan: '# 方案',
      finalPlanVersion: 2,
      artifacts: { planA: '# A', planC: '# C', rebuttalA: '# Reb A', rebuttalB: '# Reb B', rebuttalC: '# Reb C' },
      audit: { passed: true, issues: ['No issues'], body: '# Audit body' },
      roles: { ...makeRace().roles, racerA: { engine: 'codex', modelId: 'gpt-4o' }, racerC: { engine: 'kimi', modelId: 'k3' } },
    });
    const entries = getRaceArtifactEntries(r, (k) => k);
    expect(entries.map((e) => e.kind)).toEqual(['finalPlan', 'planA', 'planC', 'rebuttalA', 'rebuttalB', 'rebuttalC', 'audit']);
    expect(entries[0]?.title).toContain('v2');
  });

  it('audit 正文为空串时回落 issues 列表', () => {
    const r = makeRace({ audit: { passed: false, issues: ['问题一', '问题二'], body: '' } });
    const entries = getRaceArtifactEntries(r, (k) => k);
    const audit = entries.find((e) => e.kind === 'audit');
    expect(audit?.text).toBe('- 问题一\n\n- 问题二');
  });
});

describe('RaceStatusPill · 色调/标题/操作', () => {
  it('error 优先级最高', () => {
    const race = makeRace({ stage: 'planning', error: 'boom' });
    expect(pillToneForRace(race)).toBe('error');
    expect(pillTitleKeyForRace(race)).toBe('raceStatusError');
    expect(pillActionKeyForRace(race)).toBe('raceStatusActionError');
    expect(pillShortActionKeyForRace(race)).toBe('raceStatusGoError');
  });

  it('interrupted 优先于待决策', () => {
    const race = makeRace({ stage: 'judging', interrupted: true });
    expect(pillToneForRace(race)).toBe('attention');
    expect(pillTitleKeyForRace(race)).toBe('raceStatusInterrupted');
    expect(pillActionKeyForRace(race)).toBe('raceStatusActionResume');
    expect(pillShortActionKeyForRace(race)).toBe('raceStatusGoResume');
  });

  it('judging 未采纳 = 待决策；已有 finalPlan 未交付 = 待定稿', () => {
    const decision = makeRace({ stage: 'judging' });
    expect(pillTitleKeyForRace(decision)).toBe('raceStatusDecision');
    expect(pillActionKeyForRace(decision)).toBe('raceStatusActionDecision');
    expect(pillShortActionKeyForRace(decision)).toBe('raceStatusGoDecision');
    const finalize = makeRace({ stage: 'judging', finalPlan: '# plan', adopt: { strategy: 'adoptA' } });
    expect(pillTitleKeyForRace(finalize)).toBe('raceStatusFinalize');
    expect(pillActionKeyForRace(finalize)).toBe('raceStatusActionFinalize');
    expect(pillShortActionKeyForRace(finalize)).toBe('raceStatusGoFinalize');
  });

  it('普通运行态', () => {
    const race = makeRace({ stage: 'rebuttal' });
    expect(pillToneForRace(race)).toBe('running');
    expect(pillTitleKeyForRace(race)).toBe('raceStatusRunning');
    expect(pillActionKeyForRace(race)).toBe('raceStatusActionOpen');
    expect(pillShortActionKeyForRace(race)).toBeUndefined();
  });

  it('用户中止（aborted）不显示「待处理」：走 done 档且无金色短按钮', () => {
    // 中止与「修复预算耗尽」在 delivered 上不可区分（同为 false），判据必须走
    // raceOutcome 单一真源，否则自己停的场次会被提示「需要处理」。
    const race = makeRace({ stage: 'done', delivered: false, outcome: 'aborted' });
    expect(pillToneForRace(race)).toBe('done');
    expect(pillTitleKeyForRace(race)).toBe('raceStatusDone');
    expect(pillActionKeyForRace(race)).toBe('raceStatusActionOpen');
    expect(pillShortActionKeyForRace(race)).toBeUndefined();
  });
});

describe('RaceStatusPill · 权威 roleViews 成员态势与活动', () => {
  it('产物已落盘 = finished；无会话 = waiting；运行态 = running；idle 无产物 = stopped', () => {
    const running = makeRace({ stage: 'planning', artifacts: { planA: '# A' } }, { sessionStatuses: { racerA: 'running' } });
    expect(running.roleViews.racerA?.memberStatus).toBe('finished');

    const waiting = makeRace({ stage: 'judging', adopt: { strategy: 'adoptA' }, sessions: {} });
    expect(waiting.roleViews.judge?.memberStatus).toBe('waiting');

    const activeRun = makeRace({ stage: 'planning' }, { sessionStatuses: { racerA: 'running' } });
    expect(activeRun.roleViews.racerA?.memberStatus).toBe('running');

    const activeIdle = makeRace({ stage: 'planning' }, { sessionStatuses: { racerA: 'idle' } });
    expect(activeIdle.roleViews.racerA?.memberStatus).toBe('stopped');
  });

  it('interrupted 时已关闭/空闲收敛为 stopped；本进程真在飞（running）保持 running', () => {
    const closed = makeRace({ stage: 'planning', interrupted: true }, { sessionStatuses: { racerA: 'closed' } });
    expect(closed.roleViews.racerA?.memberStatus).toBe('stopped');

    const idle = makeRace({ stage: 'planning', interrupted: true }, { sessionStatuses: { racerA: 'idle' } });
    expect(idle.roleViews.racerA?.memberStatus).toBe('stopped');

    const flying = makeRace({ stage: 'planning', interrupted: true }, { sessionStatuses: { racerA: 'running' } });
    expect(flying.roleViews.racerA?.memberStatus).toBe('running');
  });

  it('初审降级（failed）→ stopped；后台挂起保持 running，error/closed 高于后台挂起', () => {
    const failed = makeRace(
      { stage: 'judging', preJudgeMode: 'suggest', preJudgeSettled: true, sessions: { preJudge: 'sPre' } },
      { sessionStatuses: { preJudge: 'running' } },
    );
    expect(failed.roleViews.preJudge?.memberStatus).toBe('stopped');

    const bgDrain = makeRace(
      { stage: 'planning', bgDrainSessions: ['sA'] },
      { sessionStatuses: { racerA: 'idle' } },
    );
    expect(bgDrain.roleViews.racerA?.memberStatus).toBe('running');

    const bgError = makeRace(
      { stage: 'planning', bgDrainSessions: ['sA'] },
      { sessionStatuses: { racerA: 'error' } },
    );
    expect(bgError.roleViews.racerA?.memberStatus).toBe('stopped');
  });
});
