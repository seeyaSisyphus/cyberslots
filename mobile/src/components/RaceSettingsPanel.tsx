import type { ReactNode } from 'react';

import { RACE_ROLES } from '@shared/race';
import { RACE_ADOPT_STRATEGIES } from '@shared/raceSettings';
import { BrandSpinner } from './BrandSpinner';
import { RaceRoleConfigList } from './race/RaceRoleConfigList';
import { MobileSelect, type SelectOption } from './SelectSheet';
import { Segmented } from './Segmented';
import { haptics } from '../services/haptics';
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

function Group({ children }: { children: ReactNode }): JSX.Element {
  return (
    <div className="divide-y divide-[color-mix(in_srgb,var(--line)_40%,transparent)] overflow-hidden rounded-2xl bg-bg-panel/75">
      {children}
    </div>
  );
}

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }): JSX.Element {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium leading-snug text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-[11.5px] leading-normal text-ink-faint">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function Toggle({ checked, onChange }: { checked: boolean; onChange: (value: boolean) => void }): JSX.Element {
  return (
    <button
      type="button"
      aria-pressed={checked}
      onClick={() => {
        haptics.impact('light');
        onChange(!checked);
      }}
      className="h-5 w-9 shrink-0 rounded-full transition active:scale-95"
      style={{ background: checked ? 'var(--accent)' : 'var(--bg-active)' }}
    >
      <span
        className="block h-4 w-4 rounded-full bg-white shadow-sm transition"
        style={{ transform: checked ? 'translateX(18px)' : 'translateX(2px)' }}
      />
    </button>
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
  const roles: RemoteRaceRole[] = [
    ...RACE_ROLES,
    ...(currentMode === 'suggest' || currentMode === 'auto' ? (['preJudge'] as const) : []),
  ];
  const strategies = RACE_ADOPT_STRATEGIES.filter((strategy) => race.enableRacerC || !strategy.endsWith('C'));
  const strategyOptions: SelectOption<RemoteRaceAdoptStrategy>[] = strategies.map((strategy) => ({
    value: strategy,
    label: t(STRATEGY_LABEL_KEYS[strategy]),
  }));

  return (
    <>
      {catalogError && (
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
      <Section title={t('raceLineup')}>
        <Group>
          <Row label={t('raceEnableCDefault')} hint={t('raceEnableCHint')}>
            <Toggle checked={race.enableRacerC} onChange={(enableRacerC) => commit({ race: { enableRacerC } })} />
          </Row>
          <div className="px-4 py-3">
            <div className="text-[13px] font-medium leading-snug text-ink">{t('racePreJudgeDefaultMode')}</div>
            <div className="mt-0.5 text-[11.5px] leading-normal text-ink-faint">{t('racePreJudgeDefaultModeHint')}</div>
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
            <Row label={t('raceFireDesignateStrategy')}>
              <MobileSelect<RemoteRaceAdoptStrategy>
                title={t('raceFireDesignateStrategy')}
                value={race.defaultDesignateStrategy ?? 'adoptA'}
                options={strategyOptions}
                onChange={(defaultDesignateStrategy) => commit({ race: { defaultDesignateStrategy } })}
                textOverflow="fade"
                className="w-full min-w-[170px] max-w-[220px]"
              />
            </Row>
          )}
        </Group>
      </Section>

      <Section title={t('raceRoleDefaults')}>
        <RaceRoleConfigList
          roles={roles}
          values={race.roles}
          engines={engines}
          catalog={catalog}
          allowEmptyDefault
          showAgentPreset
          variant="grouped"
          rowDataAttr="data-race-role"
          onChangeRole={(role, patch) =>
            commit({ race: { roles: { [role]: patch as Partial<RemoteRaceRoleDefault> } } })
          }
        />
        <p className="mt-2 px-1 text-[11.5px] leading-5 text-ink-faint">{t('racePaneHint')}</p>
      </Section>
    </>
  );
}
