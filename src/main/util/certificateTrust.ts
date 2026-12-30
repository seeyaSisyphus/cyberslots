/**
 * Agent 证书信任共享原语（纯类型与 HTTPS origin 归一，不依赖 Electron/Playwright）。
 */
export interface AgentCertificateError {
  origin: string;
  host: string;
  fingerprint: string;
  error: string;
  retryUrl: string;
}

export interface AgentTabIdentity {
  epoch: number;
  tabId: string;
}

export type AgentCertificateTrustResult =
  | { ok: true; certificate: AgentCertificateError; scope?: 'tab' | 'session' }
  | { ok: false; reason: 'not-found' | 'fingerprint-mismatch' | 'isolated-tab' };

export function httpsOriginOf(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    return url.protocol === 'https:' ? url.origin : '';
  } catch {
    return '';
  }
}
