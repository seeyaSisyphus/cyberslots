/**
 * useRaceLaunchController — 跨端 4 模式赛马发令状态控制器（纯 headless hook，零 store / i18n / DOM）。
 *
 * 职责（Final v7）：
 *  - 消费 `RACE_FLOW_SPECS[mode]` 与 `evaluateRaceLaunchReadiness` 统一驱动 4 模式声明式发令准入；
 *  - `convergeDesignateStrategy` 只做纯校验，返回 `{ status: 'valid', strategy } | { status: 'needs-reselect' }`，
 *    彻底清零双端静默 fallback；
 *  - 维护单调 `launchRunId`（打开、切模式、`resetFromPrefill`、换宿主时递增）；
 *  - 支持克隆 `cloneFromBundleRef`、`inheritedAttachmentTurnIds` 与 `promptDerived` 预填透传
 *    （主框手写补充统一经 `req.prompt` 运输，`buildCreateExtras` 不另发冗余 `launchSupplement`）。
 */

import { useCallback, useMemo, useState } from 'react';

import {
  RACE_ROLES,
  resolveRaceWorkflowMode,
  type RaceAdoptStrategy,
  type RaceContinuationRef,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceWorkflowMode,
} from '@shared/race';
import {
  RACE_FLOW_SPECS,
  RACE_WORKFLOW_MODES,
  isRoleParticipatingInMode,
  type RaceFlowSpec,
} from '@shared/raceFlow';
import { availableDesignateStrategies } from '@shared/raceM3Ui';
import {
  evaluateRaceLaunchReadiness,
  type RaceLaunchReadinessResult,
} from '@shared/raceRequirementContext';
import { preJudgeModeSpec } from '@shared/raceSpec';

export interface RaceLaunchPrefill {
  mode?: RaceWorkflowMode;
  sourcePlan?: string;
  continuation?: RaceContinuationRef;
  continuationRequestId?: string;
  /** 来自宿主 PlanDoc「多模型审辩」入口的原始助手消息 id（服务端权威剥离自引）。 */
  critiqueSourceMessageId?: string;
  /** 克隆复跑的不可变 sidecar bundle 引用。 */
  cloneFromBundleRef?: string;
  /** 源赛马 sidecar 是否含可供空框准入的文本载荷。 */
  cloneHasTextBasis?: boolean;
  /** 独立于 withContext 的继承附件轮次 id 列表。 */
  inheritedAttachmentTurnIds?: string[];
  /** 源赛马 prompt 是否由系统自动派生（克隆回填时主框置空）。 */
  promptDerived?: boolean;
}

export type DesignateStrategyValidation =
  | { readonly status: 'valid'; readonly strategy: RaceAdoptStrategy }
  | { readonly status: 'needs-reselect' };

export interface RaceLaunchControllerResult {
  readonly modes: readonly RaceWorkflowMode[];
  readonly mode: RaceWorkflowMode;
  readonly spec: RaceFlowSpec;
  readonly launchRunId: number;
  readonly sourcePlan: string;
  readonly hasSourcePlan: boolean;
  readonly critiqueSourceMessageId: string | undefined;
  readonly cloneFromBundleRef: string | undefined;
  readonly cloneHasTextBasis: boolean;
  readonly inheritedAttachmentTurnIds: readonly string[] | undefined;
  readonly promptDerived: boolean;
  readonly continuation: RaceContinuationRef | undefined;
  readonly continuationRequestId: string | undefined;
  readonly participatesInPlanning: boolean;
  readonly participatesInBuilding: boolean;
  readonly participatesInAuditing: boolean;
  readonly participatesInRepairing: boolean;
  readonly showSourcePlanInput: boolean;
  readonly requiresSourcePlan: boolean;
  readonly showRacerCToggle: boolean;
  readonly showPreJudgeSection: boolean;
  readonly showAuditorSection: boolean;
  readonly showRepairBudgetSection: boolean;
  readonly visibleNonAuditorRoles: readonly RaceRole[];
  readonly validDesignateStrategies: readonly RaceAdoptStrategy[];
  setMode: (next: RaceWorkflowMode) => void;
  setSourcePlan: (next: string) => void;
  bumpLaunchRunId: () => void;
  resetFromPrefill: (prefill?: RaceLaunchPrefill | null) => void;
  convergeDesignateStrategy: (
    strategy: RaceAdoptStrategy | undefined,
  ) => DesignateStrategyValidation;
  evaluateReadiness: (params: {
    prompt: string;
    preJudgeMode: RacePreJudgeMode;
    designateStrategy?: RaceAdoptStrategy;
    checkedContextCount?: number;
    checkedUserCount?: number;
    auditGenericDefectOnly?: boolean;
    hostChanges?: { ready: boolean; hasChanges: boolean };
    hasCwd?: boolean;
  }) => RaceLaunchReadinessResult;
  canSubmit: (params: {
    prompt: string;
    preJudgeMode: RacePreJudgeMode;
    designateStrategy?: RaceAdoptStrategy;
    checkedContextCount?: number;
    checkedUserCount?: number;
    auditGenericDefectOnly?: boolean;
    hostChanges?: { ready: boolean; hasChanges: boolean };
    hasCwd?: boolean;
    busy?: boolean;
  }) => boolean;
  buildCreateExtras: (opts?: { auditGenericDefectOnly?: boolean }) => {
    mode: RaceWorkflowMode;
    sourcePlan?: string;
    critiqueSourceMessageId?: string;
    cloneFromBundleRef?: string;
    inheritedAttachmentTurnIds?: string[];
    continuation?: RaceContinuationRef;
    continuationRequestId?: string;
    auditGenericDefectOnly?: boolean;
  };
}

