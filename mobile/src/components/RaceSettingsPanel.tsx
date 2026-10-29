import type { ReactNode } from 'react';

import { claudeModelLabel } from '@shared/claudeModelLabels';
import { modelOptionsFromWire, type WireModelOption } from '@shared/modelCatalog';
import { isFrozenEngine } from '@shared/engineCapabilities';
import { RACE_ROLES } from '@shared/race';
import { RACE_ADOPT_STRATEGIES } from '@shared/raceSettings';
import { engineDisplayLabel, type EngineId as SharedEngineId } from '@shared/types';
import { BrandSpinner } from './BrandSpinner';
import { EngineIcon } from './EngineIcon';
import { MobileSelect, type SelectOption } from './SelectSheet';
import { Segmented } from './Segmented';
import { haptics } from '../services/haptics';
import { useLocale, useT, type MobileMsgKey } from '../i18n';
import type {
  EngineInfo,
  PublicSettingsPatch,
  RemoteEngineSettingsCatalog,
  RemoteRaceAdoptStrategy,
  RemoteRaceDefaults,
  RemoteRaceRole,
  RemoteRaceRoleDefault,
} from '../rpc/protocol';

const ROLE_LABEL_KEYS: Record<RemoteRaceRole, MobileMsgKey> = {
  racerA: 'raceRoleRacerA',
  racerB: 'raceRoleRacerB',
  racerC: 'raceRoleRacerC',
  judge: 'raceRoleJudge',
  builder: 'raceRoleBuilder',
  auditor: 'raceRoleAuditor',
  preJudge: 'raceRolePreJudge',
};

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
  const [locale] = useLocale();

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
  const patchRole = (role: RemoteRaceRole, patch: Partial<RemoteRaceRoleDefault>): void => {
    commit({ race: { roles: { [role]: patch } } });
  };
  const roleOptions = (cfg: RemoteRaceRoleDefault): {
    engines: SelectOption[];
    models: SelectOption[];
    efforts: SelectOption[];
    frozen: boolean;
  } => {
    const frozen = isFrozenEngine(cfg.engine as SharedEngineId);
    const engineOptions: SelectOption[] = engines
      .filter((entry) => !isFrozenEngine(entry.id as SharedEngineId))
      .map((entry) => ({
        value: entry.id,
        label: entry.available ? entry.label : `${entry.label}${t('raceNotInstalled')}`,
        disabled: !entry.available,
      }));
    if (!engineOptions.some((option) => option.value === cfg.engine)) {
      engineOptions.unshift({ value: cfg.engine, label: engineDisplayLabel(cfg.engine), disabled: true });
    }

    const catalogEntry = catalog[cfg.engine];
    const modelEntries = catalogEntry?.models ?? [];
    const isClaudeCatalog = !!catalogEntry && catalogEntry === catalog.claude;
    const claudeLabels = isClaudeCatalog ? catalogEntry.modelLabels : undefined;
    /** 选项派生收口到 `@shared/modelCatalog`：wire 的预拼长名剥成短名、按 wire
     *  `provider`/`providerLabel` 出组头、当前值即使被隐藏/目录已删也保留。
     *  与对话内「模型 & 思考深度」抽屉、赛马发令/调整、定时任务同一份实现
     *  （此前这里平铺长名、无组头、当前值在末位 —— 与对话内列表分叉）。 */
    const wireModels: WireModelOption[] = modelEntries.map((model) => ({
      value: model.value,
      label: isClaudeCatalog ? claudeModelLabel(model.value, claudeLabels?.[model.value], locale) : model.label,
      provider: model.provider,
      providerLabel: model.providerLabel,
    }));
    const models: SelectOption[] = [
      // 哨兵「跟随引擎默认」恒在首位（`withCurrent` 的哨兵规则：当前值插在其后）。
      { value: '', label: t('raceFollowEngineDefault') },
      ...modelOptionsFromWire(wireModels, {
        current: cfg.modelId,
        sentinelValue: '',
        labelFor: (value) =>
          isClaudeCatalog ? claudeModelLabel(value, claudeLabels?.[value], locale) : value,
      }),
    ];

    const selectedModel = cfg.modelId ? modelEntries.find((model) => model.value === cfg.modelId) : undefined;
    const effortValues = cfg.modelId ? (selectedModel?.efforts ?? []) : (catalogEntry?.defaultEfforts ?? []);
    const efforts: SelectOption[] = effortValues.map((effort) => ({ value: effort, label: effort }));
    if (cfg.effort && !efforts.some((option) => option.value === cfg.effort)) {
      efforts.push({ value: cfg.effort, label: cfg.effort });
    }
    efforts.unshift({ value: '', label: t('raceEffortDefaultMax') });
    return { engines: engineOptions, models, efforts, frozen };
  };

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
        <Group>
          {roles.map((role) => {
            const cfg: RemoteRaceRoleDefault = race.roles[role] ?? { engine: 'codex', modelId: '', effort: '' };
            const options = roleOptions(cfg);
            return (
              <div key={role} data-race-role={role} className="px-4 py-3">
                <div className="flex items-center gap-2 text-[13px] font-medium text-ink">
                  <EngineIcon engine={cfg.engine} size={15} className="shrink-0" />
                  <span>{t(ROLE_LABEL_KEYS[role])}</span>
                </div>
                <div className="mt-2.5 grid grid-cols-[minmax(0,0.9fr)_minmax(0,1.25fr)_minmax(0,1fr)] gap-2">
                  <MobileSelect
                    title={`${t(ROLE_LABEL_KEYS[role])} · ${t('engine')}`}
                    value={cfg.engine}
                    options={options.engines}
                    disabled={options.frozen}
                    onChange={(engine) => patchRole(role, { engine: engine as SharedEngineId, modelId: '', effort: '' })}
                    placeholder={engineDisplayLabel(cfg.engine)}
                    searchPlaceholder={t('engineSearchPlaceholder')}
                    textOverflow="fade"
                    className="w-full"
                  />
                  <MobileSelect
                    title={`${t(ROLE_LABEL_KEYS[role])} · ${t('model')}`}
                    value={cfg.modelId}
                    options={options.models}
                    disabled={options.frozen}
                    onChange={(modelId) => patchRole(role, { modelId, effort: '' })}
                    placeholder={t('raceFollowEngineDefault')}
                    searchPlaceholder={t('modelSearchPlaceholder')}
                    textOverflow="fade"
                    className="w-full"
                    listStyle="model"
                  />
                  <MobileSelect
                    title={`${t(ROLE_LABEL_KEYS[role])} · ${t('thinking')}`}
                    value={cfg.effort ?? ''}
                    options={options.efforts}
                    disabled={options.frozen || options.efforts.length <= 1}
                    onChange={(effort) => patchRole(role, { effort })}
                    placeholder={t('raceEffortDefaultMax')}
                    textOverflow="fade"
                    className="w-full"
                  />
                </div>
              </div>
            );
          })}
        </Group>
        <p className="mt-2 px-1 text-[11.5px] leading-5 text-ink-faint">{t('racePaneHint')}</p>
      </Section>
    </>
  );
}
