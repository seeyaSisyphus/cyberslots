import { describe, expect, it } from 'vitest';
import type { CanonicalFrame } from './types';
import {
  SteerKernelController,
  type SteerKernelClock,
  type SteerKernelControllerOptions,
} from './steerKernel';
import {
  DEFAULT_STEER_KERNEL_PROFILE,
  createAuthoritativeKernelModes,
  defineProtocolProfile,
  type SteerKernelProfile,
} from './protocolProfile';
import { EngineSessionPipeline } from './engineSessionPipeline';

/**
 * K8 表驱动回归：确认严格幂等、撤回竞态、迟到确认、epoch 隔离与回合拓扑。
 *
 * 时间一律用可推进的手工时钟（不依赖 vi.useFakeTimers），每个用例都能精确
 * 卡在 ±1ms 边界上；所有断言只看 K8 发出的 IR 帧与台账视图。
 */

class ManualClock implements SteerKernelClock {
  private current = 1_000;
  private seq = 0;
  private readonly timers = new Map<number, { at: number; fn: () => void }>();

  now(): number {
    return this.current;
  }

  setTimeout(fn: () => void, ms: number): unknown {
    const id = ++this.seq;
    this.timers.set(id, { at: this.current + Math.max(0, ms), fn });
    return id;
  }

  clearTimeout(handle: unknown): void {
    if (typeof handle === 'number') this.timers.delete(handle);
  }

  advance(ms: number): void {
    const target = this.current + ms;
    while (true) {
      let due: { id: number; at: number; fn: () => void } | undefined;
      for (const [id, timer] of this.timers) {
        if (timer.at > target) continue;
        if (!due || timer.at < due.at) due = { id, ...timer };
      }
      if (!due) break;
      this.timers.delete(due.id);
      this.current = Math.max(this.current, due.at);
      due.fn();
    }
    this.current = target;
  }
}

function profile(overrides: Partial<SteerKernelProfile> = {}): SteerKernelProfile {
  return {
    ackMode: 'confirmable',
    turnTopology: 'in-turn',
    cancelSupported: true,
    boundarySignalKind: 'none',
    handoffTimeoutMs: 4_000,
    ...overrides,
  };
}

function makeKernel(
  overrides: Partial<SteerKernelProfile> = {},
  options: Omit<SteerKernelControllerOptions, 'clock'> = {},
): { kernel: SteerKernelController; frames: CanonicalFrame[]; clock: ManualClock } {
  const frames: CanonicalFrame[] = [];
  const clock = new ManualClock();
  const kernel = new SteerKernelController(profile(overrides), (frame) => frames.push(frame), {
    ...options,
    clock,
  });
  return { kernel, frames, clock };
}

const cancelled = (frames: readonly CanonicalFrame[]) =>
  frames.filter((frame): frame is Extract<CanonicalFrame, { kind: 'steer.cancelled' }> => frame.kind === 'steer.cancelled');
const confirmed = (frames: readonly CanonicalFrame[]) =>
  frames.filter((frame): frame is Extract<CanonicalFrame, { kind: 'steer.confirmed' }> => frame.kind === 'steer.confirmed');

describe('SteerKernelController · profile gating', () => {
  it('unsupported profile: registration is rejected and turn end is a no-op', () => {
    const { kernel, frames } = makeKernel({ ackMode: 'unsupported', cancelSupported: false });
    expect(kernel.registerPending({ messageId: 'm1', turnId: 1 })).toBe(false);
    expect(kernel.onTurnEnded({ turnId: 1, stopReason: 'end_turn' })).toEqual({
      cancelled: [],
      retained: [],
      dropped: [],
    });
    expect(frames).toEqual([]);
    expect(DEFAULT_STEER_KERNEL_PROFILE).toMatchObject({
      ackMode: 'unsupported',
      turnTopology: 'in-turn',
      cancelSupported: false,
      boundarySignalKind: 'none',
    });
  });

  it('unsupported cancel profile: beginCancel is unsupported, confirm still works', () => {
    const { kernel, frames } = makeKernel({ cancelSupported: false });
    kernel.registerPending({ messageId: 'm1', turnId: 1 });
    expect(kernel.beginCancel('m1')).toEqual({ status: 'unsupported' });
    expect(kernel.confirm('m1')).toMatchObject({ status: 'confirmed', messageId: 'm1', turnId: 1 });
    expect(confirmed(frames)).toEqual([{ kind: 'steer.confirmed', turnId: 1, messageId: 'm1' }]);
  });
});

