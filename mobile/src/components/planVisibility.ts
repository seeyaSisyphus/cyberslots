/**
 * planVisibility — 手机端输入框上方「待办」行条的可见性判定（纯函数）。
 * 与桌面端 planVisibility.ts 逻辑 100% 同构，纯函数无副作用。
 */

import type { RemoteMessage } from '../rpc/protocol';

export type RemotePlanMsg = Extract<RemoteMessage, { kind: 'plan' }>;

/** 待办状态快照签名（内容 + 状态逐行拼接）：待办条出现任何变化 ——
 *  增删改条目、状态翻转（pending→in_progress→completed）—— 都算真更新。 */
export function planSignature(plan: RemotePlanMsg): string {
  return plan.entries.map((e) => `${e.status}:${e.content}`).join('\n');
}

/** 消息尾扫取最新真实回合号（乐观 user 气泡 turnId=-1 不计）。 */
export function latestTurnId(messages: RemoteMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const t = messages[i]!.turnId;
    if (t > 0) return t;
  }
  return 0;
}

/** 关闭记录的完整键 = 清单签名@关闭时的最新回合号（snooze 语义，同桌面端）：
 *  - 同回合内容不变 → 键不变 → 保持隐藏；
 *  - 同回合待办真更新（签名变化）→ 键变 → 重新弹出；
 *  - 新回合起跑（回合号前进）→ 键变 → 重新弹出 —— 引擎在后续回合
 *    不再推 plan 更新时，行条也能随新一轮工作复活。 */
export function planDismissKey(plan: RemotePlanMsg, currentTurnId: number): string {
  return `${planSignature(plan)}@${currentTurnId}`;
}

/**
 * 返回当前应展示的待办 plan；不应展示时返回 null。规则（同桌面口径）：
 * - 无 plan / 空清单 → 隐藏。
 * - 全部完成且回合已结束（非运行态）→ 隐藏。
 * - 全部完成的「旧回合」清单（已有更大 turnId 的消息）→ 新回合起跑后也不再
 *   复活；待办真更新时会以新 turnId 生成最新 plan，自然重新出现。
 * - 手动关闭（dismissed === 关闭键：签名@回合）→ 同回合保持隐藏，直至
 *   待办出现任何变化（增删改条目 / 状态翻转）或新回合起跑后重新弹出。
 */
export function resolveVisiblePlan(
  messages: RemoteMessage[],
  running: boolean,
  dismissed: string | undefined,
): RemotePlanMsg | null {
  let plan: RemotePlanMsg | undefined;
  let currentTurnId = 0;
  // 尾扫一次同时取「最后一条 plan」与「最新真实回合号」（乐观 user 气泡 turnId=-1 不计）。
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (currentTurnId === 0 && m.turnId > 0) currentTurnId = m.turnId;
    if (!plan && m.kind === 'plan') plan = m as RemotePlanMsg;
    if (plan && currentTurnId > 0) break;
  }
  if (!plan || plan.entries.length === 0) return null;
  const done = plan.entries.filter((e) => e.status === 'completed').length;
  if (done === plan.entries.length && (!running || plan.turnId < currentTurnId)) return null;
  if (dismissed === planDismissKey(plan, currentTurnId)) return null;
  return plan;
}
