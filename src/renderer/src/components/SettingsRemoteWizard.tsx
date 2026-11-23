/**
 * SettingsRemoteWizard — 新用户「远程控制快速向导」内嵌卡片。
 *
 * 设计约束：
 *  - 高内聚低耦合：向导自身不发散新状态机，直接消费主进程单腿/通道快照并复用父组件回调；
 *  - 渐进披露：按使用场景分流（Tailscale 推荐 / LAN 同 Wi-Fi / 自建 VPS），零前缀置阻断；
 *  - 提示词不平铺正文：VPS 部署与 Tailscale 卡点排障统一经 <RemotePromptTipButton> 提供 Tip 预览 + 一键复制；
 *  - 遵循 ui-guard / hooks-guard：全部 Hook 在首行无条件执行，零原生 title= 与硬编码中文。
 */

import { useEffect, useRef, useState } from 'react';
import { CheckCircle2, ChevronDown, ChevronRight, Compass, Sparkles } from 'lucide-react';
import QRCode from 'qrcode';

import { buildRemoteSetupPrompt } from '@shared/remoteSetupPrompt';
import type { RemoteConfigureRequest } from '@shared/ipc';
import type { RemoteStatusView } from '@shared/remote';
import type { AppSettings } from '@shared/types';
import { useLang, useT } from '../i18n';
import { BrandSpinner } from './brand';
import type { PaneProps } from './SettingsPrimitives';
import {
  SETTINGS_BTN_ACCENT_CLS,
  SETTINGS_BTN_GHOST_CLS,
  SETTINGS_CARD_CLS,
  SETTINGS_INPUT_CLS,
} from './SettingsPrimitives';
import { RemotePromptTipButton } from './SettingsRemotePromptTip';
import {
  deriveVpsPwaUrl,
  detectNewPairedDevice,
  detectRendererPlatform,
  getPrimaryLegError,
  getWizardBlocker,
  inferDefaultWizardChannel,
  isSelectedChannelReady,
  shouldShowTailscalePromptOnError,
  type WizardChannel,
} from './settingsRemoteWizardModel';

export interface RemoteSetupWizardProps {
  status: RemoteStatusView;
  settings: AppSettings;
  commit?: PaneProps['commit'];
  baselineDeviceIds: ReadonlySet<string>;
  relayDraft: string;
  relayInvalid: boolean;
  isWs: boolean;
  onRelayDraftChange: (val: string) => void;
  onCommitRelayUrl: () => void;
  onConfigure: (req: RemoteConfigureRequest) => Promise<void>;
  onRetryProvider: (id: string) => void;
  onExportLanCert: () => void;
  lanCertSaved: string | null;
  lanCertError: string | null;
  providerErrors: Record<string, string>;
  secretShown: boolean;
  secretValue: string | null;
  secretError: string | null;
  onShowSecret: () => void;
  onCopy: (text: string, key: string) => void;
  isCopied: (key: string) => boolean;
  qrBusy: boolean;
  qrDataUrl: string | null;
  qrCountdown: number;
  qrError: string | null;
  onGenerateQr: () => void;
  onDismiss: () => void;
}