describe('SteerKernelController · confirm idempotence and key mapping', () => {
  it('confirm emits exactly one frame per message and tolerates duplicate命运帧 by external key', () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 7, externalKey: 'ext-1' });
    expect(kernel.confirm('ext-1')).toMatchObject({ status: 'confirmed', messageId: 'm1', turnId: 7 });
    expect(kernel.confirm('ext-1')).toMatchObject({ status: 'duplicate', messageId: 'm1' });
    expect(kernel.confirm('m1')).toMatchObject({ status: 'duplicate', messageId: 'm1' });
    expect(confirmed(frames)).toEqual([{ kind: 'steer.confirmed', turnId: 7, messageId: 'm1' }]);
    expect(kernel.pendingCount()).toBe(0);
  });

  it('binds a response-assigned external key and confirms through it (opencode inbox id)', () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 2, externalKey: 'msg_m1' });
    expect(kernel.bindExternalKey('m1', 'msg_response_1')).toBe(true);
    expect(kernel.pendingExternalKeys()).toEqual(
      new Map([
        ['msg_m1', 'm1'],
        ['msg_response_1', 'm1'],
      ]),
    );
    expect(kernel.confirm('msg_response_1')).toMatchObject({ status: 'confirmed', messageId: 'm1' });
    expect(kernel.confirm('msg_m1')).toMatchObject({ status: 'duplicate', messageId: 'm1' });
    expect(confirmed(frames)).toHaveLength(1);
  });

  it('protocol consumption evidence overrides the accepted/ended turn id', () => {
    const { kernel, frames } = makeKernel({ turnTopology: 'hybrid' });
    kernel.registerPending({ messageId: 'm-split', turnId: 1, externalKey: 'uuid-split' });
    kernel.onTurnEnded({ turnId: 1, stopReason: 'end_turn' });
    expect(kernel.confirm('uuid-split', 2)).toMatchObject({ status: 'confirmed', turnId: 2 });
    expect(confirmed(frames)).toEqual([{ kind: 'steer.confirmed', turnId: 2, messageId: 'm-split' }]);
  });

  it('multiple pending steers confirm independently in any order', () => {
    const { kernel, frames } = makeKernel();
    for (const id of ['a', 'b', 'c']) kernel.registerPending({ messageId: id, turnId: 3 });
    expect(kernel.confirm('b').status).toBe('confirmed');
    expect(kernel.confirm('a').status).toBe('confirmed');
    expect(kernel.confirm('c').status).toBe('confirmed');
    expect(kernel.confirm('a').status).toBe('duplicate');
    expect(confirmed(frames).map((frame) => frame.messageId)).toEqual(['b', 'a', 'c']);
  });
});

