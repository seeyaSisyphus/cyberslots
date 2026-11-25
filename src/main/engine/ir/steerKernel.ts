import type { SteerCancelResult } from '@shared/types';
import { isAbortingTurnStopReason } from '@shared/steerPolicy';
import type { CanonicalFrame } from './types';
import type { SteerKernelProfile } from './protocolProfile';

/**
 * K8 · SteerKernelController —— steer 在途台账、确认幂等与撤回竞态的唯一权威账。
 *
 * 边界（刻意收窄）：
 *  · 只做协议键映射（messageId ↔ 引擎私有 externalKey）、确认/取消归一到
 *    `steer.confirmed` / `steer.cancelled`，以及撤回等待器的去重与超时；
 *  · **绝不**发 `user.echo`、绝不参与 outbox / 队列派发 —— 回显位置由
 *    SessionManager 的共享 steer 策略决定；
 *  · 所有行为只读 `SteerKernelProfile`，代码里不出现任何引擎 id 分支。
 *
 * 回合拓扑语义：
 *  · `in-turn`：正常结束与中止都在 `turn.ended` 前逐条取消未消费项（reason engine，
 *    契约 504）；回合末取消属于终态，迟到确认不得复活旧回合；
 *  · `turn-splitting` / `hybrid`：正常结束**不取消**（交接到下一回合），中止才取消；
 *  · `boundary-emulated`：正常结束静默清账（无逐条确认通道，回显由宿主边界策略负责）。
 *
 * 迟到确认口径（契约 504）：
 *  · 回合中止竞态下取消的未消费项，同代真实迟到确认允许透传**一次**（有界 64）；
 *  · 引擎协议明确取消（`session.inbox.cancelled` / spliced removed）默认终态（协议
 *    已声明该输入未进入模型）；调用方可显式 `allowLateConfirm` 打开一次透传；
 *  · 正常 in-turn 回合末取消是终态：迟到确认不得复活旧回合；
 *  · 用户撤回是终态：后续引擎取消与迟到确认都被屏蔽；换 epoch 一律失效。
 */

export interface SteerKernelClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface SteerKernelControllerOptions {
  readonly clock?: SteerKernelClock;
  readonly initialEpoch?: number;
  /** 在途 steer 上限（超出淘汰最旧项，缺省 64）。 */
  readonly maxPending?: number;
  /** 取消墓碑 / 迟到确认透传上限（缺省 64）。 */
  readonly maxTombstones?: number;
}

export interface RegisterSteerPendingInput {
  readonly messageId: string;
  /** 受理时的本地回合号（缺省 = 当前活跃回合）。 */
  readonly turnId?: number;
  /** 引擎私有键（prompt requestId / inboxID / command uuid），宿主不接触。 */
  readonly externalKey?: string;
}

export interface SteerPendingView {
  readonly messageId: string;
  readonly turnId?: number;
  /** 最近绑定的引擎私有键（多个别名时取最后一个）。 */
  readonly externalKey?: string;
  readonly epoch: number;
  readonly acceptedAtMs: number;
}

export type SteerConfirmOutcome =
  | { readonly status: 'confirmed'; readonly messageId: string; readonly turnId: number }
  | { readonly status: 'late-confirmed'; readonly messageId: string; readonly turnId: number }
  | { readonly status: 'duplicate'; readonly messageId: string }
  | { readonly status: 'withdrawn'; readonly messageId: string }
  | { readonly status: 'stale'; readonly messageId: string }
  | { readonly status: 'ignored' };

export interface SteerCancelTicket {
  readonly messageId: string;
  readonly externalKey?: string;
  /** 是否复用了已在途的撤回（调用方不得重复下发协议撤回）。 */
  readonly joined: boolean;
  readonly promise: Promise<SteerCancelResult>;
}

export type SteerBeginCancelResult =
  | { readonly status: 'pending'; readonly ticket: SteerCancelTicket }
  | { readonly status: 'consumed' }
  | { readonly status: 'unsupported' }
  | { readonly status: 'unknown' };

export interface SteerTurnEndedInput {
  readonly turnId: number;
  readonly stopReason: string;
  readonly userStopped?: boolean;
}

export interface SteerTurnEndedResult {
  readonly cancelled: readonly SteerPendingView[];
  readonly retained: readonly SteerPendingView[];
  readonly dropped: readonly SteerPendingView[];
}

