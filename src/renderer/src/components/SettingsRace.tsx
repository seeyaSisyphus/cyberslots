/**
 * SettingsRace — 桌面设置页「赛马」分类配置面板（静谧纯排版版，与发令台 100% 同构）。
 *
 * 与手机端 `RaceSettingsPanel` 读写同一份 `AppSettings.race`（契约 488）：
 * - 按真实执行流水线自上而下排布：规划竞速 → 初审与定稿 → 执行与审计；
 * - 审计槽位直接单行展示职责预设名（无冗余「审计 1/2/3」），底部统一放置「默认最大修复轮次」轻量步进器；
 * - 执行者（Builder）支持预设 DSH 模式（standard / minimal），只读角色配 DSH 时在角色名 Tip 说明固定标准模式（契约 261）。
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';

import {
  DEFAULT_MAX_REPAIR_ROUNDS,
  RACE_MAX_REPAIR_OPTIONS,
  RACE_ROLES,
  sanitizeRaceMaxRepairRounds,
  type RaceAdoptStrategy,
  type RacePreJudgeMode,
  type RaceRole,
} from '@shared/race';
import {
  AUDITOR_ROLES,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  isAuditRolePresetComplete,
  resolveEffectiveAuditRolePresets,
  sanitizeAuditorPresetIds,
  type AuditorRole,
  type RaceAuditRolePreset,
} from '@shared/raceAuditRoles';
import { toPersistedAuditRolePreset } from '@shared-ui/hooks/useRaceAuditRolePresetController';
import { pickNextAuditorPresetId } from '@shared-ui/hooks/useRaceAuditorSelectionController';
import { RaceRepairRoundStepper } from './race/RaceRepairRoundStepper';
import type { AppSettings, RaceRoleDefaultSetting } from '@shared/types';
import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { DEFAULT_ENGINE_ORDER, useEngineOrder } from './EngineIcon';
import { applyFollowDefaultRolePatch, useEngineRoleSelection } from '../hooks/useEngineRoleSelection';
import { SettingInfoTip, Toggle } from './SettingRow';
import { Tip } from './Tip';
import AuditRoleManagerDialog from './race/AuditRoleManagerDialog';
import AuditRolePicker from './race/AuditRolePicker';
import { RaceAdoptStrategySelect } from './race/RaceAdoptStrategySelect';
import { RaceRoleRows, type RaceRoleRowValue } from './race/RaceRoleRows';

const NON_AUDITOR_ROLES: readonly RaceRole[] = RACE_ROLES.filter((r) => r !== 'auditor');
const PLANNER_ROLES: readonly RaceRole[] = ['racerA', 'racerB', 'racerC'];

export interface RacePaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

export function RacePane({ settings, commit }: RacePaneProps): JSX.Element {
  const t = useT();
  const lang = settings.language ?? 'zh';
  const raceAvailability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const race = settings.race ?? { enableRacerC: false, roles: {} };
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerTargetId, setManagerTargetId] = useState<string | null>(null);
  const rawAuditPresets = race.auditRolePresets;
  const effectiveAuditPresets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawAuditPresets, lang),
    [rawAuditPresets, lang],
  );
  const defaultAuditorPresetIds = useMemo(
    () =>
      sanitizeAuditorPresetIds(race.defaultAuditorPresetIds, rawAuditPresets, {
        allowDuplicates: false,
        minCount: 1,
        maxCount: 3,
        fallbackToGeneral: true,
      }),
    [race.defaultAuditorPresetIds, rawAuditPresets],
  );
  const activeAuditorSlots = useMemo(
    () => AUDITOR_ROLES.slice(0, defaultAuditorPresetIds.length),
    [defaultAuditorPresetIds.length],
  );
  const watchedEngines = useMemo(
    () => [
      race.roles.preJudge?.engine,
      ...RACE_ROLES.map((r) => race.roles[r]?.engine),
      ...effectiveAuditPresets.map((p) => p.defaultEngine),
    ],
    [race.roles, effectiveAuditPresets],
  );
  const { modelOptions, effectiveModelOptions, resolveTarget } = useEngineRoleSelection({
    enabled: true,
    engines: watchedEngines,
  });
  const resolveRaceSettingsTarget = useCallback<typeof resolveTarget>(
    (engine, target, options) =>
      resolveTarget(engine, target, { unknownEffortPolicy: 'clear-when-no-efforts', ...options }),
    [resolveTarget],
  );

  const preJudgeTabRefs = useRef<Partial<Record<RacePreJudgeMode, HTMLButtonElement | null>>>({});
  const [preJudgePill, setPreJudgePill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const currentMode = (race.defaultPreJudgeMode ?? 'off') as RacePreJudgeMode;
  useLayoutEffect(() => {
    const el = preJudgeTabRefs.current[currentMode];
    if (!el) return;
    setPreJudgePill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [currentMode]);
  const defaultFallbackEngine = engineOrder[0] ?? DEFAULT_ENGINE_ORDER[0]!;
  const fallbackAuditorCfg: RaceRoleDefaultSetting = race.roles.auditor ?? {
    engine: defaultFallbackEngine,
    modelId: '',
    effort: '',
  };

  const roleValues = NON_AUDITOR_ROLES.reduce<Partial<Record<RaceRole, RaceRoleRowValue>>>((acc, role) => {
    acc[role] = race.roles[role] ?? { engine: defaultFallbackEngine, modelId: '', effort: '' };
    return acc;
  }, {});
  const auditorRoleInlines: Partial<Record<RaceRole, JSX.Element>> = {};
  activeAuditorSlots.forEach((slotRole, idx) => {
    const presetId = defaultAuditorPresetIds[idx] ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
    const preset = effectiveAuditPresets.find((p) => p.id === presetId);
    const hasBoundEngine = Boolean(preset?.defaultEngine);
    // 预设已显式绑定引擎时，缺省 defaultModelId/defaultEffort 代表该引擎默认配置，
    // 不得回落到遗留的 roles.auditor 旧模型（否则选中引擎默认模型清为空串后会反弹回旧模型）。
    roleValues[slotRole] = hasBoundEngine
      ? {
          engine: preset!.defaultEngine!,
          modelId: preset?.defaultModelId ?? '',
          effort: preset?.defaultEffort ?? '',
        }
      : {
          engine: fallbackAuditorCfg.engine,
          modelId: fallbackAuditorCfg.modelId ?? '',
          effort: fallbackAuditorCfg.effort ?? '',
        };
    const slotAria = activeAuditorSlots.length === 1 ? t('raceRoleAuditor') : t('raceAuditorSlotTitle', { n: idx + 1 });
    auditorRoleInlines[slotRole] = (
      <AuditRolePicker
        inlineRole
        value={presetId}
        presets={effectiveAuditPresets}
        disabledPresetIds={defaultAuditorPresetIds}
        ariaLabel={slotAria}
        onChange={(nextPresetId) => {
          const next = [...defaultAuditorPresetIds];
          if (next.some((id, i) => i !== idx && id === nextPresetId)) return;
          next[idx] = nextPresetId;
          commit({ race: { ...race, defaultAuditorPresetIds: next } });
        }}
      />
    );
  });

  const incompleteDefaultPreset = useMemo(() => {
    for (const id of defaultAuditorPresetIds) {
      const preset = effectiveAuditPresets.find((p) => p.id === id);
      if (preset && !isAuditRolePresetComplete(preset)) return preset;
    }
    return undefined;
  }, [defaultAuditorPresetIds, effectiveAuditPresets]);

  const handleAuditorCountChange = (nextCount: 1 | 2 | 3): void => {
    if (nextCount === defaultAuditorPresetIds.length) return;
    const next = [...defaultAuditorPresetIds];
    const completePresets = effectiveAuditPresets.filter((p) => isAuditRolePresetComplete(p));
    if (nextCount < next.length) {
      next.length = nextCount;
    } else {
      while (next.length < nextCount) {
        const picked = pickNextAuditorPresetId(
          next,
          completePresets.length > 0 ? completePresets : effectiveAuditPresets,
          false,
        );
        if (next.includes(picked)) break;
        next.push(picked);
      }
    }
    commit({ race: { ...race, defaultAuditorPresetIds: next } });
  };

  const onRowChange = (role: RaceRole, p: Partial<RaceRoleRowValue>): void => {
    if (AUDITOR_ROLES.includes(role as AuditorRole)) {
      const idx = AUDITOR_ROLES.indexOf(role as AuditorRole);
      const presetId = defaultAuditorPresetIds[idx];
      const preset = effectiveAuditPresets.find((item) => item.id === presetId);
      if (!preset) return;
      const cur: RaceRoleDefaultSetting = roleValues[role]
        ? { engine: roleValues[role]!.engine, modelId: roleValues[role]!.modelId, effort: roleValues[role]!.effort }
        : fallbackAuditorCfg;
      const nextEngine = p.engine ?? cur.engine;
      const resolved = resolveRaceSettingsTarget(nextEngine, { modelId: p.modelId !== undefined ? p.modelId : cur.modelId });
      const patched = applyFollowDefaultRolePatch(role, cur, p, {
        defaultModelId: resolved.defaultModelId,
        defaultEffort: resolved.defaultEffort,
      });
      const existingRaw = (rawAuditPresets ?? []).find((x) => x.id === presetId);
      const updatedPreset: RaceAuditRolePreset = toPersistedAuditRolePreset(
        {
          id: preset.id,
          isNew: false,
          builtin: preset.builtin,
          name: existingRaw?.name ?? preset.name,
          description: existingRaw?.description ?? preset.description,
          focusPrompt: existingRaw?.focusPrompt ?? preset.focusPrompt,
          defaultEngine: patched.engine,
          defaultModelId: patched.modelId ?? '',
          defaultEffort: patched.effort ?? '',
        },
        lang,
      );
      commit({ race: { ...race, auditRolePresets: [updatedPreset] } });
      return;
    }
    const cur: RaceRoleDefaultSetting = race.roles[role] ?? { engine: defaultFallbackEngine, modelId: '', effort: '' };
    const nextEngine = p.engine ?? cur.engine;
    const resolved = resolveRaceSettingsTarget(nextEngine, { modelId: p.modelId !== undefined ? p.modelId : cur.modelId });
    commit({
      race: {
        ...race,
        roles: {
          ...race.roles,
          [role]: applyFollowDefaultRolePatch(role, cur, p, {
            defaultModelId: resolved.defaultModelId,
            defaultEffort: resolved.defaultEffort,
          }),
        },
      },
    });
  };

  const letters = ['A', 'B', ...(race.enableRacerC ? ['C'] : [])];
  const strategies: RaceAdoptStrategy[] = [
    ...letters.map((l) => `adopt${l}` as RaceAdoptStrategy),
    ...letters.map((l) => `prefer${l}` as RaceAdoptStrategy),
  ];

  return (
    <div className="space-y-4">
      <p className="px-1 text-[12px] text-ink-faint">{t('raceSettingsSubhead')}</p>

      {/* 单一静谧平面：与发令台右栏 100% 同构（规划竞速 → 初审与定稿 → 执行与审计） */}
      <div className="rounded-2xl bg-bg-panel/45 px-5 py-4">
        {/* 阶段 1：规划竞速 */}
        <section data-settings-section className="pb-3.5">
          <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5">
            <div data-settings-section-title className="text-[11px] font-semibold tracking-wide text-ink-faint">
              {t('raceStagePlanGroup')}
            </div>
            <div data-settings-row className="flex shrink-0 items-center gap-2 text-[11.5px] text-ink-soft">
              <span>{t('raceRacerCDefaultShortToggle')}</span>
              <Toggle
                checked={race.enableRacerC}
                ariaLabel={t('raceEnableCDefault')}
                onChange={(enableRacerC) => commit({ race: { ...race, enableRacerC } })}
              />
            </div>
          </div>
          <RaceRoleRows
            variant="spec"
            roles={PLANNER_ROLES}
            values={roleValues}
            modelOptions={modelOptions}
            effectiveModelOptions={effectiveModelOptions}
            resolveTarget={resolveRaceSettingsTarget}
            engineOrder={engineOrder}
            availability={raceAvailability}
            onChange={onRowChange}
          />
        </section>

        {/* 阶段 2：初审与定稿 */}
        <section data-settings-section className="border-t border-line/50 py-3.5">
          <div data-settings-section-title className="mb-1.5 px-1.5 text-[11px] font-semibold tracking-wide text-ink-faint">
            {t('raceStageJudgeGroup')}
          </div>
          <div data-settings-row className="space-y-1.5 px-1.5 pb-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2 py-0.5">
              <span className="text-[11.5px] text-ink-soft">{t('racePreJudgeDefaultMode')}</span>
              <div
                data-surface-role="segmented"
                className="seg-track relative inline-flex items-center gap-0.5 rounded-[9px] border border-line/60 p-0.5"
              >
                {preJudgePill && (
                  <div
                    className="seg-pill pointer-events-none absolute rounded-[6.5px] transition-all duration-200 ease-spring"
                    style={{ left: preJudgePill.left, top: preJudgePill.top, width: preJudgePill.width, height: preJudgePill.height }}
                  />
                )}
                {(['off', 'suggest', 'designate', 'auto'] as const).map((mode) => (
                  <Tip key={mode} content={t(`racePreJudgeTooltip_${mode}`)}>
                    <button
                      type="button"
                      ref={(el) => {
                        preJudgeTabRefs.current[mode] = el;
                      }}
                      data-active={currentMode === mode}
                      onClick={() => commit({ race: { ...race, defaultPreJudgeMode: mode } })}
                      className={`relative rounded-[6.5px] px-3 py-1 text-[11.5px] transition ${
                        currentMode === mode ? 'font-semibold text-ink' : 'text-ink-soft hover:text-ink'
                      }`}
                    >
                      <span className="grid">
                        <span aria-hidden className="invisible whitespace-nowrap font-semibold [grid-area:1/1]">
                          {t(`racePreJudgeMode_${mode}`)}
                        </span>
                        <span className="whitespace-nowrap [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                      </span>
                    </button>
                  </Tip>
                ))}
              </div>
            </div>
            {(currentMode === 'suggest' || currentMode === 'auto') && (
              <div className="-mx-1.5">
                <RaceRoleRows
                  variant="spec"
                  roles={['preJudge']}
                  values={{
                    preJudge: race.roles.preJudge ?? { engine: defaultFallbackEngine, modelId: '', effort: '' },
                  }}
                  modelOptions={modelOptions}
                  effectiveModelOptions={effectiveModelOptions}
                  resolveTarget={resolveRaceSettingsTarget}
                  engineOrder={engineOrder}
                  availability={raceAvailability}
                  onChange={onRowChange}
                />
              </div>
            )}
            {currentMode === 'designate' && (
              <div className="py-0.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-[11.5px] text-ink-soft">{t('raceDesignateStrategyLabel')}</span>
                  <RaceAdoptStrategySelect
                    value={race.defaultDesignateStrategy && strategies.includes(race.defaultDesignateStrategy) ? race.defaultDesignateStrategy : undefined}
                    strategies={strategies}
                    racerEngines={roleValues}
                    onChange={(defaultDesignateStrategy) => commit({ race: { ...race, defaultDesignateStrategy } })}
                  />
                </div>
                {race.defaultDesignateStrategy && !strategies.includes(race.defaultDesignateStrategy) && (
                  <div className="mt-1 text-right text-[11px] text-warn">{t('raceDesignateNeedsReselect')}</div>
                )}
              </div>
            )}
          </div>
          <RaceRoleRows
            variant="spec"
            roles={['judge']}
            values={roleValues}
            modelOptions={modelOptions}
            effectiveModelOptions={effectiveModelOptions}
            resolveTarget={resolveRaceSettingsTarget}
            engineOrder={engineOrder}
            availability={raceAvailability}
            onChange={onRowChange}
          />
        </section>

        {/* 阶段 3：执行与审计 */}
        <section data-settings-section className="border-t border-line/50 pt-3.5">
          <div className="mb-1.5 flex items-center justify-between gap-2 px-1.5">
            <div data-settings-section-title className="text-[11px] font-semibold tracking-wide text-ink-faint">
              {t('raceStageBuildAuditGroup')}
            </div>
            <div className="flex shrink-0 items-center gap-2.5">
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] text-ink-faint">{t('raceAuditorDefaultShort')}</span>
                <div
                  role="radiogroup"
                  aria-label={t('raceAuditorDefaultCountLabel')}
                  data-surface-role="segmented"
                  className="seg-track inline-flex items-center gap-0.5 rounded-[8px] border border-line/60 p-0.5"
                >
                  {([1, 2, 3] as const).map((n) => {
                    const active = activeAuditorSlots.length === n;
                    return (
                      <button
                        key={n}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        data-active={active}
                        data-race-auditor-default-count={n}
                        onClick={() => handleAuditorCountChange(n)}
                        className={`min-w-[22px] rounded-[5.5px] px-1.5 py-0.5 text-[11px] tabular-nums transition ${
                          active ? 'seg-pill font-semibold text-ink' : 'text-ink-soft hover:text-ink'
                        }`}
                      >
                        {t('raceAuditorCountOption', { n })}
                      </button>
                    );
                  })}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  setManagerTargetId(null);
                  setManagerOpen(true);
                }}
                data-race-manage-audit-presets=""
                className="inline-flex shrink-0 items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[11px] text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <span>{t('raceAuditorManagePresets')}</span>
                <ChevronRight size={11} />
              </button>
            </div>
          </div>
          <RaceRoleRows
            variant="spec"
            roles={['builder', ...activeAuditorSlots]}
            values={roleValues}
            modelOptions={modelOptions}
            effectiveModelOptions={effectiveModelOptions}
            resolveTarget={resolveRaceSettingsTarget}
            engineOrder={engineOrder}
            availability={raceAvailability}
            roleInline={auditorRoleInlines}
            onChange={onRowChange}
          />
          {incompleteDefaultPreset && (
            <div
              data-race-settings-audit-incomplete=""
              className="mt-2 flex items-center justify-between gap-2 rounded-xl bg-warn/10 px-3 py-2 text-[11.5px] text-warn"
            >
              <span className="min-w-0 truncate">
                {t('raceAuditRoleLaunchIncompleteHint', {
                  name: incompleteDefaultPreset.name.trim() || t('raceAuditRoleUnnamed'),
                })}
              </span>
              <button
                type="button"
                onClick={() => {
                  setManagerTargetId(incompleteDefaultPreset.id);
                  setManagerOpen(true);
                }}
                className="shrink-0 whitespace-nowrap rounded-lg bg-bg/75 px-2 py-1 text-[11px] font-medium text-warn transition hover:bg-bg"
              >
                {t('raceAuditRoleGoComplete')}
              </button>
            </div>
          )}
          <div
            data-settings-row
            data-settings-hint={t('raceRepairBudgetDefaultHint')}
            className="group/row mt-2.5 flex items-center justify-between gap-2 border-t border-line/50 px-1.5 pt-2.5"
          >
            <div className="flex items-center gap-1 text-[11.5px] text-ink-soft">
              <span>{t('raceRepairBudgetDefaultLabel')}</span>
              <SettingInfoTip content={t('raceRepairBudgetDefaultHint')} />
            </div>
            <RaceRepairRoundStepper
              options={RACE_MAX_REPAIR_OPTIONS}
              value={sanitizeRaceMaxRepairRounds(race.defaultMaxRepairRounds, DEFAULT_MAX_REPAIR_ROUNDS)}
              onChange={(rounds) => commit({ race: { ...race, defaultMaxRepairRounds: sanitizeRaceMaxRepairRounds(rounds) } })}
              ariaLabel={t('raceRepairBudgetDefaultLabel')}
              formatValue={(rounds) => t('raceRepairRoundOption', { n: rounds })}
            />
          </div>
        </section>
      </div>

      <AuditRoleManagerDialog
        open={managerOpen}
        onClose={() => {
          setManagerOpen(false);
          setManagerTargetId(null);
        }}
        rawPresets={rawAuditPresets}
        lang={lang}
        availability={raceAvailability}
        initialPresetId={managerTargetId}
        onCommit={(patch) => {
          commit({
            race: {
              ...race,
              ...(patch.auditRolePresets ? { auditRolePresets: patch.auditRolePresets } : {}),
              ...(patch.deleteAuditRolePresetIds?.length
                ? { deleteAuditRolePresetIds: patch.deleteAuditRolePresetIds }
                : {}),
            } as unknown as AppSettings['race'],
          });
        }}
      />
    </div>
  );
}
