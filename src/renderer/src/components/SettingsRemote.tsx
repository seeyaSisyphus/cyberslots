/**
 * SettingsRemote — 设置页「远程连接」区块（docs/远程控制实施规格.md §4.9）。
 *
 * 订阅先于拉取（onRemoteStatus → remoteGetStatus）防缝隙丢状态；启用前检查
 * safeStorage 可用性（fail closed）；QR 载荷由主进程生成（cyberslots-pair:v1:
 * <base64url>），渲染层只负责 qrcode 渲染与倒计时，新码作废旧码。
 */

import { useEffect, useRef, useState } from 'react';
import { Bell, BellOff, Compass, RefreshCw, X } from 'lucide-react';
import QRCode from 'qrcode';

import { buildRemoteSetupPrompt } from '@shared/remoteSetupPrompt';
import type { AppSettings } from '@shared/types';
import { DEVICE_TRUST_HOURS_MAX, DEVICE_TRUST_HOURS_MIN, type RemotePushDeviceView, type RemoteRelayLegView, type RemoteStatusView } from '@shared/remote';
import type { RemoteConfigureRequest, RemoteScreencastInputConfigureRequest } from '@shared/ipc';
import { useLang, useT } from '../i18n';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { rlog } from '../log/logger';
import { confirmAction } from '../store/confirmStore';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import { SettingGroup, SettingInfoTip, SettingRow } from './SettingRow';
import {
  type PaneProps,
  Section,
  Segmented,
  SETTINGS_BTN_ACCENT_CLS,
  SETTINGS_BTN_GHOST_CLS,
  SETTINGS_CARD_CLS,
  SETTINGS_INPUT_CLS,
  Toggle,
} from './SettingsPrimitives';
import { LanRelayCard } from './SettingsRemoteLan';
import { RemotePromptTipButton } from './SettingsRemotePromptTip';
import { GenericRelayProviderCard } from './SettingsRemoteProviderCard';
import { TailscaleRelayCard } from './SettingsRemoteTailscale';
import { RemoteSetupWizard } from './SettingsRemoteWizard';
import { detectRendererPlatform, shouldAutoOpenWizard } from './settingsRemoteWizardModel';
/** 已由定制专卡渲染的内建通道 id；其余通道由 GenericRelayProviderCard 自动渲染。 */
const BESPOKE_PROVIDER_IDS = new Set(['tailscale', 'lan']);

/** 各腿连通统计：聚合状态不能掩盖单腿故障（2026-09-15 VPS 腿 4003 拒绝循环、
 *  顶部却因局域网腿在线显示「已连接」的事故教训）。 */
function legStats(status: RemoteStatusView): { up: number; total: number; partial: boolean } {
  const total = status.relays.length;
  const up = status.relays.filter((l) => l.connected).length;
  return { up, total, partial: up > 0 && up < total };
}

/** 连接状态点：连接中 BrandSpinner、部分连接琥珀点、已连绿点、离线灰点（会话状态图标统一映射）。 */
function StatusDot({ status }: { status: RemoteStatusView }): JSX.Element {
  const { up, partial } = legStats(status);
  if (status.enabled && up === 0 && !status.lastError) {
    return <BrandSpinner size={13} color="var(--accent)" />;
  }
  const cls = partial ? 'bg-warn' : status.connected ? 'bg-ok' : 'bg-ink-faint';
  return <span className={`h-2 w-2 shrink-0 self-center rounded-full ${cls}`} />;
}

/** 腿的归属标签：直接消费后端随腿下发的 kind / label，不再依据 URL 端口猜测通道归属。 */
function legLabel(leg: RemoteRelayLegView, status: RemoteStatusView, t: ReturnType<typeof useT>): string {
  if (leg.label) return leg.label;
  const kind = leg.kind ?? (leg.url === status.relayUrl ? 'primary' : 'extra');
  if (kind === 'primary') return t('remoteLegPrimary');
  if (kind === 'tailscale') return t('remoteLegTailscale');
  if (kind === 'lan') return t('remoteLegLan');
  if (kind === 'extra') return t('remoteLegExtra');
  return String(kind);
}

