import { randomUUID } from 'node:crypto';
import { shouldSettleSteeredCommandOnTurnEnd, type SteerPolicy } from '@shared/steerPolicy';

export type CommandSourceOrigin = 'user' | 'auto' | 'cron' | 'remote' | 'queue' | 'steer' | 'race' | 'goal';

export type CommandSettlementReason =
  | 'completed'
  | 'error'
  | 'aborted'
  | 'cancelled'
  | 'closed'
  | 'deleted'
  | 'dropped';

export interface CommandSettlement {
  commandId: string;
  sessionId: string;
  ok: boolean;
  reason: CommandSettlementReason;
  turnKey?: string;
  turnId?: number;
  error?: string;
  settledAt: number;
}

export interface CommandEntry {
  commandId: string;
  sessionId: string;
  origin: CommandSourceOrigin;
  status: 'queued' | 'dispatched' | 'bound' | 'steered';
  wasQueued?: boolean;
  turnKey?: string;
  epoch?: number;
  turnId?: number;
  createdAt: number;
}

export function turnKeyOf(sessionId: string, epoch: number, turnId: number): string {
  return `${sessionId}:${epoch}:${turnId}`;
}

const EVENT_PRODUCER_EPOCH_MAP_SYM = Symbol.for('cyberslots.eventProducerEpochMap');
const eventProducerEpoch: WeakMap<object, number> = (() => {
  const g = globalThis as Record<symbol, WeakMap<object, number> | undefined>;
  let map = g[EVENT_PRODUCER_EPOCH_MAP_SYM];
  if (!map) {
    map = new WeakMap<object, number>();
    g[EVENT_PRODUCER_EPOCH_MAP_SYM] = map;
  }
  return map;
})();

/** Stamps the event object with the originating adapter/envelope epoch in-process without altering JSON wire shape. */
export function markEventProducerEpoch(event: object, producerEpoch: number): void {
  eventProducerEpoch.set(event, producerEpoch);
}

/** Reads the in-process originating epoch stamped on an EngineEvent (if any). */
export function readEventProducerEpoch(event: object): number | undefined {
  return eventProducerEpoch.get(event);
}

const MAX_SETTLED_HISTORY = 256;

/**
 * CommandCausalityTracker — 因果关联台账。
 *
 * 把「入队 / 直接发送 (commandId)」→「分发 (DispatchOwner)」→「引擎开回合
 * (turnKey = sessionId:epoch:turnId)」→「收口通知 (settle)」串成单一不可混淆的
 * 因果链，解决 Cron / 赛马在并发或队列恢复时靠时间窗猜归属导致提前/错乱收口的问题。
 */
