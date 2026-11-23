// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  toDataURL: vi.fn(async (_text: string) => 'data:image/png;base64,FAKEQR'),
}));

vi.mock('qrcode', () => ({
  default: { toDataURL: h.toDataURL },
}));

import type { RemoteStatusView } from '@shared/remote';
import { applySettingsSearchHighlights } from './SettingRow';
import { RemoteSection } from './SettingsRemote';
import { LanRelayCard } from './SettingsRemoteLan';
import { RemotePromptTipButton } from './SettingsRemotePromptTip';
import { GenericRelayProviderCard } from './SettingsRemoteProviderCard';

let roots: Array<{ root: Root; el: HTMLElement }> = [];

function mount(node: JSX.Element): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push({ root, el });
  act(() => {
    root.render(node);
  });
  return el;
}

afterEach(() => {
  for (const { root, el } of roots) {
    act(() => {
      root.unmount();
    });
    el.remove();
  }
  roots = [];
  vi.clearAllMocks();
});

function baseStatus(overrides: Partial<RemoteStatusView> = {}): RemoteStatusView {
  return {
    enabled: true,
    connected: true,
    relayUrl: '',
    relayExtraUrls: [],
    relays: [],
    lanRelay: { enabled: false, running: false, url: null },
    tailscaleRelay: { enabled: false, running: false, state: 'disabled', url: null, pwaUrl: null },
    relayProviders: [],
    canGeneratePairing: false,
    hostId: 'host-1',
    hostSecretPresent: true,
    devices: [],
    deviceTrustHours: 168,
    mobileTheme: 'dark',
    mobileLanguage: 'zh',
    protocolVersion: 1,
    reconnectAttempt: 0,
    safeStorageAvailable: true,
    screencastInput: { enabled: false, pinSet: false, ttlMin: 30, everyday: 'pin', computer: 'pin', unlockedCount: 0 },
    ...overrides,
  };
}

