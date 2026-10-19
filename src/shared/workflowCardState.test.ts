import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  clearWorkflowCardState,
  getWorkflowCardState,
  isWorkflowAgentOpen,
  isWorkflowHeaderExpanded,
  isWorkflowPhaseOpen,
  isWorkflowPhaseVisible,
  setWorkflowAgentOpen,
  setWorkflowCardOpen,
  setWorkflowPhaseCollapsed,
  subscribeWorkflowCardState,
  toggleWorkflowCardHeader,
  toggleWorkflowPhase,
  workflowCardKey,
} from './workflowCardState';

afterEach(() => clearWorkflowCardState());

describe('workflow card expansion state', () => {
  it('uses stable identities, preserves user choices when a later phase/agent appears, and defaults new keys', () => {
    const key = workflowCardKey('session-a', 'message-a');
    const sameMessageOtherSession = workflowCardKey('session-b', 'message-a');
    expect(key).not.toBe(sameMessageOtherSession);

    setWorkflowCardOpen(key, false);
    setWorkflowPhaseCollapsed(key, 'Review', true);
    setWorkflowAgentOpen(key, 'agent-17', true);

    expect(getWorkflowCardState(key).open).toBe(false);
    expect(isWorkflowPhaseOpen(key, 'Review')).toBe(false);
    expect(isWorkflowAgentOpen(key, 'agent-17')).toBe(true);
    expect(isWorkflowPhaseOpen(key, 'Build')).toBe(true);
    expect(isWorkflowAgentOpen(key, 'agent-18')).toBe(false);
    expect(getWorkflowCardState(sameMessageOtherSession).open).toBe(true);

    setWorkflowPhaseCollapsed(key, 'Build', true);
    setWorkflowAgentOpen(key, 'agent-18', true);
    expect(isWorkflowPhaseOpen(key, 'Review')).toBe(false);
    expect(isWorkflowPhaseOpen(key, 'Build')).toBe(false);
    expect(isWorkflowAgentOpen(key, 'agent-17')).toBe(true);
    expect(isWorkflowAgentOpen(key, 'agent-18')).toBe(true);
  });

  it('notifies only that card, keeps snapshot identity until change, and releases listeners on unsubscribe', () => {
    const keyA = workflowCardKey('session', 'a');
    const keyB = workflowCardKey('session', 'b');
    const onA = vi.fn();
    const onB = vi.fn();
    const snapshot = getWorkflowCardState(keyA);
    const unsubscribe = subscribeWorkflowCardState(keyA, onA);
    subscribeWorkflowCardState(keyB, onB);

    expect(getWorkflowCardState(keyA)).toBe(snapshot);
    setWorkflowCardOpen(keyA, true);
    expect(onA).not.toHaveBeenCalled();
    setWorkflowCardOpen(keyA, false);
    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).not.toHaveBeenCalled();
    expect(getWorkflowCardState(keyA)).not.toBe(snapshot);

    unsubscribe();
    setWorkflowPhaseCollapsed(keyA, 'Review', true);
    expect(onA).toHaveBeenCalledTimes(1);
    expect(onB).not.toHaveBeenCalled();
  });

  it('evicts the least recently touched card past the cap and restores defaults for the evicted key', () => {
    setWorkflowCardOpen(workflowCardKey('session', 'first'), false);
    for (let i = 0; i < 500; i++) setWorkflowCardOpen(workflowCardKey('session', `filler-${i}`), false);
    expect(getWorkflowCardState(workflowCardKey('session', 'first')).open).toBe(true);
    expect(getWorkflowCardState(workflowCardKey('session', 'filler-499')).open).toBe(false);
    expect(isWorkflowPhaseOpen(workflowCardKey('session', 'first'), 'new phase')).toBe(true);
  });
});

