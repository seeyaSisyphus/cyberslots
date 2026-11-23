/**
 * SettingsRemoteLan — 设置页局域网中继（内置自签 wss + 同端口 https PWA）卡片。
 *
 * 从 SettingsRemote 拆出，与 SettingsRemoteTailscale / SettingsRemoteProviderCard 对齐：
 * 支持多网卡端点选择、https PWA 入口二维码、以及未运行期间禁用证书导出防误触抛错。
 */

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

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
  const [selectedIp, setSelectedIp] = useState<string | null>(null);
  const [pwaQrOpen, setPwaQrOpen] = useState(false);
  const [pwaQrDataUrl, setPwaQrDataUrl] = useState<string | null>(null);

  const endpoints = lanRelay.endpoints ?? [];
  const activeEndpoint = endpoints.find((ep) => ep.ip === selectedIp) ?? endpoints[0];
  const displayUrl = activeEndpoint?.pwaUrl ?? lanRelay.pwaUrl ?? activeEndpoint?.url ?? lanRelay.url;
  const copyUrl = activeEndpoint?.url ?? lanRelay.url ?? displayUrl;
  const pwaUrl = activeEndpoint?.pwaUrl ?? lanRelay.pwaUrl ?? null;

  useEffect(() => {
    setPwaQrDataUrl(null);
    if (!pwaQrOpen || !lanRelay.running || !pwaUrl) {
      setPwaQrDataUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(pwaUrl, { width: 196, margin: 1 })
      .then((dataUrl) => {
        if (!cancelled) setPwaQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setPwaQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [pwaQrOpen, lanRelay.running, pwaUrl]);

  useEffect(() => {
    if (!lanRelay.running || !pwaUrl) setPwaQrOpen(false);
  }, [lanRelay.running, pwaUrl]);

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
        <div className="mt-3 space-y-2.5 border-t border-line/60 pt-3">
          {lanRelay.running && endpoints.length > 1 && (
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-[11px] text-ink-faint">{t('remoteLanEndpointsLabel')}</span>
              {endpoints.map((ep) => {
                const active = ep.ip === (activeEndpoint?.ip ?? endpoints[0]?.ip);
                return (
                  <button
                    key={ep.ip}
                    type="button"
                    aria-label={`${ep.ip}${ep.iface ? ` (${ep.iface})` : ''}`}
                    onClick={() => setSelectedIp(ep.ip)}
                    className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] transition ${
                      active
                        ? 'border-accent/60 bg-accent/10 font-medium text-ink'
                        : 'border-line bg-bg text-ink-soft hover:bg-bg-hover'
                    }`}
                  >
                    <span>{ep.ip}</span>
                    {ep.iface && <span className="font-sans text-[10px] text-ink-faint">{ep.iface}</span>}
                    {ep.virtual && <span className="font-sans text-[10px] text-warn">{t('remoteLanVirtualTag')}</span>}
                  </button>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {lanRelay.running && displayUrl ? (
              <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" />
            ) : (
              <BrandSpinner size={12} color="var(--accent)" />
            )}
            <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">{displayUrl ?? t('remoteLanRelayStarting')}</span>
            {copyUrl && (
              <button onClick={() => onCopy(pwaUrl ?? copyUrl, 'lan')} className={SETTINGS_BTN_GHOST_CLS}>
                {isCopied('lan') ? t('remoteCopyOk') : t('remoteCopy')}
              </button>
            )}
            {lanRelay.running && pwaUrl && (
              <button onClick={() => setPwaQrOpen((v) => !v)} className={SETTINGS_BTN_GHOST_CLS}>
                {pwaQrOpen ? t('remoteTailscaleHideQr') : t('remoteTailscaleShowQr')}
              </button>
            )}
            <button onClick={onExportCert} disabled={!lanRelay.running} className={SETTINGS_BTN_GHOST_CLS}>
              {t('remoteLanRelayExportCert')}
            </button>
          </div>
          {pwaQrOpen && pwaQrDataUrl && (
            <div className="flex flex-col items-start gap-1.5">
              <div className="flex w-fit justify-center rounded-lg border border-line bg-white p-2" style={{ width: 212 }}>
                <img src={pwaQrDataUrl} alt="LAN PWA URL QR" width={196} height={196} />
              </div>
              <div className="text-[11.5px] leading-5 text-ink-faint">{t('remoteLanEntryQrCaption')}</div>
            </div>
          )}
          {lanRelay.error && <div className="text-[11.5px] text-err">{lanRelay.error}</div>}
          {lanCertSaved && <div className="text-[11.5px] text-ok">{t('remoteLanRelayExportDone').replace('{path}', lanCertSaved)}</div>}
          <div className="text-[11.5px] leading-5 text-ink-faint">{t('remoteLanRelayCertHint')}</div>
        </div>
      )}
      {lanCertError && <div className="mt-2 text-[11.5px] leading-5 text-err">{lanCertError}</div>}
      {configError && <div className="mt-2 text-[11.5px] leading-5 text-err">{configError}</div>}
    </div>
  );
}
