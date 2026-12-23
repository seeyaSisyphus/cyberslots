import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RelayTransportContext } from './relayProvider';

const h = vi.hoisted(() => ({
  lanCtor: vi.fn(),
  lanSync: vi.fn(),
  tailscaleCtor: vi.fn(),
  tailscaleSync: vi.fn(),
}));

vi.mock('./lanRelay', () => ({
  LanRelayService: class LanRelayService {
    readonly id = 'lan';
    readonly kind = 'lan' as const;
    readonly sync = h.lanSync;
    constructor(...args: unknown[]) {
      h.lanCtor(...args);
    }
  },
}));

vi.mock('./tailscaleRelay', () => ({
  TailscaleRelayService: class TailscaleRelayService {
    readonly id = 'tailscale';
    readonly kind = 'tailscale' as const;
    readonly sync = h.tailscaleSync;
    constructor(...args: unknown[]) {
      h.tailscaleCtor(...args);
    }
  },
}));

import { registerDefaultRelayProviders } from './providerRegistry';

let defaultAppDescriptor: PropertyDescriptor | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  defaultAppDescriptor = Object.getOwnPropertyDescriptor(process, 'defaultApp');
  Object.defineProperty(process, 'defaultApp', { value: true, configurable: true, writable: true });
});

afterEach(() => {
  if (defaultAppDescriptor) Object.defineProperty(process, 'defaultApp', defaultAppDescriptor);
  else Reflect.deleteProperty(process, 'defaultApp');
  vi.unstubAllEnvs();
});

function deps(): RelayTransportContext {
  return { onStateChange: () => undefined } as unknown as RelayTransportContext;
}

describe('registerDefaultRelayProviders', () => {
  it('生产环境注册并同步 LAN 与 Tailscale', () => {
    vi.stubEnv('CS_TEST_HARNESS', '0');
    const registered: string[] = [];
    const providers = registerDefaultRelayProviders({ registerProvider: (provider) => registered.push(provider.id) }, deps());
    expect(providers.map((provider) => provider.id)).toEqual(['lan', 'tailscale']);
    expect(registered).toEqual(['lan', 'tailscale']);
    expect(h.lanSync).toHaveBeenCalledTimes(1);
    expect(h.tailscaleSync).toHaveBeenCalledTimes(1);
  });

  it('Harness 只注册隔离 LAN，不构造 Tailscale', () => {
    vi.stubEnv('CS_TEST_HARNESS', '1');
    vi.stubEnv('CS_HARNESS_WITH_REMOTE', '1');
    const registered: string[] = [];
    const providers = registerDefaultRelayProviders({ registerProvider: (provider) => registered.push(provider.id) }, deps());
    expect(providers.map((provider) => provider.id)).toEqual(['lan']);
    expect(registered).toEqual(['lan']);
    expect(h.lanSync).toHaveBeenCalledTimes(1);
    expect(h.tailscaleCtor).not.toHaveBeenCalled();
    expect(h.tailscaleSync).not.toHaveBeenCalled();
  });
});
