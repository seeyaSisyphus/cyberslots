/**
 * 审批未通过出口文案（S3-WA，spec §5.4「断连结算文案」）。
 *
 * broker 只负责 resolve(false)（`rejectSession` 是既有 API，C-1 不改）；断连与
 * 用户拒绝的区分留在出口侧按「当前连接是否仍活着」判定：断连给可重试文案且
 * **不含**「用户拒绝」，避免把连接故障误报成用户决定。
 */

import { L } from "../i18n";
import { effectiveTier, toolDefFromSpec } from "./toolSpec";

export function approvalDisconnectedText(): string {
  return L(
    "浏览器连接已断开，审批未作答（可重试）",
    "Browser disconnected before approval was answered (retryable)",
  );
}

export type ApprovalDenialReason = "denied" | "timeout" | "cancelled" | "unavailable";

export function approvalDeniedText(denialReason?: ApprovalDenialReason): string {
  switch (denialReason) {
    case "unavailable":
      return L(
        "无可用审批通道（未连接 UI 或会话已关闭），已即时拒绝",
        "Approval channel unavailable (no UI attached or session closed); denied immediately",
      );
    case "timeout":
      return L("审批等待超时未作答", "Approval timed out without a response");
    case "cancelled":
      return L(
        "审批已随页面/会话变化或中断取消",
        "Approval cancelled due to page/session change or abort",
      );
    case "denied":
      return L("用户拒绝审批", "User denied approval");
    default:
      return L("用户拒绝或审批超时", "User denied or approval timed out");
  }
}

export function inspectOriginChangedText(): string {
  return L(
    "审批后页面或源站已变化，未读取数据；请重新核对后再试",
    "Page or origin changed after approval; data was not read. Please re-verify and try again",
  );
}

/** 审批后页面或落盘目标身份失配的统一文案（L0 单一真源，供 ToolPipeline 与 browserToolRunner 共用）。 */
export function approvalPageChangedText(
  tool: string,
  args?: Record<string, unknown>,
): string {
  if (tool === "mock_route") {
    return L(
      "审批后页面已变化，未注册 Mock 规则；请重新核对后再试",
      "Page changed after approval; mock route was not registered. Please re-verify and retry",
    );
  }
  const def = toolDefFromSpec(tool);
  if (def && effectiveTier(def, args) === "inspect") {
    return inspectOriginChangedText();
  }
  return L(
    "敏感审批后页面已变化，未执行写入；请重新核对后再试",
    "Page changed after sensitive approval; write was not executed. Please re-verify and retry",
  );
}

export interface ApprovalDenial {
  error: string;
  /** 工具回执正文（断连时附固定原因，便于 agent 判断可重试）。 */
  text: string;
}

export function resolveApprovalDenialAction(
  toolName: string,
  networkBody: boolean,
  sensitive: boolean,
): string {
  if (networkBody) return "readResponseBody";
  if (sensitive) return "fillSensitiveField";
  return toolName;
}

export function approvalDenial(
  summary: string,
  connected: boolean,
  hint?: string,
  denialReason?: ApprovalDenialReason,
): ApprovalDenial {
  if (connected) {
    const errText = approvalDeniedText(denialReason);
    return {
      error: errText,
      text: L(
        hint ? `动作被拒绝：${summary}（${errText}；${hint}）` : `动作被拒绝：${summary}（${errText}）`,
        hint ? `Action denied: ${summary} (${errText}; ${hint})` : `Action denied: ${summary} (${errText})`,
      ),
    };
  }
  const disconnected = approvalDisconnectedText();
  return {
    error: disconnected,
    text: L(
      `动作被拒绝：${summary}（${disconnected}）`,
      `Action denied: ${summary} (${disconnected})`,
    ),
  };
}
