/** PushDeviceManager — 手机设置页「推送订阅设备」管理。
 *  显示所有已开启系统通知的设备，可只关闭某台设备的推送，不解除配对。 */

import { useCallback, useEffect, useState } from 'react';
import { Bell, BellOff, RefreshCw } from 'lucide-react';

import type { RemotePushDeviceView } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { relative } from './SessionCard';
import { BrandSpinner } from './BrandSpinner';
import { ConfirmDialog } from './ConfirmDialog';

export function PushDeviceManager({ onChanged }: { onChanged?: () => void }): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const connState = useRemoteStore((s) => s.connState);
  const currentDeviceId = useRemoteStore((s) => s.deviceId);
  const [devices, setDevices] = useState<RemotePushDeviceView[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [removeTarget, setRemoveTarget] = useState<{ id: string; name: string } | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    if (connState !== 'ready') {
      setDevices(null);
      return;
    }
    setLoading(true);
    try {
      setDevices(await client.call<RemotePushDeviceView[]>('push.list', undefined, 15_000));
    } catch {
      setDevices([]);
    } finally {
      setLoading(false);
    }
  }, [connState]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const remove = (deviceId: string, deviceName: string): void => {
    setRemoveTarget({ id: deviceId, name: deviceName });
  };

  const confirmRemove = async (deviceId: string): Promise<void> => {
    setBusyId(deviceId);
    try {
      setDevices(await client.call<RemotePushDeviceView[]>('push.remove', { deviceId }, 15_000));
      showToast(t('pushDeviceRemovedToast'));
      onChanged?.();
    } catch {
      showToast(t('pushDeviceRemoveFailToast'));
    } finally {
      setBusyId(null);
    }
  };

  const online = (lastSeenAt?: number): boolean => !!lastSeenAt && Date.now() - lastSeenAt < 120_000;

  return (
    <div className="mt-4 rounded-2xl bg-bg-panel/75 p-3.5">
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Bell size={14} style={{ color: 'var(--ink-soft)' }} />
          <span className="text-[13px] font-medium">{t('pushDeviceTitle')}</span>
          {devices && devices.length > 0 && (
            <span className="rounded-full px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}>
              {devices.length}
            </span>
          )}
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading || connState !== 'ready'}
          className="shrink-0 rounded-full p-1.5 transition active:scale-90 active:bg-bg-hover"
          style={{ opacity: loading || connState !== 'ready' ? 0.45 : 1 }}
          aria-label={t('refresh')}
        >
          <RefreshCw size={13} className={loading ? 'opacity-40' : ''} style={{ color: 'var(--ink-soft)' }} />
        </button>
      </div>

      <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
        {t('pushDeviceDesc')}
      </p>

      {devices === null ? (
        <div className="mt-3 flex items-center gap-2" style={{ color: 'var(--ink-faint)' }}>
          <BrandSpinner size={13} color="var(--accent)" />
          <span className="text-[11.5px]">{t('loading')}</span>
        </div>
      ) : devices.length === 0 ? (
        <div className="mt-2 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
          {t('pushDeviceNoDevices')}
        </div>
      ) : (
        <ul className="mt-2 divide-y" style={{ borderColor: 'var(--line)' }}>
          {devices.map((d) => (
            <li key={d.deviceId} className="flex items-center gap-2.5 py-2.5">
              <span
                className="h-1.5 w-1.5 shrink-0 self-center rounded-full"
                style={{ background: online(d.lastSeenAt) ? 'var(--ok)' : 'var(--ink-faint)' }}
              />
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-1.5">
                  <span className="truncate text-[12.5px] font-medium" style={{ color: 'var(--ink)' }}>
                    {d.deviceName}
                  </span>
                  {d.deviceId === currentDeviceId && (
                    <span className="shrink-0 rounded-full px-1.5 py-0.5 text-[9.5px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}>
                      {t('pushDeviceCurrent')}
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                  {d.endpointHost} · {t('pushDeviceUpdated', { time: relative(d.updatedAt) })}
                </div>
              </div>
              <button
                onClick={() => void remove(d.deviceId, d.deviceName)}
                disabled={busyId !== null}
                className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[10.5px]"
                style={{ border: '1px solid var(--line)', color: 'var(--err)', opacity: busyId !== null ? 0.5 : 1 }}
              >
                {busyId === d.deviceId ? <BrandSpinner size={11} color="var(--err)" /> : <BellOff size={12} />}
                {t('pushDeviceRemove')}
              </button>
            </li>
          ))}
        </ul>
      )}

        <ConfirmDialog
          open={!!removeTarget}
          title={t('pushDeviceRemove')}
          message={removeTarget ? t('pushDeviceConfirmRemove', { name: removeTarget.name }) : ''}
          danger
          busy={!!removeTarget && busyId === removeTarget.id}
          onClose={() => setRemoveTarget(null)}
          onConfirm={() => {
            if (!removeTarget) return;
            const target = removeTarget;
            setRemoveTarget(null);
            void confirmRemove(target.id);
          }}
        />

    </div>
  );
}
