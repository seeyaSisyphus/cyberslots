import type { ReactNode } from 'react';

import { DEFAULT_MAX_REPAIR_ROUNDS, RACE_MAX_REPAIR_OPTIONS, RACE_ROLES, sanitizeRaceMaxRepairRounds, type RaceMaxRepairRounds } from '@shared/race';
import { RACE_ADOPT_STRATEGIES } from '@shared/raceSettings';
import { BrandSpinner } from './BrandSpinner';
import { EngineCatalogDegradedNotice } from './EngineCatalogDegradedNotice';
import { RaceRoleConfigList } from './race/RaceRoleConfigList';
import { MobileSelect, type SelectOption } from './SelectSheet';
import { Segmented } from './Segmented';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';
import { haptics } from '../services/haptics';
import { useRemoteStore } from '../store/remoteStore';
import { useT, type MobileMsgKey } from '../i18n';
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
  preferA: 'raceAdoptPreferA',
  preferB: 'raceAdoptPreferB',
  preferC: 'raceAdoptPreferC',
};

function Section({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section className="mt-5 first:mt-1">
      <div className="mb-2 px-1 text-[12px] font-semibold text-ink-soft">{title}</div>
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
  const engineDefaults = useRemoteStore((s) => s.settings?.engineDefaults);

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
    ...RACE_ROLES.filter((role) => role !== 'racerC' || race.enableRacerC),
    ...(currentMode === 'suggest' || currentMode === 'auto' ? ['preJudge' as const] : []),
  ].map((role) => role === 'preJudge'
    ? race.roles.preJudge?.engine ?? race.roles.judge?.engine
    : race.roles[role]?.engine)
    .filter((id): id is NonNullable<typeof id> => Boolean(id));
  const catalogDegraded = catalogEngineIds.some((id) => catalog[id]?.modelsDegraded === true || !catalog[id]);
  const strategies = RACE_ADOPT_STRATEGIES.filter((strategy) => race.enableRacerC || !strategy.endsWith('C'));
  const strategyOptions: SelectOption<RemoteRaceAdoptStrategy>[] = strategies.map((strategy) => ({
    value: strategy,
    label: t(STRATEGY_LABEL_KEYS[strategy]),
  }));
  const renderRoleList = (roleList: readonly RemoteRaceRole[]): JSX.Element => (
    <RaceRoleConfigList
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
      <Section title={t('raceRoleDefaults')}>
        {renderRoleList(RACE_ROLES)}
        <SettingGroup className="mt-2.5">
          <SettingRow label={t('raceEnableCDefault')}>
            <Toggle
              checked={race.enableRacerC}
              ariaLabel={t('raceEnableCDefault')}
              onChange={(enableRacerC) => commit({ race: { enableRacerC } })}
            />
          </SettingRow>
          <div className="px-4 py-3">
            <div className="text-[13px] font-medium leading-snug text-ink">{t('raceRepairBudgetDefaultLabel')}</div>
            <div className="mt-0.5 text-[11px] leading-snug text-ink-faint">{t('raceRepairBudgetDefaultHint')}</div>
            <Segmented
              fullWidth
              className="mt-2.5 w-full"
              value={String(sanitizeRaceMaxRepairRounds(race.defaultMaxRepairRounds, DEFAULT_MAX_REPAIR_ROUNDS))}
              options={RACE_MAX_REPAIR_OPTIONS.map((rounds) => ({
                id: String(rounds),
                label: t('raceRepairRoundOption', { n: rounds }),
              }))}
              onChange={(id) => commit({ race: { defaultMaxRepairRounds: Number(id) as RaceMaxRepairRounds } })}
            />
          </div>
        </SettingGroup>
      </Section>

      <Section title={t('raceFirePreJudgeLabel')}>
        <SettingGroup>
          <div className="px-4 py-3">
            <div className="text-[13px] font-medium leading-snug text-ink">{t('racePreJudgeDefaultMode')}</div>
            <Segmented
              fullWidth
              className="mt-2.5 w-full"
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
          {currentMode === 'designate' && (
            <SettingRow label={t('raceFireDesignateStrategy')}>
              <MobileSelect<RemoteRaceAdoptStrategy>
                title={t('raceFireDesignateStrategy')}
                value={race.defaultDesignateStrategy ?? 'adoptA'}
                options={strategyOptions}
                onChange={(defaultDesignateStrategy) => commit({ race: { defaultDesignateStrategy } })}
                textOverflow="fade"
                className="w-full min-w-[170px] max-w-[220px]"
              />
            </SettingRow>
          )}
        </SettingGroup>
        {(currentMode === 'suggest' || currentMode === 'auto') && (
          <div className="mt-2.5">{renderRoleList(['preJudge'])}</div>
        )}
      </Section>
    </>
  );
}
