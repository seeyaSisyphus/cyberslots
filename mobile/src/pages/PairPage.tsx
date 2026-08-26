/** PairPage  扫码 / 粘贴配对或迁移码。
 *  jsQR + getUserMedia（HTTPS）；支持 cyberslots-pair:v1:<base64url>（桌面 QR）
 *  与 cyberslots-transfer:v1:<base64url>（已配对页签  独立 PWA 的一次性迁移票）。 */

import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';

import type { DeviceTransferCode, PairingOffer } from '../rpc/protocol';
import { client } from '../store/remoteStore';
import { useRemoteStore } from '../store/remoteStore';

type PastedCode = { kind: 'pair'; offer: PairingOffer } | { kind: 'transfer'; transfer: DeviceTransferCode };

function decodePayload(raw: string): unknown {
  const b64 = raw.trim().replace(/-/g, '+').replace(/_/g, '/');
  return JSON.parse(decodeURIComponent(escape(atob(b64))));
}

function parsePastedCode(raw: string): PastedCode | null {
  const text = raw.trim();
  let m = text.match(/^cyberslots-pair:v1:([A-Za-z0-9_-]+)$/);
  if (m) {
    try {
      const offer = decodePayload(m[1]!) as PairingOffer;
      if (offer.v !== 1 || !offer.relay || !offer.hostId || !offer.invite) return null;
      return { kind: 'pair', offer };
    } catch {
      return null;
    }
  }
  m = text.match(/^cyberslots-transfer:v1:([A-Za-z0-9_-]+)$/);
  if (m) {
    try {
      const transfer = decodePayload(m[1]!) as DeviceTransferCode;
      if (transfer.v !== 1 || !transfer.relay || !transfer.hostId || !transfer.ticket) return null;
      return { kind: 'transfer', transfer };
    } catch {
      return null;
    }
  }
  return null;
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
  const [storageInfo, setStorageInfo] = useState('存储检测中');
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

  useEffect(() => {
    const local = ((): string => {
      try { return window.localStorage.getItem('cyberlots-remote') ? '有' : '无'; } catch { return '不可用'; }
    })();
    const cookie = document.cookie.includes('cyberlots_remote_v1=') ? '有' : '无';
    let idb = '检测中';
    try {
      const open = window.indexedDB.open('cyberlots-remote');
      open.onsuccess = () => {
        try {
          const db = open.result;
          const tx = db.transaction('kv', 'readonly');
          const get = tx.objectStore('kv').get('cyberlots-remote');
          get.onsuccess = () => {
            setStorageInfo(`存储 L:${local}  C:${cookie}  I:${get.result ? '有' : '无'}`);
            try { db.close(); } catch { /* ignore */ }
          };
          get.onerror = () => setStorageInfo(`存储 L:${local}  C:${cookie}  I:无`);
        } catch {
          setStorageInfo(`存储 L:${local}  C:${cookie}  I:无`);
        }
      };
      open.onerror = () => setStorageInfo(`存储 L:${local}  C:${cookie}  I:无`);
    } catch {
      setStorageInfo(`存储 L:${local}  C:${cookie}  I:无`);
    }
  }, []);


  const waitForRelay = async (): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const tick = (): void => {
        if (client.isConnected()) return resolve();
        if (Date.now() - started > 10_000) return reject(new Error('无法连接中继（host 可能离线）'));
        setTimeout(tick, 200);
      };
      tick();
    });
  };

  const finishPair = async (res: { deviceToken?: string; deviceId: string; deviceName?: string; hostName: string; appVersion: string }): Promise<void> => {
    const name = deviceName.trim() || 'phone';
    onPaired(res.deviceToken!, res.deviceId, name, { hostName: res.hostName, appVersion: res.appVersion });
    // 给 dualStorage 的 IndexedDB 写留出落盘时间；localStorage 不可靠的独立 PWA
    // 场景下，用户配对后立刻杀进程也能留下 token。
    await new Promise((r) => setTimeout(r, 350));
    stopCam();
    location.hash = '#home';
  };

  const connect = async (code: PastedCode): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      if (code.kind === 'pair') {
        setPairingTarget(code.offer.relay.replace(/^ws/, 'ws'), code.offer.hostId);
        await waitForRelay();
        finishPair(await client.pairWithInvite(code.offer.invite, deviceName.trim() || 'phone'));
      } else {
        setPairingTarget(code.transfer.relay.replace(/^ws/, 'ws'), code.transfer.hostId);
        await waitForRelay();
        finishPair(await client.pairWithTransfer(code.transfer.ticket, deviceName.trim() || 'phone'));
      }
      showToast('已连接');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg.toLowerCase().includes('invalid') || msg.toLowerCase().includes('transfer') ? '配对码/迁移码无效或已过期，请重新生成' : msg);
    } finally {
      setBusy(false);
    }
  };


  const pasteFromClipboard = async (): Promise<void> => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text || !text.trim()) {
        setError('剪贴板为空');
        return;
      }
      setPaste(text.trim());
      const parsed = parsePastedCode(text);
      if (parsed) void connect(parsed);
      else setError('剪贴板内容不是有效的配对码或迁移码');
    } catch {
      setError('无法读取剪贴板，请手动粘贴');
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
            const parsed = parsePastedCode(code.data);
            if (parsed) {
              void connect(parsed);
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
        在桌面端「设置  工具  远程连接」生成二维码并扫描；从浏览器导入到桌面 PWA 请粘贴迁移码
        <span className="mt-1 block text-[10px]" style={{ color: 'var(--ink-faint)' }}>构建 {__BUILD_AT__}  {storageInfo}</span>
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
        或粘贴配对码 / 迁移码
        <span className="h-px flex-1" style={{ background: 'var(--line)' }} />
      </div>

      <textarea
        value={paste}
        onChange={(e) => setPaste(e.target.value)}
        placeholder={'cyberslots-pair:v1:\ncyberslots-transfer:v1:'}
        rows={4}
        className="rounded-xl p-3 font-mono text-[11px] outline-none"
        style={{ background: 'var(--bg-input)', border: '1px solid var(--line)', color: 'var(--ink)' }}
      />

      <button onClick={() => void pasteFromClipboard()} disabled={busy} className="mt-2 w-full rounded-xl py-2 text-[12.5px]" style={{ border: '1px solid var(--line)', color: 'var(--ink-soft)' }}>从剪贴板粘贴</button>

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
          const parsed = parsePastedCode(paste);
          if (!parsed) {
            setError('格式不正确：需要 cyberslots-pair:v1: 或 cyberslots-transfer:v1:');
            return;
          }
          void connect(parsed);
        }}
        className="mt-4 w-full rounded-xl py-3 text-[14px] font-medium"
        style={{ border: '1px solid var(--line)', opacity: busy || !paste.trim() ? 0.4 : 1 }}
      >
        连接
      </button>
    </div>
  );
}
