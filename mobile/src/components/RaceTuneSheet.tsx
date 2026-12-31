/**
 * RaceTuneSheet — 手机端按**当前环节**调整相关角色（与桌面 RoleTuneDialog 同语义）：
 *  - 可调集合走共享真源 `tuneableRolesForStage`（双规划/交叉反驳→选手；裁判融合
 *    →选手+裁判；执行→执行者；独立审计→审计；修复回环→执行者+审计），逐角色编辑
 *    引擎/模型/思考深度草稿；
 *  - 保存时仅对发生变更的角色走 race.updateRole：引擎/模型变更由编排器弃用旧会话
 *    并作废该选手当前阶段产物，阶段链停摆（错误态）时保存即自动重跑；裁判/执行者/
 *    审计在对应环节进行中保存即按新配置自动重跑该步；进行中仅改思考档不打断
 *    当前回合（支持热切的引擎下一次调用生效，其余下一回合生效）。
 *  - 编辑类抽屉：遮罩点击不关闭（防误触丢失草稿），仅 ✕ / 系统返回关闭。
 * 无草稿：每次打开都从当前赛马配置重新初始化，关闭即丢弃。
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Info, X } from 'lucide-react';

import { useI18nStore, useT } from '../i18n';
import type { EffortSwitchEffect } from '@shared/effortSwitchEffect';
import {
  DEFAULT_REOPEN_ADD_ROUNDS,
  clampReopenRounds,
  type RaceAdoptStrategy,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceStage,
} from '@shared/race';
import {
  AUDITOR_ROLES,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  assignAuditPresetOrdinals,
  buildAuditRoleBinding,
  isAuditorRole,
  resolveEffectiveAuditRolePresets,
  sanitizeAuditorPresetIds,
  type AuditorRole,
} from '@shared/raceAuditRoles';
import {
  buildAuditorRosterPayload,
  useRaceAuditorSelectionController,
} from '@shared-ui/hooks/useRaceAuditorSelectionController';
import { preJudgeModeHasRole } from '@shared/raceSpec';
import {
  resolveRaceSurfaceActions,
  resolveTuneDialogRolePhase,
  resolveTuneDialogRoles,
  type RaceViewModel,
  type RaceViewRoleConfig,
} from '@shared/raceViewModel';
import {
  availableDesignateStrategies,
  orderRolesForBatchSave,
  resolveBuilderSwapRollbackState,
  resolveRaceTuneSaveToast,
  resolveTuneStageAdvanceNotice,
  type BuilderHandoverMode,
  type TuneStageAdvanceNotice,
  type TuneStageLockKey,
} from '@shared/raceM3Ui';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { STAGE_KEYS } from '../pages/homeHelpers';
import { client, useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { BrandHero } from './BrandHero';
import { BrandSpinner } from './BrandSpinner';
import {
  MobileBuilderHandoverBar,
  MobileCwdConflictNotice,
  MobileMidRacePreJudgeBar,
  MobileReopenRoundStepper,
} from './RaceM3Controls';
import {
  RACE_ROLE_LABEL_KEYS,
  RaceRoleConfigList,
  type RaceAuditRolePickerConfig,
  type RaceRoleItemMeta,
} from './race/RaceRoleConfigList';
import { materializeRoleCatalogDefaults, type RaceRoleValue } from './race/raceRoleModel';
import { Segmented } from './Segmented';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { EngineCatalogDegradedNotice } from './EngineCatalogDegradedNotice';
import { refreshEngineSettingsCatalog, useEngineSettingsCatalogState } from '../hooks/useEngineSettingsCatalog';
import { Sheet } from './Sheet';
import type {
  EngineId,
  EngineInfo,
} from '../rpc/protocol';
import type { EngineId as SharedEngineId } from '@shared/types';

type TuneRole = RaceRole;

/** 环节归属徽标文案（总控档逐角色标注「当前环节 / 待执行 / 已过」）。 */
const PHASE_KEY = {
  current: 'raceTunePhaseCurrent',
  upcoming: 'raceTunePhaseUpcoming',
  past: 'raceTunePhasePast',
} as const;

interface RoleDraft {
  engine: EngineId;
  modelId: string;
  effort: string;
  /** dsh agent preset：执行者会话创建前可改，创建后只读；原样回传避免被整份替换抹掉。 */
  agentPreset?: string;
}

function isSameMobileDraft(d: RoleDraft, o: RoleDraft): boolean {
  return (
    d.engine === o.engine &&
    d.modelId === o.modelId &&
    d.effort === o.effort &&
    (d.agentPreset || undefined) === (o.agentPreset || undefined)
  );
}

