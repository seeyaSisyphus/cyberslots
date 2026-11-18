/**
 * SettingsRace — 桌面设置页「赛马」分类配置面板（阵容与流程 + 各角色默认）。
 *
 * 与手机端 `RaceSettingsPanel` 读写同一份 `AppSettings.race`（契约 488）：
 * - 发起面板打开时以此预填；空模型/空档位代表跟随引擎默认模型 / 最大思考档；
 * - 执行者（Builder）支持预设 DSH 模式（standard / minimal），只读角色配 DSH 时展示只读标准模式锁形附翼（契约 261）。
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { RACE_ROLES, type RaceAdoptStrategy, type RacePreJudgeMode, type RaceRole } from '@shared/race';
import { sanitizeRaceRoleAgentPreset } from '@shared/raceSettings';
import type { AppSettings, RaceRoleDefaultSetting } from '@shared/types';
import { adoptStrategyLabel, useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import { needsPiCatalog } from '../store/piCatalogLoader';
import { DEFAULT_ENGINE_ORDER, useEngineOrder } from './EngineIcon';
import { useEngineCatalogs } from '../hooks/useEngineCatalogs';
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
  const { modelOptions, effortOptions } = useEngineCatalogs(true);
  const raceAvailability = useChatStore((s) => s.engineAvailability);
  const piModels = useChatStore((s) => s.piModels);
  const loadPiCatalog = useChatStore((s) => s.loadPiCatalog);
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

  // 各角色当前值（未配置的角色用引擎默认占位，与旧内联实现同口径）。
  const roleValues = RACE_ROLES.reduce<Partial<Record<RaceRole, RaceRoleRowValue>>>((acc, role) => {
    acc[role] = race.roles[role] ?? { engine: defaultFallbackEngine, modelId: '', effort: '' };
    return acc;
  }, {});
  const needsPi =
    needsPiCatalog(race.roles.preJudge?.engine) ||
    Object.values(roleValues).some((r) => needsPiCatalog(r?.engine));
  useEffect(() => {
    if (piModels.length > 0 || !needsPi) return;
    void loadPiCatalog();
  }, [piModels.length, needsPi, loadPiCatalog]);
  /** 设置面：空模型/空档位 = 跟随引擎默认，故换引擎/模型时清空这两项。 */
  const onRowChange = (role: RaceRole, p: Partial<RaceRoleRowValue>): void => {
    if (p.engine !== undefined) {
      patchRole(role, { engine: p.engine, modelId: '', effort: '' });
      return;
    }
    if (p.modelId !== undefined) {
      patchRole(role, { modelId: p.modelId, effort: '' });
      return;
    }
    patchRole(role, p);
  };

  return (
    <div className="space-y-6">
      <RaceSection title={t('raceLineup')}>
        <SettingGroup>
          <SettingRow label={t('raceEnableCDefault')}>
            <Toggle
              checked={race.enableRacerC}
              onChange={(enableRacerC) => commit({ race: { ...race, enableRacerC } })}
            />
          </SettingRow>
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
              <RaceRoleRows
                roles={['preJudge']}
                values={{ preJudge: race.roles.preJudge ?? { engine: defaultFallbackEngine, modelId: '', effort: '' } }}
                modelOptions={modelOptions}
                effortOptions={effortOptions}
                engineOrder={engineOrder}
                availability={raceAvailability}
                mode="followDefault"
                onChange={onRowChange}
              />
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

      <RaceSection title={t('raceRoleDefaults')}>
        <RaceRoleColumns />
        <RaceRoleRows
          roles={RACE_ROLES}
          values={roleValues}
          modelOptions={modelOptions}
          effortOptions={effortOptions}
          engineOrder={engineOrder}
          availability={raceAvailability}
          mode="followDefault"
          onChange={onRowChange}
        />
      </RaceSection>
    </div>
  );
}
