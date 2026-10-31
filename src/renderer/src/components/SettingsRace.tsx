/**
 * SettingsRace — 桌面设置页「赛马」分类配置面板（阵容与流程 + 各角色默认）。
 *
 * 与手机端 `RaceSettingsPanel` 读写同一份 `AppSettings.race`（契约 488）：
 * - 发起面板打开时以此预填；空模型/空档位代表跟随引擎默认模型 / 最大思考档；
 * - 执行者（Builder）支持预设 DSH 模式（standard / minimal），只读角色配 DSH 时展示只读标准模式锁形附翼（契约 261）。
 */

import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Lock } from 'lucide-react';

import { engineSupportsAgentPreset } from '@shared/engineCapabilities';
import { effortLabel } from '@shared/format';
import { withCurrent } from '@shared/modelCatalog';
import { RACE_ROLES, type RaceAdoptStrategy, type RacePreJudgeMode } from '@shared/race';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import type { AppSettings, EngineId, RaceRoleDefaultSetting } from '@shared/types';
import { adoptStrategyLabel, raceRoleKey, useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { DEFAULT_ENGINE_ORDER, ENGINE_LABELS, useEngineOrder } from './EngineIcon';
import { useRoleCatalogs } from './race/modelCatalogs';
import { Select } from './Select';
import { Tip } from './Tip';

function RaceSection({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section data-settings-section>
      <div data-settings-section-title className="mb-2 text-[12px] font-semibold text-ink-soft">
        {title}
      </div>
      {children}
    </section>
  );
}

export interface RacePaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

export function RacePane({ settings, commit }: RacePaneProps): JSX.Element {
  const t = useT();
  const { modelOptions, effortOptions } = useRoleCatalogs(true);
  const raceAvailability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const race = settings.race ?? { enableRacerC: false, roles: {} };

  const preJudgeTabRefs = useRef<Partial<Record<RacePreJudgeMode, HTMLButtonElement | null>>>({});
  const [preJudgePill, setPreJudgePill] = useState<{ left: number; top: number; width: number; height: number } | null>(null);
  const currentMode = (race.defaultPreJudgeMode ?? 'off') as RacePreJudgeMode;
  useLayoutEffect(() => {
    const el = preJudgeTabRefs.current[currentMode];
    if (!el) return;
    setPreJudgePill({ left: el.offsetLeft, top: el.offsetTop, width: el.offsetWidth, height: el.offsetHeight });
  }, [currentMode]);
  const defaultFallbackEngine = engineOrder[0] ?? DEFAULT_ENGINE_ORDER[0]!;

  const patchRole = (role: string, patch: Partial<RaceRoleDefaultSetting>): void => {
    const cur: RaceRoleDefaultSetting = race.roles[role] ?? { engine: defaultFallbackEngine, modelId: '', effort: '' };
    const next: RaceRoleDefaultSetting = { ...cur, ...patch };
    const normalizedPreset = sanitizeRaceRoleAgentPreset(role, next.engine, next.agentPreset);
    if (normalizedPreset) next.agentPreset = normalizedPreset;
    else delete next.agentPreset;
    commit({ race: { ...race, roles: { ...race.roles, [role]: next } } });
  };

  return (
    <div className="space-y-8">
      <RaceSection title={t('raceLineup')}>
        <label className="flex cursor-pointer select-none items-center justify-between gap-6">
          <div className="min-w-0 flex-1">
            <div className="text-body">{t('raceEnableCDefault')}</div>
            <div className="mt-0.5 text-[12px] text-ink-faint">{t('raceEnableCHint')}</div>
          </div>
          <input
            type="checkbox"
            checked={race.enableRacerC}
            onChange={(e) => commit({ race: { ...race, enableRacerC: e.target.checked } })}
          />
        </label>
        <div className="mt-4">
          <div className="text-body">{t('racePreJudgeDefaultMode')}</div>
          <div className="mt-0.5 text-[12px] text-ink-faint">{t('racePreJudgeDefaultModeHint')}</div>
          <div className="relative mt-2 flex items-center gap-1 rounded-xl border border-line bg-bg-panel p-1">
            {preJudgePill && (
              <div
                className="pointer-events-none absolute rounded-lg bg-bg shadow-sm transition-all duration-300 ease-out"
                style={{ left: preJudgePill.left, top: preJudgePill.top, width: preJudgePill.width, height: preJudgePill.height }}
              />
            )}
            {(['off', 'suggest', 'designate', 'auto'] as const).map((mode) => (
              <button
                key={mode}
                ref={(el) => {
                  preJudgeTabRefs.current[mode] = el;
                }}
                title={t(`racePreJudgeTooltip_${mode}`)}
                onClick={() => commit({ race: { ...race, defaultPreJudgeMode: mode } })}
                className={`relative flex-1 rounded-lg px-4 py-1.5 text-[12.5px] transition ${
                  currentMode === mode ? 'font-medium text-ink' : 'text-ink-soft hover:text-ink'
                }`}
              >
                <span className="grid">
                  <span aria-hidden className="invisible whitespace-nowrap font-medium [grid-area:1/1]">
                    {t(`racePreJudgeMode_${mode}`)}
                  </span>
                  <span className="whitespace-nowrap [grid-area:1/1]">{t(`racePreJudgeMode_${mode}`)}</span>
                </span>
              </button>
            ))}
          </div>
          {(currentMode === 'suggest' || currentMode === 'auto') &&
            (() => {
              const d: RaceRoleDefaultSetting = race.roles.preJudge ?? { engine: defaultFallbackEngine, modelId: '', effort: '' };
              const mOpts = modelOptions(d.engine);
              const effOpts = effortOptions(d.engine, d.modelId);
              const modelItems = withCurrent(
                [{ value: '', label: t('raceFollowEngineDefault') }, ...mOpts],
                d.modelId,
                (v) => ({ value: v, label: v }),
              );
              const showPresetReadonly = engineSupportsAgentPreset(d.engine);
              return (
                <div>
                  <div className="mt-2 grid grid-cols-[88px_1fr_1.4fr_110px] items-center gap-2">
                    <span className="text-[12.5px] font-medium text-ink">{t(raceRoleKey('preJudge'))}</span>
                    <Select
                      value={d.engine}
                      onChange={(v) => patchRole('preJudge', { engine: v as EngineId, modelId: '', effort: '' })}
                      className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
                    >
                      {engineOrder.map((eng) => (
                        <option key={eng} value={eng} disabled={raceAvailability ? !raceAvailability[eng] : false}>
                          {ENGINE_LABELS[eng]}
                          {raceAvailability && !raceAvailability[eng] ? t('raceNotInstalled') : ''}
                        </option>
                      ))}
                    </Select>
                    <Select
                      value={d.modelId}
                      onChange={(v) => patchRole('preJudge', { modelId: v, effort: '' })}
                      items={modelItems}
                      searchPlaceholder={t('ocSearchModel')}
                      className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent"
                    />
                    <Select
                      value={d.effort ?? ''}
                      onChange={(v) => patchRole('preJudge', { effort: v })}
                      disabled={effOpts.length === 0}
                      className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60"
                    >
                      <option value="">{t('raceEffortDefaultMax')}</option>
                      {effOpts.map((ef) => (
                        <option key={ef} value={ef}>
                          {effortLabel(ef)}
                        </option>
                      ))}
                    </Select>
                  </div>
                  {showPresetReadonly && (
                    <div className="mt-1.5 grid grid-cols-[88px_1fr] items-center gap-2">
                      <span />
                      <Tip content={t('raceDshPresetLockedWhy')}>
                        <span className="flex w-fit cursor-help items-center gap-2 text-[11px] text-ink-faint">
                          <span className="shrink-0">{t('agentPreset')}</span>
                          <span className="flex items-center gap-1 rounded-md border border-line bg-bg-panel px-2 py-0.5">
                            {t('agentPresetStandard')}
                            <Lock size={10} />
                          </span>
                        </span>
                      </Tip>
                    </div>
                  )}
                </div>
              );
            })()}
          {currentMode === 'designate' &&
            (() => {
              const letters = ['A', 'B', ...(race.enableRacerC ? ['C'] : [])];
              const strategies: RaceAdoptStrategy[] = [
                ...letters.map((l) => `adopt${l}` as RaceAdoptStrategy),
                ...letters.map((l) => `prefer${l}` as RaceAdoptStrategy),
              ];
              const selected = race.defaultDesignateStrategy;
              return (
                <div className="mt-2">
                  <div className="mb-1.5 text-[12px] font-medium text-ink-soft">{t('raceDesignateStrategyLabel')}</div>
                  <div className={`grid gap-2 ${race.enableRacerC ? 'grid-cols-3' : 'grid-cols-2'}`}>
                    {strategies.map((st) => (
                      <button
                        key={st}
                        onClick={() => commit({ race: { ...race, defaultDesignateStrategy: st } })}
                        className={`rounded-xl border px-3 py-2 text-[12px] transition ${
                          selected === st
                            ? 'border-accent bg-accent-soft font-semibold text-accent'
                            : 'border-line bg-bg-input text-ink-soft hover:bg-bg-hover hover:text-ink'
                        }`}
                      >
                        {adoptStrategyLabel(t, st)}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })()}
        </div>
      </RaceSection>

      <RaceSection title={t('raceRoleDefaults')}>
        <div className="mb-1.5 grid grid-cols-[88px_1fr_1.4fr_110px] gap-2 px-1 text-[10.5px] font-semibold uppercase tracking-wider text-ink-faint">
          <span>{t('raceColRole')}</span>
          <span>{t('engine')}</span>
          <span>{t('model')}</span>
          <span>{t('effort')}</span>
        </div>
        {RACE_ROLES.map((role) => {
          const d: RaceRoleDefaultSetting = race.roles[role] ?? { engine: defaultFallbackEngine, modelId: '', effort: '' };
          const mOpts = modelOptions(d.engine);
          const effOpts = effortOptions(d.engine, d.modelId);
          const modelItems = withCurrent(
            [{ value: '', label: t('raceFollowEngineDefault') }, ...mOpts],
            d.modelId,
            (v) => ({ value: v, label: v }),
          );
          const showPreset = role === 'builder' && engineSupportsAgentPreset(d.engine);
          const showPresetReadonly = role !== 'builder' && engineSupportsAgentPreset(d.engine);
          return (
            <div key={role}>
              <div className="mb-1.5 grid grid-cols-[88px_1fr_1.4fr_110px] items-center gap-2">
                <span className="text-[12.5px] font-medium text-ink">{t(raceRoleKey(role))}</span>
                <Select
                  value={d.engine}
                  onChange={(v) => patchRole(role, { engine: v as EngineId, modelId: '', effort: '' })}
                  className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
                >
                  {engineOrder.map((eng) => (
                    <option key={eng} value={eng} disabled={raceAvailability ? !raceAvailability[eng] : false}>
                      {ENGINE_LABELS[eng]}
                      {raceAvailability && !raceAvailability[eng] ? t('raceNotInstalled') : ''}
                    </option>
                  ))}
                </Select>
                <Select
                  value={d.modelId}
                  onChange={(v) => patchRole(role, { modelId: v, effort: '' })}
                  items={modelItems}
                  searchPlaceholder={t('ocSearchModel')}
                  className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 font-mono text-[12px] text-ink-soft outline-none transition focus:border-accent"
                />
                <Select
                  value={d.effort ?? ''}
                  onChange={(v) => patchRole(role, { effort: v })}
                  disabled={effOpts.length === 0}
                  className="rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent disabled:opacity-60"
                >
                  <option value="">{t('raceEffortDefaultMax')}</option>
                  {effOpts.map((ef) => (
                    <option key={ef} value={ef}>
                      {effortLabel(ef)}
                    </option>
                  ))}
                </Select>
              </div>
              {showPreset && (
                <div className="mb-1.5 grid grid-cols-[88px_1fr] items-center gap-2">
                  <span />
                  <Tip content={t('agentPresetLocked')}>
                    <label className="flex items-center gap-2">
                      <span className="shrink-0 text-[11px] text-ink-faint">{t('agentPreset')}</span>
                      <Select
                        value={d.agentPreset ?? 'standard'}
                        onChange={(v) => patchRole(role, { agentPreset: v })}
                        className="min-w-0 rounded-lg border border-line bg-bg-input px-2 py-1.5 text-[12px] text-ink-soft outline-none transition focus:border-accent"
                      >
                        <option value="standard">{t('agentPresetStandard')}</option>
                        <option value="minimal">{t('agentPresetMinimal')}</option>
                      </Select>
                    </label>
                  </Tip>
                </div>
              )}
              {showPresetReadonly && (
                <div className="mb-1.5 grid grid-cols-[88px_1fr] items-center gap-2">
                  <span />
                  <Tip content={t('raceDshPresetLockedWhy')}>
                    <span className="flex w-fit cursor-help items-center gap-2 text-[11px] text-ink-faint">
                      <span className="shrink-0">{t('agentPreset')}</span>
                      <span className="flex items-center gap-1 rounded-md border border-line bg-bg-panel px-2 py-0.5">
                        {t('agentPresetStandard')}
                        <Lock size={10} />
                      </span>
                    </span>
                  </Tip>
                </div>
              )}
            </div>
          );
        })}
        <p className="mt-2 text-[11.5px] leading-5 text-ink-faint">{t('racePaneHint')}</p>
      </RaceSection>
    </div>
  );
}
