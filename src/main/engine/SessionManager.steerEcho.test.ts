/**
 * SteerEchoTracker 接线回归（Phase 1 抽取新增）。
 *
 * SessionManager.messageStore.test.ts 只手工 fire user.echo 的折叠落库、
 * ClaudeAdapter.steer.test.ts 只覆盖适配器侧时间线 —— 二者都不经过
 * `track → steer.confirmed → flush` 与超时审计、回合末取消的生产路径。
 * 本文件钉住这些路径，以及 close / 会话已删两条清理路径确实走 SteerEchoTracker：
 *  - steer.confirmed：恰好一条 user.echo，compatAudit.record 零调用；
 *  - 60s 超时：只写一次 steer-unconfirmed 审计；turn.ended 前取消未确认项；
 *  - close：清定时器后推进时钟不回显不审计；
 *  - 会话已删：到点只清登记，不回显不审计。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, EngineId, SessionMeta } from '@shared/types';

import { compatAudit } from './compatAudit';
import { SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const sm of managers.splice(0)) {
    await sm.flushMessageWrites().catch(() => undefined);
    await sm.disposeAll().catch(() => undefined);
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});
beforeEach(() => {
  vi.useFakeTimers();
  state.dir = mkdtempSync(join(tmpdir(), 'sm-steer-echo-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir);
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return makeTestSessionMeta(id, engine, { cwd: '', chatMode: 'chat', modelId: 'deepseek-chat' });
}

/** 注入 claude 会话：steerConfirmable + steer 成功（cwd='' 跳过 markPrompt）。 */
function injectConfirmableSession(sm: SessionManager, id: string): void {
  const adapter = makeFakeEngineAdapter({
    steer: vi.fn(async () => true),
    steerConfirmable: true,
    dispose: async () => undefined,
  });
  sessionManagerSeam(sm).sessions.set(id, createTestLiveSession(metaOf(id, 'claude'), { adapter }));
}

/** 捕获 forward 的下发事件（tracker 的 host.forward 是晚绑定，替换即生效）。 */
function captureForward(sm: SessionManager): Array<{ sessionId: string; event: EngineEvent }> {
  const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
  Reflect.set(sm, 'forward', (sessionId: string, event: EngineEvent) => {
    forwarded.push({ sessionId, event });
  });
  return forwarded;
}

