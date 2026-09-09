/**
 * planVisibility 单测：移动端输入框上方待办条的可见性规则（与桌面端同构）
 */

import { describe, expect, it } from 'vitest';
import type { RemoteMessage } from '../rpc/protocol';
import { planDismissKey, planSignature, resolveVisiblePlan, type RemotePlanMsg } from './planVisibility';

let seq = 0;
function userMsg(turnId: number): RemoteMessage {
  seq += 1;
  return { kind: 'user', id: `u${seq}`, turnId, text: 'q', createdAt: seq };
}

function planMsg(turnId: number, entries: RemotePlanMsg['entries']): RemoteMessage {
  seq += 1;
  return { kind: 'plan', id: `p${seq}`, turnId, entries, createdAt: seq };
}

const doneEntries: RemotePlanMsg['entries'] = [
  { content: '任务一', status: 'completed' },
  { content: '任务二', status: 'completed' },
];
const pendingEntries: RemotePlanMsg['entries'] = [
  { content: '任务一', status: 'completed' },
  { content: '任务二', status: 'pending' },
];

describe('mobile resolveVisiblePlan', () => {
  it('无 plan / 空清单 → 隐藏', () => {
    expect(resolveVisiblePlan([userMsg(1)], false, undefined)).toBeNull();
    expect(resolveVisiblePlan([userMsg(1), planMsg(1, [])], true, undefined)).toBeNull();
  });

  it('未完成清单正常显示', () => {
    const msgs = [userMsg(1), planMsg(1, pendingEntries)];
    expect(resolveVisiblePlan(msgs, true, undefined)).not.toBeNull();
    expect(resolveVisiblePlan(msgs, false, undefined)).not.toBeNull();
  });

  it('全部完成 + 回合结束 → 隐藏；同回合运行中 → 仍显示', () => {
    const msgs = [userMsg(1), planMsg(1, doneEntries)];
    expect(resolveVisiblePlan(msgs, false, undefined)).toBeNull();
    expect(resolveVisiblePlan(msgs, true, undefined)).not.toBeNull();
  });

  it('旧回合的已完成清单：新回合起跑后不再复活', () => {
    const msgs = [userMsg(1), planMsg(1, doneEntries), userMsg(2)];
    expect(resolveVisiblePlan(msgs, true, undefined)).toBeNull();
  });

  it('旧回合清单在新回合真更新（新 turnId 的 plan）→ 重新出现', () => {
    const msgs = [userMsg(1), planMsg(1, doneEntries), userMsg(2), planMsg(2, pendingEntries)];
    const visible = resolveVisiblePlan(msgs, true, undefined);
    expect(visible?.turnId).toBe(2);
  });

  it('旧回合未完成清单：保持现状不误伤（运行/空闲均显示）', () => {
    const msgs = [userMsg(1), planMsg(1, pendingEntries), userMsg(2)];
    expect(resolveVisiblePlan(msgs, true, undefined)).not.toBeNull();
    expect(resolveVisiblePlan(msgs, false, undefined)).not.toBeNull();
  });

  it('手动关闭：关闭键 = 签名@关闭时回合号，同回合内容不变保持隐藏，待办任何变化后恢复显示', () => {
    const msgs = [userMsg(1), planMsg(1, pendingEntries)];
    const key = planDismissKey(msgs[1] as RemotePlanMsg, 1);
    expect(key).toBe(`${planSignature(msgs[1] as RemotePlanMsg)}@1`);
    expect(resolveVisiblePlan(msgs, true, key)).toBeNull();
    // 裸签名（历史遗留键）不匹配完整键 → 不隐藏，杜绝旧数据误伤
    expect(resolveVisiblePlan(msgs, true, planSignature(msgs[1] as RemotePlanMsg))).not.toBeNull();
    // 状态翻转（待办 → 进行中）也算更新 —— 签名变化，恢复显示
    const flipped = [userMsg(1), planMsg(1, pendingEntries.map((e) => ({ ...e, status: 'in_progress' as const })))];
    expect(resolveVisiblePlan(flipped, true, key)).not.toBeNull();
    // 内容真更新（增删改条目）→ 恢复显示
    const updated = [userMsg(1), planMsg(1, [...pendingEntries, { content: '任务三', status: 'pending' as const }])];
    expect(resolveVisiblePlan(updated, true, key)).not.toBeNull();
    // 状态与内容均无变化（仅顺序相同的重发）→ 仍隐藏
    expect(resolveVisiblePlan(msgs, true, key)).toBeNull();
  });

  it('手动关闭 snooze：新回合起跑（引擎不再推 plan 更新）→ 行条随新一轮工作复活', () => {
    const msgs = [userMsg(1), planMsg(1, pendingEntries)];
    const key = planDismissKey(msgs[1] as RemotePlanMsg, 1);
    expect(resolveVisiblePlan(msgs, true, key)).toBeNull();
    // 新回合用户消息到达，引擎未重推 plan（真实数据常见形态）→ 回合号前进 → 键变 → 复活
    const nextTurn = [...msgs, userMsg(2)];
    expect(resolveVisiblePlan(nextTurn, true, key)).not.toBeNull();
    // 复活后未完成清单在新回合继续展示（不误伤）
    expect(resolveVisiblePlan(nextTurn, false, key)).not.toBeNull();
  });
});
