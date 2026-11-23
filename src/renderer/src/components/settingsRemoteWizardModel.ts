/**
 * settingsRemoteWizardModel — 远程引导与 Tip 提示词的纯逻辑状态派生。
 *
 * 与 React 渲染解耦：向导自动展开条件、前置阻断判定、单腿就绪校验、
 * 平台识别与配对新增设备检测全部可由单元测试直接验证。
 */

import type { RemoteStatusView, TailscaleRelayState } from '@shared/remote';
import type { RemotePromptPlatform } from '@shared/remoteSetupPrompt';

export type WizardChannel = 'tailscale' | 'lan' | 'vps';

/** 从渲染层 navigator 识别当前操作系统（无 DOM 时回落 unknown）。 */
export function detectRendererPlatform(): RemotePromptPlatform {
  if (typeof navigator === 'undefined') return 'unknown';
  const ua = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`.toLowerCase();
  if (ua.includes('win')) return 'win32';
  if (ua.includes('mac') || ua.includes('darwin')) return 'darwin';
  if (ua.includes('linux') || ua.includes('x11')) return 'linux';
  return 'unknown';
}

/**
 * 仅在全新未配置态默认展开快速向导：
 * 已有设备、已可配对、已填主/额外中继或已有任一通道处于启用态时，不抢占常规面板。
 */
export function shouldAutoOpenWizard(status: RemoteStatusView): boolean {
  if (status.devices.length > 0) return false;
  if (status.canGeneratePairing) return false;
  if (status.relayUrl.trim()) return false;
  if (status.relayExtraUrls.length > 0) return false;
  if (status.lanRelay.enabled || status.tailscaleRelay.enabled) return false;
  if ((status.relayProviders ?? []).some((p) => p.enabled)) return false;
  return true;
}

/** 识别不可用前置阻断（降级态或 safeStorage 缺失时禁止进入配置引导）。 */
export function getWizardBlocker(status: RemoteStatusView): 'unavailable' | 'safe_storage' | null {
  if (status.lastError === 'remote unavailable') return 'unavailable';
  if (!status.safeStorageAvailable) return 'safe_storage';
  return null;
}

/** 按当前状态推断向导默认预选路径（未启用过时默认推荐 Tailscale）。 */
export function inferDefaultWizardChannel(status: RemoteStatusView): WizardChannel {
  if (status.tailscaleRelay.enabled) return 'tailscale';
  if (status.lanRelay.enabled) return 'lan';
  if (status.relayUrl.trim()) return 'vps';
  return 'tailscale';
}

/** 获取 VPS 主中继腿的错误详情（用于 Step 2 就地暴露 4003 / fake-ip 诊断）。 */
export function getPrimaryLegError(status: RemoteStatusView): string | undefined {
  const leg = status.relays.find((l) => l.kind === 'primary' || (status.relayUrl && l.url === status.relayUrl));
  return leg?.lastError;
}

/**
 * 按当前所选通道单腿核验是否真正就绪（不能直接拿聚合 canGeneratePairing 当就绪，
 * 否则 VPS 地址填错或密钥 4003 拒绝时仍会误放行到扫码步）。
 */
export function isSelectedChannelReady(status: RemoteStatusView, channel: WizardChannel): boolean {
  if (!status.enabled) return false;
  if (channel === 'tailscale') {
    return (
      status.tailscaleRelay.running &&
      Boolean(status.tailscaleRelay.pwaUrl) &&
      status.relays.some((l) => l.kind === 'tailscale' && l.connected && !l.lastError)
    );
  }
  if (channel === 'lan') {
    return (
      status.lanRelay.running &&
      Boolean(status.lanRelay.url) &&
      status.relays.some((l) => l.kind === 'lan' && l.connected && !l.lastError)
    );
  }
  if (!status.relayUrl.trim()) return false;
  return status.relays.some(
    (l) => (l.kind === 'primary' || l.url === status.relayUrl) && l.connected && !l.lastError,
  );
}

/** 从 wss:// 中继地址推导手机端默认 HTTPS Web App 入口（ws:// 或非法地址返回 null）。 */
export function deriveVpsPwaUrl(relayUrl: string): string | null {
  const trimmed = relayUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'wss:' || !parsed.hostname) return null;
    return `https://${parsed.host}`;
  } catch {
    return null;
  }
}

/** 对比向导基线设备集合，检测本轮新完成配对的设备。 */
export function detectNewPairedDevice(
  devices: RemoteStatusView['devices'],
  baselineIds: ReadonlySet<string>,
): RemoteStatusView['devices'][number] | undefined {
  return devices.find((d) => !baselineIds.has(d.deviceId));
}

/** Tailscale 仅在真实排障态显示 AI 提示词入口（待用户点控制台授权/检查中不打扰）。 */
export function shouldShowTailscalePromptOnError(state: TailscaleRelayState): boolean {
  return state === 'not_installed' || state === 'not_running' || state === 'permission_denied' || state === 'error';
}
