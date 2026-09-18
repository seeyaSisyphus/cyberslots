// @vitest-environment jsdom
/**
 * ScheduledView 任务行「上次运行」状态渲染测试：
 * 1. lastResult 为 undefined（历史「入库即排队」数据留下的有时间戳没终态）
 *    → 只渲染时间，不得臆断成红色「失败」；
 * 2. lastResult='ok' / 'error' → 照常渲染「成功」/「失败」。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CronTask } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import ScheduledView from './ScheduledView';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];
let tasks: CronTask[] = [];

/** IPC 桥兜底：只关心渲染分支，未显式桩掉的方法统一返回空数组。 */
function stubBridge(): void {
  const base: Record<string, unknown> = {
    cronList: async () => tasks,
    cronRunsList: async () => [],
    onCronChanged: () => () => undefined,
    onCronRunsChanged: () => () => undefined,
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
}

function task(over: Partial<CronTask>): CronTask {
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
    lastRunAt: 1789713382122,
    ...over,
  };
}

async function mount(): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<ScheduledView />);
  });
  await act(async () => {
    await Promise.resolve();
  });
  return container;
}

beforeEach(() => {
  tasks = [];
  stubBridge();
  useChatStore.setState({
    cronOpen: true,
    cronTasks: [],
    cronRuns: [],
    cronEditTask: null,
    cronPrefill: null,
    cronAttachSessionId: null,
    cronListSessionId: null,
    sessions: [],
  });
});

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  for (const el of containers.splice(0)) el.remove();
});

describe('ScheduledView 任务行「上次运行」状态', () => {
  it('无终态时不臆断成失败：只渲染时间，不出现「失败」', async () => {
    tasks = [task({ lastResult: undefined })];
    useChatStore.setState({ cronTasks: tasks });
    const container = await mount();
    expect(container.textContent).toContain('上次运行');
    expect(container.textContent).not.toContain('失败');
  });

  it('lastResult=ok → 渲染「成功」', async () => {
    tasks = [task({ lastResult: 'ok' })];
    useChatStore.setState({ cronTasks: tasks });
    const container = await mount();
    expect(container.textContent).toContain('成功');
    expect(container.textContent).not.toContain('失败');
  });

  it('lastResult=error → 渲染「失败」', async () => {
    tasks = [task({ lastResult: 'error' })];
    useChatStore.setState({ cronTasks: tasks });
    const container = await mount();
    expect(container.textContent).toContain('失败');
  });
});
