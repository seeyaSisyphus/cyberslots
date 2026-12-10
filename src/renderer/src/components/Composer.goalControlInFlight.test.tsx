// @vitest-environment jsdom
/**
 * 桌面 GoalBar「暂停 / 继续」的**在途闩**契约（与移动端 `GoalStatusPill.control`
 * 的 `pendingAction` 同口径）。
 *
 * 事故类（2026-10-01 全仓排查发现）：`controlGoal` **不做乐观更新**（goal 只由引擎
 * `goal.update` 事件喂），故首次点击到事件回推之间按钮仍显示旧态 → 双击会发两次
 * `session.goalControl`。dsh 走斜杠命令面（`runSlashCommand('/goal pause')`，引擎可
 * 拒绝）→ 第二次失败经 store 的 `announceSystem` 落一条「⚠ Goal 操作失败」噪声。
 * 移动端早有闩，桌面 GoalBar 漏配（与压缩入口漏闩同型的「同语义多实现漏一处」）。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GoalInfo } from '@shared/types';

import { GoalBar } from './Composer';
import { useChatStore } from '../store/chatStore';

let SID = '';
let sidSeq = 0;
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

function setGoal(over: Partial<GoalInfo> = {}): void {
  useChatStore.setState({
    goals: { [SID]: { objective: '目标A', status: 'active', tokensUsed: 0, timeUsedSeconds: 0, ...over } },
    sessions: [{ id: SID, engine: 'dsh', status: 'running' } as never],
    ui: { [SID]: { modes: { planMode: false } } } as never,
  });
}

/** 暂停/继续按钮（按 aria-label 文案找；IconBtn 把 title 给了 Tip + aria-label）。 */
function controlBtn(container: HTMLElement, re: RegExp): HTMLButtonElement {
  const btns = [...container.querySelectorAll('button')].filter((b) => re.test(b.getAttribute('aria-label') ?? ''));
  expect(btns.length, `找不到匹配 ${re} 的按钮`).toBeGreaterThan(0);
  return btns[0] as HTMLButtonElement;
}

beforeEach(() => {
  SID = `s-goal-ctl-${++sidSeq}`;
  useChatStore.setState({ settings: { language: 'zh' } as never, goals: {}, sessions: [], ui: {} });
});

afterEach(() => {
  for (const root of roots.splice(0)) root.unmount();
  document.body.innerHTML = '';
});

describe('GoalBar · 暂停/继续在途闩', () => {
  it('★ 在途期间按钮禁用 + 二次点击不再触发（防 dsh 斜杠命令被拒的噪声）', async () => {
    setGoal();
    let resolveCtl!: () => void;
    const pending = new Promise<void>((r) => {
      resolveCtl = r;
    });
    const controlGoal = vi.fn(() => pending);
    useChatStore.setState({ controlGoal } as never);

    const { container } = mount();
    const pause = controlBtn(container, /暂停/);
    expect(pause.disabled).toBe(false);

    act(() => {
      pause.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(controlGoal).toHaveBeenCalledTimes(1);
    expect(controlGoal).toHaveBeenCalledWith('pause', SID);
    expect(controlBtn(container, /暂停/).disabled, '在途期间必须禁用').toBe(true);

    // 二次点击（即便 disabled 挡不住，如键盘/程序化触发）不得再发一次。
    act(() => {
      controlBtn(container, /暂停/).dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(controlGoal, '在途期间的二次触发必须被拦').toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveCtl();
      await pending;
    });
    expect(controlBtn(container, /暂停/).disabled, '结算后恢复可点').toBe(false);
  });

  it('★ 暂停态显示「继续」，点击发 resume（原语义不变）', async () => {
    setGoal({ status: 'paused' });
    const controlGoal = vi.fn(() => Promise.resolve());
    useChatStore.setState({ controlGoal } as never);

    const { container } = mount();
    const resume = controlBtn(container, /继续/);
    act(() => {
      resume.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(controlGoal).toHaveBeenCalledWith('resume', SID);
  });
});
