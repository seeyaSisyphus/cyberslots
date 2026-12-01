/**
 * `EngineInvariantMonitor` 的可失败性回归锚点（契约 203）。
 *
 * 每条规则都配一条正向用例与至少一条合成反例；反例只依赖真实 `EngineEvent`
 * 联合类型构造（无 `as any` / `as unknown as`），不启动任何真实适配器。
 */
import { describe, expect, it, vi } from 'vitest';

import {
  isActiveBackgroundTask,
  type BackgroundTaskStatus,
  type BackgroundTaskView,
} from '@shared/backgroundTask';
import type { CompatAuditKind, EngineEvent } from '@shared/types';

import { compatAudit } from '../../src/main/engine/compatAudit';
import type { EngineAdapter } from '../../src/main/engine/EngineAdapter';
import type { EmittedEventSink } from '../../src/main/engine/ir';
import { TurnInvariantMonitor } from '../../src/main/engine/turnInvariantMonitor';
import {
  aggregateVerdict,
  extractRuntimeInvariantCodes,
} from '../../scripts/engine-candidate-eval.mjs';
import {
  EngineTestDriver,
  createEngineEventSource,
} from '../helpers/engineCompatibility/driver';
import {
  EngineInvariantMonitor,
  type EngineInvariantCode,
  type EngineInvariantMonitorOptions,
  type EngineInvariantReport,
} from '../helpers/engineCompatibility/invariantMonitor';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp' } }));

function started(turnId: number): EngineEvent {
  return { type: 'turn.started', turnId };
}

function ended(turnId: number): EngineEvent {
  return { type: 'turn.ended', turnId, stopReason: 'end_turn' };
}

function toolUpsert(
  status: 'in_progress' | 'completed',
  options: { structured?: boolean; background?: boolean } = {},
): EngineEvent {
  const structured = options.structured !== false;
  return {
    type: 'tool.upsert',
    turnId: 1,
    toolCallId: 'edit-1',
    toolKind: 'edit',
    status,
    ...(structured
      ? {
          locations: ['src/a.ts'],
          content: {
            diff: { path: 'src/a.ts', oldText: 'a', newText: 'b' },
            ...(options.background === true ? { background: true } : {}),
          },
        }
      : { content: { text: 'done' } }),
  };
}

