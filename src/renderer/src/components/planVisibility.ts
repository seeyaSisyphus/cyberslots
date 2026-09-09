/**
 * planVisibility — 输入框上方「待办」行条的可见性判定（纯函数）。
 * PlanWidget 与 Composer 外层容器共用同一判定，避免出现
 * 「内容已隐藏、边框容器还在」的空壳条。
 */

import type { UnifiedMessage } from '@shared/types';

export type PlanMsg = Extract<UnifiedMessage, { kind: 'plan' }>;

/** 待办状态快照签名（内容 + 状态逐行拼接）：待办条出现任何变化 ——
 *  增删改条目、状态翻转（pending→in_progress→completed）—— 都算真更新。 */
export function planSignature(plan: PlanMsg): string {
  return plan.entries.map((e) => `${e.status}:${e.content}`).join('\n');
}

/** 消息尾扫取最新真实回合号（乐观 user 气泡 turnId=-1 不计）。 */
export function latestTurnId(messages: UnifiedMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = messages[i]!.turnId;
    if (t > 0) return t;
  }
  return 0;
}

/** 关闭记录的完整键 = 清单签名@关闭时的最新回合号（snooze 语义）：
 *  - 同回合内容不变 → 键不变 → 保持隐藏；
 *  - 同回合待办真更新（签名变化）→ 键变 → 重新弹出；
 *  - 新回合起跑（回合号前进）→ 键变 → 重新弹出 —— 引擎在后续回合
 *    不再推 plan 更新时（真实数据常见形态），行条也能随新一轮工作复活，
 *    而不是被旧签名永久压制。 */
export function planDismissKey(plan: PlanMsg, currentTurnId: number): string {
  return `${planSignature(plan)}@${currentTurnId}`;
}

/**
 * 返回当前应展示的待办 plan；不应展示时返回 null。规则：
 * - 无 plan / 空清单 → 隐藏。
 * - 全部完成且回合已结束（非运行态）→ 隐藏。
 * - 全部完成的「旧回合」清单（已有更大 turnId 的消息）→ 新回合起跑后也不再
 *   复活；待办真更新时会以新 turnId 生成最新 plan，自然重新出现。
 * - 手动关闭（dismissed === 关闭键：签名@回合）→ 同回合保持隐藏，直至
 *   待办出现任何变化（增删改条目 / 状态翻转）或新回合起跑后重新弹出。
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
  if (dismissed === planDismissKey(plan, currentTurnId)) return null;
  return plan;
}
