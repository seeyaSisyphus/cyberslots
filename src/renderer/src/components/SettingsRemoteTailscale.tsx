/**
 * SettingsRemoteTailscale — 设置页 Tailscale Serve 免费加密通道卡片。
 *
 * 独立拆出以控制 SettingsRemote 体积与职责边界：负责开关切换、状态/排障提示、
 * 一键前往 Tailscale 控制台授权链接、以及手机打开 PWA 用的入口网址 QR 生成；
 * 仅在卡点/排障态提供「Tip 预览 + 一键复制」的脱敏 AI 排障提示词。
 */

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';

import { buildRemoteSetupPrompt } from '@shared/remoteSetupPrompt';
import type { TailscaleRelayView } from '@shared/remote';
import { useLang, useT } from '../i18n';
import { BrandSpinner } from './brand';
import { SettingInfoTip } from './SettingRow';
import { SETTINGS_BTN_GHOST_CLS, SETTINGS_CARD_CLS, Toggle } from './SettingsPrimitives';
import { RemotePromptTipButton } from './SettingsRemotePromptTip';
import { detectRendererPlatform, shouldShowTailscalePromptOnError } from './settingsRemoteWizardModel';

interface TailscaleRelayCardProps {
  remoteEnabled: boolean;
  tailscale: TailscaleRelayView;
  configError?: string | undefined;
  isCopied: (key: string) => boolean;
  onCopy: (text: string, key: string) => void;
  onToggle: (enabled: boolean) => void;
  onRetry: () => void;
}

