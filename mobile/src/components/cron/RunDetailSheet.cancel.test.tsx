/**
 * @vitest-environment jsdom
 *
 * RunDetailSheet 取消剩余交互状态机测试：
 * 1. running 且 pendingCount > 0 → 显示可点击按钮「取消剩余」；
 * 2. running 且 pendingCount === 0 且 canceledCount > 0（已成功取消剩余项，但在途项仍在跑）→ 原地切换为只读「已取消剩余」；
 * 3. running 且 pendingCount === 0 且 canceledCount === 0（初始无排队项，全并发在途）→ 不渲染任何取消按钮或指示；
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { RunDetailSheet } from './RunDetailSheet';
import { useRemoteStore } from '../../store/remoteStore';
import { useI18nStore } from '../../i18n';
import type { CronRun, CronRunItem, RemoteCronTask, SessionSummary } from '../../rpc/protocol';

const mkSession = (id: string, title: string): SessionSummary =>
  ({
    id,
    engine: 'codex',
    title,
    cwd: '',
    status: 'idle',
    chatMode: 'chat',
    modelId: '',
    permissionMode: 'default',
    planMode: false,
    pinned: false,
    updatedAt: 1,
    createdAt: 1,
  }) as SessionSummary;

const task: RemoteCronTask = {
  id: 't-cancel',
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

function mkRun(status: CronRun['status'], items: CronRunItem[]): CronRun {
  return {
    id: 'r1',
    taskId: task.id,
    firedAt: Date.now() - 60_000,
    trigger: 'schedule',
    status,
    items,
  };
}

describe('RunDetailSheet 取消剩余状态机', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      sessions: [mkSession('s1', '目标一'), mkSession('s2', '目标二'), mkSession('s3', '目标三')] as never,
      cronRuns: [] as never,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    if (root) {
      act(() => root!.unmount());
      root = null;
    }
    host.remove();
    document.body.textContent = '';
  });

  it('阶段 1：运行中且有待执行项（pending > 0）时，展示可操作的「取消剩余」按钮', async () => {
    useRemoteStore.setState({
      cronRuns: [
        mkRun('running', [
          { sessionId: 's1', status: 'running' },
          { sessionId: 's2', status: 'pending' },
          { sessionId: 's3', status: 'pending' },
        ]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});

    const text = document.body.textContent ?? '';
    expect(text).toContain('取消剩余');
    expect(text).not.toContain('已取消剩余');
    const cancelBtn = Array.from(document.body.querySelectorAll('button')).find((b) => b.textContent?.includes('取消剩余'));
    expect(cancelBtn).not.toBeUndefined();
  });

  it('阶段 2：运行中且无待执行项但有已取消项（pending === 0 且 canceled > 0），原地转为只读「已取消剩余」', async () => {
    useRemoteStore.setState({
      cronRuns: [
        mkRun('running', [
          { sessionId: 's1', status: 'running' },
          { sessionId: 's2', status: 'canceled', error: '已取消' },
          { sessionId: 's3', status: 'canceled', error: '已取消' },
        ]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});

    const text = document.body.textContent ?? '';
    expect(text).toContain('已取消剩余');
    // 不能再出现可操作的「取消剩余」按钮
    const allButtons = Array.from(document.body.querySelectorAll('button')).map((b) => b.textContent?.trim());
    expect(allButtons).not.toContain('取消剩余');
  });

  it('边界 1：运行中但全在跑（pending === 0 且 canceled === 0），既不渲染「取消剩余」也不渲染「已取消剩余」', async () => {
    useRemoteStore.setState({
      cronRuns: [
        mkRun('running', [
          { sessionId: 's1', status: 'running' },
          { sessionId: 's2', status: 'running' },
        ]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});

    const text = document.body.textContent ?? '';
    expect(text).not.toContain('取消剩余');
    expect(text).not.toContain('已取消剩余');
  });

  it('阶段 3：Run 终态（status !== running）全部隐退', async () => {
    useRemoteStore.setState({
      cronRuns: [
        mkRun('canceled', [
          { sessionId: 's1', status: 'done' },
          { sessionId: 's2', status: 'canceled', error: '已取消' },
        ]),
      ] as never,
    });
    root = createRoot(host);
    await act(async () => {
      root!.render(<RunDetailSheet open={true} task={task} onClose={() => undefined} />);
    });
    await act(async () => {});

    const text = document.body.textContent ?? '';
    expect(text).not.toContain('取消剩余');
    expect(text).not.toContain('已取消剩余');
  });
});
