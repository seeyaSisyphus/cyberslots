// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { PlanEntry, SessionMeta, UnifiedMessage } from '@shared/types';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import SessionCard, { type SessionCardProps } from './SessionCard';

const roots: Root[] = [];
const initialState = useChatStore.getState();

const mockMeta = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's-status-1',
  engine: 'kimi',
  title: '完成状态测试',
  createdAt: 1000,
  updatedAt: 2000,
  status: 'idle',
  cwd: '/mock/path',
  chatMode: 'work',
  modelId: 'kimi-k1.5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  ...overrides,
});

async function mountCard(
  meta: SessionMeta,
  column: SessionCardProps['column'] = 'done',
  entries?: PlanEntry[],
): Promise<HTMLDivElement> {
  const messages: UnifiedMessage[] = entries ? [{
    kind: 'plan', id: 'plan-1', turnId: 1, createdAt: 1500, entries,
  }] : [];
  useChatStore.setState({
    ui: { [meta.id]: { hydrated: true, messages } as SessionUiState },
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<SessionCard meta={meta} column={column} selected={false} hydrate={true} />);
  });
  return container;
}

function badge(container: HTMLElement): HTMLSpanElement {
  const found = container.querySelector<HTMLSpanElement>('span.flex.shrink-0.items-center.gap-1');
  expect(found).not.toBeNull();
  return found!;
}

function expectDone(container: HTMLElement): void {
  const status = badge(container);
  expect(status.textContent).toBe('已完成');
  expect(status.classList.contains('text-ok')).toBe(true);
  expect(status.querySelector('span.rounded-full')?.classList.contains('bg-ok')).toBe(true);
  expect(status.classList.contains('text-ink-faint')).toBe(false);
}

describe('SessionCard 完成徽章颜色契约', () => {
  beforeEach(() => {
    useChatStore.setState({
      ...initialState,
      settings: initialState.settings ? { ...initialState.settings, language: 'zh' } : null,
      ui: {}, sending: {}, dispatching: {}, goals: {}, lastActivity: {}, queues: {}, cancelling: {},
    });
  });

  afterEach(async () => {
    for (const root of roots) await act(async () => root.unmount());
    roots.length = 0;
    document.body.innerHTML = '';
    useChatStore.setState(initialState, true);
  });

  it.each(['idle', 'closed'] as const)('%s 在最近完成列的文字与圆点统一为绿色', async (status) => {
    expectDone(await mountCard(mockMeta({ status })));
  });

  it.each(['idle', 'closed'] as const)('%s 的未读黄点独立于绿色完成徽章且位于右侧淡出容器内', async (status) => {
    const container = await mountCard(mockMeta({ status, unread: true }));
    expectDone(container);
    const unreadDot = container.querySelector('span.rounded-full.bg-accent');
    expect(unreadDot).not.toBeNull();
    expect(badge(container).contains(unreadDot)).toBe(false);
    const fadeContainer = unreadDot?.closest('div.transition-opacity');
    expect(fadeContainer).not.toBeNull();
    expect(fadeContainer?.classList.contains('group-hover:opacity-0')).toBe(true);
  });

  it('已读完成卡没有未读黄点', async () => {
    const container = await mountCard(mockMeta({ status: 'closed', unread: false }));
    expectDone(container);
    expect(container.querySelector('span.rounded-full.bg-accent')).toBeNull();
  });

  it('进行中或后台任务运行中即使残留 unread=true 也不显示未读黄点', async () => {
    const runningCard = await mountCard(mockMeta({ status: 'running', unread: true }), 'running');
    expect(runningCard.querySelector('span.rounded-full.bg-accent')).toBeNull();

    useChatStore.setState({
      ui: { [ 's-status-1' ]: { hydrated: true, messages: [], bgPending: { alive: 1, pending: 0 } } as unknown as SessionUiState },
    });
    const bgContainer = document.createElement('div');
    document.body.appendChild(bgContainer);
    const bgRoot = createRoot(bgContainer);
    roots.push(bgRoot);
    await act(async () => {
      bgRoot.render(<SessionCard meta={mockMeta({ status: 'idle', unread: true })} column="running" selected={false} hydrate={true} />);
    });
    expect(bgContainer.querySelector('span.rounded-full.bg-accent')).toBeNull();
  });

  for (const status of ['idle', 'closed'] as const) {
    it.each([
      { name: '空 TODO', entries: [] },
      { name: '全部完成的 TODO', entries: [{ content: '已完成任务', status: 'completed' }] },
      { name: '仍有未完成 TODO', entries: [
        { content: '已完成任务', status: 'completed' },
        { content: '待处理任务', status: 'pending' },
        { content: '执行中任务', status: 'in_progress' },
      ] },
    ] satisfies { name: string; entries: PlanEntry[] }[])('%s $name 不改变完成徽章', async ({ entries }) => {
      expectDone(await mountCard(mockMeta({ status }), 'done', entries));
    });
  }

  it.each([
    { status: 'running', column: 'running', textClass: 'text-accent', icon: 'spinner' },
    { status: 'awaiting', column: 'inbox', textClass: 'text-warn', icon: 'question' },
    { status: 'error', column: 'interrupted', textClass: 'text-err', icon: 'bg-err' },
    { status: 'closed', column: 'interrupted', textClass: 'text-warn', icon: 'bg-warn', interrupted: { at: 2000 } },
  ] satisfies {
    status: SessionMeta['status']; column: SessionCardProps['column'];
    textClass: string; icon: string; interrupted?: SessionMeta['interrupted'];
  }[])('$status / $column 保留原状态颜色', async ({ status, column, textClass, icon, ...overrides }) => {
    const container = await mountCard(mockMeta({ status, ...overrides }), column);
    const statusBadge = badge(container);
    expect(statusBadge.classList.contains(textClass)).toBe(true);
    expect(statusBadge.classList.contains('text-ok')).toBe(false);
    expect(statusBadge.textContent).not.toBe('已完成');
    if (icon.startsWith('bg-')) {
      expect(statusBadge.querySelector('span.rounded-full')?.classList.contains(icon)).toBe(true);
    } else if (icon === 'question') {
      expect(statusBadge.querySelector('svg.animate-pulse')).not.toBeNull();
    } else {
      expect(statusBadge.querySelector('svg')).not.toBeNull();
    }
  });

  it('interrupted 卡片采用纵向 flex 布局并将「继续处理」按钮包在 mt-auto 底部容器中以对齐同排卡片', async () => {
    const container = await mountCard(
      mockMeta({ status: 'idle', interrupted: { at: 2000 } }),
      'interrupted',
    );
    const card = container.querySelector('[data-mc-card="s-status-1"]');
    expect(card).not.toBeNull();
    expect(card?.classList.contains('flex')).toBe(true);
    expect(card?.classList.contains('flex-col')).toBe(true);

    const resumeBtn = [...container.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('继续处理'),
    );
    expect(resumeBtn).toBeDefined();
    const footer = resumeBtn?.parentElement;
    expect(footer).not.toBeNull();
    expect(footer).not.toBe(card);
    expect(footer?.classList.contains('mt-auto')).toBe(true);
    expect(footer?.classList.contains('pt-2')).toBe(true);
  });
});
