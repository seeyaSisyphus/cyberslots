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
import { Check, ChevronDown, ChevronRight, X } from 'lucide-react';

import { useLocale, useT } from '../i18n';
import { claudeModelLabel } from '@shared/claudeModelLabels';
import { modelDisplayLabel, modelOptionsFromWire } from '@shared/modelCatalog';
import { engineLabel as getEngineLabel, type EngineId as SharedEngineId } from '@shared/types';
import { tuneableRolesForStage } from '@shared/race';
import { useBackIntercept } from '../hooks/useBackIntercept';
import { client, useRemoteStore } from '../store/remoteStore';
import { haptics } from '../services/haptics';
import { BrandHero } from './BrandHero';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import { SelectSheet, type SelectOption } from './SelectSheet';
import { Sheet } from './Sheet';
import type {
  EngineId,
  EngineInfo,
  RemoteEngineSettingsCatalog,
  RemoteRaceGroup,
  RemoteRaceRole,
} from '../rpc/protocol';

type TuneRole = RemoteRaceRole;
type RoleField = 'engine' | 'model' | 'effort';

interface RoleDraft {
  engine: EngineId;
  modelId: string;
  effort: string;
}

export default function RaceTuneSheet({
  race,
  open,
  onClose,
  focusRole,
}: {
  race: RemoteRaceGroup;
  open: boolean;
  onClose: () => void;
  /** 从角色卡 / 执行过程抽屉进入时预聚焦该角色（只呈现它）；不传 = 当前环节全集。 */
  focusRole?: RemoteRaceRole;
}): JSX.Element | null {
  const t = useT();
  const [locale] = useLocale();
  const updateRaceRole = useRemoteStore((s) => s.updateRaceRole);
  const showToast = useRemoteStore((s) => s.showToast);

  // 可调角色：共享真源按当前环节过滤，再滤掉未配置的角色（未启用的选手 C /
  // 已剔除选手不显示，与编排器一致）。focusRole 命中时只呈现该角色。
  const tuneRoles = useMemo<TuneRole[]>(() => {
    const allowed = tuneableRolesForStage(race.stage, race.eliminated).filter((r) => !!race.roles[r]) as TuneRole[];
    return focusRole && allowed.includes(focusRole) ? [focusRole] : allowed;
  }, [race.stage, race.eliminated, race.roles, focusRole]);

  const [drafts, setDrafts] = useState<Partial<Record<TuneRole, RoleDraft>>>({});
  const [orig, setOrig] = useState<Partial<Record<TuneRole, RoleDraft>>>({});
  const [saving, setSaving] = useState(false);
  const [picker, setPicker] = useState<{ role: TuneRole; field: RoleField } | null>(null);
  const [engines, setEngines] = useState<EngineInfo[]>([]);
  const [catalog, setCatalog] = useState<RemoteEngineSettingsCatalog>({});
  const [loading, setLoading] = useState(true);

  // 每次打开：从当前赛马配置重新初始化（无草稿），并拉取引擎列表/模型目录。
  useEffect(() => {
    if (!open) return;
    const allowed = tuneableRolesForStage(race.stage, race.eliminated).filter((r) => !!race.roles[r]);
    const roles = focusRole && allowed.includes(focusRole) ? [focusRole] : allowed;
    const init: Partial<Record<TuneRole, RoleDraft>> = {};
    for (const r of roles) {
      const cfg = race.roles[r];
      if (cfg) init[r] = { engine: cfg.engine, modelId: cfg.modelId ?? '', effort: cfg.effort ?? '' };
    }
    setDrafts(init);
    setOrig(init);
    setSaving(false);
    setPicker(null);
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
  }, [open, race.id, race.stage, focusRole]);

  // 目录到达后把空模型/思考深度物化为实际值；orig 同步回填，避免「引擎默认」
  // 被误判成用户改动（幻影 dirty）。
  useEffect(() => {
    if (!open || Object.keys(catalog).length === 0) return;
    const fill = (prev: Partial<Record<TuneRole, RoleDraft>>): Partial<Record<TuneRole, RoleDraft>> => {
      let changed = false;
      const next = { ...prev };
      for (const role of Object.keys(next) as TuneRole[]) {
        const cfg = next[role];
        if (!cfg) continue;
        const models = catalog[cfg.engine]?.models ?? [];
        if (!cfg.modelId && models[0]) {
          next[role] = { ...cfg, modelId: models[0].value };
          changed = true;
        }
        const model = models.find((m) => m.value === next[role]!.modelId);
        if (!next[role]!.effort && model?.efforts?.[0]) {
          next[role] = { ...next[role]!, effort: model.efforts[0] };
          changed = true;
        }
      }
      return changed ? next : prev;
    };
    setDrafts(fill);
    setOrig(fill);
  }, [open, catalog]);

  // 系统返回：先关字段选择器，再关整个调整抽屉（保存中不响应）。
  useBackIntercept(open && !!picker, () => setPicker(null), { modal: 'race-tune-picker' });
  useBackIntercept(open && !picker && !saving, onClose, { modal: 'race-tune-sheet' });

  const patch = (role: TuneRole, p: Partial<RoleDraft>): void =>
    setDrafts((prev) => (prev[role] ? { ...prev, [role]: { ...prev[role]!, ...p } } : prev));

  const engineOptionsFor = (_role: TuneRole): SelectOption[] =>
    (Array.isArray(engines) ? engines : []).map((e) => ({
      value: e.id,
      label: !e.available ? `${e.label}${t('raceNotInstalled')}` : e.label,
      disabled: !e.available,
    }));

  const modelOptionsFor = (role: TuneRole): SelectOption[] => {
    const d = drafts[role];
    if (!d) return [];
    const models = catalog[d.engine]?.models ?? [];
    // claude 别名槽位的行标签按网关映射改写（与桌面 useRoleCatalogs 同源同形）：
    // 配了 ANTHROPIC_DEFAULT_*_MODEL 转接时显示「真实模型名（槽位）」。
    // 判定「是否需要别名改写」只看 wire 数据（`modelLabels` 是 claude 段独有字段），
    // 不在本文件新增引擎字面量比较（契约 311 棘轮）。
    const claudeLabels = catalog[d.engine]?.modelLabels;
    const claudeLabelOf = (value: string): string =>
      modelDisplayLabel(value, { claudeAliases: claudeLabels, lang: locale });
    return modelOptionsFromWire(
      models.map((m) => (claudeLabels ? { ...m, label: claudeLabelOf(m.value) } : m)),
      // 当前值兜底：目录刷新后已选的 modelId 可能不在目录里（隐藏/改名），
      // 共享 `withCurrent` 补一条可读行，避免选择器回显空值。
      { current: d.modelId, labelFor: claudeLabels ? claudeLabelOf : undefined },
    );
  };

  const effortOptionsFor = (role: TuneRole): SelectOption[] => {
    const d = drafts[role];
    if (!d) return [];
    const model = catalog[d.engine]?.models?.find((m) => m.value === d.modelId);
    const efforts = model?.efforts ?? [];
    const opts: SelectOption[] = efforts.map((e) => ({ value: e, label: e }));
    if (d.effort && !opts.some((o) => o.value === d.effort)) {
      opts.push({ value: d.effort, label: d.effort });
    }
    return opts;
  };

  const engineLabel = (engine: string): string =>
    (Array.isArray(engines) ? engines : []).find((e) => e.id === engine)?.label ?? engine;
  const engineShortLabel = (engine: string): string =>
    getEngineLabel(engine as SharedEngineId, { short: true });
  const modelLabel = (d: RoleDraft): string => {
    if (!d.modelId) return '';
    // claude 优先走别名映射（与桌面 modelOptions 同口径）；其余引擎回落目录 label。
    if (d.engine === 'claude') return claudeModelLabel(d.modelId, catalog.claude?.modelLabels?.[d.modelId], locale);
    return catalog[d.engine]?.models?.find((m) => m.value === d.modelId)?.label ?? d.modelId;
  };

  const pickEngine = (value: string): void => {
    if (!picker) return;
    const models = catalog[value]?.models ?? [];
    patch(picker.role, { engine: value, modelId: models[0]?.value ?? '', effort: models[0]?.efforts?.[0] ?? '' });
  };
  const pickModel = (value: string): void => {
    if (!picker) return;
    const model = catalog[drafts[picker.role]?.engine ?? '']?.models?.find((m) => m.value === value);
    patch(picker.role, { modelId: value, effort: model?.efforts?.[0] ?? '' });
  };
  const pickEffort = (value: string): void => {
    if (!picker) return;
    patch(picker.role, { effort: value });
  };

  const changedRoles = tuneRoles.filter((r) => {
    const d = drafts[r];
    const o = orig[r];
    return !!d && !!o && (d.engine !== o.engine || d.modelId !== o.modelId || d.effort !== o.effort);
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

  const roleName = (role: TuneRole): string =>
    t(`raceRole${role[0]!.toUpperCase()}${role.slice(1)}` as never);

  const pickerRole = picker?.role;
  const pickerField = picker?.field;

  return (
    <>
      <Sheet open={open} onClose={() => undefined} dock dismissable={false} cardClassName="flex flex-col">
        {/* 头部：毛玻璃无硬线 */}
        <div
          className="flex shrink-0 select-none items-center justify-between px-4 py-3"
          style={{
            background: 'color-mix(in srgb, var(--bg) 88%, transparent)',
            backdropFilter: 'blur(20px)',
            WebkitBackdropFilter: 'blur(20px)',
          }}
        >
          <span className="text-[16px] font-semibold tracking-tight" style={{ color: 'var(--ink)' }}>
            ⚙ {t('raceTuneTitle')}
          </span>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="flex h-8 w-8 items-center justify-center rounded-full text-ink-faint transition active:scale-90 active:bg-bg-hover active:text-ink disabled:pointer-events-none"
            aria-label={t('close')}
          >
            <X size={17} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-3">
          {loading ? (
            <div className="flex h-56 flex-col items-center justify-center gap-2">
              <BrandHero size={40} />
              <span className="text-[12px]" style={{ color: 'var(--ink-faint)' }}>{t('loading')}</span>
            </div>
          ) : (
            <>
              <div className="space-y-2">
                {tuneRoles.map((role) => {
                  const d = drafts[role];
                  if (!d) return null;
                  const effortOpts = effortOptionsFor(role);
                  const hasEffort = effortOpts.length > 0;
                  const curModel = modelLabel(d);
                  return (
                    <div key={role} className="rounded-2xl px-3 py-2.5" style={{ background: 'var(--bg-panel)' }}>
                      {/* 角色行：图标 + 角色名 + 引擎 chip */}
                      <div className="flex items-center gap-2">
                        <EngineIcon engine={d.engine} size={14} />
                        <span className="text-[12.5px] font-semibold" style={{ color: 'var(--ink)' }}>
                          {roleName(role)}
                        </span>
                        <button
                          type="button"
                          onClick={() => setPicker({ role, field: 'engine' })}
                          className="ml-auto flex min-w-0 items-center gap-1 rounded-lg px-2 py-1 text-[11px] transition active:scale-[0.97]"
                          style={{ background: 'var(--bg-input)', color: 'var(--ink-soft)' }}
                        >
                          <span className="truncate">{engineShortLabel(d.engine)}</span>
                          <ChevronDown size={11} className="shrink-0" style={{ color: 'var(--ink-faint)' }} />
                        </button>
                      </div>
                      {/* 模型 / 思考深度 chip 行 */}
                      <div className="mt-2 flex gap-1.5">
                        <button
                          type="button"
                          onClick={() => setPicker({ role, field: 'model' })}
                          className="flex min-w-0 flex-[1.5] items-center gap-1 rounded-xl px-2.5 py-1.5 text-left transition active:scale-[0.98]"
                          style={{ background: 'var(--bg-input)' }}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block text-[9.5px] leading-none" style={{ color: 'var(--ink-faint)' }}>
                              {t('model')}
                            </span>
                            <span
                              className="mt-1 block truncate font-mono text-[11px] leading-[1.25]"
                              style={{ color: curModel ? 'var(--ink-soft)' : 'var(--ink-faint)' }}
                            >
                              {curModel || t('raceFireModelEmpty')}
                            </span>
                          </span>
                          <ChevronRight size={11} className="shrink-0" style={{ color: 'var(--ink-faint)' }} />
                        </button>
                        <button
                          type="button"
                          onClick={() => hasEffort && setPicker({ role, field: 'effort' })}
                          disabled={!hasEffort}
                          className={`flex min-w-0 flex-1 items-center gap-1 rounded-xl px-2.5 py-1.5 text-left transition active:scale-[0.98] ${
                            !hasEffort ? 'opacity-40' : ''
                          }`}
                          style={{ background: 'var(--bg-input)' }}
                        >
                          <span className="min-w-0 flex-1">
                            <span className="block text-[9.5px] leading-none" style={{ color: 'var(--ink-faint)' }}>
                              {t('thinking')}
                            </span>
                            <span className="mt-1 block truncate text-[11px] leading-[1.25]" style={{ color: 'var(--ink-soft)' }}>
                              {hasEffort ? d.effort || t('raceFireEffortDefault') : '—'}
                            </span>
                          </span>
                          {hasEffort && <ChevronRight size={11} className="shrink-0" style={{ color: 'var(--ink-faint)' }} />}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* 生效说明（纯净排版，去嵌套框） */}
              <div className="mt-3 space-y-1 px-0.5 text-[10.5px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
                <div>· {t('raceTuneHintRespawn')}</div>
                <div>· {t('raceTuneHintAutoRerun')}</div>
              </div>
            </>
          )}
        </div>

        {/* 底部保存钮：无硬线，实色主按钮 */}
        <div className="shrink-0 px-4 pb-4 pt-1">
          <button
            type="button"
            disabled={saving || loading || !dirty}
            onClick={() => void save()}
            className="flex h-10 w-full items-center justify-center gap-1.5 rounded-xl text-[13px] font-semibold text-white transition active:scale-[0.99] disabled:opacity-40"
            style={{ background: 'var(--accent)' }}
          >
            {saving ? <BrandSpinner size={14} color="#fff" /> : <Check size={15} />}
            {saving ? t('raceTuneSaving') : t('raceTuneSave')}
          </button>
        </div>
      </Sheet>

      {/* 角色字段选择器 */}
      {pickerRole && pickerField && (
        <>
          <SelectSheet
            open={pickerField === 'engine'}
            onClose={() => setPicker(null)}
            title={`${roleName(pickerRole)} · ${t('engine')}`}
            value={drafts[pickerRole]?.engine ?? ''}
            options={engineOptionsFor(pickerRole)}
            searchable={false}
            onChange={(v) => pickEngine(v)}
          />
          <SelectSheet
            open={pickerField === 'model'}
            onClose={() => setPicker(null)}
            title={`${roleName(pickerRole)} · ${t('model')}`}
            value={drafts[pickerRole]?.modelId ?? ''}
            options={modelOptionsFor(pickerRole)}
            emptyText={t('raceFireModelEmpty')}
            listStyle="model"
            onChange={(v) => pickModel(v)}
          />
          <SelectSheet
            open={pickerField === 'effort'}
            onClose={() => setPicker(null)}
            title={`${roleName(pickerRole)} · ${t('thinking')}`}
            value={drafts[pickerRole]?.effort ?? ''}
            options={effortOptionsFor(pickerRole)}
            emptyText={t('raceFireEffortUnsupported')}
            onChange={(v) => pickEffort(v)}
          />
        </>
      )}
    </>
  );
}
