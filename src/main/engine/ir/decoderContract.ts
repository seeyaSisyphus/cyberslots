import type { ProtocolIssue } from './protocolIssue';
import type { CanonicalFrame } from './types';

/**
 * Pure Wire Decoder Contract —— 协议解码器与生命周期内核之间的纯函数边界。
 *
 * 设计约束（Stage 4 / Phase 1B）：
 *  · 解码函数本身零 IO / 零 logger / 零 clock / 零状态机写入；
 *  · 未知帧、schema 漂移、不可解析字段绝不静默丢弃：必须产出显式 `issues: ProtocolIssue[]`
 *    供内核统一接入 `compatAudit` 与非阻塞告警提示（`EngineCompatBanner`）；
 *  · 所有业务语义帧以 `NormalizedIntent (= CanonicalFrame)` 表达，由 `TurnLifecycleKernel`
 *    统一推进 `(sessionId, adapterEpoch)` 状态机、去重并投影为下游事件。
 */
export type NormalizedIntent = CanonicalFrame;

export type CanonicalFrameSink = (frame: CanonicalFrame) => void;

export interface WireDecodeResult<TIntent = NormalizedIntent> {
  readonly intents: readonly TIntent[];
  readonly issues: readonly ProtocolIssue[];
}

export type PureWireDecoder<TRaw, TCtx = Record<string, never>, TIntent = NormalizedIntent> = (
  raw: TRaw,
  ctx: TCtx,
) => WireDecodeResult<TIntent>;

const EMPTY_RESULT: WireDecodeResult<never> = Object.freeze({
  intents: Object.freeze([]),
  issues: Object.freeze([]),
});

export function emptyDecodeResult(): WireDecodeResult {
  return EMPTY_RESULT;
}

export function decodeResult<TIntent = NormalizedIntent>(
  intents: readonly TIntent[] = [],
  issues: readonly ProtocolIssue[] = [],
): WireDecodeResult<TIntent> {
  return { intents, issues };
}

export function mergeDecodeResults<TIntent = NormalizedIntent>(
  ...results: readonly WireDecodeResult<TIntent>[]
): WireDecodeResult<TIntent> {
  const intents: TIntent[] = [];
  const issues: ProtocolIssue[] = [];
  for (const r of results) {
    for (const intent of r.intents) intents.push(intent);
    for (const issue of r.issues) issues.push(issue);
  }
  return { intents, issues };
}