export function RemoteSection({
  settings,
  commit,
  searchQuery,
}: {
  settings: AppSettings;
  commit?: PaneProps['commit'];
  searchQuery?: string;
}): JSX.Element {
  const t = useT();
  const lang = useLang();
  const platform = detectRendererPlatform();
  const [status, setStatus] = useState<RemoteStatusView | null>(null);
  const wizardInitRef = useRef(false);
  const [wizardOpen, setWizardOpen] = useState(false);
  const [advancedExpanded, setAdvancedExpanded] = useState(false);
  const baselineDeviceIdsRef = useRef<Set<string>>(new Set());
  const statusPushVersion = useRef(0);
  const configureSeq = useRef(0);
  // relayUrl 草稿：输入过程不落盘，Enter/blur 提交。
  const [relayDraft, setRelayDraft] = useState('');
  const draftTouched = useRef(false);
  const [trustDraft, setTrustDraft] = useState('');
  const trustTouched = useRef(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const qrGenSeq = useRef(0);
  const [qrBusy, setQrBusy] = useState(false);
  const qrExpiresAtRef = useRef(0);
  const [qrCountdown, setQrCountdown] = useState(0);
  const [qrError, setQrError] = useState<string | null>(null);
  const [secretShown, setSecretShown] = useState(false);
  const [secretValue, setSecretValue] = useState<string | null>(null);
  const [secretError, setSecretError] = useState<string | null>(null);
  // 密钥复制 / 局域网地址复制两个独立反馈态：此前两者各自
  // `.catch(() => undefined)` 吞掉失败再无条件置位，复制没成功也弹「已复制」。
  const { isCopied, copy: copyText } = useCopyFeedback();
  const [pushDevices, setPushDevices] = useState<RemotePushDeviceView[] | null>(null);
  const [pushLoading, setPushLoading] = useState(false);
  // 额外中继地址草稿（多归）：输入过程不落盘，Enter/点按「添加」提交。
  const [extraDraft, setExtraDraft] = useState('');
  // 局域网中继：证书导出落盘路径回显（地址复制反馈见上方 useCopyFeedback）。
  const [lanCertSaved, setLanCertSaved] = useState<string | null>(null);
  const [lanCertError, setLanCertError] = useState<string | null>(null);
  const [providerErrors, setProviderErrors] = useState<Record<string, string>>({});
  const providerRequestSeq = useRef(new Map<string, number>());
  // 触控接管口令编辑态：草稿只存内存，两次输入一致才提交；口令永不回显。
  const [pinEditing, setPinEditing] = useState(false);
  const [pinDraft, setPinDraft] = useState('');
  const [pinDraft2, setPinDraft2] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinNotice, setPinNotice] = useState<string | null>(null);

  useEffect(() => {
    const applyStatus = (s: RemoteStatusView): void => {
      setStatus(s);
      setRelayDraft((prev) => (draftTouched.current ? prev : s.relayUrl));
      setTrustDraft((prev) => (trustTouched.current ? prev : String(s.deviceTrustHours)));
      if (!wizardInitRef.current) {
        wizardInitRef.current = true;
        const autoOpen = shouldAutoOpenWizard(s);
        setWizardOpen(autoOpen);
        if (autoOpen) baselineDeviceIdsRef.current = new Set(s.devices.map((d) => d.deviceId));
      }
    };
    // 先订阅再拉取：订阅前的状态变更不会漏（规格 4.9）。
    const unsub = window.cyberslots.onRemoteStatus((s) => {
      statusPushVersion.current += 1;
      applyStatus(s);
    });
    const pushAtStart = statusPushVersion.current;
    void window.cyberslots
      .remoteGetStatus()
      .then((s) => {
        if (statusPushVersion.current !== pushAtStart) return;
        applyStatus(s);
      })
      .catch(() => undefined);
    void window.cyberslots
      .remotePushList()
      .then(setPushDevices)
      .catch(() => setPushDevices([]));
    return () => {
      qrGenSeq.current += 1;
      unsub();
    };
  }, []);

  // QR 倒计时（10 分钟；新码作废旧码，过期自动隐藏）。
  useEffect(() => {
    if (!qrDataUrl) return;
    const timer = setInterval(() => {
      const left = Math.max(0, Math.ceil((qrExpiresAtRef.current - Date.now()) / 1000));
      setQrCountdown(left);
      if (left <= 0) setQrDataUrl(null);
    }, 1000);
    return () => clearInterval(timer);
  }, [qrDataUrl]);

  useEffect(() => {
    const healthy = new Set<string>();
    if (status?.lanRelay.running) healthy.add('lan');
    if (status?.tailscaleRelay.running) healthy.add('tailscale');
    for (const provider of status?.relayProviders ?? []) if (provider.running) healthy.add(provider.id);
    if (healthy.size === 0) return;
    setProviderErrors((current) => {
      const next = Object.fromEntries(Object.entries(current).filter(([id]) => !healthy.has(id)));
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [status]);

  const requestConfigure = async (req: RemoteConfigureRequest): Promise<RemoteStatusView> => {
    const seq = ++configureSeq.current;
    const pushAtStart = statusPushVersion.current;
    const next = await window.cyberslots.remoteConfigure(req);
    if (seq === configureSeq.current && statusPushVersion.current === pushAtStart) setStatus(next);
    return next;
  };

  const configure = async (enabled: boolean): Promise<void> => {
    try {
      await requestConfigure({ enabled });
      rlog.info('remote', 'configured', { enabled });
    } catch (err) {
      rlog.error('remote', 'configure failed', { enabled }, err);
    }
  };

  const commitRelayUrl = (): void => {
    const url = relayDraft.trim();
    if (url === status?.relayUrl) return;
    void requestConfigure({ enabled: status?.enabled ?? false, relayUrl: url })
      .then(() => {
        rlog.info('remote', 'relay url updated');
      })
      .catch((err) => rlog.error('remote', 'relay url update failed', undefined, err));
  };

  const extraDraftValid = /^wss?:\/\/[^\s]+$/i.test(extraDraft.trim());

  const configureExtras = (extras: string[]): void => {
    void requestConfigure({ enabled: status?.enabled ?? false, relayExtraUrls: extras })
      .then((next) => {
        rlog.info('remote', 'extra relays updated', { count: next.relayExtraUrls.length });
      })
      .catch((err) => rlog.error('remote', 'extra relays update failed', undefined, err));
  };

  const addExtraRelay = (): void => {
    const url = extraDraft.trim();
    if (!url || !extraDraftValid || !status) return;
    if (url === status.relayUrl || status.relayExtraUrls.includes(url)) return;
    configureExtras([...status.relayExtraUrls, url]);
    setExtraDraft('');
  };

  const configureProvider = (id: string, v: boolean, retry = false): void => {
    const requestId = (providerRequestSeq.current.get(id) ?? 0) + 1;
    providerRequestSeq.current.set(id, requestId);
    setProviderErrors((current) => {
      const next = { ...current };
      delete next[id];
      return next;
    });
    void requestConfigure({
      enabled: status?.enabled ?? false,
      providers: { [id]: { enabled: v } },
      ...(retry ? { retryProviderId: id } : {}),
    })
      .then(() => {
        if (providerRequestSeq.current.get(id) !== requestId) return;
        if (id === 'lan') setLanCertSaved(null);
        rlog.info('remote', 'relay provider toggled', { id, enabled: v, retry });
      })
      .catch((err) => {
        if (providerRequestSeq.current.get(id) === requestId) {
          const msg = err instanceof Error ? err.message : String(err);
          setProviderErrors((current) => ({ ...current, [id]: t('remoteProviderConfigureFailed').replace('{error}', msg) }));
        }
        rlog.error('remote', 'relay provider toggle failed', { id }, err);
      });
  };

  const exportLanCert = async (): Promise<void> => {
    setLanCertError(null);
    try {
      const p = await window.cyberslots.remoteExportLanCert();
      if (p) setLanCertSaved(p);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setLanCertError(t('remoteLanRelayExportFailed').replace('{error}', msg));
      rlog.warn('remote', 'lan cert export failed', { error: msg });
    }
  };

  const commitDeviceTrust = (): void => {
    if (!trustDraft.trim() && status) {
      trustTouched.current = false;
      setTrustDraft(String(status.deviceTrustHours));
      return;
    }
    const n = Number(trustDraft);
    if (!Number.isInteger(n) || n === status?.deviceTrustHours) return;
    const requestId = configureSeq.current + 1;
    const pushAtStart = statusPushVersion.current;
    void requestConfigure({ enabled: status?.enabled ?? false, deviceTrustHours: n })
      .then((next) => {
        if (requestId === configureSeq.current && statusPushVersion.current === pushAtStart) {
          setTrustDraft(String(next.deviceTrustHours));
        }
        rlog.info('remote', 'device trust hours updated', { deviceTrustHours: next.deviceTrustHours });
      })
      .catch((err) => rlog.error('remote', 'device trust hours update failed', undefined, err));
  };

  const generateQr = async (): Promise<void> => {
    const seq = ++qrGenSeq.current;
    setQrBusy(true);
    setQrError(null);
    setQrDataUrl(null);
    setQrCountdown(0);
    try {
      const { pairingCode, expiresAt } = await window.cyberslots.remoteGeneratePairing();
      const url = await QRCode.toDataURL(pairingCode, { width: 220, margin: 1 });
      if (seq !== qrGenSeq.current) return;
      qrExpiresAtRef.current = expiresAt;
      setQrCountdown(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)));
      setQrDataUrl(url);
      rlog.info('remote', 'pairing qr generated');
    } catch (err) {
      if (seq === qrGenSeq.current) {
        const msg = err instanceof Error ? err.message : String(err);
        setQrError(t('remoteQrGenerateFailed').replace('{error}', msg));
      }
      rlog.warn('remote', 'pairing qr failed');
    } finally {
      if (seq === qrGenSeq.current) setQrBusy(false);
    }
  };

  const showSecret = async (): Promise<void> => {
    setSecretError(null);
    try {
      setSecretValue(await window.cyberslots.remoteGetHostSecret());
      setSecretShown(true);
    } catch (err) {
      setSecretError(t('remoteSecretReadError'));
      rlog.warn('remote', 'host secret read failed', { error: err instanceof Error ? err.message : String(err) });
    }
  };

  const copySecret = (): void => {
    if (!secretValue) return;
    // 只在真的写成功时才给「已复制」；失败静默（不弹错）但不再假报。
    void copyText(secretValue, 'secret');
  };

  /** hostSecret 轮换：显式 rotateSecret 生成新值（旧密钥立即失效），二次确认后
   *  执行；桌面自动断开重连，用户必须同步 VPS env。 */
  const regenerateSecret = async (): Promise<void> => {
    if (!(await confirmAction({ message: t('remoteRegenerateConfirm'), danger: true }))) return;
    setSecretError(null);
    try {
      await requestConfigure({ enabled: status?.enabled ?? false, rotateSecret: true });
      setSecretShown(false);
      setSecretValue(null);
      rlog.info('remote', 'host secret regenerated');
    } catch (err) {
      setSecretError(t('remoteSecretRegenerateError'));
      rlog.error('remote', 'host secret regenerate failed', undefined, err);
    }
  };

  const revokeDevice = async (deviceId: string, name: string): Promise<void> => {
    if (!(await confirmAction({ message: t('remoteRevokeConfirm').replace('{name}', name), danger: true }))) return;
    try {
      setStatus(await window.cyberslots.remoteRevokeDevice(deviceId));
      rlog.info('remote', 'device revoked');
    } catch (err) {
      rlog.warn('remote', 'revoke failed', { deviceId });
    }
  };

  const refreshPushDevices = async (): Promise<void> => {
    setPushLoading(true);
    try {
      setPushDevices(await window.cyberslots.remotePushList());
    } catch {
      setPushDevices([]);
    } finally {
      setPushLoading(false);
    }
  };

  const removePushDevice = async (deviceId: string, name: string): Promise<void> => {
    if (!(await confirmAction({ message: t('remotePushRemoveConfirm').replace('{name}', name) }))) return;
    try {
      setPushDevices(await window.cyberslots.remotePushRemove(deviceId));
      rlog.info('remote', 'push subscription removed');
    } catch (err) {
      rlog.warn('remote', 'push remove failed', { deviceId });
    }
  };

  // -------------------------------------------------- 画面观测接管配置

  const configureCast = async (req: RemoteScreencastInputConfigureRequest): Promise<boolean> => {
    try {
      setStatus(await window.cyberslots.remoteScreencastInputConfigure(req));
      rlog.info('remote', 'screencast input configured', { fields: Object.keys(req).filter((k) => k !== 'pin') });
      return true;
    } catch (err) {
      rlog.error('remote', 'screencast input configure failed', undefined, err);
      return false;
    }
  };

  const savePin = async (): Promise<void> => {
    if (!/^\d{6}$/.test(pinDraft) || pinDraft !== pinDraft2) {
      setPinError(t('remoteCastPinMismatch'));
      return;
    }
    setPinError(null);
    if (!(await configureCast({ pin: pinDraft }))) {
      setPinError(t('remoteCastPinSaveFailed'));
      return;
    }
    setPinEditing(false);
    setPinDraft('');
    setPinDraft2('');
    setPinNotice(t('remoteCastPinSaved'));
    setTimeout(() => setPinNotice(null), 3000);
  };

  const clearPin = async (): Promise<void> => {
    setPinError(null);
    if (!(await configureCast({ clearPin: true }))) {
      setPinError(t('remoteCastPinClearFailed'));
      return;
    }
    setPinNotice(t('remoteCastPinCleared'));
    setTimeout(() => setPinNotice(null), 3000);
  };

  const revokeCastGrants = async (): Promise<void> => {
    if (!(await confirmAction({ message: t('remoteCastRevokeConfirm'), danger: true }))) return;
    try {
      setStatus(await window.cyberslots.remoteScreencastInputRevoke());
      rlog.info('remote', 'screencast input grants revoked');
    } catch (err) {
      rlog.warn('remote', 'screencast input revoke failed', {});
    }
  };

  if (!status) {
    return (
      <div className="py-4">
        <BrandSpinner size={14} color="var(--accent)" />
      </div>
    );
  }

  const relayInvalid = relayDraft.trim().length > 0 && !/^wss?:\/\/[^\s]+$/i.test(relayDraft.trim());
  const isWs = /^ws:\/\//i.test(status.relayUrl);
  const hasPairingRelay = Boolean(status.canGeneratePairing);
  const extraProviders = (status.relayProviders ?? []).filter((p) => !BESPOKE_PROVIDER_IDS.has(p.id));
  const stats = legStats(status);
  const statusLabel = !status.enabled
    ? t('remoteStatusOffline')
    : stats.partial
      ? `${t('remoteStatusPartial')} (${stats.up}/${stats.total})`
      : status.connected
        ? t('remoteStatusConnected')
        : `${t('remoteStatusConnecting')}${status.reconnectAttempt > 1 ? ` (#${status.reconnectAttempt})` : ''}`;
  const showFullSettings = !wizardOpen || advancedExpanded || Boolean(searchQuery?.trim());
  const vpsPrompt = buildRemoteSetupPrompt({ channel: 'vps', lang, platform });

  const openWizard = (): void => {
    baselineDeviceIdsRef.current = new Set(status.devices.map((d) => d.deviceId));
    setWizardOpen(true);
  };

  return (
    <div className="space-y-6">
      {wizardOpen ? (
        <RemoteSetupWizard
          status={status}
          settings={settings}
          commit={commit}
          baselineDeviceIds={baselineDeviceIdsRef.current}
          relayDraft={relayDraft}
          relayInvalid={relayInvalid}
          isWs={isWs}
          onRelayDraftChange={(val) => {
            draftTouched.current = true;
            setRelayDraft(val);
          }}
          onCommitRelayUrl={commitRelayUrl}
          onConfigure={async (req) => {
            setProviderErrors((current) => {
              if (!('wizard' in current)) return current;
              const next = { ...current };
              delete next.wizard;
              return next;
            });
            try {
              await requestConfigure(req);
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              setProviderErrors((current) => ({
                ...current,
                wizard: t('remoteProviderConfigureFailed').replace('{error}', msg),
              }));
              rlog.error('remote', 'wizard configure failed', undefined, err);
            }
          }}
          onRetryProvider={(id) => configureProvider(id, true, true)}
          onExportLanCert={() => void exportLanCert()}
          lanCertSaved={lanCertSaved}
          lanCertError={lanCertError}
          providerErrors={providerErrors}
          secretShown={secretShown}
          secretValue={secretValue}
          secretError={secretError}
          onShowSecret={() => void showSecret()}
          onCopy={(text, key) => void copyText(text, key)}
          isCopied={isCopied}
          qrBusy={qrBusy}
          qrDataUrl={qrDataUrl}
          qrCountdown={qrCountdown}
          qrError={qrError}
          onGenerateQr={() => void generateQr()}
          onDismiss={() => {
            setWizardOpen(false);
            setAdvancedExpanded(false);
          }}
        />
      ) : (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={openWizard}
            className={`inline-flex items-center gap-1.5 ${SETTINGS_BTN_GHOST_CLS}`}
          >
            <Compass size={13} className="text-accent" />
            <span>{t('remoteWizardOpen')}</span>
          </button>
        </div>
      )}

      {wizardOpen && (
        <div className="flex justify-center">
          <button
            type="button"
            onClick={() => setAdvancedExpanded((v) => !v)}
            className={SETTINGS_BTN_GHOST_CLS}
          >
            {advancedExpanded ? t('remoteWizardAdvancedHide') : t('remoteWizardAdvancedShow')}
          </button>
        </div>
      )}

      {showFullSettings && (
      <>
      {/* 总开关与设备信任窗口 */}
      <SettingGroup>
        <SettingRow label={t('remoteEnableLabel')} hint={t('remoteEnableHint')}>
          <Tip content={!status.safeStorageAvailable ? 'safeStorage unavailable' : undefined} disabled={status.safeStorageAvailable}>
            <Toggle checked={status.enabled} disabled={!status.safeStorageAvailable} onChange={(v) => void configure(v)} />
          </Tip>
        </SettingRow>
        <SettingRow label={t('remoteDeviceTrustLabel')} hint={t('remoteDeviceTrustHint')}>
          <input
            type="number"
            min={DEVICE_TRUST_HOURS_MIN}
            max={DEVICE_TRUST_HOURS_MAX}
            step={1}
            value={trustDraft}
            onChange={(e) => {
              trustTouched.current = true;
              setTrustDraft(e.target.value);
            }}
            onBlur={commitDeviceTrust}
            onKeyDown={(e) => e.key === 'Enter' && commitDeviceTrust()}
            className={`${SETTINGS_INPUT_CLS} w-20 py-1 font-mono text-ui`}
            spellCheck={false}
          />
          <span className="text-[12px] text-ink-faint">{t('remoteDeviceTrustHours')}</span>
        </SettingRow>
      </SettingGroup>

      {/* closeBehavior=quit 提醒：仅 Windows 支持缩到托盘，其余系统提示保持窗口开启 */}
      {status.enabled && settings.closeBehavior === 'quit' && (
        <div data-settings-row className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-warn/35 bg-warn/10 px-4 py-3 text-[12px] leading-5 text-warn">
          <span className="min-w-0 flex-1">{platform === 'win32' ? t('remoteQuitWarn') : t('remoteWizardKeepOpenTip')}</span>
          {platform === 'win32' && commit && (
            <button type="button" onClick={() => commit({ closeBehavior: 'tray' })} className={SETTINGS_BTN_GHOST_CLS}>
              {t('remoteQuitSwitchTray')}
            </button>
          )}
        </div>
      )}

      {/* 中继与连接通道 */}
      <Section title={t('remoteRelaysSection')}>
        <div className="space-y-3">
          {/* 主中继地址 + 分腿实时状态 + 多归地址 */}
          <div data-settings-row data-settings-hint={t('remoteRelayUrlHint')} className={`group/row ${SETTINGS_CARD_CLS}`}>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-1 text-ui font-medium text-ink">
                <span>{t('remoteRelayUrl')}</span>
                <SettingInfoTip content={t('remoteRelayUrlHint')} />
              </div>
              <div className="flex items-center gap-2">
                <RemotePromptTipButton
                  label={t('remoteVpsPromptBtn')}
                  tipTitle={t('remoteVpsPromptTipTitle')}
                  prompt={vpsPrompt}
                  copyKey="vps-prompt"
                  isCopied={isCopied}
                  onCopy={(text, key) => void copyText(text, key)}
                  compact
                />
                <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-line bg-bg px-2.5 py-0.5 text-[11.5px] font-medium text-ink-soft">
                  <StatusDot status={status} />
                  <span>{statusLabel}</span>
                </span>
              </div>
            </div>
            <input
              value={relayDraft}
              onChange={(e) => {
                draftTouched.current = true;
                setRelayDraft(e.target.value);
              }}
              onBlur={commitRelayUrl}
              onKeyDown={(e) => e.key === 'Enter' && commitRelayUrl()}
              className={`${SETTINGS_INPUT_CLS} mt-2.5 w-full font-mono text-[12px]`}
              spellCheck={false}
            />
            {(relayInvalid || isWs) && <div className="mt-1.5 text-[11.5px] text-warn">{t('remoteRelayUrlHint')}</div>}
            {/* 分腿状态清单：每条腿的状态/重连计数/错误归属逐条列出——聚合「已连接」
                不再掩盖单腿故障（VPS 腿 4003 拒绝时一眼可见是哪条腿、什么原因）。 */}
            {status.enabled && status.relays.length > 0 && (
              <ul className="mt-2.5 space-y-1.5 rounded-lg bg-bg/80 px-3 py-2">
                {status.relays.map((leg) => (
                  <li key={leg.url} className="text-[11.5px]">
                    <div className="flex items-center gap-2">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${leg.connected ? 'bg-ok' : leg.lastError ? 'bg-err' : 'bg-ink-faint'}`} />
                      <span className="w-20 shrink-0 truncate font-medium text-ink-soft">{legLabel(leg, status, t)}</span>
                      <span className="min-w-0 flex-1 truncate font-mono text-ink-faint">{leg.url}</span>
                      {!leg.connected && leg.reconnectAttempt > 0 && <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">#{leg.reconnectAttempt}</span>}
                    </div>
                    {leg.lastError && <div className="mt-0.5 break-all pl-3.5 text-err">{leg.lastError}</div>}
                  </li>
                ))}
              </ul>
            )}

            {/* 额外中继地址（多归）：每条地址一腿，状态点来自 status.relays */}
            <div data-settings-row data-settings-hint={t('remoteExtraRelaysHint')} className="group/row mt-3 border-t border-line/60 pt-3">
              <div className="flex items-center gap-1 text-[12px] font-medium text-ink-soft">
                <span>{t('remoteExtraRelaysLabel')}</span>
                <SettingInfoTip content={t('remoteExtraRelaysHint')} />
              </div>
              {status.relayExtraUrls.length > 0 && (
                <ul className="mt-2 space-y-1.5">
                  {status.relayExtraUrls.map((url) => {
                    const leg = status.relays.find((l) => l.url === url);
                    return (
                      <li key={url} className="flex items-center gap-2 rounded-lg bg-bg/80 px-2.5 py-1.5">
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${leg?.connected ? 'bg-ok' : 'bg-ink-faint'}`} />
                        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">{url}</span>
                        <button
                          onClick={() => configureExtras(status.relayExtraUrls.filter((u) => u !== url))}
                          className="shrink-0 rounded-md p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                          aria-label="remove extra relay"
                        >
                          <X size={12} />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="mt-2 flex items-center gap-2">
                <input
                  value={extraDraft}
                  onChange={(e) => setExtraDraft(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && addExtraRelay()}
                  placeholder="wss://relay-lan.example.com/ws"
                  className={`${SETTINGS_INPUT_CLS} min-w-0 flex-1 font-mono text-[12px]`}
                  spellCheck={false}
                />
                <button onClick={addExtraRelay} disabled={!extraDraftValid} className={SETTINGS_BTN_GHOST_CLS}>
                  {t('remoteExtraRelaysAdd')}
                </button>
              </div>
            </div>
          </div>

          {/* Tailscale Serve 免费加密穿透（免 VPS、免自签证书） */}
          <TailscaleRelayCard
            remoteEnabled={status.enabled}
            tailscale={status.tailscaleRelay}
            configError={providerErrors.tailscale}
            isCopied={isCopied}
            onCopy={(text, key) => void copyText(text, key)}
            onToggle={(v) => configureProvider('tailscale', v)}
            onRetry={() => configureProvider('tailscale', true, true)}
          />

          {/* 局域网中继（内置本机腿）：wss 自签证书，手机安装一次证书后局域网直连 */}
          <LanRelayCard
            remoteEnabled={status.enabled}
            lanRelay={status.lanRelay}
            lanCertSaved={lanCertSaved}
            lanCertError={lanCertError}
            configError={providerErrors.lan}
            isCopied={isCopied}
            onCopy={(text, key) => void copyText(text, key)}
            onToggle={(v) => configureProvider('lan', v)}
            onExportCert={() => void exportLanCert()}
          />

          {/* 可扩展通道通用卡片（未来注册的新通道自动呈现，零前端硬编码改动） */}
          {extraProviders.map((provider) => (
            <GenericRelayProviderCard
              key={provider.id}
              remoteEnabled={status.enabled}
              provider={provider}
              configError={providerErrors[provider.id]}
              isCopied={isCopied}
              onCopy={(text, key) => void copyText(text, key)}
              onToggle={configureProvider}
              onRetry={(id) => configureProvider(id, true, true)}
            />
          ))}
        </div>
      </Section>

      {/* 手机端界面偏好与画面接管 */}
      <Section title={t('remoteMobilePrefsTitle')} hint={t('remoteMobilePrefsHint')}>
        <div className="space-y-3">
          <SettingGroup>
            <SettingRow label={t('remoteMobileThemeLabel')}>
              <Segmented
                value={status.mobileTheme ?? 'dark'}
                options={[
                  { id: 'light', label: t('remoteMobileThemeLight') },
                  { id: 'dark', label: t('remoteMobileThemeDark') },
                  { id: 'system', label: t('remoteMobileThemeSystem') },
                ]}
                onChange={(val) => {
                  const nextTheme = val as 'dark' | 'light' | 'system';
                  void requestConfigure({ enabled: status.enabled, mobileTheme: nextTheme })
                    .then(() => {
                      rlog.info('remote', 'mobile theme updated', { mobileTheme: nextTheme });
                    })
                    .catch((err) => rlog.error('remote', 'mobile theme update failed', undefined, err));
                }}
              />
            </SettingRow>
            <SettingRow label={t('remoteMobileLangLabel')}>
              <Segmented
                value={status.mobileLanguage ?? 'zh'}
                options={[
                  { id: 'zh', label: t('remoteMobileLangZh') },
                  { id: 'en', label: t('remoteMobileLangEn') },
                  { id: 'auto', label: t('remoteMobileLangAuto') },
                ]}
                onChange={(val) => {
                  const nextLang = val as 'zh' | 'en' | 'auto';
                  void requestConfigure({ enabled: status.enabled, mobileLanguage: nextLang })
                    .then(() => {
                      rlog.info('remote', 'mobile language updated', { mobileLanguage: nextLang });
                    })
                    .catch((err) => rlog.error('remote', 'mobile language update failed', undefined, err));
                }}
              />
            </SettingRow>
          </SettingGroup>

          {/* 手机画面观测与触控接管 */}
          <div data-settings-row data-settings-hint={t('remoteCastHint')} className={`group/row ${SETTINGS_CARD_CLS}`}>
            <div className="flex items-center justify-between gap-6">
              <div className="flex min-w-0 flex-1 items-center gap-1 text-ui font-medium text-ink">
                <span>{t('remoteCastLabel')}</span>
                <SettingInfoTip content={t('remoteCastHint')} />
              </div>
              <Toggle
                checked={status.screencastInput.enabled}
                onChange={(v) => void configureCast({ enabled: v })}
              />
            </div>
            {status.screencastInput.enabled && (
              <div className="mt-3 divide-y divide-line/60 border-t border-line/60">
                {/* 接管口令（6 位数字；本体不回显，只显设置状态） */}
                <div className="py-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                    <div className="min-w-0 flex-1">
                      <div className="text-[12.5px] font-medium text-ink">{t('remoteCastPinLabel')}</div>
                      <div className="mt-0.5 flex items-center gap-1.5 text-[11.5px]">
                        <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${status.screencastInput.pinSet ? 'bg-ok' : 'bg-warn'}`} />
                        <span className={status.screencastInput.pinSet ? 'text-ok' : 'text-ink-soft'}>
                          {status.screencastInput.pinSet ? t('remoteCastPinSet') : t('remoteCastPinUnset')}
                        </span>
                      </div>
                    </div>
                    {!pinEditing && (
                      <div className="flex shrink-0 items-center gap-2">
                        <button onClick={() => setPinEditing(true)} className={SETTINGS_BTN_GHOST_CLS}>
                          {status.screencastInput.pinSet ? t('remoteCastPinChange') : t('remoteCastPinSetBtn')}
                        </button>
                        {status.screencastInput.pinSet && (
                          <button onClick={() => void clearPin()} className={SETTINGS_BTN_GHOST_CLS}>
                            {t('remoteCastPinClear')}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  {pinEditing && (
                    <div className="mt-2.5 flex flex-wrap items-center gap-2">
                      <input
                        type="password"
                        inputMode="numeric"
                        autoComplete="off"
                        maxLength={6}
                        value={pinDraft}
                        onChange={(e) => setPinDraft(e.target.value.replace(/\D/g, ''))}
                        placeholder={t('remoteCastPinPlaceholder')}
                        className={`${SETTINGS_INPUT_CLS} w-28 font-mono text-[12px]`}
                      />
                      <input
                        type="password"
                        inputMode="numeric"
                        autoComplete="off"
                        maxLength={6}
                        value={pinDraft2}
                        onChange={(e) => setPinDraft2(e.target.value.replace(/\D/g, ''))}
                        onKeyDown={(e) => e.key === 'Enter' && void savePin()}
                        placeholder={t('remoteCastPinConfirmPlaceholder')}
                        className={`${SETTINGS_INPUT_CLS} w-28 font-mono text-[12px]`}
                      />
                      <button
                        onClick={() => void savePin()}
                        disabled={!/^\d{6}$/.test(pinDraft) || pinDraft2.length !== 6}
                        className={SETTINGS_BTN_ACCENT_CLS}
                      >
                        {status.screencastInput.pinSet ? t('remoteCastPinChange') : t('remoteCastPinSetBtn')}
                      </button>
                      <button
                        onClick={() => {
                          setPinEditing(false);
                          setPinDraft('');
                          setPinDraft2('');
                          setPinError(null);
                        }}
                        className={SETTINGS_BTN_GHOST_CLS}
                      >
                        {t('cancel')}
                      </button>
                    </div>
                  )}
                  {pinError && <div className="mt-1.5 text-[11.5px] text-err">{pinError}</div>}
                  {pinNotice && <div className="mt-1.5 text-[11.5px] text-ok">{pinNotice}</div>}
                </div>

                {/* 口令有效期（固定窗口；修改立即作废现有放行） */}
                <div data-settings-row data-settings-hint={t('remoteCastTtlHint')} className="group/row flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <span className="flex items-center gap-1 text-[12.5px] font-medium text-ink-soft">
                    <span>{t('remoteCastTtlLabel')}</span>
                    <SettingInfoTip content={t('remoteCastTtlHint')} />
                  </span>
                  <Segmented
                    small
                    value={String(status.screencastInput.ttlMin)}
                    options={[5, 15, 30, 60, 120, 240, 480].map((m) => ({
                      id: String(m),
                      label: m < 60 ? t('remoteCastTtlMin').replace('{n}', String(m)) : t('remoteCastTtlHour').replace('{n}', String(m / 60)),
                    }))}
                    onChange={(v) => void configureCast({ ttlMin: Number(v) })}
                  />
                </div>

                {/* 源档位：日常浏览器 / 电脑桌面（off = 结构性禁止，pin = 口令放行） */}
                <div data-settings-row data-settings-hint={t('remoteCastEverydayHint')} className="group/row flex flex-wrap items-center justify-between gap-3 py-2.5">
                  <span className="flex items-center gap-1 text-[12.5px] font-medium text-ink-soft">
                    <span>{t('remoteCastEverydayLabel')}</span>
                    <SettingInfoTip content={t('remoteCastEverydayHint')} />
                  </span>
                  <Segmented
                    small
                    value={status.screencastInput.everyday}
                    options={[
                      { id: 'pin', label: t('remoteCastModePin') },
                      { id: 'off', label: t('remoteCastModeOff') },
                    ]}
                    onChange={(v) => void configureCast({ everyday: v as 'off' | 'pin' })}
                  />
                </div>

                <div className="py-2.5">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <div className="text-[12.5px] font-medium text-ink-soft">{t('remoteCastComputerLabel')}</div>
                      <div className="mt-0.5 text-[11.5px] leading-4 text-warn/90">{t('remoteCastComputerHint')}</div>
                    </div>
                    <Segmented
                      small
                      value={status.screencastInput.computer}
                      options={[
                        { id: 'pin', label: t('remoteCastModePin') },
                        { id: 'off', label: t('remoteCastModeOff') },
                      ]}
                      onChange={(v) => void configureCast({ computer: v as 'off' | 'pin' })}
                    />
                  </div>
                </div>

                {/* 吊销全部放行 */}
                <div className="flex items-center justify-between gap-3 pt-2.5">
                  <span className="text-[11.5px] text-ink-faint">
                    {status.screencastInput.unlockedCount > 0
                      ? t('remoteCastUnlockedNow').replace('{n}', String(status.screencastInput.unlockedCount))
                      : ''}
                  </span>
                  <button
                    onClick={() => void revokeCastGrants()}
                    disabled={status.screencastInput.unlockedCount === 0}
                    className={`${SETTINGS_BTN_GHOST_CLS} text-err`}
                  >
                    {t('remoteCastRevoke')}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      </Section>

      {/* 配对与设备管理 */}
      <Section title={t('remotePairingSection')}>
        <div className="space-y-3">
          <SettingGroup>
            {/* Host Secret */}
            <div data-settings-row data-settings-hint={`${t('remoteHostSecretHint')} ${t('remoteSecretSyncHint')}`} className="group/row px-4 py-3">
              <div className="flex items-center gap-1 text-ui font-medium text-ink">
                <span>{t('remoteHostSecret')}</span>
                <SettingInfoTip content={`${t('remoteHostSecretHint')} ${t('remoteSecretSyncHint')}`} />
              </div>
              <div className="mt-2 flex items-center gap-2">
                <input
                  readOnly
                  value={status.hostSecretPresent ? (secretShown && secretValue ? secretValue : '••••••••••••••••••••••••') : t('remoteSecretEmpty')}
                  className={`${SETTINGS_INPUT_CLS} min-w-0 flex-1 font-mono text-[12px]`}
                  spellCheck={false}
                />
                {secretShown ? (
                  <>
                    <button onClick={copySecret} className={SETTINGS_BTN_ACCENT_CLS}>
                      {isCopied('secret') ? t('remoteCopyOk') : t('remoteCopy')}
                    </button>
                    <button onClick={() => void regenerateSecret()} className={SETTINGS_BTN_GHOST_CLS}>
                      {t('remoteRegenerateSecret')}
                    </button>
                  </>
                ) : (
                  <>
                    <button onClick={() => void showSecret()} disabled={!status.hostId || !status.hostSecretPresent} className={SETTINGS_BTN_GHOST_CLS}>
                      {t('remoteShowSecret')}
                    </button>
                    <button onClick={() => void regenerateSecret()} disabled={!status.hostId || !status.hostSecretPresent} className={SETTINGS_BTN_GHOST_CLS}>
                      {t('remoteRegenerateSecret')}
                    </button>
                  </>
                )}
              </div>
              {secretError && <div className="mt-1.5 text-[11.5px] text-err">{secretError}</div>}
            </div>

            {/* 配对二维码 */}
            <div data-settings-row className="px-4 py-3">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-ui font-medium text-ink">{t('remoteGenerateQr')}</div>
                  {qrDataUrl && (
                    <div className="mt-0.5 truncate text-[11.5px] text-ink-faint">
                      {t('remoteQrExpires').replace('{s}', String(qrCountdown))}
                    </div>
                  )}
                </div>
                <button
                  onClick={() => void generateQr()}
                  disabled={qrBusy || !status.enabled || !hasPairingRelay}
                  className={`flex items-center gap-1.5 ${SETTINGS_BTN_ACCENT_CLS}`}
                >
                  {qrBusy && <BrandSpinner size={12} color="#fff" />}
                  {t('remoteGenerateQr')}
                </button>
              </div>
              {status.enabled && !hasPairingRelay && (
                <div className="mt-1.5 text-[11.5px] text-ink-faint">{t('remoteQrNeedRelayHint')}</div>
              )}
              {qrError && <div className="mt-1.5 text-[11.5px] text-err">{qrError}</div>}
              {qrDataUrl && (
                <div className="mt-3 flex w-fit justify-center rounded-lg border border-line bg-white p-2" style={{ width: 238 }}>
                  <img src={qrDataUrl} alt="pairing QR" width={220} height={220} />
                </div>
              )}
            </div>
          </SettingGroup>

          {/* 已配对设备 */}
          <div data-settings-row className={SETTINGS_CARD_CLS}>
            <div className="text-ui font-medium text-ink">{t('remoteDevices')}</div>
            {status.devices.length === 0 ? (
              <div className="mt-2 text-[11.5px] text-ink-faint">{t('remoteNoDevices')}</div>
            ) : (
              <ul className="mt-2 divide-y divide-line/60">
                {status.devices.map((d) => (
                  <li key={d.deviceId} className="flex items-baseline gap-3 py-2">
                    <span className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${Date.now() - d.lastSeenAt < 120_000 ? 'bg-ok' : 'bg-ink-faint'}`} />
                    <span className="min-w-0 flex-1 truncate text-ui leading-[19px] text-ink">{d.deviceName}</span>
                    <span className="shrink-0 text-[11px] leading-[19px] text-ink-faint">
                      {t('remoteLastSeen')} {new Date(d.lastSeenAt).toLocaleString()}
                    </span>
                    <button
                      onClick={() => void revokeDevice(d.deviceId, d.deviceName)}
                      className="shrink-0 self-center rounded-lg border border-line bg-bg px-2.5 py-1 text-[11px] leading-[17px] text-err transition hover:bg-bg-hover active:scale-[0.98]"
                    >
                      {t('remoteRevoke')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* 推送订阅设备 */}
          <div data-settings-row data-settings-hint={t('remotePushDevicesHint')} className={`group/row ${SETTINGS_CARD_CLS}`}>
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-1.5">
                <Bell size={14} className="shrink-0 text-ink-soft" />
                <span className="text-ui font-medium text-ink">{t('remotePushDevices')}</span>
                <SettingInfoTip content={t('remotePushDevicesHint')} />
                {pushDevices && pushDevices.length > 0 && (
                  <span className="rounded-full bg-bg-active px-1.5 py-0.5 text-[10px] leading-[14px] text-ink-soft">{pushDevices.length}</span>
                )}
              </div>
              <button
                onClick={() => void refreshPushDevices()}
                disabled={pushLoading}
                className="shrink-0 rounded-lg border border-line bg-bg p-1.5 text-ink-soft transition hover:bg-bg-hover hover:text-ink active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40"
                aria-label={t('refreshPushSubs')}
              >
                <RefreshCw size={13} className={pushLoading ? 'opacity-40' : ''} />
              </button>
            </div>
            {pushDevices === null ? (
              <div className="mt-3 flex items-center gap-2 text-ink-faint">
                <BrandSpinner size={13} color="var(--accent)" />
                <span className="text-[11.5px]"></span>
              </div>
            ) : pushDevices.length === 0 ? (
              <div className="mt-2 text-[11.5px] text-ink-faint">{t('remotePushNoDevices')}</div>
            ) : (
              <ul className="mt-2 divide-y divide-line/60">
                {pushDevices.map((d) => (
                  <li key={d.deviceId} className="flex items-center gap-3 py-2">
                    <span className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${Date.now() - d.updatedAt < 120_000 ? 'bg-ok' : 'bg-ink-faint'}`} />
                    <span className="min-w-0 flex-1 truncate text-ui leading-[19px] text-ink">{d.deviceName}</span>
                    <span className="hidden shrink-0 text-[10.5px] leading-[19px] text-ink-faint sm:block">{d.endpointHost}</span>
                    <span className="shrink-0 text-[11px] leading-[19px] text-ink-faint">
                      {t('remoteLastSeen')} {new Date(d.updatedAt).toLocaleString()}
                    </span>
                    <button
                      onClick={() => void removePushDevice(d.deviceId, d.deviceName)}
                      className="flex shrink-0 items-center gap-1 self-center rounded-lg border border-line bg-bg px-2.5 py-1 text-[11px] leading-[17px] text-err transition hover:bg-bg-hover active:scale-[0.98]"
                    >
                      <BellOff size={12} />
                      {t('remotePushRemove')}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      </Section>
      </>
      )}
    </div>
  );
}