interface PendingCancel {
  readonly messageId: string;
  readonly promise: Promise<SteerCancelResult>;
  readonly resolve: (result: SteerCancelResult) => void;
  timer?: unknown;
}

interface PendingSteer {
  readonly messageId: string;
  readonly turnId?: number;
  /** 引擎私有键别名（opencode：请求 id 与回执 inboxID 可能不同）。 */
  externalKeys?: string[];
  readonly epoch: number;
  readonly acceptedAtMs: number;
  cancel?: PendingCancel;
}

interface CancelledRecord {
  readonly messageId: string;
  turnId: number;
  readonly epoch: number;
  readonly externalKeys?: string[];
  /** 引擎协议层取消：允许同代真实迟到确认透传一次。 */
  readonly lateConfirm: boolean;
}

const DEFAULT_MAX_PENDING = 64;
const DEFAULT_MAX_TOMBSTONES = 64;

function viewOf(entry: PendingSteer): SteerPendingView {
  const externalKey = entry.externalKeys?.[entry.externalKeys.length - 1];
  return {
    messageId: entry.messageId,
    ...(entry.turnId === undefined ? {} : { turnId: entry.turnId }),
    ...(externalKey === undefined ? {} : { externalKey }),
    epoch: entry.epoch,
    acceptedAtMs: entry.acceptedAtMs,
  };
}

function lastExternalKey(entry: PendingSteer): string | undefined {
  return entry.externalKeys?.[entry.externalKeys.length - 1];
}

type EmitTarget = ((frame: CanonicalFrame) => void) | { ingest(frame: CanonicalFrame): void };

export class SteerKernelController {
  private readonly emitFrame: (frame: CanonicalFrame) => void;
  private readonly clock: SteerKernelClock;
  private readonly maxPending: number;
  private readonly maxTombstones: number;

  private readonly pending = new Map<string, PendingSteer>();
  private readonly externalToMessage = new Map<string, string>();
  private readonly cancels = new Map<string, PendingCancel>();
  private readonly cancelled = new Map<string, CancelledRecord>();
  private readonly withdrawn = new Map<string, CancelledRecord>();
  private readonly confirmed = new Map<string, CancelledRecord>();
  private readonly retiredExternal = new Map<string, number>();
  private readonly endedTurns = new Map<number, number>();
  private epoch: number;
  private activeTurnId: number | undefined;
  private lastActiveTurnId: number | undefined;
  private disposed = false;

  constructor(
    private readonly profile: SteerKernelProfile,
    emitOrKernel?: EmitTarget,
    options: SteerKernelControllerOptions = {},
  ) {
    this.emitFrame =
      emitOrKernel === undefined
        ? () => undefined
        : typeof emitOrKernel === 'function'
          ? emitOrKernel
          : (frame) => emitOrKernel.ingest(frame);
    this.clock = options.clock ?? {
      now: () => Date.now(),
      setTimeout: (fn, ms) => {
        const handle = setTimeout(fn, ms);
        if (typeof (handle as { unref?: () => void }).unref === 'function') {
          (handle as { unref: () => void }).unref();
        }
        return handle;
      },
      clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    };
    this.epoch = options.initialEpoch ?? 1;
    this.maxPending = options.maxPending ?? DEFAULT_MAX_PENDING;
    this.maxTombstones = options.maxTombstones ?? DEFAULT_MAX_TOMBSTONES;
  }

  get currentProfile(): SteerKernelProfile {
    return this.profile;
  }

