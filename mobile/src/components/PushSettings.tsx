/** PushSettings — 设置页「系统通知」卡片：PWA 安装为桌面图标后，
 *  可像原生 App 一样收到系统级通知（含 PWA 被划掉/后台时）。 */

import { useEffect, useState } from 'react';

import { currentPushStatus, disablePush, enablePush, needsInstallForPush, pushSupported, sendTestPush, type PushStatus } from '../push';
import { useRemoteStore } from '../store/remoteStore';
import { BrandSpinner } from './BrandSpinner';

type Busy = 'checking' | 'enabling' | 'testing' | 'disabling' | null;

export function PushSettings(): JSX.Element {
  const showToast = useRemoteStore((s) => s.showToast);
  const connState = useRemoteStore((s) => s.connState);
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState<Busy>('checking');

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
      showToast('请先连接到桌面');
      return;
    }
    setBusy('enabling');
    void enablePush()
      .then((r) => {
        if (r.ok) {
          showToast('系统通知已开启');
        } else if (r.reason === 'denied') {
          showToast('通知权限被拒绝，请在系统设置中开启');
        } else if (r.reason === 'host_unsupported') {
          showToast('桌面主机不支持系统通知（safeStorage 不可用）');
        } else {
          showToast('开启失败，请重试');
        }
      })
      .catch(() => showToast('开启失败：请先连接桌面'))
      .finally(() => void refresh(null));
  };

  const onDisable = (): void => {
    if (!window.confirm('关闭系统通知？桌面将不再向这台手机推送。')) return;
    setBusy('disabling');
    void disablePush()
      .catch(() => undefined)
      .finally(() => {
        showToast('系统通知已关闭');
        void refresh(null);
      });
  };

  const onTest = (): void => {
    if (!connected) {
      showToast('请先连接到桌面');
      return;
    }
    setBusy('testing');
    void sendTestPush()
      .then((r) => {
        if (r.ok) showToast('测试通知已发送');
        else if (r.reason === 'no_subscription') showToast('尚未订阅，请先开启系统通知');
        else showToast('发送失败，请稍后重试');
      })
      .catch(() => showToast('发送失败：请先连接桌面'))
      .finally(() => setBusy(null));
  };

  if (!supported) {
    return (
      <div className="mt-4 rounded-xl border p-3 text-[11.5px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}>
        当前浏览器不支持系统级通知。Android 请用 Chrome 打开；iPhone/iPad 请用 iOS 16.4+ 的 Safari，并先「添加到主屏幕」安装 PWA。
      </div>
    );
  }

  return (
    <div className="mt-4 rounded-xl border p-3" style={{ borderColor: 'var(--line)', background: 'var(--bg-panel)' }}>
      <div className="flex items-center justify-between gap-2">
        <span className="text-[13px] font-medium">系统通知</span>
        <span className="text-[11px]" style={{ color: 'var(--ink-faint)' }}>
          {busy === 'checking' ? (
            <BrandSpinner size={12} />
          ) : subscribed ? (
            '已开启'
          ) : permission === 'denied' ? (
            '权限已关闭'
          ) : (
            '未开启'
          )}
        </span>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed" style={{ color: 'var(--ink-faint)' }}>
        开启后，任务完成、错误、定时任务与需要审批/回答的请求会像原生 App 一样弹出系统通知；点击直接进入对应会话。
        {needsInstall && ' iOS 需先将本页「添加到主屏幕」安装为 PWA。'}
      </p>

      {permission === 'denied' ? (
        <button disabled className="mt-2.5 w-full rounded-xl py-2 text-[12.5px]" style={{ border: '1px solid var(--line)', color: 'var(--ink-faint)' }}>
          通知权限已被拒绝，请在系统设置中允许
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
            发送测试通知
          </button>
          <button
            onClick={onDisable}
            disabled={busy !== null}
            className="rounded-xl py-2 text-[12.5px]"
            style={{ border: '1px solid var(--line)', color: 'var(--err)', opacity: busy !== null ? 0.55 : 1 }}
          >
            {busy === 'disabling' ? '关闭中' : '关闭'}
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
          {busy === 'enabling' ? '正在开启' : connected ? '开启系统通知' : '连接桌面后可开启'}
        </button>
      )}
    </div>
  );
}
