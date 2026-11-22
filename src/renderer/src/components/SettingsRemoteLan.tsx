/**
 * SettingsRemoteLan — 设置页局域网中继（内置自签 wss）卡片。
 *
 * 从 SettingsRemote 拆出，与 SettingsRemoteTailscale / SettingsRemoteProviderCard 对齐。
 */

import type { LanRelayView } from '@shared/remote';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import { SettingInfoTip } from './SettingRow';
import { SETTINGS_BTN_GHOST_CLS, SETTINGS_CARD_CLS, Toggle } from './SettingsPrimitives';

export interface LanRelayCardProps {
  remoteEnabled: boolean;
  lanRelay: LanRelayView;
  lanCertSaved: string | null;
  lanCertError?: string | null;
  configError?: string | undefined;
  isCopied: (key: string) => boolean;
  onCopy: (text: string, key: string) => void;
  onToggle: (enabled: boolean) => void;
  onExportCert: () => void;
}

export function LanRelayCard({
  remoteEnabled,
  lanRelay,
  lanCertSaved,
  lanCertError,
  configError,
  isCopied,
  onCopy,
  onToggle,
  onExportCert,
}: LanRelayCardProps): JSX.Element {
  const t = useT();

  return (
    <div data-settings-row data-settings-hint={t('remoteLanRelayHint')} className={`group/row ${SETTINGS_CARD_CLS}`}>
      <div className="flex items-center justify-between gap-6">
        <div className="flex min-w-0 flex-1 items-center gap-1 text-ui font-medium text-ink">
          <span>{t('remoteLanRelayLabel')}</span>
          <SettingInfoTip content={t('remoteLanRelayHint')} />
        </div>
        <Toggle
          checked={lanRelay.enabled}
          disabled={!remoteEnabled}
          ariaLabel={t('remoteLanRelayLabel')}
          onChange={onToggle}
        />
      </div>
      {lanRelay.enabled && (
        <div className="mt-3 border-t border-line/60 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            {lanRelay.running && lanRelay.url ? (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" />
            ) : (
              <BrandSpinner size={12} color="var(--accent)" />
            )}
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">{lanRelay.url ?? t('remoteLanRelayStarting')}</span>
            {lanRelay.url && (
              <button onClick={() => onCopy(lanRelay.url!, 'lan')} className={SETTINGS_BTN_GHOST_CLS}>
                {isCopied('lan') ? t('remoteCopyOk') : t('remoteCopy')}
              </button>
            )}
            <button onClick={onExportCert} className={SETTINGS_BTN_GHOST_CLS}>
              {t('remoteLanRelayExportCert')}
            </button>
          </div>
          {lanRelay.error && <div className="mt-1.5 text-[11.5px] text-err">{lanRelay.error}</div>}
          {lanCertSaved && <div className="mt-1.5 text-[11.5px] text-ok">{t('remoteLanRelayExportDone').replace('{path}', lanCertSaved)}</div>}
          <div className="mt-2 text-[11.5px] leading-5 text-ink-faint">{t('remoteLanRelayCertHint')}</div>
        </div>
      )}
      {lanCertError && <div className="mt-2 text-[11.5px] leading-5 text-err">{lanCertError}</div>}
      {configError && <div className="mt-2 text-[11.5px] leading-5 text-err">{configError}</div>}
    </div>
  );
}
