/** SettingsPage — 只读展示 + 断开配对（规格 §5.4）。Web Push 未启用说明。 */

import { useRemoteStore } from '../store/remoteStore';

export default function SettingsPage(): JSX.Element {
  const deviceName = useRemoteStore((s) => s.deviceName);
  const deviceId = useRemoteStore((s) => s.deviceId);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const hostId = useRemoteStore((s) => s.hostId);
  const hostInfo = useRemoteStore((s) => s.hostInfo);
  const settings = useRemoteStore((s) => s.settings);
  const unpair = useRemoteStore((s) => s.unpair);

  const rows: Array<[string, string]> = [
    ['主机', hostInfo?.hostName ?? '—'],
    ['桌面版本', hostInfo?.appVersion ?? '—'],
    ['协议版本', String(settings ? 1 : '—')],
    ['中继地址', relayUrl],
    ['设备名称', deviceName],
    ['设备 ID', deviceId || '—'],
  ];

  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col px-5 py-6" style={{ color: 'var(--ink)' }}>
      <h1 className="text-lg font-semibold">设置</h1>
      <div className="mt-4 overflow-hidden rounded-xl border" style={{ borderColor: 'var(--line)' }}>
        {rows.map(([k, v], i) => (
          <div key={k} className="flex items-baseline justify-between gap-3 px-3 py-2.5 text-[12.5px]" style={{ background: i % 2 === 0 ? 'var(--bg-panel)' : 'transparent' }}>
            <span style={{ color: 'var(--ink-faint)' }}>{k}</span>
            <span className="min-w-0 truncate font-mono text-[11px]">{v}</span>
          </div>
        ))}
      </div>

      <div className="mt-4 rounded-xl border p-3 text-[11.5px]" style={{ borderColor: 'var(--line)', color: 'var(--ink-faint)' }}>
        推送说明：当前版本需主动打开本页面才能看到新审批与消息（无 Web Push）；iOS 可能清理浏览器存储导致需要重新扫码配对。
      </div>

      <button
        onClick={() => {
          if (!window.confirm('断开配对？下次使用需重新扫码。')) return;
          unpair();
          location.hash = '#pair';
        }}
        className="mt-6 w-full rounded-xl py-2.5 text-[13.5px]"
        style={{ border: '1px solid var(--err)', color: 'var(--err)' }}
      >
        断开配对
      </button>

      <div className="mt-auto pb-2 text-center text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
        CyberSlots Remote · Phase 1
      </div>
    </div>
  );
}
