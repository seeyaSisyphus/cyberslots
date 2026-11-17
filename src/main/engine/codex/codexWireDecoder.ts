/**
 * codexWireDecoder —— Codex app-server v2 协议纯无状态解码器（薄委托 `./dialect` 单一实现）。
 *
 * 设计约束（Stage 3 / P1）：
 *  · 纯函数模块：零 class、零 async/await、零 IO / logger / Registry / Controller 依赖；
 *  · 所有解析逻辑与目录真值表委托 `./dialect`，消除与 live `codexTurnStream` 之间的双份实现；
 *  · 直接复用于 `codexWireDecoder.test.ts` 与 `PureWireDecoder` 契约。
 */

import type { CanonicalFrame, PureWireDecoder, WireDecodeResult } from '../ir';
import {
  buildCodexPlanEntries,
  CODEX_INCOMPLETE_RESPONSE_RE,
  CODEX_MODEL_NOT_FOUND_ERROR_INFO,
  codexErrorCodeFromError,
  decodeCodexGoalPayload,
  decodeCodexInboundNotification,
  decodeCodexItemToToolFrame,
  decodeCodexToolUpsertFrame,
  decodeCodexWireNotificationResult,
  decodeCodexWireNotificationToFrames,
  mapCodexItemStatus,
  type CodexDecodedItem,
  type CodexDecodedNotification,
  type CodexRawRecord,
  type CodexWireDecodeContext,
} from './dialect';
export type CodexDecoderJson = CodexRawRecord;
export type { CodexDecodedItem, CodexDecodedNotification, CodexWireDecodeContext };

export {
  buildCodexPlanEntries,
  CODEX_INCOMPLETE_RESPONSE_RE,
  CODEX_MODEL_NOT_FOUND_ERROR_INFO,
  codexErrorCodeFromError,
  decodeCodexGoalPayload,
  decodeCodexInboundNotification,
  decodeCodexItemToToolFrame,
  decodeCodexToolUpsertFrame,
  mapCodexItemStatus,
};

/** 将单条 Codex app-server 入站通知或 proc 录制行无状态解码为 `CanonicalFrame[]`。 */
export function decodeCodexWireFrame(
  raw: unknown,
  ctx: CodexWireDecodeContext = {},
): CanonicalFrame[] {
  return decodeCodexWireNotificationToFrames(raw, ctx);
}

/** 批量解码一段 Codex wire 录制行。 */
export function decodeCodexWireRecord(
  lines: readonly unknown[],
  ctx: CodexWireDecodeContext = {},
): CanonicalFrame[] {
  const out: CanonicalFrame[] = [];
  for (const line of lines) {
    out.push(...decodeCodexWireNotificationToFrames(line, ctx));
  }
  return out;
}

/** `PureWireDecoder` 契约入口：将单帧或录制序列解码为 `{ intents, issues }`。 */
export const decodeCodexWireResult: PureWireDecoder<unknown, CodexWireDecodeContext> = (
  raw,
  ctx = {},
): WireDecodeResult => decodeCodexWireNotificationResult(raw, ctx);
