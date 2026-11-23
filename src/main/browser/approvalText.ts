/**
 * 审批未通过出口文案（S3-WA，spec §5.4「断连结算文案」）。
 *
 * broker 只负责 resolve(false)（`rejectSession` 是既有 API，C-1 不改）；断连与
 * 用户拒绝的区分留在出口侧按「当前连接是否仍活着」判定：断连给可重试文案且
 * **不含**「用户拒绝」，避免把连接故障误报成用户决定。
 */

export const APPROVAL_DISCONNECTED_TEXT =
  "浏览器连接已断开，审批未作答（可重试）";
export const APPROVAL_DENIED_TEXT = "用户拒绝或审批超时";
export const INSPECT_ORIGIN_CHANGED_TEXT =
  "审批后页面或源站已变化，未读取数据；请重新核对后再试";

export interface ApprovalDenial {
  error: string;
  /** 工具回执正文（断连时附固定原因，便于 agent 判断可重试）。 */
  text: string;
}

export function approvalDenial(
  summary: string,
  connected: boolean,
  hint?: string,
): ApprovalDenial {
  if (connected) {
    return {
      error: APPROVAL_DENIED_TEXT,
      text: hint ? `动作被拒绝：${summary}（${hint}）` : `动作被拒绝：${summary}`,
    };
  }
  return {
    error: APPROVAL_DISCONNECTED_TEXT,
    text: `动作被拒绝：${summary}（${APPROVAL_DISCONNECTED_TEXT}）`,
  };
}
