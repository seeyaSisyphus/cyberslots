/**
 * SettingsSessionLink — 设置页「跨对话互读与派发 (SessionLink)」配置模块。
 *
 * 依赖方向与 SettingsXAgent 一致：只消费 `./SettingRow` 与 `@shared/*` / `../i18n`，
 * 不回引 `./SettingsView`（避免触发 `check-deps` D7 循环依赖守卫）；引擎名单全由
 * `ENGINE_LABELS` + `isSessionLinkMcpCapable` 动态推导，零引擎字面量。
 */

import { useEffect, useRef, useState } from 'react';

import {
  DEFAULT_SESSION_LINK_SETTINGS,
  isSessionLinkMcpCapable,
  sanitizeSessionLinkSettings,
  type SessionLinkDefaultReadScope,
  type SessionLinkSettings,
} from '@shared/sessionLink';
import { ENGINE_LABELS, type AppSettings, type EngineId } from '@shared/types';
import { useT } from '../i18n';
import { SettingGroup, SettingRow, Toggle } from './SettingRow';

const ALL_ENGINES = Object.keys(ENGINE_LABELS) as EngineId[];

interface SessionLinkPaneProps {
  settings: AppSettings;
  commit: (patch: Partial<AppSettings>) => void;
}

const READ_SCOPES: {
  value: SessionLinkDefaultReadScope;
  labelKey:
    | 'sessionLinkScopeShortLastTurn'
    | 'sessionLinkScopeShortRecent3'
    | 'sessionLinkScopeShortRecent6'
    | 'sessionLinkScopeShortFull';
}[] = [
  { value: 'last_turn', labelKey: 'sessionLinkScopeShortLastTurn' },
  { value: 'recent_3', labelKey: 'sessionLinkScopeShortRecent3' },
  { value: 'recent_6', labelKey: 'sessionLinkScopeShortRecent6' },
  { value: 'full_summary', labelKey: 'sessionLinkScopeShortFull' },
];

/** 有界整数输入框：输入过程保留草稿，blur/Enter 按区间夹紧并在变化时提交。 */
function SessionLinkIntField({
  value,
  min,
  max,
  ariaLabel,
  onCommit,
}: {
  value: number;
  min: number;
  max: number;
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
    <input
      value={draft}
      inputMode="numeric"
      aria-label={ariaLabel}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={save}
      onKeyDown={(e) => e.key === 'Enter' && (e.target as HTMLInputElement).blur()}
      className="w-20 rounded-lg border border-line bg-bg-input px-2.5 py-1 text-right font-mono text-ui outline-none"
    />
  );
}

