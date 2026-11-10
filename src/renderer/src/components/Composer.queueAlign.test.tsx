// @vitest-environment jsdom
/**
 * 桌面 QueuePanel 右侧对齐规格（契约 542 五槽网格）。
 *
 * 旧口径守的是「头部折叠箭头 20px 插槽中心 === 队列项垃圾桶 20px 插槽中心」——
 * 那是「箭头在行尾、行内动作也在行尾」的旧结构下的一种局部凑法，代价是队列行用
 * `px-3`（12px）而其它行条用 `pr-8`，右缘跨行条凸出 20px。
 *
 * 新口径：**右缘对齐优先**。折叠箭头进 16px 尾标槽（右缘 `R-32`），队列行同样
 * `pr-8`，行内动作（引导/编辑/删除）作为最后一簇贴同一条 `R-32` 竖线。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { TopRails } from './Composer';
import { RAIL_RIGHT_SLOT_PX, RAIL_TRAIL_SLOT_PX } from './railLayout';
import { spacePx, widthPx } from '../test-utils/spacing';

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

describe('桌面 QueuePanel 右侧与其它行条同一条 R-32 竖线', () => {
  it('折叠箭头进 16px 尾标槽（右缘 32），队列行同样 pr-8', async () => {
    const host = await mount();

    const header = host.querySelector('[data-rail-header]') as HTMLElement;
    expect(header, '队列主行经行壳渲染').toBeTruthy();
    // 右缘 = 隐藏槽 32px（本行条不可隐藏，但槽位仍保留）
    expect(spacePx(header.className, 'pr')).toBe(RAIL_RIGHT_SLOT_PX);

    const trail = header.querySelector('[data-rail-trail]') as HTMLElement;
    expect(trail, '主行尾标槽存在').toBeTruthy();
    expect(widthPx(trail.className)).toBe(RAIL_TRAIL_SLOT_PX);
    expect(trail.querySelector('svg.lucide-chevron-right')).toBeTruthy();

    // 队列项行：同一行壳（pl-3 / pr-8），行首 16px 图标槽
    const queueRow = host.querySelector('.queue-row-in') as HTMLElement;
    expect(queueRow, '队列项行存在').toBeTruthy();
    expect(spacePx(queueRow.className, 'pl')).toBe(12);
    expect(spacePx(queueRow.className, 'pr')).toBe(RAIL_RIGHT_SLOT_PX);
    expect(queueRow.firstElementChild?.getAttribute('data-rail-lead')).not.toBeNull();

    // 行内动作（引导/编辑/删除）仍是 20px 图标槽，贴同一条右缘
    const trashBtn = queueRow.querySelector('button[aria-label="删除"]') as HTMLElement;
    expect(trashBtn).toBeTruthy();
    expect(trashBtn.className).toContain('h-5');
    expect(trashBtn.className).toContain('w-5');
    const editBtn = queueRow.querySelector('button[aria-label="编辑（回填输入框）"]') as HTMLElement;
    expect(editBtn.className).toContain('h-5');
    const steerBtn = queueRow.querySelector('button[aria-label^="引导"]') as HTMLElement;
    expect(steerBtn.className).toContain('h-5');
  });
});
