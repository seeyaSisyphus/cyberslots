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
import { EngineIcon } from '../EngineIcon';
import { useEffect, useState } from 'react';

import type { EngineId } from '@shared/types';
import type { RaceRole, TuneRolePhase } from '@shared/race';
import { allTuneableRoles, tuneableRolesForStage, tuneRolePhase } from '@shared/race';
import { raceRoleKey, useT, type MsgKey } from '../../i18n';
import { useRaceStore } from '../../store/raceStore';
import { useChatStore } from '../../store/chatStore';
import { needsPiCatalog } from '../../store/piCatalogLoader';
import { ENGINE_LABELS, useEngineOrder } from '../EngineIcon';
import { effortLabel } from '@shared/format';
import { maxEffort } from '@shared/engineModelCatalog';
import { useEngineCatalogs } from '../../hooks/useEngineCatalogs';
import { withCurrent } from '@shared/modelCatalog';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { Select } from '../Select';

type TuneRole = RaceRole;

/** 环节归属徽标文案（总控档逐角色标注「当前环节 / 待执行 / 已过」）。 */
const PHASE_KEY: Record<TuneRolePhase, MsgKey> = {
  current: 'raceTunePhaseCurrent',
  upcoming: 'raceTunePhaseUpcoming',
  past: 'raceTunePhasePast',
};

interface RoleDraft {
  engine: EngineId;
  modelId: string;
  effort: string;
}

