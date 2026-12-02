/**
 * 后台任务等待期间延迟未读（unread）与任务完成通知（taskComplete）守卫单测：
 *   1. 原生 backgroundPending=true 暂停等待后台任务 → unread=false、completedAt 未写入、不发 taskComplete；
 *      接续回合或 Path B 静默兑现后才置 unread=true、completedAt 并通知 1 次；
 *   2. 宿主级 XAgent（owner='host'）在跑时父回合暂歇 → 同样延迟 unread 与 taskComplete；
 *      若存在 pending auto-return，等待窗口内不抢跑通知，等回传回合收尾后统一兑现；
 *   3. monitor 任务不阻塞完成、不延迟 unread 与通知。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId } from '@shared/types';

import {
  createTestLiveSession,
  createTestSessionManager,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';
import type { FacetedEngineAdapter } from './EngineAdapter';
import { DEFERRED_REALIZE_QUIET_MS } from './session/sessionUsageRuntimeCoordinator';
import type { SessionManager } from './SessionManager';
import { ReturnScheduler } from '../xagent/ReturnScheduler';
import type { XAgentSessionPort } from '../xagent/ports';
import { XAgentTaskStore } from '../xagent/XAgentTaskStore';
import { DEFAULT_XAGENT_SETTINGS, type XAgentTaskRecord } from '@shared/xagent';

function makeXAgentPort(
  overrides: Pick<
    XAgentSessionPort,
    'metaOf' | 'hasSession' | 'statusOf' | 'automatedPromptBlockingStatus' | 'pendingAccountRecovery' | 'prompt'
  > &
    Partial<XAgentSessionPort>,
): XAgentSessionPort {
  return {
    createDerivedSession: async () => makeTestSessionMeta('derived-unused', 'codex'),
    steer: async () => false,
    cancel: async () => undefined,
    closeDerived: async () => undefined,
    closeAndDeleteDerived: async () => undefined,
    configureDerivedForReuse: async () => undefined,
    subscribe: () => () => undefined,
    transcript: () => '',
    answerPermission: () => undefined,
    injectHostEvent: () => false,
    announceUser: () => undefined,
    linkChanges: () => undefined,
    settleWindowMs: () => 0,
    createSubagentStream: () => ({
      transcript: [],
      pushText: () => undefined,
      pushThink: () => undefined,
      pushToolCall: () => undefined,
      pushToolResult: () => undefined,
      setLine: () => undefined,
      close: () => undefined,
      cancel: () => undefined,
    }),
    ...overrides,
  };
}

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
const notify = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../notify', () => ({ notifyWithSession: (opts: Record<string, unknown>) => notify.calls.push(opts) }));

const dirs: string[] = [];
const managers: SessionManager[] = [];

afterEach(async () => {
  while (managers.length > 0) {
    const sm = managers.pop()!;
    try {
      await sm.disposeAll();
    } catch {
      /* ignore */
    }
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

