import { describe, expect, it } from 'vitest';

import {
  backgroundTaskSignature,
  countRunningSwarmTasks,
  isActiveBackgroundTask,
  isGenericBackgroundTask,
  isTerminalBackgroundTaskStatus,
  projectBackgroundActivity,
  shouldDeferTurnCompletion,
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

  it('空数组与全终态任务 → 空串，终态任务不计入混合签名', () => {
    const running = task({ id: 'a', kind: 'shell', status: 'running' });
    const done = task({ id: 'b', kind: 'subagent', status: 'completed' });
    expect(backgroundTaskSignature([])).toBe('');
    expect(backgroundTaskSignature([done])).toBe('');
    expect(backgroundTaskSignature([running, done])).toBe(backgroundTaskSignature([running]));
  });
});

describe('isGenericBackgroundTask', () => {
  it('排除 workflow 与 tower_worker，其余归通用 rail', () => {
    expect(isGenericBackgroundTask(task({ id: '1', kind: 'shell' }))).toBe(true);
    expect(isGenericBackgroundTask(task({ id: '2', kind: 'workflow' }))).toBe(false);
    expect(isGenericBackgroundTask(task({ id: '3', kind: 'subagent', detail: { agentType: 'tower-worker' } }))).toBe(false);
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

describe('projectBackgroundActivity', () => {
  it('区分 Monitor / 阻塞引擎任务 / 接续 pending / 宿主任务四路信号', () => {
    expect(
      projectBackgroundActivity({
        bgAlive: 1,
        bgPending: 0,
        aliveMonitors: 1,
      }),
    ).toEqual({
      engineActive: 1,
      engineTurnBlocking: 0,
      continuationPending: 0,
      hostActive: 0,
      anyActive: true,
      blocksTurnCompletion: false,
    });

    expect(
      projectBackgroundActivity({
        bgAlive: 2,
        bgPending: 0,
        aliveMonitors: 1,
        tasks: [task({ id: 'm1', kind: 'monitor', status: 'running' }), task({ id: 's1', kind: 'shell', status: 'running' })],
      }),
    ).toEqual({
      engineActive: 2,
      engineTurnBlocking: 1,
      continuationPending: 0,
      hostActive: 0,
      anyActive: true,
      blocksTurnCompletion: true,
    });

    expect(
      projectBackgroundActivity({
        bgAlive: 0,
        bgPending: 0,
        tasks: [task({ id: 'x1', kind: 'subagent', status: 'running', owner: 'host', source: 'derived' })],
      }),
    ).toEqual({
      engineActive: 0,
      engineTurnBlocking: 0,
      continuationPending: 0,
      hostActive: 1,
      anyActive: true,
      blocksTurnCompletion: false,
    });
  });

  it('契约 502 counts-only 回退：tasks 为空、缺失或 null 时仍以 bgAlive/bgPending 阻塞回合，bgAlive > knownMonitorCount 不漏报', () => {
    expect(
      projectBackgroundActivity({
        bgAlive: 1,
        bgPending: 1,
        tasks: [],
      }),
    ).toEqual({
      engineActive: 1,
      engineTurnBlocking: 1,
      continuationPending: 1,
      hostActive: 0,
      anyActive: true,
      blocksTurnCompletion: true,
    });

    expect(
      projectBackgroundActivity({
        bgAlive: 3,
        bgPending: 0,
        aliveMonitors: 1,
        tasks: null,
      }),
    ).toEqual({
      engineActive: 3,
      engineTurnBlocking: 2,
      continuationPending: 0,
      hostActive: 0,
      anyActive: true,
      blocksTurnCompletion: true,
    });
  });

  it('shouldDeferTurnCompletion：仅在真实等待后台任务/宿主任务/待自动回传时延后完成态', () => {
    expect(shouldDeferTurnCompletion({ stopReason: 'end_turn', backgroundPending: true })).toBe(true);
    expect(
      shouldDeferTurnCompletion({
        stopReason: 'end_turn',
        backgroundPending: false,
        tasks: [task({ id: 'x1', kind: 'subagent', status: 'running', owner: 'host', source: 'derived' })],
      }),
    ).toBe(true);
    expect(
      shouldDeferTurnCompletion({
        stopReason: 'end_turn',
        backgroundPending: false,
        hasPendingDerivedContinuation: true,
      }),
    ).toBe(true);
    expect(
      shouldDeferTurnCompletion({
        stopReason: 'end_turn',
        backgroundPending: false,
        tasks: [task({ id: 'm1', kind: 'monitor', status: 'running' })],
      }),
    ).toBe(false);
    expect(
      shouldDeferTurnCompletion({
        stopReason: 'cancelled',
        userStopped: true,
        tasks: [task({ id: 'x1', kind: 'subagent', status: 'running', owner: 'host', source: 'derived' })],
      }),
    ).toBe(false);
    // 即便引擎仍带 backgroundPending=true，用户中止/出错/cancelled/interrupted 也不得延后完成
    expect(
      shouldDeferTurnCompletion({
        stopReason: 'end_turn',
        userStopped: true,
        backgroundPending: true,
      }),
    ).toBe(false);
    expect(
      shouldDeferTurnCompletion({
        stopReason: 'error',
        backgroundPending: true,
      }),
    ).toBe(false);
    expect(
      shouldDeferTurnCompletion({
        stopReason: 'cancelled',
        backgroundPending: true,
      }),
    ).toBe(false);
    expect(
      shouldDeferTurnCompletion({
        stopReason: 'interrupted',
        backgroundPending: true,
      }),
    ).toBe(false);
  });
});
