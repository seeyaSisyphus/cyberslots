/**
 * Antigravity 预热远程 RPC 适配与设置补丁校验 — 从 rpcHandler 拆出保持单文件体量可控。
 */

import {
  ANTIGRAVITY_QUOTA_CHANNELS,
  isAntigravityAccountSlot,
  type AntigravityAccountSlotId,
  type AntigravityQuotaChannel,
} from '@shared/antigravity';
import {
  isWarmupModelCompatibleWithChannel,
  mergeAntigravityWarmupPatch,
  type AntigravityWarmupSettings,
  type AntigravityWarmupStatus,
} from '@shared/antigravityWarmup';

import { getAntigravityWarmupService } from '../engine/antigravity/antigravityWarmup';
import { RemoteError } from './deviceRegistry';
import { log } from '../log/logger';
import type { RpcCtx } from './rpcShared';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** 校验来自远程 `settings.update` 的 `antigravityWarmup` 局部补丁并合并回权威配置；形状非法返回 false。 */
export function validateAndMergeWarmupPatch(
  raw: unknown,
  current: AntigravityWarmupSettings | undefined,
): { ok: true; value: AntigravityWarmupSettings } | { ok: false } {
  if (!isRecord(raw)) return { ok: false };
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') return { ok: false };
  if (raw.slots !== undefined) {
    if (!Array.isArray(raw.slots) || raw.slots.some((item) => !isAntigravityAccountSlot(item))) return { ok: false };
  }
  if (raw.prompt !== undefined && raw.prompt !== null && typeof raw.prompt !== 'string') return { ok: false };
  if (raw.channels !== undefined) {
    if (!isRecord(raw.channels)) return { ok: false };
    for (const ch of Object.keys(raw.channels)) {
      if (!ANTIGRAVITY_QUOTA_CHANNELS.includes(ch as (typeof ANTIGRAVITY_QUOTA_CHANNELS)[number])) return { ok: false };
      const chPatch = raw.channels[ch];
      if (!isRecord(chPatch)) return { ok: false };
      if (chPatch.enabled !== undefined && typeof chPatch.enabled !== 'boolean') return { ok: false };
      if (chPatch.modelId !== undefined && chPatch.modelId !== null && typeof chPatch.modelId !== 'string') return { ok: false };
      if (
        typeof chPatch.modelId === 'string' &&
        chPatch.modelId.trim() &&
        !isWarmupModelCompatibleWithChannel(chPatch.modelId, ch as AntigravityQuotaChannel)
      ) {
        return { ok: false };
      }
      if (chPatch.effort !== undefined && chPatch.effort !== null && typeof chPatch.effort !== 'string') return { ok: false };
    }
  }
  return { ok: true, value: mergeAntigravityWarmupPatch(current, raw) };
}

export async function antigravityWarmupRpc(
  method: string,
  params: Record<string, unknown>,
  ctx?: RpcCtx,
): Promise<AntigravityWarmupStatus> {
  const svc = getAntigravityWarmupService();
  if (method === 'antigravity.warmupStatus') {
    ctx?.stampSync?.('antigravityWarmup', '*', true);
    return svc ? svc.status() : { running: false, activeSlots: [], accounts: [] };
  }
  if (method === 'antigravity.warmupRun') {
    let slots: AntigravityAccountSlotId[] | undefined;
    if (params.slots !== undefined) {
      if (!Array.isArray(params.slots) || params.slots.some((s) => !isAntigravityAccountSlot(s))) {
        throw new RemoteError(-32602, 'invalid_params');
      }
      slots = params.slots as AntigravityAccountSlotId[];
    }
    log.info('engine.antigravity', 'warmup RPC run', { slots });
    return svc ? svc.runNow(slots) : { running: false, activeSlots: [], accounts: [] };
  }
  throw new RemoteError(-32601, 'method not found');
}