  currentEpoch(): number {
    return this.epoch;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  pendingCount(): number {
    return this.pending.size;
  }

  hasPending(ref: string): boolean {
    return this.resolveMessageId(ref) !== undefined;
  }

  /** 该 messageId / 私有键是否已被真实确认（迟到撤销需要据此区分「已注入后撤销」）。 */
  wasConfirmed(ref: string): boolean {
    return this.findConfirmed(ref) !== undefined;
  }

  /** 若该 messageId / 私有键已确认，返回当时登记的 turnId（供 completed 清账前保留回合续跑证据）。 */
  confirmedTurnId(ref: string): number | undefined {
    return this.findConfirmed(ref)?.turnId;
  }

  hasConfirmedTurn(turnId: number): boolean {
    for (const record of this.confirmed.values()) {
      if (record.turnId === turnId) return true;
    }
    return false;
  }

  /** 是否已有在途撤回等待器（claude 的 control_response 相位判定）。 */
  hasPendingCancel(ref: string): boolean {
    const messageId = this.resolveMessageId(ref);
    return messageId !== undefined && this.cancels.has(messageId);
  }

  /** 供协议私有索引（如 opencode 的 inboxID → messageId）读取的在途映射快照。 */
  pendingExternalKeys(): ReadonlyMap<string, string> {
    const out = new Map<string, string>();
    for (const entry of this.pending.values()) {
      for (const key of entry.externalKeys ?? []) out.set(key, entry.messageId);
    }
    return out;
  }

  pendingViews(): readonly SteerPendingView[] {
    return [...this.pending.values()].map(viewOf);
  }

  registerPending(input: RegisterSteerPendingInput): boolean {
    if (this.disposed || this.profile.ackMode === 'unsupported') return false;
    const messageId = input.messageId;
    if (!messageId) return false;

    const existing = this.pending.get(messageId);
    const staleKeys = new Set<string>(existing?.externalKeys ?? []);
    if (existing) {
      this.releaseCancel(existing, 'unknown');
      this.dropExternalKeys(existing);
      this.pending.delete(messageId);
    }
    // 新一轮投递作废旧轮的终态墓碑（同一 messageId 可反复「撤回后再引导」）；
    // `retiredExternal` 刻意保留 —— 409 甄别要跨轮记住「这个 id 已被撤回过」。
    this.purgeTombstones(messageId, staleKeys);
    while (this.pending.size >= this.maxPending) {
      const oldest = this.pending.values().next().value;
      if (!oldest) break;
      this.releaseCancel(oldest, 'unknown');
      this.dropExternalKeys(oldest);
      this.pending.delete(oldest.messageId);
    }

    const turnId = input.turnId ?? this.lastActiveTurnId;
    const entry: PendingSteer = {
      messageId,
      ...(turnId === undefined ? {} : { turnId }),
      ...(input.externalKey !== undefined ? { externalKeys: [input.externalKey] } : {}),
      epoch: this.epoch,
      acceptedAtMs: this.clock.now(),
    };
    this.pending.set(messageId, entry);
    if (input.externalKey !== undefined) this.externalToMessage.set(input.externalKey, messageId);
    return true;
  }

  /** 引擎回执给出与请求不同的私有键（如 opencode 回执 inboxID ≠ 预登记 id）。 */
  bindExternalKey(messageId: string, externalKey: string): boolean {
    if (this.disposed || !messageId || !externalKey) return false;
    const entry = this.pending.get(messageId);
    if (!entry) return false;
    // 多别名并存：请求 id 与回执 id 都可能承载确认/取消，任一都要能路由。
    if (!entry.externalKeys) entry.externalKeys = [];
    if (!entry.externalKeys.includes(externalKey)) entry.externalKeys.push(externalKey);
    this.externalToMessage.set(externalKey, messageId);
    return true;
  }

  /**
   * 引擎真正消费该 steer。严格幂等：同一 messageId / externalKey 只发一次
   * `steer.confirmed`；重复命运帧返回 `duplicate`，不发帧。
   */
  confirm(ref: string, actualTurnId?: number): SteerConfirmOutcome {
    if (this.disposed) return { status: 'ignored' };
    // 已取消/已撤回的项已从 pending/external 索引摘除；按 messageId 到达的迟到
    // 确认仍要能命中墓碑（否则取消后透传规则对无 externalKey 的引擎失效）。
    const messageId =
      this.resolveMessageId(ref) ??
      this.cancelled.get(ref)?.messageId ??
      this.withdrawn.get(ref)?.messageId ??
      this.confirmed.get(ref)?.messageId;
    if (messageId !== undefined) {
      const entry = this.pending.get(messageId);
      if (entry) {
        if (entry.epoch !== this.epoch) {
          this.dropEntry(entry);
          return { status: 'stale', messageId };
        }
        const ended = entry.turnId !== undefined && this.endedTurns.has(entry.turnId);
        // 显式确认回合证据最优先；若原回合已收尾且新回合尚未开号，发 turnId=0 哨兵
        // 交给宿主/fold 在 turn.started 时认领（绝不复用已退役旧回合号或猜测下一号）。
        const turnId = actualTurnId ?? (ended ? (this.activeTurnId ?? 0) : (entry.turnId ?? this.activeTurnId ?? this.lastActiveTurnId ?? 0));
        this.pending.delete(messageId);
        this.dropExternalKeys(entry);
        this.releaseCancel(entry, 'consumed');
        const record: CancelledRecord = {
          messageId,
          turnId,
          epoch: entry.epoch,
          ...(entry.externalKeys === undefined ? {} : { externalKeys: [...entry.externalKeys] }),
          lateConfirm: false,
        };
        this.rememberBounded(this.confirmed, messageId, record);
        this.emitFrame({ kind: 'steer.confirmed', turnId, messageId });
        return { status: 'confirmed', messageId, turnId };
      }
      const withdrawn = this.withdrawn.get(messageId);
      if (withdrawn && withdrawn.epoch === this.epoch) return { status: 'withdrawn', messageId };
      const late = this.cancelled.get(messageId);
      if (late && late.epoch === this.epoch && late.lateConfirm) {
        this.cancelled.delete(messageId);
        const turnId = actualTurnId ?? late.turnId;
        this.rememberBounded(this.confirmed, messageId, { ...late, turnId, lateConfirm: false });
        this.emitFrame({ kind: 'steer.confirmed', turnId, messageId });
        return { status: 'late-confirmed', messageId, turnId };
      }
    }
    const byExternal = typeof ref === 'string' ? this.findCancelledByExternal(ref) : undefined;
    if (byExternal) {
      if (byExternal.lateConfirm && byExternal.epoch === this.epoch) {
        this.cancelled.delete(byExternal.messageId);
        const turnId = actualTurnId ?? byExternal.turnId;
        this.rememberBounded(this.confirmed, byExternal.messageId, { ...byExternal, turnId, lateConfirm: false });
        this.emitFrame({ kind: 'steer.confirmed', turnId, messageId: byExternal.messageId });
        return { status: 'late-confirmed', messageId: byExternal.messageId, turnId };
      }
      return { status: 'withdrawn', messageId: byExternal.messageId };
    }
    const duplicate = this.findConfirmed(ref);
    if (duplicate) return { status: 'duplicate', messageId: duplicate.messageId };
    return { status: 'ignored' };
  }

  beginCancel(
    ref: string,
    options: { readonly timeoutMs?: number } = {},
  ): SteerBeginCancelResult {
    if (this.disposed) return { status: 'unknown' };
    if (!this.profile.cancelSupported || this.profile.ackMode === 'unsupported') {
      return { status: 'unsupported' };
    }
    const messageId = this.resolveMessageId(ref);
    if (messageId === undefined) return { status: 'consumed' };
    const entry = this.pending.get(messageId);
    if (!entry) {
      const cancelled = this.cancelled.get(messageId);
      if (cancelled && cancelled.epoch === this.epoch) return { status: 'unknown' };
      return { status: 'consumed' };
    }
    if (entry.epoch !== this.epoch) {
      this.dropEntry(entry);
      return { status: 'consumed' };
    }
    const existing = entry.cancel;
    if (existing) {
      return {
        status: 'pending',
        ticket: this.ticketOf(existing, true),
      };
    }
    let resolveFn!: (result: SteerCancelResult) => void;
    const promise = new Promise<SteerCancelResult>((resolve) => {
      resolveFn = resolve;
    });
    const record: PendingCancel = { messageId, promise, resolve: resolveFn };
    entry.cancel = record;
    this.cancels.set(messageId, record);
    if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
      record.timer = this.clock.setTimeout(() => {
        if (this.cancels.get(messageId) === record) this.settleCancel(messageId, 'unknown');
      }, options.timeoutMs);
    }
    return { status: 'pending', ticket: this.ticketOf(record, false) };
  }

