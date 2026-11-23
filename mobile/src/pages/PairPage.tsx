/** PairPage — 扫码 / 粘贴配对或迁移码。
 *  jsQR + getUserMedia（HTTPS）；支持 cyberslots-pair:v1:<base64url>（桌面 QR）
 *  与 cyberslots-transfer:v1:<base64url>（已配对页签 → 独立 PWA 的一次性迁移票）。
 *  配对前先经 probeRelayReachability 并发探测全部候选地址，命中首个可达地址再建连并给出精准诊断。 */

import { useEffect, useRef, useState } from 'react';
import jsQR from 'jsqr';

import { installState, subscribeInstall, type InstallState } from '../install';
import type { DeviceTransferCode, PairingOffer } from '../rpc/protocol';
import { probeRelayReachability, type RelayProbeResult } from '../rpc/client';
import { client, useRemoteStore } from '../store/remoteStore';
import { useT } from '../i18n';
import { readClipboardText } from '../services/clipboard';
import { BrandMark } from '../components/BrandMark';
import { BrandSpinner } from '../components/BrandSpinner';
import { InstallCard } from '../components/InstallCard';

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

function isPrivateLanRelayUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.replace(/^\[|\]$/g, '');
    if (host.endsWith('.local')) return true;
    const parts = host.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n))) return false;
    const [a, b] = parts;
    return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
  } catch {
    return false;
  }
}

async function probeCandidates(candidates: string[], hostId: string): Promise<{ bestUrl: string | null; results: RelayProbeResult[] }> {
  if (candidates.length === 0) return { bestUrl: null, results: [] };
  const ctrl = new AbortController();
  return new Promise((resolve) => {
    const results: RelayProbeResult[] = [];
    let settled = false;
    for (const url of candidates) {
      void probeRelayReachability(url, hostId, { timeoutMs: 4_500, signal: ctrl.signal })
        .catch(() => ({ url, status: 'unreachable' as const, ms: 0 }))
        .then((res) => {
          if (settled) return;
          results.push(res);
          if (res.status === 'reachable') {
            settled = true;
            ctrl.abort();
            resolve({ bestUrl: res.url, results });
            return;
          }
          if (results.length >= candidates.length) {
            settled = true;
            resolve({ bestUrl: null, results });
          }
        });
    }
  });
}

function pickProbeErrorKey(results: RelayProbeResult[], candidates: string[]):
  | 'pairErrHostOffline'
  | 'pairErrCapacity'
  | 'pairErrMixedContent'
  | 'pairErrTailscale'
  | 'pairErrLanCert'
  | 'pairErrTimeout' {
  if (results.some((r) => r.status === 'host-offline')) return 'pairErrHostOffline';
  if (results.some((r) => r.status === 'capacity')) return 'pairErrCapacity';
  if (results.length > 0 && results.every((r) => r.status === 'invalid')) return 'pairErrMixedContent';
  if (candidates.some((u) => /\.ts\.net(?::|\/|$)/i.test(u))) return 'pairErrTailscale';
  if (candidates.some((u) => isPrivateLanRelayUrl(u))) return 'pairErrLanCert';
  return 'pairErrTimeout';
}

