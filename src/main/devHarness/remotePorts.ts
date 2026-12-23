import { harnessEnabled } from './isolationPolicy';

export function resolveHarnessRemotePort(kind: 'lan' | 'tailscale', fallback: number): number {
  if (!harnessEnabled() || process.env.CS_HARNESS_WITH_REMOTE !== '1') return fallback;
  const key = kind === 'lan' ? 'CS_HARNESS_LAN_PORT' : 'CS_HARNESS_TAILSCALE_PORT';
  const raw = process.env[key]?.trim() ?? '';
  const port = raw ? Number(raw) : fallback + 10_000;
  if (!Number.isSafeInteger(port) || port < 1024 || port > 65535 || port === fallback) {
    throw new Error(`${key} must be a free port in 1024..65535 and differ from ${fallback}`);
  }
  return port;
}