export class CommandCausalityTracker {
  private readonly entries = new Map<string, CommandEntry>();
  private readonly turnToCommand = new Map<string, string>();
  /** Bounded recent turnKey -> commandId lookup retained across settlement for post-turn subscribers. */
  private readonly settledTurnToCommand = new Map<string, string>();
  private readonly settledTurnOrder: string[] = [];
  private readonly deferredBySession = new Map<
    string,
    Array<{
      epoch: number;
      turnId: number;
      outcome: { ok: boolean; reason: 'completed' | 'error' | 'aborted' | 'cancelled'; error?: string };
    }>
  >();
  /** Steered commandIds attached to an in-flight turnKey so turn.ended settles them too. */
  private readonly steeredOnTurn = new Map<string, Set<string>>();
  private readonly listeners = new Map<string, Set<(s: CommandSettlement) => void>>();
  private readonly settled = new Map<string, CommandSettlement>();
  private readonly settledOrder: string[] = [];

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly newId: () => string = () => randomUUID(),
    private readonly shouldDeferUnboundSteered: (sessionId: string, turnId: number) => boolean = () => false,
    private readonly steerPolicyOf?: (sessionId: string) => SteerPolicy,
    private readonly shouldDeferPendingTurnClaim?: (
      sessionId: string,
      turnId: number,
      commandId: string,
      reason: CommandSettlementReason,
    ) => boolean,
  ) {}

  registerQueued(commandId: string | undefined, sessionId: string, origin: CommandSourceOrigin = 'queue'): string {
    const id = commandId || this.newId();
    const existing = this.entries.get(id);
    if (existing) return id;
    this.entries.set(id, {
      commandId: id,
      sessionId,
      origin,
      status: 'queued',
      wasQueued: true,
      createdAt: this.now(),
    });
    return id;
  }

  registerDispatch(commandId: string | undefined, sessionId: string, origin: CommandSourceOrigin = 'user'): string {
    const id = commandId || this.newId();
    const existing = this.entries.get(id);
    if (existing) {
      existing.status = 'dispatched';
      existing.sessionId = sessionId;
      return id;
    }
    this.entries.set(id, {
      commandId: id,
      sessionId,
      origin,
      status: 'dispatched',
      createdAt: this.now(),
    });
    return id;
  }

  onDispatchRequeued(commandId: string | undefined): void {
    if (!commandId) return;
    const entry = this.entries.get(commandId);
    if (!entry) return;
    entry.status = 'queued';
    entry.turnKey = undefined;
    entry.epoch = undefined;
    entry.turnId = undefined;
  }

  attachSteeredCommand(commandId: string, sessionId: string, epoch: number, turnId?: number): void {
    const entry = this.entries.get(commandId);
    if (entry) {
      entry.status = 'steered';
      entry.epoch = epoch;
      entry.turnId = turnId;
    } else {
      this.entries.set(commandId, {
        commandId,
        sessionId,
        origin: 'steer',
        status: 'steered',
        epoch,
        turnId,
        createdAt: this.now(),
      });
    }
    if (turnId !== undefined) {
      const key = turnKeyOf(sessionId, epoch, turnId);
      const updated = this.entries.get(commandId)!;
      updated.turnKey = key;
      let set = this.steeredOnTurn.get(key);
      if (!set) {
        set = new Set();
        this.steeredOnTurn.set(key, set);
      }
      set.add(commandId);
    }
  }

  detachSteeredCommand(commandId: string): void {
    const entry = this.entries.get(commandId);
    if (!entry) return;
    if (entry.turnKey) {
      this.steeredOnTurn.get(entry.turnKey)?.delete(commandId);
    }
    entry.status = 'queued';
    entry.turnKey = undefined;
    entry.epoch = undefined;
    entry.turnId = undefined;
  }

  bindTurnStarted(
    sessionId: string,
    epoch: number,
    turnId: number,
    preferredCommandId?: string,
  ): string | undefined {
    const key = turnKeyOf(sessionId, epoch, turnId);
    const already = this.turnToCommand.get(key);
    if (already) return already;

    let cmdId = preferredCommandId;
    if (!cmdId) {
      // Fallback FIFO match: oldest in-flight dispatched command for this session that has no turnKey yet.
      for (const entry of this.entries.values()) {
        if (entry.sessionId === sessionId && entry.status === 'dispatched' && !entry.turnKey) {
          cmdId = entry.commandId;
          break;
        }
      }
    }
    if (!cmdId) return undefined;

    let entry = this.entries.get(cmdId);
    if (!entry) {
      entry = {
        commandId: cmdId,
        sessionId,
        origin: 'user',
        status: 'bound',
        createdAt: this.now(),
      };
      this.entries.set(cmdId, entry);
    }
    entry.status = 'bound';
    entry.epoch = epoch;
    entry.turnId = turnId;
    entry.turnKey = key;
    this.turnToCommand.set(key, cmdId);

    // Attach any steered commandIds recorded for this session/epoch without a concrete turnId yet.
    for (const other of this.entries.values()) {
      if (other.sessionId === sessionId && other.status === 'steered' && !other.turnKey) {
        other.epoch = epoch;
        other.turnId = turnId;
        other.turnKey = key;
        let set = this.steeredOnTurn.get(key);
        if (!set) {
          set = new Set();
          this.steeredOnTurn.set(key, set);
        }
        set.add(other.commandId);
      }
    }
    return cmdId;
  }

  commandIdForTurn(sessionId: string, epoch: number, turnId: number): string | undefined {
    const key = turnKeyOf(sessionId, epoch, turnId);
    return this.turnToCommand.get(key) ?? this.settledTurnToCommand.get(key);
  }

  /** Keep command alive across automatic transient error retry (`turn.ended` -> retry `turn.started`). */
  reopenTurnForRetry(sessionId: string, epoch: number, turnId: number): string | undefined {
    const key = turnKeyOf(sessionId, epoch, turnId);
    const cmdId = this.turnToCommand.get(key);
    if (!cmdId) return undefined;
    this.turnToCommand.delete(key);
    this.recordSettledTurn(key, cmdId);
    const entry = this.entries.get(cmdId);
    if (entry) {
      entry.status = 'dispatched';
      entry.turnKey = undefined;
      entry.epoch = undefined;
      entry.turnId = undefined;
    }
    const steered = this.steeredOnTurn.get(key);
    if (steered) {
      for (const cid of steered) {
        const steerEntry = this.entries.get(cid);
        if (steerEntry && steerEntry.status === 'steered') {
          steerEntry.turnKey = undefined;
          steerEntry.epoch = undefined;
          steerEntry.turnId = undefined;
        }
      }
      this.steeredOnTurn.delete(key);
    }
    return cmdId;
  }

  /** Reopen deferred background-pending turns (e.g. spontaneous continuation hitting account failover) back to dispatched. */
  reopenDeferredForRetry(sessionId: string): string | undefined {
    const list = this.deferredBySession.get(sessionId);
    if (!list?.length) return undefined;
    this.deferredBySession.delete(sessionId);
    let primary: string | undefined;
    for (const item of list) {
      const reopened = this.reopenTurnForRetry(sessionId, item.epoch, item.turnId);
      if (!primary && reopened) primary = reopened;
    }
    return primary;
  }

  /** Settle any unbound steered commands left orphaned when recovery aborts with no other live command on the session. */
  settleUnboundSteered(sessionId: string, reason: CommandSettlementReason, error?: string): void {
    let hasOtherLive = false;
    const steeredIds: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId) continue;
      if (entry.status === 'steered' && !entry.turnKey) {
        steeredIds.push(entry.commandId);
      } else if (entry.status === 'dispatched' || entry.status === 'bound') {
        hasOtherLive = true;
      }
    }
    if (hasOtherLive || steeredIds.length === 0) return;
    for (const id of steeredIds) {
      this.settleCommand(id, reason, error);
    }
  }

  /** Settle any in-flight dispatched command when auto-retry exhausts without starting a new turn. */
  settleDispatched(sessionId: string, reason: CommandSettlementReason, error?: string): void {
    const ids: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sessionId === sessionId && entry.status === 'dispatched') {
        ids.push(entry.commandId);
      }
    }
    for (const id of ids) {
      this.settleCommand(id, reason, error);
    }
  }

  entryOf(commandId: string): CommandEntry | undefined {
    const e = this.entries.get(commandId);
    return e ? { ...e } : undefined;
  }

  settleByTurn(
    sessionId: string,
    epoch: number,
    turnId: number,
    outcome: { ok: boolean; reason: 'completed' | 'error' | 'aborted' | 'cancelled'; error?: string },
  ): { primaryCommandId?: string; settledCommandIds: string[] } {
    const key = turnKeyOf(sessionId, epoch, turnId);
    const primaryCommandId = this.turnToCommand.get(key);
    this.turnToCommand.delete(key);
    if (primaryCommandId) {
      this.recordSettledTurn(key, primaryCommandId);
    }

    const targets = new Set<string>();
    if (primaryCommandId) targets.add(primaryCommandId);
    const steered = this.steeredOnTurn.get(key);
    if (steered) {
      for (const cid of steered) targets.add(cid);
      this.steeredOnTurn.delete(key);
    }

    // Also settle any steered command on this session whose turnId wasn't bound at attach time.
    const handoffActive = this.shouldDeferUnboundSteered(sessionId, turnId);
    const policy = this.steerPolicyOf?.(sessionId);
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId || entry.status !== 'steered') continue;
      const nextTurnClaimPending =
        !entry.turnKey &&
        this.shouldDeferPendingTurnClaim?.(sessionId, turnId, entry.commandId, outcome.reason) === true;
      const defer = policy
        ? !shouldSettleSteeredCommandOnTurnEnd(policy, entry, {
            stopReason: outcome.reason,
            handoffActive,
            nextTurnClaimPending,
          })
        : handoffActive || nextTurnClaimPending;
      if (!entry.turnKey && defer) continue;
      if (!entry.turnKey || entry.turnKey === key) targets.add(entry.commandId);
    }

    const settledCommandIds: string[] = [];
    for (const cid of targets) {
      this.settleCommand(cid, outcome.reason, outcome.error, { turnKey: key, turnId });
      settledCommandIds.push(cid);
    }
    return { primaryCommandId, settledCommandIds };
  }

  /**
   * Hold primary/steered turn settlement while `turn.ended` has `backgroundPending: true`.
   * Keeps `turnToCommand` & `bound` status live until deferred background work drains,
   * then `flushDeferredSettlement()` completes settlement (or `cancelSessionCommands` clears it).
   */
  deferTurnSettlement(
    sessionId: string,
    epoch: number,
    turnId: number,
    outcome: { ok: boolean; reason: 'completed' | 'error' | 'aborted' | 'cancelled'; error?: string },
  ): void {
    const list = this.deferredBySession.get(sessionId) ?? [];
    const idx = list.findIndex((item) => item.epoch === epoch && item.turnId === turnId);
    const record = { epoch, turnId, outcome };
    if (idx >= 0) list[idx] = record;
    else list.push(record);
    this.deferredBySession.set(sessionId, list);
  }

  flushDeferredSettlement(
    sessionId: string,
    overrideReason?: 'completed' | 'error' | 'aborted' | 'cancelled',
    error?: string,
  ): Array<{ primaryCommandId?: string; settledCommandIds: string[] }> {
    const list = this.deferredBySession.get(sessionId);
    if (!list?.length) return [];
    this.deferredBySession.delete(sessionId);
    return list.map((item) =>
      this.settleByTurn(
        sessionId,
        item.epoch,
        item.turnId,
        overrideReason
          ? { ok: overrideReason === 'completed', reason: overrideReason, error }
          : item.outcome,
      ),
    );
  }

  settleCommand(
    commandId: string,
    reason: CommandSettlementReason,
    error?: string,
    turnCtx?: { turnKey?: string; turnId?: number },
  ): CommandSettlement | undefined {
    const entry = this.entries.get(commandId);
    if (!entry) {
      const prior = this.settled.get(commandId);
      return prior ? { ...prior } : undefined;
    }
    this.entries.delete(commandId);
    const turnKey = turnCtx?.turnKey ?? entry.turnKey;
    const turnId = turnCtx?.turnId ?? entry.turnId;
    if (turnKey) {
      if (this.turnToCommand.get(turnKey) === commandId) this.turnToCommand.delete(turnKey);
      this.steeredOnTurn.get(turnKey)?.delete(commandId);
    }

    const settlement: CommandSettlement = {
      commandId,
      sessionId: entry.sessionId,
      ok: reason === 'completed',
      reason,
      ...(turnKey ? { turnKey } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      ...(error ? { error } : {}),
      settledAt: this.now(),
    };
    this.recordSettled(settlement);
    this.notifyListeners(settlement);
    return settlement;
  }

  cancelSessionCommands(
    sessionId: string,
    reason: Extract<CommandSettlementReason, 'closed' | 'deleted' | 'cancelled'>,
    opts?: { onlyInflight?: boolean },
  ): void {
    const ids: string[] = [];
    for (const entry of this.entries.values()) {
      if (entry.sessionId !== sessionId) continue;
      if (opts?.onlyInflight && entry.status === 'queued') continue;
      ids.push(entry.commandId);
    }
    this.deferredBySession.delete(sessionId);
    for (const id of ids) {
      this.settleCommand(id, reason);
    }
  }

  onSettled(commandId: string, listener: (settlement: CommandSettlement) => void): () => void {
    const already = this.settled.get(commandId);
    if (already) {
      let active = true;
      queueMicrotask(() => {
        if (active) listener(already);
      });
      return () => {
        active = false;
      };
    }
    let set = this.listeners.get(commandId);
    if (!set) {
      set = new Set();
      this.listeners.set(commandId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listeners.delete(commandId);
    };
  }

  clearAll(): void {
    const ids = [...this.entries.keys()];
    for (const id of ids) {
      this.settleCommand(id, 'closed');
    }
    this.entries.clear();
    this.turnToCommand.clear();
    this.settledTurnToCommand.clear();
    this.settledTurnOrder.length = 0;
    this.steeredOnTurn.clear();
    this.deferredBySession.clear();
    this.listeners.clear();
    this.settled.clear();
    this.settledOrder.length = 0;
  }

  private recordSettledTurn(key: string, commandId: string): void {
    this.settledTurnToCommand.set(key, commandId);
    this.settledTurnOrder.push(key);
    while (this.settledTurnOrder.length > MAX_SETTLED_HISTORY) {
      const oldest = this.settledTurnOrder.shift();
      if (oldest) this.settledTurnToCommand.delete(oldest);
    }
  }

  private recordSettled(settlement: CommandSettlement): void {
    this.settled.set(settlement.commandId, settlement);
    this.settledOrder.push(settlement.commandId);
    while (this.settledOrder.length > MAX_SETTLED_HISTORY) {
      const oldest = this.settledOrder.shift();
      if (oldest) this.settled.delete(oldest);
    }
  }

  private notifyListeners(settlement: CommandSettlement): void {
    const set = this.listeners.get(settlement.commandId);
    if (!set) return;
    this.listeners.delete(settlement.commandId);
    for (const fn of set) {
      try {
        fn(settlement);
      } catch {
        /* listener isolation */
      }
    }
  }
}
