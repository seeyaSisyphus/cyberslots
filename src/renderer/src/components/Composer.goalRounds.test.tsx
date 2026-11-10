// @vitest-environment jsdom
/**
 * 桌面 GoalBar 的**轮次显示**契约：
 *  - dsh（有 maxGoalRounds）：主行显示「已续跑/上限」，计数 tip 走轮次口径
 *   （dsh 不给 token 计量，tokensUsed 恒 0 → 挂 token tip 会显示「已用 0 tokens」）；
 *  - 其余引擎（codex/kimi/agy）：无轮次字段 → 显示与改动前**完全一致**（零回归），
 *    计数 tip 仍走 tokens/预算。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GoalInfo } from '@shared/types';

import { GoalBar } from './Composer';
import { useChatStore } from '../store/chatStore';

// 每个用例用**唯一 sessionId**：GoalBar 的计时台账是模块级的，跨用例复用同一
// sessionId 会让上一个用例的 shown（单调 max）串到下一个，造成「预期 1:05 实得 3:05」
// 这类与业务无关的假失败。
let SID = '';
let sidSeq = 0;

/** 挂载过的 root 统一持有：afterEach 必须 unmount。
 *  Tip 走 createPortal 挂到 document.body；若只清 innerHTML 而不卸载，React 删 portal
 *  容器时会抛 NotFoundError —— 被 vitest 计为 unhandled error，**用例全绿也把退出码
 *  打成 1**，直接阻断 npm test / npm run pack:dir 的打包前闸门。 */
const roots: Root[] = [];

function mount(): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(<GoalBar sessionId={SID} onEdit={vi.fn()} />);
  });
  return { container, root };
}

function setGoal(goal: GoalInfo | undefined): void {
  useChatStore.setState({
    goals: { [SID]: goal },
    sessions: [{ id: SID, engine: 'dsh', status: 'running' } as never],
    ui: { [SID]: { modes: { planMode: false } } } as never,
  });
}

const base = (over: Partial<GoalInfo> = {}): GoalInfo => ({
  objective: '目标A',
  status: 'active',
  tokensUsed: 0,
  timeUsedSeconds: 0,
  ...over,
});

/** 悬停目标图标触发 Tip（Tip 走 hover + 400ms 延迟才渲染到 portal）。
 *  锚点 = 行条行首类别图标槽（`[data-rail-lead]`，契约 542 五槽网格的 ① 槽）。 */
async function hoverIcon(container: HTMLElement): Promise<string> {
  // 事件从图标本体冒泡到 Tip 触发元素（Tip 挂在行首槽内部的图标上）。
  const trigger = container.querySelector('[data-rail-lead] svg');
  expect(trigger).toBeTruthy();
  act(() => {
    trigger?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 500));
  });
  return document.body.textContent ?? '';
}

describe('GoalBar · 轮次显示', () => {
  beforeEach(() => {
    SID = `s-goal-bar-${++sidSeq}`;
    useChatStore.setState({ settings: { language: 'zh' } as never, goals: {}, sessions: [], ui: {} });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) root.unmount();
    document.body.innerHTML = '';
  });

  it('★ dsh 有轮次：主行显示 第 N 轮（不显示上限）', () => {
    setGoal(base({ roundsStarted: 4, maxGoalRounds: 256 }));
    const { container } = mount();
    expect(container.textContent).toContain('第 4 轮');
    // 上限不占主行（避免与「第 N 轮」读数打架）→ 只在 tip 里
    expect(container.textContent).not.toContain('256');
    expect(container.textContent).toContain('目标A');
  });

  it('roundsStarted 缺省按 0 显示「第 0 轮」（尚未起续跑轮，非「没在干活」）', () => {
    setGoal(base({ maxGoalRounds: 256 }));
    const { container } = mount();
    expect(container.textContent).toContain('第 0 轮');
  });

  it('★ 无轮次字段（codex/kimi）：不出现轮次，token 口径照旧（零回归）', async () => {
    setGoal(base({ tokensUsed: 1234, tokenBudget: 50000 }));
    const { container } = mount();
    expect(container.textContent).not.toContain('轮'); // 无「第 N 轮」形态
    expect(container.textContent).toContain('目标A');
    // tokens 计数挂在目标图标的 tip 上（fmtTokens 走紧凑形态：1234 → 1.2k）
    const tip = await hoverIcon(container);
    expect(tip).toContain('1.2k');
    expect(tip).toContain('预算');
  });

  it('★ dsh 轮次口径：tip 走轮次（含上限）而非 tokens', async () => {
    setGoal(base({ roundsStarted: 4, maxGoalRounds: 256 }));
    const { container } = mount();
    // 正向断言：轮次 tip 确实渲染（否则下面的否定断言会空过）
    const tip = await hoverIcon(container);
    expect(tip).toContain('4');
    expect(tip).toContain('轮');
    expect(tip).toContain('256'); // 上限在 tip 里
    // 且不得出现「已用 0 tokens」这类对 dsh 无意义的计量
    expect(tip).not.toContain('tokens');
  });

  it('goal 为 undefined：不渲染', () => {
    setGoal(undefined);
    const { container } = mount();
    expect(container.textContent).toBe('');
  });

  // ★ 重挂载不重置计时（dsh 不给 timeUsedSeconds，只有绝对创建时刻 createdAtMs）。
  it('★ dsh 有 createdAtMs：重挂载后按绝对时刻显示已耗时（不重置为 0）', () => {
    const created = Date.now() - 185_000; // 3:05 前
    const g = base({ createdAtMs: created });
    setGoal(g);
    const first = mount().container.textContent ?? '';
    expect(first).toContain('3:05');
    // 切走再切回 = 组件卸载重挂载（台账已回收）→ 仍 ~3:05，而非 0:00
    document.body.innerHTML = '';
    useChatStore.setState({ goals: {} });
    setGoal(g);
    const second = mount().container.textContent ?? '';
    expect(second).not.toContain('0:00');
    expect(second).toContain('3:0');
  });

  it('无 createdAtMs（codex/kimi）：维持原墙钟外推（零回归）', () => {
    setGoal(base({ timeUsedSeconds: 65 }));
    const { container } = mount();
    expect(container.textContent).toContain('1:05');
  });

  // ★ claude 权威面（active_goal.iterations）：没有 maxGoalRounds 也要显示轮次，
  // 且计数 tip 不能退化成重复的「第 N 轮」——claude 的 tokensUsed 只有这一个出口。
  it('★ claude 有 roundsStarted、无上限：显示第 N 轮，tip 给 tokens/预算', async () => {
    setGoal(base({ roundsStarted: 3, tokensUsed: 1234, tokenBudget: 50000 }));
    const { container } = mount();
    expect(container.textContent).toContain('第 3 轮');
    const tip = await hoverIcon(container);
    expect(tip).toContain('1.2k');
    expect(tip).toContain('预算');
  });

  // ★ 上次评估未通过的原因（active_goal.last_reason）：第二行展示，不是终态。
  it('★ lastReason：第二行展示原因原文', () => {
    setGoal(base({ roundsStarted: 2, lastReason: '仍有 2 个测试失败' }));
    const { container } = mount();
    expect(container.textContent).toContain('上次未达成：');
    expect(container.textContent).toContain('仍有 2 个测试失败');
    // 不是 blocked：状态行仍是进行态（桌面文案为「Goal 模式」），暂停按钮仍在
    expect(container.textContent).toContain('Goal 模式');
    expect(container.textContent).not.toContain('已阻塞');
  });
});
