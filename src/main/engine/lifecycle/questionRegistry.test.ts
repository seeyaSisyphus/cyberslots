/**
 * QuestionRegistry 的语义硬约束（kimi `f3183b76`：提问卡答了却显示已跳过）。
 *
 * 每条用例对应一条「结构上做不到丢失」的约束，退化实现（收卡不带回答案 /
 * 终态留 pending / 跨代串答案）必须红。
 */
import { describe, expect, it } from 'vitest';

import { QuestionRegistry, type QuestionOptionView } from './questionRegistry';

const OPTIONS: readonly QuestionOptionView[] = [
  { optionId: 'a', name: 'A' },
  { optionId: 'b', name: 'B' },
];

function open(registry: QuestionRegistry, requestId = 'q1', extra: Record<string, unknown> = {}) {
  return registry.open(requestId, { options: OPTIONS, flowId: 'flow-1', turnId: 1, ...extra });
}

describe('QuestionRegistry', () => {
  it('已答问题收卡必须带回答案（answered 结清后 answer 仍在）', () => {
    const registry = new QuestionRegistry();
    open(registry);
    expect(registry.answer('q1', { selected: ['b'] })).toBe(true);
    const settled = registry.settle('q1', 'answered');
    expect(settled).toMatchObject({ status: 'settled', outcome: 'answered' });
    expect(settled?.answer).toEqual({ selected: ['b'] });
    // 快照同样带回答案（生命周期叶子据此补发 permission.resolved 载荷）。
    expect(registry.snapshot()[0]?.answer).toEqual({ selected: ['b'] });
  });

  it('收卡口径不能擦答案：已答卡传 cancelled / skipped 仍归 answered', () => {
    const registry = new QuestionRegistry();
    open(registry);
    registry.answer('q1', { selected: ['a'], custom: '补充说明' });
    // 跨宿主 ended / 对账 / cancelAll 都可能用「取消」口径收一张已答卡。
    expect(registry.settle('q1', 'cancelled')).toMatchObject({
      outcome: 'answered',
      answer: { selected: ['a'], custom: '补充说明' },
    });
    // 已结清卡的重复 settle 幂等：结论与答案都不改。
    expect(registry.settle('q1', 'skipped')).toMatchObject({ outcome: 'answered' });
  });

  it('未答问题在回合终态被结清为 skipped（而不是仍 pending）', () => {
    const registry = new QuestionRegistry();
    open(registry, 'q1');
    open(registry, 'q2', { turnId: 2, flowId: 'flow-2' });
    expect(registry.pendingIds()).toEqual(['q1', 'q2']);
    const swept = registry.settleOpen('turn-end');
    expect(swept.map((s) => s.outcome)).toEqual(['skipped', 'skipped']);
    expect(registry.pendingCount()).toBe(0);
    expect(registry.get('q1')?.status).toBe('settled');
  });

  it('取消 / dispose 出口把未答问题结清为 cancelled，已答的仍带回答案', () => {
    const registry = new QuestionRegistry();
    open(registry, 'q1');
    open(registry, 'q2');
    registry.answer('q1', { selected: ['a'] });
    registry.settleOpen('cancel');
    expect(registry.get('q1')).toMatchObject({ outcome: 'answered', answer: { selected: ['a'] } });
    expect(registry.get('q2')).toMatchObject({ outcome: 'cancelled' });
    expect(registry.get('q2')?.answer).toBeUndefined();
    // 再来一次 dispose：已结清的不重复结算（幂等），返回空集。
    expect(registry.settleOpen('dispose')).toHaveLength(0);
  });

  it('「跳过」= 空 selected 的显式语义：账上仍有答案，结论为 skipped', () => {
    const registry = new QuestionRegistry();
    open(registry);
    expect(registry.answer('q1', { selected: [] })).toBe(true);
    const settled = registry.settle('q1', 'answered');
    expect(settled?.outcome).toBe('skipped');
    expect(settled?.answer).toEqual({ selected: [] });
    // 无答案却硬按 answered 收卡 → 落 skipped，绝不凭空宣称已答。
    const empty = new QuestionRegistry();
    open(empty);
    expect(empty.settle('q1', 'answered')).toMatchObject({ outcome: 'skipped' });
    expect(empty.get('q1')?.answer).toBeUndefined();
  });

  it('重复 answer：pending 内最后写入生效；settled 后拒绝写入（幂等丢弃）', () => {
    const registry = new QuestionRegistry();
    open(registry);
    registry.answer('q1', { selected: ['a'] });
    registry.answer('q1', { selected: ['a', 'b'], custom: '改答' });
    expect(registry.get('q1')?.answer).toEqual({ selected: ['a', 'b'], custom: '改答' });
    registry.settle('q1', 'answered');
    expect(registry.answer('q1', { selected: ['b'] })).toBe(false);
    expect(registry.get('q1')?.answer).toEqual({ selected: ['a', 'b'], custom: '改答' });
    // 未知 id 同样安全返回 false。
    expect(registry.answer('nope', { selected: ['a'] })).toBe(false);
  });

  it('跨回合 / 跨代 id 不串：pending 串号抛错，settle 后同 id 重开为新代', () => {
    const registry = new QuestionRegistry();
    open(registry, 'q1', { turnId: 1, flowId: 'flow-1' });
    registry.answer('q1', { selected: ['a'] });
    // 仍在 pending 却换回合 / 换流 → 硬失败，不允许两代共用一个 id。
    expect(() => open(registry, 'q1', { turnId: 2 })).toThrow(/跨回合/);
    expect(() => open(registry, 'q1', { flowId: 'flow-2' })).toThrow(/提问流/);
    // 同回合重复 open 幂等：作答不丢。
    open(registry, 'q1');
    expect(registry.get('q1')?.answer).toEqual({ selected: ['a'] });
    // 结清后同 id 再开 = 新代：旧答案不会串到新卡。
    registry.settle('q1', 'answered');
    const reopened = open(registry, 'q1', { turnId: 2, flowId: 'flow-2' });
    expect(reopened.status).toBe('pending');
    expect(reopened.answer).toBeUndefined();
    expect(reopened.outcome).toBeUndefined();
    expect(reopened.turnId).toBe(2);
  });

  it('未知 id 的 settle 返回 undefined 不抛；open 空 id 显式拒绝', () => {
    const registry = new QuestionRegistry();
    expect(registry.settle('ghost', 'cancelled')).toBeUndefined();
    expect(registry.get('ghost')).toBeUndefined();
    expect(() => registry.open('', { options: [] })).toThrow(/requestId/);
  });

  it('多选 / 自定义文本原样保留；snapshot 与 options 浅拷贝防外部改坏', () => {
    const registry = new QuestionRegistry();
    const options: QuestionOptionView[] = [...OPTIONS];
    const state = registry.open('q1', { options, multi: true, header: '补充说明' });
    expect(state).toMatchObject({ multi: true, header: '补充说明' });
    options.push({ optionId: 'c', name: 'C' });
    expect(state.options.map((o) => o.optionId)).toEqual(['a', 'b']);
    registry.answer('q1', { selected: ['a', 'b'], custom: 'Other: 自定义' });
    const answer = registry.get('q1')!.answer!;
    expect(answer.selected).toEqual(['a', 'b']);
    expect(answer.custom).toBe('Other: 自定义');
    // clear 是整代作废（新会话起点）。
    registry.clear();
    expect(registry.snapshot()).toHaveLength(0);
    expect(registry.pendingIds()).toEqual([]);
  });
});