  /**
   * 结算一次撤回（用户撤回通道的协议回执 / 引擎自行取消）。
   *
   * `cancelled` 是唯一会发 `steer.cancelled` 的结果；`consumed` 保留在途登记
   * 等真实确认；`unknown` / `unsupported` 也只清等待器、不动台账。
   */
  settleCancel(
    ref: string,
    result: SteerCancelResult,
    options: { readonly origin?: 'user' | 'engine'; readonly allowLateConfirm?: boolean } = {},
  ): SteerCancelResult {
    if (this.disposed) return 'unknown';
    const messageId = this.resolveMessageId(ref) ?? ref;
    const entry = this.pending.get(messageId);
    const cancel = this.cancels.get(messageId);
    const origin = options.origin ?? (cancel !== undefined ? 'user' : 'engine');

    if (result === 'cancelled') {
      if (!entry) {
        this.releaseCancelByMessage(messageId, 'cancelled');
        return 'cancelled';
      }
      const reason = origin;
      this.pending.delete(messageId);
      this.dropExternalKeys(entry);
      this.releaseCancel(entry, 'cancelled');
      this.rememberBounded(this.cancelled, messageId, {
        messageId,
        turnId: entry.turnId ?? this.lastActiveTurnId ?? 0,
        epoch: entry.epoch,
        ...(entry.externalKeys === undefined ? {} : { externalKeys: [...entry.externalKeys] }),
        lateConfirm: reason === 'engine' && options.allowLateConfirm === true,
      });
      if (reason === 'user') {
        this.rememberBounded(this.withdrawn, messageId, {
          messageId,
          turnId: entry.turnId ?? 0,
          epoch: entry.epoch,
          ...(entry.externalKeys === undefined ? {} : { externalKeys: [...entry.externalKeys] }),
          lateConfirm: false,
        });
      }
      for (const key of entry.externalKeys ?? []) this.rememberRetiredExternal(key);
      this.emitFrame({ kind: 'steer.cancelled', messageId, reason });
      return 'cancelled';
    }

    if (result === 'consumed') {
      const active = this.pending.get(messageId);
      if (active?.cancel) {
        active.cancel = undefined;
        this.clearTimer(cancel);
        this.cancels.delete(messageId);
        cancel?.resolve('consumed');
      }
      return 'consumed';
    }

    const active = this.pending.get(messageId);
    if (active?.cancel) active.cancel = undefined;
    this.clearTimer(cancel);
    this.cancels.delete(messageId);
    cancel?.resolve(result);
    return result;
  }

