/** PairPage — 扫码 / 粘贴配对（规格 §5.4）。
 *  jsQR + getUserMedia（HTTPS）；解析 cyberslots-pair:v1:<base64url>；
 *  粘贴配对码等效备选；auth(invite) 成功存 token → #home。 */

import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';

import type { PairingOffer } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';

function parsePairingCode(raw: string): PairingOffer | null {
  const m = raw.trim().match(/^cyberslots-pair:v1:([A-Za-z0-9_-]+)$/);
  if (!m) return null;
  try {
    const json = decodeURIComponent(escape(atob(m[1]!.replace(/-/g, '+').replace(/_/g, '/'))));
    const offer = JSON.parse(json) as PairingOffer;
    if (offer.v !== 1 || !offer.relay || !offer.hostId || !offer.invite) return null;
    return offer;
  } catch {
    return null;
  }
}

export default function PairPage(): JSX.Element {
  const showToast = useRemoteStore((s) => s.showToast);
  const onPaired = useRemoteStore((s) => s.onPaired);
  const setPairingTarget = useRemoteStore((s) => s.setPairingTarget);
  const [paste, setPaste] = useState('');
  const [deviceName, setDeviceName] = useState(navigator.userAgent.includes('iPhone') ? 'iPhone' : 'Phone');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [camOn, setCamOn] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number>(0);

  const stopCam = (): void => {
    cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    setCamOn(false);
  };

  useEffect(() => stopCam, []);

  const pair = async (offer: PairingOffer): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      setPairingTarget(offer.relay.replace(/^ws/, 'ws'), offer.hostId);
      // 等连接建立（connect 是异步的）——轮询 isOpen 上限 10s。
      await new Promise<void>((resolve, reject) => {
        const started = Date.now();
        const tick = (): void => {
          if (client.isConnected()) return resolve();
          if (Date.now() - started > 10_000) return reject(new Error('无法连接中继（host 可能离线）'));
          setTimeout(tick, 200);
        };
        tick();
      });
      const res = await client.pairWithInvite(offer.invite, deviceName.trim() || 'phone');
      onPaired(res.deviceToken!, res.deviceId, deviceName.trim() || 'phone', { hostName: res.hostName, appVersion: res.appVersion });
      stopCam();
      location.hash = '#home';
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg === 'invalid_invite' || msg.includes('invalid') ? '配对码无效或已过期，请重新扫码' : msg);
    } finally {
      setBusy(false);
    }
  };

  const startCam = async (): Promise<void> => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      streamRef.current = stream;
      setCamOn(true);
      const video = videoRef.current!;
      video.srcObject = stream;
      await video.play();
      const canvas = canvasRef.current!;
      const tick = (): void => {
        if (video.readyState >= video.HAVE_ENOUGH_DATA) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          const ctx = canvas.getContext('2d')!;
          ctx.drawImage(video, 0, 0);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(img.data, img.width, img.height);
          if (code) {
            const offer = parsePairingCode(code.data);
            if (offer) {
              void pair(offer);
              return;
            }
          }
        }
        rafRef.current = requestAnimationFrame(tick);
      };
      rafRef.current = requestAnimationFrame(tick);
    } catch {
      setError('相机不可用（需要 HTTPS 与权限）；可改用粘贴配对码');
      setCamOn(false);
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col px-6 py-8" style={{ color: 'var(--ink)' }}>
      <h1 className="text-lg font-semibold">配对桌面</h1>
      <p className="mt-1 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
        在桌面端「设置 → 工具 → 远程连接」生成二维码并扫描
      </p>

      <div className="mt-5">
        {!camOn ? (
          <button onClick={() => void startCam()} disabled={busy} className="w-full rounded-xl py-3 text-[14px] font-medium text-white" style={{ background: 'var(--accent)', opacity: busy ? 0.5 : 1 }}>
            扫描二维码
          </button>
        ) : (
          <div className="relative overflow-hidden rounded-xl" style={{ background: '#000' }}>
            <video ref={videoRef} playsInline muted className="w-full" />
            <canvas ref={canvasRef} className="hidden" />
            <button onClick={stopCam} className="absolute right-2 top-2 rounded-full bg-black/50 px-2 py-1 text-[11px] text-white">
              关闭
            </button>
          </div>
        )}
      </div>

      <div className="my-4 flex items-center gap-3 text-[11px]" style={{ color: 'var(--ink-faint)' }}>
        <span className="h-px flex-1" style={{ background: 'var(--line)' }} />
        或粘贴配对码
        <span className="h-px flex-1" style={{ background: 'var(--line)' }} />
      </div>

      <textarea
        value={paste}
        onChange={(e) => setPaste(e.target.value)}
        placeholder="cyberslots-pair:v1:…"
        rows={3}
        className="rounded-xl p-3 font-mono text-[11px] outline-none"
        style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
      />

      <label className="mt-3 text-[12px]" style={{ color: 'var(--ink-faint)' }}>
        设备名称
        <input
          value={deviceName}
          onChange={(e) => setDeviceName(e.target.value)}
          className="mt-1 w-full rounded-xl px-3 py-2 text-[13px] outline-none"
          style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
        />
      </label>

      {error && (
        <div className="mt-3 rounded-lg px-3 py-2 text-[12px]" style={{ background: 'color-mix(in srgb, var(--err) 10%, transparent)', color: 'var(--err)' }}>
          {error}
        </div>
      )}

      <button
        disabled={busy || !paste.trim()}
        onClick={() => {
          const offer = parsePairingCode(paste);
          if (!offer) {
            setError('配对码格式不正确');
            return;
          }
          void pair(offer);
        }}
        className="mt-4 w-full rounded-xl py-3 text-[14px] font-medium"
        style={{ border: '1px solid var(--line)', opacity: busy || !paste.trim() ? 0.4 : 1 }}
      >
        连接
      </button>
    </div>
  );
}
