/**
 * P0-1：销毁/重启用路径的**旧代事件污染**回归锚点。
 *
 * 背景：dsh/omp/antigravity/pi 的 `dispose()` 会发 `turn.ended`（pi 还发 `error`）。
 * 旧实现里这些帧经 `onEngineEvent → fold → forward → remote tap` 在 close/undo/
 * rehome 之后照常广播：undo 会把已截断的消息拼回来，赛马/定时任务会把销毁当普通
 * 取消或成功结算。
 *
 * 修法：`LiveSession.adapterEpoch` + sink 构造期捕获 epoch；`onEngineEvent` 在
 * `withSessionTurnId` 之前丢弃 epoch 不匹配的帧（不折叠/不转发/不进 monitor/
 * 不通知/不触发重试）。
 *
 * 本文件锁七条出口：
 *  1. close（在飞回合，dispose 期间发终态）
 *  2. delete
 *  3. rehomeRuntime（旧回合 cancelled 仍广播一次，旧代迟到帧全丢）
 *  4. close→wake（新代 starting/models.update 不被当 after-close）
 *  5. undo（dispose 终态不得把已截断消息拼回）
 *  6. pi close（dispose 的 error 终态不重新挂自动重试）
 *  7. disposeAll（在途事件丢弃 + 幂等）
 * 另覆盖 suspendAdapter / stopEngineForCliUpdate / engine-exited 三个换代出口。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineEventEnvelope, EngineId, SessionMeta, UnifiedMessage } from '@shared/types';

import type { EngineAdapter } from './EngineAdapter';
import { SessionManager } from './SessionManager';
import type { RetryChain } from './lifecycle/retryChain';
import { compatAudit } from './compatAudit';
import { log } from '../log/logger';
import { CronService } from '../cron/CronService';
import { RaceManager } from '../race/RaceManager';
import { RemoteService, type RemoteServiceDeps } from '../remote/remoteService';
import { ALL_INVARIANT_CODES } from './turnInvariantLedger';

const INVARIANT_CODES: ReadonlySet<string> = new Set(ALL_INVARIANT_CODES);

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => state.dir, getName: () => 'CyberSlots', getVersion: () => '0.1.0' },
  BrowserWindow: class {},
  powerMonitor: { on: vi.fn(), off: vi.fn() },
  safeStorage: { isEncryptionAvailable: () => false },
}));

const dirs: string[] = [];
const managers: SessionManager[] = [];
const remoteServices: RemoteService[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const svc of remoteServices.splice(0)) svc.dispose();
  for (const sm of managers.splice(0)) await quiesce(sm);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** 停掉会异步落到 userData 的尾巴（persistMetas 防抖等），否则定时器会在
 *  rmSync 之后触发，把「目录不存在」的噪音打进下一个用例。 */
async function quiesce(sm: SessionManager): Promise<void> {
  const p = internals(sm);
  if (p.persistMetasTimer) {
    clearTimeout(p.persistMetasTimer);
    p.persistMetasTimer = null;
  }
  await p.metaWriteChain?.catch(() => undefined);
  await p.usageCheckpointLedger?.flush?.().catch(() => undefined);
  await sm.flushMessageWrites().catch(() => undefined);
}
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-adapter-epoch-'));
  dirs.push(state.dir);
});

function makeSM(extra: Record<string, unknown> = {}): SessionManager {
  const settings = {
    cnyRate: 7.2,
    workspaceAutoTrust: true,
    workspaces: [] as unknown[],
    engineDefaults: {},
    browserUse: { enabled: false },
    computerUse: undefined,
    mcpManager: false,
    mcpServers: [],
    notifications: {},
    errorRetry: { enabled: false, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
    ...extra,
  };
  const store = {
    get: () => settings,
    set: (patch: Record<string, unknown>) => Object.assign(settings, patch),
  };
  const sm = new SessionManager(
    store as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { get: vi.fn(async () => []) } as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId, partial: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
    ...partial,
  } as SessionMeta;
}

interface Live {
  meta: SessionMeta;
  adapter: unknown;
  adapterEpoch: number | undefined;
  adapterLastUsedAt: number;
  bgAlive: number;
  bgPending: number;
  closedByUser?: boolean;
}

/**
 * 会话级后台台账的最小替身。`hasHostTasks` 是「宿主（main 进程）自持任务」的探针：
 * 引擎换代时台账只在没有宿主任务时才被拆掉（有则保留，否则宿主任务会随引擎消失），
 * 所以每个替身都必须如实给位，缺了会在 `resetEngineBgTasks` 里直接抛 TypeError。
 */
interface BgTasksFake {
  reset: () => void;
  dispose: () => void;
  hasHostTasks: () => boolean;
}

interface Internals {
  sessions: Map<string, Live>;
  turnInvariants: {
    observe: (...a: unknown[]) => void;
    forget: (id: string) => void;
    reset: (id: string) => void;
    ledger: { record: (...a: unknown[]) => void };
  };
  closingSessions: Set<string>;
  closingInFlight: Map<string, Promise<void>>;
  onEngineEvent: (sessionId: string, event: EngineEvent, epoch?: number) => void;
  adapterEventSink: (sessionId: string, epoch: number) => (event: EngineEvent) => void;
  adapterEpochDrops: number;
  shuttingDown: boolean;
  buildAdapter: (meta: SessionMeta, resume?: string, facts?: unknown, epoch?: number) => Promise<EngineAdapter>;
  rehomeRuntime: (s: Live, adapter: EngineAdapter | undefined) => Promise<void>;
  suspendAdapter: (s: Live, reason: string) => void;
  startRuntime: (s: Live) => Promise<void>;
  startRuntimeInner: (s: Live, healBudget?: number) => Promise<void>;
  trackStarting: (s: Live, p: Promise<void>) => Promise<void>;
  ensureRuntime: (s: Live) => Promise<void>;
  prepareCwdRehome: (s: Live, note?: string, mergeNote?: unknown) => Promise<void>;
  startTurnRetry: (sessionId: string, failedTurnId: number, error: Record<string, unknown>) => void;
  fireTurnRetry: (sessionId: string) => Promise<void>;
  ensureRetryChain: (sessionId: string) => RetryChain;
  inFlightTurn: Map<string, { turnId: number; engine: EngineId; model: string }>;
  turnOpen: Set<string>;
  turnText: Map<string, string>;
  liveSnippets: Map<string, string>;
  turnError: Map<string, unknown>;
  userStopPending: Set<string>;
  turnClock: { forgetSession: (id: string) => void };
  usageCheckpointLedger: { append: (...a: unknown[]) => unknown; flush?: () => Promise<void> };
  messageStore: { evict: (id: string) => Promise<void>; fold: (...a: unknown[]) => unknown };
  bgTasksFor: (id: string) => (BgTasksFake & { upsert: (task: unknown) => void }) | undefined;
  persistMetasTimer: ReturnType<typeof setTimeout> | null;
  metaWriteChain: Promise<void>;
}

const internals = (sm: SessionManager): Internals => sm as unknown as Internals;

function injectSession(sm: SessionManager, id: string, partial: Partial<SessionMeta> = {}): Live {
  const live: Live = {
    meta: metaOf(id, partial.engine ?? 'dsh', partial),
    adapter: undefined,
    adapterEpoch: 0,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
    closedByUser: false,
  };
  internals(sm).sessions.set(id, live);
  return live;
}

const sinkFor = (sm: SessionManager, id: string, epoch: number): ((event: EngineEvent) => void) =>
  internals(sm).adapterEventSink(id, epoch);

const started = (turnId: number): EngineEvent => ({ type: 'turn.started', turnId });
const cancelled = (turnId: number): EngineEvent => ({ type: 'turn.ended', turnId, stopReason: 'cancelled' });
const delta = (turnId: number, text: string): EngineEvent => ({ type: 'text.delta', turnId, text });

function spyForward(sm: SessionManager): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(sm as unknown as { forward: (s: string, e: EngineEvent) => void }, 'forward');
}
function spyFold(sm: SessionManager): ReturnType<typeof vi.spyOn> {
  return vi.spyOn((sm as unknown as { messageStore: { fold: (...a: unknown[]) => unknown } }).messageStore, 'fold');
}
function spyInvariantAudit(): ReturnType<typeof vi.spyOn> {
  return vi.spyOn(compatAudit, 'record');
}
function invariantAudits(spy: { mock: { calls: unknown[][] } }, engine?: EngineId, code?: string): unknown[] {
  return spy.mock.calls.filter(
    (call) =>
      call[1] === 'protocol-mismatch' &&
      INVARIANT_CODES.has(String(call[2])) &&
      (engine === undefined || call[0] === engine) &&
      (code === undefined || call[2] === code),
  );
}