describe('SessionManager SteerEchoTracker 接线', () => {
  it('steer.confirmed：恰好一条 user.echo，compatAudit.record 零调用', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    expect(forwarded).toHaveLength(0); // 确认前不得提前回显

    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'steer.confirmed', messageId: 'm1', turnId: 1 });

    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]).toEqual({
      sessionId: 's1',
      event: { type: 'user.echo', turnId: 1, text: 'hi', attachments: undefined, messageId: 'm1' },
    });
    expect(record).not.toHaveBeenCalled();
  });

  it('60s 超时：只审计未确认，不写假 user.echo；turn.ended 前先清账', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(60_100);
    expect(forwarded).toHaveLength(0);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith('claude', 'steer-unconfirmed', 'steer', expect.stringContaining('60s'));
    expect(sessionManagerSeam(sm).steerEcho.hasPending('s1')).toBe(true);

    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'cancelled' });
    expect(forwarded.map((x) => x.event)).toEqual([
      { type: 'steer.cancelled', messageId: 'm1', reason: 'engine' },
      expect.objectContaining({ type: 'turn.ended', turnId: 1 }),
    ]);
    expect(forwarded.some((x) => x.event.type === 'user.echo')).toBe(false);
    expect(sessionManagerSeam(sm).steerEcho.hasPending('s1')).toBe(false);
  });

  it('steer.cancelled：清待回显登记，60s 后不再补 user.echo 或误报已送达', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'steer.cancelled', messageId: 'm1', reason: 'engine' });

    expect(forwarded).toEqual([
      { sessionId: 's1', event: { type: 'steer.cancelled', messageId: 'm1', reason: 'engine' } },
    ]);
    await vi.advanceTimersByTimeAsync(60_100);
    expect(forwarded).toHaveLength(1);
    expect(record).not.toHaveBeenCalled();
    expect(sessionManagerSeam(sm).steerEcho.hasPending('s1')).toBe(false);
  });

  it('pi 降级路径：受理后登记边界挂起，不立即回显也不伪造确认', async () => {
    const sm = makeSM();
    sessionManagerSeam(sm).sessions.set(
      's-pi',
      createTestLiveSession(metaOf('s-pi', 'pi'), {
        adapter: makeFakeEngineAdapter({ steer: vi.fn(async () => true), dispose: async () => undefined }),
      }),
    );
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s-pi', 'hi', undefined, 'm-pi')).resolves.toBe(true);
    expect(forwarded).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_100);
    expect(forwarded).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();
  });

  it('close 结算待确认 steer 并清定时器：只发一次 steer.cancelled，再推进 60s 不回显不审计', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    await sm.close('s1');
    await vi.advanceTimersByTimeAsync(60_100);

    expect(forwarded.filter((e) => e.event.type === 'user.echo')).toHaveLength(0);
    expect(forwarded.filter((e) => e.event.type === 'steer.cancelled').map((e) => e.event)).toEqual([
      { type: 'steer.cancelled', messageId: 'm1', reason: 'engine' },
    ]);
    expect(record).not.toHaveBeenCalled();
  });

  it('会话已删除：到点只清登记，不回显不审计', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    const forwarded = captureForward(sm);
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);

    await expect(sm.steer('s1', 'hi', undefined, 'm1')).resolves.toBe(true);
    sessionManagerSeam(sm).sessions.delete('s1');
    await vi.advanceTimersByTimeAsync(60_100);

    expect(forwarded).toHaveLength(0);
    expect(record).not.toHaveBeenCalled();
    expect(sessionManagerSeam(sm).steerEcho.hasPending('s1')).toBe(false);
  });

  it('steer 同步发出 steer.confirmed 时预先登记台账，零 unregistered 且不被后续 settled->pending 覆写', async () => {
    const sm = makeSM();
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    let steerSyncFire: (() => void) | undefined;
    const adapter = makeFakeEngineAdapter({
      steerConfirmable: true,
      steer: vi.fn(async () => {
        steerSyncFire?.();
        return true;
      }),
      dispose: async () => undefined,
    });
    sessionManagerSeam(sm).sessions.set('s1', createTestLiveSession(metaOf('s1', 'claude'), { adapter }));
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.started', turnId: 1 });
    steerSyncFire = () => {
      sessionManagerSeam(sm).onEngineEvent('s1', { type: 'steer.confirmed', messageId: 'm-sync', turnId: 1 });
    };

    await expect(sm.steer('s1', 'sync', undefined, 'm-sync')).resolves.toBe(true);
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.close('s1');

    const auditCalls = record.mock.calls.filter((call) => String(call[2] ?? '').includes('steer.'));
    expect(auditCalls).toEqual([]);
  });

  it('cancelSteer 适配器仅返回 cancelled 而未发事件时，走 emitFallbackSteerCancelled 补全不变量观察与队列通知', async () => {
    const sm = makeSM();
    const record = vi.spyOn(compatAudit, 'record').mockImplementation(() => undefined);
    const adapter = makeFakeEngineAdapter({
      steerConfirmable: true,
      steer: vi.fn(async () => true),
      cancelSteer: vi.fn(async () => 'cancelled' as const),
      dispose: async () => undefined,
    });
    sessionManagerSeam(sm).sessions.set('s1', createTestLiveSession(metaOf('s1', 'claude'), { adapter }));
    const forwarded = captureForward(sm);
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.started', turnId: 1 });

    await expect(sm.steer('s1', 'withdraw', undefined, 'm-cancel')).resolves.toBe(true);
    await expect(sm.cancelSteer('s1', 'm-cancel')).resolves.toBe('cancelled');
    expect(forwarded.some((x) => x.event.type === 'steer.cancelled' && x.event.messageId === 'm-cancel')).toBe(true);

    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    await sm.close('s1');
    const unsettledCalls = record.mock.calls.filter((call) => String(call[2] ?? '').includes('steer.unsettled'));
    expect(unsettledCalls).toEqual([]);
  });

  it('经 SessionManager → sessionEventHandlers 确认 steer：先绑 commandCausality(turnId=2) 再 flush 回显，不在先收尾的 turn=1 误结算', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    // 预设会话 busy（turn 1 后台运行，turn 2 前台引导目标运行中），确保 outboxSteer 走真实 steer 分支
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.started', turnId: 1, origin: 'background' });
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.started', turnId: 2, origin: 'user' });

    const settlements: Array<{ turnId?: number; reason: string }> = [];
    sm.onCommandSettled('cmd-steer-full', (s) => settlements.push({ turnId: s.turnId, reason: s.reason }));

    const enq = sm.outboxEnqueue({ sessionId: 's1', text: 'full chain steer', commandId: 'cmd-steer-full' });
    const itemId = enq.enqueued!.id;
    const steerRes = await sm.outboxSteer('s1', itemId);
    expect(steerRes.outcome).toBe('steered');

    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'steer.confirmed', messageId: itemId, turnId: 2 });
    expect(sm.outboxList('s1')).toEqual([]);

    // 先收尾后台回合 1：cmd-steer-full 已被 steer.confirmed 绑定到 turn 2，绝不提前在 turn 1 误结算
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'background' });
    expect(settlements).toEqual([]);

    // 前台回合 2 收尾：准确随 turn 2 完成结算
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    expect(settlements).toEqual([expect.objectContaining({ turnId: 2, reason: 'completed' })]);
  });

  it('跨回合 steer.confirmed(turnId=0)：并发后台 turn=1 先收尾不误结算、不抢占；turn=2 命中 commandIdForTurn 并随 turn=2 结算', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's1');
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.started', turnId: 1, origin: 'background' });

    const settlements: Array<{ turnId?: number; reason: string }> = [];
    sm.onCommandSettled('cmd-cross-0', (s) => settlements.push({ turnId: s.turnId, reason: s.reason }));

    const enq = sm.outboxEnqueue({ sessionId: 's1', text: 'cross turn steer', commandId: 'cmd-cross-0' });
    const itemId = enq.enqueued!.id;
    const steerRes = await sm.outboxSteer('s1', itemId);
    expect(steerRes.outcome).toBe('steered');

    // 回合间确认（turnId=0 哨兵）：消费 outbox，交接期 DispatchOwner 携带 commandId
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'steer.confirmed', messageId: itemId, turnId: 0 });
    expect(sm.outboxList('s1')).toEqual([]);

    // 并发后台回合 1 在 turn.started(2) 前先结束 -> 绝不误结算 cmd-cross-0
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.ended', turnId: 1, stopReason: 'background' });
    expect(settlements).toEqual([]);

    // 非用户自发回合（compaction）在 owner 待认领期间启动/结束 -> 绝不抢占 cmd-cross-0
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.started', turnId: 2, origin: 'compaction' });
    expect(sm.commandIdForTurn('s1', 2, 0)).toBeUndefined();
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    expect(settlements).toEqual([]);

    // 真实用户回合 3 启动：准确绑定 cmd-cross-0 到 turn=3，消息 turnId 晋升为 3
    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.started', turnId: 3, origin: 'user' });
    expect(sm.commandIdForTurn('s1', 3, 0)).toBe('cmd-cross-0');
    expect(sm.getMessages('s1').find((m) => m.id === itemId)?.turnId).toBe(3);

    sessionManagerSeam(sm).onEngineEvent('s1', { type: 'turn.ended', turnId: 3, stopReason: 'end_turn' });
    expect(settlements).toEqual([expect.objectContaining({ turnId: 3, reason: 'completed' })]);
    expect(sm.commandIdForTurn('s1', 3, 0)).toBe('cmd-cross-0');
  });

  it('boundary-emulated（omp）回合末后回显与 flushAcceptedBoundaryAfterTurnClose 竞态：绑定下一回合 commandIdForTurn 且并发后台不误结算', async () => {
    const sm = makeSM();
    sessionManagerSeam(sm).sessions.set(
      's-omp',
      createTestLiveSession(metaOf('s-omp', 'omp'), {
        adapter: makeFakeEngineAdapter({ steer: vi.fn(async () => true), dispose: async () => undefined }),
      }),
    );
    sessionManagerSeam(sm).onEngineEvent('s-omp', { type: 'turn.started', turnId: 1, origin: 'user' });

    const settlements: Array<{ turnId?: number; reason: string }> = [];
    sm.onCommandSettled('cmd-omp-edge', (s) => settlements.push({ turnId: s.turnId, reason: s.reason }));

    const enq = sm.outboxEnqueue({ sessionId: 's-omp', text: 'omp boundary steer', commandId: 'cmd-omp-edge' });
    const itemId = enq.enqueued!.id;
    const steerRes = await sm.outboxSteer('s-omp', itemId);
    expect(steerRes.outcome).toBe('steered');

    // turn 1 无新输出结束 -> user.echo(0) 落到 turn_end(1) 后，绝不提前结算 cmd-omp-edge
    sessionManagerSeam(sm).onEngineEvent('s-omp', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    expect(sm.outboxList('s-omp')).toEqual([]);
    expect(settlements).toEqual([]);

    // 并发后台回合 2 起落 -> 绝不抢占/误结算
    sessionManagerSeam(sm).onEngineEvent('s-omp', { type: 'turn.started', turnId: 2, origin: 'background' });
    expect(sm.commandIdForTurn('s-omp', 2, 0)).toBeUndefined();
    sessionManagerSeam(sm).onEngineEvent('s-omp', { type: 'turn.ended', turnId: 2, stopReason: 'background' });
    expect(settlements).toEqual([]);

    // 回合 3 启动 -> 准确认领并随 turn=3 结算
    sessionManagerSeam(sm).onEngineEvent('s-omp', { type: 'turn.started', turnId: 3, origin: 'user' });
    expect(sm.commandIdForTurn('s-omp', 3, 0)).toBe('cmd-omp-edge');
    expect(sm.getMessages('s-omp').find((m) => m.id === itemId)?.turnId).toBe(3);
    sessionManagerSeam(sm).onEngineEvent('s-omp', { type: 'turn.ended', turnId: 3, stopReason: 'end_turn' });
    expect(settlements).toEqual([expect.objectContaining({ turnId: 3, reason: 'completed' })]);

    // 边界贴尾竞态（flushAcceptedBoundaryAfterTurnClose）：await steer 期间 turn 1 收尾
    sessionManagerSeam(sm).sessions.set(
      's-omp-race',
      createTestLiveSession(metaOf('s-omp-race', 'omp'), {
        adapter: makeFakeEngineAdapter({
          steer: vi.fn(async () => {
            sessionManagerSeam(sm).onEngineEvent('s-omp-race', { type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
            return true;
          }),
          dispose: async () => undefined,
        }),
      }),
    );
    sessionManagerSeam(sm).onEngineEvent('s-omp-race', { type: 'turn.started', turnId: 1, origin: 'user' });
    const raceSettlements: Array<{ turnId?: number; reason: string }> = [];
    sm.onCommandSettled('cmd-omp-race', (s) => raceSettlements.push({ turnId: s.turnId, reason: s.reason }));
    const raceEnq = sm.outboxEnqueue({ sessionId: 's-omp-race', text: 'race steer', commandId: 'cmd-omp-race' });
    await expect(sm.outboxSteer('s-omp-race', raceEnq.enqueued!.id)).resolves.toMatchObject({ outcome: 'steered' });
    expect(raceSettlements).toEqual([]);
    sessionManagerSeam(sm).onEngineEvent('s-omp-race', { type: 'turn.started', turnId: 2, origin: 'user' });
    expect(sm.commandIdForTurn('s-omp-race', 2, 0)).toBe('cmd-omp-race');
    sessionManagerSeam(sm).onEngineEvent('s-omp-race', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    expect(raceSettlements).toEqual([expect.objectContaining({ turnId: 2, reason: 'completed' })]);

    // boundary-emulated 中止结束 -> 在 turn.ended 前取消未回显 steer：原位留队、不发假 user.echo、command 退回 queued 不提前结算
    sessionManagerSeam(sm).sessions.set(
      's-omp-abort',
      createTestLiveSession(metaOf('s-omp-abort', 'omp'), {
        adapter: makeFakeEngineAdapter({ steer: vi.fn(async () => true), dispose: async () => undefined }),
      }),
    );
    const abortForwarded = captureForward(sm);
    sessionManagerSeam(sm).onEngineEvent('s-omp-abort', { type: 'turn.started', turnId: 1, origin: 'user' });
    const abortSettlements: Array<{ turnId?: number; reason: string }> = [];
    sm.onCommandSettled('cmd-omp-abort', (s) => abortSettlements.push({ turnId: s.turnId, reason: s.reason }));
    const abortEnq = sm.outboxEnqueue({ sessionId: 's-omp-abort', text: 'abort steer', commandId: 'cmd-omp-abort' });
    const abortItemId = abortEnq.enqueued!.id;
    await expect(sm.outboxSteer('s-omp-abort', abortItemId)).resolves.toMatchObject({ outcome: 'steered' });
    sessionManagerSeam(sm).onEngineEvent('s-omp-abort', {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'cancelled',
      userStopped: true,
    });
    expect(abortSettlements).toEqual([]);
    expect(sm.commandCausality.entryOf('cmd-omp-abort')?.status).toBe('queued');
    expect(sm.outboxList('s-omp-abort')).toEqual([
      expect.objectContaining({ id: abortItemId, text: 'abort steer' }),
    ]);
    expect(sm.outboxList('s-omp-abort')[0]?.steering).toBeFalsy();
    expect(
      abortForwarded.filter(
        (e) => e.event.type === 'user.echo' && e.event.messageId === abortItemId,
      ),
    ).toEqual([]);
    expect(
      abortForwarded
        .filter((e) => e.event.type === 'steer.cancelled' && e.event.messageId === abortItemId)
        .map((e) => e.event),
    ).toEqual([
      { type: 'steer.cancelled', messageId: abortItemId, reason: 'engine' },
    ]);
  });

  it('在途 dispatched 命令不得被先到的 background turn.started 抢先绑定并随后台回合提前结算', async () => {
    const sm = makeSM();
    injectConfirmableSession(sm, 's-bg-guard');
    const settlements: Array<{ turnId?: number; reason: string }> = [];
    sm.onCommandSettled('cmd-user-next', (s) => settlements.push({ turnId: s.turnId, reason: s.reason }));
    sm.commandCausality.registerDispatch('cmd-user-next', 's-bg-guard', 'user');

    sessionManagerSeam(sm).onEngineEvent('s-bg-guard', { type: 'turn.started', turnId: 1, origin: 'background' });
    expect(sm.commandIdForTurn('s-bg-guard', 1, 0)).toBeUndefined();
    sessionManagerSeam(sm).onEngineEvent('s-bg-guard', { type: 'turn.ended', turnId: 1, stopReason: 'background' });
    expect(settlements).toEqual([]);

    sessionManagerSeam(sm).onEngineEvent('s-bg-guard', { type: 'turn.started', turnId: 2, origin: 'user' });
    expect(sm.commandIdForTurn('s-bg-guard', 2, 0)).toBe('cmd-user-next');
    sessionManagerSeam(sm).onEngineEvent('s-bg-guard', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
    expect(settlements).toEqual([expect.objectContaining({ turnId: 2, reason: 'completed' })]);

    // 经真实 sm.prompt() + preparePrompt 期间插入的 background 回合：同样不抢占且准确绑定到用户回合
    const promptSettlements: Array<{ turnId?: number; reason: string }> = [];
    sm.onCommandSettled('cmd-prompt-bg', (s) => promptSettlements.push({ turnId: s.turnId, reason: s.reason }));
    const prepAdapter = makeFakeEngineAdapter({
      preparePrompt: vi.fn(async () => {
        sessionManagerSeam(sm).onEngineEvent('s-bg-prompt', { type: 'turn.started', turnId: 1, origin: 'background' });
        sessionManagerSeam(sm).onEngineEvent('s-bg-prompt', { type: 'turn.ended', turnId: 1, stopReason: 'background' });
      }),
      prompt: vi.fn(async () => {
        sessionManagerSeam(sm).onEngineEvent('s-bg-prompt', { type: 'turn.started', turnId: 2, origin: 'user' });
        sessionManagerSeam(sm).onEngineEvent('s-bg-prompt', { type: 'turn.ended', turnId: 2, stopReason: 'end_turn' });
      }),
      dispose: async () => undefined,
    });
    sessionManagerSeam(sm).sessions.set('s-bg-prompt', createTestLiveSession(metaOf('s-bg-prompt', 'claude'), { adapter: prepAdapter }));
    await expect(
      sm.prompt('s-bg-prompt', 'real prompt', undefined, undefined, 'u-bg-prompt', 'user', undefined, 'dispatch', false, 'cmd-prompt-bg'),
    ).resolves.toMatchObject({ delivered: true });
    expect(sm.commandIdForTurn('s-bg-prompt', 1, 0)).toBeUndefined();
    expect(sm.commandIdForTurn('s-bg-prompt', 2, 0)).toBe('cmd-prompt-bg');
    expect(promptSettlements).toEqual([expect.objectContaining({ turnId: 2, reason: 'completed' })]);
  });
});