function permissionResolved(requestId: string, optionId?: string | string[], note?: string): EngineEvent {
  return {
    type: 'permission.resolved',
    requestId,
    ...(optionId !== undefined ? { optionId } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

function permissionRequest(
  requestId: string,
  optionIds: readonly string[],
  extra: {
    multiSelect?: boolean;
    background?: boolean;
    blocking?: boolean;
    persistence?: 'turn' | 'session';
    turnId?: number;
  } = {},
): EngineEvent {
  return {
    type: 'permission.request',
    turnId: extra.turnId ?? 1,
    requestId,
    isQuestion: true,
    title: 'question',
    ...(extra.multiSelect === true ? { multiSelect: true } : {}),
    ...(extra.background === true ? { background: true } : {}),
    ...(extra.blocking === undefined ? {} : { blocking: extra.blocking }),
    ...(extra.persistence === undefined ? {} : { persistence: extra.persistence }),
    options: optionIds.map((optionId) => ({ optionId, name: optionId, kind: 'allow_once' })),
  };
}

/** f3183b76 的最小复现：答案照常回传，但适配器只发裸 resolved。 */
class BareResolvedPermissionAdapter implements EngineAdapter {
  constructor(private readonly emit: EmittedEventSink) {}

  async start(): Promise<{ engineSessionId: string }> {
    return { engineSessionId: 'fake-permission-session' };
  }

  async prompt(): Promise<void> {}

  async cancel(): Promise<void> {}

  async setModel(): Promise<void> {}

  async setMode(): Promise<void> {}

  async setPlanMode(): Promise<void> {}

  answerPermission(requestId: string): void {
    this.emit({ type: 'permission.resolved', requestId });
  }

  async dispose(): Promise<void> {}
}

function retryScheduled(turnId: number, retryId: string): EngineEvent {
  return {
    type: 'turn.retry.scheduled',
    turnId,
    retryId,
    attempt: 1,
    maxAttempts: 3,
    delayMs: 1_000,
    nextAt: 2_000,
    message: 'rate limited',
  };
}

function retryStarted(turnId: number, retryId: string): EngineEvent {
  return { type: 'turn.retry.started', turnId, retryId, attempt: 1, phase: 'running' };
}

function retryRecovered(turnId: number, retryId: string): EngineEvent {
  return { type: 'turn.retry.recovered', turnId, retryId, attempts: 1 };
}

function retryExhausted(turnId: number, retryId: string): EngineEvent {
  return { type: 'turn.retry.exhausted', turnId, retryId, attempts: 3, message: 'gave up' };
}

function retryCancelled(turnId: number, retryId: string): EngineEvent {
  return { type: 'turn.retry.cancelled', turnId, retryId };
}

function backgroundStatus(alive: number, pending: number, change: 'started' | 'terminated' = 'started'): EngineEvent {
  return { type: 'background.status', change, alive, pending };
}

function backgroundTask(id: string, status: BackgroundTaskStatus = 'running'): BackgroundTaskView {
  return {
    id,
    engine: 'omp',
    kind: 'job',
    status,
    title: `task-${id}`,
    updatedAt: 1_000,
    cancellable: true,
    tracking: 'live',
    source: 'engine',
  };
}

function backgroundUpsert(task: BackgroundTaskView): EngineEvent {
  return { type: 'background.task.upsert', task };
}

function backgroundSettled(taskId: string, status: BackgroundTaskStatus = 'completed'): EngineEvent {
  return { type: 'background.task.settled', taskId, status };
}

function backgroundSnapshot(tasks: BackgroundTaskView[]): EngineEvent {
  return {
    type: 'background.tasks',
    snapshot: {
      sessionId: 'session-1',
      revision: 1,
      structuralRevision: 1,
      generation: 1,
      tasks,
      activeCount: tasks.filter(isActiveBackgroundTask).length,
      updatedAt: 1_000,
    },
  };
}

function observeAll(
  monitor: EngineInvariantMonitor,
  events: readonly EngineEvent[],
): EngineInvariantMonitor {
  for (const event of events) monitor.observe(event);
  return monitor;
}

function makeMonitor(options?: EngineInvariantMonitorOptions): EngineInvariantMonitor {
  return new EngineInvariantMonitor(options);
}

function codes(report: EngineInvariantReport): EngineInvariantCode[] {
  return report.violations.map((violation) => violation.code);
}

describe('EngineInvariantMonitor / 回合生命周期', () => {
  it('正向：多个不同 turnId 的 start/end 各自闭合', () => {
    const report = observeAll(makeMonitor(), [started(1), ended(1), started(2), ended(2)]).finalize();

    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.openTurns).toEqual([]);
  });

  it('反例：同一 turnId 重复 turn.started', () => {
    const report = observeAll(makeMonitor(), [started(1), started(1), ended(1)]).finalize();

    expect(codes(report)).toEqual(['turn.started.duplicate']);
    expect(report.violations[0]).toMatchObject({
      eventIndex: 1,
      eventType: 'turn.started',
      detail: { turnId: 1 },
    });
    expect(report.openTurns).toEqual([]);
  });

  it('反例：turn.ended 早于 turn.started', () => {
    const report = observeAll(makeMonitor(), [ended(9)]).finalize();

    expect(codes(report)).toEqual(['turn.ended.before-start']);
    expect(report.violations[0]).toMatchObject({
      eventIndex: 0,
      eventType: 'turn.ended',
      detail: { turnId: 9 },
    });
  });

  it('反例：同一 turnId 重复 turn.ended', () => {
    const report = observeAll(makeMonitor(), [started(1), ended(1), ended(1)]).finalize();

    expect(codes(report)).toEqual(['turn.ended.duplicate']);
    expect(report.violations[0]).toMatchObject({
      eventIndex: 2,
      eventType: 'turn.ended',
      detail: { turnId: 1 },
    });
    expect(report.openTurns).toEqual([]);
  });
});

describe('EngineInvariantMonitor / 重试结算', () => {
  const settlements: Array<{ name: string; event: EngineEvent }> = [
    { name: 'recovered', event: retryRecovered(1, 'r1') },
    { name: 'exhausted', event: retryExhausted(1, 'r1') },
    { name: 'cancelled', event: retryCancelled(1, 'r1') },
  ];

  for (const { name, event } of settlements) {
    it(`正向：${name} 在 turn.ended 之前结清`, () => {
      const report = observeAll(makeMonitor(), [
        started(1),
        retryScheduled(1, 'r1'),
        retryStarted(1, 'r1'),
        event,
        ended(1),
      ]).finalize();

      expect(report.violations).toEqual([]);
      expect(report.activeRetries).toEqual([]);
    });
  }

  it('反例：重试结算晚于 turn.ended', () => {
    const report = observeAll(makeMonitor(), [
      started(1),
      retryScheduled(1, 'r1'),
      ended(1),
      retryRecovered(1, 'r1'),
    ]).finalize();

    expect(codes(report)).toEqual(['turn.retry.unsettled-at-turn-end', 'turn.retry.settled-after-turn-end']);
    expect(report.violations.map((violation) => violation.eventIndex)).toEqual([2, 3]);
    expect(report.violations[1]?.detail).toMatchObject({
      turnId: 1,
      retryId: 'r1',
      settlement: 'recovered',
    });
    expect(report.activeRetries).toEqual([]);
  });

  it('反例：turn.ended 时仍有未结清重试，finalize 继续报告活跃重试', () => {
    const report = observeAll(makeMonitor(), [
      started(1),
      retryScheduled(1, 'r1'),
      retryStarted(1, 'r1'),
      ended(1),
    ]).finalize();

    expect(codes(report)).toEqual(['turn.retry.unsettled-at-turn-end', 'turn.retry.active-at-finalize']);
    expect(report.activeRetries).toEqual([{ turnId: 1, retryId: 'r1' }]);
    expect(report.ok).toBe(false);
  });

  it('反例：只有 retry.started 也计入活跃重试', () => {
    const report = observeAll(makeMonitor(), [started(1), retryStarted(1, 'r1'), ended(1)]).finalize();

    expect(codes(report)).toEqual(['turn.retry.unsettled-at-turn-end', 'turn.retry.active-at-finalize']);
    expect(report.activeRetries).toEqual([{ turnId: 1, retryId: 'r1' }]);
  });

  it('正向：另一回合结束不会误报本回合重试，结清后再结束也不报', () => {
    const report = observeAll(makeMonitor(), [
      started(1),
      retryScheduled(1, 'r1'),
      started(2),
      ended(2),
      retryRecovered(1, 'r1'),
      ended(1),
    ]).finalize();

    expect(report.violations).toEqual([]);
    expect(report.activeRetries).toEqual([]);
  });
});

describe('EngineInvariantMonitor / 后台任务', () => {
  it('正向：计数变化、任务结算与 reset 后重新结算都不报违例', () => {
    const report = observeAll(makeMonitor(), [
      backgroundStatus(2, 1),
      backgroundUpsert(backgroundTask('t1')),
      backgroundSettled('t1'),
      backgroundStatus(1, 0, 'terminated'),
      { type: 'background.task.reset' },
      backgroundSettled('t1'),
    ]).finalize();

    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.background).toEqual({ alive: 1, pending: 0, openTaskIds: [] });
  });

  it('反例：background.status 的 alive / pending 为负', () => {
    const report = observeAll(makeMonitor(), [backgroundStatus(-1, -2)]).finalize();

    expect(codes(report)).toEqual(['background.status.negative', 'background.status.negative']);
    expect(report.violations[0]?.detail).toMatchObject({ field: 'alive', alive: -1, pending: -2 });
    expect(report.violations[1]?.detail).toMatchObject({ field: 'pending', alive: -1, pending: -2 });
  });

  it('反例：同一 taskId 重复 background.task.settled（reset 后允许重新结算）', () => {
    const report = observeAll(makeMonitor(), [
      backgroundSettled('t1'),
      backgroundSettled('t1'),
      backgroundSettled('t2'),
      { type: 'background.task.reset' },
      backgroundSettled('t1'),
    ]).finalize();

    expect(codes(report)).toEqual(['background.task.settled-duplicate']);
    expect(report.violations[0]).toMatchObject({
      eventIndex: 1,
      eventType: 'background.task.settled',
      detail: { taskId: 't1', status: 'completed' },
    });
  });

  it('正向：默认 finalize 允许后台任务跨回合存活', () => {
    const report = observeAll(makeMonitor(), [
      backgroundStatus(1, 0),
      backgroundUpsert(backgroundTask('t1')),
      started(1),
      ended(1),
    ]).finalize();

    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.background).toEqual({ alive: 1, pending: 0, openTaskIds: ['t1'] });
  });

  it('反例：requireBackgroundQuiescence 时存活计数与未结算任务都报违例', () => {
    const report = observeAll(makeMonitor({ requireBackgroundQuiescence: true }), [
      backgroundStatus(2, 1),
      backgroundUpsert(backgroundTask('t1')),
      backgroundUpsert(backgroundTask('t2', 'completed')),
    ]).finalize();

    expect(codes(report)).toEqual([
      'background.status.active-at-finalize',
      'background.task.open-at-finalize',
    ]);
    expect(report.violations[0]?.detail).toMatchObject({ alive: 2, pending: 1 });
    expect(report.violations[1]?.detail).toMatchObject({ taskId: 't1' });
    expect(report.background.openTaskIds).toEqual(['t1']);
    expect(report.ok).toBe(false);
  });

  it('正向：background.tasks 快照替换台账，lost 清空存活任务', () => {
    const monitor = makeMonitor({ requireBackgroundQuiescence: true });
    observeAll(monitor, [backgroundUpsert(backgroundTask('t1')), backgroundSnapshot([backgroundTask('t2')])]);

    expect(monitor.finalize().background.openTaskIds).toEqual(['t2']);

    monitor.observe({ type: 'background.task.lost' });
    const report = monitor.finalize();
    expect(report.background.openTaskIds).toEqual([]);
    expect(report.violations).toEqual([]);
  });
});