  /**
   * 引擎协议层取消（inbox.cancelled / spliced canceled）。
   *
   * 默认终态：协议明确说「该输入被移除、从未进入模型」时，后到的 delivered 属于
   * 迟到重放，不得反悔成确认（opencode 既有契约）。仅当调用方显式传
   * `allowLateConfirm: true`（如回合中止竞态）时，同代真实迟到确认才允许透传一次。
   */
  cancelByEngine(ref: string, options: { readonly allowLateConfirm?: boolean } = {}): boolean {
    if (this.disposed) return false;
    const messageId = this.resolveMessageId(ref);
    if (messageId === undefined) {
      if (this.externalToMessage.has(ref)) this.rememberRetiredExternal(ref);
      return false;
    }
    const entry = this.pending.get(messageId);
    if (!entry) return false;
    if (entry.epoch !== this.epoch) {
      this.dropEntry(entry);
      return false;
    }
    const hadUserCancel = entry.cancel !== undefined;
    this.settleCancel(messageId, 'cancelled', {
      origin: hadUserCancel ? 'user' : 'engine',
      allowLateConfirm: !hadUserCancel && options.allowLateConfirm === true,
    });
    return true;
  }

  cancelAllByEngine(options: { readonly allowLateConfirm?: boolean } = {}): readonly string[] {
    const cancelled: string[] = [];
    for (const messageId of [...this.pending.keys()]) {
      if (this.cancelByEngine(messageId, options)) cancelled.push(messageId);
    }
    return cancelled;
  }

  /** 失败投递 / 已被消费收口：静默清账，不发 `steer.cancelled`。 */
  forget(ref: string, options: { readonly resolveCancel?: SteerCancelResult } = {}): boolean {
    const confirmedRecord = this.findConfirmed(ref);
    const messageId =
      this.resolveMessageId(ref) ??
      confirmedRecord?.messageId ??
      this.findCancelledByExternal(ref)?.messageId ??
      this.withdrawn.get(ref)?.messageId;
    if (messageId === undefined) return false;
    const entry = this.pending.get(messageId);
    const externalKeys = new Set(entry?.externalKeys ?? confirmedRecord?.externalKeys ?? []);
    if (entry) {
      this.dropEntry(entry);
      this.releaseCancel(entry, options.resolveCancel ?? 'unknown');
    }
    // 终态已收口（如 claude `command_lifecycle completed`）：连墓碑一起摘除，
    // 此后迟到的命运帧不再触发撤销公告，也不得复活旧确认。
    this.purgeTombstones(messageId, externalKeys);
    return entry !== undefined;
  }

