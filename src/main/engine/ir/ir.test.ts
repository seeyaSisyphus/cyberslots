import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false },
}));

import {
  readInteractionResolution,
  withInteractionResolution,
} from '@shared/interactionResolution';
import type { EngineEvent } from '@shared/types';
import {
  CanonicalLifecycleKernel,
  IR_FRAME_KINDS,
  ShadowDualRunComparator,
  TurnLifecycleKernel,
  assertValidCanonicalFrame,
  canonicalFrameToEngineEvent,
  decodeResult,
  setProtocolIssueObserver,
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
      { kind: 'text.continued', turnId: 1, messageId: 'm-1', reason: 'todo_reminder' },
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
        kind: 'background.task.upsert',
        task: {
          id: 'bg-1',
          engine: 'omp',
          kind: 'subagent',
          status: 'running',
          title: 'worker',
          updatedAt: 1,
          cancellable: true,
          tracking: 'live',
          source: 'engine',
        },
      },
      { kind: 'background.task.settled', taskId: 'bg-1', status: 'completed' },
      { kind: 'background.task.lost', reason: 'exit' },
      { kind: 'background.task.reset' },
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

    // text.continued 校验必填字段与合法 reason
    expect(validateCanonicalFrame({ kind: 'text.continued', turnId: 1, messageId: ' ', reason: 'todo_reminder' }).ok).toBe(false);
    expect(validateCanonicalFrame({ kind: 'text.continued', turnId: 1, messageId: 'm-1', reason: 'other' }).ok).toBe(false);
    expect(validateCanonicalFrame({ kind: 'text.continued', turnId: Number.NaN, messageId: 'm-1', reason: 'todo_reminder' }).ok).toBe(false);
  });

  it('permission.request 校验 blocking/persistence/reopen 并经 IR 转换原样落到 EngineEvent', () => {
    const frame = {
      kind: 'permission.request' as const,
      turnId: 1,
      requestId: 'q-bg',
      isQuestion: true,
      background: true,
      blocking: false,
      persistence: 'session' as const,
      reopen: true,
      title: '后台提问',
      options: [],
    };
    expect(validateCanonicalFrame(frame)).toEqual({ ok: true });
    expect(canonicalFrameToEngineEvent(frame)).toMatchObject({
      type: 'permission.request',
      requestId: 'q-bg',
      background: true,
      blocking: false,
      persistence: 'session',
      reopen: true,
    });

    const badPersistence = validateCanonicalFrame({ ...frame, persistence: 'forever' });
    expect(badPersistence.ok).toBe(false);
    const badBlocking = validateCanonicalFrame({ ...frame, blocking: 'no' });
    expect(badBlocking.ok).toBe(false);
    const badReopen = validateCanonicalFrame({ ...frame, reopen: 'yes' });
    expect(badReopen.ok).toBe(false);
  });

  it('canonicalFrameToEngineEvent 复制收口来源元数据，但不写进事件字段/JSON', () => {
    const frame = withInteractionResolution(
      { kind: 'permission.resolved' as const, requestId: 'q-back' },
      'navigation',
    );
    const event = canonicalFrameToEngineEvent(frame);
    expect(readInteractionResolution(event)).toBe('navigation');
    expect(event).toEqual({ type: 'permission.resolved', requestId: 'q-back' });
    expect(JSON.stringify(event)).not.toContain('navigation');

    // 未标记帧不产生来源；复制后的新对象不带来源（WeakMap 按对象身份）。
    const plain = canonicalFrameToEngineEvent({ kind: 'permission.resolved', requestId: 'q-1' });
    expect(readInteractionResolution(plain)).toBeUndefined();
    expect(readInteractionResolution({ ...event })).toBeUndefined();
  });

  it('生产态/开发态默认 onInvalid="warn"（告警 + issue + 回调取证，不崩溃）', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const prevNodeEnv = process.env.NODE_ENV;
    const prevVitest = process.env.VITEST;
    const prevWorkerId = process.env.VITEST_WORKER_ID;
    try {
      process.env.NODE_ENV = 'production';
      delete process.env.VITEST;
      delete process.env.VITEST_WORKER_ID;

      const emitted: EngineEvent[] = [];
      const captured: Array<{ frame: unknown; errors: readonly string[] }> = [];
      const kernel = new CanonicalLifecycleKernel({
        engine: 'codex',
        emit: (e) => emitted.push(e),
        onValidationError: (frame, errors) => captured.push({ frame, errors }),
      });

      const badFrame = JSON.parse(JSON.stringify({ kind: 'tool.upsert', turnId: 1, toolCallId: 'tc-bad' })) as Parameters<
        CanonicalLifecycleKernel['ingest']
      >[0];
      expect(() => kernel.ingest(badFrame)).not.toThrow();
      expect(emitted).toHaveLength(0);
      expect(captured).toHaveLength(1);
      expect(auditSpy).toHaveBeenCalledWith(
        'codex',
        'parse-error',
        expect.stringContaining('invalid-ir:tool.upsert:'),
        badFrame,
      );
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevVitest !== undefined) process.env.VITEST = prevVitest;
      if (prevWorkerId !== undefined) process.env.VITEST_WORKER_ID = prevWorkerId;
      auditSpy.mockRestore();
    }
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

  it('permission.request 只由阻塞交互切 awaiting：background 帧不改变状态', () => {
    const kernel = new CanonicalLifecycleKernel({ emit: () => undefined });
    kernel.ingest({ kind: 'turn.started', turnId: 1 });
    expect(kernel.currentState()).toBe('running');

    kernel.ingest({
      kind: 'permission.request',
      turnId: 1,
      requestId: 'q-bg',
      isQuestion: true,
      background: true,
      title: '后台提问',
      options: [],
    });
    expect(kernel.currentState()).toBe('running');

    kernel.ingest({
      kind: 'permission.request',
      turnId: 1,
      requestId: 'q-fg',
      isQuestion: true,
      title: '前台提问',
      options: [],
    });
    expect(kernel.currentState()).toBe('awaiting');

    kernel.ingest({ kind: 'permission.resolved', requestId: 'q-fg', optionId: 'ok' });
    expect(kernel.currentState()).toBe('running');
  });
});

