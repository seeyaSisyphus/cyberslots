/**
 * @vitest-environment jsdom
 *
 * 自动任务行「上次」状态渲染（手机端）：无终态（历史「入库即排队」数据留下的
 * 有时间戳没结果）时不得留悬空「 · 」；有终态时照常渲染 ✓ 成功 / ✗ 失败。
 * 与桌面端 ScheduledView.lastRun.test.tsx 同口径（双端一致）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';



vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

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

/** 模块级持有已挂载的 root：afterEach 先卸载再清场（防 React 在删 portal 容器时抛 NotFoundError）。 */
const roots: Root[] = [];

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
  roots.push(root);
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
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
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

  it('lastResult=ok → 渲染「· 成功」', async () => {
    const host = await render(manualTask({ lastResult: 'ok' }));
    hosts.push(host);
    expect(host.textContent).toContain('· 成功');
  });

  it('lastResult=error → 渲染「· 失败」', async () => {
    const host = await render(manualTask({ lastResult: 'error' }));
    hosts.push(host);
    expect(host.textContent).toContain('· 失败');
  });

  it('英文界面：整行走 i18n（此前硬编码中文，英文用户看到「上次 … · ✓ 成功」）', async () => {
    useI18nStore.setState({ locale: 'en' });
    const host = await render(manualTask({ lastResult: 'ok' }));
    hosts.push(host);
    expect(host.textContent).toContain('Last run');
    expect(host.textContent).toContain('· Success');
    expect(host.textContent).not.toContain('上次');
    expect(host.textContent).not.toContain('成功');
  });
});

describe('CronSheet 任务行启停开关的适用面', () => {
  let hosts: HTMLDivElement[] = [];

  beforeEach(() => {
    // 上一个 describe 的英文用例会把 locale 留在 en，这里显式钉回中文。
    useI18nStore.setState({ locale: 'zh' });
  });

  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    for (const h of hosts) h.remove();
    hosts = [];
  });

  it('纯手动任务：不渲染无作用的启停开关，改常驻小字说明「无触发计划」', async () => {
    const host = await render(manualTask({}));
    hosts.push(host);
    expect(host.querySelector('button.h-4.w-7')).toBeNull();
    expect(host.textContent).toContain('无触发计划');
  });

  it('有计划的任务：启停开关照常渲染（语义 = 自动调度）', async () => {
    const host = await render(manualTask({ cron: '0 9 * * *', crons: ['0 9 * * *'] }));
    hosts.push(host);
    const toggle = host.querySelector('button.h-4.w-7');
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute('aria-label')).toBe('关闭自动调度（仍可手动立即运行）');
  });
});
