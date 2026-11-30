/**
 * SettingsRace — 桌面设置页「赛马」分类配置面板（各角色默认 + AI 初审，顺序对齐发起赛马）。
 *
 * 与手机端 `RaceSettingsPanel` 读写同一份 `AppSettings.race`（契约 488）：
 * - 发起面板打开时以此预填；空模型/空档位表示跟随「引擎设置默认 → 模型目录默认 → 最高档」；
 * - 执行者（Builder）支持预设 DSH 模式（standard / minimal），只读角色配 DSH 时展示只读标准模式锁形附翼（契约 261）。
 */

import { useCallback, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';

import {
  DEFAULT_MAX_REPAIR_ROUNDS,
  RACE_MAX_REPAIR_OPTIONS,
  RACE_ROLES,
  sanitizeRaceMaxRepairRounds,
  type RaceAdoptStrategy,
  type RacePreJudgeMode,
  type RaceRole,
} from '@shared/race';
import type { AppSettings, RaceRoleDefaultSetting } from '@shared/types';
import { adoptStrategyLabel, useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { DEFAULT_ENGINE_ORDER, useEngineOrder } from './EngineIcon';
import { applyFollowDefaultRolePatch, useEngineRoleSelection } from '../hooks/useEngineRoleSelection';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';
import { Tip } from './Tip';
import { RaceRoleColumns, RaceRoleRows, type RaceRoleRowValue } from './race/RaceRoleRows';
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
  const raceAvailability = useChatStore((s) => s.engineAvailability);
  const engineOrder = useEngineOrder();
  const race = settings.race ?? { enableRacerC: false, roles: {} };
  const watchedEngines = useMemo(
    () => [race.roles.preJudge?.engine, ...RACE_ROLES.map((r) => race.roles[r]?.engine)],
    [race.roles],
  );
  const { modelOptions, resolveTarget } = useEngineRoleSelection({ enabled: true, engines: watchedEngines });
  // 与发令物化对齐：目录内明确无思考档的模型清除陈旧 effort，有档位或目录外模型保留原值。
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

  // 各角色当前值（未配置的角色用引擎默认占位，与旧内联实现同口径）。
  const roleValues = RACE_ROLES.reduce<Partial<Record<RaceRole, RaceRoleRowValue>>>((acc, role) => {
    acc[role] = race.roles[role] ?? { engine: defaultFallbackEngine, modelId: '', effort: '' };
    return acc;
  }, {});
  /** 设置面：选回当前引擎默认模型/思考深度时归一为空串（随引擎设置联动），显式覆盖则按实值保存。 */
  const onRowChange = (role: RaceRole, p: Partial<RaceRoleRowValue>): void => {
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

  const renderRoleRows = (roles: readonly RaceRole[], values: Partial<Record<RaceRole, RaceRoleRowValue>>): JSX.Element => (
    <RaceRoleRows
      roles={roles}
      values={values}
      modelOptions={modelOptions}
      resolveTarget={resolveRaceSettingsTarget}
      engineOrder={engineOrder}
      availability={raceAvailability}
      onChange={onRowChange}
    />
  );

  return (
    <div className="space-y-6">
      <RaceSection title={t('raceRoleDefaults')}>
        <RaceRoleColumns />
        {renderRoleRows(RACE_ROLES, roleValues)}
        <SettingGroup className="mt-2">
          <SettingRow label={t('raceEnableCDefault')}>
            <Toggle
              checked={race.enableRacerC}
              ariaLabel={t('raceEnableCDefault')}
              onChange={(enableRacerC) => commit({ race: { ...race, enableRacerC } })}
            />
          </SettingRow>
          <SettingRow label={t('raceRepairBudgetDefaultLabel')} hint={t('raceRepairBudgetDefaultHint')}>
            <div
              role="radiogroup"
              aria-label={t('raceRepairBudgetDefaultLabel')}
              className="inline-flex items-center gap-0.5 rounded-xl border border-line bg-bg-panel p-0.5"
            >
              {RACE_MAX_REPAIR_OPTIONS.map((rounds) => {
                const active =
                  sanitizeRaceMaxRepairRounds(race.defaultMaxRepairRounds, DEFAULT_MAX_REPAIR_ROUNDS) === rounds;
                return (
                  <button
                    key={rounds}
                    type="button"
                    role="radio"
                    aria-checked={active}
                    data-race-repair-default={rounds}
                    onClick={() => commit({ race: { ...race, defaultMaxRepairRounds: rounds } })}
                    className={`rounded-lg px-2.5 py-1 text-[12px] transition ${
                      active ? 'bg-bg font-semibold text-ink shadow-sm' : 'text-ink-soft hover:text-ink'
                    }`}
                  >
                    {t('raceRepairRoundOption', { n: rounds })}
                  </button>
                );
              })}
            </div>
          </SettingRow>
        </SettingGroup>
      </RaceSection>

      <RaceSection title={t('racePreJudgeLabel')}>
        <SettingGroup>
          <div data-settings-row className="px-4 py-3">
            <div className="text-ui font-medium">{t('racePreJudgeDefaultMode')}</div>
            <div className="seg-track relative mt-2 flex items-center gap-1 rounded-xl border border-line bg-bg-panel p-1">
              {preJudgePill && (
                <div
                  className="seg-pill pointer-events-none absolute rounded-lg bg-bg shadow-sm transition-all duration-200 ease-spring"
                  style={{ left: preJudgePill.left, top: preJudgePill.top, width: preJudgePill.width, height: preJudgePill.height }}
                />
              )}
              {(['off', 'suggest', 'designate', 'auto'] as const).map((mode) => (
                <Tip key={mode} content={t(`racePreJudgeTooltip_${mode}`)}>
                  <button
                    ref={(el) => {
                      preJudgeTabRefs.current[mode] = el;
                    }}
                    data-active={currentMode === mode}
                    onClick={() => commit({ race: { ...race, defaultPreJudgeMode: mode } })}
                    className={`relative flex-1 rounded-lg px-4 py-1.5 text-[12.5px] transition ${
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
            {(currentMode === 'suggest' || currentMode === 'auto') && (
              <div className="mt-2">
                {renderRoleRows(['preJudge'], {
                  preJudge: race.roles.preJudge ?? { engine: defaultFallbackEngine, modelId: '', effort: '' },
                })}
              </div>
            )}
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
        </SettingGroup>
      </RaceSection>
    </div>
  );
}
