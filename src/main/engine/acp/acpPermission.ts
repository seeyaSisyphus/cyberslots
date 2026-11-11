/**
 * acpPermission — ACP 审批请求的**决策骨架**（基座共享，零状态）。
 *
 * 两家的判定顺序与守卫完全同形（回合外取消 → 自动放行 → 无选项取消 → 弹卡），
 * 差异只在「自动放行的取值口径」与「应答如何编码」。这里只做纯决策，不做
 * emit / audit / 挂起 / 编码 —— 这些仍由适配器持有（antigravity 用 Promise 回执、
 * qoder 用 JSON-RPC respond，requestId 口径也不同）。
 */

import type { PermissionOptionView } from '@shared/types';

export type AcpPermissionDecision =
  /** 没有承载它的回合、没有可选项、或自动放行找不到可用选项。 */
  | { action: 'cancel'; reason: 'outside-turn' | 'no-options' | 'auto-no-allow' }
  /** 无人值守 / yolo：直接选一个选项（allow* 优先）。 */
  | { action: 'auto'; optionId: string; picked: 'allow' | 'first' }
  /** 挂起等用户作答。 */
  | {
      action: 'ask';
      requestId: string;
      options: PermissionOptionView[];
      title: string;
      body?: string;
      planText?: string;
      toolCallId?: string;
    };

export interface AcpPermissionInput {
  /** 调用方决定：antigravity 优先 toolCallId，qoder 用 JSON-RPC id。 */
  requestId: string;
  options: PermissionOptionView[];
  title: string;
  body?: string;
  /** 计划文本（只在 ask 分支回传，供调用方决定 planReview）。 */
  planText?: string;
  /** 工具卡 id（qoder 的 requestId 是 JSON-RPC id，需要单独带 toolCallId）。 */
  toolCallId?: string;
  turnActive: boolean;
  /** 是否进入自动放行（antigravity: unattended||yolo；qoder: unattended）。 */
  autoApprove: boolean;
}

/** 纯判定：顺序与两家既有实现逐条对齐，不做任何副作用。 */
export function planAcpPermission(input: AcpPermissionInput): AcpPermissionDecision {
  if (!input.turnActive) return { action: 'cancel', reason: 'outside-turn' };

  if (input.autoApprove) {
    // 两家既有口径一致：优先 allow*，没有则退到第一个选项；空列表才取消。
    const picked = input.options.find((option) => option.kind.startsWith('allow')) ?? input.options[0];
    if (picked) return { action: 'auto', optionId: picked.optionId, picked: picked.kind.startsWith('allow') ? 'allow' : 'first' };
    return { action: 'cancel', reason: 'auto-no-allow' };
  }

  if (input.options.length === 0) return { action: 'cancel', reason: 'no-options' };

  return {
    action: 'ask',
    requestId: input.requestId,
    options: input.options,
    title: input.title,
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(input.planText !== undefined ? { planText: input.planText } : {}),
    ...(input.toolCallId !== undefined ? { toolCallId: input.toolCallId } : {}),
  };
}