export function RemoteSetupWizard({
  status,
  settings,
  commit,
  baselineDeviceIds,
  relayDraft,
  relayInvalid,
  isWs,
  onRelayDraftChange,
  onCommitRelayUrl,
  onConfigure,
  onRetryProvider,
  onExportLanCert,
  lanCertSaved,
  lanCertError,
  providerErrors,
  secretShown,
  secretValue,
  secretError,
  onShowSecret,
  onCopy,
  isCopied,
  qrBusy,
  qrDataUrl,
  qrCountdown,
  qrError,
  onGenerateQr,
  onDismiss,
}: RemoteSetupWizardProps): JSX.Element {
  const t = useT();
  const lang = useLang();
  const platform = detectRendererPlatform();

  const [channel, setChannel] = useState<WizardChannel>(() => inferDefaultWizardChannel(status));
  const [selectedLanIp, setSelectedLanIp] = useState<string | null>(null);
  const [vpsPwaDraft, setVpsPwaDraft] = useState(() => deriveVpsPwaUrl(status.relayUrl) ?? '');
  const [vpsPwaTouched, setVpsPwaTouched] = useState(false);
  const [lanGuideOpen, setLanGuideOpen] = useState(false);
  const [entryQrDataUrl, setEntryQrDataUrl] = useState<string | null>(null);
  const autoStartedProviderRef = useRef<'tailscale' | 'lan' | null>(null);

  const blocker = getWizardBlocker(status);
  const channelReady = !blocker && isSelectedChannelReady(status, channel);
  const newPairedDevice = detectNewPairedDevice(status.devices, baselineDeviceIds);
  const primaryLegError = getPrimaryLegError(status);

  const lanEndpoints = status.lanRelay.endpoints ?? [];
  const activeLanEndpoint = lanEndpoints.find((ep) => ep.ip === selectedLanIp) ?? lanEndpoints[0];

  const derivedVpsUrl = deriveVpsPwaUrl(status.relayUrl);
  useEffect(() => {
    if (!vpsPwaTouched) setVpsPwaDraft(derivedVpsUrl ?? '');
  }, [derivedVpsUrl, vpsPwaTouched]);

  const entryUrl = (() => {
    if (channel === 'tailscale') return status.tailscaleRelay.pwaUrl ?? null;
    if (channel === 'lan') return activeLanEndpoint?.pwaUrl ?? status.lanRelay.pwaUrl ?? null;
    const candidate = vpsPwaTouched ? vpsPwaDraft.trim() : (derivedVpsUrl ?? '');
    return /^https:\/\//i.test(candidate) ? candidate : null;
  })();

  useEffect(() => {
    setEntryQrDataUrl(null);
    if (blocker || !channelReady || !entryUrl || !/^https:\/\//i.test(entryUrl)) return;
    let cancelled = false;
    void QRCode.toDataURL(entryUrl, { width: 176, margin: 1 })
      .then((url) => {
        if (!cancelled) setEntryQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setEntryQrDataUrl(null);
      });
    return () => {
      cancelled = true;
    };
  }, [blocker, channelReady, entryUrl]);

  const pickChannel = (next: WizardChannel): void => {
    setChannel(next);
    if (blocker) return;
    const prevAuto = autoStartedProviderRef.current;
    const disablePrev =
      prevAuto &&
      prevAuto !== next &&
      !(prevAuto === 'tailscale' ? status.tailscaleRelay.running : status.lanRelay.running)
        ? prevAuto
        : null;

    if (next === 'tailscale') {
      const needEnable = !status.enabled || !status.tailscaleRelay.enabled || disablePrev !== null;
      if (!status.tailscaleRelay.enabled) autoStartedProviderRef.current = 'tailscale';
      else if (disablePrev) autoStartedProviderRef.current = null;
      if (needEnable) {
        void onConfigure({
          enabled: true,
          providers: {
            ...(disablePrev ? { [disablePrev]: { enabled: false } } : {}),
            tailscale: { enabled: true },
          },
        });
      }
      return;
    }

    if (next === 'lan') {
      const needEnable = !status.enabled || !status.lanRelay.enabled || disablePrev !== null;
      if (!status.lanRelay.enabled) autoStartedProviderRef.current = 'lan';
      else if (disablePrev) autoStartedProviderRef.current = null;
      if (needEnable) {
        void onConfigure({
          enabled: true,
          providers: {
            ...(disablePrev ? { [disablePrev]: { enabled: false } } : {}),
            lan: { enabled: true },
          },
        });
      }
      return;
    }

    autoStartedProviderRef.current = null;
    if (!status.enabled || disablePrev !== null) {
      void onConfigure({
        enabled: true,
        ...(disablePrev ? { providers: { [disablePrev]: { enabled: false } } } : {}),
      });
    }
  };

  const commitWizardRelayUrl = (): void => {
    const trimmed = relayDraft.trim();
    if (!status.enabled && trimmed && !relayInvalid) {
      void onConfigure({ enabled: true, relayUrl: trimmed });
      return;
    }
    onCommitRelayUrl();
  };

  const ts = status.tailscaleRelay;
  const tsClientOk =
    ts.enabled &&
    ts.state !== 'disabled' &&
    ts.state !== 'checking' &&
    ts.state !== 'not_installed' &&
    ts.state !== 'not_running';
  const tsPrompt = buildRemoteSetupPrompt({
    channel: 'tailscale',
    lang,
    platform,
    state: ts.state,
    errorSummary: ts.error,
  });
  const vpsPrompt = buildRemoteSetupPrompt({
    channel: 'vps',
    lang,
    platform,
  });

  const stepActive = newPairedDevice ? 4 : channelReady ? 3 : 2;
  const steps = [
    { id: 1, label: t('remoteWizardStepPick'), done: !blocker },
    { id: 2, label: t('remoteWizardStepSetup'), done: channelReady },
    { id: 3, label: t('remoteWizardStepOpen'), done: channelReady && Boolean(entryUrl) && Boolean(newPairedDevice) },
    { id: 4, label: t('remoteWizardStepPair'), done: Boolean(newPairedDevice) },
  ];

  const options: Array<{ id: WizardChannel; title: string; badge: string; desc: string }> = [
    { id: 'tailscale', title: t('remoteWizardOptTailscaleTitle'), badge: t('remoteWizardOptTailscaleBadge'), desc: t('remoteWizardOptTailscaleDesc') },
    { id: 'lan', title: t('remoteWizardOptLanTitle'), badge: t('remoteWizardOptLanBadge'), desc: t('remoteWizardOptLanDesc') },
    { id: 'vps', title: t('remoteWizardOptVpsTitle'), badge: t('remoteWizardOptVpsBadge'), desc: t('remoteWizardOptVpsDesc') },
  ];

  const showOperatorCmd =
    ts.state === 'permission_denied' &&
    (platform === 'linux' || Boolean(ts.error?.includes('--operator')));

  return (
    <div data-settings-row className={`${SETTINGS_CARD_CLS} border-accent/35 space-y-4`}>
      {/* 头部标题 + 切回完整设置 */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2 text-[14px] font-semibold text-ink">
            <Compass size={16} className="shrink-0 text-accent" />
            <span>{t('remoteWizardTitle')}</span>
          </div>
          <p className="mt-1 text-[12px] leading-5 text-ink-soft">{t('remoteWizardSubtitle')}</p>
        </div>
        <button type="button" onClick={onDismiss} className={SETTINGS_BTN_GHOST_CLS}>
          {t('remoteWizardSwitchFull')}
        </button>
      </div>

      {/* 前置安全/服务阻断守卫 */}
      {blocker ? (
        <div className="rounded-lg border border-warn/35 bg-warn/10 px-3.5 py-3 text-[12px] leading-5 text-warn">
          {blocker === 'unavailable' ? t('remoteWizardBlockerUnavailable') : t('remoteWizardBlockerSafeStorage')}
        </div>
      ) : (
        <>
          {/* 4 步进度条 */}
          <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
            {steps.map((s) => {
              const current = !s.done && s.id === stepActive;
              return (
                <div
                  key={s.id}
                  className={`flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] transition ${
                    s.done
                      ? 'border-ok/30 bg-ok/10 font-medium text-ok'
                      : current
                        ? 'border-accent/45 bg-accent/10 font-medium text-ink'
                        : 'border-line/70 bg-bg/60 text-ink-faint'
                  }`}
                >
                  {s.done ? <CheckCircle2 size={12} className="shrink-0 text-ok" /> : <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-70" />}
                  <span className="truncate">{s.label}</span>
                </div>
              );
            })}
          </div>

          {/* Step 1: 场景三选一 */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
            {options.map((opt) => {
              const active = channel === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  data-wizard-option={opt.id}
                  aria-pressed={active}
                  onClick={() => pickChannel(opt.id)}
                  className={`flex flex-col items-start rounded-xl border p-3 text-left transition ${
                    active
                      ? 'border-accent bg-accent/8 shadow-xs'
                      : 'border-line bg-bg/70 hover:border-line-strong hover:bg-bg-hover/60'
                  }`}
                >
                  <div className="flex w-full items-center justify-between gap-2">
                    <span className="text-ui font-semibold text-ink">{opt.title}</span>
                    <span
                      className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-[14px] ${
                        opt.id === 'tailscale'
                          ? 'bg-accent/15 text-accent'
                          : 'bg-bg-active text-ink-soft'
                      }`}
                    >
                      {opt.badge}
                    </span>
                  </div>
                  <p className="mt-1.5 text-[11.5px] leading-[18px] text-ink-soft">{opt.desc}</p>
                </button>
              );
            })}
          </div>

          {/* Step 2: 所选路径的实时自检与配置 */}
          <div className="rounded-xl border border-line/80 bg-bg/75 p-3.5 space-y-3">
            {channel === 'tailscale' && (
              <>
                <div className="space-y-2 text-[12px]">
                  <div className="flex items-center gap-2">
                    {ts.state === 'checking' ? (
                      <BrandSpinner size={12} color="var(--accent)" />
                    ) : tsClientOk ? (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-ok" />
                    ) : (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-warn" />
                    )}
                    <span className="font-medium text-ink">{t('remoteWizardTsCheckClient')}</span>
                    <span className="text-[11.5px] text-ink-soft">
                      {tsClientOk
                        ? t('remoteWizardTsCheckClientOk')
                        : ts.state === 'not_running'
                          ? t('remoteWizardTsCheckClientWait')
                          : ''}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    {ts.state === 'checking' ? (
                      <BrandSpinner size={12} color="var(--accent)" />
                    ) : ts.running ? (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-ok" />
                    ) : (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-ink-faint" />
                    )}
                    <span className="font-medium text-ink">{t('remoteWizardTsCheckServe')}</span>
                    <span className="text-[11.5px] text-ink-soft">
                      {ts.running ? t('remoteWizardTsCheckServeOk') : ''}
                    </span>
                  </div>
                  <div className="pl-4 text-[11.5px] text-ink-faint">{t('remoteWizardTsCheckPhone')}</div>
                </div>

                {(!status.enabled || !ts.enabled) && (
                  <div className="flex flex-wrap items-center gap-2 border-t border-line/60 pt-2.5">
                    <button type="button" onClick={() => pickChannel('tailscale')} className={SETTINGS_BTN_ACCENT_CLS}>
                      {t('remoteWizardEnableTailscale')}
                    </button>
                  </div>
                )}

                {ts.state === 'checking' && (
                  <div className="flex items-center gap-2 text-[11.5px] text-ink-soft">
                    <BrandSpinner size={12} color="var(--accent)" />
                    <span>{t('remoteTailscaleChecking')}</span>
                  </div>
                )}

                {ts.state !== 'checking' && ts.state !== 'running' && ts.state !== 'disabled' && (
                  <div className="space-y-2 border-t border-line/60 pt-2.5">
                    {ts.state === 'serve_disabled' && ts.awaitingApproval ? (
                      <div className="flex items-center gap-2 text-[11.5px] text-ink-soft">
                        <BrandSpinner size={11} color="var(--accent)" />
                        <span>{t('remoteTailscaleAwaitingApproval')}</span>
                      </div>
                    ) : (
                      <div className={`text-[11.5px] leading-5 ${ts.state === 'error' || ts.state === 'permission_denied' ? 'text-err' : 'text-warn'}`}>
                        {ts.state === 'serve_disabled' && !ts.awaitingApproval
                          ? t('remoteWizardTsCheckServeTimeout')
                          : (ts.error ?? t('remoteTailscaleChecking'))}
                      </div>
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      {ts.state === 'not_installed' && (
                        <a href="https://tailscale.com/download" target="_blank" rel="noreferrer" className={SETTINGS_BTN_GHOST_CLS}>
                          {t('remoteTailscaleDownload')}
                        </a>
                      )}
                      {ts.actionUrl && /^https:\/\//i.test(ts.actionUrl) && (
                        <a href={ts.actionUrl} target="_blank" rel="noreferrer" className={SETTINGS_BTN_GHOST_CLS}>
                          {t('remoteTailscaleOpenAdmin')}
                        </a>
                      )}
                      {showOperatorCmd && (
                        <button
                          type="button"
                          onClick={() => onCopy('sudo tailscale set --operator=$USER', 'ts-op-wiz')}
                          className={SETTINGS_BTN_GHOST_CLS}
                        >
                          {isCopied('ts-op-wiz') ? t('remoteCopyOk') : t('remoteTailscaleCopyOperatorCmd')}
                        </button>
                      )}
                      <button type="button" onClick={() => onRetryProvider('tailscale')} className={SETTINGS_BTN_GHOST_CLS}>
                        {t('remoteTailscaleRetry')}
                      </button>
                      {shouldShowTailscalePromptOnError(ts.state) && (
                        <RemotePromptTipButton
                          label={t('remoteTailscalePromptBtn')}
                          tipTitle={t('remoteTailscalePromptTipTitle')}
                          prompt={tsPrompt}
                          copyKey="wiz-ts-prompt"
                          isCopied={isCopied}
                          onCopy={onCopy}
                        />
                      )}
                    </div>
                  </div>
                )}

                {ts.running && (
                  <div className="flex justify-end border-t border-line/60 pt-2">
                    <RemotePromptTipButton
                      label={t('remoteTailscaleTroubleshootBtn')}
                      tipTitle={t('remoteTailscalePromptTipTitle')}
                      prompt={tsPrompt}
                      copyKey="wiz-ts-prompt-ok"
                      isCopied={isCopied}
                      onCopy={onCopy}
                      compact
                      subtle
                    />
                  </div>
                )}
                {providerErrors.tailscale && <div className="text-[11.5px] text-err">{providerErrors.tailscale}</div>}
              </>
            )}

            {channel === 'lan' && (
              <>
                <div className="space-y-2 text-[12px]">
                  <div className="flex items-center gap-2">
                    {status.lanRelay.running ? (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-ok" />
                    ) : !status.enabled || !status.lanRelay.enabled ? (
                      <span className="h-2 w-2 shrink-0 rounded-full bg-ink-faint" />
                    ) : (
                      <BrandSpinner size={12} color="var(--accent)" />
                    )}
                    <span className="font-medium text-ink">{t('remoteWizardLanCheckRelay')}</span>
                    <span className="text-[11.5px] text-ink-soft">
                      {status.lanRelay.running
                        ? t('remoteWizardLanCheckRelayOk')
                        : !status.enabled || !status.lanRelay.enabled
                          ? ''
                          : t('remoteLanRelayStarting')}
                    </span>
                  </div>
                  {(!status.enabled || !status.lanRelay.enabled) && (
                    <div className="pl-4">
                      <button type="button" onClick={() => pickChannel('lan')} className={SETTINGS_BTN_ACCENT_CLS}>
                        {t('remoteWizardEnableLan')}
                      </button>
                    </div>
                  )}

                  {status.lanRelay.running && lanEndpoints.length > 1 && (
                    <div className="flex flex-wrap items-center gap-1.5 pl-4">
                      <span className="text-[11px] text-ink-faint">{t('remoteLanEndpointsLabel')}</span>
                      {lanEndpoints.map((ep) => {
                        const active = ep.ip === (activeLanEndpoint?.ip ?? lanEndpoints[0]?.ip);
                        return (
                          <button
                            key={ep.ip}
                            type="button"
                            aria-label={`${ep.ip}${ep.iface ? ` (${ep.iface})` : ''}`}
                            onClick={() => setSelectedLanIp(ep.ip)}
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

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                    <span className="font-medium text-ink">{t('remoteWizardLanCheckCert')}</span>
                    <button
                      type="button"
                      onClick={onExportLanCert}
                      disabled={!status.lanRelay.running}
                      className={SETTINGS_BTN_GHOST_CLS}
                    >
                      {t('remoteLanRelayExportCert')}
                    </button>
                  </div>
                  <div className="pl-4 text-[11.5px] leading-5 text-warn/90">{t('remoteWizardLanCertBeforeNote')}</div>
                  {lanCertSaved && <div className="pl-4 text-[11.5px] text-ok">{t('remoteLanRelayExportDone').replace('{path}', lanCertSaved)}</div>}
                  {lanCertError && <div className="pl-4 text-[11.5px] text-err">{lanCertError}</div>}
                  {status.lanRelay.error && <div className="pl-4 text-[11.5px] text-err">{status.lanRelay.error}</div>}
                  {providerErrors.lan && <div className="pl-4 text-[11.5px] text-err">{providerErrors.lan}</div>}

                  <div className="pl-4">
                    <button
                      type="button"
                      onClick={() => setLanGuideOpen((v) => !v)}
                      className="inline-flex items-center gap-1 text-[11.5px] font-medium text-ink-soft transition hover:text-ink"
                    >
                      {lanGuideOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                      <span>{t('remoteWizardLanCertGuideBtn')}</span>
                    </button>
                    {lanGuideOpen && (
                      <ul className="mt-1.5 space-y-1 rounded-lg bg-bg-panel/80 px-3 py-2 text-[11.5px] leading-5 text-ink-soft">
                        <li>{t('remoteWizardLanCertStepsAndroid')}</li>
                        <li>{t('remoteWizardLanCertStepsIos')}</li>
                      </ul>
                    )}
                  </div>
                </div>
              </>
            )}

            {channel === 'vps' && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-[12px] font-medium text-ink">{t('remoteWizardVpsStep1Title')}</div>
                  <RemotePromptTipButton
                    label={t('remoteVpsPromptBtn')}
                    tipTitle={t('remoteVpsPromptTipTitle')}
                    prompt={vpsPrompt}
                    copyKey="wiz-vps-prompt"
                    isCopied={isCopied}
                    onCopy={onCopy}
                    compact
                  />
                </div>
                <p className="text-[11.5px] leading-5 text-ink-soft">{t('remoteWizardVpsStep1Hint')}</p>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    readOnly
                    value={status.hostSecretPresent ? (secretShown && secretValue ? secretValue : '••••••••••••••••••••••••') : t('remoteSecretEmpty')}
                    className={`${SETTINGS_INPUT_CLS} min-w-0 flex-1 font-mono text-[12px]`}
                    spellCheck={false}
                  />
                  {secretShown && secretValue ? (
                    <button type="button" onClick={() => onCopy(secretValue, 'wiz-secret')} className={SETTINGS_BTN_ACCENT_CLS}>
                      {isCopied('wiz-secret') ? t('remoteCopyOk') : t('remoteCopy')}
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={onShowSecret}
                      disabled={!status.hostId || !status.hostSecretPresent}
                      className={SETTINGS_BTN_GHOST_CLS}
                    >
                      {t('remoteShowSecret')}
                    </button>
                  )}
                </div>
                {secretError && <div className="text-[11.5px] text-err">{secretError}</div>}

                <div className="border-t border-line/60 pt-2.5 space-y-2">
                  <div className="text-[12px] font-medium text-ink">{t('remoteWizardVpsStep2Title')}</div>
                  <input
                    value={relayDraft}
                    onChange={(e) => onRelayDraftChange(e.target.value)}
                    onBlur={commitWizardRelayUrl}
                    onKeyDown={(e) => e.key === 'Enter' && commitWizardRelayUrl()}
                    className={`${SETTINGS_INPUT_CLS} w-full font-mono text-[12px]`}
                    spellCheck={false}
                  />
                  {(relayInvalid || isWs) && <div className="text-[11.5px] text-warn">{t('remoteRelayUrlHint')}</div>}
                  {!status.enabled && (
                    <div>
                      <button type="button" onClick={() => pickChannel('vps')} className={SETTINGS_BTN_ACCENT_CLS}>
                        {t('remoteWizardEnableVps')}
                      </button>
                    </div>
                  )}
                  {status.relayUrl.trim() && (
                    <div className="flex items-center gap-2 text-[11.5px]">
                      {channelReady ? (
                        <>
                          <span className="h-2 w-2 shrink-0 rounded-full bg-ok" />
                          <span className="text-ok">{t('remoteWizardVpsConnectedOk')}</span>
                        </>
                      ) : primaryLegError ? (
                        <>
                          <span className="h-2 w-2 shrink-0 rounded-full bg-err" />
                          <span className="break-all text-err">{primaryLegError}</span>
                        </>
                      ) : (
                        <>
                          <BrandSpinner size={11} color="var(--accent)" />
                          <span className="text-ink-soft">{t('remoteWizardVpsConnecting')}</span>
                        </>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}
            {providerErrors.wizard && <div className="text-[11.5px] text-err">{providerErrors.wizard}</div>}
          </div>

          {/* Step 3 & Step 4: 手机打开 PWA + 就地扫码配对 */}
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
            <div className="rounded-xl border border-line/80 bg-bg/75 p-3.5 space-y-2.5">
              <div className="text-[12.5px] font-semibold text-ink">{t('remoteWizardStep3Title')}</div>
              {!channelReady ? (
                <p className="text-[11.5px] leading-5 text-ink-faint">{t('remoteWizardStep3Wait')}</p>
              ) : (
                <>
                  <p className="text-[11.5px] leading-5 text-ink-soft">{t('remoteWizardStep3Desc')}</p>
                  {channel === 'vps' && (
                    <div className="space-y-1">
                      <div className="text-[11px] text-ink-faint">{t('remoteWizardStep3VpsLabel')}</div>
                      <input
                        value={vpsPwaDraft}
                        onChange={(e) => {
                          setVpsPwaTouched(true);
                          setVpsPwaDraft(e.target.value);
                        }}
                        className={`${SETTINGS_INPUT_CLS} w-full font-mono text-[11.5px]`}
                        spellCheck={false}
                      />
                    </div>
                  )}
                  {entryUrl && (
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink">{entryUrl}</span>
                      <button type="button" onClick={() => onCopy(entryUrl, 'wiz-entry')} className={SETTINGS_BTN_GHOST_CLS}>
                        {isCopied('wiz-entry') ? t('remoteCopyOk') : t('remoteCopy')}
                      </button>
                    </div>
                  )}
                  {entryQrDataUrl && (
                    <div className="flex w-fit justify-center rounded-lg border border-line bg-white p-2" style={{ width: 192 }}>
                      <img src={entryQrDataUrl} alt="Mobile entry QR" width={176} height={176} />
                    </div>
                  )}
                </>
              )}
            </div>

            <div className="rounded-xl border border-line/80 bg-bg/75 p-3.5 space-y-2.5">
              <div className="text-[12.5px] font-semibold text-ink">{t('remoteWizardStep4Title')}</div>
              {!channelReady ? (
                <p className="text-[11.5px] leading-5 text-ink-faint">{t('remoteWizardStep4Wait')}</p>
              ) : (
                <>
                  <p className="text-[11.5px] leading-5 text-ink-soft">{t('remoteWizardStep4Desc')}</p>
                  <button
                    type="button"
                    onClick={onGenerateQr}
                    disabled={qrBusy || !status.enabled || !status.canGeneratePairing}
                    className={`inline-flex items-center gap-1.5 ${SETTINGS_BTN_ACCENT_CLS}`}
                  >
                    {qrBusy && <BrandSpinner size={12} color="#fff" />}
                    <span>{t('remoteGenerateQr')}</span>
                  </button>
                  {qrDataUrl && (
                    <div className="space-y-1.5">
                      <div className="text-[11px] text-ink-faint">{t('remoteQrExpires').replace('{s}', String(qrCountdown))}</div>
                      <div className="flex w-fit justify-center rounded-lg border border-line bg-white p-2" style={{ width: 192 }}>
                        <img src={qrDataUrl} alt="pairing QR" width={176} height={176} />
                      </div>
                    </div>
                  )}
                  {qrError && <div className="text-[11.5px] text-err">{qrError}</div>}
                </>
              )}
            </div>
          </div>

          {/* 完成态横幅 + Windows 托盘顺手开关 */}
          {newPairedDevice && (
            <div className="rounded-xl border border-ok/35 bg-ok/10 px-3.5 py-3 space-y-2">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-ok">
                <Sparkles size={14} className="shrink-0" />
                <span>{t('remoteWizardDoneTitle').replace('{name}', newPairedDevice.deviceName)}</span>
              </div>
              <p className="text-[11.5px] leading-5 text-ink-soft">{t('remoteWizardDoneDesc')}</p>
              {settings.closeBehavior === 'quit' && (
                platform === 'win32' && commit ? (
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-warn/30 bg-warn/10 px-3 py-2 text-[11.5px] text-warn">
                    <span className="min-w-0 flex-1">{t('remoteQuitWarn')}</span>
                    <button
                      type="button"
                      onClick={() => commit({ closeBehavior: 'tray' })}
                      className={SETTINGS_BTN_GHOST_CLS}
                    >
                      {t('remoteQuitSwitchTray')}
                    </button>
                  </div>
                ) : (
                  <div className="text-[11.5px] text-ink-soft">{t('remoteWizardKeepOpenTip')}</div>
                )
              )}
              <div className="flex justify-end">
                <button type="button" onClick={onDismiss} className={SETTINGS_BTN_ACCENT_CLS}>
                  {t('remoteWizardDoneFinish')}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