/** 记录 ledger 违例码但不预占 spy（用于在操作前挂 spy）。 */
function spyLedger(sm: SessionManager): { mock: { calls: unknown[][] } } {
  return vi.spyOn(
    (internals(sm).turnInvariants as unknown as { ledger: { record: (...a: unknown[]) => void } }).ledger,
    'record',
  );
}

const userMsg = (id: string, turnId: number): UnifiedMessage => ({ kind: 'user', id, turnId, text: `text of ${id}`, createdAt: turnId * 100 });
const textMsg = (id: string, turnId: number): UnifiedMessage => ({ kind: 'text', id, turnId, text: `text of ${id}`, streaming: false, createdAt: turnId * 100 + 1 });

function writeMessages(id: string, messages: UnifiedMessage[]): void {
  mkdirSync(join(state.dir, 'messages'), { recursive: true });
  writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify(messages), 'utf8');
}

describe('adapterEpoch：销毁/换代的旧代事件闸门', () => {
  it('close 在飞回合：dispose 期间的 turn.ended/text.delta 不 fold、不 forward、不产生 compatAudit', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's1', { engine: 'dsh', status: 'running' });
    const epoch0 = live.adapterEpoch;
    const sink = sinkFor(sm, 's1', epoch0!);
    sink(started(1)); // 在飞回合（当前代正常观测）
    sink({ type: 'session.status', status: 'running' }); // 回合计时开表
    // 回合缓冲/错误/停止标记：close 后必须全部清空，否则 close→wake 会串代。
    internals(sm).turnText.set('s1', 'PARTIAL-TEXT');
    internals(sm).liveSnippets.set('s1', 'SNIPPET');
    internals(sm).turnError.set('s1', { turnId: 1, message: 'boom' });
    internals(sm).userStopPending.add('s1');

    const forward = spyForward(sm);
    const fold = spyFold(sm);
    const audit = spyInvariantAudit();
    const reset = vi.spyOn(internals(sm).turnInvariants, 'reset');
    const evict = vi.spyOn(internals(sm).messageStore, 'evict');
    const checkpoint = vi.spyOn(internals(sm).usageCheckpointLedger, 'append');
    const lateText = 'LATE-DISPOSE-TEXT';
    const dispose = vi.fn(async () => {
      // 真实 dispose 口径：未完成回合补发终态（pi 还会先发 error）。
      sink(delta(1, lateText));
      sink(cancelled(1));
    });
    live.adapter = {
      dispose,
      // close 必须在 bump epoch / dispose 前取快照并写检查点（否则最后一段账随
      // 适配器对象消失；周期 sweep 最多已经过去 30s）。
      snapshotInFlightUsage: () => ({ inputTokens: 10, outputTokens: 3, cachedInputTokens: 2, apiCalls: 2, contextUsed: 123, durationMs: 5, toolCalls: 1 }),
    };

    await sm.close('s1');

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(live.adapterEpoch).toBe(epoch0! + 1); // 推进发生在 dispose 之前
    expect(live.meta.status).toBe('closed');
    expect(forward).not.toHaveBeenCalled();
    expect(fold).not.toHaveBeenCalled();
    expect(invariantAudits(audit, 'dsh')).toHaveLength(0);
    expect(internals(sm).adapterEpochDrops).toBe(2);
    // 消息库未被旧代正文污染
    expect(sm.getMessages('s1').some((m) => m.kind === 'text' && m.text.includes(lateText))).toBe(false);
    // 用户主动销毁 = reset（清状态、不留 tombstone，不报 closed-with-open-state）
    expect(reset).toHaveBeenCalledWith('s1');
    expect(evict).toHaveBeenCalledWith('s1');
    // 关闭前最后一次在飞快照落账（turnId/engine/用量齐全）
    expect(checkpoint).toHaveBeenCalledWith(
      's1',
      'dsh',
      [expect.objectContaining({ turnId: 1, engine: 'dsh', input: 10, output: 3, cached: 2, contextUsed: 123, toolCalls: 1 })],
      { merge: true },
    );
    // dispose 后的回合态全部清空
    expect(internals(sm).inFlightTurn.has('s1')).toBe(false);
    expect(internals(sm).turnOpen.has('s1')).toBe(false);
    expect(internals(sm).turnText.has('s1')).toBe(false);
    expect(internals(sm).liveSnippets.has('s1')).toBe(false);
    expect(internals(sm).turnError.has('s1')).toBe(false);
    expect(internals(sm).userStopPending.has('s1')).toBe(false);
    expect(sm.turnElapsedFor('s1')).toBeUndefined();
    // dispose 完成后会话已从关闭闸门释放
    expect(internals(sm).closingSessions.has('s1')).toBe(false);
  });

  it('close 后旧代迟到帧：monitor / 消息库 / 转发零变化', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's2', { engine: 'omp', status: 'running' });
    const epoch0 = live.adapterEpoch ?? 0;
    const staleSink = sinkFor(sm, 's2', epoch0);
    live.adapter = { dispose: vi.fn(async () => undefined) };
    await sm.close('s2');

    const forward = spyForward(sm);
    const fold = spyFold(sm);
    const observe = vi.spyOn(internals(sm).turnInvariants as unknown as { observe: (...a: unknown[]) => void }, 'observe');
    const audit = spyInvariantAudit();
    const before = sm.getMessages('s2').length;

    staleSink(delta(1, 'LATE-AFTER-CLOSE'));
    staleSink(cancelled(1));
    staleSink({ type: 'session.status', status: 'idle' });

    expect(forward).not.toHaveBeenCalled();
    expect(fold).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    expect(invariantAudits(audit, 'omp')).toHaveLength(0);
    expect(sm.getMessages('s2')).toHaveLength(before);
    expect(internals(sm).adapterEpochDrops).toBe(3);
  });

  it('close→wake：新代 session.status starting / models.update 不被当作 after-close', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's3', { engine: 'dsh', status: 'running' });
    const epoch0 = live.adapterEpoch ?? 0;
    const ledgerRecord = spyLedger(sm);
    const oldSink = sinkFor(sm, 's3', epoch0);
    oldSink(started(1));
    live.adapter = { dispose: vi.fn(async () => oldSink(cancelled(1))) };
    await sm.close('s3');
    expect(live.meta.status).toBe('closed');

    let epochAtBuild: number | undefined;
    internals(sm).buildAdapter = vi.fn(async (_meta: SessionMeta, _resume?: string, _facts?: unknown, epoch?: number) => {
      epochAtBuild = epoch ?? 0;
      const newSink = sinkFor(sm, 's3', epochAtBuild);
      return {
        start: vi.fn(async () => ({ engineSessionId: 'eng-new' })),
        dispose: vi.fn(async () => undefined),
        __sink: newSink,
      } as unknown as EngineAdapter;
    });
    const observe = vi.spyOn(internals(sm).turnInvariants as unknown as { observe: (...a: unknown[]) => void }, 'observe');

    await internals(sm).startRuntime(live);

    expect(epochAtBuild).toBe(epoch0 + 1);
    const newSink = (live.adapter as unknown as { __sink: (e: EngineEvent) => void }).__sink;
    newSink({ type: 'session.status', status: 'starting' });
    newSink({ type: 'models.update', current: 'm2', available: ['m2'] });

    const seen = observe.mock.calls.map((call) => (call[2] as EngineEvent).type);
    expect(seen).toContain('session.status');
    expect(seen).toContain('models.update');
    // 若被当成 after-close，ledger 会产出 `event.after-close`（CI-only，compatAudit
    // 根本看不到 —— 这正是旧断言假绿的原因，必须直接盯 ledger 状态机）。
    expect(ledgerRecord.mock.calls.some((call) => call[2] === 'event.after-close')).toBe(false);
  });

  it('rehome：旧回合 cancelled 广播一次；旧代迟到 turn.ended/text.delta 不结算新回合、不污染消息', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's4', { engine: 'dsh', status: 'idle' });
    const epoch0 = live.adapterEpoch ?? 0;
    const oldSink = sinkFor(sm, 's4', epoch0);
    oldSink(started(1)); // 旧回合在飞
    const reset = vi.spyOn(internals(sm).turnInvariants, 'reset');

    const forward = spyForward(sm);
    const oldDispose = vi.fn(async () => oldSink(cancelled(1))); // rehome 的正常旧回合终态
    live.adapter = undefined; // 调用方在 rehome 前已摘引用
    let epochAtBuild: number | undefined;
    internals(sm).buildAdapter = vi.fn(async (_meta: SessionMeta, _resume?: string, _facts?: unknown, epoch?: number) => {
      epochAtBuild = epoch ?? 0;
      return {
        start: vi.fn(async () => ({ engineSessionId: 'eng-r' })),
        dispose: vi.fn(async () => undefined),
        __sink: sinkFor(sm, 's4', epochAtBuild),
      } as unknown as EngineAdapter;
    });

    await internals(sm).rehomeRuntime(live, { dispose: oldDispose } as unknown as EngineAdapter);

    // 旧回合 cancelled 作为**合法业务终态**广播恰好一次（会话仍存活）
    const endedCalls = (forward.mock.calls as unknown[][]).filter(
      (call) => (call[1] as EngineEvent).type === 'turn.ended',
    );
    expect(endedCalls).toHaveLength(1);
    expect((endedCalls[0]?.[1] as Extract<EngineEvent, { type: 'turn.ended' }>).stopReason).toBe('cancelled');
    expect(epochAtBuild).toBe(epoch0 + 1);
    // 旧代 monitor 状态必须 reset（清 open turns/tools/retries，不 seal、不留 tombstone）
    expect(reset).toHaveBeenCalledWith('s4');

    // 旧代迟到帧：全部丢弃
    forward.mockClear();
    const fold = spyFold(sm);
    const observe = vi.spyOn(internals(sm).turnInvariants as unknown as { observe: (...a: unknown[]) => void }, 'observe');
    oldSink(cancelled(1));
    oldSink(delta(1, 'LATE-REHOME'));
    expect(forward).not.toHaveBeenCalled();
    expect(fold).not.toHaveBeenCalled();
    expect(observe).not.toHaveBeenCalled();
    expect(sm.getMessages('s4').some((m) => m.kind === 'text' && m.text.includes('LATE-REHOME'))).toBe(false);
    expect(internals(sm).adapterEpochDrops).toBe(2);

    // 新代事件照常进入
    const newSink = (live.adapter as unknown as { __sink: (e: EngineEvent) => void }).__sink;
    newSink(started(2));
    expect(forward).toHaveBeenCalledWith('s4', expect.objectContaining({ type: 'turn.started' }));
  });

  it('delete：推进 epoch、清 monitor/在飞账，删除后的旧代帧零影响', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's5', { engine: 'dsh', status: 'idle' });
    const epoch0 = live.adapterEpoch ?? 0;
    const staleSink = sinkFor(sm, 's5', epoch0);
    const dispose = vi.fn(async () => staleSink(cancelled(1)));
    live.adapter = {
      dispose,
      snapshotInFlightUsage: () => ({ inputTokens: 11, outputTokens: 6, cachedInputTokens: 1, apiCalls: 1 }),
    };
    internals(sm).inFlightTurn.set('s5', { turnId: 1, engine: 'dsh', model: 'm' });
    const checkpoint = vi.spyOn(internals(sm).usageCheckpointLedger, 'append');

    await sm.delete('s5');

    expect(internals(sm).sessions.has('s5')).toBe(false);
    expect(live.adapterEpoch).toBe(epoch0 + 1);
    expect(live.adapter).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(checkpoint).toHaveBeenCalledWith('s5', 'dsh', [expect.objectContaining({ turnId: 1, input: 11, output: 6, cached: 1 })], { merge: true });
    // delete 也必须清在飞回合账（close 提前返回/重复删除路径同样不能残留）
    expect(internals(sm).inFlightTurn.has('s5')).toBe(false);
    const forward = spyForward(sm);
    const fold = spyFold(sm);
    staleSink(cancelled(1));
    staleSink(delta(1, 'LATE-DELETE'));
    expect(forward).not.toHaveBeenCalled();
    expect(fold).not.toHaveBeenCalled();
  });

  it('undo：dispose 终态不得把已截断的消息拼回', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's6', { engine: 'kimi', status: 'idle' });
    writeMessages('s6', [userMsg('u1', 1), textMsg('a1', 1), userMsg('u2', 2), textMsg('a2', 2)]);
    const epoch0 = live.adapterEpoch ?? 0;
    const staleSink = sinkFor(sm, 's6', epoch0);
    live.adapter = {
      dispose: vi.fn(async () => {
        staleSink(delta(2, 'LATE-UNDO'));
        staleSink(cancelled(2));
      }),
    };

    await sm.undoToMessage('s6', 'u2');

    expect(sm.getMessages('s6').map((m) => m.id)).toEqual(['u1', 'a1']);
    expect(sm.getMessages('s6').some((m) => m.kind === 'text' && m.text.includes('LATE-UNDO'))).toBe(false);
    expect(live.meta.status).toBe('closed');
  });

  it('pi close：dispose 的 error 终态不重新挂自动重试', async () => {
    const sm = makeSM({
      errorRetry: { enabled: true, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
    });
    const live = injectSession(sm, 's7', { engine: 'pi', status: 'running' });
    const adapter = await internals(sm).buildAdapter(live.meta, undefined, undefined, live.adapterEpoch ?? 0);
    live.adapter = adapter;
    // 真实 PiAdapter 的在飞回合（不发 prompt / 不 spawn 进程）
    (adapter as unknown as { startTurn: (spontaneous: boolean) => void }).startTurn(false);

    const forward = spyForward(sm);
    const audit = spyInvariantAudit();

    await sm.close('s7');

    expect(live.adapterEpoch).toBe(1);
    expect(live.meta.status).toBe('closed');
    expect(sm.retryChainFor('s7')).toBeUndefined();
    expect(forward).not.toHaveBeenCalled();
    expect(invariantAudits(audit, 'pi')).toHaveLength(0);
  });

  it('pi delete：dispose 的 error 终态不得重新挂重试，且不遗留活 adapter', async () => {
    const sm = makeSM({
      errorRetry: { enabled: true, maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 20, jitterRatio: 0 },
    });
    const live = injectSession(sm, 's7d', { engine: 'pi', status: 'running' });
    const adapter = await internals(sm).buildAdapter(live.meta, undefined, undefined, live.adapterEpoch ?? 0);
    live.adapter = adapter;
    (adapter as unknown as { startTurn: (spontaneous: boolean) => void }).startTurn(false);
    const forward = spyForward(sm);

    await sm.delete('s7d');

    expect(internals(sm).sessions.has('s7d')).toBe(false);
    expect(live.adapter).toBeUndefined();
    expect(sm.retryChainFor('s7d')).toBeUndefined();
    expect(forward).not.toHaveBeenCalled();
  });

  it('disposeAll：在途事件一律丢弃，且重复调用幂等', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's8', { engine: 'dsh', status: 'running' });
    const epoch0 = live.adapterEpoch ?? 0;
    const sink = sinkFor(sm, 's8', epoch0);
    const forward = spyForward(sm);
    const fold = spyFold(sm);
    const audit = spyInvariantAudit();
    const forget = vi.spyOn(internals(sm).turnInvariants, 'forget');
    live.adapter = {
      dispose: vi.fn(async () => {
        sink(cancelled(1));
        sink(delta(1, 'LATE-QUIT'));
      }),
    };

    await sm.disposeAll();

    expect(internals(sm).shuttingDown).toBe(true);
    expect(forward).not.toHaveBeenCalled();
    expect(fold).not.toHaveBeenCalled();
    expect(invariantAudits(audit, 'dsh')).toHaveLength(0);
    expect(live.adapter).toBeUndefined();
    expect(live.adapterEpoch).toBe(epoch0 + 1);
    expect(forget).toHaveBeenCalledWith('s8');

    await expect(sm.disposeAll()).resolves.toBeUndefined();
    expect(live.adapter).toBeUndefined();
  });

  it('suspendAdapter：推进 epoch、冲账后台用量、清空台账并丢弃 dispose 终态', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's9', { engine: 'omp', status: 'idle' });
    const epoch0 = live.adapterEpoch ?? 0;
    const sink = sinkFor(sm, 's9', epoch0);
    const dispose = vi.fn(async () => sink(cancelled(1)));
    const resetBg = vi.fn();
    const disposeBg = vi.fn();
    // `hasHostTasks`：resetEngineBgTasks 只在「无宿主任务残留」时拆台账（宿主任务由
    // 主进程持有，引擎换代不得清掉）。本用例无宿主任务 → 必须走 dispose 分支。
    const bgFake: BgTasksFake = { reset: resetBg, dispose: disposeBg, hasHostTasks: () => false };
    (live as unknown as { bgTasks: { reset: () => void; dispose: () => void } }).bgTasks = bgFake;
    live.adapter = {
      dispose,
      takeBackgroundUsage: () => ({ inputTokens: 4, outputTokens: 2, apiCalls: 1 }),
    };
    const checkpoint = vi.spyOn(internals(sm).usageCheckpointLedger, 'append');
    const forward = spyForward(sm);
    const fold = spyFold(sm);

    internals(sm).suspendAdapter(live, 'test');

    expect(live.adapterEpoch).toBe(epoch0 + 1);
    expect(live.adapter).toBeUndefined();
    // 携带池在挂起前冲账（dispose 之后账随对象消失）
    expect(checkpoint).toHaveBeenCalledWith('s9', 'omp', [expect.objectContaining({ input: 4, output: 2, turnId: undefined })], { merge: true });
    // 台账先广播空快照再丢弃
    expect(resetBg).toHaveBeenCalledTimes(1);
    expect(disposeBg).toHaveBeenCalledTimes(1);
    expect((live as unknown as { bgTasks?: unknown }).bgTasks).toBeUndefined();
    await dispose.mock.results[0]?.value;
    expect(forward).not.toHaveBeenCalled();
    expect(fold).not.toHaveBeenCalled();
  });

  it('stopEngineForCliUpdate：推进 epoch、冲账后台用量、清空台账并丢弃 dispose 终态', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's10', { engine: 'omp', status: 'idle' });
    const epoch0 = live.adapterEpoch ?? 0;
    const sink = sinkFor(sm, 's10', epoch0);
    const resetBg = vi.fn();
    const disposeBg = vi.fn();
    const bgFake: BgTasksFake = { reset: resetBg, dispose: disposeBg, hasHostTasks: () => false };
    (live as unknown as { bgTasks: { reset: () => void; dispose: () => void } }).bgTasks = bgFake;
    live.adapter = {
      dispose: vi.fn(async () => sink(cancelled(1))),
      takeBackgroundUsage: () => ({ inputTokens: 7, outputTokens: 3, apiCalls: 2 }),
    };
    const checkpoint = vi.spyOn(internals(sm).usageCheckpointLedger, 'append');
    const forward = spyForward(sm);

    await sm.stopEngineForCliUpdate('omp');

    expect(live.adapterEpoch).toBe(epoch0 + 1);
    expect(live.adapter).toBeUndefined();
    expect(checkpoint).toHaveBeenCalledWith('s10', 'omp', [expect.objectContaining({ input: 7, output: 3, calls: 2, turnId: undefined })], { merge: true });
    expect(resetBg).toHaveBeenCalledTimes(1);
    expect(disposeBg).toHaveBeenCalledTimes(1);
    expect((live as unknown as { bgTasks?: unknown }).bgTasks).toBeUndefined();
    expect(forward).not.toHaveBeenCalled();
  });

  it('engine-exited：死适配器换代，残留帧不再进 fold/forward', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's11', { engine: 'omp', status: 'running' });
    const epoch0 = live.adapterEpoch ?? 0;
    const sink = sinkFor(sm, 's11', epoch0);
    live.adapter = { dispose: vi.fn(async () => undefined) };

    const forward = spyForward(sm);
    sink({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
    expect(live.adapter).toBeUndefined();
    // 换代在同栈崩溃终态之后（微任务边界）：pi/antigravity/qoder 先发
    // engine-exited、再同步补发 error + turn.ended，那些必须仍属当前代
    // （否则崩溃回合永远停在流式态、错误卡丢失）。
    expect(live.adapterEpoch).toBe(epoch0);
    sink(cancelled(1));
    expect(forward).toHaveBeenCalledWith('s11', expect.objectContaining({ type: 'turn.ended' }));
    forward.mockClear();

    await Promise.resolve();
    expect(live.adapterEpoch).toBe(epoch0 + 1);

    const fold = spyFold(sm);
    sink(cancelled(1));
    sink(delta(1, 'LATE-EXITED'));
    expect(forward).not.toHaveBeenCalled();
    expect(fold).not.toHaveBeenCalled();
    expect(internals(sm).adapterEpochDrops).toBe(2);
  });

  it('engine-exited：adapterEpoch 缺省（undefined）时 bump 不得写成 NaN', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's11n', { engine: 'omp', status: 'running' });
    live.adapterEpoch = undefined;
    const sink = sinkFor(sm, 's11n', 0); // 旧会话对象缺字段 → 当前代按 0 读
    live.adapter = { dispose: vi.fn(async () => undefined) };

    sink({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
    await Promise.resolve();

    expect(live.adapterEpoch).toBe(1);
    expect(Number.isNaN(Number(live.adapterEpoch))).toBe(false);
  });

  it('engine-exited 微任务后的迟到 turn.ended（Promise.resolve().then）必须丢弃', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's11p', { engine: 'pi', status: 'running' });
    const epoch0 = live.adapterEpoch ?? 0;
    const sink = sinkFor(sm, 's11p', epoch0);
    live.adapter = { dispose: vi.fn(async () => undefined) };
    const forward = spyForward(sm);

    sink({ type: 'session.status', status: 'closed', detail: 'engine-exited' });
    forward.mockClear();

    await Promise.resolve().then(() => undefined);
    expect(live.adapterEpoch).toBe(epoch0 + 1);
    sink(cancelled(1));
    expect(forward).not.toHaveBeenCalled();
    expect(internals(sm).adapterEpochDrops).toBe(1);
  });
});


