/**
 * XAgentSettings — 手机端「工具」分类下的跨引擎子代理（cyberslots-agents）配置区块。
 *
 * 与桌面 `SettingsXAgent.tsx` 同源同口径：`DEFAULT_XAGENT_SETTINGS` / `sanitizeXAgentSettings` /
 * `isCallerEngineSupportedForXAgent` / `ENGINE_LABELS` 全来自 `@shared/*`，不硬编码引擎字面量。
 */

import { useEffect, useState } from 'react';
import { ENGINE_LABELS, type EngineId } from '@shared/types';
import {
  DEFAULT_XAGENT_SETTINGS,
  sanitizeXAgentSettings,
  type XAgentReturnMode,
  type XAgentSettings,
} from '@shared/xagent';
import { isCallerEngineSupportedForXAgent } from '@shared/xagentResolve';
import { useT } from '../../i18n';
import type { PublicSettingsPatch } from '../../rpc/protocol';
import { useRemoteStore } from '../../store/remoteStore';
import { Segmented } from '../Segmented';
import { SettingGroup, SettingRow, Toggle } from '../SettingRow';

const ALL_ENGINES = Object.keys(ENGINE_LABELS) as EngineId[];

function ClampedIntInput({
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

  const commit = (): void => {
    const raw = draft.trim();
    const parsed = Math.round(Number(raw));
    const next =
      raw !== '' && Number.isFinite(parsed)
        ? Math.max(min, Math.min(max, parsed))
        : value;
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
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
        }}
        className="w-20 rounded-xl bg-bg-hover/80 px-2.5 py-1.5 text-right font-mono text-[12.5px] text-ink outline-none transition focus:ring-1 focus:ring-accent"
      />
      <span className="text-[11px] text-ink-muted">{unit}</span>
    </div>
  );
}

export function XAgentSettings({
  commit,
}: {
  commit: (patch: PublicSettingsPatch) => void;
}): JSX.Element {
  const t = useT();
  const settings = useRemoteStore((s) => s.settings);
  const xagent: XAgentSettings = sanitizeXAgentSettings(
    settings?.xagent ?? DEFAULT_XAGENT_SETTINGS,
  );

  const patchXAgent = (partial: Partial<XAgentSettings>): void => {
    commit({ xagent: sanitizeXAgentSettings({ ...xagent, ...partial }) });
  };

  const callerNames = ALL_ENGINES.filter((id) => isCallerEngineSupportedForXAgent(id))
    .map((id) => ENGINE_LABELS[id])
    .join(', ');
  const targetOnlyNames = ALL_ENGINES.filter((id) => !isCallerEngineSupportedForXAgent(id))
    .map((id) => ENGINE_LABELS[id])
    .join(', ');

  return (
    <section className="mt-5 first:mt-1" data-testid="mobile-xagent-settings">
      <div className="mb-2 px-1">
        <div className="text-[12px] font-semibold text-ink-soft">
          {t('settingsToolXAgent')}
        </div>
        <div className="mt-0.5 text-[11px] leading-relaxed text-ink-muted">
          {t('settingsToolXAgentHint')}
        </div>
      </div>

      <SettingGroup>
        <div className="px-3.5 py-2.5">
          <div className="text-[12.5px] font-medium text-ink">
            {t('xagentSectionTitle')}
          </div>
          <div className="mt-0.5 text-[11px] leading-relaxed text-ink-muted">
            {t('xagentSectionHint')}
          </div>
        </div>

        <SettingRow label={t('xagentEnabledLabel')} hint={t('xagentEnabledHint')}>
          <Toggle
            checked={xagent.enabled}
            ariaLabel={t('xagentEnabledLabel')}
            onChange={(enabled) => patchXAgent({ enabled })}
          />
        </SettingRow>

        <SettingRow label={t('xagentReturnModeLabel')} hint={t('xagentReturnModeHint')}>
          <Segmented
            value={xagent.defaultReturnMode}
            options={[
              { id: 'always', label: t('xagentReturnModeAlways') },
              { id: 'ask', label: t('xagentReturnModeAsk') },
              { id: 'off', label: t('xagentReturnModeOff') },
            ]}
            onChange={(id) => patchXAgent({ defaultReturnMode: id as XAgentReturnMode })}
          />
        </SettingRow>

        <SettingRow label={t('xagentTaskTimeoutLabel')} hint={t('xagentTaskTimeoutHint')}>
          <ClampedIntInput
            value={xagent.taskTimeoutMin}
            min={1}
            max={1440}
            unit={t('xagentMinutesUnit')}
            ariaLabel={t('xagentTaskTimeoutLabel')}
            onCommit={(taskTimeoutMin) => patchXAgent({ taskTimeoutMin })}
          />
        </SettingRow>

        <SettingRow label={t('xagentWaitTimeoutLabel')} hint={t('xagentWaitTimeoutHint')}>
          <ClampedIntInput
            value={xagent.waitTimeoutSec}
            min={5}
            max={3600}
            unit={t('xagentSecondsUnit')}
            ariaLabel={t('xagentWaitTimeoutLabel')}
            onCommit={(waitTimeoutSec) => patchXAgent({ waitTimeoutSec })}
          />
        </SettingRow>

        <div className="space-y-1 px-3.5 py-2.5 text-[11px] leading-relaxed text-ink-muted">
          <div className="font-medium text-ink-soft">{t('xagentEngineMatrixTitle')}</div>
          <div>{t('xagentCallerEnginesHint', { callers: callerNames || '-' })}</div>
          <div>
            {t('xagentCalleeEnginesHint', { targetsOnly: targetOnlyNames || '-' })}
          </div>
        </div>
      </SettingGroup>
    </section>
  );
}
