import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent } from '@shared/types';

const logState = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
}));
const auditState = vi.hoisted(() => {
  const listeners = new Set<(entry: unknown) => void>();
  return {
    record: vi.fn(),
    listeners,
    subscribe: vi.fn((listener: (entry: unknown) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
    /** 只投递给最新订阅者：测试隔离，避免历史 monitor 的监听器串味。 */
    emit(entry: unknown) {
      const listener = [...listeners].at(-1);
      if (listener !== undefined) listener(entry);
    },
  };
});

vi.mock('../log/logger', () => ({ log: logState }));
vi.mock('./compatAudit', () => ({ compatAudit: auditState }));

import {
  ALL_INVARIANT_CODES,
  CI_ONLY_CODES,
  createInvariantLedger,
  INVARIANT_CODE_DISPOSITION,
  INVARIANT_MAX_ACTIVE_RETRIES,
  INVARIANT_MAX_ACTIVE_TOOLS,
  INVARIANT_MAX_BACKGROUND_TASKS,
  INVARIANT_MAX_EVICTED_SESSIONS,
  INVARIANT_MAX_EVICTED_TOOL_IDS,
  INVARIANT_MAX_OFFERED_OPTIONS,
  INVARIANT_MAX_OPEN_TURNS,
  INVARIANT_MAX_PERMISSION_ANSWERS,
  INVARIANT_MAX_RETAINED_VIOLATIONS,
  INVARIANT_MAX_RETIRED_SESSIONS,
  INVARIANT_MAX_SESSIONS,
  INVARIANT_MAX_TERMINAL_TOOLS,
  INVARIANT_RETIRED_TTL_MS,
  INVARIANT_TURN_WINDOW,
  RUNTIME_CODES,
  type TurnInvariantCode,
} from './turnInvariantLedger';
import { TurnInvariantMonitor } from './turnInvariantMonitor';

const SESSION = 'invariant-session';
const ENGINE = 'kimi' as const;

function monitor(): TurnInvariantMonitor {
  return new TurnInvariantMonitor();
}

function codes(): string[] {
  return auditState.record.mock.calls.map((call) => String(call[2]));
}

function details(): unknown[] {
  return auditState.record.mock.calls.map((call) => call[3]);
}

function ended(turnId: number) {
  return { type: 'turn.ended', turnId, stopReason: 'end_turn' } as const;
}

/** fail-open 专用：模拟 wire 解码后的畸形帧（编译期 EngineEvent 联合类型表达不了缺字段）。 */
function malformedEvent(payload: Record<string, unknown>): EngineEvent {
  return JSON.parse(JSON.stringify(payload));
}

beforeEach(() => {
  logState.warn.mockClear();
  auditState.record.mockClear();
  auditState.subscribe.mockClear();
  auditState.listeners.clear();
});

describe('TurnInvariantMonitor（生产侧运行时观测）', () => {
  it('turn 生命周期：重复 started / before-start / 重复 ended 都留痕', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    m.observe(SESSION, ENGINE, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    m.observe(SESSION, ENGINE, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    expect(codes()).toEqual([
      'turn.started.duplicate',
      'turn.ended.before-start',
      'turn.ended.duplicate',
    ]);
  });

  it('重试链：回合结束未结清、结束后才结清都留痕', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'r1',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 10,
      nextAt: 0,
      message: 'rate limited',
    });
    m.observe(SESSION, ENGINE, { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    m.observe(SESSION, ENGINE, { type: 'turn.retry.recovered', turnId: 1, retryId: 'r1' });

    expect(codes()).toEqual([
      'turn.retry.unsettled-at-turn-end',
      'turn.retry.settled-after-turn-end',
    ]);
  });

  it('工具卡：回合计终仍有前台 in_progress 留痕；background 卡豁免', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'fg',
      toolName: 'bash',
      toolKind: 'execute',
      status: 'in_progress',
    });
    m.observe(SESSION, ENGINE, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bg',
      toolName: 'task',
      toolKind: 'task',
      status: 'in_progress',
      content: { background: true },
    });
    m.observe(SESSION, ENGINE, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    expect(codes()).toEqual(['tool.in-progress-at-turn-end']);
  });

  it('工具终态丢掉开卡的 diff/locations 留痕（同一 code 只记一条审计）', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'edit-1',
      toolName: 'edit',
      toolKind: 'edit',
      status: 'in_progress',
      locations: ['/tmp/a.ts'],
      content: { diff: { path: '/tmp/a.ts', oldText: 'a', newText: 'b' } },
    });
    m.observe(SESSION, ENGINE, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'edit-1',
      toolName: 'edit',
      toolKind: 'edit',
      status: 'completed',
      content: { text: 'done' },
    });

    expect(codes()).toEqual(['tool.structure-lost']);
    expect(details()).toEqual([{ sessionId: SESSION, toolCallId: 'edit-1', field: 'locations' }]);
    expect(logState.warn).toHaveBeenCalledTimes(1);
  });

  it('permission.resolved 的选项必须是请求提供过的', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, {
      type: 'permission.request',
      turnId: 1,
      requestId: 'req-1',
      isQuestion: false,
      title: 'allow?',
      options: [
        { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
      ],
    });
    m.observe(SESSION, ENGINE, { type: 'permission.resolved', requestId: 'req-1', optionId: 'approve' });
    m.observe(SESSION, ENGINE, { type: 'permission.resolved', requestId: 'req-1', optionId: 'once' });

    expect(codes()).toEqual(['permission.option-not-offered']);
  });

  it('reset/forget 的 after-close 属 ci-only：不进 compatAudit；reset 后新代正常观测', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.reset(SESSION);
    // close→wake 的新代 pre-turn 帧（早于 turn.started）：必须正常建 state。
    m.observe(SESSION, ENGINE, { type: 'session.status', status: 'starting' });
    m.observe(SESSION, ENGINE, { type: 'models.update', current: 'm1', available: ['m1'] });
    m.observe(SESSION, ENGINE, {
      type: 'permission.request',
      turnId: 0,
      requestId: 'pre-turn',
      isQuestion: false,
      title: 'pre-turn',
      options: [],
    });
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 2 });
    m.observe(SESSION, ENGINE, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });

    m.forget(SESSION);
    m.observe(SESSION, ENGINE, { type: 'text.delta', turnId: 2, text: 'late after delete' });

    expect(codes()).toEqual([]);
    expect(logState.warn).not.toHaveBeenCalled();
  });

  it('reset 后同 sessionId 按全新状态处理（重复 started 不误报）', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.reset(SESSION);
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    expect(codes()).toEqual([]);
  });

  it('forget 后同 sessionId 按全新状态处理', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.forget(SESSION);
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    expect(codes()).toEqual([]);
  });

  it('dev 高亮：consoleHighlight 开启时违规同时写 console.warn（不改变审计/日志）', () => {
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const m = new TurnInvariantMonitor({ consoleHighlight: true });
      m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
      m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
      expect(spy).toHaveBeenCalledWith(
        '[engine-invariant]',
        'turn.started.duplicate',
        expect.objectContaining({ sessionId: SESSION, engine: ENGINE, code: 'turn.started.duplicate' }),
      );
      expect(codes()).toEqual(['turn.started.duplicate']);
      expect(logState.warn).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('TurnInvariantMonitor（runtime / ci-only 分流）', () => {
  it('ci-only 规则（重复 background settle）不进 compatAudit', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, {
      type: 'background.task.settled',
      taskId: 't1',
      status: 'completed',
    });
    m.observe(SESSION, ENGINE, {
      type: 'background.task.settled',
      taskId: 't1',
      status: 'completed',
    });

    expect(codes()).toEqual([]);
    expect(logState.warn).not.toHaveBeenCalled();
  });

  it('规则码完整分区：RUNTIME ∪ CI_ONLY === ALL 且交集为空', () => {
    const all = new Set(ALL_INVARIANT_CODES);
    const union = new Set<TurnInvariantCode>([...RUNTIME_CODES, ...CI_ONLY_CODES]);
    expect(union).toEqual(all);
    expect([...RUNTIME_CODES].filter((code) => CI_ONLY_CODES.has(code))).toEqual([]);
    expect(all.size).toBe(RUNTIME_CODES.size + CI_ONLY_CODES.size);
    // 显式全量清单：新规则漏登记或误删都会在这里红，而不是被派生集合自洽掩盖。
    expect([...ALL_INVARIANT_CODES].sort()).toEqual(
      [
        'background.status.active-at-finalize',
        'background.status.negative',
        'background.task.open-at-finalize',
        'background.task.settled-duplicate',
        'event.after-close',
        'event.after-seal',
        'permission.answer.unresolved-at-finalize',
        'permission.blocking-mismatch',
        'permission.foreground-unsettled-at-turn-end',
        'permission.option-not-offered',
        'permission.premature-cancel-on-turn-end',
        'permission.resolved.answer-mismatch',
        'permission.tombstone-replay-conflict',
        'session.status.activity-after-idle',
        'session.status.running-at-finalize',
        'steer.confirmed-unknown-or-stale-epoch',
        'steer.echo-after-own-turn-end',
        'steer.echo-duplicate',
        'steer.unsettled-at-turn-end',
        'tool.in-progress-at-turn-end',
        'tool.structure-lost',
        'turn.ended-order-inversion',
        'turn.ended.before-start',
        'turn.ended.duplicate',
        'turn.ended.stale',
        'turn.open-at-finalize',
        'turn.retry.active-at-finalize',
        'turn.retry.settled-after-turn-end',
        'turn.retry.unsettled-at-turn-end',
        'turn.started.duplicate',
        'usage.timing-conservation',
      ].sort(),
    );
    for (const code of ALL_INVARIANT_CODES) {
      expect(INVARIANT_CODE_DISPOSITION[code]).toBe(
        RUNTIME_CODES.has(code) ? 'runtime' : 'ci-only',
      );
    }
  });

  it('runtime：idle 后更高 turnId 的新工作报警，旧回合迟到补丁与正常续跑不误报', () => {
    const violations: string[] = [];
    const ledger = createInvariantLedger({
      onViolation: (violation) => violations.push(violation.code),
    });
    ledger.observe(SESSION, { type: 'turn.started', turnId: 45 });
    ledger.observe(SESSION, ended(45));
    ledger.observe(SESSION, { type: 'session.status', status: 'idle' });
    ledger.observe(SESSION, { type: 'text.delta', turnId: 45, text: 'late old text' });
    ledger.observe(SESSION, { type: 'tool.upsert', turnId: 45, toolCallId: 'old-tool', status: 'completed' });
    expect(violations).toEqual([]);

    ledger.observe(SESSION, { type: 'thinking.delta', turnId: 46, text: 'unclaimed new work' });
    expect(violations).toEqual(['session.status.activity-after-idle']);
    ledger.observe(SESSION, { type: 'text.delta', turnId: 46, text: 'same mismatch is latched' });
    expect(violations).toHaveLength(1);

    ledger.observe(SESSION, { type: 'turn.started', turnId: 46 });
    ledger.observe(SESSION, { type: 'session.status', status: 'running' });
    ledger.observe(SESSION, { type: 'text.delta', turnId: 46, text: 'legitimate continuation' });
    expect(violations).toHaveLength(1);
  });

  it('runtime：并发回合被提前 idle 覆盖后，已开回合的后续活动仍必须报警', () => {
    const violations: string[] = [];
    const ledger = createInvariantLedger({
      onViolation: (violation) => violations.push(violation.code),
    });
    ledger.observe(SESSION, { type: 'turn.started', turnId: 1 });
    ledger.observe(SESSION, { type: 'turn.started', turnId: 2 });
    ledger.observe(SESSION, { type: 'session.status', status: 'idle' });
    ledger.observe(SESSION, { type: 'text.delta', turnId: 2, text: 'continuation still running' });
    expect(violations).toEqual(['session.status.activity-after-idle']);
  });

  it('runtime：冷启动开卡与既有卡原地更新不误报，未认领的新工作仍报警', () => {
    const violations: string[] = [];
    const ledger = createInvariantLedger({
      onViolation: (violation) => violations.push(violation.code),
    });
    ledger.observe(SESSION, { type: 'session.status', status: 'idle' });
    ledger.observe(SESSION, {
      type: 'tool.upsert', turnId: 0, toolCallId: 'cold-task', toolName: 'task', status: 'in_progress',
    });
    ledger.observe(SESSION, {
      type: 'tool.upsert', turnId: 7, toolCallId: 'cold-task', toolName: 'task', status: 'in_progress',
    });
    expect(violations).toEqual([]);
    ledger.observe(SESSION, { type: 'text.delta', turnId: 8, text: 'work without a turn.started' });
    expect(violations).toEqual(['session.status.activity-after-idle']);
  });

  it('CI_ONLY 的 finalize / background-close 规则不进 compatAudit', () => {
    for (const code of CI_ONLY_CODES) {
      expect(RUNTIME_CODES.has(code)).toBe(false);
    }
    const m = monitor();
    // 可达的 ci-only 规则：重复后台结算 + forget 后的迟到帧。
    m.observe(SESSION, ENGINE, {
      type: 'background.task.settled',
      taskId: 't1',
      status: 'completed',
    });
    m.observe(SESSION, ENGINE, {
      type: 'background.task.settled',
      taskId: 't1',
      status: 'completed',
    });
    m.forget(SESSION);
    m.observe(SESSION, ENGINE, { type: 'text.delta', turnId: 1, text: 'late' });
    expect(codes()).toEqual([]);
    expect(logState.warn).not.toHaveBeenCalled();
  });

  it('runtime 规则按 code 聚合：首条 warn + 同 code 计数汇总', () => {
    const m = monitor();
    for (let i = 0; i < 3; i += 1) {
      m.observe(SESSION, ENGINE, {
        type: 'background.status',
        change: 'started',
        alive: -1,
        pending: 0,
      });
    }

    expect(codes()).toEqual(['background.status.negative']);
    expect(logState.warn).toHaveBeenCalledTimes(1);

    const violations: string[] = [];
    const ledger = createInvariantLedger({
      dedupeByCode: true,
      retainViolations: false,
      onViolation: (violation) => violations.push(violation.code),
    });
    for (let i = 0; i < 3; i += 1) {
      ledger.observe(SESSION, {
        type: 'background.status',
        change: 'started',
        alive: -1,
        pending: 0,
      });
    }
    const stats = ledger.stats(SESSION);
    expect(violations).toEqual(['background.status.negative']);
    expect(stats.reported).toBe(1);
    expect(stats.reportedOccurrences).toBe(3);
  });

  it('正向控制：真实 protocol-mismatch 能命中审计过滤器（负断言非恒真）', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });

    expect(auditState.record).toHaveBeenCalledTimes(1);
    expect(auditState.record).toHaveBeenCalledWith(
      ENGINE,
      'protocol-mismatch',
      'turn.started.duplicate',
      { sessionId: SESSION, turnId: 1 },
    );
    expect(codes()).toEqual(['turn.started.duplicate']);
    // 审计 helper 的过滤器还要求 code ∈ INVARIANT_CODES：这条正向控制同时钉住该集合。
    expect(ALL_INVARIANT_CODES.has('turn.started.duplicate')).toBe(true);
  });

  it('reset 清状态与违例且不留 tombstone；forget 才让迟到帧记 after-close', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, { type: 'turn.started', turnId: 1 });
    ledger.observe(SESSION, { type: 'turn.started', turnId: 1 });
    expect(ledger.violations(SESSION).map((violation) => violation.code)).toEqual([
      'turn.started.duplicate',
    ]);

    ledger.reset(SESSION);
    expect(ledger.violations(SESSION)).toEqual([]);
    expect(ledger.stats().retainedViolations).toBe(0);
    ledger.observe(SESSION, { type: 'session.status', status: 'starting' });
    ledger.observe(SESSION, { type: 'models.update', current: 'm1', available: ['m1'] });
    ledger.observe(SESSION, {
      type: 'permission.request',
      turnId: 0,
      requestId: 'pre-turn',
      isQuestion: false,
      title: 'pre-turn',
      options: [],
    });
    ledger.observe(SESSION, { type: 'text.delta', turnId: 2, text: 'after reset' });
    expect(ledger.violations(SESSION)).toEqual([]);
    expect(ledger.stats(SESSION).sessions).toBe(1);
    expect(ledger.stats(SESSION).offeredOptions).toBe(1);
    expect(ledger.stats().retired).toBe(0);

    ledger.forget(SESSION);
    expect(ledger.stats().retired).toBe(1);
    ledger.observe(SESSION, { type: 'text.delta', turnId: 2, text: 'after delete' });
    expect(ledger.violations(SESSION).map((violation) => violation.code)).toEqual([
      'event.after-close',
    ]);
  });
});