  /** 新回合开号：记录当前在途回合，并将同代回合间确认暂存的 `turnId: 0` 哨兵绑定到真实回合号。 */
  onTurnStarted(turnId: number): void {
    if (this.disposed || !Number.isFinite(turnId) || turnId <= 0) return;
    this.activeTurnId = turnId;
    this.lastActiveTurnId = turnId;
    for (const record of this.confirmed.values()) {
      if (record.epoch === this.epoch && record.turnId <= 0) {
        record.turnId = turnId;
      }
    }
  }

  /**
   * 回合终态：按 profile 的拓扑决定取消 / 保留 / 静默清账。
   *
   * 取消帧在 `turn.ended` 之前发出（由 EngineSessionPipeline 的 emit 包装保证
   * 顺序）；中止取消记录「允许一次迟到确认」墓碑，正常 in-turn 回合末取消是终态。
   */
  onTurnEnded(input: SteerTurnEndedInput): SteerTurnEndedResult {
    const none: SteerTurnEndedResult = { cancelled: [], retained: [], dropped: [] };
    if (this.disposed || this.profile.ackMode === 'unsupported') return none;

    if (this.activeTurnId === input.turnId) this.activeTurnId = undefined;
    this.lastActiveTurnId = input.turnId;
    this.rememberBoundedNumber(this.endedTurns, input.turnId);
    const aborting = isAbortingTurnStopReason(input.stopReason, input.userStopped);

    const cancelled: SteerPendingView[] = [];
    const dropped: SteerPendingView[] = [];
    for (const entry of [...this.pending.values()]) {
      if (!aborting && entry.turnId !== undefined && entry.turnId !== input.turnId) continue;
      if (entry.epoch !== this.epoch) {
        this.dropEntry(entry);
        dropped.push(viewOf(entry));
        continue;
      }
      if (!aborting) {
        // 正常结束：turn-splitting / hybrid 允许交接到下一回合（不取消）；
        // boundary-emulated 由宿主边界回显，静默清账；in-turn 必须在 turn.ended
        // 前逐条取消（契约 504），取消后是终态（不落迟到确认墓碑）。
        if (this.profile.turnTopology === 'turn-splitting' || this.profile.turnTopology === 'hybrid') {
          continue;
        }
        if (this.profile.ackMode === 'boundary-emulated') {
          this.dropEntry(entry);
          dropped.push(viewOf(entry));
          continue;
        }
      }
      const view = viewOf(entry);
      this.pending.delete(entry.messageId);
      this.dropExternalKeys(entry);
      this.releaseCancel(entry, 'cancelled');
      for (const key of entry.externalKeys ?? []) this.rememberRetiredExternal(key);
      if (aborting) {
        // 中止竞态下引擎可能在 turn.ended 前刚消费该输入：同代真实迟到确认透传一次。
        // 正常结束（in-turn）属于终态，迟到确认不得复活旧回合（不落墓碑）。
        this.rememberBounded(this.cancelled, entry.messageId, {
          messageId: entry.messageId,
          turnId: entry.turnId ?? input.turnId,
          epoch: entry.epoch,
          ...(entry.externalKeys === undefined ? {} : { externalKeys: [...entry.externalKeys] }),
          lateConfirm: true,
        });
      }
      this.emitFrame({ kind: 'steer.cancelled', messageId: entry.messageId, reason: 'engine' });
      cancelled.push(view);
    }

    return {
      cancelled,
      retained: [...this.pending.values()].map(viewOf),
      dropped,
    };
  }

  /** 旧代次 / 会话重置 / dispose 清账；旧 epoch 的确认与取消随后一律隔离。 */
  reset(reason: 'epoch' | 'dispose' | 'session' = 'session'): readonly string[] {
    const cleared = [...this.pending.keys()];
    for (const entry of this.pending.values()) this.releaseCancel(entry, 'unknown');
    this.pending.clear();
    for (const cancel of this.cancels.values()) {
      this.clearTimer(cancel);
      cancel.resolve('unknown');
    }
    this.cancels.clear();
    this.externalToMessage.clear();
    this.cancelled.clear();
    this.withdrawn.clear();
    this.confirmed.clear();
    this.retiredExternal.clear();
    this.endedTurns.clear();
    this.activeTurnId = undefined;
    this.lastActiveTurnId = undefined;
    if (reason === 'epoch') this.epoch += 1;
    if (reason === 'dispose') this.disposed = true;
    return cleared;
  }

