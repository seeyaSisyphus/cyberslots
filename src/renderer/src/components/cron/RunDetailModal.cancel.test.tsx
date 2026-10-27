// @vitest-environment jsdom
/**
 * RunDetailModal 取消剩余交互状态机测试（桌面端与移动端双端同构）：
 * 1. running 且 pendingCount > 0 → 显示可点击按钮「取消剩余」；
 * 2. running 且 pendingCount === 0 且 canceledCount > 0（已成功取消剩余项，但在途项仍在跑）→ 原地切换为只读「已取消剩余」；
 * 3. running 且 pendingCount === 0 且 canceledCount === 0（初始无排队项，全并发在途）→ 不渲染任何取消按钮或指示；
 * 4. run 终态（status !== 'running'）→ 取消相关按钮/提示全部隐退。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import React from 'react';

import type { CronRun, CronRunItem, CronTask } from '@shared/types';
import { reset } from '../../layers/layerStore';
import LayerRoot from '../../layers/LayerRoot';
import { useChatStore } from '../../store/chatStore';
import { RunDetailModal } from './RunDetailModal';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

function task(): CronTask {
  return {
    id: 't-cancel-desktop',
    name: '批量同步任务',
    cron: '0 9 * * *',
    crons: ['0 9 * * *'],
    prompt: '同步',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    sessionIds: ['s1', 's2', 's3'],
  };
}

function run(status: CronRun['status'], items: CronRunItem[]): CronRun {
  return {
    id: 'r1',
    taskId: 't-cancel-desktop',
    firedAt: 1_700_000_000_000,
    trigger: 'schedule',
    status,
    items,
  };
}

async function mount(status: CronRun['status'], items: CronRunItem[]): Promise<HTMLElement> {
  useChatStore.setState({
    cronRuns: [run(status, items)],
    sessions: [
      { id: 's1', title: '目标一', engine: 'codex' },
      { id: 's2', title: '目标二', engine: 'codex' },
      { id: 's3', title: '目标三', engine: 'codex' },
    ] as never,
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<LayerRoot scope="window" />);
  });
  await act(async () => {
    root.render(
      <>
        <LayerRoot scope="window" />
        <RunDetailModal open task={task()} onClose={() => undefined} />
      </>,
    );
  });
  await act(async () => {
    await Promise.resolve();
  });
  // 走 window scope root / body portal；查询用 document.body。
  return document.body;
}

beforeEach(() => {
  reset();
  useChatStore.setState({
    cronRuns: [],
    sessions: [],
  });
});

afterEach(() => {
  while (roots.length) {
    const root = roots.pop();
    act(() => root?.unmount());
  }
  while (containers.length) {
    containers.pop()?.remove();
  }
  document.body.textContent = '';
});

describe('RunDetailModal 取消剩余状态机（桌面端）', () => {
  it('阶段 1：运行中且有待执行项（pending > 0）时，展示可操作的「取消剩余」按钮', async () => {
    const container = await mount('running', [
      { sessionId: 's1', status: 'running' },
      { sessionId: 's2', status: 'pending' },
      { sessionId: 's3', status: 'pending' },
    ]);

    const text = container.textContent ?? '';
    expect(text).toContain('取消剩余');
    expect(text).not.toContain('已取消剩余');
    const cancelBtn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes('取消剩余'));
    expect(cancelBtn).not.toBeUndefined();
  });

  it('阶段 2：运行中且无待执行项但有已取消项（pending === 0 且 canceled > 0），原地转为只读「已取消剩余」', async () => {
    const container = await mount('running', [
      { sessionId: 's1', status: 'running' },
      { sessionId: 's2', status: 'canceled', error: '已取消' },
      { sessionId: 's3', status: 'canceled', error: '已取消' },
    ]);

    const text = container.textContent ?? '';
    expect(text).toContain('已取消剩余');
    const allButtons = Array.from(container.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(allButtons).not.toContain('取消剩余');
  });

  it('边界 1：运行中但全在跑（pending === 0 且 canceled === 0），既不渲染「取消剩余」也不渲染「已取消剩余」', async () => {
    const container = await mount('running', [
      { sessionId: 's1', status: 'running' },
      { sessionId: 's2', status: 'running' },
    ]);

    const text = container.textContent ?? '';
    expect(text).not.toContain('取消剩余');
    expect(text).not.toContain('已取消剩余');
  });

  it('阶段 3：Run 终态（status !== running）全部隐退', async () => {
    const container = await mount('canceled', [
      { sessionId: 's1', status: 'done' },
      { sessionId: 's2', status: 'canceled', error: '已取消' },
    ]);

    const text = container.textContent ?? '';
    expect(text).not.toContain('取消剩余');
    expect(text).not.toContain('已取消剩余');
  });

  it('root 路径：落在 window root、view reason、z-50 内联 zIndex', async () => {
    const container = await mount('running', [
      { sessionId: 's1', status: 'running' },
    ]);
    const surface = container.querySelector('[data-layer-source="cron.runDetail"]') as HTMLElement;
    const rootEl = container.querySelector('[data-layer-root="window"]') as HTMLElement;
    expect(surface).toBeTruthy();
    expect(surface.parentElement).toBe(rootEl);
    expect(surface.dataset.layerScope).toBe('window');
    expect(surface.dataset.layerPriority).toBe('50');
    expect(surface.dataset.layerAirspaceKind).toBe('view');
    expect(surface.dataset.layerLegacy).toBeUndefined();
    expect(surface.style.zIndex).toBe(
      String(50 * 100000 + Number(surface.dataset.layerSeq)),
    );
  });
});
