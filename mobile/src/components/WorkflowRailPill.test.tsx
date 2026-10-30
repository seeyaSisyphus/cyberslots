/**
 * @vitest-environment jsdom
 *
 * WorkflowRailPill 移动端组件规范测试：
 *  - 契约 1/2/49：融入 TopRails 大容器，无独立嵌套框与硬边框（无 my-1、rounded-lg、border-line）
 *  - 专属 Infinity 工作流莫比乌斯环图标常驻（非 running 态严禁出 PauseCircle 误导为中止按钮）
 *  - 契约 127：多工作流选择全面使用贴底半屏抽屉（Sheet），消除丑陋居中确认弹窗
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

import WorkflowRailPill from './WorkflowRailPill';
import { useI18nStore } from '../i18n';
import { clearWorkflowCardState } from '@shared/workflowCardState';
import type { RemoteMessage } from '../rpc/protocol';

let host: HTMLDivElement;
let root: Root;

function makeWorkflowMsg(
  id: string,
  name: string,
  status: 'in_progress' | 'completed' | 'canceled' | 'failed' | 'pending' | 'proposed',
  done: number,
  total: number,
  phases: Array<{ title: string; agents: Array<{ id: string; label: string; state: string }> }> = [
    { title: 'Phase 1', agents: [] },
  ],
): RemoteMessage {
  return {
    kind: 'tool_call',
    id,
    turnId: 1,
    title: name,
    toolKind: 'workflow',
    toolName: 'workflow',
    status,
    createdAt: 1000,
    durationMs: 5000,
    workflow: {
      name,
      status,
      agentsTotal: total,
      agentsDone: done,
      phases,
    },
  } as unknown as RemoteMessage;
}

describe('WorkflowRailPill', () => {
  beforeEach(async () => {
    useI18nStore.getState().setLocale('zh');
    // 卡片展开态在组件之外（跨挂载保留）；用例之间必须清账，否则前一个用例的折叠偏好
    // 会让本用例首帧就不是默认展开态。
    clearWorkflowCardState();
    // jsdom 下 history.back 不派发真实 popstate，此处把可能残留的 suppressPopCount 冲刷归零
    for (let i = 0; i < 20; i++) window.dispatchEvent(new PopStateEvent('popstate'));
    await Promise.resolve();
    await Promise.resolve();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
      await Promise.resolve();
      await Promise.resolve();
    });
    host.remove();
    document.body.innerHTML = '';
    for (let i = 0; i < 20; i++) window.dispatchEvent(new PopStateEvent('popstate'));
  });

  it('无 workflow 消息时不渲染（返回 null）', () => {
    act(() => {
      root.render(React.createElement(WorkflowRailPill, {
        sessionId: 's1',
        messages: [],
        onLocate: () => undefined,
      }));
    });
    expect(host.innerHTML).toBe('');
  });

  it('单工作流渲染：方案 A 极简排版、专属 Infinity 图标、无嵌套框、点击开全景抽屉', () => {
    const onLocate = vi.fn();
    const msg = makeWorkflowMsg('msg-1', 'test-workflow', 'canceled', 3, 5);

    act(() => {
      root.render(React.createElement(WorkflowRailPill, {
        sessionId: 's1',
        messages: [msg],
        onLocate,
      }));
    });

    // 严禁独立嵌套框（不能有 rounded-lg、my-1、border border-line 的独立外包框）
    expect(host.querySelector('.rounded-lg.border.border-line')).toBeNull();

    // 必须有 20px 居中图标槽
    const iconSlot = host.querySelector('.h-5.w-5');
    expect(iconSlot).not.toBeNull();

    // 包含工作流名称与进度
    expect(host.textContent).toContain('test-workflow');
    expect(host.textContent).toContain('3/5');

    // 专属 Infinity 莫比乌斯环（中断态为 text-warning）
    const svg = iconSlot?.querySelector('svg');
    expect(svg?.classList.contains('text-warning')).toBe(true);

    // 点击行条打开全景抽屉
    const mainBtn = host.querySelector('button[aria-label="查看工作流全景"]');
    expect(mainBtn).not.toBeNull();
    act(() => {
      mainBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const drawer = document.body.querySelector('.pb-safe');
    expect(drawer).not.toBeNull();
    expect(drawer?.textContent).toContain('test-workflow');

    // 彻底无跳转到对话按钮（只看不跳，零视口破坏）
    expect(drawer?.querySelector('button[aria-label="定位到对话中的卡片"]')).toBeNull();
    expect(host.querySelector('button[aria-label="定位到卡片"]')).toBeNull();
  });
  it('运行中状态：类别图标 ∞ 恒在，进行态只在它外侧叠星芒环绕；右侧计数区不再塞第二个 loading', () => {
    const live = makeWorkflowMsg('msg-live', 'live-workflow', 'in_progress', 3, 7);
    act(() => {
      root.render(React.createElement(WorkflowRailPill, {
        sessionId: 's1',
        messages: [live],
        onLocate: () => undefined,
      }));
    });

    // 左侧图标位：类别图标 ∞ 必须保留，星芒环绕叠在它外侧（契约 49：进行态不得覆盖类别图标）
    const iconSlot = host.querySelector('[data-workflow-rail-icon]');
    expect(iconSlot, '左侧图标槽必须存在').not.toBeNull();
    expect(iconSlot?.querySelector('svg path:not(.brand-sparkle)'), '进行态必须仍能看到 ∞ 工作流字形').not.toBeNull();
    expect(iconSlot?.querySelector('.engine-orbit-ring'), '进行态必须有外侧星轨').not.toBeNull();
    expect(iconSlot?.querySelectorAll('.brand-sparkle').length, '三颗公转星芒').toBe(3);

    // 右侧计数区：仅展示 3/7 进度文本，严禁重复渲染第二个 BrandSpinner（契约 273）
    const countArea = host.querySelector('[data-workflow-rail-count]');
    expect(countArea, '右侧计数区必须存在').not.toBeNull();
    expect(countArea?.textContent).toContain('3/7');
    expect(countArea?.querySelector('.brand-sparkle'), '右侧计数区严禁再塞第二个 BrandSpinner').toBeNull();
  });


  it('多工作流场景：点击唤起移动端半屏抽屉（Sheet）内嵌 WorkflowCard，支持顶栏切换与定位', () => {
    const onLocate = vi.fn();
    const w1 = makeWorkflowMsg('msg-1', 'workflow-one', 'completed', 5, 5);
    const w2 = makeWorkflowMsg('msg-2', 'workflow-two', 'canceled', 2, 8);

    act(() => {
      root.render(React.createElement(WorkflowRailPill, {
        sessionId: 's1',
        messages: [w1, w2],
        onLocate,
      }));
    });

    // 方案 A：展示轻量多工作流角标 (2)，不再塞 [2/2] v 伪下拉
    expect(host.textContent).toContain('(2)');
    // 初始状态下不展开抽屉内容
    expect(document.body.querySelector('.pb-safe')).toBeNull();

    // 点击行条主体唤起贴底抽屉
    const mainBtn = host.querySelector('button[aria-label="查看工作流全景"]');
    expect(mainBtn).not.toBeNull();
    act(() => {
      mainBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 抽屉展开在 document.body 中（portal=true）
    const drawer = document.body.querySelector('.pb-safe');
    expect(drawer).not.toBeNull();

    // 抽屉内直接挂载了当前被选中的 WorkflowCard（包含其 Phase 1 等内容）
    expect(drawer?.textContent).toContain('workflow-two');
    expect(drawer?.textContent).toContain('Phase 1');

    // 严禁出现丑陋的系统 ConfirmDialog
    expect(document.body.querySelector('.confirm-dialog')).toBeNull();

    // 顶栏有上一项/下一项工作流切换控制器
    const prevBtn = drawer?.querySelector('button[aria-label="上一项工作流"]');
    expect(prevBtn).not.toBeNull();
    act(() => {
      prevBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 切换后，抽屉内即时切到 workflow-one 卡片
    expect(drawer?.textContent).toContain('workflow-one');

    // 点击中间切换按钮，展开全量清单总览
    const listToggleBtn = drawer?.querySelector('button[aria-label="查看全部工作流列表"]');
    expect(listToggleBtn).not.toBeNull();
    act(() => {
      listToggleBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 清单内包含全部工作流
    expect(drawer?.textContent).toContain('全部工作流清单');
    expect(drawer?.textContent).toContain('workflow-one');
    expect(drawer?.textContent).toContain('workflow-two');

    // 点击清单中的 workflow-two
    const buttons = Array.from(drawer?.querySelectorAll('button') ?? []);
    const targetItem = buttons.find((b) => b.textContent?.includes('workflow-two') && !b.getAttribute('aria-label'));
    expect(targetItem).not.toBeUndefined();
    act(() => {
      targetItem?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 自动切回并显示 workflow-two 卡片
    expect(drawer?.textContent).toContain('workflow-two');
    expect(drawer?.textContent).not.toContain('全部工作流清单');

    // 彻底无跳转到对话按钮（只看不跳，零视口破坏）
    expect(drawer?.querySelector('button[aria-label="定位到对话中的卡片"]')).toBeNull();
    expect(host.querySelector('button[aria-label="定位到卡片"]')).toBeNull();
  });

  it('★ 失败态：行条 ∞ 与计数均为错误红，抽屉徽标「失败」而非「已完成」', () => {
    // 「能红」点：还原旧 `paused/completed` 三元 —— failed 落最后一段，行条计数为
    // `text-ink-faint`、抽屉徽标走 `workflowDone` 绿色「已完成」，两条断言同时红。
    const msg = makeWorkflowMsg('msg-fail', 'wf-failed', 'failed', 1, 2);
    act(() => {
      root.render(React.createElement(WorkflowRailPill, { sessionId: 's1', messages: [msg] }));
    });

    const icon = host.querySelector('[data-workflow-rail-icon] svg');
    expect(icon?.getAttribute('class')).toContain('text-err');
    expect(host.querySelector('.brand-sparkle'), '失败态绝不能转圈（旧实现 default→running）').toBeNull();

    const count = host.querySelector('[data-workflow-rail-count]');
    expect(count?.className, '失败计数必须是错误红，不是灰色').toContain('text-err');

    act(() => {
      host.querySelector('button[aria-label="查看工作流全景"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const badge = document.body.querySelector('[data-workflow-status-badge="current"]');
    expect(badge?.textContent).toBe('失败');
    expect(badge?.className).toContain('text-err');
    expect(badge?.textContent).not.toContain('已完成');
  });

  it('★ proposed：行条灰 ∞、抽屉徽标「排队中」，不误红', () => {
    // 「能红」点：旧实现 default→running（转圈）与清单三元 `… : text-err`（proposed 误红）；
    // 徽标旧式非运行非取消一律 workflowDone ⇒ 「排队中」断言红。
    const msg = makeWorkflowMsg('msg-proposed', 'wf-proposed', 'proposed', 0, 2);
    act(() => {
      root.render(React.createElement(WorkflowRailPill, { sessionId: 's1', messages: [msg] }));
    });

    const icon = host.querySelector('[data-workflow-rail-icon] svg');
    expect(icon?.getAttribute('class')).toContain('text-ink-faint');
    expect(host.querySelector('.brand-sparkle'), 'proposed 尚未执行，不得转圈').toBeNull();

    act(() => {
      host.querySelector('button[aria-label="查看工作流全景"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    const badge = document.body.querySelector('[data-workflow-status-badge="current"]');
    expect(badge?.textContent).toBe('排队中');
    expect(badge?.className).toContain('text-ink-faint');
    expect(badge?.className).not.toContain('text-err');
  });

  it('失败清单行：图标收口到共享 tone（红色 ∞）', () => {
    // 「能红」点：清单行若改回 `wPaused ? warning : wCompleted ? success : err` 以外的
    // 本地分流（或 proposed 误红），data-workflow-list-row 内的图标会拿错色类。
    const w1 = makeWorkflowMsg('msg-a', 'workflow-a', 'completed', 2, 2);
    const w2 = makeWorkflowMsg('msg-b', 'workflow-b', 'failed', 0, 2);
    act(() => {
      root.render(React.createElement(WorkflowRailPill, { sessionId: 's1', messages: [w1, w2] }));
    });
    act(() => {
      host.querySelector('button[aria-label="查看工作流全景"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    act(() => {
      document.body.querySelector('button[aria-label="查看全部工作流列表"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });

    const rowIcon = document.body.querySelector('[data-workflow-list-row="msg-b"] svg');
    expect(rowIcon?.getAttribute('class')).toContain('text-err');
  });
  it('契约 59：按手机系统返回键，先收起工作流清单，再按关闭整个抽屉（绝不离开会话）', async () => {
    const w1 = makeWorkflowMsg('msg-a', 'workflow-a', 'completed', 2, 2);
    const w2 = makeWorkflowMsg('msg-b', 'workflow-b', 'failed', 0, 2);
    await act(async () => {
      root.render(React.createElement(WorkflowRailPill, { sessionId: 's1', messages: [w1, w2] }));
    });
    // 1. 打开全景抽屉
    await act(async () => {
      host.querySelector('button[aria-label="查看工作流全景"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.querySelector('.pb-safe')).not.toBeNull();

    // 2. 展开全部工作流清单
    await act(async () => {
      document.body.querySelector('button[aria-label="查看全部工作流列表"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
      await Promise.resolve();
    });
    expect(document.body.textContent).toContain('全部工作流清单');
    // 3. 第一次系统返回：收起清单，退回卡片详情
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.textContent).not.toContain('全部工作流清单');
    expect(document.body.querySelector('.pb-safe'), '工作流抽屉依然保持打开').not.toBeNull();

    // 4. 第二次系统返回：关闭整个抽屉，停留在会话页
    await act(async () => {
      window.dispatchEvent(new PopStateEvent('popstate'));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.body.querySelector('.sheet-dock-out'), '抽屉必须进入离场退出状态').not.toBeNull();
  });

  it('★ 抽屉内复用主对话 WorkflowCard：卡头可展开折叠、卡头固定、内容区独立滚动', () => {
    // 用户要求：workflow rail 里的 workflow 卡也要支持展开折叠；滚动时只滚内容、固定 header；
    // 与主对话复用同一个 workflow 组件。
    // 「能红」点：把 `<WorkflowCard … />` 改回 `collapsible={false}` ⇒ 卡头被 disabled、
    // 内容区不再有 max-h/overflow 滚动容器，以下三条断言同时红。
    const msg = makeWorkflowMsg('msg-fold', 'fold-workflow', 'in_progress', 1, 2, [
      { title: 'Phase 1', agents: [{ id: 'agent-1', label: 'AGENT_ONE', state: 'done' }] },
    ]);
    act(() => {
      root.render(React.createElement(WorkflowRailPill, { sessionId: 's1', messages: [msg] }));
    });
    act(() => {
      host.querySelector('button[aria-label="查看工作流全景"]')?.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });

    const drawer = document.body.querySelector('.pb-safe');
    const sheetCard = drawer?.parentElement;
    expect(sheetCard?.classList.contains('h-[520px]'), '抽屉定高必须贴合 380px 内容区（h-[520px] + max-h-[82vh]），消除 82vh 底部大块空白').toBe(true);
    expect(sheetCard?.classList.contains('max-h-[82vh]')).toBe(true);
    expect(sheetCard?.classList.contains('h-[82vh]')).toBe(false);
    const card = drawer?.querySelector('[data-workflow-card]');
    expect(card, '抽屉内必须挂载主对话同款 WorkflowCard').not.toBeNull();
    const header = card?.querySelector<HTMLButtonElement>('[data-workflow-header]');
    expect(header, '卡头折叠开关必须在场').not.toBeNull();
    expect(header!.disabled, '抽屉内卡头不得禁用：必须与主对话一样可展开折叠').toBe(false);
    expect(header!.getAttribute('aria-expanded')).toBe('true');
    expect(card!.textContent).toContain('AGENT_ONE');

    // 固定 header：卡头必须在内容滚动区之外，内容区自带限高与独立滚动。
    const contentScroller = Array.from(card!.children).find(
      (el) => el.classList.contains('overflow-y-auto') && el.classList.contains('max-h-[380px]'),
    );
    expect(contentScroller, '卡内内容区必须是独立滚动容器（max-h + overflow-y-auto）').toBeTruthy();
    expect(contentScroller!.contains(header!), '卡头不得被包进内容滚动区').toBe(false);

    // 折叠：卡头 aria 与阶段可见性同帧收口（共享谓词 isWorkflowPhaseVisible）。
    act(() => {
      header!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(header!.getAttribute('aria-expanded')).toBe('false');
    const phaseBtn = Array.from(card!.querySelectorAll('button[aria-expanded]')).find((b) =>
      b.textContent?.includes('Phase 1'),
    );
    expect(phaseBtn?.getAttribute('aria-expanded'), '卡折叠后阶段行必须立刻报不可见').toBe('false');

    // 再展开：同一卡头一键恢复。
    act(() => {
      header!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(header!.getAttribute('aria-expanded')).toBe('true');
    expect(phaseBtn?.getAttribute('aria-expanded')).toBe('true');
  });
});
