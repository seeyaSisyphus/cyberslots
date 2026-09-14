/**
 * planVisibility 单测（共享真源 src/shared/planVisibility.ts，双端合并）：输入框上方待办条的可见性规则 ——
 * 旧回合的已完成清单不得在新回合起跑后复活（手动关闭语义之外的另一复活口）。
 */

import { describe, expect, it } from 'vitest';

import { latestTurnId, planDismissKey, planSignature, resolveVisiblePlan, type PlanEntryLike } from './planVisibility';

/** 夹具：桌面 UnifiedMessage 与手机端 RemoteMessage 的共有字段子集。 */
interface TurnMsg {
  kind: string;
  turnId: number;
}
interface PlanMsg extends TurnMsg {
  kind: 'plan';
  id: string;
  entries: PlanEntryLike[];
  createdAt: number;
  sessionLevel?: boolean;
}
interface UserMsg extends TurnMsg {
  kind: 'user';
  id: string;
  text: string;
  createdAt: number;
}
type Msg = PlanMsg | UserMsg;

let seq = 0;
function userMsg(turnId: number): Msg {
  seq += 1;
  return { kind: 'user', id: `u${seq}`, turnId, text: 'q', createdAt: seq };
}

function planMsg(turnId: number, entries: PlanMsg['entries']): Msg {
  seq += 1;
  return { kind: 'plan', id: `p${seq}`, turnId, entries, createdAt: seq };
}

const done7: PlanMsg['entries'] = [
  { content: '任务一', status: 'completed' },
  { content: '任务二', status: 'completed' },
];
const todo2: PlanMsg['entries'] = [
  { content: '任务一', status: 'completed' },
  { content: '任务二', status: 'pending' },
];

describe('resolveVisiblePlan（双端合并）', () => {
  it('无 plan / 空清单 → 隐藏', () => {
    expect(resolveVisiblePlan([userMsg(1)], false, undefined)).toBeNull();
    expect(resolveVisiblePlan([userMsg(1), planMsg(1, [])], true, undefined)).toBeNull();
  });

  it('未完成清单正常显示', () => {
    const msgs = [userMsg(1), planMsg(1, todo2)];
    expect(resolveVisiblePlan(msgs, true, undefined)).not.toBeNull();
    expect(resolveVisiblePlan(msgs, false, undefined)).not.toBeNull();
  });

  it('全部完成 + 回合结束 → 隐藏；同回合运行中 → 仍显示', () => {
    const msgs = [userMsg(1), planMsg(1, done7)];
    expect(resolveVisiblePlan(msgs, false, undefined)).toBeNull();
    expect(resolveVisiblePlan(msgs, true, undefined)).not.toBeNull();
  });

  it('旧回合的已完成清单：新回合起跑后不再复活', () => {
    const msgs = [userMsg(1), planMsg(1, done7), userMsg(2)];
    expect(resolveVisiblePlan(msgs, true, undefined)).toBeNull();
  });

  it('旧回合清单在新回合真更新（新 turnId 的 plan）→ 重新出现', () => {
    const msgs = [userMsg(1), planMsg(1, done7), userMsg(2), planMsg(2, todo2)];
    const visible = resolveVisiblePlan(msgs, true, undefined);
    expect(visible?.turnId).toBe(2);
  });

  it('旧回合未完成清单：保持现状不误伤（运行/空闲均显示）', () => {
    const msgs = [userMsg(1), planMsg(1, todo2), userMsg(2)];
    expect(resolveVisiblePlan(msgs, true, undefined)).not.toBeNull();
    expect(resolveVisiblePlan(msgs, false, undefined)).not.toBeNull();
  });

  it('手动关闭：关闭键 = 签名@关闭时回合号，同回合内容不变保持隐藏，待办任何变化后恢复显示', () => {
    const msgs = [userMsg(1), planMsg(1, todo2)];
    const key = planDismissKey(msgs[1] as PlanMsg, 1);
    expect(key).toBe(`${planSignature(msgs[1] as PlanMsg)}@1`);
    expect(resolveVisiblePlan(msgs, true, key)).toBeNull();
    // 裸签名（历史遗留键）不匹配完整键 → 不隐藏，杜绝旧数据误伤
    expect(resolveVisiblePlan(msgs, true, planSignature(msgs[1] as PlanMsg))).not.toBeNull();
    // 状态翻转（待办 → 进行中）也算更新 —— 签名变化，恢复显示。
    const flipped = [userMsg(1), planMsg(1, todo2.map((e) => ({ ...e, status: 'in_progress' as const })))];
    expect(resolveVisiblePlan(flipped, true, key)).not.toBeNull();
    // 内容真更新（增删改条目）→ 恢复显示。
    const updated = [userMsg(1), planMsg(1, [...todo2, { content: '任务三', status: 'pending' as const }])];
    expect(resolveVisiblePlan(updated, true, key)).not.toBeNull();
    // 状态与内容均无变化（仅顺序相同的重发）→ 仍隐藏。
    expect(resolveVisiblePlan(msgs, true, key)).toBeNull();
  });

  it('手动关闭 snooze：新回合起跑（引擎不再推 plan 更新）→ 行条随新一轮工作复活', () => {
    const msgs = [userMsg(1), planMsg(1, todo2)];
    const key = planDismissKey(msgs[1] as PlanMsg, 1);
    expect(resolveVisiblePlan(msgs, true, key)).toBeNull();
    // 新回合用户消息到达，引擎未重推 plan（真实数据常见形态）→ 回合号前进 → 键变 → 复活
    const nextTurn = [...msgs, userMsg(2)];
    expect(resolveVisiblePlan(nextTurn, true, key)).not.toBeNull();
    // 复活后未完成清单在新回合继续展示（不误伤）
    expect(resolveVisiblePlan(nextTurn, false, key)).not.toBeNull();
  });
});