describe('TurnInvariantLedger（有界与语义细节）', () => {
  it('200 turns → openTurns 128，recentStarted/recentEnded 64', () => {
    const ledger = createInvariantLedger();
    for (let turnId = 1; turnId <= 200; turnId += 1) {
      ledger.observe(SESSION, { type: 'turn.started', turnId });
    }
    let stats = ledger.stats(SESSION);
    expect(stats.openTurns).toBe(INVARIANT_MAX_OPEN_TURNS);
    expect(stats.recentStarted).toBe(INVARIANT_TURN_WINDOW);

    for (let turnId = 1; turnId <= 200; turnId += 1) {
      ledger.observe(SESSION, ended(turnId));
    }
    stats = ledger.stats(SESSION);
    expect(stats.openTurns).toBe(0);
    expect(stats.recentEnded).toBe(INVARIANT_TURN_WINDOW);
  });

  it('400 工具 → terminalTools 256；活跃工具 512 且回合结束清掉前台 in_progress', () => {
    const ledger = createInvariantLedger();
    for (let i = 0; i < 400; i += 1) {
      ledger.observe(SESSION, {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: `t${i}`,
        status: 'in_progress',
      });
      ledger.observe(SESSION, {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: `t${i}`,
        status: 'completed',
      });
    }
    expect(ledger.stats(SESSION).activeTools).toBe(0);
    expect(ledger.stats(SESSION).terminalTools).toBe(INVARIANT_MAX_TERMINAL_TOOLS);

    const active = createInvariantLedger({ retainViolations: false });
    active.observe(SESSION, { type: 'turn.started', turnId: 1 });
    for (let i = 0; i < 600; i += 1) {
      active.observe(SESSION, {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: `a${i}`,
        status: 'in_progress',
      });
    }
    expect(active.stats(SESSION).activeTools).toBe(INVARIANT_MAX_ACTIVE_TOOLS);
    active.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bg',
      status: 'in_progress',
      content: { background: true },
    });
    active.observe(SESSION, ended(1));
    expect(active.stats(SESSION).activeTools).toBe(1);
  });

  it('200 请求/应答 → offeredOptions / permissionAnswers 64', () => {
    const ledger = createInvariantLedger();
    for (let i = 0; i < 200; i += 1) {
      ledger.observe(SESSION, {
        type: 'permission.request',
        turnId: 1,
        requestId: `req-${i}`,
        isQuestion: false,
        title: 'q',
        options: [{ optionId: 'a', name: 'A', kind: 'allow_once' }],
      });
    }
    expect(ledger.stats(SESSION).offeredOptions).toBe(INVARIANT_MAX_OFFERED_OPTIONS);

    for (let i = 0; i < 200; i += 1) {
      ledger.notePermissionAnswer(SESSION, `answer-${i}`, 'a');
    }
    expect(ledger.stats(SESSION).permissionAnswers).toBe(INVARIANT_MAX_PERMISSION_ANSWERS);
  });

  it('100 会话 → state 64；400 会话 → 驱逐 tombstone 256', () => {
    const hundred = createInvariantLedger();
    for (let i = 0; i < 100; i += 1) {
      hundred.observe(`session-${i}`, { type: 'turn.started', turnId: 1 });
    }
    expect(hundred.stats().sessions).toBe(INVARIANT_MAX_SESSIONS);
    expect(hundred.stats().evictedSessions).toBe(100 - INVARIANT_MAX_SESSIONS);

    const fourHundred = createInvariantLedger();
    for (let i = 0; i < 400; i += 1) {
      fourHundred.observe(`bulk-${i}`, { type: 'turn.started', turnId: 1 });
    }
    expect(fourHundred.stats().sessions).toBe(INVARIANT_MAX_SESSIONS);
    expect(fourHundred.stats().evictedSessions).toBe(INVARIANT_MAX_EVICTED_SESSIONS);
  });

  it('活跃重试 / 已结算后台任务 / 保留违例均有精确上限', () => {
    const retries = createInvariantLedger();
    for (let i = 0; i < 200; i += 1) {
      retries.observe(SESSION, {
        type: 'turn.retry.scheduled',
        turnId: 1,
        retryId: `r${i}`,
        attempt: 1,
        maxAttempts: 3,
        delayMs: 1,
        nextAt: 2,
        message: 'rate limited',
      });
    }
    expect(retries.stats(SESSION).activeRetries).toBe(INVARIANT_MAX_ACTIVE_RETRIES);

    const settled = createInvariantLedger();
    for (let i = 0; i < 1_000; i += 1) {
      settled.observe(SESSION, {
        type: 'background.task.settled',
        taskId: `task-${i}`,
        status: 'completed',
      });
    }
    expect(settled.stats(SESSION).settledTaskIds).toBe(INVARIANT_MAX_BACKGROUND_TASKS);

    const retained = createInvariantLedger();
    for (let turnId = 1; turnId <= 2_500; turnId += 1) {
      retained.observe(SESSION, ended(turnId));
    }
    const stats = retained.stats();
    expect(stats.retainedViolations).toBe(INVARIANT_MAX_RETAINED_VIOLATIONS);
    expect(stats.droppedViolations).toBe(500);
    expect(retained.violations(SESSION)).toHaveLength(INVARIANT_MAX_RETAINED_VIOLATIONS);
  });

  it('retired / 驱逐 tombstone 工具 id 均有精确上限', () => {
    expect(INVARIANT_MAX_RETIRED_SESSIONS).toBe(64);
    expect(INVARIANT_MAX_EVICTED_TOOL_IDS).toBe(64);
    expect(INVARIANT_MAX_EVICTED_TOOL_IDS).toBeLessThan(INVARIANT_MAX_ACTIVE_TOOLS);

    const retired = createInvariantLedger();
    const forgotten = INVARIANT_MAX_RETIRED_SESSIONS + 36;
    for (let i = 0; i < forgotten; i += 1) retired.forget(`retired-${i}`);
    expect(retired.stats().retired).toBe(INVARIANT_MAX_RETIRED_SESSIONS);
    // 最老的 tombstone 已被挤出：迟到帧不再记 after-close（按未知会话重新建 state）。
    retired.observe('retired-0', { type: 'text.delta', turnId: 1, text: 'late' });
    expect(retired.violations('retired-0')).toEqual([]);
    // 最新的 tombstone 仍在：迟到帧必须留证。
    retired.observe(`retired-${forgotten - 1}`, {
      type: 'text.delta',
      turnId: 1,
      text: 'late',
    });
    expect(
      retired.violations(`retired-${forgotten - 1}`).map((violation) => violation.code),
    ).toEqual(['event.after-close']);

    const evicted = createInvariantLedger();
    evicted.observe(SESSION, { type: 'turn.started', turnId: 1 });
    const toolCount = INVARIANT_MAX_EVICTED_TOOL_IDS + 36;
    for (let i = 0; i < toolCount; i += 1) {
      evicted.observe(SESSION, {
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: `t${i}`,
        status: 'in_progress',
      });
    }
    // 灌满会话表会让最老的 SESSION 被驱逐；tombstone 只保留最后 N 个工具 id。
    for (let i = 0; i < INVARIANT_MAX_SESSIONS; i += 1) {
      evicted.observe(`other-${i}`, { type: 'turn.started', turnId: 1 });
    }
    expect(evicted.stats(SESSION).sessions).toBe(0);

    // tombstone 不对外暴露（只影响内存占用）；这里读内部 Map 钉住上限，
    // 避免为了测试给生产 ledger 增加公开面。
    const tombstones = Reflect.get(evicted, 'evicted');
    expect(tombstones).toBeInstanceOf(Map);
    if (!(tombstones instanceof Map)) throw new Error('ledger.evicted 不是 Map');
    const compact = tombstones.get(SESSION);
    expect(compact).toBeDefined();
    const activeToolIds = Reflect.get(compact, 'activeToolIds');
    expect(activeToolIds).toBeInstanceOf(Set);
    if (!(activeToolIds instanceof Set)) throw new Error('tombstone.activeToolIds 不是 Set');
    expect(activeToolIds.size).toBe(INVARIANT_MAX_EVICTED_TOOL_IDS);
    expect(activeToolIds.has('t0')).toBe(false);
    expect(activeToolIds.has(`t${toolCount - 1}`)).toBe(true);
  });

  it('retired tombstone 按注入时钟精确过期', () => {
    let now = 10_000;
    const ledger = createInvariantLedger({ now: () => now });
    ledger.observe(SESSION, { type: 'turn.started', turnId: 1 });
    ledger.forget(SESSION);

    ledger.observe(SESSION, { type: 'text.delta', turnId: 1, text: 'within ttl' });
    now += INVARIANT_RETIRED_TTL_MS;
    ledger.observe(SESSION, { type: 'text.delta', turnId: 1, text: 'at ttl' });
    now += 1;
    ledger.observe(SESSION, { type: 'text.delta', turnId: 1, text: 'after ttl' });

    expect(ledger.violations(SESSION).map((violation) => violation.code)).toEqual([
      'event.after-close',
      'event.after-close',
    ]);
    expect(ledger.stats(SESSION).sessions).toBe(1);
  });

  it('驱逐 200 个活跃会话后，迟到终态归 stale/duplicate 而非 before-start', () => {
    const ledger = createInvariantLedger();
    for (let i = 0; i < 200; i += 1) {
      ledger.observe(`active-${i}`, { type: 'turn.started', turnId: 1 });
    }
    expect(ledger.stats().sessions).toBe(INVARIANT_MAX_SESSIONS);
    expect(ledger.stats('active-0').sessions).toBe(0);

    ledger.observe('active-0', ended(1));
    ledger.observe('active-0', ended(1));
    const codes = ledger.violations('active-0').map((violation) => violation.code);
    expect(codes).toEqual(['turn.ended.stale', 'turn.ended.duplicate']);
    expect(codes).not.toContain('turn.ended.before-start');
  });

  it('驱逐活跃会话后迟到工具终态不外报结构丢失，也不重建 state', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, { type: 'turn.started', turnId: 1 });
    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'edit-1',
      status: 'in_progress',
      locations: ['/tmp/a.ts'],
      content: { diff: { path: '/tmp/a.ts', oldText: 'a', newText: 'b' } },
    });
    for (let i = 0; i < INVARIANT_MAX_SESSIONS + 8; i += 1) {
      ledger.observe(`other-${i}`, { type: 'turn.started', turnId: 1 });
    }
    expect(ledger.stats(SESSION).sessions).toBe(0);

    ledger.observe(SESSION, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'edit-1',
      status: 'completed',
      content: { text: 'done' },
    });
    expect(ledger.violations(SESSION)).toEqual([]);
    expect(ledger.stats(SESSION).sessions).toBe(0);
  });

  it('会话 LRU 优先驱逐已闭合/静默会话（即使它是最新插入的）', () => {
    const ledger = createInvariantLedger();
    for (let i = 0; i < INVARIANT_MAX_SESSIONS; i += 1) {
      ledger.observe(`quiet-${i}`, { type: 'turn.started', turnId: 1 });
    }
    // 只闭合**最新**插入的 quiet-63：若驱逐退化为「最老优先」，被赶走的是 quiet-0，
    // 本用例会红。这样才真正证明「优先驱逐闭合/静默」，而不是碰巧和 LRU 同向。
    ledger.observe(`quiet-${INVARIANT_MAX_SESSIONS - 1}`, ended(1));
    ledger.observe('new-session', { type: 'turn.started', turnId: 1 });

    expect(ledger.stats().sessions).toBe(INVARIANT_MAX_SESSIONS);
    expect(ledger.stats().evictedSessions).toBe(1);
    expect(ledger.stats(`quiet-${INVARIANT_MAX_SESSIONS - 1}`).sessions).toBe(0);
    expect(ledger.stats('quiet-0').sessions).toBe(1);
    expect(ledger.stats(`quiet-${INVARIANT_MAX_SESSIONS - 2}`).sessions).toBe(1);
    expect(ledger.stats('new-session').sessions).toBe(1);
  });

  it('畸形帧 fail-open：permission.options / background.snapshot 不抛且计 monitor.error', () => {
    const ledger = createInvariantLedger();
    const malformedPermission = malformedEvent({
      type: 'permission.request',
      turnId: 1,
      requestId: 'bad-permission',
      isQuestion: false,
      title: 'bad',
    });
    const malformedSnapshot = malformedEvent({
      type: 'background.tasks',
      snapshot: {},
    });

    expect(() => ledger.observe(SESSION, malformedPermission)).not.toThrow();
    expect(() => ledger.observe(SESSION, malformedSnapshot)).not.toThrow();
    expect(ledger.stats().monitorErrors).toBe(2);

    ledger.observe(SESSION, { type: 'turn.started', turnId: 1 });
    expect(ledger.stats(SESSION).openTurns).toBe(1);

    const m = monitor();
    expect(() => m.observe(SESSION, ENGINE, malformedPermission)).not.toThrow();
    expect(() => m.observe(SESSION, ENGINE, malformedSnapshot)).not.toThrow();
    expect(codes()).toEqual([]);
  });

  it('background 粘性：后续帧省略 background 仍按后台卡豁免', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bg',
      toolName: 'task',
      toolKind: 'task',
      status: 'in_progress',
      content: { background: true },
    });
    m.observe(SESSION, ENGINE, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'bg',
      toolName: 'task',
      toolKind: 'task',
      status: 'in_progress',
    });
    m.observe(SESSION, ENGINE, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    expect(codes()).toEqual([]);
  });

  it('复合重试键：同名 retryId 分属不同回合，结清一回合不抹掉另一回合', () => {
    const m = monitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, {
      type: 'turn.retry.scheduled',
      turnId: 1,
      retryId: 'r1',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 10,
      nextAt: 0,
      message: 'rate limited',
    });
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 2 });
    m.observe(SESSION, ENGINE, {
      type: 'turn.retry.scheduled',
      turnId: 2,
      retryId: 'r1',
      attempt: 1,
      maxAttempts: 3,
      delayMs: 10,
      nextAt: 0,
      message: 'rate limited',
    });
    m.observe(SESSION, ENGINE, { type: 'turn.retry.recovered', turnId: 2, retryId: 'r1' });
    m.observe(SESSION, ENGINE, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    expect(codes()).toEqual(['turn.retry.unsettled-at-turn-end']);
  });

  it('窗口外的迟到终态记 turn.ended.stale，不误判 before-start', () => {
    const m = monitor();
    for (let turnId = 1; turnId <= 100; turnId += 1) {
      m.observe(SESSION, ENGINE, { type: 'turn.started', turnId });
    }
    for (let turnId = 1; turnId <= 100; turnId += 1) {
      m.observe(SESSION, ENGINE, ended(turnId));
    }
    m.observe(SESSION, ENGINE, ended(1));
    m.observe(SESSION, ENGINE, ended(101));

    expect(codes()).toEqual(['turn.ended.stale', 'turn.ended.before-start']);
  });

  it('permission 多选逐项校验 optionId 是否提供过', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, {
      type: 'permission.request',
      turnId: 1,
      requestId: 'q1',
      isQuestion: false,
      title: 'choose',
      options: [
        { optionId: 'a', name: 'A', kind: 'allow_once' },
        { optionId: 'b', name: 'B', kind: 'allow_once' },
      ],
    });
    ledger.observe(SESSION, {
      type: 'permission.resolved',
      requestId: 'q1',
      optionId: ['a', 'z'],
    });

    const violations = ledger.violations(SESSION);
    expect(violations.map((violation) => violation.code)).toEqual([
      'permission.option-not-offered',
    ]);
    expect(violations[0]?.detail).toMatchObject({ requestId: 'q1', optionId: 'z' });
  });

  it('toolTerminalSemantics 显式帧语义声明覆盖引擎默认查表', () => {
    const feedToolStructureDrop = (ledger: ReturnType<typeof createInvariantLedger>, engine: 'claude' | 'kimi') => {
      ledger.observe(SESSION, { type: 'turn.started', turnId: 1 }, engine);
      ledger.observe(
        SESSION,
        {
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 'edit-2',
          toolName: 'edit',
          toolKind: 'edit',
          status: 'in_progress',
          locations: ['/tmp/x.ts'],
        },
        engine,
      );
      ledger.observe(
        SESSION,
        {
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 'edit-2',
          toolName: 'edit',
          toolKind: 'edit',
          status: 'completed',
          content: { text: 'done' },
        },
        engine,
      );
    };

    const strictOnClaude = createInvariantLedger({ toolTerminalSemantics: 'snapshot' });
    feedToolStructureDrop(strictOnClaude, 'claude');
    expect(strictOnClaude.violations(SESSION).map((v) => v.code)).toEqual(['tool.structure-lost']);

    const foldMergedOnKimi = createInvariantLedger({ toolTerminalSemantics: 'fold-merged' });
    feedToolStructureDrop(foldMergedOnKimi, 'kimi');
    expect(foldMergedOnKimi.violations(SESSION)).toEqual([]);
  });

  it('background.task.reset 仅清理引擎拥有任务，保留 owner=host 宿主任务', () => {
    const ledger = createInvariantLedger();
    ledger.observe(SESSION, {
      type: 'background.task.upsert',
      task: {
        id: 'eng-1',
        engine: 'kimi',
        kind: 'shell',
        status: 'running',
        title: 'engine job',
        updatedAt: 1,
        cancellable: true,
        tracking: 'live',
        source: 'engine',
      },
    });
    ledger.observe(SESSION, {
      type: 'background.task.upsert',
      task: {
        id: 'xagent:h-1',
        engine: 'kimi',
        kind: 'subagent',
        status: 'running',
        title: 'host task',
        updatedAt: 2,
        cancellable: true,
        tracking: 'live',
        owner: 'host',
        source: 'derived',
      },
    });
    ledger.observe(SESSION, { type: 'background.task.reset' });
    expect(ledger.finalize(SESSION).background.openTaskIds).toEqual(['xagent:h-1']);

    ledger.observe(SESSION, {
      type: 'background.task.settled',
      taskId: 'xagent:h-1',
      status: 'completed',
      endedAt: 3,
    });
    expect(ledger.finalize(SESSION).background.openTaskIds).toEqual([]);
    expect(ledger.violations(SESSION)).toEqual([]);
  });
});

