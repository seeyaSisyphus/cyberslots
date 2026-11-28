import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  backgroundTaskSignature,
  hasEngineBackgroundTaskLedger,
  type BackgroundTaskSnapshot,
  type BackgroundTaskView,
} from '@shared/backgroundTask';

import {
  BACKGROUND_TASK_OUTPUT_TAIL_LIMIT,
  BACKGROUND_TASK_PROGRESS_EMIT_MS,
  BACKGROUND_TASK_TERMINAL_RETENTION_MS,
  BackgroundTaskRegistry,
} from './backgroundTaskRegistry';

function task(overrides: Partial<BackgroundTaskView> & Pick<BackgroundTaskView, 'id'>): BackgroundTaskView {
  return {
    engine: 'omp',
    kind: 'job',
    status: 'running',
    title: `task-${overrides.id}`,
    updatedAt: 0,
    cancellable: true,
    tracking: 'live',
    source: 'engine',
    ...overrides,
  };
}

function harness(): {
  registry: BackgroundTaskRegistry;
  emitted: BackgroundTaskSnapshot[];
  setNow: (value: number) => void;
} {
  let now = 1000;
  const emitted: BackgroundTaskSnapshot[] = [];
  const registry = new BackgroundTaskRegistry(
    's1',
    (snapshot) => emitted.push(snapshot),
    () => now,
  );
  return { registry, emitted, setNow: (value) => (now = value) };
}

