/** SettingsPage  只读展示 + 断开配对 + 生成一次性迁移码（独立 PWA 导入用）。 */

import { useState } from 'react';

import { client } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';

function encodeBase64Url(json: string): string {
  return btoa(unescape(encodeURIComponent(json))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export default function SettingsPage(): JSX.Element {
  const deviceName = useRemoteStore((s) => s.deviceName);
  const deviceId = useRemoteStore((s) => s.deviceId);
  const relayUrl = useRemoteStore((s) => s.relayUrl);
  const hostId = useRemoteStore((s) => s.hostId);
  const hostInfo = useRemoteStore((s) => s.hostInfo);
  const settings = useRemoteStore((s) => s.settings);
  const connState = useRemoteStore((s) => s.connState);
  const showToast = useRemoteStore((s) => s.showToast);
  const unpair = useRemoteStore((s) => s.unpair);
  const [copying, setCopying] = useState(false);

  const rows: Array<[string, string]> = [
    ['构建', __BUILD_AT__],
    ['主机', hostInfo?.hostName ?? ''],
    ['桌面版本', hostInfo?.appVersion ?? ''],
    ['协议版本', String(settings ? 1 : '')],
    ['中继地址', relayUrl],
    ['设备名称', deviceName],
    ['设备 ID', deviceId || ''],
  ];

  const copyTransferCode = async (): Promise<void> => {
    if (connState !== 'ready' || !client.isConnected()) {
      showToast('请先连接到桌面');
      return;
    }
    setCopying(true);
    try {
      const r = await client.call<{ ticket: string; expiresAt: number }>('device.createTransfer', {}, 20_000);
      const code = `cyberslots-transfer:v1:${encodeBase64Url(JSON.stringify({ v: 1, relay: relayUrl, hostId, ticket: r.ticket, expiresAt: r.expiresAt }))}`;
      await navigator.clipboard.writeText(code);
      showToast('迁移码已复制，10 分钟内有效');
    } catch {
      showToast('生成迁移码失败，请重试');
    } finally {
      setCopying(false);
    }
  };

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
        如果你把 PWA「安装到桌面」后发现要重新配对：先在已配对的浏览器页签打开本页，点下面复制迁移码，再到桌面 PWA 的配对页粘贴即可；迁移码 10 分钟内有效、只可使用一次。
      </div>

      <button
        onClick={() => void copyTransferCode()}
        disabled={copying || connState !== 'ready'}
        className="mt-3 w-full rounded-xl py-2.5 text-[13.5px] font-medium text-white"
        style={{ background: 'var(--accent)', opacity: copying || connState !== 'ready' ? 0.5 : 1 }}
      >
        {copying ? '生成中' : '复制迁移码（用于桌面 PWA）'}
      </button>

      <button
        onClick={() => {
          if (!window.confirm('断开配对？下次使用需重新扫码。')) return;
          unpair();
          location.hash = '#pair';
        }}
        className="mt-4 w-full rounded-xl py-2.5 text-[13.5px]"
        style={{ border: '1px solid var(--err)', color: 'var(--err)' }}
      >
        断开配对
      </button>

      <div className="mt-auto pb-2 text-center text-[10.5px]" style={{ color: 'var(--ink-faint)' }}>
        CyberSlots Remote  Phase 1
      </div>
    </div>
  );
}
