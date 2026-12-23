/**
 * relayProvider — 远程中继通道统一抽象端口（高内聚低耦合扩展边界）。
 *
 * RemoteService 通过本接口调度所有传输通道（VPS 主/额外地址、Tailscale Serve、
 * LAN 自签中继以及未来新增的 Cloudflare Tunnel / frp 等通道），彻底解耦物理通道
 * 实现细节与多归腿管理。
 */

import type { RelayTransportKind, RemoteRelayProviderView } from '@shared/remote';
import type { SettingsStore } from '../config/settings';

export interface RelayTransportContext {
  readonly settings: SettingsStore;
  /** 通道运行态变化（启动/地址就绪/断开/报错）回调，驱动 RemoteService 对账连接腿。 */
  readonly onStateChange: () => void;
}

export interface RelayLegSpec {
  /** 桌面出站 RelayLeg 连接的中继 WebSocket 地址（如 wss://... 或 ws://127.0.0.1:9191）。 */
  url: string;
  /** 通道归属类型，随 RemoteRelayLegView 下发渲染层。 */
  kind: RelayTransportKind;
  /** 可选通道可读展示名（未来新通道可直接声明标签，不必先改 UI 硬编码分支）。 */
  label?: string;
  /** 可选自定义 CA PEM（如自签证书通道）；默认 undefined 走系统证书库。 */
  ca?: string;
}

export interface RelayTransportProvider {
  readonly id: string;
  readonly kind: RelayTransportKind;
  /** 排序权重（越小越靠前；主中继=0、Tailscale=10、LAN=20、其余通道=50、额外中继=100）。 */
  readonly priority?: number;
  /** 桌面端当前需要建立的所有中继连接腿规格。 */
  legSpecs(): RelayLegSpec[];
  /** 手机端可连接的候选 wss 地址列表（写入 PairingOffer 与 auth.relays）。 */
  advertisedUrls(): string[];
  /** 按当前配置对账启停（force=true 表示显式重试，可打断在途等待窗口）。 */
  sync(opts?: { force?: boolean }): void;
  /** 销毁回收（停用或主进程退出时调用）。 */
  dispose(): void | Promise<void>;
  /** 可选：优雅退出路径（如主进程退出时等待外部 serve off 完成）；缺省回退 dispose()。 */
  disposeAsync?(): Promise<void>;
  /** 可选通用通道摘要（用于可扩展设置卡片渲染，无需改动 RemoteStatusView 顶层结构）。 */
  statusSummary?(): RemoteRelayProviderView;
  /** 可选专卡状态视图（供内建专属卡片如 lan / tailscale 读取）。 */
  statusView?(): unknown;
  /** 可选证书导出能力（如自签 CA 通道）。 */
  exportCertificatePem?(): string;
}

const DEFAULT_PRIORITY = 50;

/** 按 priority 稳定排序通道列表（同权重保持注册先后）。 */
export function sortRelayProviders(providers: Iterable<RelayTransportProvider>): RelayTransportProvider[] {
  return [...providers].sort((a, b) => (a.priority ?? DEFAULT_PRIORITY) - (b.priority ?? DEFAULT_PRIORITY));
}

/** 汇总所有通道的桌面连接腿规格（按通道优先级去重，高优先级保留元数据/CA）。 */
export function collectOrderedLegSpecs(
  providers: Iterable<RelayTransportProvider>,
  onError?: (provider: RelayTransportProvider, error: unknown) => void,
): RelayLegSpec[] {
  const seen = new Set<string>();
  const out: RelayLegSpec[] = [];
  for (const provider of sortRelayProviders(providers)) {
    try {
      for (const spec of provider.legSpecs()) {
        const url = spec.url.trim();
        if (!url || seen.has(url)) continue;
        seen.add(url);
        out.push({ ...spec, url });
      }
    } catch (err) {
      if (!onError) throw err;
      onError(provider, err);
    }
  }
  return out;
}

/** 汇总所有通道对手机端通告的候选接入地址（按通道优先级排序并去重）。 */
export function collectOrderedAdvertisedUrls(
  providers: Iterable<RelayTransportProvider>,
  onError?: (provider: RelayTransportProvider, error: unknown) => void,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const provider of sortRelayProviders(providers)) {
    try {
      for (const rawUrl of provider.advertisedUrls()) {
        const url = rawUrl.trim();
        if (!url || seen.has(url)) continue;
        seen.add(url);
        out.push(url);
      }
    } catch (err) {
      if (!onError) throw err;
      onError(provider, err);
    }
  }
  return out;
}
