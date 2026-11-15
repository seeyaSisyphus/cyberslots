import { describe, expect, it } from 'vitest';
import type { EngineEvent } from '@shared/types';
import {
  CanonicalLifecycleKernel,
  IR_FRAME_KINDS,
  assertValidCanonicalFrame,
  validateCanonicalFrame,
  type CanonicalFrame,
} from './index';

describe('Canonical IR & CanonicalLifecycleKernel', () => {
  it('覆盖全部 CanonicalFrame kind 并通过合法性与内核转换校验', () => {
    const samples: CanonicalFrame[] = [
      { kind: 'session.status', status: 'idle' },
      { kind: 'session.meta', patch: { engineSessionId: 's-1' } },
      { kind: 'session.contextLost', turnId: 1, reason: 'provider-session-conflict', transcript: 't' },
      { kind: 'turn.started', turnId: 1 },
      { kind: 'user.echo', turnId: 1, text: 'hello' },
      { kind: 'steer.confirmed', turnId: 1, messageId: 'm-1' },
      { kind: 'steer.cancelled', messageId: 'm-1', reason: 'engine' },
      { kind: 'text.delta', turnId: 1, text: 'chunk' },
      { kind: 'thinking.delta', turnId: 1, text: 'think' },
      { kind: 'thinking.promote', turnId: 1, text: 'promoted' },
      {
        kind: 'tool.upsert',
        turnId: 1,
        toolCallId: 'tc-1',
        mode: 'snapshot',
        toolName: 'bash',
        toolKind: 'execute',
        status: 'in_progress',
        content: { command: 'ls' },
        locations: ['/tmp/a.ts'],
      },
      { kind: 'plan.update', turnId: 1, entries: [] },
      { kind: 'plan.document', turnId: 1, text: '# Plan' },
      {
        kind: 'permission.request',
        turnId: 1,
        requestId: 'req-1',
        isQuestion: false,
        title: 'Run command?',
        options: [],
      },
      { kind: 'permission.resolved', requestId: 'req-1', optionId: 'allow' },
      { kind: 'commands.update', commands: [] },
      { kind: 'models.update', current: 'm1', available: ['m1'] },
      { kind: 'subagents.update', applied: true },
      { kind: 'subagents.conflict', active: false },
      { kind: 'modes.update', current: 'default', available: ['default'], planMode: false },
      { kind: 'thinking.update', current: 'high', available: ['high'] },
      { kind: 'usage.update', used: 10, size: 100 },
      { kind: 'usage.subagent-duration', turnId: 1, durationMs: 25 },
      { kind: 'swarm.update', active: false },
      { kind: 'tower.update', active: false },
      { kind: 'tower.members', running: 0, total: 0 },
      { kind: 'goal.update', goal: null },
      { kind: 'background.status', change: 'started', alive: 1, pending: 0 },
      {
        kind: 'turn.retry.scheduled',
        turnId: 1,
        retryId: 'r-1',
        attempt: 1,
        maxAttempts: 3,
        delayMs: 1000,
        nextAt: 2000,
        message: 'retry',
      },
      { kind: 'turn.retry.started', turnId: 1, retryId: 'r-1', attempt: 1 },
      { kind: 'turn.retry.recovered', turnId: 1, retryId: 'r-1' },
      { kind: 'turn.retry.exhausted', turnId: 1, retryId: 'r-1', attempts: 3 },
      { kind: 'turn.retry.cancelled', turnId: 1, retryId: 'r-1' },
      { kind: 'system.notice', turnId: 1, text: 'notice' },
      { kind: 'error', turnId: 1, message: 'boom', source: 'engine' },
      { kind: 'turn.ended', turnId: 1, stopReason: 'end_turn' },
    ];

    expect(new Set(samples.map((f) => f.kind))).toEqual(new Set(IR_FRAME_KINDS));

    const emitted: EngineEvent[] = [];
    const kernel = new CanonicalLifecycleKernel({ emit: (e) => emitted.push(e) });
    for (const sample of samples) {
      assertValidCanonicalFrame(sample);
      kernel.ingest(sample);
    }

    expect(emitted).toHaveLength(samples.length);
    const toolEvent = emitted.find((e) => e.type === 'tool.upsert');
    expect(toolEvent).toMatchObject({
      type: 'tool.upsert',
      toolCallId: 'tc-1',
      content: { command: 'ls' },
      locations: ['/tmp/a.ts'],
    });
    expect('mode' in (toolEvent as Record<string, unknown>)).toBe(false);
  });

  it('拒绝非法 CanonicalFrame 并在 kernel 默认模式抛出异常', () => {
    const badMissingMode = {
      kind: 'tool.upsert',
      turnId: 1,
      toolCallId: 'tc-bad',
    };
    const res = validateCanonicalFrame(badMissingMode);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.errors.some((e) => e.includes('mode'))).toBe(true);
    }

    const emitted: EngineEvent[] = [];
    const kernel = new CanonicalLifecycleKernel({ emit: (e) => emitted.push(e) });
    const badFrame = JSON.parse(JSON.stringify(badMissingMode)) as Parameters<CanonicalLifecycleKernel['ingest']>[0];
    expect(() => kernel.ingest(badFrame)).toThrow(/Invalid CanonicalFrame/);
    expect(emitted).toHaveLength(0);

    // 非法 toolCallId 也会被校验拦截
    const resEmptyId = validateCanonicalFrame({
      kind: 'tool.upsert',
      turnId: 1,
      toolCallId: '  ',
      mode: 'patch',
    });
    expect(resEmptyId.ok).toBe(false);
  });

  it('tool.upsert 按帧 mode="snapshot" 终态自动保留开卡结构', () => {
    const emitted: EngineEvent[] = [];
    const kernel = new CanonicalLifecycleKernel({ emit: (e) => emitted.push(e) });
    kernel.ingestAll([
      {
        kind: 'tool.upsert',
        turnId: 1,
        toolCallId: 'edit-1',
        mode: 'patch',
        toolName: 'edit',
        toolKind: 'edit',
        status: 'in_progress',
        content: { diff: { path: 'a.ts', oldText: 'a', newText: 'b' } },
        locations: ['/repo/a.ts'],
      },
      {
        kind: 'tool.upsert',
        turnId: 1,
        toolCallId: 'edit-1',
        mode: 'snapshot',
        status: 'completed',
        content: { text: 'saved' },
      },
    ]);

    expect(emitted).toHaveLength(2);
    expect(emitted[1]).toMatchObject({
      type: 'tool.upsert',
      status: 'completed',
      locations: ['/repo/a.ts'],
      content: {
        diff: { path: 'a.ts', oldText: 'a', newText: 'b' },
        text: 'saved',
      },
    });
  });

  it('追踪会话状态机/代次、去重重复 turn.ended，并在 dispose 时自动收尾在途回合并拦截迟到帧', () => {
    const emitted: EngineEvent[] = [];
    const anomalies: string[] = [];
    const kernel = new CanonicalLifecycleKernel({
      emit: (e) => emitted.push(e),
      onLifecycleAnomaly: (detail) => anomalies.push(detail),
    });

    expect(kernel.currentEpoch()).toBe(1);
    expect(kernel.currentState()).toBe('idle');

    kernel.ingest({ kind: 'turn.started', turnId: 1 });
    expect(kernel.currentState()).toBe('running');
    expect(kernel.openTurnId()).toBe(1);

    kernel.ingest({
      kind: 'permission.request',
      turnId: 1,
      requestId: 'p1',
      isQuestion: false,
      title: 'Run?',
      options: [],
    });
    expect(kernel.currentState()).toBe('awaiting');

    kernel.ingest({ kind: 'permission.resolved', requestId: 'p1', optionId: 'allow' });
    expect(kernel.currentState()).toBe('running');

    // 回合正常结束后重复到达同 turnId 的 turn.ended 必须去重
    kernel.ingest({ kind: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    kernel.ingest({ kind: 'turn.ended', turnId: 1, stopReason: 'error' });
    expect(kernel.isTurnRetired(1)).toBe(true);
    expect(kernel.openTurnId()).toBeUndefined();
    expect(emitted.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
    expect(anomalies).toContain('duplicate-turn-ended:1');

    // 新代次 & 新回合：未收尾直接 dispose() 应先清扫工具卡、发射唯一 turn.ended + closed
    expect(kernel.advanceEpoch()).toBe(2);
    kernel.ingest({ kind: 'turn.started', turnId: 2 });
    kernel.ingest({
      kind: 'tool.upsert',
      turnId: 2,
      toolCallId: 'open-tc',
      mode: 'patch',
      toolName: 'bash',
      toolKind: 'execute',
      status: 'in_progress',
    });

    kernel.dispose({ stopReason: 'cancelled', emitClosedStatus: true, closedDetail: 'disposed' });
    kernel.dispose(); // 幂等
    expect(kernel.isDisposed()).toBe(true);
    expect(kernel.currentState()).toBe('closed');
    expect(emitted.filter((e) => e.type === 'turn.ended' && e.turnId === 2)).toHaveLength(1);
    expect(emitted.some((e) => e.type === 'session.status' && e.status === 'closed')).toBe(true);

    // dispose 后到达的任何迟到帧必须被隔离
    const countBeforeLate = emitted.length;
    kernel.ingest({ kind: 'text.delta', turnId: 2, text: 'zombie' });
    expect(emitted).toHaveLength(countBeforeLate);
    expect(anomalies).toContain('post-dispose-frame:text.delta');
  });
});
