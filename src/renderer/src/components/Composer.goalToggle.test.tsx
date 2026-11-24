// @vitest-environment jsdom
/**
 * Goal 模式入口显隐契约（桌面）：
 * 引擎不支持原生 Goal（capabilities.goal=false）时，控件整体隐藏 ——
 * 底栏不渲染、+ 菜单里也不出现（不再以置灰或点击弹「不支持」提示承载）。
 * 引擎支持时（含活跃 goal 时的兜底保留）照常出现。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import { AddMenu } from './Composer';

const SID = 's-goal-menu';

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

function mount(ui: JSX.Element): { container: HTMLDivElement; root: Root } {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  act(() => {
    root.render(ui);
  });
  return { container, root };
}

function menuUi(goalInMenu: boolean): JSX.Element {
  return (
    <AddMenu
      sessionId={SID}
      menuActions={goalInMenu ? ['goal', 'files', 'expand'] : ['files', 'expand']}
      goalMode={false}
      goalActive={false}
      onToggleGoal={vi.fn()}
      onExpand={vi.fn()}
      onPickFiles={vi.fn()}
      onTogglePlan={vi.fn()}
      onToolBlocked={vi.fn()}
    />
  );
}

function openMenu(container: HTMLElement): void {
  const plus = container.querySelector('button');
  act(() => {
    plus?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

describe('AddMenu · Goal 入口显隐', () => {
  beforeEach(() => {
    useChatStore.setState({
      settings: { language: 'zh', browserUse: { enabled: false }, computerUse: false } as never,
      sessions: [],
      ui: {},
      codexCatalog: [],
      kimiModels: [],
      claudeModelLabels: {},
      ompCatalog: null,
      efforts: {},
    });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('共享菜单归属未收录 Goal：+ 菜单完全不渲染 Goal 项', () => {
    const { container } = mount(menuUi(false));
    openMenu(container);
    expect(container.textContent ?? '').not.toContain('目标');
    const labels = Array.from(container.querySelectorAll('button')).map((b) => b.textContent ?? '');
    expect(labels.some((l) => l.includes('Goal'))).toBe(false);
  });

  it('共享菜单归属收录 Goal：+ 菜单出现 Goal 项且可点', () => {
    const { container } = mount(menuUi(true));
    openMenu(container);
    const goalBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('目标'),
    );
    expect(goalBtn).toBeTruthy();
    act(() => {
      goalBtn?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
  });
});
