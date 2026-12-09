/**
 * SessionLinkSettings — 移动端「工具」分类下的跨对话互读与派发配置区块。
 *
 * 与桌面端共享 `@shared/sessionLink` 与 `ENGINE_LABELS` / `isSessionLinkMcpCapable` 单一真源，
 * 当检测到旧版桌面端缺少 `sessionLinkProtocolVersion` 时提示升级。
 */

import { useEffect, useState } from 'react';
import {
  DEFAULT_SESSION_LINK_SETTINGS,
  SESSION_LINK_MIN_PROTOCOL_VERSION,
  SESSION_LINK_PROTOCOL_VERSION,
  isSessionLinkMcpCapable,
  sanitizeSessionLinkSettings,
  type SessionLinkDefaultReadScope,
  type SessionLinkSettings as SessionLinkConfig,
} from '@shared/sessionLink';
import { ENGINE_LABELS, type EngineId } from '@shared/types';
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

  const commit = (): void => {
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
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
      }}
      className="w-20 rounded-xl bg-bg-hover/80 px-2.5 py-1.5 text-right font-mono text-[12.5px] text-ink outline-none transition focus:ring-1 focus:ring-accent"
    />
  );
}

export function SessionLinkSettings({
  commit,
}: {
  commit: (patch: PublicSettingsPatch) => void;
}): JSX.Element {
  const t = useT();
  const settings = useRemoteStore((s) => s.settings);
  const protoVersion = settings?.sessionLinkProtocolVersion ?? 0;
  const supported = protoVersion >= SESSION_LINK_MIN_PROTOCOL_VERSION;
  const sourceContextSupported = protoVersion >= SESSION_LINK_PROTOCOL_VERSION;
  const cfg = sanitizeSessionLinkSettings(settings?.sessionLink ?? DEFAULT_SESSION_LINK_SETTINGS);

  const patchCfg = (partial: Partial<SessionLinkConfig>): void => {
    commit({ sessionLink: sanitizeSessionLinkSettings({ ...cfg, ...partial }) });
  };

  const mcpCapableNames = ALL_ENGINES.filter((id) => isSessionLinkMcpCapable(id))
    .map((id) => ENGINE_LABELS[id])
    .join(', ');
  const manualOnlyNames = ALL_ENGINES.filter((id) => !isSessionLinkMcpCapable(id))
    .map((id) => ENGINE_LABELS[id])
    .join(', ');

  return (
    <section className="mt-5 first:mt-1" data-testid="mobile-sessionlink-settings">
      <div className="mb-2 px-1">
        <div className="text-[12px] font-semibold text-ink-soft">
          {t('sessionLinkSettingsTitle')}
        </div>
        <div className="mt-0.5 text-[11px] leading-relaxed text-ink-muted">
          {t('sessionLinkSettingsDesc')}
        </div>
      </div>

      {!supported ? (
        <div
          className="rounded-2xl border px-3.5 py-3 text-[12px] text-warn"
          style={{
            borderColor: 'color-mix(in srgb, var(--warn) 35%, transparent)',
            background: 'color-mix(in srgb, var(--warn) 8%, transparent)',
          }}
        >
          {t('sessionLinkProtocolMismatch')}
        </div>
      ) : (
        <SettingGroup>
          <SettingRow label={t('sessionLinkSettingEnabled')}>
            <Toggle
              checked={cfg.enabled}
              ariaLabel={t('sessionLinkSettingEnabled')}
              onChange={(enabled) => patchCfg({ enabled })}
            />
          </SettingRow>

          <SettingRow label={t('sessionLinkSettingAllowCrossWs')} hint={t('sessionLinkSettingAllowCrossWsHint')}>
            <Toggle
              checked={cfg.allowCrossWorkspace}
              ariaLabel={t('sessionLinkSettingAllowCrossWs')}
              onChange={(allowCrossWorkspace) => patchCfg({ allowCrossWorkspace })}
            />
          </SettingRow>

          <SettingRow label={t('sessionLinkSettingMcpTools')} hint={t('sessionLinkSettingMcpToolsHint')}>
            <Toggle
              checked={cfg.mcpToolsEnabled}
              ariaLabel={t('sessionLinkSettingMcpTools')}
              onChange={(mcpToolsEnabled) => patchCfg({ mcpToolsEnabled })}
            />
          </SettingRow>

          <SettingRow label={t('sessionLinkSettingDefaultScope')}>
            <Segmented
              value={cfg.defaultReadScope}
              options={[
                { id: 'last_turn', label: t('sessionLinkScopeShortLastTurn') },
                { id: 'recent_3', label: t('sessionLinkScopeShortRecent3') },
                { id: 'recent_6', label: t('sessionLinkScopeShortRecent6') },
                { id: 'full_summary', label: t('sessionLinkScopeShortFull') },
              ]}
              onChange={(id) => patchCfg({ defaultReadScope: id as SessionLinkDefaultReadScope })}
            />
          </SettingRow>

          <SettingRow label={t('sessionLinkSettingDefaultAwaitReturn')}>
            <Toggle
              checked={cfg.defaultAwaitReturn}
              ariaLabel={t('sessionLinkSettingDefaultAwaitReturn')}
              onChange={(defaultAwaitReturn) => patchCfg({ defaultAwaitReturn })}
            />
          </SettingRow>

          {sourceContextSupported ? (
            <>
              <SettingRow label={t('sessionLinkSettingDefaultSourceContext')}>
                <Toggle
                  checked={cfg.defaultDispatchIncludeSourceContext}
                  ariaLabel={t('sessionLinkSettingDefaultSourceContext')}
                  onChange={(defaultDispatchIncludeSourceContext) =>
                    patchCfg({ defaultDispatchIncludeSourceContext })
                  }
                />
              </SettingRow>

              <SettingRow label={t('sessionLinkSettingDefaultSourceScope')}>
                <Segmented
                  value={cfg.defaultDispatchSourceScope}
                  options={[
                    { id: 'last_turn', label: t('sessionLinkScopeShortLastTurn') },
                    { id: 'recent_3', label: t('sessionLinkScopeShortRecent3') },
                    { id: 'recent_6', label: t('sessionLinkScopeShortRecent6') },
                    { id: 'full_summary', label: t('sessionLinkScopeShortFull') },
                  ]}
                  onChange={(id) =>
                    patchCfg({ defaultDispatchSourceScope: id as SessionLinkDefaultReadScope })
                  }
                />
              </SettingRow>
            </>
          ) : null}

          <SettingRow label={t('sessionLinkSettingMaxDepth')}>
            <ClampedIntInput
              value={cfg.maxDepth}
              min={1}
              max={10}
              ariaLabel={t('sessionLinkSettingMaxDepth')}
              onCommit={(maxDepth) => patchCfg({ maxDepth })}
            />
          </SettingRow>

          <SettingRow label={t('sessionLinkSettingMaxFanout')}>
            <ClampedIntInput
              value={cfg.maxFanoutPerTurn}
              min={1}
              max={6}
              ariaLabel={t('sessionLinkSettingMaxFanout')}
              onCommit={(maxFanoutPerTurn) => patchCfg({ maxFanoutPerTurn })}
            />
          </SettingRow>

          <div className="space-y-1 px-3.5 py-2.5 text-[11px] leading-relaxed text-ink-muted">
            <div>
              {t('sessionLinkSettingMcpBadgeSupported')}: {mcpCapableNames || '-'}
            </div>
            {manualOnlyNames && (
              <div>
                {t('sessionLinkSettingMcpBadgeUnsupported')}: {manualOnlyNames}
              </div>
            )}
          </div>
        </SettingGroup>
      )}
    </section>
  );
}