describe('LanRelayCard / GenericRelayProviderCard / RemoteSection 可扩展解耦回归', () => {
  it('LanRelayCard 支持复制局域网地址与导出手机证书', () => {
    const onCopy = vi.fn();
    const onExportCert = vi.fn();
    const el = mount(
      <LanRelayCard
        remoteEnabled={true}
        lanRelay={{ enabled: true, running: true, url: 'wss://192.168.1.9:9190' }}
        lanCertSaved={null}
        isCopied={() => false}
        onCopy={onCopy}
        onToggle={vi.fn()}
        onExportCert={onExportCert}
      />,
    );
    expect(el.textContent).toContain('wss://192.168.1.9:9190');
    const buttons = [...el.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => !b.hasAttribute('data-setting-info-btn') && !b.hasAttribute('aria-label'),
    );
    expect(buttons).toHaveLength(2);
    act(() => {
      buttons[0]!.click();
      buttons[1]!.click();
    });
    expect(onCopy).toHaveBeenCalledWith('wss://192.168.1.9:9190', 'lan');
    expect(onExportCert).toHaveBeenCalledTimes(1);
  });

  it('GenericRelayProviderCard 自动渲染动态通道、二维码与重试动作', async () => {
    const onCopy = vi.fn();
    const onToggle = vi.fn();
    const onRetry = vi.fn();
    const el = mount(
      <GenericRelayProviderCard
        remoteEnabled={true}
        provider={{
          id: 'cloudflare',
          kind: 'cloudflare',
          label: 'Cloudflare Tunnel',
          hint: 'Tunnel via cloudflared',
          enabled: true,
          running: true,
          url: 'wss://demo.trycloudflare.com',
          pwaUrl: 'https://demo.trycloudflare.com',
          capabilities: { qr: true, retry: true },
        }}
        isCopied={() => false}
        onCopy={onCopy}
        onToggle={onToggle}
        onRetry={onRetry}
      />,
    );

    expect(el.textContent).toContain('Cloudflare Tunnel');
    expect(el.textContent).toContain('https://demo.trycloudflare.com');

    const toggle = el.querySelector<HTMLButtonElement>('button[aria-label="Cloudflare Tunnel"]')!;
    act(() => {
      toggle.click();
    });
    expect(onToggle).toHaveBeenCalledWith('cloudflare', false);

    const buttons = [...el.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => !b.hasAttribute('data-setting-info-btn') && !b.hasAttribute('aria-label'),
    );
    await act(async () => {
      buttons[0]!.click();
      buttons[1]!.click();
      await Promise.resolve();
    });
    expect(onCopy).toHaveBeenCalledWith('https://demo.trycloudflare.com', 'provider-cloudflare');
    expect(h.toDataURL).toHaveBeenCalledWith('https://demo.trycloudflare.com', { width: 196, margin: 1 });
  });

  it('GenericRelayProviderCard 使用通用操作文案并展示配置失败', () => {
    const el = mount(
      <GenericRelayProviderCard
        remoteEnabled={true}
        provider={{
          id: 'cloudflare',
          kind: 'cloudflare',
          label: 'Cloudflare Tunnel',
          enabled: true,
          running: false,
          state: 'error',
          url: null,
          actionUrl: 'https://dash.cloudflare.com/',
          error: 'offline',
          capabilities: { retry: true },
        }}
        configError="update failed"
        isCopied={() => false}
        onCopy={vi.fn()}
        onToggle={vi.fn()}
        onRetry={vi.fn()}
      />,
    );
    const link = el.querySelector<HTMLAnchorElement>('a');
    expect(link?.textContent).toBe('打开通道配置页');
    expect(link?.textContent).not.toContain('Tailscale');
    expect(el.textContent).toContain('update failed');
  });

  it('RemoteSection 直接消费后端下发的 leg.kind/label、canGeneratePairing 与动态 relayProviders', async () => {
    const status = baseStatus({
      // 刻意使用非 9191 端口证明渲染层不再按端口号猜测通道类型
      relays: [
        { url: 'ws://127.0.0.1:19999', kind: 'tailscale', connected: true, reconnectAttempt: 0 },
        { url: 'ws://127.0.0.1:29999', kind: 'cloudflare', label: 'Cloudflare Tunnel', connected: true, reconnectAttempt: 0 },
      ],
      relayProviders: [
        {
          id: 'cloudflare',
          kind: 'cloudflare',
          label: 'Cloudflare Tunnel',
          enabled: true,
          running: true,
          url: 'wss://cf.example.com',
          pwaUrl: 'https://cf.example.com',
          capabilities: { qr: true, retry: true },
        },
      ],
      canGeneratePairing: true,
    });
    const remoteConfigure = vi.fn(async () => status);
    window.cyberslots = new Proxy(
      {
        onRemoteStatus: () => () => undefined,
        remoteGetStatus: async () => status,
        remotePushList: async () => [],
        remoteConfigure,
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          if (prop in target) return Reflect.get(target, prop);
          return () => Promise.resolve(undefined);
        },
      },
    );

    const el = mount(<RemoteSection settings={{ closeBehavior: 'tray' } as never} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(el.textContent).toContain('Tailscale');
    expect(el.textContent).toContain('Cloudflare Tunnel');
    expect(el.textContent).toContain('https://cf.example.com');

    // 主进程 canGeneratePairing=true 直接启用配对按钮
    const genBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('生成配对二维码') || b.textContent?.includes('Generate pairing QR'),
    )!;
    expect(genBtn.disabled).toBe(false);

    // 切换动态扩展通道开关走统一 providers 补丁
    const cfToggle = el.querySelector<HTMLButtonElement>('button[aria-label="Cloudflare Tunnel"]')!;
    await act(async () => {
      cfToggle.click();
      await Promise.resolve();
    });
    expect(remoteConfigure).toHaveBeenCalledWith({
      enabled: true,
      providers: { cloudflare: { enabled: false } },
    });
  });

  it('RemoteSection 通道配置与证书导出失败时就地显示错误', async () => {
    const status = baseStatus({
      lanRelay: { enabled: true, running: true, url: 'wss://192.168.1.9:9190' },
      relayProviders: [{ id: 'cloudflare', kind: 'cloudflare', label: 'Cloudflare Tunnel', enabled: true, running: true, url: 'wss://cf.example.com' }],
    });
    const remoteConfigure = vi.fn(async () => {
      throw new Error('ipc down');
    });
    window.cyberslots = new Proxy(
      {
        onRemoteStatus: () => () => undefined,
        remoteGetStatus: async () => status,
        remotePushList: async () => [],
        remoteConfigure,
        remoteExportLanCert: async () => {
          throw new Error('export down');
        },
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          if (prop in target) return Reflect.get(target, prop);
          return () => Promise.resolve(undefined);
        },
      },
    );
    const el = mount(<RemoteSection settings={{ closeBehavior: 'tray' } as never} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const toggle = el.querySelector<HTMLButtonElement>('button[aria-label="Cloudflare Tunnel"]')!;
    await act(async () => {
      toggle.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(el.textContent).toContain('更新通道配置失败：ipc down');

    const exportButton = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('导出手机证书'))!;
    await act(async () => {
      exportButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(el.textContent).toContain('导出手机证书失败：export down');
  });

  it('RemoteSection 两次配置回包逆序时旧响应不得覆盖新状态', async () => {
    const provider = { id: 'cloudflare', kind: 'cloudflare', label: 'Cloudflare Tunnel', enabled: true, running: true, url: 'wss://cf.example.com' } as const;
    const status = baseStatus({ relayProviders: [provider] });
    const first = Promise.withResolvers<RemoteStatusView>();
    const second = Promise.withResolvers<RemoteStatusView>();
    let call = 0;
    const remoteConfigure = vi.fn(() => (++call === 1 ? first.promise : second.promise));
    window.cyberslots = new Proxy(
      {
        onRemoteStatus: () => () => undefined,
        remoteGetStatus: async () => status,
        remotePushList: async () => [],
        remoteConfigure,
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          if (prop in target) return Reflect.get(target, prop);
          return () => Promise.resolve(undefined);
        },
      },
    );
    const el = mount(<RemoteSection settings={{ closeBehavior: 'tray' } as never} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const toggle = el.querySelector<HTMLButtonElement>('button[aria-label="Cloudflare Tunnel"]')!;
    act(() => {
      toggle.click();
      toggle.click();
    });

    await act(async () => {
      second.resolve(baseStatus({ relayProviders: [{ ...provider, label: 'Cloudflare Latest' }] }));
      await Promise.resolve();
    });
    await act(async () => {
      first.resolve(baseStatus({ relayProviders: [{ ...provider, label: 'Cloudflare Stale' }] }));
      await Promise.resolve();
    });

    expect(el.textContent).toContain('Cloudflare Latest');
    expect(el.textContent).not.toContain('Cloudflare Stale');
  });

  it('RemoteSection 配对二维码逆序生成时只展示最新有效码', async () => {
    const status = baseStatus({ canGeneratePairing: true });
    const first = Promise.withResolvers<{ pairingCode: string; expiresAt: number }>();
    const second = Promise.withResolvers<{ pairingCode: string; expiresAt: number }>();
    let call = 0;
    h.toDataURL.mockImplementation(async (text: string) => `data:image/png;base64,${text}`);
    window.cyberslots = new Proxy(
      {
        onRemoteStatus: () => () => undefined,
        remoteGetStatus: async () => status,
        remotePushList: async () => [],
        remoteGeneratePairing: vi.fn(() => (++call === 1 ? first.promise : second.promise)),
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          if (prop in target) return Reflect.get(target, prop);
          return () => Promise.resolve(undefined);
        },
      },
    );
    const el = mount(<RemoteSection settings={{ closeBehavior: 'tray' } as never} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const generate = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('生成配对二维码'))!;
    act(() => {
      generate.click();
      generate.click();
    });

    await act(async () => {
      second.resolve({ pairingCode: 'NEW', expiresAt: Date.now() + 600_000 });
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      first.resolve({ pairingCode: 'OLD', expiresAt: Date.now() + 600_000 });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(el.querySelector<HTMLImageElement>('img[alt="pairing QR"]')?.src).toContain('NEW');
    expect(el.querySelector<HTMLImageElement>('img[alt="pairing QR"]')?.src).not.toContain('OLD');
  });

  it('RemoteSection 分节清晰、无重复总标题，且搜索远程词条时不会整页染框', async () => {
    const status = baseStatus({ enabled: true, connected: true, relayUrl: 'wss://relay.example.com/ws' });
    window.cyberslots = new Proxy(
      {
        onRemoteStatus: () => () => undefined,
        remoteGetStatus: async () => status,
        remotePushList: async () => [],
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          if (prop in target) return Reflect.get(target, prop);
          return () => Promise.resolve(undefined);
        },
      },
    );

    const el = mount(<RemoteSection settings={{ closeBehavior: 'quit' } as never} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const sectionTitles = [...el.querySelectorAll<HTMLElement>('[data-settings-section-title]')].map((n) =>
      n.textContent?.trim(),
    );
    expect(sectionTitles).toHaveLength(3);
    expect(sectionTitles.some((title) => title === '远程连接' || title === 'Remote access')).toBe(false);

    const hits = applySettingsSearchHighlights(el, '远程');
    expect(hits.length).toBeGreaterThan(0);
    const sections = [...el.querySelectorAll<HTMLElement>('section[data-settings-section]')];
    expect(sections.every((sec) => !sec.classList.contains('settings-search-hit'))).toBe(true);
  });

  it('LanRelayCard 暴露 pwaUrl 时支持多网卡端点选择与入口二维码切换，未运行禁止导出证书', async () => {
    const onCopy = vi.fn();
    const el = mount(
      <LanRelayCard
        remoteEnabled={true}
        lanRelay={{
          enabled: true,
          running: true,
          url: 'wss://192.168.1.20:9190',
          pwaUrl: 'https://192.168.1.20:9190',
          endpoints: [
            { ip: '192.168.1.20', iface: 'wlan0', url: 'wss://192.168.1.20:9190', pwaUrl: 'https://192.168.1.20:9190' },
            { ip: '10.0.0.5', iface: 'vEthernet', url: 'wss://10.0.0.5:9190', pwaUrl: 'https://10.0.0.5:9190', virtual: true },
          ],
        }}
        lanCertSaved={null}
        isCopied={() => false}
        onCopy={onCopy}
        onToggle={vi.fn()}
        onExportCert={vi.fn()}
      />,
    );

    const ep2Btn = el.querySelector<HTMLButtonElement>('button[aria-label="10.0.0.5 (vEthernet)"]')!;
    act(() => {
      ep2Btn.click();
    });
    expect(el.textContent).toContain('https://10.0.0.5:9190');

    const qrBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent?.includes('入口二维码'))!;
    await act(async () => {
      qrBtn.click();
      await Promise.resolve();
    });
    expect(h.toDataURL).toHaveBeenCalledWith('https://10.0.0.5:9190', { width: 196, margin: 1 });
    expect(el.querySelector('img[alt="LAN PWA URL QR"]')).not.toBeNull();

    const elStopped = mount(
      <LanRelayCard
        remoteEnabled={true}
        lanRelay={{ enabled: true, running: false, url: null }}
        lanCertSaved={null}
        isCopied={() => false}
        onCopy={vi.fn()}
        onToggle={vi.fn()}
        onExportCert={vi.fn()}
      />,
    );
    const exportDisabled = [...elStopped.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('导出手机证书'),
    )!;
    expect(exportDisabled.disabled).toBe(true);
  });

  it('RemotePromptTipButton 页内不平铺正文，支持一键复制且点击预览钮通过 Tip 弹出脱敏内容', async () => {
    const onCopy = vi.fn();
    const promptText = '# 脱敏提示词\nRELAY_HOST_SECRET=<YOUR_HOST_SECRET>';
    const el = mount(
      <RemotePromptTipButton
        label="AI 配置提示词"
        tipTitle="自建 VPS 中继部署提示词"
        prompt={promptText}
        copyKey="vps-tip"
        isCopied={() => false}
        onCopy={onCopy}
      />,
    );

    // 初始页内绝不平铺提示词正文
    expect(el.textContent).not.toContain('RELAY_HOST_SECRET=');
    expect(document.body.textContent).not.toContain('RELAY_HOST_SECRET=');

    const copyBtn = el.querySelector<HTMLButtonElement>('button[aria-label="AI 配置提示词"]')!;
    act(() => {
      copyBtn.click();
    });
    expect(onCopy).toHaveBeenCalledWith(promptText, 'vps-tip');

    const previewBtn = el.querySelector<HTMLButtonElement>('button[aria-label="预览提示词内容"]')!;
    await act(async () => {
      previewBtn.click();
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('RELAY_HOST_SECRET=<YOUR_HOST_SECRET>');
    expect(document.body.textContent).toContain('已脱敏：不含密钥、设备令牌与公网 IP');
  });

  it('新用户未配置态自动展开向导、点击方案自动联动总开关，支持搜索强展、配对完成与 Windows 托盘切换', async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)', configurable: true });

    let statusListener: ((s: RemoteStatusView) => void) | null = null;
    const initialStatus = baseStatus({ enabled: false, connected: false, hostId: '', hostSecretPresent: false });
    const remoteConfigure = vi.fn(async () => initialStatus);
    const commit = vi.fn();

    window.cyberslots = new Proxy(
      {
        onRemoteStatus: (cb: (s: RemoteStatusView) => void) => {
          statusListener = cb;
          return () => {
            statusListener = null;
          };
        },
        remoteGetStatus: async () => initialStatus,
        remotePushList: async () => [],
        remoteConfigure,
        remoteGeneratePairing: async () => ({ pairingCode: 'cyberslots-pair:v1:abc', expiresAt: Date.now() + 600_000 }),
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          if (prop in target) return Reflect.get(target, prop);
          return () => Promise.resolve(undefined);
        },
      },
    );

    const el = mount(<RemoteSection settings={{ closeBehavior: 'quit' } as never} commit={commit} searchQuery="" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 初次未配置默认展开向导，高级区块默认收起，默认 Tailscale 面板直接暴露开启检测按钮
    expect(el.textContent).toContain('远程控制快速向导');
    expect(el.querySelectorAll('[data-settings-section-title]')).toHaveLength(0);

    const enableTsBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('启用并检测 Tailscale'),
    )!;
    expect(enableTsBtn).toBeTruthy();
    await act(async () => {
      enableTsBtn.click();
      await Promise.resolve();
    });
    expect(remoteConfigure).toHaveBeenCalledWith({
      enabled: true,
      providers: { tailscale: { enabled: true } },
    });

    // 切选自建 VPS：自动回滚未就绪的 Tailscale 并保持总开关启用，就地暴露 AI 配置提示词（页内无正文、点击直接复制）
    const vpsOption = el.querySelector<HTMLButtonElement>('button[data-wizard-option="vps"]')!;
    await act(async () => {
      vpsOption.click();
      await Promise.resolve();
    });
    expect(remoteConfigure).toHaveBeenLastCalledWith({
      enabled: true,
      providers: { tailscale: { enabled: false } },
    });
    expect(el.textContent).toContain('AI 配置提示词');
    expect(el.textContent).not.toContain('RELAY_HOST_SECRET=<YOUR_HOST_SECRET>');

    const vpsPromptBtn = el.querySelector<HTMLButtonElement>('button[aria-label="AI 配置提示词"]')!;
    await act(async () => {
      vpsPromptBtn.click();
      await Promise.resolve();
    });
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText.mock.calls[0]?.[0]).toContain('<YOUR_HOST_SECRET>');

    // 模拟主进程推送新设备配对成功 + 通道绿灯
    await act(async () => {
      statusListener?.(
        baseStatus({
          enabled: true,
          connected: true,
          relayUrl: 'wss://vps.example.com/ws',
          relays: [{ url: 'wss://vps.example.com/ws', kind: 'primary', connected: true, reconnectAttempt: 0 }],
          canGeneratePairing: true,
          devices: [{ deviceId: 'dev-new', deviceName: 'iPhone 16', pairedAt: 100, lastSeenAt: 100 }],
        }),
      );
      await Promise.resolve();
    });

    expect(el.textContent).toContain('配对成功！手机「iPhone 16」已连接');
    const trayBtn = [...el.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('一键改为关闭时缩到托盘'),
    )!;
    act(() => {
      trayBtn.click();
    });
    expect(commit).toHaveBeenCalledWith({ closeBehavior: 'tray' });

    // 搜索关键词时同步强展下方 3 个常规分节，绝不漏搜
    const elSearched = mount(<RemoteSection settings={{ closeBehavior: 'tray' } as never} commit={commit} searchQuery="触控" />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(elSearched.querySelectorAll('[data-settings-section-title]')).toHaveLength(3);
  });

  it('safeStorage 不可用与 remote unavailable 态显示前置阻断而非向导操作', async () => {
    const blocked = baseStatus({ enabled: false, connected: false, safeStorageAvailable: false });
    window.cyberslots = new Proxy(
      {
        onRemoteStatus: () => () => undefined,
        remoteGetStatus: async () => blocked,
        remotePushList: async () => [],
      } as unknown as typeof window.cyberslots,
      {
        get(target, prop) {
          if (prop in target) return Reflect.get(target, prop);
          return () => Promise.resolve(undefined);
        },
      },
    );

    const el = mount(<RemoteSection settings={{ closeBehavior: 'tray' } as never} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(el.textContent).toContain('safeStorage');
    expect(el.querySelector('button[data-wizard-option="tailscale"]')).toBeNull();
  });
});
