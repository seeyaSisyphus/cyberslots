/**
 * actionReceipt —— 动作终态回执优先级与 `OUTCOME_UNKNOWN` 结构化纯 JSON 工厂。
 *
 * 判定优先级（硬固定）：
 * 1. `pageClosed` → `OUTCOME_UNKNOWN`（`isError: true`，绝不宣称已重建）
 * 2. `dialogOpen && !settled && !abortSource` → `pending/degraded`（保持 `isError: false`，放行 `handle_dialog`）
 * 3. `writeDispatched && !settled`（超时 / abort）→ `OUTCOME_UNKNOWN`（`isError: true`）
 * 4. `settled && succeeded && timedOut`（`afterAction` 超时但写动作已成功）→ `succeeded/degraded`（`isError: false`）
 * 5. `result.isError` → 业务失败（原样保留）
 */

import { L } from "../i18n";
import { textResult, type PageToolResult } from "./toolResult";

export interface OutcomeUnknownInput {
  reason: string;
  action?: string;
  reobserve?: boolean;
  pageId?: string;
}

export function buildOutcomeUnknownPayload(input: OutcomeUnknownInput): string {
  return JSON.stringify({
    ok: false,
    errorCode: "OUTCOME_UNKNOWN",
    outcome: "unknown",
    reobserve: input.reobserve !== false,
    ...(input.action ? { action: input.action } : {}),
    ...(input.pageId ? { pageId: input.pageId } : {}),
    error: input.reason,
  });
}

export function buildOutcomeUnknownResult(input: OutcomeUnknownInput): PageToolResult {
  return textResult(buildOutcomeUnknownPayload(input), true);
}

export function isOutcomeUnknownPayloadText(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return false;
  try {
    const parsed = JSON.parse(trimmed) as { errorCode?: unknown };
    return parsed?.errorCode === "OUTCOME_UNKNOWN";
  } catch {
    return false;
  }
}

export function isOutcomeUnknownResult(result: PageToolResult): boolean {
  const first = result.content.find((item) => item.type === "text");
  if (!first || first.type !== "text") return false;
  return isOutcomeUnknownPayloadText(first.text);
}

/** `fill_form` 等批处理场景下，任一字段返回 `OUTCOME_UNKNOWN` JSON 时整条回执升级为结构化未知终态。 */
export function buildOutcomeUnknownIfAny(
  failures: readonly string[],
  reason: string,
  action: string,
  pageId?: string,
): PageToolResult | undefined {
  if (!failures.some((f) => isOutcomeUnknownPayloadText(f))) return undefined;
  return buildOutcomeUnknownResult({ reason, action, pageId });
}

export interface ActionReceiptDecisionInput {
  result: PageToolResult;
  pageClosed: boolean;
  dialogOpen: boolean;
  abortSource?: string;
  writeDispatched: boolean;
  settled: boolean;
  succeeded: boolean;
  timedOut: boolean;
  builtinHost: boolean;
  pageId?: string;
  action?: string;
}

export type ActionReceiptVerdict =
  | { kind: "outcome-unknown"; result: PageToolResult; error: string; ok: false }
  | { kind: "pending-dialog"; result: PageToolResult; ok: boolean }
  | { kind: "succeeded-degraded"; result: PageToolResult; ok: true }
  | { kind: "passthrough"; result: PageToolResult; ok: boolean };

/** 严格按 V4 优先级表裁决动作终态回执。 */
export function resolveActionReceiptDecision(input: ActionReceiptDecisionInput): ActionReceiptVerdict {
  if (input.pageClosed) {
    const reason = input.builtinHost
      ? L(
          "动作结果未知：内置浏览器页面已关闭/崩溃，请重新核对页面状态后再试",
          "Action outcome unknown: built-in browser page closed/crashed; re-check page state and retry",
        )
      : L(
          "动作结果未知：页面已关闭/崩溃，请重新核对页面状态后再试",
          "Action outcome unknown: page closed/crashed; re-check page state and retry",
        );
    return {
      kind: "outcome-unknown",
      result: buildOutcomeUnknownResult({ reason, action: input.action, pageId: input.pageId }),
      error: reason,
      ok: false,
    };
  }
  if (input.dialogOpen && !input.settled && !input.abortSource) {
    return { kind: "pending-dialog", result: input.result, ok: !input.result.isError };
  }
  if (input.writeDispatched && !input.settled && (input.timedOut || input.abortSource !== undefined)) {
    const reason = L(
      "动作结果未知：写操作已派发但未确认终态（超时或已取消），请先 reobserve 页面状态，切勿盲目重试",
      "Action outcome unknown: write was dispatched without a confirmed terminal state (timed out or cancelled); reobserve page state before retrying",
    );
    return {
      kind: "outcome-unknown",
      result: buildOutcomeUnknownResult({ reason, action: input.action, pageId: input.pageId }),
      error: reason,
      ok: false,
    };
  }
  if (input.settled && input.succeeded && input.timedOut) {
    return { kind: "succeeded-degraded", result: input.result, ok: true };
  }
  return {
    kind: "passthrough",
    result: input.result,
    ok: !input.result.isError,
  };
}

/** 仅用于判断是否为非回滚性的底层执行异常（如上下文销毁/关页/超时）。 */
export function isUnverifiedDispatchError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return /execution context was destroyed|cannot find context|target closed|page.*closed|timed?\s*out|timeout|frame was detached/i.test(
    msg,
  );
}
