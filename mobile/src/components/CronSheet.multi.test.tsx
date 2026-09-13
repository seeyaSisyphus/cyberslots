/**
 * @vitest-environment jsdom
 *
 * 多目标批量定时任务（手机端）回归：
 * 1. 任务列表行：合并 sessionId+sessionIds >1 → 「N 对话」徽标；进行中 run →
 *    行右侧 spinner + 已终态数/总数；最新 run → 「ok/total 成功 · N 失败 · 相对时间」摘要行；
 * 2. 摘要行点击 → RunDetailSheet 展开目标条目（状态/标题）与「重试失败项」；
 * 3. 编辑表单：绑定模式目标列表读取合并 sessionId+sessionIds，保存统一写回
 *    sessionIds 并清 sessionId（与桌面 submitPayload 同口径）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

class ResizeObserverStub {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;
Element.prototype.scrollTo = (): void => undefined;

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

vi.mock('../rpc/client', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../rpc/client')>();
  class RpcClientMock {
    call = vi.fn(async () => ({}));
    onEvent(): () => void { return () => undefined; }
    onState(): () => void { return () => undefined; }
    onRefresh(): () => void { return () => undefined; }
  }
  return { ...orig, RpcClient: RpcClientMock };
});

import CronSheet from './CronSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { CronRun, RemoteCronTask, SessionSummary } from '../rpc/protocol';

const mkSession = (over: Partial<SessionSummary>): SessionSummary => ({
  id: 's1',
  engine: 'codex',
  title: '会话',
  cwd: '',
  status: 'idle',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  updatedAt: 1,
  createdAt: 1,
  ...over,
} as SessionSummary);

const sessions: SessionSummary[] = [
  mkSession({ id: 's1', title: '订单服务重构', engine: 'codex', cwd: 'D:/a', chatMode: 'work', updatedAt: 3 }),
  mkSession({ id: 's2', title: '周报写作', engine: 'kimi', chatMode: 'chat', updatedAt: 2 }),
  mkSession({ id: 's3', title: '数据清洗脚本', engine: 'opencode', cwd: 'D:/b', chatMode: 'work', updatedAt: 1 }),
];

const multiTask: RemoteCronTask = {
  id: 't-multi',
  name: '批量巡检',
  cron: '0 9 * * *',
  crons: ['0 9 * * *'],
  prompt: '巡检',
  engine: 'codex',
  cwd: '',
  enabled: true,
  createdAt: 1,
  sessionIds: ['s1', 's2', 's3'],
};

const run: CronRun = {
  id: 'r1',
  taskId: 't-multi',
  firedAt: Date.now() - 7_200_000,
  trigger: 'schedule',
  status: 'partial',
  endedAt: Date.now() - 7_000_000,
  items: [
    { sessionId: 's1', status: 'done', startedAt: 1, endedAt: 61_000 },
    { sessionId: 's2', status: 'error', error: '引擎超时', startedAt: 1, endedAt: 31_000 },
    { sessionId: 's3', status: 'done', startedAt: 1, endedAt: 41_000 },
  ],
};

describe('CronSheet 多目标批量任务', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    (client.call as ReturnType<typeof vi.fn>).mockClear();
    useRemoteStore.setState({
      sessions: sessions as never,
      settings: {} as never,
      crons: [multiTask] as never,
      cronRuns: [run] as never,
    });
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
  });

  it('列表行：N 对话徽标 + 最近 run 摘要；点击摘要展开运行详情与重试入口', async () => {
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    expect(host.textContent).toContain('3 对话');
    expect(host.textContent).toContain('2/3 成功');
    expect(host.textContent).toContain('1 失败');

    // 点击摘要行 → RunDetailSheet（portal 挂 document.body）：目标条目状态 + 重试失败项按钮
    const summaryBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('2/3 成功'));
    expect(summaryBtn).toBeDefined();
    await act(async () => {
      summaryBtn!.click();
    });
    await act(async () => {});
    expect(document.body.textContent).toContain('订单服务重构');
    expect(document.body.textContent).toContain('重试失败项 (1)');
    await act(async () => root.unmount());
  });

  it('进行中 run：行右侧展示已终态数/总数进度', async () => {
    useRemoteStore.setState({
      cronRuns: [
        {
          id: 'r2',
          taskId: 't-multi',
          firedAt: Date.now() - 1000,
          trigger: 'manual',
          status: 'running',
          items: [
            { sessionId: 's1', status: 'done', startedAt: 1, endedAt: 2 },
            { sessionId: 's2', status: 'running', startedAt: 1 },
            { sessionId: 's3', status: 'pending' },
          ],
        } as CronRun,
      ] as never,
    });
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    expect(host.textContent).toContain('1/3');
    await act(async () => root.unmount());
  });

  it('编辑保存：读取合并 sessionId+sessionIds，统一写回 sessionIds 并清 sessionId', async () => {
    useRemoteStore.setState({
      crons: [{ ...multiTask, sessionId: 's1', sessionIds: ['s2'] }] as never,
    });
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    // 进入编辑：目标列表合并去重展示两个目标
    const editBtn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '编辑');
    await act(async () => {
      editBtn!.click();
    });
    await act(async () => {});
    expect(host.textContent).toContain('执行目标');
    expect(host.textContent).toContain('订单服务重构');
    expect(host.textContent).toContain('周报写作');
    expect(host.textContent).not.toContain('数据清洗脚本');

    // 提交（名称与 prompt 已有值可直接保存）
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
    expect(saveBtn).toBeDefined();
    await act(async () => {
      saveBtn!.click();
    });
    await act(async () => {});
    const saveCall = (client.call as ReturnType<typeof vi.fn>).mock.calls.find((c) => c[0] === 'cron.save');
    expect(saveCall).toBeDefined();
    const payload = (saveCall![1] as { task: RemoteCronTask }).task;
    expect(payload.sessionId).toBeUndefined();
    expect(payload.sessionIds).toEqual(['s1', 's2']);
    await act(async () => root.unmount());
  });

  it('switchEngine 模式下编辑保存：保留 modelId 与 effort 并写回载荷', async () => {
    useRemoteStore.setState({
      crons: [{ ...multiTask, sessionIds: ['s1', 's2'], switchEngine: 'omp', modelId: 'gemini-2.5-flash', effort: 'high' }] as never,
    });
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    const editBtn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '编辑');
    await act(async () => {
      editBtn!.click();
    });
    await act(async () => {});
    expect(host.textContent).toContain('统一切换到');
    expect(host.textContent).toContain('模型');

    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
    await act(async () => {
      saveBtn!.click();
    });
    await act(async () => {});
    interface CronSaveParams {
      task: RemoteCronTask;
    }
    const calls = vi.mocked(client.call).mock.calls;
    const saveCall = calls.find((c) => {
      if (c[0] !== 'cron.save') return false;
      const params = c[1] as CronSaveParams;
      return params?.task?.switchEngine === 'omp';
    });
    expect(saveCall).toBeDefined();
    const params = saveCall![1] as CronSaveParams;
    expect(params.task.switchEngine).toBe('omp');
    expect(params.task.modelId).toBe('gemini-2.5-flash');
    expect(params.task.effort).toBe('high');
    await act(async () => root.unmount());
  });

  it('中断恢复卡：interrupted run 常驻提示，「继续剩余 N 项」走 cron.trigger onlySessionIds', async () => {
    const interruptedRun: CronRun = {
      id: 'r-int',
      taskId: 't-multi',
      firedAt: Date.now() - 3_600_000,
      trigger: 'schedule',
      status: 'error',
      interrupted: true,
      endedAt: Date.now() - 3_500_000,
      items: [
        { sessionId: 's1', status: 'done' },
        { sessionId: 's2', status: 'error', error: '应用退出中断' },
        { sessionId: 's3', status: 'error', error: '应用退出中断' },
      ],
    };
    useRemoteStore.setState({ cronRuns: [interruptedRun] as never });
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {});
    expect(host.textContent).toContain('定时任务被中断');
    expect(host.textContent).toContain('已完成 1/3');
    const resumeBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('继续剩余 2 项'));
    expect(resumeBtn).toBeDefined();
    await act(async () => {
      resumeBtn!.click();
    });
    expect(
      vi.mocked(client.call).mock.calls.some((c) => c[0] === 'cron.trigger' && JSON.stringify(c[1]) === JSON.stringify({ id: 't-multi', onlySessionIds: ['s2', 's3'] })),
    ).toBe(true);
    await act(async () => root.unmount());
  });
});
