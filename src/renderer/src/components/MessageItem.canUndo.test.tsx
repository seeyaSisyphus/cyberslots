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
    // 这正是幽灵气泡的形态：主进程落库的用户消息必被 turn.started 回填真实
    // 回合号，恒为 -1 ⟹ 库中必无此 id ⟹ 回退必失败。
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
