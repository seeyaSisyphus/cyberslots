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
import { useEffect, useState } from 'react';

import type { EngineId } from '@shared/types';
import type { RaceRole } from '@shared/race';
import { allTuneableRoles, tuneableRolesForStage, tuneRolePhase } from '@shared/race';
import { raceRoleKey, useT } from '../../i18n';
import { useRaceStore } from '../../store/raceStore';
import { useChatStore } from '../../store/chatStore';
import { needsPiCatalog } from '../../store/piCatalogLoader';
import { useEngineOrder } from '../EngineIcon';
import { maxEffort } from '@shared/engineModelCatalog';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import { useEngineCatalogs } from '../../hooks/useEngineCatalogs';
import { useOverlayTransition, MODAL_DURATION } from '../../hooks/useOverlayTransition';
import { RaceRoleColumns, RaceRoleRows, type RaceRoleRowMeta, type RaceRoleRowValue } from './RaceRoleRows';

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
      if (cfg) next[r] = { engine: cfg.engine, modelId: cfg.modelId, effort: cfg.effort ?? '', agentPreset: cfg.agentPreset };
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
  // 执行者会话一旦创建，preset 随会话固化：此后面板只读展示，且换引擎不得顺手改它
  // （否则 dsh→codex→dsh 的往返会把 minimal 静默重置成 standard）。
  const builderPresetEditable = !race.sessions.builder;
  const dirty = tuneRoles.some((r) => {
    const d = drafts[r];
    const cfg = race.roles[r];
    return (
      !!d &&
      !!cfg &&
      (d.engine !== cfg.engine ||
        d.modelId.trim() !== cfg.modelId ||
        (d.effort || undefined) !== (cfg.effort || undefined) ||
        (d.agentPreset || undefined) !== (cfg.agentPreset || undefined))
    );
  });

  // 总控档逐角色标注环节归属：当前环节（保存即重跑）/ 待执行（只落配置）/ 已过。
  const phaseMeta: Partial<Record<TuneRole, RaceRoleRowMeta>> = {};
  if (overall) for (const r of tuneRoles) phaseMeta[r] = { phase: tuneRolePhase(r, race.stage) };

  const onRowChange = (role: TuneRole, p: Partial<RaceRoleRowValue>): void => {
    if (p.engine !== undefined) {
      const engine = p.engine;
      const modelId = defaultModel(engine);
      const next: Partial<RoleDraft> = { engine, modelId, effort: maxEffort(effortOptions(engine, modelId)) };
      // 仅"可改"档跟着引擎重算 preset；锁定档保持草稿原值，让往返改引擎不丢已固化的模式。
      if (role === 'builder' && builderPresetEditable) {
        next.agentPreset = engineSupportsAgentPreset(engine)
          ? (sanitizeRaceRoleAgentPreset('builder', engine, drafts[role]?.agentPreset) ?? 'standard')
          : undefined;
      }
      patch(role, next);
      return;
    }
    if (p.modelId !== undefined) {
      const d = drafts[role];
      if (!d) return;
      const opts = effortOptions(d.engine, p.modelId);
      patch(role, { modelId: p.modelId, effort: d.effort && opts.includes(d.effort) ? d.effort : maxEffort(opts) });
      return;
    }
    patch(role, p);
  };

  const save = async (): Promise<void> => {
    if (saving) return;
    setSaving(true);
    try {
      for (const role of tuneRoles) {
        const d = drafts[role];
        if (!d) continue;
        await updateRole(role, {
          engine: d.engine,
          modelId: d.modelId.trim(),
          effort: d.effort || undefined,
          // 仅执行者带 preset；其他角色由主进程硬编码 standard，不必外发。
          // 仅在当前引擎支持 preset 时外发；换到非 dsh 后旧值由主进程原样保留（不参与路由）。
          ...(role === 'builder' && d.agentPreset && engineSupportsAgentPreset(d.engine)
            ? { agentPreset: d.agentPreset }
            : {}),
        });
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