/** 渲染「跨对话互读与派发 (SessionLink)」设置面板：开关、默认读取范围、链式上限与引擎能力状态。 */
export function SessionLinkSection({ settings, commit }: SessionLinkPaneProps): JSX.Element {
  const t = useT();
  const cfg = sanitizeSessionLinkSettings(settings.sessionLink ?? DEFAULT_SESSION_LINK_SETTINGS);
  const rawRef = useRef(settings.sessionLink);
  const latestCfgRef = useRef(cfg);
  useEffect(() => {
    if (settings.sessionLink !== rawRef.current) {
      rawRef.current = settings.sessionLink;
      latestCfgRef.current = cfg;
    }
  }, [settings.sessionLink, cfg]);

  const patch = (p: Partial<SessionLinkSettings>): void => {
    const next = sanitizeSessionLinkSettings({ ...latestCfgRef.current, ...p });
    latestCfgRef.current = next;
    commit({ sessionLink: next });
  };

  const mcpCapable = ALL_ENGINES.filter((e) => isSessionLinkMcpCapable(e))
    .map((e) => ENGINE_LABELS[e])
    .join(' / ');
  const manualOnly = ALL_ENGINES.filter((e) => !isSessionLinkMcpCapable(e))
    .map((e) => ENGINE_LABELS[e])
    .join(' / ');

  return (
    <section data-settings-section className="mb-8">
      <h3 data-settings-section-title className="mb-1 text-xs font-semibold uppercase tracking-wider text-ink-faint">
        {t('sessionLinkSettingsTitle')}
      </h3>
      <p className="mb-2.5 text-xs text-ink-faint">{t('sessionLinkSettingsDesc')}</p>

      <SettingGroup>
        <SettingRow label={t('sessionLinkSettingEnabled')}>
          <Toggle
            checked={cfg.enabled}
            onChange={(v) => patch({ enabled: v })}
            ariaLabel={t('sessionLinkSettingEnabled')}
          />
        </SettingRow>

        <SettingRow label={t('sessionLinkSettingAllowCrossWs')} hint={t('sessionLinkSettingAllowCrossWsHint')}>
          <Toggle
            checked={cfg.allowCrossWorkspace}
            onChange={(v) => patch({ allowCrossWorkspace: v })}
            ariaLabel={t('sessionLinkSettingAllowCrossWs')}
          />
        </SettingRow>

        <SettingRow
          label={t('sessionLinkSettingMcpTools')}
          hint={t('sessionLinkSettingMcpToolsHint')}
          status={
            <div className="space-y-0.5 text-xs text-ink-soft">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="rounded border border-line px-1.5 py-0.5 leading-none">
                  {t('sessionLinkSettingMcpBadgeSupported')}
                </span>
                <span>{mcpCapable}</span>
              </div>
              {manualOnly && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="rounded border border-line px-1.5 py-0.5 leading-none">
                    {t('sessionLinkSettingMcpBadgeUnsupported')}
                  </span>
                  <span>{manualOnly}</span>
                </div>
              )}
            </div>
          }
        >
          <Toggle
            checked={cfg.mcpToolsEnabled}
            onChange={(v) => patch({ mcpToolsEnabled: v })}
            ariaLabel={t('sessionLinkSettingMcpTools')}
          />
        </SettingRow>

        <SettingRow label={t('sessionLinkSettingDefaultScope')}>
          <div className="inline-flex rounded-lg border border-line bg-bg-input p-0.5">
            {READ_SCOPES.map((opt) => {
              const active = cfg.defaultReadScope === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => patch({ defaultReadScope: opt.value })}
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

        <SettingRow label={t('sessionLinkSettingDefaultAwaitReturn')}>
          <Toggle
            checked={cfg.defaultAwaitReturn}
            onChange={(v) => patch({ defaultAwaitReturn: v })}
            ariaLabel={t('sessionLinkSettingDefaultAwaitReturn')}
          />
        </SettingRow>

        <SettingRow label={t('sessionLinkSettingDefaultSourceContext')}>
          <Toggle
            checked={cfg.defaultDispatchIncludeSourceContext}
            onChange={(v) => patch({ defaultDispatchIncludeSourceContext: v })}
            ariaLabel={t('sessionLinkSettingDefaultSourceContext')}
          />
        </SettingRow>

        <SettingRow label={t('sessionLinkSettingDefaultSourceScope')}>
          <div className="inline-flex rounded-lg border border-line bg-bg-input p-0.5">
            {READ_SCOPES.map((opt) => {
              const active = cfg.defaultDispatchSourceScope === opt.value;
              return (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => patch({ defaultDispatchSourceScope: opt.value })}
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

        <SettingRow label={t('sessionLinkSettingMaxDepth')}>
          <SessionLinkIntField
            value={cfg.maxDepth}
            min={1}
            max={10}
            ariaLabel={t('sessionLinkSettingMaxDepth')}
            onCommit={(n) => patch({ maxDepth: n })}
          />
        </SettingRow>

        <SettingRow label={t('sessionLinkSettingMaxFanout')}>
          <SessionLinkIntField
            value={cfg.maxFanoutPerTurn}
            min={1}
            max={6}
            ariaLabel={t('sessionLinkSettingMaxFanout')}
            onCommit={(n) => patch({ maxFanoutPerTurn: n })}
          />
        </SettingRow>
      </SettingGroup>
    </section>
  );
}