describe('workflow phase 可见性与点击语义（双端唯一实现）', () => {
  it('可见性同时受卡级折叠与阶段折叠约束，而「阶段自身偏好」只受后者约束', () => {
    // 两个谓词必须分开：阶段摘要行恒可见，故「偏好」与「此刻看得见什么」是两件事。
    const key = workflowCardKey('session', 'msg');
    expect(isWorkflowPhaseVisible(key, 'Build')).toBe(true);

    setWorkflowPhaseCollapsed(key, 'Build', true);
    expect(isWorkflowPhaseOpen(key, 'Build')).toBe(false);
    expect(isWorkflowPhaseVisible(key, 'Build')).toBe(false);

    // 卡级折叠：偏好未变，但可见性一律为假（箭头/aria 要反映这个）。
    setWorkflowCardOpen(key, false);
    expect(isWorkflowPhaseVisible(key, 'Build')).toBe(false);
    expect(isWorkflowPhaseVisible(key, 'Review')).toBe(false);
    expect(isWorkflowPhaseOpen(key, 'Review')).toBe(true);
  });

  it('★ 卡折叠时点阶段：一次点击同时开卡并展开该阶段（根除「要点两下」）', () => {
    // 复现用户报障的确切组合：阶段此前被收起过，随后整卡被折叠。
    // 旧实现（`open ? 翻转 : 开卡`）只开卡、不碰阶段偏好 ⇒ 第一下点完仍是收起态，必须再点一下。
    const key = workflowCardKey('session', 'msg');
    setWorkflowPhaseCollapsed(key, 'Implement', true);
    setWorkflowCardOpen(key, false);

    toggleWorkflowPhase(key, 'Implement');

    expect(getWorkflowCardState(key).open, '第一击必须开卡').toBe(true);
    expect(isWorkflowPhaseVisible(key, 'Implement'), '第一击必须让该阶段可见').toBe(true);
  });

  it('卡折叠时点一个本就展开的阶段：只开卡，不反向收起它', () => {
    // 「一次点击兑现一个意图」的方向恒为「展开」—— 用户在折叠卡上点阶段是想看内容，
    // 不能因为该阶段偏好恰好是展开就把它收起来（那是第二击才该发生的事）。
    const key = workflowCardKey('session', 'msg');
    setWorkflowCardOpen(key, false);

    toggleWorkflowPhase(key, 'Review');

    expect(getWorkflowCardState(key).open).toBe(true);
    expect(isWorkflowPhaseVisible(key, 'Review')).toBe(true);
  });

  it('卡已展开时保持纯翻转，且不影响同卡其他阶段', () => {
    const key = workflowCardKey('session', 'msg');
    expect(isWorkflowPhaseOpen(key, 'Review')).toBe(true);

    toggleWorkflowPhase(key, 'Review');
    expect(isWorkflowPhaseOpen(key, 'Review'), '第一击收起').toBe(false);
    expect(getWorkflowCardState(key).open, '卡级开合不得被阶段点击改动').toBe(true);

    toggleWorkflowPhase(key, 'Review');
    expect(isWorkflowPhaseOpen(key, 'Review'), '第二击展开').toBe(true);
    expect(isWorkflowPhaseOpen(key, 'Build'), '同卡其他阶段不受影响').toBe(true);
  });

  it('只通知本卡，且未变更时不通知', () => {
    const key = workflowCardKey('session', 'msg');
    const other = workflowCardKey('session', 'other');
    const onKey = vi.fn();
    const onOther = vi.fn();
    subscribeWorkflowCardState(key, onKey);
    subscribeWorkflowCardState(other, onOther);

    toggleWorkflowPhase(key, 'Review');
    expect(onKey, '卡级开合变更必须通知').toHaveBeenCalledTimes(1);
    expect(onOther).not.toHaveBeenCalled();

    // 卡折叠 + 该阶段已收起 ⇒ 目标态与现状全等，不得空通知（避免无谓重渲染）。
    setWorkflowPhaseCollapsed(key, 'Fix', true);
    setWorkflowCardOpen(key, false);
    onKey.mockClear();
    toggleWorkflowPhase(key, 'Fix');
    expect(getWorkflowCardState(key).open).toBe(true);
    expect(onKey, '状态确有变更必须通知').toHaveBeenCalledTimes(1);
  });
});

describe('卡头点击的唯一迁移（reason / card / none）', () => {
  it('★ reason：只翻 reasonOpen，不动卡级 open，且通知本卡', () => {
    // 能红点：把 reason 分支写成 setWorkflowCardOpen → open 变 false（断言红）；
    // 不 notify → listener 次数断言红。
    const key = workflowCardKey('session', 'msg');
    const listener = vi.fn();
    subscribeWorkflowCardState(key, listener);

    const before = getWorkflowCardState(key);
    expect(before.open, '默认展开').toBe(true);
    expect(before.reasonOpen, '失败原因默认收起').toBe(false);

    toggleWorkflowCardHeader(key, 'reason');
    const afterFirst = getWorkflowCardState(key);
    expect(afterFirst.reasonOpen).toBe(true);
    expect(afterFirst.open, '原因展开不得连带收起 step 列表').toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);

    toggleWorkflowCardHeader(key, 'reason');
    expect(getWorkflowCardState(key).reasonOpen).toBe(false);
    expect(getWorkflowCardState(key).open).toBe(true);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it('★ card：只翻卡级 open，不动 reasonOpen', () => {
    // 能红点：走 reason 分支 → open 不变（断言红）；顺手清 reasonOpen → 第二段断言红。
    const key = workflowCardKey('session', 'msg');
    toggleWorkflowCardHeader(key, 'reason');
    expect(getWorkflowCardState(key).reasonOpen).toBe(true);

    toggleWorkflowCardHeader(key, 'card');
    expect(getWorkflowCardState(key).open).toBe(false);
    expect(getWorkflowCardState(key).reasonOpen, '翻列表不得改动原因展开偏好').toBe(true);

    toggleWorkflowCardHeader(key, 'card');
    expect(getWorkflowCardState(key).open).toBe(true);
    expect(getWorkflowCardState(key).reasonOpen).toBe(true);
  });

  it('★ none：不写、不通知（卡头禁用的兜底语义）', () => {
    // 能红点：未短路 → listener 被调、快照身份被换 → 两条断言都红。
    const key = workflowCardKey('session', 'msg');
    const listener = vi.fn();
    subscribeWorkflowCardState(key, listener);
    const snapshot = getWorkflowCardState(key);

    toggleWorkflowCardHeader(key, 'none');

    expect(listener).not.toHaveBeenCalled();
    expect(getWorkflowCardState(key), '不得写入新快照').toBe(snapshot);
    expect(snapshot.open).toBe(true);
    expect(snapshot.reasonOpen).toBe(false);
  });

  it('isWorkflowHeaderExpanded 返回「此刻真正生效」的展开态', () => {
    // 能红点：实现恒返回 state.open → reason 用例红；'none' 未恒 false → 最后一条红。
    const state = {
      open: false,
      reasonOpen: true,
      phaseCollapsed: {},
      agentOpen: {},
    };
    expect(isWorkflowHeaderExpanded(state, 'reason')).toBe(true);
    expect(isWorkflowHeaderExpanded(state, 'card')).toBe(false);
    expect(isWorkflowHeaderExpanded(state, 'none')).toBe(false);

    // reason 收起时与 card 各自的偏好互不影响。
    expect(isWorkflowHeaderExpanded({ ...state, reasonOpen: false }, 'reason')).toBe(false);
    expect(isWorkflowHeaderExpanded({ ...state, open: true, reasonOpen: false }, 'card')).toBe(true);
  });
});