export default function RoleTuneDialog(): JSX.Element | null {
  const t = useT();
  const open = useRaceStore((s) => s.tuneOpen);
  const overall = useRaceStore((s) => s.tuneOverall);
  const closeTune = useRaceStore((s) => s.closeTune);
  const updateRole = useRaceStore((s) => s.updateRole);
  const race = useRaceStore((s) => (s.activeRaceId ? s.races[s.activeRaceId] : undefined));
  const availability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const { modelOptions, defaultModel, effortOptions } = useEngineCatalogs(open);
  const [drafts, setDrafts] = useState<Partial<Record<TuneRole, RoleDraft>> | null>(null);
  const [saving, setSaving] = useState(false);
  // 可调角色：环节内快捷入口走 `tuneableRolesForStage`（单一真源）；顶栏总控走
  // `allTuneableRoles`（全角色，可提前配置后续环节）。再滤掉未配置的角色（未启用的选手 C）。
  const stageRoles = race
    ? overall
      ? allTuneableRoles(race.stage, race.eliminated)
      : tuneableRolesForStage(race.stage, race.eliminated)
    : [];
  const tuneRoles = stageRoles.filter((r) => !!race?.roles[r]);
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
    const roles = overall
      ? allTuneableRoles(race.stage, race.eliminated)
      : tuneableRolesForStage(race.stage, race.eliminated);
    const next: Partial<Record<TuneRole, RoleDraft>> = {};
    for (const r of roles) {
      const cfg = race.roles[r];
      if (cfg) next[r] = { engine: cfg.engine, modelId: cfg.modelId, effort: cfg.effort ?? '' };
    }
    setDrafts(next);
    // deps 含 race.stage：编辑中阶段推进（如 building→auditing）会按新环节
    // 重初始化草稿 —— 有意取舍（新环节该列的角色已变，旧草稿多半不再适用），
    // 窗口窄且可接受。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, race?.id, race?.stage, overall]);

  const { mounted, stage } = useOverlayTransition(open && !!race && !!drafts, MODAL_DURATION);
  const singleRole = tuneRoles.length === 1 ? tuneRoles[0] : undefined;

  if (!mounted || !race || !drafts) return null;

  const patch = (role: TuneRole, p: Partial<RoleDraft>): void =>
    setDrafts((prev) => (prev?.[role] ? { ...prev, [role]: { ...prev[role]!, ...p } } : prev));
  const dirty = tuneRoles.some((r) => {
    const d = drafts[r];
    const cfg = race.roles[r];
    return !!d && !!cfg && (d.engine !== cfg.engine || d.modelId.trim() !== cfg.modelId || (d.effort || undefined) !== (cfg.effort || undefined));
  });

  const onEngine = (role: TuneRole, engine: EngineId): void => {
    const modelId = defaultModel(engine);
    patch(role, { engine, modelId, effort: maxEffort(effortOptions(engine, modelId)) });
  };

  const onModel = (role: TuneRole, modelId: string): void => {
    const d = drafts[role];
    if (!d) return;
    const opts = effortOptions(d.engine, modelId);
    patch(role, { modelId, effort: d.effort && opts.includes(d.effort) ? d.effort : maxEffort(opts) });
  };

  const save = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      for (const role of tuneRoles) {
        const d = drafts[role];
        if (!d) continue;
        await updateRole(role, { engine: d.engine, modelId: d.modelId.trim(), effort: d.effort || undefined });
      }
      closeTune();
    } finally {
      setSaving(false);
    }
  };

  return (
    /* 编辑类弹窗：点击空白处不关闭（防误触丢失未保存的调校草稿） */
    <div data-airspace-safe="race-view-overlay" className={`fixed inset-0 z-50 flex items-center justify-center modal-backdrop ${stage === 'leaving' ? 'overlay-fade-out' : 'overlay-fade-in'}`}>
      <div
        onClick={(e) => e.stopPropagation()}
        className={`w-[620px] rounded-modal border border-line bg-bg p-5 shadow-2xl ${stage === 'leaving' ? 'modal-scale-out' : 'modal-scale-in'}`}
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <SlidersHorizontal size={15} className="shrink-0 text-ink-soft" />
            <span className="shrink-0 text-sm font-semibold">{t('raceTuneDialogTitle')}</span>
            {overall && (
              <span className="shrink-0 rounded-full bg-bg-panel px-2 py-0.5 text-[10.5px] font-medium text-ink-faint">
                {t('raceTuneOverallBadge')}
              </span>
            )}
            {singleRole && (
              <span className="shrink-0 rounded-full bg-bg-panel px-2.5 py-0.5 text-[11.5px] font-medium text-ink-soft">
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

        <div className="mb-1.5 grid grid-cols-[72px_1fr_1.4fr_96px] gap-2 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">
          <span>{t('raceColRole')}</span>
          <span>{t('engine')}</span>
          <span>{t('model')}</span>
          <span>{t('effort')}</span>
        </div>
        <div className="space-y-2">
          {tuneRoles.map((role) => {
          const d = drafts[role];
          if (!d) return null;
          const mOpts = modelOptions(d.engine);
          const effOpts = effortOptions(d.engine, d.modelId);
          // 总控档标注环节归属：当前环节（保存即重跑）/ 待执行（只落配置）/ 已过。
          const phase = overall ? tuneRolePhase(role, race.stage) : null;
          // 目录为空时兜底「引擎默认」；当前值不在目录里时由共享 `withCurrent`
          // 补一项（排在哨兵之后），避免丢选。
          const modelItems = withCurrent(
            [
              ...(mOpts.length === 0 ? [{ value: '', label: t('raceEngineDefault') }] : []),
              ...mOpts,
            ],
            d.modelId,
            (value) => ({ value, label: value }),
          );
          return (
            <div key={role} data-tune-role={role} className="rounded-xl border border-line/60 bg-bg-panel/70 px-3 py-2.5">
              <div className="mb-1.5 grid grid-cols-[72px_1fr_1.4fr_96px] items-center gap-2">
                <div className="flex min-w-0 flex-col">
                  <span className="flex min-w-0 items-center gap-1.5 text-[12.5px] font-medium text-ink">
                    <EngineIcon engine={d.engine} size={13} className="shrink-0" />
                    <span className="truncate">{t(raceRoleKey(role))}</span>
                  </span>
                  {phase && (
                    <span
                      data-tune-phase={phase}
                      className="mt-0.5 truncate text-[10px] leading-none text-ink-faint"
                    >
                      {t(PHASE_KEY[phase])}
                    </span>
                  )}
                </div>
              <Select
                value={d.engine}
                onChange={(v) => onEngine(role, v as EngineId)}
                className="rounded-lg border border-line/60 bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
              >
                {engineOrder.map((eng) => (
                  <option key={eng} value={eng} disabled={availability ? !availability[eng] : false}>
                    {ENGINE_LABELS[eng]}
                    {availability && !availability[eng] ? t('raceNotInstalled') : ''}
                  </option>
                ))}
              </Select>
              <Select
                value={d.modelId}
                onChange={(v) => onModel(role, v)}
                items={modelItems}
                searchPlaceholder={t('ocSearchModel')}
                emptyText={t('ocNoMatch')}
                className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent"
              />
              {effOpts.length === 0 ? (
                <Select
                  disabled
                  value=""
                  className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-faint opacity-60 outline-none"
                >
                  <option value="">{t('raceEffortDefault')}</option>
                </Select>
              ) : (
                <Select
                  value={d.effort}
                  onChange={(v) => patch(role, { effort: v })}
                  className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
                >
                  {effOpts.map((ef) => (
                    <option key={ef} value={ef}>
                      {effortLabel(ef)}
                    </option>
                  ))}
                </Select>
              )}
              </div>
            </div>
          );
        })}
        </div>

        <p className="mt-3 px-1 text-[11.5px] leading-relaxed text-ink-faint">
          {t(overall ? 'raceTuneDialogHintOverall' : 'raceTuneDialogHint')}
        </p>

        <div className="mt-4 flex justify-end gap-2">
          <button
            type="button"
            onClick={closeTune}
            className="rounded-xl border border-line px-4 py-2 text-[12.5px] text-ink-soft transition hover:bg-bg-hover active:scale-95"
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || !dirty}
            className={`flex items-center gap-1.5 rounded-xl px-5 py-2 text-[12.5px] font-semibold transition active:scale-95 ${
              dirty ? 'bg-accent text-white shadow-sm hover:opacity-90' : 'bg-bg-panel text-ink-faint cursor-default'
            }`}
          >
            {saving && <BrandSpinner size={12} color="#fff" />}
            {saving ? t('raceSaving') : t('raceSaveConfig')}
          </button>
        </div>
      </div>
    </div>
  );
}
