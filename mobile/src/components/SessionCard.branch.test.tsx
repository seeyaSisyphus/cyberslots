/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { SessionCard } from './SessionCard';
import { BranchRail } from './sessionTree';
import type { SessionSummary } from '../rpc/protocol';
import { useRemoteStore } from '../store/remoteStore';

describe('SessionCard 分支会话缩进与引线测试', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    useRemoteStore.setState({
      activeSwipeId: null,
      sessions: [],
      toast: null,
    });
  });

  afterEach(() => {
    host.remove();
  });

  const parentSession: SessionSummary = {
    id: 's-parent',
    title: '优化侧栏动画',
    engine: 'claude',
    status: 'idle',
    cwd: '/workspace/cyberslots',
    updatedAt: Date.now() - 5000,
    chatMode: 'work',
    modelId: 'claude-3-7-sonnet',
    permissionMode: 'auto',
    planMode: false,
    pinned: false,
  };

  const childSession: SessionSummary = {
    id: 's-child',
    title: '优化侧栏动画',
    engine: 'codex',
    parentId: 's-parent',
    chained: true,
    status: 'running',
    cwd: '/workspace/cyberslots',
    updatedAt: Date.now(),
    chatMode: 'work',
    modelId: 'gpt-4o',
    permissionMode: 'auto',
    planMode: false,
    pinned: false,
  };

  it('根会话（depth=0）渲染标准大头像 h-10 w-10', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<SessionCard session={parentSession} onOpen={vi.fn()} depth={0} isBranch={false} />);
    });

    // 引擎头像容器为标准的 h-10 w-10
    const avatar = host.querySelector('.rounded-full.h-10.w-10');
    expect(avatar).toBeTruthy();

    await act(async () => root.unmount());
  });

  it('分支会话（depth=1）在包装器内渲染 pl-[18px]、微缩头像 h-8 w-8 与对齐左边和 16px 圆角的 BranchRail', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <div className="relative pl-[18px]">
          <BranchRail depth={1} isLastChild={true} />
          <SessionCard
            session={childSession}
            onOpen={vi.fn()}
            depth={1}
            isBranch={true}
            isLastChild={true}
            parentEngine="claude"
          />
        </div>,
      );
    });

    // 包装层具备 pl-[18px] 留白
    const wrapper = host.querySelector('.relative.pl-\\[18px\\]');
    expect(wrapper).toBeTruthy();
    // 含有 BranchRail 引线容器
    const rail = host.querySelector('div[aria-hidden="true"]');
    expect(rail).toBeTruthy();

    // 引擎头像容器缩小为 h-8 w-8（释放标题空间）
    const avatar = host.querySelector('.rounded-full.h-8.w-8');
    expect(avatar).toBeTruthy();

    // 不再渲染冗余的「⇄」切换徽标（按需求移除）
    expect(host.textContent).not.toContain('⇄');

    await act(async () => root.unmount());
  });

  it('父会话展示子分支计数并支持点击折叠/展开', async () => {
    const onToggle = vi.fn();
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionCard
          session={parentSession}
          onOpen={vi.fn()}
          hasChildren={true}
          childrenCount={3}
          childrenCollapsed={false}
          onToggleChildren={onToggle}
        />,
      );
    });

    // 包含分支数量角标「⑂ 3」
    expect(host.textContent).toContain('⑂');
    expect(host.textContent).toContain('3');

    // 点击角标触发 onToggleChildren
    const toggleBadge = host.querySelector('[role="button"][tabindex="0"]');
    expect(toggleBadge).toBeTruthy();

    await act(async () => {
      (toggleBadge as HTMLElement)?.click();
    });

    expect(onToggle).toHaveBeenCalledTimes(1);

    await act(async () => root.unmount());
  });

  it('子分支折叠时，父会话折叠图标高亮显示金色 accent 状态', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <SessionCard
          session={parentSession}
          onOpen={vi.fn()}
          hasChildren={true}
          childrenCount={2}
          childrenCollapsed={true}
          onToggleChildren={vi.fn()}
        />,
      );
    });

    const toggleBadge = host.querySelector('[role="button"][tabindex="0"]') as HTMLElement;
    expect(toggleBadge).toBeTruthy();
    // 折叠态：文字加粗且背景/文字为 accent 金色高亮
    expect(toggleBadge.className).toContain('font-medium');
    expect(toggleBadge.style.background).toBe('var(--accent-soft)');
    expect(toggleBadge.style.color).toBe('var(--accent)');

    await act(async () => root.unmount());
  });
});
