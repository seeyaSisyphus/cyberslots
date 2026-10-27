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

async function mount(): Promise<HTMLElement> {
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
  // ScheduledView 走 window scope root / body portal；查询用 document.body。
  return document.body;
}

beforeEach(() => {
  tasks = [];
  stubBridge();
  useChatStore.setState({
    cronOpen: true,
    cronTasks: [],
    cronRuns: [],
    cronEditTask: null,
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

describe('ScheduledView 任务行启停开关的适用面', () => {
  it('纯手动任务（无 cron 无 onceAt）：不渲染无作用的启停开关，改说明「无触发计划」', async () => {
    tasks = [task({})];
    useChatStore.setState({ cronTasks: tasks });
    const container = await mount();
    expect(container.querySelector('button.h-4.w-7')).toBeNull();
    // 静态标记（span 非 button）+ 调度 chip 明示「手动」；说明文字在 Tip 里（悬停才挂载）
    expect(container.querySelector('span.h-4.w-7')).not.toBeNull();
    expect(container.textContent).toContain('手动');
  });

  it('有计划的任务：启停开关照常渲染（语义 = 自动调度）', async () => {
    tasks = [task({ crons: ['0 9 * * *'], cron: '0 9 * * *' })];
    useChatStore.setState({ cronTasks: tasks });
    const container = await mount();
    const toggle = container.querySelector('button.h-4.w-7');
    expect(toggle).not.toBeNull();
    expect(toggle!.getAttribute('aria-label')).toBe('关闭自动调度（仍可手动立即运行）');
  });
});