beforeEach(() => {
  notify.calls = [];
  state.dir = mkdtempSync(join(tmpdir(), 'sm-deferred-unread-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir, {
    notifications: { taskComplete: true, question: true, error: true },
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
    workspaces: [],
  });
  managers.push(sm);
  return sm;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId = 'antigravity'): void {
  const meta = makeTestSessionMeta(id, engine, { modelId: 'gemini-3-pro' });
  sessionManagerSeam(sm).sessions.set(id, createTestLiveSession(meta));
}

const emit = (sm: SessionManager, sessionId: string, event: EngineEvent): void =>
  sessionManagerSeam(sm).onEngineEvent(sessionId, event);

describe('主线程暂停等待后台任务时延迟未读与完成通知', () => {
  it('原生 backgroundPending=true 暂停期间不置 unread、不盖 completedAt、不发完成通知；接续回合收尾才兑现', () => {
    const sm = makeSM();
    injectSession(sm, 's-native', 'antigravity');

    emit(sm, 's-native', { type: 'turn.started', turnId: 1 });
    emit(sm, 's-native', { type: 'background.status', change: 'started', alive: 1, pending: 0 });
    emit(sm, 's-native', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      backgroundPending: true,
    });

    const mid = sm.metaOf('s-native')!;
    expect(mid.unread).toBe(false);
    expect(mid.completedAt).toBeUndefined();
    expect(notify.calls).toHaveLength(0);

    emit(sm, 's-native', { type: 'turn.started', turnId: 2 });
    emit(sm, 's-native', { type: 'background.status', change: 'reset', alive: 0, pending: 0 });
    emit(sm, 's-native', {
      type: 'turn.ended',
      turnId: 2,
      stopReason: 'background',
      backgroundKind: 'task',
      backgroundPending: false,
    });

    const done = sm.metaOf('s-native')!;
    expect(done.unread).toBe(true);
    expect(done.completedAt).toEqual(expect.any(Number));
    expect(notify.calls.map((c) => c.kind)).toEqual(['taskComplete']);
  });

  it('Path B（无接续回合、background.status 归零静默兑现）补置 unread=true 并推 session.meta 补丁', () => {
    vi.useFakeTimers();
    const sm = makeSM();
    injectSession(sm, 's-pathb', 'claude');
    const forwarded: EngineEvent[] = [];
    sm.domainEvents.onEnvelopeBatch((batch) => {
      for (const env of batch) {
        if (env.sessionId === 's-pathb') forwarded.push(env.event);
      }
    });

    emit(sm, 's-pathb', { type: 'turn.started', turnId: 1 });
    emit(sm, 's-pathb', { type: 'background.status', change: 'started', alive: 1, pending: 0 });
    emit(sm, 's-pathb', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      backgroundPending: true,
    });
    emit(sm, 's-pathb', { type: 'session.status', status: 'idle' });

    expect(sm.metaOf('s-pathb')?.unread).toBe(false);
    expect(notify.calls).toHaveLength(0);

    emit(sm, 's-pathb', { type: 'background.status', change: 'terminated', alive: 0, pending: 0 });
    vi.advanceTimersByTime(DEFERRED_REALIZE_QUIET_MS - 100);
    expect(sm.metaOf('s-pathb')?.unread).toBe(false);
    expect(notify.calls).toHaveLength(0);

    vi.advanceTimersByTime(200);
    const done = sm.metaOf('s-pathb')!;
    expect(done.unread).toBe(true);
    expect(done.completedAt).toEqual(expect.any(Number));
    expect(notify.calls.map((c) => c.kind)).toEqual(['taskComplete']);
    expect(
      forwarded.some(
        (e) =>
          e.type === 'session.meta' &&
          e.patch.unread === true &&
          typeof e.patch.completedAt === 'number',
      ),
    ).toBe(true);
  });

  it('宿主 XAgent（owner=host）运行中父回合停歇不提前标未读或发通知，等自动回传回合完成后才兑现', () => {
    vi.useFakeTimers();
    const sm = makeSM();
    injectSession(sm, 's-xagent', 'antigravity');
    let autoReturnPending = false;
    sm.registerDerivedContinuationResolver('xagent', (sid) => sid === 's-xagent' && autoReturnPending);

    emit(sm, 's-xagent', { type: 'turn.started', turnId: 1 });
    expect(
      sm.injectHostEvent('s-xagent', {
        type: 'background.task.upsert',
        task: {
          id: 'xagent:tx1',
          engine: 'claude',
          kind: 'subagent',
          status: 'running',
          title: '拉取 kimi-code',
          startedAt: 100,
          updatedAt: 100,
          cancellable: true,
          tracking: 'live',
          source: 'derived',
          owner: 'host',
        },
      }),
    ).toBe(true);
    emit(sm, 's-xagent', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    emit(sm, 's-xagent', { type: 'session.status', status: 'idle' });

    expect(sm.metaOf('s-xagent')?.unread).toBe(false);
    expect(sm.metaOf('s-xagent')?.completedAt).toBeUndefined();
    expect(notify.calls).toHaveLength(0);

    // XAgent 终态且准备 3s 后自动回传：1.5s 静默窗不得抢发通知
    autoReturnPending = true;
    sm.injectHostEvent('s-xagent', {
      type: 'background.task.settled',
      taskId: 'xagent:tx1',
      status: 'completed',
      endedAt: 500,
    });
    vi.advanceTimersByTime(DEFERRED_REALIZE_QUIET_MS + 500);
    expect(sm.metaOf('s-xagent')?.unread).toBe(false);
    expect(notify.calls).toHaveLength(0);

    // Auto-Return 唤醒父回合总结并真正收尾
    autoReturnPending = false;
    emit(sm, 's-xagent', { type: 'turn.started', turnId: 2 });
    emit(sm, 's-xagent', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    emit(sm, 's-xagent', { type: 'session.status', status: 'idle' });

    expect(sm.metaOf('s-xagent')?.unread).toBe(true);
    expect(sm.metaOf('s-xagent')?.completedAt).toEqual(expect.any(Number));
    expect(notify.calls.map((c) => c.kind)).toEqual(['taskComplete']);
  });

  it('仅有 monitor 后台任务时正常结束回合仍立即标未读并通知', () => {
    const sm = makeSM();
    injectSession(sm, 's-mon', 'claude');

    emit(sm, 's-mon', { type: 'turn.started', turnId: 1 });
    emit(sm, 's-mon', {
      type: 'background.task.upsert',
      task: {
        id: 'mon-1',
        engine: 'claude',
        kind: 'monitor',
        status: 'running',
        title: 'watch dev server',
        startedAt: 100,
        updatedAt: 100,
        cancellable: true,
        tracking: 'live',
        source: 'engine',
      },
    });
    emit(sm, 's-mon', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: false });

    expect(sm.metaOf('s-mon')?.unread).toBe(true);
    expect(sm.metaOf('s-mon')?.completedAt).toEqual(expect.any(Number));
    expect(notify.calls.map((c) => c.kind)).toEqual(['taskComplete']);
  });

  it('ReturnScheduler.hasPendingAutoReturn：仅在 always 模式有待回传且父会话未关闭时为真，ask/off/已回传为假', async () => {
    vi.useFakeTimers();
    const store = new XAgentTaskStore(() => join(state.dir, 'xa.json'));
    const now = Date.now();
    const record: XAgentTaskRecord = {
      id: 't-ret',
      parentSessionId: 'p1',
      parentEngine: 'claude',
      parentPermissionMode: 'default',
      permissionMode: 'default',
      engine: 'codex',
      access: 'shared',
      status: 'completed',
      resultSummary: 'done',
      startedAt: now - 100,
      updatedAt: now,
      endedAt: now,
    };
    store.upsert(record);

    let mode: 'always' | 'ask' | 'off' = 'always';
    let parentStatus: 'idle' | 'closed' = 'idle';
    const promptSpy = vi.fn(async () => ({ delivered: true }));
    const sessionPort: XAgentSessionPort = {
      metaOf: () => undefined,
      hasSession: (id: string) => id === 'p1',
      statusOf: () => parentStatus,
      createDerivedSession: async () => makeTestSessionMeta('d1', 'claude'),
      prompt: promptSpy,
      steer: async () => false,
      cancel: async () => undefined,
      closeDerived: async () => undefined,
      closeAndDeleteDerived: async () => undefined,
      configureDerivedForReuse: async () => undefined,
      subscribe: () => () => undefined,
      transcript: () => '',
      automatedPromptBlockingStatus: () => null,
      pendingAccountRecovery: () => undefined,
      answerPermission: () => undefined,
      injectHostEvent: () => false,
      announceUser: () => undefined,
      linkChanges: () => undefined,
      settleWindowMs: () => 0,
      createSubagentStream: () => ({
        transcript: [],
        pushText: () => undefined,
        pushThink: () => undefined,
        pushToolCall: () => undefined,
        pushToolResult: () => undefined,
        setLine: () => undefined,
        close: () => undefined,
        cancel: () => undefined,
      }),
    };
    const scheduler = new ReturnScheduler(
      sessionPort,
      store,
      { getSettings: () => ({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: mode } }) },
      undefined,
      3000,
    );

    scheduler.schedule('p1');
    expect(scheduler.hasPendingAutoReturn('p1')).toBe(true);

    mode = 'ask';
    expect(scheduler.hasPendingAutoReturn('p1')).toBe(false);

    mode = 'always';
    parentStatus = 'closed';
    expect(scheduler.hasPendingAutoReturn('p1')).toBe(false);

    parentStatus = 'idle';
    expect(scheduler.hasPendingAutoReturn('p1')).toBe(true);
    await vi.advanceTimersByTimeAsync(3100);
    expect(promptSpy).toHaveBeenCalledTimes(1);
    expect(scheduler.hasPendingAutoReturn('p1')).toBe(false);
    scheduler.dispose();
    store.dispose();
  });

  it('userStopped=true 且带 backgroundPending=true 时不登记延迟完成，后续后台归零也不补发 taskComplete', () => {
    vi.useFakeTimers();
    const sm = makeSM();
    injectSession(sm, 's-stop', 'claude');

    emit(sm, 's-stop', { type: 'turn.started', turnId: 1 });
    emit(sm, 's-stop', { type: 'background.status', change: 'started', alive: 1, pending: 0 });
    emit(sm, 's-stop', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      userStopped: true,
      backgroundPending: true,
    });
    emit(sm, 's-stop', { type: 'session.status', status: 'idle' });

    expect(notify.calls).toHaveLength(0);
    expect(sm.metaOf('s-stop')?.completedAt).toEqual(expect.any(Number));

    emit(sm, 's-stop', { type: 'background.status', change: 'terminated', alive: 0, pending: 0 });
    vi.advanceTimersByTime(DEFERRED_REALIZE_QUIET_MS + 200);
    expect(notify.calls).toHaveLength(0);
  });

  it('归档清理 deferredCompletion 与定时器，Path B 不得在归档后（含取消归档）重新标未读或发完成通知', () => {
    vi.useFakeTimers();
    const sm = makeSM();
    injectSession(sm, 's-arch', 'claude');

    emit(sm, 's-arch', { type: 'turn.started', turnId: 1 });
    emit(sm, 's-arch', { type: 'background.status', change: 'started', alive: 1, pending: 0 });
    emit(sm, 's-arch', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      backgroundPending: true,
    });
    emit(sm, 's-arch', { type: 'session.status', status: 'idle' });
    emit(sm, 's-arch', { type: 'background.status', change: 'terminated', alive: 0, pending: 0 });

    sm.setArchived('s-arch', true);
    expect(sm.metaOf('s-arch')?.archived).toBe(true);
    expect(sm.metaOf('s-arch')?.unread).toBe(false);

    vi.advanceTimersByTime(DEFERRED_REALIZE_QUIET_MS + 200);
    expect(sm.metaOf('s-arch')?.unread).toBe(false);
    expect(sm.metaOf('s-arch')?.completedAt).toBeUndefined();
    expect(notify.calls).toHaveLength(0);

    // 即便随后取消归档并再触发后台事件，已被清理的 deferred 状态也不会复活补发通知
    sm.setArchived('s-arch', false);
    emit(sm, 's-arch', { type: 'background.status', change: 'terminated', alive: 0, pending: 0 });
    vi.advanceTimersByTime(DEFERRED_REALIZE_QUIET_MS + 200);
    expect(sm.metaOf('s-arch')?.unread).toBe(false);
    expect(sm.metaOf('s-arch')?.completedAt).toBeUndefined();
    expect(notify.calls).toHaveLength(0);
  });

  it('非用户关闭（engine-exited）后 Path B 仍兑现完成未读与通知；用户显式 close 则抑制', async () => {
    vi.useFakeTimers();
    const sm = makeSM();
    injectSession(sm, 's-exited', 'claude');
    injectSession(sm, 's-user-close', 'claude');

    emit(sm, 's-exited', { type: 'turn.started', turnId: 1 });
    emit(sm, 's-exited', { type: 'background.status', change: 'started', alive: 1, pending: 0 });
    emit(sm, 's-exited', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      backgroundPending: true,
    });
    emit(sm, 's-exited', { type: 'session.status', status: 'closed', detail: 'engine-exited' });

    vi.advanceTimersByTime(DEFERRED_REALIZE_QUIET_MS + 200);
    expect(sm.metaOf('s-exited')?.unread).toBe(true);
    expect(sm.metaOf('s-exited')?.completedAt).toEqual(expect.any(Number));
    expect(notify.calls.map((c) => c.kind)).toEqual(['taskComplete']);

    notify.calls = [];
    emit(sm, 's-user-close', { type: 'turn.started', turnId: 1 });
    emit(sm, 's-user-close', { type: 'background.status', change: 'started', alive: 1, pending: 0 });
    emit(sm, 's-user-close', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'end_turn',
      backgroundPending: true,
    });
    emit(sm, 's-user-close', { type: 'session.status', status: 'idle' });
    emit(sm, 's-user-close', { type: 'background.status', change: 'terminated', alive: 0, pending: 0 });

    await sm.close('s-user-close');
    vi.advanceTimersByTime(DEFERRED_REALIZE_QUIET_MS + 200);
    expect(sm.metaOf('s-user-close')?.unread).toBe(false);
    expect(sm.metaOf('s-user-close')?.completedAt).toBeUndefined();
    expect(notify.calls).toHaveLength(0);
  });

  it('子任务先终态触发待自动回传时，父 turn.ended 权威盖章 completionDeferred=true', () => {
    vi.useFakeTimers();
    const sm = makeSM();
    injectSession(sm, 's-auth', 'claude');
    let autoReturnPending = true;
    sm.registerDerivedContinuationResolver('xagent', (sid) => sid === 's-auth' && autoReturnPending);

    const forwarded: EngineEvent[] = [];
    sm.domainEvents.onEnvelopeBatch((batch) => {
      for (const env of batch) {
        if (env.sessionId === 's-auth') forwarded.push(env.event);
      }
    });

    emit(sm, 's-auth', { type: 'turn.started', turnId: 1 });
    emit(sm, 's-auth', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: false });
    vi.advanceTimersByTime(50);

    const turnEnd1 = forwarded.find((e) => e.type === 'turn.ended' && e.turnId === 1);
    expect(turnEnd1).toMatchObject({ type: 'turn.ended', completionDeferred: true });

    autoReturnPending = false;
    emit(sm, 's-auth', { type: 'turn.started', turnId: 2 });
    emit(sm, 's-auth', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    vi.advanceTimersByTime(50);

    const turnEnd2 = forwarded.find((e) => e.type === 'turn.ended' && e.turnId === 2) as
      | Extract<EngineEvent, { type: 'turn.ended' }>
      | undefined;
    expect(turnEnd2?.completionDeferred).toBeUndefined();
  });

  it('outbox 自动出队用户消息与 outboxSteer 成功引导均触发 onUserTurnDispatched 复位 ReturnScheduler；cron 队列项不误复位', async () => {
    vi.useFakeTimers();
    const sm = makeSM();
    const sid = 's-outbox-reset';
    let steerResult = true;
    const prompted: string[] = [];
    const fakeAdapter: FacetedEngineAdapter = {
      start: vi.fn(async () => ({ engineSessionId: 'eng-1' })),
      prompt: vi.fn(async (text: string) => {
        prompted.push(text);
      }),
      cancel: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setMode: vi.fn(async () => undefined),
      setPlanMode: vi.fn(async () => undefined),
      answerPermission: vi.fn(),
      dispose: vi.fn(async () => undefined),
      steer: vi.fn(async () => steerResult),
    };
    const meta = makeTestSessionMeta(sid, 'claude', { modelId: 'claude-sonnet-4', status: 'running' });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(meta, { adapter: fakeAdapter }));

    const store = new XAgentTaskStore(() => join(state.dir, 'xa-outbox.json'));
    const makeTask = (id: string): XAgentTaskRecord => ({
      id,
      parentSessionId: sid,
      parentEngine: 'claude',
      parentPermissionMode: 'default',
      permissionMode: 'default',
      engine: 'codex',
      access: 'shared',
      status: 'completed',
      resultSummary: `res-${id}`,
      startedAt: Date.now() - 100,
      updatedAt: Date.now(),
      endedAt: Date.now(),
    });
    const autoPrompts: string[] = [];
    const sessionPort: XAgentSessionPort = {
      metaOf: () => sm.metaOf(sid),
      hasSession: (id) => id === sid,
      statusOf: () => sm.metaOf(sid)?.status,
      createDerivedSession: async () => makeTestSessionMeta('d1', 'claude'),
      prompt: async (_id, text) => {
        autoPrompts.push(text);
        return { delivered: true };
      },
      steer: async () => false,
      cancel: async () => undefined,
      closeDerived: async () => undefined,
      closeAndDeleteDerived: async () => undefined,
      configureDerivedForReuse: async () => undefined,
      subscribe: () => () => undefined,
      transcript: () => '',
      automatedPromptBlockingStatus: () => null,
      pendingAccountRecovery: () => undefined,
      answerPermission: () => undefined,
      injectHostEvent: () => false,
      announceUser: () => undefined,
      linkChanges: () => undefined,
      settleWindowMs: () => 0,
      createSubagentStream: () => ({
        transcript: [],
        pushText: () => undefined,
        pushThink: () => undefined,
        pushToolCall: () => undefined,
        pushToolResult: () => undefined,
        setLine: () => undefined,
        close: () => undefined,
        cancel: () => undefined,
      }),
    };
    // maxAutoReturnsPerRound=1 用于严格验证单轮计数是否被用户出队/引导复位
    const scheduler = new ReturnScheduler(
      sessionPort,
      store,
      { getSettings: () => ({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'always' } }) },
      undefined,
      3000,
      1,
    );
    const userTurns: string[] = [];
    sm.domainEvents.onUserTurnDispatched((sessionId) => {
      userTurns.push(sessionId);
      scheduler.notifyParentUserTurn(sessionId);
    });

    try {
      // 1. 先消耗掉当前轮 1 次自动回传配额
      emit(sm, sid, { type: 'session.status', status: 'idle' });
      store.upsert(makeTask('t-1'));
      scheduler.schedule(sid);
      await vi.advanceTimersByTimeAsync(3100);
      expect(autoPrompts).toHaveLength(1);

      // 2. 忙碌期间 cron 入队并在回合结束自动出队：origin='auto' 不得触发 onUserTurnDispatched
      emit(sm, sid, { type: 'turn.started', turnId: 1 });
      emit(sm, sid, { type: 'session.status', status: 'running' });
      sm.enqueueCron(sid, 'cron check', undefined, 'nightly');
      emit(sm, sid, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      emit(sm, sid, { type: 'session.status', status: 'idle' });
      await vi.advanceTimersByTimeAsync(600);
      expect(prompted.some((t) => t.includes('cron check'))).toBe(true);
      expect(userTurns).toEqual([]);

      // 3. 忙碌期间用户通过 outbox 排队并在回合结束自动出队：必须触发 onUserTurnDispatched 复位配额
      emit(sm, sid, { type: 'turn.started', turnId: 2 });
      emit(sm, sid, { type: 'session.status', status: 'running' });
      sm.outboxEnqueue({ sessionId: sid, id: 'u-q1', text: '再派xagent审核' });
      emit(sm, sid, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
      emit(sm, sid, { type: 'session.status', status: 'idle' });
      await vi.advanceTimersByTimeAsync(600);
      expect(userTurns).toEqual([sid]);

      // 新 XAgent 完成后应能正常触发 Auto-Return（不再被上轮旧锁拦截）
      store.upsert(makeTask('t-2'));
      scheduler.schedule(sid);
      await vi.advanceTimersByTimeAsync(3100);
      expect(autoPrompts).toHaveLength(2);
      expect(autoPrompts[1]).toContain('res-t-2');

      // 4. 忙碌期间 outboxSteer 被拒绝不复位；成功后触发 onUserTurnDispatched 复位
      emit(sm, sid, { type: 'turn.started', turnId: 3 });
      emit(sm, sid, { type: 'session.status', status: 'running' });
      sm.outboxEnqueue({ sessionId: sid, id: 'u-s1', text: 'steer msg' });
      steerResult = false;
      await sm.outboxSteer(sid, 'u-s1');
      expect(userTurns).toEqual([sid]);

      steerResult = true;
      await sm.outboxSteer(sid, 'u-s1');
      expect(userTurns).toEqual([sid, sid]);

      // 5. source:'auto' 队列项自动出队不得误触发 onUserTurnDispatched
      emit(sm, sid, { type: 'turn.ended', turnId: 3, stopReason: 'end_turn' });
      emit(sm, sid, { type: 'session.status', status: 'running' });
      sm.outboxEnqueue({ sessionId: sid, id: 'auto-q1', text: 'auto follow', source: 'auto' });
      emit(sm, sid, { type: 'session.status', status: 'idle' });
      await vi.advanceTimersByTimeAsync(600);
      expect(prompted.some((t) => t.includes('auto follow'))).toBe(true);
      expect(userTurns).toEqual([sid, sid]);

      // 6. setGoal：账号切号重放（skipAccountRecoveryWait=true）与不支持 Goal 的引擎不触发，用户 setGoal 与原生 continueTurn 成功时触发
      await expect(sm.setGoal(sid, 'unsupported goal')).rejects.toThrow(/Goal/);
      expect(userTurns).toEqual([sid, sid]);

      const goalableAdapter: FacetedEngineAdapter = {
        ...fakeAdapter,
        setGoal: vi.fn(async () => undefined),
        continueTurn: vi.fn(async () => true),
      };
      sessionManagerSeam(sm).sessions.get(sid)!.adapter = goalableAdapter;
      await sm.setGoal(sid, 'failover replay', undefined, undefined, undefined, undefined, undefined, true);
      expect(userTurns).toEqual([sid, sid]);
      await sm.setGoal(sid, 'user goal');
      expect(userTurns).toEqual([sid, sid, sid]);
      expect(await sm.continueTurn(sid)).toBe(true);
      expect(userTurns).toEqual([sid, sid, sid, sid]);

      // 7. 归档会发 session.archived 且拦截 origin:'user' 与 origin:'auto' 的 prompt（不误触发 userTurnDispatched）
      const archivedIds: string[] = [];
      sm.domainEvents.onSessionArchived((id) => archivedIds.push(id));
      sm.setArchived(sid, true);
      expect(archivedIds).toEqual([sid]);
      await expect(sm.prompt(sid, 'blocked user')).rejects.toThrow();
      await expect(sm.prompt(sid, 'blocked auto', undefined, undefined, undefined, 'auto')).rejects.toThrow();
      expect(userTurns).toEqual([sid, sid, sid, sid]);
    } finally {
      scheduler.dispose();
      store.dispose();
      await sm.disposeAll();
    }
  });

  it('真实 SessionManager + ReturnScheduler 下 adapter.prompt 同步抛错或立拒时不丢失回传且手动回传返回假失败而非假成功', async () => {
    vi.useFakeTimers();
    const sm = makeSM();
    const sid = 's-sync-reject';
    let attempt = 0;
    const promptSpy = vi.fn(() => {
      attempt += 1;
      if (attempt === 1) throw new Error('sync EPIPE before turn');
      if (attempt === 2) return Promise.reject(new Error('immediate reject EPIPE'));
      return Promise.resolve();
    });
    const fakeAdapter: FacetedEngineAdapter = {
      start: vi.fn(async () => ({ engineSessionId: 'eng-sync' })),
      prompt: promptSpy,
      cancel: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setMode: vi.fn(async () => undefined),
      setPlanMode: vi.fn(async () => undefined),
      answerPermission: vi.fn(),
      dispose: vi.fn(async () => undefined),
    };
    const meta = makeTestSessionMeta(sid, 'claude', { modelId: 'claude-sonnet-4' });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(meta, { adapter: fakeAdapter }));

    const store = new XAgentTaskStore(() => join(state.dir, 'xagent-sync-reject.json'));
    const task: XAgentTaskRecord = {
      id: 't-sync-1',
      parentSessionId: sid,
      parentEngine: 'claude',
      parentPermissionMode: 'default',
      permissionMode: 'default',
      engine: 'codex',
      access: 'shared',
      status: 'completed',
      resultSummary: 'must not be lost',
      startedAt: Date.now() - 500,
      updatedAt: Date.now(),
      endedAt: Date.now(),
    };
    store.upsert(task);
    const askEvents: string[][] = [];
    const sessionPort = makeXAgentPort({
      metaOf: (id: string) => sm.metaOf(id),
      hasSession: (id: string) => Boolean(sm.metaOf(id)),
      statusOf: (id: string) => sm.metaOf(id)?.status,
      isDispatching: (id: string) => sm.isDispatching(id),
      automatedPromptBlockingStatus: (id: string) => sm.automatedPromptBlockingStatus(id),
      pendingAccountRecovery: (id: string) => sm.pendingAccountRecovery(id),
      prompt: (
        id: string,
        text: string,
        attachments?: string[],
        effort?: string,
        origin: 'auto' | 'user' = 'auto',
        ack?: 'dispatch',
        onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
      ) =>
        sm.prompt(
          id,
          text,
          attachments,
          effort,
          undefined,
          origin,
          undefined,
          ack,
          false,
          undefined,
          undefined,
          onPostAckError,
        ),
    });
    const scheduler = new ReturnScheduler(
      sessionPort,
      store,
      { getSettings: () => ({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'always' } }) },
      { onAskReturnReady: (_pid, tasks) => askEvents.push(tasks.map((t) => t.taskId)) },
      1_000,
      10,
    );

    try {
      // 1) 自动回传：第 1 次同步抛错 -> 不得置 returnedToParent=true，自动排期重试；
      //    第 2 次立拒 -> 仍保持未回传并排期第 2 次退避重试；第 3 次成功送达！
      scheduler.schedule(sid);
      await vi.advanceTimersByTimeAsync(1_050);
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(store.get('t-sync-1')?.returnedToParent).toBeUndefined();

      await vi.advanceTimersByTimeAsync(1_050);
      expect(promptSpy).toHaveBeenCalledTimes(2);
      expect(store.get('t-sync-1')?.returnedToParent).toBeUndefined();

      await vi.advanceTimersByTimeAsync(2_050);
      expect(promptSpy).toHaveBeenCalledTimes(3);
      expect(store.get('t-sync-1')?.returnedToParent).toBe(true);

      // 2) 手动回传：adapter.prompt 同步抛错时必须返回 dispatched:false，且保留 ask 横幅与未回传标记
      store.upsert({
        ...task,
        id: 't-sync-manual',
        returnedToParent: undefined,
      });
      attempt = 0; // 下一次再次触发同步抛错
      const manual = await scheduler.dispatchPending(sid);
      expect(manual.dispatched).toBe(false);
      expect(manual.reason).toContain('sync EPIPE');
      expect(store.get('t-sync-manual')?.returnedToParent).toBeUndefined();
      expect(askEvents.at(-1)).toEqual(['t-sync-manual']);
    } finally {
      scheduler.dispose();
      store.dispose();
      await sm.disposeAll();
    }
  });

  it('pre-turn 合成 error+turn.ended(turnId=0) 在 errorRetry 开启时不触发「继续」重试，且零 TurnInvariant 违例；并发 user+auto 在 ensureRuntime 阶段阻断 auto', async () => {
    vi.useFakeTimers();
    const sm = createTestSessionManager(state.dir, {
      notifications: { taskComplete: true, question: true, error: true },
      errorRetry: { enabled: true, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
      workspaces: [],
    }).sm;
    managers.push(sm);
    const sid = 's-preturn-clean';
    let promptCalls = 0;
    const fakeAdapter: FacetedEngineAdapter = {
      start: vi.fn(async () => ({ engineSessionId: 'eng-clean' })),
      prompt: vi.fn(() => {
        promptCalls += 1;
        if (promptCalls <= 2) return Promise.reject(new Error('ECONNRESET socket hang up before turn'));
        return Promise.resolve();
      }),
      cancel: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setMode: vi.fn(async () => undefined),
      setPlanMode: vi.fn(async () => undefined),
      answerPermission: vi.fn(),
      dispose: vi.fn(async () => undefined),
    };
    const meta = makeTestSessionMeta(sid, 'claude', { modelId: 'claude-sonnet-4' });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(meta, { adapter: fakeAdapter }));

    const ledger = Reflect.get(sessionManagerSeam(sm).turnInvariants, 'ledger') as {
      record: (...args: unknown[]) => void;
    };
    const recordSpy = vi.spyOn(ledger, 'record');

    try {
      // 已有正常回合 1 结束（验证哨兵 turnId=0 不会撞出 turn.ended.stale / duplicate）
      emit(sm, sid, { type: 'turn.started', turnId: 1 });
      emit(sm, sid, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      emit(sm, sid, { type: 'session.status', status: 'idle' });
      expect(recordSpy).not.toHaveBeenCalled();

      // 连续两次 pre-turn 可重试文案错误：均不得触发 SessionRetryRouter「继续」重试，也不得落任何 TurnInvariant 违例
      await sm.prompt(sid, 'auto 1', undefined, undefined, undefined, 'auto', undefined, 'dispatch');
      await vi.advanceTimersByTimeAsync(100);
      expect(sessionManagerSeam(sm).retryChains.get(sid)).toBeUndefined();
      expect(promptCalls).toBe(1);

      await sm.prompt(sid, 'auto 2', undefined, undefined, undefined, 'auto', undefined, 'dispatch');
      await vi.advanceTimersByTimeAsync(100);
      expect(sessionManagerSeam(sm).retryChains.get(sid)).toBeUndefined();
      expect(promptCalls).toBe(2);
      expect(recordSpy).not.toHaveBeenCalled();

      // P2-1：并发 user + auto 同时在 ensureRuntime 等待（dispatchingCount=2），guardAutomatedPrompt 阻断 auto，放行 user
      const live = sessionManagerSeam(sm).sessions.get(sid)!;
      let releaseStart!: () => void;
      live.starting = new Promise<void>((resolve) => {
        releaseStart = () => {
          live.starting = undefined;
          resolve();
        };
      });
      const userP = sm.prompt(sid, 'real user msg', undefined, undefined, undefined, 'user');
      const autoP = sm.prompt(sid, 'concurrent auto msg', undefined, undefined, undefined, 'auto');
      const autoExpect = expect(autoP).rejects.toThrow(/AUTOMATED_PROMPT_BLOCKED/);
      releaseStart();
      await autoExpect;
      await expect(userP).resolves.toEqual({ delivered: true });

      // P1-4(a): command 路由在 skipAccountRecoveryWait=true 并发 dispatchingCount=2 时不得误拦 AUTOMATED_PROMPT_BLOCKED
      const cmdSpy = vi.fn(async () => undefined);
      const slashAdapter: FacetedEngineAdapter = {
        ...fakeAdapter,
        command: cmdSpy,
      };
      live.meta.engine = 'opencode';
      live.adapter = slashAdapter;
      emit(sm, sid, {
        type: 'commands.update',
        commands: [{ name: 'deploy', description: 'deploy' }],
      });
      live.starting = new Promise<void>((resolve) => {
        releaseStart = () => {
          live.starting = undefined;
          resolve();
        };
      });
      const waitingUserP = sm.prompt(sid, 'queued during recovery', undefined, undefined, undefined, 'user');
      const recoveryCmdP = sm.prompt(sid, '/deploy prod', undefined, undefined, undefined, 'auto', undefined, undefined, true);
      releaseStart();
      await expect(recoveryCmdP).resolves.toEqual({ delivered: true });
      await expect(waitingUserP).resolves.toEqual({ delivered: true });
      expect(cmdSpy).toHaveBeenCalledTimes(1);
      live.meta.engine = 'claude';

      // P1-4(b): 归档会话时 outbox 中的 cron/auto 排队项必须同步停排，不得继续撞 prompt 归档门禁
      const cronItemId = sm.enqueueCron(sid, 'cron while busy', undefined, 'cron-archive-test');
      expect(cronItemId).toBeTruthy();
      const promptsBeforeArch = promptCalls;
      sm.setArchived(sid, true);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(promptCalls).toBe(promptsBeforeArch);
    } finally {
      await sm.disposeAll();
    }
  });

  it('真实 SessionManager + ReturnScheduler 下异步 pre-turn onPostAckError 严格按 1s→2s→4s 退避并在第 4 次耗尽转 ask（无死循环、无孤儿定时器、manual 失败不解触顶锁）', async () => {
    vi.useFakeTimers();
    const sm = makeSM();
    const sid = 's-async-post-ack';
    let asyncRejectCalls = 0;
    const promptSpy = vi.fn(
      () =>
        new Promise<void>((_res, rej) => {
          asyncRejectCalls += 1;
          setTimeout(() => rej(new Error(`async pre-turn EPIPE #${asyncRejectCalls}`)), 20);
        }),
    );
    const fakeAdapter: FacetedEngineAdapter = {
      start: vi.fn(async () => ({ engineSessionId: 'eng-async-ack' })),
      prompt: promptSpy,
      cancel: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setMode: vi.fn(async () => undefined),
      setPlanMode: vi.fn(async () => undefined),
      answerPermission: vi.fn(),
      dispose: vi.fn(async () => undefined),
    };
    const meta = makeTestSessionMeta(sid, 'claude', { modelId: 'claude-sonnet-4' });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(meta, { adapter: fakeAdapter }));

    const store = new XAgentTaskStore(() => join(state.dir, 'xagent-async-ack.json'));
    const makeTask = (id: string): XAgentTaskRecord => ({
      id,
      parentSessionId: sid,
      parentEngine: 'claude',
      parentPermissionMode: 'default',
      permissionMode: 'default',
      engine: 'codex',
      access: 'shared',
      status: 'completed',
      resultSummary: `payload-${id}`,
      startedAt: Date.now() - 500,
      updatedAt: Date.now(),
      endedAt: Date.now(),
    });
    store.upsert(makeTask('t-async-1'));

    const askEvents: string[][] = [];
    const sessionPort = makeXAgentPort({
      metaOf: (id: string) => sm.metaOf(id),
      hasSession: (id: string) => Boolean(sm.metaOf(id)),
      statusOf: (id: string) => sm.metaOf(id)?.status,
      isDispatching: (id: string) => sm.isDispatching(id),
      automatedPromptBlockingStatus: (id: string) => sm.automatedPromptBlockingStatus(id),
      pendingAccountRecovery: (id: string) => sm.pendingAccountRecovery(id),
      prompt: (
        id: string,
        text: string,
        attachments?: string[],
        effort?: string,
        origin: 'auto' | 'user' = 'auto',
        ack?: 'dispatch',
        onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
      ) =>
        sm.prompt(
          id,
          text,
          attachments,
          effort,
          undefined,
          origin,
          undefined,
          ack,
          false,
          undefined,
          undefined,
          onPostAckError,
        ),
    });

    const scheduler = new ReturnScheduler(
      sessionPort,
      store,
      { getSettings: () => ({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'always' } }) },
      { onAskReturnReady: (_pid, tasks) => askEvents.push(tasks.map((t) => t.taskId)) },
      1_000,
      1,
    );
    // 真实接入 turn.ended -> onParentTurnIdle（覆盖 P1-1：合成 turn.ended 先于 onPostAckError 触发的孤儿定时器竞态）
    sm.domainEvents.onEnvelopeBatch((batch) => {
      for (const env of batch) {
        if (env.sessionId === sid && env.event.type === 'turn.ended') {
          scheduler.onParentTurnIdle(sid);
        }
      }
    });

    try {
      scheduler.schedule(sid);
      // Attempt 1 @ 1000ms + 20ms async reject -> retry 1 scheduled for +1000ms
      await vi.advanceTimersByTimeAsync(1_050);
      expect(promptSpy).toHaveBeenCalledTimes(1);
      expect(store.get('t-async-1')?.returnedToParent).toBeUndefined();
      expect(askEvents).toHaveLength(0);

      // Retry 1 @ +1000ms + 20ms async reject -> retry 2 scheduled for +2000ms
      await vi.advanceTimersByTimeAsync(1_050);
      expect(promptSpy).toHaveBeenCalledTimes(2);
      // 1s 后不应有孤儿定时器提前击穿 2s 退避
      await vi.advanceTimersByTimeAsync(1_100);
      expect(promptSpy).toHaveBeenCalledTimes(2);

      // Retry 2 @ +2000ms + 20ms async reject -> retry 3 scheduled for +4000ms
      await vi.advanceTimersByTimeAsync(1_000);
      expect(promptSpy).toHaveBeenCalledTimes(3);
      expect(askEvents).toHaveLength(0);

      // 2.5s 后仍不应有孤儿定时器提前击穿 4s 退避
      await vi.advanceTimersByTimeAsync(2_500);
      expect(promptSpy).toHaveBeenCalledTimes(3);

      // Retry 3 @ +4000ms + 20ms async reject -> 第 4 次失败耗尽 -> dispatch_exhausted + ask，且绝不再发第 5 次
      await vi.advanceTimersByTimeAsync(1_600);
      expect(promptSpy).toHaveBeenCalledTimes(4);
      expect(store.get('t-async-1')?.returnedToParent).toBeUndefined();
      expect(askEvents.at(-1)).toEqual(['t-async-1']);

      await vi.advanceTimersByTimeAsync(30_000);
      expect(promptSpy).toHaveBeenCalledTimes(4);

      // P2-1: retry_exhausted 态下用户点手动回传且异步 pre-turn 失败 -> 必须对称恢复 autoRetryCounts，
      //       后续 onParentTurnIdle 不得重启新一轮自动重试，且 hasPendingAutoReturn 仍为 false
      const manualRetryFail = await scheduler.dispatchPending(sid);
      expect(manualRetryFail.dispatched).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(store.get('t-async-1')?.returnedToParent).toBeUndefined();
      expect(scheduler.hasPendingAutoReturn(sid)).toBe(false);
      expect(askEvents.at(-1)).toEqual(['t-async-1']);
      scheduler.onParentTurnIdle(sid);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(promptSpy).toHaveBeenCalledTimes(5);

      // Manual 异步 pre-turn 失败不得意外解开触顶锁（maxAutoReturnsPerRound = 1）
      scheduler.notifyParentUserTurn(sid);
      promptSpy.mockImplementationOnce(() => Promise.resolve());
      scheduler.schedule(sid);
      await vi.advanceTimersByTimeAsync(1_050);
      expect(store.get('t-async-1')?.returnedToParent).toBe(true); // 占满 1/1 配额

      store.upsert(makeTask('t-async-capped'));
      scheduler.schedule(sid);
      await vi.advanceTimersByTimeAsync(1_050);
      expect(askEvents.at(-1)).toEqual(['t-async-capped']); // 触顶降级 ask

      // 用户点手动回传 -> ack 后 20ms 异步 pre-turn 失败 -> 必须回滚任务、恢复触顶锁、保留 ask，onParentTurnIdle 不得越限自动派发
      const callsBeforeManual = promptSpy.mock.calls.length;
      const manualRes = await scheduler.dispatchPending(sid);
      expect(manualRes.dispatched).toBe(true);
      await vi.advanceTimersByTimeAsync(50);
      expect(store.get('t-async-capped')?.returnedToParent).toBeUndefined();
      expect(askEvents.at(-1)).toEqual(['t-async-capped']);

      scheduler.onParentTurnIdle(sid);
      await vi.advanceTimersByTimeAsync(5_000);
      expect(promptSpy).toHaveBeenCalledTimes(callsBeforeManual + 1);
    } finally {
      scheduler.dispose();
      store.dispose();
      await sm.disposeAll();
    }
  });

  it('ack:"dispatch" 后 adapter.prompt 在开回合前抛错时经主事件路由报 error+turn.ended、不发假 taskComplete 并触发 onPostAckError', async () => {
    vi.useFakeTimers();
    const sm = makeSM();
    const sid = 's-post-ack-err';
    let rejectPrompt!: (err: Error) => void;
    const fakeAdapter: FacetedEngineAdapter = {
      start: vi.fn(async () => ({ engineSessionId: 'eng-err' })),
      prompt: vi.fn(
        () =>
          new Promise<void>((_res, rej) => {
            rejectPrompt = rej;
          }),
      ),
      cancel: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setMode: vi.fn(async () => undefined),
      setPlanMode: vi.fn(async () => undefined),
      answerPermission: vi.fn(),
      dispose: vi.fn(async () => undefined),
    };
    const meta = makeTestSessionMeta(sid, 'claude', { modelId: 'claude-sonnet-4' });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(meta, { adapter: fakeAdapter }));

    const forwarded: EngineEvent[] = [];
    sm.domainEvents.onEnvelopeBatch((batch) => {
      for (const env of batch) {
        if (env.sessionId === sid) forwarded.push(env.event);
      }
    });
    const postAckErrors: Array<{ reason: string; turnStarted: boolean }> = [];

    try {
      emit(sm, sid, { type: 'turn.started', turnId: 1 });
      emit(sm, sid, { type: 'background.status', change: 'started', alive: 1, pending: 0 });
      emit(sm, sid, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true });
      emit(sm, sid, { type: 'session.status', status: 'idle' });
      emit(sm, sid, { type: 'background.status', change: 'terminated', alive: 0, pending: 0 });

      const ackRes = await sm.prompt(
        sid,
        'auto return boom',
        undefined,
        undefined,
        undefined,
        'auto',
        undefined,
        'dispatch',
        false,
        undefined,
        undefined,
        (info) => postAckErrors.push(info),
      );
      expect(ackRes).toEqual({ delivered: true });

      rejectPrompt(new Error('adapter EPIPE before turn'));
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(DEFERRED_REALIZE_QUIET_MS + 500);

      expect(postAckErrors).toEqual([{ reason: 'adapter EPIPE before turn', turnStarted: false }]);
      expect(forwarded.some((e) => e.type === 'error' && e.message.includes('adapter EPIPE before turn'))).toBe(true);
      expect(forwarded.some((e) => e.type === 'turn.ended' && e.stopReason === 'error')).toBe(true);
      expect(notify.calls.some((c) => c.kind === 'taskComplete')).toBe(false);

      // 第二次开回合前抛错（turnId=0 不得被退役表拦截）与开回合后抛错（清理 running/turnOpen 且 turnStarted=true）
      forwarded.length = 0;
      const ackRes2 = await sm.prompt(
        sid,
        'auto return boom 2',
        undefined,
        undefined,
        undefined,
        'auto',
        undefined,
        'dispatch',
        false,
        undefined,
        undefined,
        (info) => postAckErrors.push(info),
      );
      expect(ackRes2).toEqual({ delivered: true });
      rejectPrompt(new Error('second pre-turn EPIPE'));
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
      expect(postAckErrors.at(-1)).toEqual({ reason: 'second pre-turn EPIPE', turnStarted: false });
      expect(forwarded.some((e) => e.type === 'error' && e.message.includes('second pre-turn EPIPE'))).toBe(true);

      forwarded.length = 0;
      const ackRes3 = await sm.prompt(
        sid,
        'auto return mid-turn boom',
        undefined,
        undefined,
        undefined,
        'auto',
        undefined,
        'dispatch',
        false,
        undefined,
        undefined,
        (info) => postAckErrors.push(info),
      );
      expect(ackRes3).toEqual({ delivered: true });
      emit(sm, sid, { type: 'turn.started', turnId: 2 });
      emit(sm, sid, { type: 'session.status', status: 'running' });
      rejectPrompt(new Error('mid-turn EPIPE'));
      await Promise.resolve();
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(50);
      expect(postAckErrors.at(-1)).toEqual({ reason: 'mid-turn EPIPE', turnStarted: true });
      expect(sm.metaOf(sid)?.status).toBe('error');
      expect(forwarded.some((e) => e.type === 'turn.ended' && e.stopReason === 'error' && e.turnId === 2)).toBe(true);
    } finally {
      await sm.disposeAll();
    }
  });

  it('ack:"dispatch" 后 adapter 尚未发出 turn.started 期间 isDispatching 阻止 Path B 抢先兑现完成', async () => {
    vi.useFakeTimers();
    const sm = makeSM();
    const sid = 's-ack-gap';
    let finishAdapterPrompt!: () => void;
    const fakeAdapter: FacetedEngineAdapter = {
      start: vi.fn(async () => ({ engineSessionId: 'eng-gap' })),
      prompt: vi.fn(
        () =>
          new Promise<void>((resolve) => {
            finishAdapterPrompt = resolve;
          }),
      ),
      cancel: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setMode: vi.fn(async () => undefined),
      setPlanMode: vi.fn(async () => undefined),
      answerPermission: vi.fn(),
      dispose: vi.fn(async () => undefined),
    };
    const meta = makeTestSessionMeta(sid, 'claude', { modelId: 'claude-sonnet-4' });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(meta, { adapter: fakeAdapter }));

    let autoReturnPending = true;
    sm.registerDerivedContinuationResolver('xagent', (id) => id === sid && autoReturnPending);

    try {
      emit(sm, sid, { type: 'turn.started', turnId: 1 });
      emit(sm, sid, { type: 'background.status', change: 'started', alive: 1, pending: 0 });
      emit(sm, sid, { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: false });
      emit(sm, sid, { type: 'session.status', status: 'idle' });
      emit(sm, sid, { type: 'background.status', change: 'terminated', alive: 0, pending: 0 });

      // 模拟 ReturnScheduler 以 ack:'dispatch' 派发后立即清 autoReturnPending，但 adapter 还没发出 turn.started
      const ackRes = await sm.prompt(sid, 'auto return payload', undefined, undefined, undefined, 'auto', undefined, 'dispatch');
      expect(ackRes).toEqual({ delivered: true });
      autoReturnPending = false;

      await vi.advanceTimersByTimeAsync(DEFERRED_REALIZE_QUIET_MS + 500);
      expect(sm.metaOf(sid)?.unread).toBe(false);
      expect(sm.metaOf(sid)?.completedAt).toBeUndefined();
      expect(notify.calls).toHaveLength(0);

      // adapter 发出新回合事件后，等最终回合收尾才兑现完成
      emit(sm, sid, { type: 'turn.started', turnId: 2 });
      emit(sm, sid, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
      finishAdapterPrompt();
      await Promise.resolve();
      expect(sm.metaOf(sid)?.unread).toBe(true);
      expect(notify.calls.map((c) => c.kind)).toEqual(['taskComplete']);
    } finally {
      await sm.disposeAll();
    }
  });

  it('P1-1：Pi/OMP 类引擎在 turn.ended(error) 触发 errorRetry 后继续 throw 时不误判未开回合，不补发 turnId=0 重复错、不破坏因果条目且不回滚 XAgent', async () => {
    vi.useFakeTimers();
    const { sm } = createTestSessionManager(state.dir, {
      notifications: { taskComplete: true, question: true, error: true },
      errorRetry: { enabled: true, maxAttempts: 2, initialDelayMs: 500, maxDelayMs: 1000, jitterRatio: 0 },
      workspaces: [],
    });
    const sid = 's-pi-reopen';
    let promptCalls = 0;
    const fakeAdapter: FacetedEngineAdapter = {
      start: vi.fn(async () => ({ engineSessionId: 'eng-pi' })),
      prompt: vi.fn(async () => {
        promptCalls += 1;
        if (promptCalls === 1) {
          emit(sm, sid, { type: 'turn.started', turnId: 1 });
          emit(sm, sid, { type: 'session.status', status: 'running' });
          emit(sm, sid, { type: 'error', source: 'engine', turnId: 1, message: 'ECONNRESET transient', transient: true });
          emit(sm, sid, { type: 'turn.ended', turnId: 1, stopReason: 'error' });
          emit(sm, sid, { type: 'session.status', status: 'error', detail: 'ECONNRESET transient' });
          throw new Error('ECONNRESET transient');
        }
        emit(sm, sid, { type: 'turn.started', turnId: 2 });
        emit(sm, sid, { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
        emit(sm, sid, { type: 'session.status', status: 'idle' });
      }),
      cancel: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setMode: vi.fn(async () => undefined),
      setPlanMode: vi.fn(async () => undefined),
      answerPermission: vi.fn(),
      dispose: vi.fn(async () => undefined),
    };
    const meta = makeTestSessionMeta(sid, 'pi', { modelId: 'deepseek-chat' });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(meta, { adapter: fakeAdapter }));

    const forwarded: EngineEvent[] = [];
    sm.domainEvents.onEnvelopeBatch((batch) => {
      for (const env of batch) {
        if (env.sessionId === sid) forwarded.push(env.event);
      }
    });
    const postAckErrors: Array<{ reason: string; turnStarted: boolean }> = [];
    const store = new XAgentTaskStore(() => join(state.dir, 'xagent-pi-reopen.json'));
    store.upsert({
      id: 't-pi-1',
      parentSessionId: sid,
      parentEngine: 'pi',
      parentPermissionMode: 'default',
      permissionMode: 'default',
      engine: 'codex',
      access: 'shared',
      status: 'completed',
      resultSummary: 'pi worker result',
      startedAt: Date.now() - 200,
      updatedAt: Date.now(),
      endedAt: Date.now(),
    });
    const sessionPort = makeXAgentPort({
      metaOf: (id: string) => sm.metaOf(id),
      hasSession: (id: string) => Boolean(sm.metaOf(id)),
      statusOf: (id: string) => sm.metaOf(id)?.status,
      isDispatching: (id: string) => sm.isDispatching(id),
      automatedPromptBlockingStatus: (id: string) => sm.automatedPromptBlockingStatus(id),
      pendingAccountRecovery: (id: string) => sm.pendingAccountRecovery(id),
      prompt: (
        id: string,
        text: string,
        attachments?: string[],
        effort?: string,
        origin: 'auto' | 'user' = 'auto',
        ack?: 'dispatch',
        onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
      ) =>
        sm.prompt(
          id,
          text,
          attachments,
          effort,
          undefined,
          origin,
          undefined,
          ack,
          false,
          undefined,
          undefined,
          (info) => {
            postAckErrors.push(info);
            onPostAckError?.(info);
          },
        ),
    });
    const scheduler = new ReturnScheduler(
      sessionPort,
      store,
      { getSettings: () => ({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'always' } }) },
      undefined,
      1_000,
      10,
    );

    try {
      scheduler.schedule(sid);
      await vi.advanceTimersByTimeAsync(1_050);
      expect(promptCalls).toBe(1);
      // 回合 1 已开启并由 errorRetry 接管：不得补发 turnId=0 重复错，onPostAckError 必须报 turnStarted=true，XAgent 不回滚也不另起重试
      expect(postAckErrors).toEqual([{ reason: 'ECONNRESET transient', turnStarted: true }]);
      expect(forwarded.filter((e) => e.type === 'error')).toHaveLength(1);
      expect(forwarded.filter((e) => e.type === 'turn.ended')).toHaveLength(1);
      expect(store.get('t-pi-1')?.returnedToParent).toBe(true);
      expect(sessionManagerSeam(sm).retryChains.get(sid)?.get()?.phase).toBe('waiting');

      // 500ms 后 SessionRetryRouter 自动续跑成功，且 ReturnScheduler 未多发第二次自动回传
      await vi.advanceTimersByTimeAsync(2_000);
      expect(promptCalls).toBe(2);
      expect(store.get('t-pi-1')?.returnedToParent).toBe(true);
    } finally {
      scheduler.dispose();
      store.dispose();
      await sm.disposeAll();
    }
  });

  it('P1-2：用户关闭会话打断在途 ack:"dispatch" 时不补发假错误/未读，且 clearParent 后迟到 onPostAckError 不回滚也不污染计数', async () => {
    vi.useFakeTimers();
    const sm = makeSM();
    const sid = 's-close-mid-ack';
    let rejectPrompt!: (err: Error) => void;
    const fakeAdapter: FacetedEngineAdapter = {
      start: vi.fn(async () => ({ engineSessionId: 'eng-close' })),
      prompt: vi.fn(
        () =>
          new Promise<void>((_res, rej) => {
            rejectPrompt = rej;
          }),
      ),
      cancel: vi.fn(async () => undefined),
      setModel: vi.fn(async () => undefined),
      setMode: vi.fn(async () => undefined),
      setPlanMode: vi.fn(async () => undefined),
      answerPermission: vi.fn(),
      dispose: vi.fn(async () => {
        rejectPrompt(new Error('adapter disposed by close'));
      }),
    };
    const meta = makeTestSessionMeta(sid, 'claude', { modelId: 'claude-sonnet-4' });
    sessionManagerSeam(sm).sessions.set(sid, createTestLiveSession(meta, { adapter: fakeAdapter }));

    const forwarded: EngineEvent[] = [];
    sm.domainEvents.onEnvelopeBatch((batch) => {
      for (const env of batch) {
        if (env.sessionId === sid) forwarded.push(env.event);
      }
    });
    const postAckErrors: Array<{ reason: string; turnStarted: boolean }> = [];

    try {
      const ackRes = await sm.prompt(
        sid,
        'in-flight auto return',
        undefined,
        undefined,
        undefined,
        'auto',
        undefined,
        'dispatch',
        false,
        undefined,
        undefined,
        (info) => postAckErrors.push(info),
      );
      expect(ackRes).toEqual({ delivered: true });

      await sm.close(sid);
      await Promise.resolve();
      await Promise.resolve();

      expect(postAckErrors).toEqual([]);
      expect(forwarded.some((e) => e.type === 'error')).toBe(false);
      expect(notify.calls).toEqual([]);
      expect(Boolean(sm.metaOf(sid)?.unread)).toBe(false);
      expect(sm.metaOf(sid)?.status).toBe('closed');
    } finally {
      await sm.disposeAll();
    }

    // 独立验证 ReturnScheduler：第 0 轮派发后执行 clearParent（关闭/归档），迟到的 onPostAckError 即使父会话重开也绝不误判 sameRound 或回滚
    const store = new XAgentTaskStore(() => join(state.dir, 'xagent-late-post-ack.json'));
    const now = Date.now();
    store.upsert({
      id: 't-late-1',
      parentSessionId: 'p-close',
      parentEngine: 'claude',
      parentPermissionMode: 'default',
      permissionMode: 'default',
      engine: 'codex',
      access: 'shared',
      status: 'completed',
      resultSummary: 'done',
      startedAt: now - 100,
      updatedAt: now,
      endedAt: now,
    });
    let parentStatus: 'idle' | 'closed' = 'idle';
    let capturedOnPostAck: ((info: { reason: string; turnStarted: boolean }) => void) | undefined;
    const port = makeXAgentPort({
      metaOf: () => makeTestSessionMeta('p-close', 'claude', { status: parentStatus }),
      hasSession: () => true,
      statusOf: () => parentStatus,
      automatedPromptBlockingStatus: () => null,
      pendingAccountRecovery: () => undefined,
      prompt: async (
        _id: string,
        _text: string,
        _att?: string[],
        _eff?: string,
        _origin?: 'auto' | 'user',
        _ack?: 'dispatch',
        onPostAckError?: (info: { reason: string; turnStarted: boolean }) => void,
      ) => {
        capturedOnPostAck = onPostAckError;
        return { delivered: true };
      },
    });
    const scheduler = new ReturnScheduler(
      port,
      store,
      { getSettings: () => ({ xagent: { ...DEFAULT_XAGENT_SETTINGS, defaultReturnMode: 'always' } }) },
      undefined,
      1_000,
      1,
    );
    try {
      scheduler.schedule('p-close');
      await vi.advanceTimersByTimeAsync(1_050);
      expect(store.get('t-late-1')?.returnedToParent).toBe(true);
      expect(capturedOnPostAck).toBeDefined();

      parentStatus = 'closed';
      scheduler.clearParent('p-close', 'parent_closed');
      capturedOnPostAck!({ reason: 'late error after close', turnStarted: false });
      expect(store.get('t-late-1')?.returnedToParent).toBe(true);
      expect(scheduler.hasPendingAutoReturn('p-close')).toBe(false);
    } finally {
      scheduler.dispose();
      store.dispose();
    }
  });
});