export function useRaceLaunchController(opts: {
  includeC: boolean;
  initialMode?: RaceWorkflowMode;
}): RaceLaunchControllerResult {
  const { includeC, initialMode = 'full' } = opts;
  const [mode, setModeState] = useState<RaceWorkflowMode>(resolveRaceWorkflowMode(initialMode));
  const [launchRunId, setLaunchRunId] = useState(1);
  const [sourcePlan, setSourcePlanState] = useState('');
  const [critiqueSourceMessageId, setCritiqueSourceMessageId] = useState<string | undefined>(undefined);
  const [cloneFromBundleRef, setCloneFromBundleRef] = useState<string | undefined>(undefined);
  const [cloneHasTextBasis, setCloneHasTextBasis] = useState(false);
  const [inheritedAttachmentTurnIds, setInheritedAttachmentTurnIds] = useState<string[] | undefined>(undefined);
  const [promptDerived, setPromptDerived] = useState(false);
  const [continuation, setContinuation] = useState<RaceContinuationRef | undefined>(undefined);
  const [continuationRequestId, setContinuationRequestId] = useState<string | undefined>(undefined);

  const spec = RACE_FLOW_SPECS[mode];
  const participatesInPlanning = spec.participatesInPlanning;
  const participatesInBuilding = spec.participatesInBuilding;
  const participatesInAuditing = spec.participatesInAuditing;
  const participatesInRepairing = spec.loopEdge !== undefined;
  const trimmedSourcePlan = sourcePlan.trim();
  const hasSourcePlan = trimmedSourcePlan.length > 0 && spec.acceptsSourcePlan;
  const requiresSourcePlan = false;
  const showSourcePlanInput = mode === 'build_audit' || mode === 'plan_only' || (mode === 'full' && trimmedSourcePlan.length > 0);

  const visibleNonAuditorRoles = useMemo(
    () =>
      RACE_ROLES.filter(
        (r) => r !== 'auditor' && (r !== 'racerC' || includeC) && isRoleParticipatingInMode(r, mode),
      ),
    [includeC, mode],
  );

  const validDesignateStrategies = useMemo(
    () =>
      participatesInPlanning
        ? availableDesignateStrategies(
            includeC,
            undefined,
            mode !== 'build_audit' && trimmedSourcePlan.length > 0,
          )
        : [],
    [includeC, mode, participatesInPlanning, trimmedSourcePlan.length],
  );

  const bumpLaunchRunId = useCallback(() => {
    setLaunchRunId((n) => n + 1);
  }, []);

  const setMode = useCallback((next: RaceWorkflowMode) => {
    const resolved = resolveRaceWorkflowMode(next);
    setModeState(resolved);
    setLaunchRunId((n) => n + 1);
    if (resolved !== 'build_audit') {
      setContinuation(undefined);
      setContinuationRequestId(undefined);
    }
  }, []);

  const setSourcePlan = useCallback((next: string) => {
    setSourcePlanState(next);
  }, []);

  const resetFromPrefill = useCallback((prefill?: RaceLaunchPrefill | null) => {
    const nextMode = resolveRaceWorkflowMode(prefill?.mode);
    setModeState(nextMode);
    setLaunchRunId((n) => n + 1);
    setSourcePlanState(prefill?.sourcePlan ?? '');
    setCritiqueSourceMessageId(prefill?.critiqueSourceMessageId);
    setCloneFromBundleRef(prefill?.cloneFromBundleRef);
    setCloneHasTextBasis(Boolean(prefill?.cloneFromBundleRef && prefill?.cloneHasTextBasis));
    setInheritedAttachmentTurnIds(
      prefill?.inheritedAttachmentTurnIds !== undefined ? [...prefill.inheritedAttachmentTurnIds] : undefined,
    );
    setPromptDerived(Boolean(prefill?.promptDerived));
    setContinuation(nextMode === 'build_audit' ? prefill?.continuation : undefined);
    setContinuationRequestId(nextMode === 'build_audit' ? prefill?.continuationRequestId : undefined);
  }, []);

  const convergeDesignateStrategy = useCallback(
    (strategy: RaceAdoptStrategy | undefined): DesignateStrategyValidation => {
      if (participatesInPlanning && strategy && validDesignateStrategies.includes(strategy)) {
        return { status: 'valid', strategy };
      }
      return { status: 'needs-reselect' };
    },
    [participatesInPlanning, validDesignateStrategies],
  );

  const evaluateReadiness = useCallback(
    (params: {
      prompt: string;
      preJudgeMode: RacePreJudgeMode;
      designateStrategy?: RaceAdoptStrategy;
      checkedContextCount?: number;
      checkedUserCount?: number;
      auditGenericDefectOnly?: boolean;
      hostChanges?: { ready: boolean; hasChanges: boolean };
      hasCwd?: boolean;
    }): RaceLaunchReadinessResult => {
      const designateInvalid =
        participatesInPlanning &&
        preJudgeModeSpec(params.preJudgeMode).usesDesignateStrategy &&
        (!params.designateStrategy || !validDesignateStrategies.includes(params.designateStrategy));
      return evaluateRaceLaunchReadiness(mode, {
        prompt: params.prompt,
        sourcePlan: trimmedSourcePlan || undefined,
        checkedContextCount: params.checkedContextCount,
        ...(params.checkedUserCount !== undefined ? { checkedUserCount: params.checkedUserCount } : {}),
        ...(params.auditGenericDefectOnly ? { auditGenericDefectOnly: true } : {}),
        hasCloneBundle: Boolean(cloneFromBundleRef && cloneHasTextBasis),
        hostChanges: params.hostChanges,
        hasCwd: params.hasCwd,
        designateInvalid,
      });
    },
    [cloneFromBundleRef, cloneHasTextBasis, mode, participatesInPlanning, trimmedSourcePlan, validDesignateStrategies],
  );

  const canSubmit = useCallback(
    (params: {
      prompt: string;
      preJudgeMode: RacePreJudgeMode;
      designateStrategy?: RaceAdoptStrategy;
      checkedContextCount?: number;
      checkedUserCount?: number;
      auditGenericDefectOnly?: boolean;
      hostChanges?: { ready: boolean; hasChanges: boolean };
      hasCwd?: boolean;
      busy?: boolean;
    }): boolean => {
      if (params.busy) return false;
      return evaluateReadiness(params).canSubmit;
    },
    [evaluateReadiness],
  );

  const buildCreateExtras = useCallback(
    (extraOpts?: { auditGenericDefectOnly?: boolean }) => ({
      mode,
      ...(trimmedSourcePlan && spec.acceptsSourcePlan ? { sourcePlan: trimmedSourcePlan } : {}),
      ...(critiqueSourceMessageId ? { critiqueSourceMessageId } : {}),
      ...(cloneFromBundleRef ? { cloneFromBundleRef } : {}),
      ...(inheritedAttachmentTurnIds !== undefined ? { inheritedAttachmentTurnIds: [...inheritedAttachmentTurnIds] } : {}),
      ...(mode === 'build_audit' && continuation ? { continuation } : {}),
      ...(mode === 'build_audit' && continuationRequestId ? { continuationRequestId } : {}),
      ...(extraOpts?.auditGenericDefectOnly ? { auditGenericDefectOnly: true } : {}),
    }),
    [cloneFromBundleRef, continuation, continuationRequestId, critiqueSourceMessageId, inheritedAttachmentTurnIds, mode, spec.acceptsSourcePlan, trimmedSourcePlan],
  );

  return {
    modes: RACE_WORKFLOW_MODES,
    mode,
    spec,
    launchRunId,
    sourcePlan,
    hasSourcePlan,
    critiqueSourceMessageId,
    cloneFromBundleRef,
    cloneHasTextBasis,
    inheritedAttachmentTurnIds,
    promptDerived,
    continuation,
    continuationRequestId,
    participatesInPlanning,
    participatesInBuilding,
    participatesInAuditing,
    participatesInRepairing,
    showSourcePlanInput,
    requiresSourcePlan,
    showRacerCToggle: participatesInPlanning,
    showPreJudgeSection: participatesInPlanning,
    showAuditorSection: participatesInAuditing,
    showRepairBudgetSection: participatesInRepairing,
    visibleNonAuditorRoles,
    validDesignateStrategies,
    setMode,
    setSourcePlan,
    bumpLaunchRunId,
    resetFromPrefill,
    convergeDesignateStrategy,
    evaluateReadiness,
    canSubmit,
    buildCreateExtras,
  };
}
