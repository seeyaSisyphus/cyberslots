/**
 * raceRoleState 单测：赛马角色态势判据的跨端单一真源。
 *
 * 覆盖本轮收敛的两处**刻意口径差异**：
 *  - done 阶段冲线 = 桌面口径（恒 true，与是否有会话无关；唯一例外是
 *    初审降级 —— 失败收束不是冲线）；
 *  - 在飞工具的活动摘要补「…」。
 * 以及 `raceStageRank` 必须含 repairing（旧 STAGE_ORDER 缺它 → indexOf 为 -1，
 * 回看执行而实际已进修复回环时 Builder 被误判成未冲线）。
 */

import { describe, expect, it } from 'vitest';

import type { RaceGroup } from './race';
import {
  preJudgeVisible,
  raceLatestActivity,
  racePitRolesForStage,
  raceRoleActive,
  raceRoleConfigOf,
  raceRoleFinished,
  raceStageRank,
  resolveRaceRoleDisplayStatus,
  resolveTerminalRoleState,
  updatePreparingRoles,
  type RacePitRolesLike,
  type RaceRoleActiveLike,
  type RaceRoleFinishedLike,
} from './raceRoleState';
import type { UnifiedMessage } from './types';

function makeRace(overrides: Partial<RaceGroup> = {}): RaceGroup {
  return {
    id: 'r1',
    prompt: 'build a thing',
    cwd: 'C:/work',
    roles: {
      racerA: { engine: 'codex', modelId: 'gpt-5' },
      racerB: { engine: 'kimi', modelId: 'k3' },
      racerC: { engine: 'opencode', modelId: 'sonnet' },
      judge: { engine: 'codex', modelId: 'gpt-5' },
      builder: { engine: 'codex', modelId: 'gpt-5' },
      auditor: { engine: 'omp', modelId: 'deepseek' },
      preJudge: { engine: 'kimi', modelId: 'k3' },
    },
    stage: 'planning',
    sessions: {},
    finalPlanVersion: 0,
    annotations: [],
    repairRound: 0,
    maxRepairRounds: 3,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function msg(overrides: Partial<UnifiedMessage>): UnifiedMessage {
  return overrides as UnifiedMessage;
}

describe('raceRoleState · raceStageRank', () => {
  it('含 repairing，且排在 auditing 之后、done 之前（RACE_STAGE_ORDER 缺 repairing，不能用）', () => {
    expect(raceStageRank('repairing')).toBe(6);
    expect(raceStageRank('repairing')).toBeGreaterThan(raceStageRank('auditing'));
    expect(raceStageRank('repairing')).toBeGreaterThan(raceStageRank('building'));
    expect(raceStageRank('repairing')).toBeLessThan(raceStageRank('done'));
  });

  it('主链阶段严格递增', () => {
    const chain: RaceGroup['stage'][] = ['config', 'planning', 'rebuttal', 'judging', 'building', 'auditing'];
    for (let i = 1; i < chain.length; i++) {
      expect(raceStageRank(chain[i]!)).toBeGreaterThan(raceStageRank(chain[i - 1]!));
    }
  });
});

describe('raceRoleState · raceRoleActive', () => {
  it('planning/rebuttal：选手工作，剔除后不工作；非选手不工作', () => {
    const race = makeRace();
    expect(raceRoleActive(race, 'racerA', 'planning')).toBe(true);
    expect(raceRoleActive(race, 'racerB', 'rebuttal')).toBe(true);
    expect(raceRoleActive(makeRace({ eliminated: ['racerB'] }), 'racerB', 'planning')).toBe(false);
    expect(raceRoleActive(race, 'judge', 'planning')).toBe(false);
  });

  it('judging：初审评审中 → preJudge 工作、judge 等待；推荐产出/采纳后反转', () => {
    const reviewing = makeRace({ stage: 'judging', preJudgeMode: 'suggest' });
    expect(raceRoleActive(reviewing, 'preJudge', 'judging')).toBe(true);
    expect(raceRoleActive(reviewing, 'judge', 'judging')).toBe(false);

    const recommended = makeRace({
      stage: 'judging',
      preJudgeMode: 'suggest',
      preJudgeRecommendation: { strategy: 'adoptA', summary: 'A', detail: 'A' },
    });
    expect(raceRoleActive(recommended, 'preJudge', 'judging')).toBe(false);

    const adopted = makeRace({ stage: 'judging', preJudgeMode: 'suggest', adopt: { strategy: 'adoptA' } });
    expect(raceRoleActive(adopted, 'preJudge', 'judging')).toBe(false);
    expect(raceRoleActive(adopted, 'judge', 'judging')).toBe(true);
    // 最终方案已出 = 裁判收笔，不再算工作态。
    expect(raceRoleActive(makeRace({ stage: 'judging', adopt: { strategy: 'adoptA' }, finalPlan: '# p' }), 'judge', 'judging')).toBe(false);
  });

  it('building/auditing/repairing 的环节相关角色；done 无工作态', () => {
    const race = makeRace();
    expect(raceRoleActive(race, 'builder', 'building')).toBe(true);
    expect(raceRoleActive(race, 'auditor', 'building')).toBe(false);
    expect(raceRoleActive(race, 'auditor', 'auditing')).toBe(true);
    expect(raceRoleActive(race, 'builder', 'repairing')).toBe(true);
    // repairing 阶段实际跑回合的只有 builder；auditor 在等修复后复审（active=false → waiting/待复审），
    // 若标成 active=true 会让空闲审计会话被误判成「已停止」。
    expect(raceRoleActive(race, 'auditor', 'repairing')).toBe(false);
    expect(raceRoleActive(race, 'racerA', 'repairing')).toBe(false);
    expect(raceRoleActive(race, 'builder', 'done')).toBe(false);
  });

  it('只依赖最小 Like 子集（不需要整个 RaceGroup）', () => {
    const minimal: RaceRoleActiveLike = {};
    expect(raceRoleActive(minimal, 'racerA', 'planning')).toBe(true);
    expect(raceRoleActive(minimal, 'judge', 'judging')).toBe(false);
  });
});

describe('raceRoleState · raceRoleFinished', () => {
  it('done 阶段恒 true：有会话 / 无会话 / 最小结构都算冲线（桌面口径）', () => {
    const withSessions = makeRace({
      stage: 'done',
      sessions: { racerA: 'sA', racerB: 'sB', judge: 'sJ', builder: 'sBld', auditor: 'sAud' },
    });
    expect(raceRoleFinished(withSessions, 'racerA', 'done')).toBe(true);
    expect(raceRoleFinished(withSessions, 'builder', 'done')).toBe(true);

    // 投影旧口径要求 sessions[role] 存在 —— 没上场的角色会显示「等待中」。
    const withoutSessions = makeRace({ stage: 'done', sessions: {} });
    expect(raceRoleFinished(withoutSessions, 'racerA', 'done')).toBe(true);
    expect(raceRoleFinished(withoutSessions, 'auditor', 'done')).toBe(true);

    // 类型上也不需要 sessions：Like 子集只有产物/方案/初审/审计字段。
    const minimal: RaceRoleFinishedLike = {};
    expect(raceRoleFinished(minimal, 'racerC', 'done')).toBe(true);
  });

  it('done 阶段初审降级**不算**冲线（恢复旧投影语义；失败态由 failed 位承载）', () => {
    // 初审被看门狗中断/解析失败时 `preJudgeSettled` 与成功收场共用同一个收场
    // 标记 —— 只按 done 恒 true 会把「降级收束」显示成已冲线（桌面泳道挂冲线旗，
    // 手机成员行显示完成）。降级 = 没产出意见 = 停止态，不是冲线。
    const failedPreJudge = makeRace({ stage: 'done', preJudgeSettled: true });
    expect(raceRoleFinished(failedPreJudge, 'preJudge', 'done')).toBe(false);
    // 例外只限 preJudge：同场其余角色在 done 仍是收束摘要（恒 true）。
    expect(raceRoleFinished(failedPreJudge, 'judge', 'done')).toBe(true);
    expect(raceRoleFinished(failedPreJudge, 'auditor', 'done')).toBe(true);
    // 有推荐的正常收场照旧冲线。
    expect(
      raceRoleFinished(
        makeRace({ stage: 'done', preJudgeSettled: true, preJudgeRecommendation: { strategy: 'adoptA', summary: 'A', detail: 'A' } }),
        'preJudge',
        'done',
      ),
    ).toBe(true);
  });

  it('选手冲线只看本阶段冻结产物（planning/rebuttal 各取各的）', () => {
    const planning = makeRace({ artifacts: { planA: '# A', rebuttalB: '# RB' } });
    expect(raceRoleFinished(planning, 'racerA', 'planning')).toBe(true);
    expect(raceRoleFinished(planning, 'racerB', 'planning')).toBe(false);
    expect(raceRoleFinished(planning, 'racerB', 'rebuttal')).toBe(true);
    expect(raceRoleFinished(planning, 'racerA', 'rebuttal')).toBe(false);
  });

  it('preJudge：降级（已收场无推荐）不算冲线；推荐/采纳才算', () => {
    const failed = makeRace({ preJudgeSettled: true });
    expect(raceRoleFinished(failed, 'preJudge', 'judging')).toBe(false);
    expect(raceRoleFinished(makeRace({ preJudgeSettled: true, preJudgeRecommendation: { strategy: 'adoptA', summary: 'A', detail: 'A' } }), 'preJudge', 'judging')).toBe(true);
    expect(raceRoleFinished(makeRace({ adopt: { strategy: 'adoptB' } }), 'preJudge', 'judging')).toBe(true);
    expect(raceRoleFinished(makeRace(), 'preJudge', 'judging')).toBe(false);
  });

  it('Builder：回看执行而实际已进审计/修复 = 已冲线；live 修复回环 = 重新上场不算', () => {
    const race = makeRace({ stage: 'auditing' });
    expect(raceRoleFinished(race, 'builder', 'building', 'auditing')).toBe(true);
    // 旧 STAGE_ORDER 缺 repairing（indexOf = -1）会误判成未冲线。
    expect(raceRoleFinished(makeRace({ stage: 'repairing' }), 'builder', 'building', 'repairing')).toBe(true);
    expect(raceRoleFinished(makeRace({ stage: 'repairing' }), 'builder', 'repairing', 'repairing')).toBe(false);
    expect(raceRoleFinished(makeRace({ stage: 'building' }), 'builder', 'building', 'building')).toBe(false);
    expect(raceRoleFinished(makeRace({ stage: 'done' }), 'builder', 'building', 'done')).toBe(true);
  });

  it('judge / auditor：judge 方案落盘且非修订中才冲线；修订中保持 active=true / finished=false；auditor 在 auditing / repairing 闭环中即便有历史审计也不算冲线，done 才冲线', () => {
    expect(raceRoleFinished(makeRace({ finalPlan: '# p' }), 'judge', 'judging')).toBe(true);
    expect(raceRoleFinished(makeRace(), 'judge', 'judging')).toBe(false);
    // R8 P1-2：修订进行中（revisionPending=true）裁判处于工作态而非已冲线；已切入 building 回看 judging 仍视作已冲线
    const revising = makeRace({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: '# p',
      finalPlanVersion: 1,
      annotations: ['补充边界'],
      revisionPending: true,
    });
    expect(raceRoleActive(revising, 'judge', 'judging')).toBe(true);
    expect(raceRoleFinished(revising, 'judge', 'judging')).toBe(false);
    expect(raceRoleFinished(revising, 'judge', 'judging', 'building')).toBe(true);
    const settledRevise = makeRace({
      stage: 'judging',
      adopt: { strategy: 'adoptA' },
      finalPlan: '# p2',
      finalPlanVersion: 2,
      annotations: ['批注1', '批注2'],
      revisionPending: false,
    });
    expect(raceRoleActive(settledRevise, 'judge', 'judging')).toBe(false);
    expect(raceRoleFinished(settledRevise, 'judge', 'judging')).toBe(true);
    // 二审（repairRound=1 首轮复审起）与修复回环期间 g.audit 保留上一轮历史快照，但本轮尚未收束，绝不算冲线。
    const withOldFail = makeRace({ stage: 'auditing', repairRound: 1, audit: { passed: false, issues: ['x'] } });
    expect(raceRoleFinished(withOldFail, 'auditor', 'auditing')).toBe(false);
    expect(raceRoleFinished(makeRace({ stage: 'auditing', repairRound: 0, audit: { passed: true, issues: [] } }), 'auditor', 'auditing')).toBe(false);
    expect(raceRoleFinished(makeRace({ stage: 'repairing', repairRound: 1, audit: { passed: false, issues: ['x'] } }), 'auditor', 'repairing')).toBe(false);
    // 终态 done 时即便尚未保留 audit 快照也应视作结束；有 passed audit 同为冲线。
    expect(raceRoleFinished(makeRace({ stage: 'done' }), 'auditor', 'auditing', 'done')).toBe(true);
    expect(raceRoleFinished(makeRace({ stage: 'done', audit: { passed: true, issues: [] } }), 'auditor', 'auditing', 'done')).toBe(true);
    expect(raceRoleFinished(makeRace(), 'auditor', 'auditing')).toBe(false);
  });
});

describe('raceRoleState · racePitRolesForStage', () => {
  it('config 无芯片；planning/rebuttal 只列未剔除的已配置选手', () => {
    expect(racePitRolesForStage(makeRace(), 'config')).toEqual([]);
    expect(racePitRolesForStage(makeRace(), 'planning')).toEqual(['racerA', 'racerB', 'racerC']);
    expect(racePitRolesForStage(makeRace({ eliminated: ['racerB'] }), 'planning')).toEqual(['racerA', 'racerC']);

    const noC = makeRace();
    delete noC.roles.racerC;
    expect(racePitRolesForStage(noC, 'rebuttal')).toEqual(['racerA', 'racerB']);
  });

  it('judging：AI 初审开启时先 preJudge 再 judge；关闭或 designate 时只有 judge', () => {
    expect(racePitRolesForStage(makeRace({ preJudgeMode: 'suggest' }), 'judging')).toEqual(['preJudge', 'judge']);
    expect(racePitRolesForStage(makeRace({ preJudgeMode: 'auto' }), 'judging')).toEqual(['preJudge', 'judge']);
    expect(racePitRolesForStage(makeRace({ preJudgeMode: 'off' }), 'judging')).toEqual(['judge']);
    expect(racePitRolesForStage(makeRace({ preJudgeMode: 'designate', adopt: { strategy: 'preferA' } }), 'judging')).toEqual([
      'judge',
    ]);
  });

  it('preJudgeVisible：仅 suggest / auto 为 true，designate / off / undefined 为 false', () => {
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'suggest' }))).toBe(true);
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'auto' }))).toBe(true);
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'designate' }))).toBe(false);
    expect(preJudgeVisible(makeRace({ preJudgeMode: 'off' }))).toBe(false);
    expect(preJudgeVisible(makeRace())).toBe(false);
  });

  it('building/auditing/repairing/done 的集合', () => {
    const race = makeRace();
    expect(racePitRolesForStage(race, 'building')).toEqual(['builder']);
    expect(racePitRolesForStage(race, 'auditing')).toEqual(['builder', 'auditor']);
    expect(racePitRolesForStage(race, 'repairing')).toEqual(['builder', 'auditor']);
    // done = 全体收束摘要（剔除过的选手也保留，产物仍可回看）。
    expect(racePitRolesForStage(makeRace({ eliminated: ['racerB'] }), 'done')).toEqual([
      'racerA',
      'racerB',
      'racerC',
      'judge',
      'builder',
      'auditor',
    ]);
  });

  it('只依赖最小 Like 子集', () => {
    const minimal: RacePitRolesLike = {
      roles: {
        racerA: { engine: 'codex', modelId: 'gpt-5' },
        racerB: { engine: 'kimi', modelId: 'k3' },
        judge: { engine: 'codex', modelId: 'gpt-5' },
        builder: { engine: 'codex', modelId: 'gpt-5' },
        auditor: { engine: 'omp', modelId: 'deepseek' },
      },
    };
    expect(racePitRolesForStage(minimal, 'planning')).toEqual(['racerA', 'racerB']);
  });
});