describe('SteerKernelController · cancel races', () => {
  it('confirm wins over an in-flight cancel: ticket resolves consumed, no cancelled frame', async () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 4 });
    const begun = kernel.beginCancel('m1');
    expect(begun.status).toBe('pending');
    if (begun.status !== 'pending') throw new Error('unreachable');
    expect(kernel.confirm('m1').status).toBe('confirmed');
    await expect(begun.ticket.promise).resolves.toBe('consumed');
    expect(cancelled(frames)).toEqual([]);
    expect(confirmed(frames)).toHaveLength(1);
    expect(kernel.settleCancel('m1', 'cancelled')).toBe('cancelled');
    expect(cancelled(frames)).toEqual([]);
  });

  it('cancel wins before confirm: terminal user withdrawal blocks later engine cancel and late confirm', async () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 4, externalKey: 'ext-1' });
    const begun = kernel.beginCancel('m1');
    if (begun.status !== 'pending') throw new Error('unreachable');
    expect(kernel.settleCancel('m1', 'cancelled', { origin: 'user' })).toBe('cancelled');
    await expect(begun.ticket.promise).resolves.toBe('cancelled');
    expect(cancelled(frames)).toEqual([{ kind: 'steer.cancelled', messageId: 'm1', reason: 'user' }]);
    expect(kernel.cancelByEngine('ext-1')).toBe(false);
    expect(kernel.confirm('ext-1')).toMatchObject({ status: 'withdrawn', messageId: 'm1' });
    expect(cancelled(frames)).toHaveLength(1);
    expect(confirmed(frames)).toEqual([]);
  });

  it('concurrent beginCancel shares one ticket and one protocol withdrawal', async () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 5 });
    const first = kernel.beginCancel('m1', { timeoutMs: 3_000 });
    const second = kernel.beginCancel('m1');
    if (first.status !== 'pending' || second.status !== 'pending') throw new Error('unreachable');
    expect(second.ticket.joined).toBe(true);
    expect(second.ticket.promise).toBe(first.ticket.promise);
    expect(kernel.settleCancel('m1', 'cancelled')).toBe('cancelled');
    await expect(Promise.all([first.ticket.promise, second.ticket.promise])).resolves.toEqual([
      'cancelled',
      'cancelled',
    ]);
    expect(cancelled(frames)).toHaveLength(1);
  });

  it('consumed keeps the pending entry for the real confirmation', async () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 5 });
    const begun = kernel.beginCancel('m1');
    if (begun.status !== 'pending') throw new Error('unreachable');
    expect(kernel.settleCancel('m1', 'consumed')).toBe('consumed');
    await expect(begun.ticket.promise).resolves.toBe('consumed');
    expect(kernel.pendingCount()).toBe(1);
    expect(kernel.confirm('m1').status).toBe('confirmed');
    expect(cancelled(frames)).toEqual([]);
    expect(confirmed(frames)).toHaveLength(1);
  });
});

describe('SteerKernelController · cancel timeout ±1ms', () => {
  it('does not settle at timeout-1ms and resolves unknown exactly at the deadline', async () => {
    const { kernel, frames, clock } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 6 });
    const begun = kernel.beginCancel('m1', { timeoutMs: 3_000 });
    if (begun.status !== 'pending') throw new Error('unreachable');
    let settled: string | undefined;
    void begun.ticket.promise.then((result) => {
      settled = result;
    });

    clock.advance(2_999);
    await Promise.resolve();
    expect(settled).toBeUndefined();
    expect(kernel.pendingCount()).toBe(1);

    clock.advance(1);
    await Promise.resolve();
    expect(settled).toBe('unknown');
    expect(kernel.pendingCount()).toBe(1);
    expect(cancelled(frames)).toEqual([]);
  });

  it('a verdict at timeout-1ms wins; the later timer is cleared', async () => {
    const { kernel, frames, clock } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 6 });
    const begun = kernel.beginCancel('m1', { timeoutMs: 3_000 });
    if (begun.status !== 'pending') throw new Error('unreachable');

    clock.advance(2_999);
    expect(kernel.settleCancel('m1', 'cancelled')).toBe('cancelled');
    await expect(begun.ticket.promise).resolves.toBe('cancelled');
    clock.advance(10_000);
    expect(cancelled(frames)).toHaveLength(1);
    expect(cancelled(frames)[0]).toMatchObject({ messageId: 'm1', reason: 'user' });
  });
});

