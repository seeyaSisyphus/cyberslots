import { describe, expect, it } from 'vitest';

import {
  RACE_FLOW_SPECS,
  RACE_WORKFLOW_MODES,
  isRaceWorkflowMode,
  isRoleParticipatingInMode,
  participatingRoles,
  raceCircuitNodeIndex,
  raceFlowSpec,
  raceHoldsWriteLock,
  raceHostLockKey,
  resolveRaceCircuitProgress,
  resolveRaceWorkflowMode,
} from './raceFlow';
import {
  buildRaceResultDeliveryFromGroup,
  buildRaceResultReport,
  isRaceResultOverridden,
  raceResultDeliveryLine,
  resolveRaceResultCardBadges,
} from './raceResultReport';
import type { RaceRole } from './race';

describe('raceFlow · 4 档工作流声明真源、双值电路进度与宿主写锁', () => {
  it('resolveRaceWorkflowMode 与 isRaceWorkflowMode 仅接受 4 档合法值并缺省回落 full', () => {
    for (const m of RACE_WORKFLOW_MODES) {
      expect(isRaceWorkflowMode(m)).toBe(true);
      expect(resolveRaceWorkflowMode(m)).toBe(m);
      expect(raceFlowSpec(m)).toBe(RACE_FLOW_SPECS[m]);
    }
    expect(isRaceWorkflowMode('unknown')).toBe(false);
    expect(isRaceWorkflowMode(undefined)).toBe(false);
    expect(resolveRaceWorkflowMode(undefined)).toBe('full');
    expect(resolveRaceWorkflowMode('legacy_bad')).toBe('full');
  });

  it('resolveRaceCircuitProgress 在 4 档模式下输出精确双值 (activeIdx, reachedIdx)', () => {
    // full: [planning, rebuttal, judging, building, auditing, done]
    expect(resolveRaceCircuitProgress('full', 'config', 0)).toEqual({ activeIdx: -1, reachedIdx: -1 });
    expect(resolveRaceCircuitProgress('full', 'planning', 0)).toEqual({ activeIdx: 0, reachedIdx: 0 });
    expect(resolveRaceCircuitProgress('full', 'building', 0)).toEqual({ activeIdx: 3, reachedIdx: 3 });
    expect(resolveRaceCircuitProgress('full', 'repairing', 1)).toEqual({ activeIdx: 3, reachedIdx: 4 });
    expect(resolveRaceCircuitProgress('full', 'done', 0)).toEqual({ activeIdx: 6, reachedIdx: 5 });

    // plan_only: [planning, rebuttal, judging, done]
    expect(resolveRaceCircuitProgress('plan_only', 'judging', 0)).toEqual({ activeIdx: 2, reachedIdx: 2 });
    expect(resolveRaceCircuitProgress('plan_only', 'done', 0)).toEqual({ activeIdx: 4, reachedIdx: 3 });
    expect(raceCircuitNodeIndex('building', 'plan_only')).toBe(-1);

    // build_audit: [building, auditing, done]
    expect(resolveRaceCircuitProgress('build_audit', 'building', 0)).toEqual({ activeIdx: 0, reachedIdx: 0 });
    expect(resolveRaceCircuitProgress('build_audit', 'auditing', 0)).toEqual({ activeIdx: 1, reachedIdx: 1 });
    expect(resolveRaceCircuitProgress('build_audit', 'repairing', 1)).toEqual({ activeIdx: 0, reachedIdx: 1 });
    expect(resolveRaceCircuitProgress('build_audit', 'done', 1)).toEqual({ activeIdx: 3, reachedIdx: 2 });

    // audit_repair: [auditing, repairing, done] — 第 0 轮审计为 (0,0)，第 1 轮修复为 (1,1)，复审为 (0,1)
    expect(resolveRaceCircuitProgress('audit_repair', 'auditing', 0)).toEqual({ activeIdx: 0, reachedIdx: 0 });
    expect(resolveRaceCircuitProgress('audit_repair', 'repairing', 1)).toEqual({ activeIdx: 1, reachedIdx: 1 });
    expect(resolveRaceCircuitProgress('audit_repair', 'auditing', 1)).toEqual({ activeIdx: 0, reachedIdx: 1 });
    expect(resolveRaceCircuitProgress('audit_repair', 'done', 1)).toEqual({ activeIdx: 3, reachedIdx: 2 });
  });

  it('raceHoldsWriteLock 与 raceHostLockKey 严格区分只读与写盘阶段', () => {
    expect(raceHoldsWriteLock(null)).toBe(false);
    expect(raceHoldsWriteLock(undefined)).toBe(false);

    // plan_only 全程绝不锁宿主
    for (const stage of ['config', 'planning', 'rebuttal', 'judging', 'done'] as const) {
      expect(raceHoldsWriteLock({ mode: 'plan_only', stage, repairRound: 0 })).toBe(false);
    }

    // full / build_audit：仅 building / repairing / auditing（非打断）持锁
    expect(raceHoldsWriteLock({ mode: 'full', stage: 'judging', repairRound: 0 })).toBe(false);
    expect(raceHoldsWriteLock({ mode: 'full', stage: 'building', repairRound: 0 })).toBe(true);
    expect(raceHoldsWriteLock({ mode: 'full', stage: 'auditing', repairRound: 0 })).toBe(true);
    expect(raceHoldsWriteLock({ mode: 'full', stage: 'repairing', repairRound: 1 })).toBe(true);
    expect(raceHoldsWriteLock({ mode: 'full', stage: 'building', repairRound: 0, interrupted: true })).toBe(false);
    expect(raceHoldsWriteLock({ mode: 'build_audit', stage: 'building', repairRound: 0 })).toBe(true);
    expect(raceHoldsWriteLock({ mode: 'build_audit', stage: 'done', repairRound: 0 })).toBe(false);

    // audit_repair：第 0 轮审计纯只读不锁；进入 repairing 与第 1+ 轮复审持锁
    expect(raceHoldsWriteLock({ mode: 'audit_repair', stage: 'auditing', repairRound: 0 })).toBe(false);
    expect(raceHoldsWriteLock({ mode: 'audit_repair', stage: 'repairing', repairRound: 1 })).toBe(true);
    expect(raceHoldsWriteLock({ mode: 'audit_repair', stage: 'auditing', repairRound: 1 })).toBe(true);
    expect(raceHoldsWriteLock({ mode: 'audit_repair', stage: 'auditing', repairRound: 1, interrupted: true })).toBe(false);

    // 锁键携带 mode 与 repairRound，确保轮次推进后自动失效
    expect(raceHostLockKey({ id: 'r1', mode: 'audit_repair', stage: 'auditing', repairRound: 1 })).toBe(
      'r1:audit_repair:auditing:1',
    );
    expect(raceHostLockKey({ raceId: 'r2', stage: 'building' })).toBe('r2:full:building:0');
  });

  it('isRoleParticipatingInMode 与 participatingRoles 按模式与剔除态收敛参赛集合', () => {
    const allRoles: Partial<Record<RaceRole, unknown>> = {
      racerA: { engine: 'codex' },
      racerB: { engine: 'kimi' },
      racerC: { engine: 'claude' },
      judge: { engine: 'codex' },
      builder: { engine: 'codex' },
      auditor: { engine: 'codex' },
      auditor2: { engine: 'kimi' },
    };

    expect(isRoleParticipatingInMode('builder', 'plan_only')).toBe(false);
    expect(isRoleParticipatingInMode('auditor2', 'plan_only')).toBe(false);
    expect(isRoleParticipatingInMode('racerA', 'build_audit')).toBe(false);
    expect(isRoleParticipatingInMode('judge', 'audit_repair')).toBe(false);
    expect(isRoleParticipatingInMode('builder', 'audit_repair')).toBe(true);
    expect(isRoleParticipatingInMode('auditor', 'audit_repair')).toBe(true);

    expect(
      participatingRoles({
        mode: 'plan_only',
        roles: allRoles,
        preJudgeMode: 'suggest',
        eliminated: ['racerC'],
      }),
    ).toEqual(['racerA', 'racerB', 'preJudge', 'judge']);

    expect(
      participatingRoles({
        mode: 'build_audit',
        roles: allRoles,
        eliminatedAuditors: ['auditor2'],
      }),
    ).toEqual(['builder', 'auditor']);

    expect(
      participatingRoles({
        mode: 'full',
        roles: allRoles,
        preJudgeMode: 'designate',
      }),
    ).toEqual(['racerA', 'racerB', 'racerC', 'judge', 'builder', 'auditor', 'auditor2']);
  });
});