export function TailscaleRelayCard({
  remoteEnabled,
  tailscale,
  configError,
  isCopied,
  onCopy,
  onToggle,
  onRetry,
}: TailscaleRelayCardProps): JSX.Element {
  const t = useT();
  const lang = useLang();
  const platform = detectRendererPlatform();
  const [pwaQrOpen, setPwaQrOpen] = useState(false);
  const [pwaQrDataUrl, setPwaQrDataUrl] = useState<string | null>(null);

  useEffect(() => {
    setPwaQrDataUrl(null);
    if (!pwaQrOpen || !tailscale.running || !tailscale.pwaUrl) {
      setPwaQrDataUrl(null);
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(tailscale.pwaUrl, { width: 196, margin: 1 })
      .then((dataUrl) => {
        if (!cancelled) setPwaQrDataUrl(dataUrl);
      })
      .catch(() => {
        if (!cancelled) setPwaQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [pwaQrOpen, tailscale.running, tailscale.pwaUrl]);

  useEffect(() => {
    if (!tailscale.running || !tailscale.pwaUrl) setPwaQrOpen(false);
  }, [tailscale.running, tailscale.pwaUrl]);

  const isHardError = tailscale.state === 'error' || tailscale.state === 'permission_denied';
  const showOperatorCmd =
    tailscale.state === 'permission_denied' &&
    (platform === 'linux' || Boolean(tailscale.error?.includes('--operator')));
  const tsPrompt = buildRemoteSetupPrompt({
    channel: 'tailscale',
    lang,
    platform,
    state: tailscale.state,
    errorSummary: tailscale.error,
  });

  return (
    <div data-settings-row data-settings-hint={t('remoteTailscaleHint')} className={`group/row ${SETTINGS_CARD_CLS}`}>
      <div className="flex items-center justify-between gap-6">
        <div className="flex min-w-0 flex-1 items-center gap-1 text-ui font-medium text-ink">
          <span>{t('remoteTailscaleLabel')}</span>
          <SettingInfoTip content={t('remoteTailscaleHint')} />
        </div>
        <Toggle
          checked={tailscale.enabled}
          disabled={!remoteEnabled}
          ariaLabel={t('remoteTailscaleLabel')}
          onChange={onToggle}
        />
      </div>

      {!tailscale.enabled ? (
        <div className="mt-1.5 text-[11.5px] leading-5 text-ink-faint">{t('remoteTailscaleSetupHint')}</div>
      ) : (
        <div className="mt-3 space-y-2.5 border-t border-line/60 pt-3">
          {tailscale.running && tailscale.pwaUrl ? (
            <>
              <div className="flex items-center gap-2">
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" />
                <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">{tailscale.pwaUrl}</span>
                <button onClick={() => onCopy(tailscale.pwaUrl!, 'ts-pwa')} className={SETTINGS_BTN_GHOST_CLS}>
                  {isCopied('ts-pwa') ? t('remoteCopyOk') : t('remoteCopy')}
                </button>
                <button onClick={() => setPwaQrOpen((v) => !v)} className={SETTINGS_BTN_GHOST_CLS}>
                  {pwaQrOpen ? t('remoteTailscaleHideQr') : t('remoteTailscaleShowQr')}
                </button>
              </div>
              {pwaQrOpen && pwaQrDataUrl && (
                <div className="flex flex-col items-start gap-1.5">
                  <div className="flex w-fit justify-center rounded-lg border border-line bg-white p-2" style={{ width: 212 }}>
                    <img src={pwaQrDataUrl} alt="Tailscale PWA URL QR" width={196} height={196} />
                  </div>
                  <div className="text-[11.5px] leading-5 text-ink-faint">{t('remoteTailscalePwaQrCaption')}</div>
                </div>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="min-w-0 flex-1 text-[11.5px] leading-5 text-ink-faint">{t('remoteTailscaleRunningHint')}</span>
                <RemotePromptTipButton
                  label={t('remoteTailscaleTroubleshootBtn')}
                  tipTitle={t('remoteTailscalePromptTipTitle')}
                  prompt={tsPrompt}
                  copyKey="ts-prompt-running"
                  isCopied={isCopied}
                  onCopy={onCopy}
                  compact
                  subtle
                />
              </div>
            </>
          ) : tailscale.state === 'checking' ? (
            <div className="flex items-center gap-2 text-[12px] text-ink-soft">
              <BrandSpinner size={12} color="var(--accent)" />
              <span>{t('remoteTailscaleChecking')}</span>
            </div>
          ) : (
            <>
              <div className={`text-[11.5px] leading-5 ${isHardError ? 'text-err' : 'text-warn'}`}>
                {tailscale.error ?? t('remoteTailscaleChecking')}
              </div>
              {tailscale.state === 'serve_disabled' && tailscale.awaitingApproval && (
                <div className="flex items-center gap-2 text-[11.5px] text-ink-soft">
                  <BrandSpinner size={11} color="var(--accent)" />
                  <span>{t('remoteTailscaleAwaitingApproval')}</span>
                </div>
              )}
              <div className="flex flex-wrap items-center gap-2">
                {tailscale.state === 'not_installed' && (
                  <a href="https://tailscale.com/download" target="_blank" rel="noreferrer" className={SETTINGS_BTN_GHOST_CLS}>
                    {t('remoteTailscaleDownload')}
                  </a>
                )}
                {tailscale.actionUrl && /^https:\/\//i.test(tailscale.actionUrl) && (
                  <a href={tailscale.actionUrl} target="_blank" rel="noreferrer" className={SETTINGS_BTN_GHOST_CLS}>
                    {t('remoteTailscaleOpenAdmin')}
                  </a>
                )}
                {showOperatorCmd && (
                  <button
                    onClick={() => onCopy('sudo tailscale set --operator=$USER', 'ts-op')}
                    className={SETTINGS_BTN_GHOST_CLS}
                  >
                    {isCopied('ts-op') ? t('remoteCopyOk') : t('remoteTailscaleCopyOperatorCmd')}
                  </button>
                )}
                <button onClick={onRetry} className={SETTINGS_BTN_GHOST_CLS}>
                  {t('remoteTailscaleRetry')}
                </button>
                {shouldShowTailscalePromptOnError(tailscale.state) && (
                  <RemotePromptTipButton
                    label={t('remoteTailscalePromptBtn')}
                    tipTitle={t('remoteTailscalePromptTipTitle')}
                    prompt={tsPrompt}
                    copyKey="ts-prompt-error"
                    isCopied={isCopied}
                    onCopy={onCopy}
                  />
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
