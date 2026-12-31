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

import { AlertTriangle, Info, SlidersHorizontal, X } from 'lucide-react';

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
  type RaceStage,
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
import { resolveRaceSurfaceActions, resolveTuneDialogRolePhase, resolveTuneDialogRoles, type RaceViewRoleConfig } from '@shared/raceViewModel';
import { stripIpcError } from '@shared/ipcError';
import {
  availableDesignateStrategies,
  isRaceCwdConflictError,
  isRaceInvalidStateError,
  orderRolesForBatchSave,
  resolveBuilderSwapRollbackState,
  resolveRaceTuneSaveToast,
  resolveTuneStageAdvanceNotice,
  type BuilderHandoverMode,
  type TuneStageAdvanceNotice,
  type TuneStageLockKey,
} from '@shared/raceM3Ui';
import { raceRoleKey, raceStageKey, useT } from '../../i18n';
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

function isSameRoleCfg(d: RoleDraft, cfg: RaceViewRoleConfig<EngineId>): boolean {
  return (
    d.engine === cfg.engine &&
    d.modelId.trim() === (cfg.modelId ?? '') &&
    (d.effort || undefined) === (cfg.effort || undefined) &&
    (d.agentPreset || undefined) === (cfg.agentPreset || undefined)
  );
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
  const [stageNotice, setStageNotice] = useState<TuneStageAdvanceNotice | null>(null);
  const [frozenDoneRoles, setFrozenDoneRoles] = useState<TuneRole[] | null>(null);
  const openRef = useRef(open);
  openRef.current = open;
  const savingRef = useRef(false);
  const openCycleRef = useRef(0);
  const saveReqRef = useRef(0);
  const prevStageRef = useRef<RaceStage | null>(null);
  const prevRaceRolesRef = useRef<Partial<Record<RaceRole, RaceViewRoleConfig<EngineId>>>>({});
  const prevBindingsRef = useRef<Partial<Record<AuditorRole, { presetId: string }>> | undefined>(undefined);
  const prevPreJudgeStateRef = useRef<{ mode: RacePreJudgeMode; strategy: RaceAdoptStrategy | undefined }>({
    mode: 'off',
    strategy: undefined,
  });
  const prevCanEditPreJudgeRef = useRef(false);
  const prevCanEditRosterRef = useRef(false);
  const prevBuilderPresetEditableRef = useRef(false);
  const lockedPartsRef = useRef<TuneStageLockKey[]>([]);
  const lastOpenRolesRef = useRef<TuneRole[]>([]);
  const lastViewRef = useRef<{
    race: NonNullable<typeof race>;
    drafts: NonNullable<typeof drafts>;
    tuneRoles: TuneRole[];
    overall: boolean;
    singleRole: TuneRole | undefined;
    canEditPreJudge: boolean;
    builderPresetEditable: boolean;
    isReopenMode: boolean;
    isDoneLocked: boolean;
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
  const isReopenModeNow = Boolean(
    race && (tuneReopenRounds !== null || (surface?.stageBody.canReopen && focusRole === 'builder')),
  );
  const isDoneLockedNow = Boolean(race && frozenDoneRoles && race.stage === 'done' && !isReopenModeNow);
  const tuneRoles = isDoneLockedNow
    ? frozenDoneRoles!
    : canEditAuditorRoster
      ? [
          ...baseTuneRoles.filter((r) => !isAuditorRole(r)),
          ...auditorSlots.map((s) => s.role),
        ]
      : baseTuneRoles;
  if (open && race && race.stage !== 'done' && tuneRoles.length > 0) {
    lastOpenRolesRef.current = tuneRoles;
  }
  const canEditAuditorPersona = Boolean(
    race && (canEditAuditorRoster || tuneRoles.some(isAuditorRole)),
  );

  // 仅在弹窗开关、切换赛马、切换模式/聚焦角色时推进请求代次；stage 推进不作废同一场次正在收口的回执。
  useEffect(() => {
    saveReqRef.current += 1;
  }, [open, race?.id, overall, focusRole, tuneReopenRounds]);

  // 仅在打开/关闭、切换赛马、切换模式/聚焦角色时完整初始化草稿；stage 推进由下方增量收敛 effect 保留草稿。
  useEffect(() => {
    openCycleRef.current += 1;
    savingRef.current = false;
    setSaving(false);
    setConflictOpen(false);
    setStageNotice(null);
    setFrozenDoneRoles(null);
    lockedPartsRef.current = [];
    lastOpenRolesRef.current = [];
    if (!open || !race) {
      prevStageRef.current = null;
      return;
    }
    const initMode = race.preJudgeMode ?? 'off';
    const openSurface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
    const initCanEditPreJudge = Boolean(overall && openSurface.stageBody.canSetPreJudgeMode);
    const initCanEditRoster = Boolean(overall && openSurface.stageBody.canSetAuditorRoster);
    const initBuilderPresetEditable = !(race.roles.builder?.presetLocked || race.sessions.builder);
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
    // 总控可控赛中初审且 preJudge 未在 roles 列表内（如 preJudgeMode=off）时：
    // 若 race.roles.preJudge 已存在则优先保留原配置，仅在未单独配置时回落 judge 预填。
    const preJudgeFallbackCfg = race.roles.preJudge ?? race.roles.judge;
    if (initCanEditPreJudge && !next.preJudge && preJudgeFallbackCfg) {
      next.preJudge = {
        engine: preJudgeFallbackCfg.engine,
        modelId: preJudgeFallbackCfg.modelId ?? '',
        effort: preJudgeFallbackCfg.effort ?? '',
        agentPreset: preJudgeFallbackCfg.agentPreset,
      };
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
    const initStrategy =
      race.designateStrategy && validStrategies.includes(race.designateStrategy)
        ? race.designateStrategy
        : (validStrategies[0] ?? 'adoptA');
    setDesignateStrategy(initStrategy);
    setDesignateComment('');
    prevStageRef.current = race.stage;
    prevRaceRolesRef.current = race.roles;
    prevBindingsRef.current = race.auditRoleBindings;
    prevPreJudgeStateRef.current = { mode: initMode, strategy: race.designateStrategy };
    prevCanEditPreJudgeRef.current = initCanEditPreJudge;
    prevCanEditRosterRef.current = initCanEditRoster;
    prevBuilderPresetEditableRef.current = initBuilderPresetEditable;
    lastOpenRolesRef.current = roles;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, race?.id, overall, focusRole, tuneReopenRounds]);

  // 弹窗打开期间阶段推进或控件收紧：保留未保存角色草稿、仅同步未改角色、增量收敛新锁定项并给出顶部提示。
  // 阶段推进时推进 openCycle（让在途多角色保存停止后续过期写入），但不得清空正在进行的 saving 锁。
  useEffect(() => {
    if (!open || !race || !drafts) return;
    const prevStage = prevStageRef.current;
    if (prevStage === null) return;
    const stageChanged = prevStage !== race.stage;
    const builderPresetEditableNow = !(race.roles.builder?.presetLocked || race.sessions.builder);
    const preJudgeLockedNow = prevCanEditPreJudgeRef.current && !canEditPreJudge;
    const rosterLockedNow = prevCanEditRosterRef.current && !canEditAuditorRoster;
    const builderPresetLockedNow = prevBuilderPresetEditableRef.current && !builderPresetEditableNow;
    if (!stageChanged && !preJudgeLockedNow && !rosterLockedNow && !builderPresetLockedNow) return;

    if (stageChanged) {
      openCycleRef.current += 1;
    }

    const prevRoles = prevRaceRolesRef.current;
    const prevBindings = prevBindingsRef.current;
    const prevPreJudge = prevPreJudgeStateRef.current;
    const preJudgeWasDirty =
      prevCanEditPreJudgeRef.current &&
      (preJudgeMode !== prevPreJudge.mode ||
        (preJudgeMode === 'designate' &&
          (designateStrategy !== prevPreJudge.strategy || designateComment.trim().length > 0)));
    const prevExistingAuditors = AUDITOR_ROLES.filter((r) => Boolean(prevRoles[r]));
    const existingAuditors = AUDITOR_ROLES.filter((r) => Boolean(race.roles[r]));
    const hadRosterCountChange =
      prevCanEditRosterRef.current &&
      rosterDirty &&
      auditorSlots.map((s) => s.role).join(',') !== (prevExistingAuditors.length ? prevExistingAuditors : ['auditor']).join(',');
    const preJudgeVisible = preJudgeModeHasRole(preJudgeMode);
    const hadRoleDirty = Object.entries(drafts).some(([role, d]) => {
      if (!d) return false;
      const r = role as TuneRole;
      if (r === 'preJudge' && !preJudgeVisible) return false;
      const prevCfg = prevRoles[r] ?? (r === 'preJudge' ? prevRoles.judge : undefined);
      return prevCfg ? !isSameRoleCfg(d, prevCfg) : false;
    });
    const hadBindingDirty = auditorSlots.some((slot) => {
      const origPresetId = prevBindings?.[slot.role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
      return slot.presetId !== origPresetId;
    });
    const hadDirtyBeforeLock =
      hadRoleDirty || hadBindingDirty || preJudgeWasDirty || hadRosterCountChange || handoverMode === 'revert';

    const lockedKeysThisJump: TuneStageLockKey[] = [];
    const validStrategies = availableDesignateStrategies(
      Boolean(race.roles.racerC),
      race.eliminated,
      race.hasSourcePlan,
    );
    let nextPreJudgeMode = preJudgeMode;
    if (preJudgeLockedNow) {
      if (preJudgeWasDirty) lockedKeysThisJump.push('preJudge');
      nextPreJudgeMode = race.preJudgeMode ?? 'off';
      setPreJudgeMode(nextPreJudgeMode);
      setDesignateStrategy(
        race.designateStrategy && validStrategies.includes(race.designateStrategy)
          ? race.designateStrategy
          : (validStrategies[0] ?? 'adoptA'),
      );
      setDesignateComment('');
    } else if (!preJudgeWasDirty) {
      nextPreJudgeMode = race.preJudgeMode ?? 'off';
      setPreJudgeMode(nextPreJudgeMode);
      setDesignateStrategy(
        race.designateStrategy && validStrategies.includes(race.designateStrategy)
          ? race.designateStrategy
          : (validStrategies[0] ?? 'adoptA'),
      );
    }

    const nextDrafts: Partial<Record<TuneRole, RoleDraft>> = { ...drafts };
    for (const [role, curDraft] of Object.entries(drafts)) {
      if (!curDraft) continue;
      const r = role as TuneRole;
      const prevCfg = prevRoles[r] ?? (r === 'preJudge' ? prevRoles.judge : undefined);
      const latestCfg = race.roles[r] ?? (r === 'preJudge' ? race.roles.judge : undefined);
      if (prevCfg && latestCfg && isSameRoleCfg(curDraft, prevCfg)) {
        nextDrafts[r] = {
          engine: latestCfg.engine,
          modelId: latestCfg.modelId ?? '',
          effort: latestCfg.effort ?? '',
          agentPreset: latestCfg.agentPreset,
        };
      }
    }

    if (builderPresetLockedNow && nextDrafts.builder) {
      const nextBuilderPreset = race.roles.builder?.agentPreset;
      if ((nextDrafts.builder.agentPreset || undefined) !== (nextBuilderPreset || undefined)) {
        lockedKeysThisJump.push('builderPreset');
        nextDrafts.builder = { ...nextDrafts.builder, agentPreset: nextBuilderPreset };
      }
    }

    if (rosterLockedNow) {
      const targetAuditors: readonly AuditorRole[] = existingAuditors.length ? existingAuditors : ['auditor'];
      if (auditorSlots.map((s) => s.role).join(',') !== targetAuditors.join(',')) {
        lockedKeysThisJump.push('roster');
      }
      const nextSlots: AuditorSlotDraft[] = targetAuditors.map((r) => {
        const existingSlot = auditorSlots.find((s) => s.role === r);
        const cfg = race.roles[r] ?? race.roles.auditor ?? { engine: engineOrder[0] ?? 'codex', modelId: '', effort: '' };
        if (existingSlot) {
          return {
            ...existingSlot,
            engine: existingSlot.configDirty ? existingSlot.engine : cfg.engine,
            modelId: existingSlot.configDirty ? existingSlot.modelId : (cfg.modelId ?? ''),
            effort: existingSlot.configDirty ? existingSlot.effort : (cfg.effort ?? ''),
          };
        }
        return {
          role: r,
          presetId: race.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID,
          engine: cfg.engine,
          modelId: cfg.modelId ?? '',
          effort: cfg.effort ?? '',
          configDirty: false,
        };
      });
      setAuditorSlots(nextSlots);
      setRosterDirty(false);
      for (const r of AUDITOR_ROLES) {
        if (!targetAuditors.includes(r)) delete nextDrafts[r];
      }
      for (const s of nextSlots) {
        if (!nextDrafts[s.role]) {
          nextDrafts[s.role] = { engine: s.engine, modelId: s.modelId, effort: s.effort };
        }
      }
    } else if (!canEditAuditorRoster && stageChanged) {
      // 非名册可改态下同步未改审计者的职责绑定
      setAuditorSlots((prev) =>
        prev.map((slot) => {
          const prevPresetId = prevBindings?.[slot.role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
          const latestPresetId = race.auditRoleBindings?.[slot.role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
          if (slot.presetId !== prevPresetId) return slot;
          const cfg = race.roles[slot.role];
          return {
            ...slot,
            presetId: latestPresetId,
            ...(cfg && !slot.configDirty
              ? { engine: cfg.engine, modelId: cfg.modelId ?? '', effort: cfg.effort ?? '' }
              : {}),
          };
        }),
      );
    } else if (canEditAuditorRoster && !rosterDirty && stageChanged) {
      const targetAuditors = existingAuditors.length ? existingAuditors : (['auditor'] as const);
      setAuditorSlots(
        targetAuditors.map((r) => {
          const cfg = race.roles[r] ?? race.roles.auditor ?? { engine: engineOrder[0] ?? 'codex', modelId: '', effort: '' };
          return {
            role: r,
            presetId: race.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID,
            engine: cfg.engine,
            modelId: cfg.modelId ?? '',
            effort: cfg.effort ?? '',
            configDirty: false,
          };
        }),
      );
    }

    const nextSurface = resolveRaceSurfaceActions(race, { platform: 'desktop' });
    const nextRoles = resolveTuneDialogRoles(
      { ...race, preJudgeMode: nextPreJudgeMode, canReopen: nextSurface.stageBody.canReopen },
      overall,
      focusRole ?? undefined,
    );
    for (const r of nextRoles) {
      if (!nextDrafts[r]) {
        const cfg = race.roles[r] ?? (r === 'preJudge' ? race.roles.judge : undefined);
        if (cfg) {
          nextDrafts[r] = { engine: cfg.engine, modelId: cfg.modelId ?? '', effort: cfg.effort ?? '', agentPreset: cfg.agentPreset };
        }
      }
    }
    setDrafts(nextDrafts);

    for (const k of lockedKeysThisJump) {
      if (!lockedPartsRef.current.includes(k)) lockedPartsRef.current.push(k);
    }
    if (race.stage === 'done' && prevStage !== 'done' && !isReopenModeNow) {
      setFrozenDoneRoles(lastOpenRolesRef.current.length > 0 ? [...lastOpenRolesRef.current] : null);
    }

    if (stageChanged) {
      setStageNotice(
        resolveTuneStageAdvanceNotice({
          prevStage,
          nextStage: race.stage,
          hasDirtyDrafts: hadDirtyBeforeLock || lockedKeysThisJump.length > 0,
          lockedKeys: lockedPartsRef.current,
        }),
      );
    } else if (lockedKeysThisJump.length > 0) {
      setStageNotice({
        kind: 'locked',
        stage: race.stage,
        lockedKeys: [...lockedPartsRef.current],
      });
    }

    prevStageRef.current = race.stage;
    prevRaceRolesRef.current = race.roles;
    prevBindingsRef.current = race.auditRoleBindings;
    prevPreJudgeStateRef.current = { mode: race.preJudgeMode ?? 'off', strategy: race.designateStrategy };
    prevCanEditPreJudgeRef.current = canEditPreJudge;
    prevCanEditRosterRef.current = canEditAuditorRoster;
    prevBuilderPresetEditableRef.current = builderPresetEditableNow;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, race, overall, focusRole, tuneReopenRounds, canEditPreJudge, canEditAuditorRoster]);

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
      isDoneLocked: isDoneLockedNow,
      validStrategies: validStrategiesNow,
      swapRollback: swapRollbackNow,
      phaseMeta: phaseMetaNow,
      canSave:
        !isDoneLockedNow &&
        (dirtyNow || isReopenNow || preJudgeDirtyNow || revertBuilderNow || (canEditAuditorRoster && rosterDirty)),
    };
  }

  const view = lastViewRef.current;
  if (!view) return null;

  const viewRace = view.race;
  const viewDrafts = view.drafts;
  const isDoneLocked = view.isDoneLocked;
  const inputsDisabled = saving || isDoneLocked;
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
    if (savingRef.current || isDoneLocked) return;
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
    if (savingRef.current || isDoneLocked || !race || !canEditAuditorRoster) return;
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
    if (savingRef.current || isDoneLocked || !canEditAuditorPersona) return;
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
          {stageNotice && (() => {
            const stageLabel = t(raceStageKey(stageNotice.stage, Boolean(viewRace.roles.racerC)));
            const lockedSep = lang === 'en' ? ', ' : '、';
            const lockedText = stageNotice.lockedKeys
              .map((k) =>
                t(
                  k === 'preJudge'
                    ? 'raceTuneLockPart_preJudge'
                    : k === 'roster'
                      ? 'raceTuneLockPart_roster'
                      : 'raceTuneLockPart_builderPreset',
                ),
              )
              .join(lockedSep);
            const msg =
              stageNotice.kind === 'done'
                ? t('raceTuneStageAdvancedDone')
                : stageNotice.kind === 'done_readonly'
                  ? t('raceTuneStageAdvancedDoneReadonly')
                  : stageNotice.kind === 'locked'
                    ? t('raceTuneStageAdvancedLocked', { stage: stageLabel, locked: lockedText })
                    : t('raceTuneStageAdvancedPreserved', { stage: stageLabel });
            const Icon = stageNotice.kind === 'preserved' ? Info : AlertTriangle;
            return (
              <div
                data-testid="role-tune-stage-notice"
                role="status"
                className="mb-3 flex items-start gap-2 rounded-xl bg-warn/10 px-3 py-2 text-[11.5px] leading-relaxed text-warn"
              >
                <Icon size={13} className="mt-0.5 shrink-0" />
                <span>{msg}</span>
              </div>
            );
          })()}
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
                  disabled={inputsDisabled}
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
                      disabled={inputsDisabled}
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
                        disabled={inputsDisabled}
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
                        disabled={inputsDisabled}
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
                        disabled={inputsDisabled}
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
                                    disabled={inputsDisabled}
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
                        disabled={inputsDisabled}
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
            disabled={inputsDisabled}
            onModeChange={(next) => {
              if (!savingRef.current && !isDoneLocked) setHandoverMode(next);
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
