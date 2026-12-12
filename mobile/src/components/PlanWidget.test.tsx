/**
 * @vitest-environment jsdom
 *
 * PlanWidget 规格单测：
 * 1. 无有效待办 / 全部完成且非运行态：整条不渲染（返回 null）；
 * 2. 有未完成待办：正常渲染待办标题与进度计数（done/total）；
 * 3. 点击整行按钮切换展开/折叠，展开时展示各项内容；
 * 4. 点击 X 按钮关闭待办条，调用 dismissPlan 记录完整关闭键（签名@回合号）并隐藏；
 * 5. 关闭后待办出现任何变化（增删改条目、状态翻转）或新回合起跑时都自动重新出现。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import { PlanWidget } from './PlanWidget';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { resetMobileInteractionStateForTest, useMobileInteractionStateStore } from '../store/interactionStateStore';
import { readRailOpen } from '@shared/interactionState';
import type { RemoteMessage } from '../rpc/protocol';

declare global {
  // eslint-disable-next-line no-var
}

let host: HTMLDivElement;
let root: Root;

function renderWidget(props: React.ComponentProps<typeof PlanWidget>): void {
  act(() => {
    root.render(React.createElement(PlanWidget, props));
  });
}

describe('PlanWidget 移动端待办行条组件', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    resetMobileInteractionStateForTest();
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ planDismissed: {} });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('无 plan 时不渲染任何内容', () => {
    const msgs: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'hello', createdAt: 100 },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: false });
    expect(host.innerHTML).toBe('');
  });

  it('存在未完成待办时正常展示进度与标题', () => {
    const msgs: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: 'run', createdAt: 100 },
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [
          { status: 'completed', content: '任务一' },
          { status: 'in_progress', content: '任务二' },
          { status: 'pending', content: '任务三' },
        ],
      },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: true });

    expect(host.textContent).toContain('待办');
    expect(host.textContent).toContain('1/3');
    // 待办菜单行条进行态不再有星芒环绕（无 AgentOrbitRing / header 内无 brand-sparkle）
    const headerBtn = host.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(headerBtn.querySelector('.brand-sparkle')).toBeNull();
    expect(host.querySelector('.engine-orbit-ring')).toBeNull();
  });
  it('点击整行按钮切换展开与折叠状态', () => {
    const msgs: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [
          { status: 'completed', content: '创建数据表' },
          { status: 'pending', content: '编写控制器' },
        ],
      },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: true });

    const expandBtn = host.querySelector('button[aria-expanded]') as HTMLButtonElement;
    const collapsible = host.querySelector('.collapsible') as HTMLElement;
    expect(collapsible).not.toBeNull();
    // 默认折叠：不含 open 类，aria-expanded 为 false
    expect(collapsible.classList.contains('open')).toBe(false);
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
    // 默认折叠：右侧箭头为向右（无 rotate-90），左侧为类别图标
    const rightChevron = expandBtn.querySelector('span.h-5.w-5:last-child svg') as SVGElement;
    expect(rightChevron.classList.contains('rotate-90')).toBe(false);

    // 点击展开
    act(() => {
      expandBtn.click();
    });
    expect(collapsible.classList.contains('open')).toBe(true);
    expect(rightChevron.classList.contains('rotate-90')).toBe(true);
    expect(host.textContent).toContain('创建数据表');
    expect(host.textContent).toContain('编写控制器');
    // 验证展开项的图标插槽规格为 h-5 w-5，与 header 的折叠箭头插槽（h-5 w-5）同轴对齐，杜绝内容对号偏左
    const headerSlot = expandBtn.querySelector('span.h-5.w-5') as HTMLElement;
    expect(headerSlot).not.toBeNull();
    const entrySlots = collapsible.querySelectorAll('span.h-5.w-5');
    expect(entrySlots.length).toBe(2);
    // 验证完成项与未开始项图标与正文 TodoCard 保持一致：尺寸统一为 13px
    const completedIcon = entrySlots[0].querySelector('svg');
    expect(completedIcon?.getAttribute('width')).toBe('13');
    const pendingIcon = entrySlots[1].querySelector('svg');
    expect(pendingIcon?.getAttribute('width')).toBe('13');
    // 再次点击折叠
    act(() => {
      expandBtn.click();
    });
    expect(collapsible.classList.contains('open')).toBe(false);
    expect(expandBtn.getAttribute('aria-expanded')).toBe('false');
  });

  it('点击关闭按钮调用 dismissPlan 并立即隐藏行条', () => {
    const msgs: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [{ status: 'pending', content: '优化性能' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: true });

    expect(host.textContent).toContain('待办');

    // 最右侧为统一的微箭头（h-5 w-5 定宽插槽）
    const rightSlot = host.querySelector('.swipe-track span.h-5.w-5:last-child') as HTMLElement;
    expect(rightSlot).not.toBeNull();
    expect(rightSlot.querySelector('svg')).not.toBeNull();

    // 找到滑动露出的隐藏按钮
    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    act(() => {
      closeBtn.click();
    });

    // 点击后立即挂载 rail-row-out 离场动画
    expect(host.querySelector('.bg-bg-panel')?.className).toContain('rail-row-out');

    // 动画计时结束后真正卸载
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.innerHTML).toBe('');

    // store 中已记录该会话的待办关闭键（签名@关闭时回合号，snooze 语义）
    const dismissedKey = useRemoteStore.getState().planDismissed['s1'];
    expect(dismissedKey).toBe('pending:优化性能@1');
  });

  it('离场窗口内新回合起跑：落库仍用点击时回合号，旧隐藏记录不延续到新回合', () => {
    const msgs: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '第一轮', createdAt: 100 },
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [{ status: 'pending', content: '任务A' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: true });
    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    act(() => {
      closeBtn.click();
    });

    const nextTurnMsgs: RemoteMessage[] = [
      ...msgs,
      { kind: 'user', id: 'u2', turnId: 2, text: '第二轮', createdAt: 300 },
    ];
    renderWidget({ sessionId: 's1', messages: nextTurnMsgs, running: true });
    act(() => {
      vi.advanceTimersByTime(250);
    });

    expect(useRemoteStore.getState().planDismissed['s1']).toBe('pending:任务A@1');
    expect(host.textContent).toContain('待办');
  });

  it('关闭后新回合起跑（引擎未重推 plan）时行条随新一轮工作复活', () => {
    const msgs: RemoteMessage[] = [
      { kind: 'user', id: 'u1', turnId: 1, text: '第一轮', createdAt: 100 },
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [{ status: 'pending', content: '任务A' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: true });

    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    act(() => {
      closeBtn.click();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.innerHTML).toBe('');
    expect(useRemoteStore.getState().planDismissed['s1']).toBe('pending:任务A@1');

    // 新回合用户消息到达、清单未变（引擎不再推 plan 更新）→ 回合号前进 → 复活
    const nextTurnMsgs: RemoteMessage[] = [
      ...msgs,
      { kind: 'user', id: 'u2', turnId: 2, text: '第二轮', createdAt: 300 },
    ];
    renderWidget({ sessionId: 's1', messages: nextTurnMsgs, running: true });
    expect(host.textContent).toContain('待办');
    expect(host.textContent).toContain('0/1');
  });

  it('关闭后状态翻转或内容更新时都自动重新出现', () => {
    const msgs: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [{ status: 'pending', content: '任务A' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: true });

    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    act(() => {
      closeBtn.click();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.innerHTML).toBe('');

    // 状态翻转（pending -> in_progress）：签名变化，自动重新出现
    const flippedMsgs: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 300,
        entries: [{ status: 'in_progress', content: '任务A' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: flippedMsgs, running: true });
    expect(host.textContent).toContain('待办');
    expect(host.textContent).toContain('0/1');

    // 再次关闭后，内容真更新（增加条目）：签名变化，又重新出现
    const closeBtn2 = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    act(() => {
      closeBtn2.click();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.innerHTML).toBe('');

    const updatedMsgs: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 400,
        entries: [
          { status: 'in_progress', content: '任务A' },
          { status: 'pending', content: '任务B' },
        ],
      },
    ];
    renderWidget({ sessionId: 's1', messages: updatedMsgs, running: true });
    expect(host.textContent).toContain('待办');
    expect(host.textContent).toContain('0/2');
  });

  it('关闭动画进行中待办真更新：离场态自动失效，行条原地弹出展示新内容', () => {
    const msgs: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [{ status: 'pending', content: '任务A' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: true });
    const closeBtn = host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement;
    act(() => {
      closeBtn.click();
    });
    expect(host.querySelector('.bg-bg-panel')?.className).toContain('rail-row-out');

    // 210ms 窗口内状态翻转（pending → in_progress）→ 签名不匹配 → 离场态解除，带新内容重新弹出
    const flippedMsgs: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 250,
        entries: [{ status: 'in_progress', content: '任务A' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: flippedMsgs, running: true });
    const wrapper = host.querySelector('.bg-bg-panel') as HTMLElement;
    expect(wrapper.className).toContain('rail-row-in');
    expect(wrapper.className).not.toContain('rail-row-out');
    expect(host.textContent).toContain('待办');

    // 窗口结束后落库的是「点击时所见的旧签名」，新待办不受影响仍显示
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.textContent).toContain('待办');
    expect(host.textContent).toContain('0/1');
  });

  it('展开偏好按会话持久化：重挂载保持，A/B 会话互不影响', () => {
    const msgs: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [{ status: 'pending', content: '任务A' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: true });
    act(() => {
      (host.querySelector('button[aria-expanded]') as HTMLButtonElement).click();
    });
    expect(host.querySelector('.collapsible')?.classList.contains('open')).toBe(true);

    act(() => root.unmount());
    root = createRoot(host);
    renderWidget({ sessionId: 's1', messages: msgs, running: true });
    expect(host.querySelector('.collapsible')?.classList.contains('open')).toBe(true);

    // B 会话没有手动展开记录 → 默认收起，不继承 A 的展开态。
    renderWidget({ sessionId: 's2', messages: msgs, running: true });
    expect(host.querySelector('.collapsible')?.classList.contains('open')).toBe(false);
    expect(
      readRailOpen(useMobileInteractionStateStore.getState().railSnapshot, 'unpaired', 's2', 'plan'),
    ).toBeUndefined();
  });

  it('离场抑制不写 false：展开偏好保留，隐藏后内容更新复活仍展开', () => {
    const msgs: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 200,
        entries: [{ status: 'pending', content: '任务A' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: msgs, running: true });
    act(() => {
      (host.querySelector('button[aria-expanded]') as HTMLButtonElement).click();
    });
    act(() => {
      (host.querySelector('button[aria-label*="隐藏"]') as HTMLButtonElement).click();
    });
    act(() => {
      vi.advanceTimersByTime(250);
    });
    expect(host.innerHTML).toBe('');
    expect(
      readRailOpen(useMobileInteractionStateStore.getState().railSnapshot, 'unpaired', 's1', 'plan'),
    ).toBe(true);

    const revived: RemoteMessage[] = [
      {
        kind: 'plan',
        id: 'p1',
        turnId: 1,
        createdAt: 400,
        entries: [{ status: 'in_progress', content: '任务A' }],
      },
    ];
    renderWidget({ sessionId: 's1', messages: revived, running: true });
    expect(host.textContent).toContain('待办');
    expect(host.querySelector('.collapsible')?.classList.contains('open')).toBe(true);
    expect(
      readRailOpen(useMobileInteractionStateStore.getState().railSnapshot, 'unpaired', 's1', 'plan'),
    ).toBe(true);
  });
});
