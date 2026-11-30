import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, UnifiedMessage } from '@shared/types';
import type { SteerPolicy } from '@shared/steerPolicy';
import { diffMessages } from '@shared/messageOps';
import { foldMessages } from '@shared/messageFold';

import { CommandCausalityTracker } from './commandCausality';
import { SteerLifecycleCoordinator, type SteerLifecycleHost } from './steerLifecycleCoordinator';
import { TurnOrdering } from './turnOrdering';

vi.mock('../../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const hybrid: SteerPolicy = { ackMode: 'confirmable', turnTopology: 'hybrid', handoffTimeoutMs: 50 };
const inTurn: SteerPolicy = { ackMode: 'confirmable', turnTopology: 'in-turn' };
const boundary: SteerPolicy = { ackMode: 'boundary-emulated', turnTopology: 'in-turn' };

function makeCoordinator(policy: SteerPolicy = hybrid) {
  const events: EngineEvent[] = [];
  const observed: EngineEvent[] = [];
  const audits: Array<{ kind: string; detail: string }> = [];
  const handoffChanges: boolean[] = [];
  const cancelEvents: Array<{ messageId: string; reason: 'user' | 'engine' }> = [];
  let epoch = 0;
  let openTools = false;
  const host: SteerLifecycleHost = {
    hasSession: () => true,
    engineOf: () => 'kimi',
    forward: (_sessionId, event) => events.push(event),
    observeHostEvent: (_sessionId, event) => observed.push(event),
    recordAudit: (_engine, kind, detail) => audits.push({ kind, detail }),
    policyOf: () => policy,
    adapterEpoch: () => epoch,
    onHandoffChanged: (_sessionId, active) => handoffChanges.push(active),
    onSteerCancelled: (_sessionId, messageId, reason) => cancelEvents.push({ messageId, reason }),
    toolCallExists: () => false,
    hasOpenToolCards: () => openTools,
    hasStreamingTail: () => false,
    log: () => undefined,
    timeoutMs: 10_000,
  };
  const coordinator = new SteerLifecycleCoordinator(host);
  return {
    coordinator,
    events,
    observed,
    audits,
    handoffChanges,
    cancelEvents,
    setEpoch(value: number) { epoch = value; },
    setOpenTools(value: boolean) { openTools = value; },
  };
}

function echoes(events: readonly EngineEvent[]): Array<Extract<EngineEvent, { type: 'user.echo' }>> {
  return events.filter((event): event is Extract<EngineEvent, { type: 'user.echo' }> => event.type === 'user.echo');
}

function ended(turnId: number, stopReason = 'end_turn'): Extract<EngineEvent, { type: 'turn.ended' }> {
  return { type: 'turn.ended', turnId, stopReason, backgroundPending: false };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('SteerLifecycleCoordinator 竞态矩阵', () => {
  it('① 紧贴 turn.ended 前后：hybrid 正常结束交接，中止立即取消；边界同一中止口径', () => {
    const split = makeCoordinator(hybrid);
    split.coordinator.track('s', 'm', 'split');
    split.coordinator.beforeEngineEvent('s', ended(1));
    expect(split.coordinator.isAwaitingSplitTurnHandoff('s')).toBe(true);
    expect(echoes(split.events)).toHaveLength(0);
    split.coordinator.flush('s', 'm', 2);
    expect(echoes(split.events).map((event) => event.turnId)).toEqual([2]);

    const aborted = makeCoordinator(inTurn);
    aborted.coordinator.track('s', 'm', 'abort');
    aborted.coordinator.beforeEngineEvent('s', ended(1, 'cancelled'));
    expect(aborted.events.some((event) => event.type === 'steer.cancelled')).toBe(true);

    const edge = makeCoordinator(boundary);
    edge.coordinator.afterEngineEvent('s', ended(1));
    edge.coordinator.flushAcceptedBoundaryAfterTurnClose('s', { messageId: 'ok', text: 'ok' });
    edge.coordinator.afterEngineEvent('s', ended(1, 'error'));
    edge.coordinator.flushAcceptedBoundaryAfterTurnClose('s', { messageId: 'after-err', text: 'after-err' });
    expect(echoes(edge.events).map((event) => [event.messageId, event.turnId])).toEqual([
      ['ok', 0],
    ]);
    expect(edge.events.filter((event) => event.type === 'steer.cancelled')).toEqual([
      { type: 'steer.cancelled', messageId: 'after-err', reason: 'engine' },
    ]);
    expect(edge.coordinator.dispatchOwnersFor('s', 0).map((owner) => owner.messageId)).toEqual(['ok']);

    const queuedCancel = makeCoordinator(boundary);
    queuedCancel.coordinator.queueBoundarySteer('s', { messageId: 'qc', text: 'qc', activeTurnId: 1 });
    const abortEnd: Extract<EngineEvent, { type: 'turn.ended' }> = {
      type: 'turn.ended',
      turnId: 1,
      stopReason: 'cancelled',
      userStopped: true,
      backgroundPending: false,
    };
    queuedCancel.coordinator.beforeEngineEvent('s', abortEnd);
    queuedCancel.coordinator.afterEngineEvent('s', abortEnd);
    expect(echoes(queuedCancel.events)).toEqual([]);
    expect(queuedCancel.events.filter((event) => event.type === 'steer.cancelled')).toEqual([
      { type: 'steer.cancelled', messageId: 'qc', reason: 'engine' },
    ]);
    expect(queuedCancel.coordinator.dispatchOwnersFor('s', 0)).toEqual([]);
    expect(queuedCancel.coordinator.hasPending('s')).toBe(false);
  });

  it('② 多条边界 steer 全部认领 Turn 2，零 turnId:0 滞留', () => {
    const h = makeCoordinator(boundary);
    h.coordinator.queueBoundarySteer('s', { messageId: 'a', text: 'A', activeTurnId: 1 });
    h.coordinator.queueBoundarySteer('s', { messageId: 'b', text: 'B', activeTurnId: 1 });
    h.coordinator.afterEngineEvent('s', ended(1));
    expect(h.coordinator.dispatchOwnersFor('s', 0).map((owner) => owner.messageId)).toEqual(['a', 'b']);

    let messages: UnifiedMessage[] = echoes(h.events).map((event, index) => ({
      kind: 'user',
      id: event.messageId ?? `missing-${index}`,
      turnId: event.turnId,
      text: event.text,
      createdAt: index + 1,
    }));
    messages = foldMessages(messages, { type: 'turn.started', turnId: 2 }, {
      dispatchOwnerIds: h.coordinator.dispatchOwnersFor('s', 0).map((owner) => owner.messageId),
    });
    const ownership = h.coordinator.completeTurnStart('s', { type: 'turn.started', turnId: 2 }, diffMessages([], messages), false);
    expect(ownership.matchedMessageIds).toEqual(['a', 'b']);
    expect(messages.map((message) => message.turnId)).toEqual([2, 2]);
    expect(h.coordinator.dispatchOwnersFor('s', 0)).toEqual([]);
  });

  it('②b 自起/后台回合不得抢占边界 steer 的 dispatchOwner', () => {
    const h = makeCoordinator(boundary);
    h.coordinator.setDispatchOwner('s', { messageId: 'm', origin: 'steer', epoch: 0 });
    const ownership = h.coordinator.completeTurnStart('s', { type: 'turn.started', turnId: 2, origin: 'background' }, [], false);
    expect(ownership.source).toBe('self-resumed');
    expect(ownership.matchedMessageIds).toBeUndefined();
    expect(h.coordinator.dispatchOwnersFor('s', 0).map((owner) => owner.messageId)).toEqual(['m']);
  });

  it('③ 有工具终态后新输出时同回合回显，无新输出时严格落在 turn_end 后', () => {
    const h = makeCoordinator(boundary);
    h.coordinator.queueBoundarySteer('s', { messageId: 'in', text: 'in', activeTurnId: 1, boundaryReady: true });
    h.coordinator.beforeEngineEvent('s', { type: 'text.delta', turnId: 1, text: 'next' });
    expect(echoes(h.events)[0]?.turnId).toBe(1);

    h.coordinator.queueBoundarySteer('s', { messageId: 'after', text: 'after', activeTurnId: 1 });
    h.coordinator.afterEngineEvent('s', ended(1));
    expect(echoes(h.events)[1]?.turnId).toBe(0);
  });

  it('④ 前台工具未终态会扣住边界，后台卡豁免口径下可在新输出前回显', () => {
    const h = makeCoordinator(boundary);
    h.setOpenTools(true);
    h.coordinator.queueBoundarySteer('s', { messageId: 'held', text: 'held', activeTurnId: 1, boundaryReady: true });
    h.coordinator.beforeEngineEvent('s', { type: 'text.delta', turnId: 1, text: 'next' });
    expect(echoes(h.events)).toHaveLength(0);
    h.setOpenTools(false);
    h.coordinator.beforeEngineEvent('s', { type: 'text.delta', turnId: 1, text: 'next' });
    expect(echoes(h.events)).toHaveLength(1);
  });

  it('⑤ split-handoff 正常确认与超时都释放；未绑因果命令只在实际回合结清', () => {
    const h = makeCoordinator(hybrid);
    h.coordinator.track('s', 'm', 'm');
    h.coordinator.beforeEngineEvent('s', ended(1));
    expect(h.handoffChanges).toContain(true);
    vi.advanceTimersByTime(51);
    expect(h.coordinator.isAwaitingSplitTurnHandoff('s')).toBe(false);
    expect(h.handoffChanges.at(-1)).toBe(false);
    expect(h.audits.some((entry) => entry.detail === 'split-handoff-timeout')).toBe(true);
    expect(h.cancelEvents).toEqual([{ messageId: 'm', reason: 'engine' }]);
    expect(echoes(h.events)).toHaveLength(0);

    let defer = true;
    const commands = new CommandCausalityTracker(() => 1, () => 'id', () => defer);
    commands.registerDispatch('primary', 's', 'user');
    commands.bindTurnStarted('s', 0, 1, 'primary');
    commands.attachSteeredCommand('steered', 's', 0);
    expect(commands.settleByTurn('s', 0, 1, { ok: true, reason: 'completed' }).settledCommandIds).toEqual(['primary']);
    expect(commands.entryOf('steered')?.status).toBe('steered');
    commands.bindTurnStarted('s', 0, 2);
    defer = false;
    expect(commands.settleByTurn('s', 0, 2, { ok: true, reason: 'completed' }).settledCommandIds).toContain('steered');
  });

  it('⑥ 重复/迟到真实确认至多一次回显；用户取消不清除契约504所需的同代迟到缓冲', () => {
    const h = makeCoordinator(inTurn);
    h.coordinator.track('s', 'm', 'm');
    h.coordinator.beforeEngineEvent('s', ended(1));
    h.coordinator.flush('s', 'm', 2);
    h.coordinator.flush('s', 'm', 2);
    expect(echoes(h.events)).toHaveLength(1);
    expect(h.observed.filter((event) => event.type === 'user.echo')).toHaveLength(1);
  });

  it('⑦ adapterEpoch 切换隔离旧代交接、迟到确认和回显去重', () => {
    const h = makeCoordinator(hybrid);
    h.coordinator.track('s', 'm', 'm');
    h.coordinator.beforeEngineEvent('s', ended(1));
    h.setEpoch(1);
    h.coordinator.bumpEpoch('s');
    h.coordinator.flush('s', 'm', 2);
    expect(echoes(h.events)).toHaveLength(0);
    expect(h.coordinator.isAwaitingSplitTurnHandoff('s')).toBe(false);
  });

  it('TurnOrdering.dropRetiredEvent 放行契约504同代迟到确认，且 flush(turnId=0) 升格下一回合 owner', () => {
    const h = makeCoordinator(inTurn);
    const ordering = new TurnOrdering({
      turnOpen: () => false,
      activeTurnId: () => 1,
      adapterEpoch: () => 0,
      toolCallExists: () => false,
      hasOpenToolCards: () => false,
      onCancelQuiescenceTimeout: () => undefined,
      log: () => undefined,
    }, h.coordinator);
    h.coordinator.track('s', 'm-late', 'late-text');
    h.coordinator.beforeEngineEvent('s', ended(1, 'cancelled'));
    ordering.retireTurn('s', 1);

    expect(h.coordinator.hasLateConfirmCandidate('s', 'm-late')).toBe(true);
    expect(ordering.dropRetiredEvent('s', { type: 'steer.confirmed', messageId: 'm-late', turnId: 1 })).toBeUndefined();
    expect(ordering.dropRetiredEvent('s', { type: 'steer.confirmed', messageId: 'm-other', turnId: 1 })?.action).toBe('drop');

    h.coordinator.track('s', 'm-between', 'between-turns');
    h.coordinator.flush('s', 'm-between', 0);
    expect(h.coordinator.dispatchOwnersFor('s', 0).map((owner) => owner.messageId)).toEqual(['m-between']);
    const echo = echoes(h.events).find((event) => event.messageId === 'm-between');
    expect(echo?.turnId).toBe(0);
    const foldAfterTurn2Start = foldMessages(
      [
        { id: 'u1', kind: 'user', turnId: 1, text: 'one', createdAt: 1 },
        { id: 'e1', kind: 'turn_end', turnId: 1, stopReason: 'end_turn', createdAt: 2 },
        { id: 'm-between', kind: 'user', turnId: 0, text: 'between-turns', createdAt: 3 },
      ],
      { type: 'turn.started', turnId: 2 },
      {
        engine: 'claude',
        now: () => 4,
        uuid: () => 'u',
        dispatchOwnerIds: h.coordinator.dispatchOwnersFor('s', 0).map((owner) => owner.messageId),
      },
    );
    const claim = h.coordinator.completeTurnStart('s', { type: 'turn.started', turnId: 2 }, diffMessages([], foldAfterTurn2Start), false);
    expect(claim.source).toBe('dispatch-owner');
    expect(claim.matchedMessageIds).toContain('m-between');
  });

  it('⑧ turn.ended + 边界 echo 折叠后的 JSON 重水合顺序与实时一致', () => {
    const h = makeCoordinator(boundary);
    h.coordinator.queueBoundarySteer('s', { messageId: 'm', text: 'M', activeTurnId: 1 });
    let messages: UnifiedMessage[] = [{
      kind: 'text', id: 'a', turnId: 1, text: 'A', streaming: false, createdAt: 1,
    }];
    messages = foldMessages(messages, ended(1), { engine: 'omp', now: () => 2, uuid: () => 'end-1' });
    h.coordinator.afterEngineEvent('s', ended(1));
    for (const event of echoes(h.events)) messages = foldMessages(messages, event, { engine: 'omp', now: () => 3, uuid: () => 'user-1' });
    const rehydrated = JSON.parse(JSON.stringify(messages)) as UnifiedMessage[];
    expect(rehydrated).toEqual(messages);
    expect(rehydrated.map((message) => [message.kind, message.turnId])).toEqual([
      ['text', 1],
      ['turn_end', 1],
      ['user', 0],
    ]);
  });

  it('⑨ flush(0)/边界回显透传 commandId，并在并发后台回合收尾下保持 nextTurnClaimPending', () => {
    const h = makeCoordinator(hybrid);
    h.coordinator.track('s', 'm-cross', 'cross', undefined, undefined, undefined, 'cmd-cross');
    h.coordinator.flush('s', 'm-cross', 0);
    expect(h.coordinator.dispatchOwnersFor('s', 0)).toEqual([
      expect.objectContaining({ messageId: 'm-cross', commandId: 'cmd-cross' }),
    ]);
    expect(h.coordinator.hasPendingNextTurnClaim('s', 1, 'cmd-cross', 'completed')).toBe(true);

    // 首条 owner 无 commandId、次条有 commandId 时，completeTurnStart 仍能返回 cmd-cross
    h.coordinator.setDispatchOwner('s', { messageId: 'm-no-cmd', origin: 'steer', epoch: 0 });
    const h2 = makeCoordinator(boundary);
    h2.coordinator.queueBoundarySteer('s', { messageId: 'm-b', text: 'B', activeTurnId: 1, commandId: 'cmd-b' });
    expect(h2.coordinator.hasPendingNextTurnClaim('s', 1, 'cmd-b', 'completed')).toBe(true);
    expect(h2.coordinator.hasPendingNextTurnClaim('s', 1, 'cmd-b', 'cancelled')).toBe(false);
    h2.coordinator.afterEngineEvent('s', ended(1));
    expect(h2.coordinator.dispatchOwnersFor('s', 0)).toEqual([
      expect.objectContaining({ messageId: 'm-b', commandId: 'cmd-b' }),
    ]);
    expect(h2.coordinator.hasPendingNextTurnClaim('s', 99, 'cmd-b', 'completed')).toBe(true);

    // 多条 owner 中前一条无 commandId 时，仍提取后续 owner 的 commandId
    const h3 = makeCoordinator(hybrid);
    h3.coordinator.setDispatchOwner('s', { messageId: 'm-plain', origin: 'steer', epoch: 0 });
    h3.coordinator.setDispatchOwner('s', { messageId: 'm-with-cmd', origin: 'steer', epoch: 0, commandId: 'cmd-2' });
    const claim = h3.coordinator.completeTurnStart('s', { type: 'turn.started', turnId: 2, origin: 'user' }, [], false);
    expect(claim.commandId).toBe('cmd-2');
  });
});
