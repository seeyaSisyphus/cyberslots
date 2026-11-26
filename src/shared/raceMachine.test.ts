import { describe, expect, it } from 'vitest';
import { raceAvailableCommands, raceCommandAllowed } from './raceMachine';
import type { RaceCommand, RaceMachineState } from './raceMachine';
import type { RaceStage, RaceRoleConfigs } from './race';

const cfg = { engine: 'omp', modelId: 'm' } as const;
const ROLES3 = { racerA: cfg, racerB: cfg, racerC: cfg, judge: cfg, builder: cfg, auditor: cfg } as unknown as RaceRoleConfigs;
const ROLES2 = { racerA: cfg, racerB: cfg, judge: cfg, builder: cfg, auditor: cfg } as unknown as RaceRoleConfigs;

function st(stage: RaceStage, extra: Partial<RaceMachineState> = {}): RaceMachineState {
  return { stage, roles: ROLES2, ...extra } as RaceMachineState;
}
const ok = (g: RaceMachineState, cmd: RaceCommand) => raceCommandAllowed(g, cmd).ok;

describe('raceMachine · 评审环节命令', () => {
  const plan = { finalPlan: '方案' };
  const adopt = { adopt: { strategy: 'adoptA' as const } };

  it('adopt：仅 judging 且未采纳', () => {
    expect(ok(st('judging'), { type: 'adopt' })).toBe(true);
    expect(ok(st('judging', adopt), { type: 'adopt' })).toBe(false);
    expect(ok(st('planning'), { type: 'adopt' })).toBe(false);
    expect(ok(st('building'), { type: 'adopt' })).toBe(false);
  });

  it('revise / finalize 需要已有最终方案', () => {
    for (const type of ['revise', 'finalize'] as const) {
      expect(ok(st('judging', { ...adopt }), { type })).toBe(false);
      expect(ok(st('judging', { ...adopt, ...plan }), { type })).toBe(true);
      expect(ok(st('building', { ...adopt, ...plan }), { type })).toBe(false);
    }
  });

  it('revokeAdopt：已采纳且裁判尚未出方案；出方案后不提供', () => {
    expect(ok(st('judging', adopt), { type: 'revokeAdopt' })).toBe(true);
    expect(ok(st('judging', { ...adopt, ...plan }), { type: 'revokeAdopt' })).toBe(false);
    expect(ok(st('judging'), { type: 'revokeAdopt' })).toBe(false);
  });

  it('rerunJudge：已采纳策略后（含已出方案）可重跑', () => {
    expect(ok(st('judging', adopt), { type: 'rerunJudge' })).toBe(true);
    expect(ok(st('judging', { ...adopt, ...plan }), { type: 'rerunJudge' })).toBe(true);
    expect(ok(st('judging'), { type: 'rerunJudge' })).toBe(false);
  });

  it('acceptPreJudge 需要推荐且未采纳；dismissPreJudge 只需未采纳', () => {
    const rec = { preJudgeRecommendation: { strategy: 'adoptA' } } as Partial<RaceMachineState>;
    expect(ok(st('judging', rec), { type: 'acceptPreJudge' })).toBe(true);
    expect(ok(st('judging'), { type: 'acceptPreJudge' })).toBe(false);
    expect(ok(st('judging', { ...rec, ...adopt }), { type: 'acceptPreJudge' })).toBe(false);
    expect(ok(st('judging'), { type: 'dismissPreJudge' })).toBe(true);
    expect(ok(st('judging', adopt), { type: 'dismissPreJudge' })).toBe(false);
  });

  it('restartPlanning：规划/反驳/评审且未采纳未出方案', () => {
    for (const s of ['planning', 'rebuttal', 'judging'] as const) expect(ok(st(s), { type: 'restartPlanning' })).toBe(true);
    expect(ok(st('judging', adopt), { type: 'restartPlanning' })).toBe(false);
    expect(ok(st('judging', plan), { type: 'restartPlanning' })).toBe(false);
    expect(ok(st('building'), { type: 'restartPlanning' })).toBe(false);
  });
});