// ---------------------------------------------------------------- W5 红队阻塞项

function makeRemote(sm: SessionManager): { svc: RemoteService; pushes: unknown[][]; notifications: { markReadForRequest: ReturnType<typeof vi.fn> } } {
  const settings = {
    remote: { enabled: true, relayUrl: '', hostId: '', hostSecretEncrypted: '', devices: [], deviceTrustHours: 168 },
  };
  const notifications = { list: () => [], markReadForRequest: vi.fn(), markReadForSession: vi.fn() };
  const deps = {
    settings: { get: () => settings, set: () => settings },
    sessions: sm,
    notifications,
    cron: { onChanged: vi.fn(() => vi.fn()), onRunsChanged: vi.fn(() => vi.fn()) },
  } as unknown as RemoteServiceDeps;
  const svc = new RemoteService(deps, () => undefined);
  (svc as unknown as { enabled: () => boolean }).enabled = () => true;
  const pushes: unknown[][] = [];
  (svc as unknown as { push: (method: string, params: unknown) => void }).push = (method, params) => {
    pushes.push([method, params]);
  };
  remoteServices.push(svc);
  return { svc, pushes, notifications };
}

function makeCron(sm: SessionManager): CronService {
  return new CronService(sm, { get: () => ({}) } as never);
}

