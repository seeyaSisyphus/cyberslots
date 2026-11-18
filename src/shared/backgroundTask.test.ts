import { describe, expect, it } from 'vitest';

import {
  backgroundTaskSignature,
  countRunningSwarmTasks,
  isActiveBackgroundTask,
  isGenericBackgroundTask,
  isTerminalBackgroundTaskStatus,
  visibleBackgroundTasks,
  type BackgroundTaskStatus,
  type BackgroundTaskView,
} from './backgroundTask';

function task(overrides: Partial<BackgroundTaskView> & Pick<BackgroundTaskView, 'id'>): BackgroundTaskView {
  return {
    engine: 'omp',
    kind: 'job',
    status: 'running',
    title: `task-${overrides.id}`,
    updatedAt: 1000,
    cancellable: true,
    tracking: 'live',
    source: 'engine',
    ...overrides,
  };
}

describe('isTerminalBackgroundTaskStatus / isActiveBackgroundTask', () => {
  it('终态集合恰好是 completed/failed/canceled/timed_out/lost', () => {
    const terminal: BackgroundTaskStatus[] = ['completed', 'failed', 'canceled', 'timed_out', 'lost'];
    const active: BackgroundTaskStatus[] = ['pending', 'running', 'waiting', 'stopping'];
    for (const status of terminal) {
      expect(isTerminalBackgroundTaskStatus(status)).toBe(true);
      expect(isActiveBackgroundTask({ status })).toBe(false);
    }
    for (const status of active) {
      expect(isTerminalBackgroundTaskStatus(status)).toBe(false);
      expect(isActiveBackgroundTask({ status })).toBe(true);
    }
  });
});

describe('backgroundTaskSignature', () => {
  it('与任务数组顺序无关', () => {
    const a = task({ id: 'a', kind: 'shell', status: 'running' });
    const b = task({ id: 'b', kind: 'subagent', status: 'completed' });
    expect(backgroundTaskSignature([a, b])).toBe(backgroundTaskSignature([b, a]));
  });

  it('progress / updatedAt / elapsedMs / outputTail 变化不改变签名', () => {
    const before = task({ id: 'a', status: 'running' });
    const after: BackgroundTaskView = {
      ...before,
      updatedAt: 9999,
      elapsedMs: 8888,
      progressText: '70%',
      lastEvent: 'chunk-70',
      eventCount: 70,
      outputTail: ['line-1', 'line-2'],
    };
    expect(backgroundTaskSignature([after])).toBe(backgroundTaskSignature([before]));
  });

  it('id / kind / status 任一变化都会改变签名', () => {
    const base = task({ id: 'a', kind: 'shell', status: 'running' });
    expect(backgroundTaskSignature([{ ...base, id: 'b' }])).not.toBe(backgroundTaskSignature([base]));
    expect(backgroundTaskSignature([{ ...base, kind: 'subagent' }])).not.toBe(
      backgroundTaskSignature([base]),
    );
    expect(backgroundTaskSignature([{ ...base, status: 'completed' }])).not.toBe(
      backgroundTaskSignature([base]),
    );
  });

  it('空数组 → 空串', () => {
    expect(backgroundTaskSignature([])).toBe('');
  });
});

describe('visibleBackgroundTasks', () => {
  it('活跃任务始终可见，与时间无关', () => {
    const running = task({ id: 'a', status: 'running', updatedAt: 0 });
    expect(visibleBackgroundTasks([running], 10_000_000)).toEqual([running]);
  });

  it('终态任务在默认 5s 保留窗口内可见，超出即隐藏', () => {
    const done = task({ id: 'a', status: 'completed', updatedAt: 1000, endedAt: 1000 });
    expect(visibleBackgroundTasks([done], 1000 + 4999)).toEqual([done]);
    expect(visibleBackgroundTasks([done], 1000 + 5001)).toEqual([]);
  });

  it('endedAt 缺省时回落 updatedAt', () => {
    const done = task({ id: 'a', status: 'failed', updatedAt: 2000, endedAt: undefined });
    expect(visibleBackgroundTasks([done], 2000 + 100)).toEqual([done]);
    expect(visibleBackgroundTasks([done], 2000 + 6000)).toEqual([]);
  });

  it('自定义保留窗口', () => {
    const done = task({ id: 'a', status: 'canceled', updatedAt: 1000, endedAt: 1000 });
    expect(visibleBackgroundTasks([done], 2500, 1000)).toEqual([]);
    expect(visibleBackgroundTasks([done], 1500, 1000)).toEqual([done]);
  });

  it('保留输入顺序', () => {
    const a = task({ id: 'a', status: 'running' });
    const b = task({ id: 'b', status: 'running' });
    expect(visibleBackgroundTasks([b, a], 0).map((t) => t.id)).toEqual(['b', 'a']);
  });

  it('isGenericBackgroundTask 排除 workflow、tower-worker 与 swarm-worker（由专属行条承载）', () => {
    expect(isGenericBackgroundTask({ kind: 'subagent', detail: { agentType: 'explore' } })).toBe(true);
    expect(isGenericBackgroundTask({ kind: 'workflow' })).toBe(false);
    expect(isGenericBackgroundTask({ kind: 'subagent', detail: { agentType: 'tower-worker' } })).toBe(false);
    expect(isGenericBackgroundTask({ kind: 'subagent', detail: { agentType: 'swarm-worker' } })).toBe(false);
  });

  it('countRunningSwarmTasks 只统计 status=running 的 swarm-worker 条目', () => {
    expect(countRunningSwarmTasks(undefined)).toBe(0);
    expect(countRunningSwarmTasks([])).toBe(0);
    expect(
      countRunningSwarmTasks([
        { status: 'running', detail: { agentType: 'swarm-worker' } },
        { status: 'completed', detail: { agentType: 'swarm-worker' } },
        { status: 'running', detail: { agentType: 'tower-worker' } },
        { status: 'running', detail: { agentType: 'explore' } },
        { status: 'running', detail: { agentType: 'swarm-worker' } },
      ]),
    ).toBe(2);
  });
});
