/**
 * @vitest-environment jsdom
 *
 * 自动任务行「上次」状态渲染（手机端）：无终态（历史「入库即排队」数据留下的
 * 有时间戳没结果）时不得留悬空「 · 」；有终态时照常渲染 ✓ 成功 / ✗ 失败。
 * 与桌面端 ScheduledView.lastRun.test.tsx 同口径（双端一致）。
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
import type { RemoteCronTask, SessionSummary } from '../rpc/protocol';

const session = {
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
} as SessionSummary;

/** 纯手动任务（无 crons 无 onceAt）+ 一次「入库即排队」留下的 lastRunAt。 */
function manualTask(over: Partial<RemoteCronTask>): RemoteCronTask {
  return {
    id: 't1',
    name: '2',
    cron: '',
    crons: [],
    prompt: '干活',
    engine: 'codex',
    cwd: '',
    enabled: true,
    createdAt: 1,
    sessionId: 's1',
    lastRunAt: 1789713382122,
    ...over,
  };
}

async function render(task: RemoteCronTask): Promise<HTMLDivElement> {
  useRemoteStore.setState({ sessions: [session] as never, settings: {} as never, crons: [task] as never, cronRuns: [] as never });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<CronSheet open={true} onClose={() => undefined} />);
  });
  await act(async () => {});
  return host;
}

describe('CronSheet 自动任务行「上次」状态', () => {
  let hosts: HTMLDivElement[] = [];

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    (client.call as ReturnType<typeof vi.fn>).mockClear();
  });

  afterEach(() => {
    for (const h of hosts) h.remove();
    hosts = [];
  });

  it('无终态：只渲染时间，不留悬空「 · 」，也不出现成功/失败', async () => {
    const host = await render(manualTask({}));
    hosts.push(host);
    // 定位「上次」那一行本身（不能拿整棵树的 textContent 判尾，后面还有 prompt/附件等兄弟节点）。
    const line = [...host.querySelectorAll('div')].find((d) => d.textContent?.startsWith('上次'));
    expect(line).toBeDefined();
    expect(line!.textContent).not.toContain('成功');
    expect(line!.textContent).not.toContain('失败');
    expect(line!.textContent!.trim().endsWith('·')).toBe(false);
  });

  it('lastResult=ok → 渲染「· ✓ 成功」', async () => {
    const host = await render(manualTask({ lastResult: 'ok' }));
    hosts.push(host);
    expect(host.textContent).toContain('✓ 成功');
  });

  it('lastResult=error → 渲染「· ✗ 失败」', async () => {
    const host = await render(manualTask({ lastResult: 'error' }));
    hosts.push(host);
    expect(host.textContent).toContain('✗ 失败');
  });
});