describe('SteerKernelController · late confirmation (contract 504)', () => {
  it('explicit engine cancellation is terminal by default (no late confirmation)', () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 9, externalKey: 'ext-1' });
    expect(kernel.cancelByEngine('ext-1')).toBe(true);
    expect(kernel.confirm('ext-1')).toMatchObject({ status: 'withdrawn', messageId: 'm1' });
    expect(confirmed(frames)).toEqual([]);
    expect(cancelled(frames)).toHaveLength(1);
  });

  it('engine cancel with the abort-race flag allows one same-epoch late confirm; a second one is ignored', () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 9, externalKey: 'ext-1' });
    expect(kernel.cancelByEngine('ext-1', { allowLateConfirm: true })).toBe(true);
    expect(cancelled(frames)).toEqual([{ kind: 'steer.cancelled', messageId: 'm1', reason: 'engine' }]);
    expect(kernel.confirm('ext-1')).toMatchObject({ status: 'late-confirmed', messageId: 'm1', turnId: 9 });
    expect(kernel.confirm('ext-1')).toMatchObject({ status: 'duplicate', messageId: 'm1' });
    expect(confirmed(frames)).toEqual([{ kind: 'steer.confirmed', turnId: 9, messageId: 'm1' }]);
  });

  it('in-turn normal end cancels the entry before the caller emits turn.ended', () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 10, externalKey: 'ext-1' });
    const result = kernel.onTurnEnded({ turnId: 10, stopReason: 'end_turn' });
    expect(result.cancelled.map((entry) => entry.messageId)).toEqual(['m1']);
    expect(cancelled(frames)).toEqual([{ kind: 'steer.cancelled', messageId: 'm1', reason: 'engine' }]);
    // 回合末取消是终态：迟到确认不得复活旧回合。
    expect(kernel.confirm('ext-1')).toMatchObject({ status: 'ignored' });
    expect(confirmed(frames)).toEqual([]);
  });

  it('aborting turn cancels pending from other slots and lets one genuine late confirm through', () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'fg', turnId: 11, externalKey: 'ext-fg' });
    kernel.registerPending({ messageId: 'bg', turnId: 12 });
    const result = kernel.onTurnEnded({ turnId: 11, stopReason: 'cancelled' });
    expect(result.cancelled.map((entry) => entry.messageId)).toEqual(['fg', 'bg']);
    expect(cancelled(frames).map((frame) => frame.messageId)).toEqual(['fg', 'bg']);
    expect(confirmed(frames)).toEqual([]);
    expect(kernel.confirm('ext-fg')).toMatchObject({ status: 'late-confirmed', messageId: 'fg', turnId: 11 });
    expect(kernel.confirm('ext-fg')).toMatchObject({ status: 'duplicate', messageId: 'fg' });
    expect(confirmed(frames)).toEqual([{ kind: 'steer.confirmed', turnId: 11, messageId: 'fg' }]);
  });
});

describe('SteerKernelController · turn topology', () => {
  it('in-turn normal end cancels only entries accepted in the ended turn', () => {
    const { kernel, frames } = makeKernel({ turnTopology: 'in-turn' });
    kernel.registerPending({ messageId: 'fg', turnId: 20 });
    kernel.registerPending({ messageId: 'bg', turnId: 21 });
    const result = kernel.onTurnEnded({ turnId: 20, stopReason: 'end_turn' });
    expect(result.cancelled.map((entry) => entry.messageId)).toEqual(['fg']);
    expect(result.retained.map((entry) => entry.messageId)).toEqual(['bg']);
    expect(cancelled(frames)).toEqual([{ kind: 'steer.cancelled', messageId: 'fg', reason: 'engine' }]);
  });

  it('hybrid normal end retains the entry; between-turns confirmation emits 0 sentinel until explicit turnId arrives', () => {
    const { kernel, frames } = makeKernel({ turnTopology: 'hybrid' });
    kernel.registerPending({ messageId: 'm1', turnId: 30 });
    kernel.registerPending({ messageId: 'm2', turnId: 30 });
    const result = kernel.onTurnEnded({ turnId: 30, stopReason: 'end_turn' });
    expect(result.cancelled).toEqual([]);
    expect(result.retained.map((entry) => entry.messageId)).toEqual(['m1', 'm2']);
    expect(kernel.confirm('m1')).toMatchObject({ status: 'confirmed', turnId: 0 });
    expect(kernel.confirm('m2', 31)).toMatchObject({ status: 'confirmed', turnId: 31 });
    expect(kernel.hasConfirmedTurn(0)).toBe(true);
    kernel.onTurnStarted(31);
    expect(kernel.hasConfirmedTurn(0)).toBe(false);
    expect(kernel.confirmedTurnId('m1')).toBe(31);
    expect(confirmed(frames)).toEqual([
      { kind: 'steer.confirmed', turnId: 0, messageId: 'm1' },
      { kind: 'steer.confirmed', turnId: 31, messageId: 'm2' },
    ]);
    expect(cancelled(frames)).toEqual([]);
  });

  it('turn-splitting normal end retains the entry; omits retired turnId when next turn is not yet active', () => {
    const { kernel, frames } = makeKernel({ turnTopology: 'turn-splitting' });
    kernel.registerPending({ messageId: 'm1', turnId: 31 });
    kernel.registerPending({ messageId: 'm2', turnId: 31 });
    expect(kernel.onTurnEnded({ turnId: 31, stopReason: 'end_turn' }).retained).toHaveLength(2);
    expect(kernel.confirm('m1')).toMatchObject({ status: 'confirmed', turnId: 0 });
    expect(kernel.confirm('m2', 32)).toMatchObject({ status: 'confirmed', turnId: 32 });
    expect(confirmed(frames)).toEqual([
      { kind: 'steer.confirmed', turnId: 0, messageId: 'm1' },
      { kind: 'steer.confirmed', turnId: 32, messageId: 'm2' },
    ]);
  });

  it('turn-splitting aborting turn cancels pending entries', () => {
    const { kernel, frames } = makeKernel({ turnTopology: 'turn-splitting' });
    kernel.registerPending({ messageId: 'm1', turnId: 32 });
    const aborted = kernel.onTurnEnded({ turnId: 32, stopReason: 'cancelled' });
    expect(aborted.cancelled.map((entry) => entry.messageId)).toEqual(['m1']);
    expect(cancelled(frames)).toEqual([{ kind: 'steer.cancelled', messageId: 'm1', reason: 'engine' }]);
  });

  it('boundary-emulated normal end silently drops entries without cancelled frames', () => {
    const { kernel, frames } = makeKernel({ ackMode: 'boundary-emulated', turnTopology: 'in-turn' });
    expect(kernel.registerPending({ messageId: 'm1', turnId: 40 })).toBe(true);
    const result = kernel.onTurnEnded({ turnId: 40, stopReason: 'end_turn' });
    expect(result.dropped.map((entry) => entry.messageId)).toEqual(['m1']);
    expect(result.cancelled).toEqual([]);
    expect(kernel.pendingCount()).toBe(0);
    expect(cancelled(frames)).toEqual([]);
  });
});