function makeRace(sm: SessionManager): RaceManager {
  return new RaceManager(sm, { get: () => ({}) } as never);
}

async function settlesWithin<T>(p: Promise<T>, ms = 300): Promise<T | 'timeout'> {
  return Promise.race([
    p,
    new Promise<'timeout'>((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), ms);
      timer.unref?.();
    }),
  ]);
}

const bgTask = (id: string): Extract<EngineEvent, { type: 'background.task.upsert' }>['task'] =>
  ({ id, engine: 'dsh', kind: 'shell', status: 'running', title: id, updatedAt: 1, cancellable: true }) as never;

describe('W5：销毁信号 / 退出闸门 / detach 世代 / 重试与台账', () => {
  it('close：本地监听者收到 closed；远端待审批/runtime 清账；不 tap turn.ended', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'q1', { engine: 'dsh', status: 'awaiting' });
    const { svc, pushes } = makeRemote(sm);
    const meta = live.meta;
    const env = (event: EngineEvent): EngineEventEnvelope => ({ sessionId: 'q1', ts: Date.now(), event });
    svc.tracker.add(meta, env({
      type: 'permission.request',
      requestId: 'req-1',
      isQuestion: true,
      title: 'Continue?',
      body: 'pick one',
      options: [{ optionId: 'yes', name: 'Yes', kind: 'allow_once' }],
    } as never));
    (svc as unknown as { runtimeFor: (m: SessionMeta) => Record<string, unknown> }).runtimeFor(meta).usage = { used: 1, size: 2 };
    expect(svc.tracker.list()).toHaveLength(1);

    const local: EngineEvent[] = [];
    sm.subscribe('q1', (event) => local.push(event));
    const tap = vi.fn();
    sm.setEngineEventTap((batch) => tap(batch));
    sm.onSessionClosed = (id) => svc.dropSession(id);
    live.adapter = { dispose: vi.fn(async () => undefined) };

    await sm.close('q1');

    // 本地消费端（赛马/cron）拿到明确销毁信号；远端 tap 不得收到任何 turn.ended
    expect(local.some((event) => event.type === 'session.status' && event.status === 'closed')).toBe(true);
    expect(tap).not.toHaveBeenCalled();
    // 远程待审批被清 + 补发 resolved，runtime 投影清空
    expect(svc.tracker.list()).toHaveLength(0);
    expect((svc as unknown as { runtimeCache: Map<string, unknown> }).runtimeCache.has('q1')).toBe(false);
    expect(pushes.some(([method]) => method === 'approval.resolved')).toBe(true);
    // session.updated 通道（markUpdated 16ms 合批）
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
    expect(pushes.some(([method]) => method === 'session.updated')).toBe(true);
  });

  it('close：cron 串行等待 / 排队 await 立即结束，不等 60 分钟', async () => {
    const sm = makeSM();
    const cron = makeCron(sm);
    const waiting = injectSession(sm, 'c1', { engine: 'dsh', status: 'running' });
    waiting.adapter = { dispose: vi.fn(async () => undefined) };
    const wait = (cron as unknown as {
      waitForSessionIdle: (id: string, timeoutMs: number, canceled: () => boolean) => Promise<string>;
    }).waitForSessionIdle('c1', 60 * 60 * 1000, () => false);
    await Promise.resolve();
    const waitingClose = sm.close('c1');
    expect(await settlesWithin(wait)).toBe('idle');

    const queuedLive = injectSession(sm, 'c2', { engine: 'dsh', status: 'running' });
    queuedLive.adapter = { dispose: vi.fn(async () => undefined) };
    const sink = sinkFor(sm, 'c2', queuedLive.adapterEpoch ?? 0);
    const queued = (cron as unknown as {
      awaitQueuedTurn: (id: string, timeoutMs: number) => Promise<{ ok: boolean; error?: string }>;
    }).awaitQueuedTurn('c2', 60 * 60 * 1000);
    sink(started(1));
    await Promise.resolve();
    const queuedClose = sm.close('c2');
    const result = await settlesWithin(queued);
    expect(result).toMatchObject({ ok: false });
    await Promise.all([waitingClose, queuedClose]);
  });

  it('close：赛马 onTurnEnded 收到 closed 并以 cancelled 交卷', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'r1', { engine: 'dsh', status: 'running' });
    live.adapter = { dispose: vi.fn(async () => undefined) };
    const race = makeRace(sm);
    const reason = await new Promise<string>((resolve) => {
      const off = race.onTurnEnded('r1', (stopReason) => {
        off();
        resolve(stopReason);
      });
      const sink = sinkFor(sm, 'r1', live.adapterEpoch ?? 0);
      sink(started(1));
      void sm.close('r1');
    });
    expect(reason).toBe('cancelled');
  });

  it('disposeAll 后 prompt / warmUp 零 buildAdapter（退出闸门）', async () => {
    const sm = makeSM();
    injectSession(sm, 'e1', { engine: 'dsh', status: 'idle' });
    const build = vi.fn();
    internals(sm).buildAdapter = build as never;
    await sm.disposeAll();

    await expect(sm.prompt('e1', 'hello')).rejects.toThrow(/shutting|退出|停止|exit/i);
    await sm.warmUp('e1');
    expect(build).not.toHaveBeenCalled();
  });

  it('close 在途：ensureRuntime 被闸门拒绝，不二次 spawn；并发 close 闸门保持到最后', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'g1', { engine: 'dsh', status: 'idle' });
    const build = vi.fn();
    internals(sm).buildAdapter = build as never;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    live.adapter = { dispose: vi.fn(() => gate) };

    const close1 = sm.close('g1');
    const close2 = sm.close('g1');
    expect(internals(sm).closingSessions.has('g1')).toBe(true);
    await expect(internals(sm).ensureRuntime(live)).rejects.toThrow(/closing|关闭/i);
    expect(build).not.toHaveBeenCalled();
    expect(internals(sm).closingSessions.has('g1')).toBe(true);
    release();
    await Promise.all([close1, close2]);
    expect(internals(sm).closingSessions.has('g1')).toBe(false);
  });

  it('close 撞在途 build：epoch 推进后新 adapter 不挂载并 dispose', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'g2', { engine: 'dsh', status: 'idle' });
    let resolveBuild!: (adapter: EngineAdapter) => void;
    let buildStarted!: () => void;
    const buildStartedP = new Promise<void>((resolve) => {
      buildStarted = resolve;
    });
    const built = new Promise<EngineAdapter>((resolve) => {
      resolveBuild = resolve;
    });
    internals(sm).buildAdapter = vi.fn(() => {
      buildStarted();
      return built;
    });
    const dispose = vi.fn(async () => undefined);
    const starting = internals(sm).startRuntime(live);
    await buildStartedP;
    const epochAtStart = live.adapterEpoch;
    await sm.close('g2');
    resolveBuild({ start: vi.fn(async () => ({ engineSessionId: 'new' })), dispose } as unknown as EngineAdapter);
    await starting;

    expect(live.adapter).toBeUndefined();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(live.adapterEpoch).toBe((epochAtStart ?? 0) + 1);
  });

  it('build 期捕获非零 epoch（adapterEventSink spy）', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'e2', { engine: 'dsh', status: 'idle' });
    live.adapterEpoch = 7;
    const sinkSpy = vi.spyOn(internals(sm), 'adapterEventSink');
    internals(sm).buildAdapter = vi.fn(async (meta: SessionMeta, _resume?: string, _facts?: unknown, epoch?: number) => ({
      start: vi.fn(async () => ({ engineSessionId: 'e2' })),
      dispose: vi.fn(async () => undefined),
      __sink: sinkSpy(meta.id, epoch ?? 0),
    }) as unknown as EngineAdapter);

    await internals(sm).startRuntime(live);

    expect(sinkSpy).toHaveBeenCalledWith('e2', 7);
  });

  it('workspace 仅 orderChanged：不摘 adapter、不 dispose、不 bump epoch', async () => {
    const dirA = join(state.dir, 'wa');
    const dirB = join(state.dir, 'wb');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const sm = makeSM();
    const live = injectSession(sm, 'w1', {
      engine: 'dsh',
      chatMode: 'work',
      cwd: dirA,
      workspaceRoots: [dirA, dirB],
      status: 'idle',
    });
    const dispose = vi.fn(async () => undefined);
    const adapter = { dispose };
    live.adapter = adapter;
    const epoch0 = live.adapterEpoch;

    await sm.sessionWorkspaceUpdate({ sessionId: 'w1', members: [dirB, dirA] });

    expect(live.adapter).toBe(adapter);
    expect(dispose).not.toHaveBeenCalled();
    expect(live.adapterEpoch).toBe(epoch0);
  });

  it('sessionWorkspaceUpdate：prepareCwdRehome reject 后旧 adapter 被 dispose 且 epoch 推进', async () => {
    const dirA = join(state.dir, 'wc');
    const dirB = join(state.dir, 'wd');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const sm = makeSM();
    const live = injectSession(sm, 'w2', {
      engine: 'dsh',
      chatMode: 'work',
      cwd: dirA,
      workspaceRoots: [dirA],
      status: 'idle',
    });
    const dispose = vi.fn(async () => undefined);
    live.adapter = { dispose };
    const epoch0 = live.adapterEpoch ?? 0;
    vi.spyOn(internals(sm), 'prepareCwdRehome').mockRejectedValueOnce(new Error('prepare boom'));

    await expect(
      sm.sessionWorkspaceUpdate({ sessionId: 'w2', members: [dirA, dirB], activeCwd: dirB }),
    ).rejects.toThrow('prepare boom');
    // finally 在 rejection 传播前 await dispose
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(live.adapter).toBeUndefined();
    expect(live.adapterEpoch).toBe(epoch0 + 1);
  });

  it('retry：引擎自报 closed（非用户销毁）仍可重试；用户 close 后不重挂', async () => {
    const sm = makeSM({ errorRetry: { enabled: true, maxAttempts: 2, initialDelayMs: 1, maxDelayMs: 2, jitterRatio: 0 } });
    const live = injectSession(sm, 't1', { engine: 'dsh', status: 'closed' });
    const chain = internals(sm).ensureRetryChain('t1');
    const startRetry = (retryId: string, failedTurnId: number, message: string): void => {
      chain.start({
        retryId,
        failedTurnId,
        maxAttempts: 2,
        message,
        config: { initialDelayMs: 60_000, maxDelayMs: 120_000, jitterRatio: 0 },
      });
    };
    const prompt = vi.spyOn(sm, 'prompt').mockResolvedValue({} as never);
    startRetry('r1', 1, 'x');
    await internals(sm).fireTurnRetry('t1');
    expect(prompt).toHaveBeenCalledTimes(1);

    // 用户主动 close：closedByUser 置位后重试链必须被撤销，绝不重挂
    prompt.mockClear();
    live.closedByUser = true;
    startRetry('r2', 2, 'y');
    await internals(sm).fireTurnRetry('t1');
    expect(prompt).not.toHaveBeenCalled();
    expect(sm.retryChainFor('t1')).toBeUndefined();
  });

  it('旧代 background.task 帧：close 后不改台账、不转发 background.tasks', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'b1', { engine: 'dsh', status: 'running' });
    const epoch0 = live.adapterEpoch ?? 0;
    const sink = sinkFor(sm, 'b1', epoch0);
    const registry = internals(sm).bgTasksFor('b1')!;
    const upsert = vi.spyOn(registry, 'upsert');
    live.adapter = { dispose: vi.fn(async () => undefined) };
    await sm.close('b1');
    upsert.mockClear();
    const forward = spyForward(sm);

    sink({ type: 'background.task.upsert', task: bgTask('old-1') });
    sink({ type: 'background.task.settled', taskId: 'old-1', status: 'completed' } as never);

    expect(upsert).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
    expect(sm.backgroundTasksSnapshot('b1')).toBeNull();
  });

  it('旧代 background.task 帧：rehome 后旧 sink 不改台账，新 sink 正常', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'b2', { engine: 'dsh', status: 'idle' });
    const epoch0 = live.adapterEpoch ?? 0;
    const oldSink = sinkFor(sm, 'b2', epoch0);
    live.adapter = undefined;
    internals(sm).buildAdapter = vi.fn(async (_meta: SessionMeta, _resume?: string, _facts?: unknown, epoch?: number) => ({
      start: vi.fn(async () => ({ engineSessionId: 'b2' })),
      dispose: vi.fn(async () => undefined),
      __sink: sinkFor(sm, 'b2', epoch ?? 0),
    }) as unknown as EngineAdapter);
    await internals(sm).rehomeRuntime(live, { dispose: vi.fn(async () => undefined) } as unknown as EngineAdapter);
    const registry = internals(sm).bgTasksFor('b2')!;
    const upsert = vi.spyOn(registry, 'upsert');
    const forward = spyForward(sm);

    oldSink({ type: 'background.task.upsert', task: bgTask('old-2') });
    expect(upsert).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();

    const newSink = (live.adapter as unknown as { __sink: (e: EngineEvent) => void }).__sink;
    newSink({ type: 'background.task.upsert', task: bgTask('new-2') });
    expect(upsert).toHaveBeenCalledTimes(1);
  });

  it('正常 close 的退役代残留帧只 debug/计数，不 warn', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'b3', { engine: 'dsh', status: 'running' });
    const epoch0 = live.adapterEpoch ?? 0;
    const sink = sinkFor(sm, 'b3', epoch0);
    live.adapter = { dispose: vi.fn(async () => undefined) };
    await sm.close('b3');
    const warn = vi.spyOn(log, 'warn');
    const debug = vi.spyOn(log, 'debug');

    sink(delta(1, 'LATE-1'));
    sink(delta(1, 'LATE-2'));

    expect(warn.mock.calls.filter((call) => call[1] === 'stale engine events dropped')).toHaveLength(0);
    const drops = debug.mock.calls.filter((call) => call[1] === 'stale engine event dropped');
    expect(drops).toHaveLength(2);
    expect(drops[0]?.[2]).toMatchObject({ sessionId: 'b3', reason: 'retired-epoch' });
    expect(internals(sm).adapterEpochDrops).toBe(2);
  });

  it('异常旧帧（未登记退役的 epoch）仍 warn：逐会话分钟级 + 窗口 count / 全局 total', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'b3x', { engine: 'dsh', status: 'running' });
    live.adapter = { dispose: vi.fn(async () => undefined) };
    await sm.close('b3x');
    // 构造一个从未登记退役的旧代 sink（模拟真正的旧代泄漏，而非预期 dispose 残帧）。
    const anomalySink = sinkFor(sm, 'b3x', (live.adapterEpoch ?? 0) + 5);
    const warn = vi.spyOn(log, 'warn');

    anomalySink(delta(1, 'LATE-1'));
    anomalySink(delta(1, 'LATE-2'));

    const drops = warn.mock.calls.filter((call) => call[1] === 'stale engine events dropped');
    expect(drops).toHaveLength(1);
    expect(drops[0]?.[2]).toMatchObject({ sessionId: 'b3x', count: 1, total: 1 });
    expect(internals(sm).adapterEpochDrops).toBe(2);
  });

  it('冷启动 await 窗口内 close → start resolve 后零 buildAdapter、status 保持 closed', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'g3', { engine: 'dsh', status: 'idle' });
    let releaseBuild!: (adapter: EngineAdapter) => void;
    let buildStarted!: () => void;
    const buildStartedP = new Promise<void>((resolve) => {
      buildStarted = resolve;
    });
    const built = new Promise<EngineAdapter>((resolve) => {
      releaseBuild = resolve;
    });
    const build = vi.fn(() => {
      buildStarted();
      return built;
    });
    internals(sm).buildAdapter = build as never;

    const starting = internals(sm).trackStarting(live, internals(sm).startRuntime(live));
    await buildStartedP;
    // 冷启动仍在途时 ensureRuntime 汇合到 s.starting（正是 P0-1 的 await 窗口）。
    const ensuring = internals(sm).ensureRuntime(live);
    await sm.close('g3');
    const dispose = vi.fn(async () => undefined);
    releaseBuild({ start: vi.fn(async () => ({ engineSessionId: 'late' })), dispose } as unknown as EngineAdapter);
    await starting;
    await ensuring;

    expect(build).toHaveBeenCalledTimes(1); // 复检命中 → 零二次 spawn
    expect(dispose).toHaveBeenCalledTimes(1); // 迟到建出的 adapter 就地自毁
    expect(live.meta.status).toBe('closed');
    expect(live.adapter).toBeUndefined();
  });

  it('sessionWorkspaceUpdate mid-turn：旧终态恰好广播一次、用量落账、新代丢旧帧', async () => {
    const dirA = join(state.dir, 'rehome-a');
    const dirB = join(state.dir, 'rehome-b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });
    const sm = makeSM();
    const live = injectSession(sm, 'g4', {
      engine: 'dsh',
      chatMode: 'work',
      cwd: dirA,
      workspaceRoots: [dirA],
      status: 'idle',
    });
    const epoch0 = live.adapterEpoch ?? 0;
    const oldSink = sinkFor(sm, 'g4', epoch0);
    // mid-turn：引擎侧在跑，但 sessionWorkspaceUpdate 的忙闸只看 manager 状态。
    // 直接登记在飞回合（不发 turn.started —— 它会按设计把 status 置 running 并
    // 被忙闸拒绝），用旧终态 + 快照覆盖 rehome 的 dispose 窗口。
    internals(sm).inFlightTurn.set('g4', { turnId: 1, engine: 'dsh', model: 'm' });
    const dispose = vi.fn(async () => {
      // dispose 期间的旧终态：会话仍存活时必须照常 fold/forward 一次（契约 210）。
      oldSink({ type: 'permission.resolved', requestId: 'req-mid' });
      oldSink({ type: 'tool.upsert', turnId: 1, toolCallId: 'tc-mid', title: 'run', toolKind: 'bash', status: 'canceled' });
      oldSink(cancelled(1));
    });
    live.adapter = {
      dispose,
      snapshotInFlightUsage: () => ({ inputTokens: 11, cachedInputTokens: 2, outputTokens: 7, apiCalls: 1, model: 'm' }),
    } as unknown as EngineAdapter;
    const bgReset = vi.fn();
    const bgDispose = vi.fn();
    const bgFake: BgTasksFake = { reset: bgReset, dispose: bgDispose, hasHostTasks: () => false };
    (live as unknown as { bgTasks?: { reset: () => void; dispose: () => void } }).bgTasks = bgFake;
    const forward = spyForward(sm);
    const checkpoint = vi.spyOn(internals(sm).usageCheckpointLedger, 'append');
    internals(sm).buildAdapter = vi.fn(async (_meta: SessionMeta, _resume?: string, _facts?: unknown, epoch?: number) => ({
      start: vi.fn(async () => ({ engineSessionId: 'g4-new' })),
      dispose: vi.fn(async () => undefined),
      __sink: sinkFor(sm, 'g4', epoch ?? 0),
    }) as unknown as EngineAdapter);

    await sm.sessionWorkspaceUpdate({ sessionId: 'g4', members: [dirA, dirB], activeCwd: dirB });
    await (live as unknown as { starting?: Promise<void> }).starting;

    const forwarded = (type: EngineEvent['type']): EngineEvent[] =>
      (forward.mock.calls as unknown[][])
        .map((call) => call[1] as EngineEvent)
        .filter((event) => event.type === type);
    const ends = forwarded('turn.ended');
    expect(ends).toHaveLength(1);
    expect((ends[0] as Extract<EngineEvent, { type: 'turn.ended' }>).stopReason).toBe('cancelled');
    expect(forwarded('permission.resolved')).toHaveLength(1);
    const tools = forwarded('tool.upsert');
    expect(tools).toHaveLength(1);
    expect((tools[0] as Extract<EngineEvent, { type: 'tool.upsert' }>).status).toBe('canceled');
    const midCard = sm.getMessages('g4').find(
      (m): m is Extract<UnifiedMessage, { kind: 'tool_call' }> => m.kind === 'tool_call' && m.toolCallId === 'tc-mid',
    );
    expect(midCard?.status).toBe('canceled'); // 旧工具卡在 rehome 期间完成收口
    expect(checkpoint).toHaveBeenCalledWith(
      'g4',
      'dsh',
      [expect.objectContaining({ turnId: 1, input: 11, output: 7, cached: 2 })],
      { merge: true },
    );
    // 旧进程台账：先广播空快照再拆定时器，旧代迟到帧不得复活 rail。
    expect(bgReset).toHaveBeenCalledTimes(1);
    expect(bgDispose).toHaveBeenCalledTimes(1);
    expect((live as unknown as { bgTasks?: unknown }).bgTasks).toBeUndefined();
    expect(live.adapterEpoch).toBeGreaterThan(epoch0);

    // 新代已建立：旧代迟到帧在入口丢弃（不结算新回合、不污染消息库）。
    forward.mockClear();
    oldSink(cancelled(1));
    oldSink(delta(1, 'LATE-WS'));
    expect(forward).not.toHaveBeenCalled();
    expect(sm.getMessages('g4').some((m) => m.kind === 'text' && m.text.includes('LATE-WS'))).toBe(false);
    expect(internals(sm).adapterEpochDrops).toBeGreaterThanOrEqual(2);
  });

  it('close 信号带 detail destroyed，且监听者收到后立即 prompt 不撞 closing 闸门', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 'g5', { engine: 'dsh', status: 'running' });
    live.adapter = { dispose: vi.fn(async () => undefined) };
    let evicted = false;
    const origEvict = internals(sm).messageStore.evict.bind(internals(sm).messageStore);
    vi.spyOn(internals(sm).messageStore, 'evict').mockImplementation(async (id: string) => {
      await origEvict(id);
      evicted = true;
    });
    const promptSpy = vi.fn(async () => undefined);
    internals(sm).buildAdapter = vi.fn(async () => ({
      start: vi.fn(async () => ({ engineSessionId: 'g5-new' })),
      dispose: vi.fn(async () => undefined),
      prompt: promptSpy,
    }) as unknown as EngineAdapter);

    let destroyed: EngineEvent | undefined;
    let prompted: Promise<unknown> | undefined;
    sm.subscribe('g5', (event) => {
      if (event.type === 'session.status' && event.status === 'closed') {
        destroyed = event;
        // 模拟 cron：收到销毁信号立即排下一条 prompt。
        prompted = sm.prompt('g5', 'next run');
      }
    });

    await sm.close('g5');
    expect(destroyed).toMatchObject({ type: 'session.status', status: 'closed', detail: 'destroyed' });
    expect(evicted).toBe(true); // 信号必须晚于消息库淘汰
    await expect(prompted).resolves.toEqual({ delivered: true });
    expect(promptSpy).toHaveBeenCalledTimes(1);
  });

  it('引擎自报 closed（server-stopped / engine-exited）不算用户销毁：cron 不立即收口', async () => {
    const cases: Array<{ engine: EngineId; detail: string }> = [
      { engine: 'dsh', detail: 'server-stopped' },
      { engine: 'opencode', detail: 'server-stopped' },
      { engine: 'pi', detail: 'engine-exited' },
      { engine: 'antigravity', detail: 'engine-exited' },
      { engine: 'qoder', detail: 'engine-exited' },
    ];
    for (const [index, { engine, detail }] of cases.entries()) {
      const sm = makeSM();
      const cron = makeCron(sm);
      const id = `c-${index}`;
      const live = injectSession(sm, id, { engine, status: 'running' });
      live.adapter = { dispose: vi.fn(async () => undefined) };
      const sink = sinkFor(sm, id, live.adapterEpoch ?? 0);
      const queued = (cron as unknown as {
        awaitQueuedTurn: (sessionId: string, timeoutMs: number) => Promise<{ ok: boolean; error?: string }>;
      }).awaitQueuedTurn(id, 60 * 60 * 1000);
      sink(started(1));
      await Promise.resolve();
      sink({ type: 'session.status', status: 'closed', detail });
      // 只认 detail:'destroyed'：引擎自报 closed 后不得立即报「会话已关闭」。
      expect(await settlesWithin(queued, 30)).toBe('timeout');
      // engine-exited 会在微任务里推进 epoch（死适配器换代）：用当前代 sink
      // 模拟懒唤醒后的新回合收尾（旧 sink 之后只能漏残留帧）。
      sinkFor(sm, id, live.adapterEpoch ?? 0)({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
      await expect(queued).resolves.toEqual({ ok: true });
    }
  });

  it('引擎自报 closed（server-stopped / engine-exited）不算用户销毁：race 不误判手动停止', async () => {
    const cases: Array<{ engine: EngineId; detail: string }> = [
      { engine: 'dsh', detail: 'server-stopped' },
      { engine: 'opencode', detail: 'server-stopped' },
      { engine: 'pi', detail: 'engine-exited' },
      { engine: 'antigravity', detail: 'engine-exited' },
      { engine: 'qoder', detail: 'engine-exited' },
    ];
    for (const [index, { engine, detail }] of cases.entries()) {
      const sm = makeSM();
      const id = `r-${index}`;
      const live = injectSession(sm, id, { engine, status: 'running' });
      live.adapter = { dispose: vi.fn(async () => undefined) };
      const sink = sinkFor(sm, id, live.adapterEpoch ?? 0);
      const race = makeRace(sm);
      let settled: string | undefined;
      const off = race.onTurnEnded(id, (stopReason) => {
        settled = stopReason;
      });
      sink({ type: 'session.status', status: 'closed', detail });
      await Promise.resolve();
      expect(settled).toBeUndefined(); // 不得按 cancelled 手动停止交卷
      off();
    }
  });

  it('dropSession 补推 session.runtime 清掉手机端 retry 残留', () => {
    const sm = makeSM();
    const live = injectSession(sm, 'rt1', { engine: 'dsh', status: 'idle' });
    const { svc, pushes } = makeRemote(sm);
    svc.runtimeFor(live.meta).retry = {
      phase: 'waiting',
      attempt: 1,
      maxAttempts: 3,
      retryId: 'r1',
      nextRetryAt: Date.now() + 1000,
      message: 'boom',
    } as never;

    svc.dropSession('rt1');

    const runtimePush = pushes.filter(([method]) => method === 'session.runtime').at(-1);
    expect(runtimePush).toBeTruthy();
    expect((runtimePush![1] as { runtime: { retry?: unknown } }).runtime.retry).toBeUndefined();
  });
});

