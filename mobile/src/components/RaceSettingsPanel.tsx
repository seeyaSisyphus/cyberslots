import { useMemo, useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

import { DEFAULT_MAX_REPAIR_ROUNDS, RACE_MAX_REPAIR_OPTIONS, sanitizeRaceMaxRepairRounds } from '@shared/race';
import {
  AUDITOR_ROLES,
  DEFAULT_BUILTIN_AUDIT_PRESET_ID,
  auditRolePresetDisplayName,
  buildAuditRolePresetOptions,
  canPickAuditRolePreset,
  isAuditRolePresetComplete,
  resolveEffectiveAuditRolePresets,
  sanitizeAuditorPresetIds,
  type AuditorRole,
} from '@shared/raceAuditRoles';
import { RACE_RACER_ADOPT_STRATEGIES } from '@shared/raceSettings';
import { toPersistedAuditRolePreset } from '@shared-ui/hooks/useRaceAuditRolePresetController';
import { pickNextAuditorPresetId } from '@shared-ui/hooks/useRaceAuditorSelectionController';
import { RaceRepairRoundStepper } from './RaceRepairRoundStepper';
import { BrandSpinner } from './BrandSpinner';
import { EngineCatalogDegradedNotice } from './EngineCatalogDegradedNotice';
import { MobileAuditRoleManagerSheet } from './race/MobileAuditRoleManagerSheet';
import { RaceRoleConfigList, type RaceAuditRolePickerConfig } from './race/RaceRoleConfigList';
import type { RaceRoleValue } from './race/raceRoleModel';
import { MobileSelect, type SelectOption } from './SelectSheet';
import { Segmented } from './Segmented';
import { Toggle } from './SettingRow';
import { haptics } from '../services/haptics';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore, useT, type MobileMsgKey } from '../i18n';
import type {
  EngineInfo,
  PublicSettingsPatch,
  RemoteEngineSettingsCatalog,
  RemoteRaceAdoptStrategy,
  RemoteRaceDefaults,
  RemoteRaceRole,
  RemoteRaceRoleDefault,
} from '../rpc/protocol';

const STRATEGY_LABEL_KEYS: Record<RemoteRaceAdoptStrategy, MobileMsgKey> = {
  adoptA: 'raceAdoptAdoptA',
  adoptB: 'raceAdoptAdoptB',
  adoptC: 'raceAdoptAdoptC',
  adoptSource: 'raceAdoptAdoptSource',
  preferA: 'raceAdoptPreferA',
  preferB: 'raceAdoptPreferB',
  preferC: 'raceAdoptPreferC',
  preferSource: 'raceAdoptPreferSource',
};

const PLANNER_ROLES: readonly RemoteRaceRole[] = ['racerA', 'racerB', 'racerC'];

function Section({
  title,
  extra,
  children,
}: {
  title: string;
  extra?: ReactNode;
  children: ReactNode;
}): JSX.Element {
  return (
    <section className="mt-4 first:mt-1">
      <div className="mb-1.5 flex items-center justify-between gap-2 px-1">
        <div className="text-[11px] font-semibold tracking-wide text-ink-faint">{title}</div>
        {extra}
      </div>
      {children}
    </section>
  );
}

interface RaceSettingsPanelProps {
  race: RemoteRaceDefaults | undefined;
  catalog: RemoteEngineSettingsCatalog | null;
  catalogLoading: boolean;
  catalogError: boolean;
  engines: EngineInfo[];
  onRetry: () => void;
  commit: (patch: PublicSettingsPatch) => void;
}