export default function PairPage(): JSX.Element {
  const t = useT();
  const showToast = useRemoteStore((s) => s.showToast);
  const onPaired = useRemoteStore((s) => s.onPaired);
  const setPairingTarget = useRemoteStore((s) => s.setPairingTarget);
  const [paste, setPaste] = useState('');
  const [deviceName, setDeviceName] = useState(navigator.userAgent.includes('iPhone') ? 'iPhone' : 'Phone');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [camOn, setCamOn] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [instState, setInstState] = useState<InstallState>(() => installState());
  const [storageInfo, setStorageInfo] = useState('');
  const videoRef = useRef<HTMLVideoElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const rafRef = useRef<number>(0);
  const mountedRef = useRef(true);

  const stopCam = (): void => {
    cancelAnimationFrame(rafRef.current);
    streamRef.current?.getTracks().forEach((trk) => trk.stop());
    streamRef.current = null;
    setCamOn(false);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      stopCam();
    };
  }, []);
  useEffect(() => subscribeInstall(() => setInstState(installState())), []);

  useEffect(() => {
    const local = ((): string => {
      try { return window.localStorage.getItem('cyberlots-remote') ? '1' : '0'; } catch { return 'x'; }
    })();
    const cookie = document.cookie.includes('cyberlots_remote_v1=') ? '1' : '0';
    try {
      const open = window.indexedDB.open('cyberlots-remote');
      open.onsuccess = () => {
        try {
          const db = open.result;
          const tx = db.transaction('kv', 'readonly');
          const get = tx.objectStore('kv').get('cyberlots-remote');
          get.onsuccess = () => {
            setStorageInfo(`L:${local} C:${cookie} I:${get.result ? '1' : '0'}`);
            try { db.close(); } catch { /* ignore */ }
          };
          get.onerror = () => setStorageInfo(`L:${local} C:${cookie} I:0`);
        } catch {
          setStorageInfo(`L:${local} C:${cookie} I:0`);
        }
      };
      open.onerror = () => setStorageInfo(`L:${local} C:${cookie} I:0`);
    } catch {
      setStorageInfo(`L:${local} C:${cookie} I:0`);
    }
  }, []);

  const waitForRelay = async (): Promise<void> => {
    await new Promise<void>((resolve, reject) => {
      const started = Date.now();
      const tick = (): void => {
        if (client.isConnected()) return resolve();
        if (Date.now() - started > 10_000) return reject(new Error('Relay connection timeout'));
        setTimeout(tick, 200);
      };
      tick();
    });
  };

  const finishPair = async (res: { deviceToken?: string; deviceId: string; deviceName?: string; hostName: string; appVersion: string }): Promise<void> => {
    const name = deviceName.trim() || 'phone';
    onPaired(res.deviceToken!, res.deviceId, name, { hostName: res.hostName, appVersion: res.appVersion });
    await new Promise((r) => setTimeout(r, 350));
    stopCam();
    location.hash = '#home';
  };

  const connect = async (code: PastedCode): Promise<void> => {
    setBusy(true);
    setError('');
    try {
      const primary = code.kind === 'pair' ? code.offer.relay : code.transfer.relay;
      const extra = code.kind === 'pair' ? code.offer.relays : code.transfer.relays;
      const hostId = code.kind === 'pair' ? code.offer.hostId : code.transfer.hostId;
      const candidates = Array.from(new Set([primary, ...(extra ?? [])].map((u) => u.trim()).filter(Boolean)));
      const probed = await probeCandidates(candidates, hostId);
      if (!probed.bestUrl) {
        setError(t(pickProbeErrorKey(probed.results, candidates)));
        return;
      }

      setPairingTarget(probed.bestUrl, hostId, candidates);
      await waitForRelay();
      if (code.kind === 'pair') {
        await finishPair(await client.pairWithInvite(code.offer.invite, deviceName.trim() || 'phone'));
      } else {
        await finishPair(await client.pairWithTransfer(code.transfer.ticket, deviceName.trim() || 'phone'));
      }
      showToast(t('connConnected'));
    } catch (err) {
      client.disconnect();
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg.toLowerCase().includes('invalid') || msg.toLowerCase().includes('transfer') ? t('pairFailed') : msg);
    } finally {
      setBusy(false);
    }
  };

  const pasteFromClipboard = async (): Promise<void> => {
    try {
      const text = await readClipboardText();
      if (!text || !text.trim()) {
        setError(t('failed'));
        return;
      }
      setPaste(text.trim());
      const parsed = parsePastedCode(text);
      if (parsed) void connect(parsed);
      else setError(t('pairFailed'));
    } catch {
      setError(t('failed'));
    }
  };

  const connectRef = useRef<(code: PastedCode) => Promise<void>>(async () => undefined);
  connectRef.current = connect;
  const tRef = useRef(t);
  tRef.current = t;

  useEffect(() => {
    if (!camOn) return;
    const stream = streamRef.current;
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!stream || !video || !canvas) return;
    let cancelled = false;
    video.srcObject = stream;
    const tick = (): void => {
      if (cancelled) return;
      if (video.readyState >= video.HAVE_ENOUGH_DATA) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0);
          const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
          const code = jsQR(img.data, img.width, img.height);
          if (code) {
            const parsed = parsePastedCode(code.data);
            if (parsed) {
              void connectRef.current(parsed);
              return;
            }
            if (/^https?:\/\//i.test(code.data.trim())) {
              stopCam();
              setError(tRef.current('pairScannedEntryUrl'));
              return;
            }
          }
        }
      }
      rafRef.current = requestAnimationFrame(tick);
    };
    void video
      .play()
      .then(() => {
        if (!cancelled) rafRef.current = requestAnimationFrame(tick);
      })
      .catch(() => {
        if (!cancelled) {
          stopCam();
          setError(tRef.current('pairCameraDenied'));
        }
      });
    return () => {
      cancelled = true;
      cancelAnimationFrame(rafRef.current);
    };
  }, [camOn]);

  const startCam = async (): Promise<void> => {
    setError('');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
      if (!mountedRef.current) {
        stream.getTracks().forEach((trk) => trk.stop());
        return;
      }
      streamRef.current = stream;
      setCamOn(true);
    } catch {
      if (mountedRef.current) {
        setError(t('pairCameraDenied'));
        setCamOn(false);
      }
    }
  };

  return (
    <div className="mx-auto flex h-full w-full max-w-md flex-col overflow-y-auto bg-canvas px-6 py-10 text-ink">
      {/* 顶部品牌区：无背景色块的纯净金色老虎机（苹果风极简设计感） */}
      <div className="flex flex-col items-center text-center">
        <BrandMark size={56} className="text-accent drop-shadow-xs" />
        <h1 className="mt-3 text-[22px] font-bold tracking-tight">CyberSlots</h1>
        <p className="mt-1 text-[13px] text-ink-faint">
          {t('pairSubtitle')}
          {storageInfo && <span className="mt-1 block font-mono text-[10px] text-ink-faint opacity-60">{storageInfo}</span>}
        </p>
        <button
          type="button"
          onClick={() => setHelpOpen((v) => !v)}
          className="mt-2 text-[12px] font-medium text-accent transition hover:opacity-80"
        >
          {t('pairWhereToGet')}
        </button>
        {helpOpen && (
          <p className="mt-2 rounded-xl border border-line/60 bg-bg-panel/80 px-3.5 py-2.5 text-left text-[12px] leading-relaxed text-ink-soft">
            {t('pairWhereToGetSteps')}
          </p>
        )}
      </div>

      {/* 扫码卡片 */}
      <div className="mt-8">
        {!camOn ? (
          <button
            onClick={() => void startCam()}
            disabled={busy}
            className="flex w-full items-center justify-center gap-2 rounded-2xl py-3.5 text-[14.5px] font-semibold text-white shadow-md transition active:scale-[0.98]"
            style={{ background: 'var(--accent)', opacity: busy ? 0.5 : 1 }}
          >
            <svg width={18} height={18} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
              <path d="M3 7V5a2 2 0 0 1 2-2h2" />
              <path d="M17 3h2a2 2 0 0 1 2 2v2" />
              <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
              <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
              <rect width="10" height="10" x="7" y="7" rx="1" />
            </svg>
            <span>{t('scanQr')}</span>
          </button>
        ) : (
          <div className="relative overflow-hidden rounded-2xl bg-black shadow-lg">
            <video ref={videoRef} playsInline muted className="w-full" />
            <canvas ref={canvasRef} className="hidden" />
            <button onClick={stopCam} className="absolute right-3 top-3 rounded-full bg-black/60 px-3 py-1 text-[12px] font-medium text-white backdrop-blur-md">
              {t('close')}
            </button>
          </div>
        )}
      </div>

      {/* 分界线 */}
      <div className="my-6 flex items-center gap-3 text-[12px] font-medium text-ink-faint">
        <span className="h-px flex-1 bg-line/80" />
        <span>{t('pasteCode')}</span>
        <span className="h-px flex-1 bg-line/80" />
      </div>

      {/* 手动配对/粘贴区 */}
      <div className="flex flex-col gap-3 rounded-2xl border border-line/60 bg-bg p-4 shadow-xs">
        <textarea
          value={paste}
          onChange={(e) => setPaste(e.target.value)}
          placeholder={'cyberslots-pair:v1:...\ncyberslots-transfer:v1:...'}
          rows={3}
          className="w-full rounded-xl border border-line/70 bg-bg-input p-3 font-mono text-[11.5px] text-ink outline-none transition focus:border-accent"
        />

        <button
          onClick={() => void pasteFromClipboard()}
          disabled={busy}
          className="w-full rounded-xl border border-line/80 bg-bg-panel py-2.5 text-[13px] font-medium text-ink-soft shadow-xs transition hover:bg-bg-hover hover:text-ink active:scale-[0.99]"
        >
          {t('pasteCode')}
        </button>

        <label className="block text-[12px] font-medium text-ink-soft">
          {t('deviceNameLabel')}
          <input
            value={deviceName}
            onChange={(e) => setDeviceName(e.target.value)}
            className="mt-1.5 w-full rounded-xl border border-line/70 bg-bg-input px-3 py-2 text-[13px] text-ink outline-none transition focus:border-accent"
          />
        </label>

        {error && (
          <div className="rounded-xl border border-err/20 bg-err/10 px-3 py-2 text-[12px] text-err">
            {error}
          </div>
        )}

        <button
          disabled={busy || !paste.trim()}
          onClick={() => {
            const parsed = parsePastedCode(paste);
            if (!parsed) {
              setError(t('pairFailed'));
              return;
            }
            void connect(parsed);
          }}
          className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-line bg-bg-panel py-2.5 text-[13.5px] font-semibold text-ink shadow-xs transition hover:bg-bg-hover active:scale-[0.99] disabled:opacity-40"
        >
          {busy ? <BrandSpinner size={14} color="var(--accent)" /> : t('pairSubmit')}
        </button>
      </div>

      {/* 未安装独立 PWA 时，配对页同样展示安装卡避免 beforeinstallprompt 被静默拦截后找不到入口 */}
      {instState !== 'installed' && <InstallCard />}
    </div>
  );
}