describe('EngineInvariantMonitor / 工具卡结构与终态', () => {
  it('正向：终态保留开卡 diff/locations，非后台工具已收卡', () => {
    const report = observeAll(makeMonitor(), [
      started(1),
      toolUpsert('in_progress'),
      toolUpsert('completed'),
      ended(1),
    ]).finalize();

    expect(report.violations).toEqual([]);
  });

  it('反例：纯文本终态冲掉开卡 diff 与 locations', () => {
    const report = observeAll(makeMonitor(), [
      started(1),
      toolUpsert('in_progress'),
      toolUpsert('completed', { structured: false }),
      ended(1),
    ]).finalize();

    expect(codes(report)).toEqual(['tool.structure-lost', 'tool.structure-lost']);
    expect(report.violations.map((violation) => violation.detail.field)).toEqual(['locations', 'diff']);
  });

  it('反例：回合结束仍有非后台工具卡在 in_progress', () => {
    const report = observeAll(makeMonitor(), [started(1), toolUpsert('in_progress'), ended(1)]).finalize();

    expect(codes(report)).toContain('tool.in-progress-at-turn-end');
  });

  it('正向：后台工具允许跨回合存活', () => {
    const report = observeAll(makeMonitor(), [
      started(1),
      toolUpsert('in_progress', { background: true }),
      ended(1),
    ]).finalize();

    expect(report.violations).toEqual([]);
  });
});