export function RaceSettingsPanel({
  race,
  catalog,
  catalogLoading,
  catalogError,
  engines,
  onRetry,
  commit,
}: RaceSettingsPanelProps): JSX.Element {
  const t = useT();
  const locale = useI18nStore((s) => s.locale);
  const engineDefaults = useRemoteStore((s) => s.settings?.engineDefaults);
  const [managerOpen, setManagerOpen] = useState(false);
  const [managerTargetId, setManagerTargetId] = useState<string | null>(null);

  const rawAuditPresets = race?.auditRolePresets;
  const resolvedPresets = useMemo(
    () => resolveEffectiveAuditRolePresets(rawAuditPresets, locale),
    [rawAuditPresets, locale],
  );
  const activePresetIds = useMemo(
    () =>
      sanitizeAuditorPresetIds(race?.defaultAuditorPresetIds, rawAuditPresets, {
        allowDuplicates: false,
      }),
    [race?.defaultAuditorPresetIds, rawAuditPresets],
  );
  const activeAuditorSlots = useMemo(
    () => AUDITOR_ROLES.slice(0, activePresetIds.length),
    [activePresetIds.length],
  );
  const auditorFallbackRole = race?.roles.auditor;
  const auditorValues = useMemo<Partial<Record<RemoteRaceRole, RaceRoleValue>>>(() => {
    const out: Partial<Record<RemoteRaceRole, RaceRoleValue>> = {};
    activeAuditorSlots.forEach((role, idx) => {
      const preset = resolvedPresets.find((p) => p.id === activePresetIds[idx]);
      out[role] = preset?.defaultEngine
        ? {
            engine: preset.defaultEngine,
            modelId: preset.defaultModelId ?? '',
            effort: preset.defaultEffort ?? '',
          }
        : auditorFallbackRole;
    });
    return out;
  }, [activeAuditorSlots, activePresetIds, auditorFallbackRole, resolvedPresets]);

  const auditorLabelOverrides = useMemo<Partial<Record<RemoteRaceRole, string>>>(() => {
    const out: Partial<Record<RemoteRaceRole, string>> = {};
    activeAuditorSlots.forEach((role, idx) => {
      out[role] = t('raceAuditorSlotTitle', { n: idx + 1 });
    });
    return out;
  }, [activeAuditorSlots, t]);

  const incompleteDefaultPreset = useMemo(() => {
    for (const id of activePresetIds) {
      const preset = resolvedPresets.find((p) => p.id === id);
      if (preset && !isAuditRolePresetComplete(preset)) return preset;
    }
    return undefined;
  }, [activePresetIds, resolvedPresets]);

  const auditRolePickers = useMemo<Partial<Record<RemoteRaceRole, RaceAuditRolePickerConfig>>>(() => {
    const out: Partial<Record<RemoteRaceRole, RaceAuditRolePickerConfig>> = {};
    activeAuditorSlots.forEach((role, idx) => {
      const curId = activePresetIds[idx] ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
      const preset = resolvedPresets.find((p) => p.id === curId) ?? resolvedPresets[0];
      out[role] = {
        value: curId,
        label: auditRolePresetDisplayName(preset, t('raceAuditRoleUnnamed'), curId),
        incomplete: Boolean(preset && !isAuditRolePresetComplete(preset)),
        options: buildAuditRolePresetOptions(resolvedPresets, {
          currentId: curId,
          unnamedLabel: t('raceAuditRoleUnnamed'),
          incompleteBadge: t('raceAuditRoleIncompleteBadge'),
          disabledIds: activePresetIds,
        }),
        onChange: (nextPresetId) => {
          if (!canPickAuditRolePreset(resolvedPresets, curId, nextPresetId)) return;
          if (activePresetIds.some((otherId, otherIdx) => otherIdx !== idx && otherId === nextPresetId)) {
            return;
          }
          const next = [...activePresetIds];
          next[idx] = nextPresetId;
          commit({ race: { defaultAuditorPresetIds: next } });
        },
      };
    });
    return out;
  }, [activeAuditorSlots, activePresetIds, commit, resolvedPresets, t]);

  if (!race) {
    return (
      <Section title={t('settingsRace')}>
        <div className="rounded-2xl bg-bg-panel/75 px-4 py-3.5 text-[12.5px] text-ink-faint">{t('mvReadOnly')}</div>
      </Section>
    );
  }

  if (catalogLoading && !catalog) {
    return (
      <div className="mt-1 flex items-center justify-center gap-2 rounded-2xl bg-bg-panel/75 px-4 py-6 text-[12.5px] text-ink-faint">
        <BrandSpinner size={14} />
        <span>{t('loading')}</span>
      </div>
    );
  }

  if (!catalog) {
    return (
      <div className="mt-1 flex items-center justify-between gap-3 rounded-2xl bg-bg-panel/75 px-4 py-3.5">
        <span className="text-[12.5px] text-ink-faint">{t('engineCatalogFailed')}</span>
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            onRetry();
          }}
          className="shrink-0 rounded-lg bg-bg-active px-2.5 py-1 text-[12px] font-medium text-accent transition active:scale-95"
        >
          {t('retry')}
        </button>
      </div>
    );
  }

  const currentMode = race.defaultPreJudgeMode ?? 'off';
  const catalogEngineIds = [
    ...PLANNER_ROLES.filter((role) => role !== 'racerC' || race.enableRacerC).map((role) => race.roles[role]?.engine),
    race.roles.judge?.engine,
    race.roles.builder?.engine,
    ...activePresetIds.map((id) => resolvedPresets.find((p) => p.id === id)?.defaultEngine ?? race.roles.auditor?.engine),
    ...(currentMode === 'suggest' || currentMode === 'auto'
      ? [race.roles.preJudge?.engine ?? race.roles.judge?.engine]
      : []),
  ].filter((id): id is NonNullable<typeof id> => Boolean(id));
  const catalogDegraded = catalogEngineIds.some((id) => catalog[id]?.modelsDegraded === true || !catalog[id]);
  const strategies = RACE_RACER_ADOPT_STRATEGIES.filter((strategy) => race.enableRacerC || !strategy.endsWith('C'));
  const strategyOptions: SelectOption<RemoteRaceAdoptStrategy>[] = strategies.map((strategy) => ({
    value: strategy,
    label: t(STRATEGY_LABEL_KEYS[strategy]),
    group: t(strategy.startsWith('prefer') ? 'raceAdoptGroupMerge' : 'raceAdoptGroupDirect'),
  }));
  const validDefaultDesignateStrategy = strategies.find((strategy) => strategy === race.defaultDesignateStrategy);

  const handleAuditorCountChange = (nextCount: 1 | 2 | 3): void => {
    if (nextCount <= activePresetIds.length) {
      commit({ race: { defaultAuditorPresetIds: activePresetIds.slice(0, nextCount) } });
      return;
    }
    const next = [...activePresetIds];
    const completePresets = resolvedPresets.filter((p) => isAuditRolePresetComplete(p));
    while (next.length < nextCount) {
      next.push(
        pickNextAuditorPresetId(
          next,
          completePresets.length > 0 ? completePresets : resolvedPresets,
          false,
        ),
      );
    }
    commit({ race: { defaultAuditorPresetIds: next } });
  };

  const handleAuditorRoleChange = (role: RemoteRaceRole, patch: Partial<RaceRoleValue>): void => {
    const idx = AUDITOR_ROLES.indexOf(role as AuditorRole);
    if (idx < 0) return;
    const presetId = activePresetIds[idx] ?? DEFAULT_BUILTIN_AUDIT_PRESET_ID;
    const preset = resolvedPresets.find((p) => p.id === presetId);
    if (!preset) return;
    const base = auditorValues[role] ?? race.roles.auditor;
    const nextEngine = patch.engine ?? base?.engine ?? 'codex';
    const nextModelId =
      patch.modelId !== undefined ? patch.modelId : nextEngine === base?.engine ? (base?.modelId ?? '') : '';
    const nextEffort =
      patch.effort !== undefined ? patch.effort : nextEngine === base?.engine ? (base?.effort ?? '') : '';
    const updated = toPersistedAuditRolePreset(
      {
        id: preset.id,
        isNew: false,
        builtin: preset.builtin,
        name: preset.name,
        description: preset.description,
        focusPrompt: preset.focusPrompt,
        defaultEngine: nextEngine as import('@shared/types').EngineId,
        defaultModelId: nextModelId,
        defaultEffort: nextEffort,
      },
      locale,
    );
    commit({ race: { auditRolePresets: [updated] } });
  };

  const renderEmbeddedRoles = (roleList: readonly RemoteRaceRole[]): JSX.Element => (
    <RaceRoleConfigList
      embedded
      noDividers
      roles={roleList}
      values={race.roles}
      engines={engines}
      catalog={catalog}
      engineDefaults={engineDefaults}
      allowEmptyDefault
      showAgentPreset
      rowDataAttr="data-race-role"
      onChangeRole={(role, patch) =>
        commit({ race: { roles: { [role]: patch as Partial<RemoteRaceRoleDefault> } } })
      }
    />
  );

  return (
    <>
      <EngineCatalogDegradedNotice
        catalog={catalog}
        engineIds={catalogEngineIds}
        onRetry={onRetry}
        loading={catalogLoading}
      />
      {catalogError && !catalogLoading && !catalogDegraded && (
        <div className="mb-3 flex items-center justify-between gap-3 rounded-xl bg-bg-panel px-3.5 py-2 text-[11.5px] text-ink-faint">
          <span>{t('engineCatalogStale')}</span>
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              onRetry();
            }}
            className="shrink-0 font-medium text-accent transition active:scale-95"
          >
            {t('retry')}
          </button>
        </div>
      )}

      {/* 阶段 1：规划竞速 */}
      <Section
        title={t('raceStagePlanGroup')}
        extra={
          <div className="flex items-center gap-2 text-[11.5px] text-ink-soft">
            <span>{t('raceRacerCDefaultShortToggle')}</span>
            <Toggle
              checked={race.enableRacerC}
              ariaLabel={t('raceEnableCDefault')}
              onChange={(enableRacerC) => commit({ race: { enableRacerC } })}
            />
          </div>
        }
      >
        <div className="overflow-hidden rounded-2xl bg-bg-panel/75">
          {renderEmbeddedRoles(PLANNER_ROLES)}
        </div>
      </Section>

      {/* 阶段 2：初审与定稿 */}
      <Section title={t('raceStageJudgeGroup')}>
        <div className="overflow-hidden rounded-2xl bg-bg-panel/75">
          <div className="space-y-2 px-3 py-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="shrink-0 text-[12px] text-ink-soft">{t('racePreJudgeDefaultShort')}</span>
              <Segmented
                size="sm"
                value={currentMode}
                options={[
                  { id: 'off', label: t('raceFirePreJudgeOff') },
                  { id: 'suggest', label: t('raceFirePreJudgeSuggest') },
                  { id: 'designate', label: t('raceFirePreJudgeDesignate') },
                  { id: 'auto', label: t('raceFirePreJudgeAuto') },
                ]}
                onChange={(mode) => commit({ race: { defaultPreJudgeMode: mode as RemoteRaceDefaults['defaultPreJudgeMode'] } })}
              />
            </div>
            {(currentMode === 'suggest' || currentMode === 'auto') && (
              <div className="-mx-3">{renderEmbeddedRoles(['preJudge'])}</div>
            )}
            {currentMode === 'designate' && (
              <div className="py-0.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="shrink-0 text-[12px] text-ink-soft">{t('raceFireDesignateStrategy')}</span>
                  <MobileSelect<RemoteRaceAdoptStrategy | ''>
                    title={t('raceFireDesignateStrategy')}
                    value={validDefaultDesignateStrategy ?? ''}
                    options={strategyOptions}
                    onChange={(defaultDesignateStrategy) => {
                      if (defaultDesignateStrategy) commit({ race: { defaultDesignateStrategy } });
                    }}
                    textOverflow="fade"
                    className="max-w-[200px] border-0 bg-transparent px-1 py-0.5 text-[12px] font-normal text-ink"
                  />
                </div>
                {race.defaultDesignateStrategy && !validDefaultDesignateStrategy && (
                  <div className="mt-1 text-right text-[10.5px] text-warn">{t('raceDesignateNeedsReselect')}</div>
                )}
              </div>
            )}
          </div>
          <div style={{ borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' }}>
            {renderEmbeddedRoles(['judge'])}
          </div>
        </div>
      </Section>

      {/* 阶段 3：执行与审计 */}
      <Section
        title={t('raceStageBuildAuditGroup')}
        extra={
          <div className="flex shrink-0 items-center gap-2">
            <div className="flex items-center gap-1.5">
              <span className="text-[11px] text-ink-faint">{t('raceAuditorDefaultShort')}</span>
              <Segmented
                size="sm"
                value={String(activeAuditorSlots.length)}
                options={[1, 2, 3].map((n) => ({
                  id: String(n),
                  label: t('raceAuditorCountOption', { n }),
                }))}
                onChange={(id) => handleAuditorCountChange(Number(id) as 1 | 2 | 3)}
              />
            </div>
            <button
              type="button"
              data-mobile-settings-manage-audit-roles=""
              onClick={() => {
                haptics.impact('light');
                setManagerTargetId(null);
                setManagerOpen(true);
              }}
              className="inline-flex items-center gap-0.5 text-[11px] text-ink-soft transition active:opacity-70"
            >
              <span>{t('raceAuditorManagePresets')}</span>
              <ChevronRight size={12} />
            </button>
          </div>
        }
      >
        <div className="overflow-hidden rounded-2xl bg-bg-panel/75">
          <RaceRoleConfigList
            embedded
            noDividers
            inlineAuditRole
            roles={['builder', ...activeAuditorSlots]}
            values={{ ...race.roles, ...auditorValues }}
            engines={engines}
            catalog={catalog}
            engineDefaults={engineDefaults}
            allowEmptyDefault
            showAgentPreset
            active={!managerOpen}
            roleLabelOverrides={auditorLabelOverrides}
            auditRolePicker={auditRolePickers}
            rowDataAttr="data-race-role"
            onChangeRole={(role, patch) => {
              if (role === 'builder') {
                commit({ race: { roles: { [role]: patch as Partial<RemoteRaceRoleDefault> } } });
                return;
              }
              handleAuditorRoleChange(role, patch);
            }}
          />
          {incompleteDefaultPreset && (
            <div
              data-mobile-settings-audit-incomplete=""
              className="mx-3 mb-2 flex items-center justify-between gap-2 rounded-xl bg-warn/10 px-3 py-2 text-[11.5px] text-warn"
            >
              <span className="min-w-0 truncate">
                {t('raceAuditRoleLaunchIncompleteHint', {
                  name: incompleteDefaultPreset.name.trim() || t('raceAuditRoleUnnamed'),
                })}
              </span>
              <button
                type="button"
                onClick={() => {
                  haptics.impact('light');
                  setManagerTargetId(incompleteDefaultPreset.id);
                  setManagerOpen(true);
                }}
                className="shrink-0 whitespace-nowrap rounded-lg bg-bg/75 px-2 py-1 text-[11px] font-medium text-warn transition active:scale-95"
              >
                {t('raceAuditRoleGoComplete')}
              </button>
            </div>
          )}
          <div
            className="flex items-center justify-between gap-2 px-3 py-2"
            style={{ borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' }}
          >
            <span className="text-[12px] text-ink-soft">{t('raceRepairBudgetDefaultLabel')}</span>
            <RaceRepairRoundStepper
              options={RACE_MAX_REPAIR_OPTIONS}
              value={sanitizeRaceMaxRepairRounds(race.defaultMaxRepairRounds, DEFAULT_MAX_REPAIR_ROUNDS)}
              onChange={(rounds) => commit({ race: { defaultMaxRepairRounds: sanitizeRaceMaxRepairRounds(rounds) } })}
              ariaLabel={t('raceRepairBudgetDefaultLabel')}
              formatValue={(rounds) => t('raceRepairRoundOption', { n: rounds })}
            />
          </div>
        </div>
      </Section>

      <MobileAuditRoleManagerSheet
        open={managerOpen}
        onClose={() => {
          setManagerOpen(false);
          setManagerTargetId(null);
        }}
        rawPresets={rawAuditPresets}
        lang={locale}
        engines={engines}
        catalog={catalog}
        engineDefaults={engineDefaults}
        initialPresetId={managerTargetId}
        onCommit={(patch) => commit({ race: patch })}
      />
    </>
  );
}
