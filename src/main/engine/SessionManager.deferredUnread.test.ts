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
import { DEFERRED_REALIZE_QUIET_MS } from './session/sessionUsageRuntimeCoordinator';
import type { SessionManager } from './SessionManager';
import { ReturnScheduler } from '../xagent/ReturnScheduler';
import type { XAgentSessionPort } from '../xagent/ports';
import { XAgentTaskStore } from '../xagent/XAgentTaskStore';
import { DEFAULT_XAGENT_SETTINGS, type XAgentTaskRecord } from '@shared/xagent';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));
const notify = vi.hoisted(() => ({ calls: [] as Array<Record<string, unknown>> }));
vi.mock('../notify', () => ({ notifyWithSession: (opts: Record<string, unknown>) => notify.calls.push(opts) }));

const dirs: string[] = [];

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

beforeEach(() => {
  notify.calls = [];
  state.dir = mkdtempSync(join(tmpdir(), 'sm-deferred-unread-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return createTestSessionManager(state.dir, {
    notifications: { taskComplete: true, question: true, error: true },
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
    workspaces: [],
  }).sm;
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
});
