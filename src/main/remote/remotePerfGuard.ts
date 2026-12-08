import { checkChannelPayload, PerfBudgetViolationError, perfStrictEnabled } from '@shared/channelPerfPolicy';
import { PERF_THROTTLE_MS, perfLoggingEnabled } from '@shared/perfBudgets';
import { getRemoteEventContract, type RemoteEventMethod } from '@shared/remoteEventContracts';
import { log } from '../log/logger';

const lastPayloadWarnAt = new Map<string, number>();
const lastPushFloodWarnAt = new Map<string, number>();
const pushWindows = new Map<string, { startedAt: number; count: number }>();

export function resetRemotePerfGuardsForTest(): void {
  lastPayloadWarnAt.clear();
  lastPushFloodWarnAt.clear();
  pushWindows.clear();
}

export function guardRpcResponsePayload(method: string, result: unknown): void {
  if (!perfStrictEnabled() && !perfLoggingEnabled()) return;
  const { sample, violation } = checkChannelPayload('rpc', method, result);
  if (!violation) return;
  const now = Date.now();
  if (now - (lastPayloadWarnAt.get(method) ?? Number.NEGATIVE_INFINITY) < PERF_THROTTLE_MS.mobile) return;
  lastPayloadWarnAt.set(method, now);
  log.warn('perf.remote', 'payload bloat', {
    method,
    estimatedBytes: sample.bytes,
    limitBytes: violation.limitBytes,
    sampledNodes: sample.nodes,
    truncated: sample.truncated,
  });
}

export function guardRemotePushFrequency(method: RemoteEventMethod): void {
  const contract = getRemoteEventContract(method);
  if (!contract || contract.payloadKind === 'stream' || contract.rateLimit === 'exempt') return;
  const now = Date.now();
  const current = pushWindows.get(method);
  const window = current && now - current.startedAt < 1000 ? current : { startedAt: now, count: 0 };
  window.count += 1;
  pushWindows.set(method, window);
  if (window.count <= 60) return;
  if (perfStrictEnabled()) throw new PerfBudgetViolationError(method, window.count, 60, 'push flood', 'frames');
  const lastWarnAt = lastPushFloodWarnAt.get(method) ?? Number.NEGATIVE_INFINITY;
  if (!perfLoggingEnabled() || now - lastWarnAt < PERF_THROTTLE_MS.mobile) return;
  lastPushFloodWarnAt.set(method, now);
  log.warn('perf.remote', 'push flood', { method, frames: window.count, windowMs: now - window.startedAt });
}