describe('BackgroundTaskRegistry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('新任务：revision/structuralRevision 各 +1，并立即 emit', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'a', startedAt: 500 }));

    expect(emitted).toHaveLength(1);
    const snapshot = emitted[0]!;
    expect(snapshot.sessionId).toBe('s1');
    expect(snapshot.revision).toBe(1);
    expect(snapshot.structuralRevision).toBe(1);
    expect(snapshot.activeCount).toBe(1);
    expect(snapshot.updatedAt).toBe(1000);
    expect(snapshot.tasks[0]).toMatchObject({ id: 'a', startedAt: 500, updatedAt: 1000 });
  });

  it('合并：startedAt 首次值优先、eventCount 取 max、outputTail 有界 20 条', () => {
    const { registry, emitted, setNow } = harness();
    registry.upsert(
      task({
        id: 'a',
        startedAt: 500,
        eventCount: 3,
        outputTail: Array.from({ length: 30 }, (_, i) => `old-${i}`),
      }),
    );

    setNow(2000);
    registry.upsert(
      task({
        id: 'a',
        startedAt: 999,
        eventCount: 7,
        progressText: '70%',
        outputTail: Array.from({ length: 30 }, (_, i) => `new-${i}`),
      }),
    );
    registry.flush();

    expect(emitted).toHaveLength(2);
    const merged = emitted[1]!.tasks[0]!;
    expect(merged.startedAt).toBe(500);
    expect(merged.eventCount).toBe(7);
    expect(merged.progressText).toBe('70%');
    expect(merged.updatedAt).toBe(2000);
    expect(merged.outputTail).toHaveLength(BACKGROUND_TASK_OUTPUT_TAIL_LIMIT);
    expect(merged.outputTail![0]).toBe('new-10');
    expect(merged.outputTail!.at(-1)).toBe('new-29');

    // eventCount 回落帧不得把计数改小。
    registry.upsert(task({ id: 'a', eventCount: 2 }));
    registry.flush();
    expect(emitted.at(-1)!.tasks[0]!.eventCount).toBe(7);
  });

  it('标题：只允许占位 → 权威升级，权威标题不被后续帧覆盖', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'a', title: '' }));
    registry.upsert(task({ id: 'a', title: 'a' })); // id 占位
    registry.upsert(task({ id: 'a', title: '运行测试套件' }));
    registry.upsert(task({ id: 'a', title: '别的标题' }));
    registry.flush();

    expect(emitted.at(-1)!.tasks[0]!.title).toBe('运行测试套件');
  });

  it('终态粘滞：终态后迟到的非终态帧整帧忽略', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'a' }));
    registry.settle('a', { status: 'completed', exitCode: 0 });
    const afterSettle = emitted.length;
    const revision = registry.snapshot().revision;

    registry.upsert(task({ id: 'a', status: 'running', progressText: 'late frame' }));
    vi.advanceTimersByTime(BACKGROUND_TASK_PROGRESS_EMIT_MS * 2);

    const snapshot = registry.snapshot();
    expect(snapshot.tasks[0]!.status).toBe('completed');
    expect(snapshot.tasks[0]!.progressText).toBeUndefined();
    expect(snapshot.revision).toBe(revision);
    expect(emitted).toHaveLength(afterSettle);
  });

  it('settle：写入终态、endedAt/exitCode/error/timedOut，并立即 emit', () => {
    const { registry, emitted, setNow } = harness();
    registry.upsert(task({ id: 'a' }));
    setNow(4000);
    registry.settle('a', { status: 'failed', exitCode: 2, error: 'boom', timedOut: false });

    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.tasks[0]).toMatchObject({
      status: 'failed',
      endedAt: 4000,
      exitCode: 2,
      error: 'boom',
      timedOut: false,
    });
    expect(emitted[1]!.activeCount).toBe(0);
    expect(emitted[1]!.structuralRevision).toBe(2);
  });

  it('settle timed_out 未显式给 timedOut 时补 true', () => {
    const { registry } = harness();
    registry.upsert(task({ id: 'a' }));
    registry.settle('a', { status: 'timed_out' });
    expect(registry.snapshot().tasks[0]!.timedOut).toBe(true);
  });

  it('重复终态 / 未知 id：幂等忽略，不改 revision、不 emit', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'a' }));
    registry.settle('a', { status: 'completed', endedAt: 2000 });
    const revision = registry.snapshot().revision;
    const count = emitted.length;

    registry.settle('a', { status: 'failed', error: 'late' });
    registry.settle('missing', { status: 'completed' });
    vi.advanceTimersByTime(BACKGROUND_TASK_PROGRESS_EMIT_MS * 2);

    const snapshot = registry.snapshot();
    expect(snapshot.revision).toBe(revision);
    expect(snapshot.tasks[0]).toMatchObject({ status: 'completed', endedAt: 2000 });
    expect(snapshot.tasks[0]!.error).toBeUndefined();
    expect(emitted).toHaveLength(count);
  });

  it('progress-only 更新只 revision++，不改签名/structuralRevision', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'a', status: 'running' }));
    const before = emitted[0]!;

    registry.upsert(task({ id: 'a', status: 'running', progressText: 'step 2', lastEvent: 'x', eventCount: 9 }));
    registry.flush();
    const after = emitted.at(-1)!;

    expect(after.revision).toBe(before.revision + 1);
    expect(after.structuralRevision).toBe(before.structuralRevision);
    expect(backgroundTaskSignature(after.tasks)).toBe(backgroundTaskSignature(before.tasks));
  });

  it('状态变化 → structuralRevision++ 并立即 emit（清掉待发进度定时器）', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'a', status: 'running' }));
    registry.upsert(task({ id: 'a', status: 'running', progressText: 'pending emit' }));
    expect(emitted).toHaveLength(1); // 进度帧被 200ms 合并

    registry.upsert(task({ id: 'a', status: 'waiting' }));
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.structuralRevision).toBe(2);
    expect(emitted[1]!.tasks[0]!.status).toBe('waiting');

    vi.advanceTimersByTime(BACKGROUND_TASK_PROGRESS_EMIT_MS * 2);
    expect(emitted).toHaveLength(2); // 结构 emit 已取消挂起的进度 emit
  });

  it('进度帧 200ms 合并：窗口内多次更新只 emit 一次', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'a' }));

    registry.upsert(task({ id: 'a', progressText: '1' }));
    vi.advanceTimersByTime(50);
    registry.upsert(task({ id: 'a', progressText: '2' }));
    vi.advanceTimersByTime(50);
    registry.upsert(task({ id: 'a', progressText: '3' }));
    expect(emitted).toHaveLength(1);

    // 计时器从首条进度帧（t=0）起算；此刻 t=100，再走 99ms 仍未到 200ms。
    vi.advanceTimersByTime(99);
    expect(emitted).toHaveLength(1);
    vi.advanceTimersByTime(1);
    expect(emitted).toHaveLength(2);
    expect(emitted[1]!.tasks[0]!.progressText).toBe('3');
  });

  it('markLost：活跃任务 → lost，终态任务不动，structuralRevision++', () => {
    const { registry, emitted, setNow } = harness();
    registry.upsert(task({ id: 'run', status: 'running' }));
    registry.upsert(task({ id: 'pending', status: 'pending' }));
    registry.upsert(task({ id: 'done', status: 'running' }));
    registry.settle('done', { status: 'completed', endedAt: 900 });
    const before = registry.snapshot();

    setNow(5000);
    registry.markLost('engine disconnected');

    const after = emitted.at(-1)!;
    expect(after.structuralRevision).toBe(before.structuralRevision + 1);
    expect(after.activeCount).toBe(0);
    const byId = new Map(after.tasks.map((t) => [t.id, t]));
    expect(byId.get('run')).toMatchObject({
      status: 'lost',
      endedAt: 5000,
      error: 'engine disconnected',
    });
    expect(byId.get('pending')).toMatchObject({ status: 'lost', endedAt: 5000 });
    expect(byId.get('done')).toMatchObject({ status: 'completed', endedAt: 900 });
    expect(byId.get('done')!.error).toBeUndefined();

    // 没有活跃任务时 no-op。
    const count = emitted.length;
    const revision = registry.snapshot().revision;
    registry.markLost('again');
    expect(emitted).toHaveLength(count);
    expect(registry.snapshot().revision).toBe(revision);
  });

  it('reset：清空台账、structuralRevision++、立即 emit', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'a' }));
    registry.reset();

    const snapshot = emitted.at(-1)!;
    expect(snapshot.tasks).toEqual([]);
    expect(snapshot.activeCount).toBe(0);
    expect(snapshot.structuralRevision).toBe(2);
  });

  it('终态任务超过保留窗即从快照剪枝（台账不随会话时长无界增长）', () => {
    const { registry, setNow } = harness();
    registry.upsert(task({ id: 'done' }));
    setNow(2000);
    registry.settle('done', { status: 'completed' });

    // 保留窗边界内仍可见（rail 的 5s 终态展示依赖它）。
    setNow(2000 + BACKGROUND_TASK_TERMINAL_RETENTION_MS);
    expect(registry.snapshot().tasks.map((t) => t.id)).toEqual(['done']);

    // 超出保留窗 → 从快照剔除；活跃任务不受影响。
    registry.upsert(task({ id: 'live' }));
    setNow(2000 + BACKGROUND_TASK_TERMINAL_RETENTION_MS + 1);
    expect(registry.snapshot().tasks.map((t) => t.id)).toEqual(['live']);
  });

  it('快照带注册表代次（重建实例后 revision 从 0 重来，消费端按 generation 区分）', () => {
    const first = harness();
    first.registry.upsert(task({ id: 'a' }));
    const second = new BackgroundTaskRegistry('s1', () => undefined, () => 1000);
    expect(second.snapshot().generation).toBeGreaterThan(first.registry.snapshot().generation);
    expect(second.snapshot().revision).toBe(0);
  });

  it('排序：startedAt 升序、缺省视为 0，同刻按 id', () => {
    const { registry } = harness();
    registry.upsert(task({ id: 'b', startedAt: 300 }));
    registry.upsert(task({ id: 'z', startedAt: 100 }));
    registry.upsert(task({ id: 'a', startedAt: 100 }));
    registry.upsert(task({ id: 'c' }));

    expect(registry.snapshot().tasks.map((t) => t.id)).toEqual(['c', 'a', 'z', 'b']);
  });

  it('快照是拷贝：外部改动不污染台账', () => {
    const { registry } = harness();
    registry.upsert(task({ id: 'a', outputTail: ['one'], link: { toolCallId: 't1' } }));
    const snapshot = registry.snapshot();
    snapshot.tasks[0]!.status = 'failed';
    snapshot.tasks[0]!.outputTail!.push('tampered');
    snapshot.tasks[0]!.link!.toolCallId = 'tampered';

    const fresh = registry.snapshot();
    expect(fresh.tasks[0]!.status).toBe('running');
    expect(fresh.tasks[0]!.outputTail).toEqual(['one']);
    expect(fresh.tasks[0]!.link!.toolCallId).toBe('t1');
  });

  it('dispose：清定时器，之后不再 emit / 不再接受更新', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'a' }));
    registry.upsert(task({ id: 'a', progressText: 'pending' }));
    expect(emitted).toHaveLength(1);

    registry.dispose();
    vi.advanceTimersByTime(BACKGROUND_TASK_PROGRESS_EMIT_MS * 2);
    expect(emitted).toHaveLength(1);

    registry.upsert(task({ id: 'b' }));
    registry.reset();
    expect(emitted).toHaveLength(1);
  });

  it('host 归属任务在 markLost 与 reset({ keepHost: true }) 后仍存活，仅全量 reset() 清空', () => {
    const { registry, emitted } = harness();
    registry.upsert(task({ id: 'eng', status: 'running' }));
    registry.upsert(task({ id: 'host-1', status: 'running', source: 'derived', owner: 'host' }));
    expect(registry.hasHostTasks()).toBe(true);

    registry.markLost('engine exited');
    let byId = new Map(registry.snapshot().tasks.map((t) => [t.id, t]));
    expect(byId.get('eng')?.status).toBe('lost');
    expect(byId.get('host-1')?.status).toBe('running');

    registry.reset({ keepHost: true });
    byId = new Map(registry.snapshot().tasks.map((t) => [t.id, t]));
    expect([...byId.keys()]).toEqual(['host-1']);

    // 仅有 host 任务时再跑 reset({ keepHost: true }) 应为 no-op
    const revBefore = registry.snapshot().revision;
    const countBefore = emitted.length;
    registry.reset({ keepHost: true });
    expect(registry.snapshot().revision).toBe(revBefore);
    expect(emitted).toHaveLength(countBefore);

    registry.reset();
    expect(registry.hasHostTasks()).toBe(false);
    expect(registry.snapshot().tasks).toEqual([]);
  });

  it('仅宿主任务（owner: host）不推进 engineStructuralRevision，终态剪枝后仍不锁死无台账引擎（契约 502）', () => {
    const { registry, setNow } = harness();
    registry.upsert(task({ id: 'xagent:t1', kind: 'subagent', owner: 'host', source: 'derived' }));
    const activeSnap = registry.snapshot();
    expect(activeSnap.structuralRevision).toBe(1);
    expect(activeSnap.engineStructuralRevision).toBe(0);
    expect(hasEngineBackgroundTaskLedger(activeSnap)).toBe(false);

    setNow(2000);
    registry.settle('xagent:t1', { status: 'completed' });
    setNow(2000 + BACKGROUND_TASK_TERMINAL_RETENTION_MS + 1);
    const prunedSnap = registry.snapshot();
    expect(prunedSnap.tasks).toEqual([]);
    expect(prunedSnap.structuralRevision).toBe(2);
    expect(prunedSnap.engineStructuralRevision).toBe(0);
    expect(hasEngineBackgroundTaskLedger(prunedSnap)).toBe(false);

    // 一旦引擎本身写入任务，engineStructuralRevision > 0，成为权威引擎台账
    registry.upsert(task({ id: 'eng-1', kind: 'shell', source: 'engine' }));
    const engSnap = registry.snapshot();
    expect(engSnap.engineStructuralRevision).toBe(1);
    expect(hasEngineBackgroundTaskLedger(engSnap)).toBe(true);
  });
});
