/**
 * @vitest-environment jsdom
 *
 * WorkflowRail 桌面端规范测试：
 *  - 契约 80/293：行条一眼感知，点击呼起沉浸式居中工作流全景大窗（Workflow Modal）
 *  - 专属 Infinity 莫比乌斯环图标常驻，彻底消除 PauseCircle 中止误导
 *  - 大窗内部完整挂载渲染 WorkflowCard（Phase 分组、子代理成员等）
 *  - 顶栏无缝切换多工作流，定位按钮触发 searchHighlight 并关闭大窗
 *  - 支持 Esc 键关闭
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';

import { WorkflowRail } from './WorkflowRail';
import { useChatStore } from '../store/chatStore';
import { computeWorkflowRailState } from '@shared/workflowRailState';
import type { UnifiedMessage } from '@shared/types';

let host: HTMLDivElement;
let root: Root;

function makeDesktopWorkflowMsg(
  id: string,
  name: string,
  status: 'in_progress' | 'completed' | 'canceled' | 'failed' | 'pending' | 'proposed',
  done: number,
  total: number,
  createdAt = 1000,
): UnifiedMessage {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    toolCallId: `call-${id}`,
    title: name,
    toolKind: 'workflow',
    toolName: 'workflow',
    status,
    createdAt,
    durationMs: 4000,
    content: {
      workflow: {
        name,
        status,
        agentsTotal: total,
        agentsDone: done,
        phases: [{ title: 'Desktop Phase 1', agents: [] }],
      },
    },
  };
}
function makeSessionUi(messages: UnifiedMessage[]) {
  return {
    messages,
    hydrated: true,
    models: { current: 'default', available: ['default'] },
    modes: { current: 'auto' as const, available: ['auto' as const], planMode: false },
    commands: [],
  };
}

describe('WorkflowRail 桌面端', () => {
  const sessionId = 'test-session-rail';

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    useChatStore.setState((s) => ({
      ui: {
        ...s.ui,
        [sessionId]: makeSessionUi([]),
      },
      searchHighlight: null,
      workflowDismissed: {},
    }));
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    host.remove();
    document.body.innerHTML = '';
    localStorage.removeItem('cs.workflowDismissed');
  });

  it('无 workflow 时整条不渲染（返回 null）', () => {
    act(() => {
      root.render(React.createElement(WorkflowRail, { sessionId }));
    });
    expect(host.innerHTML).toBe('');
  });

  it('单工作流：专属 Infinity 图标 + 点击唤起沉浸式 WorkflowCard 大窗', () => {
    const msg = makeDesktopWorkflowMsg('msg-wf-1', 'desktop-build-workflow', 'canceled', 3, 6);
    useChatStore.setState((s) => ({
      ui: {
        ...s.ui,
        [sessionId]: makeSessionUi([msg]),
      },
    }));

    act(() => {
      root.render(React.createElement(WorkflowRail, { sessionId }));
    });

    // 行条内渲染工作流名与进度
    expect(host.textContent).toContain('desktop-build-workflow');
    expect(host.textContent).toContain('3/6');

    // 专属 Infinity 图标存在（非 running 态带有 text-warning）
    const iconSlot = host.querySelector('.h-4.w-4');
    expect(iconSlot).not.toBeNull();
    const svg = iconSlot?.querySelector('svg');
    expect(svg?.classList.contains('text-warning')).toBe(true);

    // 初始状态下大窗未打开
    expect(document.body.querySelector('.fixed.inset-0.z-40')).toBeNull();

    // 点击行条按钮呼起大窗
    const triggerBtn = host.querySelector('button[aria-label="workflow-status"]');
    expect(triggerBtn).not.toBeNull();
    act(() => {
      triggerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 大窗渲染在 document.body 中
    const modal = document.body.querySelector('.fixed.inset-0.z-40');
    expect(modal).not.toBeNull();
    expect(modal?.className).toContain('modal-backdrop');
    expect(modal?.className).not.toContain('bg-black/');
    expect(modal?.textContent).toContain('desktop-build-workflow');

    // 大窗内直接挂载了真实的 WorkflowCard 内容（包含 Phase 1）
    expect(modal?.textContent).toContain('Desktop Phase 1');

    // 按 Esc 键关闭大窗
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.body.querySelector('.fixed.inset-0.z-40')).toBeNull();
  });
  it('运行中状态：类别图标 ∞ 恒在，进行态只在它外侧叠星芒环绕；右侧计数区不再塞第二个 loading', () => {
    const live = makeDesktopWorkflowMsg('wf-live', 'running-workflow', 'in_progress', 2, 5);
    useChatStore.setState((s) => ({
      ui: {
        ...s.ui,
        [sessionId]: makeSessionUi([live]),
      },
    }));

    act(() => {
      root.render(React.createElement(WorkflowRail, { sessionId }));
    });

    // 左侧图标位：类别图标 ∞ 必须保留，星芒环绕叠在它外侧（契约 49：进行态不得覆盖类别图标）
    const iconSlot = host.querySelector('[data-workflow-rail-icon]');
    expect(iconSlot, '左侧图标槽必须存在').not.toBeNull();
    expect(iconSlot?.querySelector('svg path:not(.brand-sparkle)'), '进行态必须仍能看到 ∞ 工作流字形').not.toBeNull();
    expect(iconSlot?.querySelector('.engine-orbit-ring'), '进行态必须有外侧星轨').not.toBeNull();
    expect(iconSlot?.querySelectorAll('.brand-sparkle').length, '三颗公转星芒').toBe(3);

    // 右侧计数区：仅展示 2/5 进度文本，严禁重复渲染第二个 BrandSpinner（契约 273）
    const countArea = host.querySelector('[data-workflow-rail-count]');
    expect(countArea, '右侧计数区必须存在').not.toBeNull();
    expect(countArea?.textContent).toContain('2/5');
    expect(countArea?.querySelector('.brand-sparkle'), '右侧计数区严禁再塞第二个 loading 动效').toBeNull();
  });


  it('多工作流：顶栏无缝单步切换与展开全量总览清单，无多余跳转按钮', () => {
    const w1 = makeDesktopWorkflowMsg('wf-1', 'alpha-workflow', 'completed', 4, 4);
    const w2 = makeDesktopWorkflowMsg('wf-2', 'beta-workflow', 'canceled', 1, 5);
    useChatStore.setState((s) => ({
      ui: {
        ...s.ui,
        [sessionId]: makeSessionUi([w1, w2]),
      },
    }));

    act(() => {
      root.render(React.createElement(WorkflowRail, { sessionId }));
    });

    // 方案 A：展示轻量多工作流角标 (2)
    expect(host.textContent).toContain('(2)');

    // 点击打开大窗
    const triggerBtn = host.querySelector('button[aria-label="workflow-status"]');
    act(() => {
      triggerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const modal = document.body.querySelector('.fixed.inset-0.z-40');
    expect(modal).not.toBeNull();
    const modalCard = modal?.firstElementChild as HTMLElement | null;
    expect(modalCard?.className, '桌面大窗必须采用 h-[600px] + max-h-[85vh] 固定高度，展开工作流清单时弹窗高度不变').toContain('h-[600px]');
    expect(modalCard?.className).toContain('max-h-[85vh]');
    expect(modal?.textContent).toContain('beta-workflow');

    // 顶栏上一项切换按钮
    const prevBtn = modal?.querySelector('button[aria-label="上一项工作流"]');
    expect(prevBtn).not.toBeNull();
    act(() => {
      prevBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 切换后，大窗即时渲染 alpha-workflow 卡片
    expect(modal?.textContent).toContain('alpha-workflow');

    // 点击顶栏中间切换按钮，展开全量清单总览
    const listToggleBtn = modal?.querySelector('button[aria-label="切换工作流概览清单"]');
    expect(listToggleBtn).not.toBeNull();
    act(() => {
      listToggleBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 展开全量清单总览时，弹窗高度类名保持恒定（不坍缩）
    expect(modalCard?.className).toContain('h-[600px]');
    // 清单内包含全部工作流
    expect(modal?.textContent).toContain('全部工作流清单');
    expect(modal?.textContent).toContain('alpha-workflow');
    expect(modal?.textContent).toContain('beta-workflow');

    // 点击清单中的 beta-workflow
    const buttons = Array.from(modal?.querySelectorAll('button') ?? []);
    const betaItem = buttons.find((b) => b.textContent?.includes('beta-workflow') && !b.getAttribute('aria-label'));
    expect(betaItem).not.toBeUndefined();
    act(() => {
      betaItem?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 点击后自动切回卡片并显示 beta-workflow
    expect(modal?.textContent).toContain('beta-workflow');
    expect(modal?.textContent).not.toContain('全部工作流清单');

    // 彻底无跳转到对话按钮（只看不跳，零视口破坏）
    expect(modal?.querySelector('button[aria-label="定位到对话"]')).toBeNull();
    expect(host.querySelector('button[aria-label="定位到卡片"]')).toBeNull();
  });

  it('★ 失败态：行条红 ∞ + 红计数且不转圈，大窗顶栏与清单徽标均为「失败」', () => {
    // 能红点：恢复本地 `getRailTone`（无 failed 分支 → default 落在 running）时，
    // 行条会出星芒环绕、计数走 accent；徽标三元的 else 分支会把 failed 显示成
    // 琥珀「已中断」，`text-err` / 「失败」两条断言同时失败。
    const completed = makeDesktopWorkflowMsg('wf-old', 'alpha-workflow', 'completed', 4, 4, 1000);
    const failed = makeDesktopWorkflowMsg('wf-failed', 'failed-workflow', 'failed', 1, 2, 2000);
    useChatStore.setState((s) => ({
      ui: {
        ...s.ui,
        [sessionId]: makeSessionUi([completed, failed]),
      },
    }));

    act(() => {
      root.render(React.createElement(WorkflowRail, { sessionId }));
    });

    // 行条：红色 ∞（不是转圈）+ 红色计数。
    const iconSlot = host.querySelector('[data-workflow-rail-icon]');
    expect(iconSlot, '行条图标槽必须可 scoped 定位').not.toBeNull();
    const iconSvg = iconSlot?.querySelector('svg');
    expect(iconSvg?.classList.contains('text-err'), 'failed 的 ∞ 必须是 text-err').toBe(true);
    expect(iconSlot?.querySelector('.brand-sparkle'), 'failed 不得出现任何进行态星芒').toBeNull();
    const count = host.querySelector('[data-workflow-rail-count]');
    expect(count?.querySelector('span')?.className, 'failed 的计数必须是 text-err').toContain('text-err');
    expect(host.textContent).toContain('1/2');

    // 大窗顶栏徽标：走共享状态词，failed →「失败」红底。
    const triggerBtn = host.querySelector('button[aria-label="workflow-status"]');
    act(() => {
      triggerBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const modal = document.body.querySelector('.fixed.inset-0.z-40');
    expect(modal).not.toBeNull();
    const currentBadge = modal?.querySelector('[data-workflow-status-badge="current"]');
    expect(currentBadge?.textContent, 'failed 的当前项徽标必须是「失败」').toBe('失败');
    expect(currentBadge?.className, 'failed 徽标必须走红色').toContain('text-err');
    expect(currentBadge?.className).toContain('bg-err/10');
    expect(modal?.textContent).not.toContain('已中断');

    // 全量清单行徽标同源。
    const listToggleBtn = modal?.querySelector('button[aria-label="切换工作流概览清单"]');
    expect(listToggleBtn).not.toBeNull();
    act(() => {
      listToggleBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const rowBadges = Array.from(modal?.querySelectorAll('[data-workflow-status-badge="row"]') ?? []);
    const failedRowBadge = rowBadges.find((b) => b.textContent === '失败');
    expect(failedRowBadge, '清单行失败徽标必须是「失败」而不是「已中断」').toBeTruthy();
    expect(failedRowBadge?.className).toContain('text-err');
  });

  it('★ 终态工作流可隐藏：点击 EyeOff 记住态势签名，新工作流起跑后自动重现', () => {
    // 「能红」点：不接 `dismissWorkflowRail` / 不读 `workflowDismissed` → 点击后行条
    // 仍在（第一条断言红）；把签名写成含 elapsedTimeMs → 隐藏后下一拍就复活。
    const done = makeDesktopWorkflowMsg('wf-done', 'done-workflow', 'completed', 4, 4);
    useChatStore.setState((s) => ({
      ui: { ...s.ui, [sessionId]: makeSessionUi([done]) },
    }));
    act(() => {
      root.render(React.createElement(WorkflowRail, { sessionId }));
    });

    const expectedSig = computeWorkflowRailState([done])?.signature;
    expect(expectedSig).toBeTruthy();
    const dismissBtn = host.querySelector('[data-rail-dismiss]');
    expect(dismissBtn, '终态工作流必须提供隐藏入口').not.toBeNull();
    act(() => {
      dismissBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(host.innerHTML, '点击隐藏后整条必须消失').toBe('');
    expect(useChatStore.getState().workflowDismissed[sessionId]).toBe(expectedSig);
    const persisted = JSON.parse(localStorage.getItem('cs.workflowDismissed') ?? '{}') as Record<string, string>;
    expect(persisted[sessionId], '隐藏签名必须落 localStorage，刷新后仍生效').toBe(expectedSig);

    // 新工作流起跑 → 态势签名变化 → 行条自动重现；进行中不提供隐藏入口。
    const live = makeDesktopWorkflowMsg('wf-live', 'live-workflow', 'in_progress', 0, 2, 2000);
    act(() => {
      useChatStore.setState((s) => ({
        ui: { ...s.ui, [sessionId]: makeSessionUi([done, live]) },
      }));
    });
    act(() => {
      root.render(React.createElement(WorkflowRail, { sessionId }));
    });
    expect(host.textContent).toContain('live-workflow');
    expect(host.querySelector('[data-rail-dismiss]'), '进行中工作流必须常驻，不可隐藏').toBeNull();
  });

  it('★ 进行中工作流不提供隐藏入口（实时态势不可关）', () => {
    const live = makeDesktopWorkflowMsg('wf-live', 'live-workflow', 'in_progress', 1, 3);
    useChatStore.setState((s) => ({
      ui: { ...s.ui, [sessionId]: makeSessionUi([live]) },
    }));
    act(() => {
      root.render(React.createElement(WorkflowRail, { sessionId }));
    });
    expect(host.textContent).toContain('live-workflow');
    expect(host.querySelector('[data-rail-dismiss]')).toBeNull();
  });

  it('★ 大窗打开期间不渲染行条隐藏按钮（遮罩后的 EyeOff 不得被 Tab 回车误触）', () => {
    // 「能红」点：只判 `dismissible` 时，大窗打开后按钮仍在 DOM 中，Tab 可聚焦、
    // 回车会隐藏行条并连带卸掉大窗；加 `!modalOpen` 后本条通过。
    const done = makeDesktopWorkflowMsg('wf-done', 'done-workflow', 'completed', 4, 4);
    useChatStore.setState((s) => ({
      ui: { ...s.ui, [sessionId]: makeSessionUi([done]) },
    }));
    act(() => {
      root.render(React.createElement(WorkflowRail, { sessionId }));
    });
    expect(host.querySelector('[data-rail-dismiss]')).not.toBeNull();

    act(() => {
      host.querySelector('button[aria-label="workflow-status"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(document.body.querySelector('.fixed.inset-0.z-40')).not.toBeNull();
    expect(host.querySelector('[data-rail-dismiss]'), '大窗打开时隐藏按钮必须不可达').toBeNull();

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(document.body.querySelector('.fixed.inset-0.z-40')).toBeNull();
    expect(host.querySelector('[data-rail-dismiss]'), '大窗关闭后隐藏按钮恢复').not.toBeNull();
  });
});