describe('SteerKernelController · epoch isolation and bounds', () => {
  it('reset(epoch) drops pending and forbids stale confirms; new epoch works', () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 50, externalKey: 'ext-1' });
    const epochBefore = kernel.currentEpoch();
    expect(kernel.reset('epoch')).toEqual(['m1']);
    expect(kernel.currentEpoch()).toBe(epochBefore + 1);
    expect(kernel.confirm('ext-1')).toMatchObject({ status: 'ignored' });
    expect(kernel.registerPending({ messageId: 'm2', turnId: 51 })).toBe(true);
    expect(kernel.currentEpoch()).toBe(epochBefore + 1);
    expect(kernel.confirm('m2').status).toBe('confirmed');
    expect(frames).toEqual([{ kind: 'steer.confirmed', turnId: 51, messageId: 'm2' }]);
  });

  it('dispose reset rejects registration/confirm and resolves in-flight cancels as unknown', async () => {
    const { kernel } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 52 });
    const begun = kernel.beginCancel('m1');
    if (begun.status !== 'pending') throw new Error('unreachable');
    kernel.reset('dispose');
    await expect(begun.ticket.promise).resolves.toBe('unknown');
    expect(kernel.isDisposed()).toBe(true);
    expect(kernel.registerPending({ messageId: 'm2' })).toBe(false);
    expect(kernel.confirm('m1')).toEqual({ status: 'ignored' });
  });

  it('keeps at most 64 pending entries (oldest evicted)', () => {
    const { kernel } = makeKernel();
    for (let i = 0; i < 70; i += 1) kernel.registerPending({ messageId: `m${i}`, turnId: 60 });
    expect(kernel.pendingCount()).toBe(64);
    expect(kernel.hasPending('m0')).toBe(false);
    expect(kernel.hasPending('m69')).toBe(true);
  });

  it('keeps the late-confirm tombstone bounded to 64 entries', () => {
    const { kernel } = makeKernel();
    for (let i = 0; i < 70; i += 1) {
      kernel.registerPending({ messageId: `m${i}`, turnId: 61, externalKey: `ext-${i}` });
      kernel.cancelByEngine(`ext-${i}`, { allowLateConfirm: true });
    }
    // 最旧的墓碑已被挤出：迟到确认不再透传。
    expect(kernel.confirm('ext-0')).toMatchObject({ status: 'ignored' });
    expect(kernel.confirm('ext-69')).toMatchObject({ status: 'late-confirmed' });
  });

  it('external retirement for 409 discrimination is consumed exactly once', () => {
    const { kernel } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 62, externalKey: 'ext-1' });
    kernel.cancelByEngine('ext-1');
    expect(kernel.isExternalRetired('ext-1')).toBe(true);
    expect(kernel.consumeExternalRetired('ext-1')).toBe(true);
    expect(kernel.isExternalRetired('ext-1')).toBe(false);
    expect(kernel.consumeExternalRetired('ext-1')).toBe(false);
  });

  it('forget silently retires a failed steer without inventing a cancellation', async () => {
    const { kernel, frames } = makeKernel();
    kernel.registerPending({ messageId: 'm1', turnId: 63 });
    const begun = kernel.beginCancel('m1');
    if (begun.status !== 'pending') throw new Error('unreachable');
    expect(kernel.forget('m1')).toBe(true);
    await expect(begun.ticket.promise).resolves.toBe('unknown');
    expect(kernel.pendingCount()).toBe(0);
    expect(cancelled(frames)).toEqual([]);
    expect(kernel.confirm('m1')).toMatchObject({ status: 'ignored' });
  });
});

