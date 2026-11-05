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
import { allTuneableRoles, tuneableRolesForStage, tuneRolePhase } from '@shared/race';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { client, useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { BrandHero } from './BrandHero';
import { BrandSpinner } from './BrandSpinner';
import {
  RACE_ROLE_LABEL_KEYS,
  RaceRoleConfigList,
  type RaceRoleItemMeta,
} from './race/RaceRoleConfigList';
import { materializeRoleCatalogDefaults } from './race/raceRoleModel';
import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { Sheet } from './Sheet';
import type {
  EngineId,
  EngineInfo,
  RemoteEngineSettingsCatalog,
  RemoteRaceGroup,
  RemoteRaceRole,
} from '../rpc/protocol';

type TuneRole = RemoteRaceRole;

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
}: {
  race: RemoteRaceGroup;
  open: boolean;
  onClose: () => void;
  /** 从角色卡 / 执行过程抽屉进入时预聚焦该角色（只呈现它）；不传 = 当前环节全集。 */
  focusRole?: RemoteRaceRole;
  /** 顶栏总控档：列全部角色（可提前配置后续环节），与桌面 RoleTuneDialog 同档。 */
  overall?: boolean;
}): JSX.Element | null {
  const t = useT();
  const updateRaceRole = useRemoteStore((s) => s.updateRaceRole);
  const showToast = useRemoteStore((s) => s.showToast);

  // 可调角色：总控档列全角色（`allTuneableRoles`），环节内快捷入口走
  // `tuneableRolesForStage` 单一真源；再滤掉未配置的角色（未启用的选手 C /
  // 已剔除选手不显示，与编排器一致）。focusRole 命中时只呈现该角色。
  const tuneRoles = useMemo<TuneRole[]>(() => {
    const src = overall
      ? allTuneableRoles(race.stage, race.eliminated)
      : tuneableRolesForStage(race.stage, race.eliminated);
    const allowed = src.filter((r) => !!race.roles[r]) as TuneRole[];
    return focusRole && allowed.includes(focusRole) ? [focusRole] : allowed;
  }, [overall, race.stage, race.eliminated, race.roles, focusRole]);

  const [drafts, setDrafts] = useState<Partial<Record<TuneRole, RoleDraft>>>({});
  const [orig, setOrig] = useState<Partial<Record<TuneRole, RoleDraft>>>({});
  const [saving, setSaving] = useState(false);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog>({});
  const [loading, setLoading] = useState(true);

  // 每次打开：从当前赛马配置重新初始化（无草稿），并拉取引擎列表/模型目录。
  useEffect(() => {
    if (!open) return;
    const src = overall
      ? allTuneableRoles(race.stage, race.eliminated)
      : tuneableRolesForStage(race.stage, race.eliminated);
    const allowed = src.filter((r) => !!race.roles[r]);
    const roles = focusRole && allowed.includes(focusRole) ? [focusRole] : allowed;
    const init: Partial<Record<TuneRole, RoleDraft>> = {};
    for (const r of roles) {
      const cfg = race.roles[r];
      if (cfg) {
        init[r] = {
          engine: cfg.engine,
          modelId: cfg.modelId ?? '',
          effort: cfg.effort ?? '',
          agentPreset: cfg.agentPreset,
        };
      }
    }
    setDrafts(init);
    setOrig(init);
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
  }, [open, race.id, race.stage, focusRole, overall]);

  // 目录到达后把空模型/思考深度物化为实际值；orig 同步回填，避免「引擎默认」
  // 被误判成用户改动（幻影 dirty）。
  useEffect(() => {
    if (!open || Object.keys(catalog).length === 0) return;
    setDrafts((prev) => materializeRoleCatalogDefaults(prev, catalog));
    setOrig((prev) => materializeRoleCatalogDefaults(prev, catalog));
  }, [open, catalog]);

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

  const save = async (): Promise<void> => {
    if (saving || loading) return;
    if (!dirty) {
      onClose();
      return;
    }
    setSaving(true);
    let ok = true;
    for (const role of changedRoles) {
      const d = drafts[role]!;
      const res = await updateRaceRole(race.id, role, {
        engine: d.engine,
        modelId: d.modelId,
        effort: d.effort || undefined,
        // 仅在当前引擎支持 preset 时外发；换到非 dsh 后旧值由主进程原样保留。
        ...(role === 'builder' && d.agentPreset && engineSupportsAgentPreset(d.engine)
          ? { agentPreset: d.agentPreset }
          : {}),
      });
      if (!res) {
        ok = false;
        break;
      }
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
  const roleMeta = useMemo<Partial<Record<RemoteRaceRole, RaceRoleItemMeta>>>(() => {
    const out: Partial<Record<RemoteRaceRole, RaceRoleItemMeta>> = {};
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
      const phase = overall ? tuneRolePhase(role, race.stage) : null;
      out[role] = {
        phaseLabel: phase ? t(PHASE_KEY[phase]) : undefined,
        phaseAttr: phase ?? undefined,
        dirty: !singleRole && roleDirty,
      };
    }
    return out;
  }, [tuneRoles, drafts, orig, overall, race.stage, singleRole, t]);
  return (
    <>
      <Sheet open={open} onClose={() => undefined} dock dismissable={false} cardClassName="flex flex-col">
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
          {loading ? (
            <div className="flex h-44 flex-col items-center justify-center gap-2">
              <BrandHero size={36} />
              <span className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('loading')}</span>
            </div>
          ) : (
            <>
              <RaceRoleConfigList
                roles={tuneRoles}
                values={drafts}
                engines={engines}
                catalog={catalog}
                allowEmptyDefault={false}
                showAgentPreset
                builderPresetEditable={!race.sessions.builder}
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

              <p className="mt-2.5 px-1 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                {t(overall ? 'raceTuneHintOverall' : 'raceTuneHintRespawn')}
              </p>
            </>
          )}
        </div>

        {/* 底部保存钮：未改动时保持柔和中性底色（防金色 40% 透明度发脏），有改动点亮强调色 */}
        <div className="shrink-0 px-4 pb-4 pt-1.5">
          <button
            type="button"
            disabled={saving || loading || !dirty}
            onClick={() => void save()}
            className={`flex h-10 w-full items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold transition active:scale-[0.99] ${
              dirty && !loading ? 'text-white shadow-sm' : 'cursor-default'
            }`}
            style={
              dirty && !loading
                ? { background: 'var(--accent)' }
                : { background: 'var(--bg-panel)', color: 'var(--ink-faint)' }
            }
          >
            {saving && <BrandSpinner size={14} color="#fff" />}
            {saving ? t('raceTuneSaving') : t('raceTuneSave')}
          </button>
        </div>
      </Sheet>

    </>
  );
}