export default function RaceTuneSheet({
  race,
  open,
  onClose,
  focusRole,
  overall = false,
  reopenRounds: initialReopenRounds,
}: {
  race: RaceViewModel<string>;
  open: boolean;
  onClose: () => void;
  /** 从角色卡 / 执行过程抽屉进入时预聚焦该角色（只呈现它）；不传 = 当前环节全集。 */
  focusRole?: RaceRole;
  /** 顶栏总控档：列全部角色（可提前配置后续环节），与桌面 RoleTuneDialog 同档。 */
  overall?: boolean;
  /** §4.1b 从未交付点「换执行者续修」进入时预填追加轮数。 */
  reopenRounds?: number | null;
}): JSX.Element | null {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const updateRaceRole = useRemoteStore((s) => s.updateRaceRole);
  const setRaceAuditorRoster = useRemoteStore((s) => s.setRaceAuditorRoster);
  const reopenRace = useRemoteStore((s) => s.reopenRace);
  const setRacePreJudgeMode = useRemoteStore((s) => s.setRacePreJudgeMode);
  const showToast = useRemoteStore((s) => s.showToast);
  const settings = useRemoteStore((s) => s.settings);
  const engineDefaults = settings?.engineDefaults;

  const [drafts, setDrafts] = useState<Partial<Record<TuneRole, RoleDraft>>>({});
  const [orig, setOrig] = useState<Partial<Record<TuneRole, RoleDraft>>>({});
  const [saving, setSaving] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const { catalog, loading: catalogLoading, error: catalogError } = useEngineSettingsCatalogState(open);
  const [loading, setLoading] = useState(true);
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
  const activeRaceIdRef = useRef(race.id);
  activeRaceIdRef.current = race.id;
  const savingRef = useRef(false);
  const openCycleRef = useRef(0);
  const saveReqRef = useRef(0);
  /** 保留打开瞬间未物化的原始持久化值：仅改思考深度时不把目录默认模型误物化进 RPC 载荷触发假重建。 */
  const rawOrigRef = useRef<Partial<Record<TuneRole, RoleDraft>>>({});
  const prevStageRef = useRef<RaceStage | null>(null);
  const prevRaceRolesRef = useRef<Partial<Record<RaceRole, RaceViewRoleConfig<string>>>>({});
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

  const surface = resolveRaceSurfaceActions(race, { platform: 'mobile' });
  const canEditPreJudge = Boolean(overall && surface.stageBody.canSetPreJudgeMode);
  const canEditAuditorRoster = Boolean(overall && surface.stageBody.canSetAuditorRoster);
  const rawAuditPresets = settings?.race?.auditRolePresets;
  const resolvedAuditPresets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawAuditPresets, locale),
    [rawAuditPresets, locale],
  );
  const engineOrder = useMemo(
    () => (engines.length > 0 ? engines.map((e) => e.id) : (['codex', 'kimi', 'opencode', 'claude'] as const)),
    [engines],
  );
  const auditorAvailability = useMemo(
    () => (engines.length > 0 ? Object.fromEntries(engines.map((e) => [e.id, true])) : null),
    [engines],
  );
  const auditorFallback = useMemo(
    () => ({
      engine: (race.roles.auditor?.engine ?? 'codex') as SharedEngineId,
      modelId: race.roles.auditor?.modelId ?? '',
      effort: race.roles.auditor?.effort ?? '',
    }),
    [race.roles.auditor],
  );
  const auditorCtrl = useRaceAuditorSelectionController({
    presets: resolvedAuditPresets,
    fallback: auditorFallback,
    engineOrder: engineOrder as unknown as readonly SharedEngineId[],
    availability: auditorAvailability,
    allowDuplicates: true,
    initialPresetIds: [DEFAULT_BUILTIN_AUDIT_PRESET_ID],
  });
  const [rosterInitialSignature, setRosterInitialSignature] = useState('');
  const validStrategies = useMemo(
    () => availableDesignateStrategies(Boolean(race.roles.racerC), race.eliminated, race.hasSourcePlan),
    [race.roles.racerC, race.eliminated, race.hasSourcePlan],
  );
  const isReopenMode = Boolean(
    initialReopenRounds != null || (surface.stageBody.canReopen && !overall && (!focusRole || focusRole === 'builder')),
  );
  const isDoneLocked = Boolean(frozenDoneRoles && race.stage === 'done' && !isReopenMode);
  // 可调角色：走 @shared/raceViewModel#resolveTuneDialogRoles 单一真源（overall 档随草稿 preJudgeMode 动态显隐 preJudge 行）。
  const baseTuneRoles = useMemo<TuneRole[]>(
    () =>
      resolveTuneDialogRoles(
        {
          ...race,
          ...(canEditPreJudge ? { preJudgeMode } : {}),
          canReopen: surface.stageBody.canReopen,
        },
        overall,
        focusRole,
      ),
    [race, overall, focusRole, canEditPreJudge, preJudgeMode, surface.stageBody.canReopen],
  );
  const tuneRoles = isDoneLocked ? frozenDoneRoles! : baseTuneRoles;
  if (open && race.stage !== 'done' && tuneRoles.length > 0) {
    lastOpenRolesRef.current = tuneRoles;
  }
  const canEditAuditorPersona = useMemo(
    () => canEditAuditorRoster || tuneRoles.some(isAuditorRole),
    [canEditAuditorRoster, tuneRoles],
  );

  // 仅在抽屉开关、切换赛马、切换聚焦/模式时推进请求代次；stage 推进不作废同一场次正在收口的回执。
  useEffect(() => {
    saveReqRef.current += 1;
  }, [open, race.id, focusRole, overall, initialReopenRounds]);

  // 仅在打开/关闭、切换赛马、切换聚焦/模式时完整初始化草稿；stage 推进由下方增量收敛 effect 保留草稿。
  useEffect(() => {
    openCycleRef.current += 1;
    savingRef.current = false;
    setSaving(false);
    setStageNotice(null);
    setFrozenDoneRoles(null);
    lockedPartsRef.current = [];
    lastOpenRolesRef.current = [];
    if (!open) {
      prevStageRef.current = null;
      return;
    }
    const initMode = race.preJudgeMode ?? 'off';
    const initBuilderPresetEditable = !(
      race.roleViews.builder?.presetLocked ??
      race.roles.builder?.presetLocked ??
      Boolean(race.sessions.builder)
    );
    const roles = resolveTuneDialogRoles(
      { ...race, preJudgeMode: initMode, canReopen: surface.stageBody.canReopen },
      overall,
      focusRole,
    );
    const init: Partial<Record<TuneRole, RoleDraft>> = {};
    for (const r of roles) {
      const cfg = race.roles[r] ?? (r === 'preJudge' ? race.roles.judge : undefined);
      if (cfg) {
        init[r] = {
          engine: cfg.engine as EngineId,
          modelId: cfg.modelId ?? '',
          effort: cfg.effort ?? '',
          agentPreset: cfg.agentPreset,
        };
      }
    }
    if (canEditPreJudge && !init.preJudge && (race.roles.preJudge ?? race.roles.judge)) {
      const jc = (race.roles.preJudge ?? race.roles.judge)!;
      init.preJudge = {
        engine: jc.engine as EngineId,
        modelId: jc.modelId ?? '',
        effort: jc.effort ?? '',
        agentPreset: jc.agentPreset,
      };
    }
    rawOrigRef.current = init;
    setDrafts(init);
    setOrig(init);
    setReopenRounds(clampReopenRounds(initialReopenRounds ?? DEFAULT_REOPEN_ADD_ROUNDS));
    setHandoverMode('keep');
    setConflictOpen(false);
    setPreJudgeMode(initMode);
    setDesignateStrategy(
      race.designateStrategy && validStrategies.includes(race.designateStrategy)
        ? race.designateStrategy
        : (validStrategies[0] ?? 'adoptA'),
    );
    setDesignateComment('');
    if (canEditAuditorPersona) {
      const existingAuditors = AUDITOR_ROLES.filter((r) => Boolean(race.roles[r]));
      const initSlots = existingAuditors.length > 0 ? existingAuditors : (['auditor'] as const);
      const presetIds = sanitizeAuditorPresetIds(
        initSlots.map((r) => race.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID),
        rawAuditPresets,
        { allowDuplicates: true },
      );
      const overrides: Partial<Record<AuditorRole, { engine: SharedEngineId; modelId?: string; effort?: string; presetId?: string }>> = {};
      initSlots.forEach((r, idx) => {
        const cfg = race.roles[r];
        if (cfg) {
          overrides[AUDITOR_ROLES[idx]!] = {
            engine: cfg.engine as SharedEngineId,
            modelId: cfg.modelId,
            effort: cfg.effort,
            presetId: race.auditRoleBindings?.[r]?.presetId,
          };
        }
      });
      auditorCtrl.reset(presetIds, overrides);
      setRosterInitialSignature(
        initSlots
          .map((r, idx) => {
            const cfg = race.roles[r];
            return `${AUDITOR_ROLES[idx]}:${presetIds[idx]}:${cfg?.engine ?? ''}:${cfg?.modelId ?? ''}:${cfg?.effort ?? ''}`;
          })
          .join('|'),
      );
    }
    prevStageRef.current = race.stage;
    prevRaceRolesRef.current = race.roles;
    prevBindingsRef.current = race.auditRoleBindings;
    prevPreJudgeStateRef.current = { mode: initMode, strategy: race.designateStrategy };
    prevCanEditPreJudgeRef.current = canEditPreJudge;
    prevCanEditRosterRef.current = canEditAuditorRoster;
    prevBuilderPresetEditableRef.current = initBuilderPresetEditable;
    lastOpenRolesRef.current = roles;
    setSaving(false);
    setLoading(true);
    let cancelled = false;
    // 引擎列表/模型目录收口后再展示表单，避免选项闪动（同 RaceFireSheet）。
    void Promise.allSettled([
      client
        .call<EngineInfo[]>('engine.listAvailable', {}, 30_000)
        .then((list) => {
          if (!cancelled) setEngines(Array.isArray(list) ? list : []);
        })
        .catch(() => undefined),
    ]).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, race.id, focusRole, overall, initialReopenRounds]);

  // 抽屉打开期间阶段推进或控件收紧：保留未保存角色草稿与 rawOrigRef（空 modelId 安全）、
  // 仅同步未改角色、增量收敛新锁定项并给出顶部提示；不清空在途 saving 锁。
  useEffect(() => {
    if (!open) return;
    const prevStage = prevStageRef.current;
    if (prevStage === null) return;
    const stageChanged = prevStage !== race.stage;
    const builderPresetEditableNow = !(
      race.roleViews.builder?.presetLocked ??
      race.roles.builder?.presetLocked ??
      Boolean(race.sessions.builder)
    );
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
    const prevTargetAuditors = prevExistingAuditors.length ? prevExistingAuditors : (['auditor'] as const);
    const existingAuditors = AUDITOR_ROLES.filter((r) => Boolean(race.roles[r]));
    const targetAuditors: readonly AuditorRole[] = existingAuditors.length ? existingAuditors : ['auditor'];
    const currentRosterSig = auditorCtrl.slots
      .map((s) => `${s.role}:${s.presetId}:${s.engine}:${s.modelId}:${s.effort}`)
      .join('|');
    const wasRosterDirty = prevCanEditRosterRef.current && currentRosterSig !== rosterInitialSignature;
    const hadRosterCountChange =
      wasRosterDirty && auditorCtrl.slots.map((s) => s.role).join(',') !== prevTargetAuditors.join(',');
    const preJudgeVisible = preJudgeModeHasRole(preJudgeMode);
    const hadRoleDirty = Object.entries(drafts).some(([role, d]) => {
      const r = role as TuneRole;
      if (r === 'preJudge' && !preJudgeVisible) return false;
      const o = orig[r];
      return Boolean(d && o && !isSameMobileDraft(d, o));
    });
    const hadAuditorDirty = auditorCtrl.slots.some((slot) => {
      const origPresetId = prevBindings?.[slot.role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
      return slot.configDirty || slot.presetId !== origPresetId;
    });
    const hadDirtyBeforeLock =
      hadRoleDirty || hadAuditorDirty || preJudgeWasDirty || hadRosterCountChange || handoverMode === 'revert';

    const lockedKeysThisJump: TuneStageLockKey[] = [];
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

    const nextRawOrig: Partial<Record<TuneRole, RoleDraft>> = { ...rawOrigRef.current };
    const nextDrafts: Partial<Record<TuneRole, RoleDraft>> = { ...drafts };
    const nextOrig: Partial<Record<TuneRole, RoleDraft>> = { ...orig };

    for (const [role, curDraft] of Object.entries(drafts)) {
      if (!curDraft) continue;
      const r = role as TuneRole;
      const curOrig = orig[r];
      const latestCfg = race.roles[r] ?? (r === 'preJudge' ? race.roles.judge : undefined);
      if (curOrig && latestCfg && isSameMobileDraft(curDraft, curOrig)) {
        const rawEntry: RoleDraft = {
          engine: latestCfg.engine as EngineId,
          modelId: latestCfg.modelId ?? '',
          effort: latestCfg.effort ?? '',
          agentPreset: latestCfg.agentPreset,
        };
        const mat = materializeRoleCatalogDefaults({ [r]: rawEntry }, catalog, engineDefaults)[r]!;
        nextRawOrig[r] = rawEntry;
        nextOrig[r] = mat;
        nextDrafts[r] = mat;
      }
    }

    if (builderPresetLockedNow && nextDrafts.builder) {
      const nextBuilderPreset = race.roles.builder?.agentPreset;
      if ((nextDrafts.builder.agentPreset || undefined) !== (nextBuilderPreset || undefined)) {
        lockedKeysThisJump.push('builderPreset');
        nextDrafts.builder = { ...nextDrafts.builder, agentPreset: nextBuilderPreset };
      }
      if (nextOrig.builder) {
        nextOrig.builder = { ...nextOrig.builder, agentPreset: nextBuilderPreset };
      }
      if (nextRawOrig.builder) {
        nextRawOrig.builder = { ...nextRawOrig.builder, agentPreset: nextBuilderPreset };
      }
    }

    if (rosterLockedNow) {
      if (auditorCtrl.slots.map((s) => s.role).join(',') !== targetAuditors.join(',')) {
        lockedKeysThisJump.push('roster');
      }
      const presetIds = sanitizeAuditorPresetIds(
        targetAuditors.map((r) => {
          const existingSlot = auditorCtrl.slots.find((s) => s.role === r);
          return existingSlot?.presetId ?? race.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
        }),
        rawAuditPresets,
        { allowDuplicates: true },
      );
      const overrides: Partial<Record<AuditorRole, { engine: SharedEngineId; modelId?: string; effort?: string; presetId?: string }>> = {};
      targetAuditors.forEach((r, idx) => {
        const existingSlot = auditorCtrl.slots.find((s) => s.role === r);
        const cfg = race.roles[r];
        const slotEngine = existingSlot?.configDirty ? existingSlot.engine : (cfg?.engine as SharedEngineId | undefined);
        const slotModelId = existingSlot?.configDirty ? existingSlot.modelId : cfg?.modelId;
        const slotEffort = existingSlot?.configDirty ? existingSlot.effort : cfg?.effort;
        if (slotEngine) {
          overrides[AUDITOR_ROLES[idx]!] = {
            engine: slotEngine,
            modelId: slotModelId,
            effort: slotEffort,
            presetId: presetIds[idx],
          };
        }
        if (cfg) {
          const rawEntry: RoleDraft = {
            engine: cfg.engine as EngineId,
            modelId: cfg.modelId ?? '',
            effort: cfg.effort ?? '',
            agentPreset: cfg.agentPreset,
          };
          const matOrig = materializeRoleCatalogDefaults({ [r]: rawEntry }, catalog, engineDefaults)[r]!;
          nextRawOrig[r] = rawEntry;
          nextOrig[r] = matOrig;
          if (existingSlot?.configDirty) {
            const editedRaw: RoleDraft = {
              engine: existingSlot.engine as EngineId,
              modelId: existingSlot.modelId,
              effort: existingSlot.effort,
            };
            nextDrafts[r] = materializeRoleCatalogDefaults({ [r]: editedRaw }, catalog, engineDefaults)[r]!;
          } else {
            nextDrafts[r] = matOrig;
          }
        }
      });
      for (const r of AUDITOR_ROLES) {
        if (!targetAuditors.includes(r)) {
          delete nextDrafts[r];
          delete nextOrig[r];
          delete nextRawOrig[r];
        }
      }
      auditorCtrl.reset(presetIds, overrides);
      setRosterInitialSignature(
        targetAuditors
          .map((r, idx) => {
            const cfg = race.roles[r];
            return `${AUDITOR_ROLES[idx]}:${race.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID}:${cfg?.engine ?? ''}:${cfg?.modelId ?? ''}:${cfg?.effort ?? ''}`;
          })
          .join('|'),
      );
    } else if (stageChanged && !canEditAuditorRoster && canEditAuditorPersona) {
      // 非名册可改态下仅同步未改审计者的职责绑定
      const presetIds = sanitizeAuditorPresetIds(
        targetAuditors.map((r) => {
          const slot = auditorCtrl.slots.find((s) => s.role === r);
          const prevPresetId = prevBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
          if (slot && slot.presetId !== prevPresetId) return slot.presetId;
          return race.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
        }),
        rawAuditPresets,
        { allowDuplicates: true },
      );
      const overrides: Partial<Record<AuditorRole, { engine: SharedEngineId; modelId?: string; effort?: string; presetId?: string }>> = {};
      targetAuditors.forEach((r, idx) => {
        const slot = auditorCtrl.slots.find((s) => s.role === r);
        const cfg = race.roles[r];
        const useSlotCfg = Boolean(slot?.configDirty);
        const eng = useSlotCfg ? slot!.engine : (cfg?.engine as SharedEngineId | undefined);
        if (eng) {
          overrides[AUDITOR_ROLES[idx]!] = {
            engine: eng,
            modelId: useSlotCfg ? slot!.modelId : cfg?.modelId,
            effort: useSlotCfg ? slot!.effort : cfg?.effort,
            presetId: presetIds[idx],
          };
        }
      });
      auditorCtrl.reset(presetIds, overrides);
    } else if (stageChanged && canEditAuditorRoster && !wasRosterDirty) {
      const presetIds = sanitizeAuditorPresetIds(
        targetAuditors.map((r) => race.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID),
        rawAuditPresets,
        { allowDuplicates: true },
      );
      const overrides: Partial<Record<AuditorRole, { engine: SharedEngineId; modelId?: string; effort?: string; presetId?: string }>> = {};
      targetAuditors.forEach((r, idx) => {
        const cfg = race.roles[r];
        if (cfg) {
          overrides[AUDITOR_ROLES[idx]!] = {
            engine: cfg.engine as SharedEngineId,
            modelId: cfg.modelId,
            effort: cfg.effort,
            presetId: race.auditRoleBindings?.[r]?.presetId,
          };
        }
      });
      auditorCtrl.reset(presetIds, overrides);
      setRosterInitialSignature(
        targetAuditors
          .map((r, idx) => {
            const cfg = race.roles[r];
            return `${AUDITOR_ROLES[idx]}:${presetIds[idx]}:${cfg?.engine ?? ''}:${cfg?.modelId ?? ''}:${cfg?.effort ?? ''}`;
          })
          .join('|'),
      );
    }

    const nextRoles = resolveTuneDialogRoles(
      { ...race, preJudgeMode: nextPreJudgeMode, canReopen: surface.stageBody.canReopen },
      overall,
      focusRole,
    );
    for (const r of nextRoles) {
      if (!nextDrafts[r]) {
        const cfg = race.roles[r] ?? (r === 'preJudge' ? race.roles.judge : undefined);
        if (cfg) {
          const rawEntry: RoleDraft = {
            engine: cfg.engine as EngineId,
            modelId: cfg.modelId ?? '',
            effort: cfg.effort ?? '',
            agentPreset: cfg.agentPreset,
          };
          const mat = materializeRoleCatalogDefaults({ [r]: rawEntry }, catalog, engineDefaults)[r]!;
          nextRawOrig[r] = rawEntry;
          nextOrig[r] = mat;
          nextDrafts[r] = mat;
        }
      }
    }

    rawOrigRef.current = nextRawOrig;
    setDrafts(nextDrafts);
    setOrig(nextOrig);

    for (const k of lockedKeysThisJump) {
      if (!lockedPartsRef.current.includes(k)) lockedPartsRef.current.push(k);
    }
    if (race.stage === 'done' && prevStage !== 'done' && !isReopenMode) {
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
  }, [open, race, overall, focusRole, initialReopenRounds, canEditPreJudge, canEditAuditorRoster]);

  const degradedEngineIds = useMemo(() => Object.values(drafts).map((draft) => draft?.engine), [drafts]);

  // 目录或引擎默认配置到达后把空模型/思考深度物化为具体快照；orig 同步回填，避免被误判成用户改动（幻影 dirty）。
  useEffect(() => {
    if (!open) return;
    setDrafts((prev) => materializeRoleCatalogDefaults(prev, catalog, engineDefaults));
    setOrig((prev) => materializeRoleCatalogDefaults(prev, catalog, engineDefaults));
  }, [open, catalog, engineDefaults]);

  // 系统返回：自包含独立栈帧（契约 59；二级引擎/模型/思考档抽屉自持顶层栈帧）。
  useBackIntercept(open && !saving, onClose, { modal: 'race-tune-sheet' });
  const changedRoles = tuneRoles.filter((r) => {
    const d = drafts[r];
    const o = orig[r];
    const cfgChanged =
      !!d &&
      !!o &&
      (d.engine !== o.engine ||
        d.modelId !== o.modelId ||
        d.effort !== o.effort ||
        (d.agentPreset || undefined) !== (o.agentPreset || undefined));
    if (cfgChanged) return true;
    if (isAuditorRole(r) && !canEditAuditorRoster) {
      const slot = auditorCtrl.slots.find((s) => s.role === r);
      const origPresetId = race.auditRoleBindings?.[r]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
      return Boolean(slot && slot.presetId !== origPresetId);
    }
    return false;
  });
  const dirty = changedRoles.length > 0;
  const inputsDisabled = saving || isDoneLocked;
  const swapRollback = resolveBuilderSwapRollbackState(
    {
      stage: race.stage,
      roles: race.roles,
      roleViews: race.roleViews,
      sessions: race.sessions,
      surfaceCanReopen: surface.stageBody.canReopen,
    },
    tuneRoles,
    drafts.builder,
    orig.builder,
  );
  const revertBuilderChanges = Boolean(swapRollback.visible && swapRollback.canRollback && handoverMode === 'revert');
  const preJudgeDirty =
    canEditPreJudge &&
    (preJudgeMode !== (race.preJudgeMode ?? 'off') ||
      (preJudgeMode === 'designate' &&
        (designateStrategy !== race.designateStrategy || designateComment.trim().length > 0)));
  const rosterSignature = auditorCtrl.slots
    .map((s) => `${s.role}:${s.presetId}:${s.engine}:${s.modelId}:${s.effort}`)
    .join('|');
  const rosterDirty = canEditAuditorRoster && rosterSignature !== rosterInitialSignature;
  const canSave = !isDoneLocked && (dirty || isReopenMode || preJudgeDirty || revertBuilderChanges || rosterDirty);

  const save = async (forceConcurrentWrite = false): Promise<void> => {
    if (savingRef.current || saving || loading || catalogLoading) return;
    if (!canSave) {
      onClose();
      return;
    }
    const cycle = openCycleRef.current;
    const reqId = ++saveReqRef.current;
    const targetRaceId = race.id;
    const snapshotRace = race;
    const snapshotStage = race.stage;
    const snapshotDrafts = drafts;
    const snapshotOrig = orig;
    const snapshotRawOrig = rawOrigRef.current;
    const snapshotChangedRoles = changedRoles;
    const snapshotPreJudgeDirty = preJudgeDirty;
    const snapshotPreJudgeMode = preJudgeMode;
    const snapshotDesignateStrategy = designateStrategy;
    const snapshotDesignateComment = designateComment;
    const snapshotRosterDirty = rosterDirty;
    const snapshotCanEditAuditorRoster = canEditAuditorRoster;
    const snapshotSlots = auditorCtrl.slots;
    const snapshotRevertBuilderChanges = revertBuilderChanges;
    const isSameRaceOpen = (): boolean =>
      openRef.current &&
      saveReqRef.current === reqId &&
      activeRaceIdRef.current === targetRaceId;
    const isCurrent = (): boolean => isSameRaceOpen() && openCycleRef.current === cycle;

    const toPayloadCfg = (role: TuneRole, d: RoleDraft) => {
      const o = snapshotOrig[role];
      const raw = snapshotRawOrig[role];
      const sameEngineAndModel = Boolean(o && raw && d.engine === o.engine && d.modelId === o.modelId);
      const sameEffort = Boolean(sameEngineAndModel && o && d.effort === o.effort);
      const modelId = sameEngineAndModel ? raw!.modelId : d.modelId.trim();
      const effort = sameEffort ? raw!.effort || undefined : d.effort || undefined;
      return {
        engine: d.engine,
        modelId,
        effort,
        // 仅在当前引擎支持 preset 时外发；换到非 dsh 后旧值由主进程原样保留。
        ...(role === 'builder' && d.agentPreset && engineSupportsAgentPreset(d.engine)
          ? { agentPreset: d.agentPreset }
          : {}),
      };
    };

    savingRef.current = true;
    setSaving(true);
    try {
      let ok = true;
      if (isReopenMode) {
        const bd = snapshotDrafts.builder;
        const builderCfg = bd ? toPayloadCfg('builder', bd) : undefined;
        ok = await reopenRace(targetRaceId, {
          addRounds: reopenRounds,
          ...(snapshotChangedRoles.includes('builder') && builderCfg ? { builderConfig: builderCfg } : {}),
          ...(snapshotRevertBuilderChanges ? { revertBuilderChanges: true } : {}),
          ...(forceConcurrentWrite ? { forceConcurrentWrite: true } : {}),
        });
        if (!isSameRaceOpen()) return;
        if (ok) {
          setConflictOpen(false);
          haptics.notification('success');
          showToast(t('raceTuneSaved'));
          onClose();
        } else {
          const conflict = useRemoteStore.getState().raceLastCwdConflict;
          if (conflict?.raceId === targetRaceId && conflict.action === 'reopen') {
            setConflictOpen(true);
          } else {
            haptics.notification('error');
            showToast(t('raceReopenError'));
          }
        }
        return;
      }
      const atomicPreJudge = snapshotPreJudgeDirty && preJudgeModeHasRole(snapshotPreJudgeMode);
      const rolesWithoutPreJudge = snapshotPreJudgeDirty
        ? snapshotChangedRoles.filter((r) => r !== 'preJudge')
        : snapshotChangedRoles;
      const rolesWithoutRoster = snapshotRosterDirty
        ? rolesWithoutPreJudge.filter((r) => !isAuditorRole(r))
        : rolesWithoutPreJudge;
      // P1-6：前次换执行者回退失败（sessions.builder 已清但仍有未回滚改动）时，同配置选择回退也必须外发 updateRaceRole('builder', ..., { revertBuilderChanges: true })。
      const rolesToSave =
        snapshotRevertBuilderChanges && snapshotDrafts.builder && !rolesWithoutRoster.includes('builder')
          ? [...rolesWithoutRoster, 'builder' as TuneRole]
          : rolesWithoutRoster;
      const savedChanges = rolesToSave
        .filter((role) => Boolean(snapshotDrafts[role]))
        .map((role) => {
          const d = snapshotDrafts[role]!;
          const nextCfg = toPayloadCfg(role, d);
          const bindingChanged =
            isAuditorRole(role) && !snapshotCanEditAuditorRoster
              ? (() => {
                  const slot = snapshotSlots.find((s) => s.role === role);
                  const origPresetId =
                    snapshotRace.auditRoleBindings?.[role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
                  return Boolean(slot && slot.presetId !== origPresetId);
                })()
              : false;
          return {
            role,
            prev:
              snapshotRawOrig[role] ??
              snapshotRace.roles[role] ??
              (role === 'preJudge' ? snapshotRace.roles.judge : undefined),
            next: {
              engine: nextCfg.engine,
              modelId: nextCfg.modelId,
              effort: nextCfg.effort,
              ...(role === 'builder' ? { agentPreset: d.agentPreset || undefined } : {}),
            },
            bindingChanged,
          };
        });

      const effortEffects: Partial<Record<RaceRole, EffortSwitchEffect>> = {};
      const effortRerunRoles: RaceRole[] = [];
      const effortPendingStartRoles: RaceRole[] = [];
      const completedRoles = new Set<RaceRole>();
      const saveChangedRoles = async (): Promise<boolean> => {
        const plan = orderRolesForBatchSave(rolesToSave, {
          stage: snapshotStage,
          revertBuilderChanges: snapshotRevertBuilderChanges,
        });
        const ordinals = assignAuditPresetOrdinals(snapshotSlots.map((s) => s.presetId));
        for (const step of plan) {
          if (!isCurrent()) return true;
          const d = snapshotDrafts[step.role]!;
          let auditRoleBinding: import('@shared/raceAuditRoles').RaceAuditRoleBinding | undefined;
          if (isAuditorRole(step.role) && !snapshotCanEditAuditorRoster) {
            const slotIdx = snapshotSlots.findIndex((s) => s.role === step.role);
            const slot = slotIdx >= 0 ? snapshotSlots[slotIdx] : undefined;
            const origPresetId =
              snapshotRace.auditRoleBindings?.[step.role]?.presetId ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
            if (slot && slot.presetId !== origPresetId) {
              auditRoleBinding = buildAuditRoleBinding(slot.presetId, rawAuditPresets, locale, ordinals[slotIdx]);
            }
          }
          const res = await updateRaceRole(
            targetRaceId,
            step.role,
            toPayloadCfg(step.role, d),
            {
              ...(step.opts ?? {}),
              ...(auditRoleBinding ? { auditRoleBinding } : {}),
            },
          );
          if (!isSameRaceOpen()) return false;
          if (!res) return false;
          completedRoles.add(step.role);
          if (res.effortEffect) effortEffects[step.role] = res.effortEffect;
          if (res.effortRerun) effortRerunRoles.push(step.role);
          if (res.effortPendingStart) effortPendingStartRoles.push(step.role);
          if (!isCurrent()) return true;
        }
        return true;
      };
      const preJudgeDraft = snapshotDrafts.preJudge;
      const toggledIntoPreJudge = !preJudgeModeHasRole(snapshotRace.preJudgeMode);
      const includePreJudgeConfig =
        atomicPreJudge &&
        Boolean(preJudgeDraft) &&
        (snapshotChangedRoles.includes('preJudge') ||
          toggledIntoPreJudge ||
          (!snapshotRace.roles.preJudge && snapshotChangedRoles.includes('judge')));
      const preJudgeConfig =
        includePreJudgeConfig && preJudgeDraft
          ? (() => {
              const cfg = toPayloadCfg('preJudge', preJudgeDraft);
              return {
                engine: cfg.engine,
                modelId: cfg.modelId,
                ...(cfg.effort ? { effort: cfg.effort } : {}),
              };
            })()
          : undefined;

      let preJudgeCompleted = false;
      let rosterCompleted = false;
      if (snapshotPreJudgeDirty) {
        ok = await setRacePreJudgeMode(targetRaceId, {
          mode: snapshotPreJudgeMode,
          ...(preJudgeConfig ? { preJudgeConfig } : {}),
          ...(snapshotPreJudgeMode === 'designate'
            ? {
                designateStrategy: snapshotDesignateStrategy,
                ...(snapshotDesignateComment.trim()
                  ? { designateComment: snapshotDesignateComment.trim() }
                  : {}),
              }
            : {}),
        });
        if (!isSameRaceOpen()) return;
        if (ok) preJudgeCompleted = true;
      }
      if (ok && snapshotRosterDirty && isCurrent()) {
        const rosterPayload = buildAuditorRosterPayload(snapshotSlots, rawAuditPresets, locale);
        ok = await setRaceAuditorRoster(targetRaceId, rosterPayload);
        if (!isSameRaceOpen()) return;
        if (ok) rosterCompleted = true;
      }
      if (ok && isCurrent()) {
        ok = await saveChangedRoles();
      }
      if (!isSameRaceOpen()) return;
      if (ok) {
        const effectiveChanges = savedChanges.filter(
          (c) =>
            (preJudgeCompleted && c.role === 'preJudge') ||
            (rosterCompleted && isAuditorRole(c.role)) ||
            completedRoles.has(c.role),
        );
        if (preJudgeCompleted || rosterCompleted || completedRoles.size > 0) {
          haptics.notification('success');
          const saveToastKind = resolveRaceTuneSaveToast(snapshotRace, effectiveChanges, {
            preJudgeDirty: preJudgeCompleted,
            rosterChanged: rosterCompleted,
            revertBuilderChanges: snapshotRevertBuilderChanges,
            effortEffects,
            effortRerunRoles,
            effortPendingStartRoles,
          });
          if (saveToastKind === 'saved_effort_hot') {
            showToast(t('raceTuneSavedEffortHot'), { duration: 4000 });
          } else if (saveToastKind === 'saved_effort_hot_partial') {
            showToast(t('raceTuneSavedEffortHotPartial'), { duration: 4000 });
          } else if (saveToastKind === 'saved_effort_next_turn') {
            showToast(t('raceTuneSavedEffortNextTurn'), { duration: 4000 });
          } else {
            showToast(t('raceTuneSaved'));
          }
        }
        onClose();
      } else {
        haptics.notification('error');
        showToast(t('raceDecisionError'));
      }
    } finally {
      if (isSameRaceOpen()) {
        savingRef.current = false;
        setSaving(false);
      }
    }
  };

  const singleRole = !canEditAuditorRoster && tuneRoles.length === 1 ? tuneRoles[0] : undefined;
  const nonAuditorTuneRoles = useMemo(
    () => (canEditAuditorPersona ? tuneRoles.filter((r) => !isAuditorRole(r)) : tuneRoles),
    [canEditAuditorPersona, tuneRoles],
  );
  const visibleRolesForList = useMemo(
    () =>
      canEditAuditorRoster
        ? [...nonAuditorTuneRoles, ...auditorCtrl.slots.map((s) => s.role)]
        : tuneRoles,
    [auditorCtrl.slots, canEditAuditorRoster, nonAuditorTuneRoles, tuneRoles],
  );
  const auditorSlotValues = useMemo<Partial<Record<RaceRole, RaceRoleValue>>>(() => {
    const out: Partial<Record<RaceRole, RaceRoleValue>> = {};
    for (const s of auditorCtrl.slots) {
      out[s.role] = { engine: s.engine, modelId: s.modelId, effort: s.effort };
    }
    return out;
  }, [auditorCtrl.slots]);
  const mergedListValues = useMemo(
    () => (canEditAuditorRoster ? { ...drafts, ...auditorSlotValues } : drafts),
    [auditorSlotValues, canEditAuditorRoster, drafts],
  );
  const auditorLabelOverrides = useMemo<Partial<Record<RaceRole, string>>>(() => {
    const out: Partial<Record<RaceRole, string>> = {};
    auditorCtrl.slots.forEach((s, idx) => {
      out[s.role] =
        auditorCtrl.slots.length === 1
          ? t('raceRoleAuditor')
          : t('raceAuditorSlotTitle', { n: idx + 1 });
    });
    return out;
  }, [auditorCtrl.slots, t]);
  const auditRolePickers = useMemo<Partial<Record<RaceRole, RaceAuditRolePickerConfig>>>(() => {
    const out: Partial<Record<RaceRole, RaceAuditRolePickerConfig>> = {};
    for (const slot of auditorCtrl.slots) {
      const preset = resolvedAuditPresets.find((p) => p.id === slot.presetId) ?? resolvedAuditPresets[0];
      out[slot.role] = {
        value: slot.presetId,
        label: preset?.name ?? slot.presetId,
        options: resolvedAuditPresets.map((p) => ({
          value: p.id,
          label: p.name,
          description: p.description,
        })),
        onChange: (nextPresetId) => {
          if (savingRef.current || isDoneLocked) return;
          auditorCtrl.setPreset(slot.role, nextPresetId);
          if (!canEditAuditorRoster && !slot.configDirty) {
            const nextPreset = resolvedAuditPresets.find((p) => p.id === nextPresetId);
            if (nextPreset?.defaultEngine) {
              setDrafts((prev) =>
                prev[slot.role]
                  ? {
                      ...prev,
                      [slot.role]: {
                        ...prev[slot.role]!,
                        engine: nextPreset.defaultEngine as EngineId,
                        modelId: nextPreset.defaultModelId ?? '',
                        effort: nextPreset.defaultEffort ?? '',
                      },
                    }
                  : prev,
              );
            }
          }
        },
      };
    }
    return out;
  }, [auditorCtrl, canEditAuditorRoster, resolvedAuditPresets]);
  const roleMeta = useMemo<Partial<Record<RaceRole, RaceRoleItemMeta>>>(() => {
    const out: Partial<Record<RaceRole, RaceRoleItemMeta>> = {};
    for (const role of tuneRoles) {
      const d = drafts[role];
      const o = orig[role];
      const roleDirty =
        !!d &&
        !!o &&
        (d.engine !== o.engine ||
          d.modelId !== o.modelId ||
          d.effort !== o.effort ||
          (d.agentPreset || undefined) !== (o.agentPreset || undefined));
      const phase = overall ? resolveTuneDialogRolePhase(race, role) : null;
      out[role] = {
        phaseLabel: phase ? t(PHASE_KEY[phase]) : undefined,
        phaseAttr: phase ?? undefined,
        dirty: !singleRole && roleDirty,
      };
    }
    return out;
  }, [tuneRoles, drafts, orig, overall, race, singleRole, t]);
  return (
    <>
      <Sheet open={open} onClose={() => undefined} dock dismissable={false} cardClassName="flex flex-col">
        <EngineCatalogDegradedNotice
          catalog={catalog}
          engineIds={degradedEngineIds}
          onRetry={refreshEngineSettingsCatalog}
          loading={catalogLoading}
          failed={catalogError}
        />
        <div
          data-race-tune-sheet
          className="flex shrink-0 select-none items-center justify-between px-4 pb-2.5 pt-3.5"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <div className="flex min-w-0 items-center gap-2">
            <h3 className="text-[15.5px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
              {t('raceTuneTitle')}
            </h3>
            {overall && (
              <span
                className="shrink-0 rounded-full px-2 py-0.5 text-[10.5px] font-medium"
                style={{ background: 'var(--bg-panel)', color: 'var(--ink-faint)' }}
              >
                {t('raceTuneOverallBadge')}
              </span>
            )}
            {singleRole && (
              <span
                className="shrink-0 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium"
                style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
              >
                {t(RACE_ROLE_LABEL_KEYS[singleRole])}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => {
              if (!savingRef.current && !saving) onClose();
            }}
            disabled={saving}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:pointer-events-none"
            aria-label={t('close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-2">
          {stageNotice && (() => {
            const stageLabel =
              stageNotice.stage === 'planning'
                ? race.roles.racerC
                  ? t('raceStagePlanningThree')
                  : t('raceStagePlanning')
                : t(STAGE_KEYS[stageNotice.stage] ?? 'raceStagePlanning');
            const lockedSep = locale === 'en' ? ', ' : '、';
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
                data-testid="race-tune-stage-notice"
                role="status"
                className="mb-2.5 flex items-start gap-2 rounded-xl px-3 py-2 text-[11.5px] leading-relaxed"
                style={{
                  background: 'color-mix(in srgb, var(--warn) 11%, var(--bg-panel))',
                  color: 'var(--warn)',
                }}
              >
                <Icon size={13} className="mt-0.5 shrink-0" />
                <span>{msg}</span>
              </div>
            );
          })()}
          {loading || catalogLoading ? (
            <div className="flex h-44 flex-col items-center justify-center gap-2">
              <BrandHero size={36} />
              <span className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('loading')}</span>
            </div>
          ) : (() => {
            const plannerRoles = visibleRolesForList.filter(
              (r) => r === 'racerA' || r === 'racerB' || r === 'racerC',
            );
            const hasPreJudgeRole = visibleRolesForList.includes('preJudge');
            const hasJudgeRole = visibleRolesForList.includes('judge');
            const builderRoles = visibleRolesForList.filter((r) => r === 'builder');
            const auditorRoles = visibleRolesForList.filter(isAuditorRole);
            const showPlanGroup = plannerRoles.length > 0;
            const showJudgeGroup = canEditPreJudge || hasPreJudgeRole || hasJudgeRole;
            const showBuildAuditGroup = canEditAuditorRoster || builderRoles.length > 0 || auditorRoles.length > 0;
            const groupCount = Number(showPlanGroup) + Number(showJudgeGroup) + Number(showBuildAuditGroup);
            const showStageHeaders = overall || groupCount > 1;
            const builderPresetEditable = !(race.roleViews.builder?.presetLocked ?? race.roles.builder?.presetLocked ?? Boolean(race.sessions.builder));
            const handleListRoleChange = (role: RaceRole, patch: Partial<RaceRoleValue>): void => {
              if (savingRef.current || isDoneLocked) return;
              if (isAuditorRole(role) && canEditAuditorPersona) {
                const slot = auditorCtrl.slots.find((s) => s.role === role);
                if (slot) {
                  const nextEngine = (patch.engine ?? slot.engine) as SharedEngineId;
                  const nextModelId =
                    patch.modelId !== undefined ? patch.modelId : nextEngine === slot.engine ? slot.modelId : '';
                  const nextEffort =
                    patch.effort !== undefined ? patch.effort : nextEngine === slot.engine ? slot.effort : '';
                  auditorCtrl.patchConfig(role, {
                    engine: nextEngine,
                    modelId: nextModelId,
                    effort: nextEffort,
                  });
                }
                if (canEditAuditorRoster) return;
              }
              setDrafts((prev) =>
                prev[role] ? { ...prev, [role]: { ...prev[role]!, ...(patch as Partial<RoleDraft>) } } : prev,
              );
            };
            const listDividerStyle = { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' } as const;
            return (
              <>
                {showPlanGroup && (
                  <div>
                    {showStageHeaders && (
                      <div className="mb-1.5 px-1 text-[11px] font-semibold tracking-wide text-ink-faint">
                        {t('raceStagePlanGroup')}
                      </div>
                    )}
                    <div className="overflow-hidden rounded-2xl bg-bg-panel/75">
                      <RaceRoleConfigList
                        embedded
                        noDividers
                        disabled={inputsDisabled}
                        roles={plannerRoles}
                        values={mergedListValues}
                        engines={engines}
                        catalog={catalog}
                        engineDefaults={engineDefaults}
                        allowEmptyDefault={false}
                        showAgentPreset
                        builderPresetEditable={builderPresetEditable}
                        hideRoleName={!!singleRole}
                        roleMeta={roleMeta}
                        rowDataAttr="data-tune-role"
                        active={open}
                        onChangeRole={handleListRoleChange}
                      />
                    </div>
                  </div>
                )}

                {showJudgeGroup && (
                  <div className={showPlanGroup ? 'mt-3.5' : ''}>
                    {showStageHeaders && (
                      <div className="mb-1.5 px-1 text-[11px] font-semibold tracking-wide text-ink-faint">
                        {t('raceStageJudgeGroup')}
                      </div>
                    )}
                    <div className="overflow-hidden rounded-2xl bg-bg-panel/75">
                      {canEditPreJudge && (
                        <MobileMidRacePreJudgeBar
                          embedded
                          disabled={inputsDisabled}
                          mode={preJudgeMode}
                          designateStrategy={designateStrategy}
                          designateComment={designateComment}
                          hasRacerC={Boolean(race.roles.racerC)}
                          hasSourcePlan={race.hasSourcePlan}
                          eliminated={race.eliminated}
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
                        <RaceRoleConfigList
                          embedded
                          noDividers
                          disabled={inputsDisabled}
                          roles={['preJudge']}
                          values={mergedListValues}
                          engines={engines}
                          catalog={catalog}
                          engineDefaults={engineDefaults}
                          allowEmptyDefault={false}
                          showAgentPreset
                          builderPresetEditable={builderPresetEditable}
                          hideRoleName={!!singleRole}
                          roleMeta={roleMeta}
                          rowDataAttr="data-tune-role"
                          active={open}
                          onChangeRole={handleListRoleChange}
                        />
                      )}
                      {hasJudgeRole && (
                        <div style={canEditPreJudge || hasPreJudgeRole ? listDividerStyle : undefined}>
                          <RaceRoleConfigList
                            embedded
                            noDividers
                            disabled={inputsDisabled}
                            roles={['judge']}
                            values={mergedListValues}
                            engines={engines}
                            catalog={catalog}
                            engineDefaults={engineDefaults}
                            allowEmptyDefault={false}
                            showAgentPreset
                            builderPresetEditable={builderPresetEditable}
                            hideRoleName={!!singleRole}
                            roleMeta={roleMeta}
                            rowDataAttr="data-tune-role"
                            active={open}
                            onChangeRole={handleListRoleChange}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {showBuildAuditGroup && (
                  <div className={showPlanGroup || showJudgeGroup ? 'mt-3.5' : ''}>
                    {(showStageHeaders || canEditAuditorRoster) && (
                      <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
                        <span className="text-[11px] font-semibold tracking-wide text-ink-faint">
                          {showStageHeaders ? t('raceStageBuildAuditGroup') : ''}
                        </span>
                        {canEditAuditorRoster && (
                          <div className="flex shrink-0 items-center gap-1.5">
                            <span className="text-[11px] text-ink-faint">{t('raceAuditorGroupShort')}</span>
                            <Segmented
                              size="sm"
                              disabled={inputsDisabled}
                              value={String(auditorCtrl.count)}
                              options={[1, 2, 3].map((n) => ({
                                id: String(n),
                                label: t('raceAuditorCountOption', { n }),
                              }))}
                              onChange={(id) => {
                                if (!savingRef.current && !isDoneLocked) auditorCtrl.setCount(Number(id) as 1 | 2 | 3);
                              }}
                            />
                          </div>
                        )}
                      </div>
                    )}
                    {(builderRoles.length > 0 || auditorRoles.length > 0) && (
                      <div className="overflow-hidden rounded-2xl bg-bg-panel/75">
                        <RaceRoleConfigList
                          embedded
                          noDividers
                          inlineAuditRole
                          disabled={inputsDisabled}
                          roles={[...builderRoles, ...auditorRoles]}
                          values={mergedListValues}
                          engines={engines}
                          catalog={catalog}
                          engineDefaults={engineDefaults}
                          allowEmptyDefault={false}
                          showAgentPreset
                          builderPresetEditable={builderPresetEditable}
                          hideRoleName={Boolean(singleRole && !isAuditorRole(singleRole))}
                          roleMeta={roleMeta}
                          roleLabelOverrides={canEditAuditorPersona ? auditorLabelOverrides : undefined}
                          auditRolePicker={canEditAuditorPersona ? auditRolePickers : undefined}
                          rowDataAttr="data-tune-role"
                          active={open}
                          onChangeRole={handleListRoleChange}
                        />
                      </div>
                    )}
                  </div>
                )}

                <MobileBuilderHandoverBar
                  state={swapRollback}
                  mode={handoverMode}
                  disabled={inputsDisabled}
                  onModeChange={(next) => {
                    if (!savingRef.current && !isDoneLocked) setHandoverMode(next);
                  }}
                />

                {isReopenMode && (
                  <div
                    className="mt-3 flex items-center justify-between rounded-2xl px-3 py-2 text-[11.5px]"
                    style={{ background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
                  >
                    <span>{t('raceReopenStepperLabel')}</span>
                    <MobileReopenRoundStepper rounds={reopenRounds} onChange={setReopenRounds} disabled={saving} />
                  </div>
                )}

                {conflictOpen && (
                  <MobileCwdConflictNotice
                    busy={saving}
                    onWait={() => setConflictOpen(false)}
                    onProceed={() => void save(true)}
                  />
                )}

                <p className="mt-2.5 px-1 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                  {t(isReopenMode ? 'raceReopenTitle' : overall ? 'raceTuneHintOverall' : 'raceTuneHintRespawn')}
                </p>
              </>
            );
          })()}
        </div>

        {/* 底部保存钮：未改动时保持柔和中性底色（防金色 40% 透明度发脏），有改动点亮强调色 */}
        <div className="shrink-0 px-4 pb-4 pt-1.5">
          <button
            type="button"
            disabled={saving || loading || catalogLoading || !canSave}
            onClick={() => void save(false)}
            className={`flex h-10 w-full items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold transition active:scale-[0.99] ${
              canSave && !loading && !catalogLoading ? 'text-white shadow-sm' : 'cursor-default'
            }`}
            style={
              canSave && !loading && !catalogLoading
                ? { background: 'var(--accent)' }
                : { background: 'var(--bg-panel)', color: 'var(--ink-faint)' }
            }
          >
            {saving && <BrandSpinner size={14} color="#fff" />}
            {saving ? t('raceTuneSaving') : isReopenMode ? t('raceReopenResumeBtn', { n: reopenRounds }) : t('raceTuneSave')}
          </button>
        </div>
      </Sheet>

    </>
  );
}
