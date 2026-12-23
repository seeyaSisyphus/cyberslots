/**
 * RaceTuneSheet — 手机端按**当前环节**调整相关角色（与桌面 RoleTuneDialog 同语义）：
 *  - 可调集合走共享真源 `tuneableRolesForStage`（双规划/交叉反驳→选手；裁判融合
 *    →选手+裁判；执行→执行者；独立审计→审计；修复回环→执行者+审计），逐角色编辑
 *    引擎/模型/思考深度草稿；
 *  - 保存时仅对发生变更的角色走 race.updateRole：引擎/模型变更由编排器弃用旧会话
 *    并作废该选手当前阶段产物，阶段链停摆（错误态）时保存即自动重跑；裁判/执行者/
 *    审计在对应环节进行中保存即按新配置自动重跑该步；思考档变更下次 prompt 自然生效。
 *  - 编辑类抽屉：遮罩点击不关闭（防误触丢失草稿），仅 ✕ / 系统返回关闭。
 * 无草稿：每次打开都从当前赛马配置重新初始化，关闭即丢弃。
 */

import { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';

import { useT } from '../i18n';
import {
  DEFAULT_REOPEN_ADD_ROUNDS,
  clampReopenRounds,
  type RaceAdoptStrategy,
  type RacePreJudgeMode,
  type RaceRole,
} from '@shared/race';
import { preJudgeModeHasRole } from '@shared/raceSpec';
import {
  resolveRaceSurfaceActions,
  resolveTuneDialogRolePhase,
  resolveTuneDialogRoles,
  type RaceViewModel,
} from '@shared/raceViewModel';
import {
  availableDesignateStrategies,
  orderRolesForBatchSave,
  resolveBuilderSwapRollbackState,
  type BuilderHandoverMode,
} from '@shared/raceM3Ui';
import { useBackIntercept } from '../hooks/useBackIntercept';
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
  type RaceRoleItemMeta,
} from './race/RaceRoleConfigList';
import { materializeRoleCatalogDefaults } from './race/raceRoleModel';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { EngineCatalogDegradedNotice } from './EngineCatalogDegradedNotice';
import { refreshEngineSettingsCatalog, useEngineSettingsCatalogState } from '../hooks/useEngineSettingsCatalog';
import { Sheet } from './Sheet';
import type {
  EngineId,
  EngineInfo,
} from '../rpc/protocol';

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
  const updateRaceRole = useRemoteStore((s) => s.updateRaceRole);
  const reopenRace = useRemoteStore((s) => s.reopenRace);
  const setRacePreJudgeMode = useRemoteStore((s) => s.setRacePreJudgeMode);
  const showToast = useRemoteStore((s) => s.showToast);
  const engineDefaults = useRemoteStore((s) => s.settings?.engineDefaults);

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

  const surface = resolveRaceSurfaceActions(race, { platform: 'mobile' });
  const canEditPreJudge = Boolean(overall && surface.stageBody.canSetPreJudgeMode);
  const validStrategies = useMemo(
    () => availableDesignateStrategies(Boolean(race.roles.racerC), race.eliminated),
    [race.roles.racerC, race.eliminated],
  );
  // 可调角色：走 @shared/raceViewModel#resolveTuneDialogRoles 单一真源（overall 档随草稿 preJudgeMode 动态显隐 preJudge 行）。
  const tuneRoles = useMemo<TuneRole[]>(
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

  // 每次打开：从当前赛马配置重新初始化（无草稿），并拉取引擎列表/模型目录。
  useEffect(() => {
    if (!open) return;
    const initMode = race.preJudgeMode ?? 'off';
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
    setSaving(false);
    setLoading(true);
    // 引擎列表/模型目录收口后再展示表单，避免选项闪动（同 RaceFireSheet）。
    void Promise.allSettled([
      client
        .call<EngineInfo[]>('engine.listAvailable', {}, 30_000)
        .then((list) => setEngines(Array.isArray(list) ? list : []))
        .catch(() => undefined),
      client
        .call<RemoteEngineSettingsCatalog>('engine.settingsCatalog', { force: false })
        .then((cat) => setCatalog(cat ?? {}))
        .catch(() => undefined),
    ]).finally(() => setLoading(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, race.id, race.stage, focusRole, overall, initialReopenRounds]);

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
    return (
      !!d &&
      !!o &&
      (d.engine !== o.engine ||
        d.modelId !== o.modelId ||
        d.effort !== o.effort ||
        (d.agentPreset || undefined) !== (o.agentPreset || undefined))
    );
  });
  const dirty = changedRoles.length > 0;
  const isReopenMode = Boolean(
    initialReopenRounds != null || (surface.stageBody.canReopen && !overall && (!focusRole || focusRole === 'builder')),
  );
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
  const canSave = dirty || isReopenMode || preJudgeDirty || revertBuilderChanges;

  const save = async (forceConcurrentWrite = false): Promise<void> => {
    if (saving || loading || catalogLoading) return;
    if (!canSave) {
      onClose();
      return;
    }
    setSaving(true);
    let ok = true;
    if (isReopenMode) {
      const bd = drafts.builder;
      const builderCfg = bd
        ? {
            engine: bd.engine,
            modelId: bd.modelId,
            effort: bd.effort || undefined,
            ...(bd.agentPreset && engineSupportsAgentPreset(bd.engine) ? { agentPreset: bd.agentPreset } : {}),
          }
        : undefined;
      ok = await reopenRace(race.id, {
        addRounds: reopenRounds,
        ...(changedRoles.includes('builder') && builderCfg ? { builderConfig: builderCfg } : {}),
        ...(revertBuilderChanges ? { revertBuilderChanges: true } : {}),
        ...(forceConcurrentWrite ? { forceConcurrentWrite: true } : {}),
      });
      setSaving(false);
      if (ok) {
        setConflictOpen(false);
        haptics.notification('success');
        showToast(t('raceTuneSaved'));
        onClose();
      } else {
        const conflict = useRemoteStore.getState().raceLastCwdConflict;
        if (conflict?.raceId === race.id && conflict.action === 'reopen') {
          setConflictOpen(true);
        } else {
          haptics.notification('error');
          showToast(t('raceReopenError'));
        }
      }
      return;
    }
    const atomicPreJudge = preJudgeDirty && preJudgeModeHasRole(preJudgeMode);
    const rolesWithoutPreJudge = preJudgeDirty ? changedRoles.filter((r) => r !== 'preJudge') : changedRoles;
    // P1-6：前次换执行者回退失败（sessions.builder 已清但仍有未回滚改动）时，同配置选择回退也必须外发 updateRaceRole('builder', ..., { revertBuilderChanges: true })。
    const rolesToSave =
      revertBuilderChanges && drafts.builder && !rolesWithoutPreJudge.includes('builder')
        ? [...rolesWithoutPreJudge, 'builder' as TuneRole]
        : rolesWithoutPreJudge;

    const saveChangedRoles = async (): Promise<boolean> => {
      const plan = orderRolesForBatchSave(rolesToSave, { stage: race.stage, revertBuilderChanges });
      for (const step of plan) {
        const d = drafts[step.role]!;
        const res = await updateRaceRole(
          race.id,
          step.role,
          {
            engine: d.engine,
            modelId: d.modelId,
            effort: d.effort || undefined,
            // 仅在当前引擎支持 preset 时外发；换到非 dsh 后旧值由主进程原样保留。
            ...(step.role === 'builder' && d.agentPreset && engineSupportsAgentPreset(d.engine)
              ? { agentPreset: d.agentPreset }
              : {}),
          },
          step.opts,
        );
        if (!res) return false;
      }
      return true;
    };
    const preJudgeDraft = drafts.preJudge;
    const toggledIntoPreJudge = !preJudgeModeHasRole(race.preJudgeMode);
    const includePreJudgeConfig =
      atomicPreJudge &&
      Boolean(preJudgeDraft) &&
      (changedRoles.includes('preJudge') ||
        toggledIntoPreJudge ||
        (!race.roles.preJudge && changedRoles.includes('judge')));
    const preJudgeConfig =
      includePreJudgeConfig && preJudgeDraft
        ? {
            engine: preJudgeDraft.engine,
            modelId: preJudgeDraft.modelId,
            ...(preJudgeDraft.effort ? { effort: preJudgeDraft.effort } : {}),
          }
        : undefined;

    if (preJudgeDirty) {
      ok = await setRacePreJudgeMode(race.id, {
        mode: preJudgeMode,
        ...(preJudgeConfig ? { preJudgeConfig } : {}),
        ...(preJudgeMode === 'designate'
          ? {
              designateStrategy,
              ...(designateComment.trim() ? { designateComment: designateComment.trim() } : {}),
            }
          : {}),
      });
    }
    if (ok) {
      ok = await saveChangedRoles();
    }
    setSaving(false);
    if (ok) {
      haptics.notification('success');
      showToast(t('raceTuneSaved'));
      onClose();
    } else {
      haptics.notification('error');
      showToast(t('raceDecisionError'));
    }
  };

  const singleRole = tuneRoles.length === 1 ? tuneRoles[0] : undefined;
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
            onClick={onClose}
            disabled={saving}
            className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:pointer-events-none"
            aria-label={t('close')}
          >
            <X size={16} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-2">
          {loading || catalogLoading ? (
            <div className="flex h-44 flex-col items-center justify-center gap-2">
              <BrandHero size={36} />
              <span className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('loading')}</span>
            </div>
          ) : (
            <>
              {canEditPreJudge && (
                <MobileMidRacePreJudgeBar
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

              <RaceRoleConfigList
                roles={tuneRoles}
                values={drafts}
                engines={engines}
                catalog={catalog}
                engineDefaults={engineDefaults}
                allowEmptyDefault={false}
                showAgentPreset
                builderPresetEditable={!(race.roleViews.builder?.presetLocked ?? race.roles.builder?.presetLocked ?? Boolean(race.sessions.builder))}
                  hideRoleName={!!singleRole}
                roleMeta={roleMeta}
                rowDataAttr="data-tune-role"
                active={open}
                onChangeRole={(role, p) =>
                  setDrafts((prev) =>
                    prev[role] ? { ...prev, [role]: { ...prev[role]!, ...(p as Partial<RoleDraft>) } } : prev,
                  )
                }
              />

              <MobileBuilderHandoverBar state={swapRollback} mode={handoverMode} onModeChange={setHandoverMode} />

              {isReopenMode && (
                <div
                  className="mt-3 flex items-center justify-between rounded-xl px-3 py-2 text-[11.5px]"
                  style={{ border: '1px solid var(--line)', background: 'var(--bg-panel)', color: 'var(--ink-soft)' }}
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
          )}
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
