/**
 * planVisibility — 手机端输入框上方「待办」行条的可见性判定（纯函数）。
 * 与桌面端 planVisibility.ts 逻辑 100% 同构，纯函数无副作用。
 */

import type { RemoteMessage } from '../rpc/protocol';

export type RemotePlanMsg = Extract<RemoteMessage, { kind: 'plan' }>;

/** 待办状态快照签名（内容 + 状态逐行拼接）：待办条出现任何变化 ——
 *  增删改条目、状态翻转（pending→in_progress→completed）—— 都算真更新，
 *  关闭后一旦有变化即重新弹出。 */
export function planSignature(plan: RemotePlanMsg): string {
  return plan.entries.map((e) => `${e.status}:${e.content}`).join('\n');
}

/**
 * 返回当前应展示的待办 plan；不应展示时返回 null。规则（同桌面口径）：
 * - 无 plan / 空清单 → 隐藏。
 * - 全部完成且回合已结束（非运行态）→ 隐藏。
 * - 全部完成的「旧回合」清单（已有更大 turnId 的消息）→ 新回合起跑后也不再
 *   复活；待办真更新时会以新 turnId 生成最新 plan，自然重新出现。
 * - 手动关闭（dismissed === 状态快照签名）→ 跨回合保持隐藏，直至待办出现
 *   任何变化（增删改条目 / 状态翻转）后重新弹出。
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
  if (dismissed === planSignature(plan)) return null;
  return plan;
}
