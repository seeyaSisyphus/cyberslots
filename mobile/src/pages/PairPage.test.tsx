/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  probeRelayReachability: vi.fn(),
  jsQR: vi.fn(),
  isConnected: vi.fn(() => true),
  pairWithInvite: vi.fn(async () => ({
    deviceToken: 'tok-1',
    deviceId: 'dev-1',
    hostName: 'Desktop',
    appVersion: '0.1.0',
  })),
  pairWithTransfer: vi.fn(),
  disconnect: vi.fn(),
  setPairingTarget: vi.fn(),
  onPaired: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('jsqr', () => ({ default: h.jsQR }));
vi.mock('../rpc/client', () => ({
  probeRelayReachability: h.probeRelayReachability,
}));
vi.mock('../store/remoteStore', () => {
  const state = {
    toast: null,
    showToast: h.showToast,
    onPaired: h.onPaired,
    setPairingTarget: h.setPairingTarget,
  };
  const useRemoteStore = ((selector?: (s: typeof state) => unknown) => (selector ? selector(state) : state)) as unknown as {
    (selector?: (s: typeof state) => unknown): unknown;
    setState: (patch: Partial<typeof state>) => void;
    getState: () => typeof state;
  };
  useRemoteStore.setState = (patch) => Object.assign(state, patch);
  useRemoteStore.getState = () => state;
  return {
    client: {
      isConnected: h.isConnected,
      pairWithInvite: h.pairWithInvite,
      pairWithTransfer: h.pairWithTransfer,
      disconnect: h.disconnect,
    },
    useRemoteStore,
  };
});

import { __resetInstallForTest, initInstallPrompt } from '../install';
import { useI18nStore } from '../i18n';
import PairPage from './PairPage';

let roots: Array<{ root: Root; el: HTMLElement }> = [];

function mount(): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push({ root, el });
  act(() => {
    root.render(<PairPage />);
  });
  return el;
}

function encodePair(offer: {
  v: 1;
  relay: string;
  relays?: string[];
  hostId: string;
  invite: string;
  expiresAt: number;
}): string {
  const b64 = Buffer.from(JSON.stringify(offer), 'utf8').toString('base64url');
  return `cyberslots-pair:v1:${b64}`;
}

function setTextareaValue(textarea: HTMLTextAreaElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  setter?.call(textarea, value);
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  __resetInstallForTest();
  initInstallPrompt();
  vi.clearAllMocks();
  h.isConnected.mockReturnValue(true);
});

afterEach(() => {
  for (const { root, el } of roots) {
    act(() => root.unmount());
    el.remove();
  }
  roots = [];
  vi.useRealTimers();
});

describe('PairPage · 多候选探活、安装引导与诊断文案', () => {
  it('未安装 PWA 时挂载 InstallCard，并支持展开配对码获取指引', () => {
    const el = mount();
    expect(el.textContent).toContain('安装应用');
    const helpBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('从哪获取配对码'),
    )!;
    act(() => {
      helpBtn.click();
    });
    expect(el.textContent).toContain('设置 → 工具 → 远程连接');
  });

  it('多候选探活命中第二个可达地址并完成配对，失败时分类诊断并断开连接', async () => {
    h.probeRelayReachability.mockImplementation(async (url: string) =>
      url.includes('192.168.1.20')
        ? { url, status: 'reachable', ms: 12 }
        : { url, status: 'unreachable', ms: 200 },
    );

    const el = mount();
    const textarea = el.querySelector('textarea')!;
    const code = encodePair({
      v: 1,
      relay: 'wss://172.17.0.1:9190',
      relays: ['wss://172.17.0.1:9190', 'wss://192.168.1.20:9190'],
      hostId: 'host-1',
      invite: 'inv-1',
      expiresAt: Date.now() + 60_000,
    });

    act(() => {
      setTextareaValue(textarea, code);
    });
    const connectBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('开始连接'),
    )!;
    await act(async () => {
      connectBtn.click();
      await Promise.resolve();
      await Promise.resolve();
      await new Promise((r) => setTimeout(r, 380));
    });

    expect(h.setPairingTarget).toHaveBeenCalledWith(
      'wss://192.168.1.20:9190',
      'host-1',
      ['wss://172.17.0.1:9190', 'wss://192.168.1.20:9190'],
    );
    expect(h.pairWithInvite).toHaveBeenCalledWith('inv-1', expect.any(String));
    expect(h.onPaired).toHaveBeenCalled();

    // 4004 桌面离线精确诊断
    h.probeRelayReachability.mockResolvedValueOnce({ url: 'wss://vps.example.com/ws', status: 'host-offline', code: 4004, ms: 20 });
    act(() => {
      setTextareaValue(textarea, encodePair({ v: 1, relay: 'wss://vps.example.com/ws', hostId: 'h', invite: 'i', expiresAt: 9999999999999 }));
    });
    await act(async () => {
      connectBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(el.textContent).toContain('电脑端 CyberSlots 尚未连上中继');

    // Tailscale 与 LAN 超时区分
    h.probeRelayReachability.mockResolvedValueOnce({ url: 'wss://pc.tail123.ts.net:9191', status: 'timeout', ms: 4500 });
    act(() => {
      setTextareaValue(textarea, encodePair({ v: 1, relay: 'wss://pc.tail123.ts.net:9191', hostId: 'h', invite: 'i', expiresAt: 9999999999999 }));
    });
    await act(async () => {
      connectBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(el.textContent).toContain('请确认手机已开启 Tailscale');

    // 探活通过但 invite 调用异常：必须调 client.disconnect() 停止后台重连
    h.probeRelayReachability.mockResolvedValueOnce({ url: 'wss://192.168.1.20:9190', status: 'reachable', ms: 10 });
    h.pairWithInvite.mockRejectedValueOnce(new Error('rpc timeout'));
    act(() => {
      setTextareaValue(textarea, encodePair({ v: 1, relay: 'wss://192.168.1.20:9190', hostId: 'h', invite: 'i', expiresAt: 9999999999999 }));
    });
    await act(async () => {
      connectBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(h.disconnect).toHaveBeenCalled();
  });

  it('误扫到 https:// 入口网址二维码时给出明确提示而非静默无反应', async () => {
    const stopTrack = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', {
      value: {
        getUserMedia: vi.fn(async () => ({ getTracks: () => [{ stop: stopTrack }] })),
      },
      configurable: true,
    });
    HTMLMediaElement.prototype.play = vi.fn(async () => undefined);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(4), width: 1, height: 1 })),
    } as unknown as CanvasRenderingContext2D);
    const rafQueue: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    h.jsQR.mockReturnValue({ data: 'https://my-pc.tail123.ts.net:9191' });

    const el = mount();
    const scanBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('扫码配对'),
    )!;
    await act(async () => {
      scanBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    const video = el.querySelector('video')!;
    Object.defineProperty(video, 'readyState', { value: 4, configurable: true });
    Object.defineProperty(video, 'videoWidth', { value: 100, configurable: true });
    Object.defineProperty(video, 'videoHeight', { value: 100, configurable: true });

    await act(async () => {
      await Promise.resolve();
      rafQueue.shift()?.(16);
      await Promise.resolve();
    });

    expect(stopTrack).toHaveBeenCalled();
    expect(el.textContent).toContain('你扫到的是网页入口地址码');
  });
});