describe('raceRoleState · raceLatestActivity', () => {
  it('无消息 / undefined 返回 null', () => {
    expect(raceLatestActivity(undefined)).toBeNull();
    expect(raceLatestActivity([])).toBeNull();
    expect(raceLatestActivity([msg({ kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'completed', createdAt: 1 })])).toBeNull();
  });

  it('在飞工具补「…」，已收笔工具不补（桌面口径，投影原先漏了）', () => {
    const tool = (status: 'pending' | 'in_progress' | 'completed'): UnifiedMessage =>
      msg({ kind: 'tool_call', id: 't1', turnId: 1, toolCallId: 'c1', title: 'Bash', toolName: 'glob', toolKind: 'search', status, createdAt: 1 });
    expect(raceLatestActivity([tool('in_progress')])).toBe('⚙ glob…');
    expect(raceLatestActivity([tool('pending')])).toBe('⚙ glob…');
    expect(raceLatestActivity([tool('completed')])).toBe('⚙ glob');
  });

  it('倒序取最后一条可展示消息；正文/思考/用户回声的截断口径', () => {
    const messages = [
      msg({ kind: 'text', id: 'm1', turnId: 1, text: '我先读文件', streaming: false, createdAt: 1 }),
      msg({ kind: 'turn_end', id: 'e1', turnId: 1, stopReason: 'completed', createdAt: 2 }),
      msg({ kind: 'tool_call', id: 't1', turnId: 1, toolCallId: 'c1', title: 'Read', toolKind: 'read', status: 'completed', createdAt: 3 }),
    ];
    expect(raceLatestActivity(messages)).toBe('⚙ Read');

    const text = raceLatestActivity([msg({ kind: 'text', id: 'm1', turnId: 1, text: 'a'.repeat(80), streaming: false, createdAt: 1 })])!;
    expect(text.endsWith('…')).toBe(true);
    expect(text.length).toBe(61);
    // 压空白（与 truncateOneLine 同口径）。
    expect(raceLatestActivity([msg({ kind: 'text', id: 'm2', turnId: 1, text: '  多  空格\n正文 ', streaming: false, createdAt: 1 })])).toBe('多 空格 正文');

    const thinking = raceLatestActivity([msg({ kind: 'thinking', id: 'k1', turnId: 1, text: 'b'.repeat(60), streaming: false, createdAt: 1 })])!;
    expect(thinking.startsWith('💭 ')).toBe(true);
    expect(thinking.endsWith('…')).toBe(true);

    const user = raceLatestActivity([msg({ kind: 'user', id: 'u1', turnId: 1, text: 'c'.repeat(60), createdAt: 1 })])!;
    expect(user.startsWith('↑ ')).toBe(true);
    expect(user.endsWith('…')).toBe(true);
  });
});

