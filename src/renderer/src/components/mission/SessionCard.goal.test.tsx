// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GoalInfo, SessionMeta } from '@shared/types';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import SessionCard from './SessionCard';

const roots: Root[] = [];
const initialState = useChatStore.getState();

const mockMeta = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's-goal-test-1',
  engine: 'codex',
  title: '引擎适配架构实施',
  createdAt: 1000,
  updatedAt: 2000,
  status: 'running',
  cwd: '/test/cyberslots',
  chatMode: 'work',
  modelId: 'gpt-4o',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  ...overrides,
});

async function mountCard(
  meta: SessionMeta,
  goal?: GoalInfo,
  usage?: { used: number; size: number },
): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    useChatStore.setState({
      goals: goal ? { [meta.id]: goal } : {},
      ui: {
        [meta.id]: {
          hydrated: true,
          messages: [],
          usage,
        } as unknown as SessionUiState,
      },
    });
    root.render(<SessionCard meta={meta} column="running" selected={false} hydrate={false} />);
  });
  return container;
}

describe('SessionCard Goal 预算条同轴中线对齐与契约 511 测试', () => {
  beforeEach(() => {
    useChatStore.setState(initialState, true);
    window.cyberslots = {
      ...window.cyberslots,
      sessionGoalControl: vi.fn().mockResolvedValue(undefined),
    } as unknown as typeof window.cyberslots;
  });

  afterEach(() => {
    while (roots.length > 0) {
      roots.pop()?.unmount();
    }
    document.body.innerHTML = '';
  });

  it('Goal 图标与上下文图标均包裹在 14px 定宽 RowIconSlot 中，同轴中线对齐', async () => {
    const goal: GoalInfo = {
      objective: '工程项和其他能做的，全部都处理好',
      status: 'active',
      tokensUsed: 0,
      timeUsedSeconds: 60,
    };
    const usage = { used: 4000, size: 8000 };

    const container = await mountCard(mockMeta(), goal, usage);

    // 验证 ContextRing（上下文环）为 h-3.5 w-3.5 14px 插槽
    const contextSvg = container.querySelector('svg[class*="-rotate-90"]');
    expect(contextSvg, '存在 ContextRing SVG').not.toBeNull();
    const contextSlot = contextSvg?.closest('span.h-3\\.5.w-3\\.5');
    expect(contextSlot, 'ContextRing 位于 14px 定宽居中插槽内').not.toBeNull();

    // 验证 Goal 行：首节点为 RowIconSlot，内含 Target 图标
    const goalText = container.querySelector('span.text-\\[11\\.5px\\]');
    expect(goalText?.textContent).toBe('工程项和其他能做的，全部都处理好');

    const goalRow = goalText?.parentElement;
    expect(goalRow?.className).toContain('flex items-center gap-2');

    const goalSlot = goalRow?.firstElementChild as HTMLElement;
    expect(goalSlot?.className).toContain('h-3.5 w-3.5');
    expect(goalSlot?.className).toContain('shrink-0');

    // 图标内部为 Target SVG（lucide-target）
    const targetIcon = goalSlot?.querySelector('svg.lucide-target');
    expect(targetIcon, 'Goal 图标采用 Target 矢量图标而不是 emoji').not.toBeNull();
    expect(targetIcon?.classList.contains('text-accent')).toBe(true);

    // 杜绝旧版缩进 8px 的内嵌背景框（bg-bg-hover/60）
    expect(container.querySelector('.bg-bg-hover\\/60')).toBeNull();
  });

  it('Goal 暂停态：图标变浅色 text-ink-faint，点击调用 sessionGoalControl resume', async () => {
    const goal: GoalInfo = {
      objective: '修复排版问题',
      status: 'paused',
      tokensUsed: 0,
      timeUsedSeconds: 120,
    };

    const container = await mountCard(mockMeta(), goal);

    const targetIcon = container.querySelector('svg.lucide-target');
    expect(targetIcon?.classList.contains('text-ink-faint')).toBe(true);

    // 点击继续运行按钮（内部含有 Play 图标）
    const playSvg = container.querySelector('svg.lucide-play');
    expect(playSvg).not.toBeNull();
    const resumeButton = playSvg?.closest('button');
    expect(resumeButton).not.toBeNull();
    await act(async () => {
      resumeButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    expect(window.cyberslots.sessionGoalControl).toHaveBeenCalledWith('s-goal-test-1', 'resume');
  });

  it('带有 tokenBudget 时：进度条行挂载 pl-[22px] 与契约 511 文字左缘同轴平齐', async () => {
    const goal: GoalInfo = {
      objective: '优化性能',
      status: 'active',
      tokensUsed: 1500,
      tokenBudget: 3000,
      timeUsedSeconds: 10,
    };

    const container = await mountCard(mockMeta(), goal);

    const progressBarRow = container.querySelector('div.pl-\\[22px\\]');
    expect(progressBarRow, 'token 水位进度条行具有 pl-[22px] 缩进').not.toBeNull();
    expect(progressBarRow?.textContent).toContain('1.5k/3k');
  });
});