describe('raceMachine · 选手命令', () => {
  it('eliminateRacer：窗口 + 铁规「剩余 ≥ 2」', () => {
    expect(ok(st('planning', { roles: ROLES3 }), { type: 'eliminateRacer', role: 'racerC' })).toBe(true);
    // 只剩两位：不得再剔
    expect(ok(st('planning'), { type: 'eliminateRacer', role: 'racerA' })).toBe(false);
    // 三人但已剔一位：剩两位，不得再剔
    expect(ok(st('rebuttal', { roles: ROLES3, eliminated: ['racerC'] }), { type: 'eliminateRacer', role: 'racerA' })).toBe(false);
    // 重复剔除 / 未参赛 / 非选手角色
    expect(ok(st('planning', { roles: ROLES3, eliminated: ['racerC'] }), { type: 'eliminateRacer', role: 'racerC' })).toBe(false);
    expect(ok(st('planning'), { type: 'eliminateRacer', role: 'racerC' })).toBe(false);
    expect(ok(st('planning', { roles: ROLES3 }), { type: 'eliminateRacer', role: 'judge' })).toBe(false);
  });

  it('eliminateRacer：judging 仅限未采纳；执行阶段起不可剔', () => {
    expect(ok(st('judging', { roles: ROLES3 }), { type: 'eliminateRacer', role: 'racerC' })).toBe(true);
    expect(ok(st('judging', { roles: ROLES3, adopt: { strategy: 'adoptA' } }), { type: 'eliminateRacer', role: 'racerC' })).toBe(false);
    expect(ok(st('building', { roles: ROLES3 }), { type: 'eliminateRacer', role: 'racerC' })).toBe(false);
  });

  it('retryRacer：仅规划/反驳，且必须是选手角色', () => {
    expect(ok(st('planning'), { type: 'retryRacer', role: 'racerA' })).toBe(true);
    expect(ok(st('rebuttal'), { type: 'retryRacer', role: 'racerB' })).toBe(true);
    expect(ok(st('judging'), { type: 'retryRacer', role: 'racerA' })).toBe(false);
    expect(ok(st('planning'), { type: 'retryRacer', role: 'builder' })).toBe(false);
  });

  it('updateRole：done 后不可调；未参赛/已剔除的选手不可调；裁判恒可调；初审按开关/配置放行', () => {
    expect(ok(st('building'), { type: 'updateRole', role: 'builder' })).toBe(true);
    expect(ok(st('done'), { type: 'updateRole', role: 'builder' })).toBe(false);
    expect(ok(st('planning'), { type: 'updateRole', role: 'racerC' })).toBe(false);
    expect(ok(st('planning', { roles: ROLES3, eliminated: ['racerC'] }), { type: 'updateRole', role: 'racerC' })).toBe(false);
    expect(ok(st('judging', { roles: { ...ROLES2, judge: undefined } as unknown as RaceRoleConfigs }), { type: 'updateRole', role: 'judge' })).toBe(true);
    // preJudge：未配置且未开 AI 初审 → 拒；已配 preJudge 或 suggest/auto → 放行；off/designate/done → 拒
    expect(ok(st('judging'), { type: 'updateRole', role: 'preJudge' })).toBe(false);
    expect(ok(st('judging', { preJudgeMode: 'suggest' }), { type: 'updateRole', role: 'preJudge' })).toBe(true);
    expect(ok(st('judging', { preJudgeMode: 'auto', roles: { ...ROLES2, preJudge: cfg } as unknown as RaceRoleConfigs }), { type: 'updateRole', role: 'preJudge' })).toBe(true);
    expect(ok(st('judging', { preJudgeMode: 'off', roles: { ...ROLES2, preJudge: cfg } as unknown as RaceRoleConfigs }), { type: 'updateRole', role: 'preJudge' })).toBe(false);
    expect(ok(st('judging', { preJudgeMode: 'designate', roles: { ...ROLES2, preJudge: cfg } as unknown as RaceRoleConfigs }), { type: 'updateRole', role: 'preJudge' })).toBe(false);
    expect(ok(st('done', { preJudgeMode: 'suggest', roles: { ...ROLES2, preJudge: cfg } as unknown as RaceRoleConfigs }), { type: 'updateRole', role: 'preJudge' })).toBe(false);
  });

  it('stopRole：未终结可停单角色；未参赛/已剔除不可停；done 后不可停', () => {
    expect(ok(st('planning'), { type: 'stopRole', role: 'racerA' })).toBe(true);
    expect(ok(st('auditing'), { type: 'stopRole', role: 'auditor' })).toBe(true);
    // preJudge 不在 roles 里（内部临时角色），门禁放行、在飞判定由编排器兜底。
    expect(ok(st('judging'), { type: 'stopRole', role: 'preJudge' })).toBe(true);
    expect(ok(st('done'), { type: 'stopRole', role: 'auditor' })).toBe(false);
    expect(ok(st('planning'), { type: 'stopRole', role: 'racerC' })).toBe(false);
    expect(
      ok(st('planning', { roles: ROLES3, eliminated: ['racerC'] }), { type: 'stopRole', role: 'racerC' }),
    ).toBe(false);
  });
});

