/**
 * planVisibility — 输入框上方「待办」行条的可见性判定（纯函数）。
 * PlanWidget 与 Composer 外层容器共用同一判定，避免出现
 * 「内容已隐藏、边框容器还在」的空壳条。
 */

import type { UnifiedMessage } from '@shared/types';

export type PlanMsg = Extract<UnifiedMessage, { kind: 'plan' }>;

/** 待办条目内容签名（不含状态）：状态翻转（进行中→待办、回合收尾重置）
 *  不算模型真的更新了清单，只有增删改条目内容才变。 */
export function planSignature(plan: PlanMsg): string {
  return plan.entries.map((e) => e.content).join('\n');
}

/**
 * 返回当前应展示的待办 plan；不应展示时返回 null。规则：
 * - 无 plan / 空清单 → 隐藏。
 * - 全部完成且回合已结束（非运行态）→ 隐藏。
 * - 全部完成的「旧回合」清单（已有更大 turnId 的消息）→ 新回合起跑后也不再
 *   复活；待办真更新时会以新 turnId 生成最新 plan，自然重新出现。
 * - 手动关闭（dismissed === 内容签名）→ 跨回合保持隐藏，直至条目内容真更新。
 */
export function resolveVisiblePlan(
  messages: UnifiedMessage[],
  running: boolean,
  dismissed: string | undefined,
): PlanMsg | null {
  let plan: PlanMsg | undefined;
  let currentTurnId = 0;
  // 尾扫一次同时取「最后一条 plan」与「最新真实回合号」（乐观 user 气泡 turnId=-1 不计）。
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (currentTurnId === 0 && m.turnId > 0) currentTurnId = m.turnId;
    if (!plan && m.kind === 'plan') plan = m as PlanMsg;
    if (plan && currentTurnId > 0) break;
  }
  if (!plan || plan.entries.length === 0) return null;
  const done = plan.entries.filter((e) => e.status === 'completed').length;
  if (done === plan.entries.length && (!running || plan.turnId < currentTurnId)) return null;
  if (dismissed === planSignature(plan)) return null;
  return plan;
}
