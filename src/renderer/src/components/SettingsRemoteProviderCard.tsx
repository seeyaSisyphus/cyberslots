/**
 * SettingsRemoteProviderCard — 可扩展远程通道通用设置卡片。
 *
 * 当主进程注册了新的 RelayTransportProvider（例如未单独定制专卡的隧道通道）时，
 * 渲染层自动依据 status.relayProviders 中的摘要结构生成开关、状态、复制与可选二维码卡片。
 */

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

import type { RemoteRelayProviderView } from '@shared/remote';
import { useT } from '../i18n';
import { BrandSpinner } from './brand';
import { SettingInfoTip } from './SettingRow';
import { SETTINGS_BTN_GHOST_CLS, SETTINGS_CARD_CLS, Toggle } from './SettingsPrimitives';

export interface GenericRelayProviderCardProps {
  remoteEnabled: boolean;
  provider: RemoteRelayProviderView;
  configError?: string | undefined;
  isCopied: (key: string) => boolean;
  onCopy: (text: string, key: string) => void;
  onToggle: (id: string, enabled: boolean) => void;
  onRetry?: (id: string) => void;
}

export function GenericRelayProviderCard({
  remoteEnabled,
  provider,
  configError,
  isCopied,
  onCopy,
  onToggle,
  onRetry,
}: GenericRelayProviderCardProps): JSX.Element {
  const t = useT();
  const [qrOpen, setQrOpen] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);

  const displayUrl = provider.pwaUrl ?? provider.url;
  const supportsQr = Boolean(provider.capabilities?.qr && displayUrl);

  useEffect(() => {
    setQrDataUrl(null);
    if (!qrOpen || !provider.running || !displayUrl) {
      setQrDataUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(displayUrl, { width: 196, margin: 1 })
      .then((dataUrl) => {
        if (!cancelled) setQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [qrOpen, provider.running, displayUrl]);

  useEffect(() => {
    if (!provider.running || !displayUrl) setQrOpen(false);
  }, [provider.running, displayUrl]);

  const title = provider.label ?? provider.id;
  const copyKey = `provider-${provider.id}`;

  return (
    <div
      data-settings-row
      data-settings-hint={provider.hint ?? ''}
      className={`group/row ${SETTINGS_CARD_CLS}`}
    >
      <div className="flex items-center justify-between gap-6">
        <div className="flex min-w-0 flex-1 items-center gap-1 text-ui font-medium text-ink">
          <span>{title}</span>
          {provider.hint && <SettingInfoTip content={provider.hint} />}
        </div>
        <Toggle
          checked={provider.enabled}
          disabled={!remoteEnabled}
          ariaLabel={title}
          onChange={(v) => onToggle(provider.id, v)}
        />
      </div>

      {!provider.enabled && provider.hint ? (
        <div className="mt-1.5 text-[11.5px] leading-5 text-ink-faint">{provider.hint}</div>
      ) : null}

      {provider.enabled && (
        <div className="mt-3 space-y-2.5 border-t border-line/60 pt-3">
          {provider.running && displayUrl ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" />
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">{displayUrl}</span>
                <button onClick={() => onCopy(displayUrl, copyKey)} className={SETTINGS_BTN_GHOST_CLS}>
                  {isCopied(copyKey) ? t('remoteCopyOk') : t('remoteCopy')}
                </button>
                {supportsQr && (
                  <button onClick={() => setQrOpen((v) => !v)} className={SETTINGS_BTN_GHOST_CLS}>
                    {qrOpen ? t('remoteTailscaleHideQr') : t('remoteTailscaleShowQr')}
                  </button>
                )}
              </div>
              {qrOpen && qrDataUrl && (
                <div className="flex flex-col items-start gap-1.5">
                  <div className="flex w-fit justify-center rounded-lg border border-line bg-white p-2" style={{ width: 214 }}>
                    <img src={qrDataUrl} alt={`${title} QR`} width={196} height={196} />
                  </div>
                  <div className="text-[11.5px] leading-5 text-ink-faint">{t('remoteTailscalePwaQrCaption')}</div>
                </div>
              )}
            </>
          ) : provider.state === 'checking' || !provider.error ? (
            <div className="flex items-center gap-2 text-[12px] text-ink-soft">
              <BrandSpinner size={12} color="var(--accent)" />
              <span>{t('remoteLanRelayStarting')}</span>
            </div>
          ) : (
            <>
              <div className="text-[11.5px] leading-5 text-err">{provider.error}</div>
              <div className="flex flex-wrap items-center gap-2">
                {provider.actionUrl && /^https:\/\//i.test(provider.actionUrl) && (
                  <a href={provider.actionUrl} target="_blank" rel="noreferrer" className={SETTINGS_BTN_GHOST_CLS}>
                    {t('remoteProviderOpenAction')}
                  </a>
                )}
                {provider.capabilities?.retry && onRetry && (
                  <button onClick={() => onRetry(provider.id)} className={SETTINGS_BTN_GHOST_CLS}>
                    {t('remoteProviderRetry')}
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}
      {configError && <div className="mt-2 text-[11.5px] leading-5 text-err">{configError}</div>}
    </div>
  );
}
