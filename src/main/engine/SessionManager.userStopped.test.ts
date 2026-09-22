/**
 * SessionManager 用户中止盖章（userStopped）回归测试 —— 2026-09-17 实证：
 * 手机端 RPC session.cancel 不进渲染层 stopRequested 账本，且 claude 在异步
 * 子代理挂起窗/注入回合被 interrupt 会按 end_turn/background 收尾（而非
 * cancelled/interrupted）——渲染层队列扣留失效，排队消息在中止后被自动派发。
 *
 * 修复契约：cancel() 真正把中断发给 adapter 时记账 userStopPending；该回合的
 * turn.ended 无论 stopReason 为何都统一打 userStopped 标记（一次性消费）；
 * turn.started 清陈旧账（空窗停止/竞态），防误伤后续正常回合；盖章回合不
 * 起跑自动重试链、不触发「任务完成」通知。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IPC } from '@shared/ipc';
import type { EngineAdapter } from './EngineAdapter';
import type { EngineEvent, EngineEventEnvelope, EngineId, SessionMeta } from '@shared/types';
import type { WebContents } from 'electron';
import { SessionManager } from './SessionManager';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  // 同 undo 测试：Windows 句柄未释放会 EPERM，用 Node 原生重试吸收抖动。
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-us-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  return new SessionManager(
    {
      get: () => ({
        cnyRate: 7.2,
        workspaces: [],
        notifications: {},
        errorRetry: { enabled: true, maxAttempts: 3, initialDelayMs: 60_000, maxDelayMs: 120_000, jitterRatio: 0 },
      }),
    } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
}

function metaOf(id: string, engine: EngineId, status: SessionMeta['status'] = 'idle'): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status,
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

function stubAdapter(cancel: ReturnType<typeof vi.fn>): EngineAdapter {
  return {
    cancel,
    snapshotInFlightUsage: () => null,
    dispose: async () => {},
  } as unknown as EngineAdapter;
}

function injectSession(sm: SessionManager, id: string, engine: EngineId, adapter: EngineAdapter, status: SessionMeta['status']): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, engine, status),
    adapter,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

function stubTarget(): { wc: WebContents; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  const wc = { isDestroyed: () => false, send } as unknown as WebContents;
  return { wc, send };
}

const emit = (sm: SessionManager, sessionId: string, event: EngineEvent): void =>
  (sm as unknown as { onEngineEvent: (s: string, e: EngineEvent) => void }).onEngineEvent(sessionId, event);

/** 等 16ms 合批窗口 flush（真实定时器，短等待）。 */
const flushNow = (): Promise<void> => new Promise((r) => setTimeout(r, 40));

/** 从 send spy 收集所有已转发批次里的指定类型事件。 */
function eventsOf(send: ReturnType<typeof vi.fn>, type: string): EngineEvent[] {
  const out: EngineEvent[] = [];
  for (const call of send.mock.calls) {
    const [channel, batch] = call as [string, EngineEventEnvelope[]];
    if (channel !== IPC.engineEvent) continue;
    for (const env of batch) if (env.event.type === type) out.push(env.event);
  }
  return out;
}

describe('SessionManager 用户中止盖章（userStopped）', () => {
  it('取消活跃回合后，turn.ended 即使按 end_turn 收尾也带 userStopped（一次性消费）', async () => {
    const sm = makeSM();
    const cancel = vi.fn(async () => {});
    injectSession(sm, 's1', 'claude', stubAdapter(cancel), 'running');
    const { wc, send } = stubTarget();
    sm.attach(wc);

    await sm.cancel('s1');
    expect(cancel).toHaveBeenCalledTimes(1);

    // claude 挂起窗/注入回合被 interrupt 的真实形态：按 end_turn 收尾。
    emit(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await flushNow();
    const ends = eventsOf(send, 'turn.ended') as Array<Extract<EngineEvent, { type: 'turn.ended' }>>;
    expect(ends).toHaveLength(1);
    expect(ends[0]!.userStopped).toBe(true);

    // 盖章一次性消费：下个正常回合收尾不再携带。
    emit(sm, 's1', { type: 'turn.started', turnId: 2 });
    emit(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    await flushNow();
    const all = eventsOf(send, 'turn.ended') as Array<Extract<EngineEvent, { type: 'turn.ended' }>>;
    expect(all).toHaveLength(2);
    expect(all[1]!.userStopped).toBeUndefined();
  });

  it('background（注入回合）收尾同样被盖章', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', stubAdapter(vi.fn(async () => {})), 'running');
    const { wc, send } = stubTarget();
    sm.attach(wc);

    await sm.cancel('s1');
    emit(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'background', backgroundKind: 'task' });
    await flushNow();
    const ends = eventsOf(send, 'turn.ended') as Array<Extract<EngineEvent, { type: 'turn.ended' }>>;
    expect(ends[0]!.userStopped).toBe(true);
  });

  it('无中止的正常收尾不盖章', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', stubAdapter(vi.fn(async () => {})), 'running');
    const { wc, send } = stubTarget();
    sm.attach(wc);

    emit(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await flushNow();
    const ends = eventsOf(send, 'turn.ended') as Array<Extract<EngineEvent, { type: 'turn.ended' }>>;
    expect(ends[0]!.userStopped).toBeUndefined();
  });

  it('空窗停止的记账被 turn.started 清除：不误盖后续正常回合', async () => {
    const sm = makeSM();
    const cancel = vi.fn(async () => {});
    // idle 且无在途投递：cancel 仍会调用 adapter.cancel（claude 空窗记账语义）。
    injectSession(sm, 's1', 'claude', stubAdapter(cancel), 'idle');
    const { wc, send } = stubTarget();
    sm.attach(wc);

    await sm.cancel('s1');
    expect(cancel).toHaveBeenCalledTimes(1);

    // 空窗停止不产生 turn.ended；下个回合开跑时陈旧账必须被清掉。
    emit(sm, 's1', { type: 'turn.started', turnId: 5 });
    emit(sm, 's1', { type: 'turn.ended', turnId: 5, stopReason: 'end_turn' });
    await flushNow();
    const ends = eventsOf(send, 'turn.ended') as Array<Extract<EngineEvent, { type: 'turn.ended' }>>;
    expect(ends).toHaveLength(1);
    expect(ends[0]!.userStopped).toBeUndefined();
  });

  it('盖章回合按 error 收尾也不起跑自动重试链', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'claude', stubAdapter(vi.fn(async () => {})), 'running');
    const { wc, send } = stubTarget();
    sm.attach(wc);

    await sm.cancel('s1');
    emit(sm, 's1', { type: 'turn.ended', turnId: 1, stopReason: 'error' });
    await flushNow();
    expect(eventsOf(send, 'turn.retry.scheduled')).toHaveLength(0);

    // 对照：未盖章的 error 收尾会起跑重试链（证明上面的断言有效）。
    emit(sm, 's1', { type: 'turn.started', turnId: 2 });
    emit(sm, 's1', { type: 'turn.ended', turnId: 2, stopReason: 'error' });
    await flushNow();
    expect(eventsOf(send, 'turn.retry.scheduled')).toHaveLength(1);
    // 清掉 60s 重试定时器，防测试进程悬挂。
    (sm as unknown as { cancelTurnRetry: (s: string, r: 'closed') => void }).cancelTurnRetry('s1', 'closed');
  });
});
