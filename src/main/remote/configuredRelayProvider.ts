/**
 * configuredRelayProvider — 基于用户手填 URL 的 VPS / 自定义中继通道适配器。
 *
 * 将既有的「主中继（relayUrl）」与「额外多归中继（relayExtraUrls）」封装为标准
 * RelayTransportProvider，使 VPS 与 Tailscale / LAN 处于同等抽象层，消除
 * RemoteService 中手写拼装设置字段的特殊分支。
 */

import type { RemoteSettings } from '@shared/types';
import type { RelayLegSpec, RelayTransportProvider } from './relayProvider';

/** 主中继地址通道（优先级最高，永远位于候选与连接列表首位）。 */
export class ConfiguredPrimaryRelayProvider implements RelayTransportProvider {
  readonly id = 'primary';
  readonly kind = 'primary' as const;
  readonly priority = 0;

  constructor(private readonly getSettings: () => Pick<RemoteSettings, 'relayUrl'>) {}

  legSpecs(): RelayLegSpec[] {
    const url = this.getSettings().relayUrl.trim();
    return url ? [{ url, kind: 'primary' }] : [];
  }

  advertisedUrls(): string[] {
    const url = this.getSettings().relayUrl.trim();
    return url ? [url] : [];
  }

  sync(): void {}

  dispose(): void {}
}

/** 额外中继地址列表通道（优先级低于内置本地穿透通道，用于手动多归备份）。 */
export class ConfiguredExtraRelayProvider implements RelayTransportProvider {
  readonly id = 'extra';
  readonly kind = 'extra' as const;
  readonly priority = 100;

  constructor(private readonly getSettings: () => Pick<RemoteSettings, 'relayExtraUrls'>) {}

  legSpecs(): RelayLegSpec[] {
    const extras = this.getSettings().relayExtraUrls ?? [];
    return extras.map((u) => u.trim()).filter(Boolean).map((url) => ({ url, kind: 'extra' }));
  }

  advertisedUrls(): string[] {
    const extras = this.getSettings().relayExtraUrls ?? [];
    return extras.map((u) => u.trim()).filter(Boolean);
  }

  sync(): void {}

  dispose(): void {}
}
