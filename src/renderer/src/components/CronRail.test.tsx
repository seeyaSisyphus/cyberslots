// @vitest-environment jsdom
/**
 * CronRail 行条测试（对话内「自动任务去向」，fork / 切引擎产物）：
 * 1. 未表态 + 候选实时存在 → 一行标题 + 「处理」；展开列出任务与三个动作；
 * 2. 已表态（decision 落定）→ 不渲染；
 * 3. 候选已被别的分支取走 / 任务已删 → 不渲染（rail 自动收起）；
 * 4. 候选含一次性任务 → 「复制一份」禁用（复制会双触发）；
 * 5. 点「移动到本对话」→ 主进程 cronRailAct(sessionId, 'move')，落定后行条消失。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CronRailActResult } from '@shared/ipc';
import type { CronTask, SessionMeta } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import { resetInteractionStateForTest } from '../store/interactionStateStore';
import CronRail from './CronRail';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

async function mount(sessionId = 's-child'): Promise<HTMLDivElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<CronRail sessionId={sessionId} />);
  });
  return container;
}

const sessionMeta = (over: Partial<SessionMeta>): SessionMeta => ({
  id: 's-child',
  engine: 'omp',
  title: '切引擎后的会话',
  cwd: 'C:/repo',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
  ...over,
});

const task = (over: Partial<CronTask>): CronTask => ({
  id: 't1',
  name: '每日巡检',
  cron: '0 9 * * *',
  prompt: '巡检',
  engine: 'codex',
  cwd: 'C:/repo',
  enabled: true,
  createdAt: 1,
  sessionId: 's-src',
  ...over,
});

const ok = (over: Partial<CronRailActResult> = {}): CronRailActResult => ({
  applied: [],
  skipped: [],
  remaining: [],
  resolved: true,
  ...over,
});

const mockRailAct = vi.fn();
const mockCronList = vi.fn();

beforeEach(() => {
  // 展开偏好按会话持久化在 Zustand，逐用例清账，避免上一个用例留下的展开态。
  resetInteractionStateForTest();
  mockRailAct.mockReset();
  mockCronList.mockReset();
  mockCronList.mockResolvedValue([]);
  useChatStore.setState({
    activeSessionId: 's-child',
    sessions: [
      sessionMeta({}),
      sessionMeta({ id: 's-src', engine: 'codex', cronRail: undefined }),
    ],
  });
  window.cyberslots = {
    ...window.cyberslots,
    cronRailAct: mockRailAct,
    cronList: mockCronList,
  };
});

afterEach(async () => {
  for (const r of roots.splice(0)) await act(async () => r.unmount());
  for (const c of containers.splice(0)) c.remove();
});

describe('CronRail', () => {
  it('未表态且有候选：一行摘要 + 展开后三个动作', async () => {
    useChatStore.setState({
      sessions: [
        sessionMeta({ cronRail: { from: 's-src', taskIds: ['t1', 't2'] } }),
        sessionMeta({ id: 's-src', engine: 'codex' }),
      ],
      cronTasks: [task({}), task({ id: 't2', name: '周报汇总' })],
    });
    const container = await mount();
    expect(container.textContent).toContain('原对话有 2 个自动任务');
    expect(container.textContent).toContain('处理');

    // P0 回归锚点（2026-11-11 二审）：「处理」曾是**主行按钮内部**的按钮 → React 报
    // validateDOMNesting，且点击冒泡触发同一个 `setOpen(v => !v)` 两次、正负抵消，
    // 表现为「点了永远展不开」。现在 actions 是主行按钮的平级兄弟。
    expect(container.querySelector('button button'), '<button> 不得嵌套').toBeNull();
    const toggle = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('处理'))!;
    const headerToggle = container.querySelector('[data-rail-header] button[aria-expanded]') as HTMLButtonElement;
    expect(headerToggle.getAttribute('aria-expanded')).toBe('false');
    await act(async () => toggle.click());
    // 关键：点「处理」必须真的把行条展开（而不是被冒泡抵消）
    expect(headerToggle.getAttribute('aria-expanded')).toBe('true');
    expect(container.textContent).toContain('每日巡检');
    expect(container.textContent).toContain('移动到本对话');
    expect(container.textContent).toContain('复制一份');
    expect(container.textContent).toContain('保持原样');
    // 跨引擎提示：源 codex → 目标 omp
    expect(container.textContent).toContain('迁移后按本对话引擎');
  });

  it('已表态（decision 落定）：不渲染', async () => {
    useChatStore.setState({
      sessions: [
        sessionMeta({ cronRail: { from: 's-src', taskIds: ['t1'], decision: 'keep', at: 2 } }),
        sessionMeta({ id: 's-src' }),
      ],
      cronTasks: [task({})],
    });
    const container = await mount();
    expect(container.innerHTML).toBe('');
  });

  it('候选已被别的分支取走：不渲染（rail 自动收起）', async () => {
    useChatStore.setState({
      sessions: [
        sessionMeta({ cronRail: { from: 's-src', taskIds: ['t1'] } }),
        sessionMeta({ id: 's-src' }),
      ],
      cronTasks: [task({ sessionId: 's-other' })],
    });
    const container = await mount();
    expect(container.innerHTML).toBe('');
  });

  it('含一次性任务：复制禁用并给出原因', async () => {
    useChatStore.setState({
      sessions: [
        sessionMeta({ cronRail: { from: 's-src', taskIds: ['t1', 't2'] } }),
        sessionMeta({ id: 's-src', engine: 'omp' }),
      ],
      cronTasks: [task({}), task({ id: 't2', name: '上线提醒', cron: '', onceAt: Date.now() + 3_600_000 })],
    });
    const container = await mount();
    const toggle = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('处理'))!;
    await act(async () => toggle.click());
    const copyBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '复制一份') as HTMLButtonElement;
    expect(copyBtn.disabled).toBe(true);
    expect(container.textContent).toContain('含一次性任务');
  });

  it('点移动：调用主进程 railAct；落定后行条消失', async () => {
    useChatStore.setState({
      sessions: [
        sessionMeta({ cronRail: { from: 's-src', taskIds: ['t1'] } }),
        sessionMeta({ id: 's-src', engine: 'codex' }),
      ],
      cronTasks: [task({})],
    });
    mockRailAct.mockImplementation(async () => {
      // 主进程落定后推 session.meta patch：这里直接模拟最终 meta 状态
      useChatStore.setState({
        sessions: [
          sessionMeta({ cronRail: { from: 's-src', taskIds: ['t1'], decision: 'move', at: 3 } }),
          sessionMeta({ id: 's-src', engine: 'codex' }),
        ],
      });
      return ok({ applied: ['t1'], resolved: true });
    });
    const container = await mount();
    const toggle = [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('处理'))!;
    await act(async () => toggle.click());
    const moveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === '移动到本对话')!;
    await act(async () => {
      moveBtn.click();
    });
    expect(mockRailAct).toHaveBeenCalledWith('s-child', 'move');
    expect(container.innerHTML).toBe('');
  });
});