describe('EngineInvariantMonitor / 权限应答', () => {
  it('正向：resolved 精确回带同一 optionId/note 才结清', () => {
    const monitor = makeMonitor();
    monitor.notePermissionAnswer('q1', 'opt-a', '说明');
    monitor.observe(permissionResolved('q1', 'opt-a', '说明'));

    const report = monitor.finalize();
    expect(report.violations).toEqual([]);
    expect(report.unsettledPermissions).toEqual([]);
  });

  it('反例 f3183b76：已作答后裸 resolved 不匹配，且不被当成取消', () => {
    const monitor = makeMonitor();
    monitor.notePermissionAnswer('q1', 'opt-a');
    monitor.observe(permissionResolved('q1'));

    const report = monitor.finalize();
    expect(codes(report)).toEqual([
      'permission.resolved.answer-mismatch',
      'permission.answer.unresolved-at-finalize',
    ]);
    expect(report.violations[0]).toMatchObject({
      eventIndex: 0,
      eventType: 'permission.resolved',
      detail: {
        requestId: 'q1',
        expectedOptionId: 'opt-a',
        actualOptionId: null,
        expectedNote: null,
        actualNote: null,
      },
    });
    expect(report.unsettledPermissions).toEqual([{ requestId: 'q1', optionId: 'opt-a', note: null }]);
  });

  it('正向：引擎自动批准不经过 driver，允许 resolved 携引擎答案', () => {
    const report = observeAll(makeMonitor(), [permissionResolved('q1', 'auto', 'engine')]).finalize();

    expect(report.violations).toEqual([]);
    expect(report.unsettledPermissions).toEqual([]);
  });

  it('正向：无应答的裸 resolved 是取消，不要求答案', () => {
    const report = observeAll(makeMonitor(), [permissionResolved('q1')]).finalize();

    expect(report.violations).toEqual([]);
    expect(report.unsettledPermissions).toEqual([]);
  });

  it('正向：取消应答（无 optionId/note）允许裸 resolved 结清', () => {
    const monitor = makeMonitor();
    monitor.notePermissionAnswer('q1');
    monitor.observe(permissionResolved('q1'));

    const report = monitor.finalize();
    expect(report.violations).toEqual([]);
    expect(report.unsettledPermissions).toEqual([]);
  });

  it('反例：note 不匹配同样报 mismatch', () => {
    const monitor = makeMonitor();
    monitor.notePermissionAnswer('q1', 'once', 'hello');
    monitor.observe(permissionResolved('q1', 'once', 'bye'));

    const report = monitor.finalize();
    expect(codes(report)).toEqual([
      'permission.resolved.answer-mismatch',
      'permission.answer.unresolved-at-finalize',
    ]);
    expect(report.violations[0]?.detail).toMatchObject({
      expectedNote: 'hello',
      actualNote: 'bye',
    });
  });

  it('正向：多选按数组值匹配；少一项即 mismatch', () => {
    const exact = makeMonitor();
    exact.notePermissionAnswer('q1', ['a', 'b']);
    exact.observe(permissionResolved('q1', ['a', 'b']));
    expect(exact.finalize().violations).toEqual([]);

    const short = makeMonitor();
    short.notePermissionAnswer('q1', ['a', 'b']);
    short.observe(permissionResolved('q1', ['a']));
    const report = short.finalize();
    expect(codes(report)).toEqual([
      'permission.resolved.answer-mismatch',
      'permission.answer.unresolved-at-finalize',
    ]);
    expect(report.violations[0]?.detail).toMatchObject({
      expectedOptionId: ['a', 'b'],
      actualOptionId: ['a'],
    });
  });

  it('正向：__back__ 是导航而非作答，裸 resolved 可收卡且不残留应答台账', () => {
    const monitor = makeMonitor();
    monitor.notePermissionAnswer('q1', '__back__');
    monitor.observe(permissionResolved('q1'));

    expect(monitor.finalize().violations).toEqual([]);
    expect(monitor.finalize().unsettledPermissions).toEqual([]);
  });

  it('反例：finalize 报告已答未收卡', () => {
    const monitor = makeMonitor();
    monitor.notePermissionAnswer('q1', 'opt-a');
    monitor.notePermissionAnswer('q2', ['x', 'y'], 'note');

    const report = monitor.finalize();
    expect(codes(report)).toEqual([
      'permission.answer.unresolved-at-finalize',
      'permission.answer.unresolved-at-finalize',
    ]);
    expect(report.unsettledPermissions).toEqual([
      { requestId: 'q1', optionId: 'opt-a', note: null },
      { requestId: 'q2', optionId: ['x', 'y'], note: 'note' },
    ]);
  });

  it('driver 先通知 monitor：适配器只回裸 resolved 时命中 mismatch', async () => {
    const source = createEngineEventSource();
    const adapter = new BareResolvedPermissionAdapter(source.emit);
    const driver = new EngineTestDriver({
      adapter,
      engine: 'dsh',
      sessionId: 'permission-ordering',
      cwd: '/tmp',
      eventSource: source,
    });

    driver.answerPermission('q1', 'opt-a');
    const report = driver.finalize();
    expect(codes(report)).toEqual([
      'permission.resolved.answer-mismatch',
      'permission.answer.unresolved-at-finalize',
    ]);
    expect(report.unsettledPermissions).toEqual([{ requestId: 'q1', optionId: 'opt-a', note: null }]);

    await driver.dispose();
  });
});

