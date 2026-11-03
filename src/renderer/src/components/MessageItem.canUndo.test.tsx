// @vitest-environment jsdom
//
// 「回退到此处」入口的**可点性**契约（AGENTS.md「可点元素的『可点性』与
// 『点击目标』同源」）。
//
// 事故实证（2026-10-01）：`canUndo` 只看 readOnly/archived/busy/undoing/
// sentAsGoal/isRaceRole，**不看 turnId** —— 于是「投递期中止、从未落库」的
// 乐观气泡（turnId:-1）照样显示回退入口，用户点了必然撞上
// `未找到该提问`（主进程库里根本没有该 id）。
//
// 本文件钉死判据本身（纯函数，无需挂载组件）：
//  - turnId < 0（本地构造、未落库）→ 不可点，reason='notPersisted'；
//  - dispatching（主进程来源投递在途）计入 busy —— 此前只有 MessageItem 的
//    PlanCard 等少数站点含它，仓内判据分叉，这里收敛为单一真源。

import { describe, expect, it } from 'vitest';

import { canUndoMessage } from '../components/MessageItem';
import { resolveUndoEnabled } from '../components/stream/leaves/UserBubble';

const base = {
  readOnly: false,
  archived: false,
  busy: false,
  undoing: false,
  sentAsGoal: false,
  isRaceRole: false,
  turnId: 1,
};

describe('canUndoMessage（可点性单一真源）', () => {
  it('已落库的普通提问：可回退', () => {
    expect(canUndoMessage(base)).toEqual({ enabled: true });
  });

  it('turnId < 0（本地乐观气泡，从未落库）：不可点，reason=notPersisted', () => {
    // turnId=-1 是回合号哨兵，不等于未落库：乐观气泡与「已落库但回合未开始」
    // 都是 -1。这里只负责标出待裁决项，存在性裁决见 resolveUndoEnabled。
    expect(canUndoMessage({ ...base, turnId: -1 })).toEqual({ enabled: false, reason: 'notPersisted' });
  });

  it('主进程来源投递在途（dispatching 已计入 busy）：不可点', () => {
    expect(canUndoMessage({ ...base, busy: true })).toEqual({ enabled: false, reason: 'busy' });
  });

  it('各否决项优先序稳定（undoing 先于 busy、goal 先于 raceRole）', () => {
    expect(canUndoMessage({ ...base, readOnly: true, archived: true })).toEqual({ enabled: false, reason: 'readOnly' });
    expect(canUndoMessage({ ...base, archived: true, undoing: true })).toEqual({ enabled: false, reason: 'archived' });
    expect(canUndoMessage({ ...base, undoing: true, busy: true })).toEqual({ enabled: false, reason: 'undoing' });
    expect(canUndoMessage({ ...base, sentAsGoal: true, isRaceRole: true })).toEqual({ enabled: false, reason: 'goal' });
    expect(canUndoMessage({ ...base, isRaceRole: true })).toEqual({ enabled: false, reason: 'raceRole' });
  });
});

describe('resolveUndoEnabled（notPersisted 的存在性裁决）', () => {
  // 2026-11-03 实拍现场（omp 会话）：三条「继续处理中断的任务」气泡在权威消息库
  // 里确实存在，但 turnId 恒为 -1（回合从未开始），旧判据把它们当成「未落库」，
  // 回退入口整块不渲染。裁决规则：只有 notPersisted 可以被存在性推翻。
  it('已落库但没拿到回合号（turnId=-1 且库中存在）：放行回退', () => {
    const gate = canUndoMessage({ ...base, turnId: -1 });
    expect(gate.reason).toBe('notPersisted');
    expect(resolveUndoEnabled(gate, true)).toBe(true);
  });

  it('真正的乐观气泡（库中无此 id）：维持不可点', () => {
    const gate = canUndoMessage({ ...base, turnId: -1 });
    expect(resolveUndoEnabled(gate, false)).toBe(false);
  });

  it('存在性未回/查询失败（undefined）：按不可点，不放出必失败的入口', () => {
    const gate = canUndoMessage({ ...base, turnId: -1 });
    expect(resolveUndoEnabled(gate, undefined)).toBe(false);
  });

  it('其余拒因永不被存在性推翻（busy/archived/readOnly/undoing/goal/raceRole）', () => {
    // 反例锚点：若实现写成「!gate.enabled && persistedInStore」这类整体放行，
    // 下面每一条都会变 true —— 即「已归档/进行中也能点回退、点了必抛错」。
    const blocked = [
      { ...base, turnId: -1, busy: true },
      { ...base, turnId: -1, archived: true },
      { ...base, turnId: -1, readOnly: true },
      { ...base, turnId: -1, undoing: true },
      { ...base, turnId: -1, sentAsGoal: true },
      { ...base, turnId: -1, isRaceRole: true },
    ];
    for (const opts of blocked) {
      const gate = canUndoMessage(opts);
      expect(gate.enabled).toBe(false);
      expect(gate.reason).not.toBe('notPersisted');
      expect(resolveUndoEnabled(gate, true)).toBe(false);
      expect(resolveUndoEnabled(gate, false)).toBe(false);
    }
  });

  it('门禁本就放行时不受存在性影响', () => {
    const gate = canUndoMessage(base);
    expect(resolveUndoEnabled(gate, undefined)).toBe(true);
    expect(resolveUndoEnabled(gate, false)).toBe(true);
  });
});
