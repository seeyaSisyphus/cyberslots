// @vitest-environment jsdom
/**
 * useRaceLaunchController 单元测试：
 *  - 4 档模式切换下参赛角色/区域显隐、sourcePlan 必填门控与 designateStrategy 收敛；
 *  - 审辩原方案（plan_only + sourcePlan）放开 adoptOriginal；
 *  - build_audit 跨赛接续元信息（continuation + continuationRequestId）及切离模式自动清理；
 *  - canSubmit 与 buildCreateExtras 全分支覆盖。
 */
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it } from 'vitest';

import type { RaceWorkflowMode } from '@shared/race';
import { useRaceLaunchController } from './useRaceLaunchController';

describe('useRaceLaunchController', () => {
  const roots: Root[] = [];

  afterEach(async () => {
    for (const r of roots.splice(0)) {
      await act(async () => {
        r.unmount();
      });
    }
    document.body.innerHTML = '';
  });

  function mount(initial: { includeC: boolean; initialMode?: RaceWorkflowMode }) {
    let props = { ...initial };
    let latest!: ReturnType<typeof useRaceLaunchController>;
    function Harness() {
      latest = useRaceLaunchController(props);
      return null;
    }
    const el = document.createElement('div');
    document.body.appendChild(el);
    const root = createRoot(el);
    roots.push(root);
    act(() => {
      flushSync(() => root.render(<Harness />));
    });
    return {
      get: () => latest,
      rerender: (next: { includeC: boolean; initialMode?: RaceWorkflowMode }) => {
        props = { ...next };
        act(() => {
          flushSync(() => root.render(<Harness />));
        });
      },
    };
  }

  it('4 档模式按 RACE_FLOW_SPECS 精确切换可见角色与区域开关', () => {
    const ctrl = mount({ includeC: true });
    expect(ctrl.get().mode).toBe('full');
    expect(ctrl.get().visibleNonAuditorRoles).toEqual(['racerA', 'racerB', 'racerC', 'judge', 'builder']);
    expect(ctrl.get().showPreJudgeSection).toBe(true);
    expect(ctrl.get().showAuditorSection).toBe(true);
    expect(ctrl.get().showRepairBudgetSection).toBe(true);

    act(() => ctrl.get().setMode('plan_only'));
    expect(ctrl.get().visibleNonAuditorRoles).toEqual(['racerA', 'racerB', 'racerC', 'judge']);
    expect(ctrl.get().participatesInBuilding).toBe(false);
    expect(ctrl.get().showAuditorSection).toBe(false);
    expect(ctrl.get().showRepairBudgetSection).toBe(false);
    expect(ctrl.get().showSourcePlanInput).toBe(true);
    expect(ctrl.get().requiresSourcePlan).toBe(false);

    act(() => ctrl.get().setMode('build_audit'));
    expect(ctrl.get().visibleNonAuditorRoles).toEqual(['builder']);
    expect(ctrl.get().showPreJudgeSection).toBe(false);
    expect(ctrl.get().showAuditorSection).toBe(true);
    expect(ctrl.get().requiresSourcePlan).toBe(false);

    act(() => ctrl.get().setMode('audit_repair'));
    expect(ctrl.get().visibleNonAuditorRoles).toEqual(['builder']);
    expect(ctrl.get().showPreJudgeSection).toBe(false);
    expect(ctrl.get().showAuditorSection).toBe(true);
    expect(ctrl.get().showSourcePlanInput).toBe(false);
  });

  it('plan_only 填入 sourcePlan 时开放 adoptSource / preferSource；canSubmit 严格校验 build_audit 方案与 designate 策略', () => {
    const ctrl = mount({ includeC: false, initialMode: 'plan_only' });
    expect(ctrl.get().validDesignateStrategies).not.toContain('adoptSource');
    expect(ctrl.get().validDesignateStrategies).not.toContain('preferSource');

    act(() => ctrl.get().setSourcePlan('## 现有方案\n1. 先重构存储'));
    expect(ctrl.get().hasSourcePlan).toBe(true);
    expect(ctrl.get().validDesignateStrategies).toContain('adoptSource');
    expect(ctrl.get().validDesignateStrategies).toContain('preferSource');
    expect(ctrl.get().convergeDesignateStrategy('adoptSource')).toEqual({
      status: 'valid',
      strategy: 'adoptSource',
    });
    expect(ctrl.get().convergeDesignateStrategy('adoptC')).toEqual({
      status: 'needs-reselect',
    });
    expect(ctrl.get().canSubmit({ prompt: '请审辩', preJudgeMode: 'designate', designateStrategy: 'adoptSource' })).toBe(
      true,
    );
    expect(ctrl.get().canSubmit({ prompt: '请审辩', preJudgeMode: 'designate', designateStrategy: 'adoptC' })).toBe(false);
    expect(ctrl.get().canSubmit({ prompt: '   ', preJudgeMode: 'off' })).toBe(true);

    act(() => ctrl.get().setMode('build_audit'));
    act(() => ctrl.get().setSourcePlan('   '));
    expect(ctrl.get().canSubmit({ prompt: '   ', preJudgeMode: 'off' })).toBe(false);
    expect(ctrl.get().canSubmit({ prompt: '   ', preJudgeMode: 'off', checkedContextCount: 1 })).toBe(true);
    expect(ctrl.get().canSubmit({ prompt: '直接实现', preJudgeMode: 'off' })).toBe(true);
    act(() => ctrl.get().setSourcePlan('## 冻结方案\n步骤 1'));
    expect(ctrl.get().canSubmit({ prompt: '直接实现', preJudgeMode: 'off' })).toBe(true);
    expect(ctrl.get().canSubmit({ prompt: '直接实现', preJudgeMode: 'off', busy: true })).toBe(false);
  });

  it('resetFromPrefill 保留 build_audit 跨赛接续键，切离 build_audit 时自动清空', () => {
    const ctrl = mount({ includeC: false });
    act(() =>
      ctrl.get().resetFromPrefill({
        mode: 'build_audit',
        sourcePlan: '## 最终方案 v2',
        continuation: { fromRaceId: 'race-plan-1', fromPlanVersion: 2 },
        continuationRequestId: 'cont-race-plan-1-v2-abc',
      }),
    );

    expect(ctrl.get().buildCreateExtras({ auditGenericDefectOnly: true })).toEqual({
      mode: 'build_audit',
      sourcePlan: '## 最终方案 v2',
      continuation: { fromRaceId: 'race-plan-1', fromPlanVersion: 2 },
      continuationRequestId: 'cont-race-plan-1-v2-abc',
      auditGenericDefectOnly: true,
    });

    // 切到 audit_repair 后不应携带 continuation / sourcePlan
    act(() => ctrl.get().setMode('audit_repair'));
    expect(ctrl.get().continuation).toBeUndefined();
    expect(ctrl.get().continuationRequestId).toBeUndefined();
    expect(ctrl.get().buildCreateExtras()).toEqual({ mode: 'audit_repair' });
  });
});