describe('latestTurnId（迁移补充）', () => {
  it('空数组 → 0', () => {
    expect(latestTurnId([])).toBe(0);
  });

  it('全为 ≤0（乐观气泡 -1 / sessionLevel 0）→ 0', () => {
    expect(latestTurnId([{ turnId: -1 }, { turnId: 0 }])).toBe(0);
  });

  it('尾扫取最新正回合号（尾部 -1 / 0 不覆盖）', () => {
    expect(latestTurnId([{ turnId: 3 }, { turnId: 7 }, { turnId: -1 }, { turnId: 0 }])).toBe(7);
  });

  it('超大回合号不溢出', () => {
    expect(latestTurnId([{ turnId: Number.MAX_SAFE_INTEGER }])).toBe(Number.MAX_SAFE_INTEGER);
  });
});

describe('planSignature / planDismissKey（迁移补充）', () => {
  it('空条目 → 空签名；关闭键 = 签名@回合号', () => {
    expect(planSignature({ entries: [] })).toBe('');
    expect(planDismissKey({ entries: [] }, 0)).toBe('@0');
    expect(planDismissKey({ entries: [] }, -1)).toBe('@-1');
  });

  it('单条目逐字节签名 status:content', () => {
    expect(planSignature({ entries: [{ content: '任务一', status: 'pending' }] })).toBe('pending:任务一');
  });

  it('状态翻转 / 条目增删 → 签名变化；顺序敏感（钉死现状，不排序）', () => {
    const base = { entries: [{ content: '一', status: 'pending' }, { content: '二', status: 'completed' }] };
    const flip = { entries: [{ content: '一', status: 'in_progress' }, { content: '二', status: 'completed' }] };
    const grow = { entries: [...base.entries, { content: '三', status: 'pending' }] };
    const order = { entries: [...base.entries].reverse() };
    expect(planSignature(flip)).not.toBe(planSignature(base));
    expect(planSignature(grow)).not.toBe(planSignature(base));
    expect(planSignature(order)).toBe('completed:二\npending:一');
  });

  it('脏数据：content 含换行/冒号按现状拼接（不转义）', () => {
    expect(planSignature({ entries: [{ content: 'a\nb:c', status: 'pending' }] })).toBe('pending:a\nb:c');
  });

  it('超大清单（2000 条）确定性输出', () => {
    const entries = Array.from({ length: 2000 }, (_, i) => ({ content: `任务${i}`, status: i % 2 ? 'completed' : 'pending' }));
    const a = planSignature({ entries });
    const b = planSignature({ entries: entries.map((e) => ({ ...e })) });
    expect(a).toBe(b);
    expect(a.split('\n')).toHaveLength(2000);
  });
});

describe('resolveVisiblePlan 边界（迁移补充）', () => {
  it('空消息数组 → 隐藏', () => {
    expect(resolveVisiblePlan([], true, undefined)).toBeNull();
  });

  it('sessionLevel plan（turnId=0、全部完成）运行中显示、空闲时隐藏（钉死现状）', () => {
    const msgs: Msg[] = [{ kind: 'plan', id: 'p0', turnId: 0, entries: done7, createdAt: 1, sessionLevel: true }];
    expect(resolveVisiblePlan(msgs, true, undefined)).not.toBeNull();
    expect(resolveVisiblePlan(msgs, false, undefined)).toBeNull();
  });

  it('返回消息数组里的那条 plan（引用一致）', () => {
    const msg = planMsg(1, todo2);
    expect(resolveVisiblePlan([userMsg(1), msg], true, undefined)).toBe(msg);
  });

  it('同回合多张 plan：尾扫取最后一条', () => {
    const first = planMsg(1, todo2);
    const second = planMsg(1, [{ content: '最新', status: 'pending' }]);
    expect(resolveVisiblePlan([userMsg(1), first, second], true, undefined)).toBe(second);
  });

  it('脏数据：plan.entries 缺失 → 抛 TypeError（与迁移前一致）', () => {
    const dirty = { kind: 'plan', id: 'p', turnId: 1, createdAt: 1 } as unknown as Msg;
    expect(() => resolveVisiblePlan([dirty], false, undefined)).toThrow(TypeError);
  });

  it('超大消息流（5000 条 + 尾部新回合 plan）尾扫不误判', () => {
    const msgs: Msg[] = Array.from(
      { length: 5000 },
      (_, i) => ({ kind: 'text', id: `t${i}`, turnId: 1, text: 'x', createdAt: i }) as unknown as Msg,
    );
    msgs.push({ kind: 'user', id: 'u2', turnId: 2, text: 'q', createdAt: 6000 });
    msgs.push(planMsg(2, todo2));
    expect(resolveVisiblePlan(msgs, true, undefined)?.turnId).toBe(2);
  });
});
