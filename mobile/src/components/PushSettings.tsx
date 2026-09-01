/** PushSettings — 设置页「系统通知」卡片：PWA 安装为桌面图标后，
 *  可像原生 App 一样收到系统级通知（含 PWA 被划掉/后台时）。 */

import { useEffect, useState } from 'react';

import { currentPushStatus, disablePush, enablePush, needsInstallForPush, pushSupported, sendTestPush, type PushStatus } from '../push';
import { useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { BrandSpinner } from './BrandSpinner';
import { ConfirmDialog } from './ConfirmDialog';

type Busy = 'checking' | 'enabling' | 'testing' | 'disabling' | null;

export function PushSettings(): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const connState = useRemoteStore((s) => s.connState);
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState<Busy>('checking');
  const [confirmDisable, setConfirmDisable] = useState(false);

  const refresh = async (nextBusy: Busy = 'checking'): Promise<void> => {
    setBusy(nextBusy);
    setStatus(await currentPushStatus());
    setBusy(null);
  };

  useEffect(() => {
    void refresh('checking');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connected = connState === 'ready';
  const supported = pushSupported();
  const needsInstall = needsInstallForPush();
  const permission = status?.permission ?? 'default';
  const subscribed = status?.subscribed === true;

  const onEnable = (): void => {
    if (!connected) {
      showToast(t('pushConnectRequired'));
      return;
    }
    setBusy('enabling');
    void enablePush()
      .then((r) => {
        if (r.ok) {
          showToast(t('pushEnabledToast'));
        } else if (r.reason === 'denied') {
          showToast(t('pushDeniedToast'));
        } else if (r.reason === 'host_unsupported') {
          showToast(t('pushHostUnsupportedToast'));
        } else {
          showToast(t('pushEnableFailToast'));
        }
      })
      .catch(() => showToast(t('pushEnableFailToast')))
      .finally(() => void refresh(null));
  };

  const onDisable = (): void => {
    setConfirmDisable(true);
  };

  const onTest = (): void => {
    if (!connected) {
      showToast(t('pushConnectRequired'));
      return;
    }
    setBusy('testing');
    void sendTestPush()
      .then((r) => {
        if (r.ok) showToast(t('pushTestSentToast'));
        else if (r.reason === 'no_subscription') showToast(t('pushNoSubToast'));
        else showToast(t('pushSendFailToast'));
      })
      .catch(() => showToast(t('pushSendFailToast')))
      .finally(() => setBusy(null));
  };

  if (!supported) {
    return (
      <div className="mt-4 rounded-xl border p-3 text-[11.5px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}>
        {t('pushNotSupported')}
      </div>
    );
  }

  return (
    <div className="mt-4 rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium">{t('pushSectionTitle')}</span>
        <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>
          {busy === 'checking' ? (
            <BrandSpinner size={12} />
          ) : subscribed ? (
            t('pushStatusEnabled')
          ) : permission === 'denied' ? (
            t('pushStatusDenied')
          ) : (
            t('pushStatusDisabled')
          )}
        </span>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
        {t('pushDesc')}
        {needsInstall && t('pushIosHint')}
      </p>

      {permission === 'denied' ? (
        <button disabled className="mt-2.5 w-full rounded-xl py-2 text-[12.5px]" style={{ border: '1px solid var(--line)', color: 'var(--ink-faint)' }}>
          {t('pushDeniedBtn')}
        </button>
      ) : subscribed ? (
        <div className="mt-2.5 grid grid-cols-2 gap-2">
          <button
            onClick={onTest}
            disabled={busy !== null}
            className="flex items-center justify-center gap-1 rounded-xl py-2 text-[12.5px]"
            style={{ border: '1px solid var(--line)', opacity: busy !== null ? 0.55 : 1 }}
          >
            {busy === 'testing' && <BrandSpinner size={12} />}
            {t('pushSendTest')}
          </button>
          <button
            onClick={onDisable}
            disabled={busy !== null}
            className="rounded-xl py-2 text-[12.5px]"
            style={{ border: '1px solid var(--line)', color: 'var(--err)', opacity: busy !== null ? 0.55 : 1 }}
          >
            {busy === 'disabling' ? t('pushDisabling') : t('pushDisable')}
          </button>
        </div>
      ) : (
        <button
          onClick={onEnable}
          disabled={busy !== null || !connected}
          className="mt-2.5 flex w-full items-center justify-center gap-1 rounded-xl py-2 text-[12.5px] font-medium text-white"
          style={{ background: 'var(--accent)', opacity: busy !== null || !connected ? 0.5 : 1 }}
        >
          {busy === 'enabling' && <BrandSpinner size={12} />}
          {busy === 'enabling' ? t('pushEnabling') : connected ? t('pushEnable') : t('pushConnectFirst')}
        </button>
      )}

        <ConfirmDialog
          open={confirmDisable}
          title={t('pushDisable')}
          message={t('pushDisableConfirm')}
          danger
          onClose={() => setConfirmDisable(false)}
          onConfirm={() => {
            setConfirmDisable(false);
            setBusy('disabling');
            void disablePush()
              .catch(() => undefined)
              .finally(() => {
                showToast(t('pushDisabledToast'));
                void refresh(null);
              });
          }}
        />

    </div>
  );
}
