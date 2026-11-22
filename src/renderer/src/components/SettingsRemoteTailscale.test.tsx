// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  toDataURL: vi.fn(async () => 'data:image/png;base64,FAKEQR'),
}));

vi.mock('qrcode', () => ({
  default: { toDataURL: h.toDataURL },
}));

import type { TailscaleRelayView } from '@shared/remote';
import { TailscaleRelayCard } from './SettingsRemoteTailscale';

let roots: Array<{ root: Root; el: HTMLElement }> = [];

function renderCard(
  props: Partial<Parameters<typeof TailscaleRelayCard>[0]> & { tailscale: TailscaleRelayView },
): HTMLElement {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  roots.push({ root, el });
  act(() => {
    root.render(
      <TailscaleRelayCard
        remoteEnabled={props.remoteEnabled ?? true}
        tailscale={props.tailscale}
        configError={props.configError}
        isCopied={props.isCopied ?? (() => false)}
        onCopy={props.onCopy ?? vi.fn()}
        onToggle={props.onToggle ?? vi.fn()}
        onRetry={props.onRetry ?? vi.fn()}
      />,
    );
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

describe('TailscaleRelayCard', () => {
  it('运行态展示 https PWA 地址、支持复制与展开/收起入口二维码', async () => {
    const onCopy = vi.fn();
    const el = renderCard({
      tailscale: {
        enabled: true,
        running: true,
        state: 'running',
        url: 'wss://my-pc.tail1234.ts.net:9191',
        pwaUrl: 'https://my-pc.tail1234.ts.net:9191',
        dnsName: 'my-pc.tail1234.ts.net',
      },
      onCopy,
    });

    expect(el.textContent).toContain('https://my-pc.tail1234.ts.net:9191');

    const buttons = [...el.querySelectorAll<HTMLButtonElement>('button')].filter(
      (b) => !b.hasAttribute('data-setting-info-btn') && !b.hasAttribute('aria-label'),
    );
    expect(buttons).toHaveLength(2);
    act(() => {
      buttons[0]!.click();
    });
    expect(onCopy).toHaveBeenCalledWith('https://my-pc.tail1234.ts.net:9191', 'ts-pwa');

    await act(async () => {
      buttons[1]!.click();
      await Promise.resolve();
    });
    expect(h.toDataURL).toHaveBeenCalledWith('https://my-pc.tail1234.ts.net:9191', { width: 196, margin: 1 });
    const img = el.querySelector<HTMLImageElement>('img[alt="Tailscale PWA URL QR"]');
    expect(img?.getAttribute('src')).toBe('data:image/png;base64,FAKEQR');
  });

  it('serve_disabled 与 permission_denied 各自呈现控制台链接 / Linux 授权命令复制与重试', () => {
    const onRetry = vi.fn();
    const onCopy = vi.fn();
    const el1 = renderCard({
      tailscale: {
        enabled: true,
        running: false,
        state: 'serve_disabled',
        url: null,
        pwaUrl: null,
        actionUrl: 'https://login.tailscale.com/f/serve?node=abc',
        error: 'Need approval',
      },
      onRetry,
    });
    const link = el1.querySelector<HTMLAnchorElement>('a');
    expect(link?.getAttribute('href')).toBe('https://login.tailscale.com/f/serve?node=abc');
    expect(link?.getAttribute('target')).toBe('_blank');
    const retryBtn = [...el1.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('重新检测') || b.textContent?.includes('Retry'),
    )!;
    act(() => {
      retryBtn.click();
    });
    expect(onRetry).toHaveBeenCalledTimes(1);

    const el2 = renderCard({
      tailscale: {
        enabled: true,
        running: false,
        state: 'permission_denied',
        url: null,
        pwaUrl: null,
        error: 'Run: sudo tailscale set --operator=$USER',
      },
      onCopy,
    });
    const opBtn = [...el2.querySelectorAll<HTMLButtonElement>('button')].find((b) =>
      b.textContent?.includes('复制') || b.textContent?.includes('Copy'),
    )!;
    act(() => {
      opBtn.click();
    });
    expect(onCopy).toHaveBeenCalledWith('sudo tailscale set --operator=$USER', 'ts-op');
  });
});