describe('raceResultReport · deliveryKind × auditStatus 正交徽标与汇报派生', () => {
  it('plan_only 完赛恒为 deliveryKind=plan + auditStatus=not_run，不误判人工放行', () => {
    const delivery = buildRaceResultDeliveryFromGroup(
      {
        mode: 'plan_only',
        finalPlan: '## 最终方案',
        finalPlanVersion: 2,
        repairRound: 0,
        delivered: true,
      },
      { delivered: true, overridden: false },
    );
    expect(delivery.deliveryKind).toBe('plan');
    expect(delivery.auditStatus).toBe('not_run');
    expect(delivery.auditPassed).toBe(false);
    expect(isRaceResultOverridden(delivery)).toBe(false);

    const badges = resolveRaceResultCardBadges(delivery);
    expect(badges).toEqual({
      isPlanOnly: true,
      showVersion: true,
      overridden: false,
      titleKind: 'plan_only',
      auditBadgeKind: 'none',
      deliveryBadgeKind: 'plan_finalized',
    });
    expect(raceResultDeliveryLine({ prompt: 't', ...delivery }, 'zh')).toBe('仅出方案 · 方案已定稿');
    expect(raceResultDeliveryLine({ prompt: 't', ...delivery }, 'en')).toBe('Plan only · Plan finalized');
  });

  it('审计前中止的 full 赛马（auditStatus=not_run）绝不误印成仅出方案，也不误推人工放行', () => {
    const delivery = buildRaceResultDeliveryFromGroup(
      {
        mode: 'full',
        finalPlan: '## 方案',
        finalPlanVersion: 1,
        repairRound: 0,
        delivered: false,
      },
      { delivered: false, overridden: false },
    );
    expect(delivery.deliveryKind).toBe('code');
    expect(delivery.auditStatus).toBe('not_run');
    const badges = resolveRaceResultCardBadges(delivery);
    expect(badges.isPlanOnly).toBe(false);
    expect(badges.auditBadgeKind).toBe('none');
    expect(badges.deliveryBadgeKind).toBe('not_delivered');
    expect(raceResultDeliveryLine({ prompt: 't', ...delivery }, 'zh')).toBe('未审计 · 未交付');
  });

  it('audit_repair 无 finalPlan 时版本隐藏、正文回落 auditSummary 且永不插值 undefined', () => {
    const delivery = buildRaceResultDeliveryFromGroup(
      {
        mode: 'audit_repair',
        finalPlanVersion: 0,
        repairRound: 1,
        delivered: true,
        audit: { passed: true, issues: [], body: '全部边界已验证通过。' },
      },
      { delivered: true },
    );
    expect(delivery.deliveryKind).toBe('audit');
    expect(delivery.auditStatus).toBe('passed');
    expect(delivery.finalPlan).toBeUndefined();
    expect(delivery.auditSummary).toBe('全部边界已验证通过。');

    const badges = resolveRaceResultCardBadges(delivery);
    expect(badges.showVersion).toBe(false);
    expect(badges.auditBadgeKind).toBe('passed');
    expect(badges.deliveryBadgeKind).toBe('delivered');

    const reportZh = buildRaceResultReport({ prompt: '审计当前改动', ...delivery }, 'zh');
    expect(reportZh.startsWith('以下是刚完成的审计结果，请阅读了解：')).toBe(true);
    expect(reportZh).toContain('【审计结果】');
    expect(reportZh).toContain('全部边界已验证通过。');
    expect(reportZh).not.toContain('undefined');
    expect(reportZh).not.toContain('v0');
  });

  it('build_audit 无 finalPlan（deliveryKind=code, version=0）titleKind 为 audit；有方案时保持 final_plan，并透传 promptDerived', () => {
    const routeB = buildRaceResultDeliveryFromGroup(
      {
        mode: 'build_audit',
        promptDerived: true,
        finalPlanVersion: 0,
        repairRound: 0,
        delivered: true,
        audit: { passed: true, issues: [], body: 'ok' },
      },
      { delivered: true },
    );
    expect(routeB.deliveryKind).toBe('code');
    expect(routeB.promptDerived).toBe(true);
    expect(resolveRaceResultCardBadges(routeB).titleKind).toBe('audit');

    const routeA = buildRaceResultDeliveryFromGroup(
      {
        mode: 'build_audit',
        finalPlan: '## 方案',
        finalPlanVersion: 1,
        repairRound: 0,
        delivered: true,
        audit: { passed: true, issues: [], body: 'ok' },
      },
      { delivered: true },
    );
    expect(routeA.promptDerived).toBeUndefined();
    expect(resolveRaceResultCardBadges(routeA).titleKind).toBe('final_plan');
  });

  it('产出方案前中止的 full / plan_only（version=1 但无 finalPlan）隐藏 v1 且 full 不显示 Final plan', () => {
    const abortedFull = buildRaceResultDeliveryFromGroup(
      {
        mode: 'full',
        finalPlanVersion: 1,
        repairRound: 0,
        delivered: false,
      },
      { delivered: false, overridden: false },
    );
    expect(resolveRaceResultCardBadges(abortedFull)).toMatchObject({
      isPlanOnly: false,
      showVersion: false,
      titleKind: 'audit',
      auditBadgeKind: 'none',
      deliveryBadgeKind: 'not_delivered',
    });

    const abortedPlanOnly = buildRaceResultDeliveryFromGroup(
      {
        mode: 'plan_only',
        finalPlan: '   ',
        finalPlanVersion: 1,
        repairRound: 0,
        delivered: false,
      },
      { delivered: false, overridden: false },
    );
    expect(resolveRaceResultCardBadges(abortedPlanOnly)).toMatchObject({
      isPlanOnly: true,
      showVersion: false,
      titleKind: 'plan_only',
      auditBadgeKind: 'none',
      deliveryBadgeKind: 'plan_not_finalized',
    });

    const abortedAfterDraft = buildRaceResultDeliveryFromGroup(
      {
        mode: 'plan_only',
        finalPlan: '## 已有方案草稿',
        finalPlanVersion: 1,
        repairRound: 0,
        delivered: false,
      },
      { delivered: false, overridden: false },
    );
    expect(resolveRaceResultCardBadges(abortedAfterDraft)).toMatchObject({
      isPlanOnly: true,
      showVersion: false,
      deliveryBadgeKind: 'plan_not_finalized',
    });
  });
});