  /** 409 甄别等协议私有判断：该私有键是否曾被取消（消费一次后失效）。 */
  isExternalRetired(externalKey: string): boolean {
    return this.retiredExternal.has(externalKey);
  }

  consumeExternalRetired(externalKey: string): boolean {
    if (!this.retiredExternal.has(externalKey)) return false;
    this.retiredExternal.delete(externalKey);
    return true;
  }

  private resolveMessageId(ref: string): string | undefined {
    if (!ref) return undefined;
    if (this.pending.has(ref)) return ref;
    return this.externalToMessage.get(ref);
  }

  private findCancelledByExternal(ref: string): CancelledRecord | undefined {
    for (const record of this.cancelled.values()) {
      if (record.externalKeys?.includes(ref)) return record;
    }
    for (const record of this.withdrawn.values()) {
      if (record.externalKeys?.includes(ref)) return record;
    }
    return undefined;
  }

  private findConfirmed(ref: string): CancelledRecord | undefined {
    const direct = this.confirmed.get(ref);
    if (direct) return direct;
    for (const record of this.confirmed.values()) {
      if (record.externalKeys?.includes(ref)) return record;
    }
    return undefined;
  }

  private ticketOf(cancel: PendingCancel, joined: boolean): SteerCancelTicket {
    const entry = this.pending.get(cancel.messageId);
    const externalKey = entry === undefined ? undefined : lastExternalKey(entry);
    return {
      messageId: cancel.messageId,
      ...(externalKey === undefined ? {} : { externalKey }),
      joined,
      promise: cancel.promise,
    };
  }

  private releaseCancel(entry: PendingSteer, result: SteerCancelResult): void {
    const cancel = entry.cancel;
    if (!cancel) return;
    entry.cancel = undefined;
    this.releaseCancelByMessage(entry.messageId, result, cancel);
  }

  private releaseCancelByMessage(
    messageId: string,
    result: SteerCancelResult,
    cancel = this.cancels.get(messageId),
  ): void {
    if (!cancel) return;
    this.clearTimer(cancel);
    this.cancels.delete(messageId);
    cancel.resolve(result);
  }

  private clearTimer(cancel: PendingCancel | undefined): void {
    if (!cancel?.timer) return;
    this.clock.clearTimeout(cancel.timer);
    cancel.timer = undefined;
  }

  private dropEntry(entry: PendingSteer): void {
    this.pending.delete(entry.messageId);
    this.dropExternalKeys(entry);
    this.releaseCancel(entry, 'unknown');
  }

  private dropExternalKeys(entry: PendingSteer): void {
    for (const key of entry.externalKeys ?? []) {
      if (this.externalToMessage.get(key) === entry.messageId) this.externalToMessage.delete(key);
    }
  }

  private purgeTombstones(messageId: string, externalKeys: ReadonlySet<string>): void {
    this.cancelled.delete(messageId);
    this.withdrawn.delete(messageId);
    this.confirmed.delete(messageId);
    if (externalKeys.size === 0) return;
    for (const map of [this.cancelled, this.withdrawn, this.confirmed]) {
      for (const [key, record] of map) {
        if (!record.externalKeys?.some((external) => externalKeys.has(external))) continue;
        map.delete(key);
      }
    }
  }

  private rememberRetiredExternal(externalKey: string | undefined): void {
    if (externalKey === undefined) return;
    this.retiredExternal.set(externalKey, this.epoch);
    while (this.retiredExternal.size > this.maxTombstones) {
      const oldest = this.retiredExternal.keys().next().value;
      if (oldest === undefined) break;
      this.retiredExternal.delete(oldest);
    }
  }

  private rememberBounded<T>(map: Map<string, T>, key: string, value: T): void {
    map.set(key, value);
    while (map.size > this.maxTombstones) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }

  private rememberBoundedNumber(map: Map<number, number>, key: number): void {
    map.set(key, this.epoch);
    while (map.size > this.maxTombstones) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
}
