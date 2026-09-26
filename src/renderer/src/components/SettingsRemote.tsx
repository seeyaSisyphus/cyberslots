/**
 * SettingsRemote — 设置页「远程连接」区块（docs/远程控制实施规格.md §4.9）。
 *
 * 订阅先于拉取（onRemoteStatus → remoteGetStatus）防缝隙丢状态；启用前检查
 * safeStorage 可用性（fail closed）；QR 载荷由主进程生成（cyberslots-pair:v1:
 * <base64url>），渲染层只负责 qrcode 渲染与倒计时，新码作废旧码。
 */

import { useEffect, useRef, useState } from 'react';
import { Bell, BellOff, RefreshCw, X } from 'lucide-react';
import QRCode from 'qrcode';

import type { AppSettings } from '@shared/types';
import { DEVICE_TRUST_HOURS_MAX, DEVICE_TRUST_HOURS_MIN, type RemotePushDeviceView, type RemoteStatusView } from '@shared/remote';
import type { RemoteScreencastInputConfigureRequest } from '@shared/ipc';
import { useT } from '../i18n';
import { useCopyFeedback } from '../hooks/useCopyFeedback';
import { rlog } from '../log/logger';
import { confirmAction } from '../store/confirmStore';
import { BrandSpinner } from './brand';
import { Tip } from './Tip';
import { Section, Segmented, Toggle } from './SettingsView';

const INPUT_CLS = 'rounded-lg border border-line bg-bg-input px-2.5 py-1.5 text-ui outline-none placeholder:text-ink-faint';
const BTN_GHOST_CLS = 'shrink-0 rounded-lg border border-line px-3 py-1.5 text-ui transition hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-40';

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

/** 腿的归属标签：主地址 = 主中继；环回 = 内置局域网中继；其余 = 额外中继。 */
function legLabel(url: string, status: RemoteStatusView, t: ReturnType<typeof useT>): string {
  if (url === status.relayUrl) return t('remoteLegPrimary');
  try {
    const h = new URL(url).hostname;
    if (h === '127.0.0.1' || h === 'localhost') return t('remoteLegLan');
  } catch {
    /* 非法地址按额外中继展示 */
  }
  return t('remoteLegExtra');
}