describe('EngineInvariantMonitor / 权限选项豁免', () => {
  it('正向：antigravity 首题 __back__ 是导航，不要求出现在 options', () => {
    const monitor = observeAll(makeMonitor({ engine: 'antigravity' }), [
      permissionRequest('q0', ['Allow', 'Deny', 'skip']),
      permissionResolved('q0', '__back__'),
    ]);

    expect(monitor.finalize().violations).toEqual([]);
  });

  it('正向：pi 的 allow/deny 选项按请求提供的值作答', () => {
    const monitor = observeAll(makeMonitor({ engine: 'pi' }), [
      permissionRequest('q1', ['allow', 'deny']),
      permissionResolved('q1', 'allow'),
    ]);

    expect(monitor.finalize().violations).toEqual([]);
  });

  it('正向：skip 与 offered.size === 0 的请求不判选项违规', () => {
    const skip = observeAll(makeMonitor({ engine: 'antigravity' }), [
      permissionRequest('q2', ['Allow']),
      permissionResolved('q2', 'skip'),
    ]);
    expect(skip.finalize().violations).toEqual([]);

    const empty = observeAll(makeMonitor({ engine: 'pi' }), [
      permissionRequest('q3', []),
      permissionResolved('q3', 'free-text'),
    ]);
    expect(empty.finalize().violations).toEqual([]);
  });

  it('正向：多选含 __back__ 只校验其余选项；反例：未提供的选项仍报违规', () => {
    const withBack = observeAll(makeMonitor({ engine: 'antigravity' }), [
      permissionRequest('q4', ['a', 'b'], { multiSelect: true }),
      permissionResolved('q4', ['a', '__back__']),
    ]);
    expect(withBack.finalize().violations).toEqual([]);

    const invalid = observeAll(makeMonitor({ engine: 'antigravity' }), [
      permissionRequest('q5', ['a', 'b'], { multiSelect: true }),
      permissionResolved('q5', ['a', 'z']),
    ]);
    const report = invalid.finalize();
    expect(codes(report)).toEqual(['permission.option-not-offered']);
    expect(report.violations[0]?.detail).toMatchObject({ requestId: 'q5', optionId: 'z' });
  });

  it('正向：note 不影响已提供选项；反例：note 不能豁免未提供的选项', () => {
    const valid = observeAll(makeMonitor({ engine: 'pi' }), [
      permissionRequest('q6', ['a']),
      permissionResolved('q6', 'a', '说明'),
    ]);
    expect(valid.finalize().violations).toEqual([]);

    const noteOnly = observeAll(makeMonitor({ engine: 'pi' }), [
      permissionRequest('q7', ['a']),
      permissionResolved('q7', undefined, '自由文本'),
    ]);
    expect(noteOnly.finalize().violations).toEqual([]);

    const invalid = observeAll(makeMonitor({ engine: 'pi' }), [
      permissionRequest('q8', ['a']),
      permissionResolved('q8', 'z', '说明'),
    ]);
    expect(codes(invalid.finalize())).toEqual(['permission.option-not-offered']);
  });
});

describe('EngineInvariantMonitor / seal 与 finalize', () => {
  it('正向：seal 之前的事件照常记录，seal 本身不是违例', () => {
    const monitor = observeAll(makeMonitor(), [started(1), ended(1)]);
    monitor.seal();

    expect(monitor.isSealed).toBe(true);
    expect(monitor.finalize().violations).toEqual([]);
  });

  it('反例：seal 后的迟到帧报 event.after-seal，且不得改判未闭合回合', () => {
    const monitor = observeAll(makeMonitor(), [started(1)]);
    monitor.seal('dispose');
    monitor.observe(ended(1));

    const report = monitor.finalize();
    expect(codes(report)).toEqual(['event.after-seal', 'turn.open-at-finalize']);
    expect(report.violations[0]).toMatchObject({
      eventIndex: 1,
      eventType: 'turn.ended',
      detail: { reason: 'dispose' },
    });
    expect(report.openTurns).toEqual([1]);
  });

  it('反例：dispose() 别名之后的事件同样报违例', () => {
    const monitor = makeMonitor();
    monitor.dispose();
    monitor.observe(started(2));

    const report = monitor.finalize();
    expect(codes(report)).toEqual(['event.after-seal']);
    expect(report.violations[0]?.detail).toMatchObject({ reason: 'disposed' });
  });

  it('反例：finalize 报告未闭合回合与活跃重试，且可重复调用', () => {
    const monitor = observeAll(makeMonitor(), [started(1), retryScheduled(1, 'r1')]);
    const first = monitor.finalize();

    expect(first.ok).toBe(false);
    expect(first.openTurns).toEqual([1]);
    expect(first.activeRetries).toEqual([{ turnId: 1, retryId: 'r1' }]);
    expect(codes(first)).toEqual(['turn.open-at-finalize', 'turn.retry.active-at-finalize']);
    expect(first.violations.every((violation) => violation.eventIndex === null)).toBe(true);
    expect(monitor.finalize()).toEqual(first);
  });

  it('正向：完整生命周期覆盖全部规则后无违例', () => {
    const monitor = observeAll(makeMonitor(), [
      started(1),
      retryScheduled(1, 'r1'),
      retryStarted(1, 'r1'),
      retryRecovered(1, 'r1'),
      backgroundStatus(1, 0),
      backgroundUpsert(backgroundTask('t1')),
      ended(1),
      started(2),
      backgroundSettled('t1'),
      backgroundStatus(0, 0, 'terminated'),
      ended(2),
    ]);
    monitor.seal('dispose');

    const report = monitor.finalize();
    expect(report.violations).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.openTurns).toEqual([]);
    expect(report.activeRetries).toEqual([]);
    expect(report.background).toEqual({ alive: 0, pending: 0, openTaskIds: [] });
  });
});