describe('TurnLifecycleKernel · WireDecodeResult · ShadowDualRunComparator', () => {
  afterEach(() => {
    setProtocolIssueObserver(undefined);
    vi.restoreAllMocks();
  });

  it('按 (sessionId, adapterEpoch) 键控，覆盖 6 态与 prompt 3 态结果', async () => {
    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({
      sessionId: 'sess-1',
      engine: 'omp',
      initialState: 'starting',
      emit: (e) => emitted.push(e),
    });

    expect(tk.key()).toEqual({ sessionId: 'sess-1', adapterEpoch: 1 });
    expect(tk.keyString()).toBe('sess-1:1');
    expect(tk.state()).toBe('starting');

    tk.setStatus('idle');
    expect(tk.state()).toBe('idle');

    // Stale expectedEpoch -> commandRejected without opening turn
    const staleHandle = tk.beginPrompt({ expectedEpoch: 99 });
    expect(staleHandle.initial).toMatchObject({
      status: 'commandRejected',
      staleEpoch: true,
    });
    await expect(staleHandle.whenSettled()).resolves.toMatchObject({ status: 'commandRejected' });

    // Accepted prompt transitions idle -> running -> awaiting -> idle (turnSettled)
    const h1 = tk.beginPrompt();
    expect(h1.initial).toEqual({
      status: 'commandAccepted',
      key: { sessionId: 'sess-1', adapterEpoch: 1 },
      turnId: 1,
    });
    expect(tk.state()).toBe('running');

    tk.ingest({
      kind: 'permission.request',
      turnId: 1,
      requestId: 'req-1',
      isQuestion: false,
      title: 'Approve',
      options: [],
    });
    expect(tk.state()).toBe('awaiting');

    tk.ingest({ kind: 'permission.resolved', requestId: 'req-1', optionId: 'allow' });
    expect(tk.state()).toBe('running');

    h1.settle('end_turn');
    await expect(h1.whenSettled()).resolves.toEqual({
      status: 'turnSettled',
      key: { sessionId: 'sess-1', adapterEpoch: 1 },
      turnId: 1,
      stopReason: 'end_turn',
    });
    expect(tk.state()).toBe('idle');

    // Epoch bump while prompt in-flight cleanly rejects pending prompt
    const h2 = tk.beginPrompt();
    expect(h2.initial.status).toBe('commandAccepted');
    expect(tk.advanceEpoch()).toBe(2);
    expect(tk.keyString()).toBe('sess-1:2');
    await expect(h2.whenSettled()).resolves.toMatchObject({
      status: 'commandRejected',
      reason: 'adapter-epoch-advanced',
      staleEpoch: true,
    });
    // Old handle settle is a safe no-op after epoch change
    h2.settle('end_turn');
    expect(emitted.filter((e) => e.type === 'turn.ended')).toHaveLength(1);

    // Idle error state + closed dispose
    tk.setStatus('error', 'boom');
    expect(tk.state()).toBe('error');
    tk.dispose({ emitClosedStatus: true });
    expect(tk.state()).toBe('closed');
    const afterClose = tk.beginPrompt();
    expect(afterClose.initial.status).toBe('commandRejected');
  });

  it('TurnLifecycleKernel permission.request 同样只由阻塞交互切 awaiting', () => {
    const tk = new TurnLifecycleKernel({ sessionId: 'sess-bg', emit: () => undefined });
    tk.beginPrompt();
    expect(tk.state()).toBe('running');

    tk.ingest({
      kind: 'permission.request',
      turnId: 1,
      requestId: 'q-bg',
      isQuestion: true,
      background: true,
      title: '后台提问',
      options: [],
    });
    expect(tk.state()).toBe('running');

    tk.ingest({
      kind: 'permission.request',
      turnId: 1,
      requestId: 'q-fg',
      isQuestion: true,
      title: '前台提问',
      options: [],
    });
    expect(tk.state()).toBe('awaiting');
  });

  it('applyDecodeResult 统一吞吐 intents 与 ProtocolIssue（info 静默、warn/error 入 compatAudit）', async () => {
    const { compatAudit } = await import('../compatAudit');
    const auditSpy = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const observed: Array<{ kind: string; severity: string }> = [];
    setProtocolIssueObserver((issue, severity) => observed.push({ kind: issue.kind, severity }));

    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({
      sessionId: 'sess-decode',
      engine: 'claude',
      emit: (e) => emitted.push(e),
    });

    tk.applyDecodeResult(
      decodeResult(
        [
          { kind: 'turn.started', turnId: 1 },
          { kind: 'text.delta', turnId: 1, text: 'hello' },
        ],
        [
          { kind: 'safe-ignore', engine: 'claude', detail: 'rate_limit_event' },
          { kind: 'unknown', engine: 'claude', detail: 'new_wire_event' },
          { kind: 'parse-fail', engine: 'claude', detail: 'bad_json', severity: 'error' },
        ],
      ),
    );

    expect(emitted.map((e) => e.type)).toEqual(['turn.started', 'text.delta']);
    expect(observed).toEqual([
      { kind: 'safe-ignore', severity: 'info' },
      { kind: 'unknown', severity: 'warn' },
      { kind: 'parse-fail', severity: 'error' },
    ]);
    expect(auditSpy).toHaveBeenCalledTimes(2);
    expect(auditSpy).toHaveBeenNthCalledWith(1, 'claude', 'unknown-event', 'new_wire_event', undefined);
    expect(auditSpy).toHaveBeenNthCalledWith(2, 'claude', 'parse-error', 'bad_json', undefined);
  });

  it('ShadowDualRunComparator 在不双发的前提下捕获 legacy 与 kernel 分歧', () => {
    const mismatches: string[] = [];
    const comparator = new ShadowDualRunComparator({
      sessionId: 'sess-shadow',
      engine: 'omp',
      onMismatch: (m) => mismatches.push(m.reason),
    });

    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({
      sessionId: 'sess-shadow',
      engine: 'omp',
      emit: (e) => emitted.push(e),
      shadowComparator: comparator,
    });

    tk.emitTurnStarted(1);
    tk.emitTurnEnded({ turnId: 1, stopReason: 'end_turn' });
    expect(emitted).toHaveLength(2); // zero double emit

    comparator.recordLegacy(canonicalFrameToEngineEvent({ kind: 'turn.started', turnId: 1 }));
    comparator.recordLegacy(canonicalFrameToEngineEvent({ kind: 'turn.ended', turnId: 1, stopReason: 'error' }));

    const sum = comparator.summary();
    expect(sum.matched).toBe(1);
    expect(sum.mismatched).toBe(1);
    expect(mismatches).toEqual(['stopReason:error!=end_turn']);
  });

  it('CanonicalLifecycleKernel 与 TurnLifecycleKernel 在多回合重叠时仅在末回合结束后回到 idle，且 shouldEmitIdleOnFinally 守住非正常终态', () => {
    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({
      sessionId: 'sess-overlap',
      engine: 'codex',
      emit: (e) => emitted.push(e),
    });

    tk.emitTurnStarted(1, 'user');
    tk.emitTurnStarted(2, 'background');
    expect(tk.hasOpenTurn()).toBe(true);
    expect(tk.shouldEmitIdleOnFinally(false, false)).toBe(false);

    tk.emitTurnEnded({ turnId: 1, stopReason: 'end_turn' });
    expect(tk.state()).toBe('running');
    expect(tk.hasOpenTurn()).toBe(true);
    expect(tk.shouldEmitIdleOnFinally(false, false)).toBe(false);

    tk.emitTurnEnded({ turnId: 2, stopReason: 'background' });
    expect(tk.state()).toBe('idle');
    expect(tk.hasOpenTurn()).toBe(false);
    expect(tk.shouldEmitIdleOnFinally(false, false)).toBe(true);
    expect(tk.shouldEmitIdleOnFinally(true, false)).toBe(false);
    expect(tk.shouldEmitIdleOnFinally(false, true)).toBe(false);

    tk.setStatus('error', 'boom');
    expect(tk.shouldEmitIdleOnFinally(false, false)).toBe(false);
  });
});