export function RemoteSection({ settings }: { settings: AppSettings }): JSX.Element {
  const t = useT();
  const [status, setStatus] = useState<RemoteStatusView | null>(null);
  // relayUrl 草稿：输入过程不落盘，Enter/blur 提交。
  const [relayDraft, setRelayDraft] = useState('');
  const draftTouched = useRef(false);
  const [trustDraft, setTrustDraft] = useState('');
  const trustTouched = useRef(false);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const qrExpiresAtRef = useRef(0);
  const [qrCountdown, setQrCountdown] = useState(0);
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
  // 触控接管口令编辑态：草稿只存内存，两次输入一致才提交；口令永不回显。
  const [pinEditing, setPinEditing] = useState(false);
  const [pinDraft, setPinDraft] = useState('');
  const [pinDraft2, setPinDraft2] = useState('');
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinNotice, setPinNotice] = useState<string | null>(null);

  useEffect(() => {
    // 先订阅再拉取：订阅前的状态变更不会漏（规格 4.9）。
    const unsub = window.cyberslots.onRemoteStatus((s) => {
      setStatus(s);
      setTrustDraft((prev) => (trustTouched.current ? prev : String(s.deviceTrustHours)));
    });
    void window.cyberslots
      .remoteGetStatus()
      .then((s) => {
        setStatus(s);
        setRelayDraft((prev) => (draftTouched.current ? prev : s.relayUrl));
        setTrustDraft((prev) => (trustTouched.current ? prev : String(s.deviceTrustHours)));
      })
      .catch(() => undefined);
    void window.cyberslots
      .remotePushList()
      .then(setPushDevices)
      .catch(() => setPushDevices([]));
    return unsub;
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

  const configure = async (enabled: boolean): Promise<void> => {
    try {
      const next = await window.cyberslots.remoteConfigure({ enabled });
      setStatus(next);
      rlog.info('remote', 'configured', { enabled });
    } catch (err) {
      rlog.error('remote', 'configure failed', { enabled }, err);
    }
  };

  const commitRelayUrl = (): void => {
    const url = relayDraft.trim();
    if (!url || url === status?.relayUrl) return;
    void window.cyberslots
      .remoteConfigure({ enabled: status?.enabled ?? false, relayUrl: url })
      .then((next) => {
        setStatus(next);
        rlog.info('remote', 'relay url updated');
      })
      .catch((err) => rlog.error('remote', 'relay url update failed', undefined, err));
  };

  const extraDraftValid = /^wss?:\/\/[^\s]+$/i.test(extraDraft.trim());

  const configureExtras = (extras: string[]): void => {
    void window.cyberslots
      .remoteConfigure({ enabled: status?.enabled ?? false, relayExtraUrls: extras })
      .then((next) => {
        setStatus(next);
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

  const configureLanRelay = (v: boolean): void => {
    void window.cyberslots
      .remoteConfigure({ enabled: status?.enabled ?? false, lanRelayEnabled: v })
      .then((next) => {
        setStatus(next);
        setLanCertSaved(null);
        rlog.info('remote', 'lan relay toggled', { enabled: v });
      })
      .catch((err) => rlog.error('remote', 'lan relay toggle failed', undefined, err));
  };

  const copyLanAddr = (): void => {
    const url = status?.lanRelay.url;
    if (!url) return;
    // 只在真的写成功时才给「已复制」；失败静默（不弹错）但不再假报。
    void copyText(url, 'lan');
  };

  const exportLanCert = async (): Promise<void> => {
    try {
      const p = await window.cyberslots.remoteExportLanCert();
      if (p) setLanCertSaved(p);
    } catch (err) {
      rlog.warn('remote', 'lan cert export failed', { error: err instanceof Error ? err.message : String(err) });
    }
  };

  const commitDeviceTrust = (): void => {
    const n = Number(trustDraft);
    if (!Number.isInteger(n) || n === status?.deviceTrustHours) return;
    void window.cyberslots
      .remoteConfigure({ enabled: status?.enabled ?? false, deviceTrustHours: n })
      .then((next) => {
        setStatus(next);
        setTrustDraft(String(next.deviceTrustHours));
        rlog.info('remote', 'device trust hours updated', { deviceTrustHours: next.deviceTrustHours });
      })
      .catch((err) => rlog.error('remote', 'device trust hours update failed', undefined, err));
  };

  const generateQr = async (): Promise<void> => {
    try {
      const { pairingCode, expiresAt } = await window.cyberslots.remoteGeneratePairing();
      qrExpiresAtRef.current = expiresAt;
      setQrCountdown(Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000)));
      const url = await QRCode.toDataURL(pairingCode, { width: 220, margin: 1 });
      setQrDataUrl(url);
      rlog.info('remote', 'pairing qr generated');
    } catch (err) {
      rlog.warn('remote', 'pairing qr failed');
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
      const next = await window.cyberslots.remoteConfigure({ enabled: true, rotateSecret: true });
      setStatus(next);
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

  const configureCast = async (req: RemoteScreencastInputConfigureRequest): Promise<void> => {
    try {
      setStatus(await window.cyberslots.remoteScreencastInputConfigure(req));
      rlog.info('remote', 'screencast input configured', { fields: Object.keys(req).filter((k) => k !== 'pin') });
    } catch (err) {
      rlog.error('remote', 'screencast input configure failed', undefined, err);
    }
  };

  const savePin = async (): Promise<void> => {
    if (!/^\d{6}$/.test(pinDraft) || pinDraft !== pinDraft2) {
      setPinError(t('remoteCastPinMismatch'));
      return;
    }
    setPinError(null);
    await configureCast({ pin: pinDraft });
    setPinEditing(false);
    setPinDraft('');
    setPinDraft2('');
    setPinNotice(t('remoteCastPinSaved'));
    setTimeout(() => setPinNotice(null), 3000);
  };

  const clearPin = async (): Promise<void> => {
    await configureCast({ clearPin: true });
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
      <Section title={t('settingsToolRemote')}>
        <BrandSpinner size={14} color="var(--accent)" />
      </Section>
    );
  }

  const relayInvalid = relayDraft.trim().length > 0 && !/^wss?:\/\/[^\s]+$/i.test(relayDraft.trim());
  const isWs = /^ws:\/\//i.test(status.relayUrl);

  return (
    <Section title={t('settingsToolRemote')}>
      <div className="space-y-3">
        {/* 总开关 */}
        <div className="flex items-center justify-between gap-6 rounded-xl border border-line px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="text-ui font-medium">{t('remoteEnableLabel')}</div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('remoteEnableHint')}</div>
          </div>
          <Tip content={!status.safeStorageAvailable ? 'safeStorage unavailable' : undefined} disabled={status.safeStorageAvailable}>
            <Toggle checked={status.enabled} disabled={!status.safeStorageAvailable} onChange={(v) => void configure(v)} />
          </Tip>
        </div>

        {/* 中继地址 + 连接状态 */}
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="mb-1.5 flex items-baseline gap-2 text-ui font-medium">
            <StatusDot status={status} />
            <span>
              {!status.enabled
                ? t('remoteStatusOffline')
                : legStats(status).partial
                  ? `${t('remoteStatusPartial')} (${legStats(status).up}/${legStats(status).total})`
                  : status.connected
                    ? t('remoteStatusConnected')
                    : `${t('remoteStatusConnecting')}${status.reconnectAttempt > 1 ? ` (#${status.reconnectAttempt})` : ''}`}
            </span>
          </div>
          <input
            value={relayDraft}
            onChange={(e) => {
              draftTouched.current = true;
              setRelayDraft(e.target.value);
            }}
            onBlur={commitRelayUrl}
            onKeyDown={(e) => e.key === 'Enter' && commitRelayUrl()}
            className={`${INPUT_CLS} w-full font-mono text-[12px]`}
            spellCheck={false}
          />
          <div className="mt-1 text-[11px] text-ink-faint">{t('remoteRelayUrlHint')}</div>
          {(relayInvalid || isWs) && <div className="mt-1 text-[11px] text-warn">{t('remoteRelayUrlHint')}</div>}
          {/* 分腿状态清单：每条腿的状态/重连计数/错误归属逐条列出——聚合「已连接」
              不再掩盖单腿故障（VPS 腿 4003 拒绝时一眼可见是哪条腿、什么原因）。 */}
          {status.enabled && status.relays.length > 0 && (
            <ul className="mt-2 space-y-1">
              {status.relays.map((leg) => (
                <li key={leg.url} className="text-[11px]">
                  <div className="flex items-center gap-1.5">
                    <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${leg.connected ? 'bg-ok' : leg.lastError ? 'bg-err' : 'bg-ink-faint'}`} />
                    <span className="shrink-0 text-ink-soft">{legLabel(leg.url, status, t)}</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-ink-faint">{leg.url}</span>
                    {!leg.connected && leg.reconnectAttempt > 0 && <span className="shrink-0 text-ink-faint">#{leg.reconnectAttempt}</span>}
                  </div>
                  {leg.lastError && <div className="ml-3 mt-0.5 break-all text-err">{leg.lastError}</div>}
                </li>
              ))}
            </ul>
          )}

          {/* 额外中继地址（多归）：每条地址一腿，状态点来自 status.relays */}
          <div className="mt-2.5 border-t border-line/60 pt-2.5">
            <div className="text-[12px] text-ink-soft">{t('remoteExtraRelaysLabel')}</div>
            <div className="mt-0.5 text-[11px] text-ink-faint">{t('remoteExtraRelaysHint')}</div>
            {status.relayExtraUrls.length > 0 && (
              <ul className="mt-1.5 space-y-1">
                {status.relayExtraUrls.map((url) => {
                  const leg = status.relays.find((l) => l.url === url);
                  return (
                    <li key={url} className="flex items-center gap-2">
                      <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${leg?.connected ? 'bg-ok' : 'bg-ink-faint'}`} />
                      <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{url}</span>
                      <button
                        onClick={() => configureExtras(status.relayExtraUrls.filter((u) => u !== url))}
                        className="shrink-0 rounded-md border border-line p-1 text-ink-soft transition hover:bg-bg-hover"
                        aria-label="remove extra relay"
                      >
                        <X size={12} />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
            <div className="mt-1.5 flex items-center gap-2">
              <input
                value={extraDraft}
                onChange={(e) => setExtraDraft(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && addExtraRelay()}
                placeholder="wss://relay-lan.example.com/ws"
                className={`${INPUT_CLS} min-w-0 flex-1 font-mono text-[12px]`}
                spellCheck={false}
              />
              <button onClick={addExtraRelay} disabled={!extraDraftValid} className={BTN_GHOST_CLS}>
                {t('remoteExtraRelaysAdd')}
              </button>
            </div>
          </div>
        </div>

        {/* 局域网中继（内置本机腿）：wss 自签证书，手机安装一次证书后局域网直连 */}
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="flex items-center justify-between gap-6">
            <div className="min-w-0 flex-1">
              <div className="text-ui font-medium">{t('remoteLanRelayLabel')}</div>
              <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('remoteLanRelayHint')}</div>
            </div>
            <Toggle checked={status.lanRelay.enabled} disabled={!status.enabled} onChange={(v) => configureLanRelay(v)} />
          </div>
          {status.lanRelay.enabled && (
            <div className="mt-2.5 border-t border-line/60 pt-2.5">
              <div className="flex items-center gap-2">
                {status.lanRelay.running && status.lanRelay.url ? (
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-ok" />
                ) : (
                  <BrandSpinner size={12} color="var(--accent)" />
                )}
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{status.lanRelay.url ?? t('remoteLanRelayStarting')}</span>
                {status.lanRelay.url && (
                  <button onClick={copyLanAddr} className={BTN_GHOST_CLS}>
                    {isCopied('lan') ? t('remoteCopyOk') : t('remoteCopy')}
                  </button>
                )}
                <button onClick={() => void exportLanCert()} className={BTN_GHOST_CLS}>
                  {t('remoteLanRelayExportCert')}
                </button>
              </div>
              {status.lanRelay.error && <div className="mt-1 text-[11px] text-err">{status.lanRelay.error}</div>}
              {lanCertSaved && <div className="mt-1 text-[11px] text-ok">{t('remoteLanRelayExportDone').replace('{path}', lanCertSaved)}</div>}
              <div className="mt-1.5 text-[11px] leading-relaxed text-ink-faint">{t('remoteLanRelayCertHint')}</div>
            </div>
          )}
        </div>

        {/* 设备信任时长（小时） */}
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('remoteDeviceTrustLabel')}</div>
          <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('remoteDeviceTrustHint')}</div>
          <div className="mt-2 flex items-center gap-2">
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
              className={`${INPUT_CLS} w-28 font-mono text-[12px]`}
              spellCheck={false}
            />
            <span className="text-[12px] text-ink-faint">{t('remoteDeviceTrustHours')}</span>
          </div>
        </div>

        {/* 手机端界面偏好 */}
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('remoteMobilePrefsTitle')}</div>
          <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('remoteMobilePrefsHint')}</div>
          <div className="mt-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[12px] text-ink-soft">{t('remoteMobileThemeLabel')}</span>
              <Segmented
                value={status.mobileTheme ?? 'dark'}
                options={[
                  { id: 'light', label: t('remoteMobileThemeLight') },
                  { id: 'dark', label: t('remoteMobileThemeDark') },
                  { id: 'system', label: t('remoteMobileThemeSystem') },
                ]}
                onChange={(val) => {
                  const nextTheme = val as 'dark' | 'light' | 'system';
                  void window.cyberslots
                    .remoteConfigure({ enabled: status.enabled, mobileTheme: nextTheme })
                    .then((next) => {
                      setStatus(next);
                      rlog.info('remote', 'mobile theme updated', { mobileTheme: nextTheme });
                    })
                    .catch((err) => rlog.error('remote', 'mobile theme update failed', undefined, err));
                }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line/60 pt-2.5">
              <span className="text-[12px] text-ink-soft">{t('remoteMobileLangLabel')}</span>
              <Segmented
                value={status.mobileLanguage ?? 'zh'}
                options={[
                  { id: 'zh', label: t('remoteMobileLangZh') },
                  { id: 'en', label: t('remoteMobileLangEn') },
                  { id: 'auto', label: t('remoteMobileLangAuto') },
                ]}
                onChange={(val) => {
                  const nextLang = val as 'zh' | 'en' | 'auto';
                  void window.cyberslots
                    .remoteConfigure({ enabled: status.enabled, mobileLanguage: nextLang })
                    .then((next) => {
                      setStatus(next);
                      rlog.info('remote', 'mobile language updated', { mobileLanguage: nextLang });
                    })
                    .catch((err) => rlog.error('remote', 'mobile language update failed', undefined, err));
                }}
              />
            </div>
          </div>
        </div>
        {/* 手机画面观测与触控接管 */}
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="flex items-center justify-between gap-6">
            <div className="min-w-0 flex-1">
              <div className="text-ui font-medium">{t('remoteCastLabel')}</div>
              <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('remoteCastHint')}</div>
            </div>
            <Toggle
              checked={status.screencastInput.enabled}
              onChange={(v) => void configureCast({ enabled: v })}
            />
          </div>
          {status.screencastInput.enabled && (
            <div className="mt-2.5 space-y-3 border-t border-line/60 pt-2.5">
              {/* 接管口令（6 位数字；本体不回显，只显设置状态） */}
              <div>
                <div className="flex items-center gap-2">
                  <span className="text-[12px] text-ink-soft">{t('remoteCastPinLabel')}</span>
                  <span
                    className={`rounded-md px-1.5 py-0.5 text-[10px] leading-[14px] ${
                      status.screencastInput.pinSet ? 'bg-ok/15 text-ok' : 'bg-warn/15 text-warn'
                    }`}
                  >
                    {status.screencastInput.pinSet ? t('remoteCastPinSet') : t('remoteCastPinUnset')}
                  </span>
                </div>
                {pinEditing ? (
                  <div className="mt-2 flex flex-wrap items-center gap-2">
                    <input
                      type="password"
                      inputMode="numeric"
                      autoComplete="off"
                      maxLength={6}
                      value={pinDraft}
                      onChange={(e) => setPinDraft(e.target.value.replace(/\D/g, ''))}
                      placeholder={t('remoteCastPinPlaceholder')}
                      className={`${INPUT_CLS} w-28 font-mono text-[12px]`}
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
                      className={`${INPUT_CLS} w-28 font-mono text-[12px]`}
                    />
                    <button
                      onClick={() => void savePin()}
                      disabled={!/^\d{6}$/.test(pinDraft) || pinDraft2.length !== 6}
                      className="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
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
                      className={BTN_GHOST_CLS}
                    >
                      {t('cancel')}
                    </button>
                  </div>
                ) : (
                  <div className="mt-2 flex items-center gap-2">
                    <button onClick={() => setPinEditing(true)} className={BTN_GHOST_CLS}>
                      {status.screencastInput.pinSet ? t('remoteCastPinChange') : t('remoteCastPinSetBtn')}
                    </button>
                    {status.screencastInput.pinSet && (
                      <button onClick={() => void clearPin()} className={BTN_GHOST_CLS}>
                        {t('remoteCastPinClear')}
                      </button>
                    )}
                  </div>
                )}
                {pinError && <div className="mt-1 text-[11px] text-err">{pinError}</div>}
                {pinNotice && <div className="mt-1 text-[11px] text-ok">{pinNotice}</div>}
              </div>
              {/* 口令有效期（固定窗口；修改立即作废现有放行） */}
              <div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-[12px] text-ink-soft">{t('remoteCastTtlLabel')}</span>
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
                <div className="mt-1 text-[11px] text-ink-faint">{t('remoteCastTtlHint')}</div>
              </div>
              {/* 源档位：日常浏览器 / 电脑桌面（off = 结构性禁止，pin = 口令放行） */}
              <div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-[12px] text-ink-soft">{t('remoteCastEverydayLabel')}</span>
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
                <div className="mt-1 text-[11px] text-ink-faint">{t('remoteCastEverydayHint')}</div>
              </div>
              <div>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <span className="text-[12px] text-ink-soft">{t('remoteCastComputerLabel')}</span>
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
                <div className="mt-1 text-[11px] text-warn/90">{t('remoteCastComputerHint')}</div>
              </div>
              {/* 吊销全部放行 */}
              <div className="flex items-center justify-between gap-3 border-t border-line/60 pt-2.5">
                <span className="text-[11px] text-ink-faint">
                  {status.screencastInput.unlockedCount > 0
                    ? t('remoteCastUnlockedNow').replace('{n}', String(status.screencastInput.unlockedCount))
                    : ''}
                </span>
                <button
                  onClick={() => void revokeCastGrants()}
                  disabled={status.screencastInput.unlockedCount === 0}
                  className="shrink-0 rounded-lg border border-line px-3 py-1.5 text-ui text-err transition hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {t('remoteCastRevoke')}
                </button>
              </div>
            </div>
          )}
        </div>
        {/* Host Secret */}
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('remoteHostSecret')}</div>
          <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('remoteHostSecretHint')}</div>
          <div className="mt-2 flex items-center gap-2">
            <input
              readOnly
              value={status.hostSecretPresent ? (secretShown && secretValue ? secretValue : '••••••••••••••••••••••••') : t('remoteSecretEmpty')}
              className={`${INPUT_CLS} min-w-0 flex-1 font-mono text-[12px]`}
              spellCheck={false}
            />
            {secretShown ? (
              <>
                <button onClick={copySecret} className="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90">
                  {isCopied('secret') ? t('remoteCopyOk') : t('remoteCopy')}
                </button>
                <button onClick={() => void regenerateSecret()} className={BTN_GHOST_CLS}>
                  {t('remoteRegenerateSecret')}
                </button>
              </>
            ) : (
              <>
                <button onClick={() => void showSecret()} disabled={!status.hostId || !status.hostSecretPresent} className={BTN_GHOST_CLS}>
                  {t('remoteShowSecret')}
                </button>
                <button onClick={() => void regenerateSecret()} disabled={!status.hostId || !status.hostSecretPresent} className={BTN_GHOST_CLS}>
                  {t('remoteRegenerateSecret')}
                </button>
              </>
            )}
          </div>
          {secretError && <div className="mt-1 text-[11px] text-err">{secretError}</div>}
          <div className="mt-1.5 text-[11px] leading-relaxed text-ink-faint">{t('remoteSecretSyncHint')}</div>
        </div>

        {/* 配对二维码 */}
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <div className="text-ui font-medium">{t('remoteGenerateQr')}</div>
              <div className="mt-0.5 truncate text-[11.5px] text-ink-faint">
                {qrDataUrl ? t('remoteQrExpires').replace('{s}', String(qrCountdown)) : t('settingsToolRemoteHint')}
              </div>
            </div>
            <button
              onClick={() => void generateQr()}
              disabled={!status.enabled}
              className="shrink-0 rounded-lg bg-accent px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {t('remoteGenerateQr')}
            </button>
          </div>
          {qrDataUrl && (
            <div className="mt-3 flex w-fit justify-center rounded-lg bg-white p-2" style={{ width: 236 }}>
              <img src={qrDataUrl} alt="pairing QR" width={220} height={220} />
            </div>
          )}
        </div>

        {/* 已配对设备 */}
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="text-ui font-medium">{t('remoteDevices')}</div>
          {status.devices.length === 0 ? (
            <div className="mt-2 text-[11.5px] text-ink-faint">{t('remoteNoDevices')}</div>
          ) : (
            <ul className="mt-2 divide-y divide-line">
              {status.devices.map((d) => (
                <li key={d.deviceId} className="flex items-baseline gap-3 py-2">
                  <span className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${Date.now() - d.lastSeenAt < 120_000 ? 'bg-ok' : 'bg-ink-faint'}`} />
                  <span className="min-w-0 flex-1 truncate text-ui leading-[19px]">{d.deviceName}</span>
                  <span className="shrink-0 text-[11px] text-ink-faint leading-[19px]">
                    {t('remoteLastSeen')} {new Date(d.lastSeenAt).toLocaleString()}
                  </span>
                  <button
                    onClick={() => void revokeDevice(d.deviceId, d.deviceName)}
                    className="shrink-0 self-center rounded-lg border border-line px-2 py-1 text-[11px] leading-[17px] text-err transition hover:bg-bg-hover"
                  >
                    {t('remoteRevoke')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* 推送订阅设备 */}
        <div className="rounded-xl border border-line px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <Bell size={14} className="shrink-0 text-ink-soft" />
              <span className="text-ui font-medium">{t('remotePushDevices')}</span>
              {pushDevices && pushDevices.length > 0 && (
                <span className="rounded-full bg-bg-active px-1.5 py-0.5 text-[10px] leading-[14px] text-ink-soft">{pushDevices.length}</span>
              )}
            </div>
            <button
              onClick={() => void refreshPushDevices()}
              disabled={pushLoading}
              className="shrink-0 rounded-lg border border-line p-1.5 text-ink-soft transition hover:bg-bg-hover disabled:cursor-not-allowed disabled:opacity-40"
              aria-label="刷新推送订阅"
            >
              <RefreshCw size={13} className={pushLoading ? 'opacity-40' : ''} />
            </button>
          </div>
          <div className="mt-0.5 text-[11.5px] text-ink-faint">{t('remotePushDevicesHint')}</div>
          {pushDevices === null ? (
            <div className="mt-3 flex items-center gap-2 text-ink-faint">
              <BrandSpinner size={13} color="var(--accent)" />
              <span className="text-[11.5px]"></span>
            </div>
          ) : pushDevices.length === 0 ? (
            <div className="mt-2 text-[11.5px] text-ink-faint">{t('remotePushNoDevices')}</div>
          ) : (
            <ul className="mt-2 divide-y divide-line">
              {pushDevices.map((d) => (
                <li key={d.deviceId} className="flex items-center gap-3 py-2">
                  <span className={`h-1.5 w-1.5 shrink-0 self-center rounded-full ${Date.now() - d.updatedAt < 120_000 ? 'bg-ok' : 'bg-ink-faint'}`} />
                  <span className="min-w-0 flex-1 truncate text-ui leading-[19px]">{d.deviceName}</span>
                  <span className="hidden shrink-0 text-[10.5px] text-ink-faint leading-[19px] sm:block">{d.endpointHost}</span>
                  <span className="shrink-0 text-[11px] text-ink-faint leading-[19px]">
                    {t('remoteLastSeen')} {new Date(d.updatedAt).toLocaleString()}
                  </span>
                  <button
                    onClick={() => void removePushDevice(d.deviceId, d.deviceName)}
                    className="flex shrink-0 items-center gap-1 self-center rounded-lg border border-line px-2 py-1 text-[11px] leading-[17px] text-err transition hover:bg-bg-hover"
                  >
                    <BellOff size={12} />
                    {t('remotePushRemove')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        {/* closeBehavior=quit 提醒：关窗即退出，远程不可用 */}
        {status.enabled && settings.closeBehavior === 'quit' && (
          <div className="rounded-xl border border-warn/40 bg-warn/10 px-4 py-3 text-[12px] text-warn">{t('remoteQuitWarn')}</div>
        )}
      </div>
    </Section>
  );
}