describe('TurnInvariantMonitor（compatAudit 冲突审计订阅）', () => {
  const conflictEntry = (sessionId: string, requestId: string) => ({
    engine: 'kimi',
    kind: 'interaction-tombstone-replay-conflict',
    detail: 'kap-summary',
    raw: {
      sessionId,
      id: requestId,
      kind: 'approval',
      source: 'reconcile-absent',
      count: 1,
    },
  });

  it('构造即订阅；冲突按 sessionId 路由进台账，同一会话同码只记录一次', () => {
    const seen: Array<{ sessionId: string; code: string }> = [];
    const m = new TurnInvariantMonitor({
      onRuntimeViolation: (sessionId, _engine, violation) => {
        seen.push({ sessionId, code: violation.code });
      },
    });
    expect(auditState.subscribe).toHaveBeenCalledTimes(1);
    expect(auditState.listeners.size).toBe(1);

    auditState.emit(conflictEntry('s1', 'int-1'));
    auditState.emit(conflictEntry('s1', 'int-2'));
    auditState.emit(conflictEntry('s2', 'int-3'));

    expect(seen).toEqual([
      { sessionId: 's1', code: 'permission.tombstone-replay-conflict' },
      { sessionId: 's2', code: 'permission.tombstone-replay-conflict' },
    ]);
    expect(auditState.record).toHaveBeenCalledWith(
      'kimi',
      'protocol-mismatch',
      'permission.tombstone-replay-conflict',
      {
        sessionId: 's1',
        requestId: 'int-1',
        interactionKind: 'approval',
        source: 'reconcile-absent',
        count: 1,
      },
    );
    m.dispose();
  });

  it('dispose 注销订阅且幂等：之后冲突审计不再进台账，已观测状态不受影响', () => {
    const m = new TurnInvariantMonitor();
    expect(auditState.listeners.size).toBe(1);
    m.dispose();
    m.dispose();
    expect(auditState.listeners.size).toBe(0);

    auditState.emit(conflictEntry('s1', 'int-1'));
    expect(codes()).toEqual([]);
  });

  it('监听器异常 fail-open：坏 raw 不打断后续业务观测', () => {
    const m = new TurnInvariantMonitor();
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('hostile audit summary');
        },
      },
    );
    expect(() =>
      auditState.emit({
        engine: 'kimi',
        kind: 'interaction-tombstone-replay-conflict',
        detail: 'kap-summary',
        raw: hostile,
      }),
    ).not.toThrow();

    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    expect(codes()).toEqual(['turn.started.duplicate']);
    m.dispose();
  });

  it('非冲突 kind / 非 kimi / 缺 sessionId 一律不路由（不误记到别的会话）', () => {
    const m = new TurnInvariantMonitor();
    auditState.emit({ engine: 'kimi', kind: 'interaction-tombstoned', detail: 'kap-summary', raw: { sessionId: 's1', id: 'x' } });
    auditState.emit({ engine: 'opencode', kind: 'interaction-tombstone-replay-conflict', detail: 'kap-summary', raw: { sessionId: 's1', id: 'x' } });
    auditState.emit({ engine: 'kimi', kind: 'interaction-tombstone-replay-conflict', detail: 'kap-summary', raw: { id: 'x' } });
    auditState.emit({ engine: 'kimi', kind: 'interaction-tombstone-replay-conflict', detail: 'kap-summary', raw: 'not-an-object' });

    expect(codes()).toEqual([]);
    m.dispose();
  });
});