describe('SteerKernelController · pipeline integration', () => {
  function pipelineProfile(topology: 'in-turn' | 'hybrid' | 'turn-splitting' = 'in-turn') {
    return defineProtocolProfile({
      kernels: createAuthoritativeKernelModes(),
      steer: {
        ackMode: 'confirmable',
        turnTopology: topology,
        cancelSupported: true,
        boundarySignalKind: 'none',
        handoffTimeoutMs: 4_000,
      },
    });
  }

  it('emits steer.cancelled before the single turn.ended on an in-turn normal end', () => {
    const events: Array<{ type: string }> = [];
    const pipeline = new EngineSessionPipeline({
      engine: 'codex',
      sessionId: 'k8-order',
      profile: pipelineProfile('in-turn'),
      emit: (event) => events.push(event),
    });
    pipeline.turnKernel.ingest({ kind: 'turn.started', turnId: 1 });
    pipeline.steer.registerPending({ messageId: 'm1', turnId: 1 });
    pipeline.steer.registerPending({ messageId: 'm2', turnId: 1 });
    pipeline.steer.confirm('m1');
    pipeline.turnKernel.ingest({ kind: 'turn.ended', turnId: 1, stopReason: 'end_turn' });

    expect(events.map((event) => event.type)).toEqual([
      'turn.started',
      'steer.confirmed',
      'steer.cancelled',
      'turn.ended',
    ]);
    expect(pipeline.steer.pendingCount()).toBe(0);
  });

  it('advanceEpoch and dispose clear the steer ledger', () => {
    const pipeline = new EngineSessionPipeline({
      engine: 'codex',
      sessionId: 'k8-epoch',
      profile: pipelineProfile('hybrid'),
      emit: () => undefined,
    });
    pipeline.steer.registerPending({ messageId: 'm1', turnId: 1 });
    pipeline.turnKernel.advanceEpoch();
    expect(pipeline.steer.pendingCount()).toBe(0);
    pipeline.steer.registerPending({ messageId: 'm2', turnId: 2 });
    pipeline.dispose({ settleOpenTurn: false });
    expect(pipeline.steer.pendingCount()).toBe(0);
    expect(pipeline.steer.isDisposed()).toBe(true);
  });

  it('hybrid normal end keeps the steer pending for the late confirmation', () => {
    const events: Array<{ type: string; turnId?: number }> = [];
    const pipeline = new EngineSessionPipeline({
      engine: 'claude',
      sessionId: 'k8-hybrid',
      profile: pipelineProfile('hybrid'),
      emit: (event) => events.push(event as { type: string; turnId?: number }),
    });
    pipeline.turnKernel.ingest({ kind: 'turn.started', turnId: 1 });
    pipeline.steer.registerPending({ messageId: 'm1', turnId: 1 });
    pipeline.turnKernel.ingest({ kind: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
    expect(events.filter((event) => event.type === 'steer.cancelled')).toEqual([]);
    pipeline.steer.confirm('m1');
    expect(events.filter((event) => event.type === 'steer.confirmed')).toEqual([
      { type: 'steer.confirmed', turnId: 0, messageId: 'm1' },
    ]);
  });
});
