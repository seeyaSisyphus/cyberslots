/**
 * SettingsVerboseTranscript — 设置「通用」页的「详细过程（CLI 风格）」卡。
 *
 * 结构（按执行规格）：标题 → 一行常驻说明 → 「全部引擎」总开关 → 逐引擎一行。
 * 「全部引擎」不单独存字段，它只是 UI 动作（把所有引擎一起写 true/false）；
 * 显示态由各引擎值推导（全开 = 开，全关/部分开 = 关，并附「已开启 N/M」小字）。
 *
 * 单独成文件而不是塞进 SettingsView：那一页已近 2000 行（arch-budget 棘轮），
 * 新功能一律以受控子卡引入。判据/消毒真源在 `@shared/transcriptFold`。
 */
import type { ReactNode } from 'react';

import type { EngineId } from '@shared/types';
import { setAllVerbose, verboseMasterState } from '@shared/transcriptFold';

import { useT } from '../i18n';
import { EngineIcon, engineLabel, useEngineOrder } from './EngineIcon';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';
import { Section, type PaneProps } from './SettingsPrimitives';

/** 整行可点：外层负责点击/键盘，内层控件自行 stopPropagation 复用同一回调。 */
function RowHitArea({ onActivate, children }: { onActivate: () => void; children: ReactNode }): JSX.Element {
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={onActivate}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        onActivate();
      }}
      className="cursor-pointer"
    >
      {children}
    </div>
  );
}

/** 内层控件热区：拦住冒泡，避免「点开关 = 触发两次」（行 + 控件各一次）。 */
function ControlSlot({ children }: { children: ReactNode }): JSX.Element {
  return (
    <span
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => e.stopPropagation()}
      className="inline-flex"
    >
      {children}
    </span>
  );
}

export function VerboseTranscriptCard({ settings, commit }: PaneProps): JSX.Element {
  const t = useT();
  const engines = useEngineOrder();
  const map = settings.verboseTranscript ?? {};
  const master = verboseMasterState(map, engines);

  const applyAll = (on: boolean): void => {
    commit({ verboseTranscript: setAllVerbose(engines, on) });
  };
  /** 写入时整表提交（setting 字段是整表，按引擎浅覆盖）。 */
  const applyEngine = (engine: EngineId, on: boolean): void => {
    commit({ verboseTranscript: { ...map, [engine]: on } });
  };

  return (
    <Section title={t('verboseTranscriptTitle')}>
      {/* 常驻说明（不进 ⓘ）：这条开关改变的是整页观感，必须先说清楚再让用户拨。 */}
      <p className="mb-2 text-[12px] leading-5 text-ink-faint">{t('verboseTranscriptHint')}</p>
      <SettingGroup>
        <RowHitArea onActivate={() => applyAll(!master.all)}>
          <SettingRow
            label={t('verboseTranscriptAllEngines')}
            status={
              <span className="text-[11.5px] leading-4 text-ink-faint" data-verbose-master-count>
                {t('verboseTranscriptMasterCount', { on: master.on, total: master.total })}
              </span>
            }
          >
            <ControlSlot>
              <Toggle
                checked={master.all}
                onChange={applyAll}
                ariaLabel={t('verboseTranscriptAllEngines')}
              />
            </ControlSlot>
          </SettingRow>
        </RowHitArea>
        {engines.map((engine) => (
          <RowHitArea key={engine} onActivate={() => applyEngine(engine, map[engine] !== true)}>
            <SettingRow
              label={
                <span className="flex items-center gap-2">
                  <EngineIcon engine={engine} size={14} />
                  <span>{engineLabel(engine)}</span>
                </span>
              }
            >
              <ControlSlot>
                <Toggle
                  checked={map[engine] === true}
                  onChange={(on) => applyEngine(engine, on)}
                  ariaLabel={engineLabel(engine)}
                />
              </ControlSlot>
            </SettingRow>
          </RowHitArea>
        ))}
      </SettingGroup>
    </Section>
  );
}