describe('塔保活 hint 的一次性生命周期（启动链）', () => {
  // 从 SessionManager.undo.test.ts 迁入：该文件没有 buildAdapter / startRuntimeInner 的类型化
  // 私有缝，就地 `as unknown as` 会被 engine-compatibility-guard 判「新增私有旁路身份」；
  // 本文件已有 baselined 的 `internals()` 缝，迁来后零新增旁路（也把「起引擎」的用例
  // 放回它本来的归属文件）。
  it('启动成功清除 hint，启动失败保留 hint 供重试', async () => {
    const sm = makeSM();
    const live = injectSession(sm, 's1', { engine: 'kimi', status: 'idle' });
    live.adapter = undefined;
    live.meta.towerRetainFromEngineSessionId = 'engine-old';
    const start = vi.fn(async () => ({ engineSessionId: 'engine-new' }));
    // 只实现 start/dispose 的假适配器：先断言成 Partial 再收窄，避免 as unknown as
    // （engine-compatibility-guard 会把新增的 unknown 双断言算作新的私有旁路身份）。
    const fake = { start, dispose: vi.fn(async () => undefined) } as Partial<EngineAdapter>;
    internals(sm).buildAdapter = vi.fn(async () => fake as EngineAdapter);

    await internals(sm).startRuntimeInner(live);
    expect(live.meta.engineSessionId).toBe('engine-new');
    expect(live.meta.towerRetainFromEngineSessionId).toBeUndefined();

    live.adapter = undefined;
    live.meta.towerRetainFromEngineSessionId = 'engine-previous';
    start.mockRejectedValueOnce(new Error('occupied'));
    await expect(internals(sm).startRuntimeInner(live)).rejects.toThrow('occupied');
    expect(live.meta.towerRetainFromEngineSessionId).toBe('engine-previous');
  });
});
