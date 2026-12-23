/**
 * providerRegistry — 默认内置远程传输通道装配工厂（组合根共享）。
 *
 * 将「创建哪些内建通道并注册到 RemoteService」收口于此，避免 initRemoteService
 * 与 initRemoteSafely 双份复制接线，也便于未来按需扩展新内建通道。
 */

import { harnessEnabled, harnessRemoteAllowed } from '../devHarness/isolationPolicy';
import { LanRelayService } from './lanRelay';
import type { RelayTransportContext, RelayTransportProvider } from './relayProvider';
import { TailscaleRelayService } from './tailscaleRelay';

export interface RelayProviderRegistrar {
  registerProvider(provider: RelayTransportProvider): void;
}

/** 创建并注册全量默认通道并触发初始对账；任意构造/对账异常原样向上抛给装配调用方处理。 */
export function registerDefaultRelayProviders(
  service: RelayProviderRegistrar,
  deps: RelayTransportContext,
): RelayTransportProvider[] {
  const factories: Array<(ctx: RelayTransportContext) => RelayTransportProvider> = [
    (ctx) => new LanRelayService(ctx),
    ...(harnessEnabled() ? [] : [(ctx: RelayTransportContext) => new TailscaleRelayService(ctx)]),
  ];
  const created: RelayTransportProvider[] = [];
  for (const create of factories) {
    const provider = create(deps);
    service.registerProvider(provider);
    if (harnessRemoteAllowed()) provider.sync();
    created.push(provider);
  }
  return created;
}