describe('raceMachine · 终局相关命令', () => {
  const failedAudit = { audit: { passed: false, issues: ['x'] } } as Partial<RaceMachineState>;

  it('overrideAudit：审计未通过且未交付；未终结可放行', () => {
    expect(ok(st('repairing', failedAudit), { type: 'overrideAudit' })).toBe(true);
    expect(ok(st('building'), { type: 'overrideAudit' })).toBe(false); // 无审计结论
    expect(ok(st('auditing', { audit: { passed: true, issues: [] } }), { type: 'overrideAudit' })).toBe(false);
    expect(ok(st('repairing', { ...failedAudit, delivered: true }), { type: 'overrideAudit' })).toBe(false);
  });

  it('overrideAudit：终态只有「预算耗尽未交付」可事后放行，「用户中止」不得翻案', () => {
    const exhausted = { ...failedAudit, outcome: 'undelivered' as const };
    const aborted = { ...failedAudit, outcome: 'aborted' as const };
    expect(ok(st('done', exhausted), { type: 'overrideAudit' })).toBe(true);
    expect(ok(st('done', aborted), { type: 'overrideAudit' })).toBe(false);
    // 旧数据无 outcome：按回落分支派生（预算用满 → undelivered；否则 aborted）
    expect(ok(st('done', { ...failedAudit, repairRound: 3, maxRepairRounds: 3 }), { type: 'overrideAudit' })).toBe(true);
    expect(ok(st('done', { ...failedAudit, repairRound: 1, maxRepairRounds: 3 }), { type: 'overrideAudit' })).toBe(false);
  });

  it('resume / cancel：done 之后都不可用；revertingBuilder 期间仅允许 forceTakeover resume 与 cancel', () => {
    for (const s of ['planning', 'judging', 'building', 'repairing'] as const) {
      expect(ok(st(s), { type: 'resume' })).toBe(true);
      expect(ok(st(s), { type: 'cancel' })).toBe(true);
    }
    expect(ok(st('done'), { type: 'resume' })).toBe(false);
    expect(ok(st('done'), { type: 'cancel' })).toBe(false);

    const reverting = st('repairing', {
      revertingBuilder: true,
      audit: { passed: false, issues: ['x'] },
      roles: ROLES3,
      preJudgeMode: 'suggest',
    });
    expect(ok(reverting, { type: 'resume' })).toBe(false);
    expect(ok(reverting, { type: 'resume', forceTakeover: true })).toBe(true);
    expect(ok(reverting, { type: 'updateRole', role: 'builder' })).toBe(false);
    expect(ok(reverting, { type: 'updateRole', role: 'auditor' })).toBe(false);
    expect(ok(reverting, { type: 'updateRole', role: 'judge' })).toBe(false);
    expect(ok(reverting, { type: 'stopRole', role: 'builder' })).toBe(false);
    expect(ok(reverting, { type: 'overrideAudit' })).toBe(false);
    expect(ok(reverting, { type: 'cancel' })).toBe(true);
  });
});

describe('raceMachine · raceAvailableCommands', () => {
  it('等待采纳：可采纳/重赛/忽略初审/中止/继续，不可定稿', () => {
    const cmds = raceAvailableCommands(st('judging'));
    expect(cmds).toEqual(expect.arrayContaining(['adopt', 'dismissPreJudge', 'restartPlanning', 'cancel', 'resume']));
    expect(cmds).not.toContain('finalize');
    expect(cmds).not.toContain('revokeAdopt');
  });

  it('已出方案：可批注/定稿/重跑裁判，不可再采纳或重赛', () => {
    const cmds = raceAvailableCommands(st('judging', { adopt: { strategy: 'adoptA' }, finalPlan: '方案' }));
    expect(cmds).toEqual(expect.arrayContaining(['revise', 'finalize', 'rerunJudge']));
    expect(cmds).not.toContain('adopt');
    expect(cmds).not.toContain('restartPlanning');
  });

  it('done：无任何无参命令（审计放行除外于终局性质，此处无审计结论）', () => {
    expect(raceAvailableCommands(st('done'))).toEqual([]);
  });
});