describe('raceRoleState · raceRoleConfigOf', () => {
  it('preJudge 缺省复用 judge 配置；显式配置优先', () => {
    const race = makeRace();
    expect(raceRoleConfigOf(race.roles, 'preJudge')).toBe(race.roles.preJudge);
    const noPreJudge = makeRace();
    delete noPreJudge.roles.preJudge;
    expect(raceRoleConfigOf(noPreJudge.roles, 'preJudge')).toBe(noPreJudge.roles.judge);
  });

  it('普通角色直接取自身配置', () => {
    const race = makeRace();
    expect(raceRoleConfigOf(race.roles, 'builder')).toBe(race.roles.builder);
    const noC = makeRace();
    delete noC.roles.racerC;
    expect(raceRoleConfigOf(noC.roles, 'racerC')).toBeUndefined();
  });
});

describe('raceRoleState · resolveRaceRoleDisplayStatus（方案 B 细分展示态）', () => {
  it('竞速与裁判阶段保留已冲线 🏁 / 进行中 / 等待中 / 已停止', () => {
    expect(resolveRaceRoleDisplayStatus({ role: 'racerA', stage: 'planning', status: 'finished' })).toBe('finished');
    expect(resolveRaceRoleDisplayStatus({ role: 'racerB', stage: 'rebuttal', status: 'running' })).toBe('running');
    expect(resolveRaceRoleDisplayStatus({ role: 'judge', stage: 'judging', status: 'finished' })).toBe('finished');
    expect(resolveRaceRoleDisplayStatus({ role: 'judge', stage: 'judging', status: 'waiting' })).toBe('waiting');
  });

  it('首次执行（building）→ 进行中；首轮审计（auditing, repairRound 缺省/0）→ 执行者待审阅 / 审计进行中', () => {
    expect(resolveRaceRoleDisplayStatus({ role: 'builder', stage: 'building', status: 'running' })).toBe('running');
    expect(resolveRaceRoleDisplayStatus({ role: 'builder', stage: 'building', repairRound: 0, status: 'running' })).toBe('running');
    expect(resolveRaceRoleDisplayStatus({ role: 'builder', stage: 'auditing', status: 'finished' })).toBe('pending_review');
    expect(resolveRaceRoleDisplayStatus({ role: 'auditor', stage: 'auditing', status: 'running' })).toBe('running');
    expect(resolveRaceRoleDisplayStatus({ role: 'auditor', stage: 'auditing', status: 'waiting' })).toBe('waiting');
  });

  it('修复回环（repairing）→ 执行者修复中 / 审计待复审；二次复审（auditing, repairRound=1 起）→ 执行者待审阅 / 审计复审中（等待态显待复审）', () => {
    expect(resolveRaceRoleDisplayStatus({ role: 'builder', stage: 'repairing', repairRound: 1, status: 'running' })).toBe('repairing');
    expect(resolveRaceRoleDisplayStatus({ role: 'auditor', stage: 'repairing', repairRound: 1, status: 'waiting' })).toBe('pending_reaudit');
    expect(resolveRaceRoleDisplayStatus({ role: 'builder', stage: 'repairing', repairRound: 1, status: 'finished' })).toBe('pending_review');
    expect(resolveRaceRoleDisplayStatus({ role: 'builder', stage: 'auditing', repairRound: 1, status: 'finished' })).toBe('pending_review');
    expect(resolveRaceRoleDisplayStatus({ role: 'auditor', stage: 'auditing', repairRound: 1, status: 'running' })).toBe('reauditing');
    expect(resolveRaceRoleDisplayStatus({ role: 'auditor', stage: 'auditing', repairRound: 2, status: 'running' })).toBe('reauditing');
    expect(resolveRaceRoleDisplayStatus({ role: 'auditor', stage: 'auditing', repairRound: 1, status: 'waiting' })).toBe('pending_reaudit');
  });

  it('异常停摆一律保持 stopped；完赛（done）统一返回 finished', () => {
    expect(resolveRaceRoleDisplayStatus({ role: 'builder', stage: 'repairing', repairRound: 1, status: 'stopped' })).toBe('stopped');
    expect(resolveRaceRoleDisplayStatus({ role: 'auditor', stage: 'auditing', repairRound: 1, status: 'stopped' })).toBe('stopped');
    expect(resolveRaceRoleDisplayStatus({ role: 'builder', stage: 'done', repairRound: 1, status: 'finished' })).toBe('finished');
    expect(resolveRaceRoleDisplayStatus({ role: 'auditor', stage: 'done', repairRound: 1, status: 'finished' })).toBe('finished');
  });
});

