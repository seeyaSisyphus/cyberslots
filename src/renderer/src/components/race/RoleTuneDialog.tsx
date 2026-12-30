/**
 * RoleTuneDialog — 重试前按**当前环节**调整相关角色的引擎/模型/思考档。
 * 可调集合走共享真源 `tuneableRolesForStage`（双规划/交叉反驳→选手；裁判融合
 * →选手+裁判；执行→执行者；独立审计→审计；修复回环→执行者+审计）。
 * 保存后由编排器落盘：引擎/模型变更 → 该角色旧会话弃用（保留为普通会话），
 * 下次重跑阶段时以新配置重建；进行中仅改思考档不打断当前回合（支持热切的
 * 引擎下一次调用生效，其余下一回合生效）。
 * 选手需配合「↻ 重试当前阶段」或「↩ 重跑规划」；裁判/执行者/审计在对应环节
 * 进行中或已停摆时报错时，保存即自动按新配置重跑该步。
 */

import { SlidersHorizontal, X } from 'lucide-react';

import { BrandSpinner } from '../brand';
import { IconButton } from '../IconButton';
import DialogFrame from '../DialogFrame';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { EffortSwitchEffect } from '@shared/effortSwitchEffect';
import type { EngineId } from '@shared/types';
import {
  DEFAULT_REOPEN_ADD_ROUNDS,
  clampReopenRounds,
  type RaceAdoptStrategy,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceRoleConfig,
} from '@shared/race';
import {
  AUDITOR_ROLES,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  assignAuditPresetOrdinals,
  buildAuditRoleBinding,
  isAuditorRole,
  resolveEffectiveAuditRolePresets,
  type AuditorRole,
} from '@shared/raceAuditRoles';
import {
  buildAuditorRosterPayload,
  resizeAuditorSlots,
  type AuditorSlotDraft,
} from '@shared-ui/hooks/useRaceAuditorSelectionController';
import AuditRolePicker from './AuditRolePicker';
import { preJudgeModeHasRole } from '@shared/raceSpec';
import { resolveRaceSurfaceActions, resolveTuneDialogRolePhase, resolveTuneDialogRoles } from '@shared/raceViewModel';
import { stripIpcError } from '@shared/ipcError';
import {
  availableDesignateStrategies,
  isRaceCwdConflictError,
  isRaceInvalidStateError,
  orderRolesForBatchSave,
  resolveBuilderSwapRollbackState,
  resolveRaceTuneSaveToast,
  type BuilderHandoverMode,
} from '@shared/raceM3Ui';
import { raceRoleKey, useT } from '../../i18n';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';
import { useChatStore } from '../../store/chatStore';
import { useEngineOrder } from '../EngineIcon';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { useEngineRoleSelection } from '../../hooks/useEngineRoleSelection';
import { RaceRoleRows, type RaceRoleRowMeta, type RaceRoleRowValue } from './RaceRoleRows';
import {
  BuilderHandoverBar,
  CwdWriteConflictStrip,
  MidRacePreJudgeBar,
  ReopenRoundStepper,
} from './RaceM3Controls';

type TuneRole = RaceRole;

interface RoleDraft {
  engine: EngineId;
  modelId: string;
  effort: string;
  /** dsh agent preset：执行者会话创建前可改，创建后只读（随草稿原样回传，避免被整份替换抹掉）。 */
  agentPreset?: string;
}

