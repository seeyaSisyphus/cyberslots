/**
 * RoleTuneDialog — 重试前按**当前环节**调整相关角色的引擎/模型/思考档。
 * 可调集合走共享真源 `tuneableRolesForStage`（双规划/交叉反驳→选手；裁判融合
 * →选手+裁判；执行→执行者；独立审计→审计；修复回环→执行者+审计）。
 * 保存后由编排器落盘：引擎/模型变更 → 该角色旧会话弃用（保留为普通会话），
 * 下次重跑阶段时以新配置重建；思考档变更下次 prompt 即生效。
 * 选手需配合「↻ 重试当前阶段」或「↩ 重跑规划」；裁判/执行者/审计在对应环节
 * 进行中或已停摆时报错时，保存即自动按新配置重跑该步。
 */

import { SlidersHorizontal, X } from 'lucide-react';

import { BrandSpinner } from '../brand';
import { IconButton } from '../IconButton';
import { useEffect, useMemo, useState } from 'react';

import type { EngineId } from '@shared/types';
import {
  DEFAULT_REOPEN_ADD_ROUNDS,
  clampReopenRounds,
  type RaceAdoptStrategy,
  type RacePreJudgeMode,
  type RaceRole,
  type RaceRoleConfig,
} from '@shared/race';
import { preJudgeModeHasRole } from '@shared/raceSpec';
import { resolveRaceSurfaceActions, resolveTuneDialogRolePhase, resolveTuneDialogRoles } from '@shared/raceViewModel';
import { stripIpcError } from '@shared/ipcError';
import {
  availableDesignateStrategies,
  isRaceCwdConflictError,
  isRaceInvalidStateError,
  orderRolesForBatchSave,
  resolveBuilderSwapRollbackState,
  type BuilderHandoverMode,
} from '@shared/raceM3Ui';
import { raceRoleKey, useT } from '../../i18n';
import { useRaceStore } from '../../store/raceStore';
import { showToast } from '../../store/toastStore';
import { useChatStore } from '../../store/chatStore';
import { needsPiCatalog } from '../../store/piCatalogLoader';
import { useEngineOrder } from '../EngineIcon';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { useEngineRoleSelection } from '../../hooks/useEngineRoleSelection';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { RaceRoleColumns, RaceRoleRows, type RaceRoleRowMeta, type RaceRoleRowValue } from './RaceRoleRows';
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
  const reopen = useRaceStore((s) => s.reopen);
  const setPreJudgeModeAction = useRaceStore((s) => s.setPreJudgeMode);
  const race = useRaceStore((s) => (s.activeRaceId ? s.races[s.activeRaceId] : undefined));
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const [drafts, setDrafts] = useState<Partial<Record<TuneRole, RoleDraft>> | null>(null);
  const [saving, setSaving] = useState(false);
  const [reopenRounds, setReopenRounds] = useState(DEFAULT_REOPEN_ADD_ROUNDS);
  const [handoverMode, setHandoverMode] = useState<BuilderHandoverMode>('keep');
  const [preJudgeMode, setPreJudgeMode] = useState<RacePreJudgeMode>('off');
  const [designateStrategy, setDesignateStrategy] = useState<RaceAdoptStrategy>('adoptA');
  const [designateComment, setDesignateComment] = useState('');
  const [conflictOpen, setConflictOpen] = useState(false);
  const watchedEngines = useMemo(
    () => (drafts ? Object.values(drafts).map((d) => d?.engine) : []),
    [drafts],
  );
  const { modelOptions, effortOptions, applyConcreteRoleChange } = useEngineRoleSelection({
    enabled: open,
    engines: watchedEngines,
  });
  const surface = race ? resolveRaceSurfaceActions(race, { platform: 'desktop' }) : null;
  // 可调角色：走 `@shared/raceViewModel` 单一真源（overall 档随草稿 preJudgeMode 动态显隐 preJudge 行，未配时回落 judge）。
  const canEditPreJudge = Boolean(race && overall && surface?.stageBody.canSetPreJudgeMode);
  const tuneRoles = race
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
  const piModels = useChatStore((s) => s.piModels);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
  // 调参草稿里有 Pi 角色且目录未就绪 → 懒拉一次（与 RaceSetup 同口径）。
  useEffect(() => {
    if (!open || !drafts || piModels.length > 0) return;
    if (!Object.values(drafts).some((d) => d && needsPiCatalog(d.engine))) return;
    void loadPiCatalog();
  }, [open, drafts, piModels.length, loadPiCatalog]);

  // 打开时从当前赛马配置初始化草稿。
  useEffect(() => {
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
    setReopenRounds(clampReopenRounds(tuneReopenRounds ?? DEFAULT_REOPEN_ADD_ROUNDS));
    setHandoverMode('keep');
    setConflictOpen(false);
    setPreJudgeMode(initMode);
    const validStrategies = availableDesignateStrategies(Boolean(race.roles.racerC), race.eliminated);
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

  const { mounted, stage } = useOverlayTransition(open && !!race && !!drafts, MODAL_DURATION);
  const singleRole = tuneRoles.length === 1 ? tuneRoles[0] : undefined;

  if (!mounted || !race || !drafts) return null;

  const patch = (role: TuneRole, p: Partial<RoleDraft>): void =>
    setDrafts((prev) => (prev?.[role] ? { ...prev, [role]: { ...prev[role]!, ...p } } : prev));
  // 执行者会话一旦创建，preset 随会话固化：此后面板只读展示，且换引擎不得顺手改它
  // （否则 dsh→codex→dsh 的往返会把 minimal 静默重置成 standard）。
  const builderPresetEditable = !(race.roles.builder?.presetLocked || race.sessions.builder);
  const isRoleDirty = (role: TuneRole): boolean => {
    const d = drafts[role];
    const cfg = race.roles[role] ?? (role === 'preJudge' ? race.roles.judge : undefined);
    return (
      !!d &&
      !!cfg &&
      (d.engine !== cfg.engine ||
        d.modelId.trim() !== (cfg.modelId ?? '') ||
        (d.effort || undefined) !== (cfg.effort || undefined) ||
        (d.agentPreset || undefined) !== (cfg.agentPreset || undefined))
    );
  };
  const dirty = tuneRoles.some(isRoleDirty);

  const isReopenMode = Boolean(tuneReopenRounds !== null || (surface?.stageBody.canReopen && focusRole === 'builder'));
  const validStrategies = availableDesignateStrategies(Boolean(race.roles.racerC), race.eliminated);
  const swapRollback = resolveBuilderSwapRollbackState(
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
  const revertBuilderChanges = Boolean(swapRollback.visible && swapRollback.canRollback && handoverMode === 'revert');
  const preJudgeDirty =
    canEditPreJudge &&
    (preJudgeMode !== (race.preJudgeMode ?? 'off') ||
      (preJudgeMode === 'designate' &&
        (designateStrategy !== race.designateStrategy || designateComment.trim().length > 0)));

  // 总控档逐角色标注环节归属：当前环节（保存即重跑）/ 待执行（只落配置）/ 已过。
  const phaseMeta: Partial<Record<TuneRole, RaceRoleRowMeta>> = {};
  if (overall) for (const r of tuneRoles) phaseMeta[r] = { phase: resolveTuneDialogRolePhase(race, r) };

  const onRowChange = (role: TuneRole, p: Partial<RaceRoleRowValue>): void => {
    const cur = drafts[role];
    if (!cur) return;
    patch(
      role,
      applyConcreteRoleChange(role, cur, p, {
        editablePreset: builderPresetEditable,
        preserveLockedPreset: true,
      }),
    );
  };

  const canSave = dirty || isReopenMode || preJudgeDirty || revertBuilderChanges;

  const save = async (forceConcurrentWrite = false): Promise<void> => {
    if (saving || !canSave) return;
    setSaving(true);
    try {
      if (isReopenMode) {
        const bd = drafts.builder;
        const builderCfg = bd
          ? {
              engine: bd.engine,
              modelId: bd.modelId.trim(),
              effort: bd.effort || undefined,
              ...(bd.agentPreset && engineSupportsAgentPreset(bd.engine) ? { agentPreset: bd.agentPreset } : {}),
            }
          : undefined;
        await reopen(race.id, {
          addRounds: reopenRounds,
          ...(dirty && builderCfg ? { builderConfig: builderCfg } : {}),
          ...(revertBuilderChanges ? { revertBuilderChanges: true } : {}),
          ...(forceConcurrentWrite ? { forceConcurrentWrite: true } : {}),
        });
        setConflictOpen(false);
        closeTune();
        return;
      }
      const saveChangedRoles = async (skipPreJudge: boolean): Promise<void> => {
        const targetRoles = tuneRoles.filter((role) => {
          if (skipPreJudge && role === 'preJudge') return false;
          const forceBuilderRevert = role === 'builder' && revertBuilderChanges;
          return (isRoleDirty(role) || forceBuilderRevert) && Boolean(drafts[role]);
        });
        const plan = orderRolesForBatchSave(targetRoles, { stage: race.stage, revertBuilderChanges });
        for (const step of plan) {
          const d = drafts[step.role];
          if (!d) continue;
          await updateRole(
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
            step.opts,
          );
        }
      };
      if (preJudgeDirty) {
        const pjDraft = drafts.preJudge;
        const preJudgeConfig: RaceRoleConfig | undefined =
          preJudgeModeHasRole(preJudgeMode) && pjDraft
            ? {
                engine: pjDraft.engine,
                modelId: pjDraft.modelId.trim(),
                ...(pjDraft.effort ? { effort: pjDraft.effort } : {}),
              }
            : undefined;
        await setPreJudgeModeAction(race.id, {
          mode: preJudgeMode,
          ...(preJudgeMode === 'designate'
            ? {
                designateStrategy,
                ...(designateComment.trim() ? { designateComment: designateComment.trim() } : {}),
              }
            : {}),
          ...(preJudgeConfig ? { preJudgeConfig } : {}),
        });
      }
      await saveChangedRoles(preJudgeDirty);
      closeTune();
    } catch (err) {
      if (isRaceCwdConflictError(err)) {
        setConflictOpen(true);
      } else if (isRaceInvalidStateError(err)) {
        showToast({ message: t(isReopenMode ? 'raceReopenError' : 'raceTuneSaveFailed'), kind: 'error' });
      } else {
        const cleaned = stripIpcError(err);
        showToast({ message: cleaned || t(isReopenMode ? 'raceReopenError' : 'raceTuneSaveFailed'), kind: 'error' });
      }
    } finally {
      setSaving(false);
    }
  };

  return (
    /* 编辑类弹窗：点击空白处不关闭（防误触丢失未保存的调校草稿） */
    <div data-airspace-safe="race-view-overlay" className={`fixed inset-0 z-50 flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
      <div
        onClick={(e) => e.stopPropagation()}
        className={`flex max-h-[86vh] w-[620px] flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="mb-4 flex shrink-0 items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <SlidersHorizontal size={15} className="shrink-0 text-ink-soft" />
            <span className="shrink-0 text-sm font-semibold leading-5">{t('raceTuneDialogTitle')}</span>
            {overall && (
              <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-bg-panel px-2 text-[10.5px] font-medium leading-4 text-ink-faint">
                {t('raceTuneOverallBadge')}
              </span>
            )}
            {singleRole && (
              <span className="inline-flex h-5 shrink-0 items-center rounded-full bg-bg-panel px-2.5 text-[11.5px] font-medium leading-4 text-ink-soft">
                {t(raceRoleKey(singleRole))}
              </span>
            )}
          </div>
          <IconButton
            bare
            label={t('close')}
            onClick={closeTune}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95"
          >
            <X size={16} />
          </IconButton>
        </div>

        <div data-testid="role-tune-dialog-body" className="min-h-0 flex-1 overflow-y-auto pr-1">
          {canEditPreJudge && (
            <MidRacePreJudgeBar
              mode={preJudgeMode}
              designateStrategy={designateStrategy}
              designateComment={designateComment}
              hasRacerC={Boolean(race.roles.racerC)}
              eliminated={race.eliminated}
              onModeChange={(nextMode) => {
                setPreJudgeMode(nextMode);
                if (nextMode === 'designate' && !validStrategies.includes(designateStrategy)) {
                  setDesignateStrategy(validStrategies[0] ?? 'adoptA');
                }
              }}
              onStrategyChange={setDesignateStrategy}
              onCommentChange={setDesignateComment}
            />
          )}

          <RaceRoleColumns />
          <div className="space-y-2">
            <RaceRoleRows
              roles={tuneRoles}
              values={drafts}
              modelOptions={modelOptions}
              effortOptions={effortOptions}
              engineOrder={engineOrder}
              availability={availability}
              mode="concrete"
              builderPresetEditable={builderPresetEditable}
              meta={phaseMeta}
              rowDataAttr="data-tune-role"
              variant="card"
              onChange={onRowChange}
            />
          </div>

          <BuilderHandoverBar state={swapRollback} mode={handoverMode} onModeChange={setHandoverMode} />

          {isReopenMode && (
            <div className="mt-3 flex items-center justify-between rounded-xl border border-line bg-bg-panel/60 px-3 py-2 text-[12px]">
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
            {t(isReopenMode ? 'raceReopenTitle' : overall ? 'raceTuneDialogHintOverall' : 'raceTuneDialogHint')}
          </p>
        </div>

        <div className="mt-4 flex shrink-0 justify-end gap-2">
          <button
            type="button"
            onClick={closeTune}
            className="rounded-xl border border-line px-4 py-2 text-[12.5px] text-ink-soft transition hover:bg-bg-hover active:scale-95"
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
      </div>
    </div>
  );
}
