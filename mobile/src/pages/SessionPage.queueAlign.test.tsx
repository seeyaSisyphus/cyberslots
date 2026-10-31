// @vitest-environment jsdom
/**
 * SessionPage 等待发送队列最右侧中线对齐规格测试：
 *  - 队列列表容器挂载 no-scrollbar，防止出现滚动条破坏右侧对齐；
 *  - 头部折叠按钮（RailChevron）与队列项尾部删除垃圾桶（Trash2）均统一使用 h-5 w-5 定宽居中插槽；
 *  - 编辑、引导、撤回等右侧操作按钮全员统一 h-5 w-5，确保最右侧元素与折叠按钮严格同轴贯通。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import SessionPage from './SessionPage';
import { useRemoteStore, type QueuedMessage } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { SessionRuntimeView, SessionSummary } from '../rpc/protocol';

const SID = 's-align-test';

function seed(): void {
  useRemoteStore.setState({
    sessions: [
      {
        id: SID,
        engine: 'kimi',
        title: '测试对齐会话',
        status: 'running',
        updatedAt: 2000,
      } as unknown as SessionSummary,
    ],
    connState: 'ready',
    sessionsLoaded: true,
    crons: [],
    races: [],
    planDismissed: {},
    queues: {
      [SID]: [
        {
          id: 'q-align-1',
          text: '修改 commit 时间',
          createdAt: Date.now(),
          synced: true,
        } as QueuedMessage,
      ],
    },
    runtimeBySession: {
      [SID]: {
        models: { current: 'kimi-k1', available: ['kimi-k1'] },
        modes: { current: 'default', available: ['default'], planMode: false },
        capabilities: { steer: true, steerCancel: true },
      } as unknown as SessionRuntimeView,
    },
  });
}

const roots: Root[] = [];

describe('SessionPage · QueuePanel 最右侧垃圾桶与折叠按钮中线严格对齐', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useI18nStore.getState().setLocale('zh');
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    host.remove();
    localStorage.clear();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('列表容器挂载 no-scrollbar，折叠按钮与删除垃圾桶统一采用 h-5 w-5 定宽插槽', async () => {
    seed();
    const root = createRoot(host);
    roots.push(root);

    await act(async () => {
      root.render(<SessionPage sessionId={SID} />);
    });
    await act(async () => {
      vi.advanceTimersByTime(50);
    });

    // 1. 列表容器必须包含 no-scrollbar
    const listContainer = host.querySelector('.max-h-40.overflow-y-auto');
    expect(listContainer, '队列列表容器存在').toBeTruthy();
    expect(listContainer?.className, '内嵌滚动容器必须选边 no-scrollbar（契约 357）').toContain('no-scrollbar');

    // 2. 头部折叠箭头必须挂载 h-5 w-5 定宽居中插槽
    const collapseChevron = host.querySelector('.queue-bump span.h-5.w-5');
    expect(collapseChevron, '头部折叠按钮带有 h-5 w-5 插槽').toBeTruthy();

    // 3. 队列项右侧垃圾桶按钮必须为 h-5 w-5
    const trashBtn = host.querySelector('button[aria-label="删除"]');
    expect(trashBtn, '删除垃圾桶按钮存在').toBeTruthy();
    expect(trashBtn?.className, '删除垃圾桶必须为 h-5 w-5 保持居中同轴').toContain('h-5');
    expect(trashBtn?.className, '删除垃圾桶必须为 h-5 w-5 保持居中同轴').toContain('w-5');

    // 4. 编辑与引导按钮也必须统一为 h-5 w-5
    const editBtn = host.querySelector('button[aria-label="编辑"]');
    expect(editBtn?.className).toContain('h-5');
    expect(editBtn?.className).toContain('w-5');

    const steerBtn = host.querySelector('button[aria-label="引导"]');
    expect(steerBtn?.className).toContain('h-5');
    expect(steerBtn?.className).toContain('w-5');
  });
});