export default function RoleTuneDialog(): JSX.Element | null {
  const t = useT();
  const open = useRaceStore((s) => s.tuneOpen);
  const overall = useRaceStore((s) => s.tuneOverall);
  const focusRole = useRaceStore((s) => s.tuneFocusRole);
  const tuneReopenRounds = useRaceStore((s) => s.tuneReopenRounds);
  const closeTune = useRaceStore((s) => s.closeTune);
  const updateRole = useRaceStore((s) => s.updateRole);
  const setAuditorRoster = useRaceStore((s) => s.setAuditorRoster);
  const reopen = useRaceStore((s) => s.reopen);
  const setPreJudgeModeAction = useRaceStore((s) => s.setPreJudgeMode);
  const race = useRaceStore((s) => (s.activeRaceId ? s.races[s.activeRaceId] : undefined));
  const availability = useChatStore((s) => s.engineAvailability);
  const lang = useChatStore((s) => s.settings?.language ?? 'zh');
  const rawAuditPresets = useChatStore((s) => s.settings?.race?.auditRolePresets);
  const effectiveAuditPresets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawAuditPresets, lang),
    [rawAuditPresets, lang],
  );
  const engineOrder = useEngineOrder();
  const [drafts, setDrafts] = useState<Partial<Record<TuneRole, RoleDraft>> | null>(null);
  const [auditorSlots, setAuditorSlots] = useState<AuditorSlotDraft[]>([]);
  const [rosterDirty, setRosterDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reopenRounds, setReopenRounds] = useState(DEFAULT_REOPEN_ADD_ROUNDS);
  const [handoverMode, setHandoverMode] = useState<BuilderHandoverMode>('keep');
  const [preJudgeMode, setPreJudgeMode] = useState<RacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RaceAdoptStrategy>('adoptA');
  const [designateComment, setDesignateComment] = useState('');
  const [conflictOpen, setConflictOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const savingRef = useRef(false);
  const openCycleRef = useRef(0);
  const saveReqRef = useRef(0);
  const lastViewRef = useRef<{
    race: NonNullable<typeof race>;
    drafts: NonNullable<typeof drafts>;
    tuneRoles: TuneRole[];
    overall: boolean;
    singleRole: TuneRole | undefined;
    canEditPreJudge: boolean;
    builderPresetEditable: boolean;
    isReopenMode: boolean;
    validStrategies: RaceAdoptStrategy[];
    swapRollback: ReturnType<typeof resolveBuilderSwapRollbackState>;
    phaseMeta: Partial<Record<TuneRole, RaceRoleRowMeta>>;
    canSave: boolean;
  } | null>(null);
  const watchedEngines = useMemo(
    () => (drafts ? Object.values(drafts).map((d) => d?.engine) : []),
    [drafts],
  );
  const { modelOptions, effectiveModelOptions, resolveTarget, applyConcreteRoleChange } = useEngineRoleSelection({
    enabled: open,
    engines: watchedEngines,
  });
  const surface = race ? resolveRaceSurfaceActions(race, { platform: 'desktop' }) : null;
  // 可调角色：走 `@shared/raceViewModel` 单一真源（overall 档随草稿 preJudgeMode 动态显隐 preJudge 行，未配时回落 judge）。
  const canEditPreJudge = Boolean(race && overall && surface?.stageBody.canSetPreJudgeMode);
  const canEditAuditorRoster = Boolean(race && overall && surface?.stageBody.canSetAuditorRoster);
  const baseTuneRoles = race
    ? resolveTuneDialogRoles(
        {
          ...race,
          ...(canEditPreJudge ? { preJudgeMode } : {}),
          canReopen: surface?.stageBody.canReopen,
        },
        overall,
        focusRole ?? undefined,
      )
    : [];
  const tuneRoles = canEditAuditorRoster
    ? [
        ...baseTuneRoles.filter((r) => !isAuditorRole(r)),
        ...auditorSlots.map((s) => s.role),
      ]
    : baseTuneRoles;
  const canEditAuditorPersona = Boolean(
    race && (canEditAuditorRoster || tuneRoles.some(isAuditorRole)),
  );

  // 仅在弹窗开关、切换赛马、切换模式/聚焦角色时推进请求代次；stage 推进不作废同一场次正在收口的回执。
  useEffect(() => {
    saveReqRef.current += 1;
  }, [open, race?.id, overall, focusRole, tuneReopenRounds]);

  // 打开时从当前赛马配置初始化草稿；每次打开/关闭/阶段切换都推进 openCycle 并复位保存态，防止旧回包干扰新上下文。
  useEffect(() => {
    openCycleRef.current += 1;
    savingRef.current = false;
    setSaving(false);
    setConflictOpen(false);
    if (!open || !race) return;
    const initMode = race.preJudgeMode ?? 'off';
    const openSurface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
    const roles = resolveTuneDialogRoles(
      { ...race, preJudgeMode: initMode, canReopen: openSurface.stageBody.canReopen },
      overall,
      focusRole ?? undefined,
    );
    const next: Partial<Record<TuneRole, RoleDraft>> = {};
    for (const r of roles) {
      const cfg = race.roles[r] ?? (r === 'preJudge' ? race.roles.judge : undefined);
      if (cfg) next[r] = { engine: cfg.engine, modelId: cfg.modelId ?? '', effort: cfg.effort ?? '', agentPreset: cfg.agentPreset };
    }
    // 总控可控赛中初审且开局未单独配置 preJudge 时，以 judge 配置预填草稿，便于立即切出建议/全自动后显露该行
    if (overall && resolveRaceSurfaceActions(race, { platform: 'desktop' }).stageBody.canSetPreJudgeMode && !next.preJudge && race.roles.judge) {
      const jc = race.roles.judge;
      next.preJudge = { engine: jc.engine, modelId: jc.modelId ?? '', effort: jc.effort ?? '', agentPreset: jc.agentPreset };
    }
    setDrafts(next);
    const existingAuditors = AUDITOR_ROLES.filter((r) => Boolean(race.roles[r]));
    const nextAudSlots: AuditorSlotDraft[] = (existingAuditors.length ? existingAuditors : (['auditor'] as const)).map((r) => {
      const cfg = race.roles[r] ?? race.roles.auditor ?? { engine: engineOrder[0] ?? 'codex', modelId: '', effort: '' };
      return {
        role: r,
        presetId: race.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID,
        engine: cfg.engine,
        modelId: cfg.modelId ?? '',
        effort: cfg.effort ?? '',
        configDirty: false,
      };
    });
    setAuditorSlots(nextAudSlots);
    setRosterDirty(false);
    setReopenRounds(clampReopenRounds(tuneReopenRounds ?? DEFAULT_REOPEN_ADD_ROUNDS));
    setHandoverMode('keep');
    setConflictOpen(false);
    setPreJudgeMode(initMode);
    const validStrategies = availableDesignateStrategies(
      Boolean(race.roles.racerC),
      race.eliminated,
      race.hasSourcePlan,
    );
    setDesignateStrategy(
      race.designateStrategy && validStrategies.includes(race.designateStrategy)
        ? race.designateStrategy
        : (validStrategies[0] ?? 'adoptA'),
    );
    setDesignateComment('');
    // deps 含 race.stage：编辑中阶段推进（如 building→auditing）会按新环节
    // 重初始化草稿 —— 有意取舍（新环节该列的角色已变，旧草稿多半不再适用），
    // 窗口窄且可接受。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, race?.id, race?.stage, overall, focusRole, tuneReopenRounds]);

  const isOpen = open && !!race && !!drafts;
  const singleRole = tuneRoles.length === 1 ? tuneRoles[0] : undefined;

  if (race && drafts) {
    const builderPresetEditableNow = !(race.roles.builder?.presetLocked || race.sessions.builder);
    const isRoleDirtyNow = (role: TuneRole): boolean => {
      const d = drafts[role];
      const cfg = race.roles[role] ?? (role === 'preJudge' ? race.roles.judge : undefined);
      const bindingDirty =
        isAuditorRole(role) &&
        !canEditAuditorRoster &&
        (() => {
          const slot = auditorSlots.find((s) => s.role === role);
          const origPresetId = race.auditRoleBindings?.[role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
          return Boolean(slot && slot.presetId !== origPresetId);
        })();
      return (
        bindingDirty ||
        (!!d &&
          !!cfg &&
          (d.engine !== cfg.engine ||
            d.modelId.trim() !== (cfg.modelId ?? '') ||
            (d.effort || undefined) !== (cfg.effort || undefined) ||
            (d.agentPreset || undefined) !== (cfg.agentPreset || undefined)))
      );
    };
    const dirtyNow = tuneRoles.some(isRoleDirtyNow);
    const isReopenNow = Boolean(tuneReopenRounds !== null || (surface?.stageBody.canReopen && focusRole === 'builder'));
    const validStrategiesNow = availableDesignateStrategies(
      Boolean(race.roles.racerC),
      race.eliminated,
      race.hasSourcePlan,
    );
    const swapRollbackNow = resolveBuilderSwapRollbackState(
      {
        stage: race.stage,
        roles: race.roles,
        sessions: race.sessions,
        roleViews: race.roleViews,
        surfaceCanReopen: Boolean(surface?.stageBody.canReopen),
      },
      tuneRoles,
      drafts.builder,
    );
    const revertBuilderNow = Boolean(swapRollbackNow.visible && swapRollbackNow.canRollback && handoverMode === 'revert');
    const preJudgeDirtyNow =
      canEditPreJudge &&
      (preJudgeMode !== (race.preJudgeMode ?? 'off') ||
        (preJudgeMode === 'designate' &&
          (designateStrategy !== race.designateStrategy || designateComment.trim().length > 0)));
    const phaseMetaNow: Partial<Record<TuneRole, RaceRoleRowMeta>> = {};
    if (overall) for (const r of tuneRoles) phaseMetaNow[r] = { phase: resolveTuneDialogRolePhase(race, r) };
    lastViewRef.current = {
      race,
      drafts,
      tuneRoles,
      overall,
      singleRole,
      canEditPreJudge,
      builderPresetEditable: builderPresetEditableNow,
      isReopenMode: isReopenNow,
      validStrategies: validStrategiesNow,
      swapRollback: swapRollbackNow,
      phaseMeta: phaseMetaNow,
      canSave: dirtyNow || isReopenNow || preJudgeDirtyNow || revertBuilderNow || (canEditAuditorRoster && rosterDirty),
    };
  }

  const view = lastViewRef.current;
  if (!view) return null;

  const viewRace = view.race;
  const viewDrafts = view.drafts;
  const builderPresetEditable = view.builderPresetEditable;
  const isRoleDirty = (role: TuneRole): boolean => {
    const d = viewDrafts[role];
    const cfg = viewRace.roles[role] ?? (role === 'preJudge' ? viewRace.roles.judge : undefined);
    const bindingDirty =
      isAuditorRole(role) &&
      !canEditAuditorRoster &&
      (() => {
        const slot = auditorSlots.find((s) => s.role === role);
        const origPresetId = viewRace.auditRoleBindings?.[role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
        return Boolean(slot && slot.presetId !== origPresetId);
      })();
    return (
      bindingDirty ||
      (!!d &&
        !!cfg &&
        (d.engine !== cfg.engine ||
          d.modelId.trim() !== (cfg.modelId ?? '') ||
          (d.effort || undefined) !== (cfg.effort || undefined) ||
          (d.agentPreset || undefined) !== (cfg.agentPreset || undefined)))
    );
  };
  const dirty = view.tuneRoles.some(isRoleDirty);
  const isReopenMode = view.isReopenMode;
  const validStrategies = view.validStrategies;
  const swapRollback = view.swapRollback;
  const revertBuilderChanges = Boolean(swapRollback.visible && swapRollback.canRollback && handoverMode === 'revert');
  const preJudgeDirty =
    view.canEditPreJudge &&
    (preJudgeMode !== (viewRace.preJudgeMode ?? 'off') ||
      (preJudgeMode === 'designate' &&
        (designateStrategy !== viewRace.designateStrategy || designateComment.trim().length > 0)));
  const phaseMeta = view.phaseMeta;
  const canSave = view.canSave;

  const onRowChange = (role: TuneRole, p: Partial<RaceRoleRowValue>): void => {
    if (savingRef.current) return;
    const baseDraft = drafts?.[role] ?? (auditorSlots.find((s) => s.role === role) ? {
      engine: auditorSlots.find((s) => s.role === role)!.engine,
      modelId: auditorSlots.find((s) => s.role === role)!.modelId,
      effort: auditorSlots.find((s) => s.role === role)!.effort,
    } : undefined);
    if (!baseDraft) return;
    const nextDraft = applyConcreteRoleChange(role, baseDraft, p, {
      editablePreset: builderPresetEditable,
      preserveLockedPreset: true,
    });
    setDrafts((prev) => ({ ...(prev ?? {}), [role]: nextDraft }));
    if (isAuditorRole(role) && canEditAuditorRoster) {
      setAuditorSlots((prev) =>
        prev.map((s) =>
          s.role === role
            ? { ...s, engine: nextDraft.engine, modelId: nextDraft.modelId, effort: nextDraft.effort, configDirty: true }
            : s,
        ),
      );
      setRosterDirty(true);
    }
  };

  const handleRosterCountChange = (nextCount: 1 | 2 | 3): void => {
    if (savingRef.current || !race || !canEditAuditorRoster) return;
    const fallbackCfg = race.roles.auditor ?? { engine: engineOrder[0] ?? 'codex', modelId: '', effort: '' };
    const nextSlots = resizeAuditorSlots({
      current: auditorSlots,
      nextCount,
      presets: effectiveAuditPresets,
      fallback: { engine: fallbackCfg.engine, modelId: fallbackCfg.modelId ?? '', effort: fallbackCfg.effort },
      engineOrder,
      availability,
      allowDuplicates: true,
    });
    setAuditorSlots(nextSlots);
    setDrafts((prev) => {
      const next = { ...(prev ?? {}) };
      for (const s of nextSlots) {
        if (!next[s.role]) next[s.role] = { engine: s.engine, modelId: s.modelId, effort: s.effort };
      }
      return next;
    });
    setRosterDirty(true);
  };

  const handleRosterPresetChange = (role: AuditorRole, presetId: string): void => {
    if (savingRef.current || !canEditAuditorPersona) return;
    const preset = effectiveAuditPresets.find((p) => p.id === presetId);
    setAuditorSlots((prev) =>
      prev.map((s) => {
        if (s.role !== role) return s;
        if (s.configDirty || !preset?.defaultEngine) return { ...s, presetId };
        return {
          ...s,
          presetId,
          engine: preset.defaultEngine,
          modelId: preset.defaultModelId ?? '',
          effort: preset.defaultEffort ?? '',
        };
      }),
    );
    if (preset?.defaultEngine) {
      setDrafts((prev) => {
        const slot = auditorSlots.find((s) => s.role === role);
        if (!slot || slot.configDirty) return prev;
        return {
          ...(prev ?? {}),
          [role]: {
            engine: preset.defaultEngine!,
            modelId: preset.defaultModelId ?? '',
            effort: preset.defaultEffort ?? '',
          },
        };
      });
    }
    setRosterDirty(true);
  };

  const requestClose = (): void => {
    if (savingRef.current || saving) return;
    closeTune();
  };

  const save = async (forceConcurrentWrite = false): Promise<void> => {
    if (savingRef.current || saving || !canSave || !race || !drafts) return;
    const cycle = openCycleRef.current;
    const reqId = ++saveReqRef.current;
    const targetRaceId = race.id;
    const snapshotRace = race;
    const snapshotStage = race.stage;
    const snapshotRoles = tuneRoles;
    const snapshotDrafts = drafts;
    const isSameRaceOpen = (): boolean =>
      openRef.current &&
      saveReqRef.current === reqId &&
      useRaceStore.getState().activeRaceId === targetRaceId;
    const isCurrent = (): boolean => isSameRaceOpen() && openCycleRef.current === cycle;
    savingRef.current = true;
    setSaving(true);
    try {
      if (isReopenMode) {
        const bd = snapshotDrafts.builder;
        const builderCfg = bd
          ? {
              engine: bd.engine,
              modelId: bd.modelId.trim(),
              effort: bd.effort || undefined,
              ...(bd.agentPreset && engineSupportsAgentPreset(bd.engine) ? { agentPreset: bd.agentPreset } : {}),
            }
          : undefined;
        await reopen(targetRaceId, {
          addRounds: reopenRounds,
          ...(dirty && builderCfg ? { builderConfig: builderCfg } : {}),
          ...(revertBuilderChanges ? { revertBuilderChanges: true } : {}),
          ...(forceConcurrentWrite ? { forceConcurrentWrite: true } : {}),
        });
        if (!isSameRaceOpen()) return;
        setConflictOpen(false);
        showToast({ message: t('raceTuneSaved'), kind: 'success' });
        closeTune();
        return;
      }
      const saveChangedRoles = async (
        skipPreJudge: boolean,
        skipAuditors: boolean,
      ): Promise<{
        effortEffects: Partial<Record<RaceRole, EffortSwitchEffect>>;
        effortRerunRoles: RaceRole[];
        effortPendingStartRoles: RaceRole[];
        completedRoles: Set<RaceRole>;
      }> => {
        const effortEffects: Partial<Record<RaceRole, EffortSwitchEffect>> = {};
        const effortRerunRoles: RaceRole[] = [];
        const effortPendingStartRoles: RaceRole[] = [];
        const completedRoles = new Set<RaceRole>();
        const targetRoles = snapshotRoles.filter((role) => {
          if (skipPreJudge && role === 'preJudge') return false;
          if (skipAuditors && isAuditorRole(role)) return false;
          const forceBuilderRevert = role === 'builder' && revertBuilderChanges;
          return (isRoleDirty(role) || forceBuilderRevert) && Boolean(snapshotDrafts[role]);
        });
        const plan = orderRolesForBatchSave(targetRoles, { stage: snapshotStage, revertBuilderChanges });
        const ordinals = assignAuditPresetOrdinals(auditorSlots.map((s) => s.presetId));
        for (const step of plan) {
          if (!isCurrent()) break;
          const d = snapshotDrafts[step.role];
          if (!d) continue;
          let auditRoleBinding: import('@shared/raceAuditRoles').RaceAuditRoleBinding | undefined;
          if (isAuditorRole(step.role)) {
            const slotIdx = auditorSlots.findIndex((s) => s.role === step.role);
            const slot = slotIdx >= 0 ? auditorSlots[slotIdx] : undefined;
            const origPresetId = snapshotRace.auditRoleBindings?.[step.role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
            if (slot && slot.presetId !== origPresetId) {
              auditRoleBinding = buildAuditRoleBinding(slot.presetId, rawAuditPresets, lang, ordinals[slotIdx]);
            }
          }
          const result = await updateRole(
            step.role,
            {
              engine: d.engine,
              modelId: d.modelId.trim(),
              effort: d.effort || undefined,
              // 仅执行者带 preset；其他角色由主进程硬编码 standard，不必外发。
              // 仅在当前引擎支持 preset 时外发；换到非 dsh 后旧值由主进程原样保留（不参与路由）。
              ...(step.role === 'builder' && d.agentPreset && engineSupportsAgentPreset(d.engine)
                ? { agentPreset: d.agentPreset }
                : {}),
            },
            {
              ...(step.opts ?? {}),
              ...(auditRoleBinding ? { auditRoleBinding } : {}),
            },
            targetRaceId,
          );
          completedRoles.add(step.role);
          if (result?.effortEffect) effortEffects[step.role] = result.effortEffect;
          if (result?.effortRerun) effortRerunRoles.push(step.role);
          if (result?.effortPendingStart) effortPendingStartRoles.push(step.role);
          if (!isCurrent()) break;
        }
        return { effortEffects, effortRerunRoles, effortPendingStartRoles, completedRoles };
      };
      const rosterChanged = canEditAuditorRoster && rosterDirty && auditorSlots.length > 0;
      // 必须在发 IPC 前捕获变更快照：后端提交 effort 变更后会立刻推送 race.sync 刷新 race.roles。
      const savedChanges = snapshotRoles
        .filter((role) => isRoleDirty(role) && Boolean(snapshotDrafts[role]))
        .map((role) => {
          const d = snapshotDrafts[role]!;
          const bindingChanged = isAuditorRole(role)
            ? (() => {
                const slot = auditorSlots.find((s) => s.role === role);
                const origPresetId = snapshotRace.auditRoleBindings?.[role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
                return Boolean(slot && slot.presetId !== origPresetId);
              })()
            : false;
          return {
            role,
            prev: snapshotRace.roles[role] ?? (role === 'preJudge' ? snapshotRace.roles.judge : undefined),
            next: {
              engine: d.engine,
              modelId: d.modelId.trim(),
              effort: d.effort || undefined,
              ...(role === 'builder' ? { agentPreset: d.agentPreset || undefined } : {}),
            },
            bindingChanged,
          };
        });
      let preJudgeCompleted = false;
      let rosterCompleted = false;
      if (preJudgeDirty) {
        const pjDraft = snapshotDrafts.preJudge;
        const preJudgeConfig: RaceRoleConfig | undefined =
          preJudgeModeHasRole(preJudgeMode) && pjDraft
            ? {
                engine: pjDraft.engine,
                modelId: pjDraft.modelId.trim(),
                ...(pjDraft.effort ? { effort: pjDraft.effort } : {}),
              }
            : undefined;
        await setPreJudgeModeAction(targetRaceId, {
          mode: preJudgeMode,
          ...(preJudgeMode === 'designate'
            ? {
                designateStrategy,
                ...(designateComment.trim() ? { designateComment: designateComment.trim() } : {}),
              }
            : {}),
          ...(preJudgeConfig ? { preJudgeConfig } : {}),
        });
        preJudgeCompleted = true;
      }
      if (rosterChanged && isCurrent()) {
        const payload = buildAuditorRosterPayload(
          auditorSlots.map((slot) => {
            const d = snapshotDrafts[slot.role];
            return d ? { ...slot, engine: d.engine, modelId: d.modelId, effort: d.effort } : slot;
          }),
          rawAuditPresets,
          lang,
        );
        await setAuditorRoster(payload, targetRaceId);
        rosterCompleted = true;
      }
      const roleResult = isCurrent()
        ? await saveChangedRoles(preJudgeDirty, rosterChanged)
        : {
            effortEffects: {} as Partial<Record<RaceRole, EffortSwitchEffect>>,
            effortRerunRoles: [] as RaceRole[],
            effortPendingStartRoles: [] as RaceRole[],
            completedRoles: new Set<RaceRole>(),
          };
      if (!isSameRaceOpen()) return;
      const effectiveChanges = savedChanges.filter(
        (c) =>
          (preJudgeCompleted && c.role === 'preJudge') ||
          (rosterCompleted && isAuditorRole(c.role)) ||
          roleResult.completedRoles.has(c.role),
      );
      if (preJudgeCompleted || rosterCompleted || roleResult.completedRoles.size > 0) {
        const saveToastKind = resolveRaceTuneSaveToast(snapshotRace, effectiveChanges, {
          preJudgeDirty: preJudgeCompleted,
          rosterChanged: rosterCompleted,
          revertBuilderChanges,
          effortEffects: roleResult.effortEffects,
          effortRerunRoles: roleResult.effortRerunRoles,
          effortPendingStartRoles: roleResult.effortPendingStartRoles,
        });
        showToast({
          message: t(
            saveToastKind === 'saved_effort_hot'
              ? 'raceTuneSavedEffortHot'
              : saveToastKind === 'saved_effort_hot_partial'
                ? 'raceTuneSavedEffortHotPartial'
                : saveToastKind === 'saved_effort_next_turn'
                  ? 'raceTuneSavedEffortNextTurn'
                  : 'raceTuneSaved',
          ),
          kind: 'success',
          ...(saveToastKind !== 'saved' ? { duration: 4000 } : {}),
        });
      }
      closeTune();
    } catch (err) {
      if (!isSameRaceOpen()) return;
      if (isRaceCwdConflictError(err)) {
        setConflictOpen(true);
      } else if (isRaceInvalidStateError(err)) {
        showToast({ message: t(isReopenMode ? 'raceReopenError' : 'raceTuneSaveFailed'), kind: 'error' });
      } else {
        const cleaned = stripIpcError(err);
        showToast({ message: cleaned || t(isReopenMode ? 'raceReopenError' : 'raceTuneSaveFailed'), kind: 'error' });
      }
    } finally {
      if (isSameRaceOpen()) {
        savingRef.current = false;
        setSaving(false);
      }
    }
  };

  return (
    /* 编辑类弹窗：点击空白处不关闭（防误触丢失未保存的调校草稿） */
    <DialogFrame
      open={isOpen}
      onClose={requestClose}
      mode="window"
      z="z-50"
      source="race.roleTune"
      ariaLabel={t('raceTuneDialogTitle')}
      className="flex max-h-[86vh] w-[min(640px,94vw)] flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl"
    >
        <div className="mb-4 flex shrink-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <SlidersHorizontal size={15} className="shrink-0 text-ink-soft" />
            <span className="shrink-0 text-sm font-semibold leading-5">{t('raceTuneDialogTitle')}</span>
            {view.overall && (
              <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-bg-panel px-2 text-[10.5px] font-medium leading-4 text-ink-faint">
                {t('raceTuneOverallBadge')}
              </span>
            )}
            {view.singleRole && (
              <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-bg-panel px-2.5 text-[11.5px] font-medium leading-4 text-ink-soft">
                {t(raceRoleKey(view.singleRole))}
              </span>
            )}
          </div>
          <IconButton
            bare
            label={t('close')}
            disabled={saving}
            onClick={requestClose}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95 disabled:opacity-40"
          >
            <X size={16} />
          </IconButton>
        </div>

        <div data-testid="role-tune-dialog-body" className="min-h-0 flex-1 overflow-y-auto pr-1">
          {(() => {
            const plannerRoles = view.tuneRoles.filter(
              (r) => r === 'racerA' || r === 'racerB' || r === 'racerC',
            );
            const hasPreJudgeRole = view.tuneRoles.includes('preJudge');
            const hasJudgeRole = view.tuneRoles.includes('judge');
            const buildAuditRoles = view.tuneRoles.filter((r) => r === 'builder' || isAuditorRole(r));
            const showPlanGroup = plannerRoles.length > 0;
            const showJudgeGroup = view.canEditPreJudge || hasPreJudgeRole || hasJudgeRole;
            const showBuildAuditGroup = canEditAuditorRoster || buildAuditRoles.length > 0;
            const groupCount = Number(showPlanGroup) + Number(showJudgeGroup) + Number(showBuildAuditGroup);
            if (groupCount === 0) return null;
            const showStageHeaders = view.overall || groupCount > 1;
            const auditorOrdinals = assignAuditPresetOrdinals(auditorSlots.map((s) => s.presetId));
            const auditorRoleInlines: Partial<Record<RaceRole, JSX.Element>> = {};
            auditorSlots.forEach((slot, idx) => {
              if (!view.tuneRoles.includes(slot.role)) return;
              const slotAria =
                auditorSlots.length === 1 ? t('raceRoleAuditor') : t('raceAuditorSlotTitle', { n: idx + 1 });
              const presetName =
                effectiveAuditPresets.find((p) => p.id === slot.presetId)?.name ?? slot.presetId;
              const ord = auditorOrdinals[idx];
              auditorRoleInlines[slot.role] = (
                <AuditRolePicker
                  inlineRole
                  disabled={saving}
                  displayName={ord ? `${presetName} #${ord}` : presetName}
                  value={slot.presetId}
                  presets={effectiveAuditPresets}
                  ariaLabel={slotAria}
                  onChange={(pid) => handleRosterPresetChange(slot.role, pid)}
                />
              );
            });
            return (
              <div className="rounded-2xl bg-bg-panel/45 px-4 py-3">
                {showPlanGroup && (
                  <section>
                    {showStageHeaders && (
                      <div className="mb-1.5 px-1.5 text-[11px] font-semibold tracking-wide text-ink-faint">
                        {t('raceStagePlanGroup')}
                      </div>
                    )}
                    <RaceRoleRows
                      variant="spec"
                      disabled={saving}
                      roles={plannerRoles}
                      values={viewDrafts}
                      modelOptions={modelOptions}
                      effectiveModelOptions={effectiveModelOptions}
                      resolveTarget={resolveTarget}
                      engineOrder={engineOrder}
                      availability={availability}
                      meta={phaseMeta}
                      rowDataAttr="data-tune-role"
                      onChange={onRowChange}
                    />
                  </section>
                )}

                {showJudgeGroup && (
                  <section className={showPlanGroup ? 'mt-3 border-t border-line/50 pt-3' : ''}>
                    {showStageHeaders && (
                      <div className="mb-1.5 px-1.5 text-[11px] font-semibold tracking-wide text-ink-faint">
                        {t('raceStageJudgeGroup')}
                      </div>
                    )}
                    {view.canEditPreJudge && (
                      <MidRacePreJudgeBar
                        embedded
                        disabled={saving}
                        mode={preJudgeMode}
                        designateStrategy={designateStrategy}
                        designateComment={designateComment}
                        hasRacerC={Boolean(viewRace.roles.racerC)}
                        hasSourcePlan={viewRace.hasSourcePlan}
                        eliminated={viewRace.eliminated}
                        onModeChange={(nextMode) => {
                          if (savingRef.current) return;
                          setPreJudgeMode(nextMode);
                          if (nextMode === 'designate' && !validStrategies.includes(designateStrategy)) {
                            setDesignateStrategy(validStrategies[0] ?? 'adoptA');
                          }
                        }}
                        onStrategyChange={(next) => {
                          if (!savingRef.current) setDesignateStrategy(next);
                        }}
                        onCommentChange={(next) => {
                          if (!savingRef.current) setDesignateComment(next);
                        }}
                      />
                    )}
                    {hasPreJudgeRole && (
                      <RaceRoleRows
                        variant="spec"
                        disabled={saving}
                        roles={['preJudge']}
                        values={viewDrafts}
                        modelOptions={modelOptions}
                        effectiveModelOptions={effectiveModelOptions}
                        resolveTarget={resolveTarget}
                        engineOrder={engineOrder}
                        availability={availability}
                        meta={phaseMeta}
                        rowDataAttr="data-tune-role"
                        onChange={onRowChange}
                      />
                    )}
                    {hasJudgeRole && (
                      <RaceRoleRows
                        variant="spec"
                        disabled={saving}
                        roles={['judge']}
                        values={viewDrafts}
                        modelOptions={modelOptions}
                        effectiveModelOptions={effectiveModelOptions}
                        resolveTarget={resolveTarget}
                        engineOrder={engineOrder}
                        availability={availability}
                        meta={phaseMeta}
                        rowDataAttr="data-tune-role"
                        onChange={onRowChange}
                      />
                    )}
                  </section>
                )}

                {showBuildAuditGroup && (
                  <section className={showPlanGroup || showJudgeGroup ? 'mt-3 border-t border-line/50 pt-3' : ''}>
                    {(showStageHeaders || canEditAuditorRoster) && (
                      <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5">
                        <span className="text-[11px] font-semibold tracking-wide text-ink-faint">
                          {showStageHeaders ? t('raceStageBuildAuditGroup') : ''}
                        </span>
                        {canEditAuditorRoster && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <span className="text-[11px] text-ink-faint">{t('raceAuditorGroupShort')}</span>
                            <div
                              role="radiogroup"
                              aria-label={t('raceAuditorCountLabel')}
                              data-surface-role="segmented"
                              className="seg-track inline-flex items-center gap-0.5 rounded-[8px] border border-line/60 p-0.5"
                            >
                              {([1, 2, 3] as const).map((n) => {
                                const active = auditorSlots.length === n;
                                return (
                                  <button
                                    key={n}
                                    type="button"
                                    disabled={saving}
                                    role="radio"
                                    aria-checked={active}
                                    data-active={active}
                                    data-tune-auditor-count={n}
                                    onClick={() => handleRosterCountChange(n)}
                                    className={`min-w-[22px] rounded-[5.5px] px-1.5 py-0.5 text-[11px] tabular-nums transition disabled:cursor-not-allowed disabled:opacity-45 ${
                                      active ? 'seg-pill font-semibold text-ink' : 'text-ink-soft hover:text-ink'
                                    }`}
                                  >
                                    {t('raceAuditorCountOption', { n })}
                                  </button>
                                );
                              })}
                            </div>
                          </div>
                        )}
                      </div>
                    )}
                    {buildAuditRoles.length > 0 && (
                      <RaceRoleRows
                        variant="spec"
                        disabled={saving}
                        roles={buildAuditRoles}
                        values={viewDrafts}
                        modelOptions={modelOptions}
                        effectiveModelOptions={effectiveModelOptions}
                        resolveTarget={resolveTarget}
                        engineOrder={engineOrder}
                        availability={availability}
                        builderPresetEditable={builderPresetEditable}
                        meta={phaseMeta}
                        roleInline={canEditAuditorPersona ? auditorRoleInlines : undefined}
                        rowDataAttr="data-tune-role"
                        onChange={onRowChange}
                      />
                    )}
                  </section>
                )}
              </div>
            );
          })()}

          <BuilderHandoverBar
            state={swapRollback}
            mode={handoverMode}
            disabled={saving}
            onModeChange={(next) => {
              if (!savingRef.current) setHandoverMode(next);
            }}
          />

          {isReopenMode && (
            <div className="mt-3 flex items-center justify-between rounded-xl bg-bg-panel/45 px-3.5 py-2 text-[12px]">
              <span className="text-ink-soft">{t('raceReopenStepperLabel')}</span>
              <ReopenRoundStepper rounds={reopenRounds} onChange={setReopenRounds} disabled={saving} />
            </div>
          )}

          {conflictOpen && (
            <CwdWriteConflictStrip
              busy={saving}
              onWait={() => setConflictOpen(false)}
              onProceed={() => void save(true)}
            />
          )}

          <p className="mt-3 px-1 text-[11.5px] leading-relaxed text-ink-faint">
            {t(isReopenMode ? 'raceReopenTitle' : view.overall ? 'raceTuneDialogHintOverall' : 'raceTuneDialogHint')}
          </p>
        </div>

        <div className="mt-4 flex shrink-0 justify-end gap-2">
          <button
            type="button"
            disabled={saving}
            onClick={requestClose}
            className="rounded-xl px-4 py-2 text-[12.5px] text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-95 disabled:opacity-40"
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            onClick={() => void save(false)}
            disabled={saving || !canSave}
            className={`flex items-center gap-1.5 rounded-xl px-5 py-2 text-[12.5px] font-semibold transition active:scale-95 ${
              canSave ? 'bg-accent text-white shadow-sm hover:opacity-90' : 'bg-bg-panel text-ink-faint cursor-default'
            }`}
          >
            {saving && <BrandSpinner size={12} color="#fff" />}
            {saving ? t('raceSaving') : isReopenMode ? t('raceReopenResumeBtn', { n: reopenRounds }) : t('raceSaveConfig')}
          </button>
        </div>
    </DialogFrame>
  );
}
