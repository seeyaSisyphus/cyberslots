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

  it('initialState:"idle" 不预置 emittedStatus，首次 running→turn.ended 与无显式 running 帧回合均可落回 idle', () => {
    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({
      sessionId: 'sess-init-idle',
      engine: 'kimi',
      initialState: 'idle',
      emit: (e) => emitted.push(e),
    });

    tk.emitTurnStarted(1);
    tk.setStatus('running');
    tk.emitTurnEnded({ turnId: 1, stopReason: 'end_turn' });
    expect(tk.state()).toBe('idle');
    expect(emitted.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(0);
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(true);
    expect(tk.emitIdleIfQuiescent(false)).toBe(true);
    expect(emitted.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(1);

    // 未显式发射 session.status('running') 的首个回合也应允许收尾补发 idle
    const emittedNoRunning: EngineEvent[] = [];
    const tkNoRunning = new TurnLifecycleKernel({
      sessionId: 'sess-init-idle-no-running',
      engine: 'kimi',
      initialState: 'idle',
      emit: (e) => emittedNoRunning.push(e),
    });
    expect(tkNoRunning.shouldEmitIdleOnFinally(false)).toBe(true);
    tkNoRunning.emitTurnStarted(1);
    tkNoRunning.emitTurnEnded({ turnId: 1, stopReason: 'end_turn' });
    expect(tkNoRunning.state()).toBe('idle');
    expect(tkNoRunning.shouldEmitIdleOnFinally(false)).toBe(true);
    expect(tkNoRunning.emitIdleIfQuiescent(false)).toBe(true);
    expect(emittedNoRunning.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(1);

    // beginPrompt({ emitFrames: false }) 未及发出 turn.started 即异常结束时，也不得被 initialState:'idle' 锁死
    const emittedEarlyErr: EngineEvent[] = [];
    const tkEarlyErr = new TurnLifecycleKernel({
      sessionId: 'sess-init-idle-early-err',
      engine: 'kimi',
      initialState: 'idle',
      emit: (e) => emittedEarlyErr.push(e),
    });
    tkEarlyErr.beginPrompt({ turnId: 1, emitFrames: false });
    tkEarlyErr.emitTurnEnded({ turnId: 1, stopReason: 'error' });
    expect(tkEarlyErr.shouldEmitIdleOnFinally(false)).toBe(true);
    expect(tkEarlyErr.emitIdleIfQuiescent(false)).toBe(true);
    expect(emittedEarlyErr.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(1);
  });

  it('已发射 idle 后拦截迟到 finally 重复补发，并仅由后续 turn.started 复位闩锁', () => {
    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({
      sessionId: 'sess-idle-latch',
      engine: 'kimi',
      initialState: 'idle',
      emit: (e) => emitted.push(e),
    });

    // Turn 1: 正常收敛发射首个 idle，之后迟到 finally 不得重复发射
    tk.beginPrompt();
    tk.emitTurnEnded({ turnId: 1, stopReason: 'end_turn' });
    expect(tk.emitIdleIfQuiescent(false)).toBe(true);
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(tk.emitIdleIfQuiescent(false)).toBe(false);
    expect(emitted.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(1);

    // Turn 2: turn.started 复位闩锁；若先发射 idle 再收 turn.ended，turn.ended 不得反向抹除 emittedStatus
    tk.emitTurnStarted(2);
    tk.setStatus('idle');
    tk.emitTurnEnded({ turnId: 2, stopReason: 'end_turn' });
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(tk.emitIdleIfQuiescent(false)).toBe(false);
    expect(emitted.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(2);

    // Turn 3: 即使未显式再发 session.status('running')，turn.started 也已复位 idle 闩锁，收尾允许再发唯一 idle
    tk.emitTurnStarted(3);
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);
    tk.emitTurnEnded({ turnId: 3, stopReason: 'end_turn' });
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(true);
    expect(tk.emitIdleIfQuiescent(false)).toBe(true);
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(emitted.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(3);
  });

  it('契约 600：单回合可恢复 error(stopReason:"error") 仍可回落 idle，会话级 error/closed 与无开回合 error 永久阻断 idle', () => {
    // 1. 回合内可恢复错误（有开回合 + turn.ended(stopReason:'error')）必须回落 idle 以便用户继续输入/重试
    const recEmitted: EngineEvent[] = [];
    const tkRec = new TurnLifecycleKernel({
      sessionId: 'sess-rec-err',
      engine: 'kimi',
      emit: (e) => recEmitted.push(e),
    });
    tkRec.beginPrompt();
    tkRec.ingest({ kind: 'error', turnId: 1, message: 'HTTP 409 transient', source: 'engine' });
    expect(tkRec.state()).toBe('running');
    tkRec.emitTurnEnded({ turnId: 1, stopReason: 'error' });
    expect(tkRec.state()).toBe('idle');
    expect(tkRec.shouldEmitIdleOnFinally(false)).toBe(true);
    expect(tkRec.emitIdleIfQuiescent(false)).toBe(true);
    expect(tkRec.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(recEmitted.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(1);

    // 2. 会话级 setStatus('error') 阻断 idle（即使收到 turn.ended 或无 running 的游离 turn.started→turn.ended）
    const errEmitted: EngineEvent[] = [];
    const tkSessErr = new TurnLifecycleKernel({
      sessionId: 'sess-fatal-err',
      engine: 'kimi',
      emit: (e) => errEmitted.push(e),
    });
    tkSessErr.beginPrompt();
    tkSessErr.setStatus('error', 'fatal-auth');
    expect(tkSessErr.shouldEmitIdleOnFinally(false)).toBe(false);
    tkSessErr.emitTurnEnded({ turnId: 1, stopReason: 'error' });
    expect(tkSessErr.state()).toBe('error');
    expect(tkSessErr.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(tkSessErr.emitIdleIfQuiescent(false)).toBe(false);
    // 游离 turn.started（无 setStatus('running')）不得清掉 emittedStatus='error'
    tkSessErr.emitTurnStarted(2);
    tkSessErr.emitTurnEnded({ turnId: 2, stopReason: 'end_turn' });
    expect(tkSessErr.state()).toBe('idle');
    expect(tkSessErr.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(errEmitted.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(0);

    // 3. 会话级 setStatus('closed') 阻断 idle（包括游离 turn.started→turn.ended 不得清掉 emittedStatus='closed'）
    const closedEmitted: EngineEvent[] = [];
    const tkClosed = new TurnLifecycleKernel({
      sessionId: 'sess-closed-latch',
      engine: 'kimi',
      emit: (e) => closedEmitted.push(e),
    });
    tkClosed.beginPrompt();
    tkClosed.setStatus('closed', 'eof');
    expect(tkClosed.shouldEmitIdleOnFinally(false)).toBe(false);
    tkClosed.emitTurnEnded({ turnId: 1, stopReason: 'end_turn' });
    expect(tkClosed.state()).toBe('closed');
    expect(tkClosed.shouldEmitIdleOnFinally(false)).toBe(false);
    tkClosed.emitTurnStarted(2);
    tkClosed.emitTurnEnded({ turnId: 2, stopReason: 'end_turn' });
    expect(tkClosed.state()).toBe('idle');
    expect(tkClosed.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(tkClosed.emitIdleIfQuiescent(false)).toBe(false);
    expect(closedEmitted.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(0);

    // 4. 无开回合时的 error 帧将状态切入 error 并阻断 idle
    const idleErrEmitted: EngineEvent[] = [];
    const tkIdleErr = new TurnLifecycleKernel({
      sessionId: 'sess-idle-err',
      engine: 'kimi',
      emit: (e) => idleErrEmitted.push(e),
    });
    tkIdleErr.ingest({ kind: 'error', message: 'process crashed', source: 'engine' });
    expect(tkIdleErr.state()).toBe('error');
    expect(tkIdleErr.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(tkIdleErr.emitIdleIfQuiescent(false)).toBe(false);
    expect(idleErrEmitted.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(0);
  });

  it('覆盖 start / permission.request -> permission.resolved / advanceEpoch / dispose 状态转移与 idle 收口', async () => {
    const emitted: EngineEvent[] = [];
    const tk = new TurnLifecycleKernel({
      sessionId: 'sess-transitions',
      engine: 'kimi',
      initialState: 'starting',
      emit: (e) => emitted.push(e),
    });

    // start: starting -> idle（发射 idle 后锁住重复 idle）
    expect(tk.state()).toBe('starting');
    tk.setStatus('starting');
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(true);
    tk.setStatus('idle');
    expect(tk.state()).toBe('idle');
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);

    // permission.request -> permission.resolved（回合内阻塞交互切 awaiting，解决后回 running，回合结束再落 idle）
    tk.emitTurnStarted(1);
    tk.setStatus('running');
    tk.ingest({
      kind: 'permission.request',
      turnId: 1,
      requestId: 'perm-1',
      isQuestion: false,
      title: 'Approve command',
      options: [],
    });
    tk.setStatus('awaiting');
    expect(tk.state()).toBe('awaiting');
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);

    tk.ingest({ kind: 'permission.resolved', requestId: 'perm-1', optionId: 'allow' });
    expect(tk.state()).toBe('running');
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);

    tk.emitTurnEnded({ turnId: 1, stopReason: 'end_turn' });
    expect(tk.state()).toBe('idle');
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(true);
    expect(tk.emitIdleIfQuiescent(false)).toBe(true);
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);

    // advanceEpoch 保留 openTurnIds 且不代发 turn.ended，直到宿主显式 emitTurnEnded 后才允许发 idle
    const h2 = tk.beginPrompt();
    const endedBeforeEpoch = emitted.filter((e) => e.type === 'turn.ended').length;
    expect(tk.advanceEpoch()).toBe(2);
    expect(emitted.filter((e) => e.type === 'turn.ended')).toHaveLength(endedBeforeEpoch);
    expect(tk.hasOpenTurn()).toBe(true);
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);
    await expect(h2.whenSettled()).resolves.toMatchObject({
      status: 'commandRejected',
      reason: 'adapter-epoch-advanced',
      staleEpoch: true,
    });
    tk.emitTurnEnded({ turnId: 2, stopReason: 'cancelled' });
    expect(tk.hasOpenTurn()).toBe(false);
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(true);
    expect(tk.emitIdleIfQuiescent(false)).toBe(true);

    // dispose（无 emitClosedStatus 与 emitClosedStatus:true）均永久阻断 idle
    tk.beginPrompt();
    tk.dispose();
    expect(tk.isDisposed()).toBe(true);
    expect(tk.state()).toBe('closed');
    expect(tk.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(tk.emitIdleIfQuiescent(false)).toBe(false);

    const emittedWithClosed: EngineEvent[] = [];
    const tkWithClosed = new TurnLifecycleKernel({
      sessionId: 'sess-dispose-closed',
      engine: 'kimi',
      emit: (e) => emittedWithClosed.push(e),
    });
    tkWithClosed.beginPrompt();
    tkWithClosed.dispose({ stopReason: 'cancelled', emitClosedStatus: true, closedDetail: 'disposed' });
    expect(tkWithClosed.state()).toBe('closed');
    expect(tkWithClosed.shouldEmitIdleOnFinally(false)).toBe(false);
    expect(tkWithClosed.shouldEmitIdleOnFinally(true)).toBe(false);
    expect(tkWithClosed.emitIdleIfQuiescent(false)).toBe(false);
    expect(emittedWithClosed.filter((e) => e.type === 'session.status' && e.status === 'idle')).toHaveLength(0);
    expect(emittedWithClosed.some((e) => e.type === 'session.status' && e.status === 'closed')).toBe(true);
  });
});
