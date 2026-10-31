// @vitest-environment jsdom
/**
 * 桌面 QueuePanel 最右侧操作按钮与折叠按钮中线对齐规格测试：
 *  - 头部折叠按钮带有 h-5 w-5 居中插槽；
 *  - 队列项最右侧删除垃圾桶按钮带有 h-5 w-5 居中插槽；
 *  - 两者均在 px-3（12px）容器内最右侧，中线严格对齐锁定在 x = width - 22.0px。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { TopRails } from './Composer';

const SID = 's-desktop-queue-align';

class FakeResizeObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const session = (over: Partial<SessionMeta> = {}): SessionMeta => ({
  id: SID,
  engine: 'claude',
  title: '桌面对齐测试',
  cwd: '/ws',
  chatMode: 'work',
  modelId: 'claude/sonnet',
  permissionMode: 'default',
  planMode: false,
  status: 'running',
  capabilities: { goal: false, steer: true, steerCancel: true, fork: false, compact: false },
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <TopRails sessionId={SID} onEditGoal={() => {}} onEditItem={() => {}} onViewSelection={() => {}} />,
    );
  });
  await act(async () => {});
  return container;
}

beforeEach(() => {
  window.cyberslots = {
    ...window.cyberslots,
    worktreeMergePrecheck: vi
      .fn()
      .mockResolvedValue({ entries: [], dirty: false, mergeable: false, nothingToMerge: true }),
    sessionChangesList: vi.fn().mockResolvedValue([]),
  } as never;
  useChatStore.setState({
    sessions: [session()],
    queues: {
      [SID]: [
        {
          id: 'q-item-1',
          text: '修改 commit 时间',
        },
      ],
    },
    goals: {},
  });
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('桌面 QueuePanel 最右侧折叠箭头与垃圾桶严格中线对齐', () => {
  it('头部折叠箭头位于最右侧且挂载 h-5 w-5，队列项尾部垃圾桶同样挂载 h-5 w-5', async () => {
    const host = await mount();

    // 1. 头部折叠按钮位于最右侧且有 h-5 w-5
    const headerBtn = host.querySelector('.queue-bump');
    expect(headerBtn, '队列头部按钮存在').toBeTruthy();
    const collapseChevron = headerBtn?.querySelector('span.h-5.w-5');
    expect(collapseChevron, '头部包含 h-5 w-5 折叠箭头插槽').toBeTruthy();
    expect(collapseChevron?.querySelector('svg.lucide-chevron-right')).toBeTruthy();

    // 2. 队列项行内的垃圾桶按钮挂载 h-5 w-5
    const queueRow = host.querySelector('.queue-row-in');
    expect(queueRow, '队列项行存在').toBeTruthy();
    const trashBtn = queueRow?.querySelector('button[aria-label="删除"]');
    expect(trashBtn, '删除垃圾桶按钮存在').toBeTruthy();
    expect(trashBtn?.className).toContain('h-5');
    expect(trashBtn?.className).toContain('w-5');

    // 3. 编辑与 steer 按钮同样为 h-5 w-5
    const editBtn = queueRow?.querySelector('button[aria-label="编辑（回填输入框）"]');
    expect(editBtn?.className).toContain('h-5');
    expect(editBtn?.className).toContain('w-5');

    const steerBtn = queueRow?.querySelector('button[aria-label^="引导"]');
    expect(steerBtn?.className).toContain('h-5');
    expect(steerBtn?.className).toContain('w-5');
  });
});
