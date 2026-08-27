/** PushDeviceManager — 手机设置页「推送订阅设备」管理。
 *  显示所有已开启系统通知的设备，可只关闭某台设备的推送，不解除配对。 */

import { useCallback, useEffect, useState } from 'react';
import { Bell, BellOff, RefreshCw } from 'lucide-react';

import type { RemotePushDeviceView } from '../rpc/protocol';
import { client, useRemoteStore } from '../store/remoteStore';
import { relative } from './SessionCard';
import { BrandSpinner } from './BrandSpinner';

export function PushDeviceManager({ onChanged }: { onChanged?: () => void }): JSX.Element {
  const showToast = useRemoteStore((s) => s.showToast);
  const connState = useRemoteStore((s) => s.connState);
  const currentDeviceId = useRemoteStore((s) => s.deviceId);
  const [devices, setDevices] = useState<RemotePushDeviceView[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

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

  const remove = async (deviceId: string, deviceName: string): Promise<void> => {
    if (!window.confirm(`关闭「${deviceName}」的系统通知？设备仍保持配对。`)) return;
    setBusyId(deviceId);
    try {
      setDevices(await client.call<RemotePushDeviceView[]>('push.remove', { deviceId }, 15_000));
      showToast('已关闭该系统通知');
      onChanged?.();
    } catch {
      showToast('关闭失败，请重试');
    } finally {
      setBusyId(null);
    }
  };

  const online = (lastSeenAt?: number): boolean => !!lastSeenAt && Date.now() - lastSeenAt < 120_000;

  return (
    <div className="mt-4 rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Bell size={14} style={{ color: 'var(--ink-soft)' }} />
          <span className="text-[13px] font-medium">推送订阅设备</span>
          {devices && devices.length > 0 && (
            <span className="rounded-full px-1.5 py-0.5 text-[10px]" style={{ background: 'var(--bg-active)', color: 'var(--ink-soft)' }}>
              {devices.length}
            </span>
          )}
        </div>
        <button
          onClick={() => void refresh()}
          disabled={loading || connState !== 'ready'}
          className="shrink-0 rounded-lg p-1.5"
          style={{ border: '1px solid var(--line)', opacity: loading || connState !== 'ready' ? 0.45 : 1 }}
          aria-label="刷新"
        >
          <RefreshCw size={13} className={loading ? 'opacity-40' : ''} style={{ color: 'var(--ink-soft)' }} />
        </button>
      </div>

      <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
        已开启系统通知的设备；关闭只停止推送，不会解除配对。
      </p>

      {devices === null ? (
        <div className="mt-3 flex items-center gap-2" style={{ color: 'var(--ink-faint)' }}>
          <BrandSpinner size={13} />
          <span className="text-[11.5px]">正在加载…</span>
        </div>
      ) : devices.length === 0 ? (
        <div className="mt-2 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
          暂无设备开启系统通知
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
                      本机
                    </span>
                  )}
                </div>
                <div className="mt-0.5 truncate text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
                  {d.endpointHost} · 更新于 {relative(d.updatedAt)}
                </div>
              </div>
              <button
                onClick={() => void remove(d.deviceId, d.deviceName)}
                disabled={busyId !== null}
                className="flex shrink-0 items-center gap-1 rounded-lg px-2 py-1 text-[10.5px]"
                style={{ border: '1px solid var(--line)', color: 'var(--err)', opacity: busyId !== null ? 0.5 : 1 }}
              >
                {busyId === d.deviceId ? <BrandSpinner size={11} /> : <BellOff size={12} />}
                关闭通知
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