// ---------------------------------------------------------------------------
// G1 steer 生命周期：生产 Monitor 只 surface 四条 runtime；ci-only 走静默收尾。
// ---------------------------------------------------------------------------

function steerProfile(
  ackMode: 'confirmable' | 'boundary-emulated' | 'unsupported',
  turnTopology: 'in-turn' | 'turn-splitting' | 'hybrid',
): { ackMode: typeof ackMode; turnTopology: typeof turnTopology } {
  return { ackMode, turnTopology };
}

describe('TurnInvariantMonitor / G1 steer 生命周期', () => {
  it('echo-duplicate：登记后的重复回显 surface 到审计；普通 prompt 双通道不报', () => {
    const m = new TurnInvariantMonitor({
      steerProfile: steerProfile('confirmable', 'in-turn'),
    });
    m.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, { type: 'user.echo', turnId: 1, text: 'steer', messageId: 'steer-1' });
    m.observe(SESSION, ENGINE, { type: 'user.echo', turnId: 1, text: 'steer', messageId: 'steer-1' });
    expect(codes()).toEqual(['steer.echo-duplicate']);
    expect(logState.warn).toHaveBeenCalled();

    const ordinary = new TurnInvariantMonitor();
    ordinary.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    ordinary.observe(SESSION, ENGINE, { type: 'user.echo', turnId: 1, text: 'hi', messageId: 'p1' });
    ordinary.observe(SESSION, ENGINE, { type: 'user.echo', turnId: 1, text: 'hi', messageId: 'p1' });
    expect(codes()).toEqual(['steer.echo-duplicate']);
    // 只有第一条是登记后的 steer；普通端不会新增审计。
    expect(auditState.record).toHaveBeenCalledTimes(1);
  });

  it('confirmed-unknown-or-stale-epoch：未登记 / 跨代确认 surface', () => {
    const m = new TurnInvariantMonitor({
      steerProfile: steerProfile('confirmable', 'in-turn'),
    });
    // 宿主已接线（同步过代次）后，未知 id 才可判定。
    m.noteSteerEpoch(SESSION, 1);
    m.observe(SESSION, ENGINE, { type: 'steer.confirmed', turnId: 1, messageId: 'ghost' });
    expect(codes()).toEqual(['steer.confirmed-unknown-or-stale-epoch']);

    const epoch = new TurnInvariantMonitor({
      steerProfile: steerProfile('confirmable', 'in-turn'),
    });
    epoch.noteSteerEpoch(SESSION, 1);
    epoch.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    epoch.noteSteerEpoch(SESSION, 2);
    epoch.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    epoch.observe(SESSION, ENGINE, { type: 'steer.confirmed', turnId: 1, messageId: 'steer-1' });
    expect(codes().at(-1)).toBe('steer.confirmed-unknown-or-stale-epoch');
  });

  it('echo-after-own-turn-end：已收尾回合的回显 surface；turnId:0 兜底不报', () => {
    const m = new TurnInvariantMonitor({
      steerProfile: steerProfile('confirmable', 'hybrid'),
    });
    m.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, ended(1));
    m.observe(SESSION, ENGINE, { type: 'user.echo', turnId: 1, text: 'steer', messageId: 'steer-1' });
    expect(codes()).toEqual(['steer.echo-after-own-turn-end']);

    auditState.record.mockClear();
    const boundary = new TurnInvariantMonitor({
      steerProfile: steerProfile('boundary-emulated', 'in-turn'),
    });
    boundary.noteSteerAccepted(SESSION, 'steer-2', { turnId: 1 });
    boundary.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    boundary.observe(SESSION, ENGINE, ended(1));
    boundary.observe(SESSION, ENGINE, { type: 'user.echo', turnId: 0, text: 'steer', messageId: 'steer-2' });
    // turnId:0 是契约 504 的边界兜底，不得误报。
    expect(codes()).toEqual([]);
  });

  it('turn.ended-order-inversion：非并发倒置 surface；同刻双开不报', () => {
    const m = new TurnInvariantMonitor();
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 2 });
    m.observe(SESSION, ENGINE, ended(2));
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, ended(1));
    expect(codes()).toEqual(['turn.ended-order-inversion']);

    auditState.record.mockClear();
    const concurrent = new TurnInvariantMonitor();
    concurrent.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    concurrent.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 2 });
    concurrent.observe(SESSION, ENGINE, ended(2));
    concurrent.observe(SESSION, ENGINE, ended(1));
    // 同刻双开 = 真并发后台，倒置合法。
    expect(codes()).toEqual([]);
  });

  it('steer.unsettled-at-turn-end 是 ci-only：不写 compatAudit，只在静默收尾取证', () => {
    const m = new TurnInvariantMonitor({
      steerProfile: steerProfile('confirmable', 'in-turn'),
    });
    m.noteSteerAccepted(SESSION, 'steer-1', { turnId: 1 });
    m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
    m.observe(SESSION, ENGINE, ended(1));
    expect(codes()).toEqual([]);
    const silent = m.evaluateSilentFinalize(SESSION, ENGINE);
    expect(silent.map((violation) => violation.code)).toContain('steer.unsettled-at-turn-end');
    // 去重：重复收尾不重复取证。
    expect(m.evaluateSilentFinalize(SESSION, ENGINE)).toEqual(silent);
  });

  it('session.status.running-at-finalize 是 ci-only 且暴露只读 hasOpenTurns', () => {
    const silentSeen: string[] = [];
    const runtimeSeen: string[] = [];
    const m = new TurnInvariantMonitor({
      onRuntimeViolation: (_sid, _eng, v) => runtimeSeen.push(v.code),
      onSilentInvariant: (_sid, _eng, v) => silentSeen.push(v.code),
    });
    try {
      expect(INVARIANT_CODE_DISPOSITION['session.status.running-at-finalize']).toBe('ci-only');
      expect(CI_ONLY_CODES.has('session.status.running-at-finalize')).toBe(true);
      expect(m.hasOpenTurns(SESSION)).toBe(false);

      m.observe(SESSION, ENGINE, { type: 'turn.started', turnId: 1 });
      m.observe(SESSION, ENGINE, { type: 'session.status', status: 'running' });
      expect(m.hasOpenTurns(SESSION)).toBe(true);

      m.observe(SESSION, ENGINE, ended(1));
      expect(m.hasOpenTurns(SESSION)).toBe(false);
      expect(codes()).toEqual([]);
      expect(runtimeSeen).toEqual([]);
      expect(logState.warn).not.toHaveBeenCalled();

      const report = m.evaluateSilentFinalize(SESSION, ENGINE);
      expect(report.map((v) => v.code)).toEqual(['session.status.running-at-finalize']);
      expect(silentSeen).toEqual(['session.status.running-at-finalize']);

      // 重复 evaluateSilentFinalize 去重（onSilentInvariant 不重复触发）。
      expect(m.evaluateSilentFinalize(SESSION, ENGINE).map((v) => v.code)).toEqual([
        'session.status.running-at-finalize',
      ]);
      expect(silentSeen).toEqual(['session.status.running-at-finalize']);

      m.reset(SESSION);
      expect(m.hasOpenTurns(SESSION)).toBe(false);
      expect(m.evaluateSilentFinalize(SESSION, ENGINE)).toEqual([]);
    } finally {
      m.dispose();
    }
  });

  it('usage.timing-conservation 是 runtime 且通过 TurnInvariantMonitor 上报审计', () => {
    const runtimeSeen: string[] = [];
    const m = new TurnInvariantMonitor({
      onRuntimeViolation: (_sid, _eng, v) => runtimeSeen.push(v.code),
    });
    try {
      expect(INVARIANT_CODE_DISPOSITION['usage.timing-conservation']).toBe('runtime');
      expect(RUNTIME_CODES.has('usage.timing-conservation')).toBe(true);
      m.observe(SESSION, 'omp', { type: 'turn.started', turnId: 1 });
      m.observe(SESSION, 'omp', {
        type: 'turn.ended',
        turnId: 1,
        stopReason: 'end_turn',
        durationMs: 2_000,
        apiDurationMs: 6_500,
      });
      expect(runtimeSeen).toEqual(['usage.timing-conservation']);
      expect(codes()).toEqual(['usage.timing-conservation']);
    } finally {
      m.dispose();
    }
  });
});