describe('raceRoleState · updatePreparingRoles', () => {
  it('不可变增删并在重复/空列表时维持引用稳定与 undefined 收敛', () => {
    const added = updatePreparingRoles(undefined, 'auditor', true);
    expect(added).toEqual(['auditor']);
    expect(updatePreparingRoles(added, 'auditor', true)).toBe(added);
    expect(updatePreparingRoles(added, 'builder', false)).toBe(added);
    expect(updatePreparingRoles(added, 'auditor', false)).toBeUndefined();

    const two = updatePreparingRoles(added, 'builder', true);
    expect(two).toEqual(['auditor', 'builder']);
    expect(updatePreparingRoles(two, 'auditor', false)).toEqual(['builder']);
  });
});

describe('raceRoleState · resolveTerminalRoleState（终局三态拆解）', () => {
  it('非 done 阶段返回 undefined；正常交付与人工放行除初审降级外均归 finished', () => {
    expect(resolveTerminalRoleState(makeRace({ stage: 'planning' }), 'racerA')).toBeUndefined();
    expect(resolveTerminalRoleState(makeRace({ stage: 'auditing' }), 'auditor')).toBeUndefined();

    const delivered = makeRace({
      stage: 'done',
      outcome: 'delivered',
      delivered: true,
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 'sbld', auditor: 'saud' },
    });
    expect(resolveTerminalRoleState(delivered, 'racerA')).toBe('finished');
    expect(resolveTerminalRoleState(delivered, 'builder')).toBe('finished');

    const deliveredPreJudgeFailed = makeRace({
      stage: 'done',
      outcome: 'delivered',
      delivered: true,
      preJudgeMode: 'suggest',
      preJudgeSettled: true,
      sessions: { racerA: 'sa', preJudge: 'spj', judge: 'sj', builder: 'sbld', auditor: 'saud' },
    });
    expect(resolveTerminalRoleState(deliveredPreJudgeFailed, 'preJudge')).toBe('stopped');
    expect(resolveTerminalRoleState(deliveredPreJudgeFailed, 'preJudge', false)).toBe('skipped');
  });

  it('aborted 在 planning / rebuttal / judging / repairing 下准确区分 finished / stopped / skipped', () => {
    const abortPlanning = makeRace({
      stage: 'done',
      outcome: 'aborted',
      sessions: { racerA: 'sa', racerB: 'sb' },
      artifacts: { planA: 'Plan A ready' },
    });
    expect(resolveTerminalRoleState(abortPlanning, 'racerA')).toBe('finished');
    expect(resolveTerminalRoleState(abortPlanning, 'racerB')).toBe('stopped');
    expect(resolveTerminalRoleState(abortPlanning, 'racerC')).toBe('skipped');
    expect(resolveTerminalRoleState(abortPlanning, 'judge')).toBe('skipped');
    expect(resolveTerminalRoleState(abortPlanning, 'builder')).toBe('skipped');

    const abortRebuttal = makeRace({
      stage: 'done',
      outcome: 'aborted',
      sessions: { racerA: 'sa', racerB: 'sb' },
      artifacts: { planA: 'pA', planB: 'pB', rebuttalA: 'rebA' },
      stats: { planning: { durationMs: 10, inputTokens: 1, outputTokens: 1 } },
    });
    expect(resolveTerminalRoleState(abortRebuttal, 'racerA')).toBe('finished');
    expect(resolveTerminalRoleState(abortRebuttal, 'racerB')).toBe('stopped');
    expect(resolveTerminalRoleState(abortRebuttal, 'racerC')).toBe('skipped');

    const abortRepairing = makeRace({
      stage: 'done',
      outcome: 'aborted',
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 'sbld', auditor: 'saud' },
      artifacts: { planA: 'pA', planB: 'pB', rebuttalA: 'rA', rebuttalB: 'rB' },
      finalPlan: 'Final',
      audit: { passed: false, issues: ['i1'] },
      repairRound: 1,
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: ['i1'] },
          startedAt: 100,
        },
      ],
    });
    expect(resolveTerminalRoleState(abortRepairing, 'judge')).toBe('finished');
    expect(resolveTerminalRoleState(abortRepairing, 'builder')).toBe('stopped');
    expect(resolveTerminalRoleState(abortRepairing, 'auditor')).toBe('stopped');
  });

  it('aborted 首次审计与 undelivered（修复预算耗尽）准确拆解三态', () => {
    const abortAfterAudit = makeRace({
      stage: 'done',
      outcome: 'aborted',
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 'sbld', auditor: 'saud' },
      finalPlan: 'Final',
      audit: { passed: false, issues: ['i1'] },
      stats: { auditing: { durationMs: 10, inputTokens: 1, outputTokens: 1 } },
    });
    expect(resolveTerminalRoleState(abortAfterAudit, 'builder')).toBe('finished');
    expect(resolveTerminalRoleState(abortAfterAudit, 'auditor')).toBe('finished');

    const undelivered = makeRace({
      stage: 'done',
      outcome: 'undelivered',
      delivered: false,
      sessions: { racerA: 'sa', racerB: 'sb', judge: 'sj', builder: 'sbld', auditor: 'saud' },
      artifacts: { planA: 'pA', planB: 'pB', rebuttalA: 'rA', rebuttalB: 'rB' },
      finalPlan: 'Final',
      audit: { passed: false, issues: ['remaining'] },
      repairRound: 1,
      maxRepairRounds: 1,
      repairHistory: [
        {
          round: 1,
          trigger: { passed: false, issues: ['i1'] },
          outcome: { passed: false, issues: ['remaining'] },
          startedAt: 100,
          endedAt: 200,
        },
      ],
    });
    expect(resolveTerminalRoleState(undelivered, 'racerA')).toBe('finished');
    expect(resolveTerminalRoleState(undelivered, 'racerC')).toBe('skipped');
    expect(resolveTerminalRoleState(undelivered, 'builder')).toBe('finished');
    expect(resolveTerminalRoleState(undelivered, 'auditor')).toBe('finished');
  });

  it('P1-4：planning 阶段已有 stats.planning 时被中止，已产出 plan 的选手仍判 finished', () => {
    const abortedDuringPlanning = makeRace({
      stage: 'done',
      outcome: 'aborted',
      sessions: { racerA: 'sa', racerB: 'sb' },
      artifacts: { planA: 'Plan A ready' },
      stats: { planning: { durationMs: 2500, inputTokens: 100, outputTokens: 50 } },
    });
    expect(resolveTerminalRoleState(abortedDuringPlanning, 'racerA')).toBe('finished');
    expect(resolveTerminalRoleState(abortedDuringPlanning, 'racerB')).toBe('stopped');
    expect(resolveTerminalRoleState(abortedDuringPlanning, 'judge')).toBe('skipped');
  });
});