describe('EngineInvariantMonitor / G1 交互生命周期四规则（公开门面）', () => {
  it('blocking-mismatch：awaiting 只有非阻塞卡报错配，有阻塞卡不报', () => {
    const mismatch = observeAll(makeMonitor(), [
      permissionRequest('bg-1', ['a'], { background: true }),
      { type: 'session.status', status: 'awaiting' },
    ]).finalize();
    expect(codes(mismatch)).toEqual(['permission.blocking-mismatch']);
    expect(mismatch.violations[0]?.detail).toMatchObject({
      reason: 'awaiting-with-non-blocking',
      status: 'awaiting',
    });

    const normal = observeAll(makeMonitor(), [
      permissionRequest('fg-1', ['a']),
      { type: 'session.status', status: 'awaiting' },
    ]).finalize();
    expect(normal.violations).toEqual([]);
  });

  it('blocking-mismatch：idle 仍有阻塞卡报错配，非阻塞卡合法', () => {
    const mismatch = observeAll(makeMonitor(), [
      permissionRequest('fg-1', ['a']),
      { type: 'session.status', status: 'awaiting' },
      { type: 'session.status', status: 'idle' },
    ]).finalize();
    expect(codes(mismatch)).toEqual(['permission.blocking-mismatch']);
    expect(mismatch.violations[0]?.detail).toMatchObject({ reason: 'idle-with-blocking' });

    const backgroundOnly = observeAll(makeMonitor(), [
      permissionRequest('bg-1', ['a'], { blocking: false }),
      { type: 'session.status', status: 'idle' },
    ]).finalize();
    expect(backgroundOnly.violations).toEqual([]);
  });

  it('premature-cancel：正常收尾后裸取消会话卡报错，带答案/显式中止不报', () => {
    const bareCancel = observeAll(makeMonitor(), [
      started(1),
      permissionRequest('bg-1', ['a'], { background: true }),
      ended(1),
      permissionResolved('bg-1'),
    ]).finalize();
    expect(codes(bareCancel)).toEqual(['permission.premature-cancel-on-turn-end']);

    const delayedAnswer = observeAll(makeMonitor(), [
      started(1),
      permissionRequest('bg-1', ['a'], { background: true }),
      ended(1),
      permissionResolved('bg-1', 'a'),
    ]).finalize();
    expect(delayedAnswer.violations).toEqual([]);

    const aborted = observeAll(makeMonitor(), [
      started(1),
      permissionRequest('bg-1', ['a'], { background: true }),
      { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' },
      permissionResolved('bg-1'),
    ]).finalize();
    expect(aborted.violations).toEqual([]);
  });

  it('foreground-unsettled（ci-only）：正常收尾仍开着前台卡报错，结清/中止不报', () => {
    const unsettled = observeAll(makeMonitor(), [
      started(1),
      permissionRequest('fg-1', ['a']),
      ended(1),
    ]).finalize();
    expect(codes(unsettled)).toEqual(['permission.foreground-unsettled-at-turn-end']);

    const settled = observeAll(makeMonitor(), [
      started(1),
      permissionRequest('fg-1', ['a']),
      permissionResolved('fg-1', 'a'),
      ended(1),
    ]).finalize();
    expect(settled.violations).toEqual([]);

    const aborted = observeAll(makeMonitor(), [
      started(1),
      permissionRequest('fg-1', ['a']),
      { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' },
    ]).finalize();
    expect(aborted.violations).toEqual([]);
  });

  it('真实 compatAudit.record → 生产 Monitor 订阅 → 台账（不是只测 isolated ledger）', () => {
    const seen: Array<{ sessionId: string; code: string }> = [];
    const sessionId = 'g1-real-compat-session';
    const monitor = new TurnInvariantMonitor({
      onRuntimeViolation: (sid, _engine, violation) => {
        seen.push({ sessionId: sid, code: violation.code });
      },
    });
    try {
      expect(() =>
        compatAudit.record(
          'kimi',
          'interaction-tombstone-replay-conflict' as CompatAuditKind,
          'kap-summary',
          {
            sessionId,
            id: 'int-real-1',
            kind: 'approval',
            source: 'reconcile-absent',
            count: 1,
          },
        ),
      ).not.toThrow();
      // 同会话同码去重：第二次真实 record 只累计计数。
      compatAudit.record(
        'kimi',
        'interaction-tombstone-replay-conflict' as CompatAuditKind,
        'kap-summary',
        { sessionId, id: 'int-real-2', kind: 'approval', source: 'authoritative-ended', count: 1 },
      );
      expect(seen).toEqual([
        { sessionId, code: 'permission.tombstone-replay-conflict' },
      ]);
    } finally {
      monitor.dispose();
    }

    // dispose 注销后，真实审计不再路由到该 monitor。
    compatAudit.record(
      'kimi',
      'interaction-tombstone-replay-conflict' as CompatAuditKind,
      'kap-summary',
      { sessionId: 'g1-after-dispose', id: 'int-real-3', kind: 'approval' },
    );
    expect(seen).toHaveLength(1);
  });

  it('compatAudit 监听器抛错 fail-open：不影响 record 调用方与其它监听器', () => {
    const received: string[] = [];
    const unsubscribeThrowing = compatAudit.subscribe(() => {
      throw new Error('listener boom');
    });
    const unsubscribeHealthy = compatAudit.subscribe((entry) => {
      received.push(String(entry.kind));
    });
    try {
      expect(() =>
        compatAudit.record(
          'kimi',
          'interaction-tombstone-replay-conflict' as CompatAuditKind,
          'kap-summary',
          { sessionId: 'g1-listener-failopen', id: 'int-real-4' },
        ),
      ).not.toThrow();
      expect(received).toContain('interaction-tombstone-replay-conflict');
    } finally {
      unsubscribeThrowing();
      unsubscribeHealthy();
    }
  });

  it('候选评估自检：真实 Monitor 违例 → [engine-invariant] 输出 → 结构化提取 → BLOCKED', () => {
    const warnings: string[] = [];
    const spy = vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(' '));
    });
    const monitor = new TurnInvariantMonitor({ consoleHighlight: true });
    try {
      monitor.observe('candidate-invariant-real', 'kimi', permissionRequest('bg-real', ['a'], { background: true }));
      monitor.observe('candidate-invariant-real', 'kimi', { type: 'session.status', status: 'awaiting' });
    } finally {
      monitor.dispose();
      spy.mockRestore();
    }

    const output = warnings.join('\n');
    expect(output).toContain('[engine-invariant]');
    expect(output).toContain('permission.blocking-mismatch');
    const violations = extractRuntimeInvariantCodes(output);
    expect(violations).toEqual(['permission.blocking-mismatch']);
    expect(
      aggregateVerdict([
        {
          drive: 'ok',
          structural: { verdict: 'PASS', skipped: false, summary: { structural: 0 } },
          runtimeInvariantViolations: violations,
          runtimeBlocking: violations.length > 0,
        },
      ]),
    ).toBe('BLOCKED');
  });

  it('候选评估自检：通过用例标题里的码名（非 [engine-invariant] 前缀）不得阻断', () => {
    expect(
      extractRuntimeInvariantCodes(
        'PASS basic-turn > permission.blocking-mismatch 回归用例\nPASS interaction-resolve-unknown 幂等',
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// G1 steer 生命周期五规则（公开门面 / 生产 Monitor）与候选阻断提取
// ---------------------------------------------------------------------------

const STEER_PROFILE = {
  ackMode: 'confirmable',
  turnTopology: 'hybrid',
} as const;

describe('EngineInvariantMonitor / G1 steer 生命周期', () => {
  it('turn.ended-order-inversion：公开门面可失败（真并发双开豁免）', () => {
    const inverted = observeAll(makeMonitor(), [started(2), ended(2), started(1), ended(1)]).finalize();
    expect(codes(inverted)).toEqual(['turn.ended-order-inversion']);

    const concurrent = observeAll(makeMonitor(), [started(1), started(2), ended(2), ended(1)]).finalize();
    expect(concurrent.violations).toEqual([]);
  });

  it('steer 三码 + ci-only：生产 Monitor 登记后按 runtime/静默分流', () => {
    const runtime: string[] = [];
    const silent: string[] = [];
    const monitor = new TurnInvariantMonitor({
      steerProfile: STEER_PROFILE,
      onRuntimeViolation: (_sid, _engine, violation) => runtime.push(violation.code),
      onSilentInvariant: (_sid, _engine, violation) => silent.push(violation.code),
    });
    try {
      monitor.noteSteerAccepted('conf-steer', 'steer-dup', { turnId: 1 });
      monitor.noteSteerAccepted('conf-steer', 'steer-pending', { turnId: 1 });
      monitor.observe('conf-steer', 'kimi', started(1));
      monitor.observe('conf-steer', 'kimi', { type: 'user.echo', turnId: 1, text: 's', messageId: 'steer-dup' });
      monitor.observe('conf-steer', 'kimi', { type: 'user.echo', turnId: 1, text: 's', messageId: 'steer-dup' });
      monitor.observe('conf-steer', 'kimi', { type: 'steer.confirmed', turnId: 1, messageId: 'ghost' });
      monitor.observe('conf-steer', 'kimi', ended(1));
      monitor.observe('conf-steer', 'kimi', { type: 'user.echo', turnId: 1, text: 's', messageId: 'steer-dup' });

      expect(runtime).toEqual([
        'steer.echo-duplicate',
        'steer.confirmed-unknown-or-stale-epoch',
        'steer.echo-after-own-turn-end',
      ]);
      const report = monitor.evaluateSilentFinalize('conf-steer', 'kimi');
      expect(report.map((violation) => violation.code)).toEqual(['steer.unsettled-at-turn-end']);
      expect(silent).toEqual(['steer.unsettled-at-turn-end']);
    } finally {
      monitor.dispose();
    }
  });

  it('候选评估：G1 七条 runtime 码提取即 BLOCKED，ci-only 码不阻断', () => {
    const clean = {
      drive: 'ok',
      structural: { verdict: 'PASS', skipped: false, summary: { structural: 0 } },
      runtimeInvariantViolations: [],
      runtimeBlocking: false,
    };
    for (const code of [
      'permission.tombstone-replay-conflict',
      'permission.blocking-mismatch',
      'permission.premature-cancel-on-turn-end',
      'steer.echo-duplicate',
      'steer.confirmed-unknown-or-stale-epoch',
      'steer.echo-after-own-turn-end',
      'turn.ended-order-inversion',
    ]) {
      expect(extractRuntimeInvariantCodes(`[engine-invariant] ${code}`)).toEqual([code]);
      expect(
        aggregateVerdict([
          { ...clean, runtimeInvariantViolations: [code], runtimeBlocking: true },
        ]),
      ).toBe('BLOCKED');
    }
    for (const code of [
      'permission.foreground-unsettled-at-turn-end',
      'steer.unsettled-at-turn-end',
      'session.status.running-at-finalize',
      'interaction-resolve-unknown',
    ]) {
      expect(extractRuntimeInvariantCodes(`[engine-invariant] ${code}`)).toEqual([]);
      expect(aggregateVerdict([{ ...clean, runtimeInvariantViolations: [code] }])).toBe('PASS');
    }
  });
});

describe('EngineInvariantMonitor / G1 终局状态闭环（session.status.running-at-finalize）', () => {
  it('正向：正常 end_turn / 多回合 steer / 无状态帧 / 跨回合 awaiting 均不误报', () => {
    const normal = observeAll(makeMonitor(), [
      started(1),
      { type: 'session.status', status: 'running' },
      ended(1),
      { type: 'session.status', status: 'idle' },
    ]).finalize();
    expect(normal.violations).toEqual([]);
    expect(normal.ok).toBe(true);

    const minimal = observeAll(makeMonitor(), [started(1), ended(1)]).finalize();
    expect(minimal.violations).toEqual([]);

    const multiSteer = observeAll(makeMonitor(), [
      started(1),
      { type: 'session.status', status: 'running' },
      started(2),
      ended(1),
      ended(2),
      { type: 'session.status', status: 'idle' },
    ]).finalize();
    expect(multiSteer.violations).toEqual([]);

    const crossTurnAwaiting = observeAll(makeMonitor(), [
      started(1),
      { type: 'session.status', status: 'running' },
      permissionRequest('sess-q', ['a'], { blocking: true, persistence: 'session' }),
      ended(1),
      { type: 'session.status', status: 'awaiting' },
    ]).finalize();
    expect(crossTurnAwaiting.violations).toEqual([]);
  });

  it('正向（Pi 截断录制 & 在途 dispose）：cancelled + closed/seal("disposed") 不误报', () => {
    const truncated = observeAll(makeMonitor(), [
      started(1),
      { type: 'session.status', status: 'running' },
      { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' },
      { type: 'session.status', status: 'closed', detail: 'disposed' },
    ]).finalize();
    expect(truncated.violations).toEqual([]);
    expect(truncated.ok).toBe(true);

    const midTurnDispose = observeAll(makeMonitor(), [
      started(1),
      { type: 'session.status', status: 'running' },
      { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' },
    ]);
    midTurnDispose.dispose();
    expect(midTurnDispose.finalize().violations).toEqual([]);
  });

  it('反例：回合闭合后停在 running，以及 Pi closed("disposed") / 驱动 dispose() 掩盖漏发 idle 均必须拦截', () => {
    const stuckRunning = observeAll(makeMonitor(), [
      started(1),
      { type: 'session.status', status: 'running' },
      ended(1),
    ]).finalize();
    expect(codes(stuckRunning)).toEqual(['session.status.running-at-finalize']);
    expect(stuckRunning.ok).toBe(false);
    expect(stuckRunning.violations[0]?.detail).toEqual({
      status: 'running',
      pendingIdleAfterNormalTurn: true,
    });

    const piMasked = observeAll(makeMonitor(), [
      started(1),
      { type: 'session.status', status: 'running' },
      ended(1),
      { type: 'session.status', status: 'closed', detail: 'disposed' },
    ]).finalize();
    expect(codes(piMasked)).toEqual(['session.status.running-at-finalize']);
    expect(piMasked.ok).toBe(false);
    expect(piMasked.violations[0]?.detail).toEqual({
      status: 'closed',
      pendingIdleAfterNormalTurn: true,
    });

    const normalThenDispose = observeAll(makeMonitor(), [
      started(1),
      { type: 'session.status', status: 'running' },
      ended(1),
    ]);
    normalThenDispose.dispose();
    const normalThenDisposeReport = normalThenDispose.finalize();
    expect(codes(normalThenDisposeReport)).toEqual(['session.status.running-at-finalize']);
    expect(normalThenDisposeReport.violations[0]?.detail).toEqual({
      status: 'running',
      pendingIdleAfterNormalTurn: true,
    });
  });
});
