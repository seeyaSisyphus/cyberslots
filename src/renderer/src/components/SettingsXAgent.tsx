/**
 * SettingsXAgent — 设置页「工具」分类下的跨引擎子代理（cyberslots-agents）配置模块。
 *
 * 注意依赖方向：只消费 `./SettingRow` 与 `@shared/*` / `../i18n`，不回引 `./SettingsView`，
 * 避免触发 `check-deps` D7 循环依赖守卫；支持引擎名单全由 `ENGINE_LABELS` +
 * `isCallerEngineSupportedForXAgent` 动态推导，不硬编码引擎字面量。
 */

import { useEffect, useState } from 'react';

import { ENGINE_LABELS, type AppSettings, type EngineId } from '@shared/types';
import {
  DEFAULT_XAGENT_SETTINGS,
  sanitizeXAgentSettings,
  type XAgentReturnMode,
  type XAgentSettings,
} from '@shared/xagent';
import { isCallerEngineSupportedForXAgent } from '@shared/xagentResolve';
import { useT } from '../i18n';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';

const ALL_ENGINES = Object.keys(ENGINE_LABELS) as EngineId[];

interface XAgentPaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

const RETURN_MODES: { value: XAgentReturnMode; labelKey: 'xagentReturnModeAlways' | 'xagentReturnModeAsk' | 'xagentReturnModeOff' }[] = [
  { value: 'always', labelKey: 'xagentReturnModeAlways' },
  { value: 'ask', labelKey: 'xagentReturnModeAsk' },
  { value: 'off', labelKey: 'xagentReturnModeOff' },
];

/** 有界整数输入框：输入过程保留草稿，blur/Enter 按区间夹紧并在变化时提交。 */
function ClampedIntField({
  value,
  min,
  max,
  unit,
  ariaLabel,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
  unit: string;
  ariaLabel: string;
  onCommit: (next: number) => void;
}): JSX.Element {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);

  const save = (): void => {
    const raw = draft.trim();
    const parsed = Math.round(Number(raw));
    const next = raw !== '' && Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : value;
    setDraft(String(next));
    if (next !== value) onCommit(next);
  };

  return (
    <div className="flex items-center gap-1.5">
      <input
        value={draft}
        inputMode="numeric"
        aria-label={ariaLabel}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={save}
        onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
        className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1 text-right font-mono text-ui outline-none"
      />
      <span className="text-xs text-ink-faint">{unit}</span>
    </div>
  );
}

/** 渲染「跨引擎子代理（XAgent）」设置面板，涵盖开关、Auto-Return 策略、超时及支持矩阵说明。 */
export function XAgentSection({ settings, commit }: XAgentPaneProps): JSX.Element {
  const t = useT();
  const cfg = sanitizeXAgentSettings(settings.xagent ?? DEFAULT_XAGENT_SETTINGS);
  const patch = (p: Partial<XAgentSettings>): void => {
    commit({ xagent: sanitizeXAgentSettings({ ...cfg, ...p }) });
  };

  const callers = ALL_ENGINES.filter((e) => isCallerEngineSupportedForXAgent(e))
    .map((e) => ENGINE_LABELS[e])
    .join(' / ');
  const targetsOnly = ALL_ENGINES.filter((e) => !isCallerEngineSupportedForXAgent(e))
    .map((e) => ENGINE_LABELS[e])
    .join(' / ');

  return (
    <section data-settings-section className="mb-8">
      <h3 data-settings-section-title className="mb-1 text-xs font-semibold uppercase tracking-wider text-ink-faint">
        {t('xagentSectionTitle')}
      </h3>
      <p className="mb-2.5 text-xs text-ink-faint">{t('xagentSectionHint')}</p>

      <SettingGroup>
        <SettingRow label={t('xagentEnabledLabel')} hint={t('xagentEnabledHint')}>
          <Toggle
            checked={cfg.enabled}
            onChange={(v) => patch({ enabled: v })}
            ariaLabel={t('xagentEnabledLabel')}
          />
        </SettingRow>

        <SettingRow label={t('xagentReturnModeLabel')} hint={t('xagentReturnModeHint')}>
          <div className="inline-flex rounded-lg border border-line bg-bg-input p-0.5">
            {RETURN_MODES.map((opt) => {
              const active = cfg.defaultReturnMode === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => patch({ defaultReturnMode: opt.value })}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium transition ${
                    active ? 'bg-accent text-white shadow-sm' : 'text-ink-soft hover:text-ink'
                  }`}
                >
                  {t(opt.labelKey)}
                </button>
              );
            })}
          </div>
        </SettingRow>

        <SettingRow label={t('xagentTaskTimeoutLabel')} hint={t('xagentTaskTimeoutHint')}>
          <ClampedIntField
            value={cfg.taskTimeoutMin}
            min={1}
            max={1440}
            unit={t('xagentMinutesUnit')}
            ariaLabel={t('xagentTaskTimeoutLabel')}
            onCommit={(n) => patch({ taskTimeoutMin: n })}
          />
        </SettingRow>

        <SettingRow label={t('xagentWaitTimeoutLabel')} hint={t('xagentWaitTimeoutHint')}>
          <ClampedIntField
            value={cfg.waitTimeoutSec}
            min={5}
            max={3600}
            unit={t('xagentSecondsUnit')}
            ariaLabel={t('xagentWaitTimeoutLabel')}
            onCommit={(n) => patch({ waitTimeoutSec: n })}
          />
        </SettingRow>

        <SettingRow
          label={t('xagentEngineMatrixTitle')}
          status={
            <div className="space-y-0.5 text-xs text-ink-soft">
              <div>{t('xagentCallerEnginesHint', { callers })}</div>
              {targetsOnly && <div>{t('xagentCalleeEnginesHint', { targetsOnly })}</div>}
            </div>
          }
        />
      </SettingGroup>
    </section>
  );
}
